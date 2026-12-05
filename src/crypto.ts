/**
 * Web Crypto helpers for zero-config key derivation, AES-256-GCM sealing,
 * HMAC-signed browser session cookies, and constant-time token comparison.
 *
 * Design goal: users only ever supply `WHOOP_CLIENT_ID` and `WHOOP_CLIENT_SECRET`.
 * Separate encryption and signing keys are derived automatically via HKDF-SHA256
 * with domain-separated `info` labels (with an optional `TOKEN_ENCRYPTION_KEY` override).
 */

import type { SealedEnvelope } from "./types";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const HKDF_SALT = encoder.encode("grok-bot-whoop-connect:v1");
const AES_INFO = encoder.encode("whoop-token-aes-256-gcm");
const HMAC_INFO = encoder.encode("browser-session-hmac-sha256");

export function toBase64(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (let i = 0; i < view.length; i++) {
    binary += String.fromCharCode(view[i]);
  }
  return btoa(binary);
}

export function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function toBase64Url(bytes: ArrayBuffer | Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  return fromBase64(padded);
}

/** Generates a cryptographically strong URL-safe random token (default: 24 bytes → 32 chars). */
export function randomUrlToken(byteLength = 24): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(new ArrayBuffer(byteLength))));
}

async function importHkdfBase(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]);
}

/**
 * Resolves the AES-256-GCM key used to seal WHOOP OAuth tokens inside Durable Object storage.
 * Prefers an explicit 32-byte base64 `TOKEN_ENCRYPTION_KEY` if set; otherwise derives a
 * 256-bit key deterministically from `WHOOP_CLIENT_SECRET` via HKDF-SHA256.
 */
export async function resolveAesKey(
  clientSecret: string,
  explicitBase64Key?: string
): Promise<CryptoKey> {
  if (explicitBase64Key && explicitBase64Key.trim().length > 0) {
    const raw = fromBase64(explicitBase64Key.trim());
    if (raw.byteLength !== 32) {
      throw new Error("TOKEN_ENCRYPTION_KEY must decode to exactly 32 bytes (base64)");
    }
    return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  }

  if (!clientSecret) {
    throw new Error("WHOOP_CLIENT_SECRET is not configured");
  }

  const base = await importHkdfBase(clientSecret);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: HKDF_SALT, info: AES_INFO },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

/** Encrypts a JSON-serializable object into a versioned AES-256-GCM envelope with a fresh 96-bit IV. */
export async function sealJson<T>(key: CryptoKey, value: T): Promise<SealedEnvelope> {
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const plaintext = encoder.encode(JSON.stringify(value));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
  return { v: 1, iv: toBase64(iv), ct: toBase64(ct) };
}

/** Decrypts and parses a versioned AES-256-GCM envelope. */
export async function unsealJson<T>(key: CryptoKey, envelope: SealedEnvelope): Promise<T> {
  const iv = fromBase64(envelope.iv);
  const ct = fromBase64(envelope.ct);
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
  return JSON.parse(decoder.decode(plaintext)) as T;
}

async function resolveHmacKey(secret: string): Promise<CryptoKey> {
  if (!secret) {
    throw new Error("WHOOP_CLIENT_SECRET is not configured");
  }
  const base = await importHkdfBase(secret);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: HKDF_SALT, info: HMAC_INFO },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"]
  );
}

interface SignedPayload<T> {
  p: T;
  exp: number;
  n: string;
}

/** Signs a small JSON payload into a URL-safe HMAC-SHA256 token with a bounded TTL. */
export async function signToken<T>(
  payload: T,
  secret: string,
  ttlMs: number = 10 * 60_000
): Promise<string> {
  const wrapped: SignedPayload<T> = {
    p: payload,
    exp: Date.now() + ttlMs,
    n: randomUrlToken(12)
  };
  const body = toBase64Url(encoder.encode(JSON.stringify(wrapped)));
  const key = await resolveHmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  return `${body}.${toBase64Url(sig)}`;
}

/** Verifies an HMAC-signed token and returns its payload, or `null` if tampered or expired. */
export async function verifyToken<T>(token: string, secret: string): Promise<T | null> {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;

  const body = token.slice(0, dot);
  const sigPart = token.slice(dot + 1);
  if (!body || !sigPart) return null;

  try {
    const key = await resolveHmacKey(secret);
    const sig = fromBase64Url(sigPart);
    const valid = await crypto.subtle.verify("HMAC", key, sig, encoder.encode(body));
    if (!valid) return null;

    const wrapped = JSON.parse(decoder.decode(fromBase64Url(body))) as SignedPayload<T>;
    if (typeof wrapped.exp !== "number" || Date.now() > wrapped.exp) return null;
    return wrapped.p;
  } catch {
    return null;
  }
}

/**
 * Constant-time string comparison via SHA-256 digest equality.
 * Hashing both inputs first prevents length-based timing side channels.
 */
export async function timingSafeStringEqual(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b))
  ]);
  const va = new Uint8Array(da);
  const vb = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < va.length; i++) {
    diff |= va[i] ^ vb[i];
  }
  return diff === 0;
}
