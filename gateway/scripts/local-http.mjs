// Pure Node 24 + node:sqlite + node:http loopback harness for gateway integration checks
// (check-mcp-http.mjs, check-copilotkit-http.mjs, and test/public-discussions.test.js).
// Zero wrangler/workerd invocation and zero external dependencies beyond Node 24 built-ins.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOADER_URL = new URL('./local-http-loader.mjs', import.meta.url).href;
const RUNNER_PATH = fileURLToPath(import.meta.url);
const BODYLESS_METHODS = new Set(['GET', 'HEAD']);

/** Applies all `*.sql` files in `migrationsDir` in filename order onto `db` and records them in `d1_migrations`. */
export async function applyGatewayMigrations(db, migrationsDir = path.join(root, 'migrations')) {
  db.exec('CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);');
  const existing = new Set(db.prepare('SELECT name FROM d1_migrations').all().map((row) => row.name));
  const files = (await fs.promises.readdir(migrationsDir)).filter((name) => name.endsWith('.sql')).sort();
  const insert = db.prepare('INSERT INTO d1_migrations (name) VALUES (?)');
  const applied = [];
  for (const name of files) {
    if (existing.has(name)) continue;
    const sql = await fs.promises.readFile(path.join(migrationsDir, name), 'utf8');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(sql);
      insert.run(name);
      db.exec('COMMIT');
      applied.push(name);
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw new Error(`migration ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { applied, total: files.length };
}

function checkedValues(values) {
  for (const v of values) {
    const ok = v === null || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));
    if (!ok) throw new TypeError(`sql bind: unsupported value of type ${v === undefined ? 'undefined' : typeof v}`);
  }
  return values;
}

class LocalD1Statement {
  constructor(db, sql, values = []) {
    this.db = db;
    this.sql = sql;
    this.values = values;
  }
  bind(...values) { return new LocalD1Statement(this.db, this.sql, checkedValues(values)); }
  async first() {
    const row = this.db.prepare(this.sql).get(...this.values);
    return row ? { ...row } : null;
  }
  async all() {
    const rows = this.db.prepare(this.sql).all(...this.values);
    return { results: rows.map((row) => ({ ...row })) };
  }
  async run() { return this.runNow(); }
  runNow() {
    const info = this.db.prepare(this.sql).run(...this.values);
    return { meta: { changes: Number(info.changes) } };
  }
}

/** Exposes a Node 24 `DatabaseSync` instance with the D1 binding shape (`prepare`, `batch`). */
export function createNodeD1(db) {
  return {
    prepare: (sql) => new LocalD1Statement(db, sql),
    async batch(statements) {
      const own = statements.map((s) => {
        if (!(s instanceof LocalD1Statement)) throw new TypeError('d1 batch: foreign statement');
        return s;
      });
      db.exec('BEGIN IMMEDIATE');
      try {
        const out = own.map((s) => s.runNow());
        db.exec('COMMIT');
        return out;
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    },
  };
}

function createMemoryRateLimiter(maxRequests, periodSeconds = 60) {
  const buckets = new Map();
  return {
    async limit({ key }) {
      const now = Date.now();
      const windowMs = periodSeconds * 1000;
      const entry = buckets.get(key);
      if (!entry || entry.resetAt <= now) {
        buckets.set(key, { count: 1, resetAt: now + windowMs });
        return { success: true };
      }
      if (entry.count >= maxRequests) return { success: false };
      entry.count += 1;
      return { success: true };
    },
  };
}

function toWebRequest(req) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  const host = headers.get('host') || '127.0.0.1';
  const url = `http://${host}${req.url || '/'}`;
  const method = (req.method || 'GET').toUpperCase();
  if (BODYLESS_METHODS.has(method)) {
    return new Request(url, { method, headers });
  }
  const body = Readable.toWeb(req);
  return new Request(url, { method, headers, body, duplex: 'half' });
}

async function writeWebResponse(webRes, res) {
  if (res.destroyed || res.writableEnded) {
    await webRes.body?.cancel().catch(() => {});
    return;
  }
  const setCookies = typeof webRes.headers.getSetCookie === 'function' ? webRes.headers.getSetCookie() : [];
  const headerEntries = {};
  for (const [key, value] of webRes.headers.entries()) {
    if (key.toLowerCase() === 'set-cookie') continue;
    headerEntries[key] = value;
  }
  if (setCookies.length) headerEntries['set-cookie'] = setCookies;
  res.writeHead(webRes.status, webRes.statusText, headerEntries);
  if ((webRes.headers.get('content-type') || '').includes('text/event-stream')) {
    res.flushHeaders?.();
  }
  if (!webRes.body) {
    res.end();
    return;
  }
  const reader = webRes.body.getReader();
  const cancelOnClose = () => { reader.cancel().catch(() => {}); };
  res.once('close', cancelOnClose);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (res.destroyed || res.writableEnded) {
        await reader.cancel().catch(() => {});
        break;
      }
      const ok = res.write(value);
      if (!ok) await new Promise((resolve) => res.once('drain', resolve));
    }
    if (!res.destroyed && !res.writableEnded) res.end();
  } finally {
    res.removeListener('close', cancelOnClose);
  }
}

function scratchDir(prefix) {
  const base = process.env.RUNNER_TEMP && fs.existsSync(process.env.RUNNER_TEMP) ? process.env.RUNNER_TEMP : os.tmpdir();
  return fs.mkdtempSync(path.join(base, prefix));
}

/**
 * Spawns an isolated Node 24 HTTP server running a gateway Worker-shaped entry against an in-memory
 * `node:sqlite` database pre-migrated with `gateway/migrations/*.sql` and optional `seed` SQL.
 */
export async function startLocalHttpServer({
  name = 'gateway-local-http',
  entry,
  vars = {},
  minuteLimit = 60,
  seed = '',
  port = 0,
  onStdout,
} = {}) {
  const tmpDir = scratchDir(`${name}-`);
  const entryPath = path.join(tmpDir, 'entry.mjs');
  const configPath = path.join(tmpDir, 'config.json');
  await fs.promises.writeFile(entryPath, entry, 'utf8');
  await fs.promises.writeFile(configPath, JSON.stringify({ entryPath, vars, minuteLimit, seed, port }), 'utf8');

  const child = spawn(
    process.execPath,
    ['--no-warnings', '--experimental-transform-types', '--import', LOADER_URL, RUNNER_PATH, '--serve', configPath],
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let log = '';
  let exited = false;
  child.on('exit', () => { exited = true; });

  const base = await new Promise((resolve, reject) => {
    let settled = false;
    let buf = '';
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`local HTTP server ${name} timed out waiting for READY:\n${log}`));
      }
    }, 30_000);
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    child.stdout.on('data', (chunk) => {
      const text = String(chunk);
      log += text;
      onStdout?.(text);
      buf += text;
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const match = /^READY (http:\/\/127\.0\.0\.1:\d+)$/.exec(line.trim());
        if (match) finish(null, match[1]);
      }
    });
    child.stderr.on('data', (chunk) => { log += String(chunk); });
    child.on('error', (err) => finish(err));
    child.on('exit', (code, signal) => {
      finish(new Error(`local HTTP server ${name} exited before READY (code=${code}, signal=${signal}):\n${log}`));
    });
  }).catch(async (err) => {
    try { child.kill('SIGKILL'); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  });

  const stop = async () => {
    if (!exited) {
      await new Promise((resolve) => {
        const killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          resolve();
        }, 5_000);
        child.once('exit', () => { clearTimeout(killTimer); resolve(); });
        try { child.kill('SIGTERM'); } catch { clearTimeout(killTimer); resolve(); }
      });
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return { base, stop };
}

async function runServeMode(configPath) {
  const config = JSON.parse(await fs.promises.readFile(configPath, 'utf8'));
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  await applyGatewayMigrations(db);
  if (config.seed && config.seed.trim()) {
    db.exec(config.seed);
  }
  const mod = await import(pathToFileURL(config.entryPath).href);
  const handler = mod.default ?? mod;
  const env = {
    ...config.vars,
    DB: createNodeD1(db),
    AUTH_LIMIT: createMemoryRateLimiter(20, 60),
    SEARCH_LIMIT: createMemoryRateLimiter(30, 60),
    MCP_LIMIT: createMemoryRateLimiter(config.minuteLimit ?? 60, 60),
  };
  const pending = new Set();
  const ctx = {
    waitUntil(promise) {
      const tracked = Promise.resolve(promise).catch(() => {}).finally(() => { pending.delete(tracked); });
      pending.add(tracked);
    },
  };
  const server = http.createServer(async (req, res) => {
    try {
      const webReq = toWebRequest(req);
      const webRes = await handler.fetch(webReq, env, ctx);
      await writeWebResponse(webRes, res);
    } catch (error) {
      console.error(error);
      if (!res.headersSent && !res.destroyed && !res.writableEnded) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('internal server error');
      } else if (!res.destroyed && !res.writableEnded) {
        res.destroy();
      }
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port || 0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;
  process.stdout.write(`READY http://127.0.0.1:${actualPort}\n`);

  const shutdown = async () => {
    await new Promise((resolve) => server.close(() => resolve()));
    await Promise.allSettled([...pending]);
    db.close();
    process.exit(0);
  };
  process.once('SIGTERM', () => { void shutdown(); });
  process.once('SIGINT', () => { void shutdown(); });
}

if (process.argv[1] && path.resolve(process.argv[1]) === RUNNER_PATH && process.argv[2] === '--serve' && process.argv[3]) {
  await runServeMode(process.argv[3]);
}
