// #1336: a badly shaped /qa/ link is a 404 with the shell for browsers; an unknown /topics/ folder is a 404, not a 200.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/index.js";

const HOST = "qq.example";
const SHELL = '<!doctype html><html><head><title>夹夹</title></head><body><div id="root"></div></body></html>';
const assets = { fetch: async (req) => new URL(req.url).pathname === "/index.html" ? new Response(SHELL, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }) : new Response("missing", { status: 404 }) };
const env = () => ({ ALLOWED_HOSTS: HOST, ASSETS: assets });
const calls = [];
const HTML = { accept: "text/html,application/xhtml+xml" };

async function open(path, { headers = HTML, method = "GET", topics, env: useEnv = env(), ip } = {}) {
  const dispatch = async (input) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    // #1383: a known folder's page also reads /api/public/topics?id=<slug>; `calls` counts the folder-list reads #1458 caches.
    if (url.pathname === "/api/public/topics" && !url.searchParams.has("id")) calls.push(input?.headers?.get?.("x-real-ip"));
    if (url.pathname === "/api/public/topics") return typeof topics === "function" ? topics() : new Response(JSON.stringify({ items: topics ?? [] }), { status: 200, headers: { "content-type": "application/json" } });
    return new Response(null, { status: 204, headers: { "x-qqbot-spa": "1" } });
  };
  const res = await worker.fetch(new Request(`https://${HOST}${path}`, { method, headers: ip ? { ...headers, "x-real-ip": ip } : headers }), useEnv, undefined, { dispatch });
  return { res, body: await res.text() };
}

test("a badly shaped /qa/ link opened in a browser is a 404 with the shell", async () => {
  for (const path of ["/qa/doesnotexist", "/qa/", "/qa", "/qa/abc/def", "/qa/%E3%80%82"]) {
    const { res, body } = await open(path);
    assert.equal(res.status, 404, path);
    assert.match(res.headers.get("content-type"), /^text\/html/, path);
    assert.match(body, /<div id="root"><\/div>/, path);
  }
});

test("HEAD on a badly shaped /qa/ link is a 404 with html", async () => {
  const { res } = await open("/qa/doesnotexist", { method: "HEAD" });
  assert.equal(res.status, 404);
  assert.match(res.headers.get("content-type"), /^text\/html/);
});

test("non-HTML clients keep the plain-text 404 for /qa/ paths, and /api/ paths stay plain text", async () => {
  for (const headers of [{}, { accept: "application/json" }, { accept: "*/*" }]) {
    const { res, body } = await open("/qa/doesnotexist", { headers });
    assert.equal(res.status, 404);
    assert.match(res.headers.get("content-type"), /^text\/plain/);
    assert.equal(body, "not found");
  }
  const { res } = await open("/api/internal/x", { headers: HTML });
  assert.equal(res.status, 404);
  assert.match(res.headers.get("content-type"), /^text\/plain/);
  // #1361: other page addresses opened in a browser are the 404 shell too (gateway/test/not-found-unified.test.js).
});

const FOLDERS = [{ id: "t1", slug: "agent-engineering", name: "A", steps: [{ slug: "memory", name: "M" }, { name: "no slug" }] }, { id: "legacy-id", name: "B" }];

test("an unknown /topics/ folder is a 404 that still carries the shell; known ones stay 200", async () => {
  const missing = await open("/topics/nope", { topics: FOLDERS });
  assert.equal(missing.res.status, 404);
  assert.match(missing.res.headers.get("content-type"), /^text\/html/);
  assert.match(missing.body, /<div id="root"><\/div>/);
  assert.equal((await open("/topics/agent-engineering/nope", { topics: FOLDERS })).res.status, 404);
  for (const path of ["/topics/agent-engineering", "/topics/agent-engineering/memory", "/topics/legacy-id", "/topics"]) {
    assert.equal((await open(path, { topics: FOLDERS })).res.status, 200, path);
  }
});

test("a topic lookup that fails keeps the 200 shell", async () => {
  for (const topics of [
    () => new Response("{}", { status: 503, headers: { "content-type": "application/json" } }),
    () => new Response("not json", { status: 200 }),
    () => new Response('{"items":"x"}', { status: 200, headers: { "content-type": "application/json" } }),
    () => { throw new TypeError("network"); },
  ]) assert.equal((await open("/topics/nope", { topics })).res.status, 200);
});

test("a topic lookup that hangs times out and the shell stays 200", async () => {
  const started = Date.now();
  let release;
  const { res } = await open("/topics/nope", { topics: () => new Promise((resolve) => { release = resolve; }) });
  assert.equal(res.status, 200);
  assert.ok(Date.now() - started < 3000, "answered within the lookup timeout");
  release(new Response("{}", { status: 503 })); // lets the proxy's own first-byte timer clear so the test process can exit
});

test("the folder list is cached briefly per env", async () => {
  const shared = env();
  calls.length = 0;
  for (const path of ["/topics/nope", "/topics/nope", "/topics/agent-engineering"]) await open(path, { topics: FOLDERS, env: shared });
  assert.equal(calls.length, 1);
  calls.length = 0;
  await open("/topics/nope", { topics: FOLDERS, env: env() });
  assert.equal(calls.length, 1, "another env has its own cache");
});

test("the folder lookup does not spend the visitor's public-read quota", async () => {
  calls.length = 0;
  await open("/topics/nope", { topics: FOLDERS, ip: "203.0.113.9" });
  assert.equal(calls.length, 1);
  assert.notEqual(calls[0], "203.0.113.9");
  // The shell check never 429s a single visitor, however many pages they open.
  const shared = env();
  for (let i = 0; i < 130; i++) assert.equal((await open("/topics/agent-engineering", { topics: FOLDERS, env: shared, ip: "203.0.113.9" })).res.status, 200);
});

test("HEAD and GET agree on an unknown topic folder", async () => {
  for (const path of ["/topics/nope", "/topics/agent-engineering/nope", "/topics/agent-engineering"]) {
    const get = await open(path, { topics: FOLDERS });
    const head = await open(path, { topics: FOLDERS, method: "HEAD" });
    assert.equal(head.res.status, get.res.status, path);
  }
  assert.equal((await open("/topics/nope", { topics: FOLDERS, method: "HEAD" })).res.status, 404);
});

test("an empty folder list (projection rebuilding) keeps every folder at 200", async () => {
  assert.equal((await open("/topics/nope", { topics: [] })).res.status, 200);
  assert.equal((await open("/topics/agent-engineering/memory", { topics: [] })).res.status, 200);
});

test("Accept: text/html;q=0 does not get the HTML 404 shell", async () => {
  for (const accept of ["text/html;q=0", "text/html; q=0.0, */*;q=0.1", "application/json,text/html;q=0"]) {
    const { res, body } = await open("/qa/doesnotexist", { headers: { accept } });
    assert.match(res.headers.get("content-type"), /^text\/plain/, accept);
    assert.equal(body, "not found");
  }
  const ok = await open("/qa/doesnotexist", { headers: { accept: "text/html;q=0.5" } });
  assert.match(ok.res.headers.get("content-type"), /^text\/html/);
});

// #1451: a topic read that hangs or fails is remembered briefly, so a slow origin costs one wait, not one per page.
async function withClock(fn) {
  const real = Date.now;
  let offset = 0;
  Date.now = () => real() + offset;
  try { return await fn((ms) => { offset += ms; }); } finally { Date.now = real; }
}
const timed = async (path, opts) => { const t = Date.now(); const out = await open(path, opts); return { ...out, ms: Date.now() - t }; };
const hang = () => { const h = { release: undefined }; h.topics = () => new Promise((resolve) => { h.release = resolve; }); return h; };

test("a hanging topic read costs one wait; pages inside the window answer at once with the 200 shell", async () => {
  const shared = env();
  const h = hang();
  calls.length = 0;
  const first = await timed("/topics/nope", { topics: h.topics, env: shared });
  assert.equal(first.res.status, 200);
  assert.ok(first.ms < 3000, "first request is bounded by the lookup timeout");
  for (const path of ["/topics/nope", "/topics/agent-engineering", "/topics/agent-engineering/memory"]) {
    const next = await timed(path, { topics: h.topics, env: shared });
    assert.equal(next.res.status, 200, path);
    assert.ok(next.ms < 300, `${path} answered in ${next.ms}ms`);
  }
  assert.equal(calls.length, 1, "no new read inside the window");
  h.release(new Response("{}", { status: 503 }));
});

test("a failed topic read is remembered too, and HEAD agrees with GET inside the window", async () => {
  for (const topics of [
    () => new Response("{}", { status: 503, headers: { "content-type": "application/json" } }),
    () => { throw new TypeError("network"); },
  ]) {
    const shared = env();
    calls.length = 0;
    assert.equal((await open("/topics/nope", { topics, env: shared })).res.status, 200);
    assert.equal((await open("/topics/nope", { topics, env: shared })).res.status, 200);
    assert.equal((await open("/topics/nope", { topics, env: shared, method: "HEAD" })).res.status, 200);
    assert.equal(calls.length, 1);
  }
});

test("after the window the read is tried again, and a success restores normal caching and 404s", async () => {
  await withClock(async (advance) => {
    const shared = env();
    calls.length = 0;
    const bad = () => new Response("{}", { status: 503 });
    assert.equal((await open("/topics/nope", { topics: bad, env: shared })).res.status, 200);
    assert.equal((await open("/topics/nope", { topics: bad, env: shared })).res.status, 200);
    assert.equal(calls.length, 1);
    advance(11_000);
    assert.equal((await open("/topics/nope", { topics: bad, env: shared })).res.status, 200, "still failing: stays 200");
    assert.equal(calls.length, 2, "retried once the window passed");
    advance(11_000);
    assert.equal((await open("/topics/nope", { topics: FOLDERS, env: shared })).res.status, 404, "list read: unknown folder is 404 again");
    assert.equal(calls.length, 3);
    assert.equal((await open("/topics/agent-engineering", { topics: FOLDERS, env: shared })).res.status, 200);
    assert.equal(calls.length, 3, "the list is cached again");
  });
});

test("a slow read that lands after the timeout restores the list without another read", async () => {
  const shared = env();
  const h = hang();
  calls.length = 0;
  assert.equal((await open("/topics/nope", { topics: h.topics, env: shared })).res.status, 200);
  h.release(new Response(JSON.stringify({ items: FOLDERS }), { status: 200, headers: { "content-type": "application/json" } }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await open("/topics/nope", { topics: h.topics, env: shared })).res.status, 404);
  assert.equal(calls.length, 1);
});

test("the negative window is per env, and other pages are not affected", async () => {
  const shared = env();
  const bad = () => new Response("{}", { status: 503 });
  await open("/topics/nope", { topics: bad, env: shared });
  assert.equal((await open("/topics/nope", { topics: FOLDERS, env: env() })).res.status, 404, "another env reads on its own");
  const about = await timed("/about", { topics: hang().topics, env: shared });
  assert.equal(about.res.status, 200);
  assert.ok(about.ms < 300);
});

test("an empty list inside a healthy origin stays 200 and clears the failure window", async () => {
  await withClock(async (advance) => {
    const shared = env();
    await open("/topics/nope", { topics: () => new Response("{}", { status: 503 }), env: shared });
    advance(11_000);
    assert.equal((await open("/topics/nope", { topics: [], env: shared })).res.status, 200);
    assert.equal((await open("/topics/nope", { topics: FOLDERS, env: shared })).res.status, 404, "failure window was cleared by the empty-list read");
  });
});

test("a read that never settles is let go: after the window a fresh read is made and can succeed", async () => {
  await withClock(async (advance) => {
    const shared = env();
    calls.length = 0;
    const stuck = hang();
    assert.equal((await open("/topics/nope", { topics: stuck.topics, env: shared })).res.status, 200);
    advance(11_000);
    assert.equal((await open("/topics/nope", { topics: FOLDERS, env: shared })).res.status, 404);
    assert.equal(calls.length, 2, "the stuck read was not joined again");
    stuck.release(new Response("{}", { status: 503 })); // lets the proxy's own first-byte timer clear
  });
});

// 与 #795 合并：首页带站点 JSON-LD，同一分支里缺失的话题仍是 404 且不带结构化数据。
test("home keeps its site JSON-LD while an unknown /topics/ folder is still a 404 without it", async () => {
  const home = await open("/", { topics: FOLDERS });
  assert.equal(home.res.status, 200);
  assert.match(home.body, /application\/ld\+json/);
  const missing = await open("/topics/nope", { topics: FOLDERS });
  assert.equal(missing.res.status, 404);
  assert.doesNotMatch(missing.body, /application\/ld\+json/);
  assert.equal((await open("/topics/agent-engineering", { topics: FOLDERS })).res.status, 200);
});

// Merge of #1361 (any page address) with the q=0 rule: the unified 404 shell honours Accept q values too.
test("Accept: text/html;q=0 gets plain text on any unknown page address; a normal browser Accept gets the 404 shell", async () => {
  const no = await open("/no-such-page", { headers: { accept: "text/html;q=0" } });
  assert.equal(no.res.status, 404);
  assert.match(no.res.headers.get("content-type"), /^text\/plain/);
  const yes = await open("/no-such-page", { headers: HTML });
  assert.equal(yes.res.status, 404);
  assert.match(yes.res.headers.get("content-type"), /^text\/html/);
  assert.match(yes.body, /<div id="root"><\/div>/);
});

test("HEAD on a missing topic folder is 404 and does not spend the visitor's quota", async () => {
  const head = await open("/topics/nope", { topics: FOLDERS, method: "HEAD", ip: "203.0.113.9" });
  assert.equal(head.res.status, 404);
  assert.notEqual(calls.at(-1), "203.0.113.9");
});
