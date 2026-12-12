// State of the 问夹夹 side chat (#227). One instance lives in PublicSite, outside the page, so the
// conversation and a streaming answer survive navigation; pages reach it through AgentCtx. A signed-in
// reader's conversation is a thread (#296): the panel keeps the current thread's id, so follow-ups
// land in it, and the workspace Inbox opens any thread here.
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { runParts, type RunParts } from './agui/reducer.ts'
import { isCanvasKind } from './agui/events.ts'
import { runAgent } from './agui/transport.ts'
import { CANVAS_AUTO_OPEN_QUERY, openCanvas } from './canvas.ts'
import { navigate } from './router.ts'
import { parseRoute, threadHref } from './route.ts'
import { useResource } from '@/use-resource'
import { agentOffersRetry, agentStatus, deletedOpen, deletePath, hasReadMark, hideBindCode, isQuota, MAX_MESSAGE, nextAction, qqPrivateOff, quotaHeldOnSend, readOnlyThread, sameQuestionAgain, sendBlocked, shownQuota, stopOnLeave, stopServerTurn, type NextChoice, type AgentContext, type AgentNotice, type AgentQuota, type RecentQuestion, type ThreadSummary, type ThreadTurn, type WaitPhase } from './agent'
import { answerIdentity, repeatAskEvent, report, runQuestionTracking, viewerTier, type AccountTier } from './analytics'
import { nudgeTarget } from './answer-feedback'
import { usageAdmin } from './is-admin.ts'

export type AgentMessage = { id: string; role: 'user' | 'agent'; text: string; state: 'streaming' | 'done' | 'stopped' | 'failed'; example?: string; nudge?: boolean; trackId?: string; fixed?: boolean; threadId?: string; phase?: WaitPhase; reason?: 'timeout'; startedAt?: number; /** Thinking, tool steps and activities of this answer. */ run?: RunParts }
export type AgentApi = ReturnType<typeof useAgentChat>

// Per-viewer conveniences only: the thread for this tab and the unsent question (it survives the login
// round trip, which may open a new tab).
const THREAD = 'qqbot.agentThread', THREAD_ID = 'qqbot.agentThreadId', DRAFT = 'qqbot.agentDraft'
const load = (storage: () => Storage, key: string) => { try { return storage().getItem(key) } catch { return null } }
const save = (storage: () => Storage, key: string, value: string | null) => { try { if (value === null) storage().removeItem(key); else storage().setItem(key, value) } catch { /* storage blocked */ } }
const session = () => sessionStorage, local = () => localStorage

function restoreThread(): AgentMessage[] {
  try {
    const items = JSON.parse(load(session, THREAD) ?? '[]') as AgentMessage[]
    return Array.isArray(items) ? items.map(m => m.state === 'streaming' ? { ...m, state: 'stopped' } : m) : []
  } catch { return [] }
}
let seq = 0
const nextId = () => `${Date.now().toString(36)}-${(seq++).toString(36)}`
/** A stored thread as panel messages, oldest first. */
export const turnsToMessages = (turns: ThreadTurn[], threadId = ''): AgentMessage[] =>
  turns.flatMap(t => [{ id: `${t.id}-q`, role: 'user' as const, text: t.question, state: 'done' as const }, { id: `${t.id}-a`, role: 'agent' as const, text: t.answer, state: 'done' as const, trackId: t.id, threadId }])
/** The conversation lives in the workspace: asking or opening a thread from any other page goes there. */
const onWorkspace = () => typeof location === 'undefined' || parseRoute(location.pathname, location.search).page === 'home'
const markRead = (id: string) => fetch(`/api/agent/threads/${encodeURIComponent(id)}/read`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {})

export function useAgentChat(signedIn: boolean, accountTier?: AccountTier, isAdmin = false, accountId = '') {
  const [quotaRev, setQuotaRev] = useState(0)
  // A failed quota read, including a 404 while the web agent is temporarily off, keeps the entry (#350).
  const quotaRes = useResource<AgentQuota>('/api/agent/quota', { validate: isQuota, revision: quotaRev * 2 + (signedIn ? 1 : 0) })
  // Spent when the question is sent. A refusal puts the count back; a counted failure stays until refetch.
  const [heldRemaining, setHeldRemaining] = useState<number | null>(null)
  const quota = shownQuota(quotaRes.data ?? null, heldRemaining), status = agentStatus(quotaRes)
  // #901: QQ private chat is off, so the QQ thread is history only.
  const qqOff = qqPrivateOff(quotaRes.data)
  useEffect(() => {
    if (heldRemaining !== null && quotaRes.data && quotaRes.data.remaining <= heldRemaining) setHeldRemaining(null)
  }, [quotaRes.data, heldRemaining])
  const [thread, setThread] = useState<AgentMessage[]>(restoreThread)
  const threadRef = useRef(thread)
  threadRef.current = thread
  const [threadId, setThreadIdState] = useState<string | null>(() => load(session, THREAD_ID))
  const threadIdRef = useRef(threadId)
  const signedInRef = useRef(signedIn)
  signedInRef.current = signedIn
  const accountIdRef = useRef(accountId)
  accountIdRef.current = accountId
  // The latest answered question for this account, kept only in memory so a repeat can be spotted without a model call (#1709).
  const latestAsk = useRef<RecentQuestion | null>(null)
  // An answer that finished before the account id was known. Applied with that id once sign-in settles; never prompted while signed out.
  const pendingAsk = useRef<{ text: string; at: number; answerId: string } | null>(null)
  const pendingThread = useRef<{ id: string; title: string } | null>(null)
  const [repeat, setRepeat] = useState<RecentQuestion | null>(null)
  const repeatRef = useRef<RecentQuestion | null>(null)
  const [title, setTitle] = useState('')
  // Bumped after every answer or opened thread, so the Inbox refreshes its list and unread marks.
  const [activity, setActivity] = useState(0)
  const [draft, setDraftState] = useState(() => load(local, DRAFT) ?? '')
  const [notice, setNotice] = useState<AgentNotice | null>(null)
  const [busy, setBusy] = useState(false)
  const [page, setPage] = useState<AgentContext | null>(null)
  const [dismissed, setDismissed] = useState('')
  const [focusKey, setFocusKey] = useState(0)
  const abort = useRef<AbortController | null>(null)
  // #1331: which turn is current (a stopped turn's late result must not touch the next one), the answer being
  // streamed, the stop request in flight (the next question waits for it), and the one question that may wait.
  const turnSeq = useRef(0), runningAnswer = useRef<string | null>(null), runningTurn = useRef<string | null>(null), stopping = useRef<Promise<unknown> | null>(null)
  const [queued, setQueued] = useState<string | null>(null)
  const queuedRef = useRef<string | null>(null)
  const setQueue = (text: string | null) => { queuedRef.current = text; setQueued(text) }
  // Enter pressed while one question already waits: the waiting one keeps its place and this one goes right after it.
  const laterRef = useRef<string | null>(null)
  const wasSignedIn = useRef(signedIn)

  const key = (c: AgentContext) => `${c.kind}:${c.id}`
  // A page carried into the workspace ("带这篇问夹夹") stays attached after the reader leaves that page.
  const [carried, setCarried] = useState<AgentContext | null>(null)
  const about = page ?? carried
  const attached = about && key(about) !== dismissed ? about : null
  const readOnly = readOnlyThread(threadId, qqOff)
  useEffect(() => { save(session, THREAD, thread.length ? JSON.stringify(thread.slice(-40)) : null) }, [thread])
  const setThreadId = useCallback((id: string | null) => { threadIdRef.current = id; setThreadIdState(id); save(session, THREAD_ID, id) }, [])
  const rememberThread = (id: string, titleText: string) => {
    // The account may still be loading when the answer returns. Keep the id until it settles (#1709).
    if (!signedInRef.current) { pendingThread.current = { id, title: titleText }; return }
    pendingThread.current = null
    if (!threadIdRef.current) setTitle(titleText)
    setThreadId(id)
  }
  // Signing out on a shared computer should not leave the conversation behind.
  useEffect(() => {
    if (wasSignedIn.current && !signedIn) {
      abort.current?.abort(); setThread([]); threadRef.current = []; setThreadId(null); setTitle(''); setNotice(null); setDraftState(''); save(local, DRAFT, null)
      latestAsk.current = null; pendingAsk.current = null; pendingThread.current = null; repeatRef.current = null; setRepeat(null)
    }
    wasSignedIn.current = signedIn
  }, [signedIn, setThreadId])
  useEffect(() => {
    if (!signedIn || !accountId) return
    const pending = pendingThread.current
    if (pending) {
      pendingThread.current = null
      // This turn was sent before the account finished loading, so it did not use a stored id.
      if (threadIdRef.current !== pending.id) { setTitle(pending.title); setThreadId(pending.id) }
    }
    const ask = pendingAsk.current
    if (!ask) return
    pendingAsk.current = null
    latestAsk.current = { text: ask.text, at: ask.at, accountKey: accountId, answerId: ask.answerId }
  }, [signedIn, accountId, setThreadId])

  const setDraft = useCallback((value: string) => { setDraftState(value); save(local, DRAFT, value || null) }, [])
  const sendRef = useRef<(raw?: string, choice?: NextChoice, stopFirst?: boolean, bypassRepeat?: boolean) => Promise<void>>(async () => {})
  const draftRef = useRef(draft)
  draftRef.current = draft
  const update = (id: string, patch: Partial<AgentMessage>) => setThread(t => t.map(m => m.id === id ? { ...m, ...patch } : m))

  // Refresh, close or navigate away mid-answer: free the lock now instead of waiting for it to expire (#1331).
  useEffect(() => {
    const leave = () => { if (abort.current) stopOnLeave(runningTurn.current) }
    window.addEventListener('pagehide', leave)
    return () => window.removeEventListener('pagehide', leave)
  }, [])

  /** Stop the running turn for real: end the stream, mark the message stopped now, tell the server. */
  const stopRunning = () => {
    const id = runningAnswer.current, turnId = runningTurn.current
    abort.current?.abort()
    if (id) update(id, { state: 'stopped', phase: undefined })
    stopping.current = stopServerTurn(turnId)
    return stopping.current
  }
  const send = async (raw: string = draft, choice: NextChoice = 'replace', stopFirst = false, bypassRepeat = false) => {
    if (sendBlocked(notice)) return
    const text = raw.trim()
    if (!text || readOnly) return
    if ([...text].length > MAX_MESSAGE) { setNotice({ kind: 'invalid', text: `问题不能超过 ${MAX_MESSAGE} 字。` }); return }
    const accountKey = signedInRef.current ? accountIdRef.current : ''
    const again = bypassRepeat ? null : sameQuestionAgain(latestAsk.current, text, accountKey, Date.now())
    if (again) {
      // Count the prompt once per showing. The question text stays out of the event (#1709).
      if (!repeatRef.current) report(repeatAskEvent(isAdmin))
      repeatRef.current = again
      setRepeat(again)
      return
    }
    if (repeatRef.current) { repeatRef.current = null; setRepeat(null) }
    const action = nextAction(!!abort.current, queuedRef.current !== null, choice)
    if (action === 'queue-full') { setNotice({ kind: 'busy', text: '已经有一句在等了。等它发出去，或先取消它。' }); return }
    if (action === 'queue') { setNotice(null); setQueue(text); setDraft(''); return }
    if (action === 'replace' && queuedRef.current !== null && !stopFirst) {
      // Do not let the newest sentence jump ahead of the one already waiting: stop the running answer, the waiting one goes next, this one after it.
      laterRef.current = text; setNotice(null); setDraft('')
      await stopRunning()
      return
    }
    if (action === 'replace') await stopRunning()
    else if (stopFirst) await stopServerTurn(runningTurn.current)
    else await stopping.current
    stopping.current = null
    const question: AgentMessage = { id: nextId(), role: 'user', text, state: 'done' }
    const answer: AgentMessage = { id: nextId(), role: 'agent', text: '', state: 'streaming', phase: 'thinking', startedAt: Date.now() }
    setNotice(null); setDraft(''); setHeldRemaining(quotaHeldOnSend(quotaRes.data ?? null)); const nudgeId = nudgeTarget(thread, text)
    setThread(t => {
      const next = [...(nudgeId ? t.map(m => m.id === nudgeId ? { ...m, nudge: true } : m) : t), question, answer]
      threadRef.current = next
      return next
    }); setBusy(true)
    const controller = new AbortController(), turn = ++turnSeq.current
    const ownTurn = crypto.randomUUID()
    abort.current = controller; runningAnswer.current = answer.id; runningTurn.current = ownTurn
    // 提问 is recorded when the turn settles, so it can carry retrieved and the same answer id as feedback.
    // is_admin is usageAdmin(), the same boolean 问夹夹入口 and 回答反馈 read from agent.isAdmin.
    // Read the id now, not from the render that created send: the previous answer may have just stored it (#1709).
    const liveThread = signedInRef.current ? threadIdRef.current : null
    const knownThread = liveThread ?? ''
    const shownCanvas = new Set<string>()
    const out = await runQuestionTracking(
      runAgent(text, { context: attached, threadId: liveThread, turnId: ownTurn }, controller.signal, (run, phase) => {
        update(answer.id, { text: run.text, phase: phase ?? undefined, run: runParts(run) })
        // An interactive view or MCP App opens the canvas once, where it fits beside the conversation.
        for (const activity of run.activities) {
          if (!isCanvasKind(activity.kind) || shownCanvas.has(activity.id)) continue
          shownCanvas.add(activity.id)
          if (typeof matchMedia === 'function' && matchMedia(CANVAS_AUTO_OPEN_QUERY).matches) openCanvas(activity)
        }
      }),
      viewerTier(signedIn, accountTier), text, report,
      { isAdmin: () => usageAdmin(), origin: typeof location !== 'undefined' ? location.origin : '', threadId: knownThread, messageId: answer.id },
    )
    const current = turn === turnSeq.current
    if (current) { abort.current = null; runningAnswer.current = null; runningTurn.current = null; setBusy(false) }
    if (out.status === 'refused') {
      // Nothing was answered: take the question back into the box so it is not lost (login, quota…).
      setHeldRemaining(null)
      setThread(t => {
        const next = t.filter(m => m.id !== question.id && m.id !== answer.id)
        threadRef.current = next
        return next
      })
      if (current) { setDraft(text); setNotice(out.notice) }
      // The thread was deleted or no longer ours: the next send starts a new one.
      if (out.notice.kind === 'gone') { setThreadId(null); setTitle('') }
    } else {
      const tracked = answerIdentity({ threadId: out.threadId || knownThread, messageId: answer.id, turnId: out.turnId })
      if (out.fixed) update(question.id, { text: hideBindCode(text) })
      update(answer.id, { text: out.text, state: out.status, ...(out.fixed ? { fixed: true } : {}), trackId: tracked.message_id, threadId: tracked.thread_id, phase: undefined, ...(out.reason ? { reason: out.reason } : {}), ...(out.run ? { run: out.run } : {}) })
      if (out.status === 'done' && out.text) {
        const key = signedInRef.current ? accountIdRef.current : ''
        const asked = { text, at: Date.now(), answerId: answer.id }
        if (key) latestAsk.current = { ...asked, accountKey: key }
        else pendingAsk.current = asked
      }
      if (out.status === 'done' && out.threadId) rememberThread(out.threadId, text)
    }
    setQuotaRev(r => r + 1)
    setActivity(a => a + 1)
    // The waiting question goes out once this turn is over, however it ended (stopped, failed, done).
    const waiting = queuedRef.current
    if (current && waiting !== null) {
      const later = laterRef.current; laterRef.current = null
      setQueue(later)
      if (out.status === 'refused') { if (!draftRef.current) setDraft(waiting) } else setTimeout(() => void sendRef.current(waiting), 0) // after the render that carries this turn's thread id
    }
  }
  sendRef.current = send
  const jumpToRepeat = () => {
    const id = repeatRef.current?.answerId
    repeatRef.current = null
    setRepeat(null)
    if (!id || typeof document === 'undefined') return
    document.getElementById(`agent-msg-${id}`)?.scrollIntoView({ block: 'nearest' })
  }
  /** The prompt is not a block: the reader can send the same question again. */
  const sendAnyway = () => { repeatRef.current = null; setRepeat(null); void sendRef.current(draftRef.current, 'replace', false, true) }
  const stop = () => { void stopRunning() }
  /** The busy notice's button: free the server's lock, then send what is in the box. */
  const stopAndSend = () => send(draft, 'replace', true)
  const sendQueued = (text: string = draft) => send(text, 'queue')
  const cancelQueued = () => { laterRef.current = null; if (queuedRef.current !== null && !draftRef.current) setDraft(queuedRef.current); setQueue(null) }
  /** Ask the last question again after an answer was cut off. */
  const retry = () => {
    let last = thread.length - 1
    while (last >= 0 && thread[last].role !== 'user') last--
    if (last < 0 || busy) return
    const text = thread[last].text
    setThread(t => t.slice(0, last))
    void send(text)
  }
  /** 新对话: the next question starts a new thread with its own memory. */
  const reset = () => { if (abort.current) void stopRunning(); setCarried(null); laterRef.current = null; setQueue(null); threadRef.current = []; setThread([]); setThreadId(null); setTitle(''); setNotice(null); repeatRef.current = null; setRepeat(null) }
  /** Open one of the reader's threads in the panel (from the Inbox), and mark a web thread read. */
  const openThread = async (summary: Pick<ThreadSummary, 'id' | 'title'>) => {
    if (busy) return
    setNotice(null); setThreadId(summary.id); setTitle(summary.title); setThread([])
    if (typeof location !== 'undefined' && location.pathname !== threadHref(summary.id)) navigate(threadHref(summary.id))
    const r = await fetch(`/api/agent/threads/${encodeURIComponent(summary.id)}`, { credentials: 'same-origin' }).catch(() => null)
    const data = await r?.json().catch(() => null) as { turns?: ThreadTurn[] } | null
    if (r?.ok && Array.isArray(data?.turns)) setThread(turnsToMessages(data.turns, summary.id))
    else setNotice({ kind: 'failed', text: '这个对话没有打开，稍后再试。' })
    if (hasReadMark(summary.id)) void markRead(summary.id).then(() => setActivity(a => a + 1))
    setFocusKey(k => k + 1)
  }
  /** Delete one web thread, or all of them (#225). The side chat starts over when its thread went, and the Inbox refreshes. */
  const remove = async (id?: string): Promise<{ ok: true; deleted: number } | { ok: false; error: string }> => {
    const r = await fetch(deletePath(id), { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => null)
    const data = await r?.json().catch(() => null) as { deleted?: unknown; error?: unknown } | null
    if (!r?.ok) return { ok: false, error: typeof data?.error === 'string' ? data.error : '删除失败，请稍后再试' }
    if (deletedOpen(threadId, id)) reset()
    setActivity(a => a + 1)
    return { ok: true, deleted: typeof data?.deleted === 'number' ? data.deleted : 0 }
  }
  /** From a page: the workspace with a prompt in the box, about that page. The reader sends it. */
  const ask = (prompt: string, context?: AgentContext) => {
    // The read-only QQ thread has no box: the question starts a new web conversation (#901).
    if (readOnly) { abort.current?.abort(); setThread([]); setThreadId(null); setTitle('') }
    if (context) { setCarried(context); setDismissed('') }
    setDraft(prompt); setNotice(null); setFocusKey(k => k + 1)
    if (!onWorkspace()) navigate('/')
  }
  /** A question members already asked and 夹夹's recorded answer: shows what it can do, costs nothing. */
  const showExample = (question: string, answer: string, label: string) => {
    setThread(t => [...t, { id: nextId(), role: 'user', text: question, state: 'done', example: label }, { id: nextId(), role: 'agent', text: answer, state: 'done', example: label }])
  }

  return {
    available: status === 'on', status, shown: status === 'on' || agentOffersRetry(status), retryStatus: quotaRes.retry, quota, isAdmin, qqPrivateOff: qqOff, readOnly,
    thread, threadId, title, activity, draft, setDraft, notice, setNotice, busy, focusKey,
    page, setPage, attached, detach: () => about && setDismissed(key(about)),
    send, sendQueued, stopAndSend, queued, cancelQueued, stop, retry, reset, ask, showExample, openThread, remove,
    repeat, jumpToRepeat, sendAnyway,
    /** After a question asked outside the panel (#731, /search): reread the quota and the Inbox. */
    asked: () => { setQuotaRev(r => r + 1); setActivity(a => a + 1) },
  }
}

export const AgentCtx = createContext<AgentApi | null>(null)
export const useAgent = () => useContext(AgentCtx)

/** Tell the panel which page the reader is on, so it can suggest questions about it and send it along. */
export function useAgentPage(context: AgentContext | null) {
  const setPage = useContext(AgentCtx)?.setPage
  const kind = context?.kind, id = context?.id, title = context?.title
  useEffect(() => {
    if (!setPage || !kind || !id || title === undefined) return
    setPage({ kind, id, title })
    return () => setPage(null)
  }, [setPage, kind, id, title])
}
