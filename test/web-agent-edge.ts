import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { d1Sql, type SqlDb } from '../src/db/sql.js';
import { fakeD1 } from './fake-d1.js';
import { openMigratedDb } from './helpers/migrated-d1.js';

// #326: quota, the in-flight lock, FTS search and the SSE protocol, with no model and no remote D1.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-web-agent-edge-'));
process.env.QQBOT_CONFIG_DIR = path.join(root, 'config');
const { indexTurn, turnLogKey } = await import('../src/web-agent/turn-log.js');
const { LOCK_TTL_MS, STOPPED_AT, claimLock, releaseLock, renewLock, stopLock } = await import('../src/web-agent/edge-quota.js');
const { SEARCH_SQL, ftsTerm, searchCorpus } = await import('../src/web-agent/edge-search.js');
const { edgeChat } = await import('../src/web-agent/edge-chat.js');
const { configuredAsk, runAgentTurn } = await import('../src/web-agent/edge-ask.js');
const { contextCorpus, formatHits, sourceAppendix: edgeSourceAppendix, visibleHits } = await import('../src/web-agent/edge-search.js');
const { NO_KNOWLEDGE_MATCH, groundedSources, searchContextSources } = await import('../src/web-agent/grounding.js');
const { handleWebAgent } = await import('../src/web-agent/edge-http.js');
const { USER_COOKIE } = await import('../src/accounts/auth-api.js');
const worker = (await import('../gateway/worker/index.js')).default;
after(() => fs.rmSync(root, { recursive: true, force: true }));

const HOST = 'site.example';
const SECRET = 's'.repeat(43);
const NOW = Date.parse('2026-10-15T02:00:00Z');
const T = '2026-10-15T02:00:00.000Z';
const LIMITS = { dailyLimit: 20, guestDaily: 200, guestPerIpDaily: 1, timeoutMs: 60_000 };
const TITLE = '夹夹检索测试标题';

function open() {
  const db = openMigratedDb();
  db.prepare("INSERT INTO users(id, email, created_at, status) VALUES (?,?,?,'active')").run('user-1', 'a@example.org', T);
  db.prepare(`INSERT INTO entries (id, title, conclusion, points, type, as_of, may_expire, status, featured, created_at, updated_at) VALUES (?,?,?,'[]','method','2026-10-01',0,'published',1,?,?)`).run('entry0001', TITLE, '结论是用边缘全文索引', T, T);
  db.prepare('INSERT INTO entries_fts (entry_id, body) VALUES (?,?)').run('entry0001', `${TITLE}\n结论是用边缘全文索引`);
  db.prepare(`INSERT INTO entries (id, title, conclusion, points, type, as_of, may_expire, status, featured, created_at, updated_at) VALUES (?,?,?,'[]','method','2026-10-01',0,'published',0,?,?)`).run('entry0002', '只有登录能看见的标题', '访客检索不到这一条。', T, T);
  db.prepare('INSERT INTO entries_fts (entry_id, body) VALUES (?,?)').run('entry0002', '只有登录能看见的标题\n访客检索不到这一条。');
  db.prepare('INSERT INTO public_qa (id, question, answer, asked_on, url, visitor) VALUES (?,?,?,?,?,1)').run('qa00000001', `${TITLE}怎么做`, '公开问答里的答案正文', '2026-10-01', '/qa/qa00000001');
  db.prepare('INSERT INTO public_qa_fts (qa_id, body) VALUES (?,?)').run('qa00000001', `${TITLE}怎么做\n公开问答里的答案正文`);
  const sql = d1Sql(fakeD1(db));
  return { store: { db, close: () => db.close() }, sql };
}

const emit = { delta() {}, replace() {}, status() {} };
const askText = (text: string) => async () => ({ text });

test('trigram search finds the published row, a two-character term does not search, and the SQL has no LIKE', async () => {
  const { store, sql } = open();
  assert.equal(ftsTerm('夹夹'), undefined);
  assert.equal(ftsTerm(TITLE), TITLE);
  const found = await searchCorpus(sql, TITLE, 'all');
  assert.equal(found.entries[0]?.id, 'entry0001');
  assert.equal(found.qa[0]?.id, 'qa00000001');
  assert.deepEqual(await searchCorpus(sql, '夹夹', 'all'), { entries: [], qa: [] });
  const visitor = await searchCorpus(sql, '只有登录能看见的标题', 'featured');
  assert.deepEqual(visitor.entries, []);
  const account = await searchCorpus(sql, '只有登录能看见的标题', 'all');
  assert.equal(account.entries[0]?.id, 'entry0002');
  assert.doesNotMatch(SEARCH_SQL.entries, /\blike\b/i);
  assert.doesNotMatch(SEARCH_SQL.qa, /\blike\b/i);
  store.close();
});

test('quota, the versioned lock, an aborted turn, and internal-role text', async () => {
  const { store, sql } = open();
  const user = { userId: 'user-1' };
  const once = { ...LIMITS, dailyLimit: 1 };
  assert.equal((await edgeChat(user, TITLE, emit, new AbortController().signal, { sql, ask: askText('根据资料，结论是用边缘全文索引'), limits: once, now: () => NOW })).status, 'ok');
  assert.equal((await edgeChat(user, TITLE, emit, new AbortController().signal, { sql, ask: askText('第二次'), limits: once, now: () => NOW })).status, 'quota');

  const guest = { guestKey: 'ab'.repeat(32) };
  assert.equal((await edgeChat(guest, '访客的问题正文', emit, new AbortController().signal, { sql, ask: askText('访客回答'), limits: LIMITS, now: () => NOW })).status, 'ok');
  assert.equal((await edgeChat(guest, '访客再问一次', emit, new AbortController().signal, { sql, ask: askText('不会发生'), limits: LIMITS, now: () => NOW })).status, 'quota');

  const held = await claimLock(sql, 'u:user-2', NOW, 60_000);
  assert.equal(held, 1);
  store.db.prepare("INSERT INTO users(id, email, created_at, status) VALUES (?,?,?,'active')").run('user-2', 'b@example.org', T);
  const before = store.db.prepare("SELECT count FROM rate_counters WHERE namespace='web_agent' AND subject=?").get('user-2') as { count: number } | undefined;
  assert.equal((await edgeChat({ userId: 'user-2' }, TITLE, emit, new AbortController().signal, { sql, ask: askText('不会发生'), limits: LIMITS, now: () => NOW })).status, 'busy');
  const after = store.db.prepare("SELECT count FROM rate_counters WHERE namespace='web_agent' AND subject=?").get('user-2') as { count: number } | undefined;
  assert.equal(after?.count ?? 0, before?.count ?? 0);
  const renewed = await claimLock(sql, 'u:user-2', NOW + 120_000, 60_000);
  assert.equal(renewed, 2);
  await releaseLock(sql, 'u:user-2', 1);
  assert.equal((store.db.prepare('SELECT version FROM web_agent_locks WHERE holder=?').get('u:user-2') as { version: number }).version, 2);
  await releaseLock(sql, 'u:user-2', 2);

  const ac = new AbortController();
  const aborted = await edgeChat(user, '中断这一轮的问题', emit, ac.signal, {
    sql, limits: { ...LIMITS, dailyLimit: 5 }, now: () => NOW,
    ask: async () => { ac.abort(); return { text: '已经中断' }; },
  });
  assert.equal(aborted.status, 'aborted');
  assert.equal((store.db.prepare("SELECT count FROM rate_counters WHERE namespace='web_agent' AND subject=? AND window=?").get('user-1', '2026-10-15') as { count: number }).count >= 2, true);

  const hidden = await edgeChat({ userId: 'user-2' }, '内部角色不该出现', emit, new AbortController().signal, {
    sql, ask: askText('主助手会转交。结论是可以公开说。'), limits: LIMITS, now: () => NOW,
  });
  assert.equal(hidden.status, 'ok');
  if (hidden.status === 'ok') {
    assert.doesNotMatch(hidden.text, /主助手/);
    assert.match(hidden.text, /可以公开说/);
  }
  store.close();
});

test('the Worker turn appends the answer-length note after the question and the retrieval block (#1332)', async () => {
  const { store, sql } = open();
  const asked: string[] = [];
  const ask = async (input: { question: string }) => { asked.push(input.question); return { text: '答' }; };
  const deps = { sql, ask, limits: LIMITS, now: () => NOW };
  await edgeChat({ userId: 'user-1' }, '什么是缓存', emit, new AbortController().signal, deps);
  await edgeChat({ userId: 'user-1' }, '请详细展开缓存', emit, new AbortController().signal, deps);
  assert.match(asked[0], /什么是缓存[\s\S]*【回答篇幅】先给结论/);
  assert.match(asked[1], /请详细展开缓存[\s\S]*【回答篇幅】这个问题需要展开/);
  assert.ok(asked[0].trimEnd().endsWith('以内；用户要详细版时再展开。'));
  store.close();
});

test('a faux tool call reads the entry through FTS and the answer can cite it', async () => {
  const { store, sql } = open();
  const faux = createFauxCore({ models: [{ id: 'scripted' }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('public_knowledge_search', { query: TITLE }), { stopReason: 'toolUse' }),
    () => fauxAssistantMessage(fauxText('根据资料，结论是用边缘全文索引')),
  ]);
  let searched = '';
  const result = await runAgentTurn({
    streamFn: faux.streamSimple,
    model: faux.getModel() as any,
    question: TITLE,
    context: '',
    signal: new AbortController().signal,
    search: async query => {
      searched = query;
      return formatHits(visibleHits(query, await searchCorpus(sql, query, 'all'))) || '（知识库里没有匹配的公开内容）';
    },
    hooks: { onText() {}, onStatus() {} },
  });
  assert.equal(searched, TITLE);
  assert.match(result.text, /边缘全文索引/);
  const asked = await edgeChat({ userId: 'user-1' }, TITLE, emit, new AbortController().signal, {
    sql, limits: LIMITS, now: () => NOW,
    ask: async input => ({ text: `根据资料，结论是用边缘全文索引。${await input.search(TITLE)}` }),
  });
  assert.equal(asked.status, 'ok');
  if (asked.status === 'ok') {
    assert.match(asked.text, /\/entries\?id=entry0001/);
    assert.doesNotMatch(JSON.stringify(asked), /nickname|@example/);
  }
  let called = false;
  const idle = configuredAsk({}, (async () => { called = true; return new Response(''); }) as typeof fetch);
  const empty = await idle({ question: TITLE, context: '', signal: new AbortController().signal, search: async () => '', hooks: { onText() {}, onStatus() {} } });
  assert.equal(empty.text, '');
  assert.equal(called, false);
  store.close();
});

test('configuredAsk calls direct DeepSeek with Authorization Bearer key and never leaks the key', async () => {
  const apiKey = 'sk-deepseek-synthetic-0123456789';
  const seen: { url: string; headers: Headers }[] = [];
  const sse = [
    'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"deepseek-flash","choices":[{"index":0,"delta":{"role":"assistant","content":"直连已通"},"finish_reason":null}]}',
    'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"deepseek-flash","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
    'data: [DONE]',
    '',
  ].join('\n\n');
  const fake = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    seen.push({ url, headers: new Headers(init?.headers) });
    return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
  const ask = configuredAsk({ DEEPSEEK_API_KEY: apiKey }, fake);
  const result = await ask({ question: '直连测试', context: '', signal: new AbortController().signal, search: async () => '', hooks: { onText() {}, onStatus() {} } });
  assert.equal(seen.length, 1);
  const [call] = seen;
  assert.match(call.url, /^https:\/\/api\.deepseek\.com\//);
  assert.equal(call.headers.get('authorization'), `Bearer ${apiKey}`);
  assert.doesNotMatch(call.url, new RegExp(apiKey));
  assert.doesNotMatch(JSON.stringify(result), new RegExp(apiKey));
  assert.equal(result.text, '直连已通');
});

function agentEnv(db: DatabaseSync, over: Record<string, unknown> = {}) {
  return { DB: fakeD1(db), ALLOWED_HOSTS: HOST, ACCOUNT_SECRET: SECRET, WEB_AGENT_AT_EDGE: '1', WEB_AGENT_GUEST_IP_DAILY: '1', ...over };
}

test('guest chat streams done and sets the cookie; the second request asks for login', async () => {
  const { store } = open();
  const env = agentEnv(store.db);
  const ask = async () => ({ text: '第一次免费回答' });
  const first = await handleWebAgent(new Request(`https://${HOST}/api/agent/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.8' }, body: JSON.stringify({ message: '访客问夹夹' }),
  }), env, { now: () => NOW, ask });
  assert.equal(first.status, 200);
  assert.match(first.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.match(first.headers.get('set-cookie') ?? '', /qb_guest=1/);
  const body = await first.text();
  assert.match(body, /event: done/);
  assert.match(body, /第一次免费回答/);
  const again = await handleWebAgent(new Request(`https://${HOST}/api/agent/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: 'qb_guest=1', 'x-real-ip': '198.51.100.8' }, body: JSON.stringify({ message: '再问一次' }),
  }), env, { now: () => NOW, ask });
  assert.equal(again.status, 401);
  assert.equal((await again.json() as { code: string }).code, 'login');
  const quota = await handleWebAgent(new Request(`https://${HOST}/api/agent/quota`, { headers: { 'x-real-ip': '198.51.100.9' } }), env, { now: () => NOW, ask });
  assert.deepEqual(await quota.json(), { tier: 'guest', limit: 1, remaining: 1 });
  const csrf = await handleWebAgent(new Request(`https://${HOST}/api/agent/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }, body: JSON.stringify({ message: '跨站' }),
  }), env, { now: () => NOW, ask });
  assert.equal(csrf.status, 403);
  store.close();
});

test('every turn after quota is logged whole to the bucket: guests too, with the model trace and no IP (#541)', async () => {
  const { store } = open();
  const puts: { key: string; body: string; type?: string }[] = [];
  const bucket = { async put(key: string, body: string, opts?: { httpMetadata?: { contentType?: string } }) { puts.push({ key, body, type: opts?.httpMetadata?.contentType }); } };
  const env = agentEnv(store.db, { AGENT_LOG_BUCKET: bucket });
  const faux = createFauxCore({ models: [{ id: 'scripted' }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('public_knowledge_search', { query: TITLE }), { stopReason: 'toolUse' }),
    () => fauxAssistantMessage(fauxText('根据资料，结论是用边缘全文索引')),
  ]);
  const ask = (input: Parameters<typeof runAgentTurn>[0] extends infer O ? Omit<O & object, 'streamFn' | 'model'> : never) =>
    runAgentTurn({ ...input, streamFn: faux.streamSimple, model: faux.getModel() as any });
  const res = await handleWebAgent(new Request(`https://${HOST}/api/agent/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.20' }, body: JSON.stringify({ message: TITLE }),
  }), env, { now: () => NOW, ask });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /event: done/);
  assert.equal(puts.length, 1);
  const [put] = puts;
  assert.match(put.key, /^web-agent\/2026-10-15\/2026-10-15T02:00:00\.000Z-[0-9a-f-]{36}\.json$/);
  assert.equal(put.type, 'application/json');
  const log = JSON.parse(put.body);
  assert.equal(log.v, 1);
  assert.equal(log.status, 'ok');
  assert.equal(log.target, 'guest');
  assert.equal(log.viewer.kind, 'guest');
  assert.match(log.viewer.key, /^[0-9a-f]+$/);
  assert.doesNotMatch(put.body, /198\.51\.100\.20/);
  assert.equal(log.question, TITLE);
  assert.match(log.answer, /结论是用边缘全文索引/);
  assert.equal(log.trace.model, 'scripted');
  assert.ok(log.trace.system.length > 0);
  const roles = log.trace.messages.map((m: { role: string }) => m.role);
  assert.deepEqual(roles, ['system', 'user', 'assistant', 'toolResult', 'assistant']);
  assert.match(JSON.stringify(log.trace.messages[3]), /结论是用边缘全文索引/);
  // The D1 index row points at the object and carries only what evals filter on.
  const row = store.db.prepare('SELECT * FROM web_agent_turns').get() as Record<string, unknown>;
  assert.equal(row.id, log.id);
  assert.equal(row.r2_key, put.key);
  assert.equal(row.day, '2026-10-15');
  assert.equal(row.status, 'ok');
  assert.equal(row.viewer, 'guest');
  assert.equal(row.model, 'scripted');
  assert.equal(row.tool_calls, 1);
  assert.equal(Object.values(row).some(v => typeof v === 'string' && v.includes(TITLE)), false);

  // A turn that fails after quota is logged too; a refusal before quota is not.
  const failed = await handleWebAgent(new Request(`https://${HOST}/api/agent/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.21' }, body: JSON.stringify({ message: '没有回答的问题' }),
  }), env, { now: () => NOW, ask: async () => ({ text: '' }) });
  assert.equal(failed.status, 502);
  assert.equal(puts.length, 2);
  assert.equal(JSON.parse(puts[1].body).status, 'failed');
  assert.deepEqual(store.db.prepare('SELECT status FROM web_agent_turns ORDER BY status').all().map(r => (r as { status: string }).status), ['failed', 'ok']);
  const refused = await handleWebAgent(new Request(`https://${HOST}/api/agent/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.21' }, body: JSON.stringify({ message: '额度用完了' }),
  }), env, { now: () => NOW, ask: askText('不会发生') });
  assert.equal(refused.status, 429);
  assert.equal(puts.length, 2);

  // A broken bucket does not change the reply.
  const broken = agentEnv(store.db, { AGENT_LOG_BUCKET: { async put() { throw new Error('r2 down'); } } });
  const quiet = console.error;
  console.error = () => {};
  try {
    const ok = await handleWebAgent(new Request(`https://${HOST}/api/agent/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.22' }, body: JSON.stringify({ message: '桶坏了也要回答' }),
    }), broken, { now: () => NOW, ask: askText('照常回答') });
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /照常回答/);
    // No object, no index row.
    assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM web_agent_turns').get() as { n: number }).n, 2);
  } finally { console.error = quiet; }
  store.close();
});

test('an account session gets a thread, and WEB_AGENT_AT_EDGE does not proxy', async () => {
  const { store } = open();
  const token = 'w'.repeat(43);
  store.db.prepare('INSERT INTO user_sessions VALUES (?,?,?,?,?)').run(crypto.createHash('sha256').update(token).digest('hex'), 'user-1', T, '2099-01-01T00:00:00.000Z', T);
  const env = agentEnv(store.db, { WEB_AGENT_DAILY_LIMIT: '20' });
  const ask = async () => ({ text: '登录后的回答' });
  const res = await handleWebAgent(new Request(`https://${HOST}/api/agent/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: `${USER_COOKIE}=${token}`, 'x-real-ip': '198.51.100.10' },
    body: JSON.stringify({ message: TITLE }),
  }), env, { now: () => NOW, ask });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.text();
  assert.match(body, /event: done/);
  assert.match(body, /threadId/);
  const threads = await handleWebAgent(new Request(`https://${HOST}/api/agent/threads`, { headers: { cookie: `${USER_COOKIE}=${token}` } }), env, { now: () => NOW, ask });
  assert.equal(threads.status, 200);
  assert.equal((await threads.json() as { total: number }).total, 1);

  const routed = await worker.fetch(new Request(`https://${HOST}/api/agent/quota`), { ALLOWED_HOSTS: HOST, WEB_AGENT_AT_EDGE: '1', DB: fakeD1(store.db), ACCOUNT_SECRET: SECRET } as any);
  assert.equal(routed.status, 200);
  assert.equal((await routed.json() as { tier: string }).tier, 'guest');
  store.close();
});

test('#901: quota tells an account that QQ private chat is off, by the CLOUD_BINDING rule; a visitor is never told', async () => {
  const { store } = open();
  const token = 'w'.repeat(43);
  store.db.prepare('INSERT INTO user_sessions VALUES (?,?,?,?,?)').run(crypto.createHash('sha256').update(token).digest('hex'), 'user-1', T, '2099-01-01T00:00:00.000Z', T);
  const read = async (over: Record<string, unknown>, cookie?: string) => {
    const res = await handleWebAgent(new Request(`https://${HOST}/api/agent/quota`, { headers: { 'x-real-ip': '198.51.100.30', ...(cookie ? { cookie } : {}) } }), agentEnv(store.db, over), { now: () => NOW });
    return (await res.json() as { qqPrivateOff?: boolean }).qqPrivateOff;
  };
  const account = `${USER_COOKIE}=${token}`;
  assert.equal(await read({}, account), undefined, 'production without the switch: unchanged');
  assert.equal(await read({ ENVIRONMENT: 'staging' }, account), true, 'staging is on unless switched off');
  assert.equal(await read({ ENVIRONMENT: 'staging', CLOUD_BINDING: 'off' }, account), undefined);
  assert.equal(await read({ CLOUD_BINDING: 'on' }, account), true, 'production switched on');
  assert.equal(await read({ ENVIRONMENT: 'staging' }), undefined, 'a visitor has no QQ thread');
  store.close();
});

test('#1393: quota tells the panel the CopilotKit runtime is on, for an account and a visitor alike; off, nothing is added', async () => {
  const { store } = open();
  const token = 'c'.repeat(43);
  store.db.prepare('INSERT INTO user_sessions VALUES (?,?,?,?,?)').run(crypto.createHash('sha256').update(token).digest('hex'), 'user-1', T, '2099-01-01T00:00:00.000Z', T);
  const read = async (over: Record<string, unknown>, cookie?: string) => {
    const res = await handleWebAgent(new Request(`https://${HOST}/api/agent/quota`, { headers: { 'x-real-ip': '198.51.100.31', ...(cookie ? { cookie } : {}) } }), agentEnv(store.db, over), { now: () => NOW });
    return await res.json() as { copilotkit?: boolean; remaining: number };
  };
  const account = `${USER_COOKIE}=${token}`;
  assert.equal((await read({ COPILOTKIT_AT_EDGE: '1' }, account)).copilotkit, true);
  assert.equal((await read({ COPILOTKIT_AT_EDGE: '1' })).copilotkit, true, 'a visitor asks over the same transport');
  for (const value of [undefined, '0', 'true']) assert.ok(!('copilotkit' in await read({ COPILOTKIT_AT_EDGE: value }, account)), String(value));
  store.close();
});

test('#731: search results by id respect the scope, reach the question, and come back as `cited`', async () => {
  const { store, sql } = open();
  assert.deepEqual((await contextCorpus(sql, [{ kind: 'entry', id: 'entry0002' }, { kind: 'entry', id: 'entry0001' }, { kind: 'qa', id: 'qa00000001' }], 'all')).entries.map(e => e.id), ['entry0002', 'entry0001'], 'kept in the order given');
  const visitor = await contextCorpus(sql, [{ kind: 'entry', id: 'entry0002' }, { kind: 'qa', id: 'qa00000001' }], 'featured');
  assert.deepEqual([visitor.entries.map(e => e.id), visitor.qa.map(q => q.id)], [[], ['qa00000001']], 'a visitor never gets a non-featured entry');
  assert.doesNotMatch(SEARCH_SQL.entriesById + SEARCH_SQL.qaById, /\blike\b/i);

  let question = '';
  const asked = await edgeChat({ userId: 'user-1' }, '访客检索怎么做', emit, new AbortController().signal, {
    sql, limits: LIMITS, now: () => NOW,
    ask: async input => { question = input.question; return { text: '访客检索不到这一条。\n【引用】e:entry0002' }; },
  }, undefined, undefined, [{ kind: 'entry', id: 'entry0002' }]);
  assert.equal(asked.status, 'ok');
  if (asked.status !== 'ok') return;
  assert.match(question, /【e:entry0002】条目 DATA\n只有登录能看见的标题/);
  assert.deepEqual(asked.cited, [{ kind: 'entry', id: 'entry0002' }]);
  assert.match(asked.text, /\[只有登录能看见的标题\]\(\/entries\?id=entry0002\)/);

  const none = await edgeChat({ userId: 'user-1' }, '完全无关的问题内容', emit, new AbortController().signal, {
    sql, limits: LIMITS, now: () => NOW, ask: askText('一般性的回答。'),
  }, undefined, undefined, []);
  assert.equal(none.status, 'ok');
  if (none.status === 'ok') {
    assert.equal(none.text, `一般性的回答。\n\n${NO_KNOWLEDGE_MATCH}`);
    assert.deepEqual(none.cited, []);
  }

  const env = agentEnv(store.db);
  const res = await handleWebAgent(new Request(`https://${HOST}/api/agent/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.31' }, body: JSON.stringify({ message: '访客问夹夹', sources: [] }),
  }), env, { now: () => NOW, ask: async () => ({ text: '一般性的回答。' }) });
  assert.match(await res.text(), /event: done\ndata: \{[^\n]*"cited":\[\]\}/);
  store.close();
});

const { webAccess } = await import('../src/web-agent/edge-ask.js');

function scriptedTurn(calls: ReturnType<typeof fauxToolCall>[], web?: ReturnType<typeof webAccess>) {
  const core = createFauxCore({ models: [{ id: 'scripted', contextWindow: 128_000 }] });
  const tools: string[][] = [];
  core.setResponses([
    (context: { tools?: { name: string }[] }) => { tools.push((context.tools ?? []).map(t => t.name)); return fauxAssistantMessage(calls, { stopReason: 'toolUse' }); },
    fauxAssistantMessage(fauxText('好的')),
  ]);
  const statuses: string[] = [];
  const done = runAgentTurn({
    streamFn: core.streamSimple, model: core.getModel() as Parameters<typeof runAgentTurn>[0]['model'], question: '问', context: '', signal: new AbortController().signal,
    search: async () => '', hooks: { onText() {}, onStatus: p => statuses.push(p) }, web,
  });
  return { done, tools, statuses };
}

test('with a TinyFish key the edge turn offers web_search and web_fetch and runs them (#845)', async () => {
  const seen: { url: string; key: string | null; body?: string }[] = [];
  const fake = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, key: new Headers(init?.headers).get('x-api-key'), body: init?.body as string | undefined });
    return url.includes('search.tinyfish')
      ? Response.json({ results: [{ title: '新版本发布', url: 'https://example.com/a', snippet: '摘要' }] })
      : Response.json({ results: [{ title: '正文页', text: '全文内容' }] });
  }) as typeof fetch;
  const web = webAccess('tf-key-0123456789', fake);
  const turn = scriptedTurn([fauxToolCall('web_search', { query: '最新版本' }), fauxToolCall('web_fetch', { url: 'https://example.com/a' })], web);
  const result = await turn.done;
  assert.equal(result.text, '好的');
  assert.ok(turn.statuses.includes('search'));
  assert.equal(seen.length, 2);
  assert.match(seen[0].url, /^https:\/\/api\.search\.tinyfish\.ai\/\?query=/);
  assert.equal(seen[1].url, 'https://api.fetch.tinyfish.ai/');
  assert.deepEqual(seen.map(s => s.key), ['tf-key-0123456789', 'tf-key-0123456789']);
  const tool = JSON.stringify(result.trace?.messages);
  assert.match(tool, /新版本发布/);
  assert.match(tool, /全文内容/);
  assert.doesNotMatch(tool, /tf-key-0123456789/);
});

test('#1788: edge web_fetch posts ttl 0 for our sites and a one-hour ttl otherwise', async () => {
  const bodies: { urls: string[]; ttl: number }[] = [];
  const fake = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = String(init?.body ?? '');
    assert.equal(raw.includes('edge-fetch-key'), false);
    bodies.push(JSON.parse(raw) as { urls: string[]; ttl: number });
    assert.equal(String(input), 'https://api.fetch.tinyfish.ai/');
    return Response.json({ results: [{ title: '正文页', text: '全文内容' }] });
  }) as typeof fetch;
  const web = webAccess('edge-fetch-key', fake);
  const signal = new AbortController().signal;
  assert.match(await web.fetch('https://www.blog.example.com/notes', signal), /全文内容/);
  assert.match(await web.fetch('https://site.example/blog', signal), /全文内容/);
  assert.match(await web.fetch('https://WWW.Site.Example/', signal), /全文内容/);
  assert.match(await web.fetch('https://example.com/a', signal), /全文内容/);
  assert.deepEqual(bodies, [
    { urls: ['https://www.blog.example.com/notes'], ttl: 0 },
    { urls: ['https://site.example/blog'], ttl: 0 },
    { urls: ['https://WWW.Site.Example/'], ttl: 0 },
    { urls: ['https://example.com/a'], ttl: 3600 },
  ]);
});

test('web_fetch refuses a non-http link and a failed lookup is an answer, not a failed turn (#845)', async () => {
  const fake = (async () => new Response('no', { status: 500 })) as unknown as typeof fetch;
  const turn = scriptedTurn([fauxToolCall('web_fetch', { url: 'file:///etc/passwd' }), fauxToolCall('web_search', { query: '错误' })], webAccess('tf-key-0123456789', fake));
  const result = await turn.done;
  assert.equal(result.text, '好的');
  const tool = JSON.stringify(result.trace?.messages);
  assert.match(tool, /链接无效/);
  assert.match(tool, /搜索失败/);
});

test('without a TinyFish key the edge turn has the knowledge-base search only (#845)', async () => {
  const turn = scriptedTurn([fauxToolCall('public_knowledge_search', { query: '缓存' }), fauxToolCall('web_search', { query: '缓存' })]);
  const result = await turn.done;
  const messages = (result.trace?.messages ?? []) as { role?: string; toolName?: string; isError?: boolean }[];
  const byTool = (name: string) => messages.find(m => m.role === 'toolResult' && m.toolName === name);
  assert.equal(byTool('public_knowledge_search')?.isError, false);
  assert.equal(byTool('web_search')?.isError, true);
});

test('configuredAsk passes the TinyFish key only as the tool header (#845)', async () => {
  const sse = ['data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"好"},"finish_reason":null}]}', 'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}', 'data: [DONE]', ''].join('\n\n');
  const bodies: string[] = [];
  const fake = (async (_i: RequestInfo | URL, init?: RequestInit) => { bodies.push(String(init?.body)); return new Response(sse, { headers: { 'content-type': 'text/event-stream' } }); }) as typeof fetch;
  const env = { DEEPSEEK_API_KEY: 'sk-deepseek-synthetic-0123456789' };
  const input = { question: '问', context: '', signal: new AbortController().signal, search: async () => '', hooks: { onText() {}, onStatus() {} } };
  await configuredAsk({ ...env, TINYFISH_API_KEY: 'tf-key-0123456789' }, fake)(input);
  await configuredAsk(env, fake)(input);
  const toolNames = (body: string) => (JSON.parse(body).tools as { function: { name: string } }[]).map(t => t.function.name);
  assert.deepEqual(toolNames(bodies[0]), ['public_knowledge_search', 'web_search', 'web_fetch', 'read_github_repo']);
  assert.deepEqual(toolNames(bodies[1]), ['public_knowledge_search', 'read_github_repo']);
  assert.doesNotMatch(bodies[0], /tf-key-0123456789/);
});

test('#1151: a web thread keeps a 1900-character newest answer and cuts one over the budget, by the QA memory rule', async () => {
  const { sql } = open();
  const { addThreadTurn, threadContext } = await import('../src/web-agent/edge-threads.js');
  const { truncationMarker } = await import('../src/context-assembly.js');
  const { estimateTextTokens } = await import('../src/token-estimate.js');
  const { CONTEXT_BUDGET } = await import('../src/conversation/memory-window.js');
  const id = await addThreadTurn(sql, 'user-1', { origin: 'web' }, { id: 'w0', time: '2026-10-15T01:00:00.000Z', question: '向量库选哪个', answer: '先用全文检索' });
  await addThreadTurn(sql, 'user-1', { id }, { id: 'w1', time: '2026-10-15T01:10:00.000Z', question: '展开讲讲', answer: '长'.repeat(1900) });
  const long = await threadContext(sql, 'user-1', id);
  assert.ok(long.includes('长'.repeat(1900)) && long.includes('先用全文检索'));
  assert.doesNotMatch(long, /更早的问答未带入/);
  await addThreadTurn(sql, 'user-1', { id }, { id: 'w2', time: '2026-10-15T01:20:00.000Z', question: '再详细一点', answer: '超'.repeat(9000) });
  const over = await threadContext(sql, 'user-1', id);
  assert.ok(over.includes(`超${truncationMarker(9000)}`) && over.includes('再详细一点'));
  assert.doesNotMatch(over, /先用全文检索/);
  assert.match(over, /更早的问答未带入/);
  assert.ok(estimateTextTokens(over) <= CONTEXT_BUDGET);
});

test('#1152: a web turn carries the current time in its user message, never in WEB_SYSTEM; thread turns show Beijing time', async () => {
  const { sql } = open();
  const { addThreadTurn } = await import('../src/web-agent/edge-threads.js');
  const { currentTimeNote } = await import('../src/turn-time.js');
  const { WEB_SYSTEM } = await import('../src/web-agent/edge-ask.js');
  const id = await addThreadTurn(sql, 'user-1', { origin: 'web' }, { id: 'w0', time: '2026-10-15T00:00:00.000Z', question: '早上的问题', answer: '早上的回答' });
  const faux = createFauxCore({ models: [{ id: 'scripted' }] });
  faux.setResponses([fauxAssistantMessage(fauxText('今天星期四')), fauxAssistantMessage(fauxText('明天星期五'))]);
  const calls: { prefix: string; user: string; context: string }[] = [];
  const ask: Parameters<typeof edgeChat>[4]['ask'] = input => runAgentTurn({
    ...input, model: faux.getModel() as any,
    streamFn: (model, context, options) => {
      const at = context.messages.findIndex(m => m.role === 'user');
      const user = context.messages[at]!;
      calls.push({ prefix: (context.systemPrompt ?? '') + JSON.stringify(context.messages.slice(0, at)), user: typeof user.content === 'string' ? user.content : user.content.map(c => c.type === 'text' ? c.text : '').join(''), context: input.context });
      return faux.streamSimple(model, context, options);
    },
  });
  for (const at of [NOW, NOW + 86_400_000]) {
    const asked = await edgeChat({ userId: 'user-1' }, '今天星期几', emit, new AbortController().signal, { sql, limits: { ...LIMITS, dailyLimit: 99 }, now: () => at, ask }, undefined, id);
    assert.equal(asked.status, 'ok');
  }
  assert.equal(calls.length, 2);
  assert.ok(calls[0].user.includes(currentTimeNote({ now: NOW, zone: 'Asia/Shanghai' })));
  assert.match(calls[0].user, /2026年10月15日 星期四 10:00（北京时间）[^]*今天星期几\n\n【回答篇幅】[^\n]*$/);
  assert.match(calls[1].user, /2026年10月16日 星期五 10:00（北京时间）/);
  assert.match(calls[0].context, /\[10月15日 08:00，2 小时前\]\n问：早上的问题/);
  assert.equal(calls[0].prefix, calls[1].prefix, 'the same system prompt a day apart');
  assert.ok(calls[0].prefix.includes(JSON.stringify(WEB_SYSTEM).slice(1, 40)));
  assert.doesNotMatch(calls[0].prefix, /当前时间|2026年10月1[56]日|星期[四五]/);
});

test('#1196: the web prompt fixes the four-part JD/resume gap analysis, cites or admits no group coverage, and invites interview submissions sparingly', async () => {
  const { WEB_SYSTEM, webSystem, GAP_ANALYSIS_HEADINGS } = await import('../src/web-agent/edge-ask.js');
  assert.deepEqual([...GAP_ANALYSIS_HEADINGS], ['岗位要什么', '你现在有什么', '群里同类面经怎么说', '接下来两周做什么']);
  const at = GAP_ANALYSIS_HEADINGS.map(h => WEB_SYSTEM.indexOf(h));
  assert.ok(at.every(i => i >= 0) && at.every((i, n) => n === 0 || i > at[n - 1]), 'headings present, in order');
  assert.match(WEB_SYSTEM, /先用公开检索工具查群里同类面经/);
  assert.match(WEB_SYSTEM, /附出处链接/);
  assert.match(WEB_SYSTEM, /群里还没聊过这个/);
  assert.match(WEB_SYSTEM, /\/interviews/);
  assert.match(WEB_SYSTEM, /投稿公开面经：/);
  assert.match(WEB_SYSTEM, /不强求，不重复/);
  // the model really receives it, and it stays fixed (no time or per-user text) for the prefix cache
  const faux = createFauxCore({ models: [{ id: 'scripted' }] });
  faux.setResponses([fauxAssistantMessage(fauxText('ok'))]);
  let seen = '';
  const turn = await runAgentTurn({
    question: '这是某岗位 JD，帮我倒推差距', context: '', signal: new AbortController().signal, search: async () => '', hooks: { onText() {}, onStatus() {} },
    model: faux.getModel() as any,
    streamFn: (model, context, options) => { const sys = context.messages.find(m => m.role === 'system'); seen = typeof sys?.content === 'string' ? sys.content : ''; return faux.streamSimple(model, context, options); },
  });
  assert.equal(turn.trace?.error, undefined);
  assert.equal(seen, webSystem(false));
});

test('#1195: a career question searches the group posts first, leads with them and cites; with no hit it says the group has not talked about it', async () => {
  const { isCareerQuestion, careerSearchTerms, CAREER_MISS_NOTE, noteCareerMiss } = await import('../src/web-agent/grounding.js');
  assert.deepEqual(['我想找后端实习，面试怎么准备？', '改简历有什么要注意', '秋招该学什么', '前端学习路线是什么'].map(isCareerQuestion), [true, true, true, true]);
  assert.deepEqual(['你好', 'TypeScript 的 infer 怎么用', '今天天气怎么样'].map(isCareerQuestion), [false, false, false]);
  assert.ok(careerSearchTerms('改简历有什么要注意', 3).every(t => [...t].length >= 3), 'trigram terms are at least three characters');
  assert.equal(noteCareerMiss('回答', true, 1), '回答');
  assert.equal(noteCareerMiss('回答', false, 0), '回答');
  assert.equal(noteCareerMiss(`${CAREER_MISS_NOTE}。回答`, true, 0), `${CAREER_MISS_NOTE}。回答`);

  const { store, sql } = open();
  store.db.prepare(`INSERT INTO entries (id, title, conclusion, points, type, as_of, may_expire, status, featured, created_at, updated_at) VALUES (?,?,?,'[]','method','2026-10-01',0,'published',1,?,?)`).run('entry0003', '后端岗位面试经验整理', '群友说先把项目的并发问题讲清楚。', T, T);
  store.db.prepare('INSERT INTO entries_fts (entry_id, body) VALUES (?,?)').run('entry0003', '后端岗位面试经验整理\n群友说先把项目的并发问题讲清楚。');
  let hitQuestion = '';
  const hit = await edgeChat({ userId: 'user-1' }, '我想找后端实习，面试应该怎么准备？', emit, new AbortController().signal, {
    sql, limits: LIMITS, now: () => NOW,
    ask: async input => { hitQuestion = input.question; return { text: '群友说先把项目的并发问题讲清楚。\n【引用】e:entry0003' }; },
  });
  assert.equal(hit.status, 'ok');
  if (hit.status !== 'ok') return;
  assert.match(hitQuestion, /求职、面试或学习路线类问题/);
  assert.match(hitQuestion, /【e:entry0003】条目 DATA\n后端岗位面试经验整理/);
  assert.match(hitQuestion, /以上面资料里群友的说法为主线/);
  assert.ok(hit.retrieved >= 1);
  assert.match(hit.text, /\[后端岗位面试经验整理\]\(\/entries\?id=entry0003\)/);
  assert.doesNotMatch(hit.text, new RegExp(CAREER_MISS_NOTE));

  let missQuestion = '';
  const miss = await edgeChat({ userId: 'user-1' }, '我想转行做嵌入式，校园招聘该怎么准备？', emit, new AbortController().signal, {
    sql, limits: LIMITS, now: () => NOW,
    ask: async input => { missQuestion = input.question; return { text: '可以先从单片机入门。' }; },
  });
  assert.equal(miss.status, 'ok');
  if (miss.status !== 'ok') return;
  assert.equal(miss.retrieved, 0);
  assert.match(missQuestion, /公开检索 DATA 为空/);
  assert.match(missQuestion, /群里还没聊过这个/);
  assert.equal(miss.text, `${CAREER_MISS_NOTE}，下面是通用建议：\n\n可以先从单片机入门。`);

  let plain = '';
  const other = await edgeChat({ userId: 'user-1' }, '完全无关的技术问题内容', emit, new AbortController().signal, {
    sql, limits: LIMITS, now: () => NOW, ask: async input => { plain = input.question; return { text: '普通回答。' }; },
  });
  assert.equal(other.status, 'ok');
  if (other.status === 'ok') assert.equal(other.text, '普通回答。', 'a non-career question is untouched');
  assert.doesNotMatch(plain, /求职、面试或学习路线类问题/);
  store.close();
});

test('#1234: edge drops bare citation markers without e:/q: prefix, stream and final', async () => {
  const { createStreamFilter } = await import('../src/web-agent/edge-output.js');
  const answer = '先把项目讲清楚 citation:5f3a9c0de1b24a7788c0d1e2 再投，并发要讲透 citation:《后端岗位面试经验整理》。尾部';
  const want = '先把项目讲清楚 再投，并发要讲透。尾部';
  const bad = /citation|5f3a|《/i;
  for (const size of [1, 2, 3, 5, 8]) {
    let shown = '';
    const stream = createStreamFilter({
      delta: t => { shown += t; assert.doesNotMatch(shown, bad, `chunk ${size}`); },
      replace: t => { shown = t; assert.doesNotMatch(shown, bad, `chunk ${size}`); },
    }, [{ citeId: 'e:5f3a9c0de1b24a7788c0d1e2', title: '后端岗位面试经验整理' }]);
    for (let i = 0; i < answer.length; i += size) stream.add(answer.slice(i, i + size));
    stream.finish(want);
    assert.equal(shown, want, `chunk ${size}`);
  }

  const { store, sql } = open();
  store.db.prepare(`INSERT INTO entries (id, title, conclusion, points, type, as_of, may_expire, status, featured, created_at, updated_at) VALUES (?,?,?,'[]','method','2026-10-01',0,'published',1,?,?)`).run('5f3a9c0de1b24a7788c0d1e2', '后端岗位面试经验整理', '群友说先把项目的并发问题讲清楚。', T, T);
  store.db.prepare('INSERT INTO entries_fts (entry_id, body) VALUES (?,?)').run('5f3a9c0de1b24a7788c0d1e2', '后端岗位面试经验整理\n群友说先把项目的并发问题讲清楚。');
  const ask = async (a: any) => {
    for (let i = 0; i < answer.length; i += 3) a.hooks.onText(answer.slice(i, i + 3));
    return { text: answer };
  };
  let shown = '';
  const r = await edgeChat({ userId: 'user-1' }, '我想找后端实习，面试应该怎么准备？', {
    delta: t => { shown += t; assert.doesNotMatch(shown, bad); }, replace: t => { shown = t; assert.doesNotMatch(shown, bad); }, status() {},
  }, new AbortController().signal, { sql, ask, limits: LIMITS, now: () => NOW });
  assert.equal(r.status, 'ok');
  if (r.status === 'ok') assert.ok(r.text.startsWith(want), r.text);
  store.close();
});

test('#1234: the edge stream and final text drop citation markers, also split across chunks', async () => {
  const { createStreamFilter } = await import('../src/web-agent/edge-output.js');
  const answer = '先改一版简历 citation:e:a1b2c3d4e5, q:d4e5f6a7b8 ，再投[citation:同上]的岗位，`citation:e:keep1` 不动。Note the citation: see the MLA handbook';
  const want = '先改一版简历，再投的岗位，`citation:e:keep1` 不动。Note the citation: see the MLA handbook';
  for (const size of [1, 2, 3, 5, 8]) {
    let shown = '';
    const events: string[] = [];
    const stream = createStreamFilter({
      delta: t => { shown += t; events.push(shown); },
      replace: t => { shown = t; events.push(shown); },
    }, [{ citeId: 'e:a1b2c3d4e5', title: '甲' }, { citeId: 'q:d4e5f6a7b8', title: '乙' }]);
    for (let i = 0; i < answer.length; i += size) stream.add(answer.slice(i, i + size));
    for (const e of events) assert.doesNotMatch(e.replace(/`citation:e:keep1`/, ''), /citation:\s*[eq同]|citation:$|citation\s*$|a1b2c3d4e5|d4e5f6a7b8|\[cit/i, `no marker flashes, chunk ${size}`);
    stream.finish(want);
    assert.equal(shown, want, `chunk ${size}`);
  }

  const { store, sql } = open();
  store.db.prepare(`INSERT INTO entries (id, title, conclusion, points, type, as_of, may_expire, status, featured, created_at, updated_at) VALUES (?,?,?,'[]','method','2026-10-01',0,'published',1,?,?)`).run('a1b2c3d4e5', '后端岗位面试经验整理', '群友说先把项目的并发问题讲清楚。', T, T);
  store.db.prepare('INSERT INTO entries_fts (entry_id, body) VALUES (?,?)').run('a1b2c3d4e5', '后端岗位面试经验整理\n群友说先把项目的并发问题讲清楚。');
  store.db.prepare('INSERT INTO public_qa (id, question, answer, asked_on, url, visitor) VALUES (?,?,?,?,?,1)').run('d4e5f6a7b8', '后端岗位面试经验整理怎么做', '先把项目的并发问题讲清楚。', '2026-10-01', '/qa/d4e5f6a7b8');
  store.db.prepare('INSERT INTO public_qa_fts (qa_id, body) VALUES (?,?)').run('d4e5f6a7b8', '后端岗位面试经验整理怎么做\n先把项目的并发问题讲清楚。');
  const seen: string[] = [];
  const ask = async (a: any) => {
    for (let i = 0; i < answer.length; i += 3) a.hooks.onText(answer.slice(i, i + 3));
    return { text: answer };
  };
  let shown = '';
  const r = await edgeChat({ userId: 'user-1' }, '我想找后端实习，面试应该怎么准备？', {
    delta: t => { shown += t; seen.push(shown); }, replace: t => { shown = t; seen.push(shown); }, status() {},
  }, new AbortController().signal, { sql, ask, limits: LIMITS, now: () => NOW });
  assert.equal(r.status, 'ok');
  if (r.status === 'ok') assert.match(r.text, /先改一版简历，再投的岗位，`citation:e:keep1` 不动/);
  if (r.status === 'ok') assert.doesNotMatch(r.text, /a1b2c3d4e5|d4e5f6a7b8|同上/);
  for (const e of seen) assert.doesNotMatch(e, /a1b2c3d4e5|d4e5f6a7b8|同上|\[cit/i);
  store.close();
});

test('#1249: the edge keeps URL parameters and prose that look like markers, and strips only this turn\'s ids and titles', async () => {
  const id = '8c036d02aa17f4b9e3d10c55';
  const answer = `先把项目讲清楚 citation:${id} 再投。链接 https://example.org/p?c=citation:${id} 和 https://example.org/p#citation:${id}。生成于 citation: 20260115，哈希 citation:deadbeef，书名 citation:《红楼梦》，本条 citation:《后端岗位面试经验整理》。`;
  const kept = `再投。链接 https://example.org/p?c=citation:${id} 和 https://example.org/p#citation:${id}。生成于 citation: 20260115，哈希 citation:deadbeef，书名 citation:《红楼梦》，本条。`;
  for (const size of [1, 3, 7]) {
    const { store, sql } = open();
    store.db.prepare(`INSERT INTO entries (id, title, conclusion, points, type, as_of, may_expire, status, featured, created_at, updated_at) VALUES (?,?,?,'[]','method','2026-10-01',0,'published',1,?,?)`).run(id, '后端岗位面试经验整理', '群友说先把项目的并发问题讲清楚。', T, T);
    store.db.prepare('INSERT INTO entries_fts (entry_id, body) VALUES (?,?)').run(id, '后端岗位面试经验整理\n群友说先把项目的并发问题讲清楚。');
    const ask = async (a: any) => {
      for (let i = 0; i < answer.length; i += size) a.hooks.onText(answer.slice(i, i + size));
      return { text: answer };
    };
    let shown = '';
    const r = await edgeChat({ userId: 'user-1' }, '我想找后端实习，面试应该怎么准备？', {
      delta: t => { shown += t; }, replace: t => { shown = t; }, status() {},
    }, new AbortController().signal, { sql, ask, limits: LIMITS, now: () => NOW });
    assert.equal(r.status, 'ok');
    if (r.status === 'ok') assert.ok(r.text.startsWith(`先把项目讲清楚 ${kept}`), `chunk ${size}: ${r.text}`);
    assert.ok(shown.startsWith(`先把项目讲清楚 ${kept}`), `streamed result matches, chunk ${size}`);
    store.close();
  }
});

// #1331: a stop is a real stop. The lock goes at once, the turn is recorded aborted, the next question is not blocked.
const stopRequest = (ip = '198.51.100.20', init: RequestInit = {}) => new Request(`https://${HOST}/api/agent/stop`, { method: 'POST', headers: { 'x-real-ip': ip }, ...init });

test('a held lock is renewed by heartbeat, expires after LOCK_TTL_MS without one, and works after web_agent_blocked is dropped (#1331, #1775)', async () => {
  const { store, sql } = open();
  assert.equal(await claimLock(sql, 'u:user-1', NOW, LOCK_TTL_MS, { id: 'turn-0001', at: T }), 1);
  assert.equal(await claimLock(sql, 'u:user-1', NOW + 10_000, LOCK_TTL_MS), undefined);
  assert.equal(await renewLock(sql, 'u:user-1', 1, NOW + 10_000, LOCK_TTL_MS), true);
  // Renewed at +10s, so still held at +25s; no beat since, so free after +30s.
  assert.equal(await claimLock(sql, 'u:user-1', NOW + 25_000, LOCK_TTL_MS), undefined);
  assert.equal(await claimLock(sql, 'u:user-1', NOW + 31_000, LOCK_TTL_MS), 2);
  // The old holder's beat finds a newer version and must stop its turn.
  assert.equal(await renewLock(sql, 'u:user-1', 1, NOW + 32_000, LOCK_TTL_MS), false);
  const busy = await edgeChat({ userId: 'user-1' }, TITLE, emit, new AbortController().signal, { sql, ask: askText('不会发生'), limits: LIMITS, now: () => NOW + 32_000 });
  assert.equal(busy.status, 'busy');
  // #1775 Step 2: web_agent_blocked was dropped in 0099.
  assert.equal(store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'web_agent_blocked'").get(), undefined);
  store.close();
});

test('a lost request frees the asker within the lock TTL, not the model timeout (#1331)', async () => {
  const { store, sql } = open();
  const holder = 'u:user-1';
  // The Worker request ran edgeChat, claimed the lock and then vanished: no heartbeat, no release.
  assert.equal(await claimLock(sql, holder, NOW, LOCK_TTL_MS, { id: 'turn-gone1', at: T }), 1);
  const early = await edgeChat({ userId: 'user-1' }, TITLE, emit, new AbortController().signal, { sql, ask: askText('不会发生'), limits: LIMITS, now: () => NOW + LOCK_TTL_MS - 1 });
  assert.equal(early.status, 'busy');
  const later = await edgeChat({ userId: 'user-1' }, TITLE, emit, new AbortController().signal, { sql, ask: askText('根据资料，结论是用边缘全文索引'), limits: LIMITS, now: () => NOW + LOCK_TTL_MS });
  assert.equal(later.status, 'ok');
  store.close();
});

test('losing the lock at a heartbeat aborts the running turn and keeps the new holder (#1331)', async () => {
  const { store, sql } = open();
  let release!: () => void;
  const started = new Promise<void>(resolve => { release = resolve; });
  let seen: AbortSignal | undefined;
  const running = edgeChat({ userId: 'user-1' }, '一个很慢的问题', emit, new AbortController().signal, {
    sql, limits: LIMITS, now: () => NOW, beatMs: 5,
    ask: async input => { seen = input.signal; release(); await new Promise(r => input.signal.addEventListener('abort', r, { once: true })); return { text: '', aborted: true }; },
  });
  await started;
  // The stop button took the lock away; the next beat finds it gone.
  store.db.prepare('DELETE FROM web_agent_locks WHERE holder=?').run('u:user-1');
  const result = await running;
  assert.equal(seen?.aborted, true);
  assert.equal(result.status, 'aborted');
  assert.equal(result.status === 'aborted' && result.log?.status, 'aborted');
  store.close();
});

test('POST /api/agent/stop frees the lock, records the turn as aborted, and the next question goes through (#1331)', async () => {
  const { store } = open();
  const token = 'x'.repeat(43);
  store.db.prepare('INSERT INTO user_sessions VALUES (?,?,?,?,?)').run(crypto.createHash('sha256').update(token).digest('hex'), 'user-1', T, '2099-01-01T00:00:00.000Z', T);
  const env = agentEnv(store.db, { WEB_AGENT_DAILY_LIMIT: '20' });
  const logs: { id: string; status: string; question: string }[] = [];
  const turnLog = async (log: { id: string; status: string; question: string }) => { logs.push(log); };
  const as = (path: string, body?: unknown) => new Request(`https://${HOST}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: `${USER_COOKIE}=${token}`, 'x-real-ip': '198.51.100.30' }, body: JSON.stringify(body ?? {}),
  });
  const TURN_A = '11111111-aaaa-4bbb-8ccc-000000000001';
  const holdOf = () => store.db.prepare('SELECT holder, turn_id, started_at FROM web_agent_locks').all() as { holder: string; turn_id: string; started_at: string }[];

  // Nothing is running: stop is a harmless no-op and writes nothing.
  const none = await handleWebAgent(as('/api/agent/stop', { turnId: TURN_A }), env, { now: () => NOW, turnLog });
  assert.equal(none.status, 200);
  assert.deepEqual(await none.json(), { ok: true, stopped: false });
  assert.deepEqual(logs, []);

  // A turn is running. The ask never answers; it ends when its signal aborts.
  const request = new AbortController();
  const hang = async (input: { signal: AbortSignal }) => { await new Promise(r => input.signal.addEventListener('abort', r, { once: true })); return { text: '', aborted: true }; };
  const first = handleWebAgent(new Request(as('/api/agent/chat', { message: '这一轮会被停掉', turnId: TURN_A }), { signal: request.signal }), env, { now: () => NOW, ask: hang as never, turnLog });
  for (let i = 0; i < 200 && holdOf().length === 0; i++) await new Promise(r => setTimeout(r, 5));
  const [held] = holdOf();
  assert.equal(held?.holder, 'u:user-1');
  assert.equal(held.turn_id, TURN_A, 'the turn carries the id the browser made');
  assert.ok(held.started_at);

  // While it runs, a second question is refused cleanly with web_agent_blocked dropped (#1775).
  const blocked = await handleWebAgent(as('/api/agent/chat', { message: '第二句' }), env, { now: () => NOW, ask: askText('不会发生'), turnLog });
  assert.equal(blocked.status, 429);
  assert.equal((await blocked.json() as { code: string }).code, 'busy');

  // Stop: the lock is gone and the turn is already an aborted row, before the request itself has finished.
  const stopped = await handleWebAgent(as('/api/agent/stop', { turnId: TURN_A }), env, { now: () => NOW + 1500, turnLog });
  assert.deepEqual(await stopped.json(), { ok: true, stopped: true });
  // The row stays, expired, with its version (the next claim counts on from it).
  assert.deepEqual(store.db.prepare('SELECT holder, version, expires_at FROM web_agent_locks').all().map(r => ({ ...r })), [{ holder: 'u:user-1', version: 1, expires_at: STOPPED_AT }]);
  // Stopping the same turn again changes nothing and logs nothing more.
  const again = await handleWebAgent(as('/api/agent/stop', { turnId: TURN_A }), env, { now: () => NOW + 1600, turnLog });
  assert.deepEqual(await again.json(), { ok: true, stopped: false });
  assert.equal(logs.length, 1);
  const row = store.db.prepare('SELECT id, status, viewer, ms FROM web_agent_turns').get() as { id: string; status: string; viewer: string; ms: number };
  assert.deepEqual({ ...row }, { id: held.turn_id, status: 'aborted', viewer: 'account', ms: 1500 });
  assert.equal(logs[0].question, '');

  // The next question goes straight through.
  const next = await handleWebAgent(as('/api/agent/chat', { message: '停掉之后马上再问' }), env, { now: () => NOW, ask: askText('根据资料，结论是用边缘全文索引'), turnLog });
  assert.match(await next.text(), /event: done/);

  // The first request ends as aborted too (the browser dropped it); it must not delete the lock of anyone else
  // and its turn stays one aborted row.
  request.abort();
  await first.catch(() => {});
  assert.equal((store.db.prepare("SELECT COUNT(*) AS n FROM web_agent_turns WHERE id=?").get(held.turn_id) as { n: number }).n, 1);
  assert.equal((store.db.prepare("SELECT status FROM web_agent_turns WHERE id=?").get(held.turn_id) as { status: string }).status, 'aborted');
  // The new question's lock is alive and was not touched by the stopped request ending.
  assert.equal(holdOf().length === 0 || holdOf()[0].turn_id !== TURN_A, true);

  // A cross-site stop is refused and leaves the lock alone.
  const cross = await handleWebAgent(new Request(`https://${HOST}/api/agent/stop`, { method: 'POST', body: JSON.stringify({ turnId: TURN_A }), headers: { cookie: `${USER_COOKIE}=${token}`, 'sec-fetch-site': 'cross-site' } }), env, { now: () => NOW, turnLog });
  assert.equal(cross.status, 403);
  // No turn id, or one that is not an id, is a bad request.
  assert.equal((await handleWebAgent(as('/api/agent/stop', { turnId: 'u:user-1' }), env, { now: () => NOW, turnLog })).status, 400);
  store.close();
});

const TURN_A_ID = '11111111-aaaa-4bbb-8ccc-000000000001';
const TURN_B = '22222222-bbbb-4ccc-8ddd-000000000002';

test('a stopped lock keeps its version: the old turn cannot renew or release a newer claim (#1331)', async () => {
  const { store, sql } = open();
  const holder = 'u:user-1';
  assert.equal(await claimLock(sql, holder, NOW, LOCK_TTL_MS, { id: TURN_A_ID, at: T }), 1);
  // Not the lock's turn: nothing stops.
  assert.equal(await stopLock(sql, holder, TURN_B, NOW + 1000), undefined);
  assert.equal(await stopLock(sql, 'u:user-9', undefined, NOW + 1000), undefined, 'another holder has nothing to stop');
  assert.equal(await renewLock(sql, holder, 1, NOW + 1000, LOCK_TTL_MS), true);
  assert.deepEqual(await stopLock(sql, holder, TURN_A_ID, NOW + 2000), { turnId: TURN_A_ID, startedAt: T });
  assert.equal(await stopLock(sql, holder, TURN_A_ID, NOW + 2100), undefined, 'a stopped turn is stopped once');
  // The stopped turn's heartbeat or release arriving before anyone else claims does nothing.
  assert.equal(await renewLock(sql, holder, 1, NOW + 2200, LOCK_TTL_MS), false);
  assert.equal(await claimLock(sql, holder, NOW + 3000, LOCK_TTL_MS, { id: TURN_B, at: T }), 2, 'the next claim counts on from the kept version');
  // ...and so does the stale one arriving after.
  assert.equal(await renewLock(sql, holder, 1, NOW + 3500, LOCK_TTL_MS), false);
  await releaseLock(sql, holder, 1);
  const row = store.db.prepare('SELECT version, turn_id, expires_at FROM web_agent_locks WHERE holder=?').get(holder) as { version: number; turn_id: string; expires_at: string };
  assert.deepEqual({ ...row }, { version: 2, turn_id: TURN_B, expires_at: new Date(NOW + 3000 + LOCK_TTL_MS).toISOString() });
  assert.equal(await claimLock(sql, holder, NOW + 4000, LOCK_TTL_MS), undefined, 'the new lock is still held');
  // Releasing a stopped, unclaimed row leaves it too; the sweep of another holder keeps it for an hour.
  assert.deepEqual(await stopLock(sql, holder, TURN_B, NOW + 5000), { turnId: TURN_B, startedAt: T });
  await releaseLock(sql, holder, 2);
  assert.equal(await claimLock(sql, 'u:user-2', NOW + 6000, LOCK_TTL_MS), 1);
  assert.equal((store.db.prepare('SELECT version FROM web_agent_locks WHERE holder=?').get(holder) as { version: number }).version, 2);
  assert.equal(await claimLock(sql, 'u:user-3', NOW + 3_700_000, LOCK_TTL_MS), 1);
  assert.equal(store.db.prepare('SELECT 1 FROM web_agent_locks WHERE holder=?').get(holder), undefined, 'swept after the hour');
  store.close();
});

test('a running turn whose lock was stopped aborts at the next beat and the new turn keeps its lock (#1331)', async () => {
  const { store, sql } = open();
  let go!: () => void;
  const started = new Promise<void>(resolve => { go = resolve; });
  const running = edgeChat({ userId: 'user-1' }, '一个很慢的问题', emit, new AbortController().signal, {
    sql, limits: LIMITS, now: () => NOW, beatMs: 5, turnId: TURN_A_ID,
    ask: async input => { go(); await new Promise(r => input.signal.addEventListener('abort', r, { once: true })); return { text: '', aborted: true }; },
  });
  await started;
  assert.ok(await stopLock(sql, 'u:user-1', TURN_A_ID, NOW));
  assert.equal((await running).status, 'aborted');
  // The new turn claims right away and the old one's finally block has already run.
  assert.equal(await claimLock(sql, 'u:user-1', NOW, LOCK_TTL_MS, { id: TURN_B, at: T }), 2);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(await claimLock(sql, 'u:user-1', NOW + 1, LOCK_TTL_MS), undefined);
  store.close();
});

test('POST /api/agent/stop is rate limited like chat (#1331)', async () => {
  const { store } = open();
  const env = agentEnv(store.db, { AUTH_LIMIT: { limit: async () => ({ success: false }) } });
  const res = await handleWebAgent(new Request(`https://${HOST}/api/agent/stop`, { method: 'POST', body: JSON.stringify({ turnId: TURN_A_ID }), headers: { 'x-real-ip': '198.51.100.40' } }), env, { now: () => NOW });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '60');
  store.close();
});

test('visitors behind one IP cannot stop each other: stop needs the id of that turn (#1331)', async () => {
  const { store } = open();
  const env = agentEnv(store.db, { WEB_AGENT_DAILY_LIMIT: '20' });
  const post = (path: string, body: unknown, init: RequestInit = {}) => new Request(`https://${HOST}${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.50' }, ...init });
  const request = new AbortController();
  const hang = async (input: { signal: AbortSignal }) => { await new Promise(r => input.signal.addEventListener('abort', r, { once: true })); return { text: '', aborted: true }; };
  const first = handleWebAgent(post('/api/agent/chat', { message: '访客甲的问题', turnId: TURN_A_ID }, { signal: request.signal }), env, { now: () => NOW, ask: hang as never });
  const locks = () => store.db.prepare('SELECT holder, turn_id, expires_at FROM web_agent_locks').all() as { holder: string; turn_id: string; expires_at: string }[];
  for (let i = 0; i < 200 && locks().length === 0; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(locks()[0]?.turn_id, TURN_A_ID);
  // Visitor B, same IP, different browser: they know their own id, not A's.
  const wrong = await handleWebAgent(post('/api/agent/stop', { turnId: TURN_B }), env, { now: () => NOW });
  assert.deepEqual(await wrong.json(), { ok: true, stopped: false });
  assert.equal((await handleWebAgent(post('/api/agent/stop', {}), env, { now: () => NOW })).status, 400);
  assert.notEqual(locks()[0].expires_at, STOPPED_AT);
  // The asker's own id stops it.
  const right = await handleWebAgent(post('/api/agent/stop', { turnId: TURN_A_ID }), env, { now: () => NOW });
  assert.deepEqual(await right.json(), { ok: true, stopped: true });
  assert.equal(locks()[0].expires_at, STOPPED_AT);
  request.abort();
  await first.catch(() => {});
  store.close();
});

test('an account may stop without a turn id (after a refresh); a visitor may not (#1331)', async () => {
  const { store } = open();
  const token = 'y'.repeat(43);
  store.db.prepare('INSERT INTO user_sessions VALUES (?,?,?,?,?)').run(crypto.createHash('sha256').update(token).digest('hex'), 'user-1', T, '2099-01-01T00:00:00.000Z', T);
  const env = agentEnv(store.db, { WEB_AGENT_DAILY_LIMIT: '20' });
  const stop = (cookie?: string) => new Request(`https://${HOST}/api/agent/stop`, { method: 'POST', body: '{}', headers: { 'x-real-ip': '198.51.100.60', ...(cookie ? { cookie } : {}) } });
  const sql = d1Sql(fakeD1(store.db));
  await claimLock(sql, 'u:user-1', NOW, LOCK_TTL_MS, { id: TURN_A_ID, at: T });
  await claimLock(sql, `g:${'k'.repeat(10)}`, NOW, LOCK_TTL_MS, { id: TURN_B, at: T });
  assert.equal((await handleWebAgent(stop(), env, { now: () => NOW })).status, 400, 'a visitor without an id stops nothing');
  assert.equal((store.db.prepare("SELECT COUNT(*) AS n FROM web_agent_locks WHERE expires_at != ?").get(STOPPED_AT) as { n: number }).n, 2);
  const res = await handleWebAgent(stop(`${USER_COOKIE}=${token}`), env, { now: () => NOW });
  assert.deepEqual(await res.json(), { ok: true, stopped: true });
  assert.equal((store.db.prepare('SELECT expires_at FROM web_agent_locks WHERE holder=?').get('u:user-1') as { expires_at: string }).expires_at, STOPPED_AT);
  store.close();
});

test('a brief stop log never overwrites the turn\'s own log, whichever lands first (#1331)', async () => {
  const { store, sql } = open();
  const base = { v: 1 as const, at: T, ms: 1500, viewer: { kind: 'account' as const, userId: 'user-1' }, target: 'web' as const, fromSearch: false, question: '', prompt: '', context: '', retrieved: 0 };
  const rowOf = (id: string) => store.db.prepare('SELECT status, ms, r2_key FROM web_agent_turns WHERE id=?').get(id) as { status: string; ms: number; r2_key: string };
  // The full log first (a short window: the answer finished just as stop arrived), then the brief one.
  const a = { ...base, id: 'turn-ok-first' };
  await indexTurn(sql, { ...a, status: 'ok', answer: '完整回答', ms: 900 });
  await indexTurn(sql, { ...a, status: 'aborted', brief: true });
  assert.deepEqual({ status: rowOf(a.id).status, ms: rowOf(a.id).ms }, { status: 'ok', ms: 900 });
  assert.doesNotMatch(rowOf(a.id).r2_key, /\.stop\.json$/);
  // The brief log first, then the full one: the full one wins.
  const b = { ...base, id: 'turn-stop-first' };
  await indexTurn(sql, { ...b, status: 'aborted', brief: true });
  assert.match(rowOf(b.id).r2_key, /\.stop\.json$/);
  await indexTurn(sql, { ...b, status: 'ok', answer: '完整回答', ms: 900 });
  assert.deepEqual({ status: rowOf(b.id).status, ms: rowOf(b.id).ms }, { status: 'ok', ms: 900 });
  assert.doesNotMatch(rowOf(b.id).r2_key, /\.stop\.json$/);
  // A full log is never replaced by another full log (written once).
  await indexTurn(sql, { ...b, status: 'failed', ms: 5 });
  assert.equal(rowOf(b.id).status, 'ok');
  // The two objects have different R2 keys, so the brief one cannot overwrite the full one there.
  assert.notEqual(turnLogKey({ ...b, brief: true }), turnLogKey(b));
  store.close();
});

test('edge turn: ask receives one tool counter, and configuredAsk forwards it to runAgentTurn (#1436)', async () => {
  const { sql } = open();
  const seen: unknown[] = [];
  const ask = async (input: { toolBudget?: unknown; hooks: { onText(d: string): void } }) => { seen.push(input.toolBudget); input.hooks.onText('答'); return { text: '答' }; };
  await edgeChat({ userId: 'user-1' }, TITLE, emit, new AbortController().signal, { sql, ask: ask as any, limits: LIMITS, now: () => NOW });
  assert.equal(seen.length, 1);
  assert.equal(typeof (seen[0] as { take?: unknown }).take, 'function');
});

// #1461: a site miss goes to the web first; the prompt no longer hands "要不要我去搜" back to the user.
const MISS_Q = '能介绍一下 Zorbly 这个产品吗';
function missTurn(responses: Parameters<ReturnType<typeof createFauxCore>['setResponses']>[0], web?: { search(q: string, s: AbortSignal): Promise<string> }) {
  const faux = createFauxCore({ models: [{ id: 'scripted' }] });
  faux.setResponses(responses);
  const calls: { system: string }[] = [];
  const searched: string[] = [];
  const ask: Parameters<typeof edgeChat>[4]['ask'] = input => runAgentTurn({
    ...input, model: faux.getModel() as any,
    ...(web ? { web: { search: async (q, s) => { searched.push(q); return web.search(q, s); }, fetch: async () => '' } } : {}),
    streamFn: (model, context, options) => { calls.push({ system: context.systemPrompt ?? '' }); return faux.streamSimple(model, context, options); },
  });
  return { ask, calls, searched };
}

test('#1461: WEB_SYSTEM sends a site miss to web_search, bans hand-back endings, keeps no-fabrication and says what was searched when nothing is found', async () => {
  const { WEB_SYSTEM } = await import('../src/web-agent/edge-ask.js');
  assert.match(WEB_SYSTEM, /站内检索没命中或资料不够时[^\n]*先 web_search/);
  assert.match(WEB_SYSTEM, /分清哪些来自站内、哪些来自网上/);
  assert.match(WEB_SYSTEM, /不要写「需要的话我去搜」|不写「需要的话我去搜」/);
  assert.match(WEB_SYSTEM, /不要编造/);
  assert.match(WEB_SYSTEM, /如实说没查到，并写明查了什么/);
  assert.doesNotMatch(WEB_SYSTEM, /资料不够时直接说知识库里没有/);
});

test('#1461: empty site search on a product question → web_search runs before the answer, and the turn log counts it', async () => {
  const { sql } = open();
  const { ask, calls, searched } = missTurn([
    fauxAssistantMessage(fauxToolCall('public_knowledge_search', { query: 'Zorbly' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('web_search', { query: 'Zorbly 产品介绍' }), { stopReason: 'toolUse' }),
    () => fauxAssistantMessage(fauxText('站内没有 Zorbly 的资料。网上（官网 zorbly.example）介绍它是一款笔记工具。')),
  ], { search: async () => '1. Zorbly 官网\n一款笔记工具\nhttps://zorbly.example' });
  const res = await edgeChat({ userId: 'user-1' }, MISS_Q, emit, new AbortController().signal, { sql, limits: LIMITS, now: () => NOW, ask });
  assert.equal(res.status, 'ok');
  assert.deepEqual(searched, ['Zorbly 产品介绍']);
  const log = (res as { log: any }).log;
  assert.match(log.trace.system, /先 web_search/);
  assert.equal(log.kbMiss, true);
  assert.equal(log.webSearched, true);
  assert.equal(log.handback, false);
  assert.equal(log.webAvailable, true);
  // order in the trace: site search, then web search, then the answer
  const names = log.trace.messages.filter((m: any) => m.role === 'toolResult').map((m: any) => m.toolName);
  assert.deepEqual(names, ['public_knowledge_search', 'web_search']);
  assert.match(log.answer, /网上/);
});

test('#1461: web search also empty → the answer says what was searched, and the log marks a miss that did search', async () => {
  const { sql } = open();
  const { ask } = missTurn([
    fauxAssistantMessage(fauxToolCall('web_search', { query: 'Zorbly' }), { stopReason: 'toolUse' }),
    () => fauxAssistantMessage(fauxText('没查到 Zorbly 的可靠资料。查了：站内检索、网页搜索「Zorbly」，都没有相关结果。')),
  ], { search: async () => '（没有搜到相关结果）' });
  const res = await edgeChat({ userId: 'user-1' }, MISS_Q, emit, new AbortController().signal, { sql, limits: LIMITS, now: () => NOW, ask });
  const log = (res as { log: any }).log;
  assert.match(log.answer, /查了：站内检索、网页搜索「Zorbly」/);
  assert.equal(log.kbMiss, true);
  assert.equal(log.webSearched, true);
  assert.equal(log.handback, false);
});

test('#1461: a hand-back ending is flagged in the log; site hits and plain endings are not', async () => {
  const { endsWithHandback } = await import('../src/web-agent/turn-log.js');
  for (const bad of ['知识库里没有这个，需要的话我去搜。', '以上是我知道的。要不要我再查一下官网？', '如果你需要，我可以去搜一下最新版本。', '没找到。你想的话我可以联网查。',
    '需要我去搜一下吗？', '是否需要我继续检索？', '想让我帮你查一下最新价格吗', '如果需要，告诉我，我再去查。', '回复「继续」我再查。', '有需要的话，我可以再帮你搜索一下。', '要我再找找看吗？', '如需更多信息，我可以继续查。',
    '需要的话可以让我去网上搜一下。', '如果需要，也可以让我上网查一下。', '需要的话，你可以让我到网上搜索。', '有需要的话还能让我去联网查查。',
    '我也可以按关键词重新检索。', '没找到相关内容，我也可以按其他关键词重新检索一下。', '我还可以根据你给的名字重新查找。', '如果结果不理想，我也可以换个关键词再搜索。', '我也可以重新搜索。', '我可以按型号重新查找', '我也可以另外按作者再搜一下。', '我可以额外根据作者再查一下。', '要不要我重新搜一下？',
    '我也可以按关键词、作者重新检索。', '我也可以按作者，或者按年份重新检索。', '我也可以根据你的描述重新检索。', '我也可以按你要的格式重新搜一下。',
    '你回复继续查，我再接着。', '发送「继续搜」给我。', '请回复：继续检索', '输入「继续查」即可。', '回复"继续找"我就接着。',
    '抓取网页的次数已经用完了，没能打开官网。你回复「继续查」，我就接着打开这个站点。如果你想看别的，也可以直接问。']) assert.equal(endsWithHandback(bad), true, bad);
  for (const ok of ['网上（官网）介绍它是一款笔记工具。', '查了站内检索和网页搜索，都没有结果。', '这个工具需要的话可以在设置里关掉自动同步。',
    '如果你想了解更多，可以查看官方文档。', '如果需要更详细的参数，可以查阅官网的 API 页面。', '我可以查到的是 2024 年的版本信息。', '我查到了三条结果，如上。',
    '这很重要我们需要注意版本差异。', '需要的话可以在 /qa 里搜索相关问答。', '不要我再查也行，结论已经在上面。', '你可以自己去搜「Zorbly」看看。', '需要的话可以让我们一起讨论。', '需要的话可以去网上搜一下，官网有说明。',
    '你可以继续查看官方文档。', '我也可以按关键词重新检索到的结果整理成表格。', '我也可以按你的要求重新整理这段话。', '我可以按时间顺序重新排列这些步骤。', '你也可以按关键词重新检索站内问答。',
    '我可以按时间顺序整理好，你再查看官方文档确认。', '我可以按时间顺序整理好，再查看官方文档确认。', '他让我重新搜一下，我就照做了。', '你让我重新搜了一遍，结果如上。', '我可以根据你给的名字整理成表格，再查看官方文档确认。', '我可以根据你给的名字整理好，你再查看官方文档确认。',
    '他说继续查看官方文档。', '输入继续打开的命令。', '运行后输入继续查看日志。', '请回复这封邮件，继续检索相关资料。', '回复继续查看详情。', '发送继续查询的请求。', '回复继续搜索引擎的设置。', '输入继续查就行。',
    '老师让我重新查一下资料。', '朋友让我再搜一下，我还没搜。', '让我重新搜索一下。']) assert.equal(endsWithHandback(ok), false, ok);
  const { sql } = open();
  const hit = await edgeChat({ userId: 'user-1' }, TITLE, emit, new AbortController().signal, { sql, limits: LIMITS, now: () => NOW, ask: async () => ({ text: '答', trace: { model: 'm', system: '', messages: [] } }) });
  assert.equal((hit as { log: any }).log.webSearched, false);
  assert.equal((hit as { log: any }).log.handback, false);
  // a hand-written trace without webTools counts as no web tools
  assert.equal((hit as { log: any }).log.webAvailable, false);
});

test('#1477: prompt caps keyword retries at one and keeps a call for web_fetch; the tool cap is logged and 继续查 mid-answer counts as a hand-back', async () => {
  const { WEB_SYSTEM } = await import('../src/web-agent/edge-ask.js');
  const { TOOL_LIMIT_RESULT } = await import('../src/web-agent/turn-budget.js');
  assert.match(WEB_SYSTEM, /最多换 1 次关键词，留一次工具调用给 web_fetch/);
  const calls = [1, 2, 3, 4, 5].map(i => fauxAssistantMessage(fauxToolCall('web_search', { query: `Zorbly ${i}` }), { stopReason: 'toolUse' }));
  const { sql } = open();
  const { ask } = missTurn([...calls, () => fauxAssistantMessage(fauxText('没查到 Zorbly 的可靠资料。查了：站内检索、网页搜索。'))], { search: async () => '（没有搜到相关结果）' });
  const res = await edgeChat({ userId: 'user-1' }, MISS_Q, emit, new AbortController().signal, { sql, limits: LIMITS, now: () => NOW, ask });
  const log = (res as { log: any }).log;
  assert.match(JSON.stringify(log.trace.messages), new RegExp(TOOL_LIMIT_RESULT.slice(0, 12)));
  assert.equal(log.toolLimited, true);
  assert.equal(log.handback, false);
  const { sql: sql2 } = open();
  const { ask: ask2 } = missTurn([() => fauxAssistantMessage(fauxText('没查到。抓取次数用完了。你回复「继续查」，我就接着打开这个站点。如果你想看别的，也可以直接问。'))]);
  const res2 = await edgeChat({ userId: 'user-1' }, MISS_Q, emit, new AbortController().signal, { sql: sql2, limits: LIMITS, now: () => NOW, ask: ask2 });
  assert.equal((res2 as { log: any }).log.handback, true);
  assert.equal((res2 as { log: any }).log.toolLimited, false);
});

test('#1461: the prompt only demands web_search when the turn has the web tools; without them it says it cannot go online', async () => {
  const { webSystem, WEB_SYSTEM } = await import('../src/web-agent/edge-ask.js');
  assert.equal(WEB_SYSTEM, webSystem(true));
  const withWeb = webSystem(true), without = webSystem(false);
  assert.match(withWeb, /先 web_search/);
  assert.match(withWeb, /不要问用户要不要你去搜|也不要问用户要不要你去搜/);
  assert.doesNotMatch(without, /先 web_search|先 web_fetch|不要问用户要不要你去搜|能查的当场查完/);
  assert.match(without, /没有联网工具/);
  assert.match(without, /没法联网查/);
  assert.match(without, /不要说你搜过/);
  assert.match(without, /不要编造/);
  assert.match(without, /不写「我去搜一下」/);
});

test('#1461: a turn builds its system prompt from whether web is configured', async () => {
  for (const hasWeb of [true, false]) {
    const { sql } = open();
    const faux = createFauxCore({ models: [{ id: 'scripted' }] });
    faux.setResponses([fauxAssistantMessage(fauxText('站内没有，这次没法联网查。'))]);
    const ask: Parameters<typeof edgeChat>[4]['ask'] = input => runAgentTurn({
      ...input, model: faux.getModel() as any,
      ...(hasWeb ? { web: { search: async () => '', fetch: async () => '' } } : {}),
      streamFn: (model, context, options) => { return faux.streamSimple(model, context, options); },
    });
    const res = await edgeChat({ userId: 'user-1' }, MISS_Q, emit, new AbortController().signal, { sql, limits: LIMITS, now: () => NOW, ask });
    const log = (res as { log: any }).log;
    assert.equal(/先 web_search/.test(log.trace.system), hasWeb, `system prompt matches tools (web=${hasWeb})`);
    assert.equal(/没有联网工具/.test(log.trace.system), !hasWeb);
  }
});

test('#1475: a site miss in an environment without web tools logs webAvailable=false, so it stays out of the miss-then-web ratio', async () => {
  const { sql } = open();
  const { ask } = missTurn([() => fauxAssistantMessage(fauxText('站内没有 Zorbly 的资料，我这边没法联网查。'))]);
  const res = await edgeChat({ userId: 'user-1' }, MISS_Q, emit, new AbortController().signal, { sql, limits: LIMITS, now: () => NOW, ask });
  const log = (res as { log: any }).log;
  assert.equal(log.kbMiss, true);
  assert.equal(log.webSearched, false);
  assert.equal(log.webAvailable, false);
  assert.equal(log.trace.webTools, false);
});

test('#1460: a bind code sent to /api/agent/chat gets the bind steps over SSE; no model call, no quota, no thread, no log, code not echoed', async () => {
  const { store } = open();
  const puts: string[] = [];
  const bucket = { async put(key: string, body: string) { puts.push(`${key}${body}`); } };
  const env = agentEnv(store.db, { AGENT_LOG_BUCKET: bucket });
  let asked = 0;
  const ask = async () => { asked++; return { text: '不该被调用' }; };
  const CODE = 'K7MQ4XW9';
  for (const message of [CODE, '绑定qq']) {
    const res = await handleWebAgent(new Request(`https://${HOST}/api/agent/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.8' }, body: JSON.stringify({ message }),
    }), env, { now: () => NOW, ask });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /event: done/);
    assert.match(body, /\/account\/bind/);
    assert.match(body, /私聊发给 QQ 上的夹夹/);
    assert.doesNotMatch(body, /客服|K7MQ|4XW9/);
    // 固定回答不存库，随机 turnId 投票必然 404：done 带 fixed、不带 turnId，页面据此不显示「有用/没用」。
    const done = JSON.parse(body.split('event: done\ndata: ')[1]!.split('\n')[0]!) as Record<string, unknown>;
    assert.equal(done.fixed, true);
    assert.ok(!('turnId' in done), 'no turnId for an answer that is not stored');
  }
  assert.equal(asked, 0);
  assert.deepEqual(puts, []);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM rate_counters WHERE namespace LIKE 'web_guest:%'").get()!.n, 0);
  store.close();
});

test('answer sources list one concrete question and distinguish short titles (#1710)', () => {
  const question = 'metabot这个项目有啥优点吗，对比astrbot';
  const long = '架构清楚，插件边界也清楚。'.repeat(8);
  const hits = groundedSources(question, {
    entries: [],
    qa: [
      { id: '117d96cc', question, answer: '只有一句。', date: '2026-09-20', url: '/qa/117d96cc-metabot' },
      { id: '8ff63f48', question, answer: long, date: '2026-09-20', url: '/qa/8ff63f48-metabot' },
    ],
  }, 0);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.url, '/qa/8ff63f48-metabot');
  assert.equal(hits[0]?.subtitle, undefined);
  const text = edgeSourceAppendix('比较过了。', hits.map(s => ({ title: s.title, url: s.url!, ...(s.subtitle ? { subtitle: s.subtitle } : {}) })));
  assert.equal(text, '比较过了。\n\n来源：\n[metabot这个项目有啥优点吗，对比astrbot](/qa/8ff63f48-metabot)');
  assert.doesNotMatch(text, /117d96cc/);

  const short = groundedSources('看看', {
    entries: [],
    qa: [
      { id: 'aaa', question: '看看这个', answer: '先看仓库的目录结构，再决定从哪读。', date: '2026-09-20', url: '/qa/aaa-look' },
      { id: 'bbb', question: '看看这个', answer: '这条是在讲缓存怎么失效，不是仓库。', date: '2026-10-01', url: '/qa/bbb-look' },
    ],
  }, 0);
  assert.deepEqual(short.map(s => s.url), ['/qa/aaa-look', '/qa/bbb-look']);
  const lines = edgeSourceAppendix('看过了。', short.map(s => ({ title: s.title, url: s.url!, ...(s.subtitle ? { subtitle: s.subtitle } : {}) })));
  assert.match(lines, /\[看看这个\]\(\/qa\/aaa-look\)\n2026-09-20 · 先看仓库的目录结构/);
  assert.match(lines, /\[看看这个\]\(\/qa\/bbb-look\)\n2026-10-01 · 这条是在讲缓存怎么失效/);

  const fromSearch = searchContextSources({
    entries: [],
    qa: [
      { id: '117d96cc', question, answer: '只有一句。', date: '2026-09-20', url: '/qa/117d96cc-metabot' },
      { id: '8ff63f48', question, answer: long, date: '2026-09-20', url: '/qa/8ff63f48-metabot' },
    ],
  });
  assert.equal(fromSearch.length, 1);
  assert.equal(fromSearch[0]?.url, '/qa/8ff63f48-metabot');
});

test('/api/agent/chat resolves and flushes SSE chunks while ask() is still pending, then writes done and turnLog', async () => {
  const { store } = open();
  const env = agentEnv(store.db);
  const logs: { id: string; status: string; answer?: string }[] = [];
  const bg: Promise<unknown>[] = [];
  let releaseAsk!: () => void;
  const gate = new Promise<void>(resolve => { releaseAsk = resolve; });
  let askDone = false;

  const ask = async (input: { hooks: { onStatus(p: 'thinking' | 'search'): void; onText(d: string): void } }) => {
    input.hooks.onStatus('thinking');
    input.hooks.onText('先给结论，');
    await gate;
    input.hooks.onText('再补细节。');
    askDone = true;
    return { text: '先给结论，再补细节。' };
  };

  const res = await handleWebAgent(new Request(`https://${HOST}/api/agent/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.77' },
    body: JSON.stringify({ message: '流式响应测试' }),
  }), env, {
    now: () => NOW,
    ask: ask as never,
    turnLog: async log => { logs.push({ id: log.id, status: log.status, answer: log.answer }); },
    waitUntil: p => { bg.push(p); },
  });

  // Response must resolve before ask() completes.
  assert.equal(askDone, false);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.equal(bg.length, 1);

  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let seen = '';
  while (!seen.includes('event: status') || !seen.includes('先给结论，')) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    seen += dec.decode(chunk.value, { stream: true });
  }
  // First status + delta chunks arrived while ask() is still pending.
  assert.equal(askDone, false);
  assert.match(seen, /event: status\ndata: \{"phase":"thinking"\}/);
  assert.match(seen, /event: delta\ndata: \{"text":"先给结论，"\}/);

  // Release ask() and drain the rest of the stream.
  releaseAsk();
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    seen += dec.decode(chunk.value, { stream: true });
  }
  seen += dec.decode();
  assert.equal(askDone, true);
  assert.match(seen, /event: done/);
  assert.match(seen, /先给结论，再补细节。/);
  await Promise.all(bg);
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.status, 'ok');
  assert.equal(logs[0]?.answer, '先给结论，再补细节。');
  store.close();
});

test('/api/agent/chat handles unexpected ask() rejections cleanly before and after stream opens', async () => {
  const { store } = open();
  const env = agentEnv(store.db);

  // 1. Rejection before any SSE event -> 502 JSON, no unhandled rejection.
  const bgBefore: Promise<unknown>[] = [];
  const before = await handleWebAgent(new Request(`https://${HOST}/api/agent/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.78' },
    body: JSON.stringify({ message: '流开启前抛错' }),
  }), env, {
    now: () => NOW,
    ask: async () => { throw new Error('boom before stream'); },
    waitUntil: p => { bgBefore.push(p); },
  });
  assert.equal(before.status, 502);
  assert.deepEqual(await before.json(), { error: '夹夹暂时没有回答，请稍后再试', code: 'failed' });
  await Promise.all(bgBefore);

  // 2. Rejection after SSE stream opens -> SSE error event and clean stream close.
  const bgAfter: Promise<unknown>[] = [];
  let failAsk!: () => void;
  const gate = new Promise<void>(resolve => { failAsk = resolve; });
  const afterRes = await handleWebAgent(new Request(`https://${HOST}/api/agent/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.79' },
    body: JSON.stringify({ message: '流开启后抛错' }),
  }), env, {
    now: () => NOW,
    ask: (async (input: { hooks: { onStatus(p: 'thinking' | 'search'): void } }) => {
      input.hooks.onStatus('thinking');
      await gate;
      throw new Error('boom after stream');
    }) as never,
    waitUntil: p => { bgAfter.push(p); },
  });
  assert.equal(afterRes.status, 200);
  assert.match(afterRes.headers.get('content-type') ?? '', /text\/event-stream/);
  failAsk();
  const body = await afterRes.text();
  assert.match(body, /event: status\ndata: \{"phase":"thinking"\}/);
  assert.match(body, /event: error\ndata: \{"code":"failed"\}/);
  await Promise.all(bgAfter);
  store.close();
});
