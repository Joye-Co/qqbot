// #1132: /api/version runtime behavior. Synthetic ids only.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/index.js";

const A = "a".repeat(40), B = "b".repeat(40);
const meta = { id: "11111111-2222-3333-4444-555555555555", tag: A, timestamp: "2026-10-24T08:00:00.000Z" };
const get = (env, method = "GET") => worker.fetch(new Request("https://qq.example/api/version", { method }), env, { waitUntil() {} });

test("returns commit, versionId, versionTag and deployedAt", async () => {
  const res = await get({ GIT_COMMIT: B, CF_VERSION_METADATA: meta });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("cache-control"), /no-store/);
  assert.deepEqual(await res.json(), { commit: B, versionId: meta.id, versionTag: A, deployedAt: meta.timestamp });
});

test("falls back to a 40-hex version tag when GIT_COMMIT is unset or malformed", async () => {
  for (const GIT_COMMIT of [undefined, "", "abc", "not-a-sha"]) {
    assert.equal((await (await get({ GIT_COMMIT, CF_VERSION_METADATA: meta })).json()).commit, A);
  }
});

test("empty strings, not a proxy call, when nothing is known", async () => {
  const res = await get({ UPSTREAM_ORIGIN: "https://origin.example", GATEWAY_KEY: "k" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { commit: "", versionId: "" });
});

test("HEAD works; other methods are not answered with the version", async () => {
  assert.equal((await get({ GIT_COMMIT: A, CF_VERSION_METADATA: meta }, "HEAD")).status, 200);
  const res = await get({ GIT_COMMIT: A, CF_VERSION_METADATA: meta }, "POST");
  assert.notEqual(await res.text(), JSON.stringify({ commit: A, versionId: meta.id, versionTag: A, deployedAt: meta.timestamp }));
});
