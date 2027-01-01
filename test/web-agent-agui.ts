import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fakeD1 } from './fake-d1.js';
import { openMigratedDb } from './helpers/migrated-d1.js';

// #1389: the AG-UI endpoint is a translation of the chat route. Offline: no model, no remote D1.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-agui-'));
process.env.QQBOT_CONFIG_DIR = path.join(root, 'config');
const { AGUI_PATH, createAguiTranslator, parseRunInput, cardToolEvents, aguiError, parseSseBlocks, handleAgui, AGUI_ERROR_CODES } = await import('../src/web-agent/agui.js');
const { handleWebAgent } = await import('../src/web-agent/edge-http.js');
const worker = (await import('../gateway/worker/index.js')).default;
after(() => fs.rmSync(root, { recursive: true, force: true }));

const HOST = 'site.example';
const NOW = Date.parse('2026-10-15T02:00:00Z');
const RUN = { threadId: 't1', runId: 'r1', messageId: 'msg-r1' };
const types = (events: { type: string }[]) => events.map(e => e.type);

function feed(frames: [string, unknown][]) {
  const t = createAguiTranslator(RUN);
  return [...t.start(), ...frames.flatMap(([n, d]) => t.push(n, d))];
}

test('a normal answer: run started, text start/content/end, run finished', () => {
  const events = feed([['delta', { text: '你好，' }], ['delta', { text: '同学' }], ['done', { text: '你好，同学', remaining: 3, turnId: 'x1', retrieved: 2, threadId: 'web-1' }]]);
  assert.deepEqual(types(events), ['RUN_STARTED', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END', 'STATE_SNAPSHOT', 'RUN_FINISHED']);
  assert.deepEqual(events[0], { type: 'RUN_STARTED', threadId: 't1', runId: 'r1' });
  assert.deepEqual(events[1], { type: 'TEXT_MESSAGE_START', messageId: 'msg-r1', role: 'assistant' });
  assert.deepEqual(events.filter(e => e.type === 'TEXT_MESSAGE_CONTENT').map(e => (e as any).delta), ['你好，', '同学']);
  const fin = events.at(-1) as any;
  assert.deepEqual([fin.threadId, fin.runId], ['t1', 'r1']);
  assert.deepEqual(fin.result, { jiajiaThreadId: 'web-1', turnId: 'x1', remaining: 3, retrieved: 2 });
  for (const e of events) if (e.type === 'TEXT_MESSAGE_CONTENT') assert.ok((e as any).delta.length > 0);
  // A fixed reply (the bind-code guide) says so, as the chat route's done does; an ordinary one does not.
  const fixed = feed([['done', { text: '绑定码说明', remaining: 3, fixed: true }]]).at(-1) as any;
  assert.equal(fixed.result.fixed, true);
  assert.equal('fixed' in fin.result, false);
});

test('status becomes steps; a replace becomes a messages snapshot; a done-only answer still has a message', () => {
  const events = feed([['status', { phase: 'thinking' }], ['status', { phase: 'search' }], ['delta', { text: '先写这个' }], ['replace', { text: '换成这个' }], ['done', { text: '换成这个', remaining: 0 }]]);
  assert.deepEqual(types(events), ['RUN_STARTED', 'STEP_STARTED', 'STEP_FINISHED', 'STEP_STARTED', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'MESSAGES_SNAPSHOT', 'STEP_FINISHED', 'TEXT_MESSAGE_END', 'STATE_SNAPSHOT', 'RUN_FINISHED']);
  assert.deepEqual((events[6] as any).messages, [{ id: 'msg-r1', role: 'assistant', content: '换成这个' }]);
  const only = feed([['done', { text: '一次给完', remaining: 1 }]]);
  assert.deepEqual(types(only), ['RUN_STARTED', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END', 'STATE_SNAPSHOT', 'RUN_FINISHED']);
});

test('tool calls: start, args, end carry only the public id', () => {
  const events = feed([['delta', { text: '看这条：' }], ['tool', { name: 'show_answer_card', id: 'qa00000001', toolCallId: 'c1' }], ['tool', { name: 'show_topic_card', id: 'topic-7', toolCallId: 'c2' }], ['done', { text: '看这条：', remaining: 1 }]]);
  assert.deepEqual(types(events).slice(3, 9), ['TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END']);
  assert.deepEqual(events[3], { type: 'TOOL_CALL_START', toolCallId: 'c1', toolCallName: 'show_answer_card', parentMessageId: 'msg-r1' });
  assert.equal((events[4] as any).delta, '{"qaId":"qa00000001"}');
  assert.equal((events[7] as any).delta, '{"topicId":"topic-7"}');
  assert.throws(() => cardToolEvents('show_answer_card', '../x y', 'c'), /public id/);
  assert.throws(() => cardToolEvents('show_answer_card', '13800138000 5', 'c'), /public id/);
  // an unknown tool name from upstream is dropped, not forwarded
  assert.deepEqual(feed([['tool', { name: 'rm_rf', id: 'a', toolCallId: 'c' }]]).map(e => e.type), ['RUN_STARTED']);
});

test('errors: quota, login and refusal keep stable codes and the existing words', () => {
  assert.deepEqual(aguiError({ status: 429, code: 'quota', error: '今天的网页夹夹次数已用完，明天再来' }), { type: 'RUN_ERROR', code: 'quota_exceeded', message: '今天的网页夹夹次数已用完，明天再来' });
  assert.deepEqual(aguiError({ status: 401, code: 'login', error: '登录后可以继续问夹夹' }), { type: 'RUN_ERROR', code: 'login_required', message: '登录后可以继续问夹夹' });
  assert.equal(aguiError({ status: 400, code: 'refused', error: '这个问题不能回答' }).code, 'content_refused');
  assert.equal(aguiError({ status: 403 }).code, 'forbidden');
  assert.equal(aguiError({ status: 429 }).code, 'rate_limited');
  for (const code of ['quota', 'login', 'refused', 'busy', 'invalid', 'not_found', 'aborted', 'timeout', 'failed', 'whatever']) assert.ok((AGUI_ERROR_CODES as readonly string[]).includes(aguiError({ status: 500, code }).code));
  const mid = feed([['delta', { text: '写到一半' }], ['error', { code: 'timeout' }]]);
  assert.deepEqual(types(mid), ['RUN_STARTED', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END', 'RUN_ERROR']);
  assert.deepEqual(mid.at(-1), { type: 'RUN_ERROR', code: 'timeout', message: '想太久了，这次没有答完。' });
  const dropped = createAguiTranslator(RUN);
  dropped.start();
  assert.equal((dropped.end().at(-1) as any).code, 'failed');
  assert.deepEqual(dropped.end(), []);
});

test('mail addresses, phone numbers and runs of five or more digits are removed, even split across deltas', () => {
  const pieces = ['邮箱是 ali', 'ce@mail.co', 'm，手机 138', '0013', '8000，群 12', '345678 就这些'];
  const events = feed([...pieces.map(text => ['delta', { text }] as [string, unknown]), ['done', { text: pieces.join(''), remaining: 1 }]]);
  // Removing a number can also eat the space before it, so the client gets a snapshot instead of a delta.
  const snaps = events.filter(e => e.type === 'MESSAGES_SNAPSHOT') as any[];
  const text = snaps.length ? snaps.at(-1).messages[0].content : events.filter(e => e.type === 'TEXT_MESSAGE_CONTENT').map(e => (e as any).delta).join('');
  assert.doesNotMatch(text, /alice|mail\.com|13800138000|12345678|\d{5,}/);
  assert.match(text, /^邮箱是 /);
  assert.match(text, /就这些$/);
  const snap = feed([['replace', { text: '联系 bob@mail.com 或 987654321' }], ['done', { text: '联系 bob@mail.com 或 987654321', remaining: 0 }]]);
  assert.doesNotMatch(JSON.stringify(snap), /bob@|987654321/);
  const cited = feed([['done', { text: 'x', remaining: 0, cited: [{ title: '问 12345678 的人', url: 'https://site.example/qa/qa00000001' }] }]]);
  assert.doesNotMatch(JSON.stringify(cited), /12345678/);
  assert.match(JSON.stringify(cited), /qa00000001/);
});

test('RunAgentInput: last user message, continuing thread from state, bad shapes refused', () => {
  const ok = parseRunInput({ threadId: 't', runId: 'r', messages: [{ id: 'a', role: 'user', content: '第一问' }, { id: 'b', role: 'assistant', content: '答' }, { id: 'c', role: 'user', content: '第二问' }], tools: [], context: [], state: { jiajiaThreadId: 'web-9' }, forwardedProps: { context: 'p' } });
  assert.deepEqual(ok, { threadId: 't', runId: 'r', message: '第二问', chatThreadId: 'web-9', context: 'p' });
  assert.equal(parseRunInput({ threadId: 't', runId: 'r', messages: [{ role: 'user', content: 'x' }], forwardedProps: { turnId: 'turn-1' } })?.turnId, 'turn-1');
  for (const bad of [null, {}, { threadId: 't', runId: 'r', messages: [] }, { threadId: 't', runId: 'r', messages: [{ role: 'user', content: 5 }] }, { threadId: 't', messages: [{ role: 'user', content: 'x' }] }, { threadId: 't', runId: 'r', messages: [{ role: 'user', content: 'x' }], state: { jiajiaThreadId: 4 } }]) assert.equal(parseRunInput(bad), undefined);
  assert.deepEqual(parseSseBlocks('event: delta\ndata: {"text":"a"}\n\nevent: done\ndata: {"t'), { blocks: [{ name: 'delta', data: { text: 'a' } }], rest: 'event: done\ndata: {"t' });
});

function open() {
  const db = openMigratedDb();
  return { db, close: () => db.close() };
}
const env = (store: { db: DatabaseSync }) => ({ DB: fakeD1(store.db), ALLOWED_HOSTS: HOST, ACCOUNT_SECRET: 's'.repeat(43), WEB_AGENT_AT_EDGE: '1', WEB_AGENT_GUEST_IP_DAILY: '1' });
const input = (message: string, extra: object = {}) => ({ threadId: 'th', runId: 'run', messages: [{ id: 'm', role: 'user', content: message }], tools: [], context: [], state: {}, forwardedProps: {}, ...extra });
const call = (store: { db: DatabaseSync }, body: unknown, headers: Record<string, string> = {}, ask: any = async () => ({ text: '第一次免费回答，邮箱 who@mail.com 手机 13800138000' })) =>
  handleAgui(new Request(`https://${HOST}/api/agent/ag-ui`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.8', ...headers }, body: JSON.stringify(body) }),
    req => handleWebAgent(req, env(store), { now: () => NOW, ask }));
const frames = async (res: Response) => (await res.text()).split('\n\n').filter(Boolean).map(f => JSON.parse(f.replace(/^data: /, '')));

test('end to end through the real chat route: guest answer, redacted, then login required', async () => {
  const store = open();
  const res = await call(store, input('访客问夹夹'));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.match(res.headers.get('set-cookie') ?? '', /qb_guest=1/);
  const events = await frames(res);
  assert.deepEqual(types(events).filter((t, i, a) => t !== a[i - 1]), ['RUN_STARTED', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END', 'STATE_SNAPSHOT', 'RUN_FINISHED']);
  const body = JSON.stringify(events);
  assert.match(body, /第一次免费回答/);
  assert.doesNotMatch(body, /who@mail|13800138000/);
  // the guest has used the free question: the next run is a stable login error, still a 200 stream
  const again = await call(store, input('再问一次'), { cookie: 'qb_guest=1' });
  assert.equal(again.status, 200);
  const err = await frames(again);
  assert.deepEqual(types(err), ['RUN_STARTED', 'RUN_ERROR']);
  assert.equal(err[1].code, 'login_required');
  assert.equal(err[1].message, '登录后可以继续问夹夹');
  // an infrastructure refusal keeps its status
  const csrf = await call(store, input('跨站'), { 'sec-fetch-site': 'cross-site' });
  assert.equal(csrf.status, 403);
  assert.equal((await frames(csrf))[1].code, 'forbidden');
  // a bad body is a 400 before any run
  const bad = await call(store, { nope: 1 });
  assert.equal(bad.status, 400);
  const get = await handleAgui(new Request(`https://${HOST}/api/agent/ag-ui`), async () => new Response('x'));
  assert.equal(get.status, 405);
  store.close();
});

test('quota exhausted is a quota_exceeded run error', async () => {
  const store = open();
  store.db.prepare("INSERT INTO users(id, email, created_at, status) VALUES (?,?,?,'active')").run('user-q', 'q@example.org', '2026-10-15T02:00:00.000Z');
  const token = 'q'.repeat(43);
  store.db.prepare('INSERT INTO user_sessions VALUES (?,?,?,?,?)').run((await import('node:crypto')).createHash('sha256').update(token).digest('hex'), 'user-q', '2026-10-15T02:00:00.000Z', '2099-01-01T00:00:00.000Z', '2026-10-15T02:00:00.000Z');
  const e = { ...env(store), WEB_AGENT_DAILY_LIMIT: '1' };
  const ask = async () => ({ text: '回答' });
  const run = () => handleAgui(new Request(`https://${HOST}/api/agent/ag-ui`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: `qb_user=${token}`, 'x-real-ip': '198.51.100.30' }, body: JSON.stringify(input('登录用户问')) }), req => handleWebAgent(req, e, { now: () => NOW, ask }));
  const first = await frames(await run());
  assert.equal(first.at(-1).type, 'RUN_FINISHED');
  assert.ok(first.at(-1).result.jiajiaThreadId);
  const second = await run();
  assert.equal(second.status, 200);
  const err = await frames(second);
  assert.equal(err[1].code, 'quota_exceeded');
  assert.equal(err[1].message, '今天的网页夹夹次数已用完，明天再来');
  store.close();
});

test('the Worker routes /api/agent/ag-ui only when WEB_AGENT_AT_EDGE is 1', async () => {
  const store = open();
  const req = () => new Request(`https://${HOST}/api/agent/ag-ui`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.40' }, body: JSON.stringify(input('Worker 里问')) });
  const seen: string[] = [];
  const origin = { fetch: async (r: Request) => { seen.push(new URL(r.url).pathname); return new Response('origin', { status: 404 }); } };
  const on = await worker.fetch(req(), { ...env(store), ORIGIN: origin, ORIGIN_URL: 'https://origin.example' } as any, { waitUntil() {} } as any);
  // no model is configured here, so the run fails in a stable way instead of reaching the origin
  assert.equal(on.status, 200);
  assert.equal((await frames(on)).at(-1).type, 'RUN_ERROR');
  assert.deepEqual(seen, []);
  store.close();
});

test('a chunk that yields no AG-UI event does not stall the stream (pull must keep reading)', async () => {
  const enc = new TextEncoder();
  const chunks = [
    'event: unknown_thing\ndata: {"x":1}\n\n', // translated to nothing
    'event: delta\ndata: {"te', // half a block: nothing yet
    'xt":"你好"}\n\n',
    'event: done\ndata: {"text":"你好","turnId":"t","threadId":"abcdEFGH12345678"}\n\n',
  ];
  const chat = async () => {
    let i = 0;
    return new Response(new ReadableStream<Uint8Array>({
      async pull(c) { await new Promise(r => setTimeout(r, 5)); if (i < chunks.length) c.enqueue(enc.encode(chunks[i++])); else c.close(); },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const res = await handleAgui(new Request(`https://${HOST}/api/agent/ag-ui`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input('问')) }), chat);
  const all = await Promise.race([frames(res), new Promise<never>((_, rej) => setTimeout(() => rej(new Error('stream stalled')), 2000))]);
  assert.equal(all.at(-1).type, 'RUN_FINISHED');
  assert.equal(all.at(-2).snapshot.jiajiaThreadId, 'abcdEFGH12345678');
});

test('the endpoint path is /api/agent/ag-ui; the old /api/agui/ask goes to the origin like any unknown path', async () => {
  assert.equal(AGUI_PATH, '/api/agent/ag-ui');
  const store = open();
  const origin = { fetch: async () => new Response('origin', { status: 404 }) };
  const old = new Request(`https://${HOST}/api/agui/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input('问')) });
  const res = await worker.fetch(old, { ...env(store), ORIGIN: origin, ORIGIN_URL: 'https://origin.example' } as any, { waitUntil() {} } as any);
  assert.notEqual(res.status, 200);
  assert.ok(!(res.headers.get('content-type') ?? '').includes('event-stream'), 'the old path must not answer with AG-UI events');
  store.close();
});

test('forwardedProps.turnId reaches the chat route, so the stop button frees this very turn (#1331)', async () => {
  const store = open();
  const TURN = '22222222-aaaa-4bbb-8ccc-000000000002';
  let held: unknown;
  const ask = async () => { held = store.db.prepare('SELECT turn_id FROM web_agent_locks').get(); return { text: '答完了' }; };
  const res = await call(store, input('带着 turnId 问', { forwardedProps: { turnId: TURN } }), {}, ask);
  assert.equal((await frames(res)).at(-1).type, 'RUN_FINISHED');
  assert.deepEqual({ ...(held as object) }, { turn_id: TURN });
  const bad = await call(store, input('坏的 turnId', { forwardedProps: { turnId: 'x y' } }));
  assert.equal(bad.status, 400);
  assert.equal((await frames(bad)).at(-1).code, 'invalid_request');
  store.close();
});

test('/api/agent/ag-ui streams RUN_STARTED, step and delta frames while ask() is still pending', async () => {
  const store = open();
  let releaseAsk!: () => void;
  const gate = new Promise<void>(resolve => { releaseAsk = resolve; });
  let askDone = false;
  const ask = async (input: { hooks: { onStatus(p: 'thinking' | 'search'): void; onText(d: string): void } }) => {
    input.hooks.onStatus('thinking');
    input.hooks.onText('流式第一段，');
    await gate;
    input.hooks.onText('流式第二段。');
    askDone = true;
    return { text: '流式第一段，流式第二段。' };
  };

  const res = await call(store, input('测试 AG-UI 实时流式'), {}, ask);
  assert.equal(askDone, false);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);

  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let raw = '';
  while (!raw.includes('RUN_STARTED') || !raw.includes('STEP_STARTED') || !raw.includes('流式第一段，')) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    raw += dec.decode(chunk.value, { stream: true });
  }
  assert.equal(askDone, false);

  releaseAsk();
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    raw += dec.decode(chunk.value, { stream: true });
  }
  raw += dec.decode();
  assert.equal(askDone, true);
  const events = raw.split('\n\n').filter(Boolean).map(f => JSON.parse(f.replace(/^data: /, '')));
  assert.equal(events[0]?.type, 'RUN_STARTED');
  assert.ok(events.some(e => e.type === 'STEP_STARTED' && e.stepName === 'thinking'));
  assert.ok(events.some(e => e.type === 'TEXT_MESSAGE_CONTENT' && e.delta.includes('流式第一段，')));
  assert.equal(events.at(-1)?.type, 'RUN_FINISHED');
  store.close();
});
