/**
 * 自托管 VPS 一条命令发版（#787，#1741）：检查 staging `/api/version`、跑预检查、快进推送 `production`
 * （触发 `.github/workflows/release-deploy.yml` 部署 VPS 生产环境并发送方案 A 群公告）。
 *
 *   pnpm release                      只检查并打印计划，不改任何东西
 *   pnpm release --yes                校验后快进推送 production（必要时本地触发方案 A 群公告）
 *   可选：--commit <sha>              指定目标（默认取 staging /api/version 返回的提交）
 *         --staging-url <url>         指定 staging 地址（默认 QQBOT_STAGING_VERSION_URL 或 https://staging.site.example/api/version）
 *         --skip-staging-check        跳过查询 staging /api/version（紧急恢复用）
 *         --create                    `production` 分支还不存在时创建它（只在第一次用）
 *         --tag                       推送后用本机已登录的 gh 跑 scripts/ci/release-tag.mjs（幂等）
 *         --site-url <url>            方案 A 站点地址（默认 RELEASE_ANNOUNCE_SITE_URL / PUBLIC_SITE_URL / https://site.example）
 *         --group-id <id>             方案 A 目标群号（默认读 RELEASE_ANNOUNCE_GROUP 或 config.json）
 */
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RELEASE_MANIFEST, releasesFromManifest, type Release } from '../src/release-note.js';
import {
  DEFAULT_STAGING_VERSION_URL,
  fetchStagingStatus,
  gitIn,
  planPromotion,
  type Git,
} from './promote-production.js';
import {
  announceCloudReleases,
  resolveGroupId,
  type AnnounceCloudResult,
} from './release-announce.js';
import { RELEASE_NOTES_DIR, selectRelease } from './ci/release-tag.mjs';

/** One command in the release; throws when it exits non-zero. */
export type Run = (cmd: string, args: string[]) => void;

export interface ReleaseOptions {
  git: Git;
  run: Run;
  stagingUrl?: string;
  skipStagingCheck?: boolean;
  fetchImpl?: typeof fetch;
  stagingHeaders?: Record<string, string>;
  target?: string;
  create?: boolean;
  apply?: boolean;
  /** --tag: run release-tag.mjs here after the push. tagRelease throws when it fails or gh is not logged in. */
  tag?: boolean;
  tagRelease?: (o: { before: string; after: string; repo: string }) => void;
  announceKey?: string;
  announceGroupId?: number;
  announceSiteUrl?: string;
  announceReleases?: (opts: {
    releases: readonly Release[];
    commit: string;
    groupId?: number;
    siteUrl?: string;
    key: string;
    fetchImpl?: typeof fetch;
    log?: (line: string) => void;
  }) => Promise<AnnounceCloudResult>;
  cwd?: string;
  log?: (line: string) => void;
}

export const PRECHECKS: [string, string[]][] = [
  ['pnpm', ['exec', 'tsx', 'scripts/validate-release-announcement.ts']],
  ['pnpm', ['typecheck']],
];

/** Printed when connector host/lib files change: relay sync may need manual restart on the relay host. */
export const RELAY_RESTART: [string, string[]] = ['pm2', ['restart', 'qqbot-connector']];
export const GITHUB_REPO = process.env.GITHUB_REPOSITORY?.trim() || 'your-org/qqbot';

const short = (sha: string) => sha.slice(0, 12);
const command = ([cmd, args]: [string, string[]]) => `${cmd} ${args.join(' ')}`;
const announceCommand = (commit: string) => `pnpm exec tsx scripts/release-announce.ts --commit ${commit}`;

const INCOMPATIBLE: [string, RegExp][] = [
  ['DROP TABLE', /\bDROP\s+TABLE\b/i],
  ['DROP VIEW', /\bDROP\s+VIEW\b/i],
  // SQLite also accepts ALTER TABLE t DROP c, without COLUMN.
  ['DROP COLUMN', /\bALTER\s+TABLE\s[^;]*?\bDROP\b/i],
  ['RENAME', /\bRENAME\b/i],
];

/**
 * What in a migration breaks code that still runs on the old schema (#1008). Comments and quoted text are
 * ignored. DROP INDEX / TRIGGER are not listed: old code keeps working. A table rebuild (CREATE new, copy,
 * DROP, RENAME) is flagged too; whoever releases decides.
 */
export function classifyMigration(sql: string): string[] {
  const code = sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""');
  return INCOMPATIBLE.filter(([, pattern]) => pattern.test(code)).map(([name]) => name);
}

interface ReleaseRange {
  from: string | null;
  to: string;
  connectorServer: string[];
  relay: string[];
  migrations: { file: string; incompatible: string[] }[];
  notes: ReturnType<typeof selectRelease>;
  announcements: readonly Release[];
}

function readCommittedAnnouncements(git: Git, to: string): readonly Release[] {
  try {
    git('cat-file', '-e', `${to}:${RELEASE_MANIFEST}`);
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(git('show', `${to}:${RELEASE_MANIFEST}`));
  } catch {
    throw new Error(`目标提交 ${short(to)} 的 ${RELEASE_MANIFEST} 不是有效的 JSON`);
  }
  const releases = releasesFromManifest(parsed);
  if (!releases) {
    throw new Error(`目标提交 ${short(to)} 的 ${RELEASE_MANIFEST} 格式或内容无效`);
  }
  return releases;
}

/** What this release carries, from git alone (production..target): no remote DB or GitHub calls. */
function inspectRange(git: Git, from: string | null, to: string): ReleaseRange {
  const announcements = readCommittedAnnouncements(git, to);
  if (!from) {
    return {
      from: null,
      to,
      connectorServer: [],
      relay: [],
      migrations: [],
      notes: selectRelease([]),
      announcements,
    };
  }
  const names = (...args: string[]) => git('diff', '--no-renames', '--name-only', '-z', ...args, from, to).split('\0').filter(Boolean);
  const changed = names();
  const added = names('--diff-filter=A');
  return {
    from,
    to,
    connectorServer: changed.filter(f => f.startsWith('connector/worker/') || f.startsWith('connector/lib/') || f === 'src/server/qqbot-connector.ts'),
    relay: changed.filter(f => f.startsWith('connector/host/') || f.startsWith('connector/lib/')),
    migrations: added.filter(f => /^gateway\/migrations\/[^/]+\.sql$/.test(f)).sort()
      .map(file => ({ file, incompatible: classifyMigration(git('show', `${to}:${file}`)) })),
    notes: selectRelease(added.filter(f => f.startsWith(RELEASE_NOTES_DIR))),
    announcements,
  };
}

const listed = (files: string[]) => files.length > 3 ? `${files.slice(0, 3).join('、')} 等 ${files.length} 个` : files.join('、');
const base = (file: string) => file.slice(file.lastIndexOf('/') + 1);
const tagCommand = (r: ReleaseRange) => `BEFORE=${r.from} AFTER=${r.to} GITHUB_REPOSITORY=${GITHUB_REPO} node scripts/ci/release-tag.mjs`;

/** Printed with the plan, before anything changes, so `pnpm release` without --yes already shows it. */
function planLines(r: ReleaseRange): string[] {
  const out = [
    'production 推送后将由 GitHub Actions（.github/workflows/release-deploy.yml）通过强制命令 SSH 门控部署 VPS 生产环境（/opt/qqbot/prod）并触发方案 A 群公告。',
  ];
  const compatible = r.migrations.filter(m => !m.incompatible.length), incompatible = r.migrations.filter(m => m.incompatible.length);
  if (compatible.length) {
    out.push(`本次新增 SQLite 迁移（向后兼容）：${compatible.map(m => base(m.file)).join('、')}。VPS 生产服务 qqbot-app@prod 启动时会自动按序应用到 /srv/qqbot/prod/db/qqbot.sqlite。`);
  }
  if (incompatible.length) {
    out.push(`⚠ 不兼容的 SQLite 迁移：${incompatible.map(m => `${base(m.file)}（${m.incompatible.join('、')}）`).join('、')}。qqbot-app@prod 启动时会自动执行全部未应用迁移且回滚无法撤销破坏性 DDL，请先确认已按两阶段迁移拆分（见 .agents/skills/vps-ops/SKILL.md）并备份 /srv/qqbot/prod/db/qqbot.sqlite。`);
  }
  if (compatible.length && incompatible.length) {
    out.push('⚠ 兼容和不兼容的迁移在同一次发版里：一次应用全部未应用的迁移会分不开先后。请按两阶段迁移顺序拆分（见 .agents/skills/vps-ops/SKILL.md）后再运行 --yes。');
  }
  if (r.connectorServer.length) {
    out.push(`⚠ 本次改了 VPS connector 服务端（${listed(r.connectorServer)}），部署时会重启 qqbot-connector@prod 并导致转发程序短暂断开重连，建议挑群里安静的时候推送。`);
  }
  if (r.relay.length) {
    out.push(`⚠ 本次改了转发程序（${listed(r.relay)}），VPS 部署脚本会尝试同步；若未配置自动同步或隧道不可用，发版后需在 Mac mini 手动重启。`);
  }
  if (r.announcements.length) {
    out.push(`本次包含 ${r.announcements.length} 条启用的更新提醒（方案 A，由 release-deploy.yml 或 release-announce.ts 按顺序发往 /api/internal/release-announcement）：${r.announcements.map(a => a.id).join('、')}`);
  }
  return out;
}

/** After the push: what is left for a person, and the optional tag run. Returns false when --tag did not succeed. */
function followUps(
  o: ReleaseOptions,
  r: ReleaseRange,
  state: { announceFailed: boolean; announcePending: boolean },
  log: (line: string) => void,
): boolean {
  if (state.announceFailed) {
    log(`production 已推送到 ${short(r.to)}，但本地方案 A 更新提醒未全部发出。另外还要人做：`);
  } else {
    log(`发版推送完成：production 已经是 ${short(r.to)}（等待 release-deploy.yml 完成 VPS 生产部署）。还要人做：`);
  }
  log('- 确认 release-deploy.yml 绿灯且生产站 `/api/version` 与主要页面正常。');
  if (r.announcements.length > 0 && (state.announceFailed || state.announcePending)) {
    log(`- 确认 release-deploy.yml 已发出主群更新提醒；如需手动重试（SQLite 幂等去重）：\n  ${announceCommand(r.to)}`);
  } else if (r.announcements.length > 0) {
    log('- 群里的更新提醒只发了一次。');
  }
  const incompatible = r.migrations.filter(m => m.incompatible.length);
  if (incompatible.length) {
    log(`- ⚠ 核对不兼容 SQLite 迁移（${incompatible.map(m => base(m.file)).join('、')}）已在 /srv/qqbot/prod/db/qqbot.sqlite 正常生效且服务健康。`);
  }
  if (r.connectorServer.length) {
    log(`- 确认 qqbot-connector@prod（${listed(r.connectorServer)}）重启后转发程序已重连。`);
  }
  if (r.relay.length) {
    log(`- 转发程序的代码有改动（${listed(r.relay)}），若自动同步未生效请在 Mac mini 手动同步并重启：\n  ${command(RELAY_RESTART)}`);
  }
  if (r.notes.kind === 'none') return true;
  if (r.notes.kind === 'error') {
    log(`- ✗ tag 和 Release：${r.notes.message}`);
    return !o.tag;
  }
  const manual = `在登录了 gh 的机器上、这个仓库目录里运行（tag 已存在就跳过）：\n  ${tagCommand(r)}`;
  if (!o.tag || !o.tagRelease || !r.from) {
    log(`- tag 和 Release ${r.notes.version}：等 GitHub Actions 的 Release tag 工作流。它没跑或失败时，${manual}`);
    return true;
  }
  log(`- tag 和 Release ${r.notes.version}：在本机运行 scripts/ci/release-tag.mjs`);
  try {
    o.tagRelease({ before: r.from, after: r.to, repo: GITHUB_REPO });
    return true;
  } catch (e: any) {
    log(`  ✗ 没有建成：${e?.message ?? e}。先看 Release 页面；还没有的话，${manual}`);
    return false;
  }
}

function currentCheckoutRef(git: Git): { ref: string; head: string } {
  const head = git('rev-parse', 'HEAD');
  try {
    const branch = git('symbolic-ref', '--short', '-q', 'HEAD');
    if (branch) return { ref: branch, head };
  } catch {}
  return { ref: head, head };
}

export async function release(
  o: ReleaseOptions,
): Promise<'checked' | 'released' | 'check-failed' | 'promote-failed' | 'announce-failed' | 'tag-failed'> {
  const log = o.log ?? console.log;
  if (o.git('status', '--porcelain', '--untracked-files=no')) {
    throw new Error('工作区有已修改的已跟踪文件，先处理再发版');
  }
  o.git('fetch', '--quiet', '--prune', 'origin');
  const status = o.skipStagingCheck
    ? undefined
    : await fetchStagingStatus(o.stagingUrl ?? DEFAULT_STAGING_VERSION_URL, o.fetchImpl, o.stagingHeaders);
  const plan = planPromotion(o.git, status, {
    target: o.target,
    create: o.create,
    skipStagingCheck: o.skipStagingCheck,
  });

  if (status) {
    const details = [
      status.deployedAt ? `部署于 ${status.deployedAt}` : '',
      status.migrations ? `SQLite 迁移缺口 ${status.migrations.missing}` : '',
    ].filter(Boolean).join('，');
    log(`staging：${short(status.commit)}${details ? `（${details}）` : ''}`);
  } else {
    log('staging：已跳过 /api/version 核对（--skip-staging-check）');
  }
  log(`production：${plan.from ? short(plan.from) : '（新建）'} → ${short(plan.to)}  ${o.git('log', '-1', '--format=%s', plan.to)}`);
  const range = inspectRange(o.git, plan.from, plan.to);
  for (const line of planLines(range)) log(line);
  if (!o.apply) {
    log('只检查，没有改动。确认无误后运行 pnpm release --yes。');
    return 'checked';
  }

  const prev = currentCheckoutRef(o.git);
  const switched = prev.head !== plan.to;
  if (switched) {
    log(`→ 切到目标提交 ${short(plan.to)}`);
    o.git('checkout', '--quiet', '--detach', plan.to);
  }

  try {
    for (const cmd of PRECHECKS) {
      const label = command(cmd);
      log(`→ ${label}`);
      try {
        o.run(...cmd);
      } catch (e: any) {
        log(`✗ 预检查失败在「${label}」：${e?.message ?? e}。未推送 production。`);
        return 'check-failed';
      }
    }

    try {
      log(`→ 推送 origin production → ${short(plan.to)}`);
      o.git('push', 'origin', `${plan.to}:refs/heads/production`);
      log('已推送 production（GitHub Actions release-deploy.yml 将按该提交部署 VPS 生产环境并发送方案 A 群公告）。');
    } catch (e: any) {
      log(`✗ 推送 production 被拒绝：${e?.message ?? e}`);
      return 'promote-failed';
    }
  } finally {
    if (switched) {
      try { o.git('checkout', '--quiet', prev.ref); } catch {}
    }
  }

  let announceFailed = false;
  let announcePending = false;
  if (range.announcements.length > 0) {
    const key = (o.announceKey ?? process.env.RELEASE_ANNOUNCE_KEY ?? '').trim();
    if (!key) {
      announcePending = true;
      log(`未设置 RELEASE_ANNOUNCE_KEY，交由 GitHub Actions（release-deploy.yml）发送；如需本地手动发送可设置密钥后运行：\n  ${announceCommand(plan.to)}`);
    } else {
      log(`→ 发送方案 A 更新提醒（共 ${range.announcements.length} 条）`);
      try {
        const announceImpl = o.announceReleases ?? (async (opts) => {
          const groupId = opts.groupId ?? resolveGroupId({ cwd: o.cwd });
          return announceCloudReleases({
            releases: opts.releases,
            commit: opts.commit,
            groupId,
            siteUrl: opts.siteUrl,
            key: opts.key,
            fetchImpl: opts.fetchImpl,
            log: opts.log,
          });
        });
        const res = await announceImpl({
          releases: range.announcements,
          commit: plan.to,
          groupId: o.announceGroupId,
          siteUrl: o.announceSiteUrl,
          key,
          fetchImpl: o.fetchImpl,
          log,
        });
        if (!res.ok) announceFailed = true;
      } catch (e: any) {
        log(`✗ 方案 A 更新提醒发送失败：${e?.message ?? e}`);
        announceFailed = true;
      }
    }
  }

  const tagged = followUps(o, range, { announceFailed, announcePending }, log);
  if (announceFailed) return 'announce-failed';
  return tagged ? 'released' : 'tag-failed';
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
  const cwd = process.cwd();
  const groupRaw = value('--group-id');
  const announceGroupId = groupRaw !== undefined ? Number(groupRaw) : undefined;
  if (groupRaw !== undefined && (!Number.isSafeInteger(announceGroupId) || announceGroupId! <= 0)) {
    console.error('拒绝发版：--group-id 必须是正整数');
    process.exitCode = 1;
  } else {
    release({
      cwd,
      git: gitIn(cwd),
      run: (cmd, argv) => execFileSync(cmd, argv, { cwd, stdio: 'inherit' }),
      stagingUrl: value('--staging-url') ?? process.env.QQBOT_STAGING_VERSION_URL,
      skipStagingCheck: args.includes('--skip-staging-check'),
      target: value('--commit'),
      create: args.includes('--create'),
      apply: args.includes('--yes'),
      tag: args.includes('--tag'),
      announceSiteUrl:
        value('--site-url') ||
        process.env.RELEASE_ANNOUNCE_SITE_URL?.trim() ||
        process.env.PUBLIC_SITE_URL?.trim() ||
        undefined,
      announceGroupId,
      tagRelease: ({ before, after, repo }) => {
        try { execFileSync('gh', ['auth', 'status'], { cwd, stdio: 'ignore' }); } catch { throw new Error('这台机器上的 gh 没有登录（gh auth status 失败）'); }
        execFileSync(process.execPath, ['scripts/ci/release-tag.mjs'], {
          cwd,
          stdio: 'inherit',
          env: { ...process.env, BEFORE: before, AFTER: after, GITHUB_REPOSITORY: repo },
        });
      },
    }).then(result => {
      if (result !== 'checked' && result !== 'released') process.exitCode = 1;
    }).catch((e: any) => {
      console.error(`拒绝发版：${e?.message ?? e}`);
      process.exitCode = 1;
    });
  }
}
