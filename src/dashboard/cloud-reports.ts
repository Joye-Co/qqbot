/**
 * #334 第 6 项: the daily and weekly report of one cloud group, built in the group Worker (src/group-agent/report-steps.ts)
 * for the staging report Workflow (reports/, REPORT_STEPS=cloud). One function per Workflow step, each returning the
 * step contract's outcome (reports/lib/machine.js), the way the bot's origin steps do (src/dashboard/report-workflow.ts).
 * The bot's generateGroupReport, reportSourceStatus and deliverTarget are the reference; the shared rules are
 * report-coverage-core.ts and digest-core.ts.
 *
 * Where things are (#541: raw rows only in R2, D1 only derived and redacted; #1154 added the raw copy in D1 group_messages):
 * - Coverage input: the raw rows of the group's R2 segments (cloud-groups/<group>/sessions/, read only) for filtering,
 *   and the desensitized, pseudonymized rows of D1 dashboard_messages for the text, as prepareReportCoverage does.
 *   #1172 第 2 步: the raw rows come from D1 group_messages instead once the group is whole there (readCloudRaw).
 * - Recommendation candidates: the reviewed public Q&A of the window in D1 (public_messages, public_turns).
 * - The coverage checkpoint (map/reduce summaries, call records) and the generated report before review: private R2
 *   objects under cloud-groups/<group>/reports/. They are model summaries of desensitized text, not reviewed yet.
 * - Run state and the send ledger: D1 0018 (ids, statuses, hashes; no text). The review decision: D1 0015, like any
 *   unit. Only a report the model review accepted (and no admin hid) is written to D1 public_reports.
 *
 * Delivery: one QQ text message through the routing object's /act (send_group_msg), which only sends to
 * CLOUD_GROUPS. A durable intent (sending) is written before the send and the receipt after it;
 * only a send the router proved did not happen (failed) is ever claimed again. Telegram is not sent from here.
 *
 * No config imports: the Worker bundles this file. Logs carry counts and codes only.
 */
import { readingLine } from '../link-digest/report-line.js';
import type { SqlDb, SqlValue } from '../db/sql.js';
import { bumpProjectionRevision } from '../db/projection-revision.js';
import type { DashMessage } from './store-types.js';
import type { PublicMessage, ReviewUnit } from './projection-core.js';
import { cleanPublicText, publicRisk } from './public-sanitizer.js';
import { POLICY, reviewHashAsync, runReviewWith, type Decision } from './review-core.js';
import { acquireReviewLease, d1ReviewStore, qaCodes, readCloudRaw, releaseReviewLease, type CloudReviewModel, type RawBucket, runCloudReview } from './cloud-projection.js';
import {
  REPORT_COVERAGE_POLICY, applyFinalDigestCall, checkpointOf, checkpointUsable, coverageReviewEvidenceOf, coverageSchemaStats, digest, prepareReportCoverageWith,
  spreadRecommendationCandidates, summarizeCoverageWith, validCoverageEvidence, validCoverageManifest, verifyPreparedCoverage,
  type CoverageCheckpoint, type CoverageEvidence, type CoverageManifest, type CoverageStore, type PreparedCoverage,
} from './report-coverage-core.js';
import { readNicknameMaps, type NicknameMaps } from './nicknames.js';
import { digestSystem, digestText, parseDigest, publicReportText, reportHeading, reportKey, validDigest, detailUrl, type PublicDigest, type PublicSite } from './digest-core.js';
import { ReportFailure, reportFailure, type ReportStage } from './report-failure.js';
import { addDays, dayIn, endOfDayIn, instantAt } from '../report-calendar.js';
import { cloudGroupPrefix } from '../sessions/r2-segments.js';
import { instanceId, interpretArchive, interpretCollect, interpretDeliver, interpretGenerate, interpretReview, type ReportStep, type StepOutcome } from '../../reports/lib/machine.js';

/** R2 as the report steps use it: conditional puts (null when the condition fails) and the etag / upload time on get. */
export interface ReportBucket extends RawBucket {
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer>; etag?: string; uploaded?: Date } | null>;
  put(key: string, value: Uint8Array, options?: { onlyIf?: { etagMatches: string } | Headers; customMetadata?: Record<string, string> }): Promise<{ etag?: string } | null | unknown>;
  delete(key: string): Promise<unknown>;
}

/** The routing object's answer to one send_group_msg. */
export interface ActResult { code: string; messageId?: string }
export type GroupSend = (groupId: number, text: string) => Promise<ActResult>;

export interface CloudReportOptions {
  sql: SqlDb;
  bucket: ReportBucket;
  /** The one cloud group the report covers and is posted to (the bot's reportGroupIds is config.groups[0] only). */
  group: number;
  /** The report calendar (REPORT_TIME_ZONE, the bot's dashboard.reportTimeZone). */
  zone: string;
  /** The public site for links (REPORT_SITE_URL). No current site: no links, like the bot without publicSiteUrl. */
  site: PublicSite;
  /** Collect, generate and review call the model; absent, those steps stop as disabled. */
  model?: CloudReviewModel;
  /** "publish": everything but the QQ send (deliver reports both channels as skip). "send": also posts to the group. */
  mode: 'publish' | 'send';
  send?: GroupSend;
  /** HH:mm on the report calendar the day after the window (the bot's reportSchedule().sendAt). */
  sendAt: string;
  now?: () => number;
  /** #1001: the model-review budget of one collect part (default 4 minutes). */
  reviewBudgetMs?: number;
  /** #944: after this long, a generate request starts no further model call and continues in the next Workflow step. */
  workMs?: number;
  log?: (event: string, data: Record<string, string | number | boolean>) => void;
}

const IN_CHUNK = 90;
const HEX24 = /^[0-9a-f]{24}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const LEASE_MS = 14 * 60_000;
// #1001: one review part. With the R2 reads and the D1 writes a request stays well under the 25-minute binding timeout.
const REVIEW_BUDGET_MS = 4 * 60_000;
// #944: a coverage call is at most 180 s and the digest 240 s, so a request that starts its last call before 10 min ends
// well inside the Workflow's 25 min service-binding timeout, and each request is short.
export const DEFAULT_WORK_MS = 10 * 60_000;
const CONTINUE: StepOutcome = { disposition: 'continue', runStatus: 'running', reason: 'generation_in_progress' };
/** #1040: digest outputs that fail its checks are asked again in the same request at most this many times. */
export const DIGEST_RETRIES = 2;
const PROGRESS_RETRY: StepOutcome = { disposition: 'continue', runStatus: 'running', reason: 'generation_retry_after_progress' };
const RECOVERED = 'operator_recovered';
const MODEL_KEY = 'group-worker-review-model';
const marks = (n: number) => Array(n).fill('?').join(', ');

export const REPORT_SQL = {
  run: 'SELECT window_key, kind, from_day, to_day, group_id, cutoff, report_id, status, reason, published FROM cloud_report_runs WHERE window_key = ?',
  startRun: `INSERT INTO cloud_report_runs (window_key, kind, from_day, to_day, group_id, cutoff, status, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'generating', ?)
    ON CONFLICT(window_key) DO NOTHING`,
  setRun: 'UPDATE cloud_report_runs SET status = ?, reason = ?, report_id = ?, updated_at = ? WHERE window_key = ?',
  published: 'UPDATE cloud_report_runs SET published = 1, updated_at = ? WHERE window_key = ? AND report_id = ?',
  reviewed: 'UPDATE cloud_report_runs SET status = ?, reason = ?, updated_at = ? WHERE window_key = ? AND report_id = ?',
  messages: 'SELECT id, t, role, speaker, text, group_id FROM dashboard_messages WHERE t >= ? AND t < ? ORDER BY t',
  overrides: (n: number) => `SELECT id, approved FROM review_overrides WHERE kind = ? AND id IN (${marks(n)})`,
  publicInWindow: 'SELECT id, t, role, speaker, text FROM public_messages WHERE t >= ? AND t <= ? ORDER BY t, id',
  publicById: (n: number) => `SELECT id, t, role, speaker, text FROM public_messages WHERE id IN (${marks(n)})`,
  groupsOf: (n: number) => `SELECT id, group_id FROM dashboard_messages WHERE id IN (${marks(n)})`,
  turns: (n: number) => `SELECT question_id, answer_id, linked_by, context_ids FROM public_turns WHERE question_id IN (${marks(n)})`,
  decision: 'SELECT hash, unit_id, decision FROM dashboard_review_decisions WHERE hash = ? AND decision IS NOT NULL',
  reportOverride: "SELECT approved FROM review_overrides WHERE kind = 'report' AND id = ?",
  publicReport: 'SELECT id FROM public_reports WHERE id = ?',
  putPublicReport: 'INSERT INTO public_reports (id, kind, date, body) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING',
  delivery: 'SELECT delivery_report_id AS report_id, delivery_id, delivery_payload_hash AS payload_hash, delivery_state AS state, delivery_attempts AS attempts, delivery_message_id AS message_id FROM cloud_report_runs WHERE window_key = ? AND delivery_state IS NOT NULL',
  intent: `UPDATE cloud_report_runs
    SET delivery_report_id = ?, delivery_id = ?, delivery_payload_hash = ?, delivery_state = 'sending', delivery_attempts = 1, delivery_message_id = NULL, delivery_reason = NULL, delivery_updated_at = ?
    WHERE window_key = ? AND delivery_state IS NULL`,
  reclaim: `UPDATE cloud_report_runs
    SET delivery_state = 'sending', delivery_attempts = delivery_attempts + 1, delivery_reason = NULL, delivery_updated_at = ?
    WHERE window_key = ? AND delivery_state = 'failed' AND delivery_report_id = ? AND delivery_payload_hash = ?`,
  settle: "UPDATE cloud_report_runs SET delivery_state = ?, delivery_message_id = ?, delivery_reason = ?, delivery_updated_at = ? WHERE window_key = ? AND delivery_state = 'sending'",
} as const;

const WINDOW_KEY = /^(daily-\d{4}-\d{2}-\d{2}|weekly-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2})$/;
/**
 * #944 operator recovery: reopens a window that failed before it had a report,
 * was never published and has no send ledger state, so nothing can have been posted from it. One statement, so
 * the checks and the change are atomic. Literal values are validated here so direct execution stays safe.
 * The next generate archives the window's coverage checkpoint and starts coverage afresh.
 */
export function recoverRunSql(windowKey: string, at: string): string {
  if (!WINDOW_KEY.test(windowKey) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(at)) throw new Error('invalid recovery input');
  return `UPDATE cloud_report_runs SET status = 'generating', reason = '${RECOVERED}', updated_at = '${at}' WHERE window_key = '${windowKey}' AND status = 'failed' AND report_id IS NULL AND published = 0 AND delivery_state IS NULL`;
}

async function inChunks<T>(ids: readonly string[], read: (chunk: string[]) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += IN_CHUNK) out.push(...await read(unique.slice(i, i + IN_CHUNK)));
  return out;
}
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const sha256Text = async (value: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))].map(b => b.toString(16).padStart(2, '0')).join('');

// ---------------------------------------------------------------- objects

/** Private objects of the report pipeline. Never listed by the bot (it lists sessions/ only). */
export const reportObjectKey = (group: number, name: string) => `${cloudGroupPrefix(group)}reports/${name}.json`;

async function getJson<T>(bucket: ReportBucket, key: string): Promise<T | undefined> {
  const object = await bucket.get(key);
  if (!object) return undefined;
  try { return JSON.parse(text(new Uint8Array(await object.arrayBuffer()))) as T; } catch { return undefined; }
}

/** Map and reduce calls with a settled result: what a generate request can have added to its checkpoint (#1040). */
const settledCalls = (m: CoverageManifest) => m.calls.filter(c => c.stage !== 'final' && (c.status === 'completed' || c.status === 'overflow')).length;

/** A started call's time limit is over this long ago, with no checkpoint write since: it cannot still be running. */
export const INTERRUPTED_GRACE_MS = 60_000;

/**
 * The coverage checkpoint as one R2 object. Writes are chained so they land in call order (the core calls save
 * without awaiting it inside the model callback); `flush` waits for them and rethrows the first failure, and so does
 * each save's own promise (the core awaits the one before a model call).
 *
 * #944: every write is conditional on the etag this store last saw (If-None-Match: * when there was no object), so a
 * request the Workflow gave up on cannot overwrite the checkpoint of the one that replaced it; the loser stops with
 * coverage_checkpoint_conflict before its next model call. `writtenAt` is the loaded object's upload time.
 */
export function r2CoverageStore(bucket: ReportBucket, group: number): CoverageStore & { flush(): Promise<void>; writtenAt?: number; manifest?: CoverageManifest; progressed(): boolean } {
  let chain: Promise<unknown> = Promise.resolve();
  let failure: unknown;
  let etag: string | undefined;
  const put = async (key: string, body: Uint8Array) => {
    const written = await bucket.put(key, body, { onlyIf: etag === undefined ? new Headers({ 'if-none-match': '*' }) : { etagMatches: etag } }) as { etag?: string } | null;
    if (!written) throw new ReportFailure('coverage_checkpoint_conflict', 'generation');
    etag = written.etag;
  };
  const store = {
    writtenAt: undefined as number | undefined,
    /** The manifest last saved (#1029: the generate logs count its schema failures, also when the step fails). */
    manifest: undefined as CoverageManifest | undefined,
    /** #1040: coverage calls settled (completed or overflowed) in the checkpoint this request started from. */
    settledAtLoad: 0,
    /** #1040: whether this request settled a coverage call it did not start with. */
    progressed: () => !!store.manifest && settledCalls(store.manifest) > store.settledAtLoad,
    async load(prepared: PreparedCoverage, modelKey: string) {
      const key = reportObjectKey(group, `coverage/${prepared.manifest.coverageId}`);
      const object = await bucket.get(key);
      if (!object) return undefined;
      etag = object.etag;
      store.writtenAt = object.uploaded?.getTime();
      let c: CoverageCheckpoint;
      try { c = JSON.parse(text(new Uint8Array(await object.arrayBuffer()))) as CoverageCheckpoint; } catch { throw new ReportFailure('coverage_checkpoint_hold', 'generation'); }
      if (checkpointUsable(c, prepared, modelKey) === 'ok') { store.settledAtLoad = settledCalls(c.manifest); return c; }
      // Another model configuration: kept for inspection, coverage restarts (the bot's #90 rule).
      await bucket.put(reportObjectKey(group, `coverage/${prepared.manifest.coverageId}.model-changed-${Date.now()}`), bytesOf(c));
      return undefined;
    },
    save(manifest: CoverageManifest, evidence: CoverageEvidence) {
      store.manifest = manifest;
      const body = bytesOf(checkpointOf(manifest, evidence));
      const key = reportObjectKey(group, `coverage/${manifest.coverageId}`);
      chain = chain.then(() => failure ? undefined : put(key, body)).catch(error => { failure ??= error; });
      return chain.then(() => { if (failure) throw failure; });
    },
    async flush() {
      await chain;
      if (failure) throw failure;
    },
  };
  return store;
}

async function readCheckpoint(bucket: ReportBucket, group: number, coverageId: string): Promise<{ manifest: CoverageManifest; evidence: CoverageEvidence } | undefined> {
  const c = await getJson<CoverageCheckpoint>(bucket, reportObjectKey(group, `coverage/${coverageId}`));
  const manifest = c && validCoverageManifest(c.manifest, coverageId), evidence = c && validCoverageEvidence(c.evidence, coverageId);
  return manifest && evidence ? { manifest, evidence } : undefined;
}

// ---------------------------------------------------------------- the report record (src/dashboard/reports.ts GroupReport)

export interface CloudReport {
  id: string; kind: 'daily' | 'weekly'; date: string; from: string; to: string; cutoff: string; timeZone?: string; content: string; digest: PublicDigest;
  sourceIds: string[]; sourceHash: string; coverageId: string; coverageManifestHash: string; coveragePolicy: typeof REPORT_COVERAGE_POLICY;
  provenance: 'sanitized-group-generation-v1'; generatedAt: string; generatedSummary: true; generationPolicy: string; hash: string;
}

function reportOk(r: CloudReport | undefined, id: string): r is CloudReport {
  if (!r || r.id !== id || !HEX64.test(r.id) || typeof r.content !== 'string' || !Array.isArray(r.sourceIds) || !r.sourceIds.every(s => HEX24.test(s))) return false;
  const { hash, ...body } = r;
  return digest(body) === hash;
}

// ---------------------------------------------------------------- inputs

interface Run { window_key: string; kind: string; from_day: string; to_day: string; group_id: number; cutoff: string | null; report_id: string | null; status: string; reason: string | null; published: number }

async function readRun(sql: SqlDb, key: string): Promise<Run | undefined> {
  return (await sql.prepare(REPORT_SQL.run).bind(key).first<Run>()) ?? undefined;
}

/** dashboard_messages of `group` from `lower` (inclusive) to `upper` (exclusive). */
async function storedMessages(sql: SqlDb, group: number, lower: string, upper: string): Promise<DashMessage[]> {
  return (await sql.prepare(REPORT_SQL.messages).bind(lower, upper).all<Record<string, SqlValue>>())
    .filter(r => Number(r.group_id) === group)
    .map(r => ({ id: String(r.id), t: String(r.t), role: r.role as DashMessage['role'], speaker: String(r.speaker), text: String(r.text), groupId: Number(r.group_id) }));
}

async function messageOverrides(sql: SqlDb, ids: readonly string[]): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  for (const r of await inChunks(ids, chunk => sql.prepare(REPORT_SQL.overrides(chunk.length)).bind('message', ...chunk).all<{ id: string; approved: number }>())) {
    out[`message:${r.id}`] = Number(r.approved) === 1;
  }
  return out;
}

const publicMessage = (r: Record<string, SqlValue>): PublicMessage | undefined => {
  const id = String(r.id), role = r.role, speaker = String(r.speaker), t = String(r.t), body = String(r.text);
  if (!HEX24.test(id) || (role !== 'user' && role !== 'bot')) return undefined;
  if (!Number.isFinite(Date.parse(t)) || publicRisk(body)) return undefined;
  return { id, t, role, speaker, text: cleanPublicText(body) };
};

/**
 * The reviewed public Q&A of `group` whose question, answer and context all fall on report days from..to and not after
 * `cutoff`: the bot's getPublicConversations qa units, read from the projection the cloud review job wrote.
 */
export async function reportCandidates(sql: SqlDb, group: number, from: string, to: string, zone: string, cutoff: string): Promise<ReviewUnit[]> {
  const lower = new Date(Date.parse(`${from}T00:00:00Z`) - 86_400_000).toISOString();
  const rows = (await sql.prepare(REPORT_SQL.publicInWindow).bind(lower, cutoff).all<Record<string, SqlValue>>()).map(publicMessage).filter((m): m is PublicMessage => !!m);
  const own = new Set((await inChunks(rows.map(m => m.id), chunk => sql.prepare(REPORT_SQL.groupsOf(chunk.length)).bind(...chunk).all<{ id: string; group_id: number | null }>()))
    .filter(r => Number(r.group_id) === group).map(r => String(r.id)));
  const visible = new Map(rows.filter(m => own.has(m.id)).map(m => [m.id, m]));
  const turns = await inChunks([...visible.keys()], chunk => sql.prepare(REPORT_SQL.turns(chunk.length)).bind(...chunk).all<Record<string, string>>());
  const contextIds = turns.flatMap(t => { try { const ids = JSON.parse(t.context_ids); return Array.isArray(ids) ? ids.map(String) : []; } catch { return []; } }).filter(id => !visible.has(id));
  const extra = new Map((await inChunks(contextIds, chunk => sql.prepare(REPORT_SQL.publicById(chunk.length)).bind(...chunk).all<Record<string, SqlValue>>()))
    .map(publicMessage).filter((m): m is PublicMessage => !!m).map(m => [m.id, m]));
  const inWindow = (m: PublicMessage) => { const d = dayIn(m.t, zone); return d >= from && d <= to && Date.parse(m.t) <= Date.parse(cutoff); };
  const units: { unit: ReviewUnit; t: string }[] = [];
  for (const turn of turns) {
    const question = visible.get(turn.question_id), answer = visible.get(turn.answer_id);
    if (!question || !answer || question.role !== 'user' || answer.role !== 'bot') continue;
    let ids: string[] = [];
    try { ids = JSON.parse(turn.context_ids); } catch { continue; }
    const context = ids.map(id => visible.get(id) ?? extra.get(id));
    if (context.some(m => !m)) continue;
    const messages = [question, answer], all = [...messages, ...(context as PublicMessage[])];
    if (!all.every(inWindow)) continue;
    units.push({ unit: { id: `qa:${question.id}`, kind: 'qa', messages, ...(context.length ? { context: context as PublicMessage[] } : {}) }, t: answer.t });
  }
  return units.sort((a, b) => b.t.localeCompare(a.t)).map(u => u.unit);
}

/** src/dashboard/reports.ts reportSourceStatus, without the coverage files: the sources and the digest still hold. */
export function cloudSourceStatus(report: CloudReport, pairs: ReviewUnit[], site: PublicSite, codeOf: (id: string) => string, zone: string, maps: NicknameMaps): 'valid' | 'invalid_schema' | 'sources_withdrawn' | 'source_changed_needs_migration' {
  const { hash, ...body } = report;
  if (digest(body) !== hash || publicRisk(report.content) || cleanPublicText(report.content) !== report.content) return 'invalid_schema';
  const sourceSet = new Set(report.sourceIds);
  const selected = pairs.filter(u => u.kind === 'qa' && u.messages.every(m => sourceSet.has(m.id)));
  if (selected.some(u => u.context?.some(m => !sourceSet.has(m.id)))) return 'sources_withdrawn';
  const messages = selected.flatMap(u => u.messages).sort((a, b) => a.id.localeCompare(b.id));
  if (messages.length !== sourceSet.size || messages.some(m => dayIn(m.t, zone) < report.from || dayIn(m.t, zone) > report.to)) return 'sources_withdrawn';
  if (digest(messages) !== report.sourceHash) return 'source_changed_needs_migration';
  if (!validDigest(report.digest, selected, report.content, site, codeOf, () => maps)) return 'invalid_schema';
  return 'valid';
}

/** Short codes for the candidates (D1 qa_codes, assigned like the public route), as a synchronous lookup. */
async function codeLookup(sql: SqlDb, units: ReviewUnit[]): Promise<(id: string) => string> {
  const codes = await qaCodes(sql, units.map(u => u.messages[0].id));
  return id => { const code = codes.get(id); if (!code) throw new Error('no qa code'); return code; };
}

// ---------------------------------------------------------------- the review lease

/** The review job's lease, tried once (#1001: no waiting inside a step request; the Workflow asks again). */
async function withLease<T>(opts: CloudReportOptions, work: () => Promise<T>): Promise<T | 'locked'> {
  const now = (opts.now ?? Date.now)();
  const owner = await acquireReviewLease(opts.sql, now, LEASE_MS);
  if (!owner) return 'locked';
  try { return await work(); } finally { await releaseReviewLease(opts.sql, owner); }
}

// ---------------------------------------------------------------- steps

/**
 * The source review of the window: the cloud review job forced to review now (the bot's reviewReportSources).
 *
 * #1001: one short part per request. The lease is tried once; held (the minute review job is running) or a review
 * budget that ran out answers continue, and the Workflow sleeps and asks again in a new step (reports/lib/machine.js
 * inParts). The decisions of finished batches are saved per batch, so the next part only reviews the rest. Waiting for
 * the lease inside the request (up to 10 minutes) plus a 10-minute review made one attempt 10–25 minutes, past the
 * service binding's timeout.
 * Only the window's store days and today are rebuilt, not every CLOUD_REVIEW_DAYS day: each cloud message is one R2
 * object, and the minute job keeps the older days current.
 */
async function collect(kind: 'daily' | 'weekly', from: string, to: string, opts: CloudReportOptions): Promise<StepOutcome> {
  if (!opts.model) return interpretCollect({ status: 'disabled' });
  const now = opts.now ?? Date.now;
  // Enough store days to rebuild the whole window (store days are the Melbourne calendar, one more on each side).
  const today = dayIn(now(), opts.zone);
  const span = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 2;
  const result = await runCloudReview({
    sql: opts.sql, bucket: opts.bucket, groups: [opts.group], days: span, zone: opts.zone, now,
    review: opts.model, reportWindow: { from, to }, budgetMs: opts.reviewBudgetMs ?? REVIEW_BUDGET_MS, ...(opts.log ? { log: opts.log } : {}),
  });
  if (result.status === 'locked') return part('source_review_locked');
  if (result.status === 'not_configured') return interpretCollect({ status: 'disabled' });
  const review = result.review ?? 'error';
  // partial: the budget ran out; error: a batch failed (the model), retried in the next part; running: another writer.
  if (review === 'partial' || review === 'error' || review === 'running') return part(`source_review_${review}`);
  return interpretCollect({ status: review });
}

/** #1001: this part is done, the step is not; the Workflow runs the next part as a new step. */
const part = (reason: string): StepOutcome => ({ disposition: 'continue', runStatus: 'running', reason });

async function generate(kind: 'daily' | 'weekly', from: string, to: string, opts: CloudReportOptions): Promise<StepOutcome> {
  const { sql, bucket, group, zone } = opts;
  const now = opts.now ?? Date.now;
  const key = reportKey({ kind, from, to });
  let run = await readRun(sql, key);
  if (run && run.group_id !== group) return interpretGenerate({ failure: { retryable: false } });
  if (run?.report_id) {
    const report = await getJson<CloudReport>(bucket, reportObjectKey(group, run.report_id));
    return reportOk(report, run.report_id) ? interpretGenerate({ reportId: run.report_id, digest: true }) : interpretGenerate({ failure: { retryable: false } });
  }
  if (run && ['no_group_context', 'no_public_sources', 'no_recommendations'].includes(run.status)) return interpretGenerate({ reportId: null });
  // A deterministic failure holds the window, like the bot's generation_failed attempt without explicit recovery.
  if (run?.status === 'failed') return interpretGenerate({ failure: { retryable: false } });
  if (!opts.model) return interpretGenerate({ failure: { retryable: false } });
  const model = opts.model;
  const at = () => new Date(now()).toISOString();
  const setRun = (status: string, reason: string | null, reportId: string | null) => sql.prepare(REPORT_SQL.setRun).bind(status, reason, reportId, at(), key).run();
  const began = now();
  const shouldYield = () => now() - began >= (opts.workMs ?? DEFAULT_WORK_MS);
  let stage: ReportStage = 'generation';
  let store: ReturnType<typeof r2CoverageStore> | undefined;
  try {
    if (!run) {
      // The cutoff is fixed at the first attempt; a retry rebuilds the same coverage id and resumes its checkpoint.
      const today = dayIn(now(), zone);
      const cutoff = today === to ? new Date(now()).toISOString() : endOfDayIn(to, zone);
      await sql.prepare(REPORT_SQL.startRun).bind(key, kind, from, to, group, cutoff, at()).run();
      run = await readRun(sql, key);
      if (!run) throw new Error('report run unavailable');
    }
    const cutoff = run.cutoff ?? endOfDayIn(to, zone);
    const zoneField = { timeZone: zone };
    const generationKey = digest({ key, supersedes: null });
    // Raw rows for filtering (R2, read only) and desensitized rows for the text (D1), one store day either side.
    // #1172 第 2 步: D1 group_messages when the group is whole there, otherwise R2 (cloud-projection.ts readCloudRaw).
    const { entries, idOf } = await readCloudRaw(bucket, [group], addDays(from, -1), addDays(to, 1), { sql, reader: 'report', ...(opts.log ? { log: opts.log } : {}) });
    const lower = new Date(Date.parse(`${from}T00:00:00Z`) - 2 * 86_400_000).toISOString();
    const upper = new Date(Date.parse(`${to}T00:00:00Z`) + 2 * 86_400_000).toISOString();
    const stored = await storedMessages(sql, group, lower, upper);
    const prepare = async () => prepareReportCoverageWith(idOf, {
      kind, from, to, cutoff, entries, stored, groups: [group], overrides: await messageOverrides(sql, entries.map(idOf)), now: new Date(now()), generationKey, timeZone: zone,
    });
    const prepared = await prepare();
    // #952: rows D1 has for this window but the raw segments lack. The group Worker writes the raw segment before the
    // D1 row, so these are rows the origin copied into D1 before the group moved to the cloud. Coverage reads raw rows
    // only and would leave them out without a trace; hold rather than publish a summary of part of the window.
    const rawIds = new Set(entries.map(idOf));
    const missing = stored.filter(m => { const day = dayIn(m.t, zone); return day >= from && day <= to && Date.parse(m.t) <= Date.parse(cutoff) && !rawIds.has(m.id); }).length;
    if (missing) {
      opts.log?.('cloud_report_raw_incomplete', { kind, missing });
      throw new ReportFailure('coverage_raw_incomplete', 'generation');
    }
    stage = 'source_validation';
    const candidates = await reportCandidates(sql, group, from, to, zone, cutoff);
    const selected = spreadRecommendationCandidates(candidates);
    stage = 'generation';
    if (!prepared.messages.length) { await setRun('no_group_context', null, null); return interpretGenerate({ reportId: null }); }
    if (!selected.length) { await setRun('no_public_sources', null, null); return interpretGenerate({ reportId: null }); }
    if (run.status === 'generating' && run.reason === RECOVERED) {
      // An operator reopened this window (recoverRunSql): keep the held checkpoint for inspection, start coverage afresh
      // with its own call budget and deadline. The marker is cleared only after the old checkpoint is out of the way.
      const checkpointKey = reportObjectKey(group, `coverage/${prepared.manifest.coverageId}`);
      const held = await bucket.get(checkpointKey);
      if (held) {
        await bucket.put(reportObjectKey(group, `coverage/${prepared.manifest.coverageId}.recovered-${now()}`), new Uint8Array(await held.arrayBuffer()));
        await bucket.delete(checkpointKey);
      }
      await setRun('generating', null, null);
      opts.log?.('cloud_report_recovered', { kind, archived: !!held });
    }
    const coverageStore = store = r2CoverageStore(bucket, group);
    const generator = async (system: string, prompt: string, timeout: number, onModel?: (m: { provider: string; id: string }) => void) => {
      const output = await model.generate(system, prompt, timeout);
      onModel?.({ ...model.model });
      return output;
    };
    const coverage = await summarizeCoverageWith(prepared, generator, coverageStore, {
      modelKey: () => MODEL_KEY,
      // #944: a request the Workflow gave up on leaves its call started. Once that call's limit and the grace have
      // passed with no checkpoint write since, it cannot still be running: settled as interrupted, then resumed.
      interrupted: invocation => coverageStore.writtenAt !== undefined && now() >= coverageStore.writtenAt + invocation.timeoutMs + INTERRUPTED_GRACE_MS,
      shouldYield,
    });
    if (shouldYield()) { await coverageStore.flush(); return CONTINUE; }
    const system = digestSystem(kind, from, to, zone), prompt = JSON.stringify({ coverageSummary: coverage.summary, recommendationCandidates: selected });
    applyFinalDigestCall(coverage.manifest, system, prompt, selected.map(u => u.messages[0].id), undefined, candidates.length);
    await store.save(coverage.manifest, coverage.evidence);
    stage = 'digest';
    // #1574: the digest's Q&A slug is the pseudonymized question, from the nickname tables the public page reads.
    const [codeOf, maps] = await Promise.all([codeLookup(sql, selected), readNicknameMaps(sql)]);
    let structured: ReturnType<typeof parseDigest>;
    // #1040: a digest the model got wrong (schema, prose, an unknown or repeated source, too long) is asked again in this
    // request, at most DIGEST_RETRIES more times, like the coverage schema retries (#1029). On staging the digest over a
    // week's 13-part summary failed three times before the fourth went through, each a Workflow retry with backoff.
    for (let attempt = 0; ; attempt++) {
      const generated = await generator(system, prompt, kind === 'weekly' ? 240_000 : 180_000);
      applyFinalDigestCall(coverage.manifest, system, prompt, selected.map(u => u.messages[0].id), generated, candidates.length);
      await store.save(coverage.manifest, coverage.evidence);
      await store.flush();
      try {
        // Entry links (#220) are not resolved here: items link to the Q&A page.
        structured = parseDigest(generated, selected, opts.site, codeOf, () => maps);
        break;
      } catch (error) {
        const failure = reportFailure(error, 'digest');
        if (!failure.retryable || !failure.code.startsWith('digest_') || attempt >= DIGEST_RETRIES || shouldYield()) throw error;
        opts.log?.('cloud_report_digest_retry', { kind, code: failure.code, attempt: attempt + 1 });
      }
    }
    if (!structured) { await setRun('no_recommendations', null, null); return interpretGenerate({ reportId: null }); }
    const chosen = selected.filter(u => structured.items.some(i => i.sourceId === u.messages[0].id));
    const referenced = new Set(chosen.flatMap(u => [...u.messages, ...(u.context ?? [])].map(m => m.id)));
    const complete = candidates.filter(u => u.messages.every(m => referenced.has(m.id)));
    const messages = [...new Map(complete.flatMap(u => u.messages).map(m => [m.id, m])).values()].sort((a, b) => a.id.localeCompare(b.id));
    const content = digestText(structured);
    const manifest = coverage.manifest;
    const body = {
      id: digest({ kind, from, to, cutoff, ...zoneField, content, sourceHash: digest(messages), coverageId: manifest.coverageId, coverageManifestHash: manifest.manifestHash, supersedes: undefined }),
      kind, date: to, from, to, cutoff, ...zoneField, content, digest: structured, sourceIds: messages.map(m => m.id), sourceHash: digest(messages),
      coverageId: manifest.coverageId, coverageManifestHash: manifest.manifestHash, coveragePolicy: REPORT_COVERAGE_POLICY as typeof REPORT_COVERAGE_POLICY,
      provenance: 'sanitized-group-generation-v1' as const, generatedAt: at(), generatedSummary: true as const, generationPolicy: POLICY,
    };
    const report: CloudReport = { ...body, hash: digest(body) };
    // Sources must not have moved while the model ran (the bot's last check before writing reports/<id>.json).
    stage = 'source_validation';
    const current = await reportCandidates(sql, group, from, to, zone, cutoff);
    const again = await prepare();
    if (!verifyPreparedCoverage(again, manifest) || cloudSourceStatus(report, current, opts.site, codeOf, zone, maps) !== 'valid') throw new Error('report sources changed during generation');
    await bucket.put(reportObjectKey(group, report.id), bytesOf(report));
    await setRun('review_pending', null, report.id);
    opts.log?.('cloud_report_generated', { kind, sources: report.sourceIds.length, chunks: manifest.chunks.length, overflow: manifest.calls.filter(c => c.status === 'overflow').length,
      // #1040: how much of the budget a window used, to see whether weeks come close to it.
      calls: manifest.execution?.usedCalls ?? 0, maxCalls: manifest.execution?.maxCalls ?? 0, compressions: manifest.execution?.compressions ?? 0,
      minutes: manifest.execution ? Math.round((now() - manifest.execution.startedAt) / 60_000) : 0, ...coverageSchemaStats(manifest) });
    return interpretGenerate({ reportId: report.id, digest: true });
  } catch (error) {
    // Checkpoint writes still queued land before the response; a failed one (another writer) outranks a yield.
    const unsaved = await store?.flush().then(() => undefined, (e: unknown) => e);
    const yielded = error instanceof ReportFailure && error.code === 'coverage_step_yield';
    if (yielded && !unsaved) return CONTINUE;
    const failure = reportFailure(yielded ? unsaved : error, stage);
    // #1029: schema failures and extra key names (fixed vocabulary, never values) of the checkpoint this request last saved.
    // #1040: a retryable failure after this request settled coverage calls continues in the next part, which has its own
    // retries; only a request that got nowhere spends one of this part's. A week runs for hours in tens of parts, and
    // each part's last call failing would otherwise use up its three retries. Calls, compressions and the deadline
    // still bound everything; a failure that is not retryable still settles the window.
    const progressed = failure.retryable && !unsaved && !!store?.progressed();
    opts.log?.('cloud_report_generation_failed', { code: failure.code, retryable: failure.retryable, progressed, ...(store?.manifest ? coverageSchemaStats(store.manifest) : {}) });
    if (!failure.retryable) await setRun('failed', failure.code, null);
    if (progressed) return PROGRESS_RETRY;
    return interpretGenerate({ failure: { retryable: failure.retryable } });
  }
}

/** The report, still valid against today's sources, as the reviewer sees it; or why not. */
async function reportUnitOf(kind: 'daily' | 'weekly', from: string, to: string, opts: CloudReportOptions): Promise<{ report: CloudReport; unit: ReviewUnit } | { reason: string }> {
  const run = await readRun(opts.sql, reportKey({ kind, from, to }));
  if (!run?.report_id || run.group_id !== opts.group) return { reason: 'report_state_unavailable' };
  const report = await getJson<CloudReport>(opts.bucket, reportObjectKey(opts.group, run.report_id));
  if (!reportOk(report, run.report_id)) return { reason: 'report_state_unavailable' };
  const pairs = await reportCandidates(opts.sql, opts.group, from, to, opts.zone, report.cutoff);
  const [codeOf, maps] = await Promise.all([codeLookup(opts.sql, pairs), readNicknameMaps(opts.sql)]);
  const status = cloudSourceStatus(report, pairs, opts.site, codeOf, opts.zone, maps);
  if (status !== 'valid') return { reason: status };
  const checkpoint = await readCheckpoint(opts.bucket, opts.group, report.coverageId);
  const coverageEvidence = checkpoint && coverageReviewEvidenceOf(report.coverageId, checkpoint.manifest, checkpoint.evidence);
  if (!checkpoint || !coverageEvidence || checkpoint.manifest.manifestHash !== report.coverageManifestHash) return { reason: 'coverage_unavailable' };
  const ids = new Set(report.sourceIds);
  const messages = pairs.filter(u => u.kind === 'qa' && u.messages.every(m => ids.has(m.id))).flatMap(u => u.messages).sort((a, b) => a.id.localeCompare(b.id));
  return { report, unit: { id: `report:${report.id}`, kind: 'report', targetId: report.id, messages, summary: { content: report.content, kind: report.kind, from: report.from, to: report.to, coverageEvidence } } };
}

async function hiddenReport(sql: SqlDb, id: string): Promise<boolean> {
  const row = await sql.prepare(REPORT_SQL.reportOverride).bind(id).first<{ approved: number }>();
  return !!row && Number(row.approved) === 0;
}
async function decisionOf(sql: SqlDb, unit: ReviewUnit): Promise<Decision['decision'] | undefined> {
  const row = await sql.prepare(REPORT_SQL.decision).bind(await reviewHashAsync(unit)).first<{ unit_id: string; decision: string }>();
  return row && row.unit_id === unit.id ? row.decision as Decision['decision'] : undefined;
}

/** #952: the review's outcome in the run table, with the bot's report status names (src/dashboard/reports.ts). */
async function recordReview(opts: CloudReportOptions, key: string, reportId: string, status: string, reason: string | null) {
  await opts.sql.prepare(REPORT_SQL.reviewed).bind(status, reason, new Date((opts.now ?? Date.now)()).toISOString(), key, reportId).run();
}
const REVIEW_STATUS: Record<Decision['decision'], string> = { accept: 'review_accepted', reject: 'review_rejected', uncertain: 'review_uncertain' };

async function review(kind: 'daily' | 'weekly', from: string, to: string, opts: CloudReportOptions): Promise<StepOutcome> {
  if (!opts.model) return interpretReview({ status: 'disabled' });
  const model = opts.model;
  const key = reportKey({ kind, from, to });
  const found = await reportUnitOf(kind, from, to, opts);
  if ('reason' in found) {
    const run = await readRun(opts.sql, key);
    if (run?.report_id && run.group_id === opts.group) await recordReview(opts, key, run.report_id, 'not_public', found.reason);
    return interpretReview({ status: 'ok', public: false, reason: found.reason });
  }
  if (await hiddenReport(opts.sql, found.report.id)) {
    await recordReview(opts, key, found.report.id, 'not_public', 'report_not_public');
    return interpretReview({ status: 'ok', public: false, reason: 'report_not_public' });
  }
  let status = 'ok';
  if (!await decisionOf(opts.sql, found.unit)) {
    const result = await withLease(opts, () => runReviewWith(d1ReviewStore(opts.sql), {
      enabled: true, units: () => [found.unit], hash: reviewHashAsync, generate: model.generate, model: model.model, onlyReport: found.report.id, budgetMs: REVIEW_BUDGET_MS,
    }));
    status = result === 'locked' ? 'locked' : String(result.status);
  }
  const decision = await decisionOf(opts.sql, found.unit);
  // #1001: the lease is held, or the one model call failed: the next part tries again.
  if (!decision) {
    const again = status === 'ok' ? 'error' : status;
    return ['locked', 'error', 'partial', 'running'].includes(again) ? part(`report_review_${again}`) : interpretReview({ status: again });
  }
  await recordReview(opts, key, found.report.id, REVIEW_STATUS[decision], decision === 'accept' ? null : 'report_not_public');
  return interpretReview({ status: 'ok', public: decision === 'accept', ...(decision === 'accept' ? {} : { reason: 'report_not_public' }) });
}

/** Writes an accepted report to public_reports, the row the projection copy would write (src/dashboard/projection-copy.ts). */
async function archive(kind: 'daily' | 'weekly', from: string, to: string, opts: CloudReportOptions): Promise<StepOutcome> {
  const now = opts.now ?? Date.now;
  const sendAt = instantAt(addDays(to, 1), opts.sendAt, opts.zone);
  const found = await reportUnitOf(kind, from, to, opts);
  if (!('reason' in found) && !await hiddenReport(opts.sql, found.report.id) && await decisionOf(opts.sql, found.unit) === 'accept') {
    const r = found.report, key = reportKey(r), url = detailUrl('reports', key, opts.site);
    const body: Record<string, unknown> = { id: r.id, kind: r.kind, date: r.date, from: r.from, to: r.to, content: r.content, publicId: key, sourceIds: r.sourceIds, generatedSummary: true, digest: r.digest };
    if (url) body.detailUrl = url;
    const at = new Date(now()).toISOString();
    await opts.sql.batch([
      opts.sql.prepare(REPORT_SQL.putPublicReport).bind(r.id, r.kind, r.date, JSON.stringify(body)),
      opts.sql.prepare(REPORT_SQL.published).bind(at, key, r.id),
      bumpProjectionRevision(opts.sql, 'reports', at),
    ]);
  }
  // Not public any more: deliver finds no public row and stops as not_public.
  return interpretArchive({ due: now() >= Date.parse(sendAt), sendAt });
}

async function deliver(kind: 'daily' | 'weekly', from: string, to: string, opts: CloudReportOptions): Promise<StepOutcome> {
  const { sql } = opts, now = opts.now ?? Date.now, at = () => new Date(now()).toISOString();
  const key = reportKey({ kind, from, to });
  const run = await readRun(sql, key);
  const report = run?.report_id ? await getJson<CloudReport>(opts.bucket, reportObjectKey(opts.group, run.report_id)) : undefined;
  if (!run?.report_id || !reportOk(report, run.report_id) || run.group_id !== opts.group) return interpretDeliver({ channels: { qq: 'hold', telegram: 'skip' } });
  if (!await sql.prepare(REPORT_SQL.publicReport).bind(report.id).first() || await hiddenReport(sql, report.id)) return interpretDeliver({ notPublic: true });
  if (opts.mode !== 'send' || !opts.send) return interpretDeliver({ channels: { qq: 'skip', telegram: 'skip' } });
  // #1333: the daily report (not the weekly one, the home page or the search page) names what the group had the bot read.
  const reading = kind === 'daily' ? await readingLine(sql, String(opts.group), to) : undefined;
  const message = `${reportHeading(report)}\n${publicReportText(report, opts.site)}${reading ? `\n\n${reading}` : ''}`;
  const payloadHash = await sha256Text(message), deliveryId = `report:${report.id}:qq:v1`;
  let owned = (await sql.prepare(REPORT_SQL.intent).bind(report.id, deliveryId, payloadHash, at(), key).run()).changes === 1;
  if (!owned) {
    const row = await sql.prepare(REPORT_SQL.delivery).bind(key).first<{ report_id: string; payload_hash: string; state: string }>();
    if (row?.state === 'sent' && row.report_id === report.id && row.payload_hash === payloadHash) return interpretDeliver({ channels: { qq: 'sent', telegram: 'skip' } });
    // sending / unknown / another report or text: may already be in the group. Never sent again automatically.
    if (row?.state !== 'failed' || row.report_id !== report.id || row.payload_hash !== payloadHash) return interpretDeliver({ channels: { qq: 'unknown', telegram: 'skip' } });
    owned = (await sql.prepare(REPORT_SQL.reclaim).bind(at(), key, report.id, payloadHash).run()).changes === 1;
    if (!owned) return interpretDeliver({ channels: { qq: 'unknown', telegram: 'skip' } });
  }
  let result: ActResult;
  try { result = await opts.send(opts.group, message); } catch { result = { code: 'UNKNOWN' }; }
  const state = result.code === 'OK' && result.messageId ? 'sent' : ['REJECTED', 'NOT_CONNECTED', 'REFUSED'].includes(result.code) ? 'failed' : 'unknown';
  const reason = state === 'sent' ? null : /^[A-Z_]{1,40}$/.test(result.code) ? result.code.toLowerCase() : 'unknown';
  await sql.prepare(REPORT_SQL.settle).bind(state, state === 'sent' ? String(result.messageId) : null, reason, at(), key).run();
  opts.log?.('cloud_report_delivery', { kind, state });
  return interpretDeliver({ channels: { qq: state, telegram: 'skip' } });
}

/** One step of the report Workflow for the cloud group. Throws only for an invalid window. */
export async function runCloudReportStep(step: ReportStep, kind: 'daily' | 'weekly', from: string, to: string, opts: CloudReportOptions): Promise<StepOutcome> {
  instanceId(kind, from, to);
  if (step === 'collect') return collect(kind, from, to, opts);
  if (step === 'generate') return generate(kind, from, to, opts);
  if (step === 'review') return review(kind, from, to, opts);
  if (step === 'archive') return archive(kind, from, to, opts);
  return deliver(kind, from, to, opts);
}
