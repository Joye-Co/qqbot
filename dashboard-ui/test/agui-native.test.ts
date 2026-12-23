/** The native AG-UI state machine: the reducer is a pure fold of the event log, and the transport turns a stream into the
 * conversation's outcome (answer, refusal, stop) whichever endpoint answered. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { aguiFrames, type AguiEvent } from '../src/public/agui/events.ts'
import { initialRun, MAX_TOOLS, reduceAguiEvent, runPhase, thinkingSeconds, type RunState } from '../src/public/agui/reducer.ts'
import { AGENT_AGUI_PATH, AGENT_RUN_PATH, resetEndpointProbe, runAgent, runInput } from '../src/public/agui/transport.ts'
import { QUOTA_NOTICE } from '../src/public/agent.ts'

const fold = (events: AguiEvent[], start: RunState = initialRun()) => events.reduce((s, ev, i) => reduceAguiEvent(s, ev, 1000 * (i + 1)), start)
const QA = 'a1b2c3d4e5f60718293a4b5c'

const cases: { name: string; events: AguiEvent[]; check: (s: RunState) => void }[] = [
  { name: 'text deltas append; a snapshot replaces', events: [{ type: 'RUN_STARTED', runId: 'r' }, { type: 'TEXT_MESSAGE_START', messageId: 'm' }, { type: 'TEXT_MESSAGE_CONTENT', delta: '你' }, { type: 'TEXT_MESSAGE_CONTENT', delta: '好' }, { type: 'MESSAGES_SNAPSHOT', messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: '重写' }] }],
    check: s => { assert.equal(s.text, '重写'); assert.equal(s.status, 'running'); assert.equal(s.messageId, 'm') } },
  { name: 'thinking streams, then closes when the answer starts, with its duration', events: [{ type: 'THINKING_START' }, { type: 'THINKING_TEXT_MESSAGE_CONTENT', delta: '想' }, { type: 'THINKING_TEXT_MESSAGE_CONTENT', delta: '一下' }, { type: 'TEXT_MESSAGE_CONTENT', delta: '答' }],
    check: s => { assert.equal(s.thinking.text, '想一下'); assert.equal(s.thinking.active, false); assert.equal(thinkingSeconds(s.thinking), 3) } },
  { name: 'a tool runs until its result; the result can be an error', events: [{ type: 'TOOL_CALL_START', toolCallId: 't1', toolCallName: 'search_knowledge' }, { type: 'TOOL_CALL_ARGS', toolCallId: 't1', delta: '{"q":' }, { type: 'TOOL_CALL_ARGS', toolCallId: 't1', delta: '"x"}' }, { type: 'TOOL_CALL_END', toolCallId: 't1' }],
    check: s => { assert.equal(s.tools[0].args, '{"q":"x"}'); assert.equal(s.tools[0].status, 'running'); assert.equal(runPhase(s), 'search') } },
  { name: 'TOOL_CALL_RESULT settles the step', events: [{ type: 'TOOL_CALL_START', toolCallId: 't1', toolCallName: 'web_search' }, { type: 'TOOL_CALL_END', toolCallId: 't1' }, { type: 'TOOL_CALL_RESULT', toolCallId: 't1', content: '{"hits":3}' }, { type: 'TOOL_CALL_START', toolCallId: 't2', toolCallName: 'fetch_url' }, { type: 'TOOL_CALL_RESULT', toolCallId: 't2', content: 'x', isError: true }],
    check: s => { assert.deepEqual(s.tools.map(t => t.status), ['done', 'error']); assert.equal(s.tools[0].result, '{"hits":3}'); assert.equal(runPhase(s), 'thinking') } },
  { name: 'a card tool call becomes its card once its arguments are complete; a repeat is one card', events: [
    { type: 'TOOL_CALL_START', toolCallId: 'c0', toolCallName: 'show_entry_card' }, { type: 'TOOL_CALL_ARGS', toolCallId: 'c0', delta: JSON.stringify({ entryId: 'ent-1' }) }, { type: 'TOOL_CALL_END', toolCallId: 'c0' },
    { type: 'TOOL_CALL_START', toolCallId: 'c1', toolCallName: 'show_answer_card' }, { type: 'TOOL_CALL_ARGS', toolCallId: 'c1', delta: JSON.stringify({ qaId: QA }) }, { type: 'TOOL_CALL_END', toolCallId: 'c1' },
    { type: 'TOOL_CALL_START', toolCallId: 'c2', toolCallName: 'show_answer_card' }, { type: 'TOOL_CALL_ARGS', toolCallId: 'c2', delta: JSON.stringify({ qaId: QA }) }, { type: 'TOOL_CALL_END', toolCallId: 'c2' }],
    check: s => { assert.deepEqual(s.activities.map(a => [a.kind, a.content]), [['entry_card', { entryId: 'ent-1' }], ['answer_card', { qaId: QA }]]); assert.ok(s.tools.every(t => t.status === 'done')) } },
  { name: 'a card call with arguments that are not a public id draws nothing', events: [{ type: 'TOOL_CALL_START', toolCallId: 'c1', toolCallName: 'show_topic_card' }, { type: 'TOOL_CALL_ARGS', toolCallId: 'c1', delta: '{"topicId":"../admin"}' }, { type: 'TOOL_CALL_END', toolCallId: 'c1' }],
    check: s => assert.equal(s.activities.length, 0) },
  { name: 'ACTIVITY_SNAPSHOT upserts by id and keeps older versions; unknown kinds are dropped', events: [
    { type: 'ACTIVITY_SNAPSHOT', messageId: 'v', activityType: 'interactive_view', content: { html: '<p>1</p>' } },
    { type: 'ACTIVITY_SNAPSHOT', messageId: 'v', activityType: 'interactive_view', content: { html: '<p>2</p>' }, replace: true },
    { type: 'ACTIVITY_SNAPSHOT', messageId: 'x', activityType: 'script_tag', content: { html: '' } }],
    check: s => { assert.equal(s.activities.length, 1); assert.deepEqual(s.activities[0].content, { html: '<p>2</p>' }); assert.deepEqual(s.activities[0].versions, [{ html: '<p>1</p>' }]) } },
  { name: 'STATE_SNAPSHOT and RUN_FINISHED keep the result; running tools settle', events: [{ type: 'TOOL_CALL_START', toolCallId: 't', toolCallName: 'x' }, { type: 'STATE_SNAPSHOT', snapshot: { remaining: 3 } }, { type: 'RUN_FINISHED', result: { turnId: 'u' } }],
    check: s => { assert.equal(s.status, 'finished'); assert.deepEqual(s.state, { remaining: 3 }); assert.deepEqual(s.result, { turnId: 'u' }); assert.equal(s.tools[0].status, 'done') } },
  { name: 'after RUN_ERROR nothing changes the run', events: [{ type: 'TEXT_MESSAGE_CONTENT', delta: 'a' }, { type: 'RUN_ERROR', code: 'timeout', message: 'm' }, { type: 'TEXT_MESSAGE_CONTENT', delta: 'b' }, { type: 'RUN_FINISHED' }],
    check: s => { assert.equal(s.status, 'error'); assert.equal(s.text, 'a'); assert.deepEqual(s.error, { code: 'timeout', message: 'm' }) } },
  { name: 'steps open and close by name', events: [{ type: 'STEP_STARTED', stepName: 'search' }, { type: 'STEP_FINISHED', stepName: 'other' }],
    check: s => { assert.equal(s.step, 'search'); assert.equal(runPhase(s), 'search') } },
]
for (const c of cases) test(`reduceAguiEvent: ${c.name}`, () => c.check(fold(c.events)))

test('reduceAguiEvent: malformed or unknown frames return the same state object', () => {
  const s = initialRun()
  for (const ev of [{ type: 'NOPE' }, { type: 'TEXT_MESSAGE_CONTENT', delta: 3 }, { type: 'TOOL_CALL_ARGS', toolCallId: 'none', delta: 'x' }, { type: 'ACTIVITY_SNAPSHOT', messageId: 'a', activityType: 'mcp_app', content: 'html' }, { type: 'STATE_SNAPSHOT', snapshot: [] }] as AguiEvent[]) assert.equal(reduceAguiEvent(s, ev), s, ev.type)
  const many = fold(Array.from({ length: MAX_TOOLS + 5 }, (_, i) => ({ type: 'TOOL_CALL_START', toolCallId: `t${i}`, toolCallName: 'x' })))
  assert.equal(many.tools.length, MAX_TOOLS)
})

test('aguiFrames: split chunks, CRLF, comments and bad JSON', () => {
  const read = aguiFrames()
  assert.deepEqual(read('data: {"type":"RUN_STA'), [])
  assert.deepEqual(read('RTED"}\r\n\r\n: keepalive\n\ndata: not json\n\ndata: [1]\n\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":"x"}\n\n'), [{ type: 'RUN_STARTED' }, { type: 'TEXT_MESSAGE_CONTENT', delta: 'x' }])
})

const sse = (events: AguiEvent[]) => new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
const signal = () => new AbortController().signal

test('runInput is a RunAgentInput carrying the chat thread, page, sources and turn id', () => {
  const input = runInput('问题', { threadId: 't1', context: { kind: 'entry', id: 'e1', title: '标题' }, sources: [{ kind: 'qa', id: 'q' }], turnId: 'u1' }, 'run', 'msg')
  assert.deepEqual(input, { threadId: 't1', runId: 'run', state: { jiajiaThreadId: 't1' }, messages: [{ id: 'msg', role: 'user', content: '问题' }], tools: [], context: [], forwardedProps: { context: { kind: 'entry', id: 'e1' }, sources: [{ kind: 'qa', id: 'q' }], turnId: 'u1' } })
})

test('runAgent: a finished run is the answer, with thread, turn, quota and its parts', async () => {
  resetEndpointProbe()
  const seen: string[] = []
  const out = await runAgent('q', {}, signal(), (run, phase) => seen.push(`${run.text}|${phase}`), {
    fetchImpl: async () => sse([{ type: 'RUN_STARTED' }, { type: 'TOOL_CALL_START', toolCallId: 't', toolCallName: 'search_knowledge' }, { type: 'TEXT_MESSAGE_CONTENT', delta: '答' }, { type: 'RUN_FINISHED', result: { jiajiaThreadId: 'th', turnId: 'tu', remaining: 4, retrieved: 2 } }]),
  })
  assert.equal(out.status, 'done')
  if (out.status !== 'done') return
  assert.equal(out.text, '答'); assert.equal(out.threadId, 'th'); assert.equal(out.turnId, 'tu'); assert.equal(out.remaining, 4); assert.equal(out.retrieved, 2)
  assert.equal(out.run?.tools.length, 1)
  assert.deepEqual(seen.slice(0, 3), ['|thinking', '|search', '答|null'])
})

test('runAgent: /api/agent/run missing (404/405 without a code) falls back to the AG-UI endpoint, once per page', async () => {
  resetEndpointProbe()
  const asked: string[] = []
  const fetchImpl = async (url: RequestInfo | URL) => { asked.push(String(url)); return String(url) === AGENT_RUN_PATH ? new Response('not found', { status: 404 }) : sse([{ type: 'TEXT_MESSAGE_CONTENT', delta: 'ok' }, { type: 'RUN_FINISHED' }]) }
  assert.equal((await runAgent('q', {}, signal(), () => {}, { fetchImpl: fetchImpl as typeof fetch })).status, 'done')
  assert.equal((await runAgent('q', {}, signal(), () => {}, { fetchImpl: fetchImpl as typeof fetch })).status, 'done')
  assert.deepEqual(asked, [AGENT_RUN_PATH, AGENT_AGUI_PATH, AGENT_AGUI_PATH])
  resetEndpointProbe()
  // A 404 that is a business answer (the thread is gone) is not a missing endpoint.
  const gone = await runAgent('q', { threadId: 'x' }, signal(), () => {}, { fetchImpl: async () => json(404, { code: 'not_found' }) })
  assert.equal(gone.status === 'refused' && gone.notice.kind, 'gone')
})

test('runAgent: refusals before any text keep the draft (HTTP and RUN_ERROR alike)', async () => {
  resetEndpointProbe()
  const quota = await runAgent('q', {}, signal(), () => {}, { fetchImpl: async () => sse([{ type: 'RUN_STARTED' }, { type: 'RUN_ERROR', code: 'quota_exceeded', message: '' }]) })
  assert.deepEqual(quota, { status: 'refused', text: '', notice: { kind: 'quota', text: QUOTA_NOTICE }, httpStatus: 429 })
  const login = await runAgent('q', {}, signal(), () => {}, { fetchImpl: async () => json(401, { code: 'login' }) })
  assert.equal(login.status === 'refused' && login.notice.kind, 'login')
  const limited = await runAgent('q', {}, signal(), () => {}, { fetchImpl: async () => json(429, {}, { 'retry-after': '7' }) })
  assert.equal(limited.status === 'refused' && limited.notice.retryAfter, 7)
  const early = await runAgent('q', {}, signal(), () => {}, { fetchImpl: async () => sse([{ type: 'RUN_STARTED' }, { type: 'RUN_ERROR', code: 'unavailable', message: '' }]) })
  assert.equal(early.status, 'refused')
})

test('runAgent: an error after text is a cut-off answer; a timeout says so; a dropped stream is failed', async () => {
  resetEndpointProbe()
  const cut = await runAgent('q', {}, signal(), () => {}, { fetchImpl: async () => sse([{ type: 'TEXT_MESSAGE_CONTENT', delta: '半' }, { type: 'RUN_ERROR', code: 'timeout', message: '' }]) })
  assert.deepEqual([cut.status, cut.text, cut.status === 'failed' && cut.reason], ['failed', '半', 'timeout'])
  const dropped = await runAgent('q', {}, signal(), () => {}, { fetchImpl: async () => sse([{ type: 'TEXT_MESSAGE_CONTENT', delta: '半' }]) })
  assert.equal(dropped.status, 'failed')
})

test('runAgent: a stop settles at once and nothing after it is applied', async () => {
  resetEndpointProbe()
  const controller = new AbortController()
  const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode('data: {"type":"TEXT_MESSAGE_CONTENT","delta":"一"}\n\n')) } })
  const updates: string[] = []
  const pending = runAgent('q', {}, controller.signal, run => { updates.push(run.text); controller.abort() }, { fetchImpl: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }) })
  const out = await pending
  assert.deepEqual([out.status, out.text, updates], ['stopped', '一', ['一']])
  const offline = await runAgent('q', {}, signal(), () => {}, { fetchImpl: async () => { throw new TypeError('fetch failed') } })
  assert.equal(offline.status === 'refused' && offline.notice.kind, 'failed')
})
