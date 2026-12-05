import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/types";
import {
  WhoopApiError,
  WhoopAuthError,
  WhoopRateLimitError,
  normalizeWhoopTimestamp,
  whoopFetchForUser,
  whoopRequestWithToken
} from "../src/whoop";

describe("normalizeWhoopTimestamp", () => {
  it("expands bare YYYY-MM-DD dates to UTC start/end bounds", () => {
    expect(normalizeWhoopTimestamp("2026-12-01", "start")).toBe("2026-12-01T00:00:00.000Z");
    expect(normalizeWhoopTimestamp("2026-12-05", "end")).toBe("2026-12-05T23:59:59.999Z");
  });

  it("leaves full ISO-8601 timestamps untouched", () => {
    expect(normalizeWhoopTimestamp("2026-12-01T08:30:00Z", "start")).toBe("2026-12-01T08:30:00Z");
  });
});

describe("whoopRequestWithToken", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("passes normalized query parameters and Bearer header to WHOOP API v2", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ records: [{ cycle_id: 1 }], next_token: "abc" }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      })
    );

    const data = await whoopRequestWithToken("tok_abc", "/recovery", {
      start: "2026-12-01",
      end: "2026-12-05",
      limit: 5,
      nextToken: "cursor1"
    });

    expect(data).toEqual({ records: [{ cycle_id: 1 }], next_token: "abc" });
    const [calledUrl, init] = fetchMock.mock.calls[0];
    const parsed = new URL(String(calledUrl));
    expect(parsed.origin).toBe("https://api.prod.whoop.com");
    expect(parsed.pathname).toBe("/developer/v2/recovery");
    expect(parsed.searchParams.get("start")).toBe("2026-12-01T00:00:00.000Z");
    expect(parsed.searchParams.get("end")).toBe("2026-12-05T23:59:59.999Z");
    expect(parsed.searchParams.get("limit")).toBe("5");
    expect(parsed.searchParams.get("nextToken")).toBe("cursor1");
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer tok_abc");
  });

  it("surfaces retry-after seconds on HTTP 429 from X-RateLimit-Reset or Retry-After", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("rate limited", {
        status: 429,
        headers: { "X-RateLimit-Reset": "42" }
      })
    );

    await expect(whoopRequestWithToken("tok", "/recovery")).rejects.toThrow(WhoopRateLimitError);
    await expect(whoopRequestWithToken("tok", "/recovery")).rejects.toThrow("42 seconds");
  });

  it("throws WhoopAuthError on 401/403 and WhoopApiError on 5xx", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("unauthorized", { status: 401 })
    );
    await expect(whoopRequestWithToken("tok", "/recovery")).rejects.toThrow(WhoopAuthError);

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("server error", { status: 502 })
    );
    await expect(whoopRequestWithToken("tok", "/recovery")).rejects.toThrow(WhoopApiError);
  });

  it("retries once on 401 passing the failed token for compare-and-swap refresh", async () => {
    const getAccessToken = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, token: "stale_tok" })
      .mockResolvedValueOnce({ ok: true, token: "fresh_tok" });

    const env = {
      OAUTH_KV: {} as KVNamespace,
      TOKEN_MANAGER: {
        idFromName: vi.fn(() => "do-1"),
        get: vi.fn(() => ({ getAccessToken }))
      } as unknown as Env["TOKEN_MANAGER"]
    } satisfies Env;

    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("expired", { status: 401 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ records: [{ ok: true }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        })
      );

    const result = await whoopFetchForUser(env, 99, "/recovery");
    expect(result).toEqual({ records: [{ ok: true }] });
    expect(getAccessToken).toHaveBeenNthCalledWith(1);
    expect(getAccessToken).toHaveBeenNthCalledWith(2, "stale_tok");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
