// 切片 4（#1367）：/about、/picks、/trends、/reports、/interviews 的服务端输出。离线，合成数据。
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/index.js";

const HOST = "qq.example";
const SHELL = `<!doctype html><html><head>
<meta name="description" content="generic" />
<meta property="og:type" content="website" />
<meta property="og:title" content="generic title" />
<meta property="og:description" content="generic desc" />
<title>generic title</title>
</head><body><div id="root"></div></body></html>`;
const assets = { fetch: async (r) => new URL(r.url).pathname === "/index.html" ? new Response(SHELL, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }) : new Response("missing", { status: 404 }) };
const env = (over = {}) => ({ ALLOWED_HOSTS: HOST, PUBLIC_SITE_URL: "https://jiajia.example/", ASSETS: assets, ...over });
const UUID = "0f1e2d3c-4b5a-4968-8776-655443322110";
const UAS = ["Mozilla/5.0 (X11; Linux x86_64) Chrome/130", "GPTBot/1.2", "ClaudeBot/1.0", "Googlebot/2.1"];

const DATA = {
  "/api/public/meta": { enabled: true, deletionNotice: "删除请联系管理员 person@example.com 或 QQ 80861001", join: { text: "加群 123456789" } },
  "/api/public/entries": { items: [
    { id: UUID, path: `/a/${UUID}-rag`, title: "RAG <b>切块</b> 邮箱 a@b.co", conclusion: "先固定长度，QQ号 80861001。", featured: true },
    { id: "split-agents", path: "/a/split-agents", title: "不推荐", conclusion: "x", featured: false },
    { id: "bad", path: "/entries?id=x", title: "路径不对", conclusion: "x", featured: true },
  ], total: 3, page: 1, pageSize: 50 },
  "/api/public/stats": { totalUser: 1200, totalBot: 800, activeSpeakers: 42, dailyTrend: Array.from({ length: 20 }, (_, i) => ({ date: `2026-10-${String(i + 1).padStart(2, "0")}`, user: i + 1, bot: 1 })) },
  "/api/public/reports": { items: [
    { id: "w1", publicId: "weekly-2026-10-20-2026-10-26", kind: "weekly", date: "2026-10-26", from: "2026-10-20", to: "2026-10-26", content: "# 周报\n- 内容 **粗** [链接](https://x.example/p) 邮箱 w@x.io", digest: { overview: "本周聊了 <script>alert(1)</script> 切块与召回，联系 13800138000", items: [{ sourceId: "s1", title: "切块怎么做", reason: "适合先看 邮箱 w@x.io", discussionUrl: "/qa/abcd1234-cache" }] } },
    { id: "w2", publicId: "weekly-2026-10-13-2026-10-19", kind: "weekly", date: "2026-10-19", from: "2026-10-13", to: "2026-10-19", content: "## 小标题\n正文第二周" },
  ], total: 2, page: 1, pageSize: 15 },
  "/api/public/interviews": { items: [
    { id: "iv1", title: "某厂 agent 一面", company: "示例公司", role: "后端", round: "一面", date: "2026-10-20", questions: ["讲讲 RAG，邮箱 q@z.cn", "第二题"], reverseQuestions: [], experience: [] },
  ], total: 1 },
};
const EMPTY = {
  "/api/public/entries": { items: [{ id: "x", path: "/a/x", title: "t", conclusion: "c", featured: false }], total: 1 },
  "/api/public/stats": { totalUser: 0, totalBot: 0, activeSpeakers: 0, dailyTrend: [] },
  "/api/public/reports": { items: [], total: 0 },
  "/api/public/interviews": { items: [], total: 0 },
};

async function visit(path, { data = DATA, init = {}, envOver = {}, status = 200, fail = false, hang = false, byId } = {}) {
  const calls = [];
  const dispatch = async (request) => {
    const u = new URL(request.url);
    calls.push(u.pathname + u.search);
    if (fail) throw new Error("down");
    if (hang) return new Promise(() => {});
    if (byId && u.searchParams.has("id")) {
      const hit = byId[u.searchParams.get("id")];
      return hit ? new Response(JSON.stringify({ items: [hit], total: 1, page: 1, pageSize: 1 }), { status: 200, headers: { "content-type": "application/json" } }) : new Response(JSON.stringify({ error: "内容暂不可用" }), { status: 404, headers: { "content-type": "application/json" } });
    }
    const body = data[u.pathname];
    if (!body) return new Response("no", { status: 500 });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  const res = await worker.fetch(new Request(`https://${HOST}${path}`, init), env(envOver), undefined, { dispatch });
  return { res, html: await res.text(), calls };
}

const h1s = (html) => html.match(/<h1[ >]/g)?.length ?? 0;
const canonical = (html) => /<link rel="canonical" href="([^"]+)"/.exec(html)?.[1];
const title = (html) => /<title>([^<]*)<\/title>/.exec(html)?.[1];
const description = (html) => /<meta name="description" content="([^"]*)"/.exec(html)?.[1];
const FORBIDDEN = /[\w.+-]+@[\w-]+\.[\w.]+|\d{5,}|<script|<b>/;

const PAGES = [
  ["/about", "关于夹夹 · 夹夹", "关于夹夹"],
  ["/picks", "推荐 · 夹夹", "推荐"],
  ["/trends", "讨论趋势 · 夹夹", "讨论趋势"],
  ["/reports", "周报 · 夹夹", "周报"],
  ["/interviews", "面经 · 夹夹", "面经"],
];

for (const [path, expectTitle, h1] of PAGES) {
  test(`${path}: own title, description, canonical, one h1 and body; no contacts or 5+ digit numbers`, async () => {
    const { res, html } = await visit(path);
    assert.equal(res.status, 200);
    assert.equal(title(html), expectTitle);
    assert.ok(description(html) && description(html) !== "generic", "own description");
    assert.equal(canonical(html), `https://jiajia.example${path}`);
    assert.equal(h1s(html), 1);
    assert.match(html, new RegExp(`<h1[^>]*>${h1}</h1>`));
    assert.match(html, /<meta property="og:title"/);
    assert.ok((html.match(/<a href="\//g) ?? []).length >= 5, "internal links");
    // 地址里的 uuid 有长数字，不算正文；只查可见文字和属性外的内容。
    const body = html.slice(html.indexOf('<div id="root">')).replace(/href="[^"]*"/g, "");
    assert.doesNotMatch(body, FORBIDDEN);
    assert.doesNotMatch(description(html), FORBIDDEN);
    assert.doesNotMatch(html, /noindex/);
  });

  test(`${path}: four user agents get byte-identical HTML`, async () => {
    const out = [];
    for (const ua of UAS) out.push((await visit(path, { init: { headers: { "user-agent": ua } } })).html);
    assert.equal(new Set(out).size, 1);
  });

  test(`${path}: a failed, hanging or 5xx read is the plain shell with 200`, async () => {
    if (path === "/about") return; // 正文固定，meta 读不到只回退默认说明，下面单独测
    for (const opts of [{ fail: true }, { status: 503 }, { hang: true }]) {
      const { res, html } = await visit(path, opts);
      assert.equal(res.status, 200);
      assert.equal(html, SHELL);
    }
  });

  test(`${path}: staging keeps noindex; HEAD and POST are not rendered`, async () => {
    const staging = await visit(path, { envOver: { ROBOTS_NOINDEX: "1" } });
    assert.match(staging.html, /<meta name="robots" content="noindex, nofollow" \/>/);
    assert.equal(staging.res.headers.get("x-robots-tag"), "noindex, nofollow");
    const head = await visit(path, { init: { method: "HEAD" } });
    assert.equal(head.res.status, 200);
    assert.doesNotMatch(head.html, /-ssr/, "HEAD gets the shell, not a rendered page");
    assert.equal((await visit(path, { init: { method: "POST", body: "{}" } })).res.status, 405);
  });
}

test("/about: fixed body, meta notice used and redacted, join text never written, falls back when meta is down", async () => {
  const { html, calls } = await visit("/about");
  assert.deepEqual(calls, ["/api/public/meta"]);
  assert.match(html, /<h2>隐私说明<\/h2>/);
  assert.doesNotMatch(html, /加群|123456789/);
  const down = await visit("/about", { fail: true });
  assert.equal(down.res.status, 200);
  assert.match(down.html, /请在原 QQ 群联系群管理员/);
  assert.equal(h1s(down.html), 1);
});

test("/picks: only featured answers with a canonical /a/ path, escaped and redacted", async () => {
  const { html } = await visit("/picks");
  assert.match(html, new RegExp(`<a href="/a/${UUID}-rag">RAG &lt;b&gt;切块&lt;/b&gt; 邮箱</a>`));
  assert.doesNotMatch(html, /不推荐|路径不对/);
  assert.match(description(html), /管理员推荐的 1 条答案/);
});

test("/trends: totals and the latest 14 days, newest first", async () => {
  const { html } = await visit("/trends");
  assert.match(html, /群友提问与讨论：1200/);
  assert.match(html, /最近 14 天/);
  assert.equal((html.match(/<li>2026-10-/g) ?? []).length, 14);
  assert.ok(html.indexOf("2026-10-20：") < html.indexOf("2026-10-07："));
  assert.doesNotMatch(html, /2026-10-06：/);
});

test("/reports: weekly headings link to the report, summaries are plain text", async () => {
  const { html, calls } = await visit("/reports");
  assert.deepEqual(calls, ["/api/public/reports?page=1&pageSize=15&kind=weekly"]);
  assert.match(html, /<a href="\/reports\/weekly-2026-10-20-2026-10-26">周报 · 10-20 – 10-26<\/a>/);
  assert.match(html, /<a href="\/reports\/weekly-2026-10-13-2026-10-19">/);
  assert.match(html, /内容 粗 链接|本周聊了/);
  assert.doesNotMatch(html, /https:\/\/x\.example|\*\*/);
});

test("/interviews empty state names the group trigger, the privacy line, and the career topic (#1697)", async () => {
  const { html } = await visit("/interviews", { data: EMPTY });
  assert.match(html, /投稿公开面经：/);
  assert.match(html, /未知的信息不补写/);
  assert.match(html, /<a href="\/topics\/career-learning">求职与学习<\/a>/);
  assert.equal(h1s(html), 1);
});

test("/interviews: company, role, round and first question link to the interview", async () => {
  const { html } = await visit("/interviews");
  assert.match(html, /<a href="\/interviews\?id=iv1">某厂 agent 一面<\/a>/);
  assert.match(html, /示例公司 · 后端 · 一面 · 2026-10-20/);
  assert.match(html, /讲讲 RAG/);
  assert.match(description(html), /已公开 1 篇面经/);
});

test("empty lists: honest title and description, still one h1, no claim of content", async () => {
  const cases = [
    ["/picks", /还没有推荐的答案/],
    ["/trends", /还没有已公开的讨论记录/],
    ["/reports", /暂无已公开的周报/],
    ["/interviews", /暂无已公开的面经/],
  ];
  for (const [path, re] of cases) {
    const { res, html } = await visit(path, { data: EMPTY });
    assert.equal(res.status, 200, path);
    assert.match(description(html), re, path);
    assert.match(html, re, path);
    assert.equal(h1s(html), 1, path);
    assert.doesNotMatch(description(html), /已公开 \d|管理员推荐的 \d|最近的/, path);
  }
});

test("a body that is not the expected shape is the plain shell", async () => {
  const { res, html } = await visit("/reports", { data: { "/api/public/reports": { items: "x" } } });
  assert.equal(res.status, 200);
  assert.equal(html, SHELL);
});

// 面经的 ?id= 仍不输出详情（#1374）。报告改成规范地址（#1672），见下面单独的用例。
const DETAIL = { "/interviews": ["iv1", "/api/public/interviews"] };
const BY_ID = {
  w1: DATA["/api/public/reports"].items[0],
  "weekly-2026-10-20-2026-10-26": DATA["/api/public/reports"].items[0],
  iv1: DATA["/api/public/interviews"].items[0],
};
for (const [path, [good, api]] of Object.entries(DETAIL)) {
  test(`${path}?id=<existing>: not the list page (no list title, canonical or h1), plain shell with 200`, async () => {
    const { res, html, calls } = await visit(`${path}?id=${good}`, { byId: BY_ID });
    assert.equal(res.status, 200);
    assert.equal(html, SHELL, "client renders the detail");
    assert.doesNotMatch(html, /-ssr|rel="canonical"/);
    assert.deepEqual(calls, [`${api}?id=${good}`]);
  });
  test(`${path}?id=<missing>: 404 with the shell, never the list`, async () => {
    for (const q of ["nope", "", "%E4%B8%8D%E5%AD%98%E5%9C%A8"]) {
      const { res, html } = await visit(`${path}?id=${q}`, { byId: BY_ID });
      assert.equal(res.status, 404, q);
      assert.equal(html, SHELL);
    }
    const head = await visit(`${path}?id=nope`, { byId: BY_ID, init: { method: "HEAD" } });
    assert.equal(head.res.status, 404);
  });
  test(`${path}?id=: an empty items answer is a 404; an unreadable lookup is the shell with 200`, async () => {
    assert.equal((await visit(`${path}?id=x`, { data: { [api]: { items: [], total: 0 } } })).res.status, 404);
    for (const opts of [{ fail: true }, { status: 503 }, { hang: true }]) {
      const { res, html } = await visit(`${path}?id=x`, opts);
      assert.equal(res.status, 200);
      assert.equal(html, SHELL);
    }
  });
  test(`${path} without id still renders the list`, async () => {
    const { res, html } = await visit(path, { byId: BY_ID });
    assert.equal(res.status, 200);
    assert.match(html, /-ssr/);
  });
}

const WEEKLY = "/reports/weekly-2026-10-20-2026-10-26";
const WEEKLY_ID = "weekly-2026-10-20-2026-10-26";

test("/reports/<publicId>: the shell carries the report title, canonical, one h1 and redacted body", async () => {
  const { res, html, calls } = await visit(WEEKLY, { byId: BY_ID });
  assert.equal(res.status, 200);
  assert.equal(title(html), "周报 · 10-20 – 10-26 · 夹夹");
  assert.equal(canonical(html), `https://jiajia.example${WEEKLY}`);
  assert.equal(h1s(html), 1);
  assert.match(html, /<article id="report-ssr"/);
  assert.match(html, /<h1[^>]*>周报 · 10-20 – 10-26<\/h1>/);
  assert.match(html, /本周聊了/);
  assert.match(html, /href="\/qa\/abcd1234-cache"/);
  assert.match(html, /切块怎么做/);
  const body = html.slice(html.indexOf('<div id="root">')).replace(/href="[^"]*"/g, "");
  assert.doesNotMatch(body, FORBIDDEN);
  assert.doesNotMatch(description(html), FORBIDDEN);
  assert.deepEqual(calls, [`/api/public/reports?id=${WEEKLY_ID}`]);
});

test("/reports/<publicId>: four user agents get the same HTML; a report with no digest still shows its text", async () => {
  const out = [];
  for (const ua of UAS) out.push((await visit(WEEKLY, { byId: BY_ID, init: { headers: { "user-agent": ua } } })).html);
  assert.equal(new Set(out).size, 1);
  const daily = { id: "d1", kind: "daily", date: "2026-10-21", from: "2026-10-21", to: "2026-10-21", content: "今天讨论了缓存。\n\n邮箱 d@x.io 不要出现" };
  const plain = await visit("/reports/daily-2026-10-21", { byId: { "daily-2026-10-21": daily } });
  assert.equal(plain.res.status, 200);
  assert.match(plain.html, /<h1[^>]*>10 月 21 日 · 日报<\/h1>/);
  assert.match(plain.html, /今天讨论了缓存/);
  assert.doesNotMatch(plain.html, /d@x\.io/);
});

test("/reports/<publicId>: a missing report is the 404 shell; an unreadable lookup stays the 200 shell", async () => {
  const missing = await visit("/reports/weekly-1999-01-03-1999-01-09", { byId: BY_ID });
  assert.equal(missing.res.status, 404);
  assert.equal(missing.html, SHELL);
  assert.equal(missing.res.headers.get("x-robots-tag"), "noindex");
  const head = await visit("/reports/weekly-1999-01-03-1999-01-09", { byId: BY_ID, init: { method: "HEAD" } });
  assert.equal(head.res.status, 404);
  assert.doesNotMatch(head.html, /report-ssr/);
  for (const opts of [{ fail: true }, { status: 503 }, { hang: true }]) {
    const { res, html } = await visit(WEEKLY, opts);
    assert.equal(res.status, 200);
    assert.equal(html, SHELL);
  }
  const odd = await visit("/reports/nope");
  assert.equal(odd.res.status, 404);
  assert.equal(odd.html, "not found");
});

test("/reports?id= and /?view=reports&id= redirect to /reports/<publicId>", async () => {
  const hash = await visit("/reports?id=w1", { byId: BY_ID });
  assert.equal(hash.res.status, 301);
  assert.equal(hash.res.headers.get("location"), WEEKLY);
  assert.equal(hash.html, "");
  assert.deepEqual(hash.calls, ["/api/public/reports?id=w1"]);
  const direct = await visit(`/reports?id=${WEEKLY_ID}`);
  assert.equal(direct.res.status, 301);
  assert.equal(direct.res.headers.get("location"), WEEKLY);
  assert.deepEqual(direct.calls, []);
  const legacy = await visit(`/?view=reports&id=${WEEKLY_ID}`);
  assert.equal(legacy.res.status, 301);
  assert.equal(legacy.res.headers.get("location"), WEEKLY);
  const index = await visit(`/index.html?view=reports&id=${WEEKLY_ID}`, { init: { method: "HEAD" } });
  assert.equal(index.res.status, 301);
  assert.equal(index.res.headers.get("location"), WEEKLY);
  assert.equal(index.html, "");
  const gone = await visit("/reports?id=nope", { byId: BY_ID });
  assert.equal(gone.res.status, 404);
  assert.equal(gone.html, SHELL);
  const unreadable = await visit("/reports?id=w1", { fail: true });
  assert.equal(unreadable.res.status, 200);
  assert.equal(unreadable.html, SHELL);
});
