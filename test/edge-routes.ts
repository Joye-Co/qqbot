import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { mkTmp } from "./tmp-dir.ts";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const root = mkTmp("qq-edge-routes-");
process.env.QQBOT_CONFIG_DIR = path.join(root, "config");
process.env.QQBOT_DASHBOARD_DATA_DIR = path.join(root, "dashboard");
fs.mkdirSync(process.env.QQBOT_CONFIG_DIR, { recursive: true });

const { fakeD1 } = await import("./fake-d1.js");
const { hashPassword } = await import("../gateway/worker/admin-session-route.js");
const { clearLoginLimits, loginRetryAfterSec, recordLoginFailure } = await import("../src/dashboard/login-limit.js");
const { evictLoginBuckets, LOGIN_IP_CAP } = await import("../src/dashboard/login-limit.js");
const { clearPublicReads } = await import("../gateway/worker/route-table.js");
const { clearSearchZeroLimit } = await import("../gateway/worker/public-search-route.js");
const { takeFoldCalls } = await import("../src/dashboard/search-query.js");
const worker = (await import("../gateway/worker/index.js")).default;

const HOST = "dash.example";
const S = (n) => n.toString(16).padStart(24, "0");
const PASSWORD = "correct horse battery";
const IP_A = "203.0.113.10";
const IP_B = "203.0.113.11";

function database() {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys=ON");
  for (const file of fs.readdirSync("gateway/migrations").filter((name) => name.endsWith(".sql")).sort()) {
    raw.exec(fs.readFileSync(path.join("gateway/migrations", file), "utf8"));
  }
  return raw;
}

function entryRow(id, title, status, featured, source) {
  return {
    id, title, conclusion: "先测量，再缓存昂贵且输入稳定的计算。", points: ["依赖变化后需要重新计算"],
    type: "method", discussion: null, topicId: "agent-engineering", step: 0, asOf: "2026-09-20", mayExpire: false,
    status, featured, sourceIds: [source], relatedIds: [], revisions: [{ at: "2026-09-20T00:00:00.000Z", summary: "初稿" }],
    createdAt: "2026-09-20T00:00:00.000Z", updatedAt: "2026-09-20T00:00:00.000Z",
  };
}

function insertEntry(raw, entry) {
  raw.prepare(`INSERT INTO entries(id, title, conclusion, points, type, discussion, topic_id, step, as_of, may_expire, status, featured, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    entry.id, entry.title, entry.conclusion, JSON.stringify(entry.points), entry.type, null, entry.topicId, entry.step,
    entry.asOf, entry.mayExpire ? 1 : 0, entry.status, entry.featured ? 1 : 0, entry.createdAt, entry.updatedAt,
  );
  raw.prepare("INSERT INTO entry_sources(entry_id, source_id) VALUES (?, ?)").run(entry.id, entry.sourceIds[0]);
  raw.prepare("INSERT INTO entry_revisions(entry_id, at, summary) VALUES (?,?,?)").run(entry.id, entry.revisions[0].at, entry.revisions[0].summary);
}

function seed(raw) {
  raw.prepare("INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
    .run("agent-engineering", "Agent 工程", "从入门到上线", null, 0, "2026-09-20T00:00:00.000Z", "2026-09-20T00:00:00.000Z");
  raw.prepare("INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
    .run("agent-engineering-s0", "入门", "", "agent-engineering", 0, "2026-09-20T00:00:00.000Z", "2026-09-20T00:00:00.000Z");
  raw.prepare("INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
    .run("agent-engineering-s1", "进阶", "", "agent-engineering", 1, "2026-09-20T00:00:00.000Z", "2026-09-20T00:00:00.000Z");
  const visible = entryRow("cache-when", "什么时候值得缓存", "published", true, S(1));
  const hiddenSource = entryRow("hidden-source", "来源还没公开", "published", true, S(2));
  const draft = entryRow("still-draft", "还是草稿", "draft", true, S(1));
  const risky = entryRow("do-not-share", "这段请勿公开", "published", true, S(1));
  for (const entry of [visible, hiddenSource, draft, risky]) insertEntry(raw, entry);
  raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)")
    .run(S(1), "2026-09-20T01:00:00.000Z", "user", "群友1", "缓存怎么设计");
  return { visible, hiddenSource, draft, risky };
}

function envOf(raw, over = {}) {
  return {
    DB: fakeD1(raw), ALLOWED_HOSTS: HOST, GATEWAY_KEY: "test-gateway-key", UPSTREAM_ORIGIN: "https://origin.example",
    DASHBOARD_PASSWORD_HASH: hashPassword(PASSWORD), EDGE_ROUTES: "public-entries,public-projection,admin-entries,admin-content,admin-session",
    ...over,
  };
}

async function call(env, method, pathname, opts = {}) {
  const headers = { "cf-connecting-ip": opts.ip ?? IP_A, origin: opts.origin ?? `https://${HOST}` };
  if (opts.forwarded) headers["x-forwarded-for"] = opts.forwarded;
  if (opts.cookie) headers.cookie = opts.cookie;
  const init = { method, headers };
  if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
  const res = await worker.fetch(new Request(`https://${opts.host ?? HOST}${pathname}`, init), env, opts.ctx);
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { status: res.status, body, cookie: res.headers.get("set-cookie"), text, headers: res.headers };
}

test("public entries match the edge whitelist and hide drafts, private sources and risky text", async () => {
  clearPublicReads();
  const raw = database();
  seed(raw);
  const res = await call(envOf(raw), "GET", "/api/public/entries");
  assert.equal(res.status, 200);
  assert.equal(res.body.items.length, 1);
  assert.equal(res.body.items[0].id, "cache-when");
  assert.equal("status" in res.body.items[0], false);
  const head = await worker.fetch(new Request(`https://${HOST}/api/public/entries`, { method: "HEAD", headers: { "cf-connecting-ip": IP_A } }), envOf(raw));
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("messages keep the public field whitelist", async () => {
  clearPublicReads();
  const raw = database();
  seed(raw);
  const res = await call(envOf(raw), "GET", "/api/public/messages");
  assert.equal(res.status, 200);
  assert.equal(res.body.items.length, 1);
  assert.deepEqual(Object.keys(res.body.items[0]).sort(), ["id", "role", "speaker", "t", "text"]);
  assert.equal(res.body.items[0].text, "缓存怎么设计");
  assert.equal(res.body.items[0].speaker, "群友");
});

test("the Q&A list reads every short code at once, not one D1 query per question", async () => {
  clearPublicReads();
  const raw = database();
  const turns = 40;
  for (let i = 0; i < turns; i++) {
    const q = S(1000 + 2 * i), a = S(1001 + 2 * i), t = `2026-09-20T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`;
    raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(q, t, "user", "群友1", `问题${i}`);
    raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(a, t, "bot", "bot", `回答${i}`);
    raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)").run(q, a, "recorded", "[]");
    raw.prepare("INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id, qa_code) VALUES (?,?,?,?,?,1,?)").run(q, t, "user", "群友1", `问题${i}`, i > 0 ? q.slice(-8) : null);
  }
  const db = fakeD1(raw);
  let queries = 0;
  const counting = { ...db, prepare: (sql) => { queries += 1; return db.prepare(sql); } };
  const list = await call(envOf(raw, { DB: counting }), "GET", "/api/public/conversations?pageSize=50");
  assert.equal(list.status, 200);
  assert.equal(list.body.qaCount, turns);
  assert.ok(list.body.items.every((item) => typeof item.code === "string"), "every Q&A has a code, including the one assigned now");
  assert.ok(queries < 20, `${queries} D1 queries for ${turns} Q&A`);
  assert.equal((raw.prepare("SELECT count(*) AS n FROM dashboard_messages WHERE qa_code IS NOT NULL").get()).n, turns);
  queries = 0;
  const one = await call(envOf(raw, { DB: counting }), "GET", `/api/public/conversations?id=${S(1010)}`);
  assert.equal(one.status, 200);
  assert.equal(one.body.items[0].code, S(1010).slice(-8));
  assert.ok(queries < 20, `${queries} D1 queries for one Q&A detail`);
});

test("Q&A items carry their topic like the origin, and no empty context", async () => {
  clearPublicReads();
  const raw = database();
  raw.prepare("INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
    .run("agent-engineering", "Agent 工程", "", null, 0, "2026-09-21T00:00:00.000Z", "2026-09-21T00:00:00.000Z");
  for (const [i, topic] of [[0, "agent-engineering"], [1, null]]) {
    const q = S(2000 + 2 * i), a = S(2001 + 2 * i), t = `2026-09-21T0${i}:00:00.000Z`;
    raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(q, t, "user", "群友1", `问题${i}`);
    raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(a, t, "bot", "bot", `回答${i}`);
    raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)").run(q, a, "recorded", "[]");
    raw.prepare("INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id, qa_code) VALUES (?,?,?,?,?,1,?)").run(q, t, "user", "群友1", `问题${i}`, q.slice(-8));
    if (topic) raw.prepare("INSERT INTO topic_labels(kind, content_id, topic_id, sub_id, status, source, locked, updated_at) VALUES ('qa', ?, ?, NULL, 'applied', 'human', 1, ?)").run(q, topic, t);
  }
  const tagged = S(2000), plain = S(2002);
  const topic = { id: "agent-engineering", slug: "agent-engineering", name: "Agent 工程" };
  const list = await call(envOf(raw), "GET", "/api/public/conversations");
  assert.equal(list.status, 200);
  const byId = new Map(list.body.items.map((item) => [item.id, item]));
  assert.deepEqual(byId.get(tagged).topic, topic);
  assert.equal("topic" in byId.get(plain), false);
  assert.ok(list.body.items.every((item) => !("context" in item)), "no context field when the turn has none");
  for (const id of [tagged, tagged.slice(-8)]) {
    clearPublicReads();
    const one = await call(envOf(raw), "GET", `/api/public/conversations?id=${id}`);
    assert.deepEqual(one.body.items[0].topic, topic);
    assert.equal("context" in one.body.items[0], false);
  }
});

// #857: the search page's one request, from the three public groups' own handlers.
const SEARCH_ROUTES = "public-entries,public-projection,public-forms,public-search";
function seedSearch(raw) {
  const seeded = seed(raw);
  const q = S(3000), a = S(3001);
  raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(q, "2026-09-22T00:00:00.000Z", "user", "群友1", "缓存失效怎么设计");
  raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(a, "2026-09-22T00:01:00.000Z", "bot", "bot", "先按读写比例选策略");
  raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)").run(q, a, "recorded", "[]");
  raw.prepare("INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id, qa_code) VALUES (?,?,?,?,?,1,?)").run(q, "2026-09-22T00:00:00.000Z", "user", "群友1", "缓存失效怎么设计", q.slice(-8));
  raw.prepare("INSERT INTO public_knowledge(id, created_at, kind, topic, summary, confidence, source_ids) VALUES (?,?,?,?,?,?,?)")
    .run("k-cache", "2026-09-22T00:02:00.000Z", "qa", "缓存失效策略", "读多写少时用过期时间", "high", JSON.stringify([q]));
  return seeded;
}

test("search answers its three sections here, with the same matcher as the origin (#857, #906)", async () => {
  clearPublicReads();
  const raw = database();
  seedSearch(raw);
  const seen = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => { seen.push(String(url)); throw new Error("origin"); };
  try {
    const env = envOf(raw, { EDGE_ROUTES: SEARCH_ROUTES, TUNNEL_OFFLINE: "1" });
    // Neither query is a phrase in the text: only the shared token fallback (src/dashboard/search-query.ts) finds them.
    const res = await call(env, "GET", `/api/public/search?q=${encodeURIComponent("缓存 值得")}`);
    assert.equal(res.status, 200);
    // #906: no 精华 section.
    assert.deepEqual(Object.keys(res.body), ["entries", "qa", "interviews"]);
    assert.deepEqual(res.body.entries.items.map((item) => item.id), ["cache-when"]);
    assert.deepEqual(res.body.interviews, (await call(env, "GET", `/api/public/interviews?q=${encodeURIComponent("缓存 值得")}`)).body);
    assert.deepEqual(res.body.interviews.items, []);

    const other = await call(env, "GET", `/api/public/search?q=${encodeURIComponent("策略 失效")}&type=method&page=1&pageSize=10`);
    assert.equal(other.status, 200);
    assert.deepEqual(other.body.qa.items.map((item) => item.id), [S(3000)]);
    assert.deepEqual([other.body.entries.page, other.body.entries.pageSize], [1, 10]);
    // Each section is the group's own list answer for the same query, as the origin builds it.
    const qa = await call(env, "GET", `/api/public/conversations?q=${encodeURIComponent("策略 失效")}&page=1&pageSize=5`);
    assert.deepEqual(other.body.qa, qa.body);
    assert.deepEqual(seen, []);
  } finally { globalThis.fetch = original; }
});

// #906: the old 精华 addresses, answered from D1 with the tunnel off. Same lookup as the answer page /a/.
test("/k/<id> is 301 to the migrated answer or to /topics, and /knowledge to the 推荐 list, without the origin (#906)", async () => {
  clearPublicReads();
  const raw = database();
  seed(raw);
  insertEntry(raw, entryRow("knowledge-k-cache", "缓存失效策略", "published", true, S(1)));
  insertEntry(raw, entryRow("knowledge-k-draft", "还没发布", "draft", true, S(1)));
  insertEntry(raw, { ...entryRow("knowledge-k-loose", "没有文件夹的答案", "published", true, S(1)), topicId: null, step: null });
  const seen = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => { seen.push(String(url)); throw new Error("origin"); };
  try {
    const env = envOf(raw, { EDGE_ROUTES: "public-entries,public-projection", TUNNEL_OFFLINE: "1" });
    for (const [path, status, location] of [
      ["/k/k-cache", 301, "/a/knowledge-k-cache"],
      ["/k/k-draft", 301, "/topics"],
      ["/k/never-migrated", 301, "/topics"],
      ["/knowledge", 301, "/topics?filter=picks"],
      [`/knowledge?q=${encodeURIComponent("缓存")}&page=2`, 301, `/topics?filter=picks&q=${encodeURIComponent("缓存")}`],
    ]) {
      const res = await worker.fetch(new Request(`https://${HOST}${path}`, { headers: { "cf-connecting-ip": IP_A } }), env);
      assert.equal(res.status, status, path);
      assert.equal(res.headers.get("location"), location, path);
    }
    // The answer address it points to is the canonical one: the answer page does not redirect again.
    const assets = { fetch: async () => new Response("<!doctype html><html><head><title>x</title></head><body></body></html>", { status: 200, headers: { "content-type": "text/html" } }) };
    const page = await worker.fetch(new Request(`https://${HOST}/a/knowledge-k-cache`, { headers: { "cf-connecting-ip": IP_A } }), { ...env, ASSETS: assets });
    assert.equal(page.status, 200);
    assert.deepEqual(seen, []);
    // #906: the topic list counts answers only.
    clearPublicReads();
    const topics = await call(env, "GET", "/api/public/topics");
    assert.deepEqual(Object.keys(topics.body.items[0]), ["id", "slug", "name", "intro", "steps", "entryCount"]);
    assert.equal(topics.body.items[0].entryCount, 2);
    // #1334: folders plus 未归类 are the total, the bucket is a list filter, and no intro is blank.
    assert.equal(topics.body.items.reduce((n, t) => n + t.entryCount, 0) + topics.body.unclassifiedCount, topics.body.total);
    assert.ok(topics.body.items.every(t => t.intro.trim()));
    const rest = await call(env, "GET", "/api/public/entries?topic=unclassified");
    assert.equal(rest.status, 200);
    assert.equal(rest.body.total, topics.body.unclassifiedCount);
    assert.ok(rest.body.total > 0, "the migrated answers are in no folder here");
    const searched = await call(env, "GET", `/api/public/entries?q=${encodeURIComponent("缓存")}`);
    assert.equal(Object.values(searched.body.topicCounts).reduce((n, c) => n + c, 0), searched.body.total);
  } finally { globalThis.fetch = original; }
});

test("search: a zero-result search writes one redacted search_zero signal; hits, failed sections and private terms do not (#1505)", async () => {
  clearPublicReads();
  clearSearchZeroLimit();
  const raw = database();
  seedSearch(raw);
  const env = envOf(raw, { EDGE_ROUTES: SEARCH_ROUTES });
  const rows = () => raw.prepare("SELECT channel, text, n FROM knowledge_gap_signals ORDER BY text").all().map((r) => ({ ...r }));
  assert.equal((await call(env, "GET", `/api/public/search?q=${encodeURIComponent("缓存")}`)).status, 200);
  assert.deepEqual(rows(), [], "a search with hits is not a gap");
  const miss = encodeURIComponent("Zzqx 不存在的词");
  assert.equal((await call(env, "GET", `/api/public/search?q=${miss}`)).status, 200);
  assert.equal((await call(env, "GET", `/api/public/search?q=${miss}`)).status, 200);
  assert.deepEqual(rows(), [{ channel: "search_zero", text: "zzqx 不存在的词", n: 2 }]);
  assert.equal((await call(env, "GET", `/api/public/search?q=${encodeURIComponent("reader@example.org")}`)).status, 200);
  assert.equal(rows().length, 1, "an e-mail shaped term is dropped");
  raw.exec("DROP TABLE interview_submissions");
  assert.equal((await call(env, "GET", `/api/public/search?q=${encodeURIComponent("另一个没有的词")}`)).status, 200);
  assert.equal(rows().length, 1, "a failed section is not a zero result");
});

test("search: a real-shaped zero is stored and a zzzz probe is not, unless ignore is off (#1658)", async () => {
  clearPublicReads();
  clearSearchZeroLimit();
  const raw = database();
  seedSearch(raw);
  const rows = () => raw.prepare("SELECT text FROM knowledge_gap_signals ORDER BY text").all().map((r) => r.text);
  const env = envOf(raw, { EDGE_ROUTES: SEARCH_ROUTES });
  assert.equal((await call(env, "GET", `/api/public/search?q=${encodeURIComponent("冷门词甲乙丙")}`)).status, 200);
  assert.equal((await call(env, "GET", `/api/public/search?q=${encodeURIComponent("zzzznonexistentxyz")}`)).status, 200);
  assert.deepEqual(rows(), ["冷门词甲乙丙"]);
  clearPublicReads();
  clearSearchZeroLimit();
  const named = envOf(raw, { EDGE_ROUTES: SEARCH_ROUTES, KNOWLEDGE_GAP_IGNORE: "冷门词甲乙丙" });
  assert.equal((await call(named, "GET", `/api/public/search?q=${encodeURIComponent("另一种冷门问法")}`)).status, 200);
  assert.equal((await call(named, "GET", `/api/public/search?q=${encodeURIComponent("冷门词甲乙丙")}`)).status, 200);
  assert.deepEqual(rows(), ["冷门词甲乙丙", "另一种冷门问法"]);
  clearPublicReads();
  clearSearchZeroLimit();
  const off = envOf(raw, { EDGE_ROUTES: SEARCH_ROUTES, KNOWLEDGE_GAP_IGNORE: "off" });
  assert.equal((await call(off, "GET", `/api/public/search?q=${encodeURIComponent("zzzznonexistentxyz999")}`)).status, 200);
  assert.ok(rows().includes("zzzznonexistentxyz999"));
});

function memoryCache() {
  const store = new Map();
  return {
    async match(request) {
      const hit = store.get(request.url);
      return hit ? hit.clone() : undefined;
    },
    async put(request, response) {
      store.set(request.url, response.clone());
    },
  };
}

function countingD1(raw) {
  const inner = fakeD1(raw);
  const queries = [];
  return {
    binding: {
      prepare(sql) { queries.push(sql); return inner.prepare(sql); },
      batch: (statements) => inner.batch(statements),
    },
    queries,
  };
}

function holdGapWrites(raw) {
  const inner = fakeD1(raw);
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  const state = { reached: false };
  const wrap = (stmt) => ({
    bind: (...args) => wrap(stmt.bind(...args)),
    first: (...args) => stmt.first(...args),
    all: (...args) => stmt.all(...args),
    run: async () => { state.reached = true; await gate; return stmt.run(); },
  });
  return {
    binding: {
      prepare(sql) {
        const stmt = inner.prepare(sql);
        return /knowledge_gap_signals/i.test(sql) ? wrap(stmt) : stmt;
      },
      batch: (statements) => inner.batch(statements),
    },
    state,
    release: () => release(),
  };
}

test("search: a repeat zero does not refold the corpus (#1657)", async () => {
  clearPublicReads();
  clearSearchZeroLimit();
  clearProjectionCache();
  const raw = database();
  seedSearch(raw);
  for (let i = 0; i < 15; i++) {
    raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)")
      .run(S(5000 + i), `2026-09-24T00:${String(i).padStart(2, "0")}:00.000Z`, "user", "群友1", `另一段讨论 ${i}`);
  }
  const env = envOf(raw, { EDGE_ROUTES: SEARCH_ROUTES });
  const q = encodeURIComponent("zzzznonexistentxyz");
  takeFoldCalls();
  assert.equal((await call(env, "GET", `/api/public/search?q=${q}`)).status, 200);
  const first = takeFoldCalls();
  assert.equal((await call(env, "GET", `/api/public/search?q=${q}`)).status, 200);
  const second = takeFoldCalls();
  assert.ok(first > 20, `first fold count ${first}`);
  assert.ok(second < 8, `repeat folded ${second} times`);
});

test("search: an empty result is reused from the edge cache until the projection revision changes (#1657)", async () => {
  clearPublicReads();
  clearSearchZeroLimit();
  clearProjectionCache();
  const raw = database();
  seedSearch(raw);
  const qId = S(4100);
  const aId = S(4101);
  raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(qId, "2026-09-25T00:00:00.000Z", "user", "群友1", "alpha and beta here");
  raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(aId, "2026-09-25T00:01:00.000Z", "bot", "bot", "noted");
  raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)").run(qId, aId, "recorded", "[]");
  raw.prepare("INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id, qa_code) VALUES (?,?,?,?,?,1,?)").run(qId, "2026-09-25T00:00:00.000Z", "user", "群友1", "alpha and beta here", qId.slice(-8));
  const counted = countingD1(raw);
  const env = envOf(raw, { DB: counted.binding, EDGE_ROUTES: SEARCH_ROUTES });
  const previous = globalThis.caches;
  globalThis.caches = { default: memoryCache() };
  const gapN = (text) => raw.prepare("SELECT n FROM knowledge_gap_signals WHERE text = ?").get(text)?.n ?? 0;
  try {
    const miss = encodeURIComponent("zzzznonexistentxyz");
    const first = await call(env, "GET", `/api/public/search?q=${miss}`);
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.qa.items, []);
    assert.equal(first.headers.get("cache-control"), "no-store");
    assert.match(first.headers.get("server-timing") ?? "", /edge-cache;dur=[0-9.]+;desc="miss"/);
    clearProjectionCache();
    counted.queries.length = 0;
    const second = await call(env, "GET", `/api/public/search?q=${miss}`);
    assert.deepEqual(second.body, first.body);
    assert.match(second.headers.get("server-timing") ?? "", /desc="hit"/);
    assert.equal(counted.queries.some((sql) => /public_messages/i.test(sql)), false, counted.queries.join("\n"));
    assert.equal(gapN("zzzznonexistentxyz"), 0, "a cached probe is still not a gap (#1658)");
    const realQ = encodeURIComponent("冷门词甲乙丙");
    const realMiss = await call(env, "GET", `/api/public/search?q=${realQ}`);
    assert.deepEqual(realMiss.body.qa.items, []);
    assert.match(realMiss.headers.get("server-timing") ?? "", /desc="miss"/);
    clearProjectionCache();
    const realHit = await call(env, "GET", `/api/public/search?q=${realQ}`);
    assert.deepEqual(realHit.body, realMiss.body);
    assert.match(realHit.headers.get("server-timing") ?? "", /desc="hit"/);
    assert.equal(gapN("冷门词甲乙丙"), 2, "a cache hit still counts a real gap");
    const wide = await call(env, "GET", `/api/public/search?q=${miss}&pageSize=10`);
    assert.equal(wide.body.entries.pageSize, 10);
    const tokens = await call(env, "GET", `/api/public/search?q=${encodeURIComponent("alpha beta")}`);
    assert.ok(tokens.body.qa.items.some((item) => item.id === qId), "a different tokenization is not the cached miss");
    const hit = S(4200);
    raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(hit, "2026-09-26T00:00:00.000Z", "user", "群友1", "zzzznonexistentxyz 出现了");
    raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(S(4201), "2026-09-26T00:01:00.000Z", "bot", "bot", "看到了");
    raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)").run(hit, S(4201), "recorded", "[]");
    raw.prepare("INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id, qa_code) VALUES (?,?,?,?,?,1,?)").run(hit, "2026-09-26T00:00:00.000Z", "user", "群友1", "zzzznonexistentxyz 出现了", hit.slice(-8));
    bumpDomain(raw, "messages");
    clearProjectionCache();
    counted.queries.length = 0;
    const fresh = await call(env, "GET", `/api/public/search?q=${miss}`);
    assert.ok(fresh.body.qa.items.some((item) => item.id === hit));
    assert.equal(counted.queries.some((sql) => /public_messages/i.test(sql)), true);
  } finally {
    if (previous === undefined) delete globalThis.caches;
    else globalThis.caches = previous;
    clearProjectionCache();
  }
});

test("topics: the public list is reused from the edge cache until the revision changes (#1657)", async () => {
  clearPublicReads();
  clearProjectionCache();
  const raw = database();
  seed(raw);
  const counted = countingD1(raw);
  const env = envOf(raw, { DB: counted.binding });
  const previous = globalThis.caches;
  globalThis.caches = { default: memoryCache() };
  try {
    const first = await call(env, "GET", "/api/public/topics");
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("cache-control"), "no-store");
    clearProjectionCache();
    counted.queries.length = 0;
    const second = await call(env, "GET", "/api/public/topics");
    assert.deepEqual(second.body, first.body);
    assert.match(second.headers.get("server-timing") ?? "", /desc="hit"/);
    assert.equal(counted.queries.some((sql) => /\bfrom entries\b/i.test(sql)), false, counted.queries.join("\n"));
    insertEntry(raw, entryRow("one-more", "新增的答案", "published", true, S(1)));
    bumpDomain(raw, "entries");
    clearProjectionCache();
    counted.queries.length = 0;
    const third = await call(env, "GET", "/api/public/topics");
    assert.ok(counted.queries.some((sql) => /\bfrom entries\b/i.test(sql)));
    assert.notEqual(third.body.items[0].entryCount, first.body.items[0].entryCount);
  } finally {
    if (previous === undefined) delete globalThis.caches;
    else globalThis.caches = previous;
    clearProjectionCache();
  }
});

test("search: the zero-result gap write does not hold the response (#1657)", async () => {
  clearPublicReads();
  clearSearchZeroLimit();
  clearProjectionCache();
  const raw = database();
  seedSearch(raw);
  const held = holdGapWrites(raw);
  const env = envOf(raw, { DB: held.binding, EDGE_ROUTES: SEARCH_ROUTES });
  const ctx = { waitUntil(job) { this.job = job; } };
  let done = false;
  const pending = call(env, "GET", `/api/public/search?q=${encodeURIComponent("冷门词甲乙丙")}`, { ctx }).then((res) => { done = true; return res; });
  const start = Date.now();
  while (!(done && held.state.reached) && Date.now() - start < 2000) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(held.state.reached, true, "the zero path still writes the signal");
  assert.equal(done, true, "the response does not wait for that write");
  held.release();
  const res = await pending;
  await ctx.job;
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.qa.items, []);
  assert.equal(raw.prepare("SELECT COUNT(*) AS c FROM knowledge_gap_signals").get().c, 1);
});

test("search page: its own read skips search_zero, including a cache hit; a visitor header still counts (#1656, #1657)", async () => {
  const { clearProjectionCache } = await import("../gateway/worker/projection-cache.js");
  clearPublicReads();
  clearSearchZeroLimit();
  clearProjectionCache();
  const raw = database();
  seedSearch(raw);
  // A real-shaped miss. A zzzz probe is dropped by #1658 even for a visitor, so it would not show that the page's own read is the skip.
  const q = "冷门词甲乙丙";
  let limited = 0;
  const SHELL = "<!doctype html><html><head><title>夹夹</title></head><body><div id=\"root\"></div></body></html>";
  const ASSETS = { fetch: async (req) => new URL(req.url).pathname === "/index.html" ? new Response(SHELL, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }) : new Response("missing", { status: 404 }) };
  const env = envOf(raw, {
    EDGE_ROUTES: SEARCH_ROUTES,
    TUNNEL_OFFLINE: "1",
    ASSETS,
    SEARCH_LIMIT: { limit: async () => { limited += 1; return { success: true }; } },
  });
  const rows = () => raw.prepare("SELECT channel, text, n FROM knowledge_gap_signals ORDER BY text").all().map((row) => ({ ...row }));
  const previous = globalThis.caches;
  globalThis.caches = { default: memoryCache() };
  const page = (term) => worker.fetch(new Request(`https://${HOST}/search?q=${encodeURIComponent(term)}`, { headers: { "cf-connecting-ip": IP_A } }), env);
  try {
    const first = await page(q);
    const html = await first.text();
    assert.equal(first.status, 200);
    assert.match(html, /没找到「冷门词甲乙丙」/);
    assert.deepEqual(rows(), [], "the page render is not a gap");
    assert.equal(limited, 0, "the page render does not take a SEARCH_LIMIT slot");
    const again = await page(q);
    assert.match(await again.text(), /没找到「冷门词甲乙丙」/);
    assert.deepEqual(rows(), [], "a cached page render is still not a gap");
    const api = await call(env, "GET", `/api/public/search?q=${encodeURIComponent(q)}`);
    assert.equal(api.status, 200);
    assert.match(api.headers.get("server-timing") ?? "", /desc="hit"/, "the page render stored the empty body");
    assert.deepEqual(rows(), [{ channel: "search_zero", text: q, n: 1 }], "the visitor's cache hit still counts");
    const spoof = await worker.fetch(new Request(`https://${HOST}/api/public/search?q=${encodeURIComponent(q)}`, {
      headers: { "cf-connecting-ip": IP_A, "x-qqbot-search-render": "1" },
    }), env);
    assert.equal(spoof.status, 200);
    await spoof.text();
    assert.equal(rows()[0].n, 2, "the public entry strips the header, so a visitor cannot skip the gap");
    assert.equal(limited, 2);
    for (let i = 0; i < 10; i++) {
      const rendered = await page(`zzqx页面${i}`);
      const html = await rendered.text();
      assert.equal(rendered.status, 200);
      assert.match(html, /没找到「/, `page ${i}`);
    }
    assert.equal(limited, 2, "page renders do not take a SEARCH_LIMIT slot");
    assert.equal(rows().length, 1, "ten page renders do not write their own gaps");
    assert.equal((await call(env, "GET", `/api/public/search?q=${encodeURIComponent("zzqx页面之后")}`)).status, 200);
    assert.equal(limited, 3);
    assert.equal(rows().length, 2, "those page renders did not use up this IP's search_zero budget");
  } finally {
    if (previous === undefined) delete globalThis.caches;
    else globalThis.caches = previous;
    clearProjectionCache();
  }
});

test("search: one IP writes at most 10 search_zero signals a minute; other IPs and the search itself are unaffected (#1505)", async () => {
  clearPublicReads();
  clearSearchZeroLimit();
  const raw = database();
  seedSearch(raw);
  const env = envOf(raw, { EDGE_ROUTES: SEARCH_ROUTES });
  const count = () => raw.prepare("SELECT COUNT(*) AS c FROM knowledge_gap_signals").get().c;
  for (let i = 0; i < 25; i++) assert.equal((await call(env, "GET", `/api/public/search?q=${encodeURIComponent(`zzqx词${i}`)}`)).status, 200);
  assert.equal(count(), 10, "the 11th and later distinct terms from one IP are not written");
  assert.equal((await call(env, "GET", `/api/public/search?q=${encodeURIComponent("zzqx他人")}`, { ip: IP_B })).status, 200);
  assert.equal(count(), 11, "another IP still writes");
});

test("search: one failing section is an error and the rest still answer; bad queries are 400 like the origin (#857)", async () => {
  clearPublicReads();
  const raw = database();
  seedSearch(raw);
  raw.exec("DROP TABLE interview_submissions");
  const env = envOf(raw, { EDGE_ROUTES: SEARCH_ROUTES });
  const res = await call(env, "GET", `/api/public/search?q=${encodeURIComponent("缓存")}`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.interviews, { error: "内容暂不可用" });
  assert.equal(res.body.entries.items.length, 1);
  assert.equal(res.body.qa.items.length, 1);
  for (const [query, error] of [
    ["", "无效查询参数"], ["q=%20", "无效查询参数"], [`q=${"缓".repeat(121)}`, "搜索最多 120 字"], ["q=x&view=all", "无效查询参数"],
    ["q=x&q=y", "无效查询参数"], ["q=x&type=", "无效查询参数"], ["q=x&type=nope", "无效查询参数"], ["q=x&pageSize=51", "无效查询参数"],
  ]) {
    clearPublicReads();
    const bad = await call(env, "GET", `/api/public/search?${query}`);
    assert.equal(bad.status, 400, query);
    assert.deepEqual(bad.body, { error }, query);
  }
});

test("search counts SEARCH_LIMIT and the public read limit once per request (#857)", async () => {
  clearPublicReads();
  const raw = database();
  seedSearch(raw);
  let limited = 0;
  const env = envOf(raw, { EDGE_ROUTES: SEARCH_ROUTES, SEARCH_LIMIT: { limit: async () => { limited += 1; return { success: true }; } } });
  for (let i = 0; i < 40; i++) assert.equal((await call(env, "GET", `/api/public/search?q=w${i}`)).status, 200);
  assert.equal(limited, 40);
  // 40 searches plus 80 other reads fill the shared 120 a minute; the three sections are not counted on their own.
  for (let i = 0; i < 80; i++) assert.equal((await call(env, "GET", "/api/public/entry-stats")).status, 200, `read ${i}`);
  assert.equal((await call(env, "GET", "/api/public/entry-stats")).status, 429);
});

test("review approval publishes a message and withdrawing it removes the public row", async () => {
  clearPublicReads();
  const raw = database();
  seed(raw);
  const id = S(8);
  raw.prepare("INSERT INTO review_candidates(kind, id, payload, approved) VALUES ('message', ?, ?, 0)").run(id, JSON.stringify({
    id, t: "2026-09-21T00:00:00.000Z", role: "user", speaker: "群友2", text: "缓存失效怎么做",
  }));
  const env = envOf(raw);
  const denied = await call(env, "GET", "/api/entries");
  assert.equal(denied.status, 401);
  const token = "cd".repeat(32);
  raw.prepare("INSERT INTO admin_sessions(token_hash, expires_at) VALUES (?, ?)").run(createHash("sha256").update(token).digest("hex"), "2099-01-01T00:00:00.000Z");
  const cookie = `qb_dash=${token}`;
  const approved = await call(env, "POST", "/api/public-review", { cookie, body: { kind: "message", id, approved: true } });
  assert.equal(approved.status, 200);
  const shown = await call(env, "GET", "/api/public/messages");
  assert.equal(shown.body.items.some((item) => item.id === id), true);
  const withdrawn = await call(env, "POST", "/api/public-review", { cookie, body: { kind: "message", id, approved: false } });
  assert.equal(withdrawn.status, 200);
  const hidden = await call(env, "GET", "/api/public/messages");
  assert.equal(hidden.body.items.some((item) => item.id === id), false);
  const blocked = await call(env, "POST", "/api/entries/review", { cookie, body: { id: "hidden-source", status: "published" } });
  assert.equal(blocked.status, 409);
  const published = await call(env, "POST", "/api/entries/review", { cookie, body: { id: "still-draft", status: "published" } });
  assert.equal(published.status, 200);
  const entries = await call(env, "GET", "/api/public/entries");
  assert.deepEqual(entries.body.items.map((item) => item.id).sort(), ["cache-when", "still-draft"]);
});

test("review switch (#334 step 2): once the cloud review job owns review, the switch is also kept in the review store", async () => {
  clearPublicReads();
  const raw = database();
  seed(raw);
  const id = S(9);
  raw.prepare("INSERT INTO review_candidates(kind, id, payload, approved) VALUES ('message', ?, ?, 0)").run(id, JSON.stringify({
    id, t: "2026-09-21T00:00:00.000Z", role: "user", speaker: "群友2", text: "缓存失效怎么做",
  }));
  const env = envOf(raw);
  const token = "ce".repeat(32);
  raw.prepare("INSERT INTO admin_sessions(token_hash, expires_at) VALUES (?, ?)").run(createHash("sha256").update(token).digest("hex"), "2099-01-01T00:00:00.000Z");
  const cookie = `qb_dash=${token}`;
  const durable = () => ({
    overrides: raw.prepare("SELECT kind, id, approved, source FROM review_overrides").all().map((r) => ({ ...r })),
    audit: raw.prepare("SELECT count(*) AS n FROM review_audit WHERE line_hash IS NOT NULL").get().n,
    revision: raw.prepare("SELECT value FROM kv_state WHERE namespace = 'dashboard_review' AND key = 'revision'").get()?.value,
  });
  assert.equal((await call(env, "POST", "/api/public-review", { cookie, body: { kind: "message", id, approved: true } })).status, 200);
  assert.deepEqual(durable(), { overrides: [], audit: 1, revision: undefined }, "not owned: only the public rows change");
  raw.prepare("INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('dashboard_review', 'owner', 'cloud', '2026-09-21T00:00:00.000Z')").run();
  assert.equal((await call(env, "POST", "/api/public-review", { cookie, body: { kind: "message", id, approved: true } })).status, 200);
  const approved = durable();
  assert.deepEqual(approved.overrides, [{ kind: "message", id, approved: 1, source: "override" }]);
  assert.equal(approved.audit, 2);
  assert.ok(approved.revision);
  assert.equal((await call(env, "POST", "/api/public-review", { cookie, body: { kind: "message", id, approved: false } })).status, 200);
  const withdrawn = durable();
  assert.deepEqual(withdrawn.overrides, [{ kind: "message", id, approved: 0, source: "override" }]);
  assert.equal(withdrawn.audit, 3);
  assert.notEqual(withdrawn.revision, approved.revision);
});

test("takedown and restore on the Worker (#729): paged admin lists, review history kept off the public page", async () => {
  clearPublicReads();
  const raw = database();
  seed(raw);
  const env = envOf(raw);
  const token = "ef".repeat(32);
  raw.prepare("INSERT INTO admin_sessions(token_hash, expires_at) VALUES (?, ?)").run(createHash("sha256").update(token).digest("hex"), "2099-01-01T00:00:00.000Z");
  const cookie = `qb_dash=${token}`;
  const page = await call(env, "GET", "/api/entries?status=published&page=1&pageSize=2", { cookie });
  assert.deepEqual([page.body.total, page.body.page, page.body.pageSize, page.body.items.length], [3, 1, 2, 2]);
  assert.equal(page.body.items[0].publishMethod, "manual");
  const found = await call(env, "GET", `/api/entries?status=published&q=${encodeURIComponent("缓存")}&page=1&pageSize=20`, { cookie });
  assert.deepEqual(found.body.items.map((item) => item.id), ["cache-when"]);
  assert.equal((await call(env, "GET", "/api/entries?pending=0", { cookie })).status, 400);
  raw.prepare("UPDATE entries SET pending_payload = ?, pending_summary = ?, pending_at = ? WHERE id = ?").run(JSON.stringify(entryRow("cache-when", "什么时候值得缓存", "published", true, S(1))), "补了一条", "2026-09-21T00:00:00.000Z", "cache-when");
  const pending = await call(env, "GET", "/api/entries?status=published&pending=1", { cookie });
  assert.deepEqual([pending.body.total, pending.body.items[0].id], [1, "cache-when"]);
  assert.equal((await call(env, "POST", "/api/entries/review", { cookie, body: { id: "cache-when", status: "hidden" } })).status, 200);
  assert.deepEqual((await call(env, "GET", "/api/public/entries")).body.items, []);
  const hidden = await call(env, "GET", "/api/entries?status=hidden&page=1&pageSize=20", { cookie });
  assert.deepEqual(hidden.body.items.map((item) => item.id), ["cache-when"]);
  assert.equal((await call(env, "POST", "/api/entries/review", { cookie, body: { id: "cache-when", status: "published" } })).status, 200);
  const detail = await call(env, "GET", "/api/public/entries?id=cache-when");
  assert.deepEqual(detail.body.items[0].revisions.map((r) => r.summary), ["初稿"]);
  const log = raw.prepare("SELECT summary FROM entry_revisions WHERE entry_id = ? ORDER BY seq").all("cache-when").map((r) => r.summary);
  assert.deepEqual(log, ["初稿", "审核：撤下", "审核：恢复"]);
});

test("login counts CF-Connecting-IP and model routes do not call the origin", async () => {
  clearLoginLimits();
  clearPublicReads();
  const raw = database();
  const env = envOf(raw);
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => { calls.push(String(url)); throw new Error("origin"); };
  try {
    for (let i = 0; i < 5; i++) {
      const failed = await call(env, "POST", "/api/login", { body: { password: "wrong password 1" }, forwarded: IP_B });
      assert.equal(failed.status, 401);
    }
    assert.equal((await call(env, "POST", "/api/login", { body: { password: "wrong password 1" }, forwarded: IP_B })).status, 429);
    assert.equal((await call(env, "POST", "/api/login", { ip: IP_B, body: { password: "wrong password 1" }, forwarded: IP_A })).status, 401);
    const token = "cd".repeat(32);
    raw.prepare("INSERT INTO admin_sessions(token_hash, expires_at) VALUES (?, ?)").run(createHash("sha256").update(token).digest("hex"), "2099-01-01T00:00:00.000Z");
    const cookie = `qb_dash=${token}`;
    const distill = await call(env, "POST", "/api/entries/distill", { cookie, body: {} });
    assert.equal(distill.status, 503);
    assert.equal(distill.body.code, "EDGE_JOBS_UNBOUND");
    assert.deepEqual(calls, []);
  } finally { globalThis.fetch = original; clearLoginLimits(); }
});

function sessionCookie(raw, token) {
  raw.prepare("INSERT INTO admin_sessions(token_hash, expires_at) VALUES (?, ?)").run(createHash("sha256").update(token).digest("hex"), "2099-01-01T00:00:00.000Z");
  return `qb_dash=${token}`;
}
const tokenOf = (setCookie) => /qb_dash=([0-9a-f]{64})/.exec(setCookie ?? "")?.[1];

const RUN_PATHS = [["/api/entries/distill", "entries"], ["/api/entries/picks/nominate", "picks"], ["/api/knowledge/run", "knowledge"]];
function groupJobs(answer) {
  const seen = [];
  return { seen, binding: { fetch: async (request) => { seen.push({ url: request.url, method: request.method, body: await request.json() }); return answer(); } } };
}

test("run-now buttons (#851, #1742): on by default unless ADMIN_JOBS_AT_EDGE=0, unbound says so, bound asks the group Worker", async () => {
  clearLoginLimits();
  clearPublicReads();
  const raw = database();
  const cookie = sessionCookie(raw, "ef".repeat(32));
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => { calls.push(String(url)); throw new Error("origin"); };
  try {
    const jobs = groupJobs(() => Response.json({ status: "ok", created: 2, published: 0, gaveUp: false, reason: "model text 群友 说的话", extra: "原文", nested: { n: 1 } }));
    for (const [pathname, job] of RUN_PATHS) {
      const off = await call(envOf(raw, { ADMIN_JOBS_AT_EDGE: "0", GROUP_JOBS: jobs.binding }), "POST", pathname, { cookie, body: {} });
      assert.equal(off.status, 503, pathname);
      assert.equal(off.body.code, "EDGE_JOBS_DISABLED");
      const unbound = await call(envOf(raw), "POST", pathname, { cookie, body: {} });
      assert.equal(unbound.status, 503, pathname);
      assert.equal(unbound.body.code, "EDGE_JOBS_UNBOUND");
      const on = envOf(raw, { GROUP_JOBS: jobs.binding });
      assert.equal((await call(on, "POST", pathname, { body: {} })).status, 401, "a Worker admin session is required");
      assert.equal((await call(on, "POST", pathname, { cookie, body: {}, origin: "https://elsewhere.example" })).status, 403);
      assert.equal((await call(on, "GET", pathname, { cookie })).status, 405);
      assert.equal(jobs.seen.length, 0, pathname);
      const ran = await call(on, "POST", pathname, { cookie, body: {} });
      assert.equal(ran.status, 200, pathname);
      // Only codes and counts reach the browser; a code that is not a code is dropped.
      assert.deepEqual(ran.body, { status: "ok", created: 2, published: 0, gaveUp: false });
      assert.deepEqual(jobs.seen.splice(0), [{ url: "https://group-jobs/content/run", method: "POST", body: { job } }]);
    }
    // Enabled everywhere by default; "0" disables it cleanly.
    for (const [over, ran] of [[{}, true], [{ ENVIRONMENT: "staging" }, true], [{ ENVIRONMENT: "production" }, true], [{ ENVIRONMENT: "staging", ADMIN_JOBS_AT_EDGE: "0" }, false], [{ ADMIN_JOBS_AT_EDGE: "0" }, false]]) {
      const res = await call(envOf(raw, { ...over, GROUP_JOBS: jobs.binding }), "POST", "/api/entries/distill", { cookie, body: {} });
      assert.equal(res.status, ran ? 200 : 503, JSON.stringify(over));
      if (!ran) assert.equal(res.body.code, "EDGE_JOBS_DISABLED");
      assert.equal(jobs.seen.splice(0).length, ran ? 1 : 0, JSON.stringify(over));
    }
    const stagingUnbound = await call(envOf(raw, { ENVIRONMENT: "staging" }), "POST", "/api/knowledge/run", { cookie, body: {} });
    assert.equal(stagingUnbound.body.code, "EDGE_JOBS_UNBOUND");
    const on = (answer) => envOf(raw, { GROUP_JOBS: groupJobs(answer).binding });
    for (const answer of [() => new Response("boom", { status: 500 }), () => new Response("not json"), () => Response.json(["ok"]), () => { throw new Error("binding"); }]) {
      const failed = await call(on(answer), "POST", "/api/entries/distill", { cookie, body: {} });
      assert.equal(failed.status, 502);
      assert.equal(failed.body.code, "EDGE_JOBS_FAILED");
    }
    const locked = await call(on(() => Response.json({ status: "locked", added: 0 })), "POST", "/api/knowledge/run", { cookie, body: {} });
    assert.deepEqual([locked.status, locked.body], [200, { status: "locked", added: 0 }]);
    // Like the origin, the knowledge run takes a JSON body.
    const bad = await worker.fetch(new Request(`https://${HOST}/api/knowledge/run`, { method: "POST", headers: { "cf-connecting-ip": IP_A, cookie, origin: `https://${HOST}` }, body: "x" }), on(() => Response.json({ status: "ok" })));
    assert.equal(bad.status, 400);
    assert.deepEqual(calls, []);
  } finally { globalThis.fetch = original; clearLoginLimits(); }
});

test("change-password writes the hash to D1, ends other sessions, and never calls the origin (#735)", async () => {
  clearLoginLimits();
  clearPublicReads();
  const raw = database();
  const env = envOf(raw);
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => { calls.push(String(url)); throw new Error("origin"); };
  const NEXT = "another long password 2";
  try {
    const mine = sessionCookie(raw, "ab".repeat(32));
    const other = sessionCookie(raw, "cd".repeat(32));
    assert.equal((await call(env, "POST", "/api/change-password", { body: { currentPassword: PASSWORD, newPassword: NEXT } })).status, 401);
    const wrong = await call(env, "POST", "/api/change-password", { cookie: mine, body: { currentPassword: "not the password", newPassword: NEXT } });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.error, "当前密码错误");
    const short = await call(env, "POST", "/api/change-password", { cookie: mine, body: { currentPassword: PASSWORD, newPassword: "short" } });
    assert.equal(short.status, 400);
    assert.equal(raw.prepare("SELECT count(*) AS n FROM kv_state WHERE namespace = 'admin_password' AND key = 'default'").get().n, 0);

    const changed = await call(env, "POST", "/api/change-password", { cookie: mine, body: { currentPassword: PASSWORD, newPassword: NEXT } });
    assert.equal(changed.status, 200);
    const fresh = tokenOf(changed.cookie);
    assert.ok(fresh);
    const stored = JSON.parse(raw.prepare("SELECT value FROM kv_state WHERE namespace = 'admin_password' AND key = 'default'").get().value).hash;
    assert.match(stored, /^scrypt:[0-9a-f]{32}:[0-9a-f]{128}$/);
    assert.equal(stored.includes(NEXT), false);
    assert.equal((await call(env, "GET", "/api/me", { cookie: mine })).status, 401);
    assert.equal((await call(env, "GET", "/api/me", { cookie: other })).status, 401);
    assert.equal((await call(env, "GET", "/api/me", { cookie: `qb_dash=${fresh}` })).status, 200);

    assert.equal((await call(env, "POST", "/api/login", { ip: IP_B, body: { password: PASSWORD } })).status, 401);
    assert.equal((await call(env, "POST", "/api/login", { ip: IP_B, body: { password: NEXT } })).status, 200);
    raw.prepare("DELETE FROM kv_state WHERE namespace = 'admin_password' AND key = 'default'").run();
    assert.equal((await call(env, "POST", "/api/login", { ip: IP_B, body: { password: PASSWORD } })).status, 200, "deleting the row goes back to the secret");
    assert.deepEqual(calls, []);
  } finally { globalThis.fetch = original; clearLoginLimits(); }
});

test("login works from the D1 row alone, so staging needs no origin and no secret once a hash is there (#759)", async () => {
  clearLoginLimits();
  clearPublicReads();
  const raw = database();
  const env = envOf(raw, { DASHBOARD_PASSWORD_HASH: undefined });
  const none = await call(env, "POST", "/api/login", { body: { password: PASSWORD } });
  assert.equal(none.status, 503);
  assert.equal(none.body.code, "EDGE_SECRET");
  const at = "2026-10-15T00:00:00.000Z";
  raw.prepare("INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('admin_password', 'default', ?, ?)").run(JSON.stringify({ hash: hashPassword(PASSWORD), updated_at: at }), at);
  const ok = await call(env, "POST", "/api/login", { body: { password: PASSWORD } });
  assert.equal(ok.status, 200);
  // /api/topics is its own group (admin-topics, #735), off in this env.
  for (const path of ["/api/me", "/api/meta", "/api/entries", "/api/automation"]) {
    assert.equal((await call(env, "GET", path, { cookie: `qb_dash=${tokenOf(ok.cookie)}` })).status, 200, path);
  }
  clearLoginLimits();
});

test("without the 0088 table login still uses the secret and change-password changes nothing", async () => {
  clearLoginLimits();
  clearPublicReads();
  const raw = database();
  raw.exec("DROP TABLE kv_state");
  const env = envOf(raw);
  const mine = sessionCookie(raw, "ef".repeat(32));
  assert.equal((await call(env, "POST", "/api/login", { body: { password: PASSWORD } })).status, 200);
  const changed = await call(env, "POST", "/api/change-password", { cookie: mine, body: { currentPassword: PASSWORD, newPassword: "another long password 3" } });
  assert.equal(changed.status, 503);
  assert.equal(changed.body.code, "EDGE_PASSWORD_TABLE");
  assert.equal((await call(env, "GET", "/api/me", { cookie: mine })).status, 200, "the batch failed as a whole");
  clearLoginLimits();
});

test("migrated groups always answer in the Worker regardless of EDGE_ROUTES/ROUTE_*; host checks still apply (#1742)", async () => {
  clearPublicReads();
  const raw = database();
  seed(raw);
  const seen = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => { seen.push(String(url)); throw new Error("origin"); };
  try {
    for (const over of [{}, { EDGE_ROUTES: undefined }, { ROUTE_PUBLIC_ENTRIES: "origin" }]) {
      const entries = await call(envOf(raw, over), "GET", "/api/public/entries");
      assert.equal(entries.status, 200, JSON.stringify(over));
      assert.deepEqual(entries.body.items.map((item) => item.id), ["cache-when"]);
    }
    assert.equal((await call(envOf(raw), "GET", "/api/public/entries", { host: "other.example" })).status, 404);
    assert.equal((await call(envOf(raw, { ALLOWED_HOSTS: "" }), "GET", "/api/public/entries")).status, 503);
    assert.equal((await call(envOf(raw), "GET", "/api/public/messages")).status, 200);
    const login = await call(envOf(raw), "POST", "/api/login", { body: { password: PASSWORD } });
    assert.equal(login.status, 200);
    assert.equal((await call(envOf(raw), "GET", "/api/me", { cookie: login.cookie.split(";")[0] })).body.authed, true);
    assert.equal((await call(envOf(raw), "GET", "/api/unknown")).status, 404);
    assert.deepEqual(seen, []);
  } finally { globalThis.fetch = original; }
});

test("login eviction drops the least recent address and does not clear the table", () => {
  clearLoginLimits();
  const table = new Map();
  table.set("keep", { failures: 6, blockedUntil: 1, lastFailure: 10_000_000 });
  for (let i = 0; i < LOGIN_IP_CAP; i++) table.set(`ip${i}`, { failures: 1, blockedUntil: 0, lastFailure: i });
  evictLoginBuckets(table, LOGIN_IP_CAP);
  assert.equal(table.size, LOGIN_IP_CAP);
  assert.equal(table.has("keep"), true);
  assert.equal(table.has("ip0"), false);
  recordLoginFailure("keep", 10_000_000);
  recordLoginFailure("keep", 10_000_000);
  recordLoginFailure("keep", 10_000_000);
  recordLoginFailure("keep", 10_000_000);
  recordLoginFailure("keep", 10_000_000);
  recordLoginFailure("keep", 10_000_000);
  assert.ok(loginRetryAfterSec("keep", 10_000_000) > 0);
  clearLoginLimits();
});

// #335 performance: synthetic rows at the staging size (test/projection-fixture.ts), no real data.
const bench = await import("./edge-routes-bench.ts");
const { cached, peekSettled, clearProjectionCache, NO_REVISION_TTL_MS, MAX_AGE_MS, LOAD_TIMEOUT_MS } = await import("../gateway/worker/projection-cache.js");
const { nicknames } = await import("../gateway/worker/public-projection-route.js");

test("at the staging size every dashboard route stays within its D1 and time budget", async () => {
  const { raw, seeded } = bench.benchDatabase();
  const failures = [];
  for (const [name, pathname] of bench.endpoints(seeded)) {
    const m = await bench.measure(raw, name, pathname, 3);
    // Public Q&A, knowledge and message lookups by id. Entry lists and topics still read the cached set.
    // `entry by id` is by key while that set is cold, and reuses it once a list has filled it (#1759).
    // Admin lists (#1082) read one indexed page, so a full candidate table no longer fits the row cap.
    const single = /^\/api\/public\/(conversations|knowledge|messages)\?ids?=/.test(pathname);
    const entries = /^(entries|entry|topics)/.test(name);
    const adminList = /^admin (public-review|conversations|messages|knowledge)/.test(name);
    // A cold isolate reads the projection once, in one round of parallel statements. A single item is read by key.
    // #815: routes that present speakers also read the live attribution and hidden-level rows (one indexed statement)
    // and, once a minute, the copied levels; an entry by id reads its sources by key for its contributors.
    const coldStatements = entries ? 30 : single ? 10 : adminList ? 8 : 12;
    const coldRows = single ? 300 : adminList ? 80 : 7000;
    if (m.status >= 500) failures.push(`${name}: status ${m.status}`);
    if (m.cold.queries > coldStatements) failures.push(`${name}: ${m.cold.queries} statements cold`);
    if (m.cold.rowsReturned > coldRows) failures.push(`${name}: ${m.cold.rowsReturned} rows cold`);
    if (m.cold.ms > 3000) failures.push(`${name}: ${m.cold.ms.toFixed(0)} ms cold`);
    // Warm: the revision row, the live contributor settings (#815) and what the route reads by key. The admin topic catalog counts every assignment.
    // Admin lists count and then read the page, so they use more than one statement and still return one page.
    if (m.warm.queries > (adminList ? 8 : 4)) failures.push(`${name}: ${m.warm.queries} statements warm`);
    if (m.warm.rowsReturned > (name === "admin topics" ? 1200 : adminList ? 80 : 200)) failures.push(`${name}: ${m.warm.rowsReturned} rows warm`);
    if (m.warm.ms > 250) failures.push(`${name}: ${m.warm.ms.toFixed(0)} ms warm`);
  }
  assert.deepEqual(failures, []);
});

test("a single item read by key is the same as the one from the cached projection", async () => {
  const { raw, seeded } = bench.benchDatabase();
  // A turn whose answer is not public hides both messages. A question without a code gets one assigned.
  const hidden = seeded.questionIds[3];
  raw.prepare("UPDATE public_messages SET text = ? WHERE id = (SELECT answer_id FROM public_turns WHERE question_id = ?)").run("密码是 hunter2abc", hidden);
  const uncoded = seeded.questionIds[9];
  raw.prepare("UPDATE dashboard_messages SET qa_code = NULL WHERE id = ?").run(uncoded);
  const paths = [
    ...seeded.questionIds.filter((_, i) => i % 9 === 0 || i === 3).flatMap((id) => [`/api/public/conversations?id=${id}`, `/api/public/conversations?id=${seeded.codes.get(id)}`]),
    `/api/public/conversations?id=${uncoded}`,
    ...seeded.standaloneIds.map((id) => `/api/public/conversations?id=${id}`),
    "/api/public/conversations?id=ffffffff", `/api/public/conversations?id=${"f".repeat(24)}`, `/api/public/conversations?id=${hidden.toUpperCase()}`,
    ...seeded.knowledgeIds.filter((_, i) => i % 50 === 0).map((id) => `/api/public/knowledge?id=${id}`),
    `/api/public/messages?ids=${seeded.questionIds.slice(0, 6).join(",")},${seeded.standaloneIds[0]}`,
    `/api/public/messages?ids=${seeded.questionIds[2]}&q=${encodeURIComponent("缓存")}`,
  ];
  const warmEnv = envOf(raw, { DB: fakeD1(raw) });
  for (const pathname of paths) {
    clearPublicReads();
    // A fresh binding is a fresh cache: this request is answered by key.
    const cold = await call({ ...warmEnv, DB: fakeD1(raw) }, "GET", pathname);
    await call(warmEnv, "GET", "/api/public/conversations?page=1&pageSize=1");
    const warm = await call(warmEnv, "GET", pathname);
    assert.equal(cold.status, warm.status, pathname);
    assert.equal(cold.text, warm.text, pathname);
  }
  const shown = await call(envOf(raw), "GET", `/api/public/conversations?id=${uncoded}`);
  assert.match(shown.body.items[0].code, /^[0-9a-f]{8,23}$/);
});

function bumpDomain(raw, domain) {
  raw.prepare("INSERT INTO projection_revisions(domain, n, updated_at) VALUES (?, 1, '2026-09-21T01:00:00.000Z') ON CONFLICT(domain) DO UPDATE SET n = n + 1, updated_at = excluded.updated_at").run(domain);
}

test("a write to the projection bumps the domain revision, so the next request sees it", async () => {
  clearPublicReads();
  const raw = database();
  seed(raw);
  const env = envOf(raw);
  const before = await call(env, "GET", "/api/public/messages");
  assert.equal(before.body.total, 1);
  const revision = (domain) => raw.prepare("SELECT n FROM projection_revisions WHERE domain = ?").get(domain).n;
  const msgN = revision("messages");
  const entN = revision("entries");
  raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(S(10), "2026-09-21T01:00:00.000Z", "user", "群友2", "新的一条");
  bumpDomain(raw, "messages");
  assert.ok(revision("messages") > msgN);
  assert.equal(revision("entries"), entN);
  const after = await call(env, "GET", "/api/public/messages");
  assert.equal(after.body.total, 2);
  raw.prepare("INSERT INTO dashboard_pseudonyms(hash, seq, nick) VALUES (?, ?, ?)").run("2".repeat(16), 2, "合成昵称");
  raw.prepare("UPDATE public_messages SET text = ? WHERE id = ?").run("合成昵称说缓存", S(10));
  bumpDomain(raw, "messages");
  const renamed = await call(env, "GET", "/api/public/messages");
  assert.equal(renamed.body.items[0].text.includes("合成昵称"), false);
  const entries = await call(env, "GET", "/api/public/entries");
  raw.prepare("UPDATE entries SET title = ? WHERE id = ?").run("改过的标题", "cache-when");
  bumpDomain(raw, "entries");
  const retitled = await call(env, "GET", "/api/public/entries");
  assert.notEqual(entries.body.items[0].title, retitled.body.items[0].title);
});

test("without a revision row a cached value lives for the short TTL only", async () => {
  clearProjectionCache();
  const scope = {};
  let builds = 0;
  const build = async () => ++builds;
  assert.equal(await cached(scope, "x", undefined, build, 0), 1);
  assert.equal(await cached(scope, "x", undefined, build, NO_REVISION_TTL_MS - 1), 1);
  assert.equal(await cached(scope, "x", undefined, build, NO_REVISION_TTL_MS), 2);
  assert.equal(await cached(scope, "x", "7", build, NO_REVISION_TTL_MS), 3);
  assert.equal(await cached(scope, "x", "7", build, NO_REVISION_TTL_MS + MAX_AGE_MS - 1), 3);
  assert.equal(await cached(scope, "x", "8", build, NO_REVISION_TTL_MS + 1), 4);
  assert.equal(await cached({}, "x", "8", build, NO_REVISION_TTL_MS + 1), 5, "another database never shares a slot");
  await assert.rejects(cached(scope, "y", "1", async () => { throw new Error("boom"); }, 0));
  assert.equal(await cached(scope, "y", "1", build, 0), 6, "a failed build is not kept");
});

async function flush() { for (let i = 0; i < 10; i++) await Promise.resolve(); }

test("a load that never settles does not hang later callers (#1319)", async () => {
  clearProjectionCache();
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const scope = {};
    let builds = 0;
    // The first request was canceled: its D1 read never resolves. Later builds are fine.
    const build = () => (++builds === 1 ? new Promise(() => {}) : Promise.resolve("second"));
    cached(scope, "p", "1", build, 0);
    const second = cached(scope, "p", "1", build, 1);
    let done = false;
    second.then(() => { done = true; });
    await flush();
    assert.equal(done, false, "waits while the load is within its timeout");
    mock.timers.tick(LOAD_TIMEOUT_MS);
    assert.equal(await second, "second", "the stuck slot is rebuilt");
    assert.equal(builds, 2, "one rebuild serves every waiter");
    assert.equal(await cached(scope, "p", "1", async () => "unused", 2), "second", "the rebuilt value is cached");
  } finally {
    mock.timers.reset();
  }
});

test("two slots hanging at once both recover, each on its own (#1319)", async () => {
  clearProjectionCache();
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const scope = {};
    const builds = { a: 0, b: 0 };
    const make = (name: "a" | "b") => () => (++builds[name] === 1 ? new Promise(() => {}) : Promise.resolve(`${name}2`));
    const waiting = [cached(scope, "a", "1", make("a"), 0), cached(scope, "b", "1", make("b"), 0), cached(scope, "a", "1", make("a"), 0), cached(scope, "b", "1", make("b"), 0)];
    await flush();
    mock.timers.tick(LOAD_TIMEOUT_MS);
    assert.deepEqual(await Promise.all(waiting), ["a2", "b2", "a2", "b2"]);
    assert.deepEqual(builds, { a: 2, b: 2 }, "one rebuild per slot, not one per waiter");
  } finally {
    mock.timers.reset();
  }
});

test("a build slower than the timeout still answers its waiters, never an error (#1319)", async () => {
  clearProjectionCache();
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const scope = {};
    const finish: Array<(v: string) => void> = [];
    const build = () => new Promise<string>((resolve) => { finish.push(resolve); });
    const early = cached(scope, "slow", "1", build, 0);
    const late = cached(scope, "slow", "1", build, 1);
    await flush();
    mock.timers.tick(LOAD_TIMEOUT_MS);
    await flush();
    assert.equal(finish.length, 2, "the timeout starts one parallel build");
    finish[0]("slow ok");
    assert.deepEqual(await Promise.all([early, late]), ["slow ok", "slow ok"], "waiters already waiting get the value");
    assert.equal(await cached(scope, "slow", "1", async () => "unused", 2), "slow ok");
  } finally {
    mock.timers.reset();
  }
});

test("a failing build rejects only when both the old and the rebuilt load fail (#1319)", async () => {
  clearProjectionCache();
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const scope = {};
    let first: (e: Error) => void = () => {};
    let n = 0;
    const build = () => (++n === 1 ? new Promise((_, reject) => { first = reject; }) : Promise.reject(new Error("second failed")));
    const result = cached(scope, "f", "1", build, 0);
    const failed = assert.rejects(result, /late|second failed/);
    await flush();
    mock.timers.tick(LOAD_TIMEOUT_MS);
    await flush();
    first(new Error("late"));
    await failed;
    assert.equal(await cached(scope, "f", "1", async () => "ok", 0), "ok", "a failed slot is not kept");
  } finally {
    mock.timers.reset();
  }
});

test("peekSettled skips a pending slot and returns a finished one (#1319)", async () => {
  clearProjectionCache();
  // The hung load's wait timer re-arms every LOAD_TIMEOUT_MS; a real one would keep the process alive forever.
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const scope = {};
    cached(scope, "p", "1", () => new Promise(() => {}));
    assert.equal(peekSettled(scope, "p", "1"), undefined, "a pending load is not handed out");
    await cached(scope, "q", "1", async () => "done");
    assert.equal(await peekSettled(scope, "q", "1"), "done");
    assert.equal(peekSettled(scope, "q", "2"), undefined, "another revision is not served");
  } finally {
    mock.timers.reset();
  }
});

test("a build that peeks at a hung slot does not wait for it (#1319)", async () => {
  clearProjectionCache();
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const reads: string[] = [];
    const sql = { prepare: (q: string) => ({ all: async () => { reads.push(q); return []; } }) };
    // The projection-meta load belongs to a canceled request and never settles.
    cached(sql, "projection-meta", "1", () => new Promise(() => {}));
    const outer = nicknames(sql, "1");
    let done = false;
    outer.then(() => { done = true; });
    await flush();
    assert.equal(done, true, "finished without the timeout firing: no nested wait on the hung slot");
    assert.ok(reads.some((q) => q.includes("kv_state")), "meta was read from D1 instead");
  } finally {
    mock.timers.reset();
  }
});

const { sqlOf } = await import("../gateway/worker/d1-batch.js");
const { projectionRevision } = await import("../gateway/worker/projection-cache.js");

/**
 * A response that comes back without any (mocked) timer firing, or "pending".
 * The handler needs a variable number of ticks (~20ms), so poll on the wall clock via setImmediate,
 * which mock.timers leaves alone, for up to ~500ms. A real wait on a hung slot never settles here.
 */
async function settlesWithoutTimers(promise: Promise<unknown>, budgetMs = 500) {
  let done = false;
  promise.then(() => { done = true; }, () => { done = true; });
  const deadline = Date.now() + budgetMs;
  while (!done && Date.now() < deadline) await new Promise((resolve) => setImmediate(resolve));
  return done;
}

test("handlers read by key when the projection slot hangs, instead of waiting on it (#1324)", async () => {
  clearPublicReads();
  clearProjectionCache();
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const raw = database();
    const q = S(4000), a = S(4001);
    raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(q, "2026-09-22T00:00:00.000Z", "user", "群友1", "缓存失效怎么设计");
    raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(a, "2026-09-22T00:01:00.000Z", "bot", "bot", "先按读写比例选策略");
    raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)").run(q, a, "recorded", "[]");
    raw.prepare("INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id, qa_code) VALUES (?,?,?,?,?,1,?)").run(q, "2026-09-22T00:00:00.000Z", "user", "群友1", "缓存失效怎么设计", q.slice(-8));
    raw.prepare("INSERT INTO public_knowledge(id, created_at, kind, topic, summary, confidence, source_ids) VALUES (?,?,?,?,?,?,?)")
      .run("k-hang", "2026-09-22T00:02:00.000Z", "qa", "缓存失效策略", "读多写少时用过期时间", "high", JSON.stringify([q]));
    const env = envOf(raw, { TUNNEL_OFFLINE: "1" });
    const sql = sqlOf(env);
    const revision = await projectionRevision(sql);
    // A canceled request left the whole-projection load pending forever.
    cached(sql, "public-projection", revision, () => new Promise(() => {}));
    const knowledge = call(env, "GET", "/api/public/knowledge?id=k-hang");
    assert.equal(await settlesWithoutTimers(knowledge), true, "knowledge ?id= does not wait on the hung projection");
    const res = await knowledge;
    assert.equal(res.status, 200);
    assert.equal(res.body.items[0].id, "k-hang");
    const messages = call(env, "GET", `/api/public/messages?ids=${q}`);
    assert.equal(await settlesWithoutTimers(messages), true, "messages ?ids= does not wait either");
    assert.equal((await messages).status, 200);
    const conversation = call(env, "GET", `/api/public/conversations?id=${q}`);
    assert.equal(await settlesWithoutTimers(conversation), true, "conversations ?id= does not wait either");
    assert.equal((await conversation).status, 200);
  } finally {
    mock.timers.reset();
  }
});

test("a projection build reads nicknames itself when their slot hangs (#1324)", async () => {
  clearPublicReads();
  clearProjectionCache();
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const raw = database();
    const env = envOf(raw, { TUNNEL_OFFLINE: "1" });
    const sql = sqlOf(env);
    const revision = await projectionRevision(sql);
    cached(sql, "nicknames", revision, () => new Promise(() => {}));
    // /api/public/meta builds the projection bundle, which asks nicknamesIn for the maps.
    const meta = call(env, "GET", "/api/public/meta");
    assert.equal(await settlesWithoutTimers(meta), true, "the bundle build did not nest a wait on the hung nicknames slot");
    assert.equal((await meta).status, 200);
  } finally {
    mock.timers.reset();
  }
});

test("/api/stats at the edge reads the per-day summary rows and matches readDailyStats (#704)", async () => {
  clearPublicReads();
  const raw = database();
  const { nodeSql } = await import("../src/db/sql.js");
  const { rollupMessages } = await import("../src/sessions/daily-stats-core.js");
  const { upsertDailyRows } = await import("../src/sessions/daily-stats-row.js");
  const { readDailyStats } = await import("../src/sessions/daily-stats-read.js");
  const text = "缓存命中率怎么算比较合理";
  const messages = ["群友1", "群友2", "群友3", "bot"].map((speaker, i) => ({ id: S(20 + i), t: `2026-09-2${i}T01:00:00.000Z`, role: speaker === "bot" ? "bot" : "user", speaker, text: `${text}${i}` }));
  await upsertDailyRows(nodeSql(raw), rollupMessages(messages, Date.parse("2026-09-30T00:00:00Z")));
  const token = "ef".repeat(32);
  raw.prepare("INSERT INTO admin_sessions(token_hash, expires_at) VALUES (?, ?)").run(createHash("sha256").update(token).digest("hex"), "2099-01-01T00:00:00.000Z");
  const cookie = `qb_dash=${token}`;
  const env = envOf(raw);
  const res = await call(env, "GET", "/api/stats?from=2026-09-20&to=2026-09-30", { cookie });
  assert.equal(res.status, 200);
  const origin = await readDailyStats(nodeSql(raw), { from: "2026-09-20", to: "2026-09-30" }, Date.now());
  assert.deepEqual({ ...res.body, generatedAt: undefined }, { ...origin, generatedAt: undefined });
  assert.deepEqual([res.body.totalUser, res.body.totalBot, res.body.activeSpeakers, res.body.hotTopics[0]?.count], [3, 1, 3, 3]);
  assert.equal((await call(env, "GET", "/api/stats?page=2", { cookie })).status, 400);
  raw.exec("DROP TABLE session_daily_stats_by_group");
  const down = await call(env, "GET", "/api/stats", { cookie });
  assert.equal(down.status, 503);
  assert.deepEqual(down.body, { error: "统计暂不可用", code: "STATS_FAILED" });
});

test("/api/meta reads review, publish and ingest times instead of a hardcoded disabled line (#1083)", async () => {
  clearPublicReads();
  const raw = database();
  const token = "ab".repeat(32);
  raw.prepare("INSERT INTO admin_sessions(token_hash, expires_at) VALUES (?, ?)").run(createHash("sha256").update(token).digest("hex"), "2099-01-01T00:00:00.000Z");
  const cookie = `qb_dash=${token}`;
  const early = "2026-09-20T15:30:00.000Z"; // 2026-09-21 in Australia/Melbourne, still 2026-09-20 in Asia/Shanghai
  const published = "2026-09-21T04:00:00.000Z";
  const ingested = "2026-09-21T05:00:00.000Z";
  const reviewed = "2026-09-21T03:04:05.000Z";
  raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(S(30), early, "user", "群友1", "合成的较早一条");
  raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(S(31), published, "bot", "bot", "合成的较新一条");
  raw.prepare("INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id) VALUES (?,?,?,?,?,?)").run(S(32), ingested, "user", "群友1", "合成收录", 1);
  raw.prepare("INSERT INTO review_audit(at, action, unit_id, detail) VALUES (?,?,?,?)").run("2026-09-01T00:00:00.000Z", "approve", `message:${S(30)}`, "");
  raw.prepare("INSERT INTO review_audit(at, action, unit_id, detail) VALUES (?,?,?,?)").run(reviewed, "approve", `message:${S(31)}`, "");
  raw.prepare("INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('dashboard_review', 'review_state', ?, '2026-09-21T03:05:00.000Z')").run(JSON.stringify({ status: "error", lastSuccessAt: "2020-01-01T00:00:00.000Z" }));
  const res = await call(envOf(raw), "GET", "/api/meta", { cookie });
  assert.equal(res.status, 200);
  const auto = res.body.automation;
  assert.equal(auto.enabled, true);
  assert.equal(auto.state, "error");
  assert.equal(auto.lastUpdate, reviewed, "最近审核 is the latest review_audit row, not review_state.lastSuccessAt");
  assert.equal(auto.lastPublishedAt, published);
  assert.equal(auto.lastIngestedAt, ingested);
  assert.equal(auto.timezone, "Australia/Melbourne");
  assert.equal(res.body.historyStartDate, "2026-09-21");

  const bare = database();
  bare.prepare("INSERT INTO admin_sessions(token_hash, expires_at) VALUES (?, ?)").run(createHash("sha256").update(token).digest("hex"), "2099-01-01T00:00:00.000Z");
  const unknown = await call(envOf(bare), "GET", "/api/meta", { cookie });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.body.automation.state, "unknown");
  assert.equal(unknown.body.automation.enabled, false);
  assert.equal(unknown.body.automation.lastUpdate, null);
  assert.equal(unknown.body.automation.lastPublishedAt, null);
  assert.equal(unknown.body.automation.lastIngestedAt, null);
  assert.notEqual(unknown.body.automation.state, "disabled");
  bare.exec("DROP TABLE review_audit");
  bare.exec("DROP TABLE kv_state");
  bare.exec("DROP TABLE dashboard_messages");
  const unread = await call(envOf(bare), "GET", "/api/meta", { cookie });
  assert.equal(unread.status, 200);
  assert.equal(unread.body.automation.state, "unknown");
  assert.equal(unread.body.automation.lastUpdate, null);
  assert.equal(unread.body.automation.lastIngestedAt, null);
});

test("/api/stats distinguishes an empty range from a summary that was never written (#1083)", async () => {
  clearPublicReads();
  const raw = database();
  const token = "cd".repeat(32);
  raw.prepare("INSERT INTO admin_sessions(token_hash, expires_at) VALUES (?, ?)").run(createHash("sha256").update(token).digest("hex"), "2099-01-01T00:00:00.000Z");
  const cookie = `qb_dash=${token}`;
  const env = envOf(raw);
  const none = await call(env, "GET", "/api/stats?from=2026-09-01&to=2026-09-30", { cookie });
  assert.equal(none.status, 200);
  assert.deepEqual(none.body.dailyTrend, []);
  assert.equal(none.body.rollup, "unproduced");
  assert.equal(none.body.latestDay, null);

  const { nodeSql } = await import("../src/db/sql.js");
  const { upsertDailyRows } = await import("../src/sessions/daily-stats-row.js");
  const oldDay = { day: "2026-08-01", group: "", userCount: 2, botCount: 1, minT: "2026-08-01T01:00:00.000Z", maxT: "2026-08-01T02:00:00.000Z", speakers: ["群友1"], topics: [], sourceSig: "ab".repeat(32), rolledAt: "2026-08-02T00:00:00.000Z" };
  await upsertDailyRows(nodeSql(raw), [oldDay]);
  const behind = await call(env, "GET", "/api/stats?from=2026-09-01&to=2026-09-30", { cookie });
  assert.equal(behind.body.rollup, "unproduced");
  assert.equal(behind.body.latestDay, "2026-08-01");
  assert.deepEqual(behind.body.dailyTrend, []);

  const quiet = { ...oldDay, day: "2026-09-15", userCount: 0, botCount: 0, sourceSig: "cd".repeat(32) };
  await upsertDailyRows(nodeSql(raw), [quiet]);
  const empty = await call(env, "GET", "/api/stats?from=2026-09-01&to=2026-09-30", { cookie });
  assert.equal(empty.body.rollup, "empty");
  assert.equal(empty.body.latestDay, "2026-09-15");
  assert.deepEqual(empty.body.dailyTrend, []);
});

test("the topic feed is gone: 404 here, without reading the projection (#906)", async () => {
  clearPublicReads();
  const raw = database();
  const env = envOf(raw, { EDGE_ROUTES: "public-projection", TUNNEL_OFFLINE: "1" });
  for (const query of ["topic=agent-engineering", "topic=agent-engineering&filter=qa&page=2"]) {
    const res = await call(env, "GET", `/api/public/topic-feed?${query}`);
    assert.equal(res.status, 404, query);
    assert.deepEqual(res.body, { error: "not found" });
  }
});

test("legacy Q&A addresses 301 to the canonical path from D1 when the projection is on the Worker (#335)", async () => {
  clearPublicReads();
  const raw = database();
  const turn = (q, a, question, answer, code) => {
    raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(q, "2026-09-20T01:00:00.000Z", "user", "群友1", question);
    raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(a, "2026-09-20T01:01:00.000Z", "bot", "bot", answer);
    raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)").run(q, a, "recorded", "[]");
    raw.prepare("INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id, qa_code) VALUES (?,?,?,?,?,1,?)").run(q, "2026-09-20T01:00:00.000Z", "user", "群友1", question, code ?? null);
  };
  const Q = "0123456789abcdef01234567";
  turn(Q, S(101), "缓存怎么失效", "按版本号失效", Q.slice(0, 8));
  const hidden = S(200);
  turn(hidden, S(201), "这条的回答不公开", "密码是 hunter2abc", "aaaaaaaa");
  const uncoded = "fedcba9876543210fedcba98";
  turn(uncoded, S(301), "还没有短编号", "第一次打开时分配", undefined);
  raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(S(400), "2026-09-20T02:00:00.000Z", "user", "群友2", "群友自己的讨论");
  const canonical = `/qa/${Q.slice(0, 8)}-${encodeURIComponent("缓存怎么失效")}`;
  const ASSETS = { fetch: async () => new Response("<!doctype html>", { status: 200 }) };
  const staging = envOf(raw, { TUNNEL_OFFLINE: "1", ASSETS });
  const page = async (env, pathname, method = "GET") => worker.fetch(new Request(`https://${HOST}${pathname}`, { method }), env);
  const seen = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => { seen.push(String(url)); throw new Error("origin"); };
  try {
    for (const pathname of [`/qa/${Q}`, `/qa/${Q}-wrong`, `/qa/${Q.toUpperCase()}`, `/?view=qa&id=${Q}`, `/index.html?view=qa&id=${Q}`, `/discussions?id=${Q}`]) {
      const res = await page(staging, pathname);
      assert.equal(res.status, 301, pathname);
      assert.equal(res.headers.get("location"), canonical, pathname);
    }
    const head = await page(staging, `/qa/${Q}`, "HEAD");
    assert.equal(head.status, 301);
    assert.equal(head.headers.get("location"), canonical);
    // A question without a code gets one, the same way the conversation list assigns it.
    const fresh = await page(staging, `/qa/${uncoded}`);
    assert.equal(fresh.status, 301);
    assert.match(fresh.headers.get("location"), new RegExp(`^/qa/${uncoded.slice(0, 8)}-`));
    // A standalone message has no /qa/ canonical path. /qa/<full id> opens the discussion page (#1676).
    // /discussions?id=<full> is already that page. Hidden turns and unknown ids stay 404 (#791).
    const discussion = `/discussions?id=${S(400)}`;
    const standalonePage = await page(staging, `/qa/${S(400)}`);
    assert.equal(standalonePage.status, 301);
    assert.equal(standalonePage.headers.get("location"), discussion);
    for (const pathname of [discussion, `/discussions?id=${Q}&q=x`]) {
      const res = await page(staging, pathname);
      assert.equal(res.status, 200, pathname);
      assert.equal(res.headers.get("location"), null, pathname);
    }
    for (const pathname of [`/qa/${hidden}`, `/qa/${S(201)}`, `/qa/${"f".repeat(24)}`]) {
      const res = await page(staging, pathname);
      assert.equal(res.status, 404, pathname);
      assert.equal(res.headers.get("location"), null, pathname);
      assert.equal(await res.text(), "<!doctype html>", pathname);
    }
    // The canonical address is a 200 page; its HTML is checked in the #860 test below.
    assert.equal((await page(staging, canonical)).status, 200);
    raw.prepare("INSERT OR REPLACE INTO kv_state(namespace, key, value, updated_at) VALUES ('projection', 'public_enabled', '0', '2026-09-21T00:00:00.000Z')").run();
    bumpDomain(raw, "meta");
    // Nothing redirects while the projection is closed; nothing is public either, so the shell is a 404 (#791).
    assert.equal((await page(staging, `/qa/${Q}`)).status, 404, "nothing redirects while the projection is closed");
    raw.prepare("DELETE FROM kv_state WHERE namespace = 'projection' AND key = 'public_enabled'").run();
    bumpDomain(raw, "meta");
    // No D1 binding: the shell, as before.
    assert.equal((await page({ ...staging, DB: undefined }, `/qa/${Q}`)).status, 200);
    assert.deepEqual(seen, [], "the origin is never asked");
  } finally { globalThis.fetch = original; }
});

test("a unique short prefix opens the standalone message or the entry, and a shared prefix stays 404 (#1676)", async () => {
  clearPublicReads();
  const raw = database();
  seed(raw);
  const alone = "c0ffee010123456789abcdef";
  const twinA = "c0ffee02aaaaaaaaaaaaaaaa";
  const twinB = "c0ffee02bbbbbbbbbbbbbbbb";
  for (const [id, text] of [[alone, "hy memory这个记忆框架怎么样"], [twinA, "另一条甲"], [twinB, "另一条乙"]]) {
    raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(id, "2026-09-21T03:00:00.000Z", "user", "群友2", text);
  }
  const entryId = "d8fe5421-1111-4222-8333-444444444444";
  const entryTwin = "d8fe5421-1111-4222-8333-555555555555";
  const uniqueEntry = "abcd1234-1111-4222-8333-444444444444";
  insertEntry(raw, entryRow(entryId, "记忆怎么做", "published", true, S(1)));
  insertEntry(raw, entryRow(entryTwin, "记忆的另一种做法", "published", true, S(1)));
  insertEntry(raw, entryRow(uniqueEntry, "唯一的条目", "published", true, S(1)));
  const ASSETS = { fetch: async () => new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } }) };
  const env = envOf(raw, { TUNNEL_OFFLINE: "1", ASSETS });
  const short = alone.slice(0, 8);
  const detail = await call(env, "GET", `/api/public/conversations?id=${short}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.items[0].kind, "standalone");
  assert.equal(detail.body.items[0].id, alone);
  assert.equal((await call(env, "GET", `/api/public/conversations?id=${alone}`)).status, 200);
  assert.equal((await call(env, "GET", "/api/public/conversations?id=c0ffee02")).status, 404, "two messages share the prefix");
  const page = await call(env, "GET", `/qa/${short}-memory`);
  assert.equal(page.status, 301);
  assert.equal(page.headers.get("location"), `/discussions?id=${alone}`);
  const byPrefix = await call(env, "GET", "/api/public/entries?id=abcd1234");
  assert.equal(byPrefix.status, 200);
  assert.equal(byPrefix.body.items[0].id, uniqueEntry);
  assert.equal((await call(env, "GET", "/api/public/entries?id=d8fe5421")).status, 404, "two entries share the prefix");
  const entryPage = await call(env, "GET", "/entries?id=abcd1234");
  assert.equal(entryPage.status, 301);
  assert.match(entryPage.headers.get("location") ?? "", new RegExp(`^/a/${uniqueEntry}-`));
});

test("one public entry does not build visibleSet, and a D1 failure stays 503 (#1759)", async () => {
  clearPublicReads();
  clearProjectionCache();
  const raw = database();
  const seeded = seed(raw);
  const related = entryRow("related-one", "相关的另一条", "published", true, S(1));
  const hiddenRelated = entryRow("hidden-related", "撤下的相关", "hidden", true, S(1));
  insertEntry(raw, related);
  insertEntry(raw, hiddenRelated);
  raw.prepare("INSERT INTO entry_related(entry_id, related_id) VALUES (?, ?)").run("cache-when", "related-one");
  raw.prepare("INSERT INTO entry_related(entry_id, related_id) VALUES (?, ?)").run("cache-when", "hidden-related");
  raw.prepare("UPDATE entries SET discussion = ? WHERE id = ?").run(JSON.stringify({
    sides: [{ label: "先缓存", reasons: ["输入稳定"] }], consensus: "看依赖变不变",
  }), "cache-when");
  raw.prepare("INSERT INTO entry_revisions(entry_id, at, summary) VALUES (?,?,?)").run("cache-when", "2026-09-21T00:00:00.000Z", "审核：撤下");
  const alone = "abcd1234-1111-4222-8333-444444444444";
  const draftTwin = "abcd1234-2222-4222-8333-555555555555";
  const twinA = "d8fe5421-1111-4222-8333-444444444444";
  const twinB = "d8fe5421-1111-4222-8333-555555555555";
  insertEntry(raw, entryRow(alone, "唯一的条目", "published", true, S(1)));
  insertEntry(raw, entryRow(draftTwin, "同前缀的草稿", "draft", true, S(1)));
  insertEntry(raw, entryRow(twinA, "前缀冲突甲", "published", true, S(1)));
  insertEntry(raw, entryRow(twinB, "前缀冲突乙", "published", true, S(1)));
  const plain = entryRow("not-featured", "没有精选", "published", false, S(1));
  insertEntry(raw, plain);
  insertEntry(raw, { ...entryRow("placed-by-source", "按来源归类", "published", true, S(1)), topicId: null, step: null });
  raw.prepare("INSERT INTO topic_labels(kind, content_id, topic_id, sub_id, tags, status, source, locked, updated_at) VALUES ('qa', ?, 'agent-engineering', NULL, '[]', 'applied', 'human', 1, '2026-09-20T00:00:00.000Z')").run(S(1));
  const db = fakeD1(raw);
  const statements = [];
  const counted = { prepare: (sql) => { statements.push(sql); return db.prepare(sql); }, batch: (...args) => db.batch(...args) };
  const env = envOf(raw, { DB: counted });
  const entrySql = (sqls) => sqls.filter((sql) => /FROM entries\b/.test(sql));
  const before = statements.length;
  const detail = await call(env, "GET", "/api/public/entries?id=cache-when");
  assert.equal(detail.status, 200, detail.text);
  const oneSql = entrySql(statements.slice(before));
  assert.equal(oneSql.some((sql) => /WHERE status = \?/.test(sql)), false, `single id built the published set: ${oneSql.join(" | ")}`);
  assert.ok(oneSql.some((sql) => /WHERE id IN \(/.test(sql)), oneSql.join(" | "));
  assert.equal(oneSql.some((sql) => /id >= \?/.test(sql)), false, "an exact id does not range-scan");
  const placed = await call(env, "GET", "/api/public/entries?id=placed-by-source");
  assert.equal(placed.status, 200, placed.text);
  assert.equal(placed.body.items[0].topic.id, "agent-engineering", "a cold id still files an answer by its source placement");
  const listBefore = statements.length;
  const list = await call(env, "GET", "/api/public/entries?pageSize=50");
  assert.equal(list.status, 200);
  assert.ok(entrySql(statements.slice(listBefore)).some((sql) => /WHERE status = \?/.test(sql)), "the list still builds visibleSet");
  const warmBefore = statements.length;
  const warm = await call(env, "GET", "/api/public/entries?id=cache-when");
  assert.equal(warm.status, 200);
  assert.equal(warm.text, detail.text, "a warm isolate returns the same entry");
  assert.deepEqual(entrySql(statements.slice(warmBefore)), [], "a warm isolate reuses the visible set instead of reading entries again");
  const fromList = list.body.items.find((item) => item.id === "cache-when");
  const { revisions, contributors, ...rest } = detail.body.items[0];
  assert.deepEqual(rest, fromList);
  assert.deepEqual(rest.relatedIds, ["related-one"]);
  assert.equal(rest.discussion.consensus, "看依赖变不变");
  assert.deepEqual(revisions.map((revision) => revision.summary), ["初稿"]);
  assert.equal(contributors === undefined || Array.isArray(contributors), true);
  for (const id of ["still-draft", "do-not-share", "hidden-source", "hidden-related", "not-featured", "no-such-entry", draftTwin]) {
    const missing = await call(env, "GET", `/api/public/entries?id=${id}`);
    assert.equal(missing.status, 404, id);
    assert.equal(missing.body.error, "内容暂不可用", id);
    assert.equal(missing.body.code, undefined, id);
  }
  assert.equal((await call(env, "GET", "/api/public/entries?id=cache-when&type=method")).status, 400);
  clearProjectionCache();
  const prefixBefore = statements.length;
  const byPrefix = await call(env, "GET", "/api/public/entries?id=ABCD1234");
  assert.equal(byPrefix.status, 200, byPrefix.text);
  assert.equal(byPrefix.body.items[0].id, alone);
  assert.deepEqual(byPrefix.body.items[0].relatedIds, []);
  const prefixSql = entrySql(statements.slice(prefixBefore));
  assert.equal(prefixSql.some((sql) => /WHERE status = \?/.test(sql)), false, `prefix built the published set: ${prefixSql.join(" | ")}`);
  assert.ok(prefixSql.some((sql) => /id >= \? AND id < \?/.test(sql)), prefixSql.join(" | "));
  assert.equal(prefixSql.some((sql) => /LIKE/i.test(sql)), false, prefixSql.join(" | "));
  const plansOf = (sql) => {
    const n = (sql.match(/\?/g) ?? []).length;
    return (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(n).fill("a")) as { detail: string }[]).map((row) => row.detail);
  };
  for (const sql of prefixSql.filter((sql) => /id >= \? AND id < \?/.test(sql))) {
    const plan = plansOf(sql);
    assert.equal(plan.some((step) => /^SCAN entries\b/.test(step) && !/USING INDEX/.test(step)), false, `${sql}\n${plan.join("\n")}`);
    assert.ok(plan.some((step) => /SEARCH entries USING /.test(step)), `${sql}\n${plan.join("\n")}`);
  }
  assert.equal((await call(env, "GET", "/api/public/entries?id=d8fe5421")).status, 404, "two published entries share the prefix");
  assert.equal((await call(env, "GET", "/api/public/entries?id=d8fe5421-1111")).status, 404, "a dashed prefix is still ambiguous");
  assert.equal((await call(env, "GET", `/api/public/entries?id=${alone}`)).body.items[0].id, alone);
  const shortExact = "abc12345";
  const longerThanExact = "abc12345-1111-4222-8333-444444444444";
  insertEntry(raw, entryRow(shortExact, "短 id 本身", "published", true, S(1)));
  insertEntry(raw, entryRow(longerThanExact, "更长的同前缀", "published", true, S(1)));
  assert.equal((await call(env, "GET", `/api/public/entries?id=${shortExact}`)).body.items[0].id, shortExact, "an exact id wins over a longer prefix");
  const hiddenExact = "abc99999";
  const visibleLonger = "abc99999-1111-4222-8333-444444444444";
  insertEntry(raw, entryRow(hiddenExact, "撤下的短 id", "hidden", true, S(1)));
  insertEntry(raw, entryRow(visibleLonger, "同前缀里还公开的", "published", true, S(1)));
  const fellThrough = await call(env, "GET", `/api/public/entries?id=${hiddenExact}`);
  assert.equal(fellThrough.status, 200, fellThrough.text);
  assert.equal(fellThrough.body.items[0].id, visibleLonger, "a withdrawn exact id does not hide the one longer visible entry");
  raw.prepare("INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('projection', 'entries_visitor_scope', 'all', '2026-09-20T00:00:00.000Z') ON CONFLICT(namespace, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at").run();
  const opened = await call(env, "GET", "/api/public/entries?id=not-featured");
  assert.equal(opened.status, 200, opened.text);
  assert.equal(opened.body.items[0].id, "not-featured");
  assert.equal(opened.body.items[0].featured, false);
  const assets = { fetch: async () => new Response("<!doctype html><html><head><title>x</title></head><body></body></html>", { status: 200, headers: { "content-type": "text/html" } }) };
  const pageEnv = { ...env, ASSETS: assets, TUNNEL_OFFLINE: "1" };
  const page = await worker.fetch(new Request(`https://${HOST}${detail.body.items[0].path}`, { headers: { "cf-connecting-ip": IP_A } }), pageEnv);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /什么时候值得缓存/);
  const hiddenPage = await worker.fetch(new Request(`https://${HOST}/a/hidden-related`, { headers: { "cf-connecting-ip": IP_A } }), pageEnv);
  assert.equal(hiddenPage.status, 404);
  assert.notEqual(await hiddenPage.text(), "答案暂时不可用");
  const failing = {
    prepare: (sql) => { if (/FROM entries\b/.test(sql)) throw new Error("d1 down"); return db.prepare(sql); },
    batch: (...args) => db.batch(...args),
  };
  const down = await call(envOf(raw, { DB: failing }), "GET", "/api/public/entries?id=cache-when");
  assert.equal(down.status, 503);
  assert.equal(down.body.code, "PUBLIC_ENTRY_PROJECTION_FAILED");
  assert.equal(down.body.error, "条目暂不可用");
  const downPage = await worker.fetch(new Request(`https://${HOST}/a/cache-when`, { headers: { "cf-connecting-ip": IP_A } }), { ...pageEnv, DB: failing });
  assert.equal(downPage.status, 503);
  assert.equal(downPage.headers.get("retry-after"), "30");
  assert.equal(await downPage.text(), "答案暂时不可用");
  assert.equal(seeded.visible.id, "cache-when");
});

test("cold prefix lookup opens one session when its question and answer share 8 hex, and does not scan public_messages (#1678)", async () => {
  clearPublicReads();
  clearProjectionCache();
  const raw = database();
  seed(raw);
  const turn = (q, a, question, answer, code) => {
    raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(q, "2026-09-22T01:00:00.000Z", "user", "群友1", question);
    raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(a, "2026-09-22T01:01:00.000Z", "bot", "bot", answer);
    raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)").run(q, a, "recorded", "[]");
    raw.prepare("INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id, qa_code) VALUES (?,?,?,?,?,1,?)").run(q, "2026-09-22T01:00:00.000Z", "user", "群友1", question, code);
  };
  // The stored code is 9 hex, so /qa/<8 hex> is a prefix lookup, not an exact qa_codes hit.
  const q = "c0ffee030011223344556677";
  const a = "c0ffee038899aabbccddeeff";
  const code = q.slice(0, 9);
  turn(q, a, "共享前缀的问题怎么打开", "打开这一条会话", code);
  // A question and another session's answer share a prefix: two sessions, must not open either.
  turn("d00d11110011223344556677", "111111110011223344556677", "会话甲的问题", "会话甲的回答", "d00d11110");
  turn("222222220011223344556677", "d00d11118899aabbccddeeff", "会话乙的问题", "会话乙的回答", "22222222");
  // Same session plus a third id in the range: LIMIT 2 would only see the pair. Still 404.
  turn("e1e1e1e10000000000000000", "e1e1e1e11111111111111111", "还有第三条的问题", "还有第三条的回答", "e1e1e1e10");
  raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)")
    .run("e1e1e1e1ffffffffffffffff", "2026-09-22T02:00:00.000Z", "user", "群友2", "同前缀的另一条讨论");
  for (let i = 0; i < 40; i++) {
    raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)")
      .run(S(7000 + i), `2026-09-22T03:${String(i).padStart(2, "0")}:00.000Z`, "user", "群友3", `不相干的公开消息 ${i}`);
  }
  const db = fakeD1(raw);
  const statements = [];
  const counted = { prepare: (sql) => { statements.push(sql); return db.prepare(sql); }, batch: (...args) => db.batch(...args) };
  const env = envOf(raw, { DB: counted, TUNNEL_OFFLINE: "1", ASSETS: { fetch: async () => new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } }) } });
  const prefix = q.slice(0, 8);
  const before = statements.length;
  const detail = await call(env, "GET", `/api/public/conversations?id=${prefix}`);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.body.items[0].kind, "qa");
  assert.equal(detail.body.items[0].id, q, "the session id is the question, not the answer");
  const seen = statements.slice(before);
  const messageSql = seen.filter((sql) => /public_messages/.test(sql));
  assert.ok(messageSql.some((sql) => /\bLIMIT 2\b/.test(sql)), `prefix lookup is not capped at 2: ${messageSql.join(" | ")}`);
  assert.equal(messageSql.some((sql) => /FROM public_messages ORDER BY t DESC/.test(sql)), false, "cold prefix lookup built the whole projection");
  const plansOf = (sql: string) => {
    const n = (sql.match(/\?/g) ?? []).length;
    return (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(n).fill("a")) as { detail: string }[]).map((row) => row.detail);
  };
  for (const sql of messageSql) {
    const plan = plansOf(sql);
    assert.equal(plan.some((step) => /^SCAN public_messages\b/.test(step) && !/USING INDEX/.test(step)), false, `${sql}\n${plan.join("\n")}`);
    assert.ok(plan.some((step) => /SEARCH public_messages USING /.test(step)), `${sql}\n${plan.join("\n")}`);
  }
  const turnSql = seen.filter((sql) => /FROM public_turns WHERE/.test(sql));
  assert.ok(turnSql.length >= 2, "same-session disambiguation did not read public_turns by key");
  for (const sql of turnSql) {
    const plan = plansOf(sql);
    assert.equal(plan.some((step) => /^SCAN public_turns\b/.test(step) && !/USING INDEX/.test(step)), false, `${sql}\n${plan.join("\n")}`);
  }
  const page = await call(env, "GET", `/qa/${prefix}`);
  assert.equal(page.status, 301);
  assert.equal(page.headers.get("location"), detail.body.items[0].path);
  assert.match(page.headers.get("location") ?? "", new RegExp(`^/qa/${code}-`));
  assert.equal((await call(env, "GET", "/api/public/conversations?id=d00d1111")).status, 404, "two sessions share the prefix");
  assert.equal((await call(env, "GET", "/qa/d00d1111")).status, 404);
  assert.equal((await call(env, "GET", "/api/public/conversations?id=e1e1e1e1")).status, 404, "a third id in the range is not this session");
  assert.equal((await call(env, "GET", "/qa/e1e1e1e1")).status, 404);
  assert.equal((await call(env, "GET", "/api/public/conversations?id=abcdef01")).status, 404, "no such prefix");
  assert.equal((await call(env, "GET", "/api/public/conversations?id=zzzzzzzz")).status, 404, "not hex");
  assert.equal((await call(env, "GET", "/api/public/conversations?id=c0ffee0g")).status, 404, "a non-hex character");
  // After the projection is warm the same rule holds: one session opens, two sessions stay 404.
  assert.equal((await call(env, "GET", "/api/public/conversations?view=qa")).status, 200);
  const warm = await call(env, "GET", `/api/public/conversations?id=${prefix}`);
  assert.equal(warm.status, 200);
  assert.equal(warm.body.items[0].id, q);
  assert.equal((await call(env, "GET", "/api/public/conversations?id=d00d1111")).status, 404, "warm: two sessions");
  assert.equal((await call(env, "GET", "/api/public/conversations?id=e1e1e1e1")).status, 404, "warm: a third id");
});

test("two Q&As sharing an 8-hex prefix and no stored code do not open from /qa/<prefix> (#1688)", async () => {
  clearPublicReads();
  clearProjectionCache();
  const raw = database();
  seed(raw);
  const q1 = "c0ffee040011223344556677";
  const a1 = "aa11ee040011223344556677";
  const q2 = "c0ffee04ffffffffffffffff";
  const a2 = "bb22ee04ffffffffffffffff";
  const prefix = q1.slice(0, 8);
  assert.equal(q2.startsWith(prefix), true);
  const turn = (q, a, question, answer) => {
    raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(q, "2026-09-23T01:00:00.000Z", "user", "群友1", question);
    raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(a, "2026-09-23T01:01:00.000Z", "bot", "bot", answer);
    raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)").run(q, a, "recorded", "[]");
    raw.prepare("INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id, qa_code) VALUES (?,?,?,?,?,1,NULL)").run(q, "2026-09-23T01:00:00.000Z", "user", "群友1", question);
  };
  turn(q1, a1, "共用前缀的问答甲怎么打开", "打开甲");
  turn(q2, a2, "共用前缀的问答乙怎么打开", "打开乙");
  const env = envOf(raw, { TUNNEL_OFFLINE: "1", ASSETS: { fetch: async () => new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } }) } });
  // Loading the projection assigns any missing qa_code on dashboard_messages. The shared 8 hex must not become one of them.
  assert.equal((await call(env, "GET", "/api/public/conversations?view=qa")).status, 200);
  const codes = raw.prepare("SELECT id AS message_id, qa_code AS code FROM dashboard_messages WHERE id IN (?, ?) AND qa_code IS NOT NULL ORDER BY id").all(q1, q2);
  assert.equal(codes.length, 2);
  for (const row of codes) {
    assert.notEqual(row.code, prefix, `${row.message_id} was given the shared prefix`);
    assert.equal(row.message_id.startsWith(row.code), true, row.message_id);
  }
  assert.equal((await call(env, "GET", `/api/public/conversations?id=${prefix}`)).status, 404, "the shared prefix is two Q&As");
  const page = await call(env, "GET", `/qa/${prefix}`);
  assert.equal(page.status, 404, "/qa/<prefix> must not open one of the two");
  for (const row of codes) {
    const opened = await call(env, "GET", `/qa/${row.code}`);
    assert.equal(opened.status, 301, row.code);
    assert.match(opened.headers.get("location") ?? "", new RegExp(`^/qa/${row.code}-`));
  }
});

test("a qa_codes row that is already stored stays that code when another Q&A shares the prefix (#1688)", async () => {
  clearPublicReads();
  clearProjectionCache();
  const raw = database();
  seed(raw);
  const q1 = "c0ffee050011223344556677";
  const a1 = "aa11ee050011223344556677";
  const q2 = "c0ffee05ffffffffffffffff";
  const a2 = "bb22ee05ffffffffffffffff";
  const prefix = q1.slice(0, 8);
  const longer = q2.slice(0, 9);
  const turn = (q, a, question, answer, code) => {
    raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(q, "2026-09-23T02:00:00.000Z", "user", "群友1", question);
    raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(a, "2026-09-23T02:01:00.000Z", "bot", "bot", answer);
    raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)").run(q, a, "recorded", "[]");
    raw.prepare("INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id, qa_code) VALUES (?,?,?,?,?,1,?)").run(q, "2026-09-23T02:00:00.000Z", "user", "群友1", question, code);
  };
  turn(q1, a1, "已经发出短编号的问答", "老链接还要能打开", prefix);
  turn(q2, a2, "后公开、前缀相同的问答", "用更长的编号", longer);
  const env = envOf(raw, { TUNNEL_OFFLINE: "1", ASSETS: { fetch: async () => new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } }) } });
  assert.equal((await call(env, "GET", "/api/public/conversations?view=qa")).status, 200);
  const codes = new Map(raw.prepare("SELECT id AS message_id, qa_code AS code FROM dashboard_messages WHERE id IN (?, ?)").all(q1, q2).map((row) => [row.message_id, row.code]));
  assert.equal(codes.get(q1), prefix, "the stored short code must not be rewritten");
  assert.equal(codes.get(q2), longer, "the other stored code must not be rewritten");
  const page = await call(env, "GET", `/qa/${prefix}`);
  assert.equal(page.status, 301);
  assert.match(page.headers.get("location") ?? "", new RegExp(`^/qa/${prefix}-`));
  const other = await call(env, "GET", `/qa/${longer}`);
  assert.equal(other.status, 301);
  assert.match(other.headers.get("location") ?? "", new RegExp(`^/qa/${longer}-`));
});

test("the canonical Q&A address reads D1 on the Worker: same canonical, description and article as the origin path (#860)", async () => {
  clearPublicReads();
  const { qaCanonicalPath } = await import("../gateway/lib/qa-permalink.js");
  const raw = database();
  const turn = (q, a, question, answer, code) => {
    raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(q, "2026-09-20T01:00:00.000Z", "user", "群友1", question);
    raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(a, "2026-09-20T01:01:00.000Z", "bot", "bot", answer);
    raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)").run(q, a, "recorded", "[]");
    raw.prepare("INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id, qa_code) VALUES (?,?,?,?,?,1,?)").run(q, "2026-09-20T01:00:00.000Z", "user", "群友1", question, code);
  };
  const Q = "0123456789abcdef01234567";
  const CODE = Q.slice(0, 8);
  const QUESTION = "缓存怎么失效？编号 808610010";
  turn(Q, S(101), QUESTION, "按版本号失效，<b>不要</b>写 909090909", CODE);
  turn(S(200), S(201), "这条的回答不公开", "密码是 hunter2abc", "aaaaaaaa");
  const canonical = qaCanonicalPath(CODE, QUESTION);
  const SHELL = '<!doctype html><html><head><title>夹夹</title><meta name="description" content="generic" /></head><body><div id="root"></div></body></html>';
  const ASSETS = { fetch: async (req) => new URL(req.url).pathname === "/index.html" ? new Response(SHELL, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }) : new Response("missing", { status: 404 }) };
  const site = { ASSETS, PUBLIC_SITE_URL: "https://jiajia.example" };
  const staging = envOf(raw, { TUNNEL_OFFLINE: "1", ...site });
  const page = async (env, pathname, method = "GET") => {
    const res = await worker.fetch(new Request(`https://${HOST}${pathname}`, { method }), env);
    return { res, html: await res.text() };
  };
  const seen = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => { seen.push(String(url)); throw new Error("origin"); };
  let edge;
  let body;
  try {
    edge = await page(staging, canonical);
    assert.equal(edge.res.status, 200);
    assert.ok(edge.html.includes(`<link rel="canonical" href="https://jiajia.example${canonical}" />`), edge.html);
    assert.equal((edge.html.match(/rel="canonical"/g) ?? []).length, 1);
    assert.match(edge.html, /<title>缓存怎么失效？[^<]*· 夹夹<\/title>/);
    assert.match(edge.html, /<meta name="description" content="问：缓存怎么失效？[^"]* 答：按版本号失效/);
    assert.match(edge.html, /<meta property="og:description" content="问：缓存怎么失效？[^"]* 答：按版本号失效/);
    assert.match(edge.html, /<article id="qa-ssr">|<article id="qa-ssr" /);
    assert.ok(edge.html.includes("&lt;b&gt;不要&lt;/b&gt;"), "markup stays text");
    for (const leak of ["808610010", "909090909", "群友1"]) assert.ok(!edge.html.includes(leak), leak);
    body = (await call(staging, "GET", `/api/public/conversations?id=${CODE}`)).text;

    // Wrong or missing slug, an upper-case code, or a query string: 301 to the canonical path, no article.
    for (const pathname of [`/qa/${CODE}`, `/qa/${CODE}-wrong`, `/qa/${CODE.toUpperCase()}-x`, `${canonical}?from=feed`]) {
      const res = await page(staging, pathname);
      assert.equal(res.res.status, 301, pathname);
      assert.equal(res.res.headers.get("location"), canonical, pathname);
      assert.ok(!res.html.includes("qa-ssr"), pathname);
    }
    const head = await page(staging, `/qa/${CODE}-wrong`, "HEAD");
    assert.deepEqual([head.res.status, head.res.headers.get("location"), head.html], [301, canonical, ""]);
    assert.equal((await page(staging, canonical, "HEAD")).res.status, 200);

    // A hidden answer or an unknown code: the plain shell, status 404, nothing injected (#791).
    for (const pathname of ["/qa/aaaaaaaa-x", "/qa/bbbbbbbb"]) {
      const res = await page(staging, pathname);
      assert.equal(res.res.status, 404, pathname);
      assert.equal(res.html, SHELL, pathname);
    }
    clearPublicReads();
    raw.prepare("INSERT OR REPLACE INTO kv_state(namespace, key, value, updated_at) VALUES ('projection', 'public_enabled', '0', '2026-09-21T00:00:00.000Z')").run();
    bumpDomain(raw, "meta");
    const closed = await page(staging, canonical);
    assert.deepEqual([closed.res.status, closed.html], [404, SHELL], "nothing is public while the projection is closed");
    raw.prepare("DELETE FROM kv_state WHERE namespace = 'projection' AND key = 'public_enabled'").run();
    bumpDomain(raw, "meta");
    // No D1 binding: the read fails, so the plain 200 shell, as before.
    const unbound = await page({ ...staging, DB: undefined }, canonical);
    assert.deepEqual([unbound.res.status, unbound.html], [200, SHELL]);
    assert.deepEqual(seen, [], "the origin is never asked while the projection is on the Worker");
  } finally { globalThis.fetch = original; }

  // The origin path (projection proxied): the origin names the canonical path and serves the same item.
  clearPublicReads();
  const production = envOf(raw, { EDGE_ROUTES: "public-entries", ...site });
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    if (u.pathname === "/api/public/conversations") return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    if (u.pathname + u.search === canonical) return new Response(null, { status: 204, headers: { "x-qqbot-spa": "1", "x-qqbot-canonical": canonical } });
    return new Response("no", { status: 500 });
  };
  try {
    const proxied = await page(production, canonical);
    assert.equal(proxied.res.status, 200);
    assert.equal(edge.html, proxied.html, "the Worker and the origin path write the same page");
  } finally { globalThis.fetch = original; }
});

test("the Q&A slug is built from the pseudonymized question, never the raw nickname (#1574)", async () => {
  clearPublicReads();
  const { qaCanonicalPath } = await import("../gateway/lib/qa-permalink.js");
  const raw = database();
  const NICK = "合成昵称甲乙";
  const LATIN = "Syntheticnick";
  raw.prepare("INSERT INTO dashboard_pseudonyms(hash, seq, nick) VALUES (?, ?, ?)").run("a".repeat(16), 1, NICK);
  raw.prepare("INSERT INTO dashboard_pseudonyms(hash, seq, nick) VALUES (?, ?, ?)").run("b".repeat(16), 2, LATIN);
  const Q = "0a1b2c3d4e5f60718293a4b5";
  const CODE = Q.slice(0, 8);
  const QUESTION = `@${NICK} 和 ${LATIN} 你们说的那个缓存方案怎么失效`;
  raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(Q, "2026-09-20T01:00:00.000Z", "user", "群友2", QUESTION);
  raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(S(301), "2026-09-20T01:01:00.000Z", "bot", "bot", "按版本号失效。");
  raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)").run(Q, S(301), "recorded", "[]");
  raw.prepare("INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id, qa_code) VALUES (?,?,?,?,?,1,?)").run(Q, "2026-09-20T01:00:00.000Z", "user", "群友2", QUESTION, CODE);
  // A question without a nickname keeps the slug it always had, so its indexed address stays canonical.
  const PLAIN = "缓存怎么失效？https://github.com/example-org/qqbot";
  raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(S(302), "2026-09-20T02:00:00.000Z", "user", "群友1", PLAIN);
  raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(S(303), "2026-09-20T02:01:00.000Z", "bot", "bot", "看版本。");
  raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)").run(S(302), S(303), "recorded", "[]");
  raw.prepare("INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id, qa_code) VALUES (?,?,?,?,?,1,?)").run(S(302), "2026-09-20T02:00:00.000Z", "user", "群友1", PLAIN, "cccccccc");

  const oldPath = qaCanonicalPath(CODE, QUESTION);
  const leaks = (value) => [NICK, encodeURIComponent(NICK), LATIN.toLowerCase(), "群友1", "群友2"].filter((s) => decodeURIComponent(value).includes(s) || value.includes(s));
  assert.notDeepEqual(leaks(oldPath), [], "the raw slug carried the nickname before #1574");

  const SHELL = '<!doctype html><html><head><title>夹夹</title></head><body><div id="root"></div></body></html>';
  const ASSETS = { fetch: async (req) => new URL(req.url).pathname === "/index.html" ? new Response(SHELL, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }) : new Response("missing", { status: 404 }) };
  const env = envOf(raw, { TUNNEL_OFFLINE: "1", ASSETS, PUBLIC_SITE_URL: "https://jiajia.example" });
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("origin"); };
  try {
    // Cold isolate: the item is read by key.
    const cold = await call(env, "GET", `/api/public/conversations?id=${CODE}`);
    const canonical = cold.body.items[0].path;
    assert.match(canonical, new RegExp(`^/qa/${CODE}-`));
    assert.deepEqual(leaks(canonical), [], canonical);
    assert.notEqual(canonical, oldPath);
    assert.equal(decodeURIComponent(canonical).includes("群友-"), true, "the mention reads as the public pseudonym");
    // Warm: the list and the cached projection give the same path.
    const list = await call(env, "GET", "/api/public/conversations?view=qa");
    assert.equal(list.body.items.find((item) => item.id === Q).path, canonical);
    assert.equal((await call(env, "GET", `/api/public/conversations?id=${Q}`)).body.items[0].path, canonical);
    assert.equal(list.body.items.find((item) => item.id === S(302)).path, qaCanonicalPath("cccccccc", PLAIN), "no nickname: slug unchanged");

    const page = await worker.fetch(new Request(`https://${HOST}${canonical}`), env);
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.ok(html.includes(`<link rel="canonical" href="https://jiajia.example${canonical}" />`), html);
    assert.deepEqual(leaks(html.match(/<link rel="canonical"[^>]*>/)[0]), []);
    // The address already issued with the raw nickname, and the legacy ?view=qa link, 301 to the new canonical path.
    for (const pathname of [oldPath, `/?view=qa&id=${Q}`]) {
      clearPublicReads();
      const res = await worker.fetch(new Request(`https://${HOST}${pathname}`, { redirect: "manual" }), env);
      assert.equal(res.status, 301, pathname);
      assert.equal(res.headers.get("location"), canonical, pathname);
    }
    const sitemap = await (await worker.fetch(new Request(`https://${HOST}/sitemap.xml`), env)).text();
    assert.ok(sitemap.includes(canonical), sitemap.slice(0, 400));
    assert.deepEqual(leaks(sitemap), [], "sitemap");
  } finally { globalThis.fetch = original; }
});

// #1339: meta needs a few values, and the reports list does not carry full text.
const countingEnv = (raw, over = {}) => {
  const db = fakeD1(raw);
  const statements: string[] = [];
  const counted = { prepare: (sql: string) => { statements.push(sql); return db.prepare(sql); }, batch: (...args) => db.batch(...args) };
  return { env: envOf(raw, { DB: counted, ...over }), statements };
};

test("meta on a cold isolate reads the two ends of the messages, not the whole projection, and a withdrawal shows on the next request (#1339)", async () => {
  clearPublicReads();
  clearProjectionCache();
  const raw = database();
  seed(raw);
  const insert = raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)");
  insert.run(S(20), "2026-09-01T02:00:00.000Z", "user", "群友3", "最早的一条");
  insert.run(S(21), "2026-10-05T02:00:00.000Z", "bot", "bot", "最新的一条");
  // An unsafe row at the very start must not count, as in the projection.
  insert.run(S(22), "2026-08-01T00:00:00.000Z", "user", "群友4", "密码是 hunter2abc");
  const { env, statements } = countingEnv(raw);
  const meta = await call(env, "GET", "/api/public/meta");
  assert.equal(meta.status, 200);
  assert.equal(meta.body.historyStartDate, "2026-09-01");
  assert.equal(meta.body.automation.lastPublishedAt, "2026-10-05T02:00:00.000Z");
  assert.ok(statements.length <= 5, `${statements.length} statements: ${statements.join(" | ")}`);
  assert.equal(statements.some((sql) => /public_knowledge|public_turns|qa_codes|dashboard_messages|dashboard_pseudonyms/.test(sql)), false, "no whole-projection read");
  // Same answer as the projection gives (the bundle history is what meta reported before).
  const lists = await call(env, "GET", "/api/public/stats");
  assert.equal(lists.body.dailyTrend[0].date, meta.body.historyStartDate);
  // Cached per revision: asking again costs only the revision row.
  const before = statements.length;
  await call(env, "GET", "/api/public/meta");
  assert.equal(statements.length - before, 1);
  // Withdraw the earliest and the newest: the next request, no waiting.
  raw.prepare("DELETE FROM public_messages WHERE id IN (?, ?)").run(S(20), S(21));
  bumpDomain(raw, "messages");
  const after = await call(env, "GET", "/api/public/meta");
  assert.notEqual(after.body.historyStartDate, "2026-09-01");
  assert.equal(after.body.historyStartDate, "2026-09-20");
  assert.equal(after.body.automation.lastPublishedAt, "2026-09-20T01:00:00.000Z");
});

test("meta with no public messages has null dates, and answers with a Server-Timing breakdown (#1339)", async () => {
  clearPublicReads();
  clearProjectionCache();
  const raw = database();
  const { env } = countingEnv(raw);
  const meta = await call(env, "GET", "/api/public/meta");
  assert.equal(meta.status, 200);
  assert.equal(meta.body.historyStartDate, null);
  assert.equal(meta.body.automation.lastPublishedAt, null);
  assert.match(meta.headers.get("server-timing") ?? "", /^revision;dur=[\d.]+, load;dur=[\d.]+, build;dur=[\d.]+$/);
  // A list says where its time went too, and a bad query still gets it.
  assert.match((await call(env, "GET", "/api/public/stats")).headers.get("server-timing") ?? "", /build;dur=/);
});

test("meta says whether /mcp is on, so the app links to it only there (#1188)", async () => {
  for (const [flag, expected] of [["1", true], ["0", false], [undefined, false]] as const) {
    clearPublicReads();
    clearProjectionCache();
    const { env } = countingEnv(database());
    const meta = await call({ ...env, MCP_ENABLED: flag }, "GET", "/api/public/meta");
    assert.equal(meta.status, 200);
    assert.equal(meta.body.mcpEnabled, expected, `MCP_ENABLED=${flag}`);
  }
});

test("the reports list carries no full text and no sections, while ?id= still returns the whole report (#1339)", async () => {
  clearPublicReads();
  clearProjectionCache();
  const raw = database();
  seed(raw);
  const W1 = "1".repeat(64);
  const W2 = "2".repeat(64);
  const body = `${"本周讨论了缓存的失效策略。".repeat(60)}结尾标记`;
  const digest = { version: 1, overview: "本周讨论缓存", items: [{ sourceId: S(1), title: "缓存怎么设计", reason: "详细理由".repeat(20), discussionUrl: "https://dash.example/qa/x", originalUrls: ["https://example.com/a"] }] };
  const put = raw.prepare("INSERT INTO public_reports(id, kind, date, body) VALUES (?,?,?,?)");
  put.run(W1, "weekly", "2026-09-21", JSON.stringify({ id: W1, kind: "weekly", date: "2026-09-21", from: "2026-09-15", to: "2026-09-21", content: body, digest, sourceIds: [S(1)], detailUrl: `https://dash.example/reports?id=${W1}` }));
  put.run(W2, "weekly", "2026-09-14", JSON.stringify({ id: W2, kind: "weekly", date: "2026-09-14", from: "2026-09-08", to: "2026-09-14", content: "短周报", sourceIds: [S(1)] }));
  const env = envOf(raw);
  const list = await call(env, "GET", "/api/public/reports?kind=weekly&page=1&pageSize=15");
  assert.equal(list.status, 200);
  assert.equal(list.body.total, 2);
  const [first, second] = list.body.items;
  assert.ok(!first.content.includes("结尾标记"), "the end of the text is not in the list");
  assert.ok([...first.content].length <= 241);
  assert.ok(first.content.startsWith("本周讨论了缓存"));
  assert.deepEqual(first.digest, { version: 1, overview: "本周讨论缓存", items: [{ sourceId: S(1), title: "缓存怎么设计" }] });
  for (const key of ["sourceIds", "detailUrl", "citedMost", "levelUps"]) assert.equal(key in first, false, key);
  assert.equal(list.text.includes("详细理由"), false);
  assert.equal(second.content, "短周报", "a short text is kept whole");
  assert.deepEqual(Object.keys(first).sort(), ["content", "date", "digest", "from", "generatedSummary", "id", "kind", "to"]);
  const detail = await call(env, "GET", `/api/public/reports?id=${W1}`);
  assert.equal(detail.body.items[0].content, body);
  const byWindow = await call(env, "GET", "/api/public/reports?id=weekly-2026-09-15-2026-09-21");
  assert.equal(byWindow.status, 200);
  assert.equal(byWindow.body.items[0].id, W1);
  assert.equal(byWindow.body.items[0].content, body);
  assert.equal((await call(env, "GET", "/api/public/reports?id=weekly-2026-01-01-2026-01-07")).status, 404);
  assert.deepEqual(detail.body.items[0].sourceIds, [S(1)]);
  assert.equal(detail.body.items[0].digest.items[0].reason, digest.items[0].reason);
  // The list answers the very next request after a report is withdrawn.
  raw.prepare("DELETE FROM public_reports WHERE id = ?").run(W1);
  bumpDomain(raw, "reports");
  assert.equal((await call(env, "GET", "/api/public/reports?id=weekly-2026-09-15-2026-09-21")).status, 404, "a withdrawn report is gone");
  const after = await call(env, "GET", "/api/public/reports?kind=weekly");
  assert.deepEqual(after.body.items.map((item) => item.id), [W2]);
});

// #1434: the reports list is answered from its own per-revision summaries, not the whole projection.
test("the reports list on a cold isolate skips the whole projection, hits its cache after, and still searches full text (#1434)", async () => {
  clearPublicReads();
  clearProjectionCache();
  const raw = database();
  seed(raw);
  const put = raw.prepare("INSERT INTO public_reports(id, kind, date, body) VALUES (?,?,?,?)");
  const W1 = "1".repeat(64);
  const D1 = "3".repeat(64);
  const long = `${"本周讨论了缓存的失效策略。".repeat(60)}独特结尾词`;
  put.run(W1, "weekly", "2026-09-21", JSON.stringify({ id: W1, kind: "weekly", date: "2026-09-21", content: long, sourceIds: [S(1)] }));
  put.run(D1, "daily", "2026-09-22", JSON.stringify({ id: D1, kind: "daily", date: "2026-09-22", content: "日报", sourceIds: [S(1)] }));
  const { env, statements } = countingEnv(raw);
  const first = await call(env, "GET", "/api/public/reports?kind=weekly");
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.items.map((item) => item.id), [W1]);
  assert.equal(statements.some((sql) => /public_knowledge|public_turns|qa_codes|dashboard_messages|dashboard_pseudonyms/.test(sql)), false, "no whole-projection read");
  assert.match(first.headers.get("server-timing") ?? "", /load;dur=[\d.]+, cache;desc="miss", build;dur=/);
  // Same revision: only the revision row is read, and the timing says hit.
  const before = statements.length;
  const second = await call(env, "GET", "/api/public/reports?kind=weekly");
  assert.equal(statements.length - before, 1);
  assert.match(second.headers.get("server-timing") ?? "", /cache;desc="hit"/);
  assert.equal(second.text, first.text);
  // Filters run on the cached summaries: full-text search reaches past the excerpt, kind and bad queries behave as before.
  assert.deepEqual((await call(env, "GET", "/api/public/reports?q=独特结尾词")).body.items.map((item) => item.id), [W1]);
  assert.equal((await call(env, "GET", "/api/public/reports?q=不存在的词")).body.total, 0);
  assert.deepEqual((await call(env, "GET", "/api/public/reports")).body.items.map((item) => item.id), [D1, W1]);
  assert.equal((await call(env, "GET", "/api/public/reports?kind=monthly")).status, 400);
  assert.equal((await call(env, "GET", "/api/public/reports?kind=weekly&ids=a")).status, 400);
  assert.equal((await call(env, "GET", "/api/public/reports?kind=weekly&pageSize=1&page=2")).body.items.length, 0);
});

test("withdrawing a source message or a report changes the next reports list response despite the cache (#1434)", async () => {
  clearPublicReads();
  clearProjectionCache();
  const raw = database();
  seed(raw);
  const put = raw.prepare("INSERT INTO public_reports(id, kind, date, body) VALUES (?,?,?,?)");
  const A = "a".repeat(64);
  const B = "b".repeat(64);
  put.run(A, "weekly", "2026-09-21", JSON.stringify({ id: A, kind: "weekly", date: "2026-09-21", content: "甲", sourceIds: [S(1)] }));
  put.run(B, "weekly", "2026-09-14", JSON.stringify({ id: B, kind: "weekly", date: "2026-09-14", content: "乙", sourceIds: [S(10)] }));
  const insert = raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)");
  insert.run(S(10), "2026-09-21T01:00:00.000Z", "user", "群友2", "第二个来源");
  insert.run(S(11), "2026-09-22T01:00:00.000Z", "user", "群友3", "第三个来源");
  const { env } = countingEnv(raw);
  const ids = async () => (await call(env, "GET", "/api/public/reports?kind=weekly")).body.items.map((item) => item.id);
  assert.deepEqual(await ids(), [A, B]);
  assert.deepEqual(await ids(), [A, B], "second answer comes from the cache");
  // A source message is withdrawn: the report citing it is no longer public on the very next request.
  raw.prepare("DELETE FROM public_messages WHERE id = ?").run(S(1));
  bumpDomain(raw, "messages");
  assert.deepEqual(await ids(), [B]);
  // A report is withdrawn.
  raw.prepare("DELETE FROM public_reports WHERE id = ?").run(B);
  bumpDomain(raw, "reports");
  assert.deepEqual(await ids(), []);
  // A new report shows at once as well.
  const C = "c".repeat(64);
  put.run(C, "weekly", "2026-09-28", JSON.stringify({ id: C, kind: "weekly", date: "2026-09-28", content: "丙", sourceIds: [S(11)] }));
  bumpDomain(raw, "reports");
  assert.deepEqual(await ids(), [C]);
});

test("public entries, topics and entry-stats redact accounts and pseudonymize member nicknames (#20)", async () => {
  clearPublicReads();
  clearProjectionCache();
  const raw = database();
  seed(raw);
  // Seed synthetic pseudonyms: 群友1 is admin (maps to 群友 1), 群友2 has a Chinese nickname, 群友3 has a Latin nickname.
  raw.prepare("INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('projection', 'admin_label', '群友1', '2026-09-20T00:00:00.000Z') ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value").run();
  raw.prepare("INSERT INTO dashboard_pseudonyms(hash, seq, nick) VALUES ('0000000000000001', 1, '星尘管理员')").run();
  raw.prepare("INSERT INTO dashboard_pseudonyms(hash, seq, nick) VALUES ('0000000000000002', 2, '星尘旅人')").run();
  raw.prepare("INSERT INTO dashboard_pseudonyms(hash, seq, nick) VALUES ('0000000000000003', 3, 'Kaito')").run();
  // Synthetic topic with QQ/group numbers and member nicknames in name, intro, and step name.
  raw.prepare("INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES ('agent-notes', '星尘旅人 Agent 笔记 群 80861001', '联系 QQ 80862002 找星尘旅人和 Kaito 讨论', NULL, 10, '2026-09-20T00:00:00.000Z', '2026-09-20T00:00:00.000Z')").run();
  raw.prepare("INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES ('agent-notes-s0', 'Kaito 入门 80863003', '', 'agent-notes', 0, '2026-09-20T00:00:00.000Z', '2026-09-20T00:00:00.000Z')").run();
  // Topic whose stored intro is solely an account number must still yield a clean non-empty intro.
  raw.prepare("INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES ('only-qq-intro', '纯号码简介 80864004', 'QQ 80865005', NULL, 11, '2026-09-20T00:00:00.000Z', '2026-09-20T00:00:00.000Z')").run();
  const nowIso = new Date().toISOString();
  insertEntry(raw, {
    ...entryRow("nick-entry", "星尘旅人总结的缓存方案 80866006", "published", true, S(1)),
    conclusion: "Kaito 和群友1都建议先测延迟 80867007",
    points: ["星尘旅人实测有效", "Kaito 补充边界 80868008"],
    topicId: "agent-notes",
    step: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  raw.prepare("UPDATE entries SET discussion = ? WHERE id = ?").run(JSON.stringify({
    sides: [{ label: "星尘旅人方案", reasons: ["Kaito 建议先加缓存 80869009"] }],
    consensus: "群友1总结共识",
  }), "nick-entry");
  raw.prepare("INSERT INTO entry_revisions(entry_id, at, summary) VALUES ('nick-entry', ?, '星尘旅人补充了结论')").run(nowIso);

  const env = envOf(raw);
  // Cold single-entry lookup (?id=) must redact accounts and pseudonymize nicknames too.
  const coldDetail = await call(env, "GET", "/api/public/entries?id=nick-entry");
  assert.equal(coldDetail.status, 200, coldDetail.text);
  const item = coldDetail.body.items[0];
  const serializedDetail = JSON.stringify(item);
  for (const leaked of ["星尘旅人", "星尘管理员", "Kaito", "群友1", "80861001", "80862002", "80863003", "80866006", "80867007", "80868008", "80869009"]) {
    assert.equal(serializedDetail.includes(leaked), false, `entry detail leaked ${leaked}: ${serializedDetail}`);
  }
  assert.match(item.title, /群友 \d+总结的缓存方案/);
  assert.match(item.conclusion, /群友 \d+ 和群友 1都建议先测延迟/);
  assert.match(item.topic.name, /群友 \d+ Agent 笔记/);
  assert.match(item.stepName, /群友 \d+ 入门/);
  assert.match(item.discussion.consensus, /群友 1总结共识/);
  assert.ok(item.revisions.some((r) => /群友 \d+补充了结论/.test(r.summary)));

  // List endpoints: /api/public/entries, /api/public/topics, /api/public/topics?id=, /api/public/entry-stats.
  const list = await call(env, "GET", "/api/public/entries?pageSize=50");
  assert.equal(list.status, 200);
  const fromList = list.body.items.find((e) => e.id === "nick-entry");
  const { revisions: _rev, contributors: _contrib, ...coldRest } = item;
  assert.deepEqual(fromList, coldRest, "warm list entry matches cold detail entry");

  const topics = await call(env, "GET", "/api/public/topics");
  assert.equal(topics.status, 200);
  const topicsText = JSON.stringify(topics.body);
  for (const leaked of ["星尘旅人", "Kaito", "80861001", "80862002", "80863003", "80864004", "80865005"]) {
    assert.equal(topicsText.includes(leaked), false, `/api/public/topics leaked ${leaked}: ${topicsText}`);
  }
  const agentNotes = topics.body.items.find((t) => t.id === "agent-notes");
  assert.match(agentNotes.name, /群友 \d+ Agent 笔记/);
  assert.match(agentNotes.intro, /找群友 \d+和 群友 \d+ 讨论/);
  assert.match(agentNotes.steps[0].name, /群友 \d+ 入门/);
  const onlyQq = topics.body.items.find((t) => t.id === "only-qq-intro");
  assert.ok(onlyQq.intro.trim().length > 0, "redacted-to-empty intro falls back to a non-empty intro");

  const topicDet = await call(env, "GET", "/api/public/topics?id=agent-notes");
  assert.equal(topicDet.status, 200);
  const topicDetText = JSON.stringify(topicDet.body);
  for (const leaked of ["星尘旅人", "Kaito", "80861001", "80862002", "80863003", "80866006"]) {
    assert.equal(topicDetText.includes(leaked), false, `/api/public/topics?id= leaked ${leaked}: ${topicDetText}`);
  }

  const stats = await call(env, "GET", "/api/public/entry-stats");
  assert.equal(stats.status, 200);
  const statsText = JSON.stringify(stats.body);
  for (const leaked of ["星尘旅人", "80861001"]) {
    assert.equal(statsText.includes(leaked), false, `/api/public/entry-stats leaked ${leaked}: ${statsText}`);
  }
});
