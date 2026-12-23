import { useState } from 'react'
import { ArrowUpRight, ChevronDown, History, MessagesSquare } from 'lucide-react'
import { hasItems } from '@/api'
import { useResource } from '@/use-resource'
import type { Conversation, PageData } from '@/types'
import { ToolCard, ToolCardEmpty, ToolCardError, ToolCardLoading } from './ToolCardFrame'
import { answerCardState, answerCardUrl } from './answer-card'

/** 答案卡片 (#1394): the question, optional expandable prior context (`qa.context`), the start of 夹夹's answer,
 * and a real link to the Q&A page. `publicOnly` stays off and `cache: 'no-store'` is required so a withdrawn Q&A
 * disappears on the next read. */
export default function AnswerCard({ qaId }: { qaId: string }) {
  const res = useResource<PageData<Conversation>>(answerCardUrl(qaId), { validate: hasItems, cache: 'no-store' })
  const [contextOpen, setContextOpen] = useState(false)
  const state = answerCardState(qaId, res)
  const generic = '答案卡片'
  if (state.kind === 'loading') return <ToolCardLoading label={generic} />
  if (state.kind === 'error') return <ToolCardError label={generic} onRetry={res.retry} />
  if (state.kind === 'empty') return <ToolCardEmpty label={generic} text="这条问答暂时看不到了，可能已经撤回或不再公开。" />
  const c = state.card
  return (
    <ToolCard label={`答案：${c.title}`}>
      {c.context.length > 0 && (
        <div className="overflow-hidden rounded-lg border bg-muted">
          <button
            type="button"
            aria-expanded={contextOpen}
            onClick={() => setContextOpen(v => !v)}
            className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs font-medium text-muted-foreground hover:bg-secondary/60 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <History className="size-3.5 shrink-0" aria-hidden />
              <span className="truncate">{contextOpen ? `收起当时提问的上文（${c.context.length} 条）` : `展开当时提问的上文（${c.context.length} 条）`}</span>
            </span>
            <ChevronDown className={`size-3.5 shrink-0 transition-transform duration-150 ease-out ${contextOpen ? 'rotate-180' : ''}`} aria-hidden />
          </button>
          {contextOpen && (
            <div aria-label="当时提问的上文" className="flex max-h-56 flex-col gap-2.5 overflow-y-auto border-t border-dashed px-2.5 py-2">
              {c.context.map(m => (
                <div key={m.id} className="flex items-start gap-2 text-xs leading-relaxed">
                  <span aria-hidden className={`mt-0.5 flex size-5.5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${m.role === 'bot' ? 'bg-sky-soft text-link' : 'bg-secondary text-secondary-foreground'}`}>{m.initial}</span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-1.5 text-[11px] text-muted-foreground">
                      <strong className="text-foreground">{m.speaker}</strong>
                      {m.time && <span className="font-mono">{m.time}</span>}
                    </div>
                    <p className="text-foreground [overflow-wrap:anywhere]">{m.text}</p>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      <div className="flex items-start gap-2 font-bold"><MessagesSquare className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden /><span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{c.title}</span></div>
      {c.summary && <p className="line-clamp-4 text-muted-foreground [overflow-wrap:anywhere]">{c.summary}</p>}
      <span className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-dashed pt-2">
        <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{c.date}{c.topic ? ` · ${c.topic}` : ''}</span>
        <a href={c.href} aria-label={`查看完整问答：${c.title}`} className="inline-flex items-center gap-0.5 font-bold text-link no-underline hover:underline focus-visible:outline-2 focus-visible:outline-ring">查看完整问答<ArrowUpRight className="size-3.5" aria-hidden /></a>
      </span>
    </ToolCard>
  )
}
