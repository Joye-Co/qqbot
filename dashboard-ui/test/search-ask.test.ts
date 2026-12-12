/** 「让夹夹回答」 under the /search results (#731): what is sent, when it starts, and what is reported. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { runAgent } from '../src/public/agui/transport.ts'
import { askEvent, answerEvent, runQuestionTracking, type AnalyticsEvent } from '../src/public/analytics.ts'
import { claimAutoAsk, searchAskHref, searchAskMode, searchAskSources, SEARCH_ASK_SOURCES } from '../src/public/search-ask.ts'

const account = { tier: 'account' as const, limit: 20, remaining: 5 }
const guest = (remaining: number) => ({ tier: 'guest' as const, limit: 1, remaining })

test('the first results go along: entries, then Q&A, at most five', () => {
  const entries = [{ id: 'e1' }, { id: 'e2' }, { id: 'e3' }, { id: 'e4' }]
  const qa = [{ id: 'q1', kind: 'qa' }, { id: 'd1', kind: 'discussion' }, { id: 'q2', kind: 'qa' }]
  assert.deepEqual(searchAskSources(entries, qa), [{ kind: 'entry', id: 'e1' }, { kind: 'entry', id: 'e2' }, { kind: 'entry', id: 'e3' }, { kind: 'entry', id: 'e4' }, { kind: 'qa', id: 'q1' }])
  assert.equal(SEARCH_ASK_SOURCES, 5)
  assert.deepEqual(searchAskSources([], []), [])
})

test('no results: a signed-in reader starts at once, a visitor clicks (it spends the free question), a used-up visitor logs in', () => {
  const base = { settled: true, empty: true, forced: false, signedIn: true, quota: account }
  assert.equal(searchAskMode(base), 'auto')
  assert.equal(searchAskMode({ ...base, signedIn: false, quota: guest(1) }), 'offer')
  assert.equal(searchAskMode({ ...base, signedIn: false, quota: guest(0) }), 'login')
  assert.equal(searchAskMode({ ...base, empty: false }), 'collapsed', 'with results the card is one line and a button')
  assert.equal(searchAskMode({ ...base, empty: false, forced: true }), 'auto', '?ask=1 from the palette starts it anyway')
  assert.equal(searchAskMode({ ...base, settled: false }), null, 'nothing before every group has answered')
  assert.equal(searchAskMode({ ...base, quota: null }), null)
  assert.equal(searchAskHref(' 灰度发布 '), `/search?${new URLSearchParams({ q: '灰度发布', ask: '1' })}`)
})

test('the answer starts by itself once per query in a tab', () => {
  const box = new Map<string, string>()
  const storage = () => ({ getItem: (k: string) => box.get(k) ?? null, setItem: (k: string, v: string) => { box.set(k, v) } }) as unknown as Storage
  assert.equal(claimAutoAsk('灰度发布', storage), true)
  assert.equal(claimAutoAsk('灰度发布', storage), false)
  assert.equal(claimAutoAsk('另一个问题', storage), true)
  assert.equal(claimAutoAsk('  ', storage), false)
  const blocked = () => { throw new Error('blocked') }
  assert.equal(claimAutoAsk('存储被禁用', blocked as unknown as () => Storage), true)
  assert.equal(claimAutoAsk('存储被禁用', blocked as unknown as () => Storage), false, 'still once on this page load')
})

test('the request carries `sources`, an empty list too; without it nothing is added', async () => {
  const props: unknown[] = []
  const impl = (async (_url: string, init: RequestInit) => {
    props.push(JSON.parse(String(init.body)).forwardedProps)
    return new Response('data: {"type":"RUN_FINISHED","result":{"remaining":1}}\n\n', { headers: { 'content-type': 'text/event-stream' } })
  }) as unknown as typeof fetch
  await runAgent('灰度发布', { sources: [{ kind: 'entry', id: 'e1' }] }, new AbortController().signal, () => {}, { fetchImpl: impl })
  await runAgent('灰度发布', { sources: [] }, new AbortController().signal, () => {}, { fetchImpl: impl })
  await runAgent('灰度发布', {}, new AbortController().signal, () => {}, { fetchImpl: impl })
  assert.deepEqual(props, [{ sources: [{ kind: 'entry', id: 'e1' }] }, { sources: [] }, {}])
})

test('提问 and 问夹夹回答成功 from search carry from and context_count; others do not', async () => {
  assert.deepEqual(askEvent('群友', '灰度发布', { fromSearch: true, contextCount: 3 })?.data, { tier: '群友', q: '灰度发布', retrieved: 0, thread_id: '', message_id: '', is_admin: false, from: '搜索', context_count: 3 })
  assert.equal('from' in (askEvent('群友', '灰度发布')?.data ?? {}), false)
  assert.equal(answerEvent('done', '访客', '灰度发布', { fromSearch: true })?.data.context_count, 0)
  const events: AnalyticsEvent[] = []
  await runQuestionTracking(Promise.resolve({ status: 'done' as const, text: '答', retrieved: 2 }), '邮箱用户', '灰度发布', e => events.push(e), { isAdmin: false, fromSearch: true, contextCount: 2 })
  assert.deepEqual(events.map(e => [e.name, e.data.from, e.data.context_count]), [['提问', '搜索', 2], ['问夹夹回答成功', '搜索', 2]])
})
