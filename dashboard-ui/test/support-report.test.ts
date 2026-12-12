/** Support report (#537): client checks, one network retry, and an event with no identity. */
import { describe, test, after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { Window } from 'happy-dom'
import type { ViteDevServer } from 'vite'
import { createTestServer } from './vite-test-server.ts'
import { attachmentPayload, bytesToBase64, FILE_ACCEPT, inspectAttachment, inspectDescription, postSupportReport, supportFailureResult } from '../src/public/support-report.ts'
import { supportReportEvent } from '../src/public/analytics.ts'

const EMAIL = 'reader@example.org'
const QQ = '10001'
const FILE_NAME = 'secret-shot.png'
const OBJECT_KEY = 'ab'.repeat(32)

test('description and attachment checks stay inside the closed lists', () => {
  assert.equal(inspectDescription('  页面打不开  '), '页面打不开')
  assert.equal(inspectDescription('   '), null)
  assert.equal(inspectDescription('好'.repeat(2001)), null)
  assert.deepEqual(inspectAttachment(null), { kind: 'none' })
  assert.deepEqual(inspectAttachment({ type: 'image/png', size: 12 }), { kind: 'image' })
  assert.deepEqual(inspectAttachment({ type: 'application/pdf', size: 12 }), { kind: 'pdf' })
  assert.deepEqual(inspectAttachment({ type: 'image/heic', size: 12 }), { error: 'unsupported' })
  assert.deepEqual(inspectAttachment({ type: 'image/png', size: 0 }), { error: 'unsupported' })
  assert.deepEqual(inspectAttachment({ type: 'image/png', size: 8 * 1024 * 1024 + 1 }), { error: 'too_large' })
  assert.equal(FILE_ACCEPT.includes('capture'), false)
})

test('the payload is the type and the bytes; a network failure is sent once more', async () => {
  const file = new File([Uint8Array.from([1, 2, 3])], FILE_NAME, { type: 'image/png' })
  const payload = await attachmentPayload(file)
  assert.deepEqual(Object.keys(payload).sort(), ['data', 'type'])
  assert.equal(payload.type, 'image/png')
  assert.equal(payload.data, bytesToBase64(Uint8Array.from([1, 2, 3])))
  assert.equal(JSON.stringify(payload).includes(FILE_NAME), false)

  const body = { description: '页面打不开', attachment: payload }
  const seen: string[] = []
  let calls = 0
  const flaky = (async (_url: string, init?: RequestInit) => {
    calls += 1
    seen.push(String(init?.body))
    if (calls === 1) throw new Error('offline')
    return Response.json({ id: 'r1' })
  }) as typeof fetch
  const sent = await postSupportReport(body, flaky)
  assert.deepEqual(sent, { ok: true, id: 'r1' })
  assert.equal(calls, 2)
  assert.equal(seen[0], seen[1])
  assert.equal(seen[0].includes(FILE_NAME), false)
  assert.equal(seen[0].includes(EMAIL), false)

  let refused = 0
  const httpError = (async () => { refused += 1; return Response.json({ error: '只接受图片或 PDF', code: 'unsupported' }, { status: 400 }) }) as typeof fetch
  const bad = await postSupportReport(body, httpError)
  assert.equal(bad.ok, false)
  assert.equal(bad.network, false)
  assert.equal(bad.code, 'unsupported')
  assert.equal(refused, 1)
  const other = await postSupportReport(body, (async () => Response.json({ error: '写一下遇到了什么', code: 'empty' }, { status: 400 })) as typeof fetch)
  assert.equal(other.ok, false)
  assert.equal(other.status, 400)
  assert.equal(other.code, undefined)
  assert.equal(supportFailureResult(400, 'unsupported'), 'unsupported')
  assert.equal(supportFailureResult(400, undefined), null)
  assert.equal(supportFailureResult(400, 'empty'), null)
  assert.equal(supportFailureResult(413, 'unsupported'), 'too_large')
  assert.equal(supportFailureResult(503, undefined), 'unavailable')

  let dropped = 0
  const offline = (async () => { dropped += 1; throw new Error('offline') }) as typeof fetch
  const lost = await postSupportReport({ description: '只有文字' }, offline)
  assert.deepEqual(lost, { ok: false, network: true })
  assert.equal(dropped, 2)
})

test('support_report fields cannot carry a file name, an address or an object key', () => {
  const sent = supportReportEvent('submitted', 'image', false)
  assert.ok(sent)
  assert.deepEqual(Object.keys(sent.data).sort(), ['attachment', 'is_admin', 'result'])
  assert.equal(sent.data.attachment, 'image')
  assert.equal(sent.data.is_admin, false)
  assert.equal(supportReportEvent('submitted', 'pdf', true)?.data.is_admin, true)
  assert.equal(supportReportEvent('submitted', 'none', false)?.data.attachment, 'none')
  assert.equal(supportReportEvent('unsupported', FILE_NAME, false)?.data.attachment, undefined)
  assert.equal(supportReportEvent('submitted', FILE_NAME, false), null)
  assert.equal(supportReportEvent('submitted', OBJECT_KEY, false), null)
  assert.equal(supportReportEvent('submitted', EMAIL, false), null)
  assert.equal(supportReportEvent('submitted', QQ, false), null)
  assert.equal(supportReportEvent(EMAIL, 'none', false), null)
  assert.equal(supportReportEvent(QQ, 'image', false), null)
  assert.equal(supportReportEvent('页面打不开', 'none', false), null)
  const unavailable = supportReportEvent('unavailable', FILE_NAME, 'yes')
  assert.deepEqual(unavailable && Object.keys(unavailable.data).sort(), ['is_admin', 'result'])
  const dumped = JSON.stringify([sent, unavailable, supportReportEvent('too_large', undefined, false)])
  assert.doesNotMatch(dumped, /@|secret-shot|10001|example\.org/)
  assert.equal(dumped.includes(OBJECT_KEY), false)
})

const win = new Window({ url: 'https://site.example/' })
const g = globalThis as typeof globalThis & Record<string, unknown>
const install = (key: string, value: unknown) => { Object.defineProperty(globalThis, key, { value, configurable: true, writable: true }) }
install('window', win)
install('document', win.document)
install('HTMLElement', win.HTMLElement)
install('Element', win.Element)
install('Node', win.Node)
install('File', win.File)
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
const calls: string[] = []
g.fetch = (async () => { calls.push('fetch'); return Response.json({ id: 'no' }) }) as typeof fetch

const vite: ViteDevServer = await createTestServer({
  configFile: path.join(import.meta.dirname, '../vite.config.ts'),
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'error',
  ssr: { external: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime'] },
})
const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { SupportReport } = await vite.ssrLoadModule('/src/public/SupportReport.tsx') as {
  SupportReport: (props: { signedIn: boolean; loginHref: string; isAdmin: boolean }) => unknown
}
after(() => vite.close())

async function mount(signedIn: boolean) {
  calls.length = 0
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => { root.render(createElement(SupportReport, { signedIn, loginHref: `/login?email=${EMAIL}&qq=${QQ}`, isAdmin: false })) })
  return {
    host,
    async unmount() { await act(async () => { root.unmount() }); host.remove() },
  }
}

describe('the form', { concurrency: false }, () => {
  test('a logged-out reader can open it and cannot send', async () => {
    const view = await mount(false)
    const opener = [...view.host.querySelectorAll('button')].find(node => node.textContent === '遇到问题？报告给夹夹')
    assert.ok(opener)
    await act(async () => { opener.click() })
    const input = view.host.querySelector('input[type="file"]') as HTMLInputElement
    assert.equal(input.disabled, true)
    assert.equal(input.accept, FILE_ACCEPT)
    assert.equal(input.hasAttribute('capture'), false)
    assert.match(view.host.textContent ?? '', /登录后才能发送/)
    const link = view.host.querySelector('a')
    assert.equal(link?.textContent, '去登录')
    assert.match(link?.getAttribute('href') ?? '', /login/)
    const send = [...view.host.querySelectorAll('button')].find(node => node.textContent === '发送')
    assert.equal(send, undefined)
    assert.equal(calls.length, 0)
    await view.unmount()
  })

  test('a server 400 is unsupported only when the attachment type is rejected', async () => {
    const seen: { name: string; data?: Record<string, unknown> }[] = []
    g.umami = { track(name: string, data?: Record<string, unknown>) { seen.push({ name, data }) } }
    const replies = [
      Response.json({ error: '写一下遇到了什么' }, { status: 400 }),
      Response.json({ error: '只接受图片或 PDF', code: 'unsupported' }, { status: 400 }),
    ]
    g.fetch = (async () => replies.shift() ?? Response.json({ error: '请求格式不正确' }, { status: 400 })) as typeof fetch
    const view = await mount(true)
    const opener = [...view.host.querySelectorAll('button')].find(node => node.textContent === '遇到问题？报告给夹夹')!
    await act(async () => { opener.click() })
    const box = view.host.querySelector('textarea') as HTMLTextAreaElement
    const setter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, 'value')!.set!
    const fill = async (text: string) => {
      await act(async () => {
        setter.call(box, text)
        box.dispatchEvent(new win.Event('input', { bubbles: true }))
      })
    }
    const send = () => [...view.host.querySelectorAll('button')].find(node => node.textContent === '发送')!
    await fill('页面打不开')
    await act(async () => { send().click() })
    assert.equal(seen.length, 0, 'an empty-body 400 is not reported')
    await fill('页面还是打不开')
    await act(async () => { send().click() })
    assert.equal(seen.length, 1)
    assert.equal(seen[0].name, 'support_report')
    assert.equal(seen[0].data?.result, 'unsupported')
    assert.equal(seen[0].data?.attachment, undefined)
    await view.unmount()
    g.umami = undefined
    g.fetch = (async () => { calls.push('fetch'); return Response.json({ id: 'no' }) }) as typeof fetch
  })

  test('a signed-in reader sends the description and not the file name', async () => {
    const view = await mount(true)
    const opener = [...view.host.querySelectorAll('button')].find(node => node.textContent === '遇到问题？报告给夹夹')!
    await act(async () => { opener.click() })
    const box = view.host.querySelector('textarea') as HTMLTextAreaElement
    const setter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(box, '页面打不开')
      box.dispatchEvent(new win.Event('input', { bubbles: true }))
    })
    const send = [...view.host.querySelectorAll('button')].find(node => node.textContent === '发送')!
    await act(async () => { send.click() })
    assert.equal(calls.length, 1)
    await view.unmount()
  })
})

describe('error notice and icon button (#709)', { concurrency: false }, () => {
  test('the notice sits above 发送 so the docked input cannot cover it', async () => {
    g.fetch = (async () => Response.json({ error: '写一下遇到了什么' }, { status: 400 })) as typeof fetch
    const view = await mount(true)
    const opener = [...view.host.querySelectorAll('button')].find(node => node.textContent === '遇到问题？报告给夹夹')!
    await act(async () => { opener.click() })
    const send = [...view.host.querySelectorAll('button')].find(node => node.textContent === '发送')!
    await act(async () => { send.click() })
    const alert = view.host.querySelector('[role="alert"]')
    assert.ok(alert)
    assert.ok(alert.compareDocumentPosition(send) & win.Node.DOCUMENT_POSITION_FOLLOWING, 'alert precedes the send button')
    await view.unmount()
  })
})
