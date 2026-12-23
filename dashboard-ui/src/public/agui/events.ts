// The AG-UI event subset 问夹夹 consumes (SSE frames `data: {...}\n\n`). The backend contract is shared with
// src/web-agent/agui.ts; anything outside this list is ignored by the reducer, so the server can add events safely.

export const AGUI_EVENT_TYPES = [
  'RUN_STARTED', 'RUN_FINISHED', 'RUN_ERROR',
  'STEP_STARTED', 'STEP_FINISHED',
  'THINKING_START', 'THINKING_END', 'THINKING_TEXT_MESSAGE_START', 'THINKING_TEXT_MESSAGE_CONTENT', 'THINKING_TEXT_MESSAGE_END',
  'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT', 'TEXT_MESSAGE_END', 'MESSAGES_SNAPSHOT',
  'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT',
  'ACTIVITY_SNAPSHOT', 'STATE_SNAPSHOT',
] as const
export type AguiEventType = typeof AGUI_EVENT_TYPES[number]

/** One decoded frame. Fields are read defensively by the reducer: a frame is untrusted input. */
export type AguiEvent = { type: string } & Record<string, unknown>

/** The kinds of activity an answer can carry. Anything else in ACTIVITY_SNAPSHOT is dropped. */
export const ACTIVITY_KINDS = ['entry_card', 'answer_card', 'topic_card', 'interactive_view', 'mcp_app'] as const
export type ActivityKind = typeof ACTIVITY_KINDS[number]
export const isActivityKind = (value: unknown): value is ActivityKind => typeof value === 'string' && (ACTIVITY_KINDS as readonly string[]).includes(value)
/** Activities that open in the canvas next to the conversation. */
export const isCanvasKind = (kind: ActivityKind) => kind === 'interactive_view' || kind === 'mcp_app'

/** Incremental SSE decoder: feed text chunks, get the complete `data:` payloads parsed as JSON. Comments, empty frames
 * and frames that are not JSON objects with a string `type` are dropped. */
export function aguiFrames() {
  let buffer = ''
  return (chunk: string): AguiEvent[] => {
    buffer += chunk.replace(/\r\n?/g, '\n')
    const out: AguiEvent[] = []
    let end = buffer.indexOf('\n\n')
    while (end !== -1) {
      const block = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      const data = block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n')
      if (data) {
        try {
          const value: unknown = JSON.parse(data)
          if (value && typeof value === 'object' && !Array.isArray(value) && typeof (value as { type?: unknown }).type === 'string') out.push(value as AguiEvent)
        } catch { /* a malformed frame is dropped */ }
      }
      end = buffer.indexOf('\n\n')
    }
    return out
  }
}
