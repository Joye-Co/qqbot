// 空栏目收起：知识库里 0 条内容的 Tab 不显示。
// 面经看公开列表的 total；周报看日期最新的一篇是否落在 14 个 UTC 日以内。
// 加载中或请求失败按收起。?nav=full 只在 /api/public/meta 的 environment 为 staging 时强制展开。

export const REPORT_FRESH_DAYS = 14

export type SectionOpen = { interviews: boolean; reports: boolean }
export type SectionProbe<T> = { loading?: boolean; error?: unknown; data?: T }

const DAY = 86_400_000
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/

/** Whole UTC days from `date` (YYYY-MM-DD) to `now`. Invalid dates return null. */
export function reportAgeDays(date: string, now: Date): number | null {
  const match = DATE.exec(date)
  if (!match) return null
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3])
  const report = Date.UTC(year, month - 1, day)
  const back = new Date(report)
  if (back.getUTCFullYear() !== year || back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day) return null
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  return Math.round((today - report) / DAY)
}

/** Inclusive: a report dated exactly 14 days before `now` is still fresh. */
export function reportWithinDays(date: string | undefined, now: Date, days = REPORT_FRESH_DAYS): boolean {
  if (!date) return false
  const age = reportAgeDays(date, now)
  return age !== null && age <= days
}

export function interviewsOpen(res: SectionProbe<{ total?: unknown }>): boolean {
  if (res.loading || res.error || !res.data) return false
  return typeof res.data.total === 'number' && res.data.total > 0
}

/** The newest `date` (falling back to `to`) among the items. The public list is date-descending,
 * but callers may pass more than the first page. */
export function latestReportDate(items: readonly { date?: string; to?: string }[] | undefined): string | undefined {
  let best: string | undefined
  for (const item of items ?? []) {
    const date = item.date || item.to
    if (date && (best === undefined || date > best)) best = date
  }
  return best
}

export function weeklyOpen(res: SectionProbe<{ items?: { date?: string; to?: string }[] }>, now: Date): boolean {
  if (res.loading || res.error || !res.data) return false
  return reportWithinDays(latestReportDate(res.data.items), now)
}

/** Staging is the `environment` field of `/api/public/meta`. */
export function forceFullNav(search: string, environment: unknown): boolean {
  const query = search.startsWith('?') ? search.slice(1) : search
  return new URLSearchParams(query).get('nav') === 'full' && environment === 'staging'
}

export function sectionOpen(input: {
  search: string
  environment: unknown
  interviews: SectionProbe<{ total?: unknown }>
  reports: SectionProbe<{ items?: { date?: string; to?: string }[] }>
  now: Date
}): SectionOpen {
  if (forceFullNav(input.search, input.environment)) return { interviews: true, reports: true }
  return { interviews: interviewsOpen(input.interviews), reports: weeklyOpen(input.reports, input.now) }
}
