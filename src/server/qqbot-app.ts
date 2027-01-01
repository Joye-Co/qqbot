import crypto from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { cliFlag, loadEnvFile } from './env.js';
import { nodeD1, d1Sql } from '../db/sql.js';
import { getKv } from '../db/kv-state.js';
import { openNodeSqlite, applyMigrations } from './sqlite.js';
import { syncCorpusDirToSqlite } from './corpus-sync.js';
import { FsR2Bucket } from './fs-r2.js';
import { createFsAssetsBinding } from './assets.js';
import { defaultRateLimits } from './rate-limit.js';
import { InFlightTracker, internalHttpFetch, startWebServer } from './http-adapter.js';
import { CronScheduler } from './cron.js';
import { SqliteWorkflowRunner } from './workflow-runner.js';
import { ContentQueueBridge } from './content-consumer.js';
import { createUnixSocketCardRenderer } from './sandbox-client.js';
import { flushTraces } from '../observability/exporter.js';
import groupAgentWorker, { GroupAgent } from '../group-agent/worker.js';
import { WORKSPACE_CRON } from '../group-agent/workspace-job.js';
import { SEAL_CRON } from '../group-agent/seal-days.js';
import { DAILY_STATS_CRON } from '../group-agent/daily-stats-job.js';
import { PROFILE_CRON } from '../group-agent/profile-job.js';
import { DREAM_CRON } from '../group-agent/dream-job.js';
import { CONTRIBUTOR_STATS_CRON } from '../group-agent/contributor-stats-job.js';
import { CONTENT_CRONS } from '../group-agent/content-jobs.js';
import gatewayWorker from '../../gateway/worker/index.js';
import contentWebhook from '../../content-webhook/worker/index.js';
import { runReportInstance, productionAllowed as reportsProductionAllowed } from '../../reports/lib/machine.js';
import { stepCaller } from '../../reports/lib/contract.js';
import { sendAlert as sendReportAlert } from '../../reports/lib/alert.js';
import { DAILY_CRON as REPORT_DAILY_CRON, WEEKLY_CRON as REPORT_WEEKLY_CRON, handleFetch as handleReportsFetch, handleScheduled as handleReportsScheduled, handleScheduledKnowledgeGap } from '../../reports/lib/schedule.js';
import { MEMBER_REFRESH } from '../../scheduler/lib/catalog.js';
import { handleFetch as handleSchedulerFetch, handleScheduled as handleSchedulerScheduled } from '../../scheduler/lib/schedule.js';
import { authorized as connectorAuthorized, validKeys as connectorValidKeys } from '../../connector/lib/http-auth.js';
import { cloudBinder } from '../../connector/worker/bind.js';
import {
  PERK_KV_KEY,
  PERK_KV_NAMESPACE,
  exactPassphraseMatch,
  formatPerkReply,
  parseGroupList,
  parsePerkConfig,
} from '../../connector/lib/perk-passphrase.js';

export interface AppServerConfig {
  host?: string;
  port: number;
  connectorUrl: string;
  dataDir: string;
  migrationsDir?: string;
  corpusDir?: string;
  assetsDir?: string;
  env?: Record<string, string | undefined>;
  enableCron?: boolean;
  log?: (event: string, data: Record<string, unknown>) => void;
}

export const GROUP_AGENT_CRONS = [
  '* * * * *',
  ...Object.keys(CONTENT_CRONS),
  WORKSPACE_CRON,
  SEAL_CRON,
  DAILY_STATS_CRON,
  PROFILE_CRON,
  DREAM_CRON,
  CONTRIBUTOR_STATS_CRON,
];

function hasProxyHeaders(request: Request): boolean {
  for (const name of request.headers.keys()) {
    const k = name.toLowerCase();
    if (k === 'origin' || k === 'forwarded' || k === 'via' || k === 'x-real-ip' || k === 'referer') return true;
    if (k.startsWith('x-forwarded-') || k.startsWith('sec-fetch-') || k.startsWith('cf-')) return true;
  }
  return false;
}

function makeConnectorRouterStub(connectorUrl: string, getConnectorKey: () => string | undefined) {
  const base = connectorUrl.replace(/\/+$/, '');
  const call = async (pathname: string, init: RequestInit = {}): Promise<Response> => {
    const key = getConnectorKey();
    if (!key) return new Response(null, { status: 503 });
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${key}`);
    return internalHttpFetch(`${base}${pathname}`, { ...init, headers });
  };
  const stub = {
    fetch: (input: Request | string | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const { pathname } = new URL(req.url);
      if (pathname === '/act') return call('/act', { method: 'POST', headers: req.headers, body: req.body, duplex: 'half' } as RequestInit);
      if (pathname === '/stats') return call('/stats', { method: 'GET' });
      return Promise.resolve(new Response(null, { status: 404 }));
    },
  };
  return {
    idFromName: (_name: string) => 'main',
    get: (_id: unknown) => stub,
    act: async (payload: { action: string; params?: Record<string, unknown>; timeoutMs?: number }) => {
      const res = await call('/act', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) return { code: 'UNAVAILABLE', status: res.status };
      return res.json();
    },
  };
}

export async function createAppServer(config: AppServerConfig) {
  const rawEnv = config.env ?? process.env;
  const log = config.log ?? ((event, data) => console.log(JSON.stringify({ event, ...data })));
  const dataDir = path.resolve(config.dataDir);
  const dbPath = path.join(dataDir, 'db', 'qqbot.sqlite');
  const db: DatabaseSync = openNodeSqlite(dbPath);
  const migrationsDir = path.resolve(config.migrationsDir ?? 'gateway/migrations');
  const migrated = applyMigrations(db, migrationsDir);
  if (migrated.applied.length) {
    log('sqlite_migrations_applied', { count: migrated.applied.length, applied: migrated.applied });
  }
  const corpusSync = syncCorpusDirToSqlite(db, config.corpusDir ?? path.resolve('corpus'));
  if (!corpusSync.skippedMissing && (corpusSync.inserted || corpusSync.updated || corpusSync.deleted)) {
    log('corpus_synced', {
      inserted: corpusSync.inserted,
      updated: corpusSync.updated,
      deleted: corpusSync.deleted,
      skipped: corpusSync.skipped,
      total: corpusSync.total,
    });
  }

  const d1 = nodeD1(db);
  const tracker = new InFlightTracker();
  const blobsRoot = path.join(dataDir, 'blobs');
  const SESSION_BUCKET = new FsR2Bucket(path.join(blobsRoot, 'sessions'));
  const MEDIA_BUCKET = new FsR2Bucket(path.join(blobsRoot, 'media'));
  const GROUP_FILE_BUCKET = new FsR2Bucket(path.join(blobsRoot, 'group-files'));
  const AGENT_LOG_BUCKET = new FsR2Bucket(path.join(blobsRoot, 'agent-logs'));
  const SUPPORT_BUCKET = new FsR2Bucket(path.join(blobsRoot, 'support'));
  const ASSETS = createFsAssetsBinding(path.resolve(config.assetsDir ?? 'dashboard-ui/build'));
  const limits = defaultRateLimits();

  const startedAt = new Date().toISOString();
  const versionId = crypto.randomUUID();

  // Per-group in-memory GroupAgent Durable Object registry.
  const groupAgents = new Map<string, GroupAgent>();
  const runtimeEnv: Record<string, unknown> = {};

  const GROUP_AGENT = {
    idFromName: (name: string) => String(name),
    get(id: unknown) {
      const key = String(id);
      return {
        fetch: (input: Request | string | URL, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(String(input), init);
          let instance = groupAgents.get(key);
          if (!instance) {
            instance = new GroupAgent({ waitUntil: tracker.waitUntil }, runtimeEnv as never);
            groupAgents.set(key, instance);
          }
          return instance.fetch(request);
        },
      };
    },
  };

  const routerStub = makeConnectorRouterStub(config.connectorUrl, () => {
    const k = runtimeEnv.CONNECTOR_KEY;
    return typeof k === 'string' && k.length >= 32 ? k : undefined;
  });

  const GROUP_JOBS = {
    fetch: (input: Request | string | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      return groupAgentWorker.fetch(req, runtimeEnv as never, { waitUntil: tracker.waitUntil });
    },
  };

  const sqlDb = d1Sql(d1);
  const REPORT_WORKFLOW = new SqliteWorkflowRunner<{ kind: 'daily' | 'weekly'; from: string; to: string }, unknown>(
    sqlDb,
    async (params, step) => runReportInstance(params, step, {
      environment: String(runtimeEnv.ENVIRONMENT || 'staging'),
      production: reportsProductionAllowed(runtimeEnv),
      call: stepCaller(runtimeEnv as never),
      alert: async (p, outcome) => { await sendReportAlert(runtimeEnv, p, outcome as never); },
    }),
    { tracker, log },
  );

  const CONTENT_EVENTS = new ContentQueueBridge(
    sqlDb,
    messages => groupAgentWorker.queue({ messages }, runtimeEnv as never),
    { tracker, log },
  );

  const sandboxSocket = typeof rawEnv.SANDBOX_SOCKET === 'string' && rawEnv.SANDBOX_SOCKET.trim() ? rawEnv.SANDBOX_SOCKET.trim() : '';
  const CARD_RENDERER = sandboxSocket ? createUnixSocketCardRenderer(sandboxSocket) : undefined;

  Object.assign(runtimeEnv, rawEnv, {
    DB: d1,
    SESSION_BUCKET,
    MEDIA_BUCKET,
    GROUP_FILE_BUCKET,
    AGENT_LOG_BUCKET,
    SUPPORT_BUCKET,
    ASSETS,
    ...limits,
    GROUP_AGENT,
    ROUTER: routerStub,
    GROUP_JOBS,
    GROUP_REPORTS: GROUP_JOBS,
    REPORT_WORKFLOW,
    CONTENT_EVENTS,
    ...(CARD_RENDERER ? { CARD_RENDERER } : {}),
    CF_VERSION_METADATA: {
      id: versionId,
      ...(typeof rawEnv.GIT_COMMIT === 'string' && rawEnv.GIT_COMMIT ? { tag: rawEnv.GIT_COMMIT } : {}),
      timestamp: startedAt,
    },
  });

  const internalKeys = () => connectorValidKeys(runtimeEnv);

  const handleInternal = async (request: Request, pathname: string): Promise<Response> => {
    if (hasProxyHeaders(request)) return new Response(null, { status: 403 });
    const isReportsInternal = pathname === '/internal/reports/trigger' || pathname === '/internal/reports/knowledge-gaps';
    const keys = internalKeys();
    const reportsKey = typeof runtimeEnv.REPORTS_STEP_KEY === 'string' && runtimeEnv.REPORTS_STEP_KEY.trim()
      ? runtimeEnv.REPORTS_STEP_KEY.trim()
      : '';
    const allowedKeys = isReportsInternal && reportsKey ? [...keys, reportsKey] : keys;
    if (!allowedKeys.length) return new Response(null, { status: 503 });
    if (!(await connectorAuthorized(request, allowedKeys))) return new Response(null, { status: 401 });

    const groupMatch = /^\/internal\/group\/([1-9][0-9]{0,18})\/(turn|ingest|feedback|control|interview|files)$/.exec(pathname);
    if (groupMatch && request.method === 'POST') {
      const [, groupId, action] = groupMatch;
      const body = await request.text();
      const stub = GROUP_AGENT.get(GROUP_AGENT.idFromName(groupId!));
      return stub.fetch(new Request(`https://group-agent/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      }));
    }

    if (pathname === '/internal/perk-claim' && request.method === 'POST') {
      let payload: { qqId?: unknown; text?: unknown };
      try { payload = await request.json() as { qqId?: unknown; text?: unknown }; } catch {
        return new Response(null, { status: 400 });
      }
      const qqId = Number(payload?.qqId);
      const text = typeof payload?.text === 'string' ? payload.text : '';
      if (!Number.isSafeInteger(qqId) || qqId <= 0 || !text) {
        return Response.json({ status: 'miss' });
      }
      const raw = await getKv(sqlDb, PERK_KV_NAMESPACE, PERK_KV_KEY);
      const cfg = parsePerkConfig(raw);
      if (!cfg) return Response.json({ status: 'inactive' });
      if (!exactPassphraseMatch(text, cfg.passphrase)) return Response.json({ status: 'miss' });

      const targetGroups = cfg.groups.length
        ? cfg.groups
        : parseGroupList(runtimeEnv.PUBLIC_GROUPS).length
          ? parseGroupList(runtimeEnv.PUBLIC_GROUPS)
          : parseGroupList(runtimeEnv.CLOUD_GROUPS);
      if (!targetGroups.length) {
        log('perk_claim_denied_not_member', {});
        return Response.json({ status: 'denied_not_member' });
      }
      let matchedGroup: number | undefined;
      for (const group of targetGroups) {
        const res = await routerStub.act({
          action: 'get_group_member_info',
          params: { group_id: group, user_id: qqId, no_cache: true },
          timeoutMs: 10_000,
        }) as { code?: string; data?: { user_id?: unknown } } | null;
        if (res?.code === 'OK' && Number(res.data?.user_id) === qqId) {
          matchedGroup = group;
          break;
        }
        if (res?.code !== 'OK' && res?.code !== 'REJECTED') {
          log('perk_claim_lookup_failed', {});
          return Response.json({ status: 'lookup_failed' });
        }
      }
      if (matchedGroup === undefined) {
        log('perk_claim_denied_not_member', {});
        return Response.json({ status: 'denied_not_member' });
      }
      // Deliberately bypasses GroupAgent, traces, and output-filter so API keys are delivered intact.
      log('perk_claim_hit', {});
      return Response.json({
        status: 'hit',
        reply: formatPerkReply(cfg),
        matchedGroup,
        groups: targetGroups,
      });
    }

    if (pathname === '/internal/bind' && request.method === 'POST') {
      let payload: { qqId?: unknown; text?: unknown };
      try { payload = await request.json() as { qqId?: unknown; text?: unknown }; } catch {
        return new Response(null, { status: 400 });
      }
      const qqId = Number(payload?.qqId);
      const text = typeof payload?.text === 'string' ? payload.text : '';
      if (!Number.isSafeInteger(qqId) || qqId <= 0 || !text) {
        return Response.json({ intercepted: false, reply: null });
      }
      const binder = cloudBinder(runtimeEnv, req => routerStub.act(req));
      const intercepted = await binder.intercepts(qqId, text);
      if (!intercepted) return Response.json({ intercepted: false, reply: null });
      const reply = await binder.handleMessage(qqId, text);
      return Response.json({ intercepted: true, reply });
    }

    if (isReportsInternal) {
      const targetPath = pathname === '/internal/reports/trigger' ? '/trigger' : '/knowledge-gaps';
      const url = new URL(request.url);
      const headers = new Headers(request.headers);
      if (reportsKey) headers.set('authorization', `Bearer ${reportsKey}`);
      return handleReportsFetch(new Request(`${url.origin}${targetPath}`, {
        method: request.method,
        headers,
        body: request.body,
        duplex: 'half',
      } as RequestInit), runtimeEnv);
    }

    if (pathname === '/internal/scheduler/trigger') {
      const url = new URL(request.url);
      return handleSchedulerFetch(new Request(`${url.origin}/trigger`, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        duplex: 'half',
      } as RequestInit), runtimeEnv);
    }

    return new Response(null, { status: 404 });
  };

  const fetchHandler = async (request: Request, ctx: { waitUntil(p: Promise<unknown>): void }): Promise<Response> => {
    const url = new URL(request.url);
    const { pathname, hostname } = url;

    if (pathname.startsWith('/internal/')) {
      return handleInternal(request, pathname);
    }
    if (pathname === '/webhooks/vercel/content' || hostname.startsWith('hooks.')) {
      const hookUrl = new URL(request.url);
      if (hostname.startsWith('hooks.') && pathname === '/') hookUrl.pathname = '/webhooks/vercel/content';
      const hookReq = hookUrl.pathname === pathname
        ? request
        : new Request(hookUrl, {
            method: request.method,
            headers: request.headers,
            body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
            duplex: 'half',
          } as RequestInit);
      return contentWebhook.fetch(hookReq, runtimeEnv);
    }
    if (pathname === '/healthz') {
      return Response.json({ ok: true, env: runtimeEnv.ENVIRONMENT ?? 'staging', startedAt });
    }
    return gatewayWorker.fetch(request, runtimeEnv, ctx);
  };

  const cron = new CronScheduler({ tracker, log });
  if (config.enableCron !== false) {
    for (const expr of GROUP_AGENT_CRONS) {
      cron.add({
        id: `group-agent:${expr}`,
        expr,
        run: async scheduledTime => {
          await groupAgentWorker.scheduled({ cron: expr, scheduledTime } as never, runtimeEnv as never, {
            waitUntil: p => tracker.waitUntil(p.finally(() => flushTraces())),
          });
        },
      });
    }
    cron.add({
      id: 'gateway:*/10 * * * *',
      expr: '*/10 * * * *',
      run: async scheduledTime => {
        await gatewayWorker.scheduled({ cron: '*/10 * * * *', scheduledTime }, runtimeEnv, { waitUntil: tracker.waitUntil });
      },
    });
    cron.add({
      id: `scheduler:${MEMBER_REFRESH.cron}`,
      expr: MEMBER_REFRESH.cron,
      run: async scheduledTime => {
        await handleSchedulerScheduled({ cron: MEMBER_REFRESH.cron, scheduledTime }, runtimeEnv);
      },
    });
    cron.add({
      id: `reports:${REPORT_DAILY_CRON}`,
      expr: REPORT_DAILY_CRON,
      run: async scheduledTime => {
        await handleReportsScheduled({ cron: REPORT_DAILY_CRON, scheduledTime }, runtimeEnv);
      },
    });
    cron.add({
      id: `reports:${REPORT_WEEKLY_CRON}`,
      expr: REPORT_WEEKLY_CRON,
      run: async scheduledTime => {
        await Promise.all([
          handleReportsScheduled({ cron: REPORT_WEEKLY_CRON, scheduledTime }, runtimeEnv),
          handleScheduledKnowledgeGap({ cron: REPORT_WEEKLY_CRON, scheduledTime }, runtimeEnv),
        ]);
      },
    });
    cron.start();
  }

  await REPORT_WORKFLOW.resumePending().catch(err => {
    log('workflow_resume_failed', { error: err instanceof Error ? err.message : String(err) });
  });
  await CONTENT_EVENTS.resumePending().catch(err => {
    log('content_queue_resume_failed', { error: err instanceof Error ? err.message : String(err) });
  });

  const web = await startWebServer({
    host: config.host ?? '127.0.0.1',
    port: config.port,
    fetch: fetchHandler,
    tracker,
    defaultProto: 'http',
    trustLoopbackProxy: true,
    onError: err => log('app_http_error', { error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200) }),
  });

  return {
    port: web.port,
    db,
    env: runtimeEnv,
    cron,
    workflows: REPORT_WORKFLOW,
    contentQueue: CONTENT_EVENTS,
    fetch: fetchHandler,
    close: async () => {
      cron.close();
      REPORT_WORKFLOW.close();
      CONTENT_EVENTS.close();
      await web.close();
      await flushTraces().catch(() => {});
      limits.AUTH_LIMIT.close();
      limits.SEARCH_LIMIT.close();
      limits.MCP_LIMIT.close();
      db.close();
    },
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const envFile = cliFlag(args, '--env-file');
  const fileVars = envFile ? loadEnvFile(envFile) : {};
  const mergedEnv: Record<string, string | undefined> = { ...process.env, ...fileVars };
  const port = Number(cliFlag(args, '--port') ?? mergedEnv.APP_PORT ?? 4100);
  const host = cliFlag(args, '--host') ?? mergedEnv.APP_HOST ?? '127.0.0.1';
  const connectorUrl = cliFlag(args, '--connector-url') ?? mergedEnv.CONNECTOR_URL ?? 'http://127.0.0.1:4101';
  const dataDir = cliFlag(args, '--data-dir') ?? mergedEnv.QQBOT_DATA_DIR ?? '/var/lib/qqbot-staging';
  const app = await createAppServer({ host, port, connectorUrl, dataDir, env: mergedEnv });
  console.log(JSON.stringify({ event: 'qqbot_app_started', host, port: app.port, env: mergedEnv.ENVIRONMENT ?? 'staging' }));

  const shutdown = async (signal: string) => {
    console.log(JSON.stringify({ event: 'qqbot_app_stopping', signal }));
    await app.close();
    process.exit(0);
  };
  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.once('SIGINT', () => { void shutdown('SIGINT'); });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(err => {
    console.error(JSON.stringify({ event: 'qqbot_app_fatal', error: err instanceof Error ? err.message : String(err) }));
    process.exit(1);
  });
}
