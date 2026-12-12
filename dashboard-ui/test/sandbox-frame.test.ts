/** <SandboxAppFrame> security contract: an opaque-origin iframe on the sandbox proxy page, CSP before any view markup,
 * theme values that cannot escape their rule, links limited to https and this site, and a bridge that only listens to its frame. */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Window } from 'happy-dom'
import { createTestServer } from './vite-test-server.ts'
import { messageText, safeLink, SANDBOX_ATTR, SANDBOX_CONTENT_CSP, SANDBOX_FRAME_PATH, sandboxDocument, serverToolAllowed, themeCss } from '../src/public/sandbox/policy.ts'

const vite = await createTestServer({ configFile: path.join(import.meta.dirname, '../vite.config.ts'), server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' })
after(() => vite.close())
const SandboxAppFrame = (await vite.ssrLoadModule('/src/public/sandbox/SandboxAppFrame.tsx')).default as typeof import('../src/public/sandbox/SandboxAppFrame.tsx').default

test('the iframe is sandboxed to scripts only, never with allow-same-origin', () => {
  assert.equal(SANDBOX_ATTR, 'allow-scripts')
  const html = renderToStaticMarkup(createElement(SandboxAppFrame, { html: '<p>x</p>', title: '视图' }))
  assert.match(html, /<iframe[^>]* sandbox="allow-scripts"/)
  assert.doesNotMatch(html, /allow-same-origin|allow-top-navigation|allow-popups|srcdoc/)
  assert.match(html, /referrerPolicy="no-referrer"|referrerpolicy="no-referrer"/i)
  assert.equal(SANDBOX_FRAME_PATH, '/sandbox-frame.html')
})

test('the view CSP allows inline drawing and script, and no network, frames, forms or base', () => {
  for (const part of ["default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", 'img-src data: https:', 'font-src data:', "connect-src 'none'", "frame-src 'none'", "form-action 'none'", "base-uri 'none'"]) assert.ok(SANDBOX_CONTENT_CSP.includes(part), part)
  assert.doesNotMatch(SANDBOX_CONTENT_CSP, /\*|'self'|unsafe-eval/)
})

test('the CSP meta comes before any markup of the view, for fragments and full documents', () => {
  for (const view of ['<script>fetch("/api")</script>', '<!doctype html><html lang="en"><head><meta http-equiv="Content-Security-Policy" content="default-src *"></head><body>x</body></html>']) {
    const doc = sandboxDocument(view, { '--color-text-primary': '#252d6e' }, 'dark')
    const csp = doc.indexOf(SANDBOX_CONTENT_CSP), first = doc.indexOf(view.startsWith('<!') ? '<meta http-equiv="Content-Security-Policy" content="default-src *">' : view)
    assert.ok(csp > 0 && csp < first, view)
    assert.match(doc, /color-scheme:dark/)
  }
})

test('theme values that could close the rule or the style element are dropped', () => {
  const css = themeCss({ '--ok': '#fff', '--bad': 'red}</style><script>alert(1)</script>', 'not-var': 'x', '--semi': 'a;b' }, 'light')
  assert.equal(css, ':root{color-scheme:light;--ok:#fff}')
})

test('links: https anywhere or a path on this site; nothing else', () => {
  const origin = 'https://site.example'
  const table: [unknown, string | null][] = [
    ['https://github.com/x', 'https://github.com/x'], ['/entries?q=1', 'https://site.example/entries?q=1'],
    ['http://insecure.example', null], ['javascript:alert(1)', null], ['data:text/html,x', null], ['//cdn.example/x', 'https://cdn.example/x'],
    ['https://user:pass@evil.example', null], ['file:///etc/passwd', null], [42, null],
  ]
  for (const [raw, want] of table) assert.equal(safeLink(raw, origin), want, String(raw))
})

test('a message from the view is text only; host tools are closed until allow-listed', () => {
  assert.equal(messageText([{ type: 'text', text: ' 追问一下 ' }, { type: 'image', data: 'x' }]), '追问一下')
  assert.equal(messageText('nope'), '')
  assert.equal(serverToolAllowed('ask'), false)
})

test('the bridge transport ignores messages from any window but the frame', async () => {
  const win = new Window()
  const g = globalThis as Record<string, unknown>
  const saved = { window: g.window }
  g.window = win
  try {
    const { PostMessageTransport } = await import('@modelcontextprotocol/ext-apps/app-bridge')
    const frame = { postMessage() {} } as unknown as Window
    const other = { postMessage() {} } as unknown as Window
    const transport = new PostMessageTransport(frame as never, frame as never)
    const got: unknown[] = []
    transport.onmessage = m => got.push(m)
    await transport.start()
    const message = { jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: 10 } }
    win.dispatchEvent(new win.MessageEvent('message', { data: message, source: other as never }))
    win.dispatchEvent(new win.MessageEvent('message', { data: message, source: frame as never }))
    assert.deepEqual(got, [message])
    await transport.close()
  } finally { g.window = saved.window; await win.happyDOM.close() }
})
