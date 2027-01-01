import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { syncCorpusDirToSqlite } from '../src/server/corpus-sync.js';
import { applyMigrations, openNodeSqlite } from '../src/server/sqlite.js';

const MIGRATIONS_DIR = path.join(process.cwd(), 'gateway/migrations');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

interface CorpusRow {
  key: string;
  value: string;
  hash: string;
  updated_at: string;
}

function readAllCorpusRows(db: ReturnType<typeof openNodeSqlite>): Map<string, CorpusRow> {
  const rows = db.prepare('SELECT key, value, hash, updated_at FROM group_corpus ORDER BY key').all() as unknown as CorpusRow[];
  return new Map(rows.map(row => [row.key, row]));
}

test('syncCorpusDirToSqlite: initial insert, nested subdirs, non-md skip, update, idempotency, and stale delete', () => {
  const root = makeTempDir('qqbot-corpus-sync-');
  const corpusDir = path.join(root, 'corpus');
  const dbPath = path.join(root, 'db.sqlite');
  fs.mkdirSync(path.join(corpusDir, 'user-notes'), { recursive: true });
  fs.writeFileSync(path.join(corpusDir, 'about-bot.md'), '# About Bot\n\nInitial content.\n', 'utf8');
  fs.writeFileSync(path.join(corpusDir, 'user-notes', 'guide.md'), '# Guide\n\nNested markdown.\n', 'utf8');
  fs.writeFileSync(path.join(corpusDir, 'user-notes', '.gitkeep'), '', 'utf8');
  fs.writeFileSync(path.join(corpusDir, 'notes.txt'), 'ignored plain text', 'utf8');

  const db = openNodeSqlite(dbPath);
  try {
    applyMigrations(db, MIGRATIONS_DIR);

    const t1 = Date.parse('2026-10-20T01:00:00.000Z');
    const first = syncCorpusDirToSqlite(db, corpusDir, { now: () => t1 });
    assert.deepEqual(first, {
      corpusDir: path.resolve(corpusDir),
      skippedMissing: false,
      inserted: 2,
      updated: 0,
      deleted: 0,
      skipped: 0,
      total: 2,
    });

    const rowsAfterInsert = readAllCorpusRows(db);
    assert.deepEqual([...rowsAfterInsert.keys()], ['file:about-bot.md', 'file:user-notes/guide.md']);

    const botRow = rowsAfterInsert.get('file:about-bot.md')!;
    assert.equal(botRow.value, '# About Bot\n\nInitial content.\n');
    assert.equal(botRow.hash, sha256('# About Bot\n\nInitial content.\n'));
    assert.match(botRow.hash, /^[0-9a-f]{64}$/);
    assert.equal(botRow.updated_at, '2026-10-20T01:00:00.000Z');

    const guideRow = rowsAfterInsert.get('file:user-notes/guide.md')!;
    assert.equal(guideRow.value, '# Guide\n\nNested markdown.\n');
    assert.equal(guideRow.hash, sha256('# Guide\n\nNested markdown.\n'));
    assert.equal(guideRow.updated_at, '2026-10-20T01:00:00.000Z');

    // Second run with no changes: zero writes, updated_at preserved.
    const t2 = Date.parse('2026-10-20T02:00:00.000Z');
    const idempotent = syncCorpusDirToSqlite(db, corpusDir, { now: () => t2 });
    assert.deepEqual(idempotent, {
      corpusDir: path.resolve(corpusDir),
      skippedMissing: false,
      inserted: 0,
      updated: 0,
      deleted: 0,
      skipped: 2,
      total: 2,
    });
    const rowsAfterIdempotent = readAllCorpusRows(db);
    assert.equal(rowsAfterIdempotent.get('file:about-bot.md')?.updated_at, '2026-10-20T01:00:00.000Z');
    assert.equal(rowsAfterIdempotent.get('file:user-notes/guide.md')?.updated_at, '2026-10-20T01:00:00.000Z');

    // Modify one file, remove the other.
    const updatedBody = '# About Bot\n\nUpdated content.\n';
    fs.writeFileSync(path.join(corpusDir, 'about-bot.md'), updatedBody, 'utf8');
    fs.rmSync(path.join(corpusDir, 'user-notes', 'guide.md'));

    const t3 = Date.parse('2026-10-20T03:00:00.000Z');
    const third = syncCorpusDirToSqlite(db, corpusDir, { now: () => t3 });
    assert.deepEqual(third, {
      corpusDir: path.resolve(corpusDir),
      skippedMissing: false,
      inserted: 0,
      updated: 1,
      deleted: 1,
      skipped: 0,
      total: 1,
    });

    const rowsAfterModify = readAllCorpusRows(db);
    assert.deepEqual([...rowsAfterModify.keys()], ['file:about-bot.md']);
    assert.equal(rowsAfterModify.get('file:about-bot.md')?.value, updatedBody);
    assert.equal(rowsAfterModify.get('file:about-bot.md')?.hash, sha256(updatedBody));
    assert.equal(rowsAfterModify.get('file:about-bot.md')?.updated_at, '2026-10-20T03:00:00.000Z');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('syncCorpusDirToSqlite: preserves dynamic file:cloud-site/*, file:site/*, legacy, notes:*, public:* rows', () => {
  const root = makeTempDir('qqbot-corpus-preserve-');
  const corpusDir = path.join(root, 'corpus');
  const dbPath = path.join(root, 'db.sqlite');
  fs.mkdirSync(path.join(corpusDir, 'cloud-site'), { recursive: true });
  fs.mkdirSync(path.join(corpusDir, 'site'), { recursive: true });
  // Even if local files exist under protected prefixes, they must not overwrite protected DB rows.
  fs.writeFileSync(path.join(corpusDir, 'cloud-site', 'blog-test.md'), 'local-override-attempt', 'utf8');
  fs.writeFileSync(path.join(corpusDir, 'site', 'me-blog-old.md'), 'local-site-attempt', 'utf8');

  const db = openNodeSqlite(dbPath);
  try {
    applyMigrations(db, MIGRATIONS_DIR);
    const insert = db.prepare('INSERT INTO group_corpus (key, value, hash, updated_at) VALUES (?, ?, ?, ?)');
    const stamp = '2026-10-19T00:00:00.000Z';
    const protectedEntries: Array<[string, string]> = [
      ['file:cloud-site/blog-test.md', '# Cloud Blog'],
      ['file:site/me-blog-old.md', '# Site Blog'],
      ['legacy', '10001'],
      ['notes:123456', '["note1"]'],
      ['public:123456', '1'],
      ['file:stale-local.md', 'should be deleted'],
    ];
    for (const [key, val] of protectedEntries) {
      insert.run(key, val, sha256(val), stamp);
    }

    const res = syncCorpusDirToSqlite(db, corpusDir);
    assert.equal(res.inserted, 0);
    assert.equal(res.updated, 0);
    assert.equal(res.deleted, 1);

    // Clear corpusDir completely and sync again: protected rows still survive.
    fs.rmSync(path.join(corpusDir, 'cloud-site'), { recursive: true, force: true });
    fs.rmSync(path.join(corpusDir, 'site'), { recursive: true, force: true });
    const resEmpty = syncCorpusDirToSqlite(db, corpusDir);
    assert.deepEqual(resEmpty, {
      corpusDir: path.resolve(corpusDir),
      skippedMissing: false,
      inserted: 0,
      updated: 0,
      deleted: 0,
      skipped: 0,
      total: 0,
    });

    const rows = readAllCorpusRows(db);
    assert.deepEqual([...rows.keys()], [
      'file:cloud-site/blog-test.md',
      'file:site/me-blog-old.md',
      'legacy',
      'notes:123456',
      'public:123456',
    ]);
    assert.equal(rows.get('file:cloud-site/blog-test.md')?.value, '# Cloud Blog');
    assert.equal(rows.get('file:site/me-blog-old.md')?.value, '# Site Blog');
    assert.equal(rows.get('legacy')?.value, '10001');
    assert.equal(rows.get('notes:123456')?.value, '["note1"]');
    assert.equal(rows.get('public:123456')?.value, '1');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('syncCorpusDirToSqlite: missing corpusDir skips safely without deleting existing rows', () => {
  const root = makeTempDir('qqbot-corpus-missing-');
  const dbPath = path.join(root, 'db.sqlite');
  const missingDir = path.join(root, 'does-not-exist');

  const db = openNodeSqlite(dbPath);
  try {
    applyMigrations(db, MIGRATIONS_DIR);
    const val = '# Existing';
    db.prepare('INSERT INTO group_corpus (key, value, hash, updated_at) VALUES (?, ?, ?, ?)').run(
      'file:about-bot.md',
      val,
      sha256(val),
      '2026-10-19T00:00:00.000Z',
    );

    const res = syncCorpusDirToSqlite(db, missingDir);
    assert.deepEqual(res, {
      corpusDir: path.resolve(missingDir),
      skippedMissing: true,
      inserted: 0,
      updated: 0,
      deleted: 0,
      skipped: 0,
      total: 0,
    });

    const rows = readAllCorpusRows(db);
    assert.deepEqual([...rows.keys()], ['file:about-bot.md']);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('syncCorpusDirToSqlite: skips symlinks to files and directories', t => {
  const root = makeTempDir('qqbot-corpus-symlink-');
  const corpusDir = path.join(root, 'corpus');
  const outsideDir = path.join(root, 'outside');
  const dbPath = path.join(root, 'db.sqlite');
  fs.mkdirSync(corpusDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(corpusDir, 'real.md'), '# Real\n', 'utf8');
  fs.writeFileSync(path.join(outsideDir, 'secret.md'), '# Secret\n', 'utf8');

  try {
    fs.symlinkSync(path.join(outsideDir, 'secret.md'), path.join(corpusDir, 'link.md'), 'file');
    fs.symlinkSync(outsideDir, path.join(corpusDir, 'linked-dir'), 'dir');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES') {
      fs.rmSync(root, { recursive: true, force: true });
      t.skip(`symlink creation requires elevated privileges on this host (${code})`);
      return;
    }
    throw error;
  }

  const db = openNodeSqlite(dbPath);
  try {
    applyMigrations(db, MIGRATIONS_DIR);
    const res = syncCorpusDirToSqlite(db, corpusDir);
    assert.equal(res.inserted, 1);
    assert.equal(res.total, 1);
    const rows = readAllCorpusRows(db);
    assert.deepEqual([...rows.keys()], ['file:real.md']);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
