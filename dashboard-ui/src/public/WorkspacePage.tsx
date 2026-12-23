import { useEffect, useRef, useState } from 'react'
import { ChevronDown, Lock, MessageSquare, Newspaper, SquarePen, Trash2, Undo2 } from 'lucide-react'
import { toast } from 'sonner'
import { Skeleton } from '@/components/ui/skeleton'
import { Mascot } from '@/components/site/Mascot'
import { TypeChip } from '@/components/site/EntryCard'
import { SafeText } from '@/components/site/SafeText'
import { api, hasItems, isObject } from '@/api'
import { useResource } from '@/use-resource'
import { typeLabel } from '@/site-presets'
import type { PublicEntry } from '@/types'
import { entryHref, reportHref } from './route'
import { navigate } from './router'
import { beijingDay } from './entries'
import { beijingTime, excerpt, reportHeading } from './present'
import { Loaded, SectionHead } from './ui'
import { BINDING_OPEN, useAccount, useQqBinding } from './use-account'
import { useAgent } from './use-agent'
import { agentOffersRetry, canDelete, originLabel, QQ_THREAD, readOnlyThread, type ThreadList, type ThreadSummary } from './agent'
import { agentEntryEvent, report, type AnalyticsEvent, type OnboardingStepName } from './analytics'
import { OnboardingCard } from './OnboardingCard'
import { ContributorSummary } from './ContributorSummary'
import { BIND_NOTE, BIND_PERKS, bindPerksLine } from './bind-perks'
import { MailSettingsCard } from './MailSettings'
import { ProfileSummary } from './ProfilePage'
import { advanceOnboarding, bindBannerHidden, closeOnboarding, dismissBindBanner, hasPendingOnboarding, isAccountId, onboardingActive, syncOnboarding, type OnboardingProgress } from './onboarding'
import { canWithdraw, followUpTarget, myQuestionsNote, noQuestionsYet, questionHref, questionsUrl, sourceFilters, sourceLabel, statusOf, updatesNote, withdrawalLabel, type MyQuestion, type MyQuestions, type QuestionSource, type Updates, type Withdrawal } from './workspace'

/** The signed-in home (#226) on the workspace API (#221): the reader's conversations with 夹夹, what
 * changed since the last visit (the server keeps the mark, so it follows the reader across devices)
 * and "我的问答" across the group, QQ private chat and the web. Only personal content, with one
 * bind prompt per page (#899). */
export function WorkspacePage() {
  const { state, me } = useAccount()
  useEffect(() => { if (state === 'out' || state === 'off') navigate(`/login?${new URLSearchParams({ next: '/home' })}`, { replace: true }) }, [state])
  const id = isAccountId(me?.id) ? me.id : ''
  const [progress, setProgress] = useState<OnboardingProgress | null>(null)
  const [settled, setSettled] = useState(false)
  const [bannerTick, setBannerTick] = useState(0)
  const boundHint = me?.tier === 'member'
  const binding = useQqBinding(!!id && (hasPendingOnboarding(id) || onboardingActive(progress)))
  const bound = boundHint || binding.data?.bound === true
  const active = onboardingActive(progress)
  // 「上次来之后」 stays hidden for the whole checklist, and is not marked seen until the card is gone.
  // A new account is the only one that enters.
  useEffect(() => {
    if (!me) return
    if (!id) { setProgress(null); setSettled(true); return }
    const result = syncOnboarding(id, { isAdmin: me.isAdmin, alreadyBound: bound })
    for (const event of result.events) report(event)
    setProgress(result.progress)
    setSettled(true)
  }, [me, id, bound])
  const updates = useResource<Updates>(me ? '/api/workspace/updates' : null, { validate: isObject })
  const marked = useRef(false)
  useEffect(() => {
    if (!settled || active || !updates.data || marked.current) return
    marked.current = true
    void fetch('/api/workspace/seen', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {})
  }, [settled, active, updates.data])
  const agent = useAgent()
  const apply = (result: { progress: OnboardingProgress | null; events: AnalyticsEvent[] }) => {
    for (const event of result.events) report(event)
    setProgress(result.progress)
  }
  const onStep = (step: OnboardingStepName, action: 'complete' | 'skip') => { if (id) apply(advanceOnboarding(id, step, action, me?.isAdmin)) }
  // Binding is offered once per page: the checklist's step 3 while the card is up, the banner after.
  const bannerHidden = !!id && bannerTick >= 0 && bindBannerHidden(id)
  const bindBanner = !active && !bound && !bannerHidden
  const later = () => {
    if (!id) return
    apply(dismissBindBanner(id, me?.isAdmin))
    setBannerTick(tick => tick + 1)
  }
  if (!me || !settled) return <div className="flex flex-col gap-6"><Skeleton className="h-12 w-60 rounded-xl" /><Skeleton className="h-36 rounded-[24px]" /><Skeleton className="h-72 rounded-[22px]" /></div>
  return (
    <div className="flex flex-col gap-10">
      {active && progress && (
        <OnboardingCard progress={progress} onSkip={step => onStep(step, 'skip')} onClose={() => apply(closeOnboarding(id, me.isAdmin))} onAsk={() => { agent?.ask(''); onStep('first_question', 'complete') }} />
      )}
      <div className="flex flex-col gap-2">
        <h1 className="font-heading text-[38px] leading-tight">{active ? '欢迎' : '欢迎回来'}</h1>
        <p className="text-base text-muted-foreground">{me.email} · {me.tier === 'member' ? '已绑定 QQ' : '邮箱账号'}</p>
      </div>

      <Inbox />

      {!active && !updates.error && <Since res={updates} />}
      <MyQuestionsSection member={me.tier === 'member'} />
      {/* 我的画像 (#1167): one line under the questions it comes from, only once the interface answers. */}
      <ProfileSummary />

      {me.tier === 'member' ? (
        <section className="flex flex-wrap items-center gap-x-7 gap-y-5 rounded-[24px] bg-sky-soft px-8 py-7">
          <Mascot mood="celebrate" size={88} />
          <div className="flex flex-[1_1_420px] flex-col gap-2">
            <span className="font-heading text-[22px]">你是群友身份</span>
            <span className="text-[15px] leading-relaxed text-muted-foreground">QQ 已绑定、确认在群里：{bindPerksLine()}。</span>
          </div>
          <a href="/account#bind" className="flex h-12 items-center rounded-2xl border bg-card px-6 text-[15px] font-bold text-foreground no-underline">查看绑定</a>
        </section>
      ) : bindBanner && (
        <section className="flex flex-wrap items-center gap-x-7 gap-y-5 rounded-[24px] bg-secondary px-8 py-7">
          <Mascot mood="curious" size={88} />
          <div className="flex flex-[1_1_420px] flex-col gap-2">
            <span className="font-heading text-[22px]">绑定 QQ，多三件事</span>
            <span className="text-[15px] leading-relaxed text-muted-foreground">{bindPerksLine()}。{BIND_NOTE}</span>
          </div>
          {BINDING_OPEN
            ? <a href="/account/bind" className="press flex h-12 items-center rounded-2xl bg-primary px-6 text-[15px] font-bold text-primary-foreground no-underline">去绑定 QQ</a>
            : <a href="/account#bind" className="flex h-12 items-center gap-2 rounded-2xl border border-dashed border-foreground/30 px-6 text-[15px] text-muted-foreground no-underline"><Lock className="size-4" />绑定即将开放</a>}
          <button type="button" onClick={later} className="flex h-12 items-center rounded-2xl px-4 text-[15px] font-bold text-muted-foreground">稍后再说</button>
        </section>
      )}

      {/* Attribution and level settings are on /account; the workspace keeps one summary line (#823). */}
      <ContributorSummary />
      <MailSettingsCard />
    </div>
  )
}

/** New and updated entries since the last visit, newest first, and the latest weekly report. */
function Since({ res }: { res: Parameters<typeof Loaded>[0]['res'] & { data?: Updates } }) {
  const u = res.data
  const rows = u ? [...u.newEntries.map(e => ({ e, label: '新' })), ...u.updatedEntries.map(e => ({ e, label: '更新' }))].sort((a, b) => b.e.updatedAt.localeCompare(a.e.updatedAt)).slice(0, 8) : []
  const note = u ? `${beijingDay(u.since).slice(5)} 以后${updatesNote(u) ? `：${updatesNote(u)}` : ''}` : ''
  return (
    <section className="flex flex-col gap-4">
      <SectionHead title="上次来之后" note={note} link={{ href: '/entries', label: '看全部答案' }} />
      <Loaded res={res} skeleton={2}>
        {rows.length ? (
          <div className="flex flex-col rounded-[22px] border bg-card px-7 py-1">
            {rows.map(({ e, label }) => <ChangedEntry key={e.id} entry={e} label={label} />)}
          </div>
        ) : <p className="rounded-[22px] border border-dashed px-7 py-6 text-sm text-muted-foreground">上次来之后还没有新的答案。</p>}
        {u?.latestWeekly && (
          <a href={reportHref(u.latestWeekly.id, u.latestWeekly.publicId)} className="flex items-center gap-3 rounded-[18px] bg-secondary px-6 py-4 text-foreground no-underline">
            <Newspaper className="size-5 shrink-0" /><span className="text-[15px] font-bold">最新一期：{reportHeading(u.latestWeekly)}</span><span className="ml-auto text-sm text-muted-foreground">看周报 →</span>
          </a>
        )}
      </Loaded>
    </section>
  )
}

function ChangedEntry({ entry: e, label }: { entry: PublicEntry; label: string }) {
  return (
    <a href={entryHref(e.id, e.path)} className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-b py-4 text-foreground no-underline last:border-b-0">
      <span className={`rounded-full px-2 py-0.5 text-xs font-bold ${label === '新' ? 'bg-coral-soft text-coral-ink' : 'bg-sky-soft'}`}>{label}</span>
      <TypeChip type={e.type} label={typeLabel(e.type)} />
      <span className="min-w-0 flex-[1_1_360px] text-base font-medium">{e.title}</span>
      <span className="font-mono text-xs text-muted-foreground">{beijingTime(e.updatedAt)}</span>
    </a>
  )
}

/** 我的问答 (#226): members' questions in the group with whether they became public or an entry, and
 * their private and web conversations, which only they can see. Filters by source once there is more
 * than one; pages load on demand. */
function MyQuestionsSection({ member }: { member: boolean }) {
  const [pages, setPages] = useState(1), [source, setSource] = useState<QuestionSource | ''>('')
  // Refreshed with the side chat's activity, so a new answer shows up and a deleted conversation goes (#225).
  const agent = useAgent(), activity = agent?.activity ?? 0, qqOff = !!agent?.qqPrivateOff
  const first = useResource<MyQuestions>(questionsUrl(1, source), { validate: hasItems, keep: true, revision: activity })
  if (first.error) return null
  const total = first.data?.total ?? 0, size = first.data?.pageSize ?? 20, filters = sourceFilters(first.data?.sources)
  const all = filters[0]?.count ?? total
  const note = member ? myQuestionsNote(all, qqOff) : `绑定 QQ 后，${BIND_PERKS[1][0]}，${BIND_PERKS[1][1]}`
  return (
    <section className="flex flex-col gap-4">
      <SectionHead title="我的问答" note={note} />
      {filters.length > 0 && (
        <div aria-label="按来源筛选" className="flex flex-wrap gap-1.5">
          {filters.map(f => <button key={f.key} type="button" aria-pressed={source === f.key} onClick={() => { setSource(f.key); setPages(1) }} className={`flex h-8.5 items-center gap-1.5 rounded-full border px-3 text-[13px] ${source === f.key ? 'border-primary bg-primary text-primary-foreground' : 'bg-card text-foreground hover:border-foreground/30'}`}>{f.label}<span className="font-mono text-xs opacity-70">{f.count}</span></button>)}
        </div>
      )}
      <Loaded res={first} skeleton={2}>
        {first.data?.items.length ? (
          <div className="flex flex-col rounded-[22px] border bg-card px-7 py-1">
            {first.data.items.map(q => <QuestionRow key={q.id} q={q} />)}
            {Array.from({ length: pages - 1 }, (_, i) => <MoreQuestions key={`${source}-${i + 2}`} page={i + 2} source={source} />)}
          </div>
        ) : (
          <p className="rounded-[22px] border border-dashed px-7 py-6 text-sm leading-relaxed text-muted-foreground">
            {member ? noQuestionsYet(qqOff) : <>还没有绑定 QQ。{BINDING_OPEN && <a href="/account/bind" className="text-link">去绑定</a>}</>}
          </p>
        )}
        {total > pages * size && (
          <button type="button" onClick={() => setPages(p => p + 1)} className="flex h-10 items-center gap-1.5 self-center rounded-xl border bg-card px-4 text-sm"><ChevronDown className="size-4" />再看 {Math.min(size, total - pages * size)} 个</button>
        )}
      </Loaded>
    </section>
  )
}

function MoreQuestions({ page, source }: { page: number; source: QuestionSource | '' }) {
  const activity = useAgent()?.activity ?? 0
  const res = useResource<MyQuestions>(questionsUrl(page, source), { validate: hasItems, revision: activity })
  return <>{res.data?.items.map(q => <QuestionRow key={q.id} q={q} />)}</>
}

/** A group question opens its entry or public Q&A; a private one expands to show 夹夹's answer.
 * A public group question can be withdrawn on request (#228). */
function QuestionRow({ q }: { q: MyQuestion }) {
  const status = statusOf(q.status), href = questionHref(q, location.origin)
  const [withdrawal, setWithdrawal] = useState<Withdrawal | undefined>(q.withdrawal)
  const head = (
    <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[13px] text-muted-foreground">
      <span>{sourceLabel(q)}</span><span>·</span><span>{beijingTime(q.t)}</span>
      <span className={`rounded-full px-2 py-0.5 text-xs font-bold ${status.tone}`}>{status.label}</span>
      {withdrawalLabel(withdrawal) && <span className="rounded-full bg-coral-soft px-2 py-0.5 text-xs font-bold text-coral-ink">{withdrawalLabel(withdrawal)}</span>}
    </span>
  )
  const text = <span className="text-base font-medium [overflow-wrap:anywhere]">{excerpt(q.question, 120)}</span>
  if (href && canWithdraw({ ...q, withdrawal })) return (
    <div className="flex flex-col gap-1.5 border-b py-4 last:border-b-0">
      <a href={href} className="flex flex-col gap-1.5 text-foreground no-underline">{head}{text}</a>
      <WithdrawRequest id={q.id} onDone={() => setWithdrawal('pending')} />
    </div>
  )
  if (href) return <a href={href} className="flex flex-col gap-1.5 border-b py-4 text-foreground no-underline last:border-b-0">{head}{text}</a>
  // Private conversations (and group questions not public yet) continue in the side chat (#245).
  return (
    <div className="flex flex-col gap-1.5 border-b py-4 last:border-b-0">
      <div className="flex items-start gap-3">{head}<FollowUp q={q} /></div>
      {q.answer ? (
        <details className="group">
          <summary className="flex cursor-pointer list-none items-start gap-2 [&::-webkit-details-marker]:hidden">
            {text}<ChevronDown className="mt-1 size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180" />
          </summary>
          <div className="prose-roomy mt-3 rounded-[4px_18px_18px_18px] bg-sky-soft px-5 py-4"><SafeText text={q.answer} /></div>
        </details>
      ) : text}
    </div>
  )
}

/** "申请撤回": confirmed inline, with an optional reason; an admin then takes it off the public site. */
function WithdrawRequest({ id, onDone }: { id: string; onDone: () => void }) {
  const [open, setOpen] = useState(false), [reason, setReason] = useState(''), [busy, setBusy] = useState(false)
  const send = async () => {
    setBusy(true)
    try { await api('/api/workspace/withdraw', { questionId: id, ...(reason.trim() ? { reason: reason.trim() } : {}) }); toast.success('已申请撤回，管理员处理后会从公开页面撤下'); onDone() }
    catch (e) { toast.error(e instanceof Error ? e.message : '申请没有发出去，请稍后再试') } finally { setBusy(false) }
  }
  if (!open) return <button type="button" onClick={() => setOpen(true)} className="flex h-8 items-center gap-1.5 self-start rounded-full border bg-card px-3 text-[13px] text-muted-foreground hover:border-foreground/30"><Undo2 className="size-3.5" />申请撤回</button>
  return (
    <div className="flex flex-col gap-2.5 rounded-2xl bg-secondary px-4 py-3.5">
      <span className="text-sm leading-relaxed">撤回后这段原始讨论会从公开页面撤下，用到它的答案也会下线。管理员确认后生效。</span>
      <input value={reason} maxLength={200} onChange={ev => setReason(ev.target.value)} placeholder="理由（可不填）" aria-label="撤回理由" className="h-10 rounded-xl border bg-card px-3 text-sm outline-none focus:border-primary pointer-coarse:text-base" />
      <span className="flex gap-2">
        <button type="button" disabled={busy} onClick={() => void send()} className="flex h-9 items-center rounded-xl bg-primary px-4 text-sm font-bold text-primary-foreground disabled:opacity-60">确认申请</button>
        <button type="button" disabled={busy} onClick={() => setOpen(false)} className="flex h-9 items-center rounded-xl border bg-card px-4 text-sm">算了</button>
      </span>
    </div>
  )
}

function FollowUp({ q }: { q: MyQuestion }) {
  const agent = useAgent()
  if (!agent?.available) return null
  return (
    <button type="button" onClick={() => { report(agentEntryEvent('接着问', agent.isAdmin)); const to = followUpTarget(q, agent.qqPrivateOff); if ('thread' in to) void agent.openThread(to.thread); else agent.ask(to.prompt) }} className="ml-auto flex h-8 shrink-0 items-center gap-1.5 rounded-full border bg-card px-3 text-[13px] font-bold hover:border-filo-sky">
      <MessageSquare className="size-3.5" />接着问
    </button>
  )
}

/** Agent Inbox (#245, #296): the reader's conversations with 夹夹, newest first, unread ones marked.
 * A conversation opens in the side panel, so the list stays here while reading; members also have
 * their QQ private chat as one conversation. */
function Inbox() {
  const agent = useAgent()
  const [pages, setPages] = useState(1)
  const res = useResource<ThreadList>(agent?.available ? '/api/agent/threads?page=1' : null, { validate: hasItems, revision: agent?.activity ?? 0 })
  if (agent && agentOffersRetry(agent.status)) return <InboxUnreachable onOpen={() => { report(agentEntryEvent('收件箱', agent.isAdmin)); agent.ask('') }} />
  if (!agent?.available || res.error) return null
  const total = res.data?.total ?? 0, size = res.data?.pageSize ?? 20, unread = res.data?.unread ?? 0
  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h2 className="flex items-center gap-2.5 font-heading text-[26px] leading-tight">和夹夹的对话{unread > 0 && <span className="rounded-full bg-coral-ink px-2 py-0.5 font-sans text-xs font-bold text-white">{unread} 条未读</span>}</h2>
          <p className="text-sm text-muted-foreground">每个对话有自己的上下文，换个话题就开个新对话；点开在右边接着聊。</p>
        </div>
        <button type="button" onClick={() => { report(agentEntryEvent('新对话', agent.isAdmin)); agent.reset(); agent.ask('') }} className="flex h-10 items-center gap-1.5 rounded-xl bg-primary px-4 text-sm font-bold text-primary-foreground"><SquarePen className="size-4" />新对话</button>
      </div>
      <Loaded res={res} skeleton={2}>
        {res.data?.items.length ? (
          <div className="flex flex-col rounded-[22px] border bg-card px-3 py-2">
            {res.data.items.map(t => <ThreadRow key={t.id} t={t} readOnly={readOnlyThread(t.id, agent.qqPrivateOff)} current={agent.threadId === t.id} onOpen={() => { report(agentEntryEvent('对话列表', agent.isAdmin)); void agent.openThread(t) }} />)}
            {Array.from({ length: pages - 1 }, (_, i) => <MoreThreads key={i + 2} page={i + 2} />)}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-4 rounded-[22px] border border-dashed px-7 py-6">
            <Mascot mood="curious" size={52} />
            <span className="flex-[1_1_300px] text-[15px] leading-relaxed text-muted-foreground">还没有对话。问夹夹一个问题，对话就会出现在这里，之后可以随时回来接着问。</span>
          </div>
        )}
        {total > pages * size && <button type="button" onClick={() => setPages(p => p + 1)} className="flex h-10 items-center gap-1.5 self-center rounded-xl border bg-card px-4 text-sm"><ChevronDown className="size-4" />更早的对话</button>}
      </Loaded>
    </section>
  )
}

/** #350: the conversation list while 夹夹 is temporarily off or the quota call failed. */
function InboxUnreachable({ onOpen }: { onOpen: () => void }) {
  return (
    <section className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 className="font-heading text-[26px] leading-tight">和夹夹的对话</h2>
        <p className="text-sm text-muted-foreground">暂时连不上夹夹，稍后再来看看。</p>
      </div>
      <div className="flex flex-wrap items-center gap-4 rounded-[22px] border border-dashed px-7 py-6">
        <Mascot mood="puzzled" size={52} />
        <span className="flex-[1_1_300px] text-[15px] leading-relaxed text-muted-foreground">可能是网络或服务暂时出了问题。</span>
        <button type="button" onClick={onOpen} className="flex h-10 items-center gap-1.5 rounded-xl border bg-card px-4 text-sm font-bold">查看详情</button>
      </div>
    </section>
  )
}

function MoreThreads({ page }: { page: number }) {
  const agent = useAgent()
  const res = useResource<ThreadList>(`/api/agent/threads?page=${page}`, { validate: hasItems, revision: agent?.activity ?? 0 })
  return <>{res.data?.items.map(t => <ThreadRow key={t.id} t={t} readOnly={readOnlyThread(t.id, !!agent?.qqPrivateOff)} current={agent?.threadId === t.id} onOpen={() => { if (agent) report(agentEntryEvent('对话列表', agent.isAdmin)); void agent?.openThread(t) }} />)}</>
}

/** `readOnly` (#901): the QQ thread while QQ private chat is off. It still opens, to read. */
function ThreadRow({ t, current, readOnly = false, onOpen }: { t: ThreadSummary; current: boolean; readOnly?: boolean; onOpen: () => void }) {
  const qq = t.id === QQ_THREAD
  return (
    <div className={`flex items-center rounded-2xl transition-colors ${current ? 'bg-sky-soft' : 'hover:bg-muted/60'}`}>
      <button type="button" onClick={onOpen} aria-current={current || undefined}
        className="flex min-w-0 flex-1 items-center gap-3.5 px-4 py-3.5 text-left">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-secondary">{qq ? <MessageSquare className="size-4.5" /> : <Mascot mood="calm" size={30} />}</span>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className={`truncate text-base ${t.unread ? 'font-bold' : 'font-medium'}`}>{t.title}</span>
          <span className="flex items-center gap-2 text-[13px] text-muted-foreground">
            <span className="rounded-full bg-secondary px-2 py-px text-xs">{originLabel(t.origin)}</span>
            {readOnly && <span className="shrink-0 rounded-full border px-2 py-px text-xs">已停用</span>}
            {t.updatedAt ? beijingTime(t.updatedAt) : '还没有消息'}
          </span>
        </span>
        {t.unread && <span aria-label="未读" className="size-2.5 shrink-0 rounded-full bg-coral-ink" />}
      </button>
      {canDelete(t.id) && <DeleteThread id={t.id} />}
    </div>
  )
}

/** Per-thread delete (#225), with an inline confirm. Not for the QQ private chat, which is QQ's memory. */
function DeleteThread({ id }: { id: string }) {
  const agent = useAgent()
  const [asking, setAsking] = useState(false), [busy, setBusy] = useState(false)
  if (!agent) return null
  const remove = async () => {
    setBusy(true)
    const r = await agent.remove(id)
    setBusy(false); setAsking(false)
    if (r.ok) toast.success('已删除这个对话'); else toast.error(r.error)
  }
  return asking ? (
    <span className="flex shrink-0 items-center gap-1.5 pr-3 text-[13px]">
      <span className="hidden text-muted-foreground sm:inline">删除后不能恢复</span>
      <button type="button" disabled={busy} onClick={() => void remove()} className="h-8 rounded-lg border border-coral-ink/40 px-2.5 font-bold text-coral-ink">删除</button>
      <button type="button" onClick={() => setAsking(false)} className="h-8 rounded-lg border px-2.5">取消</button>
    </span>
  ) : (
    <button type="button" aria-label="删除这个对话" title="删除这个对话" onClick={() => setAsking(true)} className="mr-2 flex size-9 shrink-0 items-center justify-center rounded-xl text-muted-foreground hover:bg-card hover:text-coral-ink"><Trash2 className="size-4" /></button>
  )
}
