/**
 * Episode extraction from D1 `group_messages` for nightly/bootstrap persona dreaming (#1718). No Node imports.
 * Empirically sized from 25 days of production group chat (avg 1,217 msgs / 41k chars per day; 97.1% of owner messages
 * have no reply_to and 78.9% are rapid-fire <15 char lines across 20-35 message threads):
 * - Expands [30 min OR 50 msgs before, 15 min OR 25 msgs after] around every owner message;
 * - Merges windows whose gap is <= 30 min into contiguous conversation streams;
 * - Keeps all owner short lines intact, anonymizing other members as `群友#N` per episode and flagging episodes
 *   where both `夹夹(bot)` and `Joye` spoke so the dreaming model learns from implicit shadow diffs.
 */
import type { SqlDb } from "../db/sql.js";
import { sanitizeDreamText } from "./sanitize.js";

export const EPISODE_WINDOW = {
  beforeMessages: 50,
  afterMessages: 25,
  beforeMs: 30 * 60_000,
  afterMs: 15 * 60_000,
  mergeGapMs: 30 * 60_000,
  maxPassChars: 120_000,
  maxBotChars: 4000,
  maxUserChars: 2500,
} as const;

export const EPISODE_TRUNCATED_NOTE = "素材展示上限省略，非实际发送截断";

export interface RawChatRow {
  seq: number;
  at: string;
  day: string;
  role: "user" | "bot";
  user_id: number;
  text: string;
  reply_to: string | null;
  turn_id: string | null;
}

export interface DreamEpisode {
  day: string;
  startAt: string;
  endAt: string;
  ownerMessages: number;
  botMessages: number;
  totalMessages: number;
  hasImplicitDiff: boolean;
  text: string;
}

const PURE_SHARE_OR_MEDIA = /^(?:\[发送了一张图片\]|【[^】]{4,120}】\s*https?:\/\/\S+|\d+\.\d+\s*复制打开抖音[\s\S]*)$/u;

function isSubstantiveOwnerTurn(text: string): boolean {
  const t = text.trim();
  if (!t || PURE_SHARE_OR_MEDIA.test(t)) return false;
  return true;
}

function formatEpisodeBody(raw: string, maxChars: number): string {
  const cleaned = sanitizeDreamText(raw);
  if (!cleaned) return "";
  const chars = [...cleaned];
  if (chars.length <= maxChars) return cleaned.replace(/\n+/g, " ⏎ ");
  const head = chars.slice(0, maxChars).join("").trimEnd().replace(/\n+/g, " ⏎ ");
  return `${head} …[仅因${EPISODE_TRUNCATED_NOTE}，后略 ${chars.length - maxChars} 字]`;
}

function hhmm(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "00:00";
  // Render Beijing time HH:MM deterministically without Intl locale differences.
  const bj = new Date(ms + 8 * 3600_000);
  return `${String(bj.getUTCHours()).padStart(2, "0")}:${String(bj.getUTCMinutes()).padStart(2, "0")}`;
}

/** Build contiguous anonymized episodes from ordered group_messages rows of one group. */
export function buildEpisodesFromRows(rows: readonly RawChatRow[], ownerIds: ReadonlySet<number>): DreamEpisode[] {
  if (!rows.length || !ownerIds.size) return [];

  // 1. Group owner turns into active discussion clusters first (owner-to-owner gap <= 30 min & <= 60 msgs, same day),
  //    then expand [50 msgs / 30 min before first owner turn, 25 msgs / 15 min after last owner turn], splitting any
  //    marathon cluster above 240 rows so a single episode always fits comfortably inside one model pass.
  const ownerClusters: Array<{ firstOwner: number; lastOwner: number; day: string }> = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.role !== "user" || !ownerIds.has(r.user_id) || !isSubstantiveOwnerTurn(r.text)) continue;
    const prev = ownerClusters.at(-1);
    if (
      prev &&
      prev.day === r.day &&
      i - prev.lastOwner <= 60 &&
      i - prev.firstOwner <= 160 &&
      Date.parse(r.at) - Date.parse(rows[prev.lastOwner]!.at) <= EPISODE_WINDOW.mergeGapMs
    ) {
      prev.lastOwner = i;
    } else {
      ownerClusters.push({ firstOwner: i, lastOwner: i, day: r.day });
    }
  }

  const intervals: Array<{ start: number; end: number }> = [];
  for (const c of ownerClusters) {
    const firstMs = Date.parse(rows[c.firstOwner]!.at);
    let start = Math.max(0, c.firstOwner - EPISODE_WINDOW.beforeMessages);
    while (start > 0 && rows[start - 1]!.day === c.day && firstMs - Date.parse(rows[start - 1]!.at) <= EPISODE_WINDOW.beforeMs) start--;
    start = Math.max(start, c.firstOwner - 80);

    const lastMs = Date.parse(rows[c.lastOwner]!.at);
    let end = Math.min(rows.length - 1, c.lastOwner + EPISODE_WINDOW.afterMessages);
    while (end + 1 < rows.length && rows[end + 1]!.day === c.day && Date.parse(rows[end + 1]!.at) - lastMs <= EPISODE_WINDOW.afterMs) end++;
    end = Math.min(end, c.lastOwner + 45);

    const prev = intervals.at(-1);
    if (prev && rows[prev.end]!.day === c.day && start <= prev.end && end - prev.start <= 260) {
      prev.end = Math.max(prev.end, end);
    } else {
      intervals.push({ start, end });
    }
  }

  const episodes: DreamEpisode[] = [];
  for (const { start, end } of intervals) {
    const slice = rows.slice(start, end + 1);
    const memberMap = new Map<number, string>();
    const turnSpeaker = new Map<string, string>();
    let nextMember = 1;
    let ownerMessages = 0;
    let botMessages = 0;

    const labelFor = (r: RawChatRow): string => {
      if (r.role === "bot") return "夹夹(bot)";
      if (ownerIds.has(r.user_id)) return "Joye";
      let tag = memberMap.get(r.user_id);
      if (!tag) {
        tag = `群友#${nextMember++}`;
        memberMap.set(r.user_id, tag);
      }
      return tag;
    };

    for (const r of slice) {
      if (r.turn_id) turnSpeaker.set(r.turn_id, labelFor(r));
    }

    const lines: string[] = [];
    for (const r of slice) {
      const who = labelFor(r);
      if (who === "Joye") ownerMessages++;
      else if (who === "夹夹(bot)") botMessages++;

      let replyPrefix = "";
      if (r.reply_to) {
        try {
          const ids = JSON.parse(r.reply_to);
          if (Array.isArray(ids) && ids[0]) {
            const target = turnSpeaker.get(String(ids[0]));
            replyPrefix = target ? `(回复 ${target}) ` : "(回复上文) ";
          }
        } catch { /* ignore malformed reply_to */ }
      }

      const rawBody = r.role === "bot"
        ? r.text.replace(/^正在回复\s+[^：:\n]+[：:]\s*/u, "")
        : r.text;
      const body = formatEpisodeBody(rawBody, r.role === "bot" ? EPISODE_WINDOW.maxBotChars : EPISODE_WINDOW.maxUserChars);
      if (!body) continue;
      lines.push(`[${hhmm(r.at)} ${who}] ${replyPrefix}${body}`);
    }

    if (ownerMessages === 0 || !lines.length) continue;
    const hasImplicitDiff = botMessages > 0 && ownerMessages > 0;
    const first = slice[0]!;
    const last = slice.at(-1)!;
    const header = `=== 对话段落（${first.day} ${hhmm(first.at)}–${hhmm(last.at)} · 共 ${lines.length} 条 · Joye 发言 ${ownerMessages} 条${hasImplicitDiff ? " · 含夹夹与 Joye 同场对比" : ""}）===`;
    episodes.push({
      day: first.day,
      startAt: first.at,
      endAt: last.at,
      ownerMessages,
      botMessages,
      totalMessages: lines.length,
      hasImplicitDiff,
      text: `${header}\n${lines.join("\n")}`,
    });
  }

  return episodes;
}

/** Pack episodes into passes of at most `maxChars` (default 120,000 chars), never splitting inside an episode. */
export function packEpisodePasses(episodes: readonly DreamEpisode[], maxChars: number = EPISODE_WINDOW.maxPassChars): DreamEpisode[][] {
  if (!episodes.length) return [];
  const passes: DreamEpisode[][] = [];
  let current: DreamEpisode[] = [];
  let chars = 0;
  for (const ep of episodes) {
    if (current.length > 0 && chars + ep.text.length > maxChars) {
      passes.push(current);
      current = [];
      chars = 0;
    }
    current.push(ep);
    chars += ep.text.length + 2;
  }
  if (current.length) passes.push(current);
  return passes;
}

/** Load ordered visible rows for [fromDay, toDay] across the configured cloud groups, using group_messages_at index. */
export async function loadGroupDayRows(
  sql: SqlDb,
  groups: readonly number[],
  fromDay: string,
  toDay: string,
): Promise<RawChatRow[]> {
  // Store day is Australia/Melbourne (UTC+10/+11), so [fromDay - 1d UTC, toDay + 1d UTC] tightly brackets the index scan.
  const fromMs = Date.parse(`${fromDay}T00:00:00.000Z`) - 24 * 3600_000;
  const toMs = Date.parse(`${toDay}T23:59:59.999Z`) + 24 * 3600_000;
  const since = new Date(fromMs).toISOString();
  const until = new Date(toMs).toISOString();
  const all: RawChatRow[] = [];
  for (const groupId of groups) {
    const rows = await sql
      .prepare(
        `SELECT seq, at, day, role, user_id, text, reply_to, turn_id
         FROM group_messages INDEXED BY group_messages_at
         WHERE group_id = ? AND at >= ? AND at <= ? AND day >= ? AND day <= ?
           AND private_knowledge = 0 AND audit_only = 0 AND jev = 0
         ORDER BY seq ASC`
      )
      .bind(groupId, since, until, fromDay, toDay)
      .all<RawChatRow>();
    all.push(...rows);
  }
  return all;
}
