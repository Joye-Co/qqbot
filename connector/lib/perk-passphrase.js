export const PERK_KV_NAMESPACE = "perk_passphrase";
export const PERK_KV_KEY = "active";
export const PERK_REPLY_HEAD = "【口令福利】";
export const PERK_REPLY_TTL_MS = 60_000;

const QQ_ID = /^[1-9][0-9]{4,11}$/;
const GROUP_ID = /^[1-9][0-9]{0,18}$/;
const URL_LINE = /^https?:\/\/[^\s]{4,500}$/;

const idText = (v) => (typeof v === "number" && Number.isSafeInteger(v)) || typeof v === "string" ? String(v) : "";

const textMessage = (message) => Array.isArray(message) && message.length === 1 && message[0]?.type === "text"
  && message[0].data && typeof message[0].data.text === "string" ? message[0].data.text : null;

export function plainPrivateText(event) {
  const segments = Array.isArray(event?.message) ? event.message : null;
  if (!segments || !segments.length || segments.some((s) => s?.type !== "text")) return null;
  return segments.map((s) => String(s.data?.text ?? "")).join("");
}

export function exactPassphraseMatch(input, expected) {
  if (typeof input !== "string" || typeof expected !== "string" || !expected) return false;
  const a = new TextEncoder().encode(input);
  const b = new TextEncoder().encode(expected);
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

export function parseGroupList(raw) {
  const items = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[\s,]+/) : [];
  const out = [];
  for (const item of items) {
    const s = typeof item === "number" && Number.isSafeInteger(item) ? String(item) : typeof item === "string" ? item.trim() : "";
    if (GROUP_ID.test(s)) {
      const n = Number(s);
      if (Number.isSafeInteger(n) && n > 0 && !out.includes(n)) out.push(n);
    }
  }
  return out;
}

export function parsePerkConfig(raw, nowMs = Date.now()) {
  if (!raw) return null;
  let obj = raw;
  if (typeof raw === "string") {
    try { obj = JSON.parse(raw); } catch { return null; }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  if (obj.enabled !== true) return null;
  if (typeof obj.passphrase !== "string" || obj.passphrase.length < 1 || obj.passphrase.length > 200) return null;
  if (typeof obj.baseUrl !== "string" || !URL_LINE.test(obj.baseUrl)) return null;
  try {
    const u = new URL(obj.baseUrl);
    if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) return null;
  } catch { return null; }
  if (typeof obj.apiKey !== "string" || !obj.apiKey || /\s/.test(obj.apiKey) || obj.apiKey.length > 500) return null;
  let expiresAt;
  if (obj.expiresAt !== undefined && obj.expiresAt !== null && obj.expiresAt !== "") {
    if (typeof obj.expiresAt !== "string") return null;
    const ms = Date.parse(obj.expiresAt);
    if (!Number.isFinite(ms) || nowMs >= ms) return null;
    expiresAt = obj.expiresAt;
  }
  let note;
  if (typeof obj.note === "string") {
    const trimmed = obj.note.trim();
    if (trimmed) {
      if (trimmed.length > 500 || trimmed.split("\n").length > 5) return null;
      note = trimmed;
    }
  }
  return {
    enabled: true,
    passphrase: obj.passphrase,
    baseUrl: obj.baseUrl,
    apiKey: obj.apiKey,
    ...(note ? { note } : {}),
    groups: parseGroupList(obj.groups),
    ...(expiresAt ? { expiresAt } : {}),
  };
}

export function formatPerkReply({ baseUrl, apiKey, note }) {
  const lines = [
    PERK_REPLY_HEAD,
    `Base URL: ${baseUrl}`,
    `API Key: ${apiKey}`,
  ];
  if (typeof note === "string" && note.trim()) lines.push(note.trim());
  return lines.join("\n");
}

export function isPerkReply(text) {
  if (typeof text !== "string" || text.length > 2000) return false;
  const lines = text.split("\n");
  if (lines.length < 3 || lines.length > 8) return false;
  if (lines[0] !== PERK_REPLY_HEAD) return false;
  if (!lines[1].startsWith("Base URL: ") || !URL_LINE.test(lines[1].slice("Base URL: ".length))) return false;
  if (!lines[2].startsWith("API Key: ")) return false;
  const key = lines[2].slice("API Key: ".length);
  return key.length > 0 && key.length <= 500 && !/\s/.test(key);
}

/** One-shot Router allowlist for passphrase perk replies; consumed on first send and never exposed to /act. */
export class PerkReplies {
  constructor(now = Date.now) { this.now = now; this.pending = new Map(); }
  allow(userId, groupId, text) {
    const user = idText(userId);
    if (!QQ_ID.test(user) || !isPerkReply(text)) return false;
    this.pending.set(user, { group: groupId === undefined ? "" : idText(groupId), text, until: this.now() + PERK_REPLY_TTL_MS });
    if (this.pending.size > 1000) this.pending.delete(this.pending.keys().next().value);
    return true;
  }
  take(action, params) {
    if (action !== "send_private_msg" || !params || typeof params !== "object") return false;
    const user = idText(params.user_id);
    const entry = this.pending.get(user);
    if (!entry || entry.until <= this.now()) { if (entry) this.pending.delete(user); return false; }
    const group = params.group_id === undefined ? "" : idText(params.group_id);
    const keys = Object.keys(params).filter((k) => k !== "user_id" && k !== "group_id" && k !== "message");
    if (keys.length || group !== entry.group || textMessage(params.message) !== entry.text) return false;
    this.pending.delete(user);
    return true;
  }
}

export function perkReplyParams(event, text, allowedGroups, matchedGroup, mode) {
  const params = { user_id: Number(event.user_id), message: [{ type: "text", data: { text } }] };
  if (mode === "private" || event?.sub_type !== "group") return params;
  const groups = Array.isArray(allowedGroups) ? allowedGroups.map(Number) : [];
  for (const g of [event?.group_id, event?.sender?.group_id, event?.temp_source, matchedGroup]) {
    if (groups.includes(Number(g))) return { ...params, group_id: Number(g) };
  }
  return params;
}

export function perkReplyAllowed(action, params, recent, botGroups, now = Date.now()) {
  if (action !== "send_private_msg" || !recent || !params || typeof params !== "object") return false;
  const keys = Object.keys(params).filter((k) => k !== "user_id" && k !== "group_id" && k !== "message");
  const userId = Number(params.user_id);
  if (keys.length || !Number.isSafeInteger(userId) || userId <= 0 || !recent.recent(userId, now)) return false;
  if (!isPerkReply(textMessage(params.message))) return false;
  return params.group_id === undefined || (Array.isArray(botGroups) && botGroups.map(Number).includes(Number(params.group_id)));
}
