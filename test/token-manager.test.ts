import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/types";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class MockDurableObject<E> {
    ctx: DurableObjectState;
    env: E;
    constructor(ctx: DurableObjectState, env: E) {
      this.ctx = ctx;
      this.env = env;
    }
  }
}));

import { TokenManager } from "../src/token-manager";

function createMemoryDoState(): DurableObjectState {
  const store = new Map<string, unknown>();
  return {
    storage: {
      get: async (key: string) => store.get(key),
      put: async (key: string, value: unknown) => {
        store.set(key, value);
      },
      delete: async (key: string) => store.delete(key),
      deleteAll: async () => {
        store.clear();
      }
    }
  } as unknown as DurableObjectState;
}

function makeEnv(secret = "client-secret-v1"): Env {
  return {
    OAUTH_KV: {} as KVNamespace,
    TOKEN_MANAGER: {} as Env["TOKEN_MANAGER"],
    WHOOP_CLIENT_ID: "client-id",
    WHOOP_CLIENT_SECRET: secret
  };
}

describe("TokenManager Durable Object", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("coalesces concurrent refreshes into exactly 1 upstream WHOOP token request", async () => {
    const state = createMemoryDoState();
    const manager = new TokenManager(state, makeEnv());

    // Store a token that is already inside the 60s refresh window.
    await manager.storeTokens({
      access_token: "expiring_tok",
      refresh_token: "ref_v1",
      expires_in: 10
    });

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return new Response(
        JSON.stringify({
          access_token: "rotated_tok_v2",
          refresh_token: "ref_v2",
          expires_in: 3600
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const results = await Promise.all([
      manager.getAccessToken(),
      manager.getAccessToken(),
      manager.getAccessToken(),
      manager.getAccessToken()
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = String(fetchMock.mock.calls[0][1]?.body);
    expect(body).toContain("grant_type=refresh_token");
    expect(body).toContain("refresh_token=ref_v1");
    expect(body).toContain("scope=offline");

    for (const r of results) {
      expect(r).toEqual({ ok: true, token: "rotated_tok_v2" });
    }
  });

  it("skips redundant refresh when failedToken has already been rotated by a sibling caller", async () => {
    const state = createMemoryDoState();
    const manager = new TokenManager(state, makeEnv());

    await manager.storeTokens({
      access_token: "old_tok",
      refresh_token: "ref_1",
      expires_in: 3600
    });

    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: "new_tok",
          refresh_token: "ref_2",
          expires_in: 3600
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    // Caller 1 hits 401 with old_tok → refreshes once.
    expect(await manager.getAccessToken("old_tok")).toEqual({ ok: true, token: "new_tok" });
    // Caller 2 arrives late with the same old_tok → immediately gets new_tok without another refresh.
    expect(await manager.getAccessToken("old_tok")).toEqual({ ok: true, token: "new_tok" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("wipes stored tokens when WHOOP rejects refresh with invalid_grant (400/401)", async () => {
    const state = createMemoryDoState();
    const manager = new TokenManager(state, makeEnv());

    await manager.storeTokens({
      access_token: "tok",
      refresh_token: "revoked_ref",
      expires_in: 10
    });

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })
    );

    expect(await manager.getAccessToken()).toEqual({ ok: false, reason: "revoked" });
    expect(await manager.hasTokens()).toBe(false);
  });

  it("recovers gracefully if WHOOP_CLIENT_SECRET rotates and old ciphertext cannot decrypt", async () => {
    const state = createMemoryDoState();
    const managerOld = new TokenManager(state, makeEnv("old-secret"));
    await managerOld.storeTokens({
      access_token: "tok",
      refresh_token: "ref",
      expires_in: 3600
    });

    const managerNew = new TokenManager(state, makeEnv("rotated-secret"));
    expect(await managerNew.getAccessToken()).toEqual({ ok: false, reason: "not_connected" });
    expect(await managerNew.hasTokens()).toBe(false);
  });
});
