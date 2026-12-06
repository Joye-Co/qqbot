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
import { BindingService } from '../src/accounts/binding.js';

// #324 step 3b: the Worker answers /api/auth/* from D1 with the same code as the origin (src/accounts/auth-api.ts).
const HOST = 'site.example', SECRET = 'k'.repeat(43);
const T0 = Date.parse('2026-10-06T08:00:00Z');

/** A D1 built from the real migration files, so the Worker runs on the schema D1 will have. */
function database() {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys=ON');
  for (const f of fs.readdirSync('gateway/migrations').filter(f => f.endsWith('.sql')).sort()) raw.exec(fs.readFileSync(path.join('gateway/migrations', f), 'utf8'));
  return raw;
}
function setup(over: Record<string, unknown> = {}) {
  const raw = database(), mails: { to: string[]; subject: string; text: string }[] = [], clock = { now: T0 };
  const limits: string[] = [];
  const env: Record<string, unknown> = {
    DB: fakeD1(raw), ACCOUNTS_AT_EDGE: '1', ALLOWED_HOSTS: HOST, ACCOUNT_SECRET: SECRET,
    MAIL_FROM: '夹夹 <login@mail.example.org>', MAIL_TOKEN: 're_test', PUBLIC_SITE_URL: `https://${HOST}/`,
    AUTH_LIMIT: { limit: async ({ key }: { key: string }) => { limits.push(key); return { success: true }; } },
    ...over,
  };
  const fetchMail = async (_url: string, init: RequestInit) => { mails.push(JSON.parse(String(init.body))); return new Response('{"id":"x"}', { status: 200 }); };
  const call = async (method: string, pathname: string, opts: { body?: unknown; cookie?: string; origin?: string; host?: string } = {}) => {
    const headers: Record<string, string> = { 'x-real-ip': '198.51.100.7' };
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (opts.cookie) headers.cookie = `qb_user=${opts.cookie}`;
    headers.origin = opts.origin ?? `https://${opts.host ?? HOST}`;
    const req = new Request(`https://${opts.host ?? HOST}${pathname}`, { method, headers, ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}) });
    const res = (await handleAuth(req, env, { now: () => clock.now, fetch: fetchMail as any }))!;
    return { status: res.status, body: await res.json().catch(() => null), cookie: res.headers.get('set-cookie') };
  };
  const codeOf = (i: number) => /验证码[^\d]*(\d{6})/.exec(mails[i].text)![1];
  const tokenFrom = (setCookie: string | null) => /qb_user=([^;]+)/.exec(setCookie ?? '')![1];
  return { raw, env, mails, clock, call, codeOf, tokenFrom, limits };
}

test('edge accounts: email login, session, QQ binding code and logout, all from D1', async () => {
  const s = setup();
  assert.equal((await s.call('POST', '/api/auth/email/start', { body: { email: 'Reader@Example.org' } })).status, 200);
  assert.deepEqual(s.mails[0].to, ['reader@example.org']);
  assert.match(s.mails[0].text, new RegExp(`https://${HOST}/login#token=`), 'the link carries the token in the fragment (#342)');
  const ok = await s.call('POST', '/api/auth/email/verify', { body: { email: 'reader@example.org', code: s.codeOf(0) } });
  assert.equal(ok.status, 200);
  assert.equal((ok.body as { created?: boolean }).created, true);
  assert.match(ok.cookie!, /^qb_user=[\w-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=2592000; Secure$/);
  const token = s.tokenFrom(ok.cookie);
  const me = (await s.call('GET', '/api/auth/me', { cookie: token })).body as { loggedIn: boolean; tier: string; email: string; id: string };
  assert.deepEqual({ loggedIn: me.loggedIn, tier: me.tier, email: me.email }, { loggedIn: true, tier: 'email', email: 'r***@example.org' });
  assert.equal((me as { isAdmin?: boolean }).isAdmin, false, 'no ADMIN_EMAILS: nobody is an admin');
  assert.match(me.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  const bind = await s.call('POST', '/api/auth/qq/bind', { cookie: token, body: {} });
  assert.equal(bind.status, 200);
  assert.match((bind.body as any).code, /^[A-Z2-9]{8}$/);
  assert.deepEqual((await s.call('GET', '/api/auth/qq', { cookie: token })).body, { bound: false, pending: false });
  assert.deepEqual((await s.call('GET', '/api/auth/qq/history', { cookie: token })).body, { items: [] });
  assert.equal((await s.call('POST', '/api/auth/logout', { cookie: token, body: {} })).status, 200);
  const gone = await s.call('GET', '/api/auth/me', { cookie: token });
  assert.equal(gone.status, 200);
  assert.deepEqual(gone.body, { loggedIn: false });
  // Everything landed in the D1 database, keyed and hashed as at the origin.
  assert.equal((s.raw.prepare('SELECT count(*) AS n FROM users').get() as { n: number }).n, 1);
  assert.doesNotMatch(JSON.stringify(s.raw.prepare('SELECT * FROM email_codes').all()), new RegExp(s.codeOf(0)));
});

test('ADMIN_EMAILS marks only listed addresses; an empty list marks nobody', async () => {
  const listed = setup({ ADMIN_EMAILS: ' Admin@Example.org, other@example.com ' });
  await listed.call('POST', '/api/auth/email/start', { body: { email: 'admin@example.org' } });
  const ok = await listed.call('POST', '/api/auth/email/verify', { body: { email: 'admin@example.org', code: listed.codeOf(0) } });
  const me = (await listed.call('GET', '/api/auth/me', { cookie: listed.tokenFrom(ok.cookie) })).body as { isAdmin?: boolean; email?: string };
  assert.equal(me.isAdmin, true);
  assert.equal(me.email, 'a***@example.org', 'the allowlist never replaces the masked address');
  const blank = setup({ ADMIN_EMAILS: '  , ' });
  await blank.call('POST', '/api/auth/email/start', { body: { email: 'admin@example.org' } });
  const none = await blank.call('POST', '/api/auth/email/verify', { body: { email: 'admin@example.org', code: blank.codeOf(0) } });
  assert.equal(((await blank.call('GET', '/api/auth/me', { cookie: blank.tokenFrom(none.cookie) })).body as { isAdmin?: boolean }).isAdmin, false);
});

test('edge accounts share the origin\'s keyed hashes: a code issued at the edge verifies at the origin, so moving data keeps live codes', async () => {
  const s = setup();
  await s.call('POST', '/api/auth/email/start', { body: { email: 'a@example.org' } });
  const origin = new LoginService(accountDb(nodeSql(s.raw)), SECRET, () => undefined, undefined, () => T0);
  assert.equal((await origin.verify('a@example.org', s.codeOf(0))).status, 'ok');
});

test('edge accounts fail closed: other hosts, no database or secret, cross-site posts, oversize bodies', async () => {
  const s = setup();
  assert.equal((await s.call('GET', '/api/auth/me', { host: 'qqbot.someone.workers.dev' })).status, 404);
  assert.equal((await s.call('POST', '/api/auth/email/start', { body: { email: 'a@example.org' }, origin: 'https://evil.example' })).status, 403);
  for (const over of [{ DB: undefined }, { ACCOUNT_SECRET: '' }, { ACCOUNT_SECRET: 'short' }])
    assert.equal((await setup(over).call('GET', '/api/auth/me')).status, 503, JSON.stringify(Object.keys(over)));
  const big = await s.call('POST', '/api/auth/email/start', { body: { email: 'x'.repeat(70_000) } });
  assert.equal(big.status, 400);
  assert.equal(s.mails.length, 0);
  // No mail provider configured: login is unavailable, nothing else breaks.
  assert.equal((await setup({ MAIL_TOKEN: undefined }).call('POST', '/api/auth/email/start', { body: { email: 'a@example.org' } })).status, 503);
});

test('edge accounts: the per-IP brake answers 429 before any database work', async () => {
  const s = setup({ AUTH_LIMIT: { limit: async () => ({ success: false }) } });
  const r = await s.call('POST', '/api/auth/email/start', { body: { email: 'a@example.org' } });
  assert.equal(r.status, 429);
  assert.equal((s.raw.prepare("SELECT count(*) AS n FROM rate_counters WHERE namespace LIKE 'login:%'").get() as { n: number }).n, 0);
  const ok = setup();
  await ok.call('POST', '/api/auth/email/start', { body: { email: 'a@example.org' } });
  assert.deepEqual(ok.limits, ['198.51.100.7'], 'keyed by the edge-supplied client IP');
});

test('#368: staging issues a prefixed binding code; production stays at 8 characters', async () => {
  const issue = async (over: Record<string, unknown> = {}) => {
    const s = setup(over);
    assert.equal((await s.call('POST', '/api/auth/email/start', { body: { email: 'reader@example.org' } })).status, 200);
    const ok = await s.call('POST', '/api/auth/email/verify', { body: { email: 'reader@example.org', code: s.codeOf(0) } });
    const bind = await s.call('POST', '/api/auth/qq/bind', { cookie: s.tokenFrom(ok.cookie), body: {} });
    assert.equal(bind.status, 200);
    return (bind.body as { code: string }).code;
  };
  assert.match(await issue(), /^[A-Z2-9]{8}$/);
  assert.match(await issue({ ENVIRONMENT: 'staging' }), /^S[A-Z2-9]{8}$/);
});

test('staging marks the login mail as a test', async () => {
  const s = setup({ ENVIRONMENT: 'staging' });
  await s.call('POST', '/api/auth/email/start', { body: { email: 'a@example.org' } });
  assert.match(s.mails[0].subject, /^\[测试\] /);
});

test('/api/auth/* is always answered from D1 in the Worker without ACCOUNTS_AT_EDGE (#1742)', async (t) => {
  const seen: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => { seen.push(String(url)); return new Response('{}', { status: 200 }); });
  const env = { ALLOWED_HOSTS: HOST, DB: fakeD1(database()), ACCOUNT_SECRET: SECRET, ASSETS: { fetch: async () => new Response('x') } };
  const on = await worker.fetch(new Request(`https://${HOST}/api/auth/me`), env as any);
  assert.equal(on.status, 200);
  assert.deepEqual(await on.json(), { loggedIn: false });
  assert.deepEqual(seen, []);
  assert.equal(on.headers.get('cache-control'), 'no-store');
});

// #1317: a signed-in /api/auth/me says which account-page features this Worker answers, so the pages do not probe paths that are off.
async function meFor(over: Record<string, unknown>) {
  const s = setup(over);
  await s.call('POST', '/api/auth/email/start', { body: { email: 'reader@example.org' } });
  const ok = await s.call('POST', '/api/auth/email/verify', { body: { email: 'reader@example.org', code: s.codeOf(0) } });
  return (await s.call('GET', '/api/auth/me', { cookie: s.tokenFrom(ok.cookie) })).body as { features?: unknown };
}

test('edge accounts: /api/auth/me reflects migrated Worker groups and feature flags (#1742)', async () => {
  assert.deepEqual((await meFor({})).features, { profile: false, mcpKeys: true, mcpClients: false });
  assert.deepEqual(
    (await meFor({ MEMBER_PROFILES: 'on', MCP_ENABLED: '1' })).features,
    { profile: true, mcpKeys: true, mcpClients: true },
  );
  assert.deepEqual((await meFor({ MEMBER_PROFILES: 'on' })).features, { profile: true, mcpKeys: true, mcpClients: false });
});

test('mailer validates supported providers and rejects unknown ones', async () => {
  const { PROVIDERS, validateProvider } = await import('../src/accounts/mailer.js');
  assert.deepEqual(PROVIDERS, ['resend', 'postmark']);
  assert.deepEqual(validateProvider('resend', { from: 'noreply@example.org', token: 're_test' }), { from: 'noreply@example.org', token: 're_test' });
  assert.deepEqual(validateProvider('postmark', { from: 'noreply@example.org', token: 'pm_test' }), { from: 'noreply@example.org', token: 'pm_test' });
  assert.throws(() => validateProvider('unknown-provider', { from: 'noreply@example.org', token: 'test_token' }), /unknown provider/);
});
