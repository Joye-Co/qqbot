export const GOOGLE_AI_STUDIO_PROVIDER = "google-ai-studio";
export const GEMINI4_HYDROGEN_MODEL = "gemini-4-hydrogen";
export const GOOGLE_AI_STUDIO_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

/** Application budget, not the vendor window (#560). */
export const GEMINI4_HYDROGEN_LIMITS = { contextWindow: 256_000, maxTokens: 65_536 } as const;

/**
 * Gemini 4 Hydrogen on Google AI Studio (provider constants only, no SDK import: the dashboard Worker reads these through
 * the catalog). The stream and the bot's registration are in google-ai-studio-stream.ts.
 */
/**
 * Gemini 4 Hydrogen's levels (Google AI Studio「Thinking」, checked 2026-11-17, https://aistudio.google.com/docs/thinking):
 * low, medium, high and xhigh (Hydrogen is the only model with xhigh; default high). minimal is not supported on Gemini 4
 * and thinking cannot be turned off.
 */
export type GeminiThinkingLevel = "low" | "medium" | "high" | "xhigh";
const LEVELS: Record<GeminiThinkingLevel, string> = { low: "LOW", medium: "MEDIUM", high: "HIGH", xhigh: "XHIGH" };

/** pi-ai reasoning level → Hydrogen's. minimal becomes low, the lowest Gemini 4 level; anything else unknown is not guessed. */
export function geminiThinkingLevel(reasoning: string | undefined): GeminiThinkingLevel | undefined {
  if (reasoning === "minimal") return "low";
  return reasoning === "low" || reasoning === "medium" || reasoning === "high" || reasoning === "xhigh" ? reasoning : undefined;
}

/**
 * pi-ai sends Gemini's discrete `thinkingLevel` only for Gemini 3 ids and a token budget for any other id. This
 * rewrites the native request so Hydrogen gets `thinkingLevel`. A request with thinking off (budget 0) is unchanged.
 */
export function useThinkingLevel(payload: unknown, level: GeminiThinkingLevel): void {
  const config = (payload as { config?: { thinkingConfig?: Record<string, unknown> } } | undefined)?.config;
  const thinking = config?.thinkingConfig;
  if (!config || !thinking || typeof thinking.thinkingBudget !== "number" || thinking.thinkingBudget === 0) return;
  const { thinkingBudget: _budget, ...rest } = thinking;
  config.thinkingConfig = { ...rest, thinkingLevel: LEVELS[level] };
}
