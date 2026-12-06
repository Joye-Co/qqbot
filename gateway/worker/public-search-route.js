// The search page's one request (#684, #857): entries, Q&A and interviews in one response, the sections the page shows.
// 精华 is not searched (#906); the origin's src/dashboard/server.ts still sends a
// knowledge section until the tunnel is gone. Each section is the group's own list answer for the same query, so the
// matcher, visibility and presentation are theirs. A section that fails is { error } and the others still answer.
// SEARCH_LIMIT is counted once in index.js before this runs; the shared public read limit once in edge-routes.js.
import { prepareSearch } from "../../src/dashboard/search-query.js";
import { json, sqlOf } from "./d1-batch.js";
import { isSearchRenderRead } from "./page-search.js";
import { handlePublicEntries, parseQuery as parseEntryQuery } from "./public-entries-route.js";
import { handlePublicProjection, publicEnabled } from "./public-projection-route.js";
import { handlePublicInterviews } from "./forms.js";
import { edgeTimed, matchPublicJson, storePublicJson } from "./public-read-cache.js";

const KEYS = new Set(["q", "page", "pageSize", "type"]);
// #1505: the public GET writes a row per distinct term, so one IP could fill the weekly board. Best effort, per isolate:
// at most SIGNAL_WRITES_PER_IP writes per IP per minute; the search itself is never refused here.
const SIGNAL_WRITES_PER_IP = 10;
const SIGNAL_WINDOW_MS = 60_000;
const signalWrites = new Map();
export function clearSearchZeroLimit() { signalWrites.clear(); }
function allowSignalWrite(request, now = Date.now()) {
  const ip = request.headers.get("x-real-ip") || "unknown";
  for (const [key, w] of signalWrites) if (now - w.start >= SIGNAL_WINDOW_MS) signalWrites.delete(key);
  const w = signalWrites.get(ip) ?? { start: now, n: 0 };
  signalWrites.set(ip, w);
  w.n += 1;
  return w.n <= SIGNAL_WRITES_PER_IP;
}
const UNAVAILABLE = { error: "内容暂不可用" };

/** Same rules and messages as src/dashboard/public-search.ts. */
function parseSearch(params) {
  for (const key of params.keys()) if (!KEYS.has(key) || params.getAll(key).length !== 1) return { error: "无效查询参数" };
  const q = (params.get("q") ?? "").trim();
  if (!q) return { error: "无效查询参数" };
  if ([...q].length > 120) return { error: "搜索最多 120 字" };
  const page = params.get("page") ?? "1";
  const pageSize = params.get("pageSize") ?? "20";
  const type = params.has("type") ? params.get("type") ?? "" : undefined;
  if (type === "") return { error: "无效查询参数" };
  const entries = { q, page, pageSize, ...(type ? { type } : {}) };
  if (!parseEntryQuery(new URLSearchParams(entries))) return { error: "无效查询参数" };
  return { q, entries };
}

async function section(name, request, env, handler, pathname, params) {
  try {
    const url = new URL(request.url);
    url.pathname = pathname;
    url.search = new URLSearchParams(params).toString();
    // The visitor's cookie decides how names are shown, as on the group's own route.
    const res = await handler(new Request(url, { method: "GET", headers: request.headers }), env);
    const body = res.status === 200 ? await res.json() : undefined;
    if (body && typeof body === "object" && Array.isArray(body.items)) return body;
  } catch { /* logged below */ }
  console.error({ event: "public_search_section_failed", section: name });
  return UNAVAILABLE;
}

const emptySection = (part) => Array.isArray(part?.items) && part.items.length === 0;

/** Cache identity for one search. Two queries that prepare differently never share an empty body. */
function searchSuffix(query, stamp) {
  const prepared = prepareSearch(query.q);
  const identity = [prepared.mode, prepared.whole, prepared.tokens.join("\n"), query.entries.page, query.entries.pageSize, query.entries.type ?? ""].join("\n");
  return `search/${encodeURIComponent(stamp)}/${encodeURIComponent(identity)}`;
}

/** Published interviews do not bump projection_revision, so the empty-result key carries their count and newest created. */
async function interviewStamp(sql) {
  try {
    const row = await sql.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(created), 0) AS m FROM interview_submissions WHERE state = 'published'").first();
    return `${row?.n ?? 0}:${row?.m ?? 0}`;
  } catch {
    return undefined;
  }
}

// The signal write is not on the response path when the runtime can defer it (#1657). Without waitUntil
// (tests, and a fetch that has no ctx) it is still finished before the response, so a caller that reads
// the row immediately still sees it. Synthetic probes are dropped inside recordGapSignal (#1658). Loaded lazily:
// plain-node gateway tests that never search do not import it.
async function noteZero(request, env, ctx, query) {
  // #1656: the HTML page's own read is not a second zero, including when it hits the empty-result cache (#1657).
  // The browser's request still is. The public API entry strips this header, so a visitor cannot set it.
  if (isSearchRenderRead(request)) return;
  if (!env.DB || request.method !== "GET" || query.entries.page !== "1" || !allowSignalWrite(request)) return;
  const sql = sqlOf(env);
  if (!sql) return;
  const job = (async () => {
    const [{ recordGapSignal }, { gapIgnoreFromEnv }] = await Promise.all([
      import("../../src/knowledge-gap/signals.js"), import("../../src/knowledge-gap/ignore.js"),
    ]);
    return recordGapSignal(sql, {
      channel: "search_zero", text: query.q, day: new Date().toISOString().slice(0, 10), ignore: gapIgnoreFromEnv(env),
    });
  })().catch(() => false);
  if (typeof ctx?.waitUntil === "function") ctx.waitUntil(job);
  else await job;
}

function finishSearch(response, request) {
  return request.method === "HEAD" ? new Response(null, { status: response.status, headers: response.headers }) : response;
}

async function searchSections(request, env, ctx, query, slot) {
  const short = { q: query.q, page: "1", pageSize: "5" };
  const [entries, qa, interviews] = await Promise.all([
    section("entries", request, env, handlePublicEntries, "/api/public/entries", query.entries),
    section("qa", request, env, handlePublicProjection, "/api/public/conversations", short),
    section("interviews", request, env, handlePublicInterviews, "/api/public/interviews", { q: query.q }),
  ]);
  // #1505: a first-page search where every section answered and none has an item is a zero-result term. A section
  // that failed is not a zero. The write is redacted and best effort; it never changes the response.
  // #1656: noteZero skips the page's own read. The empty body is still cached (#1657).
  const zero = query.entries.page === "1" && emptySection(entries) && emptySection(qa) && emptySection(interviews);
  const res = json(200, { entries, qa, interviews });
  if (zero) {
    const pending = storePublicJson(ctx, slot, res);
    if (pending) await pending;
    await noteZero(request, env, ctx, query);
  }
  return finishSearch(edgeTimed(res, slot.state ?? "bypass", slot.ms ?? 0), request);
}

export async function handlePublicSearch(request, env, ctx) {
  // As on the origin, a closed public site answers this before the query is read. If the switch cannot be read,
  // the sections still answer, each one as its own group would.
  if (!(await publicEnabled(env).catch(() => true))) return json(404, { error: "公开内容尚未开放" });
  const query = parseSearch(new URL(request.url).searchParams);
  if (query.error) return json(400, { error: query.error });
  // An empty body has no names, so it can be shared. The key is the prepared query plus the interview
  // stamp, under the projection revision (matchPublicJson). A hit is not cached: names depend on the viewer.
  const sql = sqlOf(env);
  const stamp = sql && globalThis.caches?.default ? await interviewStamp(sql) : undefined;
  const slot = stamp === undefined ? { state: "bypass" } : await matchPublicJson(request, sql, searchSuffix(query, stamp), ["messages", "entries", "topics", "meta"]);
  if (slot.state === "hit") {
    await noteZero(request, env, ctx, query);
    return finishSearch(edgeTimed(slot.response, "hit", slot.ms), request);
  }
  // #1658: register before the slow zero-result search. If the visitor leaves, the signal write still finishes.
  // Callers that already await this (tests, MCP's internal read) can omit ctx. The write itself stays off the
  // response path when ctx can defer it (#1657).
  const pending = searchSections(request, env, ctx, query, slot);
  if (typeof ctx?.waitUntil === "function") ctx.waitUntil(pending.then(() => undefined, () => undefined));
  return pending;
}
