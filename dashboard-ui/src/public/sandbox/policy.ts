// Security rules of <SandboxAppFrame>. Pure, so every rule is table-tested; the component only applies them.
import { SANDBOX_CONTENT_CSP, SANDBOX_FRAME_PATH } from '../../../../gateway/lib/sandbox-frame.js'

export { SANDBOX_FRAME_PATH, SANDBOX_CONTENT_CSP }
/** Opaque origin: never add allow-same-origin (with it the view could read this site's cookies, storage and DOM). */
export const SANDBOX_ATTR = 'allow-scripts'
/** Host tools the view may call through the bridge. Empty until a read-only public tool is offered to views. */
export const SERVER_TOOL_ALLOWLIST: readonly string[] = []

/** The site's look, passed into the view as MCP Apps style variables plus our own --filo-* names. */
export type ThemeVars = Record<string, string>
const TOKENS: [string, string[]][] = [
  ['--background', ['--color-background-primary']], ['--card', ['--color-background-secondary']], ['--muted', ['--color-background-tertiary']],
  ['--foreground', ['--color-text-primary', '--color-background-inverse']], ['--muted-foreground', ['--color-text-secondary']],
  ['--border', ['--color-border-primary']], ['--ring', ['--color-ring-primary']], ['--primary', ['--color-background-info']],
  ['--filo-ink', []], ['--filo-sky', []], ['--filo-cream', []], ['--filo-coral', []], ['--filo-paper', []],
]

/** Read the live theme from the host's computed styles. */
export function themeVars(style: Pick<CSSStyleDeclaration, 'getPropertyValue'>): ThemeVars {
  const vars: ThemeVars = {}
  for (const [source, targets] of TOKENS) {
    const value = style.getPropertyValue(source).trim()
    if (!value) continue
    vars[source.replace(/^--/, '--host-')] = value
    for (const target of targets) vars[target] = value
  }
  vars['--font-sans'] = style.getPropertyValue('--font-sans').trim() || 'system-ui, sans-serif'
  return vars
}

const VAR_NAME = /^--[a-z0-9-]{1,64}$/
/** A value that cannot close the declaration or the style element. */
const safeValue = (v: string) => !/[;{}<>\\]/.test(v) && v.length <= 200

/** `:root{…}` from theme variables; names and values that could break out of the rule are dropped. */
export function themeCss(vars: ThemeVars, scheme: 'light' | 'dark'): string {
  const decls = Object.entries(vars).filter(([k, v]) => VAR_NAME.test(k) && safeValue(v)).map(([k, v]) => `${k}:${v}`)
  return `:root{color-scheme:${scheme};${decls.join(';')}}`
}

// Runs inside the view: keeps the theme in sync with ui/notifications/host-context-changed from the parent window only.
const THEME_LISTENER = `(function(){var N=/^--[a-z0-9-]{1,64}$/;window.addEventListener("message",function(e){if(e.source!==window.parent)return;var m=e.data;if(!m||m.method!=="ui/notifications/host-context-changed"||!m.params)return;var r=document.documentElement;if(m.params.theme==="dark"||m.params.theme==="light")r.style.colorScheme=m.params.theme;var v=m.params.styles&&m.params.styles.variables;if(v)for(var k in v){if(N.test(k)&&typeof v[k]==="string")r.style.setProperty(k,v[k])}})})();`

/** The document written into the proxy: the CSP again as a meta tag (defence in depth), the theme, then the view's HTML. */
export function sandboxDocument(html: string, vars: ThemeVars, scheme: 'light' | 'dark'): string {
  const head = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${SANDBOX_CONTENT_CSP}"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${themeCss(vars, scheme)}html,body{margin:0;background:var(--color-background-primary);color:var(--color-text-primary);font-family:var(--font-sans)}</style><script>${THEME_LISTENER}</script>`
  // A full document keeps its own structure: the host head goes first so its CSP applies before anything the view declares.
  if (/^\s*(?:<!doctype[^>]*>\s*)?<html[\s>]/i.test(html)) return html.replace(/<html([^>]*)>/i, `<html$1><head>${head}</head>`)
  return `<!doctype html><html><head>${head}</head><body>${html}</body></html>`
}

/** Where a view may send the reader: https anywhere, or a path on this site. Everything else (javascript:, data:, file:, http:) is refused. */
export function safeLink(raw: unknown, origin: string): string | null {
  if (typeof raw !== 'string' || raw.length > 2048) return null
  let url: URL
  try { url = new URL(raw, origin) } catch { return null }
  if (url.origin === origin) return url.pathname.startsWith('/') && !url.pathname.startsWith('//') ? url.href : null
  return url.protocol === 'https:' && !url.username && !url.password ? url.href : null
}

export const serverToolAllowed = (name: unknown) => typeof name === 'string' && SERVER_TOOL_ALLOWLIST.includes(name)

/** Text of a ui/message from the view, for the composer. Only text blocks, trimmed and capped. */
export function messageText(content: unknown, max = 2000): string {
  if (!Array.isArray(content)) return ''
  return content.flatMap(b => b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string' ? [(b as { text: string }).text] : []).join('\n').trim().slice(0, max)
}
