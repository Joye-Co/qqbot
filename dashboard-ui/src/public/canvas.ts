// The right-hand canvas of the workspace: one interactive view or MCP App at a time, beside the conversation.
import { useSyncExternalStore } from 'react'
import type { Activity } from './agui/reducer.ts'

export type CanvasState = { activity: Activity; version: number; fullscreen: boolean } | null

/** The canvas opens by itself only where it fits beside the conversation. */
export const CANVAS_AUTO_OPEN_QUERY = '(min-width: 1024px)'

let current: CanvasState = null
const listeners = new Set<() => void>()
const emit = () => { for (const l of listeners) l() }

/** Open an activity, on its latest version. Reopening the same one keeps the version and fullscreen choice. */
export function openCanvas(activity: Activity) {
  current = current?.activity.id === activity.id ? { ...current, activity, version: activity.versions.length } : { activity, version: activity.versions.length, fullscreen: false }
  emit()
}
export function closeCanvas() { if (current) { current = null; emit() } }
export function setCanvasVersion(version: number) {
  if (!current) return
  current = { ...current, version: Math.max(0, Math.min(version, current.activity.versions.length)) }
  emit()
}
export function toggleCanvasFullscreen() { if (current) { current = { ...current, fullscreen: !current.fullscreen }; emit() } }

/** The content shown for a version index: `versions` holds the older ones, `content` the latest. */
export const canvasContent = (state: NonNullable<CanvasState>) => state.version >= state.activity.versions.length ? state.activity.content : state.activity.versions[state.version]

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }
export const useCanvas = () => useSyncExternalStore(subscribe, () => current, () => null)
