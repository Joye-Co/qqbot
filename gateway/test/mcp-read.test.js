// #1186: MCP reads public content as a fresh visitor request through the site's own routes. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import { dispatchEdgeRoute } from "../worker/edge-routes.js";
import { MAX_READ_BYTES, PublicReadError, publicReader } from "../worker/public-read.js";

const ORIGIN = "https://mcp.example";
const jsonRes = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function reader({ dispatch = async () => jsonRes(200, { ok: true }), env = {} } = {}) {
  const seen = [];
  const read = publicReader({
    origin: ORIGIN, env, clientIp: "203.0.113.9", signal: undefined,
    dispatch: async (req, bindings) => { seen.push(["dispatch", req]); return dispatch(req, bindings); },
  });
  return { read, seen };
}

test("the internal request is a bare visitor GET: no cookie, authorization or viewer header, only the caller's IP", async () => {
  const { read, seen } = reader();
  await read("/api/public/search?q=%E7%BC%93%E5%AD%98");
  const [, req] = seen[0];
  assert.equal(req.method, "GET");
  assert.equal(req.url, `${ORIGIN}/api/public/search?q=%E7%BC%93%E5%AD%98`);
  assert.deepEqual([...req.headers.keys()].sort(), ["accept", "x-real-ip"]);
  assert.equal(req.headers.get("x-real-ip"), "203.0.113.9");
});

test("the site's route answers directly via dispatch, and missing/disabled routes answer 404", async () => {
  const onWorker = reader({ dispatch: async () => jsonRes(200, { from: "worker" }) });
  assert.deepEqual(await onWorker.read("/api/public/meta"), { status: 200, body: { from: "worker" } });
  assert.deepEqual(onWorker.seen.map(([kind]) => kind), ["dispatch"]);

  const read = publicReader({
    origin: ORIGIN, env: { ALLOWED_HOSTS: "mcp.example" }, clientIp: "203.0.113.9",
    dispatch: async () => undefined,
  });
  assert.deepEqual(await read("/api/public/reports"), { status: 404, body: { error: "not found" } });
});

test("status codes come back as they are for the tool layer to map", async () => {
  const { read } = reader({ dispatch: async () => jsonRes(404, { error: "公开内容尚未开放" }) });
  assert.deepEqual(await read("/api/public/entries"), { status: 404, body: { error: "公开内容尚未开放" } });
  const empty = reader({ dispatch: async () => new Response(null, { status: 204 }) });
  assert.deepEqual(await empty.read("/api/public/meta"), { status: 204, body: undefined });
});

test("only the public read paths MCP needs are allowed", async () => {
  const { read, seen } = reader();
  for (const path of ["/api/public/contributors", "/api/workspace/questions", "/api/me", "https://other.example/api/public/meta", "/api/public/meta#x"]) {
    await assert.rejects(read(path), PublicReadError, path);
  }
  assert.equal(seen.length, 0);
});

test("oversized and non-JSON responses are errors, not partial content", async () => {
  const big = reader({ dispatch: async () => new Response("x".repeat(MAX_READ_BYTES + 1)) });
  await assert.rejects(big.read("/api/public/reports"), { reason: "response too large" });
  const html = reader({ dispatch: async () => new Response("<html>") });
  await assert.rejects(html.read("/api/public/reports"), { reason: "response is not JSON" });
});

test("every read that carries a search term counts against the site's SEARCH_LIMIT for the caller's IP", async () => {
  const keys = [];
  let allow = true;
  const env = { SEARCH_LIMIT: { limit: async ({ key }) => { keys.push(key); return { success: allow }; } } };
  const { read, seen } = reader({ env, dispatch: async () => jsonRes(200, { items: [] }) });
  await read("/api/public/search?q=%E7%BC%93%E5%AD%98");
  await read("/api/public/entries?q=%E7%BC%93%E5%AD%98&topic=x&page=1&pageSize=10");
  await read("/api/public/conversations?q=%E7%BC%93%E5%AD%98&page=2&pageSize=5");
  await read("/api/public/meta");
  await read("/api/public/entries?id=cache-when");
  assert.deepEqual(keys, ["203.0.113.9", "203.0.113.9", "203.0.113.9"], "three searches, no count for meta or a read by id");
  allow = false;
  const before = seen.length;
  const limited = await read("/api/public/search?q=x");
  assert.equal(limited.status, 429);
  assert.match(limited.body.error, /频繁/);
  assert.equal(seen.length, before, "a limited search never reaches the site's route");
});
