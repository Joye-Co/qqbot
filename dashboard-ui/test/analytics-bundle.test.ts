/** Loads the vite production bundle (not the source modules) and checks the events it actually logs. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Window } from 'happy-dom'
import { initialChunks, readonlyBuild } from './bundle-graph.ts'

const ENTRY = {
  id: 'e1', title: '拆分', type: 'method', conclusion: '结论', asOf: '2026-10-01',
  sourceIds: [] as string[], points: ['先别拆'], relatedIds: [] as string[], revisions: [] as unknown[], mayExpire: false,
}
const ME = { loggedIn: true, tier: 'member', email: 'a***@example.com', id: '11111111-2222-4333-8444-555555555555', isAdmin: true }

function page(items: unknown[], extra: Record<string, unknown> = {}) {
  return { items, total: items.length, page: 1, pageSize: 20, ...extra }
}

test('the production bundle sends is_admin, provider and category', { timeout: 60_000 }, async () => {
  const buildDir = readonlyBuild()
  const html = fs.readFileSync(path.join(buildDir, 'index.html'), 'utf8')
    const src = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1]
    assert.ok(src, 'the built shell points at a script')
    const file = path.join(buildDir, src)
    // #1341: shared code (analytics, use-resource) sits in chunks the shell loads up front, next to the entry.
    const bundle = initialChunks(buildDir).map(chunk => fs.readFileSync(path.join(buildDir, chunk), 'utf8')).join('\n')
  assert.equal(bundle.split('滚动深度').length - 1, 1, '滚动深度 is constructed in one place')
  assert.equal(bundle.split('页面停留').length - 1, 1, '页面停留 is constructed in one place')
  assert.match(bundle, /is_admin/, 'the bundle still contains the admin field')
  assert.match(bundle, /qqbotBeforeUmamiSend/, 'the collector hook is in the production bundle')

  const win = new Window({
    url: 'http://127.0.0.1/entries?id=e1',
    settings: { disableJavaScriptFileLoading: true, disableCSSFileLoading: true, suppressInsecureJavaScriptEnvironmentWarning: true },
  })
  const g = globalThis as typeof globalThis & Record<string, unknown>
  const install = (key: string, value: unknown) => Object.defineProperty(g, key, { value, configurable: true, writable: true })
  install('window', win)
  install('document', win.document)
  install('navigator', win.navigator)
  install('localStorage', win.localStorage)
  install('sessionStorage', win.sessionStorage)
  install('location', win.location)
  install('history', win.history)
  install('MutationObserver', win.MutationObserver)
  install('getComputedStyle', win.getComputedStyle.bind(win))
  install('HTMLElement', win.HTMLElement)
  install('Element', win.Element)
  install('Node', win.Node)
  const media = (query: string) => ({
    matches: query.includes('min-width: 1024px'), media: query, onchange: null,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false },
  })
  g.matchMedia = media
  win.matchMedia = media as typeof win.matchMedia
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const nativeTimeout = setTimeout
  const nativeInterval = setInterval
  const nativeClearTimeout = clearTimeout
  const nativeClearInterval = clearInterval
  const track = (id: ReturnType<typeof setTimeout>) => { id.unref?.(); timers.add(id); return id }
  install('setTimeout', ((fn: TimerHandler, ms?: number, ...args: unknown[]) => track(nativeTimeout(fn, ms, ...args))) as typeof setTimeout)
  install('setInterval', ((fn: TimerHandler, ms?: number, ...args: unknown[]) => track(nativeInterval(fn, ms, ...args))) as typeof setInterval)
  install('clearTimeout', ((id: ReturnType<typeof setTimeout>) => { timers.delete(id); nativeClearTimeout(id) }) as typeof clearTimeout)
  install('clearInterval', ((id: ReturnType<typeof setInterval>) => { timers.delete(id); nativeClearInterval(id) }) as typeof clearInterval)
  install('requestAnimationFrame', (cb: FrameRequestCallback) => (g.setTimeout as typeof setTimeout)(() => cb(Date.now()), 16))
  install('cancelAnimationFrame', (id: number) => (g.clearTimeout as typeof clearTimeout)(id as unknown as ReturnType<typeof setTimeout>))

  type Ev = { name: string; data: Record<string, unknown> }
  const logs: Ev[] = []
  const orig = console.info.bind(console)
  console.info = (...args: unknown[]) => {
    if (args[0] === '[umami]' && typeof args[1] === 'string' && args[2] && typeof args[2] === 'object') logs.push({ name: args[1], data: { ...(args[2] as Record<string, unknown>) } })
    orig(...args)
  }
  win.console.info = console.info as typeof win.console.info
  if (!win.document.getElementById('root')) {
    const root = win.document.createElement('div')
    root.id = 'root'
    win.document.body.appendChild(root)
  }
  const meta = win.document.createElement('meta')
  meta.setAttribute('name', 'qqbot-umami-debug')
  meta.setAttribute('content', '1')
  win.document.head.appendChild(meta)

  install('fetch', (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://127.0.0.1')
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    if (url.pathname === '/api/auth/me') return json(ME)
    if (url.pathname === '/api/agent/quota') return json({ tier: 'account', limit: 20, remaining: 19 })
    if (url.pathname === '/api/agent/run') {
      const body = 'data: {"type": "TEXT_MESSAGE_CONTENT", "delta": "答完了"}\n\ndata: {"type": "RUN_FINISHED", "result": {"jiajiaThreadId": "thread-1", "remaining": 18, "turnId": "turn-9", "retrieved": 1, "provider": "deepseek-official"}}\n\n'
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (url.pathname === '/api/public/entries') return json(page([ENTRY]))
    if (url.pathname === '/api/public/entry-stats') return json({ total: 1, newThisWeek: 0, updatedThisWeek: 0, hotTopics: [] })
    if (url.pathname === '/api/public/meta') return json({ enabled: true, historyStartDate: null, description: '', limitations: '', deletionNotice: '' })
    if (url.pathname.startsWith('/api/')) return json(page([]))
    return json({ error: 'no' }, 404)
  }) as typeof fetch)

  try {
    await import(pathToFileURL(file).href)
    const waitFor = async (pred: () => boolean) => {
      for (let i = 0; i < 50 && !pred(); i++) await new Promise(resolve => nativeTimeout(resolve, 20))
    }
    await waitFor(() => logs.some(event => event.name === '内容详情页打开'))
    const root = win.document.querySelector('[data-scroll-root]')
    if (root instanceof win.HTMLElement) {
      Object.defineProperty(root, 'scrollHeight', { configurable: true, value: 4000 })
      Object.defineProperty(root, 'clientHeight', { configurable: true, value: 800 })
      root.scrollTop = 4000
      root.dispatchEvent(new win.Event('scroll', { bubbles: true }))
    }
    await waitFor(() => logs.some(event => event.name === '滚动深度' && event.data.category === '方法'))

    // Dwell is read on the detail page itself, before 「带这篇问夹夹」 moves to the workspace.
    // 页面停留 is dropped under one second of Date.now(). A 1100ms wall wait sits
    // inside runner timer noise, and a hidden document never starts the clock.
    // Step Date.now. A visible visibilitychange starts a paused clock; the
    // refresh it wakes is unref'd above so it cannot hold the process.
    const realNow = Date.now
    let extra = 0
    Date.now = () => realNow() + extra
    Object.defineProperty(win.document, 'visibilityState', { configurable: true, get: () => 'visible' })
    try {
      extra = 5_000
      win.document.dispatchEvent(new win.Event('visibilitychange'))
      extra = 10_000
      win.dispatchEvent(new win.Event('pagehide'))
    } finally {
      Date.now = realNow
      delete win.document.visibilityState
    }
    const dwell = logs.find(event => event.name === '页面停留' && event.data.path === '/entries?id=e1')
    assert.ok(dwell, 'leaving the detail page reports 页面停留')
    assert.equal(dwell.data.is_admin, true, JSON.stringify(dwell.data))
    assert.equal(dwell.data.category, '方法', JSON.stringify(dwell.data))
    // 「带这篇问夹夹」 carries the answer into the workspace, where the box is.
    const carry = () => [...win.document.querySelectorAll('button')].find(b => b.textContent === '带这篇问夹夹') as HTMLButtonElement | undefined
    await waitFor(() => !!carry())
    assert.ok(carry(), 'the answer page offers 带这篇问夹夹')
    carry()!.click()
    await waitFor(() => !!win.document.querySelector('textarea'))
    const box = win.document.querySelector('textarea')
    assert.ok(box, 'the chat box rendered from the built bundle')
    const setter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, 'value')!.set!
    setter.call(box, '怎么拆')
    box.dispatchEvent(new win.Event('input', { bubbles: true }))
    win.document.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!.click()
    await waitFor(() => logs.some(event => event.name === '问夹夹回答成功'))

    const open = logs.find(event => event.name === '内容详情页打开')
    assert.equal(open?.data.category, '方法')
    assert.equal(open?.data.is_admin, true)
    const scroll = logs.filter(event => event.name === '滚动深度' && event.data.path === '/entries?id=e1')
    assert.ok(scroll.length > 0, 'the detail page reports 滚动深度')
    for (const event of scroll) {
      assert.equal(event.data.is_admin, true, JSON.stringify(event.data))
      assert.equal(event.data.category, '方法', JSON.stringify(event.data))
    }
    const ask = logs.find(event => event.name === '提问')
    const answer = logs.find(event => event.name === '问夹夹回答成功')
    assert.equal(ask?.data.is_admin, true, JSON.stringify(ask?.data))
    assert.equal(answer?.data.is_admin, true, JSON.stringify(answer?.data))
    assert.equal(answer?.data.provider, 'deepseek-official', JSON.stringify(answer?.data))

  } finally {
    console.info = orig
    for (const id of timers) nativeClearTimeout(id as ReturnType<typeof setTimeout>)
    await win.happyDOM.abort()
  }
})
