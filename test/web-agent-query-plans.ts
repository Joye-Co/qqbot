import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { d1Sql, type SqlDb, type SqlStatement, type SqlValue } from '../src/db/sql.js';
import { fakeD1 } from './fake-d1.js';
import { openMigratedDb } from './helpers/migrated-d1.js';

// #326: D1 bills rows scanned. Every statement the edge web agent runs is planned here.
// A full scan of a table that grows with use fails. FTS5's own index is not a table scan. LIKE is refused.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-web-agent-plans-'));
process.env.QQBOT_CONFIG_DIR = path.join(root, 'config');
const { edgeChat } = await import('../src/web-agent/edge-chat.js');
const { claimLock, quotaRemaining, releaseLock, takeQuota } = await import('../src/web-agent/edge-quota.js');
const { contextCorpus, listPublicTopics, recentCorpus, searchCorpus } = await import('../src/web-agent/edge-search.js');
const { deleteThreads, listWebThreads, markRead, pageEntry, pageQa, webTurns } = await import('../src/web-agent/edge-threads.js');
  const { qaIdByPrefix } = await import('../src/web-agent/card-tools.js');
  const { githubRepoStore } = await import('../src/web-agent/github-repo-cache.js');
after(() => fs.rmSync(root, { recursive: true, force: true }));

type Plan = { sql: string; steps: string[] };
type Recorded = SqlStatement & { inner: SqlStatement; text: string; values: SqlValue[] };

function recorder(sql: SqlDb, db: DatabaseSync, plans: Map<string, Plan>): SqlDb {
  const record = (s: Recorded) => {
    if (plans.has(s.text)) return;
    plans.set(s.text, { sql: s.text, steps: (db.prepare(`EXPLAIN QUERY PLAN ${s.text}`).all(...s.values) as { detail: string }[]).map(r => r.detail) });
  };
  const wrap = (inner: SqlStatement, text: string, values: SqlValue[] = []): Recorded => {
    const s: Recorded = {
      inner, text, values,
      bind: (...v) => wrap(inner.bind(...v), text, v),
      first: () => { record(s); return inner.first(); },
      all: () => { record(s); return inner.all(); },
      run: () => { record(s); return inner.run(); },
    } as Recorded;
    return s;
  };
  return {
    prepare: text => wrap(sql.prepare(text), text),
    batch: statements => { for (const s of statements) record(s as Recorded); return sql.batch(statements.map(s => (s as Recorded).inner)); },
  };
}

test('edge web-agent queries use an index, and none of them is a LIKE', async () => {
  const store = { db: openMigratedDb(), close() { this.db.close(); } };
  const t = '2026-10-15T02:00:00.000Z';
  store.db.prepare("INSERT INTO users(id, email, created_at, status) VALUES (?,?,?,'active')").run('user-1', 'a@example.org', t);
  store.db.prepare(`INSERT INTO entries (id, title, conclusion, points, type, as_of, may_expire, status, featured, created_at, updated_at) VALUES (?,?,?,'[]','method','2026-10-01',0,'published',1,?,?)`).run('entry0001', '夹夹检索测试标题', '结论是用边缘全文索引', t, t);
  store.db.prepare('INSERT INTO entries_fts (entry_id, body) VALUES (?,?)').run('entry0001', '夹夹检索测试标题\n结论是用边缘全文索引');
  store.db.prepare('INSERT INTO public_qa (id, question, answer, asked_on, url, visitor) VALUES (?,?,?,?,?,1)').run('qa00000001', '夹夹检索测试标题怎么做', '公开问答里的答案正文', '2026-10-01', '/qa/qa00000001');
  store.db.prepare('INSERT INTO public_qa_fts (qa_id, body) VALUES (?,?)').run('qa00000001', '夹夹检索测试标题怎么做\n公开问答里的答案正文');
  store.db.prepare('INSERT INTO public_messages (id, t, role, speaker, text) VALUES (?,?,?,?,?)').run('a'.repeat(24), '2026-10-01T03:00:00.000Z', 'user', '群友1', '夹夹检索测试标题怎么做');
  store.db.prepare('INSERT INTO public_messages (id, t, role, speaker, text) VALUES (?,?,?,?,?)').run('b'.repeat(24), '2026-10-01T03:00:05.000Z', 'bot', 'bot', '公开问答里的答案正文');
  store.db.prepare("INSERT INTO public_turns (question_id, answer_id, linked_by) VALUES (?,?,'recorded')").run('a'.repeat(24), 'b'.repeat(24));
  store.db.prepare('INSERT INTO dashboard_messages (id, t, role, speaker, text, group_id, qa_code) VALUES (?,?,?,?,?,1,?)').run('a'.repeat(24), '2026-10-01T03:00:00.000Z', 'user', '群友1', '夹夹检索测试标题怎么做', 'aaaaaaaa');
  const plans = new Map<string, Plan>();
  const sql = recorder(d1Sql(fakeD1(store.db)), store.db, plans);
  const now = Date.parse('2026-10-15T02:00:00Z');
  const limits = { dailyLimit: 20, guestDaily: 200, guestPerIpDaily: 10, timeoutMs: 1000 };
  const repoCache = githubRepoStore(sql);
  assert.equal(await repoCache.get('octo/demo', now), null);
  await repoCache.put('octo/demo', '0123456789abcdef0123456789abcdef01234567', '已读取公开仓库 octo/demo', now);
  assert.equal((await repoCache.get('octo/demo', now))?.sha, '0123456789abcdef0123456789abcdef01234567');
  assert.equal(await repoCache.getRawProbe?.('octo/demo', now), null);
  await repoCache.putRawProbe?.('octo/demo', '（GitHub 匿名接口限流了，暂时读不到源码。先按 README 和用户贴出的内容回答，并说明这次没看到源码。）', now);
  assert.match((await repoCache.getRawProbe?.('octo/demo', now)) ?? '', /限流/);
  await searchCorpus(sql, '夹夹检索测试标题', 'all');
  await searchCorpus(sql, '夹', 'featured');
  await contextCorpus(sql, [{ kind: 'entry', id: 'entry0001' }, { kind: 'qa', id: 'qa00000001' }], 'featured');
  await listPublicTopics(sql, 'all');
  await listPublicTopics(sql, 'featured');
  await recentCorpus(sql, '2026-09-25', 'featured');
  await recentCorpus(sql, '2026-09-25', 'all');
  await pageEntry(sql, 'entry0001', 'all');
  await pageQa(sql, 'qa00000001', 'featured');
  assert.equal(await qaIdByPrefix(sql, 'aaaaaaaa', 'all'), undefined);
  assert.equal(await qaIdByPrefix(sql, 'aaaaaaaa', 'featured'), undefined);
  await quotaRemaining(sql, { userId: 'user-1' }, limits, now);
  await quotaRemaining(sql, { guestKey: 'ab'.repeat(32) }, limits, now);
  assert.equal(await takeQuota(sql, { userId: 'user-1' }, limits, now), true);
  const version = await claimLock(sql, 'u:other', now, 1000);
  assert.equal(typeof version, 'number');
  await releaseLock(sql, 'u:other', version!);
  const result = await edgeChat({ userId: 'user-1' }, '夹夹检索测试标题', { delta() {}, replace() {} }, new AbortController().signal, {
    sql, ask: async () => ({ text: '根据资料，结论是用边缘全文索引' }), limits, now: () => now,
  });
  assert.equal(result.status, 'ok');
  const threadId = result.status === 'ok' ? result.threadId : undefined;
  assert.ok(threadId);
  await listWebThreads(sql, 'user-1');
  await webTurns(sql, 'user-1', threadId!);
  await markRead(sql, 'user-1', threadId!, t);
  await deleteThreads(sql, 'user-1', threadId);

  const like = [...plans.keys()].filter(text => /\blike\b/i.test(text));
  assert.deepEqual(like, []);
  const scans = [...plans.values()].flatMap(p => p.steps.filter(s => /^SCAN /.test(s) && !/^SCAN CONSTANT ROW/.test(s) && !s.includes('VIRTUAL TABLE INDEX')).map(s => ({ sql: p.sql, step: s })));
  if (process.env.PRINT_PLANS) for (const p of plans.values()) console.log(`${p.sql}\n  ${p.steps.join('\n  ')}\n`);
  assert.deepEqual(scans, []);
  assert.ok([...plans.values()].some(p => p.steps.some(s => s.includes('VIRTUAL TABLE INDEX'))), 'FTS lookup did not use the trigram index');
  store.close();
});
