import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

const dynamicPath = (relative: string) => relative.startsWith('cloud-site/') || relative.startsWith('site/');

export function syncStaticCorpus(db: DatabaseSync, corpusDir: string): void {
  const files = new Map<string, { value: string; hash: string }>();
  const walk = (dir: string, prefix: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix + entry.name;
      if (entry.isDirectory()) {
        if (!dynamicPath(`${relative}/`)) walk(path.join(dir, entry.name), `${relative}/`);
      } else if (entry.isFile() && relative.endsWith('.md') && !dynamicPath(relative)) {
        const value = fs.readFileSync(path.join(dir, entry.name), 'utf8');
        files.set(`file:${relative}`, { value, hash: crypto.createHash('sha256').update(value).digest('hex') });
      }
    }
  };
  try {
    walk(corpusDir, '');
  } catch (error) {
    // A missing corpus root must not erase the last successfully synchronized copy.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !fs.existsSync(corpusDir)) return;
    throw error;
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = db.prepare("SELECT key, hash FROM group_corpus WHERE key GLOB 'file:?*'").all() as { key: string; hash: string }[];
    const hashes = new Map(existing.map(row => [row.key, row.hash]));
    const upsert = db.prepare(`INSERT INTO group_corpus (key, value, hash, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, hash = excluded.hash, updated_at = excluded.updated_at`);
    const now = new Date().toISOString();
    for (const [key, file] of files) {
      if (hashes.get(key) !== file.hash) upsert.run(key, file.value, file.hash, now);
    }
    const remove = db.prepare('DELETE FROM group_corpus WHERE key = ?');
    for (const { key } of existing) {
      if (!dynamicPath(key.slice(5)) && !files.has(key)) remove.run(key);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
