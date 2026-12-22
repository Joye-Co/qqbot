import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-workspace-edge-'));
process.env.QQBOT_CONFIG_DIR = path.join(root, 'config');
process.env.QQBOT_DASHBOARD_DATA_DIR = path.join(root, 'dashboard');
fs.mkdirSync(process.env.QQBOT_CONFIG_DIR, { recursive: true });
const { fakeD1 } = await import('./fake-d1.js');
const { indexKey, qqDigest } = await import('../src/accounts/workspace-index.js');
const { routeModeForPath } = await import('../gateway/worker/route-table.js');
const worker = (await import('../gateway/worker/index.js')).default;
after(() => fs.rmSync(root, { recursive: true, force: true }));

const HOST = 'site.example.org';
const SECRET = 's'.repeat(43);
const T = '2026-10-15T02:00:00.000Z';
const RECENT = new Date(Date.now() - 2 * 86_400_000).toISOString();
const A = 111000111, B = 222000222;
const TOKEN_A = 'a'.repeat(43), TOKEN_E = 'e'.repeat(43);

const idOf = (i: number) => crypto.createHash('sha256').update(`msg-${i}`).digest('hex').slice(0, 24);
const PUBLIC = [idOf(0), idOf(1), idOf(4), idOf(10)];

function memoryBucket() {
  const objects = new Map<string, { body: string; meta: Record<string, string> }>();
  return {
    objects,
    async get(key: string) { const o = objects.get(key); return o ? { text: async () => o.body } : null; },
    async head(key: string) { const o = objects.get(key); return o ? { customMetadata: o.meta, size: o.body.length } : null; },
    async put(key: string, body: string, opts: any) { objects.set(key, { body, meta: opts?.customMetadata ?? {} }); return {}; },
    async delete(key: string) { objects.delete(key); },
    async list({ prefix }: { prefix: string }) { return { objects: [...objects.keys()].filter(k => k.startsWith(prefix)).map(key => ({ key })), truncated: false }; },
  };
}

async function setup() {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys=ON');
  for (const file of fs.readdirSync('gateway/migrations').filter(n => n.endsWith('.sql')).sort()) raw.exec(fs.readFileSync(path.join('gateway/migrations', file), 'utf8'));
  const hash = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
  for (const [id, mail, token] of [['uA', 'a@example.org', TOKEN_A], ['uE', 'e@example.org', TOKEN_E], ['uB', 'b@example.org', 'b'.repeat(43)]]) {
    raw.prepare("INSERT INTO users(id, email, created_at, status) VALUES (?,?,?,'active')").run(id, mail, T);
    raw.prepare('INSERT INTO user_sessions VALUES (?,?,?,?,?)').run(hash(token), id, T, '2099-01-01T00:00:00.000Z', T);
  }
  for (const [user, qq] of [['uA', A], ['uB', B]] as const) {
    raw.prepare("INSERT INTO qq_bindings(user_id,qq_id,status,bound_at) VALUES (?,?,'bound',?)").run(user, qq, T);
    raw.prepare('INSERT INTO group_membership VALUES (?,1,?)').run(qq, T);
  }
  for (const id of PUBLIC) raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(id, '2026-09-01T00:00:00.000Z', 'user', '群友1', '公开的问题');
  raw.prepare('INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?)').run('t1', '话题', '', null, 0, T, T);
  raw.prepare('INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?)').run('t1-s0', '入门', '', 't1', 0, T, T);
  raw.prepare(`INSERT INTO entries(id, title, conclusion, points, type, discussion, topic_id, step, as_of, may_expire, status, featured, created_at, updated_at)
    VALUES ('entry-1','缓存','先测量再缓存。','[]','method',NULL,'t1',0,'2026-09-10',0,'published',0,?,?)`).run(RECENT, RECENT);
  raw.prepare("INSERT INTO entry_sources(entry_id, source_id) VALUES ('entry-1', ?)").run(idOf(0));
  raw.prepare("INSERT INTO entry_revisions(entry_id, at, summary) VALUES ('entry-1', ?, '初稿')").run(RECENT);
  const report = { id: 'f'.repeat(64), kind: 'weekly', date: '2026-10-12', from: '2026-10-06', to: '2026-10-12', content: '本周回顾', sourceIds: [idOf(0)], publicId: 'weekly-2026-10-06-2026-10-12' };
  raw.prepare("INSERT INTO public_reports(id, kind, date, body) VALUES (?, 'weekly', '2026-10-12', ?)").run(report.id, JSON.stringify(report));
  raw.prepare("INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id, qa_code) VALUES (?, '2026-09-01T00:00:00.000Z', 'user', '群友1', '公开的问题', 1, ?)").run(idOf(1), idOf(1).slice(0, 8));
  raw.prepare("INSERT INTO agent_threads(id, user_id, origin, title, created_at, updated_at) VALUES ('th1','uA','web','网页对话',?,?)").run(T, T);
  raw.prepare("INSERT INTO agent_thread_turns(thread_id, user_id, id, at, question, answer) VALUES ('th1','uA','w1','2026-09-09T00:00:00.000Z','网页上问的','网页上答的')").run();
  const bucket = memoryBucket();
  await bucket.put(indexKey('uA'), JSON.stringify({
    v: 1,
    qq: await qqDigest(A, SECRET),
    at: T,
    group: [
      { id: idOf(0), t: '2026-09-01T00:00:00.000Z', question: '我的问题：缓存怎么做？', answer: '答：缓存' },
      { id: idOf(1), t: '2026-09-02T00:00:00.000Z', question: '我的问题：向量库选哪个？', answer: '答：向量库' },
      { id: idOf(2), t: '2026-09-03T00:00:00.000Z', question: '我的问题：还没公开的', answer: '答：还没公开' },
    ],
    private: [{ id: 'turn-1', t: '2026-09-08T00:00:00.000Z', question: '私聊问的', answer: '私聊答的' }],
  }), {});
  await bucket.put(indexKey('uB'), JSON.stringify({
    v: 1, qq: await qqDigest(B, SECRET), at: T,
    group: [{ id: idOf(4), t: '2026-09-06T00:00:00.000Z', question: 'B 的问题', answer: '答：B' }],
    private: [],
  }), {});
  const env = { DB: fakeD1(raw), ALLOWED_HOSTS: HOST, ACCOUNT_SECRET: SECRET, SESSION_BUCKET: bucket, PUBLIC_SITE_URL: 'https://site.example.org' };
  return { raw, env, bucket };
}

async function call(env: any, method: string, pathname: string, opts: { token?: string; body?: unknown; site?: string } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.token) headers.cookie = `qb_user=${opts.token}`;
  if (opts.site) headers['sec-fetch-site'] = opts.site;
  const res = await worker.fetch(new Request(`https://${HOST}${pathname}`, { method, headers, ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}) }), env);
  return { status: res.status, body: await res.json().catch(() => null) as any };
}

test('my questions from the Worker filter by source, page, and hide other users', async () => {
  const { env } = await setup();
  for (const q of ['', '?source=group', '?source=private', '?source=web', '?page=2']) {
    const res = await call(env, 'GET', `/api/workspace/questions${q}`, { token: TOKEN_A });
    assert.equal(res.status, 200, q);
  }
  const first = await call(env, 'GET', '/api/workspace/questions', { token: TOKEN_A });
  assert.deepEqual(first.body.items.map((i: any) => [i.source, i.status]), [['web', 'only_you'], ['private', 'only_you'], ['group', 'private_group'], ['group', 'public'], ['group', 'entry']]);
  assert.match(first.body.items[3].url, /^https:\/\/site\.example\.org\/qa\/[0-9a-f]{8,23}-/);
  assert.equal(first.body.items[4].url, 'https://site.example.org/entries?id=entry-1');
  assert.doesNotMatch(JSON.stringify(first.body), new RegExp(`${A}|B 的`));
  assert.deepEqual((await call(env, 'GET', '/api/workspace/questions', { token: TOKEN_E })).body, { member: false, items: [], total: 0, page: 1, pageSize: 20, sources: { group: 0, private: 0, web: 0 } });
  assert.equal((await call(env, 'GET', '/api/workspace/questions')).status, 401);
  assert.equal((await call(env, 'GET', '/api/workspace/questions?page=0', { token: TOKEN_A })).status, 400);
  assert.equal((await call(env, 'GET', '/api/workspace/questions?userId=uB', { token: TOKEN_A })).status, 400);
});

test('an object built for another QQ is not shown, and a missing one shows web turns only', async () => {
  const { env, bucket, raw } = await setup();
  raw.prepare("UPDATE qq_bindings SET qq_id=? WHERE user_id='uA'").run(333000333);
  raw.prepare('INSERT INTO group_membership VALUES (?,1,?)').run(333000333, T);
  const stale = await call(env, 'GET', '/api/workspace/questions', { token: TOKEN_A });
  assert.deepEqual(stale.body.items.map((i: any) => i.source), ['web']);
  bucket.objects.clear();
  assert.deepEqual((await call(env, 'GET', '/api/workspace/questions', { token: TOKEN_A })).body.sources, { group: 0, private: 0, web: 1 });
  assert.equal((await call({ ...env, SESSION_BUCKET: undefined }, 'GET', '/api/workspace/questions', { token: TOKEN_A })).status, 503);
});

test('withdraw: only my own public message, once; email accounts and cross-site requests are refused', async () => {
  const { env, raw } = await setup();
  const post = (body: unknown, token = TOKEN_A, site?: string) => call(env, 'POST', '/api/workspace/withdraw', { token, body, ...(site ? { site } : {}) });
  assert.equal((await post({ questionId: idOf(1), reason: '想撤回' })).status, 200);
  assert.equal((await post({ questionId: idOf(1) })).status, 409);
  assert.equal((await post({ questionId: idOf(2) })).status, 404, 'not public');
  assert.equal((await post({ questionId: idOf(4) })).status, 404, "someone else's");
  assert.equal((await post({ questionId: 'nope' })).status, 400);
  assert.equal((await post({ questionId: idOf(0) }, TOKEN_E)).status, 403);
  assert.equal((await post({ questionId: idOf(0) }, TOKEN_A, 'cross-site')).status, 403);
  assert.deepEqual(raw.prepare('SELECT user_id, question_id, reason, status FROM withdrawal_requests ORDER BY question_id').all().map(r => ({ ...r })),
    [{ user_id: 'uA', question_id: idOf(1), reason: '想撤回', status: 'pending' }]);
  const listed = await call(env, 'GET', '/api/workspace/questions?source=group', { token: TOKEN_A });
  assert.deepEqual(listed.body.items.map((i: any) => [i.id, i.withdrawal]), [[idOf(2), null], [idOf(1), 'pending'], [idOf(0), null]]);
});

test('updates and seen; route table checks', async () => {
  const { env } = await setup();
  const res = await call(env, 'GET', '/api/workspace/updates', { token: TOKEN_A });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.newEntries.map((e: any) => e.id), ['entry-1']);
  assert.equal('revisions' in res.body.newEntries[0], false);
  assert.equal(res.body.latestWeekly.content, '本周回顾');
  assert.equal((await call(env, 'POST', '/api/workspace/seen', { token: TOKEN_A })).status, 200);
  const afterRes = await call(env, 'GET', '/api/workspace/updates', { token: TOKEN_A });
  assert.deepEqual(afterRes.body.newEntries, []);
  assert.equal((await call(env, 'GET', '/api/workspace/seen', { token: TOKEN_A })).status, 405);
  assert.equal((await call({ ...env, ACCOUNTS_AT_EDGE: undefined }, 'GET', '/api/workspace/updates', { token: TOKEN_A })).status, 200);
  assert.equal(routeModeForPath({}, '/api/workspace/withdraw'), 'worker');
  assert.equal(routeModeForPath({}, '/api/workspace/questions'), 'worker');
});
