import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fakeD1 } from './fake-d1.js';
import worker from '../gateway/worker/index.js';
import { groupFor, routeMode } from '../gateway/worker/route-table.js';
import { handleAdminMetrics } from '../gateway/worker/admin-metrics-route.js';
import { nodeSql, type SqlDb, type SqlStatement, type SqlValue } from '../src/db/sql.js';
import { instantAt } from '../src/report-calendar.js';
import { boundsOf, inclusiveDays, METRICS_ZONE, offsetSlices, parseMetricQuery, type MetricRange } from '../src/admin-metrics/range.js';
import { qaSection } from '../src/admin-metrics/qa.js';
import { groupSection } from '../src/admin-metrics/group.js';
import { modelSection } from '../src/admin-metrics/model.js';
import { healthSection } from '../src/admin-metrics/health.js';
import { DEFAULT_MODEL_SETTING } from '../src/model-settings.js';

// #1087: admin metrics for questions, group turns, models and health. Rows here are invented.
const HOST = 'site.example';
const NOW = Date.parse('2026-10-23T01:02:03.000Z');
const LEAK = /saltedlabelsecret|webturnsecret01|person@example\.com|4242424242|4242424243|msgsecret4242|leaked-detail-4242|9090909090|r2-webturnsecret01/;

interface Count { current: number; previous: number; ratio: number | null }
interface Rate { current: number | null; previous: number | null; points: number | null }
interface Day { day: string; [key: string]: number | string }

function database() {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys=ON');
  for (const file of fs.readdirSync('gateway/migrations').filter(name => name.endsWith('.sql')).sort()) {
    raw.exec(fs.readFileSync(path.join('gateway/migrations', file), 'utf8'));
  }
  return raw;
}

function at(day: string, hhmm: string): string {
  return instantAt(day, hhmm, METRICS_ZONE);
}

function range(from: string, to: string): MetricRange {
  const parsed = parseMetricQuery(new URLSearchParams({ section: 'qa', from, to }), NOW);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.range;
}

function close(actual: number | null, expected: number | null, label: string) {
  if (expected === null || actual === null) assert.equal(actual, expected, label);
  else assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: ${actual} ~ ${expected}`);
}

function assertRate(rate: Rate, current: number | null, previous: number | null, points: number | null, label: string) {
  close(rate.current, current, `${label}.current`);
  close(rate.previous, previous, `${label}.previous`);
  close(rate.points, points, `${label}.points`);
}

function noSecrets(body: unknown) {
  assert.doesNotMatch(JSON.stringify(body), LEAK);
}

function web(raw: DatabaseSync, id: string, stamp: string, status: string, viewer: string, retrieved: number, ms: number, model: string | null, input: number, output: number) {
  raw.prepare(`INSERT INTO web_agent_turns(id, at, day, status, viewer, target, model, input_tokens, output_tokens, tool_calls, retrieved, ms, r2_key)
    VALUES (?, ?, ?, ?, ?, 'web', ?, ?, ?, 0, ?, ?, ?)`).run(id, stamp, stamp.slice(0, 10), status, viewer, model, input, output, retrieved, ms, `r2-${id}`);
}

function groupTurn(raw: DatabaseSync, id: string, stamp: string, status: string, failure: string | null, fallback: number, tools: number, ms: number) {
  raw.prepare(`INSERT INTO group_agent_turns(grp, turn_id, at, day, status, failure, stopped, document, provider, model, fallback, attempts, skipped, tools, tool_calls, input_tokens, output_tokens, ms, delivery, r2_key)
    VALUES ('saltedlabelsecret', ?, ?, ?, ?, ?, NULL, 0, NULL, NULL, ?, '[]', '[]', '{}', ?, 0, 0, ?, NULL, NULL)`).run(id, stamp, stamp.slice(0, 10), status, failure, fallback, tools, ms);
}

function usage(raw: DatabaseSync, day: string, input: number, output: number, cacheRead: number, cacheWrite: number) {
  raw.prepare(`INSERT INTO group_agent_usage(day, grp, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
    VALUES (?, 'saltedlabelsecret', 'deepseek-official', 'deepseek-flash', ?, ?, ?, ?)`).run(day, input, output, cacheRead, cacheWrite);
}

function hit(raw: DatabaseSync, messageId: string, stamp: string) {
  raw.prepare('INSERT INTO refusal_hits(group_id, message_id, user_id, at) VALUES (4242424242, ?, 4242424243, ?)').run(messageId, stamp);
}

/** Two Melbourne days of questions, group turns, usage, audits and alerts, plus rows outside both windows. */
function seed(raw: DatabaseSync) {
  web(raw, 'webturnsecret01', at('2026-10-20', '10:00'), 'ok', 'guest', 0, 10, 'deepseek-flash', 10, 1);
  web(raw, 'webturn0002', at('2026-10-20', '11:00'), 'ok', 'account', 2, 20, 'deepseek-flash', 10, 1);
  web(raw, 'webturn0003', at('2026-10-20', '12:00'), 'ok', 'guest', 1, 30, null, 0, 0);
  web(raw, 'webturn0004', at('2026-10-21', '10:00'), 'ok', 'account', 0, 40, 'deepseek-flash', 5, 5);
  web(raw, 'webturn0005', at('2026-10-21', '11:00'), 'failed', 'guest', 3, 1, 'deepseek-flash', 1, 0);
  web(raw, 'webturn0006', at('2026-10-18', '10:00'), 'ok', 'account', 1, 100, 'deepseek-flash', 4, 4);
  web(raw, 'webturn0007', at('2026-10-19', '10:00'), 'failed', 'guest', 0, 50, 'deepseek-flash', 1, 0);
  web(raw, 'webturn0008', at('2026-10-17', '10:00'), 'ok', 'account', 1, 999, 'deepseek-flash', 999, 999);
  web(raw, 'webturn0009', at('2026-10-22', '10:00'), 'ok', 'guest', 0, 999, 'deepseek-flash', 999, 999);

  groupTurn(raw, 'gturn0001', at('2026-10-20', '10:00'), 'ok', null, 1, 3, 40);
  groupTurn(raw, 'gturn0002', at('2026-10-20', '11:00'), 'failed', 'rate_limit', 0, 0, 5);
  groupTurn(raw, 'gturn0003', at('2026-10-20', '12:00'), 'failed', 'leaked-detail-4242', 0, 0, 5);
  groupTurn(raw, 'gturn0004', at('2026-10-21', '10:00'), 'dropped', 'queue_full', 0, 0, 5);
  groupTurn(raw, 'gturn0005', at('2026-10-21', '11:00'), 'refused', null, 0, 0, 5);
  groupTurn(raw, 'gturn0006', at('2026-10-18', '10:00'), 'ok', null, 0, 1, 80);
  groupTurn(raw, 'gturn0007', at('2026-10-19', '10:00'), 'failed', 'service', 0, 0, 5);
  groupTurn(raw, 'gturn0008', at('2026-10-22', '10:00'), 'ok', null, 0, 9, 1);

  hit(raw, 'msgsecret4242', at('2026-10-20', '10:00'));
  hit(raw, 'msg0002', at('2026-10-21', '10:00'));
  hit(raw, 'msg0003', at('2026-10-18', '10:00'));
  hit(raw, 'msg0004', at('2026-10-22', '10:00'));

  usage(raw, '2026-10-20', 100, 20, 300, 10);
  usage(raw, '2026-10-18', 50, 10, 50, 0);
  usage(raw, '2026-10-17', 999, 999, 999, 999);
  usage(raw, '2026-10-22', 999, 999, 999, 999);

  raw.prepare(`INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('model_settings', 'default', ?, '2026-10-21T01:00:00.000Z')`).run(
    JSON.stringify({ primary_alias: 'hydrogen', backup: ['ds41'], updated_at: '2026-10-21T01:00:00.000Z', updated_by: 'person@example.com' }),
  );
  const audit = raw.prepare("INSERT INTO review_audit(at, action, unit_id, detail, domain, actor) VALUES (?, ?, ?, ?, 'model_settings', ?)");
  const email = 'person@example.com';
  const setting = (primary: string, backup: string[]) => ({ primary, backup });
  const choice = (alias: string) => ({ group: '4242424242', alias });
  audit.run(at('2026-10-20', '09:00'), 'default_model', 'default', JSON.stringify({ before: setting('ds41', []), after: setting('hydrogen', ['ds41']) }), email);
  audit.run(at('2026-10-21', '09:00'), 'group_model', 'group:4242424242', JSON.stringify({ before: choice('ds41'), after: choice('hydrogen') }), email);
  audit.run(at('2026-10-18', '09:00'), 'default_model', 'default', JSON.stringify({ before: setting('ds41', []), after: setting('ds41', ['ds41']) }), email);
  audit.run(at('2026-10-22', '09:00'), 'default_model', 'default', JSON.stringify({ before: setting('hydrogen', ['ds41']), after: setting('hydrogen', []) }), email);

  raw.prepare(`INSERT INTO kv_state(namespace, key, value, updated_at)
    VALUES
      ('group_alert_state', '4242424242', json_object('ingest_failures', 4, 'ingest_alerted_at', 1700000000000, 'mention_alerted_at', NULL, 'updated_at', 1700000000000), '2026-10-22T00:00:00.000Z'),
      ('group_alert_state', '9090909090', json_object('ingest_failures', 1, 'ingest_alerted_at', NULL, 'mention_alerted_at', NULL, 'updated_at', 1700000000001), '2026-10-22T00:00:00.001Z')`).run();
}

test('metric query: dates, length and section shape', () => {
  const missing = parseMetricQuery(new URLSearchParams('from=2026-01-01&to=2026-01-02'), NOW);
  assert.deepEqual(missing, { ok: false, error: '缺少 section' });
  assert.deepEqual(parseMetricQuery(new URLSearchParams('section=QA&from=2026-01-01&to=2026-01-02'), NOW), { ok: false, error: '未知的 section' });
  assert.deepEqual(parseMetricQuery(new URLSearchParams('section=qa&from=2026-01-01'), NOW), { ok: false, error: '缺少 from 或 to' });
  for (const date of ['2026-02-31', '2025-02-29', '2026-13-01', '2026-1-01']) {
    const parsed = parseMetricQuery(new URLSearchParams({ section: 'qa', from: date, to: '2026-03-01' }), NOW);
    assert.deepEqual(parsed, { ok: false, error: '日期应为 YYYY-MM-DD' }, date);
  }
  assert.equal(parseMetricQuery(new URLSearchParams('section=qa&from=2024-02-29&to=2024-02-29'), NOW).ok, true);
  assert.deepEqual(parseMetricQuery(new URLSearchParams('section=qa&from=2026-02-02&to=2026-02-01'), NOW), { ok: false, error: 'from 晚于 to' });
  const year = parseMetricQuery(new URLSearchParams('section=qa&from=2024-01-01&to=2024-12-31'), NOW);
  assert.equal(year.ok, true);
  if (!year.ok) return;
  assert.equal(inclusiveDays(year.range.from, year.range.to), 366);
  assert.equal(inclusiveDays(year.range.previousFrom, year.range.previousTo), 366);
  assert.deepEqual(parseMetricQuery(new URLSearchParams('section=qa&from=2024-01-01&to=2025-01-01'), NOW), { ok: false, error: '区间最长 366 天' });
  // A well-formed token this part does not serve still parses. The route, not the calendar, rejects it.
  assert.equal(parseMetricQuery(new URLSearchParams('section=zz&from=2026-01-01&to=2026-01-01'), NOW).ok, true);

  assert.deepEqual(offsetSlices(boundsOf('2026-06-01', '2026-06-07').start, boundsOf('2026-06-01', '2026-06-07').end).map(slice => slice.modifier), ['+10 hours']);
  assert.deepEqual(offsetSlices(boundsOf('2026-10-01', '2026-10-08').start, boundsOf('2026-10-01', '2026-10-08').end).map(slice => slice.modifier), ['+10 hours', '+11 hours']);
  assert.deepEqual(offsetSlices(boundsOf('2026-10-20', '2026-10-20').start, boundsOf('2026-10-20', '2026-10-20').end).map(slice => slice.modifier), ['+11 hours']);
});

test('empty window: zero counts, null rates, and the code default model', async () => {
  const sql = nodeSql(database());
  const window = range('2026-01-01', '2026-01-01');
  assert.deepEqual({ from: window.previousFrom, to: window.previousTo }, { from: '2025-12-31', to: '2025-12-31' });
  const qa = await qaSection.load(sql, window);
  assert.deepEqual(qa.questions, { current: 0, previous: 0, ratio: null });
  const status = qa.status as Record<string, Count>;
  for (const key of ['ok', 'failed', 'timeout', 'aborted']) assert.deepEqual(status[key], { current: 0, previous: 0, ratio: null });
  for (const key of ['successRate', 'rateLimited', 'guestShare', 'accountShare', 'missedShare']) {
    assert.deepEqual(qa[key], { current: null, previous: null, points: null }, key);
  }
  assert.deepEqual(qa.p50Ms, { current: null, previous: null, ratio: null });
  assert.deepEqual(qa.p95Ms, { current: null, previous: null, ratio: null });
  assert.deepEqual(qa.days, [{ day: '2026-01-01', questions: 0, ok: 0, failed: 0, timeout: 0, aborted: 0, missed: 0 }]);

  const group = await groupSection.load(sql, window);
  assert.deepEqual(group.turns, { current: 0, previous: 0, ratio: null });
  assert.deepEqual(group.failures, {});
  assert.deepEqual(group.refusalHits, { current: 0, previous: 0, ratio: null });
  assert.deepEqual(group.fallbackShare, { current: null, previous: null, points: null });
  assert.equal((group.days as Day[]).length, 1);
  assert.equal((group.days as Day[])[0].refusalHits, 0);

  const model = await modelSection.load(sql, window);
  assert.deepEqual(model.groupModels, []);
  assert.deepEqual(model.webModels, []);
  assert.deepEqual(model.setting, { primary: DEFAULT_MODEL_SETTING.primary, backup: [...DEFAULT_MODEL_SETTING.backup], updatedAt: null, source: 'default' });
  assert.deepEqual(model.changes, { current: 0, previous: 0, ratio: null, items: [] });

  const health = await healthSection.load(sql, window);
  assert.deepEqual((health.web as { failed: Count }).failed, { current: 0, previous: 0, ratio: null });
  assert.deepEqual((health.group as { fallback: Count }).fallback, { current: 0, previous: 0, ratio: null });
  assert.deepEqual(health.alerts, { groups: 0, ingestFailures: 0, ingestAlerted: 0, mentionAlerted: 0 });
  noSecrets({ qa, group, model, health });
});

test('a turn just after Melbourne midnight is that day, and 23:30 in winter stays on its day', async () => {
  const raw = database();
  const sql = nodeSql(raw);
  const summer = at('2026-10-20', '00:30');
  assert.equal(summer.slice(0, 10), '2026-10-19', 'stored day is the UTC date');
  web(raw, 'webturn0001', summer, 'ok', 'guest', 1, 10, 'deepseek-flash', 1, 1);
  const onDay = await qaSection.load(sql, range('2026-10-20', '2026-10-20'));
  assert.equal((onDay.questions as Count).current, 1);
  assert.equal((onDay.days as Day[])[0].day, '2026-10-20');
  assert.equal((onDay.days as Day[])[0].questions, 1);
  const dayBefore = await qaSection.load(sql, range('2026-10-19', '2026-10-19'));
  assert.equal((dayBefore.questions as Count).current, 0);
  assert.equal((dayBefore.days as Day[])[0].questions, 0);

  const winter = at('2026-06-15', '23:30');
  assert.equal(winter.slice(0, 10), '2026-06-15');
  web(raw, 'webturn0002', winter, 'ok', 'account', 1, 10, 'deepseek-flash', 1, 1);
  const same = await qaSection.load(sql, range('2026-06-15', '2026-06-15'));
  assert.equal((same.questions as Count).current, 1);
  assert.equal((same.days as Day[])[0].questions, 1);
  const next = await qaSection.load(sql, range('2026-06-16', '2026-06-16'));
  assert.equal((next.questions as Count).current, 0);
  assert.equal((next.days as Day[])[0].questions, 0);
});

test('group usage counts its UTC day, while a turn at 00:30 counts on the Melbourne day', async () => {
  const raw = database();
  const sql = nodeSql(raw);
  web(raw, 'webturn0001', at('2026-10-20', '00:30'), 'ok', 'guest', 1, 10, 'deepseek-flash', 3, 1);
  usage(raw, '2026-10-19', 7, 1, 0, 0);
  usage(raw, '2026-10-20', 9, 1, 0, 0);
  const window = range('2026-10-20', '2026-10-20');
  const qa = await qaSection.load(sql, window);
  assert.equal((qa.questions as Count).current, 1);
  const model = await modelSection.load(sql, window);
  const groups = model.groupModels as { input: Count }[];
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].input, { current: 9, previous: 7, ratio: (9 - 7) / 7 });
  const webs = model.webModels as { model: string | null; input: Count }[];
  assert.equal(webs[0].model, 'deepseek-flash');
  assert.equal(webs[0].input.current, 3);
  assert.equal(webs[0].input.previous, 0);
});

test('questions, group turns, models and health over two days, with the previous two', async () => {
  const raw = database();
  const sql = nodeSql(raw);
  seed(raw);
  const window = range('2026-10-20', '2026-10-21');
  assert.deepEqual({ from: window.previousFrom, to: window.previousTo }, { from: '2026-10-18', to: '2026-10-19' });

  const qa = await qaSection.load(sql, window);
  assert.deepEqual(qa.questions, { current: 5, previous: 2, ratio: 1.5 });
  const qStatus = qa.status as Record<string, Count>;
  assert.deepEqual(qStatus.ok, { current: 4, previous: 1, ratio: 3 });
  assert.deepEqual(qStatus.failed, { current: 1, previous: 1, ratio: 0 });
  assert.deepEqual(qStatus.timeout, { current: 0, previous: 0, ratio: null });
  assert.deepEqual(qStatus.aborted, { current: 0, previous: 0, ratio: null });
  assertRate(qa.successRate as Rate, 4 / 5, 1 / 2, 4 / 5 - 1 / 2, 'success');
  assert.deepEqual(qa.rateLimited, { current: null, previous: null, points: null });
  assertRate(qa.guestShare as Rate, 3 / 5, 1 / 2, 3 / 5 - 1 / 2, 'guest');
  assertRate(qa.accountShare as Rate, 2 / 5, 1 / 2, 2 / 5 - 1 / 2, 'account');
  assertRate(qa.missedShare as Rate, 2 / 5, 1 / 2, 2 / 5 - 1 / 2, 'missed');
  const p50 = qa.p50Ms as Count;
  const p95 = qa.p95Ms as Count;
  assert.equal(p50.current, 20);
  assert.equal(p50.previous, 100);
  close(p50.ratio, (20 - 100) / 100, 'p50');
  assert.equal(p95.current, 40);
  assert.equal(p95.previous, 100);
  close(p95.ratio, (40 - 100) / 100, 'p95');
  assert.deepEqual(qa.days, [
    { day: '2026-10-20', questions: 3, ok: 3, failed: 0, timeout: 0, aborted: 0, missed: 1 },
    { day: '2026-10-21', questions: 2, ok: 1, failed: 1, timeout: 0, aborted: 0, missed: 1 },
  ]);

  const group = await groupSection.load(sql, window);
  assert.deepEqual(group.turns, { current: 5, previous: 2, ratio: 1.5 });
  assert.deepEqual(group.answered, { current: 1, previous: 1, ratio: 0 });
  const gStatus = group.status as Record<string, Count>;
  assert.deepEqual(gStatus.ok, { current: 1, previous: 1, ratio: 0 });
  assert.deepEqual(gStatus.refused, { current: 1, previous: 0, ratio: null });
  assert.deepEqual(gStatus.failed, { current: 2, previous: 1, ratio: 1 });
  assert.deepEqual(gStatus.dropped, { current: 1, previous: 0, ratio: null });
  assert.deepEqual(gStatus.timeout, { current: 0, previous: 0, ratio: null });
  assert.deepEqual(group.failures, {
    other: { current: 1, previous: 0, ratio: null },
    queue: { current: 1, previous: 0, ratio: null },
    rate_limit: { current: 1, previous: 0, ratio: null },
    service: { current: 0, previous: 1, ratio: -1 },
  });
  assert.equal(Object.hasOwn(group.failures as object, 'leaked-detail-4242'), false);
  assert.deepEqual(group.fallback, { current: 1, previous: 0, ratio: null });
  assertRate(group.fallbackShare as Rate, 1 / 5, 0, 1 / 5, 'fallback');
  assert.deepEqual(group.toolCalls, { current: 3, previous: 1, ratio: 2 });
  assert.deepEqual(group.p50Ms, { current: 40, previous: 80, ratio: (40 - 80) / 80 });
  assert.deepEqual(group.p95Ms, { current: 40, previous: 80, ratio: (40 - 80) / 80 });
  assert.deepEqual(group.refusalHits, { current: 2, previous: 1, ratio: 1 });
  assert.deepEqual(group.days, [
    { day: '2026-10-20', turns: 3, ok: 1, refused: 0, failed: 2, timeout: 0, aborted: 0, dropped: 0, fallback: 1, toolCalls: 3, refusalHits: 1 },
    { day: '2026-10-21', turns: 2, ok: 0, refused: 1, failed: 0, timeout: 0, aborted: 0, dropped: 1, fallback: 0, toolCalls: 0, refusalHits: 1 },
  ]);

  const model = await modelSection.load(sql, window);
  const groups = model.groupModels as { provider: string; model: string; input: Count; output: Count; cacheRead: Count; cacheWrite: Count; cacheHit: Rate }[];
  assert.equal(groups.length, 1);
  assert.equal(groups[0].provider, 'deepseek-official');
  assert.equal(groups[0].model, 'deepseek-flash');
  assert.deepEqual(groups[0].input, { current: 100, previous: 50, ratio: 1 });
  assert.deepEqual(groups[0].output, { current: 20, previous: 10, ratio: 1 });
  assert.deepEqual(groups[0].cacheRead, { current: 300, previous: 50, ratio: 5 });
  assert.deepEqual(groups[0].cacheWrite, { current: 10, previous: 0, ratio: null });
  assert.deepEqual(groups[0].cacheHit, { current: 0.75, previous: 0.5, points: 0.25 });
  const webs = model.webModels as { model: string | null; input: Count; output: Count; turns: Count }[];
  assert.deepEqual(webs.map(row => row.model), ['deepseek-flash', null]);
  assert.equal(webs[0].input.current, 26);
  assert.equal(webs[0].input.previous, 5);
  close(webs[0].input.ratio, (26 - 5) / 5, 'web input');
  assert.deepEqual(webs[0].output, { current: 7, previous: 4, ratio: 0.75 });
  assert.deepEqual(webs[0].turns, { current: 4, previous: 2, ratio: 1 });
  assert.deepEqual(webs[1].turns, { current: 1, previous: 0, ratio: null });
  assert.deepEqual(model.setting, { primary: 'hydrogen', backup: ['ds41'], updatedAt: '2026-10-21T01:00:00.000Z', source: 'row' });
  const changes = model.changes as Count & { items: { at: string; scope: string; before: object; after: object }[] };
  assert.equal(changes.current, 2);
  assert.equal(changes.previous, 1);
  assert.equal(changes.ratio, 1);
  assert.deepEqual(changes.items, [
    { at: at('2026-10-20', '09:00'), scope: 'default', before: { primary: 'ds41', backup: [] }, after: { primary: 'hydrogen', backup: ['ds41'] } },
    { at: at('2026-10-21', '09:00'), scope: 'group', before: { alias: 'ds41' }, after: { alias: 'hydrogen' } },
  ]);

  const health = await healthSection.load(sql, window);
  const webHealth = health.web as { failed: Count; timeout: Count; days: Day[] };
  const groupHealth = health.group as { failed: Count; timeout: Count; fallback: Count; days: Day[] };
  assert.deepEqual(webHealth.failed, { current: 1, previous: 1, ratio: 0 });
  assert.deepEqual(webHealth.timeout, { current: 0, previous: 0, ratio: null });
  assert.deepEqual(groupHealth.failed, { current: 2, previous: 1, ratio: 1 });
  assert.deepEqual(groupHealth.timeout, { current: 0, previous: 0, ratio: null });
  assert.deepEqual(groupHealth.fallback, { current: 1, previous: 0, ratio: null });
  assert.deepEqual(webHealth.days, [
    { day: '2026-10-20', failed: 0, timeout: 0 },
    { day: '2026-10-21', failed: 1, timeout: 0 },
  ]);
  assert.deepEqual(groupHealth.days, [
    { day: '2026-10-20', failed: 2, timeout: 0, fallback: 1 },
    { day: '2026-10-21', failed: 0, timeout: 0, fallback: 0 },
  ]);
  assert.deepEqual(health.alerts, { groups: 2, ingestFailures: 5, ingestAlerted: 1, mentionAlerted: 0 });
  const payload = JSON.stringify({ qa, group, model, health });
  assert.doesNotMatch(payload, LEAK);
  assert.match(payload, /deepseek-flash/);
  assert.match(payload, /deepseek-official/);
  assert.match(payload, /hydrogen/);
  assert.match(payload, /ds41/);
});

test('admin-metrics is migrated and always routes to the Worker', () => {
  assert.equal(groupFor('/api/admin/metrics')?.id, 'admin-metrics');
  assert.equal(routeMode({}, 'admin-metrics'), 'worker');
  assert.equal(routeMode({ ROUTE_ADMIN_METRICS: 'origin' }, 'admin-metrics'), 'worker');
});

test('GET /api/admin/metrics is admin-only and returns the envelope', async () => {
  const raw = database();
  seed(raw);
  const adminToken = 'a'.repeat(64);
  raw.prepare('INSERT INTO admin_sessions(token_hash, expires_at) VALUES (?, ?)').run(createHash('sha256').update(adminToken).digest('hex'), '2099-01-01T00:00:00.000Z');
  const env: Record<string, unknown> = { DB: fakeD1(raw), ALLOWED_HOSTS: HOST, GATEWAY_KEY: 'k', UPSTREAM_ORIGIN: 'https://origin.example', EDGE_ROUTES: 'admin-session,admin-metrics' };
  const url = (section: string, from = '2026-10-20', to = '2026-10-21') => `https://${HOST}/api/admin/metrics?section=${section}&from=${from}&to=${to}`;
  const upstream: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => { upstream.push(String(input)); return new Response('origin', { status: 599 }); }) as typeof fetch;
  const call = (method: string, target: string, cookie?: string, extra?: Record<string, string>, e: Record<string, unknown> = env) => worker.fetch(new Request(target, {
    method, headers: { ...(cookie ? { cookie } : {}), ...extra },
  }), e, { waitUntil() {} });
  try {
    const direct = await handleAdminMetrics(new Request(url('qa'), { headers: { cookie: `qb_dash=${adminToken}` } }), env, () => NOW);
    assert.equal(direct.status, 200);
    assert.equal(direct.headers.get('cache-control'), 'no-store');
    const body = await direct.json() as { section: string; zone: string; from: string; to: string; previous: { from: string; to: string }; asOf: string; questions: Count };
    assert.equal(body.section, 'qa');
    assert.equal(body.zone, METRICS_ZONE);
    assert.equal(body.from, '2026-10-20');
    assert.equal(body.to, '2026-10-21');
    assert.deepEqual(body.previous, { from: '2026-10-18', to: '2026-10-19' });
    assert.equal(body.asOf, '2026-10-23T01:02:03.000Z');
    assert.deepEqual(body.questions, { current: 5, previous: 2, ratio: 1.5 });
    noSecrets(body);

    const via = await call('GET', url('qa'), `qb_dash=${adminToken}`);
    assert.equal(via.status, 200);
    assert.equal(via.headers.get('cache-control'), 'no-store');
    assert.equal(((await via.json()) as { questions: Count }).questions.current, 5);
    assert.deepEqual(upstream, []);

    const anon = await call('GET', url('qa'));
    assert.equal(anon.status, 401);
    assert.deepEqual(await anon.json(), { error: '未登录' });
    assert.equal((await call('GET', url('qa'), `qb_dash=${'d'.repeat(64)}`)).status, 401);
    const csrf = await call('POST', url('qa'), undefined, { origin: 'https://evil.example' });
    assert.equal(csrf.status, 403);
    assert.deepEqual(await csrf.json(), { error: '请求来源不合法' });
    assert.equal((await call('POST', url('qa'), `qb_dash=${adminToken}`, { origin: `https://${HOST}` })).status, 405);

    const badDate = await call('GET', url('qa', '2026-02-31', '2026-03-01'), `qb_dash=${adminToken}`);
    assert.equal(badDate.status, 400);
    assert.deepEqual(await badDate.json(), { error: '日期应为 YYYY-MM-DD' });
    const tooLong = await call('GET', url('qa', '2024-01-01', '2025-01-01'), `qb_dash=${adminToken}`);
    assert.equal(tooLong.status, 400);
    assert.deepEqual(await tooLong.json(), { error: '区间最长 366 天' });
    const unknown = await call('GET', url('unknown'), `qb_dash=${adminToken}`);
    assert.equal(unknown.status, 400);
    assert.deepEqual(await unknown.json(), { error: '未知的 section' });

    for (const section of ['group', 'model', 'health']) {
      const res = await handleAdminMetrics(new Request(url(section), { headers: { cookie: `qb_dash=${adminToken}` } }), env, () => NOW);
      assert.equal(res.status, 200, section);
      noSecrets(await res.json());
    }

    const bare = new DatabaseSync(':memory:');
    bare.exec('CREATE TABLE admin_sessions (token_hash TEXT PRIMARY KEY, expires_at TEXT NOT NULL)');
    bare.prepare('INSERT INTO admin_sessions(token_hash, expires_at) VALUES (?, ?)').run(createHash('sha256').update(adminToken).digest('hex'), '2099-01-01T00:00:00.000Z');
    const broken = await handleAdminMetrics(new Request(url('qa'), { headers: { cookie: `qb_dash=${adminToken}` } }), { ...env, DB: fakeD1(bare) }, () => NOW);
    assert.equal(broken.status, 503);
    assert.deepEqual(await broken.json(), { error: '统计暂不可用', code: 'ADMIN_METRICS_FAILED' });
    assert.equal((await call('GET', url('qa'), `qb_dash=${adminToken}`, {}, { ...env, DB: undefined })).status, 401);

  } finally { globalThis.fetch = realFetch; }
});

test('#1463: an answer generated but not confirmed sent counts under failures.delivery, not other', async () => {
  const raw = database();
  groupTurn(raw, 'dturn0001', at('2026-10-20', '10:00'), 'ok', 'delivery_not_connected', 0, 0, 5);
  groupTurn(raw, 'dturn0002', at('2026-10-20', '11:00'), 'ok', 'delivery_timeout', 0, 0, 5);
  groupTurn(raw, 'dturn0003', at('2026-10-20', '12:00'), 'failed', 'leaked-detail-4242', 0, 0, 5);
  const group = await groupSection.load(nodeSql(raw), range('2026-10-20', '2026-10-20'));
  assert.deepEqual(group.failures, {
    delivery: { current: 2, previous: 0, ratio: null },
    other: { current: 1, previous: 0, ratio: null },
  });
  assert.equal((group.status as Record<string, Count>).ok.current, 2, 'the model answered; status stays ok');
});

// #1087: every statement the four sections run, checked with EXPLAIN QUERY PLAN.
const BIG = /SCAN (web_agent_turns|group_agent_turns|group_agent_usage|refusal_hits|review_audit|model_settings)\b/;

type Plan = { sql: string; steps: string[] };
type Recorded = SqlStatement & { inner: SqlStatement; text: string; values: SqlValue[] };

function recorder(sql: SqlDb, db: DatabaseSync, plans: Map<string, Plan>): SqlDb {
  const record = (statement: Recorded) => {
    if (plans.has(statement.text)) return;
    const steps = (db.prepare(`EXPLAIN QUERY PLAN ${statement.text}`).all(...statement.values) as { detail: string }[]).map(row => row.detail);
    plans.set(statement.text, { sql: statement.text, steps });
  };
  const wrap = (inner: SqlStatement, text: string, values: SqlValue[] = []): Recorded => {
    const statement = {
      inner, text, values,
      bind: (...bound: SqlValue[]) => wrap(inner.bind(...bound), text, bound),
      first: () => { record(statement); return inner.first(); },
      all: () => { record(statement); return inner.all(); },
      run: () => { record(statement); return inner.run(); },
    } as Recorded;
    return statement;
  };
  return { prepare: text => wrap(sql.prepare(text), text), batch: statements => sql.batch(statements) };
}

function mentions(sql: string, table: string): boolean {
  return new RegExp(`\\b${table}\\b`).test(sql);
}

test('metric queries use (day, status), refusal_hits(at) and the usage primary key (#1087)', async () => {
  const raw = database();
  const plans = new Map<string, Plan>();
  const sql = recorder(nodeSql(raw), raw, plans);
  for (const [from, to] of [['2026-06-01', '2026-06-07'], ['2026-10-01', '2026-10-08']] as const) {
    const parsed = parseMetricQuery(new URLSearchParams({ section: 'qa', from, to }), Date.parse('2026-10-23T00:00:00Z'));
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    await qaSection.load(sql, parsed.range);
    await groupSection.load(sql, parsed.range);
    await modelSection.load(sql, parsed.range);
    await healthSection.load(sql, parsed.range);
  }
  assert.ok(plans.size > 0);
  const joined = [...plans.values()].map(plan => plan.steps.join('\n')).join('\n');
  assert.match(joined, /USING (?:COVERING )?INDEX web_agent_turns_day/);
  assert.match(joined, /USING (?:COVERING )?INDEX group_agent_turns_day/);
  assert.match(joined, /sqlite_autoindex_group_agent_usage_1/);
  assert.match(joined, /USING (?:COVERING )?INDEX refusal_hits_at/);
  assert.match(joined, /USING (?:COVERING )?INDEX review_audit_domain_at/);
  assert.match(joined, /sqlite_autoindex_kv_state_1/);
  for (const plan of plans.values()) {
    const detail = plan.steps.join('\n');
    assert.doesNotMatch(plan.sql, /datetime\(at, '\+/, plan.sql);
    if (mentions(plan.sql, 'web_agent_turns')) assert.match(detail, /USING (?:COVERING )?INDEX web_agent_turns_day/, `${plan.sql}\n${detail}`);
    if (mentions(plan.sql, 'group_agent_turns')) assert.match(detail, /USING (?:COVERING )?INDEX group_agent_turns_day/, `${plan.sql}\n${detail}`);
    if (mentions(plan.sql, 'group_agent_usage')) assert.match(detail, /sqlite_autoindex_group_agent_usage_1/, `${plan.sql}\n${detail}`);
    if (mentions(plan.sql, 'refusal_hits')) assert.match(detail, /refusal_hits_at/, `${plan.sql}\n${detail}`);
    if (mentions(plan.sql, 'review_audit')) assert.match(detail, /review_audit_domain_at/, `${plan.sql}\n${detail}`);
    if (mentions(plan.sql, 'kv_state')) assert.match(detail, /sqlite_autoindex_kv_state_1/, `${plan.sql}\n${detail}`);
    for (const step of plan.steps) {
      const bare = step.match(BIG);
      if (bare && !/USING (?:COVERING )?INDEX|USING INTEGER PRIMARY KEY/.test(step)) {
        assert.fail(`${bare[1]} scanned without an index\n${plan.sql}\n${detail}`);
      }
    }
  }
});
