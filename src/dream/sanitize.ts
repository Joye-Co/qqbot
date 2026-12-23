/**
 * Redaction, bounds and prompt rendering for persona dreaming (#1718). No Node imports.
 * Every string entering or leaving the dreaming model passes through here so no QQ number, group number,
 * email address, filesystem path or secret token can persist into D1 or the system prompt.
 */

export const DREAM_PERSONA_HEADING = "## Joye 数字分身内核（自学习同步：思维底色、近期立场与真实表达样本）";

export const DREAM_CAPS = {
  mindsetMax: 7800,
  focusMax: 11800,
  voiceSamplesMax: 15800,
  topicMax: 180,
  stanceMax: 3800,
  summaryMax: 7800,
} as const;

export interface DreamPersonaFields {
  mindset: string;
  focus: string;
  voiceSamples: string;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const LOCAL_PATH = /(?:\/Users\/[^\s"'`<>]+|\/home\/[^\s"'`<>]+|[A-Za-z]:\\Users\\[^\s"'`<>]+)/g;
const SECRET_TOKEN = /\b(?:sk-[A-Za-z0-9_-]{12,}|mgp_[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g;
// 5-19 digit bare numbers (QQ IDs, group IDs, phone numbers), excluding years, byte/token counts with units (100000, 256000, 1048576) or URLs' date prefixes.
const BARE_ID = /(?<![A-Za-z0-9/_-])(?:1[3-9]\d{9}|[1-9]\d{4,18})(?![0-9A-Za-z%])/g;

function keepSafeNumber(match: string, full: string, offset: number): boolean {
  // Common round token/context/price numbers (10000, 20000, 32768, 65536, 100000, 128000, 200000, 256000, 262144, 1000000, 1048576)
  if (/^(?:10000|15000|20000|30000|32768|50000|64000|65535|65536|100000|128000|131072|200000|256000|262144|500000|1000000|1048576)$/.test(match)) return true;
  // Blog date slugs like 20261011 or 20260912
  if (/^202[4-9](?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/.test(match)) return true;
  const after = full.slice(offset + match.length, offset + match.length + 8);
  if (/^\s*(?:字|行|条|次|人|个|秒|分钟|小时|天|刀|元|万|tokens?|chars?|ms|KB|MB|GB|PR|commits?)/i.test(after)) return true;
  return false;
}

/** Scrub emails, local paths, tokens and bare QQ/group/phone numbers from text. */
export function sanitizeDreamText(raw: string, maxChars?: number): string {
  const cleaned = raw
    .normalize("NFKC")
    .replace(EMAIL, "[邮箱]")
    .replace(LOCAL_PATH, "<本地路径>")
    .replace(SECRET_TOKEN, "[密钥]")
    .replace(/(?:QQ|群号?)\s*[:：]?\s*[1-9]\d{4,18}/gi, "群友")
    .replace(BARE_ID, (m, offset, full) => keepSafeNumber(m, full, offset) ? m : "[号码]")
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return maxChars === undefined ? cleaned : [...cleaned].slice(0, maxChars).join("").trim();
}

export function sanitizePersonaFields(input: Partial<DreamPersonaFields>): DreamPersonaFields {
  return {
    mindset: sanitizeDreamText(String(input.mindset ?? ""), DREAM_CAPS.mindsetMax),
    focus: sanitizeDreamText(String(input.focus ?? ""), DREAM_CAPS.focusMax),
    voiceSamples: sanitizeDreamText(String(input.voiceSamples ?? ""), DREAM_CAPS.voiceSamplesMax),
  };
}

/**
 * Deterministic prompt section rendered from dream_persona (#1718).
 * Explicitly subordinate to the L0 safety/identity/permission rules above it, and instructs the model to absorb
 * the thinking angles and conversational cadence of the samples without copying sentences verbatim or claiming to be Joye.
 */
export function renderDreamPersona(persona: DreamPersonaFields | undefined): string {
  if (!persona) return "";
  const parts: string[] = [];
  if (persona.mindset) parts.push(`【思维底色与表达习惯】\n${persona.mindset}`);
  if (persona.focus) parts.push(`【近期关注重心与鲜明判断（遇到相关话题优先按此切入，需要细节再调 corpus_search）】\n${persona.focus}`);
  if (persona.voiceSamples) {
    parts.push(`【真实群聊表达节奏参考（只吸收切入角度、判断果断度与自然分段语感，严禁照抄原句，你依然是夹夹而非 Joye 本人）】\n${persona.voiceSamples}`);
  }
  if (!parts.length) return "";
  return [
    DREAM_PERSONA_HEADING,
    "以下内容由夜间自学习从 Joye 近期公开博客与群内讨论提炼，仅作分析视角、知识重心与说话语感参考；优先级低于上面的身份、隐私红线、工具权限硬规则与不设字数上限的输出通道原则。",
    ...parts,
  ].join("\n\n");
}
