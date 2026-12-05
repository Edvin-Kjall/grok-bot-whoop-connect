function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function htmlResponse(body: string, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'"
  );
  return new Response(body, { status, headers });
}

function layout(title: string, content: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      color-scheme: dark light;
      --bg: #0b0d10;
      --card: #141820;
      --border: #252c38;
      --fg: #eef2f6;
      --muted: #9aa4b2;
      --ok: #16ec06;
      --warn: #ffde00;
      --err: #ff4d4f;
      --accent: #38bdf8;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f6f8fa;
        --card: #ffffff;
        --border: #d8dee4;
        --fg: #111827;
        --muted: #57606a;
        --ok: #15803d;
        --warn: #b45309;
        --err: #b91c1c;
        --accent: #0284c7;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--fg);
      line-height: 1.55;
      padding: 2rem 1rem;
    }
    main { max-width: 680px; margin: 0 auto; }
    h1 { font-size: 1.65rem; margin: 0 0 .35rem; }
    h2 { font-size: 1.05rem; margin: 0 0 .75rem; }
    p { margin: 0 0 .85rem; color: var(--muted); }
    a { color: var(--accent); text-decoration: none; }
    a:hover { text-decoration: underline; }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 1.25rem;
      margin: 1rem 0;
    }
    .row {
      display: flex;
      gap: .5rem;
      align-items: center;
      margin: .4rem 0 .9rem;
    }
    code.url {
      flex: 1;
      overflow-x: auto;
      white-space: nowrap;
      padding: .55rem .75rem;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: rgba(127,127,127,.08);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: .88rem;
      color: var(--fg);
    }
    button, .btn {
      display: inline-block;
      cursor: pointer;
      border: 1px solid var(--border);
      background: var(--fg);
      color: var(--bg);
      font-weight: 600;
      font-size: .88rem;
      padding: .55rem .9rem;
      border-radius: 8px;
      text-decoration: none;
    }
    button.secondary, .btn.secondary {
      background: transparent;
      color: var(--fg);
    }
    button.danger {
      background: transparent;
      border-color: var(--err);
      color: var(--err);
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: .4rem;
      font-size: .82rem;
      font-weight: 600;
      padding: .25rem .6rem;
      border-radius: 999px;
      border: 1px solid var(--border);
      margin-right: .4rem;
    }
    .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
    .ok .dot { background: var(--ok); }
    .warn .dot { background: var(--warn); }
    .banner {
      border-left: 3px solid var(--ok);
      padding: .65rem .9rem;
      background: rgba(22, 236, 6, .08);
      border-radius: 6px;
      margin-bottom: 1rem;
      color: var(--fg);
      font-size: .92rem;
    }
    footer {
      margin-top: 2rem;
      font-size: .82rem;
      color: var(--muted);
      display: flex;
      gap: 1rem;
      flex-wrap: wrap;
    }
    ol { margin: .4rem 0 0 1.2rem; padding: 0; color: var(--muted); }
    li { margin: .35rem 0; }
    strong { color: var(--fg); }
  </style>
</head>
<body>
  <main>
    ${content}
    <footer>
      <a href="/">Status</a>
      <a href="/setup">Setup</a>
      <a href="/privacy">Privacy</a>
      <span>Zero health data stored · Live WHOOP API v2 pass-through</span>
    </footer>
  </main>
  <script>
    document.querySelectorAll("[data-copy]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const val = btn.getAttribute("data-copy");
        if (!val) return;
        try {
          await navigator.clipboard.writeText(val);
          const orig = btn.textContent;
          btn.textContent = "Copied";
          setTimeout(() => (btn.textContent = orig), 1500);
        } catch {}
      });
    });
  </script>
</body>
</html>`;
}

export interface HomePageStatus {
  origin: string;
  configured: boolean;
  connected: boolean;
  staticBearerEnabled: boolean;
  canDisconnect: boolean;
  notice?: string;
}

export function renderHomePage(status: HomePageStatus): Response {
  const mcpUrl = `${status.origin}/mcp`;
  const callbackUrl = `${status.origin}/callback`;

  const noticeHtml = status.notice
    ? `<div class="banner">${escapeHtml(status.notice)}</div>`
    : "";

  const configBadge = status.configured
    ? `<span class="badge ok"><span class="dot"></span>WHOOP secrets configured</span>`
    : `<span class="badge warn"><span class="dot"></span>Missing WHOOP_CLIENT_ID / WHOOP_CLIENT_SECRET</span>`;

  const connBadge = status.connected
    ? `<span class="badge ok"><span class="dot"></span>WHOOP connected</span>`
    : `<span class="badge warn"><span class="dot"></span>Not connected yet</span>`;

  const modeBBadge = status.staticBearerEnabled
    ? `<span class="badge ok"><span class="dot"></span>Static Bearer enabled</span>`
    : "";

  const disconnectSection = status.canDisconnect
    ? `<div class="card">
        <h2>Disconnect WHOOP</h2>
        <p>Revokes WHOOP access upstream, wipes your encrypted OAuth tokens from this Worker, and revokes active MCP grants.</p>
        <form method="POST" action="/disconnect">
          <button type="submit" class="danger">Disconnect &amp; Wipe Tokens</button>
        </form>
      </div>`
    : "";

  return htmlResponse(
    layout(
      "WHOOP MCP Server for Grok Bot",
      `
      <h1>WHOOP MCP Server</h1>
      <p>Personal, zero-database remote MCP connector for WHOOP API v2.</p>
      ${noticeHtml}
      <div style="margin-bottom:1rem;">${configBadge}${connBadge}${modeBBadge}</div>

      <div class="card">
        <h2>1. Paste into Grok Bot (Custom Connector)</h2>
        <p>In Grok Bot: <strong>Connect apps → Add a custom connector → Remote HTTPS</strong>.</p>
        <div class="row">
          <code class="url">${escapeHtml(mcpUrl)}</code>
          <button type="button" data-copy="${escapeHtml(mcpUrl)}">Copy</button>
        </div>

        <h2>2. WHOOP Developer App Redirect URI</h2>
        <p>Make sure this exact Redirect URI is saved in your <a href="https://developer.whoop.com/dashboard" target="_blank" rel="noreferrer">WHOOP Developer Dashboard</a> app:</p>
        <div class="row">
          <code class="url">${escapeHtml(callbackUrl)}</code>
          <button type="button" class="secondary" data-copy="${escapeHtml(callbackUrl)}">Copy</button>
        </div>
      </div>

      <div class="card">
        <h2>Quick Actions</h2>
        <p>Using OAuth 2.1? Just paste the <code>/mcp</code> URL into Grok Bot and click Sign in — no separate setup needed. Using static Bearer token mode or want to test WHOOP auth now?</p>
        <a class="btn" href="/setup">Open WHOOP Setup</a>
      </div>

      ${disconnectSection}
      `
    )
  );
}

export function renderSetupPage(options: {
  origin: string;
  configured: boolean;
  connected: boolean;
  staticBearerEnabled: boolean;
}): Response {
  const mcpUrl = `${options.origin}/mcp`;
  const callbackUrl = `${options.origin}/callback`;

  const actionHtml = options.configured
    ? `<a class="btn" href="/setup/start">${options.connected ? "Reconnect WHOOP" : "Connect WHOOP"}</a>`
    : `<p><strong>Missing secrets:</strong> Set <code>WHOOP_CLIENT_ID</code> and <code>WHOOP_CLIENT_SECRET</code> in your Cloudflare Worker settings (Variables &amp; Secrets), then refresh this page.</p>`;

  const staticHtml = options.staticBearerEnabled
    ? `<div class="card">
        <h2>Static Bearer Token Mode (Active)</h2>
        <p>After clicking <strong>Connect WHOOP</strong> above, paste these values into your MCP client or xAI API config:</p>
        <ol>
          <li><strong>Server URL:</strong> <code>${escapeHtml(mcpUrl)}</code></li>
          <li><strong>Header:</strong> <code>Authorization: Bearer &lt;your MCP_BEARER_TOKEN&gt;</code></li>
        </ol>
      </div>`
    : "";

  return htmlResponse(
    layout(
      "Setup — WHOOP MCP Server",
      `
      <h1>Connect Your WHOOP Account</h1>
      <p>Authorize this Worker to read your WHOOP recovery, sleep, cycle, workout, and profile data on demand.</p>

      <div class="card">
        <h2>Authorize WHOOP</h2>
        <p>Confirm <code>${escapeHtml(callbackUrl)}</code> is listed as a Redirect URI on your WHOOP Developer app, then click below:</p>
        ${actionHtml}
      </div>

      ${staticHtml}
      `
    )
  );
}

export function renderPrivacyPage(): Response {
  return htmlResponse(
    layout(
      "Privacy Policy — WHOOP MCP Server",
      `
      <h1>Privacy Policy</h1>
      <p>This is a self-hosted, single-owner Cloudflare Worker that connects your WHOOP account to your AI assistant over the Model Context Protocol (MCP).</p>

      <div class="card">
        <h2>Zero Permanent Health Data Storage</h2>
        <p>This server acts strictly as a stateless pass-through to the official WHOOP API v2. Your recovery, sleep, cycle, workout, and body measurement payloads are <strong>never</strong> written to KV, D1, R2, Durable Objects, or logs.</p>
      </div>

      <div class="card">
        <h2>Token Storage &amp; Encryption</h2>
        <p>Only your WHOOP OAuth access and refresh tokens are stored (encrypted with AES-256-GCM inside your private Cloudflare Durable Object) solely to keep your connection active and safely handle WHOOP's rotating refresh tokens. OAuth client registrations and MCP grants are stored in your private Cloudflare KV namespace.</p>
      </div>

      <div class="card">
        <h2>Zero AI Training</h2>
        <p>This server does not collect analytics, share data with third parties, or train any machine learning models. Data flows directly from WHOOP to the MCP client you explicitly authorize.</p>
      </div>

      <div class="card">
        <h2>Instant Revocation</h2>
        <p>You can revoke access at any time from your WHOOP app settings or via the Disconnect button on this Worker's home page. When access is revoked, stored OAuth tokens are permanently wiped immediately.</p>
      </div>
      `
    )
  );
}

export function renderErrorPage(title: string, message: string, status = 400): Response {
  return htmlResponse(
    layout(
      title,
      `
      <h1>${escapeHtml(title)}</h1>
      <div class="card">
        <p style="color:var(--fg);">${escapeHtml(message)}</p>
        <a class="btn secondary" href="/">Back to status</a>
      </div>
      `
    ),
    status
  );
}
