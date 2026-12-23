// /mcp 介绍页（#1188）：GET 是带服务端正文的外壳（应用脚本保留，应用接管后渲染站内的 /mcp 页），POST 的行为不变；staging 带 noindex；sitemap 收录。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import worker from "../worker/index.js";
import { PLANS, MCP_MINUTE_LIMIT } from "../worker/mcp-quota.js";
import { MCP_CLIENTS, agentSetupPrompt, mcpInstallLinks, mcpLlmsLines, mcpMarkdown, mcpToolSummaries, renderMcpIntro } from "../lib/mcp-intro.js";
import TOOLS from "../vendor/jiajia-mcp/tools.json" with { type: "json" };
import { MCP_PAGE } from "../lib/mcp-guide.js";
import { MCP_PRIVACY_NOTES } from "../lib/mcp-privacy-notes.js";
import { entryArticle, entryDocument, qaArticle } from "../lib/qa-document.js";
import { serveEntryPage } from "../worker/entry-page.js";
import { buildSitemap } from "../worker/sitemap.js";

const HOST = "qq.example";
const SITE = "https://jiajia.example";
const SHELL = `<!doctype html><html><head><title>generic</title><meta name="description" content="g" /></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`;
const assets = { fetch: async (r) => new URL(r.url).pathname === "/index.html" ? new Response(SHELL, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }) : new Response("missing", { status: 404 }) };
const env = (over = {}) => ({ GATEWAY_KEY: "k", UPSTREAM_ORIGIN: "https://origin.example", ALLOWED_HOSTS: HOST, PUBLIC_SITE_URL: `${SITE}/`, MCP_ENABLED: "1", ASSETS: assets, ...over });
const req = (method, init = {}) => new Request(`https://${HOST}/mcp`, { method, ...init });
const SSE = { accept: "text/event-stream" };
const BROWSER = { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" };

test("GET /mcp: server-rendered body and JSON-LD, and the app scripts kept like the other public pages", async () => {
  const res = await worker.fetch(req("GET", { headers: BROWSER }), env());
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /^text\/html/);
  assert.match(res.headers.get("Vary") ?? "", /\bAccept\b/);
  assert.equal(res.headers.get("X-Robots-Tag"), null, "a public page in production is indexable");
  assert.doesNotMatch(res.headers.get("Cache-Control") ?? "", /no-store/);
  const html = await res.text();
  assert.match(html, /<title>[^<]*夹夹 MCP/);
  assert.match(html, new RegExp(`<link rel="canonical" href="${SITE}/mcp"`));
  assert.match(html, /<h1[^>]*>接入夹夹 MCP<\/h1>/);
  assert.ok(html.includes('<script type="module" src="/src/main.tsx"></script>'), "the app takes over and renders the styled /mcp page");
  assert.match(html, /<div id="root"><article id="mcp-ssr"/, "the article is in #root, where the app reads it back (ssr-body.ts)");
  const ld = /<script type="application\/ld\+json">([^<]*)<\/script>/.exec(html);
  assert.equal(JSON.parse(ld[1]).about.codeRepository, undefined);
  for (const part of ["需要登录", "没有匿名", "Claude Code", "Cursor", "Codex", "Claude 网页版", "ChatGPT", "目前免费，额度可能调整", "隐私与权限"]) assert.ok(html.includes(part), part);
  assert.match(html, /overflow-x:auto/, "code blocks scroll instead of widening the page");
});

test("GET /mcp: the same bytes for every User-Agent", async () => {
  const get = async (ua) => (await worker.fetch(req("GET", { headers: { ...BROWSER, ...(ua ? { "user-agent": ua } : {}) } }), env())).text();
  const [a, b, c] = await Promise.all([get(), get("Googlebot/2.1"), get("GPTBot/1.0")]);
  assert.equal(a, b);
  assert.equal(a, c);
});

test("GET /mcp: HEAD answers 200 without a body; staging is noindex", async () => {
  const head = await worker.fetch(req("HEAD"), env());
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  const staging = await worker.fetch(req("GET"), env({ ROBOTS_NOINDEX: "1" }));
  assert.equal(staging.headers.get("X-Robots-Tag"), "noindex, nofollow");
  assert.match(await staging.text(), /<meta name="robots" content="noindex, nofollow"/);
});

test("GET /mcp with Accept: text/event-stream is still the endpoint: 405 Allow: POST, never the page", async () => {
  for (const accept of ["text/event-stream", "application/json, text/event-stream", "TEXT/EVENT-STREAM"]) {
    for (const method of ["GET", "HEAD"]) {
      const res = await worker.fetch(req(method, { headers: { accept } }), env());
      assert.equal(res.status, 405, `${method} ${accept}`);
      assert.equal(res.headers.get("Allow"), "POST");
      assert.doesNotMatch(res.headers.get("content-type") ?? "", /text\/html/);
      assert.equal(res.headers.get("Cache-Control"), "no-store");
      assert.equal(res.headers.get("X-Robots-Tag"), "noindex");
      assert.match(res.headers.get("Vary") ?? "", /\bAccept\b/, "the same URL answers differently by Accept");
    }
  }
});

test("GET /mcp with Accept: text/html, */* or no Accept is the page", async () => {
  for (const headers of [{ accept: "text/html" }, { accept: "*/*" }, {}]) {
    const res = await worker.fetch(req("GET", { headers }), env());
    assert.equal(res.status, 200, JSON.stringify(headers));
    assert.match(await res.text(), /<h1[^>]*>接入夹夹 MCP<\/h1>/);
  }
});

test("the page is off where the endpoint is off, and on unknown hosts", async () => {
  // Off, GET /mcp answers as on main before the page: the endpoint's 404, per request and never indexed.
  for (const headers of [BROWSER, SSE]) {
    const off = await worker.fetch(req("GET", { headers }), env({ MCP_ENABLED: "0" }));
    assert.equal(off.status, 404);
    assert.equal(off.headers.get("Cache-Control"), "no-store");
    assert.equal(off.headers.get("X-Robots-Tag"), "noindex");
  }
  const other = await worker.fetch(new Request("https://other.example/mcp"), env());
  assert.notEqual(other.status, 200);
});

test("POST /mcp is unchanged: still the endpoint, per request and never indexed", async () => {
  const res = await worker.fetch(req("POST", { headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" }), env());
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  assert.equal(res.headers.get("X-Robots-Tag"), "noindex");
  const put = await worker.fetch(req("PUT", { body: "{}" }), env());
  assert.equal(put.status, 405);
  assert.equal(put.headers.get("Cache-Control"), "no-store");
});

test("the numbers come from the quota constants", async () => {
  const html = renderMcpIntro(SHELL, { origin: SITE });
  assert.match(html, new RegExp(`每分钟 ${MCP_MINUTE_LIMIT} 次、每天 ${PLANS.free.daily} 次`));
  assert.match(MCP_PAGE.quota.over, /分钟额度用完，等这一分钟结束再试/);
  assert.match(MCP_PAGE.quota.over, /每天的额度用完，要等到第二天/);
  assert.match(MCP_PAGE.quota.over, /不是等一会儿/);
  assert.match(MCP_PAGE.quota.over, /不要换个说法立刻重试/);
  assert.match(MCP_PAGE.quota.over, /账号设置/);
  assert.doesNotMatch(MCP_PAGE.quota.over, /至少等一会儿/);
  assert.doesNotMatch(MCP_PAGE.quota.over, /\d/, "the over-limit sentence does not copy the quota numbers");
  assert.ok(html.includes(MCP_PAGE.quota.over));
  assert.equal(MCP_MINUTE_LIMIT, 60);
});

test("every client has steps; key examples are placeholders, and no contact or secret shapes", () => {
  assert.deepEqual(MCP_CLIENTS.map((c) => c.id), ["claude-code", "cursor", "codex", "claude-web", "chatgpt"]);
  const html = renderMcpIntro(SHELL, { origin: SITE });
  assert.ok(html.includes("&lt;你的 key&gt;"));
  assert.ok(html.includes(`${SITE}/mcp`));
  assert.doesNotMatch(html, /jj_[A-Za-z0-9_-]{8,}|jjo_|@[a-z0-9-]+\.[a-z]{2,}|\b[1-9]\d{7,10}\b/);
});

test("answer pages end with the entry to /mcp only where /mcp is on", () => {
  const entry = { title: "标题", conclusion: "结论", points: [], sourceIds: [] };
  assert.match(qaArticle("怎么切块", "答案正文", { mcp: true }), /<a href="\/mcp">[^<]*接入夹夹 MCP<\/a>/);
  assert.match(entryArticle(entry, { mcp: true }), /<a href="\/mcp">[^<]*接入夹夹 MCP<\/a>/);
  assert.doesNotMatch(qaArticle("怎么切块", "答案正文"), /href="\/mcp"/, "off by default");
  assert.doesNotMatch(entryArticle(entry), /href="\/mcp"/);
  assert.doesNotMatch(entryDocument(entry, `${SITE}/a/x`, false).article, /href="\/mcp"/);
  assert.match(entryDocument(entry, `${SITE}/a/x`, false, undefined, { mcp: true }).article, /href="\/mcp"/);
});

test("served answer pages follow MCP_ENABLED", async () => {
  const id = "e1", path = `/a/${id}`;
  const item = { id, title: "标题", conclusion: "结论", points: [], sourceIds: [], path };
  const page = async (mcp) => (await serveEntryPage(new Request(`https://${HOST}${path}`), {
    load: async () => Response.json({ items: [item] }),
    shell: async () => new Response(SHELL, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
    origin: SITE, noindex: false, mcp,
  })).text();
  assert.match(await page(true), /href="\/mcp"/);
  assert.doesNotMatch(await page(false), /href="\/mcp"/);
  assert.doesNotMatch(await page(undefined), /href="\/mcp"/);
});

test("the sitemap lists /mcp only where the endpoint is on", async () => {
  const load = async (path) => path.startsWith("/api/public/topics") ? Response.json({ items: [] })
    : path.startsWith("/api/public/") && /entries|conversations/.test(path) ? Response.json({ items: [], total: 0, page: 1 }) : new Response("no", { status: 404 });
  const on = await (await buildSitemap("/sitemap.xml", SITE, load, { mcp: true })).text();
  const off = await (await buildSitemap("/sitemap.xml", SITE, load)).text();
  assert.ok(on.includes(`<loc>${SITE}/mcp</loc>`));
  assert.ok(!off.includes("/mcp"));
});

test("llms.txt lines: endpoint, login, docs, every contract tool, and the read flow", () => {
  const lines = mcpLlmsLines(SITE).join("\n");
  assert.match(lines, /^## MCP/);
  assert.ok(lines.includes(`${SITE}/mcp`));
  assert.ok(lines.includes(`${SITE}/mcp.md`));
  assert.match(lines, /需要登录/);
  assert.doesNotMatch(lines, /github\.com\/Joye-Co\/jiajia-mcp/);
  assert.match(lines, /\[协议文档\]\(https:\/\/jiajia\.example\/mcp#docs\)/);
  assert.equal(lines.includes("github.com/Joye-Co/jiajia-mcp"), false);
  assert.ok(lines.includes("/.well-known/agent-skills/index.json"));
  assert.match(lines, /不替代上面的 MCP 连接/);
  assert.deepEqual([...lines.matchAll(/\/mcp#([a-z]+)\)/g)].map((m) => m[1]), ["docs", "clients", "quota", "privacy"]);
  const listed = [...lines.matchAll(/^- `([a-z0-9_]+)`：(.+)$/gm)];
  assert.deepEqual(listed.map((m) => m[1]), TOOLS.tools.map((t) => t.name), "adding or removing a tool in tools.json changes this list");
  assert.deepEqual(listed.map((m) => m[2]), TOOLS.tools.map((t) => t.title));
  assert.deepEqual(mcpToolSummaries(), TOOLS.tools.map((t) => ({ name: t.name, title: t.title })));
  assert.match(lines, /^工具：$/m);
  assert.match(lines, /先用 `search` 找摘要，再用对应的 `get_\*` 读全文，引用时带上结果里的 `url`/);
  const empty = mcpLlmsLines(SITE, { noInterviews: true }).join("\n");
  assert.match(empty, /^- `get_interview`：读取面经全文。目前还没有公开面经，找面试经验请先用 `search`。$/m);
  const emptyListed = [...empty.matchAll(/^- `([a-z0-9_]+)`：(.+)$/gm)];
  assert.deepEqual(emptyListed.map((m) => m[1]), TOOLS.tools.map((t) => t.name));
  assert.deepEqual(
    emptyListed.map((m) => m[2]),
    TOOLS.tools.map((t) => t.name === "get_interview" ? `${t.title}。目前还没有公开面经，找面试经验请先用 \`search\`。` : t.title),
  );
});

const MD_ACCEPT = { accept: "text/markdown" };

function articleLetters(html) {
  const article = /<article[^>]*>([\s\S]*)<\/article>/.exec(html)[1];
  return article
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, "\"")
    .replace(/[`*]/g, "")
    .replace(/\s+/g, "");
}

function markdownLetters(md) {
  return md.split("\n").slice(1).join("\n")
    .replace(/```/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^- /gm, "")
    .replace(/[`*#]/g, "")
    .replace(/\s+/g, "");
}

test("GET /mcp.md and Accept: text/markdown match the HTML article; four User-Agents are identical", async () => {
  const html = renderMcpIntro(SHELL, { origin: SITE });
  assert.match(html, /<link rel="alternate" type="text\/markdown" href="https:\/\/jiajia\.example\/mcp\.md" \/>/);
  const viaAccept = await worker.fetch(req("GET", { headers: MD_ACCEPT }), env());
  const viaSuffix = await worker.fetch(new Request(`https://${HOST}/mcp.md`), env());
  assert.equal(viaAccept.status, 200);
  assert.equal(viaSuffix.status, 200);
  assert.equal(viaAccept.headers.get("content-type"), "text/markdown; charset=utf-8");
  assert.equal(viaSuffix.headers.get("content-type"), "text/markdown; charset=utf-8");
  assert.match(viaAccept.headers.get("vary") ?? "", /\bAccept\b/);
  assert.equal(viaAccept.headers.get("link"), `<${SITE}/mcp>; rel="canonical"`);
  assert.equal(viaAccept.headers.get("x-robots-tag"), null);
  const acceptBody = await viaAccept.text();
  const suffixBody = await viaSuffix.text();
  assert.equal(acceptBody, suffixBody);
  assert.equal(acceptBody.split("\n")[0], `${SITE}/mcp`);
  assert.equal(markdownLetters(acceptBody), articleLetters(html));
  assert.match(acceptBody, new RegExp(`每分钟 ${MCP_MINUTE_LIMIT} 次、每天 ${PLANS.free.daily} 次`));
  const agents = ["Mozilla/5.0", "GPTBot/1.1", "ClaudeBot/1.0", "Googlebot/2.1"];
  const bodies = [];
  for (const ua of agents) {
    bodies.push(await (await worker.fetch(req("GET", { headers: { ...MD_ACCEPT, "user-agent": ua } }), env())).text());
    bodies.push(await (await worker.fetch(new Request(`https://${HOST}/mcp.md`, { headers: { "user-agent": ua } }), env())).text());
  }
  assert.equal(new Set(bodies).size, 1);
});

test("Markdown /mcp is 404 when MCP is off, and an event-stream still never gets Markdown", async () => {
  for (const request of [req("GET", { headers: MD_ACCEPT }), new Request(`https://${HOST}/mcp.md`)]) {
    const off = await worker.fetch(request, env({ MCP_ENABLED: "0" }));
    assert.equal(off.status, 404, request.url);
    assert.doesNotMatch(await off.text(), /接入夹夹 MCP|每分钟/);
  }
  const suffix = await worker.fetch(new Request(`https://${HOST}/mcp.md`), env({ MCP_ENABLED: "0" }));
  assert.match(suffix.headers.get("content-type") ?? "", /^text\/plain/);
  const mixed = await worker.fetch(req("GET", { headers: { accept: "text/markdown, text/event-stream" } }), env());
  assert.equal(mixed.status, 405);
  assert.equal(mixed.headers.get("Allow"), "POST");
  assert.doesNotMatch(mixed.headers.get("content-type") ?? "", /markdown|html/);
});

test("llms.txt and /mcp.md do not link the private jiajia-mcp repository", async () => {
  const banned = "github.com/Joye-Co/jiajia-mcp";
  const previous = globalThis.fetch;
  globalThis.fetch = async () => new Response("down", { status: 502 });
  let llms; let md;
  try {
    llms = await (await worker.fetch(new Request(`https://${HOST}/llms.txt`), env())).text();
    md = await (await worker.fetch(new Request(`https://${HOST}/mcp.md`), env())).text();
  } finally { globalThis.fetch = previous; }
  assert.equal(llms.includes(banned), false, "llms.txt");
  assert.equal(md.includes(banned), false, "mcp.md");
  const html = await (await worker.fetch(req("GET", { headers: { accept: "text/html" } }), env())).text();
  assert.equal(html.includes(banned), false, "html");
  assert.match(llms, /\[协议文档\]\(https:\/\/jiajia\.example\/mcp#docs\)/);
  assert.deepEqual([...llms.matchAll(/\/mcp#([a-z]+)\)/g)].map((m) => m[1]), ["docs", "clients", "quota", "privacy"]);
  for (const id of ["clients", "quota", "privacy"]) {
    assert.ok(md.includes(`${SITE}/mcp#${id}`), `md ${id}`);
    assert.match(html, new RegExp(`id="${id}"`), `page #${id}`);
    assert.match(html, new RegExp(`href="/mcp#${id}"`), `page link #${id}`);
  }
  assert.match(html, /id="docs"/);
  assert.equal(md.includes("#docs"), false, "the article uses docs.links; #docs is the section and the llms 协议文档 link");
});

test("Markdown /mcp: HEAD has no body; a query redirects; staging is noindex", async () => {
  const head = await worker.fetch(new Request(`https://${HOST}/mcp.md`, { method: "HEAD" }), env());
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-type"), "text/markdown; charset=utf-8");
  assert.equal(await head.text(), "");
  const query = await worker.fetch(new Request(`https://${HOST}/mcp.md?utm=x`), env());
  assert.equal(query.status, 301);
  assert.equal(query.headers.get("location"), "/mcp.md");
  const staging = await worker.fetch(new Request(`https://${HOST}/mcp.md`), env({ ROBOTS_NOINDEX: "1" }));
  assert.equal(staging.status, 200);
  assert.equal(staging.headers.get("x-robots-tag"), "noindex, nofollow");
  const other = await worker.fetch(new Request("https://other.example/mcp.md"), env());
  assert.equal(other.status, 404);
});

test("the article is written from the shared copy the app page also reads (lib/mcp-guide.js)", () => {
  const html = renderMcpIntro(SHELL, { origin: SITE });
  const { what, login, clients, quota, privacy, docs } = MCP_PAGE;
  for (const part of [MCP_PAGE.lead, what.title, what.text, login.title, login.text, login.action.label, clients.title, clients.note, quota.title, quota.rule, quota.over, quota.note, privacy.title, docs.title, docs.text, ...docs.links.map((item) => item.label)]) {
    assert.ok(html.includes(part), part);
  }
  // 隐私与权限是 #1538 定稿的说明（lib/mcp-privacy-notes.js）加上这一页的两条；工具名的反引号写成 <code>。
  const plain = html.replace(/<[^>]+>/g, "");
  for (const n of privacy.items) assert.ok(plain.includes(`${n.label}：${n.text.replaceAll("`", "")}`), n.key);
  for (const n of MCP_PRIVACY_NOTES) assert.ok(privacy.items.includes(n), `${n.key} comes from the shared note`);
  assert.ok(html.includes("<code>ask</code>"));
  assert.ok(html.includes(`<title>${MCP_PAGE.title}</title>`));
});

test("the intro page carries the .mcp.json snippet (#1611)", () => {
  const html = renderMcpIntro(SHELL, { origin: SITE });
  const cc = MCP_CLIENTS.find((c) => c.id === "claude-code");
  assert.ok(html.includes(".mcp.json"));
  const parsed = JSON.parse(cc.alt.code.replaceAll("{url}", `${SITE}/mcp`));
  assert.equal(parsed.mcpServers.jiajia.headers.Authorization, "Bearer ${JIAJIA_MCP_KEY}");
  assert.ok(html.includes("JIAJIA_MCP_KEY"));
});

test("公开输出不出现私有仓库地址：介绍页、JSON-LD、llms.txt 的协议文档都只链本页 (#1611)", () => {
  const banned = "github.com/Joye-Co/jiajia-mcp";
  const html = renderMcpIntro(SHELL, { origin: SITE });
  const ld = JSON.parse(/<script type="application\/ld\+json">([^<]*)<\/script>/.exec(html)[1]);
  const lines = mcpLlmsLines(SITE).join("\n");
  assert.equal(html.includes(banned), false, "介绍页");
  assert.equal(JSON.stringify(ld).includes(banned), false, "JSON-LD");
  assert.equal(ld.about.codeRepository, undefined);
  assert.equal(lines.includes(banned), false, "llms.txt");
  assert.match(html, /id="docs"/);
  assert.match(html, /href="\/mcp#clients"/);
  assert.match(html, /href="\/mcp#quota"/);
  assert.match(html, /href="\/mcp#privacy"/);
  assert.match(lines, /\[协议文档\]\(https:\/\/jiajia\.example\/mcp#docs\)/);
  assert.equal(html.includes("打开 GitHub 仓库"), false);
});

test("授权页的化名说法不再把「不足 4 个字符」说成一律不换 (#1611)", async () => {
  const { MCP_CONSENT_COPY } = await import("../worker/mcp-consent-copy.js");
  assert.equal(MCP_CONSENT_COPY.read.includes("一律换成化名"), false);
  assert.equal(MCP_CONSENT_COPY.read.includes("不足 4 个字符或是常见英文词的昵称不换"), false);
  assert.match(MCP_CONSENT_COPY.read, /不含英文和数字、两个字及以上的中文昵称会换/);
});

test("deeplink 一键安装、Agent 自配置 Prompt 与首次试跑从 mcp-guide 导出，且不含硬编码私人域名 (#18)", () => {
  const endpoint = "https://kb.example/mcp";
  const links = mcpInstallLinks(endpoint);
  assert.deepEqual(links.map((item) => item.id), ["cursor", "vscode", "vscode-insiders", "lm-studio"]);

  const cursor = links.find((item) => item.id === "cursor");
  assert.ok(cursor.href.startsWith("cursor://anysphere.cursor-deeplink/mcp/install?name=jiajia&config="));
  const cursorConfig = JSON.parse(Buffer.from(decodeURIComponent(new URL(cursor.href).searchParams.get("config")), "base64").toString("utf8"));
  assert.equal(cursorConfig.url, endpoint);
  assert.equal(cursorConfig.headers.Authorization, "Bearer ${env:JIAJIA_MCP_KEY}");

  const vscode = links.find((item) => item.id === "vscode");
  assert.ok(vscode.href.startsWith("vscode:mcp/install?"));
  const vscodeConfig = JSON.parse(decodeURIComponent(vscode.href.slice("vscode:mcp/install?".length)));
  assert.deepEqual(vscodeConfig, { name: "jiajia", type: "http", url: endpoint });

  const insiders = links.find((item) => item.id === "vscode-insiders");
  assert.ok(insiders.href.startsWith("vscode-insiders:mcp/install?"));

  const lm = links.find((item) => item.id === "lm-studio");
  assert.ok(lm.href.startsWith("lmstudio://add_mcp?name=jiajia&config="));
  const lmConfig = JSON.parse(Buffer.from(decodeURIComponent(new URL(lm.href).searchParams.get("config")), "base64").toString("utf8"));
  assert.equal(lmConfig.url, endpoint);
  assert.equal(lmConfig.headers.Authorization, "Bearer <你的 key>");

  const prompt = agentSetupPrompt(endpoint);
  assert.ok(prompt.includes(endpoint));
  assert.ok(prompt.includes("https://kb.example/.well-known/agent-skills/jiajia/SKILL.md"));
  assert.ok(prompt.includes("JIAJIA_MCP_KEY"));
  assert.match(prompt, /严禁向我索要明文 key/);

  const html = renderMcpIntro(SHELL, { origin: "https://kb.example" });
  const md = mcpMarkdown(endpoint);
  for (const out of [html, md]) {
    assert.ok(out.includes(MCP_PAGE.quickStart.title));
    assert.ok(out.includes(MCP_PAGE.quickStart.installTitle));
    assert.ok(out.includes(MCP_PAGE.quickStart.promptTitle));
    assert.ok(out.includes(MCP_PAGE.firstRun.title));
    assert.ok(out.includes(MCP_PAGE.firstRun.prompt));
    assert.ok(out.includes("cursor://anysphere.cursor-deeplink/mcp/install"));
    assert.ok(out.includes("vscode:mcp/install?"));
    assert.doesNotMatch(out, /jiajia\.fun/i, "never hardcode a specific production domain");
  }
});
