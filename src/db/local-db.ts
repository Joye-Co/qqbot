import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { d1Sql, nodeD1, type D1Like, type SqlDb } from './sql.js';
import { openNodeSqlite } from '../server/sqlite.js';

export type SqliteEnv = 'staging' | 'production';

export const DEFAULT_SQLITE_PATHS: Record<SqliteEnv, string> = {
  production: '/srv/qqbot/prod/db/qqbot.sqlite',
  staging: '/srv/qqbot/staging/db/qqbot.sqlite',
};

export interface ResolveSqlitePathOptions {
  db?: string;
  env?: SqliteEnv;
  dataDir?: string;
  processEnv?: NodeJS.ProcessEnv;
}

/**
 * Resolves the local SQLite database path for self-hosted VPS ops scripts.
 * Precedence: explicit `--db` > explicit `dataDir` > `QQBOT_SQLITE_PATH` > `QQBOT_DATA_DIR/db/qqbot.sqlite`
 * > default `/srv/qqbot/<prod|staging>/db/qqbot.sqlite`.
 */
export function resolveSqlitePath(opts: ResolveSqlitePathOptions = {}): string {
  const explicitDb = opts.db?.trim();
  if (explicitDb) return explicitDb === ':memory:' || explicitDb.startsWith('file:') ? explicitDb : path.resolve(explicitDb);

  const explicitDataDir = opts.dataDir?.trim();
  if (explicitDataDir) return path.resolve(explicitDataDir, 'db', 'qqbot.sqlite');

  const envVars = opts.processEnv ?? process.env;
  const envSqlitePath = envVars.QQBOT_SQLITE_PATH?.trim();
  if (envSqlitePath) return envSqlitePath === ':memory:' || envSqlitePath.startsWith('file:') ? envSqlitePath : path.resolve(envSqlitePath);

  const envDataDir = envVars.QQBOT_DATA_DIR?.trim();
  if (envDataDir) return path.resolve(envDataDir, 'db', 'qqbot.sqlite');

  return DEFAULT_SQLITE_PATHS[opts.env ?? 'staging'];
}

/** Refuses paths that point at a production directory when a staging-only operation is requested. */
export function assertStagingDbPath(dbPath: string): void {
  if (dbPath === ':memory:' || dbPath.startsWith('file:')) return;
  const normalized = path.resolve(dbPath).replaceAll('\\', '/');
  if (/(?:^|\/)(?:prod|production)(?:\/|$)/i.test(normalized) && !/(?:^|\/)staging(?:\/|$)/i.test(normalized)) {
    throw new Error(`只允许写入 staging SQLite，已拒绝疑似生产库路径：${dbPath}`);
  }
}

/** Refuses paths that point at a staging directory when a production operation is requested. */
export function assertProductionDbPath(dbPath: string): void {
  if (dbPath === ':memory:' || dbPath.startsWith('file:')) return;
  const normalized = path.resolve(dbPath).replaceAll('\\', '/');
  if (/(?:^|\/)staging(?:\/|$)/i.test(normalized)) {
    throw new Error(`只允许操作生产 SQLite，已拒绝 staging 库路径：${dbPath}`);
  }
}

export interface LocalSqlDb {
  sql: SqlDb;
  d1: D1Like;
  raw: DatabaseSync;
  path: string;
  close(): void;
}

/**
 * Opens a local SQLite database for ops/eval scripts, exposing `sql` (`SqlDb`), `d1` (`D1Like`),
 * `raw` (`DatabaseSync`), and `close()`. Refuses missing files unless `create: true` is set.
 */
export function openLocalSqlDb(
  dbPath: string,
  opts: { readOnly?: boolean; create?: boolean } = {},
): LocalSqlDb {
  const isSpecial = dbPath === ':memory:' || dbPath.startsWith('file:');
  const resolved = isSpecial ? dbPath : path.resolve(dbPath);
  if (!isSpecial && !opts.create && !fs.existsSync(resolved)) {
    throw new Error(`SQLite 数据库文件不存在：${resolved}`);
  }
  let raw: DatabaseSync;
  if (opts.readOnly) {
    raw = new DatabaseSync(resolved, { readOnly: true, timeout: 5000 });
    raw.exec('PRAGMA busy_timeout=5000; PRAGMA query_only=ON;');
  } else {
    raw = openNodeSqlite(resolved);
  }
  const d1 = nodeD1(raw);
  const sql = d1Sql(d1);
  return {
    sql,
    d1,
    raw,
    path: resolved,
    close() {
      raw.close();
    },
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function mergeJson(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? mergeJson(out[k] as Record<string, unknown>, v) : v;
  }
  return out;
}

/** Reads `config.json` (or `config.example.json` fallback) and merges optional `config.override.json` (matching the repo config layout). */
export function loadRepoConfig(repoRoot = path.resolve(import.meta.dirname, '..', '..')): Record<string, any> {
  const realPath = path.join(repoRoot, 'config.json');
  const examplePath = path.join(repoRoot, 'config.example.json');
  const basePath = fs.existsSync(realPath) ? realPath : (fs.existsSync(examplePath) ? examplePath : '');
  const base = basePath ? (JSON.parse(fs.readFileSync(basePath, 'utf8')) as Record<string, unknown>) : {};
  const overridePath = path.join(repoRoot, 'config.override.json');
  if (!fs.existsSync(overridePath)) return base;
  const override = JSON.parse(fs.readFileSync(overridePath, 'utf8')) as Record<string, unknown>;
  return isPlainObject(override) ? mergeJson(base, override) : base;
}
