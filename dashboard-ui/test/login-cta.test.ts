/** Clicking 「登录」 reports login_cta_click before navigation (#497, #524). They run on the sidebar 登录 (source `header`),
 * which goes through the same LoginCtaLink and interceptLoginCta. */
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

type Ev = { name: string; data: Record<string, unknown> }
const seen: Ev[] = []
g.umami = { track(name: string, data?: Record<string, unknown>) { seen.push({ name, data: data ?? {} }) } }
g.fetch = () => { throw new Error('the signed-out sidebar must not fetch') }

const EMAIL = 'reader@example.org'
const QQ = '10001'
/** A return path that looks like an address. The event must not copy it. */
const poisoned = `/login?${new URLSearchParams({ next: `/?email=${EMAIL}&qq=${QQ}`, token: 'abcdabcdabcdabcd' })}`

const vite: ViteDevServer = await createTestServer({
  configFile: path.join(import.meta.dirname, '../vite.config.ts'),
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
  ssr: { external: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime'] },
})
const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { setUsageAdmin } = await vite.ssrLoadModule('/src/public/is-admin.ts') as {
  setUsageAdmin: (value: unknown, isReady: boolean) => void
}
// The sidebar is the one place for 登录 on every width (the phone drawer is the same sidebar).
type HeaderProps = { viewer: string; links?: { label: string; href: string }[]; showAction?: boolean; actionHref?: string; searchHref?: null }
const { AppSidebar } = await vite.ssrLoadModule('/src/public/AppSidebar.tsx') as { AppSidebar: (props: Record<string, unknown>) => unknown }
const sidebarAgent = { reset() {}, isAdmin: false, activity: 0, threadId: null }
const Sidebar = (p: HeaderProps) => createElement(AppSidebar, {
  links: p.links ?? [{ label: '知识库', href: '/entries' }], agent: sidebarAgent, signedIn: false, isAdmin: false, mcp: false, onSearch() {},
  user: p.viewer === 'visitor' ? undefined : { name: 'r***@example.org', initial: 'R', note: '邮箱账号' },
  loginHref: p.actionHref ?? '/login', showLogin: p.viewer === 'visitor' && p.showAction !== false,
})
const header = (viewer: string, showAction = true): HeaderProps => ({ viewer, showAction, actionHref: poisoned })
const { interceptClicks, useLocationKey } = await vite.ssrLoadModule('/src/public/router.ts') as {
  interceptClicks: (event: MouseEvent) => void
  useLocationKey: () => string
}
const { interceptLoginCta } = await vite.ssrLoadModule('/src/public/login-cta.ts') as {
  interceptLoginCta: (event: MouseEvent) => void
}

/** Same switch the public site makes: reaching /login unmounts the link during the click. */
function RoutedHeader(props: HeaderProps) {
  const key = useLocationKey()
  if (key.startsWith('/login')) return createElement('p', null, '登录页')
  return Sidebar(props)
}

function loginLink() {
  return [...document.querySelectorAll('a')].find(node => node.textContent === '登录') as HTMLAnchorElement | undefined
}

async function mount(viewer = 'visitor', showAction = true) {
  seen.length = 0
  history.replaceState(null, '', '/')
  setUsageAdmin(false, true)
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(Sidebar(header(viewer, showAction)))
  })
  return { async unmount() { await act(async () => { root.unmount() }); host.remove() } }
}

function assertNoIdentity(events: Ev[]) {
  const dumped = JSON.stringify(events)
  assert.doesNotMatch(dumped, /@|reader|10001|example\.org|token|next|qq/i)
  for (const event of events) {
    assert.deepEqual(Object.keys(event.data).sort(), ['is_admin', 'source'])
    assert.equal(typeof event.data.is_admin, 'boolean')
    assert.equal(event.data.source, 'header')
  }
}

describe('top-bar login click', { concurrency: 1 }, () => {
  test('one click on 登录 reports login_cta_click once and leaves the link alone', async () => {
    const href = poisoned
    assert.match(href, /reader%40example\.org/)
    assert.match(href, /10001/)
    const page = await mount()
    const link = loginLink()
    assert.ok(link)
    assert.equal(link.getAttribute('href'), href)
    assert.equal(link.textContent, '登录')
    assert.deepEqual(seen, [])
    let browserOpens = true
    document.addEventListener('click', event => { browserOpens = !event.defaultPrevented }, { once: true })
    await act(async () => { link.click() })
    assert.equal(browserOpens, false, 'a plain click does not let the browser load /login on its own')
    assert.equal(link.getAttribute('href'), href)
    assert.deepEqual(seen, [
      { name: 'login_cta_click', data: { source: 'header', is_admin: false } },
    ])
    assertNoIdentity(seen)
    await page.unmount()
  })

  test('is_admin follows isAdminFlag and a non-boolean value is not copied into the event', async () => {
    const page = await mount()
    const link = loginLink()
    assert.ok(link)
    link.addEventListener('click', event => { event.preventDefault() })
    setUsageAdmin(true, true)
    await act(async () => { link.click() })
    assert.deepEqual(seen, [
      { name: 'login_cta_click', data: { source: 'header', is_admin: true } },
    ])
    seen.length = 0
    setUsageAdmin(EMAIL, true)
    await act(async () => { link.click() })
    assert.deepEqual(seen, [
      { name: 'login_cta_click', data: { source: 'header', is_admin: false } },
    ])
    assertNoIdentity(seen)
    await page.unmount()
  })

  test('a plain click reports login_cta_click before the address changes, once', async () => {
    const href = poisoned
    const order: string[] = []
    const track = g.umami as { track: (name: string, data?: Record<string, unknown>) => void }
    const origTrack = track.track
    track.track = (name, data) => { order.push('report'); origTrack(name, data) }
    const origPush = history.pushState.bind(history)
    history.pushState = (state, title, url) => { order.push('navigate'); return origPush(state, title, url as string) }
    document.addEventListener('click', interceptLoginCta, true)
    document.addEventListener('click', interceptClicks)
    seen.length = 0
    history.replaceState(null, '', '/')
    setUsageAdmin(false, true)
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => { root.render(createElement(RoutedHeader, header('visitor'))) })
    try {
      const link = loginLink()
      assert.ok(link)
      assert.equal(link.getAttribute('data-login-cta'), 'header')
      await act(async () => { link.click() })
      assert.deepEqual(order, ['report', 'navigate'])
      assert.equal(location.pathname + location.search, href)
      assert.equal(document.body.textContent?.includes('登录页'), true)
      assert.equal(loginLink(), undefined)
      assert.deepEqual(seen, [
        { name: 'login_cta_click', data: { source: 'header', is_admin: false } },
      ])
      assertNoIdentity(seen)
    } finally {
      document.removeEventListener('click', interceptLoginCta, true)
      document.removeEventListener('click', interceptClicks)
      history.pushState = origPush
      track.track = origTrack
      await act(async () => { root.unmount() })
      host.remove()
    }
  })

  test('UMAMI_DEBUG prints login_cta_click before navigation and does not call umami', async () => {
    const meta = document.createElement('meta')
    meta.setAttribute('name', 'qqbot-umami-debug')
    meta.setAttribute('content', '1')
    document.head.appendChild(meta)
    const order: string[] = []
    const info = console.info
    console.info = (...args: unknown[]) => {
      if (args[0] === '[umami]') order.push('report')
    }
    const origPush = history.pushState.bind(history)
    history.pushState = (state, title, url) => { order.push('navigate'); return origPush(state, title, url as string) }
    const track = g.umami as { track: (name: string, data?: Record<string, unknown>) => void }
    const origTrack = track.track
    let umamiCalls = 0
    track.track = () => { umamiCalls++ }
    document.addEventListener('click', interceptLoginCta, true)
    document.addEventListener('click', interceptClicks)
    const page = await mount()
    try {
      const link = loginLink()
      assert.ok(link)
      assert.equal(link.getAttribute('data-login-cta'), 'header')
      await act(async () => { link.click() })
      assert.equal(umamiCalls, 0)
      assert.deepEqual(order, ['report', 'navigate'])
      assert.equal(location.pathname, '/login')
      assert.equal(order.indexOf('report') < order.indexOf('navigate'), true)
    } finally {
      console.info = info
      meta.remove()
      document.removeEventListener('click', interceptLoginCta, true)
      document.removeEventListener('click', interceptClicks)
      history.pushState = origPush
      track.track = origTrack
      await page.unmount()
    }
  })

  test('a modified click reports header and lets the browser open the link', async () => {
    const page = await mount()
    const origPush = history.pushState.bind(history)
    let pushed = 0
    history.pushState = (state, title, url) => { pushed++; return origPush(state, title, url as string) }
    let prevented = false
    const mark = (event: Event) => { prevented = event.defaultPrevented }
    document.addEventListener('click', interceptLoginCta, true)
    document.addEventListener('click', mark)
    try {
      const link = loginLink()
      assert.ok(link)
      await act(async () => {
        link.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ctrlKey: true }))
      })
      assert.equal(pushed, 0)
      assert.equal(prevented, false)
      assert.deepEqual(seen, [
        { name: 'login_cta_click', data: { source: 'header', is_admin: false } },
      ])
      assertNoIdentity(seen)
    } finally {
      document.removeEventListener('click', interceptLoginCta, true)
      document.removeEventListener('click', mark)
      history.pushState = origPush
      await page.unmount()
    }
  })

  test('showing 登录, or a signed-in top bar, does not report the click', async () => {
    const guest = await mount()
    assert.ok(loginLink())
    assert.deepEqual(seen, [])
    await guest.unmount()
    const signedIn = await mount('email')
    assert.equal(loginLink(), undefined)
    assert.deepEqual(seen, [])
    await signedIn.unmount()
  })
})

after(async () => {
  setUsageAdmin(false, true)
  await vite.close()
  await win.happyDOM.abort()
})
