// 条目卡片: a `show_entry_card { entryId }` call shows one public entry (`/a/<id>-<短名>`),
// with its conclusion, points, source count and as-of date. Pure: view-model and redaction.
import { typeLabel } from '../../site-presets.ts'
import type { EntryType, PageData, PublicEntry } from '@/types'
import { asOfLabel, sourceNote } from '../entries.ts'
import { excerpt } from '../present.ts'
import { entryHref } from '../route.ts'

export const ENTRY_TITLE_MAX = 70
export const ENTRY_CONCLUSION_MAX = 180
export const ENTRY_POINT_MAX = 110
export const ENTRY_POINTS_COLLAPSED = 3

export const entryCardUrl = (entryId: string) => `/api/public/entries?${new URLSearchParams({ id: entryId })}`

export type EntryCardView = {
  id: string
  type: EntryType
  typeLabel: string
  title: string
  conclusion: string
  points: string[]
  sourceCount: number
  sourceNote: string
  sourcesHref: string
  asOf: string
  mayExpire: boolean
  href: string
}

export function entryCardView(entry: PublicEntry, now = new Date()): EntryCardView {
  const href = entryHref(entry.id, entry.path)
  const sourceCount = Array.isArray(entry.sourceIds) ? entry.sourceIds.length : 0
  return {
    id: entry.id,
    type: entry.type,
    typeLabel: typeLabel(entry.type),
    title: excerpt(entry.title, ENTRY_TITLE_MAX),
    conclusion: excerpt(entry.conclusion, ENTRY_CONCLUSION_MAX),
    points: Array.isArray(entry.points) ? entry.points.map(p => excerpt(p, ENTRY_POINT_MAX)).filter(Boolean) : [],
    sourceCount,
    sourceNote: sourceNote(sourceCount),
    sourcesHref: `${href}#entry-sources`,
    asOf: entry.asOf ? asOfLabel(entry.asOf, now) : '',
    mayExpire: Boolean(entry.mayExpire),
    href,
  }
}

export type EntryCardState = { kind: 'loading' } | { kind: 'ready'; card: EntryCardView } | { kind: 'empty' } | { kind: 'error' }
type Res = { loading: boolean; data?: PageData<PublicEntry> | null; error?: { kind: string; status: number } | null }

/** Loading → ready | empty | error. A 404/410, an empty list, or a row for another id is empty. */
export function entryCardState(entryId: string, res: Res, now = new Date()): EntryCardState {
  if (res.error) return res.error.kind === 'http' && (res.error.status === 404 || res.error.status === 410) ? { kind: 'empty' } : { kind: 'error' }
  if (!res.data) return { kind: 'loading' }
  const item = res.data.items?.[0]
  if (!item || typeof item.id !== 'string' || typeof item.title !== 'string' || typeof item.conclusion !== 'string') return { kind: 'empty' }
  const same = item.id === entryId || item.id.toLowerCase() === entryId.toLowerCase()
  if (!same) return { kind: 'empty' }
  return { kind: 'ready', card: entryCardView(item, now) }
}
