import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { GROUP_CORPUS_TABLE } from '../entries/corpus-table.js';

const PROTECTED_FILE_PREFIXES = ['file:cloud-site/', 'file:site/'] as const;

export interface CorpusSyncOptions {
  now?: () => number;
}

export interface CorpusSyncResult {
  corpusDir: string;
  skippedMissing: boolean;
  inserted: number;
  updated: number;
  deleted: number;
  skipped: number;
  total: number;
}

interface PendingUpsert {
  key: string;
  value: string;
  hash: string;
}

function isProtectedFileKey(key: string): boolean {
  return PROTECTED_FILE_PREFIXES.some(prefix => key.startsWith(prefix));
}

function collectMarkdownFiles(dir: string, root: string, out: string[]): void {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectMarkdownFiles(fullPath, root, out);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      const relPosix = path.relative(root, fullPath).split(path.sep).join('/');
      out.push(relPosix);
    }
  }
}

/**
 * Synchronizes local `.md` files under `corpusDir` into the SQLite `group_corpus` table.
 * Preserves non-`file:` rows (`legacy`, `notes:*`, `public:*`) and dynamic `file:cloud-site/*`
 * / `file:site/*` rows, and skips writes entirely when no rows need changes.
 */
export function syncCorpusDirToSqlite(
  db: DatabaseSync,
  corpusDir: string,
  options: CorpusSyncOptions = {},
): CorpusSyncResult {
  const resolvedDir = path.resolve(corpusDir);
  const dirStat = fs.statSync(resolvedDir, { throwIfNoEntry: false });
  if (!dirStat || !dirStat.isDirectory()) {
    return {
      corpusDir: resolvedDir,
      skippedMissing: true,
      inserted: 0,
      updated: 0,
      deleted: 0,
      skipped: 0,
      total: 0,
    };
  }

  const relFiles: string[] = [];
  collectMarkdownFiles(resolvedDir, resolvedDir, relFiles);
  relFiles.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const existingRows = db
    .prepare(`SELECT key, hash FROM ${GROUP_CORPUS_TABLE} WHERE key GLOB 'file:*'`)
    .all() as Array<{ key: string; hash: string }>;
  const existingHashes = new Map<string, string>(existingRows.map(row => [row.key, row.hash]));

  const localKeys = new Set<string>();
  const toInsert: PendingUpsert[] = [];
  const toUpdate: PendingUpsert[] = [];
  let skipped = 0;

  for (const relPosix of relFiles) {
    const key = `file:${relPosix}`;
    if (isProtectedFileKey(key)) {
      skipped++;
      continue;
    }
    localKeys.add(key);
    const value = fs.readFileSync(path.join(resolvedDir, relPosix), 'utf8');
    const hash = crypto.createHash('sha256').update(value, 'utf8').digest('hex');
    const existingHash = existingHashes.get(key);
    if (existingHash === hash) {
      skipped++;
    } else if (existingHash === undefined) {
      toInsert.push({ key, value, hash });
    } else {
      toUpdate.push({ key, value, hash });
    }
  }

  const toDelete: string[] = [];
  for (const key of existingHashes.keys()) {
    if (key.startsWith('file:') && !isProtectedFileKey(key) && !localKeys.has(key)) {
      toDelete.push(key);
    }
  }

  if (toInsert.length > 0 || toUpdate.length > 0 || toDelete.length > 0) {
    const nowIso = new Date((options.now ?? Date.now)()).toISOString();
    const upsertStmt = db.prepare(
      `INSERT INTO ${GROUP_CORPUS_TABLE} (key, value, hash, updated_at) VALUES (?, ?, ?, ?) ` +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, hash = excluded.hash, updated_at = excluded.updated_at',
    );
    const deleteStmt = db.prepare(`DELETE FROM ${GROUP_CORPUS_TABLE} WHERE key = ?`);

    db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of toInsert) {
        upsertStmt.run(item.key, item.value, item.hash, nowIso);
      }
      for (const item of toUpdate) {
        upsertStmt.run(item.key, item.value, item.hash, nowIso);
      }
      for (const key of toDelete) {
        deleteStmt.run(key);
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  return {
    corpusDir: resolvedDir,
    skippedMissing: false,
    inserted: toInsert.length,
    updated: toUpdate.length,
    deleted: toDelete.length,
    skipped,
    total: relFiles.length,
  };
}
