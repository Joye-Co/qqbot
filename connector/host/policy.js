// What the host relay refuses to hand to NapCat (#327). This is the last stop before QQ:
// even if code in the cloud is wrong, these rules hold.
import { actionKind } from "../lib/protocol.js";
import { groupSendAllowed } from "../lib/mode.js";
import { bindReplyAllowed } from "../lib/private-bind.js";
import { perkReplyAllowed } from "../lib/perk-passphrase.js";

/** Staging may only answer people who wrote to the bot privately this recently (binding replies). */
export const REPLY_WINDOW_MS = 10 * 60_000;

/** Private senders seen recently, bounded at 1000. Same rule as the bot's notePrivateSender (src/environment.ts). */
export class RecentSenders {
  constructor() { this.seen = new Map(); }
  note(userId, now = Date.now()) {
    if (!Number.isSafeInteger(userId) || userId <= 0) return;
    this.seen.delete(userId);
    this.seen.set(userId, now);
    for (const [id, at] of this.seen) { if (now - at < REPLY_WINDOW_MS && this.seen.size <= 1000) break; this.seen.delete(id); }
  }
  recent(userId, now = Date.now()) { return now - (this.seen.get(userId) ?? -Infinity) < REPLY_WINDOW_MS; }
}

const READ_ONLY = new Set(["qqbot_strict_document_capability", "qqbot_strict_document_read", "qqbot_strict_document_notice", "qqbot_strict_image_read"]);
const PRIVATE_TARGET = new Set(["send_private_msg", "send_private_forward_msg", "upload_private_file", "send_like", "friend_poke"]);
/** Writes that name no group or user; only ones the bot needs in its own configured groups. */
const TARGETLESS = new Set(["delete_msg"]);

/** The bot's staging rule (src/environment.ts stagingRefusal), case for case: test/policy.test.js keeps them equal. */
export function stagingRefusal(action, params, groups, recent, now = Date.now()) {
  if (/^(get_|can_)/.test(action) || READ_ONLY.has(action)) return undefined;
  const group = params?.group_id;
  if (group !== undefined && !groups.includes(Number(group))) return "group_not_configured";
  if (PRIVATE_TARGET.has(action) || (action === "send_msg" && params?.message_type !== "group"))
    return recent.recent(Number(params?.user_id), now) ? undefined : "private_not_recent";
  if (group !== undefined || TARGETLESS.has(action)) return undefined;
  return "action_not_allowed";
}

/**
 * Why this action must not reach NapCat, or undefined when it may. In shadow mode (lib/mode.js) every action
 * outside the read list is refused, in code, except a group message to a group on cloudGroups (#723, read from
 * the bot config this host shares with the bot) and withdrawing a message this host received from such a group
 * (#334 anti-repeat), or the fortune rule's 24h ban of a member this host saw speak there (#334); cloudMessages is filled
 * from NapCat's own events, not from the router; staging's rules apply on top.
 * #852: with the bot config's cloudBinding on, `binders` holds who sent a binding code here in the last 10 minutes,
 * and a binding reply to one of them (a temp session in one of the bot's groups, `botGroups`) is the only private send.
 */
export function refusal(action, params, { env, groups = [], recent, now = Date.now(), cloudGroups, cloudMessages, binders, botGroups = [] }) {
  if (actionKind(action) !== "read" && !groupSendAllowed(action, params, cloudGroups)
    && !(cloudMessages && cloudMessages.allows(action, params, cloudGroups))
    && !bindReplyAllowed(action, params, binders, botGroups, now)
    && !perkReplyAllowed(action, params, recent, botGroups, now)) return "not_allowed";
  if (env === "staging") return stagingRefusal(action, params, groups, recent, now);
  return undefined;
}
