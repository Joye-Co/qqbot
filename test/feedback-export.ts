import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkTmp } from './tmp-dir.ts';
import os from 'node:os';
import path from 'node:path';
import type { GroupTurnLog } from '../src/group-agent/turn-log.ts';
import { applyMigrations, openNodeSqlite } from '../src/server/sqlite.ts';
import { BAD_RATING, MANIFEST_NAME, SUMMARY_NAME, execute, exportFeedback, feedbackSql } from '../eval/feedback-export.ts';
import { REPO_ROOT, TRACES_NAME, parseTraces, readOnlySelect } from '../eval/trace-replay.ts';

// Synthetic data only: no real group, member, nickname or chat text.
const tmp = () => mkTmp('feedback-export-');
const trace = (id: string): GroupTurnLog => ({
  v: 1, id, at: '2026-10-20T01:00:00.000Z', ms: 1000, group: 'g-test', document: false, status: 'ok',
  provider: 'deepseek-official', model: 'deepseek-flash', fallback: false, skipped: [], tools: [],
  question: '示例问题', prompt: '【群友 在群里发给你的消息】\n示例问题', system: { sha256: '0'.repeat(64), chars: 10 },
  attempts: [{ provider: 'deepseek-official', id: 'deepseek-flash', called: true, stopReason: 'stop', messages: [{ role: 'assistant', content: [{ type: 'text', text: '示例回答' }], stopReason: 'stop' }] }],
} as unknown as GroupTurnLog);

const quiet = { stderr: () => {}, stdout: () => {} };

function seedMigratedDb(dbPath: string) {
  const db = openNodeSqlite(dbPath);
  applyMigrations(db, path.join(REPO_ROOT, 'gateway', 'migrations'));
  const insertTrace = db.prepare('INSERT INTO group_agent_traces (grp, turn_id, at, day, bytes, truncated, trace) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const t11 = JSON.stringify(trace('11'));
  const t12 = JSON.stringify(trace('12'));
  insertTrace.run('g-test', '11', '2026-10-20T01:00:00.000Z', '2026-10-20', Buffer.byteLength(t11), 0, t11);
  insertTrace.run('g-test', '12', '2026-10-20T02:00:00.000Z', '2026-10-20', Buffer.byteLength(t12), 1, t12);

  const insertFb = db.prepare(
    'INSERT INTO answer_feedback (source, turn_id, voter, viewer, vote, reason, trace_id, changes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)',
  );
  // In-range negative feedback: 2 group votes on turn 11, 1 web vote, 1 truncated turn 12, 1 expired group turn 99
  insertFb.run('group', 'g-test:11', 'v-aaaaaaaaaaaaaaaa', 'guest', 'down', null, 'g-test:11', '2026-10-21T00:00:01.000Z', '2026-10-21T00:00:01.000Z');
  insertFb.run('web', 'web-turn-0002', 'v-bbbbbbbbbbbbbbbb', 'account', 'down', 'inaccurate', 'web-turn-0002', '2026-10-21T00:00:02.000Z', '2026-10-21T00:00:02.000Z');
  insertFb.run('group', 'g-test:11', 'v-cccccccccccccccc', 'guest', 'down', null, 'g-test:11', '2026-10-21T00:00:03.000Z', '2026-10-21T00:00:03.000Z');
  insertFb.run('group', 'g-test:12', 'v-dddddddddddddddd', 'guest', 'down', null, 'g-test:12', '2026-10-21T00:00:04.000Z', '2026-10-21T00:00:04.000Z');
  insertFb.run('group', 'g-test:99', 'v-eeeeeeeeeeeeeeee', 'guest', 'down', null, 'g-test:99', '2026-10-21T00:00:05.000Z', '2026-10-21T00:00:05.000Z');
  // Excluded: positive vote & out-of-range dates
  insertFb.run('group', 'g-test:11', 'v-ffffffffffffffff', 'guest', 'up', null, 'g-test:11', '2026-10-21T00:00:06.000Z', '2026-10-21T00:00:06.000Z');
  insertFb.run('group', 'g-test:11', 'v-1111111111111111', 'guest', 'down', null, 'g-test:11', '2026-09-30T23:59:59.999Z', '2026-09-30T23:59:59.999Z');
  insertFb.run('group', 'g-test:11', 'v-2222222222222222', 'guest', 'down', null, 'g-test:11', '2026-10-25T00:00:00.000Z', '2026-10-25T00:00:00.000Z');
  return db;
}

test('feedbackSql selects only 没用 feedback in the range, read-only, with a cursor free of group and turn ids', () => {
  const sql = feedbackSql({ from: '2026-10-01', to: '2026-10-24', page: 2, after: { at: '2026-10-02T00:00:00.000Z', fid: 7 } });
  assert.ok(readOnlySelect(sql));
  assert.match(sql, new RegExp(`f\\.vote = '${BAD_RATING}' AND f\\.created_at >= '2026-10-01' AND f\\.created_at < '2026-10-25' AND \\(f\\.created_at, f\\.rowid\\) > \\('2026-10-02T00:00:00\\.000Z', 7\\)`));
  assert.match(sql, /ORDER BY f\.created_at, f\.rowid LIMIT 2$/);
  assert.throws(() => feedbackSql({ from: "2026-10-01' OR 1=1 --", to: '2026-10-24', page: 1 }));
  assert.throws(() => feedbackSql({ from: '2026-10-25', to: '2026-10-24', page: 1 }));
  assert.throws(() => feedbackSql({ from: '2026-02-30', to: '2026-03-01', page: 1 }));
  assert.throws(() => feedbackSql({ from: '2026-10-01', to: '2026-10-24', page: 1, after: { at: "x'", fid: 1 } }));
  assert.throws(() => feedbackSql({ from: '2026-10-01', to: '2026-10-24', page: 1, after: { at: '2026-10-02T00:00:00.000Z', fid: -1 } }));
});

test('exportFeedback runs against real migrated SQLite schema (0038 + 0058) with index plan, paging, dedup, and redaction', async () => {
  const dir = tmp();
  const dbPath = path.join(dir, 'qqbot.sqlite');
  const db = seedMigratedDb(dbPath);
  try {
    // Verify query plan uses answer_feedback_day index and PK lookup on group_agent_traces (no full SCAN).
    for (const sql of [
      feedbackSql({ from: '2026-10-01', to: '2026-10-24', page: 2 }),
      feedbackSql({ from: '2026-10-01', to: '2026-10-24', page: 2, after: { at: '2026-10-21T00:00:02.000Z', fid: 2 } }),
    ]) {
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(r => r.detail).join('\n');
      assert.match(plan, /USING INDEX answer_feedback_day/, plan);
      assert.doesNotMatch(plan, /\bSCAN\b/, plan);
    }
  } finally {
    db.close();
  }

  const out = path.join(tmp(), 'bad');
  const lines: string[] = [];
  const summary = await exportFeedback(
    { env: 'staging', db: dbPath, from: '2026-10-01', to: '2026-10-24', page: 2, out, print: false },
    { stderr: t => lines.push(t), stdout: t => lines.push(t), now: () => new Date('2026-10-27T00:00:00.000Z') },
  );
  assert.deepEqual(summary, {
    env: 'staging',
    from: '2026-10-01',
    to: '2026-10-24',
    feedback: 5,
    withTrace: 3,
    withoutTrace: 2,
    truncated: 1,
    traces: 2,
    byChannel: { group: 4, web: 1 },
    exportedAt: '2026-10-27T00:00:00.000Z',
  });
  assert.deepEqual(parseTraces(fs.readFileSync(path.join(out, TRACES_NAME), 'utf8')).map(t => t.id), ['11', '12']);
  const manifest = fs.readFileSync(path.join(out, MANIFEST_NAME), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(manifest.map(m => [m.case, m.channel, m.traceId, m.hasTrace, m.truncated]), [
    ['bad-1', 'group', '11', true, false],
    ['bad-2', 'web', 'web-turn-0002', false, false],
    ['bad-3', 'group', '11', true, false],
    ['bad-4', 'group', '12', true, true],
    ['bad-5', 'group', '99', false, false],
  ]);
  assert.equal(manifest[0].feedbackAt, '2026-10-21T00:00:01.000Z');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, SUMMARY_NAME), 'utf8')), summary);
  assert.equal(fs.statSync(out).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(out, TRACES_NAME)).mode & 0o777, 0o600);
  // Salted group label never leaks into manifest, summary, or stderr output.
  for (const file of [MANIFEST_NAME, SUMMARY_NAME]) assert.doesNotMatch(fs.readFileSync(path.join(out, file), 'utf8'), /g-test/);
  assert.doesNotMatch(lines.join('\n'), /g-test/);
  assert.doesNotMatch(out.replace(os.tmpdir(), ''), /g-test|\d{5,}/);
});

test('--limit stops paging, a repo or existing directory is refused, --print runs nothing', async () => {
  const dir = tmp();
  const dbPath = path.join(dir, 'qqbot.sqlite');
  seedMigratedDb(dbPath).close();

  const out = path.join(tmp(), 'bad');
  const summary = await exportFeedback({ env: 'production', db: dbPath, from: '2026-10-01', to: '2026-10-24', page: 2, limit: 3, out, print: false }, quiet);
  assert.equal(summary!.feedback, 3);
  const never = { select: async () => { throw new Error('never'); }, ...quiet };
  await assert.rejects(() => exportFeedback({ env: 'staging', from: '2026-10-01', to: '2026-10-24', page: 2, out, print: false }, never), /已存在/);
  await assert.rejects(() => exportFeedback({ env: 'staging', from: '2026-10-01', to: '2026-10-24', page: 2, out: path.join(REPO_ROOT, 'bad-out'), print: false }, never), /仓库里/);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'bad-out')), false);
  const printed: string[] = [];
  assert.equal(await exportFeedback({ env: 'staging', from: '2026-10-01', to: '2026-10-24', page: 20, out: '', print: true }, { select: never.select, env: {}, stderr: () => {}, stdout: t => printed.push(t) }), undefined);
  assert.match(printed[0]!, /^sqlite3 -readonly \/srv\/qqbot\/staging\/db\/qqbot\.sqlite 'SELECT .*answer_feedback/);
});

test('the command line refuses a repository path and bad arguments, and succeeds with --db', async () => {
  const dir = tmp();
  const dbPath = path.join(dir, 'qqbot.sqlite');
  seedMigratedDb(dbPath).close();

  const errors: string[] = [];
  const io = () => ({ stdout: () => {}, stderr: (t: string) => errors.push(t) });
  assert.equal(await execute(['export', '--env', 'staging', '--db', dbPath, '--from', '2026-10-01', '--to', '2026-10-02', '--out', path.join(REPO_ROOT, 'inside')], io()), 1);
  assert.match(errors.at(-1)!, /仓库里/);
  assert.equal(await execute(['export', '--env', 'dev', '--from', '2026-10-01', '--to', '2026-10-02', '--out', path.join(tmp(), 'x')], io()), 1);
  assert.equal(await execute(['export', '--env', 'staging', '--from', '2026-10-01', '--to', '2026-10-02'], io()), 1);
  assert.match(errors.at(-1)!, /--out/);
  const out = path.join(tmp(), 'ok');
  assert.equal(await execute(['export', '--env', 'staging', '--db', dbPath, '--from', '2026-10-01', '--to', '2026-10-24', '--out', out], io()), 0);
  assert.match(errors.at(-1)!, /^done feedback=5 withTrace=3 withoutTrace=2 traces=2 out=/);
});
