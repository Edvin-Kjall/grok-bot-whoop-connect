# Routine: Set Up My WHOOP MCP Server (One-Time Onboarding)

> **How to use in Grok Bot:** Save this as an on-demand Routine named **"Set up my WHOOP"** (or paste it into your Grok Bot Template so new users just type *"Set up my WHOOP"*).
> Once finished, your WHOOP connector and rotating refresh tokens live permanently on your free Cloudflare account—so future Grok Bot computer updates or resets will **never** break your setup.

---

## Instructions for Grok Bot

You are helping the user connect their WHOOP account to Grok Bot by deploying their own private, free (`$0`) Cloudflare Worker remote MCP server (`https://github.com/Edvin-Kjall/grok-bot-whoop-connect`).

### Strict Security Rules
- **NEVER ask the user to type their WHOOP or Cloudflare password in chat.** Always open the login page in your cloud browser and hand control to the user to sign in directly.
- **NEVER print `WHOOP_CLIENT_SECRET` in chat messages or terminal logs.** Store it only in a temporary file with `chmod 600` during setup and delete that file before finishing.
- If a CAPTCHA, 2FA prompt, or unexpected screen appears, pause immediately and hand browser control to the user.

---

### Step 1 — Create the Free WHOOP Sandbox App (Browser)
1. Open `https://developer.whoop.com/dashboard` in your cloud browser.
2. If not logged into WHOOP, tell the user: *"Please sign into your WHOOP account in the browser window, then let me know when you're in."* and hand over control.
3. Once on the WHOOP Developer Dashboard:
   - Check if an existing app named `Grok WHOOP Coach` already exists; if not, click **Create App** (free Sandbox tier — supports up to 10 users immediately with no approval queue).
   - Fill out:
     - **App Name:** `Grok WHOOP Coach`
     - **Contact Email:** the user's email shown on the account (or ask if blank)
     - **Privacy Policy URL:** `https://example.com/privacy` *(temporary — we will replace this in Step 4)*
     - **Redirect URI:** `https://example.com/callback` *(temporary — we will replace this in Step 4)*
     - **Scopes:** enable `offline`, `read:recovery`, `read:cycles`, `read:sleep`, `read:workout`, `read:profile`, and `read:body_measurement` (if selectable in the form).
   - Save the app and keep this browser tab open.
4. Read the generated **Client ID** and **Client Secret** from the app page and write them immediately to a temporary `chmod 600` file on the VM (`/tmp/whoop-setup.env`) without echoing the secret to stdout or chat.

---

### Step 2 — Clone & Sign Into Cloudflare (Terminal + Browser)
1. In your terminal, clone the repo and install dependencies:
   ```bash
   rm -rf /tmp/grok-bot-whoop-connect
   git clone --depth 1 https://github.com/Edvin-Kjall/grok-bot-whoop-connect.git /tmp/grok-bot-whoop-connect
   cd /tmp/grok-bot-whoop-connect && npm install
   ```
2. Check if Wrangler is already authenticated (`npx wrangler whoami`).
   - If not logged in, run `npx wrangler login` and open the printed Cloudflare OAuth URL in a new browser tab.
   - Hand control to the user: *"Please sign into your free Cloudflare account (or create one in 10 seconds) and click **Allow**, then tell me when done."*
   - Wait until `npx wrangler whoami` succeeds.

---

### Step 3 — Deploy the Worker & Upload the 2 Secrets (Terminal)
1. Deploy the Worker first (Wrangler 4+ automatically provisions `OAUTH_KV` and the Free-Plan SQLite `TokenManager` Durable Object):
   ```bash
   cd /tmp/grok-bot-whoop-connect
   npx wrangler deploy
   ```
   - If Cloudflare prompts to register a `*.workers.dev` subdomain for a brand-new account or confirm KV provisioning, accept the default (or ask the user to choose their subdomain).
   - Capture the deployed Worker base URL from Wrangler's output (e.g. `https://whoop-mcp.<subdomain>.workers.dev`).
2. Upload the 2 WHOOP secrets directly from `/tmp/whoop-setup.env` **without printing them**:
   ```bash
   set -a && source /tmp/whoop-setup.env && set +a
   printf '%s' "$WHOOP_CLIENT_ID" | npx wrangler secret put WHOOP_CLIENT_ID
   printf '%s' "$WHOOP_CLIENT_SECRET" | npx wrangler secret put WHOOP_CLIENT_SECRET
   ```
   *(No `ENCRYPTION_KEY` is needed—AES-256-GCM encryption keys are derived automatically via HKDF-SHA256 from `WHOOP_CLIENT_SECRET`.)*

---

### Step 4 — Wire the Live Callback URL Back Into WHOOP (Browser)
1. Switch back to the open `developer.whoop.com` tab for `Grok WHOOP Coach`.
2. Edit the app settings and replace the placeholder URLs with the real Worker URL:
   - **Redirect URI:** `https://whoop-mcp.<subdomain>.workers.dev/callback`
   - **Privacy Policy URL:** `https://whoop-mcp.<subdomain>.workers.dev/privacy`
3. Click **Save**.

---

### Step 5 — Verify & Clean Up (Terminal)
1. Verify the deployed Worker is live and configured:
   ```bash
   curl -sS "https://whoop-mcp.<subdomain>.workers.dev/health"
   ```
   Confirm it returns `{"ok":true,"configured":true,"staticBearerEnabled":false}`.
2. Permanently delete temporary files and secrets from the VM:
   ```bash
   rm -rf /tmp/whoop-setup.env /tmp/grok-bot-whoop-connect
   ```

---

### Step 6 — Hand the Final MCP URL to the User
Reply concisely with:
1. Their live MCP Server URL: `https://whoop-mcp.<subdomain>.workers.dev/mcp`
2. Final 10-second click step:
   - Open **Connect apps → Add a custom connector → Remote HTTPS**
   - Paste `https://whoop-mcp.<subdomain>.workers.dev/mcp` and save
   - Click **Sign in with WHOOP → Grant**
3. Invite them to test it right away by asking: *"How am I doing today?"*
