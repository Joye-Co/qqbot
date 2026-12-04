// Public entries, topics and entry stats from D1 (#335). Same visibility rule as src/entries/public.ts:
// published, every source approved, featured unless the scope is "all", and no risky text.
// Field lists are built here. Stored rows are not spread into the response.
// The visible set and the topic counts are built once per projection revision.
// An answer with no topicId is filed by its applied classification.
import { publicRisk, cleanPublicText } from "../../src/dashboard/public-sanitizer.js";
import { presentPublicText, readNicknameMaps } from "../../src/dashboard/nicknames.js";
import { redactPublicAccounts } from "../lib/public-accounts.js";
import { entryStats, topicDetail, topicList } from "../lib/public-entries.js";
import { isReviewLog } from "../../src/entries/write-sql.js";
import { json, sqlOf } from "./d1-batch.js";
import { cached, peekSettled, projectionRevision } from "./projection-cache.js";
import { publicDay, reportZone } from "./public-day.js";
import { entryCanonicalPath } from "../lib/entry-permalink.js";
import { entryPrefixUpper, uniquePrefixedId } from "../lib/id-prefix.js";
import { entryContributorList, nicknames } from "./public-projection-route.js";
import { filterBySearch, foldSearch } from "../../src/dashboard/search-query.js";
import { edgeTimed, matchPublicJson, storePublicJson } from "./public-read-cache.js";
import { UNCLASSIFIED_TOPIC, answerFolder, folderIntro, indexPlacements } from "../../src/entries/topic-place.js";

const ENTRY_TYPES = ["method", "concept", "comparison", "link", "career", "industry", "discussion"];
const TOPIC_ID = /^[a-z0-9-]{1,40}$/;
const SOURCE = /^[0-9a-f]{24}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ALLOWED = new Set(["id", "type", "topic", "from", "to", "q", "source", "page", "pageSize"]);
// Apply account redaction plus nickname pseudonymization when the nickname table is loaded (#20).
const cleaner = (maps) => (s) => {
  const base = cleanPublicText(typeof s === "string" ? s : "");
  return maps ? presentPublicText(base, maps, false) : redactPublicAccounts(base);
};

// Reuse settled nicknames slot inside another cached() builder without cross-slot waiting (#1319).
function nicknamesIn(sql, revision) {
  return peekSettled(sql, "nicknames", revision) ?? readNicknameMaps(sql);
}

function risky(entry) {
  const bits = [entry.title, entry.conclusion, ...entry.points];
  if (entry.discussion) bits.push(entry.discussion.consensus, ...entry.discussion.sides.flatMap((side) => [side.label, ...side.reasons]));
  return bits.filter(Boolean).some((text) => publicRisk(text));
}

function project(entries, sourceIds, topics, scope, placements = [], maps = undefined) {
  const clean = cleaner(maps);
  // Own topicId wins; otherwise the applied classification (#1065).
  const indexed = indexPlacements(placements);
  const visible = entries.filter((entry) => entry.status === "published" && (scope === "all" || entry.featured)
    && entry.sourceIds.length > 0 && entry.sourceIds.every((id) => sourceIds.has(id)) && !risky(entry));
  const ids = new Set(visible.map((entry) => entry.id));
  return visible.map((entry) => {
    const placed = answerFolder(entry, topics, indexed);
    const topic = placed.topic;
    const step = placed.step;
    const title = clean(entry.title);
    return {
      id: entry.id,
      // #794: the same path as src/entries/public.ts, from the title the visitor sees.
      path: entryCanonicalPath(entry.id, title),
      title,
      conclusion: clean(entry.conclusion),
      points: entry.points.map(clean),
      type: entry.type,
      discussion: entry.discussion ? {
        sides: entry.discussion.sides.map((side) => ({ label: clean(side.label), reasons: side.reasons.map(clean) })),
        consensus: clean(entry.discussion.consensus),
      } : null,
      topic: topic ? { id: topic.id, name: clean(topic.name) } : null,
      step,
      stepName: step == null ? null : clean(topic.steps[step]),
      asOf: entry.asOf,
      mayExpire: entry.mayExpire,
      featured: entry.featured,
      sourceIds: [...entry.sourceIds],
      relatedIds: entry.relatedIds.filter((id) => ids.has(id)),
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      revisions: entry.revisions.filter((revision) => !isReviewLog(revision.summary)).map((revision) => ({ at: revision.at, summary: clean(revision.summary) })),
    };
  });
}

const summary = ({ revisions, ...rest }) => rest;

function parseQuery(params) {
  for (const key of params.keys()) if (!ALLOWED.has(key) || params.getAll(key).length !== 1) return undefined;
  const get = (key) => params.get(key) ?? undefined;
  const query = {
    id: get("id"), type: get("type"), topic: get("topic"), from: get("from"), to: get("to"), q: get("q"),
    source: get("source")?.split(","), page: Number(get("page") ?? 1), pageSize: Number(get("pageSize") ?? 20),
  };
  if (query.id !== undefined && !/^[\w-]{1,64}$/.test(query.id)) return undefined;
  if (query.type !== undefined && !ENTRY_TYPES.includes(query.type)) return undefined;
  if (query.topic !== undefined && !TOPIC_ID.test(query.topic)) return undefined;
  for (const day of [query.from, query.to]) if (day !== undefined && (!DATE.test(day) || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day)) return undefined;
  if (query.from && query.to && query.from > query.to) return undefined;
  if (query.source !== undefined && (query.source.length > 50 || !query.source.every((id) => SOURCE.test(id)))) return undefined;
  if (query.q !== undefined && (!query.q.trim() || [...query.q].length > 120)) return undefined;
  if (!Number.isSafeInteger(query.page) || query.page < 1 || query.page > 10000 || !Number.isSafeInteger(query.pageSize) || query.pageSize < 1 || query.pageSize > 50) return undefined;
  return query;
}

async function grouped(sql, table, column, ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    const part = ids.slice(i, i + 50);
    const rows = await sql.prepare(`SELECT entry_id, ${column} AS value FROM ${table} WHERE entry_id IN (${part.map(() => "?").join(",")}) ORDER BY entry_id, ${column === "source_id" || column === "related_id" ? column : "seq"}`).bind(...part).all();
    for (const row of rows) {
      const list = out.get(row.entry_id) ?? [];
      list.push(row.value);
      out.set(row.entry_id, list);
    }
  }
  return out;
}

/** `onlyIds` (at most 50, the admin page size) loads just those entries, in the same order. */
async function loadEntries(sql, status, onlyIds) {
  if (onlyIds && !onlyIds.length) return [];
  const where = onlyIds ? `WHERE id IN (${onlyIds.map(() => "?").join(",")})` : status ? "WHERE status = ?" : "WHERE status IN ('draft','published','hidden')";
  const statement = sql.prepare(`SELECT id, title, conclusion, points, type, discussion, topic_id, step, as_of, may_expire, status, featured, created_at, updated_at FROM entries ${where} ORDER BY updated_at DESC, id`);
  const rows = onlyIds ? await statement.bind(...onlyIds).all() : status ? await statement.bind(status).all() : await statement.all();
  const ids = rows.map((row) => row.id);
  const [sources, related, revisions] = await Promise.all([
    grouped(sql, "entry_sources", "source_id", ids),
    grouped(sql, "entry_related", "related_id", ids),
    (async () => {
      const map = new Map();
      for (let i = 0; i < ids.length; i += 50) {
        const part = ids.slice(i, i + 50);
        const rev = await sql.prepare(`SELECT entry_id, at, summary FROM entry_revisions WHERE entry_id IN (${part.map(() => "?").join(",")}) ORDER BY seq`).bind(...part).all();
        for (const row of rev) {
          const list = map.get(row.entry_id) ?? [];
          list.push({ at: row.at, summary: row.summary });
          map.set(row.entry_id, list);
        }
      }
      return map;
    })(),
  ]);
  return rows.map((row) => ({
    id: row.id, title: row.title, conclusion: row.conclusion, points: JSON.parse(row.points), type: row.type,
    discussion: row.discussion ? JSON.parse(row.discussion) : null, topicId: row.topic_id, step: row.step, asOf: row.as_of,
    mayExpire: row.may_expire === 1, status: row.status, featured: row.featured === 1, createdAt: row.created_at, updatedAt: row.updated_at,
    sourceIds: sources.get(row.id) ?? [], relatedIds: related.get(row.id) ?? [], revisions: revisions.get(row.id) ?? [],
  }));
}

async function loadTopics(sql) {
  const rows = await sql.prepare("SELECT id, name, intro, parent_id, position FROM topic_nodes ORDER BY position, id").all();
  const children = new Map();
  for (const row of rows) {
    if (!row.parent_id) continue;
    const list = children.get(row.parent_id) ?? [];
    list.push(row);
    children.set(row.parent_id, list);
  }
  return rows.filter((row) => !row.parent_id).map((row) => {
    const subs = children.get(row.id) ?? [];
    const steps = subs.map((sub) => sub.name);
    const stepIds = subs.map((sub) => sub.id);
    return { id: row.id, name: row.name, intro: row.intro, steps, ...(stepIds.length ? { stepIds } : {}) };
  });
}

async function loadPlacements(sql) {
  const rows = await sql.prepare("SELECT kind, content_id, topic_id, sub_id FROM topic_labels WHERE status = 'applied'").all();
  return rows.map((row) => ({ kind: row.kind, contentId: row.content_id, topicId: row.topic_id, subId: row.sub_id }));
}

async function scopeOf(sql) {
  const row = await sql.prepare("SELECT value FROM kv_state WHERE namespace = 'projection' AND key = ?").bind("entries_visitor_scope").first();
  return row?.value === "all" ? "all" : "featured";
}

async function sourceSet(sql) {
  const rows = await sql.prepare("SELECT id FROM public_messages").all();
  return new Set(rows.map((row) => row.id));
}

function finish(response, request) {
  if (request.method !== "HEAD") return response;
  return new Response(null, { status: response.status, headers: response.headers });
}

const ENTRY_ID_BATCH = 50;

/** `loadEntries` only accepts 50 ids per statement (the admin page size, and under D1's bound limit). */
async function loadEntriesByIds(sql, ids) {
  const unique = [];
  const seen = new Set();
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  const out = [];
  for (let i = 0; i < unique.length; i += ENTRY_ID_BATCH) out.push(...await loadEntries(sql, undefined, unique.slice(i, i + ENTRY_ID_BATCH)));
  return out;
}

/**
 * Ids strictly longer than `prefix` in the primary-key range. Not LIKE, and not the whole table (#1759).
 * Drafts and withdrawn rows are included; `project()` decides which of them a visitor can see.
 */
async function entryIdsByPrefix(sql, prefix) {
  const lower = String(prefix).toLowerCase();
  const upper = entryPrefixUpper(lower);
  if (!upper) return [];
  const rows = await sql.prepare("SELECT id FROM entries WHERE id >= ? AND id < ? ORDER BY id").bind(lower, upper).all();
  return rows.map((row) => row.id).filter((id) => {
    const n = String(id).toLowerCase();
    return n.length > lower.length && n.startsWith(lower);
  });
}

function entryFromVisible(all, queryId) {
  const prefixed = uniquePrefixedId(all.map((entry) => entry.id), queryId);
  return all.find((entry) => entry.id === queryId) ?? (prefixed ? all.find((entry) => entry.id.toLowerCase() === prefixed) : undefined);
}

/** Source ids this batch needs, not every public source. `project()` only checks membership. */
async function sourcesFor(sql, entries) {
  const ids = [];
  const seen = new Set();
  for (const entry of entries) for (const id of entry.sourceIds) if (!seen.has(id)) { seen.add(id); ids.push(id); }
  const found = new Set();
  for (let i = 0; i < ids.length; i += ENTRY_ID_BATCH) {
    const part = ids.slice(i, i + ENTRY_ID_BATCH);
    const rows = await sql.prepare(`SELECT id FROM public_messages WHERE id IN (${part.map(() => "?").join(",")})`).bind(...part).all();
    for (const row of rows) found.add(row.id);
  }
  return found;
}

/** Placements `answerFolder` can actually read: an entry with its own topicId does not consult them (#1065). */
async function placementsFor(sql, entries) {
  const wanted = [];
  const seen = new Set();
  const add = (kind, contentId) => {
    const key = `${kind}\0${contentId}`;
    if (!contentId || seen.has(key)) return;
    seen.add(key);
    wanted.push([kind, contentId]);
  };
  for (const entry of entries) {
    if (entry.topicId) continue;
    if (entry.id.startsWith("knowledge-")) add("knowledge", entry.id.slice("knowledge-".length));
    for (const id of entry.sourceIds) add("qa", id);
  }
  const rows = [];
  for (let i = 0; i < wanted.length; i += ENTRY_ID_BATCH) {
    const part = wanted.slice(i, i + ENTRY_ID_BATCH);
    const marks = part.map(() => "(?, ?)").join(", ");
    rows.push(...await sql.prepare(`SELECT kind, content_id, topic_id, sub_id FROM topic_labels WHERE status = 'applied' AND (kind, content_id) IN (${marks})`).bind(...part.flat()).all());
  }
  return rows.map((row) => ({ kind: row.kind, contentId: row.content_id, topicId: row.topic_id, subId: row.sub_id }));
}

/**
 * `project()` keeps a related id only when that row is in the same batch and visible.
 * Load those rows too, or `?id=` would drop links the list still shows (#1759).
 */
async function projectWithRelated(sql, rows, topics, scope, maps) {
  const have = new Set(rows.map((row) => row.id));
  const related = [];
  for (const row of rows) for (const id of row.relatedIds) if (!have.has(id) && !related.includes(id)) related.push(id);
  const extra = related.length ? await loadEntriesByIds(sql, related) : [];
  const merged = [];
  const seen = new Set();
  for (const row of [...rows, ...extra]) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    merged.push(row);
  }
  const [sources, placements] = await Promise.all([sourcesFor(sql, merged), placementsFor(sql, merged)]);
  return project(merged, sources, topics, scope, placements, maps);
}

/**
 * One visitor-visible entry. Exact id wins. Otherwise the unique visible prefix (#1676).
 * A list request may already have filled the visible set; reuse it, the same way a warm Q&A detail
 * reads the cached projection (#335). Never call `visibleSet` here: a cold `?id=` must not build it
 * (#1759).
 * `loadEntries(..., onlyIds)` does not filter `status`; unpublished and withdrawn stay out via `project()`.
 */
async function findPublicEntry(sql, revision, queryId) {
  const warm = peekSettled(sql, "public-entries", revision);
  if (warm) return entryFromVisible((await warm).all, queryId);
  const [topics, scope, exactRows, maps] = await Promise.all([
    loadTopics(sql), scopeOf(sql), loadEntries(sql, undefined, [queryId]), nicknames(sql, revision),
  ]);
  if (exactRows.length) {
    const visible = await projectWithRelated(sql, exactRows, topics, scope, maps);
    const hit = visible.find((entry) => entry.id === queryId);
    if (hit) return hit;
  }
  const ids = await entryIdsByPrefix(sql, queryId);
  if (!ids.length) return undefined;
  return entryFromVisible(await projectWithRelated(sql, await loadEntriesByIds(sql, ids), topics, scope, maps), queryId);
}

/** The entries a visitor sees, with their topics, built once per projection revision.
 *  `?id=` does not call this (#1759). */
function visibleSet(sql, revision) {
  return cached(sql, "public-entries", revision, async () => {
    const [entries, topics, sources, scope, placements, maps] = await Promise.all([
      loadEntries(sql, "published"), loadTopics(sql), sourceSet(sql), scopeOf(sql), loadPlacements(sql), nicknamesIn(sql, revision),
    ]);
    const all = project(entries, sources, topics, scope, placements, maps);
    // Folded once per revision. Search must not NFKC the whole set on every request (#1657).
    const search = new Map();
    for (const entry of all) search.set(entry, [entry.title, entry.conclusion, ...entry.points].map(foldSearch));
    return { all, topics, search, maps };
  });
}

/** The visible entries alone: the weekly report's 「本周被引用最多的发言」 counts citations among them (#815). */
export async function visibleEntries(sql, revision) {
  return (await visibleSet(sql, revision)).all;
}

export async function handlePublicEntries(request, env, ctx) {
  const sql = sqlOf(env);
  if (!sql) return json(503, { error: "条目暂不可用", code: "PUBLIC_ENTRY_PROJECTION_FAILED" });
  const url = new URL(request.url);
  // The topic list has no names and no per-viewer fields. Cache it by revision (#1657).
  const topicsList = url.pathname === "/api/public/topics" && url.search === "";
  const topicsEdge = topicsList ? await matchPublicJson(request, sql, "topics", ["messages", "entries", "topics", "meta"]) : undefined;
  if (topicsEdge?.state === "hit") return finish(edgeTimed(topicsEdge.response, "hit", topicsEdge.ms), request);
  try {
    const path = url.pathname;
    // One id, including a unique prefix (#1676). Not the cached visible set: that projects every
    // published entry and blows the answer page's 1.5s budget on a cold isolate (#1759).
    if (path !== "/api/public/entry-stats" && path !== "/api/public/topics") {
      const query = parseQuery(url.searchParams);
      if (!query) return finish(json(400, { error: "条目查询参数无效" }), request);
      if (query.id !== undefined) {
        if ([...url.searchParams.keys()].length !== 1) return finish(json(400, { error: "条目查询参数无效" }), request);
        const revision = await projectionRevision(sql, ["messages", "entries", "topics", "meta"]);
        const item = await findPublicEntry(sql, revision, query.id);
        if (!item) return finish(json(404, { error: "内容暂不可用" }), request);
        // #734/#815: who the entry came from, as the origin adds it. Only decoration: without it the entry still shows.
        let contributors;
        try { contributors = await entryContributorList(request, env, sql, revision, item.sourceIds); }
        catch (error) { console.error({ event: "public_entry_contributors_failed", reason: String(error?.name || "Error") }); }
        return finish(json(200, { items: [contributors ? { ...item, contributors } : item], total: 1, page: 1, pageSize: 1 }), request);
      }
    }
    const revision = await projectionRevision(sql, ["messages", "entries", "topics", "meta"]);
    const { all, topics, search, maps } = await visibleSet(sql, revision);
    const clean = cleaner(maps);
    if (path === "/api/public/entry-stats") {
      if ([...url.searchParams.keys()].length) return finish(json(400, { error: "参数无效" }), request);
      return finish(json(200, entryStats(all, topics, Date.now(), clean)), request);
    }
    if (path === "/api/public/topics") {
      const keys = [...url.searchParams.keys()];
      if (keys.some((key) => key !== "id") || url.searchParams.getAll("id").length > 1) return finish(json(400, { error: "参数无效" }), request);
      if (!url.searchParams.has("id")) {
        const res = json(200, topicList(all, topics, clean, folderIntro));
        const pending = storePublicJson(ctx, topicsEdge, res);
        if (pending) await pending;
        return finish(edgeTimed(res, topicsEdge?.state ?? "bypass", topicsEdge?.ms ?? 0), request);
      }
      const detail = topicDetail(all, topics, url.searchParams.get("id"), clean, folderIntro, summary);
      return finish(json(detail ? 200 : 404, detail ?? { error: "专题不存在" }), request);
    }
    const query = parseQuery(url.searchParams);
    if (!query) return finish(json(400, { error: "条目查询参数无效" }), request);
    const wanted = query.source && new Set(query.source);
    const zone = reportZone(env);
    const narrowed = all.filter((entry) => (!query.type || entry.type === query.type)
      && (!query.from || publicDay(entry.updatedAt, zone) >= query.from) && (!query.to || publicDay(entry.updatedAt, zone) <= query.to)
      && (!wanted || entry.sourceIds.some((id) => wanted.has(id))));
    // The origin's matcher on the visible text (queryEntries, #563): phrase first, then the token fallback.
    const matched = query.q ? filterBySearch(narrowed, query.q, (entry) => [entry.title, entry.conclusion, ...entry.points], (entry) => search.get(entry)) : narrowed;
    const items = !query.topic ? matched : query.topic === UNCLASSIFIED_TOPIC ? matched.filter((entry) => !entry.topic) : matched.filter((entry) => entry.topic?.id === query.topic);
    const body = { items: items.slice((query.page - 1) * query.pageSize, query.page * query.pageSize).map(summary), total: items.length, page: query.page, pageSize: query.pageSize };
    if (!query.q) return finish(json(200, body), request);
    const topicCounts = {};
    for (const entry of matched) {
      const key = entry.topic?.id ?? UNCLASSIFIED_TOPIC;
      topicCounts[key] = (topicCounts[key] ?? 0) + 1;
    }
    return finish(json(200, { ...body, topicCounts }), request);
  } catch (error) {
    console.error({ event: "public_entries_failed", reason: String(error?.name || "Error") });
    return json(503, { error: "条目暂不可用", code: "PUBLIC_ENTRY_PROJECTION_FAILED" });
  }
}

export { ENTRY_TYPES, entryStats, loadEntries, loadPlacements, loadTopics, parseQuery, project, sourceSet, topicDetail, topicList };
