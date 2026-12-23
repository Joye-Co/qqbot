import { lazy, Suspense, useEffect, useState } from 'react'
import { AppWindow, Brain, Check, ChevronDown, CircleAlert, Loader2, PanelRightOpen, Wrench } from 'lucide-react'
import { ToolCardLoading } from '../generative/ToolCardFrame'
import { CARD_ID, isCardName } from '../generative/card-tools.ts'
import { openCanvas } from '../canvas'
import { thinkingSeconds, type Activity, type RunParts, type ToolStep } from './reducer.ts'

const EntryCard = lazy(() => import('../generative/EntryCard'))
const AnswerCard = lazy(() => import('../generative/AnswerCard'))
const TopicCard = lazy(() => import('../generative/TopicCard'))

const TOOL_LABEL: Record<string, string> = {
  search_knowledge: '查知识库', search_entries: '查知识库', kb_search: '查知识库', search_public: '查公开讨论', list_public_topics: '查公开话题目录', read_entry: '读答案', read_qa: '读原始讨论',
  web_search: '联网搜索', fetch_url: '读网页', github_tree: '读 GitHub 文件列表', github_file: '读 GitHub 文件', github_repo: '读 GitHub 仓库',
  render_interactive_view: '生成交互视图', show_entry_card: '调出条目卡', show_answer_card: '调出答案卡', show_topic_card: '调出专题卡',
}
/** The reader's words for a tool. An unknown tool shows a neutral label, never its raw arguments. */
export const toolLabel = (name: string) => TOOL_LABEL[name] ?? '调用工具'
/** A short result note when the tool returned a count (e.g. hits). */
export function toolNote(tool: ToolStep): string {
  if (tool.status === 'running') return '进行中'
  if (tool.status === 'error') return '失败'
  try {
    const value = JSON.parse(tool.result ?? '') as Record<string, unknown>
    for (const key of ['hits', 'count', 'total', 'files']) if (typeof value?.[key] === 'number') return key === 'files' ? `${value[key]} 个文件` : `命中 ${value[key]} 条`
  } catch { /* plain text result */ }
  return '完成'
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const id = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(id) }, [])
  return <span className="tabular-nums">{Math.max(0, Math.floor((now - since) / 1000))} 秒</span>
}

/** Open while the model thinks; folds to 「已思考 N 秒」 once the answer starts. */
export function ThinkingBlock({ thinking }: { thinking: RunParts['thinking'] }) {
  const [open, setOpen] = useState<boolean | null>(null)
  if (!thinking.text && !thinking.active) return null
  const seconds = thinkingSeconds(thinking)
  const shown = open ?? thinking.active
  return (
    <div className="mb-2 rounded-xl border border-dashed border-foreground/15 bg-background/50 text-[13px]">
      <button type="button" aria-expanded={shown} onClick={() => setOpen(!shown)} className="flex w-full items-center gap-2 px-3 py-2 text-left text-muted-foreground">
        {thinking.active ? <Loader2 className="size-3.5 animate-spin" /> : <Brain className="size-3.5" />}
        <span>{thinking.active ? <>正在思考 {thinking.startedAt !== undefined && <Elapsed since={thinking.startedAt} />}</> : `已思考 ${seconds ?? 1} 秒`}</span>
        <ChevronDown className={`ml-auto size-3.5 transition-transform duration-200 ease-out ${shown ? 'rotate-180' : ''}`} />
      </button>
      {shown && thinking.text && <p className="max-h-60 overflow-y-auto px-3 pb-3 leading-relaxed whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">{thinking.text}</p>}
    </div>
  )
}

/** Live tool steps; a finished run folds them into one capsule that can be opened again. */
export function ToolTimeline({ tools, live }: { tools: readonly ToolStep[]; live: boolean }) {
  const [open, setOpen] = useState(false)
  const steps = tools.filter(t => !isCardName(t.name))
  if (!steps.length) return null
  const running = steps.some(t => t.status === 'running')
  const expanded = open || (live && running)
  return (
    <div className="mb-2 text-[13px]">
      <button type="button" aria-expanded={expanded} onClick={() => setOpen(!expanded)} className="inline-flex h-7 items-center gap-1.5 rounded-full border bg-background/70 px-2.5 text-muted-foreground hover:text-foreground">
        {running ? <Loader2 className="size-3.5 animate-spin" /> : <Wrench className="size-3.5" />}
        {running ? `正在${toolLabel(steps.findLast(t => t.status === 'running')!.name)}` : `用了 ${steps.length} 个工具`}
        <ChevronDown className={`size-3.5 transition-transform duration-200 ease-out ${expanded ? 'rotate-180' : ''}`} />
      </button>
      {expanded && (
        <ol aria-label="工具执行过程" className="mt-2 flex flex-col gap-1.5 border-l-2 border-filo-sky/50 pl-3">
          {steps.map(t => (
            <li key={t.id} className="flex items-center gap-2">
              {t.status === 'running' ? <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" /> : t.status === 'error' ? <CircleAlert className="size-3.5 shrink-0 text-destructive" /> : <Check className="size-3.5 shrink-0 text-muted-foreground" />}
              <span className="font-bold">{toolLabel(t.name)}</span>
              <span className="text-muted-foreground">{toolNote(t)}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

/** Opens a view of the answer in the canvas. */
export function ArtifactPreviewCard({ activity }: { activity: Activity }) {
  const title = typeof activity.content.title === 'string' && activity.content.title.trim() ? activity.content.title.trim().slice(0, 80) : activity.kind === 'mcp_app' ? 'MCP 应用' : '交互视图'
  return (
    <button type="button" onClick={() => openCanvas(activity)} className="my-2 flex w-full items-center gap-3 rounded-2xl border bg-card px-3.5 py-3 text-left hover:border-filo-sky">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-secondary"><AppWindow className="size-4" /></span>
      <span className="flex min-w-0 flex-1 flex-col"><span className="truncate text-sm font-bold">{title}</span><span className="text-xs text-muted-foreground">{activity.kind === 'mcp_app' ? 'MCP 应用' : '交互视图'}{activity.versions.length ? ` · ${activity.versions.length + 1} 个版本` : ''}</span></span>
      <PanelRightOpen className="size-4 shrink-0 text-muted-foreground" /><span className="sr-only">在画布中打开</span>
    </button>
  )
}

/** The entity cards of an answer, in arrival order. Cards fetch their own public data by id. */
export function ActivityCards({ activities }: { activities: readonly Activity[] }) {
  if (!activities.length) return null
  return (
    <div className="flex flex-col" aria-label="夹夹引用的内容">
      {activities.map(a => {
        const raw = a.kind === 'entry_card' ? a.content.entryId : a.kind === 'answer_card' ? a.content.qaId : a.kind === 'topic_card' ? a.content.topicId : undefined
        // Only a public id reaches a card; the card reads the content itself, so the model cannot write what it shows.
        const id = typeof raw === 'string' && CARD_ID.test(raw) ? raw : undefined
        if (a.kind === 'entry_card' && id) return <Suspense key={a.id} fallback={<ToolCardLoading label="条目卡片" />}><EntryCard entryId={id} /></Suspense>
        if (a.kind === 'answer_card' && id) return <Suspense key={a.id} fallback={<ToolCardLoading label="答案卡片" />}><AnswerCard qaId={id} /></Suspense>
        if (a.kind === 'topic_card' && id) return <Suspense key={a.id} fallback={<ToolCardLoading label="话题卡片" />}><TopicCard topicId={id} /></Suspense>
        if (a.kind === 'interactive_view' || a.kind === 'mcp_app') return <ArtifactPreviewCard key={a.id} activity={a} />
        return null
      })}
    </div>
  )
}
