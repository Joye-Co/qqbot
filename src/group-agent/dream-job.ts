/**
 * #1718: Nightly/weekly persona dreaming Cron and internal run/rollback endpoint on the group Worker.
 * Runs at 35 19 * * * UTC (03:35 Beijing Time) when PERSONA_DREAM=on, calling Gemini 4 Hydrogen on Google AI Studio
 * (`hydrogen`) at `xhigh` thinking, Hydrogen's top level, with official DeepSeek (`ds41`) as backup.
 */
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { d1Sql } from "../db/sql.js";
import { DEEPSEEK_OFFICIAL_PROVIDER, DEEPSEEK_V41_MODEL } from "../deepseek-official.js";
import { GOOGLE_AI_STUDIO_PROVIDER, GEMINI4_HYDROGEN_MODEL } from "../google-ai-studio.js";
import { runDreamCycle, type DreamCycleOptions } from "../dream/engine.js";
import { listDreamPersonaVersions, readDreamRunPersonas, rollbackDreamPersona } from "../dream/store.js";
import type { GroupSecretName } from "./catalog.js";
import { groupList } from "./ingest.js";
import { runGroupRaw } from "./loop.js";
import { traceExporterFor, type TraceEnv } from "../observability/exporter.js";
import { defaultStream, type GroupAgentEnv } from "./object.js";
import { initialPolicy } from "../queue-policy.js";

/** Daily at 19:35 UTC = 03:35 Beijing Time, after 16:05 UTC SEAL_CRON has sealed & backfilled the day's messages. */
export const DREAM_CRON = "35 19 * * *";
export const DREAM_RUN_PATH = "/dream/run";
/** Cron runs outside the 90 s interactive chat queue: allow up to 5 minutes per xhigh pass. */
const DREAM_BUDGET_MS = 300_000;

export interface DreamJobEnv extends Pick<GroupAgentEnv, "DB" | GroupSecretName>, TraceEnv {
  CLOUD_GROUPS?: string;
  PERSONA_DREAM?: string;
}

const ON = /^(1|true|on|yes)$/i;
export const personaDreamOn = (env: { PERSONA_DREAM?: string }): boolean => ON.test(env.PERSONA_DREAM ?? "");

type Log = (event: string, data: Record<string, unknown>) => void;
const defaultLog: Log = (event, data) => console.log(JSON.stringify({ event, ...data }));

export function dreamGenerator(env: DreamJobEnv, log: Log = defaultLog, streamFn: StreamFn = defaultStream) {
  const traces = traceExporterFor(env, "qqbot-group-agent", log);
  const secrets = {
    get(name: GroupSecretName) {
      const v = env[name];
      return typeof v === "string" && v.length > 0 ? v : undefined;
    },
  };
  return async ({ system, user }: { system: string; user: string }): Promise<{ text: string; model: string }> => {
    const started = Date.now();
    const res = await runGroupRaw(
      {
        system,
        user,
        selected: { provider: GOOGLE_AI_STUDIO_PROVIDER, id: GEMINI4_HYDROGEN_MODEL },
        backup: [{ provider: DEEPSEEK_OFFICIAL_PROVIDER, id: DEEPSEEK_V41_MODEL }],
        reasoning: "xhigh",
        trace: { kind: "dream" },
      },
      {
        ...(traces ? { traces } : {}),
        secrets,
        streamFn,
        policy: { ...initialPolicy, totalMs: DREAM_BUDGET_MS },
        remaining: () => Math.max(0, DREAM_BUDGET_MS - (Date.now() - started)),
        log,
      },
    );
    if (!res.text) throw new Error(`dream generation failed: ${res.failure ?? "empty"}`);
    return { text: res.text, model: `${res.provider}/${res.model}` };
  };
}

/** Scheduled nightly run. Never throws. */
export async function runDreamJob(env: DreamJobEnv, log: Log = defaultLog, streamFn?: StreamFn): Promise<void> {
  if (!personaDreamOn(env)) return;
  if (!env.DB) { log("persona_dream_unavailable", { db: false }); return; }
  try {
    await runDreamCycle({
      sql: d1Sql(env.DB),
      groups: groupList(env.CLOUD_GROUPS),
      generate: dreamGenerator(env, log, streamFn),
      log,
    });
  } catch (error) {
    log("persona_dream_failed", { reason: error instanceof Error ? error.name : "Error" });
  }
}

const safeInt = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) ? v : undefined);

/**
 * POST /dream/run through internal service binding: manual trigger, rollback (`versionId` restores what that run wrote,
 * `runId` what it replaced), or read the persona history (`versions` pages newest first without text; `run` returns one
 * dream_runs row with the persona before and after it).
 */
export async function handleDreamRun(request: Request, env: DreamJobEnv, streamFn?: StreamFn): Promise<Response> {
  if (request.method !== "POST") return Response.json({ error: "not_found" }, { status: 404 });
  if (!env.DB) return Response.json({ error: "db_unbound" }, { status: 503 });
  let body: Record<string, unknown> = {};
  try { body = (await request.json()) as Record<string, unknown>; } catch { return Response.json({ error: "bad_json" }, { status: 400 }); }

  const sql = d1Sql(env.DB);
  if (body.action === "rollback") {
    const runId = safeInt(body.runId);
    const versionId = safeInt(body.versionId);
    const rolled = await rollbackDreamPersona(sql, { ...(runId !== undefined ? { runId } : {}), ...(versionId !== undefined ? { versionId } : {}) });
    return Response.json(rolled, { status: rolled.ok ? 200 : 404 });
  }
  if (body.action === "versions") {
    const limit = safeInt(body.limit);
    const beforeId = safeInt(body.beforeId);
    const versions = await listDreamPersonaVersions(sql, { ...(limit !== undefined ? { limit } : {}), ...(beforeId !== undefined ? { beforeId } : {}) });
    return Response.json({ ok: true, versions });
  }
  if (body.action === "run") {
    const runId = safeInt(body.runId);
    const run = runId === undefined ? undefined : await readDreamRunPersonas(sql, runId);
    return run ? Response.json({ ok: true, run }) : Response.json({ ok: false, error: "not_found" }, { status: 404 });
  }

  const DAY = /^\d{4}-\d{2}-\d{2}$/;
  const options: DreamCycleOptions = {
    kind: body.kind === "weekly" || body.kind === "bootstrap" ? body.kind : "manual",
    ...(typeof body.fromDay === "string" && DAY.test(body.fromDay) ? { fromDay: body.fromDay } : {}),
    ...(typeof body.toDay === "string" && DAY.test(body.toDay) ? { toDay: body.toDay } : {}),
    force: body.force === true,
    skipBlogSync: body.skipBlogSync === true,
  };
  try {
    const result = await runDreamCycle({
      sql,
      groups: groupList(env.CLOUD_GROUPS),
      generate: dreamGenerator(env, defaultLog, streamFn),
      log: defaultLog,
    }, options);
    return Response.json({ ok: true, ...result });
  } catch (error) {
    return Response.json({ ok: false, error: error instanceof Error ? error.message.slice(0, 200) : "failed" }, { status: 500 });
  }
}
