/** 回答反馈 toggles off on a second click and reports only when the selection changes (#543). */
import { describe, test, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { Window } from 'happy-dom'
import type { ViteDevServer } from 'vite'
import { toast } from 'sonner'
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

type Ev = { name: string; data: Record<string, unknown> }
const seen: Ev[] = []
g.umami = { track(name: string, data?: Record<string, unknown>) { seen.push({ name, data: data ?? {} }) } }
g.fetch = () => { throw new Error('feedback buttons must not fetch') }

const EMAIL = 'reader@example.org'
const QQ = '10001'

const vite: ViteDevServer = await createTestServer({
  configFile: path.join(import.meta.dirname, '../vite.config.ts'),
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
  ssr: { external: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime'] },
})
const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { AgentPanel } = await vite.ssrLoadModule('/src/public/AgentPanel.tsx') as {
  AgentPanel: (props: { agent: Record<string, unknown>; signedIn: boolean; loginHref: string }) => unknown
}

function feedback() { return seen.filter(event => event.name === '回答反馈') }
function button(root: ParentNode, label: string) {
  const el = root.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
  assert.ok(el, label)
  return el
}
function reason(root: ParentNode, name: string) {
  const el = [...root.querySelectorAll('button')].find(node => node.textContent === name)
  assert.ok(el, name)
  return el as HTMLButtonElement
}
const pressed = (el: HTMLButtonElement) => el.getAttribute('aria-pressed')
const iconClass = (el: HTMLButtonElement) => el.querySelector('svg')?.getAttribute('class') ?? ''
/** Selected thumbs use the theme colour and a darker fill; idle thumbs stay muted outlines (#572). */
function assertSelected(el: HTMLButtonElement) {
  assert.match(el.className, /(?:^|\s)bg-primary\/30(?:\s|$)/)
  assert.match(el.className, /(?:^|\s)text-primary(?:\s|$)/)
  assert.doesNotMatch(el.className, /text-muted-foreground/)
  assert.doesNotMatch(el.className, /(?:^|\s)bg-muted(?:\s|$)/)
  assert.match(iconClass(el), /(?:^|\s)fill-current(?:\s|$)/)
  assert.equal(pressed(el), 'true')
}
function assertIdle(el: HTMLButtonElement) {
  assert.match(el.className, /(?:^|\s)text-muted-foreground(?:\s|$)/)
  assert.doesNotMatch(el.className, /(?:^|\s)text-primary(?:\s|$)/)
  assert.doesNotMatch(el.className, /bg-primary\/30/)
  assert.doesNotMatch(iconClass(el), /fill-current/)
  assert.equal(pressed(el), 'false')
}

function agent(isAdmin: boolean, turn = 'turn-9') {
  return {
    available: true, status: 'on', shown: true, isAdmin, busy: false, notice: null, focusKey: 0, draft: '',
    attached: null, threadId: 'thread-1', title: '合成',
    quota: { tier: 'account', limit: 20, remaining: 19 },
    thread: [
      { id: 'q1', role: 'user', text: `合成问题 ${EMAIL} qq ${QQ}`, state: 'done' },
      { id: 'a1', role: 'agent', text: `合成回答 ${EMAIL}`, state: 'done', trackId: turn, threadId: 'thread-1' },
    ],
    setOpen() {}, setDraft() {}, send() {}, stop() {}, retry() {}, reset() {}, detach() {},
  }
}

const SERVER_TURN = '11111111-2222-4333-8444-555555555555'
async function mount(isAdmin = false, turn = 'turn-9') {
  seen.length = 0
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => { root.render(createElement(AgentPanel, { agent: agent(isAdmin, turn), signedIn: true, loginHref: '/login' })) })
  return {
    host,
    async unmount() { await act(async () => { root.unmount() }); host.remove() },
  }
}
async function click(el: HTMLButtonElement) { await act(async () => { el.click() }) }

function assertNoIdentity(events: Ev[]) {
  const dumped = JSON.stringify(events)
  assert.doesNotMatch(dumped, /@|reader|10001|example\.org|qq/i)
  for (const event of events) {
    const keys = Object.keys(event.data).sort()
    assert.deepEqual(keys, event.data.vote === '踩' ? ['is_admin', 'message_id', 'reason', 'thread_id', 'vote'] : ['is_admin', 'message_id', 'thread_id', 'vote'])
    assert.equal(event.data.thread_id, 'thread-1')
    assert.equal(event.data.message_id, 'turn-9')
    assert.equal(typeof event.data.is_admin, 'boolean')
  }
}

describe('answer feedback toggle', { concurrency: 1 }, () => {
  test('a second click clears the vote, and a report is sent only when the selection changes', async () => {
    const page = await mount(false)
    const root = page.host
    assert.equal(pressed(button(root, '有用')), 'false')
    assert.equal(pressed(button(root, '没用')), 'false')

    await click(button(root, '有用'))
    assert.equal(pressed(button(root, '有用')), 'true')
    assert.equal(pressed(button(root, '没用')), 'false')
    assert.equal(feedback().length, 1)
    assert.equal(feedback()[0].data.vote, '赞')
    assert.equal(feedback()[0].data.is_admin, false)

    await click(button(root, '有用'))
    assert.equal(pressed(button(root, '有用')), 'false', 'clicking 赞 again cancels it')
    assert.equal(feedback().length, 1, 'cancelling does not report another 回答反馈')

    await click(button(root, '有用'))
    assert.equal(pressed(button(root, '有用')), 'true')
    assert.equal(feedback().length, 2, 'selecting 赞 again is a new selection')

    await click(button(root, '没用'))
    assert.equal(pressed(button(root, '有用')), 'false', '赞 and 踩 stay exclusive')
    assert.equal(pressed(button(root, '没用')), 'true')
    assert.equal(feedback().length, 2, '踩 waits until a reason is chosen')
    assert.ok(root.querySelector('[aria-label="点踩的原因"]'))

    await click(reason(root, '不准确'))
    assert.equal(pressed(reason(root, '不准确')), 'true')
    assert.equal(feedback().length, 3)
    assert.equal(feedback()[2].data.vote, '踩')
    assert.equal(feedback()[2].data.reason, '不准确')

    await click(reason(root, '不准确'))
    assert.equal(pressed(reason(root, '不准确')), 'false')
    assert.equal(pressed(button(root, '没用')), 'true')
    assert.equal(feedback().length, 3, 'the same reason again does not report')

    await click(reason(root, '太慢'))
    assert.equal(feedback().length, 4)
    assert.equal(feedback()[3].data.reason, '太慢')
    assert.equal(pressed(reason(root, '不准确')), 'false')
    assert.equal(pressed(reason(root, '太慢')), 'true')

    await click(button(root, '有用'))
    assert.equal(pressed(button(root, '有用')), 'true')
    assert.equal(pressed(button(root, '没用')), 'false')
    assert.equal(root.querySelector('[aria-label="点踩的原因"]'), null)
    assert.equal(feedback().length, 5)
    assert.equal(feedback()[4].data.vote, '赞')
    assert.equal('reason' in feedback()[4].data, false)

    await click(button(root, '没用'))
    await click(reason(root, '其他'))
    assert.equal(feedback().length, 6)
    await click(button(root, '没用'))
    assert.equal(pressed(button(root, '没用')), 'false')
    assert.equal(pressed(button(root, '有用')), 'false')
    assert.equal(root.querySelector('[aria-label="点踩的原因"]'), null)
    assert.equal(feedback().length, 6, 'clearing 踩 does not report')

    assertNoIdentity(feedback())
    await page.unmount()
  })

  test('is_admin is the boolean flag and a vote without an answer id is not reported', async () => {
    const page = await mount(true)
    await click(button(page.host, '有用'))
    assert.equal(feedback()[0].data.is_admin, true)
    assert.equal(typeof feedback()[0].data.is_admin, 'boolean')
    await page.unmount()

    seen.length = 0
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const bare = agent(false)
    bare.thread = [{ id: '', role: 'agent', text: `合成回答 ${EMAIL}`, state: 'done' }]
    await act(async () => { root.render(createElement(AgentPanel, { agent: bare, signedIn: true, loginHref: '/login' })) })
    await click(button(host, '有用'))
    await click(button(host, '有用'))
    assert.equal(pressed(button(host, '有用')), 'false')
    assert.deepEqual(feedback(), [], 'no message id, so nothing is reported')
    await act(async () => { root.unmount() })
    host.remove()
  })

  test('a selected thumb uses the theme colour and a darker background', async () => {
    const page = await mount(false)
    const root = page.host
    const up = () => button(root, '有用')
    const down = () => button(root, '没用')
    assertIdle(up())
    assertIdle(down())
    assert.equal(feedback().length, 0)

    await click(up())
    assertSelected(up())
    assertIdle(down())
    assert.equal(feedback().length, 1)
    assert.equal(feedback()[0].data.vote, '赞')

    await click(down())
    assertIdle(up())
    assertSelected(down())
    assert.equal(feedback().length, 1, '踩 still waits for a reason')

    await click(down())
    assertIdle(up())
    assertIdle(down())
    assert.equal(feedback().length, 1, 'clearing the vote still does not report')
    await page.unmount()
  })

  test('the buttons are labelled 有用 / 没用, matching the page copy', async () => {
    const page = await mount(false)
    const labels = [...page.host.querySelectorAll('button[aria-pressed]')].map(el => el.getAttribute('aria-label'))
    assert.deepEqual(labels.slice(0, 2), ['有用', '没用'])
    assert.equal(page.host.querySelector('button[aria-label="赞"], button[aria-label="踩"]'), null)
    await page.unmount()
  })

  test('a save that fails shows the toast and puts the buttons back; a later success keeps them', async () => {
    const realFetch = g.fetch
    let failing = true
    g.fetch = async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return new Response(JSON.stringify({ items: {} }), { status: 200 })
      if (failing) return new Response('{}', { status: 500 })
      return new Response(JSON.stringify({ vote: 'up', reason: null, locked: false }), { status: 200 })
    }
    toast.dismiss()
    const page = await mount(false, SERVER_TURN)
    const root = page.host
    await click(button(root, '有用'))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    const failed = toast.getToasts().find(item => item.type === 'error' && item.title === '反馈没发出去，稍后再试')
    assert.ok(failed)
    // #1232: only this toast goes to the panel's own toaster, which sits above the composer; other pages' toasts stay on the global one.
    assert.equal((failed as { toasterId?: string }).toasterId, 'agent-feedback')
    const section = root.ownerDocument.querySelector('section[aria-label="问夹夹"] section[aria-label^="Notifications"]')
    assert.ok(section, 'the panel mounts its own toaster')
    assert.match(root.querySelector('section[aria-label="问夹夹"]')?.innerHTML ?? '', /--offset-bottom:\s*calc\(var\(--agent-composer-h/)
    // #1236: the toast is never wider than the screen minus 16px each side, and the shared theme vars survive the style merge.
    const list = section.querySelector('ol') as HTMLElement
    assert.equal(list.style.getPropertyValue('--width'), 'min(356px, calc(100vw - 32px))')
    assert.equal(list.style.getPropertyValue('--normal-bg'), 'var(--popover)')
    assert.equal(pressed(button(root, '有用')), 'false', 'the like is cleared')
    assert.equal(root.textContent?.includes('谢谢反馈'), false)

    await click(button(root, '没用'))
    await click(reason(root, '太慢'))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    assert.equal(pressed(button(root, '没用')), 'false', 'a failed dislike also goes back to unselected')

    failing = false
    toast.dismiss()
    await click(button(root, '有用'))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    assert.equal(toast.getToasts().length, 0)
    assert.equal(pressed(button(root, '有用')), 'true')
    await page.unmount()
    g.fetch = realFetch
  })
})

after(async () => {
  await vite.close()
  await win.happyDOM.abort()
})
