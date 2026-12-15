/** Offline tests for website usage events (#430): when each event is reported, which fields it carries,
 * and that a missing collector or the debug switch never sends it. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { isAdminPath } from '../src/adminPath.ts'
import fs from 'node:fs'
import path from 'node:path'
import {
  LOGIN_FAIL_REASONS, ONBOARDING_ACTIONS, ONBOARDING_STEPS, TEXT_LIMIT, UMAMI_BEFORE_SEND, analyticsReportUrl, pageviewReportUrl, answerEvent, askEvent, bindEvent, claimSearch, redactQuery, clip, contentOpen, createPageEngagement,
  createReporter, debugFrom, eventsForQuestion, installUmamiBeforeSend, loginCtaClickEvent, loginFailEvent, loginSuccessEvent, NAV_CLICK_ITEMS, NAV_CLICK_SURFACES, navClickEvent, notePageContent, onboardingDoneEvent, onboardingStepEvent, pageScrollRatio, qaOpen, registerEvent, report,
  reportIdentify, resetPageContent, resetSearchClaims, runQuestionTracking, SEARCH_BOX_LOCATIONS, SEARCH_RATE_LIMITED, searchEvent, searchRateLimitedEvent, takeSearch, umamiBeforeSend, viewerTier,
  weeklyReportOpen, type AnalyticsEvent, type UmamiClient,
} from '../src/public/analytics.ts'

const USAGE = '为了改进夹夹，我们会记录你在网站上的使用情况，包括浏览了哪些页面、搜索和提问的内容，登录后还会关联你的账号。这些数据只保存在我们自己的服务器上，只用来改进产品，不会公开，也不会提供给任何第三方。'
const ID = '11111111-2222-4333-8444-555555555555'
const names = (events: AnalyticsEvent[]) => events.map(e => e.name)

test('about: the usage notice replaces the anonymous-aggregate sentence, unchanged', () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, '../src/public/AboutPage.tsx'), 'utf8')
  assert.ok(source.includes(USAGE))
  assert.equal(source.split(USAGE).length, 2, 'the notice appears once')
  assert.ok(!source.includes('只统计匿名的汇总数据'))
})

test('content detail opens are typed, and only after an item is there', () => {
  assert.deepEqual(contentOpen('条目', 'split-agents'), { name: '内容详情页打开', data: { type: '条目', id: 'split-agents', is_admin: false } })
  assert.deepEqual(contentOpen('问答', 'qa-1'), { name: '内容详情页打开', data: { type: '问答', id: 'qa-1', is_admin: false } })
  assert.deepEqual(contentOpen('周报', 'weekly-1'), { name: '内容详情页打开', data: { type: '周报', id: 'weekly-1', is_admin: false } })
  assert.deepEqual(contentOpen('面经', 'iv-1'), { name: '内容详情页打开', data: { type: '面经', id: 'iv-1', is_admin: false } })
  assert.equal(contentOpen('条目', '  '), null)
  assert.equal(contentOpen(null, 'x'), null)
  assert.equal(weeklyReportOpen('daily', 'daily-1'), null, 'a daily report is not a 周报')
  assert.deepEqual(weeklyReportOpen('weekly', 'weekly-1')?.data, { type: '周报', id: 'weekly-1', is_admin: false })
  assert.equal(qaOpen('standalone', 'note-1'), null)
  assert.equal(qaOpen(undefined, undefined), null)
})

test('site search reports the query, including a search with no results', () => {
  assert.equal(searchEvent('  ', { entries: 0, interviews: 0, qa: 0, knowledge: 0}), null)
  assert.equal(searchEvent('agent', null), null, 'wait until every count is known')
  assert.equal(searchEvent('agent', { entries: 1, interviews: 0, qa: 2 }), null, 'wait until 精华 is known too')
  assert.deepEqual(searchEvent('agent', { entries: 0, interviews: 0, qa: 0, knowledge: 0}), { name: '站内搜索', data: { q: 'agent', results: 0, empty: true, is_admin: false } })
  assert.deepEqual(searchEvent('agent', { entries: 2, interviews: 1, qa: 0, knowledge: 0}), { name: '站内搜索', data: { q: 'agent', results: 3, empty: false, is_admin: false } })
  assert.deepEqual(searchEvent('agent', { entries: 1, interviews: 1, qa: 2, knowledge: 3 }), { name: '站内搜索', data: { q: 'agent', results: 7, empty: false, is_admin: false } })
  const first = takeSearch('', 'agent', { entries: 0, interviews: 0, qa: 0, knowledge: 0})
  assert.equal(first.event?.data.empty, true)
  assert.equal(takeSearch(first.query, 'agent', { entries: 4, interviews: 0, qa: 0, knowledge: 0}).event, null, 'the next page of the same search is not another search')
  assert.equal(takeSearch('', 'agent', null).query, '', 'an unfinished search does not count as reported')
  assert.deepEqual(takeSearch('', '部署', { entries: 1, interviews: 0, qa: 0, knowledge: 0}).event?.data, { q: '部署', results: 1, empty: false, is_admin: false })
})

test('a failed or timed-out search type is left out of the sum, and the event still fires', () => {
  assert.deepEqual(searchEvent('面试', { entries: 0, interviews: null, qa: 4, knowledge: 0 }), { name: '站内搜索', data: { q: '面试', results: 4, empty: false, is_admin: false } })
  assert.deepEqual(searchEvent('面试', { entries: 1, interviews: 2, qa: null, knowledge: 3 })?.data, { q: '面试', results: 6, empty: false, is_admin: false })
  assert.equal(searchEvent('面试', { entries: null, interviews: null, qa: null, knowledge: null }), null, 'every type failed is not a zero-result search')
  assert.equal(searchEvent('面试', { entries: 0, interviews: 0, qa: undefined, knowledge: 0 }), null, 'still loading is not a failure')
})

test('a question is recorded when the turn settles; 回答成功 waits until generation finishes', async () => {
  const events: AnalyticsEvent[] = []
  let release!: (value: { status: 'done'; provider: 'deepseek-official' }) => void
  const gate = new Promise<{ status: 'done'; provider: 'deepseek-official' }>(resolve => { release = resolve })
  const pending = runQuestionTracking(gate, '邮箱用户', '展开讲讲', e => events.push(e))
  assert.deepEqual(names(events), [], 'retrieval is not known until the turn settles')
  release({ status: 'done', provider: 'deepseek-official' })
  assert.deepEqual(await pending, { status: 'done', provider: 'deepseek-official' })
  assert.deepEqual(names(events), ['提问', '问夹夹回答成功'])
  assert.deepEqual(events[0], { name: '提问', data: { tier: '邮箱用户', q: '展开讲讲', retrieved: 0, thread_id: '', message_id: '', is_admin: false } })
  assert.deepEqual(events[1], { name: '问夹夹回答成功', data: { tier: '邮箱用户', first_token_ms: 0, total_ms: 0, source_count: 0, thread_id: '', message_id: '', is_admin: false, provider: 'deepseek-official' } })
  assert.equal('q' in events[1].data, false)
})

test('回答成功 keeps the existing fields and adds provider only for the web model (#988)', async () => {
  const fields = { first_token_ms: 0, total_ms: 0, source_count: 0, thread_id: '', message_id: '', is_admin: false }
  const backup: AnalyticsEvent[] = []
  await runQuestionTracking(Promise.resolve({ status: 'done' as const, provider: 'deepseek-official' }), '访客', '回退', e => backup.push(e))
  assert.deepEqual(backup.at(-1), { name: '问夹夹回答成功', data: { tier: '访客', ...fields, provider: 'deepseek-official' } })
  for (const provider of [undefined, 'command-code', 'cmd-code', 'openai-codex', 'gpt-6']) {
    const events: AnalyticsEvent[] = []
    await runQuestionTracking(Promise.resolve({ status: 'done' as const, provider }), '群友', '你好', e => events.push(e))
    const answer = events.find(e => e.name === '问夹夹回答成功')
    assert.ok(answer, String(provider))
    assert.deepEqual(answer.data, { tier: '群友', ...fields })
    assert.equal('provider' in answer.data, false)
    assert.equal('provider' in (answerEvent('done', '群友', '你好', {}, provider)?.data ?? {}), false)
  }
})

test('a stopped, failed or refused answer is not 回答成功, and an empty question is not 提问', async () => {
  for (const status of ['stopped', 'failed', 'refused'] as const) {
    const events: AnalyticsEvent[] = []
    await runQuestionTracking(Promise.resolve({ status }), '群友', '你好', e => events.push(e))
    assert.deepEqual(names(events), ['提问'], status)
    assert.equal(answerEvent(status, '群友', '你好'), null)
  }
  const none: AnalyticsEvent[] = []
  await runQuestionTracking(Promise.resolve({ status: 'done' }), '访客', '   ', e => none.push(e))
  assert.deepEqual(none, [])
  assert.equal(askEvent('管理员', '你好'), null)
  assert.deepEqual(['访客', '邮箱用户', '群友'].map(tier => askEvent(tier, '你好')?.data.tier), ['访客', '邮箱用户', '群友'])
  assert.deepEqual(viewerTier(false, 'member'), '访客')
  assert.deepEqual(viewerTier(true, 'member'), '群友')
  assert.deepEqual(viewerTier(true, 'email'), '邮箱用户')
  assert.deepEqual(viewerTier(true, undefined), '邮箱用户')
  assert.deepEqual(eventsForQuestion('submit', '访客', '你好').map(e => e.name), ['提问'])
  const plain = eventsForQuestion('done', '访客', '你好')
  assert.deepEqual(plain.map(e => e.name), ['问夹夹回答成功'])
  assert.equal('provider' in plain[0].data, false)
  assert.equal(eventsForQuestion('done', '访客', '你好', {}, 'deepseek-official')[0]?.data.provider, 'deepseek-official')
})

test('registration is only a newly created account, and QQ binding is only the unbound-to-bound step', () => {
  assert.deepEqual(registerEvent(true), { name: '注册', data: { is_admin: false } })
  assert.deepEqual(registerEvent(true, true), { name: '注册', data: { is_admin: true } })
  assert.equal(registerEvent(true, 'true')?.data.is_admin, false)
  assert.equal(registerEvent(false), null)
  assert.equal(registerEvent('true'), null)
  assert.equal(bindEvent(null, true), null, 'opening the page already bound')
  assert.equal(bindEvent(false, false), null, 'a bind code is not a binding')
  assert.deepEqual(bindEvent(false, true), { name: 'QQ绑定', data: { is_admin: false } })
  assert.deepEqual(bindEvent(false, true, true), { name: 'QQ绑定', data: { is_admin: true } }, '#793 adds is_admin')
  assert.equal(bindEvent(false, true, 'true')?.data.is_admin, false)
  assert.equal(bindEvent(true, true), null)
})

test('search and question text keep the first 500 characters and nothing else', () => {
  const long = '问'.repeat(TEXT_LIMIT + 1)
  assert.equal([...clip(long)].length, TEXT_LIMIT)
  assert.equal(searchEvent(long, { entries: 0, interviews: 0, qa: 0, knowledge: 0})?.data.q, clip(long))
  const ask = askEvent('访客', long)
  assert.equal(ask?.data.q, clip(long))
  assert.deepEqual(Object.keys(ask!.data).sort(), ['is_admin', 'message_id', 'q', 'retrieved', 'thread_id', 'tier'])
  const lookedUp = searchEvent('a@example.org', { entries: 0, interviews: 0, qa: 0, knowledge: 0})
  assert.equal(lookedUp?.data.q, '[已隐藏]', 'an address is never the query (#793)')
  assert.deepEqual(Object.keys(lookedUp!.data).sort(), ['empty', 'is_admin', 'q', 'results'])
  assert.deepEqual(registerEvent(true)?.data, { is_admin: false })
  assert.deepEqual(bindEvent(false, true)?.data, { is_admin: false })
})

test('提问 and 站内搜索 hide addresses and five-digit runs and keep the rest (#793)', () => {
  const none = { entries: 0, interviews: 0, qa: 0, knowledge: 0 }
  const cases: [string, string][] = [
    ['我的邮箱 reader.one+x@example.org 收不到验证码', '我的邮箱 [已隐藏] 收不到验证码'],
    ['联系reader@example.org谢谢', '联系[已隐藏]谢谢'],
    ['全角 reader＠example.org', '全角 [已隐藏]'],
    ['QQ 10001 怎么绑定', 'QQ [已隐藏] 怎么绑定'],
    ['群号１２３４５６７', '群号[已隐藏]'],
    ['10001 和 reader@example.org 都在', '[已隐藏] 和 [已隐藏] 都在'],
    ['RAG 2024 年怎么做，4 个 agent', 'RAG 2024 年怎么做，4 个 agent'],
    ['@夹夹 你好', '@夹夹 你好'],
  ]
  for (const [raw, sent] of cases) {
    assert.equal(redactQuery(raw), sent, raw)
    assert.equal(askEvent('访客', raw)?.data.q, sent, raw)
    assert.equal(searchEvent(raw, none)?.data.q, sent, raw)
  }
  for (const raw of cases.map(([raw]) => raw)) {
    const dumped = JSON.stringify([askEvent('群友', raw)?.data, searchEvent(raw, none)?.data])
    assert.doesNotMatch(dumped, /example\.org|[0-9０-９]{5,}/, raw)
  }
  assert.equal(redactQuery(redactQuery('reader@example.org 10001')), '[已隐藏] [已隐藏]', 'redacting twice changes nothing')
  const long = '1'.repeat(TEXT_LIMIT + 10) + '问'
  assert.equal(askEvent('访客', long)?.data.q, '[已隐藏]问', 'redaction runs before the 500-character clip')
  resetSearchClaims()
  assert.equal(claimSearch('search', '找 10001', none)?.data.q, '找 [已隐藏]')
  assert.equal(claimSearch('search', '找 10002', none), null, 'two numbers that redact the same are one search')
})

test('debug prints the event name and fields and does not call umami', () => {
  const logs: [string, unknown][] = []
  const calls = { track: 0, identify: 0 }
  const umami: UmamiClient = { track() { calls.track++ }, identify() { calls.identify++ } }
  const reporter = createReporter({ debug: true, umami, log: (name, data) => logs.push([name, data]) })
  reporter.event(askEvent('访客', '怎么部署'))
  reporter.event(searchEvent('没有这个', { entries: 0, interviews: 0, qa: 0, knowledge: 0}))
  reporter.event(null)
  reporter.identify(ID)
  reporter.identify('reader@example.org')
  assert.equal(calls.track, 0)
  assert.equal(calls.identify, 0)
  assert.deepEqual(logs, [
    ['提问', { tier: '访客', q: '怎么部署', retrieved: 0, thread_id: '', message_id: '', is_admin: false }],
    ['站内搜索', { q: '没有这个', results: 0, empty: true, is_admin: false }],
    ['identify', { id: ID }],
  ])
})

test('without a collector, reporting does nothing and does not throw', () => {
  const reporter = createReporter({ debug: false, umami: null, log: () => { throw new Error('should not log') } })
  assert.doesNotThrow(() => {
    reporter.event(contentOpen('条目', 'e1'))
    reporter.event(registerEvent(true))
    reporter.identify(ID)
  })
})

test('a configured collector receives the event, and the browser debug switch still sends nothing', () => {
  const seen: AnalyticsEvent[] = []
  createReporter({ debug: false, umami: { track: (name, data) => seen.push({ name, data: data ?? {} }) }, log: () => { throw new Error('should not log') } })
    .event(contentOpen('面经', 'iv-1'))
  assert.deepEqual(seen, [{ name: '内容详情页打开', data: { type: '面经', id: 'iv-1', is_admin: false } }])

  const g = globalThis as typeof globalThis & { document?: { querySelector(sel: string): { getAttribute(n: string): string | null } | null }; umami?: UmamiClient; fetch?: typeof fetch }
  const previous = { document: g.document, umami: g.umami, fetch: g.fetch, info: console.info }
  const logs: unknown[][] = []
  const calls = { track: 0, identify: 0 }
  g.document = { querySelector: sel => sel === 'meta[name="qqbot-umami-debug"]' ? { getAttribute: () => '1' } : null }
  g.umami = { track() { calls.track++ }, identify() { calls.identify++ } }
  g.fetch = () => { throw new Error('network') }
  console.info = (...args: unknown[]) => { logs.push(args) }
  try {
    assert.equal(debugFrom(g.document), true)
    assert.doesNotThrow(() => {
      report(askEvent('群友', '接着问'))
      reportIdentify(ID)
    })
    assert.equal(calls.track, 0)
    assert.equal(calls.identify, 0)
    assert.deepEqual(logs[0], ['[umami]', '提问', { tier: '群友', q: '接着问', retrieved: 0, thread_id: '', message_id: '', is_admin: false }])
    assert.deepEqual(logs[1], ['[umami]', 'identify', { id: ID }])
  } finally {
    g.document = previous.document
    g.umami = previous.umami
    g.fetch = previous.fetch
    console.info = previous.info
  }
})

test('content opens carry a title and a category, and the 精华 drawer is one', () => {
  assert.deepEqual(contentOpen('条目', 'e1', { title: '拆成多个 agent', category: '方法' }), {
    name: '内容详情页打开', data: { type: '条目', id: 'e1', is_admin: false, title: '拆成多个 agent', category: '方法' },
  })
  assert.deepEqual(contentOpen('问答', 'qa-1', { title: '怎么部署', category: '问答' })?.data, { type: '问答', id: 'qa-1', title: '怎么部署', category: '问答', is_admin: false })
  assert.deepEqual(contentOpen('周报', 'w1', { title: '周报 · 10-01 – 10-07', category: '周报' })?.data.category, '周报')
  assert.deepEqual(contentOpen('面经', 'iv-1', { title: '面试经历', category: '示例公司' })?.data.title, '面试经历')
  assert.deepEqual(contentOpen('精华', 'k1', { title: '合成精华', category: '问题与答案' }), {
    name: '内容详情页打开', data: { type: '精华', id: 'k1', title: '合成精华', category: '问题与答案', is_admin: false },
  })
  assert.equal(contentOpen('日报', 'd1', { title: '日报', category: '日报' }), null)
  assert.equal(contentOpen('精华', '  ', { title: '有标题', category: '问题与答案' }), null)
  const long = '题'.repeat(TEXT_LIMIT + 5)
  assert.equal(contentOpen('问答', 'q1', { title: long, category: '问答' })?.data.title, clip(long))
  assert.deepEqual(contentOpen('面经', 'iv', { title: '  ', category: '' })?.data, { type: '面经', id: 'iv', is_admin: false }, 'blank title and category are omitted')
})

test('one initiated search is reported once: returning to /search or opening /discussions?q= is not another', () => {
  resetSearchClaims()
  assert.equal(claimSearch('search', 'agent', null), null, 'wait until the counts are known')
  const first = claimSearch('search', 'agent', { entries: 1, interviews: 0, qa: 0, knowledge: 0})
  assert.deepEqual(first, { name: '站内搜索', data: { q: 'agent', results: 1, empty: false, is_admin: false } })
  assert.equal(claimSearch('search', 'agent', { entries: 4, interviews: 1, qa: 0, knowledge: 0}), null, 'leaving /search and coming back is the same search')
  assert.equal(claimSearch('search', 'agent', { entries: 0, interviews: 0, qa: 0, knowledge: 0}), null, 'a later page or a refresh is not another search')
  assert.deepEqual(claimSearch('search', '部署', { entries: 0, interviews: 0, qa: 0, knowledge: 0})?.data, { q: '部署', results: 0, empty: true, is_admin: false })
  assert.equal(claimSearch('search', 'agent', { entries: 1, interviews: 0, qa: 0, knowledge: 0}), null, 'back to an earlier query does not report again')
  const opened = claimSearch('discussions', 'agent', { results: 4 })
  assert.deepEqual(opened, { name: '站内搜索', data: { q: 'agent', results: 4, empty: false, is_admin: false } })
  assert.equal(claimSearch('discussions', 'agent', { results: 4 }), null, 'opening /discussions?q= twice is one search')
  assert.equal(claimSearch('discussions', 'agent', { results: 0 }), null)
  assert.deepEqual(claimSearch('knowledge', '精华', { results: 0 })?.data, { q: '精华', results: 0, empty: true, is_admin: false })
  assert.equal(claimSearch('knowledge', '精华', { results: 2 }), null, 'the 精华 search box reports once')
  assert.equal(claimSearch('knowledge', '   ', { results: 3 }), null)
  assert.equal(claimSearch('discussions', '没有', { results: -1 }), null)
})

test('clearing a discussion search is not a search and carries no empty query (#495)', () => {
  resetSearchClaims()
  assert.equal(searchEvent('', { results: 0 }), null)
  assert.equal(searchEvent('   ', { results: 16 }), null)
  assert.equal(claimSearch('discussions', '', { results: 0 }), null, 'the clear button must not report q=""')
  assert.equal(claimSearch('discussions', '  ', { results: 16 }), null, 'deleting down to spaces must not report')
  const missed = claimSearch('discussions', '没有这条', { results: 0 })
  assert.deepEqual(missed, { name: '站内搜索', data: { q: '没有这条', results: 0, empty: true, is_admin: false } })
  assert.deepEqual(Object.keys(missed?.data ?? {}).sort(), ['empty', 'is_admin', 'q', 'results'], 'a search event has no personal fields')
  resetSearchClaims()
})

test('页面停留 counts foreground time only and is sent when the page is left', () => {
  const page = createPageEngagement()
  assert.equal(page.enter('/search?q=agent', 0, true), null)
  page.visibility(false, 5_000)
  page.visibility(true, 15_000)
  assert.deepEqual(page.pagehide(18_000), { name: '页面停留', data: { path: '/search?q=agent', seconds: 8, is_admin: false } })
  assert.equal(page.pagehide(30_000), null, 'pagehide twice does not report again')

  const hidden = createPageEngagement()
  hidden.enter('/about', 0, false)
  hidden.visibility(false, 1_000)
  assert.equal(hidden.pagehide(20_000), null, 'time in the background is not a stay')

  const moved = createPageEngagement()
  moved.enter('/entries', 0, true)
  moved.visibility(false, 2_000)
  assert.deepEqual(moved.enter('/entries?id=e1', 9_000, true), { name: '页面停留', data: { path: '/entries', seconds: 2, is_admin: false } })
  assert.equal(moved.pagehide(9_400), null, 'under a second is not reported')
  assert.equal(moved.enter('/entries?id=e1', 9_400, true), null, 'the same page does not settle again')
})

test('滚动深度 reports 25, 50, 75 and 100 once per page', () => {
  const page = createPageEngagement()
  assert.deepEqual(page.scroll(1), [])
  page.enter('/search', 0, true)
  const depths = (ratio: number) => page.scroll(ratio).map(event => event.data.depth)
  assert.deepEqual(depths(0.1), [])
  assert.deepEqual(depths(0.25), [25])
  assert.equal(page.scroll(0.25)[0], undefined, 'the same tier on the same page is not reported again')
  assert.deepEqual(depths(0.8), [50, 75])
  assert.deepEqual(page.scroll(1), [{ name: '滚动深度', data: { path: '/search', depth: 100, is_admin: false } }])
  assert.deepEqual(depths(1), [])
  page.enter('/about', 5_000, true)
  assert.deepEqual(depths(0.3), [25], 'the next page starts its tiers over')
  const short = createPageEngagement()
  short.enter('/', 0, true)
  assert.deepEqual(short.scroll(pageScrollRatio([{ scrollTop: 0, scrollHeight: 100, clientHeight: 100 }])).map(event => event.data.depth), [25, 50, 75, 100])
  assert.equal(pageScrollRatio([
    { scrollTop: 0, scrollHeight: 2000, clientHeight: 800 },
    { scrollTop: 0, scrollHeight: 800, clientHeight: 800 },
  ]), 0)
  assert.equal(pageScrollRatio([{ scrollTop: 600, scrollHeight: 2000, clientHeight: 800 }]), 0.5)
})

test('dwell and scroll on a content detail carry type, id, title and category; other pages keep path only', () => {
  resetPageContent()
  const detail = { type: '条目' as const, id: 'split-agents', title: '什么时候该把一个 agent 拆成多个', category: '方法' }
  const page = createPageEngagement()
  page.enter('/entries?id=split-agents', 0, true)
  assert.deepEqual(page.scroll(0.5), [], 'scroll waits until the detail has loaded')
  notePageContent('/entries?id=split-agents', detail)
  const held = page.applyContent()
  assert.deepEqual(held.map(event => event.data.depth), [25, 50])
  assert.equal(held[0]?.data.type, '条目')
  assert.equal(held[0]?.data.id, 'split-agents')
  assert.equal(held[0]?.data.title, detail.title)
  assert.equal(held[0]?.data.category, '方法')
  assert.deepEqual(page.applyContent(), [])
  const rest = page.scroll(1)
  assert.deepEqual(rest.map(event => event.data.depth), [75, 100])
  assert.equal(rest[0]?.data.type, '条目')
  assert.equal(rest[0]?.data.title, detail.title)
  assert.deepEqual(page.pagehide(2_500), {
    name: '页面停留',
    data: { path: '/entries?id=split-agents', seconds: 2, type: '条目', id: 'split-agents', title: detail.title, category: '方法', is_admin: false },
  })

  const list = createPageEngagement()
  list.enter('/knowledge', 0, true)
  assert.deepEqual(list.scroll(0.25), [{ name: '滚动深度', data: { path: '/knowledge', depth: 25, is_admin: false } }])
  assert.deepEqual(list.pagehide(2_000)?.data, { path: '/knowledge', seconds: 2, is_admin: false })

  const daily = createPageEngagement()
  daily.enter('/reports?id=daily-1', 0, true)
  daily.scroll(1)
  notePageContent('/reports?id=daily-1', null)
  const tiers = daily.applyContent()
  assert.deepEqual(tiers.map(event => event.data.depth), [25, 50, 75, 100])
  assert.equal('type' in tiers[0].data, false)
  assert.deepEqual(daily.pagehide(3_000)?.data, { path: '/reports?id=daily-1', seconds: 3, is_admin: false })
  resetPageContent()
})

test('page and content events take is_admin from isAdminFlag', () => {
  resetSearchClaims()
  assert.equal(contentOpen('条目', 'e1', { title: '标题', category: '方法' }, true)?.data.is_admin, true)
  assert.equal(contentOpen('条目', 'e1', null, 'true')?.data.is_admin, false)
  assert.equal(searchEvent('agent', { results: 2 }, true)?.data.is_admin, true)
  assert.equal(claimSearch('search', '仅管理员', { entries: 1, interviews: 0, qa: 0, knowledge: 0}, true)?.data.is_admin, true)
  assert.equal(claimSearch('search', '仅管理员', { entries: 1, interviews: 0, qa: 0, knowledge: 0}, false), null)
  const page = createPageEngagement()
  page.setAdmin(true)
  page.enter('/about', 0, true)
  assert.equal(page.scroll(0.25)[0]?.data.is_admin, true)
  page.setAdmin(1)
  assert.equal(page.pagehide(2_000)?.data.is_admin, false)
  resetSearchClaims()
})

test('search_rate_limited carries only the box location and is_admin, never the query (#684, #793)', () => {
  for (const location of SEARCH_BOX_LOCATIONS) {
    const event = searchRateLimitedEvent(location)
    assert.equal(event?.name, SEARCH_RATE_LIMITED)
    assert.deepEqual(event?.data, { location, is_admin: false })
    assert.deepEqual(searchRateLimitedEvent(location, true)?.data, { location, is_admin: true })
    assert.equal(searchRateLimitedEvent(location, 'true')?.data.is_admin, false)
    assert.equal('q' in (event?.data ?? {}), false)
  }
  assert.equal(searchRateLimitedEvent('search?q=合成词'), null)
  assert.equal(searchRateLimitedEvent('合成词'), null)
  assert.equal(searchRateLimitedEvent({ location: 'search', q: '合成词' }), null)
  const payload = searchRateLimitedEvent('search')
  assert.deepEqual(Object.keys(payload?.data ?? {}), ['location', 'is_admin'])
  assert.doesNotMatch(JSON.stringify(payload), /合成|agent|部署/)
})

test('detail pages, in-page search and page engagement are wired to these events', () => {
  const read = (name: string) => fs.readFileSync(path.join(import.meta.dirname, '../src/public', name), 'utf8')
  assert.match(read('BindPage.tsx'), /bindEvent\(boundBefore\.current, isBound, usageAdmin\(\)\)/, '#793: QQ绑定 carries is_admin')
  assert.match(read('search-limit.tsx'), /searchRateLimitedEvent\(location, usageAdmin\(\)\)/, '#793: search_rate_limited carries is_admin')
  assert.match(read('QaPage.tsx'), /claimSearch\(\s*'discussions'/)
  assert.match(read('SearchPage.tsx'), /claimSearch\(\s*'search'/)
  for (const [file, location] of [['SearchPage.tsx', 'search'], ['CommandPalette.tsx', 'header'], ['QaPage.tsx', 'discussions'], ['InterviewsPage.tsx', 'interviews'], ['LibraryPage.tsx', 'picks']]) {
    assert.match(read(file), new RegExp(`useSearchLimit\\([^)]*'${location}'`))
  }
  assert.match(read('SearchPage.tsx'), /visibleSearchGroups/)
  assert.match(read('EntryPage.tsx'), /category: eventTypeLabel/, '#905: the event value is fixed even though the chip label changed')
  assert.match(read('EntryPage.tsx'), /notePageContent/)
  assert.match(read('QaPage.tsx'), /category: '问答'/)
  assert.match(read('QaPage.tsx'), /notePageContent/)
  assert.match(read('InterviewsPage.tsx'), /notePageContent/)
  assert.match(read('ReportsPage.tsx'), /category: '周报'/)
  assert.match(read('ReportsPage.tsx'), /notePageContent/)
  assert.match(read('PublicSite.tsx'), /usePageAnalytics/)
  const engagement = read('page-analytics.ts')
  assert.match(engagement, /watchPageContent/)
  assert.match(engagement, /visibilitychange/)
  assert.match(engagement, /pagehide/)
})

test('onboarding and login events fire with the agreed fields and drop anything that could identify someone', () => {
  const seen: AnalyticsEvent[] = []
  const reporter = createReporter({ debug: false, umami: { track: (name, data) => seen.push({ name, data: data ?? {} }) } })
  const admin = true
  for (const step of ONBOARDING_STEPS) {
    for (const action of ONBOARDING_ACTIONS) reporter.event(onboardingStepEvent(step.step_name, action, admin))
  }
  reporter.event(onboardingDoneEvent(false))
  reporter.event(loginSuccessEvent('code', true, admin))
  reporter.event(loginSuccessEvent('link', false, false))
  for (const reason of LOGIN_FAIL_REASONS) reporter.event(loginFailEvent('code', reason, false))
  reporter.event(registerEvent(true, admin))
  reporter.event(loginCtaClickEvent('home_guide', admin))
  reporter.event(loginCtaClickEvent('home_guide', 'yes'))
  reporter.event(loginCtaClickEvent('header', false))
  reporter.event(loginCtaClickEvent('quota_exhausted', false))
  reporter.event(onboardingStepEvent('welcome', 'next', false))
  reporter.event(onboardingStepEvent('sign_up', 'view', false))
  reporter.event(onboardingStepEvent('reader@example.org', 'view', false))
  reporter.event(onboardingStepEvent('10001', 'view', false))
  reporter.event(loginSuccessEvent('email', true, false))
  reporter.event(loginSuccessEvent('code', 'true', false))
  reporter.event(loginFailEvent('link', 'code_wrong', false))
  reporter.event(loginFailEvent('code', '验证码错误或已过期 reader@example.org', false))
  reporter.event(loginFailEvent('code', '10001', false))
  reporter.event(registerEvent(false, admin))
  reporter.event(loginCtaClickEvent('entry_page', false))
  reporter.event(loginCtaClickEvent('/?next=reader@example.org', false))
  reporter.event(loginCtaClickEvent('10001', false))

  assert.deepEqual(seen.map(event => event.name), [
    ...ONBOARDING_STEPS.flatMap(step => ONBOARDING_ACTIONS.map(() => 'onboarding_step')),
    'onboarding_done',
    'login_success',
    'login_success',
    ...LOGIN_FAIL_REASONS.map(() => 'login_fail'),
    '注册',
    'login_cta_click',
    'login_cta_click',
    'login_cta_click',
    'login_cta_click',
  ])
  assert.deepEqual(ONBOARDING_STEPS.map(step => step.step), [1, 2, 3])
  assert.deepEqual(ONBOARDING_STEPS.map(step => step.step_name), ['welcome', 'first_question', 'bind_qq'])
  for (const [index, step] of ONBOARDING_STEPS.entries()) {
    for (const [actionIndex, action] of ONBOARDING_ACTIONS.entries()) {
      assert.deepEqual(seen[index * ONBOARDING_ACTIONS.length + actionIndex], {
        name: 'onboarding_step',
        data: { step: step.step, step_name: step.step_name, action, is_admin: true },
      })
    }
  }
  const done = seen.find(event => event.name === 'onboarding_done')
  assert.deepEqual(done, { name: 'onboarding_done', data: { is_admin: false } })
  assert.deepEqual(seen.filter(event => event.name === 'login_success'), [
    { name: 'login_success', data: { method: 'code', is_new_user: true, is_admin: true } },
    { name: 'login_success', data: { method: 'link', is_new_user: false, is_admin: false } },
  ])
  assert.deepEqual(seen.filter(event => event.name === 'login_fail'), LOGIN_FAIL_REASONS.map(reason => ({
    name: 'login_fail', data: { method: 'code', reason, is_admin: false },
  })))
  assert.deepEqual(seen.filter(event => event.name === '注册'), [
    { name: '注册', data: { is_admin: true } },
  ])
  assert.deepEqual(seen.filter(event => event.name === 'login_cta_click'), [
    { name: 'login_cta_click', data: { source: 'home_guide', is_admin: true } },
    { name: 'login_cta_click', data: { source: 'home_guide', is_admin: false } },
    { name: 'login_cta_click', data: { source: 'header', is_admin: false } },
    { name: 'login_cta_click', data: { source: 'quota_exhausted', is_admin: false } },
  ])
  const dumped = JSON.stringify(seen)
  assert.doesNotMatch(dumped, /@|reader|10001|验证码错误/)
  for (const event of seen) assert.equal(typeof event.data.is_admin, 'boolean')
})

test('the browser reports through umami only when debug is off and the collector exists', () => {
  const g = globalThis as typeof globalThis & { document?: { querySelector(sel: string): null }; umami?: UmamiClient; fetch?: typeof fetch }
  const previous = { document: g.document, umami: g.umami, fetch: g.fetch }
  const seen: AnalyticsEvent[] = []
  g.document = { querySelector: () => null }
  g.umami = { track: (name, data) => seen.push({ name, data: data ?? {} }), identify(id) { seen.push({ name: 'identify', data: { id } }) } }
  g.fetch = () => { throw new Error('network') }
  try {
    report(contentOpen('周报', 'w1'))
    reportIdentify(ID)
    reportIdentify('not-an-id')
    assert.deepEqual(seen, [
      { name: '内容详情页打开', data: { type: '周报', id: 'w1', is_admin: false } },
      { name: 'identify', data: { id: ID } },
    ])
    g.umami = undefined
    assert.doesNotThrow(() => report(registerEvent(true)))
  } finally {
    g.document = previous.document
    g.umami = previous.umami
    g.fetch = previous.fetch
  }
})

test('nothing from /admin is sent: umamiBeforeSend returns false (#793)', () => {
  for (const url of ['/admin', '/admin/', '/admin?tab=review', '/admin#x', '/admin/entries', 'https://site.example/admin', 'https://site.example/admin/topics?q=1']) {
    assert.equal(isAdminPath(url), true, url)
    assert.equal(umamiBeforeSend('pageview', { url, referrer: '/' }), false, url)
    assert.equal(umamiBeforeSend('event', { url, name: '页面停留', data: { path: '/admin', seconds: 3 } }), false, url)
  }
  for (const url of ['/', '/administrator', '/admins', '/about', '/search?q=/admin', 'https://site.example/topics/admin', '/login?next=%2Fadmin']) {
    assert.equal(isAdminPath(url), false, url)
    assert.notEqual(umamiBeforeSend('pageview', { url, referrer: '/' }), false, url)
  }
  const fromAdmin = umamiBeforeSend('pageview', { url: '/', referrer: '/admin?tab=review' }) as { referrer?: unknown }
  assert.equal(fromAdmin.referrer, '/admin', 'a public page opened from the admin is still sent; only the page itself decides')
})

test('a pageview keeps valid utm_source, utm_medium and utm_campaign, in that order (#792)', () => {
  assert.equal(pageviewReportUrl('/?utm_source=chatgpt.com&token=x#y'), '/?utm_source=chatgpt.com')
  assert.equal(pageviewReportUrl('https://site.example/qa/abc12345?utm_campaign=launch_1&utm_medium=referral&utm_source=chatgpt.com&q=10001'),
    'https://site.example/qa/abc12345?utm_source=chatgpt.com&utm_medium=referral&utm_campaign=launch_1')
  assert.equal(pageviewReportUrl('/search?q=agent&utm_source=perplexity'), '/search?utm_source=perplexity')
  for (const bad of ['a b', 'reader@example.org', '中文', 'x'.repeat(65), '', 'a%2Fb', 'a+b', '%E0%A4%A']) {
    assert.equal(pageviewReportUrl(`/?utm_source=${bad}&utm_medium=seo`), '/?utm_medium=seo', bad)
  }
  assert.equal(pageviewReportUrl(`/?utm_source=${'x'.repeat(64)}`), `/?utm_source=${'x'.repeat(64)}`)
  assert.equal(pageviewReportUrl('/?utm_source=a.b-c_d'), '/?utm_source=a.b-c_d')
  assert.equal(pageviewReportUrl('/?utm_source=chat%67pt'), '/?utm_source=chatgpt', 'a percent-encoded safe value is decoded')
  assert.equal(pageviewReportUrl('/?UTM_SOURCE=chatgpt&utm_term=x&utm_content=y&utm_id=1'), '/', 'only the three lower-case keys')
  assert.equal(pageviewReportUrl('/?utm_source=bad value&utm_source=good'), '/?utm_source=good', 'first valid value wins')
  assert.equal(pageviewReportUrl('/?utm_source=one&utm_source=two'), '/?utm_source=one')
  assert.equal(pageviewReportUrl('/login?next=%2F&token=abc#token=abc'), '/login')
  assert.equal(pageviewReportUrl('/about#utm_source=x'), '/about', 'the hash is never read')
  assert.equal(pageviewReportUrl(''), '')

  const sent = umamiBeforeSend('event', { url: '/?utm_source=chatgpt.com&token=x#y', referrer: 'https://chatgpt.com/?utm_source=x&q=1' }) as { url: string; referrer: string }
  assert.equal(sent.url, '/?utm_source=chatgpt.com', 'a pageview (no name) keeps utm')
  assert.equal(sent.referrer, 'https://chatgpt.com/', 'the referrer still loses its whole query')
  const event = umamiBeforeSend('event', { url: '/?utm_source=chatgpt.com', name: '页面停留', data: { path: '/entries?id=e1&utm_source=chatgpt.com', seconds: 2 } }) as { url: string; data: { path: string } }
  assert.equal(event.url, '/', 'a custom event still loses the query')
  assert.equal(event.data.path, '/entries', 'data.path still loses the query')
  assert.equal(umamiBeforeSend('event', { url: '/admin?utm_source=chatgpt.com' }), false, '/admin is still not sent')
})

test('umami pageviews and events drop #token= and ?token= before they are sent (#474)', () => {
  const token = 'Ab3_-'.repeat(9)
  const code = '654321'
  assert.equal(analyticsReportUrl(`https://site.example/login#token=${token}`), 'https://site.example/login')
  assert.equal(analyticsReportUrl(`https://site.example/login?token=${token}`), 'https://site.example/login')
  assert.equal(analyticsReportUrl(`https://site.example/login?next=%2Fhome&token=${token}#token=${token}`), 'https://site.example/login')
  assert.equal(analyticsReportUrl(`/login?token=${token}#token=${token}`), '/login')
  assert.equal(analyticsReportUrl(`/login?Token=${token}&code=${code}`), '/login')
  assert.equal(analyticsReportUrl(`https://site.example/entries?id=split-agents&code=${code}`), 'https://site.example/entries')
  assert.equal(analyticsReportUrl('https://site.example/search?q=agent'), 'https://site.example/search')
  assert.equal(analyticsReportUrl('https://site.example/search?q=token#results'), 'https://site.example/search')
  assert.equal(analyticsReportUrl('/about#privacy'), '/about')

  const reported = umamiBeforeSend('event', {
    website: '11111111-2222-4333-8444-555555555555',
    url: `https://site.example/login#token=${token}`,
    referrer: `/login?token=${token}`,
    name: '页面停留',
    data: { path: `/login?next=%2Fhome&token=${token}`, seconds: 4, q: 'token' },
  })
  assert.equal(reported.url, 'https://site.example/login')
  assert.equal(reported.referrer, '/login')
  assert.equal(reported.data.path, '/login')
  assert.equal(reported.data.q, 'token')
  assert.doesNotMatch(JSON.stringify(reported), new RegExp(token))
  assert.equal(umamiBeforeSend('event', null), null)
  assert.equal(umamiBeforeSend('event', { url: 'https://site.example/entries?id=e1' }).url, 'https://site.example/entries')

  const host: Record<string, unknown> = {}
  installUmamiBeforeSend(host)
  assert.equal(host[UMAMI_BEFORE_SEND], umamiBeforeSend)
  const gateway = fs.readFileSync(path.join(import.meta.dirname, '../../gateway/lib/umami.js'), 'utf8')
  assert.match(gateway, new RegExp(`data-before-send="\\$\\{UMAMI_BEFORE_SEND\\}"`))
  assert.match(gateway, /qqbotBeforeUmamiSend/)
  assert.match(fs.readFileSync(path.join(import.meta.dirname, '../src/main.tsx'), 'utf8'), /installUmamiBeforeSend\(\)/)
})

test('every reported page path drops its query and hash in the one send hook (#542)', () => {
  const cases: Array<[string, string]> = [
    ['/login?next=%2F', '/login'],
    ['/login?next=%2F#done', '/login'],
    ['/?view=qa&id=sample-qa', '/'],
    ['/?view=qa&id=sample-qa#section', '/'],
    ['/index.html?view=reports&id=weekly-1', '/index.html'],
    ['/entries?id=split-agents', '/entries'],
    ['/search?q=agent', '/search'],
    ['/search?q=agent#results', '/search'],
    ['/discussions?q=agent&page=2', '/discussions'],
    ['/about', '/about'],
    ['/about#privacy', '/about'],
    ['/knowledge/', '/knowledge/'],
    ['/', '/'],
    ['', ''],
    ['/login?', '/login'],
    ['/login#', '/login'],
    ['/files/a%20b?x=1', '/files/a%20b'],
    ['?view=qa&id=sample-qa', ''],
    ['#section', ''],
    ['https://site.example/login?next=%2F', 'https://site.example/login'],
    ['https://site.example/login?next=%2Fhome#token', 'https://site.example/login'],
    ['https://site.example:8443/reports?id=weekly-1', 'https://site.example:8443/reports'],
    ['https://site.example/?view=qa&id=sample-qa#top', 'https://site.example/'],
    ['https://site.example/login#token', 'https://site.example/login'],
    ['https://site.example', 'https://site.example'],
    ['https://[::1]:8443/login?next=%2F', 'https://[::1]:8443/login'],
    ['/login?next=%2F&mail=person%40example.com&qq=10001', '/login'],
  ]
  for (const [input, expected] of cases) assert.equal(analyticsReportUrl(input), expected, input)
  assert.doesNotMatch(analyticsReportUrl('/login?next=%2F&mail=person%40example.com&qq=10001'), /@|10001|person/)

  const page = createPageEngagement()
  page.enter('/?view=qa&id=sample-qa', 0, true)
  const left = page.enter('/about', 1_500, true)
  assert.equal(left?.data.path, '/?view=qa&id=sample-qa', 'dwell still keys off the full address')
  const dwell = umamiBeforeSend('event', { url: '/?view=qa&id=sample-qa#section', referrer: '/login?next=%2F', name: left?.name, data: left?.data })
  assert.equal(dwell.url, '/')
  assert.equal(dwell.referrer, '/login')
  assert.equal(dwell.data.path, '/')
  assert.equal(dwell.data.seconds, 1)

  const question = '登录后是 /login?next=%2F 还是 /?view=qa&id=sample'
  const ask = askEvent('访客', question, { retrieved: 2, threadId: 'thread-1', messageId: 'msg-1' })
  assert.ok(ask)
  const original = {
    website: '11111111-2222-4333-8444-555555555555',
    url: '/?view=qa&id=sample-qa&qq=10001#top',
    referrer: 'https://site.example/login?next=%2F&mail=person%40example.com',
    name: ask.name,
    data: { ...ask.data },
  }
  const sent = umamiBeforeSend('event', original)
  assert.equal(sent.url, '/')
  assert.equal(sent.referrer, 'https://site.example/login')
  assert.equal(sent.data.q, question)
  assert.deepEqual(sent.data, ask.data)
  assert.equal(original.data.q, question)
  assert.equal(original.url, '/?view=qa&id=sample-qa&qq=10001#top')
  assert.equal(sent.website, original.website)
  assert.doesNotMatch(JSON.stringify({ url: sent.url, referrer: sent.referrer, data: sent.data }), /10001|person%40|@example/)

  const pageview = umamiBeforeSend('pageview', { url: 'https://site.example/search?q=agent#results', referrer: '/entries?id=split-agents' })
  assert.equal(pageview.url, 'https://site.example/search')
  assert.equal(pageview.referrer, '/entries')
  assert.equal(umamiBeforeSend('event', { data: ['/?view=qa&id=sample-qa'] }).data[0], '/?view=qa&id=sample-qa')
  assert.equal(umamiBeforeSend('event', { data: { path: 1, q: question } }).data.q, question)
})

test('nav_click only reports the listed destinations on drawer or sidebar (#494)', () => {
  const seen: AnalyticsEvent[] = []
  const reporter = createReporter({ debug: false, umami: { track: (name, data) => seen.push({ name, data: data ?? {} }) } })
  for (const item of NAV_CLICK_ITEMS) {
    for (const surface of NAV_CLICK_SURFACES) reporter.event(navClickEvent(item, surface))
  }
  for (const item of ['资料库', '关于这个群', '控制台', '更多', '趋势', '问答 ', '', 'reader@example.org', '10001']) {
    reporter.event(navClickEvent(item, 'drawer'))
    reporter.event(navClickEvent(item, 'sidebar'))
  }
  reporter.event(navClickEvent('精华', 'top'))
  reporter.event(navClickEvent('精华', 'header'))
  reporter.event(navClickEvent('精华', ''))
  assert.equal(seen.length, NAV_CLICK_ITEMS.length * NAV_CLICK_SURFACES.length)
  assert.deepEqual(seen.map(event => event.data.item), NAV_CLICK_ITEMS.flatMap(item => NAV_CLICK_SURFACES.map(() => item)))
  for (const event of seen) {
    assert.equal(event.name, 'nav_click')
    assert.deepEqual(Object.keys(event.data), ['item', 'surface', 'is_admin'])
    assert.equal(event.data.is_admin, false)
    assert.ok(event.data.surface === 'drawer' || event.data.surface === 'sidebar')
  }
  assert.equal(navClickEvent('精华', 'drawer', true)?.data.is_admin, true)
  assert.equal(navClickEvent('精华', 'sidebar', 'yes')?.data.is_admin, false)
  const packed = JSON.stringify(seen)
  assert.equal(packed.includes('@'), false)
  assert.equal(packed.includes('10001'), false)
})
