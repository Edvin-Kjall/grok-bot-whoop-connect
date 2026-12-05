/**
 * Cloudflare Worker entry point for the WHOOP Remote MCP Server.
 *
 * Wraps the entire Worker in `@cloudflare/workers-oauth-provider`:
 * - `POST /mcp` → stateless MCP v2 Streamable HTTP handler (`@modelcontextprotocol/server`)
 * - `/.well-known/*`, `/register`, `/token` → OAuth 2.1 + DCR + CIMD + PKCE S256
 * - `/`, `/setup`, `/authorize`, `/callback`, `/disconnect`, `/privacy`, `/health` → `defaultHandler`
 * - Optional Mode B (`MCP_BEARER_TOKEN`) → `resolveExternalToken` with constant-time comparison
 */

import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { PRIMARY_USER_KV_KEY, defaultHandler } from "./auth";
import { timingSafeStringEqual } from "./crypto";
import { buildMcpServer } from "./mcp";
import type { Env, SessionProps } from "./types";

const apiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const props = (ctx as ExecutionContext & { props?: SessionProps }).props;
    if (!props || typeof props.whoopUserId !== "number") {
      return new Response("Unauthorized", { status: 401 });
    }

    // Stateless MCP: instantiate a lightweight server per request so any Worker isolate can serve it.
    const handler = createMcpHandler(() => buildMcpServer(env, props));
    return handler.fetch(request);
  }
} satisfies ExportedHandler<Env>;

// Cache one OAuthProvider per request origin so the Worker works zero-config on any
// `*.workers.dev` subdomain, custom domain, or localhost without hardcoding `MCP_RESOURCE`.
const providersByOrigin = new Map<string, OAuthProvider<Env>>();

function getProviderForOrigin(origin: string): OAuthProvider<Env> {
  const cached = providersByOrigin.get(origin);
  if (cached) return cached;

  const resource = `${origin}/mcp`;
  const provider = new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler,
    defaultHandler,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    clientIdMetadataDocumentEnabled: true,
    resourceMetadata: {
      resource,
      resource_name: "WHOOP MCP Server"
    },
    // Mode B: optional static `Authorization: Bearer <MCP_BEARER_TOKEN>` fallback
    // for Grok CLI, xAI Responses API, or custom header connector setups.
    resolveExternalToken: async ({ token, env }) => {
      if (!env.MCP_BEARER_TOKEN) return null;
      const matches = await timingSafeStringEqual(token, env.MCP_BEARER_TOKEN);
      if (!matches) return null;

      const primaryUserId = await env.OAUTH_KV.get(PRIMARY_USER_KV_KEY);
      if (!primaryUserId) return null;

      const whoopUserId = Number(primaryUserId);
      if (!Number.isFinite(whoopUserId)) return null;

      return {
        props: { whoopUserId } satisfies SessionProps,
        audience: resource
      };
    }
  });

  if (providersByOrigin.size > 16) {
    providersByOrigin.clear();
  }
  providersByOrigin.set(origin, provider);
  return provider;
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const origin = new URL(request.url).origin;
    return getProviderForOrigin(origin).fetch(request, env, ctx);
  }
} satisfies ExportedHandler<Env>;

export { TokenManager } from "./token-manager";
