/**
 * Maintainer alerts from the group Worker (#890, #1019).
 * Same webhook JSON and the same URL/header rules as scheduler/lib/alert.js and reports/lib/alert.js:
 * `ALERT_WEBHOOK_URL` (https only), optional `ALERT_WEBHOOK_HEADER` + `ALERT_WEBHOOK_HEADER_VALUE`,
 * or `ALERT_WEBHOOK_TOKEN` alone (`Authorization: Bearer`). All Worker secrets.
 * A complete custom header wins and is sent unchanged.
 * Without a webhook it is only a log line. Fixed text only: never the question, an answer, a key,
 * an address, a QQ number or a group number. Credential alerts (#890) are one per kind per 30 minutes, in
 * memory, so an evicted object may alert again. Ingest and mention alerts (#1019) use this same POST;
 * their cooldown lives in D1.
 */

export const ALERT_SOURCE = "group-agent";
export const ALERT_TYPE = "group_model_authentication";
export const INGEST_STREAK_TYPE = "group_ingest_streak";
export const MENTION_SILENCE_TYPE = "group_mention_silence";
export const DELIVERY_FAILURE_TYPE = "group_delivery_failure";
export const DELIVERY_RECOVERED_TYPE = "group_delivery_recovered";
/** Waits before the 1st and 2nd retry of a 5xx webhook answer (callers opt in with `retries`). */
export const ALERT_RETRY_BACKOFF_MS = [1_000, 3_000];
/** Same as ALERT_COOLDOWN_MS in src/provider-alert.ts. */
export const ALERT_COOLDOWN_MS = 30 * 60_000;
const ALERT_TIMEOUT_MS = 10_000;
const PROVIDER = /^[a-z0-9][a-z0-9-]{0,39}$/;

export type CredentialAlert = "authentication" | "authentication_unanswered";

export interface AlertEnv {
  ENVIRONMENT?: string;
  ALERT_WEBHOOK_URL?: string;
  ALERT_WEBHOOK_HEADER?: string;
  ALERT_WEBHOOK_HEADER_VALUE?: string;
  ALERT_WEBHOOK_TOKEN?: string;
}

function environmentOf(env: AlertEnv): string {
  const raw = env.ENVIRONMENT;
  return typeof raw === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(raw) ? raw : "unspecified";
}

export function alertText(kind: CredentialAlert, provider: string, environment = "staging"): string {
  const name = PROVIDER.test(provider) ? provider : "model";
  const outcome = kind === "authentication" ? "备用模型已作答" : "备用模型也未能作答";
  return `[qqbot ${environment}] 群 Worker 模型凭据不可用（${name}），${outcome}。请检查群 Worker 的模型密钥。`;
}

export function alertPayload(kind: CredentialAlert, provider: string, env: AlertEnv, now: number) {
  return alertBody(ALERT_TYPE, alertText(kind, provider, environmentOf(env)), env, now);
}

/** The shared webhook body (#890, #1019). `detail` is fixed text the caller already checked. */
export function alertBody(type: string, detail: string, env: AlertEnv, now: number) {
  return { type, env: environmentOf(env), ts: new Date(now).toISOString(), detail, source: ALERT_SOURCE };
}

/** Consecutive ingest failures. `count` is the streak, never an id. */
export function ingestStreakDetail(env: AlertEnv, count: number): string {
  const n = Number.isInteger(count) && count >= 1 && count <= 10_000 ? String(count) : "多";
  return `[qqbot ${environmentOf(env)}] 云上群的消息存档已连续失败 ${n} 次。请查看群 Worker 日志中的 group_ingest_failed。`;
}

/** #1463: answers generated but not confirmed sent. Counts and a percentage only, never a group or a turn. */
export function deliveryFailureDetail(env: AlertEnv, bad: number, total: number, minutes: number): string {
  const n = (v: number) => (Number.isInteger(v) && v >= 0 && v <= 1_000_000 ? String(v) : "多");
  return `[qqbot ${environmentOf(env)}] 群回答发送失败偏多：最近 ${n(minutes)} 分钟 ${n(total)} 条回答里有 ${n(bad)} 条没有确认发出。请查看群 Worker 日志中的 group_delivery 和 connector 连接状态。`;
}

/** #1463: the failure rate is back under the threshold. Counts only. */
export function deliveryRecoveredDetail(env: AlertEnv, bad: number, total: number, minutes: number): string {
  const n = (v: number) => (Number.isInteger(v) && v >= 0 && v <= 1_000_000 ? String(v) : "多");
  return `[qqbot ${environmentOf(env)}] 群回答发送已恢复：最近 ${n(minutes)} 分钟 ${n(total)} 条回答里有 ${n(bad)} 条没有确认发出，低于告警线。`;
}

/** An @ accepted by the group object with no settlement for this many minutes. */
export function mentionSilenceDetail(env: AlertEnv, minutes: number): string {
  const n = Number.isInteger(minutes) && minutes >= 1 && minutes <= 24 * 60 ? String(minutes) : "10";
  return `[qqbot ${environmentOf(env)}] 有人 @ 了夹夹，${n} 分钟内没有 group_turn_result。请查看群 Worker 日志。`;
}

/**
 * POST one alert. True when it was sent or nothing is configured; false when a configured webhook failed.
 * Logs the rule and a reason code only. Never throws.
 */
export async function deliverAlert(env: AlertEnv, type: string, detail: string, rule: string, deps: AlertDeps, now: number): Promise<boolean> {
  const log = deps.log ?? (() => {});
  const target = webhookTarget(env);
  if (!target.configured) { log("alert_logged", { reason: "webhook_not_configured", rule }); return true; }
  if (!target.ok) { log("alert_unsent", { reason: target.reason, rule }); return false; }
  const auth = authHeader(env);
  if (!auth.ok) { log("alert_unsent", { reason: auth.reason, rule }); return false; }
  const maxRetries = Math.max(0, Math.min(ALERT_RETRY_BACKOFF_MS.length, Math.floor(deps.retries ?? 0)));
  for (let attempt = 0; ; attempt++) {
    let status: number;
    try {
      const response = await (deps.fetch ?? fetch)(target.href, {
        method: "POST",
        headers: auth.headers,
        body: JSON.stringify(alertBody(type, detail, env, now)),
        redirect: "manual",
        signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
      });
      status = response.status;
    } catch (error) {
      log("alert_unsent", { reason: String((error as { name?: unknown })?.name || "Error"), rule });
      return false;
    }
    if (status >= 300 && status < 400) { log("alert_unsent", { reason: "webhook_redirect", status, rule }); return false; }
    if (status >= 200 && status < 300) break;
    // Only a 5xx is worth another try, a bounded number of times; a 4xx will not get better.
    if (status >= 500 && attempt < maxRetries) {
      log("alert_retry", { status, attempt: attempt + 1, rule });
      await (deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))))(ALERT_RETRY_BACKOFF_MS[attempt]!);
      continue;
    }
    log("alert_unsent", { reason: "webhook_status", status, rule });
    return false;
  }
  log("alert_sent", { rule });
  return true;
}

function webhookTarget(env: AlertEnv): { configured: false } | { configured: true; ok: false; reason: string } | { configured: true; ok: true; href: string } {
  const raw = typeof env.ALERT_WEBHOOK_URL === "string" ? env.ALERT_WEBHOOK_URL.trim() : "";
  if (!raw) return { configured: false };
  let url: URL;
  try { url = new URL(raw); } catch { return { configured: true, ok: false, reason: "webhook_url_rejected" }; }
  if (url.protocol !== "https:" || url.username || url.password) return { configured: true, ok: false, reason: "webhook_url_rejected" };
  return { configured: true, ok: true, href: url.href };
}

function authHeader(env: AlertEnv): { ok: true; headers: Record<string, string> } | { ok: false; reason: string } {
  const name = env.ALERT_WEBHOOK_HEADER;
  const value = env.ALERT_WEBHOOK_HEADER_VALUE;
  const hasName = typeof name === "string" && name.length > 0;
  const hasValue = typeof value === "string" && value.length > 0;
  // A complete custom pair is sent unchanged and wins over ALERT_WEBHOOK_TOKEN.
  if (hasName || hasValue) {
    if (!hasName || !hasValue || !/^[\x21-\x7e]+$/.test(name!) || name!.includes(":") || /[\r\n]/.test(value!)) return { ok: false, reason: "auth_rejected" };
    return { ok: true, headers: { "content-type": "application/json", [name!]: value! } };
  }
  const token = typeof env.ALERT_WEBHOOK_TOKEN === "string" ? env.ALERT_WEBHOOK_TOKEN.trim() : "";
  if (token === "") return { ok: true, headers: { "content-type": "application/json" } };
  if (/[\r\n]/.test(token)) return { ok: false, reason: "auth_rejected" };
  const authorization = /^bearer /i.test(token) ? token : `Bearer ${token}`;
  return { ok: true, headers: { "content-type": "application/json", Authorization: authorization } };
}

export interface AlertDeps {
  fetch?: typeof fetch;
  now?: () => number;
  log?: (event: string, data: Record<string, unknown>) => void;
  /** Extra POSTs after a 5xx answer, at most ALERT_RETRY_BACKOFF_MS.length. Default 0. */
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
}

export class GroupAlerts {
  private readonly last = new Map<CredentialAlert, number>();

  constructor(private readonly env: AlertEnv, private readonly deps: AlertDeps = {}) {}

  /**
   * One credential failure of `provider`. `answered`: a backup still answered. True when sent, rate-limited
   * or nothing is configured; false when a configured webhook failed. Never throws.
   */
  async credential(provider: string, answered: boolean): Promise<boolean> {
    const kind: CredentialAlert = answered ? "authentication" : "authentication_unanswered";
    const now = this.deps.now?.() ?? Date.now();
    const previous = this.last.get(kind);
    if (previous !== undefined && now - previous < ALERT_COOLDOWN_MS) return true;
    this.last.set(kind, now);
    const payload = alertPayload(kind, provider, this.env, now);
    return deliverAlert(this.env, payload.type, payload.detail, kind, this.deps, now);
  }
}
