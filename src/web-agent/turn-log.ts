import type { SqlDb } from '../db/sql.js';
import type { AskTrace } from './edge-ask.js';
import { isNoAnswer } from '../knowledge-gap/no-answer.js';
import { partialMissPhrase } from '../knowledge-gap/partial-miss.js';
import { recordGapSignal } from '../knowledge-gap/signals.js';

/**
 * One web turn on the Worker, written whole to R2 for evals and tests (#541, Joye 2026-10-17).
 * Guests and accounts alike, answered or not, once quota was taken. The model input is in
 * `trace.messages`: the user message with its page and thread context, every tool call and
 * result, and the reply. No QQ id, no IP: a guest is the keyed IP hash the quota already uses.
 * One object per turn, written once; the bucket is private.
 */
export interface TurnLog {
  v: 1;
  id: string;
  at: string;
  ms: number;
  viewer: { kind: 'guest'; key: string } | { kind: 'account'; userId: string };
  /** 'qq' is the shared QQ private thread; 'web' a new thread; 'thread' a follow-up. */
  target: 'guest' | 'web' | 'thread' | 'qq';
  threadId?: string;
  origin?: string;
  page?: { kind: 'qa' | 'entry'; id: string };
  fromSearch: boolean;
  question: string;
  /** What the model was asked: the question plus the retrieval block. */
  prompt: string;
  context: string;
  status: 'ok' | 'aborted' | 'failed' | 'timeout';
  /** The answer as delivered, after redaction and source links. */
  answer?: string;
  retrieved: number;
  /** #1157: profile facts the turn carried. Their text is replaced by a placeholder in `context` and `trace`. */
  profileFacts?: number;
  cited?: string[];
  /** #1461: no site hit this turn. */
  kbMiss?: boolean;
  /** #1461: the model called web_search or web_fetch this turn. With `kbMiss`, it is the "searched the web after a site miss" count. */
  webSearched?: boolean;
  /** #1461: the answer ends by handing the next step back to the user ("需要的话我去搜"). */
  handback?: boolean;
  /** #1475: the turn had web_search / web_fetch available (a TinyFish key is configured). Without it `webSearched` can never be true, so a miss-then-web ratio must be taken over turns where this is true. */
  webAvailable?: boolean;
  /** #1477: a tool call was refused by the per-turn cap (the refusal text is in the trace). */
  toolLimited?: boolean;
  /** Committed Generative UI cards for this turn, used for trace attribution. */
  cards?: { name: string; id: string }[];
  trace?: AskTrace;
  /** Written by POST /api/agent/stop for a turn whose request was lost (#1331). Never replaces or outranks the turn's own log. */
  brief?: true;
}

export type TurnLogSink = (log: TurnLog) => Promise<void>;

/**
 * The context and trace as the model saw them, profile block included, for the Langfuse export only (the R2 log above
 * keeps the placeholder, #1157). Set only when the turn carried a profile.
 */
export const fullTurnSource = new WeakMap<TurnLog, { context: string; trace?: AskTrace }>();

interface Bucket {
  put(key: string, value: string, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
}

export const turnLogKey = (log: Pick<TurnLog, 'at' | 'id'> & { brief?: true }): string => `web-agent/${log.at.slice(0, 10)}/${log.at}-${log.id}${log.brief ? '.stop' : ''}.json`;

export function r2TurnLog(bucket: Bucket): TurnLogSink {
  return async log => { await bucket.put(turnLogKey(log), JSON.stringify(log), { httpMetadata: { contentType: 'application/json' } }); };
}

/** Names of the tools the model called in this trace. */
export function toolCallNames(trace: AskTrace | undefined): string[] {
  const names: string[] = [];
  for (const m of trace?.messages ?? []) {
    const row = m as { role?: string; content?: unknown };
    if (row?.role !== 'assistant' || !Array.isArray(row.content)) continue;
    for (const c of row.content as { type?: string; name?: unknown }[]) if (c?.type === 'toolCall' && typeof c.name === 'string') names.push(c.name);
  }
  return names;
}

// The assistant offers to search/look up (or asks the user to say so) instead of doing it. The user doing the looking
// ("可以查看官方文档") and past/finished lookups ("我查到了") are not hand-backs.
const VERB = '(?:搜索|搜|查询|查|找|联网|检索|展开)(?![到过了])';
const OFFER_ME = '(?:帮你|帮您|再|重新|去|来|继续|直接|上网|到网上|在网上|网上|线上)*';
const HANDBACK = new RegExp([
  `(?:需要的话|有需要的话|如果(?:你|您)?(?:需要|想|愿意)(?:的话)?|(?:你|您)(?:需要|想)的话|如需)[，,、 ]*(?:也|还)?(?:可以|能)?[，,、 ]*(?:让我|我|告诉我|回复|说一声|跟我说)[^。！？\\n]{0,16}?${VERB}`,
  `(?:要不要|需不需要|是否需要|想不想|想让|需要|(?<=可以|能|请)让|请|(?<![不重主紧])要)我${OFFER_ME}${VERB}`,
  `我(?:也|还)?(?:可以|能|愿意)${OFFER_ME}${VERB}`,
  // #1485: 「我也可以按关键词重新检索」: a 按/根据/换… phrase sits between the offer and the verb, so it needs 重新/再/换 before the verb.
  // #1494: 「让我」 only counts as an offer after 可以/能/请 (「老师让我…」「让我重新搜索」 narrate); the gap also passes 、 and 「，或者按」 and 你的/你要的.
  // #1488: 「另外按…再搜」 may lead with 另外/额外; the gap stops at a comma/semicolon or 你 (except 你给的/你提供的…, a modifier of the keyword), where the sentence moves on to what the user does.
  `我(?:也|还)?(?:可以|能|愿意)(?:另外|额外)?(?:按|根据|依据|围绕|换|用)(?:你(?:(?:给|提供|说|指定|输入|要|想要)的|的)|、|[，,](?=或者?(?:按|根据|依据|围绕|换|用))|[^。！？，,、；;你\\n]){0,16}?(?:重新|再|另外|换个[^。！？\\n]{0,4}?)${VERB}`,
  `(?:回复|告诉我|说一声)[^。！？\\n]{0,10}我(?:再|就|来|去)*${VERB}`,
].join('|'));
/** #1461: the last sentences hand the next step back instead of doing it. Only the tail counts. */
export function endsWithHandback(answer: string | undefined): boolean {
  return !!answer && (HANDBACK.test(answer.trim().slice(-80)) || ASKS_CONTINUE.test(answer));
}
// #1477: "回复「继续查」我就接着……" after the tool cap can sit anywhere in the answer, not only the last 80 characters.
// Only 回复/发送 directly followed by 继续查/搜/检索/找 (not 查看/查阅/查询/查寻/搜索引…); 输入 counts only when quoted.
const ASKS_CONTINUE = /(?:(?:回复|发送?)[:：\s]{0,2}[「“"'『]?|输入[:：\s]{0,2}[「“"'『])继续(?:查|搜|检索|找)(?![看阅询寻]|索引)/;

/** Token and tool-call totals over the trace's assistant messages. Missing usage counts as 0. */
export function traceTotals(trace: AskTrace | undefined): { input: number; output: number; toolCalls: number } {
  let input = 0, output = 0, toolCalls = 0;
  for (const m of trace?.messages ?? []) {
    const row = m as { role?: string; usage?: { input?: unknown; output?: unknown }; content?: unknown };
    if (row?.role !== 'assistant') continue;
    if (typeof row.usage?.input === 'number' && row.usage.input > 0) input += row.usage.input;
    if (typeof row.usage?.output === 'number' && row.usage.output > 0) output += row.usage.output;
    if (Array.isArray(row.content)) toolCalls += row.content.filter(c => (c as { type?: string })?.type === 'toolCall').length;
  }
  return { input, output, toolCalls };
}

/** One row in D1 `web_agent_turns` (0024) per logged turn, for filtering; the text stays in R2. no_answer (0066, #1200) is the rule in knowledge-gap/no-answer.ts. Call after the object is written. */
export async function indexTurn(sql: SqlDb, log: TurnLog): Promise<void> {
  const t = traceTotals(log.trace);
  const noAnswer = isNoAnswer({ status: log.status, answer: log.answer });
  // A brief stop log never replaces a row; the turn's own log replaces a brief one, so a short window cannot leave
  // an aborted summary over an ok answer (#1331).
  const conflict = log.brief ? 'ON CONFLICT(id) DO NOTHING'
    : `ON CONFLICT(id) DO UPDATE SET at=excluded.at, day=excluded.day, status=excluded.status, viewer=excluded.viewer, target=excluded.target, model=excluded.model, input_tokens=excluded.input_tokens, output_tokens=excluded.output_tokens, tool_calls=excluded.tool_calls, retrieved=excluded.retrieved, ms=excluded.ms, r2_key=excluded.r2_key, no_answer=excluded.no_answer WHERE web_agent_turns.r2_key LIKE '%.stop.json'`;
  const written = await sql.prepare(`INSERT INTO web_agent_turns (id, at, day, status, viewer, target, model, input_tokens, output_tokens, tool_calls, retrieved, ms, r2_key, no_answer) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ${conflict}`)
    .bind(log.id, log.at, log.at.slice(0, 10), log.status, log.viewer.kind, log.target, log.trace?.model ?? null, t.input, t.output, t.toolCalls, log.retrieved, Math.round(log.ms), turnLogKey(log), noAnswer ? 1 : 0).run();
  // #1505 / #1694: 没答上的问题、或回答里点名的那一处站内没有，进周榜输入。只在这一行真正写入时计一次：
  // 重复写（DO NOTHING / 不满足 WHERE，changes 为 0）不重复计数。整条没答上只记 web_no_answer，不另记部分没答上。
  // 写失败不影响索引行。短语先抽出，recordGapSignal 再过 redactTerm。
  if (written.changes !== 1) return;
  const day = log.at.slice(0, 10);
  if (noAnswer) await recordGapSignal(sql, { channel: 'web_no_answer', text: log.question, day, retrieved: log.retrieved > 0 }).catch(() => false);
  else if (log.status === 'ok') {
    const phrase = partialMissPhrase(log.answer);
    if (phrase) await recordGapSignal(sql, { channel: 'web_partial_miss', text: phrase, day, retrieved: false }).catch(() => false);
  }
}
