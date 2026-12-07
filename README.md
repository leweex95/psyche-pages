# Psyche frontend

This repository has two deliberately isolated deployment targets:

- GitHub Pages: `index.html`, a synthetic-only public demonstration. Its workflow publishes only that file.
- Cloudflare Workers: `cloudflare/worker.mjs`, the private authenticated entry point. The current milestone accepts no credentials, essays, conversations or API writes. The Windows runtime is not connected.

## Cloudflare deployment (free plan)

1. Create a Cloudflare account and a Zero Trust team on the Free plan. Register your workers.dev subdomain.
2. In GitHub Settings → Developer settings → OAuth Apps, register an app named Psyche Access. Homepage: `https://<team>.cloudflareaccess.com`. Callback: `https://<team>.cloudflareaccess.com/cdn-cgi/access/callback`. Generate the client secret. In Cloudflare Zero Trust → Integrations → Identity providers, add GitHub using the Client ID and secret, finish authorization, and test. Do not send secrets to GitHub source, issues, or chat.
3. In Workers & Pages create a Worker named `psyche-private`, importing this repository from GitHub (authorize only this repo). Production branch: `master`. Root directory: `cloudflare`. Build command: `node --test worker.test.mjs`. Deploy command: `npx --yes wrangler@4.171.0 deploy`. Disable preview builds. First deployment returns 403 until authentication and the email secret are configured.
4. In the Worker's Access tab select Protect this Worker behind Access → All traffic. Edit its Access application in Zero Trust: allow only your exact verified GitHub email, select only GitHub as a login method, remove broad or bypass policies, set a short session (e.g. 1 hour). Enable GitHub 2FA. No wildcard or domain-wide policy.
5. In Worker Settings → Variables and Secrets add a **Secret** named `PSYCHE_ALLOWED_EMAIL` whose value is the exact verified email returned by the GitHub identity provider. Do not put it in tracked configuration. The Worker requires both the platform-provided authenticated identity and this exact email.
6. Verify in a private browser window: the Worker production URL prompts for authentication; an authenticated owner sees "Your private workspace"; a different account cannot load it. `/api/status` and `/styles.css` also require authentication. The status shows backend not connected. Sign out and confirm access is denied. Ensure preview builds and preview URLs are disabled; no custom domain or public route is needed.

Reference: [GitHub identity provider](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/github/), [Worker Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/), [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/).

## Tests

From `cloudflare/`, run `node --test worker.test.mjs` (Node 22+). CI checks the request boundary and builds without account credentials; screenshots use only a synthetic loopback identity. Never deploy the screenshot harness. Cloudflare account policy, actual login and direct URL bypass checks require live acceptance before connecting the backend.
