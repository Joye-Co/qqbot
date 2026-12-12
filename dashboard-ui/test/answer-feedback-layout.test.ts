/** #1489: the pinned 赞/踩 row of the newest answer must not hide the end of the answer. Measured in real Chrome, because
 * the overlap only exists in a real layout. Where the answer ends (its bubble's bottom edge reaches the bottom of the
 * screen, or of the workspace's list) and at the very end of the scroll, the last paragraph stays above the row, with the
 * 点踩 reasons open too. At 390 (the /search page and the workspace) and at 1280. */
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { chromium, type Page } from 'playwright-core'
import { downloadChrome, freePort, localChrome } from './chrome-page.ts'
import { chromeLockedTest } from './chrome-locked-test.ts'
import { createTestServer } from './vite-test-server.ts'
import { mockDashboardReady, waitForServer } from './wait-for-server.ts'

const LONG = '模拟长回答'
type Spot = { clear: number; rowTop: number; rowBottom: number; bubbleBottom: number; paraBottom: number; stuck: boolean }

/** Scrolls `scroller` (the page when null) so the bubble's bottom edge is at the scroller's bottom edge, or to the very end, and measures. */
async function measure(page: Page, where: 'bubble-bottom' | 'end', inPanel: boolean): Promise<Spot> {
  return page.evaluate(({ where, inPanel }) => {
    const panel = inPanel ? document.querySelector('section[aria-label="问夹夹"]') : null
    const scroller = panel ? panel.querySelector<HTMLElement>('.overflow-y-auto')! : null
    const bubble = [...document.querySelectorAll<HTMLElement>('.prose-roomy')].at(-1)!
    const row = document.querySelector<HTMLElement>('[data-feedback="latest"]')!
    const para = [...bubble.querySelectorAll('p')].at(-1)!
    const edge = () => scroller ? scroller.getBoundingClientRect().bottom : window.innerHeight
    if (where === 'end') { if (scroller) scroller.scrollTop = scroller.scrollHeight; else window.scrollTo(0, document.documentElement.scrollHeight) }
    else {
      const delta = bubble.getBoundingClientRect().bottom - edge()
      if (scroller) scroller.scrollTop += delta; else window.scrollBy(0, delta)
    }
    const r = row.getBoundingClientRect(), b = bubble.getBoundingClientRect(), p = para.getBoundingClientRect()
    return { clear: r.top - p.bottom, rowTop: r.top, rowBottom: r.bottom, bubbleBottom: b.bottom, paraBottom: p.bottom, stuck: getComputedStyle(row).position === 'sticky' }
  }, { where, inPanel })
}

function check(spot: Spot, label: string) {
  assert.equal(spot.stuck, true, `${label}: the newest answer's feedback row is no longer pinned`)
  assert.ok(spot.clear >= 0, `${label}: the last paragraph runs ${(-spot.clear).toFixed(1)}px under the feedback row`)
  assert.ok(spot.rowBottom <= spot.bubbleBottom + 1, `${label}: the row hangs ${(spot.rowBottom - spot.bubbleBottom).toFixed(1)}px below the answer`)
}

chromeLockedTest('固定的反馈行不盖住最新回答的最后一段（390 的搜索页和工作台、1280）', 240_000, async () => {
  const chromeBin = localChrome() ?? await downloadChrome()
  const apiPort = await freePort()
  const profile = mkdtempSync(path.join(tmpdir(), 'answer-feedback-layout-'))
  const api: ChildProcess = spawn(process.execPath, [
    path.join(import.meta.dirname, 'mock-api-server.mjs'),
    '--dist', profile,
    '--data', path.join(import.meta.dirname, 'mock-showcase.json'),
    '--port', String(apiPort),
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  let vite: Awaited<ReturnType<typeof createTestServer>> | undefined
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    await waitForServer(api, { ready: mockDashboardReady(apiPort), url: `http://127.0.0.1:${apiPort}/api/public/meta` })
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
    const origin = `http://127.0.0.1:${webPort}`
    const setViewer = (tier: 'visitor' | 'email') => fetch(`http://127.0.0.1:${apiPort}/__mock/viewer`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tier }) })
    browser = await chromium.launch({ executablePath: chromeBin, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] })

    for (const width of [390, 1280]) {
      const page = await browser.newPage({ viewport: { width, height: 844 } })
      // The /search page: the answer under the results, the page itself scrolls.
      await setViewer('visitor')
      await page.goto(`${origin}/search?q=${encodeURIComponent(LONG)}`, { waitUntil: 'networkidle' })
      await page.getByRole('button', { name: /让夹夹回答|免费问夹夹/ }).first().click()
      await page.locator('[data-feedback="latest"]').waitFor({ timeout: 30_000 })
      check(await measure(page, 'bubble-bottom', false), `${width} /search 回答结束处`)
      check(await measure(page, 'end', false), `${width} /search 滚到底`)
      await page.close()

      // The workspace: its own list scrolls. Open the 点踩 reasons too, which make the row taller.
      await setViewer('email')
      const panelPage = await browser.newPage({ viewport: { width, height: 844 } })
      await panelPage.goto(`${origin}/`)
      await panelPage.locator('#agent-input').waitFor()
      await panelPage.locator('#agent-input').fill(LONG)
      await panelPage.keyboard.press('Enter')
      await panelPage.locator('[data-feedback="latest"]').waitFor({ timeout: 30_000 })
      check(await measure(panelPage, 'bubble-bottom', true), `${width} 工作台 回答结束处`)
      check(await measure(panelPage, 'end', true), `${width} 工作台 滚到底`)
      await panelPage.locator('[data-feedback="latest"] button[aria-label="没用"]').click()
      await panelPage.locator('[data-feedback="latest"] [role="group"]').waitFor()
      await panelPage.waitForTimeout(200)
      check(await measure(panelPage, 'bubble-bottom', true), `${width} 工作台 点踩后 回答结束处`)
      check(await measure(panelPage, 'end', true), `${width} 工作台 点踩后 滚到底`)
      await panelPage.close()
    }
  } finally {
    await browser?.close()
    await vite?.close()
    api.kill()
  }
})
