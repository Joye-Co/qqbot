/** #1709: the answer stays visible when the home page is left, and the same question within a minute prompts before another model call. */
import { describe, test, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { Window } from 'happy-dom'
import type { ViteDevServer } from 'vite'
import { createTestServer } from './vite-test-server.ts'

const win = new Window({ url: 'https://site.example/' })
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

const scrolled: string[] = []
win.HTMLElement.prototype.scrollIntoView = function () { scrolled.push(this.id) }

type Held = { body: { message?: string; threadId?: string }; finish: (text: string, threadId: string) => void }
const held: Held[] = []
const events: { name: string; data: Record<string, unknown> }[] = []
g.umami = { track: (name: string, data: Record<string, unknown> = {}) => { events.push({ name, data: { ...data } }) } }
g.fetch = (async (url: string, init?: RequestInit) => {
  const target = String(url)
  if (target.includes('/api/agent/quota')) return Response.json({ tier: 'account', limit: 20, remaining: 19 })
  if (target.includes('/api/agent/stop')) return Response.json({ ok: true, stopped: true })
  if (target.includes('/api/agent/run')) {
    const input = JSON.parse(String(init?.body)) as { messages: { content: string }[]; state?: { jiajiaThreadId?: string } }
    const body = { message: input.messages.at(-1)?.content, ...(input.state?.jiajiaThreadId ? { threadId: input.state.jiajiaThreadId } : {}) }
    let finish!: Held['finish']
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder()
        finish = (text, threadId) => {
          const frame = (ev: Record<string, unknown>) => enc.encode(`data: ${JSON.stringify(ev)}\n\n`)
          controller.enqueue(frame({ type: 'TEXT_MESSAGE_CONTENT', delta: text }))
          controller.enqueue(frame({ type: 'RUN_FINISHED', result: { jiajiaThreadId: threadId, remaining: 18, turnId: 'turn-1', retrieved: 0 } }))
          controller.close()
        }
      },
    })
    held.push({ body, finish })
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  return new Response('{"items":[]}', { status: 200, headers: { 'content-type': 'application/json' } })
}) as typeof fetch

const vite: ViteDevServer = await createTestServer({
  configFile: path.join(import.meta.dirname, '../vite.config.ts'),
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
  ssr: { external: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime'] },
})
const { act, createElement, useState } = await import('react')
const { createRoot } = await import('react-dom/client')
const { useAgentChat } = await vite.ssrLoadModule('/src/public/use-agent.ts') as {
  useAgentChat: (signedIn: boolean, tier?: string, isAdmin?: boolean, page?: string, accountId?: string) => { open: boolean; threadId: string | null; send: (text: string) => Promise<void>; thread: { text: string }[] }
}
const { AgentPanel } = await vite.ssrLoadModule('/src/public/AgentPanel.tsx') as {
  AgentPanel: (props: { agent: unknown; signedIn: boolean; loginHref: string }) => unknown
}

function Probe({ signedIn, page, accountId }: { signedIn: boolean; page: string; accountId: string }) {
  const agent = useAgentChat(signedIn, signedIn ? 'email' : undefined, false, accountId)
  return createElement('div', null,
    createElement('span', { id: 'thread', 'data-thread': agent.threadId ?? '' }),
    createElement('button', { type: 'button', id: 'ask', onClick: () => void agent.send('同样的问题') }, 'ask'),
    createElement('button', { type: 'button', id: 'other', onClick: () => void agent.send('另一句') }, 'other'),
    createElement(AgentPanel, { agent, signedIn, loginHref: '/login' }),
  )
}

function Host() {
  const [props, setProps] = useState({ signedIn: false, page: 'home', accountId: '' })
  return createElement('div', null,
    createElement('button', { type: 'button', id: 'to-workspace', onClick: () => setProps({ signedIn: false, page: 'workspace', accountId: '' }) }, 'leave'),
    createElement('button', { type: 'button', id: 'sign-a', onClick: () => setProps(p => ({ ...p, signedIn: true, accountId: 'acct-a' })) }, 'sign-a'),
    createElement('button', { type: 'button', id: 'sign-out', onClick: () => setProps({ signedIn: false, page: 'workspace', accountId: '' }) }, 'sign-out'),
    createElement('button', { type: 'button', id: 'sign-b', onClick: () => setProps({ signedIn: true, page: 'workspace', accountId: 'acct-b' }) }, 'sign-b'),
    createElement(Probe, props),
  )
}

async function flush() {
  for (let i = 0; i < 30; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}
const click = async (id: string) => { document.getElementById(id)!.click(); await flush() }
const type = async (value: string) => {
  const box = document.querySelector('textarea')!
  Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, 'value')!.set!.call(box, value)
  box.dispatchEvent(new win.Event('input', { bubbles: true }))
  await act(async () => {})
}
const press = async (label: string) => {
  const button = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
  assert.ok(button, label)
  button.click()
  await flush()
}
const text = () => document.body.textContent ?? ''
const thread = () => document.getElementById('thread')?.getAttribute('data-thread')

async function mount() {
  held.length = 0; events.length = 0; scrolled.length = 0
  win.sessionStorage.clear(); win.localStorage.clear()
  document.body.replaceChildren()
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => { root.render(createElement(Host)) })
  await flush()
  return { unmount: async () => { await act(async () => { root.unmount() }); host.remove() } }
}

describe('repeat ask (#1709)', { concurrency: 1 }, () => {
  test('the first answer stays on screen when the home page is left, and the thread id is kept once the account settles', async () => {
    const view = await mount()
    await click('ask')
    assert.equal(held.length, 1)
    assert.equal(held[0].body.threadId, undefined, 'a new conversation does not send an id')
    assert.match(text(), /同样的问题/)
    await click('to-workspace')
    assert.match(text(), /同样的问题/)
    held[0].finish('这是第一次的回答', 'thread-new')
    await flush()
    assert.match(text(), /这是第一次的回答/)
    assert.equal(thread(), '', 'the id waits until the account is known')
    await click('sign-a')
    assert.equal(thread(), 'thread-new')
    assert.match(text(), /这是第一次的回答/, 'the answer is still the one on screen')
    await type('同样的问题'); await press('发送')
    assert.equal(held.length, 1, 'the same question is not sent again')
    assert.match(text(), /刚刚已经回答过这一问/)
    const repeats = events.filter(e => e.name === 'web_agent_repeat')
    assert.deepEqual(repeats.map(e => e.data), [{ is_admin: false }])
    assert.equal(JSON.stringify(repeats).includes('同样'), false)
    const send = [...document.querySelectorAll('button')].find(b => b.textContent === '仍然发送')
    assert.ok(send)
    send.click(); await flush()
    assert.equal(held.length, 2, 'the reader can still send')
    assert.equal(held[1].body.threadId, 'thread-new', 'it stays on the conversation that just settled')
    assert.equal(held[1].body.message, '同样的问题')
    await view.unmount()
  })

  test('the same question within a minute prompts, can jump to the answer, and can still be sent; a different question or account does not prompt', async () => {
    const view = await mount()
    await click('sign-a')
    await type('同样的问题'); await press('发送')
    held[0].finish('这是第一次的回答', 'thread-new')
    await flush()
    assert.match(text(), /这是第一次的回答/)
    const answer = document.querySelector('[data-agent-answer="latest"]')
    assert.ok(answer, 'the finished answer is in the list')
    await type('同样的问题'); await press('发送')
    assert.equal(held.length, 1, 'the repeat is not sent')
    assert.match(text(), /刚刚已经回答过这一问/)
    const repeats = events.filter(e => e.name === 'web_agent_repeat')
    assert.deepEqual(repeats.map(e => e.data), [{ is_admin: false }])
    assert.equal(JSON.stringify(repeats).includes('同样'), false)
    scrolled.length = 0
    const jump = [...document.querySelectorAll('button')].find(b => b.textContent === '查看上一条回答')
    assert.ok(jump)
    jump.click(); await flush()
    assert.equal(scrolled[0], answer.id)
    assert.doesNotMatch(text(), /刚刚已经回答过这一问/)
    await press('发送')
    assert.equal(held.length, 1)
    const send = [...document.querySelectorAll('button')].find(b => b.textContent === '仍然发送')
    assert.ok(send)
    send.click(); await flush()
    assert.equal(held.length, 2, 'the reader can still send')
    assert.equal(held[1].body.threadId, 'thread-new', 'it stays in the same conversation')
    assert.equal(held[1].body.message, '同样的问题')
    held[1].finish('第二次回答', 'thread-new')
    await flush()
    await click('other')
    assert.equal(held.length, 3, 'a different question is sent')
    assert.doesNotMatch(text(), /刚刚已经回答过这一问/)
    held[2].finish('另一句的回答', 'thread-new')
    await flush()
    const before = held.length
    await click('sign-out')
    await click('sign-b')
    await click('ask')
    assert.equal(held.length, before + 1, 'another account is not prompted')
    assert.equal(held.at(-1)?.body.threadId, undefined, 'the other account starts its own conversation')
    await view.unmount()
  })
})

after(async () => { await vite.close(); await win.happyDOM.abort() })
