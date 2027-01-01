import { createHash } from 'node:crypto';
import type { DiscussionCluster, NormalizedMessage } from './types.js';

export interface ClusterOptions {
  /** Max silence gap between standalone messages before starting a new cluster. */
  windowGapMs?: number;
  maxMessagesPerCluster?: number;
  maxClusterBytes?: number;
  minSignalScore?: number;
}

const DEFAULT_GAP_MS = 15 * 60_000;
const DEFAULT_MAX_MESSAGES = 30;
const DEFAULT_MAX_BYTES = 24_000;
const DEFAULT_MIN_SIGNAL = 2;

const LOW_SIGNAL_RE = /^(?:收到|好的|好哒|ok|okay|yes|no|嗯+|哦+|哈+|嘿+|谢谢|感谢|辛苦了?|赞|\+1|1|顶|牛|厉害|明白|了解|知道了|没问题|可以|行|加油|早安?|晚安|来了|在吗|test|测试|\[(?:图片|文件|表情)\]|\p{Emoji_Presentation}+|[.,!?~，。！？～\s])+$/iu;
const TECHNICAL_CUE_RE = /```|Error:|Exception|TypeError|HTTP\s*[45]\d\d|SQL|API|SDK|CLI|PR\s*#\d+|Issue\s*#\d+|docker|sqlite|redis|nginx|caddy|webhook|token|oauth|mcp|agent|prompt|cache|latency|timeout|报错|排查|踩坑|方案|架构|结论|总结|配置|接口|权限|部署|性能|文档|复盘|如何|怎么|为什么/i;

function isSubstantiveMessage(m: NormalizedMessage): boolean {
  if (m.docRefs.length > 0 || m.externalUrls.length > 0) return true;
  const trimmed = m.text.trim();
  if (!trimmed || LOW_SIGNAL_RE.test(trimmed)) return false;
  return [...trimmed].length >= 8;
}

function clusterIdOf(kind: DiscussionCluster['kind'], seed: string): string {
  return `${kind.slice(0, 2)}_${createHash('sha256').update(seed).digest('hex').slice(0, 12)}`;
}

function splitByBudget(messages: NormalizedMessage[], maxMessages: number, maxBytes: number): NormalizedMessage[][] {
  const out: NormalizedMessage[][] = [];
  let cur: NormalizedMessage[] = [];
  let curBytes = 0;
  for (const m of messages) {
    const bytes = Buffer.byteLength(m.text, 'utf8') + 128;
    if (cur.length && (cur.length >= maxMessages || curBytes + bytes > maxBytes)) {
      out.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(m);
    curBytes += bytes;
  }
  if (cur.length) out.push(cur);
  return out;
}

export function scoreCluster(kind: DiscussionCluster['kind'], messages: NormalizedMessage[]): { score: number; reasons: string[] } {
  const substantive = messages.filter(isSubstantiveMessage);
  const humanSubstantive = substantive.filter((m) => !m.isBot);
  const docCount = new Set(messages.flatMap((m) => m.docRefs.map((d) => d.token))).size;
  const linkCount = new Set(messages.flatMap((m) => m.externalUrls)).size;
  const speakers = new Set(substantive.map((m) => m.speaker));
  const totalChars = substantive.reduce((sum, m) => sum + [...m.text].length, 0);
  const combined = substantive.map((m) => m.text).join('\n');

  let score = 0;
  const reasons: string[] = [];

  if (docCount > 0) { score += 3; reasons.push('feishu_doc'); }
  if (linkCount > 0) { score += 2; reasons.push('external_link'); }
  if (speakers.size >= 2 && substantive.length >= 3) { score += 3; reasons.push('multi_turn'); }
  else if ((kind === 'thread' || kind === 'reply_chain') && substantive.length >= 2) { score += 2; reasons.push('threaded_reply'); }
  if (totalChars >= 160 && humanSubstantive.length >= 1) { score += 2; reasons.push('detailed_text'); }
  else if (totalChars >= 50 && TECHNICAL_CUE_RE.test(combined)) { score += 2; reasons.push('technical_cue'); }
  if (TECHNICAL_CUE_RE.test(combined) && substantive.length >= 2) { score += 1; reasons.push('domain_terms'); }

  // Pure bot broadcasts without human discussion or docs/links are typically noisy alerts.
  if (humanSubstantive.length === 0 && docCount === 0 && linkCount === 0) {
    return { score: 0, reasons: ['bot_only_noise'] };
  }

  return { score, reasons };
}

/**
 * Group normalized Feishu messages into topic clusters (thread -> reply chain -> time window),
 * apply deterministic noise pre-filtering, and order kept clusters newest-first for recent-first distillation.
 */
export function buildClusters(
  messages: readonly NormalizedMessage[],
  opts: ClusterOptions = {},
): { kept: DiscussionCluster[]; filtered: DiscussionCluster[] } {
  const windowGapMs = opts.windowGapMs ?? DEFAULT_GAP_MS;
  const maxMessages = opts.maxMessagesPerCluster ?? DEFAULT_MAX_MESSAGES;
  const maxBytes = opts.maxClusterBytes ?? DEFAULT_MAX_BYTES;
  const minSignalScore = opts.minSignalScore ?? DEFAULT_MIN_SIGNAL;

  const sorted = [...messages].sort((a, b) => a.timestampMs - b.timestampMs || a.id.localeCompare(b.id));
  const byId = new Map(sorted.map((m) => [m.id, m]));

  // Union-find over thread_id / root_id / parent_id relations so multi-hop reply chains stay together.
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let cur = id;
    while (parent.has(cur) && parent.get(cur) !== cur) cur = parent.get(cur)!;
    let p = id;
    while (parent.has(p) && parent.get(p) !== cur) {
      const next = parent.get(p)!;
      parent.set(p, cur);
      p = next;
    }
    return cur;
  };
  const unite = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  const threadAnchor = new Map<string, string>();
  const linkedIds = new Set<string>();
  for (const m of sorted) {
    parent.set(m.id, m.id);
    if (m.threadId) {
      const anchor = threadAnchor.get(m.threadId);
      if (anchor) unite(anchor, m.id);
      else threadAnchor.set(m.threadId, m.id);
      linkedIds.add(m.id);
    }
  }
  for (const m of sorted) {
    if (m.rootId && byId.has(m.rootId)) {
      unite(m.rootId, m.id);
      linkedIds.add(m.rootId);
      linkedIds.add(m.id);
    }
    if (m.parentId && byId.has(m.parentId)) {
      unite(m.parentId, m.id);
      linkedIds.add(m.parentId);
      linkedIds.add(m.id);
    }
  }

  const grouped = new Map<string, NormalizedMessage[]>();
  const standalone: NormalizedMessage[] = [];
  for (const m of sorted) {
    if (linkedIds.has(m.id)) {
      const root = find(m.id);
      const list = grouped.get(root) ?? [];
      list.push(m);
      grouped.set(root, list);
    } else {
      standalone.push(m);
    }
  }

  const rawGroups: Array<{ kind: DiscussionCluster['kind']; messages: NormalizedMessage[] }> = [];
  for (const list of grouped.values()) {
    const kind: DiscussionCluster['kind'] = list.some((m) => m.threadId) ? 'thread' : 'reply_chain';
    for (const part of splitByBudget(list, maxMessages, maxBytes)) {
      rawGroups.push({ kind, messages: part });
    }
  }

  // Time-window grouping for standalone messages.
  let win: NormalizedMessage[] = [];
  for (const m of standalone) {
    if (win.length && m.timestampMs - win[win.length - 1]!.timestampMs > windowGapMs) {
      for (const part of splitByBudget(win, maxMessages, maxBytes)) rawGroups.push({ kind: 'time_window', messages: part });
      win = [];
    }
    win.push(m);
  }
  if (win.length) {
    for (const part of splitByBudget(win, maxMessages, maxBytes)) rawGroups.push({ kind: 'time_window', messages: part });
  }

  const kept: DiscussionCluster[] = [];
  const filtered: DiscussionCluster[] = [];
  for (const group of rawGroups) {
    const msgs = group.messages;
    const { score, reasons } = scoreCluster(group.kind, msgs);
    const docTokens = [...new Set(msgs.flatMap((m) => m.docRefs.map((d) => d.token)))].sort();
    const linkUrls = [...new Set(msgs.flatMap((m) => m.externalUrls))].sort();
    const cluster: DiscussionCluster = {
      id: clusterIdOf(group.kind, msgs.map((m) => m.id).join('|')),
      kind: group.kind,
      startMs: msgs[0]!.timestampMs,
      endMs: msgs[msgs.length - 1]!.timestampMs,
      day: msgs[msgs.length - 1]!.day,
      messages: msgs,
      docTokens,
      linkUrls,
      signalScore: score,
      signalReasons: reasons,
    };
    if (score >= minSignalScore) kept.push(cluster);
    else filtered.push(cluster);
  }

  // Newest first: recent discussions carry higher freshness and take priority under a call budget.
  kept.sort((a, b) => b.endMs - a.endMs || a.id.localeCompare(b.id));
  filtered.sort((a, b) => b.endMs - a.endMs || a.id.localeCompare(b.id));
  return { kept, filtered };
}
