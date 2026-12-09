/**
 * Alias table for group model files. model-config.ts builds AVAILABLE_MODELS
 * from this list and checks it against the provider constants. The connector
 * resolves the same list before calling the group Durable Object, so a
 * configured alias cannot be replaced by a second table.
 */

/** Default model for a group without a file; the group Worker uses the admin page's setting first. */
export const GROUP_AGENT_DEFAULT = Object.freeze({
  provider: "meta-muse",
  id: "muse-ember-1.1",
});

export const MODEL_ALIASES = Object.freeze([
  Object.freeze({ alias: "ds41", provider: "deepseek-official", id: "deepseek-flash" }),
  Object.freeze({ alias: "sonnet55", provider: "anthropic-official", id: "claude-sonnet-5-5" }),
  Object.freeze({ alias: "haiku55", provider: "anthropic-official", id: "claude-haiku-5-5" }),
  Object.freeze({ alias: "gemini4", provider: "vercel-gateway", id: "google/gemini-4-argon" }),
  Object.freeze({ alias: "hydrogen", provider: "google-ai-studio", id: "gemini-4-hydrogen" }),
  Object.freeze({ alias: "ember", provider: "meta-muse", id: "muse-ember-1.1" }),
]);

/**
 * Aliases that no longer exist, and the alias a stored value is read as. `ds` was Command Code's DeepSeek V4.1 Flash
 * (#988), read as the same model on the official channel. `gpt6`, `gpt6a`, `gpt6p`, `gpt61s`, and `luna` were personal
 * Codex subscription aliases (#102), retired into `ds41`. The three `ag-*` were Antigravity's Gemini 4 models through
 * Magpie (#1716), read as Gemini 4 Hydrogen on Google AI Studio. Only for values already stored (D1 rows, the bot's
 * model files): a new retired alias is refused like any unknown alias.
 */
export const RETIRED_ALIASES = Object.freeze({
  ds: "ds41",
  gpt6: "ds41",
  gpt6a: "ds41",
  gpt6p: "ds41",
  gpt61s: "ds41",
  luna: "ds41",
  "ag-carbon": "hydrogen",
  "ag-argon": "hydrogen",
  "ag-hydrogen": "hydrogen",
});

/** A stored alias as it is read now: a retired one becomes its replacement, anything else is returned unchanged. */
export function storedAlias(alias) {
  return typeof alias === "string" && Object.hasOwn(RETIRED_ALIASES, alias) ? RETIRED_ALIASES[alias] : alias;
}

/**
 * Group model file → the model the route must pass. null is unset (official
 * DeepSeek, #960). A known alias is that alias, never the unset default; a retired one is its replacement (#988).
 * An unknown alias is invalid: the caller must not substitute the default.
 */
export function modelFromGroupRecord(record) {
  if (record == null) {
    return { provider: GROUP_AGENT_DEFAULT.provider, id: GROUP_AGENT_DEFAULT.id, alias: "ember", source: "unset" };
  }
  if (typeof record !== "object" || typeof record.alias !== "string") return { source: "invalid" };
  const alias = storedAlias(record.alias);
  const found = MODEL_ALIASES.find((model) => model.alias === alias);
  if (!found) return { source: "invalid", alias: record.alias };
  return { provider: found.provider, id: found.id, alias: found.alias, source: "group" };
}

/** provider/id for a resolvable record, or undefined when the file must not be replaced. */
export function selectedFromGroupRecord(record) {
  const resolved = modelFromGroupRecord(record);
  if (resolved.source === "invalid") return undefined;
  return { provider: resolved.provider, id: resolved.id };
}
