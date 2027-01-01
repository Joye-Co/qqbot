// The visitor's web account (#212). Uses the user cookie, so these requests are not public-only.
import { createContext, useContext, useMemo, useSyncExternalStore } from 'react'
import { hasItems, isObject } from '@/api'
import { useResource } from '@/use-resource'
import { accountFromMe, type AccountState, type BindingEvent, type SignedInAccount } from './account'

export type Me = SignedInAccount
export type AccountView = { state: AccountState; me?: Me; loading: boolean; retry: () => void }
// PublicSite supplies one identity result to its header and all page components.
export const AccountContext = createContext<AccountView | null>(null)

// Bumped after login or logout so every useAccount() refetches.
let revision = 0
const listeners = new Set<() => void>()
export function accountChanged() { revision++; for (const listener of listeners) listener() }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
/** Changes whenever accountChanged() runs: for data that the account change can affect (#1303: unbinding revokes MCP keys). */
export const useAccountRevision = () => useSyncExternalStore(subscribe, () => revision, () => revision)

export function useAccount() {
  const shared = useContext(AccountContext)
  const rev = useSyncExternalStore(subscribe, () => revision, () => revision)
  const res = useResource<Record<string, unknown>>(shared ? null : '/api/auth/me', { validate: isObject, revision: rev })
  const status = res.error?.kind === 'http' ? res.error.status : 0
  // Same body must keep the same account object. Workspace onboarding lists `me` as an effect
  // dependency, and a fresh object every render retriggers that effect without end.
  const parsed = useMemo(
    () => res.data ? accountFromMe(200, res.data) : status ? accountFromMe(status, undefined) : { state: 'unknown' as const, me: undefined },
    [res.data, status],
  )
  const local = useMemo(() => ({ state: parsed.state, me: parsed.me, loading: res.loading, retry: res.retry }), [parsed, res.loading, res.retry])
  return shared ?? local
}

export type AuthReply = { status: number; error?: string; retryAfter?: number; created?: boolean; reason?: string; isAdmin?: boolean }
/** POST to an /api/auth endpoint. Same-origin with the user cookie; the server checks Origin.
 * `reason` is an analytics code when the server sends one. The error text is for the page only. */
export async function authPost(path: string, body: unknown = {}): Promise<AuthReply> {
  try {
    const response = await fetch(`/api/auth/${path}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const data = await response.json().catch(() => ({}))
    const retry = Number(response.headers.get('Retry-After'))
    return {
      status: response.status,
      error: typeof data?.error === 'string' ? data.error : undefined,
      retryAfter: Number.isFinite(retry) && retry > 0 ? retry : undefined,
      created: data?.created === true,
      reason: typeof data?.reason === 'string' ? data.reason : undefined,
      isAdmin: data?.isAdmin === true,
    }
  } catch {
    return { status: 0, error: '网络连接失败，请检查网络后重试' }
  }
}

export type QqBinding = { bound: false; pending?: boolean } | { bound: true; boundAt: string; inGroup: boolean; checkedAt?: string | null }
/** GET /api/auth/qq (#213): whether a QQ is bound, still counts as in the group and when that was
 * last checked (#225); unbound, whether 夹夹 holds a code waiting for "确认" (#290). Never the QQ id. */
export function useQqBinding(enabled: boolean) {
  const rev = useSyncExternalStore(subscribe, () => revision)
  return useResource<QqBinding>(enabled ? '/api/auth/qq' : null, { validate: isObject, revision: rev })
}

/** GET /api/auth/qq/history (#225): the account's binding records, newest first; loaded on demand. */
export function useBindingHistory(enabled: boolean) {
  const rev = useSyncExternalStore(subscribe, () => revision)
  return useResource<{ items: BindingEvent[] }>(enabled ? '/api/auth/qq/history' : null, { validate: hasItems, revision: rev })
}

/** Binding is open: the QQ side of #213 (#254) and sending the bare code (#259) are in place. Kept
 * as a switch so binding can be closed again without touching the pages. */
export const BINDING_OPEN = true
