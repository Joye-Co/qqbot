import { Skeleton } from '@/components/ui/skeleton'
import { SiteFooter } from '@/components/site/SiteFooter'
import { StateView } from '@/components/site/StateView'
import { isObject } from '@/api'
import { useResource } from '@/use-resource'
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Meta } from '@/types'
import { footerLinks, navFor } from '@/site-nav'
import { documentTitle, navLabelFor, parseRoute, threadHref } from './route'
import { useSectionOpen } from './use-section-open'
import { interceptClicks, navigate, useLocationKey } from './router'
import { interceptLoginCta } from './login-cta.ts'
import { usePaletteHotkey } from './palette-keys'
import { AgentPanel } from './AgentPanel'
import { AppSidebar } from './AppSidebar'
import { ExploreTabs } from './ExploreTabs'
import { UpdatesHint } from './UpdatesHint'
import releases from 'virtual:release-notes'
import { AccountContext, useAccount } from './use-account'
import { reportIdentify } from './analytics'
import { setUsageAdmin } from './is-admin.ts'
import { usePageAnalytics } from './page-analytics'
import { AgentCtx, useAgentChat } from './use-agent'
import { McpOn, mcpOnFrom, mcpPageView } from './mcp-entry'
import { useCanvas } from './canvas'
import { loginHrefFor } from './guest-login'
import { ChunkErrorBoundary } from '@/components/site/ChunkErrorBoundary'
import { ssrBodyFor } from './ssr-body'
import type { MyQuestion } from './workspace'

// The canvas, its sandbox, the MCP Apps bridge, the search palette and the group Q&A viewer load only when opened.
const CanvasPanel = lazy(() => import('./sandbox/CanvasPanel'))
const CommandPalette = lazy(() => import('./CommandPalette').then(m => ({ default: m.CommandPalette })))
const GroupQuestionView = lazy(() => import('./GroupQuestionView'))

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
const ProfilePage = lazy(() => import('./ProfilePage').then(m => ({ default: m.ProfilePage })))
const UpdatesPage = lazy(() => import('./UpdatesPage').then(m => ({ default: m.UpdatesPage })))
const WeeklyPage = lazy(() => import('./WeeklyPage').then(m => ({ default: m.WeeklyPage })))
const IdeasPage = lazy(() => import('./IdeasPage').then(m => ({ default: m.IdeasPage })))
const NotFoundPage = lazy(() => import('./NotFoundPage').then(m => ({ default: m.NotFoundPage })))
const McpPage = lazy(() => import('./McpPage').then(m => ({ default: m.McpPage })))
const UnsubscribePage = lazy(() => import('./MailSettings').then(m => ({ default: m.UnsubscribePage })))

/** The visitor site: one workspace shell for everyone (#73). A persistent sidebar (new conversation, the conversations, three
 * destinations), the main column (the conversation on `/` and `/c/<id>`, any content page elsewhere) and, on demand, the
 * canvas on the right. Links between public pages are handled in the app (router.ts); the admin keeps its own shell. */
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
  const sections = useSectionOpen(meta.data?.environment, location.search)
  const [palette, setPalette] = useState(false)
  const [groupQuestion, setGroupQuestion] = useState<MyQuestion | null>(null)
  const [groupRev, setGroupRev] = useState(0)
  const openPalette = () => setPalette(true)
  usePaletteHotkey(openPalette)
  useEffect(() => { if (route.page !== 'home') setGroupQuestion(null) }, [route.page])
  const account = useAccount(), signedIn = account.state === 'in'
  // 入口, 反馈, 提问, 回答成功, 滚动深度 and 页面停留 all read this one boolean.
  const isAdmin = account.me?.isAdmin === true
  setUsageAdmin(isAdmin, !account.loading)
  usePageAnalytics(key, isAdmin, account.loading)
  const agent = useAgentChat(signedIn, account.me?.tier, isAdmin, account.me?.id ?? '')
  useEffect(() => { reportIdentify(account.me?.id) }, [account.me?.id])
  const canvas = useCanvas()
  const onHome = route.page === 'home' && !closed

  // Legacy /home bookmarks redirect to the unified workspace on /.
  useEffect(() => {
    if (route.page === 'workspace') navigate('/', { replace: true })
  }, [route.page])

  // /c/<id> opens that conversation once the account is known; the address then follows the conversation, so a refresh comes back to it.
  const routeThread = route.page === 'home' ? route.id : ''
  const opened = useRef('')
  useEffect(() => {
    if (!routeThread || !signedIn || opened.current === routeThread) return
    opened.current = routeThread
    if (agent.threadId !== routeThread) void agent.openThread({ id: routeThread, title: '' })
  }, [routeThread, signedIn, agent])
  const shownThread = useRef(agent.threadId)
  useEffect(() => {
    if (shownThread.current === agent.threadId) return
    shownThread.current = agent.threadId
    if (route.page !== 'home' || !signedIn || !agent.threadId || route.id === agent.threadId) return
    opened.current = agent.threadId
    navigate(threadHref(agent.threadId), { replace: true, scroll: false })
  }, [agent.threadId, route.page, route.id, signedIn])

  const links = navFor(mcpOn)
  const paletteLinks = [...links, ...footerLinks(false, mcpOn)]
  const active = navLabelFor(route.page)
  const user = account.me ? { name: account.me.email, initial: account.me.email.slice(0, 1).toUpperCase(), note: account.me.tier === 'member' ? '已绑定 QQ' : '邮箱账号' } : undefined
  const loginHref = loginHrefFor(location.pathname, location.search)
  const showLogin = account.state === 'out' && route.page !== 'login'
  const inbox = route.page === 'qa' && !closed
  // The Q&A inbox fills the viewport and scrolls its list inside; an open Q&A below lg is one column and the page scrolls (#822).
  const height = !inbox ? 'min-h-svh' : route.id ? 'min-h-svh lg:h-svh' : 'h-svh'

  const ssr = ssrBodyFor(location.pathname + location.search)
  const loading = <div role="status" aria-label="加载中" className="flex flex-col gap-6"><Skeleton className="h-12 w-60 rounded-xl" /><Skeleton className="h-80 rounded-[28px]" /></div>
  // #1188: /mcp exists only where MCP is on (meta's mcpEnabled); until meta answers, the Worker's article (or a skeleton) stays.
  const mcpView = route.page === 'mcp' ? mcpPageView(meta) : undefined
  const page = closed ? <StateView kind="unavailable" title="答案正在整理中" description="内容会在审核完成后开放。" />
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
    : route.page === 'workspace' ? loading
    : route.page === 'profile' ? <ProfilePage />
    : route.page === 'updates' ? <UpdatesPage releases={releases} />
    : route.page === 'weekly' ? <WeeklyPage week={route.id} />
    : route.page === 'ideas' ? <IdeasPage />
    : route.page === 'unsubscribe' ? <UnsubscribePage />
    : mcpView === 'page' ? <McpPage />
    : mcpView === 'pending' ? (ssr ? <div dangerouslySetInnerHTML={{ __html: ssr }} /> : loading)
    : <NotFoundPage />
  const content = (
    // #1522: a page chunk that fails to load keeps the server-rendered body and offers a retry, instead of unmounting the whole site.
    <ChunkErrorBoundary resetKey={key} keep={ssr ? <div dangerouslySetInnerHTML={{ __html: ssr }} /> : undefined}>
      <Suspense fallback={loading}>{page}</Suspense>
    </ChunkErrorBoundary>
  )
  const selectGroupQuestion = (q: MyQuestion) => {
    setGroupQuestion(q)
    if (location.pathname !== '/') navigate('/')
  }
  const main = onHome
    ? (
      <main id="main" tabIndex={-1} className="flex h-[calc(100svh-3.5rem)] min-h-0 flex-col outline-none lg:h-svh">
        {groupQuestion ? (
          <Suspense fallback={<div className="p-6">{loading}</div>}>
            <GroupQuestionView key={groupQuestion.id} question={groupQuestion} agent={agent} onClose={() => setGroupQuestion(null)}
              onWithdrawn={id => { setGroupQuestion(prev => prev?.id === id ? { ...prev, withdrawal: 'pending' } : prev); setGroupRev(r => r + 1) }} />
          </Suspense>
        ) : <AgentPanel agent={agent} signedIn={signedIn} loginHref={loginHref} />}
      </main>
    )
    : (
      <main id="main" tabIndex={-1} key={inbox ? 'qa' : route.page === 'library' ? 'library' : key} className={`page-frame flex flex-col outline-none ${inbox ? 'min-h-0 flex-1 py-6' : 'flex-[1_0_auto] pt-10 pb-20 max-sm:pt-6'}`}>
        {!closed && <ExploreTabs pathname={location.pathname} search={location.search} sections={sections} />}
        {content}
      </main>
    )
  return (
    <AccountContext.Provider value={account}>
    <AgentCtx.Provider value={agent}>
    <McpOn.Provider value={mcpOn}>
    <div className={`flex bg-background text-foreground max-lg:flex-col ${height}`}>
      {/* First Tab on every page (#827). The router would treat #main as a page change, so focus moves here. */}
      <a href="#main" onClick={e => { e.preventDefault(); document.getElementById('main')?.focus() }} className="fixed top-3 left-3 z-[60] -translate-y-24 rounded-xl bg-primary px-4 py-2.5 text-sm font-bold text-primary-foreground no-underline focus:translate-y-0">跳到正文</a>
      <AppSidebar links={links} active={active} pathname={location.pathname} agent={agent} signedIn={signedIn} isMember={account.me?.tier === 'member'} user={user} loginHref={loginHref} showLogin={showLogin} isAdmin={isAdmin} mcp={mcpOn} onSearch={openPalette}
        activeGroupId={groupQuestion?.id} groupRevision={groupRev} onSelectGroup={selectGroupQuestion} onClearGroup={() => setGroupQuestion(null)}
        updates={<UpdatesHint releases={releases} onUpdatesPage={route.page === 'updates'} wide />} />
      <div data-scroll-root className="flex min-h-0 min-w-0 flex-1 flex-col">
        {main}
        {!onHome && !inbox && <SiteFooter isAdmin={isAdmin} mcp={mcpOn} />}
      </div>
      {canvas && <Suspense fallback={null}><CanvasPanel canvas={canvas} onFollowUp={text => agent.ask(text)} /></Suspense>}
      {palette && <Suspense fallback={null}><CommandPalette open={palette} onOpenChange={setPalette} links={paletteLinks} /></Suspense>}
    </div>
    </McpOn.Provider>
    </AgentCtx.Provider>
    </AccountContext.Provider>
  )
}
