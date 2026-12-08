// 每周精选公开页（#1208）：Worker 读 #1210 写的 D1 `weekly_picks`（0060），只展示 status = published 的行（pending 待审、withdrawn 撤回都不公开），渲染前再扫禁止的身份形状，
// JSON-LD 与可见正文一致，空周有空态。数据都是编出来的。
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { fakeD1 } from './fake-d1.js';
import worker from '../gateway/worker/index.js';
import { dispatchEdgeRoute } from '../gateway/worker/edge-routes.js';
import { EMPTY_LIST_TEXT, EMPTY_WEEK_TEXT, hasForbiddenIdentity, jsonLdScript } from '../gateway/lib/weekly-picks.js';

const HOST = 'staging.example';
const SITE = 'https://jiajia.example';
// #1210 的 0060_weekly_picks.sql：直接读迁移文件，测试和线上同一份建表语句（状态 pending / published / withdrawn）。#1211 不加迁移。
const WEEKLY_PICKS = fs.readFileSync(new URL('../gateway/migrations/0060_weekly_picks.sql', import.meta.url), 'utf8');
const SCHEMA = `${WEEKLY_PICKS}
CREATE TABLE dashboard_pseudonyms (hash TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, nick TEXT) STRICT;
CREATE TABLE kv_state (namespace TEXT NOT NULL CHECK(length(namespace) BETWEEN 1 AND 64), key TEXT NOT NULL CHECK(length(key) BETWEEN 1 AND 128), value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (namespace, key)) STRICT;
CREATE TABLE projection_revisions (domain TEXT PRIMARY KEY CHECK(length(domain) BETWEEN 1 AND 32), n INTEGER NOT NULL DEFAULT 0 CHECK(n >= 0), updated_at TEXT NOT NULL) STRICT;`;
const QA = '/qa/0123abcd-rag-chunking';
const ENTRY = '/a/0f1e2d3c-4b5a-4968-8776-655443322110-rag-qie-kuai';
const SHELL = `<!doctype html><html><head>
<meta name="description" content="generic" />
<meta property="og:type" content="website" />
<meta property="og:title" content="generic title" />
<meta property="og:description" content="generic desc" />
<title>generic title</title>
</head><body><div id="root"></div></body></html>`;

const assets = { fetch: async (r: Request) => new URL(r.url).pathname === '/index.html' ? new Response(SHELL, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }) : new Response('missing', { status: 404 }) };
const env = (db?: DatabaseSync, over: Record<string, unknown> = {}) => ({ GATEWAY_KEY: 'k', UPSTREAM_ORIGIN: 'https://origin.example', ALLOWED_HOSTS: HOST, PUBLIC_SITE_URL: SITE, ASSETS: assets, EDGE_ROUTES: 'public-weekly', ...(db ? { DB: fakeD1(db) } : {}), ...over }) as never;
// Each request comes from its own address so the public read limit (120 a minute per address) never trips across the many requests here.
let seen = 0;
const req = (p: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  if (!headers.has('x-real-ip')) headers.set('x-real-ip', `198.51.${(seen >> 8) & 255}.${seen++ & 255}`);
  return new Request(`https://${HOST}${p}`, { ...init, headers });
};

interface Row { week?: string; title?: string; intro?: string; list?: string; status?: string; picks?: number }
function database(rows: Row[] = []) {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  for (const row of rows) put(db, row);
  return db;
}

const items = (...list: object[]) => JSON.stringify(list);
const GOOD = items({ title: 'RAG 切块怎么选', summary: '先固定长度再看召回。', url: QA, askedOn: '2026-10-20', score: 80 }, { title: '评测集怎么建', summary: '从真实问题里抽样。', url: ENTRY, askedOn: '2026-10-21', score: 70 }, { title: '检索要不要重排', summary: '先看召回再决定。', url: QA, askedOn: '2026-10-22', score: 60 });
// 默认 status = published：既有用例测的是公开页的渲染和脱敏，前提是这一周已经发布。pending / withdrawn 要显式写。
function put(db: DatabaseSync, { week = '2026-10-19', title = '本周值得看', intro = '三条关于 RAG 的讨论。', list, status = 'published', picks = 3 }: Row = {}) {
  const draft = { week, from: week, to: '2026-10-25', label: '2026 年第 43 周', title, intro, items: JSON.parse(list ?? GOOD) };
  db.prepare("INSERT INTO weekly_picks (week, status, eligible, picks, draft, generated_at) VALUES (?, ?, 3, ?, ?, '2026-10-26T01:00:00.000Z')").run(week, status, picks, JSON.stringify(draft));
}

const texts = (value: unknown, out: string[] = []): string[] => {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach(v => texts(v, out));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) if (k !== 'url' && k !== 'temporalCoverage' && !k.startsWith('@')) texts(v, out);
  return out;
};
const ldOf = (html: string) => JSON.parse(/<script type="application\/ld\+json">(.*?)<\/script>/s.exec(html)![1]);

test("the table is #1210's: statuses are pending, published and withdrawn, and the page reads the draft JSON it writes", () => {
  const db = database();
  for (const status of ['pending', 'published', 'withdrawn']) put(db, { week: `2026-10-${status === 'pending' ? '05' : status === 'published' ? '12' : '19'}`, status });
  assert.throws(() => put(db, { week: '2026-10-26', status: 'ready' }), /CHECK/);
  assert.throws(() => put(db, { week: '2026-10-26', status: 'public' }), /CHECK/);
  assert.throws(() => put(db, { week: 'x' }), /CHECK/);
  assert.deepEqual(Object.keys(db.prepare('SELECT * FROM weekly_picks').get() as object), ['week', 'status', 'eligible', 'picks', 'draft', 'generated_at']);
  assert.deepEqual(fs.readdirSync(new URL('../gateway/migrations/', import.meta.url)).filter(f => /weekly_picks/.test(f)), ['0060_weekly_picks.sql'], 'no second weekly_picks migration');
});

test("the detail page shows one public week with dates and source links, and a JSON-LD that matches it", async () => {
  const res = await worker.fetch(req("/weekly/2026-10-19"), env(database([{}])));
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<title>本周值得看 · 夹夹<\/title>/);
  assert.match(html, /<link rel="canonical" href="https:\/\/jiajia\.example\/weekly\/2026-10-19" \/>/);
  assert.match(html, /<div id="root"><article id="weekly-ssr"/);
  assert.match(html, /2026-10-19 – 2026-10-25/);
  assert.match(html, new RegExp(`<a href="${QA}">RAG 切块怎么选</a>`));
  assert.match(html, new RegExp(`<a href="${ENTRY}">评测集怎么建</a>`));
  assert.match(html, /datetime="2026-10-20"/);
  const ld = ldOf(html);
  assert.equal(ld["@type"], "CollectionPage");
  assert.equal(ld.url, `${SITE}/weekly/2026-10-19`);
  assert.equal(ld.mainEntity["@type"], "ItemList");
  assert.equal(ld.mainEntity.numberOfItems, 3);
  // Every name, description and url in the JSON-LD is on the page, in the same order.
  const visible = html.replace(/<script[\s\S]*?<\/script>/g, "");
  for (const row of ld.mainEntity.itemListElement as { name: string; description?: string; url: string }[]) {
    assert.ok(visible.includes(row.name), row.name);
    if (row.description) assert.ok(visible.includes(row.description), row.description);
    assert.ok(visible.includes(`href="${new URL(row.url).pathname}"`), row.url);
  }
  assert.deepEqual(ld.mainEntity.itemListElement.map((r) => r.position), [1, 2, 3]);
  assert.ok(visible.includes(ld.description));
  assert.equal("author" in ld, false);
  assert.equal(res.headers.get("x-robots-tag"), null);
});

test("JSON-LD parses, carries no identity, and the page marks staging noindex", async () => {
  const res = await worker.fetch(req("/weekly/2026-10-19"), env(database([{}]), { ROBOTS_NOINDEX: "1" }));
  const html = await res.text();
  assert.match(html, /<meta name="robots" content="noindex, nofollow" \/>/);
  const ld = ldOf(html);
  for (const text of texts(ld)) assert.equal(hasForbiddenIdentity(text), false, text);
  assert.doesNotMatch(JSON.stringify(ld), /@\w+\.\w+|\d{5,}.*(?:群|QQ)/);
});

test("only published rows are shown: pending weeks are 404 and not listed", async () => {
  const db = database([{ week: "2026-10-12", status: "pending" }, { week: "2026-10-05", status: "pending" }, { week: "2026-10-19" }]);
  const e = env(db);
  assert.equal((await worker.fetch(req("/weekly/2026-10-12"), e)).status, 404);
  assert.equal((await worker.fetch(req("/weekly/2026-10-05"), e)).status, 404);
  assert.equal((await worker.fetch(req("/weekly/2026-10-26"), e)).status, 404);
  const api = await (await worker.fetch(req("/api/public/weekly-picks"), e)).json();
  assert.deepEqual(api.items.map((i: { week: string }) => i.week), ["2026-10-19"]);
  assert.equal((await worker.fetch(req("/api/public/weekly-picks?week=2026-10-12"), e)).status, 404);
  const list = await (await worker.fetch(req("/weekly"), e)).text();
  assert.doesNotMatch(list, /2026-10-12|2026-10-05/);
  assert.match(list, /href="\/weekly\/2026-10-19"/);
});

test("the list page is a CollectionPage over the weeks, newest first", async () => {
  const db = database([{ week: "2026-10-12", title: "上上周" }, { week: "2026-10-19", title: "上周" }]);
  const html = await (await worker.fetch(req("/weekly"), env(db))).text();
  const ld = ldOf(html);
  assert.equal(ld.url, `${SITE}/weekly`);
  assert.deepEqual(ld.mainEntity.itemListElement.map((r) => r.name), ["上周", "上上周"]);
  assert.deepEqual(ld.mainEntity.itemListElement.map((r) => r.url), [`${SITE}/weekly/2026-10-19`, `${SITE}/weekly/2026-10-12`]);
  assert.match(html, /<title>每周精选 · 夹夹<\/title>/);
});

test("an empty week and an empty list have an empty state, and the JSON-LD says zero items", async () => {
  const week = await (await worker.fetch(req("/weekly/2026-10-19"), env(database([{ list: "[]" }])))).text();
  assert.ok(week.includes(EMPTY_WEEK_TEXT));
  assert.equal(ldOf(week).mainEntity.numberOfItems, 0);
  assert.deepEqual(ldOf(week).mainEntity.itemListElement, []);
  const list = await worker.fetch(req("/weekly"), env(database()));
  assert.equal(list.status, 200);
  const html = await list.text();
  assert.ok(html.includes(EMPTY_LIST_TEXT));
  assert.equal(ldOf(html).mainEntity.numberOfItems, 0);
});

test("the render-time scan drops anything shaped like an account, group number or mailbox", async () => {
  const db = database([{
    title: "本周值得看",
    intro: "联系 person@example.com 或加群号 123456789",
    list: items(
      { title: "含邮箱 a.b@example.com 的条目", summary: "x", url: QA },
      { title: "正常条目", summary: "作者 QQ：80861001 说可以", url: QA },
      { title: "正常条目二", summary: "编号 ８０８６１００１２ 全角", url: QA },
      { title: "数字之间有空格", summary: "8086 1001 22", url: ENTRY },
      { title: "留下的条目", summary: "端口 8080 和 0.5 的比例", url: ENTRY },
    ),
  }]);
  const html = await (await worker.fetch(req("/weekly/2026-10-19"), env(db))).text();
  const visible = html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/href="[^"]*"/g, "");
  assert.doesNotMatch(visible, /example\.com|80861001|８０８６１００１２|8086 1001|123456789/);
  assert.match(html, /留下的条目/);
  assert.match(html, /8080/, "short technical numbers stay");
  for (const text of texts(ldOf(html))) assert.equal(hasForbiddenIdentity(text), false, text);
});

test("a row the scan cannot clean never renders: unsafe title is a missing week, bad sources are dropped", async () => {
  const unsafe = database([{ week: "2026-10-19", title: "编号 abc80861001 精选" }, { week: "2026-10-12", list: items({ title: "外链", summary: "x", url: "https://evil.example/x" }, { title: "查询", summary: "x", url: "/qa/0123abcd-x?id=1" }, { title: "好的", summary: "x", url: QA }) }]);
  const e = env(unsafe);
  assert.equal((await worker.fetch(req("/weekly/2026-10-19"), e)).status, 404);
  // A number the redaction removes leaves a clean title, which is shown without it.
  put(unsafe, { week: "2026-10-26", title: "加 QQ 80861001 看精选" });
  const redacted = await (await worker.fetch(req("/weekly/2026-10-26"), e)).text();
  assert.equal(redacted.includes("80861001"), false);
  assert.match(redacted, /看精选/);
  const weeks = ((await (await worker.fetch(req("/api/public/weekly-picks"), e)).json()) as { items: { week: string }[] }).items.map(i => i.week);
  assert.deepEqual(weeks.filter(w => w !== "2026-10-26"), ["2026-10-12"]);
  const html = await (await worker.fetch(req("/weekly/2026-10-12"), e)).text();
  assert.doesNotMatch(html, /evil\.example|\?id=1/);
  assert.match(html, /好的/);
});

test("markup in stored text is escaped, in the page and in the JSON-LD script", async () => {
  const db = database([{ title: "</title><script>alert(1)</script>", intro: "<b>x</b> & \"y\"", list: items({ title: "</script><img src=x>", summary: "a < b", url: QA }) }]);
  const html = await (await worker.fetch(req("/weekly/2026-10-19"), env(db))).text();
  assert.doesNotMatch(html, /<script>alert|<img src=x>|<b>x<\/b>/);
  assert.equal((html.match(/<script type="application\/ld\+json">/g) ?? []).length, 1);
  assert.equal(ldOf(html).name, "</title><script>alert(1)</script>");
  assert.equal(jsonLdScript({ a: "</script> " }).includes("</script> "), false);
});

test("bad week and bad query are refused; the table missing is an empty list, not 503", async () => {
  const e = env(database([{}]));
  assert.equal((await worker.fetch(req("/weekly/2026-02-30"), e)).status, 404);
  assert.equal((await worker.fetch(req("/weekly/abc"), e)).status, 404);
  assert.equal((await worker.fetch(req("/api/public/weekly-picks?week=2026-02-30"), e)).status, 400);
  assert.equal((await worker.fetch(req("/api/public/weekly-picks?week=2026-10-19&x=1"), e)).status, 400);
  const bare = env(new DatabaseSync(":memory:"));
  assert.equal((await worker.fetch(req("/api/public/weekly-picks"), bare)).status, 200, "no weekly_picks table (0060 not applied) is an empty list, not 503");
  const page = await worker.fetch(req("/weekly"), bare);
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes(EMPTY_LIST_TEXT), "no table yet: the list page shows the empty state");
});

function sitemapDispatch(e: never) {
  return async (request: Request) => {
    if (new URL(request.url).pathname === '/api/public/weekly-picks') return dispatchEdgeRoute(request, e);
    return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

test("sitemap lists the weekly pages only when the group is on the Worker", async () => {
  const db = database([{ week: "2026-10-12" }, { week: "2026-10-19" }, { week: "2026-10-05", status: "pending" }]);
  const onEnv = env(db, { EDGE_ROUTES: "public-weekly" });
  const on = await (await worker.fetch(req("/sitemap.xml"), onEnv, undefined, { dispatch: sitemapDispatch(onEnv) })).text();
  for (const loc of ["/weekly", "/weekly/2026-10-19", "/weekly/2026-10-12"]) assert.ok(on.includes(`<loc>${SITE}${loc}</loc>`), loc);
  assert.equal(on.includes("2026-10-05"), false);
  const offEnv = env(db, { EDGE_ROUTES: "" });
  const off = await (await worker.fetch(req("/sitemap.xml"), offEnv, undefined, { dispatch: sitemapDispatch(offEnv) })).text();
  assert.equal(off.includes("/weekly"), false);
});


test("impossible week dates are refused, not a 500: month 13 and month 00 are 404 on the page and 400 on the API", async () => {
  const e = env(database([{}]));
  for (const week of ["2026-13-45", "2026-13-01", "2026-00-10", "2026-10-00", "2026-10-32", "0000-00-00", "9999-99-99"]) {
    const page = await worker.fetch(req(`/weekly/${week}`), e);
    assert.equal(page.status, 404, week);
    const api = await worker.fetch(req(`/api/public/weekly-picks?week=${week}`), e);
    assert.equal(api.status, 400, week);
    assert.equal((await worker.fetch(req(`/api/public/weekly-picks?week=${week}`, { method: "HEAD" }), e)).status, 400, week);
  }
});

const LEAK = /138[.\s]?0013|１３８|13800138000|someone|example\.com|demo_user88|123 456/;

test("the redaction follows redactTerm: NFKC first, then separators between digits are ignored", async () => {
  // Made-up examples of each form the review named.
  const cases: [string, string][] = [
    ["dotted phone", "电话 138.0013.8000 随时"],
    ["fullwidth digits", "号码 １３８００１３８０００ 随时"],
    ["fullwidth at", "写信到 someone＠example.com 吧"],
    ["at / dot words", "写信到 someone at example dot com 吧"],
    ["bracketed at / dot", "写信到 someone[at]example[dot]com 吧"],
    ["Chinese at / dot", "写信到 someone 艾特 example 点 com 吧"],
    ["wechat id", "加微信号 demo_user88 聊聊"],
    ["wechat label with colon", "vx: demo_user88 聊聊"],
    ["spaced digits", "号码 123 456 78 随时"],
  ];
  for (const [name, text] of cases) {
    const db = database([{ list: items({ title: `${name}坏条目`, summary: text, url: QA }, { title: `${name}标题`, summary: "安全的摘要。", url: QA }, { title: "好条目", summary: "端口 8080，2026-10-20 的结果。", url: ENTRY }) }]);
    const html = await (await worker.fetch(req("/weekly/2026-10-19"), env(db))).text();
    const visible = html.replace(/<script[\s\S]*?<\/script>/g, "");
    // Either the redaction removed the identifier or the scan dropped the whole text; it never reaches the page.
    assert.doesNotMatch(visible, LEAK, name);
    assert.match(visible, /好条目/, name);
    assert.match(visible, /8080/, name);
    assert.match(visible, /2026-10-20/, name);
    // The same row is clean at the API exit, not only on the page.
    const api = JSON.stringify(await (await worker.fetch(req("/api/public/weekly-picks?week=2026-10-19"), env(db))).json());
    assert.doesNotMatch(api, LEAK, name);
  }
  // A title that carries one makes the week unavailable; an intro that carries one is left empty.
  const title = database([{ title: "联系 someone at example dot com" }]);
  assert.equal((await worker.fetch(req("/weekly/2026-10-19"), env(title))).status, 404);
  const intro = database([{ intro: "微信号 demo_user88" }]);
  const html = await (await worker.fetch(req("/weekly/2026-10-19"), env(intro))).text();
  assert.equal(html.includes("demo_user88"), false);
  assert.match(html, /RAG 切块怎么选/);
});

test("a nickname in the draft never reaches /weekly: it becomes the same pseudonym the public Q&A uses", async () => {
  const NICK = "阿狸同学"; // made up
  const db = database([{ title: `${NICK}问的切块`, intro: `${NICK}和别人聊了三条 RAG。`, list: items({ title: `${NICK}的评测集`, summary: `${NICK}建议从真实问题里抽样，没有任何“群友说”的提示。`, url: QA }, { title: "好条目", summary: "安全的摘要。", url: ENTRY }) }]);
  db.exec(`INSERT INTO dashboard_pseudonyms (hash, seq, nick) VALUES ('${"a".repeat(64)}', 7, '${NICK}');`);
  for (const path of ["/weekly/2026-10-19", "/weekly", "/api/public/weekly-picks?week=2026-10-19", "/api/public/weekly-picks"]) {
    const body = await (await worker.fetch(req(path), env(db))).text();
    assert.equal(body.includes(NICK), false, path);
  }
  const html = await (await worker.fetch(req("/weekly/2026-10-19"), env(db))).text();
  assert.match(html, /群友 ?\d+/, "the pseudonym stands in");
  assert.equal(JSON.stringify(ldOf(html)).includes(NICK), false);
  assert.match(html, /好条目/);
});

test("more identity forms: Chinese-numeral QQ numbers, an ideographic full stop as the dot, zero-width characters", async () => {
  const forms = ["我的QQ 一二三四五六七八九", "扣扣 幺三八零零幺三八零零零", "联系 someone@example。com 吧", "联系 someone@exam\u200bple.com 吧", "联系 some\u200bone@example.com 吧", "联系 someone＠example｡com 吧", "号码 1\u200b3\u200b8\u200b0\u200b0\u200b1\u200b3\u200b8\u200b0\u200b0\u200b0 随时", "联系 someone at example 。 com 吧"];
  for (const text of forms) {
    const db = database([{ list: items({ title: "坏条目", summary: text, url: QA }, { title: "好条目", summary: "端口 8080，2026-10-20 的结果。", url: ENTRY }) }]);
    const body = await (await worker.fetch(req("/weekly/2026-10-19"), env(db))).text();
    const api = JSON.stringify(await (await worker.fetch(req("/api/public/weekly-picks?week=2026-10-19"), env(db))).json());
    for (const out of [body.replace(/<script[\s\S]*?<\/script>/g, ""), api]) {
      assert.doesNotMatch(out.replace(/\u200b/g, ""), /someone|example(?:\.| *。| *｡)|一二三四五六七八九|幺三八|1380013/, text);
    }
    assert.match(body, /好条目/, text);
  }
  assert.equal(hasForbiddenIdentity("一二三四五"), true);
  assert.equal(hasForbiddenIdentity("第一二三名，三四个人"), false);
});

test("week=2026-02-30 is 400 on the API (GET and HEAD) and 404 on the page, with the shell body", async () => {
  const e = env(database([{}]));
  assert.equal((await worker.fetch(req("/api/public/weekly-picks?week=2026-02-30"), e)).status, 400);
  assert.equal((await worker.fetch(req("/api/public/weekly-picks?week=2026-02-30", { method: "HEAD" }), e)).status, 400);
  assert.equal((await worker.fetch(req("/api/public/weekly-picks?week=2025-02-29"), e)).status, 400);
  assert.equal((await worker.fetch(req("/api/public/weekly-picks?week=2024-02-29"), e)).status, 404, "a real leap day with no row is missing, not invalid");
  assert.equal((await worker.fetch(req("/weekly/2026-02-30"), e)).status, 404);
});

test("a nickname that is not in the table is still replaced: page, meta, JSON-LD and API (quoted, mention, 同学)", async () => {
  const cases: [string, string][] = [
    ["群友“阿狸同学”说先固定长度。", "阿狸"],
    ["群友「阿狸同学」提到评测集。", "阿狸"],
    ["问了「阿狸同学」之后再看召回。", "阿狸"],
    ["@阿狸同学 说先固定长度。", "阿狸"],
    ["有人昵称叫“阿狸同学”，说先固定长度。", "阿狸"],
  ];
  for (const [text, name] of cases) {
    const db = database([{ title: `${text}`, intro: text, list: items({ title: text, summary: text, url: QA }, { title: "好条目", summary: "稳定的一条。", url: ENTRY }) }]);
    const body = await (await worker.fetch(req("/weekly/2026-10-19"), env(db))).text();
    const apiOne = JSON.stringify(await (await worker.fetch(req("/api/public/weekly-picks?week=2026-10-19"), env(db))).json());
    const apiList = JSON.stringify(await (await worker.fetch(req("/api/public/weekly-picks"), env(db))).json());
    const list = await (await worker.fetch(req("/weekly"), env(db))).text();
    for (const out of [body, apiOne, apiList, list]) assert.equal(out.includes(name), false, `${text} -> ${out.slice(0, 200)}`);
    assert.match(body, /群友\d/, text);
    assert.match(/<meta name="description" content="([^"]*)"/.exec(body)![1], /^[^阿]*$/);
    assert.match(body, /好条目/);
  }
});

test("a known nickname with spaces between its characters is replaced too", async () => {
  const NICK = "小周同学";
  const db = database([{ list: items({ title: "小 周 同 学 的看法", summary: "小　周同 学说先固定长度。", url: QA }, { title: "好条目", summary: "稳定。", url: ENTRY }) }]);
  db.exec(`INSERT INTO dashboard_pseudonyms (hash, seq, nick) VALUES ('${"b".repeat(64)}', 9, '${NICK}');`);
  const body = await (await worker.fetch(req("/weekly/2026-10-19"), env(db))).text();
  const api = JSON.stringify(await (await worker.fetch(req("/api/public/weekly-picks?week=2026-10-19"), env(db))).json());
  for (const out of [body, api]) assert.doesNotMatch(out, /小\s*周\s*同\s*学/);
  assert.match(body, /群友/);
});

test("four more email spellings are blocked on the page and the API, and a clean item next to them stays", async () => {
  const forms = ["写信到 fake.user (@) example.com 吧", "写信到 fake.user＠example点com 吧", "写信到 fake.user @ example . com 吧", "写信到 fake.user-at-example-dot-com 吧"];
  for (const text of forms) {
    assert.equal(hasForbiddenIdentity(text), true, text);
    const db = database([{ list: items({ title: "坏条目", summary: text, url: QA }, { title: "好条目", summary: "稳定。", url: ENTRY }) }]);
    const body = await (await worker.fetch(req("/weekly/2026-10-19"), env(db))).text();
    const api = JSON.stringify(await (await worker.fetch(req("/api/public/weekly-picks?week=2026-10-19"), env(db))).json());
    for (const out of [body, api]) assert.doesNotMatch(out, /fake.?user|example-dot|example\s*[.点]\s*com/i, text);
    assert.match(body, /好条目/, text);
  }
});

test("without migration 0060 the API is empty or 404, not 503, and the page is an empty list", async () => {
  const db = new DatabaseSync(':memory:');
  const e = env(db);
  const list = await worker.fetch(req("/api/public/weekly-picks"), e);
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), { items: [], total: 0 });
  assert.equal((await worker.fetch(req("/api/public/weekly-picks?week=2026-10-19"), e)).status, 404);
  assert.equal((await worker.fetch(req("/weekly/2026-10-19"), e)).status, 404);
  assert.equal((await worker.fetch(req("/weekly"), e)).status, 200);
});

test("the public-side identity check agrees with #1214's looksPrivate on the same spellings", async () => {
  const { looksPrivate } = await import('../src/knowledge-gaps.js');
  const { looksPrivate: copy } = await import('../gateway/lib/weekly-picks.js');
  const samples = ['fake.user (@) example.com', 'fake.user＠example点com', 'fake.user @ example . com', 'fake.user-at-example-dot-com', '艾特 张三', 'fake.user艾特example点com', '壹贰叁肆伍陆', '我的QQ 一二三四五六七八九', '138.0013.8000', '2026-10-19 的结果', '端口 8080', '普通的一句话'];
  for (const text of samples) assert.equal(copy(text), looksPrivate(text), text);
});

// ---- 人工发布确认：状态就是 0060 的 pending / published / withdrawn，管理员点发布才是 published ----
const TOKEN = 'a'.repeat(64);
const COOKIE = `qb_dash=${TOKEN}`;
const ROUTES = 'public-weekly,admin-session,admin-weekly-publish';
const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');
function adminDb(rows: Row[] = []) {
  const db = database(rows);
  db.exec('CREATE TABLE admin_sessions (token_hash TEXT PRIMARY KEY, expires_at TEXT NOT NULL) STRICT');
  db.prepare('INSERT INTO admin_sessions VALUES (?, ?)').run(hashOf(TOKEN), '2999-01-01T00:00:00.000Z');
  return db;
}
const adminEnv = (db: DatabaseSync, over: Record<string, unknown> = {}) => env(db, { EDGE_ROUTES: ROUTES, ENVIRONMENT: 'staging', ...over });
const admin = (p: string, body?: object, cookie: string | null = COOKIE) => req(p, body ? { method: 'POST', headers: { cookie: cookie ?? '', 'content-type': 'application/json' }, body: JSON.stringify(body) } : { headers: cookie ? { cookie } : {} });
const act = (e: never, body: object, cookie: string | null = COOKIE) => worker.fetch(admin('/api/admin/weekly-publish', body, cookie), e);
const publicWeeks = async (e: never) => ((await (await worker.fetch(req('/api/public/weekly-picks'), e)).json()) as { items: { week: string }[] }).items.map(i => i.week);
// The sitemap also asks for the topic, answer and Q&A lists over dispatch; empty lists are enough here.
async function sitemapOf(db: DatabaseSync) {
  const e = adminEnv(db);
  return (await worker.fetch(req('/sitemap.xml'), e, undefined, { dispatch: sitemapDispatch(e) })).text();
}
const UNPUBLISHED: Row = { week: '2026-10-19', status: 'pending' };

test('a pending row that nobody published is invisible everywhere: page, list, API, meta, JSON-LD, sitemap', async () => {
  const e = adminEnv(adminDb([{ ...UNPUBLISHED, title: '尚未发布的草稿标题' }]));
  assert.deepEqual(await publicWeeks(e), []);
  assert.equal((await worker.fetch(req('/api/public/weekly-picks?week=2026-10-19'), e)).status, 404);
  const page = await worker.fetch(req('/weekly/2026-10-19'), e);
  assert.equal(page.status, 404);
  const pageHtml = await page.text();
  assert.doesNotMatch(pageHtml, /尚未发布的草稿标题|RAG 切块怎么选|weekly-ssr/);
  const list = await (await worker.fetch(req('/weekly'), e)).text();
  assert.doesNotMatch(list, /尚未发布的草稿标题|2026-10-19|\/weekly\/2026/);
  assert.ok(list.includes(EMPTY_LIST_TEXT));
  assert.doesNotMatch(list, /尚未发布的草稿标题/);
  assert.equal(ldOf(list).mainEntity.numberOfItems, 0);
  const sitemap = await sitemapOf(adminDb([UNPUBLISHED]));
  assert.match(sitemap, /<urlset/, 'a real sitemap, not the unavailable fallback');
  assert.doesNotMatch(sitemap, /weekly/);
});

test('publish makes it public, withdraw hides it again, publishing again brings it back', async () => {
  const e = adminEnv(adminDb([UNPUBLISHED]));
  assert.deepEqual(await publicWeeks(e), []);
  const done = await act(e, { week: '2026-10-19', action: 'publish' });
  assert.equal(done.status, 200);
  assert.equal(((await done.json()) as { items: { state: string }[] }).items[0].state, 'published');
  assert.deepEqual(await publicWeeks(e), ['2026-10-19']);
  const page = await (await worker.fetch(req('/weekly/2026-10-19'), e)).text();
  assert.match(page, /RAG 切块怎么选/);

  const out = await act(e, { week: '2026-10-19', action: 'withdraw' });
  assert.equal(out.status, 200);
  assert.equal(((await out.json()) as { items: { state: string }[] }).items[0].state, 'withdrawn');
  assert.deepEqual(await publicWeeks(e), []);
  assert.equal((await worker.fetch(req('/weekly/2026-10-19'), e)).status, 404);
  assert.equal((await worker.fetch(req('/api/public/weekly-picks?week=2026-10-19'), e)).status, 404);
  assert.doesNotMatch(await (await worker.fetch(req('/weekly'), e)).text(), /RAG 切块怎么选|2026-10-19 –/);

  assert.equal((await act(e, { week: '2026-10-19', action: 'publish' })).status, 200);
  assert.deepEqual(await publicWeeks(e), ['2026-10-19']);
});

test('the sitemap lists a week only while it is published', async () => {
  const db = adminDb([UNPUBLISHED, { week: '2026-10-12' }]);
  const map = () => sitemapOf(db);
  const first = await map();
  assert.match(first, /weekly\/2026-10-12/);
  assert.doesNotMatch(first, /weekly\/2026-10-19/);
  db.prepare("UPDATE weekly_picks SET status = 'published' WHERE week = '2026-10-19'").run();
  assert.match(await map(), /weekly\/2026-10-19/);
});

test('only an admin can publish or withdraw: no cookie, a wrong cookie, an expired session and a cross-site POST all change nothing', async () => {
  const db = adminDb([UNPUBLISHED]);
  db.prepare('INSERT INTO admin_sessions VALUES (?, ?)').run(hashOf('b'.repeat(64)), '2000-01-01T00:00:00.000Z');
  const e = adminEnv(db);
  const body = { week: '2026-10-19', action: 'publish' };
  assert.equal((await act(e, body, null)).status, 401);
  assert.equal((await act(e, body, `qb_dash=${'c'.repeat(64)}`)).status, 401);
  assert.equal((await act(e, body, `qb_dash=${'b'.repeat(64)}`)).status, 401);
  const cross = await worker.fetch(new Request(`https://${HOST}/api/admin/weekly-publish`, { method: 'POST', headers: { cookie: COOKIE, origin: 'https://evil.example', 'content-type': 'application/json' }, body: JSON.stringify(body) }), e);
  assert.equal(cross.status, 403);
  assert.equal((await worker.fetch(admin('/api/admin/weekly-publish', undefined, null), e)).status, 401, 'the list and preview are admin-only too');
  assert.equal((await worker.fetch(admin('/api/admin/weekly-publish?week=2026-10-19', undefined, null), e)).status, 401);
  assert.deepEqual(await publicWeeks(e), []);
  assert.equal((db.prepare('SELECT status FROM weekly_picks').get() as { status: string }).status, 'pending');
  // Withdrawing is admin-only as well.
  await act(e, body);
  assert.equal((await act(e, { week: '2026-10-19', action: 'withdraw' }, null)).status, 401);
  assert.deepEqual(await publicWeeks(e), ['2026-10-19']);
});

test('publish and withdraw only move weekly_picks.status: the draft is untouched and no identity is stored', async () => {
  const db = adminDb([UNPUBLISHED]);
  const e = adminEnv(db);
  const before = { ...(db.prepare('SELECT * FROM weekly_picks').get() as Record<string, unknown>) };
  await act(e, { week: '2026-10-19', action: 'publish' }, COOKIE);
  const row = db.prepare('SELECT * FROM weekly_picks').get() as Record<string, unknown>;
  assert.deepEqual({ ...row, status: 'pending' }, before, 'only status changed');
  assert.equal(row.status, 'published');
  assert.ok(!JSON.stringify(row).includes(TOKEN));
  await act(e, { week: '2026-10-19', action: 'withdraw' });
  assert.equal((db.prepare('SELECT status FROM weekly_picks').get() as { status: string }).status, 'withdrawn');
  assert.equal((await act(e, { week: '2026-10-19', action: 'withdraw' })).status, 409, 'already withdrawn');
  assert.equal((await act(e, { week: '2026-10-19', action: 'publish' })).status, 200, 'withdrawn can be published again');
  assert.equal((await act(e, { week: '2026-10-19', action: 'publish' })).status, 409, 'already public');
});

test('pending and withdrawn never reach any public surface, even with a clean draft; only published does', async () => {
  const db = adminDb([
    { week: '2026-10-05', status: 'pending', title: '待审草稿标题' },
    { week: '2026-10-12', status: 'withdrawn', title: '已撤回标题' },
    { week: '2026-10-19', status: 'published', title: '已发布标题' },
  ]);
  const e = adminEnv(db);
  assert.deepEqual(await publicWeeks(e), ['2026-10-19']);
  for (const week of ['2026-10-05', '2026-10-12']) {
    assert.equal((await worker.fetch(req(`/api/public/weekly-picks?week=${week}`), e)).status, 404, week);
    const page = await worker.fetch(req(`/weekly/${week}`), e);
    assert.equal(page.status, 404, week);
    assert.doesNotMatch(await page.text(), /待审草稿标题|已撤回标题|weekly-ssr|application\/ld\+json/);
  }
  const list = await (await worker.fetch(req('/weekly'), e)).text();
  assert.match(list, /已发布标题/);
  assert.doesNotMatch(list, /待审草稿标题|已撤回标题|2026-10-05|2026-10-12/);
  assert.doesNotMatch(JSON.stringify(ldOf(list)), /待审草稿标题|已撤回标题/);
  const api = await (await worker.fetch(req('/api/public/weekly-picks'), e)).text();
  assert.doesNotMatch(api, /待审草稿标题|已撤回标题/);
  const map = await sitemapOf(db);
  assert.match(map, /weekly\/2026-10-19/);
  assert.doesNotMatch(map, /weekly\/2026-10-05|weekly\/2026-10-12/);
  // The generator rewriting a withdrawn week puts it back to pending, which is still not public.
  db.prepare("UPDATE weekly_picks SET status = 'pending' WHERE week = '2026-10-12'").run();
  assert.deepEqual(await publicWeeks(e), ['2026-10-19']);
});

test('the admin preview is exactly what the public page will show, nickname fallback included', async () => {
  const draft = { title: '“阿狸同学”问的切块', intro: '群友“某某某”和 @小明 聊了三条 RAG。', list: items({ title: '叫“阿狸”的人的评测集', summary: '群友“某某某”建议从真实问题里抽样。', url: QA }, { title: '好条目', summary: '稳定的一条。', url: ENTRY }, { title: '第三条', summary: '另一条。', url: QA }) };
  const db = adminDb([{ ...UNPUBLISHED, ...draft }]);
  const e = adminEnv(db);
  const preview = (await (await worker.fetch(admin('/api/admin/weekly-publish?week=2026-10-19'), e)).json() as { items: { preview: { title: string; intro: string; items: unknown[] }; publishable: boolean }[] }).items[0];
  assert.equal(preview.publishable, true);
  const shown = JSON.stringify(preview.preview);
  assert.match(shown, /群友1/);
  assert.doesNotMatch(shown, /阿狸|某某某|小明/);
  await act(e, { week: '2026-10-19', action: 'publish' });
  const pub = ((await (await worker.fetch(req('/api/public/weekly-picks?week=2026-10-19'), e)).json()) as { items: object[] }).items[0];
  assert.deepEqual(preview.preview, pub, 'same view, field for field');
  // The rendered page is built from that same view.
  const html = await (await worker.fetch(req('/weekly/2026-10-19'), e)).text();
  for (const item of preview.preview.items as { title: string }[]) assert.ok(html.includes(item.title), item.title);
  assert.doesNotMatch(html, /阿狸|某某某|小明/);
  assert.equal(ldOf(html).name, preview.preview.title);
});

test('a draft that fails the scan has no preview and cannot be published', async () => {
  const db = adminDb([{ ...UNPUBLISHED, title: '编号 abc80861001 精选' }]);
  const e = adminEnv(db);
  const got = (await (await worker.fetch(admin('/api/admin/weekly-publish?week=2026-10-19'), e)).json() as { items: { publishable: boolean; preview?: unknown }[] }).items[0];
  assert.equal(got.publishable, false);
  assert.equal('preview' in got, false);
  assert.equal((await act(e, { week: '2026-10-19', action: 'publish' })).status, 422);
  assert.deepEqual(await publicWeeks(e), []);
});

test('the admin list shows every week with its status and no preview body; a short week cannot be published', async () => {
  const db = adminDb([UNPUBLISHED, { week: '2026-10-12' }, { week: '2026-10-05', status: 'pending', picks: 1 }]);
  const e = adminEnv(db);
  const list = (await (await worker.fetch(admin('/api/admin/weekly-publish'), e)).json()) as { items: { week: string; state: string; preview?: unknown; }[]; total: number };
  assert.deepEqual(list.items.map(i => [i.week, i.state]), [['2026-10-19', 'pending'], ['2026-10-12', 'published'], ['2026-10-05', 'pending']]);
  assert.equal(list.items.some(i => 'preview' in i), false);
  assert.equal((await act(e, { week: '2026-10-05', action: 'publish' })).status, 422, 'fewer than 3 picks');
  assert.equal((await act(e, { week: '2026-09-28', action: 'publish' })).status, 404);
  assert.deepEqual(await publicWeeks(e), ['2026-10-12']);
  assert.equal((await act(e, { week: '2026-13-45', action: 'publish' })).status, 400);
  assert.equal((await act(e, { week: '2026-10-19', action: 'delete' })).status, 400);
  assert.equal((await act(e, { week: '2026-10-19', action: 'withdraw' })).status, 409, 'nothing to withdraw while pending');
});

test('publishing the version the admin did not see is refused, and a regenerated withdrawn week stays hidden', async () => {
  const db = adminDb([UNPUBLISHED]);
  const e = adminEnv(db);
  db.prepare("UPDATE weekly_picks SET generated_at = '2026-10-27T05:00:00.000Z' WHERE week = '2026-10-19'").run();
  assert.equal((await act(e, { week: '2026-10-19', action: 'publish', generatedAt: '2026-10-26T01:00:00.000Z' })).status, 409);
  assert.deepEqual(await publicWeeks(e), []);
  assert.equal((await act(e, { week: '2026-10-19', action: 'publish', generatedAt: '2026-10-27T05:00:00.000Z' })).status, 200);
  assert.deepEqual(await publicWeeks(e), ['2026-10-19']);
});

test('without 0060 nothing is public, and the admin group is off unless listed', async () => {
  const bare = new DatabaseSync(':memory:');
  bare.exec(SCHEMA.replace(WEEKLY_PICKS, ''));
  const e = env(bare);
  assert.deepEqual(await publicWeeks(e), []);
  assert.equal((await worker.fetch(req('/weekly/2026-10-19'), e)).status, 404);
  const off = await worker.fetch(admin('/api/admin/weekly-publish'), adminEnv(adminDb([UNPUBLISHED]), { EDGE_ROUTES: 'public-weekly,admin-session' }));
  assert.notEqual(off.status, 200, 'answered by the origin (a mock here), not by this Worker');
});

test('the publish handler answers 404 outside staging, even for an admin with the group listed, and changes nothing', async () => {
  for (const environment of [undefined, 'production', 'preview']) {
    const db = adminDb([UNPUBLISHED]);
    const e = adminEnv(db, { ENVIRONMENT: environment });
    assert.equal((await worker.fetch(admin('/api/admin/weekly-publish'), e)).status, 404);
    assert.equal((await act(e, { week: '2026-10-19', action: 'publish' })).status, 404);
    assert.equal((db.prepare('SELECT status FROM weekly_picks').get() as { status: string }).status, 'pending');
  }
});

test('picks=3 but no candidate is a public Q&A path: preview has 0 items, publishable is false, publish is 422 and the status stays pending', async () => {
  const bad = items(
    { title: '外部链接', summary: '不是公开问答。', url: 'https://example.invalid/x' },
    { title: '带查询参数', summary: '不是规范地址。', url: `${QA}?id=1` },
    { title: '其他路径', summary: '不是问答。', url: '/admin/secret' },
  );
  const db = adminDb([{ ...UNPUBLISHED, list: bad, picks: 3 }]);
  const e = adminEnv(db);
  const got = (await (await worker.fetch(admin('/api/admin/weekly-publish?week=2026-10-19'), e)).json() as { items: { publishable: boolean; preview?: { items: unknown[] } }[] }).items[0];
  assert.equal(got.preview?.items.length, 0);
  assert.equal(got.publishable, false);
  const list = (await (await worker.fetch(admin('/api/admin/weekly-publish'), e)).json() as { items: { publishable: boolean }[] }).items[0];
  assert.equal(list.publishable, false);
  assert.equal((await act(e, { week: '2026-10-19', action: 'publish' })).status, 422);
  assert.deepEqual(await publicWeeks(e), []);
  assert.equal((db.prepare("SELECT status FROM weekly_picks WHERE week = '2026-10-19'").get() as { status: string }).status, 'pending');
});

test('only 2 of 3 candidates are public paths: the preview has 2 items and cannot be published', async () => {
  const two = items({ title: 'A', summary: 'a', url: QA }, { title: 'B', summary: 'b', url: ENTRY }, { title: 'C', summary: 'c', url: '/nope' });
  const e = adminEnv(adminDb([{ ...UNPUBLISHED, list: two, picks: 3 }]));
  assert.equal((await act(e, { week: '2026-10-19', action: 'publish' })).status, 422);
});

test('a year range such as 2020-2024 stays in the public page; account shapes next to it are still removed', async () => {
  const db = database([{ title: '2020-2024 年的变化', list: items({ title: '2020-2024 年回顾', summary: '2020-2024 年里 QQ号 1234-5678 的人。', url: QA }, { title: 'b', url: ENTRY }, { title: 'c', url: QA }) }]);
  const body = await (await worker.fetch(req('/api/public/weekly-picks?week=2026-10-19'), env(db))).text();
  assert.match(body, /2020-2024 年的变化/);
  assert.match(body, /2020-2024 年回顾/);
  assert.match(body, /2020-2024 年里/);
  assert.doesNotMatch(body, /1234-5678/);
  assert.doesNotMatch(body, /"title":" 年/);
});
