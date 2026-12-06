/**
 * Export the answers users rated 没用 as replay bad cases (#1206): a read-only SELECT of `answer_feedback` joined to
 * `group_agent_traces`, written as the same trace JSONL that `eval/trace-replay.ts replay --traces` reads (#1153), plus a
 * manifest of channel, feedback time and trace id for sampling. Output goes to a new directory outside the repository.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLocalSqlDb, resolveSqlitePath } from '../src/db/local-db.js';
import {
  DEFAULT_PAGE, EXPORT_ENVS, TRACES_NAME, appendJournalLine, outDirProblem, parseArgs, readOnlySelect, shellQuote,
  type ExportEnv, type TraceSelector,
} from './trace-replay.js';

export const MANIFEST_NAME = 'bad-cases.jsonl';
export const SUMMARY_NAME = 'export.json';
/** The vote value `answer_feedback` (0058) stores for 没用. The one place that spells it. */
export const BAD_RATING = 'down';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_AT = /^[0-9TZ:.+-]{10,40}$/;

function parseUtcDay(day: string): Date {
  if (!DAY.test(day)) throw new Error('--from / --to 必须是 YYYY-MM-DD，且 from 不晚于 to');
  const [y, m, d] = day.split('-').map(Number);
  const date = new Date(Date.UTC(y!, m! - 1, d!));
  if (date.toISOString().slice(0, 10) !== day) throw new Error('--from / --to 必须是有效的 YYYY-MM-DD 日期');
  return date;
}

function nextUtcDay(day: string): string {
  const date = parseUtcDay(day);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

/** Strip the `<salted-group>:` prefix on group feedback ids so manifests never carry group labels. */
function publicTraceId(source: string, traceId: unknown, traceTurnId: unknown): string | null {
  if (traceTurnId != null && String(traceTurnId)) return String(traceTurnId);
  if (traceId == null) return null;
  const raw = String(traceId);
  if (source === 'group') {
    const colon = raw.indexOf(':');
    if (colon >= 0) return raw.slice(colon + 1) || null;
  }
  return raw;
}

export interface FeedbackCursor { at: string; fid: number }

/**
 * One page of 没用 feedback with its trace when there is one. The cursor holds a time and a row id only, so printed
 * queries never carry a group or turn id; every literal is checked against a narrow shape first.
 */
export function feedbackSql(input: { from: string; to: string; page: number; after?: FeedbackCursor }): string {
  parseUtcDay(input.from);
  const until = nextUtcDay(input.to);
  if (input.from > input.to) throw new Error('--from / --to 必须是 YYYY-MM-DD，且 from 不晚于 to');
  if (!Number.isSafeInteger(input.page) || input.page < 1 || input.page > 500) throw new Error('每页行数必须是 1 到 500');
  const after = input.after;
  if (after && !(SAFE_AT.test(after.at) && Number.isSafeInteger(after.fid) && after.fid >= 0)) throw new Error('续页游标形状不对，已停止');
  // Bound created_at with [from, nextDay(to)) so SQLite scans the `answer_feedback_day(vote, created_at)` index.
  const where = [
    `f.vote = '${BAD_RATING}'`,
    `f.created_at >= '${input.from}'`,
    `f.created_at < '${until}'`,
    ...(after ? [`(f.created_at, f.rowid) > ('${after.at}', ${after.fid})`] : []),
  ];
  return 'SELECT f.rowid AS fid, f.source, f.created_at, f.trace_id, t.grp AS trace_grp, t.turn_id AS trace_turn_id, t.truncated, t.trace FROM answer_feedback f '
    + "LEFT JOIN group_agent_traces t ON f.source = 'group' AND f.trace_id IS NOT NULL AND instr(f.trace_id, ':') > 0 "
    + "AND t.grp = substr(f.trace_id, 1, instr(f.trace_id, ':') - 1) AND t.turn_id = substr(f.trace_id, instr(f.trace_id, ':') + 1) "
    + `WHERE ${where.join(' AND ')} ORDER BY f.created_at, f.rowid LIMIT ${input.page}`;
}

export interface FeedbackPlan { env: ExportEnv; db?: string; from: string; to: string; limit?: number; page: number; out: string; print: boolean }
export interface FeedbackSummary { env: ExportEnv; from: string; to: string; feedback: number; withTrace: number; withoutTrace: number; truncated: number; traces: number; byChannel: Record<string, number>; exportedAt: string }

/** Manifest line: no group, no QQ number. `case` is a running number of this export, `traceId` the turn id. */
interface ManifestLine { case: string; channel: string; feedbackAt: string; traceId: string | null; hasTrace: boolean; truncated: boolean }

/**
 * Pages of one SELECT each from read-only local SQLite. Writes `traces.jsonl` (each trace once, replay-ready),
 * `bad-cases.jsonl` (one line per feedback) and `export.json` (counts only). Feedback without a stored trace (web turns,
 * expired traces) is counted and listed in the manifest, but has nothing to replay.
 */
export async function exportFeedback(
  plan: FeedbackPlan,
  io: { select?: TraceSelector; env?: NodeJS.ProcessEnv; stderr: (text: string) => void; stdout: (text: string) => void; now?: () => Date },
): Promise<FeedbackSummary | undefined> {
  const dbPath = resolveSqlitePath({ db: plan.db, env: plan.env, processEnv: io.env });
  const firstSql = feedbackSql({ from: plan.from, to: plan.to, page: Math.min(plan.page, plan.limit ?? plan.page) });
  if (!readOnlySelect(firstSql)) throw new Error('只允许一条 SELECT');
  if (plan.print) {
    io.stdout(`sqlite3 -readonly ${shellQuote(dbPath)} ${shellQuote(firstSql)}\n（之后每页把上一页最后一行的 (created_at, rowid) 作为游标，直到不足一页或到 --limit）`);
    return undefined;
  }
  const problem = outDirProblem(plan.out);
  if (problem) throw new Error(problem);
  const local = io.select ? undefined : openLocalSqlDb(dbPath, { readOnly: true });
  try {
    fs.mkdirSync(plan.out, { mode: 0o700 });
    const traces = path.join(plan.out, TRACES_NAME), manifest = path.join(plan.out, MANIFEST_NAME);
    const select: TraceSelector = io.select ?? (sql => local!.raw.prepare(sql).all().map(r => ({ ...r })) as Record<string, unknown>[]);
    const seen = new Set<string>();
    const summary: FeedbackSummary = { env: plan.env, from: plan.from, to: plan.to, feedback: 0, withTrace: 0, withoutTrace: 0, truncated: 0, traces: 0, byChannel: {}, exportedAt: (io.now?.() ?? new Date()).toISOString() };
    let after: FeedbackCursor | undefined;
    for (;;) {
      const page = Math.min(plan.page, plan.limit === undefined ? plan.page : plan.limit - summary.feedback);
      if (page <= 0) break;
      const sql = feedbackSql({ from: plan.from, to: plan.to, page, ...(after ? { after } : {}) });
      if (!readOnlySelect(sql)) throw new Error('只允许一条 SELECT');
      io.stderr(`sqlite3 -readonly ${shellQuote(dbPath)} ${shellQuote(sql)}`);
      const rows = (await select(sql)).slice(0, page);
      for (const row of rows) {
        summary.feedback += 1;
        const channel = String(row.source ?? 'unknown').replace(/[^a-z_-]/g, '').slice(0, 16) || 'unknown';
        summary.byChannel[channel] = (summary.byChannel[channel] ?? 0) + 1;
        let trace: unknown;
        try { trace = typeof row.trace === 'string' ? JSON.parse(row.trace) : undefined; } catch { trace = undefined; }
        const hasTrace = trace !== undefined;
        const truncated = hasTrace && row.truncated === 1;
        const traceId = publicTraceId(channel, row.trace_id, row.trace_turn_id);
        if (hasTrace) {
          summary.withTrace += 1;
          if (truncated) summary.truncated += 1;
          const key = `${String(row.trace_grp)}:${String(traceId)}`;
          if (!seen.has(key)) { seen.add(key); summary.traces += 1; appendJournalLine(traces, JSON.stringify(trace)); }
        } else summary.withoutTrace += 1;
        const line: ManifestLine = { case: `bad-${summary.feedback}`, channel, feedbackAt: String(row.created_at), traceId, hasTrace, truncated };
        appendJournalLine(manifest, JSON.stringify(line));
      }
      const last = rows.at(-1);
      if (rows.length < page || !last) break;
      after = { at: String(last.created_at), fid: Number(last.fid) };
    }
    fs.writeFileSync(path.join(plan.out, SUMMARY_NAME), `${JSON.stringify(summary)}\n`, { mode: 0o600 });
    return summary;
  } finally {
    local?.close();
  }
}

export function usageText(): string {
  return [
    '用法：',
    '  pnpm exec tsx eval/feedback-export.ts export --env staging|production [--db <sqlite>] --from YYYY-MM-DD --to YYYY-MM-DD --out <仓库外的新目录> [--limit N] [--page N] [--print]',
    '',
    '只执行只读 SELECT（读取本地 SQLite，默认 /srv/qqbot/<env>/db/qqbot.sqlite），--print 只打印第一页的命令，不执行。',
    '输出：traces.jsonl（可直接给 trace-replay.ts replay --traces）、bad-cases.jsonl（渠道、反馈时间、trace id）、export.json（只有数量）。',
    '输出目录必须在仓库外且尚不存在：真实 trace 不进仓库。',
  ].join('\n');
}

export interface Io { stdout: (text: string) => void; stderr: (text: string) => void; select?: TraceSelector; env?: NodeJS.ProcessEnv }

export async function execute(argv: readonly string[], io: Io): Promise<number> {
  try {
    const p = parseArgs(argv);
    if (p.command === 'help' || p.flags.has('help')) { io.stdout(usageText()); return 0; }
    if (p.command !== 'export') throw new Error(`没有这个命令：${p.command}`);
    const one = (name: string) => p.values.get(name)?.at(-1);
    const int = (name: string, min: number, max: number) => {
      const raw = one(name);
      if (raw === undefined) return undefined;
      if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) throw new Error(`--${name} 必须是 ${min} 到 ${max} 的整数`);
      return Number(raw);
    };
    const env = one('env') as ExportEnv | undefined;
    if (!env || !Object.hasOwn(EXPORT_ENVS, env)) throw new Error('--env 只能是 staging 或 production');
    const out = one('out');
    if (!out && !p.flags.has('print')) throw new Error('export 需要 --out');
    const limit = int('limit', 1, 100_000);
    const db = one('db');
    const summary = await exportFeedback({ env, ...(db ? { db } : {}), from: one('from') ?? '', to: one('to') ?? '', page: int('page', 1, 500) ?? DEFAULT_PAGE, out: out ?? '', print: p.flags.has('print'), ...(limit !== undefined ? { limit } : {}) }, io);
    if (summary) io.stderr(`done feedback=${summary.feedback} withTrace=${summary.withTrace} withoutTrace=${summary.withoutTrace} traces=${summary.traces} out=${path.resolve(out!)}`);
    return 0;
  } catch (error) {
    io.stderr((error as Error).message);
    return 1;
  }
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entry && entry === path.resolve(fileURLToPath(import.meta.url))) {
  const line = (stream: NodeJS.WritableStream) => (text: string) => { stream.write(text.endsWith('\n') ? text : `${text}\n`); };
  execute(process.argv.slice(2), { stdout: line(process.stdout), stderr: line(process.stderr) })
    .then(code => { process.exitCode = code; }, (error: unknown) => { process.stderr.write(`feedback-export: ${String((error as Error)?.message ?? error)}\n`); process.exitCode = 1; });
}
