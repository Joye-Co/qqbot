/** /about/architecture: public access, prerender shell, current VPS facts, and crawlable sections. */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { isSpaDocument, SPA_ROUTES } from '../../gateway/lib/spa-routes.js'
import { SITEMAP_PAGES } from '../../gateway/worker/sitemap.js'
import { architectureDocument, ARCHITECTURE_PAGE, ARCHITECTURE_TITLE } from '../architecture-shell.ts'
import {
  AI_BOT_COUNT, ARCHITECTURE_PATH, BOT_ROLES, CORE_IDEAS, ENTRY_CARDS, FLYWHEEL_STEPS, LAYERS, MESSAGE_FLOW_STEPS,
  NODE_PROCESS_NAMES, PIPELINE_STEPS, PRODUCTION_SERVICE_NAMES, RELEASE_ENVS, SANDBOX_SERVICE_NAME, SECTIONS,
  SERVICE_CARDS, TAKEAWAYS, heroStats,
} from '../src/public/architecture-data.ts'
import { documentTitle, parseRoute } from '../src/public/route.ts'

const REPO = path.resolve(import.meta.dirname, '../..')
const SITE = 'https://example.com'

const VPS_SERVICES = [
  { name: 'qqbot-app', file: 'deploy/vps/qqbot-app@.service', entry: 'src/server/qqbot-app.ts' },
  { name: 'qqbot-connector', file: 'deploy/vps/qqbot-connector@.service', entry: 'src/server/qqbot-connector.ts' },
  { name: SANDBOX_SERVICE_NAME, file: 'deploy/vps/qqbot-sandboxd.service', entry: '' },
] as const

function productionServiceNames(): string[] {
  return VPS_SERVICES.map(({ name, file, entry }) => {
    const text = fs.readFileSync(path.join(REPO, file), 'utf8')
    if (entry) assert.ok(text.includes(entry), `${file} starts ${entry}`)
    if (name === SANDBOX_SERVICE_NAME) assert.match(text, /SANDBOX_RUNTIME=runsc/)
    return name
  })
}

test('route: /about/architecture is a public page in SPA_ROUTES, SITEMAP_PAGES and the UI router', () => {
  assert.ok(SPA_ROUTES.includes(ARCHITECTURE_PATH))
  assert.equal(isSpaDocument(ARCHITECTURE_PATH), true)
  assert.deepEqual(parseRoute(ARCHITECTURE_PATH, ''), { page: 'architecture', id: '' })
  assert.equal(documentTitle('architecture'), '技术架构 · 夹夹')
  assert.ok(SITEMAP_PAGES.includes(ARCHITECTURE_PATH))
})

test('figures: hero numbers come from the VPS service lists and the page lists', () => {
  assert.deepEqual([...PRODUCTION_SERVICE_NAMES].sort(), productionServiceNames().sort())
  const stats = heroStats({ nodeProcessCount: NODE_PROCESS_NAMES.length, entryCount: ENTRY_CARDS.length, aiBotCount: AI_BOT_COUNT })
  assert.deepEqual(stats.map(s => s.value), ['1 群 1 agent', '2', '4', '1 + 5'])
  assert.equal(NODE_PROCESS_NAMES.length, 2)
  assert.equal(ENTRY_CARDS.length, 4)
  assert.equal(AI_BOT_COUNT, 5)
})

test('prerendered shell: og tags and canonical for /about/architecture', () => {
  const shell = '<!doctype html><html><head><title>夹夹</title><meta name="description" content="站点" /><meta property="og:title" content="夹夹" /></head><body><div id="root"></div></body></html>'
  const html = architectureDocument(shell, SITE)
  assert.match(html, new RegExp(`<title>${ARCHITECTURE_TITLE.replace('.', '\\.')}</title>`))
  assert.match(html, new RegExp(`<link rel="canonical" href="${SITE}${ARCHITECTURE_PATH}"`))
  assert.match(html, /property="og:title" content="技术架构 · 夹夹"/)
  assert.match(html, /property="og:url" content="https:\/\/example\.com\/about\/architecture"/)
  assert.ok(html.includes('id="architecture-ssr"'))
  assert.equal(ARCHITECTURE_PAGE, 'architecture.html')
})

test('source: architecture page does not mention secrets, internal hosts, or the retired Cloudflare topology', () => {
  const blob = ['ArchitecturePage.tsx', 'architecture-data.ts'].map(f => fs.readFileSync(path.join(REPO, 'dashboard-ui/src/public', f), 'utf8')).join('\n')
  assert.doesNotMatch(blob, /CONNECTOR_KEY|GATEWAY_KEY|database_id|@[a-z0-9.-]+\.(internal|local)/i)
  assert.doesNotMatch(blob, /qq\.example-owner|Mac mini|runner|\bprompt\b|@[\w.-]+\.(com|net)\b/i)
  assert.doesNotMatch(blob, /Cloudflare|Durable Object|\bD1\b|\bR2\b|\bWorkers?\b|PRODUCTION_WORKER_NAMES|WORKER_CARDS|1 群 1 DO/)
  const cfgPath = fs.existsSync(path.join(REPO, 'config.json'))
    ? path.join(REPO, 'config.json')
    : path.join(REPO, 'config.example.json')
  for (const id of fs.readFileSync(cfgPath, 'utf8').match(/\d{6,}/g) ?? []) {
    assert.doesNotMatch(blob, new RegExp(id), 'must not leak config numeric ids')
  }
})

test('structure: eight numbered sections in the reference order, each rendered by the page', () => {
  assert.deepEqual(SECTIONS.map(s => s.no), ['01', '02', '03', '04', '05', '06', '07', '08'])
  assert.deepEqual(SECTIONS.map(s => s.id), ['ideas', 'overview', 'message', 'workers', 'flywheel', 'entry', 'pipeline', 'takeaways'])
  const page = fs.readFileSync(path.join(REPO, 'dashboard-ui/src/public/ArchitecturePage.tsx'), 'utf8')
  for (const s of SECTIONS) assert.ok(page.includes(`<Section id="${s.id}">`), s.id)
  assert.match(page, /一个 QQ 群 agent，<br \/>是怎么搭起来的。/)
  assert.equal(CORE_IDEAS.length, 3)
  assert.equal(LAYERS.length, 4)
  assert.equal(MESSAGE_FLOW_STEPS.length, 6)
  assert.equal(SERVICE_CARDS.length, 3)
  assert.equal(FLYWHEEL_STEPS.length, 4)
  assert.equal(PIPELINE_STEPS.length, 6)
  assert.equal(RELEASE_ENVS.length, 3)
  assert.equal(BOT_ROLES.length, 6)
  assert.equal(TAKEAWAYS.length, 8)
  assert.match(SECTIONS[7].note, /8 条/)
})

test('facts: service cards cover every VPS service and the layers name the real storage and isolation', () => {
  assert.deepEqual(SERVICE_CARDS.flatMap(w => [...w.names]).sort(), [...PRODUCTION_SERVICE_NAMES].sort())
  const boxes = LAYERS.flatMap(l => l.boxes.map(b => b.title))
  for (const t of ['SQLite WAL', '本地对象存储', 'gVisor runsc', 'Langfuse', 'Caddy', 'qqbot-app', 'qqbot-connector', 'NapCat']) {
    assert.ok(boxes.includes(t), t)
  }
  assert.equal(boxes.includes('D1'), false)
  const sqlite = fs.readFileSync(path.join(REPO, 'src/server/sqlite.ts'), 'utf8')
  assert.match(sqlite, /journal_mode=WAL/)
  const caddy = fs.readFileSync(path.join(REPO, 'deploy/vps/Caddyfile.example'), 'utf8')
  assert.match(caddy, /reverse_proxy 127\.0\.0\.1:4100/)
  const sandbox = fs.readFileSync(path.join(REPO, 'deploy/vps/qqbot-sandboxd.service'), 'utf8')
  assert.match(sandbox, /SANDBOX_RUNTIME=runsc/)
})

test('crawlable: prerendered /about/architecture has body text, one h1 and at least 5 internal links without JS', async () => {
  const { analyzeHtml, findPii } = await import('../../scripts/crawl-check.mjs')
  const shell = '<!doctype html><html><head><title>夹夹</title></head><body><div id="root"></div></body></html>'
  const a = analyzeHtml(architectureDocument(shell, SITE), SITE)
  assert.equal(a.h1Count, 1)
  assert.ok([...a.text].length >= 200, `正文 ${[...a.text].length} 字`)
  assert.ok(a.links >= 5, `内部链接 ${a.links} 个`)
  assert.deepEqual(findPii(a.visible), [])
  const html = architectureDocument(shell, SITE)
  for (const s of SECTIONS) assert.ok(html.includes(s.title), s.title)
  for (const name of PRODUCTION_SERVICE_NAMES) assert.ok(html.includes(name), name)
  assert.doesNotMatch(html, /<script/)
})
