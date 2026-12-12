/** Topic folder events (#534): allowlist, fields, and the clicks that send them. */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { contentOpen, dwellEvent, navClickEvent, scrollDepthEvent } from '../src/public/analytics.ts'
import * as topics from '../src/public/topic-analytics.ts'
import {
  TOPIC_ITEM_KINDS, TOPIC_LIST_LAYOUTS, TOPIC_LIST_SOURCES, TOPIC_OPEN_FROM, isTopicListHref, rememberTopicCatalog,
  rememberTopicCatalogFromUrl, resetTopicAllowlist, topicEventFromTrack, topicItemOpenEvent, topicItemTrack,
  topicListViewEvent, topicListViewForHref, topicOpenEvent, topicOpenTrack,
} from '../src/public/topic-analytics.ts'

const CATALOG = {
  items: [
    { id: 'agent-engineering', slug: 'agent-engineering', name: 'Agent 工程', steps: [{ index: 0, name: '记忆', slug: 'memory' }, { index: 1, name: '工具' }] },
    { id: 'models', slug: 'models', name: '大模型', steps: [] },
    { slug: 'not a slug' },
    { id: 'skipped' },
  ],
}

const fieldsOk = (event: { data: Record<string, unknown> } | null) => {
  assert.ok(event)
  assert.ok(Object.keys(event.data).length <= 7)
  assert.equal(typeof event.data.is_admin, 'boolean')
  const dumped = JSON.stringify(event.data)
  assert.equal(dumped.includes('@'), false)
  assert.equal(/\d{5,}/.test(dumped), false)
}

test('the public topic list is the top-level slug allowlist', () => {
  resetTopicAllowlist()
  assert.equal(rememberTopicCatalog({ items: [{ id: 'agent-engineering', name: 'Agent 工程' }] }), false)
  assert.equal(topicOpenEvent({ topic: 'agent-engineering', from: 'home_hot' }), null, 'an id without slug is not on the list')
  assert.equal(rememberTopicCatalogFromUrl('/api/public/topics?id=agent-engineering', CATALOG), false)
  assert.equal(topicOpenEvent({ topic: 'agent-engineering', from: 'home_hot' }), null, 'a detail response does not replace the list')
  assert.equal(rememberTopicCatalogFromUrl('/api/public/topics', CATALOG), true)
  assert.equal(rememberTopicCatalog(CATALOG), true)
  assert.equal(topicOpenEvent({ topic: 'memory', from: 'home_hot' }), null, 'a subfolder slug is not a topic')
  assert.equal(topicOpenEvent({ topic: 'skipped', from: 'home_hot' }), null)
  assert.equal(topicOpenEvent({ topic: 'not a slug', from: 'home_hot' }), null)
})

test('topic_list_view uses source and layout, and only a /topics link without id', () => {
  resetTopicAllowlist()
  assert.equal(isTopicListHref('/topics'), true)
  assert.equal(isTopicListHref('/topics/'), true)
  assert.equal(isTopicListHref('https://site.example/topics?filter=picks'), true)
  assert.equal(isTopicListHref('/topics?id=agent-engineering'), false)
  assert.equal(isTopicListHref('/topics/agent-engineering'), false)
  assert.equal(isTopicListHref('/entries?topic=agent-engineering'), false)
  for (const source of TOPIC_LIST_SOURCES) {
    for (const layout of TOPIC_LIST_LAYOUTS) fieldsOk(topicListViewEvent(source, layout, true))
  }
  assert.deepEqual(topicListViewEvent('nav', 'mobile', true), { name: 'topic_list_view', data: { source: 'nav', layout: 'mobile', is_admin: true } })
  assert.equal(topicListViewEvent('导航', 'desktop', false), null)
  assert.equal(topicListViewEvent('home', 'phone', false), null)
  assert.equal(topicListViewEvent('reader@example.org', 'desktop', false), null)
  assert.deepEqual(topicListViewForHref('/topics', 'desktop', false), { name: 'topic_list_view', data: { source: 'nav', layout: 'desktop', is_admin: false } })
  assert.equal(topicListViewForHref('/knowledge', 'desktop', true), null)
  assert.equal(topicListViewForHref('/topics?id=models', 'mobile', false), null)
  assert.equal(topicListViewEvent('nav', 'desktop', 'yes')?.data.is_admin, false)
  for (const dropped of ['home', 'qa_page', 'direct']) assert.equal(topicListViewEvent(dropped, 'desktop'), null, `${dropped} was dropped in #793`)
  assert.deepEqual([...TOPIC_LIST_SOURCES], ['nav'])
})

test('opening and items stay inside the allowlist', () => {
  resetTopicAllowlist()
  rememberTopicCatalog(CATALOG)
  assert.deepEqual(topicOpenEvent({ topic: 'agent-engineering', sub: '', from: 'home_hot' }, false), {
    name: 'topic_open', data: { topic: 'agent-engineering', from: 'home_hot', is_admin: false },
  })
  assert.equal('sub' in (topicOpenEvent({ topic: 'models', from: 'qa_card' })?.data ?? {}), false)
  assert.deepEqual(topicOpenEvent({ topic: 'agent-engineering', sub: 'memory', from: 'topic_list' }), {
    name: 'topic_open', data: { topic: 'agent-engineering', from: 'topic_list', is_admin: false, sub: 'memory' },
  })
  assert.equal(topicOpenEvent({ topic: 'agent-engineering', sub: 'tools', from: 'topic_list' }), null)
  assert.equal(topicOpenEvent({ topic: 'agent-engineering', sub: 'memory', from: '首页' }), null)
  for (const from of TOPIC_OPEN_FROM) assert.equal(topicOpenEvent({ topic: 'models', from })?.data.from, from)
  assert.equal(topicOpenEvent({ topic: 'models', from: 'direct' }), null, 'direct was dropped in #793: nothing sends it')

  for (const kind of TOPIC_ITEM_KINDS) {
    assert.equal(topicItemOpenEvent({ topic: 'models', kind, isPick: false, rank: 1 })?.data.kind, kind)
  }
  assert.deepEqual(topicItemOpenEvent({ topic: 'models', kind: '问答', isPick: 'true', rank: '4', title: '怎么部署', category: '问答' }, true), {
    name: 'topic_item_open', data: { topic: 'models', kind: '问答', is_pick: true, title: '怎么部署', category: '问答', rank: 4, is_admin: true },
  })
  assert.equal('isPick' in (topicItemOpenEvent({ topic: 'models', kind: '问答', isPick: false, rank: 1 })?.data ?? {}), false)
  assert.equal(topicItemOpenEvent({ topic: 'models', kind: '问答', isPick: 'yes', rank: 1 }), null)
  assert.equal(topicItemOpenEvent({ topic: 'models', kind: '答案', isPick: false, rank: 1 }), null, 'the shown label is not the event value')
  assert.equal(topicItemOpenEvent({ topic: 'models', kind: '条目', isPick: true, rank: 1 })?.data.kind, '条目', '#905: a folder row is an answer')
  assert.equal(topicItemOpenEvent({ topic: 'models', kind: '问答', isPick: false, rank: 0 }), null)
  const titled = topicItemOpenEvent({ topic: 'models', kind: '精华', isPick: false, rank: 1, title: 'reader@example.org', category: '10001' })
  assert.equal(titled?.data.title, undefined)
  assert.equal(titled?.data.category, undefined)
  fieldsOk(titled)
})

test('filter, chip and admin reassignment are gone, and no event names a person (#793)', () => {
  for (const name of ['topicFilterEvent', 'topicChipClickEvent', 'adminTopicReassignEvent', 'TOPIC_FILTERS', 'TOPIC_REASSIGN_MODES', 'TOPIC_UNASSIGNED']) {
    assert.equal(name in topics, false, name)
  }
  resetTopicAllowlist()
  rememberTopicCatalog(CATALOG)
  for (const track of ['list', 'filter', 'chip', 'reassign']) assert.equal(topicEventFromTrack({ track, topic: 'models' }), null, track)
  const dumped = JSON.stringify([
    topicListViewEvent('nav', 'desktop'),
    topicOpenEvent({ topic: 'models', from: 'home_hot' }),
    topicItemOpenEvent({ topic: 'models', kind: '精华', isPick: true, rank: 1, title: '拆分', category: '方法' }),
  ])
  assert.equal(dumped.includes('@'), false)
  assert.equal(dumped.includes('10001'), false)
  assert.equal(dumped.includes('token'), false)
})

test('only a content open carries a topic slug, and no event has more than seven fields', () => {
  resetTopicAllowlist()
  const detail = { title: '拆分', category: '方法', topic: 'models' }
  const page = { type: '条目' as const, id: 'e1', title: '拆分', category: '方法' }
  assert.equal(contentOpen('条目', 'e1', detail)?.data.topic, undefined)
  rememberTopicCatalog(CATALOG)
  const opened = contentOpen('条目', 'e1', detail)
  assert.equal(opened?.data.topic, 'models')
  assert.ok(opened && Object.keys(opened.data).length <= 7)
  assert.equal(contentOpen('条目', 'e1', { ...detail, topic: 'memory' })?.data.topic, undefined)
  const dwell = dwellEvent('/entries?id=e1', 2000, page)
  const scroll = scrollDepthEvent('/entries?id=e1', 25, page)
  assert.equal('topic' in (dwell?.data ?? {}), false)
  assert.equal('topic' in (scroll?.data ?? {}), false)
  assert.ok(dwell && Object.keys(dwell.data).length <= 7)
  assert.ok(scroll && Object.keys(scroll.data).length <= 7)
  for (const event of [
    topicListViewEvent('nav', 'desktop', true),
    topicOpenEvent({ topic: 'agent-engineering', sub: 'memory', from: 'topic_list' }, true),
    topicItemOpenEvent({ topic: 'models', kind: '精华', isPick: true, rank: 1, title: '拆分', category: '方法' }, true),
    navClickEvent('话题', 'sidebar', true),
  ]) fieldsOk(event)
  assert.equal(navClickEvent('不存在的栏目', 'sidebar'), null)
})

test('data-topic-track clicks use the same events', () => {
  resetTopicAllowlist()
  rememberTopicCatalog(CATALOG)
  assert.deepEqual(topicEventFromTrack({ track: 'open', topic: 'models', from: 'home_hot', sub: '' }), topicOpenEvent({ topic: 'models', from: 'home_hot', sub: '' }))
  assert.deepEqual(topicEventFromTrack({ track: 'item', topic: 'models', kind: '讨论', pick: 'false', rank: '1', title: '一条讨论', category: '讨论' }), topicItemOpenEvent({ topic: 'models', kind: '讨论', isPick: false, rank: 1, title: '一条讨论', category: '讨论' }))
  assert.equal(topicEventFromTrack({ track: 'hover', topic: 'models' }), null)
  assert.equal(topicEventFromTrack({ track: 'open', topic: 'models', from: 'home_hot', sub: '../secret' }), null)
})

test('nav reports the topic list, and the library folder card does not', () => {
  const read = (file: string) => fs.readFileSync(path.join(import.meta.dirname, file), 'utf8')
  // The topic list is reached from the knowledge base's 专题路线 tab.
  assert.match(read('../src/public/ExploreTabs.tsx'), /topicListViewForHref\(t\.href, matchMedia\('\(min-width: 1024px\)'\)\.matches \? 'desktop' : 'mobile'/)
  assert.match(read('../src/public/EntryPage.tsx'), /topic: entry\.topic\?\.id/)
  const folder = read('../src/public/TopicFolder.tsx')
  assert.match(folder, /href=\{topicHref\(topic\.id\)\}/)
  assert.doesNotMatch(folder, /['"]data-topic-track['"]/)
  assert.match(read('../src/main.tsx'), /installTopicClickTracking\(\)/)
  assert.match(read('../src/use-resource.ts'), /rememberTopicCatalogFromUrl\(url, visible\.data\)/)
  assert.deepEqual([...TOPIC_OPEN_FROM], ['topic_list', 'home_hot', 'qa_card', 'breadcrumb', 'sub_nav'])
  assert.deepEqual([...TOPIC_LIST_SOURCES], ['nav'])
})

test('folder links and folder rows carry data-topic-track, so topic_open and topic_item_open are sent (#793)', () => {
  const read = (file: string) => fs.readFileSync(path.join(import.meta.dirname, file), 'utf8')
  const page = read('../src/public/TopicsPage.tsx')
  assert.equal(page.match(/topicOpenTrack\(topic\.slug \?\? topic\.id, 'topic_list'\)/g)?.length, 2, 'phone list and desktop grid')
  assert.match(page, /track=\{topicOpenTrack\(id, 'sub_nav'\)\}/)
  assert.match(page, /track=\{topicOpenTrack\(id, 'sub_nav', item\.slug\)\}/)
  assert.match(page, /topicOpenTrack\(id, 'breadcrumb'\)/)
  assert.match(page, /<a href=\{href\} \{\.\.\.track\}/)
  // #905: every folder row is an answer. The kind is the fixed event value 条目; is_pick is the 推荐 mark.
  assert.match(page, /topicItemTrack\(\{ topic, kind: '条目', isPick: entry\.featured, rank/)
  assert.match(page, /rank=\{i \+ 1\}/)
  const qa = read('../src/public/QaPage.tsx')
  assert.match(qa, /topicOpenTrack\(item\.topic\.slug, 'qa_card'\)/)
  assert.match(qa, /topicOpenTrack\(qa\.topic\.slug, 'breadcrumb'\)/)
})

test('the track attributes round-trip through a click into the same events', () => {
  resetTopicAllowlist()
  rememberTopicCatalog(CATALOG)
  const fields = (attrs: Record<string, string>) => {
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(attrs)) {
      const name = key.replace(/^data-topic-?/, '').replace(/-(\w)/g, (_, c: string) => c.toUpperCase())
      out[name === '' ? 'topic' : name === 'track' ? 'track' : name] = value
    }
    return out
  }
  assert.deepEqual(topicOpenTrack('agent-engineering', 'sub_nav', 'memory'), { 'data-topic-track': 'open', 'data-topic': 'agent-engineering', 'data-topic-from': 'sub_nav', 'data-topic-sub': 'memory' })
  assert.equal('data-topic-sub' in topicOpenTrack('models', 'topic_list'), false)
  assert.deepEqual(topicEventFromTrack(fields(topicOpenTrack('agent-engineering', 'sub_nav', 'memory'))), topicOpenEvent({ topic: 'agent-engineering', sub: 'memory', from: 'sub_nav' }))
  assert.deepEqual(topicEventFromTrack(fields(topicOpenTrack('models', 'breadcrumb'))), { name: 'topic_open', data: { topic: 'models', from: 'breadcrumb', is_admin: false } })
  const row = topicItemTrack({ topic: 'models', kind: '精华', isPick: true, rank: 3, title: '拆分', category: '方法' })
  assert.deepEqual(topicEventFromTrack(fields(row), true), { name: 'topic_item_open', data: { topic: 'models', kind: '精华', is_pick: true, title: '拆分', category: '方法', rank: 3, is_admin: true } })
  const unsafe = topicItemTrack({ topic: 'models', kind: '问答', isPick: false, rank: 1, title: '加 10001 进群' })
  assert.equal(topicEventFromTrack(fields(unsafe))?.data.title, undefined, 'a QQ-number-like title is dropped')
  assert.equal(topicEventFromTrack(fields(topicOpenTrack('not-listed', 'topic_list'))), null)
})
