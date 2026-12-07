import test from "node:test";
import assert from "node:assert/strict";
import worker from "./worker.mjs";

const owner = "owner@example.invalid";
const env = { PSYCHE_ALLOWED_EMAIL: owner };
const context = (email = owner) => ({ access: { getIdentity: async () => ({ email }) } });
const req = (path = "/", options = {}) => new Request("https://psyche-private.example.workers.dev" + path, options);

test("all routes fail closed without trusted context", async () => {
  for (const path of ["/", "/styles.css", "/api/status", "/api/turn", "/unknown"]) {
    const response = await worker.fetch(req(path, { headers: {
      "CF-Access-Authenticated-User-Email": owner, "Cf-Access-Jwt-Assertion": "fake",
      Cookie: "CF_Authorization=fake", Authorization: "Bearer fake",
    }}), env, {});
    assert.equal(response.status, 403);
    assert.match(response.headers.get("cache-control"), /no-store/);
    assert.doesNotMatch(await response.text(), /Your private workspace|owner@example/);
  }
});
test("missing secret, wrong email, malformed configuration and lookup errors deny", async () => {
  for (const [e, ctx] of [
    [{}, context()], [{ PSYCHE_ALLOWED_EMAIL: "*" }, context()],
    [env, context("other@example.invalid")], [env, context("")],
    [env, { access: { getIdentity: async () => { throw Error("secret"); } } }],
    [env, { access: { getIdentity: async () => null } }],
  ]) assert.equal((await worker.fetch(req(), e, ctx)).status, 403);
});
test("owner can read shell, styles and non-sensitive status only", async () => {
  for (const path of ["/", "/styles.css", "/api/status"]) {
    const res = await worker.fetch(req(path), env, context("OWNER@example.invalid"));
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-security-policy"), /connect-src 'none'/);
    assert.match(res.headers.get("cache-control"), /no-store/);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
    assert.doesNotMatch(await res.text(), /owner@example\.invalid|<input|<textarea|<form|<script/);
  }
  const status = await worker.fetch(req("/api/status"), env, context());
  assert.deepEqual(await status.json(), { authenticated: true, backend: "not_connected", credentials_enabled: false });
});
test("no input/API proxy, traversal, or header reflection", async () => {
  for (const path of ["/api/turn", "/api/credentials", "/index.html", "/worker.mjs", "/.env", "/styles.css%2f..", "/api/status/"]) {
    assert.equal((await worker.fetch(req(path), env, context())).status, 404);
  }
  for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
    assert.equal((await worker.fetch(req("/api/status", { method }), env, context())).status, 405);
  }
  const head = await worker.fetch(req("/", { method: "HEAD" }), env, context());
  assert.equal(head.status, 200); assert.equal(await head.text(), "");
  const res = await worker.fetch(req("/?key=synthetic-secret"), env, context());
  assert.doesNotMatch(await res.text(), /synthetic-secret/);
});
