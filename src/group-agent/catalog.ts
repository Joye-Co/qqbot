/**
 * Models the group Durable Object may call. Codex subscription providers are not in this list
 * (Joye, 2026-10-15).
 */
import { backupChain, reviewedChain, type BackupOption } from "../backup-model.js";
import { DEEPSEEK_OFFICIAL_PROVIDER, DEEPSEEK_V41_MODEL } from "../deepseek-official.js";
import { estimateTextTokens } from "../token-estimate.js";
import { GEMINI4_HYDROGEN_LIMITS, GEMINI4_HYDROGEN_MODEL, GOOGLE_AI_STUDIO_BASE_URL, GOOGLE_AI_STUDIO_PROVIDER } from "../google-ai-studio.js";
import { VERCEL_GATEWAY_PROVIDER, GEMINI4_ARGON_MODEL } from "../vercel-gateway.js";
import type { Model } from "@earendil-works/pi-ai";

export type GroupSecretName = "DEEPSEEK_API_KEY" | "VERCEL_AI_GATEWAY_KEY" | "GEMINI_API_KEY";
export type CatalogApi = "openai-completions" | "google-generative-ai";

export interface CatalogModel {
  provider: string;
  id: string;
  name: string;
  input: ("text" | "image")[];
  contextWindow: number;
  maxTokens: number;
  secret: GroupSecretName;
  baseUrl: string;
  api: CatalogApi;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  thinkingFormat?: "deepseek" | "openrouter";
  /** How long a turn may take to its first output before it counts as no_progress (#1146). Later outputs: the policy's progressMs. */
  firstProgressMs: number;
}

/** The first-output allowance of a model by name, for brain.ts, which has no catalog entry of its own. Unlisted models: undefined. */
export function firstProgressMsOf(model: { provider: string; id: string }): number | undefined {
  return GROUP_API_MODELS.find(entry => entry.provider === model.provider && entry.id === model.id)?.firstProgressMs;
}

/** Command Code was removed for good (#988); official DeepSeek is the only DeepSeek channel. */
export const GROUP_API_MODELS: readonly CatalogModel[] = [
  {
    provider: DEEPSEEK_OFFICIAL_PROVIDER,
    id: DEEPSEEK_V41_MODEL,
    name: "DeepSeek V4.1 Flash",
    input: ["text", "image"],
    contextWindow: 128_000,
    maxTokens: 32_768,
    secret: "DEEPSEEK_API_KEY",
    baseUrl: "https://api.deepseek.com",
    api: "openai-completions",
    cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
    thinkingFormat: "deepseek",
    firstProgressMs: 20_000,
  },
  {
    provider: VERCEL_GATEWAY_PROVIDER,
    id: GEMINI4_ARGON_MODEL,
    name: "Gemini 4 Argon",
    input: ["text", "image"],
    contextWindow: 256_000,
    maxTokens: 32_768,
    secret: "VERCEL_AI_GATEWAY_KEY",
    baseUrl: "https://ai-gateway.vercel.sh/v1",
    api: "openai-completions",
    cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
    thinkingFormat: "openrouter",
    // Medium reasoning does not stream and often takes over 20 s to the first output (#1146).
    firstProgressMs: 45_000,
  },
  {
    provider: GOOGLE_AI_STUDIO_PROVIDER,
    id: GEMINI4_HYDROGEN_MODEL,
    name: "Gemini 4 Hydrogen",
    input: ["text", "image"],
    ...GEMINI4_HYDROGEN_LIMITS,
    secret: "GEMINI_API_KEY",
    baseUrl: GOOGLE_AI_STUDIO_BASE_URL,
    api: "google-generative-ai",
    // Google AI Studio paid tier, USD per 1M tokens (checked 2026-11-17, https://aistudio.google.com/docs/pricing): output
    // includes thinking; cache reads are implicit caching. No prompt-length tiers.
    cost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
    firstProgressMs: 45_000,
  },
];

export interface PlanSkip {
  provider: string;
  id: string;
  reason: "codex_not_retained" | "unavailable" | "image_unsupported" | "context_too_large" | "backup_unverified";
}

/** Subscription Codex identities. They are never an attempt on this path. */
export function isCodexSubscription(model: { provider: string; id: string }): boolean {
  return model.provider === "openai-codex"
    || model.provider.startsWith("openai-codex-")
    || model.id === "gpt-6-astra"
    || model.id === "gpt-6.1-sol"
    || model.id === "gpt-5.6-luna";
}

/** Same effort map for API group models. */
export function groupThinkingLevel(model: { id: string; provider?: string }): "low" | "medium" | "high" | undefined {
  if (model.provider === "anthropic-official") return "low";
  if (model.provider === GOOGLE_AI_STUDIO_PROVIDER) return "low";
  if (model.provider === VERCEL_GATEWAY_PROVIDER) return "medium";
  return undefined;
}

export function toAgentModel(model: CatalogModel, baseUrl: string = model.baseUrl): Model<CatalogApi> {
  const base = {
    id: model.id,
    name: model.name,
    api: model.api,
    provider: model.provider,
    baseUrl,
    reasoning: true,
    input: [...model.input],
    cost: model.cost,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  };
  if (model.api !== "openai-completions") return base;
  return {
    ...base,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      maxTokensField: "max_tokens",
      ...(model.thinkingFormat ? { thinkingFormat: model.thinkingFormat } : {}),
    },
  };
}

function lookup(catalog: readonly CatalogModel[], option: BackupOption): CatalogModel | undefined {
  return catalog.find(model => model.provider === option.provider && model.id === option.id);
}

/**
 * Primary, then the reviewed API backup chain. A Codex selection is skipped and the API default
 * (official DeepSeek, #960) is used instead. An explicit non-Codex selection is never replaced by
 * that default (#649). An unverified backup list disables the backup; an empty one is no backup.
 */
export function planGroupModels(input: {
  selected?: { provider: string; id: string };
  backup?: unknown;
  text: string;
  images: number;
}, catalog: readonly CatalogModel[] = GROUP_API_MODELS): { attempts: CatalogModel[]; skipped: PlanSkip[] } {
  const skipped: PlanSkip[] = [];
  let primary: CatalogModel | undefined;
  let useDefault = !input.selected;
  if (input.selected) {
    if (isCodexSubscription(input.selected)) {
      skipped.push({ provider: input.selected.provider, id: input.selected.id, reason: "codex_not_retained" });
      useDefault = true;
    } else {
      primary = lookup(catalog, input.selected);
      if (!primary) {
        skipped.push({ provider: input.selected.provider, id: input.selected.id, reason: "unavailable" });
        return { attempts: [], skipped };
      }
    }
  }
  if (useDefault) primary ??= lookup(catalog, { provider: DEEPSEEK_OFFICIAL_PROVIDER, id: DEEPSEEK_V41_MODEL }) ?? catalog[0];
  let chain: BackupOption[] = [];
  try {
    chain = input.backup === undefined ? backupChain({}) : Array.isArray(input.backup) && input.backup.length === 0 ? [] : reviewedChain(input.backup);
  } catch {
    skipped.push({ provider: "", id: "", reason: "backup_unverified" });
  }
  const candidates: CatalogModel[] = [];
  if (primary) candidates.push(primary);
  for (const option of chain) {
    if (isCodexSubscription(option)) {
      skipped.push({ provider: option.provider, id: option.id, reason: "codex_not_retained" });
      continue;
    }
    const model = lookup(catalog, option);
    if (!model) skipped.push({ provider: option.provider, id: option.id, reason: "unavailable" });
    else if (!candidates.some(item => item.provider === model.provider && item.id === model.id)) candidates.push(model);
  }
  const tokens = estimateTextTokens(input.text);
  const attempts: CatalogModel[] = [];
  for (const model of candidates) {
    if (input.images > 0 && !model.input.includes("image")) {
      skipped.push({ provider: model.provider, id: model.id, reason: "image_unsupported" });
      continue;
    }
    if (tokens > model.contextWindow / 2) {
      skipped.push({ provider: model.provider, id: model.id, reason: "context_too_large" });
      continue;
    }
    attempts.push(model);
  }
  return { attempts, skipped };
}
