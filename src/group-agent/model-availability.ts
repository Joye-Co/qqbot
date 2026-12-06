/**
 * Which catalog models this group Worker can actually call (#988): the admin page offers only those, and the group's
 * switch_model refuses the rest. Only names and booleans, never a secret value.
 */
import { GROUP_API_MODELS, type CatalogModel, type GroupSecretName } from "./catalog.js";

/** Reached only through the dashboard Worker's GROUP_JOBS service binding, like /content/run. */
export const MODEL_AVAILABILITY_PATH = "/models/available";

export type ModelAvailabilityEnv = Partial<Record<GroupSecretName, string>>;

export interface ModelAvailability {
  provider: string;
  id: string;
  /** The Worker secret a direct call needs. */
  secret: GroupSecretName;
  available: boolean;
  /** secret: a direct call with the Worker secret. */
  via?: "secret";
  /** Set when unavailable: the Worker secret is missing. */
  reason?: "missing_secret";
}

/**
 * Each catalog model is called directly and needs a non-empty Worker secret, the same test as envSecrets (object.ts).
 */
export function modelAvailability(env: ModelAvailabilityEnv, options: {
  /** The loop's secret source (object.ts envSecrets, or a test's). Defaults to the env value. */
  secret?: (name: GroupSecretName) => string | undefined;
  catalog?: readonly CatalogModel[];
} = {}): ModelAvailability[] {
  return (options.catalog ?? GROUP_API_MODELS).map(model => {
    const base = { provider: model.provider, id: model.id, secret: model.secret };
    const value = options.secret ? options.secret(model.secret) : env[model.secret];
    if (typeof value === "string" && value.length > 0) return { ...base, available: true, via: "secret" as const };
    return { ...base, available: false, reason: "missing_secret" as const };
  });
}

/** GET /models/available → { models: ModelAvailability[] }. */
export function handleModelAvailability(request: Request, env: ModelAvailabilityEnv): Response {
  if (request.method !== "GET") return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "content-type": "application/json" } });
  return new Response(JSON.stringify({ models: modelAvailability(env) }), { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
