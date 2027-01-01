import { createHash, createHmac } from 'node:crypto';
import { desensitizeText } from '../dashboard/desensitize.js';
import { cleanPublicUrl } from '../dashboard/public-links.js';
import { normalizeLinkUrl } from '../link-digest/normalize.js';
import type { FeishuDocKind, FeishuDocRef, FeishuRawMessage, NormalizedMessage } from './types.js';

const URL_RE = /https?:\/\/[^\s<>\]）"'\p{Script=Han}，。；！：、]+/giu;
const FEISHU_HOST_RE = /(?:^|\.)(?:feishu\.cn|larksuite\.com|larkoffice\.com)$/i;
const FEISHU_DOC_PATH_RE = /^\/(?:(docx|wiki|docs|sheets|base|slides|file))\/([A-Za-z0-9_-]{8,80})/i;
const RESERVED_DOC_SEGMENTS = new Set(['settings', 'templates', 'template', 'homepage', 'overview', 'download']);
const FEISHU_ID_RE = /\b(?:ou|oc|on|om|omt)_[A-Za-z0-9_]{8,}\b/g;
const MENTION_KEY_RE = /@_user_\d+/g;
const MAX_TEXT_CHARS = 12_000;

const PATH_TO_KIND: Record<string, FeishuDocKind> = {
  docx: 'docx',
  wiki: 'wiki',
  docs: 'docs',
  sheets: 'sheet',
  base: 'bitable',
  slides: 'slides',
  file: 'file',
};

export function hashChatId(chatId: string): string {
  return createHash('sha256').update(`feishu-chat:${chatId}`).digest('hex').slice(0, 16);
}

export class SpeakerPseudonymizer {
  private readonly hashes: Record<string, string>;
  private nextSeq: number;
  private readonly salt: string;

  constructor(salt: string, existing: Record<string, string> = {}, nextSeq = 1) {
    this.salt = salt;
    this.hashes = { ...existing };
    this.nextSeq = Math.max(1, nextSeq);
  }

  labelFor(sender: FeishuRawMessage['sender']): { speaker: string; isBot: boolean } {
    if (sender?.sender_type === 'app') return { speaker: '机器人', isBot: true };
    const rawId = typeof sender?.id === 'string' && sender.id.trim() ? sender.id.trim() : 'anonymous';
    const digest = createHmac('sha256', this.salt).update(rawId).digest('hex').slice(0, 24);
    let label = this.hashes[digest];
    if (!label) {
      label = `成员${this.nextSeq++}`;
      this.hashes[digest] = label;
    }
    return { speaker: label, isBot: false };
  }

  snapshot(): { speakerHashes: Record<string, string>; nextSpeakerSeq: number } {
    return { speakerHashes: { ...this.hashes }, nextSpeakerSeq: this.nextSeq };
  }
}

export function parseFeishuTimestampMs(raw: string | number | undefined): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? Math.floor(raw) : Math.floor(raw * 1000);
  }
  const s = String(raw).trim();
  if (!s) return undefined;
  if (/^\d{10}$/.test(s)) return Number(s) * 1000;
  if (/^\d{13}$/.test(s)) return Number(s);
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function trimTrailingPunctuation(raw: string): string {
  let out = raw;
  while (/[.,;!，。；！：、]$/.test(out) || (out.endsWith(')') && (out.match(/\)/g)?.length ?? 0) > (out.match(/\(/g)?.length ?? 0))) {
    out = out.slice(0, -1);
  }
  return out;
}

export function parseFeishuDocRef(rawUrl: string): FeishuDocRef | undefined {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!FEISHU_HOST_RE.test(host)) return undefined;
  const match = FEISHU_DOC_PATH_RE.exec(url.pathname);
  if (!match) return undefined;
  const kind = PATH_TO_KIND[match[1]!.toLowerCase()];
  if (!kind) return undefined;
  const token = match[2]!;
  if (RESERVED_DOC_SEGMENTS.has(token.toLowerCase())) return undefined;
  return { kind, token, url: `https://${host}/${match[1]!.toLowerCase()}/${token}` };
}

export function extractLinksFromText(text: string): { docRefs: FeishuDocRef[]; externalUrls: string[] } {
  const docMap = new Map<string, FeishuDocRef>();
  const urlSet = new Set<string>();
  for (const match of text.matchAll(URL_RE)) {
    const candidate = trimTrailingPunctuation(match[0]);
    const docRef = parseFeishuDocRef(candidate);
    if (docRef) {
      if (!docMap.has(docRef.token)) docMap.set(docRef.token, docRef);
      continue;
    }
    const normalized = normalizeLinkUrl(candidate);
    if (!normalized) continue;
    const cleaned = cleanPublicUrl(normalized);
    if (!/^https?:\/\//.test(cleaned)) continue;
    urlSet.add(normalized);
  }
  return { docRefs: [...docMap.values()], externalUrls: [...urlSet] };
}

function parseJsonBody(raw: unknown): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== 'string') return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function extractPostParts(node: Record<string, unknown>): { text: string; urls: string[]; hasImage: boolean } {
  const locale = (node.zh_cn ?? node.en_us ?? node) as Record<string, unknown>;
  const lines: string[] = [];
  const urls: string[] = [];
  let hasImage = false;
  if (typeof locale?.title === 'string' && locale.title.trim()) lines.push(locale.title.trim());
  const rows = Array.isArray(locale?.content) ? locale.content : [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const segs: string[] = [];
    for (const el of row) {
      if (!el || typeof el !== 'object') continue;
      const item = el as Record<string, unknown>;
      const tag = String(item.tag ?? '');
      if (tag === 'text' || tag === 'md' || tag === 'code_block') {
        if (typeof item.text === 'string') segs.push(item.text);
      } else if (tag === 'a') {
        const label = typeof item.text === 'string' ? item.text.trim() : '';
        const href = typeof item.href === 'string' ? item.href.trim() : '';
        if (href) urls.push(href);
        if (label && href && label !== href) segs.push(`${label} (${href})`);
        else segs.push(href || label);
      } else if (tag === 'img') {
        hasImage = true;
      }
    }
    const line = segs.join('').trim();
    if (line) lines.push(line);
  }
  return { text: lines.join('\n'), urls, hasImage };
}

function extractCardParts(node: unknown, depth = 0, out: { texts: string[]; urls: string[]; hasImage: boolean } = { texts: [], urls: [], hasImage: false }) {
  if (!node || depth > 8 || out.texts.length > 80) return out;
  if (Array.isArray(node)) {
    for (const item of node) extractCardParts(item, depth + 1, out);
    return out;
  }
  if (typeof node !== 'object') return out;
  const obj = node as Record<string, unknown>;
  if (obj.tag === 'img') out.hasImage = true;
  for (const key of ['content', 'text']) {
    if (typeof obj[key] === 'string' && obj[key].trim()) out.texts.push(obj[key].trim());
  }
  for (const key of ['url', 'href', 'pc_url', 'android_url', 'ios_url']) {
    if (typeof obj[key] === 'string' && /^https?:\/\//i.test(obj[key].trim())) out.urls.push(obj[key].trim());
  }
  for (const [key, value] of Object.entries(obj)) {
    if (key === 'content' || key === 'text' || key === 'url' || key === 'href') continue;
    if (value && typeof value === 'object') extractCardParts(value, depth + 1, out);
  }
  return out;
}

/** Scrub raw Feishu IDs and sensitive tokens before text reaches prompts or outputs. */
export function sanitizeFeishuText(raw: string): string {
  const withoutMentions = raw
    .replace(MENTION_KEY_RE, '')
    .replace(FEISHU_ID_RE, '[飞书ID]')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const scrubbed = desensitizeText(withoutMentions);
  const chars = [...scrubbed];
  return chars.length > MAX_TEXT_CHARS ? chars.slice(0, MAX_TEXT_CHARS).join('') : scrubbed;
}

export function normalizeFeishuMessage(
  raw: FeishuRawMessage,
  pseudonymizer: SpeakerPseudonymizer,
): NormalizedMessage | undefined {
  if (!raw || raw.deleted || typeof raw.message_id !== 'string' || !raw.message_id.trim()) return undefined;
  const timestampMs = parseFeishuTimestampMs(raw.create_time);
  if (timestampMs === undefined) return undefined;

  const msgType = typeof raw.msg_type === 'string' && raw.msg_type.trim() ? raw.msg_type.trim() : 'text';
  const body = parseJsonBody(raw.body?.content);
  let plain = '';
  const extraUrls: string[] = [];
  let hasImage = msgType === 'image';

  if (msgType === 'text') {
    plain = typeof body?.text === 'string' ? body.text : typeof raw.body?.content === 'string' ? raw.body.content : '';
  } else if (msgType === 'post' && body) {
    const parsed = extractPostParts(body);
    plain = parsed.text;
    extraUrls.push(...parsed.urls);
    hasImage = hasImage || parsed.hasImage;
  } else if (msgType === 'interactive' && body) {
    const parsed = extractCardParts(body);
    plain = [...new Set(parsed.texts)].join('\n');
    extraUrls.push(...parsed.urls);
    hasImage = hasImage || parsed.hasImage;
  } else if (msgType === 'file' && body) {
    const fileName = typeof body.file_name === 'string' ? body.file_name.trim() : '';
    plain = fileName ? `[文件] ${fileName}` : '[文件]';
  } else if (msgType === 'image') {
    plain = '[图片]';
  } else if (msgType === 'merge_forward') {
    plain = '[合并转发消息]';
  } else {
    return undefined;
  }

  const combinedForUrls = [plain, ...extraUrls].join('\n');
  const { docRefs, externalUrls } = extractLinksFromText(combinedForUrls);
  const text = sanitizeFeishuText(plain);
  if (!text && !docRefs.length && !externalUrls.length) return undefined;

  const { speaker, isBot } = pseudonymizer.labelFor(raw.sender);
  const isoTime = new Date(timestampMs).toISOString();
  const day = new Date(timestampMs + 8 * 3_600_000).toISOString().slice(0, 10);

  return {
    id: raw.message_id.trim(),
    ...(raw.root_id ? { rootId: raw.root_id.trim() } : {}),
    ...(raw.parent_id ? { parentId: raw.parent_id.trim() } : {}),
    ...(raw.thread_id ? { threadId: raw.thread_id.trim() } : {}),
    timestampMs,
    isoTime,
    day,
    speaker,
    isBot,
    msgType,
    text,
    docRefs,
    externalUrls,
    hasImage,
  };
}
