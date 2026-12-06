/**
 * One group turn on pi-agent-core's Agent. No session files, no Codex provider, no Durable Object storage.
 * The routing object waits for the store claim, not for this function.
 */
import { Agent, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import type { TSchema } from "typebox";
import { fallbackFloorMs, firstProgressMsFor, initialPolicy, providerFailure, type Failure, type QueuePolicy } from "../queue-policy.js";
import { sdkErrorEnvelope } from "../provider-error.js";
import { BYOK_PLACEHOLDER, ensureKeyInQueryFetch, gatewayBaseUrl, gatewayCost, gatewayPricedByCatalog, gatewayHeaders, gatewayQuota, groupLabel, withoutProviderAuth, type GatewayConfig, type GatewayTask } from "./gateway.js";
import { ToolEffects, declareToolEffect, type ToolEffect } from "../tool-effects.js";
import { groupThinkingLevel, planGroupModels, toAgentModel, type CatalogModel, type PlanSkip } from "./catalog.js";
import type { GroupSessionStore, StoredTurn } from "./session-store.js";
import { turnToolNames, type GroupRole } from "./tools.js";
import { groupSystemPrompt, withModelIdentity } from "./prompt.js";
import { unreadReferences, type TurnReferences } from "./references.js";
import { memoryText, turnPrompt, type MemoryOverflow } from "./turn-prompt.js";
import { groupTurnLabel, unreadNote } from "../group-context-text.js";
import { directUnread } from "../message-segments.js";
import { currentTimeNote, validTimeZone, type TurnClock } from "../turn-time.js";
import type { RecentGroup } from "./recent-chat.js";
import { currentModelTool } from "./host-tools.js";
import { ProgressWatch, wallClock, type Clock } from "../protected-queue.js";
import { modelNoticeCode, uncertainOperationNotice, userNotice } from "../user-notice.js";
import { httpStatus, type AttemptTrace, type TurnTrace } from "./turn-log.js";
import { profilePlaceholder, withoutBlock } from "../profiles/facts.js";
import { imageStatusNote, imageTrace, readTurnImages, turnImageRefs, unreadImages, type ImageBlock, type ImageReader, type ImageSource, type TurnImages } from "./turn-images.js";
import { abortedByDeadline, groupToolBudget, settleToolLimitResult, type FinalizeReason, type GroupToolBudget } from "./tool-budget.js";
import { AttemptClock, localDay, type TracedAttempt } from "../observability/llm-trace.js";
import type { TraceSink } from "../observability/exporter.js";

/** The bot's group prompt with nothing copied yet (src/group-agent/prompt.ts): persona, entertainment off. */
export const GROUP_SYSTEM_PROMPT = groupSystemPrompt(undefined, "0", undefined);
/** The same without copied state, with only the offered tools' notes (#1155): a turn without systemPromptFor. */
export const defaultSystemPrompt = (tools: readonly string[]) => groupSystemPrompt(undefined, "0", undefined, tools);

/** see_image reads at most this many images a turn (src/group-agent/host-tools.ts). */
const IMAGE_SLOTS = 3;

export interface GroupSecrets {
  get(name: CatalogModel["secret"]): string | undefined;
}

/** A tool result block. see_image returns image blocks (#892); everything else returns text. */
export type ToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export interface HostTool {
  name: string;
  description: string;
  parameters: TSchema;
  effect: Exclude<ToolEffect, "unknown">;
  /**
   * privateKnowledge: the result carries private material (a group's learning notes, #919), so the turn is not
   * published, like the bot's markPrivateKnowledge(). Never set from model or tool text.
   */
  execute: (toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<{ content: ToolContent[]; isError?: boolean; privateKnowledge?: boolean; failures?: ToolFailure[] }>;
}

/**
 * Why a tool did not get what it went for (#964, see_image's steps). Fixed categories and numbers, never content or
 * group ids. The loop writes each to one log line and the turn trace; the model never sees them.
 */
export type ToolFailure = { reason: string } & Record<string, string | number>;

export interface GroupTurnInput {
  groupId: string;
  turnId: string;
  question: string;
  /** The asker. Memory is per person in the group; without it no memory is loaded from D1. */
  userId?: string;
  at?: string;
  role?: GroupRole;
  images?: number;
  /** QQ file selectors of this message's images (connector/lib/group-turn.js). Only see_image reads them. */
  imageFiles?: string[];
  /** #976: the group message holding each of imageFiles ("" when unknown), set by the group object, not the router. */
  imageMessageIds?: string[];
  /** #1036: where each of imageFiles comes from, set by the group object and the loop (quotes), not the router. */
  imageSources?: ImageSource[];
  /** The asker's QQ nickname, from the router (#920). Only the user-message heading uses it. */
  nick?: string;
  /** The message's other segments (voice, video, file, stickers…), trimmed by the router (#925). Only for the unread note. */
  otherSegments?: unknown[];
  /** Ids of the messages this one quotes, at most 2 (connector/lib/group-turn.js). Quotes are read only through referencesFor (#881); the document turn test reads them too (#880). */
  replyIds?: string[];
  /** One sentence on the asker's uploads here (#1142), set by the group object, never the router. Goes to the model as context. */
  uploadStatus?: string;
  /** The message's forward segments as they arrived (#881). Read only through referencesFor. */
  forwards?: unknown[];
  selected?: { provider: string; id: string };
  backup?: unknown;
}

export interface AttemptRecord {
  provider: string;
  id: string;
  called: boolean;
  /** Set when this tier failed. `authentication` alerts the maintainer (#890). */
  failure?: Failure;
}

export interface GroupTurnResult {
  text: string;
  provider: string;
  model: string;
  fallback: boolean;
  tools: string[];
  attempts: AttemptRecord[];
  skipped: PlanSkip[];
  failure?: Failure;
  /** The chain stopped before a backup because too little of the budget was left. */
  stopped?: "deadline";
  /**
   * #1643: the turn stopped calling tools and answered from what it had (`budget` / `time`),
   * or the deadline still fired after some lookups (`deadline_partial`).
   */
  finalize?: FinalizeReason;
  /** True when a capped turn had no usable model answer and fell back to `toolLimitFallback` (#40). */
  toolLimitFallback?: true;
  /** A tool in this turn returned private material; the answer stays out of public projections. */
  privateKnowledge?: boolean;
  duplicate: boolean;
  aborted: boolean;
}

export interface LoopDeps {
  store: GroupSessionStore;
  secrets: GroupSecrets;
  tools: readonly HostTool[];
  /** Tools built for this turn (#892). Used instead of `tools` when set. */
  toolsFor?: (input: GroupTurnInput) => readonly HostTool[];
  /**
   * The system prompt for this turn's asker (src/group-agent/prompt.ts). `tools` are the names this turn offers
   * (allowed ∩ built, plus current_model), for the persona's tool notes (#1155). Defaults to defaultSystemPrompt.
   */
  systemPromptFor?: (input: GroupTurnInput, tools: readonly string[]) => Promise<string>;
  /** Reads what this turn quotes or forwards (src/group-agent/references.ts); `room` is see_image's free slots. */
  referencesFor?: (input: GroupTurnInput, room: number) => Promise<TurnReferences>;
  /** The group's recent lines and the bot's recent answers (src/group-agent/recent-chat.ts); `shown` are in the QA memory. */
  recentFor?: (input: GroupTurnInput, shown: ReadonlySet<string>) => Promise<RecentGroup>;
  /** The bot's admin list from the copied prompt state (#920). Without it nobody is named Joye. */
  adminsFor?: (input: GroupTurnInput) => Promise<readonly number[]>;
  streamFn: StreamFn;
  now?: () => number;
  /** REPORT_TIME_ZONE: the calendar of the turn's time line and background times (#1152). Default Asia/Shanghai. */
  zone?: string;
  policy?: QueuePolicy;
  signal?: AbortSignal;
  /** Set only when MODEL_VIA_AI_GATEWAY is on and fully configured. Absent means direct calls. */
  gateway?: GatewayConfig;
  gatewayFallback?: "missing_token" | "missing_gateway";
  /** One line when the switch is on but the gateway cannot be used (no secret values). */
  log?: (event: string, data: Record<string, unknown>) => void;
  /** Called before each backup tier. Defaults to the full budget. */
  remaining?: () => number;
  /** A document turn's tool names instead of the role's (#880, src/group-agent/documents.ts). */
  allowedTools?: readonly string[];
  /** A document turn's earlier context instead of the stored memory (#880). */
  contextFor?: (input: GroupTurnInput) => Promise<string>;
  /** The request's tool effects (the group object's RequestBudget, #885). A fresh set when absent. */
  effects?: ToolEffects;
  /** Called when send_group_message starts, so a deadline does not add a second message. */
  onSendStart?: () => void;
  /** Timers for the no-progress watch. Defaults to the wall clock. */
  clock?: Clock;
  /**
   * #1036: reads this turn's images (turn-images.ts imageReader) so they go into the first user message as image
   * blocks. Without it the turn carries no images and only see_image can read them.
   */
  imageReaderFor?: (input: GroupTurnInput) => ImageReader | undefined;
  /** Filled with the system prompt, the prompt and each attempt's messages and raw error (#961, turn-log.ts). */
  trace?: TurnTrace;
  /**
   * #1643: one tool-call budget for every attempt of this turn, backup included. The group object creates it
   * so a deadline notice can quote the same excerpts. Absent (trace replay): runAttempt builds one for itself.
   */
  toolBudget?: GroupToolBudget;
  /** The asker's nickname for the capped-turn reply prefix (#1669). Absent: 「某位群友」. */
  askerNick?: string;
  /**
   * #1171: the summary the group's current segment carries (compaction.ts carriedSummary), its label rendered with the
   * turn's clock. Not read for a document turn.
   */
  summaryFor?: (input: GroupTurnInput, clock: TurnClock) => Promise<string | undefined>;
  /** #1171 step 2: what the asker's QA memory left out this turn (turn-prompt.ts memoryText). Not for a document turn. */
  onMemoryOverflow?: (overflow: MemoryOverflow) => void;
  /**
   * #1157: the asker's own profile block for this group, or undefined (switch off, no facts, no asker). Only the
   * asker's own facts; a failed read is no block. Not read for a document turn. The trace keeps the count only.
   */
  profileFor?: (input: GroupTurnInput) => Promise<{ text: string; count: number } | undefined>;
  /**
   * Where runGroupRaw sends each call's trace (src/observability/exporter.ts). A group
   * turn's trace is sent by the group object from `trace.export`. Absent: no trace.
   */
  traces?: TraceSink;
}

function assistantText(message: { content?: { type?: string; text?: string }[] } | undefined): string {
  return (message?.content ?? []).filter(block => block.type === "text").map(block => block.text ?? "").join("").trim();
}


export function storedFrom(result: Pick<GroupTurnResult, "text" | "provider" | "model" | "fallback" | "tools" | "failure" | "privateKnowledge">) {
  return { answer: result.text, provider: result.provider, model: result.model, fallback: result.fallback, tools: result.tools, ...(result.failure ? { failure: result.failure } : {}), ...(result.privateKnowledge ? { privateKnowledge: true } : {}) };
}

function fromStored(row: StoredTurn, skipped: PlanSkip[] = []): GroupTurnResult {
  return {
    text: row.answer,
    provider: row.provider,
    model: row.model,
    fallback: row.fallback,
    tools: [...row.tools],
    attempts: row.provider ? [{ provider: row.provider, id: row.model, called: false }] : [],
    skipped,
    ...(row.failure ? { failure: row.failure as Failure } : {}),
    duplicate: true,
    aborted: false,
  };
}

interface Route {
  baseUrl: string;
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  viaGateway: boolean;
  keyOnRequest?: true;
}

async function routeFor(model: CatalogModel, deps: Pick<LoopDeps, "gateway">, groupId: string, task: GatewayTask): Promise<Route> {
  const baseUrl = gatewayBaseUrl(deps.gateway, model.provider);
  if (!deps.gateway || !baseUrl) return { baseUrl: model.baseUrl, viaGateway: false };
  const group = await groupLabel(groupId, deps.gateway.salt);
  const headers = gatewayHeaders(deps.gateway, { group, task }, { ...(gatewayPricedByCatalog(model.provider) ? { cost: gatewayCost(model.provider, model.cost) } : {}), keyInQuery: model.keyOnRequest });
  // keyOnRequest: the Worker's key goes with the request (no BYOK, #722), moved into the URL by keyInQueryFetch.
  if (model.keyOnRequest) {
    ensureKeyInQueryFetch();
    return { baseUrl, headers, viaGateway: true, keyOnRequest: true };
  }
  return { baseUrl, headers, fetch: withoutProviderAuth(), viaGateway: true };
}

function withRoute(options: Parameters<StreamFn>[2], route: Route): Parameters<StreamFn>[2] {
  if (!route.headers) return options;
  return { ...options, headers: { ...options?.headers, ...route.headers }, ...(route.fetch ? { fetch: route.fetch } : {}) };
}

/** Through the gateway the stored key is used, so no provider secret is needed (#722), except for keyOnRequest models. */
function apiKeyFor(route: Route, secret: string | undefined): string | undefined {
  return route.viaGateway && !route.keyOnRequest ? BYOK_PLACEHOLDER : secret;
}

/**
 * #960: an upstream error that providerFailure does not classify is a refusal only when its text names content
 * moderation (OpenAI-style content_filter, a content policy, DeepSeek's "Content Exists Risk", safety, moderation).
 * Anything else (a stopped plan, an odd status) is a service failure and the backup chain runs. Differs from the bot,
 * which stops on every unclassified error.
 */
const MODERATION = /content[_\s-]?(?:filter|policy)|content exists risk|\bsafety\b|moderation/i;
export function contentRefusal(message: string): boolean {
  return MODERATION.test(message);
}

/**
 * #988: a tier that cannot be called because it has no Worker secret (without the gateway, or a keyOnRequest model). One
 * line naming the secret (never a value) and the tier this chain moves to, so the switch is never silent. The chain
 * only moves along the configured backups; no other provider is tried in its place.
 */
function logUnavailable(deps: Pick<LoopDeps, "log">, model: CatalogModel, secret: string, index: number, attempts: readonly CatalogModel[]) {
  const next = attempts[index + 1];
  deps.log?.("group_model_unavailable", { provider: model.provider, model: model.id, reason: "missing_secret", secret, tier: index === 0 ? "primary" : "backup", next: next ? `${next.provider}/${next.id}` : null });
}

interface AttemptOutcome {
  text: string; failure?: Failure; refusal: boolean; tools: string[]; sendStarted: boolean; called: boolean; trace: AttemptTrace;
  /** Set when the call could not run without its Worker secret (#988). */ unavailable?: true; finalize?: FinalizeReason; toolLimitFallback?: true;
  /** The trace export's copy: the same attempt with its system prompt, tool definitions, parameters and timing. */
  traced: TracedAttempt;
}

/** What the export adds to an attempt's trace. */
function tracedAttempt(trace: AttemptTrace, extra: Pick<TracedAttempt, "system" | "tools" | "params" | "timing">): TracedAttempt {
  return { ...trace, ...extra };
}

/** One model attempt on a fixed prompt. Exported only for the trace replay (eval/trace-replay.ts, #1153). */
export async function runAttempt(model: CatalogModel, prompt: string, tools: HostTool[], deps: LoopDeps, allowed: readonly string[], effects: ToolEffects, groupId: string, system: string, images: readonly ImageBlock[] = []): Promise<AttemptOutcome> {
  const names = new Set(allowed);
  const called: string[] = [];
  let sendStarted = false;
  const attempt = effects.attempt();
  // #1643: the turn's budget when the object passed one, otherwise this attempt's own (trace replay).
  const toolBudget = deps.toolBudget ?? groupToolBudget();
  // current_model names this attempt's model, so it is built here, per attempt, like the bot's createModelAwareness.
  const offered = [...tools.filter(tool => names.has(tool.name)), currentModelTool(model)];
  // The trace export's timing: each request, each reply, each tool call.
  const clock = new AttemptClock(deps.now);
  const agentTools: AgentTool[] = offered.map(tool => {
    const wrapped: AgentTool = {
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      execute: async (id: string, params: unknown, signal?: AbortSignal) => {
        if (tool.name === "send_group_message") { sendStarted = true; deps.onSendStart?.(); }
        const settle = attempt.start(id, tool.effect, tool);
        called.push(tool.name);
        const args = params && typeof params === "object" ? params as Record<string, unknown> : {};
        try {
          const result = await tool.execute(id, args, signal);
          settle(result?.isError !== true);
          // Read results are what a later excerpt can quote. A write's own text is not a finding.
          if (tool.name !== "current_model" && (tool.effect === "read" || tool.effect === "external_read") && result?.isError !== true) {
            const found = result.content.filter(block => block.type === "text").map(block => block.text).join(" ");
            if (found.trim()) toolBudget.note(found);
          }
          return { content: result.content, details: {}, isError: result.isError === true };
        } catch (error) {
          settle(false);
          throw error;
        }
      },
    };
    return declareToolEffect(wrapped, tool.effect, "group host tool");
  });
  const route = await routeFor(model, deps, groupId, "group-turn");
  const secret = apiKeyFor(route, deps.secrets.get(model.secret));
  const agentModel = toAgentModel(model, route.baseUrl);
  const systemPrompt = withModelIdentity(system, model);
  const definitions = offered.map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
  const done = (outcome: Omit<AttemptOutcome, "traced">): AttemptOutcome => ({
    ...outcome,
    traced: tracedAttempt(outcome.trace, { system: systemPrompt, tools: definitions, params: { reasoning: groupThinkingLevel(agentModel), max_tokens: model.maxTokens }, timing: clock.close() }),
  });
  if (!secret) return done({ text: "", failure: "authentication", refusal: false, tools: called, sendStarted, called: false, unavailable: true, trace: { provider: model.provider, id: model.id, called: false, failure: "authentication", error: `missing secret ${model.secret}`, messages: [] } });
  const stream: StreamFn = (requestModel, context, options) => {
    const effort = groupThinkingLevel(requestModel);
    return deps.streamFn(requestModel, context, withRoute(effort ? { ...options, reasoning: effort } : options, route));
  };
  const agent = new Agent({
    streamFn: clock.stream(stream),
    getApiKey: () => secret,
    initialState: { systemPrompt, model: agentModel, tools: agentTools },
    // Block the call, let the model answer once, then stop.
    beforeToolCall: async () => {
      const decision = toolBudget.decide(deps.remaining?.());
      if (decision.run) return;
      return { block: true, terminate: decision.terminate, reason: decision.message };
    },
    finishTurn: (): { action: "end" } | undefined => {
      if (!toolBudget.finalize) return;
      if (toolBudget.prompted) return { action: "end" };
      toolBudget.prompt();
    },
  });
  if (deps.signal?.aborted) return done({ text: "", failure: "service", refusal: false, tools: called, sendStarted, called: false, trace: { provider: model.provider, id: model.id, called: false, failure: "service", messages: [] } });
  // Like the bot (brain.ts): no model output aborts this attempt as no_progress (the model's first-output allowance
  // for each turn's first output, 20 s between outputs after that), and the request deadline aborts it too.
  // Time spent inside a tool does not count as no progress.
  let progressFailure = false;
  const policy = deps.policy ?? initialPolicy;
  const watch = new ProgressWatch(deps.clock ?? wallClock, { firstMs: firstProgressMsFor(policy, model.firstProgressMs), idleMs: policy.progressMs }, () => { progressFailure = true; agent.abort(); });
  const unsubscribe = agent.subscribe(event => watch.event(event));
  const unsubscribeClock = agent.subscribe(clock.event);
  const cancel = () => agent.abort();
  deps.signal?.addEventListener("abort", cancel, { once: true });
  try {
    watch.start();
    // #1036: the turn's images in the first user message, like the bot's native images. Every catalog model reads them.
    await agent.prompt(prompt, images.length && model.input.includes("image") ? [...images] : undefined);
  } finally {
    watch.stop();
    unsubscribe();
    unsubscribeClock();
    clock.close();
    deps.signal?.removeEventListener("abort", cancel);
  }
  attempt.close();
  const messages = agent.state.messages as { role?: string; stopReason?: string; errorMessage?: string; content?: { type?: string; text?: string }[] }[];
  const last = [...messages].reverse().find(message => message.role === "assistant");
  // The raw error text goes only to the trace and the log line (#961), never into a notice or the answer.
  const error = last?.stopReason === "error" ? String(last.errorMessage ?? "") : undefined;
  const trace = (failure?: Failure, refused?: boolean): AttemptTrace => {
    const http = error === undefined ? undefined : httpStatus(error);
    return {
      provider: model.provider, id: model.id, called: true, ...(failure ? { failure } : {}), ...(refused ? { refused: true } : {}),
      ...(error !== undefined ? { error, ...(http ? { http } : {}) } : {}), ...(last?.stopReason ? { stopReason: last.stopReason } : {}), messages: [...messages],
    };
  };
  const base = { refusal: false, tools: called, sendStarted, called: true };
  // A deadline with lookups already back is not a bare retry: the object sends the excerpt. /stop is not that path.
  const deadlinePartial = deps.signal?.aborted && abortedByDeadline(deps.signal) && toolBudget.findings.length ? "deadline_partial" as const : undefined;
  if (progressFailure) return done({ text: "", failure: "no_progress", ...base, trace: trace("no_progress") });
  if (deps.signal?.aborted) return done({ text: "", failure: "service", ...base, ...(deadlinePartial ? { finalize: deadlinePartial } : {}), trace: trace("service") });
  const safe = gatewayQuota(sdkErrorEnvelope(last ?? {}), route.viaGateway, String(last?.errorMessage ?? ""));
  if (safe) {
    const classified = providerFailure(safe);
    const refused = !classified && contentRefusal(error ?? "");
    const failure = classified ?? (refused ? undefined : "service");
    return done({ text: "", failure, refusal: refused, tools: called, sendStarted, called: true, trace: trace(failure, refused) });
  }
  const text = assistantText(last);
  const stillCalling = (last?.content ?? []).some(block => block.type === "toolCall");
  // #1669: a capped turn sends one usable reply, or one sentence that still names the asker.
  // Tool excerpts stay out of the group. The deadline path does not reach here (it returned above).
  if (toolBudget.finalize) {
    const prose = messages.filter(message => message.role === "assistant").map(message => assistantText(message));
    const settled = settleToolLimitResult(prose, deps.askerNick);
    return done({ text: settled.text, ...base, finalize: toolBudget.finalize, ...(settled.fallback ? { toolLimitFallback: true as const } : {}), trace: trace() });
  }
  if (!stillCalling && text) return done({ text, ...base, trace: trace() });
  if (!text) return done({ text: "", failure: "service", ...base, trace: trace("service") });
  return done({ text, ...base, trace: trace() });
}

/** Claim the turn, run the loop, and finish the row. A repeated id does not call the model. */
export async function runGroupTurn(input: GroupTurnInput, deps: LoopDeps): Promise<GroupTurnResult> {
  const at = input.at ?? new Date(deps.now?.() ?? Date.now()).toISOString();
  const created = await deps.store.claim(input.groupId, { id: input.turnId, at, question: input.question, userId: input.userId });
  if (!created) return fromStored((await deps.store.find(input.groupId, input.turnId))!);
  try {
    const result = await executeClaimedTurn(input, deps);
    await deps.store.finish(input.groupId, input.turnId, storedFrom(result));
    return { ...result, duplicate: false, aborted: false };
  } catch (error) {
    await deps.store.finish(input.groupId, input.turnId, { answer: "", provider: "", model: "", fallback: false, tools: [], failure: "service" }).catch(() => {});
    throw error;
  }
}

/** The row is already claimed. Used by the Durable Object after it has accepted the turn. */
export async function executeClaimedTurn(input: GroupTurnInput, deps: LoopDeps): Promise<Omit<GroupTurnResult, "duplicate" | "aborted">> {
  const role = input.role ?? "member";
  // #1152: one clock for the turn's time line and its background times; the time goes in the user message only.
  const clock = { now: deps.now?.() ?? Date.now(), zone: validTimeZone(deps.zone) };
  // A document turn (#880) brings its own context instead of the QA memory, and no group chat: the bot's document round.
  const documentContext = deps.contextFor ? await deps.contextFor(input) : undefined;
  const memory = documentContext !== undefined
    ? { text: documentContext, shown: new Set<string>() }
    : memoryText(await deps.store.load(input.groupId, input.userId), input.userId ? await deps.store.retainedCount?.(input.groupId, input.userId) : undefined, clock);
  if ("omitted" in memory) deps.onMemoryOverflow?.({ omitted: memory.omitted, droppedTokens: memory.droppedTokens });
  const references = (input.replyIds?.length || input.forwards?.length) && deps.referencesFor
    ? await deps.referencesFor(input, Math.max(0, IMAGE_SLOTS - (input.imageFiles?.length ?? 0))).catch(unreadReferences)
    : undefined;
  // Images in the quoted message join this message's own for see_image, like the bot's reference images.
  const turn: GroupTurnInput = references?.imageFiles.length
    ? {
      ...input, imageFiles: [...(input.imageFiles ?? []), ...references.imageFiles], images: (input.images ?? 0) + references.imageFiles.length,
      imageMessageIds: [...(input.imageFiles ?? []).map((_, i) => input.imageMessageIds?.[i] ?? ""), ...references.imageMessageIds],
      imageSources: [...(input.imageFiles ?? []).map((_, i): ImageSource => input.imageSources?.[i] ?? "message"), ...references.imageFiles.map((): ImageSource => "quote")],
    }
    : input;
  // #1036: the images go into the first user message; the model does not have to call see_image for them.
  const refs = turnImageRefs(turn);
  const reader = refs.length ? deps.imageReaderFor?.(turn) : undefined;
  // Without a reader (no MEDIA_BUCKET) the images are named as unread, so the model never takes them for absent.
  const images: TurnImages | undefined = !refs.length ? undefined : reader ? await readTurnImages(refs, reader, { signal: deps.signal }) : unreadImages(refs, "no_reader");
  for (const [i, got] of (images?.results ?? []).entries()) {
    if ("unread" in got) deps.log?.("group_turn_image_unread", { turnId: input.turnId, image: i + 1, source: refs[i]!.source, ...got.unread.failure });
  }
  // An unreadable archive is no background, as the bot answers when its log cannot be read.
  const recent = documentContext === undefined && deps.recentFor ? await deps.recentFor(input, memory.shown).catch(() => { deps.log?.("group_recent_unavailable", {}); return undefined; }) : undefined;
  const asker = Number(input.userId);
  const admins = deps.adminsFor ? await deps.adminsFor(input).catch(() => []) : [];
  const label = groupTurnLabel(Number.isSafeInteger(asker) && asker > 0 ? asker : undefined, input.nick, admins);
  const unread = [unreadNote(directUnread(Array.isArray(input.otherSegments) ? input.otherSegments : [])), input.uploadStatus].filter(Boolean).join("\n");
  const summary = documentContext === undefined && deps.summaryFor ? await deps.summaryFor(input, clock).catch(() => { deps.log?.("group_summary_unavailable", {}); return undefined; }) : undefined;
  const profile = documentContext === undefined && input.userId && deps.profileFor ? await deps.profileFor(input).catch(() => { deps.log?.("group_profile_unavailable", {}); return undefined; }) : undefined;
  const prompt = turnPrompt({ chat: recent?.chat, summary, memory: memory.text, answers: recent?.answers, references: references?.prompt, unread, time: currentTimeNote(clock), images: images ? imageStatusNote(images) : undefined, ...(profile ? { profile: profile.text } : {}), label, question: input.question });
  if (deps.gatewayFallback) deps.log?.("ai_gateway_direct", { reason: deps.gatewayFallback });
  const policy = deps.policy ?? initialPolicy;
  const floor = fallbackFloorMs(policy);
  const effects = deps.effects ?? new ToolEffects();
  // One counter for the whole turn, so a backup cannot spend another full cap.
  const toolBudget = deps.toolBudget ?? groupToolBudget();
  const attemptDeps: LoopDeps = { ...deps, toolBudget, askerNick: input.nick };
  // A private result marks the whole turn, whichever attempt read it (the bot's request-scoped privacy marker).
  let privateKnowledge = false;
  const hostTools = (deps.toolsFor ? deps.toolsFor(turn) : deps.tools).map((tool): HostTool => ({
    ...tool,
    async execute(id, params, signal) {
      const result = await tool.execute(id, params, signal);
      if (result?.privateKnowledge === true) privateKnowledge = true;
      for (const failure of result?.failures ?? []) {
        if (deps.trace) (deps.trace.toolFailures ??= []).push({ tool: tool.name, ...failure });
        deps.log?.("group_tool_failure", { turnId: input.turnId, tool: tool.name, ...failure });
      }
      return result;
    },
  }));
  const marked = () => privateKnowledge ? { privateKnowledge: true } : {};
  const allowed = deps.allowedTools ?? turnToolNames(role);
  // #1155: the persona notes only what the model can call. runAttempt offers the same set and adds current_model.
  const offered = [...new Set([...hostTools.filter(tool => allowed.includes(tool.name)).map(tool => tool.name), "current_model"])];
  const system = deps.systemPromptFor ? await deps.systemPromptFor(input, offered) : defaultSystemPrompt(offered);
  const plan = planGroupModels({ selected: input.selected, backup: input.backup, text: prompt + system, images: turn.images ?? 0 });
  // #1157: the trace (kept 30 days) records how many facts went in, never their text; a later delete must not linger there.
  const traced = <T>(value: T): T => profile ? withoutBlock(value, profile.text, profilePlaceholder(profile.count)) : value;
  if (deps.trace) {
    deps.trace.system = system; deps.trace.prompt = traced(prompt); if (profile) deps.trace.profile = { facts: profile.count };
    // The Langfuse export keeps the prompt as the model saw it, profile block included.
    deps.trace.export = { prompt, role, attempts: [] };
  }
  // #1036: whether the turn had images, how each was read, and whether see_image was there and called. Every turn.
  const imageRecord = imageTrace(images, { offered: hostTools.some(tool => tool.name === "see_image") && allowed.includes("see_image"), called: false });
  if (deps.trace) deps.trace.images = imageRecord;
  const attempts: AttemptRecord[] = [];
  const tools: string[] = [];
  let lastFailure: Failure | undefined;
  let finalize: FinalizeReason | undefined;
  const pack = <T extends Omit<GroupTurnResult, "duplicate" | "aborted">>(result: T): T => {
    const reason = result.finalize ?? finalize;
    const packed = reason ? { ...result, finalize: reason } : result;
    if (packed.finalize) deps.log?.("group_turn_finalize", { reason: packed.finalize, tools: packed.tools.length });
    return packed;
  };
  let provider = "";
  let modelId = "";
  let fallback = false;
  let sendStarted = false;
  for (const [index, model] of plan.attempts.entries()) {
    if (deps.signal?.aborted) break;
    const remaining = deps.remaining?.() ?? policy.totalMs;
    if (index > 0 && remaining < floor && !sendStarted && effects.snapshot().replayAllowed) {
      return pack({ text: "", provider, model: modelId, fallback, tools, attempts, skipped: plan.skipped, stopped: "deadline", ...(lastFailure ? { failure: lastFailure } : {}) });
    }
    if (index > 0 && (remaining < floor || sendStarted || !effects.snapshot().replayAllowed)) break;
    if (remaining <= 0) break;
    const outcome = await runAttempt(model, prompt, hostTools, attemptDeps, allowed, effects, input.groupId, system, images?.blocks);
    attempts.push({ provider: model.provider, id: model.id, called: outcome.called, ...(outcome.failure ? { failure: outcome.failure } : {}) });
    deps.trace?.attempts.push(traced(outcome.trace));
    deps.trace?.export?.attempts.push(outcome.traced);
    if (outcome.unavailable) logUnavailable(deps, model, model.secret, index, plan.attempts);
    else if (outcome.trace.error !== undefined) {
      deps.log?.("group_attempt_error", { provider: model.provider, model: model.id, failure: outcome.failure, ...(outcome.refusal ? { refused: true } : {}), http: outcome.trace.http, message: outcome.trace.error.slice(0, 300) });
    }
    tools.push(...outcome.tools);
    imageRecord.seeImage.called = tools.includes("see_image");
    sendStarted ||= outcome.sendStarted;
    provider = model.provider;
    modelId = model.id;
    if (outcome.finalize) finalize = outcome.finalize;
    if (index > 0) fallback = true;
    if (outcome.refusal) return pack({ text: "", provider, model: modelId, fallback, tools, attempts, skipped: plan.skipped, ...marked() });
    if (!outcome.failure) return pack({ text: outcome.text, provider, model: modelId, fallback, tools, attempts, skipped: plan.skipped, ...(outcome.finalize ? { finalize: outcome.finalize } : {}), ...(outcome.toolLimitFallback ? { toolLimitFallback: true as const } : {}), ...marked() });
    lastFailure = outcome.failure;
  }
  return pack({ text: "", provider, model: modelId, fallback, tools, attempts, skipped: plan.skipped, ...(lastFailure ? { failure: lastFailure } : {}), ...marked() });
}

/**
 * The fixed notice for a turn that gave no answer (#918), chosen like the bot's protectedAsk: only from
 * host codes (user-notice.ts), never from model or tool text. Undefined when there is an answer.
 */
export function turnNotice(result: Pick<GroupTurnResult, "text" | "failure" | "stopped">, effects: ReturnType<ToolEffects["snapshot"]>, sendStarted: boolean): string | undefined {
  if (result.text && !result.failure) return undefined;
  if (sendStarted) return userNotice("send_uncertain");
  if (effects.effects === "write" || effects.effects === "unknown") return uncertainOperationNotice(result.failure, effects.writes ? "write" : "unknown");
  if (result.stopped) return userNotice("deadline");
  // No failure and no text: the model's own refusal or an unclassified error, which the bot reports as incomplete.
  return userNotice(modelNoticeCode(result.failure));
}

export type RawReasoning = "low" | "medium" | "high" | "xhigh";

function rawReasoningFor(model: { provider: string; id: string }, requested: RawReasoning | undefined): RawReasoning | undefined {
  if (!requested) return undefined;
  // Gemini 4 Hydrogen takes every level up to xhigh (google-ai-studio.ts geminiThinkingLevel).
  if (model.provider === "google-ai-studio") return requested;
  if (model.provider === "vercel-gateway") return requested === "xhigh" ? "high" : requested;
  return undefined;
}

/** What a caller of runGroupRaw tells its trace. */
export interface RawTraceInfo {
  /** dream, profile, knowledge, entries, topics, picks, report, review, compact, interview; "raw" when absent. */
  kind?: string;
  /** Anything that says what the call was for: the job's group, its item ids. */
  metadata?: Record<string, unknown>;
}

export interface RawInput { system: string; user: string; selected?: { provider: string; id: string }; backup?: unknown; groupId?: string; reasoning?: RawReasoning; trace?: RawTraceInfo }
type RawDeps = Omit<LoopDeps, "store" | "tools" | "toolsFor">;
type RawResult = Omit<GroupTurnResult, "duplicate">;

const thrownText = (error: unknown) => String((error as Error)?.message ?? error).slice(0, 500);

/**
 * Same chain as a group turn, without tools and without a session row. With `deps.traces`, every call leaves one
 * trace: the whole system prompt and user message, each attempt's messages (thinking included) and timing, the result.
 */
export async function runGroupRaw(input: RawInput, deps: RawDeps): Promise<RawResult> {
  const started = deps.now?.() ?? Date.now();
  const attempts: TracedAttempt[] = [];
  let result: RawResult | undefined;
  let thrown: unknown;
  try {
    result = await rawChain(input, deps, attempts);
    return result;
  } catch (error) {
    thrown = error;
    throw error;
  } finally {
    if (deps.traces) {
      const kind = input.trace?.kind ?? "raw";
      const failed = thrown !== undefined ? thrownText(thrown) : result && (!result.text || result.failure) ? (result.failure ?? "no text") : undefined;
      deps.traces.call({
        kind, start: started, end: deps.now?.() ?? Date.now(), type: "chain",
        session: `${kind}:${localDay(started, deps.zone)}`,
        input: { system: input.system, user: input.user, ...(input.reasoning ? { reasoning: input.reasoning } : {}), ...(input.selected ? { selected: input.selected } : {}), ...(input.backup !== undefined ? { backup: input.backup } : {}) },
        output: result ? { text: result.text, provider: result.provider, model: result.model, fallback: result.fallback, ...(result.failure ? { failure: result.failure } : {}) } : { error: failed },
        metadata: { ...input.trace?.metadata, ...(input.groupId ? { group: input.groupId } : {}), ...(result?.skipped.length ? { skipped: result.skipped } : {}) },
        tags: [kind, ...(result?.model ? [result.model] : []), ...(failed ? ["failed"] : [])],
        ...(failed ? { error: failed } : {}),
        system: input.system,
        attempts,
      }).catch(() => {});
    }
  }
}

async function rawChain(input: RawInput, deps: RawDeps, traced: TracedAttempt[]): Promise<RawResult> {
  const prompt = input.user;
  const plan = planGroupModels({ selected: input.selected, backup: input.backup, text: input.system + prompt, images: 0 });
  if (deps.gatewayFallback) deps.log?.("ai_gateway_direct", { reason: deps.gatewayFallback });
  const policy = deps.policy ?? initialPolicy;
  const floor = fallbackFloorMs(policy);
  const attempts: AttemptRecord[] = [];
  let lastFailure: Failure | undefined;
  let provider = "";
  let modelId = "";
  let fallback = false;
  for (const [index, model] of plan.attempts.entries()) {
    const remaining = deps.remaining?.() ?? policy.totalMs;
    if (index > 0 && remaining < floor) break;
    if (remaining <= 0) break;
    const route = await routeFor(model, deps, input.groupId ?? "", "group-raw");
    const secret = apiKeyFor(route, deps.secrets.get(model.secret));
    attempts.push({ provider: model.provider, id: model.id, called: !!secret });
    provider = model.provider;
    modelId = model.id;
    if (index > 0) fallback = true;
    if (!secret) {
      traced.push({ provider: model.provider, id: model.id, called: false, failure: "authentication", error: `missing secret ${model.secret}`, messages: [] });
      logUnavailable(deps, model, model.secret, index, plan.attempts); lastFailure = "authentication"; continue;
    }
    const effort = rawReasoningFor(model, input.reasoning);
    const clock = new AttemptClock(deps.now);
    const stream: StreamFn = (requestModel, context, options) => deps.streamFn(requestModel, context, withRoute(effort ? { ...options, reasoning: effort } : options, route));
    const agent = new Agent({
      streamFn: clock.stream(stream),
      getApiKey: () => secret,
      initialState: { systemPrompt: input.system, model: toAgentModel(model, route.baseUrl), tools: [] },
    });
    const unsubscribe = agent.subscribe(clock.event);
    try {
      await agent.prompt(prompt);
    } finally {
      unsubscribe();
      clock.close();
    }
    const messages = agent.state.messages as { role?: string; stopReason?: string; errorMessage?: string; content?: { type?: string; text?: string }[] }[];
    const last = [...messages].reverse().find(message => message.role === "assistant");
    const error = last?.stopReason === "error" ? String(last.errorMessage ?? "") : undefined;
    const http = error === undefined ? undefined : httpStatus(error);
    const record = (failure?: Failure, refused?: boolean) => traced.push({
      provider: model.provider, id: model.id, called: true, ...(failure ? { failure } : {}), ...(refused ? { refused: true } : {}),
      ...(error !== undefined ? { error, ...(http ? { http } : {}) } : {}), ...(last?.stopReason ? { stopReason: last.stopReason } : {}),
      messages: [...messages], params: { ...(effort ? { reasoning: effort } : {}), max_tokens: model.maxTokens }, timing: clock.timing,
    });
    const safe = gatewayQuota(sdkErrorEnvelope(last ?? {}), route.viaGateway, String(last?.errorMessage ?? ""));
    if (safe) {
      const failure = providerFailure(safe);
      if (!failure && contentRefusal(String(last?.errorMessage ?? ""))) {
        record(undefined, true);
        return { text: "", provider, model: modelId, fallback, tools: [], attempts, skipped: plan.skipped, aborted: false };
      }
      lastFailure = failure ?? "service";
      record(lastFailure);
      continue;
    }
    const text = assistantText(last);
    if (!text) { lastFailure = "service"; record("service"); continue; }
    record();
    return { text, provider, model: modelId, fallback, tools: [], attempts, skipped: plan.skipped, aborted: false };
  }
  return { text: "", provider, model: modelId, fallback, tools: [], attempts, skipped: plan.skipped, aborted: false, ...(lastFailure ? { failure: lastFailure } : {}) };
}

/** The per-turn log line (no question or answer text): attempts, skipped models, failure, whether text came back. */
export function turnResultLog(result: Pick<GroupTurnResult, "text" | "failure" | "stopped" | "finalize" | "attempts" | "skipped" | "provider" | "model" | "fallback">) {
  return {
    event: "group_turn_result",
    answered: !!result.text && !result.failure,
    provider: result.provider || undefined,
    model: result.model || undefined,
    fallback: result.fallback || undefined,
    failure: result.failure,
    stopped: result.stopped,
    ...(result.finalize ? { finalize: result.finalize } : {}),
    attempts: result.attempts.map(a => ({ provider: a.provider, id: a.id, called: a.called, ...(a.failure ? { failure: a.failure } : {}) })),
    skipped: result.skipped?.length ? result.skipped : undefined,
  };
}
