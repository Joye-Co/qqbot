import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { McpEntry } from './McpEntry'
import { ArrowLeft, BookMarked, ChevronLeft, ChevronRight, Inbox, MessageCircle, RefreshCw, Search, UserRound, X } from 'lucide-react'
import { CopyLabel } from '@/components/site/CopyLabel'
import { useCopy } from '@/lib/use-copy'
import { Button } from '@/components/ui/button'
import { StateView } from '@/components/site/StateView'
import { SafeText } from '@/components/site/SafeText'
import { Mascot } from '@/components/site/Mascot'
import { DateRangePicker } from '@/components/site/DateRangePicker'
import { TypeChip } from '@/components/site/EntryCard'
import { hasItems } from '@/api'
import { useResource } from '@/use-resource'
import { typeLabel } from '@/site-presets'
import type { Conversation, PageData, PublicEntry, TopicSummary } from '@/types'
import { entriesBySource, entrySourcesQuery } from './entries'
import { documentTitle, entryHref, matchesPublicId, pageForQaIndex, qaCanonicalReplace, qaHref, qaPageTitle, standaloneRedirect, topicItemHref, topicPageHref } from './route'
import { navigate } from './router'
import { topicOpenTrack } from './topic-analytics'
import { answerLength, beijingTime, excerpt, initialOf, publicText } from './present'
import { Bubble, Loaded, MissingContent } from './ui'
import { SearchLimited, useSearchLimit } from './search-limit'
import { AskChips } from './AgentPanel'
import { useAgentPage } from './use-agent'
import { claimSearch, notePageContent, qaOpen, report } from './analytics'
import { ContentFeedback } from './ContentFeedback'
import { useAccount } from './use-account'
import { LevelBadge } from './LevelBadge'
import { foldQaRows } from './qa-fold'
import { conversationsQuery, ENTRY_FILTERS, qaSearchText, speakerHref, speakerParam, withoutSearchParam, type EntryFilter } from './qa-filters'

const PAGE_SIZE = 20
type Standalone = Extract<Conversation, { kind: 'standalone' }>
const sameQa = (item: Conversation, key: string) => item.id === key || (item.kind === 'qa' && !!item.code && item.code === key)

/** 问答 as an inbox: the list stays on the left while a thread opens on the right, like an agent's
 * conversation history. Selecting a Q&A pushes `/discussions?id=…` (shareable, back button works)
 * without reloading the list; on narrow screens the thread replaces the list. */
/** A scroller that says so: a thin fade on the edge that still has content, gone once that edge is reached (#1493).
 * It sits over the scroller's padding-free edge, ignores pointer events and is hidden from assistive tech. */
function ScrollFade({ label, className, children }: { label: string; className: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const [more, setMore] = useState({ below: false, right: false })
  const update = useCallback(() => {
    const el = ref.current
    if (!el) return
    const below = el.scrollTop + el.clientHeight < el.scrollHeight - 1
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1
    setMore(prev => (prev.below === below && prev.right === right ? prev : { below, right }))
  }, [])
  useEffect(() => {
    update()
    const el = ref.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(el)
    for (const child of Array.from(el.children)) observer.observe(child)
    return () => observer.disconnect()
  }, [update, children])
  return (
    <div className="relative min-w-0">
      <div ref={ref} aria-label={label} onScroll={update} className={className}>{children}</div>
      <span aria-hidden data-scroll-fade="below" className={`pointer-events-none absolute inset-x-0 bottom-0 h-6 bg-linear-to-t from-background to-transparent transition-opacity ${more.below ? 'opacity-100' : 'opacity-0'}`} />
      <span aria-hidden data-scroll-fade="right" className={`pointer-events-none absolute inset-y-0 right-0 w-8 bg-linear-to-l from-background to-transparent transition-opacity ${more.right ? 'opacity-100' : 'opacity-0'}`} />
    </div>
  )
}

export function QaPage({ id }: { id: string }) {
  const urlQ = qaSearchText(new URLSearchParams(location.search).get('q') ?? '')
  const [q, setQ] = useState(urlQ), [draft, setDraft] = useState(urlQ)
  const [from, setFrom] = useState(''), [to, setTo] = useState(''), [page, setPage] = useState(1)
  const urlQSeen = useRef(urlQ)
  if (urlQSeen.current !== urlQ) { urlQSeen.current = urlQ; setQ(urlQ); setDraft(urlQ); setPage(1) }
  const urlTopicRaw = new URLSearchParams(location.search).get('topic') ?? ''
  const urlTopic = /^[a-z0-9-]{1,40}$/.test(urlTopicRaw) ? urlTopicRaw : ''
  const [topic, setTopic] = useState(urlTopic)
  const urlTopicSeen = useRef(urlTopic)
  if (urlTopicSeen.current !== urlTopic) { urlTopicSeen.current = urlTopic; setTopic(urlTopic); setPage(1) }
  const [view, setView] = useState<'qa' | 'other'>('qa')
  // #226: entry status and the asker, as this reader sees the name.
  const [entry, setEntry] = useState<EntryFilter>(''), [speaker, setSpeaker] = useState(() => speakerParam(location.search))
  const [note, setNote] = useState<Standalone | null>(null)
  // Q&As already distilled into entries get a mark in the list.
  const account = useAccount(), isAdmin = account.me?.isAdmin
  const query = conversationsQuery({ page, pageSize: PAGE_SIZE, view, q, from, to, entry, speaker, topic })
  const res = useResource<PageData<Conversation>>(`/api/public/conversations?${query}`, { publicOnly: true, validate: hasItems, keep: true })
  const limited = useSearchLimit(res, 'discussions', q)
  const folders = useResource<{ items: TopicSummary[] }>('/api/public/topics', { publicOnly: true, validate: hasItems })
  const chips = (folders.data?.items ?? []).filter(item => item.entryCount > 0)
  useEffect(() => {
    // #495: emptying the box is not a search. An empty query would be counted as 没搜到.
    if (account.loading || res.pending || !q.trim()) return
    report(claimSearch('discussions', q, res.data ? { results: res.data.total } : null, isAdmin))
  }, [q, res.data, res.pending, account.loading, isAdmin])
  const data = res.data, items = data?.items ?? []
  const filtered = !!(q || from || to || speaker || topic || (view === 'qa' && entry))
  const pages = Math.max(1, Math.ceil((data?.total ?? 0) / PAGE_SIZE))
  const folded = foldQaRows(items)
  const [showLow, setShowLow] = useState(false)
  const listRef = useRef<HTMLDivElement>(null), asideRef = useRef<HTMLElement>(null)
  // From lg up the list scrolls under a fixed header; below lg the header scrolls with the list (#1354).
  const toTop = () => { listRef.current?.scrollTo(0, 0); asideRef.current?.scrollTo(0, 0) }
  const qaIds = view === 'qa' ? items.map(i => i.id) : []
  const linkedRes = useResource<PageData<PublicEntry>>(entrySourcesQuery(qaIds), { publicOnly: true, validate: hasItems, keep: true })
  const linked = entriesBySource(linkedRes.data?.items ?? [], qaIds)

  const viewRef = useRef(view)
  viewRef.current = view
  // Opening /discussions?id= for a 群友讨论 must leave the Q&A tab, or the row is not in the list.
  const alignList = useCallback((next: 'qa' | 'other') => {
    if (viewRef.current === next) return
    viewRef.current = next
    setView(next)
    setPage(1)
  }, [])
  const open = (item: Conversation) => {
    setNote(null)
    const href = item.kind === 'qa' ? qaHref(item.id, item.path) : topicItemHref({ kind: 'discussion', id: item.id })
    if (!sameQa(item, id)) navigate(href, { scroll: false })
  }
  const reset = (fn: () => void) => { fn(); setPage(1); toTop() }
  const turn = (next: number) => { setPage(next); toTop() }
  // A shared `/?view=qa&id=` link must land on that row, including when it is not on page 1.
  const jumped = useRef('')
  const onIndex = useCallback((index: number) => {
    if (!id || jumped.current === id) return
    const next = pageForQaIndex(index, PAGE_SIZE)
    if (next === undefined) return
    jumped.current = id
    setPage(current => current === next ? current : next)
  }, [id])
  const scrolled = useRef('')
  useEffect(() => {
    if (!id || scrolled.current === id) return
    const row = document.getElementById(`qa-row-${id}`) ?? document.querySelector(`[data-qa-code="${CSS.escape(id)}"]`)
    if (!row) return
    scrolled.current = id
    row.scrollIntoView({ block: 'nearest' })
  }, [id, items])
  // "只看 TA 的提问" from a thread: back to the list (so it shows on narrow screens), with a shareable URL.
  const onlySpeaker = (name: string) => { setNote(null); reset(() => setSpeaker(name)); navigate(speakerHref(name), { scroll: false }) }
  const clearSpeaker = () => {
    reset(() => setSpeaker(''))
    if (!speakerParam(location.search)) return
    const params = new URLSearchParams(location.search)
    params.delete('speaker')
    const qs = params.toString()
    navigate(qs ? `/discussions?${qs}` : '/discussions', { replace: true, scroll: false })
  }
  // Empty text (the clear button, deleting the last character, or the browser's own cancel) drops
  // the filter at once and takes `q` off the address. Other params, such as id, speaker and topic, stay.
  const clearQuery = () => {
    setDraft('')
    if (q) reset(() => setQ(''))
    const next = withoutSearchParam(location.pathname, location.search)
    if (next !== location.pathname + location.search) navigate(next + location.hash, { replace: true, scroll: false })
  }
  const onDraft = (value: string) => { if (!qaSearchText(value)) clearQuery(); else setDraft(value) }
  // Some browsers clear type=search and fire `search` without an input event. The button is hidden;
  // this still drops the filter if one of them does.
  const clearQueryRef = useRef(clearQuery)
  clearQueryRef.current = clearQuery
  useEffect(() => {
    const input = document.getElementById('qa-q') as HTMLInputElement | null
    if (!input) return
    const onSearch = () => { if (!qaSearchText(input.value)) clearQueryRef.current() }
    input.addEventListener('search', onSearch)
    return () => input.removeEventListener('search', onSearch)
  }, [])
  const pickTopic = (slug: string) => {
    reset(() => setTopic(slug))
    const params = new URLSearchParams(location.search)
    params.delete('id')
    if (slug) params.set('topic', slug)
    else params.delete('topic')
    const qs = params.toString()
    navigate(qs ? `/discussions?${qs}` : '/discussions', { scroll: false })
  }

  // j / k move through the list, like most inboxes.
  const selected = note?.id ?? id
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || (e.target as HTMLElement).closest('input, textarea, select, [contenteditable], [role=dialog], [role=listbox]')) return
      if (e.key !== 'j' && e.key !== 'k') return
      const at = items.findIndex(i => i.id === selected)
      const next = items[at === -1 ? 0 : Math.min(items.length - 1, Math.max(0, at + (e.key === 'j' ? 1 : -1)))]
      if (next) { e.preventDefault(); open(next); document.getElementById(`qa-row-${next.id}`)?.scrollIntoView({ block: 'nearest' }) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const reading = !!(id || note)
  // Scrollports used to end on this card's padding edge, so the scrollbar painted on the 1px
  // border and through the 22px corner (#498). 8px on the top, bottom and end keeps a 10px thumb
  // inside the border and inside that corner, without padding the rows or the answer. Below lg an open
  // Q&A drops the card and its scroller, so the page scrolls and the address bar can collapse (#822).
  return (
    <div className={`flex min-h-0 flex-1 overflow-hidden rounded-[22px] border bg-card/40 py-2 pe-2 ${reading ? 'max-lg:overflow-visible max-lg:rounded-none max-lg:border-0 max-lg:bg-transparent max-lg:p-0' : ''}`}>
      {/* #495: this stays a string, not a CSS file. The stylesheet pipeline rewrites
          `-webkit-appearance` to `appearance`, and Chrome still paints the native clear button. */}
      <style>{`#qa-q::-webkit-search-cancel-button,#qa-q::-webkit-search-decoration,#qa-q::-webkit-search-results-button,#qa-q::-webkit-search-results-decoration{-webkit-appearance:none;display:none}#qa-q::-moz-search-clear-button,#qa-q::-ms-clear,#qa-q::-ms-reveal{display:none}`}</style>
      <aside ref={asideRef} aria-label="原始讨论列表" className={`min-h-0 w-full flex-col border-r max-lg:overflow-y-auto lg:flex lg:w-[440px] lg:shrink-0 ${reading ? 'hidden' : 'flex'}`}>
        <div className="flex flex-col gap-3 border-b px-4 pt-5 pb-4 max-sm:gap-2 max-sm:pt-3 max-sm:pb-3 sm:px-5 max-[360px]:px-3">
          <div className="flex items-baseline justify-between gap-3">
            <h1 className="font-heading text-[28px] leading-tight max-sm:text-2xl">原始讨论</h1>
            <span className="font-mono text-xs text-muted-foreground">{data ? `${data.total.toLocaleString()} ${view === 'qa' ? '组' : '条'}` : ''}</span>
          </div>
          <form role="search" className="flex h-11 items-center max-sm:h-10 gap-2 rounded-xl border bg-card px-3" onSubmit={e => { e.preventDefault(); const next = qaSearchText(draft); if (!next) clearQuery(); else reset(() => { setDraft(next); setQ(next) }) }}>
            <label htmlFor="qa-q" className="sr-only">在原始讨论里搜索</label>
            <Search className="size-4 shrink-0 text-muted-foreground" />
            <input id="qa-q" type="search" maxLength={120} value={draft} onChange={e => onDraft(e.target.value)} placeholder="搜问题或回答，回车搜索" className="min-w-0 flex-1 bg-transparent text-[15px] outline-none pointer-coarse:text-base" />
            {draft && <button type="button" aria-label="清空" onClick={clearQuery} className="flex size-7 items-center justify-center rounded-full text-muted-foreground hover:bg-muted"><X className="size-3.5" /></button>}
          </form>
          <div className="flex flex-wrap items-center gap-2 max-[360px]:gap-1">
            <div role="tablist" aria-label="讨论类型" className="flex shrink-0 rounded-xl bg-muted p-1 max-[360px]:p-0.5">
              {([['qa', '一问一答', data?.qaCount], ['other', '群友讨论', data?.otherCount]] as const).map(([key, label, count]) => (
                <button key={key} type="button" role="tab" aria-selected={view === key} onClick={() => reset(() => setView(key))} className={`h-8 shrink-0 whitespace-nowrap rounded-lg px-2 text-sm max-sm:px-1.5 max-[360px]:px-1 max-[360px]:text-[13px] sm:px-3 ${view === key ? 'bg-card font-bold text-foreground shadow-sm' : 'text-muted-foreground'}`}>{label}{count !== undefined && <span className="ml-1 font-mono text-xs opacity-70 max-sm:ml-0.5">{count}</span>}</button>
              ))}
            </div>
            <DateRangePicker from={from} to={to} onChange={(f, t) => reset(() => { setFrom(f); setTo(t) })} className={`relative ml-auto h-10 w-40 max-sm:after:absolute max-sm:after:-inset-x-1.5 max-sm:after:-inset-y-1 max-sm:after:content-[''] lg:w-36 max-sm:w-auto max-sm:px-2 max-lg:mr-0 ${from || to ? 'max-sm:min-w-0 max-sm:flex-auto max-sm:justify-center' : 'max-[400px]:w-9 max-[400px]:justify-center max-[400px]:px-0'}`} labelClassName={from || to ? '' : 'max-[400px]:sr-only'} />
          </div>
          {!!chips.length && (
            <ScrollFade label="话题" className="flex min-w-0 gap-1.5 overflow-x-auto max-sm:max-h-[4.75rem] max-sm:flex-wrap max-sm:overflow-y-auto">
              <button type="button" aria-pressed={!topic} onClick={() => pickTopic('')} className={`h-8 shrink-0 whitespace-nowrap rounded-full border px-3 text-[13px] ${!topic ? 'border-primary bg-primary text-primary-foreground' : 'bg-card text-foreground hover:border-foreground/30'}`}>全部</button>
              {chips.map(item => {
                const slug = item.slug ?? item.id
                return <button key={item.id} type="button" aria-pressed={topic === slug} onClick={() => pickTopic(slug)} className={`h-8 max-w-full shrink-0 truncate whitespace-nowrap rounded-full border px-3 text-[13px] ${topic === slug ? 'border-primary bg-primary text-primary-foreground' : 'bg-card text-foreground hover:border-foreground/30'}`}>{item.name}</button>
              })}
            </ScrollFade>
          )}
          {view === 'qa' && (
            <div aria-label="整理状态" className="flex flex-wrap gap-1.5">
              {ENTRY_FILTERS.map(([key, label]) => <button key={key} type="button" aria-pressed={entry === key} onClick={() => reset(() => setEntry(key))} className={`flex h-8 items-center rounded-full border px-3 text-[13px] ${entry === key ? 'border-primary bg-primary text-primary-foreground' : 'bg-card text-foreground hover:border-foreground/30'}`}>{label}</button>)}
            </div>
          )}
          {filtered && (
            <div className="flex flex-wrap items-center gap-2">
              {speaker && <span className="flex h-7 max-w-full items-center gap-1 rounded-full bg-sky-soft pr-1 pl-2.5 text-[13px]"><UserRound className="size-3.5 shrink-0" /><span className="truncate">只看 {speaker}</span><button type="button" aria-label="不再只看这个人" onClick={clearSpeaker} className="flex size-5 shrink-0 items-center justify-center rounded-full hover:bg-card"><X className="size-3" /></button></span>}
              <button type="button" onClick={() => { setEntry(''); setTopic(''); setDraft(''); reset(() => { setQ(''); setFrom(''); setTo(''); setSpeaker('') }); if (location.search) navigate('/discussions', { replace: true, scroll: false }) }} className="flex items-center gap-1.5 text-[13px] text-muted-foreground hover:text-foreground"><X className="size-3.5" />清除筛选</button>
            </div>
          )}
        </div>
        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto max-lg:flex-none max-lg:overflow-visible">
          {limited ? <SearchLimited /> : <Loaded res={res} skeleton={5}>
            {items.length ? <>
              {folded.rows.map(({ item, same }) => <Row key={item.id} item={item} q={q} selected={sameQa(item, selected)} entries={linked.get(item.id)?.length ?? 0} same={same} onOpen={open} />)}
              {folded.low.length > 0 && (
                <div className="border-b">
                  <button type="button" aria-expanded={showLow} onClick={() => setShowLow(v => !v)} className="flex w-full items-center justify-between gap-2 px-5 py-3 text-left text-[13px] text-muted-foreground hover:bg-card">
                    <span>没有上下文的提问 · {folded.low.length + folded.low.reduce((n, r) => n + r.same, 0)} 条</span><span>{showLow ? '收起' : '展开'}</span>
                  </button>
                  {showLow && folded.low.map(({ item, same }) => <Row key={item.id} item={item} q={q} selected={sameQa(item, selected)} entries={linked.get(item.id)?.length ?? 0} same={same} onOpen={open} />)}
                </div>
              )}
            </>
              : <StateView kind="no-results" title={filtered ? `没找到${q ? `「${excerpt(q, 16)}」` : ''}相关的${view === 'qa' ? '原始讨论' : '讨论'}` : view === 'qa' ? '还没有可以关联的原始讨论' : '还没有公开的群友讨论'} description={filtered ? '换个关键词试试，或者清除筛选。' : '无法可靠关联的记录会留在群友讨论里，不会硬凑成原始讨论。'} />}
          </Loaded>}
        </div>
        <div className="flex items-center justify-between gap-2 border-t px-4 py-2 text-xs text-muted-foreground max-lg:sticky max-lg:bottom-0 max-lg:bg-card">
          <span className="hidden lg:inline">按 <kbd className="rounded border bg-card px-1 font-mono">j</kbd> <kbd className="rounded border bg-card px-1 font-mono">k</kbd> 上下切换</span>
          <span className="ml-auto flex items-center gap-1">
            <Button variant="ghost" size="icon" className="size-8" aria-label="上一页" disabled={page <= 1} onClick={() => turn(page - 1)}><ChevronLeft className="size-4" /></Button>
            <span className="font-mono">{page} / {pages}</span>
            <Button variant="ghost" size="icon" className="size-8" aria-label="下一页" disabled={page >= pages} onClick={() => turn(page + 1)}><ChevronRight className="size-4" /></Button>
          </span>
        </div>
      </aside>
      <section aria-label="原始讨论内容" className={`min-h-0 min-w-0 flex-1 lg:block lg:overflow-y-auto ${reading ? 'block' : 'hidden'}`}>
        {note ? <NoteView item={note} onBack={() => setNote(null)} onSpeaker={onlySpeaker} /> : id ? <Thread key={id} id={id} onSpeaker={onlySpeaker} onIndex={onIndex} onList={alignList} /> : <Empty qa={data?.qaCount} other={data?.otherCount} />}
      </section>
    </div>
  )
}

function Row({ item, q, selected, entries, same = 0, onOpen }: { item: Conversation; q: string; selected: boolean; entries: number; same?: number; onOpen: (item: Conversation) => void }) {
  // Plain clicks open in place; modified clicks keep the link's normal behaviour (new tab etc.).
  const click = (e: MouseEvent) => { if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); onOpen(item) }
  const base = `flex flex-col border-b border-l-[3px] transition-colors ${selected ? 'border-l-primary bg-sky-soft' : 'border-l-transparent hover:bg-card'}`
  const speaker = item.kind === 'qa' ? item.question.speaker : item.message.speaker
  const level = item.kind === 'qa' ? item.question.level : item.message.level
  return (
    <div className={base}>
      <a id={`qa-row-${item.id}`} data-qa-code={item.kind === 'qa' ? item.code : undefined} href={item.kind === 'qa' ? qaHref(item.id, item.path) : topicItemHref({ kind: 'discussion', id: item.id })} onClick={click} aria-current={selected || undefined} className="flex w-full gap-3.5 px-5 py-4 text-foreground no-underline">
        <Avatar speaker={speaker} />
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex justify-between gap-2 text-[13px] text-muted-foreground"><span className="flex min-w-0 items-center gap-1.5"><strong className="truncate text-foreground">{speaker}</strong><LevelBadge level={level} months={false} /></span><span className="shrink-0 font-mono text-xs">{beijingTime(item.t)}</span></span>
          {item.kind === 'qa' ? <>
            <span className="line-clamp-2 text-[15px] leading-snug font-bold">{excerpt(item.question.text, 120)}</span>
            {item.listSubtitle && <span className="text-xs text-muted-foreground">{item.listSubtitle}</span>}
            <span className="flex items-center gap-1.5 text-[13px] text-muted-foreground"><span className="shrink-0 rounded bg-sky-soft px-1.5 font-bold text-foreground">夹夹</span><span className="truncate">{excerpt(item.answer.text, q ? 140 : 80)}</span></span>
            {same > 0 && <span className="text-xs text-muted-foreground">另有 {same} 条相同提问</span>}
            {entries > 0 && <span className="flex items-center gap-1 text-xs font-bold text-link"><BookMarked className="size-3.5" />已整理成答案{entries > 1 && ` · ${entries} 条`}</span>}
          </> : <span className="line-clamp-2 text-[15px] leading-snug">{excerpt(item.message.text, 120)}</span>}
        </span>
      </a>
      {item.topic && <button type="button" {...topicOpenTrack(item.topic.slug, 'qa_card')} onClick={() => navigate(topicPageHref(item.topic!.slug))} className="mb-4 ml-[4.25rem] w-fit rounded-full border bg-card px-2.5 py-0.5 text-xs text-muted-foreground hover:border-foreground/30 hover:text-foreground">{item.topic.name}</button>}
    </div>
  )
}

const Avatar = ({ speaker }: { speaker: string }) => <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-secondary text-sm font-bold">{initialOf(speaker)}</span>


function ThreadBar({ title, time, back, children }: { title: string; time?: string; back: ReactNode; children?: ReactNode }) {
  return (
    <div className="sticky top-0 z-10 flex flex-nowrap items-center gap-1.5 border-b bg-background/95 py-3 backdrop-blur sm:gap-3 lg:px-10">
      <span className="shrink-0 lg:hidden">{back}</span>
      {time ? (
        <span className="flex min-w-0 items-baseline font-mono text-[13px] text-muted-foreground">
          <span className="hidden min-w-0 truncate sm:inline">{title}</span>
          <span className="shrink-0 whitespace-nowrap">{time}</span>
        </span>
      ) : (
        <span className="min-w-0 truncate whitespace-nowrap font-mono text-[13px] text-muted-foreground">{title}</span>
      )}
      <span className="ml-auto flex shrink-0 gap-2">{children}</span>
    </div>
  )
}
const backClass = 'hit-area inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-sm text-link'

/** One Q&A as a conversation: the follow-up context, the member's question, then 夹夹's answer. */
function Thread({ id, onSpeaker, onIndex, onList }: { id: string; onSpeaker: (name: string) => void; onIndex: (index: number) => void; onList: (view: 'qa' | 'other') => void }) {
  const res = useResource<PageData<Conversation>>(`/api/public/conversations?id=${encodeURIComponent(id)}`, { publicOnly: true, validate: hasItems })
  const account = useAccount(), isAdmin = account.me?.isAdmin
  const raw = res.data?.items[0]
  // A permalink matches the short code. A 群友讨论 matches its own message id, not another row.
  const item = raw?.kind === 'qa' ? (raw.id === id || raw.code === id || matchesPublicId(id, raw.id) ? raw : undefined) : raw && matchesPublicId(id, raw.id) ? raw : undefined
  const qa = item?.kind === 'qa' ? item : undefined
  const note = item?.kind === 'standalone' ? item : undefined
  const noteRedirect = note ? standaloneRedirect(location.pathname + location.search, id, note.id) : undefined
  useEffect(() => { if (noteRedirect) navigate(noteRedirect, { replace: true, scroll: false }) }, [noteRedirect])
  const index = res.data?.index
  useEffect(() => {
    if (note) onList('other')
    else if (qa) onList('qa')
    if ((qa || note) && typeof index === 'number') onIndex(index)
  }, [qa, note, index, onList, onIndex])
  useEffect(() => {
    if (!qa) return
    const next = qaCanonicalReplace(location.pathname + location.search, qa.path, qa.id)
    if (next) navigate(next + location.hash, { replace: true, scroll: false })
  }, [qa])
  useEffect(() => {
    if ((qa || note?.message.role === 'user') && location.hash === '#public-discussion') navigate(`/community?${new URLSearchParams({ sourceId: item!.id })}`, { replace: true })
  }, [qa, note])
  // #791: the tab names the question. Going back to the list does not change PublicSite's title, so undo
  // this one, unless another page has already replaced it.
  const pageTitle = qa ? qaPageTitle(qa.question.text) : undefined
  useEffect(() => {
    if (!pageTitle) return
    document.title = pageTitle
    return () => { if (document.title === pageTitle) document.title = documentTitle('qa') }
  }, [pageTitle])
  const context = qa ? { kind: 'qa' as const, id: qa.id, title: excerpt(qa.question.text, 30) } : null
  useAgentPage(context)
  useEffect(() => {
    if (account.loading) return
    const path = location.pathname + location.search
    if (qa) {
      const detail = { type: '问答' as const, id: qa.id, title: publicText(qa.question.text), category: '问答' as const }
      report(qaOpen('qa', qa.id, detail, isAdmin))
      notePageContent(path, detail)
      return
    }
    report(qaOpen(item?.kind, item?.id, null, isAdmin))
    if (!res.loading) notePageContent(path, null)
  }, [qa, item?.id, item?.kind, res.loading, account.loading, isAdmin])
  const link = useCopy('复制受限，请直接复制地址栏里的链接')
  const linked = useResource<PageData<PublicEntry>>(item ? entrySourcesQuery([item.id]) : null, { publicOnly: true, validate: hasItems }).data?.items ?? []

  return (
    <article className="flex min-h-full flex-col">
      <ThreadBar title={note ? '群友讨论 · ' : qa ? '原始讨论 · ' : '原始讨论'} time={note ? beijingTime(note.t) : qa ? beijingTime(qa.question.t) : undefined} back={<a href="/discussions" className={backClass}><ArrowLeft className="size-4" />列表</a>}>
        {(qa || note?.message.role === 'user') && <Button variant="outline" size="sm" className="h-11 bg-card max-[400px]:px-2" asChild><a href={`/community?${new URLSearchParams({ sourceId: item!.id })}`}><MessageCircle className="size-3.5" />继续讨论</a></Button>}
        {/* Below 360px the words would cover the time (#525). The span stays for the accessible name. */}
        {(qa || note) && <Button variant="outline" size="sm" className="bg-card max-[360px]:px-2 max-[360px]:[&_span]:sr-only" onClick={() => void link.copy(location.href)}><CopyLabel state={link.state} idle="复制链接" iconClassName="size-3.5" /></Button>}
      </ThreadBar>
      <div className="mx-auto flex w-full max-w-215 flex-col gap-7 py-6 lg:px-10 lg:py-8">
        <Loaded res={res} skeleton={2} missing={<MissingContent />}>
          {qa ? <>
            <h1 className="sr-only">原始讨论：{excerpt(qa.question.text, 80)}</h1>
            {qa.topic && (
              <nav aria-label="面包屑" className="flex flex-wrap items-center gap-2.5 text-sm text-muted-foreground">
                <a href="/" className="hit-area text-link">首页</a><span aria-hidden>›</span>
                <a href="/topics" className="hit-area text-link">话题</a><span aria-hidden>›</span>
                <a href={topicPageHref(qa.topic.slug)} {...topicOpenTrack(qa.topic.slug, 'breadcrumb')} className="hit-area text-link">{qa.topic.name}</a><span aria-hidden>›</span>
                <span className="text-foreground">这段原始讨论</span>
              </nav>
            )}
            {qa.context?.length ? <details className="rounded-xl bg-muted px-4 py-3 text-sm"><summary className="cursor-pointer text-muted-foreground">这次追问的上文（{qa.context.length} 条）</summary><div className="mt-4 flex flex-col gap-5">{qa.context.map(m => <Bubble key={m.id} message={m} quiet />)}</div></details> : null}
            <section aria-label="原始问答对话" className="flex flex-col gap-7 rounded-[22px] bg-secondary/40 p-4 sm:p-6">
              <div aria-label="群友提问" className="flex flex-row-reverse items-start gap-3">
                <Avatar speaker={qa.question.speaker} />
                <div className="flex min-w-0 max-w-[88%] flex-col items-end gap-2">
                  <span className="flex flex-wrap justify-end items-center gap-x-1.5 text-xs text-muted-foreground"><strong className="text-foreground">{qa.question.speaker}</strong><LevelBadge level={qa.question.level} /> · {beijingTime(qa.question.t)}</span>
                  <div className="prose-roomy rounded-[18px_4px_18px_18px] border bg-card px-4 py-3 text-[15px] leading-relaxed sm:px-5"><SafeText text={qa.question.text} /></div>
                  <OnlySpeaker name={qa.question.speaker} onSpeaker={onSpeaker} />
                </div>
              </div>
              <div aria-label="夹夹回答" className="flex items-start gap-3">
                <Mascot mood="calm" size={36} />
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <span className="text-xs text-muted-foreground"><strong className="text-foreground">夹夹</strong> · {beijingTime(qa.answer.t)} · {answerLength(qa.answer.text)}</span>
                  <div className="prose-roomy rounded-[4px_18px_18px_18px] bg-sky-soft px-4 py-4 sm:px-6 sm:py-5"><SafeText text={qa.answer.text} /></div>
                </div>
              </div>
            </section>
            <ContentFeedback type="问答" id={qa.id} title={publicText(qa.question.text)} isAdmin={isAdmin} />
            <PublicDiscussionList answerId={qa.answer.id} />
            {context && <section aria-label="私下问夹夹" className="flex flex-col gap-3 border-t pt-6"><AskChips context={context} /><p className="text-sm text-muted-foreground">这里是仅自己可见的 AI 对话，不会发布到公开讨论。</p></section>}
            {linked.length > 0 && <LinkedEntries entries={linked} />}
            <p className="text-[13px] leading-relaxed text-muted-foreground">{qa.linkedBy === 'recorded' ? '按原始讨论关联。' : '旧记录按提问人和时间关联。'}提问人可以联系管理员申请撤回这段原始讨论。</p>
            <McpEntry />
          </> : note ? <>
            <h1 className="sr-only">群友讨论：{excerpt(note.message.text, 80)}</h1>
            <Bubble message={note.message} />
            {note.message.role === 'user' && <PublicDiscussionList sourceId={note.message.id} />}
            {linked.length > 0 && <LinkedEntries entries={linked} />}
            <p className="flex flex-wrap items-center gap-x-1.5 text-[13px] text-muted-foreground">这条消息没有可靠关联到夹夹的回答，所以单独列在群友讨论里。{note.message.role === 'user' && <OnlySpeaker name={note.message.speaker} onSpeaker={onSpeaker} label="只看 TA 的发言" />}</p>
          </> : <MissingContent />}
        </Loaded>
      </div>
    </article>
  )
}

/** Filters the list to this asker, by the name shown here. */
function OnlySpeaker({ name, onSpeaker, label = '只看 TA 的提问' }: { name: string; onSpeaker: (name: string) => void; label?: string }) {
  return <button type="button" onClick={() => onSpeaker(name)} className="hit-area text-link hover:underline">{label}</button>
}

/** The entries distilled from this Q&A: the short, maintained version of the answer. */
function LinkedEntries({ entries }: { entries: PublicEntry[] }) {
  return (
    <section aria-label="整理成的答案" className="flex flex-col gap-3 border-t pt-6">
      <span className="flex items-center gap-2 text-[15px] font-bold"><BookMarked className="size-4" />这段讨论已经整理成答案</span>
      {entries.map(e => (
        <a key={e.id} href={entryHref(e.id, e.path)} className="flex flex-col gap-2 rounded-2xl border bg-card px-5 py-4 text-foreground no-underline transition-colors hover:border-foreground/30">
          <span className="flex flex-wrap items-center gap-2"><TypeChip type={e.type} label={typeLabel(e.type)} />{e.topic && <span className="text-[13px] text-muted-foreground">{e.topic.name}</span>}</span>
          <span className="text-base font-bold leading-snug">{e.title}</span>
          <span className="text-sm leading-relaxed text-muted-foreground">{excerpt(e.conclusion, 90)}</span>
        </a>
      ))}
    </section>
  )
}

function PublicDiscussionList({ answerId, sourceId }: { answerId?: string; sourceId?: string }) {
  const res = useResource<{ items: Array<{ id: string; body: string; replyCount: number; createdAt: string }> }>(`/api/public/discussions?${new URLSearchParams(answerId ? { answerId } : { sourceId: sourceId! })}`, { publicOnly: true, validate: (value): value is { items: Array<{ id: string; body: string; replyCount: number; createdAt: string }> } => typeof value === 'object' && value !== null && !Array.isArray(value) && Array.isArray((value as { items?: unknown }).items) })
  if (res.loading && !res.data) return null
  if (res.error) return <section className="flex flex-col gap-2 border-t pt-6"><p className="text-sm text-muted-foreground">公开讨论暂时无法加载。</p><Button variant="outline" size="sm" onClick={res.retry} className="self-start"><RefreshCw className="size-4" />重试</Button></section>
  if (!res.data?.items.length) return null
  return <section aria-label="关联的公开讨论" className="flex flex-col gap-3 border-t pt-6"><div className="flex items-center gap-2"><MessageCircle className="size-4" /><h2 className="font-semibold">已有公开讨论</h2></div>{res.data.items.map(item => <a key={item.id} href={`/community?id=${encodeURIComponent(item.id)}`} className="flex flex-col gap-2 rounded-xl border bg-card px-4 py-3 text-foreground no-underline hover:border-foreground/30"><span className="font-medium leading-relaxed">{item.body}</span><span className="text-xs text-muted-foreground">{item.replyCount} 条回复 · {beijingTime(item.createdAt)} · 查看并参与</span></a>)}</section>
}

/** A member message that could not be paired with an answer; shown as is. */
function NoteView({ item, onBack, onSpeaker }: { item: Standalone; onBack: () => void; onSpeaker: (name: string) => void }) {
  return (
    <article className="flex min-h-full flex-col">
      <ThreadBar title="群友讨论 · " time={beijingTime(item.t)} back={<button type="button" onClick={onBack} className={backClass}><ArrowLeft className="size-4" />列表</button>} />
      <div className="mx-auto flex w-full max-w-215 flex-col gap-5 py-6 lg:px-10 lg:py-8">
        <Bubble message={item.message} />
        <p className="flex flex-wrap items-center gap-x-1.5 text-[13px] text-muted-foreground">这条消息没有可靠关联到夹夹的回答，所以单独列在群友讨论里。{item.message.role === 'user' && <OnlySpeaker name={item.message.speaker} onSpeaker={onSpeaker} label="只看 TA 的发言" />}</p>
      </div>
    </article>
  )
}

function Empty({ qa, other }: { qa?: number; other?: number }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 px-8 py-16 text-center">
      <Mascot mood="curious" size={120} />
      <h2 className="font-heading text-2xl">选一段原始讨论看看</h2>
      <p className="max-w-90 text-[15px] leading-relaxed text-muted-foreground">左边是群友的提问，点开就能看到夹夹的完整回答和追问的上文。</p>
      {qa !== undefined && <span className="flex items-center gap-2 font-mono text-xs text-muted-foreground"><Inbox className="size-4" />{qa} 段原始讨论 · {other ?? 0} 条群友讨论</span>}
    </div>
  )
}
