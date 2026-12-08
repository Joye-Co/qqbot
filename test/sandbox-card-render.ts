import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { nodeSql } from '../src/db/sql.js';
import { buildDockerArgs, startSandboxBroker, validatePng } from '../src/server/sandbox-broker.js';
import { createUnixSocketCardRenderer } from '../src/server/sandbox-client.js';
import { renderCardImageTool, type StagedCardImage } from '../src/group-agent/card-image.js';
import { routerDelivery } from '../src/group-agent/deliver.js';
import { groupToolDeps } from '../src/group-agent/host-tools.js';
import { GroupAgent } from '../src/group-agent/object.js';
import { D1GroupSessionStore } from '../src/group-agent/session-store.js';
import { turnToolNames } from '../src/group-agent/tools.js';
import { groupTurnTrace } from '../src/group-agent/turn-trace.js';
import { TraceExporter, traceConfig } from '../src/observability/exporter.js';
import { callSpans, rootSpanIdFor, type CallTrace } from '../src/observability/llm-trace.js';
import type { LogRecord } from '../src/observability/otlp.js';
import { cloudPersona, PERSONA } from '../src/persona.js';
import { groupSendAllowed } from '../connector/lib/mode.js';
import { hasGroupMessageImages, sendGroupMsgWithMedia } from '../connector/host/media.js';

function fakePng(width = 680, height = 320): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

test('buildDockerArgs enforces gVisor, offline network, read-only rootfs, no mounts, and resource caps', () => {
  const args = buildDockerArgs({
    containerName: 'qqbot-card-test',
    runtime: 'runsc',
    image: 'qqbot-card-renderer:1',
  });
  assert.ok(args.includes('--network=none'));
  assert.ok(args.includes('--read-only'));
  assert.ok(args.includes('--cap-drop=ALL'));
  assert.ok(args.includes('--security-opt=no-new-privileges:true'));
  assert.ok(args.includes('--user=65534:65534'));
  assert.ok(args.includes('--pids-limit=128'));
  assert.ok(args.includes('--memory=1g'));
  const rtIdx = args.indexOf('--runtime');
  assert.ok(rtIdx >= 0 && args[rtIdx + 1] === 'runsc');
  // Zero host bind mounts allowed.
  assert.equal(args.some(a => a === '-v' || a === '--volume' || a === '--mount' || a.startsWith('-v=') || a.startsWith('--mount=')), false);
});

test('validatePng verifies PNG magic, IHDR chunk, and sane dimensions', () => {
  const ok = validatePng(fakePng(680, 420));
  assert.equal(ok.width, 680);
  assert.equal(ok.height, 420);

  assert.throws(() => validatePng(Buffer.from('not a png at all 1234567890')), /invalid_png_magic/);
  assert.throws(() => validatePng(Buffer.from([0x89, 0x50])), /png_too_small/);
  assert.throws(() => validatePng(fakePng(0, 100)), /invalid_png_dimensions/);
});

test('startSandboxBroker + createUnixSocketCardRenderer handle rendering, healthz, concurrency cap, and errors', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-sbx-'));
  const sockPath = path.join(dir, 'sandbox.sock');
  let releaseFirst!: () => void;
  let calls = 0;

  const broker = await startSandboxBroker({
    socketPath: sockPath,
    runtime: 'runsc',
    image: 'qqbot-card-renderer:1',
    maxConcurrent: 1,
    log: () => {},
    runner: async (payload) => {
      calls++;
      if (payload.html.includes('SLOW')) {
        await new Promise<void>(resolve => { releaseFirst = resolve; });
      }
      if (payload.html.includes('FAIL')) {
        throw new Error('render_timeout');
      }
      return fakePng(payload.width ?? 680, 400);
    },
  });

  try {
    const health = await new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      const req = http.request({ socketPath: sockPath, path: '/healthz', method: 'GET' }, res => {
        const chunks: Buffer[] = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    assert.equal(health.body.runtime, 'runsc');

    const client = createUnixSocketCardRenderer(sockPath);
    const rendered = await client.renderHtml({ html: '<h1>Hello QQ</h1>', width: 720 });
    assert.equal(rendered.width, 720);
    assert.equal(rendered.height, 400);

    // Concurrency limit: second concurrent request gets sandbox_busy.
    const firstPending = client.renderHtml({ html: '<p>SLOW</p>' });
    await new Promise(resolve => setTimeout(resolve, 30));
    await assert.rejects(() => client.renderHtml({ html: '<p>2nd</p>' }), /sandbox_busy/);
    releaseFirst();
    await firstPending;

    await assert.rejects(() => client.renderHtml({ html: '<p>FAIL</p>' }), /render_timeout/);
    await assert.rejects(() => client.renderHtml({ html: '   ' }), /invalid_html/);
    assert.equal(calls, 3);
  } finally {
    await broker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('renderCardImageTool stages latest card in MEDIA_BUCKET, caps renders/turn, and delivers via routerDelivery', async () => {
  const stored = new Map<string, { value: Uint8Array; opts?: unknown }>();
  const staged: StagedCardImage[] = [];
  let renderSeq = 0;

  const tool = renderCardImageTool({ groupId: '20002' }, {
    renderer: {
      async renderHtml(req) {
        renderSeq++;
        if (req.html.includes('BOOM')) throw new Error('sandbox_busy');
        return { png: new Uint8Array(fakePng(req.width ?? 680, 300 + renderSeq * 10)), width: req.width ?? 680, height: 300 + renderSeq * 10 };
      },
    },
    media: {
      async put(key, value, opts) {
        stored.set(key, { value: value as Uint8Array, opts });
      },
    },
    staged,
    now: () => 1_700_000_000_000,
  });

  const r1 = await tool.execute('c1', { title: '架构对比', html: '<table><tr><td>A</td></tr></table>' });
  assert.equal(r1.isError, undefined);
  assert.equal(staged.length, 1);
  assert.ok(staged[0]!.r2Key.startsWith('group-images/20002/'));
  assert.equal(stored.size, 1);
  const storedOpts = stored.get(staged[0]!.r2Key)?.opts as { customMetadata?: Record<string, string> } | undefined;
  assert.equal(storedOpts?.customMetadata?.expiresAt, undefined, 'card images must be retained permanently without expiresAt');
  assert.equal(storedOpts?.customMetadata?.source, 'card');

  // Second render replaces staged card so only the refined card is delivered.
  const r2 = await tool.execute('c2', { title: '架构对比 v2', html: '<table><tr><td>B</td></tr></table>', width: 700 });
  assert.equal(r2.isError, undefined);
  assert.equal(staged.length, 1);
  assert.equal(staged[0]!.title, '架构对比 v2');
  assert.equal(staged[0]!.width, 700);

  // Third render hits per-turn cap without clearing staged card.
  const r3 = await tool.execute('c3', { title: 'v3', html: '<p>too many</p>' });
  assert.equal(r3.isError, true);
  assert.equal(r3.failures?.[0]?.reason, 'render_limit');
  assert.equal(staged.length, 1);

  // Delivery sends quote + concise text + r2Key image segment in one single bubble.
  const actions: Array<{ action: string; params: Record<string, unknown> }> = [];
  const deliver = routerDelivery({
    idFromName: () => 'main',
    get: () => ({
      async fetch(req: Request) {
        const body = await req.json() as { action: string; params: Record<string, unknown> };
        actions.push(body);
        return Response.json({ code: 'OK', data: { message_id: 9001 } });
      },
    }),
  }, async () => {});

  const delivery = await deliver({
    groupId: '20002',
    replyTo: '12345',
    text: '整理成对比卡片发出来了。',
    images: [{ r2Key: staged[0]!.r2Key }],
  });
  assert.equal(delivery, 'sent');
  assert.equal(actions.length, 1);
  assert.equal(actions[0]!.action, 'send_group_msg');
  const segments = actions[0]!.params.message as Array<{ type: string; data: Record<string, unknown> }>;
  assert.deepEqual(segments.map(s => s.type), ['reply', 'text', 'image']);
  assert.equal(segments[2]!.data.r2Key, staged[0]!.r2Key);
});

test('cloudPersona includes render_card_image only when offered and leaves legacy PERSONA untouched', () => {
  assert.ok(turnToolNames('member').includes('render_card_image'));
  assert.equal(turnToolNames('member').at(-1), 'send_group_file');
  assert.equal(PERSONA.includes('render_card_image'), false);
  assert.equal(cloudPersona(['corpus_search', 'current_model']).includes('render_card_image'), false);
  assert.equal(cloudPersona(['corpus_search', 'render_card_image', 'current_model']).includes('- render_card_image：'), true);
});

test('connector mode.js and host sendGroupMsgWithMedia enforce group-scoped r2Key and convert to localhost base64', async () => {
  const groups = new Set(['20002']);
  const png = fakePng(680, 320);
  const sha = crypto.createHash('sha256').update(png).digest('hex');
  const validKey = `group-images/20002/${sha}`;
  const otherGroupKey = `group-images/999999/${sha}`;

  assert.equal(groupSendAllowed('send_group_msg', { group_id: 20002, message: [{ type: 'text', data: { text: 'hi' } }, { type: 'image', data: { r2Key: validKey } }] }, groups), true);
  assert.equal(groupSendAllowed('send_group_msg', { group_id: 20002, message: [{ type: 'image', data: { r2Key: otherGroupKey } }] }, groups), false);
  assert.equal(groupSendAllowed('send_group_msg', { group_id: 20002, message: [{ type: 'image', data: { file: '/etc/passwd' } }] }, groups), false);
  assert.equal(groupSendAllowed('send_group_msg', { group_id: 20002, message: Array.from({ length: 5 }, () => ({ type: 'image', data: { r2Key: validKey } })) }, groups), false);

  const params = { group_id: 20002, message: [{ type: 'text', data: { text: '图来了' } }, { type: 'image', data: { r2Key: validKey } }] };
  assert.equal(hasGroupMessageImages(params), true);
  assert.equal(hasGroupMessageImages({ group_id: 20002, message: [{ type: 'text', data: { text: '纯文本' } }] }), false);

  const napcatCalls: Array<{ action: string; params: Record<string, unknown> }> = [];
  const napcat = {
    async call(_id: string, action: string, callParams: Record<string, unknown>) {
      napcatCalls.push({ action, params: callParams });
      return { code: 'OK', data: { message_id: 42 } };
    },
  };
  const media = {
    async fetchGroupImage(groupId: string, r2Key: string) {
      assert.equal(groupId, '20002');
      assert.equal(r2Key, validKey);
      return png;
    },
  };

  const ok = await sendGroupMsgWithMedia({ id: 'a1', params, timeoutMs: 15_000 }, napcat, media);
  assert.equal(ok.code, 'OK');
  assert.equal(napcatCalls.length, 1);
  const sentSegments = napcatCalls[0]!.params.message as Array<{ type: string; data: Record<string, unknown> }>;
  assert.equal(sentSegments[1]!.data.file, `base64://${png.toString('base64')}`);
  assert.equal('r2Key' in sentSegments[1]!.data, false);

  // Missing media fails closed without invoking NapCat.
  const refused = await sendGroupMsgWithMedia({ id: 'a2', params, timeoutMs: 15_000 }, napcat, null);
  assert.equal(refused.code, 'REFUSED');
  assert.equal(napcatCalls.length, 1);
});

test('Langfuse trace and archive record rendered card PNG media (field=output), card tag, metadata, and MinIO backup', async () => {
  const png = fakePng(680, 420);
  const sha = crypto.createHash('sha256').update(png).digest('hex');
  const r2Key = `group-images/20002/${sha}`;

  // 1. Unit check: groupTurnTrace + TraceExporter uploads outputMedia with field="output" and embeds Langfuse media ref.
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const exporter = new TraceExporter(traceConfig({
    OTLP_ENDPOINT: 'https://collector.test/otlp',
    OTLP_TOKEN: 't0k3n',
    TRACE_ENVIRONMENT: 'staging',
    LANGFUSE_BASE_URL: 'https://langfuse.test',
    LANGFUSE_PUBLIC_KEY: 'pk-lf-1',
    LANGFUSE_SECRET_KEY: 'sk-lf-1',
  }, 'qqbot-group-agent')!, {
    fetch: async (url, init) => {
      requests.push({ url: String(url), init: init! });
      if (String(url).endsWith('/api/public/media')) {
        return Response.json({ uploadUrl: 'https://media.test/langfuse/card.png?sig=1', mediaId: 'card-media-1' });
      }
      return new Response(null, { status: 200 });
    },
    sleep: async () => {},
  });

  const traceCall = groupTurnTrace(
    { groupId: '20002', turnId: 'turn-card-1', question: '做一张架构对比卡片', userId: '40004', at: '2026-12-04T04:00:00.000Z' },
    { answer: '已整理成对比卡片。', provider: 'deepseek', model: 'deepseek-flash', fallback: false, tools: ['render_card_image'], delivery: 'sent' },
    { attempts: [] },
    {
      started: Date.parse('2026-12-04T04:00:00.000Z'),
      ms: 4200,
      status: 'ok',
      cards: [{ r2Key, sha256: sha, title: '架构对比', width: 680, height: 420, size: png.byteLength, png: new Uint8Array(png) }],
    },
  );
  assert.ok(traceCall.tags?.includes('card'));
  assert.equal((traceCall.metadata as { cardCount?: number }).cardCount, 1);
  assert.equal(traceCall.outputMedia?.length, 1);

  await exporter.call(traceCall);
  const mediaCreate = requests.find(r => r.url === 'https://langfuse.test/api/public/media');
  assert.ok(mediaCreate, 'output card PNG should be registered via Langfuse Media API');
  const mediaReqBody = JSON.parse(String(mediaCreate!.init.body)) as { traceId: string; observationId?: string; field: string; contentType: string; contentLength: number };
  assert.equal(mediaReqBody.field, 'output');
  assert.equal(mediaReqBody.observationId, await rootSpanIdFor(mediaReqBody.traceId));
  assert.equal(mediaReqBody.contentType, 'image/png');
  assert.equal(mediaReqBody.contentLength, png.byteLength);

  const otlpReq = requests.find(r => r.url === 'https://collector.test/otlp/v1/traces');
  assert.ok(otlpReq);
  const otlpBody = JSON.parse(await new Response(new Blob([otlpReq!.init.body as ArrayBuffer]).stream().pipeThrough(new DecompressionStream('gzip'))).text());
  const rootSpan = otlpBody.resourceSpans[0].scopeSpans[0].spans[0];
  const rootAttrs = Object.fromEntries(rootSpan.attributes.map((a: { key: string; value: Record<string, unknown> }) => [a.key, Object.values(a.value)[0]]));
  const rootOutput = JSON.parse(String(rootAttrs['langfuse.observation.output'])) as { answer: string; cardImage?: string; cards: Array<{ title: string; image?: string; bytes: number; r2Key: string }> };
  assert.equal(rootOutput.cardImage, '@@@langfuseMedia:type=image/png|id=card-media-1|source=bytes@@@');
  assert.equal(rootOutput.cards.length, 1);
  assert.equal(rootOutput.cards[0]!.title, '架构对比');
  assert.equal(rootOutput.cards[0]!.r2Key, r2Key);
  assert.equal(rootOutput.cards[0]!.bytes, png.byteLength);
  assert.equal(rootOutput.cards[0]!.image, '@@@langfuseMedia:type=image/png|id=card-media-1|source=bytes@@@');
  assert.equal(rootAttrs['langfuse.trace.metadata.cardCount'], '1');
  assert.match(String(rootAttrs['langfuse.trace.metadata.cards']), new RegExp(sha));

  // Fallback without Langfuse Media API: omits image mediaRef and never serializes raw PNG bytes.
  const offlineSpans = await callSpans(traceCall, { environment: 'staging' });
  const offlineOut = JSON.parse(String(offlineSpans[0]!.attributes['langfuse.observation.output'])) as { cards: Array<Record<string, unknown>> };
  assert.equal(offlineOut.cards[0]!.image, undefined);
  assert.equal('png' in offlineOut.cards[0]!, false);

  // 2. End-to-end GroupAgent turn: render_card_image triggers both Langfuse trace outputMedia + MinIO archiveImage.
  const rawDb = new DatabaseSync(':memory:');
  for (const file of ['0007_conversation_state.sql', '0058_answer_feedback.sql', '0059_group_answer_messages.sql']) {
    rawDb.exec(fs.readFileSync(`gateway/migrations/${file}`, 'utf8'));
  }
  rawDb.exec('CREATE TABLE IF NOT EXISTS kv_state (namespace TEXT NOT NULL CHECK(length(namespace) BETWEEN 1 AND 64), key TEXT NOT NULL CHECK(length(key) BETWEEN 1 AND 128), value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (namespace, key)) STRICT;');
  const sql = nodeSql(rawDb);
  const faux = createFauxCore({ models: [{ id: 'scripted', contextWindow: 128_000 }] });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('render_card_image', { title: '系统总览', html: '<h1>总览</h1>' }, { id: 'card-call-1' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxText('已经整理成一张结构卡片发在下面。')]),
  ]);

  const tracedCalls: CallTrace[] = [];
  const archivedLogs: LogRecord[] = [];
  const archivedImages: Array<{ sha256: string; bytes: number; type?: string }> = [];
  const pending: Promise<unknown>[] = [];
  const agent = new GroupAgent({ waitUntil: p => { pending.push(p); } }, { CF_AIG_GROUP_SALT: 'test-salt' }, {
    store: new D1GroupSessionStore(sql),
    streamFn: (model, context, opts) => faux.streamSimple(model, context, opts),
    secrets: { get: () => 'synthetic-key' },
    deliver: async ({ onMessage, images }) => {
      assert.equal(images?.length, 1);
      onMessage?.('9901');
      return 'sent';
    },
    promptState: async () => ({ corrections: '', policy: { admins: [], groups: [20002], groupAdmins: {} }, entertainment: {} }),
    now: () => Date.parse('2026-12-04T04:00:00.000Z'),
    log: () => {},
    toolDeps: {
      ...groupToolDeps({}),
      sql,
      media: {
        async put() {},
        async get() { return null; },
      },
      cardRenderer: {
        async renderHtml() {
          return { png: new Uint8Array(png), width: 680, height: 420 };
        },
      },
    },
    traces: {
      call: async t => { tracedCalls.push(t); },
      traceId: async () => '0'.repeat(32),
      score: async () => {},
      deleteScore: async () => {},
    },
    archive: {
      logs: async records => { archivedLogs.push(...records); },
      archiveImage: async (hash, read) => {
        const img = await read();
        if (img) archivedImages.push({ sha256: hash, bytes: img.data.byteLength, type: img.type });
      },
    },
  });

  const resp = await agent.fetch(new Request('https://group-agent/turn', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      groupId: '20002',
      turnId: 'turn-card-2',
      question: '画张系统总览卡片',
      userId: '40004',
      at: '2026-12-04T04:00:00.000Z',
      selected: { provider: 'google-ai-studio', id: 'gemini-4-hydrogen' },
    }),
  }));
  assert.equal(resp.status, 202);
  for (let n = -1; n !== pending.length;) { n = pending.length; await Promise.all(pending); }

  assert.equal(tracedCalls.length, 1);
  assert.ok(tracedCalls[0]!.tags?.includes('card'));
  assert.equal(tracedCalls[0]!.outputMedia?.length, 1);
  assert.equal(tracedCalls[0]!.outputMedia![0]!.id, sha);
  assert.equal(tracedCalls[0]!.outputMedia![0]!.bytes.byteLength, png.byteLength);
  assert.equal(archivedImages.length, 1);
  assert.deepEqual(archivedImages[0], { sha256: sha, bytes: png.byteLength, type: 'image/png' });
  assert.equal(archivedLogs.length, 1);
  assert.match(String(archivedLogs[0]!.attributes['qqbot.images']), new RegExp(sha));
});
