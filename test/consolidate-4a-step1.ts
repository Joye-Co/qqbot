// #1775 Decision 4A Step 1: qa_codes -> dashboard_messages.qa_code and model_settings_audit -> review_audit(domain='model_settings').
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { d1Sql, nodeSql } from '../src/db/sql.js';
import { fakeD1 } from './fake-d1.js';
import { openMigratedDb } from './helpers/migrated-d1.js';
import { MODEL_AUDIT_KEEP, readModelAudit, writeGroupChoice, writeModelSetting } from '../src/model-settings.js';
import { modelSection } from '../src/admin-metrics/model.js';
import { parseMetricQuery } from '../src/admin-metrics/range.js';
import { openQaPaths } from '../src/web-agent/edge-search.js';
import { qaCodes } from '../src/dashboard/cloud-projection.js';
import { handlePublicProjection } from '../gateway/worker/public-projection-route.js';
import { handleAdminContent } from '../gateway/worker/admin-content-route.js';
import { clearProjectionCache } from '../gateway/worker/projection-cache.js';

const MIGRATION_DIR = 'gateway/migrations';
const MIGRATIONS = fs.readdirSync(MIGRATION_DIR).filter(f => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
const M0100 = '0100_consolidate_qa_codes_and_model_audit.sql';

function openBefore0100(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of MIGRATIONS) {
    if (file === M0100) break;
    db.exec(fs.readFileSync(path.join(MIGRATION_DIR, file), 'utf8'));
  }
  return db;
}

const id = (n: number) => n.toString(16).padStart(24, '0');
const NOW = Date.parse('2026-10-20T02:00:00.000Z');

test('0100 backfill: qa_codes -> dashboard_messages.qa_code and model_settings_audit -> review_audit are lossless and idempotent', () => {
  const db = openBefore0100();
  const q1 = id(1), q2 = id(2), orphanQ = id(99);
  db.prepare("INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id) VALUES (?, '2026-10-19T01:00:00.000Z', 'user', '群友1', '问题一', 10001)").run(q1);
  db.prepare("INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id) VALUES (?, '2026-10-19T02:00:00.000Z', 'user', '群友2', '问题二', 10001)").run(q2);
  db.prepare('INSERT INTO qa_codes(message_id, code) VALUES (?, ?)').run(q1, '1111aaaa');
  db.prepare('INSERT INTO qa_codes(message_id, code) VALUES (?, ?)').run(q2, '2222bbbb');
  // Orphan qa_codes row without a dashboard_messages row must not break migration.
  db.prepare('INSERT INTO qa_codes(message_id, code) VALUES (?, ?)').run(orphanQ, '9999cccc');

  // Existing review_audit row must default to domain='review' and remain untouched.
  db.prepare("INSERT INTO review_audit(at, action, unit_id, detail, line_hash) VALUES ('2026-10-18T00:00:00.000Z', 'approve', 'message:abc', 'ok', 'rev-hash-1')").run();

  // Existing model_settings_audit rows (both default and per-group).
  const defaultBefore = JSON.stringify({ primary: 'ds41', backup: [] });
  const defaultAfter = JSON.stringify({ primary: 'hydrogen', backup: ['ds41'] });
  const groupBefore = JSON.stringify({ group: '10001', alias: null });
  const groupAfter = JSON.stringify({ group: '10001', alias: 'hydrogen' });
  db.prepare('INSERT INTO model_settings_audit(at, actor, before, after) VALUES (?, ?, ?, ?)').run('2026-10-19T03:00:00.000Z', 'password', defaultBefore, defaultAfter);
  db.prepare('INSERT INTO model_settings_audit(at, actor, before, after) VALUES (?, ?, ?, ?)').run('2026-10-19T04:00:00.000Z', 'access:admin@example.org', groupBefore, groupAfter);

  const sql0100 = fs.readFileSync(path.join(MIGRATION_DIR, M0100), 'utf8');
  db.exec(sql0100);

  // Verify qa_code backfill.
  const msgCodes = db.prepare('SELECT id, qa_code FROM dashboard_messages ORDER BY id').all() as { id: string; qa_code: string | null }[];
  assert.deepEqual(msgCodes.map(r => ({ ...r })), [
    { id: q1, qa_code: '1111aaaa' },
    { id: q2, qa_code: '2222bbbb' },
  ]);

  // Verify review_audit domain backfill.
  const reviewRows = db.prepare("SELECT at, action, unit_id, detail, domain, actor FROM review_audit WHERE domain = 'review' ORDER BY seq").all() as Record<string, unknown>[];
  assert.deepEqual(reviewRows.map(r => ({ ...r })), [
    { at: '2026-10-18T00:00:00.000Z', action: 'approve', unit_id: 'message:abc', detail: 'ok', domain: 'review', actor: null },
  ]);

  const modelRows = db.prepare("SELECT at, action, unit_id, detail, line_hash, domain, actor FROM review_audit WHERE domain = 'model_settings' ORDER BY seq").all() as Record<string, unknown>[];
  assert.equal(modelRows.length, 2);
  assert.equal(modelRows[0].action, 'default_model');
  assert.equal(modelRows[0].unit_id, 'default');
  assert.equal(modelRows[0].actor, 'password');
  assert.deepEqual(JSON.parse(String(modelRows[0].detail)), { before: JSON.parse(defaultBefore), after: JSON.parse(defaultAfter) });
  assert.equal(modelRows[1].action, 'group_model');
  assert.equal(modelRows[1].unit_id, 'group:10001');
  assert.equal(modelRows[1].actor, 'access:admin@example.org');
  assert.deepEqual(JSON.parse(String(modelRows[1].detail)), { before: JSON.parse(groupBefore), after: JSON.parse(groupAfter) });

  // Re-running only the DML statements (idempotency check for window catch-up).
  const dmlOnly = sql0100
    .split(';')
    .map(s => s.trim())
    .filter(s => /^(?:UPDATE|INSERT)\b/i.test(s.replace(/--.*$/gm, '').trim()))
    .join(';\n') + ';';
  db.exec(dmlOnly);
  assert.equal((db.prepare("SELECT count(*) AS n FROM review_audit WHERE domain = 'model_settings'").get() as { n: number }).n, 2, 'backfill is idempotent');
  assert.equal((db.prepare('SELECT count(*) AS n FROM dashboard_messages WHERE qa_code IS NOT NULL').get() as { n: number }).n, 2, 'qa_code backfill is idempotent');
  db.close();
});

test('domain isolation: model_settings audit writes and pruning never leak into or delete review audit rows', async () => {
  const db = openMigratedDb();
  const sql = nodeSql(db);
  const token = 'a'.repeat(64);
  db.prepare('INSERT INTO admin_sessions(token_hash, expires_at) VALUES (?, ?)').run(createHash('sha256').update(token).digest('hex'), '2099-01-01T00:00:00.000Z');

  // Seed review_audit rows in domain='review'.
  const revAt = '2026-10-19T05:00:00.000Z';
  db.prepare("INSERT INTO review_audit(at, action, unit_id, detail, line_hash) VALUES (?, 'approve', 'message:01', '', 'rev-1')").run(revAt);

  // Write model settings + group choice (newer than revAt).
  await writeModelSetting(sql, { primary: 'hydrogen', backup: ['ds41'] }, 'password', NOW);
  await writeGroupChoice(sql, '10001', 'hydrogen', 'access:admin@example.org', NOW + 1000);

  // readModelAudit returns only model_settings rows.
  const modelAudit = await readModelAudit(sql);
  assert.equal(modelAudit.length, 2);
  assert.deepEqual(modelAudit[0].after, { group: '10001', alias: 'hydrogen' });
  assert.deepEqual(modelAudit[1].after, { primary: 'hydrogen', backup: ['ds41'] });

  // /api/automation and /api/meta see ONLY domain='review' rows, NOT newer model_settings rows!
  const env = { DB: fakeD1(db) };
  const headers = { cookie: `qb_dash=${token}` };
  const autoRes = await handleAdminContent(new Request('https://dash.example/api/automation', { headers }), env);
  assert.equal(autoRes.status, 200);
  const autoBody = await autoRes.json() as { audit: { unitId: string }[] };
  assert.deepEqual(autoBody.audit.map(a => a.unitId), ['message:01']);

  const metaRes = await handleAdminContent(new Request('https://dash.example/api/meta', { headers }), env);
  assert.equal(metaRes.status, 200);
  const metaBody = await metaRes.json() as { automation: { lastUpdate: string } };
  assert.equal(metaBody.automation.lastUpdate, revAt, 'lastUpdate ignores newer model_settings audit rows');

  // admin-metrics modelSection counts only model_settings rows in range.
  const parsed = parseMetricQuery(new URLSearchParams({ section: 'model', from: '2026-10-20', to: '2026-10-20' }), Date.parse('2026-10-21T00:00:00Z'));
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    const metrics = await modelSection.load(sql, parsed.range);
    assert.equal(metrics.changes.current, 2);
    assert.equal(metrics.changes.items.length, 2);
  }

  // Pruning > MODEL_AUDIT_KEEP model_settings rows must NEVER delete review rows.
  const insertModel = db.prepare("INSERT INTO review_audit(at, action, unit_id, detail, domain, actor) VALUES (?, 'default_model', 'default', ?, 'model_settings', 'password')");
  const blob = JSON.stringify({ before: { primary: 'ds41', backup: [] }, after: { primary: 'ds41', backup: [] } });
  for (let i = 0; i < MODEL_AUDIT_KEEP + 5; i++) insertModel.run('2026-10-19T00:00:00.000Z', blob);
  await writeModelSetting(sql, { primary: 'ds41', backup: [] }, 'password', NOW + 2000);
  assert.equal((db.prepare("SELECT count(*) AS n FROM review_audit WHERE domain = 'model_settings'").get() as { n: number }).n, MODEL_AUDIT_KEEP);
  assert.equal((db.prepare("SELECT count(*) AS n FROM review_audit WHERE domain = 'review'").get() as { n: number }).n, 1, 'review audit rows survive model_settings pruning');
  db.close();
});

test('privacy invariant & shortlink lifetime: public routes select ONLY dashboard_messages(id, qa_code), and unpublish/republish preserves qa_code', async () => {
  clearProjectionCache();
  const db = openMigratedDb();
  const q = id(10), a = id(11);
  const secretText = 'PRIVATE_DASHBOARD_RAW_MARKER_NEVER_PUBLIC';
  db.prepare("INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id, qa_code) VALUES (?, '2026-10-19T01:00:00.000Z', 'user', '群友1', ?, 10001, NULL)").run(q, secretText);
  db.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?, '2026-10-19T01:00:00.000Z', 'user', '群友1', '公开问题正文')").run(q);
  db.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?, '2026-10-19T01:01:00.000Z', 'bot', 'bot', '公开回答正文')").run(a);
  db.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?, ?, 'recorded', '[]')").run(q, a);

  const d1 = fakeD1(db);
  const executed: string[] = [];
  const spy = {
    prepare(text: string) { executed.push(text); return d1.prepare(text); },
    batch(stmts: any[]) { return d1.batch(stmts); },
  };
  const env = { DB: spy };

  // Cold list assigns qa_code on dashboard_messages.
  const listRes = await handlePublicProjection(new Request('https://dash.example/api/public/conversations?view=qa'), env);
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json() as { items: { id: string; code: string }[] };
  const code = listBody.items[0].code;
  assert.equal(code, q.slice(0, 8));
  assert.equal(JSON.stringify(listBody).includes(secretText), false);

  // Cold lookup by code and by id, plus openQaPaths.
  clearProjectionCache();
  const byCode = await handlePublicProjection(new Request(`https://dash.example/api/public/conversations?id=${code}`), env);
  assert.equal(byCode.status, 200);
  assert.equal((await byCode.json() as { items: { id: string }[] }).items[0].id, q);

  const open = await openQaPaths(d1Sql(spy), [q]);
  assert.equal(open.get(q), `/qa/${code}`);

  // Privacy check: every SQL touching dashboard_messages from public routes must ONLY reference id / qa_code, never text/speaker/role/t/group_id!
  const dashQueries = executed.filter(s => /\bdashboard_messages\b/i.test(s));
  assert.ok(dashQueries.length >= 4, `expected >= 4 dashboard_messages queries, got ${dashQueries.length}`);
  for (const qSql of dashQueries) {
    if (/\bJOIN\b/i.test(qSql)) {
      assert.doesNotMatch(qSql, /\b(?:d|dashboard_messages)\.(?:text|speaker|role|t|group_id|\*)\b|\bSELECT\s+\*/i, `public JOIN touched private column on dashboard_messages: ${qSql}`);
    } else {
      assert.doesNotMatch(qSql, /\b(?:text|speaker|role|t|group_id)\b|\*/i, `public route touched private column on dashboard_messages: ${qSql}`);
    }
  }

  // Unpublish (delete from public_messages + public_turns), then republish: qa_code stays intact!
  db.prepare('DELETE FROM public_turns WHERE question_id = ?').run(q);
  db.prepare('DELETE FROM public_messages WHERE id IN (?, ?)').run(q, a);
  assert.equal((db.prepare('SELECT qa_code FROM dashboard_messages WHERE id = ?').get(q) as { qa_code: string }).qa_code, code, 'unpublish preserves qa_code');
  db.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?, '2026-10-19T01:00:00.000Z', 'user', '群友1', '公开问题正文')").run(q);
  db.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?, '2026-10-19T01:01:00.000Z', 'bot', 'bot', '公开回答正文')").run(a);
  db.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?, ?, 'recorded', '[]')").run(q, a);
  assert.equal((await qaCodes(nodeSql(db), [q])).get(q), code, 'republish reuses original qa_code');

  // Deleting source message from dashboard_messages automatically removes qa_code.
  db.prepare('DELETE FROM dashboard_messages WHERE id = ?').run(q);
  assert.equal((db.prepare('SELECT count(*) AS n FROM dashboard_messages WHERE qa_code = ?').get(code) as { n: number }).n, 0);
  db.close();
});

test('EXPLAIN QUERY PLAN: all 0100 consolidated queries on dashboard_messages and review_audit use indexes', () => {
  const db = openMigratedDb();
  const plan = (sql: string, ...args: (string | number)[]) =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map(r => r.detail).join('\n');

  const cases: [string, string, (string | number)[], RegExp][] = [
    ['loadBundle qa_code partial index', 'SELECT id, qa_code FROM dashboard_messages WHERE qa_code IS NOT NULL', [], /USING (?:COVERING )?INDEX dashboard_messages_qa_code/],
    ['lookup by qa_code', 'SELECT id FROM dashboard_messages WHERE qa_code = ? AND qa_code IS NOT NULL', ['1111aaaa'], /SEARCH dashboard_messages USING INDEX dashboard_messages_qa_code/],
    ['lookup qa_code by pk', 'SELECT qa_code FROM dashboard_messages WHERE id = ?', [id(1)], /SEARCH dashboard_messages USING INDEX sqlite_autoindex_dashboard_messages_1/],
    ['batch lookup qa_code by pk', 'SELECT id, qa_code FROM dashboard_messages WHERE id IN (?, ?) AND qa_code IS NOT NULL', [id(1), id(2)], /SEARCH dashboard_messages USING INDEX sqlite_autoindex_dashboard_messages_1/],
    ['assign qa_code by pk', 'UPDATE dashboard_messages SET qa_code = ? WHERE id = ? AND qa_code IS NULL', ['1111aaaa', id(1)], /SEARCH dashboard_messages USING INDEX sqlite_autoindex_dashboard_messages_1/],
    ['review_audit latest review', "SELECT at FROM review_audit WHERE domain = 'review' ORDER BY seq DESC LIMIT 1", [], /SEARCH review_audit USING INDEX review_audit_domain_seq/],
    ['review_audit list review', "SELECT at, action, unit_id, detail FROM review_audit WHERE domain = 'review' ORDER BY seq DESC LIMIT 100", [], /SEARCH review_audit USING INDEX review_audit_domain_seq/],
    ['review_audit list model_settings', "SELECT at, actor, detail FROM review_audit WHERE domain = 'model_settings' ORDER BY seq DESC LIMIT 20", [], /SEARCH review_audit USING INDEX review_audit_domain_seq/],
    ['review_audit metrics count', "SELECT COUNT(*) AS n FROM review_audit WHERE domain = 'model_settings' AND at >= ? AND at < ?", ['2026-10-01', '2026-10-08'], /SEARCH review_audit USING COVERING INDEX review_audit_domain_at/],
    ['review_audit metrics rows', "SELECT at, detail FROM review_audit WHERE domain = 'model_settings' AND at >= ? AND at < ? ORDER BY at DESC LIMIT 50", ['2026-10-01', '2026-10-08'], /SEARCH review_audit USING INDEX review_audit_domain_at/],
  ];

  for (const [label, sql, args, expected] of cases) {
    const detail = plan(sql, ...args);
    assert.match(detail, expected, `${label}\nSQL: ${sql}\nPLAN:\n${detail}`);
    assert.doesNotMatch(detail, /USE TEMP B-TREE/, `${label} should not sort with temp B-tree\nPLAN:\n${detail}`);
  }
  db.close();
});
