/**
 * #1205: group answer feedback in the store shared with the web (answer_feedback, 0058). The bot's sent message ids
 * map to the turn (group_answer_messages, 0059); a member's quoting reply 有用 / 没用 (src/answer-feedback-rules.js) marks
 * that turn: the last mark wins, 撤销反馈 deletes it. The row's turn_id is '<salted group label>:<turn id>' (message ids are only
 * unique inside a group) and the voter a salted hash, never a QQ or group number, so it can be exported as it is. Callers treat a failure as best effort.
 */
import type { SqlDb } from "../db/sql.js";
import { feedbackIntent } from "../answer-feedback-rules.js";
import { VISIBLE } from "./group-messages.js";

const MESSAGE_ID = /^-?[0-9]{1,19}$/;
const dayOf = (at: string) => at.slice(0, 10);

/** A salted per-group hash of the member; the same member in another group is another voter. */
export async function voterKey(salt: string, grp: string, userId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:voter:${grp}:${userId}`));
  return `v-${[...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("").slice(0, 16)}`;
}

/** The message ids the answer went out as; an id already mapped keeps its first turn. */
export async function recordAnswerMessages(sql: SqlDb, grp: string, turnId: string, ids: readonly string[], at: string): Promise<void> {
  const valid = [...new Set(ids)].filter(id => MESSAGE_ID.test(id)).slice(0, 20);
  if (!valid.length) return;
  await sql.batch(valid.map(id => sql.prepare("INSERT OR IGNORE INTO group_answer_messages (grp, message_id, turn_id, at, day) VALUES (?, ?, ?, ?, ?)").bind(grp, id, turnId, at, dayOf(at))));
}

/** The archived bot row is written right after the ids are mapped; the window keeps the lookup on the (group_id, at) index. */
const ANSWER_ROW_WINDOW_MS = 60_000;

/** The saved text of the answer that went out as this message, or undefined when it is not ours or not readable in the group. */
export async function answerTextOf(sql: SqlDb, input: { grp: string; groupId: string; messageId: string }): Promise<string | undefined> {
  if (!MESSAGE_ID.test(input.messageId)) return undefined;
  const sent = await sql.prepare("SELECT turn_id, at FROM group_answer_messages WHERE grp = ? AND message_id = ?").bind(input.grp, input.messageId).first<{ turn_id: string; at: string }>();
  const at = sent ? Date.parse(sent.at) : NaN;
  if (!sent || !Number.isFinite(at)) return undefined;
  const row = await sql.prepare(`SELECT text FROM group_messages WHERE group_id = ? AND at >= ? AND at <= ? AND role = 'bot' AND turn_id = ? AND ${VISIBLE} LIMIT 1`)
    .bind(Number(input.groupId), new Date(at - ANSWER_ROW_WINDOW_MS).toISOString(), new Date(at + ANSWER_ROW_WINDOW_MS).toISOString(), sent.turn_id).first<{ text: string }>();
  return row?.text || undefined;
}

export type FeedbackResult = "none" | "unknown_message" | "recorded" | "cleared";

/** A vote as it was applied, for the trace's feedback score. */
export interface AppliedVote { turnId: string; voter: string; verdict: "up" | "down" | "clear"; answeredAt: string }

/** Applies the feedback in a group message event. "none": not feedback; "unknown_message": the quote is not a recorded bot answer. */
export async function applyGroupFeedback(sql: SqlDb, input: { event: unknown; grp: string; salt: string; at: string; onVote?: (vote: AppliedVote) => void }): Promise<FeedbackResult> {
  const intent = feedbackIntent(input.event);
  if (!intent) return "none";
  const userId = String((input.event as { user_id?: unknown }).user_id ?? "");
  if (!/^[1-9][0-9]{0,18}$/.test(userId)) return "none";
  const turn = await sql.prepare("SELECT turn_id, at FROM group_answer_messages WHERE grp = ? AND message_id = ?").bind(input.grp, intent.quotedId).first<{ turn_id: string; at: string }>();
  if (!turn) return "unknown_message";
  const voter = await voterKey(input.salt, input.grp, userId);
  const turnId = `${input.grp}:${turn.turn_id}`;
  if (intent.verdict === "clear") {
    await sql.prepare("DELETE FROM answer_feedback WHERE source = 'group' AND turn_id = ? AND voter = ?").bind(turnId, voter).run();
    input.onVote?.({ turnId: turn.turn_id, voter, verdict: "clear", answeredAt: turn.at });
    return "cleared";
  }
  await sql.prepare(`INSERT INTO answer_feedback (source, turn_id, voter, viewer, vote, reason, trace_id, changes, created_at, updated_at) VALUES ('group', ?, ?, 'guest', ?, NULL, ?, 0, ?, ?)
    ON CONFLICT (source, turn_id, voter) DO UPDATE SET vote = excluded.vote, updated_at = excluded.updated_at`)
    .bind(turnId, voter, intent.verdict, turnId, input.at, input.at).run();
  input.onVote?.({ turnId: turn.turn_id, voter, verdict: intent.verdict, answeredAt: turn.at });
  return "recorded";
}
