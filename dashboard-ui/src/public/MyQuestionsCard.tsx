import { useState } from 'react'
import { ChevronDown, MessageSquare, Undo2 } from 'lucide-react'
import { toast } from 'sonner'
import { SafeText } from '@/components/site/SafeText'
import { api, hasItems } from '@/api'
import { useResource } from '@/use-resource'
import { agentEntryEvent, report } from './analytics'
import { BIND_PERKS } from './bind-perks'
import { beijingTime, excerpt } from './present'
import { Loaded } from './ui'
import { BINDING_OPEN } from './use-account'
import { useAgent } from './use-agent'
import {
  canWithdraw, followUpTarget, myQuestionsNote, noQuestionsYet, questionHref, questionsUrl,
  sourceFilters, sourceLabel, statusOf, withdrawalLabel,
  type MyQuestion, type MyQuestions, type QuestionSource, type Withdrawal,
} from './workspace'

/** Collapsible "我的提问与撤回" card on /account: lets signed-in users review group/private/web Q&A
 * and request withdrawal of their own public group questions (/api/workspace/withdraw). */
export function MyQuestionsCard({ member, className }: { member: boolean; className: string }) {
  const [open, setOpen] = useState(false)
  return (
    <section id="my-questions" className={className}>
      <details className="group" onToggle={e => setOpen(e.currentTarget.open)}>
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 [&::-webkit-details-marker]:hidden">
          <span className="flex flex-col gap-1">
            <span className="text-base font-bold">我的群内提问与撤回</span>
            <span className="text-sm text-muted-foreground">查看你在群里问过夹夹的问题是否已公开，或对已公开的群提问申请撤回。</span>
          </span>
          <ChevronDown className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180" />
        </summary>
        {open && <div className="mt-4 border-t pt-4"><MyQuestionsBody member={member} /></div>}
      </details>
    </section>
  )
}

function MyQuestionsBody({ member }: { member: boolean }) {
  const [pages, setPages] = useState(1)
  const [source, setSource] = useState<QuestionSource | ''>('')
  const agent = useAgent()
  const activity = agent?.activity ?? 0
  const qqOff = !!agent?.qqPrivateOff
  const first = useResource<MyQuestions>(questionsUrl(1, source), { validate: hasItems, keep: true, revision: activity })
  if (first.error) return <p className="text-sm text-muted-foreground">提问记录暂时读不出来，稍后再试。</p>
  const total = first.data?.total ?? 0
  const size = first.data?.pageSize ?? 20
  const filters = sourceFilters(first.data?.sources)
  const all = filters[0]?.count ?? total
  const note = member ? myQuestionsNote(all, qqOff) : `绑定 QQ 后，${BIND_PERKS[1][0]}，${BIND_PERKS[1][1]}`
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">{note}</p>
      {filters.length > 0 && (
        <div aria-label="按来源筛选" className="flex flex-wrap gap-1.5">
          {filters.map(f => (
            <button key={f.key} type="button" aria-pressed={source === f.key} onClick={() => { setSource(f.key); setPages(1) }}
              className={`flex h-8.5 items-center gap-1.5 rounded-full border px-3 text-[13px] ${source === f.key ? 'border-primary bg-primary text-primary-foreground' : 'bg-card text-foreground hover:border-foreground/30'}`}>
              {f.label}<span className="font-mono text-xs opacity-70">{f.count}</span>
            </button>
          ))}
        </div>
      )}
      <Loaded res={first} skeleton={2}>
        {first.data?.items.length ? (
          <div className="flex flex-col rounded-2xl border bg-background/50 px-5 py-1">
            {first.data.items.map(q => <QuestionRow key={q.id} q={q} />)}
            {Array.from({ length: pages - 1 }, (_, i) => <MoreQuestions key={`${source}-${i + 2}`} page={i + 2} source={source} />)}
          </div>
        ) : (
          <p className="rounded-2xl border border-dashed px-5 py-4 text-sm leading-relaxed text-muted-foreground">
            {member ? noQuestionsYet(qqOff) : <>还没有绑定 QQ。{BINDING_OPEN && <a href="/account/bind" className="text-link">去绑定</a>}</>}
          </p>
        )}
        {total > pages * size && (
          <button type="button" onClick={() => setPages(p => p + 1)} className="flex h-10 items-center gap-1.5 self-center rounded-xl border bg-card px-4 text-sm">
            <ChevronDown className="size-4" />再看 {Math.min(size, total - pages * size)} 个
          </button>
        )}
      </Loaded>
    </div>
  )
}

function MoreQuestions({ page, source }: { page: number; source: QuestionSource | '' }) {
  const activity = useAgent()?.activity ?? 0
  const res = useResource<MyQuestions>(questionsUrl(page, source), { validate: hasItems, revision: activity })
  return <>{res.data?.items.map(q => <QuestionRow key={q.id} q={q} />)}</>
}

function QuestionRow({ q }: { q: MyQuestion }) {
  const status = statusOf(q.status)
  const href = questionHref(q, location.origin)
  const [withdrawal, setWithdrawal] = useState<Withdrawal | undefined>(q.withdrawal)
  const head = (
    <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[13px] text-muted-foreground">
      <span>{sourceLabel(q)}</span><span>·</span><span>{beijingTime(q.t)}</span>
      <span className={`rounded-full px-2 py-0.5 text-xs font-bold ${status.tone}`}>{status.label}</span>
      {withdrawalLabel(withdrawal) && <span className="rounded-full bg-coral-soft px-2 py-0.5 text-xs font-bold text-coral-ink">{withdrawalLabel(withdrawal)}</span>}
    </span>
  )
  const text = <span className="text-[15px] font-medium [overflow-wrap:anywhere]">{excerpt(q.question, 120)}</span>
  if (href && canWithdraw({ ...q, withdrawal })) return (
    <div className="flex flex-col gap-1.5 border-b py-3.5 last:border-b-0">
      <a href={href} className="flex flex-col gap-1.5 text-foreground no-underline">{head}{text}</a>
      <WithdrawRequest id={q.id} onDone={() => setWithdrawal('pending')} />
    </div>
  )
  if (href) return <a href={href} className="flex flex-col gap-1.5 border-b py-3.5 text-foreground no-underline last:border-b-0">{head}{text}</a>
  return (
    <div className="flex flex-col gap-1.5 border-b py-3.5 last:border-b-0">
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

function WithdrawRequest({ id, onDone }: { id: string; onDone: () => void }) {
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const send = async () => {
    setBusy(true)
    try {
      await api('/api/workspace/withdraw', { questionId: id, ...(reason.trim() ? { reason: reason.trim() } : {}) })
      toast.success('已申请撤回，管理员处理后会从公开页面撤下')
      onDone()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '申请没有发出去，请稍后再试')
    } finally {
      setBusy(false)
    }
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
