import { sitePathOf } from './site-links.js';
import type { SqlDb } from '../db/sql.js';
import { lowInfoField } from '../../gateway/lib/qa-info.js';
import { QA_CANONICAL_PATH, parseQaPermalink } from '../../gateway/lib/qa-permalink.js';
import { validMessage } from '../../gateway/lib/public-message.js';
import { RECENT_ROW_LIMIT, type RecentQa } from './recent-qa.js';
import { MAX_SEARCH_SOURCES, careerSearchTerms, citeIdFor, isCareerQuestion, groundedSources, groundingPrompt, isSocialTurn, mergeSources, searchContextSources, type GroundedSource, type SearchSourceRef } from './grounding.js';

/**
 * Public search for the Worker web agent (#326). Both lookups are FTS5 trigram MATCH queries.
 * LIKE is not used: D1 bills every row a LIKE scan reads.
 */
const CJK = /[\u3400-\u9fff]{3,8}/g;
const ID = /^[\w-]{1,64}$/;

export interface EdgeHitEntry { id: string; title: string; conclusion: string; points: string[]; asOf: string; mayExpire: boolean; url?: string; topicId?: string; topicName?: string }
export interface EdgeHitQa { id: string; question: string; answer: string; date: string; url?: string; contextCount?: number; topicId?: string; topicName?: string }
export interface EdgeHits { entries: EdgeHitEntry[]; qa: EdgeHitQa[] }
export interface PublicTopicCatalogItem {
  id: string;
  name: string;
  intro: string;
  entryCount: number;
  steps: { index: number; name: string; count: number }[];
  startStepIndex: number | null;
  url: string;
}
export type EdgeScope = 'all' | 'featured';

/** Longest indexed token. Trigram MATCH needs at least 3 characters, so a shorter question does not search. */
export function ftsTerm(query: string): string | undefined {
  const q = query.trim().toLowerCase();
  if (!q) return;
  const runs = q.match(CJK) ?? [];
  const words = q.split(/[^\p{L}\p{N}]+/u).filter(w => [...w].length >= 3 && [...w].length <= 16);
  return [...runs, ...words].sort((a, b) => [...b].length - [...a].length || a.localeCompare(b))[0];
}

/** A quoted FTS5 phrase. Operators in the question stay inside the quotes. */
export function ftsMatch(term: string): string {
  return `"${term.replaceAll('"', '')}"`;
}

const entryUrl = (id: string) => ID.test(id) ? `/entries?id=${id}` : undefined;
const safePath = (url: string | null) => url && url.startsWith('/') && !url.includes('//') && !url.includes('@') ? url : undefined;

interface OpenQaMeta { path: string; contextCount?: number; topicId?: string; topicName?: string }

/** #1289: the link is the page's current `/qa/<code>-<slug>`, so the cited link does not cost a 301. The stored `public_qa.url` is only the fallback. */
function qaHit(q: { id: string; question: string; answer: string; asked_on: string; url: string | null }, open: ReadonlyMap<string, OpenQaMeta>): EdgeHitQa {
  const meta = open.get(q.id);
  const url = meta?.path ?? safePath(q.url);
  return {
    id: q.id, question: q.question, answer: q.answer, date: q.asked_on,
    ...(url ? { url } : {}),
    ...(meta?.contextCount ? { contextCount: meta.contextCount } : {}),
    ...(meta?.topicId && meta?.topicName ? { topicId: meta.topicId, topicName: meta.topicName } : {}),
  };
}

function pointsOf(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === 'string').slice(0, 4) : [];
  } catch { return []; }
}

function contextCountOf(raw: string | null | undefined): number {
  if (!raw) return 0;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string' && id.length > 0).length : 0;
  } catch { return 0; }
}

const ENTRY_SQL = `SELECT e.id, e.title, e.conclusion, e.points, e.as_of, e.may_expire, e.topic_id, tn.name AS topic_name
  FROM entries_fts
  JOIN entries e ON e.id = entries_fts.entry_id
  LEFT JOIN topic_nodes tn ON tn.id = e.topic_id AND tn.parent_id IS NULL
  WHERE entries_fts MATCH ? AND e.status = 'published' AND (? = 0 OR e.featured = 1)
  LIMIT 3`;
const QA_SQL = `SELECT q.id, q.question, q.answer, q.asked_on, q.url
  FROM public_qa_fts JOIN public_qa q ON q.id = public_qa_fts.qa_id
  WHERE public_qa_fts MATCH ? AND (? = 0 OR q.visitor = 1)
  LIMIT 3`;

/** `featured` is the visitor scope: published featured entries and visitor-visible Q&A. Accounts pass `all`. */
export async function searchCorpus(sql: SqlDb, query: string, scope: EdgeScope): Promise<EdgeHits> {
  const term = ftsTerm(query);
  if (!term) return { entries: [], qa: [] };
  const match = ftsMatch(term);
  const narrow = scope === 'featured' ? 1 : 0;
  const entries = await sql.prepare(ENTRY_SQL).bind(match, narrow).all<{ id: string; title: string; conclusion: string; points: string; as_of: string; may_expire: number; topic_id: string | null; topic_name: string | null }>();
  const qa = await sql.prepare(QA_SQL).bind(match, narrow).all<{ id: string; question: string; answer: string; asked_on: string; url: string | null }>();
  const open = await openQaMetaOrNone(sql, qa.map(q => q.id));
  return {
    entries: entries.map(e => ({
      id: e.id, title: e.title, conclusion: e.conclusion, points: pointsOf(e.points), asOf: e.as_of, mayExpire: e.may_expire === 1, url: entryUrl(e.id),
      ...(e.topic_id && e.topic_name ? { topicId: e.topic_id, topicName: e.topic_name } : {}),
    })),
    qa: qa.map(q => qaHit(q, open)),
  };
}

// #1194: newest public Q&A in a date window. Same rows and visitor scope as the search above; ORDER BY rides public_qa_asked.
const RECENT_SQL = `SELECT id, question, answer, asked_on FROM public_qa
  WHERE asked_on >= ? AND (? = 0 OR visitor = 1)
  ORDER BY asked_on DESC, id LIMIT ${RECENT_ROW_LIMIT}`;

// #1235 / #1775 4A: the /qa page is served from the projection (public_turns, public_messages, dashboard_messages.qa_code),
// not from public_qa. Privacy invariant: read ONLY d.id and d.qa_code from dashboard_messages; text/t/speaker always come
// from public_messages.
// The two are synced separately, so a public_qa row can name a Q&A the page no longer finds (404). A link is only
// given for a row the page itself would open, with the page's own short code.
// #1574: the slug is the pseudonymized question, which needs the nickname tables; reading them here would scan them on
// every search (test/web-agent-query-plans.ts). The corpus writers already store that path in public_qa.url
// (qaSitePath / qaPublicUrl), so it is used when it names this code; otherwise the bare /qa/<code>, which 301s.
// Never qaCanonicalPath on q.text: that is the raw question.
const OPEN_SLOTS = 50;
const OPEN_SQL = `SELECT d.id AS id, d.qa_code AS code, q.text AS title, q.t AS q_t, q.speaker AS q_speaker,
    a.id AS a_id, a.t AS a_t, a.speaker AS a_speaker, a.text AS a_text, p.url AS stored,
    t.context_ids AS context_ids, tl.topic_id AS topic_id, tn.name AS topic_name
  FROM dashboard_messages d
  JOIN public_turns t ON t.question_id = d.id
  JOIN public_messages q ON q.id = t.question_id AND q.role = 'user'
  JOIN public_messages a ON a.id = t.answer_id AND a.role = 'bot'
  LEFT JOIN public_qa p ON p.id = d.id
  LEFT JOIN topic_labels tl ON tl.kind = 'qa' AND tl.content_id = d.id AND tl.status = 'applied'
  LEFT JOIN topic_nodes tn ON tn.id = tl.topic_id AND tn.parent_id IS NULL
  WHERE d.id IN (${Array.from({ length: OPEN_SLOTS }, () => '?').join(',')}) AND d.qa_code IS NOT NULL`;
const PUBLIC_ENABLED_SQL = "SELECT value FROM kv_state WHERE namespace = 'projection' AND key = 'public_enabled'";

async function openQaMeta(sql: SqlDb, ids: readonly string[]): Promise<Map<string, OpenQaMeta>> {
  const out = new Map<string, OpenQaMeta>();
  if (!ids.length) return out;
  if ((await sql.prepare(PUBLIC_ENABLED_SQL).first<{ value: string }>())?.value === '0') return out;
  for (let i = 0; i < ids.length; i += OPEN_SLOTS) {
    const chunk = ids.slice(i, i + OPEN_SLOTS);
    const slots = [...chunk, ...Array(OPEN_SLOTS - chunk.length).fill('')];
    const rows = await sql.prepare(OPEN_SQL).bind(...slots).all<{
      id: string; code: string; title: string; q_t: string; q_speaker: string;
      a_id: string; a_t: string; a_speaker: string; a_text: string; stored: string | null;
      context_ids: string | null; topic_id: string | null; topic_name: string | null;
    }>();
    for (const r of rows) {
      const question = validMessage({ id: r.id, t: r.q_t, role: 'user', speaker: r.q_speaker, text: r.title });
      const answer = validMessage({ id: r.a_id, t: r.a_t, role: 'bot', speaker: r.a_speaker, text: r.a_text });
      if (!question || !answer) continue;
      const path = openPath(r.code, r.stored);
      if (!path) continue;
      const contextCount = contextCountOf(r.context_ids);
      out.set(r.id, {
        path,
        ...(contextCount > 0 ? { contextCount } : {}),
        ...(r.topic_id && r.topic_name ? { topicId: r.topic_id, topicName: r.topic_name } : {}),
      });
    }
  }
  return out;
}

/**
 * The `/qa/<code>-<slug>` path (or bare `/qa/<code>`, see openPath) of each id the Q&A page can open. Ids it cannot open are absent. Both
 * messages must pass the page's own `validMessage` (speaker, time, publicRisk), the same function, not a copy.
 */
export async function openQaPaths(sql: SqlDb, ids: readonly string[]): Promise<Map<string, string>> {
  const meta = await openQaMeta(sql, ids);
  const out = new Map<string, string>();
  for (const [id, m] of meta) out.set(id, m.path);
  return out;
}

/** public_qa.url when it is the canonical path of this code, else the bare code path. Undefined for a code the page cannot parse. */
function openPath(code: string, stored: string | null): string | undefined {
  if (!/^[a-f0-9]{8,23}$/.test(code)) return undefined;
  if (stored && QA_CANONICAL_PATH.test(stored) && parseQaPermalink(stored)?.code === code && stored.startsWith(`/qa/${code}-`)) return stored;
  return `/qa/${code}`;
}

/** The hit already exists without the new short link, so a failed lookup must not drop it: it keeps the stored url. */
async function openQaMetaOrNone(sql: SqlDb, ids: readonly string[]): Promise<Map<string, OpenQaMeta>> {
  try { return await openQaMeta(sql, ids); } catch { return new Map(); }
}

/** Public Q&A asked on or after `since` (`YYYY-MM-DD`), newest first, that the Q&A page opens. Only those carry a link. */
export async function recentCorpus(sql: SqlDb, since: string, scope: EdgeScope): Promise<RecentQa[]> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) return [];
  const rows = await sql.prepare(RECENT_SQL).bind(since, scope === 'featured' ? 1 : 0).all<{ id: string; question: string; answer: string; asked_on: string }>();
  const open = await openQaPaths(sql, rows.map(q => q.id));
  // #1642 / #1655: context-free follow-ups stay in public_qa; the recent list does not recommend them.
  return rows.flatMap(q => open.has(q.id) && !lowInfoField(q.question, q.answer).lowInfo ? [{ id: q.id, question: q.question, answer: q.answer, date: q.asked_on, url: open.get(q.id)! }] : []);
}

// #731: the reader's search results by primary key. Always five placeholders, so the statement text is fixed.
const SLOTS = Array.from({ length: MAX_SEARCH_SOURCES }, () => '?').join(',');
const ENTRY_BY_ID_SQL = `SELECT e.id, e.title, e.conclusion, e.points, e.as_of, e.may_expire, e.topic_id, tn.name AS topic_name
  FROM entries e
  LEFT JOIN topic_nodes tn ON tn.id = e.topic_id AND tn.parent_id IS NULL
  WHERE e.id IN (${SLOTS}) AND e.status = 'published' AND (? = 0 OR e.featured = 1)`;
const QA_BY_ID_SQL = `SELECT id, question, answer, asked_on, url FROM public_qa
  WHERE id IN (${SLOTS}) AND (? = 0 OR visitor = 1)`;
const slots = (ids: string[]) => [...ids, ...Array(MAX_SEARCH_SOURCES - ids.length).fill('')].slice(0, MAX_SEARCH_SOURCES);

/** Search results the reader saw, in the order given, limited to this scope. Unknown or hidden ids are dropped. */
export async function contextCorpus(sql: SqlDb, refs: readonly SearchSourceRef[], scope: EdgeScope): Promise<EdgeHits> {
  const narrow = scope === 'featured' ? 1 : 0;
  const entryIds = refs.flatMap(r => r.kind === 'entry' && ID.test(r.id) ? [r.id] : []).slice(0, MAX_SEARCH_SOURCES);
  const qaIds = refs.flatMap(r => r.kind === 'qa' && ID.test(r.id) ? [r.id] : []).slice(0, MAX_SEARCH_SOURCES);
  const entries = entryIds.length ? await sql.prepare(ENTRY_BY_ID_SQL).bind(...slots(entryIds), narrow).all<{ id: string; title: string; conclusion: string; points: string; as_of: string; may_expire: number; topic_id: string | null; topic_name: string | null }>() : [];
  const qa = qaIds.length ? await sql.prepare(QA_BY_ID_SQL).bind(...slots(qaIds), narrow).all<{ id: string; question: string; answer: string; asked_on: string; url: string | null }>() : [];
  const open = await openQaMetaOrNone(sql, qa.map(q => q.id));
  const order = <T extends { id: string }>(ids: string[], rows: T[]) => ids.flatMap(id => rows.filter(r => r.id === id));
  return {
    entries: order(entryIds, entries).map(e => ({
      id: e.id, title: e.title, conclusion: e.conclusion, points: pointsOf(e.points), asOf: e.as_of, mayExpire: e.may_expire === 1, url: entryUrl(e.id),
      ...(e.topic_id && e.topic_name ? { topicId: e.topic_id, topicName: e.topic_name } : {}),
    })),
    qa: order(qaIds, qa).map(q => qaHit(q, open)),
  };
}

export function visibleHits(query: string, hits: EdgeHits): EdgeHits {
  const ids = new Set(groundedSources(query, hits).map(s => s.citeId));
  return {
    entries: hits.entries.filter(e => ids.has(citeIdFor('entry', e.id))),
    qa: hits.qa.filter(c => ids.has(citeIdFor('qa', c.id))),
  };
}

const LABEL_MAX = 80;
export function sourceMarkdown(title: string, url: string): string {
  const flat = title.replace(/[\r\n\t]+/g, ' ').replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]').trim();
  const chars = [...(flat || '来源')];
  const label = chars.length > LABEL_MAX ? `${chars.slice(0, LABEL_MAX).join('')}…` : chars.join('');
  return `[${label}](${url})`;
}

/** Keep in step with tools.ts `sourceLine`. The Worker bundle does not import that module. */
export function sourceAppendix(text: string, sources: readonly { title: string; url: string; subtitle?: string }[]): string {
  if (!text) return text;
  const missing = sources.filter(s => s.url && !text.includes(sourceMarkdown(s.title, s.url)));
  if (!missing.length) return text;
  const line = (source: { title: string; url: string; subtitle?: string }) => {
    const link = sourceMarkdown(source.title, source.url);
    const note = source.subtitle?.replace(/[\r\n]+/g, ' ').trim();
    return note ? `${link}\n${note}` : link;
  };
  return `${text}\n\n来源：\n${missing.map(line).join('\n')}`;
}

export interface PreparedRetrieval { block: string; sources: GroundedSource[]; career?: boolean }

/** Career questions (#1195) also look up their topic words, so a long question that matches nothing as a whole still finds the interview posts. */
async function careerSources(sql: SqlDb, query: string, scope: EdgeScope): Promise<GroundedSource[]> {
  const out: GroundedSource[] = [];
  for (const term of careerSearchTerms(query, 3).slice(0, CAREER_TERM_LIMIT)) {
    try {
      for (const s of groundedSources(term, await searchCorpus(sql, term, scope), 0)) if (!out.some(o => o.citeId === s.citeId)) out.push(s);
    } catch { /* one failed lookup must not drop the others */ }
    if (out.length >= CAREER_SOURCE_LIMIT) break;
  }
  return out.slice(0, CAREER_SOURCE_LIMIT);
}
const CAREER_TERM_LIMIT = 4;
const CAREER_SOURCE_LIMIT = 5;

/** One pre-search. Greetings produce no block. The tool uses {@link searchCorpus} again on its own query.
 * `fromSearch` (#731) are the reader's search results: first, and not cut by relevance. */
export async function prepareRetrieval(sql: SqlDb, query: string, scope: EdgeScope, fromSearch?: readonly SearchSourceRef[]): Promise<PreparedRetrieval> {
  let given: GroundedSource[] = [];
  if (fromSearch?.length) {
    try { given = searchContextSources(await contextCorpus(sql, fromSearch, scope)); } catch { given = []; }
  }
  let own: GroundedSource[] = [];
  if (!isSocialTurn(query)) {
    try { own = groundedSources(query, await searchCorpus(sql, query, scope)); } catch { own = []; }
  }
  const career = isCareerQuestion(query);
  const sources = mergeSources(given, career ? mergeSources(own, await careerSources(sql, query, scope)) : own);
  return { block: groundingPrompt(sources, career), sources, ...(career ? { career } : {}) };
}

const TOPIC_SLOTS = 40;
const TOPICS_ROOT_SQL = `SELECT id, name, intro FROM topic_nodes WHERE parent_id IS NULL ORDER BY position, id LIMIT ${TOPIC_SLOTS}`;
const TOPICS_STEPS_SQL = `SELECT id, parent_id, name, position FROM topic_nodes WHERE parent_id IN (${Array.from({ length: TOPIC_SLOTS }, () => '?').join(',')}) ORDER BY parent_id, position, id`;
const PUBLISHED_ENTRY_TOPICS_SQL = `SELECT topic_id, step, featured FROM entries WHERE status = 'published'`;

/** Public topic directory with learning steps and per-step entry counts; uses indexed queries only (no table scans). */
export async function listPublicTopics(sql: SqlDb, scope: EdgeScope): Promise<PublicTopicCatalogItem[]> {
  const roots = await sql.prepare(TOPICS_ROOT_SQL).all<{ id: string; name: string; intro: string }>();
  if (!roots.length) return [];
  const stepSlots = [...roots.map(r => r.id), ...Array(Math.max(0, TOPIC_SLOTS - roots.length)).fill('')].slice(0, TOPIC_SLOTS);
  const [subRows, entryRows] = await Promise.all([
    sql.prepare(TOPICS_STEPS_SQL).bind(...stepSlots).all<{ id: string; parent_id: string; name: string; position: number }>(),
    sql.prepare(PUBLISHED_ENTRY_TOPICS_SQL).all<{ topic_id: string | null; step: number | null; featured: number }>(),
  ]);
  const totals = new Map<string, number>();
  const stepCounts = new Map<string, number>();
  for (const row of entryRows) {
    if (!row.topic_id || (scope === 'featured' && row.featured !== 1)) continue;
    totals.set(row.topic_id, (totals.get(row.topic_id) ?? 0) + 1);
    if (typeof row.step === 'number' && row.step >= 0) {
      const k = `${row.topic_id}:${row.step}`;
      stepCounts.set(k, (stepCounts.get(k) ?? 0) + 1);
    }
  }
  const byParent = new Map<string, { id: string; name: string; position: number }[]>();
  for (const s of subRows) {
    const list = byParent.get(s.parent_id) ?? [];
    list.push({ id: s.id, name: s.name, position: s.position });
    byParent.set(s.parent_id, list);
  }
  return roots.map(r => {
    const subs = (byParent.get(r.id) ?? []).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
    const steps = subs.map((s, index) => ({ index, name: s.name, count: stepCounts.get(`${r.id}:${index}`) ?? 0 }));
    const start = steps.find(s => s.count > 0);
    return {
      id: r.id,
      name: r.name,
      intro: r.intro,
      entryCount: totals.get(r.id) ?? 0,
      steps,
      startStepIndex: start ? start.index : null,
      url: `/topics/${r.id}`,
    };
  });
}

export const EMPTY_TOPICS = '（目前没有公开话题目录）';

/** Compact public topic directory for the model so `show_topic_card` always uses real topic ids and step structures. */
export function formatPublicTopics(topics: readonly PublicTopicCatalogItem[], keyword?: string): string {
  const q = keyword?.trim().toLowerCase() ?? '';
  const filtered = q
    ? topics.filter(t => `${t.id} ${t.name} ${t.intro} ${t.steps.map(s => s.name).join(' ')}`.toLowerCase().includes(q))
    : topics;
  const list = filtered.length ? filtered : topics;
  if (!list.length) return EMPTY_TOPICS;
  const header = q && !filtered.length
    ? `【公开话题目录 DATA】（未按「${keyword?.trim()}」精确匹配，列出全部公开话题）`
    : '【公开话题目录 DATA】';
  const lines = list.map(t => {
    const intro = t.intro.replace(/\s+/g, ' ').trim();
    const stepText = t.steps.length
      ? `学习步骤（${t.steps.length} 步${t.startStepIndex !== null ? `，建议从第 ${t.startStepIndex + 1} 步开始` : ''}）：${t.steps.map(s => `${String(s.index + 1).padStart(2, '0')} ${s.name}(${s.count}篇)`).join(' → ')}`
      : '无分步目录';
    return `- topicId: ${t.id} | 话题：${t.name}（${t.entryCount} 条答案）${intro ? ` | 简介：${intro}` : ''} | ${stepText} | 链接：${t.url}`;
  });
  return `${header}\n${lines.join('\n')}`;
}

/** Tool text with explicit `【e:<id>】` / `【q:<id>】` ids, topic hints and context hints, aligned with `prepareRetrieval`. */
export function formatHits(hits: EdgeHits): string {
  return [
    ...hits.entries.map(e => {
      const tag = e.id ? `【${citeIdFor('entry', e.id)}】条目 DATA` : '【条目 DATA】';
      const points = e.points.map(p => `- ${p}`).join('\n');
      const topic = e.topicId && e.topicName ? `\n所属话题：${e.topicName}（topicId: ${e.topicId}）` : '';
      return `${tag}\n${e.title}\n结论：${e.conclusion}${points ? `\n${points}` : ''}\n信息截至 ${e.asOf}${e.mayExpire ? '（可能过期）' : ''}${topic}${e.url ? `\n链接：${sitePathOf(e.url)}` : ''}`;
    }),
    ...hits.qa.map(c => {
      const tag = c.id ? `【${citeIdFor('qa', c.id)}】公开问答 DATA ${c.date}` : `【公开问答 DATA ${c.date}】`;
      const ctx = c.contextCount ? `（含 ${c.contextCount} 条追问上文）` : '';
      const topic = c.topicId && c.topicName ? `\n所属话题：${c.topicName}（topicId: ${c.topicId}）` : '';
      return `${tag}${ctx}\n问：${c.question}\n答：${c.answer}${topic}${c.url ? `\n链接：${sitePathOf(c.url)}` : ''}`;
    }),
  ].join('\n\n---\n\n');
}

export const SEARCH_SQL = { recent: RECENT_SQL, open: OPEN_SQL, entries: ENTRY_SQL, qa: QA_SQL, entriesById: ENTRY_BY_ID_SQL, qaById: QA_BY_ID_SQL, topicsRoot: TOPICS_ROOT_SQL, topicsSteps: TOPICS_STEPS_SQL };
