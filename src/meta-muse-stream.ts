import type { AssistantMessageEventStream, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { streamSimple as responsesStreamSimple } from "@earendil-works/pi-ai/api/openai-responses";
import { museThinkingLevel } from "./meta-muse.js";

/**
 * Meta Muse Ember via pi-ai's `openai-responses` adapter. Defaults omitted reasoning to `low`
 * because `muse-ember-1.1` rejects `reasoning.effort: "none"` (HTTP 400).
 */
export function museStream(
  model: Model<"openai-responses">,
  context: Parameters<typeof responsesStreamSimple>[1],
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  const level = museThinkingLevel(options?.reasoning) ?? "low";
  return responsesStreamSimple(model, context, {
    ...options,
    reasoning: level,
  });
}
