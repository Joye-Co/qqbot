import type { ReactNode } from 'react'
import { ChevronLeft, ChevronRight, Monitor, Moon, Sun } from 'lucide-react'
import { DropdownMenu as Menu } from 'radix-ui'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import { StateView } from '@/components/site/StateView'
import { SafeText } from '@/components/site/SafeText'
import { hasItems, type ApiError } from '@/api'
import { NotFoundPage } from './NotFoundPage'
import { useResource } from '@/use-resource'
import { useTheme } from '@/theme'
import type { Message } from '@/types'
import { initialOf, beijingTime } from './present'
import { LevelBadge } from './LevelBadge'


export function PageHead({ title, description, aside }: { title: string; description?: ReactNode; aside?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-6">
      <div className="flex max-w-3xl flex-col gap-2.5">
        <h1 className="font-heading text-[44px] leading-tight">{title}</h1>
        {description && <p className="text-[17px] leading-relaxed text-muted-foreground">{description}</p>}
      </div>
      {aside}
    </div>
  )
}

export function SectionHead({ title, note, link }: { title: string; note?: string; link?: { href: string; label: string } }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div className="flex flex-col gap-1.5">
        <h2 className="font-heading text-[30px] leading-tight">{title}</h2>
        {note && <span className="text-[15px] text-muted-foreground">{note}</span>}
      </div>
      {link && <a href={link.href} className="text-[15px] text-link">{link.label} →</a>}
    </div>
  )
}

type Loadable = { loading: boolean; error?: ApiError; refreshError?: ApiError; retry: () => void; busy?: boolean; pending?: boolean }
/** Loading, failure and stale-refresh states for one resource; children render the data. */
/** A Q&A, answer or folder that finds nothing: the one 404 page (#825, #1361). */
export const MissingContent = () => <NotFoundPage />

export function Loaded({ res, children, skeleton = 3, missing: onMissing }: { res: Loadable; children: ReactNode; skeleton?: number; missing?: ReactNode }) {
  if (res.loading) return <div aria-label="加载中" className="flex flex-col gap-4 py-2">{Array.from({ length: skeleton }, (_, i) => <Skeleton key={i} className="h-24 rounded-2xl" />)}</div>
  if (res.error) {
    const missing = res.error.kind === 'http' && res.error.status === 404
    if (missing && onMissing) return <>{onMissing}</>
    return <StateView kind={missing ? 'withdrawn' : 'unavailable'} description={missing ? undefined : res.error.message} action={<Button variant="outline" disabled={res.busy} onClick={res.retry}>重试</Button>} />
  }
  return <>
    {/* Shown only once a refetch takes over 300ms: a faster one would flash the bar like a glitch. */}
    {res.pending && <span role="progressbar" aria-label="正在加载" className="fixed inset-x-0 top-0 z-50 h-0.5 animate-in fade-in-0 duration-150 ease-out delay-300 fill-mode-both"><span className="block h-full animate-pulse bg-primary" /></span>}
    {res.refreshError && <p role="status" className="rounded-xl border bg-card px-4 py-3 text-sm text-muted-foreground">刷新失败：{res.refreshError.message}。当前显示上次成功加载的内容。<Button variant="link" size="sm" className="h-auto p-0 pl-2" onClick={res.retry}>重试</Button></p>}
    {children}
  </>
}

export function Pager({ page, total, size, onPage, unit }: { page: number; total: number; size: number; onPage: (page: number) => void; unit: string }) {
  const pages = Math.max(1, Math.ceil(total / size))
  return (
    <nav aria-label="翻页" className="flex flex-wrap items-center justify-between gap-3 border-t pt-5 text-sm text-muted-foreground">
      <span>共 {total.toLocaleString()} {unit} · 第 {page} / {pages} 页</span>
      <span className="flex gap-2">
        <Button variant="outline" disabled={page <= 1} onClick={() => onPage(page - 1)}><ChevronLeft className="size-4" />上一页</Button>
        <Button variant="outline" disabled={page >= pages} onClick={() => onPage(page + 1)}>下一页<ChevronRight className="size-4" /></Button>
      </span>
    </nav>
  )
}

/** Display settings: colour theme and where the navigation sits (top bar or sidebar). Non-modal, so
 * opening it never shifts the page. */
export function DisplayMenu({ compact = false, className = '' }: { compact?: boolean; className?: string }) {
  const { theme, setTheme } = useTheme()
  const item = 'flex cursor-pointer items-center gap-2.5 rounded-xl px-3 py-2 text-sm outline-none select-none data-highlighted:bg-muted data-[state=checked]:font-bold'
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger aria-label="显示设置" className={`flex items-center justify-center gap-2 rounded-xl border bg-card text-foreground outline-none hover:border-foreground/30 focus-visible:ring-3 focus-visible:ring-ring/50 ${compact ? 'size-10' : 'size-11 max-sm:size-9'} ${className}`}>
        <Sun className="size-[18px] dark:hidden" /><Moon className="hidden size-[18px] dark:block" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content align="end" side={compact ? 'top' : 'bottom'} sideOffset={6} className="z-50 w-52 rounded-2xl border bg-popover p-1.5 text-popover-foreground shadow-lg origin-(--radix-dropdown-menu-content-transform-origin) duration-150 ease-out data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=closed]:duration-100">
          <Menu.Label className="px-3 pt-1.5 pb-1 text-xs text-muted-foreground">主题</Menu.Label>
          <Menu.RadioGroup value={theme} onValueChange={setTheme}>
            {([['light', '浅色', Sun], ['dark', '深色', Moon], ['system', '跟随系统', Monitor]] as const).map(([value, label, Icon]) => <Menu.RadioItem key={value} value={value} className={item}><Icon className="size-4" />{label}</Menu.RadioItem>)}
          </Menu.RadioGroup>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  )
}

export function Bubble({ message, quiet = false }: { message: Message; quiet?: boolean }) {
  return (
    <div className="flex items-start gap-3">
      <span className={`flex size-9 shrink-0 items-center justify-center rounded-full text-sm font-bold ${message.role === 'bot' ? 'bg-sky-soft' : 'bg-secondary'}`}>{initialOf(message.role === 'bot' ? 'bot' : message.speaker)}</span>
      <div className="flex min-w-0 flex-col gap-1">
        <span className="flex flex-wrap items-center gap-x-1.5 text-[13px] text-muted-foreground">{message.role === 'bot' ? '夹夹' : message.speaker}<LevelBadge level={message.level} /> · {beijingTime(message.t)}</span>
        <div className={`min-w-0 ${quiet ? 'text-[15px] text-muted-foreground' : 'text-[16px]'}`}><SafeText text={message.text} /></div>
      </div>
    </div>
  )
}

/** Source messages behind a knowledge item or report; public messages only. */
export function SourceSheet({ title, ids, onClose }: { title: string; ids: string[] | null; onClose: () => void }) {
  const res = useResource<{ items: Message[] }>(ids?.length ? `/api/public/messages?ids=${ids.map(encodeURIComponent).join(',')}` : null, { publicOnly: true, validate: hasItems })
  const items = [...res.data?.items ?? []].sort((a, b) => a.t.localeCompare(b.t))
  return (
    <Sheet open={!!ids} onOpenChange={open => { if (!open) onClose() }}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
        <SheetHeader className="border-b px-6 pt-8 pb-5"><SheetTitle className="pr-6 text-lg leading-7">{title}</SheetTitle><SheetDescription>引用的来源消息 · 按时间顺序 · 仅显示已公开的消息</SheetDescription></SheetHeader>
        <div className="flex flex-col gap-6 px-6 py-6">
          <Loaded res={res} skeleton={2}>{items.length ? items.map(m => <Bubble key={m.id} message={m} />) : <StateView kind="withdrawn" title="来源暂不可用" description="相关消息可能已从公开内容中撤下。" />}</Loaded>
        </div>
      </SheetContent>
    </Sheet>
  )
}
