/**
 * staging 测试账号（#285）：直接在 staging 账号库（本地 SQLite）里创建邮箱用户，以及“已绑定且在群内”的群友，
 * 不走绑定码流程。只在 staging 模式（config 的 "environment": "staging"）下运行，生产配置一律拒绝。
 * 重复运行结果相同：已有的账号和绑定原样保留。
 *
 *   pnpm exec tsx scripts/staging-seed-accounts.ts [--db <sqlite>] --email a@example.org --member b@example.org=123456789
 *
 * - --email <邮箱>：只建邮箱用户（#214 的“邮箱用户”）；
 * - --member <邮箱>=<QQ 号>：建用户、绑定这个 QQ，并记为在群内（“群友”）。
 *   QQ 号要真的在 staging 的测试群里：登录时超过 1 小时会重新查群成员身份，不在群里会降级为邮箱用户。
 * 冲突（邮箱已绑定别的 QQ、QQ 已绑定别的邮箱）时整体拒绝，什么都不写。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { accountDb, type AccountDb } from '../src/accounts/account-db.js';
import type { SqlStatement } from '../src/db/sql.js';
import { assertStagingDbPath, loadRepoConfig, openLocalSqlDb, resolveSqlitePath } from '../src/db/local-db.js';
import { normalizeEmail } from '../src/accounts/login.js';

const ACCOUNTS_BATCH_LIMIT = 20;
const isStaging = (cfg: any): boolean => cfg?.environment === 'staging';

export interface SeedPlan { emails: string[]; members: { email: string; qqId: number }[]; db?: string }
export interface SeedResult { created: string[]; bound: string[]; unchanged: string[] }

export function parseSeedArgs(args: string[]): SeedPlan {
  const plan: SeedPlan = { emails: [], members: [] };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i], value = args[++i];
    if (flag === '--email') {
      const email = normalizeEmail(value);
      if (!email) throw new Error(`邮箱格式不对：${value}`);
      plan.emails.push(email);
    } else if (flag === '--member') {
      const [raw, qq] = String(value ?? '').split('=');
      const email = normalizeEmail(raw), qqId = Number(qq);
      if (!email || !Number.isSafeInteger(qqId) || qqId <= 0) throw new Error(`--member 要写成 邮箱=QQ号：${value}`);
      plan.members.push({ email, qqId });
    } else if (flag === '--db') {
      if (!value || value.startsWith('--')) throw new Error('--db 需要路径参数');
      plan.db = path.resolve(value);
    } else throw new Error(`不认识的参数：${flag}`);
  }
  if (!plan.emails.length && !plan.members.length) throw new Error('至少给一个 --email 或 --member');
  return plan;
}

/**
 * Reads first, then writes everything in one batch: all of it or nothing.
 * The batch size stays bounded so a single run cannot accidentally seed too many accounts at once.
 */
export async function seedAccounts(store: AccountDb, plan: SeedPlan, cfg: any = loadRepoConfig(), now = new Date()): Promise<SeedResult> {
  if (!isStaging(cfg)) throw new Error('只能在 staging 模式下运行（config 里 "environment": "staging"），生产配置拒绝执行');
  const sql = store.sql, at = now.toISOString(), result: SeedResult = { created: [], bound: [], unchanged: [] };
  const writes: SqlStatement[] = [];
  const ids = new Map<string, string>();
  for (const email of new Set([...plan.emails, ...plan.members.map(m => m.email)])) {
    const row = await sql.prepare('SELECT id FROM users WHERE email=?').bind(email).first<{ id: string }>();
    if (row) { ids.set(email, row.id); continue; }
    const id = crypto.randomUUID();
    ids.set(email, id);
    writes.push(sql.prepare("INSERT INTO users (id, email, created_at, status) VALUES (?,?,?,'active')").bind(id, email, at), store.eventStatement(id, 'created', at));
    result.created.push(email);
  }
  // Bindings this plan adds, so two lines of the same plan cannot contradict each other either.
  const plannedQq = new Map<number, string>(), plannedUser = new Map<string, number>();
  for (const { email, qqId } of plan.members) {
    const id = ids.get(email)!;
    const mine = (await sql.prepare("SELECT qq_id FROM qq_bindings WHERE user_id=? AND status='bound'").bind(id).first<{ qq_id: number }>())?.qq_id ?? plannedUser.get(id);
    const owner = (await sql.prepare("SELECT user_id FROM qq_bindings WHERE qq_id=? AND status='bound'").bind(qqId).first<{ user_id: string }>())?.user_id ?? plannedQq.get(qqId);
    if (mine !== undefined && mine !== qqId) throw new Error(`${email} 已经绑定了另一个 QQ，先在网页上解绑`);
    if (owner !== undefined && owner !== id) throw new Error(`QQ ${qqId} 已经绑定了另一个账号`);
    if (mine === undefined) {
      writes.push(sql.prepare("INSERT INTO qq_bindings(user_id,qq_id,status,bound_at) VALUES (?,?,'bound',?)").bind(id, qqId, at), store.eventStatement(id, 'bound', at));
      plannedQq.set(qqId, id); plannedUser.set(id, qqId);
      result.bound.push(email);
    } else if (!result.bound.includes(email)) result.unchanged.push(email);
    writes.push(sql.prepare('INSERT INTO group_membership VALUES (?,1,?) ON CONFLICT(qq_id) DO UPDATE SET in_group=1, checked_at=excluded.checked_at').bind(qqId, at));
  }
  if (writes.length > ACCOUNTS_BATCH_LIMIT) throw new Error(`一次给的账号太多（${writes.length} 条写入，上限 ${ACCOUNTS_BATCH_LIMIT}），分几次运行`);
  if (writes.length) await sql.batch(writes);
  return result;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  (async () => {
    const plan = parseSeedArgs(process.argv.slice(2));
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const cfg = loadRepoConfig(root);
    const dbPath = resolveSqlitePath({ db: plan.db, env: 'staging' });
    assertStagingDbPath(dbPath);
    const local = openLocalSqlDb(dbPath);
    try {
      const store = accountDb(local.sql);
      const r = await seedAccounts(store, plan, cfg);
      console.log(`新建账号 ${r.created.length} 个，新绑定群友 ${r.bound.length} 个，已存在未改动 ${r.unchanged.length} 个。`);
    } finally {
      local.close();
    }
  })().catch((e: any) => {
    console.error(`未写入：${e?.message ?? e}`);
    process.exitCode = 1;
  });
}
