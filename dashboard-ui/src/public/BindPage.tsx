import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, Loader2, PartyPopper, RefreshCw, TriangleAlert } from 'lucide-react'
import { CopyLabel } from '@/components/site/CopyLabel'
import { useCopy } from '@/lib/use-copy'
import { Mascot } from '@/components/site/Mascot'
import { StateView } from '@/components/site/StateView'
import { navigate } from './router'
import { bindProgress, expiryText, formatBindCode } from './account'
import { accountChanged, BINDING_OPEN, useAccount, useQqBinding } from './use-account'
import { bindEvent, report } from './analytics'
import { usageAdmin } from './is-admin'
import { BIND_NOTE, BIND_PERKS } from './bind-perks'

/** Bind QQ (#225, flow from #213): get a code, send "绑定 <码>" to 夹夹 in a private chat, reply 确认
 * in QQ. The page polls the binding status and finishes by itself. */
export function BindPage() {
  const { state, me } = useAccount()
  const binding = useQqBinding(state === 'in')
  const [code, setCode] = useState<{ code: string; expiresAt: string; issuedAt: number } | null>(null)
  const [error, setError] = useState(''), [now, setNow] = useState(() => Date.now()), [round, setRound] = useState(0)
  const copied = useCopy('复制受限，请手动选中绑定码')

  useEffect(() => { if (state === 'out' || state === 'off') navigate(`/login?${new URLSearchParams({ next: '/account/bind' })}`, { replace: true }) }, [state])
  const bound = binding.data?.bound === true, unbound = binding.data?.bound === false
  const boundBefore = useRef<boolean | null>(null)
  useEffect(() => {
    if (!binding.data) return
    const isBound = binding.data.bound === true
    report(bindEvent(boundBefore.current, isBound, usageAdmin()))
    boundBefore.current = isBound
  }, [binding.data])
  // One code per round; "重新生成" starts the next round. State only changes after the request returns.
  useEffect(() => {
    if (!unbound) return
    let live = true
    void (async () => {
      const r = await fetch('/api/auth/qq/bind', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => null)
      const data = await r?.json().catch(() => null)
      if (!live) return
      if (r?.ok && typeof data?.code === 'string') setCode({ code: data.code, expiresAt: data.expiresAt, issuedAt: Date.now() })
      else setError(data?.error ?? '绑定码生成失败，请稍后再试')
    })()
    return () => { live = false }
  }, [unbound, round])
  const again = () => { setCode(null); setError(''); setRound(n => n + 1) }
  const busy = unbound && !code && !error
  // Wait for the QQ side: refresh the status every 3 seconds while a code is out.
  useEffect(() => {
    if (!code || bound) return
    const t = setInterval(() => { setNow(Date.now()); accountChanged() }, 3000)
    const tick = setInterval(() => setNow(Date.now()), 1000)
    return () => { clearInterval(t); clearInterval(tick) }
  }, [code, bound])

  if (!BINDING_OPEN) return <StateView kind="unavailable" title="绑定 QQ 还没开放" description="QQ 那边的确认流程接上后就会开放。" action={<a href="/account" className="text-link">回到账号设置</a>} />
  const expired = code ? expiryText(code.expiresAt, now) === '已过期' : false
  const progress = code ? bindProgress(code.issuedAt, now, binding.data?.bound === false && binding.data.pending === true) : null
  return (
    <div className="mx-auto flex w-full max-w-280 flex-col gap-7">
      <div className="flex flex-col gap-2.5">
        <nav aria-label="面包屑" className="flex gap-2.5 text-sm text-muted-foreground"><a href="/account" className="text-link">账号设置</a><span>/</span><span>绑定 QQ</span></nav>
        <div className="flex items-center gap-3"><h1 className="font-heading text-[38px] leading-tight">绑定 QQ</h1><span className="rounded-full bg-secondary px-2.5 py-0.5 text-[13px] font-bold">可选</span></div>
      </div>
      <div className="grid items-start gap-7" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(380px, 100%), 1fr))' }}>
        <section className="flex flex-col gap-4">
          <span className="text-base font-bold">绑定后，只要你还在群里，就可以</span>
          {BIND_PERKS.map(([title, text]) => (
            <div key={title} className="flex gap-3">
              <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-sky-soft"><Check className="size-3.5" /></span>
              <span className="flex flex-col gap-0.5"><span className="text-[15px] font-bold">{title}</span><span className="text-sm leading-relaxed text-muted-foreground">{text}</span></span>
            </div>
          ))}
          <p className="text-[13px] leading-relaxed text-muted-foreground">{BIND_NOTE}不绑定也能在网页上问夹夹。</p>
        </section>

        <section className="flex flex-col gap-5 rounded-[24px] border bg-card p-7">
          {bound ? (
            <div className="flex flex-col items-center gap-3 py-8 text-center transition-[opacity,translate] duration-300 ease-out starting:translate-y-2 starting:opacity-0">
              {/* Once per account: the icon settles just after the text, no bounce. */}
              <PartyPopper className="size-10 text-primary transition-[opacity,scale,rotate] delay-75 duration-400 ease-out starting:-rotate-12 starting:scale-90 starting:opacity-0" />
              <span className="font-heading text-2xl">绑定好了</span>
              <span className="text-sm text-muted-foreground">{binding.data?.bound && binding.data.inGroup ? '已确认你还在群里，现在是群友身份。' : '绑定成功，但暂时没查到你在群里，所以还是邮箱账号。'}</span>
              <a href="/" className="press mt-2 flex h-11 items-center rounded-xl bg-primary px-5 text-sm font-bold text-primary-foreground no-underline">回到工作台</a>
            </div>
          ) : <>
            <Step n={1} title="你的绑定码">
              <div className="flex gap-2.5">
                <span className={`flex h-14 grow items-center justify-center rounded-2xl bg-secondary font-mono text-[26px] font-medium tracking-[0.12em] ${expired ? 'text-muted-foreground line-through' : ''}`}>{code ? formatBindCode(code.code) : busy ? <Loader2 className="size-5 animate-spin" /> : '—'}</span>
                <button type="button" disabled={!code || expired} onClick={() => code && void copied.copy(code.code)} className="flex h-14 min-w-28 items-center justify-center gap-2 rounded-2xl border px-4 text-[15px] font-bold disabled:opacity-50"><CopyLabel state={copied.state} idle="复制" /></button>
              </div>
              <span className="flex items-center justify-between text-[13px] text-muted-foreground">
                {code ? expiryText(code.expiresAt, now) : error || '正在生成…'}
                {(expired || error) && <button type="button" onClick={again} className="flex items-center gap-1 text-link"><RefreshCw className="size-3.5" />重新生成</button>}
              </span>
            </Step>
            <Step n={2} title="把绑定码私信发给夹夹">
              <span className="text-[13px] leading-relaxed text-muted-foreground">直接发上面的绑定码就行，大小写和中间的短横线都不影响。在群里点夹夹的头像，就能发起临时会话。</span>
            </Step>
            <Step n={3} title="在 QQ 里回复「确认」">
              <div className="flex items-start gap-2.5">
                <Mascot mood="calm" size={32} />
                <span className="rounded-[4px_14px_14px_14px] bg-sky-soft px-3.5 py-2.5 text-sm leading-relaxed">你正在把 QQ 绑定到 {me?.email ?? '你的邮箱'}，回复“确认”完成。</span>
              </div>
            </Step>
            {code && !expired && (progress === 'quiet' ? (
              <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-coral-ink/40 bg-coral-soft px-4 py-3">
                <TriangleAlert className="size-4 shrink-0 text-coral-ink" />
                <span className="flex-[1_1_240px] text-[15px] leading-relaxed">发出 1 分钟还没收到夹夹的回复？请检查码是否抄对，或者重新生成一个。</span>
                <button type="button" onClick={again} className="flex items-center gap-1 text-sm font-bold text-link"><RefreshCw className="size-3.5" />重新生成</button>
              </div>
            ) : (
              <div role="status" className="flex items-center gap-3 rounded-xl border border-dashed border-filo-sky px-4 py-3">
                <Loader2 className="size-4 animate-spin text-muted-foreground" />
                <span className="text-[15px]">{progress === 'received' ? '夹夹收到绑定码了，在 QQ 里回复「确认」，这里会自动完成…' : '发给夹夹后，它会回你一条确认消息；确认后这里会自动完成…'}</span>
              </div>
            ))}
            <p className="rounded-xl bg-coral-soft px-4 py-3 text-[13px] leading-relaxed">绑定码 10 分钟内有效，只能用一次。不要把绑定码发给别人，也不要替别人发送：回复“确认”前，先看清夹夹报的邮箱是不是你自己的。</p>
            <a href="/" className="self-end text-sm font-bold text-link">暂不绑定</a>
          </>}
        </section>
      </div>
    </div>
  )
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2.5">
      <span className="flex items-center gap-2.5 text-sm font-bold"><span className="flex size-6 items-center justify-center rounded-full bg-primary font-mono text-xs text-primary-foreground">{n}</span>{title}</span>
      {children}
    </div>
  )
}
