// Presentation rules for entries and topics (#218); pure so they are unit-tested.
import { typeLabel } from '../site-presets.ts'
import type { EntryStats, PublicEntry } from '../types.ts'
import { entryHref } from './route.ts'
import { excerpt } from './present.ts'

export type EntryCardData = { href: string; type: string; label: string; date: string; stale: boolean; title: string; gist: string; topic: string | null }

/** Card fields: the date shown is when the information was current (asOf), not when it was edited. */
export const entryCard = (e: PublicEntry, now = new Date()): EntryCardData => ({
  href: entryHref(e.id, e.path), type: e.type, label: typeLabel(e.type), date: asOfLabel(e.asOf, now), stale: e.mayExpire,
  title: e.title, gist: excerpt(e.conclusion, 90), topic: e.topic?.name ?? null,
})

/** Calendar day in Beijing time, like the rest of the site: "2026-09-28". */
export const beijingDay = (t: string) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t))

const utc = (day: string) => { const [y, m, d] = day.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)) }
const iso = (date: Date) => date.toISOString().slice(0, 10)
const mondayOf = (day: string) => { const date = utc(day); date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7); return iso(date) }

/** "9 月第 5 周": weeks run Monday to Sunday and are named after the month of their Monday; the
 * month's first, possibly partial, week is week 1. */
function weekName(monday: string) {
  const date = utc(monday), first = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1))
  const n = Math.floor((date.getUTCDate() - 1 + (first.getUTCDay() + 6) % 7) / 7) + 1
  return `${date.getUTCMonth() + 1} 月第 ${n} 周`
}

/** Picks grouped by the Beijing week they were last updated, newest week first; order inside a week is kept. */
export function pickWeeks<T extends Pick<PublicEntry, 'updatedAt'>>(entries: T[]) {
  const weeks = new Map<string, T[]>()
  for (const e of entries) {
    const key = mondayOf(beijingDay(e.updatedAt))
    weeks.set(key, [...weeks.get(key) ?? [], e])
  }
  return [...weeks].sort((a, b) => b[0].localeCompare(a[0])).map(([monday, items]) => {
    const sunday = utc(monday); sunday.setUTCDate(sunday.getUTCDate() + 6)
    return { key: monday, name: weekName(monday), range: `${monday.slice(5)} – ${iso(sunday).slice(5)}`, items }
  })
}

export const stepNo = (index: number) => String(index + 1).padStart(2, '0')
/** Where an answer sits, for the search sidebar (#826): a step gets the topic as its note; a topic
 * without steps is named once instead of as both note and title. */
export const topicPlace = (e: { topic: { id: string; name: string } | null; step: number | null; stepName: string | null }) =>
  e.step != null ? { note: `${e.topic?.name ?? ''} · 第 ${e.step + 1} 步`, title: `${stepNo(e.step)} ${e.stepName}` } : { note: null, title: e.topic?.name ?? '' }
/** 「整理自 N 次提问」, or nothing for an entry with no source: 「整理自 0 次提问」 contradicts the line beside it. */
export const sourceNote = (count: number) => count > 0 ? `整理自 ${count} 次提问` : ''
/** 「信息截至」 day: this year's dates as MM-DD, older ones in full, so 2025-11-20 never reads as a day still ahead. */
export const asOfLabel = (asOf: string, now = new Date()) => asOf.slice(0, 4) === String(now.getFullYear()) ? asOf.slice(5) : asOf
/** 「12,846 条答案 · 本周新增 3」: a count of zero is left out rather than shown as a big 0. */
export function statLine(stats: EntryStats | undefined): string[] {
  if (!stats?.total) return []
  return [`${stats.total.toLocaleString()} 条答案`, stats.newThisWeek ? `本周新增 ${stats.newThisWeek}` : '', stats.updatedThisWeek ? `本周更新 ${stats.updatedThisWeek}` : ''].filter(Boolean)
}
export const hotTopicNote = (topics: EntryStats['hotTopics']) => topics.length ? `本周最热：${topics.map(t => t.name).join('、')}` : ''

/** The Q&A pages ask which entries were distilled from them (#226); the API takes at most 50 ids. */
export const entrySourcesQuery = (ids: string[]) => ids.length ? `/api/public/entries?${new URLSearchParams({ source: ids.slice(0, 50).join(','), pageSize: '50' })}` : null
export function entriesBySource<T extends Pick<PublicEntry, 'sourceIds'>>(entries: T[], ids: string[]) {
  const by = new Map<string, T[]>()
  for (const id of ids) { const hit = entries.filter(e => e.sourceIds.includes(id)); if (hit.length) by.set(id, hit) }
  return by
}

/** The entry a report item already links to, if its link is an entry page (#220). */
const linkedEntryId = (url: string) => { try { const u = new URL(url, 'https://site.invalid'); return u.pathname === '/entries' ? u.searchParams.get('id') : null } catch { return null } }
/** Report detail (#224): entries distilled from each item's Q&A, keyed by sourceId. An entry the
 * item's main link already opens is not listed again. */
export function reportItemEntries<T extends Pick<PublicEntry, 'id' | 'sourceIds'>>(items: { sourceId: string; discussionUrl: string }[], entries: T[]) {
  const by = entriesBySource(entries, items.map(i => i.sourceId)), out = new Map<string, T[]>()
  for (const i of items) { const linked = linkedEntryId(i.discussionUrl), hit = (by.get(i.sourceId) ?? []).filter(e => e.id !== linked); if (hit.length) out.set(i.sourceId, hit) }
  return out
}

/** Interview search text for a recurring question; the search box and the API take at most 120. */
export const questionSearch = (text: string) => [...text.trim()].slice(0, 120).join('')
export const interviewCount = (n: number) => `${n} 篇面经`
