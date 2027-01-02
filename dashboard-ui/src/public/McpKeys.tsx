import { useContext, useEffect, useState } from 'react'
import { Check, Copy, KeyRound, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { CLIENTS, CLIENT_FILE, CLIENT_LABEL, ENV_UNSET_NOTE, KEY_WARNING, clientConfig, envLine, type ClientId } from './mcp-config'
import { authHeader, canCreate, createdKey, dayOf, exhaustedLine, mcpKeyList, quotaExhausted, quotaAskRule, quotaRule, usedLine, usedToday, type McpKey, type McpKeyList } from './mcp-keys'
import { featureOn } from './account'
import { McpOn } from './mcp-entry'
import { useAccount, useAccountRevision } from './use-account'

const PATH = '/api/workspace/mcp-keys'
const post = (body: unknown) => fetch(PATH, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

export async function copy(text: string, done: string) {
  try { await navigator.clipboard.writeText(text); toast.success(done) } catch { toast.error('复制失败，请手动选中复制') }
}

function KeyRow({ k, confirming, busy, onRevoke, onCancel }: { k: McpKey; confirming: boolean; busy: boolean; onRevoke: () => void; onCancel: () => void }) {
  return (
    <li className={`flex flex-wrap items-center gap-x-5 gap-y-3 border-t pt-4 first:border-t-0 first:pt-0 ${k.revokedAt ? 'opacity-60' : ''}`}>
      <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-sky-soft"><KeyRound className="size-5" /></span>
      <div className="flex min-w-0 flex-[1_1_240px] flex-col gap-0.5">
        <span className="truncate text-[16px] font-bold">{k.label}</span>
        <span className="text-sm text-muted-foreground"><code className="break-all">{k.display}</code>{' · '}<span className="whitespace-nowrap">创建于 {dayOf(k.createdAt)}</span>{' · '}<span data-testid="mcp-key-status" className="whitespace-nowrap">{usedLine(k)}</span></span>
      </div>
      {!k.revokedAt && (confirming ? (
        <span className="flex gap-2">
          <button type="button" disabled={busy} onClick={onCancel} className="h-11 rounded-2xl border bg-card px-4 text-[15px] font-bold disabled:opacity-60">取消</button>
          <button type="button" disabled={busy} onClick={onRevoke} className="flex h-11 items-center gap-2 rounded-2xl bg-destructive px-4 text-[15px] font-bold text-white disabled:opacity-60">{busy && <Loader2 className="size-4 animate-spin" />}确认吊销</button>
        </span>
      ) : (
        <button type="button" onClick={onRevoke} aria-label={`吊销 ${k.label}`} className="h-11 shrink-0 whitespace-nowrap rounded-2xl border bg-card px-5 text-[15px] font-bold">吊销</button>
      ))}
    </li>
  )
}

/** The snippets for the key just made. Rendered only while `fresh` is set; the parent drops it on 我已保存. */
function ClientConfigs({ secret, endpoint }: { secret: string; endpoint: string }) {
  const [client, setClient] = useState<ClientId>('claude-code')
  const [useEnv, setUseEnv] = useState(false)
  const text = clientConfig(client, endpoint, useEnv ? undefined : secret)
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div role="tablist" aria-label="客户端" className="flex flex-wrap gap-2">
        {CLIENTS.map(c => (
          <button key={c} type="button" role="tab" aria-selected={client === c} onClick={() => setClient(c)}
            className={`h-10 rounded-xl border px-4 text-[15px] font-bold ${client === c ? 'bg-primary text-primary-foreground' : 'bg-card'}`}>{CLIENT_LABEL[c]}</button>
        ))}
      </div>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={useEnv} onChange={e => setUseEnv(e.target.checked)} className="size-4" />用环境变量，不把 key 写进配置</label>
      <span className="text-[13px] text-muted-foreground">{CLIENT_FILE[client]}</span>
      <pre aria-label={`${CLIENT_LABEL[client]} 配置`} className="max-w-full overflow-x-auto whitespace-pre rounded-xl bg-secondary px-3 py-2.5 font-mono text-[13px]">{text}</pre>
      {useEnv && (
        <div className="flex min-w-0 flex-col gap-2">
          <span className="text-[13px] text-muted-foreground">先在终端或系统环境变量里设置：</span>
          <pre className="max-w-full overflow-x-auto whitespace-pre rounded-xl bg-secondary px-3 py-2.5 font-mono text-[13px]">{envLine(secret)}</pre>
          <button type="button" onClick={() => void copy(envLine(secret), '已复制环境变量设置')} className="flex h-10 w-fit items-center gap-2 rounded-xl border bg-card px-4 text-sm font-bold"><Copy className="size-4" />复制环境变量设置</button>
        </div>
      )}
      <button type="button" onClick={() => void copy(text, `已复制 ${CLIENT_LABEL[client]} 配置`)} className="flex h-11 w-fit items-center gap-2 rounded-2xl bg-primary px-5 text-[15px] font-bold text-primary-foreground"><Copy className="size-4" />复制 {CLIENT_LABEL[client]} 配置</button>
      <span className="text-[13px] text-muted-foreground">{ENV_UNSET_NOTE}</span>
      <span className="text-[13px] font-bold text-coral-ink">{KEY_WARNING}</span>
    </div>
  )
}

/** Account settings (#1296): make, see and revoke the keys that let Cursor, Claude Code and other agent tools use this
 * account's quota and its own questions. The key shows once, right after it is made. Hidden until the Worker answers
 * (a visitor, or the group not switched on here). */
export function McpKeysCard({ className = '', onMcpPage = false }: { className?: string; onMcpPage?: boolean }) {
  const [list, setList] = useState<McpKeyList | null>(null)
  const [fresh, setFresh] = useState<string | null>(null)
  const [label, setLabel] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)
  // Refetched after an account change too: unbinding QQ revokes every key (#1303).
  const revision = useAccountRevision()
  const { me } = useAccount(), on = featureOn(me, 'mcpKeys')
  const mcpOn = useContext(McpOn)
  useEffect(() => {
    if (!on) return
    let live = true
    fetch(PATH, { credentials: 'same-origin' }).then(async r => {
      const body = r.ok ? mcpKeyList(await r.json().catch(() => null)) : null
      if (live && body) setList(body)
    }).catch(() => {})
    return () => { live = false }
  }, [revision, on])
  if (!on || !list) return null

  const reload = async () => {
    const r = await fetch(PATH, { credentials: 'same-origin' })
    const next = r.ok ? mcpKeyList(await r.json().catch(() => null)) : null
    if (next) setList(next)
  }
  const create = async () => {
    if (busy) return
    setBusy('create')
    try {
      const r = await post({ action: 'create', ...(label.trim() ? { label: label.trim() } : {}) })
      const made = r.status === 201 ? createdKey(await r.json().catch(() => null)) : null
      if (!made) { const err = await r.json().catch(() => null); toast.error(typeof err?.error === 'string' ? err.error : '没有生成成功，请稍后再试'); return }
      setFresh(made.secret)
      setLabel('')
      await reload()
    } catch { toast.error('没有生成成功，请稍后再试') } finally { setBusy(null) }
  }
  const revoke = async (id: string) => {
    if (confirming !== id) { setConfirming(id); return }
    setBusy(id)
    try {
      const r = await post({ action: 'revoke', id })
      if (!r.ok) { toast.error('没有吊销成功，请稍后再试'); return }
      toast.success('已吊销，这个 key 马上失效')
      setConfirming(null)
      await reload()
    } catch { toast.error('没有吊销成功，请稍后再试') } finally { setBusy(null) }
  }

  const room = canCreate(list)
  return (
    <section id={onMcpPage ? undefined : 'mcp-keys'} className={`flex scroll-mt-24 flex-col gap-4 rounded-[24px] border bg-card px-7 py-6 ${className}`}>
      <div className="flex flex-col gap-1">
        <span className="font-heading text-[22px]">MCP key</span>
        <span className="text-sm leading-relaxed text-muted-foreground">给 Cursor、Claude Code、Codex 这类 agent 工具用。在请求头里放 key，它就以你的账号提问、读你自己的问答，用的是你账号的额度。{mcpOn && !onMcpPage && <a href="/mcp" className="ml-1 font-bold text-foreground underline underline-offset-2">怎么接入</a>}</span>
      </div>
      {list.quota && (
        <div data-testid="mcp-quota" className={`flex flex-col gap-1 rounded-2xl border px-4 py-3 text-sm leading-relaxed ${quotaExhausted(list.quota) ? 'border-destructive bg-destructive/10' : ''}`}>
          <span className="font-bold">额度</span>
          <span>{quotaRule(list.quota)}</span>
          <span>{quotaAskRule}</span>
          {usedToday(list.quota) && <span className="font-bold">{usedToday(list.quota)}</span>}
          {quotaExhausted(list.quota) && <span data-testid="mcp-quota-exhausted" className="font-bold text-destructive">{exhaustedLine(list.quota)}</span>}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl bg-sky-soft px-4 py-3 text-sm">
        <span className="font-bold">服务地址</span>
        <code className="min-w-0 flex-1 break-all">{list.endpoint}</code>
        <button type="button" onClick={() => void copy(list.endpoint, '已复制服务地址')} className="flex h-9 items-center gap-1.5 rounded-xl border bg-card px-3 font-bold"><Copy className="size-4" />复制</button>
      </div>

      {fresh && (
        <div role="status" className="flex flex-col gap-3 rounded-2xl border-2 border-primary px-4 py-4">
          <span className="text-[15px] font-bold">新的 key 只显示这一次，现在复制保存</span>
          <code className="break-all rounded-xl bg-secondary px-3 py-2.5 text-sm">{authHeader(fresh)}</code>
          <ClientConfigs secret={fresh} endpoint={list.endpoint} />
          <span className="flex flex-wrap gap-2.5">
            <button type="button" onClick={() => void copy(authHeader(fresh), '已复制请求头')} className="flex h-11 items-center gap-2 rounded-2xl bg-primary px-5 text-[15px] font-bold text-primary-foreground"><Copy className="size-4" />复制请求头</button>
            <button type="button" onClick={() => setFresh(null)} className="flex h-11 items-center gap-2 rounded-2xl border bg-card px-5 text-[15px] font-bold"><Check className="size-4" />我已保存</button>
          </span>
          <span className="text-[13px] text-muted-foreground">关掉后无法再看到完整的 key；丢了就吊销它，再生成一个。</span>
        </div>
      )}

      {list.keys.length > 0 && (
        <ul className="flex flex-col gap-4">
          {list.keys.map(k => <KeyRow key={k.id} k={k} confirming={confirming === k.id} busy={busy === k.id} onRevoke={() => void revoke(k.id)} onCancel={() => setConfirming(null)} />)}
        </ul>
      )}

      <form className="flex flex-wrap items-center gap-3 border-t pt-4" onSubmit={e => { e.preventDefault(); void create() }}>
        <input value={label} onChange={e => setLabel(e.target.value)} maxLength={40} placeholder="给这个 key 起个名字，比如「公司电脑的 Cursor」" aria-label="key 的名字"
          className="h-11 min-w-0 flex-[1_1_240px] rounded-2xl border bg-background px-4 text-[15px] pointer-coarse:text-base" disabled={!room} />
        <button type="submit" disabled={!room || busy === 'create'} className="flex h-11 items-center justify-center gap-2 rounded-2xl bg-primary px-5 text-[15px] font-bold text-primary-foreground disabled:opacity-60">
          {busy === 'create' && <Loader2 className="size-4 animate-spin" />}生成 key
        </button>
        {!room && <span className="basis-full text-[13px] text-muted-foreground">最多同时保留 {list.max} 个有效 key，先吊销不用的。</span>}
      </form>
    </section>
  )
}
