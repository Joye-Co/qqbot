// The card tools 问夹夹 can call. Names, argument names and the id rule are the backend's
// (src/web-agent/card-tools.ts): change them there first. Pure, so the parsing is
// unit-tested; nothing here imports React.

export const SHOW_ENTRY_CARD = 'show_entry_card'
export const SHOW_ANSWER_CARD = 'show_answer_card'
export const SHOW_TOPIC_CARD = 'show_topic_card'
/** Same rule as PUBLIC_CARD_ID on the server: a public id or topic id, nothing that could be a path or a sentence. */
export const CARD_ID = /^[A-Za-z0-9_-]{1,64}$/
/** One answer shows at most this many cards; the server enforces the same cap (MAX_CARDS_PER_ANSWER). */
export const MAX_CARDS = 5

export type CardArgs = {
  [SHOW_ENTRY_CARD]: { entryId: string }
  [SHOW_ANSWER_CARD]: { qaId: string }
  [SHOW_TOPIC_CARD]: { topicId: string }
}
export type CardName = keyof CardArgs
const ARG: { [K in CardName]: keyof CardArgs[K] } = {
  [SHOW_ENTRY_CARD]: 'entryId',
  [SHOW_ANSWER_CARD]: 'qaId',
  [SHOW_TOPIC_CARD]: 'topicId',
}

export const isCardName = (name: unknown): name is CardName => typeof name === 'string' && Object.hasOwn(ARG, name)

/** The arguments of a card call (an object, or the JSON text streamed in TOOL_CALL_ARGS). Exactly one key, the tool's own. */
export function parseCardArgs<N extends CardName>(name: N, raw: unknown): CardArgs[N] | null {
  let value = raw
  if (typeof raw === 'string') { try { value = JSON.parse(raw) } catch { return null } }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const key = ARG[name] as string
  const keys = Object.keys(value)
  const id = (value as Record<string, unknown>)[key]
  return keys.length === 1 && keys[0] === key && typeof id === 'string' && CARD_ID.test(id) ? { [key]: id } as CardArgs[N] : null
}
