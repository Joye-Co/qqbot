// 群友点子墙（#1283）：独立表 idea_wall（0080）、公开读只看 published、后台录入/发布/撤回、不进知识库不动 MCP。数据都是编出来的。
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { fakeD1 } from './fake-d1.js';
import worker from '../gateway/worker/index.js';
import { ROUTE_GROUPS } from '../gateway/worker/route-table.js';
import { isSpaDocument } from '../gateway/lib/spa-routes.js';
import { TEXT_MAX, cleanIdea, ideaView, rescanIdea } from '../gateway/lib/idea-wall.js';

const HOST = 'staging.example';
const SCHEMA = `${fs.readFileSync(new URL('../gateway/migrations/0080_idea_wall.sql', import.meta.url), 'utf8')}
CREATE TABLE admin_sessions (token_hash TEXT PRIMARY KEY, expires_at TEXT NOT NULL) STRICT;`;
const TOKEN = 'b'.repeat(64);
const COOKIE = `qb_dash=${TOKEN}`;
const db0 = () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  db.prepare('INSERT INTO admin_sessions VALUES (?, ?)').run(createHash('sha256').update(TOKEN).digest('hex'), '2999-01-01T00:00:00.000Z');
  return db;
};
const env = (db: DatabaseSync, over: Record<string, unknown> = {}) => ({ GATEWAY_KEY: 'k', UPSTREAM_ORIGIN: 'https://origin.example', ALLOWED_HOSTS: HOST, ASSETS: { fetch: async () => new Response('x') }, EDGE_ROUTES: 'public-ideas,admin-ideas,admin-session', DB: fakeD1(db), ...over }) as never;
let seen = 0;
const req = (p: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set('x-real-ip', `198.51.${(seen >> 8) & 255}.${seen++ & 255}`);
  return new Request(`https://${HOST}${p}`, { ...init, headers });
};
const pub = (e: never) => worker.fetch(req('/api/public/ideas'), e);
const adminGet = (e: never, cookie: string | null = COOKIE) => worker.fetch(req('/api/admin/ideas', { headers: cookie ? { cookie } : {} }), e);
const adminPost = (e: never, body: object, cookie: string | null = COOKIE) => worker.fetch(req('/api/admin/ideas', { method: 'POST', headers: { cookie: cookie ?? '', 'content-type': 'application/json' }, body: JSON.stringify(body) }), e);
const names = async (res: Response) => ((await res.json()) as { items: { text: string }[] }).items.map(i => i.text);
const row = (db: DatabaseSync, text: string, status: string, nick = '', at = '2026-10-30T01:02:03.000Z') =>
  Number(db.prepare('INSERT INTO idea_wall (text, nick, status, submitted_at) VALUES (?, ?, ?, ?)').run(text, nick, status, at).lastInsertRowid);

test('the migration is a separate table with exactly pending / published / withdrawn, and rejects anything else', () => {
  const db = db0();
  assert.throws(() => row(db, '点子', 'draft'));
  assert.throws(() => row(db, '', 'pending'));
  assert.throws(() => row(db, 'x'.repeat(TEXT_MAX + 1), 'pending'));
  assert.throws(() => db.prepare("INSERT INTO idea_wall (text, status, submitted_at) VALUES ('a', 'pending', 'yesterday')").run());
  const columns = (db.prepare('PRAGMA table_info(idea_wall)').all() as { name: string }[]).map(c => c.name);
  assert.deepEqual(columns, ['id', 'text', 'nick', 'status', 'submitted_at', 'reviewed_at'], 'no QQ id, group id or message link column');
  assert.equal(row(db, '做一个自动比价的 agent', 'pending'), 1);
});

test('only published ideas are public; pending and withdrawn are invisible; public never shows the admin-entered nick', async () => {
  const db = db0();
  row(db, '待审的点子', 'pending');
  row(db, '撤回的点子', 'withdrawn');
  row(db, '自动买菜的 agent', 'published', '小明', '2026-10-29T00:00:00.000Z');
  row(db, '审 PDF 的 agent', 'published', '', '2026-10-30T00:00:00.000Z');
  const res = await pub(env(db));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { items: { id: number; text: string; date: string }[]; total: number };
  assert.deepEqual(body.items.map(i => [i.text, i.date]), [['审 PDF 的 agent', '2026-10-30'], ['自动买菜的 agent', '2026-10-29']], 'newest first');
  assert.equal(body.total, 2);
  assert.deepEqual(Object.keys(body.items[0]).sort(), ['date', 'id', 'text'], 'no status, no submitter id, no nick');
  assert.ok(!JSON.stringify(body).includes('小明'), 'the admin-entered nick never reaches the public API');
  assert.equal((await worker.fetch(req('/api/public/ideas?x=1'), env(db))).status, 400);
  assert.equal((await worker.fetch(req('/api/public/ideas', { method: 'POST', body: '{}' }), env(db))).status, 405);
});

test('a published row that fails the scan is dropped from the public list (defence in depth)', async () => {
  const db = db0();
  row(db, '正常的点子', 'published');
  row(db, '加我 80861001 聊聊', 'published');
  row(db, '联系 a@b.co', 'published');
  row(db, '看 https://evil.example', 'published');
  assert.deepEqual(await names(await pub(env(db))), ['正常的点子']);
  assert.equal(rescanIdea({ id: 1, text: '电话 13800138000', date: '2026-10-30' }), undefined);
  assert.equal(ideaView({ id: 1, text: 'x', status: 'pending', submitted_at: '2026-10-30T00:00:00.000Z' }), undefined);
});

test('the public route runs on the Worker, and a missing table is an empty wall', async () => {
  const bare = new DatabaseSync(':memory:');
  const res = await pub(env(bare));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { items: [], total: 0 });
});

test('admin: sign-in required for list, create and status changes', async () => {
  const e = env(db0());
  assert.equal((await adminGet(e, null)).status, 401);
  assert.equal((await adminPost(e, { action: 'create', text: '点子' }, null)).status, 401);
  assert.equal((await adminPost(e, { action: 'publish', id: 1 }, null)).status, 401);
});

test('admin: create is always pending; publish shows it; withdraw hides it again; wrong transitions are 409', async () => {
  const db = db0();
  const e = env(db);
  const created = await adminPost(e, { action: 'create', text: '  想搭一个自动点外卖叠券的 agent  ', nick: '小红' });
  assert.equal(created.status, 201);
  const made = ((await created.json()) as { items: { id: number; state: string; text: string; nick: string }[] }).items[0];
  assert.deepEqual([made.state, made.text, made.nick], ['pending', '想搭一个自动点外卖叠券的 agent', '小红']);
  assert.deepEqual(await names(await pub(e)), []);
  assert.equal((await adminPost(e, { action: 'withdraw', id: made.id })).status, 409, 'a pending idea has nothing to withdraw');
  const published = await adminPost(e, { action: 'publish', id: made.id });
  assert.equal(published.status, 200);
  assert.equal(((await published.json()) as { items: { state: string }[] }).items[0].state, 'published');
  assert.deepEqual(await names(await pub(e)), ['想搭一个自动点外卖叠券的 agent']);
  assert.equal((await adminPost(e, { action: 'publish', id: made.id })).status, 409);
  assert.equal((await adminPost(e, { action: 'withdraw', id: made.id })).status, 200);
  assert.deepEqual(await names(await pub(e)), [], 'withdrawn is gone from the public API');
  assert.equal((await adminPost(e, { action: 'publish', id: made.id })).status, 200, 'a withdrawn idea can be shown again');
  const list = (await (await adminGet(e)).json()) as { items: { id: number; state: string; text: string }[] };
  assert.deepEqual(list.items.map(i => i.state), ['published']);
  assert.equal((await adminPost(e, { action: 'publish', id: 999 })).status, 404);
  assert.equal((await adminPost(e, { action: 'publish', id: 'x' })).status, 400);
  assert.equal((await adminPost(e, { action: 'delete', id: 1 })).status, 400);
});

test('admin: create refuses numbers, emails, WeChat ids and links instead of rewriting them', async () => {
  const e = env(db0());
  for (const body of [
    { action: 'create', text: '加我 QQ 80861001' }, { action: 'create', text: '写到 a@b.co' }, { action: 'create', text: '看 https://x.example' },
    { action: 'create', text: '好点子', nick: '微信 abc_123456' }, { action: 'create', text: '' }, { action: 'create', text: 'x'.repeat(TEXT_MAX + 1) },
    { action: 'create', text: '好点子', nick: 'n'.repeat(21) },
  ]) assert.equal((await adminPost(e, body)).status, 422, JSON.stringify(body));
  assert.equal((await adminPost(e, { action: 'create', text: 1 })).status, 422);
  assert.equal(((await (await adminGet(e)).json()) as { items: unknown[] }).items.length, 0, 'nothing was stored');
});

test('admin: a row that fails the scan cannot be published', async () => {
  const db = db0();
  const id = row(db, '联系 a@b.co', 'pending');
  assert.equal((await adminPost(env(db), { action: 'publish', id })).status, 422);
});

test('cleanIdea collapses whitespace and strips control characters; the wall is not a knowledge or MCP surface', () => {
  assert.deepEqual(cleanIdea({ text: '想搭\n一个​  agent', nick: '' }), { text: '想搭 一个 agent', nick: '' });
  // The contract stays untouched: nothing in the MCP tools or the entries module mentions the wall.
  for (const file of ['gateway/worker/mcp-tools.js', 'gateway/worker/mcp.js']) {
    assert.doesNotMatch(fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), /idea[_-]?wall|\/ideas/i, file);
  }
  const groups = ROUTE_GROUPS.filter(g => g.paths.some(p => p.includes('ideas')));
  assert.deepEqual(groups.map(g => g.id).sort(), ['admin-ideas', 'public-ideas']);
  assert.ok(groups.find(g => g.id === 'admin-ideas')?.requires?.includes('admin-session'));
});

test('/ideas is a shell route', () => {
  assert.equal(isSpaDocument('/ideas'), true);
  assert.equal(isSpaDocument('/ideas/'), true, 'a trailing slash is the same page, not a 404');
  assert.equal(isSpaDocument('/ideas/1'), false);
});

test('cleanIdea removes bidi controls and zero-width characters, and they cannot hide a number', () => {
  for (const ch of ['\u202e', '\u202a', '\u202d', '\u2066', '\u2069', '\u200e', '\u200f', '\u061c', '\u200b', '\ufeff']) {
    assert.deepEqual(cleanIdea({ text: `做个${ch}agent`, nick: `小${ch}明` }), { text: '做个agent', nick: '小明' }, `U+${ch.codePointAt(0)!.toString(16)}`);
  }
  assert.equal(cleanIdea({ text: '加我 8\u202e0861\u200b001' }).error, '不要写号码、联系方式和链接', 'a hidden character does not split a number');
});

test('cleanIdea keeps fullwidth punctuation but still scans the NFKC form', () => {
  assert.deepEqual(cleanIdea({ text: '想搭一个比价的 agent，能自动下单！（试试？）', nick: '' }), { text: '想搭一个比价的 agent，能自动下单！（试试？）', nick: '' });
  assert.equal(cleanIdea({ text: '加我 ８０８６１００１' }).error, '不要写号码、联系方式和链接');
  assert.equal(cleanIdea({ text: '写到 ａ＠ｂ．ｃｏ' }).error, '不要写号码、联系方式和链接');
  assert.equal(cleanIdea({ text: '看 ｈｔｔｐｓ://x.example' }).error, '不要写号码、联系方式和链接');
  assert.equal(ideaView({ id: 1, text: '好，点子！', nick: '', status: 'published', submitted_at: '2026-10-30T00:00:00.000Z' })?.text, '好，点子！');
});

test('admin: a stored idea keeps its fullwidth punctuation through create and the public page', async () => {
  const e = env(db0());
  const made = ((await (await adminPost(e, { action: 'create', text: '做个自动点外卖的 agent，要省钱！' })).json()) as { items: { id: number }[] }).items[0];
  await adminPost(e, { action: 'publish', id: made.id });
  assert.deepEqual(await names(await pub(e)), ['做个自动点外卖的 agent，要省钱！']);
});

test('admin: create returns the row it inserted, even when another admin inserts at the same time', async () => {
  const db = db0();
  const real = fakeD1(db);
  let raced = false;
  // 在这次 INSERT 之后、任何「取最后一行」的查询之前，另一个管理员插入了一条。
  const d1 = { ...real, prepare: (q: string) => {
    const stmt = real.prepare(q);
    if (!/^INSERT INTO idea_wall/.test(q) || raced) return stmt;
    raced = true;
    const bind = stmt.bind.bind(stmt);
    stmt.bind = (...args: unknown[]) => {
      const bound = bind(...args);
      const run = bound.run.bind(bound), first = bound.first.bind(bound);
      bound.run = async () => { const r = await run(); db.prepare("INSERT INTO idea_wall (text, status, submitted_at) VALUES ('别人的点子', 'pending', '2026-10-30T00:00:00.000Z')").run(); return r; };
      bound.first = async () => { const r = await first(); db.prepare("INSERT INTO idea_wall (text, status, submitted_at) VALUES ('别人的点子', 'pending', '2026-10-30T00:00:00.000Z')").run(); return r; };
      return bound;
    };
    return stmt;
  } };
  const res = await adminPost(env(db, { DB: d1 }), { action: 'create', text: '我自己的点子' });
  assert.equal(res.status, 201);
  const mine = ((await res.json()) as { items: { text: string }[] }).items;
  assert.deepEqual(mine.map(i => i.text), ['我自己的点子']);
  assert.equal((db.prepare('SELECT count(*) AS n FROM idea_wall').get() as { n: number }).n, 2);
});

const fill = (db: DatabaseSync, n: number, status = 'published') => {
  db.exec('BEGIN');
  const insert = db.prepare('INSERT INTO idea_wall (text, nick, status, submitted_at) VALUES (?, ?, ?, ?)');
  // 每条一个不同的时间，另有一对同一时间的，验证游标按 (时间, id) 走、不丢不重。
  for (let i = 0; i < n; i++) insert.run(`点子 ${i}`, '', status, new Date(Date.UTC(2026, 9, 1) + Math.floor(i / 2) * 1000).toISOString());
  db.exec('COMMIT');
};
type Page = { items: { id: number; text: string }[]; total: number; next?: string };

test('public list pages past 200: next + ?before walks every published idea once, newest first', async () => {
  const db = db0();
  fill(db, 450);
  row(db, '待审的不出现', 'pending', '', '2026-12-01T00:00:00.000Z');
  const e = env(db);
  const seen: number[] = [];
  let url = '/api/public/ideas', pages = 0;
  for (;;) {
    const res = await worker.fetch(req(url), e);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Page;
    pages++;
    seen.push(...body.items.map(i => i.id));
    assert.ok(body.items.length <= 200);
    if (!body.next) break;
    assert.equal(body.items.length, 200, 'only a full page has a next');
    url = `/api/public/ideas?before=${encodeURIComponent(body.next)}`;
  }
  assert.equal(pages, 3);
  assert.equal(seen.length, 450);
  assert.equal(new Set(seen).size, 450, 'no repeats across pages');
  assert.ok(!seen.includes(451), 'pending is never public');
  const first = (await (await pub(e)).json()) as Page;
  assert.equal(first.items.length, 200);
  assert.ok(first.next);
});

test('exactly 200 ideas has no next page; bad cursors and extra params are 400', async () => {
  const db = db0();
  fill(db, 200);
  const e = env(db);
  assert.equal(((await (await pub(e)).json()) as Page).next, undefined);
  for (const q of ['before=x', 'before=', 'before=2026-10-01T00:00:00.000Z', "before=2026-10-01T00:00:00.000Z~1'", 'before=2026-10-01T00:00:00.000Z~0', 'page=2', 'before=2026-10-01T00:00:00.000Z~5&x=1', 'before=2026-10-01T00:00:00.000Z~5&before=2026-10-01T00:00:00.000Z~6'])
    assert.equal((await worker.fetch(req(`/api/public/ideas?${q}`), e)).status, 400, q);
  const empty = await worker.fetch(req('/api/public/ideas?before=2020-01-01T00:00:00.000Z~1'), e);
  assert.deepEqual(await empty.json(), { items: [], total: 0 });
});

test('admin list pages the same way, across all states, and still requires sign-in', async () => {
  const db = db0();
  fill(db, 230, 'pending');
  const e = env(db);
  const first = (await (await adminGet(e)).json()) as Page;
  assert.equal(first.items.length, 200);
  assert.ok(first.next);
  const second = (await (await worker.fetch(req(`/api/admin/ideas?before=${encodeURIComponent(first.next!)}`, { headers: { cookie: COOKIE } }), e)).json()) as Page;
  assert.equal(second.items.length, 30);
  assert.equal(second.next, undefined);
  assert.equal(new Set([...first.items, ...second.items].map(i => i.id)).size, 230);
  assert.equal((await worker.fetch(req(`/api/admin/ideas?before=${encodeURIComponent(first.next!)}`), e)).status, 401);
  assert.equal((await worker.fetch(req('/api/admin/ideas?before=bad', { headers: { cookie: COOKIE } }), e)).status, 400);
});
