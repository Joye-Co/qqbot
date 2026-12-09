import assert from "node:assert/strict";
import test from "node:test";
import { normalizeContext, type Model } from "@earendil-works/pi-ai";
import { GROUP_API_MODELS, toAgentModel } from "../src/group-agent/catalog.js";
import { META_MUSE_PROVIDER, MUSE_EMBER_MODEL, museThinkingLevel } from "../src/meta-muse.js";
import { museStream } from "../src/meta-muse-stream.js";

const catalogEntry = GROUP_API_MODELS.find(m => m.provider === META_MUSE_PROVIDER && m.id === MUSE_EMBER_MODEL)!;
const model = toAgentModel(catalogEntry) as Model<"openai-responses">;

async function payloadFor(reasoning?: "minimal" | "low" | "medium" | "high" | "xhigh"): Promise<any> {
  let seen: unknown;
  const context = normalizeContext({ systemPrompt: "S", messages: [{ role: "user", content: "U", timestamp: 0 }] });
  const out = await museStream(model, context, {
    apiKey: "synthetic-meta-key",
    ...(reasoning ? { reasoning } : {}),
    onPayload: (payload) => { seen = structuredClone(payload); throw new Error("stop before network"); },
  }).result();
  assert.match(out.errorMessage ?? "", /stop before network/);
  return seen;
}

test("museThinkingLevel accepts Ember levels and rejects none/off/unknown", () => {
  for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
    assert.equal(museThinkingLevel(level), level);
  }
  assert.equal(museThinkingLevel("none"), undefined);
  assert.equal(museThinkingLevel("off"), undefined);
  assert.equal(museThinkingLevel(undefined), undefined);
});

test("museStream defaults omitted reasoning to low and preserves requested Ember levels", async () => {
  for (const [asked, expected] of [
    [undefined, "low"],
    ["minimal", "minimal"],
    ["low", "low"],
    ["high", "high"],
    ["xhigh", "xhigh"],
  ] as const) {
    const payload = await payloadFor(asked);
    assert.equal(payload.model, MUSE_EMBER_MODEL);
    assert.equal(payload.store, false);
    assert.equal(payload.reasoning?.effort, expected, String(asked));
  }
});
