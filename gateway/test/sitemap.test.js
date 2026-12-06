import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/index.js";
import { buildSitemap, SITEMAP_PAGES } from "../worker/sitemap.js";
import { qaCanonicalPath } from "../lib/qa-permalink.js";
import { entryCanonicalPath } from "../lib/entry-permalink.js";
import { ROBOTS } from "../lib/site-files.js";

const HOST = "qq.example";
const SITE = "https://jiajia.example";
const env = (over = {}) => ({ ALLOWED_HOSTS: HOST, PUBLIC_SITE_URL: `${SITE}/`, ASSETS: { fetch: async () => new Response("missing", { status: 404 }) }, ...over });
const req = (path, init = {}) => new Request(`https://${HOST}${path}`, init);

const hex = (n) => n.toString(16).padStart(24, "0");
// 问题里带邮箱和 QQ 号：地址里一个都不能出现。
function qa(n) {
  const id = hex(n);
  const text = `第${n}个问题 缓存怎么失效 邮箱 person${n}@example.com QQ 8086100${n}`;
  return { kind: "qa", id, t: `2026-10-${String(1 + (n % 28)).padStart(2, "0")}T08:00:00.000Z`, code: id.slice(-8), path: qaCanonicalPath(id.slice(-8), text), question: { speaker: "群友1", text }, answer: { speaker: "bot", text: "答" } };
}
const uuid = (n) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
// 答案（#794）。标题里也带邮箱和 QQ 号。
function entry(n) {
  const id = uuid(n);
  return { id, title: `答案${n} RAG 怎么切块 person${n}@example.com QQ 8086100${n}`, path: entryCanonicalPath(id, `答案${n} RAG 怎么切块 person${n}@example.com QQ 8086100${n}`), updatedAt: `2026-09-${String(1 + (n % 28)).padStart(2, "0")}T08:00:00.000Z` };
}
const TOPICS = { items: [{ id: "rag", slug: "rag", name: "RAG", steps: [{ index: 0, name: "入门", slug: "basics" }, { index: 1, name: "无短名" }] }, { slug: "Bad Slug" }] };

/** Origin stand-in for /api/public/*. Records every call. */
function origin(items, { topics = TOPICS, entries = [], interviews, reports, fail } = {}) {
  const calls = [];
  const fetch = async (request) => {
    const u = new URL(typeof request === "string" || request instanceof URL ? String(request) : request.url);
    calls.push(u.pathname + u.search);
    if (fail?.(u)) return new Response("down", { status: 502 });
    if (u.pathname === "/api/public/topics") return Response.json(topics);
    if (u.pathname === "/api/public/interviews") return interviews === undefined ? new Response("no", { status: 404 }) : Response.json({ items: [], total: interviews, page: 1 });
    if (u.pathname === "/api/public/reports") return reports === undefined ? new Response("no", { status: 404 }) : Response.json({ items: reports, total: reports.length, page: 1, pageSize: 1 });
    if (u.pathname === "/api/public/entries") {
      assert.deepEqual([...u.searchParams.keys()].sort(), ["page", "pageSize"], "the anonymous list, no filters");
      const page = Number(u.searchParams.get("page")), size = Number(u.searchParams.get("pageSize"));
      return Response.json({ items: entries.slice((page - 1) * size, page * size), total: entries.length, page, pageSize: size });
    }
    if (u.pathname === "/api/public/conversations") {
      assert.equal(u.searchParams.get("view"), "qa");
      const page = Number(u.searchParams.get("page")), size = Number(u.searchParams.get("pageSize"));
      return Response.json({ items: items.slice((page - 1) * size, page * size), total: items.length, page, pageSize: size });
    }
    return new Response("no", { status: 404 });
  };
  return { calls, fetch };
}

const fetchSitemap = (request, stub, over) => worker.fetch(request, env(over), undefined, { dispatch: stub.fetch });

const locs = (xml) => [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]);

test("sitemap lists the public pages, folder pages and every public Q&A once, by canonical address", async () => {
  const items = Array.from({ length: 123 }, (_, i) => qa(i + 1));
  const answers = Array.from({ length: 57 }, (_, i) => entry(i + 1));
  const stub = origin([...items, { kind: "standalone", id: hex(999) }, { ...qa(500), path: "/entries?id=x" }], {
    entries: [...answers, { ...entry(900), path: "/entries?id=bad" }, { ...entry(901), path: undefined }, answers[0]],
  });
  const res = await fetchSitemap(req("/sitemap.xml"), stub);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /^application\/xml/);
  const xml = await res.text();
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<urlset xmlns="http:\/\/www.sitemaps.org\/schemas\/sitemap\/0.9">/);
  assert.match(xml, /<\/urlset>\n$/);
  const all = locs(xml);
  const qaLocs = all.filter((loc) => loc.startsWith(`${SITE}/qa/`));
  assert.equal(qaLocs.length, items.length, "one row per public Q&A");
  assert.deepEqual(qaLocs, items.map((item) => `${SITE}${item.path}`));
  const entryLocs = all.filter((loc) => loc.startsWith(`${SITE}/a/`));
  assert.deepEqual(entryLocs, answers.map((item) => `${SITE}${item.path}`), "one row per public answer, only canonical paths");
  assert.match(xml, new RegExp(`<loc>${SITE}${answers[0].path}</loc><lastmod>2026-09-02</lastmod>`));
  for (const path of SITEMAP_PAGES) assert.ok(all.includes(`${SITE}${path}`), path);
  assert.ok(all.includes(`${SITE}/updates`), "更新公告 is a public page (#1002)");
  assert.ok(all.includes(`${SITE}/topics/rag`) && all.includes(`${SITE}/topics/rag/basics`));
  assert.equal(all.length, new Set(all).size, "no duplicates");
  for (const banned of ["/login", "/account", "/admin", "/search", "/home", "/api/", "/entries?", "Bad"]) assert.ok(!all.some((loc) => loc.includes(banned)), banned);
  assert.doesNotMatch(xml, /example\.com|@|8086100/, "no mail address or QQ number in any address");
  assert.match(xml, /<lastmod>2026-10-\d{2}<\/lastmod>/);
  assert.ok(stub.calls.every((call) => call.startsWith("/api/public/")), "only public APIs are read");
  assert.equal(stub.calls.filter((call) => call.startsWith("/api/public/entries")).length, 2, "57 answers are two pages of 50");
});

test("a withdrawn answer leaves the next sitemap; a failed answers page is 503", async () => {
  const beforeStub = origin([qa(1)], { entries: [entry(1), entry(2)] });
  const afterStub = origin([qa(1)], { entries: [entry(2)] });
  const before = await (await buildSitemap("/sitemap.xml", SITE, (p) => beforeStub.fetch(`https://origin.example${p}`))).text();
  const after = await (await buildSitemap("/sitemap.xml", SITE, (p) => afterStub.fetch(`https://origin.example${p}`))).text();
  assert.ok(locs(before).includes(`${SITE}${entry(1).path}`));
  assert.ok(!locs(after).includes(`${SITE}${entry(1).path}`));
  assert.ok(locs(after).includes(`${SITE}${entry(2).path}`));
  const down = origin([qa(1)], { entries: [entry(1)], fail: (u) => u.pathname === "/api/public/entries" });
  assert.equal((await fetchSitemap(req("/sitemap.xml"), down)).status, 503);
});

test("robots.txt keeps the production rules and declares the sitemap", async () => {
  const res = await worker.fetch(req("/robots.txt"), env());
  assert.equal(await res.text(), `${ROBOTS}\nSitemap: ${SITE}/sitemap.xml\n`);
  const bare = await worker.fetch(req("/robots.txt"), env({ PUBLIC_SITE_URL: "" }));
  assert.equal(await bare.text(), `${ROBOTS}\nSitemap: https://${HOST}/sitemap.xml\n`);
});

test("staging has no sitemap and its robots.txt does not name one", async () => {
  const stub = origin([qa(1)]);
  const res = await fetchSitemap(req("/sitemap.xml"), stub, { ROBOTS_NOINDEX: "1" });
  assert.equal(res.status, 404);
  assert.equal(res.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(stub.calls.length, 0);
  assert.equal(await (await worker.fetch(req("/robots.txt"), env({ ROBOTS_NOINDEX: "1" }))).text(), "User-agent: *\nDisallow: /\n");
});

test("a failed page is 503, never half a sitemap", async () => {
  const stub = origin(Array.from({ length: 80 }, (_, i) => qa(i + 1)), { fail: (u) => u.searchParams.get("page") === "2" });
  const res = await fetchSitemap(req("/sitemap.xml"), stub);
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("retry-after"), "600");
  assert.doesNotMatch(await res.text(), /<loc>/);
  const topicsDown = origin([qa(1)], { fail: (u) => u.pathname === "/api/public/topics" });
  assert.equal((await fetchSitemap(req("/sitemap.xml"), topicsDown)).status, 503);
});

test("HEAD has no body; other methods are refused; unknown shards are 404", async () => {
  const stub = origin([qa(1)]);
  const head = await fetchSitemap(req("/sitemap.xml", { method: "HEAD" }), stub);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.equal((await fetchSitemap(req("/sitemap.xml", { method: "POST" }), stub)).status, 405);
  assert.equal((await fetchSitemap(req("/sitemap-1.xml"), stub)).status, 404, "one file needs no shards");
  assert.equal((await fetchSitemap(req("/sitemap-0.xml"), stub)).status, 404);
});

test("past the per-file limit /sitemap.xml becomes an index and each shard holds its slice", async () => {
  const items = Array.from({ length: 25 }, (_, i) => qa(i + 1));
  const stub = origin(items);
  const load = (path) => stub.fetch(`https://origin.example${path}`);
  const index = await (await buildSitemap("/sitemap.xml", SITE, load, { max: 10 })).text();
  assert.match(index, /<sitemapindex /);
  // 7 always-listed pages + 2 folder pages + 25 Q&A = 34 → 4 files (interviews/reports are empty here and not listed).
  assert.deepEqual(locs(index), [1, 2, 3, 4].map((n) => `${SITE}/sitemap-${n}.xml`));
  const shards = [];
  for (const n of [1, 2, 3, 4]) shards.push(...locs(await (await buildSitemap(`/sitemap-${n}.xml`, SITE, load, { max: 10 })).text()));
  assert.equal(shards.length, 34);
  assert.equal(new Set(shards).size, 34);
  assert.equal(await buildSitemap("/sitemap-5.xml", SITE, load, { max: 10 }), undefined);
});

test("Q&A and public reads always run on the Worker (D1), never falling back to an origin", async () => {
  const res = await worker.fetch(req("/sitemap.xml"), env());
  // No DB binding in this test: Worker projection route answers 503 directly.
  assert.equal(res.status, 503);
});

test("one failed read is retried once; the build reads as the sitemap, not as the visitor", async () => {
  const items = Array.from({ length: 120 }, (_, i) => qa(i + 1));
  let failed = false;
  const stub = origin(items, { fail: (u) => u.searchParams.get("page") === "2" && !failed && (failed = true) });
  const forwarded = [];
  const inner = stub.fetch;
  stub.fetch = async (request) => { forwarded.push(request?.headers?.get?.("cf-connecting-ip")); return inner(request); };
  const res = await fetchSitemap(req("/sitemap.xml", { headers: { "cf-connecting-ip": "203.0.113.9" } }), stub);
  assert.equal(res.status, 200);
  assert.equal(locs(await res.text()).filter((loc) => loc.includes("/qa/")).length, 120);
  assert.equal(stub.calls.filter((call) => call.includes("page=2")).length, 2, "page 2 retried once");
  assert.ok(forwarded.length && forwarded.every((ip) => ip === "sitemap"), "the visitor's rate budget is not used");
});

test("a failed build serves the last good sitemap kept at the edge", async () => {
  const store = new Map();
  const previous = globalThis.caches;
  globalThis.caches = { default: {
    match: async (key) => { const hit = store.get(key.url); return hit ? hit.clone() : undefined; },
    put: async (key, res) => { store.set(key.url, res.clone()); },
  } };
  try {
    const good = origin([qa(1), qa(2)]);
    assert.equal((await fetchSitemap(req("/sitemap.xml"), good)).status, 200);
    store.delete(`https://${HOST}/sitemap.xml`); // the hour-long copy has expired
    const down = origin([], { fail: () => true });
    const res = await fetchSitemap(req("/sitemap.xml"), down);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /^application\/xml/);
    assert.equal(locs(await res.text()).filter((loc) => loc.includes("/qa/")).length, 2);
  } finally { globalThis.caches = previous; }
});

test("sitemap 不收无上下文的提问，相同提问只留最新一条（#1338）", async () => {
  const text = "这篇文章讲了什么 https://example.com/post/1";
  const one = (n, over = {}) => ({ ...qa(n), ...over });
  const items = [
    one(1),
    one(2, { lowInfo: true, question: { speaker: "群友1", text: "看看这个" } }),
    one(3, { question: { speaker: "群友1", text }, path: qaCanonicalPath(hex(3).slice(-8), text) }),
    one(4, { question: { speaker: "群友2", text: `${text}！` }, path: qaCanonicalPath(hex(4).slice(-8), text) }),
    one(5),
  ];
  const res = await fetchSitemap(req("/sitemap.xml"), origin(items));
  const qaLocs = locs(await res.text()).filter((loc) => loc.startsWith(`${SITE}/qa/`));
  assert.deepEqual(qaLocs, [items[0], items[2], items[4]].map((item) => `${SITE}${item.path}`));
});

// #1335: /interviews and /reports follow the nav rule (nav-presence.ts): interviews total > 0, newest weekly within 14 UTC days.
const NOW = new Date("2026-10-31T12:00:00Z");
const sitemapAt = async (stub, now = NOW) => locs(await (await buildSitemap("/sitemap.xml", SITE, (p) => stub.fetch(`https://origin.example${p}`), { now })).text());

test("sitemap omits /interviews when there are no interviews and lists it once there are", async () => {
  const empty = await sitemapAt(origin([qa(1)], { interviews: 0, reports: [{ date: "2026-10-30" }] }));
  assert.ok(!empty.includes(`${SITE}/interviews`));
  assert.ok(empty.includes(`${SITE}/reports`) && empty.includes(`${SITE}/entries`) && empty.includes(`${SITE}/about`), "other pages stay");
  const some = await sitemapAt(origin([qa(1)], { interviews: 3, reports: [] }));
  assert.ok(some.includes(`${SITE}/interviews`));
  assert.ok(!some.includes(`${SITE}/reports`), "no weekly at all");
});

test("sitemap omits /reports when the newest weekly is older than 14 UTC days (inclusive boundary)", async () => {
  const at = async (date) => (await sitemapAt(origin([qa(1)], { interviews: 1, reports: [{ date: "2026-01-01" }, { date }] }))).includes(`${SITE}/reports`);
  assert.equal(await at("2026-10-17"), true, "exactly 14 days is still fresh");
  assert.equal(await at("2026-10-16"), false, "15 days is stale");
  assert.equal(await at("2026-10-03"), false, "the 4-week-old report from the issue");
  assert.equal(await at("not-a-date"), false);
  const to = await sitemapAt(origin([qa(1)], { reports: [{ to: "2026-10-30" }] }));
  assert.ok(to.includes(`${SITE}/reports`), "falls back to `to` like the nav");
});

test("sitemap lists fresh report permalinks and omits stale or withdrawn ones (#1672)", async () => {
  const reports = [
    { id: "w", kind: "weekly", date: "2026-10-26", from: "2026-10-20", to: "2026-10-26", publicId: "weekly-2026-10-20-2026-10-26" },
    { id: "d", kind: "daily", date: "2026-10-30", from: "2026-10-30", to: "2026-10-30", publicId: "daily-2026-10-30" },
    { id: "old", kind: "weekly", date: "2026-01-01", from: "2025-12-26", to: "2026-01-01", publicId: "weekly-2025-12-26-2026-01-01" },
    { id: "bare", kind: "note", date: "2026-10-31", content: "没有窗口，列不了" },
  ];
  const listed = await sitemapAt(origin([qa(1)], { interviews: 1, reports }));
  assert.ok(listed.includes(`${SITE}/reports`), "the section stays while a weekly is fresh");
  assert.ok(listed.includes(`${SITE}/reports/weekly-2026-10-20-2026-10-26`));
  assert.ok(listed.includes(`${SITE}/reports/daily-2026-10-30`));
  assert.ok(!listed.includes(`${SITE}/reports/weekly-2025-12-26-2026-01-01`), "older than 14 UTC days");
  assert.ok(!listed.includes(`${SITE}/reports/daily-2026-10-31`), "a row that is not a daily or weekly has no permalink");
  const withdrawn = await sitemapAt(origin([qa(1)], { interviews: 1, reports: reports.filter((item) => item.id === "old") }));
  assert.ok(!withdrawn.includes(`${SITE}/reports/weekly-2026-10-20-2026-10-26`), "a report the API no longer returns is not listed");
  assert.ok(!withdrawn.includes(`${SITE}/reports`), "the section follows the same freshness rule");
});

test("a failed interviews/reports probe only drops those two pages, never the sitemap", async () => {
  const stub = origin([qa(1)], { interviews: 5, reports: [{ date: "2026-10-30" }], fail: (u) => u.pathname === "/api/public/interviews" || u.pathname === "/api/public/reports" });
  const all = await sitemapAt(stub);
  assert.ok(!all.includes(`${SITE}/interviews`) && !all.includes(`${SITE}/reports`));
  assert.ok(all.includes(`${SITE}/entries`) && all.some((loc) => loc.startsWith(`${SITE}/qa/`)));
});
