# Psyche frontend

Two isolated deployment targets:
- GitHub Pages: index.html, synthetic public demonstration only. The existing workflow publishes only that file.
- Cloudflare Workers: cloudflare/worker.mjs, owner-only GitHub OAuth sign-in, revocable sessions and synthetic Windows connection test. An optional locally paired remote text workspace now relays only short-lived encrypted requests and results. The public Pages demo remains synthetic.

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

## Paired workspace and automatic startup

After synthetic connectivity works, update the Windows psyche checkout, stop the old bridge and run start-private-psyche.cmd --enable-workspace. Confirm the local privacy warning. Copy the separate pairing key displayed locally into the private site's unlock field (not the bridge token). Existing Worker secrets and GitHub OAuth stay unchanged. Remote mode is disabled by default; --disable-workspace disables it, --show-pairing retrieves the key, --enable-workspace rotates it. Pairing key remains in browser memory until lock/reload, and is DPAPI-protected on Windows.

The paired UI offers provider settings (DeepSeek, OpenAI, VIO and experimental TextGenHub), API key overrides stored only in local DPAPI, operation-specific choices, fixed synthetic validation and manual fallback. VIO endpoint/agent must already be configured locally; TextGenHub is synthetic-probe-only. Text conversation, essay import/semantic extraction, reviewable memories, actual graph edges, history and settings reuse the local safety and storage engine. Provider calls require explicit consent; no automatic fallback sends personal text elsewhere. Use synthetic content for acceptance until independent security, provider retention and clinical gates are passed.

Optional enable-private-psyche-autostart.cmd registers a current-user Windows logon task; no need to run the bridge manually every use. PC must remain powered on, connected and signed in.

## Browser voice (M6 experimental)

In the authenticated private workspace select Voice. The local diagnostic requires explicit microphone consent and uses the existing cached Whisper/Piper models on Windows, with no database or LLM calls. Conversation mode requires the same validated providers, consent and local safety gates as text. Audio streams over a separate encrypted WebSocket, with per-direction sequence validation and browser playback acknowledgments. No audio files or relay storage. Stop, lock, backgrounding and disconnect terminate the stream; there is no automatic replay or reconnection. Browser sessions are capped at 15 minutes. Prepare voice dependencies/models locally using the existing Psyche voice setup; this mode does not download speech models remotely. Mobile/physical acceptance and acoustic latency are not established by synthetic CI. GitHub Pages remains a disconnected public preview.

## Security and cost boundary

The login page is public, but private routes require a live revocable opaque session. The separate 32-byte workspace pairing key is not a Cloudflare secret. AES-GCM encrypts the payload with authenticated direction, request ID and expiry. The relay stores ciphertext only for up to five minutes, claims each job once, and prunes consumed, expired and revoked jobs. Windows persists a local replay claim before execution. Lock/logout cannot undo already accepted local work. No arbitrary file or HTTP routes are exposed; the dedicated voice route accepts only bounded encrypted audio/event frames tied to the authenticated session. Cloudflare serves the application JavaScript, and platform backups/metadata, compromised deployments, browser extensions, local malware and external model providers remain trust boundaries. No guarantee of absolute privacy. The original synthetic bridge polls every 10 seconds; paired mode polls every three seconds (~28,800 requests/day), plus active browser requests; quotas can change and heavy use may interrupt service. Stay on Workers Free and do not enable paid features automatically.

## Verification

From cloudflare/ with Node 22+, node --test worker.test.mjs. CI also runs Wrangler dry-run, local workerd SQLite smoke test and synthetic Chromium desktop/mobile flow with the pinned companion Python bridge client over loopback. Test harnesses and fake identities are not imported by the deployed Worker. Account setup and actual OAuth/backend verification are separate gates.

Private Worker CI also runs independent isolated workspace acceptance on Linux and Windows, with real local workerd, the exact pinned companion backend, fresh synthetic storage, and an offline provider. This tests the private UI, provider admission, text/history, extraction, memory review, graph and timeline even if voice CI fails. The separate full speech acceptance still verifies real local speech, interruption and recovery. Each run emits screenshots and explicit pass/fail JSON; artifacts contain synthetic data only. No production OAuth credentials, personal database, provider key, live inference, public test endpoint or speech-model download is needed by workspace-only acceptance. The fixtures do not certify provider semantics, real OAuth, physical microphones, clinical safety or actual billing.
