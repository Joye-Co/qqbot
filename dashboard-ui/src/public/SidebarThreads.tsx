import { useState } from 'react'
import { AtSign, ChevronDown, MessageSquare, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { hasItems } from '@/api'
import { useResource } from '@/use-resource'
import { canDelete, QQ_THREAD, type ThreadList, type ThreadSummary } from './agent'
import { excerpt } from './present'
import { threadHref } from './route'
import type { AgentApi } from './use-agent'
import { questionsUrl, type MyQuestion, type MyQuestions } from './workspace'

function ThreadItem({ t, agent, suppressActive, onPick }: { t: ThreadSummary; agent: AgentApi; suppressActive?: boolean; onPick?: () => void }) {
  const on = !suppressActive && agent.threadId === t.id
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const del = async () => {
    setBusy(true)
    const r = await agent.remove(t.id)
    setBusy(false)
    setConfirming(false)
    if (!r.ok) toast.error(r.error)
  }
  if (confirming) return (
    <div className="flex min-h-9 items-center gap-1.5 rounded-xl bg-sidebar-accent px-2.5 py-1 text-xs">
      <span className="min-w-0 flex-1 truncate text-muted-foreground">删除这条对话？</span>
      <button type="button" disabled={busy} onClick={() => void del()} className="rounded-lg bg-coral-soft px-2 py-1 font-bold text-coral-ink disabled:opacity-50">删除</button>
      <button type="button" disabled={busy} onClick={() => setConfirming(false)} className="rounded-lg px-2 py-1 text-muted-foreground hover:text-foreground">取消</button>
    </div>
  )
  return (
    <div className={`group flex min-h-9 items-center gap-1 rounded-xl pr-1 ${on ? 'bg-sidebar-accent font-bold text-foreground' : 'text-foreground/85 hover:bg-sidebar-accent/60'}`}>
      <a href={threadHref(t.id)} aria-current={on ? 'page' : undefined} onClick={() => onPick?.()}
        className="flex min-h-9 min-w-0 flex-1 items-center gap-2 py-1.5 pl-3 text-sm text-inherit no-underline">
        <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">{t.id === QQ_THREAD ? 'QQ 私聊' : t.title || '未命名对话'}</span>
        {t.unread && <span aria-label="有新回复" className="size-2 shrink-0 rounded-full bg-filo-dot" />}
      </a>
      {canDelete(t.id) && (
        <button type="button" aria-label={`删除对话：${t.title || '未命名对话'}`} title="删除对话" onClick={() => setConfirming(true)}
          className="flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 focus:opacity-100 hover:bg-background/70 hover:text-coral-ink pointer-coarse:opacity-70">
          <Trash2 className="size-3.5" />
        </button>
      )}
    </div>
  )
}

function MoreThreads({ page, agent, suppressActive, onPick }: { page: number; agent: AgentApi; suppressActive?: boolean; onPick?: () => void }) {
  const res = useResource<ThreadList>(`/api/agent/threads?page=${page}`, { validate: hasItems, revision: agent.activity })
  return <>{res.data?.items.map(t => <ThreadItem key={t.id} t={t} agent={agent} suppressActive={suppressActive} onPick={onPick} />)}</>
}

const GROUP_BADGE: Record<MyQuestion['status'], string> = { entry: '答案', public: '公开', private_group: '群内', only_you: '私密' }

function GroupQuestionItem({ q, selected, onSelect, onPick }: { q: MyQuestion; selected: boolean; onSelect: (q: MyQuestion) => void; onPick?: () => void }) {
  const label = excerpt(q.question, 42)
  const badge = q.withdrawal === 'pending' ? '撤回中' : GROUP_BADGE[q.status]
  return (
    <button type="button" title={q.question} aria-current={selected ? 'page' : undefined}
      onClick={() => { onSelect(q); onPick?.() }}
      className={`flex min-h-9 w-full items-center gap-2 rounded-xl px-3 py-1.5 text-left text-sm ${selected ? 'bg-sidebar-accent font-bold text-foreground' : 'text-foreground/85 hover:bg-sidebar-accent/60'}`}>
      <AtSign className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className="shrink-0 rounded-md bg-secondary px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground">{badge}</span>
    </button>
  )
}

function MoreGroupQuestions({ page, activeId, revision, onSelect, onPick }: { page: number; activeId?: string; revision: number; onSelect: (q: MyQuestion) => void; onPick?: () => void }) {
  const res = useResource<MyQuestions>(questionsUrl(page, 'group'), { validate: hasItems, revision })
  return <>{res.data?.items.map(q => <GroupQuestionItem key={q.id} q={q} selected={activeId === q.id} onSelect={onSelect} onPick={onPick} />)}</>
}

/** Signed-in sidebar conversations: web threads + QQ private chat, plus group @夹夹 history for bound members. */
export default function SidebarThreads({ agent, isMember, activeGroupId, groupRevision, onSelectGroup, onSelectThread, onPick }: {
  agent: AgentApi; isMember: boolean; activeGroupId?: string; groupRevision: number; onSelectGroup: (q: MyQuestion) => void; onSelectThread: () => void; onPick?: () => void
}) {
  const [lane, setLane] = useState<'threads' | 'group'>('threads')
  const [threadPages, setThreadPages] = useState(1)
  const [groupPages, setGroupPages] = useState(1)
  const res = useResource<ThreadList>('/api/agent/threads?page=1', { validate: hasItems, revision: agent.activity })
  const groupRes = useResource<MyQuestions>(isMember && lane === 'group' ? questionsUrl(1, 'group') : null, { validate: hasItems, revision: agent.activity + groupRevision })
  const items = res.data?.items ?? []
  const threadTotal = res.data?.total ?? 0
  const threadSize = res.data?.pageSize ?? 20
  const groupItems = groupRes.data?.items ?? []
  const groupTotal = groupRes.data?.total ?? 0
  const groupSize = groupRes.data?.pageSize ?? 20
  const tab = (active: boolean) => `rounded-lg px-2 py-0.5 text-[11px] font-bold transition-colors ${active ? 'bg-sidebar-accent text-foreground' : 'text-muted-foreground hover:text-foreground'}`
  const pickThread = () => { onSelectThread(); onPick?.() }
  return (
    <section aria-label="对话" className="flex min-h-0 flex-1 flex-col gap-1">
      <div className="flex items-center justify-between gap-2 px-3 pt-2 pb-1">
        <h2 className="text-xs font-bold text-muted-foreground">对话</h2>
        {isMember && (
          <div role="tablist" aria-label="对话来源" className="flex items-center gap-0.5 rounded-lg bg-background/50 p-0.5">
            <button type="button" role="tab" aria-selected={lane === 'threads'} onClick={() => setLane('threads')} className={tab(lane === 'threads')}>全部</button>
            <button type="button" role="tab" aria-selected={lane === 'group'} onClick={() => setLane('group')} className={tab(lane === 'group')}>群内 @</button>
          </div>
        )}
      </div>
      <div className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1">
        {lane === 'threads' ? (
          <>
            {!items.length && <p className="px-3 py-2 text-[13px] leading-relaxed text-muted-foreground">{res.loading ? '正在读取…' : '还没有对话。问一个问题就会出现在这里。'}</p>}
            {items.map(t => <ThreadItem key={t.id} t={t} agent={agent} suppressActive={!!activeGroupId} onPick={pickThread} />)}
            {Array.from({ length: threadPages - 1 }, (_, i) => <MoreThreads key={i + 2} page={i + 2} agent={agent} suppressActive={!!activeGroupId} onPick={pickThread} />)}
            {threadTotal > threadPages * threadSize && (
              <button type="button" onClick={() => setThreadPages(p => p + 1)} className="mt-1 flex h-8 w-full items-center justify-center gap-1 rounded-xl text-xs text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground">
                <ChevronDown className="size-3.5" />加载更多
              </button>
            )}
          </>
        ) : (
          <>
            {!groupItems.length && <p className="px-3 py-2 text-[13px] leading-relaxed text-muted-foreground">{groupRes.loading ? '正在读取…' : '还没有在群里 @夹夹 的提问记录。'}</p>}
            {groupItems.map(q => <GroupQuestionItem key={q.id} q={q} selected={activeGroupId === q.id} onSelect={onSelectGroup} onPick={onPick} />)}
            {Array.from({ length: groupPages - 1 }, (_, i) => <MoreGroupQuestions key={i + 2} page={i + 2} activeId={activeGroupId} revision={agent.activity + groupRevision} onSelect={onSelectGroup} onPick={onPick} />)}
            {groupTotal > groupPages * groupSize && (
              <button type="button" onClick={() => setGroupPages(p => p + 1)} className="mt-1 flex h-8 w-full items-center justify-center gap-1 rounded-xl text-xs text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground">
                <ChevronDown className="size-3.5" />加载更多
              </button>
            )}
          </>
        )}
      </div>
    </section>
  )
}
