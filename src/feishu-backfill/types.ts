import type { EntryType } from '../entries/entry-rules.js';

export type FeishuDocKind = 'docx' | 'wiki' | 'docs' | 'sheet' | 'bitable' | 'slides' | 'file';

export interface FeishuSender {
  id?: string;
  id_type?: string;
  sender_type?: 'user' | 'app' | 'anonymous' | 'unknown' | string;
}

/** Standard Feishu IM v1 message payload (from `im.v1.message.list` or JSONL export). */
export interface FeishuRawMessage {
  message_id: string;
  root_id?: string;
  parent_id?: string;
  thread_id?: string;
  msg_type?: string;
  create_time?: string | number;
  deleted?: boolean;
  updated?: boolean;
  sender?: FeishuSender;
  body?: { content?: unknown };
  mentions?: Array<{ key?: string; name?: string; id?: string }>;
}

export interface FeishuDocRef {
  kind: FeishuDocKind;
  token: string;
  url: string;
}

export interface NormalizedMessage {
  id: string;
  rootId?: string;
  parentId?: string;
  threadId?: string;
  timestampMs: number;
  isoTime: string;
  day: string;
  speaker: string;
  isBot: boolean;
  msgType: string;
  text: string;
  docRefs: FeishuDocRef[];
  externalUrls: string[];
  hasImage: boolean;
}

export interface DiscussionCluster {
  id: string;
  kind: 'thread' | 'reply_chain' | 'time_window';
  startMs: number;
  endMs: number;
  day: string;
  messages: NormalizedMessage[];
  docTokens: string[];
  linkUrls: string[];
  signalScore: number;
  signalReasons: string[];
}

export interface FetchedDoc {
  token: string;
  kind: FeishuDocKind;
  status: 'ok' | 'permission_denied' | 'unsupported' | 'error';
  title?: string;
  content?: string;
  truncated?: boolean;
  reason?: string;
  fetchedAt: string;
}

export interface FetchedLink {
  normalizedUrl: string;
  status: 'ok' | 'blocked' | 'error';
  title?: string;
  excerpt?: string;
  reason?: string;
  fetchedAt: string;
}

export interface BackfillEntry {
  id: string;
  title: string;
  conclusion: string;
  points: string[];
  type: EntryType;
  asOf: string;
  mayExpire: boolean;
  sourceClusterIds: string[];
  sourceMessageIds: string[];
  sourceDocTokens: string[];
  sourceUrls: string[];
  createdAt: string;
  updatedAt: string;
}

export interface BackfillStats {
  rawMessages: number;
  normalizedMessages: number;
  totalClusters: number;
  keptClusters: number;
  filteredClusters: number;
  docsDiscovered: number;
  docsFetched: number;
  docsPermissionDenied: number;
  docsUnsupported: number;
  docsFailed: number;
  linksDiscovered: number;
  linksFetched: number;
  linksBlocked: number;
  linksFailed: number;
  llmCalls: number;
  batchesCompleted: number;
  batchesFailed: number;
  entriesCreated: number;
  entriesUpdated: number;
  clustersSkippedByModel: number;
}

export interface BackfillCheckpoint {
  version: 1;
  chatHash: string;
  days: number;
  windowStartMs: number;
  windowEndMs: number;
  completedSlices: string[];
  speakerHashes: Record<string, string>;
  nextSpeakerSeq: number;
  messagesById: Record<string, NormalizedMessage>;
  fetchedThreadIds: string[];
  docs: Record<string, FetchedDoc>;
  links: Record<string, FetchedLink>;
  processedClusterIds: string[];
  entries: BackfillEntry[];
  stats: BackfillStats;
  updatedAt: string;
}

export interface ListMessagesParams {
  chatId: string;
  startTimeSec: number;
  endTimeSec: number;
  pageSize: number;
  pageToken?: string;
}

export interface ListMessagesPage {
  items: FeishuRawMessage[];
  hasMore: boolean;
  pageToken?: string;
}

export interface BackfillAdapter {
  listMessages(params: ListMessagesParams): Promise<ListMessagesPage>;
  listThreadMessages?(params: { threadId: string; pageSize: number; pageToken?: string }): Promise<ListMessagesPage>;
  fetchDoc?(ref: FeishuDocRef): Promise<Omit<FetchedDoc, 'fetchedAt'>>;
  fetchLink?(normalizedUrl: string): Promise<Omit<FetchedLink, 'fetchedAt'>>;
  generate?: (system: string, prompt: string, timeoutMs: number) => Promise<string>;
}

export interface BackfillOptions {
  chatId: string;
  outDir: string;
  days?: number;
  sliceDays?: number;
  nowMs?: number;
  dryRun?: boolean;
  fetchResourcesInDryRun?: boolean;
  minSignalScore?: number;
  maxMessages?: number;
  maxThreadFetches?: number;
  maxDocs?: number;
  maxLinks?: number;
  maxDocChars?: number;
  maxLinkChars?: number;
  maxLlmCalls?: number;
  batchSize?: number;
  topKExisting?: number;
  budgetMs?: number;
  llmTimeoutMs?: number;
  salt?: string;
  log?: (event: string, data: Record<string, string | number | boolean>) => void;
}

export interface BackfillResult {
  status: 'dry_run' | 'completed' | 'budget_exhausted' | 'partial_failed';
  chatHash: string;
  outDir: string;
  checkpointPath: string;
  entriesPath: string;
  markdownPath: string;
  estimatedLlmBatches: number;
  remainingClusters: number;
  stats: BackfillStats;
}
