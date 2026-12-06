/**
 * #1201: the weekly knowledge-gap leaderboard job. The reports Worker's Monday Cron (and its manual /knowledge-gaps)
 * calls POST /knowledge-gaps/run here through the GROUP_REPORTS service binding, with the window of the week just ended;
 * this Worker has no public address. Stored signals (search zero, web no_answer, web partial miss) come from D1
 * knowledge_gap_signals (0057 / 0083, already redacted). The group signal is read here from group_agent_turns
 * (status not ok, or fallback) and group_messages (the asker's text, near-duplicate re-asks, and — for an ok
 * answer that is not a full miss — one partial-miss phrase from the delivered text, #1694). Only redacted
 * phrases, topics and counts are written (knowledge_gap_weekly) and read back (GET /knowledge-gaps/weekly).
 * Off unless KNOWLEDGE_GAP=on.
 */
import { d1Sql, type SqlDb } from "../db/sql.js";
import { redactTerm } from "../analytics/umami-summary.js";
import { buildBoard, clusterStats, redactPhrase, similarity, normalize, type BoardOptions, type CoverSource, type GapSignal, type GapTopic } from "../knowledge-gap/board.js";
import { formatChannels, parseChannels } from "../knowledge-gap/channels.js";
import { gapIgnoreFromEnv, ignoredGapTerm, type GapIgnore } from "../knowledge-gap/ignore.js";
import { isNoAnswer } from "../knowledge-gap/no-answer.js";
import { partialMissPhrase } from "../knowledge-gap/partial-miss.js";
import { coverThreshold, findCoverage } from "../knowledge-gap/coverage.js";
import { readRecurrence, recurrenceTopics, sameByText, sameByVector } from "../knowledge-gap/recurrence.js";
import { CLUSTER_THRESHOLD, workersAiEmbedder, type AiLike, type Embedder } from "../knowledge-gap/vector.js";
import { groupLabel } from "./group-label.js";
import { cloudReportGroup, type ReportStepEnv } from "./report-steps.js";

export const KNOWLEDGE_GAP_RUN_PATH = "/knowledge-gaps/run";
export const KNOWLEDGE_GAP_READ_PATH = "/knowledge-gaps/weekly";
export const KNOWLEDGE_GAP_RECURRENCE_PATH = "/knowledge-gaps/recurrence";

export interface KnowledgeGapEnv extends ReportStepEnv {
  /** "on": the job runs and the read-only output answers. Anything else: both say disabled. */
  KNOWLEDGE_GAP?: string;
  /** "on": cluster with bge-m3 vectors and judge "the site has it" by vector (#1203). Needs the AI binding; otherwise the keyword board. */
  KNOWLEDGE_GAP_VECTOR?: string;
  /** Cosine at which a site title counts as already answering a phrase; default 0.78 (#1203). Tune on staging data. */
  KNOWLEDGE_GAP_COVER_THRESHOLD?: string;
  /** Comma-separated extra probe terms to drop, or "off" to keep the built-in patterns too (#1658). */
  KNOWLEDGE_GAP_IGNORE?: string;
  AI?: AiLike;
  /** Legacy salt kept for historical groupLabel hash compatibility with existing rows. */
  CF_AIG_GROUP_SALT?: string;
  DASHBOARD_PSEUDONYM_SECRET?: string;
}

type Log = (event: string, data: Record<string, unknown>) => void;
const defaultLog: Log = (event, data) => console.log(JSON.stringify({ event, ...data }));
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY = 86_400_000;
const REASK_MS = 10 * 60_000;
const REASK_SIMILARITY = 0.6;
const MAX_TURNS = 5000;
const MAX_VECTOR_PHRASES = 400;
const IN_CHUNK = 80;

const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
const isMonday = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay() === 1;

/** The week the report calendar (Asia/Shanghai) calls from..to, as UTC instants; null unless it is a Monday-to-Sunday week. */
export function weekBounds(from: unknown, to: unknown): { week: string; start: string; end: string } | null {
  if (typeof from !== "string" || typeof to !== "string" || !DATE.test(from) || !DATE.test(to)) return null;
  if (addDays(from, 0) !== from || !isMonday(from) || to !== addDays(from, 6)) return null;
  return { week: from, start: new Date(`${from}T00:00:00+08:00`).toISOString(), end: new Date(`${addDays(to, 1)}T00:00:00+08:00`).toISOString() };
}

interface TurnRow { turn_id: string; at: string; status: string; fallback: number }
interface MessageRow { turn_id: string; user_id: number; text: string }

/**
 * Whether the public web corpus holds this phrase: up to three non-overlapping 3-character windows of it must all match
 * one row (FTS5 trigram needs 3 characters). A heuristic, not a verdict; it only decides retrieval vs. missing content.
 */
export async function siteHolds(sql: SqlDb, text: string): Promise<boolean> {
  const chars = [...normalize(text).replace(/\s/g, "")];
  if (chars.length < 3) return false;
  const windows: string[] = [];
  for (let i = 0; i + 3 <= chars.length && windows.length < 3; i += Math.max(3, Math.floor(chars.length / 3))) windows.push(chars.slice(i, i + 3).join(""));
  const query = windows.map((w) => `"${w.replace(/"/g, '""')}"`).join(" AND ");
  try {
    return (await sql.prepare("SELECT 1 AS hit FROM public_qa_fts WHERE public_qa_fts MATCH ? LIMIT 1").bind(query).first<{ hit: number }>()) !== null;
  } catch { return false; }
}

const STORED_CHANNELS = new Set(["search_zero", "web_no_answer", "web_partial_miss"]);

async function messagesFor(sql: SqlDb, group: number, ids: readonly string[], role: "user" | "bot"): Promise<MessageRow[]> {
  const messages: MessageRow[] = [];
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const part = ids.slice(i, i + IN_CHUNK);
    const rows = await sql.prepare(
      `SELECT turn_id, user_id, text FROM group_messages WHERE group_id = ? AND role = ? AND private_knowledge = 0 AND audit_only = 0 AND jev = 0
       AND turn_id IN (${part.map(() => "?").join(",")}) ORDER BY seq`,
    ).bind(group, role, ...part).all<MessageRow>();
    messages.push(...rows);
  }
  return messages;
}

/**
 * One partial-miss phrase per delivered ok answer that is not a full miss (#1694). The phrase is redactTerm'd
 * before it leaves this function. A full no_answer is not recorded here (the turn's no_answer flag is separate).
 */
function partialFromAnswers(texts: readonly string[]): GapSignal | null {
  const whole = texts.length > 1 ? texts.join("\n") : texts[0] ?? "";
  // 只看拼起来的回答。单独一句「没有查到」会让 isNoAnswer 为真，但同一轮里已经有别的内容时，整条并不是没答上。
  if (isNoAnswer({ status: "ok", answer: whole })) return null;
  const pieces = texts.length > 1 ? [...texts, whole] : texts;
  for (const text of pieces) {
    const phrase = partialMissPhrase(text);
    const safe = phrase ? redactTerm(phrase) : null;
    if (safe) return { channel: "group_partial_miss", text: safe, n: 1 };
  }
  return null;
}

/** The group signals of one window: turns that were not answered normally, near-duplicate re-asks, and partial misses. */
export async function collectGroupSignals(sql: SqlDb, input: { group: number; label: string; start: string; end: string }): Promise<GapSignal[]> {
  const results = await sql.prepare(
    "SELECT turn_id, at, status, fallback FROM group_agent_turns WHERE grp = ? AND at >= ? AND at < ? ORDER BY at LIMIT ?",
  ).bind(input.label, input.start, input.end, MAX_TURNS).all<TurnRow>();
  const turns = new Map(results.map((t) => [t.turn_id, t]));
  const messages: MessageRow[] = [];
  const ids = [...turns.keys()];
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const part = ids.slice(i, i + IN_CHUNK);
    const rows = await sql.prepare(
      `SELECT turn_id, user_id, text FROM group_messages WHERE group_id = ? AND role = 'user' AND private_knowledge = 0 AND audit_only = 0 AND jev = 0
       AND turn_id IN (${part.map(() => "?").join(",")})`,
    ).bind(input.group, ...part).all<MessageRow>();
    messages.push(...rows);
  }
  const signals: GapSignal[] = [];
  const byUser = new Map<number, Array<{ at: number; text: string }>>();
  for (const m of messages) {
    const turn = turns.get(m.turn_id);
    const text = redactPhrase(m.text);
    if (!turn || !text) continue;
    if (turn.status !== "ok" || turn.fallback === 1) signals.push({ channel: "group_unanswered", text, n: 1 });
    const at = Date.parse(turn.at);
    const earlier = byUser.get(Number(m.user_id)) ?? [];
    if (earlier.some((e) => at - e.at >= 0 && at - e.at <= REASK_MS && similarity(e.text, text) >= REASK_SIMILARITY)) signals.push({ channel: "group_reask", text, n: 1 });
    earlier.push({ at, text });
    byUser.set(Number(m.user_id), earlier);
  }
  const bots = await messagesFor(sql, input.group, ids, "bot");
  const byTurn = new Map<string, string[]>();
  for (const row of bots) {
    const turn = turns.get(row.turn_id);
    if (!turn || turn.status !== "ok" || turn.fallback === 1) continue;
    const list = byTurn.get(row.turn_id) ?? [];
    list.push(row.text);
    byTurn.set(row.turn_id, list);
  }
  for (const turnId of [...byTurn.keys()].sort()) {
    const signal = partialFromAnswers(byTurn.get(turnId)!);
    if (signal) signals.push(signal);
  }
  return signals;
}

export async function collectStoredSignals(sql: SqlDb, week: string, ignore?: GapIgnore): Promise<GapSignal[]> {
  const rows = await sql.prepare("SELECT channel, text, n, retrieved FROM knowledge_gap_signals WHERE week = ?").bind(week).all<{ channel: string; text: string; n: number; retrieved: number }>();
  return rows.flatMap((r) => {
    if (!STORED_CHANNELS.has(r.channel)) return [];
    const signal: GapSignal = { channel: r.channel as GapSignal["channel"], text: String(r.text), n: Number(r.n), retrieved: Number(r.retrieved) === 1 };
    return ignoredGapTerm(signal.text, ignore) ? [] : [signal];
  });
}

/** The week's board replaces whatever was written for that week before: a rerun gives the same rows. */
export async function writeBoard(sql: SqlDb, week: string, topics: readonly GapTopic[], now: Date): Promise<void> {
  const at = now.toISOString();
  await sql.batch([
    sql.prepare("DELETE FROM knowledge_gap_weekly WHERE week = ?").bind(week),
    ...topics.map((t) => sql.prepare(
      "INSERT INTO knowledge_gap_weekly (week, rank, topic, kind, count, score, samples, built_at, covered_by, variants, cluster_by, channels) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(week, t.rank, t.topic, t.kind, t.count, t.score, JSON.stringify(t.samples), at, t.coveredBy, t.variants, t.clusterBy, formatChannels(t.channels))),
  ]);
}

export async function readBoard(sql: SqlDb, week: string): Promise<GapTopic[]> {
  const rows = await sql.prepare("SELECT rank, topic, kind, count, score, samples, covered_by, variants, cluster_by, channels FROM knowledge_gap_weekly WHERE week = ? ORDER BY rank").bind(week).all<{ rank: number; topic: string; kind: string; count: number; score: number; samples: string; covered_by: string; variants: number; cluster_by: string; channels: string }>();
  return rows.map((r) => ({
    rank: Number(r.rank), topic: String(r.topic), kind: r.kind === "retrieval" ? "retrieval" : "missing_content", count: Number(r.count), score: Number(r.score), samples: parseSamples(r.samples),
    channels: parseChannels(r.channels),
    coveredBy: r.kind === "retrieval" && (r.covered_by === "essence" || r.covered_by === "entry" || r.covered_by === "qa") ? (r.covered_by as CoverSource) : "",
    variants: Math.max(1, Number(r.variants) || 1), clusterBy: r.cluster_by === "vector" ? "vector" : "keyword",
  }));
}

function parseSamples(raw: string): string[] {
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : []; } catch { return []; }
}

export interface KnowledgeGapResult {
  status: "ok" | "disabled" | "unbound"; week?: string; topics?: number; signals?: { group: number; stored: number };
  /** Vector mode only: counts of topics and single-phrasing fragments, keyword clustering vs. vector clustering, over the same signals. */
  cluster?: { phrases: number; keyword: { topics: number; fragments: number }; vector: { topics: number; fragments: number }; covered: number };
}

const on = (value: string | undefined) => (value ?? "").trim().toLowerCase() === "on";

/** The embedder for this run: the injected one (tests), else Workers AI bge-m3, only when KNOWLEDGE_GAP_VECTOR=on. */
function embedderFor(env: KnowledgeGapEnv, injected?: Embedder | null): Embedder | null {
  if (!on(env.KNOWLEDGE_GAP_VECTOR)) return null;
  return injected ?? workersAiEmbedder(env.AI);
}

export async function runKnowledgeGap(env: KnowledgeGapEnv, window: { from: string; to: string }, log: Log = defaultLog, now: Date = new Date(), embedder?: Embedder | null): Promise<KnowledgeGapResult> {
  if (!on(env.KNOWLEDGE_GAP)) return { status: "disabled" };
  const bounds = weekBounds(window.from, window.to);
  if (!bounds) throw new RangeError("invalid_window");
  if (!env.DB) return { status: "unbound" };
  const sql = d1Sql(env.DB);
  const stored = await collectStoredSignals(sql, bounds.week, gapIgnoreFromEnv(env));
  const group = cloudReportGroup(env);
  // Keep CF_AIG_GROUP_SALT fallback for historical groupLabel hash compatibility.
  const salt = env.CF_AIG_GROUP_SALT || env.DASHBOARD_PSEUDONYM_SECRET || undefined;
  const fromGroup = group !== undefined && salt
    ? await collectGroupSignals(sql, { group, label: await groupLabel(String(group), salt), start: bounds.start, end: bounds.end })
    : [];
  const signals = [...stored, ...fromGroup];
  const embed = embedderFor(env, embedder);
  const vectors = embed ? await phraseVectors(embed, signals) : undefined;
  let options: BoardOptions = {};
  let cluster: KnowledgeGapResult["cluster"];
  if (vectors) {
    // #1203: vectors cluster the phrasings, and the site's own essences / entries / Q&A decide "the site has it".
    const distinct = distinctPhrases(signals);
    const covers = await findCoverage(sql, distinct, vectors, embed, coverThreshold(env.KNOWLEDGE_GAP_COVER_THRESHOLD));
    options = { vectors, covers };
    const before = clusterStats(signals), after = clusterStats(signals, vectors);
    cluster = { phrases: after.phrases, keyword: { topics: before.topics, fragments: before.fragments }, vector: { topics: after.topics, fragments: after.fragments }, covered: covers.size };
  } else {
    // Group phrases have no retrieval flag of their own: ask the corpus once per distinct phrase.
    const checked = new Map<string, boolean>();
    for (const s of signals) {
      if (s.retrieved !== undefined) continue;
      if (!checked.has(s.text)) checked.set(s.text, await siteHolds(sql, s.text));
      s.retrieved = checked.get(s.text);
    }
  }
  const topics = buildBoard(signals, options);
  await writeBoard(sql, bounds.week, topics, now);
  log("knowledge_gap_built", { week: bounds.week, topics: topics.length, group: fromGroup.length, stored: stored.length, clusterBy: vectors ? "vector" : "keyword", ...(cluster ? { cluster } : {}) });
  return { status: "ok", week: bounds.week, topics: topics.length, signals: { group: fromGroup.length, stored: stored.length }, ...(cluster ? { cluster } : {}) };
}

/** Distinct redacted phrases of the signals with their total counts, most asked first. */
function distinctPhrases(signals: readonly GapSignal[]): Array<{ text: string; n: number }> {
  const counts = new Map<string, number>();
  for (const s of signals) {
    const text = redactPhrase(s.text);
    if (text) counts.set(text, (counts.get(text) ?? 0) + Math.max(0, Math.floor(s.n) || 0));
  }
  return [...counts].map(([text, n]) => ({ text, n })).sort((a, b) => b.n - a.n || (a.text < b.text ? -1 : 1));
}

/** bge-m3 vector of the most asked phrases; undefined when the model cannot be reached (the board then clusters by keyword). */
async function phraseVectors(embed: Embedder, signals: readonly GapSignal[]): Promise<Map<string, number[]> | undefined> {
  const texts = distinctPhrases(signals).slice(0, MAX_VECTOR_PHRASES).map((p) => p.text);
  if (texts.length === 0) return undefined;
  const vectors = await embed(texts);
  if (!vectors || vectors.length !== texts.length) return undefined;
  return new Map(texts.map((t, i) => [t, vectors[i]]));
}

/**
 * GET /knowledge-gaps/recurrence: per week of fills, how many filled topics came back on a board within 14 days (#1203).
 * Topics are the same when the text is equal, or, in vector mode, when their bge-m3 vectors are as close as one cluster.
 */
export async function recurrence(env: KnowledgeGapEnv, now: Date = new Date(), embedder?: Embedder | null) {
  const sql = d1Sql(env.DB!);
  const embed = embedderFor(env, embedder);
  let same = sameByText;
  if (embed) {
    const topics = (await recurrenceTopics(sql)).slice(0, MAX_VECTOR_PHRASES);
    const vectors = topics.length > 0 ? await embed(topics) : null;
    if (vectors && vectors.length === topics.length) same = sameByVector(new Map(topics.map((t, i) => [t, vectors[i]])), CLUSTER_THRESHOLD);
  }
  return readRecurrence(sql, now, same);
}

/** POST /knowledge-gaps/run {from, to} builds the week; GET /knowledge-gaps/weekly?week=YYYY-MM-DD reads it. Status fields only. */
export async function handleKnowledgeGap(request: Request, env: KnowledgeGapEnv, log: Log = defaultLog): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === KNOWLEDGE_GAP_READ_PATH && request.method === "GET") {
    if (!on(env.KNOWLEDGE_GAP)) return json(200, { status: "disabled" });
    const week = url.searchParams.get("week") ?? "";
    if (!DATE.test(week) || !env.DB) return json(400, { error: "invalid_week" });
    try { return json(200, { status: "ok", week, topics: await readBoard(d1Sql(env.DB), week) }); } catch { return json(500, { error: "read_failed" }); }
  }
  if (url.pathname === KNOWLEDGE_GAP_RECURRENCE_PATH && request.method === "GET") {
    if (!on(env.KNOWLEDGE_GAP)) return json(200, { status: "disabled" });
    if (!env.DB) return json(503, { error: "unbound" });
    try { return json(200, { status: "ok", ...(await recurrence(env)) }); } catch { return json(500, { error: "read_failed" }); }
  }
  if (url.pathname !== KNOWLEDGE_GAP_RUN_PATH || request.method !== "POST") return json(404, { error: "not_found" });
  const text = await request.text();
  let body: { from?: unknown; to?: unknown } | null;
  try { body = text.length <= 1024 ? JSON.parse(text) : null; } catch { body = null; }
  if (!body || !weekBounds(body.from, body.to)) return json(400, { error: "invalid_window" });
  try {
    return json(200, await runKnowledgeGap(env, { from: String(body.from), to: String(body.to) }, log));
  } catch (error) {
    log("knowledge_gap_failed", { reason: error instanceof Error ? error.name : "error" });
    return json(500, { error: "knowledge_gap_failed" });
  }
}
