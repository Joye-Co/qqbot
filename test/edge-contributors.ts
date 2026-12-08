import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-edge-contributors-'));
process.env.QQBOT_CONFIG_DIR = path.join(root, 'config');
process.env.QQBOT_DASHBOARD_DATA_DIR = path.join(root, 'dashboard');
fs.mkdirSync(process.env.QQBOT_CONFIG_DIR, { recursive: true });

const { fakeD1 } = await import('./fake-d1.js');
const { d1Sql } = await import('../src/db/sql.js');
const { accountDb } = await import('../src/accounts/account-db.js');
const { LoginService, DEFAULT_LIMITS } = await import('../src/accounts/login.js');
const { emptyBreakdown, DEFAULT_THRESHOLDS } = await import('../src/contributors/levels.js');
const { nicknameMaps } = await import('../gateway/worker/public-projection-route.js');
const { clearPublicReads } = await import('../gateway/worker/route-table.js');
const { clearProjectionCache } = await import('../gateway/worker/projection-cache.js');
const worker = (await import('../gateway/worker/index.js')).default;

const opened: { close(): void }[] = [];
after(() => { for (const s of opened) try { s.close(); } catch {} try { fs.rmSync(root, { recursive: true, force: true }); } catch {} });

const GATEWAY_KEY = 'test-gateway-key-not-real';
const HOST = 'site.example.test';
const SECRET = 's'.repeat(43);
const T = '2026-10-01T00:00:00.000Z';
// Synthetic QQ ids. None may appear in any response.
const QA = 987654321, QB = 123450987, QC = 555000111;
const id = (c: string) => c.repeat(24);
const REPORT = 'ab'.repeat(32);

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
const q1 = msg(id('1'), 'user', '群友1', '小明明问：记忆怎么做？'), a1 = msg(id('1').replace(/^./, 'f'), 'bot', 'bot', '先分层。');
const q2 = msg(id('2'), 'user', '群友5', 'Tom 问的另一件事'), a2 = msg(id('2').replace(/^./, 'f'), 'bot', 'bot', '看场景。');
const s1 = msg(id('3'), 'user', '群友5', '补充一句：小明明说得对');
const c0 = msg(id('4'), 'user', '群友1', '先说背景');
const messages = [q1, a1, q2, a2, s1, c0];
const entry = (eid: string, title: string, sources: string[]) => ({
  id: eid, title, conclusion: '结论。', points: ['要点'], type: 'method', discussion: null, topicId: null, step: null, asOf: '2026-09-20', mayExpire: false,
  status: 'published', featured: true, sourceIds: sources, relatedIds: [], revisions: [{ at: T, summary: '初稿' }], createdAt: T, updatedAt: T,
});
const entries = [entry('both-sources', '两个来源', [q1.id, q2.id, s1.id]), entry('one-source', '一个来源', [q1.id])];
const weekly = { id: 'r1', kind: 'weekly', date: '2026-10-04', from: '2026-09-28', to: '2026-10-04', content: '周报', publicId: REPORT, sourceIds: [], generatedSummary: true };
const member = (rank: 1 | 2 | 3 | 4, score: number, months: number, rankedUpOn?: string) => ({ score, rank, months, joinedFrom: 'qq' as const, breakdown: { ...emptyBreakdown(), answer: Math.floor(score / 10) }, ...(rankedUpOn ? { rankedUpOn } : {}) });
const snapshot = { version: 1 as const, computedAt: T, thresholds: [...DEFAULT_THRESHOLDS], members: { 群友1: member(3, 52, 7, '2026-10-02'), 群友5: member(1, 4, 4), 群友7: member(2, 17, 2, '2026-09-30') } };
const L1 = { rank: 1, name: '路过', months: 4 }, L3 = { rank: 3, name: '填坑人', months: 7 };

function seed(raw: DatabaseSync) {
  for (const m of messages) raw.prepare('INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)').run(m.id, m.t, m.role, m.speaker, m.text);
  raw.prepare('INSERT INTO public_turns(question_id, answer_id, linked_by) VALUES (?,?,?)').run(q1.id, a1.id, 'recorded');
  raw.prepare('INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)').run(q2.id, a2.id, 'recorded', JSON.stringify([c0.id]));
  raw.prepare('INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id, qa_code) VALUES (?,?,?,?,?,1,?)').run(q1.id, q1.t, q1.role, q1.speaker, q1.text, q1.id.slice(0, 8));
  raw.prepare('INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id, qa_code) VALUES (?,?,?,?,?,1,?)').run(q2.id, q2.t, q2.role, q2.speaker, q2.text, q2.id.slice(0, 8));
  const nicks: Record<number, string> = { 1: '小明明', 5: 'Tom' };
  for (const seq of [1, 5, 7] as const) raw.prepare('INSERT INTO dashboard_pseudonyms(hash, seq, nick) VALUES (?,?,?)').run(String(seq).repeat(16), seq, nicks[seq] ?? null);
  raw.prepare('INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES (?,?,?,NULL,0,?,?)').run('memory', '记忆', '', T, T);
  raw.prepare("INSERT INTO topic_labels(kind, content_id, topic_id, status, source, locked, updated_at) VALUES ('qa', ?, 'memory', 'applied', 'human', 1, ?)").run(q1.id, T);
  for (const e of entries) {
    raw.prepare(`INSERT INTO entries(id, title, conclusion, points, type, discussion, topic_id, step, as_of, may_expire, status, featured, created_at, updated_at)
      VALUES (?,?,?,?,?,NULL,NULL,NULL,?,0,'published',1,?,?)`).run(e.id, e.title, e.conclusion, JSON.stringify(e.points), e.type, e.asOf, e.createdAt, e.updatedAt);
    for (const s of e.sourceIds) raw.prepare('INSERT INTO entry_sources(entry_id, source_id) VALUES (?,?)').run(e.id, s);
    raw.prepare('INSERT INTO entry_revisions(entry_id, at, summary) VALUES (?,?,?)').run(e.id, T, '初稿');
  }
  raw.prepare('INSERT INTO public_reports(id, kind, date, body) VALUES (?,?,?,?)').run(REPORT, 'weekly', weekly.date, JSON.stringify(weekly));
  for (const [label, m] of Object.entries(snapshot.members)) {
    raw.prepare(`INSERT INTO contributor_stats(label, rank, months, ranked_up_on, score, answer, useful, correction, interview, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(label, m.rank, m.months, m.rankedUpOn ?? null, m.score, m.breakdown.answer, m.breakdown.useful, m.breakdown.correction, m.breakdown.interview, T);
  }
  raw.prepare("INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('contributors', 'thresholds', ?, ?) ON CONFLICT(namespace, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
    .run(JSON.stringify(snapshot.thresholds), T);
}

async function setup() {
  clearPublicReads();
  clearProjectionCache();
  const raw = database();
  seed(raw);
  const store = accountDb(d1Sql(fakeD1(raw)));
  const outbox: string[] = [];
  const login = new LoginService(store, SECRET, () => async (_to, code) => { outbox.push(code); return true; }, DEFAULT_LIMITS, () => Date.now());
  const signIn = async (email: string) => {
    await login.start(email, 'ip');
    const r = await login.verify(email, outbox.at(-1)!);
    assert.equal(r.status, 'ok');
    return r.status === 'ok' ? r : (undefined as never);
  };
  const a = await signIn('named@example.org'), b = await signIn('hider@example.org');
  for (const [user, qq] of [[a.userId, QA], [b.userId, QB]] as const) {
    raw.prepare("INSERT INTO qq_bindings(user_id, qq_id, status, bound_at) VALUES (?,?,'bound',?)").run(user, qq, T);
    raw.prepare('INSERT INTO group_membership(qq_id, in_group, checked_at) VALUES (?,1,?)').run(qq, T);
  }
  const env = { DB: fakeD1(raw), ALLOWED_HOSTS: HOST, GATEWAY_KEY, UPSTREAM_ORIGIN: 'https://origin.example', EDGE_ROUTES: 'public-entries,public-projection,contributors', ACCOUNTS_AT_EDGE: '1', ACCOUNT_SECRET: SECRET };
  const edge = async (p: string, cookie?: string) => {
    clearPublicReads();
    const r = await worker.fetch(new Request(`https://${HOST}${p}`, { headers: { 'x-real-ip': '203.0.113.10', ...(cookie ? { cookie } : {}) } }), env);
    const text = await r.text();
    return { status: r.status, body: JSON.parse(text), text };
  };
  const post = async (p: string, cookie: string, body: unknown) => {
    const r = await worker.fetch(new Request(`https://${HOST}${p}`, {
      method: 'POST', headers: { 'x-real-ip': '203.0.113.10', origin: `https://${HOST}`, 'content-type': 'application/json', cookie }, body: JSON.stringify(body),
    }), env);
    return { status: r.status, body: await r.json() as any };
  };
  const nickRows = raw.prepare("SELECT ('群友' || seq) AS label, nick FROM dashboard_pseudonyms ORDER BY seq").all() as { label: string; nick: string | null }[];
  const maps = nicknameMaps(nickRows, undefined, nickRows);
  return { raw, store, maps, a, b, edge, post, asA: `qb_user=${a.token}`, asB: `qb_user=${b.token}` };
}

const shape = (c: any) => c.kind === 'qa' ? { id: c.id, question: c.question, answer: c.answer, ...(c.context ? { context: c.context } : {}) } : { id: c.id, message: c.message };
const byId = (items: any[]) => [...items].sort((x, y) => x.id.localeCompare(y.id));
const LEAK = new RegExp(`${QA}|${QB}|${QC}|@example\\.org|"score"|"breakdown"|github\\.com`);

async function readEdge(s: Awaited<ReturnType<typeof setup>>, cookie?: string) {
  const ec = await s.edge('/api/public/conversations?view=all', cookie);
  assert.equal(ec.status, 200);
  const e1 = await s.edge(`/api/public/conversations?id=${q1.id}`, cookie);
  const em = await s.edge('/api/public/messages', cookie);
  const ee = await s.edge('/api/public/entries?id=both-sources', cookie);
  const er = await s.edge(`/api/public/reports?id=${REPORT}`, cookie);
  const view = {
    conversations: byId(ec.body.items.map(shape)),
    one: e1.body.items.map(shape),
    messages: byId(em.body.items),
    speakers: byId(ec.body.items).map((c: any) => [(c.question ?? c.message).speaker, (c.question ?? c.message).text, (c.question ?? c.message).level ?? null]),
    contributors: ee.body.items[0].contributors,
    citedMost: er.body.items[0].citedMost,
    levelUps: er.body.items[0].levelUps,
  };
  for (const r of [ec, e1, em, ee, er]) assert.doesNotMatch(r.text, LEAK);
  return view;
}

test('#815 Worker: pseudonyms and levels by default; the chosen name only while it is on, back at once when turned off or unbound', async () => {
  const s = await setup();
  s.raw.prepare('INSERT INTO contributor_profiles(account_id, qq_id, label, updated_at) VALUES (?,?,?,?)').run(s.a.userId, QA, '群友1', T);
  const N1 = s.maps.display.get('群友1')!, N5 = s.maps.display.get('群友5')!;

  const off = await readEdge(s);
  assert.deepEqual(off.speakers, [[N1, `${N1}问：记忆怎么做？`, L3], [N5, `${N5} 问的另一件事`, L1], [N5, `补充一句：${N1}说得对`, L1], [N1, '先说背景', L3]]);
  assert.deepEqual(off.contributors, [{ name: N1, level: L3 }, { name: N5, level: L1 }]);
  clearProjectionCache();
  assert.deepEqual((await s.edge('/api/public/entries?id=both-sources')).body.items[0].contributors, off.contributors);
  assert.equal(off.citedMost, undefined);
  assert.deepEqual(off.levelUps, { named: [], others: 2 });

  const on = await s.post('/api/workspace/attribution', s.asA, { enabled: true, name: '张三', link: 'https://github.com/zhangsan' });
  assert.equal(on.status, 200);
  const named = await readEdge(s);
  assert.deepEqual(named.speakers, [['张三', '张三问：记忆怎么做？', L3], [N5, `${N5} 问的另一件事`, L1], [N5, '补充一句：张三说得对', L1], ['张三', '先说背景', L3]]);
  assert.deepEqual(named.contributors, [{ name: '张三', profile: '张三', level: L3 }, { name: N5, level: L1 }]);
  clearProjectionCache();
  assert.deepEqual((await s.edge('/api/public/entries?id=both-sources')).body.items[0].contributors, named.contributors);
  assert.deepEqual(named.citedMost.map((c: any) => [c.name, c.profile, c.id, c.count, c.text]), [['张三', '张三', q1.id, 2, '张三问：记忆怎么做？']]);
  assert.match(named.citedMost[0].path, new RegExp(`^/qa/${q1.id.slice(0, 8)}-`));
  assert.deepEqual(named.levelUps, { named: [{ name: '张三', profile: '张三', rank: 3, level: '填坑人' }], others: 1 });
  const asMember = await readEdge(s, s.asB);
  assert.deepEqual(asMember.contributors, [{ name: '小明明', profile: '张三', level: L3 }, { name: 'Tom', level: L1 }]);

  assert.equal((await s.post('/api/workspace/attribution', s.asA, { enabled: false })).status, 200);
  assert.deepEqual(await readEdge(s), off);
  assert.equal((s.raw.prepare('SELECT count(*) AS n FROM contributor_profiles WHERE label IS NOT NULL').get() as { n: number }).n, 1);

  assert.equal((await s.post('/api/workspace/attribution', s.asA, { enabled: true, name: '张三' })).status, 200);
  assert.equal((await readEdge(s)).speakers[0][0], '张三');
  s.raw.prepare("UPDATE qq_bindings SET status='unbound', unbound_at=? WHERE user_id=?").run(T, s.a.userId);
  assert.deepEqual(await readEdge(s), off);

  // Bound to another QQ: the stale label belongs to the old binding until updated.
  s.raw.prepare("INSERT INTO qq_bindings(user_id, qq_id, status, bound_at) VALUES (?,?,'bound',?)").run(s.a.userId, QC, T);
  const rebound = await s.edge(`/api/public/reports?id=${REPORT}`);
  assert.deepEqual(rebound.body.items[0].levelUps, { named: [], others: 2 });
  assert.equal(rebound.body.items[0].citedMost, undefined);
  s.raw.prepare('UPDATE contributor_profiles SET qq_id=?, label=?, updated_at=? WHERE account_id=?').run(QC, '群友7', T, s.a.userId);
  const moved = await readEdge(s);
  assert.deepEqual(moved.levelUps, { named: [{ name: '张三', profile: '张三', rank: 2, level: '踩坑人' }], others: 1 });
  assert.deepEqual(moved.speakers, off.speakers);
});

test('#815 Worker: a hidden level is gone from the next response, counted but not named in the week', async () => {
  const s = await setup();
  s.raw.prepare('INSERT INTO contributor_profiles(account_id, qq_id, label, updated_at) VALUES (?,?,?,?)').run(s.a.userId, QA, '群友1', T);
  s.raw.prepare('INSERT INTO contributor_profiles(account_id, qq_id, label, updated_at) VALUES (?,?,?,?)').run(s.b.userId, QB, '群友5', T);
  assert.equal((await s.post('/api/workspace/attribution', s.asA, { enabled: true, name: '张三' })).status, 200);

  s.raw.prepare('INSERT INTO contributor_profiles(account_id, level_hidden, seen_rank, updated_at) VALUES (?,1,1,?) ON CONFLICT(account_id) DO UPDATE SET level_hidden=1, seen_rank=1, updated_at=excluded.updated_at').run(s.b.userId, T);
  const hidden = await readEdge(s);
  assert.deepEqual(hidden.speakers.map((r: unknown[]) => r[2]), [L3, null, null, L3]);
  assert.deepEqual(hidden.contributors, [{ name: '张三', profile: '张三', level: L3 }, { name: s.maps.display.get('群友5') }]);

  s.raw.prepare('INSERT INTO contributor_profiles(account_id, level_hidden, seen_rank, updated_at) VALUES (?,1,3,?) ON CONFLICT(account_id) DO UPDATE SET level_hidden=1, seen_rank=3, updated_at=excluded.updated_at').run(s.a.userId, T);
  const both = await readEdge(s);
  assert.deepEqual(both.levelUps, { named: [], others: 2 });
  assert.doesNotMatch(JSON.stringify(both), /填坑人|路过/);

  s.raw.prepare('UPDATE contributor_profiles SET level_hidden=0 WHERE account_id IN (?,?)').run(s.a.userId, s.b.userId);
  assert.deepEqual((await readEdge(s)).speakers.map((r: unknown[]) => r[2]), [L3, L1, L1, L3]);
});

test('#815 Worker: when the copied tables are missing or unreadable, nobody is named and no level shows', async () => {
  const s = await setup();
  s.raw.prepare('INSERT INTO contributor_profiles(account_id, qq_id, label, updated_at) VALUES (?,?,?,?)').run(s.a.userId, QA, '群友1', T);
  assert.equal((await s.post('/api/workspace/attribution', s.asA, { enabled: true, name: '张三' })).status, 200);
  s.raw.exec('DROP TABLE contributor_profiles');
  clearProjectionCache();
  const conv = await s.edge('/api/public/conversations?view=all');
  assert.equal(conv.status, 200);
  assert.doesNotMatch(conv.text, /张三|"level"/, 'a hidden level must not fail open');
  const entryRes = await s.edge('/api/public/entries?id=both-sources');
  assert.deepEqual(entryRes.body.items[0].contributors, [{ name: s.maps.display.get('群友1') }, { name: s.maps.display.get('群友5') }]);
  const report = await s.edge(`/api/public/reports?id=${REPORT}`);
  assert.equal(report.status, 200);
  assert.equal(report.body.items[0].citedMost, undefined);
  assert.equal(report.body.items[0].levelUps, undefined);
});
