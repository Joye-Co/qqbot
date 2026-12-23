import { Type } from '@earendil-works/pi-ai';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { legacyEntryId, parseEntryPermalink } from '../../gateway/lib/entry-permalink.js';
import { hexPrefixUpper } from '../../gateway/lib/id-prefix.js';
import { legacyQaPathId, parseQaPermalink } from '../../gateway/lib/qa-permalink.js';
import type { SqlDb } from '../db/sql.js';
import { pageEntry, pageQa } from './edge-threads.js';

/**
 * The three Generative UI card tools the web 问夹夹 can call. A tool only checks that the id is
 * public and from this turn's retrieval, then reports a call to the host; it fetches no content
 * and writes nothing. The front end loads the card from the public id (`no-store`).
 */
export const CARD_TOOL_SPECS = {
  show_entry_card: { arg: 'entryId', label: '展示条目卡片', description: '在回答旁展示一条整理好的知识条目卡片（结论、要点、来源与截至日期）。命中知识条目（【e:<编号>】）时优先调用它，参数用条目编号或 /a/、/entries?id= 中的编号。没有明确来源编号时不要调用。回答文字里仍要写出结论和链接。' },
  show_answer_card: { arg: 'qaId', label: '展示答案卡片', description: '在回答旁展示一条已公开问答的卡片（带追问上文时用户可在卡内展开回溯）。适合补充具体追问细节、排错过程或标注了「含追问上文」的问答（【q:<编号>】）；参数用完整 24 位问答 id 或 /qa/ 后的 8 位以上十六进制前缀。没有明确来源编号时不要调用。回答文字里仍要写出链接。' },
  show_topic_card: { arg: 'topicId', label: '展示话题卡片', description: '在回答旁展示一个公开话题卡片（显示学习步骤并标出推荐起点）。当用户问怎么系统入门、学习路线、从哪开始，或回答对应某个专题时调用；topicId 必须来自本轮检索结果的 topicId 字段或 list_public_topics 返回值，严禁凭空猜测。回答文字里仍要写出链接。' },
} as const;
export type CardToolName = keyof typeof CARD_TOOL_SPECS;
export const CARD_TOOL_NAMES = Object.keys(CARD_TOOL_SPECS) as CardToolName[];
/** One answer shows at most this many cards (#1394). */
export const MAX_CARDS_PER_ANSWER = 5;
/** Only the shape of a public id or topic slug is accepted; same rule as `cardToolEvents` in agui.ts. */
export const PUBLIC_CARD_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The chat stream's internal `tool` event; the AG-UI translator turns it into TOOL_CALL_START/ARGS/END. */
export interface CardCall { name: CardToolName; id: string; toolCallId: string }

/**
 * Appended to the system prompt of a web turn that has the card tools, and only then. A turn without
 * cards (QQ, legacy chat, switch off) gets no extra text, so its prompt is byte-for-byte the old one.
 */
export const CARD_RULES = [
  '卡片工具协同（show_entry_card、show_answer_card、show_topic_card）：',
  '1) 优先级与选型：命中知识条目（【e:<编号>】）且已覆盖核心结论时，优先调用 show_entry_card，不必把同结论下多条零散问答重复弹成答案卡；仅当某条公开问答（【q:<编号>】）提供了条目之外的具体追问细节或标注「含追问上文」时，再调用 show_answer_card。用户问怎么系统入门、学习路线、从哪开始或讨论某专题时，用检索结果里的 topicId，或先调 list_public_topics 获取真实 topicId，再调用 show_topic_card。',
  '2) 不调用边界：没有来源编号；来源是网页或 GitHub 仓库而不是站内知识库；编号只是你的猜测或用户贴的；用户只是闲聊。工具要求改用完整 id 时，只用本轮检索结果里的那个 id 再调用一次，不要向用户说明失败。',
  `3) 数量克制与正文分工：一条回答最多展示 ${MAX_CARDS_PER_ANSWER} 张卡片，常规建议只展示 1–2 张最直接相关的卡片，同一条不要重复调用。调用卡片工具不代替文字：回答里仍照常写结论，并保留站内链接（/a/<编号>-<短名>、/qa/<编号>-<短名>、/topics/<id> 这类路径）；正文侧重针对用户具体场景作答，不必把卡片里的全部要点或步骤清单机械复读两遍，没有卡片也要回答完整。`,
].join('\n');

/** What the host knows about public ids. Injected so tests need no D1. */
export interface CardChecks {
  entryPublic?(id: string): Promise<boolean>;
  qaPublic(id: string): Promise<boolean>;
  topicPublic(id: string): Promise<boolean>;
  /** 8–23 hex prefix → one public_qa id, `'many'` when the range has two, undefined when none (#1683). */
  qaPrefix?(prefix: string): Promise<string | 'many' | undefined>;
}

const HEX24 = /^[a-f0-9]{24}$/;
const SHORT_HEX = /^[a-f0-9]{8,23}$/;
/** Told to the model so it can call again with the full id. Stripped from the user-visible answer. */
const CARD_QUIET = '不要向用户说明这次失败，用文字回答并保留链接。';
const CARD_FIX = `请改用本轮检索结果里的完整 24 位问答 id 再调用一次。${CARD_QUIET}`;

/**
 * One public_qa id for an 8–23 hex prefix.
 * Same primary-key range as #1678 (`id >= prefix AND id < upper ORDER BY id LIMIT 2`), on `public_qa`
 * rather than `public_messages`: a question and its answer are two message rows and must not look
 * like two cards. Two hits are not a card.
 */
const QA_PREFIX_SQL = 'SELECT id FROM public_qa WHERE id >= ? AND id < ? AND (? = 0 OR visitor = 1) ORDER BY id LIMIT 2';

export async function qaIdByPrefix(sql: SqlDb, prefix: string, scope: 'all' | 'featured'): Promise<string | 'many' | undefined> {
  const key = prefix.toLowerCase();
  const upper = hexPrefixUpper(key);
  if (!upper || !SHORT_HEX.test(key)) return undefined;
  const rows = await sql.prepare(QA_PREFIX_SQL).bind(key, upper, scope === 'featured' ? 1 : 0).all<{ id: string }>();
  const ids = rows.map(row => row.id).filter(id => HEX24.test(id) && id.startsWith(key));
  if (ids.length >= 2) return 'many';
  return ids[0];
}

/** Full 24-hex id, an 8–23 hex prefix, or the prefix inside a `/qa/<prefix>-<短名>` path. Other public ids stay exact. */
function qaCardKey(raw: string): { kind: 'id'; id: string } | { kind: 'prefix'; prefix: string } | undefined {
  const text = raw.trim();
  if (!text || text.length > 2048) return undefined;
  if (text.startsWith('/qa/') || text.startsWith('qa/')) {
    const path = text.startsWith('/') ? text : `/${text}`;
    const full = legacyQaPathId(path);
    if (full && HEX24.test(full)) return { kind: 'id', id: full };
    const parsed = parseQaPermalink(path);
    if (parsed && SHORT_HEX.test(parsed.code)) return { kind: 'prefix', prefix: parsed.code };
    return undefined;
  }
  const lower = text.toLowerCase();
  if (HEX24.test(lower)) return { kind: 'id', id: lower };
  if (SHORT_HEX.test(lower)) return { kind: 'prefix', prefix: lower };
  const bare = /^([a-f0-9]{8,23})-.+$/i.exec(text);
  if (bare?.[1]) return { kind: 'prefix', prefix: bare[1].toLowerCase() };
  if (PUBLIC_CARD_ID.test(text)) return { kind: 'id', id: text };
  return undefined;
}

/** Entry id, `e:<id>`, `/a/<id>-<短名>`, or `/entries?id=<id>`. */
function entryCardId(raw: string): string | undefined {
  let text = raw.trim();
  if (!text || text.length > 2048) return undefined;
  const wrapped = /^【\s*e:([^】\s]+)\s*】$/i.exec(text);
  if (wrapped?.[1]) text = wrapped[1];
  else if (/^e:/i.test(text)) text = text.slice(2).trim();
  if (text.startsWith('/a/') || text.startsWith('a/')) {
    const path = text.startsWith('/') ? text : `/${text}`;
    return parseEntryPermalink(path)?.id;
  }
  if (text.startsWith('/entries?') || text.startsWith('entries?')) {
    const query = text.slice(text.indexOf('?'));
    return legacyEntryId('/entries', query);
  }
  return PUBLIC_CARD_ID.test(text) ? text : undefined;
}

/** Public ids from D1: a published entry in `entries`, a Q&A in `public_qa` (a withdrawn one is gone from it), a top-level folder in `topic_nodes`. */
export function d1CardChecks(sql: SqlDb, scope: 'all' | 'featured'): CardChecks {
  return {
    entryPublic: async id => !!(await pageEntry(sql, id, scope)),
    qaPublic: async id => !!(await pageQa(sql, id, scope)),
    topicPublic: async id => !!(await sql.prepare('SELECT id FROM topic_nodes WHERE id=? AND parent_id IS NULL').bind(id).first()),
    qaPrefix: prefix => qaIdByPrefix(sql, prefix, scope),
  };
}

/** Public ids the turn's own retrieval showed the model; a card may only use these (#1546 P3). */
export interface CardSession {
  call(name: CardToolName, raw: unknown): Promise<string>;
  /** Record entry ids (`entries.id`) that this turn's retrieval returned. */
  allowEntries(ids: Iterable<string>): void;
  /** Record answer ids (public_qa ids) that this turn's retrieval returned. */
  allowAnswers(ids: Iterable<string>): void;
  /** Record topic ids that this turn's retrieval returned. */
  allowTopics(ids: Iterable<string>): void;
  /** Scan retrieved text for topic links (`/topics?...=<id>`, `/topics/<id>`) and allow those ids. */
  scanTopics(text: string): void;
  /** The cards committed with this turn's finished answer, in emit order. */
  shownCards(): readonly { name: CardToolName; id: string }[];
  /** The turn finished with an answer: send the buffered card events to the host, in order. */
  commit(): void;
  /** The turn failed, timed out or was aborted: drop buffered card events so the front end never gets an orphan card. */
  discard(): void;
}

const TOPIC_LINK = /\/topics?(?:\/|[?&](?:[a-z_]*=[^&\s]*&)*(?:topic|folder|filter)=)([A-Za-z0-9_-]{1,64})/g;

/**
 * One session per turn: it owns the five-call cap, the dedupe and the buffer of card events.
 * Every call counts toward the cap, valid or not (a bad call used to cost a D1 read each, 80 calls = 81 reads).
 * Ids must come from this turn's retrieval, not just look like public ids. `call` resolves to text and never throws.
 * Events are buffered until `commit()`; after an error, `discard()` leaves the front end with no orphan card.
 */
export function createCardSession(checks: CardChecks, emit: (call: CardCall) => void, max = MAX_CARDS_PER_ANSWER): CardSession {
  const shown = new Set<string>();
  const entries = new Set<string>();
  const answers = new Set<string>();
  const topics = new Set<string>();
  let pending: CardCall[] = [];
  const committed: { name: CardToolName; id: string }[] = [];
  let seq = 0;
  let attempts = 0;
  const allowedEntry = (id: string): string | undefined => {
    if (entries.has(id)) return id;
    const lower = id.toLowerCase();
    for (const known of entries) if (known.toLowerCase() === lower) return known;
    return undefined;
  };
  const allowed = (id: string): string | undefined => {
    if (answers.has(id)) return id;
    if (!HEX24.test(id)) return undefined;
    for (const known of answers) if (known.toLowerCase() === id) return known;
    return undefined;
  };
  const resolveId = async (name: CardToolName, given: string): Promise<{ id: string } | { error: string }> => {
    if (name === 'show_entry_card') {
      const id = entryCardId(given);
      if (!id) return { error: `错误：entryId 不是合法的公开 id，没有展示卡片。${CARD_QUIET}` };
      const known = allowedEntry(id);
      if (!known) return { error: `错误：这个条目编号不在本轮检索结果里，没有展示卡片。${CARD_QUIET}` };
      return { id: known };
    }
    if (name === 'show_topic_card') {
      if (!PUBLIC_CARD_ID.test(given)) return { error: `错误：topicId 不是合法的公开 id，没有展示卡片。${CARD_QUIET}` };
      if (!topics.has(given)) return { error: `错误：这个话题编号不在本轮检索结果里，没有展示卡片。${CARD_QUIET}` };
      return { id: given };
    }
    const key = qaCardKey(given);
    if (!key) return { error: `错误：qaId 不是合法的公开 id，没有展示卡片。${CARD_FIX}` };
    if (key.kind === 'id') {
      const known = allowed(key.id);
      if (!known) return { error: `错误：这个问答编号不在本轮检索结果里，没有展示卡片。${CARD_FIX}` };
      return { id: known };
    }
    let hit: string | 'many' | undefined;
    try { hit = checks.qaPrefix ? await checks.qaPrefix(key.prefix) : undefined; } catch { hit = undefined; }
    if (hit === 'many') return { error: `错误：这个短前缀对上了多条问答，没有展示卡片。${CARD_FIX}` };
    const known = typeof hit === 'string' ? allowed(hit) : undefined;
    if (!known) return { error: `错误：这个问答编号不在本轮检索结果里，没有展示卡片。${CARD_FIX}` };
    return { id: known };
  };
  return {
    allowEntries(ids) { for (const id of ids) if (typeof id === 'string') entries.add(id); },
    allowAnswers(ids) { for (const id of ids) if (typeof id === 'string') answers.add(id); },
    allowTopics(ids) { for (const id of ids) if (typeof id === 'string') topics.add(id); },
    scanTopics(text) { for (const m of text.matchAll(TOPIC_LINK)) topics.add(m[1]); },
    shownCards() { return committed; },
    commit() {
      const out = pending;
      pending = [];
      for (const c of out) {
        committed.push({ name: c.name, id: c.id });
        emit(c);
      }
    },
    discard() { pending = []; },
    async call(name, raw) {
      const spec = CARD_TOOL_SPECS[name];
      if (!spec) return '错误：未知的卡片工具。';
      if (attempts >= max) return `错误：这条回答最多调用 ${max} 次卡片工具，已达上限，没有展示。请继续用文字回答。`;
      attempts++;
      const given = raw && typeof raw === 'object' ? (raw as Record<string, unknown>)[spec.arg] : undefined;
      if (typeof given !== 'string') return `错误：${spec.arg} 不是合法的公开 id，没有展示卡片。${name === 'show_answer_card' ? CARD_FIX : CARD_QUIET}`;
      const resolved = await resolveId(name, given);
      if ('error' in resolved) return resolved.error;
      const key = `${name}:${resolved.id}`;
      if (shown.has(key)) return '这张卡片已经展示过了，不需要再调用。';
      let ok = false;
      try {
        ok = name === 'show_entry_card'
          ? (checks.entryPublic ? await checks.entryPublic(resolved.id) : false)
          : name === 'show_answer_card'
            ? await checks.qaPublic(resolved.id)
            : await checks.topicPublic(resolved.id);
      } catch { ok = false; }
      if (!ok) {
        const noun = name === 'show_entry_card' ? '条目' : name === 'show_answer_card' ? '问答' : '话题';
        return `错误：这个${noun}不是公开的，或已经撤回，没有展示卡片。${CARD_QUIET}`;
      }
      shown.add(key);
      pending.push({ name, id: resolved.id, toolCallId: `card-${++seq}` });
      return '卡片已展示。回答文字里仍要写出结论和链接。';
    },
  };
}

const ARG_DESC: Record<CardToolName, string> = {
  show_entry_card: '本轮检索结果中的公开条目 id（【e:<编号>】 中的编号，或 /a/、/entries?id= 中的编号）',
  show_answer_card: '完整 24 位问答 id，或 /qa/ 链接里的 8–23 位十六进制前缀',
  show_topic_card: '公开话题 id，只含字母、数字、下划线、连字符，最长 64',
};

/** The card tools, bound to a session. They are not wrapped by the per-turn tool-call gate: they fetch nothing. */
export function cardTools(session: CardSession): AgentTool<any>[] {
  return CARD_TOOL_NAMES.map(name => {
    const spec = CARD_TOOL_SPECS[name];
    return {
      name,
      label: spec.label,
      description: spec.description,
      parameters: Type.Object({ [spec.arg]: Type.String({ description: ARG_DESC[name] }) }, { additionalProperties: false }),
      async execute(_id: string, params: unknown) { return { content: [{ type: 'text', text: await session.call(name, params) }], details: {} }; },
    } as AgentTool<any>;
  });
}
