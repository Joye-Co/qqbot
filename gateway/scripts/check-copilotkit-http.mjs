// #1391: the CopilotKit runtime (/api/agent/ag-ui/copilotkit) over Node 24 loopback HTTP + in-memory
// node:sqlite built from the real migrations. Synthetic config and accounts, zero wrangler/workerd
// invocation, zero outbound network fetches.
// Usage: node scripts/check-copilotkit-http.mjs   (from gateway/)
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { root, startLocalHttpServer } from './local-http.mjs';

const T = '2026-10-01T00:00:00.000Z';
const token = (c) => c.repeat(43);
const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
const A = token('a');
const B = token('b');

// Wrap the gateway handler to record any outbound fetch calls (read back from /__outbound).
// The AG-UI endpoint is the real one (src/web-agent/agui.ts), invoked in-process.
const entry = `
import worker from ${JSON.stringify(path.join(root, 'worker/index.js'))};
const seen = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => { const u = new URL(typeof input === 'string' ? input : input.url ?? String(input)); seen.push(u.pathname); return realFetch(input, init); };
export default {
  ...worker,
  async fetch(request, env, ctx) {
    if (new URL(request.url).pathname === '/__outbound') return Response.json(seen);
    return worker.fetch(request, env, ctx);
  },
};
`;

const server = await startLocalHttpServer({
  name: 'copilotkit-local-check',
  entry,
  vars: {
    ALLOWED_HOSTS: '127.0.0.1',
    MCP_ENABLED: '1',
    MCP_CLIENT_HASH_KEY: 'synthetic-local-check-key-never-used-in-production',
    ACCOUNT_SECRET: 'synthetic-local-check-account-secret-never-in-production',
    COPILOTKIT_AT_EDGE: '1',
    WEB_AGENT_GUEST_IP_DAILY: '5',
  },
  minuteLimit: 1000,
  seed: [
    `INSERT INTO users(id, email, created_at, status) VALUES ('check-user-a', 'a@example.org', '${T}', 'active'), ('check-user-b', 'b@example.org', '${T}', 'active');`,
    `INSERT INTO user_sessions VALUES ('${hash(A)}', 'check-user-a', '${T}', '2099-01-01T00:00:00.000Z', '${T}'), ('${hash(B)}', 'check-user-b', '${T}', '2099-01-01T00:00:00.000Z', '${T}');`,
  ].join('\n'),
});

const base = `${server.base}/api/agent/ag-ui/copilotkit`;
const THREAD = '7c1f0e3a-52d1-4d8e-9a55-0b3b8b6f1c11';
const input = (question, extra = {}) => ({ threadId: THREAD, runId: crypto.randomUUID(), messages: [{ id: crypto.randomUUID(), role: 'user', content: question }], tools: [], context: [], state: {}, forwardedProps: {}, ...extra });
const post = (p, body, cookie) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
const events = async (res) => (await res.text()).split('\n\n').filter((b) => b.startsWith('data:')).map((b) => JSON.parse(b.slice(5)));

try {
  // The runtime answers its own /info over loopback HTTP.
  const info = await fetch(`${base}/info`);
  assert.equal(info.status, 200);
  assert.ok(Object.keys((await info.json()).agents).includes('default'));

  const connect = (cookie, threadId = THREAD) => post('/agent/default/connect', { threadId, runId: crypto.randomUUID(), messages: [], tools: [], context: [], state: {}, forwardedProps: {} }, cookie);

  // Signed-in account: run reaches the in-process AG-UI endpoint and ends (no model: RUN_ERROR), without any outbound fetch.
  const a1 = await post('/agent/default/run', input('缓存怎么做'), `qb_user=${A}`);
  assert.equal(a1.status, 200, await a1.clone().text());
  const first = await events(a1);
  assert.equal(first[0].type, 'RUN_STARTED');
  assert.ok(['RUN_ERROR', 'RUN_FINISHED'].includes(first.at(-1).type), JSON.stringify(first));

  // connect: unknown thread has empty history, and so does the same client id for another account.
  const mine = (await events(await connect(`qb_user=${A}`))).find((e) => e.type === 'MESSAGES_SNAPSHOT');
  assert.deepEqual(mine.messages, []);
  const other = (await events(await connect(`qb_user=${B}`))).find((e) => e.type === 'MESSAGES_SNAPSHOT');
  assert.deepEqual(other.messages, []);

  // Guest: spent cookie, then login prompt. Never a thread.
  const g1 = await post('/agent/default/run', input('访客问'));
  assert.equal(g1.status, 200);
  assert.match(g1.headers.get('set-cookie') ?? '', /qb_guest=1/);
  await g1.text();
  const g2 = await post('/agent/default/run', input('访客再问'), 'qb_guest=1');
  assert.equal(g2.status, 401);
  assert.equal((await g2.json()).code, 'login');

  // Nothing left the process: no outbound fetch to CopilotKit or to its own /api/agent/ag-ui.
  const outbound = await (await fetch(`${server.base}/__outbound`)).json();
  assert.deepEqual(outbound, []);
  console.log('copilotkit http ok: /info, run through the in-process AG-UI endpoint, connect snapshot, guest cookie and login, no outbound fetch at all');
} finally {
  await server.stop();
}
