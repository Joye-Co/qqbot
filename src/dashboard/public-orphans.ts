/**
 * Public and review rows whose source message is gone (#1042): the cloud review job (cloud-projection.ts) only
 * touches the messages it can still read (ownIds: a dashboard_messages row with raw text, plus twins), so rows it
 * built from messages that were later deleted stay in D1 for good. This finds them and removes them in one ordered
 * write. scripts/public-orphans.ts is the command line.
 *
 * A message counts as gone when D1 has no dashboard_messages row with its id. Every row this removes names such an
 * id, so a row the job can still rebuild is never touched. Nothing here reads R2.
 *
 * The database side is two calls: `select` runs one read-only statement, `write` runs SQL text directly
 * against local SQLite (`node:sqlite`, or in-memory SQLite in tests). Statements carry literals, never
 * placeholders: every literal is checked against a fixed shape first.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export interface OrphanD1 {
  select(sql: string): Promise<Record<string, unknown>[]>;
  write(sql: string): Promise<void>;
}

/** Local SQLite adapter for `OrphanD1`: reads directly and executes writes inside one atomic transaction. */
export function sqliteOrphanDb(raw: DatabaseSync): OrphanD1 {
  return {
    async select(sql) {
      return raw.prepare(sql).all().map(r => ({ ...r })) as Record<string, unknown>[];
    },
    async write(sql) {
      raw.exec('BEGIN IMMEDIATE');
      try {
        raw.exec(sql);
        raw.exec('COMMIT');
      } catch (error) {
        try { raw.exec('ROLLBACK'); } catch {}
        throw error;
      }
    },
  };
}

export class OrphanRefused extends Error {
  constructor(message: string) { super(message); this.name = 'OrphanRefused'; }
}

const HEX24 = /^[0-9a-f]{24}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX16 = /^[0-9a-f]{16}$/;
const ITEM = /^[0-9A-Za-z-]{1,64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Characters a shell would read (defense-in-depth check on generated SQL). */
export const SHELL_CHARS = /["$`%!\\]/;
/** Upper bound on generated read SQL length. */
export const MAX_READ_CHARS = 7000;
const IN_CHUNK = 60;

/** The tables this may delete from, in the order it deletes. */
export const DELETE_ORDER = [
  // Search first, FTS before its base row (the order cloud-projection.ts corpusGroups uses).
  'public_qa_fts', 'public_qa',
  // Then what the site shows: without public_messages nothing of it is visible any more.
  // Short codes now live on dashboard_messages.qa_code (#1775 4A), so deleting the source message removes qa_code automatically.
  'public_messages', 'public_turns', 'public_knowledge',
  // Topic labels and the classifier's queue.
  'topic_labels', 'topic_classify_queue',
  // The admin review queue, then the review state the job would merge (0015, 0091, 0101).
  'review_candidates', 'dashboard_review_decisions', 'review_overrides',
  'dashboard_knowledge_sources', 'dashboard_knowledge_items',
] as const;
export type OrphanTable = typeof DELETE_ORDER[number];

/** The key columns each delete uses. */
const KEYS: Record<OrphanTable, readonly string[]> = {
  public_qa_fts: ['qa_id'], public_qa: ['id'], public_messages: ['id'], public_turns: ['question_id'],
  public_knowledge: ['id'],
  topic_labels: ['kind', 'content_id'], topic_classify_queue: ['kind', 'content_id'],
  review_candidates: ['kind', 'id'], dashboard_review_decisions: ['hash'],
  review_overrides: ['kind', 'id'],
  dashboard_knowledge_sources: ['item_id'], dashboard_knowledge_items: ['id'],
};

const KINDS = new Set(['qa', 'knowledge', 'discussion', 'message']);

function literal(value: string): string {
  if (!(HEX24.test(value) || HEX64.test(value) || HEX16.test(value) || ITEM.test(value) || KINDS.has(value))) throw new OrphanRefused('D1 里有一个形状不对的 id，停下，没有写');
  return `'${value}'`;
}
const list = (values: readonly string[]) => values.map(literal).join(', ');

// The outer column must be qualified when dashboard_messages has a column of that name (id, t, ...): an unqualified
// `id` inside the subquery is d.id, and the test is then always false.
const gone = (column: string) => `NOT EXISTS (SELECT 1 FROM dashboard_messages d WHERE d.id = ${column})`;
const unitMessage = 'substr(unit_id, instr(unit_id, char(58)) + 1)';
const messageUnit = "(substr(unit_id, 1, 3) = 'qa:' OR substr(unit_id, 1, 11) = 'standalone:')";

/**
 * Discovery: every row that names a message id with no dashboard_messages row, one statement per table, a few joined
 * per read. Columns s (which part), a, b, c, d; every statement names them, since any of them may open a read.
 */
const part = (table: string, s: string, [a, b = 'NULL', c = 'NULL', d = 'NULL']: string[], rest: string) =>
  ({ table, sql: `SELECT '${s}' AS s, ${a} AS a, ${b} AS b, ${c} AS c, ${d} AS d FROM ${rest}` });
const DISCOVER: { table: string; sql: string }[] = [
  part('public_messages', 'pm', ['x.id', 'x.t'], `public_messages x WHERE ${gone('x.id')}`),
  part('public_turns', 'pt', ['question_id', 'answer_id', gone('question_id'), gone('answer_id')], `public_turns WHERE ${gone('question_id')} OR ${gone('answer_id')}`),
  part('public_qa', 'qa', ['x.id', 'x.asked_on'], `public_qa x WHERE ${gone('x.id')}`),
  part('public_qa_fts', 'fts', ['qa_id'], `public_qa_fts WHERE ${gone('qa_id')}`),
  part('review_candidates', 'rc', ['x.id', 'x.payload'], `review_candidates x WHERE x.kind = 'message' AND ${gone('x.id')}`),
  part('review_candidates', 'rck', ['r.id', 'j.value'], `review_candidates r, json_each(r.payload, char(36) || '.sourceIds') j WHERE r.kind = 'knowledge' AND ${gone('j.value')}`),
  part('public_knowledge', 'pk', ['k.id', 'j.value'], `public_knowledge k, json_each(k.source_ids) j WHERE ${gone('j.value')}`),
  part('dashboard_knowledge_sources', 'dks', ['item_id', 'message_id'], `dashboard_knowledge_sources WHERE ${gone('message_id')}`),
  part('topic_labels', 'tl', ['content_id'], `topic_labels WHERE kind = 'qa' AND ${gone('content_id')}`),
  part('topic_classify_queue', 'tcq', ['content_id', 'kind'], `topic_classify_queue WHERE kind IN ('qa', 'discussion') AND ${gone('content_id')}`),
  part('dashboard_review_decisions', 'dec', [unitMessage, 'hash'], `dashboard_review_decisions WHERE ${messageUnit} AND ${gone(unitMessage)}`),
  part('review_overrides', 'ovr', ['x.id', 'x.approved'], `review_overrides x WHERE x.kind = 'message' AND ${gone('x.id')}`),
];

/** Reads of the second step, by explicit id lists: Q&A whose answer is gone, and 精华 that cite a gone message. */
type Follow = { table: OrphanTable; of: 'question' | 'knowledge'; sql: (ids: readonly string[]) => string };
const kindOf = (of: Follow['of']) => of === 'question' ? 'qa' : 'knowledge';
const FOLLOW: Follow[] = [
  { table: 'public_qa', of: 'question', sql: ids => `SELECT id AS a, NULL AS b FROM public_qa WHERE id IN (${list(ids)})` },
  { table: 'public_qa_fts', of: 'question', sql: ids => `SELECT qa_id AS a, NULL AS b FROM public_qa_fts WHERE qa_id IN (${list(ids)})` },
  ...(['topic_labels', 'topic_classify_queue'] as const).flatMap(table => (['question', 'knowledge'] as const).map((of): Follow => ({
    table, of, sql: ids => `SELECT content_id AS a, kind AS b FROM ${table} WHERE kind = '${kindOf(of)}' AND content_id IN (${list(ids)})`,
  }))),
  ...(['dashboard_review_decisions'] as const).flatMap(table => (['question', 'knowledge'] as const).map((of): Follow => ({
    // Unit ids are "<kind>:<id>" (projection-core.ts reviewUnits).
    table, of, sql: ids => `SELECT hash AS a, NULL AS b FROM ${table} WHERE unit_id IN (${ids.map(id => `'${kindOf(of)}:${literal(id).slice(1)}`).join(', ')})`,
  }))),
  { table: 'public_knowledge', of: 'knowledge', sql: ids => `SELECT id AS a, NULL AS b FROM public_knowledge WHERE id IN (${list(ids)})` },
  { table: 'review_candidates', of: 'knowledge', sql: ids => `SELECT id AS a, kind AS b FROM review_candidates WHERE kind = 'knowledge' AND id IN (${list(ids)})` },
  { table: 'dashboard_knowledge_items', of: 'knowledge', sql: ids => `SELECT id AS a, NULL AS b FROM dashboard_knowledge_items WHERE id IN (${list(ids)})` },
  { table: 'dashboard_knowledge_sources', of: 'knowledge', sql: ids => `SELECT DISTINCT item_id AS a, NULL AS b FROM dashboard_knowledge_sources WHERE item_id IN (${list(ids)})` },
];

export interface OrphanSelection {
  /** Only these message ids (the copy manifest of a test, a withdrawal list). Required for production. */
  ids?: ReadonlySet<string>;
  /** Only messages whose day (UTC, from the public row or the review candidate) is in from..to. */
  from?: string;
  to?: string;
}

export interface OrphanPlan {
  /** Message ids whose rows go. */
  messages: number;
  /** Ids in `ids` that have no derived row left, or still have a dashboard_messages row (those are never touched). */
  notOrphans: number;
  /** Gone messages left out by from..to, or with no day to compare (with from..to only). */
  outOfRange: number;
  undated: number;
  /** Q&A where only one side is gone. The other side keeps its own rows (see the docs). */
  questionKept: number;
  answerKept: number;
  /** 精华 removed because they cite a gone message. */
  knowledge: number;
  counts: Record<OrphanTable, number>;
  /** Short hash of every key below; `apply` needs it, so what is deleted is what the dry run showed. */
  code: string;
  keys: Record<OrphanTable, string[][]>;
}

function addKey(keys: Record<OrphanTable, Map<string, string[]>>, table: OrphanTable, key: string[]): void {
  keys[table].set(JSON.stringify(key), key);
}

async function existing(d1: OrphanD1): Promise<Set<string>> {
  const rows = await d1.select("SELECT name FROM sqlite_master WHERE type = 'table' OR type = 'view'");
  return new Set(rows.map(r => String(r.name)));
}

/** D1 refuses a compound SELECT of more than five terms ("too many terms in compound SELECT", checked 2026-10-22). */
export const COMPOUND_TERMS = 5;

/** The reads the dry run and the apply both start from. Exported for the test of their shape. */
export function discoverySql(tables: ReadonlySet<string>): string[] {
  if (!tables.has('dashboard_messages')) throw new OrphanRefused('这个库没有 dashboard_messages，判断不了原文在不在，停下');
  const parts = DISCOVER.filter(p => tables.has(p.table)).map(p => p.sql);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += COMPOUND_TERMS) out.push(parts.slice(i, i + COMPOUND_TERMS).join(' UNION ALL '));
  return out;
}

function dayOf(rows: Record<string, unknown>[]): Map<string, string> {
  const days = new Map<string, string>();
  const put = (id: string, day: unknown) => { if (typeof day === 'string' && DAY.test(day.slice(0, 10)) && !days.has(id)) days.set(id, day.slice(0, 10)); };
  for (const r of rows) if (r.s === 'pm') put(String(r.a), r.b);
  for (const r of rows) if (r.s === 'rc') { try { put(String(r.a), JSON.parse(String(r.b)).t); } catch { /* no day */ } }
  for (const r of rows) if (r.s === 'qa') put(String(r.a), r.b);
  return days;
}

export async function planOrphans(d1: OrphanD1, selection: OrphanSelection = {}): Promise<OrphanPlan> {
  if ((selection.from && !DAY.test(selection.from)) || (selection.to && !DAY.test(selection.to))) throw new OrphanRefused('--from / --to 要写成 YYYY-MM-DD');
  if (selection.ids) for (const id of selection.ids) if (!HEX24.test(id)) throw new OrphanRefused('id 清单里有不是 24 位十六进制的 id');
  const tables = await existing(d1);
  const rows: Record<string, unknown>[] = [];
  for (const sql of discoverySql(tables)) rows.push(...await d1.select(sql));

  // Every gone message id these rows name.
  const named = new Set<string>();
  const knowledgeSources = new Map<string, Set<string>>();
  for (const r of rows) {
    const s = String(r.s), a = String(r.a);
    if (s === 'pt') { if (Number(r.c) === 1) named.add(a); if (Number(r.d) === 1) named.add(String(r.b)); }
    else if (s === 'pk' || s === 'rck' || s === 'dks') {
      const source = String(r.b);
      if (!HEX24.test(source)) continue;
      named.add(source);
      const set = knowledgeSources.get(a) ?? new Set<string>();
      set.add(source); knowledgeSources.set(a, set);
    } else if (s === 'ovr' && Number(r.b) !== 1) continue; // a hide is kept (below), so it names nothing to delete
    else named.add(a);
  }
  for (const id of named) if (!HEX24.test(id)) throw new OrphanRefused('D1 里有一个形状不对的 id，停下，没有写');

  // The selection.
  const days = dayOf(rows);
  let outOfRange = 0, undated = 0;
  const gone = new Set<string>();
  for (const id of named) {
    if (selection.ids && !selection.ids.has(id)) continue;
    if (selection.from || selection.to) {
      const day = days.get(id);
      if (!day) { undated++; continue; }
      if ((selection.from && day < selection.from) || (selection.to && day > selection.to)) { outOfRange++; continue; }
    }
    gone.add(id);
  }
  const notOrphans = selection.ids ? [...selection.ids].filter(id => !gone.has(id)).length : 0;

  const keys = Object.fromEntries(DELETE_ORDER.map(t => [t, new Map<string, string[]>()])) as Record<OrphanTable, Map<string, string[]>>;
  const questionHalf = new Set<string>();
  let questionKept = 0, answerKept = 0;
  for (const r of rows) {
    const s = String(r.s), a = String(r.a), b = r.b == null ? '' : String(r.b);
    switch (s) {
      case 'pm': if (gone.has(a)) addKey(keys, 'public_messages', [a]); break;
      case 'qa': if (gone.has(a)) addKey(keys, 'public_qa', [a]); break;
      case 'fts': if (gone.has(a)) addKey(keys, 'public_qa_fts', [a]); break;
      case 'rc': if (gone.has(a)) addKey(keys, 'review_candidates', ['message', a]); break;
      case 'tl': if (gone.has(a)) addKey(keys, 'topic_labels', ['qa', a]); break;
      case 'tcq': if (gone.has(a)) addKey(keys, 'topic_classify_queue', [b, a]); break;
      case 'dec': if (gone.has(a)) addKey(keys, 'dashboard_review_decisions', [b]); break;
      // A hide (approved = 0) stays: if the message ever comes back, it stays hidden.
      case 'ovr': if (gone.has(a) && Number(r.b) === 1) addKey(keys, 'review_overrides', ['message', a]); break;
      case 'pt': {
        const q = gone.has(a), ans = gone.has(b);
        if (!q && !ans) break;
        addKey(keys, 'public_turns', [a]);
        if (q && !ans) answerKept++;
        if (!q && ans) { questionKept++; questionHalf.add(a); }
        break;
      }
    }
  }
  // 精华 citing a gone message go whole: the summary may repeat what the message said.
  const knowledge = [...knowledgeSources].filter(([, sources]) => [...sources].some(id => gone.has(id))).map(([item]) => item);
  for (const item of knowledge) if (!ITEM.test(item)) throw new OrphanRefused('D1 里有一个形状不对的精华 id，停下，没有写');

  // Second step: the rows of those Q&A and 精华 that do not name the gone message themselves.
  const groups: Record<'question' | 'knowledge', string[]> = { question: [...questionHalf].sort(), knowledge: knowledge.sort() };
  for (const step of FOLLOW) {
    if (!tables.has(step.table)) continue;
    const ids = groups[step.of];
    for (let i = 0; i < ids.length; i += IN_CHUNK) {
      for (const r of await d1.select(step.sql(ids.slice(i, i + IN_CHUNK)))) {
        const a = String(r.a), b = r.b == null ? '' : String(r.b);
        addKey(keys, step.table, KEYS[step.table].length === 2 ? [b, a] : [a]);
      }
    }
  }

  const sorted = Object.fromEntries(DELETE_ORDER.map(t => [t, [...keys[t].values()].sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)))])) as Record<OrphanTable, string[][]>;
  for (const t of DELETE_ORDER) for (const key of sorted[t]) for (const v of key) literal(v);
  const counts = Object.fromEntries(DELETE_ORDER.map(t => [t, sorted[t].length])) as Record<OrphanTable, number>;
  const code = createHash('sha256').update(JSON.stringify(sorted)).digest('hex').slice(0, 12);
  return { messages: gone.size, notOrphans, outOfRange, undated, questionKept, answerKept, knowledge: knowledge.length, counts, code, keys: sorted };
}

/** The deletes of a plan in DELETE_ORDER, then the two revision bumps. Empty when there is nothing to delete. */
export function deleteSql(plan: OrphanPlan, at: string = new Date().toISOString(), token: string = randomUUID()): string {
  const out: string[] = [];
  for (const table of DELETE_ORDER) {
    const keys = plan.keys[table];
    if (!keys.length) continue;
    const columns = KEYS[table];
    if (columns.length === 1) {
      for (let i = 0; i < keys.length; i += IN_CHUNK) out.push(`DELETE FROM ${table} WHERE ${columns[0]} IN (${list(keys.slice(i, i + IN_CHUNK).map(k => k[0]))});`);
      continue;
    }
    const byKind = new Map<string, string[]>();
    for (const [kind, id] of keys) byKind.set(kind, [...byKind.get(kind) ?? [], id]);
    for (const [kind, ids] of [...byKind].sort()) {
      const extra = table === 'review_overrides' ? ' AND approved = 1' : '';
      for (let i = 0; i < ids.length; i += IN_CHUNK) out.push(`DELETE FROM ${table} WHERE ${columns[0]} = ${literal(kind)} AND ${columns[1]} IN (${list(ids.slice(i, i + IN_CHUNK))})${extra};`);
    }
  }
  if (!out.length) return '';
  if (!/^[0-9a-f-]{36}$/.test(token) || Number.isNaN(Date.parse(at))) throw new OrphanRefused('内部错误：版本号格式不对');
  // Bump the site's isolate cache domains for messages and topics.
  out.push(`INSERT INTO projection_revisions (domain, n, updated_at) VALUES ('messages', 1, '${at}') ON CONFLICT(domain) DO UPDATE SET n = n + 1, updated_at = excluded.updated_at;`);
  out.push(`INSERT INTO projection_revisions (domain, n, updated_at) VALUES ('topics', 1, '${at}') ON CONFLICT(domain) DO UPDATE SET n = n + 1, updated_at = excluded.updated_at;`);
  // The review job's fingerprint includes this value: its next run rebuilds the window instead of skipping.
  out.push(`INSERT INTO kv_state (namespace, key, value, updated_at) VALUES ('dashboard_review', 'revision', 'orphans:${at}:${token}', '${at}') ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;`);
  return out.join('\n') + '\n';
}

/** Deletes what `planOrphans` finds, if its code is `code`, then plans again: the result should be empty. */
export async function applyOrphans(d1: OrphanD1, selection: OrphanSelection, code: string): Promise<{ deleted: OrphanPlan; after: OrphanPlan }> {
  const plan = await planOrphans(d1, selection);
  if (plan.code !== code) throw new OrphanRefused('确认码和现在 D1 里的不一致（数据在 dry-run 之后变了，或者参数不同）：重新 dry-run，核对后用新的确认码');
  const tables = await existing(d1);
  for (const t of DELETE_ORDER) if (plan.counts[t] && !tables.has(t)) throw new OrphanRefused(`没有表 ${t}`);
  const sql = deleteSql(plan);
  if (sql) {
    if (!tables.has('projection_revisions') || !tables.has('kv_state')) throw new OrphanRefused('缺少 projection_revisions 或 kv_state，网站缓存和审核任务不会刷新，停下');
    await d1.write(sql);
  }
  return { deleted: plan, after: await planOrphans(d1, selection) };
}

/** Ids from a file: a JSON array, a JSON object with an `ids` or `d1Ids` array (a test's copy manifest), or one per line. */
export function parseIdList(text: string): Set<string> {
  let values: unknown[] | undefined;
  const trimmed = text.trim();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { throw new OrphanRefused('id 清单不是合法的 JSON'); }
    if (Array.isArray(parsed)) values = parsed;
    else if (parsed && typeof parsed === 'object') {
      const o = parsed as Record<string, unknown>;
      values = Array.isArray(o.ids) ? o.ids : Array.isArray(o.d1Ids) ? o.d1Ids : undefined;
    }
    if (!values) throw new OrphanRefused('id 清单要是 JSON 数组，或带 ids / d1Ids 数组的对象');
  } else values = trimmed.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const ids = new Set<string>();
  for (const v of values) {
    if (typeof v !== 'string' || !HEX24.test(v)) throw new OrphanRefused('id 清单里有不是 24 位十六进制的 id');
    ids.add(v);
  }
  if (!ids.size) throw new OrphanRefused('id 清单是空的');
  return ids;
}
