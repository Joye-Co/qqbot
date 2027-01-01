import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemoryEdgeCache, installEdgeCache, uninstallEdgeCache } from '../src/server/edge-cache.js';
import { CACHEABLE_MARK, withEdgeHtml } from '../gateway/worker/html-edge-cache.js';
import { matchPublicJson, storePublicJson } from '../gateway/worker/public-read-cache.js';

function withSavedCaches(fn: () => Promise<void>): Promise<void> {
  const target = globalThis as unknown as { caches?: unknown };
  const prev = target.caches;
  return fn().finally(() => {
    if (prev === undefined) {
      delete target.caches;
    } else {
      target.caches = prev;
    }
  });
}

function fakeRevisionSql(revision: number) {
  return {
    prepare: () => ({
      bind: () => ({
        first: async () => ({ n: revision }),
      }),
    }),
  };
}

test('MemoryEdgeCache: put and repeated match return independent readable Response clones', async () => {
  const cache = createMemoryEdgeCache();
  const req = new Request('https://example.com/a/123-guide', { method: 'GET' });
  const original = new Response('<html>hello</html>', {
    status: 200,
    statusText: 'OK',
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'public, max-age=300',
      'x-custom': 'preserved',
    },
  });

  await cache.put(req, original);

  // Original response body must remain readable (put clones safely).
  assert.equal(original.bodyUsed, false);
  assert.equal(await original.text(), '<html>hello</html>');

  // Multiple match calls return independent readable clones.
  const hit1 = await cache.match(req);
  const hit2 = await cache.match('https://example.com/a/123-guide');
  const hit3 = await cache.match(new URL('https://example.com/a/123-guide'));

  assert.ok(hit1 && hit2 && hit3);
  assert.equal(hit1.status, 200);
  assert.equal(hit1.statusText, 'OK');
  assert.equal(hit1.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(hit1.headers.get('x-custom'), 'preserved');
  assert.equal(await hit1.text(), '<html>hello</html>');
  assert.equal(await hit2.text(), '<html>hello</html>');
  assert.equal(await hit3.text(), '<html>hello</html>');

  // Mutating headers on a returned response does not affect subsequent hits.
  hit1.headers.set('x-custom', 'mutated');
  const hit4 = await cache.match(req);
  assert.equal(hit4?.headers.get('x-custom'), 'preserved');

  // delete removes the entry and releases byte accounting.
  assert.equal(await cache.delete(req), true);
  assert.equal(await cache.delete(req), false);
  assert.equal(await cache.match(req), undefined);
  assert.equal(cache.size, 0);
  assert.equal(cache.bytes, 0);
});

test('MemoryEdgeCache: only caches GET requests and respects Vary', async () => {
  const cache = createMemoryEdgeCache();
  const postReq = new Request('https://example.com/api/item', { method: 'POST' });
  const headReq = new Request('https://example.com/api/item', { method: 'HEAD' });
  const getReq = new Request('https://example.com/api/item', { method: 'GET' });

  await cache.put(postReq, new Response('posted', { headers: { 'cache-control': 'public, max-age=60' } }));
  await cache.put(headReq, new Response(null, { headers: { 'cache-control': 'public, max-age=60' } }));
  assert.equal(cache.size, 0);
  assert.equal(await cache.match(postReq), undefined);
  assert.equal(await cache.match(headReq), undefined);
  assert.equal(await cache.match(getReq), undefined);
  assert.equal(await cache.delete(postReq), false);

  // Vary: * is never cached.
  await cache.put(getReq, new Response('star', { headers: { 'cache-control': 'public, max-age=60', vary: '*' } }));
  assert.equal(cache.size, 0);

  // Vary: Accept matches only requests with matching Accept header.
  const htmlReq = new Request('https://example.com/doc', { headers: { accept: 'text/html' } });
  const mdReq = new Request('https://example.com/doc', { headers: { accept: 'text/markdown' } });
  await cache.put(htmlReq, new Response('<h1>doc</h1>', { headers: { 'cache-control': 'public, max-age=60', vary: 'Accept' } }));
  assert.equal(await (await cache.match(htmlReq))?.text(), '<h1>doc</h1>');
  assert.equal(await cache.match(mdReq), undefined);

  // Null-body status (204) does not throw on match.
  const emptyReq = new Request('https://example.com/empty');
  await cache.put(emptyReq, new Response(null, { status: 204, headers: { 'cache-control': 'public, max-age=60' } }));
  const emptyHit = await cache.match(emptyReq);
  assert.equal(emptyHit?.status, 204);
});

test('MemoryEdgeCache: TTL expiration and Cache-Control directives (s-maxage, max-age, no-store, private)', async () => {
  let now = 1_000_000;
  const cache = createMemoryEdgeCache({ now: () => now, defaultTtlMs: 30_000, maxTtlMs: 120_000 });

  // no-store, private, no-cache, max-age=0, s-maxage=0 -> not stored.
  const uncacheable = [
    'no-store',
    'private, max-age=300',
    'public, no-cache, max-age=300',
    'public, max-age=0',
    'public, max-age=300, s-maxage=0',
  ];
  for (let i = 0; i < uncacheable.length; i++) {
    const key = `https://example.com/no-cache-${i}`;
    await cache.put(key, new Response('nope', { headers: { 'cache-control': uncacheable[i]! } }));
    assert.equal(await cache.match(key), undefined, `expected ${uncacheable[i]} not to be cached`);
  }
  assert.equal(cache.size, 0);

  // max-age expiration.
  await cache.put('https://example.com/max-age', new Response('v1', {
    headers: { 'cache-control': 'public, max-age=10' },
  }));
  now += 9_999;
  assert.equal(await (await cache.match('https://example.com/max-age'))?.text(), 'v1');
  now += 1;
  assert.equal(await cache.match('https://example.com/max-age'), undefined);
  assert.equal(cache.size, 0);
  assert.equal(cache.bytes, 0);

  // s-maxage takes precedence over max-age.
  await cache.put('https://example.com/s-maxage', new Response('v2', {
    headers: { 'cache-control': 'public, max-age=60, s-maxage=5' },
  }));
  now += 4_999;
  assert.equal(await (await cache.match('https://example.com/s-maxage'))?.text(), 'v2');
  now += 1;
  assert.equal(await cache.match('https://example.com/s-maxage'), undefined);

  // maxTtlMs caps huge max-age values.
  await cache.put('https://example.com/capped', new Response('v3', {
    headers: { 'cache-control': 'public, max-age=999999' },
  }));
  now += 119_999;
  assert.equal(await (await cache.match('https://example.com/capped'))?.text(), 'v3');
  now += 1;
  assert.equal(await cache.match('https://example.com/capped'), undefined);
});

test('MemoryEdgeCache: LRU eviction by entry count and by byte budget', async () => {
  // Entry count LRU.
  const countCache = createMemoryEdgeCache({ maxEntries: 2, maxBytes: 1024 });
  await countCache.put('https://example.com/1', new Response('a', { headers: { 'cache-control': 'public, max-age=60' } }));
  await countCache.put('https://example.com/2', new Response('b', { headers: { 'cache-control': 'public, max-age=60' } }));
  // Touch /1 so /2 becomes least recently used.
  assert.equal(await (await countCache.match('https://example.com/1'))?.text(), 'a');
  await countCache.put('https://example.com/3', new Response('c', { headers: { 'cache-control': 'public, max-age=60' } }));

  assert.equal(countCache.size, 2);
  assert.equal(await countCache.match('https://example.com/2'), undefined);
  assert.equal(await (await countCache.match('https://example.com/1'))?.text(), 'a');
  assert.equal(await (await countCache.match('https://example.com/3'))?.text(), 'c');

  // Byte budget LRU.
  const byteCache = createMemoryEdgeCache({ maxEntries: 10, maxBytes: 10 });
  await byteCache.put('https://example.com/a', new Response('12345', { headers: { 'cache-control': 'public, max-age=60' } }));
  await byteCache.put('https://example.com/b', new Response('67890', { headers: { 'cache-control': 'public, max-age=60' } }));
  assert.equal(byteCache.bytes, 10);

  // Refresh /a so /b is evicted when /c (4 bytes) arrives.
  assert.equal(await (await byteCache.match('https://example.com/a'))?.text(), '12345');
  await byteCache.put('https://example.com/c', new Response('abcd', { headers: { 'cache-control': 'public, max-age=60' } }));
  assert.equal(byteCache.bytes, 9);
  assert.equal(await byteCache.match('https://example.com/b'), undefined);
  assert.equal(await (await byteCache.match('https://example.com/a'))?.text(), '12345');
  assert.equal(await (await byteCache.match('https://example.com/c'))?.text(), 'abcd');

  // Single oversized entry (> maxBytes) is not stored and clears any stale value for that key.
  await byteCache.put('https://example.com/a', new Response('0123456789X', { headers: { 'cache-control': 'public, max-age=60' } }));
  assert.equal(await byteCache.match('https://example.com/a'), undefined);
  assert.equal(byteCache.bytes, 4);
});

test('installEdgeCache is idempotent and integrates with html-edge-cache and public-read-cache', async () => {
  await withSavedCaches(async () => {
    uninstallEdgeCache();

    const sql = fakeRevisionSql(7);
    let renders = 0;
    const serveHtml = async () => {
      renders++;
      return new Response(`<html>render-${renders}</html>`, {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          [CACHEABLE_MARK]: '1',
        },
      });
    };

    // Without caches.default, withEdgeHtml bypasses.
    const bypassRes = await withEdgeHtml(
      new Request('https://example.com/a/guide-1'),
      {},
      undefined,
      { sql, enabled: true, serve: serveHtml },
    );
    assert.match(bypassRes.headers.get('server-timing') ?? '', /edge-cache;dur=[\d.]+;desc="bypass"/);
    assert.equal(renders, 1);

    // Install edge cache (idempotent unless force: true).
    const firstInstalled = installEdgeCache();
    const secondInstalled = installEdgeCache();
    assert.equal(secondInstalled, firstInstalled);

    // First request is a miss and stores the rendered HTML.
    const missRes = await withEdgeHtml(
      new Request('https://example.com/a/guide-1'),
      {},
      undefined,
      { sql, enabled: true, serve: serveHtml },
    );
    assert.match(missRes.headers.get('server-timing') ?? '', /edge-cache;dur=[\d.]+;desc="miss"/);
    assert.equal(await missRes.text(), '<html>render-2</html>');
    assert.equal(missRes.headers.get(CACHEABLE_MARK), null);
    assert.equal(renders, 2);

    // Second & third requests hit the cache without calling serveHtml again.
    const hitRes1 = await withEdgeHtml(
      new Request('https://example.com/a/guide-1'),
      {},
      undefined,
      { sql, enabled: true, serve: serveHtml },
    );
    assert.match(hitRes1.headers.get('server-timing') ?? '', /edge-cache;dur=[\d.]+;desc="hit"/);
    assert.equal(await hitRes1.text(), '<html>render-2</html>');
    assert.equal(renders, 2);

    const hitRes2 = await withEdgeHtml(
      new Request('https://example.com/a/guide-1'),
      {},
      undefined,
      { sql, enabled: true, serve: serveHtml },
    );
    assert.match(hitRes2.headers.get('server-timing') ?? '', /edge-cache;dur=[\d.]+;desc="hit"/);
    assert.equal(await hitRes2.text(), '<html>render-2</html>');
    assert.equal(renders, 2);

    // public-read-cache also transitions from miss -> hit.
    const jsonReq = new Request('https://example.com/api/public/topics', { method: 'GET' });
    const slot1 = await matchPublicJson(jsonReq, sql, 'topics', ['topics', 'meta']);
    assert.equal(slot1.state, 'miss');
    const jsonRes = Response.json({ items: [{ id: 't1' }] });
    await storePublicJson(undefined, slot1, jsonRes);
    assert.deepEqual(await jsonRes.json(), { items: [{ id: 't1' }] });

    const slot2 = await matchPublicJson(jsonReq, sql, 'topics', ['topics', 'meta']);
    assert.equal(slot2.state, 'hit');
    assert.deepEqual(await slot2.response?.json(), { items: [{ id: 't1' }] });

    const slot3 = await matchPublicJson(jsonReq, sql, 'topics', ['topics', 'meta']);
    assert.equal(slot3.state, 'hit');
    assert.deepEqual(await slot3.response?.json(), { items: [{ id: 't1' }] });
  });
});
