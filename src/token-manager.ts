/**
 * Single-writer SQLite Durable Object managing WHOOP OAuth2 tokens per user.
 *
 * Why this exists:
 * WHOOP immediately invalidates the old `refresh_token` on every token refresh.
 * If Grok Bot fires 4 parallel tool calls (e.g. inside `whoop_get_today`) right as an
 * access token expires, uncoordinated refreshes race and permanently log the user out.
 *
 * Guarantees:
 * 1. One DO instance per `whoop_user_id` (`idFromName(String(whoopUserId))`).
 * 2. Single-flight in-memory promise mutex (`this.refreshing`) coalesces concurrent callers.
 * 3. Compare-and-swap retry (`getAccessToken(failedToken)`): if 4 callers all hit HTTP 401
 *    with the same expired token, only the first refreshes; the other 3 immediately receive
 *    the newly rotated token without triggering redundant refreshes.
 * 4. Tokens are sealed with AES-256-GCM before hitting DO storage; rotated tokens are
 *    written atomically before any waiting caller resolves.
 */

import { DurableObject } from "cloudflare:workers";
import { resolveAesKey, sealJson, unsealJson } from "./crypto";
import type { Env, SealedEnvelope, StoredWhoopTokens, WhoopTokenResponse } from "./types";

const WHOOP_TOKEN_URL = "https://api.prod.whoop.com/oauth/oauth2/token";
const REFRESH_BUFFER_MS = 60_000;
const STORAGE_KEY = "whoop_tokens_v1";

export type TokenResult =
  | { ok: true; token: string }
  | { ok: false; reason: "not_connected" | "revoked" | "misconfigured" };

export class TokenManager extends DurableObject<Env> {
  private refreshing: Promise<TokenResult> | null = null;
  private aesKeyPromise: Promise<CryptoKey> | null = null;
  private tokenEpoch = 0;

  /** Stores a fresh WHOOP token pair (encrypted with AES-256-GCM). */
  async storeTokens(tokens: WhoopTokenResponse): Promise<void> {
    const expiresInSec =
      Number.isFinite(tokens.expires_in) && tokens.expires_in > 0 ? tokens.expires_in : 3600;

    await this.writeTokens({
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expires_at: Date.now() + expiresInSec * 1000
    });
  }

  /** Fast check used by the `/` status page without triggering any upstream network calls. */
  async hasTokens(): Promise<boolean> {
    const raw = await this.ctx.storage.get(STORAGE_KEY);
    return raw !== undefined;
  }

  /** Permanently wipes all stored token material for this WHOOP user. */
  async disconnect(): Promise<void> {
    this.refreshing = null;
    this.tokenEpoch++;
    await this.ctx.storage.deleteAll();
  }

  /**
   * Returns a valid WHOOP access token, proactively refreshing when within 60s of expiry.
   *
   * Pass `failedToken` when retrying after a WHOOP HTTP 401: if another concurrent request
   * has already rotated the token to a newer value, the new token is returned immediately
   * without issuing a duplicate refresh.
   */
  async getAccessToken(failedToken?: string): Promise<TokenResult> {
    if (!this.env.WHOOP_CLIENT_ID || !this.env.WHOOP_CLIENT_SECRET) {
      return { ok: false, reason: "misconfigured" };
    }

    // Coalesce onto an already in-flight refresh rather than serving a stale token.
    if (this.refreshing) {
      return this.refreshing;
    }

    const epochBefore = this.tokenEpoch;
    let stored = await this.readTokens();
    if (!stored) {
      return { ok: false, reason: "not_connected" };
    }

    // Re-check synchronously after `await readTokens()`: a sibling caller that resumed
    // first may have started (or even finished) a refresh while we were decrypting storage.
    if (this.refreshing) {
      return this.refreshing;
    }
    if (this.tokenEpoch !== epochBefore) {
      stored = await this.readTokens();
      if (!stored) return { ok: false, reason: "not_connected" };
      if (this.refreshing) return this.refreshing;
    }

    const tokenAlreadyRotated = Boolean(failedToken && stored.access_token !== failedToken);
    const tokenStillFresh = Date.now() < stored.expires_at - REFRESH_BUFFER_MS;

    if (tokenAlreadyRotated || (!failedToken && tokenStillFresh)) {
      return { ok: true, token: stored.access_token };
    }

    this.refreshing = this.performRefresh(stored).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async performRefresh(stored: StoredWhoopTokens): Promise<TokenResult> {
    const clientId = this.env.WHOOP_CLIENT_ID;
    const clientSecret = this.env.WHOOP_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      return { ok: false, reason: "misconfigured" };
    }

    const res = await fetch(WHOOP_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: stored.refresh_token,
        client_id: clientId,
        client_secret: clientSecret,
        // WHOOP requires `scope=offline` on refresh to keep returning a rotated refresh_token.
        scope: "offline"
      })
    });

    if (res.status === 400 || res.status === 401 || res.status === 403) {
      // Refresh token was revoked or rotated elsewhere — wipe stale credentials cleanly.
      await this.ctx.storage.deleteAll();
      return { ok: false, reason: "revoked" };
    }

    if (!res.ok) {
      // Transient upstream error (5xx / 429): keep the stored token pair intact for retry.
      throw new Error(`WHOOP token refresh failed with HTTP ${res.status}`);
    }

    const body = (await res.json()) as WhoopTokenResponse;
    if (!body.access_token || !body.refresh_token) {
      throw new Error("WHOOP token refresh response missing access_token or refresh_token");
    }

    const expiresInSec =
      Number.isFinite(body.expires_in) && body.expires_in > 0 ? body.expires_in : 3600;

    const next: StoredWhoopTokens = {
      access_token: body.access_token,
      refresh_token: body.refresh_token,
      expires_at: Date.now() + expiresInSec * 1000
    };

    // Commit rotated tokens BEFORE releasing any waiting callers.
    await this.writeTokens(next);
    return { ok: true, token: next.access_token };
  }

  private getAesKey(): Promise<CryptoKey> {
    if (!this.aesKeyPromise) {
      this.aesKeyPromise = resolveAesKey(
        this.env.WHOOP_CLIENT_SECRET ?? "",
        this.env.TOKEN_ENCRYPTION_KEY
      ).catch((err) => {
        this.aesKeyPromise = null;
        throw err;
      });
    }
    return this.aesKeyPromise;
  }

  private async writeTokens(tokens: StoredWhoopTokens): Promise<void> {
    const envelope = await sealJson(await this.getAesKey(), tokens);
    await this.ctx.storage.put(STORAGE_KEY, envelope);
    this.tokenEpoch++;
  }

  private async readTokens(): Promise<StoredWhoopTokens | null> {
    const raw = await this.ctx.storage.get<SealedEnvelope>(STORAGE_KEY);
    if (!raw) return null;

    try {
      return await unsealJson<StoredWhoopTokens>(await this.getAesKey(), raw);
    } catch {
      // If WHOOP_CLIENT_SECRET or TOKEN_ENCRYPTION_KEY changed, old sealed bytes can no longer
      // decrypt. Clear them gracefully so the user is prompted to reconnect cleanly.
      await this.ctx.storage.delete(STORAGE_KEY);
      return null;
    }
  }
}
