/** #1437: the admin loading state follows the real shell, honours reduced motion, and one isAdminPath decides every call site. */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ViteDevServer } from 'vite'
import { createTestServer } from './vite-test-server.ts'
import { isAdminPath } from '../src/adminPath.ts'
import { umamiBeforeSend } from '../src/public/analytics.ts'
import { safeNext } from '../src/public/account.ts'

// AdminLoading is TSX; node cannot import it directly, so vite loads it (as analytics-components.test.ts does).
const vite: ViteDevServer = await createTestServer({ root: new URL('..', import.meta.url).pathname, appType: 'custom', logLevel: 'silent' })
after(() => vite.close())
const { AdminLoading } = await vite.ssrLoadModule('/src/AdminLoading.tsx') as typeof import('../src/AdminLoading.tsx')
const html = renderToStaticMarkup(createElement(AdminLoading))
const tag = (slot: string) => html.match(new RegExp(`<[a-z]+[^>]*data-slot="${slot}"[^>]*>`))?.[0] ?? ''

test('the spinner stops for reduced motion but the label stays', () => {
  const spinner = html.match(/<span[^>]*animate-spin[^>]*>/)?.[0] ?? ''
  assert.match(spinner, /\bmotion-reduce:animate-none\b/)
  assert.match(html, /正在加载管理后台/)
})

test('wide screens get a sidebar placeholder, narrow screens a single column', () => {
  const side = tag('admin-loading-sidebar')
  assert.ok(side, 'a sidebar placeholder exists')
  // Hidden by default (390), shown from the same breakpoint as app.css `.desktop-sidebar` (1024), 230px like the real one.
  assert.match(side, /\bhidden\b/)
  assert.match(side, /\blg:flex\b/)
  assert.match(side, /w-\[230px\]/)
  assert.match(tag('admin-loading'), /\blg:flex\b/, 'the shell is a row only from lg up')
  assert.doesNotMatch(tag('admin-loading-main'), /\bhidden\b/, 'the content column is always there')
  assert.equal([...html.matchAll(/data-slot="admin-loading-sidebar"/g)].length, 1)
})

test('placeholder blocks stay visible: outline and contrasting fill', () => {
  const blocks = html.match(/<div[^>]*data-slot="skeleton"[^>]*>/g) ?? []
  assert.ok(blocks.length >= 8, `sidebar items plus content blocks (got ${blocks.length})`)
  assert.ok(blocks.every(b => /\bborder-border\b/.test(b) && /bg-muted-foreground\/20/.test(b)))
})

// One implementation behind every call site: the router, umami's filter and the post-login redirect.
const CASES: [string, boolean][] = [['/admin', true], ['/admin/', true], ['/admin/data', true], ['/admin?x=1', true], ['/administrator', false], ['/admin2', false], ['/Admin', false]]

test('isAdminPath gives one answer for the shared path set', () => {
  for (const [p, want] of CASES) assert.equal(isAdminPath(p), want, p)
  for (const [p, want] of CASES) assert.equal(isAdminPath(`https://example.test${p}`), want, `absolute ${p}`)
})

test('umami before-send agrees with isAdminPath on every path', () => {
  for (const [p, admin] of CASES) assert.equal(umamiBeforeSend('pageview', { url: p, referrer: '/' }) === false, admin, p)
})

test('post-login redirect agrees with isAdminPath on every path', () => {
  for (const [p, admin] of CASES) assert.equal(safeNext(p) === '/', admin, p)
})

test('a single isAdminPath definition exists in src', async () => {
  const { execFileSync } = await import('node:child_process')
  const out = execFileSync('grep', ['-rnE', '(function isAdminPath|const isAdminPath|export \\{[^}]*isAdminPath)', 'src'], { cwd: import.meta.dirname + '/..', encoding: 'utf8' })
  assert.deepEqual(out.trim().split('\n').map(l => l.split(':')[0]), ['src/adminPath.ts'])
})
