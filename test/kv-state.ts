import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { nodeSql } from '../src/db/sql.js';
import {
  casKv,
  deleteKv,
  deleteKvIf,
  deleteKvNamespaceStmt,
  getKv,
  getKvEntry,
  getKvJson,
  getKvMany,
  getKvNamespace,
  kvDeleteSql,
  kvUpsertSql,
  listKvNamespace,
  setKv,
  setKvIfAbsent,
  setKvJson,
} from '../src/db/kv-state.js';
import {
  acquireLease,
  getLease,
  pruneExpiredLeases,
  releaseLease,
  renewLease,
} from '../src/db/job-leases.js';

const MIGRATION_DIR = 'gateway/migrations';
const migrationFiles = () => fs.readdirSync(MIGRATION_DIR).filter(f => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();

function openPre0088(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  for (const file of migrationFiles()) {
    if (file >= '0088_') break;
    db.exec(fs.readFileSync(path.join(MIGRATION_DIR, file), 'utf8'));
  }
  return db;
}

function openMigrated(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  for (const file of migrationFiles()) {
    db.exec(fs.readFileSync(path.join(MIGRATION_DIR, file), 'utf8'));
  }
  return db;
}

function queryPlan(db: DatabaseSync, sql: string, ...params: (string | number | null)[]): string {
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[])
    .map(r => r.detail)
    .join('\n');
}

test('0088 backfills every legacy KV table, singleton, and job lease idempotently', async () => {
  const db = openPre0088();
  const leaseIso = '2026-11-23T12:10:00.123Z';
  const expectedLeaseMs = Date.parse(leaseIso);
  const subsecIso = '2026-11-23T12:10:00.999Z';
  const expectedSubsecMs = Date.parse(subsecIso);

  db.exec(`
    INSERT INTO cloud_content_meta (key, value) VALUES
      ('knowledge_keys', '["k1"]'),
      ('entries_state', '{"head":"abc","failures":2}'),
      ('knowledge_lease', '${leaseIso} know-tok'),
      ('entries_lease', '  ${subsecIso}   ent-tok  ');
    INSERT INTO cloud_workspace_meta (key, value) VALUES
      ('since', '2026-10-01T00:00:00.000Z'),
      ('cursor', '2026-11-22'),
      ('fingerprint', 'fp-1'),
      ('lease', '${leaseIso} ws-tok');
    INSERT INTO dashboard_review_meta (key, value) VALUES
      ('owner', 'cloud'),
      ('revision', 'rev-9'),
      ('review_state', '{"cursor":1}'),
      ('lease', 'invalid-legacy-lease');
    INSERT INTO topic_classify_meta (key, value) VALUES
      ('seeded', '1'),
      ('owner', 'cloud'),
      ('lease', '${leaseIso} topic-tok');
    INSERT INTO topic_store_meta (key, value) VALUES ('owner', 'worker');
    INSERT INTO projection_meta (key, value) VALUES ('public_enabled', '1'), ('entries_visitor_scope', 'featured');
    INSERT INTO distill_state (key, value) VALUES ('picks_last_day', '2026-11-22'), ('consecutive_failures', '1');
    INSERT INTO group_prompt_state (key, value, updated_at) VALUES
      ('policy', '{"admins":[1]}', '2026-11-20T01:02:03.000Z'),
      ('entertainment:123456', '1', '2026-11-21T00:00:00.000Z');
    INSERT INTO dashboard_pseudonym_meta (key, value) VALUES ('next_seq_floor', 42);
    INSERT INTO admin_password (id, hash, updated_at) VALUES (1, 'scrypt:salt:deadbeef', '2026-11-10T00:00:00.000Z');
    INSERT INTO model_settings (id, primary_alias, backup, updated_at, updated_by)
      VALUES (1, 'hydrogen', '["ds41"]', '2026-11-15T05:06:07.000Z', 'admin@example.com');
    INSERT INTO group_agent_delivery_alert (id, alerted_at) VALUES (1, 1763856000000);
    INSERT INTO member_profile_web (id, cursor, lease_until, updated_at)
      VALUES (1, '2026-11-22T10:00:00.000Z', 1763900000000, '2026-11-22T10:05:00.000Z');
  `);

  db.exec(fs.readFileSync(path.join(MIGRATION_DIR, '0088_unified_kv_and_leases.sql'), 'utf8'));
  const sql = nodeSql(db);

  assert.equal(await getKv(sql, 'cloud_content', 'knowledge_keys'), '["k1"]');
  assert.equal(await getKv(sql, 'cloud_content', 'entries_state'), '{"head":"abc","failures":2}');
  assert.equal(await getKv(sql, 'cloud_content', 'knowledge_lease'), null);
  assert.equal(await getKv(sql, 'cloud_workspace', 'since'), '2026-10-01T00:00:00.000Z');
  assert.equal(await getKv(sql, 'cloud_workspace', 'lease'), null);
  assert.equal(await getKv(sql, 'dashboard_review', 'owner'), 'cloud');
  assert.equal(await getKv(sql, 'topic_classify', 'seeded'), '1');
  assert.equal(await getKv(sql, 'topic_store', 'owner'), 'worker');
  assert.equal(await getKv(sql, 'projection', 'public_enabled'), '1');
  assert.equal(await getKv(sql, 'distill', 'picks_last_day'), '2026-11-22');
  const promptRow = await getKvEntry(sql, 'group_prompt', 'policy');
  assert.equal(promptRow?.value, '{"admins":[1]}');
  assert.equal(promptRow?.updated_at, '2026-11-20T01:02:03.000Z');
  assert.equal(await getKv(sql, 'dashboard_pseudonym', 'next_seq_floor'), '42');

  const pw = await getKvJson<{ hash: string; updated_at: string }>(sql, 'admin_password', 'default');
  assert.deepEqual(pw, { hash: 'scrypt:salt:deadbeef', updated_at: '2026-11-10T00:00:00.000Z' });
  const ms = await getKvJson<{ primary_alias: string; backup: string[]; updated_at: string; updated_by: string }>(sql, 'model_settings', 'default');
  assert.deepEqual(ms, { primary_alias: 'hydrogen', backup: ['ds41'], updated_at: '2026-11-15T05:06:07.000Z', updated_by: 'admin@example.com' });
  const alert = await getKvJson<{ alerted_at: number }>(sql, 'group_delivery_alert', 'default');
  assert.deepEqual(alert, { alerted_at: 1763856000000 });

  const webLease = await getLease(sql, 'member_profile_web');
  assert.equal(webLease?.owner, 'member_profile_web');
  assert.equal(webLease?.cursor, '2026-11-22T10:00:00.000Z');
  assert.equal(webLease?.lease_until, 1763900000000);

  const knowLease = await getLease(sql, 'cloud_knowledge');
  assert.equal(knowLease?.owner, 'know-tok');
  assert.equal(knowLease?.lease_until, expectedLeaseMs);

  const entLease = await getLease(sql, 'cloud_entries');
  assert.equal(entLease?.owner, 'ent-tok');
  assert.equal(entLease?.lease_until, expectedSubsecMs);

  const wsLease = await getLease(sql, 'cloud_workspace');
  assert.equal(wsLease?.owner, 'ws-tok');
  assert.equal(wsLease?.lease_until, expectedLeaseMs);

  const topicLease = await getLease(sql, 'topic_classify');
  assert.equal(topicLease?.owner, 'topic-tok');
  assert.equal(topicLease?.lease_until, expectedLeaseMs);

  const revLease = await getLease(sql, 'dashboard_review');
  assert.equal(revLease?.owner, 'legacy');
  assert.equal(revLease?.lease_until, 0);

  // Backfill must be idempotent when newer live rows already exist in kv_state / job_leases.
  await setKv(sql, 'distill', 'picks_last_day', '2026-11-23', '2026-11-23T01:00:00.000Z');
  await setKvJson(sql, 'admin_password', 'default', { hash: 'scrypt:s2:new', updated_at: '2026-11-23T01:00:00.000Z' });
  const backfillOnly = fs.readFileSync(path.join(MIGRATION_DIR, '0088_unified_kv_and_leases.sql'), 'utf8')
    .replace(/CREATE\s+(?:TABLE|INDEX)[\s\S]*?;/gi, '');
  db.exec(backfillOnly);

  assert.equal(await getKv(sql, 'distill', 'picks_last_day'), '2026-11-23');
  assert.equal((await getKvJson<{ hash: string }>(sql, 'admin_password', 'default'))?.hash, 'scrypt:s2:new');
  db.close();
});

test('kv_state helpers handle point reads, batches, CAS, JSON, and namespace deletes cleanly', async () => {
  const db = openMigrated();
  const sql = nodeSql(db);

  assert.equal(await setKvIfAbsent(sql, 'ns', 'a', '1', '2026-11-23T00:00:00.000Z'), true);
  assert.equal(await setKvIfAbsent(sql, 'ns', 'a', '2', '2026-11-23T00:01:00.000Z'), false);
  assert.equal(await getKv(sql, 'ns', 'a'), '1');

  assert.equal(await casKv(sql, 'ns', 'a', 'wrong', '3'), false);
  assert.equal(await casKv(sql, 'ns', 'a', '1', '3', '2026-11-23T00:02:00.000Z'), true);
  assert.equal(await getKv(sql, 'ns', 'a'), '3');

  assert.equal(await deleteKvIf(sql, 'ns', 'a', 'wrong'), false);
  assert.equal(await deleteKvIf(sql, 'ns', 'a', '3'), true);
  assert.equal(await getKv(sql, 'ns', 'a'), null);

  await setKv(sql, 'ns', 'k1', 'v1', '2026-11-23T00:00:00.000Z');
  await setKv(sql, 'ns', 'k2', 'v2', '2026-11-23T00:00:01.000Z');
  await setKv(sql, 'other', 'k1', 'other-v1', '2026-11-23T00:00:01.000Z');

  assert.deepEqual(await getKvMany(sql, 'ns', []), {});
  assert.deepEqual(await getKvMany(sql, 'ns', ['k1', 'k2', 'k1', 'missing']), { k1: 'v1', k2: 'v2' });
  assert.deepEqual(await getKvNamespace(sql, 'ns'), { k1: 'v1', k2: 'v2' });
  assert.equal((await listKvNamespace(sql, 'ns')).length, 2);

  const up = kvUpsertSql('ns', 'k3', 'v3', '2026-11-23T00:03:00.000Z');
  const del = kvDeleteSql('ns', 'k1');
  await sql.batch([sql.prepare(up.sql).bind(...up.params), sql.prepare(del.sql).bind(...del.params)]);
  assert.deepEqual(await getKvNamespace(sql, 'ns'), { k2: 'v2', k3: 'v3' });
  assert.equal(await getKv(sql, 'other', 'k1'), 'other-v1');

  await sql.batch([deleteKvNamespaceStmt(sql, 'ns')]);
  assert.deepEqual(await getKvNamespace(sql, 'ns'), {});
  assert.equal(await getKv(sql, 'other', 'k1'), 'other-v1');
  assert.equal(await deleteKv(sql, 'other', 'k1'), true);
  assert.equal(await deleteKv(sql, 'other', 'k1'), false);
  db.close();
});

test('job_leases handles acquire, contention, expiry steal with cursor preservation, renew, release, and prune', async () => {
  const db = openMigrated();
  const sql = nodeSql(db);

  // Acquire free lease.
  const first = await acquireLease(sql, { jobName: 'cloud_entries', owner: 'worker-1', ttlMs: 10_000, nowMs: 1000 });
  assert.equal(first?.owner, 'worker-1');
  assert.equal(first?.lease_until, 11_000);
  assert.equal(first?.cursor, null);

  // Contention fails while lease is active.
  assert.equal(await acquireLease(sql, { jobName: 'cloud_entries', owner: 'worker-2', ttlMs: 10_000, nowMs: 5000 }), null);

  // Wrong owner cannot renew or release.
  assert.equal(await renewLease(sql, { jobName: 'cloud_entries', owner: 'worker-2', ttlMs: 5000, nowMs: 5000 }), false);
  assert.equal(await releaseLease(sql, { jobName: 'cloud_entries', owner: 'worker-2' }), false);

  // Owner renews with cursor, then releases keeping row & cursor.
  assert.equal(await renewLease(sql, { jobName: 'cloud_entries', owner: 'worker-1', ttlMs: 5000, cursor: 'cur-1', nowMs: 6000 }), true);
  assert.equal(await releaseLease(sql, { jobName: 'cloud_entries', owner: 'worker-1', keepRow: true, nowMs: 7000 }), true);
  const afterRelease = await getLease(sql, 'cloud_entries');
  assert.equal(afterRelease?.lease_until, 0);
  assert.equal(afterRelease?.cursor, 'cur-1');

  // Re-acquiring preserves existing cursor.
  const stolen = await acquireLease(sql, { jobName: 'cloud_entries', owner: 'worker-2', ttlMs: 5000, nowMs: 8000 });
  assert.equal(stolen?.owner, 'worker-2');
  assert.equal(stolen?.cursor, 'cur-1');

  // Releasing with updated cursor stores new cursor; expired steal preserves it too.
  assert.equal(await releaseLease(sql, { jobName: 'cloud_entries', owner: 'worker-2', cursor: 'cur-2', nowMs: 9000 }), true);
  assert.equal((await getLease(sql, 'cloud_entries'))?.cursor, 'cur-2');

  // Separate cursor-less job expires and is pruned, while cursor-bearing job survives prune.
  await acquireLease(sql, { jobName: 'cloud_workspace', owner: 'ws-1', ttlMs: 1000, nowMs: 1000 });
  assert.equal(await pruneExpiredLeases(sql, 5000), 1);
  assert.equal(await getLease(sql, 'cloud_workspace'), null);
  assert.equal((await getLease(sql, 'cloud_entries'))?.cursor, 'cur-2');
  db.close();
});

test('kv_state and job_leases queries use primary keys or indexes with zero table scans', () => {
  const db = openMigrated();
  const plans = [
    queryPlan(db, 'SELECT value FROM kv_state WHERE namespace = ? AND key = ?', 'projection', 'public_enabled'),
    queryPlan(db, 'SELECT key, value FROM kv_state WHERE namespace = ? ORDER BY key', 'group_prompt'),
    queryPlan(db, 'SELECT key, value FROM kv_state WHERE namespace = ? AND key IN (?, ?)', 'cloud_content', 'a', 'b'),
    queryPlan(db, 'SELECT key FROM kv_state WHERE namespace = ? AND key GLOB ?', 'group_prompt', 'entertainment:[1-9]*'),
    queryPlan(db, 'SELECT job_name, owner, lease_until, cursor, updated_at FROM job_leases WHERE job_name = ?', 'cloud_entries'),
    queryPlan(db, 'DELETE FROM job_leases WHERE lease_until <= ? AND cursor IS NULL', 1000),
  ];
  for (const plan of plans) {
    assert.doesNotMatch(plan, /\bSCAN\b/i, `unexpected scan:\n${plan}`);
    assert.match(plan, /\bSEARCH\b/i, `expected search:\n${plan}`);
  }
  db.close();
});

test('0095 backfills all 15 Wave-2 micro-tables idempotently and kv_state empty-namespace guard rolls back batches (#1771)', async () => {
  const db = new DatabaseSync(':memory:');
  for (const file of migrationFiles()) {
    if (file >= '0095_') break;
    db.exec(fs.readFileSync(path.join(MIGRATION_DIR, file), 'utf8'));
  }
  const digestKey = 'a'.repeat(24);
  const sealSig = 'b'.repeat(64);
  db.exec(`
    INSERT INTO conversation_meta (key, value) VALUES ('pre-cloud-messages:20002', '{"before":"2026-10-15T00:00:00.000Z","batch":"b1","complete":true,"rows":10,"updatedAt":"2026-10-16T00:00:00.000Z"}');
    INSERT INTO conversation_epochs (chat, epoch) VALUES ('group:20002', 4), ('private:30003', 2);
    INSERT INTO group_models (group_id, alias, switched_at) VALUES (20002, 'hydrogen', '2026-11-20T01:00:00.000Z');
    INSERT INTO group_state_files (kind, path, body) VALUES ('group-knowledge', '20002/policy.json', '{"publicEnabled":false}'), ('group-knowledge', '20002/notes/abc.json', '{"sourceScope":"group","groupId":20002,"text":"hi"}');
    INSERT INTO group_agent_alert_state (group_id, ingest_failures, ingest_alerted_at, mention_alerted_at, updated_at) VALUES ('20002', 3, 1763856000000, 1763857000000, 1763858000000);
    INSERT INTO group_agent_mention_watch (group_id, turn_id, accepted_at) VALUES ('20002', 'turn-77', 1763859000000);
    INSERT INTO group_messages_backfill (group_id, through_day, live_day, complete, copied, updated_at) VALUES (20002, '2026-11-20', '2026-11-19', 1, 123, '2026-11-20T02:00:00.000Z');
    INSERT INTO session_daily_stats_seen (day, seal_sig) VALUES ('2026-11-20', '${sealSig}');
    INSERT INTO member_profile_marks (scope, after_time, after_id, updated_at) VALUES ('group:20002:user:30003', '2026-11-20T03:00:00.000Z', 'm1', '2026-11-20T03:05:00.000Z');
    INSERT INTO content_announcement_ledger (id, body, lease_owner, lease_until, updated_at) VALUES (1, '{"version":1}', 'ann-1', 1763900000000, 1763858000000);
    INSERT INTO dream_persona (id, mindset, focus, voice_samples, version, last_day, lease_owner, lease_until, updated_at)
      VALUES (1, 'mind', 'foc', 'voice', 7, '2026-11-20', 'dream-1', 1763910000000, '2026-11-20T04:00:00.000Z');
    INSERT INTO member_profile_groups (group_id, enabled, cursor, lease_until, updated_at, updated_by)
      VALUES ('20002', 0, '2026-11-20T00:00:00.000Z', 1763920000000, '2026-11-20T05:00:00.000Z', 'password');
    INSERT INTO skill_download_daily (day, path, count) VALUES ('2026-11-20', '/.well-known/agent-skills/jiajia/SKILL.md', 11);
    INSERT INTO link_digests (key, group_id, url, host, title, body, first_fetched_at, fetched_at, expires_at)
      VALUES ('${digestKey}', '20002', 'https://example.com/a', 'example.com', 'T', 'B', 1, 1, 9999999999999);
    INSERT INTO link_digest_views (day, key, views) VALUES ('2026-11-20', '${digestKey}', 15);
  `);

  const migrationSql = fs.readFileSync(path.join(MIGRATION_DIR, '0095_consolidate_wave2_micro_tables.sql'), 'utf8');
  db.exec(migrationSql);
  const sql = nodeSql(db);

  assert.match((await getKv(sql, 'conversation_meta', 'pre-cloud-messages:20002')) ?? '', /"complete":true/);
  assert.equal(await getKv(sql, 'conversation_epochs', 'group:20002'), '4');
  assert.equal(await getKv(sql, 'conversation_epochs', 'private:30003'), '2');
  const modelEntry = await getKvEntry(sql, 'group_models', '20002');
  assert.equal(modelEntry?.value, 'hydrogen');
  assert.equal(modelEntry?.updated_at, '2026-11-20T01:00:00.000Z');
  assert.equal(await getKv(sql, 'group_state:group-knowledge', '20002/policy.json'), '{"publicEnabled":false}');
  assert.equal(await getKv(sql, 'group_state:group-knowledge', '20002/notes/abc.json'), '{"sourceScope":"group","groupId":20002,"text":"hi"}');
  assert.deepEqual(await getKvJson(sql, 'group_alert_state', '20002'), {
    ingest_failures: 3, ingest_alerted_at: 1763856000000, mention_alerted_at: 1763857000000, updated_at: 1763858000000,
  });
  assert.equal(await getKv(sql, 'mention_watch', '20002:turn-77'), '1763859000000');
  assert.deepEqual(await getKvJson(sql, 'group_messages_backfill', '20002'), {
    through_day: '2026-11-20', live_day: '2026-11-19', complete: 1, copied: 123,
  });
  assert.equal(await getKv(sql, 'daily_stats_seen', '2026-11-20'), sealSig);
  assert.deepEqual(await getKvJson(sql, 'member_profile_marks', 'group:20002:user:30003'), {
    after_time: '2026-11-20T03:00:00.000Z', after_id: 'm1',
  });
  assert.equal(await getKv(sql, 'content_announcement', 'ledger'), '{"version":1}');
  assert.equal((await getLease(sql, 'content_announcement'))?.owner, 'ann-1');
  assert.deepEqual(await getKvJson(sql, 'dream_persona', 'active'), {
    mindset: 'mind', focus: 'foc', voice_samples: 'voice', version: 7, last_day: '2026-11-20',
  });
  assert.equal((await getLease(sql, 'dream_persona'))?.owner, 'dream-1');
  assert.equal(await getKv(sql, 'member_profile_group', '20002'), '0');
  assert.equal(await getKv(sql, 'member_profile_group_by', '20002'), 'password');
  const mpgLease = await getLease(sql, 'member_profile_group:20002');
  assert.equal(mpgLease?.cursor, '2026-11-20T00:00:00.000Z');
  assert.equal(mpgLease?.lease_until, 1763920000000);

  const skillRow = db.prepare("SELECT count, expires_at FROM rate_counters WHERE namespace = 'skill_download' AND subject = '/.well-known/agent-skills/jiajia/SKILL.md' AND window = '2026-11-20'").get() as { count: number; expires_at: number };
  assert.deepEqual({ ...skillRow }, { count: 11, expires_at: 0 });
  const viewsRow = db.prepare("SELECT count, expires_at FROM rate_counters WHERE namespace = 'link_digest_views' AND subject = ? AND window = '2026-11-20'").get(digestKey) as { count: number; expires_at: number };
  assert.deepEqual({ ...viewsRow }, { count: 15, expires_at: 0 });

  // Re-running backfill must not overwrite live updates.
  await setKv(sql, 'conversation_epochs', 'group:20002', '9', '2026-11-21T00:00:00.000Z');
  db.exec(migrationSql);
  assert.equal(await getKv(sql, 'conversation_epochs', 'group:20002'), '9');

  // Empty-namespace CHECK guard rolls back an entire batch atomically (replaces cloud_batch_guard).
  await assert.rejects(
    sql.batch([
      sql.prepare("INSERT INTO kv_state (namespace, key, value, updated_at) VALUES ('batch_guard_test', 'k1', 'should-rollback', '2026-11-21T00:00:00.000Z')"),
      sql.prepare("INSERT INTO kv_state (namespace, key, value, updated_at) SELECT '', '', '', '' WHERE 1 = 1"),
    ]),
    /CHECK constraint failed/i,
  );
  assert.equal(await getKv(sql, 'batch_guard_test', 'k1'), null);

  // When the guard WHERE clause is false, the batch commits cleanly.
  await sql.batch([
    sql.prepare("INSERT INTO kv_state (namespace, key, value, updated_at) SELECT '', '', '', '' WHERE 1 = 0"),
    sql.prepare("INSERT INTO kv_state (namespace, key, value, updated_at) VALUES ('batch_guard_test', 'k2', 'committed', '2026-11-21T00:00:00.000Z')"),
  ]);
  assert.equal(await getKv(sql, 'batch_guard_test', 'k2'), 'committed');
  db.close();
});
