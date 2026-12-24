import { lazy, Suspense, useState, type ReactNode } from 'react'
import { Bot, Compass, Info, Menu, PanelLeftClose, PanelLeftOpen, Plug, Search, SquarePen, X, type LucideIcon } from 'lucide-react'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet'
import { Mascot } from '@/components/site/Mascot'
import { footerLinks, type NavLink } from '@/site-nav'
import { agentEntryEvent, navClickEvent, report } from './analytics'
import { usageAdmin } from './is-admin.ts'
import { LoginCtaLink } from './LoginCtaLink'
import { DisplayMenu } from './ui'
import { navigate } from './router'
import type { AgentApi } from './use-agent'
import type { MyQuestion } from './workspace'

const SidebarThreads = lazy(() => import('./SidebarThreads'))

const ICONS: Record<string, LucideIcon> = { '/': Bot, '/entries': Compass, '/mcp': Plug, '/about': Info }
const COLLAPSED = 'qqbot.sidebarCollapsed'
const readCollapsed = () => { try { return localStorage.getItem(COLLAPSED) === '1' } catch { return false } }

export type SidebarUser = { name: string; initial: string; note: string }
type Props = {
  links: NavLink[]; active?: string; pathname: string; agent: AgentApi; signedIn: boolean; isMember: boolean; user?: SidebarUser; loginHref: string; showLogin: boolean
  isAdmin: boolean; mcp: boolean; onSearch: () => void; updates?: ReactNode
  activeGroupId?: string; groupRevision: number; onSelectGroup: (q: MyQuestion) => void; onClearGroup: () => void
}

/** Start a new conversation from anywhere: back to the empty workspace. */
function newConversation(agent: AgentApi, onClearGroup: () => void) {
  report(agentEntryEvent('新对话', agent.isAdmin))
  onClearGroup()
  agent.reset()
  navigate('/')
}

/** One column of the shell: new conversation, the three destinations, the conversations and the account. */
function SidebarBody({ links, active, pathname, agent, signedIn, isMember, user, loginHref, showLogin, isAdmin, mcp, onSearch, updates, activeGroupId, groupRevision, onSelectGroup, onClearGroup, compact = false, onNavigate, onCollapse }: Props & { compact?: boolean; onNavigate?: () => void; onCollapse?: () => void }) {
  const go = (label: string) => { report(navClickEvent(label, onCollapse ? 'sidebar' : 'drawer', usageAdmin())); onClearGroup(); onNavigate?.() }
  const item = (on: boolean) => `flex min-h-10 items-center gap-3 rounded-xl text-[15px] no-underline ${compact ? 'justify-center' : 'px-3'} ${on ? 'bg-sidebar-accent font-bold text-foreground' : 'text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground'}`
  return (
    <div className="flex h-full min-h-0 flex-col gap-4 px-3 py-4">
      <div className={`flex items-center gap-2 ${compact ? 'flex-col' : ''}`}>
        <a href="/" onClick={() => go('夹夹')} className="flex min-w-0 flex-1 items-center gap-2.5 px-1 text-foreground no-underline">
          <Mascot mood="calm" size={36} />
          {!compact && <span className="flex min-w-0 flex-col"><span className="font-heading text-lg leading-tight">夹夹</span><span className="truncate text-xs text-muted-foreground">Agent 工程实战工作台</span></span>}
        </a>
        {onCollapse && <button type="button" onClick={onCollapse} aria-label={compact ? '展开侧边栏' : '收起侧边栏'} title={compact ? '展开侧边栏' : '收起侧边栏'} className="flex size-9 shrink-0 items-center justify-center rounded-xl text-muted-foreground hover:bg-sidebar-accent hover:text-foreground">{compact ? <PanelLeftOpen className="size-4" /> : <PanelLeftClose className="size-4" />}</button>}
      </div>
      <div className="flex flex-col gap-2">
        <button type="button" onClick={() => { newConversation(agent, onClearGroup); onNavigate?.() }} aria-label="新对话" title="新对话"
          className={`press flex h-11 items-center gap-2 rounded-xl bg-primary text-[15px] font-bold text-primary-foreground ${compact ? 'justify-center' : 'px-3.5'}`}><SquarePen className="size-4" />{!compact && '新对话'}</button>
        <button type="button" onClick={() => { onSearch(); onNavigate?.() }} aria-label="搜索（快捷键 Ctrl K）" title="搜索"
          className={`flex h-10 items-center gap-2 rounded-xl border bg-card text-sm text-muted-foreground hover:text-foreground ${compact ? 'justify-center' : 'px-3.5'}`}><Search className="size-4" />{!compact && <span className="flex-1 text-left">搜索</span>}</button>
      </div>
      <nav aria-label="主导航" className="flex flex-col gap-1">
        {links.map(link => {
          const Icon = ICONS[link.href] ?? Compass, on = link.label === active
          return <a key={link.href} href={link.href} aria-current={on ? 'page' : undefined} title={compact ? link.label : undefined} onClick={() => go(link.label)} className={item(on)}><Icon className="size-[18px] shrink-0" />{compact ? <span className="sr-only">{link.label}</span> : link.label}</a>
        })}
      </nav>
      {signedIn && !compact
        ? <Suspense fallback={<div className="min-h-0 flex-1 px-3 pt-2 text-[13px] text-muted-foreground">正在读取…</div>}><SidebarThreads agent={agent} isMember={isMember} activeGroupId={activeGroupId} groupRevision={groupRevision} onSelectGroup={onSelectGroup} onSelectThread={onClearGroup} onPick={onNavigate} /></Suspense>
        : !compact && <p className="flex-1 px-3 text-[13px] leading-relaxed text-muted-foreground">登录后，你的对话会保存在这里，换设备也能接着问。</p>}
      {compact && <div className="flex-1" />}
      <div className="flex flex-col gap-3 border-t pt-3">
        {updates}
        {!compact && (
          <nav aria-label="更多" className="flex flex-wrap gap-x-3 gap-y-1 px-1 text-xs">
            {footerLinks(isAdmin, mcp).map(l => {
              const on = pathname === l.href || pathname === `${l.href}/`
              return <a key={l.href} href={l.href} aria-current={on ? 'page' : undefined} onClick={() => go(l.label)} className={`no-underline ${on ? 'font-bold text-foreground' : 'text-muted-foreground hover:text-foreground'}`}>{l.label}</a>
            })}
          </nav>
        )}
        <div className={`flex items-center gap-2 ${compact ? 'flex-col' : ''}`}>
          {user ? <a href="/account" title={`${user.name} · ${user.note}`} aria-label={`账号设置：${user.name}`} onClick={() => onNavigate?.()} className="flex min-w-0 flex-1 items-center gap-2.5 text-foreground no-underline">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-secondary text-sm font-bold">{user.initial}</span>
            {!compact && <span className="flex min-w-0 flex-col"><span className="truncate text-[13px]">{user.name}</span><span className="text-[11px] text-muted-foreground">{user.note}</span></span>}
          </a> : showLogin ? <LoginCtaLink source="header" href={loginHref} className={`press flex h-10 flex-1 items-center justify-center rounded-xl border bg-card text-sm font-bold text-foreground no-underline ${compact ? 'w-10 flex-none' : ''}`}>登录</LoginCtaLink> : <span className="flex-1" />}
          <DisplayMenu compact />
        </div>
      </div>
    </div>
  )
}

/** Desktop: a persistent sidebar that folds to an icon rail. Phones and tablets: a top bar and the same sidebar as a drawer. */
export function AppSidebar(props: Props) {
  const [collapsed, setCollapsed] = useState(readCollapsed)
  const [open, setOpen] = useState(false)
  const toggle = () => setCollapsed(c => { try { localStorage.setItem(COLLAPSED, c ? '0' : '1') } catch { /* storage blocked */ } return !c })
  return (
    <>
      <aside aria-label="侧边栏" data-collapsed={collapsed ? '' : undefined}
        className={`sticky top-0 hidden h-svh shrink-0 border-r bg-sidebar transition-[width] duration-300 ease-drawer lg:block ${collapsed ? 'w-[4.5rem]' : 'w-68'}`}>
        <SidebarBody {...props} compact={collapsed} onCollapse={toggle} />
      </aside>
      <header className="sticky top-0 z-40 flex h-14 shrink-0 items-center gap-2 border-b bg-background/95 px-3 backdrop-blur lg:hidden">
        <button type="button" onClick={() => setOpen(true)} aria-label="打开侧边栏" className="flex size-10 items-center justify-center rounded-xl border bg-card"><Menu className="size-[18px]" /></button>
        <a href="/" onClick={() => props.onClearGroup()} className="flex min-w-0 flex-1 items-center gap-2 text-foreground no-underline"><Mascot mood="calm" size={30} /><span className="font-heading text-base">夹夹</span></a>
        <button type="button" onClick={props.onSearch} aria-label="搜索" className="flex size-10 items-center justify-center rounded-xl border bg-card"><Search className="size-[18px]" /></button>
        <button type="button" onClick={() => newConversation(props.agent, props.onClearGroup)} aria-label="新对话" className="flex size-10 items-center justify-center rounded-xl bg-primary text-primary-foreground"><SquarePen className="size-[18px]" /></button>
      </header>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="left" showCloseButton={false} className="w-[min(20rem,calc(100vw-2.5rem))] gap-0 bg-sidebar p-0 duration-300 ease-drawer">
          <SheetTitle className="sr-only">侧边栏</SheetTitle>
          <SheetDescription className="sr-only">新对话、知识库和你的对话</SheetDescription>
          <button type="button" onClick={() => setOpen(false)} aria-label="关闭侧边栏" className="absolute top-4 right-3 z-10 flex size-9 items-center justify-center rounded-xl text-foreground hover:bg-sidebar-accent"><X className="size-[18px]" /></button>
          <SidebarBody {...props} onNavigate={() => setOpen(false)} />
        </SheetContent>
      </Sheet>
    </>
  )
}
