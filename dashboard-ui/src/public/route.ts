// Public site routing. Paths must also be allowed by the dashboard server and the Worker gateway
// (gateway/lib/spa-routes.js). Reports already sent to the group link to `/?view=qa&id=…` and
// `/?view=reports&id=…`, so those keep working.
import { ENTRY_TYPE_ORDER } from '../site-presets.ts'
import { navFor } from '../site-nav.ts'
import { qaTitle } from '../../../gateway/lib/qa-document.js'
import { parseReportPath, reportPath } from '../../../gateway/lib/report-permalink.js'

/** `picks` is the 推荐 list at /topics?filter=picks (#905). The old /knowledge and /k/<id> are 301s in the Worker (#906). */
export type Page = 'home' | 'qa' | 'community' | 'picks' | 'interviews' | 'reports' | 'trends' | 'about' | 'library' | 'entry' | 'search' | 'login' | 'account' | 'bind' | 'workspace' | 'profile' | 'topics' | 'contributor' | 'updates' | 'unsubscribe' | 'weekly' | 'ideas' | 'mcp' | 'notfound'
export type Route = { page: Page; id: string; sub?: string }

// #1208: /weekly is the list, /weekly/<Monday's date> one week. Same shape as gateway/lib/spa-routes.js.
const WEEKLY_PATH = /^\/weekly(?:\/(\d{4}-\d{2}-\d{2}))?$/
// #734: /u/<name>, the name percent-encoded. Same shape as gateway/lib/spa-routes.js.
const CONTRIBUTOR_PAGE = /^\/u\/((?:[A-Za-z0-9._~-]|%[0-9A-Fa-f]{2}){1,200})$/
/** One conversation of the workspace, `/c/<threadId>`. Same shape as gateway/lib/spa-routes.js. */
const THREAD_PAGE = /^\/c\/([A-Za-z0-9_-]{1,64})$/
const PATHS: Record<string, Page> = {
  '/': 'home', '/index.html': 'home', '/discussions': 'qa', '/community': 'community',
  '/interviews': 'interviews', '/reports': 'reports', '/trends': 'trends', '/about': 'about',
  '/picks': 'library', '/ideas': 'ideas', '/ideas/': 'ideas', '/entries': 'entry', '/explore': 'library', '/search': 'search',
  '/login': 'login', '/account': 'account', '/account/bind': 'bind', '/home': 'workspace', '/home/profile': 'profile', '/updates': 'updates', '/unsubscribe': 'unsubscribe',
  // #1188: the MCP introduction. The Worker also writes its article into the shell (gateway/lib/mcp-intro.js); it exists only where MCP is on.
  '/mcp': 'mcp',
}

/** Route paths backed by `PATHS` (shared with site-knowledge coverage tests). */
export const PUBLIC_ROUTE_PATHS: readonly string[] = Object.keys(PATHS)
const TOPIC_SLUG = /^[a-z0-9-]{1,40}$/
const TOPIC_PATH = /^\/topics(?:\/([a-z0-9-]{1,40})(?:\/([a-z0-9-]{1,40}))?)?$/

const QA_ID = /^[a-f0-9]{24}$/
const QA_CODE = /^[a-f0-9]{8,23}$/
const QA_PATH = /^\/qa\/([a-f0-9]{8,23})-[A-Za-z0-9._~%-]+$/

/** Short code from `/qa/<code>-<slug>`. A 24-hex message id is not this route: the server 301s it.
 * Slug rules live in gateway/lib/qa-permalink.js; the server is the authority. */
function qaPermalinkId(pathname: string): string | undefined {
  let path = pathname
  try { path = new URL(pathname, 'https://qa.invalid').pathname } catch { return undefined }
  const match = /^\/qa\/([a-fA-F0-9]{8,23})(?:-.*)?$/.exec(path)
  return match ? match[1].toLowerCase() : undefined
}

const ENTRY_ID = /^[\w-]{1,64}$/
const ENTRY_UUID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:-.*)?$/i
const ENTRY_PATH = /^\/a\/(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[A-Za-z0-9._~%-]+|[\w-]{1,64})$/
/** The answer id in `/a/<id>-<slug>` (#794). Same rule as gateway/lib/entry-permalink.js `parseEntryPermalink`. */
export function entryPermalinkId(pathname: string): string | undefined {
  let path = pathname
  try { path = new URL(pathname, 'https://entry.invalid').pathname } catch { return undefined }
  const seg = /^\/a\/([^/]+)$/.exec(path)?.[1]
  if (!seg) return undefined
  const uuid = ENTRY_UUID.exec(seg)
  if (uuid) return uuid[1].toLowerCase()
  return ENTRY_ID.test(seg) ? seg : undefined
}

export function parseRoute(pathname: string, search: string): Route {
  const thread = THREAD_PAGE.exec(pathname)
  if (thread) return { page: 'home', id: thread[1] }
  const reportPublic = parseReportPath(pathname)
  if (reportPublic) return { page: 'reports', id: reportPublic }
  const contributor = CONTRIBUTOR_PAGE.exec(pathname)
  if (contributor) { try { return { page: 'contributor', id: decodeURIComponent(contributor[1]) } } catch { return { page: 'notfound', id: '' } } }
  const weekly = WEEKLY_PATH.exec(pathname)
  if (weekly) return { page: 'weekly', id: weekly[1] ?? '' }
  const entryId = entryPermalinkId(pathname)
  if (entryId) return { page: 'entry', id: entryId }
  const permalinkId = qaPermalinkId(pathname)
  if (permalinkId) return { page: 'qa', id: permalinkId }
  const topicPath = TOPIC_PATH.exec(pathname)
  if (topicPath) {
    // Folders, subfolders and legacy ?id= stay the visitor topic page (#532).
    // /topics?filter=picks with no folder is the 推荐 list (#533, #905).
    if (!topicPath[1] && isPicksList(pathname, search)) return { page: 'picks', id: '' }
    const legacy = new URLSearchParams(search).get('id') ?? ''
    const slug = topicPath[1] ?? (TOPIC_SLUG.test(legacy) ? legacy : '')
    return topicPath[2] ? { page: 'topics', id: slug, sub: topicPath[2] } : { page: 'topics', id: slug }
  }
  const params = new URLSearchParams(search), id = params.get('id') ?? ''
  const page = PATHS[pathname] ?? 'notfound'
  if (page === 'home') {
    const view = params.get('view')
    if (view === 'qa') return { page: 'qa', id }
    if (view === 'reports') return { page: 'reports', id }
    return { page, id: '' }
  }
  // /entries is the knowledge base; with an id it is one entry. /picks was an earlier half of it.
  // /topics is the visitor topic page (#532), including /topics/<slug>/<sub>.
  if (page === 'entry' && !id) return { page: 'library', id: '' }
  if (page === 'library') return { page, id: '' }
  return { page, id: ['notfound', 'search', 'login', 'account', 'bind', 'workspace', 'profile', 'picks', 'updates', 'unsubscribe', 'mcp'].includes(page) ? '' : id }
}

/** The workspace for one conversation. */
export const threadHref = (id: string) => `/c/${encodeURIComponent(id)}`

const withId = (path: string, id: string) => id ? `${path}?id=${encodeURIComponent(id)}` : path
/** True when `routeId` is this message id, or a unique-looking 8–23 hex prefix of it (#1676). */
export function matchesPublicId(routeId: string, messageId: string): boolean {
  const id = routeId.toLowerCase()
  const full = messageId.toLowerCase()
  return id === full || (/^[a-f0-9]{8,23}$/.test(id) && full.startsWith(id) && full.length > id.length)
}

/** `/discussions?id=<full>` when `here` is a `/qa/` address for that standalone message. Already there: undefined. */
export function standaloneRedirect(here: string, routeId: string, messageId: string): string | undefined {
  if (!matchesPublicId(routeId, messageId)) return undefined
  const dest = `/discussions?id=${messageId.toLowerCase()}`
  try {
    const current = new URL(here, 'https://qa.invalid')
    const target = new URL(dest, 'https://qa.invalid')
    if (current.pathname === target.pathname && current.search === target.search) return undefined
  } catch { return dest }
  return dest
}

/** Public Q&A address. `path` is the canonical `/qa/<code>-<slug>` from the API. A bare id still opens `/qa/<id>`, which redirects. */
export function qaHref(id = '', path?: string): string {
  const code = path ? QA_PATH.exec(path)?.[1] : undefined
  if (code && (QA_ID.test(id) || !QA_CODE.test(id) || id === code)) return path!
  if (QA_CODE.test(id) || QA_ID.test(id)) return `/qa/${id}`
  return withId('/discussions', id)
}

/** The canonical path to put in the address bar, or undefined when `here` already is that path.
 * `id` may be the message id; the path is keyed by the short code, not that id. */
export function qaCanonicalReplace(here: string, path: string | undefined, id: string): string | undefined {
  const code = path ? QA_PATH.exec(path)?.[1] : undefined
  if (!id || !code || (QA_CODE.test(id) && id !== code)) return undefined
  try {
    const current = new URL(here, 'https://qa.invalid')
    const canonical = new URL(path!, 'https://qa.invalid')
    if (current.pathname === '/discussions' && [...current.searchParams.keys()].some(key => key !== 'id')) return undefined
    if (current.pathname === canonical.pathname && current.search === '') return undefined
  } catch { return undefined }
  return path
}
/** A raw-discussion link. Q&A uses the permalink (#546). 群友讨论 stays on `/discussions?id=`: `/qa/<id>` is only a Q&A.
 * Topic folders no longer list these rows (#905); the Q&A list and the weekly report still link them. */
export function topicItemHref(item: { kind: 'qa' | 'discussion'; id: string; path?: string }): string {
  if (item.kind === 'qa') return qaHref(item.id, item.path)
  return withId('/discussions', item.id)
}

/** 1-based page of a 0-based index in the newest-first Q&A list. */
export function pageForQaIndex(index: number, pageSize: number): number | undefined {
  if (!Number.isInteger(index) || index < 0 || !Number.isInteger(pageSize) || pageSize < 1) return undefined
  return Math.floor(index / pageSize) + 1
}

/** The Q&A a `/?view=qa&id=` or `/discussions?id=` link opens.
 * `orderedIds` is every public Q&A, newest first, not just the first page.
 * The result is that id, never the first row of page 1. */
export function resolveQaLink(pathname: string, search: string, orderedIds: readonly string[], pageSize = 20): { id: string; page: number } | undefined {
  const route = parseRoute(pathname, search)
  if (route.page !== 'qa' || !route.id) return undefined
  const page = pageForQaIndex(orderedIds.indexOf(route.id), pageSize)
  if (page === undefined) return undefined
  return { id: route.id, page }
}
/** The weekly picks list, or one week (#1208). */
export const weeklyHref = (week = '') => week ? `/weekly/${week}` : '/weekly'
/** One report. `publicId` is the stable address; a bare hash still opens `?id=`, which the Worker redirects. */
export const reportHref = (id = '', publicId = '') => reportPath(publicId) || reportPath(id) || withId('/reports', id)
export const interviewHref = (id = '') => withId('/interviews', id)
/** One answer (#794). `path` is the canonical `/a/<id>-<slug>` from the API; without it `/a/<id>`,
 * which the Worker 301s there. Slug rules live in gateway/lib/entry-permalink.js; the server is the authority. */
export function entryHref(id = '', path?: string): string {
  if (!id) return '/entries'
  if (path && ENTRY_PATH.test(path) && entryPermalinkId(path) === id) return path
  return ENTRY_ID.test(id) ? `/a/${id}` : withId('/entries', id)
}
/** The canonical answer path to put in the address bar, or undefined when `here` already is it (#794). */
export function entryCanonicalReplace(here: string, path: string | undefined, id: string): string | undefined {
  if (!id || !path || !ENTRY_PATH.test(path) || entryPermalinkId(path) !== id) return undefined
  try {
    const current = new URL(here, 'https://entry.invalid')
    if (current.pathname === '/entries' && [...current.searchParams.keys()].some(key => key !== 'id')) return undefined
    if (current.pathname === new URL(path, 'https://entry.invalid').pathname && current.search === '') return undefined
  } catch { return undefined }
  return path
}
/** A contributor page (#734). */
export const contributorHref = (name: string) => `/u/${encodeURIComponent(name)}`
export const topicHref = (topic = '') => libraryHref({ topic, type: '', q: '' })
/** Visitor folder (#532). `topicHref` stays the knowledge-base filter. */
export const topicPageHref = (slug = '', sub = '') => !slug ? '/topics' : sub ? `/topics/${slug}/${sub}` : `/topics/${slug}`
export const searchHref = (q = '') => q ? `/search?${new URLSearchParams({ q })}` : '/search'

/** The 推荐 list (#905): the featured answers. The address #533 gave the 精华 list, with no query. */
export const picksHref = () => '/topics?filter=picks'

/** `/topics?filter=picks` (no topic id) opens the 推荐 list. */
export function isPicksList(pathname: string, search: string): boolean {
  if (pathname !== '/topics') return false
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)
  return params.get('filter') === 'picks' && !params.get('id')
}

/** The knowledge base is one list of entries; topics (folders), types and `q` are filters on it. */
export const LIBRARY_SEARCH_MAX = 120
/** Applied library search. Spaces are not a query; the box itself stops at 120. */
export function librarySearchText(value: string) {
  return [...value.trim()].slice(0, LIBRARY_SEARCH_MAX).join('')
}
export type LibraryFilters = { topic: string; type: string; q: string }
export function libraryFilters(pathname: string, search: string): LibraryFilters {
  const params = new URLSearchParams(search), topic = pathname === '/topics' ? '' : params.get('topic') ?? '', type = params.get('type') ?? ''
  return { topic: TOPIC_SLUG.test(topic) ? topic : '', type: (ENTRY_TYPE_ORDER as readonly string[]).includes(type) ? type : '', q: librarySearchText(params.get('q') ?? '') }
}
export const libraryHref = ({ topic, type, q = '' }: { topic: string; type: string; q?: string }) => {
  const params = new URLSearchParams({ ...(topic && { topic }), ...(type && { type }), ...(q && { q }) })
  return params.size ? `/entries?${params}` : '/entries'
}
/** The entries list request. `q` is omitted when the address has no search term (#595). */
export function entriesListQuery(filters: LibraryFilters, page: number, pageSize: number) {
  return new URLSearchParams({
    page: String(page), pageSize: String(pageSize),
    ...(filters.type && { type: filters.type }), ...(filters.topic && { topic: filters.topic }), ...(filters.q && { q: filters.q }),
  }).toString()
}

export const publicNav = () => navFor(false)
const EXPLORE_PAGES: readonly Page[] = ['library', 'entry', 'picks', 'topics', 'interviews', 'reports', 'weekly', 'qa', 'community', 'contributor', 'trends', 'ideas']
/** The sidebar item a page belongs to. Every content page lives under 知识库. */
export function navLabelFor(page: Page): string | undefined {
  if (page === 'home' || page === 'workspace' || page === 'profile') return '工作台'
  if (EXPLORE_PAGES.includes(page)) return '知识库'
  if (page === 'mcp') return '接入 MCP'
  if (page === 'about') return '关于'
  return undefined
}

/** The four views of the knowledge base, each on its existing address. */
export type ExploreTab = 'answers' | 'topics' | 'debates' | 'interviews'
export const EXPLORE_TABS: readonly { tab: ExploreTab; label: string; href: string }[] = [
  { tab: 'answers', label: '精选答案', href: '/entries' },
  { tab: 'topics', label: '专题路线', href: '/topics' },
  { tab: 'debates', label: '观点对比与周报', href: '/entries?type=discussion' },
  { tab: 'interviews', label: '条件面经', href: '/interviews' },
]
/** Tabs shown for this knowledge-base address. A tab with nothing published (面经 at 0) is left out, unless it is the one open. */
export function visibleExploreTabs(active: ExploreTab | null, sections: { interviews: boolean }) {
  return EXPLORE_TABS.filter(t => t.tab !== 'interviews' || sections.interviews || active === 'interviews')
}
/** Which tab a knowledge-base address shows, or null for a page outside the four lists (one answer, one Q&A…). */
export function exploreTab(pathname: string, search: string): ExploreTab | null {
  const route = parseRoute(pathname, search)
  if (route.page === 'library') return libraryFilters(pathname, search).type === 'discussion' ? 'debates' : 'answers'
  if ((route.page === 'topics' && !route.id) || route.page === 'picks') return 'topics'
  if ((route.page === 'reports' && !route.id) || (route.page === 'weekly' && !route.id)) return 'debates'
  if (route.page === 'interviews' && !route.id) return 'interviews'
  return null
}

const HOME_TITLE = '夹夹 · Agent 工程踩坑问答'
const PAGE_TITLE: Partial<Record<Page, string>> = {
  library: '答案', entry: '答案', qa: '原始讨论', topics: '话题', interviews: '面经', reports: '周报', workspace: '工作台', community: '社区讨论', search: '搜索', login: '登录', account: '账号设置', bind: '绑定 QQ', trends: '讨论趋势',
  notfound: '找不到页面', picks: '推荐', about: '关于夹夹', contributor: '贡献者', updates: '更新公告', profile: '我的画像', weekly: '每周精选', ideas: '点子墙', mcp: '接入 MCP',
}
/** The browser tab. Home keeps the site title; every other page names itself, including 讨论趋势 (#545).
 * Names follow #417: the site is only 夹夹, 条目 is 答案 and 问答 is 原始讨论 to visitors. */
export function documentTitle(page: Page, pathname = ''): string {
  if (page === 'home') return HOME_TITLE
  // /picks is parsed as the library page (it shares the list with /entries) but is titled 推荐, as the Worker writes it (#1367).
  if (page === 'library' && pathname === '/picks') return '推荐 · 夹夹'
  const label = PAGE_TITLE[page] ?? navLabelFor(page)
  return label ? `${label} · 夹夹` : HOME_TITLE
}
/** A page about one piece of content, such as an answer, is titled by that content (#417). */
export const contentTitle = (title: string) => `${title} · 夹夹`
/** One Q&A is titled by its question, the same `<title>` the Worker writes (#513, #791). Truncation and
 * contact stripping live in gateway/lib/qa-document.js. */
export const qaPageTitle = (question: string): string => qaTitle(question)
