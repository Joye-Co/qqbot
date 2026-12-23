import { useState, type ReactNode } from 'react'
import { Bot, Compass, Info, Menu, MessageSquare, PanelLeftClose, PanelLeftOpen, Plug, Search, SquarePen, X, type LucideIcon } from 'lucide-react'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet'
import { Mascot } from '@/components/site/Mascot'
import { hasItems } from '@/api'
import { useResource } from '@/use-resource'
import { footerLinks, type NavLink } from '@/site-nav'
import { agentEntryEvent, navClickEvent, report } from './analytics'
import { usageAdmin } from './is-admin.ts'
import { LoginCtaLink } from './LoginCtaLink'
import { DisplayMenu } from './ui'
import { navigate } from './router'
import { threadHref } from './route'
import { QQ_THREAD, type ThreadList } from './agent'
import type { AgentApi } from './use-agent'

const ICONS: Record<string, LucideIcon> = { '/': Bot, '/entries': Compass, '/mcp': Plug, '/about': Info }
const COLLAPSED = 'qqbot.sidebarCollapsed'
const readCollapsed = () => { try { return localStorage.getItem(COLLAPSED) === '1' } catch { return false } }

export type SidebarUser = { name: string; initial: string; note: string }
type Props = {
  links: NavLink[]; active?: string; agent: AgentApi; signedIn: boolean; user?: SidebarUser; loginHref: string; showLogin: boolean
  isAdmin: boolean; mcp: boolean; onSearch: () => void; updates?: ReactNode
}

/** Start a new conversation from anywhere: back to the empty workspace. */
function newConversation(agent: AgentApi) {
  report(agentEntryEvent('新对话', agent.isAdmin))
  agent.reset()
  navigate('/')
}

/** The reader's conversations, newest first. Signed-out readers have none to list. */
function Threads({ agent, compact, onPick }: { agent: AgentApi; compact: boolean; onPick?: () => void }) {
  const res = useResource<ThreadList>('/api/agent/threads?page=1', { validate: hasItems, revision: agent.activity })
  const items = res.data?.items ?? []
  if (compact) return null
  return (
    <section aria-label="对话" className="flex min-h-0 flex-1 flex-col gap-1">
      <h2 className="px-3 pt-2 pb-1 text-xs font-bold text-muted-foreground">对话</h2>
      <div className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1">
        {!items.length && <p className="px-3 py-2 text-[13px] leading-relaxed text-muted-foreground">{res.loading ? '正在读取…' : '还没有对话。问一个问题就会出现在这里。'}</p>}
        {items.map(t => {
          const on = agent.threadId === t.id
          return (
            <a key={t.id} href={threadHref(t.id)} aria-current={on ? 'page' : undefined} onClick={() => onPick?.()}
              className={`group flex min-h-9 items-center gap-2 rounded-xl px-3 py-1.5 text-sm no-underline ${on ? 'bg-sidebar-accent font-bold text-foreground' : 'text-foreground/85 hover:bg-sidebar-accent/60'}`}>
              <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{t.id === QQ_THREAD ? 'QQ 私聊' : t.title || '未命名对话'}</span>
              {t.unread && <span aria-label="有新回复" className="size-2 shrink-0 rounded-full bg-filo-dot" />}
            </a>
          )
        })}
      </div>
      <a href="/home" className="px-3 py-1.5 text-xs text-muted-foreground no-underline hover:text-foreground" onClick={() => onPick?.()}>我的问答与全部对话 →</a>
    </section>
  )
}

/** One column of the shell: new conversation, the three destinations, the conversations and the account. */
function SidebarBody({ links, active, agent, signedIn, user, loginHref, showLogin, isAdmin, mcp, onSearch, updates, compact = false, onNavigate, onCollapse }: Props & { compact?: boolean; onNavigate?: () => void; onCollapse?: () => void }) {
  const go = (label: string) => { report(navClickEvent(label, onCollapse ? 'sidebar' : 'drawer', usageAdmin())); onNavigate?.() }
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
        <button type="button" onClick={() => { newConversation(agent); onNavigate?.() }} aria-label="新对话" title="新对话"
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
      {signedIn ? <Threads agent={agent} compact={compact} onPick={onNavigate} /> : !compact && <p className="flex-1 px-3 text-[13px] leading-relaxed text-muted-foreground">登录后，你的对话会保存在这里，换设备也能接着问。</p>}
      {compact && <div className="flex-1" />}
      <div className="flex flex-col gap-3 border-t pt-3">
        {updates}
        {!compact && (
          <nav aria-label="更多" className="flex flex-wrap gap-x-3 gap-y-1 px-1 text-xs">
            {footerLinks(isAdmin, mcp).map(l => <a key={l.href} href={l.href} onClick={() => go(l.label)} className="text-muted-foreground no-underline hover:text-foreground">{l.label}</a>)}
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
        <a href="/" className="flex min-w-0 flex-1 items-center gap-2 text-foreground no-underline"><Mascot mood="calm" size={30} /><span className="font-heading text-base">夹夹</span></a>
        <button type="button" onClick={props.onSearch} aria-label="搜索" className="flex size-10 items-center justify-center rounded-xl border bg-card"><Search className="size-[18px]" /></button>
        <button type="button" onClick={() => newConversation(props.agent)} aria-label="新对话" className="flex size-10 items-center justify-center rounded-xl bg-primary text-primary-foreground"><SquarePen className="size-[18px]" /></button>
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
