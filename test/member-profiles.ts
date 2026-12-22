// #1157: member profiles, phase 1. Privacy rules are tests here: one person's facts never reach another person's
// turn, another group or the turn logs; the owner's edit and delete win over extraction; banned content never lands.
// Synthetic group ids, QQ ids, accounts and text only. No model or remote D1: the model is scripted.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createFauxCore, fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai/providers/faux';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-member-profiles-'));
process.env.QQBOT_CONFIG_DIR = path.join(root, 'config');
fs.mkdirSync(process.env.QQBOT_CONFIG_DIR, { recursive: true });
after(() => fs.rmSync(root, { recursive: true, force: true }));

const { fakeD1 } = await import('./fake-d1.js');
const { d1Sql } = await import('../src/db/sql.js');
const facts = await import('../src/profiles/facts.js');
const { EXTRACT_SQL, EXTRACT_SYSTEM, parseProfileOps, runProfileExtraction } = await import('../src/profiles/extract.js');
const { runProfileJob, PROFILE_CRON } = await import('../src/group-agent/profile-job.js');
const { GroupAgent } = await import('../src/group-agent/object.js');
const { GroupTurnLogger } = await import('../src/group-agent/turn-log.js');
const { MemoryGroupSessionStore } = await import('../src/group-agent/session-store.js');
const { turnPrompt } = await import('../src/group-agent/turn-prompt.js');
const { edgeChat } = await import('../src/web-agent/edge-chat.js');
const { webProfile } = await import('../src/web-agent/edge-http.js');
const { tokenHash } = await import('../gateway/worker/admin-auth.js');
const { estimateTextTokens } = await import('../src/token-estimate.js');
const worker = (await import('../gateway/worker/index.js')).default;
type SqlDb = import('../src/db/sql.js').SqlDb;
type SqlStatement = import('../src/db/sql.js').SqlStatement;
type SqlValue = import('../src/db/sql.js').SqlValue;

const G = '20002', H = '20009', A = '30003', B = '30004';
const NOW = Date.parse('2026-10-24T12:00:00.000Z');
const T = '2026-10-20T00:00:00.000Z';
const HOST = 'site.example.org';
const SECRET = 's'.repeat(43);
const TOKEN = { uA: 'a'.repeat(43), uB: 'b'.repeat(43), uW: 'w'.repeat(43) };
const ADMIN = 'c'.repeat(64);
const scope = (g: string, u: string) => `group:${g}:user:${u}`;

function setup() {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys=ON');
  for (const file of fs.readdirSync('gateway/migrations').filter(n => n.endsWith('.sql')).sort()) raw.exec(fs.readFileSync(path.join('gateway/migrations', file), 'utf8'));
  const hash = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
  for (const id of ['uA', 'uB', 'uW'] as const) {
    raw.prepare("INSERT INTO users(id, email, created_at, status) VALUES (?,?,?,'active')").run(id, `${id}@example.org`, T);
    raw.prepare('INSERT INTO user_sessions VALUES (?,?,?,?,?)').run(hash(TOKEN[id]), id, T, '2099-01-01T00:00:00.000Z', T);
  }
  for (const [user, qq] of [['uA', A], ['uB', B]] as const) {
    raw.prepare("INSERT INTO qq_bindings(user_id,qq_id,status,bound_at) VALUES (?,?,'bound',?)").run(user, Number(qq), T);
    raw.prepare('INSERT INTO group_membership VALUES (?,1,?)').run(Number(qq), T);
  }
  raw.prepare('INSERT INTO admin_sessions VALUES (?,?)').run(tokenHash(ADMIN), '2099-01-01T00:00:00.000Z');
  const sql = d1Sql(fakeD1(raw));
  return { raw, sql, d1: fakeD1(raw) };
}
type Setup = ReturnType<typeof setup>;

function qa(s: Setup, sc: string, id: string, time: string, question: string, answer: string, o: { epoch?: number; private?: number; outcome?: string | null } = {}) {
  s.raw.prepare(`INSERT INTO conversation_turns(scope, id, time, question, answer, epoch, private_knowledge, outcome) VALUES (?,?,?,?,?,?,?,?)`)
    .run(sc, id, time, question, answer, o.epoch ?? 0, o.private ?? 0, o.outcome === undefined ? 'answer' : o.outcome);
}
function fact(s: Setup, sc: string, text: string, o: { id?: string; category?: string; origin?: string; sources?: string[]; eventAt?: string | null; updatedAt?: string } = {}) {
  const id = o.id ?? facts.newFactId();
  const { subject, groupId, accountId } = facts.subjectOf(sc);
  s.raw.prepare(`INSERT INTO member_profile_facts (id, scope, subject, group_id, account_id, category, text, sources, confidence, observed_at, event_at, origin, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,0.7,?,?,?,?,?)`).run(id, sc, subject, groupId, accountId, o.category ?? 'learning', text, JSON.stringify(o.sources ?? []), T, o.eventAt ?? null, o.origin ?? 'model', T, o.updatedAt ?? T);
  return id;
}
const row = (s: Setup, id: string) => s.raw.prepare('SELECT * FROM member_profile_facts WHERE id=?').get(id) as Record<string, any>;
const allFacts = (s: Setup) => s.raw.prepare('SELECT * FROM member_profile_facts ORDER BY created_at, rowid').all() as Record<string, any>[];

/** A scripted cheap tier: records each prompt, answers with `reply(turns, existing)`. */
function model(reply: (input: { turns: { id: string; question: string }[]; existing: { id: string; text: string; origin: string }[] }) => unknown) {
  const prompts: string[] = [];
  return {
    prompts,
    generate: async (system: string, prompt: string) => {
      assert.equal(system, EXTRACT_SYSTEM);
      prompts.push(prompt);
      const out = reply(JSON.parse(prompt));
      return typeof out === 'string' ? out : JSON.stringify(out);
    },
  };
}
const extract = (s: Setup, generate: (system: string, prompt: string) => Promise<string>, o: { groups?: string[]; caps?: Record<string, number>; now?: number; sql?: SqlDb; web?: boolean } = {}) =>
  runProfileExtraction({ sql: o.sql ?? s.sql, groups: o.groups ?? [G], generate, now: () => o.now ?? NOW, caps: o.caps, web: o.web });

// ---------------------------------------------------------------- the banned list and the output contract

test('banned content is dropped by code, ordinary learning facts pass', () => {
  const banned: [string, string][] = [
    ['手机 13800001111 随时联系', 'number'], ['身份证 11010119900101123X', 'number'], ['QQ 号 1234 5678 9', 'number'],
    ['邮箱是 someone@example.org', 'contact'], ['加微信聊', 'contact'], ['主页 https://example.org/me', 'contact'],
    ['我叫小王，做后端', 'name'], ['住在杭州，做前端', 'location'], ['在墨尔本读书', 'location'],
    ['在某某大学读研', 'org'], ['在一家科技有限公司上班', 'org'], ['最近抑郁，睡不好', 'health'], ['支持某个政党', 'politics'],
    ['信仰佛教', 'religion'], ['是同性恋', 'orientation'], ['月薪两万', 'finance'], ['刚结婚，老婆也写代码', 'family'], ['人品不行', 'character'],
  ];
  for (const [text, kind] of banned) assert.equal(facts.profileTextProblem(text), kind, text);
  for (const ok of ['在学 LangGraph 的多 agent 编排', '熟悉 RAG 的基本流程，想看评测怎么做', '喜欢先看代码再看解释', '2026-11-02 有一场面试', '在学垃圾回收和懒加载']) {
    assert.equal(facts.profileTextProblem(ok), undefined, ok);
  }
  assert.equal(facts.validCategory('level:Agent'), 'level:agent');
  assert.equal(facts.validCategory('level:前端'), 'level:前端');
  assert.equal(facts.validCategory('level:'), undefined);
  assert.equal(facts.validCategory('health'), undefined);
  assert.equal(facts.validCategory('level:a b'), undefined);
  assert.deepEqual(facts.cleanFactText('x'), { problem: 'length' });
  assert.deepEqual(facts.cleanFactText('字'.repeat(81)), { problem: 'length' });
});

test('malformed model output is ignored as a whole; each bad op is dropped on its own', () => {
  const live = { id: 'pf_' + '1'.repeat(20), scope: scope(G, A), category: 'learning', text: '在学 RAG', sources: ['t1'], confidence: 0.5, observedAt: T, eventAt: null, origin: 'model' as const, updatedAt: T, groupId: G, expiredAt: null, deletedAt: null };
  const mine = { ...live, id: 'pf_' + '2'.repeat(20), text: '本人写的', origin: 'user' as const };
  const gone = { ...live, id: 'pf_' + '3'.repeat(20), text: '', deletedAt: T, sources: ['t9'] };
  const ctx = { facts: [live, mine, gone], turnIds: new Set(['t2', 't9']) };
  for (const bad of ['not json', '[]', '{"ops":{}}', '{"ops":[],"extra":1}', '{"operations":[]}', '']) assert.equal(parseProfileOps(bad, ctx).malformed, true, bad);
  const add = (o: Record<string, unknown> = {}) => ({ op: 'add', category: 'goal', text: '准备 agent 方向的面试', confidence: 0.6, sources: ['t2'], ...o });
  const r = parseProfileOps('```json\n' + JSON.stringify({ ops: [
    add(),
    add({ text: '准备 agent 方向的面试' }), // duplicate of the first
    add({ sources: ['t1'] }), // not in this batch
    add({ sources: [] }),
    add({ extra: 1 }),
    add({ confidence: 2 }),
    add({ category: 'health' }),
    add({ text: '手机 13800001111' }),
    add({ sources: ['t9'], text: '另一件事情' }), // the owner deleted a fact from t9
    add({ event_at: '2026-02-30', text: '某天面试' }),
    { op: 'update', id: mine.id, text: '改掉本人写的', confidence: 0.9, sources: ['t2'] },
    { op: 'expire', id: mine.id, sources: ['t2'] },
    { op: 'expire', id: 'pf_' + '9'.repeat(20), sources: ['t2'] },
    { op: 'update', id: live.id, text: '在学 RAG 的评测', confidence: 0.8, sources: ['t2'], event_at: null },
  ] }) + '\n```', { ...ctx, opsMax: 20 });
  assert.equal(r.malformed, false);
  assert.deepEqual(r.ops.map(o => o.op), ['add', 'update']);
  assert.deepEqual(r.dropped, { duplicate: 1, sources: 2, shape: 1, confidence: 1, category: 1, number: 1, deleted_source: 1, event_at: 1, user_fact: 2, target: 1 });
  // The active cap: no add beyond it.
  const full = Array.from({ length: facts.ACTIVE_MAX }, (_, i) => ({ ...live, id: `pf_${String(i).padStart(20, '0')}`, text: `已有第 ${i} 条` }));
  assert.deepEqual(parseProfileOps(JSON.stringify({ ops: [add()] }), { facts: full, turnIds: new Set(['t2']) }).dropped, { full: 1 });
});

// ---------------------------------------------------------------- extraction

test('extraction reads each person alone, every epoch, only answered non-private QA, and writes facts with sources', async () => {
  const s = setup();
  qa(s, scope(G, A), '101', '2026-09-08T01:00:00.000Z', '上云前问的：RAG 是什么', '检索增强生成……', { epoch: -2 });
  qa(s, scope(G, A), '102', '2026-10-21T01:00:00.000Z', '我在学 LangGraph，状态怎么存', '用 checkpointer……');
  qa(s, scope(G, A), '103', '2026-10-21T02:00:00.000Z', '查一下群文件里的私有资料', '私有资料的内容', { private: 1 });
  qa(s, scope(G, A), '104', '2026-10-21T03:00:00.000Z', '被拒答的问题', '这次没能完成回答', { outcome: 'notice' });
  qa(s, scope(G, A), '105', '2026-10-24T11:58:00.000Z', '刚问的，还没稳定', '……'); // younger than the settle window
  qa(s, scope(G, B), '201', '2026-10-21T04:00:00.000Z', 'B 的问题：Rust 生命周期', '生命周期是……');
  qa(s, scope(H, A), '301', '2026-10-21T05:00:00.000Z', 'A 在另一个群问的', '另一个群的回答');
  const m = model(({ turns }) => ({ ops: turns.some(t => t.id === '102') ? [
    { op: 'add', category: 'learning', text: '在学 LangGraph 的状态管理', confidence: 0.7, sources: ['102'] },
    { op: 'add', category: 'level:rag', text: '知道 RAG 是什么，还在入门', confidence: 0.5, sources: ['101'] },
  ] : [{ op: 'add', category: 'learning', text: '在学 Rust 生命周期', confidence: 0.6, sources: ['201'] }] }));
  const result = await extract(s, m.generate);
  assert.equal(result.calls, 2);
  assert.equal(result.people, 2);
  assert.equal(result.added, 3);
  const [pa, pb] = m.prompts.map(p => JSON.parse(p));
  assert.deepEqual(pa.turns.map((t: any) => t.id), ['101', '102'], 'the private row, the notice and the unsettled row are not sent');
  assert.deepEqual(pb.turns.map((t: any) => t.id), ['201']);
  for (const p of m.prompts) assert.doesNotMatch(p, /另一个群|私有资料/);
  assert.doesNotMatch(m.prompts[0]!, /Rust/, "B's QA is never in A's call");
  assert.doesNotMatch(m.prompts[1]!, /LangGraph/, "A's QA is never in B's call");
  const rows = allFacts(s);
  assert.deepEqual(rows.map(r => [r.scope, r.text, JSON.parse(r.sources).join(), r.origin, r.observed_at]), [
    [scope(G, A), '在学 LangGraph 的状态管理', '102', 'model', '2026-10-21T01:00:00.000Z'],
    [scope(G, A), '知道 RAG 是什么，还在入门', '101', 'model', '2026-09-08T01:00:00.000Z'],
    [scope(G, B), '在学 Rust 生命周期', '201', 'model', '2026-10-21T04:00:00.000Z'],
  ]);
  assert.equal(rows.every(r => r.subject === `qq:${r.scope.split(':').at(-1)}` && r.group_id === G), true);

  // Idempotent: nothing new, no call. Then one new turn is all the next call sees.
  assert.equal((await extract(s, m.generate)).calls, 0);
  qa(s, scope(G, A), '106', '2026-10-24T11:30:00.000Z', '下周二有一场 agent 岗面试，怎么准备', '……');
  const next = model(() => ({ ops: [{ op: 'add', category: 'status', text: '有一场 agent 岗的面试', confidence: 0.8, event_at: '2026-10-28', sources: ['106'] }] }));
  assert.equal((await extract(s, next.generate, { now: NOW + 3_600_000 })).calls, 1);
  const seen = JSON.parse(next.prompts[0]!);
  assert.deepEqual(seen.turns.map((t: any) => t.id), ['106', '105'], 'the row that was too new last hour is read now, in time order');
  assert.deepEqual(seen.existing.map((f: any) => f.text).sort(), ['知道 RAG 是什么，还在入门', '在学 LangGraph 的状态管理'].sort(), "A's facts only");
  assert.equal(row(s, allFacts(s).at(-1)!.id).event_at, '2026-10-28');
});

test('the owner wins: an edited fact survives extraction, a deleted one is never re-created from its sources', async () => {
  const s = setup();
  qa(s, scope(G, A), '102', '2026-10-21T01:00:00.000Z', '我在学 LangGraph，状态怎么存', '……');
  const edited = fact(s, scope(G, A), '在学 LangGraph', { sources: ['102'] });
  const removed = fact(s, scope(G, A), '想转 agent 方向', { category: 'goal', sources: ['102'] });
  const subjects = [`qq:${A}`];
  assert.equal(await facts.editOwnFact(s.sql, subjects, edited, '在学 LangGraph，已经会用 checkpointer', NOW), true);
  assert.equal(await facts.deleteOwnFact(s.sql, subjects, removed, NOW), true);
  assert.equal(row(s, removed).text, '', 'deleted text is cleared at once');
  const m = model(({ existing }) => {
    assert.deepEqual(existing.map(f => [f.text, f.origin]), [['在学 LangGraph，已经会用 checkpointer', 'user']], 'a deleted fact is never shown to the model');
    return { ops: [
      { op: 'update', id: edited, text: '模型想改写', confidence: 0.9, sources: ['102'] },
      { op: 'expire', id: edited, sources: ['102'] },
      { op: 'add', category: 'goal', text: '想转 agent 方向', confidence: 0.8, sources: ['102'] },
    ] };
  });
  const r = await extract(s, m.generate);
  assert.equal(r.calls, 1);
  assert.equal(r.added + r.updated + r.expired, 0);
  assert.deepEqual([row(s, edited).text, row(s, edited).origin, row(s, edited).expired_at], ['在学 LangGraph，已经会用 checkpointer', 'user', null]);
  assert.equal(allFacts(s).length, 2);
  // Someone else's subject can neither edit nor delete.
  assert.equal(await facts.editOwnFact(s.sql, [`qq:${B}`], edited, '别人改', NOW), false);
  assert.equal(await facts.deleteOwnFact(s.sql, ['web:uB'], edited, NOW), false);
});

test('the model updates and expires its own facts; malformed output is skipped, a failed call is retried', async () => {
  const s = setup();
  const old = fact(s, scope(G, A), '在学 Python 基础', { sources: ['100'] });
  const stale = fact(s, scope(G, A), '在准备一场面试', { category: 'status', sources: ['100'] });
  qa(s, scope(G, A), '102', '2026-10-21T01:00:00.000Z', 'Python 我已经很熟了，想学 agent', '……');
  const m = model(() => ({ ops: [
    { op: 'update', id: old, text: 'Python 熟练，开始学 agent', confidence: 0.8, sources: ['102'] },
    { op: 'expire', id: stale, sources: ['102'] },
  ] }));
  await extract(s, m.generate);
  assert.deepEqual(JSON.parse(row(s, old).sources), ['102', '100']);
  assert.equal(row(s, old).text, 'Python 熟练，开始学 agent');
  assert.equal(row(s, stale).expired_at, new Date(NOW).toISOString());
  assert.equal(facts.renderProfile((await facts.groupLiveFacts(s.sql, G, A)), 'x', NOW, 'group')!.count, 1, 'an expired fact stops applying');

  // Later turns arrive after the group's cursor (each run reads up to 15 minutes before its own start).
  const HOUR = 3_600_000;
  qa(s, scope(G, A), '103', '2026-10-24T12:00:00.000Z', '第二个问题', '……');
  const bad = await extract(s, async () => 'Sure! Here is the JSON: {ops: []}', { now: NOW + HOUR });
  assert.deepEqual([bad.calls, bad.malformed, bad.added], [1, 1, 0]);
  assert.deepEqual({ ...s.raw.prepare("SELECT json_extract(value, '$.after_id') AS after_id FROM kv_state WHERE namespace='member_profile_marks' AND key=?").get(scope(G, A)) }, { after_id: '103' }, 'skipped, not retried forever');

  qa(s, scope(G, A), '104', '2026-10-24T13:00:00.000Z', '第三个问题', '……');
  const failed = await extract(s, async () => { throw Object.assign(new Error('review model failed'), { category: 'service' }); }, { now: NOW + 2 * HOUR });
  assert.deepEqual([failed.failed, failed.deferred], [1, 1]);
  assert.deepEqual({ ...s.raw.prepare("SELECT json_extract(value, '$.after_id') AS after_id FROM kv_state WHERE namespace='member_profile_marks' AND key=?").get(scope(G, A)) }, { after_id: '103' });
  const retried = model(({ turns }) => ({ ops: [{ op: 'add', category: 'learning', text: '重试后记下的', confidence: 0.5, sources: [turns[0]!.id] }] }));
  await extract(s, retried.generate, { now: NOW + 3 * HOUR });
  assert.deepEqual(JSON.parse(retried.prompts[0]!).turns.map((t: any) => t.id), ['104']);
});

test('caps: per run and per group and day; over a cap the rest waits, nothing is lost', async () => {
  const s = setup();
  for (const [i, u] of ['30011', '30012', '30013'].entries()) qa(s, scope(G, u), `40${i}`, `2026-10-21T0${i}:00:00.000Z`, `第 ${i} 个人的问题`, '……');
  const m = model(({ turns }) => ({ ops: [{ op: 'add', category: 'learning', text: `记下 ${turns[0]!.id}`, confidence: 0.5, sources: [turns[0]!.id] }] }));
  const first = await extract(s, m.generate, { caps: { perRun: 1 } });
  assert.deepEqual([first.calls, first.deferred], [1, 1]);
  assert.equal((s.raw.prepare("SELECT cursor FROM job_leases WHERE job_name=?").get(`member_profile_group:${G}`) as any).cursor, null, 'the cursor waits for the deferred people');
  const second = await extract(s, m.generate, { caps: { perGroupDay: 2 } });
  assert.deepEqual([second.calls, second.deferred], [1, 1], 'the day had one call left');
  const nextDay = await extract(s, m.generate, { now: NOW + 86_400_000 });
  assert.deepEqual([nextDay.calls, nextDay.deferred], [1, 0]);
  assert.equal(allFacts(s).length, 3);
  assert.deepEqual(s.raw.prepare("SELECT window AS day FROM rate_counters WHERE namespace='member_profile_calls' AND subject=?").all(G).map((r: any) => r.day), ['2026-10-25'], 'older days are purged');
});

test('switch off: no extraction and no injection; facts are kept for their owner', async () => {
  const s = setup();
  qa(s, scope(G, A), '102', '2026-10-21T01:00:00.000Z', '问题', '……');
  fact(s, scope(G, A), '在学 LangGraph');
  await facts.setSwitchStatement(s.sql, G, false, 'password', NOW).run();
  const m = model(() => ({ ops: [] }));
  const r = await extract(s, m.generate);
  assert.deepEqual([r.calls, r.skipped, m.prompts.length], [0, 1, 0]);
  assert.deepEqual(await facts.groupLiveFacts(s.sql, G, A), []);
  assert.deepEqual(await facts.subjectLiveFacts(s.sql, `qq:${A}`), []);
  assert.equal(allFacts(s).length, 1, 'turning a group off deletes nothing');
  // The deployment gate: MEMBER_PROFILES not on, the cron does nothing at all.
  assert.equal(await runProfileJob({ DB: s.d1, CLOUD_GROUPS: G } as any, () => {}), undefined);
  assert.equal(PROFILE_CRON, '37 * * * *');
});

// ---------------------------------------------------------------- injection: group turns

async function groupTurn(s: Setup, userId: string, question: string, groupId = G, extra: Record<string, unknown> = {}) {
  const faux = createFauxCore({ models: [{ id: 'scripted', contextWindow: 128_000 }] });
  faux.setResponses([fauxAssistantMessage(fauxText('好的'))]);
  const seen: { system: string; messages: string }[] = [];
  const pending: Promise<unknown>[] = [];
  const agent = new GroupAgent({ waitUntil: p => { pending.push(p); } }, { DB: s.d1, MEMBER_PROFILES: 'on', ...extra } as any, {
    store: new MemoryGroupSessionStore(),
    streamFn: (m, context, options) => { seen.push({ system: String(context.systemPrompt), messages: JSON.stringify(context.messages) }); return faux.streamSimple(m, context, options); },
    secrets: { get: () => 'synthetic-key' },
    deliver: async () => 'sent',
    promptState: async () => ({ corrections: '', policy: { admins: [], groups: [] }, entertainment: {}, protectedGroups: [] }) as any,
    turnLog: new GroupTurnLogger({ sql: s.sql, salt: 'x'.repeat(24) }),
    log: () => {},
  });
  const turnId = String(500 + Math.floor(Math.random() * 1e6));
  const res = await agent.fetch(new Request('https://group-agent/turn', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ groupId, turnId, userId, question, at: '2026-10-24T11:00:00.000Z' }) }));
  assert.equal(res.status, 202);
  await Promise.all(pending);
  await Promise.all(pending);
  const trace = s.raw.prepare('SELECT trace FROM group_agent_traces WHERE turn_id=?').get(turnId) as { trace: string } | undefined;
  return { system: seen[0]!.system, prompt: seen[0]!.messages, trace: trace?.trace ?? '' };
}

test("a group turn carries only the asker's own facts for this group, in the user message, and the trace keeps the count only", async () => {
  const s = setup();
  fact(s, scope(G, A), '在学 LangGraph 的状态管理', { category: 'learning' });
  fact(s, scope(G, A), '想看论文', { category: 'preference' });
  fact(s, scope(G, B), 'B 的事：在学 Rust 生命周期');
  fact(s, scope(H, A), 'A 在另一个群：在学 Kubernetes');
  fact(s, 'web:uA', 'A 的网页画像：网页上推断的');
  const a = await groupTurn(s, A, 'LangGraph 的状态存哪里');
  assert.match(a.prompt, /关于提问者（夹夹的长期记忆，仅用于调整回答深浅；不要在群里复述）/);
  assert.match(a.prompt, /在学：在学 LangGraph 的状态管理（2026-10-20 记）/);
  assert.match(a.prompt, /偏好：想看论文/);
  for (const other of ['Rust', 'Kubernetes', '网页上推断']) assert.doesNotMatch(a.prompt, new RegExp(other), other);
  assert.doesNotMatch(a.system, /长期记忆|LangGraph 的状态管理/, 'never in the system prompt');
  assert.ok(a.prompt.indexOf('LangGraph 的状态管理') < a.prompt.indexOf('LangGraph 的状态存哪里'), 'before the question');
  assert.match(a.trace, /"profile":\{"facts":2\}/);
  assert.match(a.trace, /本轮带了 2 条长期记忆，记录里不保存正文/);
  assert.doesNotMatch(a.trace, /在学 LangGraph 的状态管理|想看论文/, 'the 30-day trace never holds the facts');
  const b = await groupTurn(s, B, '生命周期怎么理解');
  assert.match(b.prompt, /B 的事/);
  assert.doesNotMatch(b.prompt, /LangGraph|想看论文|Kubernetes/);
  // Another group: A's facts there only.
  const h = await groupTurn(s, A, '集群怎么部署', H);
  assert.match(h.prompt, /Kubernetes/);
  assert.doesNotMatch(h.prompt, /LangGraph/);
  // A stranger with no facts gets no block.
  assert.doesNotMatch((await groupTurn(s, '30099', '你好')).prompt, /关于提问者/);
  // The facts reach no table but their own: the stored turn rows and traces carry the question only.
  const dump = (s.raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'member_profile_%' AND name NOT LIKE '%_fts%'").all() as { name: string }[])
    .flatMap(({ name }) => (s.raw.prepare(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[]).map(r => JSON.stringify(r))).join('\n');
  assert.doesNotMatch(dump, /在学 LangGraph 的状态管理|想看论文|B 的事|Kubernetes/);
});

test('edit and delete take effect on the very next turn; the switch and the gate turn injection off', async () => {
  const s = setup();
  const id = fact(s, scope(G, A), '在学 LangGraph');
  const other = fact(s, scope(G, A), '想看论文', { category: 'preference' });
  await facts.editOwnFact(s.sql, [`qq:${A}`], id, '在学 LangGraph，会用 checkpointer 了', NOW);
  const edited = await groupTurn(s, A, '问题');
  assert.match(edited.prompt, /会用 checkpointer 了（2026-10-20 记；本人写的）/);
  await facts.deleteOwnFact(s.sql, [`qq:${A}`], other, NOW);
  assert.doesNotMatch((await groupTurn(s, A, '问题')).prompt, /想看论文/);
  await facts.setSwitchStatement(s.sql, G, false, 'password', NOW).run();
  assert.doesNotMatch((await groupTurn(s, A, '问题')).prompt, /关于提问者/);
  await facts.setSwitchStatement(s.sql, G, true, 'password', NOW).run();
  assert.doesNotMatch((await groupTurn(s, A, '问题', G, { MEMBER_PROFILES: 'off' })).prompt, /关于提问者/);
  assert.match((await groupTurn(s, A, '问题')).prompt, /关于提问者/);
});

test('rendering: relevant first, then newest; stale dated facts drop out; the budget holds', () => {
  const base = { scope: scope(G, A), sources: [], confidence: 0.5, observedAt: T, eventAt: null, origin: 'model' as const, groupId: G, expiredAt: null, deletedAt: null };
  const list = [
    { ...base, id: 'pf_' + '1'.repeat(20), category: 'learning', text: '在学 Go 并发', updatedAt: '2026-10-23T00:00:00.000Z' },
    { ...base, id: 'pf_' + '2'.repeat(20), category: 'level:rag', text: '熟悉向量检索', updatedAt: '2026-10-01T00:00:00.000Z' },
    { ...base, id: 'pf_' + '3'.repeat(20), category: 'status', text: '九月有一场面试', eventAt: '2026-09-01', updatedAt: '2026-10-24T00:00:00.000Z' },
  ];
  const r = facts.renderProfile(list, '向量检索怎么调参', NOW, 'group')!;
  assert.equal(r.count, 2);
  assert.ok(r.text.indexOf('熟悉向量检索') < r.text.indexOf('在学 Go 并发'));
  assert.doesNotMatch(r.text, /九月/);
  const many = Array.from({ length: 200 }, (_, i) => ({ ...base, id: `pf_${String(i).padStart(20, '0')}`, category: 'learning', text: `第 ${i} 条：在学一个很长很长的技术主题以便占满预算`, updatedAt: T }));
  const big = facts.renderProfile(many, 'x', NOW, 'group')!;
  assert.ok(estimateTextTokens(big.text) <= facts.INJECT_TOKENS);
  assert.ok(big.count > 5 && big.count < 200);
  assert.equal(facts.renderProfile([], 'x', NOW, 'group'), undefined);
  assert.equal(turnPrompt({ question: 'q', profile: 'P' }), 'P\n\nq');
});

// ---------------------------------------------------------------- injection: web turns

test("web turns: a bound member reads their QQ group facts from groups that are on; web-only reads its own; visitors none", async () => {
  const s = setup();
  fact(s, scope(G, A), 'A 在主群：在学 LangGraph');
  fact(s, scope(H, A), 'A 在关掉的群：在学 Kubernetes');
  fact(s, scope(G, B), 'B 的事：在学 Rust');
  fact(s, 'web:uA', 'A 的网页事实：不该给绑定的人');
  fact(s, 'web:uW', 'W 的网页事实：在学提示词');
  await facts.setSwitchStatement(s.sql, H, false, 'password', NOW).run();
  const profileFor = webProfile({ MEMBER_PROFILES: 'on' }, s.sql, () => NOW)!;
  const bound = await profileFor({ userId: 'uA', qqId: Number(A) }, '状态怎么存');
  assert.match(bound!.text, /不要主动复述/);
  assert.match(bound!.text, /A 在主群/);
  for (const not of ['Kubernetes', 'B 的事', '网页事实']) assert.doesNotMatch(bound!.text, new RegExp(not));
  const web = await profileFor({ userId: 'uW' }, '提示词');
  assert.match(web!.text, /W 的网页事实/);
  assert.doesNotMatch(web!.text, /A 在主群|A 的网页事实/);
  assert.equal(webProfile({}, s.sql, () => NOW), undefined, 'off without MEMBER_PROFILES');

  const asked: string[] = [];
  const ask = async (input: { context: string }) => { asked.push(input.context); return { text: '回答', trace: { model: 'm', system: 's', messages: [{ role: 'user', content: [{ type: 'text', text: input.context }] }] } }; };
  const deps = { sql: s.sql, ask: ask as any, limits: { dailyLimit: 20, guestDaily: 200, guestPerIpDaily: 5, timeoutMs: 60_000 }, now: () => NOW, profileFor };
  const emit = { delta() {}, replace() {}, status() {} };
  const r = await edgeChat({ userId: 'uA', qqId: Number(A) }, '状态怎么存', emit, new AbortController().signal, deps);
  assert.equal(r.status, 'ok');
  assert.match(asked[0]!, /A 在主群/);
  const log = (r as any).log;
  assert.equal(log.profileFacts, 1);
  assert.doesNotMatch(JSON.stringify(log), /A 在主群/, 'the R2 turn log keeps the count only');
  await edgeChat({ guestKey: 'ab'.repeat(32) }, '访客的问题', emit, new AbortController().signal, deps);
  assert.doesNotMatch(asked[1]!, /关于提问者/);
  // Nothing from the web turn is written back into any profile.
  assert.equal(allFacts(s).length, 5);
});

// ---------------------------------------------------------------- the owner's and the admin's routes

const ENV = (s: Setup, extra: Record<string, string> = {}) => ({ DB: s.d1, ALLOWED_HOSTS: HOST, ACCOUNT_SECRET: SECRET, ACCOUNTS_AT_EDGE: '1', EDGE_ROUTES: 'profiles,admin-session,admin-profiles', MEMBER_PROFILES: 'on', ...extra });
async function call(env: any, pathname: string, o: { token?: string; admin?: boolean; body?: unknown; headers?: Record<string, string> } = {}) {
  const cookies = [o.token ? `qb_user=${o.token}` : '', o.admin ? `qb_dash=${ADMIN}` : ''].filter(Boolean).join('; ');
  const res = await worker.fetch(new Request(`https://${HOST}${pathname}`, {
    method: o.body === undefined ? 'GET' : 'POST',
    headers: { ...(cookies ? { cookie: cookies } : {}), ...(o.body === undefined ? {} : { 'content-type': 'application/json', origin: `https://${HOST}` }), ...o.headers },
    ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
  }), env, { waitUntil() {} } as any);
  return { status: res.status, body: await res.json().catch(() => null) as any, text: '' };
}

test('owner API: only the signed-in owner, a bound account sees its QQ person, never another person', async () => {
  const s = setup();
  qa(s, scope(G, A), '102', '2026-10-21T01:00:00.000Z', '我在学 LangGraph，状态怎么存', '……');
  const a1 = fact(s, scope(G, A), '在学 LangGraph', { sources: ['102'] });
  const a2 = fact(s, scope(H, A), '在学 Kubernetes', { category: 'level:k8s' });
  const b1 = fact(s, scope(G, B), 'B 的事：在学 Rust');
  const w1 = fact(s, 'web:uW', '在学提示词');
  const env = ENV(s);
  assert.equal((await call(env, '/api/workspace/profile')).status, 401, 'visitor');
  const mine = await call(env, '/api/workspace/profile', { token: TOKEN.uA });
  assert.equal(mine.status, 200);
  const flat = JSON.stringify(mine.body);
  assert.deepEqual(mine.body.scopes.map((x: any) => [x.kind, x.paused, x.facts.map((f: any) => f.id)]).sort(), [['group', false, [a1]], ['group', false, [a2]]].sort());
  assert.deepEqual(mine.body.scopes.flatMap((x: any) => x.facts).find((f: any) => f.id === a1).basis, [{ at: '2026-10-21T01:00:00.000Z', question: '我在学 LangGraph，状态怎么存' }]);
  for (const leak of [A, G, H, 'qq:', 'group:', 'Rust', '提示词']) assert.ok(!flat.includes(leak), `response carries ${leak}`);
  assert.match(mine.body.scopes[0].key, /^g[0-9a-f]{12}$/);
  const w = await call(env, '/api/workspace/profile', { token: TOKEN.uW });
  assert.deepEqual(w.body.scopes.map((x: any) => [x.kind, x.key, x.facts.map((f: any) => f.id)]), [['web', 'web', [w1]]]);

  // Someone else's fact: 404, unchanged. Own: edited to origin user, deleted with text cleared.
  assert.equal((await call(env, '/api/workspace/profile', { token: TOKEN.uA, body: { action: 'edit', id: b1, text: '改别人的' } })).status, 404);
  assert.equal((await call(env, '/api/workspace/profile', { token: TOKEN.uA, body: { action: 'delete', id: w1 } })).status, 404);
  assert.equal(row(s, b1).text, 'B 的事：在学 Rust');
  assert.equal(row(s, w1).deleted_at, null);
  const edit = await call(env, '/api/workspace/profile', { token: TOKEN.uA, body: { action: 'edit', id: a1, text: '在学 LangGraph 的持久化' } });
  assert.equal(edit.status, 200);
  assert.deepEqual([row(s, a1).text, row(s, a1).origin], ['在学 LangGraph 的持久化', 'user']);
  const refused = await call(env, '/api/workspace/profile', { token: TOKEN.uA, body: { action: 'edit', id: a1, text: '手机 13800001111' } });
  assert.deepEqual([refused.status, refused.body.code], [400, 'number']);
  assert.equal((await call(env, '/api/workspace/profile', { token: TOKEN.uA, body: { action: 'edit', id: a1, text: '最近失眠' } })).body.code, 'health');
  assert.equal((await call(env, '/api/workspace/profile', { token: TOKEN.uA, body: { action: 'edit', id: a1 } })).status, 400);
  assert.equal((await call(env, '/api/workspace/profile', { token: TOKEN.uA, body: { action: 'delete', id: a2, extra: 1 } })).status, 400);
  const del = await call(env, '/api/workspace/profile', { token: TOKEN.uA, body: { action: 'delete', id: a2 } });
  assert.equal(del.status, 200);
  assert.equal(row(s, a2).text, '');
  assert.equal(del.body.scopes.flatMap((x: any) => x.facts).some((f: any) => f.id === a2), false);
  // Cross-site POST, the gate off, the route on the origin.
  assert.equal((await call(env, '/api/workspace/profile', { token: TOKEN.uA, body: { action: 'delete', id: a1 }, headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await call(ENV(s, { MEMBER_PROFILES: 'off' }), '/api/workspace/profile', { token: TOKEN.uA })).status, 404);
  // A bound account that left the group can still see and delete what is kept about it.
  s.raw.prepare('UPDATE group_membership SET in_group=0 WHERE qq_id=?').run(Number(A));
  assert.equal((await call(env, '/api/workspace/profile', { token: TOKEN.uA })).body.scopes.length, 1);
  // Deleting a web-only account deletes its facts.
  s.raw.prepare("DELETE FROM users WHERE id='uW'").run();
  assert.equal(s.raw.prepare("SELECT count(*) AS n FROM member_profile_facts WHERE subject='web:uW'").get()!.n, 0);
});

test('admin switch: admin only; off stops extraction and injection, and the owner sees the group paused', async () => {
  const s = setup();
  fact(s, scope(G, A), '在学 LangGraph');
  const env = ENV(s);
  assert.equal((await call(env, '/api/admin/profile-groups')).status, 401);
  assert.equal((await call(env, '/api/admin/profile-groups', { token: TOKEN.uA, body: { group: G, enabled: false } })).status, 401, 'a member is not an admin');
  assert.equal((await call(env, '/api/admin/profile-groups', { admin: true, body: { group: 'abc', enabled: false } })).status, 400);
  const off = await call(env, '/api/admin/profile-groups', { admin: true, body: { group: G, enabled: false } });
  assert.equal(off.status, 200);
  assert.deepEqual(off.body.groups.map((g: any) => [g.groupId, g.enabled, g.updatedBy]), [[G, false, 'password']]);
  assert.equal(off.body.defaultEnabled, true);
  assert.equal((await call(env, '/api/workspace/profile', { token: TOKEN.uA })).body.scopes[0].paused, true);
  assert.deepEqual(await facts.groupLiveFacts(s.sql, G, A), []);
  assert.equal((await extract(s, async () => { throw new Error('never called'); })).calls, 0);
});

// ---------------------------------------------------------------- extraction: the web lane (#1168)

const THREAD = (n: number) => `thread${String(n).padStart(10, '0')}`;
function webTurn(s: Setup, user: string, thread: string, id: string, at: string, question: string, answer = '……') {
  s.raw.prepare("INSERT INTO agent_threads(user_id, id, origin, title, created_at, updated_at) VALUES (?,?,'web',?,?,?) ON CONFLICT DO NOTHING").run(user, thread, question.slice(0, 20), at, at);
  s.raw.prepare('INSERT INTO agent_thread_turns VALUES (?,?,?,?,?,?)').run(user, thread, id, at, question, answer);
}
function webUser(s: Setup, id: string, status = 'active') {
  s.raw.prepare('INSERT INTO users(id, email, created_at, status) VALUES (?,?,?,?)').run(id, `${id}@example.org`, T, status);
}
const webMark = (s: Setup, sc: string) => (s.raw.prepare("SELECT json_extract(value, '$.after_id') AS after_id FROM kv_state WHERE namespace='member_profile_marks' AND key=?").get(sc) as { after_id: string } | undefined)?.after_id;

test("web lane: a web-only account's turns become its web facts; a bound account's web turns reach no profile", async () => {
  const s = setup();
  qa(s, scope(G, A), '102', '2026-10-21T01:00:00.000Z', 'A 在群里问：LangGraph 状态怎么存', '……');
  webTurn(s, 'uW', THREAD(1), 'w-1', '2026-10-21T01:00:00.000Z', '我在学提示词工程，few-shot 怎么挑例子', '挑和目标分布接近的……');
  webTurn(s, 'uW', THREAD(2), 'w-2', '2026-10-21T02:00:00.000Z', '另一个对话串：想转 agent 方向', '……');
  webTurn(s, 'uW', THREAD(1), 'w-3', '2026-10-21T03:00:00.000Z', '被过滤成固定句的一轮', '我可以帮你查群里已经公开的内容。');
  webTurn(s, 'uW', THREAD(1), 'w-4', '2026-10-24T11:58:00.000Z', '刚问的，还没稳定');
  webTurn(s, 'uA', THREAD(3), 'a-1', '2026-10-21T04:00:00.000Z', 'A 在网页上问：我在准备 Rust 面试', '……');
  webUser(s, 'uD', 'disabled');
  webTurn(s, 'uD', THREAD(4), 'd-1', '2026-10-21T05:00:00.000Z', '停用账号的问题');
  const m = model(({ turns }) => ({ ops: turns.some(t => t.id === 'w-1') ? [
    { op: 'add', category: 'learning', text: '在学提示词工程', confidence: 0.7, sources: ['w-1'] },
    { op: 'add', category: 'goal', text: '想转 agent 方向', confidence: 0.6, sources: ['w-2'] },
  ] : turns.map(t => ({ op: 'add', category: 'learning', text: `群里记下 ${t.id}`, confidence: 0.5, sources: [t.id] })) }));
  const r = await extract(s, m.generate);
  assert.deepEqual([r.calls, r.web, r.notWebOnly, r.deferred], [2, 1, 2, 0], 'one group call, one web call; the bound and the disabled account are not read');
  const web = JSON.parse(m.prompts[1]!);
  assert.deepEqual(web.turns.map((t: any) => t.id), ['w-1', 'w-2'], 'both threads, in time order; not the fallback line, not the unsettled turn');
  for (const p of m.prompts) assert.doesNotMatch(p, /Rust 面试|停用账号/, "a bound or disabled account's web turns never reach the model");
  assert.doesNotMatch(m.prompts[0]!, /提示词/, 'web turns are not in the group call');
  assert.deepEqual(allFacts(s).map(f => [f.scope, f.subject, f.group_id, f.account_id, f.text, JSON.parse(f.sources).join(), f.observed_at]), [
    [scope(G, A), `qq:${A}`, G, null, '群里记下 102', '102', '2026-10-21T01:00:00.000Z'],
    ['web:uW', 'web:uW', null, 'uW', '在学提示词工程', 'w-1', '2026-10-21T01:00:00.000Z'],
    ['web:uW', 'web:uW', null, 'uW', '想转 agent 方向', 'w-2', '2026-10-21T02:00:00.000Z'],
  ]);
  assert.equal(webMark(s, 'web:uA'), undefined, "the bound account's watermark is not touched");
  assert.equal(webMark(s, 'web:uW'), 'w-3', 'the fallback row is read past');

  // Idempotent: nothing new, no call. Then only the new turn, after the unsettled one became old enough.
  assert.equal((await extract(s, m.generate)).calls, 0);
  webTurn(s, 'uW', THREAD(2), 'w-5', '2026-10-24T11:40:00.000Z', '下周有一场 agent 岗面试');
  const next = model(({ existing }) => {
    assert.deepEqual(existing.map(f => f.text).sort(), ['在学提示词工程', '想转 agent 方向'].sort(), "uW's own facts only");
    return { ops: [{ op: 'add', category: 'status', text: '有一场 agent 岗的面试', confidence: 0.8, event_at: '2026-10-28', sources: ['w-5'] }] };
  });
  assert.equal((await extract(s, next.generate, { now: NOW + 3_600_000 })).calls, 1);
  assert.deepEqual(JSON.parse(next.prompts[0]!).turns.map((t: any) => t.id), ['w-5', 'w-4']);
  assert.equal(allFacts(s).filter(f => f.scope.startsWith('group:')).length, 1, 'web turns never add to a group profile');

  // The facts apply on the web for that account; a bound member still reads only its group facts there.
  const profileFor = webProfile({ MEMBER_PROFILES: 'on' }, s.sql, () => NOW + 3_600_000)!;
  assert.match((await profileFor({ userId: 'uW' }, '面试'))!.text, /有一场 agent 岗的面试/);
  assert.doesNotMatch((await profileFor({ userId: 'uA', qqId: Number(A) }, '面试'))!.text, /提示词|Rust/);

  // Unbound later: its web turns are read then, into its web scope only.
  s.raw.prepare("UPDATE qq_bindings SET status='unbound', unbound_at=? WHERE user_id='uA'").run(T);
  webTurn(s, 'uA', THREAD(3), 'a-2', '2026-10-24T13:00:00.000Z', '解绑之后又问了一个问题');
  const later = model(({ turns }) => ({ ops: [{ op: 'add', category: 'learning', text: '在准备 Rust 方向', confidence: 0.6, sources: [turns[0]!.id] }] }));
  assert.equal((await extract(s, later.generate, { now: NOW + 2 * 3_600_000 })).calls, 1);
  assert.deepEqual(JSON.parse(later.prompts[0]!).turns.map((t: any) => t.id), ['a-1', 'a-2']);
  assert.deepEqual(allFacts(s).filter(f => f.text === '在准备 Rust 方向').map(f => f.scope), ['web:uA']);
  assert.deepEqual(await facts.groupLiveFacts(s.sql, G, A).then(l => l.map(f => f.text)), ['群里记下 102']);
});

test('web lane: the owner wins and banned content is dropped, as in groups; the owner sees the web basis', async () => {
  const s = setup();
  webTurn(s, 'uW', THREAD(1), 'w-1', '2026-10-21T01:00:00.000Z', '我在学提示词工程，few-shot 怎么挑例子');
  webTurn(s, 'uW', THREAD(1), 'w-2', '2026-10-21T02:00:00.000Z', '我在杭州，提示词怎么写');
  const edited = fact(s, 'web:uW', '在学提示词', { sources: ['w-1'] });
  const removed = fact(s, 'web:uW', '想转 agent 方向', { category: 'goal', sources: ['w-1'] });
  assert.equal(await facts.editOwnFact(s.sql, ['web:uW'], edited, '在学提示词工程，会挑 few-shot 了', NOW), true);
  assert.equal(await facts.deleteOwnFact(s.sql, ['web:uW'], removed, NOW), true);
  const m = model(() => ({ ops: [
    { op: 'update', id: edited, text: '模型想改写', confidence: 0.9, sources: ['w-1'] },
    { op: 'expire', id: edited, sources: ['w-1'] },
    { op: 'add', category: 'goal', text: '想转 agent 方向', confidence: 0.8, sources: ['w-1'] },
    { op: 'add', category: 'status', text: '住在杭州，在学提示词', confidence: 0.8, sources: ['w-2'] },
  ] }));
  const r = await extract(s, m.generate);
  assert.deepEqual([r.calls, r.added + r.updated + r.expired, r.dropped], [1, 0, 4]);
  assert.deepEqual([row(s, edited).text, row(s, edited).origin, row(s, edited).expired_at], ['在学提示词工程，会挑 few-shot 了', 'user', null]);
  assert.equal(allFacts(s).length, 2);
  const mine = await call(ENV(s), '/api/workspace/profile', { token: TOKEN.uW });
  assert.deepEqual(mine.body.scopes.map((x: any) => [x.kind, x.facts.map((f: any) => [f.id, f.basis])]), [['web', [[edited, [{ at: '2026-10-21T01:00:00.000Z', question: '我在学提示词工程，few-shot 怎么挑例子' }]]]]]);
  // A deleted thread leaves no basis (and nothing to read again).
  s.raw.prepare("DELETE FROM agent_threads WHERE user_id='uW'").run();
  assert.deepEqual((await call(ENV(s), '/api/workspace/profile', { token: TOKEN.uW })).body.scopes[0].facts[0].basis, []);
});

test('web lane caps: one per-run cap with the groups, a daily cap on its own row; a lease, a failed call is retried', async () => {
  const s = setup();
  const users = ['uX1', 'uX2', 'uX3'];
  for (const [i, u] of users.entries()) { webUser(s, u); webTurn(s, u, THREAD(i), `x-${i}`, `2026-10-21T0${i}:00:00.000Z`, `第 ${i} 个网页账号的问题`); }
  qa(s, scope(G, A), '102', '2026-10-21T01:00:00.000Z', '群里的问题', '……');
  const m = model(({ turns }) => ({ ops: [{ op: 'add', category: 'learning', text: `记下 ${turns[0]!.id}`, confidence: 0.5, sources: [turns[0]!.id] }] }));
  const webCursor = () => (s.raw.prepare("SELECT cursor FROM job_leases WHERE job_name='member_profile_web'").get() as { cursor: string | null } | undefined)?.cursor ?? null;
  // The groups go first and share the per-run cap: nothing is left for the web this run.
  const first = await extract(s, m.generate, { caps: { perRun: 1 } });
  assert.deepEqual([first.calls, first.web, first.deferred, allFacts(s).filter(f => f.account_id).length], [1, 1, 1, 0]);
  assert.equal(webCursor(), null, 'the cursor waits for the deferred accounts');
  const second = await extract(s, m.generate, { caps: { perGroupDay: 2 } });
  assert.deepEqual([second.calls, second.deferred], [2, 1], 'the web row had its own two calls; the third account waits');
  assert.deepEqual({ ...s.raw.prepare("SELECT count AS calls FROM rate_counters WHERE namespace='member_profile_calls' AND subject='web'").get() }, { calls: 2 });
  // Another run holds the lease: this one leaves the web lane alone.
  s.raw.prepare("INSERT INTO job_leases(job_name, owner, lease_until, cursor, updated_at) VALUES ('member_profile_web', 'other', ?, NULL, ?) ON CONFLICT(job_name) DO UPDATE SET lease_until = excluded.lease_until").run(NOW + 86_400_000 + 60_000, new Date(NOW).toISOString());
  const leased = await extract(s, m.generate, { now: NOW + 86_400_000 });
  assert.deepEqual([leased.calls, leased.web, leased.skipped], [0, 0, 1]);
  s.raw.prepare("UPDATE job_leases SET lease_until=0 WHERE job_name='member_profile_web'").run();
  // A failed call does not advance; the next run reads the same turn.
  const failed = await extract(s, async () => { throw new Error('review model failed'); }, { now: NOW + 86_400_000 });
  assert.deepEqual([failed.calls, failed.failed, failed.deferred], [1, 1, 1]);
  const nextDay = await extract(s, m.generate, { now: NOW + 86_400_000 });
  assert.deepEqual([nextDay.calls, nextDay.deferred], [1, 0]);
  assert.deepEqual(allFacts(s).filter(f => f.account_id).map(f => f.scope).sort(), users.map(u => `web:${u}`));
  assert.equal(webCursor(), new Date(NOW + 86_400_000 - 15 * 60_000).toISOString());
  assert.deepEqual(s.raw.prepare("SELECT window AS day FROM rate_counters WHERE namespace='member_profile_calls' AND subject='web'").all().map((r: any) => r.day), ['2026-10-25'], 'older days are purged');
  assert.equal((await extract(s, m.generate, { now: NOW + 86_400_000, web: false })).web, 0);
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
  return { prepare: text => wrap(sql.prepare(text), text), batch: statements => { for (const st of statements) record((st as Rec).text, (st as Rec).values); return sql.batch(statements.map(st => (st as Rec).inner)); } };
}

/**
 * Accepted scans: none — switching `member_profile_groups` to `kv_state` + `job_leases` eliminates even the
 * legacy switch-list table scan (now a `kv_state` PK namespace search).
 */
const ALLOWED_SCANS: { sql: string; step: string }[] = [];

test('query plans: extraction, injection and the owner statements use an index', async () => {
  const s = setup();
  for (let i = 0; i < 30; i++) {
    qa(s, scope(G, `3010${i}`), `6${i}`, `2026-10-21T0${i % 10}:00:00.000Z`, `问题 ${i}`, '……');
    qa(s, `private:4000${i}`, `7${i}`, `2026-10-21T0${i % 10}:00:00.000Z`, `私聊 ${i}`, '……');
    webUser(s, `uP${i}`);
    for (let j = 0; j < 3; j++) webTurn(s, `uP${i}`, THREAD(i * 10 + j), `p-${i}-${j}`, `2026-10-21T0${(i + j) % 10}:00:00.000Z`, `网页问题 ${i} ${j}`);
    webTurn(s, 'uA', THREAD(900 + i), `a-${i}`, `2026-10-21T0${i % 10}:30:00.000Z`, `绑定账号的网页问题 ${i}`);
  }
  s.raw.exec('ANALYZE');
  const plans = new Map<string, Plan>();
  const sql = recorder(s.sql, s.raw, plans);
  const m = model(({ turns }) => ({ ops: [{ op: 'add', category: 'learning', text: `记下 ${turns[0]!.id}`, confidence: 0.5, sources: [turns[0]!.id] }] }));
  await extract(s, m.generate, { sql, caps: { perRun: 3 } });
  const made = allFacts(s);
  assert.equal(made.length, 3);
  // The web lane: the run above spent its calls on the group, so this one reads and writes web rows.
  await extract(s, m.generate, { sql, groups: [], caps: { perRun: 2 } });
  const web = allFacts(s).filter(f => f.account_id);
  assert.equal(web.length, 2);
  await facts.ownerProfile(sql, [web[0]!.scope], async g => g);
  const [one, two, three] = await Promise.all(made.map(async r => (await facts.scopeFacts(sql, r.scope))[0]!));
  const qq = (f: { scope: string }) => f.scope.split(':').at(-1)!;
  await facts.groupLiveFacts(sql, G, qq(one!));
  await facts.subjectLiveFacts(sql, `qq:${qq(one!)}`);
  await facts.ownerProfile(sql, ['web:uA', `qq:${qq(one!)}`], async g => g);
  await facts.editOwnFact(sql, [`qq:${qq(one!)}`], one!.id, '改过的', NOW);
  await facts.deleteOwnFact(sql, [`qq:${qq(two!)}`], two!.id, NOW);
  await facts.listSwitches(sql);
  await facts.setSwitchStatement(sql, G, true, 'password', NOW).run();
  await facts.groupEnabled(sql, G);
  await sql.prepare(EXTRACT_SQL.update).bind('更新', 0.6, '[]', T, null, T, three!.id, three!.scope).run();
  await sql.prepare(EXTRACT_SQL.expire).bind(T, T, three!.id, three!.scope).run();
  if (process.env.PRINT_PLANS) for (const p of plans.values()) console.log(`${p.sql}\n  ${p.steps.join('\n  ')}\n`);
  for (const needed of Object.values(EXTRACT_SQL)) assert.ok(plans.has(needed), needed);
  const scans = [...plans.values()].flatMap(p => p.steps.filter(st => /^SCAN /.test(st) && !/^SCAN CONSTANT ROW/.test(st)).map(step => ({ sql: p.sql, step })));
  assert.deepEqual(scans, ALLOWED_SCANS);
  const candidates = plans.get(EXTRACT_SQL.candidates)!.steps.join(' ');
  assert.match(candidates, /conversation_turns_time/, 'new rows are found by time, not by reading the whole group');
  assert.match(plans.get(EXTRACT_SQL.webCandidates)!.steps.join(' '), /agent_thread_turns_time/, 'accounts with new web turns are found by time');
  assert.match(plans.get(EXTRACT_SQL.webTurns)!.steps.join(' '), /agent_thread_turns_at \(user_id=\?/, "one account's turns, not every account's since its watermark");
});
