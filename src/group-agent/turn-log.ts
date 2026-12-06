/**
 * One cloud group turn, answered or not (#961), the group side of the web turn log (src/web-agent/turn-log.ts):
 * the full trace to D1 `group_agent_traces` (0038, #990), then one row in D1 `group_agent_turns` (0033) for filtering.
 * #990 moved the trace out of SESSION_BUCKET: old objects there stay as they are and old rows keep their `r2_key`;
 * new rows leave it NULL. The trace is what the model saw, so it can hold QQ numbers from the recent chat lines;
 * the turn row carries only the salted group label. No write may change the answer.
 * A new turn row also adds its token usage to `group_agent_usage` (0036, #980), which token_stats reads.
 * purgeTurnLogs deletes traces after TRACE_DAYS and turn rows after TURN_DAYS, from the daily cron (worker.ts).
 */
import { d1Sql, type D1Like, type SqlDb } from "../db/sql.js";
import type { PlanSkip } from "./catalog.js";
import { groupLabel } from "./group-label.js";
import type { ToolFailure } from "./loop.js";
import type { ImageTrace } from "./turn-images.js";
import type { TracedAttempt } from "../observability/llm-trace.js";

/** A tool's failure as the trace keeps it (#964): which tool, then its own categories. */
export type ToolFailureTrace = { tool: string } & ToolFailure;

export type TurnStatus = "ok" | "refused" | "failed" | "timeout" | "aborted" | "dropped";

/** One model attempt as the trace keeps it (loop.ts runAttempt). */
export interface AttemptTrace {
  provider: string;
  id: string;
  called: boolean;
  failure?: string;
  /** The model's own refusal delivered as an error: the chain stops there (queue-policy.ts providerFailure). */
  refused?: boolean;
  /** The upstream HTTP status the error text starts with, when it starts with one. */
  http?: number;
  /** The SDK's error text as it came back, usually the upstream status and body. */
  error?: string;
  stopReason?: string;
  /** The attempt's whole conversation: the user message, every tool call and result, the replies with usage. */
  messages: unknown[];
}

/** What the loop learns during a turn that its result does not carry. Filled through LoopDeps.trace. */
export interface TurnTrace {
  system?: string;
  prompt?: string;
  attempts: AttemptTrace[];
  /** Why tools came back without what they went for (#964), in call order. */
  toolFailures?: ToolFailureTrace[];
  /** #1036: whether the turn had images, how each was read or why not, and whether see_image was offered and called. */
  images?: ImageTrace;
  /** #1157: how many profile facts the turn carried. Never their text: the prompt in the trace has a placeholder. */
  profile?: { facts: number };
  /**
   * The Langfuse export's copy (src/observability): the prompt and attempts as the model saw
   * them, profile block included, with each attempt's system prompt, tool definitions and timing. Never written to D1.
   */
  export?: { prompt: string; role: string; attempts: TracedAttempt[] };
}

export interface GroupTurnLog {
  v: 1;
  /** The turn id (the QQ message id), unique per group. */
  id: string;
  /** The message time from the router. */
  at: string;
  ms: number;
  group: string;
  document: boolean;
  status: TurnStatus;
  failure?: string;
  stopped?: string;
  /** The host notice code sent instead of an answer (user-notice.ts). */
  notice?: string;
  delivery?: string;
  provider: string;
  model: string;
  fallback: boolean;
  attempts: AttemptTrace[];
  skipped: PlanSkip[];
  tools: string[];
  toolFailures?: ToolFailureTrace[];
  images?: ImageTrace;
  profile?: { facts: number };
  /** #1200: the delivered answer matched a no-answer rule (knowledge-gap/no-answer.ts). The answer text itself is not logged. */
  noAnswer?: boolean;
  question: string;
  prompt?: string;
  /** #1166: the whole text too (systemTrace); traces written before it have only sha256 and chars. */
  system?: SystemTrace;
  /** A thrown error's message (the group object's catch). */
  error?: string;
}

type Log = (event: string, data: Record<string, unknown>) => void;

/**
 * #990: one trace row stays well under D1's 2 MB row limit and a day of a busy group stays a few hundred MB at
 * most. Counted in UTF-8 bytes, as D1 stores the text; 0038 checks the same bound.
 */
export const TRACE_MAX_BYTES = 512 * 1024;
/** The second try for a trace D1 refused: under D1's 100 KB statement cap. */
export const TRACE_RETRY_BYTES = 96 * 1024;
/** Days the full traces are kept, and the turn rows (0033). group_agent_usage (0036) is never deleted here. */
export const TRACE_DAYS = 30;
export const TURN_DAYS = 180;
export function turnStatus(failure: string | undefined, opts: { notice?: string; refused?: boolean }): TurnStatus {
  if (failure === "stopped" || failure === "reset") return "aborted";
  if (failure === "deadline") return "timeout";
  if (failure?.startsWith("queue_")) return "dropped";
  if (failure) return "failed";
  if (opts.refused) return "refused";
  return opts.notice ? "failed" : "ok";
}

/** The upstream status an SDK error text starts with ("503 {…}", "402 status code (no body)"). */
export function httpStatus(error: string): number | undefined {
  const match = /^(?:Error: )?([1-5]\d\d)\b/.exec(error.trim());
  return match ? Number(match[1]) : undefined;
}

export async function textDigest(text: string): Promise<{ sha256: string; chars: number }> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return { sha256: [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join(""), chars: text.length };
}

export interface SystemTrace { sha256: string; chars: number; text?: string }

/**
 * #1166: the system prompt the loop built (before each attempt's model identity, loop.ts), whole, so a replay gets the
 * same input; sha256 and chars stay for readers of older traces. It holds no group number and no QQ number but the
 * owner's, which the persona states (the ids only pick the admin and manager branches, group-chat-prompt.ts), and its
 * corrections are admin-written rules; the trace's 30 days apply.
 */
export async function systemTrace(text: string): Promise<SystemTrace> {
  return { ...await textDigest(text), text };
}

/** Token totals over the attempts' assistant messages. Missing usage counts as 0. */
export function tokenTotals(attempts: readonly AttemptTrace[]): { input: number; output: number } {
  let input = 0, output = 0;
  for (const message of attempts.flatMap(a => a.messages)) {
    const row = message as { role?: string; usage?: { input?: unknown; output?: unknown } };
    if (row?.role !== "assistant") continue;
    if (typeof row.usage?.input === "number" && row.usage.input > 0) input += row.usage.input;
    if (typeof row.usage?.output === "number" && row.usage.output > 0) output += row.usage.output;
  }
  return { input, output };
}

export interface ModelUsage { provider: string; model: string; input: number; output: number; cacheRead: number; cacheWrite: number }

/**
 * #980: each attempt's replies under that attempt's own model, all four kinds, for `group_agent_usage` (0036).
 * One attempt is one model (a fresh Agent per attempt, loop.ts runAttempt), so a fallback does not move the first
 * model's usage onto the one that answered. Models with no usage are left out.
 */
export function usageByModel(attempts: readonly AttemptTrace[]): ModelUsage[] {
  const counted = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  const byModel = new Map<string, ModelUsage>();
  for (const attempt of attempts) {
    const provider = attempt.provider.slice(0, 80), model = attempt.id.slice(0, 160);
    if (!provider || !model) continue;
    for (const message of attempt.messages) {
      const row = message as { role?: string; usage?: Record<string, unknown> };
      if (row?.role !== "assistant" || !row.usage) continue;
      const key = `${provider}\n${model}`;
      const sum = byModel.get(key) ?? { provider, model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      sum.input += counted(row.usage.input);
      sum.output += counted(row.usage.output);
      sum.cacheRead += counted(row.usage.cacheRead);
      sum.cacheWrite += counted(row.usage.cacheWrite);
      byModel.set(key, sum);
    }
  }
  return [...byModel.values()].filter(u => u.input + u.output + u.cacheRead + u.cacheWrite > 0);
}

/** see_image results are base64 images (#892): the trace keeps their type and size, not the bytes. */
function withoutImageBytes(this: unknown, key: string, value: unknown): unknown {
  const holder = this as { type?: unknown } | null;
  if (key === "data" && typeof value === "string" && holder?.type === "image") return `[${value.length} base64 chars]`;
  return value;
}

/** Each string longer than `cap` characters is cut and says how much went; image bytes as above. */
function capped(cap: number) {
  return function (this: unknown, key: string, value: unknown): unknown {
    const kept = withoutImageBytes.call(this, key, value);
    if (typeof kept !== "string" || kept.length <= cap) return kept;
    const end = /[\uD800-\uDBFF]/.test(kept[cap - 1]!) ? cap - 1 : cap;
    return `${kept.slice(0, end)}…[truncated ${kept.length - end} chars]`;
  };
}

/** Tried in order until the trace fits: long texts (prompts, tool results, raw errors) are cut first. */
const TRACE_CAPS = [16_384, 4_096, 1_024, 256];
const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

/**
 * #990: the trace as stored, at most `max` UTF-8 bytes. Under the cap it is the whole JSON. Over it, every long
 * string is cut (`truncated: { bytes, cap }` gives the original size); if that cannot fit, each attempt's messages are
 * dropped and counted (`droppedMessages`), and as a last resort only the turn's identity and outcome are kept.
 * Numbers and keys are never cut, and the turn row (0033) always has the full counts. #1166: the system text (about
 * 7k characters, more with many corrections) is under the first cap, so it stays whole there and only the later caps cut it, like any other
 * text; its sha256 and chars stay, so a reader can tell a cut text from the original (trace-replay.ts tracedSystem).
 */
export function traceText(log: GroupTurnLog, max = TRACE_MAX_BYTES): { text: string; bytes: number; truncated: boolean } {
  const whole = JSON.stringify(log, withoutImageBytes);
  const size = utf8Bytes(whole);
  if (size <= max) return { text: whole, bytes: size, truncated: false };
  for (const cap of TRACE_CAPS) {
    const text = JSON.stringify({ ...log, truncated: { bytes: size, cap } }, capped(cap));
    const bytes = utf8Bytes(text);
    if (bytes <= max) return { text, bytes, truncated: true };
  }
  const cap = TRACE_CAPS.at(-1)!;
  const attempts = log.attempts.map(a => ({ ...a, messages: [], droppedMessages: a.messages.length }));
  let text = JSON.stringify({ ...log, attempts, truncated: { bytes: size, cap, messages: "dropped" } }, capped(cap));
  if (utf8Bytes(text) > max) {
    const { v, id, at, ms, group, status, failure, provider, model } = log;
    text = JSON.stringify({ v, id, at, ms, group, status, failure, provider, model, truncated: { bytes: size, cap, messages: "dropped", rest: "dropped" } }, capped(cap));
  }
  return { text, bytes: utf8Bytes(text), truncated: true };
}

const errorText = (error: unknown) => String((error as Error)?.message ?? error).slice(0, 200);

export class GroupTurnLogger {
  constructor(private readonly deps: { sql?: SqlDb; salt?: string; log?: Log }) {}

  /** The pseudonymous group label (group-label.ts). Without a salt the group is not named at all. */
  label(groupId: string): Promise<string> {
    return this.deps.salt ? groupLabel(groupId, this.deps.salt) : Promise.resolve("unsalted");
  }

  /** The trace row, then the turn row, then its usage, each on its own so one failing leaves the others. Never throws. */
  async write(log: GroupTurnLog): Promise<void> {
    if (!this.deps.sql) return;
    const day = log.at.slice(0, 10);
    const insertTrace = (trace: ReturnType<typeof traceText>) => this.deps.sql!.prepare("INSERT OR IGNORE INTO group_agent_traces (grp, turn_id, at, day, bytes, truncated, trace) VALUES (?,?,?,?,?,?,?)")
      .bind(log.group, log.id, log.at, day, trace.bytes, trace.truncated ? 1 : 0, trace.text).run();
    try {
      const trace = traceText(log);
      try {
        await insertTrace(trace);
      } catch (error) {
        // D1 caps one statement at 100 KB and does not say whether bound values count:
        // a large trace is tried once more under that cap, and the line says what D1 answered.
        if (trace.bytes <= TRACE_RETRY_BYTES) throw error;
        this.deps.log?.("group_turn_trace_shrunk", { bytes: trace.bytes, message: errorText(error) });
        await insertTrace(traceText(log, TRACE_RETRY_BYTES));
      }
    } catch (error) {
      // Before 0038 is applied only this line appears; the turn row below is still written.
      this.deps.log?.("group_turn_trace_failed", { message: errorText(error) });
    }
    const tokens = tokenTotals(log.attempts);
    const counts: Record<string, number> = {};
    for (const name of log.tools) counts[name] = (counts[name] ?? 0) + 1;
    const attempts = log.attempts.map(a => ({ provider: a.provider, id: a.id, called: a.called, ...(a.failure ? { failure: a.failure } : {}), ...(a.refused ? { refused: true } : {}), ...(a.http ? { http: a.http } : {}) }));
    let inserted = false;
    try {
      // r2_key stays NULL for new rows (#990): the trace is the group_agent_traces row with the same (grp, turn_id).
      inserted = (await this.deps.sql.prepare("INSERT OR IGNORE INTO group_agent_turns (grp, turn_id, at, day, status, failure, stopped, document, provider, model, fallback, attempts, skipped, tools, tool_calls, input_tokens, output_tokens, ms, delivery, no_answer) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .bind(log.group, log.id, log.at, day, log.status, log.failure ?? null, log.stopped ?? null, log.document ? 1 : 0,
          log.provider || null, log.model || null, log.fallback ? 1 : 0, JSON.stringify(attempts), JSON.stringify(log.skipped), JSON.stringify(counts),
          log.tools.length, tokens.input, tokens.output, Math.max(0, Math.round(log.ms)), log.delivery ?? null, log.noAnswer ? 1 : 0).run()).changes === 1;
    } catch (error) {
      // Before 0033 is applied only this line appears; the trace above is already written.
      this.deps.log?.("group_turn_index_failed", { message: errorText(error) });
    }
    // #980: only a turn whose row is new adds its usage, so a second write of the same turn counts nothing again.
    const usage = inserted ? usageByModel(log.attempts) : [];
    if (!usage.length) return;
    const add = this.deps.sql.prepare("INSERT INTO group_agent_usage (day, grp, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(day, grp, provider, model) DO UPDATE SET input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens, cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens, cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens");
    try {
      await this.deps.sql.batch(usage.map(u => add.bind(day, log.group, u.provider, u.model, u.input, u.output, u.cacheRead, u.cacheWrite)));
    } catch (error) {
      // Before 0036 is applied only this line appears; the turn row is already written.
      this.deps.log?.("group_turn_usage_failed", { message: errorText(error) });
    }
  }
}

export interface PurgeResult { traces: number; turns: number; more: boolean }

/** Rows per DELETE and DELETEs per table per run: 5,000 rows a day, so one statement never holds D1 for long. */
const PURGE_BATCH = 200;
const PURGE_MAX_BATCHES = 25;
const PURGES = [
  { key: "traces", table: "group_agent_traces", days: TRACE_DAYS },
  { key: "turns", table: "group_agent_turns", days: TURN_DAYS },
] as const;

/**
 * #990: deletes trace rows older than TRACE_DAYS and turn rows older than TURN_DAYS (by `day`, the UTC date of `at`),
 * `batch` rows per statement through the day indexes (0038 group_agent_traces_day, 0033 group_agent_turns_day), at
 * most `maxBatches` statements per table per run. `more` says a cap was reached; the next run carries on. Never throws.
 */
export async function purgeTurnLogs(sql: SqlDb, now = Date.now(), options: { batch?: number; maxBatches?: number; log?: Log } = {}): Promise<PurgeResult> {
  const batch = options.batch ?? PURGE_BATCH, maxBatches = options.maxBatches ?? PURGE_MAX_BATCHES;
  const result: PurgeResult = { traces: 0, turns: 0, more: false };
  for (const { key, table, days } of PURGES) {
    const before = new Date(now - days * 86_400_000).toISOString().slice(0, 10);
    const statement = sql.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE day < ? LIMIT ?)`);
    try {
      for (let i = 0; i < maxBatches; i++) {
        const { changes } = await statement.bind(before, batch).run();
        result[key] += changes;
        if (changes < batch) break;
        if (i === maxBatches - 1) result.more = true;
      }
    } catch (error) {
      // Before 0033 or 0038 is applied: the other table is still cleaned.
      options.log?.("group_turn_purge_failed", { table, message: errorText(error) });
    }
  }
  options.log?.("group_turn_purge", { ...result });
  return result;
}

export interface TurnLogEnv {
  DB?: D1Like;
  /** `on` writes the log and runs its retention. wrangler.jsonc sets it for staging only; production sets it in the dashboard (#961). */
  GROUP_TURN_LOG?: string;
  /** Legacy salt kept for historical groupLabel hash compatibility with existing rows. */
  CF_AIG_GROUP_SALT?: string;
  DASHBOARD_PSEUDONYM_SECRET?: string;
}

const turnLogOn = (env: Pick<TurnLogEnv, "GROUP_TURN_LOG">) => env.GROUP_TURN_LOG?.trim() === "on";

export function turnLoggerFor(env: TurnLogEnv, log?: Log): GroupTurnLogger | undefined {
  if (!turnLogOn(env) || !env.DB) return undefined;
  // Keep CF_AIG_GROUP_SALT fallback for historical groupLabel hash compatibility.
  const salt = env.CF_AIG_GROUP_SALT || env.DASHBOARD_PSEUDONYM_SECRET || undefined;
  return new GroupTurnLogger({ sql: d1Sql(env.DB), salt, log });
}

const consoleLog: Log = (event, data) => console.log(JSON.stringify({ event, ...data }));

/**
 * #990: the daily cron's retention (worker.ts SEAL_CRON). Only where GROUP_TURN_LOG=on, the switch that writes these
 * rows: an environment that never turned it on (production until the maintainer does) is not read at all.
 */
export async function runTurnLogPurge(env: Pick<TurnLogEnv, "DB" | "GROUP_TURN_LOG">, now = Date.now(), log: Log = consoleLog): Promise<PurgeResult | undefined> {
  if (!turnLogOn(env)) return undefined;
  const db = env.DB;
  return db ? purgeTurnLogs(d1Sql(db), now, { log }) : undefined;
}
