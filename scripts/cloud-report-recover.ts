/**
 * #944: 云上群报告的恢复（本地 SQLite）。
 * 一个窗口在生成报告之前就失败了（`cloud_report_runs.status = failed`，没有报告 id、没有发布），并且发送账本里没有它的行，
 * 就可以把它重新打开，并清理 `kv_state` 中 `report_workflow` 的旧运行状态，然后通过 VPS 内部接口重新触发。
 * 下一次生成会把旧的覆盖断点另存一份、从头做覆盖摘要。
 *
 * 默认只读：打印这个窗口的状态码和工作流状态，不改任何东西。加 `--verified-no-delivery --apply` 才改：
 * 在单个 SQLite 事务内执行带全部条件的 UPDATE（条件不满足就改 0 行，脚本停下），并清理 `report_workflow` 实例状态，
 * 最后打印 VPS 本机 `/internal/reports/trigger` 触发命令。
 * 输出只有窗口、状态、原因码和计数，没有群号、正文或报告 id。生产也能用，但只由维护者执行。
 *
 *   pnpm exec tsx scripts/cloud-report-recover.ts --env staging --kind weekly --from 2026-10-12 --to 2026-10-18
 *   pnpm exec tsx scripts/cloud-report-recover.ts --env staging --kind weekly --from 2026-10-12 --to 2026-10-18 --verified-no-delivery --apply
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertProductionDbPath,
  assertStagingDbPath,
  openLocalSqlDb,
  resolveSqlitePath,
  type SqliteEnv,
} from '../src/db/local-db.js';
import { recoverRunSql } from '../src/dashboard/cloud-reports.js';
import { instanceId } from '../reports/lib/machine.js';

export const TARGETS: Record<SqliteEnv, { appPort: number; envFile: string }> = {
  staging: { appPort: 4200, envFile: '/etc/qqbot/staging.env' },
  production: { appPort: 4100, envFile: '/etc/qqbot/prod.env' },
};

export interface RecoverArgs {
  env: SqliteEnv;
  db?: string;
  kind: 'daily' | 'weekly';
  from: string;
  to: string;
  apply: boolean;
  verified: boolean;
}

export function parseArgs(argv: string[]): RecoverArgs {
  const value = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const env = value('--env'), kind = value('--kind'), from = value('--from'), to = value('--to'), db = value('--db');
  if (env !== 'staging' && env !== 'production') throw new Error('--env 只能是 staging 或 production');
  if (kind !== 'daily' && kind !== 'weekly' || !from || !to) throw new Error('要 --kind daily|weekly --from YYYY-MM-DD --to YYYY-MM-DD');
  instanceId(kind, from, to);
  return {
    env,
    ...(db ? { db } : {}),
    kind,
    from,
    to,
    apply: argv.includes('--apply'),
    verified: argv.includes('--verified-no-delivery'),
  };
}

/** The read-only query: the run's status codes and the send ledger's flag for the window. Literal key (validated). */
export function stateSql(windowKey: string): string {
  recoverRunSql(windowKey, new Date(0).toISOString());
  return `SELECT status, reason, report_id IS NOT NULL AS has_report, published, updated_at, CASE WHEN delivery_state IS NOT NULL THEN 1 ELSE 0 END AS deliveries FROM cloud_report_runs WHERE window_key = '${windowKey}'`;
}

export function triggerCommand(args: Pick<RecoverArgs, 'env' | 'kind' | 'from' | 'to'>): string {
  const port = TARGETS[args.env].appPort;
  const payload = JSON.stringify({ kind: args.kind, from: args.from, to: args.to });
  return `curl -sS -X POST http://127.0.0.1:${port}/internal/reports/trigger -H "Authorization: Bearer $CONNECTOR_KEY" -H "Content-Type: application/json" -d '${payload}'`;
}

export interface RecoverResult {
  window: string;
  run: Record<string, unknown> | null;
  workflowStatus: string | null;
  reopened: boolean;
  workflowCleared: number;
  trigger?: string;
}

export function recoverWindow(dbPath: string, args: RecoverArgs, now = new Date()): RecoverResult {
  if (args.env === 'production') assertProductionDbPath(dbPath);
  else assertStagingDbPath(dbPath);
  const key = instanceId(args.kind, args.from, args.to);
  const local = openLocalSqlDb(dbPath, { readOnly: !args.apply });
  try {
    const runRow = local.raw.prepare(stateSql(key)).get() as Record<string, unknown> | undefined;
    const run = runRow ? { ...runRow } : null;
    const wfRow = local.raw.prepare("SELECT value FROM kv_state WHERE namespace = 'report_workflow' AND key = ?").get(`run:${key}`) as { value?: string } | undefined;
    let workflowStatus: string | null = null;
    if (wfRow?.value) {
      try { workflowStatus = String((JSON.parse(wfRow.value) as { status?: unknown }).status ?? 'unknown'); } catch { workflowStatus = 'corrupt'; }
    }
    if (!args.apply) {
      return { window: key, run, workflowStatus, reopened: false, workflowCleared: 0 };
    }
    if (!args.verified) {
      throw new Error('--apply 要同时给 --verified-no-delivery：先在群历史里确认这个窗口什么都没发出去');
    }
    local.raw.exec('BEGIN IMMEDIATE');
    try {
      const res = local.raw.prepare(recoverRunSql(key, now.toISOString())).run();
      if (Number(res.changes) !== 1) {
        local.raw.exec('ROLLBACK');
        throw new Error('没有改动：窗口不是 failed、已经有报告或已发布，或发送账本里有它的行。请直接检查 SQLite 中的 cloud_report_runs 表人工核对');
      }
      const cleared = local.raw.prepare(
        "DELETE FROM kv_state WHERE namespace = 'report_workflow' AND (key = ? OR key LIKE ? OR key LIKE ?)",
      ).run(`run:${key}`, `step:${key}:%`, `wake:${key}:%`);
      local.raw.exec('COMMIT');
      return {
        window: key,
        run,
        workflowStatus,
        reopened: true,
        workflowCleared: Number(cleared.changes),
        trigger: triggerCommand(args),
      };
    } catch (error) {
      try { local.raw.exec('ROLLBACK'); } catch {}
      throw error;
    }
  } finally {
    local.close();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dbPath = resolveSqlitePath({ db: args.db, env: args.env });
  const result = recoverWindow(dbPath, args);
  console.log(JSON.stringify({ env: args.env, window: result.window, run: result.run, workflowStatus: result.workflowStatus }));
  if (!args.apply) {
    console.log('只读：没有改动。核对群历史后加 --verified-no-delivery --apply 执行。');
    return;
  }
  console.log(JSON.stringify({ window: result.window, reopened: result.reopened, workflowCleared: result.workflowCleared }));
  console.log(`在 VPS 上加载 ${TARGETS[args.env].envFile} 后重新触发报告工作流：\n  ${result.trigger}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); });
}
