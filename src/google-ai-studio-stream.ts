import type { AssistantMessageEventStream, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { streamSimple as googleStreamSimple } from "@earendil-works/pi-ai/api/google-generative-ai";
import { geminiThinkingLevel, useThinkingLevel } from "./google-ai-studio.js";

/**
 * Gemini on Google AI Studio through pi-ai's native `google-generative-ai` adapter, which keeps Gemini's thought
 * signatures across tool calls (the OpenAI-compatible endpoint returns them in `extra_content`, which
 * `openai-completions` drops), and sends `thinkingLevel` instead of pi-ai's token budget (useThinkingLevel).
 * The adapter refuses a custom fetch, so the key always travels on the request.
 */
export function geminiStream(model: Model<"google-generative-ai">, context: Parameters<typeof googleStreamSimple>[1], options?: SimpleStreamOptions): AssistantMessageEventStream {
  // No level asked (raw jobs, reviews): low, the chat level, rather than pi-ai's "thinking off" budget of 0.
  const level = geminiThinkingLevel(options?.reasoning) ?? "low";
  const next = options?.onPayload;
  return googleStreamSimple(model, context, {
    ...options,
    // pi-ai's Google adapter stops at high; the real level is written in onPayload.
    reasoning: level === "xhigh" ? "high" : level,
    onPayload: async (payload, m) => {
      useThinkingLevel(payload, level);
      const replaced = await next?.(payload, m);
      return replaced === undefined ? payload : replaced;
    },
  });
}
