// 答案页 /a/<id>-<短名>（#794）。
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/index.js";
import { ENTRY_LOOKUP_ATTEMPT_MS, ENTRY_LOOKUP_ATTEMPTS, serveEntryPage } from "../worker/entry-page.js";
import { ENTRY_CANONICAL_PATH, entryCanonicalPath, legacyEntryId, parseEntryPermalink } from "../lib/entry-permalink.js";
import { isSpaDocument } from "../lib/spa-routes.js";

const HOST = "qq.example";
const ID = "0f1e2d3c-4b5a-4968-8776-655443322110";
const SOURCE = "0123456789abcdef01234567";
const TITLE = "RAG 切块：<chunk> & \"overlap\" 怎么选？邮箱 person@example.com";
const PATH = entryCanonicalPath(ID, TITLE);
const SHELL = `<!doctype html><html><head>
<meta name="description" content="generic" />
<meta property="og:type" content="website" />
<meta property="og:title" content="generic title" />
<meta property="og:description" content="generic desc" />
<title>generic title</title>
</head><body><div id="root"></div></body></html>`;

const assets = { fetch: async (r) => new URL(r.url).pathname === "/index.html" ? new Response(SHELL, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }) : new Response("missing", { status: 404 }) };
const env = (over = {}) => ({ ALLOWED_HOSTS: HOST, PUBLIC_SITE_URL: "https://jiajia.example/", ASSETS: assets, ...over });
const req = (path, init = {}) => new Request(`https://${HOST}${path}`, init);

function entry(over = {}) {
  return {
    id: ID, path: PATH, title: TITLE, conclusion: "先按段落切 <b>再</b> 看召回，QQ号 80861001。", points: ["块 512 token & 重叠 64", "别切断表格"],
    type: "comparison", discussion: { sides: [{ label: "固定长度", reasons: ["简单"] }, { label: "按语义", reasons: ["召回好"] }], consensus: "先固定长度" },
    sourceIds: [SOURCE, "not-a-source"], relatedIds: [], contributors: [{ name: "群友小A" }], updatedAt: "2026-10-16T08:00:00.000Z", ...over,
  };
}

/** Dispatch stand-in for /api/public/entries?id=. */
async function visit(path, { status = 200, body, init = {}, envOver = {}, fail = false } = {}) {
  const calls = [];
  const dispatch = async (request) => {
    const u = new URL(request.url);
    calls.push({ path: u.pathname + u.search, headers: request.headers });
    if (fail) throw new Error("down");
    if (u.pathname !== "/api/public/entries") return new Response("no", { status: 500 });
    return new Response(body ?? JSON.stringify({ items: [entry()], total: 1, page: 1, pageSize: 1 }), { status, headers: { "content-type": "application/json" } });
  };
  const res = await worker.fetch(req(path, init), env(envOver), undefined, { dispatch });
  return { res, html: await res.text(), calls };
}

test("the canonical path: uuid then the Q&A slug rules; other ids have no slug", () => {
  assert.match(PATH, new RegExp(`^/a/${ID}-rag-切块`.replace("切块", encodeURIComponent("切块"))));
  assert.ok(ENTRY_CANONICAL_PATH.test(PATH));
  assert.doesNotMatch(decodeURIComponent(PATH), /example|person|@/);
  assert.equal(entryCanonicalPath(ID, "  "), `/a/${ID}-daan`);
  assert.equal(entryCanonicalPath("split-agents", "标题"), "/a/split-agents");
  assert.equal(entryCanonicalPath("bad id", "标题"), "/entries?id=bad%20id", "a bad id never throws");
  assert.deepEqual(parseEntryPermalink(PATH), { id: ID, slug: PATH.slice(`/a/${ID}-`.length) });
  assert.deepEqual(parseEntryPermalink(`/a/${ID.toUpperCase()}`), { id: ID, slug: "" });
  assert.deepEqual(parseEntryPermalink("/a/split-agents"), { id: "split-agents", slug: "" });
  assert.equal(parseEntryPermalink("/a/"), undefined);
  assert.equal(parseEntryPermalink("/a/x/y"), undefined);
  assert.equal(legacyEntryId("/entries", `?id=${ID}`), ID);
  assert.equal(legacyEntryId("/entries", `?id=${ID}&topic=rag`), undefined, "a filtered list stays a list");
  assert.equal(legacyEntryId("/entries", "?topic=rag"), undefined);
  assert.ok(isSpaDocument(PATH));
});

test("the canonical address carries title, description, canonical, Open Graph and the answer, escaped", async () => {
  const { res, html, calls } = await visit(PATH, { init: { headers: { "x-real-ip": "203.0.113.9" } } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "public, max-age=0, must-revalidate", "a rendered page keeps the shared HTML cache header");
  assert.equal(res.headers.get("cdn-cache-control"), null);
  assert.deepEqual(calls.map((c) => c.path), [`/api/public/entries?id=${ID}`]);
  assert.equal(calls[0].headers.get("cookie"), null, "read as an anonymous visitor");
  assert.match(html, /<title>RAG 切块：&lt;chunk&gt; &amp; &quot;overlap&quot; 怎么选？邮箱 · 夹夹<\/title>/);
  assert.match(html, new RegExp(`<link rel="canonical" href="https://jiajia\\.example${PATH.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" />`));
  assert.match(html, /<meta property="og:type" content="article" \/>/);
  assert.match(html, /<meta name="description" content="先按段落切 &lt;b&gt;再&lt;\/b&gt; 看召回[^"]*块 512 token &amp; 重叠 64/);
  assert.match(html, /<article id="entry-ssr"[^>]*><h1[^>]*>RAG 切块：&lt;chunk&gt; &amp; &quot;overlap&quot;/);
  assert.match(html, /<li>块 512 token &amp; 重叠 64<\/li>/);
  assert.match(html, /<h3>固定长度<\/h3>/);
  assert.match(html, new RegExp(`<a href="/qa/${SOURCE}">原始讨论 1</a>`));
  assert.doesNotMatch(html, /<chunk>|<b>再/, "no raw markup from the entry");
  assert.doesNotMatch(html, /person@example\.com|80861001|not-a-source|群友小A/, "no contacts, no bad source, no contributors");
  assert.doesNotMatch(html, /noindex/);
});

test("staging keeps noindex", async () => {
  const { res, html } = await visit(PATH, { envOver: { ROBOTS_NOINDEX: "1" } });
  assert.equal(res.status, 200);
  assert.match(html, /<meta name="robots" content="noindex, nofollow" \/>/);
  assert.equal(res.headers.get("x-robots-tag"), "noindex, nofollow");
});

test("the old /entries?id=, a bare uuid and a wrong slug are 301 to the canonical address", async () => {
  for (const path of [`/entries?id=${ID}`, `/a/${ID}`, `/a/${ID}-old-slug`, `/a/${ID.toUpperCase()}-x`, `${PATH}?utm_source=x`]) {
    const { res } = await visit(path);
    assert.equal(res.status, 301, path);
    assert.equal(res.headers.get("location"), PATH, path);
  }
  const head = await visit(`/entries?id=${ID}`, { init: { method: "HEAD" } });
  assert.equal(head.res.status, 301);
  assert.equal(head.html, "");
});

function captureLogs(fn) {
  const logs = [];
  const prevLog = console.log;
  const prevError = console.error;
  console.log = (value) => logs.push(value);
  console.error = (value) => logs.push(value);
  return Promise.resolve()
    .then(fn)
    .finally(() => { console.log = prevLog; console.error = prevError; })
    .then((result) => ({ result, logs }));
}

test("a missing or withdrawn answer is the shell with 404; a failed lookup is 503 and not cacheable", async () => {
  for (const path of [PATH, `/entries?id=${ID}`]) {
    const { res, html } = await visit(path, { status: 404, body: JSON.stringify({ error: "内容暂不可用" }) });
    assert.equal(res.status, 404, path);
    assert.equal(html, SHELL);
    assert.equal(res.headers.get("cache-control"), "public, max-age=0, must-revalidate", path);
  }
  for (const opts of [{ fail: true }, { status: 503, body: "{}" }, { status: 429, body: "{}" }, { body: JSON.stringify({ items: [entry({ id: "other" })] }) }, { body: JSON.stringify({ items: [entry({ path: "/entries?id=x" })] }) }, { body: "not json" }]) {
    const { result, logs } = await captureLogs(() => visit(PATH, opts));
    const { res, html, calls } = result;
    assert.equal(res.status, 503, JSON.stringify(opts));
    assert.equal(html, "答案暂时不可用");
    assert.notEqual(html, SHELL);
    assert.doesNotMatch(html, /<title|canonical|id="root"/);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("cdn-cache-control"), "no-store");
    assert.equal(res.headers.get("retry-after"), "30");
    assert.equal(res.headers.get("x-qqbot-entry-unavailable"), null, "the internal mark never reaches a visitor");
    assert.equal(calls.length, 1, "a non-timeout failure is not retried");
    const event = logs.find((line) => line?.event === "entry_page_unavailable");
    assert.equal(event?.attempts, 1);
    assert.equal(Object.hasOwn(event ?? {}, "id"), false);
    assert.ok(["status", "invalid", "throw"].includes(event?.reason), event?.reason);
  }
  const head = await captureLogs(() => visit(PATH, { fail: true, init: { method: "HEAD" } }));
  assert.equal(head.result.res.status, 503);
  assert.equal(head.result.html, "");
  assert.equal(head.result.res.headers.get("cache-control"), "no-store");
  assert.equal(head.result.res.headers.get("retry-after"), "30");
});

test("a timed-out lookup is retried once; the second success is the page, two timeouts are an uncacheable 503", async () => {
  assert.equal(ENTRY_LOOKUP_ATTEMPTS, 2);
  assert.equal(ENTRY_LOOKUP_ATTEMPT_MS * ENTRY_LOOKUP_ATTEMPTS, 3_000, "two short attempts stay inside the old 3s budget");
  const shell = async () => new Response(SHELL, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=0, must-revalidate" } });
  const page = (load) => serveEntryPage(req(PATH), {
    load, shell, origin: "https://jiajia.example", noindex: false, lookupTimeoutMs: 40, lookupAttempts: 2,
  });
  let calls = 0;
  const recovered = await captureLogs(() => page(async () => {
    calls += 1;
    if (calls === 1) return new Promise(() => {});
    return new Response(JSON.stringify({ items: [entry()], total: 1 }), { status: 200, headers: { "content-type": "application/json" } });
  }));
  assert.equal(calls, 2);
  assert.equal(recovered.result.status, 200);
  assert.match(await recovered.result.text(), /<link rel="canonical"/);
  assert.equal(recovered.logs.filter((line) => line?.event === "entry_page_lookup_retry").length, 1);
  assert.equal(recovered.logs.some((line) => line?.event === "entry_page_unavailable"), false);

  calls = 0;
  const started = Date.now();
  const down = await captureLogs(() => page(() => { calls += 1; return new Promise(() => {}); }));
  const html = await down.result.text();
  assert.equal(calls, 2);
  assert.equal(down.result.status, 503);
  assert.equal(html, "答案暂时不可用");
  assert.notEqual(html, SHELL);
  assert.equal(down.result.headers.get("cache-control"), "no-store");
  assert.equal(down.result.headers.get("cdn-cache-control"), "no-store");
  assert.equal(down.result.headers.get("retry-after"), "30");
  assert.ok(Date.now() - started < 500, "both attempts use the short timeout");
  const event = down.logs.find((line) => line?.event === "entry_page_unavailable");
  assert.deepEqual(
    { event: event?.event, reason: event?.reason, status: event?.status, attempts: event?.attempts },
    { event: "entry_page_unavailable", reason: "timeout", status: 0, attempts: 2 },
  );
});

test("a filtered /entries list and other methods are not answer pages", async () => {
  const list = await visit(`/entries?id=${ID}&topic=rag`);
  assert.equal(list.res.status, 200);
  assert.equal(list.calls.length, 0);
  assert.equal(list.html, SHELL);
  const post = await visit(PATH, { init: { method: "POST", body: "{}" } });
  assert.equal(post.res.status, 405);
  assert.equal(post.calls.length, 0);
});
