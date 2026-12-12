/** #827: on a phone the small links and buttons take a tap of at least 44×44 (the hit area may be
 * larger than what is drawn), and the first Tab on every page is 「跳到正文」, which moves focus to main. */
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, existsSync, mkdirSync, createWriteStream, readFileSync, openSync } from 'node:fs'
import { tmpdir, homedir, platform, arch } from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { pipeline } from 'node:stream/promises'
import type { ViteDevServer } from 'vite'
import { chromeLockedTest } from './chrome-locked-test.ts'
import { createTestServer } from './vite-test-server.ts'
import { mockDashboardReady, waitForServer } from './wait-for-server.ts'

function freePort() {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (!addr || typeof addr === 'string') { reject(new Error('no port')); return }
      const port = addr.port
      server.close(() => resolve(port))
    })
  })
}

function localChrome() {
  const candidates = [
    process.env.CHROME,
    '/usr/local/bin/google-chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].filter((item): item is string => !!item)
  return candidates.find(item => existsSync(item))
}

function chromePlatform() {
  if (platform() === 'darwin') return arch() === 'arm64' ? 'mac-arm64' : 'mac-x64'
  if (platform() === 'linux') return 'linux64'
  return null
}

/** Chrome for Testing's headless shell, cached under the user home so CI can run without sudo. */
async function downloadChrome() {
  const name = chromePlatform()
  if (!name) throw new Error(`no Chrome for ${platform()} ${arch()}; set CHROME`)
  const root = path.join(homedir(), '.cache', 'qqbot-chrome-for-testing')
  const binary = path.join(root, `chrome-headless-shell-${name}`, 'chrome-headless-shell')
  if (existsSync(binary)) return binary
  mkdirSync(root, { recursive: true })
  const index = await fetch('https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json')
  if (!index.ok) throw new Error(`chrome download list ${index.status}`)
  const listed = await index.json() as { channels: { Stable: { downloads: { 'chrome-headless-shell': { platform: string; url: string }[] } } } }
  const url = listed.channels.Stable.downloads['chrome-headless-shell'].find(item => item.platform === name)?.url
  if (!url) throw new Error(`no headless shell for ${name}`)
  const zip = path.join(root, 'chrome-headless-shell.zip')
  const file = await fetch(url)
  if (!file.ok || !file.body) throw new Error(`chrome download ${file.status}`)
  await pipeline(file.body, createWriteStream(zip))
  const { execFileSync } = await import('node:child_process')
  execFileSync('unzip', ['-qo', zip, '-d', root])
  if (!existsSync(binary)) throw new Error(`chrome extracted without ${binary}`)
  return binary
}

function cdp(wsUrl: string) {
  const ws = new WebSocket(wsUrl)
  let id = 0
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (reason: Error) => void }>()
  const open = new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve())
    ws.addEventListener('error', () => reject(new Error('chrome socket failed')))
  })
  ws.addEventListener('message', ev => {
    const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: unknown }
    if (msg.id && pending.has(msg.id)) {
      const waiter = pending.get(msg.id)!
      pending.delete(msg.id)
      if (msg.error) waiter.reject(new Error(JSON.stringify(msg.error)))
      else waiter.resolve(msg.result)
    }
  })
  return {
    async send(method: string, params: Record<string, unknown> = {}) {
      await open
      const msgId = ++id
      const result = new Promise((resolve, reject) => pending.set(msgId, { resolve, reject }))
      ws.send(JSON.stringify({ id: msgId, method, params }))
      return result as Promise<Record<string, unknown>>
    },
    close() { ws.close() },
  }
}

async function waitForChrome(port: number, child: ChildProcess) {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) return null
    try { return await (await fetch(`http://127.0.0.1:${port}/json/version`)).json() as { webSocketDebuggerUrl: string } }
    catch { await new Promise(resolve => setTimeout(resolve, 100)) }
  }
  return null
}

/** GitHub's Chrome sometimes exits before the port is up. One fresh profile is enough. */
async function startChrome(bin: string, dir: string) {
  let note = ''
  for (let attempt = 0; attempt < 2; attempt++) {
    const debugPort = await freePort()
    const logPath = path.join(dir, `chrome-${attempt}.log`)
    const child = spawn(bin, [
      '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
      '--no-first-run', '--no-default-browser-check',
      `--remote-debugging-port=${debugPort}`, `--user-data-dir=${path.join(dir, `chrome-${attempt}`)}`,
    ], { stdio: ['ignore', 'ignore', openSync(logPath, 'w')] })
    const version = await waitForChrome(debugPort, child)
    if (version) return { child, debugPort, version }
    child.kill()
    await new Promise(resolve => setTimeout(resolve, 200))
    note = existsSync(logPath) ? readFileSync(logPath, 'utf8').slice(-400) : ''
  }
  throw new Error(`chrome did not open a debugging port ${note}`)
}

const QA = '/qa/d50104aa-x'
// [route, selector, label]: each target's tap area is checked 20px above, below, left and right of its centre.
const TARGETS: [string, string, string][] = [
  ['/entries', 'footer nav a', '页脚链接'],
  [QA, 'nav[aria-label="面包屑"] a', '问答面包屑'],
  [QA, 'section[aria-label="原始讨论内容"] .sticky a', '← 列表'],
  [QA, 'section[aria-label="原始讨论内容"] button.text-link', '只看 TA 的提问'],
  ['/a/split-agents', 'nav[aria-label="面包屑"] a', '答案面包屑'],
  ['/a/split-agents', 'main button[aria-expanded]', '展开完整回答'],
  ['/a/split-agents', 'main a[href^="/qa/"]', '打开这组问答'],
  ['/search?q=agent', 'input[name="search-type"]', '类型单选'],
]

const PROBE = (selector: string) => `(() => {
  const els = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(el => el.getBoundingClientRect().width > 0)
  if (!els.length) return null
  const misses = []
  for (const el of els) {
    el.scrollIntoView({ block: 'center' })
    // A radio is tapped through its label, so the label row is the target.
    const target = el.closest('label') || el
    const r = target.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2
    for (const [x, y] of [[cx, cy - 20], [cx, cy + 20], [cx - 20, cy], [cx + 20, cy]]) {
      const hit = document.elementFromPoint(x, y)
      if (!hit || !(target === hit || target.contains(hit))) { misses.push((el.textContent || el.getAttribute('aria-label') || el.tagName).trim().slice(0, 12) + ' @' + Math.round(x - cx) + ',' + Math.round(y - cy)); break }
    }
  }
  return { count: els.length, misses }
})()`

chromeLockedTest('手机上的小链接和按钮点击区域至少 44px，第一个 Tab 是「跳到正文」', 300_000, async () => {
  const chromeBin = localChrome() ?? await downloadChrome()
  const apiPort = await freePort()
  const profile = mkdtempSync(path.join(tmpdir(), 'touch-targets-'))
  const dist = path.join(profile, 'dist')
  mkdirSync(dist)
  const api: ChildProcess = spawn(process.execPath, [
    path.join(import.meta.dirname, 'mock-api-server.mjs'),
    '--dist', dist,
    '--data', path.join(import.meta.dirname, 'mock-showcase.json'),
    '--port', String(apiPort),
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  let vite: ViteDevServer | undefined
  let chrome: ChildProcess | undefined
  let browser: ReturnType<typeof cdp> | undefined
  let page: ReturnType<typeof cdp> | undefined
  try {
    await waitForServer(api, {
      ready: mockDashboardReady(apiPort),
      url: `http://127.0.0.1:${apiPort}/api/public/meta`,
    })
    await fetch(`http://127.0.0.1:${apiPort}/__mock/viewer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tier: 'visitor' }) })
    vite = await createTestServer({
      configFile: path.join(import.meta.dirname, '../vite.config.ts'),
      cacheDir: path.join(profile, 'vite'),
      logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, strictPort: false, watch: null, proxy: { '/api': `http://127.0.0.1:${apiPort}` } },
    })
    await vite.listen()
    const address = vite.httpServer?.address()
    const webPort = address && typeof address === 'object' ? address.port : 0
    assert.ok(webPort, 'vite did not listen')
    const started = await startChrome(chromeBin, profile)
    chrome = started.child
    const { debugPort, version } = started
    browser = cdp(version.webSocketDebuggerUrl)
    const created = await browser.send('Target.createTarget', { url: 'about:blank' }) as { targetId: string }
    const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json() as { id: string; webSocketDebuggerUrl: string }[]
    const tab = list.find(item => item.id === created.targetId)
    assert.ok(tab, 'chrome tab missing')
    page = cdp(tab.webSocketDebuggerUrl)
    await page.send('Page.enable')

    await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
    const evaluate = async (expression: string) => ((await page!.send('Runtime.evaluate', { expression, returnByValue: true })).result as { value?: unknown }).value
    const settle = async (expression: string) => {
      for (let i = 0; i < 80; i++) {
        const value = await evaluate(expression)
        if (value) return value
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      return null
    }
    let last = ''
    for (const [route, selector, label] of TARGETS) {
      if (route !== last) { await page.send('Page.navigate', { url: `http://127.0.0.1:${webPort}${route}` }); last = route; await new Promise(resolve => setTimeout(resolve, 300)) }
      const found = await settle(PROBE(selector)) as { count: number; misses: string[] } | null
      assert.ok(found, `${label} (${route}) did not render`)
      assert.deepEqual(found.misses, [], `${label} (${route}) tap area is under 44px`)
    }

    for (const route of ['/', QA]) {
      await page.send('Page.navigate', { url: `http://127.0.0.1:${webPort}${route}` })
      await settle(`!!document.querySelector('main') && document.readyState === 'complete'`)
      await new Promise(resolve => setTimeout(resolve, 300))
      for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
      assert.equal(await evaluate('document.activeElement.textContent.trim()'), '跳到正文', `${route} first Tab`)
      for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r' } : {}) })
      assert.equal(await settle(`document.activeElement.tagName === 'MAIN' && document.activeElement.id`), 'main', `${route} 跳到正文 did not move focus to main`)
    }
  } finally {
    page?.close()
    browser?.close()
    chrome?.kill()
    api.kill()
    await vite?.close()
  }
})
