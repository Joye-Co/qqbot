// The run state of one 问夹夹 answer, folded from AG-UI events by a pure reducer. Rendering reads only this state, so
// what the panel shows is a function of the event log and is table-tested offline.
import { isCardName, MAX_CARDS, parseCardArgs, SHOW_ANSWER_CARD, SHOW_ENTRY_CARD } from '../generative/card-tools.ts'
import { isActivityKind, type ActivityKind, type AguiEvent } from './events.ts'

export type ToolStatus = 'running' | 'done' | 'error'
export type ToolStep = { id: string; name: string; args: string; result?: string; status: ToolStatus; startedAt: number; endedAt?: number }
/** One activity of the answer. A snapshot with the same id replaces the content and keeps the old one as a version. */
export type Activity = { id: string; kind: ActivityKind; content: Record<string, unknown>; versions: Record<string, unknown>[] }
export type Thinking = { text: string; active: boolean; startedAt?: number; endedAt?: number }
export type RunStatus = 'idle' | 'running' | 'finished' | 'error'
export type RunState = {
  status: RunStatus
  runId?: string
  messageId?: string
  /** The STEP currently open (`search`, `thinking`, …), or null. */
  step: string | null
  thinking: Thinking
  text: string
  tools: ToolStep[]
  activities: Activity[]
  /** The last STATE_SNAPSHOT. */
  state: Record<string, unknown>
  /** RUN_FINISHED.result. */
  result?: Record<string, unknown>
  error?: { code: string; message: string }
}

/** Bounds against a runaway stream: a run cannot grow the page without limit. */
export const MAX_TOOLS = 32
export const MAX_ACTIVITIES = 12
export const MAX_VERSIONS = 8
const MAX_ARGS = 8000
const MAX_RESULT = 4000
const MAX_THINKING = 20000

export const initialRun = (): RunState => ({ status: 'idle', step: null, thinking: { text: '', active: false }, text: '', tools: [], activities: [], state: {} })

const str = (value: unknown) => typeof value === 'string' ? value : undefined
const record = (value: unknown): Record<string, unknown> | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

const closeThinking = (t: Thinking, at: number): Thinking => t.active ? { ...t, active: false, endedAt: at } : t
const settleTools = (tools: ToolStep[], status: ToolStatus, at: number) => tools.some(t => t.status === 'running') ? tools.map(t => t.status === 'running' ? { ...t, status, endedAt: at } : t) : tools

function upsertActivity(list: Activity[], id: string, kind: ActivityKind, content: Record<string, unknown>, replace: boolean): Activity[] {
  const at = list.findIndex(a => a.id === id)
  if (at === -1) return list.length >= MAX_ACTIVITIES ? list : [...list, { id, kind, content, versions: [] }]
  const old = list[at]
  if (old.kind !== kind) return list
  const next: Activity = replace
    ? { ...old, content, versions: [...old.versions, old.content].slice(-MAX_VERSIONS) }
    : { ...old, content: { ...old.content, ...content } }
  return list.map((a, i) => i === at ? next : a)
}

/** A finished card tool call is the same as its activity: the current backend sends cards as tool calls. */
function cardActivity(tool: ToolStep): { kind: ActivityKind; content: Record<string, unknown> } | null {
  if (!isCardName(tool.name)) return null
  const args = parseCardArgs(tool.name, tool.args)
  if (!args) return null
  if (tool.name === SHOW_ENTRY_CARD) return { kind: 'entry_card', content: { entryId: (args as { entryId: string }).entryId } }
  if (tool.name === SHOW_ANSWER_CARD) return { kind: 'answer_card', content: { qaId: (args as { qaId: string }).qaId } }
  return { kind: 'topic_card', content: { topicId: (args as { topicId: string }).topicId } }
}

/** Fold one event into the run. Unknown or malformed events return the same object. `at` is the client clock. */
export function reduceAguiEvent(state: RunState, ev: AguiEvent, at: number = Date.now()): RunState {
  // After the run ended nothing else may change it (a late frame after a stop or an error).
  if (state.status === 'finished' || state.status === 'error') return state
  switch (ev.type) {
    case 'RUN_STARTED':
      return { ...state, status: 'running', runId: str(ev.runId) ?? state.runId }
    case 'RUN_FINISHED':
      return { ...state, status: 'finished', step: null, thinking: closeThinking(state.thinking, at), tools: settleTools(state.tools, 'done', at), result: record(ev.result) ?? state.result }
    case 'RUN_ERROR':
      return { ...state, status: 'error', step: null, thinking: closeThinking(state.thinking, at), tools: settleTools(state.tools, 'error', at), error: { code: str(ev.code) || 'failed', message: str(ev.message) ?? '' } }
    case 'STEP_STARTED': {
      const name = str(ev.stepName)
      return name ? { ...state, status: 'running', step: name } : state
    }
    case 'STEP_FINISHED':
      return state.step !== null && str(ev.stepName) === state.step ? { ...state, step: null } : state
    case 'THINKING_START':
    case 'THINKING_TEXT_MESSAGE_START':
      return state.thinking.active ? state : { ...state, status: 'running', thinking: { ...state.thinking, active: true, startedAt: state.thinking.startedAt ?? at, endedAt: undefined } }
    case 'THINKING_TEXT_MESSAGE_CONTENT': {
      const delta = str(ev.delta)
      if (!delta) return state
      const t = state.thinking
      return { ...state, status: 'running', thinking: { ...t, active: true, startedAt: t.startedAt ?? at, text: (t.text + delta).slice(0, MAX_THINKING) } }
    }
    case 'THINKING_TEXT_MESSAGE_END':
    case 'THINKING_END':
      return state.thinking.active ? { ...state, thinking: closeThinking(state.thinking, at) } : state
    case 'TEXT_MESSAGE_START':
      return { ...state, status: 'running', messageId: str(ev.messageId) ?? state.messageId, thinking: closeThinking(state.thinking, at) }
    case 'TEXT_MESSAGE_CONTENT': {
      const delta = str(ev.delta)
      return delta ? { ...state, status: 'running', text: state.text + delta, thinking: closeThinking(state.thinking, at) } : state
    }
    case 'TEXT_MESSAGE_END':
      return state
    case 'MESSAGES_SNAPSHOT': {
      const messages = Array.isArray(ev.messages) ? ev.messages : []
      const last = [...messages].reverse().map(record).find(m => m?.role === 'assistant')
      const content = str(last?.content)
      return content === undefined ? state : { ...state, text: content }
    }
    case 'TOOL_CALL_START': {
      const id = str(ev.toolCallId), name = str(ev.toolCallName)
      if (!id || !name || state.tools.some(t => t.id === id) || state.tools.length >= MAX_TOOLS) return state
      return { ...state, status: 'running', tools: [...state.tools, { id, name, args: '', status: 'running', startedAt: at }] }
    }
    case 'TOOL_CALL_ARGS': {
      const id = str(ev.toolCallId), delta = str(ev.delta)
      if (!id || delta === undefined || !state.tools.some(t => t.id === id && t.status === 'running')) return state
      return { ...state, tools: state.tools.map(t => t.id === id ? { ...t, args: (t.args + delta).slice(0, MAX_ARGS) } : t) }
    }
    case 'TOOL_CALL_END': {
      const id = str(ev.toolCallId)
      const tool = state.tools.find(t => t.id === id)
      if (!tool || tool.status !== 'running') return state
      const card = cardActivity(tool)
      // A card call has no result to wait for: it is done once its arguments are complete.
      const tools = card ? state.tools.map(t => t.id === id ? { ...t, status: 'done' as const, endedAt: at } : t) : state.tools
      if (!card) return state
      // At most MAX_CARDS entity cards per answer, as the server enforces.
      const cards = state.activities.filter(a => a.kind === 'entry_card' || a.kind === 'answer_card' || a.kind === 'topic_card').length
      const key = `${tool.name}:${Object.values(card.content)[0]}`
      return { ...state, tools, activities: cards >= MAX_CARDS && !state.activities.some(a => a.id === key) ? state.activities : upsertActivity(state.activities, key, card.kind, card.content, false) }
    }
    case 'TOOL_CALL_RESULT': {
      const id = str(ev.toolCallId)
      if (!id || !state.tools.some(t => t.id === id)) return state
      const content = str(ev.content) ?? (ev.content === undefined ? '' : JSON.stringify(ev.content))
      const failed = ev.isError === true || ev.error !== undefined
      return { ...state, tools: state.tools.map(t => t.id === id ? { ...t, result: content.slice(0, MAX_RESULT), status: failed ? 'error' : 'done', endedAt: t.endedAt ?? at } : t) }
    }
    case 'ACTIVITY_SNAPSHOT': {
      const id = str(ev.messageId), kind = ev.activityType, content = record(ev.content)
      if (!id || !isActivityKind(kind) || !content) return state
      return { ...state, activities: upsertActivity(state.activities, id, kind, content, ev.replace !== false) }
    }
    case 'STATE_SNAPSHOT': {
      const snapshot = record(ev.snapshot)
      return snapshot ? { ...state, state: snapshot } : state
    }
    default:
      return state
  }
}

/** Seconds the model spent thinking, once it is done; undefined while it still thinks or never did. */
export function thinkingSeconds(t: Thinking): number | undefined {
  if (t.active || t.startedAt === undefined || t.endedAt === undefined) return undefined
  return Math.max(1, Math.round((t.endedAt - t.startedAt) / 1000))
}

/** What the wait line says before any answer text: a lookup while a tool runs or the server reports a search step. */
export const runPhase = (run: RunState): 'thinking' | 'search' => run.step === 'search' || run.tools.some(t => t.status === 'running' && !isCardName(t.name)) ? 'search' : 'thinking'

/** The parts kept with a finished message (sessionStorage, history replay). */
export type RunParts = Pick<RunState, 'thinking' | 'tools' | 'activities'>
export const runParts = (run: RunState): RunParts | undefined =>
  run.thinking.text || run.tools.length || run.activities.length ? { thinking: run.thinking, tools: run.tools, activities: run.activities } : undefined
