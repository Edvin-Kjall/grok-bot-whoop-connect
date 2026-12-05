import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { TokenManager } from "./token-manager";

export interface Env {
  OAUTH_KV: KVNamespace;
  TOKEN_MANAGER: DurableObjectNamespace<TokenManager>;
  WHOOP_CLIENT_ID?: string;
  WHOOP_CLIENT_SECRET?: string;
  /** Optional static Bearer token for Mode B (Grok CLI / xAI API / custom header). */
  MCP_BEARER_TOKEN?: string;
  /** Optional 32-byte base64 AES-GCM key override (defaults to HKDF from WHOOP_CLIENT_SECRET). */
  TOKEN_ENCRYPTION_KEY?: string;
}

export type EnvWithOAuth = Env & {
  OAUTH_PROVIDER: OAuthHelpers;
};

/** Decrypted props sealed inside MCP access tokens & grants by workers-oauth-provider. */
export interface SessionProps {
  whoopUserId: number;
  name?: string;
}

export interface WhoopTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope?: string;
  token_type?: string;
}

export interface StoredWhoopTokens {
  access_token: string;
  refresh_token: string;
  expires_at: number; // epoch ms
}

export interface SealedEnvelope {
  v: 1;
  iv: string; // base64, 12 bytes
  ct: string; // base64 ciphertext + GCM tag
}
