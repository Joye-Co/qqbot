/** A rendered nav click reads usageAdmin() at click time (#494). */
import { test, after } from 'node:test'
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
  matches: false, media: query, onchange: null,
  addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false },
})
g.matchMedia = media
win.matchMedia = media as typeof win.matchMedia

type Ev = { name: string; data: Record<string, unknown> }
const seen: Ev[] = []
g.umami = { track(name: string, data?: Record<string, unknown>) { seen.push({ name, data: data ?? {} }) } }

const vite: ViteDevServer = await createTestServer({
  configFile: path.join(import.meta.dirname, '../vite.config.ts'),
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
  ssr: { external: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime'] },
})
const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { AppSidebar } = await vite.ssrLoadModule('/src/public/AppSidebar.tsx') as { AppSidebar: (props: Record<string, unknown>) => unknown }
const { setUsageAdmin } = await vite.ssrLoadModule('/src/public/is-admin.ts') as {
  setUsageAdmin: (value: unknown, isReady: boolean) => void
}

test('a nav click reports is_admin from usageAdmin', async () => {
  setUsageAdmin(false, true)
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(createElement(AppSidebar, {
      links: [{ label: '知识库', href: '/entries' }], agent: { reset() {}, isAdmin: false, activity: 0, threadId: null },
      signedIn: false, loginHref: '/login', showLogin: false, isAdmin: false, mcp: false, onSearch() {},
    }))
  })
  const link = [...document.querySelectorAll('a')].find(node => (node.textContent || '').trim() === '知识库')
  assert.ok(link)

  seen.length = 0
  setUsageAdmin(true, true)
  await act(async () => { link.click() })
  assert.deepEqual(seen.filter(event => event.name === 'nav_click'), [
    { name: 'nav_click', data: { item: '知识库', surface: 'sidebar', is_admin: true } },
  ])

  seen.length = 0
  setUsageAdmin(false, true)
  await act(async () => { link.click() })
  assert.deepEqual(seen.filter(event => event.name === 'nav_click'), [
    { name: 'nav_click', data: { item: '知识库', surface: 'sidebar', is_admin: false } },
  ])

  await act(async () => { root.unmount() })
  host.remove()
  setUsageAdmin(false, true)
})

after(async () => {
  setUsageAdmin(false, true)
  await vite.close()
  await win.happyDOM.abort()
})
