export const META_MUSE_PROVIDER = "meta-muse";
export const MUSE_EMBER_MODEL = "muse-ember-1.1";
export const META_MUSE_BASE_URL = "https://api.meta.ai/v1";

/** Application budget, not the vendor window. */
export const MUSE_EMBER_LIMITS = { contextWindow: 128_000, maxTokens: 32_768 } as const;

export type MuseThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/**
 * `muse-ember-1.1` rejects `reasoning.effort: "none"` (HTTP 400) and supports
 * `[minimal, low, medium, high, xhigh, max]`. Marking `off` null stops pi-ai from sending `none`.
 */
export const MUSE_THINKING_LEVEL_MAP = {
  off: null,
  xhigh: "xhigh",
  max: "max",
} as const;

export function museThinkingLevel(reasoning: string | undefined): MuseThinkingLevel | undefined {
  return reasoning === "minimal"
    || reasoning === "low"
    || reasoning === "medium"
    || reasoning === "high"
    || reasoning === "xhigh"
    || reasoning === "max"
    ? reasoning
    : undefined;
}
