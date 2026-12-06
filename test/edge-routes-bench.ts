// Times the Worker's dashboard route groups at the staging size (#335), on synthetic rows.
// `tsx test/edge-routes-bench.ts [out.json]` prints one line per endpoint: D1 statements, rows
// returned, rows scanned without an index, and wall time cold (first request in a fresh isolate
// cache) and warm (median of five, after the isolate has also served a list). With an output path it also writes every body,
// so two versions of the routes can be compared byte for byte.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { mkTmp } from './tmp-dir.ts';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// test/edge-routes.ts imports this file after setting up its own directories.
if (!process.env.QQBOT_CONFIG_DIR) {
  const root = mkTmp('qq-edge-bench-');
  process.env.QQBOT_CONFIG_DIR = path.join(root, 'config');
  process.env.QQBOT_DASHBOARD_DATA_DIR = path.join(root, 'dashboard');
  fs.mkdirSync(process.env.QQBOT_CONFIG_DIR, { recursive: true });
}

const { fakeD1 } = await import('./fake-d1.js');
const { countingD1, seedProjection } = await import('./projection-fixture.js');
const { clearPublicReads } = await import('../gateway/worker/route-table.js');
const worker = (await import('../gateway/worker/index.js')).default;
// Absent before #335's cache; the bench also runs against older routes to get the "before" numbers.
const projection = await import('../gateway/worker/projection-cache.js').catch(() => ({})) as { clearProjectionCache?: () => void };

export const HOST = 'dash.example';
const TOKEN = 'cd'.repeat(32);

export function benchDatabase() {
  const raw = new DatabaseSync(':memory:');
  for (const file of fs.readdirSync('gateway/migrations').filter(name => name.endsWith('.sql')).sort()) raw.exec(fs.readFileSync(path.join('gateway/migrations', file), 'utf8'));
  const seeded = seedProjection(raw);
  raw.prepare('INSERT INTO admin_sessions(token_hash, expires_at) VALUES (?, ?)').run(createHash('sha256').update(TOKEN).digest('hex'), '2099-01-01T00:00:00.000Z');
  return { raw, seeded };
}

export function endpoints(seeded: ReturnType<typeof seedProjection>): [string, string][] {
  const q = seeded.questionIds[400];
  const s = seeded.standaloneIds[10];
  return [
    ['meta', '/api/public/meta'],
    ['qa list', '/api/public/conversations?page=1&pageSize=20&view=qa'],
    ['qa list p3 search', '/api/public/conversations?page=3&pageSize=20&view=qa&q=%E7%BC%93%E5%AD%98'],
    ['qa list other', '/api/public/conversations?page=1&pageSize=20&view=other'],
    ['qa list topic+speaker', `/api/public/conversations?view=qa&topic=${seeded.topics[1]}&page=1&pageSize=20`],
    ['qa list entry=yes', '/api/public/conversations?view=qa&entry=yes&page=1&pageSize=20'],
    ['qa detail by id', `/api/public/conversations?id=${q}`],
    ['qa detail by code', `/api/public/conversations?id=${seeded.codes.get(q)}`],
    ['standalone detail', `/api/public/conversations?id=${s}`],
    ['qa detail missing', '/api/public/conversations?id=ffffffff'],
    ['messages', '/api/public/messages?page=1&pageSize=20'],
    ['messages ids', `/api/public/messages?ids=${seeded.questionIds[3]},${seeded.questionIds[5]}`],
    ['stats', '/api/public/stats'],
    ['knowledge', '/api/public/knowledge?page=1&pageSize=15'],
    ['knowledge search', '/api/public/knowledge?page=1&pageSize=15&q=%E6%A8%A1%E5%9E%8B'],
    ['knowledge by id', `/api/public/knowledge?id=${seeded.knowledgeIds[7]}`],
    ['reports', '/api/public/reports?page=1&pageSize=1&kind=weekly'],
    ['entries', '/api/public/entries?page=1&pageSize=4'],
    ['entry by id', `/api/public/entries?id=${seeded.entryIds[1]}`],
    ['topics', '/api/public/topics'],
    ['entry-stats', '/api/public/entry-stats'],
    ['admin public-review', '/api/public-review'],
    ['admin conversations', '/api/conversations'],
    ['admin automation', '/api/automation'],
    ['admin messages', '/api/messages?page=1&pageSize=20'],
    ['admin messages ids', `/api/messages?ids=${seeded.questionIds[3]}`],
    ['admin knowledge', '/api/knowledge?page=1&pageSize=20'],
    ['admin stats', '/api/stats'],
    ['admin meta', '/api/meta'],
    ['admin topics', '/api/topics'],
    ['admin topic items', `/api/topics/items?topic=${seeded.topics[1]}&sub=`],
  ];
}

const PRIME = ['/api/public/conversations?page=1&pageSize=1&view=qa', '/api/public/entries?page=1&pageSize=1'];

export interface Measure { name: string; path: string; status: number; body: string; cold: { ms: number; queries: number; rowsReturned: number; rowsScanned: number }; warm: { ms: number; queries: number; rowsReturned: number; rowsScanned: number } }

export async function measure(raw: DatabaseSync, name: string, pathname: string, rounds = 5): Promise<Measure> {
  const { db, counter } = countingD1(fakeD1(raw), raw);
  const env = { DB: db, ALLOWED_HOSTS: HOST, EDGE_ROUTES: 'public-entries,public-projection,admin-entries,admin-content,admin-session,admin-topics' };
  const once = async (target = pathname) => {
    clearPublicReads();
    counter.reset();
    const start = performance.now();
    const res = await worker.fetch(new Request(`https://${HOST}${target}`, { headers: { 'x-real-ip': '203.0.113.10', cookie: `qb_dash=${TOKEN}` } }), env);
    const body = await res.text();
    return { status: res.status, body, stat: { ms: performance.now() - start, queries: counter.queries, rowsReturned: counter.rowsReturned, rowsScanned: counter.rowsScanned } };
  };
  projection.clearProjectionCache?.();
  const first = await once();
  // Steady state: this isolate has also served a list, so the whole projection is cached.
  for (const prime of PRIME) await once(prime);
  const warm = [];
  for (let i = 0; i < rounds; i++) warm.push((await once()).stat);
  warm.sort((a, b) => a.ms - b.ms);
  return { name, path: pathname, status: first.status, body: first.body, cold: first.stat, warm: warm[Math.floor(warm.length / 2)] };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { raw, seeded } = benchDatabase();
  const out: Measure[] = [];
  for (const [name, pathname] of endpoints(seeded)) out.push(await measure(raw, name, pathname));
  const pad = (s: string | number, n: number) => String(s).padStart(n);
  console.log(`${'endpoint'.padEnd(22)} status | cold: ms  stmts  rows  scanned | warm: ms  stmts  rows  scanned`);
  for (const m of out) {
    console.log(`${m.name.padEnd(22)} ${pad(m.status, 6)} | ${pad(m.cold.ms.toFixed(1), 8)} ${pad(m.cold.queries, 6)} ${pad(m.cold.rowsReturned, 5)} ${pad(m.cold.rowsScanned, 8)} | ${pad(m.warm.ms.toFixed(1), 8)} ${pad(m.warm.queries, 6)} ${pad(m.warm.rowsReturned, 5)} ${pad(m.warm.rowsScanned, 8)}`);
  }
  if (process.argv[2]) fs.writeFileSync(process.argv[2], JSON.stringify(out.map(m => ({ name: m.name, path: m.path, status: m.status, body: m.body })), null, 1));
}
