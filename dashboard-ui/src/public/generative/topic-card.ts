// 话题卡片 (#1395): a `show_topic_card { topicId }` call shows one public topic, with learning steps and a
// recommended starting step when steps exist, falling back to latest public answers when flat. Pure.
import type { PublicEntry, TopicSummary } from '@/types'
import { stepNo } from '../entries.ts'
import { entryHref, topicPageHref } from '../route.ts'
import { excerpt, publicText } from '../present.ts'

export const TOPIC_CARD_ENTRIES = 3
export const TOPIC_CARD_STEPS_COLLAPSED = 4

export type TopicCardEntry = { id: string; title: string; summary: string; href: string }
export type TopicCardStep = { index: number; no: string; name: string; count: number; href: string | null; isStart: boolean }
export type TopicCardModel = {
  slug: string
  id: string
  name: string
  intro: string
  href: string
  total: number
  steps: TopicCardStep[]
  startStep: TopicCardStep | null
  entries: TopicCardEntry[]
}

/** The topic of this id, or null when it does not exist or was taken offline (the list only has public ones). */
export const findTopic = (topics: readonly TopicSummary[], topicId: string) => topics.find(t => t.id === topicId) ?? null

/** All text goes through the public redaction before it is shortened (email, phone, 5+ digit runs). */
export function topicCardModel(topic: TopicSummary, entries: readonly PublicEntry[]): TopicCardModel {
  const rawSteps = Array.isArray(topic.steps) ? topic.steps : []
  const firstActiveIndex = rawSteps.findIndex(s => s.count > 0)
  const steps: TopicCardStep[] = rawSteps.map((s, i) => ({
    index: s.index,
    no: stepNo(s.index),
    name: publicText(s.name),
    count: s.count,
    href: s.count > 0 ? topicPageHref(topic.slug, s.slug) : null,
    isStart: i === firstActiveIndex,
  }))
  const startStep = steps.find(s => s.isStart) ?? null
  return {
    slug: topic.slug,
    id: topic.id,
    name: publicText(topic.name),
    intro: excerpt(topic.intro, 80),
    href: topicPageHref(topic.slug),
    total: topic.entryCount ?? 0,
    steps,
    startStep,
    entries: entries.slice(0, TOPIC_CARD_ENTRIES).map(e => ({ id: e.id, title: excerpt(e.title, 40), summary: excerpt(e.conclusion, 70), href: entryHref(e.id, e.path) })),
  }
}

export const topicCardLabel = (m: Pick<TopicCardModel, 'name' | 'total'>) => `话题：${m.name}，${m.total} 个公开答案`
