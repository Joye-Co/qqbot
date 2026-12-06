/**
 * #334 step 2: the group Worker's Cron Trigger runs the cloud review job (src/dashboard/cloud-projection.ts).
 * Off unless CLOUD_REVIEW is "on" (model review too) or "build" (projection only, no model calls).
 * The model goes through the same path as the group's /raw calls (runGroupRaw: catalog and backup chain).
 * #334 第 5 项: when CLOUD_CONTENT also names "qa", the same run syncs the web agent's search corpus (public_qa) for the
 * cloud groups' public Q&A.
 */
import { traceExporterFor } from "../observability/exporter.js";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { d1Sql } from "../db/sql.js";
import { DEFAULT_WINDOW_DAYS, runCloudReview, type CloudReviewModel, type CloudReviewResult, type RawBucket } from "../dashboard/cloud-projection.js";
import { groupList } from "./ingest.js";
import { runGroupRaw } from "./loop.js";
import { defaultStream, envSecrets, type GroupAgentEnv } from "./object.js";
import { classifierModels, effectiveModelSetting, settingModels } from "../model-settings.js";

export interface ReviewJobEnv extends GroupAgentEnv {
  /** "on": build the projection and run the model review. "build": build only. Anything else: the job does nothing. */
  CLOUD_REVIEW?: string;
  /** Store-calendar days rebuilt per run (default 7, at most 31). */
  CLOUD_REVIEW_DAYS?: string;
  /** Review slots follow this calendar; the staging bot's dashboard.reportTimeZone (default Asia/Shanghai). */
  REPORT_TIME_ZONE?: string;
  /** Comma-separated content jobs (content-jobs.ts). "qa" makes this job sync public_qa too. */
  CLOUD_CONTENT?: string;
}

/** The names listed in CLOUD_CONTENT, trimmed and lower-cased. */
export function contentNames(env: { CLOUD_CONTENT?: string }): Set<string> {
  return new Set((env.CLOUD_CONTENT ?? "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean));
}

const DEFAULT_ZONE = "Asia/Shanghai";

export type ReviewJobMode = "off" | "build" | "on";
export function reviewJobMode(env: ReviewJobEnv): ReviewJobMode {
  const value = (env.CLOUD_REVIEW ?? "").trim().toLowerCase();
  return value === "on" ? "on" : value === "build" ? "build" : "off";
}

export function validZone(zone: string | undefined): string {
  if (!zone) return DEFAULT_ZONE;
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return zone; } catch { return DEFAULT_ZONE; }
}

/**
 * The model call for review batches: one runGroupRaw per batch, no tools.
 * The models are the environment's default model and its backup chain from the admin page (#960), read once per job
 * run from D1. With `classifier`, only the setting's DeepSeek V4.1 Flash part is tried and an answer from any other
 * model is refused: the topic classifier stays on that model.
 */
/**
 * `kind` names the job on each call's trace; the traces go out through traceExporterFor(env),
 * which the Worker's handlers flush (worker.ts).
 */
export function reviewModel(env: ReviewJobEnv, log?: (event: string, data: Record<string, unknown>) => void, options: { classifier?: boolean; kind?: string } = {}, stream: StreamFn = defaultStream): CloudReviewModel {
  const traces = traceExporterFor(env, "qqbot-group-agent", log);
  const model = { provider: "", id: "" };
  let chosen: Promise<{ primary: { provider: string; id: string }; backup: { provider: string; id: string }[] }> | undefined;
  const models = () => chosen ??= effectiveModelSetting(env.DB ? d1Sql(env.DB) : undefined, log).then(s => options.classifier ? classifierModels(s) : settingModels(s));
  return {
    model,
    /**
     * #944: the call ends at `timeout`. runGroupRaw does not stop a running attempt, so the provider stream gets the
     * abort signal and the call itself gives up at the limit (a late answer is dropped). A timeout is "timeout" and a
     * provider failure keeps its kind, so report generation can retry them (src/dashboard/report-failure.ts).
     */
    async generate(system, prompt, timeout) {
      const deadline = Date.now() + timeout;
      const controller = new AbortController();
      const signal = controller.signal;
      const timer = setTimeout(() => controller.abort(), Math.max(1, timeout));
      const { primary, backup } = await models();
      const run = runGroupRaw({ system, user: prompt, selected: primary, backup, trace: { kind: options.kind ?? "review" } }, {
        ...(traces ? { traces } : {}),
        secrets: envSecrets(env),
        streamFn: (m, context, options) => stream(m, context, { ...options, signal: options?.signal ? AbortSignal.any([options.signal, signal]) : signal }),
        signal,
        remaining: () => deadline - Date.now(),
        log,
      });
      run.catch(() => {});
      let result: Awaited<typeof run>;
      try {
        result = await Promise.race([run, new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true }))]);
      } finally { clearTimeout(timer); }
      if (signal.aborted || Date.now() >= deadline) throw new Error("timeout");
      if (!result.text || result.failure) throw Object.assign(new Error("review model failed"), result.failure ? { category: result.failure } : {});
      if (options.classifier && ![primary, ...backup].some(m => m.provider === result.provider && m.id === result.model)) throw new Error("pinned model changed");
      model.provider = result.provider;
      model.id = result.model;
      return result.text;
    },
  };
}

/** One scheduled run. Logs counts only. Throws nothing: a failed run is retried by the next minute's trigger. */
export async function runReviewJob(env: ReviewJobEnv, log: (event: string, data: Record<string, unknown>) => void = (event, data) => console.log(JSON.stringify({ event, ...data }))): Promise<CloudReviewResult | undefined> {
  const mode = reviewJobMode(env);
  if (mode === "off") return undefined;
  if (!env.DB || !env.SESSION_BUCKET) { log("cloud_review_unavailable", { db: !!env.DB, bucket: !!env.SESSION_BUCKET }); return undefined; }
  try {
    return await runCloudReview({
      sql: d1Sql(env.DB),
      bucket: env.SESSION_BUCKET as unknown as RawBucket,
      groups: groupList(env.DASHBOARD_GROUPS),
      days: Number(env.CLOUD_REVIEW_DAYS ?? DEFAULT_WINDOW_DAYS),
      zone: validZone(env.REPORT_TIME_ZONE),
      ...(mode === "on" ? { review: reviewModel(env, log, { kind: "review" }) } : {}),
      ...(contentNames(env).has("qa") ? { qa: true } : {}),
      log,
    });
  } catch (error) {
    log("cloud_review_failed", { reason: error instanceof Error ? error.name : "error" });
    return undefined;
  }
}
