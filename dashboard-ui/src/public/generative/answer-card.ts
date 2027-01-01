// 答案卡片 (#1394): a `show_answer_card { qaId }` call shows one public Q&A, the page /qa/<编号>-<短名>,
// with optional expandable prior context (`qa.context`) when the question was a follow-up. The id is a
// `public_qa` id, the only kind the agent may cite with this card (src/web-agent/card-tools.ts). Pure.
import type { Conversation, Message, PageData } from '@/types'
import { qaHref } from '../route.ts'
import { beijingTime, excerpt, initialOf, publicText } from '../present.ts'

export const TITLE_MAX = 60
export const SUMMARY_MAX = 140
export const CONTEXT_TEXT_MAX = 220

/** The same read as the Q&A page (QaPage `Thread`), so a withdrawn or hidden Q&A is gone here exactly when it is gone there. */
export const answerCardUrl = (qaId: string) => `/api/public/conversations?${new URLSearchParams({ id: qaId })}`

export type AnswerContextItem = { id: string; role: 'user' | 'bot'; speaker: string; initial: string; time: string; text: string }
export type AnswerCardView = { id: string; title: string; summary: string; href: string; date: string; topic: string | null; context: AnswerContextItem[] }
type Qa = Extract<Conversation, { kind: 'qa' }>

function formatContext(messages?: readonly Message[]): AnswerContextItem[] {
  if (!Array.isArray(messages) || !messages.length) return []
  return messages.flatMap((m, i) => {
    if (!m || typeof m.text !== 'string') return []
    const text = excerpt(m.text, CONTEXT_TEXT_MAX)
    if (!text) return []
    const role: 'user' | 'bot' = m.role === 'bot' ? 'bot' : 'user'
    const speaker = role === 'bot' ? '夹夹' : publicText(m.speaker || '群友')
    const time = typeof m.t === 'string' && Number.isFinite(Date.parse(m.t)) ? beijingTime(m.t) : ''
    return [{ id: m.id || `ctx-${i}`, role, speaker, initial: initialOf(role === 'bot' ? 'bot' : speaker), time, text }]
  })
}

export function answerCardView(qa: Qa): AnswerCardView {
  return {
    id: qa.id,
    title: excerpt(qa.question.text, TITLE_MAX),
    summary: excerpt(qa.answer.text, SUMMARY_MAX),
    href: qaHref(qa.id, qa.path),
    date: qa.t.slice(0, 10),
    topic: qa.topic ? excerpt(qa.topic.name, 24) : null,
    context: formatContext(qa.context),
  }
}

export type AnswerCardState = { kind: 'loading' } | { kind: 'ready'; card: AnswerCardView } | { kind: 'empty' } | { kind: 'error' }
type Res = { loading: boolean; data?: PageData<Conversation> | null; error?: { kind: string; status: number } | null }

/** Loading → ready | empty | error. A 404/410, an empty list, a 群友讨论, or a row for another id (never someone else's content) is empty. */
export function answerCardState(qaId: string, res: Res): AnswerCardState {
  if (res.error) return res.error.kind === 'http' && (res.error.status === 404 || res.error.status === 410) ? { kind: 'empty' } : { kind: 'error' }
  if (!res.data) return { kind: 'loading' }
  const item = res.data.items?.[0]
  if (!item || item.kind !== 'qa' || (item.id !== qaId && item.code !== qaId) || typeof item.question?.text !== 'string' || typeof item.answer?.text !== 'string') return { kind: 'empty' }
  return { kind: 'ready', card: answerCardView(item) }
}
