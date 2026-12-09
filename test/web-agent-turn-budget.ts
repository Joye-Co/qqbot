import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { TOOL_LIMIT_RESULT, WEB_ANSWER_BUDGET_TOKENS, WEB_TOOL_CALL_LIMIT, budgetNote, toolGate, wantsBrief, wantsDetail } from '../src/web-agent/turn-budget.js';
import { runAgentTurn } from '../src/web-agent/edge-ask.js';

// #1332: the per-turn answer-length note and tool-call cap, offline.

test('a plain question gets the short-answer note; asking for detail, a repo link or a pasted resume gets the expand note', () => {
  const short = budgetNote('Redis 和 Memcached 有什么区别');
  assert.match(short, new RegExp(`${WEB_ANSWER_BUDGET_TOKENS} token`));
  assert.match(short, /先给结论/);
  for (const q of ['详细讲讲 Redis 持久化', '请展开说说', '能不能具体说一点', 'explain in detail', '帮我看看 https://github.com/someone/project 这个项目']) {
    assert.equal(wantsDetail(q), true, q);
    assert.doesNotMatch(budgetNote(q), /先给结论/);
  }
  assert.equal(wantsDetail('我的简历怎么改'), false, 'a short resume question alone is not enough');
  assert.equal(wantsDetail(`我的简历如下：${'负责后端服务开发。'.repeat(20)}怎么改`), true);
  assert.equal(wantsDetail('什么是缓存？'), false);
});

test('toolGate runs calls up to the cap, then refuses without running them', async () => {
  const gate = toolGate();
  let ran = 0;
  const tool = gate.wrap({ name: 't', async execute(_id: string, p: { n: number }) { ran++; return { content: [{ type: 'text', text: `r${p.n}` }], details: {} }; } });
  const out: string[] = [];
  for (let n = 1; n <= WEB_TOOL_CALL_LIMIT + 2; n++) out.push((await tool.execute(`c${n}`, { n })).content[0].text);
  assert.equal(ran, WEB_TOOL_CALL_LIMIT);
  assert.deepEqual(out.slice(0, WEB_TOOL_CALL_LIMIT), ['r1', 'r2', 'r3', 'r4']);
  assert.deepEqual(out.slice(WEB_TOOL_CALL_LIMIT), [TOOL_LIMIT_RESULT, TOOL_LIMIT_RESULT]);
  assert.match(TOOL_LIMIT_RESULT, /已经查到的资料/);
  assert.doesNotMatch(TOOL_LIMIT_RESULT, /继续查/, '#1477: the refusal must not contain the 继续查 phrase');
  assert.match(TOOL_LIMIT_RESULT, /不要让用户回复/);
  assert.equal(gate.used, WEB_TOOL_CALL_LIMIT);
  assert.equal(gate.refused, 2);
  // take() is the same counter for brain.ts.
  const other = toolGate(2);
  assert.deepEqual([other.take(), other.take(), other.take()], [true, true, false]);
});

test('runAgentTurn: after the cap the model gets the refusal, answers from what it has, and the cap is shared across tools', async () => {
  const faux = createFauxCore({ models: [{ id: 'scripted' }] });
  const calls = Array.from({ length: WEB_TOOL_CALL_LIMIT + 2 }, (_, i) => i);
  faux.setResponses([
    ...calls.map(i => fauxAssistantMessage(fauxToolCall(i % 2 ? 'recent_public_qa' : 'public_knowledge_search', i % 2 ? { days: 3 } : { query: `词${i}` }), { stopReason: 'toolUse' })),
    () => fauxAssistantMessage(fauxText('先按现有资料回答：结论如下。还可以继续查。')),
  ]);
  const searched: string[] = []; let recents = 0;
  const result = await runAgentTurn({
    streamFn: faux.streamSimple, model: faux.getModel() as any, question: '问点什么', context: '', signal: new AbortController().signal,
    search: async q => { searched.push(q); return `命中${q}`; },
    recent: async () => { recents++; return '最近问答'; },
    hooks: { onText() {}, onStatus() {} },
  });
  assert.equal(searched.length + recents, WEB_TOOL_CALL_LIMIT, 'only four lookups ran');
  assert.match(result.text, /先按现有资料回答/);
  const results = (result.trace!.messages as { role: string; content: { text: string }[] }[]).filter(m => m.role === 'toolResult').map(m => m.content[0].text);
  assert.equal(results.length, WEB_TOOL_CALL_LIMIT + 2);
  assert.deepEqual(results.slice(WEB_TOOL_CALL_LIMIT), [TOOL_LIMIT_RESULT, TOOL_LIMIT_RESULT]);
});

test('runAgentTurn: a turn under the cap is untouched', async () => {
  const faux = createFauxCore({ models: [{ id: 'scripted' }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('public_knowledge_search', { query: '缓存' }), { stopReason: 'toolUse' }),
    () => fauxAssistantMessage(fauxText('答案')),
  ]);
  const result = await runAgentTurn({ streamFn: faux.streamSimple, model: faux.getModel() as any, question: 'q', context: '', signal: new AbortController().signal, search: async () => '命中', hooks: { onText() {}, onStatus() {} } });
  assert.equal(result.text, '答案');
  assert.doesNotMatch(JSON.stringify(result.trace!.messages), /已达上限/);
});

// #1436 (1): 完整 alone no longer means "expand"; only an explicit ask does.
test('wantsDetail: 「完整」 only expands when it asks for a full telling', () => {
  for (const q of ['这个完整吗', '这份资料完整不完整', '完整的流程是什么样的吗', '内容是否完整']) assert.equal(wantsDetail(q), false, q);
  for (const q of ['完整讲一下', '请完整地说说', '帮我完整写出来', '完整给一份清单', '要完整版', '做一个完整分析', '完整回答一下']) assert.equal(wantsDetail(q), true, q);
});

// #1436 (3): "具体怎么做" / "具体步骤" expand; ordinary how-to questions stay short.
test('wantsDetail: 具体怎么做 and 具体步骤 expand, 怎么学 agent / 简历怎么写 stay short', () => {
  for (const q of ['具体怎么做', '具体步骤是什么', '具体做法有哪些', '部署具体怎么操作', '具体讲讲', '具体点']) assert.equal(wantsDetail(q), true, q);
  for (const q of ['怎么学 agent', '我的简历怎么写', '简历怎么改', 'Redis 怎么做缓存', '怎么做才好', '步骤有几步', '这个具体吗']) assert.equal(wantsDetail(q), false, q);
  assert.match(budgetNote('具体步骤是什么'), /需要展开/);
  assert.match(budgetNote('怎么学 agent'), /先给结论/);
});

// #1436 (2): one counter per user turn on both paths, so a fallback-model retry cannot reset it.
test('a fallback retry shares one tool counter: Worker path (runAgentTurn) and origin path (toolBudget.take) count the same', async () => {
  const lookups = async (gate: ReturnType<typeof toolGate>, n: number) => {
    const faux = createFauxCore({ models: [{ id: 'scripted' }] });
    faux.setResponses([
      ...Array.from({ length: n }, (_, i) => fauxAssistantMessage(fauxToolCall('public_knowledge_search', { query: `词${i}` }), { stopReason: 'toolUse' })),
      () => fauxAssistantMessage(fauxText('答')),
    ]);
    let ran = 0;
    await runAgentTurn({ streamFn: faux.streamSimple, model: faux.getModel() as any, question: 'q', context: '', signal: new AbortController().signal, search: async () => { ran++; return '命中'; }, hooks: { onText() {}, onStatus() {} }, toolBudget: gate });
    return ran;
  };
  // Worker path: primary attempt uses 3 calls, the retry on the backup model tries 3 more.
  const workerGate = toolGate();
  const ranWorker = (await lookups(workerGate, 3)) + (await lookups(workerGate, 3));
  // Origin path: brain.ts calls take() per tool call, across attempts.
  const originGate = toolGate();
  let ranOrigin = 0;
  for (let attempt = 0; attempt < 2; attempt++) for (let i = 0; i < 3; i++) if (originGate.take()) ranOrigin++;
  assert.equal(ranWorker, WEB_TOOL_CALL_LIMIT);
  assert.equal(ranOrigin, WEB_TOOL_CALL_LIMIT);
  assert.deepEqual([workerGate.used, workerGate.refused], [originGate.used, originGate.refused]);
});

// #1450: a narrowing word in front of the detail word means short; the gaps in the ask list are filled.
test('wantsDetail: negated or narrowed asks stay short, original expand asks stay long', () => {
  for (const q of ['不用太详细', '简单说，别展开', '别展开', '不要太详细', '无需展开', '简短一点，不必详细', '精简回答，不要展开', '简单说说，不用完整', '别太具体']) assert.equal(wantsDetail(q), false, q);
  assert.match(budgetNote('不用太详细'), /先给结论/);
  for (const q of ['完整讲一下', '完整版', '详细讲讲', '不要太简单，详细讲讲', '别太短，展开说说']) assert.equal(wantsDetail(q), true, q);
  assert.equal(wantsDetail('别展开 https://github.com/someone/project'), true, 'a repo link still earns the long form');
});

test('wantsDetail: 完整地介绍 / 具体的步骤 / 具体咋做 expand; look-alike questions stay short', () => {
  for (const q of ['完整地介绍一下', '请完整介绍这个项目', '给我具体的步骤', '具体的步骤是什么', '具体咋做', '具体些', '具体的做法是什么']) assert.equal(wantsDetail(q), true, q);
  for (const q of ['这个完整吗', '内容是否完整', '完整性怎么样', '怎么学 agent', '我的简历怎么写', 'step by step 怎么做', '这个具体吗']) assert.equal(wantsDetail(q), false, q);
  // Known trade-off kept: factual 「具体怎么…」 questions still expand.
  for (const q of ['具体怎么收费', '具体怎么回事']) assert.equal(wantsDetail(q), true, q);
});

// #36: explicit brief / one-sentence asks must not receive the "3～5 点" bullet instruction.
test('#36 budgetNote gives a concise note for explicit brief asks without overriding expand or default cases', () => {
  for (const q of [
    '这篇讲的是什么？一句话概括',
    '你好，请用一句话介绍你自己',
    '只要结论，别展开',
    '简短回答，不要展开',
    '简短回答，不超过两句话',
    '不用太详细，简短概括一下这篇文章的重点',
    '长话短说，讲讲 MCP',
    'TL;DR what is Agent Harness',
    '简洁总结一下核心差异',
    '请给出极简版回答',
    '不要急着下结论，简短说说双方观点',
    '不需要写结论，一句话总结核心观点',
    'briefly explain MCP',
    'I have no idea what MCP is, briefly explain it',
    "I don't get it explain briefly",
  ]) {
    assert.equal(wantsBrief(q), true, q);
    const note = budgetNote(q);
    assert.doesNotMatch(note, /3～5 点/, `${q} => ${note}`);
    assert.doesNotMatch(note, /需要展开/, `${q} => ${note}`);
    assert.match(note, /简短|一两句/, `${q} => ${note}`);
  }
  for (const q of ['不要太简单，详细讲讲 Agent Harness', '别太短，展开说说', '详细展开讲一下 MCP 协议', '帮我看下 https://github.com/example-org/example-agent']) {
    assert.equal(wantsBrief(q), false, q);
    assert.match(budgetNote(q), /需要展开/, q);
  }
  // DETAIL_DENY (#1450) only cancels expansion back to the default 3～5 点 tier; casual openers, code adjectives, and BRIEF_DENY also stay default.
  for (const q of [
    '不用太详细',
    '不用太详细，给我 3 点建议',
    '代码里别写完整路径，帮我改脚本',
    '不要太详细，但也不用一句话概括',
    '不用一句话概括',
    '别只给结论，帮我分析下原因',
    '不要直接给结论，先讲推导过程',
    '别上来直接给结论，先分析条件',
    '不用两三句话带过，讲清楚机制',
    '不用言简意赅，把背景讲清楚',
    '不要极简回答，讲讲权衡',
    'Do not keep it brief, walk me through the tradeoffs',
    "Don't give me a short answer, explain how the scheduler works",
    "Don't summarize this briefly, cover the failure modes",
    "Don't explain it in one sentence, walk through the lifecycle",
    'No one-sentence answer please, explain the architecture',
    'No TL;DR, explain the full picture',
    '极简版 Linux 发行版有哪些推荐？',
    '如何做一个极简版的 Redis？',
    '给我一个极简版 Dockerfile',
    'MCP 和 Function Calling 有什么区别',
    '怎么简单实现一个 HTTP 服务器',
    '这个概念简单吗',
    '不要太简短，讲讲原理',
    '如何写出简洁可维护的 TypeScript 架构？',
    '接口怎么设计才简洁又好扩展？',
    '帮我把这套配置精简一下，顺便分析哪里冗余',
    '这个协议的简短历史背景是什么，为什么后来演进成这样？',
    '能简单讲讲 Transformer 注意力机制吗？',
    '简单介绍一下微服务的服务发现',
    '论文里有一句话我没看懂：「Attention is all you need」，帮我分析背后的推导',
    'The paper briefly mentions LoRA rank; how does initialization interact with it?',
  ]) {
    assert.equal(wantsBrief(q), false, q);
    assert.match(budgetNote(q), /3～5 点/, q);
  }
});
