/**
 * Stateless MCP server registering 6 read-only WHOOP API v2 tools.
 *
 * Every tool carries `{ readOnlyHint: true, destructiveHint: false, idempotentHint: true }`
 * so Grok Bot and other MCP hosts run them automatically without blocking on Auto Review popups.
 * Zero health payloads are persisted anywhere—every call passes live WHOOP v2 data straight through.
 */

import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Env, SessionProps } from "./types";
import {
  WhoopApiError,
  WhoopAuthError,
  WhoopRateLimitError,
  createUserWhoopClient
} from "./whoop";

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true
} as const;

const collectionQuerySchema = z.object({
  start: z
    .string()
    .optional()
    .describe(
      "Optional start date or ISO-8601 UTC timestamp (inclusive), e.g. '2026-12-01' or '2026-12-01T00:00:00.000Z'."
    ),
  end: z
    .string()
    .optional()
    .describe(
      "Optional end date or ISO-8601 UTC timestamp (inclusive), e.g. '2026-12-05' or '2026-12-05T23:59:59.999Z'."
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(25)
    .optional()
    .describe("Maximum records per page (1-25; WHOOP default is 10)."),
  nextToken: z
    .string()
    .optional()
    .describe("Pagination cursor returned as `next_token` from a previous call.")
});

function okJson(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }]
  };
}

function errText(error: unknown) {
  let message: string;
  if (
    error instanceof WhoopRateLimitError ||
    error instanceof WhoopAuthError ||
    error instanceof WhoopApiError
  ) {
    message = error.message;
  } else if (error instanceof Error) {
    message = `Unexpected WHOOP tool error: ${error.message}`;
  } else {
    message = "Unexpected WHOOP tool error.";
  }

  return {
    isError: true,
    content: [{ type: "text" as const, text: message }]
  };
}

async function runTool<T>(fn: () => Promise<T>) {
  try {
    return okJson(await fn());
  } catch (error) {
    return errText(error);
  }
}

export function buildMcpServer(env: Env, props: SessionProps): McpServer {
  const server = new McpServer(
    { name: "whoop-mcp", version: "1.0.0" },
    {
      // Tool definitions are identical for every user and safe to cache publicly.
      cacheHints: {
        "tools/list": { ttlMs: 3_600_000, cacheScope: "public" }
      }
    }
  );

  const client = createUserWhoopClient(env, props.whoopUserId);

  server.registerTool(
    "whoop_get_today",
    {
      title: "Get Today's WHOOP Snapshot",
      description:
        "Fetches the user's latest WHOOP recovery, sleep, physiological cycle (strain), and recent workouts in a single parallel call. Best first tool for 'How am I doing today?' or morning briefings.",
      inputSchema: z.object({}),
      annotations: READ_ONLY_ANNOTATIONS
    },
    async () =>
      runTool(async () => {
        const [recoveryRes, sleepRes, cycleRes, workoutRes] = await Promise.allSettled([
          client.recoveries({ limit: 2 }),
          client.sleeps({ limit: 3 }),
          client.cycles({ limit: 2 }),
          client.workouts({ limit: 5 })
        ]);

        // If every upstream call failed (e.g. expired auth or 429), surface the root error cleanly.
        const settled = [recoveryRes, sleepRes, cycleRes, workoutRes];
        if (settled.every((r) => r.status === "rejected")) {
          throw (settled[0] as PromiseRejectedResult).reason;
        }

        const unwrap = <T>(res: PromiseSettledResult<T>) =>
          res.status === "fulfilled"
            ? res.value
            : { error: res.reason instanceof Error ? res.reason.message : "Failed to fetch" };

        return {
          fetched_at: new Date().toISOString(),
          latest_recovery: unwrap(recoveryRes),
          latest_sleep: unwrap(sleepRes),
          latest_cycle: unwrap(cycleRes),
          recent_workouts: unwrap(workoutRes)
        };
      })
  );

  server.registerTool(
    "whoop_get_profile",
    {
      title: "Get WHOOP Profile & Body Measurements",
      description:
        "Fetches the user's basic WHOOP profile (name, email, user_id) and body measurements (height, weight, max heart rate) live from WHOOP API v2.",
      inputSchema: z.object({}),
      annotations: READ_ONLY_ANNOTATIONS
    },
    async () =>
      runTool(async () => {
        const [profile, bodyMeasurement] = await Promise.all([
          client.profile(),
          client.bodyMeasurement()
        ]);
        return {
          profile,
          body_measurement: bodyMeasurement
        };
      })
  );

  server.registerTool(
    "whoop_get_recovery",
    {
      title: "Get WHOOP Recovery Scores",
      description:
        "Fetches WHOOP recovery records (recovery score 0-100, HRV RMSSD in ms, resting heart rate, SpO2 %, skin temperature) live from GET /developer/v2/recovery.",
      inputSchema: collectionQuerySchema,
      annotations: READ_ONLY_ANNOTATIONS
    },
    async (args) => runTool(() => client.recoveries(args))
  );

  server.registerTool(
    "whoop_get_sleep",
    {
      title: "Get WHOOP Sleep Sessions",
      description:
        "Fetches WHOOP sleep and nap records (sleep stages, efficiency, performance %, respiratory rate, sleep need/debt) live from GET /developer/v2/activity/sleep.",
      inputSchema: collectionQuerySchema,
      annotations: READ_ONLY_ANNOTATIONS
    },
    async (args) => runTool(() => client.sleeps(args))
  );

  server.registerTool(
    "whoop_get_cycles",
    {
      title: "Get WHOOP Physiological Cycles (Day Strain)",
      description:
        "Fetches WHOOP daily physiological cycles (day strain 0-21, kilojoules, average and max heart rate) live from GET /developer/v2/cycle.",
      inputSchema: collectionQuerySchema,
      annotations: READ_ONLY_ANNOTATIONS
    },
    async (args) => runTool(() => client.cycles(args))
  );

  server.registerTool(
    "whoop_get_workouts",
    {
      title: "Get WHOOP Workouts",
      description:
        "Fetches WHOOP workout activities (sport, strain, kilojoules, average/max heart rate, heart rate zone durations, distance) live from GET /developer/v2/activity/workout.",
      inputSchema: collectionQuerySchema,
      annotations: READ_ONLY_ANNOTATIONS
    },
    async (args) => runTool(() => client.workouts(args))
  );

  return server;
}
