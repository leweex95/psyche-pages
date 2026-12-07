import { HTML, CSS } from "./shell.mjs";

const SECURITY = Object.freeze({
  "Cache-Control": "no-store, private, max-age=0",
  "Pragma": "no-cache",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'none'; style-src 'self'; connect-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
});

function respond(request, status, content, type = "text/plain; charset=utf-8", extra = {}) {
  return new Response(request.method === "HEAD" ? null : content, {
    status,
    headers: { ...SECURITY, "Content-Type": type, ...extra },
  });
}

function normalizedEmail(value) {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(email) ? email : null;
}

async function authorized(env, ctx) {
  const owner = normalizedEmail(env.PSYCHE_ALLOWED_EMAIL);
  // Only Cloudflare's authenticated invocation context is trusted. Never
  // accept identity headers, cookies, or JWT claims supplied by the caller.
  if (!owner || typeof ctx?.access?.getIdentity !== "function") return false;
  try {
    const identity = await ctx.access.getIdentity();
    const email = normalizedEmail(identity?.email);
    return email !== null && email === owner;
  } catch {
    return false;
  }
}

export default {
  async fetch(request, env, ctx) {
    // All routes, including styles and status, fail closed. No static-assets
    // router: it would prevent ctx.access reaching the direct Worker.
    if (!(await authorized(env, ctx))) {
      return respond(request, 403, "Access denied. Private workspace is locked.");
    }
    if (!["GET", "HEAD"].includes(request.method)) {
      return respond(request, 405, "Method not allowed.", undefined, { Allow: "GET, HEAD" });
    }
    const path = new URL(request.url).pathname;
    if (path === "/") return respond(request, 200, HTML, "text/html; charset=utf-8");
    if (path === "/styles.css") return respond(request, 200, CSS, "text/css; charset=utf-8");
    if (path === "/api/status") return respond(request, 200,
      JSON.stringify({ authenticated: true, backend: "not_connected", credentials_enabled: false }),
      "application/json; charset=utf-8");
    return respond(request, 404, "Not found.");
  },
};
