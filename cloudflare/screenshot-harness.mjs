// Synthetic loopback screenshot harness, never deployed to Cloudflare.
import http from "node:http";
import worker from "./worker.mjs";
const env = { PSYCHE_ALLOWED_EMAIL: "owner@example.invalid" };
const ctx = { access: { getIdentity: async () => ({ email: "owner@example.invalid" }) } };
const server = http.createServer(async (req, res) => {
  try {
    const result = await worker.fetch(new Request("http://127.0.0.1:8789" + req.url, { method: req.method }), env, ctx);
    res.writeHead(result.status, Object.fromEntries(result.headers));
    res.end(Buffer.from(await result.arrayBuffer()));
  } catch { res.writeHead(500); res.end(); }
});
server.listen(8789, "127.0.0.1");
