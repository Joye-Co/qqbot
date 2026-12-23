/** The workspace shell in real Chrome. On a phone the box and its send button are on the first screen, the top bar has
 * the drawer, search and 新对话, and the drawer reaches the knowledge base; nothing overflows sideways. On a desktop the
 * sidebar is there, folds to a rail, and its search opens the command palette. */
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

const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)

chromeLockedTest('工作台外壳：手机第一屏有输入框，抽屉能到知识库；桌面侧边栏可折叠、搜索可用', 300_000, async () => {
  const chromeBin = localChrome() ?? await downloadChrome()
  const apiPort = await freePort()
  const profile = mkdtempSync(path.join(tmpdir(), 'workspace-layout-'))
  const api: ChildProcess = spawn(process.execPath, [
    path.join(import.meta.dirname, 'mock-api-server.mjs'), '--dist', profile, '--data', path.join(import.meta.dirname, 'mock-showcase.json'), '--port', String(apiPort),
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  let vite: Awaited<ReturnType<typeof createTestServer>> | undefined
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    await waitForServer(api, { ready: mockDashboardReady(apiPort), url: `http://127.0.0.1:${apiPort}/api/public/meta` })
    await fetch(`http://127.0.0.1:${apiPort}/__mock/viewer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tier: 'visitor' }) })
    vite = await createTestServer({
      configFile: path.join(import.meta.dirname, '../vite.config.ts'), cacheDir: path.join(profile, 'vite'), logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, strictPort: false, watch: null, proxy: { '/api': `http://127.0.0.1:${apiPort}` } },
    })
    await vite.listen()
    const address = vite.httpServer?.address()
    const origin = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`
    browser = await chromium.launch({ executablePath: chromeBin, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] })

    for (const width of [320, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 844 } })
      await page.goto(`${origin}/`)
      const box = page.locator('#agent-input')
      await box.waitFor()
      await page.waitForFunction(() => !document.getElementById('app-boot'))
      const send = page.locator('button[aria-label="发送"]')
      const quickStarts = page.locator('[aria-label="快速开始"]')
      const boxRect = await box.boundingBox()
      const quickRect = await quickStarts.boundingBox()
      assert.ok(boxRect && quickRect, `${width}: missing box or quick starts`)
      assert.ok(quickRect.y + quickRect.height <= boxRect.y + 4, `${width}: quick starts should sit above the bottom composer (${JSON.stringify(quickRect)} vs ${JSON.stringify(boxRect)})`)
      assert.ok(boxRect.y > 500, `${width}: phone composer should stay anchored near the bottom (${JSON.stringify(boxRect)})`)
      for (const [name, el] of [['box', box], ['send', send]] as const) {
        const r = await el.boundingBox()
        assert.ok(r && r.y >= 0 && r.y + r.height <= 844, `${width}: ${name} is not on the first screen ${JSON.stringify(r)}`)
      }
      assert.equal(await noSideScroll(page), true, `${width}: / scrolls sideways`)
      for (const label of ['打开侧边栏', '搜索', '新对话']) assert.ok(await page.locator(`header button[aria-label="${label}"]`).isVisible(), `${width}: top bar lacks ${label}`)
      assert.equal(await page.locator('aside[aria-label="侧边栏"]').isVisible(), false, `${width}: the desktop sidebar shows on a phone`)
      await page.locator('header button[aria-label="打开侧边栏"]').click()
      const drawer = page.locator('[data-slot="sheet-content"]')
      await drawer.locator('nav[aria-label="主导航"] a', { hasText: '知识库' }).click()
      await page.waitForURL(`${origin}/entries`)
      await page.locator('nav[aria-label="知识库分类"]').waitFor()
      assert.equal(await noSideScroll(page), true, `${width}: /entries scrolls sideways`)
      await page.close()
    }

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    await page.goto(`${origin}/`)
    await page.locator('#agent-input').waitFor()
    const side = page.locator('aside[aria-label="侧边栏"]')
    assert.ok(((await side.boundingBox())?.width ?? 0) > 200, 'the sidebar is open on a desktop')
    assert.equal(await page.locator('header button[aria-label="打开侧边栏"]').isVisible(), false, 'no phone bar on a desktop')
    const nav = await side.locator('nav[aria-label="主导航"] a').allTextContents()
    assert.deepEqual(nav.slice(0, 2), ['工作台', '知识库'])
    assert.ok(nav.length === 3 && ['关于', '接入 MCP'].includes(nav[2]), JSON.stringify(nav))
    await side.locator('button[aria-label="搜索（快捷键 Ctrl K）"]').click()
    await page.getByRole('dialog').waitFor()
    await page.keyboard.press('Escape')
    await side.locator('button[aria-label="收起侧边栏"]').click()
    await page.waitForTimeout(400)
    assert.ok(((await side.boundingBox())?.width ?? 999) < 100, 'the sidebar folds to a rail')
    for (const path of ['/', '/entries', '/topics', '/interviews']) {
      await page.goto(`${origin}${path}`)
      await page.waitForLoadState('networkidle')
      assert.equal(await noSideScroll(page), true, `1440: ${path} scrolls sideways`)
    }
    await page.close()
  } finally {
    await browser?.close()
    await vite?.close()
    api.kill()
  }
})
