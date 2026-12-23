import { useEffect, useRef, useState } from 'react'
import { MessageCircleQuestion, Square } from 'lucide-react'
import { Mascot } from '@/components/site/Mascot'
import { sendBlocked, stopServerTurn, type AgentNotice, type SearchSourceRef } from './agent'
import { runParts } from './agui/reducer.ts'
import { runAgent } from './agui/transport.ts'
import { agentEntryEvent, answerIdentity, report, runQuestionTracking, viewerTier } from './analytics'
import { usageAdmin } from './is-admin.ts'
import { LoginCtaLink } from './LoginCtaLink'
import { Message, NoticeLine } from './AgentPanel'
import { claimAutoAsk, searchAskMode, searchAskQuestion } from './search-ask'
import { useAccount } from './use-account'
import { useAgent, type AgentMessage } from './use-agent'

/** 「让夹夹回答」 under the /search results (#731). The search query is the question and the results
 * the reader sees go along as `sources`, so the answer can cite them. With no results a signed-in
 * reader's answer starts by itself (once per query in this tab); a visitor starts it, since it spends
 * the one free question. */
export function SearchAsk({ q, sources, settled, empty, forced, loginHref }: { q: string; sources: SearchSourceRef[]; settled: boolean; empty: boolean; forced: boolean; loginHref: string }) {
  const agent = useAgent(), account = useAccount()
  const signedIn = account.state === 'in'
  const [answer, setAnswer] = useState<AgentMessage | null>(null)
  const [threadId, setThreadId] = useState<string | null>(null)
  const [notice, setNotice] = useState<AgentNotice | null>(null)
  const abort = useRef<AbortController | null>(null), runningTurn = useRef<string | null>(null)
  useEffect(() => () => abort.current?.abort(), [])
  const mode = agent?.available && !account.loading ? searchAskMode({ settled, empty, forced, signedIn, quota: agent.quota }) : null
  const busy = answer?.state === 'streaming'

  const start = async () => {
    if (!agent || busy) return
    const text = searchAskQuestion(q)
    if (!text) return
    const id = `search-${Date.now().toString(36)}`
    setNotice(null)
    setAnswer({ id, role: 'agent', text: '', state: 'streaming', phase: 'thinking', startedAt: Date.now() })
    const controller = new AbortController()
    const ownTurn = crypto.randomUUID()
    abort.current = controller; runningTurn.current = ownTurn
    const out = await runQuestionTracking(
      runAgent(text, { sources, turnId: ownTurn }, controller.signal, (run, phase) => setAnswer(m => m && { ...m, text: run.text, phase: phase ?? undefined, run: runParts(run) })),
      viewerTier(signedIn, account.me?.tier), text, report,
      { isAdmin: () => usageAdmin(), origin: location.origin, messageId: id, fromSearch: true, contextCount: sources.length },
    )
    abort.current = null; runningTurn.current = null
    if (out.status === 'refused') { setAnswer(null); setNotice(out.notice) }
    else {
      const tracked = answerIdentity({ threadId: out.threadId, messageId: id, turnId: out.turnId })
      setAnswer(m => m && { ...m, text: out.text, state: out.status, phase: undefined, trackId: tracked.message_id, threadId: tracked.thread_id, ...(out.reason ? { reason: out.reason } : {}), ...(out.run ? { run: out.run } : {}) })
      if (out.status === 'done' && out.threadId && signedIn) setThreadId(out.threadId)
    }
    agent.asked()
  }
  const click = () => { if (agent) report(agentEntryEvent('搜索', agent.isAdmin)); void start() }

  useEffect(() => {
    if (mode === 'auto' && !answer && claimAutoAsk(q)) void start()
    // Only the first settled `auto` for this query; start reads the latest props itself.
  }, [mode, q])

  if (!agent?.available || !mode) return null
  const open = mode !== 'collapsed' || !!answer || !!notice
  const login = notice?.kind === 'login' || (mode === 'login' && !answer)
  return (
    <section aria-labelledby="search-ask-title" className={`flex flex-col gap-4 rounded-[22px] border p-6 max-sm:p-4.5 ${open ? 'bg-card' : 'bg-sky-soft/60'}`}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <Mascot mood={empty ? 'curious' : 'calm'} size={44} />
        <div className="flex min-w-0 flex-[1_1_260px] flex-col gap-1">
          <h2 id="search-ask-title" className="font-heading text-[22px] leading-tight">让夹夹回答</h2>
          <p className="text-[15px] leading-relaxed text-muted-foreground">
            {empty ? '搜索没有找到结果。夹夹会直接回答，用到整理好的答案时会附上来源。' : sources.length ? `没找到想要的？夹夹会带着上面的前 ${sources.length} 条结果来回答，并标出用了哪几条。` : '没找到想要的？让夹夹直接回答。'}
          </p>
        </div>
        {!answer && !login && (mode === 'collapsed' || mode === 'offer' || notice) && (
          <button type="button" onClick={click} disabled={sendBlocked(notice)} className="flex h-11 shrink-0 items-center gap-2 rounded-xl bg-primary px-5 text-[15px] font-bold text-primary-foreground disabled:opacity-40 max-sm:w-full max-sm:justify-center">
            <MessageCircleQuestion className="size-4" />{mode === 'offer' ? '免费问夹夹一次' : '让夹夹回答'}
          </button>
        )}
        {busy && (
          <button type="button" onClick={() => { abort.current?.abort(); setAnswer(m => m && { ...m, state: 'stopped', phase: undefined }); void stopServerTurn(runningTurn.current) }} className="flex h-10 shrink-0 items-center gap-2 rounded-xl border px-4 text-sm hover:bg-muted"><Square className="size-3 fill-current" />停止</button>
        )}
      </div>
      {notice && !login && <p role="alert" className="rounded-xl bg-coral-soft px-3.5 py-2.5 text-[13px] leading-relaxed"><NoticeLine notice={notice} onDone={() => setNotice(null)} /></p>}
      {login && (
        <div className="flex flex-wrap items-center gap-3 rounded-2xl bg-secondary px-4.5 py-3.5">
          <span className="flex-[1_1_260px] text-[14px] leading-relaxed">{notice?.kind === 'login' ? notice.text : '访客的免费一次已经用过了。登录后每天都能问，还能接着追问。'}</span>
          <LoginCtaLink source="quota_exhausted" href={loginHref} className="press flex h-10 items-center rounded-xl bg-primary px-4 text-sm font-bold text-primary-foreground no-underline">登录后让夹夹回答</LoginCtaLink>
        </div>
      )}
      {answer && (
        <div className="flex flex-col gap-3">
          <Message message={answer} label="" canRetry={!busy} onRetry={() => void start()} isAdmin={agent.isAdmin} latest />
          {answer.state === 'done' && (signedIn && threadId
            ? <button type="button" onClick={() => { report(agentEntryEvent('接着问', agent.isAdmin)); void agent.openThread({ id: threadId, title: searchAskQuestion(q) }) }} className="ml-10 flex h-9 w-fit items-center rounded-full border bg-card px-4 text-sm font-bold hover:border-filo-sky">接着问</button>
            : !signedIn && <span className="ml-10 text-[13px] text-muted-foreground">想接着追问？<LoginCtaLink source="answer_followup" href={loginHref} className="font-bold text-link">登录</LoginCtaLink>后每天都能问。</span>)}
        </div>
      )}
    </section>
  )
}
