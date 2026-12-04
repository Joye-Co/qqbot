import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { d1Sql, nodeD1 } from '../src/db/sql.js';
import { FsR2Bucket } from '../src/server/fs-r2.js';
import { MemoryRateLimiter } from '../src/server/rate-limit.js';
import { InFlightTracker, internalHttpFetch, startWebServer } from '../src/server/http-adapter.js';
import { CronScheduler, matchesCron } from '../src/server/cron.js';
import { SqliteWorkflowRunner, parseDurationMs } from '../src/server/workflow-runner.js';
import { ContentQueueBridge } from '../src/server/content-consumer.js';
import { applyMigrations, openNodeSqlite } from '../src/server/sqlite.js';
import { createAppServer } from '../src/server/qqbot-app.js';
import { createConnectorServer } from '../src/server/qqbot-connector.js';
import { configuredAsk } from '../src/web-agent/edge-ask.js';
import { filterD1ExportSql, importD1ToSqlite, verifySqliteFile } from '../scripts/migrate-cf-to-vps.js';

const MIGRATIONS_DIR = path.join(process.cwd(), 'gateway/migrations');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('openNodeSqlite + applyMigrations + nodeD1: 94 tables, idempotent migrations, batch rollback', async () => {
  const dir = makeTempDir('qqbot-sqlite-');
  try {
    const dbPath = path.join(dir, 'd1.sqlite');
    const db = openNodeSqlite(dbPath);
    try {
      const first = applyMigrations(db, MIGRATIONS_DIR);
      assert.ok(first.applied.length >= 97, `expected >=97 applied migrations, got ${first.applied.length}`);
      assert.equal(first.total, first.applied.length);

      const second = applyMigrations(db, MIGRATIONS_DIR);
      assert.equal(second.applied.length, 0);

      const userTables = (db.prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table'
           AND name NOT IN ('d1_migrations', 'sqlite_sequence')
           AND name NOT LIKE '%_fts_%'`,
      ).all() as Array<{ name: string }>).map(r => r.name);
      assert.equal(userTables.length, 94);

      const d1 = nodeD1(db);
      const now = new Date().toISOString();
      const insertRes = await d1.prepare(
        'INSERT INTO kv_state (namespace, key, value, updated_at) VALUES (?, ?, ?, ?)',
      ).bind('test_ns', 'k1', '{"ok":true}', now).run();
      assert.equal(insertRes.meta.changes, 1);

      const row = await d1.prepare('SELECT value FROM kv_state WHERE namespace = ? AND key = ?').bind('test_ns', 'k1').first<{ value: string }>();
      assert.equal(row?.value, '{"ok":true}');

      await assert.rejects(async () => {
        await d1.batch([
          d1.prepare('INSERT INTO kv_state (namespace, key, value, updated_at) VALUES (?, ?, ?, ?)').bind('test_ns', 'rollback_me', '1', now),
          d1.prepare('INSERT INTO non_existent_table (x) VALUES (?)').bind('boom'),
        ]);
      });

      const rolledBack = await d1.prepare('SELECT value FROM kv_state WHERE namespace = ? AND key = ?').bind('test_ns', 'rollback_me').first();
      assert.equal(rolledBack, null);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FsR2Bucket: atomic put/head/get, onlyIf, path traversal rejection, paginated list, delete', async () => {
  const dir = makeTempDir('qqbot-r2-');
  try {
    const bucket = new FsR2Bucket(dir);
    const put1 = await bucket.put('nested/hello.txt', 'world', {
      httpMetadata: { contentType: 'text/plain; charset=utf-8' },
      customMetadata: { source: 'unit-test' },
      onlyIf: { etagDoesNotMatch: '*' },
    });
    assert.ok(put1);

    const dup = await bucket.put('nested/hello.txt', 'overwrite', {
      onlyIf: { etagDoesNotMatch: '*' },
    });
    assert.equal(dup, null);

    const wrongMatch = await bucket.put('nested/hello.txt', 'overwrite', {
      onlyIf: { etagMatches: 'wrong-etag' },
    });
    assert.equal(wrongMatch, null);

    const rightMatch = await bucket.put('nested/hello.txt', 'world-2', {
      onlyIf: { etagMatches: put1.etag },
    });
    assert.ok(rightMatch);

    const obj = await bucket.get('nested/hello.txt');
    assert.ok(obj);
    assert.equal(await obj.text(), 'world-2');
    const ab = await obj.arrayBuffer();
    assert.equal(new TextDecoder().decode(ab), 'world-2');
    assert.equal(obj.httpMetadata.contentType, undefined);

    await assert.rejects(() => bucket.put('../escape.txt', 'nope'));
    await assert.rejects(() => bucket.get('/abs.txt'));
    await assert.rejects(() => bucket.get('a\\b.txt'));
    await assert.rejects(() => bucket.get(''));

    await bucket.put('p/a.json', '{"n":1}', { httpMetadata: { contentType: 'application/json' } });
    await bucket.put('p/b.json', '{"n":2}', { customMetadata: { tag: 'b' } });
    await bucket.put('p/c.json', '{"n":3}');

    const page1 = await bucket.list({ prefix: 'p/', limit: 2, include: ['httpMetadata', 'customMetadata'] });
    assert.equal(page1.objects.length, 2);
    assert.equal(page1.truncated, true);
    assert.equal(page1.objects[0]!.key, 'p/a.json');
    assert.equal(page1.objects[0]!.httpMetadata.contentType, 'application/json');

    const page2 = await bucket.list({ prefix: 'p/', limit: 2, cursor: page1.cursor, include: ['customMetadata'] });
    assert.equal(page2.objects.length, 1);
    assert.equal(page2.truncated, false);
    assert.equal(page2.objects[0]!.key, 'p/c.json');

    await bucket.delete('nested/hello.txt');
    assert.equal(await bucket.head('nested/hello.txt'), null);

    const walkEntries = await fsp.readdir(dir, { recursive: true });
    assert.equal(walkEntries.some(name => name.includes('.tmp-')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MemoryRateLimiter enforces fixed window and isolates keys', async () => {
  let nowMs = 1_000_000;
  const limiter = new MemoryRateLimiter(2, 60, () => nowMs);
  try {
    assert.deepEqual(await limiter.limit({ key: 'ip:1' }), { success: true });
    assert.deepEqual(await limiter.limit({ key: 'ip:1' }), { success: true });
    assert.deepEqual(await limiter.limit({ key: 'ip:1' }), { success: false });
    assert.deepEqual(await limiter.limit({ key: 'ip:2' }), { success: true });
    nowMs += 60_000;
    assert.deepEqual(await limiter.limit({ key: 'ip:1' }), { success: true });
  } finally {
    limiter.close();
  }
});

test('http-adapter: loopback proxy headers, incremental SSE, client abort, InFlightTracker drain', async () => {
  const tracker = new InFlightTracker();
  let observedUrl = '';
  let observedIp: string | null = null;
  let signalAborted = false;
  let resolveBackground!: () => void;
  const bgDone = new Promise<void>(resolve => { resolveBackground = resolve; });

  const srv = await startWebServer({
    host: '127.0.0.1',
    port: 0,
    tracker,
    trustLoopbackProxy: true,
    fetch: async (req, ctx) => {
      const url = new URL(req.url);
      if (url.pathname === '/echo') {
        observedUrl = req.url;
        observedIp = req.headers.get('cf-connecting-ip');
        ctx.waitUntil(bgDone);
        return Response.json({ ok: true });
      }
      if (url.pathname === '/sse') {
        req.signal.addEventListener('abort', () => { signalAborted = true; }, { once: true });
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(enc.encode('data: chunk1\n\n'));
            const timer = setTimeout(() => {
              try { controller.enqueue(enc.encode('data: chunk2\n\n')); } catch {}
              try { controller.close(); } catch {}
            }, 2_000);
            req.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        });
      }
      return new Response('not found', { status: 404 });
    },
  });

  try {
    const res = await fetch(`http://127.0.0.1:${srv.port}/echo`, {
      headers: { 'X-Forwarded-Proto': 'https', 'X-Real-IP': '198.51.100.7' },
    });
    assert.equal(res.status, 200);
    assert.ok(observedUrl.startsWith('https://127.0.0.1:'));
    assert.equal(observedIp, '198.51.100.7');

    // Incremental SSE chunk arrives immediately before stream completes; abort cancels server signal.
    const ac = new AbortController();
    const sseRes = await fetch(`http://127.0.0.1:${srv.port}/sse`, { signal: ac.signal });
    const reader = sseRes.body!.getReader();
    const firstChunk = await Promise.race([
      reader.read(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('SSE first chunk timed out')), 1000)),
    ]);
    assert.equal(firstChunk.done, false);
    assert.ok(new TextDecoder().decode(firstChunk.value).includes('data: chunk1'));
    ac.abort();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(signalAborted, true);

    let drained = false;
    const drainPromise = tracker.drain(2000).then(() => { drained = true; });
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(drained, false);
    resolveBackground();
    await drainPromise;
    assert.equal(drained, true);
  } finally {
    await srv.close();
  }
});

test('matchesCron and CronScheduler evaluate UTC expressions accurately', async () => {
  assert.equal(matchesCron('*/10 * * * *', new Date('2026-12-06T00:00:00Z')), true);
  assert.equal(matchesCron('*/10 * * * *', new Date('2026-12-06T00:20:00Z')), true);
  assert.equal(matchesCron('*/10 * * * *', new Date('2026-12-06T00:05:00Z')), false);
  assert.equal(matchesCron('0 */3 * * *', new Date('2026-12-06T03:00:00Z')), true);
  assert.equal(matchesCron('0 */3 * * *', new Date('2026-12-06T01:00:00Z')), false);
  assert.equal(matchesCron('20 16 * * SUN', new Date('2026-12-06T16:20:00Z')), true);
  assert.equal(matchesCron('20 16 * * SUN', new Date('2026-12-07T16:20:00Z')), false);

  const tracker = new InFlightTracker();
  const fired: number[] = [];
  const sched = new CronScheduler({ tracker });
  sched.add({
    id: 'test-job',
    expr: '*/10 * * * *',
    run: ts => { fired.push(ts); },
  });
  const t = Date.parse('2026-12-06T00:10:00Z');
  sched.tick(t);
  sched.tick(t); // duplicate minute slot suppressed
  sched.tick(Date.parse('2026-12-06T00:15:00Z')); // non-matching minute
  await tracker.drain(1000);
  sched.close();
  assert.deepEqual(fired, [t]);
});

test('SqliteWorkflowRunner and ContentQueueBridge persist in kv_state with 0 extra tables', async () => {
  assert.equal(parseDurationMs('5 seconds'), 5000);
  const dir = makeTempDir('qqbot-wf-');
  try {
    const db = openNodeSqlite(path.join(dir, 'd1.sqlite'));
    try {
      applyMigrations(db, MIGRATIONS_DIR);
      const sqlDb = d1Sql(nodeD1(db));

      let stepACount = 0;
      const runner = new SqliteWorkflowRunner<{ v: number }, { total: number }>(sqlDb, async (params, step) => {
        const a = await step.do('step-a', async () => {
          stepACount++;
          return params.v + 1;
        });
        await step.sleep('brief-pause', 5);
        await step.sleepUntil('past-target', Date.now() - 10);
        const b = await step.do('step-b', { retries: { limit: 1, delay: '1 millisecond', backoff: 'constant' }, timeout: '5 seconds' }, async () => a * 10);
        return { total: b };
      });

      await runner.create({ id: 'run-1', params: { v: 4 } });
      await runner.waitFor('run-1');
      const status = await runner.get('run-1');
      assert.equal(status?.status, 'complete');
      assert.deepEqual(status?.output, { total: 50 });
      assert.equal(stepACount, 1);

      // Re-running a crashed workflow reuses cached step-a output without re-executing it.
      const tracker = new InFlightTracker();
      let resumedStepA = 0;
      const runner2 = new SqliteWorkflowRunner<{ v: number }, number>(sqlDb, async (_p, step) => {
        const val = await step.do('cached-step', async () => {
          resumedStepA++;
          return 77;
        });
        return val + 3;
      }, { tracker });
      const nowIso = new Date().toISOString();
      await sqlDb.prepare('INSERT INTO kv_state (namespace, key, value, updated_at) VALUES (?, ?, ?, ?)').bind(
        'report_workflow',
        'run:crash-1',
        JSON.stringify({ id: 'crash-1', params: { v: 1 }, status: 'running', createdAt: nowIso, updatedAt: nowIso }),
        nowIso,
      ).run();
      await sqlDb.prepare('INSERT INTO kv_state (namespace, key, value, updated_at) VALUES (?, ?, ?, ?)').bind(
        'report_workflow',
        'step:crash-1:cached-step',
        JSON.stringify({ done: true, value: 77 }),
        nowIso,
      ).run();
      const resumed = await runner2.resumePending();
      assert.deepEqual(resumed, ['crash-1']);
      await runner2.waitFor('crash-1');
      assert.equal(resumedStepA, 0);
      assert.equal((await runner2.get('crash-1'))?.output, 80);

      runner.close();
      runner2.close();

      // ContentQueueBridge: retry on first attempt, ack on second attempt, 0 rows remain.
      const seen: string[] = [];
      let attempts = 0;
      let queueNow = 1_700_000_000_000;
      const queue = new ContentQueueBridge(
        sqlDb,
        async messages => {
          for (const m of messages) {
            seen.push(m.body);
            attempts++;
            if (attempts === 1) m.retry({ delaySeconds: 1 });
            else m.ack();
          }
        },
        { now: () => queueNow },
      );
      await queue.send(JSON.stringify({ kind: 'post', title: 'hi' }));
      await queue.drainNow();
      assert.equal(seen.length, 1);
      queueNow += 2000;
      await queue.drainNow();
      queue.close();
      assert.equal(seen.length, 2);

      const remainingQueueRows = db.prepare(`SELECT COUNT(*) AS n FROM kv_state WHERE namespace = 'content_queue'`).get() as { n: number };
      assert.equal(remainingQueueRows.n, 0);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('configuredAsk direct DeepSeek uses deepseek-flash and api.deepseek.com when AI_GATEWAY_BASE is unset', async () => {
  const seenUrls: string[] = [];
  const sseBody = [
    `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'deepseek-flash', choices: [{ index: 0, delta: { role: 'assistant', content: '直接命中 ' }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'deepseek-flash', choices: [{ index: 0, delta: { content: 'DeepSeek。' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');

  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    seenUrls.push(url);
    return new Response(sseBody, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
    });
  };

  const origFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;
  try {
    const ask = configuredAsk({ DEEPSEEK_API_KEY: 'sk-direct-test-key' }, mockFetch);
    const ac = new AbortController();
    const res = await ask({
      question: 'VPS 迁移后走哪家模型？',
      signal: ac.signal,
      search: async () => [],
      hooks: { onStatus: () => {}, onText: () => {} },
    });
    assert.ok(seenUrls.some(u => u.startsWith('https://api.deepseek.com')), `expected api.deepseek.com call, got ${seenUrls.join(', ')}`);
    assert.equal(res.trace?.model, 'deepseek-flash');
    const assistant = [...(res.trace?.messages ?? [])].reverse().find(
      m => typeof m === 'object' && m !== null && (m as { role?: unknown }).role === 'assistant',
    ) as { usage?: { cost?: { total?: number } } } | undefined;
    assert.ok((assistant?.usage?.cost?.total ?? 0) > 0, `expected non-zero cost, got ${assistant?.usage?.cost?.total}`);
    assert.ok(res.text.includes('DeepSeek'));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('filterD1ExportSql & importD1ToSqlite handle FTS5 shadow tables, triggers, projection_revision, and multi-line SQL', async () => {
  const sampleDump = [
    'PRAGMA defer_foreign_keys=true;',
    'BEGIN TRANSACTION;',
    'INSERT INTO "_cf_KV" VALUES("k","v");',
    'INSERT INTO "d1_migrations" VALUES(1,"0001_init.sql","2026-01-01");',
    `INSERT INTO "entries" (id, title, conclusion, type, as_of, status, created_at, updated_at) VALUES('e-1','VPS 指南','多行正文\n第二行','method','2026-01-01','published','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');`,
    `INSERT INTO "entries_fts_config" VALUES('version',4);`,
    `INSERT INTO "entries_fts_data" VALUES(1,X'00');`,
    `INSERT INTO "entries_fts_content" VALUES(1,'e-1','VPS 指南 多行正文');`,
    `INSERT INTO "group_messages" VALUES(1,10001,'000000000000000000000001','2026-12-01T00:00:00.000Z','2026-12-01','user',20002,'Alice','请问如何迁移 Cloudflare',0,NULL,NULL,0,0,0,0,NULL,'ingest','2026-12-01T00:00:00.000Z');`,
    `INSERT INTO "group_messages_fts_config" VALUES('version',4);`,
    `INSERT INTO "group_messages_fts_content" VALUES(1,'请问如何迁移 Cloudflare');`,
    `INSERT INTO "projection_revisions" VALUES('entries',42,'2026-12-01T00:00:00.000Z');`,
    `INSERT INTO "sqlite_sequence" VALUES('group_messages',1);`,
    'COMMIT;',
  ].join('\n');

  const filtered = filterD1ExportSql(sampleDump);
  assert.ok(!filtered.sql.includes('"_cf_KV"'));
  assert.ok(!filtered.sql.includes('"d1_migrations"'));
  assert.ok(!filtered.sql.includes('"entries_fts_config"'));
  assert.ok(!filtered.sql.includes('"entries_fts_data"'));
  assert.ok(filtered.sql.includes('INSERT OR IGNORE INTO "entries_fts"(rowid, entry_id, body) VALUES'));
  assert.ok(filtered.sql.includes('INSERT OR IGNORE INTO "group_messages_fts"(rowid, text) VALUES'));
  assert.ok(filtered.sql.includes('INSERT OR REPLACE INTO "projection_revisions"'));
  assert.ok(filtered.sql.includes('INSERT OR REPLACE INTO "sqlite_sequence"'));

  const dir = makeTempDir('qqbot-d1import-');
  try {
    const dumpPath = path.join(dir, 'dump.sql');
    const sqlitePath = path.join(dir, 'imported.sqlite');
    await fsp.writeFile(dumpPath, sampleDump, 'utf8');
    const { verify } = await importD1ToSqlite({
      dumpFile: dumpPath,
      outPath: sqlitePath,
      migrationsDir: MIGRATIONS_DIR,
    });
    assert.equal(verify.integrityCheck, 'ok');
    assert.equal(verify.foreignKeyViolations, 0);
    assert.equal(verify.tableCounts.entries, 1);
    assert.equal(verify.tableCounts.group_messages, 1);

    const verifiedAgain = verifySqliteFile(sqlitePath);
    assert.equal(verifiedAgain.integrityCheck, 'ok');

    const db = openNodeSqlite(sqlitePath);
    try {
      const ftsEntry = db.prepare(`SELECT entry_id FROM entries_fts WHERE entries_fts MATCH '"多行正"'`).all() as Array<{ entry_id: string }>;
      assert.equal(ftsEntry[0]?.entry_id, 'e-1');

      const ftsMsg = db.prepare(`SELECT rowid FROM group_messages_fts WHERE group_messages_fts MATCH '"如何迁"'`).all() as Array<{ rowid: number }>;
      assert.equal(ftsMsg.length, 1);

      // Verify recreated group_messages_fts_i trigger indexes subsequent writes.
      db.prepare(
        `INSERT INTO group_messages (group_id, id, at, day, role, user_id, nick, text, truncated, source, ingested_at)
         VALUES (10001, '000000000000000000000002', '2026-12-01T00:01:00.000Z', '2026-12-01', 'bot', 20002, 'Bot', '使用节点脚本迁移', 0, 'ingest', '2026-12-01T00:01:00.000Z')`,
      ).run();
      const postTrigger = db.prepare(`SELECT rowid FROM group_messages_fts WHERE group_messages_fts MATCH '"脚本迁"'`).all();
      assert.equal(postTrigger.length, 1);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createAppServer + createConnectorServer end-to-end smoke test on ephemeral loopback ports', async () => {
  const dir = makeTempDir('qqbot-e2e-');
  const sharedEnv: Record<string, string> = {
    ENVIRONMENT: 'staging',
    CONNECTOR_KEY: 'test-connector-key-0123456789abcdef',
    REPORTS_STEP_KEY: 'test-reports-step-key-0123456789ab',
    VERCEL_WEBHOOK_SECRET: 'test-vercel-webhook-secret-0123456',
    ACCOUNT_SECRET: 'test-account-secret-0123456789abcd',
    MCP_CLIENT_HASH_KEY: 'test-mcp-client-hash-0123456789abcd',
    ALLOWED_GROUPS: '10001',
    ALLOWED_HOSTS: '127.0.0.1',
    MEDIA_PUBLIC_BASE_URL: 'http://127.0.0.1:0',
  };

  let conn: Awaited<ReturnType<typeof createConnectorServer>> | undefined;
  let app: Awaited<ReturnType<typeof createAppServer>> | undefined;
  try {
    conn = await createConnectorServer({
      host: '127.0.0.1',
      port: 0,
      appUrl: 'http://127.0.0.1:1',
      dataDir: dir,
      env: sharedEnv,
    });
    const corpusDir = path.join(dir, 'static-corpus');
    fs.mkdirSync(corpusDir);
    fs.writeFileSync(path.join(corpusDir, 'startup.md'), 'synthetic startup corpus');
    app = await createAppServer({
      host: '127.0.0.1',
      port: 0,
      connectorUrl: `http://127.0.0.1:${conn.port}`,
      dataDir: dir,
      corpusDir,
      env: { ...sharedEnv, MEDIA_PUBLIC_BASE_URL: `http://127.0.0.1:${conn.port}` },
      enableCron: false,
      resumeBackground: false,
    });

    assert.equal(app.db.prepare('SELECT value FROM group_corpus WHERE key = ?').get('file:startup.md')?.value, 'synthetic startup corpus');

    const health = await fetch(`http://127.0.0.1:${app.port}/healthz`);
    assert.equal(health.status, 200);
    const healthJson = await health.json() as { ok: boolean; env: string };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.env, 'staging');

    const version = await fetch(`http://127.0.0.1:${app.port}/api/version`);
    assert.equal(version.status, 200);

    const stats = await fetch(`http://127.0.0.1:${app.port}/api/public/stats`);
    assert.equal(stats.status, 200);

    // /internal/group/:id/files routes to GroupAgent (not 401/403/404)
    const groupFilesRes = await internalHttpFetch(`http://127.0.0.1:${app.port}/internal/group/10001/files`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sharedEnv.CONNECTOR_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.notEqual(groupFilesRes.status, 404);
    assert.notEqual(groupFilesRes.status, 403);
    assert.notEqual(groupFilesRes.status, 401);

    // /internal/* rejects proxy-annotated requests (403)
    const internalProxied = await internalHttpFetch(`http://127.0.0.1:${app.port}/internal/reports/trigger`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sharedEnv.CONNECTOR_KEY}`,
        'Content-Type': 'application/json',
        'X-Real-IP': '203.0.113.1',
      },
      body: JSON.stringify({}),
    });
    assert.equal(internalProxied.status, 403);

    // /webhooks/vercel/content and Host: hooks.site.example / reach contentWebhook (401 invalid_signature, not 404)
    const hookDirect = await fetch(`http://127.0.0.1:${app.port}/webhooks/vercel/content`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'deployment.succeeded' }),
    });
    assert.equal(hookDirect.status, 401);
    const hookHostStatus = await new Promise<number>((resolve, reject) => {
      const payload = JSON.stringify({ type: 'deployment.succeeded' });
      const req = http.request({
        host: '127.0.0.1',
        port: app!.port,
        path: '/',
        method: 'POST',
        headers: {
          Host: 'hooks.site.example',
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      }, res => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end(payload);
    });
    assert.equal(hookHostStatus, 401);

    // /internal/reports/trigger accepts CONNECTOR_KEY even when REPORTS_STEP_KEY differs (400 invalid_window, not 401/403)
    const reportViaConn = await internalHttpFetch(`http://127.0.0.1:${app.port}/internal/reports/trigger`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sharedEnv.CONNECTOR_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(reportViaConn.status, 400);
    const reportViaStep = await internalHttpFetch(`http://127.0.0.1:${app.port}/internal/reports/trigger`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sharedEnv.REPORTS_STEP_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(reportViaStep.status, 400);
    const reportDenied = await internalHttpFetch(`http://127.0.0.1:${app.port}/internal/reports/trigger`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer wrong-key',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(reportDenied.status, 401);

    // Connector accepts loopback /act via internalHttpFetch (no sec-fetch-mode; reaches Router -> not 403/401)
    const loopbackAct = await internalHttpFetch(`http://127.0.0.1:${conn.port}/act`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sharedEnv.CONNECTOR_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ id: 'act-loopback', action: 'get_login_info', params: {} }),
    });
    assert.notEqual(loopbackAct.status, 403);
    assert.notEqual(loopbackAct.status, 401);

    // Connector /stats works when router.fetch receives a URL string
    const connStats = await fetch(`http://127.0.0.1:${conn.port}/stats`, {
      headers: { Authorization: `Bearer ${sharedEnv.CONNECTOR_KEY}` },
    });
    assert.equal(connStats.status, 200);
    const connStatsJson = await connStats.json() as { connected?: boolean };
    assert.equal(typeof connStatsJson.connected, 'boolean');

    // Connector rejects /act with x-real-ip edge annotation header (403).
    const deniedAct = await fetch(`http://127.0.0.1:${conn.port}/act`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sharedEnv.CONNECTOR_KEY}`,
        'Content-Type': 'application/json',
        'X-Real-IP': '203.0.113.1',
      },
      body: JSON.stringify({ id: 'act-1', action: 'send_msg', params: {} }),
    });
    assert.equal(deniedAct.status, 403);

    // Connector /media PUT + GET round-trip
    const mediaPut = await fetch(`http://127.0.0.1:${conn.port}/media`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${sharedEnv.CONNECTOR_KEY}`,
        'Content-Type': 'application/octet-stream',
        'X-QQBot-Media-Kind': 'groupImage',
        'X-QQBot-Media-Scope': '10001',
      },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    assert.equal(mediaPut.status, 201);
    const putBody = await mediaPut.json() as { r2Key: string; sha256: string; size: number };
    assert.ok(putBody.r2Key.includes(putBody.sha256));

    const mediaGet = await fetch(`http://127.0.0.1:${conn.port}/media`, {
      headers: {
        Authorization: `Bearer ${sharedEnv.CONNECTOR_KEY}`,
        'X-QQBot-Media-Key': putBody.r2Key,
        'X-QQBot-Media-Scope-Kind': 'group',
        'X-QQBot-Media-Scope': '10001',
      },
    });
    assert.equal(mediaGet.status, 200);
    assert.equal(mediaGet.headers.get('x-qqbot-media-sha256'), putBody.sha256);
    assert.deepEqual(new Uint8Array(await mediaGet.arrayBuffer()), new Uint8Array([1, 2, 3, 4]));

    // WebSocket /connect handles hello -> welcome and protocol PING -> PONG (no malformed frames)
    const ws = new WebSocket(`ws://127.0.0.1:${conn.port}/connect?version=test`, {
      headers: { Authorization: `Bearer ${sharedEnv.CONNECTOR_KEY}` },
    } as never);
    const messages: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`WS handshake timed out; seen=${JSON.stringify(messages)}`)), 3000);
      ws.addEventListener('open', () => {
        ws.send('{"type":"ping"}');
        ws.send(JSON.stringify({ type: 'hello', version: 1, env: 'staging', connectorId: 'c-test', selfId: 123456, napcat: true }));
      });
      ws.addEventListener('message', ev => {
        messages.push(String(ev.data));
        if (messages.some(m => m === '{"type":"pong"}') && messages.some(m => m.includes('"welcome"'))) {
          clearTimeout(timeout);
          resolve();
        }
      });
      ws.addEventListener('error', err => {
        clearTimeout(timeout);
        reject(err);
      });
    });
    const postPingStats = await (await fetch(`http://127.0.0.1:${conn.port}/stats`, {
      headers: { Authorization: `Bearer ${sharedEnv.CONNECTOR_KEY}` },
    })).json() as { days?: Record<string, Record<string, number>> };
    const totalMalformed = Object.values(postPingStats.days ?? {}).reduce((sum, d) => sum + (d.malformed ?? 0), 0);
    assert.equal(totalMalformed, 0);
    ws.close();
    assert.ok(messages.some(m => m.includes('"welcome"')));
    assert.ok(messages.includes('{"type":"pong"}'));
  } finally {
    await app?.close();
    await conn?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
