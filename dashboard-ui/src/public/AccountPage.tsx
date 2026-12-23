import { useEffect, useState } from 'react'
import { Check, ChevronDown, Lock, LogOut, Monitor, Moon, Sun, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Skeleton } from '@/components/ui/skeleton'
import { useTheme } from '@/theme'
import { navigate } from './router'
import { hasItems } from '@/api'
import { useResource } from '@/use-resource'
import { accountChanged, authPost, BINDING_OPEN, useAccount, useBindingHistory, useQqBinding } from './use-account'
import { bindingEventLabel } from './account'
import { useAgent } from './use-agent'
import { canDelete, type ThreadList } from './agent'
import { beijingTime } from './present'
import { AttributionCard } from './AttributionCard'
import { LevelCard } from './LevelCard'
import { BIND_NOTE, BIND_PERKS, bindPerksLine } from './bind-perks'
import { MailSettingsCard } from './MailSettings'
import { McpClientsCard } from './McpClientsCard'
import { McpKeysCard } from './McpKeys'
import { McpPrivacyNote } from './McpPrivacyNote'
import { MyQuestionsCard } from './MyQuestionsCard'
import { ProfileSummary } from './ProfileSummary'

/** Account settings (#225): login email, QQ binding and its records, attribution and level (#823), appearance, web conversations and sign-out. */
export function AccountPage() {
  const { state, me } = useAccount()
  const [busy, setBusy] = useState(false)
  useEffect(() => { if (state === 'out' || state === 'off') navigate(`/login?${new URLSearchParams({ next: '/account' })}`, { replace: true }) }, [state])
  const out = async (all: boolean) => {
    setBusy(true)
    const r = await authPost(all ? 'logout-all' : 'logout')
    setBusy(false)
    if (r.status !== 200) { toast.error(r.error ?? '退出失败，请稍后再试'); return }
    accountChanged()
    toast.success(all ? '已退出所有设备' : '已退出登录')
    navigate('/', { replace: true })
  }
  if (!me) return <div className="mx-auto flex w-full max-w-220 flex-col gap-5"><Skeleton className="h-12 w-48 rounded-xl" /><Skeleton className="h-28 rounded-[22px]" /><Skeleton className="h-60 rounded-[22px]" /></div>
  const card = 'flex flex-col gap-4 rounded-[22px] border bg-card px-7 py-6'
  return (
    <div className="mx-auto flex w-full max-w-220 flex-col gap-6">
      <h1 className="font-heading text-[38px] leading-tight">账号设置</h1>

      <section className={`${card} sm:flex-row sm:items-center sm:justify-between`}>
        <div className="flex flex-col gap-1">
          <span className="text-sm text-muted-foreground">登录邮箱</span>
          <span className="flex flex-wrap items-center gap-2.5"><span className="text-[17px] font-bold">{me.email}</span><span className="rounded-full bg-secondary px-2.5 py-0.5 text-xs font-bold">{me.tier === 'member' ? '已绑定 QQ' : '邮箱账号'}</span></span>
        </div>
        <span className="text-[13px] text-muted-foreground">邮箱用来登录，也只发你开启的邮件，不会公开。</span>
      </section>

      <QqSection className={card} />

      <ProfileSummary />

      <MyQuestionsCard member={me.tier === 'member'} className={card} />

      <MailSettingsCard />

      <McpKeysCard />
      <McpClientsCard className={card} />
      <McpPrivacyNote className={card} />

      <div id="contributor" className="flex scroll-mt-24 flex-col gap-6 empty:hidden">
        <AttributionCard />
        <LevelCard />
      </div>

      <Appearance className={card} />

      <WebThreads className={`${card} sm:flex-row sm:items-center sm:justify-between`} />

      <section className={`${card} sm:flex-row sm:items-center sm:justify-between`}>
        <div className="flex flex-col gap-1">
          <span className="text-base font-bold">登录状态</span>
          <span className="text-sm text-muted-foreground">在别的设备上忘了退出，可以一次全部退出。</span>
        </div>
        <span className="flex flex-wrap gap-2.5">
          <button type="button" disabled={busy} onClick={() => void out(true)} className="h-11 rounded-xl border px-4.5 text-sm hover:border-foreground/30 disabled:opacity-60">退出所有设备</button>
          <button type="button" disabled={busy} onClick={() => void out(false)} className="flex h-11 items-center gap-2 rounded-xl bg-primary px-4.5 text-sm font-bold text-primary-foreground disabled:opacity-60"><LogOut className="size-4" />退出登录</button>
        </span>
      </section>
    </div>
  )
}

/** The QQ binding (#213): not bound → how to bind; bound → since when, whether still in the group, unbind. */
function QqSection({ className }: { className: string }) {
  const binding = useQqBinding(true)
  const [busy, setBusy] = useState(false), [asking, setAsking] = useState(false)
  const b = binding.data
  const unbind = async () => {
    setBusy(true)
    const r = await authPost('qq/unbind')
    setBusy(false); setAsking(false)
    if (r.status === 200) { accountChanged(); toast.success('已解除绑定') } else toast.error(r.error ?? '解除绑定失败，请稍后再试')
  }
  const status = !b ? '…' : !b.bound ? '还没绑定' : b.inGroup ? '已绑定 · 群成员已核对' : '已绑定 · 暂时不在群内'
  return (
    <section id="bind" className={className}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-1">
          <span className="text-sm text-muted-foreground">QQ 绑定</span>
          <span className="flex flex-wrap items-center gap-2.5"><span className="text-[17px] font-bold">{status}</span>{b?.bound && <span className="font-mono text-xs text-muted-foreground">绑定于 {beijingTime(b.boundAt)}</span>}</span>
          {b?.bound && b.checkedAt && <span className="text-[13px] text-muted-foreground">群成员身份核对于 {beijingTime(b.checkedAt)}</span>}
        </div>
        {b?.bound ? (asking
          ? <span className="flex flex-wrap items-center gap-2 text-sm"><span className="text-muted-foreground">解除后回到邮箱账号，现有的 MCP key 和已授权的应用会全部失效，确定吗？</span><button type="button" disabled={busy} onClick={() => void unbind()} className="h-10 rounded-xl border border-coral-ink/40 px-4 font-bold text-coral-ink">解除</button><button type="button" onClick={() => setAsking(false)} className="h-10 rounded-xl border px-4">取消</button></span>
          : <button type="button" onClick={() => setAsking(true)} className="h-11 rounded-xl border border-coral-ink/40 px-4.5 text-sm font-bold text-coral-ink">解除绑定</button>)
          : BINDING_OPEN ? <a href="/account/bind" className="press flex h-11 items-center rounded-xl bg-primary px-4.5 text-sm font-bold text-primary-foreground no-underline">绑定 QQ</a>
          : <button type="button" disabled className="flex h-11 items-center gap-2 rounded-xl border border-dashed px-4.5 text-sm text-muted-foreground"><Lock className="size-4" />即将开放</button>}
      </div>
      {b?.bound ? (
        <p className="border-t pt-4 text-sm leading-relaxed text-muted-foreground">{b.inGroup ? `你现在是群友身份：${bindPerksLine()}。` : '没有查到你在群里，所以暂时按邮箱账号处理：昵称显示为化名。回到群里后，下次登录会重新核对。'}</p>
      ) : (
        <div className="grid gap-x-6 gap-y-3 border-t pt-4" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(280px, 100%), 1fr))' }}>
          {BIND_PERKS.map(([title, text]) => (
            <div key={title} className="flex gap-3">
              <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-sky-soft"><Check className="size-3.5" /></span>
              <span className="flex flex-col gap-0.5"><span className="text-[15px] font-bold">{title}</span><span className="text-sm leading-relaxed text-muted-foreground">{text}</span></span>
            </div>
          ))}
        </div>
      )}
      <p className="text-[13px] leading-relaxed text-muted-foreground">{BIND_NOTE}只有还在群里的群友能绑定；不绑定也能在网页上问夹夹。</p>
      <BindingHistory />
    </section>
  )
}

/** 绑定记录 (#225): bound, unbound and "no longer in the group", newest first. Loaded when opened. */
function BindingHistory() {
  const [open, setOpen] = useState(false)
  const history = useBindingHistory(open)
  const items = history.data?.items
  return (
    <details className="group border-t pt-4" onToggle={e => setOpen(e.currentTarget.open)}>
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-sm font-bold [&::-webkit-details-marker]:hidden">绑定记录<ChevronDown className="size-4 text-muted-foreground transition-transform group-open:rotate-180" /></summary>
      <div className="mt-3 text-sm">
        {history.error ? <p className="text-muted-foreground">绑定记录没有加载出来，稍后再试。</p>
          : !items ? <Skeleton className="h-16 rounded-xl" />
          : items.length ? (
            <ol className="flex flex-col">
              {items.map((e, i) => (
                <li key={`${e.at}-${i}`} className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b py-2.5 last:border-b-0">
                  <span className="font-mono text-xs text-muted-foreground">{beijingTime(e.at)}</span><span>{bindingEventLabel(e.type)}</span>
                </li>
              ))}
            </ol>
          ) : <p className="text-muted-foreground">还没有绑定记录。</p>}
        <p className="mt-2 text-[13px] text-muted-foreground">记录里不保存 QQ 号。</p>
      </div>
    </details>
  )
}

/** 删除网页对话 (#225): every web conversation with 夹夹 and its memory. The QQ private chat is QQ's and stays. */
function WebThreads({ className }: { className: string }) {
  const agent = useAgent()
  const threads = useResource<ThreadList>(agent?.available ? '/api/agent/threads?page=1' : null, { validate: hasItems, revision: agent?.activity ?? 0 })
  const [busy, setBusy] = useState(false), [asking, setAsking] = useState(false)
  if (!agent?.available || threads.error || !threads.data) return null
  const count = threads.data.webTotal ?? threads.data.items.filter(t => canDelete(t.id)).length
  const remove = async () => {
    setBusy(true)
    const r = await agent.remove()
    setBusy(false); setAsking(false)
    if (r.ok) toast.success(r.deleted ? `已删除 ${r.deleted} 个网页对话` : '没有网页对话需要删除'); else toast.error(r.error)
  }
  return (
    <section className={className}>
      <div className="flex flex-col gap-1">
        <span className="text-base font-bold">网页对话</span>
        <span className="text-sm text-muted-foreground">{count ? `你在网页上和夹夹有 ${count} 个对话。` : '还没有网页对话。'}删除后夹夹不再记得这些内容；QQ 私聊不受影响。</span>
      </div>
      {asking
        ? <span className="flex flex-wrap items-center gap-2 text-sm"><span className="text-muted-foreground">删除全部 {count} 个对话，不能恢复，确定吗？</span><button type="button" disabled={busy} onClick={() => void remove()} className="h-10 rounded-xl border border-coral-ink/40 px-4 font-bold text-coral-ink">删除</button><button type="button" onClick={() => setAsking(false)} className="h-10 rounded-xl border px-4">取消</button></span>
        : <button type="button" disabled={!count} onClick={() => setAsking(true)} className="flex h-11 shrink-0 items-center gap-2 rounded-xl border border-coral-ink/40 px-4.5 text-sm font-bold text-coral-ink disabled:border-border disabled:text-muted-foreground disabled:opacity-60"><Trash2 className="size-4" />删除全部网页对话</button>}
    </section>
  )
}

function Appearance({ className }: { className: string }) {
  const { theme, setTheme } = useTheme()
  const option = (on: boolean) => `flex h-11 items-center gap-2 rounded-xl border px-4 text-[15px] ${on ? 'border-primary bg-primary text-primary-foreground' : 'hover:border-foreground/30'}`
  return (
    <section className={className}>
      <span className="text-base font-bold">外观</span>
      <div className="flex flex-wrap items-center gap-x-8 gap-y-3">
        <div role="radiogroup" aria-label="主题" className="flex flex-wrap gap-2">
          {([['light', '浅色', Sun], ['dark', '深色', Moon], ['system', '跟随系统', Monitor]] as const).map(([value, label, Icon]) => (
            <button key={value} type="button" role="radio" aria-checked={theme === value} onClick={() => setTheme(value)} className={option(theme === value)}><Icon className="size-4" />{label}</button>
          ))}
        </div>
      </div>
    </section>
  )
}
