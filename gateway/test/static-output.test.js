import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectStaticOutput } from '../scripts/static-output.mjs';
import worker, { HEADER_RULES } from '../worker/index.js';
import { ROBOTS, SITE_FILES } from '../lib/site-files.js';
test('static output rejects source, data, maps, unhashed assets and symlinks', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-static-'));
  try {
    fs.mkdirSync(path.join(root, 'assets')); fs.writeFileSync(path.join(root, 'index.html'), '<script src="/assets/index-abcdefgh.js"></script>');
    fs.writeFileSync(path.join(root, 'assets/index-abcdefgh.js'), '');
    assert.equal(collectStaticOutput(root).length, 2);
    // #1002: the prerendered 更新公告 shell is publishable, under the same no-inline-script rule.
    fs.writeFileSync(path.join(root, 'updates.html'), '<script src="/assets/index-abcdefgh.js"></script><article id="updates-ssr"></article>');
    assert.deepEqual(collectStaticOutput(root), ['assets/index-abcdefgh.js', 'index.html', 'updates.html']);
    fs.writeFileSync(path.join(root, 'updates.html'), '<script>alert(1)</script>');
    assert.throws(() => collectStaticOutput(root), /Inline scripts/);
    fs.unlinkSync(path.join(root, 'updates.html'));
    for (const name of ['updates.htm', 'other.html']) {
      fs.writeFileSync(path.join(root, name), ''); assert.throws(() => collectStaticOutput(root)); fs.unlinkSync(path.join(root, name));
    }
    for (const name of ['config.local.json', 'release-announcement.json', 'src.ts', 'assets/index-abcdefgh.js.map', 'assets/app.js']) {
      fs.writeFileSync(path.join(root, name), ''); assert.throws(() => collectStaticOutput(root)); fs.unlinkSync(path.join(root, name));
    }
    fs.symlinkSync(path.join(root, 'index.html'), path.join(root, 'assets/leak-abcdefgh.js'));
    assert.throws(() => collectStaticOutput(root));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
const WORKER_CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
function assertNoNewWildcard(csp) {
  assert.equal(typeof csp, 'string');
  assert.doesNotMatch(csp, /\*/);
  for (const source of csp.split(';').flatMap((part) => part.trim().split(/\s+/).slice(1))) {
    assert.equal(/^(https?|wss?|blob):$/.test(source), false, source);
  }
}
test('the CSP stays strict', async () => {
  const csp = HEADER_RULES[0].headers.find(([k]) => k === 'Content-Security-Policy')[1];
  assert.equal(csp, WORKER_CSP);
  assert.match(csp, /script-src 'self';/);
  assert.match(csp, /font-src 'self' data:/);
  assert.match(csp, /connect-src 'self';/);
  assert.doesNotMatch(csp, /cloudflareinsights/, 'umami is the only analytics source (#793)');
  assertNoNewWildcard(csp);
  assert.doesNotMatch(csp, /nonce-|unsafe-eval/);
  assert.deepEqual(HEADER_RULES.at(-1).headers, [['Cache-Control', 'no-store'], ['X-Robots-Tag', 'noindex']]);
  const assets = { fetch: async () => new Response('<html></html>', { status: 200, headers: { 'content-security-policy': "default-src 'self'; font-src 'self'" } }) };
  const baseEnv = { GATEWAY_KEY: 'k', UPSTREAM_ORIGIN: 'https://origin.example', ALLOWED_HOSTS: 'qq.example', ASSETS: assets };
  for (const extra of [{}, { ENVIRONMENT: 'staging', ROBOTS_NOINDEX: '1' }]) {
    const res = await worker.fetch(new Request('https://qq.example/'), { ...baseEnv, ...extra });
    assert.equal(res.status, 200, JSON.stringify(extra));
    const header = res.headers.get('content-security-policy');
    assert.equal(header, WORKER_CSP, JSON.stringify(extra));
    assertNoNewWildcard(header);
  }
});
test('static output publishes the fixed site icons and share card (#276), nothing else at the root', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-static-'));
  try {
    fs.writeFileSync(path.join(root, 'index.html'), '<link rel="icon" href="/favicon.svg">');
    fs.writeFileSync(path.join(root, 'robots.txt'), ROBOTS);
    for (const name of SITE_FILES) fs.writeFileSync(path.join(root, name), '');
    assert.deepEqual(collectStaticOutput(root), ['apple-touch-icon.png', 'favicon.ico', 'favicon.svg', 'index.html', 'mail-mascot.png', 'og.png', 'robots.txt']);
    // #1035: the newest release for the Worker's release mail goes into the bundle, read through ASSETS only.
    fs.writeFileSync(path.join(root, 'release-latest.json'), '{}');
    assert.ok(collectStaticOutput(root).includes('release-latest.json'));
    fs.unlinkSync(path.join(root, 'release-latest.json'));
    for (const name of ['og.jpg', 'favicon.png', 'manifest.json', 'release-notes.json']) {
      fs.writeFileSync(path.join(root, name), ''); assert.throws(() => collectStaticOutput(root), name); fs.unlinkSync(path.join(root, name));
    }
    fs.writeFileSync(path.join(root, 'robots.txt'), 'User-agent: *\nAllow: /\n');
    assert.throws(() => collectStaticOutput(root), /robots/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('site files match the UI build; production robots is open except private paths', () => {
  const ui = fs.readFileSync(new URL('../../dashboard-ui/site-images.ts', import.meta.url), 'utf8');
  assert.deepEqual(JSON.parse(ui.match(/SITE_IMAGES = (\[[^\]]*\])/)[1].replaceAll("'", '"')), SITE_FILES);
  assert.equal(fs.readFileSync(new URL('../public/robots.txt', import.meta.url), 'utf8'), ROBOTS);
  const groups = ROBOTS.trim().split(/\n\n+/);
  assert.equal(groups.length, 1, "one group for every crawler, AI crawlers included");
  assert.match(groups[0], /^User-agent: \*\n/);
  const rules = groups[0].split("\n").slice(1);
  assert.ok(!rules.includes("Disallow: /"), "the site is not closed");
  for (const path of ["/api/", "/admin", "/account", "/login", "/home", "/search"]) assert.ok(rules.includes(`Disallow: ${path}`), path);
  assert.deepEqual(rules.filter((rule) => rule.startsWith("Allow:")), ["Allow: /api/public/"]);
  assert.doesNotMatch(ROBOTS, /GPTBot|ClaudeBot|PerplexityBot|Google-Extended|Bytespider|CCBot/i, "no crawler is singled out");
});
