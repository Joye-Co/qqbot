import { report } from './analytics'
import { usageAdmin } from './is-admin.ts'
import { topicListViewForHref } from './topic-analytics'
import { exploreTab, visibleExploreTabs } from './route'
import type { SectionOpen } from './nav-presence'

/** The knowledge base as one browser with four views. Each tab is a link to its own long-standing address, so search
 * engines and old links land on the same pages as before. */
export function ExploreTabs({ pathname, search, sections }: { pathname: string; search: string; sections: SectionOpen }) {
  const active = exploreTab(pathname, search)
  if (!active) return null
  const debates = active === 'debates'
  return (
    <div className="mb-8 flex flex-col gap-3">
      <div className="flex items-baseline gap-3"><span className="font-heading text-[28px] leading-tight">知识库</span><span className="text-sm text-muted-foreground max-sm:hidden">群里真实讨论整理出的答案，每条都能回到原话</span></div>
      <nav aria-label="知识库分类" className="-mx-1 flex gap-1 overflow-x-auto border-b px-1">
        {visibleExploreTabs(active, sections).map(t => (
          <a key={t.tab} href={t.href} aria-current={t.tab === active ? 'page' : undefined} onClick={() => report(topicListViewForHref(t.href, matchMedia('(min-width: 1024px)').matches ? 'desktop' : 'mobile', usageAdmin()))}
            className={`-mb-px shrink-0 border-b-2 px-3 py-2.5 text-[15px] no-underline ${t.tab === active ? 'border-foreground font-bold text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'}`}>{t.label}</a>
        ))}
      </nav>
      {debates && (
        <div className="flex gap-2 text-sm">
          {[['观点对比', '/entries?type=discussion', pathname === '/entries'], ['夹夹周报', '/reports', pathname === '/reports'], ['每周精选', '/weekly', pathname === '/weekly']].map(([label, href, on]) => (
            <a key={href as string} href={href as string} aria-current={on ? 'page' : undefined} className={`rounded-full border px-3 py-1 no-underline ${on ? 'border-foreground bg-secondary font-bold text-foreground' : 'text-muted-foreground hover:text-foreground'}`}>{label}</a>
          ))}
        </div>
      )}
    </div>
  )
}
