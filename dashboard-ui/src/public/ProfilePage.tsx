import { useEffect, useRef, useState } from 'react'
import { ArrowRight, ChevronDown, Lock, PauseCircle, Pencil, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Skeleton } from '@/components/ui/skeleton'
import { Mascot } from '@/components/site/Mascot'
import { StateView } from '@/components/site/StateView'
import { api, toApiError } from '@/api'
import { useResource } from '@/use-resource'
import { navigate } from './router'
import { Loaded } from './ui'
import { BINDING_OPEN, useAccount, useQqBinding } from './use-account'
import { featureOn } from './account'
import {
  PROFILE_PAGE, PROFILE_PATH, PROFILE_TEXT_MAX, basisDay, categoryTone, cleanDraft, draftProblem, factCount, factDates, isProfile, liveCount, locate,
  scopeViews, withEdit, withFact, withoutFact, type Profile, type ProfileFact, type ScopeView,
} from './profile'

/** 我的画像 (#1167): what 夹夹 keeps about the signed-in person (#1157), by where it came from, each with
 * its dates and the questions it rests on. The owner can rewrite or delete one; both show at once and
 * roll back if the server says no. Only the owner's own facts ever reach this page. */
export function ProfilePage() {
  const { state, me } = useAccount()
  useEffect(() => { if (state === 'out' || state === 'off') navigate(`/login?${new URLSearchParams({ next: PROFILE_PAGE })}`, { replace: true }) }, [state])
  const res = useResource<Profile>(featureOn(me, 'profile') ? PROFILE_PATH : null, { validate: isProfile })
  const binding = useQqBinding(!!me)
  // Optimistic changes live here; a background refresh does not overwrite one still on its way.
  const [local, setLocal] = useState<Profile | null>(null)
  const inflight = useRef(0)
  useEffect(() => { if (res.data && !inflight.current) setLocal(res.data) }, [res.data])
  const data = local ?? res.data

  /** Sends one change. Resolves to an error message (and the change undone), or null. */
  const change = async (id: string, body: Record<string, string>, optimistic: (p: Profile) => Profile): Promise<string | null> => {
    const spot = data && locate(data, id)
    if (!data || !spot) return null
    inflight.current++
    setLocal(p => optimistic(p ?? data))
    try {
      setLocal(await api<Profile>(PROFILE_PATH, body, undefined, false, { validate: isProfile }))
      return null
    } catch (e) {
      const error = toApiError(e)
      // 404: not theirs any more (deleted elsewhere). Anything else: put it back as it was.
      setLocal(p => error.kind === 'http' && error.status === 404 ? withoutFact(p ?? data, id) : withFact(p ?? data, spot.scopeKey, spot.index, spot.fact))
      return error.message
    } finally { inflight.current-- }
  }
  const edit = (id: string, text: string) => change(id, { action: 'edit', id, text }, p => withEdit(p, id, text))
  const remove = (id: string) => change(id, { action: 'delete', id }, p => withoutFact(p, id))

  if (!me) return <div className="mx-auto flex w-full max-w-220 flex-col gap-6"><Skeleton className="h-12 w-60 rounded-xl" /><Skeleton className="h-36 rounded-[22px]" /><Skeleton className="h-60 rounded-[22px]" /></div>
  const scopes = data ? scopeViews(data) : []
  const unbound = binding.data?.bound === false
  // A failed read (503 from an edge without the route, a dropped connection) is not 「还没记下什么」: we do not know what is kept. Only a 404 means not open yet.
  const failed = !!res.error && !data && !(res.error.kind === 'http' && res.error.status === 404)
  return (
    <div className="mx-auto flex w-full max-w-220 flex-col gap-8">
      <div className="flex flex-col gap-2.5">
        <nav aria-label="面包屑" className="flex gap-2.5 text-sm text-muted-foreground"><a href="/account" className="text-link">账号设置</a><span>/</span><span>我的画像</span></nav>
        <h1 className="font-heading text-[38px] leading-tight">我的画像</h1>
        <p className="text-base leading-relaxed text-muted-foreground">夹夹从你和它的问答里记下的背景，用来调整回答的深浅。只有你能看到，可以改写或删掉。</p>
      </div>
      {failed ? <LoadFailed message={res.error!.message} busy={res.busy} onRetry={res.retry} /> : <Loaded res={{ ...res, loading: res.loading && !data }} skeleton={3} missing={<StateView kind="unavailable" title="画像还没开放" description="这个功能还在测试，开放的时候会在群里说。" action={<a href="/account" className="text-link">回到账号设置</a>} />}>
        {data && (scopes.length ? (
          <>
            <p className="text-[15px] text-muted-foreground">共 {factCount(data)} 条{liveCount(data) < factCount(data) ? `，回答时会用到其中 ${liveCount(data)} 条` : ''}</p>
            {scopes.map(scope => <ScopeSection key={scope.key} scope={scope} onEdit={edit} onDelete={remove} />)}
            <details className="group rounded-[22px] border bg-card px-7 py-5">
              <summary className="flex cursor-pointer list-none items-center gap-2 text-[15px] font-bold [&::-webkit-details-marker]:hidden">夹夹怎么记、记什么<ChevronDown className="size-4 text-muted-foreground transition-transform group-open:rotate-180" /></summary>
              <HowItWorks className="mt-3" />
            </details>
          </>
        ) : <Empty unbound={unbound} />)}
      </Loaded>}
    </div>
  )
}

function LoadFailed({ message, busy, onRetry }: { message: string; busy: boolean; onRetry: () => void }) {
  return (
    <section data-profile-state="error" role="alert" className="flex flex-col gap-4 rounded-[22px] border border-coral-ink/40 bg-card px-7 py-7">
      <div className="flex flex-col gap-1">
        <span className="font-heading text-[22px]">画像暂时读不出来</span>
        <span className="text-[15px] leading-relaxed text-muted-foreground">{message}。这不代表夹夹没记东西，只是现在取不到；改写和删除也先别试，稍后再来。</span>
      </div>
      <span className="flex flex-wrap items-center gap-3">
        <button type="button" disabled={busy} onClick={onRetry} className="flex h-10 items-center rounded-xl border bg-card px-4 text-sm font-bold disabled:opacity-60">重试</button>
        <a href="/account" className="text-link">回到账号设置</a>
      </span>
    </section>
  )
}

function HowItWorks({ className = '' }: { className?: string }) {
  return (
    <ul className={`flex list-disc flex-col gap-1.5 pl-5 text-[15px] leading-relaxed text-muted-foreground ${className}`}>
      <li>只看你自己问夹夹的问题和它的回答，不旁听群聊，也不看别人的问答。</li>
      <li>记的是你在各方面的水平、在学什么、目标、喜欢怎样的回答和最近在忙什么；不记名字、联系方式、所在地、学校公司、健康、家庭和钱的事。</li>
      <li>只在你提问时用来调整回答的深浅，不会给别人看，也不会在群里说出来。</li>
      <li>你改过的条目，夹夹以后不会再动；删掉的不会再用。</li>
    </ul>
  )
}

function Empty({ unbound }: { unbound: boolean }) {
  return (
    <section className="flex flex-col gap-5 rounded-[22px] border border-dashed px-7 py-7">
      <div className="flex flex-wrap items-center gap-4">
        <Mascot mood="curious" size={64} />
        <div className="flex flex-[1_1_300px] flex-col gap-1">
          <span className="font-heading text-[22px]">还没记下什么</span>
          <span className="text-[15px] leading-relaxed text-muted-foreground">多问夹夹几次，它会慢慢记住你的背景，这里会列出来。</span>
        </div>
      </div>
      <HowItWorks />
      {unbound && (
        <p className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl bg-secondary px-5 py-3.5 text-[15px]">
          <span className="text-muted-foreground">现在只从 QQ 群里的问答记。绑定 QQ 之后，群里记下的会显示在这里。</span>
          {BINDING_OPEN
            ? <a href="/account/bind" className="ml-auto flex min-h-11 items-center gap-1 font-bold text-link">去绑定<ArrowRight className="size-3.5" /></a>
            : <span className="ml-auto flex items-center gap-1.5 text-muted-foreground"><Lock className="size-3.5" />绑定即将开放</span>}
        </p>
      )}
    </section>
  )
}

type Act = (id: string, text: string) => Promise<string | null>
function ScopeSection({ scope, onEdit, onDelete }: { scope: ScopeView; onEdit: Act; onDelete: (id: string) => Promise<string | null> }) {
  return (
    <section aria-label={scope.title} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-x-3 gap-y-1">
        <h2 className="font-heading text-[26px] leading-tight">{scope.title}</h2>
        <span className="pb-0.5 text-sm text-muted-foreground">{scope.facts.length} 条</span>
        {scope.paused && <span className="mb-0.5 flex items-center gap-1 rounded-full bg-secondary px-2.5 py-0.5 text-xs font-bold"><PauseCircle className="size-3.5" />已暂停</span>}
      </div>
      {scope.paused && <p className="text-sm leading-relaxed text-muted-foreground">管理员暂停了这个群的画像：不再记新的，回答时也不用。已有的你仍然可以改或删。</p>}
      <div className="flex flex-col rounded-[22px] border bg-card px-6 py-1">
        {scope.facts.map(f => <FactRow key={f.id} fact={f} onEdit={onEdit} onDelete={onDelete} />)}
      </div>
    </section>
  )
}

function FactRow({ fact: f, onEdit, onDelete }: { fact: ProfileFact; onEdit: Act; onDelete: (id: string) => Promise<string | null> }) {
  const [editing, setEditing] = useState(false), [draft, setDraft] = useState(f.text), [error, setError] = useState('')
  const [asking, setAsking] = useState(false)
  const problem = draftProblem(draft)
  const open = () => { setDraft(f.text); setError(''); setEditing(true) }
  const save = async () => {
    const text = cleanDraft(draft)
    if (problem) { setError(problem); return }
    if (text === f.text) { setEditing(false); return }
    setEditing(false)
    const failed = await onEdit(f.id, text)
    if (failed) { setDraft(text); setError(failed); setEditing(true) } else toast.success('改好了')
  }
  const remove = async () => {
    setAsking(false)
    const failed = await onDelete(f.id)
    if (failed) toast.error(failed); else toast.success('删掉了，夹夹不会再用这条')
  }
  const chars = [...cleanDraft(draft)].length
  return (
    <div data-fact={f.id} className="flex flex-col gap-2 border-b py-4 last:border-b-0">
      <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[13px] text-muted-foreground">
        <span className={`rounded-full px-2 py-0.5 text-xs font-bold ${categoryTone(f.category)}`}>{f.label}</span>
        {f.origin === 'user' && <span className="rounded-full bg-sky-soft px-2 py-0.5 text-xs font-bold text-foreground">你改过</span>}
        {f.expired && <span className="rounded-full border px-2 py-0.5 text-xs">已作废</span>}
        <span>{factDates(f).join(' · ')}</span>
      </span>
      {editing ? (
        <div className="flex flex-col gap-2">
          <textarea aria-label="改写这一条" value={draft} rows={2} maxLength={PROFILE_TEXT_MAX + 20} autoFocus onChange={e => { setDraft(e.target.value); setError('') }}
            onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void save() } if (e.key === 'Escape') setEditing(false) }}
            className="resize-none rounded-xl border bg-background px-3 py-2 text-base leading-7 outline-none focus:border-primary" />
          <span className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => void save()} className="flex h-10 items-center rounded-xl bg-primary px-4 text-sm font-bold text-primary-foreground">保存</button>
            <button type="button" onClick={() => setEditing(false)} className="flex h-10 items-center rounded-xl border bg-card px-4 text-sm">取消</button>
            <span role={error ? 'alert' : undefined} className={`ml-auto text-[13px] ${error ? 'text-coral-ink' : 'text-muted-foreground'}`}>{error || `${chars}/${PROFILE_TEXT_MAX}`}</span>
          </span>
        </div>
      ) : (
        <div className="flex items-start gap-3">
          <span className={`min-w-0 flex-1 text-base font-medium leading-relaxed [overflow-wrap:anywhere] ${f.expired ? 'text-muted-foreground line-through decoration-foreground/30' : ''}`}>{f.text}</span>
          <span className="flex shrink-0 gap-1">
            <button type="button" aria-label="改写这一条" title="改写" onClick={open} className="flex size-10 items-center justify-center rounded-xl text-muted-foreground hover:bg-muted hover:text-foreground"><Pencil className="size-4" /></button>
            <button type="button" aria-label="删除这一条" title="删除" onClick={() => setAsking(true)} className="flex size-10 items-center justify-center rounded-xl text-muted-foreground hover:bg-muted hover:text-coral-ink"><Trash2 className="size-4" /></button>
          </span>
        </div>
      )}
      {f.expired && !editing && <span className="text-[13px] text-muted-foreground">夹夹从后来的问答判断这条已经不成立了，回答时不再用。改写一下可以重新用上。</span>}
      {asking && (
        <div className="flex flex-wrap items-center gap-2.5 rounded-2xl bg-secondary px-4 py-3">
          <span className="flex-[1_1_240px] text-sm">删掉后夹夹回答时不再用这条，也不能恢复。</span>
          <button type="button" onClick={() => void remove()} className="flex h-9 items-center rounded-xl border border-coral-ink/40 bg-card px-4 text-sm font-bold text-coral-ink">删除</button>
          <button type="button" onClick={() => setAsking(false)} className="flex h-9 items-center rounded-xl border bg-card px-4 text-sm">取消</button>
        </div>
      )}
      {f.basis.length > 0 && (
        <details className="group">
          <summary className="flex min-h-8 cursor-pointer list-none items-center gap-1.5 text-[13px] text-muted-foreground [&::-webkit-details-marker]:hidden">依据 {f.basis.length} 次问答<ChevronDown className="size-3.5 transition-transform group-open:rotate-180" /></summary>
          <ul className="mt-1.5 flex flex-col gap-1.5 border-l-2 pl-3.5">
            {f.basis.map((b, i) => <li key={i} className="text-sm leading-relaxed"><span className="mr-2 font-mono text-xs text-muted-foreground">{basisDay(b)}</span>你问：{b.question}</li>)}
          </ul>
        </details>
      )}
    </div>
  )
}

export { ProfileSummary } from './ProfileSummary'
