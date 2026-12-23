// The reception-layer command rules (src/control-commands.ts), in plain JS so the connector's routing object uses the
// same ones for cloud groups (#877). No imports.

/** The fixed receipts, the same on the bot and in a cloud group. */
export const STOP_ACK = "已中止当前回答。";
export const STOP_NONE = "当前没有可中止的回答。";
export const RESET_ACK = "已重置当前聊天的对话上下文。历史记录仍保留，可按需检索。";
/**
 * A cloud group's compaction receipts (#1171): summarized and carried on; the summary could not be made (the segment
 * still ended); nothing to carry; the epoch could not be written (nothing changed). The bot keeps RESET_ACK: it only
 * takes /compact as another name for its reset.
 */
export const COMPACT_ACK = "已压缩本群的对话上下文：之前的问答和群聊整理成了一份摘要，带进接下来的对话。历史记录仍保留，可按需检索。";
export const COMPACT_NO_SUMMARY = "已压缩本群的对话上下文，但这次没能生成摘要，接下来的对话不带之前的内容。历史记录仍保留，可按需检索。";
export const COMPACT_EMPTY = "已压缩本群的对话上下文。这一段没有需要整理的内容。历史记录仍保留，可按需检索。";
export const COMPACT_FAILED = "暂时没能压缩对话上下文，请稍后再发一次。";

const RULES = [
  { kind: "stop", allowed: ["text", "at_self", "reply"], match: (t) => t === "/stop" },
  // #1171: /compact, with /reset-context as its older name. The kind keeps its #877 wire name, so a routing object
  // and a group object deployed at different times still agree.
  { kind: "reset_context", allowed: ["text"], match: (t) => t === "/compact" || t === "/reset-context" },
  { kind: "exit_document", allowed: ["text", "at_self"], match: (t) => t === "结束文件对话" },
  { kind: "refusal", allowed: ["text"], match: (t) => t.startsWith("/refusal ") },
  { kind: "reply_blocklist", allowed: ["text"], match: (t) => t.startsWith("/reply-blocklist") },
  // An @ of the bot whose whole text is JOYE gets the fixed JOYE image. Without the @ it is ordinary chat.
  { kind: "joye", allowed: ["text", "at_self"], required: "at_self", match: (t) => t === "JOYE" },
];

export function controlCommand(message, selfId) {
  if (!Array.isArray(message) || !message.length) return;
  const text = message.filter((s) => s?.type === "text").map((s) => s.data?.text ?? "").join("").trim();
  const kinds = new Set(message.map((s) => s?.type === "text" ? "text" : s?.type === "reply" ? "reply"
    : s?.type === "at" && selfId > 0 && Number(s.data?.qq) === selfId ? "at_self" : "other"));
  return RULES.find((r) => r.match(text) && [...kinds].every((k) => r.allowed.includes(k)) && (!r.required || kinds.has(r.required)))?.kind;
}
