// Pure rules for the login and account pages (#225); unit-tested.
import { isAdminPath } from '../adminPath.ts'

export type AccountState = 'in' | 'out' | 'off' | 'unknown'
/** From GET /api/auth/me: 200 signed in, 200 `{ loggedIn: false }` or 401 signed out, 404 accounts switched off. */
export function accountState(answer: { status: number; loggedIn?: boolean } | undefined): AccountState {
  if (!answer) return 'unknown'
  if (answer.status === 200 && answer.loggedIn === false) return 'out'
  return answer.status === 200 ? 'in' : answer.status === 401 ? 'out' : answer.status === 404 ? 'off' : 'unknown'
}

/** #1317: which account-page features the Worker answers. A flag the answer does not carry is unknown (the origin does not send them): ask as before. */
export type AccountFeatures = { profile?: boolean; mcpKeys?: boolean; mcpClients?: boolean }
export type SignedInAccount = { loggedIn: true; tier: 'email' | 'member'; email: string; id?: string; isAdmin?: boolean; features?: AccountFeatures }
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** What `/api/auth/me` means for the header. A guest is signed out, not an error: 200 `{ loggedIn: false }`
 * is the normal answer, and an older 401 is the same state (#545). */
export function accountFromMe(status: number, body: unknown): { state: AccountState; me?: SignedInAccount } {
  if (status === 404) return { state: 'off' }
  if (status === 200 && isRecord(body) && body.loggedIn === true && (body.tier === 'email' || body.tier === 'member') && typeof body.email === 'string') {
    const me: SignedInAccount = { loggedIn: true, tier: body.tier, email: body.email }
    if (typeof body.id === 'string') me.id = body.id
    if (body.isAdmin === true) me.isAdmin = true
    if (isRecord(body.features)) {
      const f = body.features, features: AccountFeatures = {}
      for (const key of ['profile', 'mcpKeys', 'mcpClients'] as const) if (typeof f[key] === 'boolean') features[key] = f[key]
      me.features = features
    }
    return { state: 'in', me }
  }
  if (status === 200 && isRecord(body) && body.loggedIn === false) return { state: 'out' }
  if (status === 401) return { state: 'out' }
  if (status === 200) return { state: 'unknown' }
  return { state: accountState({ status }) }
}

/** Where to go after login: a same-site path only, never back to /login and never the admin shell.
 * Without one, the workspace at `/`, where the conversation the visitor started carries on. */
export function safeNext(next: string | null | undefined): string {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return '/'
  const hashAt = next.indexOf('#')
  const beforeHash = hashAt === -1 ? next : next.slice(0, hashAt)
  const queryAt = beforeHash.indexOf('?')
  const path = queryAt === -1 ? beforeHash : beforeHash.slice(0, queryAt)
  return path === '/login' || isAdminPath(path) ? '/' : next
}

/** After login: the OAuth consent page (#1297) is answered by the Worker, not the single-page app, so it needs a full page load. */
export const isServerPath = (next: string) => next.startsWith('/oauth/authorize?')

/** Digits only (full-width ones from Chinese keyboards too), at most six. */
export const normalizeCode = (raw: string) => raw.replace(/[０-９]/g, d => String(d.charCodeAt(0) - 0xff10)).replace(/\D/g, '').slice(0, 6)

const validToken = (token: string | null) => token && /^[A-Za-z0-9_-]{16,256}$/.test(token) ? token : ''
/** The one-time login token of a magic link, URL-safe characters only. New links carry it in the
 * fragment (`/login#token=…`, #342), which never reaches the server or its logs; `?token=` (#260)
 * is still read for links mailed before that change. */
export function linkToken(search: string, hash = '') {
  const fragment = new URLSearchParams(hash.replace(/^#/, ''))
  if (fragment.has('token')) return validToken(fragment.get('token'))
  return validToken(new URLSearchParams(search).get('token'))
}
/** The same address without the token, so it does not stay in the address bar or history. */
export function withoutToken(pathname: string, search: string, hash = '') {
  const params = new URLSearchParams(search)
  params.delete('token')
  const fragment = hash.replace(/^#/, '')
  const rest = fragment.includes('token=') ? new URLSearchParams(fragment) : undefined
  rest?.delete('token')
  const tail = rest ? (rest.size ? `#${rest}` : '') : (fragment ? `#${fragment}` : '')
  return (params.size ? `${pathname}?${params}` : pathname) + tail
}

/** Read the magic-link token and drop it from this address. `replace` is `history.replaceState`.
 * An invalid token is still removed: it must not stay in the address bar (#474). */
export function clearAddressToken(
  loc: { pathname: string; search: string; hash: string },
  replace: (href: string) => void,
): string {
  const token = linkToken(loc.search, loc.hash)
  if (new URLSearchParams(loc.search).has('token') || loc.hash.includes('token=')) {
    replace(withoutToken(loc.pathname, loc.search, loc.hash))
  }
  return token
}

export const looksLikeEmail = (raw: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw.trim())

export function emailFieldError(raw: string): '' | '请输入邮箱' | '邮箱格式不正确' {
  if (!raw.trim()) return '请输入邮箱'
  return looksLikeEmail(raw) ? '' : '邮箱格式不正确'
}

export type EmailCheck = 'pristine' | 'blur' | 'submit'
/** The login field stays blank until the reader leaves it or submits (#545). */
export function shownEmailError(check: EmailCheck, raw: string): '' | '请输入邮箱' | '邮箱格式不正确' {
  return check === 'pristine' ? '' : emailFieldError(raw)
}
/** A blur counts only after a real key or pointer. Autofocus, and the layout shift when 问夹夹 opens, do not. */
export function emailCheckAfterBlur(check: EmailCheck, userActed: boolean): EmailCheck {
  return check === 'pristine' && userActed ? 'blur' : check
}

export function retryText(seconds: number) {
  if (seconds <= 0) return ''
  return seconds <= 60 ? `${seconds} 秒后可以重新发送` : `${Math.ceil(seconds / 60)} 分钟后可以重新发送`
}

/** Binding codes are 8 characters (#213), shown in two halves. Staging adds an S prefix (#368), shown as S-ABCD-EFGH. */
export const formatBindCode = (code: string) => {
  const c = code.toUpperCase()
  const prefixed = c.length === 9 && c.startsWith('S')
  const body = prefixed ? c.slice(1) : c
  if (body.length !== 8) return c
  const halves = `${body.slice(0, 4)}-${body.slice(4)}`
  return prefixed ? `S-${halves}` : halves
}
export function expiryText(expiresAt: string, now = Date.now()) {
  const left = Math.floor((Date.parse(expiresAt) - now) / 1000)
  if (!(left > 0)) return '已过期'
  const m = Math.floor(left / 60), s = left % 60
  return m ? `${m} 分钟${s ? ` ${s} 秒` : ''}内有效` : `${s} 秒内有效`
}

/** One binding record (#225), from GET /api/auth/qq/history; records never carry the QQ number. */
export type BindingEvent = { type: 'bound' | 'unbound' | 'membership_lost'; at: string }
const EVENT_LABEL: Record<BindingEvent['type'], string> = { bound: '绑定了 QQ', unbound: '解除了绑定', membership_lost: '核对时不在群里，按邮箱账号处理' }
export const bindingEventLabel = (type: string) => EVENT_LABEL[type as BindingEvent['type']] ?? '账号变更'

/** A wrong code gets no reply from 夹夹 at all (#284), so after a quiet minute the bind page says so
 * (#290). `pending`: 夹夹 took the code and waits for "确认". */
export const QUIET_MS = 60_000
export function bindProgress(issuedAt: number, now: number, pending: boolean): 'received' | 'waiting' | 'quiet' {
  if (pending) return 'received'
  return now - issuedAt >= QUIET_MS ? 'quiet' : 'waiting'
}

/** Whether to call a feature's endpoint: only a signed-in account whose `/api/auth/me` did not say the feature is off.
 * Off means the path answers 404/503 and the browser logs it (#1317), so the request is not sent at all. */
export const featureOn = (me: SignedInAccount | undefined, key: keyof AccountFeatures) => !!me && me.features?.[key] !== false
