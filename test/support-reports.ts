import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LoginService, DEFAULT_LIMITS } from '../src/accounts/login.js';

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const b64 = (bytes: Buffer) => bytes.toString('base64');
const objectKey = () => crypto.randomBytes(32).toString('hex');
const KEY = 'test-gateway-key-not-real';

const hidden = (text: string, secrets: string[]) => {
  assert.doesNotMatch(text, /example\.org|secret-shot|filename|object_key|@/);
  for (const secret of secrets) assert.equal(text.includes(secret), false, secret);
};

// #735: the same routes answered in the Worker from D1 and SUPPORT_BUCKET. The owner-or-admin check runs there.
test('edge: reports, links and attachment reads are answered in the Worker, owner or admin only', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { createHash } = await import('node:crypto');
  const { fakeD1 } = await import('./fake-d1.js');
  const { accountDb } = await import('../src/accounts/account-db.js');
  const { d1Sql } = await import('../src/db/sql.js');
  const worker = (await import('../gateway/worker/index.js')).default;
  const HOST = 'site.example', SECRET = 'e'.repeat(43);
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys=ON');
  for (const f of fs.readdirSync('gateway/migrations').filter(f => f.endsWith('.sql')).sort()) raw.exec(fs.readFileSync(path.join('gateway/migrations', f), 'utf8'));
  const objects = new Map<string, { bytes: Uint8Array; type: string }>();
  const bucket = {
    put: async (key: string, bytes: Uint8Array, opts: { httpMetadata: { contentType: string } }) => { objects.set(key, { bytes, type: opts.httpMetadata.contentType }); },
    get: async (key: string) => { const hit = objects.get(key); return hit ? { arrayBuffer: async () => hit.bytes.buffer.slice(hit.bytes.byteOffset, hit.bytes.byteOffset + hit.bytes.byteLength) } : null; },
    delete: async (key: string) => { objects.delete(key); },
  };
  const upstream: string[] = [];
  const env: Record<string, unknown> = {
    DB: fakeD1(raw), ALLOWED_HOSTS: HOST, ACCOUNT_SECRET: SECRET, GATEWAY_KEY: KEY, UPSTREAM_ORIGIN: 'https://origin.example',
    SUPPORT_BUCKET: bucket, EDGE_ROUTES: 'admin-session,support',
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => { upstream.push(String(input)); return new Response('origin', { status: 599 }); }) as typeof fetch;
  try {
    const codes: string[] = [];
    const login = new LoginService(accountDb(d1Sql(fakeD1(raw))), SECRET, () => async (_to: string, code: string) => { codes.push(code); return true; }, DEFAULT_LIMITS);
    const signIn = async (email: string) => {
      await login.start(email, '198.51.100.10');
      const v = await login.verify(email, codes.at(-1)!);
      if (v.status !== 'ok') throw new Error(v.status);
      return v;
    };
    const owner = await signIn('owner@example.org');
    const other = await signIn('other@example.org');
    const adminToken = 'a'.repeat(64);
    raw.prepare('INSERT INTO admin_sessions(token_hash, expires_at) VALUES (?, ?)').run(createHash('sha256').update(adminToken).digest('hex'), '2099-01-01T00:00:00.000Z');
    const cookie = `qb_user=${owner.token}`, otherCookie = `qb_user=${other.token}`, admin = `qb_dash=${adminToken}`;
    const call = (method: string, p: string, opts: { body?: unknown; cookie?: string; origin?: string } = {}) => worker.fetch(new Request(`https://${HOST}${p}`, {
      method,
      headers: { 'x-real-ip': '203.0.113.5', origin: opts.origin ?? `https://${HOST}`, ...(opts.cookie ? { cookie: opts.cookie } : {}), ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    }), env);
    const count = (table: string) => (raw.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    const report = { description: '页面打不开', filename: 'secret-shot.png', attachment: { type: 'image/png', data: `data:image/png;base64,${b64(png)}` } };

    assert.equal((await call('POST', '/api/support/reports', { body: report })).status, 401, 'logged out');
    assert.equal((await call('POST', '/api/support/reports', { body: report, cookie: admin })).status, 401, 'an admin session is not an account');
    assert.equal((await call('POST', '/api/support/reports', { body: report, cookie, origin: 'https://evil.example' })).status, 403, 'CSRF');
    const forged = await call('POST', '/api/support/reports', { body: { description: '伪造', attachment: { contentType: 'image/png', size: 8, objectKey: objectKey() } }, cookie });
    assert.equal(forged.status, 400, 'a client-supplied key is not stored');
    const wrongType = await call('POST', '/api/support/reports', { body: { description: '类型不对', attachment: { type: 'application/pdf', data: b64(png) } }, cookie });
    assert.equal(wrongType.status, 400);
    assert.equal((await wrongType.json()).code, 'unsupported');
    assert.equal(count('support_reports'), 0);
    assert.equal(objects.size, 0);

    const ok = await call('POST', '/api/support/reports', { body: report, cookie });
    assert.equal(ok.status, 200);
    const reportId = (await ok.json()).id;
    assert.equal(objects.size, 1);
    const [storedKey] = [...objects.keys()];
    assert.equal((raw.prepare('SELECT object_key FROM support_attachments').get() as { object_key: string }).object_key, storedKey);
    assert.equal((await call('POST', '/api/support/reports', { body: { description: '只有文字' }, cookie })).status, 200);

    const mine = await (await call('GET', '/api/support/reports', { cookie })).json() as { items: { id: string; attachments: { id: string }[] }[] };
    hidden(JSON.stringify(mine), [storedKey, 'secret-shot.png']);
    assert.equal(mine.items.length, 2);
    const attachmentId = mine.items.find(item => item.id === reportId)!.attachments[0].id;
    assert.equal(((await (await call('GET', '/api/support/reports', { cookie: otherCookie })).json()) as { items: unknown[] }).items.length, 0);
    assert.equal((await call('GET', '/api/support/reports')).status, 401);
    assert.equal((await call('GET', '/api/support/reports?scope=admin', { cookie })).status, 401, 'admin list, signed-in reader');
    const adminList = JSON.stringify(await (await call('GET', '/api/support/reports?scope=admin', { cookie: admin })).json());
    hidden(adminList, [storedKey, 'secret-shot.png']);
    assert.match(adminList, /页面打不开/);

    assert.equal((await call('POST', `/api/support/attachments/${attachmentId}/link`, { body: {}, cookie: otherCookie })).status, 404, 'another account cannot mint a link');
    const link = await (await call('POST', `/api/support/attachments/${attachmentId}/link`, { body: {}, cookie })).json() as { href: string };
    assert.equal(link.href.includes(storedKey), false);
    const bytes = await call('GET', link.href, { cookie });
    assert.equal(bytes.status, 200);
    assert.equal(bytes.headers.get('content-type'), 'image/png');
    assert.equal(bytes.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Buffer.from(await bytes.arrayBuffer()), png);
    assert.equal((await call('GET', link.href, { cookie: admin })).status, 200, 'admin');
    assert.equal((await call('GET', link.href)).status, 401, 'logged out, even with a valid link');
    assert.equal((await call('GET', link.href, { cookie: otherCookie })).status, 404, 'another account, even with a valid link');
    assert.equal((await call('GET', link.href.replace(/sig=[0-9a-f]{4}/, 'sig=0000'), { cookie })).status, 403, 'a bad signature');
    assert.equal((await call('GET', `/api/support/attachments/${attachmentId}`, { cookie })).status, 403, 'no signature');

    const unbound = await worker.fetch(new Request(`https://${HOST}/api/support/reports`, { method: 'POST', headers: { cookie, origin: `https://${HOST}`, 'content-type': 'application/json' }, body: JSON.stringify(report) }), { ...env, SUPPORT_BUCKET: undefined });
    assert.equal(unbound.status, 503, 'no binding: a report with a file is refused before any row');
    assert.equal(count('support_reports'), 2);
    assert.deepEqual(upstream, [], 'nothing went to the origin');
  } finally { globalThis.fetch = realFetch; }
});
