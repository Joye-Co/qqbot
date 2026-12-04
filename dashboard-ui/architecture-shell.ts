// Prerendered shell for /about/architecture (#1062): crawlers get title, description and Open Graph without JS.
import fs from 'node:fs'
import path from 'node:path'
import { applyQaDocument } from '../gateway/lib/qa-document.js'
import { publicNavHtml } from '../gateway/lib/public-nav.js'
import { SITE_BRAND } from './src/brand/site-brand.ts'
import {
  ARCHITECTURE_PATH, CORE_IDEAS, ENTRY_CARDS, FLYWHEEL_STEPS, LAYERS, MESSAGE_FLOW_STEPS, PIPELINE_STEPS, SECTIONS, SERVICE_CARDS, TAKEAWAYS,
} from './src/public/architecture-data.ts'

export const ARCHITECTURE_PAGE = 'architecture.html'
export const ARCHITECTURE_TITLE = `技术架构 · ${SITE_BRAND.botName}`
export const ARCHITECTURE_DESCRIPTION =
  `${SITE_BRAND.botName}如何把 QQ 群 agent、服务端运行时与 ${SITE_BRAND.siteDomain} 公开站拼在一起：数据流向、组件分工与发布方式（不含实现细节）。`

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))
const WRAP = 'style="max-width:40rem;margin:2rem auto;padding:0 1.25rem;font:18px/1.7 sans-serif;color:#1c1915"'
const section = (id: string, title: string, body: string) => `<section id="${id}"><h2>${esc(title)}</h2>${body}</section>`
const list = (items: string[]) => `<ul>${items.map(i => `<li>${i}</li>`).join('')}</ul>`

/** What a crawler reads at /about/architecture without running the app. Built from the same data the page renders; React replaces it inside #root. */
export function architectureArticle(): string {
  const note = (id: string) => `<p>${esc(SECTIONS.find(s => s.id === id)!.note)}</p>`
  const title = (id: string) => SECTIONS.find(s => s.id === id)!.title
  let out = `<article id="architecture-ssr" ${WRAP}><h1 style="font-size:1.6rem;line-height:1.35">技术架构：一个 QQ 群 agent 是怎么搭起来的</h1><p>${esc(ARCHITECTURE_DESCRIPTION)}</p>`
  out += publicNavHtml(ARCHITECTURE_PATH)
  out += section('ideas', title('ideas'), note('ideas') + list(CORE_IDEAS.map(i => `<strong>${esc(i.title)}</strong>：${esc(i.body)}`)))
  out += section('overview', title('overview'), note('overview') + list(LAYERS.map(l => `<strong>${esc(l.label)}</strong>（${esc(l.sub || '存储与模型')}）：${l.boxes.map(b => `${esc(b.title)}，${esc(b.sub)}`).join('；')}`)))
  out += section('message', title('message'), note('message') + `<ol>${MESSAGE_FLOW_STEPS.map(s => `<li><strong>${esc(s.title)}</strong>：${esc(s.hint)}</li>`).join('')}</ol>`)
  out += section('workers', title('workers'), note('workers') + list(SERVICE_CARDS.map(w => `<strong>${esc(w.names.join('、'))}</strong>：${esc(w.line)}（${esc(w.meta)}）`)))
  out += section('flywheel', title('flywheel'), note('flywheel') + `<ol>${FLYWHEEL_STEPS.map(s => `<li><strong>${esc(s.title)}</strong>：${esc(s.body)}</li>`).join('')}</ol>`)
  out += section('entry', title('entry'), note('entry') + list(ENTRY_CARDS.map(e => `<strong>${esc(e.tag)}</strong> ${esc(e.title)}：${esc(e.body)}`)))
  out += section('pipeline', title('pipeline'), note('pipeline') + list(PIPELINE_STEPS.map(s => `<strong>${esc(s.title)}</strong>：${esc(s.note)}`)))
  out += section('takeaways', title('takeaways'), note('takeaways') + list(TAKEAWAYS.map(t => `<strong>${esc(t.title)}</strong>：${esc(t.body)}`)))
  return `${out}</article>`
}

export function architectureDocument(indexHtml: string, site: string): string {
  return applyQaDocument(indexHtml, {
    title: ARCHITECTURE_TITLE,
    description: ARCHITECTURE_DESCRIPTION,
    canonical: `${site}${ARCHITECTURE_PATH}`,
    article: architectureArticle(),
    noindex: false,
  })
}

export function architectureShell({ url }: { root: string; url: string }) {
  return {
    name: 'architecture-shell',
    writeBundle(options: { dir?: string }) {
      const index = options.dir && path.join(options.dir, 'index.html')
      if (!index || !fs.existsSync(index)) return
      fs.writeFileSync(path.join(options.dir!, ARCHITECTURE_PAGE), architectureDocument(fs.readFileSync(index, 'utf8'), url))
    },
  }
}
