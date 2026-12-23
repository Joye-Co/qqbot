import { useState } from 'react'
import { ExternalLink, MessageSquare, SquarePen, Undo2 } from 'lucide-react'
import { toast } from 'sonner'
import { SafeText } from '@/components/site/SafeText'
import { api } from '@/api'
import { agentEntryEvent, report } from './analytics'
import { beijingTime } from './present'
import { navigate } from './router'
import type { AgentApi } from './use-agent'
import { canWithdraw, followUpPrompt, questionHref, statusOf, withdrawalLabel, type MyQuestion, type Withdrawal } from './workspace'

/** Renders a selected QQ-group @夹夹 Q&A inside the main workspace column, keeping
 * reading, public-link jump, withdrawal request, and follow-up in one place. */
export default function GroupQuestionView({ question: q, agent, onClose, onWithdrawn }: {
  question: MyQuestion
  agent: AgentApi
  onClose: () => void
  onWithdrawn?: (id: string) => void
}) {
  const [withdrawal, setWithdrawal] = useState<Withdrawal | undefined>(q.withdrawal)
  const [asking, setAsking] = useState(false)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const status = statusOf(q.status)
  const href = questionHref(q, location.origin)
  const badge = withdrawalLabel(withdrawal)
  const canAskWithdraw = canWithdraw({ ...q, withdrawal })

  const submitWithdraw = async () => {
    setBusy(true)
    try {
      await api('/api/workspace/withdraw', { questionId: q.id, ...(reason.trim() ? { reason: reason.trim() } : {}) })
      setWithdrawal('pending')
      setAsking(false)
      toast.success('已申请撤回，管理员处理后会从公开页面撤下')
      onWithdrawn?.(q.id)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '申请没有发出去，请稍后再试')
    } finally {
      setBusy(false)
    }
  }

  const followUp = () => {
    report(agentEntryEvent('接着问', agent.isAdmin))
    onClose()
    agent.reset()
    agent.ask(followUpPrompt(q))
  }

  return (
    <section aria-label="群内 @夹夹 对话" className="relative flex min-h-0 flex-1 flex-col">
      <div className="flex h-14 shrink-0 items-center gap-2 border-b px-4 sm:px-6">
        <span className="min-w-0 flex-1 truncate text-[15px] font-bold">群内 @夹夹</span>
        <span className="hidden font-mono text-xs text-muted-foreground sm:inline">{beijingTime(q.t)}</span>
        <button type="button" aria-label="新对话" title="新对话" onClick={() => { onClose(); agent.reset(); navigate('/') }}
          className="flex size-9 shrink-0 items-center justify-center rounded-xl text-muted-foreground hover:bg-muted hover:text-foreground">
          <SquarePen className="size-4" />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-200 flex-col gap-5 px-4 pt-6 pb-8 sm:px-6">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>QQ 群</span>
            <span>·</span>
            <span className="font-mono">{beijingTime(q.t)}</span>
            <span className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${status.tone}`}>{status.label}</span>
            {badge && <span className="rounded-full bg-coral-soft px-2.5 py-0.5 text-xs font-bold text-coral-ink">{badge}</span>}
          </div>

          <div className="flex flex-col gap-4">
            <div className="ml-auto max-w-[85%] rounded-[18px_18px_4px_18px] bg-primary px-4 py-3 text-[15px] leading-relaxed text-primary-foreground [overflow-wrap:anywhere]">
              {q.question}
            </div>
            {q.answer ? (
              <div className="prose-roomy rounded-[4px_18px_18px_18px] border bg-card px-5 py-4 text-[15px] leading-relaxed">
                <SafeText text={q.answer} />
              </div>
            ) : (
              <p className="rounded-2xl border border-dashed px-5 py-4 text-sm text-muted-foreground">
                {href ? '这条群内提问未附带回答正文，可点下方按钮查看公开页或直接接着问。' : '这条群内提问未附带回答正文。'}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5 border-t pt-4">
            <button type="button" onClick={followUp}
              className="press flex h-10 items-center gap-1.5 rounded-xl bg-primary px-4 text-sm font-bold text-primary-foreground">
              <MessageSquare className="size-4" />接着这个话题问夹夹
            </button>
            {href && (
              <a href={href} className="flex h-10 items-center gap-1.5 rounded-xl border bg-card px-4 text-sm font-bold text-foreground no-underline hover:border-foreground/30">
                查看公开页<ExternalLink className="size-3.5" />
              </a>
            )}
            {canAskWithdraw && !asking && (
              <button type="button" onClick={() => setAsking(true)}
                className="flex h-10 items-center gap-1.5 rounded-xl border bg-card px-4 text-sm text-muted-foreground hover:border-coral-ink/40 hover:text-coral-ink">
                <Undo2 className="size-3.5" />申请撤回公开内容
              </button>
            )}
          </div>

          {asking && (
            <div className="flex flex-col gap-2.5 rounded-2xl bg-secondary px-4 py-3.5">
              <span className="text-sm leading-relaxed">撤回后这段原始讨论会从公开页面撤下，用到它的答案也会下线。管理员确认后生效。</span>
              <input value={reason} maxLength={200} onChange={ev => setReason(ev.target.value)} placeholder="理由（可不填）" aria-label="撤回理由"
                className="h-10 rounded-xl border bg-card px-3 text-sm outline-none focus:border-primary pointer-coarse:text-base" />
              <span className="flex gap-2">
                <button type="button" disabled={busy} onClick={() => void submitWithdraw()} className="flex h-9 items-center rounded-xl bg-primary px-4 text-sm font-bold text-primary-foreground disabled:opacity-60">确认申请</button>
                <button type="button" disabled={busy} onClick={() => setAsking(false)} className="flex h-9 items-center rounded-xl border bg-card px-4 text-sm">算了</button>
              </span>
            </div>
          )}
        </div>
      </div>
    </section>
  )
}
