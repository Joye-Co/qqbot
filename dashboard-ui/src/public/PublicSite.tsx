import { Skeleton } from '@/components/ui/skeleton'
import { SiteHeader } from '@/components/site/SiteHeader'
import { SiteFooter } from '@/components/site/SiteFooter'
import { SiteSidebar } from '@/components/site/SiteSidebar'
import { StateView } from '@/components/site/StateView'
import { isObject } from '@/api'
import { useResource } from '@/use-resource'
import { lazy, Suspense, useEffect, useLayoutEffect, useState } from 'react'
import type { Meta } from '@/types'
import { navFor, type Viewer } from '@/site-nav'
import { documentTitle, isVisitorHome, navLabelFor, parseRoute } from './route'
import { partitionNav } from './nav-presence'
import { useSectionOpen } from './use-section-open'
import { useEntryStats } from './use-entries-live'
import { interceptClicks, navigate, useLocationKey } from './router'
import { interceptLoginCta } from './login-cta.ts'
import { LoginCtaLink } from './LoginCtaLink'
import { useNavLayout } from './layout-pref'
import { CommandPalette, SearchTrigger } from './CommandPalette'
import { usePaletteHotkey } from './palette-keys'
import { DisplayMenu } from './ui'
import { HomePage } from './HomePage'
import { UpdatesHint } from './UpdatesHint'
import releases from 'virtual:release-notes'
import { AccountContext, useAccount } from './use-account'
import { reportIdentify } from './analytics'
import { setUsageAdmin } from './is-admin.ts'
import { usePageAnalytics } from './page-analytics'
import { AgentCtx, useAgentChat } from './use-agent'
import { McpOn, mcpOnFrom, mcpPageView } from './mcp-entry'
import { AgentLauncher, AgentPanel, AgentToggle } from './AgentPanel'
import BridgeBoundary from './BridgeBoundary.ts'
const CopilotBridge = lazy(() => import('./CopilotBridge'))
import { loginHrefFor } from './guest-login'
import { ChunkErrorBoundary } from '@/components/site/ChunkErrorBoundary'
import { ssrBodyFor } from './ssr-body'

// #1359: every page except the home page is its own chunk, fetched when its route is first visited.
// A static import of a page here puts it (and its markdown / chart dependencies) back in the entry chunk
// (test/public-route-split.test.ts guards this).
const CommunityPage = lazy(() => import('./CommunityPage').then(m => ({ default: m.CommunityPage })))
const QaPage = lazy(() => import('./QaPage').then(m => ({ default: m.QaPage })))
const PicksPage = lazy(() => import('./PicksPage').then(m => ({ default: m.PicksPage })))
const InterviewsPage = lazy(() => import('./InterviewsPage').then(m => ({ default: m.InterviewsPage })))
const ReportsPage = lazy(() => import('./ReportsPage').then(m => ({ default: m.ReportsPage })))
const TrendsPage = lazy(() => import('./TrendsPage').then(m => ({ default: m.TrendsPage })))
const AboutPage = lazy(() => import('./AboutPage').then(m => ({ default: m.AboutPage })))
const LibraryPage = lazy(() => import('./LibraryPage').then(m => ({ default: m.LibraryPage })))
const TopicsPage = lazy(() => import('./TopicsPage').then(m => ({ default: m.TopicsPage })))
const EntryPage = lazy(() => import('./EntryPage').then(m => ({ default: m.EntryPage })))
const ContributorPage = lazy(() => import('./ContributorPage').then(m => ({ default: m.ContributorPage })))
const SearchPage = lazy(() => import('./SearchPage').then(m => ({ default: m.SearchPage })))
const LoginPage = lazy(() => import('./LoginPage').then(m => ({ default: m.LoginPage })))
const AccountPage = lazy(() => import('./AccountPage').then(m => ({ default: m.AccountPage })))
const BindPage = lazy(() => import('./BindPage').then(m => ({ default: m.BindPage })))
const WorkspacePage = lazy(() => import('./WorkspacePage').then(m => ({ default: m.WorkspacePage })))
const ProfilePage = lazy(() => import('./ProfilePage').then(m => ({ default: m.ProfilePage })))
const UpdatesPage = lazy(() => import('./UpdatesPage').then(m => ({ default: m.UpdatesPage })))
const WeeklyPage = lazy(() => import('./WeeklyPage').then(m => ({ default: m.WeeklyPage })))
const IdeasPage = lazy(() => import('./IdeasPage').then(m => ({ default: m.IdeasPage })))
const NotFoundPage = lazy(() => import('./NotFoundPage').then(m => ({ default: m.NotFoundPage })))
const McpPage = lazy(() => import('./McpPage').then(m => ({ default: m.McpPage })))
const UnsubscribePage = lazy(() => import('./MailSettings').then(m => ({ default: m.UnsubscribePage })))

/** The visitor site (#223, #224, #226). Links between public pages are handled in the app (see
 * router.ts), so the navigation and loaded data stay; the admin workspace keeps its own shell in
 * App.tsx. There is one home page and one navigation, whatever entry-stats answers (#900).
 * Navigation sits in a top bar or a sidebar (layout-pref.ts); Ctrl/⌘ K opens search anywhere. */
export function PublicSite() {
  const key = useLocationKey()
  const route = parseRoute(location.pathname, location.search)
  useEffect(() => {
    // Capture reports login_cta_click before this bubble listener can open /login.
    document.addEventListener('click', interceptLoginCta, true)
    document.addEventListener('click', interceptClicks)
    return () => {
      document.removeEventListener('click', interceptLoginCta, true)
      document.removeEventListener('click', interceptClicks)
    }
  }, [])
  const title = documentTitle(route.page, location.pathname)
  // A layout effect, so a content page's own title (an answer, a Q&A) set in its effect is not overwritten (#791).
  useLayoutEffect(() => { document.title = title }, [title])
  const meta = useResource<Meta>('/api/public/meta', { publicOnly: true, validate: isObject })
  const mcpOn = mcpOnFrom(meta.data)
  const closed = meta.data && !meta.data.enabled && route.page !== 'about' && route.page !== 'updates'
  const stats = useEntryStats()
  const sections = useSectionOpen(meta.data?.environment, location.search)
  const layout = useNavLayout()
  const [palette, setPalette] = useState(false)
  const openPalette = () => setPalette(true)
  usePaletteHotkey(openPalette)
  const account = useAccount(), signedIn = account.state === 'in'
  // The visitor homepage is not the signed-in home. An older account sees 「欢迎回来」 on /home;
  // a new account sees the checklist.
  useEffect(() => {
    if (account.state === 'in' && isVisitorHome(location.pathname, location.search)) navigate('/home', { replace: true })
  }, [account.state, key])
  // 入口, 反馈, 提问, 回答成功, 滚动深度 and 页面停留 all read this one boolean.
  const isAdmin = account.me?.isAdmin === true
  setUsageAdmin(isAdmin, !account.loading)
  usePageAnalytics(key, isAdmin, account.loading)
  const agent = useAgentChat(signedIn, account.me?.tier, isAdmin, route.page, account.me?.id ?? '')
  useEffect(() => { reportIdentify(account.me?.id) }, [account.me?.id])
  // Docked on wide screens, the page column scrolls by itself next to the panel (index.css). The home page is
  // 问夹夹 itself: its conversation runs in the main column, so no side panel, header button or launcher there.
  const onHome = route.page === 'home'
  const docked = agent.shown && agent.open && !onHome
  useEffect(() => {
    if (!docked) return
    document.documentElement.dataset.agentDocked = ''
    return () => { delete document.documentElement.dataset.agentDocked }
  }, [docked])
  const viewer: Viewer = !signedIn ? 'visitor' : account.me?.tier === 'member' ? 'member' : 'email'
  const links = navFor(viewer)
  const { primary, more } = partitionNav(links, sections)
  const active = navLabelFor(route.page)
  const user = account.me && { name: account.me.email, initial: account.me.email.slice(0, 1).toUpperCase(), note: account.me.tier === 'member' ? '已绑定 QQ' : '邮箱账号' }
  const loginHref = loginHrefFor(location.pathname, location.search)
  const showLogin = account.state === 'out' && route.page !== 'login'
  // The Q&A inbox fills the viewport height and keeps its list while the selection changes; the
  // knowledge base keeps its results while filters change; every other page starts fresh per URL.
  // Below lg an open Q&A is one column, and the page scrolls instead of a card inside it (#822).
  const inbox = route.page === 'qa' && !closed
  const height = !inbox ? 'min-h-svh' : route.id ? 'min-h-svh lg:h-svh' : 'h-svh'
  // The home box is 问夹夹 when it is on, so it no longer stands in for search (#1472).
  // The header button stays at every width, including the desktop home page (#1633).
  // The phone bar already kept it: the drawer replaced the links (#494).
  const search = <SearchTrigger onOpen={openPalette} />

  const ssr = ssrBodyFor(location.pathname + location.search)
  const loading = <div role="status" aria-label="加载中" className="flex flex-col gap-6"><Skeleton className="h-12 w-60 rounded-xl" /><Skeleton className="h-80 rounded-[28px]" /></div>
  // #1188: /mcp exists only where MCP is on (meta's mcpEnabled); until meta answers, the Worker's article (or a skeleton) stays.
  const mcpView = route.page === 'mcp' ? mcpPageView(meta) : undefined
  const page = closed ? <StateView kind="unavailable" title="答案正在整理中" description="内容会在审核完成后开放。" />
    : route.page === 'home' && account.state === 'in' ? <div aria-label="加载中" className="flex flex-col gap-6"><Skeleton className="h-12 w-60 rounded-xl" /><Skeleton className="h-80 rounded-[28px]" /></div>
    : route.page === 'home' ? <HomePage stats={stats} joinable={!!meta.data?.join} sections={sections} loginHref={loginHref} signedIn={signedIn} />
    : route.page === 'qa' ? <QaPage id={route.id} />
    : route.page === 'community' ? <CommunityPage id={route.id} />
    : route.page === 'picks' ? <PicksPage />
    : route.page === 'interviews' ? <InterviewsPage id={route.id} />
    : route.page === 'reports' ? <ReportsPage id={route.id} />
    : route.page === 'trends' ? <TrendsPage />
    : route.page === 'about' ? <AboutPage meta={meta.data} />
    : route.page === 'topics' ? <TopicsPage id={route.id} sub={route.sub} />
    : route.page === 'library' ? <LibraryPage />
    : route.page === 'entry' ? <EntryPage id={route.id} />
    : route.page === 'contributor' ? <ContributorPage name={route.id} />
    : route.page === 'search' ? <SearchPage />
    : route.page === 'login' ? <LoginPage />
    : route.page === 'account' ? <AccountPage />
    : route.page === 'bind' ? <BindPage />
    : route.page === 'workspace' ? <WorkspacePage />
    : route.page === 'profile' ? <ProfilePage />
    : route.page === 'updates' ? <UpdatesPage releases={releases} />
    : route.page === 'weekly' ? <WeeklyPage week={route.id} />
    : route.page === 'ideas' ? <IdeasPage />
    : route.page === 'unsubscribe' ? <UnsubscribePage />
    : mcpView === 'page' ? <McpPage />
    : mcpView === 'pending' ? (ssr ? <div dangerouslySetInnerHTML={{ __html: ssr }} /> : loading)
    : <NotFoundPage />
  const main = (
    <main id="main" tabIndex={-1} key={inbox ? 'qa' : route.page === 'library' ? 'library' : key} className={`page-frame flex flex-col outline-none ${inbox ? 'min-h-0 flex-1 py-6' : 'flex-[1_0_auto] pt-12 pb-20'}`}>
      {/* #1522: a page chunk that fails to load keeps the server-rendered body and offers a retry, instead of unmounting the whole site. */}
      <ChunkErrorBoundary resetKey={key} keep={ssr ? <div dangerouslySetInnerHTML={{ __html: ssr }} /> : undefined}>
        <Suspense fallback={loading}>{page}</Suspense>
      </ChunkErrorBoundary>
    </main>
  )
  const header = <SiteHeader viewer={viewer} user={user || undefined} links={primary} more={more} active={active} showAction={showLogin} actionHref={loginHref} searchHref={null} extra={<><UpdatesHint releases={releases} onUpdatesPage={route.page === 'updates'} />{search}{!onHome && <AgentToggle agent={agent} />}<DisplayMenu className="max-sm:hidden" /></>} drawerFooter={<DisplayMenu />} />
  const side = layout === 'side'
  return (
    <AccountContext.Provider value={account}>
    <AgentCtx.Provider value={agent}>
    <McpOn.Provider value={mcpOn}>
    <div className={`flex bg-background text-foreground ${height} ${docked ? 'lg:h-svh' : ''}`}>
      {side && <SiteSidebar links={primary} more={more} active={active} search={<><UpdatesHint releases={releases} onUpdatesPage={route.page === 'updates'} wide /><SearchTrigger onOpen={openPalette} wide />{!onHome && <AgentToggle agent={agent} wide />}</>} footer={<>
        {user ? <a href="/account" className="flex min-w-0 items-center gap-2.5 text-foreground no-underline"><span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-secondary text-sm font-bold">{user.initial}</span><span className="truncate text-[13px]">{user.name}</span></a>
          : showLogin ? <LoginCtaLink source="header" href={loginHref} className="press flex h-10 items-center rounded-xl bg-primary px-4 text-sm font-bold text-primary-foreground no-underline">登录</LoginCtaLink> : <span>北京时间</span>}
        <DisplayMenu compact />
      </>} />}
      {/* First Tab on every page (#827). The router would treat #main as a page change, so focus moves here. */}
      <a href="#main" onClick={e => { e.preventDefault(); document.getElementById('main')?.focus() }} className="fixed top-3 left-3 z-[60] -translate-y-24 rounded-xl bg-primary px-4 py-2.5 text-sm font-bold text-primary-foreground no-underline focus:translate-y-0">跳到正文</a>
      <div data-scroll-root className={`flex min-h-0 min-w-0 flex-1 flex-col ${docked ? 'lg:overflow-y-auto' : ''}`}>
        <div className={side ? 'lg:hidden' : ''}>{header}</div>
        {main}
        {!inbox && <SiteFooter isAdmin={isAdmin} mcp={mcpOn} />}
        {/* Room under the footer so the floating Filo never covers its links. */}
        {!inbox && !onHome && agent.shown && !agent.open && <div aria-hidden className="hidden h-24 shrink-0 lg:block" />}
      </div>
      {docked && <AgentPanel agent={agent} signedIn={signedIn} loginHref={loginHref} />}
      {/* #1393: CopilotKit loads only when the panel asks over AG-UI (the server offers the runtime, or this browser forced it), and only where 问夹夹 exists. */}
      {agent.copilot && agent.available && <BridgeBoundary><Suspense fallback={null}><CopilotBridge /></Suspense></BridgeBoundary>}
      {!onHome && <AgentLauncher agent={agent} />}
      <CommandPalette key={palette ? 'open' : 'closed'} open={palette} onOpenChange={setPalette} links={links} />
    </div>
    </McpOn.Provider>
    </AgentCtx.Provider>
    </AccountContext.Provider>
  )
}
