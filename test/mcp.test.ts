import { createMcpHandler } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildMcpServer } from "../src/mcp";
import type { Env } from "../src/types";

function makeMockEnv(accessToken = "whoop_live_token"): Env {
  const stub = {
    getAccessToken: vi.fn(async () => ({ ok: true as const, token: accessToken })),
    storeTokens: vi.fn(),
    hasTokens: vi.fn(async () => true),
    disconnect: vi.fn()
  };

  return {
    OAUTH_KV: {} as KVNamespace,
    TOKEN_MANAGER: {
      idFromName: vi.fn(() => "do-id"),
      get: vi.fn(() => stub)
    } as unknown as Env["TOKEN_MANAGER"],
    WHOOP_CLIENT_ID: "cid",
    WHOOP_CLIENT_SECRET: "csec"
  };
}

describe("MCP server (Streamable HTTP)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("lists all 6 WHOOP tools with readOnlyHint annotations", async () => {
    const env = makeMockEnv();
    const handler = createMcpHandler(() => buildMcpServer(env, { whoopUserId: 42 }));

    const req = new Request("https://whoop-mcp.example.workers.dev/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {}
      })
    });

    const res = await handler.fetch(req);
    expect(res.status).toBe(200);

    const raw = await res.text();
    const jsonLine = raw.startsWith("event:")
      ? raw
          .split("\n")
          .find((l) => l.startsWith("data:"))!
          .slice("data:".length)
          .trim()
      : raw;

    const payload = JSON.parse(jsonLine) as {
      result: {
        tools: Array<{
          name: string;
          annotations?: {
            readOnlyHint?: boolean;
            destructiveHint?: boolean;
            idempotentHint?: boolean;
          };
        }>;
      };
    };

    const names = payload.result.tools.map((t) => t.name);
    expect(names).toEqual([
      "whoop_get_today",
      "whoop_get_profile",
      "whoop_get_recovery",
      "whoop_get_sleep",
      "whoop_get_cycles",
      "whoop_get_workouts"
    ]);

    for (const tool of payload.result.tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(tool.annotations?.idempotentHint).toBe(true);
    }
  });

  it("executes whoop_get_today in parallel and returns combined JSON", async () => {
    const env = makeMockEnv();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      return new Response(JSON.stringify({ records: [{ endpoint: url.pathname }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    });

    const handler = createMcpHandler(() => buildMcpServer(env, { whoopUserId: 42 }));
    const req = new Request("https://whoop-mcp.example.workers.dev/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "whoop_get_today", arguments: {} }
      })
    });

    const res = await handler.fetch(req);
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    const raw = await res.text();
    const jsonLine = raw.startsWith("event:")
      ? raw
          .split("\n")
          .find((l) => l.startsWith("data:"))!
          .slice("data:".length)
          .trim()
      : raw;

    const rpc = JSON.parse(jsonLine) as {
      result: { content: Array<{ type: string; text: string }>; isError?: boolean };
    };
    expect(rpc.result.isError).toBeUndefined();
    const parsed = JSON.parse(rpc.result.content[0].text) as Record<string, unknown>;
    expect(parsed.latest_recovery).toEqual({ records: [{ endpoint: "/developer/v2/recovery" }] });
    expect(parsed.latest_sleep).toEqual({ records: [{ endpoint: "/developer/v2/activity/sleep" }] });
    expect(parsed.latest_cycle).toEqual({ records: [{ endpoint: "/developer/v2/cycle" }] });
    expect(parsed.recent_workouts).toEqual({
      records: [{ endpoint: "/developer/v2/activity/workout" }]
    });
  });
});
