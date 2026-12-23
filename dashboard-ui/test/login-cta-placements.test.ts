/** Top bar and used-up questions report login_cta_click before navigation (#522). */
import { describe, test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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
g.fetch = () => { throw new Error('these login entries must not fetch') }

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
const { LOGIN_CTA_SOURCES } = await vite.ssrLoadModule('/src/public/analytics.ts') as {
  LOGIN_CTA_SOURCES: readonly string[]
}
// The sidebar is the one place for 登录 on every width (the phone drawer is the same sidebar).
type SidebarProps = { viewer: string; links?: { label: string; href: string }[]; showAction?: boolean; actionHref?: string; searchHref?: null }
const { AppSidebar } = await vite.ssrLoadModule('/src/public/AppSidebar.tsx') as { AppSidebar: (props: Record<string, unknown>) => unknown }
const sidebarAgent = { reset() {}, isAdmin: false, activity: 0, threadId: null }
const Sidebar = (p: SidebarProps) => createElement(AppSidebar, {
  links: p.links ?? [{ label: '知识库', href: '/entries' }], agent: sidebarAgent, signedIn: false, isAdmin: false, mcp: false, onSearch() {},
  user: p.viewer === 'visitor' ? undefined : { name: 'r***@example.org', initial: 'R', note: '邮箱账号' },
  loginHref: p.actionHref ?? '/login', showLogin: p.viewer === 'visitor' && p.showAction !== false,
})
const { AgentPanel } = await vite.ssrLoadModule('/src/public/AgentPanel.tsx') as {
  AgentPanel: (props: { agent: Record<string, unknown>; signedIn: boolean; loginHref: string }) => unknown
}
const { interceptClicks, useLocationKey } = await vite.ssrLoadModule('/src/public/router.ts') as {
  interceptClicks: (event: MouseEvent) => void
  useLocationKey: () => string
}
const { interceptLoginCta, followLoginCta } = await vite.ssrLoadModule('/src/public/login-cta.ts') as {
  interceptLoginCta: (event: MouseEvent) => void
  followLoginCta: (
    source: string,
    href: string,
    event: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; currentTarget?: { target?: string } | null; defaultPrevented: boolean; preventDefault(): void; nativeEvent?: object },
    isAdmin?: unknown,
    via?: 'capture' | 'anchor',
  ) => void
}
const { LoginCtaLink } = await vite.ssrLoadModule('/src/public/LoginCtaLink.tsx') as {
  LoginCtaLink: (props: { source: string; href: string; children: string }) => unknown
}

function Routed(props: { page: unknown }) {
  const key = useLocationKey()
  if (key.startsWith('/login')) return createElement('p', null, '登录页')
  return props.page
}

function linkByText(text: string) {
  return [...document.querySelectorAll('a')].find(node => node.textContent === text) as HTMLAnchorElement | undefined
}

function assertNoIdentity(events: Ev[], source: string) {
  const dumped = JSON.stringify(events)
  assert.doesNotMatch(dumped, /@|reader|10001|example\.org|token|next|qq/i)
  for (const event of events) {
    assert.deepEqual(Object.keys(event.data).sort(), ['is_admin', 'source'])
    assert.equal(typeof event.data.is_admin, 'boolean')
    assert.equal(event.data.source, source)
  }
}

function agent(remaining: number) {
  return {
    available: true,
    status: 'on',
    quota: { tier: 'guest', limit: 1, remaining },
    busy: false,
    notice: null,
    thread: [{ id: 'm1', role: 'user', text: '示例问题', state: 'done' }],
    threadId: null,
    title: '',
    setOpen() {},
    reset() {},
    retry() {},
    focusKey: 0,
    draft: '',
    isAdmin: false,
  }
}

function trackNavigation() {
  const order: string[] = []
  const track = g.umami as { track: (name: string, data?: Record<string, unknown>) => void }
  const origTrack = track.track
  track.track = (name, data) => { order.push('report'); origTrack(name, data) }
  const origPush = history.pushState.bind(history)
  history.pushState = (state, title, url) => { order.push('navigate'); return origPush(state, title, url as string) }
  document.addEventListener('click', interceptLoginCta, true)
  document.addEventListener('click', interceptClicks)
  return {
    order,
    restore() {
      document.removeEventListener('click', interceptLoginCta, true)
      document.removeEventListener('click', interceptClicks)
      history.pushState = origPush
      track.track = origTrack
    },
  }
}

async function mount(page: unknown) {
  seen.length = 0
  history.replaceState(null, '', '/')
  setUsageAdmin(false, true)
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => { root.render(createElement(Routed, { page })) })
  return { async unmount() { await act(async () => { root.unmount() }); host.remove() } }
}

describe('header and quota login clicks', { concurrency: 1 }, () => {
  test('allowed sources stay home_guide, header, quota_exhausted, then answer_followup', () => {
    assert.deepEqual([...LOGIN_CTA_SOURCES], ['home_guide', 'header', 'quota_exhausted', 'answer_followup'])
  })

  test('the /search follow-up login is answer_followup; quota_exhausted is only for questions used up (#793)', () => {
    const source = readFileSync(new URL('../src/public/SearchAsk.tsx', import.meta.url), 'utf8')
    assert.match(source, /想接着追问？<LoginCtaLink source="answer_followup"/)
    assert.match(source, /<LoginCtaLink source="quota_exhausted"[^>]*>登录后让夹夹回答</)
    assert.equal(source.match(/source="quota_exhausted"/g)?.length, 1)
  })

  test('a plain click on the sidebar 登录 reports header before the address changes', async () => {
    const page = Sidebar({
      viewer: 'visitor',
      links: [{ label: '精华', href: '/knowledge' }],
      showAction: true,
      actionHref: poisoned,
      searchHref: null,
    })
    const view = await mount(page)
    const watch = trackNavigation()
    try {
      const link = linkByText('登录')
      assert.ok(link)
      assert.equal(link.getAttribute('data-login-cta'), 'header')
      assert.equal(link.getAttribute('href'), poisoned)
      await act(async () => { link.click() })
      assert.deepEqual(watch.order, ['report', 'navigate'])
      assert.equal(location.pathname + location.search, poisoned)
      assert.equal(document.body.textContent?.includes('登录页'), true)
      assert.equal(linkByText('登录'), undefined)
      assert.deepEqual(seen, [
        { name: 'login_cta_click', data: { source: 'header', is_admin: false } },
      ])
      assertNoIdentity(seen, 'header')
    } finally {
      watch.restore()
      await view.unmount()
    }
  })

  test('the phone bar has no 登录 of its own; the closed drawer adds none, the sidebar has one', async () => {
    const page = Sidebar({ viewer: 'visitor', showAction: true, actionHref: poisoned })
    const view = await mount(page)
    try {
      assert.ok(document.querySelector('[aria-label="打开侧边栏"]'))
      const logins = [...document.querySelectorAll('a')].filter(node => node.textContent === '登录')
      assert.equal(logins.length, 1)
      assert.equal(logins[0].closest('header'), null)
      assert.equal(logins[0].getAttribute('data-login-cta'), 'header')
    } finally {
      await view.unmount()
    }
  })

  test('the side-layout 登录 reports header before the address changes', async () => {
    const page = createElement(LoginCtaLink, { source: 'header', href: poisoned, children: '登录' })
    const view = await mount(page)
    const watch = trackNavigation()
    try {
      const link = linkByText('登录')
      assert.ok(link)
      assert.equal(link.getAttribute('data-login-cta'), 'header')
      assert.equal(link.getAttribute('href'), poisoned)
      await act(async () => { link.click() })
      assert.deepEqual(watch.order, ['report', 'navigate'])
      assert.equal(location.pathname + location.search, poisoned)
      assert.equal(document.body.textContent?.includes('登录页'), true)
      assert.deepEqual(seen, [
        { name: 'login_cta_click', data: { source: 'header', is_admin: false } },
      ])
      assertNoIdentity(seen, 'header')
    } finally {
      watch.restore()
      await view.unmount()
    }
  })

  test('a header anchor with no React onClick still reports before navigation', async () => {
    history.replaceState(null, '', '/discussions')
    seen.length = 0
    setUsageAdmin(false, true)
    const link = document.createElement('a')
    link.setAttribute('href', poisoned)
    link.setAttribute('data-login-cta', 'header')
    link.textContent = '登录'
    document.body.appendChild(link)
    const watch = trackNavigation()
    try {
      link.click()
      assert.deepEqual(watch.order, ['report', 'navigate'])
      assert.equal(location.pathname + location.search, poisoned)
      assert.deepEqual(seen, [
        { name: 'login_cta_click', data: { source: 'header', is_admin: false } },
      ])
      assertNoIdentity(seen, 'header')
    } finally {
      link.remove()
      watch.restore()
    }
  })

  test('a throw while reading currentTarget still reports header and does not navigate by itself', async () => {
    seen.length = 0
    history.replaceState(null, '', '/discussions')
    setUsageAdmin(false, true)
    const order: string[] = []
    const track = g.umami as { track: (name: string, data?: Record<string, unknown>) => void }
    const origTrack = track.track
    track.track = (name, data) => { order.push('report'); origTrack(name, data) }
    try {
      followLoginCta('header', poisoned, {
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        get currentTarget(): { target: string } { throw new Error('currentTarget') },
        defaultPrevented: false,
        preventDefault() { order.push('prevent') },
      })
      assert.deepEqual(order, ['report'])
      assert.equal(location.pathname, '/discussions')
      assert.deepEqual(seen, [
        { name: 'login_cta_click', data: { source: 'header', is_admin: false } },
      ])
      assertNoIdentity(seen, 'header')
    } finally {
      track.track = origTrack
    }
  })

  test('when nativeOf throws and the dedupe key is null, only the capture handler reports login_cta_click', async () => {
    seen.length = 0
    history.replaceState(null, '', '/discussions')
    setUsageAdmin(false, true)
    const click = {
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      get nativeEvent(): object { throw new Error('nativeOf') },
      currentTarget: { target: '' },
      defaultPrevented: false,
      preventDefault() {},
    }
    const origPush = history.pushState.bind(history)
    history.pushState = (state, title, url) => origPush(state, title, url as string)
    try {
      followLoginCta('header', '/login', click, undefined, 'capture')
      followLoginCta('header', '/login', click)
      assert.equal(seen.length, 1)
      assert.deepEqual(seen, [
        { name: 'login_cta_click', data: { source: 'header', is_admin: false } },
      ])
      assertNoIdentity(seen, 'header')
    } finally {
      history.pushState = origPush
      history.replaceState(null, '', '/')
    }
  })

  test('a modified click on the sidebar 登录 reports header and leaves navigation to the browser', async () => {
    const origPush = history.pushState.bind(history)
    let pushed = 0
    history.pushState = (state, title, url) => { pushed++; return origPush(state, title, url as string) }
    let prevented = false
    const mark = (event: Event) => { prevented = event.defaultPrevented }
    document.addEventListener('click', interceptLoginCta, true)
    document.addEventListener('click', mark)
    const page = Sidebar({
      viewer: 'visitor',
      links: [{ label: '精华', href: '/knowledge' }],
      showAction: true,
      actionHref: poisoned,
      searchHref: null,
    })
    const view = await mount(page)
    try {
      const link = linkByText('登录')
      assert.ok(link)
      await act(async () => {
        link.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ctrlKey: true }))
      })
      assert.equal(pushed, 0)
      assert.equal(prevented, false)
      assert.deepEqual(seen, [
        { name: 'login_cta_click', data: { source: 'header', is_admin: false } },
      ])
      assertNoIdentity(seen, 'header')
    } finally {
      document.removeEventListener('click', mark)
      document.removeEventListener('click', interceptLoginCta, true)
      history.pushState = origPush
      await view.unmount()
    }
  })

  test('the signed-in sidebar has no 登录 and no /ask link', async () => {
    const page = Sidebar({
      viewer: 'email',
      links: [{ label: '精华', href: '/knowledge' }],
      showAction: true,
      searchHref: null,
    })
    const view = await mount(page)
    assert.equal(linkByText('问夹夹'), undefined)
    assert.equal(linkByText('登录'), undefined)
    assert.equal([...document.querySelectorAll('a[href="/ask"]')].length, 0)
    assert.deepEqual(seen, [])
    await view.unmount()
  })

  test('a plain click after the free question is used reports quota_exhausted before the address changes', async () => {
    const page = createElement(AgentPanel, { agent: agent(0), signedIn: false, loginHref: poisoned })
    const view = await mount(page)
    const watch = trackNavigation()
    try {
      const link = linkByText('用邮箱登录，不用密码')
      assert.ok(link)
      assert.equal(link.getAttribute('data-login-cta'), 'quota_exhausted')
      assert.equal(link.getAttribute('href'), poisoned)
      await act(async () => { link.click() })
      assert.deepEqual(watch.order, ['report', 'navigate'])
      assert.equal(location.pathname + location.search, poisoned)
      assert.equal(document.body.textContent?.includes('登录页'), true)
      assert.equal(linkByText('用邮箱登录，不用密码'), undefined)
      assert.deepEqual(seen, [
        { name: 'login_cta_click', data: { source: 'quota_exhausted', is_admin: false } },
      ])
      assertNoIdentity(seen, 'quota_exhausted')
    } finally {
      watch.restore()
      await view.unmount()
    }
  })

  test('a guest who still has a question does not show or report the login entry', async () => {
    const page = createElement(AgentPanel, { agent: agent(1), signedIn: false, loginHref: poisoned })
    const view = await mount(page)
    assert.equal(linkByText('用邮箱登录，不用密码'), undefined)
    assert.deepEqual(seen, [])
    await view.unmount()
  })
})

after(async () => {
  setUsageAdmin(false, true)
  await vite.close()
  await win.happyDOM.abort()
})
