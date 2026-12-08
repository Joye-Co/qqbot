// Admin topic folders (#735). Operates directly on topic_nodes and topic_labels (0026/0091),
// which the visitor pages also read directly. Every write is one batch that bumps projection_revisions
// ('topics', and 'entries' when entry steps follow a reorder or merge).
import { TOPIC_BAD, TOPIC_ID, isFolderId, TOPIC_MISSING, assignmentContentId, normalizeTags, topicFailure, topicText } from "../../src/topics/rules.js";
import { reindexStatements } from "../../src/entries/write-sql.js";
import { cleanPublicText, publicRisk } from "../../src/dashboard/public-sanitizer.js";
import { json, readJson, runBatch, sqlOf } from "./d1-batch.js";
import { adminGate } from "./admin-auth.js";
import { bumpProjectionRevisionStmt, cached, projectionRevision } from "./projection-cache.js";

const MAX_ITEMS = 50;
const reply = (r) => json(r.status, r.body);
const clip = (text, max) => [...text].slice(0, max).join("");

class Refused extends Error {}
const refuse = (message) => { throw new Refused(message); };

/** Catalog rows: empty array is valid on a freshly migrated DB; missing table throws and maps to 503. */
async function nodes(sql) {
  return await sql.prepare("SELECT id, name, intro, parent_id, position FROM topic_nodes ORDER BY position, id").all();
}

// Every catalog write bumps 'topics' (and 'entries' when entry steps move), so reads may keep the catalog per revision.
// Labels are read live: a classification write does not touch this slot.
const cachedNodes = async (sql, revision) => cached(sql, "admin-topics-nodes", revision, () => nodes(sql));

/** The marker the origin's projection copy and sync read: from the first write on, they leave the topic store to this route. */
const ownerStmt = (now) => ({
  sql: "INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('topic_store', 'owner', 'worker', ?) ON CONFLICT(namespace, key) DO NOTHING",
  params: [now],
});

function labelOf(row) {
  return {
    kind: row.kind, contentId: row.content_id, topicId: row.topic_id, subId: row.sub_id, tags: JSON.parse(row.tags),
    status: row.status, source: row.source, model: row.model, confidence: row.confidence, locked: row.locked === 1, updatedAt: row.updated_at,
  };
}

async function labels(sql) {
  const rows = await sql.prepare("SELECT kind, content_id, topic_id, sub_id, tags, status, source, model, confidence, locked, updated_at FROM topic_labels ORDER BY updated_at, kind, content_id").all();
  return rows.map(labelOf);
}

function tree(rows) {
  return rows.filter((row) => !row.parent_id).map((parent) => ({
    id: parent.id, name: parent.name, intro: parent.intro, position: parent.position,
    children: rows.filter((row) => row.parent_id === parent.id).map((child) => ({ id: child.id, name: child.name, intro: child.intro, position: child.position })),
  }));
}

function humanLabel(item, now) {
  const tags = normalizeTags(item.tags);
  const tagText = JSON.stringify(tags);
  return [
    {
      sql: `INSERT INTO topic_labels(kind, content_id, topic_id, sub_id, tags, status, source, model, confidence, locked, updated_at)
        VALUES (?,?,?,?,?,'applied','human',NULL,NULL,1,?)
        ON CONFLICT(kind, content_id) DO UPDATE SET topic_id=excluded.topic_id, sub_id=excluded.sub_id, tags=excluded.tags, status='applied',
          source='human', model=NULL, confidence=NULL, locked=1, updated_at=excluded.updated_at`,
      params: [item.kind, item.contentId, item.topicId, item.subId ?? null, tagText, now],
    },
  ];
}

/** The origin's assign() checks for a human write: a top-level primary folder and a child of it. */
function checkTarget(rows, item) {
  assignmentContentId(item.kind, item.contentId);
  if (item.subId !== null && item.subId !== undefined && !TOPIC_ID.test(item.subId)) refuse("assignment subfolder invalid");
  const topic = rows.find((row) => row.id === item.topicId);
  if (!topic || topic.parent_id) refuse("primary topic must be a top-level folder");
  if (item.subId) {
    const sub = rows.find((row) => row.id === item.subId);
    if (!sub || sub.parent_id !== topic.id) refuse("subfolder is not in that topic");
  }
}

function insertNode(rows, input, now) {
  if (!isFolderId(input.id)) refuse(`invalid topic ${input.id}`);
  topicText(input.name, input.intro);
  if (rows.some((row) => row.id === input.id)) refuse(`topic exists ${input.id}`);
  if (input.parentId) {
    const parent = rows.find((row) => row.id === input.parentId);
    if (!parent) refuse("parent topic missing");
    if (parent.parent_id) refuse("topic folders are only two levels deep");
  }
  const siblings = rows.filter((row) => (row.parent_id ?? "") === (input.parentId ?? ""));
  const position = siblings.reduce((max, row) => Math.max(max, row.position), -1) + 1;
  return [{ sql: "INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?)", params: [input.id, input.name, input.intro, input.parentId ?? null, position, now, now] }];
}

async function entrySteps(sql, topicId, stepMap, moveTo) {
  if (stepMap.size === 0 && !moveTo) return [];
  const rows = await sql.prepare("SELECT id, step FROM entries WHERE topic_id = ?").bind(topicId).all();
  const pending = await sql.prepare("SELECT id AS entry_id, pending_payload AS payload FROM entries WHERE pending_at IS NOT NULL").all();
  return reindexStatements(rows, pending, topicId, stepMap, moveTo);
}

function siblingsOf(rows, parentId) {
  return rows.filter((row) => (row.parent_id ?? "") === (parentId ?? "")).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
}

function refs(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_ITEMS) return undefined;
  const out = [];
  for (const row of value) {
    if (!row || typeof row !== "object") return undefined;
    const { kind, id } = row;
    if ((kind !== "qa" && kind !== "knowledge") || typeof id !== "string" || !id) return undefined;
    if (out.some((item) => item.kind === kind && item.id === id)) return undefined;
    out.push({ kind, id });
  }
  return out;
}

/** Statements for one admin write, or a reply when the body is wrong. Throws Refused for catalog mistakes. */
async function mutation(body, sql, now) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return TOPIC_BAD;
  const rows = await nodes(sql);
  const op = body.op;
  if (op === "create") {
    if (typeof body.id !== "string" || typeof body.name !== "string") return TOPIC_BAD;
    if (body.intro !== undefined && typeof body.intro !== "string") return TOPIC_BAD;
    if (body.parentId !== undefined && body.parentId !== null && typeof body.parentId !== "string") return TOPIC_BAD;
    return { stmts: insertNode(rows, { id: body.id, name: body.name, intro: typeof body.intro === "string" ? body.intro : "", parentId: typeof body.parentId === "string" ? body.parentId : null }, now), ok: { ok: true } };
  }
  if (op === "rename" || op === "intro") {
    if (typeof body.id !== "string") return TOPIC_BAD;
    if (op === "rename" && typeof body.name !== "string") return TOPIC_BAD;
    if (op === "intro" && typeof body.intro !== "string") return TOPIC_BAD;
    const row = rows.find((item) => item.id === body.id);
    if (!row) refuse("topic missing");
    const name = op === "rename" ? body.name : row.name;
    const intro = op === "intro" ? body.intro : row.intro;
    topicText(name, intro);
    return { stmts: [{ sql: "UPDATE topic_nodes SET name = ?, intro = ?, updated_at = ? WHERE id = ?", params: [name, intro, now, row.id] }], ok: { ok: true } };
  }
  if (op === "reorder") {
    if (body.parentId !== null && typeof body.parentId !== "string") return TOPIC_BAD;
    if (!Array.isArray(body.ids) || body.ids.some((id) => typeof id !== "string")) return TOPIC_BAD;
    const parentId = body.parentId;
    const siblings = siblingsOf(rows, parentId);
    const ids = body.ids;
    if (ids.length !== siblings.length || new Set(ids).size !== ids.length || ids.some((id) => !siblings.some((row) => row.id === id))) refuse("topic order invalid");
    const previous = new Map(siblings.map((row, index) => [row.id, index]));
    const stmts = siblings.map((row) => ({ sql: "UPDATE topic_nodes SET position = position + 100000 WHERE id = ?", params: [row.id] }));
    const stepMap = new Map();
    ids.forEach((id, index) => {
      stmts.push({ sql: "UPDATE topic_nodes SET position = ?, updated_at = ? WHERE id = ?", params: [index, now, id] });
      if (parentId) stepMap.set(previous.get(id), index);
    });
    if (parentId) stmts.push(...await entrySteps(sql, parentId, stepMap));
    return { stmts, ok: { ok: true } };
  }
  if (op === "merge") {
    if (typeof body.from !== "string" || typeof body.into !== "string") return TOPIC_BAD;
    const source = rows.find((row) => row.id === body.from);
    const target = rows.find((row) => row.id === body.into);
    if (!source || !target) refuse("topic missing");
    if (source.parent_id || target.parent_id) refuse("only top-level folders merge");
    if (source.id === target.id) refuse("topic merge target");
    const intoKids = siblingsOf(rows, target.id);
    const fromKids = siblingsOf(rows, source.id);
    const survivorByName = new Map(intoKids.map((kid) => [kid.name, kid]));
    const stepMap = new Map();
    const reparented = [];
    fromKids.forEach((kid, oldIndex) => {
      const survivor = survivorByName.get(kid.name);
      if (survivor) stepMap.set(oldIndex, intoKids.findIndex((row) => row.id === survivor.id));
      else { stepMap.set(oldIndex, intoKids.length + reparented.length); reparented.push(kid); }
    });
    const all = await labels(sql);
    const subMoves = new Map(fromKids.flatMap((kid) => { const survivor = survivorByName.get(kid.name); return survivor ? [[kid.id, survivor.id]] : []; }));
    const stmts = [...intoKids, ...fromKids].map((row) => ({ sql: "UPDATE topic_nodes SET position = position + 100000 WHERE id = ?", params: [row.id] }));
    for (const kid of reparented) stmts.push({ sql: "UPDATE topic_nodes SET parent_id = ?, position = ? WHERE id = ?", params: [target.id, 200000 + reparented.indexOf(kid), kid.id] });
    // Labels move before the duplicate children and the source folder are deleted (ON DELETE RESTRICT).
    const moving = all.filter((row) => row.topicId === source.id);
    for (const row of all) {
      if (row.topicId === source.id) continue;
      if (row.subId && subMoves.has(row.subId)) stmts.push({ sql: "UPDATE topic_labels SET sub_id = ? WHERE kind = ? AND content_id = ?", params: [subMoves.get(row.subId), row.kind, row.contentId] });
    }
    for (const row of moving) {
      const subId = row.subId && subMoves.has(row.subId) ? subMoves.get(row.subId) : row.subId;
      stmts.push(...humanLabel({ kind: row.kind, contentId: row.contentId, topicId: target.id, subId, tags: row.tags }, now));
    }
    for (const kid of fromKids) if (survivorByName.has(kid.name)) stmts.push({ sql: "DELETE FROM topic_nodes WHERE id = ?", params: [kid.id] });
    [...intoKids, ...reparented].forEach((kid, index) => stmts.push({ sql: "UPDATE topic_nodes SET position = ?, updated_at = ? WHERE id = ?", params: [index, now, kid.id] }));
    stmts.push({ sql: "DELETE FROM topic_nodes WHERE id = ?", params: [source.id] });
    stmts.push(...await entrySteps(sql, source.id, stepMap, target.id));
    return { stmts, ok: { ok: true } };
  }
  if (op === "move" || op === "confirm") {
    const picked = refs(body.items);
    if (!picked) return TOPIC_BAD;
    const all = new Map((await labels(sql)).map((row) => [`${row.kind}:${row.contentId}`, row]));
    const stmts = [];
    if (op === "confirm") {
      let changed = 0;
      for (const item of picked) {
        const existing = all.get(`${item.kind}:${item.id}`);
        if (!existing) refuse("assignment missing");
        if (existing.locked && existing.status === "applied") continue;
        checkTarget(rows, existing);
        stmts.push(...humanLabel(existing, now));
        changed++;
      }
      return { stmts, ok: { ok: true, changed } };
    }
    if (typeof body.topicId !== "string") return TOPIC_BAD;
    if (body.subId !== undefined && body.subId !== null && typeof body.subId !== "string") return TOPIC_BAD;
    const subId = typeof body.subId === "string" ? body.subId : null;
    for (const item of picked) {
      const next = { kind: item.kind, contentId: item.id, topicId: body.topicId, subId, tags: all.get(`${item.kind}:${item.id}`)?.tags ?? [] };
      checkTarget(rows, next);
      stmts.push(...humanLabel(next, now));
    }
    return { stmts, ok: { ok: true, changed: picked.length } };
  }
  return TOPIC_BAD;
}

async function catalog(sql) {
  const rows = await cachedNodes(sql, await projectionRevision(sql, "topics"));
  const counts = await sql.prepare("SELECT topic_id, sub_id, kind, status, count(*) AS n FROM topic_labels GROUP BY topic_id, sub_id, kind, status").all();
  const sum = (match) => counts.reduce((total, row) => total + (match(row) ? row.n : 0), 0);
  return {
    items: tree(rows).map((topic) => ({
      id: topic.id, name: topic.name, intro: topic.intro, position: topic.position,
      qaCount: sum((row) => row.topic_id === topic.id && row.kind === "qa"),
      knowledgeCount: sum((row) => row.topic_id === topic.id && row.kind === "knowledge"),
      pendingCount: sum((row) => row.topic_id === topic.id && row.status === "pending"),
      children: topic.children.map((child) => ({ ...child, pendingCount: sum((row) => row.topic_id === topic.id && row.sub_id === child.id && row.status === "pending") })),
    })),
  };
}

const MISSING = "可能已撤下或尚未收录";
const IN_CHUNK = 50;
const marks = (n) => Array(n).fill("?").join(",");

async function selectIn(sql, statement, ids) {
  const unique = [...new Set(ids)];
  const out = [];
  for (let i = 0; i < unique.length; i += IN_CHUNK) {
    const part = unique.slice(i, i + IN_CHUNK);
    out.push(...await sql.prepare(statement(part.length)).bind(...part).all());
  }
  return out;
}

function messageTitle(id, payload) {
  let row;
  try { row = JSON.parse(payload); } catch { return undefined; }
  if (!row || row.id !== id || typeof row.text !== "string" || publicRisk(row.text)) return undefined;
  return cleanPublicText(row.text);
}

function knowledgeTitle(id, payload) {
  let row;
  try { row = JSON.parse(payload); } catch { return undefined; }
  if (!row || row.id !== id || typeof row.topic !== "string" || typeof row.summary !== "string") return undefined;
  if (publicRisk(row.topic) || publicRisk(row.summary)) return undefined;
  return { title: cleanPublicText(row.topic), excerpt: cleanPublicText(row.summary) };
}

async function messageTexts(sql, ids) {
  const texts = new Map();
  for (const row of await selectIn(sql, (n) => `SELECT id, text FROM public_messages WHERE id IN (${marks(n)})`, ids)) texts.set(row.id, row.text);
  const missing = [...new Set(ids)].filter((id) => !texts.has(id));
  for (const row of await selectIn(sql, (n) => `SELECT id, payload FROM review_candidates WHERE kind = 'message' AND id IN (${marks(n)})`, missing)) {
    const text = messageTitle(row.id, row.payload);
    if (text !== undefined) texts.set(row.id, text);
  }
  return texts;
}

/**
 * Titles for this page's ids. Public rows first, then review candidates.
 * Not a full join.
 */
async function pageTitles(sql, rows) {
  const map = new Map();
  const qa = [...new Set(rows.filter((row) => row.kind === "qa").map((row) => row.contentId))];
  const knowledge = [...new Set(rows.filter((row) => row.kind === "knowledge").map((row) => row.contentId))];
  for (const row of await selectIn(sql, (n) => `SELECT id, topic AS title, summary AS excerpt FROM public_knowledge WHERE id IN (${marks(n)})`, knowledge)) {
    map.set(`knowledge:${row.id}`, { title: row.title, excerpt: row.excerpt });
  }
  const hiddenKnowledge = knowledge.filter((id) => !map.has(`knowledge:${id}`));
  for (const row of await selectIn(sql, (n) => `SELECT id, payload FROM review_candidates WHERE kind = 'knowledge' AND id IN (${marks(n)})`, hiddenKnowledge)) {
    const found = knowledgeTitle(row.id, row.payload);
    if (found) map.set(`knowledge:${row.id}`, found);
  }
  if (!qa.length) return map;
  const byQuestion = new Map();
  for (const row of await selectIn(sql, (n) => `SELECT question_id, answer_id FROM public_turns WHERE question_id IN (${marks(n)})`, qa)) {
    byQuestion.set(row.question_id, row.answer_id);
  }
  const byAnswer = new Map();
  for (const row of await selectIn(sql, (n) => `SELECT question_id, answer_id FROM public_turns WHERE answer_id IN (${marks(n)})`, qa.filter((id) => !byQuestion.has(id)))) {
    if (!byAnswer.has(row.answer_id)) byAnswer.set(row.answer_id, row.question_id);
  }
  const messageIds = [...qa];
  for (const [question, answer] of byQuestion) messageIds.push(question, answer);
  for (const [answer, question] of byAnswer) messageIds.push(question, answer);
  const texts = await messageTexts(sql, messageIds);
  for (const id of qa) {
    if (byQuestion.has(id) && texts.has(id)) {
      map.set(`qa:${id}`, { title: texts.get(id), excerpt: texts.get(byQuestion.get(id)) ?? "" });
      continue;
    }
    const questionId = byAnswer.get(id);
    if (questionId && texts.has(questionId)) {
      map.set(`qa:${id}`, { title: texts.get(questionId), excerpt: texts.get(id) ?? "" });
      continue;
    }
    if (texts.has(id)) map.set(`qa:${id}`, { title: texts.get(id), excerpt: "" });
  }
  return map;
}

async function items(params, sql) {
  const allowed = new Set(["topic", "sub", "status", "kind", "page", "pageSize"]);
  for (const key of params.keys()) if (!allowed.has(key) || params.getAll(key).length > 1) return TOPIC_BAD;
  const topic = params.get("topic");
  const sub = params.get("sub");
  const status = params.get("status") ?? "all";
  const kind = params.get("kind") ?? "all";
  const page = Math.floor(Number(params.get("page") ?? "1"));
  const pageSize = Math.floor(Number(params.get("pageSize") ?? "20"));
  if (status !== "all" && status !== "applied" && status !== "pending") return TOPIC_BAD;
  if (kind !== "all" && kind !== "qa" && kind !== "knowledge") return TOPIC_BAD;
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 50) return TOPIC_BAD;
  const revision = await projectionRevision(sql, "topics");
  const catalogTree = tree(await cachedNodes(sql, revision));
  if (topic && !catalogTree.some((row) => row.id === topic)) return TOPIC_MISSING;
  if (sub && !catalogTree.some((row) => row.id === topic && row.children.some((child) => child.id === sub))) return TOPIC_BAD;
  if (!topic && sub) return TOPIC_BAD;
  // One statement: the page and, on every row, the total.
  const where = "WHERE (? = '' OR topic_id = ?) AND (? = '' OR sub_id = ?) AND (? = 'all' OR status = ?) AND (? = 'all' OR kind = ?)";
  const binds = [topic ?? "", topic ?? "", sub ?? "", sub ?? "", status, status, kind, kind];
  const start = (page - 1) * pageSize;
  const hits = await sql.prepare(`SELECT kind, content_id, topic_id, sub_id, tags, status, source, model, confidence, locked, updated_at, count(*) OVER () AS total
    FROM topic_labels ${where} ORDER BY updated_at DESC, kind, content_id LIMIT ? OFFSET ?`).bind(...binds, pageSize, start).all();
  // Past the last page no row carries the total.
  const total = hits.length ? hits[0].total : start ? (await sql.prepare(`SELECT count(*) AS n FROM topic_labels ${where}`).bind(...binds).first()).n : 0;
  const rows = hits.map(labelOf);
  const known = rows.length ? await pageTitles(sql, rows) : new Map();
  return {
    status: 200,
    body: {
      items: rows.map((row) => {
        const found = known.get(`${row.kind}:${row.contentId}`);
        return {
          kind: row.kind, id: row.contentId,
          title: clip(found?.title ?? `${row.kind} ${row.contentId}`, 80),
          excerpt: clip(found ? found.excerpt : MISSING, 160),
          topicId: row.topicId, subId: row.subId, tags: row.tags, status: row.status, source: row.source, confidence: row.confidence, locked: row.locked, updatedAt: row.updatedAt,
        };
      }),
      total, page, pageSize,
    },
  };
}

export async function handleAdminTopics(request, env) {
  const gate = await adminGate(request, env);
  if (gate instanceof Response) return gate;
  const sql = sqlOf(env);
  if (!sql) return json(503, { error: "话题暂不可用" });
  const url = new URL(request.url);
  const path = url.pathname;
  try {
    if (request.method === "GET" && path === "/api/topics") {
      if ([...url.searchParams.keys()].length) return reply(TOPIC_BAD);
      return json(200, await catalog(sql));
    }
    if (request.method === "GET" && path === "/api/topics/items") return reply(await items(url.searchParams, sql));
    if (request.method === "POST" && path === "/api/topics") {
      const body = await readJson(request);
      if (body === undefined) return json(400, { error: "请求格式不正确" });
      const now = new Date().toISOString();
      const out = await mutation(body, sql, now);
      if (!out.stmts) return reply(out);
      if (out.stmts.length) {
        const bumps = [bumpProjectionRevisionStmt("topics", now)];
        if (out.stmts.some((stmt) => /\bUPDATE\s+entries\b/i.test(stmt.sql))) bumps.push(bumpProjectionRevisionStmt("entries", now));
        await runBatch(sql, [...out.stmts, ownerStmt(now), ...bumps]);
      }
      return json(200, out.ok);
    }
    return reply(TOPIC_BAD);
  } catch (error) {
    const known = error instanceof Refused || error instanceof Error ? topicFailure(error) : null;
    if (known) return reply(known);
    console.error({ event: "admin_topics_failed", reason: String(error?.name || "Error") });
    return json(503, { error: "话题暂不可用" });
  }
}
