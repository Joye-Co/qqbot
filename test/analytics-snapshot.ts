// #1092: nightly snapshot rows from fake events, and the admin read. No network, no remote D1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { TS_NODE_ARGS } from '../scripts/ts-loader.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fakeD1 } from './fake-d1.js';
import worker from '../gateway/worker/index.js';
import { nodeSql } from '../src/db/sql.js';
import {
  reportRange, snapshotFromSummary, snapshotNoteForRange, summarize, type Row,
} from '../src/analytics/umami-summary.js';
import {
  SELECT_SNAPSHOTS_SQL, assertSnapshotTarget, readAnalyticsSnapshots, melbourneDay, scheduledSnapshotDay, scheduledWeekDue,
  snapshotSqlitePath, snapshotUpsertSql, upsertSnapshot,
} from '../src/analytics/snapshot.js';

const TZ = 'Australia/Melbourne';
const HOST = 'site.example';
let seq = 0;

function database() {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys=ON');
  for (const f of fs.readdirSync('gateway/migrations').filter((name) => name.endsWith('.sql')).sort()) {
    raw.exec(fs.readFileSync(path.join('gateway/migrations', f), 'utf8'));
  }
  return raw;
}

function row(visitor: string, name: string, props: Row['props'] = {}, extra: Partial<Row> = {}): Row {
  const account = visitor.startsWith('u:');
  return {
    at: extra.at ?? ++seq, sessionId: extra.sessionId ?? (account ? `sess-${visitor}` : visitor.slice(2)),
    visitor, account, view: extra.view ?? false, name, path: extra.path ?? '', query: extra.query ?? '',
    referrer: extra.referrer ?? '', props, ...extra,
  };
}
const view = (visitor: string, pathName: string, extra: Partial<Row> = {}) =>
  row(visitor, '', {}, { view: true, path: pathName, ...extra });

const dayOpts = { period: 'day' as const, from: '2026-10-23', to: '2026-10-23' };

test('admin sessions are excluded as a whole person, and excluded_sessions counts those sessions', () => {
  const s = summarize([
    row('u:admin', '内容详情页打开', { type: '条目', id: 'e1', is_admin: true }, { sessionId: 'admin-a' }),
    view('u:admin', '/login', { sessionId: 'admin-b' }),
    row('u:admin', '提问', { q: '后台问题', http_status: 429, retrieved: 0 }, { sessionId: 'admin-a' }),
    row('u:scout', '提问', { q: '测试', retrieved: 1 }, { sessionId: 'scout-1' }),
    view('s:real', '/', { sessionId: 'real-1' }),
    row('s:real', '提问', { q: '公开问题', retrieved: 2 }, { sessionId: 'real-1' }),
  ], { ...dayOpts, excludeAccounts: ['scout'] });
  assert.equal(s.excludedVisitors, 2);
  assert.equal(s.excludedSessions, 3);
  assert.equal(s.visitors, 1);
  assert.equal(s.pageViews, 1);
  assert.equal(s.ask.questions, 1);
  assert.equal(s.ask.rateLimited, 0);
});

test('429 is not a failure, medians and entry split follow the events, empty retrieval skips limited turns', () => {
  const s = summarize([
    row('s:a', '提问', { q: '限流了', http_status: 429, retrieved: 0, tier: '访客' }),
    row('s:b', '提问', { q: '也限流', rate_limited: true, retrieved: 1, tier: '访客' }),
    row('s:c', '提问', { q: '没检索到', retrieved: 0, tier: '访客' }),
    row('s:d', '提问', { q: 'me@example.com 怎么加 123456', retrieved: 3, tier: '邮箱用户' }),
    row('s:d', '问夹夹回答成功', { first_token_ms: 100, total_ms: 400 }),
    row('s:e', '提问', { q: '第二个成功', retrieved: 1, tier: '访客' }),
    row('s:e', '问夹夹回答成功', { first_token_ms: 300, total_ms: 800 }),
    row('s:f', '问夹夹入口', { entry: '右下角' }),
    row('s:f', '问夹夹入口', { entry: '右下角' }),
    row('s:f', '问夹夹入口', { entry: '顶栏' }),
    row('s:f', '问夹夹入口', { entry: '侧栏' }),
    row('s:f', '问夹夹入口', { entry: '首页' }),
    row('s:j', '问夹夹入口', { entry: '首页' }),
    row('s:j', '问夹夹入口', { entry: '示例' }),
    row('s:g', '站内搜索', { q: '没有的词', results: 0, empty: true }),
    row('s:g', '站内搜索', { q: '有结果', results: 2, empty: false }),
    view('s:g', '/login'),
    view('s:g', '/login'),
    view('s:g', '/admin'),
    view('s:g', '/admin/trends'),
    view('s:g', '/'),
    row('s:h', '注册'),
    row('s:h', 'login_success', { is_new_user: true }),
    row('s:h', 'onboarding_step', { action: 'complete', step_name: 'welcome', step: 3 }),
    row('s:h', 'onboarding_step', { action: 'complete', step: 2 }),
    row('s:h', 'onboarding_step', { action: 'view', step_name: 'bind_qq', step: 3 }),
    row('s:i', '内容详情页打开', { type: '条目', id: 'e1', title: '写信给 me@example.com' }),
  ], dayOpts);
  assert.equal(s.ask.questions, 5);
  assert.equal(s.ask.answered, 2);
  assert.equal(s.ask.rateLimited, 2);
  assert.equal(s.ask.failures, 1);
  assert.equal(s.ask.emptyRetrieval, 1);
  assert.equal(s.ask.medianFirstTokenMs, 200);
  assert.equal(s.ask.medianTotalMs, 600);
  assert.equal(s.ask.entryBottomRight, 2);
  assert.equal(s.ask.entryTopBar, 1);
  assert.equal(s.ask.entryHome, 2);
  assert.equal(s.search.count, 2);
  assert.equal(s.search.zeroResults, 1);
  assert.equal(s.loginPageOpens, 2);
  assert.equal(s.accounts.signups, 1);
  assert.equal(s.accounts.logins, 1);
  assert.equal(s.onboarding.welcome, 1);
  assert.equal(s.onboarding.firstQuestion, 1);
  assert.equal(s.onboarding.bindQq, 0);
  assert.deepEqual(new Set(s.topQuestions.map((q) => q.term)), new Set(['也限流', '第二个成功', '没检索到', '限流了']));
  assert.deepEqual(s.topPages.map((p) => p.path), ['/login', '/']);
  const snap = snapshotFromSummary(s, { writtenAt: '2026-10-23T13:00:00.000Z', note: '' });
  assert.equal(snap.day, '2026-10-23');
  assert.equal(snap.period, 'day');
  assert.equal(snap.basis_version, '2026-11-02');
  assert.equal(snap.ask_entry_home, 2);
  assert.equal(snap.devices_registered, 1);
  assert.equal(snap.ask_rate_limited, 2);
  assert.equal(snap.ask_failures, 1);
  assert.equal(snap.ask_first_token_ms_median, 200);
  const detail = JSON.parse(snap.json) as { topContent: { title: string }[]; topQuestions: { term: string }[] };
  assert.equal(detail.topContent[0]?.title, '写信给 [已隐藏]');
  assert.ok(detail.topQuestions.every((q) => !q.term.includes('@') && !/\d{5,}/.test(q.term)));
  assert.doesNotMatch(snap.json, /example\.com|123456|admin/);
});

test('no successful answer stores null medians', () => {
  const s = summarize([row('s:a', '提问', { q: '只有提问', retrieved: 1 })], dayOpts);
  assert.equal(s.ask.medianFirstTokenMs, null);
  assert.equal(s.ask.failures, 1);
  assert.equal(s.ask.rateLimited, 0);
  const snap = snapshotFromSummary(s, { writtenAt: '2026-10-23T13:00:00.000Z', note: '截至采集时刻，区间还没结束' });
  assert.equal(snap.ask_first_token_ms_median, null);
  assert.equal(snap.ask_total_ms_median, null);
  assert.equal(snap.note, '截至采集时刻，区间还没结束');
});

test('Melbourne day boundary: the snapshot day is the local date, and the next midnight is the next day', () => {
  const now = Date.parse('2026-10-06T00:00:00.000Z');
  const range = reportRange('day', now, TZ, '2026-10-04');
  assert.equal(range.from, '2026-10-04');
  assert.equal(new Date(range.endAt).toISOString(), '2026-10-04T13:00:00.000Z');
  assert.equal(snapshotNoteForRange(range.endAt, range.to, TZ), '');
  const inside = view('s:in', '/', { at: range.endAt - 1, sessionId: 'in' });
  const outside = view('s:out', '/', { at: range.endAt, sessionId: 'out' });
  const kept = [inside, outside].filter((r) => r.at >= range.startAt && r.at < range.endAt);
  const s = summarize(kept, { period: 'day', from: range.from, to: range.to });
  assert.equal(s.visitors, 1);
  assert.equal(s.pageViews, 1);
  const partial = reportRange('day', Date.parse('2026-10-23T01:00:00.000Z'), TZ);
  assert.equal(partial.from, '2026-10-23');
  assert.equal(snapshotNoteForRange(partial.endAt, partial.to, TZ), '截至采集时刻，区间还没结束');
  const week = reportRange('week', now, TZ, '2026-10-23');
  const weekly = summarize([], { period: 'week', from: week.from, to: week.to });
  assert.equal(snapshotFromSummary(weekly, { writtenAt: '2026-10-23T13:00:00.000Z', note: '' }).day, week.from);
});

test('a rerun of the same day replaces metrics and written_at, and keeps one row', async () => {
  const raw = database();
  const sql = nodeSql(raw);
  const first = summarize([
    view('s:a', '/'),
    row('s:a', '提问', { q: '第一版', retrieved: 1 }),
  ], dayOpts);
  const rowA = snapshotFromSummary(first, { writtenAt: '2026-10-23T13:00:00.000Z', note: '' });
  await upsertSnapshot(sql, rowA);
  const second = summarize([
    view('s:a', '/'),
    view('s:b', '/'),
    row('s:a', '提问', { q: '第二版', retrieved: 0, http_status: 429 }),
  ], dayOpts);
  const rowB = snapshotFromSummary(second, { writtenAt: '2026-10-23T14:00:00.000Z', note: '截至采集时刻，区间还没结束' });
  raw.exec(snapshotUpsertSql(rowB));
  raw.exec(snapshotUpsertSql(rowB));
  const stored = raw.prepare('SELECT visitors, ask_rate_limited, ask_failures, note, written_at FROM analytics_snapshots').all() as { visitors: number; ask_rate_limited: number; ask_failures: number; note: string; written_at: string }[];
  assert.equal(stored.length, 1);
  assert.equal(stored[0].visitors, 2);
  assert.equal(stored[0].ask_rate_limited, 1);
  assert.equal(stored[0].ask_failures, 0);
  assert.equal(stored[0].note, '截至采集时刻，区间还没结束');
  assert.equal(stored[0].written_at, '2026-10-23T14:00:00.000Z');
});

test('0078: rows written before the home entry column read 0, and a new run stores it', async () => {
  const raw = database();
  const sql = nodeSql(raw);
  // The column list the nightly script used before 0078: the new column is left to its default.
  raw.exec(`INSERT INTO analytics_snapshots(period, day, excluded_sessions, visitors, pageviews, ask_questions, ask_successes, ask_failures, ask_rate_limited, ask_empty_retrieval, ask_entry_bottom_right, ask_entry_top_bar, searches, searches_zero_result, login_page_opens, login_successes, devices_registered, onboarding_welcome, onboarding_first_question, onboarding_bind_qq, basis_version, json, written_at)
    VALUES ('day', '2026-10-22', 0,1,1,0,0,0,0,0,3,1, 0,0,0,0,0,0,0,0, '2026-10-23', '{}', '2026-10-22T13:00:00.000Z')`);
  const s = summarize([view('s:a', '/'), row('s:a', '问夹夹入口', { entry: '首页' })], dayOpts);
  await upsertSnapshot(sql, snapshotFromSummary(s, { writtenAt: '2026-10-23T13:00:00.000Z', note: '' }));
  const got = await readAnalyticsSnapshots(sql, new URLSearchParams({ from: '2026-10-22', to: '2026-10-23' }), Date.parse('2026-10-23T02:00:00.000Z'));
  assert.deepEqual(got.items.map((item) => [item.day, item.basis_version, item.ask_entry_home, item.ask_entry_bottom_right]), [
    ['2026-10-22', '2026-10-23', 0, 3],
    ['2026-10-23', '2026-11-02', 1, 0],
  ]);
  assert.throws(() => raw.exec("UPDATE analytics_snapshots SET ask_entry_home = -1"));
});

test('the SQL file escapes quotes and refuses a row that is not a snapshot', () => {
  const raw = database();
  const base = snapshotFromSummary(summarize([view('s:a', '/')], dayOpts), { writtenAt: '2026-10-23T13:00:00.000Z', note: '' });
  const quoted = snapshotUpsertSql({ ...base, note: "it's a note", json: JSON.stringify({ q: "a'b" }) });
  assert.doesNotMatch(quoted, /;\s*DROP/i);
  raw.exec(quoted);
  const got = raw.prepare('SELECT note, json FROM analytics_snapshots').get() as { note: string; json: string };
  assert.equal(got.note, "it's a note");
  assert.equal(JSON.parse(got.json).q, "a'b");
  assert.throws(() => snapshotUpsertSql({ ...base, day: "2026-10-23'; DROP TABLE analytics_snapshots;--" }));
  assert.throws(() => snapshotUpsertSql({ ...base, visitors: -1 }));
  assert.throws(() => snapshotUpsertSql({ ...base, basis_version: 'has space' }));
  assert.throws(() => raw.exec("INSERT INTO analytics_snapshots (period, day) VALUES ('day', 'Oct 23')"));
});

test('a read is one primary-key range and does not scan the snapshot table', () => {
  const raw = database();
  const plan = (raw.prepare(`EXPLAIN QUERY PLAN ${SELECT_SNAPSHOTS_SQL}`).all('day', '2026-10-17', '2026-10-23') as { detail: string }[])
    .map((r) => r.detail).join('\n');
  assert.match(plan, /SEARCH analytics_snapshots USING (COVERING )?INDEX sqlite_autoindex_analytics_snapshots_1/, plan);
  assert.doesNotMatch(plan, /SCAN analytics_snapshots/);
});

test('the read defaults to the last 7 Melbourne days and does not mix week rows', async () => {
  const raw = database();
  const sql = nodeSql(raw);
  const write = async (day: string, period: 'day' | 'week' = 'day') => {
    const s = summarize([view('s:a', '/'), row('s:a', '提问', { q: day, retrieved: 1 })], { period, from: day, to: day });
    await upsertSnapshot(sql, snapshotFromSummary(s, { writtenAt: '2026-10-23T13:00:00.000Z', note: '' }));
  };
  await write('2026-10-16');
  await write('2026-10-17');
  await write('2026-10-23');
  await write('2026-10-19', 'week');
  const now = Date.parse('2026-10-23T02:00:00.000Z');
  const viewDefault = await readAnalyticsSnapshots(sql, new URLSearchParams(), now);
  assert.deepEqual([viewDefault.from, viewDefault.to, viewDefault.asOf], ['2026-10-17', '2026-10-23', '2026-10-23']);
  assert.deepEqual(viewDefault.items.map((item) => item.day), ['2026-10-17', '2026-10-23']);
  assert.equal(viewDefault.items[1]?.ask_questions, 1);
  assert.equal(typeof viewDefault.items[1]?.json, 'object');
  const week = await readAnalyticsSnapshots(sql, new URLSearchParams({ period: 'week', from: '2026-10-19', to: '2026-10-19' }), now);
  assert.deepEqual(week.items.map((item) => item.period), ['week']);
  await assert.rejects(() => readAnalyticsSnapshots(sql, new URLSearchParams({ from: '2026-10-01' }), now), /from 和 to/);
  await assert.rejects(() => readAnalyticsSnapshots(sql, new URLSearchParams({ from: '2026-13-01', to: '2026-13-02' }), now), /YYYY-MM-DD/);
  await assert.rejects(() => readAnalyticsSnapshots(sql, new URLSearchParams({ from: '2024-01-01', to: '2026-01-01' }), now), /366/);
  assert.equal(snapshotSqlitePath({}), null);
  assert.equal(snapshotSqlitePath({ QQBOT_SQLITE_PATH: '/srv/qqbot/prod/db/qqbot.sqlite' }), path.resolve('/srv/qqbot/prod/db/qqbot.sqlite'));
  assert.equal(snapshotSqlitePath({ QQBOT_DATA_DIR: '/srv/qqbot/staging' }), path.resolve('/srv/qqbot/staging/db/qqbot.sqlite'));
  assert.equal(snapshotSqlitePath({ QQBOT_DATA_DIR: '/srv/qqbot/staging' }, '/tmp/override.sqlite'), path.resolve('/tmp/override.sqlite'));
  assert.throws(() => snapshotSqlitePath({ QQBOT_SQLITE_PATH: '/tmp/bad\npath.sqlite' }));
});

test('edge: /api/admin/analytics-snapshot is admin-only and never calls out', async () => {
  const raw = database();
  // The endpoint defaults to the last 7 days of the real clock, so the snapshot day follows it.
  const today = melbourneDay(Date.now());
  const summary = summarize([view('s:a', '/'), row('s:a', '提问', { q: '公开问题', retrieved: 2 })], { period: 'day', from: today, to: today });
  raw.exec(snapshotUpsertSql(snapshotFromSummary(summary, { writtenAt: new Date().toISOString(), note: '' })));
  const adminToken = 'c'.repeat(64);
  raw.prepare('INSERT INTO admin_sessions(token_hash, expires_at) VALUES (?, ?)').run(
    createHash('sha256').update(adminToken).digest('hex'), '2099-01-01T00:00:00.000Z',
  );
  const env: Record<string, unknown> = {
    DB: fakeD1(raw), ALLOWED_HOSTS: HOST, EDGE_ROUTES: 'admin-session,admin-analytics',
    GATEWAY_KEY: 'k', UPSTREAM_ORIGIN: 'https://origin.example',
  };
  const upstream: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => { upstream.push(String(input)); return new Response('origin', { status: 599 }); }) as typeof fetch;
  const call = (method: string, headers: Record<string, string> = { cookie: `qb_dash=${adminToken}` }, e = env, p = '/api/admin/analytics-snapshot') =>
    worker.fetch(new Request(`https://${HOST}${p}`, { method, headers: { origin: `https://${HOST}`, ...headers } }), e, { waitUntil() {} });
  try {
    const ok = await call('GET');
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    const body = await ok.json() as { items: { visitors: number; day: string }[] };
    assert.equal(body.items.length, 1);
    assert.equal(body.items[0]?.visitors, 1);
    assert.equal(body.items[0]?.day, today);
    assert.doesNotMatch(JSON.stringify(body), /umami|password|@[a-z0-9.-]+\.[a-z]{2,}|\d{5,}/i);
    assert.equal((await call('GET', {})).status, 401);
    assert.equal((await call('GET', { cookie: `qb_dash=${'d'.repeat(64)}` })).status, 401);
    assert.equal((await call('POST', { cookie: `qb_dash=${adminToken}`, 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await call('POST')).status, 405);
    assert.equal((await call('GET', undefined, env, '/api/admin/analytics-snapshot?from=2026-10-40&to=2026-10-41')).status, 400);
    raw.exec('DROP TABLE analytics_snapshots');
    const missing = await call('GET');
    assert.equal(missing.status, 503);
    assert.deepEqual(await missing.json(), { error: '快照还没建表', code: 'ANALYTICS_SNAPSHOT_MISSING' });
    assert.deepEqual(upstream, []);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// #1661: production analytics_snapshots stayed at 0 rows. The only writer is this script, and without
// a SQLite target it exits 0. A scheduled run must fail closed, offline, before umami.
test('#1661 a scheduled snapshot exits 1 when the SQLite path is missing', () => {
  const run = spawnSync(process.execPath, [...TS_NODE_ARGS, 'scripts/analytics-weekly.ts', 'day', '--snapshot'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', NODE_PATH: process.env.NODE_PATH ?? '' },
  });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '');
  assert.match(run.stderr ?? '', /未设置 --db、QQBOT_SQLITE_PATH 或 QQBOT_DATA_DIR/);
  assert.doesNotMatch(`${run.stdout ?? ''}\n${run.stderr ?? ''}`, /wrangler|umami 登录|缺少 UMAMI/);
});

test('#1661 --if-due still refuses a missing SQLite path before it looks at the weekday', () => {
  const run = spawnSync(process.execPath, [...TS_NODE_ARGS, 'scripts/analytics-weekly.ts', 'week', '--snapshot', '--if-due'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', NODE_PATH: process.env.NODE_PATH ?? '' },
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr ?? '', /未设置 --db、QQBOT_SQLITE_PATH 或 QQBOT_DATA_DIR/);
  assert.doesNotMatch(run.stderr ?? '', /墨尔本周一/);
});

test('#1661 the scheduled target resolves local SQLite and records the completed Melbourne day', () => {
  assert.throws(() => assertSnapshotTarget({}), /未设置 --db、QQBOT_SQLITE_PATH 或 QQBOT_DATA_DIR/);
  assert.deepEqual(
    assertSnapshotTarget({ QQBOT_SQLITE_PATH: '/srv/qqbot/prod/db/qqbot.sqlite' }),
    { dbPath: path.resolve('/srv/qqbot/prod/db/qqbot.sqlite') },
  );
  assert.deepEqual(
    assertSnapshotTarget({ QQBOT_DATA_DIR: '/srv/qqbot/staging' }),
    { dbPath: path.resolve('/srv/qqbot/staging/db/qqbot.sqlite') },
  );
  assert.deepEqual(
    assertSnapshotTarget({ QQBOT_DATA_DIR: '/srv/qqbot/staging' }, '/tmp/explicit.sqlite'),
    { dbPath: path.resolve('/tmp/explicit.sqlite') },
  );
  // 14:20 UTC is 01:20 the next calendar day in Melbourne while daylight saving holds (UTC+11).
  assert.equal(scheduledSnapshotDay(Date.parse('2026-11-06T14:20:00.000Z')), '2026-11-06');
  assert.equal(scheduledWeekDue(Date.parse('2026-11-06T14:20:00.000Z')), false);
  assert.equal(scheduledSnapshotDay(Date.parse('2026-11-08T14:20:00.000Z')), '2026-11-08');
  assert.equal(scheduledWeekDue(Date.parse('2026-11-08T14:20:00.000Z')), true);
});

test('#1661 the in-repo schedule stays off the secretless self-hosted pool and reads local SQLite', () => {
  const text = fs.readFileSync('.github/workflows/analytics-snapshot.yml', 'utf8').replace(/\r\n/g, '\n');
  const code = text.split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n');
  assert.doesNotMatch(code, /pull_request:/);
  assert.match(code, /cron: '20 14 \* \* \*'/);
  assert.match(code, /workflow_dispatch:/);
  assert.match(code, /^permissions:\n {2}contents: read\n(?! )/m);
  assert.equal((code.match(/permissions:/g) ?? []).length, 1);
  assert.deepEqual([...code.matchAll(/runs-on:\s*(.+)/g)].map((m) => m[1].trim()), ['ubuntu-24.04']);
  assert.doesNotMatch(code, /CI_RUNS_ON|self-hosted/);
  assert.match(code, /ANALYTICS_SNAPSHOT_ENABLED == '1'/);
  assert.match(code, /QQBOT_SQLITE_PATH/);
  assert.match(code, /\/srv\/qqbot\/prod/);
  assert.match(code, /\/srv\/qqbot\/staging/);
  assert.match(code, /pnpm exec tsx scripts\/analytics-weekly\.ts day --snapshot/);
  assert.match(code, /pnpm exec tsx scripts\/analytics-weekly\.ts week --snapshot --if-due/);
  assert.match(code, /secrets\.UMAMI_PASSWORD/);
  assert.doesNotMatch(code, /UMAMI_PASSWORD:\s*['"][^$\s{]/);
  assert.doesNotMatch(code, /--local/);
  assert.match(code, /persist-credentials: false/);
});
