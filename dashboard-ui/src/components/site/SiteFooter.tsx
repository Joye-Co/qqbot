import { footerLinks } from '@/site-nav'

/** Shared footer: publication promise, credits and secondary links. */
export function SiteFooter({ isAdmin = false, mcp = false }: { isAdmin?: boolean; mcp?: boolean }) {
  return (
    <footer className="border-t bg-background text-muted-foreground">
      <div className="page-frame flex flex-wrap items-center justify-between gap-x-10 gap-y-4 pt-7 pb-9 text-[13px] leading-relaxed">
        <div className="flex flex-col gap-1">
          <span>内容经审核后公开 · 发言人以化名显示 · 原回答完整保留 · AI 归纳不等于事实核验</span>
          <span>夹夹的形象来自 Jojo &amp; Friends</span>
        </div>
        <nav aria-label="页脚" className="flex flex-wrap gap-x-5 gap-y-6 lg:hidden">
          {footerLinks(isAdmin, mcp).map(link => (
            <a key={link.href} href={link.href} className="inline-flex min-h-11 min-w-11 items-center justify-center text-muted-foreground hover:text-foreground">{link.label}</a>
          ))}
        </nav>
      </div>
    </footer>
  )
}
