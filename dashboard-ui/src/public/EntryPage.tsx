import { useEffect, useState } from 'react'
import { MessageCircle } from 'lucide-react'
import { McpEntry } from './McpEntry'
import { CopyLabel } from '@/components/site/CopyLabel'
import { useCopy } from '@/lib/use-copy'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { StateView } from '@/components/site/StateView'
import { Mascot } from '@/components/site/Mascot'
import { SafeText } from '@/components/site/SafeText'
import { StaleBadge, TypeChip } from '@/components/site/EntryCard'
import { hasItems } from '@/api'
import { useResource } from '@/use-resource'
import { typeLabel } from '@/site-presets'
import type { Contributor, Conversation, Message, PageData, PublicEntryDetail, TopicSummary } from '@/types'
import { contentTitle, entryCanonicalReplace, entryHref, qaHref, topicHref } from './route'
import { navigate } from './router'
import { ContributorName } from './ContributorName'
import { LevelBadge } from './LevelBadge'
import { sourceNote, stepNo } from './entries'
import { answerLength, excerpt, initialOf, beijingTime } from './present'
import { Bubble, Loaded, MissingContent } from './ui'
import { AskChips } from './AgentPanel'
import { useAgentPage } from './use-agent'
import { contentOpen, eventTypeLabel, notePageContent, report } from './analytics'
import { useAccount } from './use-account'
import { ContentFeedback } from './ContentFeedback'

const opts = { publicOnly: true, validate: hasItems }


/** One entry (#218): conclusion, points, the two sides for a discussion, the original Q&A it was
 * distilled from, and where it sits in its topic. */
export function EntryPage({ id }: { id: string }) {
  const res = useResource<PageData<PublicEntryDetail>>(id ? `/api/public/entries?${new URLSearchParams({ id })}` : null, opts)
  const entry = res.data?.items[0]
  const account = useAccount(), isAdmin = account.me?.isAdmin
  const context = entry ? { kind: 'entry' as const, id: entry.id, title: entry.title } : null
  useAgentPage(context)
  useEffect(() => { if (entry?.title) document.title = contentTitle(entry.title) }, [entry?.title])
  // #794: /entries?id= and /a/<id> without the slug end up on /a/<id>-<slug>; the Worker 301s the same addresses.
  useEffect(() => {
    if (!entry) return
    const next = entryCanonicalReplace(location.pathname + location.search, entry.path, entry.id)
    if (next) navigate(next, { replace: true, scroll: false })
  }, [entry])
  useEffect(() => {
    if (account.loading) return
    const path = location.pathname + location.search
    if (entry) {
      // The category is the event value, not the chip (#905: 观点对比 still reports 群友讨论).
      const detail = { type: '条目' as const, id: entry.id, title: entry.title, category: eventTypeLabel(entry.type) }
      report(contentOpen('条目', entry.id, { ...detail, topic: entry.topic?.id }, isAdmin))
      notePageContent(path, detail)
      return
    }
    if (!res.loading) notePageContent(path, null)
  }, [entry?.id, res.loading, account.loading, isAdmin])
  const link = useCopy('复制受限，请直接复制地址栏里的链接')
  if (!id) return <StateView kind="not-found" action={<a href="/entries" className="text-link">去看全部答案</a>} />
  return (
    <div className="flex flex-col gap-7">
      <div className="flex flex-wrap items-center gap-2.5 text-sm text-muted-foreground">
        {/* Same shape as the Q&A and topic breadcrumbs (#826): 首页 first, › between. */}
        <nav aria-label="面包屑" className="flex flex-wrap items-center gap-2.5">
          <a href="/" className="hit-area text-link">首页</a><span aria-hidden>›</span>
          <a href="/entries" className="hit-area text-link">答案</a>
          {entry?.topic && <><span aria-hidden>›</span><a href={topicHref(entry.topic.id)} className="hit-area text-link">{entry.topic.name}</a></>}
          {entry?.topic && entry.step != null && <><span aria-hidden>›</span><span className="text-foreground">{stepNo(entry.step)} {entry.stepName}</span></>}
        </nav>
        {entry && <Button variant="outline" className="ml-auto bg-card" onClick={() => void link.copy(location.href)}><CopyLabel state={link.state} idle="复制链接" /></Button>}
      </div>
      <Loaded res={res} skeleton={3} missing={<MissingContent />}>
        {entry && (
          <div className="flex flex-wrap gap-x-14 gap-y-12">
            <article className="flex min-w-0 max-w-210 flex-[999_1_560px] flex-col gap-7">
              <div className="flex flex-col gap-4">
                <div className="flex flex-wrap items-center gap-3">
                  <TypeChip type={entry.type} label={typeLabel(entry.type)} />
                  <span className="font-mono text-[13px] text-muted-foreground">{['信息截至 ' + entry.asOf, sourceNote(entry.sourceIds.length)].filter(Boolean).join(' · ')}</span>
                  {entry.mayExpire && <StaleBadge />}
                </div>
                <h1 className="font-heading text-[46px] leading-tight text-balance">{entry.title}</h1>
                {!!entry.contributors?.length && <Contributors people={entry.contributors} />}
              </div>
              <section className="flex flex-col gap-3 rounded-[22px] bg-sky-soft px-7 py-6.5">
                <div className="flex items-center gap-2.5"><Mascot mood="calm" size={40} /><span className="text-[15px] font-bold">夹夹的结论</span></div>
                <p className="text-[21px] leading-relaxed font-medium">{entry.conclusion}</p>
              </section>
              <EntryDiscussion ids={entry.sourceIds} />
              {!!entry.points.length && (
                <section className="flex flex-col gap-3.5">
                  <h2 className="font-heading text-2xl">要点</h2>
                  <ol className="flex list-decimal flex-col gap-3 pl-5.5 text-[17px] leading-relaxed">{entry.points.map((p, i) => <li key={i}>{p}</li>)}</ol>
                </section>
              )}
              {entry.discussion && <Sides discussion={entry.discussion} />}
              <ContentFeedback type="条目" id={entry.id} title={entry.title} isAdmin={isAdmin} />
              <section className="flex flex-col gap-3.5">
                <h2 id="entry-sources" className="scroll-mt-24 font-heading text-2xl">原始讨论与来源</h2>
                <div className="flex flex-col gap-5 rounded-[20px] border bg-card px-6 py-5.5">
                  {entry.sourceIds.map((sid, i) => <Source key={sid} id={sid} first={i === 0} />)}
                </div>
                <Revisions revisions={entry.revisions} />
              </section>
              {context && <section aria-label="私下问夹夹" className="flex flex-col gap-3 border-t pt-6"><AskChips context={context} /><p className="text-sm text-muted-foreground">这里是仅自己可见的 AI 对话，不会发布到公开讨论。</p></section>}
              <McpEntry />
            </article>
            <aside className="flex flex-[1_1_320px] flex-col gap-5">
              {!!entry.relatedIds.length && (
                <section className="flex flex-col rounded-[20px] border bg-card p-6">
                  <h2 className="mb-2 text-[17px] font-bold">相关答案</h2>
                  {entry.relatedIds.slice(0, 6).map(rid => <Related key={rid} id={rid} />)}
                </section>
              )}
              {entry.topic && <TopicProgress topicId={entry.topic.id} topicName={entry.topic.name} step={entry.step} />}
              <section className="flex flex-col gap-2 rounded-[20px] bg-secondary p-6 text-sm leading-relaxed text-muted-foreground">
                <span className="text-[15px] font-bold text-foreground">这条答案怎么来的</span>
                夹夹把群里的讨论整理成结论和要点，管理员审核后公开。原回答完整保留在“来源”里；引用的原始讨论被撤回时，答案会一起下线。
              </section>
            </aside>
          </div>
        )}
      </Loaded>
    </div>
  )
}

function Sides({ discussion }: { discussion: NonNullable<PublicEntryDetail['discussion']> }) {
  return (
    <section className="flex flex-col gap-3.5">
      <h2 className="font-heading text-2xl">各方的理由</h2>
      <div className="grid gap-4" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(260px, 100%), 1fr))' }}>
        {discussion.sides.map((side, i) => (
          <div key={i} className="flex flex-col gap-2.5 rounded-[18px] border bg-card p-5">
            <span className="text-base font-bold">{side.label}</span>
            <ul className="flex list-disc flex-col gap-1.5 pl-5 text-[15px] leading-relaxed text-muted-foreground">{side.reasons.map((r, j) => <li key={j}>{r}</li>)}</ul>
          </div>
        ))}
      </div>
      {discussion.consensus && <p className="rounded-[16px] bg-secondary px-5 py-4 text-[15px] leading-relaxed"><strong>共识：</strong>{discussion.consensus}</p>}
    </section>
  )
}

/** A source is normally a Q&A (its id is the question's id). Older entries migrated from 精华 may
 * cite a single message instead, which is shown as it is. */
function Source({ id, first }: { id: string; first: boolean }) {
  const qa = useResource<PageData<Conversation>>(`/api/public/conversations?${new URLSearchParams({ id })}`, opts)
  const [open, setOpen] = useState(false)
  const item = qa.data?.items[0]
  const frame = first ? '' : 'border-t pt-5'
  if (qa.loading) return <Skeleton className="h-24 rounded-2xl" />
  if (qa.error || item?.kind !== 'qa') return <div className={frame}><MessageSource id={id} /></div>
  return (
    <div className={`flex flex-col gap-4 ${frame}`}>
      <div className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-secondary text-sm font-bold">{initialOf(item.question.speaker)}</span>
        <div className="flex min-w-0 flex-col gap-1">
          <span className="flex flex-wrap items-center gap-x-1.5 text-[13px] text-muted-foreground">{item.question.speaker}<LevelBadge level={item.question.level} /> · {beijingTime(item.question.t)} 在群里提问</span>
          <span className="text-[17px] font-medium"><SafeText text={item.question.text} /></span>
        </div>
      </div>
      <div className="flex items-start gap-3 border-t border-dashed pt-4">
        <Mascot mood="calm" size={36} />
        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="text-[13px] text-muted-foreground">夹夹的回答 · {answerLength(item.answer.text)}</span>
          <div className="text-[15px] leading-relaxed text-muted-foreground">{open ? <SafeText text={item.answer.text} /> : excerpt(item.answer.text, 140)}</div>
          <span className="mt-1 flex flex-wrap gap-2">
            <Button variant="outline" size="sm" className="max-sm:h-11" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? '收起回答' : '展开完整回答'}</Button>
            <Button variant="ghost" size="sm" className="max-sm:h-11" asChild><a href={qaHref(item.id, item.path)}>打开原始讨论</a></Button>
          </span>
        </div>
      </div>
    </div>
  )
}

function MessageSource({ id }: { id: string }) {
  const res = useResource<{ items: Message[] }>(`/api/public/messages?ids=${encodeURIComponent(id)}`, opts)
  const message = res.data?.items[0]
  if (res.loading) return <Skeleton className="h-16 rounded-2xl" />
  return message ? <div className="flex flex-col gap-3"><Bubble message={message} /><div className="flex flex-wrap gap-2"><Button variant="ghost" size="sm" asChild><a href={`/discussions?${new URLSearchParams({ id })}`}>打开原始讨论</a></Button></div></div> : <p className="text-sm text-muted-foreground">这条来源暂时看不到了。</p>
}

function Revisions({ revisions }: { revisions: PublicEntryDetail['revisions'] }) {
  if (!revisions.length) return null
  return (
    <details className="text-[13px] leading-relaxed text-muted-foreground">
      <summary className="cursor-pointer">整理记录（{revisions.length} 次）</summary>
      <ol className="mt-2 flex flex-col gap-1.5">{[...revisions].reverse().map((r, i) => <li key={i}><span className="font-mono">{beijingTime(r.at)}</span> {r.summary}</li>)}</ol>
    </details>
  )
}

function Related({ id }: { id: string }) {
  const res = useResource<PageData<PublicEntryDetail>>(`/api/public/entries?${new URLSearchParams({ id })}`, opts)
  const e = res.data?.items[0]
  if (!e) return null
  return (
    <a href={entryHref(e.id, e.path)} className="flex flex-col gap-1.5 border-t py-3.5 text-foreground no-underline">
      <TypeChip type={e.type} label={typeLabel(e.type)} />
      <span className="text-base leading-normal font-bold">{e.title}</span>
    </a>
  )
}

function TopicProgress({ topicId, topicName, step }: { topicId: string; topicName: string; step: number | null }) {
  const res = useResource<{ items: TopicSummary[] }>('/api/public/topics', opts)
  const steps = res.data?.items.find(t => t.id === topicId)?.steps ?? []
  const next = step != null ? steps.slice(step + 1).find(s => s.count > 0) : undefined
  return (
    <section className="flex flex-col gap-3 rounded-[20px] border bg-card p-6">
      <span className="text-[13px] text-muted-foreground">在专题「{topicName}」里</span>
      {step != null && steps.length > 0 && <>
        <div className="flex gap-1.5" aria-hidden>{steps.map(s => <span key={s.index} className={`h-1.5 grow rounded-full ${s.index < step ? 'bg-filo-sky' : s.index === step ? 'bg-primary' : 'bg-border'}`} />)}</div>
        <span className="text-[15px] font-bold">第 {step + 1} 步：{steps[step]?.name}</span>
      </>}
      <a href={topicHref(topicId)} className="text-sm text-link">{next ? `下一步：${next.name} →` : '看整个专题 →'}</a>
    </section>
  )
}

/** #734: who the answer came from. Names that link are people who turned attribution on. */
export function Contributors({ people }: { people: Contributor[] }) {
  return (
    <p className="text-[15px] leading-relaxed text-muted-foreground">
      由 {people.length} 位群友的发言整理：{people.map((p, i) => <span key={`${p.name}-${i}`}>{i > 0 && '、'}<ContributorName person={p} /></span>)}
    </p>
  )
}

/** Resolve the actual public source, including legacy standalone messages. */
function EntryDiscussion({ ids }: { ids: string[] }) {
  const res = useResource<PageData<Conversation>>(ids[0] ? `/api/public/conversations?${new URLSearchParams({ id: ids[0] })}` : null, opts)
  const item = res.data?.items.find(item => item.id === ids[0])
  const supported = item?.kind === 'qa' || (item?.kind === 'standalone' && item.message.role === 'user')
  if (!res.loading && !res.error && !supported && ids.length > 1) return <EntryDiscussion key={ids[1]} ids={ids.slice(1)} />
  const href = supported ? `/community?${new URLSearchParams({ sourceId: item.id })}` : undefined
  const actions = href && <div className="flex flex-wrap items-center gap-2.5">
    <Button variant="outline" className="h-11 rounded-xl bg-card px-4 text-sm" asChild><a href={href}><MessageCircle className="size-4" />继续讨论</a></Button>
  </div>
  return <div aria-label="原始讨论快捷入口" className="flex flex-col items-start gap-2.5">{href ? <>{actions}<p className="text-[13px] leading-relaxed text-muted-foreground">和其他读者交流，发言审核后公开。</p></> : <p role="status" className="text-sm text-muted-foreground">{res.loading ? '正在加载讨论入口…' : '原始讨论暂时不可用，请稍后重试。'}</p>}</div>
}
