// Website usage events (#430, 问夹夹 #454). Page views and referrers stay on umami's defaults; these
// are the extra events. The collector is our own server. An empty configuration reports nothing and
// does not throw. UMAMI_DEBUG prints the event name and fields, and does not call umami. Event names
// stay as they are once they have been sent in production.
import { isAdminPath } from '../adminPath.ts'
import { isAdminFlag, whenUsageAdminReady } from './is-admin.ts'
import { sameOriginPath } from './links.ts'
import { libraryFilters, parseRoute } from './route.ts'
import { parseReportPath } from '../../../gateway/lib/report-permalink.js'
import { catalogTopic } from './topic-analytics.ts'
import { ENTRY_TYPE_LABEL, ENTRY_TYPE_ORDER } from '../site-presets.ts'

export { isAdminFlag }

export const TEXT_LIMIT = 500
export const CONTENT_TYPES = ['条目', '问答', '周报', '面经', '精华'] as const
export const VIEWER_TIERS = ['访客', '邮箱用户', '群友'] as const
export type ContentType = (typeof CONTENT_TYPES)[number]
export type ViewerTier = (typeof VIEWER_TIERS)[number]
export type AccountTier = 'email' | 'member'
export type AnalyticsData = Record<string, string | number | boolean>
export type AnalyticsEvent = { name: string; data: AnalyticsData }
export type QuestionPhase = 'submit' | 'done' | 'stopped' | 'failed' | 'refused'
type QuestionOutcome = Exclude<QuestionPhase, 'submit'>

const CONTENT = '内容详情页打开'
const ANSWER = '问夹夹回答成功'
const SEARCH = '站内搜索'
const ASK = '提问'
const REGISTER = '注册'
const BIND = 'QQ绑定'
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** Models that may be named on 问夹夹回答成功. Any other value is left off; the event still fires. */
export const ANSWER_PROVIDERS = ['deepseek-official'] as const
export type AnswerProvider = (typeof ANSWER_PROVIDERS)[number]
export const isAnswerProvider = (value: unknown): value is AnswerProvider =>
  value === 'deepseek-official'

export function clip(text: string): string {
  const chars = [...text]
  return chars.length <= TEXT_LIMIT ? text : chars.slice(0, TEXT_LIMIT).join('')
}

/** Shown in place of an email address or a QQ-number-like run in 提问 and 站内搜索 `q` (#793). */
export const REDACTED = '[已隐藏]'
const EMAIL = /[A-Za-z0-9._%+-]+[@＠][A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*/g
const LONG_DIGITS = /[0-9０-９]{5,}/g

/** The same two things topic labels drop (an address, five digits in a row), but the rest of the question is kept. */
export function redactQuery(text: string): string {
  return text.replace(EMAIL, REDACTED).replace(LONG_DIGITS, REDACTED)
}

const isContent = (type: string | null | undefined): type is ContentType =>
  !!type && (CONTENT_TYPES as readonly string[]).includes(type)
const isTier = (tier: string): tier is ViewerTier => (VIEWER_TIERS as readonly string[]).includes(tier)

export function viewerTier(signedIn: boolean, tier: AccountTier | undefined): ViewerTier {
  if (!signedIn) return '访客'
  return tier === 'member' ? '群友' : '邮箱用户'
}

export type ContentDetail = { title?: string | null; category?: string | null; topic?: string | null }

/** A loaded detail page. Lists, missing items and daily reports are not one of these types.
 * `topic` is kept only when it is a top-level slug on the public topic list (#534). */
export function contentOpen(type: ContentType | null | undefined, id: string | null | undefined, detail?: ContentDetail | null, isAdmin?: unknown): AnalyticsEvent | null {
  const key = id?.trim()
  if (!isContent(type) || !key) return null
  const data: AnalyticsData = { type, id: key, is_admin: isAdminFlag(isAdmin) }
  const title = detail?.title?.trim()
  const category = detail?.category?.trim()
  const topic = catalogTopic(detail?.topic)
  if (title) data.title = clip(title)
  if (category) data.category = clip(category)
  if (topic) data.topic = topic
  return { name: CONTENT, data }
}

export const weeklyReportOpen = (kind: string | undefined, id: string | undefined, detail?: ContentDetail | null, isAdmin?: unknown) =>
  contentOpen(kind === 'weekly' ? '周报' : null, id, detail, isAdmin)
export const qaOpen = (kind: string | undefined, id: string | undefined, detail?: ContentDetail | null, isAdmin?: unknown) =>
  contentOpen(kind === 'qa' ? '问答' : null, id, detail, isAdmin)

/** /search totals (#567). A `null` count is a type that failed or timed out and is left
 * out of the sum. The event still fires when at least one type returned. If every type
 * failed, there is nothing to sum, so the event is not sent. An omitted count is still loading. */
export type SearchCounts = { entries: number | null; interviews: number | null; qa: number | null; knowledge: number | null }
export type SearchResultCounts = SearchCounts | { results: number }
const finiteCount = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0

function resultTotal(counts: SearchResultCounts): number | null {
  if ('results' in counts) return finiteCount(counts.results) ? counts.results : null
  const parts = [counts.entries, counts.interviews, counts.qa, counts.knowledge]
  if (parts.some(n => n === undefined)) return null
  if (!parts.some(finiteCount)) return null
  let sum = 0
  for (const n of parts) if (finiteCount(n)) sum += n
  return sum
}

/** One settled site search, including a search that found nothing. Unknown counts wait.
 * An empty query is not a search (#495): clearing the box must not be counted as 没搜到. */
export function searchEvent(q: string, counts: SearchResultCounts | null, isAdmin?: unknown): AnalyticsEvent | null {
  const query = q.trim()
  if (!query || !counts) return null
  const results = resultTotal(counts)
  if (results === null) return null
  return { name: SEARCH, data: { q: clip(redactQuery(query)), results, empty: results === 0, is_admin: isAdminFlag(isAdmin) } }
}

/** Remember the query only after it is actually reported, so a later page of the same search is not a second search. */
export function takeSearch(previousQuery: string, q: string, counts: SearchCounts | null): { query: string; event: AnalyticsEvent | null } {
  const event = searchEvent(q, counts)
  if (!event || previousQuery === event.data.q) return { query: previousQuery, event: null }
  return { query: String(event.data.q), event }
}

const whole = (n: number | undefined) => Number.isFinite(n) && (n as number) >= 0 ? Math.round(n as number) : 0
const textId = (value: string | null | undefined) => (value ?? '').trim()

/** The same answer on 提问, 问夹夹回答成功 and 回答反馈.
 * `turnId` is the saved turn when the server has one; otherwise the message id from this screen.
 * A visitor has no thread, so `thread_id` is empty. */
export function answerIdentity(input: { threadId?: string | null; messageId?: string | null; turnId?: string | null } = {}): { thread_id: string; message_id: string } {
  return { thread_id: textId(input.threadId), message_id: textId(input.turnId || input.messageId) }
}

/** Why a turn was refused. Only these four are recorded; other refusals stay a plain failure (#1632). */
export const ASK_REFUSALS = ['quota', 'busy', 'rate_limited', 'login'] as const
export type AskRefusal = typeof ASK_REFUSALS[number]
export function askRefusal(kind: unknown): AskRefusal | undefined {
  return typeof kind === 'string' && (ASK_REFUSALS as readonly string[]).includes(kind) ? kind as AskRefusal : undefined
}
/** `fromSearch` (#731): the question was asked from the /search results with `contextCount` of them attached. */
export type AskExtra = { retrieved?: number; isAdmin?: boolean; threadId?: string | null; messageId?: string | null; turnId?: string | null; fromSearch?: boolean; contextCount?: number; httpStatus?: number; refusal?: AskRefusal }
const searchFields = (extra: AskExtra): AnalyticsData => extra.fromSearch ? { from: '搜索', context_count: whole(extra.contextCount) } : {}
export type AnswerExtra = AskExtra & { firstTokenMs?: number; totalMs?: number; sourceCount?: number }

export function askEvent(tier: string, q: string, extra: AskExtra = {}): AnalyticsEvent | null {
  const text = q.trim()
  if (!isTier(tier) || !text) return null
  return { name: ASK, data: { tier, q: clip(redactQuery(text)), retrieved: whole(extra.retrieved), ...answerIdentity(extra), is_admin: isAdminFlag(extra.isAdmin), ...(extra.httpStatus === 429 ? { http_status: 429 } : {}), ...(askRefusal(extra.refusal) ? { refusal: extra.refusal } : {}), ...searchFields(extra) } }
}

/** Only a finished generation of a real question. Sending, stopping, failing or a refusal are not this event.
 * `provider` is added only for the two web models. A missing or other value still reports the event. */
export function answerEvent(status: string, tier: string, q: string, extra: AnswerExtra = {}, provider?: unknown): AnalyticsEvent | null {
  if (status !== 'done' || !isTier(tier) || !q.trim()) return null
  return { name: ANSWER, data: { tier, first_token_ms: whole(extra.firstTokenMs), total_ms: whole(extra.totalMs), source_count: whole(extra.sourceCount), ...answerIdentity(extra), is_admin: isAdminFlag(extra.isAdmin), ...(isAnswerProvider(provider) ? { provider } : {}), ...searchFields(extra) } }
}

export function eventsForQuestion(phase: QuestionPhase, tier: string, q: string, extra: AskExtra & AnswerExtra = {}, provider?: unknown): AnalyticsEvent[] {
  const event = phase === 'submit' ? askEvent(tier, q, extra) : answerEvent(phase, tier, q, extra, provider)
  return event ? [event] : []
}

/** 提问 fires when the turn settles, because only then is `retrieved` known, and still before
 * 问夹夹回答成功. The returned promise is the chat result, so the caller can keep using it. */
export async function runQuestionTracking<T extends { status: QuestionOutcome; text?: string; retrieved?: number; firstTokenMs?: number; totalMs?: number; threadId?: string; turnId?: string; provider?: unknown; httpStatus?: number; notice?: { kind?: string } }>(
  outcome: Promise<T>,
  tier: string,
  q: string,
  emit: (event: AnalyticsEvent) => void,
  options: { isAdmin?: boolean | (() => boolean); origin?: string; threadId?: string | null; messageId?: string | null; fromSearch?: boolean; contextCount?: number } = {},
): Promise<T> {
  const result = await outcome
  // A fast answer can settle before `/api/auth/me`. Wait, then read the same boolean 入口 uses.
  await whenUsageAdminReady()
  const isAdmin = typeof options.isAdmin === 'function' ? options.isAdmin() : options.isAdmin
  const sources = result.status === 'done' && result.text && options.origin ? citedSources(result.text, options.origin) : []
  const refusal = result.status === 'refused' ? askRefusal(result.notice?.kind) : undefined
  const extra = {
    retrieved: result.retrieved, firstTokenMs: result.firstTokenMs, totalMs: result.totalMs, sourceCount: sources.length,
    isAdmin, threadId: result.threadId || options.threadId, messageId: options.messageId, turnId: result.turnId,
    fromSearch: options.fromSearch, contextCount: options.contextCount,
    ...(result.httpStatus === 429 ? { httpStatus: 429 as const } : {}),
    ...(refusal ? { refusal } : {}),
  }
  for (const event of eventsForQuestion('submit', tier, q, extra)) emit(event)
  for (const event of eventsForQuestion(result.status, tier, q, extra, result.provider)) emit(event)
  if (result.status === 'done') for (const source of sources) {
    const event = citedSourceEvent(source, isAdmin)
    if (event) emit(event)
  }
  return result
}

export const SOURCE_TYPES = ['条目', '问答', '专题', '面经', '周报'] as const
export type SourceType = (typeof SOURCE_TYPES)[number]
export const AGENT_ENTRIES = ['右下角', '顶栏', '侧栏', '页面', '工作台', '接着问', '新对话', '推荐问题', '示例', '对话列表', '收件箱', '搜索', '首页', '快捷启动', '带这篇问'] as const
const isSourceType = (type: string): type is SourceType => (SOURCE_TYPES as readonly string[]).includes(type)
const SOURCE_ID = /^[\w-]{1,64}$/
const PAGE_SOURCE: Partial<Record<string, SourceType>> = { entry: '条目', qa: '问答', interviews: '面经', reports: '周报' }

export type CitedSource = { id: string; type: SourceType; title: string; category: string }

/** The event value of an entry type. It stays as it was
 * first sent: `discussion` reads 观点对比 since #905 but still reports 群友讨论. Unknown types are「条目」. */
const EVENT_TYPE_LABEL: Record<string, string> = { ...ENTRY_TYPE_LABEL, discussion: '群友讨论' }
export const eventTypeLabel = (type: string) => (ENTRY_TYPE_ORDER as readonly string[]).includes(type) ? EVENT_TYPE_LABEL[type] : '条目'

/** Entry type in the link, otherwise the source type. An entry without a type stays「条目」. */
export function sourceCategory(type: SourceType, search: string): string {
  if (type !== '条目') return type
  return eventTypeLabel(new URLSearchParams(search).get('type') ?? '')
}

/** A link 夹夹 cited: an entry, Q&A, topic, interview or weekly report on this site. */
export function citedSource(href: string, origin: string): Omit<CitedSource, 'title'> | null {
  const path = sameOriginPath(href, origin)
  if (!path) return null
  let url: URL
  try { url = new URL(path, origin) } catch { return null }
  const legacyQa = /^\/qa\/([a-f0-9]{24})(?:$|-)/i.exec(url.pathname)
  if (legacyQa) return { id: legacyQa[1].toLowerCase(), type: '问答', category: '问答' }
  const route = parseRoute(url.pathname, url.search)
  const typed = PAGE_SOURCE[route.page]
  const id = route.id.trim()
  if (route.page === 'topics' && SOURCE_ID.test(id)) return { id, type: '专题', category: '专题' }
  if (typed && SOURCE_ID.test(id)) return { id, type: typed, category: sourceCategory(typed, url.search) }
  const topic = libraryFilters(url.pathname, url.search).topic
  return topic ? { id: topic, type: '专题', category: '专题' } : null
}

const LINK = /\[((?:\\.|[^\]])*)\]\(([^)\s]+)\)|(https?:\/\/[^\s)<]+)/g
/** Each distinct source cited in an answer, in the order it appears. The label is the title. */
export function citedSources(text: string, origin: string): CitedSource[] {
  const out: CitedSource[] = []
  const seen = new Set<string>()
  for (const match of text.matchAll(LINK)) {
    const source = citedSource(match[2] ?? match[3] ?? '', origin)
    if (!source) continue
    const key = `${source.type}:${source.id}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ ...source, title: clip((match[1] ?? '').replace(/\\([\[\]])/g, '$1').trim()) })
  }
  return out
}

const sourceEvent = (name: string, source: { id: string; type: string; title?: string; category?: string }, isAdmin?: boolean): AnalyticsEvent | null => {
  const id = source.id.trim()
  if (!SOURCE_ID.test(id) || !isSourceType(source.type)) return null
  return { name, data: { id, type: source.type, title: clip((source.title ?? '').trim()), category: (source.category ?? '').trim() || sourceCategory(source.type, ''), is_admin: isAdminFlag(isAdmin) } }
}
/** One cited source when an answer finishes. */
export const citedSourceEvent = (source: { id: string; type: string; title?: string; category?: string }, isAdmin?: boolean) => sourceEvent('引用来源', source, isAdmin)
/** The reader opened that source from the answer. */
export const sourceClickEvent = (source: { id: string; type: string; title?: string; category?: string }, isAdmin?: boolean) => sourceEvent('来源链接点击', source, isAdmin)

export const FEEDBACK_REASONS = ['不准确', '没回答问题', '太慢', '其他'] as const
export type FeedbackReason = (typeof FEEDBACK_REASONS)[number]

/** A like, or a dislike once a reason is chosen. Reported only; nothing is stored.
 * `thread_id` and `message_id` are the same pair as on 提问 and 问夹夹回答成功. */
export function feedbackEvent(vote: string, extra: { isAdmin?: boolean; threadId?: string | null; messageId?: string | null; turnId?: string | null; reason?: string } = {}): AnalyticsEvent | null {
  if (vote !== '赞' && vote !== '踩') return null
  const who = answerIdentity(extra)
  if (!who.message_id) return null
  if (vote === '踩' && !(FEEDBACK_REASONS as readonly string[]).includes(extra.reason ?? '')) return null
  return { name: '回答反馈', data: { vote, ...who, ...(vote === '踩' ? { reason: extra.reason! } : {}), is_admin: isAdminFlag(extra.isAdmin) } }
}

/** feedback_impression (#1464): the 有用/没用 buttons scrolled into view. The denominator of the click rate, so one
 * answer counts once per page load however often it scrolls in and out. `surface` splits 问夹夹 answers (`agent`,
 * same thread_id/message_id pair as 回答反馈) from the public answer page 「解决你的问题了吗」 (`answer_page`,
 * same type/id as content_feedback). */
export type ImpressionTarget =
  | { surface: 'agent'; threadId?: string | null; messageId?: string | null; turnId?: string | null }
  | { surface: 'answer_page'; type: unknown; id: unknown }
const shownImpressions = new Set<string>()
export function feedbackImpressionEvent(target: ImpressionTarget, isAdmin?: unknown): AnalyticsEvent | null {
  if (target.surface === 'agent') {
    const who = answerIdentity(target)
    if (!who.message_id) return null
    return { name: 'feedback_impression', data: { surface: 'agent', ...who, is_admin: isAdminFlag(isAdmin) } }
  }
  const key = typeof target.id === 'string' ? target.id.trim() : ''
  if (!(CONTENT_FEEDBACK_TYPES as readonly unknown[]).includes(target.type) || !key || key.length > TEXT_LIMIT) return null
  return { name: 'feedback_impression', data: { surface: 'answer_page', type: target.type as ContentFeedbackType, id: key, is_admin: isAdminFlag(isAdmin) } }
}
/** The event for the first time this answer's buttons are seen in this page load; later calls return null. */
export function takeFeedbackImpression(target: ImpressionTarget, isAdmin?: unknown, seen: Set<string> = shownImpressions): AnalyticsEvent | null {
  const event = feedbackImpressionEvent(target, isAdmin)
  if (!event) return null
  const key = `${event.data.surface}:${event.data.message_id ?? `${event.data.type}:${event.data.id}`}`
  if (seen.has(key)) return null
  seen.add(key)
  return event
}

export type AnswerFeedbackSelection = { vote: '赞' | '踩' | null; reason: FeedbackReason | null }
export type AnswerFeedbackReport = { vote: '赞' } | { vote: '踩'; reason: FeedbackReason }

/** Next like/dislike selection (#543). A second click on the current vote clears it.
 * Like and dislike are exclusive. `event` is set only when that selection changes to a
 * like, or to a dislike that has a reason. Clearing reports nothing. */
export function applyAnswerFeedback(current: AnswerFeedbackSelection, action: '赞' | '踩' | FeedbackReason): { selection: AnswerFeedbackSelection; event: AnswerFeedbackReport | null } {
  if (action === '赞') {
    if (current.vote === '赞') return { selection: { vote: null, reason: null }, event: null }
    return { selection: { vote: '赞', reason: null }, event: { vote: '赞' } }
  }
  if (action === '踩') {
    if (current.vote === '踩') return { selection: { vote: null, reason: null }, event: null }
    return { selection: { vote: '踩', reason: null }, event: null }
  }
  if (current.vote === '踩' && current.reason === action) return { selection: { vote: '踩', reason: null }, event: null }
  return { selection: { vote: '踩', reason: action }, event: { vote: '踩', reason: action } }
}

/** A click on one way into 问夹夹. `kind` is only recorded for the chips on a page. */
export function agentEntryEvent(entry: string, isAdmin?: boolean, kind?: string): AnalyticsEvent | null {
  if (!(AGENT_ENTRIES as readonly string[]).includes(entry)) return null
  const pageKind = entry === '页面' && kind && isSourceType(kind) ? kind : undefined
  return { name: '问夹夹入口', data: { entry, ...(pageKind ? { kind: pageKind } : {}), is_admin: isAdminFlag(isAdmin) } }
}

/** Same account asked the same question again within a minute (#1709). Count only: the question is not a field. */
export function repeatAskEvent(isAdmin?: boolean): AnalyticsEvent {
  return { name: 'web_agent_repeat', data: { is_admin: isAdminFlag(isAdmin) } }
}

/** 复制 / 导出 the whole conversation (#1462). Counts only; nothing of the text is sent. `rounds` is how many rounds the reader's conversation has. */
export const EXPORT_ACTIONS = ['复制', '下载', '分享'] as const
export const EXPORT_SCOPE_LABELS = ['全部轮次', '最后几轮', '只要回答'] as const
export function exportEvent(action: string, scope: string, rounds: number, isAdmin?: boolean): AnalyticsEvent | null {
  if (!(EXPORT_ACTIONS as readonly string[]).includes(action) || !(EXPORT_SCOPE_LABELS as readonly string[]).includes(scope)) return null
  return { name: '问夹夹导出', data: { action, scope, rounds: Number.isFinite(rounds) ? Math.max(0, Math.floor(rounds)) : 0, is_admin: isAdminFlag(isAdmin) } }
}

/** Fixed checklist (#477). The numbers stay put once they have been sent; a new step is appended.
 * This file does not render the checklist. */
export const ONBOARDING_STEPS = [
  { step: 1, step_name: 'welcome' },
  { step: 2, step_name: 'first_question' },
  { step: 3, step_name: 'bind_qq' },
] as const
export type OnboardingStepName = (typeof ONBOARDING_STEPS)[number]['step_name']
export const ONBOARDING_ACTIONS = ['view', 'complete', 'skip'] as const
export type OnboardingAction = (typeof ONBOARDING_ACTIONS)[number]
const ONBOARDING_STEP = new Map<string, number>(ONBOARDING_STEPS.map(item => [item.step_name, item.step]))

/** `code` is the six-digit form. `link` is the button on a magic-link login. */
export const LOGIN_METHODS = ['code', 'link'] as const
export type LoginMethod = (typeof LOGIN_METHODS)[number]
/** The only `login_fail` reasons (#477). Anything else, including an error string, is dropped. */
export const LOGIN_FAIL_REASONS = ['code_wrong', 'code_expired', 'send_failed'] as const
export type LoginFailReason = (typeof LOGIN_FAIL_REASONS)[number]

/** One checklist step. `step` comes from the fixed list, so a caller cannot renumber it. */
export function onboardingStepEvent(stepName: unknown, action: unknown, isAdmin?: unknown): AnalyticsEvent | null {
  if (typeof stepName !== 'string' || typeof action !== 'string') return null
  const step = ONBOARDING_STEP.get(stepName)
  if (step === undefined || !(ONBOARDING_ACTIONS as readonly string[]).includes(action)) return null
  return { name: 'onboarding_step', data: { step, step_name: stepName, action, is_admin: isAdminFlag(isAdmin) } }
}

/** The checklist finished. Fired once by that screen; this only builds the event. */
export function onboardingDoneEvent(isAdmin?: unknown): AnalyticsEvent {
  return { name: 'onboarding_done', data: { is_admin: isAdminFlag(isAdmin) } }
}

/** A completed code or link login. `is_new_user` is the account's `created` flag. */
export function loginSuccessEvent(method: unknown, isNewUser: unknown, isAdmin?: unknown): AnalyticsEvent | null {
  if ((method !== 'code' && method !== 'link') || typeof isNewUser !== 'boolean') return null
  return { name: 'login_success', data: { method, is_new_user: isNewUser, is_admin: isAdminFlag(isAdmin) } }
}

/** Where a 「去登录」 click can come from (#477). New placements are appended; a free-form
 * string is dropped so a path or address never becomes a field. */
export const LOGIN_CTA_SOURCES = ['home_guide', 'header', 'quota_exhausted', 'answer_followup'] as const
export type LoginCtaSource = (typeof LOGIN_CTA_SOURCES)[number]

/** A 「去登录」 click (#475, #522). `followLoginCta` reports this before navigating.
 * `source` is `home_guide` (the guest homepage banner, not sent since PR #1472 removed it; kept so older rows still read), `header` (top bar and the side-layout login), `quota_exhausted` (questions used up)
 * or `answer_followup` (the visitor's 「想接着追问？登录」 under a finished /search answer).
 * Anything else is dropped, so a path, email or QQ number never becomes a field. */
export function loginCtaClickEvent(source: unknown, isAdmin?: unknown): AnalyticsEvent | null {
  if (typeof source !== 'string' || !(LOGIN_CTA_SOURCES as readonly string[]).includes(source)) return null
  return { name: 'login_cta_click', data: { source, is_admin: isAdminFlag(isAdmin) } }
}

/** Results a support report may report (#537). A free-form string is dropped. */
export const SUPPORT_RESULTS = ['submitted', 'unsupported', 'too_large', 'unavailable'] as const
export type SupportResult = (typeof SUPPORT_RESULTS)[number]
/** Only on a successful submit. Anything else, including a file name, is dropped. */
export const SUPPORT_ATTACHMENTS = ['none', 'image', 'pdf'] as const
export type SupportAttachment = (typeof SUPPORT_ATTACHMENTS)[number]

/** A reader-submitted support report. Fields are only `result`, `is_admin`, and `attachment` when it was sent.
 * There is no parameter for a description, file name, object key, email, QQ number or account id. */
export function supportReportEvent(result: unknown, attachment: unknown, isAdmin?: unknown): AnalyticsEvent | null {
  if (typeof result !== 'string' || !(SUPPORT_RESULTS as readonly string[]).includes(result)) return null
  const data: AnalyticsData = { result, is_admin: isAdminFlag(isAdmin) }
  if (result === 'submitted') {
    if (typeof attachment !== 'string' || !(SUPPORT_ATTACHMENTS as readonly string[]).includes(attachment)) return null
    data.attachment = attachment
  }
  return { name: 'support_report', data }
}

/** Destinations `nav_click` may name (#494). A different label is dropped, not rewritten. */
export const NAV_CLICK_ITEMS = ['问答', '精华', '关于', '面经', '周报', '话题', '答案', '原始讨论', '更新', '社区讨论', '工作台', '知识库', '接入 MCP'] as const
export type NavClickItem = (typeof NAV_CLICK_ITEMS)[number]
/** `drawer` is the phone menu. `sidebar` is the desktop top bar and the desktop sidebar. */
export const NAV_CLICK_SURFACES = ['drawer', 'sidebar'] as const
export type NavClickSurface = (typeof NAV_CLICK_SURFACES)[number]

/** A click on one of those destinations. Opening or closing the drawer, and opening 「更多」,
 * are not this event: callers use it only from the destination link. No account, email or QQ number. */
export function navClickEvent(item: unknown, surface: unknown, isAdmin?: unknown): AnalyticsEvent | null {
  if (typeof item !== 'string' || !(NAV_CLICK_ITEMS as readonly string[]).includes(item)) return null
  if (surface !== 'drawer' && surface !== 'sidebar') return null
  return { name: 'nav_click', data: { item, surface, is_admin: isAdminFlag(isAdmin) } }
}

/** A code-form failure. `method` is `code`; a link failure has no agreed reason and is not this event.
 * `reason` must be one of LOGIN_FAIL_REASONS. The visible error text is never copied in. */
export function loginFailEvent(method: unknown, reason: unknown, isAdmin?: unknown): AnalyticsEvent | null {
  if (method !== 'code' || typeof reason !== 'string' || !(LOGIN_FAIL_REASONS as readonly string[]).includes(reason)) return null
  return { name: 'login_fail', data: { method: 'code', reason, is_admin: isAdminFlag(isAdmin) } }
}

/** First successful login creates the account. A later login is not registration. */
export function registerEvent(created: unknown, isAdmin?: unknown): AnalyticsEvent | null {
  return created === true ? { name: REGISTER, data: { is_admin: isAdminFlag(isAdmin) } } : null
}

/** The moment a code becomes a binding. Opening the page already bound, or issuing a code, is not. */
export function bindEvent(before: boolean | null, after: boolean, isAdmin?: unknown): AnalyticsEvent | null {
  return before === false && after === true ? { name: BIND, data: { is_admin: isAdminFlag(isAdmin) } } : null
}

/** Must match `UMAMI_BEFORE_SEND` in gateway/lib/umami.js. The tracker looks this name up on `window` at send time. */
export const UMAMI_BEFORE_SEND = 'qqbotBeforeUmamiSend'

/** Page URL for umami: path only. Query and hash are dropped here, and only here, before send (#542).
 * Dwell and scroll still tell pages apart by the full address; do not strip those keys.
 * A path or an absolute URL both work; the referrer
 * is sometimes only a path. Unchanged when there is no query and no hash. */
export function analyticsReportUrl(raw: string): string {
  if (!raw) return raw
  const hashAt = raw.indexOf('#')
  const beforeHash = hashAt === -1 ? raw : raw.slice(0, hashAt)
  const queryAt = beforeHash.indexOf('?')
  return queryAt === -1 ? beforeHash : beforeHash.slice(0, queryAt)
}

/** Campaign parameters a pageview keeps (#792), in this order. AI search often links with
 * `utm_source=chatgpt.com` and no referrer; without it those visits read as direct. */
export const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign'] as const
const UTM_VALUE = /^[A-Za-z0-9._-]{1,64}$/

/** The pageview URL: the path plus only the valid utm parameters, in UTM_KEYS order. Every other
 * parameter (token, q, id…) and the hash still go. A value outside `[A-Za-z0-9._-]` or longer
 * than 64 drops that parameter. A repeated key keeps its first valid value. */
export function pageviewReportUrl(raw: string): string {
  const path = analyticsReportUrl(raw)
  if (!raw) return raw
  const hashAt = raw.indexOf('#')
  const beforeHash = hashAt === -1 ? raw : raw.slice(0, hashAt)
  const queryAt = beforeHash.indexOf('?')
  if (queryAt === -1) return path
  const kept = new Map<string, string>()
  for (const pair of beforeHash.slice(queryAt + 1).split('&')) {
    const eq = pair.indexOf('=')
    if (eq === -1) continue
    const key = pair.slice(0, eq)
    if (!(UTM_KEYS as readonly string[]).includes(key) || kept.has(key)) continue
    let value: string
    try { value = decodeURIComponent(pair.slice(eq + 1)) } catch { continue }
    if (UTM_VALUE.test(value)) kept.set(key, value)
  }
  const query = UTM_KEYS.filter(key => kept.has(key)).map(key => `${key}=${kept.get(key)}`).join('&')
  return query ? `${path}?${query}` : path
}

export type UmamiSendPayload = { url?: unknown; referrer?: unknown; data?: unknown; [key: string]: unknown }

/** umami calls this before every pageview and event (`data-before-send`). Returning the payload
 * still sends it; returning `false` cancels the send (#793: nothing from the admin pages).
 * Only `url`, `referrer` and `data.path` change. 提问 and 站内搜索 `q` are redacted when the event is built.
 * A pageview is the payload without `name` (custom events carry one); only its `url` keeps utm (#792).
 * The referrer and every event still lose the whole query. */
export function umamiBeforeSend<T>(type: string, payload: T): T | false {
  void type
  if (!payload || typeof payload !== 'object') return payload
  const source = payload as T & UmamiSendPayload
  if (typeof source.url === 'string' && isAdminPath(source.url)) return false
  const next: UmamiSendPayload = { ...source }
  if (typeof next.url === 'string') next.url = source.name === undefined ? pageviewReportUrl(next.url) : analyticsReportUrl(next.url)
  if (typeof next.referrer === 'string') next.referrer = analyticsReportUrl(next.referrer)
  if (source.data && typeof source.data === 'object' && !Array.isArray(source.data)) {
    const data = { ...(source.data as Record<string, unknown>) }
    if (typeof data.path === 'string') data.path = analyticsReportUrl(data.path)
    next.data = data
  }
  return next as T
}

export function installUmamiBeforeSend(target: Record<string, unknown> = globalThis as Record<string, unknown>) {
  target[UMAMI_BEFORE_SEND] = umamiBeforeSend
}

export type UmamiClient = {
  track: (name: string, data?: AnalyticsData) => void
  identify?: (id: string) => void
}
export type AnalyticsLog = (name: string, data: AnalyticsData) => void

export function createReporter(options: { debug: boolean; umami: UmamiClient | null; log?: AnalyticsLog }) {
  return {
    event(event: AnalyticsEvent | null) {
      if (!event) return
      if (options.debug) { options.log?.(event.name, event.data); return }
      options.umami?.track(event.name, event.data)
    },
    identify(id: string | undefined) {
      if (!id || !ACCOUNT_ID.test(id)) return
      if (options.debug) { options.log?.('identify', { id }); return }
      options.umami?.identify?.(id)
    },
  }
}

type DebugDoc = { querySelector(selector: string): { getAttribute(name: string): string | null } | null }
export function debugFrom(doc: DebugDoc | null | undefined): boolean {
  return doc?.querySelector('meta[name="qqbot-umami-debug"]')?.getAttribute('content') === '1'
}

function browserReporter() {
  const debug = typeof document !== 'undefined' && debugFrom(document)
  const umami = (globalThis as typeof globalThis & { umami?: UmamiClient }).umami ?? null
  return createReporter({ debug, umami, log: (name, data) => console.info('[umami]', name, data) })
}

export function report(event: AnalyticsEvent | null) {
  browserReporter().event(event)
}
export function reportIdentify(id: string | undefined) {
  browserReporter().identify(id)
}

// Page and content events (#446, #454). Names stay fixed once they are in production.
// Appended so the 问夹夹 events can land in the same file without overlapping this block.

const DWELL = '页面停留'
const SCROLL = '滚动深度'
const SCROLL_DEPTHS = [25, 50, 75, 100] as const

export type ScrollBox = { scrollTop: number; scrollHeight: number; clientHeight: number }

/** The furthest scroll position. A box that cannot scroll is ignored while another can;
 * if nothing can scroll, the whole page is already in view. */
export function pageScrollRatio(boxes: ScrollBox[]): number {
  const usable = boxes.filter(box => Number.isFinite(box.scrollTop) && Number.isFinite(box.scrollHeight) && Number.isFinite(box.clientHeight))
  const scrollable = usable.filter(box => box.scrollHeight - box.clientHeight > 1)
  const list = scrollable.length ? scrollable : usable
  if (!list.length) return 0
  return Math.max(...list.map(box => {
    const max = box.scrollHeight - box.clientHeight
    if (max <= 1) return 1
    return Math.min(1, Math.max(0, box.scrollTop / max))
  }))
}

export type PageContent = { type: ContentType; id: string; title?: string | null; category?: string | null }

/** A URL that is one entry, Q&A, interview or report. Lists and the 精华 drawer are not. */
export function isContentDetailPath(path: string): boolean {
  let url: URL
  try { url = new URL(path, 'https://site.example') } catch { return false }
  if (/^\/qa\/[a-f0-9]{8,24}(?:$|-)/i.test(url.pathname)) return true
  if (/^\/k\/[A-Za-z0-9-]{1,64}$/.test(url.pathname)) return true
  if (parseReportPath(url.pathname)) return true
  const id = url.searchParams.get('id')?.trim()
  if (!id) return false
  if (url.pathname === '/entries' || url.pathname === '/discussions' || url.pathname === '/interviews' || url.pathname === '/reports') return true
  const view = url.searchParams.get('view')
  return (url.pathname === '/' || url.pathname === '/index.html') && (view === 'qa' || view === 'reports')
}

function contentData(content: PageContent | null | undefined): AnalyticsData {
  if (!content?.id.trim()) return {}
  const title = content.title?.trim()
  const category = content.category?.trim()
  return { type: content.type, id: content.id.trim(), ...(title ? { title: clip(title) } : {}), ...(category ? { category: clip(category) } : {}) }
}

type NotedContent = { path: string; content: PageContent | null }
let notedContent: NotedContent | null = null
const contentWatchers = new Set<() => AnalyticsEvent[]>()

export function resetPageContent() {
  notedContent = null
  contentWatchers.clear()
}

/** The loaded detail for this path. `null` means it settled and is not one of the four types
 * (a daily report, or the item is missing). Scroll depth waits until this is called. */
export function notePageContent(path: string, content: PageContent | null): AnalyticsEvent[] {
  const key = path.trim()
  if (!key) return []
  notedContent = { path: key, content }
  return [...contentWatchers].flatMap(watch => watch())
}

export function watchPageContent(watch: () => AnalyticsEvent[]): () => void {
  contentWatchers.add(watch)
  return () => { contentWatchers.delete(watch) }
}

function contentFor(path: string): PageContent | null | undefined {
  if (!notedContent || notedContent.path !== path) return undefined
  return notedContent.content
}

export function dwellEvent(path: string, visibleMs: number, content?: PageContent | null, isAdmin?: unknown): AnalyticsEvent | null {
  const key = path.trim()
  if (!key || !Number.isFinite(visibleMs) || visibleMs < 1000) return null
  return { name: DWELL, data: { path: clip(key), seconds: Math.floor(visibleMs / 1000), ...contentData(content), is_admin: isAdminFlag(isAdmin) } }
}

export function scrollDepthEvent(path: string, depth: number, content?: PageContent | null, isAdmin?: unknown): AnalyticsEvent | null {
  const key = path.trim()
  if (!key || !(SCROLL_DEPTHS as readonly number[]).includes(depth)) return null
  return { name: SCROLL, data: { path: clip(key), depth, ...contentData(content), is_admin: isAdminFlag(isAdmin) } }
}

/** Foreground time for one page, and scroll tiers that have already been sent.
 * On a content detail, scroll waits until `notePageContent` so the tiers carry the detail. */
export function createPageEngagement() {
  let path = ''
  let accumulated = 0
  let startedAt: number | null = null
  let depths = new Set<number>()
  let pendingRatio: number | null = null
  let admin: unknown = false

  const stop = (now: number) => {
    if (startedAt === null) return
    accumulated += Math.max(0, now - startedAt)
    startedAt = null
  }
  const flush = (now: number): AnalyticsEvent | null => {
    if (!path) return null
    stop(now)
    const event = dwellEvent(path, accumulated, contentFor(path), admin)
    accumulated = 0
    return event
  }
  const emitDepths = (ratio: number): AnalyticsEvent[] => {
    const pct = Math.min(1, Math.max(0, ratio)) * 100
    const content = contentFor(path)
    const events: AnalyticsEvent[] = []
    for (const depth of SCROLL_DEPTHS) {
      if (pct + 1e-9 < depth || depths.has(depth)) continue
      depths.add(depth)
      const event = scrollDepthEvent(path, depth, content, admin)
      if (event) events.push(event)
    }
    return events
  }

  return {
    setAdmin(value: unknown) { admin = value },
    enter(next: string, now: number, visible: boolean): AnalyticsEvent | null {
      const left = next !== path ? flush(now) : null
      if (next !== path) {
        path = next
        depths = new Set()
        pendingRatio = null
        accumulated = 0
        startedAt = null
      }
      if (visible && startedAt === null) startedAt = now
      return left
    },
    visibility(visible: boolean, now: number) {
      if (!path) return
      if (!visible) stop(now)
      else if (startedAt === null) startedAt = now
    },
    pagehide(now: number): AnalyticsEvent | null {
      return flush(now)
    },
    scroll(ratio: number): AnalyticsEvent[] {
      if (!path || !Number.isFinite(ratio)) return []
      const clamped = Math.min(1, Math.max(0, ratio))
      if (isContentDetailPath(path) && contentFor(path) === undefined) {
        pendingRatio = pendingRatio === null ? clamped : Math.max(pendingRatio, clamped)
        return []
      }
      return emitDepths(clamped)
    },
    /** Send tiers that were held until the detail loaded. A settled non-detail (daily, missing) stays path-only. */
    applyContent(): AnalyticsEvent[] {
      if (pendingRatio === null) return []
      if (isContentDetailPath(path) && contentFor(path) === undefined) return []
      const ratio = pendingRatio
      pendingRatio = null
      return emitDepths(ratio)
    },
  }
}

const claimedSearch = new Map<string, Set<string>>()

export function resetSearchClaims() {
  claimedSearch.clear()
}

/** HTTP 429 on a search box (#684). The name stays `search_rate_limited` once it is in production. */
export const SEARCH_RATE_LIMITED = 'search_rate_limited'
export const SEARCH_RATE_LIMIT_TITLE = '搜得太快了'
export const SEARCH_RATE_LIMIT_HINT = '歇几秒再搜'
/** Search-box locations: the top bar, /search, the 精华 box on /topics?filter=picks, /discussions, /interviews and the /picks list. */
export const SEARCH_BOX_LOCATIONS = ['header', 'search', 'topics', 'discussions', 'interviews', 'picks'] as const

/** One event when the rate-limit sentence is shown. `location` and `is_admin` are the only fields.
 * The query and any other user input stay out. */
export function searchRateLimitedEvent(location: unknown, isAdmin?: unknown): AnalyticsEvent | null {
  if (typeof location !== 'string' || !(SEARCH_BOX_LOCATIONS as readonly string[]).includes(location)) return null
  return { name: SEARCH_RATE_LIMITED, data: { location, is_admin: isAdminFlag(isAdmin) } }
}

/** One report per scope and query for this document. Remounting, refreshing, paging,
 * or opening the same `?q=` again is not a new search. */
export function claimSearch(scope: string, q: string, counts: SearchResultCounts | null, isAdmin?: unknown): AnalyticsEvent | null {
  const event = searchEvent(q, counts, isAdmin)
  if (!event) return null
  const query = String(event.data.q)
  let seen = claimedSearch.get(scope)
  if (!seen) claimedSearch.set(scope, seen = new Set())
  if (seen.has(query)) return null
  seen.add(query)
  return event
}

// content_feedback (#733). 「解决你的问题了吗」 at the bottom of an entry and a Q&A detail. The north
// star's 「确认有用」 count reads `vote: useful`.

export const CONTENT_FEEDBACK_TYPES = ['条目', '问答'] as const
export type ContentFeedbackType = (typeof CONTENT_FEEDBACK_TYPES)[number]
export const CONTENT_FEEDBACK_REASONS = ['outdated', 'off_target', 'other'] as const
export type ContentFeedbackReason = (typeof CONTENT_FEEDBACK_REASONS)[number]
/** Button text for each reported reason. */
export const CONTENT_FEEDBACK_REASON_LABEL: Record<ContentFeedbackReason, string> = { outdated: '过时', off_target: '没答到点上', other: '其他' }
export type ContentFeedbackVote = 'useful' | 'not_useful'
export type ContentFeedbackChoice = { vote: 'useful' } | { vote: 'not_useful'; reason: ContentFeedbackReason }

const CONTENT_FEEDBACK = 'content_feedback'
const CONTENT_FEEDBACK_KEY = 'qqbot.contentFeedback.v1'
const CONTENT_FEEDBACK_MAX = 500

/** useful, or not_useful with one of the fixed reasons. No free text. A title with an email or a run of
 * 5+ digits is left off, as on the topic events. */
export function contentFeedbackEvent(type: unknown, id: unknown, choice: { vote?: unknown; reason?: unknown }, detail?: { title?: string | null } | null, isAdmin?: unknown): AnalyticsEvent | null {
  if (!(CONTENT_FEEDBACK_TYPES as readonly unknown[]).includes(type)) return null
  const key = typeof id === 'string' ? id.trim() : ''
  if (!key || key.length > TEXT_LIMIT) return null
  if (choice.vote !== 'useful' && choice.vote !== 'not_useful') return null
  if (choice.vote === 'not_useful' && !(CONTENT_FEEDBACK_REASONS as readonly unknown[]).includes(choice.reason)) return null
  const data: AnalyticsData = { type: type as ContentFeedbackType, id: key, vote: choice.vote }
  if (choice.vote === 'not_useful') data.reason = choice.reason as ContentFeedbackReason
  const title = detail?.title?.trim()
  if (title && !/@|\d{5,}/.test(title)) data.title = clip(title)
  data.is_admin = isAdminFlag(isAdmin)
  return { name: CONTENT_FEEDBACK, data }
}

/** Where this browser remembers what it already sent. Tests pass a memory bucket. */
export type FeedbackStore = { getItem(key: string): string | null; setItem(key: string, value: string): void }

const memoryFeedback = new Map<string, string>()
const memoryStore: FeedbackStore = { getItem: k => memoryFeedback.get(k) ?? null, setItem: (k, v) => { memoryFeedback.set(k, v) } }
/** Sent on this page load while the store refused to write. */
const unsavedFeedback = new Set<string>()

function browserFeedbackStore(): FeedbackStore {
  try { return globalThis.localStorage ?? memoryStore } catch { return memoryStore }
}

type FeedbackRecord = Record<string, ContentFeedbackChoice>

function readFeedback(store: FeedbackStore): FeedbackRecord {
  try {
    const raw = JSON.parse(store.getItem(CONTENT_FEEDBACK_KEY) ?? '{}')
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as FeedbackRecord : {}
  } catch { return {} }
}

const feedbackKey = (type: ContentFeedbackType, id: string) => `${type}:${id.trim()}`

/** What this browser already sent for this content, if anything. */
export function sentContentFeedback(type: ContentFeedbackType, id: string, store: FeedbackStore = browserFeedbackStore()): ContentFeedbackChoice | null {
  const key = feedbackKey(type, id)
  const hit = readFeedback(store)[key]
  if (hit?.vote === 'useful') return { vote: 'useful' }
  if (hit?.vote === 'not_useful' && (CONTENT_FEEDBACK_REASONS as readonly unknown[]).includes(hit.reason)) return { vote: 'not_useful', reason: hit.reason }
  return null
}

/** One report per browser and content. The first valid choice is kept and reported; later
 * clicks, a reload, or another tab on the same content report nothing. If storage is blocked,
 * the guard holds for this page load only. Nothing that identifies the reader is stored. */
export function takeContentFeedback(type: ContentFeedbackType, id: string, choice: ContentFeedbackChoice, detail?: { title?: string | null } | null, isAdmin?: unknown, store: FeedbackStore = browserFeedbackStore()): AnalyticsEvent | null {
  const event = contentFeedbackEvent(type, id, choice, detail, isAdmin)
  if (!event) return null
  const key = feedbackKey(type, id)
  const sent = readFeedback(store)
  if (sent[key] || unsavedFeedback.has(key)) return null
  const kept = Object.entries(sent).slice(-(CONTENT_FEEDBACK_MAX - 1))
  try { store.setItem(CONTENT_FEEDBACK_KEY, JSON.stringify(Object.fromEntries([...kept, [key, choice]]))) } catch { unsavedFeedback.add(key) }
  return event
}
