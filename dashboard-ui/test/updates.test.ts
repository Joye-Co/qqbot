/** 更新公告 (#1002): which releases the page lists, the prerendered shell, and when the header hint shows. */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Window } from 'happy-dom'
import type { ViteDevServer } from 'vite'
import { collectReleases, readReleaseDir, updatesDocument, UPDATES_TITLE } from '../release-notes.ts'
import { compareVersions, markSeen, newestFirst, readSeen, releaseHeading, SEEN_KEY, unseenRelease, type Release } from '../src/public/updates.ts'
import { documentTitle, parseRoute } from '../src/public/route.ts'
import { footerLinks } from '../src/site-nav.ts'
import { createTestServer } from './vite-test-server.ts'

const REPO = path.resolve(import.meta.dirname, '../..')
const SITE = 'https://site.example'

function fakeRepo(files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-updates-'))
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), text)
  }
  return root
}

test('releases: release-notes/ and the history file are merged newest first; release-notes/ wins for the same version', () => {
  const root = fakeRepo({
    'release-notes/v0.10.0.md': '---\nname: v0.10.0 · 第十版\ndate: 2026-11-02\n---\n正文十',
    'release-notes/v0.2.4.md': '---\nname: v0.2.4 · 新写法\ndate: 2026-10-22\n---\n新正文',
    'release-notes/v0.3.0-rc.1.md': '预发布正文',
    'dashboard-ui/release-history/v0.2.4.md': '---\nname: v0.2.4 · 旧写法\n---\n旧正文',
    'dashboard-ui/release-history/v0.1.0.md': '---\nname: v0.1.0 · 首次上线\ndate: 2026-10-12\n---\n第一版',
  })
  try {
    const releases = collectReleases(root)
    assert.deepEqual(releases.map(r => r.version), ['v0.10.0', 'v0.3.0-rc.1', 'v0.2.4', 'v0.1.0'], 'semver order, not string order')
    assert.deepEqual(releases[2], { version: 'v0.2.4', name: 'v0.2.4 · 新写法', date: '2026-10-22', body: '新正文' })
    assert.deepEqual(releases[1], { version: 'v0.3.0-rc.1', name: 'v0.3.0-rc.1', body: '预发布正文' }, 'no front matter: the title is the version, no date')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('releases: a bad file name or bad front matter fails the build with the file named', () => {
  for (const [name, text, pattern] of [
    ['release-notes/notes.md', '正文', /release-notes\/notes\.md：这里只放 v<semver>\.md/],
    ['release-notes/v0.2.4.md', '---\ntitle: x\n---\n正文', /release-notes\/v0\.2\.4\.md：front matter 不认识 title/],
    ['dashboard-ui/release-history/v0.2.0.md', '---\ndate: 10-17\n---\n正文', /dashboard-ui\/release-history\/v0\.2\.0\.md：date 要写成/],
  ] as const) {
    const root = fakeRepo({ [name]: text })
    try { assert.throws(() => collectReleases(root), pattern, name) } finally { fs.rmSync(root, { recursive: true, force: true }) }
  }
  assert.deepEqual(readReleaseDir(path.join(os.tmpdir(), 'qq-updates-missing-dir'), 'x/'), [], 'no release-notes/ yet is an empty list')
})

test('releases: this commit lists release-notes/ and the history (v0.2.3 down to v0.1.0, each dated, no internal detail)', () => {
  const history = readReleaseDir(path.join(REPO, 'dashboard-ui', 'release-history'), 'dashboard-ui/release-history/')
  assert.deepEqual(newestFirst(history).map(r => r.version), ['v0.2.3', 'v0.2.2', 'v0.2.1', 'v0.2.0', 'v0.1.0'])
  for (const r of history) {
    assert.match(r.date ?? '', /^\d{4}-\d{2}-\d{2}$/, `${r.version} has a date`)
    assert.doesNotMatch(r.body, /\(#\d+|Command Code|QQ \d{5,}/, `${r.version} has no issue numbers or internal names`)
  }
  const notes = readReleaseDir(path.join(REPO, 'release-notes'), 'release-notes/')
  const releases = collectReleases(REPO)
  assert.deepEqual(releases.map(r => r.version), newestFirst([...new Map([...history, ...notes].map(r => [r.version, r])).values()]).map(r => r.version))
})

test('versions: semver precedence and headings', () => {
  assert.ok(compareVersions('v0.10.0', 'v0.9.9') > 0)
  assert.ok(compareVersions('v1.0.0-rc.1', 'v1.0.0') < 0)
  assert.ok(compareVersions('v1.0.0-rc.2', 'v1.0.0-rc.10') < 0)
  assert.ok(compareVersions('v1.0.0-alpha', 'v1.0.0-1') > 0, 'numeric identifiers sort before letters')
  assert.equal(compareVersions('v0.2.2', 'v0.2.2'), 0)
  assert.throws(() => compareVersions('0.2.2', 'v0.2.2'))
  assert.deepEqual(releaseHeading({ version: 'v0.2.1', name: 'v0.2.1 · 答案固定链接', body: '' }), { version: 'v0.2.1', title: '答案固定链接' })
  assert.deepEqual(releaseHeading({ version: 'v0.2.2', name: 'v0.2.2', body: '' }), { version: 'v0.2.2', title: '' })
  assert.deepEqual(releaseHeading({ version: 'v1.0.0', name: '正式版', body: '' }), { version: 'v1.0.0', title: '正式版' })
})

const R = (version: string, date?: string): Release => ({ version, name: version, ...(date && { date }), body: '正文' })
const BEIJING = (day: string, hour = 12) => Date.parse(`${day}T${String(hour).padStart(2, '0')}:00:00+08:00`)

test('hint: shown while the newest release is newer than the one seen, gone once it is seen', () => {
  const releases = [R('v0.2.2', '2026-10-18'), R('v0.2.4', '2026-10-22')]
  const now = BEIJING('2026-10-22')
  assert.equal(unseenRelease(releases, 'v0.2.2', now)?.version, 'v0.2.4')
  assert.equal(unseenRelease(releases, 'v0.2.4', now), null)
  assert.equal(unseenRelease(releases, 'v0.3.0', now), null, 'a later version seen elsewhere (rollback) hides it')
  assert.equal(unseenRelease(releases, 'v0.2.2', BEIJING('2027-06-01'))?.version, 'v0.2.4', 'a returning reader is told however old it is')
  assert.equal(unseenRelease([], 'v0.2.2', now), null)
})

test('hint: a browser that never opened the page is told only about a release from the last 14 days', () => {
  const releases = [R('v0.2.2', '2026-10-18')]
  assert.equal(unseenRelease(releases, null, BEIJING('2026-10-18', 0))?.version, 'v0.2.2', 'release day, Beijing midnight')
  assert.equal(unseenRelease(releases, null, BEIJING('2026-10-31', 23))?.version, 'v0.2.2')
  assert.equal(unseenRelease(releases, null, BEIJING('2026-11-01', 0)), null, '14 days later')
  assert.equal(unseenRelease(releases, null, BEIJING('2026-10-17', 23)), null, 'not before its date')
  assert.equal(unseenRelease(releases, 'garbage', BEIJING('2026-10-19'))?.version, 'v0.2.2', 'a broken stored value counts as never seen')
  assert.equal(unseenRelease([R('v0.2.2')], null, BEIJING('2026-10-19')), null, 'no date: no hint for a new visitor')
})

test('hint: the seen version is stored, never moves backwards, and a store that throws is ignored', () => {
  const data = new Map<string, string>()
  const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v) } }
  assert.equal(readSeen(store), null)
  markSeen([R('v0.2.2'), R('v0.2.4')], store)
  assert.equal(data.get(SEEN_KEY), 'v0.2.4')
  markSeen([R('v0.2.2')], store)
  assert.equal(readSeen(store), 'v0.2.4', 'an older build (rollback) does not lower it')
  const broken = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } }
  assert.equal(readSeen(broken), null)
  assert.doesNotThrow(() => markSeen([R('v0.2.4')], broken))
  assert.equal(readSeen(null), null)
})

test('route and links: /updates is its own page with its own tab title, linked from the footer', () => {
  assert.deepEqual(parseRoute('/updates', '?id=x'), { page: 'updates', id: '' })
  assert.equal(documentTitle('updates'), UPDATES_TITLE)
  assert.ok(footerLinks(false).some(l => l.href === '/updates' && l.label === '更新公告'))
})

test('prerendered shell: title, description, canonical and the notes as safe HTML inside #root', () => {
  const shell = '<!doctype html><html><head><title>夹夹 · Agent 工程踩坑问答</title><meta name="description" content="站点描述" /><meta property="og:title" content="夹夹" /></head><body><div id="root"></div><script type="module" src="/assets/index-abcdefgh.js"></script></body></html>'
  const releases = [
    { version: 'v0.2.4', name: 'v0.2.4 · 更新公告', date: '2026-10-22', body: '**网站**\n\n- 新增 [更新公告](/updates) 和 [外链](https://example.com)。\n- <script>alert(1)</script><b>粗</b>\n- [坏链接](javascript:alert(1))\n\n![图](https://example.com/a.png)' },
    { version: 'v0.2.2', name: 'v0.2.2', date: '2026-10-18', body: '旧版本 & 正文' },
  ]
  const html = updatesDocument(shell, releases, SITE)
  assert.match(html, /<title>更新公告 · 夹夹<\/title>/)
  assert.match(html, /<link rel="canonical" href="https:\/\/site\.example\/updates" \/>/)
  assert.match(html, /<meta property="og:url" content="https:\/\/site\.example\/updates" \/>/)
  assert.match(html, /<meta name="description" content="夹夹每一版新增和改动了什么。最新一版是 v0\.2\.4，2026 年 10 月 22 日发布。" \/>/)
  const article = html.slice(html.indexOf('<div id="root">'), html.indexOf('</div><script'))
  assert.match(article, /<h2>v0\.2\.4 · 更新公告<\/h2><p><time datetime="2026-10-22">2026 年 10 月 22 日<\/time><\/p>/)
  assert.ok(article.indexOf('v0.2.4') < article.indexOf('v0.2.2'), 'newest first')
  assert.match(article, /<strong>网站<\/strong>/)
  assert.match(article, /<a href="\/updates">更新公告<\/a>/)
  assert.match(article, /<a href="https:\/\/example\.com" rel="noopener noreferrer nofollow">外链<\/a>/)
  assert.doesNotMatch(article, /<script|<b>|javascript:|<img/i, 'no raw HTML, scripts, script links or images')
  assert.match(article, /\[图片不公开展示\]/)
  assert.match(article, /旧版本 &amp; 正文/)
  assert.equal((html.match(/<script\b/g) ?? []).length, 1, 'only the app bundle; no inline script for the CSP')
  assert.equal(updatesDocument(shell, [], SITE).includes('<title>更新公告 · 夹夹</title>'), true, 'an empty list still renders')
})

// Rendered: the hint in the header, and opening the page hides it.
const win = new Window({ url: 'https://site.example/' })
const install = (key: string, value: unknown) => { Object.defineProperty(globalThis, key, { value, configurable: true, writable: true }) }
for (const [key, value] of Object.entries({
  window: win, document: win.document, HTMLElement: win.HTMLElement, Element: win.Element, Node: win.Node,
  localStorage: win.localStorage, sessionStorage: win.sessionStorage, location: win.location, history: win.history,
  MutationObserver: win.MutationObserver, DocumentFragment: win.DocumentFragment, getComputedStyle: win.getComputedStyle.bind(win),
  IS_REACT_ACT_ENVIRONMENT: true,
})) install(key, value)

const vite: ViteDevServer = await createTestServer({
  configFile: path.join(import.meta.dirname, '../vite.config.ts'),
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
  ssr: { external: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime'] },
})
after(async () => { await vite.close(); await win.happyDOM.abort() })

test('rendered: the header hint shows for an unseen release and is gone after /updates', async () => {
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { UpdatesHint } = await vite.ssrLoadModule('/src/public/UpdatesHint.tsx') as { UpdatesHint: (p: object) => unknown }
  const { UpdatesPage } = await vite.ssrLoadModule('/src/public/UpdatesPage.tsx') as { UpdatesPage: (p: object) => unknown }
  const bundled = (await vite.ssrLoadModule('virtual:release-notes')).default as Release[]
  assert.deepEqual(bundled.map(r => r.version), collectReleases(REPO).map(r => r.version), 'the page gets what the build collected')

  const releases = [R('v0.2.2', '2026-10-18'), R('v0.2.4', '2026-10-22')]
  const now = BEIJING('2026-10-23')
  localStorage.setItem(SEEN_KEY, 'v0.2.2')
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const render = async (onUpdatesPage: boolean) => {
    await act(async () => {
      root.render(createElement('div', null,
        createElement(UpdatesHint, { releases, onUpdatesPage, now }),
        onUpdatesPage ? createElement(UpdatesPage, { releases }) : null))
    })
  }
  await render(false)
  const hint = host.querySelector('[data-updates-hint]')
  assert.ok(hint, 'shown')
  assert.equal(hint.getAttribute('href'), '/updates#v0-2-4')
  assert.match(hint.textContent ?? '', /新版本 v0\.2\.4/)

  await render(true)
  assert.equal(host.querySelector('[data-updates-hint]'), null, 'not on the page itself')
  assert.equal(localStorage.getItem(SEEN_KEY), 'v0.2.4', 'opening the page marks the newest release seen')
  const headings = [...host.querySelectorAll('li[id] h2')].map(h => h.textContent)
  assert.deepEqual(headings, ['v0.2.4', 'v0.2.2'], 'newest first')
  assert.ok(host.querySelector('#v0-2-4 time[datetime="2026-10-22"]'))
  assert.match(host.textContent ?? '', /邮件订阅还在做/)
  assert.equal(host.querySelector('button'), null, 'no subscribe button yet')

  await render(false)
  assert.equal(host.querySelector('[data-updates-hint]'), null, 'gone after visiting /updates')
  await act(async () => { root.unmount() })
  host.remove()
  localStorage.clear()
})

test('crawlable (#1446): prerendered /updates has the notes, one h1 and at least 5 internal links even when no note links anywhere', async () => {
  const { analyzeHtml, findPii } = await import('../../scripts/crawl-check.mjs')
  const releases: Release[] = [
    { version: 'v1.2.0', name: '第二版', date: '2026-10-02', body: '- 新增一项功能，说明写得足够详细，让不跑脚本的访问者也能读到这一版改了什么。\n- 修了一个小问题。' },
    { version: 'v1.1.0', name: '第一版', date: '2026-09-01', body: '首个公开版本，包含问答、精选答案和更新公告页面，这里没有任何链接。' },
  ]
  const shell = '<!doctype html><html><head><title>夹夹</title></head><body><div id="root"></div></body></html>'
  const a = analyzeHtml(updatesDocument(shell, releases, SITE), SITE)
  assert.equal(a.h1Count, 1)
  assert.ok([...a.text].length >= 100)
  assert.ok(a.links >= 5, `内部链接 ${a.links} 个`)
  assert.match(a.text, /新增一项功能/)
  assert.deepEqual(findPii(a.visible), [])
})
