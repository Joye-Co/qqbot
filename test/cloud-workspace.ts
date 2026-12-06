import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-cloud-workspace-'));
process.env.QQBOT_CONFIG_DIR = path.join(root, 'config');
process.env.QQBOT_DASHBOARD_DATA_DIR = path.join(root, 'dashboard');
fs.mkdirSync(process.env.QQBOT_CONFIG_DIR, { recursive: true });
const { fakeD1 } = await import('./fake-d1.js');
const { d1Sql } = await import('../src/db/sql.js');
const { cloudIndexKey, qqDigest, mergeMemberIndexes } = await import('../src/accounts/workspace-index.js');
const { runCloudWorkspace, WORKSPACE_SQL, BACKFILL_DAYS } = await import('../src/accounts/cloud-workspace.js');
const { runWorkspaceJob, WORKSPACE_CRON } = await import('../src/group-agent/workspace-job.js');
const { GROUP_AGENT_CRONS } = await import('../src/server/qqbot-app.js');
const { clearRawCache } = await import('../src/dashboard/cloud-projection.js');
const { messageIdAsync, storeDayOf } = await import('../src/dashboard/message-rules.js');
const { GroupIngest } = await import('../src/group-agent/ingest.js');
const { r2SegmentBucket } = await import('../src/sessions/r2-segments.js');
const worker = (await import('../gateway/worker/index.js')).default;
const groupWorker = (await import('../src/group-agent/worker.js')).default;
type SqlDb = import('../src/db/sql.js').SqlDb;
type SqlStatement = import('../src/db/sql.js').SqlStatement;
type SqlValue = import('../src/db/sql.js').SqlValue;
after(() => fs.rmSync(root, { recursive: true, force: true }));

const HOST = 'site.example.org';
const SECRET = 's'.repeat(43);
const T = '2026-10-15T02:00:00.000Z';
const NOW = Date.parse('2026-10-15T06:00:00.000Z');
const DAY = 86_400_000;
const SINCE = '2026-10-10T00:00:00.000Z';
const A = 111000111, B = 222000222, C = 333000333;
const TOKEN_A = 'a'.repeat(43);

const g = (userId: number, t: string, text: string, extra: Record<string, unknown> = {}) => ({ t, kind: 'group', role: 'user', userId, groupId: 10, nick: 'n', text, ...extra }) as any;
const bot = (userId: number, t: string, text: string, turnId: string, groupId = 10) => ({ t, kind: 'group', role: 'bot', userId, groupId, nick: 'bot', text, turnId, outcome: 'answer' }) as any;
const LOG = [
  g(A, '2026-10-05T01:00:00.000Z', '分界之前：缓存怎么做？', { turnId: '1' }),
  bot(A, '2026-10-05T01:00:20.000Z', '答：先测量', '1'),
  g(A, '2026-10-11T01:00:00.000Z', '分界之后：向量库选哪个？', { turnId: '2' }),
  bot(A, '2026-10-11T01:00:20.000Z', '答：看规模', '2'),
  g(A, '2026-10-12T01:00:00.000Z', '别的群的问题', { groupId: 20, turnId: '3' }),
  bot(A, '2026-10-12T01:00:20.000Z', '答：别的群', '3', 20),
  g(A, '2026-10-14T23:00:00.000Z', '闲聊，没有回答'),
  g(A, '2026-10-15T01:00:00.000Z', '今天的问题：怎么重试？', { turnId: '4' }),
  bot(A, '2026-10-15T01:00:20.000Z', '答：先写幂等键', '4'),
  g(A, '2026-10-15T02:00:00.000Z', 'Jev判一判 这条不算'),
  g(B, '2026-10-15T03:00:00.000Z', 'B 的问题', { turnId: '5' }),
  bot(B, '2026-10-15T03:00:20.000Z', '答：B', '5'),
];

/** A Workers R2 binding over a Map, for both the segments and the workspace objects. Lists in pages of two. */
function fakeR2() {
  const objects = new Map<string, { bytes: Uint8Array; meta: Record<string, string> }>();
  const enc = new TextEncoder(), dec = new TextDecoder();
  const ops = { get: 0, put: 0, delete: 0 };
  return {
    objects, ops,
    text: (key: string) => dec.decode(objects.get(key)!.bytes),
    async head(key: string) { const o = objects.get(key); return o ? { size: o.bytes.byteLength, customMetadata: o.meta } : null; },
    async put(key: string, value: Uint8Array | string, options?: any) {
      if (options?.onlyIf?.etagDoesNotMatch === '*' && objects.has(key)) return null;
      ops.put++;
      objects.set(key, { bytes: typeof value === 'string' ? enc.encode(value) : Uint8Array.from(value), meta: options?.customMetadata ?? {} });
      return {};
    },
    async get(key: string) { ops.get++; const o = objects.get(key); return o ? { arrayBuffer: async () => o.bytes.slice().buffer, text: async () => dec.decode(o.bytes) } : null; },
    async delete(key: string) { ops.delete++; objects.delete(key); },
    async list({ prefix, startAfter, cursor, include }: { prefix: string; startAfter?: string; cursor?: string; include?: string[] }) {
      const keys = [...objects.keys()].filter(k => k.startsWith(prefix) && (!startAfter || k > startAfter)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = keys.slice(start, start + 2);
      const truncated = start + 2 < keys.length;
      return { objects: page.map(key => ({ key, ...(include?.includes('customMetadata') ? { customMetadata: objects.get(key)!.meta } : {}) })), truncated, ...(truncated ? { cursor: String(start + 2) } : {}) };
    },
  };
}

/** What the group object archives: every group-10 row, the way #334's ingest writes them (one call per message). */
async function ingest(r2: ReturnType<typeof fakeR2>, rows: any[]) {
  const writer = new GroupIngest({ bucket: r2SegmentBucket(r2 as any), dashboardGroups: [] });
  for (const row of rows.filter(r => r.groupId === 10)) await writer.ingest([row]);
}

function setup() {
  clearRawCache();
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys=ON');
  for (const file of fs.readdirSync('gateway/migrations').filter(n => n.endsWith('.sql')).sort()) raw.exec(fs.readFileSync(path.join('gateway/migrations', file), 'utf8'));
  const hash = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
  for (const [id, mail, token] of [['uA', 'a@example.org', TOKEN_A], ['uB', 'b@example.org', 'b'.repeat(43)]]) {
    raw.prepare("INSERT INTO users(id, email, created_at, status) VALUES (?,?,?,'active')").run(id, mail, T);
    raw.prepare('INSERT INTO user_sessions VALUES (?,?,?,?,?)').run(hash(token), id, T, '2026-12-15T00:00:00.000Z', T);
  }
  for (const [user, qq] of [['uA', A], ['uB', B]] as const) {
    raw.prepare("INSERT INTO qq_bindings(user_id,qq_id,status,bound_at) VALUES (?,?,'bound',?)").run(user, qq, T);
    raw.prepare('INSERT INTO group_membership VALUES (?,1,?)').run(qq, T);
  }
  const r2 = fakeR2();
  const sql = d1Sql(fakeD1(raw));
  const env = { DB: fakeD1(raw), ALLOWED_HOSTS: HOST, ACCOUNT_SECRET: SECRET, SESSION_BUCKET: r2 };
  return { raw, sql, r2, env };
}
const setSince = (raw: DatabaseSync, since = SINCE) => raw.prepare("INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('cloud_workspace', 'since', ?, ?)").run(since, since);
const run = (s: ReturnType<typeof setup>, at = NOW, sql: SqlDb = s.sql) => runCloudWorkspace({ sql, bucket: s.r2 as any, groups: [10], now: () => at });
const cloudObject = (s: ReturnType<typeof setup>, userId: string) => JSON.parse(s.r2.text(cloudIndexKey(userId)));

async function call(env: any, pathname: string, token = TOKEN_A) {
  const res = await worker.fetch(new Request(`https://${HOST}${pathname}`, { headers: { cookie: `qb_user=${token}` } }), env);
  return { status: res.status, body: await res.json().catch(() => null) as any };
}

test('the cloud object writes bound members for the cloud groups after the cut-off, with no QQ numbers', async () => {
  const s = setup();
  setSince(s.raw);
  await ingest(s.r2, LOG);
  const r = await run(s);
  assert.equal(r.status, 'built');
  assert.deepEqual({ written: r.written, removed: r.removed, backfilling: r.backfilling }, { written: 2, removed: 0, backfilling: 0 });
  for (const [user, qq] of [['uA', A], ['uB', B]] as const) {
    const object = cloudObject(s, user);
    assert.equal(object.qq, await qqDigest(qq));
    assert.deepEqual(object.private, []);
  }
  assert.deepEqual(cloudObject(s, 'uA').group.map((i: any) => [i.question, i.answer ?? null]), [['今天的问题：怎么重试？', '答：先写幂等键'], ['闲聊，没有回答', null], ['分界之后：向量库选哪个？', '答：看规模']]);
  assert.deepEqual(cloudObject(s, 'uB').group.map((i: any) => [i.question, i.answer ?? null]), [['B 的问题', '答：B']]);
  assert.equal(cloudObject(s, 'uA').group[0].id, await messageIdAsync(LOG[7]));
  const everything = [...s.r2.objects.keys()].filter(k => k.startsWith('workspace/')).map(k => k + s.r2.text(k)).join('\n');
  assert.doesNotMatch(everything, new RegExp(`${A}|${B}`));
  const meta = s.raw.prepare("SELECT key, value FROM kv_state WHERE namespace = 'cloud_workspace' ORDER BY key").all().map((r: any) => `${r.key}=${r.value}`).join('\n');
  assert.doesNotMatch(meta, /问题|答：|111000111/);
});

test('#1172 第 2 步: with the group whole in D1 the objects come from group_messages, flagged rows as the segments hold them', async () => {
  const extra = [
    // The member's own private-knowledge question stays in their object; an uncertain answer pairs with nothing; a document answer pairs.
    g(A, '2026-10-13T01:00:00.000Z', '收录：内部资料 怎么部署？', { turnId: '6', privateKnowledge: true }),
    { ...bot(A, '2026-10-13T01:00:20.000Z', '结果不明的回答', '6'), turnId: undefined, commitTurn: '6', delivery: 'uncertain' },
    g(A, '2026-10-13T02:00:00.000Z', '文档里的问题', { turnId: '7' }),
    { ...bot(A, '2026-10-13T02:00:20.000Z', '读了文档的回答', '7'), privateKnowledge: true },
  ];
  const rows = [...LOG, ...extra];
  const reference = setup();
  setSince(reference.raw);
  await ingest(reference.r2, rows);
  assert.equal((await run(reference)).status, 'built');
  // The same rows through the real ingest path with D1 (the dual write), into segments this job does not see.
  const s = setup();
  setSince(s.raw);
  const writer = new GroupIngest({ sql: s.sql, bucket: r2SegmentBucket(fakeR2() as any), dashboardGroups: [] });
  for (const row of rows.filter(r => r.groupId === 10)) await writer.ingest([row]);
  s.raw.prepare("INSERT INTO kv_state (namespace, key, value, updated_at) VALUES ('group_messages_backfill', '10', json_object('through_day', '2026-10-14', 'live_day', '2026-10-14', 'complete', 1, 'copied', 0), ?)").run(T);
  const logs: string[] = [];
  const opts = { sql: s.sql, bucket: s.r2 as any, groups: [10], now: () => NOW, log: (event: string, data: Record<string, unknown>) => logs.push(JSON.stringify({ event, ...data })) };
  const r = await runCloudWorkspace(opts);
  assert.equal(r.status, 'built');
  assert.equal(r.written, 2);
  for (const user of ['uA', 'uB']) assert.deepEqual(cloudObject(s, user), { ...cloudObject(reference, user), at: cloudObject(s, user).at }, user);
  const items = new Map(cloudObject(s, 'uA').group.map((i: any) => [i.question, i.answer ?? null]));
  assert.equal(items.get('收录：内部资料 怎么部署？'), null);
  assert.equal(items.get('文档里的问题'), '读了文档的回答');
  assert.equal([...s.r2.objects.keys()].some(k => k.startsWith('cloud-groups/')), false, 'no segment here to read');
  assert.equal(logs.some(l => l.includes('group_messages_read_failed')), false);
  const rerun = await runCloudWorkspace(opts);
  assert.deepEqual({ status: rerun.status, written: rerun.written }, { status: 'built', written: 0 }, 'the first rerun sees the objects it wrote');
  assert.equal((await runCloudWorkspace(opts)).status, 'unchanged', 'the D1 stamps stand in for the listed keys');
  await writer.ingest([g(A, '2026-10-15T04:00:00.000Z', '新的问题', { turnId: '8' })]);
  assert.equal((await runCloudWorkspace(opts)).status, 'built');
  assert.equal(cloudObject(s, 'uA').group[0].question, '新的问题');
});

test('the reader keeps each object only for the QQ bound now, and merges without duplicates', async () => {
  const s = setup();
  setSince(s.raw);
  await ingest(s.r2, LOG);
  await run(s);
  s.raw.prepare("UPDATE qq_bindings SET qq_id=? WHERE user_id='uA'").run(C);
  s.raw.prepare('INSERT INTO group_membership VALUES (?,1,?)').run(C, T);
  assert.deepEqual((await call(s.env, '/api/workspace/questions')).body.sources, { group: 0, private: 0, web: 0 });
  const one = { v: 1, qq: 'q'.repeat(64), at: '1', group: [{ id: 'a'.repeat(24), t: '2026-10-01T00:00:00.000Z', question: 'x' }], private: [] };
  const two = { ...one, at: '2', group: [{ id: 'b'.repeat(24), t: '2026-10-02T00:00:00.000Z', question: 'y' }, one.group[0]] };
  assert.deepEqual(mergeMemberIndexes([one, two])!.group.map(i => i.question), ['y', 'x']);
  assert.equal(mergeMemberIndexes([undefined, one]), one);
});

test('idempotent: an unchanged run writes nothing, a new message rewrites only its member, unbinding deletes', async () => {
  const s = setup();
  setSince(s.raw);
  await ingest(s.r2, LOG);
  await run(s);
  const puts = s.r2.ops.put;
  assert.equal((await run(s, NOW + 60_000)).status, 'built', 'the first rerun sees the objects it wrote');
  assert.equal(s.r2.ops.put, puts);
  const gets = s.r2.ops.get;
  assert.equal((await run(s, NOW + 120_000)).status, 'unchanged');
  assert.equal(s.r2.ops.get, gets, 'an unchanged run reads no object');
  const before = s.r2.text(cloudIndexKey('uB'));
  await ingest(s.r2, [g(A, '2026-10-15T05:00:00.000Z', '又一个问题', { turnId: '6' }), bot(A, '2026-10-15T05:00:20.000Z', '又一个回答', '6')]);
  const r = await run(s, NOW + 180_000);
  assert.deepEqual({ written: r.written, unchanged: r.unchanged }, { written: 1, unchanged: 1 });
  assert.equal(s.r2.text(cloudIndexKey('uB')), before);
  assert.equal(cloudObject(s, 'uA').group[0].answer, '又一个回答');
  // The next day the window moves on; older items stay as they were.
  const next = await run(s, NOW + DAY);
  assert.equal(next.written, 0);
  assert.equal(cloudObject(s, 'uA').group.length, 4);
  s.raw.prepare("UPDATE qq_bindings SET status='unbound', unbound_at=? WHERE user_id='uB'").run(T);
  const gone = await run(s, NOW + DAY + 60_000);
  assert.equal(gone.removed, 1);
  assert.equal(s.r2.objects.has(cloudIndexKey('uB')), false);
});

test('a new or rebound member is filled backwards to the cut-off, a few days per run', async () => {
  const s = setup();
  const since = new Date(NOW - 20 * DAY).toISOString();
  setSince(s.raw, since);
  const old = Array.from({ length: 20 }, (_, i) => [
    g(A, new Date(NOW - (19 - i) * DAY - 3600_000).toISOString(), `第 ${i} 天的问题`, { turnId: `d${i}` }),
    bot(A, new Date(NOW - (19 - i) * DAY - 3500_000).toISOString(), `第 ${i} 天的回答`, `d${i}`),
  ]).flat();
  await ingest(s.r2, old);
  let runs = 0, r;
  do { r = await run(s, NOW + runs * 60_000); runs++; } while (r.backfilling && runs < 10);
  assert.equal(r.backfilling, 0);
  assert.ok(runs >= Math.ceil(20 / BACKFILL_DAYS), `took ${runs} runs`);
  assert.equal(cloudObject(s, 'uA').group.length, 20);
  assert.equal(cloudObject(s, 'uA').group[0].question, '第 19 天的问题');
  assert.equal(s.r2.objects.get(cloudIndexKey('uA'))!.meta.from, storeDayOf(since));
  // Rebound to another QQ: the old items go at once, and the new QQ's are filled again.
  s.raw.prepare("UPDATE qq_bindings SET qq_id=? WHERE user_id='uA'").run(C);
  await run(s, NOW + 20 * 60_000);
  assert.deepEqual(cloudObject(s, 'uA').group, []);
  assert.equal(cloudObject(s, 'uA').qq, await qqDigest(C));
});

test('the first run sets the cut-off and it never moves; a missed day is caught up', async () => {
  const s = setup();
  await ingest(s.r2, LOG);
  await run(s);
  const since = (s.raw.prepare("SELECT value FROM kv_state WHERE namespace = 'cloud_workspace' AND key='since'").get() as any).value;
  assert.equal(since, new Date(NOW).toISOString());
  assert.deepEqual(cloudObject(s, 'uA').group, [], 'nothing from before the first run');
  await ingest(s.r2, [g(A, new Date(NOW + 3600_000).toISOString(), '分界后第一条', { turnId: '7' })]);
  // Three days without a run: the next one reads back to the last finished day.
  await ingest(s.r2, [g(A, new Date(NOW + DAY).toISOString(), '没跑的那天', { turnId: '8' })]);
  await run(s, NOW + 3 * DAY);
  assert.deepEqual(cloudObject(s, 'uA').group.map((i: any) => i.question), ['没跑的那天', '分界后第一条']);
  assert.equal((s.raw.prepare("SELECT value FROM kv_state WHERE namespace = 'cloud_workspace' AND key='since'").get() as any).value, since);
});

test('one run at a time: a live lease locks, an expired one is taken over', async () => {
  const s = setup();
  setSince(s.raw);
  s.raw.prepare("INSERT INTO job_leases(job_name, owner, lease_until, cursor, updated_at) VALUES ('cloud_workspace', 'other', ?, NULL, ?)").run(NOW + 60_000, new Date(NOW).toISOString());
  assert.deepEqual(await run(s), { status: 'locked' });
  assert.equal((await run(s, NOW + 120_000)).status, 'built');
  assert.equal(s.raw.prepare("SELECT count(*) AS n FROM job_leases WHERE job_name='cloud_workspace'").get()!.n, 0, 'released');
});

test('the job runs only when CLOUD_CONTENT names workspace, on its own cron', async () => {
  const s = setup();
  const logs: string[] = [];
  assert.equal(await runWorkspaceJob({ CLOUD_CONTENT: 'knowledge,qa' } as any, e => logs.push(e)), undefined);
  assert.equal(await runWorkspaceJob({ CLOUD_CONTENT: 'workspace', DB: s.env.DB } as any, e => logs.push(e)), undefined);
  assert.deepEqual(logs, ['cloud_workspace_unavailable']);
  const env = { CLOUD_CONTENT: 'workspace', CLOUD_GROUPS: '10', DASHBOARD_GROUPS: '10,20', DB: s.env.DB, SESSION_BUCKET: s.r2 } as any;
  assert.equal((await runWorkspaceJob(env, () => {}))!.status, 'built');
  const waited: Promise<unknown>[] = [];
  await groupWorker.scheduled({ cron: WORKSPACE_CRON }, env, { waitUntil: p => waited.push(p) });
  assert.equal(waited.length, 1);
  assert.equal(((await waited[0]) as any).status, 'built');
  assert.ok(GROUP_AGENT_CRONS.includes(WORKSPACE_CRON));
});

// ---------------------------------------------------------------- query plans

type Plan = { sql: string; steps: string[] };
function recorder(sql: SqlDb, db: DatabaseSync, plans: Map<string, Plan>): SqlDb {
  const record = (text: string, values: SqlValue[]) => {
    if (!plans.has(text)) plans.set(text, { sql: text, steps: (db.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...values) as { detail: string }[]).map(r => r.detail) });
  };
  type Rec = SqlStatement & { inner: SqlStatement; text: string; values: SqlValue[] };
  const wrap = (inner: SqlStatement, text: string, values: SqlValue[] = []): Rec => ({
    inner, text, values,
    bind: (...v: SqlValue[]) => wrap(inner.bind(...v), text, v),
    first: () => { record(text, values); return inner.first(); },
    all: () => { record(text, values); return inner.all(); },
    run: () => { record(text, values); return inner.run(); },
  }) as Rec;
  return {
    prepare: text => wrap(sql.prepare(text), text),
    batch: statements => { for (const s of statements) record((s as Rec).text, (s as Rec).values); return sql.batch(statements.map(s => (s as Rec).inner)); },
  };
}

/**
 * Accepted scans, each with its reason:
 * - every live binding, once per run: the job writes one object per bound member and the bindings are part of the
 *   skip fingerprint. The partial index qq_bindings_live_user holds exactly the bound rows, so no unbound row is read.
 *   The origin's sync (#735) runs the same query.
 */
const ALLOWED_SCANS = [
  { sql: WORKSPACE_SQL.bound, step: 'SCAN qq_bindings USING INDEX qq_bindings_live_user' },
];

test('query plans: every statement of the writer uses an index', async () => {
  const s = setup();
  await ingest(s.r2, LOG);
  const plans = new Map<string, Plan>();
  const sql = recorder(s.sql, s.raw, plans);
  await run(s, NOW, sql);
  await run(s, NOW + 60_000, sql);
  if (process.env.PRINT_PLANS) for (const p of plans.values()) console.log(`${p.sql}\n  ${p.steps.join('\n  ')}\n`);
  for (const needed of Object.values(WORKSPACE_SQL)) assert.ok(plans.has(needed), needed);
  const scans = [...plans.values()].flatMap(p => p.steps.filter(st => /^SCAN /.test(st) && !/^SCAN CONSTANT ROW/.test(st)).map(step => ({ sql: p.sql, step })));
  assert.deepEqual(scans, ALLOWED_SCANS);
});
