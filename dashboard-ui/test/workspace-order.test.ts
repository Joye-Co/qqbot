/** Account settings layout: /account holds attribution, level breakdown, profile summary and my-questions
 * for bound members, and hides the empty level card for email-only accounts. */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { Window } from 'happy-dom'
import type { ViteDevServer } from 'vite'
import { createTestServer } from './vite-test-server.ts'

const win = new Window({ url: 'https://site.example/account' })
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

const LEVEL = { rank: 3, name: '填坑人', months: 7, score: 52, next: { rank: 4, name: '引路人', need: 48 }, perks: [], items: [{ label: '回答被整理进答案', count: 4, points: 40 }] }
let tier: 'member' | 'email' = 'member'
g.fetch = (async (url: string, init?: RequestInit) => {
  const target = String(url)
  if (init?.method === 'POST') return Response.json({ ok: true })
  if (target.includes('/api/auth/me')) return Response.json({ loggedIn: true, tier, email: 'a@example.org', id: '11111111-2222-4333-8444-555555555555', isAdmin: false, features: { profile: true } })
  if (target.includes('/api/auth/qq/history')) return Response.json({ items: [] })
  if (target.includes('/api/auth/qq')) return Response.json(tier === 'member' ? { bound: true, inGroup: true, boundAt: '2026-09-01T00:00:00.000Z' } : { bound: false })
  if (target.includes('/api/workspace/profile')) return Response.json({ scopes: [{ key: 'web', kind: 'web', paused: false, facts: [{ id: 'f1', category: 'learning', label: '学习', text: '在做 Agent 评测', observedAt: '2026-10-01T00:00:00.000Z', eventAt: null, origin: 'model', updatedAt: '2026-10-01T00:00:00.000Z', expired: false, basis: [] }] }] })
  if (target.includes('/api/workspace/questions')) return Response.json({ items: [], total: 0, page: 1, pageSize: 20, member: tier === 'member' })
  if (target.includes('/api/workspace/attribution')) return Response.json({ canEnable: tier === 'member', attribution: null })
  if (target.includes('/api/workspace/level')) return Response.json({ hidden: false, level: tier === 'member' ? LEVEL : null, levelUp: null })
  return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })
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
const { AccountPage } = await vite.ssrLoadModule('/src/public/AccountPage.tsx') as { AccountPage: () => unknown }
const { accountChanged } = await vite.ssrLoadModule('/src/public/use-account.ts') as { accountChanged: () => void }

async function flush() {
  for (let i = 0; i < 40; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}
const mounted: (() => Promise<void>)[] = []
async function mount(node: unknown) {
  accountChanged()
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => { root.render(node as Parameters<typeof root.render>[0]) })
  await flush()
  let done = false
  const unmount = async () => { if (done) return; done = true; await act(async () => { root.unmount() }); host.remove() }
  mounted.push(unmount)
  return { host, unmount }
}

after(async () => {
  for (const unmount of mounted) await unmount()
  await vite.close()
  await win.happyDOM.abort()
})

describe('account page consolidation', { concurrency: 1 }, () => {
  test('an email account without a level sees no level card on /account', async () => {
    tier = 'email'
    localStorage.clear()
    const { host, unmount } = await mount(createElement(AccountPage))
    assert.equal(host.textContent?.includes('等级只升不降'), false, '/account has no empty level card')
    assert.equal(host.querySelector('input[placeholder^="2–20 个字"]'), null)
    assert.equal(host.querySelector('#my-questions'), null, 'conversations live in the sidebar, not on /account')
    await unmount()
  })

  test('/account holds profile summary, attribution form and level breakdown for a member', async () => {
    tier = 'member'
    const { host, unmount } = await mount(createElement(AccountPage))
    const profile = host.querySelector('[aria-label="我的画像"]')
    assert.ok(profile, 'profile summary link lives on /account')
    assert.equal(profile.querySelector('a')?.getAttribute('href'), '/home/profile')
    assert.equal(host.querySelector('#my-questions'), null, 'conversations live in the sidebar, not on /account')
    const section = host.querySelector('#contributor')
    assert.ok(section, '/account#contributor exists')
    assert.ok(section.querySelector('input[placeholder^="2–20 个字"]'), 'attribution form')
    assert.ok(section.textContent?.includes('回答被整理进答案'), 'level breakdown')
    await unmount()
  })
})
