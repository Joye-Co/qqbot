/** Offline tests for the public site's routing and presentation rules (#223, #224, #226). */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { contentTitle, documentTitle, qaPageTitle, parseRoute, qaCanonicalReplace, qaHref, reportHref, interviewHref, publicNav, navLabelFor, resolveQaLink, pageForQaIndex, topicItemHref, picksHref, matchesPublicId, standaloneRedirect } from '../src/public/route.ts'
import { isContentDetailPath } from '../src/public/analytics.ts'
import { answerLength, excerpt, initialOf, kindLabel, interviewTags, beijingTime, reportHeading, weekday } from '../src/public/present.ts'
import { conversationsQuery, qaSearchText, QA_SEARCH_MAX, speakerHref, speakerParam, SPEAKER_MAX, withoutSearchParam } from '../src/public/qa-filters.ts'

test('route: every public path maps to its page, including links already sent in reports', () => {
  const cases: [string, string, string, string][] = [
    ['/', '', 'home', ''],
    ['/index.html', '', 'home', ''],
    ['/', '?view=qa&id=c1', 'qa', 'c1'],
    ['/', '?view=reports', 'reports', ''],
    ['/', '?view=reports&id=r9', 'reports', 'r9'],
    ['/discussions', '', 'qa', ''],
    ['/discussions', '?id=c2', 'qa', 'c2'],
    ['/knowledge', '', 'notfound', ''],
    ['/interviews', '?id=u1', 'interviews', 'u1'],
    ['/reports', '?id=w1', 'reports', 'w1'],
    ['/trends', '', 'trends', ''],
    ['/about', '', 'about', ''],
    ['/nope', '', 'notfound', ''],
  ]
  for (const [path, search, page, id] of cases) assert.deepEqual(parseRoute(path, search), { page, id }, `${path}${search}`)
})

test('route: a Q&A permalink is that short code, and links use the canonical path', () => {
  const id = '0123456789abcdef01234567'
  const code = '01234567'
  const path = `/qa/${code}-%E9%97%AE%E9%A2%98`
  assert.deepEqual(parseRoute(path, ''), { page: 'qa', id: code })
  assert.deepEqual(parseRoute(`/qa/${code.toUpperCase()}-wrong`, '?x=1'), { page: 'qa', id: code })
  assert.equal(parseRoute(`/qa/${id}-%E9%97%AE`, '').page, 'notfound', 'a 24-hex URL is a full navigation so the server can 301')
  assert.equal(parseRoute('/entries', `?id=${id}`).page, 'entry')
  assert.equal(qaHref(id, path), path)
  assert.equal(qaHref(id, '/qa/other-slug'), `/qa/${id}`)
  assert.equal(qaHref(id), `/qa/${id}`)
  assert.equal(qaHref(code), `/qa/${code}`)
  assert.equal(qaHref('c1'), '/discussions?id=c1')
  assert.equal(qaCanonicalReplace(`/qa/${code}`, path, id), path)
  assert.equal(qaCanonicalReplace(`/qa/${id}`, path, id), path)
  assert.equal(qaCanonicalReplace(`/discussions?id=${id}&q=harness`, path, id), undefined)
  assert.equal(qaCanonicalReplace(`/qa/${code}-%e9%97%ae%E9%A2%98`, path, id), path)
  assert.equal(qaCanonicalReplace(path, path, id), undefined)
  assert.equal(qaCanonicalReplace(path, `/qa/aaaaaaaa-%E9%97%AE`, code), undefined)
  assert.equal(isContentDetailPath(path), true)
  assert.equal(isContentDetailPath(`/qa/${id}`), true)
  assert.equal(isContentDetailPath(`/?view=qa&id=${id}`), true)
  assert.equal(isContentDetailPath('/discussions'), false)
})

test('route: a standalone short prefix redirects to the full discussion id (#1676)', () => {
  const id = 'c0ffee010123456789abcdef'
  const short = id.slice(0, 8)
  assert.equal(matchesPublicId(short, id), true)
  assert.equal(matchesPublicId(id, id), true)
  assert.equal(matchesPublicId('c0ffee02', id), false)
  assert.equal(matchesPublicId('s-discuss', 's-discuss'), true)
  assert.equal(standaloneRedirect(`/qa/${short}-memory`, short, id), `/discussions?id=${id}`)
  assert.equal(standaloneRedirect(`/qa/${id}`, id, id), `/discussions?id=${id}`)
  assert.equal(standaloneRedirect(`/discussions?id=${id}`, id, id), undefined)
  assert.equal(standaloneRedirect(`/discussions?id=s-discuss`, 's-discuss', 's-discuss'), undefined)
})

test('route: ?view=qa&id= opens that Q&A even when it is not on the first page', () => {
  const hermes = 'a'.repeat(24)
  const target = '1ab23b4de54edb2c59362947'
  const ids = [hermes, ...Array.from({ length: 19 }, (_, i) => (i + 1).toString(16).padStart(24, '0')), target]
  assert.equal(ids.length, 21)
  assert.equal(parseRoute('/', `?view=qa&id=${target}`).id, target)
  assert.deepEqual(resolveQaLink('/', `?view=qa&id=${target}`, ids, 20), { id: target, page: 2 })
  assert.deepEqual(resolveQaLink('/discussions', `?id=${target}`, ids, 20), { id: target, page: 2 })
  assert.notEqual(resolveQaLink('/', `?view=qa&id=${target}`, ids, 20)?.id, ids[0])
  assert.equal(pageForQaIndex(0, 20), 1)
  assert.equal(pageForQaIndex(20, 20), 2)
  assert.equal(resolveQaLink('/', '?view=qa&id=missing', ids, 20), undefined)
  assert.equal(resolveQaLink('/', '?view=qa', ids, 20), undefined)
  assert.equal(pageForQaIndex(-1, 20), undefined)
})

test('route: /trends has its own title, not the home title (#545)', () => {
  assert.equal(documentTitle('home'), '夹夹 · Agent 工程踩坑问答')
  assert.equal(documentTitle('trends'), '讨论趋势 · 夹夹')
  assert.notEqual(documentTitle('trends'), documentTitle('home'))
  assert.equal(documentTitle('login'), '登录 · 夹夹')
  assert.equal(documentTitle('notfound'), '找不到页面 · 夹夹') // #1361
})

test('route: titles use the #417 names, and a content page is titled by its content', () => {
  assert.equal(documentTitle('entry'), '答案 · 夹夹')
  assert.equal(documentTitle('qa'), '原始讨论 · 夹夹')
  assert.equal(contentTitle('什么时候该用多 agent'), '什么时候该用多 agent · 夹夹')
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
  assert.match(html, /<title>夹夹 · Agent 工程踩坑问答<\/title>/)
  assert.match(html, /name="description" content="做 AI agent 的工程师真实踩过的坑/)
  assert.doesNotMatch(html, /Joye|粉丝群|群知识库/)
})

test('route: /k/<id> and /knowledge are not pages; the Worker 301s them (#906)', () => {
  for (const path of ['/k/sample-summary', '/k/k-feed-1', '/k/not_valid', '/k/a/b', '/knowledge']) assert.equal(parseRoute(path, '').page, 'notfound', path)
  const qaId = 'a'.repeat(24)
  assert.equal(topicItemHref({ kind: 'qa', id: qaId }), `/qa/${qaId}`)
  assert.equal(topicItemHref({ kind: 'qa', id: qaId, path: '/qa/aaaaaaaa-%E9%97%AE' }), '/qa/aaaaaaaa-%E9%97%AE')
  assert.equal(topicItemHref({ kind: 'discussion', id: qaId }), `/discussions?id=${qaId}`)
  assert.equal(isContentDetailPath('/k/k-feed-1'), true)
})

test('route: links are built for the new paths and ids are encoded', () => {
  assert.equal(qaHref('c 1'), '/discussions?id=c%201')
  assert.equal(reportHref('w1'), '/reports?id=w1')
  assert.equal(reportHref('a'.repeat(64), 'weekly-2026-10-20-2026-10-26'), '/reports/weekly-2026-10-20-2026-10-26')
  assert.equal(parseRoute('/reports/weekly-2026-10-20-2026-10-26', '').page, 'reports')
  assert.equal(parseRoute('/reports/daily-2026-10-21', '').id, 'daily-2026-10-21')
  assert.equal(parseRoute('/reports/nope', '').page, 'notfound')
  assert.equal(parseRoute('/reports', '?id=w1').id, 'w1')
  assert.equal(isContentDetailPath('/reports/weekly-2026-10-20-2026-10-26'), true)
  assert.equal(isContentDetailPath('/reports/daily-2026-10-21'), true)
  assert.equal(isContentDetailPath('/reports'), false)
  assert.equal(isContentDetailPath('/reports?id=w1'), true)
  assert.equal(interviewHref(''), '/interviews')
  assert.deepEqual(publicNav().map(l => l.label), ['工作台', '知识库', '关于'])
  assert.equal(publicNav().some(l => l.label === '精华' || l.href === '/knowledge'), false)
  for (const link of publicNav()) assert.notEqual(parseRoute(link.href, '').page, 'notfound', link.href)
})

test('route: /topics?filter=picks is the 推荐 list (#533, #905)', () => {
  assert.deepEqual(parseRoute('/topics', '?filter=picks'), { page: 'picks', id: '' })
  assert.deepEqual(parseRoute('/topics', '?filter=picks&q=记忆'), { page: 'picks', id: '' })
  assert.deepEqual(parseRoute('/topics', ''), { page: 'topics', id: '' })
  assert.deepEqual(parseRoute('/topics', '?id=agent-engineering'), { page: 'topics', id: 'agent-engineering' })
  assert.deepEqual(parseRoute('/topics/agent-engineering', '?filter=picks'), { page: 'topics', id: 'agent-engineering' })
  assert.deepEqual(parseRoute('/topics', '?id=agent-engineering&filter=picks'), { page: 'topics', id: 'agent-engineering' })
  assert.deepEqual(parseRoute('/topics', '?filter=Picks'), { page: 'topics', id: '' })
  assert.equal(picksHref(), '/topics?filter=picks', 'the 推荐 list carries no query')
})

test('nav: every list and detail page sits under 知识库; 推荐 keeps its own tab title (#645, #905)', () => {
  for (const [path, search] of [['/topics', ''], ['/topics', '?filter=picks'], ['/entries', ''], ['/interviews', ''], ['/reports', ''], ['/a/x', ''], ['/discussions', '']]) {
    assert.equal(navLabelFor(parseRoute(path, search).page), '知识库', `${path}${search}`)
  }
  assert.ok(publicNav().some(link => link.label === '知识库' && link.href === '/entries'))
  assert.equal(documentTitle(parseRoute('/topics', '?filter=picks').page), '推荐 · 夹夹')
  assert.equal(documentTitle(parseRoute('/topics', '').page), '话题 · 夹夹')
})

test('present: answer length is approximate and readable', () => {
  assert.equal(answerLength('短回答'), '不到 100 字')
  assert.equal(answerLength('字'.repeat(1263)), '约 1,300 字')
  assert.equal(answerLength('字'.repeat(513)), '约 500 字')
})

test('present: excerpts drop markdown noise and stay on one line', () => {
  assert.equal(excerpt('## 标题\n\n**先说结论**：能不上就别上。\n- 第二行', 40), '标题 先说结论：能不上就别上。 第二行')
  assert.equal(excerpt('看 [这篇](https://example.com/a) 的说明', 40), '看 这篇 的说明')
  assert.equal(excerpt('一二三四五六七八九十', 5), '一二三四五…')
})

test('present: a reply prefix loses the account before the preview is cut', () => {
  const preview = excerpt(`回复 群友 7（80861001）：${'看'.repeat(80)}`, 20)
  assert.equal(preview.includes('80861001'), false)
  assert.match(preview, /^回复 群友 7：/)
  assert.equal(excerpt('端口 8080 仍在', 40), '端口 8080 仍在')
})

test('present: knowledge kinds, interview tags, report headings and weekdays', () => {
  assert.equal(kindLabel('qa'), '问题与答案')
  assert.equal(kindLabel('reference'), '参考资料')
  assert.equal(kindLabel('other'), '群聊精华')
  assert.deepEqual(interviewTags(['讲一个你做过的 RAG 项目：召回效果是怎么评估的？', 'KV cache 原理', '', '手写 LRU', '第四题']), ['讲一个你做过的 RAG 项目：召回效…', 'KV cache 原理', '手写 LRU'])
  assert.equal(reportHeading({ kind: 'daily', date: '2026-09-30', from: '2026-09-30', to: '2026-09-30' }), '9 月 30 日 · 日报')
  assert.equal(reportHeading({ kind: 'weekly', date: '2026-09-28', from: '2026-09-21', to: '2026-09-27' }), '周报 · 09-21 – 09-27')
  assert.equal(weekday('2026-09-30'), '周三')
  assert.equal(weekday('2026-09-27'), '周日')
})

test('present: speakers show their pseudonym number and times are Beijing time', () => {
  assert.equal(initialOf('群友12'), '12')
  assert.equal(initialOf('bot'), '夹')
  assert.equal(beijingTime('2026-09-30T13:28:00Z'), '09-30 21:28')
  assert.equal(beijingTime('2026-09-30T13:28:00Z', false), '21:28')
  assert.equal(beijingTime('2026-09-30T17:05:00Z'), '10-01 01:05')
})

test('reports: a recommendation that became an entry links to it and says so (#220)', async () => {
  const { reportLinkLabel } = await import('../src/public/present.ts')
  assert.equal(reportLinkLabel('https://site.example/entries?id=e1'), '看整理好的答案 →')
  assert.equal(reportLinkLabel('/entries?id=e1'), '看整理好的答案 →')
  assert.equal(reportLinkLabel('https://site.example/?view=qa&id=c1'), '看原始讨论 →')
  assert.equal(reportLinkLabel('not a url'), '看原始讨论 →')
})

test('qa filters (#226): entry status only on the Q&A tab, the asker by the shown name, shareable', () => {
  const base = { page: 1, pageSize: 20, view: 'qa' as const, q: '', from: '', to: '', entry: '' as const, speaker: '' }
  assert.equal(conversationsQuery(base), 'page=1&pageSize=20&view=qa')
  assert.equal(conversationsQuery({ ...base, q: '缓存', entry: 'yes', speaker: '奶龙2号' }), `page=1&pageSize=20&view=qa&q=${encodeURIComponent('缓存')}&entry=yes&speaker=${encodeURIComponent('奶龙2号')}`)
  assert.equal(conversationsQuery({ ...base, view: 'other', entry: 'no', speaker: '奶龙2号' }), `page=1&pageSize=20&view=other&speaker=${encodeURIComponent('奶龙2号')}`, 'no entry status on group discussions')
  assert.equal(conversationsQuery({ ...base, topic: 'agent-engineering' }), 'page=1&pageSize=20&view=qa&topic=agent-engineering')
  assert.equal(speakerParam(new URL(speakerHref('奶龙2号'), 'https://site.example').search), '奶龙2号')
  assert.equal(speakerParam('?speaker=%20Tom%20'), 'Tom')
  assert.equal(speakerParam(`?speaker=${'长'.repeat(SPEAKER_MAX + 1)}`), '', 'too long for the server: ignored')
  assert.equal(speakerParam(''), '')
})

test('discussion search (#495): an empty box is the full list, and only q leaves the address', () => {
  assert.equal(qaSearchText('  harness  '), 'harness')
  assert.equal(qaSearchText('   '), '')
  assert.equal(qaSearchText('哈'.repeat(QA_SEARCH_MAX + 5)).length, QA_SEARCH_MAX)
  const base = { page: 1, pageSize: 20, view: 'qa' as const, q: '', from: '', to: '', entry: '' as const, speaker: '' }
  assert.equal(conversationsQuery({ ...base, q: qaSearchText('  ') }), 'page=1&pageSize=20&view=qa', 'cleared search asks for every Q&A')
  assert.equal(withoutSearchParam('/discussions', '?id=5c0000000000000000000003&q=harness'), '/discussions?id=5c0000000000000000000003')
  assert.equal(withoutSearchParam('/discussions', '?q=harness'), '/discussions')
  assert.equal(withoutSearchParam('/', '?view=qa&id=c1&q=agent'), '/?view=qa&id=c1')
  assert.equal(withoutSearchParam('/discussions', '?speaker=%E5%A5%B6%E9%BE%99&q=x'), '/discussions?speaker=%E5%A5%B6%E9%BE%99')
  assert.equal(withoutSearchParam('/discussions', '?id=c1'), '/discussions?id=c1', 'no q: the address is left as it was')
  assert.equal(withoutSearchParam('/discussions', ''), '/discussions')
  assert.equal(withoutSearchParam('/discussions', '?q='), '/discussions')
})

test('title: a Q&A is titled like the Worker\'s <title>, without contacts (#791)', () => {
  assert.equal(qaPageTitle('缓存怎么失效？邮箱 person@example.com，QQ号 80861001'), '缓存怎么失效？邮箱 · 夹夹')
  assert.equal(qaPageTitle('问'.repeat(50)), `${'问'.repeat(40)}… · 夹夹`)
  assert.equal(qaPageTitle('workbuddy 最近的产品趋势是什么？我看有人说它要做 AI 原生的 office 产品，真的假的'), 'workbuddy 最近的产品趋势是什么？ · 夹夹')
  assert.equal(qaPageTitle('  '), '原始讨论 · 夹夹')
})
