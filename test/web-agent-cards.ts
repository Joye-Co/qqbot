import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { d1Sql } from '../src/db/sql.js';
import { fakeD1 } from './fake-d1.js';
import { openMigratedDb } from './helpers/migrated-d1.js';

// #1546: the agent really calls show_answer_card / show_topic_card. Offline: a scripted model, fake D1, no AG-UI endpoint needed
// (#1418 is not merged; the chat stream's internal `tool` event is what its translator reads).
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-web-cards-'));
process.env.QQBOT_CONFIG_DIR = path.join(root, 'config');
const { edgeChat } = await import('../src/web-agent/edge-chat.js');
const { handleWebAgent } = await import('../src/web-agent/edge-http.js');
const { runAgentTurn, webSystem, WEB_SYSTEM } = await import('../src/web-agent/edge-ask.js');
const { CARD_RULES, CARD_TOOL_NAMES, MAX_CARDS_PER_ANSWER, createCardSession, d1CardChecks } = await import('../src/web-agent/card-tools.js');
const { webTurnTrace } = await import('../src/web-agent/turn-trace.js');
const { stripCardToolLeak } = await import('../src/web-agent/edge-output.js');
after(() => fs.rmSync(root, { recursive: true, force: true }));

const T = '2026-10-15T02:00:00.000Z';
const NOW = Date.parse(T);
const LIMITS = { dailyLimit: 20, guestDaily: 200, guestPerIpDaily: 10, timeoutMs: 60_000 };

function open() {
  const db = openMigratedDb();
  db.prepare("INSERT INTO users(id, email, created_at, status) VALUES (?,?,?,'active')").run('user-1', 'a@example.org', T);
  for (const id of ['qa00000001', 'qa00000002', 'qa00000003', 'qa00000004', 'qa00000005', 'qa00000006']) {
    db.prepare('INSERT INTO public_qa (id, question, answer, asked_on, url, visitor) VALUES (?,?,?,?,?,1)').run(id, `卡片测试 ${id} 怎么做`, id === 'qa00000001' ? '公开的答案正文，话题见 /topics?filter=backend' : '公开的答案正文', '2026-10-01', `/qa/${id}`);
    db.prepare('INSERT INTO public_qa_fts (qa_id, body) VALUES (?,?)').run(id, `卡片测试 ${id} 怎么做\n公开的答案正文${id === 'qa00000001' ? ' 话题见 /topics?filter=backend' : ''}`);
  }
  db.prepare('INSERT INTO topic_nodes (id, name, intro, parent_id, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?)').run('backend', '后端', '', null, 0, T, T);
  return { store: { db, close: () => db.close() }, sql: d1Sql(fakeD1(db)) };
}

/** A scripted model; `seen` records the tool names and system prompt each model call got. */
function script(responses: ReturnType<typeof fauxAssistantMessage>[]) {
  const core = createFauxCore({ models: [{ id: 'scripted', contextWindow: 128_000 }] });
  core.setResponses(responses);
  const seen: { tools: string[]; system: string }[] = [];
  const streamFn = ((model: any, context: any, options: any) => { seen.push({ tools: [...(context.tools ?? []), ...(context.messages ?? []).flatMap((m: any) => m.toolsAdded ?? [])].map((t: any) => t.name), system: context.systemPrompt ?? (context.messages ?? []).filter((m: any) => m.role === 'system').map((m: any) => m.content).join('\n') }); return core.streamSimple(model, context, options); }) as any;
  return { streamFn, model: core.getModel() as any, seen };
}
const call = (name: string, args: object, id = `c${Math.random()}`) => fauxAssistantMessage(fauxToolCall(name, args as any, { id } as any), { stopReason: 'toolUse' });
const cards = (txt: string, ...calls: ReturnType<typeof fauxAssistantMessage>[]) => [...calls, fauxAssistantMessage(fauxText(txt))];

/** `retrieve`: queries run through the turn's own search before the model answers, so their hits count as retrieved this turn. */
async function turn(responses: ReturnType<typeof fauxAssistantMessage>[], { withCards = true, viewer = { userId: 'user-1' } as any, retrieve = [] as string[], fail = false } = {}) {
  const { store, sql } = open();
  const s = script(responses);
  const tools: any[] = [];
  const text: string[] = [];
  const result = await edgeChat(viewer, '后端怎么做', { delta: t => text.push(t), replace: t => text.push(t), tool: c => tools.push(c) }, new AbortController().signal, {
    sql, limits: LIMITS, now: () => NOW, cards: withCards,
    ask: async input => {
      for (const q of retrieve) await input.search(`卡片测试 ${q} 怎么做`);
      const out = await runAgentTurn({ streamFn: s.streamFn, model: s.model, ...input });
      return fail ? { ...out, text: '', trace: { ...(out.trace as any), error: 'model down' } } : out;
    },
  });
  store.close();
  return { result, tools, text: text.join(''), seen: s.seen };
}

test('cards on: the tool list has both card tools and the prompt has the rules; off: neither', async () => {
  const on = await turn(cards('好的，见 /qa/qa00000001'), { withCards: true });
  assert.ok(CARD_TOOL_NAMES.every(n => on.seen[0].tools.includes(n)), JSON.stringify(on.seen[0].tools));
  assert.ok(on.seen[0].system.includes(CARD_RULES));
  const off = await turn(cards('好的'), { withCards: false });
  assert.ok(CARD_TOOL_NAMES.every(n => !off.seen[0].tools.includes(n)), off.seen[0].tools.join());
  assert.equal(off.seen[0].system, webSystem(false), 'switch off: the prompt is exactly the old one');
  assert.ok(off.seen[0].tools.includes('public_knowledge_search'));
});

test('prompt: the card rules are appended only when asked, and say when not to call, the cap and keeping the link', () => {
  assert.equal(webSystem(true), WEB_SYSTEM);
  assert.equal(webSystem(false, false), webSystem(false));
  for (const hasWeb of [true, false]) {
    const withCards = webSystem(hasWeb, true);
    assert.ok(withCards.startsWith(webSystem(hasWeb)), 'the old prompt stays a prefix');
    assert.equal(withCards.slice(webSystem(hasWeb).length), `\n${CARD_RULES}`);
  }
  assert.match(CARD_RULES, new RegExp(`最多展示 ${MAX_CARDS_PER_ANSWER} 张`));
  assert.match(CARD_RULES, /没有来源编号/);
  assert.match(CARD_RULES, /仍照常写结论，并保留站内链接/);
  assert.equal(MAX_CARDS_PER_ANSWER, 5);
});

test('a public answer and a public topic produce tool events with the right ids; the text answer is untouched', async () => {
  const r = await turn(cards('结论如下，详见 /qa/qa00000001', call('show_answer_card', { qaId: 'qa00000001' }), call('show_topic_card', { topicId: 'backend' })), { retrieve: ['qa00000001'] });
  assert.deepEqual(r.tools.map(({ toolCallId, ...c }) => c), [{ name: 'show_answer_card', id: 'qa00000001' }, { name: 'show_topic_card', id: 'backend' }]);
  assert.ok(new Set(r.tools.map(c => c.toolCallId)).size === 2);
  assert.equal(r.result.status, 'ok');
  assert.match(r.text, /结论如下/);
});

test('no card call, no event', async () => {
  const r = await turn(cards('没有来源，只给文字'));
  assert.deepEqual(r.tools, []);
});

test('unknown, withdrawn, malformed and extra-argument ids give an error to the model and no event', async () => {
  const bad = [
    call('show_answer_card', { qaId: 'qa99999999' }),            // not public (or withdrawn: the row is gone)
    call('show_topic_card', { topicId: 'no-such-topic' }),
    call('show_answer_card', { qaId: '../etc/passwd' }),         // not an id
    call('show_answer_card', { qaId: 'qa00000001 12345678' }),   // has a space and digits
    call('show_answer_card', { qaId: 'qa00000001', extra: 1 }),  // schema refuses extra keys
    call('show_topic_card', { qaId: 'qa00000001' }),             // wrong argument name
  ];
  const r = await turn(cards('文字回答照旧', ...bad), { retrieve: ['qa00000001'] });
  assert.deepEqual(r.tools, []);
  assert.equal(r.result.status, 'ok');
  assert.match(r.text, /文字回答照旧/);
  const log = JSON.stringify((r.result as any).log.trace.messages);
  assert.match(log, /不在本轮检索结果里/);
  assert.match(log, /不是合法的公开 id/);
});

test('a withdrawn answer stops producing a card', async () => {
  const { store, sql } = open();
  const s = script(cards('x', call('show_answer_card', { qaId: 'qa00000002' })));
  store.db.prepare('DELETE FROM public_qa WHERE id=?').run('qa00000002');
  const tools: any[] = [];
  await edgeChat({ userId: 'user-1' }, '问', { delta() {}, replace() {}, tool: c => tools.push(c) }, new AbortController().signal, { sql, limits: LIMITS, now: () => NOW, cards: true, ask: i => runAgentTurn({ streamFn: s.streamFn, model: s.model, ...i }) });
  assert.deepEqual(tools, []);
  store.close();
});

test('at most five cards per answer, a repeated id counts once, card calls do not use the tool-call budget', async () => {
  const six = ['qa00000001', 'qa00000002', 'qa00000003', 'qa00000004', 'qa00000005', 'qa00000006'].map(id => call('show_answer_card', { qaId: id }));
  const r = await turn(cards('六条里只出五张', ...six.slice(0, 5), call('show_answer_card', { qaId: 'qa00000001' })), { retrieve: ['qa00000001', 'qa00000002', 'qa00000003', 'qa00000004', 'qa00000005', 'qa00000006'] });
  assert.deepEqual(r.tools.map(c => c.id), ['qa00000001', 'qa00000002', 'qa00000003', 'qa00000004', 'qa00000005']);
  assert.match(JSON.stringify((r.result as any).log.trace.messages), /最多调用 5 次卡片工具|这张卡片已经展示过/);
  assert.doesNotMatch(JSON.stringify((r.result as any).log.trace.messages), /本轮工具调用已达上限/);
  assert.match(r.text, /六条里只出五张/);
});

test('card session: the cap and dedupe live in the session, so a retried attempt cannot exceed five', async () => {
  const events: string[] = [];
  const session = createCardSession({ qaPublic: async () => true, topicPublic: async () => true }, c => events.push(c.id));
  session.allowAnswers(['qa00000001', ...Array.from({ length: 8 }, (_, i) => `id${i}`)]);
  for (let i = 0; i < 8; i++) await session.call('show_answer_card', { qaId: `id${i}` });
  session.commit();
  assert.equal(events.length, 5);
  assert.match(await session.call('show_answer_card', { qaId: 'id0' }), /已达上限/);
  const failing = createCardSession({ qaPublic: async () => { throw new Error('db down'); }, topicPublic: async () => true }, c => events.push(c.id));
  failing.allowAnswers(['qa00000001']);
  assert.match(await failing.call('show_answer_card', { qaId: 'qa00000001' }), /^错误/);
});

test('output redaction still applies next to a card: the existing host filter removes mail addresses', async () => {
  // Phone numbers and 5+ digit runs are removed by stripContacts in the AG-UI translator (#1418, tested there); this PR adds no second filter.
  const r = await turn(cards('联系 who@mail.com，详见 /qa/qa00000001', call('show_answer_card', { qaId: 'qa00000001' })), { retrieve: ['qa00000001'] });
  assert.doesNotMatch(r.text + (r.result as any).text, /who@mail/);
  assert.match((r.result as any).text, /\[邮箱\]/);
  assert.equal(r.tools.length, 1);
});

test('HTTP: the chat stream carries a `tool` event only when the host turns cards on; the default path never registers the tools', async () => {
  const run = async (cardsOn: boolean) => {
    const { store } = open();
    const s = script(cards('见 /qa/qa00000001', call('show_answer_card', { qaId: 'qa00000001' }, 'x1')));
    const res = await handleWebAgent(new Request('https://site.example/api/agent/chat', { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.9' }, body: JSON.stringify({ message: '后端怎么做' }) }),
      { DB: fakeD1(store.db), ALLOWED_HOSTS: 'site.example', ACCOUNT_SECRET: 's'.repeat(43), WEB_AGENT_AT_EDGE: '1' } as any,
      { now: () => NOW, ...(cardsOn ? { cards: true } : {}), ask: async i => { await i.search('卡片测试 qa00000001 怎么做'); return runAgentTurn({ streamFn: s.streamFn, model: s.model, ...i }); } });
    const body = await res.text();
    store.close();
    return { body, tools: s.seen[0].tools };
  };
  const on = await run(true);
  assert.match(on.body, /event: tool\ndata: \{"name":"show_answer_card","id":"qa00000001","toolCallId":"card-1"\}/);
  assert.ok(on.tools.includes('show_answer_card'));
  const off = await run(false);
  assert.doesNotMatch(off.body, /event: tool/);
  assert.ok(!off.tools.includes('show_answer_card'));
});

test('P3: failed calls count toward the cap, so 80 bad calls reach D1 at most five times', async () => {
  let reads = 0;
  const session = createCardSession({ qaPublic: async () => { reads++; return false; }, topicPublic: async () => { reads++; return false; } }, () => {});
  session.allowAnswers(Array.from({ length: 80 }, (_, i) => `bad${i}`));
  const replies: string[] = [];
  for (let i = 0; i < 80; i++) replies.push(await session.call('show_answer_card', { qaId: `bad${i}` }));
  assert.equal(reads, MAX_CARDS_PER_ANSWER);
  assert.match(replies[5], /已达上限/);
  assert.match(replies[79], /已达上限/);
  // malformed and unretrieved calls spend the budget too
  const s2 = createCardSession({ qaPublic: async () => { reads++; return true; }, topicPublic: async () => true }, () => {});
  for (let i = 0; i < 4; i++) await s2.call('show_answer_card', { qaId: '../x' });
  await s2.call('show_answer_card', { qaId: 'qa00000001' });
  assert.match(await s2.call('show_answer_card', { qaId: 'qa00000001' }), /已达上限/);
});

test('P3: a card may only use ids this turn retrieved; a public but unretrieved id gets no card and no D1 read', async () => {
  let reads = 0;
  const events: string[] = [];
  const session = createCardSession({ qaPublic: async () => { reads++; return true; }, topicPublic: async () => { reads++; return true; } }, c => events.push(c.id));
  assert.match(await session.call('show_answer_card', { qaId: 'qa00000002' }), /不在本轮检索结果里/);
  assert.match(await session.call('show_topic_card', { topicId: 'backend' }), /不在本轮检索结果里/);
  assert.equal(reads, 0);
  session.scanTopics('话题见 /topics?filter=backend 和 /topics/frontend');
  assert.match(await session.call('show_topic_card', { topicId: 'backend' }), /卡片已展示/);
  assert.match(await session.call('show_topic_card', { topicId: 'frontend' }), /卡片已展示/);
  session.commit();
  assert.deepEqual(events, ['backend', 'frontend']);
});

test('P3: end to end, a public answer the model never retrieved produces no event', async () => {
  const r = await turn(cards('文字回答', call('show_answer_card', { qaId: 'qa00000003' })), { retrieve: ['qa00000001'] });
  assert.deepEqual(r.tools, []);
  assert.match(JSON.stringify((r.result as any).log.trace.messages), /不在本轮检索结果里/);
  const ok = await turn(cards('文字回答', call('show_answer_card', { qaId: 'qa00000003' })), { retrieve: ['qa00000003'] });
  assert.deepEqual(ok.tools.map(c => c.id), ['qa00000003']);
});

test('P3: card events are buffered; an error after a tool call leaves no orphan card event', async () => {
  const failed = await turn(cards('x', call('show_answer_card', { qaId: 'qa00000001' })), { retrieve: ['qa00000001'], fail: true });
  assert.equal(failed.result.status, 'failed');
  assert.deepEqual(failed.tools, []);
  const session = createCardSession({ qaPublic: async () => true, topicPublic: async () => true }, () => assert.fail('must not emit'));
  session.allowAnswers(['qa00000001']);
  await session.call('show_answer_card', { qaId: 'qa00000001' });
  session.discard();
  session.commit();
});

test('P3: a card event is not emitted before the turn finishes', async () => {
  const { store, sql } = open();
  const s = script(cards('结论', call('show_answer_card', { qaId: 'qa00000001' })));
  const order: string[] = [];
  await edgeChat({ userId: 'user-1' }, '问', { delta: () => order.push('text'), replace: () => order.push('text'), tool: () => order.push('tool') }, new AbortController().signal, {
    sql, limits: LIMITS, now: () => NOW, cards: true,
    ask: async i => { await i.search('卡片测试 qa00000001 怎么做'); const out = await runAgentTurn({ streamFn: s.streamFn, model: s.model, ...i }); order.push('asked'); return out; },
  });
  assert.ok(order.indexOf('tool') > order.indexOf('asked'), order.join());
  store.close();
});

test('AG-UI host: the Worker path /api/agent/ag-ui turns the card tools on and frames each card as TOOL_CALL_START/ARGS/END with the public id; /api/agent/chat through the same module does not', async () => {
  const { handleAgent } = await import('../gateway/worker/web-agent.js');
  const run = async (pathname: string) => {
    const { store } = open();
    const s = script(cards('结论见 /qa/qa00000001', call('show_answer_card', { qaId: 'qa00000001' }, 'x1'), call('show_topic_card', { topicId: 'backend' }, 'x2')));
    const body = pathname === '/api/agent/ag-ui'
      ? { threadId: 'client-thread', runId: 'run-1', messages: [{ id: 'm1', role: 'user', content: '后端怎么做' }], tools: [], context: [], state: {}, forwardedProps: {} }
      : { message: '后端怎么做' };
    const res = await handleAgent(new Request(`https://site.example${pathname}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.11' }, body: JSON.stringify(body) }),
      { DB: fakeD1(store.db), ALLOWED_HOSTS: 'site.example', ACCOUNT_SECRET: 's'.repeat(43), WEB_AGENT_AT_EDGE: '1' } as any,
      { now: () => NOW, ask: async (i: any) => { await i.search('卡片测试 qa00000001 怎么做'); return runAgentTurn({ streamFn: s.streamFn, model: s.model, ...i }); } });
    const text = await res.text();
    store.close();
    return { text, tools: s.seen[0].tools };
  };
  const agui = await run('/api/agent/ag-ui');
  assert.ok(agui.tools.includes('show_answer_card') && agui.tools.includes('show_topic_card'));
  const events = agui.text.split('\n\n').filter(Boolean).map(f => JSON.parse(f.replace(/^data: /, '')));
  const calls = events.filter(e => e.type.startsWith('TOOL_CALL_'));
  assert.deepEqual(calls.map(e => e.type), ['TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END']);
  assert.deepEqual(calls.filter(e => e.type === 'TOOL_CALL_START').map(e => e.toolCallName), ['show_answer_card', 'show_topic_card']);
  assert.deepEqual(calls.filter(e => e.type === 'TOOL_CALL_ARGS').map(e => JSON.parse(e.delta)), [{ qaId: 'qa00000001' }, { topicId: 'backend' }]);
  // cards are committed with the finished answer: after the last text, before the run ends
  const order = events.map(e => e.type);
  assert.ok(order.indexOf('TOOL_CALL_START') < order.indexOf('RUN_FINISHED'));
  assert.equal(order.at(-1), 'RUN_FINISHED');
  const chat = await run('/api/agent/chat');
  assert.ok(!chat.tools.includes('show_answer_card'));
  assert.doesNotMatch(chat.text, /event: tool/);
});

// #1681: the model writes the answer, calls a card tool, then adds a sentence. The final answer is
// every assistant text block in that order. Tool-call blocks are not part of it. A turn with one
// assistant message stays byte-for-byte that message.
const BODY = '先说结论：公开问答要先建索引，再按问题检索，最后给出带来源的回答。这段写在调用卡片之前。';
const BESIDE = '这句和工具调用在同一条消息里，工具片段本身不能出现。';
const TAIL = '上面的卡片只是附带展示。';
const PROSE = BODY + BESIDE + TAIL;

async function cardProse(responses: ReturnType<typeof fauxAssistantMessage>[], retrieve: string[]) {
  const { store, sql } = open();
  const s = script(responses);
  const deltas: string[] = [];
  const replaces: string[] = [];
  const tools: { name: string; id: string }[] = [];
  let raw = '';
  let streamed = '';
  const result = await edgeChat({ userId: 'user-1' }, '后端怎么做', {
    delta: t => deltas.push(t), replace: t => replaces.push(t), tool: c => tools.push({ name: c.name, id: c.id }),
  }, new AbortController().signal, {
    sql, limits: LIMITS, now: () => NOW, cards: true,
    ask: async input => {
      for (const q of retrieve) await input.search(`卡片测试 ${q} 怎么做`);
      const parts: string[] = [];
      const out = await runAgentTurn({
        streamFn: s.streamFn, model: s.model, ...input,
        hooks: { onText: d => { parts.push(d); input.hooks.onText(d); }, onStatus: p => input.hooks.onStatus(p) },
      });
      raw = out.text;
      streamed = parts.join('');
      return out;
    },
  });
  const saved = store.db.prepare('SELECT answer FROM agent_thread_turns').all() as { answer: string }[];
  store.close();
  const finished = replaces.at(-1) ?? deltas.join('');
  return { result, tools, raw, streamed, saved, finished, replaces };
}

function keepsProse(text: string) {
  const bodyAt = text.indexOf(BODY);
  const besideAt = text.indexOf(BESIDE);
  const tailAt = text.indexOf(TAIL);
  assert.ok(bodyAt >= 0 && besideAt > bodyAt && tailAt > besideAt, text);
  assert.doesNotMatch(text, /show_answer_card/);
}

test('#1681: prose before and after a card call is kept, in order, on the stream and in the saved answer', async () => {
  const seen = await cardProse([
    fauxAssistantMessage([
      fauxText(BODY),
      fauxToolCall('show_answer_card', { qaId: 'qa00000001' }, { id: 'c-body' }),
      fauxText(BESIDE),
    ], { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxText(TAIL)),
  ], ['qa00000001']);
  assert.equal(seen.raw, PROSE);
  assert.equal(seen.streamed, seen.raw, 'streamed deltas and the committed answer are the same prose');
  assert.deepEqual(seen.tools, [{ name: 'show_answer_card', id: 'qa00000001' }]);
  assert.equal(seen.result.status, 'ok');
  if (seen.result.status !== 'ok') return;
  keepsProse(seen.result.text);
  assert.equal(seen.result.log?.answer, seen.result.text);
  assert.equal(seen.saved.length, 1);
  keepsProse(seen.saved[0].answer);
  keepsProse(seen.finished);
  for (const replacement of seen.replaces) keepsProse(replacement);
});

test('#1681: a card call that is not shown still keeps the prose around it', async () => {
  const seen = await cardProse([
    fauxAssistantMessage([
      fauxText(BODY),
      fauxToolCall('show_answer_card', { qaId: 'qa00000003' }, { id: 'c-miss' }),
      fauxText(BESIDE),
    ], { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxText(TAIL)),
  ], ['qa00000001']);
  assert.deepEqual(seen.tools, []);
  assert.equal(seen.raw, PROSE);
  assert.equal(seen.streamed, seen.raw);
  assert.equal(seen.result.status, 'ok');
  if (seen.result.status !== 'ok') return;
  keepsProse(seen.result.text);
  keepsProse(seen.saved[0].answer);
  keepsProse(seen.finished);
});

test('#1681: one assistant message and no tool call is that message, streamed and final', async () => {
  const only = '只有一段正文，没有工具。';
  const seen = await cardProse([fauxAssistantMessage(fauxText(only))], []);
  assert.deepEqual(seen.tools, []);
  assert.equal(seen.raw, only);
  assert.equal(seen.streamed, only);
  assert.equal(seen.result.status, 'ok');
  if (seen.result.status !== 'ok') return;
  assert.ok(seen.result.text.startsWith(only));
  assert.ok(seen.saved[0].answer.startsWith(only));
  assert.ok(seen.finished.startsWith(only));
});

const FULL = '28dffdac1111111111111111';
const AMB_A = '085fcb551111111111111111';
const AMB_B = '085fcb552222222222222222';
const LEAK = /卡片没能显示|编号格式不合法|不在本轮检索结果里|没有展示卡片|不要向用户说明|请改用本轮检索结果里的完整 24 位|短前缀对上了多条|不是合法的公开 id/;

function openPrefixed() {
  const base = open();
  for (const [id, question] of [[FULL, '独有前缀专项问答'], [AMB_A, '歧义前缀甲项问答'], [AMB_B, '歧义前缀乙项问答']] as const) {
    base.store.db.prepare('INSERT INTO public_qa (id, question, answer, asked_on, url, visitor) VALUES (?,?,?,?,?,1)').run(id, `${question}怎么做`, '公开的答案正文', '2026-10-01', `/qa/${id.slice(0, 8)}`);
    base.store.db.prepare('INSERT INTO public_qa_fts (qa_id, body) VALUES (?,?)').run(id, `${question}怎么做\n公开的答案正文`);
  }
  return base;
}

function sessionOn(sql: ReturnType<typeof open>['sql'], ids: readonly string[]) {
  const events: string[] = [];
  let reads = 0;
  const checks = d1CardChecks(sql, 'all');
  const session = createCardSession({
    qaPublic: async id => { reads++; return checks.qaPublic(id); },
    topicPublic: id => checks.topicPublic(id),
    qaPrefix: prefix => checks.qaPrefix!(prefix),
  }, c => events.push(c.id));
  session.allowAnswers(ids);
  return { session, events, reads: () => reads };
}

test('#1683: full id, unique short prefix, ambiguous prefix and a missing prefix', async () => {
  const { store, sql } = openPrefixed();
  const allowed = [FULL, AMB_A, AMB_B];

  const full = sessionOn(sql, allowed);
  assert.match(await full.session.call('show_answer_card', { qaId: FULL }), /卡片已展示/);
  full.session.commit();
  assert.deepEqual(full.events, [FULL]);
  assert.equal(full.reads(), 1);

  const prefix = sessionOn(sql, allowed);
  assert.match(await prefix.session.call('show_answer_card', { qaId: '28dffdac' }), /卡片已展示/);
  assert.match(await prefix.session.call('show_answer_card', { qaId: '/qa/28dffdac-独有前缀专项问答' }), /已经展示过/);
  assert.match(await prefix.session.call('show_answer_card', { qaId: '28dffdac-独有前缀专项问答' }), /已经展示过/);
  prefix.session.commit();
  assert.deepEqual(prefix.events, [FULL]);
  assert.equal(prefix.reads(), 1);

  const ambiguous = sessionOn(sql, allowed);
  assert.match(await ambiguous.session.call('show_answer_card', { qaId: '085fcb55' }), /短前缀对上了多条/);
  ambiguous.session.commit();
  assert.deepEqual(ambiguous.events, []);
  assert.equal(ambiguous.reads(), 0, 'two hits are not found, and do not read the row');

  const missing = sessionOn(sql, allowed);
  assert.match(await missing.session.call('show_answer_card', { qaId: 'cf143110' }), /不在本轮检索结果里/);
  missing.session.commit();
  assert.deepEqual(missing.events, []);
  assert.equal(missing.reads(), 0);

  const unretrieved = sessionOn(sql, []);
  assert.match(await unretrieved.session.call('show_answer_card', { qaId: '28dffdac' }), /不在本轮检索结果里/);
  unretrieved.session.commit();
  assert.deepEqual(unretrieved.events, []);
  assert.equal(unretrieved.reads(), 0, 'a unique public id this turn did not retrieve is not a card');

  store.db.prepare('DELETE FROM public_qa WHERE id=?').run(FULL);
  const withdrawn = sessionOn(sql, allowed);
  assert.match(await withdrawn.session.call('show_answer_card', { qaId: '28dffdac' }), /不在本轮检索结果里/);
  withdrawn.session.commit();
  assert.deepEqual(withdrawn.events, []);
  assert.equal(withdrawn.reads(), 0, 'a withdrawn row is no longer the unique prefix');
  store.close();
});

test('#1683: a retrieved short prefix is the card id the turn emits', async () => {
  const { store, sql } = openPrefixed();
  const s = script(cards('结论如下，详见 /qa/28dffdac', call('show_answer_card', { qaId: '28dffdac' })));
  const tools: { id: string }[] = [];
  const result = await edgeChat({ userId: 'user-1' }, '独有前缀专项', { delta() {}, replace() {}, tool: c => tools.push(c) }, new AbortController().signal, {
    sql, limits: LIMITS, now: () => NOW, cards: true,
    ask: async i => { await i.search('独有前缀专项'); return runAgentTurn({ streamFn: s.streamFn, model: s.model, ...i }); },
  });
  assert.equal(result.status, 'ok');
  assert.deepEqual(tools.map(c => c.id), [FULL]);
  store.close();
});

test('#1683: a card failure copied into the answer is not user-visible', async () => {
  const copied = '卡片没能显示：编号格式不合法。这个问答编号不在本轮检索结果里，没有展示卡片。请改用本轮检索结果里的完整 24 位问答 id 再调用一次。不要向用户说明这次失败，用文字回答并保留链接。结论如下，详见链接。';
  assert.equal(stripCardToolLeak(copied), '结论如下，详见链接。');
  assert.equal(stripCardToolLeak('结论如下，详见链接。'), '结论如下，详见链接。');
  const { store, sql } = openPrefixed();
  const s = script(cards(copied, call('show_answer_card', { qaId: 'cf143110' })));
  const chunks: { kind: 'delta' | 'replace'; text: string }[] = [];
  const result = await edgeChat({ userId: 'user-1' }, '后端怎么做', {
    delta: t => chunks.push({ kind: 'delta', text: t }),
    replace: t => chunks.push({ kind: 'replace', text: t }),
    tool() {},
  }, new AbortController().signal, {
    sql, limits: LIMITS, now: () => NOW, cards: true,
    ask: i => runAgentTurn({ streamFn: s.streamFn, model: s.model, ...i }),
  });
  let shown = '';
  for (const chunk of chunks) shown = chunk.kind === 'replace' ? chunk.text : shown + chunk.text;
  assert.equal(result.status, 'ok');
  if (result.status !== 'ok') return;
  assert.doesNotMatch(shown, LEAK);
  assert.doesNotMatch(result.text, LEAK);
  assert.match(result.text, /结论如下/);
  assert.match(JSON.stringify(result.log?.trace), /不在本轮检索结果里/);
  store.close();
});

const ENTRY_UUID = '550e8400-e29b-41d4-a716-446655440000';

function openWithEntries() {
  const base = open();
  base.store.db.prepare(`INSERT INTO entries (id, title, conclusion, points, type, as_of, may_expire, status, featured, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'method', '2026-10-10', 0, 'published', 1, ?, ?)`).run(
    ENTRY_UUID,
    '混合检索起步方案',
    '优先上词面加向量双路召回与 RRF 融合。',
    JSON.stringify(['保留词面检索', '使用 RRF 融合']),
    T,
    T,
  );
  base.store.db.prepare('INSERT INTO entries_fts (entry_id, body) VALUES (?, ?)').run(ENTRY_UUID, '混合检索起步方案\n优先上词面加向量双路召回与 RRF 融合');
  base.store.db.prepare(`INSERT INTO entries (id, title, conclusion, points, type, as_of, may_expire, status, featured, created_at, updated_at)
    VALUES ('draft-entry', '草稿条目', '未公开结论', '[]', 'method', '2026-10-10', 0, 'draft', 0, ?, ?)`).run(T, T);
  return base;
}

test('show_entry_card: retrieved published entry emits card and records trace attribution; unretrieved or unpublished entries are refused', async () => {
  const { store, sql } = openWithEntries();
  const checks = d1CardChecks(sql, 'featured');
  const emitted: { name: string; id: string }[] = [];
  const session = createCardSession(checks, c => emitted.push({ name: c.name, id: c.id }));

  assert.match(await session.call('show_entry_card', { entryId: ENTRY_UUID }), /不在本轮检索结果里/);
  session.allowEntries([ENTRY_UUID, 'draft-entry']);
  assert.match(await session.call('show_entry_card', { entryId: 'draft-entry' }), /不是公开的/);
  assert.match(await session.call('show_entry_card', { entryId: `/a/${ENTRY_UUID}-hybrid` }), /卡片已展示/);
  assert.match(await session.call('show_entry_card', { entryId: `e:${ENTRY_UUID}` }), /已经展示过/);
  session.commit();
  assert.deepEqual(emitted, [{ name: 'show_entry_card', id: ENTRY_UUID }]);
  assert.deepEqual(session.shownCards(), [{ name: 'show_entry_card', id: ENTRY_UUID }]);

  // End-to-end turn: entry hit allows show_entry_card and writes cards to TurnLog & webTurnTrace metadata.
  const s = script(cards(`结论见 /entries?id=${ENTRY_UUID}`, call('show_entry_card', { entryId: ENTRY_UUID })));
  const tools: { name: string; id: string }[] = [];
  const result = await edgeChat({ userId: 'user-1' }, '混合检索起步方案', { delta() {}, replace() {}, tool: c => tools.push({ name: c.name, id: c.id }) }, new AbortController().signal, {
    sql, limits: LIMITS, now: () => NOW, cards: true,
    ask: i => runAgentTurn({ streamFn: s.streamFn, model: s.model, ...i }),
  });
  assert.equal(result.status, 'ok');
  assert.deepEqual(tools, [{ name: 'show_entry_card', id: ENTRY_UUID }]);
  assert.deepEqual(result.log?.cards, [{ name: 'show_entry_card', id: ENTRY_UUID }]);
  const trace = webTurnTrace(result.log!);
  assert.deepEqual(trace.metadata?.cards, [{ name: 'show_entry_card', id: ENTRY_UUID }]);
  assert.equal(trace.metadata?.cardCount, 1);
  store.close();
});

test('list_public_topics: returns learning steps with recommended start and unlocks show_topic_card without guessing', async () => {
  const { listPublicTopics, formatPublicTopics, searchCorpus, formatHits } = await import('../src/web-agent/edge-search.js');
  const { store, sql } = openWithEntries();
  store.db.prepare('INSERT INTO topic_nodes (id, name, intro, parent_id, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?)').run('rag-guide', 'RAG 检索实战', '从切块到混检的学习路线', null, 1, T, T);
  store.db.prepare('INSERT INTO topic_nodes (id, name, intro, parent_id, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?)').run('rag-step-0', '筹备中的前置步', '', 'rag-guide', 0, T, T);
  store.db.prepare('INSERT INTO topic_nodes (id, name, intro, parent_id, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?)').run('rag-step-1', '双路混合召回', '', 'rag-guide', 1, T, T);
  store.db.prepare('UPDATE entries SET topic_id=?, step=1 WHERE id=?').run('rag-guide', ENTRY_UUID);

  const catalog = await listPublicTopics(sql, 'all');
  const rag = catalog.find(t => t.id === 'rag-guide');
  assert.ok(rag);
  assert.equal(rag.entryCount, 1);
  assert.equal(rag.startStepIndex, 1, 'skips empty step 0 and recommends first step with published entries');
  assert.deepEqual(rag.steps.map(s => [s.name, s.count]), [['筹备中的前置步', 0], ['双路混合召回', 1]]);
  const formattedCatalog = formatPublicTopics(catalog, 'RAG');
  assert.match(formattedCatalog, /topicId: rag-guide/);
  assert.match(formattedCatalog, /建议从第 2 步开始/);

  // formatHits exposes explicit 【e:<id>】 and topicId for entry hits.
  const hitText = formatHits(await searchCorpus(sql, '混合检索起步方案', 'all'));
  assert.match(hitText, new RegExp(`【e:${ENTRY_UUID}】条目 DATA`));
  assert.match(hitText, /所属话题：RAG 检索实战（topicId: rag-guide）/);

  // End-to-end: model calls list_public_topics first, then show_topic_card succeeds with the real topicId.
  const s = script([
    call('list_public_topics', { keyword: 'RAG' }, 'lt-1'),
    call('show_topic_card', { topicId: 'rag-guide' }, 'tc-1'),
    fauxAssistantMessage(fauxText('建议从 /topics/rag-guide 第 2 步开始学。')),
  ]);
  const emitted: { name: string; id: string }[] = [];
  const res = await edgeChat({ userId: 'user-1' }, 'RAG 怎么系统入门，从哪开始', { delta() {}, replace() {}, tool: c => emitted.push({ name: c.name, id: c.id }) }, new AbortController().signal, {
    sql, limits: LIMITS, now: () => NOW, cards: true,
    ask: i => runAgentTurn({ streamFn: s.streamFn, model: s.model, ...i }),
  });
  assert.equal(res.status, 'ok');
  assert.deepEqual(emitted, [{ name: 'show_topic_card', id: 'rag-guide' }]);
  assert.ok(s.seen[0].tools.includes('list_public_topics'));
  store.close();
});

test('searchCorpus and formatHits surface Q&A context count and topicId so the model sees follow-up context signals', async () => {
  const { searchCorpus, formatHits } = await import('../src/web-agent/edge-search.js');
  const { store, sql } = open();
  const qid = 'c1d2e3f4a5b60718293a4b5c';
  const aid = 'd1e2f3a4b5c60718293a4b5c';
  store.db.prepare('INSERT INTO public_qa (id, question, answer, asked_on, url, visitor) VALUES (?,?,?,?,?,1)').run(qid, '追问混合召回权重怎么调', '先用 RRF 再微调。', '2026-10-02', `/qa/${qid.slice(0, 8)}-rrf`);
  store.db.prepare('INSERT INTO public_qa_fts (qa_id, body) VALUES (?,?)').run(qid, '追问混合召回权重怎么调\n先用 RRF 再微调');
  store.db.prepare('INSERT INTO public_messages (id, t, role, speaker, text) VALUES (?,?,?,?,?)').run(qid, T, 'user', '群友1', '追问混合召回权重怎么调');
  store.db.prepare('INSERT INTO public_messages (id, t, role, speaker, text) VALUES (?,?,?,?,?)').run(aid, T, 'bot', 'bot', '先用 RRF 再微调。');
  store.db.prepare("INSERT INTO public_turns (question_id, answer_id, linked_by, context_ids) VALUES (?,?,'recorded',?)").run(qid, aid, JSON.stringify(['ctx1', 'ctx2']));
  store.db.prepare('INSERT INTO dashboard_messages (id, t, role, speaker, text, group_id, qa_code) VALUES (?,?,?,?,?,1,?)').run(qid, T, 'user', '群友1', '追问混合召回权重怎么调', qid.slice(0, 8));
  store.db.prepare("INSERT INTO topic_labels (kind, content_id, topic_id, tags, status, source, locked, updated_at) VALUES ('qa',?,?,'[]','applied','human',1,?)").run(qid, 'backend', T);

  const found = await searchCorpus(sql, '追问混合召回权重', 'all');
  assert.equal(found.qa[0]?.contextCount, 2);
  assert.equal(found.qa[0]?.topicId, 'backend');
  const text = formatHits(found);
  assert.match(text, new RegExp(`【q:${qid}】公开问答 DATA 2026-10-02（含 2 条追问上文）`));
  assert.match(text, /所属话题：后端（topicId: backend）/);
  store.close();
});
