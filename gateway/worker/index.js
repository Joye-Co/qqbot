// Cloudflare Worker 网关（#207, #1742）：托管 public/ 下经过白名单校验的静态产物，并用 D1/R2 回答全部站点页面与 API。
// 环境变量（Worker 设置；wrangler.jsonc 用 keep_vars 保留控制台里的值）：
//   ALLOWED_HOSTS       必需。逗号分隔；只有这些 Host 能访问 API。没有默认值，未配置时 API 一律拒绝
//   ACCESS_TEAM_DOMAIN、ACCESS_AUD  可选，只给 staging。验证 Cloudflare Access 的 JWT，通过后把邮箱交给后台鉴权（#345）；
//                       页面外壳同时标记“公开请求也带 cookie”，否则 Access 会拦下公开接口（#360）
//   ROBOTS_NOINDEX      可选。"1" 时所有响应加 X-Robots-Tag: noindex, nofollow，robots.txt 全部禁止（staging，#282）
//   SUPPORT_BUCKET      R2 绑定。客服附件的上传、签名校验和读出都在这里（#537）。
//   SEARCH_LIMIT        可选，限流绑定（wrangler.jsonc）。GET /api/public/search 按客户端 IP 每分钟 30 次。
//   SESSION_BUCKET      R2 绑定。「我的问答」与会话日志所在 bucket。
//   GROUP_FILE_BUCKET   R2 绑定（生产 qqbot-group-files，staging qqbot-group-files-staging）。
//   AI_GATEWAY_BASE、AI_GATEWAY_TOKEN、AI_GATEWAY_MODEL  可选。边缘问夹夹调用模型时用。令牌是 secret，不写进 wrangler.jsonc
//   AGENT_LOG_BUCKET    R2 绑定。边缘问夹夹每一轮的完整记录写到这里（#541）。没有绑定就不记
//   RELEASE_ANNOUNCE_KEY 可选，secret。生产 bot 把云上群的更新提醒交给群 Worker 的内部接口（#869），经 GROUP_JOBS 转发；不设时这个接口不存在
//   EDGE_ROUTES         可选。逗号分隔的 canary/feature 路由组。见 worker/route-table.js
//   ROUTE_*             可选。某个 canary/feature 路由组的 origin 或 worker，压过 EDGE_ROUTES。不写进 wrangler.jsonc
//   SUBSCRIPTION_MAIL   可选。订阅邮件（#1035）：生产设 "1" 才发，任一环境设 "0" 停发；不设时只有 staging 发。见 worker/subscription-mail.js
//   MCP_ENABLED         可选。"1" 时打开 /mcp（#1186）：staging 在 wrangler.jsonc 里默认打开，生产由 Joye 在控制台显式打开
//   MCP_TRIAL_VERSIONS  可选。逗号分隔的 MCP 协议版本，在 jiajia-mcp 兼容清单之外先放开，只用于 staging 和本地联调；生产不设。见 worker/mcp.js
//   MCP_CLIENT_HASH_KEY secret，至少 32 个字符，只在控制台设，不复用登录的密钥。/mcp 额度和用量里的客户端标识是带它的账号 id 哈希；
//                       不设时 tools/call 一律返回 unavailable，不退回存原文。见 worker/mcp-quota.js
//   MCP_LIMIT           限流绑定（wrangler.jsonc）。粗过滤：limit 必须等于 worker/mcp-quota.js 的 MCP_MINUTE_LIMIT
//                       （精确计数在 D1 mcp_quota_minute，绑定缺失时失败关闭，#1558）；日额度在 D1 的 mcp_quota_daily，按账号档位（mcp-quota.js 的 PLANS）
//                       MCP_ENABLED 同一个开关也打开 OAuth 接入（#1297）：/.well-known/oauth-*、/oauth/*、/api/account/mcp-clients。见 worker/mcp-oauth.js
//                       以及 skill 发现（#1619）：/.well-known/agent-skills/。关着时这些都是 404。见 worker/agent-skills.js
import { limitPublicSearch } from "./search-limit.js";
import { dispatchEdgeRoute } from "./edge-routes.js";
import { routeMode } from "./route-table.js";
import { isSpaDocument } from "../lib/spa-routes.js";
import { ROBOTS, SITE_FILES } from "../lib/site-files.js";
import { buildSitemap, isSitemapPath } from "./sitemap.js";
import { withSiteJsonLd } from "./page-geo.js";
import { buildLlmsTxt } from "./llms.js";
import { cspWithUmami, umamiMark, umamiScript } from "../lib/umami.js";
import { QA_CANONICAL_PATH, legacyQaId, legacyQaPathId, parseQaPermalink } from "../lib/qa-permalink.js";
import { ENTRY_UNAVAILABLE_MARK, entryPageId, serveEntryPage } from "./entry-page.js";
import { withEdgeHtml } from "./html-edge-cache.js";
import { parseEntryPermalink } from "../lib/entry-permalink.js";
import { markdownRequest, prefersMarkdown, serveMarkdownPage } from "./page-markdown.js";
import { listPageRequest, serveListPage } from "./page-lists.js";
import { dropSearchRenderHeader, SEARCH_RENDER_HEADER, searchPageRequest, serveSearchPage } from "./page-search.js";
import { parseWeeklyPath, serveWeeklyPage } from "./weekly-page.js";
import { legacyReportId, redirectLegacyReport, REPORT_PAGE_PATHS, serveReportPermalink, serveReportsPage } from "./page-reports.js";
import { parseReportPath } from "../lib/report-permalink.js";
import { STATIC_PAGE_PATHS, serveStaticPage } from "./page-static.js";
import { legacyTopicLocation, parseTopicPage, serveTopicPage } from "./page-topics.js";
import { isLegacyKnowledgePath, redirectLegacyKnowledge } from "./legacy-knowledge.js";
import { RELEASE_ANNOUNCE_PATH } from "../../src/release-announcement-protocol.js";
import { subscriptionMailOn } from "./mail-switch.js";

const ROOT_FILES = new Set(["/robots.txt", ...SITE_FILES.map((name) => `/${name}`)]);
const HASHED_ASSET = /^\/assets\/[\w.-]+-[\w-]{8,}\.(?:js|css|woff2|svg)$/;
// 浏览器看到的是这里的 CSP，源站那份会被盖掉。font-src 的 data: 和 Insights 两个主机不要改成 * 或按协议放行。
const SECURITY = [
  ["Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"],
  ["X-Content-Type-Options", "nosniff"],
  ["X-Frame-Options", "DENY"],
  ["Referrer-Policy", "no-referrer"],
  ["Permissions-Policy", "camera=(), microphone=(), geolocation=()"],
  ["Strict-Transport-Security", "max-age=31536000; includeSubDomains"],
];
// #1528: OAuth discovery documents. handleOAuth sets their Cache-Control; the HTML catch-all must not replace it.
// 发现的缓存。
const OAUTH_METADATA_PATHS = new Set([
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
]);

/** Applied in order; later rules override earlier ones. */
export const HEADER_RULES = [
  { source: "/(.*)", match: () => true, headers: [["Cache-Control", "public, max-age=0, must-revalidate"], ...SECURITY] },
  { source: "/assets/:file([\\w.-]+-[\\w-]{8,}\\.(?:js|css|woff2|svg))", match: (p) => HASHED_ASSET.test(p), headers: [["Cache-Control", "public, max-age=31536000, immutable"]] },
  // #515: robots.txt lets crawlers fetch /api/public/ to render pages; the JSON itself is never indexed.
  { source: "/api/:path*", match: (p) => p === "/api" || p.startsWith("/api/"), headers: [["Cache-Control", "no-store"], ["X-Robots-Tag", "noindex"]] },
  // #1333: a digest page is for a signed-in account: never shared by a cache, never indexed.
  { source: "/digest/:key", match: (p) => p.startsWith("/digest/"), headers: [["Cache-Control", "private, no-store"], ["X-Robots-Tag", "noindex, nofollow"]] },
  // #1297: OAuth answers are per request; the authorization page and the token endpoints are never indexed.
  { source: "/oauth/:path*", match: (p) => p.startsWith("/oauth/"), headers: [["Cache-Control", "no-store"], ["X-Robots-Tag", "noindex"]] },
  // #1619: skill files are the same bytes for every client. The first rule's max-age=0 would undo the handler.
  { source: "/.well-known/agent-skills/:path*", match: (p) => p === "/.well-known/agent-skills" || p.startsWith("/.well-known/agent-skills/"), headers: [["Cache-Control", "public, max-age=300"]] },
  // #1186: MCP answers are per request and never indexed, like the API.
  // The introduction page (#1188) is a public page and skips this rule; every other /mcp answer (POST, the 405 to an SSE
  // GET, the 404 while MCP is off) stays per request and unindexed.
  { source: "/mcp", match: (p, { mcpPage = false } = {}) => p === "/mcp" && !mcpPage, headers: [["Cache-Control", "no-store"], ["X-Robots-Tag", "noindex"]] },
];

function checkApiHost(request, env) {
  const allowed = String(env.ALLOWED_HOSTS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!allowed.length) return text(503, "gateway not configured");
  if (!allowed.includes(new URL(request.url).hostname.toLowerCase())) return text(404, "not found");
  return undefined;
}

function withHeaders(response, pathname, context = {}) {
  const headers = new Headers(response.headers);
  // 元数据路径保留处理函数自己的 Cache-Control（200 是 max-age=300，关闭时的 404 是 no-store）。
  // 全站第一条规则是给 HTML 的 max-age=0，会把它盖掉；staging 上看到的就是这一层。的缓存。
  const metadataCache = OAUTH_METADATA_PATHS.has(pathname) ? headers.get("cache-control") : null;
  // #1695：答案页读不到时的 503 必须是 no-store。全站规则会把它盖成和正常页一样的 max-age=0，CDN 就按 URL 把空壳存下来。
  const entryUnavailable = headers.get(ENTRY_UNAVAILABLE_MARK) === "1";
  headers.delete(ENTRY_UNAVAILABLE_MARK);
  for (const rule of HEADER_RULES) if (rule.match(pathname, context)) for (const [k, v] of rule.headers) headers.set(k, v);
  if (metadataCache) headers.set("cache-control", metadataCache);
  if (entryUnavailable) {
    headers.set("cache-control", "no-store");
    headers.set("cdn-cache-control", "no-store");
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
const negotiated = (pathname) => !!(parseQaPermalink(pathname) || parseEntryPermalink(pathname));
const text = (status, body, extra = {}) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", ...extra } });

function httpsOrigin(raw) {
  const u = new URL(raw);
  if (u.protocol !== "https:" || u.username || u.password || u.pathname !== "/" || u.search || u.hash) throw new Error("origin");
  return u.origin;
}

// ── staging: Cloudflare Access as the admin login (#345) ──
// Only when ACCESS_TEAM_DOMAIN and ACCESS_AUD are set (the staging Worker). The Access JWT is
// verified here (RS256 against the team's published keys, aud, iss, exp) for admin-auth.js.
const b64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
const json = (bytes) => JSON.parse(new TextDecoder().decode(bytes));
let accessKeys = { team: "", at: 0, keys: [] };
async function accessKey(team, kid, certsFetch) {
  const fresh = accessKeys.team === team && Date.now() - accessKeys.at < 3600_000;
  let key = fresh ? accessKeys.keys.find((k) => k.kid === kid) : undefined;
  if (!key) {
    const res = await certsFetch(`https://${team}/cdn-cgi/access/certs`);
    if (!res.ok) return undefined;
    accessKeys = { team, at: Date.now(), keys: (await res.json()).keys ?? [] };
    key = accessKeys.keys.find((k) => k.kid === kid);
  }
  return key;
}
export async function accessEmail(request, env, certsFetch = fetch) {
  const team = String(env.ACCESS_TEAM_DOMAIN || "").toLowerCase(), aud = String(env.ACCESS_AUD || "");
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!team || !aud || !token || !/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(team)) return null;
  try {
    const [h, p, s] = token.split(".");
    const header = json(b64url(h)), payload = json(b64url(p));
    if (header.alg !== "RS256" || !header.kid) return null;
    const jwk = await accessKey(team, header.kid, certsFetch);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(s), new TextEncoder().encode(`${h}.${p}`)))) return null;
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audiences.includes(aud) || payload.iss !== `https://${team}` || !(payload.exp * 1000 > Date.now())) return null;
    return typeof payload.email === "string" && /^[^\s@]+@[^\s@]+$/.test(payload.email) ? payload.email : null;
  } catch { return null; }
}

// Legacy Q&A addresses (`/qa/<24位消息 id>`, `/?view=qa&id=` and the like) redirect to their canonical path from D1.
const SAFE_QA_LOCATION = QA_CANONICAL_PATH;

/**
 * Legacy Q&A addresses (`/qa/<24位消息 id>`, `/?view=qa&id=` and the like) resolved from D1.
 * Not found, hidden, or any failure: undefined, and the shell is served.
 */
async function qaProjectionRedirect(request, env) {
  if (!env.DB || !["GET", "HEAD"].includes(request.method)) return undefined;
  const url = new URL(request.url);
  const id = legacyQaId(url.pathname, url.search) ?? legacyQaPathId(url.pathname);
  if (!id) return undefined;
  try {
    const path = await (await import("./public-projection-route.js")).conversationPathFromD1(env, id);
    // A Q&A goes to its canonical /qa/ path. A standalone message goes to /discussions?id=<24位> (#1676).
    const discussion = /^\/discussions\?id=[a-f0-9]{24}$/.test(path ?? "");
    if (!path || (!SAFE_QA_LOCATION.test(path) && !discussion)) return undefined;
    // `/discussions?id=<full>` is already that address. Redirecting it would loop.
    const dest = new URL(path, url.origin);
    if (dest.pathname === url.pathname && dest.search === url.search) return undefined;
    return text(301, request.method === "HEAD" ? null : "", { Location: path });
  } catch (e) {
    console.error({ event: "qa_projection_redirect_failed", reason: String(e?.name || "Error") });
    return undefined;
  }
}

/**
 * #791: a `/qa/` address nobody has gets the same shell with status 404, so it is not a soft 404.
 * Only a JSON 404 counts as missing. A timeout, 5xx, 429 or any error keeps the 200 shell.
 */
const QA_MISSING_MS = 3_000;

async function qaMissing(request, env, id, dispatch = dispatchEdgeRoute) {
  const url = new URL(request.url);
  const controller = new AbortController();
  const internal = new Request(new URL(`/api/public/conversations?id=${id}`, url.origin), {
    method: "GET", signal: controller.signal,
    headers: { accept: "application/json", "cf-connecting-ip": request.headers.get("cf-connecting-ip") || "unknown" },
  });
  let timer;
  try {
    const res = await Promise.race([
      dispatch(internal, env),
      new Promise((resolve) => { timer = setTimeout(() => { controller.abort(); resolve(undefined); }, QA_MISSING_MS); }),
    ]);
    if (!res) return false;
    await res.body?.cancel?.();
    return res.status === 404 && /^application\/json\b/i.test(res.headers.get("content-type") ?? "");
  } catch { return false; }
  finally { clearTimeout(timer); }
}

async function serveShell(request, env, canonical) {
  const url = new URL(request.url);
  return serveStatic(new Request(new URL("/index.html", url.origin), { method: request.method }), env, canonical);
}

// #1002: /updates has its own shell, prerendered at build time with the release notes in it
// (dashboard-ui/release-notes.ts), so crawlers read them without running the app. A build without it gets index.html.
const PRERENDERED = new Map([["/updates", "/updates.html"]]);
const SHELLS = new Set(["/index.html", ...PRERENDERED.values()]);

export async function serveStatic(request, env, canonical) {
  const url = new URL(request.url);
  if (!["GET", "HEAD"].includes(request.method)) return text(405, "method not allowed");
  let asset;
  let notFound = false;
  if (isSpaDocument(url.pathname)) asset = PRERENDERED.get(url.pathname) ?? "/index.html";
  else if (ROOT_FILES.has(url.pathname) || HASHED_ASSET.test(url.pathname)) asset = url.pathname;
  // 未知路径返回 404，不回退成 HTML。
  // #1336, #1361: any other address opened in a browser gets the shell with a 404, so the page can show the one 404 page.
  // Other clients, files (a dot in the last segment) and /assets, /api/... keep plain text.
  else if (wantsPage(request, url.pathname)) { asset = "/index.html"; notFound = true; }
  else return text(404, "not found");
  const fetchAsset = (name) => env.ASSETS.fetch(new Request(new URL(name, url.origin), { method: request.method }));
  let res = await fetchAsset(asset);
  if (res.status !== 200 && asset !== "/index.html" && SHELLS.has(asset)) {
    await res.body?.cancel?.();
    asset = "/index.html";
    res = await fetchAsset(asset);
  }
  if (res.status !== 200) return text(404, "not found");
  const out = SHELLS.has(asset) && request.method === "GET" ? await decorateShell(res, env, canonical) : res;
  return notFound ? new Response(out.body, { status: 404, headers: out.headers }) : out;
}

// An Accept entry for text/html counts unless its q is 0 ("text/html;q=0" means "not HTML").
const wantsHtml = (request) => (request.headers.get("accept") ?? "").split(",").some((part) => {
  const [type, ...params] = part.split(";").map((piece) => piece.trim());
  if (type.toLowerCase() !== "text/html") return false;
  const q = params.map((param) => /^q=(.*)$/i.exec(param)?.[1]).find((value) => value !== undefined);
  return q === undefined || Number(q) > 0;
});
const NOT_A_PAGE = /^\/(?:api|oauth|mcp|assets|\.well-known)(?:\/|$)|\.[A-Za-z0-9]+$/;
const wantsPage = (request, pathname) => wantsHtml(request) && !NOT_A_PAGE.test(pathname);

/**
 * #1336: /topics/<folder>[/<sub>] is a shell for any well-formed name, so an unknown folder was a 200 soft 404.
 * The folder list decides, the way the page does (slug, else id). Only a list that was read and lacks the folder
 * counts; a failed or odd answer keeps the 200 shell, so a slow origin is never reported as missing.
 */
const TOPIC_FOLDER = /^\/topics\/([a-z0-9-]+)(?:\/([a-z0-9-]+))?$/;
const TOPIC_LOOKUP_TIMEOUT_MS = 1500;
const TOPIC_LIST_TTL_MS = 30_000;
// #1451: a read that failed or timed out is remembered this long, so a slow origin costs one wait, not one per page.
const TOPIC_UNAVAILABLE_TTL_MS = 8_000;
// Per isolate and env: the folder list a shell check last read, the read still in flight, and when a read last failed.
const topicLists = new WeakMap();
// The read is made as a fixed client, so opening a topic page never spends the visitor's own public-read quota.
const TOPIC_SHELL_CLIENT = "topic-shell";

function topicState(env) {
  const state = topicLists.get(env) ?? {};
  topicLists.set(env, state);
  return state;
}

function topicList(url, env, dispatch) {
  const state = topicState(env);
  if (state.items && Date.now() - state.at < TOPIC_LIST_TTL_MS) return Promise.resolve(state.items);
  if (state.failedAt !== undefined && Date.now() - state.failedAt < TOPIC_UNAVAILABLE_TTL_MS) return Promise.resolve(undefined);
  if (state.pending) return state.pending;
  const read = state.pending = (async () => {
    try {
      const res = await publicRead(url, env, TOPIC_SHELL_CLIENT, undefined, dispatch)("/api/public/topics");
      if (res.status !== 200) { await res.body?.cancel?.(); throw new Error("topics unavailable"); }
      const items = (await res.json())?.items;
      if (!Array.isArray(items)) throw new Error("topics unavailable");
      state.failedAt = undefined;
      if (items.length) { state.items = items; state.at = Date.now(); }
      return items;
    } catch { state.failedAt = Date.now(); return undefined; }
    finally { if (state.pending === read) state.pending = undefined; }
  })();
  return read;
}

// "missing": the list was read and lacks the folder (404). "unavailable": the read failed, timed out or is inside the
// failure window (#1451), so the plain 200 shell is served without asking again. "ok": the page may be rendered.
async function topicLookup(url, env, dispatch = dispatchEdgeRoute) {
  const m = TOPIC_FOLDER.exec(url.pathname);
  if (!m) return "ok";
  let timer;
  const items = await Promise.race([topicList(url, env, dispatch), new Promise((resolve) => { timer = setTimeout(resolve, TOPIC_LOOKUP_TIMEOUT_MS); })]);
  clearTimeout(timer);
  // Timed out: the next pages need not wait for it. The read is let go, not joined again: workerd cancels a subrequest
  // that outlives its request, so it may never settle. If it does land, it still stores its list and clears the window.
  const state = topicState(env);
  if (items === undefined && state.pending) { state.failedAt = Date.now(); state.pending = undefined; }
  if (items === undefined) return "unavailable";
  if (!items.length) return "ok";
  const topic = items.find((item) => (item?.slug ?? item?.id) === m[1]);
  if (!topic) return "missing";
  return m[2] && Array.isArray(topic.steps) && !topic.steps.some((step) => step?.slug === m[2]) ? "missing" : "ok";
}

const accessGated = (env) => Boolean(env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD);
const PUBLIC_CREDENTIALS_MARK = '<meta name="qqbot-public-credentials" content="same-origin">';

function siteOrigin(request, env) {
  if (env.PUBLIC_SITE_URL) {
    try { return httpsOrigin(env.PUBLIC_SITE_URL); }
    catch { /* 配错了就用这次请求的源 */ }
  }
  const url = new URL(request.url);
  return url.protocol === "https:" ? url.origin : "";
}

async function decorateShell(res, env, canonical) {
  const bits = [];
  if (typeof canonical === "string" && SAFE_QA_LOCATION.test(canonical)) bits.push(`<link rel="canonical" href="${canonical}" />`);
  if (accessGated(env)) bits.push(PUBLIC_CREDENTIALS_MARK);
  const mark = umamiMark(env);
  if (mark) bits.push(mark);
  if (!bits.length) return res;
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return new Response((await res.text()).replace("</head>", () => `${bits.join("")}</head>`), { status: res.status, headers });
}

/** staging (#282): nothing on it may be indexed or used for link previews, the card crawler included. */
const STAGING_ROBOTS = "User-agent: *\nDisallow: /\n";
const noindex = (env) => env.ROBOTS_NOINDEX === "1";

/** 正式站的 robots 规则不变（site-files.js），只在后面声明 sitemap（#514）。sitemap 必须是绝对地址，拿不到站点源就不写。 */
function robotsTxt(request, env) {
  if (noindex(env)) return STAGING_ROBOTS;
  const origin = siteOrigin(request, env);
  return origin ? `${ROBOTS}\nSitemap: ${origin}/sitemap.xml\n` : ROBOTS;
}

/**
 * #514: built from the same public APIs a visitor reads, so a group answered in the Worker reads D1 and a proxied
 * group reads the origin. Cached at the edge for an hour; a failed build is 503 and is not cached. Staging has none.
 */
const SITEMAP_CLIENT = "sitemap";

/** A public API read made by the Worker itself, the way a visitor without cookies would make it. */
function publicRead(url, env, client, extraHeaders, dispatch = dispatchEdgeRoute) {
  return async (path) => {
    const headers = { accept: "application/json", "cf-connecting-ip": client, ...extraHeaders };
    const internal = new Request(new URL(path, url.origin), { method: "GET", headers });
    return (await dispatch(internal, env)) ?? Response.json({ error: "not found" }, { status: 404 });
  };
}

/** The page and the links to it exist only where the endpoint is on and the host is one of ours; otherwise GET /mcp keeps its old answer. */
function mcpIntroOn(request, env) {
  if (env.MCP_ENABLED !== "1") return false;
  const hosts = String(env.ALLOWED_HOSTS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return hosts.includes(new URL(request.url).hostname.toLowerCase());
}

/**
 * #1188: GET /mcp is also the endpoint's SSE stream. A Streamable HTTP client opens it with `Accept: text/event-stream`
 * after initialize and must keep getting 405 (the spec's answer of a server that offers no stream there), not HTML it
 * would parse as SSE. Only a request that does not ask for an event stream (a browser, curl, a crawler) gets the page.
 * Accept: text/markdown that outranks text/html is the Markdown version of that page (#1621), still not the endpoint.
 */
export const wantsMcpPage = (request) => ["GET", "HEAD"].includes(request.method) && !/\btext\/event-stream\b/i.test(request.headers.get("accept") ?? "");

/** The shell with the page's article in #root and the app scripts kept, like the other public pages: crawlers and visitors
 * without JS read the article, and the app then renders the styled /mcp page from the same copy (lib/mcp-guide.js). */
async function serveMcpIntro(request, env) {
  const shell = await serveShell(request, env);
  if (shell.status !== 200) return shell;
  const headers = new Headers(shell.headers);
  headers.delete("content-length");
  if (request.method === "HEAD") return new Response(null, { status: 200, headers });
  const { renderMcpIntro } = await import("../lib/mcp-intro.js");
  return new Response(renderMcpIntro(await shell.text(), { origin: siteOrigin(request, env), noindex: noindex(env) }), { status: 200, headers });
}

async function serveLlmsTxt(request, env, url, dispatch = dispatchEdgeRoute) {
  if (!["GET", "HEAD"].includes(request.method)) return text(405, "method not allowed");
  const origin = siteOrigin(request, env);
  if (noindex(env) || !origin) return text(404, "not found");
  const body = await buildLlmsTxt(origin, publicRead(url, env, SITEMAP_CLIENT, undefined, dispatch), { mcp: env.MCP_ENABLED === "1" });
  return text(200, request.method === "HEAD" ? null : body, { "cache-control": "public, max-age=300" });
}

async function serveSitemap(request, env, dispatch = dispatchEdgeRoute) {
  if (!["GET", "HEAD"].includes(request.method)) return text(405, "method not allowed");
  const url = new URL(request.url);
  const origin = siteOrigin(request, env);
  if (noindex(env) || !origin) return text(404, "not found");
  const cache = globalThis.caches?.default;
  const key = new Request(new URL(url.pathname, url.origin), { method: "GET" });
  // 上一份成功的结果另存一周。这次生成失败时先给它，不让爬虫拿到 503。
  const staleKey = new Request(new URL(`${url.pathname}?stale=1`, url.origin), { method: "GET" });
  const head = (res) => request.method === "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res;
  const hit = await cache?.match(key).catch(() => undefined);
  if (hit) return head(hit);
  // 生成 sitemap 的这十几次读取不算在触发它的访客头上，公开限流按这个固定来源计。
  const res = await buildSitemap(url.pathname, origin, publicRead(url, env, SITEMAP_CLIENT, undefined, dispatch), { weekly: routeMode(env, "public-weekly") === "worker", mcp: env.MCP_ENABLED === "1" });
  if (!res) return text(404, "not found");
  if (res.status === 200 && cache) {
    await cache.put(key, res.clone()).catch(() => undefined);
    const keep = new Response(res.clone().body, res);
    keep.headers.set("cache-control", `public, max-age=${7 * 86400}`);
    await cache.put(staleKey, keep).catch(() => undefined);
  }
  if (res.status !== 200) {
    const stale = await cache?.match(staleKey).catch(() => undefined);
    if (stale) return head(new Response(stale.body, { status: 200, headers: { "content-type": stale.headers.get("content-type") || "application/xml; charset=utf-8" } }));
  }
  return head(res);
}

/**
 * #324: /api/auth/* answered from D1. The module is loaded only when used.
 */
async function accountsFromD1(request, env, pathname, ctx) {
  if (!pathname.startsWith("/api/auth/")) return undefined;
  return (await import("./accounts.js")).handleAuth(request, env, { waitUntil: waitUntilOf(ctx) });
}

/**
 * #326: /api/agent/chat, /api/agent/quota and /api/agent/threads answered from D1.
 */
async function webAgentFromD1(request, env, pathname, ctx) {
  // #1391: the CopilotKit runtime, behind its own switch (COPILOTKIT_AT_EDGE).
  if (env.COPILOTKIT_AT_EDGE === "1" && (pathname === "/api/agent/ag-ui/copilotkit" || pathname.startsWith("/api/agent/ag-ui/copilotkit/"))) return (await import("./copilot-runtime.js")).handleCopilotRuntime(request, env);
  const threads = pathname === "/api/agent/threads" || pathname.startsWith("/api/agent/threads/");
  if (pathname !== "/api/agent/chat" && pathname !== "/api/agent/quota" && pathname !== "/api/agent/feedback" && pathname !== "/api/agent/stop" && pathname !== "/api/agent/ag-ui" && !threads) return undefined;
  // The turn's Langfuse trace and a vote's score are sent after the response.
  return (await import("./web-agent.js")).handleAgent(request, env, { waitUntil: waitUntilOf(ctx) });
}

const waitUntilOf = (ctx) => (typeof ctx?.waitUntil === "function" ? ctx.waitUntil.bind(ctx) : undefined);

/**
 * #796: a known crawler's counted fetch is stored per day in D1 after the response. Nothing is read for other
 * visitors, the write never delays or changes the response, and a failure is dropped. See src/accounts/usage-stats.ts.
 */
export async function countCrawler(request, env, ctx, status) {
  const waitUntil = waitUntilOf(ctx);
  if (!waitUntil || !env.DB) return;
  const url = new URL(request.url);
  const { crawlOf, countCrawl } = await import("../../src/accounts/usage-stats.js");
  const crawl = crawlOf(request.headers.get("user-agent"), url.pathname, url.search, status, request.cf?.verifiedBotCategory);
  if (!crawl) return;
  const { d1Sql } = await import("../../src/db/sql.js");
  waitUntil(countCrawl(d1Sql(env.DB), crawl, Date.now()).catch((e) => console.error({ event: "crawler_count_failed", reason: String(e?.name || "Error") })));
}

export default {
  async fetch(request, env, ctx, deps = {}) {
    const url = new URL(request.url);
    const { pathname } = url;
    const dispatch = deps.dispatch ?? dispatchEdgeRoute;
    // #1188: whether /mcp is on here (the introduction page, the links to it), and whether this request gets the page.
    // #1621: the same page as Markdown (.md or Accept: text/markdown) is a markdownRequest; event-stream stays the endpoint.
    const mcpOn = mcpIntroOn(request, env);
    const mcpPage = pathname === "/mcp" && mcpOn && wantsMcpPage(request);
    const mdHit = markdownRequest(request);
    let res;
    // #869: a cloud group's release note from the production bot, forwarded to the group Worker. Unset key is 404.
    if (pathname === RELEASE_ANNOUNCE_PATH) res = await (await import("./release-announce.js")).handleReleaseAnnounce(request, env);
    // #1132: which commit and Worker version answered.
    else if (pathname === "/api/version" && ["GET", "HEAD"].includes(request.method)) res = await (await import("./version.js")).handleVersion(request, env);
    else if (pathname === "/api/internal" || pathname.startsWith("/api/internal/")) res = text(404, "not found");
    // #1186: MCP for users' own agents; since #1296 every request needs an account key or an OAuth token (#1297). Off unless MCP_ENABLED is "1"; see worker/mcp.js.
    // #1297: the OAuth endpoints and the metadata clients discover them by, and the account's list of authorized clients.
    // #1619: skill discovery lives directly on this Worker (/.well-known/ does not go through frontend routes).
    else if (pathname === "/.well-known/agent-skills" || pathname.startsWith("/.well-known/agent-skills/")) {
      res = await (await import("./agent-skills.js")).handleAgentSkills(request, env, ctx, mcpOn);
    }
    else if (pathname.startsWith("/.well-known/oauth-") || pathname.startsWith("/oauth/")) {
      const { handleOAuth, OAUTH_PATHS } = await import("./mcp-oauth.js");
      res = pathname.startsWith("/oauth/") && !OAUTH_PATHS.has(pathname) ? text(404, "not found") : await handleOAuth(request, env, {
        session: async () => (await import("./accounts.js")).sessionViewer(request, env, { waitUntil: waitUntilOf(ctx) }),
      });
    }
    else if (pathname === "/api/account/mcp-clients" || pathname.startsWith("/api/account/mcp-clients/")) {
      res = await (await import("./mcp-clients-route.js")).handleMcpClients(request, env, {
        session: async () => (await import("./accounts.js")).sessionViewer(request, env, { waitUntil: waitUntilOf(ctx) }),
      });
    }
    // #1188: GET /mcp without `Accept: text/event-stream` is the introduction page, rendered on the server with the same
    // output for every User-Agent; POST and an SSE GET are the endpoint (wantsMcpPage).
    else if (mcpPage && mdHit?.path === "/mcp" && prefersMarkdown(request.headers.get("accept"))) {
      res = await serveMarkdownPage(request, mdHit, {
        load: publicRead(url, env, request.headers.get("cf-connecting-ip") || "unknown", undefined, dispatch),
        origin: siteOrigin(request, env),
        mcp: true,
      });
    }
    else if (mcpPage) res = await serveMcpIntro(request, env);
    else if (pathname === "/mcp") {
      const [{ handleMcp }, { publicReader }] = await Promise.all([import("./mcp.js"), import("./public-read.js")]);
      const readerFor = (account) => publicReader({
        origin: url.origin, env, clientIp: request.headers.get("cf-connecting-ip"), signal: request.signal,
        dispatch: (req, bindings) => dispatch(req, bindings, ctx),
        account,
      });
      res = await handleMcp(request, env, ctx, { readerFor });
    }
    else if (pathname === "/api" || pathname.startsWith("/api/")) {
      const hostErr = checkApiHost(request, env);
      if (hostErr) res = hostErr;
      else {
        // #1656: the search page sets this on its own read so that read does not count as search_zero. Visitors cannot.
        if (request.method === "GET" && pathname === "/api/public/search") request = dropSearchRenderHeader(request);
        res = (await limitPublicSearch(request, env))
          ?? (await accountsFromD1(request, env, pathname, ctx))
          ?? (await webAgentFromD1(request, env, pathname, ctx))
          ?? (await dispatch(request, env, ctx))
          ?? Response.json({ error: "not found" }, { status: 404 });
      }
    }
    else if (pathname === "/robots.txt" && ["GET", "HEAD"].includes(request.method)) res = text(200, request.method === "HEAD" ? null : robotsTxt(request, env));
    else if (isSitemapPath(pathname)) res = await serveSitemap(request, env, dispatch);
    // #1369: the Markdown version of a public page, `.md` after the canonical path or `Accept: text/markdown`.
    else if (mdHit) {
      res = await serveMarkdownPage(request, mdHit, {
        load: publicRead(url, env, request.headers.get("cf-connecting-ip") || "unknown", undefined, dispatch),
        origin: siteOrigin(request, env),
        mcp: mcpOn,
      });
    }
    // #1363: llms.txt, the entry list for agents. Same body for every User-Agent; staging has none.
    else if (pathname === "/llms.txt") res = await serveLlmsTxt(request, env, url, dispatch);
    // #906: the old 精华 addresses. /k/<id> goes to the answer it was migrated into, /knowledge to the 推荐 list.
    else if (["GET", "HEAD"].includes(request.method) && isLegacyKnowledgePath(pathname)) {
      res = await redirectLegacyKnowledge(request, publicRead(url, env, request.headers.get("cf-connecting-ip") || "unknown", undefined, dispatch));
    }
    // #1672: /reports/<publicId> carries the report text. /?view=reports&id= and /index.html?view=reports&id= redirect there.
    else if (["GET", "HEAD"].includes(request.method) && parseReportPath(pathname)) {
      res = await serveReportPermalink(request, {
        load: publicRead(url, env, request.headers.get("cf-connecting-ip") || "unknown", undefined, dispatch),
        shell: () => serveShell(request, env),
        origin: siteOrigin(request, env),
        noindex: noindex(env),
      });
    }
    else if (["GET", "HEAD"].includes(request.method) && legacyReportId(url)) {
      res = await redirectLegacyReport(request, {
        load: publicRead(url, env, request.headers.get("cf-connecting-ip") || "unknown", undefined, dispatch),
        shell: () => serveShell(request, env),
        origin: siteOrigin(request, env),
        noindex: noindex(env),
      });
    }
    // #1367: /about, /picks, /trends, /reports, /interviews carry their own title and list in the HTML.
    else if (["GET", "HEAD"].includes(request.method) && (STATIC_PAGE_PATHS.includes(pathname) || REPORT_PAGE_PATHS.includes(pathname))) {
      res = await (STATIC_PAGE_PATHS.includes(pathname) ? serveStaticPage : serveReportsPage)(request, {
        load: publicRead(url, env, request.headers.get("cf-connecting-ip") || "unknown", undefined, dispatch),
        shell: () => serveShell(request, env),
        origin: siteOrigin(request, env),
        noindex: noindex(env),
      });
    }
    // #1333: the digest page of a link the bot read. Signed-in accounts only; off (404) unless the link-digests group is answered here.
    else if (["GET", "HEAD"].includes(request.method) && /^\/digest\/[0-9a-f]{24}$/.test(pathname)) {
      res = routeMode(env, "link-digests") !== "worker" ? text(404, "not found") : await dispatch(request, env) ?? text(404, "not found");
    }
    // #1208: the weekly picks pages. Only while the public-weekly group is answered here; otherwise they do not exist.
    else if (["GET", "HEAD"].includes(request.method) && parseWeeklyPath(pathname)) {
      res = routeMode(env, "public-weekly") !== "worker" ? text(404, "not found") : await serveWeeklyPage(request, {
        load: publicRead(url, env, request.headers.get("cf-connecting-ip") || "unknown", undefined, dispatch),
        shell: () => serveShell(request, env),
        origin: siteOrigin(request, env),
        noindex: noindex(env),
      });
    }
    // #1366: the topic folder pages carry their own title, description, canonical and entry links; /topics?id=x is 301'd to /topics/x (#535).
    else if (["GET", "HEAD"].includes(request.method) && (parseTopicPage(pathname) || legacyTopicLocation(url))) {
      const known = legacyTopicLocation(url) || url.search ? "ok" : await topicLookup(url, env, dispatch);
      if (known !== "ok") {
        res = await serveShell(request, env);
        if (known === "missing") res = new Response(res.body, { status: 404, headers: res.headers });
      } else res = await serveTopicPage(request, {
        load: publicRead(url, env, request.headers.get("cf-connecting-ip") || "unknown", undefined, dispatch),
        shell: () => serveShell(request, env),
        origin: siteOrigin(request, env),
        noindex: noindex(env),
      });
    }
    // #794: one answer, /a/<id>-<slug>; the old /entries?id= is 301'd there.
    else if (["GET", "HEAD"].includes(request.method) && entryPageId(pathname, url.search)) {
      // #1507: HTML cached at the edge, keyed by the projection revision.
      res = await withEdgeHtml(request, env, ctx, { sql: env.DB, enabled: true, serve: ({ time }) => serveEntryPage(request, {
        load: publicRead(url, env, request.headers.get("cf-connecting-ip") || "unknown", undefined, dispatch),
        shell: () => serveShell(request, env),
        origin: siteOrigin(request, env),
        noindex: noindex(env),
        mcp: mcpOn,
        time,
      }) });
    }
    // #860: the canonical Q&A address reads D1.
    else if (["GET", "HEAD"].includes(request.method) && parseQaPermalink(pathname)) {
      const { serveQaPage } = await import("./qa-page.js");
      res = await withEdgeHtml(request, env, ctx, { sql: env.DB, enabled: true, serve: ({ time }) => serveQaPage(request, {
        load: publicRead(url, env, request.headers.get("cf-connecting-ip") || "unknown", undefined, dispatch),
        shell: (canonical) => serveShell(request, env, canonical),
        origin: siteOrigin(request, env),
        noindex: noindex(env),
        mcp: mcpOn,
        time,
      }) });
    }
    // #1656: /search?q= carries the first page in the HTML. /search without a query stays the shell.
    else if (request.method === "GET" && searchPageRequest(url)) {
      res = await serveSearchPage(request, searchPageRequest(url), {
        load: publicRead(url, env, request.headers.get("cf-connecting-ip") || "unknown", { [SEARCH_RENDER_HEADER]: "1" }, dispatch),
        shell: () => serveShell(request, env),
        origin: siteOrigin(request, env),
        noindex: noindex(env),
      });
    }
    // #1365: the home page, /entries and /discussions carry their list in the HTML (a page number is the only query kept).
    else if (request.method === "GET" && listPageRequest(url)) {
      res = await serveListPage(request, listPageRequest(url), {
        load: publicRead(url, env, request.headers.get("cf-connecting-ip") || "unknown", undefined, dispatch),
        shell: () => serveShell(request, env),
        origin: siteOrigin(request, env),
        noindex: noindex(env),
      });
      // #795: the home page also carries WebSite + Organization (the @ids that the list pages' isPartOf points at).
      if (pathname === "/") res = await withSiteJsonLd(res, siteOrigin(request, env));
    }
    else {
      const legacyPath = legacyQaPathId(pathname);
      if (["GET", "HEAD"].includes(request.method) && (legacyQaId(pathname, url.search) || legacyPath)) {
        const decision = await qaProjectionRedirect(request, env);
        if (decision instanceof Response) res = decision;
        else {
          res = await serveShell(request, env);
          if (legacyPath && (await qaMissing(request, env, legacyPath, dispatch))) {
            res = new Response(res.body, { status: 404, headers: res.headers });
          }
        }
      }
      else {
        res = await serveStatic(request, env);
        if (res.status === 200 && ["GET", "HEAD"].includes(request.method) && (await topicLookup(url, env, dispatch)) === "missing") {
          res = new Response(res.body, { status: 404, headers: res.headers });
        }
      }
    }
    const out = withHeaders(res, pathname, { mcpPage });
    // #1369: the HTML of these pages depends on Accept, so shared caches must key on it. #1188: so does GET /mcp where
    // the page is on (the page, or the endpoint's 405 to an SSE request).
    if ((negotiated(pathname) || (pathname === "/mcp" && mcpOn)) && !/\bAccept\b/i.test(out.headers.get("Vary") ?? "")) out.headers.append("Vary", "Accept");
    // #1361: the 404 page is never indexed, whichever branch made it (unknown path, /qa/, /a/, /topics/).
    if (out.status === 404 && /^text\/html\b/i.test(out.headers.get("content-type") ?? "")) out.headers.set("X-Robots-Tag", "noindex");
    if (noindex(env)) out.headers.set("X-Robots-Tag", "noindex, nofollow");
    // Permalinks are documents too, even though they are not in the static route list.
    const script = umamiScript(env);
    if (script && (isSpaDocument(pathname) || parseQaPermalink(pathname) || legacyQaPathId(pathname))) {
      out.headers.set("Content-Security-Policy", cspWithUmami(out.headers.get("Content-Security-Policy"), script.origin));
    }
    try { await countCrawler(request, env, ctx, out.status); }
    catch (e) { console.error({ event: "crawler_count_failed", reason: String(e?.name || "Error") }); }
    return out;
  },
  // #1035: the subscription mail (weekly digest, release notes), every 10 minutes (wrangler.jsonc triggers). Does nothing
  // while SUBSCRIPTION_MAIL is off. The module loads only here.
  async scheduled(controller, env, ctx) {
    // #1207: staging only, last week's picks draft when it is missing. Prod returns at once.
    const picks = env.ENVIRONMENT === "staging" ? (async () => (await import("./admin-weekly-picks-route.js")).scheduledWeeklyPicks(env))() : null;
    if (picks && typeof ctx?.waitUntil === "function") ctx.waitUntil(picks);
    // #1186: the MCP daily quota only needs today's rows; drop older ones a batch at a time. Only where /mcp is on, so a
    // production without MCP never writes D1 for it. Started first and caught on its own, so a mail failure cannot skip it.
    const purge = env.MCP_ENABLED === "1" && env.DB
      ? (async () => { await (await import("./mcp-quota.js")).purgeQuota(env); await (await import("./mcp-oauth.js")).purgeOAuth(env); })()
        .catch((e) => console.error({ event: "mcp_quota_purge_failed", reason: String(e?.name || "Error") }))
      : null;
    if (purge && typeof ctx?.waitUntil === "function") ctx.waitUntil(purge);
    // #1769: bounded indexed TTL cleanup (LIMIT 500 each) for expired user_sessions and github_repo_cache.
    const ttlPurge = env.DB
      ? (async () => (await import("./ttl-purge.js")).purgeExpiredD1(env))()
        .catch((e) => console.error({ event: "d1_ttl_purge_failed", reason: String(e?.name || "Error") }))
      : null;
    if (ttlPurge && typeof ctx?.waitUntil === "function") ctx.waitUntil(ttlPurge);
    // #1579: code deployed ahead of the schema (migrations stay manual). Logs d1_migrations_behind; caught on its own.
    const schema = env.DB
      ? (async () => (await import("./migrations-check.js")).checkMigrations(env))()
        .catch((e) => console.error({ event: "d1_migrations_check_failed", reason: String(e?.name || "Error") }))
      : null;
    if (schema && typeof ctx?.waitUntil === "function") ctx.waitUntil(schema);
    if (subscriptionMailOn(env)) {
      const run = (async () => (await import("./subscription-mail.js")).scheduledMail(env))();
      if (typeof ctx?.waitUntil === "function") ctx.waitUntil(run);
      await run;
    }
    await purge;
    await ttlPurge;
    await schema;
    await picks;
  },
};
