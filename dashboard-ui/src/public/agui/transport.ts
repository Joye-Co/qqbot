// One 问夹夹 question over AG-UI: a RunAgentInput POST, the SSE body read with fetch + ReadableStream, every frame folded
// by `reduceAguiEvent`, and the outcome in the shape the conversation state expects (`ChatOutcome`).
import { refusal, type AgentContext, type AgentNotice, type ChatOutcome, type SearchSourceRef } from '../agent.ts'
import { isAnswerProvider } from '../analytics.ts'
import { aguiFrames, type AguiEvent } from './events.ts'
import { initialRun, reduceAguiEvent, runParts, runPhase, type RunState } from './reducer.ts'

/** The native endpoint (#74). Until it is deployed, a 404/405 without a business code falls back to the AG-UI endpoint
 * the server already has, which speaks the same events and takes the same body. */
export const AGENT_RUN_PATH = '/api/agent/run'
export const AGENT_AGUI_PATH = '/api/agent/ag-ui'
/** The chat thread travels as `state.jiajiaThreadId` and comes back in RUN_FINISHED.result. */
export const THREAD_STATE_KEY = 'jiajiaThreadId'

export type RunAt = { context?: AgentContext | null; threadId?: string | null; sources?: SearchSourceRef[] | null; turnId?: string }
export type RunUpdate = (run: RunState, phase: 'thinking' | 'search' | null) => void
export type RunOptions = { fetchImpl?: typeof fetch; now?: () => number; endpoints?: readonly string[] }

let nativeMissing = false
/** Forget that the native endpoint was missing (tests, and a deploy picked up by a fresh page). */
export const resetEndpointProbe = () => { nativeMissing = false }

export function runInput(text: string, at: RunAt, runId: string, messageId: string) {
  return {
    threadId: at.threadId || runId, runId,
    state: at.threadId ? { [THREAD_STATE_KEY]: at.threadId } : {},
    messages: [{ id: messageId, role: 'user', content: text }],
    tools: [], context: [],
    forwardedProps: {
      ...(at.context ? { context: { kind: at.context.kind, id: at.context.id } } : {}),
      ...(at.sources ? { sources: at.sources.map(s => ({ kind: s.kind, id: s.id })) } : {}),
      ...(at.turnId ? { turnId: at.turnId } : {}),
    },
  }
}

/** RUN_ERROR codes the server sends before any answer, read as the same refusal an HTTP error would be. */
export function runErrorNotice(code: string, message: string, begun: boolean): { notice: AgentNotice; http429: boolean } | null {
  const said = message.trim()
  const map: Record<string, [number, Record<string, unknown>]> = {
    quota_exceeded: [429, { error: said, code: 'quota' }], busy: [429, { error: said, code: 'busy' }], rate_limited: [429, { error: said, code: 'rate_limited' }],
    login_required: [401, { code: 'login' }], not_found: [404, { code: 'not_found' }], invalid_request: [400, { error: said }],
  }
  const known = map[code]
  if (known) return { notice: refusal(known[0], known[1]), http429: known[0] === 429 }
  if (begun) return null
  // A failure before the stream begun is a refusal, worded by its HTTP equivalent.
  const status = ({ timeout: 504, failed: 502, content_refused: 502, unavailable: 503, forbidden: 403 } as Record<string, number>)[code] ?? 502
  return { notice: refusal(status, { error: said || undefined, code }), http429: false }
}

const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : undefined
const text = (v: unknown) => typeof v === 'string' && v.trim() ? v.trim() : undefined

/** The outcome of a run that reached RUN_FINISHED. */
function finished(run: RunState, timing: { firstTokenMs?: number; totalMs: number }): ChatOutcome {
  const r = run.result ?? {}
  const retrieved = num(r.retrieved)
  const parts = runParts(run)
  return {
    status: 'done', text: run.text, firstTokenMs: timing.firstTokenMs ?? timing.totalMs, totalMs: timing.totalMs,
    ...(num(r.remaining) !== undefined && { remaining: num(r.remaining) }),
    ...(text(r[THREAD_STATE_KEY]) && { threadId: text(r[THREAD_STATE_KEY]) }),
    ...(text(r.turnId) && { turnId: text(r.turnId) }),
    ...(retrieved !== undefined && retrieved >= 0 && { retrieved: Math.round(retrieved) }),
    ...(r.fixed === true && { fixed: true as const }),
    ...(isAnswerProvider(r.provider) && { provider: r.provider }),
    ...(parts && { run: parts }),
  }
}

async function post(endpoint: string, body: string, signal: AbortSignal, fetchImpl: typeof fetch) {
  return fetchImpl(endpoint, { method: 'POST', credentials: 'same-origin', signal, headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' }, body })
}

/** Ask one question. `onUpdate` gets every new run state with the wait phase (null once text arrived). */
export async function runAgent(question: string, at: RunAt, signal: AbortSignal, onUpdate: RunUpdate, options: RunOptions = {}): Promise<ChatOutcome> {
  const fetchImpl = options.fetchImpl ?? fetch, now = options.now ?? Date.now
  const started = now()
  const elapsed = () => Math.max(0, Math.round(now() - started))
  const runId = crypto.randomUUID()
  const body = JSON.stringify(runInput(question, at, runId, crypto.randomUUID()))
  const endpoints = options.endpoints ?? (nativeMissing ? [AGENT_AGUI_PATH] : [AGENT_RUN_PATH, AGENT_AGUI_PATH])

  let res: Response | undefined
  try {
    for (const [i, endpoint] of endpoints.entries()) {
      res = await post(endpoint, body, signal, fetchImpl)
      const last = i === endpoints.length - 1
      if (last || (res.status !== 404 && res.status !== 405)) break
      const payload = await res.clone().json().catch(() => null) as { code?: unknown } | null
      if (payload?.code) break
      if (endpoint === AGENT_RUN_PATH) nativeMissing = true
    }
  } catch {
    return signal.aborted ? { status: 'stopped', text: '' } : { status: 'refused', text: '', notice: { kind: 'failed', text: '网络连接失败，检查一下网络再试。' } }
  }
  if (!res || !res.ok || !res.body || !(res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const payload = await res?.json().catch(() => null) ?? null
    const status = !res ? 502 : res.ok ? 502 : res.status
    return { status: 'refused', text: '', notice: refusal(status, payload, res?.headers.get('retry-after')), ...(status === 429 ? { httpStatus: 429 as const } : {}) }
  }

  let run = initialRun(), firstTokenMs: number | undefined, begun = false
  const stopped = (): ChatOutcome => ({ status: 'stopped', text: run.text, ...(runParts(run) && { run: runParts(run) }) })
  const reader = res.body.getReader(), decoder = new TextDecoder(), frames = aguiFrames()
  const onAbort = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    for (;;) {
      if (signal.aborted) return stopped()
      const { value, done } = await reader.read()
      if (signal.aborted) return stopped()
      if (done) break
      for (const ev of frames(decoder.decode(value, { stream: true }))) {
        const next = reduceAguiEvent(run, ev as AguiEvent, now())
        if (ev.type !== 'RUN_STARTED' && ev.type !== 'RUN_ERROR') begun = true
        if (next === run) continue
        if (!run.text && next.text && firstTokenMs === undefined) firstTokenMs = elapsed()
        run = next
        if (run.status === 'error') {
          const code = run.error?.code ?? 'failed'
          if (code === 'aborted') return stopped()
          const refused = !run.text ? runErrorNotice(code, run.error?.message ?? '', begun) : null
          if (refused) return { status: 'refused', text: '', notice: refused.notice, ...(refused.http429 ? { httpStatus: 429 as const } : {}) }
          return { status: 'failed', text: run.text, ...(code === 'timeout' ? { reason: 'timeout' as const } : {}), ...(runParts(run) && { run: runParts(run) }) }
        }
        onUpdate(run, run.text ? null : runPhase(run))
        if (run.status === 'finished') return finished(run, { firstTokenMs, totalMs: elapsed() })
      }
    }
  } catch {
    return signal.aborted ? stopped() : { status: 'failed', text: run.text, ...(runParts(run) && { run: runParts(run) }) }
  } finally { signal.removeEventListener('abort', onAbort) }
  // The stream closed without RUN_FINISHED: the answer was cut off.
  return signal.aborted ? stopped() : { status: 'failed', text: run.text, ...(runParts(run) && { run: runParts(run) }) }
}
