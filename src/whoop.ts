/**
 * Typed stateless pass-through client for WHOOP Developer API v2.
 *
 * Smart ergonomics built in:
 * - Bare YYYY-MM-DD dates from LLMs are automatically normalized to full ISO-8601 UTC bounds
 *   (`start` → `T00:00:00.000Z`, `end` → `T23:59:59.999Z`), preventing WHOOP HTTP 400 errors.
 * - Automatic single retry with compare-and-swap refresh (`getAccessToken(failedToken)`) on 401.
 * - Clean HTTP 429 rate-limit messages reading both `Retry-After` and WHOOP's `X-RateLimit-Reset`.
 */

import type { Env } from "./types";

const WHOOP_API_BASE = "https://api.prod.whoop.com/developer/v2";
const BARE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface CollectionParams {
  start?: string;
  end?: string;
  limit?: number;
  nextToken?: string;
}

export interface CollectionPage<T = Record<string, unknown>> {
  records: T[];
  next_token?: string;
}

export interface WhoopProfileBasic {
  user_id: number;
  email?: string;
  first_name?: string;
  last_name?: string;
}

export class WhoopApiError extends Error {
  constructor(
    message: string,
    public readonly status: number
  ) {
    super(message);
    this.name = "WhoopApiError";
  }
}

export class WhoopRateLimitError extends WhoopApiError {
  constructor(public readonly retryAfterSeconds: number) {
    super(
      `WHOOP API rate limit reached (HTTP 429). Please retry after ${retryAfterSeconds} seconds.`,
      429
    );
    this.name = "WhoopRateLimitError";
  }
}

export class WhoopAuthError extends WhoopApiError {
  constructor(
    message = "WHOOP authorization expired or was revoked. Please reconnect your WHOOP connector.",
    status = 401
  ) {
    super(message, status);
    this.name = "WhoopAuthError";
  }
}

/**
 * Normalizes bare calendar dates (`YYYY-MM-DD`) into full ISO-8601 UTC timestamps required
 * by WHOOP API v2, while passing full ISO-8601 timestamps through unchanged.
 */
export function normalizeWhoopTimestamp(value: string, bound: "start" | "end"): string {
  const trimmed = value.trim();
  if (BARE_DATE_RE.test(trimmed)) {
    return bound === "start" ? `${trimmed}T00:00:00.000Z` : `${trimmed}T23:59:59.999Z`;
  }
  return trimmed;
}

function parseRetrySeconds(headers: Headers): number {
  const raw = headers.get("Retry-After") ?? headers.get("X-RateLimit-Reset");
  if (!raw) return 60;

  const asNum = Number(raw);
  if (Number.isFinite(asNum) && asNum > 0) return Math.ceil(asNum);

  const asDate = Date.parse(raw);
  if (Number.isFinite(asDate)) {
    const diff = Math.ceil((asDate - Date.now()) / 1000);
    if (diff > 0) return diff;
  }
  return 60;
}

export async function whoopRequestWithToken<T = Record<string, unknown>>(
  accessToken: string,
  path: string,
  params?: CollectionParams,
  method: "GET" | "DELETE" = "GET"
): Promise<T | null> {
  const url = new URL(`${WHOOP_API_BASE}${path}`);
  if (params?.start) url.searchParams.set("start", normalizeWhoopTimestamp(params.start, "start"));
  if (params?.end) url.searchParams.set("end", normalizeWhoopTimestamp(params.end, "end"));
  if (params?.nextToken) url.searchParams.set("nextToken", params.nextToken);
  if (params?.limit !== undefined) url.searchParams.set("limit", String(params.limit));

  const res = await fetch(url.toString(), {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json"
    }
  });

  if (res.status === 429) {
    throw new WhoopRateLimitError(parseRetrySeconds(res.headers));
  }
  if (res.status === 401 || res.status === 403) {
    throw new WhoopAuthError(undefined, res.status);
  }
  if (res.status === 404) {
    return null;
  }
  if (res.status === 204) {
    return {} as T;
  }
  if (!res.ok) {
    throw new WhoopApiError(`WHOOP API ${method} ${path} failed with HTTP ${res.status}.`, res.status);
  }

  return (await res.json()) as T;
}

/**
 * Fetches a WHOOP v2 endpoint for an authenticated user via their `TokenManager` DO.
 * If WHOOP returns 401 (e.g. token expired early), asks `TokenManager` for a compare-and-swap
 * refresh passing the failed token, then retries once.
 */
export async function whoopFetchForUser<T = Record<string, unknown>>(
  env: Env,
  whoopUserId: number,
  path: string,
  params?: CollectionParams
): Promise<T | null> {
  const stub = env.TOKEN_MANAGER.get(env.TOKEN_MANAGER.idFromName(String(whoopUserId)));

  const first = await stub.getAccessToken();
  if (!first.ok) {
    if (first.reason === "misconfigured") {
      throw new WhoopApiError(
        "Server is missing WHOOP_CLIENT_ID or WHOOP_CLIENT_SECRET. Configure both Worker secrets in Cloudflare.",
        500
      );
    }
    throw new WhoopAuthError();
  }

  try {
    return await whoopRequestWithToken<T>(first.token, path, params);
  } catch (err) {
    if (!(err instanceof WhoopAuthError) || err.status !== 401) {
      throw err;
    }

    // Pass `first.token` so TokenManager only refreshes if no sibling request already rotated it.
    const refreshed = await stub.getAccessToken(first.token);
    if (!refreshed.ok) {
      throw new WhoopAuthError();
    }
    return whoopRequestWithToken<T>(refreshed.token, path, params);
  }
}

/** Direct WHOOP calls used during OAuth login and disconnect (when a raw access token is in hand). */
export const whoopDirect = {
  profile: (accessToken: string) =>
    whoopRequestWithToken<WhoopProfileBasic>(accessToken, "/user/profile/basic"),
  revokeAccess: (accessToken: string) =>
    whoopRequestWithToken<Record<string, never>>(accessToken, "/user/access", undefined, "DELETE")
};

export function createUserWhoopClient(env: Env, whoopUserId: number) {
  return {
    profile: () => whoopFetchForUser<WhoopProfileBasic>(env, whoopUserId, "/user/profile/basic"),
    bodyMeasurement: () =>
      whoopFetchForUser<Record<string, unknown>>(env, whoopUserId, "/user/measurement/body"),
    recoveries: (params?: CollectionParams) =>
      whoopFetchForUser<CollectionPage>(env, whoopUserId, "/recovery", params),
    sleeps: (params?: CollectionParams) =>
      whoopFetchForUser<CollectionPage>(env, whoopUserId, "/activity/sleep", params),
    cycles: (params?: CollectionParams) =>
      whoopFetchForUser<CollectionPage>(env, whoopUserId, "/cycle", params),
    workouts: (params?: CollectionParams) =>
      whoopFetchForUser<CollectionPage>(env, whoopUserId, "/activity/workout", params)
  };
}
