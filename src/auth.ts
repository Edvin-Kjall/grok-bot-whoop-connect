/**
 * WHOOP OAuth2 broker routes and browser endpoints (served as `defaultHandler`
 * inside `@cloudflare/workers-oauth-provider`).
 *
 * Security design:
 * - OAuth `state` is a compact, single-use 32-char random key stored in `OAUTH_KV`
 *   with a 10-minute TTL and bound to an `HttpOnly; SameSite=Lax` browser cookie.
 *   This keeps WHOOP's redirect URL short, satisfies WHOOP's >=8-char `state` rule,
 *   prevents login-CSRF, and prevents callback replay.
 * - `POST /disconnect` requires both a valid HMAC-signed browser session cookie and
 *   same-origin verification before revoking upstream WHOOP access and wiping tokens.
 */

import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import { randomUrlToken, signToken, timingSafeStringEqual, verifyToken } from "./crypto";
import { renderErrorPage, renderHomePage, renderPrivacyPage, renderSetupPage } from "./pages";
import type { Env, EnvWithOAuth, SessionProps, WhoopTokenResponse } from "./types";
import { whoopDirect } from "./whoop";

const WHOOP_AUTHORIZE_URL = "https://api.prod.whoop.com/oauth/oauth2/auth";
const WHOOP_TOKEN_URL = "https://api.prod.whoop.com/oauth/oauth2/token";
const WHOOP_SCOPES =
  "offline read:recovery read:cycles read:sleep read:workout read:profile read:body_measurement";

export const PRIMARY_USER_KV_KEY = "primary_whoop_user_id";

const OAUTH_STATE_KV_PREFIX = "whoop_oauth_state:";
const OAUTH_STATE_TTL_SECONDS = 600; // 10 minutes
const OAUTH_NONCE_COOKIE = "whoop_oauth_nonce";

const SESSION_COOKIE_NAME = "whoop_mcp_session";
const SESSION_TTL_MS = 60 * 60_000; // 1 hour (enables the browser Disconnect button)

type StoredOAuthState =
  | { kind: "mcp"; authReq: AuthRequest; nonce: string }
  | { kind: "setup"; nonce: string };

// --- Cookie & origin helpers -------------------------------------------------

function parseCookies(request: Request): Record<string, string> {
  const header = request.headers.get("Cookie");
  if (!header) return {};
  const cookies: Record<string, string> = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

function buildCookie(name: string, value: string, isHttps: boolean, maxAgeSeconds: number): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

function isSameOrigin(request: Request, origin: string): boolean {
  const reqOrigin = request.headers.get("Origin");
  if (reqOrigin) return reqOrigin === origin;
  const referer = request.headers.get("Referer");
  if (referer) {
    try {
      return new URL(referer).origin === origin;
    } catch {
      return false;
    }
  }
  return false;
}

async function readBrowserSessionUserId(request: Request, env: Env): Promise<number | null> {
  if (!env.WHOOP_CLIENT_SECRET) return null;
  const raw = parseCookies(request)[SESSION_COOKIE_NAME];
  if (!raw) return null;
  const parsed = await verifyToken<{ uid: number }>(raw, env.WHOOP_CLIENT_SECRET);
  return parsed && typeof parsed.uid === "number" ? parsed.uid : null;
}

async function isPrimaryUserConnected(env: Env): Promise<boolean> {
  const rawId = await env.OAUTH_KV.get(PRIMARY_USER_KV_KEY);
  if (!rawId) return false;
  const stub = env.TOKEN_MANAGER.get(env.TOKEN_MANAGER.idFromName(rawId));
  return stub.hasTokens();
}

// --- WHOOP OAuth2 helpers ----------------------------------------------------

function buildWhoopAuthorizeUrl(origin: string, clientId: string, state: string): string {
  const upstream = new URL(WHOOP_AUTHORIZE_URL);
  upstream.searchParams.set("response_type", "code");
  upstream.searchParams.set("client_id", clientId);
  upstream.searchParams.set("redirect_uri", `${origin}/callback`);
  upstream.searchParams.set("scope", WHOOP_SCOPES);
  upstream.searchParams.set("state", state);
  return upstream.toString();
}

/**
 * Starts a WHOOP OAuth redirect with single-use KV state + browser-bound CSRF cookie.
 */
async function startWhoopRedirect(
  url: URL,
  env: Env,
  payload: { kind: "mcp"; authReq: AuthRequest } | { kind: "setup" }
): Promise<Response> {
  const stateKey = randomUrlToken(24); // 32 URL-safe chars (>= WHOOP's 8-char minimum)
  const nonce = randomUrlToken(24);
  const record: StoredOAuthState = { ...payload, nonce };

  await env.OAUTH_KV.put(`${OAUTH_STATE_KV_PREFIX}${stateKey}`, JSON.stringify(record), {
    expirationTtl: OAUTH_STATE_TTL_SECONDS
  });

  const redirectUrl = buildWhoopAuthorizeUrl(url.origin, env.WHOOP_CLIENT_ID!, stateKey);
  return new Response(null, {
    status: 302,
    headers: {
      Location: redirectUrl,
      "Set-Cookie": buildCookie(
        OAUTH_NONCE_COOKIE,
        nonce,
        url.protocol === "https:",
        OAUTH_STATE_TTL_SECONDS
      )
    }
  });
}

async function exchangeWhoopCode(
  origin: string,
  env: Env,
  code: string
): Promise<{ tokens: WhoopTokenResponse; whoopUserId: number; name?: string }> {
  const tokenRes = await fetch(WHOOP_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: env.WHOOP_CLIENT_ID!,
      client_secret: env.WHOOP_CLIENT_SECRET!,
      redirect_uri: `${origin}/callback`
    })
  });

  if (!tokenRes.ok) {
    const detail = await tokenRes.text().catch(() => "");
    throw new Error(
      `WHOOP token exchange failed (HTTP ${tokenRes.status}). Verify WHOOP_CLIENT_ID, WHOOP_CLIENT_SECRET, and Redirect URI (${origin}/callback). ${detail}`.trim()
    );
  }

  const tokens = (await tokenRes.json()) as WhoopTokenResponse;
  if (!tokens.access_token || !tokens.refresh_token) {
    throw new Error(
      "WHOOP did not return a refresh_token. Ensure the 'offline' scope is enabled on your WHOOP Developer app."
    );
  }

  const profile = await whoopDirect.profile(tokens.access_token);
  if (!profile || typeof profile.user_id !== "number") {
    throw new Error("Could not resolve WHOOP user profile after authorization.");
  }

  const name = [profile.first_name, profile.last_name].filter(Boolean).join(" ").trim() || undefined;
  return { tokens, whoopUserId: profile.user_id, name };
}

// --- Route handlers ----------------------------------------------------------

async function handleHome(request: Request, url: URL, env: Env): Promise<Response> {
  const [connected, browserUid] = await Promise.all([
    isPrimaryUserConnected(env),
    readBrowserSessionUserId(request, env)
  ]);

  const notice =
    url.searchParams.get("connected") === "1"
      ? "WHOOP account connected. Paste your /mcp URL into Grok Bot to start chatting."
      : url.searchParams.get("disconnected") === "1"
        ? "WHOOP disconnected and all stored tokens were permanently wiped."
        : undefined;

  return renderHomePage({
    origin: url.origin,
    configured: Boolean(env.WHOOP_CLIENT_ID && env.WHOOP_CLIENT_SECRET),
    connected,
    staticBearerEnabled: Boolean(env.MCP_BEARER_TOKEN),
    canDisconnect: browserUid !== null,
    notice
  });
}

async function handleSetup(url: URL, env: Env): Promise<Response> {
  return renderSetupPage({
    origin: url.origin,
    configured: Boolean(env.WHOOP_CLIENT_ID && env.WHOOP_CLIENT_SECRET),
    connected: await isPrimaryUserConnected(env),
    staticBearerEnabled: Boolean(env.MCP_BEARER_TOKEN)
  });
}

async function handleAuthorize(request: Request, url: URL, env: EnvWithOAuth): Promise<Response> {
  if (!env.WHOOP_CLIENT_ID || !env.WHOOP_CLIENT_SECRET) {
    return renderErrorPage(
      "WHOOP Credentials Missing",
      "This Worker is missing WHOOP_CLIENT_ID or WHOOP_CLIENT_SECRET. Configure both Worker secrets in Cloudflare and try connecting again.",
      503
    );
  }

  let authReq: AuthRequest;
  try {
    authReq = await env.OAUTH_PROVIDER.parseAuthRequest(request);
  } catch (err) {
    return renderErrorPage(
      "Invalid OAuth Request",
      err instanceof Error ? err.message : "Could not parse MCP authorization request.",
      400
    );
  }

  const client = await env.OAUTH_PROVIDER.lookupClient(authReq.clientId);
  if (!client) {
    return renderErrorPage("Unknown OAuth Client", "The MCP client is not registered.", 400);
  }

  return startWhoopRedirect(url, env, { kind: "mcp", authReq });
}

async function handleCallback(request: Request, url: URL, env: EnvWithOAuth): Promise<Response> {
  if (!env.WHOOP_CLIENT_ID || !env.WHOOP_CLIENT_SECRET) {
    return renderErrorPage(
      "WHOOP Credentials Missing",
      "Configure WHOOP_CLIENT_ID and WHOOP_CLIENT_SECRET in Cloudflare Worker settings.",
      503
    );
  }

  const oauthError = url.searchParams.get("error");
  if (oauthError) {
    const desc = url.searchParams.get("error_description") ?? oauthError;
    return renderErrorPage("WHOOP Authorization Denied", desc, 400);
  }

  const code = url.searchParams.get("code");
  const stateKey = url.searchParams.get("state");
  if (!code || !stateKey) {
    return renderErrorPage(
      "Missing OAuth Parameters",
      "WHOOP callback did not include both code and state.",
      400
    );
  }

  // Consume single-use OAuth state immediately to prevent replay attacks.
  const kvKey = `${OAUTH_STATE_KV_PREFIX}${stateKey}`;
  const rawState = await env.OAUTH_KV.get(kvKey);
  await env.OAUTH_KV.delete(kvKey);

  if (!rawState) {
    return renderErrorPage(
      "Expired or Invalid State",
      "Your authorization session expired or was already used. Please start the connection again.",
      400
    );
  }

  let state: StoredOAuthState;
  try {
    state = JSON.parse(rawState) as StoredOAuthState;
  } catch {
    return renderErrorPage("Invalid State", "Could not read authorization state. Please try again.", 400);
  }

  // Verify the browser-bound CSRF cookie matches the state nonce.
  const cookieNonce = parseCookies(request)[OAUTH_NONCE_COOKIE];
  if (!cookieNonce || !(await timingSafeStringEqual(cookieNonce, state.nonce))) {
    return renderErrorPage(
      "Session Mismatch",
      "Your browser session did not match this login attempt. Please start connecting again in the same browser window.",
      400
    );
  }

  let exchanged: { tokens: WhoopTokenResponse; whoopUserId: number; name?: string };
  try {
    exchanged = await exchangeWhoopCode(url.origin, env, code);
  } catch (err) {
    return renderErrorPage(
      "WHOOP Connection Failed",
      err instanceof Error ? err.message : "Token exchange failed.",
      502
    );
  }

  // Persist encrypted tokens atomically inside this user's TokenManager Durable Object.
  const stub = env.TOKEN_MANAGER.get(env.TOKEN_MANAGER.idFromName(String(exchanged.whoopUserId)));
  await stub.storeTokens(exchanged.tokens);

  // Store primary user id for optional Mode B (static Bearer token) and `/` status indicator.
  await env.OAUTH_KV.put(PRIMARY_USER_KV_KEY, String(exchanged.whoopUserId));

  const isHttps = url.protocol === "https:";
  const sessionCookie = buildCookie(
    SESSION_COOKIE_NAME,
    await signToken({ uid: exchanged.whoopUserId }, env.WHOOP_CLIENT_SECRET, SESSION_TTL_MS),
    isHttps,
    Math.floor(SESSION_TTL_MS / 1000)
  );
  const clearNonceCookie = buildCookie(OAUTH_NONCE_COOKIE, "", isHttps, 0);

  const headers = new Headers();
  headers.append("Set-Cookie", clearNonceCookie);
  headers.append("Set-Cookie", sessionCookie);

  if (state.kind === "setup") {
    headers.set("Location", `${url.origin}/?connected=1`);
    return new Response(null, { status: 302, headers });
  }

  const props: SessionProps = {
    whoopUserId: exchanged.whoopUserId,
    name: exchanged.name
  };

  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: state.authReq,
    userId: String(exchanged.whoopUserId),
    metadata: { connected_at: new Date().toISOString() },
    scope: state.authReq.scope,
    props
  });

  headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers });
}

async function handleDisconnect(request: Request, url: URL, env: EnvWithOAuth): Promise<Response> {
  if (!isSameOrigin(request, url.origin)) {
    return renderErrorPage("Forbidden", "Cross-origin disconnect requests are not allowed.", 403);
  }

  const uid = await readBrowserSessionUserId(request, env);
  if (uid === null) {
    return renderErrorPage(
      "Session Required",
      "Re-verify via /setup before disconnecting from the browser, or revoke this app directly inside your WHOOP app settings.",
      403
    );
  }

  const stub = env.TOKEN_MANAGER.get(env.TOKEN_MANAGER.idFromName(String(uid)));
  const tokenRes = await stub.getAccessToken().catch(() => null);
  if (tokenRes?.ok) {
    // Best-effort upstream revocation with WHOOP before wiping local DO storage.
    await whoopDirect.revokeAccess(tokenRes.token).catch(() => undefined);
  }
  await stub.disconnect();

  const primary = await env.OAUTH_KV.get(PRIMARY_USER_KV_KEY);
  if (primary === String(uid)) {
    await env.OAUTH_KV.delete(PRIMARY_USER_KV_KEY);
  }

  // Revoke every MCP OAuth grant issued to this user.
  let cursor: string | undefined;
  do {
    const grants = await env.OAUTH_PROVIDER.listUserGrants(String(uid), { cursor });
    for (const grant of grants.items) {
      await env.OAUTH_PROVIDER.revokeGrant(grant.id, String(uid));
    }
    cursor = grants.cursor;
  } while (cursor);

  return new Response(null, {
    status: 302,
    headers: {
      Location: `${url.origin}/?disconnected=1`,
      "Set-Cookie": buildCookie(SESSION_COOKIE_NAME, "", url.protocol === "https:", 0)
    }
  });
}

// --- Router ------------------------------------------------------------------

function isGetOrHead(request: Request): boolean {
  return request.method === "GET" || request.method === "HEAD";
}

export const defaultHandler = {
  async fetch(request: Request, baseEnv: Env): Promise<Response> {
    const env = baseEnv as EnvWithOAuth;
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/health" && isGetOrHead(request)) {
      return Response.json({
        ok: true,
        configured: Boolean(env.WHOOP_CLIENT_ID && env.WHOOP_CLIENT_SECRET),
        staticBearerEnabled: Boolean(env.MCP_BEARER_TOKEN)
      });
    }

    if (pathname === "/privacy" && isGetOrHead(request)) {
      return renderPrivacyPage();
    }

    if (pathname === "/" && isGetOrHead(request)) {
      return handleHome(request, url, env);
    }

    if (pathname === "/setup" && isGetOrHead(request)) {
      return handleSetup(url, env);
    }

    if (pathname === "/setup/start" && request.method === "GET") {
      if (!env.WHOOP_CLIENT_ID || !env.WHOOP_CLIENT_SECRET) {
        return renderErrorPage(
          "WHOOP Credentials Missing",
          "Set WHOOP_CLIENT_ID and WHOOP_CLIENT_SECRET in Cloudflare Worker settings first.",
          503
        );
      }
      return startWhoopRedirect(url, env, { kind: "setup" });
    }

    if ((pathname === "/authorize" || pathname === "/oauth/authorize") && request.method === "GET") {
      return handleAuthorize(request, url, env);
    }

    if ((pathname === "/callback" || pathname === "/oauth/callback") && request.method === "GET") {
      return handleCallback(request, url, env);
    }

    if (pathname === "/disconnect" && request.method === "POST") {
      return handleDisconnect(request, url, env);
    }

    return new Response("Not Found", { status: 404 });
  }
} satisfies ExportedHandler<Env>;
