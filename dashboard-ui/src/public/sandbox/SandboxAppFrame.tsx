import { useEffect, useRef, useState } from 'react'
import type { AppBridge } from '@modelcontextprotocol/ext-apps/app-bridge'
import { useTheme } from '@/theme'
import { messageText, safeLink, SANDBOX_ATTR, SANDBOX_FRAME_PATH, sandboxDocument, serverToolAllowed, themeVars } from './policy'

export type SandboxContext = { content?: unknown; structuredContent?: Record<string, unknown> }

/** One model-made view or MCP App, isolated: an opaque-origin iframe on the sandbox proxy page, talking to this page only
 * through the MCP Apps bridge. `onFollowUp` gets text the view asks to send; it is put in the composer, never sent by itself. */
export default function SandboxAppFrame({ html, title, onFollowUp, onContext, className = '' }: { html: string; title: string; onFollowUp?: (text: string) => void; onContext?: (context: SandboxContext) => void; className?: string }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const bridge = useRef<AppBridge | null>(null)
  const { resolvedTheme } = useTheme()
  const theme = useRef(resolvedTheme)
  theme.current = resolvedTheme
  const handlers = useRef({ onFollowUp, onContext })
  handlers.current = { onFollowUp, onContext }
  // The proxy announces itself on load, so the iframe gets its address only once the bridge listens.
  const [src, setSrc] = useState<string | undefined>()

  useEffect(() => {
    const win = frame.current?.contentWindow
    if (!win) return
    let closed = false
    let mine: AppBridge | null = null
    setSrc(undefined)
    void import('@modelcontextprotocol/ext-apps/app-bridge').then(async ({ AppBridge, PostMessageTransport }) => {
      if (closed) return
      const vars = themeVars(getComputedStyle(document.documentElement))
      mine = new AppBridge(null, { name: 'jiajia', version: '1.0.0' }, { openLinks: {}, serverTools: {}, logging: {} }, {
        hostContext: { theme: theme.current, styles: { variables: vars as never }, displayMode: 'inline', availableDisplayModes: ['inline'], platform: 'web', locale: 'zh-CN' },
      })
      mine.onsandboxready = () => { void mine?.sendSandboxResourceReady({ html: sandboxDocument(html, vars, theme.current) }) }
      mine.onopenlink = async ({ url }) => {
        const safe = safeLink(url, location.origin)
        if (!safe) return { isError: true }
        window.open(safe, '_blank', 'noopener,noreferrer')
        return {}
      }
      mine.onmessage = async ({ content }) => {
        const text = messageText(content)
        if (!text || !handlers.current.onFollowUp) return { isError: true }
        handlers.current.onFollowUp(text)
        return {}
      }
      mine.onupdatemodelcontext = async params => { handlers.current.onContext?.(params); return {} }
      mine.oncalltool = async ({ name }) => serverToolAllowed(name)
        ? { isError: true, content: [{ type: 'text', text: '这个工具暂时不可用' }] }
        : { isError: true, content: [{ type: 'text', text: '网页画布里不能调用这个工具' }] }
      // The transport only accepts messages whose source is this iframe's own window.
      await mine.connect(new PostMessageTransport(win, win))
      if (closed) { void mine.close(); return }
      bridge.current = mine
      setSrc(SANDBOX_FRAME_PATH)
    }).catch(() => {})
    return () => { closed = true; bridge.current = null; void mine?.close() }
  }, [html])

  useEffect(() => {
    bridge.current?.setHostContext({ theme: resolvedTheme, styles: { variables: themeVars(getComputedStyle(document.documentElement)) as never }, displayMode: 'inline', availableDisplayModes: ['inline'], platform: 'web', locale: 'zh-CN' })
  }, [resolvedTheme])

  return <iframe ref={frame} title={title} src={src} sandbox={SANDBOX_ATTR} referrerPolicy="no-referrer" className={`block size-full border-0 bg-background ${className}`} />
}
