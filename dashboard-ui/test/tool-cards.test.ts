/** 问夹夹回答里的卡片 (#1394 答案卡片, #1395 话题卡片): the tool contract shared with the server, the event reducer, the card
 * states, redaction, links, and a fake AG-UI event stream. Synthetic data only; no real service. */
import { describe, test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { Window } from 'happy-dom'
import type { ViteDevServer } from 'vite'
import { createTestServer } from './vite-test-server.ts'
import { CARD_ID, MAX_CARDS, parseCardArgs, SHOW_ANSWER_CARD, SHOW_TOPIC_CARD } from '../src/public/generative/card-tools.ts'
import { initialRun, reduceAguiEvent, type Activity } from '../src/public/agui/reducer.ts'
import type { AguiEvent } from '../src/public/agui/events.ts'

const win = new Window({ url: 'http://127.0.0.1:4319/' })
const install = (key: string, value: unknown) => { Object.defineProperty(globalThis, key, { value, configurable: true, writable: true }) }
install('window', win)
install('document', win.document)
install('HTMLElement', win.HTMLElement)
install('Element', win.Element)
install('Node', win.Node)
install('navigator', win.navigator)
install('location', win.location)
install('history', win.history)
install('MutationObserver', win.MutationObserver)
install('DocumentFragment', win.DocumentFragment)
install('getComputedStyle', win.getComputedStyle.bind(win))
install('requestAnimationFrame', (cb: FrameRequestCallback) => win.setTimeout(() => cb(Date.now()), 0))
install('cancelAnimationFrame', (id: number) => win.clearTimeout(id))
install('IS_REACT_ACT_ENVIRONMENT', true)

const QA = 'a1b2c3d4e5f60718293a4b5c'
const msg = (role: 'user' | 'bot', text: string) => ({ id: `${role}-1`, t: '2026-10-01T08:00:00Z', role, speaker: role === 'user' ? '群友 A' : '夹夹', text })
const qa = (over: Record<string, unknown> = {}) => ({ kind: 'qa', id: QA, code: QA.slice(0, 8), path: `/qa/${QA.slice(0, 8)}-rag-chunking`, t: '2026-10-01T08:00:00Z', question: msg('user', 'RAG 怎么切块'), answer: msg('bot', '先按语义切，再看召回。'), linkedBy: 'recorded', topic: { id: 'rag', slug: 'rag', name: 'RAG' }, ...over })
const entry = (id: string, over: Record<string, unknown> = {}) => ({
  id, title: `合成答案 ${id}`, conclusion: `合成结论 ${id}`, points: [], type: 'method', discussion: null, topic: { id: 'agent-engineering', name: 'Agent 工程' },
  step: null, stepName: null, asOf: '2026-10-01', mayExpire: false, featured: false, sourceIds: [], relatedIds: [], createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-02T00:00:00Z', ...over,
})
const TOPIC = { id: 'agent-engineering', slug: 'agent-engineering', name: 'Agent 工程', intro: '合成简介', steps: [], entryCount: 4 }
let conversations: unknown[] = [qa()], topics: unknown[] = [TOPIC], entries: unknown[] = [entry('e1'), entry('e2'), entry('e3')], mode: 'ok' | 'fail' | 'hang' | 'gone' = 'ok'
const requests: { url: string; cache?: string }[] = []
const g = globalThis as typeof globalThis & { fetch: typeof fetch }
g.fetch = (async (url: string, init?: RequestInit) => {
  const target = new URL(String(url), 'http://127.0.0.1:4319')
  requests.push({ url: target.pathname + target.search, cache: init?.cache })
  if (mode === 'hang') return new Promise(() => {})
  if (mode === 'fail') return new Response('{"error":"x"}', { status: 500, headers: { 'content-type': 'application/json' } })
  if (mode === 'gone') return new Response('{"error":"gone"}', { status: 404, headers: { 'content-type': 'application/json' } })
  if (target.pathname === '/api/public/conversations') return Response.json({ items: conversations, total: conversations.length, page: 1, pageSize: 1 })
  if (target.pathname === '/api/public/topics') return Response.json({ items: topics })
  if (target.pathname === '/api/public/entries') return Response.json({ items: entries, total: entries.length, page: 1, pageSize: 3 })
  return new Response('{"error":"no"}', { status: 404, headers: { 'content-type': 'application/json' } })
}) as typeof fetch

const vite: ViteDevServer = await createTestServer({ configFile: path.join(import.meta.dirname, '../vite.config.ts'), server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' })
after(() => vite.close())
const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const answer = await vite.ssrLoadModule('/src/public/generative/answer-card.ts') as typeof import('../src/public/generative/answer-card.ts')
const topic = await vite.ssrLoadModule('/src/public/generative/topic-card.ts') as typeof import('../src/public/generative/topic-card.ts')
const { ActivityCards } = await vite.ssrLoadModule('/src/public/agui/RunView.tsx') as typeof import('../src/public/agui/RunView.tsx')
const state = await vite.ssrLoadModule('/src/resource-state.ts') as typeof import('../src/resource-state.ts')

async function flush(done: () => boolean = () => true) {
  const until = Date.now() + 5000
  do { await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) }) } while (!done() && Date.now() < until)
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}
async function render(node: unknown, done?: () => boolean) {
  state.forgetPublic(); requests.length = 0
  const host = document.createElement('div'); document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => { root.render(node as never) })
  await flush(done)
  return async () => { await act(async () => { root.unmount() }); host.remove() }
}
/** The cards a list of finished card calls draws, through the same reducer as a live answer. */
const activities = (events: AguiEvent[]): Activity[] => events.reduce((s, e) => reduceAguiEvent(s, e), initialRun()).activities
const call = (id: string, name: string, args: unknown): AguiEvent[] => [{ type: 'TOOL_CALL_START', toolCallId: id, toolCallName: name }, { type: 'TOOL_CALL_ARGS', toolCallId: id, delta: typeof args === 'string' ? args : JSON.stringify(args) }, { type: 'TOOL_CALL_END', toolCallId: id }]
const cards = (...calls: AguiEvent[][]) => createElement(ActivityCards, { activities: activities(calls.flat()) })
const has = (selector: string) => () => document.querySelector(selector) !== null
const text = () => document.body.textContent ?? ''
const reset = () => { conversations = [qa()]; topics = [TOPIC]; entries = [entry('e1'), entry('e2'), entry('e3')]; mode = 'ok' }

describe('tool contract (same as src/web-agent/card-tools.ts)', () => {
  test('names, argument names, the id rule and the cap match the server', () => {
    const server = fs.readFileSync(path.join(import.meta.dirname, '../../src/web-agent/card-tools.ts'), 'utf8')
    assert.match(server, /show_answer_card: \{ arg: 'qaId'/)
    assert.match(server, /show_topic_card: \{ arg: 'topicId'/)
    assert.ok(server.includes(`PUBLIC_CARD_ID = ${CARD_ID}`), 'the id rule is the same regular expression')
    assert.ok(server.includes(`MAX_CARDS_PER_ANSWER = ${MAX_CARDS}`))
  })
  test('exactly the tool\'s own key with a public id, as an object or streamed JSON', () => {
    assert.deepEqual(parseCardArgs(SHOW_ANSWER_CARD, { qaId: QA }), { qaId: QA })
    assert.deepEqual(parseCardArgs(SHOW_ANSWER_CARD, `{"qaId":"${QA}"}`), { qaId: QA })
    assert.deepEqual(parseCardArgs(SHOW_TOPIC_CARD, '{"topicId":"agent-engineering"}'), { topicId: 'agent-engineering' })
    for (const bad of [null, 5, 'x', '{', '[]', '{}', { id: QA }, { slug: 'a' }, { qaId: '' }, { qaId: 1 }, { qaId: '../x' }, { qaId: 'a b' }, { qaId: 'a'.repeat(65) }, { qaId: QA, extra: 1 }, { topicId: 'rag' }]) {
      assert.equal(parseCardArgs(SHOW_ANSWER_CARD, bad), null, JSON.stringify(bad))
    }
    assert.equal(parseCardArgs(SHOW_TOPIC_CARD, { qaId: QA }), null, 'the other tool\'s argument name is refused')
  })
})

describe('tool call events', () => {
  const keys = (events: AguiEvent[]) => activities(events).map(a => a.id)
  test('arguments are joined from the deltas; a card counts only after its END', () => {
    const events: AguiEvent[] = [{ type: 'TOOL_CALL_START', toolCallId: 't1', toolCallName: SHOW_ANSWER_CARD }, ...['{"qaId":"', QA, '"}'].map(delta => ({ type: 'TOOL_CALL_ARGS', toolCallId: 't1', delta })), { type: 'TOOL_CALL_END', toolCallId: 't1' }]
    assert.deepEqual(keys(events.slice(0, -1)), [])
    assert.deepEqual(activities(events).map(a => [a.kind, a.content]), [['answer_card', { qaId: QA }]])
  })
  test('unknown tools, bad arguments and repeats draw nothing; at most five cards; the order is the call order', () => {
    const events = [
      ...call('a', 'rm_rf', {}), ...call('b', SHOW_ANSWER_CARD, { id: 'x' }), ...call('c', 'constructor', { qaId: 'x' }),
      ...call('d', SHOW_TOPIC_CARD, { topicId: 'rag' }), ...call('e', SHOW_TOPIC_CARD, { topicId: 'rag' }),
      ...['q1', 'q2', 'q3', 'q4', 'q5', 'q6'].flatMap(id => call(id, SHOW_ANSWER_CARD, { qaId: id })),
    ]
    assert.deepEqual(keys(events), [`${SHOW_TOPIC_CARD}:rag`, ...['q1', 'q2', 'q3', 'q4'].map(id => `${SHOW_ANSWER_CARD}:${id}`)])
  })
})

describe('answer card model', () => {
  test('question as title, the start of the answer as summary, the canonical /qa/ link', () => {
    const v = answer.answerCardView(qa() as never)
    assert.deepEqual(v, { id: QA, title: 'RAG 怎么切块', summary: '先按语义切，再看召回。', href: `/qa/${QA.slice(0, 8)}-rag-chunking`, date: '2026-10-01', topic: 'RAG' })
    assert.equal(answer.answerCardView(qa({ path: undefined }) as never).href, `/qa/${QA}`)
    assert.equal(answer.answerCardView(qa({ path: 'https://evil.example/qa/x' }) as never).href, `/qa/${QA}`)
  })
  test('email, phone and 5+ digit numbers are removed; long text is cut', () => {
    const v = answer.answerCardView(qa({ question: msg('user', '联系 a@example.org 或 13800138000'), answer: msg('bot', '加群 123456789，或写信 b@example.org。'.repeat(20)) }) as never)
    for (const t of [v.title, v.summary]) assert.doesNotMatch(t, /@|13800138000|\d{5,}/)
    assert.ok([...v.summary].length <= answer.SUMMARY_MAX + 1 && v.summary.endsWith('…'))
  })
  test('states: a withdrawn, hidden, other or non-Q&A row is empty, never someone else\'s content', () => {
    const page = (items: unknown[]) => ({ items, total: items.length, page: 1, pageSize: 1 }) as never
    assert.equal(answer.answerCardState(QA, { loading: true }).kind, 'loading')
    assert.equal(answer.answerCardState(QA, { loading: false, data: page([qa()]) }).kind, 'ready')
    assert.equal(answer.answerCardState(QA.slice(0, 8), { loading: false, data: page([qa()]) }).kind, 'ready', 'the short code names the same Q&A')
    assert.equal(answer.answerCardState(QA, { loading: false, data: page([]) }).kind, 'empty')
    assert.equal(answer.answerCardState(QA, { loading: false, data: page([qa({ id: 'ffffffffffffffffffffffff', code: 'ffffffff' })]) }).kind, 'empty')
    assert.equal(answer.answerCardState(QA, { loading: false, data: page([{ kind: 'standalone', id: QA, t: 'x', message: msg('user', 'x') }]) }).kind, 'empty')
    for (const status of [404, 410]) assert.equal(answer.answerCardState(QA, { loading: false, error: { kind: 'http', status } }).kind, 'empty')
    assert.equal(answer.answerCardState(QA, { loading: false, error: { kind: 'http', status: 503 } }).kind, 'error')
  })
})

describe('topic card model', () => {
  test('the topic is found by its id; text is redacted', () => {
    assert.equal(topic.findTopic([TOPIC] as never, 'agent-engineering')?.name, 'Agent 工程')
    assert.equal(topic.findTopic([TOPIC] as never, 'agent'), null)
    const model = topic.topicCardModel({ ...TOPIC, name: 'Agent 联系 a@b.example', intro: '加我 13800138000 或 QQ号 123456789，编号 98765' } as never, [entry('e1', { title: '写信 x@y.example', conclusion: '手机 13912345678 群号 1234567' })] as never)
    assert.doesNotMatch(JSON.stringify(model), /@|13800138000|13912345678|123456789|98765|1234567/)
  })
})

describe('cards in the page', { concurrency: 1 }, () => {
  test('answer card: title, summary, a keyboard-reachable link to the Q&A page, read fresh each time', async () => {
    reset()
    const unmount = await render(cards(call('c1', SHOW_ANSWER_CARD, { qaId: QA })), has('a[href^="/qa/"]'))
    assert.match(text(), /RAG 怎么切块/); assert.match(text(), /先按语义切/)
    const link = document.querySelector('a')!
    assert.equal(link.getAttribute('href'), `/qa/${QA.slice(0, 8)}-rag-chunking`)
    assert.equal(link.getAttribute('aria-label'), '查看完整问答：RAG 怎么切块')
    assert.deepEqual(requests, [{ url: `/api/public/conversations?id=${QA}`, cache: 'no-store' }])
    await unmount()
  })
  test('answer card: withdrawn shows a short note and no content; an error offers a retry', async () => {
    reset(); mode = 'gone'
    let unmount = await render(cards(call('c1', SHOW_ANSWER_CARD, { qaId: QA })), () => text().includes('撤回'))
    assert.match(text(), /可能已经撤回或不再公开/); assert.equal(document.querySelector('a'), null); await unmount()
    reset(); mode = 'fail'
    unmount = await render(cards(call('c1', SHOW_ANSWER_CARD, { qaId: QA })), has('[role="alert"]'))
    mode = 'ok'
    const retry = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('重试'))!
    await act(async () => { retry.dispatchEvent(new win.MouseEvent('click', { bubbles: true }) as never) }); await flush(() => text().includes('RAG'))
    assert.match(text(), /RAG 怎么切块/); await unmount()
  })
  test('loading shows a status, not a blank', async () => {
    reset(); mode = 'hang'
    const unmount = await render(cards(call('c1', SHOW_ANSWER_CARD, { qaId: QA })), has('[role="status"]'))
    assert.ok(document.querySelector('[role="status"]')); await unmount()
  })
  test('topic card: name, intro, latest answers and the topic link, read fresh each time', async () => {
    reset()
    const unmount = await render(cards(call('t1', SHOW_TOPIC_CARD, { topicId: 'agent-engineering' })), has('a[href="/topics/agent-engineering"]'))
    assert.match(text(), /Agent 工程/); assert.match(text(), /合成简介/)
    const links = [...document.querySelectorAll('a')].map(a => a.getAttribute('href'))
    assert.equal(links.length, 4); assert.ok(links.slice(0, 3).every(h => h?.startsWith('/a/')))
    assert.equal(document.querySelector('a[href="/topics/agent-engineering"]')?.getAttribute('aria-label'), '进入话题「Agent 工程」')
    assert.ok(requests.every(r => r.cache === 'no-store'))
    assert.ok(requests.some(r => r.url.startsWith('/api/public/entries?') && r.url.includes('topic=agent-engineering') && r.url.includes('pageSize=3')))
    await unmount()
  })
  test('topic card: an unknown or offline topic is empty and asks for no answers; no public answers says so', async () => {
    reset(); topics = []
    let unmount = await render(cards(call('t1', SHOW_TOPIC_CARD, { topicId: 'agent-engineering' })), () => text().includes('已下线'))
    assert.match(text(), /不存在或已下线/); assert.equal(requests.some(r => r.url.startsWith('/api/public/entries')), false); await unmount()
    reset(); entries = []
    unmount = await render(cards(call('t1', SHOW_TOPIC_CARD, { topicId: 'agent-engineering' })), () => text().includes('还没有'))
    assert.match(text(), /还没有公开答案/); await unmount()
  })
  test('a fake AG-UI stream: both cards appear, in order, after their END; bad calls draw nothing', async () => {
    reset()
    const events: AguiEvent[] = [
      { type: 'TOOL_CALL_START', toolCallId: 'x', toolCallName: 'show_answer_card' },
      { type: 'TOOL_CALL_ARGS', toolCallId: 'x', delta: `{"qaId":"${QA}"}` },
      { type: 'TOOL_CALL_END', toolCallId: 'x' },
      { type: 'TOOL_CALL_START', toolCallId: 'y', toolCallName: 'show_topic_card' },
      { type: 'TOOL_CALL_ARGS', toolCallId: 'y', delta: '{"topicId":"agent-engineering"}' },
      { type: 'TOOL_CALL_END', toolCallId: 'y' },
      { type: 'TOOL_CALL_START', toolCallId: 'z', toolCallName: 'show_answer_card' },
      { type: 'TOOL_CALL_ARGS', toolCallId: 'z', delta: '{"qaId":"../etc"}' },
      { type: 'TOOL_CALL_END', toolCallId: 'z' },
    ]
    const unmount = await render(createElement(ActivityCards, { activities: activities(events) }), () => document.querySelectorAll('a').length >= 5)
    const groups = [...document.querySelectorAll('[role="group"]')].map(g => g.getAttribute('aria-label'))
    assert.deepEqual(groups.map(l => l?.split('：')[0]), ['答案', '话题'])
    await unmount()
    const none = await render(createElement(ActivityCards, { activities: [] }))
    assert.equal(document.body.textContent, ''); await none()
  })
})

describe('first screen', () => {
  test('each card is its own lazy chunk', () => {
    const view = fs.readFileSync(path.join(import.meta.dirname, '../src/public/agui/RunView.tsx'), 'utf8')
    assert.match(view, /lazy\(\(\) => import\('\.\.\/generative\/AnswerCard'\)\)/)
    assert.match(view, /lazy\(\(\) => import\('\.\.\/generative\/TopicCard'\)\)/)
  })
})
