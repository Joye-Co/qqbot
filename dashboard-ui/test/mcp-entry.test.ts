/** #1188: the places on the site that point to the /mcp introduction page, shown only where /mcp is on. */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import type { ViteDevServer } from 'vite'
import { createTestServer } from './vite-test-server.ts'
import { footerLinks, navFor } from '../src/site-nav.ts'
import { MCP_ENTRY_TEXT, mcpOnFrom } from '../src/public/mcp-entry.ts'

const vite: ViteDevServer = await createTestServer({
  configFile: path.join(import.meta.dirname, '../vite.config.ts'),
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
  ssr: { external: ['react', 'react-dom', 'react-dom/server', 'react/jsx-runtime', 'react/jsx-dev-runtime'] },
})
after(async () => { await vite.close() })
const { createElement } = await import('react')
const { renderToStaticMarkup } = await import('react-dom/server')
const { McpEntry } = await vite.ssrLoadModule('/src/public/McpEntry.tsx') as typeof import('../src/public/McpEntry.tsx')
const { McpOn } = await vite.ssrLoadModule('/src/public/mcp-entry.ts') as typeof import('../src/public/mcp-entry.ts')
const { SiteFooter } = await vite.ssrLoadModule('/src/components/site/SiteFooter.tsx') as typeof import('../src/components/site/SiteFooter.tsx')

const withMcp = (on: boolean, el: ReturnType<typeof createElement>) => renderToStaticMarkup(createElement(McpOn.Provider, { value: on }, el))

test('main nav links to /mcp where /mcp is on without duplicating it in the footer', () => {
  assert.ok(navFor(true).some(l => l.href === '/mcp' && l.label === '接入 MCP'))
  assert.equal(navFor().some(l => l.href === '/mcp'), false, 'off by default')
  assert.equal(navFor(false).some(l => l.href === '/mcp'), false)
  for (const admin of [false, true]) {
    assert.equal(footerLinks(admin, true).some(l => l.href === '/mcp'), false)
    assert.equal(footerLinks(admin, false).some(l => l.href === '/mcp'), false)
  }
  assert.match(renderToStaticMarkup(createElement(SiteFooter, { mcp: true })), /href="\/about"/)
  assert.doesNotMatch(renderToStaticMarkup(createElement(SiteFooter, {})), /href="\/mcp"/)
})

test('the entry renders only where /mcp is on', () => {
  assert.match(withMcp(true, createElement(McpEntry)), new RegExp(`<a href="/mcp"[^>]*>${MCP_ENTRY_TEXT}</a>`))
  assert.equal(withMcp(false, createElement(McpEntry)), '')
  assert.equal(renderToStaticMarkup(createElement(McpEntry)), '', 'no provider (meta not loaded) reads as off')
})

test('mcpEnabled of /api/public/meta is the switch; anything but true is off', () => {
  assert.equal(mcpOnFrom({ mcpEnabled: true }), true)
  for (const meta of [undefined, {}, { mcpEnabled: false }, { mcpEnabled: 'true' }]) assert.equal(mcpOnFrom(meta), false)
})

test('the entry words match the server-rendered ones', () => {
  const server = fs.readFileSync(new URL('../../gateway/lib/qa-document.js', import.meta.url), 'utf8')
  assert.ok(server.includes(MCP_ENTRY_TEXT))
})
