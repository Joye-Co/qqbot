import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { Code2, Maximize2, Minimize2, RotateCw, X } from 'lucide-react'
import { canvasContent, closeCanvas, setCanvasVersion, toggleCanvasFullscreen, type CanvasState } from '../canvas'
import SandboxAppFrame from './SandboxAppFrame'

const WIDTH_KEY = 'qqbot.canvasWidth'
const clamp = (w: number) => Math.round(Math.min(Math.max(w, 360), Math.max(360, window.innerWidth * 0.62)))
const stored = () => { try { const w = Number(localStorage.getItem(WIDTH_KEY)); return w > 0 ? w : null } catch { return null } }
const store = (w: number | null) => { try { if (w) localStorage.setItem(WIDTH_KEY, String(w)); else localStorage.removeItem(WIDTH_KEY) } catch { /* storage blocked */ } }

export const activityTitle = (content: Record<string, unknown>, kind: string) => typeof content.title === 'string' && content.title.trim() ? content.title.trim().slice(0, 80) : kind === 'mcp_app' ? 'MCP 应用' : '交互视图'

/** The right-hand canvas: one view at a time beside the conversation; a full-screen sheet below lg. */
export default function CanvasPanel({ canvas, onFollowUp }: { canvas: NonNullable<CanvasState>; onFollowUp: (text: string) => void }) {
  const [width, setWidth] = useState(stored)
  const [source, setSource] = useState(false)
  const [reload, setReload] = useState(0)
  const panel = useRef<HTMLElement>(null)
  const dragged = useRef<number | null>(null)
  const content = canvasContent(canvas)
  const html = typeof content.html === 'string' ? content.html : ''
  const title = activityTitle(content, canvas.activity.kind)
  const versions = canvas.activity.versions.length + 1
  const drag = (e: PointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId) || !panel.current) return
    dragged.current = clamp(window.innerWidth - e.clientX)
    panel.current.style.width = `${dragged.current}px`
  }
  const endDrag = () => {
    const next = dragged.current
    if (next === null) return
    dragged.current = null
    panel.current?.style.removeProperty('width')
    setWidth(next); store(next)
  }
  const nudge = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    const next = clamp((width ?? panel.current?.offsetWidth ?? 480) + (e.key === 'ArrowLeft' ? 32 : -32))
    setWidth(next); store(next)
  }
  const button = 'flex size-9 shrink-0 items-center justify-center rounded-xl text-muted-foreground hover:bg-muted hover:text-foreground aria-pressed:bg-secondary aria-pressed:text-foreground'
  return (
    <aside ref={panel} aria-label={`画布：${title}`} data-canvas={canvas.fullscreen ? 'fullscreen' : 'side'}
      style={!canvas.fullscreen && width ? { width } : undefined}
      className={canvas.fullscreen
        ? 'fixed inset-0 z-50 flex flex-col bg-background'
        : 'fixed inset-0 z-50 flex flex-col bg-background transition-[opacity,translate] duration-300 ease-drawer starting:translate-y-6 starting:opacity-0 lg:sticky lg:top-0 lg:inset-auto lg:z-auto lg:h-svh lg:w-[min(46vw,640px)] lg:shrink-0 lg:border-l lg:starting:translate-x-6 lg:starting:translate-y-0'}>
      {!canvas.fullscreen && <div role="separator" aria-orientation="vertical" aria-label="拖动调整画布宽度，双击恢复默认" tabIndex={0}
        onPointerDown={e => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId) }} onPointerMove={drag} onPointerUp={endDrag} onLostPointerCapture={endDrag}
        onDoubleClick={() => { setWidth(null); store(null) }} onKeyDown={nudge}
        className="group absolute inset-y-0 -left-1.5 z-10 hidden w-3 cursor-col-resize touch-none outline-none lg:block">
        <span className="absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 transition-colors group-hover:bg-filo-sky group-focus-visible:bg-filo-sky" />
      </div>}
      <div className="flex h-14 shrink-0 items-center gap-1.5 border-b px-3">
        <span className="min-w-0 flex-1 truncate px-1 text-[15px] font-bold">{title}</span>
        {versions > 1 && (
          <label className="flex items-center gap-1 text-xs text-muted-foreground">
            <span className="sr-only">版本</span>
            <select value={canvas.version} onChange={e => setCanvasVersion(Number(e.target.value))} className="h-8 rounded-lg border bg-card px-1.5 text-xs text-foreground">
              {Array.from({ length: versions }, (_, i) => <option key={i} value={i}>v{i + 1}{i === versions - 1 ? ' · 最新' : ''}</option>)}
            </select>
          </label>
        )}
        <button type="button" aria-label="查看源码" title="查看源码" aria-pressed={source} onClick={() => setSource(s => !s)} className={button}><Code2 className="size-4" /></button>
        <button type="button" aria-label="重新加载" title="重新加载" onClick={() => { setSource(false); setReload(r => r + 1) }} className={button}><RotateCw className="size-4" /></button>
        <button type="button" aria-label={canvas.fullscreen ? '退出全屏' : '全屏'} title={canvas.fullscreen ? '退出全屏' : '全屏'} onClick={toggleCanvasFullscreen} className={`${button} max-lg:hidden`}>{canvas.fullscreen ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}</button>
        <button type="button" aria-label="关闭画布" title="关闭画布" onClick={closeCanvas} className={button}><X className="size-4" /></button>
      </div>
      <div className="relative min-h-0 flex-1">
        {source
          ? <pre className="absolute inset-0 overflow-auto bg-muted/40 p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{html || '（没有源码）'}</pre>
          : html
            ? <SandboxAppFrame key={`${canvas.activity.id}:${canvas.version}:${reload}`} html={html} title={title} onFollowUp={onFollowUp} />
            : <p className="p-6 text-sm text-muted-foreground">这个视图还在生成。</p>}
      </div>
      <p className="shrink-0 border-t px-4 py-2 text-xs text-muted-foreground">在隔离沙箱里运行：读不到本站的登录状态，也不能联网。</p>
    </aside>
  )
}
