/**
 * Sends model-call traces to the OpenTelemetry Collector on the VPS and feedback scores to the self-hosted
 * Langfuse. Nothing here can change an answer: every send is started after the answer or
 * product is out, never throws, retries three times and then logs one line. `waitUntil` (when the host gives one)
 * or `flush()` keeps the requests running after the response.
 */
import { callSpans, rootSpanIdFor, scoreIdFor, traceIdFor, type CallTrace } from "./llm-trace.js";
import { otlpLogs, otlpTraces, type LogRecord } from "./otlp.js";
import { signedPut, type S3Target } from "./s3.js";

export interface TraceEnv {
  /** The Collector's base URL, e.g. https://<host>/otlp; traces go to `<OTLP_ENDPOINT>/v1/traces`. */
  OTLP_ENDPOINT?: string;
  /** This environment's Collector token. */
  OTLP_TOKEN?: string;
  /** Langfuse itself, only for feedback scores (scores do not go through OTLP). */
  LANGFUSE_BASE_URL?: string;
  LANGFUSE_PUBLIC_KEY?: string;
  LANGFUSE_SECRET_KEY?: string;
  /** production, staging or dev. Falls back to ENVIRONMENT, then the Worker's own default. */
  TRACE_ENVIRONMENT?: string;
  ENVIRONMENT?: string;
  /** "off" stops traces and scores (rollback). */
  TRACE_EXPORT?: string;
  /** The deployed commit, when the deploy sets it. */
  GIT_COMMIT?: string;
  CF_VERSION_METADATA?: { id?: string; tag?: string };
  /** The group message archive's image store on the VPS (MinIO, write-only key): https://media.<host>. */
  ARCHIVE_S3_ENDPOINT?: string;
  ARCHIVE_S3_ACCESS_KEY?: string;
  ARCHIVE_S3_SECRET_KEY?: string;
}

export interface TraceConfig {
  endpoint: string;
  token: string;
  environment: string;
  service: string;
  release?: string;
  /** Langfuse's public API: feedback scores and image media. */
  scores?: { baseUrl: string; authorization: string };
  /** Archive images (bucket qqbot-archive). */
  archive?: S3Target;
}

type Log = (event: string, data: Record<string, unknown>) => void;

const OFF = /^(0|off|false|no)$/i;
const SHA = /^[0-9a-f]{40}$/i;
const trimmed = (value: string | undefined) => value?.trim() || undefined;

/** The release a trace is tagged with: the deployed commit when known, else the deployment's version tag or id. */
export function releaseOf(env: Pick<TraceEnv, "GIT_COMMIT" | "CF_VERSION_METADATA">): string | undefined {
  const commit = trimmed(env.GIT_COMMIT);
  if (commit && SHA.test(commit)) return commit.toLowerCase();
  const tag = trimmed(env.CF_VERSION_METADATA?.tag);
  return tag || trimmed(env.CF_VERSION_METADATA?.id);
}

/**
 * `fallback` is the environment of a deploy without --env: staging for the group Worker, production for the site Worker
 * (group-agent/wrangler.jsonc, gateway/wrangler.jsonc).
 */
export function traceConfig(env: TraceEnv, service: string, fallback: "staging" | "production" = "staging"): TraceConfig | undefined {
  if (OFF.test(env.TRACE_EXPORT?.trim() ?? "")) return undefined;
  const endpoint = trimmed(env.OTLP_ENDPOINT)?.replace(/\/+$/, "");
  const token = trimmed(env.OTLP_TOKEN);
  if (!endpoint || !token || !/^https?:\/\//i.test(endpoint)) return undefined;
  const release = releaseOf(env);
  const baseUrl = trimmed(env.LANGFUSE_BASE_URL)?.replace(/\/+$/, "");
  const publicKey = trimmed(env.LANGFUSE_PUBLIC_KEY), secretKey = trimmed(env.LANGFUSE_SECRET_KEY);
  const archiveEndpoint = trimmed(env.ARCHIVE_S3_ENDPOINT)?.replace(/\/+$/, "");
  const accessKey = trimmed(env.ARCHIVE_S3_ACCESS_KEY), archiveSecret = trimmed(env.ARCHIVE_S3_SECRET_KEY);
  return {
    endpoint, token, service,
    environment: trimmed(env.TRACE_ENVIRONMENT) ?? trimmed(env.ENVIRONMENT) ?? fallback,
    ...(release ? { release } : {}),
    ...(baseUrl && publicKey && secretKey ? { scores: { baseUrl, authorization: `Basic ${btoa(`${publicKey}:${secretKey}`)}` } } : {}),
    ...(archiveEndpoint && accessKey && archiveSecret && /^https?:\/\//i.test(archiveEndpoint) ? { archive: { endpoint: archiveEndpoint, bucket: "qqbot-archive", accessKey, secretKey: archiveSecret } } : {}),
  };
}

export interface ScoreInput {
  traceId: string;
  /** Names the score with the trace: the same voter on the same trace overwrites the earlier value. */
  voter: string;
  name: "user_feedback";
  value: string;
  comment?: string;
  /** Kept the same for every write of one score (Langfuse keys scores by id and day). */
  timestamp: string;
  metadata?: Record<string, unknown>;
}

/** What the loops and jobs call. Tests pass a fake. */
export interface TraceSink {
  call(trace: CallTrace): Promise<void>;
}

/** What the hosts call: traces, the trace id a vote belongs to, and the vote's score. */
export interface TraceTarget extends TraceSink {
  traceId(kind: string, key: string): Promise<string>;
  score(score: ScoreInput): Promise<void>;
  deleteScore(traceId: string, voter: string): Promise<void>;
}

const TRIES = 3;
const WAITS = [1_000, 4_000];
const TIMEOUT_MS = 8_000;

async function gzip(text: string): Promise<ArrayBuffer> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

const errorText = (error: unknown) => String((error as Error)?.message ?? error).slice(0, 200);

/** Every send not yet settled, across exporters: what a scheduled or fetch handler waits for (flushTraces). */
const inFlight = new Set<Promise<void>>();

/** Settles once every send started so far, by any exporter, has finished or given up. */
export async function flushTraces(): Promise<void> {
  while (inFlight.size) await Promise.allSettled([...inFlight]);
}

export class TraceExporter implements TraceTarget {
  private readonly pending = new Set<Promise<void>>();
  /** Archive images already written by this instance (one group's Durable Object). */
  private readonly archived = new Set<string>();
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(readonly config: TraceConfig, private readonly options: { fetch?: typeof fetch; log?: Log; waitUntil?: (promise: Promise<unknown>) => void; sleep?: (ms: number) => Promise<void> } = {}) {
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  }

  get environment(): string { return this.config.environment; }

  traceId(kind: string, key: string): Promise<string> {
    return traceIdFor(this.config.environment, kind, key);
  }

  /** One call's spans, gzipped OTLP JSON to the Collector. Images in the requests go to Langfuse as media first. */
  call(trace: CallTrace): Promise<void> {
    return this.track(async () => {
      const keyed = trace.key ? trace : { ...trace, key: crypto.randomUUID() };
      const spans = await callSpans(await this.withMedia(keyed), this.config);
      const resource = { "service.name": this.config.service, "service.version": this.config.release, "deployment.environment.name": this.config.environment, "langfuse.environment": this.config.environment };
      const body = await gzip(JSON.stringify(otlpTraces(resource, spans)));
      await this.send(`${this.config.endpoint}/v1/traces`, () => ({
        method: "POST",
        headers: { authorization: `Bearer ${this.config.token}`, "content-type": "application/json", "content-encoding": "gzip" },
        body,
      }), "trace_export_failed", { kind: trace.kind, traceId: spans[0]?.traceId });
    });
  }

  /** Group message archive records: OTLP logs to the Collector, which writes them to ClickHouse (not Langfuse). */
  logs(records: readonly LogRecord[]): Promise<void> {
    if (!records.length) return Promise.resolve();
    return this.track(async () => {
      const resource = { "service.name": this.config.service, "service.version": this.config.release, "deployment.environment.name": this.config.environment };
      const body = await gzip(JSON.stringify(otlpLogs(resource, records)));
      await this.send(`${this.config.endpoint}/v1/logs`, () => ({
        method: "POST",
        headers: { authorization: `Bearer ${this.config.token}`, "content-type": "application/json", "content-encoding": "gzip" },
        body,
      }), "archive_export_failed", { records: records.length });
    });
  }

  /** An archived image under images/<sha256> in the VPS MinIO; the same image is written once per object instance. */
  archiveImage(sha256: string, read: () => Promise<{ data: ArrayBuffer; type?: string } | undefined>): Promise<void> {
    const target = this.config.archive;
    if (!target || !/^[0-9a-f]{64}$/.test(sha256) || this.archived.has(sha256)) return Promise.resolve();
    this.archived.add(sha256);
    return this.track(async () => {
      const image = await read();
      if (!image) return;
      await this.send(`${target.endpoint}/images/${sha256}`, () => ({ method: "PUT" }), "archive_image_failed", { bytes: image.data.byteLength },
        () => signedPut(target, `images/${sha256}`, image.data, image.type || "application/octet-stream"));
    });
  }

  /**
   * Uploads each distinct input image and output card image in the trace to Langfuse (POST /api/public/media, PUT to
   * the presigned MinIO URL, PATCH the result) and attaches the media reference token.
   * Without the Langfuse API, or when an upload fails, images keep their type-and-size metadata without bytes.
   */
  private async withMedia(trace: CallTrace): Promise<CallTrace> {
    const api = this.config.scores;
    if (!api) return trace;
    const inputImages = new Map<string, string | undefined>();
    for (const attempt of trace.attempts) for (const message of attempt.messages as { content?: unknown }[]) {
      if (Array.isArray(message?.content)) for (const block of message.content as { type?: string; data?: string; mimeType?: string }[]) {
        if (block?.type === "image" && typeof block.data === "string" && block.data && !inputImages.has(block.data)) inputImages.set(block.data, block.mimeType);
      }
    }
    const outputItems = (trace.outputMedia ?? []).filter(item => item.bytes.byteLength > 0);
    if (!inputImages.size && !outputItems.length) return trace;

    const traceId = await this.traceId(trace.kind, trace.key!);
    const rootObservationId = outputItems.length ? await rootSpanIdFor(traceId) : undefined;
    const inputRefs = new Map<string, string>();
    for (const [data, mime] of inputImages) {
      const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
      const ref = await this.uploadMedia(api, traceId, bytes, mime ?? "image/png", "input").catch(() => undefined);
      if (ref) inputRefs.set(data, ref);
    }
    const outputRefs = new Map<string, string>();
    for (const item of outputItems) {
      if (outputRefs.has(item.id)) continue;
      const ref = await this.uploadMedia(api, traceId, item.bytes, item.mimeType || "image/png", "output", rootObservationId).catch(() => undefined);
      if (ref) outputRefs.set(item.id, ref);
    }
    if (!inputRefs.size && !outputRefs.size) return trace;
    const swap = (content: unknown) => Array.isArray(content)
      ? content.map((block: { type?: string; data?: string; mimeType?: string }) => block?.type === "image" && block.data && inputRefs.has(block.data) ? { ...block, mediaRef: inputRefs.get(block.data) } : block)
      : content;
    return {
      ...trace,
      ...(inputRefs.size ? { attempts: trace.attempts.map(attempt => ({ ...attempt, messages: (attempt.messages as { content?: unknown }[]).map(message => message && Array.isArray(message.content) ? { ...message, content: swap(message.content) } : message) })) } : {}),
      ...(outputRefs.size && trace.outputMedia ? { outputMedia: trace.outputMedia.map(item => outputRefs.has(item.id) ? { ...item, mediaRef: outputRefs.get(item.id) } : item) } : {}),
    };
  }

  private async uploadMedia(api: NonNullable<TraceConfig["scores"]>, traceId: string, rawBytes: Uint8Array, contentType: string, field: "input" | "output", observationId?: string): Promise<string | undefined> {
    const bytes = new Uint8Array(rawBytes.byteLength);
    bytes.set(rawBytes);
    const hash = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))));
    const headers = { authorization: api.authorization, "content-type": "application/json" };
    const created = await this.fetchImpl(`${api.baseUrl}/api/public/media`, {
      method: "POST",
      headers,
      body: JSON.stringify({ traceId, ...(observationId ? { observationId } : {}), contentType, contentLength: bytes.byteLength, sha256Hash: hash, field }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!created.ok) { await created.body?.cancel().catch(() => {}); this.options.log?.("trace_media_failed", { stage: "create", field, error: `HTTP ${created.status}` }); return undefined; }
    const { uploadUrl, mediaId } = await created.json() as { uploadUrl?: string | null; mediaId?: string };
    if (!mediaId) return undefined;
    if (uploadUrl) {
      const started = Date.now();
      const put = await this.fetchImpl(uploadUrl, { method: "PUT", headers: { "content-type": contentType, "x-amz-checksum-sha256": hash }, body: bytes, signal: AbortSignal.timeout(30_000) });
      await put.body?.cancel().catch(() => {});
      const patched = await this.fetchImpl(`${api.baseUrl}/api/public/media/${mediaId}`, { method: "PATCH", headers, body: JSON.stringify({ uploadedAt: new Date().toISOString(), uploadHttpStatus: put.status, uploadTimeMs: Date.now() - started, ...(put.ok ? {} : { uploadHttpError: `HTTP ${put.status}` }) }), signal: AbortSignal.timeout(TIMEOUT_MS) });
      await patched.body?.cancel().catch(() => {});
      if (!put.ok) { this.options.log?.("trace_media_failed", { stage: "upload", field, error: `HTTP ${put.status}` }); return undefined; }
    }
    return `@@@langfuseMedia:type=${contentType}|id=${mediaId}|source=bytes@@@`;
  }

  /** A feedback score on a trace, written straight to Langfuse. */
  score(score: ScoreInput): Promise<void> {
    const scores = this.config.scores;
    if (!scores) return Promise.resolve();
    return this.track(async () => {
      const id = await scoreIdFor(score.traceId, score.voter);
      const body = JSON.stringify({
        id, traceId: score.traceId, name: score.name, value: score.value, dataType: "CATEGORICAL", environment: this.config.environment, timestamp: score.timestamp,
        ...(score.comment ? { comment: score.comment } : {}), ...(score.metadata ? { metadata: score.metadata } : {}),
      });
      await this.send(`${scores.baseUrl}/api/public/scores`, () => ({ method: "POST", headers: { authorization: scores.authorization, "content-type": "application/json" }, body }), "score_export_failed", { name: score.name, traceId: score.traceId });
    });
  }

  /** Removes a voter's score (the vote was withdrawn). */
  deleteScore(traceId: string, voter: string): Promise<void> {
    const scores = this.config.scores;
    if (!scores) return Promise.resolve();
    return this.track(async () => {
      const id = await scoreIdFor(traceId, voter);
      await this.send(`${scores.baseUrl}/api/public/scores/${id}`, () => ({ method: "DELETE", headers: { authorization: scores.authorization } }), "score_export_failed", { stage: "delete", traceId });
    });
  }

  /** Settles once every send started so far has finished or given up. */
  async flush(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  private track(work: () => Promise<void>): Promise<void> {
    const tracked: Promise<void> = work()
      .catch(error => { this.options.log?.("trace_export_failed", { stage: "build", message: errorText(error) }); })
      .finally(() => { this.pending.delete(tracked); inFlight.delete(tracked); });
    this.pending.add(tracked);
    inFlight.add(tracked);
    this.options.waitUntil?.(tracked);
    return tracked;
  }

  /** `signed` builds a fresh request per try (a signature carries its time). */
  private async send(url: string, init: () => RequestInit, event: string, data: Record<string, unknown>, signed?: () => Promise<{ url: string; init: RequestInit }>): Promise<void> {
    let last = "";
    for (let attempt = 0; attempt < TRIES; attempt++) {
      if (attempt > 0) await this.sleep(WAITS[attempt - 1]!);
      try {
        const request = signed ? await signed() : { url, init: init() };
        const response = await this.fetchImpl(request.url, { ...request.init, signal: AbortSignal.timeout(signed ? 30_000 : TIMEOUT_MS) });
        await response.body?.cancel().catch(() => {});
        if (response.ok) return;
        last = `HTTP ${response.status}`;
        // Our request is wrong or not allowed: another try gets the same answer.
        if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) break;
      } catch (error) {
        last = errorText(error);
      }
    }
    this.options.log?.(event, { ...data, error: last });
  }
}

const shared = new WeakMap<object, TraceExporter | null>();

/** One exporter per Worker env object; undefined when OTLP_ENDPOINT or OTLP_TOKEN is missing or TRACE_EXPORT=off. */
export function traceExporterFor(env: TraceEnv, service: string, log?: Log): TraceExporter | undefined {
  const known = shared.get(env);
  if (known !== undefined) return known ?? undefined;
  const config = traceConfig(env, service);
  const exporter = config ? new TraceExporter(config, { log: log ?? ((event, data) => console.log(JSON.stringify({ event, ...data }))) }) : null;
  shared.set(env, exporter);
  return exporter ?? undefined;
}
