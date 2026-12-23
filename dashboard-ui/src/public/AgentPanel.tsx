import { useEffect, useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import { ArrowRight, ArrowUp, Check, Copy, Download, FileText, FolderGit2, Lightbulb, Loader2, Paperclip, Route, RotateCw, Sparkles, Square, SquarePen, ThumbsDown, ThumbsUp, UserSearch, X, type LucideIcon } from 'lucide-react'
import { toast } from 'sonner'
import { Toaster } from '@/components/ui/sonner'
import { Mascot } from '@/components/site/Mascot'
import { SafeText } from '@/components/site/SafeText'
import { EntryCard } from '@/components/site/EntryCard'
import { hasItems } from '@/api'
import { useResource } from '@/use-resource'
import type { PageData, PublicEntry } from '@/types'
import { agentOffersRetry, answerRetryOffered, contextLabel, QQ_THREAD, MAX_MESSAGE, OUTPUTTING, quotaNote, rateLimitText, REPEAT_PROMPT, sendBlocked, suggestions, threadSubtitle, TIMED_OUT, waitLabel, type AgentContext, type AgentContextKind, type AgentNotice, type WaitPhase } from './agent'
import { agentEntryEvent, exportEvent, applyAnswerFeedback, citedSource, FEEDBACK_REASONS, feedbackEvent, report, sourceClickEvent, type AnswerFeedbackSelection, type FeedbackReason } from './analytics'
import { useFeedbackImpression } from './use-impression'
import { canVote, chooseStored, loadVote, saveFeedback, selectionOf } from './answer-feedback'
import { SupportReport } from './SupportReport'
import { entryCard } from './entries'
import { LoginCtaLink } from './LoginCtaLink'
import { buildMarkdown, canExport, exportFilename, exportRounds, EXPORT_SCOPES, type ExportAction, type ExportScope } from './agent-export'
import { navigate } from './router'
import { useAgent, type AgentApi, type AgentMessage } from './use-agent'
import { ActivityCards, ThinkingBlock, ToolTimeline } from './agui/RunView'

const PAGE_KIND: Record<AgentContextKind, string> = { entry: '答案', topic: '专题', qa: '原始讨论', interview: '面经', report: '周报' }
const trackEntry = (agent: Pick<AgentApi, 'isAdmin'>, entry: string, kind?: string) => report(agentEntryEvent(entry, agent.isAdmin, kind))

/** The refusal line. A rate limit counts down from Retry-After and then goes away; other notices stay as written (#1632). */
export function NoticeLine({ notice, onDone }: { notice: AgentNotice; onDone?: () => void }) {
  const done = useRef(onDone)
  done.current = onDone
  const stamp = notice.kind === 'rate_limited' ? notice.retryAfter : undefined
  const mark = `${notice.kind}:${stamp ?? ''}:${notice.text}`
  const [seen, setSeen] = useState(mark)
  const [left, setLeft] = useState(stamp)
  if (mark !== seen) { setSeen(mark); setLeft(stamp) }
  useEffect(() => {
    if (stamp === undefined) return
    const started = Date.now()
    const id = window.setInterval(() => {
      const remain = stamp - Math.floor((Date.now() - started) / 1000)
      if (remain <= 0) { window.clearInterval(id); setLeft(0); done.current?.(); return }
      setLeft(remain)
    }, 1000)
    return () => window.clearInterval(id)
  }, [stamp])
  if (notice.kind !== 'rate_limited') return <>{notice.text}</>
  return <>{rateLimitText(left)}</>
}

/** #1232: the feedback-failed toast has its own toaster, so it sits above the composer without moving other pages' toasts. */
export const FEEDBACK_TOASTER = 'agent-feedback'
/** Keep 16px on both sides of the conversation column. */
export const FEEDBACK_TOAST_WIDTH = 'min(356px, calc(100vw - 32px))'
const COMPOSER_GAP = 'calc(var(--agent-composer-h, 9rem) + 0.5rem)'

export type QuickStart = { label: string; shortLabel: string; note: string; prompt: string; icon: LucideIcon }
/** The four workflows the workspace is for. A card fills the box; the reader completes the details and sends. */
export const QUICK_STARTS: readonly QuickStart[] = [
  { label: '架构与选型避坑调研', shortLabel: '架构选型避坑', note: '对照群里的踩坑原话，列出各方案的坑和边界', icon: Route, prompt: '我在做（场景），想在（方案 A）和（方案 B）之间选。帮我对照群里的踩坑记录，列出各自的坑、适用边界和结论出处：' },
  { label: 'GitHub 项目源码体检', shortLabel: 'GitHub 源码体检', note: '看结构、找隐患，对照群里的同类踩坑', icon: FolderGit2, prompt: '帮我体检这个 GitHub 项目的架构和隐患，并对照群里讨论过的同类踩坑：https://github.com/' },
  { label: '简历 / JD / 面试深度评估', shortLabel: '简历与面试评估', note: '匹配度评估，再按真实面经模拟追问', icon: UserSearch, prompt: '帮我评估这份简历和目标岗位的匹配度，再按群里的面经模拟追问我。\n简历要点：\n岗位 JD：' },
  { label: 'Agent 产品点子推演', shortLabel: 'Agent 点子推演', note: '拆痛点、壁垒和 MVP，看群里有没有人踩过', icon: Lightbulb, prompt: '我有一个 Agent 产品点子，帮我拆痛点、壁垒和最小可行版本，再看看群里有没有人做过类似的：' },
]

/** Enter sends; Shift+Enter is a new line; Enter that confirms a word in a Chinese input method never sends. */
export const sendsOnEnter = (e: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'keyCode'> & { nativeEvent: { isComposing?: boolean } }) => e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229

/** 问夹夹 as the main column of the workspace. Empty, it is the start screen: Filo, what it is for, one large box and the
 * four workflows. With a conversation, the messages scroll above the box. Visitors get one free question and then a login
 * that keeps what they wanted to ask. */
export function AgentPanel({ agent, signedIn, loginHref }: { agent: AgentApi; signedIn: boolean; loginHref: string }) {
  const list = useRef<HTMLDivElement>(null), box = useRef<HTMLTextAreaElement>(null), host = useRef<HTMLElement>(null), composer = useRef<HTMLDivElement>(null)
  // Snap again on the next frame: the answer's height is not in scrollHeight until after layout (#1709).
  useEffect(() => {
    const el = list.current
    if (!el) return
    const snap = () => { el.scrollTop = el.scrollHeight }
    snap()
    const frame = requestAnimationFrame(snap)
    return () => cancelAnimationFrame(frame)
  }, [agent.thread])
  useEffect(() => {
    const el = composer.current, root = host.current
    if (!el || !root || typeof ResizeObserver === 'undefined') return
    const measure = () => root.style.setProperty('--agent-composer-h', `${el.offsetHeight}px`)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  })
  useEffect(() => {
    const el = box.current
    if (agent.focusKey && el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length) }
  }, [agent.focusKey])

  if (!agent.available && agentOffersRetry(agent.status)) return <Unavailable agent={agent} signedIn={signedIn} loginHref={loginHref} />
  const empty = agent.thread.length === 0
  const last = agent.thread.at(-1)
  const lastAnswer = agent.thread.findLast(m => m.role === 'agent')
  const guestUsed = agent.quota?.tier === 'guest' && agent.quota.remaining <= 0 && !agent.busy
  const login = agent.notice?.kind === 'login' || (guestUsed && !signedIn)
  const input = <Composer agent={agent} signedIn={signedIn} loginHref={loginHref} login={login} box={box} large={empty} />
  return (
    <section ref={host} aria-label="问夹夹" className="relative flex min-h-0 flex-1 flex-col">
      {!empty && (
        <div className="flex h-14 shrink-0 items-center gap-2 border-b px-4 sm:px-6">
          <span className="min-w-0 flex-1 truncate text-[15px] font-bold">{agent.threadId === QQ_THREAD ? threadSubtitle(agent.threadId, agent.title, agent.qqPrivateOff) : agent.title || '新对话'}</span>
          {canExport(signedIn, agent.thread) && !agent.busy && <ExportMenu agent={agent} />}
          <IconButton label="新对话" onClick={() => { trackEntry(agent, '新对话'); agent.reset(); navigate('/') }}><SquarePen className="size-4" /></IconButton>
        </div>
      )}
      {/* No bottom padding on the scroller itself: the pinned feedback row sticks to the padding edge (#1489). */}
      <div ref={list} className="min-h-0 flex-1 overflow-y-auto">
        {empty ? <StartScreen agent={agent} signedIn={signedIn}>{input}</StartScreen> : (
          <div className="mx-auto flex w-full max-w-200 flex-col gap-5 px-4 pt-6 pb-6 sm:px-6">
            {agent.thread.map((m, i) => <Message key={m.id} message={m} label={m.example && m.role === 'user' ? m.example : ''} canRetry={answerRetryOffered({ last: m === last, first: i === 0, busy: agent.busy, login })} onRetry={agent.retry} isAdmin={agent.isAdmin} latest={m === lastAnswer} />)}
            <SupportReport signedIn={signedIn} loginHref={loginHref} isAdmin={agent.isAdmin} />
          </div>
        )}
      </div>
      {!empty && <div ref={composer} className="shrink-0 border-t bg-background px-4 pt-3 pb-4 sm:px-6 max-sm:px-3 max-sm:pt-2.5 max-sm:pb-[max(0.75rem,env(safe-area-inset-bottom))]"><div className="mx-auto w-full max-w-200">{input}</div></div>}
      <Toaster id={FEEDBACK_TOASTER} style={{ '--width': FEEDBACK_TOAST_WIDTH } as CSSProperties} richColors position="bottom-right" offset={{ bottom: COMPOSER_GAP, right: 16 }} mobileOffset={{ bottom: COMPOSER_GAP, left: 16, right: 16 }} />
    </section>
  )
}

/** The empty workspace. On phones the composer stays anchored at the bottom with compact quick starts above it;
 * on wider screens the large composer sits centered above the four workflow cards. */
function StartScreen({ agent, signedIn, children }: { agent: AgentApi; signedIn: boolean; children: ReactNode }) {
  return (
    <div className="mx-auto flex min-h-full w-full max-w-200 flex-col sm:justify-center sm:gap-7 sm:px-6 sm:py-10 max-sm:px-4 max-sm:pt-5">
      <div className="max-sm:flex max-sm:flex-1 max-sm:flex-col max-sm:justify-center max-sm:gap-5 max-sm:pb-5 sm:contents">
        <div className="flex flex-col items-center gap-2.5 text-center sm:order-1 sm:gap-3">
          <Mascot mood="happy" size={72} className="max-sm:size-12" />
          <h1 className="max-w-[15em] font-heading text-[40px] leading-[1.15] text-balance break-keep max-sm:text-[22px]">做 agent 卡住了？先问问我。</h1>
          <p className="max-w-[34em] text-base leading-relaxed text-pretty text-muted-foreground max-sm:max-w-[24em] max-sm:text-[13px]">一线 Agent 工程群的实战外脑：先翻群里真实的踩坑、纠偏和面经，再带着出处回答你。</p>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:order-3 sm:gap-2.5" role="list" aria-label="快速开始">
          {QUICK_STARTS.map(q => (
            <button key={q.label} type="button" role="listitem" onClick={() => { trackEntry(agent, '快捷启动', q.label); agent.ask(q.prompt) }}
              className="group flex items-start gap-2.5 rounded-xl border bg-card px-3.5 py-2.5 text-left transition-[border-color,translate] duration-150 ease-out hover:-translate-y-0.5 hover:border-filo-sky max-sm:min-h-11 max-sm:items-center max-sm:gap-2 max-sm:px-2.5 max-sm:py-2">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-secondary text-foreground max-sm:size-6"><q.icon className="size-4 max-sm:size-3.5" /></span>
              <span className="flex min-w-0 flex-col gap-0.5"><span className="text-sm font-bold leading-snug max-sm:hidden">{q.label}</span><span className="hidden truncate text-[12.5px] font-semibold leading-tight max-sm:inline">{q.shortLabel}</span><span className="text-xs leading-snug text-muted-foreground max-sm:hidden">{q.note}</span></span>
            </button>
          ))}
        </div>
        {!signedIn && <div className="sm:order-4"><RecentPicks /></div>}
      </div>
      <div className="sm:order-2 max-sm:sticky max-sm:bottom-0 max-sm:z-10 max-sm:-mx-4 max-sm:mt-auto max-sm:border-t max-sm:bg-background/95 max-sm:px-3 max-sm:pt-2.5 max-sm:pb-[max(0.75rem,env(safe-area-inset-bottom))] max-sm:backdrop-blur">
        {children}
      </div>
    </div>
  )
}

/** 「来自真实群聊的近期精选」: three public answers and the way into the knowledge base. Nothing while they load or fail. */
function RecentPicks() {
  const res = useResource<PageData<PublicEntry>>('/api/public/entries?page=1&pageSize=3', { publicOnly: true, validate: hasItems })
  const items = res.data?.items ?? []
  if (!items.length) return null
  return (
    <section aria-label="来自真实群聊的近期精选" className="flex flex-col gap-3 border-t pt-6">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-sm font-bold text-muted-foreground">来自真实群聊的近期精选</h2>
        <a href="/entries" className="inline-flex shrink-0 items-center gap-1 text-sm font-bold text-link no-underline">浏览完整知识库<ArrowRight className="size-3.5" /></a>
      </div>
      <div className="grid gap-3 md:grid-cols-3">{items.slice(0, 3).map(e => <EntryCard key={e.id} entry={entryCard(e)} />)}</div>
    </section>
  )
}

/** The box. Large on the start screen, compact under a conversation; the same rules either way. */
function Composer({ agent, signedIn, loginHref, login, box, large }: { agent: AgentApi; signedIn: boolean; loginHref: string; login: boolean; box: React.RefObject<HTMLTextAreaElement | null>; large: boolean }) {
  const locked = sendBlocked(agent.notice) || !agent.available
  const submit = (e: FormEvent) => { e.preventDefault(); if (large) trackEntry(agent, '首页'); void agent.send() }
  if (agent.readOnly) return (
    // #901: QQ private chat is off. The history stays to read; asking goes to a new web conversation.
    <div className="flex flex-col gap-2.5 rounded-2xl border bg-card p-4">
      <span className="text-[13px] leading-relaxed text-muted-foreground">QQ 私聊问答已经停用，这里只能查看以前的记录。想接着问，可以开一个新对话，或者在群里 @夹夹。</span>
      <button type="button" onClick={() => { trackEntry(agent, '新对话'); agent.reset(); agent.ask(''); navigate('/') }} className="flex h-10 items-center justify-center gap-1.5 rounded-xl bg-primary text-sm font-bold text-primary-foreground"><SquarePen className="size-4" />开一个新对话</button>
    </div>
  )
  if (login) return (
    <div className="flex flex-col gap-2.5 rounded-2xl border bg-card p-4">
      <span className="text-[15px] font-bold">登录后接着问</span>
      <span className="text-[13px] leading-relaxed text-muted-foreground">
        {agent.notice?.kind === 'login' ? agent.notice.text : '访客可以先免费问一次。登录后每天都能问，还能接着追问。'}
        {agent.draft && ' 你想问的话已经留着，登录回来还在输入框里。'}
      </span>
      <LoginCtaLink source="quota_exhausted" href={loginHref} className="press flex h-10 items-center justify-center rounded-xl bg-primary text-sm font-bold text-primary-foreground no-underline">用邮箱登录，不用密码</LoginCtaLink>
    </div>
  )
  return (
    <div className="flex flex-col gap-2">
      {agent.repeat && (
        <div role="status" className="flex flex-col gap-2 rounded-xl bg-sky-soft px-3.5 py-2.5 text-[13px] leading-relaxed">
          <p>{REPEAT_PROMPT}</p>
          <span className="flex flex-wrap gap-2">
            <button type="button" onClick={agent.jumpToRepeat} className="flex h-8 items-center rounded-lg border bg-background px-3 text-xs font-bold hover:bg-muted">查看上一条回答</button>
            <button type="button" onClick={() => void agent.sendAnyway()} className="flex h-8 items-center rounded-lg border bg-background px-3 text-xs font-bold hover:bg-muted">仍然发送</button>
          </span>
        </div>
      )}
      {agent.notice && (
        <div role="alert" className="flex flex-col gap-2 rounded-xl bg-coral-soft px-3.5 py-2.5 text-[13px] leading-relaxed">
          <p><NoticeLine notice={agent.notice} onDone={() => agent.setNotice(null)} /></p>
          {agent.notice.kind === 'busy' && agent.draft.trim() && !agent.busy && <button type="button" onClick={() => void agent.stopAndSend()} className="flex h-8 items-center gap-1.5 self-start rounded-lg border bg-background px-3 text-xs font-bold hover:bg-muted"><Square className="size-3 fill-current" />停止上一句并发送</button>}
        </div>
      )}
      {agent.queued !== null && (
        <div className="flex items-center gap-1.5 px-1 text-xs text-muted-foreground">
          <span className="shrink-0">等这句答完再问：</span><span className="truncate">{agent.queued}</span>
          <button type="button" aria-label="取消排队" title="取消排队" onClick={agent.cancelQueued} className="ml-auto flex size-6 shrink-0 items-center justify-center rounded-md hover:bg-muted"><X className="size-3.5" /></button>
        </div>
      )}
      <form onSubmit={submit} className={`flex flex-col border bg-card focus-within:ring-4 focus-within:ring-ring/30 ${large ? 'rounded-[26px] border-[1.5px] border-filo-ink shadow-[0_24px_48px_-32px_rgba(37,45,110,0.65)] dark:border-primary/70 max-sm:rounded-2xl max-sm:border max-sm:border-border max-sm:shadow-sm' : 'rounded-2xl focus-within:border-foreground/40'}`}>
        {agent.attached && (
          <div className="flex px-3 pt-3">
            <span className="flex max-w-full items-center gap-1.5 rounded-full bg-secondary py-1 pr-1 pl-2.5 text-xs">
              <FileText className="size-3.5 shrink-0" /><span className="truncate">带着{contextLabel(agent.attached)}</span>
              <button type="button" aria-label="不带上这一页" title="不带上这一页" onClick={agent.detach} className="flex size-5 shrink-0 items-center justify-center rounded-full hover:bg-background"><X className="size-3" /></button>
            </span>
          </div>
        )}
        <label htmlFor="agent-input" className="sr-only">问夹夹</label>
        <textarea id="agent-input" ref={box} rows={1} value={agent.draft} maxLength={MAX_MESSAGE} disabled={locked && !!agent.notice}
          onChange={e => agent.setDraft(e.target.value)}
          onKeyDown={e => { if (sendsOnEnter(e)) { e.preventDefault(); e.currentTarget.form?.requestSubmit() } }}
          enterKeyHint="send"
          placeholder={signedIn ? '描述你卡住的地方，直接问夹夹…' : '问夹夹，访客可以先免费问一次'}
          className={`w-full resize-none bg-transparent px-4 pt-3 leading-relaxed outline-none [field-sizing:content] placeholder:text-muted-foreground/70 disabled:opacity-50 ${large ? 'max-h-60 min-h-24 text-lg max-sm:max-h-36 max-sm:min-h-10 max-sm:px-3.5 max-sm:pt-2.5 max-sm:text-[15px]' : 'max-h-48 min-h-11 text-[15px]'}`} />
        <div className="flex items-center gap-2 px-2.5 pt-1 pb-2.5 max-sm:pt-0.5 max-sm:pb-2">
          <button type="button" disabled aria-label="附件和链接（即将开放）" title="附件和链接（即将开放）" className="flex size-9 items-center justify-center rounded-xl text-muted-foreground disabled:opacity-40 max-sm:size-8"><Paperclip className="size-4" /></button>
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{quotaNote(agent.quota)}</span>
          {agent.busy && <button type="button" onClick={agent.stop} aria-label="停止回答" title="停止回答" className="flex size-10 shrink-0 items-center justify-center rounded-xl border hover:bg-muted"><Square className="size-3.5 fill-current" /></button>}
          {agent.busy && agent.draft.trim() && !agent.queued && <button type="button" onClick={() => void agent.sendQueued()} aria-label="等这句答完再问" title="等这句答完再问" className="flex h-10 shrink-0 items-center justify-center rounded-xl border px-3 text-xs font-bold hover:bg-muted">答完再问</button>}
          {(!agent.busy || agent.draft.trim()) && <button type="submit" aria-label={agent.busy ? '停掉当前，回答这句' : '发送'} title={sendBlocked(agent.notice) ? '今天的次数用完了' : agent.busy ? '停掉当前，回答这句' : '发送'} disabled={locked || !agent.draft.trim()} className={`flex shrink-0 items-center justify-center bg-primary text-primary-foreground disabled:opacity-35 ${large ? 'size-11 rounded-full max-sm:size-9' : 'size-10 rounded-xl'}`}><ArrowUp className="size-[18px]" /></button>}
        </div>
      </form>
    </div>
  )
}

/** #350: 夹夹 is temporarily off or the quota call failed. The entry stays, and this screen retries. */
function Unavailable({ agent, signedIn, loginHref }: { agent: AgentApi; signedIn: boolean; loginHref: string }) {
  return (
    <section aria-label="问夹夹" className="mx-auto flex w-full max-w-200 flex-1 flex-col items-start justify-center gap-4 px-6 py-12">
      <Mascot mood="puzzled" size={64} />
      <h1 className="font-heading text-[28px] leading-tight">暂时连不上夹夹</h1>
      <p className="text-[15px] leading-relaxed text-muted-foreground">可能是网络或服务暂时出了问题，稍后再试。整理好的答案在<a href="/entries" className="font-bold text-link">知识库</a>里照常可以看。</p>
      <button type="button" onClick={agent.retryStatus} className="flex h-10 items-center gap-1.5 rounded-xl border bg-card px-4 text-sm font-bold"><RotateCw className="size-3.5" />重试</button>
      <SupportReport signedIn={signedIn} loginHref={loginHref} isAdmin={agent.isAdmin} />
    </section>
  )
}

/** Like reports at once. Dislike waits for a reason. The choice is stored per answer (#1204): it comes back after a
 * refresh, clicking it again does not clear it, and the vote can change once. */
/** The newest answer's feedback row is sticky, so it can sit on top of the text. The answer bubble keeps this much free space
 * under its last paragraph (the row's measured height, this until it is measured), and the row rests inside that space (#1489). */
const FEEDBACK_ROW_H = 52
const BUBBLE_PAD_Y = 12
const COLUMN_GAP = 8

function AnswerFeedback({ isAdmin, threadId, messageId, turnId, latest = false, nudge = false, rowHeight = FEEDBACK_ROW_H, onRowHeight }: { isAdmin: boolean; threadId?: string; messageId?: string; turnId?: string; latest?: boolean; nudge?: boolean; rowHeight?: number; onRowHeight?: (height: number) => void }) {
  const shown = useFeedbackImpression<HTMLSpanElement>({ surface: 'agent', threadId, messageId, turnId }, isAdmin)
  useEffect(() => {
    const el = shown.current
    if (!latest || !el || !onRowHeight || typeof ResizeObserver === 'undefined') return
    const measure = () => { if (el.offsetHeight > 0) onRowHeight(el.offsetHeight) }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [latest, onRowHeight, shown])
  const [selection, setSelection] = useState<AnswerFeedbackSelection>({ vote: null, reason: null })
  const [locked, setLocked] = useState(false)
  // The last choice the server confirmed (or none): a failed save puts the buttons back to it.
  const confirmed = useRef<{ selection: AnswerFeedbackSelection; locked: boolean }>({ selection: { vote: null, reason: null }, locked: false })
  const { vote, reason } = selection
  const voteId = canVote(turnId) ? turnId : undefined
  useEffect(() => {
    if (!voteId) return
    let live = true
    void loadVote(voteId).then(stored => { if (live && stored) { confirmed.current = { selection: selectionOf(stored), locked: stored.locked }; setSelection(confirmed.current.selection); setLocked(stored.locked) } })
    return () => { live = false }
  }, [voteId])
  const choose = (action: '赞' | '踩' | FeedbackReason) => {
    // Without a server turn id (an example, an old session) nothing is stored, so the old toggle stays.
    const next = voteId ? chooseStored(selection, action, locked) : { ...applyAnswerFeedback(selection, action), save: null }
    setSelection(next.selection)
    if (next.event) {
      const picked = next.event.vote === '踩' ? { reason: next.event.reason } : {}
      report(feedbackEvent(next.event.vote, { isAdmin, threadId, messageId, ...picked }))
    }
    if (next.save && voteId) void saveFeedback(voteId, next.save).then(out => {
      if (out.status === 'unavailable') {
        toast.error('反馈没发出去，稍后再试', { toasterId: FEEDBACK_TOASTER })
        setSelection(confirmed.current.selection); setLocked(confirmed.current.locked)
        return
      }
      confirmed.current = { selection: selectionOf(out.stored), locked: out.stored.locked }
      setSelection(confirmed.current.selection); setLocked(out.stored.locked)
    })
  }
  const button = (next: '赞' | '踩', Icon: typeof ThumbsUp) => (
    <button type="button" aria-pressed={vote === next} aria-label={next === '赞' ? '有用' : '没用'} disabled={locked && vote !== next} onClick={() => choose(next)} className={`flex size-8 items-center justify-center rounded-lg max-sm:size-11 disabled:opacity-40 ${vote === next ? 'bg-primary/30 text-primary hover:bg-primary/40' : 'text-muted-foreground hover:bg-muted'}`}><Icon className={vote === next ? 'size-3.5 fill-current' : 'size-3.5'} /></button>
  )
  // The newest answer keeps its buttons in reach while a long answer is read: they stick to the bottom of the list until the answer ends (#1464).
  return (
    <span ref={shown} data-feedback={latest ? 'latest' : 'answer'} style={latest ? { marginTop: -(rowHeight + COLUMN_GAP) } : undefined} className={`flex flex-col items-start gap-1.5 ${latest ? 'sticky bottom-0 rounded-b-[18px] bg-sky-soft px-2 py-1' : ''}`}>
      {nudge && !vote && <button type="button" onClick={() => choose('踩')} className="min-h-7 text-left text-[13px] text-link max-sm:min-h-11 max-sm:py-2.5">这条没帮上忙？点一下告诉夹夹</button>}
      <span className="flex items-center gap-1">{button('赞', ThumbsUp)}{button('踩', ThumbsDown)}{vote && <span className="ml-1 text-xs text-muted-foreground">{locked ? '谢谢反馈，已改选过一次' : '谢谢反馈，可以改选一次'}</span>}</span>
      {vote === '踩' && (
        <span role="group" aria-label="点踩的原因" className="flex flex-wrap gap-1.5">
          {FEEDBACK_REASONS.map(item => (
            <button key={item} type="button" aria-pressed={reason === item} onClick={() => choose(item)} className={`h-7 rounded-full border px-2.5 text-xs max-sm:h-11 max-sm:px-3.5 max-sm:text-sm ${reason === item ? 'border-foreground bg-muted font-bold' : 'bg-card text-muted-foreground hover:border-foreground/30'}`}>{item}</button>
          ))}
        </span>
      )}
    </span>
  )
}

const EXPORT_LABEL: Record<ExportScope, '全部轮次' | '最后几轮' | '只要回答'> = { all: '全部轮次', last: '最后几轮', answers: '只要回答' }
const done = (text: string) => toast.success(text, { toasterId: FEEDBACK_TOASTER })

/** #1462: copy the whole conversation, or take it away as Markdown. Built in the browser from the open
 * conversation: no request, no model call, no daily question spent. Phones share (or copy); desktops download a .md file. */
function ExportMenu({ agent }: { agent: AgentApi }) {
  const [open, setOpen] = useState(false), [scope, setScope] = useState<ExportScope>('all'), [copied, setCopied] = useState(false)
  const rounds = exportRounds(agent.thread).length
  const run = async (action: '复制' | '导出') => {
    const now = new Date()
    const text = buildMarkdown(agent.thread, { title: agent.title, origin: location.origin, now, scope })
    const name = exportFilename(agent.title || text.split('\n')[0].replace(/^#\s*/, ''), now)
    const track = (a: ExportAction) => report(exportEvent(a, EXPORT_LABEL[scope], rounds, agent.isAdmin))
    if (action === '复制') {
      try { await navigator.clipboard.writeText(text) } catch { toast.error('没能复制，试试导出 Markdown', { toasterId: FEEDBACK_TOASTER }); return }
      track('复制'); setCopied(true); window.setTimeout(() => setCopied(false), 1500); done('已复制整段对话'); return
    }
    if (matchMedia('(pointer: coarse)').matches && typeof navigator.share === 'function') {
      try { await navigator.share({ title: name, text }); track('分享'); return } catch (e) { if ((e as Error)?.name === 'AbortError') return }
    }
    const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }))
    const a = document.createElement('a'); a.href = url; a.download = name; document.body.append(a); a.click(); a.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    track('下载'); done('已导出 Markdown')
  }
  return (
    <span className="relative">
      <IconButton label="复制或导出对话" onClick={() => setOpen(o => !o)}>{copied ? <Check className="size-4" /> : <Download className="size-4" />}</IconButton>
      {open && (
        <div role="dialog" aria-label="复制或导出对话" className="absolute top-full right-0 z-20 mt-2 flex w-64 max-w-[calc(100vw-2.5rem)] flex-col gap-3 rounded-2xl border bg-card p-3 shadow-lg">
          <div role="radiogroup" aria-label="导出范围" className="flex flex-wrap gap-1.5">
            {EXPORT_SCOPES.map(s => (
              <button key={s.scope} type="button" role="radio" aria-checked={scope === s.scope} onClick={() => setScope(s.scope)}
                className={`h-8 rounded-full border px-3 text-xs ${scope === s.scope ? 'border-foreground bg-muted font-bold' : 'bg-card text-muted-foreground hover:border-foreground/30'}`}>{s.label}</button>
            ))}
          </div>
          <button type="button" onClick={() => void run('复制')} className="flex h-10 items-center justify-center gap-1.5 rounded-xl border text-sm font-bold hover:bg-muted"><Copy className="size-3.5" />复制整段对话</button>
          <button type="button" onClick={() => void run('导出')} className="flex h-10 items-center justify-center gap-1.5 rounded-xl bg-primary text-sm font-bold text-primary-foreground"><Download className="size-3.5" />导出 Markdown</button>
          <span className="text-xs leading-relaxed text-muted-foreground">不占每日次数，共 {rounds} 轮。</span>
        </div>
      )}
    </span>
  )
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return <button type="button" aria-label={label} title={label} onClick={onClick} className="flex size-9 shrink-0 items-center justify-center rounded-xl text-muted-foreground hover:bg-muted hover:text-foreground">{children}</button>
}


function WaitLine({ phase, startedAt }: { phase: WaitPhase; startedAt: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [])
  return <span role="status" className="tabular-nums">{waitLabel(phase, now - startedAt)}</span>
}

function CopyAnswer({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try { await navigator.clipboard.writeText(text) } catch { toast.error('没能复制', { toasterId: FEEDBACK_TOASTER }); return }
    setCopied(true); window.setTimeout(() => setCopied(false), 1500)
  }
  return <button type="button" aria-label={copied ? '已复制' : '复制回答'} title={copied ? '已复制' : '复制回答'} onClick={() => void copy()} className="flex size-8 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted max-sm:size-11">{copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}</button>
}

/** One chat bubble: thinking, live tool steps, the answer text and its cards, in the order they arrive. Also used for the answer under the /search results (#731). */
export function Message({ message: m, label, canRetry, onRetry, isAdmin, latest = false }: { message: AgentMessage; label: string; canRetry: boolean; onRetry: () => void; isAdmin: boolean; latest?: boolean }) {
  const [rowHeight, setRowHeight] = useState(FEEDBACK_ROW_H)
  if (m.role === 'user') return (
    <div id={`agent-msg-${m.id}`} className="flex flex-col items-end gap-1.5 transition-[opacity,translate] duration-200 ease-out starting:translate-y-1.5 starting:opacity-0">
      {label && <span className="self-start text-xs text-muted-foreground">示例：{label}，下面是夹夹当时的回答</span>}
      <div className="max-w-[88%] rounded-[18px_18px_4px_18px] bg-primary px-4 py-2.5 text-[15px] leading-relaxed text-primary-foreground whitespace-pre-wrap [overflow-wrap:anywhere]">{m.text}</div>
    </div>
  )
  const reserve = latest && m.state === 'done' && !!m.text && !m.fixed
  const live = m.state === 'streaming'
  return (
    <div id={`agent-msg-${m.id}`} data-agent-answer={latest ? 'latest' : undefined} className="flex items-start gap-2.5 transition-[opacity,translate] duration-200 ease-out starting:translate-y-1.5 starting:opacity-0">
      <Mascot mood={m.state === 'failed' ? 'puzzled' : 'calm'} size={30} className="mt-0.5" />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div style={reserve ? { paddingBottom: rowHeight + BUBBLE_PAD_Y } : undefined} className="prose-roomy rounded-[4px_18px_18px_18px] bg-sky-soft px-4 py-3">
          {m.run && <ThinkingBlock thinking={m.run.thinking} />}
          {m.run && <ToolTimeline tools={m.run.tools} live={live} />}
          {live && !m.text && !m.run && <span className="mb-2 flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" /><WaitLine phase={m.phase ?? 'thinking'} startedAt={m.startedAt ?? Date.now()} /></span>}
          {live && !!m.text && <span className="mb-2 flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />{OUTPUTTING}</span>}
          {m.text ? <SafeText text={m.text} onLink={(href, title) => { const source = citedSource(href, location.origin); if (source) report(sourceClickEvent({ ...source, title }, isAdmin)) }} /> : live
            ? null
            : m.state === 'stopped' ? <span className="text-sm text-muted-foreground">这一句没有答完。</span> : <span className="text-sm text-muted-foreground">没有收到回答。</span>}
          {!!m.run?.activities.length && <ActivityCards activities={m.run.activities} />}
        </div>
        {m.state === 'done' && m.text && !m.fixed && <AnswerFeedback isAdmin={isAdmin} threadId={m.threadId} messageId={m.trackId || m.id} turnId={m.trackId} latest={latest} nudge={m.nudge === true} rowHeight={rowHeight} onRowHeight={setRowHeight} />}
        {m.state === 'done' && m.text && !latest && <CopyAnswer text={m.text} />}
        {m.state === 'stopped' && <span className="text-xs text-muted-foreground">已停止</span>}
        {m.state === 'failed' && (
            <span className="flex items-center gap-2 text-xs text-muted-foreground">{m.reason === 'timeout' ? TIMED_OUT : '回答中断了'}
            {canRetry && <button type="button" onClick={onRetry} className="flex items-center gap-1 font-bold text-link"><RotateCw className="size-3" />重新问一次</button>}
          </span>
        )}
      </div>
    </div>
  )
}

/** One button on the empty 面经 page (#1335): opens the workspace with a question about how to submit. Nothing when 问夹夹 is unavailable. */
export function AskHowToSubmit({ prompt }: { prompt: string }) {
  const agent = useAgent()
  if (!agent?.available) return null
  return (
    <button type="button" onClick={() => { trackEntry(agent, '页面', '面经'); agent.ask(prompt) }} className="inline-flex h-11 items-center gap-2 self-start rounded-full border bg-card px-4 text-[15px] hover:border-filo-sky">
      <Mascot mood="calm" size={24} />问夹夹怎么投稿
    </button>
  )
}

/** 「带这篇问夹夹」 on a content page: carries `{ kind, id, title }` into the workspace, with a question filled in or none. */
export function AskChips({ context, className = '' }: { context: AgentContext; className?: string }) {
  const agent = useAgent()
  if (!agent?.available) return null
  const go = (prompt: string, entry: string) => { trackEntry(agent, entry, PAGE_KIND[context.kind]); agent.ask(prompt, context) }
  return (
    <div className={`flex flex-wrap items-center gap-2 ${className}`}>
      <button type="button" onClick={() => go('', '带这篇问')} className="press inline-flex h-10 items-center gap-2 rounded-full bg-primary px-4 text-sm font-bold text-primary-foreground">
        <Sparkles className="size-4" aria-hidden />带这篇问夹夹
      </button>
      {suggestions(context).map(s => (
        <button key={s.label} type="button" onClick={() => go(s.prompt, '页面')} className="h-10 rounded-full border bg-card px-3.5 text-sm hover:border-filo-sky">{s.label}</button>
      ))}
    </div>
  )
}
