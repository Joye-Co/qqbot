import { useState } from 'react'
import { ArrowUpRight, BookOpen, ChevronDown, Clock, Quote } from 'lucide-react'
import { hasItems } from '@/api'
import { StaleBadge, TypeChip } from '@/components/site/EntryCard'
import { useResource } from '@/use-resource'
import type { PageData, PublicEntry } from '@/types'
import { ToolCard, ToolCardEmpty, ToolCardError, ToolCardLoading } from './ToolCardFrame'
import { ENTRY_POINTS_COLLAPSED, entryCardState, entryCardUrl } from './entry-card'

/** 条目卡片: conclusion, key points, source count and as-of date of one public knowledge entry.
 * Always fetched with `no-store` so a withdrawn entry disappears on the next read. */
export default function EntryCard({ entryId }: { entryId: string }) {
  const res = useResource<PageData<PublicEntry>>(entryCardUrl(entryId), { validate: hasItems, cache: 'no-store' })
  const [expanded, setExpanded] = useState(false)
  const state = entryCardState(entryId, res)
  const generic = '条目卡片'
  if (state.kind === 'loading') return <ToolCardLoading label={generic} />
  if (state.kind === 'error') return <ToolCardError label={generic} onRetry={res.retry} />
  if (state.kind === 'empty') return <ToolCardEmpty label={generic} text="这条知识条目暂时看不到了，可能已经撤回或不再公开。" />
  const c = state.card
  const hasMore = c.points.length > ENTRY_POINTS_COLLAPSED
  const visiblePoints = expanded ? c.points : c.points.slice(0, ENTRY_POINTS_COLLAPSED)
  return (
    <ToolCard label={`条目：${c.title}`}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <TypeChip type={c.type} label={c.typeLabel} />
        {c.mayExpire && <StaleBadge />}
        {c.asOf && (
          <span className="ml-auto inline-flex items-center gap-1 font-mono text-xs text-muted-foreground">
            <Clock className="size-3 shrink-0" aria-hidden />
            信息截至 {c.asOf}
          </span>
        )}
      </div>

      <div className="flex items-start gap-2 font-bold">
        <BookOpen className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{c.title}</span>
      </div>

      {c.conclusion && (
        <div className="rounded-lg border-l-[3px] border-filo-sky bg-sky-soft/75 px-3 py-2 text-[13.5px] leading-relaxed">
          <span className="mb-0.5 block text-[11px] font-bold text-link">结论</span>
          <p className="[overflow-wrap:anywhere]">{c.conclusion}</p>
        </div>
      )}

      {c.points.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-bold text-muted-foreground">要点（{c.points.length}）</span>
          <ol className="flex list-decimal flex-col gap-1 pl-4.5 text-[13px] leading-relaxed text-foreground">
            {visiblePoints.map((point, i) => (
              <li key={i} className="[overflow-wrap:anywhere]">{point}</li>
            ))}
          </ol>
          {hasMore && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded(v => !v)}
              className="inline-flex w-fit items-center gap-1 rounded-md px-1.5 py-0.5 -ml-1.5 text-xs font-bold text-link hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
            >
              <span>{expanded ? '收起要点' : `展开剩余 ${c.points.length - ENTRY_POINTS_COLLAPSED} 条要点`}</span>
              <ChevronDown className={`size-3.5 transition-transform duration-150 ease-out ${expanded ? 'rotate-180' : ''}`} aria-hidden />
            </button>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t border-dashed pt-2">
        {c.sourceNote ? (
          <a
            href={c.sourcesHref}
            aria-label={`查看条目来源：${c.sourceNote}`}
            className="inline-flex items-center gap-1.5 rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground no-underline hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            <Quote className="size-3 shrink-0" aria-hidden />
            <span>{c.sourceNote}</span>
          </a>
        ) : <span />}
        <a
          href={c.href}
          aria-label={`查看完整条目：${c.title}`}
          className="inline-flex items-center gap-0.5 font-bold text-link no-underline hover:underline focus-visible:outline-2 focus-visible:outline-ring"
        >
          查看完整条目<ArrowUpRight className="size-3.5" aria-hidden />
        </a>
      </div>
    </ToolCard>
  )
}
