import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fakeD1 } from './fake-d1.js';
import { openMigratedDb } from './helpers/migrated-d1.js';

// #1391: the CopilotKit runtime path (/api/agent/ag-ui/copilotkit) refuses a caller exactly as /api/agent/chat does:
// same status, same body, same code, before any model run and before the runtime package is loaded.
// Synthetic accounts and addresses only; no model, no network.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-copilot-gate-'));
process.env.QQBOT_CONFIG_DIR = path.join(root, 'config');
const { handleWebAgent, webAgentGate } = await import('../src/web-agent/edge-http.js');
const { quotaDay } = await import('../src/web-agent/edge-quota.js');
const { USER_COOKIE } = await import('../src/accounts/auth-api.js');
const { handleCopilotRuntime, COPILOT_RUNTIME_PATH } = await import('../gateway/worker/copilot-runtime.js') as { handleCopilotRuntime: (r: Request, e: unknown, d?: unknown) => Promise<Response>; COPILOT_RUNTIME_PATH: string };
after(() => fs.rmSync(root, { recursive: true, force: true }));

const HOST = 'site.example';
const SECRET = 's'.repeat(43);
const NOW = Date.parse('2026-10-15T02:00:00Z');
const T = '2026-10-15T02:00:00.000Z';
const TOKEN = 'w'.repeat(43);

function open() {
  const db = openMigratedDb();
  db.prepare("INSERT INTO users(id, email, created_at, status) VALUES (?,?,?,'active')").run('user-1', 'a@example.org', T);
  db.prepare('INSERT INTO user_sessions VALUES (?,?,?,?,?)').run(crypto.createHash('sha256').update(TOKEN).digest('hex'), 'user-1', T, '2026-12-15T00:00:00.000Z', T);
  return { db, close: () => db.close() };
}
const env = (store: { db: DatabaseSync }, over: Record<string, unknown> = {}) => ({ DB: fakeD1(store.db), ALLOWED_HOSTS: HOST, ACCOUNT_SECRET: SECRET, WEB_AGENT_AT_EDGE: '1', COPILOTKIT_AT_EDGE: '1', WEB_AGENT_GUEST_IP_DAILY: '1', ...over });
const post = (p: string, headers: Record<string, string>, body: unknown) => new Request(`https://${HOST}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const chat = (headers: Record<string, string> = {}) => post('/api/agent/chat', headers, { message: '缓存怎么做？' });
const run = (headers: Record<string, string> = {}, extra: unknown[] = []) => post(`${COPILOT_RUNTIME_PATH}/agent/default/run`, headers, { threadId: 'c1', runId: 'r1', messages: [...extra, { id: 'u1', role: 'user', content: '缓存怎么做？' }], tools: [], context: [], state: {}, forwardedProps: {} });
const shape = async (res: Response) => ({ status: res.status, body: await res.text(), retryAfter: res.headers.get('retry-after') });
const deps = { now: () => NOW };
const never = async () => { throw new Error('the model must not run'); };

test('closed (no secret): 503 with the same body', async () => {
  const store = open();
  const e = env(store, { ACCOUNT_SECRET: '' });
  assert.deepEqual(await shape(await handleCopilotRuntime(run(), e, deps)), await shape(await handleWebAgent(chat(), e, { ...deps, ask: never })));
  store.close();
});

test('cross-site POST: 403 with the same body', async () => {
  const store = open();
  const h = { 'sec-fetch-site': 'cross-site', cookie: `${USER_COOKIE}=${TOKEN}` };
  const got = await shape(await handleCopilotRuntime(run(h), env(store), deps));
  assert.equal(got.status, 403);
  assert.deepEqual(got, await shape(await handleWebAgent(chat(h), env(store), { ...deps, ask: never })));
  store.close();
});

test('rate limit: 429 with retry-after, before D1 is read for the quota', async () => {
  const store = open();
  const e = env(store, { AUTH_LIMIT: { limit: async () => ({ success: false }) } });
  const h = { cookie: `${USER_COOKIE}=${TOKEN}` };
  const got = await shape(await handleCopilotRuntime(run(h), e, deps));
  assert.equal(got.status, 429);
  assert.equal(got.retryAfter, '60');
  assert.deepEqual(got, await shape(await handleWebAgent(chat(h), e, { ...deps, ask: never })));
  store.close();
});

test('an account whose quota is spent: 429 quota, as in chat', async () => {
  const store = open();
  store.db.prepare("INSERT INTO rate_counters(namespace, subject, window, count, meta, expires_at) VALUES ('web_agent', ?, ?, ?, NULL, ?)").run('user-1', quotaDay(NOW), 20, NOW + 86_400_000);
  const h = { cookie: `${USER_COOKIE}=${TOKEN}` };
  const got = await shape(await handleCopilotRuntime(run(h), env(store), deps));
  assert.equal(got.status, 429);
  assert.equal(JSON.parse(got.body).code, 'quota');
  assert.deepEqual(got, await shape(await handleWebAgent(chat(h), env(store), { ...deps, ask: never })));
  store.close();
});

test('a guest: the spent cookie asks for login; the free question used up asks for login; a follow-up asks for login', async () => {
  const store = open();
  const ip = { 'x-real-ip': '198.51.100.8' };
  // Cookie says the free question is spent.
  const spent = { ...ip, cookie: 'qb_guest=1' };
  const a = await shape(await handleCopilotRuntime(run(spent), env(store), deps));
  assert.equal(a.status, 401);
  assert.deepEqual(a, await shape(await handleWebAgent(chat(spent), env(store), { ...deps, ask: never })));
  // The same address already used its free question (cookie dropped): 429 with code login.
  const first = await handleWebAgent(chat(ip), env(store), { ...deps, ask: async () => ({ text: '第一次免费回答' }) });
  assert.equal(first.status, 200);
  await first.text();
  const b = await shape(await handleCopilotRuntime(run(ip), env(store), deps));
  assert.equal(b.status, 429);
  assert.equal(JSON.parse(b.body).code, 'login');
  assert.deepEqual(b, await shape(await handleWebAgent(chat(ip), env(store), { ...deps, ask: never })));
  // A follow-up in an existing conversation is a login prompt for a guest, like a chat with a threadId.
  const other = { 'x-real-ip': '198.51.100.9' };
  const c = await shape(await handleCopilotRuntime(run(other, [{ id: 'a0', role: 'assistant', content: '上一答' }]), env(store), deps));
  assert.equal(c.status, 401);
  assert.equal(JSON.parse(c.body).code, 'login');
  store.close();
});

test('an account with quota left passes the gate; only a run reads the quota; a guest gets the spent cookie to set', async () => {
  const store = open();
  const account = await webAgentGate(new Request(`https://${HOST}${COPILOT_RUNTIME_PATH}/agent/default/run`, { method: 'POST', headers: { cookie: `${USER_COOKIE}=${TOKEN}` } }), env(store) as never, true, deps);
  assert.ok(!(account instanceof Response));
  assert.deepEqual(account, { who: { userId: 'user-1' }, guest: false });
  // Spent quota still lets the page ask what the runtime is and read a thread.
  store.db.prepare("INSERT INTO rate_counters(namespace, subject, window, count, meta, expires_at) VALUES ('web_agent', ?, ?, ?, NULL, ?)").run('user-1', quotaDay(NOW), 20, NOW + 86_400_000);
  const info = await webAgentGate(new Request(`https://${HOST}${COPILOT_RUNTIME_PATH}/info`, { headers: { cookie: `${USER_COOKIE}=${TOKEN}` } }), env(store) as never, false, deps);
  assert.ok(!(info instanceof Response));
  const guest = await webAgentGate(new Request(`https://${HOST}${COPILOT_RUNTIME_PATH}/agent/default/run`, { method: 'POST', headers: { 'x-real-ip': '198.51.100.30' } }), env(store) as never, true, deps);
  assert.ok(!(guest instanceof Response));
  assert.equal(guest.guest, true);
  assert.match(guest.spentCookie ?? '', /^qb_guest=1; HttpOnly; SameSite=Lax; Path=\/; Max-Age=31536000; Secure$/);
  // Another host is not ours.
  const wrong = await webAgentGate(new Request(`https://other.example${COPILOT_RUNTIME_PATH}/info`), env(store) as never, false, deps);
  assert.equal((wrong as Response).status, 404);
  store.close();
});
