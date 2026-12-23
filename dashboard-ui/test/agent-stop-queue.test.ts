/** Renders the chat panel and an entry page, then checks the umami events those components actually send. */
import { describe, test, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { Window } from 'happy-dom'
import type { ViteDevServer } from 'vite'
import { createTestServer } from './vite-test-server.ts'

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

/** #1331: stop is a real stop, the box stays usable while 夹夹 answers, and one question may wait. Rendered panel, fake fetch. */
type Chat = { question: string; signal: AbortSignal; finish: (text: string) => void }
const chats: Chat[] = []
const calls: string[] = []
let chatMode: 'hold' | 'busy' = 'hold'
g.fetch = (async (url: string, init?: RequestInit) => {
  const target = String(url)
  if (target.includes('/api/auth/me')) return Response.json({ loggedIn: true, tier: 'member', email: 'a@example.org', id: '11111111-2222-4333-8444-555555555555', isAdmin: false })
  if (target.includes('/api/agent/quota')) return Response.json({ tier: 'account', limit: 20, remaining: 19 })
  if (target.includes('/api/agent/stop')) { calls.push('stop'); return Response.json({ ok: true, stopped: true }) }
  if (target.includes('/api/agent/run')) {
    const question = JSON.parse(String(init?.body)).messages.at(-1).content as string
    calls.push(`chat:${question}`)
    if (chatMode === 'busy') return Response.json({ error: '夹夹还在回答上一句，可以点停止后马上问', code: 'busy' }, { status: 429 })
    const signal = init!.signal as AbortSignal
    let finish!: (text: string) => void
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        const enc = new TextEncoder()
        finish = text => { c.enqueue(enc.encode(`data: ${JSON.stringify({ type: 'TEXT_MESSAGE_CONTENT', delta: text })}\n\ndata: ${JSON.stringify({ type: 'RUN_FINISHED', result: { remaining: 18, turnId: `turn-${chats.length}`, retrieved: 0 } })}\n\n`)); c.close() }
        signal.addEventListener('abort', () => c.error(new Error('aborted')), { once: true })
      },
    })
    chats.push({ question, signal, get finish() { return finish } } as Chat)
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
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
const { ChatProbe } = harness as { ChatProbe: () => unknown }

async function flush() {
  for (let i = 0; i < 20; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}
const type = async (text: string) => {
  const box = document.querySelector('textarea')!
  Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, 'value')!.set!.call(box, text)
  box.dispatchEvent(new win.Event('input', { bubbles: true }))
  await act(async () => {})
}
const button = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
const click = async (label: string) => { const b = button(label); assert.ok(b, `button ${label}`); b.click(); await flush() }
const text = () => document.body.textContent ?? ''

async function mount() {
  chats.length = 0; calls.length = 0; chatMode = 'hold'
  win.sessionStorage.clear(); win.localStorage.clear()
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => { root.render(createElement(ChatProbe)) })
  await flush()
  return { unmount: async () => { await act(async () => { root.unmount() }); host.remove() } }
}

describe('stop and queue (#1331)', { concurrency: 1 }, () => {
  test('stop ends the turn at once, tells the server, marks it 已停止, and the next question goes out right away', async () => {
    const panel = await mount()
    await type('第一个问题'); await click('发送')
    assert.deepEqual(calls, ['chat:第一个问题'])
    assert.ok(button('停止回答'))
    await click('停止回答')
    assert.equal(chats[0].signal.aborted, true, 'the stream is cancelled')
    assert.deepEqual(calls, ['chat:第一个问题', 'stop'], 'the server is told too')
    assert.match(text(), /已停止/)
    assert.equal(button('停止回答'), null, 'nothing is answering any more')
    await type('第二个问题'); await click('发送')
    assert.deepEqual(calls, ['chat:第一个问题', 'stop', 'chat:第二个问题'])
    assert.doesNotMatch(text(), /还在回答上一句/)
    chats[1].finish('第二个答案'); await flush()
    assert.match(text(), /第二个答案/)
    assert.equal((text().match(/已停止/g) ?? []).length, 1, 'only the stopped turn says so')
    await panel.unmount()
  })

  test('while answering the box stays usable: sending replaces the running turn (default)', async () => {
    const panel = await mount()
    await type('先问这个'); await click('发送')
    await type('不对，我是想问这个')
    assert.equal(document.querySelector('textarea')!.disabled, false)
    assert.ok(button('等这句答完再问'), 'the other choice is offered')
    await click('停掉当前，回答这句')
    assert.deepEqual(calls, ['chat:先问这个', 'stop', 'chat:不对，我是想问这个'], 'stop reaches the server before the new question')
    assert.equal(chats[0].signal.aborted, true)
    chats[1].finish('改过的答案'); await flush()
    assert.match(text(), /已停止/)
    assert.match(text(), /改过的答案/)
    await panel.unmount()
  })

  test('waiting: one question queues, shows, can be cancelled, and is asked once the running answer is done', async () => {
    const panel = await mount()
    await type('正在回答的问题'); await click('发送')
    await type('补一句，等你答完'); await click('等这句答完再问')
    assert.deepEqual(calls, ['chat:正在回答的问题'], 'nothing is sent or stopped yet')
    assert.match(text(), /等这句答完再问：补一句，等你答完/)
    await type('再来一句')
    assert.equal(button('等这句答完再问'), null, 'at most one waits')
    await click('取消排队')
    assert.doesNotMatch(text(), /等这句答完再问：/)
    assert.equal((document.querySelector('textarea') as HTMLTextAreaElement).value, '再来一句', 'a cancelled question does not overwrite what is typed')
    await type('补一句，等你答完'); await click('等这句答完再问')
    chats[0].finish('第一个答案'); await flush()
    await flush()
    assert.deepEqual(calls, ['chat:正在回答的问题', 'chat:补一句，等你答完'], 'asked after the first, and never stopped')
    assert.equal(chats[0].signal.aborted, false)
    chats[1].finish('第二个答案'); await flush()
    assert.match(text(), /第一个答案/)
    assert.match(text(), /第二个答案/)
    assert.equal(calls.filter(c => c === 'stop').length, 0)
    await panel.unmount()
  })

  test('Enter while one question already waits: the running answer stops, the waiting one is asked first, the newest after it', async () => {
    const panel = await mount()
    await type('第一句'); await click('发送')
    await type('第二句，排队'); await click('等这句答完再问')
    await type('第三句，直接回车')
    await click('停掉当前，回答这句')
    assert.equal(chats[0].signal.aborted, true, 'the running answer is stopped')
    await flush()
    assert.deepEqual(calls, ['chat:第一句', 'stop', 'chat:第二句，排队'], 'the waiting question is asked before the newest one')
    chats[1].finish('第二个答案'); await flush(); await flush()
    assert.deepEqual(calls, ['chat:第一句', 'stop', 'chat:第二句，排队', 'chat:第三句，直接回车'])
    chats[2].finish('第三个答案'); await flush()
    const body = text()
    assert.ok(body.indexOf('第二个答案') < body.indexOf('第三个答案'), 'answers appear in the order asked')
    await panel.unmount()
  })

  test('refused as busy: the notice says to stop, has the button, and one click stops then asks', async () => {
    const panel = await mount()
    chatMode = 'busy'
    await type('别的标签页还在答'); await click('发送')
    assert.match(text(), /夹夹还在回答上一句，可以点停止后马上问/)
    const stopAsk = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('停止上一句并发送'))
    assert.ok(stopAsk, 'the notice carries a stop button')
    assert.equal((document.querySelector('textarea') as HTMLTextAreaElement).value, '别的标签页还在答', 'the question is kept')
    chatMode = 'hold'
    stopAsk.click(); await flush()
    assert.deepEqual(calls, ['chat:别的标签页还在答', 'stop', 'chat:别的标签页还在答'])
    assert.doesNotMatch(text(), /还在回答上一句/)
    chats[0].finish('好了'); await flush()
    await panel.unmount()
  })

  test('refresh or leaving the page sends a stop beacon only while an answer is running', async () => {
    const beacons: string[] = []
    Object.defineProperty(win.navigator, 'sendBeacon', { value: (url: string) => { beacons.push(url); return true }, configurable: true })
    Object.defineProperty(globalThis, 'navigator', { value: win.navigator, configurable: true, writable: true })
    const panel = await mount()
    win.dispatchEvent(new win.Event('pagehide'))
    assert.deepEqual(beacons, [], 'idle: nothing to stop')
    await type('一个很慢的问题'); await click('发送')
    win.dispatchEvent(new win.Event('pagehide'))
    assert.deepEqual(beacons, ['/api/agent/stop'])
    chats[0].finish('答完了'); await flush()
    await panel.unmount()
  })
})

after(async () => {
  await vite.close()
  await win.happyDOM.abort()
})
