/** #1188: /mcp is a page of the site (McpPage in the public layout), with the copy, snippets and numbers of gateway/lib/mcp-guide.js. */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import type { ViteDevServer } from 'vite'
import { createTestServer } from './vite-test-server.ts'
import { documentTitle, parseRoute } from '../src/public/route.ts'
import { internalPath } from '../src/public/router.ts'
import { mcpPageView } from '../src/public/mcp-entry.ts'
import { MCP_CLIENTS, MCP_PAGE, MCP_PATH, SKILL_PAGE, fillEndpoint, mcpLimits } from '../../gateway/lib/mcp-guide.js'
import { MCP_MINUTE_LIMIT, PLANS } from '../../gateway/worker/mcp-quota.js'
import { MCP_PRIVACY_NOTES } from '../../gateway/lib/mcp-privacy-notes.js'
import { MCP_KEY_PLACEHOLDER } from '../../gateway/lib/mcp-guide.js'
import { clientConfig } from '../src/public/mcp-config.ts'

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
const { McpPage } = await vite.ssrLoadModule('/src/public/McpPage.tsx') as typeof import('../src/public/McpPage.tsx')
const { AccountContext } = await vite.ssrLoadModule('/src/public/use-account.ts') as typeof import('../src/public/use-account.ts')

const ENDPOINT = 'https://jiajia.example/mcp'
const html = renderToStaticMarkup(createElement(McpPage, { endpoint: ENDPOINT }))
const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
const plain = unescape(html.replace(/<[^>]+>/g, ''))

test('/mcp is an app route with its own title, opened in the app from a link', () => {
  assert.deepEqual(parseRoute('/mcp', ''), { page: 'mcp', id: '' })
  assert.equal(documentTitle('mcp'), '接入 MCP · 夹夹')
  assert.equal(internalPath({ href: '/mcp', target: '', download: false, button: 0, modified: false }, 'https://jiajia.example'), '/mcp')
})

test('the route shows the page only where meta says MCP is on, the 404 page otherwise, and waits for meta', () => {
  assert.equal(mcpPageView({ data: { mcpEnabled: true } }), 'page')
  for (const data of [{}, { mcpEnabled: false }, { mcpEnabled: 'true' }]) assert.equal(mcpPageView({ data }), 'notfound')
  assert.equal(mcpPageView({ error: new Error('x') }), 'notfound')
  assert.equal(mcpPageView({}), 'pending')
})

test('the page carries every part of the shared copy', () => {
  const { what, login, clients, quota, privacy, docs } = MCP_PAGE
  for (const part of [MCP_PAGE.h1, MCP_PAGE.lead, what.title, what.text, login.title, login.text, login.action.label, clients.title, clients.note, quota.title, quota.rule, quota.over, quota.note, privacy.title, docs.title, docs.text, ...docs.links.map(item => item.label)]) {
    assert.ok(plain.includes(part), part)
  }
  for (const n of privacy.items) assert.ok(plain.includes(n.label) && plain.includes(n.text.replaceAll('`', '')), n.key)
  for (const n of MCP_PRIVACY_NOTES) assert.ok(privacy.items.includes(n), `${n.key}: the #1538 note is the source`)
  assert.ok(html.includes(`href="${login.action.href}"`))
  assert.ok(html.includes(`href="${MCP_PATH}#${docs.id}"`))
  for (const item of docs.links) assert.ok(html.includes(`href="${MCP_PATH}#${item.id}"`), item.id)
})

test('every client has its steps and its snippet, filled with the endpoint; keys stay placeholders', () => {
  for (const c of MCP_CLIENTS) {
    assert.ok(html.includes(`id="${c.id}"`), c.id)
    assert.ok(plain.includes(c.name) && plain.includes(c.auth), c.name)
    for (const step of c.steps) assert.ok(plain.includes(fillEndpoint(step, ENDPOINT)), step)
    if (c.code) assert.ok(plain.includes(fillEndpoint(c.code, ENDPOINT)), `${c.id} snippet`)
    if (c.alt) assert.ok(plain.includes(c.alt.note) && plain.includes(fillEndpoint(c.alt.code, ENDPOINT)), `${c.id} alt snippet`)
  }
  assert.ok(!plain.includes('{url}'))
  assert.ok(plain.includes('<你的 key>'))
})

test('the numbers are the quota constants, not typed into the page', () => {
  assert.deepEqual(mcpLimits(), { perMinute: MCP_MINUTE_LIMIT, perDay: PLANS.free.daily })
  assert.ok(plain.includes(MCP_PAGE.quota.limits(mcpLimits())))
  assert.ok(plain.includes(`每分钟 ${MCP_MINUTE_LIMIT} 次、每天 ${PLANS.free.daily} 次`))
})

test('code blocks stay inside the card: a one-line command wraps, a config file scrolls', () => {
  const pres = [...html.matchAll(/<pre aria-label="([^"]*) 配置" class="([^"]*)"/g)].map(m => [m[1]!, m[2]!] as const)
  assert.deepEqual(pres.map(([name]) => name), MCP_CLIENTS.filter(c => c.code).map(c => c.name))
  for (const [name, cls] of pres) {
    assert.match(cls, /max-w-full/, name)
    const multiline = MCP_CLIENTS.find(c => c.name === name)!.code!.includes('\n')
    assert.match(cls, multiline ? /overflow-x-auto whitespace-pre(?!-)/ : /whitespace-pre-wrap \[overflow-wrap:anywhere\]/, name)
  }
})

test('装上 skill uses the same client list as the MCP snippets', () => {
  assert.ok(plain.includes(SKILL_PAGE.title) && plain.includes(SKILL_PAGE.lead) && plain.includes(SKILL_PAGE.zip.note))
  assert.ok(html.includes('href="#skill"'))
  const origin = ENDPOINT.slice(0, -'/mcp'.length)
  for (const item of [SKILL_PAGE.index, SKILL_PAGE.file, SKILL_PAGE.zip]) {
    assert.ok(html.includes(`href="${origin}${item.path}"`), item.path)
    assert.ok(plain.includes(item.path), item.path)
  }
  for (const c of MCP_CLIENTS) {
    assert.ok(html.includes(`id="skill-${c.id}"`), c.id)
    for (const step of c.skill.steps) assert.ok(plain.includes(step), step)
    for (const dir of c.skill.paths) assert.ok(plain.includes(dir), `${c.id} ${dir}`)
  }
})

test('the page snippets say the same as the account page key panel (mcp-config.ts, #1536)', () => {
  const page = (id: string) => fillEndpoint(MCP_CLIENTS.find(c => c.id === id)!.code!, ENDPOINT)
  // The key panel writes the real key where the page has the placeholder; Codex on the page is the env-var form.
  assert.equal(page('claude-code'), clientConfig('claude-code', ENDPOINT, MCP_KEY_PLACEHOLDER))
  assert.deepEqual(JSON.parse(page('cursor')), JSON.parse(clientConfig('cursor', ENDPOINT, MCP_KEY_PLACEHOLDER)))
  assert.equal(page('codex'), clientConfig('codex', ENDPOINT))
})

test('the page does not link the private jiajia-mcp repository (#1611)', () => {
  assert.equal(html.includes('github.com/Joye-Co/jiajia-mcp'), false)
  assert.equal(plain.includes('打开 GitHub 仓库'), false)
  assert.equal(html.includes('target="_blank"'), false)
})

test('Claude Code card carries the .mcp.json snippet (#1611): valid JSON, endpoint filled, key from the environment', () => {
  const cc = MCP_CLIENTS.find(c => c.id === 'claude-code')!
  assert.ok(cc.alt && cc.alt.note.includes('.mcp.json'))
  const parsed = JSON.parse(fillEndpoint(cc.alt!.code, ENDPOINT))
  assert.equal(parsed.mcpServers.jiajia.type, 'http')
  assert.equal(parsed.mcpServers.jiajia.url, ENDPOINT)
  assert.equal(parsed.mcpServers.jiajia.headers.Authorization, 'Bearer ${JIAJIA_MCP_KEY}')
  assert.ok(plain.includes('"Authorization": "Bearer ${JIAJIA_MCP_KEY}"'))
})

test('signed-out visitors are sent to /login?next=/mcp#login; signed-in users with mcpKeys stay on /mcp#login', () => {
  const outHtml = renderToStaticMarkup(createElement(
    AccountContext.Provider,
    { value: { state: 'out', loading: false, retry() {} } },
    createElement(McpPage, { endpoint: ENDPOINT }),
  ))
  assert.ok(outHtml.includes('href="/login?next=%2Fmcp%23login"'))
  assert.ok(outHtml.includes('登录后生成 key'))
  assert.ok(outHtml.includes('登录后在此生成 key'))

  const inHtml = renderToStaticMarkup(createElement(
    AccountContext.Provider,
    { value: { state: 'in', loading: false, retry() {}, me: { id: 'u1', email: 'a@example.org', tier: 'member', features: { mcpKeys: true } } } },
    createElement(McpPage, { endpoint: ENDPOINT }),
  ))
  assert.ok(inHtml.includes('href="#login"'))
  assert.ok(inHtml.includes('生成 MCP key'))
  assert.ok(inHtml.includes('href="/account#mcp-keys"'))
})
