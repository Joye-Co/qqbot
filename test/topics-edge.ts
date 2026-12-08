import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const { fakeD1 } = await import('./fake-d1.js');
const { routeModeForPath } = await import('../gateway/worker/route-table.js');
const worker = (await import('../gateway/worker/index.js')).default;

const HOST = 'dash.example';
const T = '2026-10-01T00:00:00.000Z';
const S = (n: number) => n.toString(16).padStart(24, '0');
const MODEL = 'deepseek/deepseek-v4.1-flash';
const TOKEN = 'ab'.repeat(32);
const COOKIE = `qb_dash=${TOKEN}`;

function d1() {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys=ON');
  for (const file of fs.readdirSync('gateway/migrations').filter(name => name.endsWith('.sql')).sort()) raw.exec(fs.readFileSync(path.join('gateway/migrations', file), 'utf8'));
  raw.prepare('INSERT INTO admin_sessions(token_hash, expires_at) VALUES (?, ?)').run(createHash('sha256').update(TOKEN).digest('hex'), '2099-01-01T00:00:00.000Z');
  for (const [id, role, text] of [[S(1), 'user', '记忆怎么做'], [S(11), 'bot', '分层存'], [S(2), 'user', '工具怎么选'], [S(12), 'bot', '看场景']] as const) {
    raw.prepare('INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)').run(id, T, role, role === 'user' ? '群友1' : 'bot', text);
  }
  raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by) VALUES (?,?,'recorded'), (?,?,'recorded')").run(S(1), S(11), S(2), S(12));
  raw.prepare("INSERT INTO public_knowledge(id, created_at, kind, topic, summary, confidence, source_ids) VALUES ('k1', ?, 'qa', '记忆分层', '短期和长期分开', 'high', ?)").run(T, JSON.stringify([S(1)]));
  return raw;
}

const AGENT_S0 = 'agent-engineering-s0';
const AGENT_S1 = 'agent-engineering-s1';
const CAREER_S0 = 'career-s0';
const CAREER_S1 = 'career-s1';

function seedCatalog(raw: DatabaseSync) {
  const node = raw.prepare('INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?)');
  node.run('agent-engineering', 'Agent 工程', '从入门到上线', null, 0, T, T);
  node.run(AGENT_S0, '记忆', '', 'agent-engineering', 0, T, T);
  node.run(AGENT_S1, '工具', '', 'agent-engineering', 1, T, T);
  node.run('career', '求职', '', null, 1, T, T);
  node.run(CAREER_S0, '简历', '', 'career', 0, T, T);
  node.run(CAREER_S1, '记忆', '', 'career', 1, T, T);
  const label = raw.prepare('INSERT INTO topic_labels(kind, content_id, topic_id, sub_id, tags, status, source, model, confidence, locked, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  label.run('qa', S(1), 'agent-engineering', AGENT_S0, '["RAG"]', 'applied', 'model', MODEL, 0.9, 0, T);
  label.run('qa', S(2), 'career', CAREER_S1, '[]', 'pending', 'model', MODEL, 0.4, 0, T);
  label.run('qa', S(3), 'career', null, '[]', 'applied', 'human', null, null, 1, T);
  label.run('knowledge', 'k1', 'agent-engineering', null, '[]', 'applied', 'model', MODEL, 0.8, 0, T);
}

function envOf(raw: DatabaseSync, over: Record<string, string> = {}) {
  return { DB: fakeD1(raw), ALLOWED_HOSTS: HOST, GATEWAY_KEY: 'k', UPSTREAM_ORIGIN: 'https://origin.example', ROUTE_ADMIN_TOPICS: 'worker', ...over };
}

async function call(env: object, method: string, pathname: string, body?: unknown) {
  const init: RequestInit = { method, headers: { 'x-real-ip': '203.0.113.9', origin: `https://${HOST}`, cookie: COOKIE } };
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await worker.fetch(new Request(`https://${HOST}${pathname}`, init), env);
  return { status: res.status, body: await res.json() as any };
}

test('topic paths are migrated to the Worker (#1742)', () => {
  assert.equal(routeModeForPath({}, '/api/topics'), 'worker');
  assert.equal(routeModeForPath({}, '/api/topics/items'), 'worker');
  assert.equal(routeModeForPath({ ROUTE_ADMIN_TOPICS: 'origin' }, '/api/topics'), 'worker');
});

test('a freshly migrated empty catalog returns 200 and allows creating the first root folder (#53)', async () => {
  const raw = d1();
  const env = envOf(raw, { EDGE_ROUTES: 'public-entries' });
  const revBefore = (raw.prepare("SELECT n FROM projection_revisions WHERE domain = 'topics'").get() as { n: number }).n;

  const emptyCatalog = await call(env, 'GET', '/api/topics');
  assert.equal(emptyCatalog.status, 200);
  assert.deepEqual(emptyCatalog.body, { items: [] });

  const emptyPending = await call(env, 'GET', '/api/topics/items?status=pending');
  assert.equal(emptyPending.status, 200);
  assert.deepEqual(emptyPending.body, { items: [], total: 0, page: 1, pageSize: 20 });
  assert.equal((await call(env, 'GET', '/api/topics/items?topic=missing')).status, 404);
  assert.equal((await call(env, 'POST', '/api/topics', { op: 'create', id: 'child', name: '子目录', parentId: 'missing' })).status, 404);

  const created = await call(env, 'POST', '/api/topics', { op: 'create', id: 'getting-started', name: '入门指南', intro: '首个话题目录' });
  assert.equal(created.status, 200);
  assert.deepEqual(created.body, { ok: true });

  const revAfter = (raw.prepare("SELECT n FROM projection_revisions WHERE domain = 'topics'").get() as { n: number }).n;
  assert.equal(revAfter, revBefore + 1);
  assert.equal((raw.prepare("SELECT value FROM kv_state WHERE namespace = 'topic_store' AND key = 'owner'").get() as { value: string }).value, 'worker');

  const catalogAfter = await call(env, 'GET', '/api/topics');
  assert.equal(catalogAfter.status, 200);
  assert.deepEqual(catalogAfter.body, {
    items: [{
      id: 'getting-started', name: '入门指南', intro: '首个话题目录', position: 0,
      qaCount: 0, knowledgeCount: 0, pendingCount: 0, children: [],
    }],
  });

  const visitor = await call(env, 'GET', '/api/public/topics');
  assert.equal(visitor.status, 200);
  assert.deepEqual(visitor.body.items.map((item: { id: string; name: string }) => [item.id, item.name]), [['getting-started', '入门指南']]);
});

test('an unmigrated database without topic_nodes still returns 503 (#53)', async () => {
  const raw = new DatabaseSync(':memory:');
  raw.exec(`CREATE TABLE admin_sessions (token_hash TEXT PRIMARY KEY, expires_at TEXT NOT NULL) STRICT;`);
  raw.prepare('INSERT INTO admin_sessions(token_hash, expires_at) VALUES (?, ?)').run(createHash('sha256').update(TOKEN).digest('hex'), '2099-01-01T00:00:00.000Z');
  const env = envOf(raw);
  assert.equal((await call(env, 'GET', '/api/topics')).status, 503);
  assert.equal((await call(env, 'POST', '/api/topics', { op: 'create', id: 'x', name: 'X' })).status, 503);
});

test('worker answers and writes topic operations, and keeps the public view and entry steps in step', async () => {
  const raw = d1();
  seedCatalog(raw);
  // Entry on career step 1 (记忆), and a pending update on agent step 1 (工具).
  raw.prepare(`INSERT INTO entries(id, title, conclusion, points, type, discussion, topic_id, step, as_of, may_expire, status, featured, created_at, updated_at)
    VALUES ('e1', '标题', '结论', '["要点"]', 'method', NULL, 'career', 1, '2026-10-01', 0, 'draft', 0, ?, ?)`).run(T, T);
  raw.prepare(`INSERT INTO entries(id, title, conclusion, points, type, discussion, topic_id, step, as_of, may_expire, status, featured, created_at, updated_at, pending_payload, pending_summary, pending_at)
    VALUES ('e2', '标题二', '结论', '["要点"]', 'method', NULL, 'agent-engineering', 1, '2026-10-01', 0, 'published', 0, ?, ?, ?, '更新', ?)`).run(T, T, JSON.stringify({ id: 'e2', topicId: 'agent-engineering', step: 1 }), T);
  const env = envOf(raw);

  const catalog = await call(env, 'GET', '/api/topics');
  assert.equal(catalog.status, 200);
  assert.deepEqual(catalog.body.items.map((t: { id: string }) => t.id), ['agent-engineering', 'career']);
  assert.equal((await call(env, 'GET', '/api/topics/items?status=pending')).body.total, 1);
  assert.equal((await call(env, 'GET', '/api/topics/items?topic=agent-engineering&kind=qa')).body.items.length, 1);
  assert.equal((await call(env, 'GET', '/api/topics/items?topic=nope')).status, 404);
  assert.equal((await call(env, 'GET', '/api/topics/items?bogus=1')).status, 400);

  assert.equal((await call(env, 'POST', '/api/topics', { op: 'create', id: 'rag', name: 'RAG', intro: '检索' })).status, 200);
  assert.equal((await call(env, 'POST', '/api/topics', { op: 'create', id: 'rag-basics', name: '入门', parentId: 'rag' })).status, 200);
  assert.equal((await call(env, 'POST', '/api/topics', { op: 'create', id: 'rag', name: '重复' })).status, 400);
  assert.equal((await call(env, 'POST', '/api/topics', { op: 'create', id: 'deep', name: '三级', parentId: 'rag-basics' })).status, 400);
  assert.equal((await call(env, 'POST', '/api/topics', { op: 'create', id: 'Bad Id', name: 'x' })).status, 400);
  assert.equal((await call(env, 'POST', '/api/topics', { op: 'rename', id: 'rag', name: '检索增强' })).status, 200);
  assert.equal((await call(env, 'POST', '/api/topics', { op: 'intro', id: 'missing', intro: 'x' })).status, 404);
  assert.equal((await call(env, 'POST', '/api/topics', { op: 'reorder', parentId: null, ids: ['rag', 'agent-engineering', 'career'] })).status, 200);
  assert.equal((await call(env, 'POST', '/api/topics', { op: 'reorder', parentId: null, ids: ['rag'] })).status, 400);
  assert.equal((await call(env, 'POST', '/api/topics', { op: 'confirm', items: [{ kind: 'qa', id: S(2) }, { kind: 'qa', id: S(3) }] })).status, 200);
  assert.equal((await call(env, 'POST', '/api/topics', { op: 'confirm', items: [{ kind: 'qa', id: S(9) }] })).status, 404);
  assert.equal((await call(env, 'POST', '/api/topics', { op: 'move', items: [{ kind: 'knowledge', id: 'k1' }], topicId: 'rag', subId: 'rag-basics' })).status, 200);
  assert.equal((await call(env, 'POST', '/api/topics', { op: 'move', items: [{ kind: 'qa', id: S(1) }], topicId: 'rag', subId: AGENT_S0 })).status, 400);

  // Reorder the agent children: e2's pending step follows 工具 from 1 to 0.
  assert.equal((await call(env, 'POST', '/api/topics', { op: 'reorder', parentId: 'agent-engineering', ids: [AGENT_S1, AGENT_S0] })).status, 200);
  assert.equal(JSON.parse((raw.prepare("SELECT pending_payload FROM entries WHERE id='e2'").get() as { pending_payload: string }).pending_payload).step, 0);
  // Merge career into agent: 记忆 exists on both, 简历 is reparented. e1 (career step 1 = 记忆) lands on agent's 记忆 (now step 1).
  assert.equal((await call(env, 'POST', '/api/topics', { op: 'merge', from: 'career', into: 'agent-engineering' })).status, 200);
  assert.deepEqual({ ...raw.prepare("SELECT topic_id, step FROM entries WHERE id='e1'").get() }, { topic_id: 'agent-engineering', step: 1 });

  // Public view: topic_nodes in catalog order with child names, and applied topic_labels for public content only (S(3) is not public).
  const parents = raw.prepare('SELECT id, name, position FROM topic_nodes WHERE parent_id IS NULL ORDER BY position').all().map(row => ({ ...row }));
  assert.deepEqual(parents.map(row => row.id), ['rag', 'agent-engineering']);
  const childNames = (parentId: string) => raw.prepare('SELECT name FROM topic_nodes WHERE parent_id = ? ORDER BY position').all(parentId).map(row => row.name);
  assert.deepEqual(parents.map(row => childNames(String(row.id))), [['入门'], ['工具', '记忆', '简历']]);
  const assigned = raw.prepare("SELECT kind, content_id, topic_id, sub_id FROM topic_labels WHERE status = 'applied' ORDER BY kind, content_id").all().map(row => ({ ...row }));
  assert.deepEqual(assigned, [
    { kind: 'knowledge', content_id: 'k1', topic_id: 'rag', sub_id: 'rag-basics' },
    { kind: 'qa', content_id: S(1), topic_id: 'agent-engineering', sub_id: AGENT_S0 },
    { kind: 'qa', content_id: S(2), topic_id: 'agent-engineering', sub_id: AGENT_S0 },
    { kind: 'qa', content_id: S(3), topic_id: 'agent-engineering', sub_id: null },
  ]);
  // The public topic list reads the catalog directly.
  const visitor = await call(envOf(raw, { EDGE_ROUTES: 'public-entries' }), 'GET', '/api/public/topics');
  assert.equal(visitor.status, 200);
  assert.deepEqual(visitor.body.items.map((item: { id: string }) => item.id), ['rag', 'agent-engineering']);
  // #1775 Step 2: topic_label_events was dropped in 0099.
  assert.equal(raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'topic_label_events'").get(), undefined);
});

test('approving a classified Q&A makes it public with its topic label and bumps messages', async () => {
  const raw = d1();
  seedCatalog(raw);
  const id = S(3), ans = S(13);
  raw.prepare('INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)').run(ans, T, 'bot', 'bot', '简历先写核心项目');
  raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by) VALUES (?,?,'recorded')").run(id, ans);
  raw.prepare("INSERT INTO review_candidates(kind, id, payload, approved) VALUES ('message', ?, ?, 0)").run(id, JSON.stringify({ id, t: T, role: 'user', speaker: '群友2', text: '简历怎么写' }));
  const beforeRev = (raw.prepare("SELECT n FROM projection_revisions WHERE domain = 'messages'").get() as { n: number }).n;
  const res = await call(envOf(raw, { EDGE_ROUTES: 'admin-content' }), 'POST', '/api/public-review', { kind: 'message', id, approved: true });
  assert.equal(res.status, 200);
  assert.ok((raw.prepare("SELECT n FROM projection_revisions WHERE domain = 'messages'").get() as { n: number }).n > beforeRev);
  assert.ok(raw.prepare('SELECT id FROM public_messages WHERE id = ?').get(id));
  const pub = await call(envOf(raw, { EDGE_ROUTES: 'public-projection' }), 'GET', '/api/public/conversations?topic=career');
  assert.equal(pub.status, 200);
  assert.ok(pub.body.items.some((item: { id: string }) => item.id === id));
});

test('cloud classifier rows count as labels until an admin decides', async () => {
  const raw = d1();
  seedCatalog(raw);
  for (const [id, role, text] of [[S(4), 'user', '提示词怎么写'], [S(14), 'bot', '先写目标']] as const) {
    raw.prepare('INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)').run(id, T, role, role === 'user' ? '群友3' : 'bot', text);
  }
  raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by) VALUES (?,?,'recorded')").run(S(4), S(14));
  const cloud = raw.prepare("INSERT INTO topic_labels(kind, content_id, topic_id, sub_id, tags, status, source, model, confidence, locked, updated_at) VALUES ('qa', ?, ?, NULL, '[]', ?, 'model', ?, ?, 0, ?) ON CONFLICT(kind, content_id) DO NOTHING");
  cloud.run(S(1), 'career', 'applied', MODEL, 0.9, T); // the existing human label for S(1) wins
  cloud.run(S(4), 'agent-engineering', 'applied', MODEL, 0.9, T);
  cloud.run(S(5), 'career', 'pending', MODEL, 0.5, T);
  const env = envOf(raw);

  const pending = await call(env, 'GET', '/api/topics/items?status=pending&topic=career');
  assert.deepEqual(pending.body.items.map((item: { id: string; source: string }) => [item.id, item.source]).sort(), [[S(2), 'model'], [S(5), 'model']]);
  const catalog = await call(env, 'GET', '/api/topics');
  assert.equal(catalog.body.items.find((item: { id: string }) => item.id === 'agent-engineering').qaCount, 2);

  assert.equal((await call(env, 'POST', '/api/topics', { op: 'rename', id: 'career', name: '求职准备' })).status, 200);
  const view = () => raw.prepare("SELECT content_id, topic_id FROM topic_labels WHERE kind = 'qa' AND status = 'applied' ORDER BY content_id").all().map(row => [row.content_id, row.topic_id]);
  assert.deepEqual(view(), [[S(1), 'agent-engineering'], [S(3), 'career'], [S(4), 'agent-engineering']]);

  // Confirming a cloud row writes a human label, which then locks it as human.
  assert.equal((await call(env, 'POST', '/api/topics', { op: 'confirm', items: [{ kind: 'qa', id: S(5) }] })).status, 200);
  assert.deepEqual({ ...raw.prepare("SELECT topic_id, status, source, locked FROM topic_labels WHERE content_id = ?").get(S(5)) }, { topic_id: 'career', status: 'applied', source: 'human', locked: 1 });
});

test('public topic counts include answers filed by an applied classification when the entry has no topic (#1065)', async () => {
  const raw = d1();
  raw.prepare("INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES ('agent-engineering', 'Agent 工程', '', NULL, 0, ?, ?)").run(T, T);
  raw.prepare("INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES ('agent-engineering-s0', '记忆', '', 'agent-engineering', 0, ?, ?)").run(T, T);
  raw.prepare("INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES ('agent-engineering-s1', '工具', '', 'agent-engineering', 1, ?, ?)").run(T, T);
  raw.prepare("INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES ('coding-tools', '编程工具', '', NULL, 1, ?, ?)").run(T, T);
  raw.prepare("INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES ('coding-tools-s0', '编辑器', '', 'coding-tools', 0, ?, ?)").run(T, T);
  raw.prepare("INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('projection', 'entries_visitor_scope', 'all', ?)").run(T);
  const insert = (id: string, topic: string | null, source: string) => {
    raw.prepare(`INSERT INTO entries(id, title, conclusion, points, type, discussion, topic_id, step, as_of, may_expire, status, featured, created_at, updated_at)
      VALUES (?, ?, '结论', '["要点"]', 'method', NULL, ?, NULL, '2026-10-01', 0, 'published', 0, ?, ?)`).run(id, id, topic, T, T);
    raw.prepare('INSERT OR IGNORE INTO public_messages(id, t, role, speaker, text) VALUES (?, ?, ?, ?, ?)').run(source, T, 'user', '群友1', '公开来源');
    raw.prepare('INSERT INTO entry_sources(entry_id, source_id) VALUES (?, ?)').run(id, source);
  };
  insert('from-source', null, S(1));
  insert('knowledge-k1', null, S(2));
  insert('explicit', 'coding-tools', S(3));
  insert('nowhere', null, S(4));
  raw.prepare("INSERT INTO topic_labels(kind, content_id, topic_id, sub_id, status, source, locked, updated_at) VALUES ('qa', ?, 'agent-engineering', 'agent-engineering-s1', 'applied', 'human', 1, ?)").run(S(1), T);
  raw.prepare("INSERT INTO topic_labels(kind, content_id, topic_id, sub_id, status, source, locked, updated_at) VALUES ('qa', ?, 'agent-engineering', NULL, 'applied', 'human', 1, ?)").run(S(2), T);
  raw.prepare("INSERT INTO topic_labels(kind, content_id, topic_id, sub_id, status, source, locked, updated_at) VALUES ('knowledge', 'k1', 'coding-tools', 'coding-tools-s0', 'applied', 'human', 1, ?)").run(T);
  const env = envOf(raw, { EDGE_ROUTES: 'public-entries' });
  const list = await call(env, 'GET', '/api/public/topics');
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.items.map((item: { id: string; entryCount: number; steps: { count: number }[] }) => [item.id, item.entryCount, item.steps.map(step => step.count)]), [
    ['agent-engineering', 1, [0, 1]],
    ['coding-tools', 2, [1]],
  ]);
  const agent = await call(env, 'GET', '/api/public/entries?topic=agent-engineering');
  assert.deepEqual(agent.body.items.map((item: { id: string }) => item.id), ['from-source']);
  const detail = await call(env, 'GET', '/api/public/topics?id=coding-tools');
  assert.deepEqual(detail.body.items[0].steps[0].entries.map((item: { id: string }) => item.id), ['knowledge-k1']);
  assert.deepEqual(detail.body.items[0].unstepped.map((item: { id: string }) => item.id), ['explicit']);
});

// #1085: pending labels usually point at content that is not public yet. Titles for the admin page
// come from that page's ids only: public rows first, then review_candidates. Public routes stay on public tables.
const QA_TITLE = '未公开问题标题甲';
const QA_EXCERPT = '未公开回答摘要乙';
const DISCUSS = '未公开讨论标题丙';
const KNOW_TITLE = '未公开精华标题丁';
const KNOW_EXCERPT = '未公开精华摘要戊';
const OVERRIDE = '候选不该盖过公开标题';
const PHONE = '13800138000';
const PUBLIC_DISCUSS = '已公开讨论标题';
const ANSWER_Q = '回答编号对应的问题';
const ANSWER_A = '回答编号对应的回答';
const SECRETS = [QA_TITLE, QA_EXCERPT, DISCUSS, KNOW_TITLE, KNOW_EXCERPT, OVERRIDE, PHONE];

function pendingLibrary() {
  const raw = d1();
  raw.prepare("INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES ('career', '求职', '', NULL, 0, ?, ?)").run(T, T);
  const message = (id: string, role: 'user' | 'bot', text: string, approved = 0) => {
    raw.prepare("INSERT INTO review_candidates(kind, id, payload, approved) VALUES ('message', ?, ?, ?)").run(id, JSON.stringify({
      id, t: T, role, speaker: role === 'user' ? '群友2' : 'bot', text,
    }), approved);
  };
  const label = (kind: 'qa' | 'knowledge', id: string, at: string) => {
    raw.prepare("INSERT INTO topic_labels(kind, content_id, topic_id, sub_id, tags, status, source, model, confidence, locked, updated_at) VALUES (?, ?, 'career', NULL, '[]', 'pending', 'model', ?, 0.4, 0, ?)").run(kind, id, MODEL, at);
  };
  raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by) VALUES (?,?,'recorded')").run(S(20), S(21));
  message(S(20), 'user', QA_TITLE);
  message(S(21), 'bot', QA_EXCERPT);
  label('qa', S(20), '2026-10-08T00:00:00.000Z');
  message(S(22), 'user', DISCUSS);
  label('qa', S(22), '2026-10-07T00:00:00.000Z');
  raw.prepare('INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)').run(S(23), T, 'user', '群友4', PUBLIC_DISCUSS);
  label('qa', S(23), '2026-10-06T00:00:00.000Z');
  raw.prepare("INSERT INTO review_candidates(kind, id, payload, approved) VALUES ('knowledge', 'note-hidden', ?, 0)").run(JSON.stringify({
    id: 'note-hidden', createdAt: T, kind: 'qa', topic: KNOW_TITLE, summary: KNOW_EXCERPT, confidence: 'high', sourceIds: [S(1)],
  }));
  label('knowledge', 'note-hidden', '2026-10-05T00:00:00.000Z');
  for (const [id, role, text] of [[S(26), 'user', ANSWER_Q], [S(25), 'bot', ANSWER_A]] as const) {
    raw.prepare('INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)').run(id, T, role, role === 'user' ? '群友5' : 'bot', text);
  }
  raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by) VALUES (?,?,'recorded')").run(S(26), S(25));
  label('qa', S(25), '2026-10-04T00:00:00.000Z');
  label('qa', S(24), '2026-10-03T00:00:00.000Z');
  message(S(27), 'user', `联系 ${PHONE} 不要显示`);
  label('qa', S(27), '2026-10-02T00:00:00.000Z');
  message(S(1), 'user', OVERRIDE, 1);
  label('qa', S(1), '2026-10-01T00:00:00.000Z');
  raw.prepare("INSERT INTO review_candidates(kind, id, payload, approved) VALUES ('knowledge', 'k1', ?, 1)").run(JSON.stringify({
    id: 'k1', createdAt: T, kind: 'qa', topic: OVERRIDE, summary: OVERRIDE, confidence: 'high', sourceIds: [S(1)],
  }));
  label('knowledge', 'k1', '2026-09-30T00:00:00.000Z');
  return raw;
}

function recordD1(raw: DatabaseSync) {
  const queries: { sql: string; args: unknown[] }[] = [];
  const inner = fakeD1(raw);
  const db = {
    prepare(sql: string) {
      const stmt = inner.prepare(sql);
      const wrap = (args: unknown[]) => {
        const bound = args.length ? stmt.bind(...args) : stmt;
        return {
          bind: (...more: unknown[]) => wrap(more),
          all: async () => { queries.push({ sql, args }); return bound.all(); },
          first: async () => { queries.push({ sql, args }); return bound.first(); },
          run: async () => { queries.push({ sql, args }); return bound.run(); },
        };
      };
      return wrap([]);
    },
    batch: (statements: Parameters<ReturnType<typeof fakeD1>['batch']>[0]) => inner.batch(statements),
  };
  return { db, queries };
}

const titleReads = (queries: { sql: string; args: unknown[] }[]) => queries.filter(q => /public_turns|public_messages|public_knowledge|review_candidates/.test(q.sql));

test('admin pending titles use unpublished candidates and name a missing row (#1085)', async () => {
  const raw = pendingLibrary();
  const env = envOf(raw);
  const list = await call(env, 'GET', '/api/topics/items?status=pending&pageSize=50');
  assert.equal(list.status, 200);
  assert.equal(list.body.total, 9);
  const byId = Object.fromEntries(list.body.items.map((item: { id: string }) => [item.id, item]));
  assert.deepEqual([byId[S(20)].title, byId[S(20)].excerpt], [QA_TITLE, QA_EXCERPT]);
  assert.deepEqual([byId[S(22)].title, byId[S(22)].excerpt], [DISCUSS, '']);
  assert.deepEqual([byId[S(23)].title, byId[S(23)].excerpt], [PUBLIC_DISCUSS, '']);
  assert.deepEqual([byId['note-hidden'].title, byId['note-hidden'].excerpt], [KNOW_TITLE, KNOW_EXCERPT]);
  assert.deepEqual([byId[S(25)].title, byId[S(25)].excerpt], [ANSWER_Q, ANSWER_A]);
  assert.deepEqual([byId[S(24)].title, byId[S(24)].excerpt], [`qa ${S(24)}`, '可能已撤下或尚未收录']);
  assert.deepEqual([byId[S(27)].title, byId[S(27)].excerpt], [`qa ${S(27)}`, '可能已撤下或尚未收录']);
  assert.deepEqual([byId[S(1)].title, byId[S(1)].excerpt], ['记忆怎么做', '分层存']);
  assert.deepEqual([byId.k1.title, byId.k1.excerpt], ['记忆分层', '短期和长期分开']);
  const shown = JSON.stringify(list.body);
  assert.equal(shown.includes(PHONE), false);
  assert.equal(shown.includes(OVERRIDE), false);

  const anon = await worker.fetch(new Request(`https://${HOST}/api/topics/items?status=pending&pageSize=50`, {
    headers: { 'x-real-ip': '203.0.113.9', origin: `https://${HOST}` },
  }), env);
  assert.equal(anon.status, 401);
  assert.equal((await anon.text()).includes(QA_TITLE), false);

  const visitor = envOf(raw, { EDGE_ROUTES: 'public-projection,public-entries' });
  for (const path of ['/api/public/messages', '/api/public/conversations', '/api/public/knowledge', '/api/public/topics', `/api/public/conversations?q=${encodeURIComponent(QA_TITLE)}`, `/api/public/knowledge?id=note-hidden`]) {
    const res = await call(visitor, 'GET', path);
    const text = JSON.stringify(res.body);
    for (const secret of SECRETS) assert.equal(text.includes(secret), false, `${path} ${res.status} leaked ${secret}`);
  }
});

test('admin topic titles are read for the current page ids only (#1085)', async () => {
  const raw = pendingLibrary();
  const recorded = recordD1(raw);
  const env = { ...envOf(raw), DB: recorded.db };
  const page = async (n: number) => {
    recorded.queries.splice(0);
    const res = await call(env, 'GET', `/api/topics/items?status=pending&page=${n}&pageSize=1`);
    assert.equal(res.status, 200);
    return { res, queries: titleReads(recorded.queries) };
  };
  const first = await page(1);
  assert.equal(first.res.body.items[0].id, S(20));
  assert.equal(first.res.body.items[0].title, QA_TITLE);
  assert.ok(first.queries.length > 0);
  for (const query of first.queries) {
    assert.match(query.sql, /\bIN\s*\(\s*\?/, query.sql);
    assert.equal(/\bjoin\b/i.test(query.sql), false, query.sql);
    assert.ok(query.args.length > 0);
  }
  assert.equal(first.queries.some(query => /public_knowledge|kind = 'knowledge'/.test(query.sql)), false);
  assert.deepEqual([...new Set(first.queries.flatMap(query => query.args))].sort(), [S(20), S(21)].sort());

  const second = await page(2);
  assert.equal(second.res.body.items[0].id, S(22));
  assert.equal(second.res.body.items[0].title, DISCUSS);
  assert.ok(second.queries.length > 0);
  for (const query of second.queries) assert.equal(/\bjoin\b/i.test(query.sql), false, query.sql);
  assert.deepEqual([...new Set(second.queries.flatMap(query => query.args))].sort(), [S(22)]);
  assert.equal(second.queries.some(query => String(query.args).includes(S(20)) || String(query.args).includes(S(21))), false);
});

test('admin-topics is migrated to always run in the Worker and stays out of EDGE_ROUTES (#1742)', async () => {
  const { routeMode } = await import('../gateway/worker/route-table.js');
  assert.equal(routeMode({}, 'admin-topics'), 'worker');
  assert.equal(routeMode({ EDGE_ROUTES: '' }, 'admin-topics'), 'worker');
});
