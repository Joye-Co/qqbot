/**
 * 推进生产（#281，#1741）：把 `production` 分支快进到 staging 正在运行、并且已验收的提交。
 * 生产 Worker 只从 `production` 部署。
 *
 *   pnpm exec tsx scripts/promote-production.ts            只检查并打印计划，不推送
 *   pnpm exec tsx scripts/promote-production.ts --yes      检查通过后推送
 *   可选：--commit <sha>       指定目标（默认取 staging /api/version 返回的提交）
 *         --staging-url <url>  指定 staging 地址（默认 QQBOT_STAGING_VERSION_URL 或 https://staging.site.example/api/version）
 *         --skip-staging-check 跳过查询 staging /api/version（紧急恢复用）
 *         --create             `production` 分支还不存在时创建它（只在第一次用）
 *
 * 拒绝的情况：
 * - staging `/api/version` 不可达、HTTP 非 2xx、被重定向、返回的 `commit` 不是 40 位 SHA；
 * - staging D1 迁移落后（`migrations.missing > 0`）；
 * - staging 运行的提交不是目标提交（未传 `--skip-staging-check` 时）；
 * - 目标提交不在 `origin/main` 上；
 * - 不是快进（`production` 上有 `main` 没有的提交），或者已经是这个提交。
 * 推送从不加 `--force`；回滚不回退 `production`，而是把生产部署到之前的提交（见文档）。
 */
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const DEFAULT_STAGING_VERSION_URL = 'https://staging.site.example/api/version';
const SHA40 = /^[0-9a-f]{40}$/i;

export interface StagingStatus {
  commit: string;
  deployedAt?: string;
  versionId?: string;
  versionTag?: string;
  migrations?: { expected?: number; missing: number };
}

export type Git = (...args: string[]) => string;

export function gitIn(cwd: string): Git {
  return (...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 }).trim();
}

export function resolveStagingVersionUrl(raw: string = DEFAULT_STAGING_VERSION_URL): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`staging 地址无效：${raw}`);
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
    throw new Error(`staging 地址必须是无凭据的 http/https 地址：${raw}`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`staging 地址不能带查询参数或 hash：${raw}`);
  }
  if (parsed.pathname === '/' || parsed.pathname === '') {
    parsed.pathname = '/api/version';
  } else if (parsed.pathname !== '/api/version') {
    throw new Error(`staging 地址必须是根域名或 /api/version：${raw}`);
  }
  return parsed.href;
}

/** Query staging `/api/version` (#1132, #1579, #1741) and validate commit + D1 migrations. */
export async function fetchStagingStatus(
  url: string = DEFAULT_STAGING_VERSION_URL,
  fetchImpl: typeof fetch = fetch,
  headers?: Record<string, string>,
): Promise<StagingStatus> {
  const endpoint = resolveStagingVersionUrl(url);
  const requestHeaders: Record<string, string> = {
    accept: 'application/json',
    ...(headers ?? {}),
  };
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'GET',
      headers: requestHeaders,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error: any) {
    throw new Error(`查不到 staging /api/version（${endpoint}）：${error?.message ?? error}`);
  }
  if (!response.ok) {
    throw new Error(`staging /api/version 返回 HTTP ${response.status}（${endpoint}）`);
  }
  let raw: any;
  try {
    raw = await response.json();
  } catch {
    throw new Error(`staging /api/version 返回的不是 JSON（${endpoint}）`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('staging /api/version 响应格式不对');
  }
  if (typeof raw.commit !== 'string' || !SHA40.test(raw.commit)) {
    throw new Error(`staging /api/version 没有返回有效的 40 位 commit（实际：${String(raw.commit ?? '')}）`);
  }
  let migrations: StagingStatus['migrations'];
  if (raw.migrations !== undefined) {
    if (
      !raw.migrations ||
      typeof raw.migrations !== 'object' ||
      Array.isArray(raw.migrations) ||
      typeof raw.migrations.missing !== 'number' ||
      !Number.isInteger(raw.migrations.missing) ||
      raw.migrations.missing < 0
    ) {
      throw new Error('staging /api/version 的 migrations 格式不对');
    }
    if ((raw.migrations?.missing ?? 0) !== 0) {
      throw new Error(`staging D1 迁移落后 ${raw.migrations.missing} 个（migrations.missing=${raw.migrations.missing}），先应用 staging 迁移再推进生产`);
    }
    migrations = {
      ...(typeof raw.migrations.expected === 'number' ? { expected: raw.migrations.expected } : {}),
      missing: raw.migrations.missing,
    };
  }
  return {
    commit: raw.commit.toLowerCase(),
    ...(typeof raw.deployedAt === 'string' && raw.deployedAt ? { deployedAt: raw.deployedAt } : {}),
    ...(typeof raw.versionId === 'string' && raw.versionId ? { versionId: raw.versionId } : {}),
    ...(typeof raw.versionTag === 'string' && raw.versionTag ? { versionTag: raw.versionTag } : {}),
    ...(migrations ? { migrations } : {}),
  };
}

const isAncestor = (git: Git, a: string, b: string) => {
  try {
    git('merge-base', '--is-ancestor', a, b);
    return true;
  } catch {
    return false;
  }
};
const refOrNull = (git: Git, ref: string) => {
  try {
    return git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
  } catch {
    return null;
  }
};

/** Pure checks on already-fetched refs. Returns the fast-forward to push. */
export function planPromotion(
  git: Git,
  status: StagingStatus | undefined,
  opts: { target?: string; create?: boolean; skipStagingCheck?: boolean } = {},
): { from: string | null; to: string } {
  let to: string | null;
  if (opts.skipStagingCheck) {
    const ref = opts.target ?? 'refs/remotes/origin/main';
    to = refOrNull(git, ref);
    if (!to) throw new Error(`找不到提交 ${ref}`);
  } else {
    if (!status) throw new Error('缺少 staging /api/version 状态');
    const ref = opts.target ?? status.commit;
    to = refOrNull(git, ref);
    if (!to) throw new Error(`找不到提交 ${ref}`);
    if (status.commit !== to) {
      throw new Error(`staging 当前运行的是 ${status.commit.slice(0, 12)}，不是 ${to.slice(0, 12)}；先让 staging 跑这个提交并验收`);
    }
  }
  const main = refOrNull(git, 'refs/remotes/origin/main');
  if (!main || !isAncestor(git, to, main)) throw new Error(`${to.slice(0, 12)} 不在 origin/main 上`);
  const from = refOrNull(git, 'refs/remotes/origin/production');
  if (!from) {
    if (!opts.create) throw new Error('origin 上还没有 production 分支；第一次推进请加 --create');
    return { from: null, to };
  }
  if (from === to) throw new Error(`production 已经是 ${to.slice(0, 12)}`);
  if (!isAncestor(git, from, to)) {
    throw new Error(`不是快进：production（${from.slice(0, 12)}）上有不在目标提交历史里的提交`);
  }
  return { from, to };
}

export interface PromoteOptions {
  git: Git;
  stagingUrl?: string;
  skipStagingCheck?: boolean;
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
  target?: string;
  create?: boolean;
  apply?: boolean;
  log?: (line: string) => void;
}

export async function promote(o: PromoteOptions): Promise<{ from: string | null; to: string }> {
  const log = o.log ?? console.log;
  o.git('fetch', '--quiet', '--prune', 'origin');
  const status = o.skipStagingCheck
    ? undefined
    : await fetchStagingStatus(o.stagingUrl ?? DEFAULT_STAGING_VERSION_URL, o.fetchImpl, o.headers);
  const plan = planPromotion(o.git, status, {
    target: o.target,
    create: o.create,
    skipStagingCheck: o.skipStagingCheck,
  });
  const subject = o.git('log', '-1', '--format=%s', plan.to);
  if (status) {
    const details = [
      status.deployedAt ? `部署于 ${status.deployedAt}` : '',
      status.migrations ? `D1 迁移缺口 ${status.migrations.missing}` : '',
    ].filter(Boolean).join('，');
    log(`staging：${status.commit.slice(0, 12)}${details ? `（${details}）` : ''}`);
  } else {
    log('staging：已跳过 /api/version 核对（--skip-staging-check）');
  }
  log(`production：${plan.from ? plan.from.slice(0, 12) : '（新建）'} → ${plan.to.slice(0, 12)}  ${subject}`);
  if (plan.from) log(`包含 ${o.git('rev-list', '--count', `${plan.from}..${plan.to}`)} 个提交`);
  if (!o.apply) {
    log('只检查，没有推送。确认无误后加 --yes 再运行一次。');
    return plan;
  }
  o.git('push', 'origin', `${plan.to}:refs/heads/production`);
  log('已推送 production。网站 Worker 由 Workers Builds 自动部署；其余生产 Worker 与更新提醒按 .agents/skills/release-ops/SKILL.md 或 pnpm release 执行。');
  return plan;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const args = process.argv.slice(2);
  const value = (flag: string) => {
    const i = args.indexOf(flag);
    if (i < 0) return undefined;
    const v = args[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`${flag} 缺少参数值`);
    return v;
  };
  Promise.resolve().then(() =>
    promote({
      git: gitIn(process.cwd()),
      stagingUrl: value('--staging-url') ?? process.env.QQBOT_STAGING_VERSION_URL,
      skipStagingCheck: args.includes('--skip-staging-check'),
      target: value('--commit'),
      create: args.includes('--create'),
      apply: args.includes('--yes'),
    }),
  ).catch((e: any) => {
    console.error(`拒绝推进：${e?.message ?? e}`);
    process.exitCode = 1;
  });
}
