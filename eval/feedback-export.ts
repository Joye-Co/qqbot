/**
 * Export the answers users rated 没用 as replay bad cases (#1206): a read-only SELECT of `answer_feedback` joined to
 * `group_agent_traces`, written as the same trace JSONL that `eval/trace-replay.ts replay --traces` reads (#1153), plus a
 * manifest of channel, feedback time and trace id for sampling. Output goes to a new directory outside the repository.
 * Not part of CI. Tests use canned wrangler output.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PAGE, EXPORT_ENVS, TRACES_NAME, appendJournalLine, commandLine, outDirProblem, parseArgs, runWrangler, wranglerArgs, wranglerRows,
  type ExportEnv, type RunWrangler,
} from './trace-replay.js';

export const MANIFEST_NAME = 'bad-cases.jsonl';
export const SUMMARY_NAME = 'export.json';
/** The rating value the feedback table (#1204/#1205) stores for 没用. The one place that spells it. */
export const BAD_RATING = 'down';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_AT = /^[0-9TZ:.+-]{10,40}$/;

export interface FeedbackCursor { at: string; fid: number }

/**
 * One page of 没用 feedback with its trace when there is one. The cursor holds a time and a row id only, so the
 * command lines printed while paging never carry a group or turn id. wrangler takes no bound values: every literal is
 * checked against a narrow shape first.
 */
export function feedbackSql(input: { from: string; to: string; page: number; after?: FeedbackCursor }): string {
  if (!DAY.test(input.from) || !DAY.test(input.to) || input.from > input.to) throw new Error('--from / --to 必须是 YYYY-MM-DD，且 from 不晚于 to');
  if (!Number.isSafeInteger(input.page) || input.page < 1 || input.page > 500) throw new Error('每页行数必须是 1 到 500');
  const after = input.after;
  if (after && !(SAFE_AT.test(after.at) && Number.isSafeInteger(after.fid) && after.fid >= 0)) throw new Error('续页游标形状不对，已停止');
  const where = [`f.vote = '${BAD_RATING}'`, `substr(f.created_at, 1, 10) >= '${input.from}'`, `substr(f.created_at, 1, 10) <= '${input.to}'`, ...(after ? [`(f.created_at, f.rowid) > ('${after.at}', ${after.fid})`] : [])];
  // Group feedback stores a compound trace id; web trace ids must never match a group trace.
  return "SELECT f.rowid AS fid, f.source AS channel, f.created_at, t.grp AS trace_grp, "
    + "CASE WHEN f.source = 'group' THEN substr(f.trace_id, instr(f.trace_id, ':') + 1) ELSE f.trace_id END AS trace_id, "
    + "t.truncated, t.trace FROM answer_feedback f "
    + `LEFT JOIN group_agent_traces t ON f.source = 'group' AND f.trace_id = t.grp || ':' || t.turn_id WHERE ${where.join(' AND ')} ORDER BY f.created_at, f.rowid LIMIT ${input.page}`;
}

export interface FeedbackPlan { env: ExportEnv; from: string; to: string; limit?: number; page: number; out: string; print: boolean }
export interface FeedbackSummary { env: ExportEnv; from: string; to: string; feedback: number; withTrace: number; withoutTrace: number; truncated: number; traces: number; byChannel: Record<string, number>; exportedAt: string }

/** Manifest line: no group, no QQ number. `case` is a running number of this export, `traceId` the turn id. */
interface ManifestLine { case: string; channel: string; feedbackAt: string; traceId: string | null; hasTrace: boolean; truncated: boolean }

/**
 * Pages of one SELECT each. Writes `traces.jsonl` (each trace once, replay-ready), `bad-cases.jsonl` (one line per
 * feedback) and `export.json` (counts only). Feedback without a stored trace (web turns, traces older than 30 days) is
 * counted and listed in the manifest, but has nothing to replay.
 */
export async function exportFeedback(plan: FeedbackPlan, io: { run?: RunWrangler; stderr: (text: string) => void; stdout: (text: string) => void; now?: () => Date }): Promise<FeedbackSummary | undefined> {
  const first = wranglerArgs(plan.env, feedbackSql({ from: plan.from, to: plan.to, page: Math.min(plan.page, plan.limit ?? plan.page) }));
  if (plan.print) {
    io.stdout(`${commandLine(first)}\n（之后每页把上一页最后一行的 (created_at, rowid) 作为游标，直到不足一页或到 --limit）`);
    return undefined;
  }
  const problem = outDirProblem(plan.out);
  if (problem) throw new Error(problem);
  const run = io.run ?? runWrangler;
  fs.mkdirSync(plan.out, { mode: 0o700 });
  const traces = path.join(plan.out, TRACES_NAME), manifest = path.join(plan.out, MANIFEST_NAME);
  const seen = new Set<string>();
  const summary: FeedbackSummary = { env: plan.env, from: plan.from, to: plan.to, feedback: 0, withTrace: 0, withoutTrace: 0, truncated: 0, traces: 0, byChannel: {}, exportedAt: (io.now?.() ?? new Date()).toISOString() };
  let after: FeedbackCursor | undefined;
  for (;;) {
    const page = Math.min(plan.page, plan.limit === undefined ? plan.page : plan.limit - summary.feedback);
    if (page <= 0) break;
    const args = wranglerArgs(plan.env, feedbackSql({ from: plan.from, to: plan.to, page, ...(after ? { after } : {}) }));
    io.stderr(commandLine(args));
    const rows = wranglerRows(await run(args)).slice(0, page);
    for (const row of rows) {
      summary.feedback += 1;
      const channel = String(row.channel ?? 'unknown').replace(/[^a-z_-]/g, '').slice(0, 16) || 'unknown';
      summary.byChannel[channel] = (summary.byChannel[channel] ?? 0) + 1;
      let trace: unknown;
      try { trace = typeof row.trace === 'string' ? JSON.parse(row.trace) : undefined; } catch { trace = undefined; }
      const hasTrace = trace !== undefined;
      const truncated = hasTrace && row.truncated === 1;
      if (hasTrace) {
        summary.withTrace += 1;
        if (truncated) summary.truncated += 1;
        const key = `${String(row.trace_grp)}:${String(row.trace_id)}`;
        if (!seen.has(key)) { seen.add(key); summary.traces += 1; appendJournalLine(traces, JSON.stringify(trace)); }
      } else summary.withoutTrace += 1;
      const line: ManifestLine = { case: `bad-${summary.feedback}`, channel, feedbackAt: String(row.created_at), traceId: row.trace_id == null ? null : String(row.trace_id), hasTrace, truncated };
      appendJournalLine(manifest, JSON.stringify(line));
    }
    const last = rows.at(-1);
    if (rows.length < page || !last) break;
    after = { at: String(last.created_at), fid: Number(last.fid) };
  }
  fs.writeFileSync(path.join(plan.out, SUMMARY_NAME), `${JSON.stringify(summary)}\n`, { mode: 0o600 });
  return summary;
}

export function usageText(): string {
  return [
    '用法：',
    '  pnpm exec tsx eval/feedback-export.ts export --env staging|production --from YYYY-MM-DD --to YYYY-MM-DD --out <仓库外的新目录> [--limit N] [--page N] [--print]',
    '',
    '只执行 SELECT（wrangler d1 execute --remote --json），--print 只打印第一页的命令，不执行。',
    '输出：traces.jsonl（可直接给 trace-replay.ts replay --traces）、bad-cases.jsonl（渠道、反馈时间、trace id）、export.json（只有数量）。',
    '输出目录必须在仓库外且尚不存在：真实 trace 不进仓库。',
  ].join('\n');
}

export interface Io { stdout: (text: string) => void; stderr: (text: string) => void; run?: RunWrangler }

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
    const summary = await exportFeedback({ env, from: one('from') ?? '', to: one('to') ?? '', page: int('page', 1, 500) ?? DEFAULT_PAGE, out: out ?? '', print: p.flags.has('print'), ...(limit !== undefined ? { limit } : {}) }, io);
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
