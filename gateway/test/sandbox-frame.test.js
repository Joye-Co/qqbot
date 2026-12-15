// The sandbox proxy page: model-made HTML and MCP Apps run here, never with the site's origin or network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/index.js';
import { SANDBOX_FRAME_PATH } from '../lib/sandbox-frame.js';

const env = { GATEWAY_KEY: 'k', UPSTREAM_ORIGIN: 'https://origin.example', ALLOWED_HOSTS: 'qq.example', ASSETS: { fetch: async () => new Response('<html></html>', { status: 200 }) } };

test('the proxy page is its own sandbox: no network, framed only by the site, scripts inline only', async () => {
  const res = await worker.fetch(new Request(`https://qq.example${SANDBOX_FRAME_PATH}`), env);
  assert.equal(res.status, 200);
  const csp = res.headers.get('content-security-policy');
  for (const part of ["default-src 'none'", "connect-src 'none'", "frame-src 'none'", "form-action 'none'", "base-uri 'none'", "frame-ancestors 'self'", 'sandbox allow-scripts']) assert.ok(csp.includes(part), part);
  assert.doesNotMatch(csp, /allow-same-origin|unsafe-eval|script-src[^;]*'self'/);
  assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
  const html = await res.text();
  assert.match(html, /e\.source!==window\.parent/, 'only the parent window may hand it HTML');
  assert.match(html, /ui\/notifications\/sandbox-proxy-ready/);
  assert.equal((await worker.fetch(new Request(`https://qq.example${SANDBOX_FRAME_PATH}`, { method: 'POST' }), env)).status, 405);
});

test('site pages may frame the proxy and nothing else may frame the site', async () => {
  const csp = (await worker.fetch(new Request('https://qq.example/'), env)).headers.get('content-security-policy');
  assert.match(csp, /frame-src 'self';/);
  assert.match(csp, /frame-ancestors 'none'/);
});
