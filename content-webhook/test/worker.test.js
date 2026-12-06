import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import { handle } from '../worker/index.js';
import { BLOG_PROJECT, BLOG_TEAM, MAX_BODY, decodeQueueMessage, verifyVercelSignature } from '../lib/contract.js';

const secret = 'offline-fixture-secret-not-a-production-credential';
const event = (id = 'evt_one', deployment = 'dpl_one') => ({
  id, type: 'deployment.promoted', createdAt: 1800000000000,
  payload: {
    team: { id: BLOG_TEAM }, project: { id: BLOG_PROJECT }, user: { id: 'fixture_user' },
    deployment: { id: deployment, name: 'blog', url: 'blog-fixture.vercel.app', meta: {} },
  },
});
const rawOf = (value) => Buffer.from(JSON.stringify(value));
const sign = (raw) => createHmac('sha1', secret).update(raw).digest('hex');
function world(over = {}) {
  const sent = [];
  const queue = { async send(body, opts) { sent.push({ body, opts }); } };
  return { sent, env: { ENVIRONMENT: 'staging', VERCEL_WEBHOOK_SECRET: secret, CONTENT_EVENTS: queue, ...over } };
}
const post = (raw, headers = {}, method = 'POST', path = '/webhooks/vercel/content') => new Request(`https://webhook.example${path}`, {
  method,
  headers: { 'content-type': 'application/json', 'x-vercel-signature': sign(raw), ...headers },
  body: method === 'GET' ? undefined : raw,
});

test('signature pass enqueues text without the user id; failure, replay of a bad signature and a throw do not', async () => {
  const { env, sent } = world();
  const raw = rawOf(event());
  assert.equal((await handle(post(raw), env)).status, 202);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].opts.contentType, 'text');
  assert.equal(sent[0].body.includes('fixture_user'), false);
  assert.equal(decodeQueueMessage(sent[0].body)?.deployment, 'dpl_one');
  assert.equal((await handle(post(raw), env)).status, 202);
  assert.equal(sent.length, 2, 'the worker does not dedupe; the origin does');
  for (const headers of [
    { 'x-vercel-signature': 'ab'.repeat(20) },
    { 'x-vercel-signature': sign(raw).toUpperCase() },
    { 'x-vercel-signature': '' },
  ]) assert.equal((await handle(post(raw, headers), env)).status, 401);
  const doubled = new Headers({ 'content-type': 'application/json' });
  doubled.append('x-vercel-signature', sign(raw));
  doubled.append('x-vercel-signature', sign(raw));
  assert.equal((await handle(new Request('https://webhook.example/webhooks/vercel/content', { method: 'POST', headers: doubled, body: raw }), env)).status, 401);
  assert.equal((await handle(post(Buffer.concat([raw, Buffer.from(' ')]), { 'x-vercel-signature': sign(raw) }), env)).status, 401);
  const broken = world();
  broken.env.CONTENT_EVENTS = { async send() { throw new Error('queue down'); } };
  assert.equal((await handle(post(raw), broken.env)).status, 503);
  assert.equal(sent.length, 2);
});

test('malformed, ignored, oversized and unconfigured requests never enqueue', async () => {
  const { env, sent } = world();
  const signed = (value) => { const raw = rawOf(value); return post(raw); };
  assert.equal((await handle(post(Buffer.from('{')), env)).status, 400);
  assert.equal((await handle(signed({ ...event(), type: 'deployment.ready' }), env)).status, 200);
  const other = event(); other.payload.project.id = 'prj_other';
  assert.equal((await handle(signed(other), env)).status, 200);
  assert.equal((await handle(post(Buffer.alloc(MAX_BODY + 1, 32)), env)).status, 413);
  assert.equal((await handle(post(rawOf(event()), { 'content-type': 'text/plain' }), env)).status, 415);
  assert.equal((await handle(post(rawOf(event()), { 'content-encoding': 'gzip' }), env)).status, 415);
  assert.equal((await handle(post(rawOf(event())), { ...env, VERCEL_WEBHOOK_SECRET: '' })).status, 503);
  assert.equal((await handle(post(rawOf(event())), { ...env, CONTENT_EVENTS: undefined })).status, 503);
  for (const ENVIRONMENT of [undefined, '', 'preview', 'Production']) assert.equal((await handle(post(rawOf(event())), { ...env, ENVIRONMENT })).status, 503);
  assert.equal((await handle(new Request('https://webhook.example/webhooks/vercel/content', { method: 'GET' }), env)).status, 405);
  assert.equal((await handle(post(rawOf(event()), {}, 'POST', '/'), env)).status, 404);
  assert.equal(sent.length, 0);
});

test('Web Crypto HMAC matches node crypto on the raw body', async () => {
  const raw = Buffer.from('{"a":1}');
  const sig = createHmac('sha1', secret).update(raw).digest('hex');
  assert.equal(await verifyVercelSignature(raw, sig, secret), true);
  assert.equal(await verifyVercelSignature(raw, `${sig.slice(0, -1)}${sig.endsWith('0') ? '1' : '0'}`, secret), false);
  assert.equal(await verifyVercelSignature(raw, sig, ''), false);
  const extra = { v: 1, event: { id: 'evt_one', deployment: 'dpl_one', project: BLOG_PROJECT, team: BLOG_TEAM, type: 'deployment.promoted', environment: 'production', createdAt: 1800000000000, user: 'fixture_user' } };
  assert.equal(decodeQueueMessage(JSON.stringify(extra)), null);
});

test('#1032: the production Worker verifies and enqueues by the same rules', async () => {
  const { env, sent } = world({ ENVIRONMENT: 'production' });
  const raw = rawOf(event('evt_prod', 'dpl_prod'));
  assert.equal((await handle(post(raw, { 'x-vercel-signature': 'ab'.repeat(20) }), env)).status, 401);
  assert.equal((await handle(post(raw), env)).status, 202);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].opts.contentType, 'text');
  assert.equal(decodeQueueMessage(sent[0].body)?.deployment, 'dpl_prod');
});
