// `tsx test/reports-list-bench.ts [requests]` (#1434): N requests of the reports list in ONE isolate at the staging size
// on synthetic rows, printing each request's Server-Timing, then p50 per stage and the cache hit rate. A request is a
// hit when the data its load stage needs was already cached in this isolate; the revision never changes between requests.
// Two runs: `warm` (one isolate serves all N) and `cold` (the isolate cache is dropped before every request, as when a
// request lands on a new isolate). Local in-memory SQLite has no D1 round trip, so set LATENCY_MS (default 0) to add a
// fixed delay per D1 statement and model one; the statement count is what carries over to staging. Compare before/after only.
import { benchDatabase, HOST } from './edge-routes-bench.js';
import { fakeD1 } from './fake-d1.js';
import { clearPublicReads } from '../gateway/worker/route-table.js';

const worker = (await import('../gateway/worker/index.js')).default;
const cache = await import('../gateway/worker/projection-cache.js');

const n = Number(process.argv[2] ?? 10);
const { raw } = benchDatabase();
const latency = Number(process.env.LATENCY_MS ?? 0);
const inner = fakeD1(raw);
let statements = 0;
const slow = { prepare: (sql: string) => { statements++; const st = inner.prepare(sql); return latency ? new Proxy(st, { get: (t, k) => ['all', 'first', 'run'].includes(String(k)) ? async (...a: any[]) => { await new Promise(r => setTimeout(r, latency)); return (t as any)[k](...a); } : (t as any)[k] }) : st; }, batch: (...a: any[]) => (inner as any).batch(...a) };
const env = { DB: slow as any, ALLOWED_HOSTS: HOST, EDGE_ROUTES: 'public-entries,public-projection,admin-entries,admin-content,admin-session,admin-topics' };
const pathname = '/api/public/reports?page=1&pageSize=15&kind=weekly';
const mode = process.argv[3] === 'cold' ? 'cold' : 'warm';
console.log(`mode=${mode} latency=${latency}ms/statement`);
cache.clearProjectionCache();
const rows: Record<string, number>[] = [];
let hits = 0;
for (let i = 0; i < n; i++) {
  clearPublicReads();
  if (mode === 'cold') cache.clearProjectionCache();
  const before = statements;
  const res = await worker.fetch(new Request(`https://${HOST}${pathname}`, { headers: { 'x-real-ip': '203.0.113.10' } }), env);
  const timing = res.headers.get('server-timing') ?? '';
  const body = await res.text();
  const t = Object.fromEntries([...timing.matchAll(/(\w+);dur=([\d.]+)/g)].map(m => [m[1], Number(m[2])]));
  // The route reports its own hit/miss when it can; otherwise (older code) a hit is a request that issued no projection load, i.e. at most 3 statements (revision, settings, nicknames).
  const flag = /cache;desc="(hit|miss)"/.exec(timing)?.[1];
  const hit = flag ? flag === 'hit' : statements - before <= 3;
  if (hit) hits++;
  rows.push({ ...t, statements: statements - before, hit: hit ? 1 : 0, status: res.status, bytes: body.length });
  console.log(`#${i + 1} stmts=${statements - before} status=${res.status} bytes=${body.length} ${timing}${flag ? '' : ' (hit judged by statements<=3)'}`);
}
const p50 = (key: string) => { const v = rows.map(r => r[key]).sort((a, b) => a - b); return v[Math.floor(v.length / 2)]; };
console.log(`n=${n} p50 revision=${p50('revision')}ms load=${p50('load')}ms build=${p50('build')}ms total=${rows.map(r => r.revision + r.load + r.build).sort((a, b) => a - b)[Math.floor(n / 2)].toFixed(1)}ms statements(p50)=${p50('statements')} cache-hit=${hits}/${n} (${(100 * hits / n).toFixed(0)}%)`);
