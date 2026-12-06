/**
 * Replay group turns from their SQLite traces (#1153): the frozen prompt, the production tool definitions for the
 * role, tool results taken from the trace, and variants of model, thinking level and system prompt.
 * `export` only prints and runs a read-only SELECT; real traces stay in a private directory outside the repository.
 * Not part of CI. Tests use a fake stream.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLocalSqlDb, resolveSqlitePath } from '../src/db/local-db.js';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import type { Model, ThinkingLevel } from '@earendil-works/pi-ai';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { geminiStream } from '../src/google-ai-studio-stream.js';
import { correctionsText, type Correction } from '../src/corrections-text.js';
import { GROUP_API_MODELS, type CatalogModel, type GroupSecretName } from '../src/group-agent/catalog.js';
import { resolveGateway, type GatewayConfig } from '../src/group-agent/gateway.js';
import { createAdminTools } from '../src/group-agent/admin-tools.js';
import { createGroupTools, type GroupToolDeps } from '../src/group-agent/host-tools.js';
import { runAttempt, type GroupSecrets, type HostTool, type LoopDeps, type ToolContent } from '../src/group-agent/loop.js';
import { groupSystemPrompt } from '../src/group-agent/prompt.js';
import { reportSite } from '../src/group-agent/report-steps.js';
import { textDigest, type GroupTurnLog } from '../src/group-agent/turn-log.js';
import { turnToolNames, type GroupRole } from '../src/group-agent/tools.js';
import { initialPolicy } from '../src/queue-policy.js';
import { ToolEffects } from '../src/tool-effects.js';

export function readJournal(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    throw error;
  }
}

export function appendJournalLine(file: string, line: string): void {
  const fd = fs.openSync(file, 'a', 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, line.endsWith('\n') ? line : `${line}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function journalWithoutTornTail(text: string): string {
  const kept = text.lastIndexOf('\n');
  return kept === -1 ? '' : text.slice(0, kept + 1);
}

export function replaceJournal(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } catch (error) {
    fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  fs.closeSync(fd);
  fs.renameSync(tmp, file);
}

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** The fixed result of a call the trace cannot answer. Counted, never guessed. */
export const UNAVAILABLE_TEXT = '（重放中不可用：参数和原轮次不同）';
/** An image the trace kept only as a size (turn-log.ts withoutImageBytes) is never sent as image data. */
export const IMAGE_OMITTED_TEXT = '（重放中图片省略）';
export const TRACES_NAME = 'traces.jsonl';
export const JOURNAL_NAME = 'replay.jsonl';
/** The production trace as a variant: what the turn did, read from the trace, never called again. */
export const RECORDED = 'recorded';
export const MAX_INTERVAL_MS = 3_600_000;
export const DEFAULT_PAGE = 20;
const ROLES: readonly GroupRole[] = ['member', 'manager', 'admin'];
const THINKING = ['default', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const;
export type Thinking = (typeof THINKING)[number];

// ---------- export (read-only local SQLite) ----------

export const EXPORT_ENVS = { staging: true, production: true } as const;
export type ExportEnv = keyof typeof EXPORT_ENVS;
export interface ExportCursor { at: string; grp: string; turnId: string }

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SAFE = { at: /^[0-9TZ:.+-]{10,40}$/, grp: /^[A-Za-z0-9_-]{1,80}$/, turnId: /^[A-Za-z0-9_-]{1,80}$/ };

/** Every literal is checked against a narrow shape before it is spelled out. */
export function exportSql(input: { from: string; to: string; page: number; after?: ExportCursor }): string {
  if (!DAY.test(input.from) || !DAY.test(input.to) || input.from > input.to) throw new Error('--from / --to 必须是 YYYY-MM-DD，且 from 不晚于 to');
  if (!Number.isSafeInteger(input.page) || input.page < 1 || input.page > 500) throw new Error('每页行数必须是 1 到 500');
  const after = input.after;
  if (after && !(SAFE.at.test(after.at) && SAFE.grp.test(after.grp) && SAFE.turnId.test(after.turnId))) throw new Error('续页游标形状不对，已停止');
  // Keyset on the primary key plus time, through group_agent_traces_day (0038): no OFFSET scans.
  const where = [`day >= '${input.from}'`, `day <= '${input.to}'`, ...(after ? [`(at, grp, turn_id) > ('${after.at}', '${after.grp}', '${after.turnId}')`] : [])];
  return `SELECT grp, turn_id, at, truncated, trace FROM group_agent_traces WHERE ${where.join(' AND ')} ORDER BY at, grp, turn_id LIMIT ${input.page}`;
}

/** Only one read-only SELECT statement is allowed. */
export function readOnlySelect(sql: string): boolean {
  return /^SELECT\s/i.test(sql) && !sql.includes(';') && !/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|PRAGMA|ATTACH|VACUUM)\b/i.test(sql.replace(/'[^']*'/g, "''"));
}

export const shellQuote = (arg: string) => /^[A-Za-z0-9_./=-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;

/**
 * A directory for real traces or replay output: new (unless resuming), with an existing parent, and outside the
 * repository after resolving links, so nothing private can end up staged. Returns the problem, or undefined.
 */
export function outDirProblem(dir: string, options: { resume?: boolean; repoRoot?: string } = {}): string | undefined {
  const resolved = path.resolve(dir);
  const root = fs.realpathSync(options.repoRoot ?? REPO_ROOT);
  const exists = fs.existsSync(resolved);
  if (options.resume ? !exists : exists) return options.resume ? `续跑目录不存在：${resolved}` : `输出目录已存在：${resolved}。换一个新目录，或续跑时加 --resume`;
  const parent = path.dirname(resolved);
  if (!fs.existsSync(parent)) return `上级目录不存在：${parent}`;
  const real = path.join(fs.realpathSync(parent), path.basename(resolved));
  const inside = (p: string) => p === root || p.startsWith(root + path.sep);
  if (inside(real) || inside(resolved)) return `输出目录在仓库里：${resolved}。真实 trace 只能放在仓库外的私有目录`;
  return undefined;
}

export interface ExportPlan { env: ExportEnv; db?: string; from: string; to: string; limit?: number; page: number; out: string; print: boolean }

export type TraceSelector = (sql: string) => Promise<Record<string, unknown>[]> | Record<string, unknown>[];

/** Pages of one SELECT each from local read-only SQLite, written as one trace JSON per line. Returns how many rows were written. */
export async function exportTraces(
  plan: ExportPlan,
  io: { select?: TraceSelector; env?: NodeJS.ProcessEnv; stderr: (text: string) => void; stdout: (text: string) => void },
): Promise<number> {
  const dbPath = resolveSqlitePath({ db: plan.db, env: plan.env, processEnv: io.env });
  const firstSql = exportSql({ from: plan.from, to: plan.to, page: Math.min(plan.page, plan.limit ?? plan.page) });
  if (!readOnlySelect(firstSql)) throw new Error('只允许一条 SELECT');
  if (plan.print) {
    io.stdout(`sqlite3 -readonly ${shellQuote(dbPath)} ${shellQuote(firstSql)}\n（之后每页把上一页最后一行的 (at, grp, turn_id) 作为游标，直到不足一页或到 --limit）`);
    return 0;
  }
  const problem = outDirProblem(plan.out);
  if (problem) throw new Error(problem);
  const local = io.select ? undefined : openLocalSqlDb(dbPath, { readOnly: true });
  try {
    fs.mkdirSync(plan.out, { mode: 0o700 });
    const file = path.join(plan.out, TRACES_NAME);
    const select: TraceSelector = io.select ?? (sql => local!.raw.prepare(sql).all().map(r => ({ ...r })) as Record<string, unknown>[]);
    let after: ExportCursor | undefined;
    let written = 0, skipped = 0;
    for (;;) {
      const page = Math.min(plan.page, plan.limit === undefined ? plan.page : plan.limit - written);
      if (page <= 0) break;
      const sql = exportSql({ from: plan.from, to: plan.to, page, ...(after ? { after } : {}) });
      if (!readOnlySelect(sql)) throw new Error('只允许一条 SELECT');
      const rows = await select(sql);
      for (const row of rows) {
        let trace: unknown;
        try { trace = JSON.parse(String(row.trace)); } catch { skipped += 1; continue; }
        appendJournalLine(file, JSON.stringify(trace));
        written += 1;
      }
      const last = rows.at(-1);
      if (rows.length < page || !last) break;
      after = { at: String(last.at), grp: String(last.grp), turnId: String(last.turn_id) };
    }
    fs.writeFileSync(path.join(plan.out, 'export.json'), `${JSON.stringify({ env: plan.env, from: plan.from, to: plan.to, rows: written, unparsed: skipped, exportedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
    return written;
  } finally {
    local?.close();
  }
}

// ---------- the trace ----------

export interface RecordedCall { id: string; name: string; args: unknown; content: ToolContent[]; isError: boolean }
type Message = { role?: string; content?: unknown; toolCallId?: string; isError?: boolean; usage?: Record<string, unknown>; stopReason?: string };
type Block = { type?: string; text?: string; id?: string; name?: string; arguments?: unknown; data?: unknown; mimeType?: string };

const blocks = (message: Message): Block[] => Array.isArray(message.content) ? message.content as Block[] : [];
const messagesOf = (log: GroupTurnLog, attempts = log.attempts ?? []) => attempts.flatMap(a => Array.isArray(a.messages) ? a.messages as Message[] : []);

/** The model's tool calls in order, paired with their results by call id. Image bytes the trace dropped become a note. */
export function recordedCalls(log: GroupTurnLog, attempts = log.attempts ?? []): RecordedCall[] {
  const messages = messagesOf(log, attempts);
  const results = new Map<string, Message>();
  for (const message of messages) if (message.role === 'toolResult' && message.toolCallId) results.set(message.toolCallId, message);
  return messages.filter(m => m.role === 'assistant').flatMap(m => blocks(m).filter(b => b.type === 'toolCall' && typeof b.name === 'string')).map(call => {
    const result = results.get(String(call.id));
    const content = (result ? blocks(result) : []).map((b): ToolContent => b.type === 'image' ? { type: 'text', text: IMAGE_OMITTED_TEXT } : { type: 'text', text: String(b.text ?? '') });
    return { id: String(call.id), name: call.name!, args: call.arguments ?? {}, content, isError: result?.isError === true };
  });
}

/** Key order does not matter; everything else must be the same JSON. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(value ?? null);
}

/** Recorded results by name and args. Identical calls are answered in recorded order, then the last one again. */
export class RecordedBook {
  private readonly byKey = new Map<string, RecordedCall[]>();
  private readonly used = new Map<string, number>();
  constructor(calls: readonly RecordedCall[]) {
    for (const call of calls) {
      const key = `${call.name}\0${canonical(call.args)}`;
      this.byKey.set(key, [...(this.byKey.get(key) ?? []), call]);
    }
  }
  take(name: string, args: unknown): RecordedCall | undefined {
    const key = `${name}\0${canonical(args)}`;
    const list = this.byKey.get(key);
    if (!list?.length) return undefined;
    const n = this.used.get(key) ?? 0;
    this.used.set(key, n + 1);
    return list[Math.min(n, list.length - 1)];
  }
}

export function frozenPrompt(log: GroupTurnLog): string | undefined {
  if (typeof log.prompt === 'string' && log.prompt) return log.prompt;
  const user = messagesOf(log).find(m => m.role === 'user');
  if (!user) return undefined;
  if (typeof user.content === 'string') return user.content;
  const text = blocks(user).filter(b => b.type === 'text').map(b => b.text ?? '').join('');
  return text || undefined;
}

/** Turns the replay cannot rebuild faithfully. The same for every variant. */
export function skipReason(log: GroupTurnLog): string | undefined {
  if ((log as { truncated?: unknown }).truncated) return 'truncated';
  if (log.document) return 'document';
  if (!frozenPrompt(log)) return 'no_prompt';
  return undefined;
}

/** The trace has no role: the smallest one whose tools cover every recorded call, or the one asked for. */
export function inferRole(log: GroupTurnLog, asked?: GroupRole): GroupRole {
  if (asked) return asked;
  const names = new Set([...(log.tools ?? []), ...recordedCalls(log).map(c => c.name)].filter(n => n !== 'current_model'));
  return ROLES.find(role => [...names].every(n => turnToolNames(role).includes(n))) ?? 'admin';
}

/** Synthetic ids only: enough for the prompt's admin and manager branches (group-chat-prompt.ts). */
const ROLE_POLICY: Record<GroupRole, { admins: number[]; groups: number[]; groupAdmins?: Record<string, number[]> }> = {
  member: { admins: [], groups: [1] },
  manager: { admins: [], groups: [1], groupAdmins: { '1': [2] } },
  admin: { admins: [2], groups: [1] },
};

/**
 * #1166: the system text the trace kept, only when it is the original (its digest is the stored sha256). A trace from
 * before #1166 has none, and one the 512 KB ladder cut (turn-log.ts traceText) does not match: both give undefined.
 */
export async function tracedSystem(log: GroupTurnLog): Promise<string | undefined> {
  const system = log.system;
  if (typeof system?.text !== 'string') return undefined;
  return (await textDigest(system.text)).sha256 === system.sha256 ? system.text : undefined;
}

/** The repo's system prompt for the role. The traced one also had that day's corrections and the real admin list. */
export function repoSystemPrompt(role: GroupRole, corrections = ''): string {
  return groupSystemPrompt({ corrections, policy: ROLE_POLICY[role], entertainment: {} }, '1', '2');
}

/** A corrections file: rendered text, or `group_corrections` rows as JSON (`[{t, text}]` or wrangler --json output). */
export function correctionsFrom(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') && !trimmed.startsWith('{')) return trimmed;
  const parsed = JSON.parse(trimmed) as unknown;
  const rows = Array.isArray(parsed) && parsed.every(p => p && typeof p === 'object' && 'results' in (p as object))
    ? (parsed as { results: unknown[] }[]).flatMap(p => p.results) : Array.isArray(parsed) ? parsed : [];
  const list = rows.filter((r): r is Correction => !!r && typeof (r as Correction).t === 'string' && typeof (r as Correction).text === 'string');
  return correctionsText(list);
}

/** Any use of a binding here is a bug: the replay must never reach D1, R2, the router or a model for a tool. */
function unreachable(name: string): any {
  const fail = () => { throw new Error(`replay reached ${name}`); };
  return new Proxy(fail, { get: (_t, key) => key === 'then' ? undefined : fail, apply: fail });
}

/**
 * The production tool definitions (name, description, schema, effect) for the role, from the same factories the
 * group object uses (object.ts toolsFor), with every binding present so no tool is left out. Never executed.
 */
export function productionToolDefs(role: GroupRole): HostTool[] {
  const deps: GroupToolDeps = {
    tinyfishKey: 'replay', sql: unreachable('sql'), sessions: unreachable('sessions'), media: unreachable('media'), router: unreachable('router'),
    groupFiles: unreachable('groupFiles'), zone: 'Asia/Shanghai', reportGroup: 1, reportSite: reportSite(undefined), pseudonymSecret: 'replay-pseudonym-secret',
    forms: { generate: unreachable('generate'), site: {} },
  };
  const turn = { groupId: '1', userId: '2', turnId: 'replay', question: '', admin: role === 'admin' };
  return [
    ...createGroupTools(turn, deps),
    ...createAdminTools({ ...turn, role, direct: '', policy: ROLE_POLICY[role] }, {
      sql: unreachable('sql'), router: unreachable('router'), compactContext: unreachable('compactContext'), content: { announcer: undefined },
      groupLabel: unreachable('groupLabel'), availability: () => [],
    }),
  ];
}

export interface CallOutcome { matched: boolean }

/** The definitions with recorded results: same name and deep-equal args, else the fixed sentence. */
export function replayTools(defs: readonly HostTool[], book: RecordedBook, seen: Map<string, CallOutcome>): HostTool[] {
  return defs.map(def => ({
    ...def,
    async execute(id: string, params: Record<string, unknown>) {
      const hit = book.take(def.name, params);
      seen.set(id, { matched: !!hit });
      return hit ? { content: hit.content.length ? hit.content : [{ type: 'text' as const, text: '' }], isError: hit.isError } : { content: [{ type: 'text' as const, text: UNAVAILABLE_TEXT }] };
    },
  }));
}

// ---------- variants ----------

/** `system`: `trace` is the traced text, else the repo rebuild (systemFor); `repo` is always the rebuild; or a file. */
export interface Variant { name: string; model: 'trace' | CatalogModel; thinking: Thinking; system: 'trace' | 'repo' | { file: string; text: string } }

export function catalogModel(spec: string): CatalogModel | undefined {
  return GROUP_API_MODELS.find(m => `${m.provider}/${m.id}` === spec || m.id === spec);
}

/** `name=…,model=trace|<provider/id>|<id>,thinking=default|off|<level>,system=trace|repo|<file>`. */
export function parseVariant(spec: string, readFile: (file: string) => string = f => fs.readFileSync(f, 'utf8')): Variant {
  const fields = new Map<string, string>();
  for (const part of spec.split(',')) {
    const eq = part.indexOf('=');
    if (eq < 1) throw new Error(`--variant 写法不对：${part}`);
    const key = part.slice(0, eq).trim(), value = part.slice(eq + 1).trim();
    if (!['name', 'model', 'thinking', 'system'].includes(key) || fields.has(key)) throw new Error(`--variant 字段不对或重复：${key}`);
    fields.set(key, value);
  }
  const name = fields.get('name') ?? '';
  if (!/^[A-Za-z0-9_.-]{1,40}$/.test(name) || name === RECORDED) throw new Error(`--variant 需要 name（字母数字，不能是 ${RECORDED}）`);
  const modelSpec = fields.get('model') ?? 'trace';
  const model = modelSpec === 'trace' ? 'trace' : catalogModel(modelSpec);
  if (!model) throw new Error(`model 不在 src/group-agent/catalog.ts 里：${modelSpec}。可选：trace、${GROUP_API_MODELS.map(m => `${m.provider}/${m.id}`).join('、')}`);
  const thinking = (fields.get('thinking') ?? 'default') as Thinking;
  if (!THINKING.includes(thinking)) throw new Error(`thinking 只能是 ${THINKING.join(' / ')}`);
  const systemSpec = fields.get('system') ?? 'trace';
  const system = systemSpec === 'trace' || systemSpec === 'repo' ? systemSpec : { file: systemSpec, text: readFile(systemSpec) };
  return { name, model, thinking, system };
}

export const DEFAULT_VARIANT: Variant = { name: 'production', model: 'trace', thinking: 'default', system: 'trace' };

/**
 * The thinking variant sits under the loop's own wrapper (loop.ts runAttempt sets `reasoning` from
 * groupThinkingLevel, which is unset for official DeepSeek, so pi-ai sends thinking disabled). `default` keeps that.
 */
export function withThinking(stream: StreamFn, thinking: Thinking): StreamFn {
  if (thinking === 'default') return stream;
  return (model, context, options) => {
    const { reasoning: _dropped, ...rest } = options ?? {};
    return stream(model, context, thinking === 'off' ? rest : { ...rest, reasoning: thinking as ThinkingLevel });
  };
}

/** The production stream (object.ts defaultStream), called directly: no AI Gateway. */
export const directStream: StreamFn = (model, context, options) => {
  if (model.api === 'google-generative-ai') return geminiStream(model as Model<'google-generative-ai'>, context, options);
  if (model.api !== 'openai-completions') throw new Error('unsupported api');
  return streamSimple(model as Model<'openai-completions'>, context, options);
};

export function modelFor(variant: Variant, log: GroupTurnLog): CatalogModel {
  if (variant.model !== 'trace') return variant.model;
  const first = log.attempts?.find(a => a.called) ?? log.attempts?.[0];
  return (first && catalogModel(`${first.provider}/${first.id}`)) || GROUP_API_MODELS[0]!;
}

// ---------- one replay ----------

export interface Usage4 { input: number; output: number; cacheRead: number; cacheWrite: number }
export interface ReplayCall { name: string; args: unknown; matched: boolean | 'local' | 'not_executed' }
export interface ReplayRecord {
  turn: string; id: string; group: string; at: string; variant: string; fingerprint: string;
  status: 'ok' | 'failed' | 'refused' | 'skipped' | 'recorded'; skipped?: string; failure?: string; error?: string;
  model?: string; thinking?: Thinking; role?: GroupRole;
  system?: { source: string; sha256: string; chars: number; matchesTrace: boolean };
  images: number; calls: ReplayCall[]; unmatched: number; answer: string; usage: Usage4; ms: number;
}

const turnKey = (log: GroupTurnLog) => `${log.group}:${log.id}`;
const n = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;

export function usageOf(messages: readonly unknown[]): Usage4 {
  const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const m of messages as Message[]) {
    if (m?.role !== 'assistant' || !m.usage) continue;
    sum.input += n(m.usage.input); sum.output += n(m.usage.output); sum.cacheRead += n(m.usage.cacheRead); sum.cacheWrite += n(m.usage.cacheWrite);
  }
  return sum;
}

const lastText = (messages: readonly unknown[]) => {
  const last = [...messages as Message[]].reverse().find(m => m.role === 'assistant');
  return last ? blocks(last).filter(b => b.type === 'text').map(b => b.text ?? '').join('').trim() : '';
};

function baseRecord(log: GroupTurnLog, variant: string, fingerprint: string): ReplayRecord {
  return { turn: turnKey(log), id: log.id, group: log.group, at: log.at, variant, fingerprint, status: 'skipped', images: log.images?.count ?? 0, calls: [], unmatched: 0, answer: '', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ms: 0 };
}

/** What production did, from the last attempt (the one whose outcome the turn kept). */
export function recordedRecord(log: GroupTurnLog): ReplayRecord {
  const record = baseRecord(log, RECORDED, RECORDED);
  const skipped = skipReason(log);
  if (skipped) return { ...record, skipped };
  const last = log.attempts?.at(-1);
  const messages = last && Array.isArray(last.messages) ? last.messages : [];
  return {
    ...record, status: 'recorded', model: last ? `${last.provider}/${last.id}` : '', role: inferRole(log), ...(log.failure ? { failure: log.failure } : {}),
    calls: recordedCalls(log, last ? [last] : []).map(c => ({ name: c.name, args: c.args, matched: true })), answer: lastText(messages), usage: usageOf(messages), ms: log.ms ?? 0,
  };
}

export interface ReplayDeps {
  streamFn: StreamFn;
  secrets: GroupSecrets;
  gateway?: GatewayConfig;
  role?: GroupRole;
  corrections?: string;
  now?: () => number;
  timeoutMs?: number;
  clock?: LoopDeps['clock'];
}

/** #1166: `trace` takes the traced text when it is the original and rebuilds by role otherwise (older traces). */
export async function systemFor(variant: Variant, log: GroupTurnLog, role: GroupRole, corrections: string | undefined): Promise<{ text: string; source: string }> {
  if (typeof variant.system === 'object') return { text: variant.system.text, source: `file:${path.basename(variant.system.file)}` };
  const traced = variant.system === 'trace' ? await tracedSystem(log) : undefined;
  return traced !== undefined ? { text: traced, source: 'trace' } : { text: repoSystemPrompt(role, corrections), source: corrections ? 'repo+corrections' : 'repo' };
}

export async function fingerprintOf(variant: Variant, log: GroupTurnLog, deps: Pick<ReplayDeps, 'role' | 'corrections'>): Promise<string> {
  const model = modelFor(variant, log);
  const system = await systemFor(variant, log, inferRole(log, deps.role), deps.corrections);
  return `${model.provider}/${model.id}|${variant.thinking}|${(await textDigest(system.text)).sha256.slice(0, 16)}`;
}

/** One attempt on the frozen prompt through the loop's own runAttempt. The images are left out and counted. */
export async function replayTurn(log: GroupTurnLog, variant: Variant, deps: ReplayDeps): Promise<ReplayRecord> {
  const fingerprint = await fingerprintOf(variant, log, deps);
  const record = baseRecord(log, variant.name, fingerprint);
  const skipped = skipReason(log);
  if (skipped) return { ...record, skipped };
  const role = inferRole(log, deps.role);
  const model = modelFor(variant, log);
  const system = await systemFor(variant, log, role, deps.corrections);
  const digest = await textDigest(system.text);
  const seen = new Map<string, CallOutcome>();
  const tools = replayTools(productionToolDefs(role), new RecordedBook(recordedCalls(log)), seen);
  const now = deps.now ?? Date.now;
  const started = now();
  const signal = AbortSignal.timeout(deps.timeoutMs ?? initialPolicy.totalMs);
  const loopDeps: LoopDeps = {
    store: unreachable('store'), secrets: deps.secrets, tools, streamFn: withThinking(deps.streamFn, variant.thinking), signal,
    ...(deps.gateway ? { gateway: deps.gateway } : {}),
    ...(deps.clock ? { clock: deps.clock } : {}),
  };
  const outcome = await runAttempt(model, frozenPrompt(log)!, tools, loopDeps, turnToolNames(role), new ToolEffects(), log.group, system.text, []);
  const messages = outcome.trace.messages;
  const calls = messages.flatMap(m => (m as Message).role === 'assistant' ? blocks(m as Message).filter(b => b.type === 'toolCall') : []).map((b): ReplayCall => {
    const got = seen.get(String(b.id));
    return { name: String(b.name), args: b.arguments ?? {}, matched: got ? got.matched : b.name === 'current_model' ? 'local' : 'not_executed' };
  });
  return {
    ...record,
    status: outcome.refusal ? 'refused' : outcome.failure ? 'failed' : 'ok',
    ...(outcome.failure ? { failure: outcome.failure } : {}), ...(outcome.trace.error ? { error: outcome.trace.error.slice(0, 300) } : {}),
    model: `${model.provider}/${model.id}`, thinking: variant.thinking, role,
    system: { source: system.source, sha256: digest.sha256, chars: digest.chars, matchesTrace: digest.sha256 === log.system?.sha256 },
    calls, unmatched: calls.filter(c => c.matched === false).length, answer: outcome.text, usage: usageOf(messages), ms: Math.max(0, now() - started),
  };
}

// ---------- labels and summary ----------

export interface Label { id: string; shouldCallTool?: boolean; tools?: string[]; note?: string }

/** One JSON object per line; `id` is a record's `turn` (`<grp>:<turn_id>`) or its bare turn id. */
export function parseLabels(text: string): Label[] {
  return text.split('\n').flatMap((line, i) => {
    if (!line.trim()) return [];
    let value: Label;
    try { value = JSON.parse(line) as Label; } catch { throw new Error(`labels 第 ${i + 1} 行不是 JSON`); }
    if (typeof value?.id !== 'string' || !value.id) throw new Error(`labels 第 ${i + 1} 行缺少 id`);
    if (value.shouldCallTool !== undefined && typeof value.shouldCallTool !== 'boolean') throw new Error(`labels 第 ${i + 1} 行 shouldCallTool 必须是布尔值`);
    if (value.tools !== undefined && !(Array.isArray(value.tools) && value.tools.every(t => typeof t === 'string'))) throw new Error(`labels 第 ${i + 1} 行 tools 必须是字符串数组`);
    return [value];
  });
}

export interface LabelMetrics {
  labeled: number;
  shouldCallTool: { n: number; agree: number; agreePct: number | null; tp: number; fp: number; fn: number; tn: number };
  tools: { n: number; hit: number; hitPct: number | null };
}
export interface VariantSummary {
  variant: string; turns: number; skipped: number; failed: number; imageTurns: number;
  withTool: number; withToolPct: number | null; meanCalls: number | null; unmatchedCalls: number; turnsWithUnmatched: number;
  tokens: Usage4; labels?: LabelMetrics;
}

const pct = (a: number, b: number) => b ? Math.round((a / b) * 1000) / 10 : null;

function labelFor(record: ReplayRecord, byId: Map<string, Label>): Label | undefined {
  return byId.get(record.turn) ?? byId.get(record.id);
}

export function summarize(records: readonly ReplayRecord[], labels: readonly Label[] = []): VariantSummary[] {
  const byId = new Map(labels.map(l => [l.id, l]));
  const order = [...new Set(records.map(r => r.variant))].sort((a, b) => (a === RECORDED ? -1 : b === RECORDED ? 1 : 0));
  return order.map(variant => {
    const all = records.filter(r => r.variant === variant);
    const done = all.filter(r => r.status !== 'skipped');
    const ran = done.filter(r => r.status !== 'failed');
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (const r of done) for (const k of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) tokens[k] += r.usage[k];
    const withTool = ran.filter(r => r.calls.length > 0).length;
    const summary: VariantSummary = {
      variant, turns: done.length, skipped: all.length - done.length, failed: done.length - ran.length, imageTurns: done.filter(r => r.images > 0).length,
      withTool, withToolPct: pct(withTool, ran.length), meanCalls: ran.length ? Math.round(ran.reduce((s, r) => s + r.calls.length, 0) / ran.length * 100) / 100 : null,
      unmatchedCalls: done.reduce((s, r) => s + r.unmatched, 0), turnsWithUnmatched: done.filter(r => r.unmatched > 0).length, tokens,
    };
    if (labels.length) {
      const m: LabelMetrics = { labeled: 0, shouldCallTool: { n: 0, agree: 0, agreePct: null, tp: 0, fp: 0, fn: 0, tn: 0 }, tools: { n: 0, hit: 0, hitPct: null } };
      for (const r of ran) {
        const label = labelFor(r, byId);
        if (!label) continue;
        m.labeled += 1;
        const called = r.calls.length > 0;
        if (label.shouldCallTool !== undefined) {
          const s = m.shouldCallTool;
          s.n += 1;
          if (called === label.shouldCallTool) s.agree += 1;
          if (called && label.shouldCallTool) s.tp += 1; else if (called) s.fp += 1; else if (label.shouldCallTool) s.fn += 1; else s.tn += 1;
        }
        if (label.tools?.length) {
          m.tools.n += 1;
          const names = new Set(r.calls.map(c => c.name));
          if (label.tools.every(t => names.has(t))) m.tools.hit += 1;
        }
      }
      m.shouldCallTool.agreePct = pct(m.shouldCallTool.agree, m.shouldCallTool.n);
      m.tools.hitPct = pct(m.tools.hit, m.tools.n);
      summary.labels = m;
    }
    return summary;
  });
}

export function renderSummary(rows: readonly VariantSummary[]): string {
  const cell = (v: number | null) => v === null ? '' : String(v);
  const lines = [
    '| 变体 | 轮次 | 跳过 | 失败 | 带图 | ≥1 次工具 % | 平均调用 | 未命中调用 | 有未命中的轮次 | 输入 token | 输出 token | 缓存读 | 标注一致 % | 期望工具命中 % |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map(r => `| ${r.variant} | ${r.turns} | ${r.skipped} | ${r.failed} | ${r.imageTurns} | ${cell(r.withToolPct)} | ${cell(r.meanCalls)} | ${r.unmatchedCalls} | ${r.turnsWithUnmatched} | ${r.tokens.input} | ${r.tokens.output} | ${r.tokens.cacheRead} | ${cell(r.labels?.shouldCallTool.agreePct ?? null)} | ${cell(r.labels?.tools.hitPct ?? null)} |`),
  ];
  return `${lines.join('\n')}\n`;
}

// ---------- journal and the run ----------

export function parseTraces(text: string): GroupTurnLog[] {
  return text.split('\n').flatMap((line, i) => {
    if (!line.trim()) return [];
    let value: GroupTurnLog;
    try { value = JSON.parse(line) as GroupTurnLog; } catch { throw new Error(`traces 第 ${i + 1} 行不是 JSON`); }
    if (typeof value?.id !== 'string' || typeof value.group !== 'string') throw new Error(`traces 第 ${i + 1} 行缺少 id / group`);
    return [value];
  });
}

/** Like thinking-compare's journal: a torn last line is dropped, any other bad line stops the run untouched. */
export function parseJournal(text: string): { records: ReplayRecord[]; torn: boolean } {
  const lines = text.split('\n');
  const endsWithNewline = text.endsWith('\n');
  if (endsWithNewline) lines.pop();
  const records: ReplayRecord[] = [];
  let torn = false;
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line) as ReplayRecord); } catch {
      if (i === lines.length - 1 && !endsWithNewline) { torn = true; continue; }
      throw new Error(`${JOURNAL_NAME} 第 ${i + 1} 行无法解析，已停止，没有改动这个文件。`);
    }
  }
  return { records, torn };
}

export interface RunHooks { prior: readonly ReplayRecord[]; sleep: (ms: number) => Promise<void>; onRecord: (record: ReplayRecord) => void; intervalMs: number }

/**
 * Serial on purpose: one model call at a time, `intervalMs` between real calls (a skipped or resumed turn is no call).
 * The recorded row of each turn comes first and needs no call. A saved row whose variant no longer has the same
 * model, thinking and system is an error, not a silent rerun.
 */
export async function runReplay(traces: readonly GroupTurnLog[], variants: readonly Variant[], deps: ReplayDeps, hooks: RunHooks): Promise<ReplayRecord[]> {
  const prior = new Map(hooks.prior.map(r => [`${r.turn}\0${r.variant}`, r]));
  const out: ReplayRecord[] = [];
  let calls = 0;
  for (const log of traces) {
    const key = (variant: string) => `${turnKey(log)}\0${variant}`;
    const saved = prior.get(key(RECORDED));
    const recorded = saved ?? recordedRecord(log);
    if (!saved) hooks.onRecord(recorded);
    out.push(recorded);
    for (const variant of variants) {
      const fingerprint = await fingerprintOf(variant, log, deps);
      const old = prior.get(key(variant.name));
      if (old) {
        if (old.fingerprint !== fingerprint) throw new Error(`变体 ${variant.name} 和续跑记录里的不一样（模型、思考或系统提示变了）。换一个 --out 或换一个变体名。`);
        out.push(old);
        continue;
      }
      if (!skipReason(log)) {
        if (calls > 0 && hooks.intervalMs > 0) await hooks.sleep(hooks.intervalMs);
        calls += 1;
      }
      const record = await replayTurn(log, variant, deps).catch((error: unknown): ReplayRecord => ({ ...baseRecord(log, variant.name, fingerprint), status: 'failed', failure: 'thrown', error: String((error as Error)?.message ?? error).slice(0, 300) }));
      hooks.onRecord(record);
      out.push(record);
    }
  }
  return out;
}

// ---------- CLI ----------

export function usageText(): string {
  return [
    '用法：',
    '  pnpm exec tsx eval/trace-replay.ts export [--env staging|production] [--db <sqlite>] --from YYYY-MM-DD --to YYYY-MM-DD --out <仓库外的新目录> [--limit N] [--page N] [--print]',
    '  pnpm exec tsx eval/trace-replay.ts replay --traces <目录>/traces.jsonl --out <仓库外的新目录> [--variant name=…,model=…,thinking=…,system=…]… [--role member|manager|admin] [--corrections <文件>] [--labels <文件>] [--limit N] [--interval-ms N] [--timeout-ms N] [--resume]',
    '  pnpm exec tsx eval/trace-replay.ts report --out <目录> [--labels <文件>]',
    '',
    'export 以只读模式打开本地 SQLite 并仅执行 SELECT，--print 只打印第一页的只读命令，不执行。',
    'replay 串行调用模型，--interval-ms 是两次实际调用之间的等待。中断后用同一个 --out 加 --resume 接着跑。',
    '变体：model=trace（原轮次的模型）或 catalog.ts 里的 provider/id；thinking=default（生产的映射）| off | low | medium | high …；system=trace（默认，trace 里存的原文；旧 trace 没有时按角色重建）| repo（总是用仓库的提示词按角色重建）| 一个文件。--corrections 只用于重建。',
    '密钥只读环境变量 DEEPSEEK_API_KEY、VERCEL_AI_GATEWAY_KEY，不经 AI Gateway。',
    '输出目录必须在仓库外：真实 trace 和重放结果都不进仓库。',
  ].join('\n');
}

type Parsed = { command: string; values: Map<string, string[]>; flags: Set<string> };
const FLAGS = new Set(['print', 'resume', 'help']);

export function parseArgs(argv: readonly string[]): Parsed {
  const [command = 'help', ...rest] = argv;
  const values = new Map<string, string[]>(), flags = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const m = /^--([a-z][a-z-]*)(?:=(.*))?$/.exec(rest[i]!);
    if (!m) throw new Error(`无法识别的参数：${rest[i]}`);
    if (FLAGS.has(m[1]!)) { flags.add(m[1]!); continue; }
    const value = m[2] ?? rest[++i];
    if (value === undefined || value === '') throw new Error(`--${m[1]} 需要值`);
    values.set(m[1]!, [...(values.get(m[1]!) ?? []), value]);
  }
  return { command, values, flags };
}

const one = (p: Parsed, name: string) => p.values.get(name)?.at(-1);
function int(p: Parsed, name: string, min: number, max: number): number | undefined {
  const raw = one(p, name);
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) throw new Error(`--${name} 必须是 ${min} 到 ${max} 的整数`);
  return Number(raw);
}

export interface Io { stdout: (text: string) => void; stderr: (text: string) => void; env: NodeJS.ProcessEnv; select?: TraceSelector; streamFn?: StreamFn; sleep?: (ms: number) => Promise<void> }

function writeSummary(dir: string, records: readonly ReplayRecord[], labels: readonly Label[], io: Io) {
  const rows = summarize(records, labels);
  fs.writeFileSync(path.join(dir, 'summary.json'), `${JSON.stringify(rows, null, 2)}\n`, { mode: 0o600 });
  const table = renderSummary(rows);
  fs.writeFileSync(path.join(dir, 'summary.md'), table, { mode: 0o600 });
  io.stdout(table);
}

export async function execute(argv: readonly string[], io: Io): Promise<number> {
  let p: Parsed;
  try { p = parseArgs(argv); } catch (error) { io.stderr((error as Error).message); return 1; }
  if (p.command === 'help' || p.flags.has('help')) { io.stdout(usageText()); return 0; }
  try {
    const labels = one(p, 'labels') ? parseLabels(fs.readFileSync(one(p, 'labels')!, 'utf8')) : [];
    if (p.command === 'export') {
      const db = one(p, 'db');
      const rawEnv = one(p, 'env');
      const env = (rawEnv ?? (db ? 'staging' : undefined)) as ExportEnv | undefined;
      if (env !== 'staging' && env !== 'production') throw new Error('--env 只能是 staging 或 production');
      const out = one(p, 'out');
      if (!out && !p.flags.has('print')) throw new Error('export 需要 --out');
      const limit = int(p, 'limit', 1, 100_000);
      const rows = await exportTraces({
        env,
        ...(db ? { db } : {}),
        from: one(p, 'from') ?? '',
        to: one(p, 'to') ?? '',
        page: int(p, 'page', 1, 500) ?? DEFAULT_PAGE,
        out: out ?? '',
        print: p.flags.has('print'),
        ...(limit !== undefined ? { limit } : {}),
      }, io);
      if (!p.flags.has('print')) io.stderr(`done rows=${rows} out=${path.resolve(out!)}`);
      return 0;
    }
    const out = one(p, 'out');
    if (!out) throw new Error(`${p.command} 需要 --out`);
    const journal = path.join(out, JOURNAL_NAME);
    if (p.command === 'report') {
      const text = readJournal(journal);
      if (text === undefined) throw new Error(`找不到 ${journal}`);
      writeSummary(out, parseJournal(text).records, labels, io);
      return 0;
    }
    if (p.command !== 'replay') throw new Error(`没有这个命令：${p.command}`);
    const tracesFile = one(p, 'traces');
    if (!tracesFile) throw new Error('replay 需要 --traces');
    const resume = p.flags.has('resume');
    const problem = outDirProblem(out, { resume });
    if (problem) throw new Error(problem);
    const role = one(p, 'role') as GroupRole | undefined;
    if (role && !ROLES.includes(role)) throw new Error('--role 只能是 member、manager 或 admin');
    const variants = (p.values.get('variant') ?? []).map(spec => parseVariant(spec));
    if (!variants.length) variants.push(DEFAULT_VARIANT);
    if (new Set(variants.map(v => v.name)).size !== variants.length) throw new Error('变体名不能重复');
    const limit = int(p, 'limit', 1, 100_000);
    const traces = parseTraces(fs.readFileSync(tracesFile, 'utf8')).slice(0, limit);
    const gateway = resolveGateway(io.env).config;
    // Through the gateway only keyOnRequest models (Google AI Studio) still need their own key.
    const models = traces.flatMap(log => variants.map(v => modelFor(v, log)));
    const needed = new Set<GroupSecretName>(models.filter(m => !gateway || m.keyOnRequest).map(m => m.secret));
    const missing = [...needed].filter(name => !io.env[name]);
    if (missing.length) throw new Error(`缺少环境变量：${missing.join('、')}（只读环境变量，不打印值）`);
    let prior: ReplayRecord[] = [];
    if (resume) {
      const text = readJournal(journal) ?? '';
      const parsed = parseJournal(text);
      prior = parsed.records;
      if (parsed.torn) replaceJournal(journal, journalWithoutTornTail(text));
      io.stderr(`resume kept=${prior.length}${parsed.torn ? ' torn=1' : ''}`);
    } else {
      fs.mkdirSync(out, { mode: 0o700 });
    }
    const correctionsFile = one(p, 'corrections');
    const records = await runReplay(traces, variants, {
      streamFn: io.streamFn ?? directStream,
      secrets: { get: name => io.env[name] || undefined },
      ...(gateway ? { gateway } : {}),
      ...(role ? { role } : {}),
      ...(correctionsFile ? { corrections: correctionsFrom(fs.readFileSync(correctionsFile, 'utf8')) } : {}),
      ...(int(p, 'timeout-ms', 1_000, 600_000) !== undefined ? { timeoutMs: int(p, 'timeout-ms', 1_000, 600_000)! } : {}),
    }, {
      prior,
      intervalMs: int(p, 'interval-ms', 0, MAX_INTERVAL_MS) ?? 0,
      sleep: io.sleep ?? (ms => new Promise(resolve => { setTimeout(resolve, ms); })),
      onRecord: record => {
        appendJournalLine(journal, JSON.stringify(record));
        if (record.variant !== RECORDED) io.stderr(`[trace-replay] ${record.turn} ${record.variant} ${record.status} calls=${record.calls.length} unmatched=${record.unmatched}`);
      },
    });
    writeSummary(out, records, labels, io);
    return 0;
  } catch (error) {
    io.stderr((error as Error).message);
    return 1;
  }
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entry && entry === path.resolve(fileURLToPath(import.meta.url))) {
  const line = (stream: NodeJS.WritableStream) => (text: string) => { stream.write(text.endsWith('\n') ? text : `${text}\n`); };
  execute(process.argv.slice(2), { stdout: line(process.stdout), stderr: line(process.stderr), env: process.env })
    .then(code => { process.exitCode = code; }, (error: unknown) => { process.stderr.write(`trace-replay: ${String((error as Error)?.message ?? error)}\n`); process.exitCode = 1; });
}
