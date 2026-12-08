import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-edge-contributor-settings-'));
process.env.QQBOT_CONFIG_DIR = path.join(root, 'config');
process.env.QQBOT_DASHBOARD_DATA_DIR = path.join(root, 'dashboard');
fs.mkdirSync(process.env.QQBOT_CONFIG_DIR, { recursive: true });

const { fakeD1 } = await import('./fake-d1.js');
const { d1Sql } = await import('../src/db/sql.js');
const { accountDb } = await import('../src/accounts/account-db.js');
const { LoginService, DEFAULT_LIMITS } = await import('../src/accounts/login.js');
const { emptyBreakdown } = await import('../src/contributors/levels.js');
const { pseudonymHashAsync } = await import('../src/dashboard/message-rules.js');
const { clearPublicReads, routeMode, routeModeForPath } = await import('../gateway/worker/route-table.js');
const { clearProjectionCache } = await import('../gateway/worker/projection-cache.js');
const worker = (await import('../gateway/worker/index.js')).default;
const groupWorker = (await import('../src/group-agent/worker.js')).default;

const opened: { close(): void }[] = [];
after(() => { for (const s of opened) try { s.close(); } catch {} try { fs.rmSync(root, { recursive: true, force: true }); } catch {} });

const GATEWAY_KEY = 'test-gateway-key-not-real';
const HOST = 'site.example.test';
const SECRET = 's'.repeat(43);
const PSEUDONYM_SECRET = 'p'.repeat(32);
const T = '2026-10-01T00:00:00.000Z';
const QA = 987654321, QB = 123450987, QC = 555000111;
const id = (c: string) => c.repeat(24);

function database() {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys=ON');
  const files = fs.readdirSync('gateway/migrations').filter(name => name.endsWith('.sql')).sort();
  for (const file of files) {
    if (file === '0090_unified_contributors.sql' && !files.some(f => f.startsWith('0088_'))) {
      raw.exec('CREATE TABLE IF NOT EXISTS kv_state (namespace TEXT NOT NULL CHECK(length(namespace) BETWEEN 1 AND 64), key TEXT NOT NULL CHECK(length(key) BETWEEN 1 AND 128), value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (namespace, key)) STRICT');
    }
    raw.exec(fs.readFileSync(path.join('gateway/migrations', file), 'utf8'));
  }
  return raw;
}

const msg = (mid: string, role: 'user' | 'bot', speaker: string, text: string) => ({ id: mid, t: T, role, speaker, text });
const q1 = msg(id('1'), 'user', '群友1', '记忆怎么做？'), a1 = msg(id('1').replace(/^./, 'f'), 'bot', 'bot', '先分层。');
const q2 = msg(id('2'), 'user', '群友5', '另一件事'), a2 = msg(id('2').replace(/^./, 'f'), 'bot', 'bot', '看场景。');
const messages = [q1, a1, q2, a2];
const entry = (eid: string, title: string, sources: string[], updatedAt = T) => ({
  id: eid, title, conclusion: '结论。', points: ['要点'], type: 'method', discussion: null, topicId: null, step: null, asOf: '2026-09-20', mayExpire: false,
  status: 'published', featured: true, sourceIds: sources, relatedIds: [], revisions: [{ at: T, summary: '初稿' }], createdAt: T, updatedAt,
});
const entries = [entry('older', '较早的答案', [q1.id]), entry('newer', '较新的答案', [q1.id, q2.id], '2026-10-02T00:00:00.000Z'), entry('other', '别人的答案', [q2.id])];
const member = (rank: 1 | 2 | 3 | 4, score: number, months: number, rankedUpOn?: string) => ({
  score, rank, months, joinedFrom: 'qq' as const, breakdown: { ...emptyBreakdown(), answer: Math.floor(score / 10), useful: 1, interview: score > 50 ? 1 : 0 }, ...(rankedUpOn ? { rankedUpOn } : {}),
});
const snapshot = { version: 1 as const, computedAt: T, thresholds: [0, 20, 50, 120], members: { 群友1: member(3, 52, 7, '2026-10-02'), 群友5: member(1, 4, 4), 群友7: member(2, 17, 2) } };

async function seed(raw: DatabaseSync) {
  for (const m of messages) raw.prepare('INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)').run(m.id, m.t, m.role, m.speaker, m.text);
  raw.prepare('INSERT INTO public_turns(question_id, answer_id, linked_by) VALUES (?,?,?)').run(q1.id, a1.id, 'recorded');
  raw.prepare('INSERT INTO public_turns(question_id, answer_id, linked_by) VALUES (?,?,?)').run(q2.id, a2.id, 'recorded');
  for (const e of entries) {
    raw.prepare(`INSERT INTO entries(id, title, conclusion, points, type, discussion, topic_id, step, as_of, may_expire, status, featured, created_at, updated_at)
      VALUES (?,?,?,?,?,NULL,NULL,NULL,?,0,'published',1,?,?)`).run(e.id, e.title, e.conclusion, JSON.stringify(e.points), e.type, e.asOf, e.createdAt, e.updatedAt);
    for (const s of e.sourceIds) raw.prepare('INSERT INTO entry_sources(entry_id, source_id) VALUES (?,?)').run(e.id, s);
    raw.prepare('INSERT INTO entry_revisions(entry_id, at, summary) VALUES (?,?,?)').run(e.id, T, '初稿');
  }
  for (const [qq, seq] of [[QA, 1], [QB, 5], [QC, 7]] as const) raw.prepare('INSERT INTO dashboard_pseudonyms(hash, seq) VALUES (?,?)').run(await pseudonymHashAsync(PSEUDONYM_SECRET, qq), seq);
}

function seedSnapshot(raw: DatabaseSync) {
  for (const [label, m] of Object.entries(snapshot.members)) {
    raw.prepare(`INSERT INTO contributor_stats(label, rank, months, ranked_up_on, score, answer, useful, correction, interview, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(label, m.rank, m.months, m.rankedUpOn ?? null, m.score, m.breakdown.answer, m.breakdown.useful, m.breakdown.correction, m.breakdown.interview, T);
  }
  raw.prepare("INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('contributors', 'thresholds', ?, ?) ON CONFLICT(namespace, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
    .run(JSON.stringify(snapshot.thresholds), T);
}

async function setup(over: Record<string, unknown> = {}) {
  clearPublicReads();
  clearProjectionCache();
  const raw = database();
  await seed(raw);
  const store = accountDb(d1Sql(fakeD1(raw)));
  const outbox: string[] = [];
  const login = new LoginService(store, SECRET, () => async (_to, code) => { outbox.push(code); return true; }, DEFAULT_LIMITS, () => Date.now());
  const signIn = async (email: string) => {
    await login.start(email, 'ip');
    const r = await login.verify(email, outbox.at(-1)!);
    assert.equal(r.status, 'ok');
    return r.status === 'ok' ? r : (undefined as never);
  };
  const a = await signIn('named@example.org'), b = await signIn('hider@example.org'), e = await signIn('email-only@example.org');
  for (const [user, qq] of [[a.userId, QA], [b.userId, QB]] as const) {
    raw.prepare("INSERT INTO qq_bindings(user_id, qq_id, status, bound_at) VALUES (?,?,'bound',?)").run(user, qq, T);
    raw.prepare('INSERT INTO group_membership(qq_id, in_group, checked_at) VALUES (?,1,?)').run(qq, T);
  }
  const lookups: number[] = [];
  const GROUP_JOBS = {
    fetch: async (request: Request) => {
      if (new URL(request.url).pathname === '/contributors/label') lookups.push(JSON.parse(await request.clone().text()).qqId);
      return groupWorker.fetch(request, { DB: fakeD1(raw), DASHBOARD_PSEUDONYM_SECRET: PSEUDONYM_SECRET } as any);
    },
  };
  const env: Record<string, unknown> = {
    DB: fakeD1(raw), ALLOWED_HOSTS: HOST, GATEWAY_KEY, UPSTREAM_ORIGIN: 'https://origin.example', ACCOUNTS_AT_EDGE: '1', ACCOUNT_SECRET: SECRET,
    EDGE_ROUTES: 'public-entries,public-projection,contributors', GROUP_JOBS, ...over,
  };
  const edge = async (p: string, cookie?: string, body?: unknown, extra: Record<string, string> = {}) => {
    clearPublicReads();
    const init: RequestInit = body === undefined ? { headers: { 'x-real-ip': '203.0.113.10', ...(cookie ? { cookie } : {}), ...extra } }
      : { method: 'POST', headers: { 'x-real-ip': '203.0.113.10', origin: `https://${HOST}`, 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...extra }, body: JSON.stringify(body) };
    const r = await worker.fetch(new Request(`https://${HOST}${p}`, init), env);
    const text = await r.text();
    return { status: r.status, body: JSON.parse(text), text };
  };
  return { raw, store, a, b, e, env, lookups, edge, asA: `qb_user=${a.token}`, asB: `qb_user=${b.token}`, asE: `qb_user=${e.token}` };
}

const LEAK = new RegExp(`${QA}|${QB}|${QC}|@example\\.org`);
const noTime = (body: any) => body?.attribution ? { ...body, attribution: { ...body.attribution, updatedAt: '' } } : body;
const count = (raw: DatabaseSync, table: string) => (raw.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

test('#858 route table: contributors is migrated to always route to the Worker (#1742)', () => {
  for (const p of ['/api/public/contributors', '/api/workspace/attribution', '/api/workspace/level']) assert.equal(routeModeForPath({}, p), 'worker', p);
  assert.equal(routeMode({ ROUTE_CONTRIBUTORS: 'origin' }, 'contributors'), 'worker');
});

test('#858 Worker: attribution settings validate inputs and update public responses immediately', async () => {
  const s = await setup();
  seedSnapshot(s.raw);
  assert.equal((await s.edge('/api/workspace/attribution')).status, 401);
  assert.deepEqual((await s.edge('/api/workspace/attribution', s.asA)).body, { attribution: null, canEnable: true });
  assert.deepEqual((await s.edge('/api/workspace/attribution', s.asE)).body, { attribution: null, canEnable: false });
  assert.equal((await s.edge('/api/workspace/attribution', s.asE, { enabled: true, name: '路人甲' })).status, 403);
  for (const body of [{ enabled: 'yes' }, { enabled: true, name: '群友 3' }, { enabled: true, name: '张三', link: 'http://x.example' }, { enabled: true, name: '张三', extra: 1 }]) {
    assert.equal((await s.edge('/api/workspace/attribution', s.asA, body)).status, 400, JSON.stringify(body));
  }

  const on = await s.edge('/api/workspace/attribution', s.asA, { enabled: true, name: '张三', link: 'https://example.net/zs' });
  assert.equal(on.status, 200);
  assert.deepEqual(noTime(on.body), { ok: true, attribution: { enabled: true, name: '张三', link: 'https://example.net/zs', updatedAt: '' } });
  assert.deepEqual(s.lookups, [QA]);
  assert.deepEqual(s.raw.prepare('SELECT account_id AS user_id, qq_id, label FROM contributor_profiles WHERE label IS NOT NULL').all().map(r => ({ ...r })), [{ user_id: s.a.userId, qq_id: QA, label: '群友1' }]);
  assert.equal((await s.edge(`/api/public/conversations?id=${q1.id}`)).body.items[0].question.speaker, '张三');
  assert.equal((await s.edge('/api/workspace/attribution', s.asB, { enabled: true, name: '张三' })).status, 409);

  const off = await s.edge('/api/workspace/attribution', s.asA, { enabled: false });
  assert.equal(off.status, 200);
  assert.equal(off.body.attribution.enabled, false);
  assert.notEqual((await s.edge(`/api/public/conversations?id=${q1.id}`)).body.items[0].question.speaker, '张三');
  for (const r of [on, off]) assert.doesNotMatch(r.text, LEAK);
});

test('#858 Worker: the contributor page returns profile, entries, level, and 404 once turned off', async () => {
  const s = await setup();
  seedSnapshot(s.raw);
  assert.equal((await s.edge('/api/workspace/attribution', s.asA, { enabled: true, name: '张三', link: 'https://example.net/zs' })).status, 200);
  assert.equal((await s.edge('/api/public/contributors?name=nobody')).status, 404);
  assert.equal((await s.edge('/api/public/contributors')).status, 400);
  assert.equal((await s.edge('/api/public/contributors?name=a&name=b')).status, 400);
  assert.equal((await s.edge('/api/public/contributors?name=%E5%BC%A0%E4%B8%89&x=1')).status, 400);

  const page = await s.edge('/api/public/contributors?name=%E5%BC%A0%E4%B8%89');
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.text, LEAK);
  assert.deepEqual([page.body.name, page.body.link, page.body.total, page.body.entries.map((x: any) => x.id), page.body.level], ['张三', 'https://example.net/zs', 2, ['newer', 'older'], { rank: 3, name: '填坑人', months: 7 }]);
  assert.equal('revisions' in page.body.entries[0], false);
  assert.equal((await s.edge('/api/workspace/level', s.asA, { hidden: true })).status, 200);
  assert.equal('level' in (await s.edge('/api/public/contributors?name=%E5%BC%A0%E4%B8%89')).body, false);
  assert.equal((await s.edge('/api/workspace/attribution', s.asA, { enabled: false })).status, 200);
  const gone = await s.edge('/api/public/contributors?name=%E5%BC%A0%E4%B8%89');
  assert.deepEqual([gone.status, gone.body], [404, { error: '没有这位贡献者' }]);
  assert.equal((await s.edge('/api/public/contributors?name=x', undefined, {})).status, 405);
});

test('#858 Worker: my level with score and breakdown, level-up once, hiding immediately', async () => {
  const s = await setup();
  seedSnapshot(s.raw);
  const first = await s.edge('/api/workspace/level', s.asA);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.levelUp, { rank: 3, name: '填坑人' });
  assert.equal(first.body.level.score, 52);
  assert.deepEqual(first.body.level.next, { rank: 4, name: '引路人', need: 68 }, 'the copied thresholds, not the defaults');
  assert.equal((await s.edge('/api/workspace/level', s.asA)).body.levelUp, null);
  assert.equal((await s.edge('/api/workspace/level', s.asE)).body.level, null);

  assert.equal((await s.edge(`/api/public/conversations?id=${q2.id}`)).body.items[0].question.level.rank, 1);
  const hide = await s.edge('/api/workspace/level', s.asB, { hidden: true });
  assert.deepEqual([hide.status, hide.body], [200, { ok: true, hidden: true }]);
  assert.deepEqual(s.raw.prepare('SELECT label FROM contributor_profiles WHERE account_id = ?').all(s.b.userId).map(r => ({ ...r })), [{ label: '群友5' }]);
  assert.equal('level' in (await s.edge(`/api/public/conversations?id=${q2.id}`)).body.items[0].question, false);
  assert.deepEqual((await s.edge('/api/workspace/level', s.asB, { hidden: false })).body, { ok: true, hidden: false });
  assert.equal((await s.edge(`/api/public/conversations?id=${q2.id}`)).body.items[0].question.level.rank, 1);
  assert.equal((await s.edge('/api/workspace/level', s.asE, { hidden: true })).status, 200);

  for (const body of [{}, { hidden: 'yes' }, { hidden: true, x: 1 }, null]) {
    assert.equal((await s.edge('/api/workspace/level', s.asA, body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await s.edge('/api/workspace/level', undefined, { hidden: true })).status, 401);
});

test('#858 Worker: requests the settings refuse, and what happens without GROUP_JOBS or copied scores', async () => {
  const s = await setup();
  seedSnapshot(s.raw);
  for (const p of ['/api/workspace/attribution', '/api/workspace/level']) {
    const cross = await s.edge(p, s.asA, { hidden: true, enabled: false }, { origin: 'https://evil.example' });
    assert.deepEqual([cross.status, cross.body], [403, { error: '请求来源不合法' }]);
    const del = await worker.fetch(new Request(`https://${HOST}${p}`, { method: 'DELETE', headers: { cookie: s.asA } }), s.env);
    assert.equal(del.status, 405);
  }
  assert.equal(count(s.raw, 'contributor_profiles'), 0);
  const withoutFlag = await setup({ ACCOUNTS_AT_EDGE: undefined });
  seedSnapshot(withoutFlag.raw);
  assert.equal((await withoutFlag.edge('/api/workspace/level', withoutFlag.asA)).status, 200);
  assert.equal((await withoutFlag.edge('/api/workspace/attribution', withoutFlag.asA)).status, 200);

  const unbound = await setup({ GROUP_JOBS: undefined });
  seedSnapshot(unbound.raw);
  assert.equal((await unbound.edge('/api/workspace/attribution', unbound.asA, { enabled: true, name: '张三' })).status, 200);
  assert.equal((unbound.raw.prepare('SELECT count(*) AS n FROM contributor_profiles WHERE label IS NOT NULL').get() as { n: number }).n, 0);
  const hide = await unbound.edge('/api/workspace/level', unbound.asB, { hidden: true });
  assert.deepEqual([hide.status, hide.body], [503, { error: '工作台暂时不可用' }]);
  assert.equal((unbound.raw.prepare('SELECT count(*) AS n FROM contributor_profiles WHERE level_hidden = 1').get() as { n: number }).n, 0);
  assert.equal((await unbound.edge('/api/workspace/level', unbound.asA)).status, 503);

  const empty = await setup();
  const none = await empty.edge('/api/workspace/level', empty.asA);
  assert.deepEqual([none.status, none.body], [200, { hidden: false, level: null, levelUp: null }]);
});

test('#858 group Worker: the pseudonym of one QQ id, read only, through the service binding path', async () => {
  const raw = database();
  await seed(raw);
  const ask = (body: unknown, env: Record<string, unknown> = { DB: fakeD1(raw), DASHBOARD_PSEUDONYM_SECRET: PSEUDONYM_SECRET }, method = 'POST') =>
    groupWorker.fetch(new Request('https://group-jobs/contributors/label', { method, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) }), env as any);
  assert.deepEqual(await (await ask({ qqId: QB })).json(), { label: '群友5' });
  const before = count(raw, 'dashboard_pseudonyms');
  assert.deepEqual(await (await ask({ qqId: 42424242 })).json(), { label: null });
  assert.equal(count(raw, 'dashboard_pseudonyms'), before, 'never assigns');
  for (const bad of [{}, { qqId: '1' }, { qqId: 0 }, { qqId: 1.5 }, { qqId: 1, x: 1 }]) assert.equal((await ask(bad)).status, 400, JSON.stringify(bad));
  assert.equal((await ask(undefined, undefined, 'GET')).status, 404);
  assert.equal((await ask({ qqId: QB }, { DB: fakeD1(raw) })).status, 503, 'no secret');
  assert.equal((await ask({ qqId: QB }, { DASHBOARD_PSEUDONYM_SECRET: PSEUDONYM_SECRET })).status, 503, 'no database');
  const text = await (await ask({ qqId: QA })).text();
  assert.doesNotMatch(text, LEAK);
});

test('0090_unified_contributors migration backfills legacy tables idempotently and enforces SQL hygiene', () => {
  const migrationSql = fs.readFileSync('gateway/migrations/0090_unified_contributors.sql', 'utf8');
  // Match test/account-d1-schema.ts hygiene rule directly on 0090.
  const cleaned = migrationSql.replace(/--.*$/gm, '').replace(/\bCREATE TRIGGER\b[\s\S]*?\bEND;/gi, '');
  const body = cleaned.replace(/\bINSERT\s+INTO\s+["'`]?\w+["'`]?(?:\s*\([^;]*\))?\s+SELECT\b[\s\S]*?;/gi, '');
  for (const banned of [/\bINSERT\b/i, /\bPRAGMA\b/i, /\bBEGIN\b/i, /\bCOMMIT\b/i]) {
    assert.doesNotMatch(body, banned, `0090_unified_contributors.sql: ${banned}`);
  }

  const setupBefore0090 = () => {
    const raw = new DatabaseSync(':memory:');
    raw.exec('PRAGMA foreign_keys=ON');
    const files = fs.readdirSync('gateway/migrations').filter(name => name.endsWith('.sql')).sort();
    for (const file of files) {
      if (file >= '0090_') break;
      raw.exec(fs.readFileSync(path.join('gateway/migrations', file), 'utf8'));
    }
    if (!files.some(f => f.startsWith('0088_'))) {
      raw.exec('CREATE TABLE IF NOT EXISTS kv_state (namespace TEXT NOT NULL CHECK(length(namespace) BETWEEN 1 AND 64), key TEXT NOT NULL CHECK(length(key) BETWEEN 1 AND 128), value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (namespace, key)) STRICT');
    }
    return raw;
  };

  const raw = setupBefore0090();
  opened.push(raw);
  const ts1 = '2026-10-01T01:00:00.000Z';
  const ts2 = '2026-10-01T02:00:00.000Z';
  const ts3 = '2026-10-01T03:00:00.000Z';
  raw.prepare('INSERT INTO users(id, email, created_at, status) VALUES (?,?,?,?)').run('u1', 'u1@test.local', T, 'active');
  raw.prepare('INSERT INTO users(id, email, created_at, status) VALUES (?,?,?,?)').run('u2', 'u2@test.local', T, 'active');
  raw.prepare('INSERT INTO users(id, email, created_at, status) VALUES (?,?,?,?)').run('u3', 'u3@test.local', T, 'active');
  // Legacy rows: u2 disabled with the same name_key as u1 enabled (valid in 0022's partial unique index).
  raw.prepare('INSERT INTO attributions(user_id, name, name_key, link, enabled, updated_at) VALUES (?,?,?,?,?,?)').run('u1', 'Alice', 'alice', 'https://example.com/a', 1, ts1);
  raw.prepare('INSERT INTO attributions(user_id, name, name_key, link, enabled, updated_at) VALUES (?,?,?,?,?,?)').run('u2', 'Alice', 'alice', 'https://example.com/old', 0, ts3);
  raw.prepare('INSERT INTO level_display(user_id, hidden, seen_rank, updated_at) VALUES (?,?,?,?)').run('u1', 1, 3, ts2);
  raw.prepare('INSERT INTO level_display(user_id, hidden, seen_rank, updated_at) VALUES (?,?,?,?)').run('u3', 0, 2, ts1);
  raw.prepare('INSERT INTO contributor_labels(user_id, qq_id, label, updated_at) VALUES (?,?,?,?)').run('u1', QA, '群友1', T);
  raw.prepare('INSERT INTO contributor_labels(user_id, qq_id, label, updated_at) VALUES (?,?,?,?)').run('u3', QB, '群友5', ts2);
  raw.prepare('INSERT INTO contributor_levels(label, rank, months, ranked_up_on) VALUES (?,?,?,?)').run('群友1', 3, 7, '2026-10-02');
  raw.prepare('INSERT INTO contributor_levels(label, rank, months, ranked_up_on) VALUES (?,?,?,?)').run('群友5', 1, 2, null);
  raw.prepare('INSERT INTO contributor_scores(label, score, answer, useful, correction, interview) VALUES (?,?,?,?,?,?)').run('群友1', 52, 5, 1, 0, 1);
  raw.prepare('INSERT INTO contributor_scores(label, score, answer, useful, correction, interview) VALUES (?,?,?,?,?,?)').run('群友7', 17, 1, 1, 0, 0);
  // Insert thresholds out of rank order to check ORDER BY rank.
  for (const [rank, min] of [[4, 120], [2, 20], [1, 0], [3, 50]] as const) {
    raw.prepare('INSERT INTO contributor_thresholds(rank, min_score) VALUES (?,?)').run(rank, min);
  }

  raw.exec(migrationSql);

  const profiles = raw.prepare('SELECT * FROM contributor_profiles ORDER BY account_id').all() as Record<string, unknown>[];
  assert.deepEqual(
    profiles.map(({ updated_at: _u, ...rest }) => rest),
    [
      {
        account_id: 'u1',
        qq_id: QA,
        label: '群友1',
        attribution_name: 'Alice',
        attribution_name_key: 'alice',
        attribution_link: 'https://example.com/a',
        attribution_enabled: 1,
        level_hidden: 1,
        seen_rank: 3,
      },
      {
        account_id: 'u2',
        qq_id: null,
        label: null,
        attribution_name: 'Alice',
        attribution_name_key: null,
        attribution_link: 'https://example.com/old',
        attribution_enabled: 0,
        level_hidden: 0,
        seen_rank: 0,
      },
      {
        account_id: 'u3',
        qq_id: QB,
        label: '群友5',
        attribution_name: null,
        attribution_name_key: null,
        attribution_link: null,
        attribution_enabled: 0,
        level_hidden: 0,
        seen_rank: 2,
      },
    ],
  );
  assert.equal(profiles[0].updated_at, ts2);

  const stats = (raw.prepare('SELECT label, rank, months, ranked_up_on, score, answer, useful, correction, interview FROM contributor_stats ORDER BY label').all() as Record<string, unknown>[]).map(r => ({ ...r }));
  assert.deepEqual(stats, [
    { label: '群友1', rank: 3, months: 7, ranked_up_on: '2026-10-02', score: 52, answer: 5, useful: 1, correction: 0, interview: 1 },
    { label: '群友5', rank: 1, months: 2, ranked_up_on: null, score: 0, answer: 0, useful: 0, correction: 0, interview: 0 },
    { label: '群友7', rank: 0, months: 0, ranked_up_on: null, score: 17, answer: 1, useful: 1, correction: 0, interview: 0 },
  ]);

  const kvRow = raw.prepare("SELECT value FROM kv_state WHERE namespace = 'contributors' AND key = 'thresholds'").get() as { value: string };
  assert.deepEqual(JSON.parse(kvRow.value), [0, 20, 50, 120]);

  // Idempotency: mutate target tables, then re-run only the backfill INSERT statements from 0090.
  raw.prepare("UPDATE contributor_profiles SET attribution_name = 'Alice Updated' WHERE account_id = 'u1'").run();
  raw.prepare("UPDATE contributor_stats SET score = 99 WHERE label = '群友1'").run();
  raw.prepare("UPDATE kv_state SET value = '[0,10,30,90]' WHERE namespace = 'contributors' AND key = 'thresholds'").run();
  const backfillSql = migrationSql.match(/\bINSERT\s+INTO\b[\s\S]*?;/gi)!.join('\n');
  raw.exec(backfillSql);
  assert.equal((raw.prepare("SELECT attribution_name FROM contributor_profiles WHERE account_id = 'u1'").get() as { attribution_name: string }).attribution_name, 'Alice Updated');
  assert.equal((raw.prepare("SELECT score FROM contributor_stats WHERE label = '群友1'").get() as { score: number }).score, 99);
  assert.equal((raw.prepare("SELECT value FROM kv_state WHERE namespace = 'contributors' AND key = 'thresholds'").get() as { value: string }).value, '[0,10,30,90]');

  // Empty contributor_thresholds must not write an empty '[]' thresholds entry into kv_state.
  const emptyDb = setupBefore0090();
  opened.push(emptyDb);
  emptyDb.exec(migrationSql);
  assert.equal(emptyDb.prepare("SELECT value FROM kv_state WHERE namespace = 'contributors' AND key = 'thresholds'").get(), undefined);
});
