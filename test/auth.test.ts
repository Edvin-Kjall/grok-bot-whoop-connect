import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultHandler } from "../src/auth";
import type { Env } from "../src/types";

function createMemoryKv(): KVNamespace {
  const map = new Map<string, string>();
  return {
    get: async (key: string) => map.get(key) ?? null,
    put: async (key: string, value: string) => {
      map.set(key, value);
    },
    delete: async (key: string) => {
      map.delete(key);
    }
  } as unknown as KVNamespace;
}

function createMockEnv(overrides?: Partial<Env>) {
  const kv = createMemoryKv();
  const storeTokens = vi.fn(async () => undefined);
  const hasTokens = vi.fn(async () => false);
  const disconnect = vi.fn(async () => undefined);
  const getAccessToken = vi.fn(async () => ({ ok: false as const, reason: "not_connected" as const }));

  const env = {
    OAUTH_KV: kv,
    TOKEN_MANAGER: {
      idFromName: vi.fn(() => "do-id"),
      get: vi.fn(() => ({ storeTokens, hasTokens, disconnect, getAccessToken }))
    } as unknown as Env["TOKEN_MANAGER"],
    WHOOP_CLIENT_ID: "test-cid",
    WHOOP_CLIENT_SECRET: "test-csec",
    ...overrides
  } satisfies Env;

  return { env, storeTokens };
}

describe("auth routes (CSRF, single-use state, disconnect)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("binds OAuth state to a browser cookie and rejects replayed callbacks", async () => {
    const { env, storeTokens } = createMockEnv();

    // 1. Start /setup/start → redirects to WHOOP with short state + HttpOnly nonce cookie.
    const startRes = await defaultHandler.fetch(
      new Request("https://whoop-mcp.example.workers.dev/setup/start"),
      env
    );
    expect(startRes.status).toBe(302);

    const location = new URL(startRes.headers.get("Location")!);
    expect(location.origin).toBe("https://api.prod.whoop.com");
    const state = location.searchParams.get("state")!;
    expect(state.length).toBeGreaterThanOrEqual(8);
    expect(state.length).toBeLessThanOrEqual(64);

    const setCookie = startRes.headers.get("Set-Cookie")!;
    const nonceCookiePair = setCookie.split(";")[0];

    // 2. Callback WITHOUT the browser cookie must fail (login-CSRF protection).
    const csrfRes = await defaultHandler.fetch(
      new Request(`https://whoop-mcp.example.workers.dev/callback?code=abc&state=${state}`),
      env
    );
    expect(csrfRes.status).toBe(400);
    expect(storeTokens).not.toHaveBeenCalled();

    // 3. Replaying the same state (even WITH the cookie) must fail because state is single-use!
    const replayRes = await defaultHandler.fetch(
      new Request(`https://whoop-mcp.example.workers.dev/callback?code=abc&state=${state}`, {
        headers: { Cookie: nonceCookiePair }
      }),
      env
    );
    expect(replayRes.status).toBe(400);
    expect(storeTokens).not.toHaveBeenCalled();
  });

  it("rejects cross-origin POST /disconnect requests", async () => {
    const { env } = createMockEnv();
    const res = await defaultHandler.fetch(
      new Request("https://whoop-mcp.example.workers.dev/disconnect", {
        method: "POST",
        headers: { Origin: "https://evil.example" }
      }),
      env
    );
    expect(res.status).toBe(403);
  });
});
