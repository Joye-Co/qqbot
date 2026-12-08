import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { d1Sql, type SqlDb } from '../src/db/sql.js';
import { fakeD1 } from './fake-d1.js';
import { openMigratedD1, openMigratedDb } from './helpers/migrated-d1.js';

const { d1QqMemory } = await import('../src/web-agent/qq-memory-d1.js');

const QQ = 123456;

function d1(): { raw: DatabaseSync; sql: SqlDb } {
  const { db, sql } = openMigratedD1();
  return { raw: db, sql };
}

test('d1QqMemory builds memory and thread list scoped to private QQ and current epoch', async () => {
  const { raw, sql } = d1();
  raw.prepare("INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('conversation_epochs', ?, '1', '2026-10-01T00:00:00.000Z')").run(`private:${QQ}`);
  const put = raw.prepare("INSERT INTO conversation_turns (scope, id, time, question, answer, epoch, outcome) VALUES (?,?,?,?,?,?,'answer')");
  put.run(`private:${QQ}`, 'old', '2026-10-01T00:00:00.000Z', '问题old', '回答old', 0);
  for (let i = 0; i < 5; i++) put.run(`private:${QQ}`, `t${i}`, `2026-10-0${i + 2}T00:00:00.000Z`, `问题t${i}`, `回答t${i}`, 1);
  put.run('private:99', 'other', '2026-10-03T00:00:00.000Z', '问题other', '回答other', 0);
  put.run(`group:10:${QQ}`, 'group', '2026-10-03T00:00:00.000Z', '问题group', '回答group', 0);
  put.run(`private:${QQ}`, 'legacy', '2026-10-04T00:00:00.000Z', '旧问题', '旧回答', 0);

  const edge = d1QqMemory(sql);
  assert.match(await edge.recent(QQ), /问题t4/);
  assert.doesNotMatch(await edge.recent(QQ), /问题old|问题other|问题group|旧问题/);
  assert.equal((await edge.latest!(QQ)).length, 7);
  assert.doesNotMatch(JSON.stringify(await edge.latest!(QQ)), new RegExp(String(QQ)));

  const tight = d1QqMemory(sql, 150);
  assert.match(await tight.recent(QQ), /更早或过长的问答未自动带入/);
});

test('rows with non-answer outcome are excluded and web turns write idempotently at current epoch', async () => {
  const { raw, sql } = d1();
  raw.prepare("INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('conversation_epochs', ?, '1', '2026-10-01T00:00:00.000Z')").run(`private:${QQ}`);
  raw.prepare("INSERT INTO conversation_turns (scope, id, time, question, answer, epoch, outcome) VALUES (?,?,?,?,?,1,'answer')").run(`private:${QQ}`, 'sure', '2026-10-02T00:00:00.000Z', '问题sure', '回答sure');
  raw.prepare("INSERT INTO conversation_turns (scope, id, time, question, answer, epoch, outcome) VALUES (?,?,?,?,?,1,'refused')").run(`private:${QQ}`, 'refused', '2026-10-03T00:00:00.000Z', '问题refused', '不予回答');
  const edge = d1QqMemory(sql);
  assert.match(await edge.recent(QQ), /问题sure/);
  assert.doesNotMatch(await edge.recent(QQ), /问题refused/);
  assert.deepEqual((await edge.latest!(QQ)).map(t => t.id), ['sure']);

  await edge.add(QQ, { id: 'web-1', time: '2026-10-05T00:00:00.000Z', question: '网页上问的 data:image/png;base64,AAAA', answer: '网页上的回答' });
  await edge.add(QQ, { id: 'web-1', time: '2026-10-05T00:00:00.000Z', question: '重复', answer: '重复' });
  assert.equal((raw.prepare("SELECT count(*) AS n FROM conversation_turns WHERE id='web-1'").get() as { n: number }).n, 1);
  assert.equal((raw.prepare("SELECT epoch FROM conversation_turns WHERE id='web-1'").get() as { epoch: number }).epoch, 1);
});

test('the edge reader swallows a D1 failure as an empty memory', async () => {
  const broken = { prepare() { throw new Error('D1 down'); }, batch: async () => { throw new Error('D1 down'); } } as unknown as SqlDb;
  const edge = d1QqMemory(broken);
  assert.equal(await edge.recent(QQ), '');
  assert.deepEqual(await edge.latest!(QQ), []);
  await edge.add(QQ, { id: 'x', time: '2026-10-05T00:00:00.000Z', question: '问', answer: '答' });
});

test('a bound member chats in the QQ thread using D1 directly and fetch is never called', async () => {
  const { handleWebAgent } = await import('../src/web-agent/edge-http.js');
  const { USER_COOKIE } = await import('../src/accounts/auth-api.js');
  const HOST = 'site.example', NOW = Date.parse('2026-10-15T02:00:00Z'), T = new Date(NOW).toISOString();
  const db = openMigratedDb();
  try {
    db.prepare("INSERT INTO users(id, email, created_at, status) VALUES (?,?,?,'active')").run('user-1', 'a@example.org', T);
    const token = 'm'.repeat(43);
    db.prepare('INSERT INTO user_sessions VALUES (?,?,?,?,?)').run(crypto.createHash('sha256').update(token).digest('hex'), 'user-1', T, '2026-12-15T00:00:00.000Z', T);
    db.prepare("INSERT INTO qq_bindings(user_id,qq_id,status,bound_at) VALUES (?,?,'bound',?)").run('user-1', QQ, T);
    db.prepare('INSERT INTO group_membership VALUES (?,1,?)').run(QQ, T);
    db.prepare("INSERT INTO conversation_turns (scope, id, time, question, answer, epoch, outcome) VALUES (?,?,?,?,?,0,'answer')").run(`private:${QQ}`, 'qq-1', '2026-10-14T00:00:00.000Z', 'QQ 里问过的问题', 'QQ 里的回答');
    const env = { DB: fakeD1(db), ALLOWED_HOSTS: HOST, ACCOUNT_SECRET: 's'.repeat(43), WEB_AGENT_AT_EDGE: '1' };
    const origin = (async () => { throw new Error('fetch must not be called'); }) as unknown as typeof fetch;
    let context = '';
    const ask = async (input: { context: string }) => { context = input.context; return { text: '边缘的回答' }; };
    const headers = { 'content-type': 'application/json', cookie: `${USER_COOKIE}=${token}`, 'x-real-ip': '198.51.100.20' };
    const res = await handleWebAgent(new Request(`https://${HOST}/api/agent/chat`, { method: 'POST', headers, body: JSON.stringify({ message: '接着 QQ 里的话题', threadId: 'qq' }) }),
      env, { now: () => NOW, ask: ask as any, fetch: origin });
    assert.equal(res.status, 200, await res.clone().text());
    assert.match(await res.text(), /"threadId":"qq"/);
    assert.match(context, /QQ 里问过的问题/);
    const thread = await handleWebAgent(new Request(`https://${HOST}/api/agent/threads/qq`, { headers }), env, { now: () => NOW, fetch: origin });
    assert.equal(thread.status, 200);
    const body = await thread.text();
    assert.deepEqual((JSON.parse(body) as { turns: { question: string }[] }).turns.map(t => t.question), ['QQ 里问过的问题', '接着 QQ 里的话题']);
    assert.doesNotMatch(body, new RegExp(String(QQ)));
    // #1004: the QQ thread has no read mark at the edge either.
    assert.deepEqual((({ lastReadAt, unread }) => ({ lastReadAt, unread }))((JSON.parse(body) as { thread: { lastReadAt: unknown; unread: unknown } }).thread), { lastReadAt: null, unread: false });
    const read = await handleWebAgent(new Request(`https://${HOST}/api/agent/threads/qq/read`, { method: 'POST', headers }), env, { now: () => NOW, fetch: origin });
    assert.equal(read.status, 404);
  } finally {
    db.close();
  }
});
