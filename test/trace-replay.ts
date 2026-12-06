import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkTmp } from './tmp-dir.ts';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { systemTrace, traceText, type GroupTurnLog } from '../src/group-agent/turn-log.ts';
import { GROUP_API_MODELS } from '../src/group-agent/catalog.ts';
import { withModelIdentity } from '../src/group-agent/prompt.ts';
import {
  DEFAULT_VARIANT, IMAGE_OMITTED_TEXT, JOURNAL_NAME, RECORDED, REPO_ROOT, TRACES_NAME, UNAVAILABLE_TEXT, correctionsFrom, directStream, execute, exportSql,
  exportTraces, inferRole, outDirProblem, parseLabels, parseTraces, parseVariant, productionToolDefs, readOnlySelect, recordedCalls, replayTurn, runReplay, skipReason,
  summarize, tracedSystem, withThinking, type ReplayRecord, type Variant,
} from '../eval/trace-replay.ts';

// Synthetic data only: no real group, member, nickname or chat text.
const PROMPT = '【群友 在群里发给你的消息】\n示例项目最新版本是多少？';
const secrets = { get: () => 'synthetic-key' };
const tmp = () => mkTmp('trace-replay-');
const GEMINI = GROUP_API_MODELS.find(m => m.provider === 'vercel-gateway')!;

function trace(over: Partial<GroupTurnLog> = {}): GroupTurnLog {
  return {
    v: 1, id: '9001', at: '2026-10-20T01:00:00.000Z', ms: 1200, group: 'g-test', document: false, status: 'ok',
    provider: 'deepseek-official', model: 'deepseek-flash', fallback: false, skipped: [], tools: ['web_search'],
    question: '示例项目最新版本是多少？', prompt: PROMPT, system: { sha256: '0'.repeat(64), chars: 10 },
    attempts: [{
      provider: 'deepseek-official', id: 'deepseek-flash', called: true, stopReason: 'stop', messages: [
        { role: 'user', content: [{ type: 'text', text: PROMPT }], timestamp: 1 },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'call-1', name: 'web_search', arguments: { query: '示例项目 最新版本' } }], usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }, stopReason: 'toolUse' },
        { role: 'toolResult', toolCallId: 'call-1', toolName: 'web_search', content: [{ type: 'text', text: '示例项目 v1.2.3 已发布' }], isError: false, timestamp: 2 },
        { role: 'assistant', content: [{ type: 'text', text: '最新是 v1.2.3' }], usage: { input: 150, output: 20, cacheRead: 50, cacheWrite: 0 }, stopReason: 'stop' },
      ],
    }],
    ...over,
  };
}

function scripted(steps: Parameters<ReturnType<typeof createFauxCore>['setResponses']>[0]) {
  const faux = createFauxCore({ models: [{ id: 'scripted', contextWindow: 128_000 }] });
  faux.setResponses(steps);
  return faux.streamSimple as unknown as StreamFn;
}

const toolResultText = (context: { messages: unknown[] }) => (context.messages as { role: string; content: { text?: string }[] }[])
  .filter(m => m.role === 'toolResult').map(m => m.content.map(b => b.text ?? '').join('')).join('|');

test('a call with the recorded name and args gets the recorded result, on the production tool list', async () => {
  let offered: string[] = [];
  let seen = '';
  let system = '';
  const inner = scripted([
    fauxAssistantMessage(fauxToolCall('web_search', { query: '示例项目 最新版本' }), { stopReason: 'toolUse' }),
    (context) => { seen = toolResultText(context); return fauxAssistantMessage(fauxText('是 v1.2.3')); },
  ]);
  const stream: StreamFn = (model, context, options) => {
    // pi-agent-core sends a transcript: the system message carries the prompt and the tools it adds.
    const head = (context.messages as unknown as { role: string; content: string; toolsAdded?: { name: string }[] }[])[0]!;
    offered = (head.toolsAdded ?? []).map(t => t.name);
    system = head.content;
    return inner(model, context, options);
  };
  const record = await replayTurn(trace(), DEFAULT_VARIANT, { streamFn: stream, secrets });
  assert.equal(record.status, 'ok');
  assert.equal(record.answer, '是 v1.2.3');
  assert.deepEqual(record.calls, [{ name: 'web_search', args: { query: '示例项目 最新版本' }, matched: true }]);
  assert.equal(record.unmatched, 0);
  assert.equal(seen, '示例项目 v1.2.3 已发布');
  assert.equal(record.role, 'member');
  assert.equal(record.model, 'deepseek-official/deepseek-flash');
  for (const name of ['web_search', 'web_fetch', 'corpus_search', 'history_search', 'see_image', 'send_group_file', 'current_model']) assert.ok(offered.includes(name), name);
  assert.equal(offered.includes('save_correction'), false, 'a member is not offered admin tools');
  assert.ok(system.length > 1000, 'the repo system prompt plus the model identity');
  // trace() is a trace from before #1166: only the digest, so the prompt is rebuilt by role.
  assert.equal(record.system?.source, 'repo');
  assert.equal(record.system?.matchesTrace, false);
});

/** What the model got as its system message, for each request. */
function systemCapture(seen: string[]): StreamFn {
  return (model, context, options) => {
    seen.push((context.messages as unknown as { role: string; content: string }[])[0]!.content);
    return scripted([fauxAssistantMessage(fauxText('好'))])(model, context, options);
  };
}

const TRACED_SYSTEM = '你是示例群的助手。\n## 管理员修正记录\n1. 示例修正：版本号以发布页为准。';

test('#1166 a trace with the system text replays exactly that text, and matchesTrace is true', async () => {
  // Written the way the group object writes it (systemTrace, then traceText), read back the way export reads it.
  const written = trace({ tools: [], attempts: [], system: await systemTrace(TRACED_SYSTEM) });
  const [log] = parseTraces(traceText(written).text);
  assert.equal(log!.system?.text, TRACED_SYSTEM);
  assert.equal(await tracedSystem(log!), TRACED_SYSTEM);
  const seen: string[] = [];
  const record = await replayTurn(log!, DEFAULT_VARIANT, { streamFn: systemCapture(seen), secrets, corrections: '不该用到的修正' });
  assert.equal(record.status, 'ok');
  const model = GROUP_API_MODELS.find(m => `${m.provider}/${m.id}` === record.model)!;
  assert.deepEqual(seen, [withModelIdentity(TRACED_SYSTEM, model)],'the traced text plus the model identity, as runAttempt adds it');
  assert.deepEqual(record.system, { source: 'trace', sha256: log!.system!.sha256, chars: TRACED_SYSTEM.length, matchesTrace: true });

  // system=repo still rebuilds by role, so the traced prompt and today's code can be compared on the same turns.
  const repo = await replayTurn(log!, parseVariant('name=repo,system=repo'), { streamFn: systemCapture(seen), secrets });
  assert.equal(repo.system?.source, 'repo');
  assert.equal(repo.system?.matchesTrace, false);
  assert.notEqual(repo.fingerprint, record.fingerprint);
  assert.equal(parseVariant('name=a').system, 'trace', 'the default variant uses the traced text');
});

test('#1166 an old trace or a text that is not the original rebuilds by role', async () => {
  const digest = await systemTrace(TRACED_SYSTEM);
  const cut = trace({ tools: [], attempts: [], system: { ...digest, text: `${TRACED_SYSTEM.slice(0, 5)}…[truncated 9 chars]` } });
  const old = trace({ tools: [], attempts: [], system: { sha256: digest.sha256, chars: digest.chars } });
  assert.equal(await tracedSystem(cut), undefined);
  assert.equal(await tracedSystem(old), undefined);
  assert.equal(await tracedSystem(trace({ system: undefined })), undefined);
  for (const log of [cut, old]) {
    const seen: string[] = [];
    const record = await replayTurn(log, DEFAULT_VARIANT, { streamFn: systemCapture(seen), secrets, corrections: '示例修正二' });
    assert.equal(record.system?.source, 'repo+corrections');
    assert.equal(record.system?.matchesTrace, false);
    assert.match(seen[0]!, /示例修正二/);
    assert.equal(seen[0]!.includes(TRACED_SYSTEM), false);
  }
});

test('different args or an unrecorded tool get the fixed sentence and are counted; current_model runs locally', async () => {
  const results: string[] = [];
  const stream = scripted([
    fauxAssistantMessage([fauxToolCall('web_search', { query: '别的关键词' }, { id: 'a' }), fauxToolCall('corpus_search', { query: '示例' }, { id: 'b' }), fauxToolCall('current_model', {}, { id: 'c' })], { stopReason: 'toolUse' }),
    (context) => { results.push(toolResultText(context)); return fauxAssistantMessage(fauxText('不知道')); },
  ]);
  const record = await replayTurn(trace(), DEFAULT_VARIANT, { streamFn: stream, secrets });
  assert.equal(record.unmatched, 2);
  assert.deepEqual(record.calls.map(c => c.matched), [false, false, 'local']);
  assert.equal(results[0]!.split('|').filter(t => t === UNAVAILABLE_TEXT).length, 2);
});

test('recorded calls pair results by id, keep no image bytes, and identical calls replay in order', async () => {
  const log = trace({
    attempts: [{
      provider: 'deepseek-official', id: 'deepseek-flash', called: true, messages: [
        { role: 'assistant', content: [{ type: 'toolCall', id: 'x', name: 'see_image', arguments: {} }, { type: 'toolCall', id: 'y', name: 'web_fetch', arguments: { url: 'https://example.test/a' } }] },
        { role: 'toolResult', toolCallId: 'y', toolName: 'web_fetch', content: [{ type: 'text', text: '页面一' }], isError: false },
        { role: 'toolResult', toolCallId: 'x', toolName: 'see_image', content: [{ type: 'image', data: '[12 base64 chars]', mimeType: 'image/png' }], isError: false },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'z', name: 'web_fetch', arguments: { url: 'https://example.test/a' } }] },
        { role: 'toolResult', toolCallId: 'z', toolName: 'web_fetch', content: [{ type: 'text', text: '页面二' }], isError: true },
      ],
    }],
  });
  const calls = recordedCalls(log);
  assert.deepEqual(calls.map(c => [c.name, c.content[0]?.type === 'text' ? c.content[0].text : '']), [['see_image', IMAGE_OMITTED_TEXT], ['web_fetch', '页面一'], ['web_fetch', '页面二']]);
  const got: string[] = [];
  const stream = scripted([
    fauxAssistantMessage([fauxToolCall('web_fetch', { url: 'https://example.test/a' }, { id: 'p' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('web_fetch', { url: 'https://example.test/a' }, { id: 'q' })], { stopReason: 'toolUse' }),
    (context) => { got.push(toolResultText(context)); return fauxAssistantMessage(fauxText('好')); },
  ]);
  const record = await replayTurn(log, DEFAULT_VARIANT, { streamFn: stream, secrets });
  assert.equal(got[0], '页面一|页面二');
  assert.equal(record.unmatched, 0);
});

test('the thinking variant changes the outgoing request; default keeps the production map', async () => {
  const seen: unknown[] = [];
  const capture: StreamFn = (model, context, options) => { seen.push(options?.reasoning); return scripted([fauxAssistantMessage(fauxText('好'))])(model, context, options); };
  for (const thinking of ['default', 'high', 'off'] as const) await replayTurn(trace({ tools: [], attempts: [] }), { ...DEFAULT_VARIANT, thinking }, { streamFn: capture, secrets });
  const gemini: Variant = { ...DEFAULT_VARIANT, model: GEMINI };
  for (const thinking of ['default', 'off'] as const) await replayTurn(trace({ tools: [], attempts: [] }), { ...gemini, thinking }, { streamFn: capture, secrets });
  assert.deepEqual(seen, [undefined, 'high', undefined, 'medium', undefined]);

  // Through pi-ai's own request builder: DeepSeek's thinking switch in the HTTP body.
  const bodies: Record<string, unknown>[] = [];
  const sse = ['{"id":"r","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{"content":"好"},"finish_reason":null}]}',
    '{"id":"r","object":"chat.completion.chunk","created":0,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}', '[DONE]'];
  const fakeFetch = (async (_url: unknown, init?: { body?: unknown }) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(sse.map(line => `data: ${line}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
  const viaPi: StreamFn = (model, context, options) => directStream(model, context, { ...options, fetch: fakeFetch });
  const off = await replayTurn(trace({ tools: [], attempts: [] }), DEFAULT_VARIANT, { streamFn: viaPi, secrets });
  const on = await replayTurn(trace({ tools: [], attempts: [] }), { ...DEFAULT_VARIANT, thinking: 'high' }, { streamFn: viaPi, secrets });
  assert.equal(off.status, 'ok');
  assert.equal(on.status, 'ok');
  assert.deepEqual(bodies.map(b => b.thinking), [{ type: 'disabled' }, { type: 'enabled' }]);
  assert.ok((bodies[0]!.tools as unknown[]).length > 5, 'the production tools are in the request');
  assert.notEqual(off.fingerprint, on.fingerprint);
  assert.equal(withThinking(capture, 'default'), capture);
});

test('output directories must be new and outside the repository, links resolved', () => {
  const base = tmp();
  assert.equal(outDirProblem(path.join(base, 'new')), undefined);
  assert.match(outDirProblem(base)!, /已存在/);
  assert.match(outDirProblem(path.join(REPO_ROOT, 'trace-out'))!, /仓库里/);
  assert.match(outDirProblem(path.join(base, 'missing', 'x'))!, /上级目录不存在/);
  assert.match(outDirProblem(path.join(base, 'gone'), { resume: true })!, /不存在/);
  assert.equal(outDirProblem(base, { resume: true }), undefined);
  fs.symlinkSync(REPO_ROOT, path.join(base, 'link'));
  assert.match(outDirProblem(path.join(base, 'link', 'x'))!, /仓库里/);
});

test('export runs only one keyset SELECT per page on local read-only SQLite and writes one trace per line', async () => {
  const sql = exportSql({ from: '2026-10-01', to: '2026-10-24', page: 2, after: { at: '2026-10-02T00:00:00.000Z', grp: 'g-test', turnId: '9001' } });
  assert.ok(readOnlySelect(sql));
  assert.match(sql, /^SELECT grp, turn_id, at, truncated, trace FROM group_agent_traces WHERE day >= '2026-10-01' AND day <= '2026-10-24' AND \(at, grp, turn_id\) > /);
  assert.equal(readOnlySelect('SELECT 1; DELETE FROM group_agent_traces'), false);
  assert.equal(readOnlySelect('DELETE FROM group_agent_traces'), false);
  assert.throws(() => exportSql({ from: "2026-10-01' OR 1=1 --", to: '2026-10-24', page: 1 }));
  assert.throws(() => exportSql({ from: '2026-10-01', to: '2026-10-24', page: 1, after: { at: "x'", grp: 'g', turnId: '1' } }));

  const base = tmp();
  const dbPath = path.join(base, 'qqbot.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE group_agent_traces (grp TEXT NOT NULL, turn_id TEXT NOT NULL, day TEXT NOT NULL, at TEXT NOT NULL, truncated INTEGER NOT NULL DEFAULT 0, trace TEXT NOT NULL, PRIMARY KEY (grp, turn_id))');
  const insert = db.prepare('INSERT INTO group_agent_traces (grp, turn_id, day, at, truncated, trace) VALUES (?, ?, ?, ?, 0, ?)');
  insert.run('g-test', '1', '2026-10-02', '2026-10-02T00:00:00.000Z', JSON.stringify(trace({ id: '1' })));
  insert.run('g-test', '2', '2026-10-02', '2026-10-02T00:00:01.000Z', JSON.stringify(trace({ id: '2' })));
  insert.run('g-test', '3', '2026-10-02', '2026-10-02T00:00:02.000Z', JSON.stringify(trace({ id: '3' })));
  db.close();

  const out = path.join(base, 'export');
  const rows = await exportTraces({ env: 'staging', db: dbPath, from: '2026-10-01', to: '2026-10-24', page: 2, out, print: false }, {
    stderr: () => {}, stdout: () => {},
  });
  assert.equal(rows, 3);
  assert.deepEqual(fs.readFileSync(path.join(out, TRACES_NAME), 'utf8').trim().split('\n').map(l => JSON.parse(l).id), ['1', '2', '3']);
  assert.equal(fs.statSync(out).mode & 0o777, 0o700);

  const seenSql: string[] = [];
  const out2 = path.join(base, 'export-pages');
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows2 = await exportTraces({ env: 'staging', from: '2026-10-01', to: '2026-10-24', page: 2, out: out2, print: false }, {
      select: s => { seenSql.push(s); return ro.prepare(s).all().map(r => ({ ...r })) as Record<string, unknown>[]; },
      stderr: () => {},
      stdout: () => {},
    });
    assert.equal(rows2, 3);
    assert.equal(seenSql.length, 2);
    assert.match(seenSql[1]!, /> \('2026-10-02T00:00:01.000Z', 'g-test', '2'\)/);
  } finally {
    ro.close();
  }

  await assert.rejects(() => exportTraces({ env: 'staging', db: dbPath, from: '2026-10-01', to: '2026-10-24', page: 2, out, print: false }, { stderr: () => {}, stdout: () => {} }), /已存在/);
  await assert.rejects(() => exportTraces({ env: 'staging', db: dbPath, from: '2026-10-01', to: '2026-10-24', page: 2, out: path.join(REPO_ROOT, 'x'), print: false }, { stderr: () => {}, stdout: () => {} }), /仓库里/);
  const printed: string[] = [];
  await exportTraces({ env: 'staging', db: dbPath, from: '2026-10-01', to: '2026-10-24', page: 20, limit: 5, out: '', print: true }, { stderr: () => {}, stdout: t => printed.push(t) });
  assert.match(printed[0]!, /^sqlite3 -readonly .+ 'SELECT .* LIMIT 5'/);
});

test('roles, skips, variants and corrections', () => {
  assert.equal(inferRole(trace()), 'member');
  assert.equal(inferRole(trace({ tools: ['send_group_message'] })), 'manager');
  assert.equal(inferRole(trace({ tools: ['save_correction'] })), 'admin');
  assert.equal(inferRole(trace(), 'admin'), 'admin');
  assert.ok(productionToolDefs('admin').some(t => t.name === 'switch_model'));
  assert.equal(skipReason(trace({ document: true })), 'document');
  assert.equal(skipReason({ ...trace(), truncated: { bytes: 1, cap: 1 } } as GroupTurnLog), 'truncated');
  assert.equal(skipReason(trace({ prompt: undefined, attempts: [] })), 'no_prompt');
  const v = parseVariant('name=gem-high,model=vercel-gateway/google/gemini-4-argon,thinking=high,system=/x/sys.txt', () => '系统提示');
  assert.equal(v.model !== 'trace' && v.model.id, 'google/gemini-4-argon');
  assert.deepEqual(v.system, { file: '/x/sys.txt', text: '系统提示' });
  assert.throws(() => parseVariant('name=a,model=gpt-unknown'), /catalog/);
  assert.throws(() => parseVariant(`name=${RECORDED}`));
  assert.throws(() => parseVariant('name=a,thinking=loud'));
  assert.match(correctionsFrom(JSON.stringify([{ results: [{ t: '2026-10-01T00:00:00.000Z', text: '示例修正一' }], success: true }])), /示例修正一/);
});

const rec = (over: Partial<ReplayRecord>): ReplayRecord => ({ turn: 'g-test:1', id: '1', group: 'g-test', at: '', variant: 'a', fingerprint: 'f', status: 'ok', images: 0, calls: [], unmatched: 0, answer: '', usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 }, ms: 0, ...over });

test('summary and label agreement per variant', () => {
  const call = (name: string) => ({ name, args: {}, matched: true as const });
  const records = [
    rec({ turn: 'g-test:1', id: '1', calls: [call('web_search')] }),
    rec({ turn: 'g-test:2', id: '2', calls: [] }),
    rec({ turn: 'g-test:3', id: '3', calls: [call('web_fetch'), { name: 'web_search', args: {}, matched: false }], unmatched: 1, images: 1 }),
    rec({ turn: 'g-test:4', id: '4', status: 'failed' }),
    rec({ turn: 'g-test:5', id: '5', status: 'skipped', skipped: 'document' }),
    rec({ turn: 'g-test:1', id: '1', variant: RECORDED, status: 'recorded' }),
  ];
  const labels = parseLabels([
    '{"id":"g-test:1","shouldCallTool":true,"tools":["web_search"]}',
    '{"id":"2","shouldCallTool":true,"note":"示例：应该先搜索"}',
    '{"id":"g-test:3","shouldCallTool":true,"tools":["web_search","web_fetch"]}',
    '', '{"id":"g-test:9","shouldCallTool":false}',
  ].join('\n'));
  const [recorded, a] = summarize(records, labels);
  assert.equal(recorded!.variant, RECORDED);
  assert.equal(recorded!.withTool, 0);
  assert.deepEqual({ ...a!, labels: undefined }, {
    variant: 'a', turns: 4, skipped: 1, failed: 1, imageTurns: 1, withTool: 2, withToolPct: 66.7, meanCalls: 1, unmatchedCalls: 1, turnsWithUnmatched: 1,
    tokens: { input: 40, output: 4, cacheRead: 0, cacheWrite: 0 }, labels: undefined,
  });
  assert.deepEqual(a!.labels, { labeled: 3, shouldCallTool: { n: 3, agree: 2, agreePct: 66.7, tp: 2, fp: 0, fn: 1, tn: 0 }, tools: { n: 2, hit: 2, hitPct: 100 } });
  assert.throws(() => parseLabels('{"shouldCallTool":true}'), /缺少 id/);
  assert.throws(() => parseLabels('{"id":"1","shouldCallTool":"yes"}'), /布尔/);
});

test('runs are serial with the interval, resume from the journal, and refuse a changed variant', async () => {
  const traces = [trace({ id: '1' }), trace({ id: '2', document: true }), trace({ id: '3' })];
  const variants: Variant[] = [DEFAULT_VARIANT, { ...DEFAULT_VARIANT, name: 'high', thinking: 'high' }];
  let inFlight = 0, most = 0, calls = 0;
  const stream: StreamFn = (model, context, options) => {
    calls += 1;
    return scripted([async () => {
      inFlight += 1; most = Math.max(most, inFlight);
      await new Promise(resolve => setTimeout(resolve, 5));
      inFlight -= 1;
      return fauxAssistantMessage(fauxText('好'));
    }])(model, context, options);
  };
  const sleeps: number[] = [];
  const written: ReplayRecord[] = [];
  const hooks = { prior: [] as ReplayRecord[], intervalMs: 50, sleep: async (ms: number) => { sleeps.push(ms); }, onRecord: (r: ReplayRecord) => written.push(r) };
  const first = await runReplay(traces, variants, { streamFn: stream, secrets }, hooks);
  assert.equal(first.length, 9);
  assert.equal(calls, 4);
  assert.equal(most, 1);
  assert.deepEqual(sleeps, [50, 50, 50], 'no wait before the first call or for the skipped document turn');
  assert.deepEqual(first.filter(r => r.id === '2').map(r => r.skipped), ['document', 'document', 'document']);

  calls = 0;
  const again = await runReplay(traces, variants, { streamFn: stream, secrets }, { ...hooks, prior: written.slice(0, 5), onRecord: () => {} });
  assert.equal(again.length, 9);
  assert.equal(calls, 2, 'only the third turn runs again');
  await assert.rejects(() => runReplay(traces, [{ ...DEFAULT_VARIANT, thinking: 'low' }], { streamFn: stream, secrets }, { ...hooks, prior: written }), /不一样/);
});

test('the command line replays into a private directory, resumes, and reports with labels', async () => {
  const base = tmp();
  const tracesFile = path.join(base, TRACES_NAME);
  fs.writeFileSync(tracesFile, `${JSON.stringify(trace({ id: '1' }))}\n${JSON.stringify(trace({ id: '2' }))}\n`);
  const out = path.join(base, 'run');
  const lines: string[] = [];
  const io = (streamFn?: StreamFn) => ({ stdout: (t: string) => lines.push(t), stderr: (t: string) => lines.push(t), env: streamFn ? { DEEPSEEK_API_KEY: 'synthetic-key' } : {}, ...(streamFn ? { streamFn } : {}), sleep: async () => {} });
  // One fresh script per request: a tool call first, then an answer once a result is in the context.
  let calls = 0;
  const stream: StreamFn = (m, c, o) => {
    calls += 1;
    const answered = c.messages.some(message => message.role === 'toolResult');
    return scripted([answered ? fauxAssistantMessage(fauxText('好')) : fauxAssistantMessage(fauxToolCall('web_search', { query: '示例项目 最新版本' }), { stopReason: 'toolUse' })])(m, c, o);
  };
  assert.equal(await execute(['replay', '--traces', tracesFile, '--out', out], io()), 1, 'no key in the environment');
  assert.ok(lines.at(-1)!.includes('DEEPSEEK_API_KEY'));
  assert.equal(await execute(['replay', '--traces', tracesFile, '--out', out, '--limit', '1', '--variant', 'name=base', '--variant', 'name=hi,thinking=high'], io(stream)), 0);
  assert.equal(calls, 4);
  assert.equal(await execute(['replay', '--traces', tracesFile, '--out', out, '--variant', 'name=base'], io(stream)), 1, 'an existing directory needs --resume');
  assert.equal(await execute(['replay', '--traces', tracesFile, '--out', out, '--resume', '--variant', 'name=base', '--variant', 'name=hi,thinking=high'], io(stream)), 0);
  assert.equal(calls, 8);
  const journal = fs.readFileSync(path.join(out, JOURNAL_NAME), 'utf8').trim().split('\n').map(l => JSON.parse(l) as ReplayRecord);
  assert.equal(journal.length, 6);
  assert.equal(fs.statSync(path.join(out, JOURNAL_NAME)).mode & 0o777, 0o600);
  const labels = path.join(base, 'labels.jsonl');
  fs.writeFileSync(labels, '{"id":"1","shouldCallTool":true,"tools":["web_search"]}\n');
  lines.length = 0;
  assert.equal(await execute(['report', '--out', out, '--labels', labels], io()), 0);
  const summary = JSON.parse(fs.readFileSync(path.join(out, 'summary.json'), 'utf8'));
  assert.deepEqual(summary.map((s: { variant: string }) => s.variant), [RECORDED, 'base', 'hi']);
  assert.equal(summary[1].withToolPct, 100);
  assert.equal(summary[1].labels.shouldCallTool.agreePct, 100);
  assert.match(lines.join('\n'), /\| base \| 2 \|/);
  assert.equal(await execute(['replay', '--traces', tracesFile, '--out', path.join(REPO_ROOT, 'replay-out')], io(stream)), 1);
});
