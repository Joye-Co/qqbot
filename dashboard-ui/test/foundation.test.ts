/** Offline tests for the design foundation (#222): mascot fallback, header tiers, self-hosted fonts. */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { MOODS, mascotUrls, pickMascot } from '../src/mascot.ts'
import { footerLinks, navFor } from '../src/site-nav.ts'
import { stripWoffFallback } from '../font-woff2-only.ts'
import { ENTRY_TYPE_ORDER, STATE_PRESETS, chipClass } from '../src/site-presets.ts'

const root = path.resolve(import.meta.dirname, '..')
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8')

test('mascot: picks the requested mood, falls back to calm, then to the placeholder', () => {
  const urls = mascotUrls({ '../brand/filo/calm.svg': '/assets/calm-1.svg', '../brand/filo/happy.svg': '/assets/happy-2.svg', '../brand/filo/evil.svg': '/x.svg', '../brand/filo/think.png': '/y.png' })
  assert.deepEqual(Object.keys(urls).sort(), ['calm', 'happy'])
  assert.equal(pickMascot(urls, 'happy'), '/assets/happy-2.svg')
  assert.equal(pickMascot(urls, 'sleepy'), '/assets/calm-1.svg')
  assert.equal(pickMascot(mascotUrls({}), 'happy'), null, 'deleting the brand directory degrades to the placeholder')
})

test('mascot: the brand directory carries every mood and its own all-rights-reserved LICENSE', () => {
  for (const mood of MOODS) assert.ok(fs.existsSync(path.join(root, 'src/brand/filo', `${mood}.svg`)), mood)
  assert.match(read('src/brand/filo/LICENSE'), /All rights reserved/)
  for (const mood of MOODS) assert.doesNotMatch(read(`src/brand/filo/${mood}.svg`), /<script|<style|foreignObject|href=/i, mood)
})

test('states: every page state maps to the expression the design assigns it', () => {
  const moods = Object.fromEntries(Object.entries(STATE_PRESETS).map(([k, v]) => [k, v.mood]))
  assert.deepEqual(moods, { loading: 'think', 'no-results': 'puzzled', 'need-login': 'curious', unavailable: 'sleepy', withdrawn: 'shy', 'not-found': 'puzzled' })
  for (const preset of Object.values(STATE_PRESETS)) assert.ok(preset.title && preset.description)
})

test('entry chips: every entry type has its own tint and unknown types fall back', () => {
  const tints = ENTRY_TYPE_ORDER.map(chipClass)
  assert.equal(new Set(tints).size, ENTRY_TYPE_ORDER.length)
  assert.equal(chipClass('未知类型'), 'bg-muted')
})

test('sidebar: three main destinations; 接入 MCP only where /mcp is on', () => {
  assert.deepEqual(navFor().map(l => l.label), ['工作台', '知识库', '关于'])
  assert.deepEqual(navFor(true).map(l => l.label), ['工作台', '知识库', '接入 MCP'])
})

test('footer: top-level secondary links stay deduplicated from main nav; 管理 is admin-only', () => {
  const labels = (admin: boolean, mcp = false) => footerLinks(admin, mcp).map(l => l.label)
  assert.deepEqual(labels(false), ['点子墙', '讨论趋势', '更新公告'])
  assert.equal(footerLinks(false).some(l => l.href === '/admin'), false)
  assert.deepEqual(labels(true), ['点子墙', '讨论趋势', '更新公告', '管理'])
  assert.deepEqual(labels(false, true), ['点子墙', '讨论趋势', '更新公告', '关于'])
  assert.deepEqual(labels(true, true), ['点子墙', '讨论趋势', '更新公告', '关于', '管理'])
  assert.equal(footerLinks(true).find(l => l.label === '管理')?.href, '/admin')
  for (const mcp of [false, true]) {
    const mainHrefs = new Set(navFor(mcp).map(l => l.href))
    assert.equal(footerLinks(true, mcp).some(l => mainHrefs.has(l.href)), false, `no duplicate link with main nav (mcp=${mcp})`)
  }
  const footer = read('src/components/site/SiteFooter.tsx')
  const site = read('src/public/PublicSite.tsx')
  assert.match(footer, /footerLinks\(isAdmin, mcp\)/)
  assert.match(site, /<SiteFooter isAdmin=\{isAdmin\} mcp=\{mcpOn\} \/>/)
})

test('fonts: woff fallbacks are stripped so only woff2 reaches the static allowlist', () => {
  const css = "src: url(./files/a-5-400-normal.woff2) format('woff2'), url(./files/a-5-400-normal.woff) format('woff');"
  assert.equal(stripWoffFallback(css), "src: url(./files/a-5-400-normal.woff2) format('woff2');")
  assert.equal(stripWoffFallback('src:url(/assets/a-1.woff2)format("woff2"),url(/assets/a-1.woff)format("woff")}'), 'src:url(/assets/a-1.woff2)format("woff2")}', 'minified output')
  const variable = "src: url(./files/b-4-wght-normal.woff2) format('woff2-variations');"
  assert.equal(stripWoffFallback(variable), variable)
})

test('theme: fonts are self-hosted, loaded off the critical path, and the Filo palette replaces the old tokens', () => {
  assert.doesNotMatch(read('src/index.css'), /@fontsource/, 'font faces stay out of the render-blocking stylesheet')
  assert.ok(read('src/main.tsx').includes("import('./fonts.css')"))
  const css = read('src/index.css') + read('src/app.css') + read('src/fonts.css')
  assert.doesNotMatch(css, /fonts\.googleapis|fonts\.gstatic|https?:\/\//, 'fonts stay self-hosted; no remote font hosts')
  assert.doesNotMatch(css, /geist/i)
  for (const pkg of ['@fontsource/zcool-kuaile', '@fontsource-variable/noto-sans-sc', '@fontsource/ibm-plex-mono']) assert.match(css, new RegExp(pkg.replace(/[/.-]/g, m => '\\' + m)))
  for (const color of ['#89c3f2', '#f6e9d4', '#252d6e', '#fe6544']) assert.ok(css.toLowerCase().includes(color), color)
})

test('fonts.css: every @import comes before any rule, or the browser drops it', async () => {
  const { readFileSync } = await import('node:fs')
  const css = readFileSync(new URL('../src/fonts.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const statements = css.split('\n').map(l => l.trim()).filter(Boolean)
  const firstRule = statements.findIndex(l => !l.startsWith('@import'))
  const lastImport = statements.findLastIndex(l => l.startsWith('@import'))
  assert.ok(firstRule === -1 || lastImport < firstRule, 'an @import follows a rule')
  assert.ok(statements.some(l => l.includes('ibm-plex-mono')), 'the mono font is still imported')
})
