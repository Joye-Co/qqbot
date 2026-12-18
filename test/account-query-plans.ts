import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { d1Sql, type SqlDb, type SqlStatement, type SqlValue } from '../src/db/sql.js';
import { fakeD1 } from './fake-d1.js';
import { openMigratedDb } from './helpers/migrated-d1.js';

// #324: D1 bills rows *scanned*, not rows returned. Every statement the account code runs goes through
// a recorder that asks SQLite for its query plan; a full scan of a table that grows with use fails here,
// before it becomes a bill. Same SQLite engine as D1, so the plans carry over.
const { accountDb } = await import('../src/accounts/account-db.js');
const { LoginService, DEFAULT_LIMITS } = await import('../src/accounts/login.js');
const { BindingService } = await import('../src/accounts/binding.js');
const { resolveViewer } = await import('../src/accounts/viewer.js');
const { submitReport, listReports, mintAttachmentLink, readAttachment } = await import('../src/support/reports.js');
const { activeAttributions, readAttribution, saveAttribution } = await import('../src/accounts/attribution.js');
const { hiddenLevelQqIds, levelHiddenStatement, markRankSeen, readLevelDisplay, setLevelHidden } = await import('../src/accounts/level-display.js');
const { PEOPLE } = await import('../gateway/worker/contributors.js');
const { countCrawl, markActiveDay, usageStats } = await import('../src/accounts/usage-stats.js');
const { quotaRemaining } = await import('../src/web-agent/edge-quota.js');
const { edgeChat } = await import('../src/web-agent/edge-chat.js');
const { deleteThreads, listWebThreads, markRead, webTurns } = await import('../src/web-agent/edge-threads.js');
const { markSeen, seenAt } = await import('../src/accounts/workspace-index.js');

/**
 * Full scans that are fine, with the reason. Everything else must use an index.
 * Keys are `<table>` as SQLite names it in the plan.
 */
export const ALLOWED_SCANS: Record<string, string> = {
  withdrawal_requests: 'the admin list reads the partial index withdrawal_requests_open, which holds open requests only',
  contributor_profiles: 'public responses and the copy pass read the partial indexes contributor_profiles_attr_on, contributor_profiles_level_hidden, and contributor_profiles_label (#1008)',
  contributor_stats: 'one row per person with a level; the copy pass compares it every 5 minutes, a Worker isolate reads it at most once a minute (#1008)',
};

type Plan = { sql: string; steps: string[] };
type Recorded = SqlStatement & { inner: SqlStatement; text: string; values: SqlValue[] };
/** Wraps the store's SQL: every statement, alone or in a batch, has its plan taken once with its real values. */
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

test('account queries on the D1 adapter: every flow runs, and no full scan of a growing table (#324)', async () => {
  const db = openMigratedDb();
  const plans = new Map<string, Plan>();
  const sql = recorder(d1Sql(fakeD1(db)), db, plans);
  const store = accountDb(sql);

  const secret = 's'.repeat(43), outbox: { code: string; link?: string }[] = [];
  let now = Date.parse('2026-10-01T00:00:00Z');
  const clock = () => now;
  const login = new LoginService(store, secret, () => async (_to, code, link) => { outbox.push({ code, link }); return true; }, DEFAULT_LIMITS, clock, () => '123456', t => `https://site.example.org/login#token=${t}`);
  const binder = new BindingService(store, secret, async () => true, clock);

  // Login: code, link, session, logout.
  await login.start('a@example.org', '198.51.100.1');
  const a = await login.verify('a@example.org', '000000').then(() => login.verify('a@example.org', outbox[0].code));
  assert.equal(a.status, 'ok');
  now += DEFAULT_LIMITS.cooldownMs;
  await login.start('b@example.org', '198.51.100.2');
  const b = await login.verifyLink(new URLSearchParams(new URL(outbox[1].link!).hash.slice(1)).get('token'));
  assert.equal(b.status, 'ok');
  const userA = a.status === 'ok' ? a : (undefined as never), userB = b.status === 'ok' ? b : (undefined as never);
  await login.session(userA.token);
  now += DEFAULT_LIMITS.slideAfterMs;
  await login.session(userA.token);

  // Binding: web code, QQ claim and confirm, state, history, membership, unbind.
  const { code } = await binder.start(userA.userId) as { code: string };
  await binder.awaitingConfirm(userA.userId);
  await binder.intercepts(111111111, code);
  await binder.handleMessage(111111111, code);
  await binder.intercepts(111111111, '确认');
  await binder.handleMessage(111111111, '确认');
  await binder.binding(userA.userId);
  await binder.history(userA.userId);
  await binder.membership(111111111);
  await binder.refreshMembership(111111111, 0);
  await binder.refreshStale(0, 10);
  await resolveViewer(await login.session(userA.token), store, binder.inGroup);
  await binder.memberLeft(111111111);
  await binder.unbind(userA.userId);

  // Web agent: quota, threads, guests.
  const limits = { dailyLimit: 20, maxConcurrent: 4, timeoutMs: 1000, guestDaily: 10, guestPerIpDaily: 1 } as any;
  const emit = { delta() {}, replace() {} };
  const r = await edgeChat({ userId: userA.userId }, '问', emit, new AbortController().signal, { sql, ask: async () => ({ text: '答' }), limits, now: clock }) as any;
  await edgeChat({ guestKey: 'g' }, '访客问', emit, new AbortController().signal, { sql, ask: async () => ({ text: '答' }), limits, now: clock });
  await quotaRemaining(sql, { userId: userA.userId }, limits, now);
  await quotaRemaining(sql, { guestKey: 'g' }, limits, now);
  await listWebThreads(sql, userA.userId);
  await webTurns(sql, userA.userId, r.threadId);
  await markRead(sql, userA.userId, r.threadId, new Date(now).toISOString());
  await deleteThreads(sql, userA.userId, r.threadId);
  await deleteThreads(sql, userA.userId);

  // Attribution (#734): turn on, read, list for public responses, turn off.
  await saveAttribution(store, userA.userId, { enabled: true, name: '张三', link: 'https://github.com/zhangsan' });
  await readAttribution(store, userA.userId);
  await activeAttributions(store);
  await saveAttribution(store, userA.userId, { enabled: false });

  // Level display (#741): hide, read, congratulate once, list the hidden for public responses.
  await setLevelHidden(store, userA.userId, true);
  await readLevelDisplay(store, userA.userId);
  await markRankSeen(store, userA.userId, 3);
  await hiddenLevelQqIds(store);

  // Contributor labels/levels batch + Worker read (#815).
  db.prepare("INSERT INTO qq_bindings(user_id, qq_id, status, bound_at) VALUES (?,?,'bound',?)").run(userA.userId, 222222222, new Date(now).toISOString());
  await sql.batch([levelHiddenStatement(store, userA.userId, true)]);
  await sql.prepare(PEOPLE).all();
  await setLevelHidden(store, userA.userId, false);

  // Support reports (#537): text plus metadata, owner list, admin list, permission check.
  const sent = await submitReport(store, userA.userId, { description: '页面打不开', attachment: { contentType: 'image/png', size: 8, objectKey: 'ab'.repeat(32) } }, now, true);
  assert.equal(sent.status, 200);
  const mine = await listReports(store, { userId: userA.userId, admin: false }, now);
  await listReports(store, { userId: userA.userId, admin: true }, now);
  const attachmentId = mine[0]?.attachments[0]?.id;
  assert.ok(attachmentId);
  await mintAttachmentLink(store, login, { userId: userA.userId, admin: false }, attachmentId, now);
  await readAttachment(store, { userId: userA.userId, admin: false }, attachmentId);

  // Account days and crawler counts (#796): the Worker's writes and the admin card's reads.
  await markSeen(store, userA.userId, new Date(now).toISOString());
  assert.equal(await seenAt(store, userA.userId), new Date(now).toISOString());
  await markActiveDay(sql, userA.userId, now);
  await markActiveDay(sql, userA.userId, now);
  await countCrawl(sql, { bot: 'Googlebot', kind: 'qa', status: '2xx' }, now);
  await countCrawl(sql, { bot: 'Googlebot', kind: 'qa', status: '2xx' }, now);
  await usageStats(sql, now);
  await usageStats(sql, now, { from: '2026-09-01', to: '2026-10-01' });

  // Sessions and the account itself.
  await login.logout(userB.token);
  await login.logoutAll(userA.userId);
  await sql.prepare('DELETE FROM users WHERE id=?').bind(userB.userId).run();

  const allowedScan = (steps: readonly string[], step: string) => {
    if (/^SCAN CONSTANT ROW/.test(step) || /VIRTUAL TABLE INDEX \d+:M/.test(step)) return true;
    const sub = /^SCAN \(subquery-(\d+)\)$/.exec(step);
    return !!sub && steps.includes(`CO-ROUTINE (subquery-${sub[1]})`);
  };
  const scans = [...plans.values()].flatMap(p => p.steps.filter(s => /^SCAN /.test(s) && !allowedScan(p.steps, s)).map(s => ({ sql: p.sql, step: s })));
  if (process.env.PRINT_PLANS) for (const p of plans.values()) console.log(`${p.sql}\n  ${p.steps.join('\n  ')}\n`);
  const bad = scans.filter(({ step }) => { const m = /^SCAN (\w+)/.exec(step); return !m || !ALLOWED_SCANS[m[1]]; });
  assert.deepEqual(bad, [], 'full scans: add an index, or allow the table with a reason');
  assert.ok(plans.size > 30, `the flows above ran ${plans.size} distinct statements`);
  db.close();
});
