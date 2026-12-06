/**
 * Model calls as Langfuse span trees: one root per group turn, web turn or
 * background-job call; one span per attempt (the primary model, each backup); one generation per model request,
 * carrying the full context it was sent and every block of its reply (thinking, text, tool calls); one tool span per
 * tool call. Messages are pi-ai's (`@earendil-works/pi-ai` types) and are rendered in Anthropic's Messages format,
 * which Langfuse displays with thinking, tool calls and tool results. Nothing is redacted or cut (maintainer,
 * 2026-11-30: everything is collected, for internal analysis only). Pure apart from the sha256 ids.
 */
import type { AttrValue, SpanRecord } from "./otlp.js";

/** When one attempt's model requests and tool calls ran, from the stream wrapper and the agent's events. */
export interface AttemptTiming {
  start: number;
  end?: number;
  /** One per model request, in order: sent, first streamed output, reply complete. */
  requests: { start: number; first?: number; end?: number }[];
  /** By tool call id. */
  tools: Record<string, { start: number; end?: number }>;
}

/**
 * Records an attempt's timing. Wrap the agent's stream function with `stream` (each call is one request going out)
 * and subscribe `event` to the agent.
 */
export class AttemptClock {
  readonly timing: AttemptTiming;
  constructor(private readonly now: () => number = Date.now) {
    this.timing = { start: now(), requests: [], tools: {} };
  }

  stream<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
    return (...args: A) => {
      this.timing.requests.push({ start: this.now() });
      return fn(...args);
    };
  }

  readonly event = (event: { type: string; message?: unknown; toolCallId?: string }): void => {
    const at = this.now();
    const open = this.timing.requests.at(-1);
    if (event.type === "message_update") {
      if (open && open.first === undefined && open.end === undefined) open.first = at;
    } else if (event.type === "message_end") {
      if ((event.message as { role?: unknown } | undefined)?.role === "assistant" && open && open.end === undefined) open.end = at;
    } else if (event.type === "tool_execution_start" && event.toolCallId) {
      this.timing.tools[event.toolCallId] = { start: at };
    } else if (event.type === "tool_execution_end" && event.toolCallId) {
      const tool = this.timing.tools[event.toolCallId];
      if (tool) tool.end = at;
    }
  };

  close(): AttemptTiming {
    this.timing.end ??= this.now();
    return this.timing;
  }
}

/** One model attempt as the trace shows it: the loop's AttemptTrace plus what the export needs. */
export interface TracedAttempt {
  provider: string;
  id: string;
  called: boolean;
  failure?: string;
  refused?: boolean;
  http?: number;
  error?: string;
  stopReason?: string;
  /** The attempt's whole conversation: the user message, every reply, every tool result. */
  messages: readonly unknown[];
  /** The system prompt this attempt sent, when it differs from the call's (the group turn's model identity). */
  system?: string;
  /** The tools this attempt offered, when they differ from the call's (current_model is per attempt). */
  tools?: readonly ToolDefinition[];
  timing?: AttemptTiming;
  /** Request parameters: reasoning effort, max output tokens. */
  params?: Record<string, string | number | undefined>;
}

export interface ToolDefinition { name: string; description: string; parameters: unknown }

/** A rendered output image (e.g. HTML card PNG) uploaded to Langfuse Media and shown on the root output. */
export interface OutputMedia {
  id: string;
  mimeType: string;
  bytes: Uint8Array;
  mediaRef?: string;
  title?: string;
  width?: number;
  height?: number;
  r2Key?: string;
}

export interface CallTrace {
  /** group-turn, web-turn, or the background job: dream, profile, knowledge, entries, topics, picks, report, review, compact, interview, raw. */
  kind: string;
  /** With the environment and kind, names the trace: the same key is the same trace id (feedback scores use it). Random when absent. */
  key?: string;
  /** The trace and root name when it is not the kind (the id still comes from the kind): a backfilled turn whose latency is unknown. */
  name?: string;
  start: number;
  end: number;
  session?: string;
  user?: string;
  /** The root span's input: everything needed to replay the call. */
  input: unknown;
  output: unknown;
  /** Output images uploaded via Langfuse Media API (field="output") and surfaced on the root output without serializing raw bytes. */
  outputMedia?: readonly OutputMedia[];
  metadata?: Record<string, unknown>;
  tags?: readonly string[];
  /** The call failed: the root is marked ERROR with this message. */
  error?: string;
  /** agent for turns, chain for background jobs. */
  type?: "agent" | "chain";
  system: string;
  tools?: readonly ToolDefinition[];
  attempts: readonly TracedAttempt[];
}

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, "0")).join("");
const sha256 = async (text: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));

/** The OTel trace id (32 hex) of a call: a feedback vote finds its trace from the same three values. */
export async function traceIdFor(environment: string, kind: string, key: string): Promise<string> {
  return (await sha256(`${environment}\n${kind}\n${key}`)).slice(0, 32);
}

const spanIdFor = async (traceId: string, path: string) => (await sha256(`${traceId}\n${path}`)).slice(0, 16);

/** Deterministic root observation id for a trace, used to bind Langfuse v4 observation media. */
export const rootSpanIdFor = (traceId: string) => spanIdFor(traceId, "root");

/** The deterministic score id for one voter's feedback on one trace: changing the vote overwrites it. */
export async function scoreIdFor(traceId: string, voter: string): Promise<string> {
  return (await sha256(`${traceId}\nuser_feedback\n${voter}`)).slice(0, 32);
}

/** The calendar day of `ms` in `zone`, for per-day sessions. */
export function localDay(ms: number, zone = "Asia/Shanghai"): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

interface Usage { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; reasoning?: number; totalTokens?: number; cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number } }
interface Block { type?: string; text?: string; thinking?: string; thinkingSignature?: string; redacted?: boolean; id?: string; name?: string; arguments?: unknown; data?: string; mimeType?: string; mediaRef?: string }
interface Message {
  role?: string; content?: string | Block[]; timestamp?: number; usage?: Usage; stopReason?: string; errorMessage?: string;
  model?: string; responseModel?: string; provider?: string; responseId?: string; thinkingLevel?: string; providerThinkingLevel?: string;
  toolCallId?: string; toolName?: string; isError?: boolean;
}

const json = (value: unknown): string | undefined => value === undefined ? undefined : typeof value === "string" ? value : JSON.stringify(value);

/** Each defined value under `prefix.key`, strings as they are and anything else as JSON. */
function flat(prefix: string, record: Record<string, unknown> | undefined): Record<string, AttrValue | undefined> {
  const out: Record<string, AttrValue | undefined> = {};
  for (const [key, value] of Object.entries(record ?? {})) {
    if (value === undefined || value === null) continue;
    out[`${prefix}.${key}`] = typeof value === "string" ? value : JSON.stringify(value);
  }
  return out;
}

/** An image the exporter uploaded to Langfuse carries its media reference, which the Langfuse UI shows as the image. */
const base64Bytes = (data = "") => Math.max(0, Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0));
const imageNote = (block: Block) => block.mediaRef
  ? { type: "image", source: block.mediaRef, mime_type: block.mimeType, bytes: base64Bytes(block.data) }
  : { type: "text", text: `[image ${block.mimeType ?? "unknown"}, ${base64Bytes(block.data)} bytes]` };

/** pi-ai content blocks in Anthropic's vocabulary. Image bytes are not repeated in every request: the media reference (or, without one, the type and size) is. */
function blocks(content: Message["content"]): unknown[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return (content ?? []).map(block => {
    switch (block?.type) {
      case "text": return { type: "text", text: block.text ?? "" };
      case "thinking": return { type: "thinking", thinking: block.thinking ?? "", ...(block.thinkingSignature ? { signature: block.thinkingSignature } : {}), ...(block.redacted ? { redacted: true } : {}) };
      case "toolCall": return { type: "tool_use", id: block.id, name: block.name, input: block.arguments ?? {} };
      case "image": return imageNote(block);
      default: return block;
    }
  });
}

function chat(message: Message): unknown {
  if (message.role === "toolResult") {
    return { role: "user", content: [{ type: "tool_result", tool_use_id: message.toolCallId, content: blocks(message.content), ...(message.isError ? { is_error: true } : {}) }] };
  }
  if (message.role === "user") return { role: "user", content: typeof message.content === "string" ? message.content : blocks(message.content) };
  if (message.role === "assistant") return { role: "assistant", content: blocks(message.content) };
  return { role: message.role ?? "unknown", content: message.content };
}

const textOf = (content: Message["content"]) => typeof content === "string" ? content : (content ?? []).map(block => block?.type === "text" ? block.text ?? "" : "").join("");

/**
 * What one request sent, as Anthropic's request shape. pi-agent-core keeps the system prompt as a system message in the
 * conversation (and tool declarations as empty ones, which `tools` already shows): their text is the request's
 * `system`, falling back to the call's.
 */
function requestInput(context: readonly Message[], fallback: string, tools: unknown[] | undefined) {
  const system = context.filter(message => message?.role === "system").map(message => textOf(message.content)).filter(Boolean);
  return { system: system.length ? system.join("\n\n") : fallback, messages: context.filter(message => message?.role !== "system").map(chat), ...(tools?.length ? { tools } : {}) };
}

/** A tool result as its span's output: the text when it is only text, else the blocks. */
function toolOutput(result: Message | undefined): string | undefined {
  if (!result) return undefined;
  const parts = blocks(result.content) as { type?: string; text?: string }[];
  return parts.every(part => part.type === "text") ? parts.map(part => part.text ?? "").join("\n") : JSON.stringify(parts);
}

/** Compact, bounded tool call + result summary surfaced on root AGENT metadata so single-span online evaluators can verify grounding. */
export interface ToolEvidenceItem {
  name: string;
  args?: string;
  output?: string;
  isError?: boolean;
}

const clipText = (text: string, max: number) => text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;

export function summarizeToolEvidence(
  attempts: readonly TracedAttempt[],
  limits: { maxItems?: number; maxArgsChars?: number; maxOutputChars?: number; maxTotalChars?: number } = {},
): ToolEvidenceItem[] {
  const maxItems = limits.maxItems ?? 12;
  const maxArgsChars = limits.maxArgsChars ?? 300;
  const maxOutputChars = limits.maxOutputChars ?? 1_000;
  const maxTotalChars = limits.maxTotalChars ?? 8_000;
  const items: ToolEvidenceItem[] = [];
  let budget = maxTotalChars;
  for (const attempt of attempts) {
    const messages = attempt.messages as Message[];
    for (const message of messages) {
      if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (block?.type !== "toolCall" || !block.name) continue;
        if (items.length >= maxItems || budget <= 0) return items;
        const result = block.id ? messages.find(other => other?.role === "toolResult" && other.toolCallId === block.id) : undefined;
        const rawArgs = block.arguments !== undefined ? JSON.stringify(block.arguments) : undefined;
        const args = rawArgs && rawArgs !== "{}" ? clipText(rawArgs, Math.min(maxArgsChars, budget)) : undefined;
        if (args) budget -= args.length;
        const rawOut = toolOutput(result)?.trim();
        const output = rawOut && budget > 0 ? clipText(rawOut, Math.min(maxOutputChars, budget)) : undefined;
        if (output) budget -= output.length;
        items.push({
          name: block.name,
          ...(args ? { args } : {}),
          ...(output ? { output } : {}),
          ...(result?.isError ? { isError: true } : {}),
        });
      }
    }
  }
  return items;
}

/** Extracts public qa/topic ids passed to show_answer_card / show_topic_card tools in the trace. */
export function extractCardToolIds(attempts: readonly TracedAttempt[]): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const attempt of attempts) {
    for (const message of attempt.messages as Message[]) {
      if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (block?.type !== "toolCall" || (block.name !== "show_answer_card" && block.name !== "show_topic_card")) continue;
        const args = block.arguments as { qaId?: unknown; topicId?: unknown } | undefined;
        const raw = block.name === "show_answer_card" ? args?.qaId : args?.topicId;
        if (typeof raw !== "string" || !raw.trim()) continue;
        const key = `${block.name === "show_answer_card" ? "qa" : "topic"}:${raw.trim()}`;
        if (!seen.has(key)) { seen.add(key); ids.push(key); }
      }
    }
  }
  return ids;
}

const numberOrUndefined = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;

function compact(record: Record<string, number | undefined>): Record<string, number> {
  return Object.fromEntries(Object.entries(record).filter((entry): entry is [string, number] => entry[1] !== undefined));
}

/**
 * pi-ai's input count excludes cached tokens, so the four kinds add up to the total. Reasoning tokens are part of
 * `output`, so they go to metadata, not to usage, where Langfuse would add them again.
 */
function usageDetails(usage: Usage): Record<string, number> {
  return compact({ input: numberOrUndefined(usage.input), output: numberOrUndefined(usage.output), input_cache_read: numberOrUndefined(usage.cacheRead), input_cache_write: numberOrUndefined(usage.cacheWrite), total: numberOrUndefined(usage.totalTokens) });
}

/** An all-zero cost means the model has no price in the app's catalog (the web agent's), not a free call: left out, so Langfuse prices it from its model definitions. */
function costDetails(cost: NonNullable<Usage["cost"]>): Record<string, number> | undefined {
  const details = compact({ input: numberOrUndefined(cost.input), output: numberOrUndefined(cost.output), input_cache_read: numberOrUndefined(cost.cacheRead), input_cache_write: numberOrUndefined(cost.cacheWrite), total: numberOrUndefined(cost.total) });
  return Object.values(details).some(value => value > 0) ? details : undefined;
}

const timestamp = (message: Message | undefined) => numberOrUndefined(message?.timestamp);

function failureText(attempt: TracedAttempt): string | undefined {
  if (!attempt.failure && !attempt.refused) return undefined;
  const head = attempt.refused ? "refused" : attempt.failure!;
  return `${head}${attempt.http ? ` (HTTP ${attempt.http})` : ""}${attempt.error ? `: ${attempt.error}` : ""}`;
}

/** Attach uploaded output media references (or size metadata when unconfigured) onto the root output without raw bytes. */
function rootOutput(call: CallTrace): unknown {
  if (!call.outputMedia?.length) return call.output;
  const cards = call.outputMedia.map(item => ({
    ...(item.title ? { title: item.title } : {}),
    ...(item.r2Key ? { r2Key: item.r2Key } : {}),
    sha256: item.id,
    mime_type: item.mimeType,
    bytes: item.bytes.byteLength,
    ...(item.width !== undefined ? { width: item.width } : {}),
    ...(item.height !== undefined ? { height: item.height } : {}),
    ...(item.mediaRef ? { image: item.mediaRef } : {}),
  }));
  const mediaRefs = call.outputMedia.map(item => item.mediaRef).filter((ref): ref is string => Boolean(ref));
  const topLevelMedia = mediaRefs.length === 1
    ? { cardImage: mediaRefs[0] }
    : mediaRefs.length > 1
      ? { cardImages: mediaRefs }
      : {};
  if (call.output && typeof call.output === "object" && !Array.isArray(call.output)) {
    return { ...(call.output as Record<string, unknown>), ...topLevelMedia, cards };
  }
  return { output: call.output, ...topLevelMedia, cards };
}

/** The spans of one call. Every span carries the trace-level attributes, as Langfuse asks. */
export async function callSpans(call: CallTrace, base: { environment: string; release?: string }): Promise<SpanRecord[]> {
  const traceId = await traceIdFor(base.environment, call.kind, call.key ?? crypto.randomUUID());
  const common: Record<string, AttrValue | undefined> = {
    "langfuse.trace.name": call.name ?? call.kind,
    "user.id": call.user,
    "session.id": call.session,
    "langfuse.trace.tags": call.tags ? [...new Set(call.tags.filter(Boolean))] : undefined,
    "langfuse.environment": base.environment,
    "langfuse.release": base.release,
  };
  const level = (message: string | undefined, severity: "ERROR" | "WARNING" = "ERROR") => message ? { "langfuse.observation.level": severity, "langfuse.observation.status_message": message } : {};
  const rootId = await spanIdFor(traceId, "root");
  const spans: SpanRecord[] = [{
    traceId, spanId: rootId, name: call.name ?? call.kind, start: call.start, end: call.end,
    attributes: {
      ...common,
      "langfuse.observation.type": call.type ?? "chain",
      "langfuse.observation.input": json(call.input),
      "langfuse.observation.output": json(rootOutput(call)),
      ...flat("langfuse.trace.metadata", call.metadata),
      ...level(call.error),
    },
    ...(call.error ? { error: call.error } : {}),
  }];
  const toolList = (list: readonly ToolDefinition[] | undefined) => list?.map(tool => ({ name: tool.name, description: tool.description, input_schema: tool.parameters }));
  for (const [a, attempt] of call.attempts.entries()) {
    const tools = toolList(attempt.tools ?? call.tools);
    const messages = attempt.messages as Message[];
    const timing = attempt.timing;
    const attemptStart = timing?.start ?? timestamp(messages[0]) ?? call.start;
    const attemptEnd = timing?.end ?? timestamp(messages.at(-1)) ?? call.end;
    const attemptId = await spanIdFor(traceId, `a${a}`);
    const failed = failureText(attempt);
    spans.push({
      traceId, spanId: attemptId, parentSpanId: rootId, name: `${attempt.provider}/${attempt.id}`, start: attemptStart, end: attemptEnd,
      attributes: {
        ...common,
        "langfuse.observation.type": "span",
        ...flat("langfuse.observation.metadata", { provider: attempt.provider, model: attempt.id, called: attempt.called, failure: attempt.failure, refused: attempt.refused, http: attempt.http, stop_reason: attempt.stopReason, params: attempt.params }),
        ...level(failed, attempt.refused && !attempt.failure ? "WARNING" : "ERROR"),
      },
      ...(attempt.failure && failed ? { error: failed } : {}),
    });
    const system = attempt.system ?? call.system;
    let request = 0;
    for (const [index, message] of messages.entries()) {
      if (message?.role !== "assistant") continue;
      const sent = timing?.requests[request];
      const start = sent?.start ?? timestamp(message) ?? timestamp(messages[index - 1]) ?? attemptStart;
      // Without the clock (a backfilled D1 trace) the last reply has no later message: it ended no earlier than the turn.
      const end = sent?.end ?? timestamp(messages[index + 1]) ?? (timing ? attemptEnd : Math.max(attemptEnd, call.end));
      const generationId = await spanIdFor(traceId, `a${a}g${request}`);
      const usage = message.usage;
      const broken = message.stopReason === "error" || message.stopReason === "aborted" ? (message.errorMessage || message.stopReason) : undefined;
      spans.push({
        traceId, spanId: generationId, parentSpanId: attemptId, name: message.responseModel || message.model || attempt.id, start, end,
        attributes: {
          ...common,
          "langfuse.observation.type": "generation",
          "langfuse.observation.model.name": message.responseModel || message.model || attempt.id,
          "langfuse.observation.model.parameters": json(Object.fromEntries(Object.entries({ ...attempt.params, thinking: message.thinkingLevel, provider_thinking: message.providerThinkingLevel }).filter(entry => entry[1] !== undefined))),
          "langfuse.observation.input": json(requestInput(messages.slice(0, index), system, tools)),
          "langfuse.observation.output": json({ role: "assistant", content: blocks(message.content), stop_reason: message.stopReason }),
          "langfuse.observation.usage_details": usage ? json(usageDetails(usage)) : undefined,
          "langfuse.observation.cost_details": usage?.cost && costDetails(usage.cost) ? json(costDetails(usage.cost)) : undefined,
          "langfuse.observation.completion_start_time": sent?.first !== undefined ? new Date(sent.first).toISOString() : undefined,
          ...flat("langfuse.observation.metadata", { provider: message.provider, response_id: message.responseId, reasoning_tokens: usage?.reasoning }),
          ...level(broken),
        },
        ...(broken ? { error: broken } : {}),
      });
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block?.type !== "toolCall" || !block.id) continue;
        const result = messages.find(other => other?.role === "toolResult" && other.toolCallId === block.id);
        const ran = timing?.tools[block.id];
        const toolStart = ran?.start ?? end;
        spans.push({
          traceId, spanId: await spanIdFor(traceId, `a${a}t${block.id}`), parentSpanId: attemptId, name: block.name ?? "tool", start: toolStart, end: ran?.end ?? timestamp(result) ?? toolStart,
          attributes: {
            ...common,
            "langfuse.observation.type": "tool",
            "langfuse.observation.input": json(block.arguments ?? {}),
            "langfuse.observation.output": toolOutput(result),
            ...flat("langfuse.observation.metadata", { tool_call_id: block.id, ...(result ? {} : { result: "missing" }) }),
            ...level(result?.isError ? "tool returned an error" : undefined),
          },
        });
      }
      request++;
    }
  }
  return spans;
}
