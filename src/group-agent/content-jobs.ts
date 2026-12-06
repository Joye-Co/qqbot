/**
 * #334 第 3 项: the group Worker's content jobs for cloud groups, on their own Cron Triggers (worker.ts):
 * knowledge extraction (src/dashboard/cloud-knowledge.ts) and entry distillation with automatic publishing
 * (src/entries/cloud-distill.ts). #334 第 5 项 adds topic classification (src/topics/cloud-classify.ts) and picks
 * (src/entries/cloud-picks.ts, global like the bot's). Off unless CLOUD_CONTENT names the job. The groups are CLOUD_GROUPS (the same list
 * as the connector's) that are also in DASHBOARD_GROUPS. Model calls go the way of the review job (reviewModel:
 * runGroupRaw and the backup chain).
 */
import { d1Sql } from "../db/sql.js";
import { runCloudKnowledge, type CloudKnowledgeResult } from "../dashboard/cloud-knowledge.js";
import { runCloudEntries, type CloudEntriesResult } from "../entries/cloud-distill.js";
import { runCloudPicks, type CloudPicksResult } from "../entries/cloud-picks.js";
import { runCloudTopics, type CloudTopicsResult } from "../topics/cloud-classify.js";
import { groupList } from "./ingest.js";
import { contentNames, reviewModel, validZone, type ReviewJobEnv } from "./review-job.js";

export interface ContentJobEnv extends ReviewJobEnv {
  /**
   * Comma-separated jobs to run: "knowledge", "entries", "topics", "picks". "qa" is not a cron job: the review job reads it
   * (review-job.ts). "workspace" has its own cron (workspace-job.ts).
   * Anything else, or unset: nothing runs.
   */
  CLOUD_CONTENT?: string;
  /** Comma-separated cloud groups, the same value as the connector's CLOUD_GROUPS. Set in the dashboard. */
  CLOUD_GROUPS?: string;
  /** "off": entries are distilled but not published automatically (the bot's dashboard.entries.autoPublish false). */
  CLOUD_AUTO_PUBLISH?: string;
  /** Picks nominated per day, 1–20 (the bot's dashboard.entries.picksPerDay). Default 3. */
  CLOUD_PICKS_PER_DAY?: string;
}

export type ContentJob = "knowledge" | "entries" | "topics" | "picks";
/**
 * #334 第 5 项: topics every ten minutes (the bot checks every minute; most runs find nothing new and call no model);
 * picks hourly like the bot's check, at most one round per day.
 */
export const CONTENT_CRONS: Record<string, ContentJob> = { "0 */3 * * *": "knowledge", "30 */3 * * *": "entries", "*/10 * * * *": "topics", "15 * * * *": "picks" };
const JOBS: readonly ContentJob[] = ["knowledge", "entries", "topics", "picks"];

export function contentJobs(env: ContentJobEnv): Set<ContentJob> {
  return new Set([...contentNames(env)].filter((n): n is ContentJob => (JOBS as readonly string[]).includes(n)));
}

/** CLOUD_GROUPS ∩ DASHBOARD_GROUPS: only groups the dashboard keeps and the cloud owns. */
export function contentGroups(env: ContentJobEnv): number[] {
  const dashboard = new Set(groupList(env.DASHBOARD_GROUPS));
  return groupList(env.CLOUD_GROUPS).filter(g => dashboard.has(g));
}

type Log = (event: string, data: Record<string, unknown>) => void;
const defaultLog: Log = (event, data) => console.log(JSON.stringify({ event, ...data }));

type JobResult = CloudKnowledgeResult | CloudEntriesResult | CloudTopicsResult | CloudPicksResult;

/** One run of one named job with D1 bound. Throws what the job throws. */
async function execute(job: ContentJob, env: ContentJobEnv & { DB: NonNullable<ContentJobEnv["DB"]> }, log: Log, manual: boolean): Promise<JobResult> {
  // Topic classification takes the setting's DeepSeek V4.1 Flash part (#530, #960); the other jobs take the whole chain.
  const model = reviewModel(env, log, job === "topics" ? { classifier: true, kind: job } : { kind: job });
  const base = { sql: d1Sql(env.DB), groups: contentGroups(env), generate: model.generate };
  const days = Number(env.CLOUD_REVIEW_DAYS ?? 7);
  return job === "knowledge"
    ? await runCloudKnowledge({ ...base, ...(manual ? { force: true } : {}) })
    : job === "topics"
      ? await runCloudTopics({ ...base, days })
      : job === "picks"
        ? await runCloudPicks({ sql: base.sql, generate: base.generate, zone: validZone(env.REPORT_TIME_ZONE), perDay: Number(env.CLOUD_PICKS_PER_DAY ?? 3) })
        : await runCloudEntries({ ...base, zone: validZone(env.REPORT_TIME_ZONE), days, autoPublish: (env.CLOUD_AUTO_PUBLISH ?? "").trim().toLowerCase() !== "off" });
}

/** One scheduled run of one job. Logs counts and codes only. Throws nothing: the next trigger retries. */
export async function runContentJob(job: ContentJob, env: ContentJobEnv, log: Log = defaultLog): Promise<JobResult | undefined> {
  if (!contentJobs(env).has(job)) return undefined;
  if (!env.DB) { log("cloud_content_unavailable", { job, db: false }); return undefined; }
  try {
    const result = await execute(job, env as ContentJobEnv & { DB: NonNullable<ContentJobEnv["DB"]> }, log, false);
    log(`cloud_${job}`, { ...result });
    return result;
  } catch (error) {
    log("cloud_content_failed", { job, reason: error instanceof Error ? error.name : "error" });
    return undefined;
  }
}

/**
 * #851: the jobs behind the admin's run-now buttons. Topics have no button; "qa" and "workspace" are not jobs here.
 */
export const RUN_NOW_JOBS = ["entries", "picks", "knowledge"] as const;
export type RunNowJob = typeof RUN_NOW_JOBS[number];
export type RunNowResult = JobResult | { status: "skipped"; reason: "disabled" } | { status: "error"; reason: "d1_unavailable" | "failed" };

/**
 * One run started by an admin, with the cron's code, groups and model. The leases and the picks' daily guard are the
 * same as the cron's, so a run that meets a cron run answers "locked" or "already_today". Only the knowledge run skips
 * the failure backoff, as the bot's manual run does (its entry distill and picks do not).
 */
export async function runContentNow(job: RunNowJob, env: ContentJobEnv, log: Log = defaultLog): Promise<RunNowResult> {
  if (!contentJobs(env).has(job)) return { status: "skipped", reason: "disabled" };
  if (!env.DB) { log("cloud_content_unavailable", { job, db: false, manual: true }); return { status: "error", reason: "d1_unavailable" }; }
  try {
    const result = await execute(job, env as ContentJobEnv & { DB: NonNullable<ContentJobEnv["DB"]> }, log, true);
    log(`cloud_${job}`, { ...result, manual: true });
    return result;
  } catch (error) {
    log("cloud_content_failed", { job, manual: true, reason: error instanceof Error ? error.name : "error" });
    return { status: "error", reason: "failed" };
  }
}

/**
 * POST /content/run {"job": …}. Reached only through the dashboard Worker's GROUP_JOBS service binding: this Worker has
 * no workers.dev URL, preview URL or route (group-agent/wrangler.jsonc). The dashboard checks the admin session first.
 */
export async function handleContentRun(request: Request, env: ContentJobEnv, log: Log = defaultLog): Promise<Response> {
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  if (request.method !== "POST") return reply(404, { error: "not_found" });
  const text = await request.text();
  let job: unknown;
  try { job = text.length <= 256 ? (JSON.parse(text) as { job?: unknown })?.job : undefined; } catch { job = undefined; }
  if (!(RUN_NOW_JOBS as readonly unknown[]).includes(job)) return reply(400, { error: "invalid_job" });
  return reply(200, await runContentNow(job as RunNowJob, env, log));
}
