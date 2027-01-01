import { useState } from 'react'
import { ArrowRight, ChevronDown, FolderOpen } from 'lucide-react'
import { hasItems } from '@/api'
import { useResource } from '@/use-resource'
import type { PageData, PublicEntry, TopicSummary } from '@/types'
import { ToolCard, ToolCardEmpty, ToolCardError, ToolCardLoading } from './ToolCardFrame'
import { findTopic, TOPIC_CARD_ENTRIES, TOPIC_CARD_STEPS_COLLAPSED, topicCardLabel, topicCardModel } from './topic-card'

/** 话题卡片: the topic's name, intro, its learning steps (marking where to start) or latest public answers when flat,
 * and links to the starting step and /topics/<slug>. Always fetched with `no-store`. */
export default function TopicCard({ topicId }: { topicId: string }) {
  const topics = useResource<{ items: TopicSummary[] }>('/api/public/topics', { validate: hasItems, cache: 'no-store' })
  const topic = topics.data ? findTopic(topics.data.items, topicId) : null
  const hasSteps = Boolean(topic?.steps?.length)
  // Flat topics without steps still show latest public answers; stepped topics only need /api/public/topics.
  const entries = useResource<PageData<PublicEntry>>(topic && !hasSteps ? `/api/public/entries?${new URLSearchParams({ topic: topic.id, page: '1', pageSize: String(TOPIC_CARD_ENTRIES) })}` : null, { validate: hasItems, cache: 'no-store' })
  const [showAllSteps, setShowAllSteps] = useState(false)
  const generic = '话题卡片'
  if (topics.error) return <ToolCardError label={generic} onRetry={topics.retry} />
  if (!topics.data) return <ToolCardLoading label={generic} />
  if (!topic) return <ToolCardEmpty label={generic} text="这个话题不存在或已下线" />
  if (!hasSteps) {
    if (entries.error) return <ToolCardError label={generic} onRetry={entries.retry} />
    if (!entries.data) return <ToolCardLoading label={generic} />
  }
  const m = topicCardModel(topic, entries.data?.items ?? [])
  const hasMoreSteps = m.steps.length > TOPIC_CARD_STEPS_COLLAPSED
  const visibleSteps = showAllSteps ? m.steps : m.steps.slice(0, TOPIC_CARD_STEPS_COLLAPSED)
  return (
    <ToolCard label={topicCardLabel(m)}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 font-bold">
          <FolderOpen className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 break-words">{m.name}</span>
        </div>
        <span className="font-mono text-xs text-muted-foreground">{m.total} 条答案{m.steps.length ? ` · ${m.steps.length} 步` : ''}</span>
      </div>

      {m.intro && <p className="text-muted-foreground [overflow-wrap:anywhere]">{m.intro}</p>}

      {m.steps.length > 0 ? (
        <>
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-bold text-muted-foreground">学习步骤</span>
              {m.startStep && <span className="font-medium text-coral-ink">建议从第 {m.startStep.index + 1} 步开始</span>}
            </div>
            <ol aria-label="推荐学习步骤" className="flex flex-col gap-1.5">
              {visibleSteps.map(s => {
                const body = (
                  <>
                    <span className={`flex size-6 shrink-0 items-center justify-center rounded-md font-mono text-xs font-bold ${s.isStart ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground'}`}>{s.no}</span>
                    <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                      <span className="font-bold [overflow-wrap:anywhere]">{s.name}</span>
                      {s.isStart && <span className="rounded-full bg-coral-soft px-2 py-px text-[11px] font-bold text-coral-ink">从这里开始</span>}
                    </span>
                    <span className="shrink-0 font-mono text-xs text-muted-foreground">{s.count > 0 ? `${s.count} 篇` : '整理中'}</span>
                  </>
                )
                return (
                  <li key={s.index}>
                    {s.href ? (
                      <a
                        href={s.href}
                        className={`flex items-center gap-2.5 rounded-lg border px-2.5 py-2 text-foreground no-underline transition-colors focus-visible:outline-2 focus-visible:outline-ring ${s.isStart ? 'border-filo-sky bg-sky-soft/60 hover:bg-sky-soft' : 'bg-background hover:border-filo-sky hover:bg-sky-soft/40'}`}
                      >
                        {body}
                      </a>
                    ) : (
                      <div className="flex items-center gap-2.5 rounded-lg border border-dashed bg-background px-2.5 py-2 text-foreground opacity-60">
                        {body}
                      </div>
                    )}
                  </li>
                )
              })}
            </ol>
            {hasMoreSteps && (
              <button
                type="button"
                aria-expanded={showAllSteps}
                onClick={() => setShowAllSteps(v => !v)}
                className="inline-flex w-fit items-center gap-1 rounded-md px-1.5 py-0.5 -ml-1.5 text-xs font-bold text-link hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
              >
                <span>{showAllSteps ? '收起步骤' : `展开全部 ${m.steps.length} 个步骤`}</span>
                <ChevronDown className={`size-3.5 transition-transform duration-150 ease-out ${showAllSteps ? 'rotate-180' : ''}`} aria-hidden />
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-dashed pt-2">
            {m.startStep?.href && (
              <a
                href={m.startStep.href}
                aria-label={`从第 ${m.startStep.index + 1} 步开始：${m.startStep.name}`}
                className="inline-flex items-center gap-1 rounded-lg bg-primary px-3 py-1.5 text-xs font-bold text-primary-foreground no-underline hover:opacity-90 focus-visible:outline-2 focus-visible:outline-ring"
              >
                从第 {m.startStep.index + 1} 步开始<ArrowRight className="size-3.5" aria-hidden />
              </a>
            )}
            <a href={m.href} aria-label={`进入话题「${m.name}」`} className="inline-flex items-center gap-1 font-bold text-link no-underline hover:underline focus-visible:outline-2 focus-visible:outline-ring">
              查看整个话题<ArrowRight className="size-3.5" aria-hidden />
            </a>
          </div>
        </>
      ) : (
        <>
          {m.entries.length === 0 ? <p className="text-muted-foreground">这个话题还没有公开答案</p> : (
            <ul className="space-y-1.5">
              {m.entries.map(e => (
                <li key={e.id}><a href={e.href} className="block rounded-md px-1 py-0.5 text-foreground no-underline hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring">
                  <span className="block font-medium">{e.title}</span>{e.summary && <span className="block text-xs text-muted-foreground">{e.summary}</span>}</a></li>
              ))}
            </ul>
          )}
          <div className="flex items-center justify-between border-t border-dashed pt-2">
            <a href={m.href} aria-label={`进入话题「${m.name}」`} className="inline-flex items-center gap-1 font-bold text-primary no-underline hover:underline focus-visible:outline-2 focus-visible:outline-ring">
              进入话题<ArrowRight className="size-3.5" aria-hidden />
            </a>
          </div>
        </>
      )}
    </ToolCard>
  )
}
