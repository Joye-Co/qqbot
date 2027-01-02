/**
 * One Durable Object per group. It runs the agent loop and does not call ctx.storage.
 * New namespaces have to be SQLite-backed; that database is unused.
 * With DB bound, turns and memory are in D1 (#330 tables); with ROUTER bound, the answer is sent
 * through the routing object, which only lets it out for a group on CLOUD_GROUPS (#723).
 * POST /ingest (#334) takes every group message the router hands over and stores it like the bot does:
 * raw rows to SESSION_BUCKET segments, dashboard rows to D1 (src/group-agent/ingest.ts). Delivered answers
 * are ingested here as bot rows. Still nothing in ctx.storage. #1019 counts ingest failures and unanswered
 * @ mentions in D1 (not this object's storage) and alerts through the same webhook.
 * /ingest also records each member's latest image
 * message in D1, which a later question about "this picture" reads (#973, recent-images.ts).
 * Tools are built per turn from env (src/group-agent/host-tools.ts, #892); the platform passes only (ctx, env).
 * The asker's role is read from the admin lists in D1 group_prompt_state each turn (#875); a role in the body is ignored.
 * Turns are queued like the bot's protected groups (#885): one active turn,
 * at most 3 waiting (1 per asker), 30 s wait, 90 s budget, 20 s no-progress, with the bot's notices.
 * A turn still running 300 s after it started gives up the queue so later @ are not stuck behind it.
 * POST /control (#877): /stop aborts the running turn, /compact (or /reset-context, #1171) drops queued turns, then
 * summarizes the segment into D1 (compaction.ts) and advances the group's epoch. Both bypass the queue; a group
 * manager or admin by the D1 lists, others are ignored without a reply. #1171 step 2: after an answered turn whose
 * asker's QA memory overflowed, the overflow is compacted into the segment's rolling summary in the background
 * (compaction.ts autoCompact), on the same chain as /compact, never in the turn's way.
 * #961: every queued turn, answered or not, leaves a D1 row and a D1 trace (#990, turn-log.ts); log lines go to the console.
 * #1157: with MEMBER_PROFILES=on each turn carries the asker's own profile facts for this group, read from D1
 * (src/profiles/facts.ts); the trace keeps their count only.
 */
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { geminiStream } from "../google-ai-studio-stream.js";
import { museStream } from "../meta-muse-stream.js";
import type { Model } from "@earendil-works/pi-ai";
import { modelAvailability } from "./model-availability.js";
import { D1GroupSessionStore, MemoryGroupSessionStore, type Delivery, type FinishPatch, type GroupSessionStore } from "./session-store.js";
import { deliveryFailure, routerDelivery, type DeliverFn, type DeliveryResult, type RouterNamespace } from "./deliver.js";
import { d1Sql, type D1Like } from "../db/sql.js";
import { r2SegmentBucket, type R2BindingLike, type SegmentBucket } from "../sessions/r2-segments.js";
import { applyGroupFeedback, answerTextOf, recordAnswerMessages } from "./answer-feedback.js";
import { feedbackIntent } from "../answer-feedback-rules.js";
import { GroupIngest, IngestStageError, botEntry, entriesFromEvent, groupList, ingestFailureLog } from "./ingest.js";
import { messageMeta } from "./group-messages.js";
import { groupSystemPrompt, readPromptState, type PromptState, protectedGroup } from "./prompt.js";
import { executeClaimedTurn, runGroupRaw, runGroupTurn, storedFrom, turnNotice, turnResultLog, type GroupSecrets, type GroupTurnInput, type GroupTurnResult, type HostTool, type LoopDeps, defaultSystemPrompt } from "./loop.js";
import { groupToolBudget, partialFindings } from "./tool-budget.js";
import { routerReads, turnReferences, type ActFn } from "./references.js";
import { recentGroupFrom } from "./recent-chat.js";
import { CloudDocumentStore, CloudDocuments, DOCUMENT_TOOL_NAMES, routerAct, type CloudDocumentDeps, type DocumentBucket } from "./documents.js";
import { workerPdfParser } from "./pdf-runtime.js";
import { DOCUMENT_RULES } from "../documents-shared.js";
import { createGroupTools, groupFileStore, groupToolDeps, type GroupToolDeps, type GroupToolEnv, type ToolTurn } from "./host-tools.js";
import type { StagedCardImage } from "./card-image.js";
import { CloudGroupFiles } from "./group-files.js";
import { privateKnowledgeTurn } from "./tools.js";
import { createAdminTools, groupRoleFor } from "./admin-tools.js";
import { CloudAnnouncer, announceTarget, type ContentAnnounceEnv } from "./content-announce.js";
import { routerGroupSend } from "./report-steps.js";
import { interviewReply, type FormsDeps } from "./forms-tools.js";
import { reportSite } from "./site.js";
import { INTERVIEW_INGRESS_DIRECT_ONLY, interviewFailure, type Generate } from "../forms/interview-review.js";
import { COMPACT_ACK, COMPACT_EMPTY, COMPACT_FAILED, COMPACT_NO_SUMMARY, STOP_ACK, STOP_NONE } from "../control-command-rules.js";
import { COMPACT_LIMITS, autoCompact, carriedSummary, summarizeSegment, type CompactLimits, type CompactOutcome } from "./compaction.js";
import type { TurnClock } from "../turn-time.js";
import type { MemoryOverflow } from "./turn-prompt.js";
import { isFinalRefusal } from "../refusal-rules.js";
import { NO_REFUSAL, askerBlocked, blocklistCommand, recordRefusal, refusalCommand } from "./refusals.js";
import { entertainmentAlias, readGroupModel, turnModel } from "./group-settings.js";
import type { SqlDb } from "../db/sql.js";
import { effectiveModelSetting, settingModels } from "../model-settings.js";
import { GroupQueue, RequestBudget, wallClock, type Clock } from "../protected-queue.js";
import { initialPolicy, type QueuePolicy } from "../queue-policy.js";
import { TASK_HARD_TIMEOUT_MS } from "../task-deadline.js";
import { GroupAlerts, type AlertEnv } from "./alert.js";
import { GroupWatch } from "./watch.js";
import { explicitForward, fallbackFootnote } from "../reply-presentation.js";
import { publicName } from "../model-awareness-text.js";
import { HOST_FALLBACKS, queueNotice, uncertainOperationNotice, userNotice } from "../user-notice.js";
import { groupLabel } from "./group-label.js";
import { isNoAnswer } from "../knowledge-gap/no-answer.js";
import { GroupTurnLogger, systemTrace, turnLoggerFor, turnStatus, type TurnLogEnv, type TurnTrace } from "./turn-log.js";
import { TraceExporter, traceConfig, type TraceEnv, type TraceTarget } from "../observability/exporter.js";
import { botRecord, eventImages, eventRecord, sniffImage, type ArchiveSink } from "./message-archive.js";
import { GROUP_TURN_KIND, groupTurnKey, groupTurnTrace } from "./turn-trace.js";
import { RecentImages, wantsRecentImages, type RecentImageMessage } from "./recent-images.js";
import { MessageImages, markedImages } from "./message-images.js";
import { imageReader, type MediaBucket } from "./turn-images.js";
import { JOYE_COOLDOWN_MS, JOYE_FALLBACK_TEXT, stageJoyeImage } from "./joye-image.js";
import { groupLiveFacts, profilesOn, renderProfile } from "../profiles/facts.js";

export interface GroupAgentCtx {
  waitUntil?(promise: Promise<unknown>): void;
}

export interface GroupAgentEnv extends AlertEnv, ContentAnnounceEnv, Omit<GroupToolEnv, "DB" | "ROUTER" | "SESSION_BUCKET">, Omit<TurnLogEnv, "DB" | "SESSION_BUCKET">, TraceEnv {
  /** D1 qqbot-database-staging. Without it the store is in memory and lost on eviction. */
  DB?: D1Like;
  /** The routing object in qqbot-connector-staging. Without it nothing is sent. */
  ROUTER?: RouterNamespace;
  /** R2 qqbot-sessions-staging (#541). Raw rows of cloud groups go under cloud-groups/<groupId>/ (#334). */
  SESSION_BUCKET?: R2BindingLike;
  /** Secret, the same value as the staging bot's dashboard.pseudonymSecret. Never in the repository. */
  DASHBOARD_PSEUDONYM_SECRET?: string;
  /** Comma-separated groups whose messages the dashboard keeps (the bot's publicGroupIds). Set in the dashboard. */
  DASHBOARD_GROUPS?: string;
  DEEPSEEK_API_KEY?: string;
  GEMINI_API_KEY?: string;
  META_API_KEY?: string;
  /** The bot's dashboard.publicSiteUrl: links in report and interview replies (#874). */
  REPORT_SITE_URL?: string;
  /** #1157: "on" puts the asker's own profile into each turn (src/profiles/facts.ts profilesOn). */
  MEMBER_PROFILES?: string;
  /** Optional HTTPS URL for the fixed `@bot JOYE` reply image; defaults to DEFAULT_JOYE_IMAGE_URL. */
  JOYE_IMAGE_URL?: string;
}

export interface GroupAgentDeps {
  store?: GroupSessionStore;
  /** The group message archive (message-archive.ts). Defaults to the trace exporter when tracing is configured. */
  archive?: ArchiveSink;
  streamFn?: StreamFn;
  /** Fixed tools for every turn (tests). Without it the tools are built per turn from env (#892). */
  tools?: readonly HostTool[];
  /** Tests: the per-turn tools' sources instead of env. */
  toolDeps?: GroupToolDeps;
  /** Tests: the document reader's sources (#880) instead of DB, ROUTER and MEDIA_BUCKET. */
  documents?: CloudDocumentDeps;
  now?: () => number;
  secrets?: GroupSecrets;
  log?: LoopDeps["log"];
  deliver?: DeliverFn;
  /** Tests: the raw archive without an R2 binding. */
  sessionBucket?: SegmentBucket;
  /** Tests: timers for the queue, the request budget and the no-progress watch. */
  clock?: Clock;
  /** Tests: the alert webhook's fetch (#890). */
  alertFetch?: typeof fetch;
  /** Tests: the #1019 alert tables, without turning on the rest of env.DB. */
  watchSql?: SqlDb;
  /** Tests: the copied prompt state (corrections, entertainment, admins) instead of D1. */
  promptState?: () => Promise<PromptState | undefined>;
  /** Tests: the routing object's /act reads instead of ROUTER (#881). */
  act?: ActFn;
  /** Tests: the per-turn D1 row and trace (#961, #990) instead of GROUP_TURN_LOG with DB. */
  turnLog?: GroupTurnLogger;
  /** Tests: the database of the members' recent images (#973) instead of DB. */
  recentImages?: SqlDb;
  /** Tests: where the relay stored each message image (#1036) instead of DB. */
  messageImages?: MessageImages;
  /** Tests: the compaction's bounds and timeout (#1171). */
  compactLimits?: CompactLimits;
  /** Tests: the member profiles (#1157) instead of DB with MEMBER_PROFILES=on. */
  profiles?: SqlDb;
  /** Tests: where traces and feedback scores go instead of OTLP_ENDPOINT and OTLP_TOKEN. */
  traces?: TraceTarget;
  /** Tests: fetch for the JOYE reply image instead of global fetch. */
  joyeFetch?: typeof fetch;
}

/** The object's log lines as one JSON line each, for Workers Logs and wrangler tail (#961). Never question or answer text. */
export const consoleLog: NonNullable<LoopDeps["log"]> = (event, data) => console.log(JSON.stringify({ event, ...data }));

/** How a queued turn went, for its turn log (#961). Filled as the turn runs. */
interface TurnOutcome {
  result?: Pick<GroupTurnResult, "attempts" | "skipped" | "stopped" | "finalize">;
  notice?: string;
  document?: boolean;
  /** #1463: `delivery_<code>` when the answer was generated but not confirmed sent; the turn's status stays ok. */
  deliveryFailure?: string;
  deliveryInfo?: DeliveryResult;
  error?: string;
  cards?: StagedCardImage[];
}

export function envSecrets(env: GroupAgentEnv): GroupSecrets {
  return {
    get(name) {
      const value = env[name];
      return typeof value === "string" && value.length > 0 ? value : undefined;
    },
  };
}

/** openai-completions, openai-responses (Meta Muse), and Google AI Studio's native API. */
export const defaultStream: StreamFn = (model, context, options) => {
  if (model.api === "google-generative-ai") return geminiStream(model as Model<"google-generative-ai">, context, options);
  if (model.api === "openai-responses") return museStream(model as Model<"openai-responses">, context, options);
  if (model.api !== "openai-completions") throw new Error("unsupported api");
  return streamSimple(model as Model<"openai-completions">, context, options);
};

const turnKey = (input: Pick<GroupTurnInput, "groupId" | "turnId">) => `${input.groupId}:${input.turnId}`;

function publicResult(result: GroupTurnResult | Omit<GroupTurnResult, "duplicate">) {
  return {
    text: result.text,
    provider: result.provider,
    model: result.model,
    fallback: result.fallback,
    tools: result.tools,
    attempts: result.attempts,
    skipped: result.skipped,
    ...(result.failure ? { failure: result.failure } : {}),
    duplicate: "duplicate" in result ? result.duplicate : false,
  };
}

/** What the per-turn tools may know (host-tools.ts ToolTurn), all from the router's turn. */
export function toolTurn(input: GroupTurnInput): ToolTurn {
  const refs = (input as { refs?: unknown[] }).refs;
  return {
    groupId: input.groupId, userId: input.userId, turnId: input.turnId, question: input.question, imageFiles: input.imageFiles,
    ...(input.imageMessageIds ? { imageMessageIds: input.imageMessageIds } : {}), ...(input.imageSources ? { imageSources: input.imageSources } : {}),
    admin: input.role === "admin", ...(refs?.length ? { quoted: true } : {}), ...(input.imageFiles?.length ? { images: input.imageFiles.length } : {}),
  };
}

export class GroupAgent {
  private readonly store: GroupSessionStore;
  private readonly deps: LoopDeps;
  private readonly deliver?: DeliverFn;
  private readonly ingestor: GroupIngest;
  private readonly promptState?: () => Promise<PromptState | undefined>;
  private readonly settingsSql?: SqlDb;
  /** The prompt state read once for a prepared turn: its role, prompt and management tools agree. Keyed by
   *  `groupId:turnId`, not the input object: the turn is shallow-copied after prepare (upload status, quoted images, #54). */
  private readonly turnState = new Map<string, PromptState | undefined>();
  /** Per-turn staged HTML->PNG cards rendered by `render_card_image`, keyed by `<groupId>:<turnId>`. */
  private readonly turnCards = new Map<string, StagedCardImage[]>();
  private acceptChain: Promise<void> = Promise.resolve();
  private readonly clock: Clock;
  private readonly policy: QueuePolicy = initialPolicy;
  private readonly queue: GroupQueue;
  private readonly alerts: GroupAlerts;
  /** #1019. No-ops without D1. Does not use ctx.storage. */
  private readonly watch: GroupWatch;
  private readonly forms?: FormsDeps;
  /** The running turn, so /stop and /compact can abort it (#877). One per group object. */
  private active?: { budget: RequestBudget; halted?: "stopped" | "reset" };
  /** Bumped by every reset: a queued turn accepted before it is dropped without calling the model. */
  private generation = 0;
  /** Command message ids already handled, so a redelivered /compact does not compact twice. */
  private readonly commands = new Set<string>();
  /** When this group last got the JOYE image; repeats inside JOYE_COOLDOWN_MS are consumed without a reply. */
  private joyeAt = Number.NEGATIVE_INFINITY;
  private readonly joyeImageUrl?: string;
  private readonly joyeFetch?: typeof fetch;
  /** #880: with DB and ROUTER bound. MEDIA_BUCKET carries the bytes of larger files. */
  private readonly documents?: CloudDocuments;
  /** #882: the group-file archive. Undefined until DB, ROUTER, MEDIA_BUCKET and GROUP_FILE_BUCKET are all bound. */
  private readonly files?: CloudGroupFiles;
  private filesChain: Promise<void> = Promise.resolve();
  /** #1171: one compaction at a time per group object, /compact and automatic ones alike. */
  private compactChain: Promise<unknown> = Promise.resolve();
  private readonly compactLimits: CompactLimits;
  /** #1171 step 2: when this object last started an automatic compaction, and whether one is queued or running. */
  private autoCompactAt = Number.NEGATIVE_INFINITY;
  private autoCompacting = false;
  private readonly turnLog?: GroupTurnLogger;
  /** Every turn and every model call of this object, and the feedback on its answers. */
  private readonly traces?: TraceTarget;
  /** Every group message and sent answer, to the VPS archive. */
  private readonly archive?: ArchiveSink;
  private readonly archiveMedia?: MediaBucket;
  private readonly labelSalt?: string;
  /** #973: each member's latest image message, for "post the picture, then @ the bot". Undefined without DB. */
  private readonly recentImages?: RecentImages;
  /** #1036: where the relay stored each message image on arrival. Undefined without DB. */
  private readonly messageImages?: MessageImages;

  constructor(private readonly ctx: GroupAgentCtx, env: GroupAgentEnv = {}, options: GroupAgentDeps = {}) {
    // The platform passes only (ctx, env): without this default every log line was dropped (#961).
    const log = options.log ?? consoleLog;
    this.turnLog = options.turnLog ?? turnLoggerFor(env, log);
    const tracing = options.traces ? undefined : traceConfig(env, "qqbot-group-agent");
    this.traces = options.traces ?? (tracing ? new TraceExporter(tracing, { log, waitUntil: promise => ctx.waitUntil?.(promise) }) : undefined);
    this.archive = options.archive ?? (this.traces instanceof TraceExporter ? this.traces : undefined);
    this.archiveMedia = env.MEDIA_BUCKET;
    this.joyeImageUrl = env.JOYE_IMAGE_URL;
    this.joyeFetch = options.joyeFetch;
    // Preserve existing groupLabel hashes that were salted with CF_AIG_GROUP_SALT.
    this.labelSalt = env.CF_AIG_GROUP_SALT || env.DASHBOARD_PSEUDONYM_SECRET || undefined;
    this.store = options.store ?? (env.DB ? new D1GroupSessionStore(d1Sql(env.DB)) : new MemoryGroupSessionStore());
    const recentSql = options.recentImages ?? (env.DB ? d1Sql(env.DB) : undefined);
    if (recentSql) this.recentImages = new RecentImages(recentSql);
    this.deliver = options.deliver ?? (env.ROUTER ? routerDelivery(env.ROUTER) : undefined);
    // Assigned once the clock exists. Ingest does not run during construction.
    let watch: GroupWatch | undefined;
    this.ingestor = new GroupIngest({
      sql: env.DB ? d1Sql(env.DB) : undefined,
      bucket: options.sessionBucket ?? (env.SESSION_BUCKET ? r2SegmentBucket(env.SESSION_BUCKET) : undefined),
      secret: typeof env.DASHBOARD_PSEUDONYM_SECRET === "string" && env.DASHBOARD_PSEUDONYM_SECRET.length >= 16 ? env.DASHBOARD_PSEUDONYM_SECRET : undefined,
      dashboardGroups: groupList(env.DASHBOARD_GROUPS),
      onResult: (groupId, stored) => watch ? watch.onIngest(groupId, stored) : Promise.resolve(),
      // #1154: the D1 copy of every row (group-messages.ts) logs group_messages_failed and never fails the ingest.
      log,
      ...(options.now ? { now: options.now } : {}),
    });
    const documentDeps = options.documents ?? (env.DB && env.ROUTER ? {
      store: new CloudDocumentStore(d1Sql(env.DB)),
      act: routerAct(env.ROUTER),
      ...(env.MEDIA_BUCKET ? { media: env.MEDIA_BUCKET as unknown as DocumentBucket } : {}),
      parsePdf: async (bytes: Uint8Array) => (await workerPdfParser())(bytes),
    } : undefined);
    if (documentDeps) this.documents = new CloudDocuments({ now: options.now, ...documentDeps });
    if (env.DB && env.ROUTER && env.MEDIA_BUCKET && env.GROUP_FILE_BUCKET) {
      this.files = new CloudGroupFiles({
        store: groupFileStore(env.DB, env.GROUP_FILE_BUCKET),
        act: routerAct(env.ROUTER),
        media: env.MEDIA_BUCKET,
        parsePdf: async (bytes: Uint8Array) => (await workerPdfParser())(bytes),
        log,
      });
    }
    this.clock = options.clock ?? wallClock;
    this.compactLimits = options.compactLimits ?? COMPACT_LIMITS;
    this.queue = new GroupQueue(this.clock);
    this.alerts = new GroupAlerts(env, { fetch: options.alertFetch, now: () => this.clock.now(), log });
    this.watch = watch = new GroupWatch(options.watchSql ?? (env.DB ? d1Sql(env.DB) : undefined), env, {
      fetch: options.alertFetch, now: () => this.clock.now(), log,
      schedule: work => { this.ctx.waitUntil?.(work); },
    });
    // #874: an interview review is two plain model calls on this group's chain, like the bot's rawPrompt.
    const review: Generate = async (system, prompt, timeout, signal) => {
      const deadline = Date.now() + timeout;
      const result = await runGroupRaw({ system, user: prompt, ...(await this.defaultModels()), trace: { kind: "interview" } }, { ...this.deps, signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, timeout))]), remaining: () => deadline - Date.now() });
      if (!result.text || result.failure) throw new Error("review model failed");
      return result.text;
    };
    const baseToolDeps = options.toolDeps ?? { ...groupToolDeps({ ...env, SESSION_BUCKET: env.SESSION_BUCKET as GroupToolEnv["SESSION_BUCKET"] }), forms: { generate: review, site: reportSite(env.REPORT_SITE_URL?.trim()) } };
    // #1036: see_image and the turn's own images read the same arrival rows.
    // #1220: the tools read the object's injected clock too (see_image's seven-day window), not the wall clock behind it.
    const toolDeps: GroupToolDeps = { ...baseToolDeps, ...(options.messageImages ? { messageImages: options.messageImages } : {}), ...(options.now && !baseToolDeps.now ? { now: options.now } : {}) };
    if (toolDeps.sql && toolDeps.forms) this.forms = { ...toolDeps.forms, sql: toolDeps.sql };
    const promptState = options.promptState ?? (env.DB ? (() => readPromptState(d1Sql(env.DB!))) : undefined);
    this.promptState = promptState;
    this.settingsSql = toolDeps.sql;
    this.messageImages = options.messageImages ?? toolDeps.messageImages;
    const messageImages = this.messageImages;
    if (!this.recentImages && messageImages) {
      // Share the same group_message_images table with zero double writes (#1772).
    }
    const stateFor = async (input: GroupTurnInput) => this.turnState.has(turnKey(input)) ? this.turnState.get(turnKey(input)) : promptState?.();
    // #870: the same announcer as the queue consumer (worker.ts), so the tool and deployments share one D1 ledger and lease.
    const content = toolDeps.sql ? {
      announcer: toolDeps.router ? new CloudAnnouncer({ sql: toolDeps.sql, target: announceTarget(env), send: routerGroupSend(toolDeps.router), log }) : undefined,
    } : undefined;
    const secrets = options.secrets ?? envSecrets(env);
    // #988: switch_model offers only models this Worker can call (the same check as the admin page).
    const adminDeps = { sql: toolDeps.sql, router: toolDeps.router, now: options.now, content, availability: () => modelAvailability(env, { secret: name => secrets.get(name) }) };
    const act = options.act ?? (env.ROUTER ? routerReads(env.ROUTER) : undefined);
    // #1157: only the asker's own facts in this group, and only while the group's switch is on (one D1 read per turn).
    const profileSql = options.profiles ?? (env.DB && profilesOn(env) ? d1Sql(env.DB) : undefined);
    this.deps = {
      ...(profileSql ? { profileFor: async (input: GroupTurnInput) => input.userId ? renderProfile(await groupLiveFacts(profileSql, input.groupId, input.userId), input.question, this.deps.now?.() ?? Date.now(), "group") : undefined } : {}),
      ...(promptState ? { systemPromptFor: async (input: GroupTurnInput, tools: readonly string[]) => groupSystemPrompt(await stateFor(input), input.groupId, input.userId, tools) } : {}),
      // #1172: D1 group_messages once the group's backfill is complete, otherwise the R2 segments (recent-chat.ts).
      ...(toolDeps.sessions || toolDeps.sql ? { recentFor: (input: GroupTurnInput, shown: ReadonlySet<string>) => recentGroupFrom({ sql: toolDeps.sql, bucket: toolDeps.sessions, log }, { groupId: input.groupId, turnId: input.turnId, now: options.now?.() ?? Date.now(), zone: toolDeps.zone, shown }) } : {}),
      adminsFor: async (input: GroupTurnInput) => (await stateFor(input))?.policy.admins ?? [],
      // #1171: the summary the group's current segment carries (rolling or the previous segment's), in the user message.
      ...(toolDeps.sql ? { summaryFor: (input: GroupTurnInput, clock: TurnClock) => carriedSummary(toolDeps.sql!, input.groupId, clock) } : {}),
      // #1036: the turn's images are read before the model is called, from the relay's R2 copy or else through the router.
      ...(toolDeps.media ? { imageReaderFor: (input: GroupTurnInput) => imageReader({ groupId: input.groupId, media: toolDeps.media!, ...(toolDeps.router ? { router: toolDeps.router } : {}), ...(messageImages ? { index: messageImages } : {}), ...(options.now ? { now: options.now } : {}) }) } : {}),
      referencesFor: async (input: GroupTurnInput, room: number) => turnReferences(input, { act, restricted: protectedGroup(await stateFor(input), input.groupId), room, ownAnswer: id => this.ownAnswer(input.groupId, id), now: options.now }),
      log,
      ...(this.traces ? { traces: this.traces } : {}),
      store: this.store,
      secrets,
      tools: options.tools ?? [],
      ...(options.tools ? {} : {
        toolsFor: (input: GroupTurnInput) => [
          ...createGroupTools({ ...toolTurn(input), stagedCards: this.turnCards.get(`${input.groupId}:${input.turnId}`) }, toolDeps),
          ...createAdminTools({
            groupId: input.groupId, userId: input.userId, turnId: input.turnId, role: input.role ?? "member", direct: input.question,
            policy: this.turnState.get(turnKey(input))?.policy ?? { admins: [], groups: [] },
            entertainment: this.turnState.get(turnKey(input))?.entertainment[input.groupId] === true,
            entertainmentModels: this.turnState.get(turnKey(input))?.entertainmentModels,
            refusal: this.turnState.get(turnKey(input))?.refusal,
          }, {
            ...adminDeps,
            compactContext: () => this.compactContext(input.groupId, text => this.notify(input, "reset_context", text)),
            groupLabel: () => this.label(input.groupId),
          }),
        ],
      }),
      streamFn: options.streamFn ?? defaultStream,
      now: options.now ?? (options.clock ? () => this.clock.now() : undefined),
      zone: toolDeps.zone,
      clock: this.clock,
      policy: this.policy,
    };
  }

  /**
   * The environment's default model from the admin page (#960): primary and backup chain. Without D1 nothing, so the
   * caller keeps its own selection and the code's default chain.
   */
  private async defaultModels(): Promise<{ selected?: { provider: string; id: string }; backup?: { provider: string; id: string }[] }> {
    if (!this.settingsSql) return {};
    const { primary, backup } = settingModels(await effectiveModelSetting(this.settingsSql, this.deps.log));
    return { selected: primary, backup };
  }

  /**
   * The turn with its role from D1 (#875). Without the admin lists everybody is a member, the restrictive side.
   * The model is the group's D1 row, or the entertainment model while that is on (#876); without a usable row it is
   * the environment's default model (#960), and only without D1 the router's selection. The backup chain is the
   * default model's.
   */
  private async prepare(input: GroupTurnInput): Promise<GroupTurnInput> {
    const state = await this.promptState?.().catch(() => undefined);
    const group = Number(input.groupId);
    const record = this.settingsSql && Number.isSafeInteger(group) && group > 0 ? await readGroupModel(this.settingsSql, group).catch(() => undefined) : undefined;
    if (record === "invalid") this.deps.log?.("group_model_invalid", {});
    const defaults = await this.defaultModels();
    const selected = turnModel({
      record, routed: input.selected, defaultModel: defaults.selected,
      entertainment: state?.entertainment[input.groupId] === true,
      entertainmentModel: entertainmentAlias(state?.entertainmentModels, group),
    });
    const recent = await this.recentImagesFor(input);
    // #976: which group message holds each image, so see_image can ask the strict patch for it. The router's own
    // images are in the asking message; recent ones in the message that posted them. Never taken from the router.
    const own = input.imageFiles?.length ? { imageMessageIds: input.imageFiles.map(() => input.turnId), imageSources: input.imageFiles.map(() => "message" as const) } : {};
    const { imageMessageIds: _fromRouter, imageSources: _sources, uploadStatus: _status, ...fromRouter } = input;
    const prepared = { ...fromRouter, role: groupRoleFor(state?.policy, input.groupId, input.userId), ...(selected ? { selected } : {}), ...(defaults.backup ? { backup: defaults.backup } : {}),
      ...(recent.files.length ? { imageFiles: recent.files, images: recent.files.length, imageMessageIds: recent.files.map(() => recent.messageId ?? ""), imageSources: recent.files.map(() => "recent" as const) } : own) };
    this.turnState.set(turnKey(prepared), state);
    return prepared;
  }

  /**
   * #973: the asker's latest image message of the last ten minutes in this epoch, when the bot would use it (no image
   * or quote of its own, the question points at a picture). A failed read is no image, as before #973.
   */
  private async recentImagesFor(input: GroupTurnInput): Promise<RecentImageMessage> {
    if (!input.userId || !wantsRecentImages(input)) return { files: [] };
    const now = this.deps.now?.() ?? Date.now();
    const read = this.messageImages
      ? () => this.messageImages!.recentOwn(input.groupId, input.userId!, now)
      : this.recentImages
        ? () => this.recentImages!.recent(input.groupId, input.userId!, now)
        : undefined;
    if (!read) return { files: [] };
    const recent = await read()
      .catch((): RecentImageMessage => { this.deps.log?.("group_recent_images_failed", { stage: "read" }); return { files: [] }; });
    if (recent.files.length) this.deps.log?.("group_recent_images", { images: recent.files.length });
    return recent;
  }

  /** The raw event to the archive, and each stored image's bytes from R2 (which keeps them only 7 days). */
  private archiveEvent(event: object, receivedAt: number): void {
    if (!this.archive) return;
    try {
      const record = eventRecord(event, receivedAt);
      if (!record) return;
      void this.archive.logs([record]);
      const media = this.archiveMedia;
      if (!media) return;
      for (const image of eventImages(event)) {
        const key = image.r2Key;
        if (!key) continue;
        void this.archive.archiveImage(image.sha256, async () => {
          const object = await media.get(key);
          if (!object) return undefined;
          const data = await object.arrayBuffer();
          return { data, type: sniffImage(data) };
        });
      }
    } catch {
      this.deps.log?.("archive_export_failed", { stage: "build" });
    }
  }

  /** #1036 / #1772: one D1 row per image of a group message in group_message_images (no double write). */
  private async recordMessageImages(event: any, receivedAt: number): Promise<void> {
    const groupId = typeof event?.group_id === "number" || typeof event?.group_id === "string" ? String(event.group_id) : "";
    const marked = event?.post_type === "message" && event?.message_type === "group" ? markedImages(groupId, event.message) : [];
    if (!marked.length) return;
    if (this.messageImages) {
      const stored = marked.filter(({ image }) => image.r2Key).length;
      const reasons = [...new Set(marked.flatMap(({ image }) => image.reason ? [image.reason] : []))];
      this.deps.log?.("group_message_images", { images: marked.length, stored, ...(reasons.length ? { reasons } : {}) });
      await this.messageImages.record(event, receivedAt).catch(() => this.deps.log?.("group_message_images_failed", { stage: "record" }));
    } else if (this.recentImages) {
      await this.recentImages.record(event, receivedAt).catch(() => this.deps.log?.("group_recent_images_failed", { stage: "record" }));
    }
  }

  /** Serialize claims only. Model calls are queued per group and are not awaited here. */
  private accept(input: GroupTurnInput): Promise<{ duplicate: boolean }> {
    const run = this.acceptChain.then(async () => {
      const at = input.at ?? new Date(this.deps.now?.() ?? Date.now()).toISOString();
      const created = await this.store.claim(input.groupId, { id: input.turnId, at, question: input.question, userId: input.userId });
      if (!created) return { duplicate: true };
      // #1019: the @ is accepted. Settlement (below) or the minute cron closes it.
      await this.watch.opened(input.groupId, input.turnId);
      const generation = this.generation;
      let settle: () => void = () => {};
      const work = new Promise<void>(resolve => { settle = resolve; });
      // Without an asker each turn counts as its own, so it is never refused as a second waiting question.
      const state = this.queue.submit(`group:${input.groupId}`, input.userId ?? `turn:${input.turnId}`, this.policy,
        () => this.runQueued(input, generation).finally(settle),
        () => this.refuse(input, "queue_wait", queueNotice("expired", this.policy.waitMs)).finally(settle));
      this.deps.log?.("group_queue", { state });
      if (state === "full" || state === "user_waiting") void this.refuse(input, state === "full" ? "queue_full" : "queue_user_waiting", queueNotice(state)).finally(settle);
      this.ctx.waitUntil?.(work);
      return { duplicate: false };
    });
    this.acceptChain = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * A queue, failure or deadline notice. Sent once, quoting the question, never retried and never remembered as an answer.
   * A notice that certainly did not go out (no delivery, a refusal, an exception) is logged as group_notice_failed (#1146):
   * without it the group sees nothing and the log shows nothing. An exception may still have reached QQ, so it counts as uncertain.
   */
  private async notify(input: GroupTurnInput, code: string, text: string): Promise<void> {
    if (!this.deliver) { this.deps.log?.("group_notice_failed", { code, reason: "no_deliver" }); return; }
    let threw = false;
    const delivery = await this.deliver({ groupId: input.groupId, replyTo: input.turnId, text }).catch(() => { threw = true; return "uncertain" as const; });
    this.deps.log?.("group_notice", { code, delivery });
    if (threw) this.deps.log?.("group_notice_failed", { code, reason: "deliver_threw" });
    else if (delivery === "failed") this.deps.log?.("group_notice_failed", { code, reason: "not_sent" });
  }

  /** The turn was not run: the queue was full, the asker already had one waiting, or it waited too long. */
  private async refuse(input: GroupTurnInput, failure: string, text: string): Promise<void> {
    await this.watch.settled(input.groupId, input.turnId);
    const started = this.clock.now();
    await this.notify(input, failure, text);
    const patch = { answer: "", provider: "", model: "", fallback: false, tools: [], failure };
    await this.store.finish(input.groupId, input.turnId, patch).catch(() => {});
    this.recordTurn(input, patch, { attempts: [] }, { notice: failure }, started);
  }

  /** The pseudonymous group label for log lines, or none without a salt. Never the group number. */
  private async label(groupId: string): Promise<string | undefined> {
    if (this.turnLog) return this.turnLog.label(groupId);
    return this.labelSalt ? groupLabel(groupId, this.labelSalt) : undefined;
  }

  /** #1205: the sent message ids map to the turn so a quoting reply can rate it. Best effort: the answer is already out. */
  private async recordAnswerIds(input: GroupTurnInput, ids: readonly string[]): Promise<void> {
    if (!ids.length || !this.settingsSql) return;
    try {
      const grp = await this.label(input.groupId);
      if (grp) await recordAnswerMessages(this.settingsSql, grp, input.turnId, ids, new Date(this.deps.now?.() ?? Date.now()).toISOString());
    } catch { this.deps.log?.("group_feedback_failed", { stage: "message" }); }
  }

  /** The saved text of a quoted bot answer, by the message id it was sent as. */
  private async ownAnswer(groupId: string, messageId: string): Promise<string | undefined> {
    const grp = this.settingsSql ? await this.label(groupId) : undefined;
    return grp ? answerTextOf(this.settingsSql!, { grp, groupId, messageId }) : undefined;
  }

  /**
   * POST /feedback from the router (#1205): { event, receivedAt }, a group message that may quote a bot answer with
   * 有用 / 没用 / 撤销反馈. `matched` is true when the message was feedback on a recorded answer, so the router does not
   * also treat it as a question. The mark goes to answer_feedback keyed by the salted group label and a salted voter.
   */
  private async feedbackHttp(body: object): Promise<Response> {
    const { receivedAt, event } = body as { receivedAt?: unknown; event?: { group_id?: unknown } };
    const groupId = String(event?.group_id ?? "");
    if (typeof receivedAt !== "number" || !event || typeof event !== "object" || !/^[1-9][0-9]{0,18}$/.test(groupId)) return new Response(null, { status: 400 });
    if (!feedbackIntent(event)) return Response.json({ matched: false });
    try {
      const grp = await this.label(groupId);
      if (!grp || !this.settingsSql || !this.labelSalt) return Response.json({ matched: false });
      const result = await applyGroupFeedback(this.settingsSql, { event, grp, salt: this.labelSalt, at: new Date(receivedAt).toISOString(), onVote: vote => this.scoreVote(groupId, vote) });
      this.deps.log?.("group_feedback", { result });
      return Response.json({ matched: result === "recorded" || result === "cleared" });
    } catch {
      this.deps.log?.("group_feedback_failed", { stage: "write" });
      return new Response(null, { status: 503 });
    }
  }

  /**
   * The vote as a Langfuse score on the turn's trace: `user_feedback`, up or down;
   * a withdrawn vote deletes it. The timestamp is the answer's, the same for every write, so a changed vote overwrites.
   */
  private scoreVote(groupId: string, vote: { turnId: string; voter: string; verdict: "up" | "down" | "clear"; answeredAt: string }): void {
    const traces = this.traces;
    if (!traces) return;
    void (async () => {
      const traceId = await traces.traceId(GROUP_TURN_KIND, groupTurnKey(groupId, vote.turnId));
      if (vote.verdict === "clear") return traces.deleteScore(traceId, vote.voter);
      const at = Date.parse(vote.answeredAt);
      return traces.score({ traceId, voter: vote.voter, name: "user_feedback", value: vote.verdict, timestamp: new Date(Number.isFinite(at) ? at : Date.now()).toISOString(), metadata: { source: "group" } });
    })().catch(() => this.deps.log?.("score_export_failed", { stage: "build" }));
  }

  /**
   * #961: one D1 row and one D1 trace per finished turn, after the response, and the turn's Langfuse trace. A
   * failed write changes nothing.
   */
  private recordTurn(input: GroupTurnInput, patch: FinishPatch, trace: TurnTrace, outcome: TurnOutcome, started: number): void {
    const logger = this.turnLog;
    const traces = this.traces;
    if (!logger && !traces) return;
    const ms = this.clock.now() - started;
    const refused = !patch.failure && trace.attempts.at(-1)?.refused === true;
    const status = turnStatus(patch.failure, { notice: outcome.notice, refused });
    if (traces) {
      const failure = patch.failure ?? outcome.deliveryFailure;
      traces.call(groupTurnTrace(input, { ...patch, ...(failure ? { failure } : {}) }, trace, {
        started, ms, status, notice: outcome.notice, document: outcome.document === true, stopped: outcome.result?.finalize ?? outcome.result?.stopped,
        skipped: outcome.result?.skipped, noAnswer: isNoAnswer({ status, answer: patch.answer }), error: outcome.error, zone: this.deps.zone,
        ...(outcome.cards?.length ? { cards: outcome.cards } : {}),
        ...(outcome.deliveryInfo?.mode ? { deliveryMode: outcome.deliveryInfo.mode } : {}),
        ...(outcome.deliveryInfo?.fallback ? { deliveryFallback: true } : {}),
        ...(outcome.deliveryInfo?.forwardCode ? { forwardCode: outcome.deliveryInfo.forwardCode } : {}),
      })).catch(() => this.deps.log?.("trace_export_failed", { stage: "build", kind: GROUP_TURN_KIND }));
    }
    if (!logger) return;
    const write = (async () => {
      await logger.write({
        v: 1, id: input.turnId, at: input.at ?? new Date(started).toISOString(), ms, group: await logger.label(input.groupId), document: outcome.document === true,
        status,
        ...(patch.failure || outcome.deliveryFailure ? { failure: patch.failure ?? outcome.deliveryFailure } : {}), ...((outcome.result?.finalize ?? outcome.result?.stopped) ? { stopped: outcome.result?.finalize ?? outcome.result?.stopped } : {}),
        ...(outcome.notice ? { notice: outcome.notice } : {}), ...(patch.delivery ? { delivery: patch.delivery } : {}),
        ...(outcome.deliveryInfo?.mode ? { deliveryMode: outcome.deliveryInfo.mode } : {}),
        ...(outcome.deliveryInfo?.fallback ? { deliveryFallback: true } : {}),
        ...(outcome.deliveryInfo?.forwardCode ? { forwardCode: outcome.deliveryInfo.forwardCode } : {}),
        provider: patch.provider, model: patch.model, fallback: patch.fallback, attempts: trace.attempts, skipped: outcome.result?.skipped ?? [], tools: [...patch.tools],
        ...(trace.toolFailures?.length ? { toolFailures: trace.toolFailures } : {}), ...(trace.images ? { images: trace.images } : {}), ...(trace.profile ? { profile: trace.profile } : {}), ...(isNoAnswer({ status, answer: patch.answer }) ? { noAnswer: true } : {}), question: input.question, ...(trace.prompt !== undefined ? { prompt: trace.prompt } : {}),
        ...(trace.system !== undefined ? { system: await systemTrace(trace.system) } : {}), ...(outcome.error ? { error: outcome.error } : {}),
      });
    })().catch(() => this.deps.log?.("group_turn_log_failed", {}));
    this.ctx.waitUntil?.(write);
  }

  /** One active turn under the request budget. Gives up the queue at the hard timeout even if the work never settles. */
  private async runQueued(input: GroupTurnInput, generation = this.generation): Promise<void> {
    const budget = new RequestBudget(this.policy, this.clock, (stage, data) => this.deps.log?.(`group_${stage}`, data));
    const started = this.clock.now();
    const trace: TurnTrace = { attempts: [] };
    const told: TurnOutcome = {};
    const stagedCards: StagedCardImage[] = [];
    // #1171 step 2: what the asker's memory left out this turn; read once the answer is out.
    let overflow: MemoryOverflow | undefined;
    let finished = false;
    const finish = async (patch: FinishPatch) => {
      if (finished) return;
      finished = true;
      if (stagedCards.length) told.cards = [...stagedCards];
      // Queue refusal, a document reply, an error and the hard timeout end here without group_turn_result.
      await this.watch.settled(input.groupId, input.turnId);
      await this.store.finish(input.groupId, input.turnId, patch).catch(() => {});
      this.recordTurn(input, patch, trace, told, started);
    };
    const empty = { answer: "", provider: "", model: "", fallback: false, tools: [] as string[] };
    // Asked before a reset: archived without the model, like the bot's invalidated pending leases.
    if (generation !== this.generation) { await finish({ ...empty, failure: "reset" }); return; }
    const slot: { budget: RequestBudget; halted?: "stopped" | "reset" } = { budget };
    this.active = slot;
    let notice: Promise<void> | undefined;
    // #1643: the same excerpts the loop quotes if it answers in time. A deadline that still fires uses them
    // instead of only the retry notice. A write or an undeclared tool keeps the uncertain notice.
    const toolBudget = groupToolBudget();
    budget.arm(() => {
      // A started send may have reached QQ without an ACK. Never send a second message.
      if (budget.sendStarted) return;
      const effects = budget.toolEffects.snapshot();
      const unsafe = effects.effects === "write" || effects.effects === "unknown";
      const partial = unsafe ? undefined : partialFindings(toolBudget.findings);
      told.notice = partial ? "deadline_partial" : "deadline";
      notice = this.notify(input, told.notice, unsafe ? uncertainOperationNotice(undefined, effects.writes ? "write" : "unknown") : partial ?? userNotice("deadline"));
    });
    const work = (async () => {
      try {
        const plan = await this.documents?.plan(input);
        // #1463: only a turn that reads uploaded files is a document turn. `ordinary` (the common case) is not.
        if (plan?.kind === "document") told.document = true;
        if (plan?.kind === "reply") {
          budget.sendStarted = true;
          budget.close();
          const delivery = await this.sendPrivate(input, plan.text);
          await finish({ ...empty, ...(delivery ? { delivery } : {}) });
          return;
        }
        const turnDeps: LoopDeps = { ...this.deps, signal: budget.controller.signal, remaining: () => budget.remaining(), effects: budget.toolEffects, toolBudget, onSendStart: () => { budget.sendStarted = true; }, trace, onMemoryOverflow: seen => { overflow = seen; } };
        const doc = plan?.kind === "document" ? this.documents!.tools(plan.entries, plan.error, budget.controller.signal) : undefined;
        const prepared = await this.prepare(input);
        let turnInput = plan?.kind === "ordinary" ? { ...prepared, uploadStatus: plan.uploadStatus } : prepared;
        const cardKey = `${input.groupId}:${input.turnId}`;
        this.turnCards.set(cardKey, stagedCards);
        if (plan?.kind === "document" && doc) {
          // The bot's document round: only the read tools and the model identity, the document rules, no images, no memory.
          const base = this.deps;
          // Quotes, forwards and unread-segment notes are not document material in the bot's document round either.
          const { replyIds: _quotes, imageFiles: _images, imageMessageIds: _imageMessages, ...kept } = prepared as GroupTurnInput & { forwards?: unknown; otherSegments?: unknown };
          const { forwards: _forwards, otherSegments: _unread, ...documentInput } = kept;
          turnInput = { ...documentInput, images: 0 };
          Object.assign(turnDeps, {
            // The loop adds current_model to every attempt itself.
            toolsFor: () => doc.tools,
            systemPromptFor: async (i: GroupTurnInput, tools: readonly string[]) => (base.systemPromptFor ? await base.systemPromptFor(i, tools) : defaultSystemPrompt(tools)) + DOCUMENT_RULES,
            allowedTools: DOCUMENT_TOOL_NAMES,
            contextFor: async () => plan.context,
          });
        }
        const raw = await executeClaimedTurn(turnInput, turnDeps);
        // A content answer needs read evidence: what was read goes first, and a model that read nothing gets only the notice.
        const result = doc && !raw.failure && raw.text ? { ...raw, text: doc.hasRead() ? `${doc.evidence()}\n\n${raw.text}` : doc.evidence() } : raw;
        told.result = result;
        // One line per turn for Workers Logs / wrangler tail: which models were tried and how each ended. No text.
        const { event, ...line } = turnResultLog(result);
        const group = await this.label(input.groupId);
        this.deps.log?.(event, { turnId: input.turnId, ...(group ? { group } : {}), ...line });
        await this.watch.settled(input.groupId, input.turnId);
        // Like the bot (brain.ts alertOwner): a lost credential alerts the maintainer, answered or not.
        const lost = result.attempts.find(attempt => attempt.failure === "authentication");
        if (lost) this.ctx.waitUntil?.(this.alerts.credential(lost.provider, !!result.text && !result.failure));
        if (!budget.current()) {
          await notice;
          await finish({ ...empty, provider: result.provider, model: result.model, fallback: result.fallback, tools: result.tools, failure: slot.halted ?? "deadline" });
          return;
        }
        // No answer: the bot's fixed notice instead (#918). It is not an answer, so it is not remembered.
        const failureText = turnNotice(result, budget.toolEffects.snapshot(), budget.sendStarted);
        if (failureText) {
          budget.sendStarted = true;
          budget.close();
          told.notice = result.failure ?? (result.stopped ? "deadline" : "incomplete");
          await this.notify(input, told.notice, failureText);
          await finish(storedFrom(result));
          return;
        }
        // At most once: one delivery per claimed turn, never retried. An unknown result is stored as uncertain.
        let delivery: Delivery | undefined;
        const cardImages = stagedCards.length ? stagedCards.map(c => ({ r2Key: c.r2Key })) : undefined;
        const effectiveText = result.text || (stagedCards.length ? stagedCards[0]!.title : "");
        if (effectiveText && !result.failure && this.deliver) {
          budget.sendStarted = true;
          budget.close();
          // Like the bot (handler.ts): the footnote is shown, memory keeps `result.text` (storedFrom below).
          const displayed = result.fallback ? `${effectiveText}\n\n${fallbackFootnote(publicName({ provider: result.provider, id: result.model }) ?? "模型")}` : effectiveText;
          const sentIds: string[] = [];
          const box: { info?: DeliveryResult } = {};
          // Short capped fallbacks stay quoted by length; long answers always honor the forward threshold.
          const forward = explicitForward(input.question);
          delivery = await this.deliver({ groupId: input.groupId, replyTo: input.turnId, text: displayed, ...(cardImages ? { images: cardImages } : {}), forward, onMessage: id => sentIds.push(id), onResult: r => { box.info = r; } }).catch(() => { box.info = { delivery: "uncertain", code: "ERROR", attempts: 0, fallback: false }; return "uncertain" as const; });
          told.deliveryInfo = box.info;
          this.deps.log?.("group_delivery", {
            turnId: input.turnId,
            delivery,
            ...(box.info ? {
              code: box.info.code,
              attempts: box.info.attempts,
              ...(box.info.mode ? { mode: box.info.mode } : {}),
              ...(box.info.fallback ? { fallback: true } : {}),
              ...(box.info.forwardCode ? { forwardCode: box.info.forwardCode } : {}),
            } : {}),
          });
          if (delivery !== "sent") told.deliveryFailure = deliveryFailure(box.info?.code);
          await this.recordAnswerIds(input, sentIds);
          if (input.userId && (delivery === "sent" || delivery === "uncertain")) {
            const row = botEntry({ groupId: input.groupId, userId: input.userId, turnId: input.turnId, text: displayed, at: new Date(this.deps.now?.() ?? Date.now()).toISOString(), uncertain: delivery === "uncertain", privateKnowledge: !!doc || privateKnowledgeTurn(result.tools) || result.privateKnowledge === true });
            // The answer is already out; a failed archive write is counted, never retried as a send.
            if (row) await this.ingestor.ingest([row]).catch(error => this.deps.log?.("group_ingest_failed", ingestFailureLog(error, "bot")));
            const archivedCards = stagedCards.length ? stagedCards.map(c => ({ sha256: c.sha256, r2Key: c.r2Key, size: c.size })) : undefined;
            if (row) void this.archive?.logs([botRecord(row, delivery, archivedCards)]);
            for (const card of stagedCards) {
              if (!card.png) continue;
              const pngBytes = card.png;
              void this.archive?.archiveImage(card.sha256, async () => {
                const copy = new Uint8Array(pngBytes.byteLength);
                copy.set(pngBytes);
                return { data: copy.buffer, type: "image/png" };
              });
            }
          }
          // #878: only an answer QQ confirmed counts toward three refusals; an uncertain one never penalizes.
          if (delivery === "sent" && input.userId && this.settingsSql && isFinalRefusal(result.text)) {
            const state = this.turnState.get(turnKey(input)) ?? await this.promptState?.().catch(() => undefined);
            await recordRefusal(this.settingsSql, state?.refusal ?? NO_REFUSAL, Number(input.groupId), Number(input.userId), input.turnId, this.deps.now?.() ?? Date.now())
              .then(counted => { if (counted) this.deps.log?.("group_refusal_counted", {}); }, () => this.deps.log?.("group_refusal_count_failed", {}));
          }
        }
        if (doc) {
          // Document prose never enters conversation memory; the follow-up context stays in this object's memory.
          if (input.userId && (delivery === "sent" || delivery === "uncertain")) this.documents!.remember(input.groupId, input.userId, input.question, result.text);
          await finish({ ...storedFrom(result), answer: "", ...(delivery ? { delivery } : {}) });
        } else {
          await finish({ ...storedFrom(result), ...(delivery ? { delivery } : {}) });
          // #1171 step 2: after the answer is out and stored, never in the turn's way.
          if (delivery === "sent" || delivery === "uncertain") this.autoCompactAfter(input, overflow);
        }
      } catch (error) {
        told.error = String((error as Error)?.message ?? error).slice(0, 2000);
        this.deps.log?.("group_turn_error", { message: told.error.slice(0, 300) });
        const live = budget.current() && !budget.sendStarted;
        if (live) { budget.sendStarted = true; budget.close(); told.notice = "error"; await this.notify(input, "error", HOST_FALLBACKS[2]); }
        await notice;
        await finish({ ...empty, failure: budget.current() ? "service" : slot.halted ?? "deadline" });
      } finally {
        this.turnCards.delete(`${input.groupId}:${input.turnId}`);
        this.turnState.delete(turnKey(input));
        budget.close();
      }
    })();
    let timer: unknown;
    const overdue = new Promise<"overdue">(resolve => { timer = this.clock.set(() => resolve("overdue"), TASK_HARD_TIMEOUT_MS); });
    const outcome = await Promise.race([work.then(() => "settled" as const), overdue]);
    this.clock.clear(timer);
    if (this.active === slot) this.active = undefined;
    if (outcome === "overdue") {
      this.deps.log?.("group_task_overdue", { ms: TASK_HARD_TIMEOUT_MS });
      await notice;
      await finish({ ...empty, failure: "deadline" });
    }
  }

  /** Abort the running turn. Its answer is not delivered and no deadline notice is sent. */
  private halt(reason: "stopped" | "reset"): boolean {
    const slot = this.active;
    if (!slot || slot.halted || slot.budget.controller.signal.aborted) return false;
    slot.halted = reason;
    slot.budget.controller.abort(new Error(reason === "stopped" ? "管理员已中止本轮回答" : "管理员已重置对话上下文"));
    return true;
  }

  /**
   * #1171 compaction (was the #877 reset): summarize the segment into D1 (compaction.ts), advance the epoch as the
   * bot's ContextBoundary.reset does, send the receipt, then drop the queued turns and abort the running one (unless
   * the caller did that already). History rows and profiles stay. A failed summary still ends the segment; only a
   * failed epoch write throws, and then no receipt was sent. One at a time per object.
   */
  private compactContext(groupId: string, receipt?: (text: string) => Promise<void>, halted = false): Promise<string> {
    const run = this.compactChain.then(async () => {
      let outcome: CompactOutcome;
      if (this.settingsSql) {
        outcome = await summarizeSegment(this.settingsSql, groupId, { generate: (system, prompt, timeout) => this.summarize(groupId, system, prompt, timeout), now: this.deps.now?.() ?? Date.now(), zone: this.deps.zone, log: this.deps.log, limits: this.compactLimits });
      } else {
        this.deps.log?.("group_compact_failed", { stage: "read", reason: "no_db" });
        outcome = { kind: "failed", reason: "no_db" };
      }
      try { await this.store.resetContext(groupId); }
      catch (error) { this.deps.log?.("group_compact_failed", { stage: "epoch", reason: "error" }); throw error; }
      const text = outcome.kind === "failed" ? COMPACT_NO_SUMMARY : outcome.kind === "empty" ? COMPACT_EMPTY : COMPACT_ACK;
      await receipt?.(text);
      if (!halted) { this.generation++; this.halt("reset"); }
      return text;
    });
    this.compactChain = run.catch(() => undefined);
    return run;
  }

  /**
   * #1171 step 2: after a turn whose asker's memory left turns out, compact them into the segment's rolling summary in
   * the background (compaction.ts autoCompact). The cheap checks here keep the model out of most turns: an overflow
   * under the thresholds, one already queued or running, or one started within the cooldown schedules nothing. The
   * work waits on the compaction chain, so a /compact sent meanwhile runs after it and sees what it wrote. Only with
   * the D1 store, which reads the cover rows. A failure is a log line; the turn is already done.
   */
  private autoCompactAfter(input: GroupTurnInput, overflow: MemoryOverflow | undefined): void {
    const limits = this.compactLimits, sql = this.settingsSql, userId = input.userId;
    if (!overflow || !sql || !userId || !(this.store instanceof D1GroupSessionStore)) return;
    if (overflow.omitted < limits.autoMinTurns && overflow.droppedTokens < limits.autoMinTokens) return;
    const now = this.deps.now?.() ?? Date.now();
    if (this.autoCompacting || now - this.autoCompactAt < limits.autoCooldownMs) return;
    const before = this.autoCompactAt;
    this.autoCompacting = true;
    this.autoCompactAt = now;
    const groupId = input.groupId;
    const run = this.compactChain.then(() => autoCompact(sql, groupId, userId, {
      generate: (system, prompt, timeout) => this.summarize(groupId, system, prompt, timeout),
      now: this.deps.now?.() ?? Date.now(), zone: this.deps.zone, nick: input.nick, log: this.deps.log, limits,
    })).then(outcome => {
      // Nothing was called: the cooldown is left for the next real overflow.
      if (outcome === "below" || outcome === "ended") this.autoCompactAt = before;
    }, () => { this.deps.log?.("group_auto_compact_failed", { stage: "run", reason: "error" }); }).finally(() => { this.autoCompacting = false; });
    this.compactChain = run;
    this.ctx.waitUntil?.(run);
  }

  /**
   * #1171: one summary call on the group's main model (its D1 row, else the environment's default and its backups;
   * never the entertainment model), through runGroupRaw: no tools, no thinking. Gives up at `timeout`.
   */
  private async summarize(groupId: string, system: string, prompt: string, timeout: number): Promise<{ text: string; model: string }> {
    const group = Number(groupId);
    const record = this.settingsSql && Number.isSafeInteger(group) && group > 0 ? await readGroupModel(this.settingsSql, group).catch(() => undefined) : undefined;
    const defaults = await this.defaultModels();
    const selected = turnModel({ record, defaultModel: defaults.selected, entertainment: false });
    const controller = new AbortController();
    const deadline = Date.now() + timeout;
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeout));
    try {
      // As review-job.ts: runGroupRaw does not stop a running attempt, so the stream gets the signal and the race gives up.
      const run = runGroupRaw({ system, user: prompt, ...(selected ? { selected } : {}), ...(defaults.backup ? { backup: defaults.backup } : {}), groupId, trace: { kind: "compact" } }, {
        ...this.deps,
        streamFn: (model, context, options) => this.deps.streamFn(model, context, { ...options, signal: options?.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal }),
        signal: controller.signal,
        remaining: () => deadline - Date.now(),
      });
      run.catch(() => {});
      const result = await Promise.race([run, new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true }))]);
      if (!result.text || result.failure) throw Object.assign(new Error("summary model failed"), { category: result.failure ?? "no_text" });
      return { text: result.text, model: result.model };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * POST /control from the router: { groupId, userId, turnId, command } for a cloud group's control command (#877).
   * 200 once handled or ignored, so the router acks. /compact answers before its model call (the router never waits
   * for a model); an epoch that could not be written is a receipt asking to send it again.
   */
  private async control(body: object): Promise<Response> {
    const { groupId, userId, turnId, command, text } = body as Record<string, unknown>;
    if (typeof groupId !== "string" || typeof turnId !== "string" || typeof command !== "string") return new Response(null, { status: 400 });
    if (command === "refusal" || command === "reply_blocklist") return this.restriction(groupId, turnId, userId, command, typeof text === "string" ? text : "");
    if (command === "joye") return this.joye(groupId, turnId);
    if (command !== "stop" && command !== "reset_context") return Response.json({ handled: false });
    if (this.commands.has(turnId)) return Response.json({ handled: true, duplicate: true });
    const state = await this.promptState?.().catch(() => undefined);
    const role = groupRoleFor(state?.policy, groupId, typeof userId === "string" ? userId : undefined);
    this.deps.log?.("group_control", { command, authorized: role !== "member" });
    // As on the bot: an unauthorized command is consumed silently and never reaches the model.
    if (role === "member") return Response.json({ handled: true, authorized: false });
    const input = { groupId, turnId, question: "" } as GroupTurnInput;
    if (command === "stop") {
      this.commands.add(turnId);
      await this.notify(input, "stop", this.halt("stopped") ? STOP_ACK : STOP_NONE);
    } else {
      this.commands.add(turnId);
      // At once, as the reset did: the running turn's answer is dropped and the queued turns never run. The segment
      // they belonged to is then summarized and ended in the background (#1171).
      this.generation++;
      this.halt("reset");
      const work = this.compactContext(groupId, text => this.notify(input, "reset_context", text), true).catch(async () => {
        // Nothing ended: forget the id, so the same command sent again is done again.
        this.commands.delete(turnId);
        await this.notify(input, "reset_context", COMPACT_FAILED);
      });
      this.ctx.waitUntil?.(work);
    }
    if (this.commands.size > 512) this.commands.delete(this.commands.values().next().value!);
    return Response.json({ handled: true, authorized: true });
  }

  /**
   * @bot JOYE: anyone may ask, the reply is the fixed image quoting the message. Answered in the background so the
   * router never waits for the send; a redelivered message or one inside the cooldown is consumed without a reply.
   */
  private joye(groupId: string, turnId: string): Response {
    const media = this.archiveMedia, deliver = this.deliver;
    if (!media || !deliver) return Response.json({ handled: false });
    if (this.commands.has(turnId)) return Response.json({ handled: true, duplicate: true });
    this.commands.add(turnId);
    if (this.commands.size > 512) this.commands.delete(this.commands.values().next().value!);
    const now = this.deps.now?.() ?? Date.now();
    if (now - this.joyeAt < JOYE_COOLDOWN_MS) {
      this.deps.log?.("group_joye", { delivery: "cooldown" });
      return Response.json({ handled: true, cooldown: true });
    }
    this.joyeAt = now;
    const work = (async () => {
      let r2Key: string | undefined;
      try {
        r2Key = await stageJoyeImage(groupId, media, { url: this.joyeImageUrl, fetch: this.joyeFetch });
      } catch {
        r2Key = undefined;
      }
      const input = r2Key
        ? { groupId, replyTo: turnId, text: "", images: [{ r2Key }] }
        : { groupId, replyTo: turnId, text: JOYE_FALLBACK_TEXT };
      try {
        const delivery = await deliver(input);
        this.deps.log?.("group_joye", r2Key ? { delivery } : { delivery, fallback: true });
      } catch {
        this.deps.log?.("group_joye", r2Key ? { delivery: "failed" } : { delivery: "failed", fallback: true });
      }
    })();
    this.ctx.waitUntil?.(work);
    return Response.json({ handled: true });
  }

  /**
   * `/refusal` and `/reply-blocklist` (#878). Same authorization as the bot: an admin or this group's manager for
   * `/refusal` in a refusal group, a global admin for the global list. Others are consumed without a reply.
   * Not deduplicated: both are idempotent writes or reads, and a repeated receipt only repeats the state.
   */
  private async restriction(groupId: string, turnId: string, userId: unknown, command: "refusal" | "reply_blocklist", text: string): Promise<Response> {
    const state = await this.promptState?.().catch(() => undefined);
    const role = groupRoleFor(state?.policy, groupId, typeof userId === "string" ? userId : undefined);
    const policy = state?.refusal ?? NO_REFUSAL;
    const sql = this.settingsSql;
    if (!sql) return Response.json({ handled: false });
    const now = this.deps.now?.() ?? Date.now();
    const reply = command === "refusal"
      ? await refusalCommand(sql, policy, Number(groupId), role, text, now)
      : await blocklistCommand(sql, policy, Number(groupId), role, text, now);
    this.deps.log?.("group_control", { command, authorized: reply !== undefined });
    if (reply === undefined) return Response.json({ handled: true, authorized: false });
    await this.notify({ groupId, turnId, question: "" } as GroupTurnInput, command, reply);
    return Response.json({ handled: true, authorized: true });
  }

  /** #878: an asker on the global list, or blocked by three refusals here, gets no answer. Unreadable state holds. */
  private async blockedAsker(input: GroupTurnInput): Promise<boolean> {
    if (!this.settingsSql || !input.userId) return false;
    const state = await this.promptState?.().catch(() => undefined);
    try { return await askerBlocked(this.settingsSql, state?.refusal ?? NO_REFUSAL, Number(input.groupId), Number(input.userId)); }
    catch (error) {
      // Before migration 0032 there is nothing to enforce; holding would silence the whole group on a deploy order slip.
      if (/no such table/i.test(String((error as Error)?.message ?? ""))) { this.deps.log?.("group_refusal_table_missing", {}); return false; }
      this.deps.log?.("group_refusal_unavailable", {});
      return true;
    }
  }

  /** A fixed document reply (status, 结束文件对话): sent once, archived as a private row, never remembered. */
  private async sendPrivate(input: GroupTurnInput, text: string): Promise<Delivery | undefined> {
    if (!this.deliver) return undefined;
    const delivery = await this.deliver({ groupId: input.groupId, replyTo: input.turnId, text }).catch(() => "uncertain" as const);
    this.deps.log?.("group_document_reply", { delivery });
    if (input.userId && (delivery === "sent" || delivery === "uncertain")) {
      const row = botEntry({ groupId: input.groupId, userId: input.userId, turnId: input.turnId, text, at: new Date(this.deps.now?.() ?? Date.now()).toISOString(), uncertain: delivery === "uncertain", privateKnowledge: true });
      if (row) await this.ingestor.ingest([row]).catch(error => this.deps.log?.("group_ingest_failed", ingestFailureLog(error, "bot")));
      if (row) void this.archive?.logs([botRecord(row, delivery)]);
    }
    return delivery;
  }

  /** Await the full turn. Tests and in-process callers use this; the router uses fetch. */
  async turn(input: GroupTurnInput): Promise<GroupTurnResult> {
    try {
      return await runGroupTurn(await this.prepare(input), this.deps);
    } finally {
      this.turnState.delete(turnKey(input));
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "POST" || !["/turn", "/raw", "/ingest", "/files", "/interview", "/control", "/feedback"].includes(url.pathname)) return new Response(null, { status: 404 });
    let body: unknown;
    try { body = await request.json(); } catch { return new Response(null, { status: 400 }); }
    if (!body || typeof body !== "object") return new Response(null, { status: 400 });
    if (url.pathname === "/ingest") return this.ingestHttp(body);
    if (url.pathname === "/feedback") return this.feedbackHttp(body);
    if (url.pathname === "/files") return this.filesHttp(body);
    if (url.pathname === "/interview") return this.interviewHttp(body);
    if (url.pathname === "/control") return this.control(body);
    try {
      if (url.pathname === "/raw") {
        const raw = body as { system?: unknown; user?: unknown; selected?: GroupTurnInput["selected"]; backup?: unknown; groupId?: unknown; kind?: unknown };
        if (typeof raw.system !== "string" || typeof raw.user !== "string") return new Response(null, { status: 400 });
        // No selection in the body: the environment's default model and its chain (#960).
        const models = raw.selected ? { selected: raw.selected, backup: raw.backup } : { ...(await this.defaultModels()), ...(raw.backup !== undefined ? { backup: raw.backup } : {}) };
        // The caller may name its job for the trace; anything else is "raw".
        const kind = typeof raw.kind === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(raw.kind) ? raw.kind : "raw";
        const result = await runGroupRaw({ system: raw.system, user: raw.user, ...models, groupId: typeof raw.groupId === "string" ? raw.groupId : undefined, trace: { kind } }, this.deps);
        return Response.json(publicResult(result));
      }
      // The role is never taken from the request: it is read from D1 for this asker (#875).
      const { role: _ignored, ...input } = body as GroupTurnInput;
      if (typeof input.groupId !== "string" || typeof input.turnId !== "string" || typeof input.question !== "string") return new Response(null, { status: 400 });
      if (await this.blockedAsker(input)) return Response.json({ accepted: true, blocked: true });
      const accepted = await this.accept(input);
      return Response.json({ accepted: true, duplicate: accepted.duplicate }, { status: accepted.duplicate ? 200 : 202 });
    } catch {
      return new Response(null, { status: 400 });
    }
  }

  /**
   * POST /interview from the router (#923): { groupId, turnId, userId, text, directOnly }. The bot's reception-layer
   * entry; the asker's role is read from D1 like a turn's (#875), never from the body: the claim makes a repeated event a no-op, the reply quotes the message and goes out once. No model turn, no
   * conversation memory, no archive row (ingest already skips interview text). 202 once claimed, 200 for a duplicate.
   */
  private async interviewHttp(body: object): Promise<Response> {
    const input = body as { groupId?: unknown; turnId?: unknown; userId?: unknown; text?: unknown; directOnly?: unknown };
    const ID = /^[1-9][0-9]{0,18}$/;
    if (typeof input.groupId !== "string" || !ID.test(input.groupId) || typeof input.turnId !== "string" || !ID.test(input.turnId)
      || typeof input.userId !== "string" || !ID.test(input.userId) || typeof input.text !== "string" || !input.text.trim()) return new Response(null, { status: 400 });
    const { groupId, turnId, userId, text } = input as { groupId: string; turnId: string; userId: string; text: string };
    const at = new Date(this.deps.now?.() ?? Date.now()).toISOString();
    let created: boolean;
    try { created = await this.store.claim(groupId, { id: turnId, at, question: text, userId }); }
    catch { return new Response(null, { status: 503 }); }
    if (!created) return Response.json({ accepted: true, duplicate: true });
    const work = (async () => {
      try {
        const state = input.directOnly === true && this.forms ? await this.promptState?.().catch(() => undefined) : undefined;
        const answer = input.directOnly !== true ? INTERVIEW_INGRESS_DIRECT_ONLY
          : this.forms ? await interviewReply({ groupId, userId, turnId, question: text, admin: groupRoleFor(state?.policy, groupId, userId) === "admin" }, this.forms)
          : interviewFailure(new Error("storage"));
        const delivery = this.deliver ? await this.deliver({ groupId, replyTo: turnId, text: answer }).catch(() => "uncertain" as const) : undefined;
        this.deps.log?.("group_interview", { delivery: delivery ?? "none" });
      } finally {
        // An empty answer stores nothing: the claim stays, conversation_turns gets no row.
        await this.store.finish(groupId, turnId, { answer: "", provider: "", model: "", fallback: false, tools: [] }).catch(() => {});
      }
    })();
    this.ctx.waitUntil?.(work.catch(() => {}));
    return Response.json({ accepted: true, duplicate: false }, { status: 202 });
  }

  /**
   * POST /files from the router (#882): { event }. 202 at once; the archive runs after the response, one event at
   * a time per group, so the native reader is not asked twice at once from here. 200 { archived: false } when a
   * binding is missing (no GROUP_FILE_BUCKET: production before #1034, or a rollback). Nothing is retried.
   */
  private filesHttp(body: object): Response {
    const { event } = body as { event?: unknown };
    if (!event || typeof event !== "object") return new Response(null, { status: 400 });
    const files = this.files;
    if (!files) return Response.json({ archived: false });
    const run = this.filesChain.then(() => files.handle(event)).catch(() => this.deps.log?.("group_file_failed", { code: "unexpected" }));
    this.filesChain = run;
    this.ctx.waitUntil?.(run);
    return Response.json({ accepted: true }, { status: 202 });
  }

  /**
   * POST /ingest from the router: { receivedAt, event }. 200 once the rows are stored (or there are none).
   * 503 when a binding or the secret is missing or a write failed. The router still opens the turn (#1018);
   * the log carries stage, error name and a short code, and nothing from the message.
   */
  private async ingestHttp(body: object): Promise<Response> {
    const { receivedAt, event } = body as { receivedAt?: unknown; event?: unknown };
    if (typeof receivedAt !== "number" || !event || typeof event !== "object") return new Response(null, { status: 400 });
    // Before the store writes, so a message the store refuses is still archived. Never throws, never waited on.
    this.archiveEvent(event, receivedAt);
    try {
      const rows = entriesFromEvent(event, receivedAt);
      // #1036 / #1772: single write to group_message_images (serves both arrival keys and 10-min recent images).
      await this.recordMessageImages(event, receivedAt);
      let uploads = 0;
      try {
        // #880: uploads first. A failed write is a 503 like a failed archive write; the router still answers.
        uploads = this.documents ? await this.documents.capture(event, receivedAt) : 0;
      } catch (error) {
        throw new IngestStageError("documents", error);
      }
      if (uploads) this.deps.log?.("group_document_upload", { files: uploads });
      // #1154: the quoted ids and image count go to the D1 copy only; the R2 rows stay the bot's shape.
      const stored = await this.ingestor.ingest(rows, messageMeta(event));
      this.deps.log?.("group_ingest", { raw: stored.raw, dashboard: stored.dashboard });
      return Response.json({ stored: true, raw: stored.raw, dashboard: stored.dashboard });
    } catch (error) {
      const tagged = error instanceof IngestStageError ? error : new IngestStageError("entries", error);
      this.deps.log?.("group_ingest_failed", ingestFailureLog(tagged, "user"));
      return new Response(null, { status: 503 });
    }
  }
}
