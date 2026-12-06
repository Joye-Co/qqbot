// sitemap.xml（#514）。列出公开页、文件夹页、全部公开答案（#794）和全部公开问答的规范地址。
// 数据只走公开接口（/api/public/conversations、/api/public/entries、/api/public/topics），和访客看到的是同一份：
// 路由组在 Worker 时读 D1，回源时读源站。这里不另读任何表，也不输出地址以外的内容。
// 问答地址只收 QA_CANONICAL_PATH，答案只收 ENTRY_CANONICAL_PATH，短名已经由 qaSlug 去掉联系方式。staging 不提供 sitemap。
import { QA_CANONICAL_PATH } from "../lib/qa-permalink.js";
import { ENTRY_CANONICAL_PATH } from "../lib/entry-permalink.js";
import { qaQuestionKey } from "../lib/qa-info.js";
import { reportPath, reportPublicId } from "../lib/report-permalink.js";
import { WEEKLY_LIST_PATH, isWeekDay, weeklyPath } from "../lib/weekly-picks.js";

/** 单个文件的上限是 sitemaps.org 规定的 50,000 条。超过时 /sitemap.xml 变成索引，分片在 /sitemap-<n>.xml。 */
export const SITEMAP_MAX_URLS = 50_000;
const PAGE_SIZE = 50;
// 50 条一页，最多 2,000 页（10 万条问答）。再多要换成直接读表，不能靠翻页。
const MAX_PAGES = 2_000;
// 访客能打开、而且不带查询参数也有内容的页面。登录、账号、搜索、后台不列。
export const SITEMAP_PAGES = ["/", "/entries", "/discussions", "/topics", "/trends", "/about", "/updates"];
// 面经和周报按内容决定（#1335），口径和导航的「空栏目收起」（dashboard-ui/src/public/nav-presence.ts，#449/#516）一致：
// 面经看公开列表 total > 0；周报看日期最新的一篇距今不超过 14 个 UTC 日（含第 14 天）。读不到按收起，不列。
export const REPORT_FRESH_DAYS = 14;
const DAY_MS = 86_400_000;
const TOPIC_SLUG = /^[a-z0-9-]{1,40}$/;
const SHARD_PATH = /^\/sitemap-([1-9]\d{0,3})\.xml$/;
const DAY = /^\d{4}-\d{2}-\d{2}/;
const CACHE_SECONDS = 3600;

export function isSitemapPath(pathname) {
  return pathname === "/sitemap.xml" || SHARD_PATH.test(pathname);
}

const xmlEscape = (value) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

function lastmod(t) {
  if (typeof t !== "string" || !DAY.test(t) || !Number.isFinite(Date.parse(t))) return undefined;
  return t.slice(0, 10);
}

// 一页失败重试一次。并发读取，源站算一页要整份重算，串行翻十几页太慢（#514 上线后线上 503，原因未核实）。
const CONCURRENCY = 6;

class SourceError extends Error {
  constructor(status, path) {
    super("sitemap source");
    this.name = "SourceError";
    this.status = status;
    this.path = path;
  }
}

async function readOnce(load, path) {
  let res;
  try { res = await load(path); }
  catch { throw new SourceError(0, path.split("?")[0]); }
  if (!res || res.status !== 200) { await res?.body?.cancel?.(); throw new SourceError(res?.status ?? 0, path.split("?")[0]); }
  return res.json();
}

async function readJson(load, path) {
  try { return await readOnce(load, path); }
  catch { return readOnce(load, path); }
}

async function inBatches(tasks, size) {
  const out = [];
  for (let i = 0; i < tasks.length; i += size) out.push(...await Promise.all(tasks.slice(i, i + size).map((task) => task())));
  return out;
}

const qaPage = (page) => `/api/public/conversations?view=qa&page=${page}&pageSize=${PAGE_SIZE}`;
const entryPage = (page) => `/api/public/entries?page=${page}&pageSize=${PAGE_SIZE}`;

/** 一个分页接口的全部条目，按接口给的顺序。任何一页失败就整体失败，不发半份 sitemap。 */
async function allItems(load, pageOf) {
  const first = await readJson(load, pageOf(1));
  const total = Number(first?.total);
  const pages = Number.isSafeInteger(total) && total > 0 ? Math.ceil(total / PAGE_SIZE) : 1;
  if (pages > MAX_PAGES) throw new Error("sitemap too large");
  const rest = await inBatches(Array.from({ length: pages - 1 }, (_, i) => () => readJson(load, pageOf(i + 2))), CONCURRENCY);
  return [first, ...rest].flatMap((body) => Array.isArray(body?.items) ? body.items : []);
}

function canonicalRows(items, accept, date) {
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (!accept(item) || seen.has(item.path)) continue;
    seen.add(item.path);
    out.push({ path: item.path, lastmod: lastmod(date(item)) });
  }
  return out;
}

/** 全部公开问答的规范路径和日期，新的在前。 */
export async function publicQaUrls(load) {
  const items = await allItems(load, qaPage);
  // 无上下文的提问、寒暄、只在澄清的回答，以及有实词但仍依赖上文的整句追问（lowInfo，#1338 / #1642 / #1655）不收；同一条提问内容完全相同的只留最新的一条（接口顺序是新的在前）。页面本身仍可访问。
  const asked = new Set();
  const accept = (item) => {
    if (item?.kind !== "qa" || typeof item.path !== "string" || !QA_CANONICAL_PATH.test(item.path) || item.lowInfo === true) return false;
    const key = qaQuestionKey(item.question?.text);
    if (!key) return true;
    if (asked.has(key)) return false;
    asked.add(key);
    return true;
  };
  return canonicalRows(items, accept, (item) => item.t);
}

/** 全部公开答案（#794）的规范路径和最后修改日期。撤下的答案接口不再返回，下次生成就没有它。 */
export async function publicEntryUrls(load) {
  const items = await allItems(load, entryPage);
  return canonicalRows(items, (item) => typeof item?.path === "string" && ENTRY_CANONICAL_PATH.test(item.path), (item) => item.updatedAt);
}

/** 每周精选（#1208）：列表页和每个已公开的周。调用方只在 public-weekly 路由组在 Worker 上时才传 weekly（否则要白问源站一次）；接口读不到就是空，不影响别的地址。 */
export async function weeklyUrls(load) {
  let body;
  try { body = await readOnce(load, "/api/public/weekly-picks"); } catch { return []; }
  const weeks = (Array.isArray(body?.items) ? body.items : []).filter((item) => isWeekDay(item?.week));
  if (!weeks.length) return [];
  return [{ path: WEEKLY_LIST_PATH, lastmod: lastmod(weeks[0].week) }, ...weeks.map((item) => ({ path: weeklyPath(item.week), lastmod: lastmod(item.weekEnd) }))];
}

/** 周报日期（YYYY-MM-DD）到 now 的整 UTC 日数；日期不合法返回 null。 */
function reportAgeDays(date, now) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = Date.UTC(y, mo - 1, d);
  const back = new Date(t);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return Math.round((Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - t) / DAY_MS);
}

/** 新鲜度阈值内的每一篇公开报告的规范地址。撤回的不在公开接口里，所以不会出现。读取失败是空，不影响整份 sitemap。 */
export async function freshReportUrls(load, now = new Date()) {
  let body;
  try { body = await readOnce(load, "/api/public/reports?page=1&pageSize=50"); }
  catch { return []; }
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(body?.items) ? body.items : []) {
    const date = item?.date || item?.to;
    const age = typeof date === "string" ? reportAgeDays(date, now) : null;
    const path = reportPath(reportPublicId(item));
    if (age === null || age > REPORT_FRESH_DAYS || !path || seen.has(path)) continue;
    seen.add(path);
    out.push({ path, lastmod: lastmod(typeof date === "string" ? date : undefined) });
  }
  return out;
}

/** 最新一篇周报仍在新鲜度内时的规范路径，否则空串。读不到是空串。 */
export async function latestWeeklyPath(load, now = new Date()) {
  let body;
  try { body = await readOnce(load, "/api/public/reports?page=1&pageSize=1&kind=weekly"); }
  catch { return ""; }
  const item = Array.isArray(body?.items) ? body.items[0] : undefined;
  const date = item?.date || item?.to;
  const age = typeof date === "string" ? reportAgeDays(date, now) : null;
  if (age === null || age > REPORT_FRESH_DAYS) return "";
  return reportPath(reportPublicId(item));
}

/** 栏目页：/interviews 有公开面经、/reports 最新周报在新鲜度阈值内才列。任何一个读取失败只是不列，不影响整份 sitemap。 */
export async function sectionPages(load, now = new Date()) {
  const [interviews, reports] = await Promise.all([
    readOnce(load, "/api/public/interviews?page=1").catch(() => null),
    readOnce(load, "/api/public/reports?page=1&pageSize=1&kind=weekly").catch(() => null),
  ]);
  const out = [];
  if (typeof interviews?.total === "number" && interviews.total > 0) out.push({ path: "/interviews" });
  let latest;
  for (const item of Array.isArray(reports?.items) ? reports.items : []) {
    const date = item?.date || item?.to;
    if (typeof date === "string" && (latest === undefined || date > latest)) latest = date;
  }
  const age = latest === undefined ? null : reportAgeDays(latest, now);
  if (age !== null && age <= REPORT_FRESH_DAYS) out.push({ path: "/reports" });
  return out;
}

/** 文件夹页 /topics/<slug> 和带小节的 /topics/<slug>/<sub>。 */
export async function topicUrls(load) {
  const body = await readJson(load, "/api/public/topics");
  const out = [];
  for (const topic of Array.isArray(body?.items) ? body.items : []) {
    if (typeof topic?.slug !== "string" || !TOPIC_SLUG.test(topic.slug)) continue;
    // #1366: an empty folder's page is noindex, so it stays out. A count the API does not send is not "empty".
    if (topic.entryCount === 0) continue;
    out.push({ path: `/topics/${topic.slug}` });
    for (const step of Array.isArray(topic.steps) ? topic.steps : []) {
      if (typeof step?.slug === "string" && TOPIC_SLUG.test(step.slug) && step.count !== 0) out.push({ path: `/topics/${topic.slug}/${step.slug}` });
    }
  }
  return out;
}

export function urlset(origin, urls) {
  const rows = urls.map((url) => `<url><loc>${xmlEscape(origin + url.path)}</loc>${url.lastmod ? `<lastmod>${url.lastmod}</lastmod>` : ""}</url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${rows.join("")}</urlset>\n`;
}

export function sitemapIndex(origin, count) {
  const rows = Array.from({ length: count }, (_, i) => `<sitemap><loc>${xmlEscape(`${origin}/sitemap-${i + 1}.xml`)}</loc></sitemap>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${rows.join("")}</sitemapindex>\n`;
}

/** 全部地址：公开页、文件夹页、答案、问答。同一路径只出现一次。 */
export async function sitemapUrls(load, { weekly: withWeekly = false, mcp = false, now = new Date() } = {}) {
  const [topics, entries, qa, weekly, sections, reports] = await Promise.all([
    topicUrls(load), publicEntryUrls(load), publicQaUrls(load), withWeekly ? weeklyUrls(load) : [], sectionPages(load, now), freshReportUrls(load, now),
  ]);
  const seen = new Set();
  const pages = SITEMAP_PAGES.map((path) => ({ path }));
  pages.splice(4, 0, ...sections.filter((s) => s.path === "/interviews"));
  pages.splice(pages.length - 3, 0, ...sections.filter((s) => s.path === "/reports"));
  // #1188: the MCP introduction page, only where /mcp is on (a page that answers 404 is not listed).
  if (mcp) pages.push({ path: "/mcp" });
  // #1672: each fresh report's canonical path, next to the /reports section. A withdrawn report is absent from the API.
  return [...pages, ...reports, ...topics, ...entries, ...weekly, ...qa].filter((url) => !seen.has(url.path) && seen.add(url.path));
}

const xml = (status, body, head) => new Response(head ? null : body, {
  status,
  headers: { "content-type": "application/xml; charset=utf-8", "cache-control": `public, max-age=${CACHE_SECONDS}` },
});

/**
 * `origin` 是站点的 https 源（不带斜杠）。`load(path)` 返回这条公开接口的 Response。
 * 返回 undefined 时由调用方按普通 404 处理。
 */
export async function buildSitemap(pathname, origin, load, { head = false, max = SITEMAP_MAX_URLS, weekly = false, mcp = false, now = new Date() } = {}) {
  const shard = SHARD_PATH.exec(pathname);
  let urls;
  try { urls = await sitemapUrls(load, { weekly, mcp, now }); }
  catch (error) {
    console.error({ event: "sitemap_failed", reason: String(error?.name || "Error"), status: error?.status, path: error?.path });
    return new Response(head ? null : "sitemap unavailable", { status: 503, headers: { "content-type": "text/plain; charset=utf-8", "retry-after": "600", "cache-control": "no-store" } });
  }
  const shards = Math.max(1, Math.ceil(urls.length / max));
  if (!shard) return xml(200, shards === 1 ? urlset(origin, urls) : sitemapIndex(origin, shards), head);
  const n = Number(shard[1]);
  if (shards === 1 || n > shards) return undefined;
  return xml(200, urlset(origin, urls.slice((n - 1) * max, n * max)), head);
}
