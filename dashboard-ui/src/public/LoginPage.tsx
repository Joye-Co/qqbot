import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, Check, Loader2, MailCheck } from 'lucide-react'
import { Mascot } from '@/components/site/Mascot'
import { StateView } from '@/components/site/StateView'
import { navigate } from './router'
import { clearAddressToken, emailCheckAfterBlur, isServerPath, shownEmailError, normalizeCode, retryText, safeNext, type EmailCheck } from './account'
import { accountChanged, authPost, useAccount } from './use-account'
import { loginFailEvent, loginSuccessEvent, registerEvent, report } from './analytics'
import { usageAdmin } from './is-admin.ts'
import { noteNewAccount } from './onboarding'
import { BIND_PERKS } from './bind-perks'

const PERKS = [
  ['在网页上问夹夹', '登录就能用：每天都能问，可以接着同一个问题追问。'],
  ['上次来之后的更新', '工作台会列出你上次来之后新增和更新的答案。'],
  ['绑定 QQ（可选）', `${BIND_PERKS[0][0]}，${BIND_PERKS[0][1]}。`],
] as const
const RESEND_AFTER = 60
// The link's token, kept here once it is taken out of the address bar (#474): the page remounts
// when the address changes, and must still offer to confirm. Cleared while this module loads, before
// the rest of the app reads location, and again if the page mounts on a URL that still has it.
let pendingToken = ''
function rememberToken(): string {
  const loc = globalThis.location
  const hist = globalThis.history
  if (!loc || loc.pathname !== '/login' || !hist || typeof hist.replaceState !== 'function') return pendingToken
  const token = clearAddressToken(loc, href => hist.replaceState(hist.state, '', href))
  if (token) pendingToken = token
  return token || pendingToken
}
rememberToken()

/** Where to go after login. The OAuth consent page (#1297) is the Worker's, so it is a full page load. */
const goNext = (next: string) => { if (isServerPath(next)) location.replace(next); else navigate(next, { replace: true }) }

/** Email login (#225): email, then the link in the mail (#260) or its six-digit code. The first
 * successful login creates the account. The link opens /login#token=… (older mails: ?token=…); the
 * token is taken out of the address bar at once and only used when the reader confirms, since mail
 * scanners open links too. */
export function LoginPage() {
  const next = safeNext(new URLSearchParams(location.search).get('next'))
  const [token, setTokenState] = useState(() => rememberToken())
  const setToken = (value: string) => { pendingToken = value; setTokenState(value) }
  const account = useAccount()
  const [step, setStep] = useState<'email' | 'code'>('email')
  const [email, setEmail] = useState(''), [code, setCode] = useState('')
  const [emailCheck, setEmailCheck] = useState<EmailCheck>('pristine')
  const acted = useRef(false)
  const emailMsg = shownEmailError(emailCheck, email)
  const [pending, setPending] = useState<null | 'send' | 'code' | 'link'>(null)
  const [error, setError] = useState(''), [off, setOff] = useState(false)
  const [wait, setWait] = useState(0)
  const codeRef = useRef<HTMLInputElement>(null)
  const busy = pending !== null

  useEffect(() => { if (account.state === 'in') goNext(next) }, [account.state, next])
  useEffect(() => { if (wait <= 0) return; const t = setTimeout(() => setWait(w => w - 1), 1000); return () => clearTimeout(t) }, [wait])
  useEffect(() => { if (step === 'code') codeRef.current?.focus() }, [step])
  // Autofocus and a layout shift can blur this field before the reader has touched it.
  useEffect(() => {
    const arm = () => { acted.current = true }
    window.addEventListener('pointerdown', arm)
    window.addEventListener('keydown', arm)
    return () => { window.removeEventListener('pointerdown', arm); window.removeEventListener('keydown', arm) }
  }, [])

  const markBlur = () => setEmailCheck(check => emailCheckAfterBlur(check, acted.current))
  // The visible `error` string stays on the page. Events take only an allowlisted reason (#477).
  const fail = (reason: unknown) => { report(loginFailEvent('code', reason, usageAdmin())) }
  const succeed = (method: 'code' | 'link', created: boolean | undefined, isAdmin: boolean | undefined) => {
    const admin = isAdmin === true
    report(loginSuccessEvent(method, created === true, admin))
    report(registerEvent(created, admin))
  }

  const send = async () => {
    setEmailCheck('submit')
    if (shownEmailError('submit', email)) return
    if (pending) return
    setPending('send'); setError('')
    try {
      const r = await authPost('email/start', { email: email.trim() })
      if (r.status === 200) { setStep('code'); setCode(''); setWait(RESEND_AFTER); return }
      if (r.status === 404) { setOff(true); return }
      if (r.status === 429) setWait(r.retryAfter ?? RESEND_AFTER)
      else fail(r.reason)
      setError(r.error ?? '验证码发送失败，请稍后再试')
    } finally { setPending(null) }
  }
  const verify = async (value = code) => {
    if (value.length !== 6 || pending) return
    setPending('code'); setError('')
    let done = false
    try {
      const r = await authPost('email/verify', { email: email.trim(), code: value })
      if (r.status === 200) {
        done = true
        succeed('code', r.created, r.isAdmin)
        noteNewAccount(r.created)
        accountChanged()
        setPending(null)
        goNext(next)
        return
      }
      fail(r.reason)
      setError(r.error ?? '验证码错误或已过期'); setCode('')
    } finally { if (!done) setPending(null) }
  }

  const confirm = async () => {
    if (pending) return
    setPending('link'); setError('')
    let done = false
    try {
      const r = await authPost('email/link', { token })
      if (r.status === 200) {
        done = true
        pendingToken = ''
        succeed('link', r.created, r.isAdmin)
        noteNewAccount(r.created)
        accountChanged()
        setPending(null)
        goNext(next)
        return
      }
      if (r.status === 404) { setOff(true); return }
      setError(r.error ?? '链接无效或已过期')
    } finally { if (!done) setPending(null) }
  }

  if (off || account.state === 'off') return <StateView kind="unavailable" title="登录还没开放" description="现在不登录也能看答案和公开讨论。" action={<a href="/" className="text-link">回到首页</a>} />
  const input = 'h-13 w-full rounded-2xl border-[1.5px] border-filo-ink bg-card px-4 text-base outline-none focus-visible:ring-3 focus-visible:ring-ring/50 dark:border-primary'
  const primary = 'flex h-13 w-full items-center justify-center gap-2 rounded-2xl bg-primary text-base font-bold text-primary-foreground disabled:opacity-60'
  return (
    // One column below lg: the form comes first so a phone sees it on the first screen (#820). The perks keep the h1 and stay first for screen readers.
    <div className="mx-auto grid w-full max-w-280 items-stretch gap-8 py-4 lg:grid-cols-2">
      <section className="flex flex-col gap-6 rounded-[28px] bg-sky-soft p-10 max-lg:order-last max-sm:p-6">
        <Mascot mood="happy" size={120} />
        <h1 className="font-heading text-[34px] leading-tight">登录后能做的事</h1>
        <ul className="flex flex-col gap-4">
          {PERKS.map(([title, text]) => (
            <li key={title} className="flex gap-3">
              <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-card"><Check className="size-3.5" /></span>
              <span className="flex flex-col gap-0.5"><span className="text-[17px] font-bold">{title}</span><span className="text-sm leading-relaxed text-muted-foreground">{text}</span></span>
            </li>
          ))}
        </ul>
      </section>

      <section className="flex flex-col gap-6 rounded-[28px] border bg-card p-10 max-sm:p-6">
        <div className="flex flex-col gap-2">
          <h2 className="font-heading text-3xl">邮箱登录</h2>
          <p className="text-[15px] text-muted-foreground">第一次登录会自动创建账号，不需要密码。</p>
        </div>
        {token ? (
          <div className="flex flex-col gap-4">
            <div className="flex items-start gap-3 rounded-2xl bg-sky-soft px-5 py-4">
              <MailCheck className="mt-0.5 size-5 shrink-0" />
              <span className="flex flex-col gap-1"><span className="text-[15px] font-bold">你正在用邮件里的链接登录</span><span className="text-sm leading-relaxed text-muted-foreground">确认是你本人在操作，再点下面的按钮。链接只能用一次，10 分钟内有效。</span></span>
            </div>
            <button type="button" disabled={busy} onClick={() => void confirm()} className={primary}>{pending === 'link' && <Loader2 className="size-4 animate-spin" />}确认登录</button>
            {error && <button type="button" onClick={() => { setToken(''); setError('') }} className="self-center text-sm text-link">重新发一封登录邮件</button>}
          </div>
        ) : <>
        <ol className="flex gap-5 text-sm" aria-label="步骤">
          {(['输入邮箱', '点链接或输验证码'] as const).map((label, i) => {
            const on = (i === 0 && step === 'email') || (i === 1 && step === 'code'), done = i === 0 && step === 'code'
            return (
              <li key={label} aria-current={on ? 'step' : undefined} className={`flex items-center gap-2 ${on ? 'font-bold' : 'text-muted-foreground'}`}>
                <span className={`flex size-6 items-center justify-center rounded-full text-xs ${on || done ? 'bg-primary text-primary-foreground' : 'border'}`}>{done ? <Check className="size-3.5" /> : i + 1}</span>{label}
              </li>
            )
          })}
        </ol>

        {step === 'email' ? (
          <form className="flex flex-col gap-3.5" onSubmit={e => { e.preventDefault(); void send() }}>
            <label htmlFor="login-email" className="text-sm font-bold">邮箱</label>
            <input id="login-email" type="email" inputMode="email" autoComplete="email" autoFocus maxLength={254} value={email} onChange={e => { setEmail(e.target.value); setError('') }} onBlur={markBlur} placeholder="you@example.com" className={input} aria-invalid={!!emailMsg} aria-describedby={emailMsg ? 'login-email-error' : undefined} />
            {emailMsg ? <p id="login-email-error" role="alert" className="text-sm text-coral-ink">{emailMsg}</p> : null}
            <button type="submit" disabled={busy || wait > 0} className={primary}>{pending === 'send' && <Loader2 className="size-4 animate-spin" />}发送登录邮件</button>
          </form>
        ) : (
          <form className="flex flex-col gap-3.5" onSubmit={e => { e.preventDefault(); void verify() }}>
            <div className="flex items-baseline justify-between gap-3">
              <label htmlFor="login-code" className="text-sm font-bold">验证码</label>
              <button type="button" onClick={() => { setStep('email'); setError('') }} className="flex items-center gap-1 text-[13px] text-link"><ArrowLeft className="size-3.5" />换个邮箱</button>
            </div>
            <p className="text-sm leading-relaxed text-muted-foreground">已发到 <strong className="text-foreground">{email.trim()}</strong>：点邮件里的链接就能登录，也可以在这里输入邮件里的 6 位验证码。10 分钟内有效，没收到的话看看垃圾邮件。</p>
            <input id="login-code" ref={codeRef} inputMode="numeric" autoComplete="one-time-code" value={code} aria-invalid={!!error} aria-describedby="login-msg"
              onChange={e => { const v = normalizeCode(e.target.value); setCode(v); setError(''); if (v.length === 6) void verify(v) }}
              placeholder="6 位数字" className={`${input} text-center font-mono text-2xl tracking-[0.4em] placeholder:text-base placeholder:tracking-normal`} />
            <button type="submit" disabled={busy || code.length !== 6} className={primary}>{pending === 'code' && <Loader2 className="size-4 animate-spin" />}{pending === 'code' ? '登录中…' : '登录'}</button>
            <button type="button" disabled={busy || wait > 0} onClick={() => void send()} className="self-center text-sm text-link tabular-nums disabled:text-muted-foreground">{wait > 0 ? retryText(wait) : '重新发送'}</button>
          </form>
        )}
        </>}
        <p id="login-msg" role={error ? 'alert' : undefined} className={`min-h-5 text-sm tabular-nums ${error ? 'text-coral-ink' : 'text-muted-foreground'}`}>{error || (step === 'email' && wait > 0 ? retryText(wait) : '')}</p>
        <p className="mt-auto text-[13px] leading-relaxed text-muted-foreground">登录即表示同意 <a href="/about#privacy" className="text-link">隐私说明</a>。除了登录邮件，只发你开启的邮件。</p>
      </section>
    </div>
  )
}
