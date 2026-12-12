/** Renders the chat panel and an entry page, then checks the umami events those components actually send. */
import { describe, test, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { Window } from 'happy-dom'
import type { ViteDevServer } from 'vite'
import { createTestServer } from './vite-test-server.ts'
import { setUsageAdmin } from '../src/public/is-admin.ts'
import { resetPageContent } from '../src/public/analytics.ts'

const win = new Window({ url: 'https://site.example/entries?id=e1' })
const g = globalThis as typeof globalThis & Record<string, unknown>
const install = (key: string, value: unknown) => {
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
}
install('window', win)
install('document', win.document)
install('HTMLElement', win.HTMLElement)
install('Element', win.Element)
install('Node', win.Node)
install('localStorage', win.localStorage)
install('sessionStorage', win.sessionStorage)
install('location', win.location)
install('history', win.history)
install('MutationObserver', win.MutationObserver)
install('DocumentFragment', win.DocumentFragment)
install('getComputedStyle', win.getComputedStyle.bind(win))
install('requestAnimationFrame', (cb: FrameRequestCallback) => win.setTimeout(() => cb(Date.now()), 0))
install('cancelAnimationFrame', (id: number) => win.clearTimeout(id))
install('IS_REACT_ACT_ENVIRONMENT', true)
const media = (query: string) => ({
  matches: query.includes('min-width: 1024px'), media: query, onchange: null,
  addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false },
})
g.matchMedia = media
win.matchMedia = media as typeof win.matchMedia

type Ev = { name: string; data: Record<string, unknown> }
const seen: Ev[] = []
g.umami = { track(name: string, data?: Record<string, unknown>) { seen.push({ name, data: data ?? {} }) } }

const ENTRY = {
  id: 'e1', title: '拆分', type: 'method', conclusion: '结论', asOf: '2026-10-01',
  sourceIds: [], points: [], relatedIds: [], revisions: [], mayExpire: false,
}
let meAdmin = false
let openMe: () => void = () => {}
let meWait = Promise.resolve()
const holdMe = () => { meWait = new Promise<void>(resolve => { openMe = resolve }) }
const realNow = Date.now
let clock = 1_000
Date.now = () => clock

g.fetch = (async (url: string) => {
  const target = String(url)
  if (target.includes('/api/auth/me')) {
    await meWait
    return Response.json({ loggedIn: true, tier: 'member', email: 'a@example.org', id: '11111111-2222-4333-8444-555555555555', isAdmin: meAdmin })
  }
  if (target.includes('/api/agent/quota')) return Response.json({ tier: 'account', limit: 20, remaining: 19 })
  if (target.includes('/api/agent/run')) {
    const body = 'data: {"type": "TEXT_MESSAGE_CONTENT", "delta": "答完了"}\n\ndata: {"type": "RUN_FINISHED", "result": {"jiajiaThreadId": "t1", "remaining": 18, "turnId": "turn-1", "retrieved": 1, "provider": "deepseek-official"}}\n\n'
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  if (target.includes('/api/public/entries')) return Response.json({ items: [ENTRY], total: 1, page: 1, pageSize: 1 })
  if (target.includes('/api/public/conversations')) return Response.json({ items: [], total: 0, page: 1, pageSize: 3 })
  return new Response('{"error":"no"}', { status: 404, headers: { 'content-type': 'application/json' } })
}) as typeof fetch

const vite: ViteDevServer = await createTestServer({
  configFile: path.join(import.meta.dirname, '../vite.config.ts'),
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
  ssr: { external: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime'] },
})
const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const harness = await vite.ssrLoadModule('/test/analytics-harness.tsx')
const { ChatProbe, DetailProbe } = harness as { ChatProbe: () => unknown; DetailProbe: () => unknown }

async function flush() {
  for (let i = 0; i < 30; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}
const named = (name: string) => seen.filter(event => event.name === name)

describe('rendered usage events', { concurrency: 1 }, () => {
  test('the chat panel reports 提问 and 问夹夹回答成功 with the same is_admin boolean as 回答反馈', async () => {
    seen.length = 0
    meAdmin = false
    holdMe()
    setUsageAdmin(false, false)
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(ChatProbe)) })
    await flush()
    const box = document.querySelector('textarea')
    assert.ok(box, 'the chat panel rendered')
    const setter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, 'value')!.set!
    setter.call(box, '主模型怎么选')
    box.dispatchEvent(new win.Event('input', { bubbles: true }))
    await act(async () => {})
    document.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click()
    await flush()
    assert.equal(named('提问').length, 0, 'the answer can return before /api/auth/me; the event waits')
    meAdmin = true
    openMe()
    await flush()
    const ask = named('提问')
    const answer = named('问夹夹回答成功')
    assert.equal(ask.length, 1)
    assert.equal(answer.length, 1)
    assert.equal(ask[0].data.is_admin, true)
    assert.equal(typeof ask[0].data.is_admin, 'boolean')
    assert.equal(answer[0].data.is_admin, true)
    assert.equal(typeof answer[0].data.is_admin, 'boolean')
    assert.equal(answer[0].data.provider, 'deepseek-official')
    document.querySelector<HTMLButtonElement>('button[aria-label="有用"]')!.click()
    await act(async () => {})
    assert.equal(named('回答反馈').at(-1)?.data.is_admin, true)
    await act(async () => { root.unmount() })
  })

  test('an entry page reports 滚动深度 and 页面停留 with is_admin and category', async () => {
    seen.length = 0
    resetPageContent()
    meAdmin = true
    meWait = Promise.resolve()
    setUsageAdmin(false, false)
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(DetailProbe)) })
    await flush()
    const scroll = named('滚动深度')
    assert.ok(scroll.length > 0, 'scrolling the detail page reports 滚动深度')
    for (const event of scroll) {
      assert.equal(event.data.is_admin, true)
      assert.equal(typeof event.data.is_admin, 'boolean')
      assert.equal(event.data.category, '方法')
      assert.equal(event.data.type, '条目')
    }
    clock += 2_000
    await act(async () => { root.unmount() })
    const dwell = named('页面停留')
    assert.equal(dwell.length, 1)
    assert.equal(dwell[0].data.is_admin, true)
    assert.equal(typeof dwell[0].data.is_admin, 'boolean')
    assert.equal(dwell[0].data.category, '方法')
    assert.equal(dwell[0].data.type, '条目')
  })

  test('the login page drops #token= and ?token= from the address bar as soon as it reads them', async () => {
    const token = 'Ab3_-'.repeat(9)
    const other = 'Cd4_-'.repeat(9)
    const previousFetch = g.fetch
    g.fetch = (async (url: string) => {
      if (String(url).includes('/api/auth/me')) return new Response('{"error":"no"}', { status: 401, headers: { 'content-type': 'application/json' } })
      return previousFetch(url)
    }) as typeof fetch
    win.history.pushState(null, '', `/login#token=${token}`)
    const { LoginPage } = await vite.ssrLoadModule('/src/public/LoginPage.tsx') as { LoginPage: () => unknown }
    assert.doesNotMatch(win.location.href, /token/i, 'import reads the fragment token before render')
    assert.equal(win.location.pathname, '/login')
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(LoginPage)) })
    assert.doesNotMatch(win.location.href, /token/i)
    assert.match(document.body.textContent ?? '', /你正在用邮件里的链接登录/)
    await act(async () => { root.unmount() })
    host.remove()

    win.history.pushState(null, '', `/login?next=%2Fhome&token=${other}`)
    const host2 = document.createElement('div')
    document.body.appendChild(host2)
    const again = createRoot(host2)
    await act(async () => { again.render(createElement(LoginPage)) })
    assert.equal(win.location.pathname + win.location.search + win.location.hash, '/login?next=%2Fhome')
    assert.doesNotMatch(win.location.href, new RegExp(other))
    assert.match(document.body.textContent ?? '', /你正在用邮件里的链接登录/)
    await act(async () => { again.unmount() })
    g.fetch = previousFetch
  })
})

after(async () => {
  Date.now = realNow
  setUsageAdmin(false, true)
  resetPageContent()
  await vite.close()
  await win.happyDOM.abort()
})
