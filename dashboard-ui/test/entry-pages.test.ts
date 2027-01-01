/** Offline tests for the entry, topic, picks and search pages built on the #218 API (#223). */
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseRoute, entryHref, entryCanonicalReplace, entryPermalinkId, topicHref, topicPageHref, searchHref, publicNav, navLabelFor, entriesListQuery, libraryFilters, libraryHref, librarySearchText } from '../src/public/route.ts'
import { asOfLabel, entryCard, pickWeeks, statLine, stepNo, sourceNote, beijingDay, hotTopicNote, entrySourcesQuery, entriesBySource, reportItemEntries, questionSearch, interviewCount } from '../src/public/entries.ts'
import { ENTRY_TYPE_LABEL, ENTRY_TYPE_ORDER, chipClass, typeLabel } from '../src/site-presets.ts'
import type { PublicEntry } from '../src/types.ts'

const entry = (over: Partial<PublicEntry> = {}): PublicEntry => ({
  id: 'e1', title: '什么时候该用多 agent？', conclusion: '能不上就别上。只有三种情况值得拆。', points: ['成本'], type: 'method',
  discussion: null, topic: { id: 'agent-engineering', name: 'Agent 工程' }, step: 1, stepName: '设计',
  asOf: '2026-09-13', mayExpire: false, featured: true, sourceIds: ['a'.repeat(24)], relatedIds: [],
  createdAt: '2026-09-13T11:26:00Z', updatedAt: '2026-09-30T02:00:00Z', ...over,
})

test('route (#794): one answer lives at /a/<id>-<slug>; links use the API path, else /a/<id>', () => {
  const id = '0f1e2d3c-4b5a-4968-8776-655443322110'
  const path = `/a/${id}-rag-${encodeURIComponent('切块')}`
  assert.deepEqual(parseRoute(path, ''), { page: 'entry', id })
  assert.deepEqual(parseRoute(`/a/${id.toUpperCase()}`, ''), { page: 'entry', id })
  assert.deepEqual(parseRoute('/a/split-agents', ''), { page: 'entry', id: 'split-agents' })
  assert.equal(parseRoute('/a/x/y', '').page, 'notfound')
  assert.equal(entryPermalinkId(path), id)
  assert.equal(entryHref(id, path), path)
  assert.equal(entryHref(id), `/a/${id}`)
  assert.equal(entryHref(id, '/entries?id=x'), `/a/${id}`, 'only a canonical path is used')
  assert.equal(entryHref('other', path), '/a/other', 'a path for another answer is not used')
  assert.equal(entryHref(), '/entries')
  assert.equal(entryCanonicalReplace(`/entries?id=${id}`, path, id), path)
  assert.equal(entryCanonicalReplace(`/a/${id}`, path, id), path)
  assert.equal(entryCanonicalReplace(path, path, id), undefined)
  assert.equal(entryCanonicalReplace(`/entries?id=${id}&topic=rag`, path, id), undefined)
  assert.equal(entryCanonicalReplace(`/a/${id}`, undefined, id), undefined)
})

test('route: the knowledge base, entries and search; old 精选 links land in the knowledge base, 话题 is its own page', () => {
  const cases: [string, string, string, string][] = [
    ['/entries', '', 'library', ''],
    ['/entries', '?topic=agent-engineering', 'library', ''],
    ['/entries', '?id=knowledge-k1', 'entry', 'knowledge-k1'],
    ['/picks', '?type=discussion', 'library', ''],
    ['/topics', '', 'topics', ''],
    ['/topics', '?id=agent-engineering', 'topics', 'agent-engineering'],
    ['/search', '?q=上下文', 'search', ''],
  ]
  for (const [path, search, page, id] of cases) assert.deepEqual(parseRoute(path, search), { page, id }, `${path}${search}`)
  assert.equal(entryHref('e 1'), '/entries?id=e%201')
  assert.equal(topicHref('coding-tools'), '/entries?topic=coding-tools')
  assert.equal(topicHref(), '/entries')
  // Filters of the knowledge base, including the ones carried by old links.
  assert.deepEqual(libraryFilters('/entries', '?topic=coding-tools&type=method'), { topic: 'coding-tools', type: 'method', q: '' })
  assert.deepEqual(libraryFilters('/topics', '?id=agent-engineering'), { topic: '', type: '', q: '' })
  assert.deepEqual(parseRoute('/topics/agent-engineering', ''), { page: 'topics', id: 'agent-engineering' })
  assert.deepEqual(parseRoute('/topics/agent-engineering/memory', ''), { page: 'topics', id: 'agent-engineering', sub: 'memory' })
  assert.equal(parseRoute('/topics/Bad', '').page, 'notfound')
  assert.equal(parseRoute('/topics/a/b/c', '').page, 'notfound')
  assert.equal(topicPageHref('agent-engineering', 'memory'), '/topics/agent-engineering/memory')
  assert.deepEqual(libraryFilters('/picks', '?type=discussion'), { topic: '', type: 'discussion', q: '' })
  assert.deepEqual(libraryFilters('/entries', '?type=nope&topic=Bad Id'), { topic: '', type: '', q: '' })
  assert.equal(libraryHref({ topic: 'coding-tools', type: '', q: '' }), '/entries?topic=coding-tools')
  assert.equal(libraryHref({ topic: '', type: '', q: '' }), '/entries')
  assert.equal(searchHref('上下文 & RAG'), '/search?q=%E4%B8%8A%E4%B8%8B%E6%96%87+%26+RAG')
  assert.equal(searchHref(''), '/search')
})

test('library search: a URL with q filters the list, and a URL without q does not (#595)', () => {
  assert.equal(librarySearchText('  RAG  '), 'RAG')
  assert.equal(librarySearchText('   '), '')
  assert.equal([...librarySearchText('长'.repeat(200))].length, 120)
  assert.deepEqual(libraryFilters('/entries', '?q=RAG'), { topic: '', type: '', q: 'RAG' })
  assert.deepEqual(libraryFilters('/entries', '?q=%E9%9D%A2%E8%AF%95&type=method'), { topic: '', type: 'method', q: '面试' })
  assert.deepEqual(libraryFilters('/entries', '?q=%20%20'), { topic: '', type: '', q: '' })
  assert.deepEqual(libraryFilters('/entries', ''), { topic: '', type: '', q: '' })
  assert.deepEqual(libraryFilters('/entries', '?topic=coding-tools'), { topic: 'coding-tools', type: '', q: '' })
  const shared = libraryHref({ topic: '', type: '', q: 'Agent' })
  assert.equal(shared, '/entries?q=Agent')
  assert.equal(libraryFilters('/entries', shared.slice('/entries'.length)).q, 'Agent')
  assert.equal(libraryHref({ topic: 'coding-tools', type: 'method', q: 'Go' }), '/entries?topic=coding-tools&type=method&q=Go')
  assert.equal(libraryHref({ topic: 'career', type: '', q: '面试' }), '/entries?topic=career&q=%E9%9D%A2%E8%AF%95')
  assert.equal(entriesListQuery({ topic: '', type: '', q: 'RAG' }, 1, 24), 'page=1&pageSize=24&q=RAG')
  assert.equal(entriesListQuery({ topic: 'agent-engineering', type: 'method', q: 'Agent' }, 1, 24), 'page=1&pageSize=24&type=method&topic=agent-engineering&q=Agent')
  const plain = entriesListQuery({ topic: '', type: '', q: '' }, 1, 24)
  assert.equal(plain, 'page=1&pageSize=24')
  assert.equal(new URLSearchParams(plain).has('q'), false)
  assert.equal(new URLSearchParams(entriesListQuery({ topic: 'career', type: '', q: '' }, 2, 24)).has('q'), false)
})

test('nav: one visitor nav; answers and topics sit under 知识库', () => {
  assert.equal(publicNav.length, 0, 'no entries-live argument')
  assert.deepEqual(publicNav().map(l => l.label), ['工作台', '知识库', '关于'])
  for (const link of publicNav()) assert.notEqual(parseRoute(link.href, '').page, 'notfound', link.href)
  for (const page of ['topics', 'library', 'entry'] as const) assert.equal(navLabelFor(page), '知识库', page)
})

test('types: every backend entry type has a label and its own tint', () => {
  assert.deepEqual(ENTRY_TYPE_ORDER, ['method', 'concept', 'comparison', 'link', 'career', 'industry', 'discussion'])
  assert.deepEqual(ENTRY_TYPE_ORDER.map(t => ENTRY_TYPE_LABEL[t]), ['方法', '概念', '选型', '解读', '求职', '公司行业', '观点对比'])
  assert.equal(ENTRY_TYPE_LABEL.discussion, '观点对比', '#905: 群友讨论 only means a raw standalone message')
  assert.equal(new Set(ENTRY_TYPE_ORDER.map(chipClass)).size, ENTRY_TYPE_ORDER.length)
  assert.equal(chipClass('unknown'), 'bg-muted')
  assert.equal(typeLabel('unknown'), '答案')
})

test('entries: card fields come from the public DTO', () => {
  const now = new Date('2026-11-02T08:00:00Z')
  assert.deepEqual(entryCard(entry(), now), { href: '/a/e1', type: 'method', label: '方法', date: '09-13', stale: false, title: '什么时候该用多 agent？', gist: '能不上就别上。只有三种情况值得拆。', topic: 'Agent 工程' })
  assert.equal(entryCard(entry(), new Date('2027-01-02T08:00:00Z')).date, '2026-09-13')
  const loose = entryCard(entry({ topic: null, step: null, stepName: null, mayExpire: true, conclusion: '长'.repeat(200) }), now)
  assert.equal(loose.topic, null)
  assert.equal(loose.stale, true)
  assert.equal([...loose.gist].length, 91)
})

test('entries: picks are grouped by Beijing week, newest first, labelled by the Monday', () => {
  const weeks = pickWeeks([
    entry({ id: 'a', updatedAt: '2026-09-30T02:00:00Z' }),
    entry({ id: 'b', updatedAt: '2026-09-27T16:30:00Z' }), // Monday 09-28 00:30 in Beijing
    entry({ id: 'c', updatedAt: '2026-09-24T02:00:00Z' }),
    entry({ id: 'd', updatedAt: '2026-08-31T02:00:00Z' }),
  ])
  assert.deepEqual(weeks.map(w => [w.name, w.range, w.items.map(e => e.id).join('')]), [
    ['9 月第 5 周', '09-28 – 10-04', 'ab'],
    ['9 月第 4 周', '09-21 – 09-27', 'c'],
    ['8 月第 6 周', '08-31 – 09-06', 'd'],
  ])
  assert.equal(beijingDay('2026-09-27T16:30:00Z'), '2026-09-28')
  assert.equal(beijingDay('2026-09-27T15:30:00Z'), '2026-09-27')
})

test('entries: 信息截至 shows the year once it is not this year (break-ui)', () => {
  const now = new Date('2026-11-02T08:00:00Z')
  assert.equal(asOfLabel('2026-10-28', now), '10-28')
  assert.equal(asOfLabel('2025-11-20', now), '2025-11-20', 'last November must not read as a day still ahead this year')
})

test('entries: home stat line leaves zero counts out (break-ui)', () => {
  assert.deepEqual(statLine(undefined), [])
  assert.deepEqual(statLine({ total: 0, newThisWeek: 0, updatedThisWeek: 0, hotTopics: [] }), [])
  assert.deepEqual(statLine({ total: 12846, newThisWeek: 0, updatedThisWeek: 1, hotTopics: [] }), ['12,846 条答案', '本周更新 1'])
  assert.deepEqual(statLine({ total: 10, newThisWeek: 2, updatedThisWeek: 3, hotTopics: [] }), ['10 条答案', '本周新增 2', '本周更新 3'])
})

test('entries: small labels', () => {
  assert.equal(stepNo(0), '01')
  assert.equal(stepNo(11), '12')
  assert.equal(sourceNote(1), '整理自 1 次提问')
  assert.equal(sourceNote(3), '整理自 3 次提问')
  // break-ui: 「整理自 0 次提问 · 原回答已保留」 contradicted itself.
  assert.equal(sourceNote(0), '')
  assert.equal(hotTopicNote([]), '')
  assert.equal(hotTopicNote([{ id: 'a', name: 'Agent 工程', count: 3 }, { id: 'b', name: '求职与学习', count: 1 }]), '本周最热：Agent 工程、求职与学习')
})

test('Q&A pages look up the entries citing them', () => {
  assert.equal(entrySourcesQuery([]), null)
  const url = new URL(entrySourcesQuery(['c1', 'c2'])!, 'http://x')
  assert.deepEqual([url.pathname, url.searchParams.get('source'), url.searchParams.get('pageSize')], ['/api/public/entries', 'c1,c2', '50'])
  assert.equal(new URL(entrySourcesQuery(Array.from({ length: 60 }, (_, i) => `c${i}`))!, 'http://x').searchParams.get('source')!.split(',').length, 50, 'the API takes at most 50')
  const a = entry({ id: 'a', sourceIds: ['c1'] }), b = entry({ id: 'b', sourceIds: ['c1', 'c2'] })
  const by = entriesBySource([a, b], ['c1', 'c2', 'c3'])
  assert.deepEqual([...by].map(([k, v]) => [k, v.map(e => e.id)]), [['c1', ['a', 'b']], ['c2', ['b']]])
})

test('report items list the entries their Q&A became, without repeating the one the item already opens (#224)', () => {
  const a = entry({ id: 'a', sourceIds: ['c1'] }), b = entry({ id: 'b', sourceIds: ['c1', 'c2'] })
  const items = [
    { sourceId: 'c1', discussionUrl: 'https://site.example.test/entries?id=a' },
    { sourceId: 'c2', discussionUrl: 'https://site.example.test/?view=qa&id=c2' },
    { sourceId: 'c3', discussionUrl: 'not a url' },
  ]
  assert.deepEqual([...reportItemEntries(items, [a, b])].map(([k, v]) => [k, v.map(e => e.id)]), [['c1', ['b']], ['c2', ['b']]])
  assert.equal(reportItemEntries(items, []).size, 0)
})

test('recurring interview questions: search text and count', () => {
  assert.equal(questionSearch('  Redis 持久化有哪几种  '), 'Redis 持久化有哪几种')
  assert.equal([...questionSearch('题'.repeat(200))].length, 120, 'the search box takes at most 120')
  assert.equal(interviewCount(3), '3 篇面经')
})
