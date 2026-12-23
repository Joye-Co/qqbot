/** Loopback-only mock of the dashboard API for offline UI regression checks.
 * Serves a built UI directory plus fully synthetic API data. Failure modes are
 * injected through POST /__mock/rules; no real data, credentials or models.
 * `--data <file>` swaps in a dataset of topics, entries and Q&As that belong together
 * (test/mock-showcase.json is the synthetic one used for screenshots). A dataset may also carry
 * `interviews`, `stats` (the entry-stats body as is) and `reports` (each with `daysAgo` instead of dates).
 * test/mock-worst.json, mock-empty.json and mock-one.json are break-ui's worst-case, empty and single-item sets.
 * `--switch "示例数据=4319,最坏情况=4321"` adds a bottom bar to every page that reopens the same path on
 * another mock instance, one per dataset (dev only; the production build has no such bar). */
import crypto from 'node:crypto'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { MCP_MINUTE_LIMIT, PLANS, nextResetAt } from '../../gateway/worker/mcp-quota.js'
import { legacyQaId, legacyQaPathId, parseQaPermalink, qaCanonicalPath, qaRedirectTarget } from '../../gateway/lib/qa-permalink.js'
import { SANDBOX_FRAME_HEADERS, SANDBOX_FRAME_HTML, SANDBOX_FRAME_PATH } from '../../gateway/lib/sandbox-frame.js'
import { syntheticModelMetrics } from '../src/admin/model-metrics.ts'

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, arg, i, all) => (arg.startsWith('--') ? [...pairs, [arg.slice(2), all[i + 1]]] : pairs), []))
const dist = path.resolve(args.dist ?? 'build'), port = Number(args.port ?? 4319)
// --switch "名字=端口,…": one mock instance per dataset; the bar reopens the current path on another one.
const SWITCH = args.switch ? args.switch.split(',').map(pair => { const at = pair.lastIndexOf('='); return { label: pair.slice(0, at).trim(), port: Number(pair.slice(at + 1)) } }) : null
const switchScript = () => `(() => {
  const states = ${JSON.stringify(SWITCH)}, here = Number(location.port)
  const bar = document.createElement('nav')
  bar.setAttribute('aria-label', '测试数据')
  bar.style.cssText = 'position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2147483647;display:flex;gap:2px;padding:3px;border-radius:10px;background:#e5e5e5;font:13px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;box-shadow:0 1px 3px rgba(0,0,0,.12)'
  for (const s of states) {
    const a = document.createElement('a')
    a.textContent = s.label
    a.href = location.protocol + '//' + location.hostname + ':' + s.port + location.pathname + location.search + location.hash
    a.addEventListener('click', e => { e.stopPropagation(); e.preventDefault(); location.href = location.protocol + '//' + location.hostname + ':' + s.port + location.pathname + location.search + location.hash }, true)
    a.style.cssText = 'padding:7px 10px;border-radius:7px;white-space:nowrap;text-decoration:none;color:' + (s.port === here ? '#111;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.15)' : '#555')
    if (s.port === here) a.setAttribute('aria-current', 'true')
    bar.append(a)
  }
  document.body.append(bar)
})()`
let rules = [], log = [], authed = true
// { topics, entries: [{ ...entry, topicId }], conversations: [qa] }; entries cite conversation ids.
const dataset = args.data ? JSON.parse(fs.readFileSync(path.resolve(args.data), 'utf8')) : null
// Assignment order is the message id, so the smallest id keeps the 8-character prefix.
const qaCodes = new Map(), qaCodeUsed = new Set()
function assignQaCode(messageId) {
  const id = String(messageId ?? '').toLowerCase()
  if (!/^[a-f0-9]{24}$/.test(id)) throw new Error('qa id')
  const existing = qaCodes.get(id)
  if (existing) return existing
  const candidates = []
  for (let n = 8; n <= 23; n++) candidates.push(id.slice(0, n))
  for (let n = 1; n <= 64; n++) candidates.push(crypto.createHash('sha256').update(`${id}:${n}`).digest('hex').slice(0, 8))
  for (const code of candidates) {
    if (!qaCodeUsed.has(code)) { qaCodes.set(id, code); qaCodeUsed.add(code); return code }
  }
  throw new Error('qa code exhausted')
}
if (dataset?.conversations) {
  for (const item of dataset.conversations.filter(c => /^[a-f0-9]{24}$/.test(c.id)).sort((a, b) => a.id < b.id ? -1 : 1)) assignQaCode(item.id)
}

const qa = (id, text, t = '2026-09-21T02:00:00Z') => ({ kind: 'qa', id, t, linkedBy: 'recorded', question: { id: `${id}-q`, t, role: 'user', speaker: '群友1', text: `${text}：这是一个合成问题` }, answer: { id: `${id}-a`, t, role: 'bot', speaker: 'bot', text: `${text}：这是一个合成回答` } })
const knowledge = n => ({ id: `k${n}`, topic: `合成精华 ${n}`, summary: `合成精华摘要 ${n}`, kind: 'qa', confidence: 'high', sourceIds: [`c${n}-q`] })
const searchKnowledge = () => [
  knowledge(1),
  { id: 'k-project', topic: '项目怎么准备', summary: '先讲清谁需要这个项目，再讲取舍。', kind: 'qa', confidence: 'high', sourceIds: ['c1-q'] },
  { id: 'k-route', topic: '一份学习路线', summary: '先概念，再做一个小项目。', kind: 'discussion', confidence: 'high', sourceIds: ['c2-q'] },
]
const message = (id, text) => ({ id, t: '2026-09-21T02:00:00Z', role: 'user', speaker: '群友2', text, approved: true })
const page = (items, extra = {}) => ({ items, total: items.length, page: 1, pageSize: 15, ...extra })
// #1619: /mcp（含「装上 skill」）只在 meta.mcpEnabled === true 时出现，和线上同一开关。
const meta = () => ({ enabled: true, historyStartDate: '2026-09-05', description: '', limitations: '', deletionNotice: '合成反馈说明', mcpEnabled: args.mcp !== 'off', join: { text: '合成示例：在示例平台搜索群名申请加入，申请理由写一句你最近在学什么。', url: 'https://join.example.test/', label: '申请加入' }, automation: { enabled: true, state: 'ok', schedule: 'hourly', lastUpdate: '2026-09-21T10:00:00Z', lastIngestedAt: '2026-09-21T10:05:00Z', lastPublishedAt: '2026-09-21T09:00:00Z' } })

const TOPICS = dataset?.topics ?? [
  { id: 'agent-engineering', name: 'Agent 工程', intro: '示例简介：从概念开始，到设计、上下文与记忆，最后是评测。', steps: ['先搞清概念', '设计', '评测与调试'] },
  { id: 'coding-tools', name: '编程工具与选型', intro: '', steps: [] },
  { id: 'career-learning', name: '求职与学习', intro: '', steps: [] },
]
const TITLES = ['', '示例：什么时候该拆成多个 agent？', '示例：什么是 repo harness？', '示例：coding agent 怎么选？', '示例：实习第一周就用 AI 写代码好不好？', '示例：一个开源 agent 框架值不值得看？', '示例：AI 应用岗的项目怎么准备？', '示例：大厂和创业公司的 AI 岗位有什么不同？']
const entry = (n, over = {}) => ({ id: `e${n}`, title: TITLES[n], conclusion: `合成结论 ${n}：能不上就别上，先把单个流程做好。`, points: [`合成要点 ${n}-1`, `合成要点 ${n}-2`], type: 'method', discussion: null, topic: { id: 'agent-engineering', name: 'Agent 工程' }, step: n % 3, stepName: TOPICS[0].steps[n % 3], asOf: `2026-09-${String(10 + n).padStart(2, '0')}`, mayExpire: false, featured: true, sourceIds: [n === 1 ? 'c1' : 'c3'], relatedIds: [], createdAt: `2026-09-${String(10 + n).padStart(2, '0')}T02:00:00Z`, updatedAt: `2026-09-${String(10 + 2 * n).padStart(2, '0')}T02:00:00Z`, ...over })
const fromDataset = e => { const t = dataset.topics.find(x => x.id === e.topicId), { topicId: _, ...rest } = e; return { discussion: null, relatedIds: [], mayExpire: false, featured: false, ...rest, topic: t ? { id: t.id, name: t.name } : null, step: t && e.step != null ? e.step : null, stepName: t && e.step != null ? t.steps[e.step] : null } }
const ENTRIES = (dataset ? dataset.entries.map(fromDataset) : [
  entry(1, { relatedIds: ['e2', 'e5'] }),
  entry(2, { type: 'concept' }),
  entry(3, { type: 'comparison', mayExpire: true, topic: { id: 'coding-tools', name: '编程工具与选型' }, step: null, stepName: null }),
  entry(4, { type: 'discussion', discussion: { sides: [{ label: '合成一方', reasons: ['合成理由 A1', '合成理由 A2'] }, { label: '合成另一方', reasons: ['合成理由 B1'] }], consensus: '合成共识' }, topic: null, step: null, stepName: null, sourceIds: ['c1', 'm1'] }),
  entry(5, { type: 'link', mayExpire: true }),
  entry(6, { type: 'career', topic: { id: 'career-learning', name: '求职与学习' }, step: null, stepName: null }),
  entry(7, { type: 'industry', topic: null, step: null, stepName: null }),
]).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
const summary = e => { const { revisions: _, ...rest } = e; return rest }
// #734: one synthetic member's attribution setting; everyone else keeps a pseudonym.
let ATTRIBUTION = null
// #741: synthetic levels. The signed-in member is 奶龙23号 (群友1 in the plain data) and may hide theirs.
const LEVEL_NAMES = { 1: '路过', 2: '踩坑人', 3: '填坑人', 4: '引路人' }
const lv = (rank, months) => ({ rank, name: LEVEL_NAMES[rank], months })
let LEVEL_HIDDEN = false, LEVEL_SEEN = 1
const MY_LEVEL = lv(3, 7)
const levelOf = speaker => {
  if (['奶龙23号', '群友1'].includes(speaker) || speaker === ATTRIBUTION?.name) return LEVEL_HIDDEN ? undefined : MY_LEVEL
  let h = 0
  for (const ch of String(speaker)) h = (h * 31 + ch.codePointAt(0)) % 997
  return lv(1 + (h % 4), 1 + (h % 23))
}
const withLevel = m => m?.role === 'user' && levelOf(m.speaker) ? { ...m, level: levelOf(m.speaker) } : m
const conversationLevels = c => c?.kind === 'qa' ? { ...c, question: withLevel(c.question) } : c?.kind === 'standalone' ? { ...c, message: withLevel(c.message) } : c
const contributorsFor = () => [ATTRIBUTION?.enabled ? { name: ATTRIBUTION.name, profile: ATTRIBUTION.name } : { name: '奶龙23号' }, { name: '奶龙8号' }, { name: '奶龙415号' }]
  .map(c => levelOf(c.name) ? { ...c, level: levelOf(c.name) } : c)
function contributorPage(p) {
  const name = p.get('name') ?? ''
  if (!name || [...p.keys()].some(k => k !== 'name')) return [400, { error: '参数无效' }]
  if (!ATTRIBUTION?.enabled || ATTRIBUTION.name !== name) return [404, { error: '没有这位贡献者' }]
  const mine = ENTRIES.slice(0, 3).map(summary)
  return { name, link: ATTRIBUTION.link, entries: mine, total: mine.length, ...(LEVEL_HIDDEN ? {} : { level: MY_LEVEL }) }
}
function entries(p) {
  if (p.get('id')) { const e = ENTRIES.find(x => x.id === p.get('id')); return e ? page([{ ...e, revisions: [{ at: e.createdAt, summary: '根据合成问答创建' }, { at: e.updatedAt, summary: '合并了一次合成追问' }], contributors: contributorsFor() }]) : [404, { error: '内容暂不可用' }] }
  const q = p.get('q'), size = Number(p.get('pageSize') ?? 20), n = Number(p.get('page') ?? 1)
  const matched = ENTRIES.filter(e => (!p.get('type') || e.type === p.get('type')) && (!q || (e.title + e.conclusion).includes(q)) && (!p.get('from') || e.updatedAt.slice(0, 10) >= p.get('from')) && (!p.get('to') || e.updatedAt.slice(0, 10) <= p.get('to')) && (!p.get('source') || e.sourceIds.some(id => p.get('source').split(',').includes(id))))
  const hits = !p.get('topic') ? matched : p.get('topic') === 'unclassified' ? matched.filter(e => !e.topic) : matched.filter(e => e.topic?.id === p.get('topic'))
  const body = { items: hits.slice((n - 1) * size, n * size).map(summary), total: hits.length, page: n, pageSize: size }
  if (!q) return body
  const topicCounts = {}
  for (const e of matched) topicCounts[e.topic?.id ?? 'unclassified'] = (topicCounts[e.topic?.id ?? 'unclassified'] ?? 0) + 1
  return { ...body, topicCounts }
}
// Interviews (#224): a few synthetic ones; the first two questions of the first link entries, and two
// questions recur so the "反复被问到的题" aside has rows.
const iv = (n, over) => ({ id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, title: `合成面经 ${n}`, company: '示例公司', role: '前端', round: '一面', date: '2026-09', questions: ['示例：讲一个你做过的 agent 项目', '示例：什么时候该把 agent 拆成多个？', '示例：手写一个防抖函数'], reverseQuestions: ['示例：团队现在最大的挑战是什么？'], experience: ['示例经验：先讲取舍，再讲细节。'], ...over })
const INTERVIEWS = dataset?.interviews ? dataset.interviews.map((v, i) => iv(i + 1, v)) : [
  iv(1),
  iv(2, { company: '另一家示例公司', role: '后端', round: '二面', questions: ['示例：什么时候该把 agent 拆成多个？', '示例：Redis 持久化有哪几种'] }),
  iv(3, { company: '示例创业公司', role: 'AI 应用', round: 'HR 面', questions: ['示例：手写一个防抖函数', '示例：为什么想来创业公司'] }),
]
// The entry sharing the most words with a question (at least three), a cruder take on the server's matcher.
const match = text => { const q = grams(text); let best = null, most = 2; for (const e of ENTRIES) { const n = [...grams(e.title)].filter(g => q.has(g)).length; if (n > most) { best = e; most = n } } return best && { id: best.id, title: best.title, type: best.type } }
function interviews(p) {
  if (p.get('view') === 'recurring') return { items: [{ text: '示例：什么时候该把 agent 拆成多个？', count: 2, entry: match('什么时候该把 agent 拆成多个') }, { text: '示例：手写一个防抖函数', count: 2, entry: match('手写防抖函数') }] }
  if (p.get('id')) { const v = INTERVIEWS.find(x => x.id === p.get('id')); return v ? { items: [v], total: 1, related: Object.fromEntries(v.questions.flatMap((q, i) => { const e = match(q.replace(/^示例：/, '')); return e ? [[i, [e]]] : [] })) } : [404, { error: '面经不存在或已撤回' }] }
  const q = p.get('q') ?? '', facet = key => [...new Set(INTERVIEWS.map(v => v[key]).filter(Boolean))].sort()
  const hits = INTERVIEWS.filter(v => (!q || JSON.stringify(v).includes(q)) && ['company', 'role', 'round'].every(k => !p.get(k) || v[k] === p.get(k)))
  return { items: hits, total: hits.length, page: 1, companies: facet('company'), roles: facet('role'), rounds: facet('round') }
}

// Admin side of entries (#218-#220): drafts, a pending revision on e1, two pick nominations.
const toAdmin = (e, over = {}) => { const { topic, stepName: _stepName, ...rest } = e; return { ...rest, topicId: topic?.id ?? null, status: 'published', featured: true, revisions: [{ at: e.createdAt, summary: '根据合成问答创建' }], pending: null, ...over } }
const ADMIN = dataset ? ENTRIES.map(e => toAdmin(e, { featured: e.featured })) : [
  toAdmin(entry(11, { title: '示例：Agent 评测要多少条才有用？', type: 'method', updatedAt: '2026-09-30T03:00:00Z' }), { status: 'draft', featured: false, sourceIds: ['c1', 'c2'] }),
  toAdmin(entry(12, { title: '示例：一个新的命令行工具值不值得换？', type: 'link', mayExpire: true, updatedAt: '2026-09-29T08:00:00Z' }), { status: 'draft', featured: false }),
  toAdmin(entry(13, { title: '示例：什么是上下文工程？', type: 'concept', topic: null, updatedAt: '2026-09-28T08:00:00Z' }), { status: 'draft', featured: false }),
  ...ENTRIES.map(e => toAdmin(e)),
]
if (!dataset) ADMIN.find(e => e.id === 'e1').pending = { input: { ...ADMIN.find(e => e.id === 'e1'), title: '示例：什么时候该拆成多个 agent？（补充了成本）', points: ['合成要点 1-1', '合成要点 1-2', '新增：多 agent 通常更费 token'] }, summary: '合并了一组追问，补充了一条要点', at: '2026-09-30T05:00:00Z' }
const NOMINATIONS = dataset ? [] : [
  { entryId: 'e2', reason: '概念讲得清楚，新人常问', nominatedAt: '2026-09-30T01:00:00Z', decision: null, decidedAt: null },
  { entryId: 'e5', reason: '读完能判断要不要花时间看这个项目', nominatedAt: '2026-09-30T01:00:00Z', decision: null, decidedAt: null },
]
if (!dataset) ADMIN.find(e => e.id === 'e12').conclusion = '你可以先在一个小项目里试一周，再决定换不换。'
// Automatic checks (#228), a synthetic stand-in for src/entries/checks.ts.
const ASKER = /你(?:可以|的|要|需要|应该|先)|楼主|题主|@/
function checks(e) {
  const texts = [e.title, e.conclusion, ...e.points], asker = texts.map(t => ASKER.exec(t)?.[0]).find(Boolean), missing = e.sourceIds.filter(id => id === 'unpublished').length
  return [
    { kind: 'privacy', ok: true, note: '没有发现联系方式、密钥或“请勿公开”' },
    { kind: 'sources', ok: !missing, note: missing ? `还有 ${missing} 个来源没有公开，发布会被拒绝` : `${e.sourceIds.length} 个来源都已公开` },
    { kind: 'asker', ok: !asker, note: asker ? `有“${asker}”，像是在对提问人说话` : '没有对提问人说的话' },
    { kind: 'timeliness', ok: !e.mayExpire, note: e.mayExpire ? `标了“可能过期”，信息截至 ${e.asOf}` : `信息截至 ${e.asOf}` },
  ]
}
const withChecks = e => ({ ...e, checks: checks(e), pending: e.pending ? { ...e.pending, checks: checks({ ...e, ...e.pending.input }) } : null })
const EDITABLE = ['title', 'conclusion', 'points', 'type', 'topicId', 'step', 'mayExpire']
const tooLong = (s, n) => typeof s !== 'string' || !s.trim() || [...s].length > n
function editEntry(body) {
  const e = ADMIN.find(x => x.id === body.id), f = body.fields ?? {}
  if (!Object.keys(f).length || Object.keys(f).some(k => !EDITABLE.includes(k))) return [400, { error: '参数无效' }]
  if (!e) return [404, { error: '条目不存在' }]
  const target = body.pending ? e.pending?.input : e
  if (!target) return [404, { error: '没有待审核的更新' }]
  if (!body.pending && e.status === 'published') return [409, { error: '已发布的条目只能通过更新修改' }]
  const next = { ...target, ...f }
  if (tooLong(next.title, 80) || tooLong(next.conclusion, 300) || next.points.length > 12 || next.points.some(x => tooLong(x, 300))) return [400, { error: '条目内容不符合要求' }]
  if (next.topicId && !TOPICS.some(t => t.id === next.topicId)) return [400, { error: '专题不存在' }]
  if (next.type !== 'discussion') next.discussion = null
  Object.assign(target, next)
  if (body.pending) e.pending.summary = e.pending.summary.includes('管理员修改') ? e.pending.summary : `${e.pending.summary}；管理员修改`
  else e.revisions = [...e.revisions, { at: new Date().toISOString(), summary: '管理员修改' }]
  return [200, { ok: true }]
}
function adminEntries(path, method, p, body) {
  if (path === '/api/entries' && method === 'GET') {
    const q = p.get('q')?.toLowerCase(), paged = p.has('page')
    const all = ADMIN.filter(e => (!p.get('status') || e.status === p.get('status')) && (p.get('pending') !== '1' || e.pending) && (!q || e.title.toLowerCase().includes(q)))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    const page = Number(p.get('page') ?? 1), size = Number(p.get('pageSize') ?? 20)
    const items = (paged ? all.slice((page - 1) * size, page * size) : all).map(e => ({ ...withChecks(e), publishMethod: e.publishMethod ?? 'manual' }))
    return [200, { items, total: all.length, ...(paged ? { page, pageSize: size } : {}) }]
  }
  if (path === '/api/entries/picks' && method === 'GET') { const items = NOMINATIONS.filter(n => !p.get('undecided') || n.decision === null).map(n => { const e = ADMIN.find(x => x.id === n.entryId); return { ...n, entry: e ? withChecks(e) : null } }); return [200, { items, total: items.length }] }
  if (method !== 'POST') return [405, { error: 'method not allowed' }]
  if (path === '/api/entries/edit') return editEntry(body)
  if (path === '/api/entries/distill' || path === '/api/entries/picks/nominate') return [200, { status: 'skipped', reason: 'no_candidates' }]
  if (path === '/api/entries/review') {
    const e = ADMIN.find(x => x.id === body.id)
    if (!e) return [404, { error: '条目不存在' }]
    if (body.pending === 'apply' || body.pending === 'discard') { if (!e.pending) return [404, { error: '没有待审核的更新' }]; if (body.pending === 'apply') Object.assign(e, e.pending.input); e.pending = null; return [200, { ok: true }] }
    if (body.status === 'published' && e.sourceIds.includes('unpublished')) return [409, { error: '还有来源问答未公开，先公开来源再发布条目', missing: 1 }]
    if (e.status !== body.status) { e.status = body.status; e.updatedAt = new Date().toISOString(); if (body.status === 'published') e.publishMethod = 'manual' }
    return [200, { ok: true }]
  }
  if (path === '/api/entries/picks') {
    const e = ADMIN.find(x => x.id === body.entryId)
    if (!e) return [404, { error: '条目不存在' }]
    if (body.decision === 'confirm' && e.status !== 'published') return [409, { error: '条目还没有发布，不能精选' }]
    const n = NOMINATIONS.find(x => x.entryId === e.id)
    if (body.decision === 'confirm') { e.featured = true; if (n) n.decision = 'confirmed' }
    if (body.decision === 'reject' && n) n.decision = 'rejected'
    if (body.decision === 'unfeature') e.featured = false
    return [200, { ok: true }]
  }
  return [404, { error: 'not found' }]
}

const STEP_SLUGS = ['concepts', 'design', 'memory', 'eval']
const stepSlug = index => STEP_SLUGS[index] ?? `step-${index + 1}`
const clipText = (text, max) => { const chars = [...String(text ?? '').replace(/\s+/g, ' ').trim()]; return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('') }
const weekStart = day => { const [y, m, d] = day.split('-').map(Number); const utc = new Date(Date.UTC(y, m - 1, d)); const dow = utc.getUTCDay(); utc.setUTCDate(utc.getUTCDate() - (dow === 0 ? 6 : dow - 1)); return utc.toISOString().slice(0, 10) }
function feedRows() {
  const convs = dataset?.conversations ?? [qa('c1', '合成问答 #1'), qa('c2', '合成问答 #2')]
  const bucket = index => index < 8 ? TOPICS[0]?.id : index < 12 ? TOPICS[1]?.id : (TOPICS[2]?.id ?? TOPICS[0]?.id)
  const rows = convs.map((c, index) => {
    const topicId = bucket(index)
    const steps = TOPICS.find(t => t.id === topicId)?.steps ?? []
    const title = clipText(c.question?.text, 80)
    let path
    try { path = /^[a-f0-9]{24}$/.test(c.id) ? qaCanonicalPath(assignQaCode(c.id), c.question?.text ?? title) : undefined } catch { /* a bad id stays on /qa/<id> */ }
    return { kind: 'qa', id: c.id, t: c.t, title, excerpt: clipText(c.answer?.text, 140), topicId, subId: topicId === TOPICS[0]?.id && steps.length ? stepSlug(index % steps.length) : null, ...(path ? { path } : {}) }
  })
  if (TOPICS[0]) {
    rows.push({ kind: 'discussion', id: 's-discuss', t: '2026-10-11T02:00:00.000Z', title: '合成讨论：记忆要不要单独做一个 agent', excerpt: '', topicId: TOPICS[0].id, subId: 'memory' })
    rows.push({ kind: 'knowledge', id: 'k-feed-1', t: '2026-10-13T01:00:00.000Z', title: '合成精华：拆 agent 之前先看上下文', excerpt: '多 agent 通常更费 token，先把单个流程做好。', knowledgeKind: 'method', topicId: TOPICS[0].id, subId: 'design' })
  }
  for (const row of dataset?.discussions ?? []) rows.push({ kind: 'discussion', excerpt: '', topicId: TOPICS[0]?.id, subId: null, ...row })
  if (TOPICS[1]) rows.push({ kind: 'knowledge', id: 'k-feed-2', t: '2026-09-20T01:00:00.000Z', title: '合成精华：工具额度先看周限额', excerpt: '各家额度不一样，先看自己一周用多少。', knowledgeKind: 'comparison', topicId: TOPICS[1].id, subId: null })
  return rows
}
function trafficOf(topicId) {
  const rows = feedRows().filter(row => row.topicId === topicId)
  const start = weekStart(beijingDay(new Date().toISOString()))
  return { qaCount: rows.filter(row => row.kind !== 'knowledge').length, knowledgeCount: rows.filter(row => row.kind === 'knowledge').length, newThisWeek: rows.filter(row => beijingDay(row.t) >= start).length }
}
function topicLabel(id) {
  const row = feedRows().find(item => item.kind !== 'knowledge' && item.id === id)
  const topic = row && TOPICS.find(item => item.id === row.topicId)
  return topic && { id: topic.id, slug: topic.id, name: topic.name }
}
const withTopic = item => { const topic = topicLabel(item.id); return topic ? { ...item, topic } : item }
function topicFeed(p) {
  const allowed = ['topic', 'sub', 'filter', 'page', 'pageSize']
  if ([...p.keys()].some(key => !allowed.includes(key)) || !p.has('topic')) return [400, { error: '参数无效' }]
  const topicId = p.get('topic'), sub = p.get('sub') ?? '', filter = p.get('filter') ?? 'all'
  if (!/^[a-z0-9-]{1,40}$/.test(topicId) || (sub && !/^[a-z0-9-]{1,40}$/.test(sub)) || !['all', 'picks', 'qa', 'discussion'].includes(filter)) return [400, { error: '参数无效' }]
  const page = Number(p.get('page') ?? 1), pageSize = Number(p.get('pageSize') ?? 20)
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 50) return [400, { error: '参数无效' }]
  const topic = TOPICS.find(item => item.id === topicId)
  if (!topic) return [404, { error: '话题不存在' }]
  const subs = topic.steps.map((name, index) => ({ id: stepSlug(index), slug: stepSlug(index), name }))
  const child = sub ? subs.find(item => item.slug === sub) : null
  if (sub && !child) return [404, { error: '子文件夹不存在' }]
  const joined = feedRows().filter(row => row.topicId === topic.id).sort((a, b) => b.t.localeCompare(a.t) || a.id.localeCompare(b.id))
  const inFolder = sub ? joined.filter(row => row.subId === sub) : joined
  const counts = { all: inFolder.length, picks: inFolder.filter(row => row.kind === 'knowledge').length, qa: inFolder.filter(row => row.kind === 'qa').length, discussion: inFolder.filter(row => row.kind === 'discussion').length }
  const visible = inFolder.filter(row => filter === 'all' || (filter === 'picks' ? row.kind === 'knowledge' : row.kind === filter))
  const start = (page - 1) * pageSize
  return { topic: { id: topic.id, slug: topic.id, name: topic.name, intro: topic.intro }, sub: child, subs: subs.map(item => ({ ...item, count: joined.filter(row => row.subId === item.id).length })), counts, items: visible.slice(start, start + pageSize).map(({ topicId: _topic, subId: _sub, ...item }) => item), total: visible.length, page, pageSize }
}

// The server never sends a blank intro (#1334, src/entries/topic-place.ts folderIntro).
const DEFAULT_INTROS = { 'Agent 工程': 'Agent 的记忆、工具调用、评测和上线踩过的坑，群里问过的问题整理成答案。', '编程工具与选型': '编程工具、模型和框架怎么选、怎么用，各方案的对比与取舍。', '求职与学习': '求职面试、简历准备和学习路线方面的问答。' }
function topics(p) {
  const mine = t => ENTRIES.filter(e => e.topic?.id === t.id).map(summary)
  if (!p.get('id')) return { total: ENTRIES.length, unclassifiedCount: ENTRIES.filter(e => !e.topic).length, items: TOPICS.map(t => ({ id: t.id, slug: t.id, name: t.name, intro: t.intro || DEFAULT_INTROS[t.name] || `${t.name}方面整理好的答案。`, steps: t.steps.map((name, index) => ({ index, name, slug: stepSlug(index), count: mine(t).filter(e => e.step === index).length })), entryCount: mine(t).length, ...trafficOf(t.id) })) }
  const t = TOPICS.find(x => x.id === p.get('id'))
  return t ? { items: [{ id: t.id, name: t.name, intro: t.intro, steps: t.steps.map((name, index) => ({ index, name, slug: stepSlug(index), entries: mine(t).filter(e => e.step === index) })), unstepped: mine(t).filter(e => e.step == null) }] } : [404, { error: '专题不存在' }]
}

// Admin topic folders (#531). Synthetic only: the same eight folders as the proposal, with made-up rows.
const adminChild = (id, name) => ({ id, name, intro: '', position: 0 })
let adminFolders = [
  { id: 'agent-engineering', name: 'Agent 工程', intro: '示例简介：记忆、工具调用和评测。', children: [adminChild('agent-engineering-memory', '记忆'), adminChild('agent-engineering-tools', '工具调用'), adminChild('agent-engineering-eval', '评测')] },
  { id: 'models', name: '大模型原理与选型', intro: '示例简介：推理和各家模型怎么选。', children: [adminChild('models-infer', '推理优化'), adminChild('models-compare', '各家模型对比')] },
  { id: 'coding-tools', name: '编程工具与选型', intro: '示例简介：编辑器和数据库。', children: [adminChild('coding-tools-editors', 'Cursor·Claude Code'), adminChild('coding-tools-db', '数据库')] },
  { id: 'data-infra', name: '数据与工程基础', intro: '示例简介：工程里反复出现的基础问题。', children: [] },
  { id: 'career', name: '求职与面试', intro: '示例简介：简历、面经和实习。', children: [adminChild('career-resume', '简历'), adminChild('career-interview', '面经'), adminChild('career-intern', '实习')] },
  { id: 'learning', name: '学习路线', intro: '示例简介：从哪开始学。', children: [] },
  { id: 'product', name: '产品与创业', intro: '示例简介：产品和怎么做起来。', children: [] },
  { id: 'misc', name: '其他', intro: '示例简介：还没归进上面文件夹的内容。', children: [] },
]
adminFolders.forEach(folder => folder.children.forEach((child, index) => { child.position = index }))
let adminRows = [
  { kind: 'qa', id: 'c-agent-1', title: '示例：什么时候该拆成多个 agent？', excerpt: '合成回答：先把一个流程做好，再考虑拆开。', topicId: 'agent-engineering', subId: 'agent-engineering-memory', tags: ['记忆'], status: 'applied', source: 'human', confidence: null, locked: true, updatedAt: '2026-10-12T08:00:00Z' },
  { kind: 'knowledge', id: 'k-agent-1', title: '示例精华：工具调用失败要不要重试', excerpt: '合成摘要：先看错误是不是可恢复的。', topicId: 'agent-engineering', subId: 'agent-engineering-tools', tags: ['工具'], status: 'applied', source: 'model', confidence: 0.91, locked: false, updatedAt: '2026-10-11T08:00:00Z' },
  { kind: 'qa', id: 'c-pending-1', title: '示例：评测集要多大才够？', excerpt: '合成回答：先覆盖主要失败类型。', topicId: 'agent-engineering', subId: 'agent-engineering-eval', tags: ['评测'], status: 'pending', source: 'model', confidence: 0.42, locked: false, updatedAt: '2026-10-13T02:00:00Z' },
  { kind: 'qa', id: 'c-model-1', title: '示例：推理成本怎么估？', excerpt: '合成回答：先按输入输出分开算。', topicId: 'models', subId: 'models-infer', tags: [], status: 'pending', source: 'model', confidence: 0.38, locked: false, updatedAt: '2026-10-13T01:00:00Z' },
  { kind: 'knowledge', id: 'k-career-1', title: '示例精华：简历项目怎么讲', excerpt: '合成摘要：讲清谁需要、难在哪、你怎么取舍。', topicId: 'career', subId: 'career-resume', tags: ['简历'], status: 'applied', source: 'human', confidence: null, locked: true, updatedAt: '2026-10-10T08:00:00Z' },
  { kind: 'qa', id: 'c-code-1', title: '示例：coding agent 怎么选？', excerpt: '合成回答：先看仓库能不能被它读完。', topicId: 'coding-tools', subId: 'coding-tools-editors', tags: [], status: 'applied', source: 'model', confidence: 0.86, locked: false, updatedAt: '2026-10-09T08:00:00Z' },
]
function adminCatalog() {
  return { items: adminFolders.map((folder, position) => {
    const mine = adminRows.filter(row => row.topicId === folder.id)
    return { ...folder, position, qaCount: mine.filter(row => row.kind === 'qa').length, knowledgeCount: mine.filter(row => row.kind === 'knowledge').length, pendingCount: mine.filter(row => row.status === 'pending').length, children: folder.children.map(child => ({ ...child, pendingCount: mine.filter(row => row.subId === child.id && row.status === 'pending').length })) }
  }) }
}
function adminTopicItems(p) {
  const topic = p.get('topic'), sub = p.get('sub'), status = p.get('status') ?? 'all', kind = p.get('kind') ?? 'all'
  const page = Number(p.get('page') ?? 1), pageSize = Number(p.get('pageSize') ?? 20)
  let rows = adminRows
  if (topic) rows = rows.filter(row => row.topicId === topic)
  if (sub) rows = rows.filter(row => row.subId === sub)
  if (status !== 'all') rows = rows.filter(row => row.status === status)
  if (kind !== 'all') rows = rows.filter(row => row.kind === kind)
  rows = [...rows].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return { items: rows.slice((page - 1) * pageSize, page * pageSize), total: rows.length, page, pageSize }
}
function adminTopicPost(body) {
  const folder = adminFolders.find(item => item.id === body.id)
  if (body.op === 'create') {
    if (!/^[a-z0-9-]{1,40}$/.test(body.id ?? '') || adminFolders.some(item => item.id === body.id) || !String(body.name ?? '').trim()) return [400, { error: '话题参数不正确' }]
    if (body.parentId) {
      const parent = adminFolders.find(item => item.id === body.parentId)
      if (!parent) return [404, { error: '话题不存在' }]
      parent.children.push({ id: body.id, name: body.name, intro: body.intro ?? '', position: parent.children.length })
    } else adminFolders.push({ id: body.id, name: body.name, intro: body.intro ?? '', children: [] })
    return [200, { ok: true }]
  }
  if (body.op === 'rename' || body.op === 'intro') {
    if (!folder || (body.op === 'rename' && !String(body.name ?? '').trim())) return [folder ? 400 : 404, { error: folder ? '话题参数不正确' : '话题不存在' }]
    if (body.op === 'rename') folder.name = body.name
    else folder.intro = body.intro ?? ''
    return [200, { ok: true }]
  }
  if (body.op === 'reorder' && body.parentId == null && Array.isArray(body.ids)) {
    adminFolders = body.ids.map(id => adminFolders.find(item => item.id === id)).filter(Boolean)
    return [200, { ok: true }]
  }
  if (body.op === 'merge') {
    const from = adminFolders.find(item => item.id === body.from), into = adminFolders.find(item => item.id === body.into)
    if (!from || !into || from === into) return [400, { error: '话题参数不正确' }]
    for (const row of adminRows) if (row.topicId === from.id) { row.topicId = into.id; row.locked = true; row.source = 'human'; row.status = 'applied' }
    into.children.push(...from.children)
    adminFolders = adminFolders.filter(item => item !== from)
    return [200, { ok: true }]
  }
  if (body.op === 'move' || body.op === 'confirm') {
    const picked = Array.isArray(body.items) ? body.items : []
    if (!picked.length) return [400, { error: '话题参数不正确' }]
    for (const item of picked) {
      const row = adminRows.find(candidate => candidate.kind === item.kind && candidate.id === item.id)
      if (!row) return [404, { error: '话题不存在' }]
      if (body.op === 'confirm') { row.status = 'applied'; row.locked = true; row.source = 'human' }
      else { row.topicId = body.topicId; row.subId = body.subId ?? null; row.status = 'applied'; row.locked = true; row.source = 'human' }
    }
    return [200, { ok: true, changed: picked.length }]
  }
  return [400, { error: '话题参数不正确' }]
}

// Synthetic web accounts (#212, #213): code 246810 signs in, an address containing "limit" is
// rate-limited, a binding code reaches 夹夹 after 3 seconds and confirms itself after 8, and POST
// /__mock/viewer {tier: visitor | email | member | left, silent?, qqPrivateOff?} sets the viewer for scripted checks
// (with two synthetic web threads and, when bound, binding records, #225); `silent` makes 夹夹 never
// receive the code, as with a mistyped one (#290).
const MOCK_CODE = '246810'
// Synthetic 问夹夹 (#227, contract of #215 with #270 and #271): a visitor may ask once, an account
// 20 times a day. The answer is put together from the best-matching entries and streamed slowly;
// a question containing "模拟中断" stops halfway. "模拟思考" holds the thinking hint, and
// "模拟查资料" then shows the lookup hint, before any answer text (#576).
const agent = { guestUsed: false, used: 0, limit: 20 }
const grams = text => { const t = text.toLowerCase(), out = new Set(t.match(/[a-z0-9]{2,}/g) ?? []); const han = t.replace(/[^\u4e00-\u9fff]/g, ''); for (let i = 0; i + 1 < han.length; i++) out.add(han.slice(i, i + 2)); return out }
// #731: `sources` are the reader's search results; they go first. A question from search that cites nothing says so.
function agentAnswer(message, origin, refs) {
  // "模拟长回答": twelve paragraphs, so the answer is taller than a phone screen and the last paragraph can be checked at the scroll end (#1489).
  if (message.includes('模拟长回答')) return { text: Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 段：这是模拟接口的合成长回答，用来检查固定的反馈行有没有盖住回答的最后一段。`).join('\n\n') + '\n\n最后一段：这一段滚到底以后必须完整看得到。', retrieved: 0, cited: [] }
  const asked = grams(message)
  const given = Array.isArray(refs) ? refs.flatMap(r => r?.kind === 'entry' ? ENTRIES.filter(e => e.id === r.id) : []) : []
  const ranked = [...new Set([...given, ...ENTRIES.map(e => ({ e, score: [...grams([e.title, e.conclusion, ...e.points].join(' '))].filter(g => asked.has(g)).length })).filter(x => x.score >= 2).sort((a, b) => b.score - a.score).map(x => x.e)])].slice(0, 2)
  if (!ranked.length) return { text: `${Array.isArray(refs) ? '这个问题群里还没有讨论过。一般的做法是先把场景说清楚，再挑一个最小的版本试起来。\n\n整理好的答案和公开讨论里没有直接相关的内容，以上回答没有引用它们。' : '知识库里还没有直接讲这个的条目。你可以换个说法再问我，或者说说你具体卡在哪一步。'}\n\n（这是模拟接口的合成回答。）`, retrieved: 0, cited: [] }
  const [first, second] = ranked
  const sources = ranked.map(e => `- [${e.title}](${origin}/entries?id=${e.id})`).join('\n')
  const text = [`先说结论：${first.conclusion}`, first.points.map(p => `- ${p}`).join('\n'), second ? `相关的还有《${second.title}》：${second.conclusion}` : '', `出处：\n${sources}`].filter(Boolean).join('\n\n')
  return { text, retrieved: ranked.length, cited: ranked.map(e => ({ kind: 'entry', id: e.id })) }
}
// #901: `qqPrivateOff` (POST /__mock/viewer {qqPrivateOff: true}, or `--qq-private-off on` for every viewer) marks QQ
// private chat as off, so the page shows the QQ thread read-only. Left out otherwise, as before.
function agentQuota() { return viewer.signedIn ? { tier: 'account', limit: agent.limit, remaining: Math.max(0, agent.limit - agent.used), ...(viewer.qqPrivateOff && { qqPrivateOff: true }) } : { tier: 'guest', limit: 1, remaining: agent.guestUsed ? 0 : 1 } }
// Threads (#296): each conversation of a signed-in viewer, plus the fixed "qq" thread for members,
// which starts with two synthetic turns and has no read mark (#1004). Web threads can be deleted (#225).
let threads = []
const seedThreads = () => [
  { id: 'tseed1', title: '示例：评测集要多大才够？', origin: 'web', createdAt: '2026-10-02T09:00:00Z', updatedAt: '2026-10-02T09:05:00Z', lastReadAt: '2026-10-02T09:05:00Z', turns: [{ id: 'tseed1-0', t: '2026-10-02T09:05:00Z', question: '示例：评测集要多大才够？', answer: '示例回答：先用 50 条覆盖主要场景，再按失败类型补。' }] },
  { id: 'tseed2', title: '示例：从这条问答接着问缓存', origin: 'qa:c1', createdAt: '2026-10-03T14:00:00Z', updatedAt: '2026-10-03T14:02:00Z', lastReadAt: null, turns: [{ id: 'tseed2-0', t: '2026-10-03T14:02:00Z', question: '示例：从这条问答接着问缓存', answer: '示例回答：先量命中率，再决定过期策略。' }] },
]
const qqThread = () => ({ id: 'qq', title: 'QQ 私聊', origin: 'qq_private', createdAt: null, updatedAt: '2026-10-04T12:30:00Z', lastReadAt: null, turns: [
  { id: 'qq1', t: '2026-10-03T08:00:00Z', question: '示例：周末想补一下 agent 评测，从哪看起？', answer: '示例回答：先读知识库里的《Agent 评测：多少条才够》，再看怎么判断卡在 harness 还是模型。' },
  { id: 'qq2', t: '2026-10-04T12:30:00Z', question: '示例：那 50 条够不够？', answer: '示例回答：能分辨 15 个点左右的差距，先用它覆盖主要场景。' },
] })
const isMember = () => viewer.bound && viewer.inGroup
const visibleThreads = () => [...threads, ...(isMember() ? [qqThread.cached ??= qqThread()] : [])]
const threadSummary = ({ id, title, origin, createdAt, updatedAt, lastReadAt }) => ({ id, title, origin, createdAt, updatedAt, lastReadAt, unread: id !== 'qq' && !!updatedAt && (!lastReadAt || updatedAt > lastReadAt) })
function threadRoute(path, method, p) {
  if (!viewer.signedIn) return [401, { error: '请先登录' }]
  const [, id, action] = path.match(/^\/api\/agent\/threads(?:\/([^/]+)(?:\/(read|delete))?)?$/) ?? []
  if (id === 'delete-all' && !action) {
    if (method !== 'POST') return [405, { error: 'method not allowed' }]
    const deleted = threads.length; threads = []
    return [200, { ok: true, deleted }]
  }
  if (!id) {
    const all = visibleThreads().sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')).map(threadSummary), n = Number(p.get('page') ?? 1)
    return [200, { items: all.slice((n - 1) * 20, n * 20), total: all.length, webTotal: threads.length, unread: all.filter(t => t.unread).length, page: n, pageSize: 20 }]
  }
  if (action === 'delete') {
    if (method !== 'POST') return [405, { error: 'method not allowed' }]
    if (id === 'qq') return [400, { error: 'QQ 私聊是 QQ 里的记忆，不能在网页上删除' }]
    if (!threads.some(x => x.id === id)) return [404, { error: '找不到这个对话' }]
    threads = threads.filter(x => x.id !== id)
    return [200, { ok: true, deleted: 1 }]
  }
  const read = action === 'read'
  const t = visibleThreads().find(x => x.id === id)
  if (!t || (read && id === 'qq')) return [404, { error: '找不到这个对话' }]
  if (read) { if (method !== 'POST') return [405, { error: 'method not allowed' }]; t.lastReadAt = new Date().toISOString(); return [200, { ok: true, lastReadAt: t.lastReadAt }] }
  return [200, { thread: threadSummary(t), turns: t.turns }]
}

// 有用/没用 (#1204): the server's rules in memory. One vote per answer, one change, fixed reasons.
const feedbackVotes = new Map()
const REASONS = ['inaccurate', 'off_target', 'slow', 'other']
function agentFeedback(method, url, body) {
  if (method === 'GET') {
    const items = {}
    for (const id of (url.searchParams.get('turns') ?? '').split(',')) { const v = feedbackVotes.get(id); if (v) items[id] = { vote: v.vote, reason: v.reason, locked: v.changes >= 1 } }
    return [200, { items }]
  }
  const { turnId, vote, reason = null } = body
  if (typeof turnId !== 'string' || turnId.length < 8 || (vote !== 'up' && vote !== 'down') || (reason !== null && (vote !== 'down' || !REASONS.includes(reason)))) return [400, { error: '请求格式不正确' }]
  const had = feedbackVotes.get(turnId)
  if (had && had.vote !== vote && had.changes >= 1) return [409, { error: '已经改过一次了', code: 'locked', vote: had.vote, reason: had.reason, locked: true }]
  const next = { vote, reason, changes: had ? had.changes + (had.vote !== vote ? 1 : 0) : 0 }
  feedbackVotes.set(turnId, next)
  return [200, { vote, reason, locked: next.changes >= 1 }]
}
async function agentChat(req, res, body) {
  const json = (status, payload) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(payload)) }
  const message = typeof body.message === 'string' ? body.message.trim() : ''
  if (!message || [...message].length > 2000) return json(400, { error: '消息为空或超过 2000 字', code: 'invalid' })
  if (!viewer.signedIn && body.threadId !== undefined) return json(401, { error: '登录后可以接着问', code: 'login' })
  let thread = null
  if (viewer.signedIn && body.threadId !== undefined) {
    thread = visibleThreads().find(t => t.id === body.threadId) ?? null
    if (!thread) return json(404, { error: '找不到这个对话', code: 'not_found' })
  }
  if (!viewer.signedIn) { if (agent.guestUsed) return json(401, { error: '请先登录', code: 'login' }); agent.guestUsed = true }
  else { if (agent.used >= agent.limit) return json(429, { error: '今天的网页夹夹次数已用完，明天再来', code: 'quota' }); agent.used++ }
  if (viewer.signedIn && !thread) {
    const c = body.context, origin = c && (c.kind === 'qa' || c.kind === 'entry') ? `${c.kind}:${c.id}` : 'web'
    thread = { id: `t${Date.now().toString(36)}`, title: [...message].slice(0, 60).join(''), origin, createdAt: new Date().toISOString(), updatedAt: null, lastReadAt: null, turns: [] }
    threads.push(thread)
  }
  const { text, retrieved, cited } = agentAnswer(message.replace(/^［[^］]*］\n/, ''), req.headers.origin ?? `http://${req.headers.host}`, body.sources)
  const cut = message.includes('模拟中断') ? Math.floor(text.length / 2) : text.length
  const lookup = message.includes('模拟查资料')
  const slow = lookup || message.includes('模拟思考')
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' })
  let closed = false
  req.on('close', () => { closed = true })
  const event = (name, data) => { if (!closed) res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`) }
  event('status', { phase: 'thinking' })
  await new Promise(resolve => setTimeout(resolve, slow ? 2500 : 700))
  if (lookup && !closed) { event('status', { phase: 'search' }); await new Promise(resolve => setTimeout(resolve, 2500)) }
  for (let i = 0; i < cut && !closed; i += 4) { event('delta', { text: text.slice(i, Math.min(i + 4, cut)) }); await new Promise(resolve => setTimeout(resolve, 28)) }
  if (!closed && cut === text.length) {
    const turnId = crypto.randomUUID()
    if (thread) { const at = new Date().toISOString(); thread.turns.push({ id: turnId, t: at, question: message, answer: text }); Object.assign(thread, { updatedAt: at, lastReadAt: thread.id === 'qq' ? null : at }) }
    event('done', { text, remaining: agentQuota().remaining, retrieved, turnId, ...(thread && { threadId: thread.id }), ...(Array.isArray(body.sources) && { cited }) })
  }
  res.end()
}
// #1393: the AG-UI face of the same fake agent, the fallback endpoint while /api/agent/run is not deployed. It follows the contract of #1418
// : RUN_STARTED, STEP_STARTED, TEXT_MESSAGE_*, MESSAGES_SNAPSHOT (replace), STATE_SNAPSHOT and
// RUN_FINISHED with the old `done` fields in `result` (the d1 thread as `jiajiaThreadId`), or RUN_ERROR with a stable code.
// Refusals stay plain JSON with a non-2xx status, as on the SSE route. The d1 thread comes in as `state.jiajiaThreadId`.
// #1394/#1395: like the real agent, an answer that cites public content shows cards: the first public Q&A and the first topic
// of the synthetic data, as TOOL_CALL_START/ARGS/END before the answer ends (src/web-agent/card-tools.ts).
const cardCalls = () => {
  const qa = dataset.conversations.find(c => c.question?.text && /^[a-f0-9]{24}$/.test(c.id))
  const topic = dataset.topics?.[0]
  return [...(qa ? [['show_answer_card', { qaId: qa.id }]] : []), ...(topic ? [['show_topic_card', { topicId: topic.id }]] : [])]
}
const AGUI_CODES = { login: 'login_required', quota: 'quota_exceeded', refused: 'content_refused', busy: 'busy', invalid: 'invalid_request', not_found: 'not_found', aborted: 'aborted', timeout: 'timeout' }
async function agentAgui(req, res, input, { headSent = false } = {}) {
  const last = [...(input.messages ?? [])].reverse().find(m => m.role === 'user')
  const fp = input.forwardedProps ?? {}
  const chatThreadId = typeof input.state?.jiajiaThreadId === 'string' ? input.state.jiajiaThreadId : ''
  const body = { message: typeof last?.content === 'string' ? last.content : '', ...(chatThreadId ? { threadId: chatThreadId } : {}), ...(fp.context && { context: fp.context }), ...(Array.isArray(fp.sources) && { sources: fp.sources }) }
  const runId = crypto.randomUUID(), messageId = crypto.randomUUID()
  let open = false, ended = false, started = false, step = null
  const send = ev => res.write(`data: ${JSON.stringify(ev)}\n\n`)
  const closeStep = () => { if (step) { send({ type: 'STEP_FINISHED', stepName: step }); step = null } }
  const closeText = () => { if (open && !ended) { ended = true; send({ type: 'TEXT_MESSAGE_END', messageId }) } }
  const proxy = Object.create(res)
  // The real endpoint answers quota / login / not-found as HTTP 200 + RUN_ERROR (stable code + message), not as a 4xx.
  let refused = false
  proxy.writeHead = () => { if (!headSent) res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' }) }
  const sseHead = proxy.writeHead
  proxy.write = chunk => {
    const [, name, data] = String(chunk).match(/^event: (\w+)\ndata: (.*)\n\n$/s) ?? []
    if (!name) return true
    if (!started) { started = true; send({ type: 'RUN_STARTED', threadId: input.threadId, runId }) }
    const value = JSON.parse(data)
    if (name === 'delta') { if (!open) { open = true; send({ type: 'TEXT_MESSAGE_START', messageId, role: 'assistant' }) } send({ type: 'TEXT_MESSAGE_CONTENT', messageId, delta: value.text }) }
    else if (name === 'replace') { if (!open) { open = true; send({ type: 'TEXT_MESSAGE_START', messageId, role: 'assistant' }) } send({ type: 'MESSAGES_SNAPSHOT', messages: [{ id: messageId, role: 'assistant', content: value.text }] }) }
    else if (name === 'status') { closeStep(); step = value.phase; send({ type: 'STEP_STARTED', stepName: step }) }
    else if (name === 'done') {
      closeStep()
      if (open) cardCalls().forEach(([toolCallName, a], i) => { const toolCallId = `card-${i + 1}`; send({ type: 'TOOL_CALL_START', toolCallId, toolCallName, parentMessageId: messageId }); send({ type: 'TOOL_CALL_ARGS', toolCallId, delta: JSON.stringify(a) }); send({ type: 'TOOL_CALL_END', toolCallId }) })
      closeText()
      const { text, threadId, ...rest } = value
      const snapshot = { ...(threadId ? { jiajiaThreadId: threadId } : {}), ...rest }
      send({ type: 'STATE_SNAPSHOT', snapshot }); send({ type: 'RUN_FINISHED', threadId: input.threadId, runId, result: snapshot })
    } else if (name === 'error') { closeStep(); closeText(); send({ type: 'RUN_ERROR', message: '夹夹暂时没有回答，请稍后再试', code: AGUI_CODES[value.code] ?? 'failed' }) }
    return true
  }
  proxy.writeHead = (status, headers) => { if (status === 200) sseHead(); else { refused = true; sseHead() } }
  proxy.end = chunk => {
    if (refused) { const p = JSON.parse(String(chunk ?? '{}')); send({ type: 'RUN_ERROR', message: p.error ?? '夹夹暂时没有回答，请稍后再试', code: AGUI_CODES[p.code] ?? 'failed' }) }
    res.end()
  }
  return agentChat(req, proxy, body)
}
// The native AG-UI run (#73/#74): the same fake agent, with thinking, a knowledge-base lookup as a live tool step and, when the
// question asks for one (「模拟交互视图」), an interactive view for the canvas. Synthetic data only.
const DEMO_VIEW = '<!doctype html><html><body style="font-family:var(--font-sans);padding:20px"><h2 style="margin:0 0 12px">选型对比（合成示例）</h2><table style="border-collapse:collapse;width:100%"><tr><th style="text-align:left;border-bottom:1px solid var(--color-border-primary);padding:6px">方案</th><th style="text-align:left;border-bottom:1px solid var(--color-border-primary);padding:6px">群里踩过的坑</th></tr><tr><td style="padding:6px">单 agent + 工具</td><td style="padding:6px">上下文膨胀</td></tr><tr><td style="padding:6px">多 agent 编排</td><td style="padding:6px">交接丢信息</td></tr></table><button id="b" style="margin-top:16px;padding:8px 14px;border-radius:10px;border:1px solid var(--color-border-primary);background:var(--color-background-secondary);color:var(--color-text-primary)">点我计数</button> <span id="n">0</span><script>var n=0;document.getElementById("b").onclick=function(){n++;document.getElementById("n").textContent=n}</script></body></html>'
async function agentRun(req, res, input) {
  const last = [...(input.messages ?? [])].reverse().find(m => m.role === 'user')
  const question = typeof last?.content === 'string' ? last.content : ''
  const runId = crypto.randomUUID(), messageId = crypto.randomUUID()
  const send = ev => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(ev)}\n\n`) }
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' })
  send({ type: 'RUN_STARTED', threadId: input.threadId, runId })
  send({ type: 'THINKING_START' }); send({ type: 'THINKING_TEXT_MESSAGE_START' })
  for (const part of ['先拆问题：', '用户关心的是工程取舍。', '先查群里整理好的答案，', '再看有没有反面结论。']) { send({ type: 'THINKING_TEXT_MESSAGE_CONTENT', delta: part }); await wait(180) }
  send({ type: 'THINKING_TEXT_MESSAGE_END' }); send({ type: 'THINKING_END' })
  send({ type: 'TOOL_CALL_START', toolCallId: 'kb-1', toolCallName: 'search_knowledge', parentMessageId: messageId })
  send({ type: 'TOOL_CALL_ARGS', toolCallId: 'kb-1', delta: JSON.stringify({ q: [...question].slice(0, 20).join('') }) })
  send({ type: 'TOOL_CALL_END', toolCallId: 'kb-1' }); await wait(500)
  send({ type: 'TOOL_CALL_RESULT', toolCallId: 'kb-1', messageId, content: JSON.stringify({ hits: 2 }) })
  if (question.includes('模拟交互视图')) {
    send({ type: 'TOOL_CALL_START', toolCallId: 'view-1', toolCallName: 'render_interactive_view', parentMessageId: messageId })
    send({ type: 'TOOL_CALL_END', toolCallId: 'view-1' }); await wait(300)
    send({ type: 'TOOL_CALL_RESULT', toolCallId: 'view-1', messageId, content: 'ok' })
    send({ type: 'ACTIVITY_SNAPSHOT', messageId: 'view-1', activityType: 'interactive_view', content: { title: '选型对比（合成示例）', html: DEMO_VIEW }, replace: true })
  }
  // The rest is the AG-UI face of the same fake agent; its head is already out.
  return agentAgui(req, res, input, { headSent: true })
}
const QQ_PRIVATE_OFF = args['qq-private-off'] === 'on'
const viewer = { signedIn: false, bound: false, inGroup: false, boundAt: null, checkedAt: null, pendingAt: 0, silent: false, qqPrivateOff: QQ_PRIVATE_OFF, events: [] }
function setViewer(tier, silent = false, qqPrivateOff = QQ_PRIVATE_OFF) {
  Object.assign(agent, { guestUsed: false, used: 0 })
  PROFILE = seedProfile()
  threads = tier === 'visitor' ? [] : seedThreads(); qqThread.cached = undefined
  const bound = tier === 'member' || tier === 'left'
  Object.assign(viewer, { signedIn: tier !== 'visitor', bound, inGroup: tier === 'member', boundAt: bound ? '2026-10-01T12:00:00Z' : null, checkedAt: tier === 'member' ? '2026-10-04T23:30:00Z' : tier === 'left' ? '2026-10-03T10:00:00Z' : null, pendingAt: 0, silent, qqPrivateOff,
    events: [...(tier === 'left' ? [{ type: 'membership_lost', at: '2026-10-03T10:00:00Z' }] : []), ...(bound ? [{ type: 'bound', at: '2026-10-01T12:00:00Z' }, { type: 'unbound', at: '2026-09-20T08:00:00Z' }, { type: 'bound', at: '2026-09-12T08:00:00Z' }] : [])] })
}
function auth(sub, method, body) {
  if (viewer.pendingAt && !viewer.silent && Date.now() - viewer.pendingAt > 8000) { const at = new Date().toISOString(); Object.assign(viewer, { bound: true, inGroup: true, boundAt: at, checkedAt: at, pendingAt: 0 }); viewer.events.unshift({ type: 'bound', at }) }
  const tier = viewer.bound && viewer.inGroup ? 'member' : 'email'
  if (sub === 'me') return viewer.signedIn ? [200, { loggedIn: true, tier, email: 'd***@example.com' }] : [200, { loggedIn: false }]
  if (sub === 'qq' && method === 'GET') return viewer.signedIn ? [200, viewer.bound ? { bound: true, boundAt: viewer.boundAt, inGroup: viewer.inGroup, checkedAt: viewer.checkedAt } : { bound: false, pending: !!viewer.pendingAt && !viewer.silent && Date.now() - viewer.pendingAt > 3000 }] : [401, { error: '未登录' }]
  if (sub === 'qq/history' && method === 'GET') return viewer.signedIn ? [200, { items: viewer.events }] : [401, { error: '未登录' }]
  if (method !== 'POST') return [405, { error: 'method not allowed' }]
  if (sub === 'email/start') {
    const email = String(body.email ?? '')
    if (email.includes('limit')) return [429, { error: '请求过于频繁，请稍后再试' }, { 'Retry-After': '45' }]
    return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? [200, { ok: true }] : [400, { error: '邮箱格式不正确' }]
  }
  if (sub === 'email/verify') {
    if (body.code !== MOCK_CODE) return [400, { error: '验证码错误或已过期' }]
    viewer.signedIn = true
    return [200, { ok: true }, { 'Set-Cookie': 'qb_user=synthetic; Path=/; HttpOnly; SameSite=Strict' }]
  }
  // Magic link (#260): any well-formed token logs in, except one containing "expired".
  if (sub === 'email/link') {
    if (typeof body.token !== 'string' || body.token.includes('expired')) return [400, { error: '链接无效或已过期' }]
    viewer.signedIn = true
    return [200, { ok: true }, { 'Set-Cookie': 'qb_user=synthetic; Path=/; HttpOnly; SameSite=Strict' }]
  }
  if (sub === 'logout' || sub === 'logout-all') { setViewer('visitor'); return [200, { ok: true }, { 'Set-Cookie': 'qb_user=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' }] }
  if (!viewer.signedIn) return [401, { error: '未登录' }]
  if (sub === 'qq/bind') {
    if (viewer.bound) return [409, { error: '已经绑定了 QQ，请先解除绑定' }]
    viewer.pendingAt = Date.now()
    // A fresh code per request, from the same alphabet as src/accounts/binding.ts (no 0/O, 1/I/L).
    const code = Array.from({ length: 8 }, () => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 31)]).join('')
    return [200, { code, expiresAt: new Date(Date.now() + 600_000).toISOString() }]
  }
  if (sub === 'qq/unbind') { if (!viewer.bound) return [404, { error: '没有绑定' }]; Object.assign(viewer, { bound: false, inGroup: false, boundAt: null, checkedAt: null }); viewer.events.unshift({ type: 'unbound', at: new Date().toISOString() }); return [200, { ok: true }] }
  return [404, { error: 'not found' }]
}

function data(route, p, method) {
  const scope = [p.get('q'), p.get('from'), p.get('to'), p.get('page') !== '1' && p.get('page') ? `第${p.get('page')}页` : ''].filter(Boolean).join('/') || '默认'
  // Synthetic rate limit for screenshots: any search box asking for this exact query gets HTTP 429 (#684).
  if (p.get('q') === '限流演示' && ['search', 'entries', 'conversations', 'knowledge', 'interviews'].includes(route)) return [429, { error: '请求过于频繁，请稍后重试' }]
  switch (route) {
    case 'meta': return meta()
    case 'entries': return entries(p)
    case 'contributors': return contributorPage(p)
    case 'topics': return topics(p)
    case 'topic-feed': return topicFeed(p)
    case 'entry-stats': if (dataset?.stats) return dataset.stats; if (dataset) return datasetStats(); return { total: ENTRIES.length, newThisWeek: 2, updatedThisWeek: 1, hotTopics: [{ id: 'agent-engineering', name: 'Agent 工程', count: 2 }] }
    case 'conversations': {
      if (!p.get('id') && !conversationFiltersOk(p)) return [400, { error: '问答查询参数无效' }]
      if (p.get('id')) {
        const row = feedRows().find(item => item.kind === 'discussion' && item.id === p.get('id'))
        if (row) return { items: [{ kind: 'standalone', id: row.id, t: row.t, message: { id: row.id, t: row.t, role: 'user', speaker: '群友', text: row.title } }], total: 1, page: 1, pageSize: 1, qaCount: 0, otherCount: 1 }
      }
      if (dataset) return datasetConversations(p)
      if (p.get('id')) {
        const id = p.get('id')
        if (!id.startsWith('c')) return [404, { error: '内容暂不可用' }]
        const at = ['c1', 'c2'].indexOf(id)
        return { ...page([qa(id, `合成详情 ${id}`)], { qaCount: 1, otherCount: 0 }), ...(at >= 0 ? { index: at } : {}) }
      }
      const items = (p.get('view') === 'other' ? [{ kind: 'standalone', id: 's1', t: '2026-09-21T01:00:00Z', message: message('s1', `其他讨论 ${scope}`) }] : [qa('c1', `合成问答 ${scope} #1`), qa('c2', `合成问答 ${scope} #2`)]).filter(conversationFilter(p)).map(withTopic)
      return page(items, { qaCount: p.get('view') === 'other' ? 2 : items.length, otherCount: 1 })
    }
    case 'reports': {
      if (dataset?.reports && !p.get('id')) {
        const day = n => new Date(Date.now() - n * 86400_000).toISOString().slice(0, 10), kind = p.get('kind') || 'all'
        const rows = dataset.reports.map(({ daysAgo = 0, span = 0, ...r }, i) => ({ id: `r-${r.kind}-${i}`, sourceIds: [], ...r, date: day(daysAgo), from: day(daysAgo + span), to: day(daysAgo) }))
        return page(rows.filter(r => kind === 'all' || r.kind === kind))
      }
      if (p.get('id')?.startsWith('weekly')) return page([{ id: 'r-w', kind: 'weekly', date: '2026-10-04', from: '2026-09-28', to: '2026-10-04', content: `合成周报详情 ${p.get('id')}\n\n本周群里集中讨论了 agent 的记忆和评测。`, sourceIds: ['c1-q'],
        levelUps: ATTRIBUTION?.enabled && !LEVEL_HIDDEN ? { named: [{ name: ATTRIBUTION.name, profile: ATTRIBUTION.name, rank: 3, level: '填坑人' }], others: 2 } : { named: [], others: 3 },
        ...(ATTRIBUTION?.enabled ? { citedMost: [{ name: ATTRIBUTION.name, profile: ATTRIBUTION.name, kind: 'qa', id: 'c1', text: '示例：长对话里怎么决定哪些记忆该丢掉？', count: 3 }, { name: ATTRIBUTION.name, profile: ATTRIBUTION.name, kind: 'qa', id: 'c2', text: '示例：评测集要多大才够判断一次改动有没有用？', count: 2 }] } : {}) }])
      if (p.get('id')) return p.get('id').startsWith('daily') ? page([{ id: 'r1', kind: 'daily', date: '2026-09-20', from: '2026-09-20', to: '2026-09-20', content: `合成日报详情 ${p.get('id')}`, sourceIds: ['c1-q'] }]) : [404, { error: '内容暂不可用' }]
      const kind = p.get('kind') || 'all'
      return page([{ id: `r-${kind}`, kind: kind === 'weekly' ? 'weekly' : 'daily', date: '2026-09-20', from: '2026-09-20', to: '2026-09-20', content: `合成报告正文 ${kind} ${scope}`, sourceIds: ['c1-q'] }])
    }
    case 'knowledge': {
      if (p.has('id')) {
        const id = p.get('id') ?? ''
        if ([...p.keys()].some(key => key !== 'id') || p.getAll('id').length !== 1 || !/^[A-Za-z0-9-]{1,64}$/.test(id)) return [400, { error: '精华查询参数无效' }]
        const row = feedRows().find(item => item.kind === 'knowledge' && item.id === id)
        if (row) return page([{ id: row.id, createdAt: row.t, topic: row.title, summary: row.excerpt, kind: row.knowledgeKind ?? 'other', confidence: 'high', sourceIds: [] }])
        const hit = searchKnowledge().find(item => item.id === id)
        return hit ? page([hit]) : [404, { error: '内容暂不可用' }]
      }
      const q = (p.get('q') ?? '').trim()
      if (!q) return p.get('pageSize') === '3' ? page([1, 2, 3].map(knowledge)) : page([1, 2, 3, 4].map(n => ({ ...knowledge(n), topic: `合成精华 ${n} ${scope}` })))
      const hits = searchKnowledge().filter(k => `${k.topic}\n${k.summary}`.includes(q))
      const size = Number(p.get('pageSize') ?? 15), n = Number(p.get('page') ?? 1)
      return { items: hits.slice((n - 1) * size, n * size), total: hits.length, page: n, pageSize: size }
    }
    case 'stats': return { totalUser: p.get('from') ? 5 : 40, totalBot: p.get('from') ? 3 : 20, activeSpeakers: p.get('from') ? 2 : 9, dailyTrend: [{ date: '2026-09-19', user: 10, bot: 5 }, { date: '2026-09-20', user: 14, bot: 7 }, { date: '2026-09-21', user: 16, bot: 8 }], hotTopics: [{ sample: '示例话题：周末组队做 agent 评测', count: 6 }, { sample: '示例话题：模型切换与成本', count: 4 }], rollup: 'ok', latestDay: '2026-09-21', generatedAt: new Date().toISOString() }
    case 'messages': return p.get('ids') ? { items: p.get('ids').split(',').filter(Boolean).map(id => message(id, `来源消息 ${id}`)) } : page([message('m1', `管理记录 ${scope}`)])
    case 'public-review': {
      // #1082: the admin review list pages messages and knowledge separately. Sixteen rows so page size 15 has a second page.
      const size = Number(p.get('pageSize') ?? 15)
      const pageNo = Number(p.get('page') ?? 1)
      const kPage = Number(p.get('kPage') ?? 1)
      const q = (p.get('q') ?? '').trim().toLowerCase()
      const messages = Array.from({ length: 16 }, (_, i) => message(`m${i + 1}`, `待审核记录 ${i + 1} ${scope}`)).filter(item => !q || item.text.toLowerCase().includes(q))
      const notes = Array.from({ length: 16 }, (_, i) => ({ ...knowledge(i + 1), topic: `合成精华审核 ${i + 1}` })).filter(item => !q || `${item.topic}\n${item.summary}`.toLowerCase().includes(q))
      const slice = (rows, n) => rows.slice((Math.max(n, 1) - 1) * size, Math.max(n, 1) * size)
      return { items: slice(messages, pageNo), total: messages.length, page: pageNo, pageSize: size, knowledge: slice(notes, kPage), knowledgeTotal: notes.length, knowledgePage: kPage, knowledgePageSize: size }
    }
    case 'automation': return { audit: [], reportDiagnostics: [], reportAttempts: [] }
    case 'interviews': return interviews(p)
    case 'search': {
      const q = (p.get('q') ?? '').trim()
      if (!q) return [400, { error: '无效查询参数' }]
      const entryParams = new URLSearchParams({ q, page: p.get('page') ?? '1', pageSize: p.get('pageSize') ?? '20' })
      if (p.get('type')) entryParams.set('type', p.get('type'))
      const section = (body) => Array.isArray(body) ? { error: '内容暂不可用' } : body
      return {
        entries: section(entries(entryParams)),
        qa: section(data('conversations', new URLSearchParams({ q, view: 'qa', page: '1', pageSize: '5' }))),
        knowledge: section(data('knowledge', new URLSearchParams({ q, page: '1', pageSize: '5' }))),
        interviews: section(interviews(new URLSearchParams({ q }))),
      }
    }
    case 'me': return [authed ? 200 : 401, { authed }]
    case 'login': authed = true; return { ok: true }
    case 'logout': if (method === 'POST') authed = false; return { ok: true }
    default: return [404, { error: 'not found' }]
  }
}

// #226: entry status (Q&A tab only) and the asker, by the name shown; the mock shows names as stored.
const conversationFiltersOk = p => (!p.has('entry') || (['yes', 'no'].includes(p.get('entry')) && (p.get('view') ?? 'qa') === 'qa')) && (!p.has('speaker') || (p.get('speaker').trim() && [...p.get('speaker').trim()].length <= 64)) && (!p.has('topic') || /^[a-z0-9-]{1,40}$/.test(p.get('topic')))
const conversationFilter = p => c => {
  const speaker = p.get('speaker')?.trim(), cited = ENTRIES.some(e => e.sourceIds.includes(c.id))
  return (!speaker || (c.kind === 'qa' ? c.question : c.message).speaker === speaker) && (!p.get('entry') || c.kind !== 'qa' || cited === (p.get('entry') === 'yes')) && (!p.get('topic') || topicLabel(c.id)?.id === p.get('topic'))
}
const beijingDay = t => new Date(Date.parse(t) + 8 * 3600_000).toISOString().slice(0, 10)
// Workspace (#221): what changed in the last week, and the member's own questions — a few group
// questions in each public state plus private ones that only they can see.
// Withdrawal requests (#228): one synthetic open request; "申请撤回" in 我的问答 adds more.
const asked = () => dataset?.conversations ?? [qa('c1', '合成问答 #1'), qa('c2', '合成问答 #2'), qa('c3', '合成问答 #3')]
const WITHDRAWALS = dataset ? [] : [{ id: 'w1', questionId: 'c3', reason: '示例理由：问题里提到了自己的项目细节', createdAt: '2026-10-03T08:00:00Z', status: 'pending' }]
function withdrawals(method, body) {
  if (!authed) return [401, { error: '未登录' }]
  if (method === 'GET') {
    const items = WITHDRAWALS.filter(w => w.status === 'pending').map(({ status: _s, ...w }) => { const c = asked().find(x => x.id === w.questionId); return { ...w, public: true, qa: c ? { question: c.question, answer: c.answer } : null } })
    return [200, { items, total: items.length }]
  }
  const w = WITHDRAWALS.find(x => x.id === body.id && x.status === 'pending')
  if (!['withdraw', 'reject'].includes(body.decision)) return [400, { error: '参数无效' }]
  if (!w) return [404, { error: '申请不存在或已处理' }]
  w.status = body.decision === 'withdraw' ? 'withdrawn' : 'rejected'
  return [200, { ok: true }]
}
const withdrawalOf = id => { const s = WITHDRAWALS.filter(w => w.questionId === id).at(-1)?.status; return s === 'pending' || s === 'rejected' ? s : null }
function myQuestions() {
  const cited = id => ENTRIES.find(e => e.sourceIds.includes(id))
  const mine = asked().slice(0, 3).filter(c => WITHDRAWALS.every(w => w.questionId !== c.id || w.status !== 'withdrawn')).map(c => {
    const entry = cited(c.id)
    const qaPath = (() => { try { return /^[a-f0-9]{24}$/.test(c.id) ? qaCanonicalPath(c.id, c.question.text) : undefined } catch { return undefined } })()
    return { id: c.id, t: c.question.t, source: 'group', question: c.question.text, ...(c.answer?.text ? { answer: c.answer.text } : {}), status: entry ? 'entry' : 'public', url: entry ? `/entries?id=${entry.id}` : (qaPath ?? `/discussions?id=${c.id}`), withdrawal: withdrawalOf(c.id) }
  })
  return [...mine,
    { id: 'p1', t: '2026-10-02T13:20:00Z', source: 'group', question: '示例：周末有人一起组队做 agent 评测吗？', status: 'private_group', withdrawal: null },
    { id: 'p2', t: '2026-10-03T02:10:00Z', source: 'private', question: '示例：帮我把这周想读的三篇条目排个顺序', answer: '示例回答：先读概念，再读设计，最后读评测。\n\n- 先搞清概念\n- 再看设计取舍\n- 最后看怎么评测', status: 'only_you', withdrawal: null },
    { id: 'p3', t: '2026-09-30T09:00:00Z', source: 'private', question: '示例：我的简历项目该怎么讲？', answer: '示例回答：讲清谁需要它、难在哪、你怎么取舍。', status: 'only_you', withdrawal: null },
    { id: 'w1', t: '2026-10-01T08:30:00Z', source: 'web', question: '示例：上下文工程和提示词工程有什么区别？', answer: '示例回答：提示词是一句话，上下文是整套材料。', status: 'only_you', threadId: 't-mock-1', withdrawal: null },
  ].sort((a, b) => b.t.localeCompare(a.t))
}
// #1035: the two mail switches, off until the reader turns them on. `--mail off` answers as production without the switch.
// #1208: synthetic weekly drafts. A pending draft (weekly_picks.status, 0060) is only public after an admin publishes it; the nickname is already the "群友N" fallback, like the real preview.
const weeklyDrafts = [
  { week: '2026-10-26', weekEnd: '2026-11-01', title: '本周值得看：向量库选型与提示词版本管理', intro: '这一周群里讨论最多的两个问题，群友1也提了建议，每条都带着原始讨论的出处。', generatedAt: '2026-11-02', state: 'pending', items: [
    { title: '向量库怎么选：先看数据量再看运维', summary: '十万条以内用现成的就够了；群友1的做法是先压测再换。', path: '/qa/89abcdef-vector-db', date: '2026-10-27' },
    { title: '提示词怎么做版本管理', summary: '和代码放一起，每次改动带评测结果。', path: '/qa/fedcba98-prompt-versions' },
  ] },
  { week: '2026-10-19', weekEnd: '2026-10-25', title: '本周值得看：RAG 切块、评测集与多 agent 的取舍', intro: '这一周群里讨论最多的三个问题，每条都带着原始讨论的出处。', generatedAt: '2026-10-26', state: 'published', items: [
    { title: 'RAG 切块：固定长度还是按语义？', summary: '先用固定长度跑通，再看召回；表格和代码块别切断。', path: '/qa/0123abcd-rag-chunking', date: '2026-10-20' },
    { title: '评测集怎么从真实问题里建起来', summary: '从线上问题抽样，先标 30 条，再按失败类型补。', path: '/a/0f1e2d3c-4b5a-4968-8776-655443322110-eval-set', date: '2026-10-22' },
    { title: '什么时候该用多 agent', summary: '能不上就别上；只有任务能并行、上下文互相隔离时才值得拆。', path: '/qa/4567ef01-multi-agent' },
  ] },
  { week: '2026-10-12', weekEnd: '2026-10-18', title: '本周值得看', intro: '', generatedAt: '2026-10-19', state: 'published', items: [] },
]
const weeklyPublicView = ({ week, weekEnd, title, intro, generatedAt, items }) => ({ week, weekEnd, title, intro, generatedAt, items })
const weeklyAdminRow = (w, withPreview) => ({
  week: w.week, state: w.state, generatedAt: `${w.generatedAt}T01:00:00.000Z`,
  publishable: true, summary: { week: w.week, title: w.title, count: w.items.length }, ...(withPreview ? { preview: weeklyPublicView(w) } : {}),
})
// #1283: synthetic idea wall rows (idea_wall, 0080). Only 'published' ones are public. Nicknames are made up.
const ideaRows = [
  { id: 5, text: '想搭一个自动点外卖叠券的 agent，下单前把各平台的券都比一遍。', nick: '小红', state: 'pending', submittedAt: '2026-10-30T03:00:00.000Z' },
  { id: 4, text: '给群里的 bot 加一个「今天谁还没打卡」的提醒。', nick: '群友', state: 'published', submittedAt: '2026-10-29T03:00:00.000Z' },
  { id: 3, text: '一个帮我审 PDF 合同、只标出风险条款的助理。', nick: '阿杰', state: 'published', submittedAt: '2026-10-27T03:00:00.000Z' },
  { id: 2, text: '自动买菜：根据冰箱里剩的东西和菜价生成清单。', nick: '群友', state: 'withdrawn', submittedAt: '2026-10-20T03:00:00.000Z' },
]
// MCP keys (#1296): two synthetic keys, one used and one revoked. A made key's secret is random and shown once, as on the Worker.
// `--mcp-keys off` answers 404, as before the group is switched on.
const mcpKeys = [
  { id: 'a1b2c3d4e5f60718', label: '公司电脑的 Cursor', display: 'jj_Xk3p…9QwZ', createdAt: '2026-10-20T02:00:00.000Z', lastUsedOn: '2026-10-28', revokedAt: null },
  { id: '0f1e2d3c4b5a6978', label: '旧笔记本', display: 'jj_Ab7d…2LmN', createdAt: '2026-10-02T02:00:00.000Z', lastUsedOn: '2026-10-09', revokedAt: '2026-10-12T05:00:00.000Z' },
]
// #1537: the same numbers the Worker sends (PLANS / MCP_MINUTE_LIMIT), plus a synthetic today-count so the account card can show it offline.
const mcpQuotaView = () => ({ daily: PLANS.free.daily, perMinute: MCP_MINUTE_LIMIT, used: 12, resetsAt: nextResetAt(Date.now()) })
const mcpKeyList = () => ({ keys: mcpKeys, max: 5, endpoint: `http://127.0.0.1:${port}/mcp`, quota: mcpQuotaView() })
function mcpKeysRoute(method, body) {
  if (args['mcp-keys'] === 'off') return [404, { error: 'not found' }]
  if (method === 'GET') return [200, mcpKeyList()]
  if (body.action === 'create') {
    if (mcpKeys.filter(k => !k.revokedAt).length >= 5) return [409, { error: '最多同时保留 5 个有效 key，先吊销不用的' }]
    const secret = `jj_${crypto.randomBytes(32).toString('base64url')}`
    const key = { id: crypto.randomBytes(8).toString('hex'), label: String(body.label || '未命名'), display: `${secret.slice(0, 7)}…${secret.slice(-4)}`, createdAt: new Date().toISOString(), lastUsedOn: null, revokedAt: null }
    mcpKeys.unshift(key)
    return [201, { key, secret }]
  }
  const key = mcpKeys.find(k => k.id === body.id)
  if (body.action !== 'revoke' || !key) return [404, { error: '没有找到这个 key' }]
  key.revokedAt ??= new Date().toISOString()
  return [200, { ok: true }]
}
const mailSwitches = { weekly: false, release: false }
// #1297: the OAuth clients this account authorized for /mcp. `--mcp off` answers 404 as production does before MCP is on.
const mcpClientsList = [
  { id: 'jjg_mock-claude', name: 'Claude（示例）', createdAt: '2026-10-28T09:30:00.000Z' },
  { id: 'jjg_mock-chatgpt', name: 'ChatGPT（示例）', createdAt: '2026-10-27T14:05:00.000Z' },
]
const mailAvailable = args.mail !== 'off'
// 我的画像 (#1167, owner API of #1157): a member has facts from two synthetic groups (the second one paused) and
// one from the web; an email account has none. `--profile off` answers 404, as before production opens it.
// Group keys are opaque like the Worker's keyed hash; no group or QQ number anywhere.
const profileOn = args.profile !== 'off'
const fact = (id, category, label, text, over = {}) => ({ id: `pf_${id.padEnd(20, '0')}`, category, label, text, origin: 'model', confidence: 0.8, observedAt: '2026-10-12T06:20:00Z', eventAt: null, updatedAt: '2026-10-12T07:00:00Z', expired: false, basis: [], ...over })
const ask = (at, question) => ({ at, question })
const seedProfile = () => [
  { kind: 'group', key: 'g3f1a9c2e7b40', paused: false, facts: [
    fact('a1', 'learning', '在学', '在学 LangGraph，想做一个会自己查资料的 agent', { observedAt: '2026-10-20T11:05:00Z', updatedAt: '2026-10-20T12:00:00Z', basis: [ask('2026-10-18T13:40:00Z', '示例：LangGraph 的 state 怎么设计比较好？'), ask('2026-10-20T11:05:00Z', '示例：agent 查资料的时候怎么防止它一直绕圈？')] }),
    fact('a2', 'status', '近况', '下周三有一场面试，在准备项目介绍', { observedAt: '2026-10-22T02:10:00Z', eventAt: '2026-10-29', updatedAt: '2026-10-22T03:00:00Z', basis: [ask('2026-10-22T02:10:00Z', '示例：面试时项目介绍讲多久合适？')] }),
    fact('a3', 'level:Python', '水平（Python）', 'Python 写得熟，平时用它写脚本和小工具', { basis: [ask('2026-10-10T09:00:00Z', '示例：Python 的 asyncio 和多线程怎么选？'), ask('2026-10-12T06:20:00Z', '示例：写一个批量改文件名的脚本，有什么坑？')] }),
    fact('a4', 'preference', '偏好', '喜欢先给结论，再给一个能跑的小例子', { origin: 'user', observedAt: '2026-10-08T08:00:00Z', updatedAt: '2026-10-21T15:30:00Z', basis: [ask('2026-10-08T08:00:00Z', '示例：能不能直接说结论，例子短一点？')] }),
    fact('a5', 'goal', '目标', '想在年底前找到 AI 应用方向的实习', { observedAt: '2026-10-05T10:00:00Z', updatedAt: '2026-10-05T11:00:00Z', basis: [ask('2026-10-05T10:00:00Z', '示例：AI 应用岗的实习一般看什么？')] }),
    fact('a6', 'level:前端', '水平（前端）', '刚开始学 React，还不熟', { expired: true, observedAt: '2026-09-28T04:00:00Z', updatedAt: '2026-10-15T02:00:00Z', basis: [ask('2026-09-28T04:00:00Z', '示例：React 的 useEffect 为什么会执行两次？')] }),
  ] },
  { kind: 'group', key: 'g9b07d15ac3e2', paused: true, facts: [
    fact('b1', 'learning', '在学', '在看 agent 评测相关的文章', { observedAt: '2026-09-30T12:00:00Z', updatedAt: '2026-09-30T13:00:00Z', basis: [ask('2026-09-30T12:00:00Z', '示例：agent 评测一般用哪些指标？')] }),
  ] },
  { kind: 'web', key: 'web', paused: false, facts: [
    fact('c1', 'preference', '偏好', '回答长一点没关系，但要分点写', { origin: 'user', observedAt: '2026-10-16T09:00:00Z', updatedAt: '2026-10-19T09:30:00Z' }),
  ] },
]
let PROFILE = seedProfile()
function profileRoute(method, body) {
  if (!profileOn) return [404, { error: 'not found' }]
  const mine = () => viewer.bound ? PROFILE : []
  if (method === 'POST') {
    const keys = Object.keys(body ?? {}).sort().join(',')
    const spot = mine().flatMap(s => s.facts.map((f, i) => ({ s, f, i }))).find(x => x.f.id === body?.id)
    if (keys === 'action,id,text' && body.action === 'edit') {
      const text = String(body.text ?? '').replace(/\s+/g, ' ').trim()
      if ([...text].length < 2 || [...text].length > 80) return [400, { error: '每条 2 到 80 个字', code: 'length' }]
      if (/\d{5,}/.test(text)) return [400, { error: '不要写号码', code: 'number' }]
      if (!spot) return [404, { error: '找不到这条' }]
      Object.assign(spot.f, { text, origin: 'user', expired: false, updatedAt: new Date().toISOString() })
    } else if (keys === 'action,id' && body.action === 'delete') {
      if (!spot) return [404, { error: '找不到这条' }]
      spot.s.facts.splice(spot.i, 1)
    } else return [400, { error: '参数无效' }]
  }
  return [200, { scopes: mine().filter(s => s.facts.length) }]
}
function workspace(path, method, p, body) {
  if (path === '/api/workspace/mail' && !viewer.signedIn) return [401, { error: '请先登录', available: mailAvailable }]
  if (!viewer.signedIn) return [401, { error: '请先登录' }]
  if (path === '/api/workspace/mail') {
    if (method === 'POST') {
      const keys = Object.keys(body)
      if (!keys.length || keys.some(k => !(k in mailSwitches) || typeof body[k] !== 'boolean')) return [400, { error: '参数无效' }]
      if (!mailAvailable && keys.some(k => body[k] === true)) return [409, { error: '邮件订阅还没开放' }]
      Object.assign(mailSwitches, body)
    }
    return [200, { ...mailSwitches, available: mailAvailable }]
  }
  if (path === '/api/workspace/mcp-keys') return method === 'GET' || method === 'POST' ? mcpKeysRoute(method, body) : [405, { error: 'method not allowed' }]
  if (path === '/api/workspace/profile') return method === 'GET' || method === 'POST' ? profileRoute(method, body) : [405, { error: 'method not allowed' }]
  if (path === '/api/workspace/seen') return method === 'POST' ? [200, { ok: true }] : [405, { error: 'method not allowed' }]
  if (path === '/api/workspace/withdraw') {
    if (method !== 'POST') return [405, { error: 'method not allowed' }]
    if (!(viewer.bound && viewer.inGroup)) return [403, { error: '绑定 QQ 的群友才能申请撤回' }]
    const q = myQuestions().find(x => x.id === body.questionId && x.source === 'group' && (x.status === 'public' || x.status === 'entry'))
    if (!q) return [404, { error: '没有找到你这条公开的提问' }]
    if (q.withdrawal === 'pending') return [409, { error: '已经申请过撤回' }]
    WITHDRAWALS.push({ id: `w${WITHDRAWALS.length + 1}`, questionId: q.id, reason: body.reason ?? null, createdAt: new Date().toISOString(), status: 'pending' })
    return [200, { ok: true }]
  }
  if (path === '/api/workspace/level') {
    const member = viewer.bound && viewer.inGroup
    if (method === 'POST') { if (typeof body.hidden !== 'boolean') return [400, { error: '参数无效' }]; LEVEL_HIDDEN = body.hidden; return [200, { ok: true, hidden: LEVEL_HIDDEN }] }
    if (!member) return [200, { hidden: LEVEL_HIDDEN, level: null, levelUp: null }]
    const levelUp = MY_LEVEL.rank > LEVEL_SEEN ? { rank: MY_LEVEL.rank, name: MY_LEVEL.name } : null
    LEVEL_SEEN = MY_LEVEL.rank
    return [200, { hidden: LEVEL_HIDDEN, levelUp, level: { ...MY_LEVEL, score: 52, next: { rank: 4, name: '引路人', need: 48 }, perks: [], items: [
      { label: '回答被整理进答案', count: 4, points: 40 }, { label: '内容被点「有用」', count: 0, points: 0 }, { label: '纠正夹夹并被采纳', count: 0, points: 0 },
      { label: '面经投稿被公开', count: 0, points: 0 }, { label: '入群时间（每月 1 分，最多 12 分）', count: 7, points: 7 }] } }]
  }
  if (path === '/api/workspace/attribution') {
    const canEnable = viewer.bound && viewer.inGroup
    if (method === 'GET') return [200, { canEnable, attribution: ATTRIBUTION }]
    if (body.enabled === true && !canEnable) return [403, { error: '绑定 QQ 的群友才能开启署名' }]
    if (body.enabled === false) { if (ATTRIBUTION) ATTRIBUTION = { ...ATTRIBUTION, enabled: false }; return [200, { ok: true, attribution: ATTRIBUTION }] }
    const name = String(body.name ?? '').trim()
    if ([...name].length < 2 || [...name].length > 20) return [400, { error: '显示名需要 2–20 个字' }]
    if (/\d{5,}/.test(name.replace(/[\s_.-]/g, ''))) return [400, { error: '显示名不能包含 QQ 号、手机号这类长数字' }]
    ATTRIBUTION = { enabled: true, name, link: body.link || null, updatedAt: new Date().toISOString() }
    return [200, { ok: true, attribution: ATTRIBUTION }]
  }
  if (path === '/api/workspace/updates') {
    const since = new Date(Date.now() - 7 * 86400_000).toISOString()
    return [200, { since, newEntries: ENTRIES.filter(e => e.createdAt > since).map(summary), updatedEntries: ENTRIES.filter(e => e.createdAt <= since && e.updatedAt > since).map(summary), latestWeekly: { id: 'weekly-1', kind: 'weekly', date: '2026-10-04', from: '2026-09-28', to: '2026-10-04', content: '合成周报', sourceIds: [] } }]
  }
  if (path === '/api/workspace/questions') {
    const source = p.get('source')
    if (source !== null && !['group', 'private', 'web'].includes(source)) return [400, { error: '参数无效' }]
    const member = viewer.bound && viewer.inGroup, all = member ? myQuestions() : []
    const sources = Object.fromEntries(['group', 'private', 'web'].map(s => [s, all.filter(q => q.source === s).length])), items = all.filter(q => !source || q.source === source)
    return [200, { member, items, total: items.length, page: 1, pageSize: 20, sources }]
  }
  return [404, { error: 'not found' }]
}

function datasetStats() {
  const week = new Date(Date.now() - 7 * 86400_000).toISOString()
  const hotTopics = TOPICS.map(t => ({ id: t.id, name: t.name, count: ENTRIES.filter(e => e.topic?.id === t.id && e.updatedAt >= week).length })).filter(t => t.count).sort((a, b) => b.count - a.count).slice(0, 3)
  return { total: ENTRIES.length, newThisWeek: ENTRIES.filter(e => e.createdAt >= week).length, updatedThisWeek: ENTRIES.filter(e => e.createdAt < week && e.updatedAt >= week).length, hotTopics }
}
function withQaPath(c) {
  if (!c?.question?.text || !/^[a-f0-9]{24}$/.test(c.id)) return c
  try { const code = assignQaCode(c.id); return { ...c, code, path: qaCanonicalPath(code, c.question.text) } } catch { return c }
}
function feedDiscussions() {
  return feedRows().filter(row => row.kind === 'discussion').map(row => ({
    kind: 'standalone', id: row.id, t: row.t,
    message: { id: row.id, t: row.t, role: 'user', speaker: '群友', text: row.title },
  })).sort((a, b) => b.t.localeCompare(a.t) || a.id.localeCompare(b.id))
}
function datasetConversations(p) {
  const all = [...dataset.conversations].map(withQaPath).sort((x, y) => y.t.localeCompare(x.t))
  const notes = feedDiscussions()
  const q = p.get('q')?.toLowerCase()
  const inRange = row => (!p.get('from') || beijingDay(row.t) >= p.get('from')) && (!p.get('to') || beijingDay(row.t) <= p.get('to'))
  const matchedNotes = notes.filter(row => (!q || row.message.text.toLowerCase().includes(q)) && inRange(row)).filter(conversationFilter(p))
  if (p.get('id')) {
    const key = p.get('id')
    const at = all.findIndex(x => x.id === key || x.code === key)
    if (at >= 0) return { items: [withTopic(all[at])], total: 1, page: 1, pageSize: 1, qaCount: all.length, otherCount: notes.length, index: at }
    const noteAt = notes.findIndex(x => x.id === key)
    if (noteAt >= 0) return { items: [notes[noteAt]], total: 1, page: 1, pageSize: 1, qaCount: all.length, otherCount: notes.length, index: noteAt }
    return [404, { error: '内容暂不可用' }]
  }
  const size = Number(p.get('pageSize') ?? 20), n = Number(p.get('page') ?? 1)
  if (p.get('view') === 'other') {
    return { items: matchedNotes.slice((n - 1) * size, n * size), total: matchedNotes.length, page: n, pageSize: size, qaCount: all.length, otherCount: matchedNotes.length }
  }
  const hits = all.filter(c => (!q || (c.question.text + c.answer.text).toLowerCase().includes(q)) && inRange(c)).filter(conversationFilter(p))
  return { items: hits.slice((n - 1) * size, n * size).map(withTopic), total: hits.length, page: n, pageSize: size, qaCount: hits.length, otherCount: matchedNotes.length }
}

function matches(rule, pathname, p) {
  if (rule.path !== pathname) return false
  return Object.entries(rule.match ?? {}).every(([k, v]) => (v === null ? !p.has(k) : p.get(k) === v))
}

// #1202: synthetic 知识缺口 rows, shaped like knowledge_gap_weekly (0057). Topics only, like the real read; status and suggestion persist for the process.
const GAP_WEEK = '2026-10-19'
const gapRows = [
  ['面经怎么投', 'missing_content', ['面经怎么投递', '面经投哪里'], 14], ['实习内推', 'missing_content', ['有没有实习内推'], 11], ['简历模板', 'retrieval', ['简历模板在哪'], 9],
  ['agent 评测', 'missing_content', ['agent 评测怎么做'], 8], ['校招时间线', 'retrieval', ['校招什么时候开始'], 7], ['薪资谈判', 'missing_content', ['怎么谈薪资'], 6],
  ['转码路线', 'missing_content', ['非科班怎么转码'], 5], ['算法刷题顺序', 'missing_content', ['刷题先从哪类开始'], 4], ['远程实习', 'missing_content', ['远程实习靠谱吗'], 3], ['作品集', 'retrieval', ['作品集放什么'], 2],
].map(([topic, kind, samples, count], i) => ({ id: i + 1, topic, kind, samples, count, status: i === 4 ? 'filled' : i === 7 ? 'ignored' : 'pending', suggestion: i === 4 ? 'faq' : '', statusAt: null, reappeared: i === 4 ? false : null }))
function gapReport(p) {
  const pick = key => p.get(key) || ''
  const items = gapRows.filter(r => (!pick('kind') || r.kind === pick('kind')) && (!pick('status') || r.status === pick('status')))
  const n = status => gapRows.filter(r => r.status === status).length
  return { week: GAP_WEEK, weeks: [GAP_WEEK], asOf: '2026-10-27T01:00:00.000Z', metrics: { total: gapRows.length, pending: n('pending'), filled: n('filled'), ignored: n('ignored'), reappeared: 0, searches: 40, zeroResults: 10, zeroRate: 0.25 }, items }
}
async function readBody(req) { let body = ''; for await (const chunk of req) body += chunk; return body }

// #960: the admin model page. Synthetic values only.
const MODEL_NAMES = {
  ds41: 'DeepSeek V4.1 Flash · DeepSeek 官方',
  hydrogen: 'Gemini 4 Hydrogen · Google AI Studio',
}
const MODEL_IDS = {
  ds41: ['deepseek-official', 'deepseek-flash'],
  hydrogen: ['google-ai-studio', 'gemini-4-hydrogen'],
}
const MODEL_AVAILABLE = {
  ds41: { available: true },
  hydrogen: { available: false, note: '群 Worker 缺 GEMINI_API_KEY' },
}
const modelMock = { setting: { primary: 'ds41', backup: [] }, source: 'row', updatedAt: '2026-10-19T03:12:00.000Z', updatedBy: 'password', audit: [
  { at: '2026-10-19T03:12:00.000Z', actor: 'password', before: { primary: 'hydrogen', backup: ['ds41'] }, after: { primary: 'ds41', backup: [] } },
  { at: '2026-10-17T09:40:00.000Z', actor: 'access:admin@example.org', before: { primary: 'ds41', backup: [] }, after: { primary: 'hydrogen', backup: ['ds41'] } },

], groups: [{ groupId: '20002', alias: 'hydrogen', switchedAt: '2026-10-14T08:00:00.000Z' }, { groupId: '20005', alias: null, switchedAt: null }] }
const modelChoice = alias => ({ alias, provider: MODEL_IDS[alias][0], id: MODEL_IDS[alias][1], name: MODEL_NAMES[alias], ...MODEL_AVAILABLE[alias] })
function addIsoDays(day, n) {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d) + n * 86400000).toISOString().slice(0, 10)
}
const comparedCount = (value, previous) => ({ value, previous, delta: value - previous, ratio: previous === 0 ? null : value / previous })
function syntheticUsersMetrics(from, to) {
  return {
    section: 'users', from, to, previousFrom: addIsoDays(from, -30), previousTo: addIsoDays(from, -1),
    asOf: '2026-10-23T02:15:00.000Z', timezone: 'Australia/Melbourne',
    newAccounts: comparedCount(14, 9), activeAccounts: comparedCount(37, 29), deleted: comparedCount(1, 0),
    bindings: { bound: comparedCount(22, 18), accounts: comparedCount(40, 36), rate: { value: 0.55, previous: 0.5, delta: 0.05, ratio: 1.1 } },
    guest: { calendar: 'Asia/Shanghai', cleanupDays: 8, limit: 200, questions: comparedCount(180, 150), capHits: comparedCount(3, 1), days: [{ day: to, questions: 40, capped: false }] },
    login: { calendar: 'UTC', cleanupDays: 2, sends: comparedCount(48, 40), days: [{ day: to, sends: 6 }] },
  }
}
function modelState() {
  const chain = [modelMock.setting.primary, ...modelMock.setting.backup].map(modelChoice)
  const topics = chain.filter(m => m.alias === 'ds41')
  return { ...modelMock, availability: 'checked', choices: { primary: ['ds41', 'hydrogen'].map(modelChoice), backup: ['ds41'].map(modelChoice) }, surfaces: [
    { key: 'group', label: 'QQ 群回答（云上群）', follows: true, models: chain, note: '没有单独设置模型的群用这里，下一轮生效' },
    { key: 'jobs', label: '后台任务：审核、提炼、日报', follows: true, models: chain, note: '下一次任务生效' },
    { key: 'topics', label: '话题归类', follows: true, models: topics.length ? topics : [modelChoice('ds41')], note: '只用其中的 DeepSeek V4.1 Flash；都不是时用 DeepSeek 官方' },
    { key: 'bot', label: 'Mac mini 上的 bot', follows: true, models: chain, note: '约 1 分钟内同步下去；bot 自己回答的群，群模型文件仍优先' },
    { key: 'web', label: '网页夹夹', follows: false, models: [{ alias: null, provider: 'deepseek-official', id: 'deepseek-flash', name: 'DeepSeek 官方' }], note: '直连 DeepSeek 官方，不跟随这里的设置' },
  ] }
}

// #1091: synthetic counts for GET /api/admin/metrics. No account, email or QQ id.
function shiftDay(day, delta) {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10)
}
function adminMetrics(p) {
  if (!authed) return [401, { error: '未登录' }]
  const section = p.get('section')
  const from = p.get('from') ?? ''
  const to = p.get('to') ?? ''
  const known = ['qa', 'group', 'model', 'health', 'users', 'content', 'ops']
  if (!known.includes(section)) return [400, { error: '参数无效' }]
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) return [400, { error: '日期范围错误' }]
  const span = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1
  if (!Number.isFinite(span) || span > 366) return [400, { error: '日期范围错误' }]
  const previousTo = shiftDay(from, -1)
  const previousFrom = shiftDay(previousTo, 1 - span)
  const days = []
  for (let t = Date.parse(`${from}T00:00:00Z`), end = Date.parse(`${to}T00:00:00Z`), i = 0; t <= end && i < 90; i++, t += 86400000) days.push(new Date(t).toISOString().slice(0, 10))
  const sum = (rows, key) => rows.reduce((n, row) => n + (row[key] ?? 0), 0)
  const webDaily = days.map((day, i) => ({ day, failed: i === days.length - 1 ? 2 : i === days.length - 2 ? 1 : 0, timeout: i === days.length - 3 ? 1 : 0, fallback: null }))
  const groupDaily = days.map((day, i) => ({ day, failed: i === days.length - 1 ? 1 : 0, timeout: 0, fallback: i % 5 === 0 ? 1 : 0 }))
  const last = days.at(-1) ?? to
  const prev = days.at(-2) ?? from
  // Identity fields are sent on purpose. The page must drop them and never render them.
  const metrics = {
    qa: {
      questions: { value: 128, previous: 110 }, successRate: { value: 91.2, previous: 97.4 }, p95Ms: { value: 2400, previous: 2200 },
      // #1093: the same three overview numbers, plus the问答 breakdown. 114/125 = 91.2%, and 114+6+3+2+3 = 128.
      p50Ms: { value: 2800, previous: 3200 }, rateLimited: { value: 3, previous: 2 },
      outcomes: { ok: { value: 114, previous: 100 }, failed: { value: 6, previous: 4 }, timeout: { value: 3, previous: 2 }, aborted: { value: 2, previous: 2 } },
      retrievedZero: { value: 16, previous: 11 }, retrievedZeroRate: { value: 12.5, previous: 10 },
      tiers: { guest: { value: 50, previous: 48 }, email: { value: 45, previous: 40 }, member: { value: 33, previous: 22 } },
    },
    users: { activeAccounts: { value: 37, previous: 29 } },
    group: {
      answers: {
        value: 54, previous: 48,
        byStatus: { ok: 45, refused: 2, failed: 3, timeout: 2, aborted: 2, dropped: 0 },
        byFailure: [{ code: 'service', count: 3 }],
        fallback: 4, toolCalls: 11, p50ms: 1800, p95ms: 6400,
      },
      refusals: { value: 6, previous: 9 },
      alerts: { ingestAlerting: 1, previous: 0, ingestFailures: 5, mentionOpen: 0 },
    },
    ops: {
      reportWindow: 'abnormal', crawler5xx: { value: 3, previous: 0 }, feedbackBacklog: { value: 0, previous: 1 },
      windows: [
        { kind: 'daily', from: prev, to: prev, status: 'failed', reason: 'coverage_raw_incomplete', published: false, delivery: 'failed', groupId: 'synthetic-group' },
        { kind: 'daily', from: last, to: last, status: 'review_accepted', reason: null, published: true, delivery: 'sent' },
        { kind: 'weekly', from, to: last, status: 'review_pending', reason: null, published: false, delivery: 'none' },
      ],
      previousWindows: 3, previousAbnormal: 0, previousPublished: 2,
      mail: { failed: { value: 3, previous: 1 }, sent: { value: 28, previous: 30 }, sending: { value: 1, previous: 0 }, empty: null },
      quarantine: { count: { value: 2, previous: 2 }, empty: null },
    },
    content: { published: { value: 12, previous: 9 } },
    health: {
      web: { failed: { value: sum(webDaily, 'failed'), previous: 1 }, timeout: { value: sum(webDaily, 'timeout'), previous: 0 }, fallback: null, daily: webDaily, empty: null },
      group: { failed: { value: sum(groupDaily, 'failed'), previous: 4 }, timeout: { value: sum(groupDaily, 'timeout'), previous: 2 }, fallback: { value: sum(groupDaily, 'fallback'), previous: 5 }, daily: groupDaily, empty: null },
      alerts: { ingestFailures: { value: 4, previous: 1 }, mentionOpen: { value: 0, previous: null }, empty: null },
    },
  }
  const asOf = '2026-10-23T02:40:00.000Z'
  if (section === 'model') {
    // #1097: same fields as #1087 section=model. Amounts stay absent (#716).
    const body = syntheticModelMetrics(from, to, new Date().toISOString())
    return [200, {
      section: 'model', zone: 'Australia/Melbourne', from, to,
      previous: { from: body.previousFrom, to: body.previousTo },
      asOf: body.asOf, groupModels: body.groupModels, webModels: body.webModels,
      setting: body.setting, changes: body.changes,
    }]
  }
  if (section === 'users') {
    // Counts only. The shared envelope below carries an email on purpose for the other sections.
    const rich = syntheticUsersMetrics(from, to)
    return [200, {
      ...rich, previousFrom, previousTo, asOf, empty: null,
      metrics: { activeAccounts: { value: rich.activeAccounts.value, previous: rich.activeAccounts.previous } },
    }]
  }
  // #1215: group and health send what src/admin-metrics/{group,health}.ts send, not the old nested `metrics`.
  const head = { section, zone: 'Australia/Melbourne', from, to, previous: { from: previousFrom, to: previousTo }, asOf }
  const compare = (current, previous) => ({ current, previous, ratio: previous === 0 ? null : (current - previous) / previous })
  if (section === 'group') {
    const g = metrics.group
    return [200, {
      ...head,
      turns: compare(54, 48), answered: compare(g.answers.byStatus.ok, 40),
      status: Object.fromEntries(Object.entries(g.answers.byStatus).map(([key, n]) => [key, compare(n, key === 'ok' ? 40 : 1)])),
      failures: { service: compare(3, 2) },
      fallback: compare(g.answers.fallback, 3), fallbackShare: { current: 0.07, previous: 0.06, points: 0.01 }, toolCalls: compare(g.answers.toolCalls, 9),
      p50Ms: compare(g.answers.p50ms, 1700), p95Ms: compare(g.answers.p95ms, 6000), refusalHits: compare(g.refusals.value, g.refusals.previous),
      days: days.map(day => ({ day, turns: 6, ok: 5, refused: 0, failed: 1, timeout: 0, aborted: 0, dropped: 0, fallback: 0, toolCalls: 1, refusalHits: 0 })),
    }]
  }
  if (section === 'health') {
    return [200, {
      ...head,
      web: { failed: compare(sum(webDaily, 'failed'), 1), timeout: compare(sum(webDaily, 'timeout'), 0), days: webDaily.map(({ day, failed, timeout }) => ({ day, failed, timeout })) },
      group: { failed: compare(sum(groupDaily, 'failed'), 4), timeout: compare(sum(groupDaily, 'timeout'), 2), fallback: compare(sum(groupDaily, 'fallback'), 5), days: groupDaily },
      alerts: { groups: 3, ingestFailures: 5, ingestAlerted: 1, mentionAlerted: 0 },
    }]
  }
  if (section === 'qa') {
    // #1093 rejects an email anywhere on the body, so this section skips the shared envelope.
    // The wire body the real route sends (flat, `previous: {from, to}`, rates as fractions), with the #1332 per-day pace.
    const q = metrics.qa
    const p90 = [27900, 20400, 40000, 18200, 16900, 26800, 26400]
    const pace = days.slice(-31).map((day, i) => {
      const slow = p90[i % p90.length]
      return { day, turns: 18 + (i * 7) % 15, p50Ms: Math.round(slow * 0.38), p90Ms: slow, over30s: slow > 30000 ? 3 + i % 4 : slow > 26000 ? 1 : 0,
        avgToolCalls: Math.round((1.4 + (slow / 40000) * 2) * 10) / 10, avgOutputTokens: Math.round(900 + (slow / 40000) * 1300) }
    })
    let run = 0, lastDay = null
    for (const d of pace) { run = d.p90Ms > 25000 ? run + 1 : 0; if (run >= 2) lastDay = d.day }
    return [200, {
      section, from, to, previous: { from: previousFrom, to: previousTo }, asOf, zone: 'Australia/Melbourne',
      questions: compare(q.questions.value, q.questions.previous), successRate: { current: 0.912, previous: 0.974, points: -0.062 },
      p50Ms: compare(q.p50Ms.value, q.p50Ms.previous), p95Ms: compare(q.p95Ms.value, q.p95Ms.previous), missedShare: { current: 0.125, previous: 0.1, points: 0.025 },
      status: Object.fromEntries(Object.entries(q.outcomes).map(([key, v]) => [key, compare(v.value, v.previous)])),
      pace, paceAlert: { fired: lastDay !== null, thresholdMs: 25000, days: 2, lastDay },
    }]
  }
  const envelope = { section, from, to, previousFrom, previousTo, previous: { from: previousFrom, to: previousTo }, zone: 'Australia/Melbourne', asOf, empty: null, groupId: 'synthetic-group', email: 'not-shown@example.com', metrics: metrics[section] }
  // #1095 reads the #1089 bodies. Overview and health still read metrics.ops, so that object stays.
  if (section === 'content') return [200, { ...envelope, ...contentMetricsBody() }]
  if (section === 'ops') return [200, { ...envelope, ...opsMetricsBody() }]
  return [200, envelope]
}
const countFlow = (added, previousAdded) => ({ added, previousAdded, delta: added - previousAdded })
function contentMetricsBody() {
  return {
    content: {
      entries: { total: 37, byStatus: { draft: 5, published: 30, hidden: 2 }, featured: 12, ...countFlow(4, 3), featuredAdded: 2, previousFeaturedAdded: 1, featuredDelta: 1 },
      knowledge: { total: 18, ...countFlow(2, 2) },
      qa: { total: 42, ...countFlow(5, 4) },
      interviews: { total: 9, byState: { pending: 2, published: 6, hidden: 1, withdrawn: 0 }, ...countFlow(1, 1) },
      topics: { total: 6, ...countFlow(1, 0) },
      assignments: { total: 20, byStatus: { applied: 16, pending: 4 }, ...countFlow(3, 2) },
    },
    review: {
      entryPending: { count: 3, ...countFlow(1, 1) },
      nominationsOpen: { count: 2, ...countFlow(1, 0) },
      interviewsPending: { count: 2, ...countFlow(1, 0) },
      reviewCandidates: { count: 4, added: null, previousAdded: null, delta: null },
      quarantined: { count: 1, ...countFlow(1, 0) },
    },
  }
}
function opsMetricsBody() {
  const reportRate = Math.round((6 / 7) * 10000) / 10000
  const mailRate = Math.round((8 / 9) * 10000) / 10000
  const delta = (current, previous) => Math.round((current - previous) * 10000) / 10000
  return {
    reports: {
      runs: { total: 7, published: 6, byStatus: { review_accepted: 6, failed: 1 }, byReason: { '': 6, coverage_raw_incomplete: 1 }, previousTotal: 6, previousPublished: 6, delta: 1, publishedDelta: 0 },
      deliveries: { byState: { sending: 0, sent: 6, failed: 1, unknown: 0 }, previousByState: { sending: 0, sent: 6, failed: 0, unknown: 0 }, successRate: reportRate, previousSuccessRate: 1, delta: delta(reportRate, 1) },
    },
    mail: {
      subscribers: { enabled: 9, byKind: { weekly: 6, release: 3 }, updated: 2, previousUpdated: 1, delta: 1 },
      deliveries: { byStatus: { sending: 0, sent: 8, failed: 1 }, previousByStatus: { sending: 0, sent: 9, failed: 0 }, successRate: mailRate, previousSuccessRate: 1, delta: delta(mailRate, 1) },
    },
  }
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1'), p = url.searchParams
  if (url.pathname === '/__mock/viewer') {
    if (req.method === 'POST') { const b = JSON.parse(await readBody(req) || '{}'); setViewer(b.tier ?? 'visitor', b.silent === true, typeof b.qqPrivateOff === 'boolean' ? b.qqPrivateOff : QQ_PRIVATE_OFF) }
    res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(viewer))
  }
  if (url.pathname === '/__mock/rules') {
    if (req.method === 'POST') { const body = JSON.parse(await readBody(req) || '{}'); rules = body.rules ?? []; if ('authed' in body) authed = body.authed; if (body.clearLog) log = [] }
    res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ rules, authed }))
  }
  if (url.pathname === '/__mock/log') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(log)) }
  if (url.pathname.startsWith('/api/')) {
    const cookie = Boolean(req.headers.cookie)
    log.push({ t: Date.now(), method: req.method, path: url.pathname + url.search, cookie })
    const route = url.pathname.replace(/^\/api\/(public\/)?/, '').split('/')[0]
    const rule = rules.find(r => matches(r, url.pathname, p))
    if (rule?.hang) { req.on('close', () => {}); return }
    if (rule?.delay) await new Promise(resolve => setTimeout(resolve, rule.delay))
    if (res.destroyed) return
    if (rule?.body) { res.writeHead(rule.status ?? 200, { 'Content-Type': 'application/json; charset=utf-8' }); return res.end(JSON.stringify(rule.body)) }
    if (rule && rule.kind !== 'ok') {
      const status = rule.status ?? 500
      if (rule.kind === 'html') { res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(`<!DOCTYPE html><html><head><title>${status} Bad Gateway</title></head><body><h1>${status}</h1><p>upstream origin-internal.example /srv/private/trace-id-SYNTHETIC</p></body></html>`) }
      if (rule.kind === 'empty') { res.writeHead(status); return res.end() }
      if (rule.kind === 'badjson') { res.writeHead(status, { 'Content-Type': 'application/json' }); return res.end('{"items": [ {"id": "broken"') }
      if (rule.kind === 'text') { res.writeHead(status, { 'Content-Type': 'text/plain' }); return res.end('forbidden /srv/private/SYNTHETIC') }
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); return res.end(JSON.stringify({ error: rule.error ?? 'internal error' }))
    }
    if (url.pathname.startsWith('/api/entries')) {
      const body = req.method === 'POST' ? JSON.parse(await readBody(req) || '{}') : {}
      const [status, payload] = adminEntries(url.pathname, req.method, p, body)
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(payload))
    }
    if (url.pathname === '/api/admin/metrics') {
      // #1091 counts, plus the content tab's #1089 bodies. Synthetic only.
      // The snapshot route below is the nightly row (#1092): items, not the stand-in days list.
      const [status, payload] = adminMetrics(p)
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      return res.end(JSON.stringify(payload))
    }
    if (url.pathname === '/api/admin/knowledge-gaps') {
      res.writeHead(authed ? 200 : 401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      if (!authed) return res.end(JSON.stringify({ error: '未登录' }))
      if (req.method === 'POST') {
        const b = JSON.parse(await readBody(req) || '{}')
        const row = gapRows.find(r => r.id === b.id)
        if (row) { if (b.status) row.status = b.status; if ('suggestion' in b) row.suggestion = b.suggestion }
      }
      return res.end(JSON.stringify(gapReport(p)))
    }
    if (url.pathname === '/api/admin/analytics-snapshot') {
      // #1092: synthetic nightly snapshot. Counts only, like the real read.
      res.writeHead(authed ? 200 : 401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      if (!authed) return res.end(JSON.stringify({ error: '未登录' }))
      const item = (day, visitors) => ({
        period: 'day', day, excluded_sessions: 2, visitors, pageviews: visitors * 3,
        ask_questions: 18, ask_successes: 14, ask_failures: 3, ask_rate_limited: 1,
        ask_first_token_ms_median: 800, ask_total_ms_median: 4200, ask_empty_retrieval: 2,
        ask_entry_bottom_right: 9, ask_entry_top_bar: 4, ask_entry_home: 12,
        searches: 11, searches_zero_result: 3,
        login_page_opens: 7, login_successes: 5, devices_registered: 2,
        onboarding_welcome: 2, onboarding_first_question: 1, onboarding_bind_qq: 1,
        basis_version: '2026-11-02', note: '', written_at: `${day}T13:00:00.000Z`,
        json: {
          northStar: { openedOrAnswered: 12, openedOrAnsweredAccounts: 8, confirmedUseful: 3 },
          funnel: {
            login: [{ step: '打开 /login', visitors: 6 }, { step: 'login_success', visitors: 4 }],
            ask: [{ step: '问夹夹入口', visitors: 10 }, { step: '提问', visitors: 8 }, { step: '问夹夹回答成功', visitors: 7 }],
          },
          topQuestions: [{ term: 'agent 从哪开始', count: 3 }],
          topContent: [{ type: '条目', id: 'e1', title: '示例条目', opens: 4 }],
          topZeroTerms: [{ term: '没有的词', count: 1 }],
          sources: { byKind: { '搜索引擎': 5, 'AI 搜索': 1, QQ: 2, '其他外链': 0, '直接': 8 }, topReferrers: [{ domain: 'google.com', sessions: 5 }] },
          topPages: [{ path: '/', count: 20 }],
        },
      })
      return res.end(JSON.stringify({
        timeZone: 'Australia/Melbourne', from: '2026-10-17', to: '2026-10-23', asOf: '2026-10-23',
        items: [item('2026-10-22', 31), item('2026-10-23', 40)],
      }))
    }
    if (url.pathname === '/api/usage-stats') {
      // #796: synthetic weekly accounts and crawler counts. Counts only, like the real endpoint.
      // #1090: from/to together filter the weeks; without them the historical 8 weeks stay.
      // The crawler items are also what 「流量与爬虫」 reads (#1099, #1084).
      const send = (status, payload) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(payload)) }
      if (!authed) return send(401, { error: '未登录' })
      const weeks = ['2026-08-24', '2026-08-31', '2026-09-07', '2026-09-14', '2026-09-21', '2026-09-28', '2026-10-05', '2026-10-12']
        .map((week, i) => ({ week, active: i < 2 ? null : [0, 0, 18, 24, 31, 29, 37, 22][i], newAccounts: [3, 5, 9, 12, 8, 6, 14, 4][i], returnedNextWeek: i < 1 || i === 7 ? null : [0, 2, 4, 6, 3, 2, 7, 0][i] }))
      const from = p.get('from'), to = p.get('to'), day = /^\d{4}-\d{2}-\d{2}$/
      let shown = weeks
      if (from || to) {
        if (!from || !to || !day.test(from) || !day.test(to) || from > to) return send(400, { error: '日期格式错误' })
        shown = weeks.filter(week => week.week <= to && addIsoDays(week.week, 6) >= from)
      }
      return send(200, { since: '2026-09-08', weeks: shown, crawlers: { from: '2026-10-11', to: '2026-10-17', items: [
        { bot: 'Googlebot', verified: true, statuses: { '2xx': 465, '3xx': 3, '4xx': 3, '5xx': 0 }, total: 471, errors: 3, kinds: { home: 21, qa: 318, answer: 44, k: 40, topics: 18, sitemap: 7, robots: 8, llms: 6, other: 9 }, kindErrors: { qa: 3 } },
        { bot: 'Meta-ExternalAgent', verified: true, statuses: { '2xx': 27, '3xx': 0, '4xx': 0, '5xx': 0 }, total: 27, errors: 0, kinds: { home: 2, qa: 8, answer: 3, k: 4, topics: 2, sitemap: 1, robots: 3, llms: 2, other: 2 }, kindErrors: {} },
        { bot: 'Bingbot', verified: true, statuses: { '2xx': 160, '3xx': 0, '4xx': 0, '5xx': 0 }, total: 160, errors: 0, kinds: { home: 9, qa: 120, k: 22, sitemap: 4, robots: 5 }, kindErrors: {} },
        { bot: 'GPTBot', verified: true, statuses: { '2xx': 84, '3xx': 0, '4xx': 12, '5xx': 0 }, total: 96, errors: 12, kinds: { qa: 70, k: 14, robots: 3, other: 9 }, kindErrors: { qa: 3, other: 9 } },
        { bot: 'ClaudeBot', verified: true, statuses: { '2xx': 41, '3xx': 0, '4xx': 0, '5xx': 0 }, total: 41, errors: 0, kinds: { qa: 33, robots: 2, llms: 6 }, kindErrors: {} },
        { bot: 'Applebot', verified: true, statuses: { '2xx': 8, '3xx': 0, '4xx': 20, '5xx': 0 }, total: 28, errors: 20, kinds: { og: 6, icon: 18, u: 4 }, kindErrors: { og: 2, icon: 18 } },
        { bot: 'Baiduspider', verified: true, statuses: { '2xx': 11, '3xx': 0, '4xx': 1, '5xx': 0 }, total: 12, errors: 1, kinds: { home: 5, robots: 7 }, kindErrors: { robots: 1 } },
        { bot: 'unverified:ClaudeBot', verified: false, statuses: { '2xx': 6, '3xx': 0, '4xx': 322, '5xx': 0 }, total: 328, errors: 322, kinds: { qa: 6, probe: 300, other: 22 }, kindErrors: { probe: 300, other: 22 } },
        { bot: 'unverified:ChatGPT-User', verified: false, statuses: { '2xx': 0, '3xx': 0, '4xx': 14, '5xx': 0 }, total: 14, errors: 14, kinds: { probe: 14 }, kindErrors: { probe: 14 } },
      ] } })
    }
    if (url.pathname === '/api/model-settings') {
      // #960: synthetic default-model state. POST replaces the setting and adds an audit row, like the Worker.
      res.writeHead(authed ? 200 : 401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      if (!authed) return res.end(JSON.stringify({ error: '未登录' }))
      if (req.method === 'POST') {
        const next = JSON.parse(await readBody(req) || '{}')
        const at = new Date().toISOString()
        if (next.group) {
          const g = modelMock.groups.find(x => x.groupId === next.group)
          const alias = next.alias === 'default' ? null : next.alias
          modelMock.audit.unshift({ at, actor: 'password', before: { group: g.groupId, alias: g.alias }, after: { group: g.groupId, alias } })
          Object.assign(g, { alias, switchedAt: at })
        } else {
          modelMock.audit.unshift({ at, actor: 'password', before: modelMock.setting, after: { primary: next.primary, backup: next.backup ?? [] } })
          Object.assign(modelMock, { setting: { primary: next.primary, backup: next.backup ?? [] }, source: 'row', updatedAt: at, updatedBy: 'password' })
        }
      }
      return res.end(JSON.stringify(modelState()))
    }
    // #1208: the weekly picks. Only weeks an admin published are public (see weeklyDrafts / the admin handler below).
    if (url.pathname === '/api/public/weekly-picks') {
      const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(body)) }
      const weeks = weeklyDrafts.filter(w => w.state === 'published').map(weeklyPublicView)
      const week = url.searchParams.get('week')
      if (week === null) return send(200, { items: weeks.map(w => ({ week: w.week, weekEnd: w.weekEnd, title: w.title, intro: w.intro, count: w.items.length, path: `/weekly/${w.week}` })), total: weeks.length })
      const found = weeks.find(w => w.week === week)
      return found ? send(200, { items: [found] }) : send(404, { error: '内容暂不可用' })
    }
    if (url.pathname === '/api/admin/weekly-publish') {
      res.writeHead(authed ? 200 : 401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      if (!authed) return res.end(JSON.stringify({ error: '未登录' }))
      if (req.method === 'POST') {
        const b = JSON.parse(await readBody(req) || '{}')
        const row = weeklyDrafts.find(w => w.week === b.week)
        if (row) { row.state = b.action === 'publish' ? 'published' : 'withdrawn' }
        return res.end(JSON.stringify({ items: row ? [weeklyAdminRow(row, true)] : [] }))
      }
      const week = url.searchParams.get('week')
      if (week) { const row = weeklyDrafts.find(w => w.week === week); return res.end(JSON.stringify({ items: row ? [weeklyAdminRow(row, true)] : [] })) }
      return res.end(JSON.stringify({ items: weeklyDrafts.map(w => weeklyAdminRow(w, false)), total: weeklyDrafts.length }))
    }
    if (url.pathname === '/api/public/ideas') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      const items = ideaRows.filter(r => r.state === 'published').map(r => ({ id: r.id, text: r.text, nick: r.nick, date: r.submittedAt.slice(0, 10) }))
      return res.end(JSON.stringify({ items, total: items.length }))
    }
    if (url.pathname === '/api/admin/ideas') {
      res.writeHead(authed ? 200 : 401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      if (!authed) return res.end(JSON.stringify({ error: '未登录' }))
      if (req.method === 'POST') {
        const b = JSON.parse(await readBody(req) || '{}')
        if (b.action === 'create') ideaRows.unshift({ id: Math.max(...ideaRows.map(r => r.id)) + 1, text: String(b.text), nick: String(b.nick || '群友'), state: 'pending', submittedAt: new Date().toISOString() })
        const row = ideaRows.find(r => r.id === b.id)
        if (row) row.state = b.action === 'publish' ? 'published' : 'withdrawn'
        return res.end(JSON.stringify({ items: row ? [row] : ideaRows.slice(0, 1) }))
      }
      return res.end(JSON.stringify({ items: ideaRows, total: ideaRows.length }))
    }
    if (url.pathname === '/api/withdrawals') {
      const [status, payload] = withdrawals(req.method, req.method === 'POST' ? JSON.parse(await readBody(req) || '{}') : {})
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(payload))
    }
    if (url.pathname === '/api/mail/unsubscribe') {
      const ok = req.method === 'POST'
      if (ok) { const b = JSON.parse(await readBody(req) || '{}'); if (b.k in mailSwitches) mailSwitches[b.k] = false }
      res.writeHead(ok ? 200 : 405, { 'Content-Type': 'application/json; charset=utf-8' }); return res.end(JSON.stringify(ok ? { ok: true } : { error: 'method not allowed' }))
    }
    if (url.pathname === '/api/account/mcp-clients' || url.pathname.startsWith('/api/account/mcp-clients/')) {
      const head = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
      const id = url.pathname.slice('/api/account/mcp-clients/'.length)
      const [status, payload] = args.mcp === 'off' ? [404, { error: 'not found' }] : !viewer.signedIn ? [401, { error: '未登录' }]
        : url.pathname === '/api/account/mcp-clients' ? (req.method === 'GET' ? [200, { items: mcpClientsList }] : [405, { error: 'method not allowed' }])
        : req.method !== 'DELETE' ? [405, { error: 'method not allowed' }]
        : mcpClientsList.some(c => c.id === id) ? (mcpClientsList.splice(mcpClientsList.findIndex(c => c.id === id), 1), [200, { ok: true }]) : [404, { error: 'not found' }]
      res.writeHead(status, head); return res.end(JSON.stringify(payload))
    }
    if (url.pathname.startsWith('/api/workspace/')) {
      const [status, payload] = workspace(url.pathname, req.method, p, req.method === 'POST' ? JSON.parse(await readBody(req) || '{}') : {})
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(payload))
    }
    if (url.pathname === '/api/agent/threads' || url.pathname.startsWith('/api/agent/threads/')) {
      const [status, payload] = threadRoute(url.pathname, req.method, p)
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(payload))
    }
    if (url.pathname === '/api/agent/stop' && req.method === 'POST') { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end('{"ok":true,"stopped":false}') }
    if (url.pathname === '/api/agent/quota') { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(agentQuota())) }
    if (url.pathname === '/api/agent/feedback' && (req.method === 'GET' || req.method === 'POST')) {
      const [status, payload] = agentFeedback(req.method, url, req.method === 'POST' ? JSON.parse(await readBody(req) || '{}') : {})
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(payload))
    }
    if (url.pathname === '/api/agent/chat' && req.method === 'POST') return agentChat(req, res, JSON.parse(await readBody(req) || '{}'))
    if (url.pathname === '/api/agent/ag-ui' && req.method === 'POST') return agentAgui(req, res, JSON.parse(await readBody(req) || '{}'))
    if (url.pathname === '/api/agent/run' && req.method === 'POST') return agentRun(req, res, JSON.parse(await readBody(req) || '{}'))
    if (url.pathname === '/api/support/reports' && req.method === 'GET') {
      const send = (status, payload) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(payload)) }
      if (!authed || p.get('scope') !== 'admin') return send(401, { error: '未登录' })
      return send(200, { items: [
        { id: '11111111-1111-4111-8111-111111111111', createdAt: '2026-10-12T03:00:00.000Z', description: '合成反馈：页面打不开，刷新后还是空白。', userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', attachments: [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', contentType: 'image/png', size: 2048 }] },
        { id: '22222222-2222-4222-8222-222222222222', createdAt: '2026-10-11T08:30:00.000Z', description: '合成反馈：导出的 PDF 是空白。', userId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', attachments: [{ id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', contentType: 'application/pdf', size: 4096 }] },
        { id: '33333333-3333-4333-8333-333333333333', createdAt: '2026-10-10T01:00:00.000Z', description: '合成反馈：只有文字，没有附件。', userId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', attachments: [] },
      ] })
    }
    const supportFile = /^\/api\/support\/attachments\/([0-9a-f-]+)\/link$/.exec(url.pathname)
    if (supportFile && req.method === 'POST') {
      const send = (status, payload) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(payload)) }
      if (!authed) return send(401, { error: '未登录' })
      return send(200, { href: `/api/support/attachments/${supportFile[1]}?exp=1&sig=synthetic` })
    }
    if (url.pathname.startsWith('/api/auth/')) {
      const body = req.method === 'POST' ? JSON.parse(await readBody(req) || '{}') : {}
      const [status, payload, headers = {}] = auth(url.pathname.slice('/api/auth/'.length), req.method, body)
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }); return res.end(JSON.stringify(payload))
    }
    if (url.pathname === '/api/topics' || url.pathname === '/api/topics/items') {
      const send = (status, payload) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(payload)) }
      if (!authed) return send(401, { error: '未登录' })
      if (url.pathname === '/api/topics/items' && req.method === 'GET') return send(200, adminTopicItems(p))
      if (url.pathname === '/api/topics' && req.method === 'GET') return send(200, adminCatalog())
      if (url.pathname === '/api/topics' && req.method === 'POST') {
        const [status, payload] = adminTopicPost(JSON.parse(await readBody(req) || '{}'))
        return send(status, payload)
      }
      return send(400, { error: '话题参数不正确' })
    }
    const result = data(route, p, req.method)
    let [status, body] = Array.isArray(result) ? result : [200, result]
    // #741: speakers carry their level, as the origin attaches it before presenting.
    if (route === 'conversations' && Array.isArray(body?.items)) body = { ...body, items: body.items.map(conversationLevels) }
    if (route === 'messages' && Array.isArray(body?.items)) body = { ...body, items: body.items.map(withLevel) }
    if (route === 'logout' || route === 'login') res.setHeader('Set-Cookie', `qq_session=${route === 'login' ? 'synthetic' : ''}; Path=/; HttpOnly; SameSite=Strict${route === 'logout' ? '; Max-Age=0' : ''}`)
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(body))
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && dataset?.conversations) {
    const id = legacyQaId(url.pathname, url.search) ?? legacyQaPathId(url.pathname) ?? parseQaPermalink(url.pathname)?.code
    const conv = id ? dataset.conversations.find(c => c.question?.text && /^[a-f0-9]{24}$/.test(c.id) && (c.id === id || assignQaCode(c.id) === id)) : undefined
    let canonical
    try { canonical = conv ? qaCanonicalPath(assignQaCode(conv.id), conv.question.text) : undefined } catch { /* keep the shell */ }
    const target = qaRedirectTarget(url.pathname, url.search, canonical)
    if (target) { res.writeHead(301, { Location: target, 'Cache-Control': 'no-store' }); return res.end() }
  }
  // The canvas sandbox proxy, with the same headers the gateway sends.
  if (url.pathname === SANDBOX_FRAME_PATH) { res.writeHead(200, Object.fromEntries([['Content-Type', 'text/html; charset=utf-8'], ...SANDBOX_FRAME_HEADERS])); return res.end(SANDBOX_FRAME_HTML) }
  const file = path.join(dist, url.pathname)
  const target = file.startsWith(dist + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(dist, 'index.html')
  const type = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html; charset=utf-8', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' }[path.extname(target)] ?? 'application/octet-stream'
  if (SWITCH && url.pathname === '/__mock/switch.js') { res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' }); return res.end(switchScript()) }
  if (path.extname(target) === '.html' && (SWITCH || /^(1|true)$/i.test(process.env.UMAMI_DEBUG ?? ''))) {
    let html = fs.readFileSync(target, 'utf8')
    if (/^(1|true)$/i.test(process.env.UMAMI_DEBUG ?? '')) html = html.replace('</head>', '<meta name="qqbot-umami-debug" content="1"></head>')
    if (SWITCH) html = html.replace('</body>', '<script src="/__mock/switch.js" defer></script></body>')
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    return res.end(html)
  }
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); fs.createReadStream(target).pipe(res)
}).listen(port, '127.0.0.1', () => console.log(`mock dashboard http://127.0.0.1:${port} serving ${dist}`))
