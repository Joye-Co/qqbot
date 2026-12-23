/** #1359: the entry chunk carries the shell and the workspace; other public pages, the markdown renderer, the canvas with its
 * sandbox and the MCP Apps bridge load on demand. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { brotliSize, entryChunk, initialChunks, readonlyBuild } from './bundle-graph.ts'
import { runEntry } from './bundle-dom.ts'

// Measured at 432b7d8 (#1344 merged): entry chunk 760,891 bytes, 186,203 brotli (quality 11, node:zlib defaults).
const BASELINE_ENTRY_BROTLI = 186_203
const BASELINE_ENTRY_BYTES = 760_891
const PAGES = ['CanvasPanel', 'QaPage', 'CommunityPage', 'PicksPage', 'InterviewsPage', 'ReportsPage', 'TrendsPage', 'AboutPage', 'LibraryPage', 'TopicsPage', 'EntryPage', 'ContributorPage', 'SearchPage', 'LoginPage', 'AccountPage', 'BindPage', 'WorkspacePage', 'ProfilePage', 'UpdatesPage', 'WeeklyPage', 'McpPage']
// A string that only the markdown renderer (SafeMarkdown) contains.
const MARKDOWN_MARKER = '[图片不公开展示]'

test('public pages other than home, and the markdown renderer, are not in the initial load', { timeout: 120_000 }, async () => {
  const dir = readonlyBuild()
  const initial = initialChunks(dir)
    const entry = entryChunk(dir)
    const read = (file: string) => fs.readFileSync(path.join(dir, file), 'utf8')
    const all = fs.readdirSync(path.join(dir, 'assets')).filter(f => f.endsWith('.js')).map(f => `assets/${f}`)

    for (const page of PAGES) {
      const files = all.filter(f => path.basename(f).startsWith(`${page}-`))
      assert.equal(files.length, 1, `${page} is its own chunk`)
      assert.ok(!initial.includes(files[0]), `${page} is not loaded up front`)
      assert.ok(read(entry).includes(path.basename(files[0])), `the entry reaches ${page} through a dynamic import`)
    }
    const markdown = all.filter(f => read(f).includes(MARKDOWN_MARKER))
    assert.equal(markdown.length, 1, 'the markdown renderer is one chunk')
    assert.ok(!initial.includes(markdown[0]), 'the markdown renderer is not loaded up front')
    const bridge = all.filter(f => /^app-bridge-/.test(path.basename(f)))
    assert.equal(bridge.length, 1, 'the MCP Apps bridge is one chunk')
    assert.ok(!initial.includes(bridge[0]) && !read(entry).includes(path.basename(bridge[0])), 'the bridge loads from the canvas, not from the entry')
    assert.ok(!all.some(f => read(f).includes('@copilotkit')), 'no CopilotKit code is shipped')

    // The gate is on the entry chunk, as in #1341; sizes for the other initial chunks are reported in the PR.
    const entrySize = fs.statSync(path.join(dir, entry)).size
    assert.ok(entrySize <= BASELINE_ENTRY_BYTES * 0.6, `entry chunk is ${entrySize} bytes, over 60% of ${BASELINE_ENTRY_BYTES}`)
    const entryBrotli = brotliSize(dir, [entry])
    assert.ok(entryBrotli <= BASELINE_ENTRY_BROTLI * 0.6, `entry chunk is ${entryBrotli} brotli bytes, over 60% of ${BASELINE_ENTRY_BROTLI}`)

    // Runtime: the home route renders without any page chunk; a deferred page chunk is fetched when its route is visited.
    const answer = (pathname: string) => pathname.startsWith('/api/public/entry-stats') ? { entries: 0 } : { items: [], total: 0, page: 1, pageSize: 20 }
    const { root, waitFor, win } = await runEntry(dir, entry, 'http://127.0.0.1/about', answer)
    await waitFor(() => /<h1/.test(root.innerHTML) && !root.innerHTML.includes('加载中'))
    assert.ok(!root.innerHTML.includes('加载中'), 'the About page replaced the loading skeleton')
    assert.ok(win.document.querySelector('main')?.textContent?.length, 'the About page rendered text')
})
