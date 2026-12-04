import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { syncStaticCorpus } from '../src/server/corpus-sync.ts';
import { mkTmp } from './tmp-dir.ts';

test('static corpus sync updates changed files, skips unchanged files and preserves dynamic entries', async () => {
  const dir = mkTmp('corpus-sync-');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(await fs.promises.readFile(new URL('../gateway/migrations/0030_group_corpus.sql', import.meta.url), 'utf8'));
    const insert = db.prepare('INSERT INTO group_corpus VALUES (?, ?, ?, ?)');
    for (const key of ['file:cloud-site/post.md', 'file:site/note.md', 'legacy', 'notes:1', 'public:1', 'file:removed.md']) {
      insert.run(key, 'cached', '0'.repeat(64), 'old');
    }
    fs.mkdirSync(path.join(dir, 'nested'));
    fs.mkdirSync(path.join(dir, 'site'));
    fs.writeFileSync(path.join(dir, 'about.md'), 'first');
    fs.writeFileSync(path.join(dir, 'nested', 'topic.md'), 'nested');
    fs.writeFileSync(path.join(dir, 'ignore.txt'), 'ignored');
    fs.writeFileSync(path.join(dir, 'site', 'note.md'), 'do not overwrite');
    syncStaticCorpus(db, dir);
    const get = (key: string) => db.prepare('SELECT * FROM group_corpus WHERE key = ?').get(key);
    assert.equal(get('file:about.md')!.value, 'first');
    assert.equal(get('file:nested/topic.md')!.value, 'nested');
    assert.equal(get('file:ignore.txt'), undefined);
    assert.equal(get('file:removed.md'), undefined);
    assert.equal(get('file:about.md')!.hash, crypto.createHash('sha256').update('first').digest('hex'));
    const changes = () => Number(db.prepare('SELECT total_changes() AS n').get()!.n);
    const before = changes();
    syncStaticCorpus(db, dir);
    assert.equal(changes(), before, 'unchanged hashes do not write rows');
    fs.writeFileSync(path.join(dir, 'about.md'), 'second');
    fs.unlinkSync(path.join(dir, 'nested', 'topic.md'));
    syncStaticCorpus(db, dir);
    assert.equal(changes(), before + 2);
    assert.equal(get('file:about.md')!.value, 'second');
    assert.equal(get('file:nested/topic.md'), undefined);
    for (const key of ['file:cloud-site/post.md', 'file:site/note.md', 'legacy', 'notes:1', 'public:1']) {
      assert.equal(get(key)!.value, 'cached');
      assert.equal(get(key)!.updated_at, 'old');
    }
    const after = changes();
    syncStaticCorpus(db, path.join(dir, 'absent'));
    assert.equal(changes(), after);
    assert.equal(get('file:about.md')!.value, 'second');
  } finally {
    db.close();
  }
});
