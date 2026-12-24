/** The workspace shell keeps every published address: old content URLs still open their pages, the knowledge base's four
 * tabs are those same URLs, and the new /c/<thread> and /explore are served by the gateway too. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { exploreTab, navLabelFor, parseRoute, PUBLIC_ROUTE_PATHS, threadHref, EXPLORE_TABS, visibleExploreTabs } from '../src/public/route.ts'
import { footerLinks, navFor } from '../src/site-nav.ts'
import { isSpaDocument, SPA_ROUTES } from '../../gateway/lib/spa-routes.js'

const LEGACY: [string, string][] = [
  ['/qa/1a2b3c4d-agent-eval', 'qa'], ['/a/123e4567-e89b-12d3-a456-426614174000-slug', 'entry'], ['/topics', 'topics'], ['/topics/agent-eval/harness', 'topics'],
  ['/reports', 'reports'], ['/reports/weekly-2026-10-05-2026-10-11', 'reports'], ['/weekly', 'weekly'], ['/weekly/2026-10-05', 'weekly'], ['/interviews', 'interviews'],
  ['/discussions', 'qa'], ['/u/someone', 'contributor'], ['/search', 'search'], ['/mcp', 'mcp'], ['/login', 'login'], ['/account', 'account'], ['/account/bind', 'bind'],
  ['/home', 'workspace'], ['/home/profile', 'profile'], ['/about', 'about'], ['/updates', 'updates'], ['/unsubscribe', 'unsubscribe'], ['/community', 'community'],
  ['/ideas', 'ideas'], ['/trends', 'trends'], ['/picks', 'library'], ['/entries', 'library'], ['/explore', 'library'],
]

test('every published address still opens its own page', () => {
  for (const [path, page] of LEGACY) assert.equal(parseRoute(path, '').page, page, path)
  assert.deepEqual(parseRoute('/', '?view=qa&id=abc'), { page: 'qa', id: 'abc' })
  assert.deepEqual(parseRoute('/', '?view=reports&id=abc'), { page: 'reports', id: 'abc' })
  assert.deepEqual(parseRoute('/', ''), { page: 'home', id: '' })
})

test('/c/<thread> is the workspace on that conversation, and the gateway serves the shell for it and /explore', () => {
  assert.deepEqual(parseRoute('/c/t-1_x', ''), { page: 'home', id: 't-1_x' })
  assert.equal(parseRoute('/c/../admin', '').page, 'notfound')
  assert.equal(threadHref('abc'), '/c/abc')
  assert.ok(isSpaDocument('/c/t-1_x') && !isSpaDocument('/c/') && !isSpaDocument('/c/a/b'))
  for (const path of PUBLIC_ROUTE_PATHS.filter(p => p !== '/mcp')) assert.ok(isSpaDocument(path), path)
  assert.ok(SPA_ROUTES.includes('/explore'))
})

test('the knowledge base tabs are the existing list addresses', () => {
  for (const t of EXPLORE_TABS) { const [path, query = ''] = t.href.split('?'); assert.equal(exploreTab(path, query && `?${query}`), t.tab, t.href) }
  assert.equal(exploreTab('/reports', ''), 'debates')
  assert.equal(exploreTab('/topics', '?filter=picks'), 'topics')
  assert.equal(exploreTab('/explore', ''), 'answers')
  for (const detail of ['/topics/agent-eval', '/reports/weekly-2026-10-05-2026-10-11', '/a/x', '/qa/1a2b3c4d-x', '/']) assert.equal(exploreTab(detail, ''), null, detail)
})

test('an empty 面经 tab is hidden, unless the reader is on it', () => {
  assert.deepEqual(visibleExploreTabs('answers', { interviews: false }).map(t => t.tab), ['answers', 'topics', 'debates'])
  assert.deepEqual(visibleExploreTabs('interviews', { interviews: false }).map(t => t.tab), ['answers', 'topics', 'debates', 'interviews'])
})

test('three main destinations; /community is off the nav but its page stays', () => {
  assert.deepEqual(navFor(false).map(l => l.href), ['/', '/entries', '/about'])
  assert.deepEqual(navFor(true).map(l => l.href), ['/', '/entries', '/mcp'])
  const all = [...navFor(true), ...footerLinks(true, true)].map(l => l.href)
  assert.ok(!all.includes('/community'))
  for (const href of all.filter(h => h !== '/admin')) assert.notEqual(parseRoute(href.split('#')[0], '').page, 'notfound', href)
  assert.equal(navLabelFor('entry'), '知识库')
  assert.equal(navLabelFor('home'), '工作台')
  assert.equal(navLabelFor('ideas'), undefined)
  assert.equal(navLabelFor('trends'), undefined)
})
