# Psyche frontend

Two isolated deployment targets:
- GitHub Pages: index.html, synthetic public demonstration only. The existing workflow publishes only that file.
- Cloudflare Workers: cloudflare/worker.mjs, owner-only GitHub OAuth sign-in, revocable sessions and synthetic Windows connection test. No personal content, provider credentials or real conversations are accepted yet.

## One-time deployment (Workers Free, no Zero Trust)

1. Create/sign into Cloudflare, select Workers Free (do not enable Workers Paid, Zero Trust, VPC or paid add-ons), and register a workers.dev subdomain. In Workers & Pages create/import a Worker named psyche-private using GitHub, authorizing only leweex95/psyche-pages. Production branch master, root cloudflare, build command node --test worker.test.mjs, Node build version 22 (set NODE_VERSION=22 if needed), deploy command npx --yes wrangler@4.171.0 deploy. Disable preview builds and preview URLs. Initial deployment is intentionally HTTP 503 until configured.
2. Copy the exact production URL https://psyche-private.<your-subdomain>.workers.dev (no trailing slash). Register a NEW GitHub OAuth App at https://github.com/settings/applications/new (not the older Cloudflare Access app). Name Psyche Private; homepage is that production URL; callback is the same URL plus /auth/callback. Do not enable device flow or wildcard callback matching. Generate a client secret. No repository scopes are requested.
3. In Worker Settings → Variables and Secrets add these values as secrets (never commit, paste in chat, or put in GitHub Issues):
   - PSYCHE_ORIGIN: exact production URL, no trailing slash
   - PSYCHE_GITHUB_USER_ID: your immutable numeric account ID from https://api.github.com/users/YOUR_USERNAME (the id field, not node_id)
   - GITHUB_CLIENT_ID: OAuth app Client ID
   - GITHUB_CLIENT_SECRET: OAuth app Client Secret
   - PSYCHE_BRIDGE_TOKEN: a random 32-byte URL-safe token (43 characters), generated on your Windows computer with python -c "import secrets; print(secrets.token_urlsafe(32))". Keep it private; enter the same token into the local bridge setup prompt.
4. Save/deploy. The SQLite-backed Durable Object Control is created by the Wrangler migration. No manual database creation, public inbound port, custom domain, Zero Trust, or VPC service is needed. Leave Cloudflare observability disabled, previews disabled and GitHub 2FA enabled.
5. On the Windows checkout of psyche, update the repository and double-click start-private-psyche.cmd (or run start-psyche.cmd --bridge). First run prompts for the production URL and bridge token (hidden input), stores them using Windows DPAPI for your account, and starts the outbound-only bridge. Subsequent runs reuse the encrypted configuration and open the private website after the first successful connection. To rotate credentials run start-psyche.cmd --bridge --configure and update the Worker secret.
6. In an incognito browser visit the Worker, sign in with GitHub, verify unauthorized accounts cannot see the workspace, then run the synthetic connection test. Stop the bridge and verify it goes offline within the lease; restart and verify reconnect. Check direct /api/status without a session gives 403; try sign-out and sign-out-all. Do not enter real information until later milestones and independent privacy/security acceptance.

## Security and cost boundary

The login page is public, but all private routes require a live opaque session (hashed in SQLite, 1 hour, up to 5 sessions, revocable). OAuth state is cookie-bound, single-use, expires after 5 minutes, and protected by S256 PKCE. GitHub token is used only for the numeric ID lookup, never persisted. The bridge has a separate random bearer credential, accepts only the fixed poll/ack protocol, and has a 35-second liveness lease. Only session metadata, short-lived OAuth transaction data, heartbeat timestamps and synthetic ping state are stored in Cloudflare. No database or application dispatch is exposed. Windows sends short HTTPS requests every 10 seconds when healthy; failures back off. Browser status refreshes every 10 seconds only while visible. One continuously running bridge uses about 8,640 polling requests/day plus occasional acknowledgments, below the current 100,000 Workers Free requests/day (and relevant Durable Objects quotas); actual quotas can change and must be monitored. Free limits may interrupt availability. Never switch to a paid plan automatically. The Windows computer must be running; Cloudflare processes authentication/connection metadata and cannot guarantee zero platform logging.

## Verification

From cloudflare/ with Node 22+, node --test worker.test.mjs. CI also runs Wrangler dry-run, local workerd SQLite smoke test and synthetic Chromium desktop/mobile flow with the pinned companion Python bridge client over loopback. Test harnesses and fake identities are not imported by the deployed Worker. Account setup and actual OAuth/backend verification are separate gates.
