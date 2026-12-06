import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fakeD1 } from './fake-d1.js';
import { handleAuth } from '../gateway/worker/accounts.js';
import worker from '../gateway/worker/index.js';
import { LoginService } from '../src/accounts/login.js';
import { accountDb } from '../src/accounts/account-db.js';
import { nodeSql } from '../src/db/sql.js';
import { addDays, crawlerOf, crawlOf, PAGE_KINDS, pageKind, parseUsageRange, USAGE_ACTIVE_SQL, USAGE_CRAWLER_SQL, USAGE_RANGE_SPAN, USAGE_RETURN_SQL, USAGE_SINCE_SQL, USAGE_USERS_SQL, usageDay, usageStats, weekOf, type PageKind } from '../src/accounts/usage-stats.js';

// #796: account days and crawler counts, written by the Worker after the response, read by the admin card.
const HOST = 'site.example', SECRET = 'k'.repeat(43);
const T0 = Date.parse('2026-10-14T02:00:00Z'); // Wednesday 13:00 in Melbourne

function database() {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys=ON');
  for (const f of fs.readdirSync('gateway/migrations').filter(f => f.endsWith('.sql')).sort()) raw.exec(fs.readFileSync(path.join('gateway/migrations', f), 'utf8'));
  return raw;
}

async function signedIn(raw: DatabaseSync, email: string, at: number) {
  const login = new LoginService(accountDb(nodeSql(raw)), SECRET, () => async () => true, undefined, () => at, () => '123456');
  await login.start(email, '198.51.100.9');
  const r = await login.verify(email, '123456');
  assert.equal(r.status, 'ok');
  return r as { userId: string; token: string };
}

function context() {
  const pending: Promise<unknown>[] = [];
  return { ctx: { waitUntil: (p: Promise<unknown>) => { pending.push(p); } }, settle: () => Promise.all(pending.splice(0)) };
}

test('account days: one row per account per Melbourne day, however many signed-in requests', async () => {
  const raw = database();
  const env = { DB: fakeD1(raw), ACCOUNTS_AT_EDGE: '1', ALLOWED_HOSTS: HOST, ACCOUNT_SECRET: SECRET };
  const a = await signedIn(raw, 'a@example.org', T0);
  const { ctx, settle } = context();
  let now = T0;
  const me = async (token?: string) => {
    const headers: Record<string, string> = { 'x-real-ip': '198.51.100.7' };
    if (token) headers.cookie = `qb_user=${token}`;
    const res = await handleAuth(new Request(`https://${HOST}/api/auth/me`, { headers }), env, { now: () => now, waitUntil: ctx.waitUntil });
    await settle();
    return res!.status;
  };
  const rows = () => raw.prepare('SELECT day, user_id FROM account_days ORDER BY day').all().map(r => ({ ...r }));
  for (let i = 0; i < 3; i++) assert.equal(await me(a.token), 200);
  assert.deepEqual(rows(), [{ day: '2026-10-14', user_id: a.userId }], 'three requests, one row');
  assert.equal(await me(), 200);
  assert.equal(rows().length, 1, 'a visitor writes nothing');
  now = Date.parse('2026-10-14T14:30:00Z'); // 01:30 on the 15th in Melbourne, still the 14th in UTC
  await me(a.token);
  assert.deepEqual(rows().map(r => r.day), ['2026-10-14', '2026-10-15']);

  // sessionViewer marks the account active day too.
  now += 86_400_000;
  const { sessionViewer } = await import('../gateway/worker/accounts.js');
  await sessionViewer(new Request(`https://${HOST}/api/workspace/home`, { headers: { cookie: `qb_user=${a.token}` } }), env, { now: () => now, waitUntil: ctx.waitUntil });
  await settle();
  assert.equal(rows().length, 3);

  // Deleting the account deletes its days (foreign key, indexed).
  raw.prepare('DELETE FROM users WHERE id=?').run(a.userId);
  assert.equal(rows().length, 0);
});

test('account days: a failed write never changes the response', async () => {
  const raw = database();
  const a = await signedIn(raw, 'a@example.org', T0);
  raw.exec('DROP TABLE account_days');
  const env = { DB: fakeD1(raw), ACCOUNTS_AT_EDGE: '1', ALLOWED_HOSTS: HOST, ACCOUNT_SECRET: SECRET };
  const { ctx, settle } = context();
  const errors: unknown[] = [], log = console.error;
  console.error = (...args: unknown[]) => { errors.push(args[0]); };
  try {
    const res = await handleAuth(new Request(`https://${HOST}/api/auth/me`, { headers: { cookie: `qb_user=${a.token}` } }), env, { now: () => T0, waitUntil: ctx.waitUntil });
    assert.equal(res!.status, 200);
    assert.equal((await res!.json() as { loggedIn?: boolean }).loggedIn, true);
    await settle();
  } finally { console.error = log; }
  assert.deepEqual(errors, [{ event: 'account_day_failed', reason: 'Error' }], 'logged without the user id');
});

test('crawlers: known User-Agents by name, pages by kind, API and assets not counted', () => {
  assert.equal(crawlerOf('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'), 'Googlebot');
  assert.equal(crawlerOf('Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)'), 'GPTBot');
  assert.equal(crawlerOf('Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ChatGPT-User/1.0; +https://openai.com/bot)'), 'ChatGPT-User');
  assert.equal(crawlerOf('Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)'), 'ClaudeBot');
  assert.equal(crawlerOf('Mozilla/5.0 (compatible; Claude-User/1.0; +Claude-User@anthropic.com)'), 'Claude-User');
  assert.equal(crawlerOf('Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)'), 'Baiduspider');
  assert.equal(crawlerOf('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'), undefined);
  assert.equal(crawlerOf(null), undefined);
  assert.deepEqual(['/', '/?view=qa', '/qa/a1b2-agent', '/entries', '/a/12-x', '/k/abc', '/topics/rag', '/sitemap.xml', '/sitemap-qa-1.xml', '/robots.txt', '/llms.txt'].map(p => { const [a, b] = p.split('?'); return pageKind(a, b ? `?${b}` : ''); }),
    ['home', 'qa', 'qa', 'answer', 'answer', 'k', 'topics', 'sitemap', 'sitemap', 'robots', 'llms']);
  assert.equal(pageKind('/api/public/entries'), undefined);
  assert.equal(pageKind('/assets/index-abcdef12.js'), undefined);
  assert.equal(pageKind('/assets/og.png'), undefined, 'a hashed asset path is not the share image');
  assert.deepEqual(crawlOf('Googlebot/2.1', '/qa/x', '', 404, 'AI Crawler'), { bot: 'Googlebot', kind: 'qa', status: '4xx' });
});

/** Items without the #1506 fields (`verified`, `statuses`), so the older assertions keep reading the same. */
const withoutVerdict = <T extends { items: Array<{ verified?: boolean; statuses?: unknown }> }>(c: T) =>
  ({ ...c, items: c.items.map(({ verified, statuses, ...rest }) => rest) });

// #1084: og, icons and unknown paths are their own kinds; each existing page type has one too.
test('crawler kinds: images, icons, pages and unknown paths', () => {
  const kind = (path: string) => { const q = path.indexOf('?'); return pageKind(q < 0 ? path : path.slice(0, q), q < 0 ? '' : path.slice(q)); };
  const cases: Array<[string, PageKind | undefined]> = [
    // Unchanged.
    ['/', 'home'], ['/index.html', 'home'], ['/?x=1', 'home'],
    ['/?view=qa', 'qa'], ['/index.html?view=qa', 'qa'], ['/qa', 'qa'], ['/qa/a1b2-agent', 'qa'], ['/qa/not-a-page', 'qa'],
    ['/entries', 'answer'], ['/a/12-x', 'answer'], ['/a/x/y', 'answer'],
    ['/k', 'k'], ['/k/not_valid', 'k'], ['/knowledge', 'k'],
    ['/topics', 'topics'], ['/topics/rag', 'topics'], ['/topics?filter=picks', 'topics'], ['/topics/Bad', 'topics'],
    ['/sitemap.xml', 'sitemap'], ['/sitemap-qa-1.xml', 'sitemap'],
    ['/robots.txt', 'robots'], ['/llms.txt', 'llms'], ['/llms-full.txt', 'llms'],
    ['/api/public/entries', undefined], ['/assets/app-abcdef12.js', undefined],
    // Pages that used to be `other`, and the reports link that used to be `home`.
    ['/trends', 'trends'], ['/trends?x=1', 'trends'],
    ['/interviews', 'interviews'], ['/interviews?id=x', 'interviews'],
    ['/reports', 'reports'], ['/reports?id=w', 'reports'], ['/?view=reports', 'reports'], ['/?view=reports&id=w', 'reports'], ['/index.html?view=reports', 'reports'],
    ['/reports/weekly-2026-10-20-2026-10-26', 'reports'], ['/reports/daily-2026-10-21', 'reports'],
    ['/about', 'about'], ['/search', 'search'], ['/search?q=agent', 'search'],
    ['/login', 'login'], ['/account', 'account'], ['/account/bind', 'bind'],
    ['/home', 'workspace'], ['/admin', 'admin'], ['/admin/', 'admin'],
    ['/updates', 'updates'], ['/unsubscribe', 'unsubscribe'],
    ['/discussions', 'qa'], ['/discussions?id=abc', 'qa'], ['/picks', 'answer'],
    ['/u/someone', 'u'], ['/u/a%20b', 'u'],
    ['/og.png', 'og'], ['/og.jpg', 'og'], ['/og.jpeg', 'og'], ['/og.webp', 'og'], ['/og.png?v=1', 'og'],
    ['/favicon.ico', 'icon'], ['/favicon.svg', 'icon'], ['/favicon.png', 'icon'], ['/favicon.gif', 'icon'], ['/favicon.jpg', 'icon'],
    ['/apple-touch-icon.png', 'icon'], ['/apple-touch-icon-precomposed.png', 'icon'],
    ['/apple-touch-icon-120x120.png', 'icon'], ['/apple-touch-icon-120x120-precomposed.png', 'icon'],
    ['/mail-mascot.png', 'mascot'],
    ['/.env', 'probe'], ['/.ssh/id_rsa', 'probe'], ['/a/../../etc/passwd', 'probe'],
    // Unknown paths stay `other`, including probes and near-misses of real routes.
    ['/about/extra', 'other'], ['/trends/', 'other'], ['/u/', 'other'], ['/u/a/b', 'other'], ['/entries/x', 'other'], ['/reports/nope', 'other'],
    ['/account/extra', 'other'], ['/admin/raw', 'other'], ['/.well-known/security.txt', 'other'],
    ['/favicon.ico.bak', 'other'], ['/OG.png', 'other'], ['/nope', 'other'],
  ];
  for (const [path, expected] of cases) assert.equal(kind(path), expected, path);
  const covered = new Set(cases.map(([, k]) => k).filter((k): k is PageKind => k !== undefined));
  assert.deepEqual([...covered].sort(), [...PAGE_KINDS].sort(), 'every kind has a sample path');
  assert.deepEqual(crawlOf('Mozilla/5.0 (compatible; Applebot/0.1)', '/favicon.ico', '', 404, 'AI Crawler'), { bot: 'Applebot', kind: 'icon', status: '4xx' });
  assert.deepEqual(crawlOf('meta-externalagent/1.1', '/og.png', '', 200, 'AI Crawler'), { bot: 'Meta-ExternalAgent', kind: 'og', status: '2xx' });
  assert.deepEqual(crawlOf('ChatGPT-User/1.0', '/.env', '', 404, 'AI Crawler'), { bot: 'ChatGPT-User', kind: 'probe', status: '4xx' });
  assert.equal(crawlOf('Mozilla/5.0 Chrome/130', '/trends', '', 200, 'AI Crawler'), undefined, 'people are not counted');
});

test('#1506: probe paths are their own kind, ordinary paths are not', () => {
  for (const p of ['/.env', '/.env.production', '/app/.env.bak', '/.ssh/id_rsa', '/id_rsa', '/.aws/credentials', '/credentials.json', '/.git/config',
    '/a/../../etc/passwd', '/a/%2e%2e/%2e%2e/etc/passwd', '/a/..%2f..%2fetc/passwd', '/server.pem', '/wp-config.php.bak', '/dump.sql']) {
    assert.equal(pageKind(p), 'probe', p);
  }
  for (const p of ['/', '/qa/hello', '/robots.txt', '/environment', '/a/key-points', '/u/a.b', '/favicon.ico', '/foo/bar']) {
    assert.notEqual(pageKind(p), 'probe', p);
  }
  assert.deepEqual(crawlOf('GPTBot/1.2', '/.env', '?x=1', 404, 'AI Crawler'), { bot: 'GPTBot', kind: 'probe', status: '4xx' });
  assert.deepEqual(crawlOf('GPTBot/1.2', '/qa', '', 200, undefined), { bot: 'unverified:GPTBot', kind: 'qa', status: '2xx' });
  assert.deepEqual(crawlOf('GPTBot/1.2', '/qa', '', 200, ''), { bot: 'unverified:GPTBot', kind: 'qa', status: '2xx' });
  assert.deepEqual(crawlOf('GPTBot/1.2', '/qa', '', 200, 'AI Crawler'), { bot: 'GPTBot', kind: 'qa', status: '2xx' });
  assert.equal(crawlOf('curl/8', '/.env', '', 404, ''), undefined, 'not a crawler User-Agent: not counted');
});

test('crawlers: the Worker counts a crawler page after the response, nothing for people, and a failure is dropped', async () => {
  const raw = database();
  const env = { DB: fakeD1(raw), ALLOWED_HOSTS: HOST };
  const { ctx, settle } = context();
  const get = async (pathname: string, ua: string, verifiedBotCategory?: string) => {
    const req = new Request(`https://${HOST}${pathname}`, { headers: { 'user-agent': ua } });
    if (verifiedBotCategory !== undefined) Object.defineProperty(req, 'cf', { value: { verifiedBotCategory } });
    const res = await worker.fetch(req, env as any, ctx as any);
    await settle();
    return res.status;
  };
  const counts = () => raw.prepare('SELECT day, bot, kind, status, count FROM crawler_daily ORDER BY bot, kind').all().map(r => ({ ...r }));
  assert.equal(await get('/robots.txt', 'Mozilla/5.0 (compatible; bingbot/2.0)', 'Search Engine Crawler'), 200);
  assert.equal(await get('/robots.txt', 'Mozilla/5.0 (compatible; bingbot/2.0)', 'Search Engine Crawler'), 200);
  assert.equal(await get('/robots.txt', 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36'), 200);
  assert.equal(await get('/api/public/meta', 'Mozilla/5.0 (compatible; bingbot/2.0)'), 200);
  const day = usageDay(Date.now());
  assert.deepEqual(counts(), [{ day, bot: 'Bingbot', kind: 'robots', status: '2xx', count: 2 }]);

  // #1506: the same User-Agent without Cloudflare's verification (empty, or no cf object) is a different bot.
  await get('/robots.txt', 'ClaudeBot/1.0', 'AI Crawler');
  await get('/robots.txt', 'ClaudeBot/1.0', '');
  await get('/robots.txt', 'ClaudeBot/1.0');
  await get('/.env', 'ClaudeBot/1.0', '');
  await get('/a/..%2f..%2fetc/passwd?token=zzz', 'GPTBot/1.2');
  const rows = counts();
  assert.deepEqual(rows.filter(r => r.bot === 'ClaudeBot'), [{ day, bot: 'ClaudeBot', kind: 'robots', status: '2xx', count: 1 }]);
  assert.deepEqual(rows.filter(r => r.bot === 'unverified:ClaudeBot').map(r => [r.kind, r.status, r.count]), [['probe', '4xx', 1], ['robots', '2xx', 2]]);
  assert.deepEqual(rows.filter(r => r.bot === 'unverified:GPTBot').map(r => [r.kind, r.count]), [['probe', 1]]);
  assert.doesNotMatch(JSON.stringify(rows), /\.env|etc|passwd|zzz|token/, 'no path or query is stored');
  raw.exec("DELETE FROM crawler_daily WHERE bot LIKE '%ClaudeBot' OR bot LIKE '%GPTBot'");

  raw.exec('DROP TABLE crawler_daily');
  const errors: unknown[] = [], log = console.error;
  console.error = (...args: unknown[]) => { errors.push(args[0]); };
  try { assert.equal(await get('/robots.txt', 'GPTBot/1.2'), 200); }
  finally { console.error = log; }
  assert.deepEqual(errors, [{ event: 'crawler_count_failed', reason: 'Error' }]);
});

test('usage stats: without from/to, weekly active, next-week return and crawler totals stay the same (#796, #1090)', async () => {
  const raw = database();
  const sql = nodeSql(raw);
  const user = (id: string, createdAt: string) => raw.prepare("INSERT INTO users(id, email, created_at, status) VALUES (?,?,?,'active')").run(id, `${id}@example.org`, createdAt);
  const day = (d: string, id: string) => raw.prepare('INSERT INTO account_days VALUES (?,?)').run(d, id);
  // Now: Wednesday 2026-10-14 in Melbourne. This week starts 10-12; the eight weeks start 08-24.
  assert.equal(weekOf('2026-10-14'), '2026-10-12');
  assert.equal(weekOf('2026-10-18'), '2026-10-12', 'Sunday belongs to the week before it');
  user('old', '2026-01-01T00:00:00.000Z');
  user('u1', '2026-09-29T01:00:00.000Z'); // week of 09-28
  user('u2', '2026-09-30T01:00:00.000Z'); // week of 09-28
  user('u3', '2026-10-04T13:30:00.000Z'); // 00:30 on Monday 10-05 in Melbourne: week of 10-05
  day('2026-09-29', 'u1'); day('2026-09-30', 'u2'); day('2026-10-01', 'old');
  day('2026-10-06', 'u1'); day('2026-10-07', 'u1'); day('2026-10-06', 'u3'); day('2026-10-08', 'old');
  day('2026-10-13', 'u3');
  raw.prepare("INSERT INTO crawler_daily VALUES ('2026-10-13','Googlebot','qa','2xx',5), ('2026-10-13','Googlebot','qa','4xx',1), ('2026-10-14','Googlebot','robots','2xx',2), ('2026-10-14','GPTBot','qa','2xx',3), ('2026-10-01','GPTBot','qa','2xx',99)").run();

  const s = await usageStats(sql, T0);
  assert.equal(s.since, '2026-09-29');
  assert.equal(s.weeks.length, 8);
  assert.equal(s.weeks[0].week, '2026-08-24');
  const byWeek = Object.fromEntries(s.weeks.map(w => [w.week, w]));
  assert.deepEqual(byWeek['2026-09-21'], { week: '2026-09-21', active: null, newAccounts: 0, returnedNextWeek: 0 }, 'before recording started; its next week is recorded');
  assert.deepEqual(byWeek['2026-09-28'], { week: '2026-09-28', active: 3, newAccounts: 2, returnedNextWeek: 1 }, 'u1 came back, u2 did not');
  assert.deepEqual(byWeek['2026-10-05'], { week: '2026-10-05', active: 3, newAccounts: 1, returnedNextWeek: null }, 'its next week is not over');
  assert.deepEqual(byWeek['2026-10-12'], { week: '2026-10-12', active: 1, newAccounts: 0, returnedNextWeek: null });
  assert.deepEqual(withoutVerdict(s.crawlers), { from: '2026-10-08', to: '2026-10-14', items: [
    { bot: 'Googlebot', total: 8, errors: 1, kinds: { qa: 6, robots: 2 }, kindErrors: { qa: 1 } },
    { bot: 'GPTBot', total: 3, errors: 0, kinds: { qa: 3 }, kindErrors: {} },
  ] });
  // Counts only: nothing that names an account leaves the endpoint.
  assert.doesNotMatch(JSON.stringify(s), /u1|u2|u3|old|example\.org/);

  const empty = await usageStats(nodeSql(database()), T0);
  assert.equal(empty.since, null);
  assert.equal(empty.weeks.length, 8);
  assert.ok(empty.weeks.every(w => w.active === null && w.returnedNextWeek === null && w.newAccounts === 0));
  assert.deepEqual(empty.crawlers, { from: '2026-10-08', to: '2026-10-14', items: [] });

  raw.prepare("INSERT INTO crawler_daily VALUES ('2026-10-14','Applebot','og','4xx',2), ('2026-10-14','Applebot','icon','5xx',4), ('2026-10-14','Applebot','icon','2xx',1), ('2026-10-14','Applebot','other','4xx',9), ('2026-10-14','Applebot','trends','3xx',3)").run();
  const split = await usageStats(sql, T0);
  const apple = split.crawlers.items.find(b => b.bot === 'Applebot');
  assert.deepEqual(apple && withoutVerdict({ items: [apple] }).items[0], {
    bot: 'Applebot', total: 19, errors: 15,
    kinds: { og: 2, icon: 5, other: 9, trends: 3 },
    kindErrors: { og: 2, icon: 4, other: 9 },
  });
});

test('#1084: widening crawler_daily.kind keeps old rows and accepts every new kind', () => {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys=ON');
  const files = fs.readdirSync('gateway/migrations').filter(f => f.endsWith('.sql')).sort();
  for (const f of files.filter(f => f < '0043')) raw.exec(fs.readFileSync(path.join('gateway/migrations', f), 'utf8'));
  raw.prepare("INSERT INTO crawler_daily VALUES ('2026-10-13','Googlebot','other','4xx',7), ('2026-10-13','Googlebot','qa','2xx',5)").run();
  for (const f of files.filter(f => f >= '0043')) raw.exec(fs.readFileSync(path.join('gateway/migrations', f), 'utf8'));
  assert.deepEqual(raw.prepare('SELECT kind, count FROM crawler_daily ORDER BY kind').all().map(r => ({ ...r })), [
    { kind: 'other', count: 7 }, { kind: 'qa', count: 5 },
  ]);
  const schemaSql = (raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'crawler_daily'").get() as { sql: string }).sql;
  const list = /\bkind TEXT NOT NULL CHECK\(kind IN \(([^)]*)\)\)/.exec(schemaSql)?.[1].split(',').map(s => s.trim().replace(/'/g, ''));
  assert.deepEqual(list, [...PAGE_KINDS]);
  for (const kind of PAGE_KINDS) raw.prepare('INSERT INTO crawler_daily VALUES (?,?,?,?,?)').run('2026-10-14', 'Googlebot', kind, '2xx', 1);
  assert.throws(() => raw.prepare("INSERT INTO crawler_daily VALUES ('2026-10-14','Googlebot','page','2xx',1)").run(), /CHECK/);
});

test('#1084: 0043 copies every crawler_daily row unchanged and drops the rebuild table', () => {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys=ON');
  const dir = 'gateway/migrations';
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
  for (const f of files.filter(f => f < '0043')) raw.exec(fs.readFileSync(path.join(dir, f), 'utf8'));
  const insert = raw.prepare('INSERT INTO crawler_daily (day, bot, kind, status, count) VALUES (?,?,?,?,?)');
  // Several days, old kinds and statuses. Two bots share one day/kind/status so the group sum is not a single row.
  const seeded = [
    ['2026-10-11', 'Googlebot', 'home', '2xx', 3],
    ['2026-10-11', 'Bingbot', 'home', '2xx', 4],
    ['2026-10-11', 'Googlebot', 'qa', '4xx', 2],
    ['2026-10-12', 'GPTBot', 'other', '5xx', 9],
    ['2026-10-12', 'GPTBot', 'other', '3xx', 1],
    ['2026-10-13', 'Applebot', 'robots', '2xx', 6],
    ['2026-10-13', 'Applebot', 'topics', '4xx', 8],
    ['2026-10-14', 'ClaudeBot', 'llms', '5xx', 2],
  ];
  for (const row of seeded) insert.run(...row);
  const rows = () => raw.prepare('SELECT day, bot, kind, status, count FROM crawler_daily ORDER BY day, bot, kind, status').all().map(r => ({ ...r }));
  const groups = () => raw.prepare('SELECT day, kind, status, sum(count) AS count FROM crawler_daily GROUP BY day, kind, status ORDER BY day, kind, status').all().map(r => ({ ...r }));
  const before = rows();
  const beforeGroups = groups();
  assert.equal(before.length, seeded.length);
  assert.ok(new Set(before.map(r => r.day)).size > 1);
  assert.ok(new Set(before.map(r => r.kind)).size > 1);
  assert.ok(new Set(before.map(r => r.status)).size > 1);
  raw.exec(fs.readFileSync(path.join(dir, '0043_crawler_kinds.sql'), 'utf8'));
  assert.equal(rows().length, before.length);
  assert.deepEqual(groups(), beforeGroups);
  assert.deepEqual(rows(), before);
  assert.equal(raw.prepare("SELECT name FROM sqlite_master WHERE name = 'crawler_daily_new'").get(), undefined);
  assert.equal((raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'crawler_daily'").get() as { name: string } | undefined)?.name, 'crawler_daily');
});

test('usage range: a pair of Melbourne days, or neither (#1090)', () => {
  const p = (q: string) => parseUsageRange(new URLSearchParams(q));
  assert.equal(p(''), undefined);
  const from = '2026-01-01', edge = addDays(from, USAGE_RANGE_SPAN), over = addDays(from, USAGE_RANGE_SPAN + 1);
  assert.deepEqual(p(`from=${from}&to=${edge}`), { from, to: edge });
  assert.deepEqual(p('from=2024-02-29&to=2024-02-29'), { from: '2024-02-29', to: '2024-02-29' });
  for (const q of [
    'from=2026-10-01', 'to=2026-10-01', 'from=2026-02-29&to=2026-03-01', 'from=2026-10-02&to=2026-10-01',
    `from=${from}&to=${over}`, 'from=2026-10-01&from=2026-10-02&to=2026-10-03', 'from=2026-10-1&to=2026-10-02',
    'from=2026-13-01&to=2026-13-02', 'from=&to=2026-10-01', 'from=2026-10-01%20&to=2026-10-02',
  ]) assert.deepEqual(p(q), { error: '时间范围不正确' }, q);
});

test('usage stats: a Melbourne range clips weeks and crawlers, including a month boundary and an empty window (#1090)', async () => {
  const raw = database();
  const sql = nodeSql(raw);
  const user = (id: string, createdAt: string) => raw.prepare("INSERT INTO users(id, email, created_at, status) VALUES (?,?,?,'active')").run(id, `${id}@example.org`, createdAt);
  const day = (d: string, id: string) => raw.prepare('INSERT INTO account_days VALUES (?,?)').run(d, id);
  // Clock is Monday 2026-11-02 in Melbourne, so every next week through 10-26 has ended.
  const now = Date.parse('2026-11-02T00:00:00Z');
  assert.equal(usageDay(now), '2026-11-02');
  assert.equal(weekOf('2026-11-02'), '2026-11-02');
  user('old', '2026-01-01T00:00:00.000Z');
  user('u1', '2026-09-29T01:00:00.000Z'); // Melbourne 09-29, week of 09-28
  user('u2', '2026-09-30T01:00:00.000Z'); // week of 09-28, never comes back
  user('u3', '2026-10-04T13:30:00.000Z'); // 00:30 on Monday 10-05, across the DST change
  user('u4', '2026-10-06T01:00:00.000Z'); // week of 10-05, no later visit
  user('u5', '2026-10-12T01:00:00.000Z'); // after the cross-month window
  day('2026-09-27', 'old'); // Sunday before the window
  day('2026-09-29', 'u1'); day('2026-09-30', 'u2'); day('2026-10-01', 'old');
  day('2026-10-06', 'u1'); day('2026-10-07', 'u1'); day('2026-10-06', 'u3'); day('2026-10-08', 'old');
  day('2026-10-13', 'u3'); day('2026-10-12', 'u5');
  raw.prepare(`INSERT INTO crawler_daily VALUES
    ('2026-09-27','Googlebot','qa','2xx',50),
    ('2026-09-30','Googlebot','qa','2xx',4),
    ('2026-10-01','Googlebot','qa','4xx',1),
    ('2026-10-06','Googlebot','home','2xx',7),
    ('2026-10-08','Bingbot','robots','3xx',3),
    ('2026-10-11','GPTBot','home','2xx',2),
    ('2026-10-12','GPTBot','home','5xx',9)`).run();
  const distinct = (from: string, to: string) => Number(raw.prepare('SELECT COUNT(DISTINCT user_id) AS n FROM account_days WHERE day >= ? AND day <= ?').get(from, to)!.n);

  // 09-28 through 10-11 crosses October. u3's return on 10-13 is outside the window and still counts.
  const span = await usageStats(sql, now, { from: '2026-09-28', to: '2026-10-11' });
  assert.equal(span.since, '2026-09-27', 'since stays the first recorded day, outside this window');
  assert.deepEqual(span.weeks.map(w => w.week), ['2026-09-28', '2026-10-05']);
  const byWeek = Object.fromEntries(span.weeks.map(w => [w.week, w]));
  assert.equal(byWeek['2026-09-28'].active, distinct('2026-09-28', '2026-10-04'));
  assert.equal(byWeek['2026-10-05'].active, distinct('2026-10-05', '2026-10-11'));
  assert.deepEqual(byWeek['2026-09-28'], { week: '2026-09-28', active: 3, newAccounts: 2, returnedNextWeek: 1 });
  assert.deepEqual(byWeek['2026-10-05'], { week: '2026-10-05', active: 3, newAccounts: 2, returnedNextWeek: 1 });
  assert.deepEqual(withoutVerdict(span.crawlers), { from: '2026-09-28', to: '2026-10-11', items: [
    { bot: 'Googlebot', total: 12, errors: 1, kinds: { qa: 5, home: 7 }, kindErrors: { qa: 1 } },
    { bot: 'Bingbot', total: 3, errors: 0, kinds: { robots: 3 }, kindErrors: {} },
    { bot: 'GPTBot', total: 2, errors: 0, kinds: { home: 2 }, kindErrors: {} },
  ] });
  assert.doesNotMatch(JSON.stringify(span), /u1|u2|u3|u4|u5|old|example\.org/);

  // The first week is only Thursday–Sunday of that week; the day before `from` drops out.
  const partial = await usageStats(sql, now, { from: '2026-10-01', to: '2026-10-06' });
  const part = Object.fromEntries(partial.weeks.map(w => [w.week, w]));
  assert.deepEqual(partial.weeks.map(w => w.week), ['2026-09-28', '2026-10-05']);
  assert.equal(part['2026-09-28'].active, distinct('2026-10-01', '2026-10-04'));
  assert.equal(part['2026-10-05'].active, distinct('2026-10-05', '2026-10-06'));
  assert.deepEqual(part['2026-09-28'], { week: '2026-09-28', active: 1, newAccounts: 0, returnedNextWeek: 0 });
  assert.deepEqual(part['2026-10-05'], { week: '2026-10-05', active: 2, newAccounts: 2, returnedNextWeek: 1 });
  assert.deepEqual(partial.crawlers.items.map(b => [b.bot, b.total, b.errors]), [['Googlebot', 8, 1]]);

  const one = await usageStats(sql, now, { from: '2026-10-06', to: '2026-10-06' });
  assert.equal(one.weeks.length, 1);
  assert.equal(one.weeks[0].active, distinct('2026-10-06', '2026-10-06'));
  assert.deepEqual(withoutVerdict(one.crawlers), { from: '2026-10-06', to: '2026-10-06', items: [{ bot: 'Googlebot', total: 7, errors: 0, kinds: { home: 7 }, kindErrors: {} }] });

  // Before anything was recorded: active stays null, not a zero that pretends the feature was on.
  const before = await usageStats(sql, now, { from: '2026-08-03', to: '2026-08-20' });
  assert.equal(before.since, '2026-09-27');
  assert.deepEqual(before.weeks.map(w => w.week), [weekOf('2026-08-03'), addDays(weekOf('2026-08-03'), 7), weekOf('2026-08-20')]);
  assert.ok(before.weeks.every(w => w.active === null && w.newAccounts === 0 && w.returnedNextWeek === null));
  assert.deepEqual(before.crawlers, { from: '2026-08-03', to: '2026-08-20', items: [] });

  // Inside the recorded period, a window with no rows is zeros once that next week has ended.
  const quiet = await usageStats(sql, now, { from: '2026-10-20', to: '2026-10-22' });
  assert.deepEqual(quiet.weeks, [{ week: '2026-10-19', active: 0, newAccounts: 0, returnedNextWeek: 0 }]);
  assert.deepEqual(quiet.crawlers, { from: '2026-10-20', to: '2026-10-22', items: [] });

  const bare = await usageStats(nodeSql(database()), now, { from: '2026-08-03', to: '2026-08-20' });
  assert.equal(bare.since, null);
  assert.ok(bare.weeks.every(w => w.active === null && w.returnedNextWeek === null && w.newAccounts === 0));
  assert.deepEqual(bare.crawlers.items, []);
});

test('usage stats query plans: account_days reads search, the return cohort uses account_days_user (#1090)', () => {
  const raw = database();
  const steps = (sql: string) => (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(r => r.detail);
  for (const sql of [USAGE_SINCE_SQL, USAGE_ACTIVE_SQL, USAGE_RETURN_SQL]) {
    const plan = steps(sql);
    assert.equal(plan.some(s => /\bSCAN\s+account_days\b/.test(s) || /\bSCAN\s+d\b/.test(s)), false, `${sql}\n${plan.join('\n')}`);
  }
  assert.match(steps(USAGE_ACTIVE_SQL).join('\n'), /SEARCH account_days USING COVERING INDEX/);
  assert.match(steps(USAGE_ACTIVE_SQL).join('\n'), /day>\?/);
  const ret = steps(USAGE_RETURN_SQL).join('\n');
  assert.match(ret, /account_days_user/);
  assert.match(ret, /SEARCH users USING INDEX users_created/);
  assert.doesNotMatch(steps(USAGE_USERS_SQL).join('\n'), /\bSCAN users\b/);
  assert.doesNotMatch(steps(USAGE_CRAWLER_SQL).join('\n'), /\bSCAN crawler_daily\b/);
  assert.match(steps(USAGE_CRAWLER_SQL).join('\n'), /day>\?/);
});

// #859: the admin card from the Worker, so the trend page works with the origin stopped. Same function as the origin.
test('edge: /api/usage-stats answered from D1 for admins, never proxied', async () => {
  const { createHash } = await import('node:crypto');
  const raw = database();
  raw.prepare("INSERT INTO users(id, email, created_at, status) VALUES ('u1','u1@example.org','2026-10-06T01:00:00.000Z','active')").run();
  raw.prepare("INSERT INTO account_days VALUES ('2026-10-06','u1'), ('2026-10-13','u1')").run();
  raw.prepare("INSERT INTO crawler_daily VALUES ('2026-10-13','Googlebot','qa','2xx',4)").run();
  const adminToken = 'c'.repeat(64);
  raw.prepare('INSERT INTO admin_sessions(token_hash, expires_at) VALUES (?, ?)').run(createHash('sha256').update(adminToken).digest('hex'), '2099-01-01T00:00:00.000Z');
  const env: Record<string, unknown> = { DB: fakeD1(raw), ALLOWED_HOSTS: HOST, ACCOUNT_SECRET: SECRET, ACCOUNTS_AT_EDGE: '1', GATEWAY_KEY: 'k', UPSTREAM_ORIGIN: 'https://origin.example', EDGE_ROUTES: 'admin-session,admin-usage' };
  const upstream: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => { upstream.push(String(input)); return new Response('origin', { status: 599 }); }) as typeof fetch;
  const call = (method: string, cookie: string | undefined = `qb_dash=${adminToken}`, e = env, p = '/api/usage-stats') => worker.fetch(new Request(`https://${HOST}${p}`, {
    method, headers: { origin: `https://${HOST}`, ...(cookie ? { cookie } : {}) },
  }), e, context().ctx);
  try {
    const ok = await call('GET');
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await ok.json(), JSON.parse(JSON.stringify(await usageStats(nodeSql(raw), Date.now()))), 'the origin\'s own numbers');
    const ranged = await call('GET', undefined, env, '/api/usage-stats?from=2026-10-01&to=2026-10-20');
    assert.equal(ranged.status, 200);
    assert.equal(ranged.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await ranged.json(), JSON.parse(JSON.stringify(await usageStats(nodeSql(raw), Date.now(), { from: '2026-10-01', to: '2026-10-20' }))));
    for (const q of ['?from=2026-10-01', '?to=2026-10-01', '?from=2026-02-29&to=2026-03-01', '?from=2026-10-10&to=2026-10-01', '?from=nope&to=2026-10-01']) {
      const bad = await call('GET', undefined, env, '/api/usage-stats' + q);
      assert.equal(bad.status, 400, q);
      assert.deepEqual(await bad.json(), { error: '时间范围不正确' });
    }
    assert.equal((await call('GET', '')).status, 401, 'admins only');
    assert.equal((await call('GET', 'qb_dash=' + 'd'.repeat(64))).status, 401, 'an unknown session is not an admin');
    assert.equal((await call('POST')).status, 405);
    assert.equal((await call('GET', undefined, { ...env, ACCOUNTS_AT_EDGE: undefined })).status, 200);
    assert.equal((await call('GET', undefined, { ...env, DB: undefined })).status, 401, 'no database, no admin session');
    assert.deepEqual(upstream, [], 'nothing went to the origin');
  } finally { globalThis.fetch = realFetch; }
});

test('#1506: usage stats keep verified and unverified bots apart and count probes as an error kind', async () => {
  const raw = database();
  raw.prepare("INSERT INTO crawler_daily VALUES ('2026-10-13','ClaudeBot','qa','2xx',4), ('2026-10-13','unverified:ClaudeBot','probe','4xx',30), ('2026-10-13','unverified:ClaudeBot','qa','2xx',1)").run();
  const items = (await usageStats(nodeSql(raw), T0)).crawlers.items;
  const real = items.find(b => b.bot === 'ClaudeBot')!, fake = items.find(b => b.bot === 'unverified:ClaudeBot')!;
  assert.deepEqual([real.verified, real.total, real.errors], [true, 4, 0]);
  assert.deepEqual([fake.verified, fake.total, fake.errors, fake.kindErrors, fake.statuses['4xx']], [false, 31, 30, { probe: 30 }, 30]);
});

test('#1506: 0081 adds kind probe, keeps old rows, and the account store reaches the same schema', () => {
  const dir = 'gateway/migrations';
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys=ON');
  for (const f of files.filter(f => f < '0077')) raw.exec(fs.readFileSync(path.join(dir, f), 'utf8'));
  raw.prepare("INSERT INTO crawler_daily VALUES ('2026-10-13','GPTBot','other','4xx',7)").run();
  assert.throws(() => raw.prepare("INSERT INTO crawler_daily VALUES ('2026-10-13','x','probe','4xx',1)").run(), /CHECK/);
  raw.exec(fs.readFileSync(path.join(dir, '0081_crawler_probe_kind.sql'), 'utf8'));
  raw.prepare("INSERT INTO crawler_daily VALUES ('2026-10-13','unverified:Meta-ExternalAgent','probe','4xx',1)").run();
  assert.equal((raw.prepare('SELECT count FROM crawler_daily WHERE bot = ?').get('GPTBot') as { count: number }).count, 7);
  assert.equal(raw.prepare("SELECT name FROM sqlite_master WHERE name = 'crawler_daily_new'").get(), undefined);
  const list = /\bkind TEXT NOT NULL CHECK\(kind IN \(([^)]*)\)\)/.exec((raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'crawler_daily'").get() as { sql: string }).sql)?.[1].split(',').map(s => s.trim().replace(/'/g, ''));
  assert.deepEqual(list, [...PAGE_KINDS]);
});
