import { TraceExporter, traceConfig, type TraceEnv, type TraceTarget } from '../observability/exporter.js';
import { WEB_TURN_KIND, webTurnTrace } from './turn-trace.js';
import { accountDb } from '../accounts/account-db.js';
import { cloudBindingEnabled } from '../accounts/bind-code.js';
import { BindingService } from '../accounts/binding.js';
import { USER_COOKIE } from '../accounts/auth-api.js';
import { LoginService } from '../accounts/login.js';
import { forcedViewerOf } from '../accounts/forced-viewer.js';
import { resolveViewer } from '../accounts/viewer.js';
import { d1Sql } from '../db/sql.js';
import { configuredAsk } from './edge-ask.js';
import { githubRepoStore } from './github-repo-cache.js';
import { edgeChat, holderOf, quotaRemaining, type EdgeAsk, type EdgeChatDeps, type EdgeViewer, type QqMemory } from './edge-chat.js';
import { edgeLimits } from './edge-quota.js';
import { QQ_THREAD, deleteThreads, findWebThread, listWebThreads, markRead, pageThreads, validWebId, webTurns, type EdgeThread, type EdgeTurn } from './edge-threads.js';
import { FEEDBACK_PATH, castVote, myVotes, parseVote, type VoteResult } from './feedback.js';
import { d1QqMemory } from './qq-memory-d1.js';
import { stopLock } from './edge-quota.js';
import { indexTurn, r2TurnLog, type TurnLog, type TurnLogSink } from './turn-log.js';
import { profilesOn, renderProfile, subjectLiveFacts, webScope } from '../profiles/facts.js';

/**
 * HTTP for the Worker web agent (#326). The paths and JSON match src/web-agent/routes.ts and
 * thread-routes.ts. Off unless the Worker calls this module, which it does only when
 * WEB_AGENT_AT_EDGE is "1".
 */
export const AGENT_CHAT_PATH = '/api/agent/chat';
export const AGENT_QUOTA_PATH = '/api/agent/quota';
export const AGENT_STOP_PATH = '/api/agent/stop';
export const AGENT_THREADS_PATH = '/api/agent/threads';
export const GUEST_COOKIE = 'qb_guest';

const THREAD = /^\/api\/agent\/threads(?:\/([^/]+)(?:\/(read|delete))?)?$/;
const jsonHeaders = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const reply = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...jsonHeaders, ...extra } });
/** Same wait as the `retry-after` header. The JSON field is for a client that only sees the body (#1632). */
const RATE_LIMIT_SECONDS = 60;
const rateLimited = () => reply(429, { error: '请求过于频繁，请稍后再试', retryAfter: RATE_LIMIT_SECONDS }, { 'retry-after': String(RATE_LIMIT_SECONDS) });

function cookie(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get('cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

/** Same rule as the origin (src/dashboard/server.ts) and gateway/worker/accounts.js. */
export function edgeCsrfOk(request: Request, host: string): boolean {
  const site = (request.headers.get('sec-fetch-site') || '').toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = request.headers.get('origin');
  if (!origin) return true;
  try { return new URL(origin).host === host; } catch { return false; }
}

function guestCookie(): string {
  return `${GUEST_COOKIE}=1; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000; Secure`;
}

interface EdgeEnv extends TraceEnv {
  DB?: unknown;
  ACCOUNT_SECRET?: string;
  ALLOWED_HOSTS?: string;
  ENVIRONMENT?: string;
  AUTH_LIMIT?: { limit(opts: { key: string }): Promise<{ success: boolean }> };
  DEEPSEEK_API_KEY?: string;
  WEB_AGENT_MODEL?: string;
  /** TinyFish key for web_search and web_fetch (#845). Secret. Without it the web agent has the knowledge-base search only. */
  TINYFISH_API_KEY?: string;
  /** Optional GitHub token for read_github_repo (#1245); raises the rate limit. Secret. Unset: the anonymous API. */
  GITHUB_TOKEN?: string;
  WEB_AGENT_DAILY_LIMIT?: string;
  WEB_AGENT_GUEST_DAILY?: string;
  WEB_AGENT_GUEST_IP_DAILY?: string;
  WEB_AGENT_TIMEOUT_MS?: string;
  WEB_AGENT_VISITOR_SCOPE?: string;
  /** QQ private chat is off (#852, #901): the connector's switch, read here with the same rule (cloudBindingEnabled).
   * Staging is on unless "off"; production only with "on". Only tells the page to show the QQ thread read-only. */
  CLOUD_BINDING?: string;
  /** #1391: the CopilotKit runtime answers /api/agent/ag-ui/copilotkit. The quota JSON reports it so the panel can use it. */
  COPILOTKIT_AT_EDGE?: string;
  /** R2 bucket for the per-turn log (#541). Without it no turn is logged. */
  AGENT_LOG_BUCKET?: Parameters<typeof r2TurnLog>[0];
  /** #1157: "on" puts the account's own profile into its web turns (src/profiles/facts.ts profilesOn). */
  MEMBER_PROFILES?: string;
}

export interface EdgeHttpDeps {
  now?: () => number;
  ask?: EdgeAsk;
  qqMemory?: QqMemory;
  fetch?: typeof fetch;
  turnLog?: TurnLogSink;
  /** #1546: give the turn the two card tools. Only the AG-UI path (the panel's CopilotKit switch) sets it; the legacy chat path and QQ never do. */
  cards?: boolean;
  /** Tests: where traces and scores go, instead of OTLP_ENDPOINT and OTLP_TOKEN. */
  traces?: TraceTarget;
  /** The Worker's ctx.waitUntil: traces are sent after the response instead of before the stream closes. */
  waitUntil?: (promise: Promise<unknown>) => void;
}

/** This request's trace target: the test's, or one from env; undefined when tracing is not configured. */
function tracesOf(env: EdgeEnv, deps: EdgeHttpDeps): TraceTarget | undefined {
  if (deps.traces) return deps.traces;
  const config = traceConfig(env, 'qqbot-dashboard', 'production');
  return config ? new TraceExporter(config, { ...(deps.waitUntil ? { waitUntil: deps.waitUntil } : {}) }) : undefined;
}

/**
 * The answer is already delivered; a failed write is logged and does not change the reply. The D1 index row
 * (0024) follows the R2 object, so an index row never points at a missing object.
 */
async function writeTurnLog(sink: TurnLogSink | undefined, log: TurnLog | undefined, sql: EdgeChatDeps['sql'], traces?: { target?: TraceTarget; waitUntil?: EdgeHttpDeps['waitUntil'] }): Promise<void> {
  if (!log) return;
  // The Langfuse trace does not wait for R2 or D1; without waitUntil it is awaited with them, before the stream closes.
  // A stop button's brief log has no model call and never outranks the turn's own (#1331): it is not exported.
  const exported = log.brief ? undefined : traces?.target?.call(webTurnTrace(log)).catch(() => {});
  if (sink) {
    try { await sink(log); } catch (err) { console.error('web agent turn log failed', err instanceof Error ? err.message : String(err)); await (traces?.waitUntil ? undefined : exported); return; }
    try { await indexTurn(sql, log); } catch (err) { console.error('web agent turn index failed', err instanceof Error ? err.message : String(err)); }
  }
  if (!traces?.waitUntil) await exported;
}

/** QQ private memory is stored directly in D1 (#735 item 10). */
function qqMemoryOf(deps: EdgeHttpDeps, sql: EdgeChatDeps['sql']): QqMemory {
  return deps.qqMemory ?? d1QqMemory(sql);
}

/**
 * #1157: a bound member (still in the group) reads their QQ person's group facts, from the
 * groups whose switch is on; a web-only account reads its own `web:` facts. Nothing here writes a fact.
 */
export function webProfile(env: Pick<EdgeEnv, 'MEMBER_PROFILES'>, sql: EdgeChatDeps['sql'], now: () => number): EdgeChatDeps['profileFor'] {
  if (!profilesOn(env)) return undefined;
  return async (viewer, question) => {
    const facts = viewer.qqId ? (await subjectLiveFacts(sql, `qq:${viewer.qqId}`)).filter(f => f.groupId !== null) : await subjectLiveFacts(sql, webScope(viewer.userId));
    return renderProfile(facts, question, now(), 'web');
  };
}

async function viewerOf(env: EdgeEnv, request: Request, now: () => number): Promise<{ login: LoginService; who: EdgeViewer; member: boolean } | undefined> {
  const secret = env.ACCOUNT_SECRET || '';
  if (!env.DB || secret.length < 32) return;
  const db = accountDb(d1Sql(env.DB as Parameters<typeof d1Sql>[0]));
  const login = new LoginService(db, secret, () => undefined, undefined, now);
  const binder = new BindingService(db, secret, async () => false, now, env.ENVIRONMENT === 'staging' ? 'staging' : 'production');
  // #1296: an /mcp ask for a signed-in account carries its viewer on the Request itself (no cookie to resolve).
  const viewer = forcedViewerOf(request) ?? await resolveViewer(await login.session(cookie(request, USER_COOKIE)), db, binder.inGroup);
  if (viewer.tier === 'visitor' || !viewer.userId) {
    const ip = request.headers.get('x-real-ip') || 'unknown';
    return { login, who: { guestKey: login.keyedHash('web-guest-ip', ip) }, member: false };
  }
  const qqId = viewer.tier === 'member' ? viewer.qqId : undefined;
  return { login, who: { userId: viewer.userId, ...(qqId ? { qqId } : {}) }, member: !!qqId };
}

/** No read mark: the QQ private thread is never unread (#1004). */
function qqSummary(turns: EdgeTurn[]): EdgeThread {
  return { id: QQ_THREAD, title: 'QQ 私聊', origin: 'qq_private', createdAt: null, updatedAt: turns[0]?.t ?? null, lastReadAt: null, unread: false };
}

async function readJson(request: Request): Promise<unknown> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > 64 * 1024) throw new Error('too large');
  const text = await request.text();
  if (text.length > 64 * 1024) throw new Error('too large');
  return JSON.parse(text);
}

export async function handleWebAgent(request: Request, env: EdgeEnv, deps: EdgeHttpDeps = {}): Promise<Response> {
  const url = new URL(request.url);
  const host = url.hostname.toLowerCase();
  const allowed = String(env.ALLOWED_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (!allowed.includes(host)) return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  const now = deps.now ?? Date.now;
  const session = await viewerOf(env, request, now);
  if (!session) return reply(503, { error: '网页夹夹还没打开' });
  const { login, who, member } = session;
  const guest = 'guestKey' in who;
  const limits = edgeLimits(env);
  const sql = login.store.sql;
  const path = url.pathname;
  if (request.method === 'POST' && env.AUTH_LIMIT && (path === AGENT_CHAT_PATH || path === AGENT_STOP_PATH || path === FEEDBACK_PATH || path.startsWith(`${AGENT_THREADS_PATH}/`))) {
    const ip = request.headers.get('x-real-ip') || 'unknown';
    const { success } = await env.AUTH_LIMIT.limit({ key: ip });
    if (!success) return rateLimited();
  }
  if (path === AGENT_QUOTA_PATH) return quota(request, sql, who, guest, limits, now, cookie(request, GUEST_COOKIE) === '1', cloudBindingEnabled(env.CLOUD_BINDING, env.ENVIRONMENT), env.COPILOTKIT_AT_EDGE === '1');
  if (path === FEEDBACK_PATH) return feedback(request, url, host, sql, who, login.keyedHash('answer-feedback', 'userId' in who ? who.userId : who.guestKey), now, tracesOf(env, deps), deps.waitUntil);
  if (path === AGENT_STOP_PATH) return stop(request, env, deps, host, sql, who, now);
  if (path === AGENT_CHAT_PATH) return chat(request, env, deps, host, sql, who, guest, limits, now);
  if (path === AGENT_THREADS_PATH || path.startsWith(`${AGENT_THREADS_PATH}/`)) return threads(request, url, host, sql, who, guest, member, qqMemoryOf(deps, sql), now);
  return reply(404, { error: 'not found' });
}

/** What the CopilotKit runtime path (#1391) learns from the same checks the 问夹夹 chat route makes. */
export interface WebAgentGate {
  who: EdgeViewer;
  guest: boolean;
  /** Set-Cookie value that marks a guest's free question as spent; the caller adds it once a run has started. */
  spentCookie?: string;
}

/**
 * #1391: the login, CSRF, rate-limit and quota checks of `/api/agent/chat`, for a caller that does not run the model
 * itself (the CopilotKit runtime hands the run to the AG-UI endpoint). Same statuses, same bodies, same codes.
 * Returns a Response to send as is, or who is asking. `run` is true for a request that starts a model turn: only that
 * one reads the quota (without taking it; the turn takes it) and only a guest's second question is refused.
 * The host allowlist, the rate limit and CSRF run for every POST, as in handleWebAgent.
 */
export async function webAgentGate(request: Request, env: EdgeEnv, run: boolean, deps: Pick<EdgeHttpDeps, 'now'> = {}): Promise<Response | WebAgentGate> {
  const url = new URL(request.url);
  const host = url.hostname.toLowerCase();
  const allowed = String(env.ALLOWED_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (!allowed.includes(host)) return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  const now = deps.now ?? Date.now;
  const session = await viewerOf(env, request, now);
  if (!session) return reply(503, { error: '网页夹夹还没打开' });
  const { who } = session;
  const guest = 'guestKey' in who;
  if (request.method === 'POST' && env.AUTH_LIMIT) {
    const ip = request.headers.get('x-real-ip') || 'unknown';
    const { success } = await env.AUTH_LIMIT.limit({ key: ip });
    if (!success) return rateLimited();
  }
  if (request.method === 'POST' && !edgeCsrfOk(request, host)) return reply(403, { error: '请求来源不合法' });
  if (!run) return { who, guest };
  if (guest && cookie(request, GUEST_COOKIE) === '1') return reply(401, { error: '登录后可以继续问夹夹', code: 'login' });
  try {
    if (await quotaRemaining(session.login.store.sql, who, edgeLimits(env), now()) <= 0) {
      const error = guest ? '今天的免费提问已经用完了，登录后可以继续问' : '今天的网页夹夹次数已用完，明天再来';
      return reply(CHAT_ERROR.quota.status, { error, code: guest ? 'login' : 'quota' });
    }
  } catch {
    return reply(503, { error: '暂时无法读取额度' });
  }
  return { who, guest, ...(guest ? { spentCookie: guestCookie() } : {}) };
}

/** Same JSON as the origin (src/web-agent/routes.ts), `qqPrivateOff` included (#901). */
async function quota(request: Request, sql: EdgeChatDeps['sql'], who: EdgeViewer, guest: boolean, limits: ReturnType<typeof edgeLimits>, now: () => number, spent: boolean, qqPrivateOff: boolean, copilotkit = false): Promise<Response> {
  if (request.method !== 'GET') return reply(405, { error: 'method not allowed' });
  // #1393: `copilotkit` tells the panel this Worker serves the CopilotKit runtime, so it asks over AG-UI. The origin never sends it.
  const transport = copilotkit ? { copilotkit: true } : {};
  try {
    if (guest) {
      const remaining = spent ? 0 : await quotaRemaining(sql, who, limits, now());
      return reply(200, { tier: 'guest', limit: limits.guestDaily > 0 ? 1 : 0, remaining, ...transport });
    }
    return reply(200, { tier: 'account', limit: limits.dailyLimit, remaining: await quotaRemaining(sql, who, limits, now()), ...(qqPrivateOff ? { qqPrivateOff: true } : {}), ...transport });
  } catch {
    return reply(503, { error: '暂时无法读取额度' });
  }
}

/**
 * #1204: 有用/没用. Guests vote too (their key is the keyed IP hash the quota uses); a voter only ever sees their own choice.
 * GET ?turns=a,b returns it for those turns; POST {turnId, vote, reason?} records it. The JSON has no user id, QQ id, group id or nickname.
 */
async function feedback(request: Request, url: URL, host: string, sql: EdgeChatDeps['sql'], who: EdgeViewer, voter: string, now: () => number, traces?: TraceTarget, waitUntil?: EdgeHttpDeps['waitUntil']): Promise<Response> {
  try {
    if (request.method === 'GET') {
      const raw = url.searchParams.get('turns') ?? '';
      return reply(200, { items: await myVotes(sql, voter, raw.split(',').filter(Boolean)) });
    }
    if (request.method !== 'POST') return reply(405, { error: 'method not allowed' });
    if (!edgeCsrfOk(request, host)) return reply(403, { error: '请求来源不合法' });
    let body: unknown;
    try { body = await readJson(request); } catch { return reply(400, { error: '请求格式不正确' }); }
    const vote = parseVote(body);
    if (!vote) return reply(400, { error: '请求格式不正确' });
    const result: VoteResult = await castVote(sql, { voter, viewer: 'userId' in who ? 'account' : 'guest', ...('userId' in who ? { userId: who.userId } : {}) }, vote, new Date(now()).toISOString());
    if (result.status === 'unknown_turn') return reply(404, { error: '找不到这条回答' });
    // The vote as a Langfuse score on the turn's trace; a refused change leaves the earlier score.
    if (result.status === 'ok' && traces) {
      const scored = traces.traceId(WEB_TURN_KIND, vote.turnId).then(traceId => traces.score({
        traceId, voter, name: 'user_feedback', value: result.feedback.vote, ...(result.feedback.reason ? { comment: result.feedback.reason } : {}),
        timestamp: result.turnAt ?? new Date(now()).toISOString(), metadata: { source: 'web', viewer: 'userId' in who ? 'account' : 'guest' },
      })).catch(() => {});
      // With waitUntil the exporter keeps the request alive after the reply.
      if (!waitUntil) await scored;
    }
    if (result.status === 'locked') return reply(409, { error: '已经改过一次了', code: 'locked', ...result.feedback });
    return reply(200, result.feedback);
  } catch {
    return reply(503, { error: '反馈暂时不可用' });
  }
}

export const CHAT_ERROR: Record<string, { status: number; error: string }> = {
  invalid: { status: 400, error: '消息为空或超过 2000 字' },
  not_found: { status: 404, error: '找不到这个对话' },
  quota: { status: 429, error: '' },
  busy: { status: 429, error: '夹夹还在回答上一句，可以点停止后马上问' },
  aborted: { status: 499, error: '已取消' },
  timeout: { status: 504, error: '想太久了，这次没有答完。' },
  failed: { status: 502, error: '夹夹暂时没有回答，请稍后再试' },
};

/**
 * #1331: the stop button. The browser aborts its request, which aborts the turn when the Worker is still serving it;
 * this call is the other half. It frees the asker's lock at once (the turn's next heartbeat finds it gone and stops)
 * and records the turn as aborted when no log was written yet, which is the case when the request itself was lost.
 */
/** A browser-made turn id: a UUID. Long enough that nobody guesses another asker's. */
const TURN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const validTurnId = (v: unknown): v is string => typeof v === 'string' && TURN_ID.test(v);

async function stop(request: Request, env: EdgeEnv, deps: EdgeHttpDeps, host: string, sql: EdgeChatDeps['sql'], who: EdgeViewer, now: () => number): Promise<Response> {
  if (request.method !== 'POST') return reply(405, { error: 'method not allowed' });
  if (!edgeCsrfOk(request, host)) return reply(403, { error: '请求来源不合法' });
  // The turn id is the browser's own random id for that question, so a visitor behind the same IP cannot stop yours.
  let turnId: unknown;
  try { turnId = ((await readJson(request)) as { turnId?: unknown } | null)?.turnId; } catch { return reply(400, { error: '请求格式不正确' }); }
  // An account's holder is theirs alone, so it may stop without an id (after a refresh the browser no longer has it).
  // A visitor's holder is shared per IP: no id, no stop.
  if (turnId === undefined ? 'guestKey' in who : !validTurnId(turnId)) return reply(400, { error: '请求格式不正确' });
  let held: Awaited<ReturnType<typeof stopLock>>;
  try { held = await stopLock(sql, holderOf(who), turnId as string | undefined, now()); } catch { return reply(503, { error: '暂时没能停止，请稍后再试' }); }
  if (held?.turnId && held.startedAt) {
    const turnLog = deps.turnLog ?? (env.AGENT_LOG_BUCKET ? r2TurnLog(env.AGENT_LOG_BUCKET) : undefined);
    // Same id and start time as the turn, so the request's own, fuller log replaces this object under the same key.
    const log: TurnLog = {
      v: 1, id: held.turnId, at: held.startedAt, ms: Math.max(0, now() - Date.parse(held.startedAt)),
      viewer: 'guestKey' in who ? { kind: 'guest', key: who.guestKey } : { kind: 'account', userId: who.userId },
      target: 'guestKey' in who ? 'guest' : 'web', fromSearch: false, question: '', prompt: '', context: '', status: 'aborted', retrieved: 0, brief: true,
    };
    await writeTurnLog(turnLog, log, sql, { target: tracesOf(env, deps), waitUntil: deps.waitUntil });
  }
  return reply(200, { ok: true, stopped: !!held });
}

async function chat(request: Request, env: EdgeEnv, deps: EdgeHttpDeps, host: string, sql: EdgeChatDeps['sql'], who: EdgeViewer, guest: boolean, limits: ReturnType<typeof edgeLimits>, now: () => number): Promise<Response> {
  if (request.method !== 'POST') return reply(405, { error: 'method not allowed' });
  if (!edgeCsrfOk(request, host)) return reply(403, { error: '请求来源不合法' });
  if (guest && cookie(request, GUEST_COOKIE) === '1') return reply(401, { error: '登录后可以继续问夹夹', code: 'login' });
  let body: any;
  try { body = await readJson(request); } catch { return reply(400, { error: '请求格式不正确' }); }
  if (!body || typeof body.message !== 'string' || (body.threadId !== undefined && typeof body.threadId !== 'string')) return reply(400, { error: '请求格式不正确' });
  if (body.turnId !== undefined && !validTurnId(body.turnId)) return reply(400, { error: '请求格式不正确' });
  if (guest && body.threadId !== undefined) return reply(401, { error: '登录后可以接着问', code: 'login' });
  const ask = deps.ask ?? configuredAsk(env, deps.fetch, githubRepoStore(sql));
  const visitorScope = env.WEB_AGENT_VISITOR_SCOPE === 'all' ? 'all' as const : 'featured' as const;
  let opened = false;
  let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  let streamResponse: Response | undefined;
  let tail = Promise.resolve();
  let resolveResponse!: (res: Response) => void;
  let settledResponse = false;
  const finishResponse = (res: Response) => {
    if (settledResponse) return;
    settledResponse = true;
    resolveResponse(res);
  };
  const responseReady = new Promise<Response>(resolve => { resolveResponse = resolve; });
  const enc = new TextEncoder();
  const spent = (): Record<string, string> => guest ? { 'set-cookie': guestCookie() } : {};
  // Open the stream on the first event so pre-stream refusals stay JSON, and resolve chat() immediately
  // so headers and events flush live while edgeChat() continues. Writes stay in order.
  const event = (name: string, data: unknown) => {
    if (!opened) {
      opened = true;
      const pair = new TransformStream<Uint8Array, Uint8Array>();
      writer = pair.writable.getWriter();
      streamResponse = new Response(pair.readable, {
        status: 200,
        headers: { ...spent(), 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' },
      });
      finishResponse(streamResponse);
    }
    const bytes = enc.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    tail = tail.then(() => writer!.write(bytes)).catch(() => {});
    return tail;
  };
  const work = (async () => {
    const turnLog = deps.turnLog ?? (env.AGENT_LOG_BUCKET ? r2TurnLog(env.AGENT_LOG_BUCKET) : undefined);
    const traced = { target: tracesOf(env, deps), waitUntil: deps.waitUntil };
    try {
      const result = await edgeChat(who, body.message, {
        delta: text => { void event('delta', { text }); },
        replace: text => { void event('replace', { text }); },
        status: phase => { void event('status', { phase }); },
        tool: call => { void event('tool', call); },
      }, request.signal, {
        sql, ask, limits, now, visitorScope, qqMemory: qqMemoryOf(deps, sql), profileFor: webProfile(env, sql, now), ...(body.turnId ? { turnId: body.turnId } : {}), ...(deps.cards ? { cards: true } : {}),
      }, body.context, body.threadId, body.sources);
      const logged = 'log' in result ? result.log : undefined;
      if (!opened && result.status !== 'ok') {
        await writeTurnLog(turnLog, logged, sql, traced);
        const mapped = CHAT_ERROR[result.status];
        const error = result.status === 'quota' ? (guest ? '今天的免费提问已经用完了，登录后可以继续问' : '今天的网页夹夹次数已用完，明天再来') : mapped.error;
        const cookieHeader = result.status === 'aborted' || result.status === 'failed' || result.status === 'timeout' ? spent() : {};
        finishResponse(reply(mapped.status, { error, code: guest && result.status === 'quota' ? 'login' : result.status }, cookieHeader));
        return;
      }
      if (result.status === 'ok') {
        const remaining = guest ? 0 : await quotaRemaining(sql, who, limits, now());
        event('done', { text: result.text, remaining, ...(result.threadId ? { threadId: result.threadId } : {}), retrieved: result.retrieved, ...('fixed' in result && result.fixed ? { fixed: true } : { turnId: result.turnId }), ...(result.cited ? { cited: result.cited } : {}) });
        if (result.threadId && !guest && 'userId' in who) {
          try { await markRead(sql, who.userId, result.threadId, result.at); } catch { /* the answer was delivered */ }
        }
      } else {
        event('error', { code: result.status, ...('retrieved' in result && typeof result.retrieved === 'number' ? { retrieved: result.retrieved } : {}) });
      }
      // The log is written before the stream closes, so the Worker is still running when it lands.
      tail = tail.then(() => writeTurnLog(turnLog, logged, sql, traced)).catch(() => {}).then(() => writer?.close()).catch(() => {});
      await tail;
    } catch {
      if (!opened) {
        finishResponse(reply(CHAT_ERROR.failed.status, { error: CHAT_ERROR.failed.error, code: 'failed' }));
      } else {
        event('error', { code: 'failed' });
        tail = tail.then(() => writer?.close()).catch(() => {});
        await tail;
      }
    }
  })();
  deps.waitUntil?.(work);
  return responseReady;
}

async function threads(request: Request, url: URL, host: string, sql: EdgeChatDeps['sql'], who: EdgeViewer, guest: boolean, member: boolean, memory: QqMemory, now: () => number): Promise<Response> {
  const m = THREAD.exec(url.pathname);
  if (guest || !m || !('userId' in who)) return reply(guest ? 401 : 404, { error: guest ? '请先登录' : 'not found' });
  const all = m[1] === 'delete-all' && !m[2];
  const id = all ? undefined : m[1];
  const action = all ? 'delete' : m[2];
  if (request.method !== (action ? 'POST' : 'GET')) return reply(405, { error: 'method not allowed' });
  if (action && !edgeCsrfOk(request, host)) return reply(403, { error: '请求来源不合法' });
  const keys = [...url.searchParams.keys()];
  const page = Number(url.searchParams.get('page') ?? 1);
  if (id || all ? keys.length > 0 : keys.some(k => k !== 'page') || url.searchParams.getAll('page').length > 1 || !Number.isSafeInteger(page) || page < 1 || page > 10000) return reply(400, { error: '参数无效' });
  if (id !== undefined && id !== QQ_THREAD && !validWebId(id)) return reply(404, { error: '找不到这个对话' });
  const userId = who.userId;
  try {
    const qqTurns = async () => member && who.qqId && memory.latest ? memory.latest(who.qqId) : [];
    if (all) return reply(200, { ok: true, deleted: await deleteThreads(sql, userId) });
    if (!id) {
      const qq = member && who.qqId ? qqSummary(await qqTurns()) : undefined;
      return reply(200, pageThreads(await listWebThreads(sql, userId), qq, page));
    }
    if (action === 'delete') {
      if (id === QQ_THREAD) return reply(400, { error: 'QQ 私聊是 QQ 里的记忆，不能在网页上删除' });
      if (!await deleteThreads(sql, userId, id)) return reply(404, { error: '找不到这个对话' });
      return reply(200, { ok: true, deleted: 1 });
    }
    if (action === 'read') {
      const at = new Date(now()).toISOString();
      if (!await markRead(sql, userId, id, at)) return reply(404, { error: '找不到这个对话' });
      return reply(200, { ok: true, lastReadAt: (await findWebThread(sql, userId, id))?.lastReadAt ?? at });
    }
    if (id === QQ_THREAD) {
      if (!member || !who.qqId) return reply(404, { error: '找不到这个对话' });
      const turns = await qqTurns();
      return reply(200, { thread: qqSummary(turns), turns: [...turns].reverse() });
    }
    const found = await findWebThread(sql, userId, id);
    if (!found) return reply(404, { error: '找不到这个对话' });
    return reply(200, { thread: found, turns: await webTurns(sql, userId, id) });
  } catch {
    return reply(503, { error: '对话暂时不可用' });
  }
}
