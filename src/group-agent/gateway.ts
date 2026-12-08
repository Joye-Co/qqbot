/**
 * Cloudflare AI Gateway for the group Durable Object (#712). Off by default: with the switch off,
 * or without a usable configuration, every URL and header is exactly the direct provider call.
 * With it on, every catalog model goes through the gateway: official DeepSeek with the key stored there,
 * Google AI Studio with the Worker's own key (CatalogModel.keyOnRequest) as the `key` query parameter.
 */
import { DEEPSEEK_OFFICIAL_PROVIDER } from "../deepseek-official.js";
import { GOOGLE_AI_STUDIO_PROVIDER } from "../google-ai-studio.js";
import { ProviderError } from "../provider-error.js";

export interface GatewayEnv {
  MODEL_VIA_AI_GATEWAY?: string;
  CF_AIG_ACCOUNT_ID?: string;
  CF_AIG_GATEWAY_ID?: string;
  CF_AIG_TOKEN?: string;
  CF_AIG_ENV?: string;
  CF_AIG_COLLECT_LOG_PAYLOAD?: string;
  CF_AIG_GROUP_SALT?: string;
}

export interface GatewayConfig {
  account: string;
  gatewayId: string;
  token: string;
  env: string;
  collectPayload: boolean;
  salt: string;
}

export type GatewayTask = "group-turn" | "group-raw";

const ON = /^(1|true|on|yes)$/i;
/**
 * Each catalog provider's path in the gateway (#988: every model goes through it when the switch is on). DeepSeek is a
 * built-in provider. Google AI Studio is a built-in provider; its native API path keeps the `v1beta` version, and the
 * key goes as a query parameter (keyInQueryFetch).
 */
const GATEWAY_PATH: Record<string, string> = {
  [DEEPSEEK_OFFICIAL_PROVIDER]: "deepseek",
  [GOOGLE_AI_STUDIO_PROVIDER]: "google-ai-studio/v1beta",
};

export interface GatewayResolution {
  config?: GatewayConfig;
  /** Set when the switch is on but the gateway cannot be used, so the caller logs one line. */
  fallbackReason?: "missing_token" | "missing_gateway";
}

/** Switch off (the default) means direct. Switch on without token or gateway also means direct. */
export function resolveGateway(env: GatewayEnv): GatewayResolution {
  if (!ON.test(env.MODEL_VIA_AI_GATEWAY ?? "")) return {};
  if (!env.CF_AIG_TOKEN) return { fallbackReason: "missing_token" };
  if (!env.CF_AIG_ACCOUNT_ID || !env.CF_AIG_GATEWAY_ID) return { fallbackReason: "missing_gateway" };
  return {
    config: {
      account: env.CF_AIG_ACCOUNT_ID,
      gatewayId: env.CF_AIG_GATEWAY_ID,
      token: env.CF_AIG_TOKEN,
      env: env.CF_AIG_ENV || "staging",
      // Production keeps metadata only; only an explicit "true" stores bodies.
      collectPayload: /^true$/i.test(env.CF_AIG_COLLECT_LOG_PAYLOAD ?? ""),
      salt: env.CF_AIG_GROUP_SALT ?? "",
    },
  };
}

/** The gateway base URL for a provider, or undefined when that provider stays direct. */
export function gatewayBaseUrl(config: GatewayConfig | undefined, provider: string): string | undefined {
  const path = config && Object.hasOwn(GATEWAY_PATH, provider) ? GATEWAY_PATH[provider] : undefined;
  if (!config || !path) return undefined;
  return `https://gateway.ai.cloudflare.com/v1/${config.account}/${config.gatewayId}/${path}`;
}

/** Pseudonymous group label for gateway metadata. The group number never leaves the Worker. */
export async function groupLabel(groupId: string, salt: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:${groupId}`));
  const hex = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  return `g-${hex.slice(0, 12)}`;
}

/**
 * Provider keys live in the gateway (BYOK, #722): the gateway only substitutes its stored key when
 * the request carries no `Authorization`, so the SDK's header is dropped on gateway requests.
 */
export function withoutProviderAuth(fetchImpl?: typeof fetch): typeof fetch {
  return (input, init) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.delete("authorization");
    return (fetchImpl ?? globalThis.fetch)(input, { ...init, headers });
  };
}

/** The SDK insists on an apiKey; on gateway requests it only fills the header withoutProviderAuth drops. */
export const BYOK_PLACEHOLDER = "byok";

/** A catalog price in USD per million tokens (pi-ai's unit). */
export interface ModelCost { input: number; output: number; cacheRead: number; cacheWrite: number }

/**
 * Providers whose gateway cost comes from our catalog (cf-aig-custom-cost, #1734): a custom provider has no
 * price list in the gateway, and Gemini 4 Hydrogen is newer than the gateway's; sending ours also keeps the
 * gateway's cost equal to group_agent_usage. DeepSeek is built in and priced by the gateway.
 */
export function gatewayPricedByCatalog(provider: string): boolean {
  if (!Object.hasOwn(GATEWAY_PATH, provider)) return false;
  return provider === GOOGLE_AI_STUDIO_PROVIDER || GATEWAY_PATH[provider].startsWith("custom-");
}

/**
 * The price sent to the gateway. Google AI Studio without cache rates: Gemini's prompt count includes the cached tokens,
 * and the gateway did not subtract them, so with a cache rate a cached token was charged at the input rate and again at
 * the cache rate (a staging call with 2,812 fresh + 15,613 cached input tokens showed $0.0308 instead of $0.0074,
 * #1734). Without cache rates the gateway ignores cache counts: every prompt token at the input rate, the
 * cost without Google's cache discount. group_agent_usage keeps the exact cost (pi-ai subtracts the cached tokens).
 */
export function gatewayCost(provider: string, cost: ModelCost): ModelCost {
  return provider === GOOGLE_AI_STUDIO_PROVIDER ? { ...cost, cacheRead: 0, cacheWrite: 0 } : cost;
}

/** Per-token decimal without an exponent: 7.5e-8 → "0.000000075". */
function perToken(perMillion: number): string {
  return (perMillion / 1_000_000).toFixed(15).replace(/\.?0+$/, "");
}

/**
 * `cf-aig-custom-cost` (Cloudflare「Custom costs」, checked 2026-11-17): per-token input, output and cache rates. Cache
 * rates are sent only when the catalog has one; a zero price sends nothing, so the gateway keeps its own.
 */
export function customCostHeader(cost: ModelCost): string | undefined {
  if (cost.input <= 0 && cost.output <= 0) return undefined;
  const parts = [`"per_token_in":${perToken(cost.input)}`, `"per_token_out":${perToken(cost.output)}`];
  if (cost.cacheRead > 0) parts.push(`"per_cache_read_token":${perToken(cost.cacheRead)}`);
  if (cost.cacheWrite > 0) parts.push(`"per_cache_write_token":${perToken(cost.cacheWrite)}`);
  return `{${parts.join(",")}}`;
}

/**
 * Headers added to a gateway request. The provider key comes from the gateway, except for keyOnRequest models.
 * - cost: the catalog price as `cf-aig-custom-cost`, so the gateway's logs and analytics show cost (gatewayPricedByCatalog).
 * - keyInQuery: marks the request for keyInQueryFetch, which moves the SDK's key header into the URL.
 */
export function gatewayHeaders(config: GatewayConfig, meta: { group: string; task: GatewayTask }, options: { cost?: ModelCost; keyInQuery?: boolean } = {}): Record<string, string> {
  const custom = options.cost ? customCostHeader(options.cost) : undefined;
  return {
    "cf-aig-authorization": `Bearer ${config.token}`,
    "cf-aig-metadata": JSON.stringify({ env: config.env, group: meta.group, task: meta.task }),
    "cf-aig-collect-log-payload": config.collectPayload ? "true" : "false",
    // One gateway attempt: our own backup chain and 90 s budget do the retrying.
    "cf-aig-max-attempts": "1",
    ...(custom ? { "cf-aig-custom-cost": custom } : {}),
    ...(options.keyInQuery ? { [KEY_IN_QUERY_HEADER]: "1" } : {}),
  };
}

/**
 * #1734: on Google AI Studio's native `:generateContent` / `:streamGenerateContent`, AI Gateway recognises a
 * request key only as the `key` query parameter (Cloudflare「Unified Billing → Credential precedence」, checked
 * 2026-11-17). @google/genai always sends it as `x-goog-api-key` and builds the URL itself with no hook, and pi-ai's
 * adapter refuses a custom fetch, so the gateway saw no key (error 2044 under「Require provider credentials」). A stored
 * gateway key does not help either: it would go upstream as `Authorization: Bearer`, which Google refuses for API keys.
 *
 * So the loop marks these requests with KEY_IN_QUERY_HEADER and this wrapper around the global fetch, which the SDK
 * calls, moves the key into the URL. It acts only on a marked request to the gateway host; everything else, including
 * the bot's direct calls to Google, passes through untouched. The marker never leaves the Worker.
 */
export const KEY_IN_QUERY_HEADER = "x-qqbot-gateway-key-in-query";
const GATEWAY_HOST = "gateway.ai.cloudflare.com";

export function keyInQueryFetch(inner: typeof fetch, host = GATEWAY_HOST): typeof fetch {
  return (input, init) => {
    const source = input instanceof Request ? input : undefined;
    const headers = new Headers(init?.headers ?? source?.headers);
    if (headers.get(KEY_IN_QUERY_HEADER) === null) return inner(input, init);
    headers.delete(KEY_IN_QUERY_HEADER);
    const url = new URL(source ? source.url : String(input));
    const key = headers.get("x-goog-api-key");
    if (url.host === host && key) {
      url.searchParams.set("key", key);
      headers.delete("x-goog-api-key");
    }
    return inner(source ? new Request(url, source) : url.toString(), { ...init, headers });
  };
}

const INSTALLED = Symbol.for("qqbot.gatewayKeyInQueryFetch");
/** Wraps the global fetch once per isolate (idempotent). Called by the loop before a keyInQuery request. */
export function ensureKeyInQueryFetch(): void {
  const g = globalThis as typeof globalThis & { [INSTALLED]?: true };
  if (g[INSTALLED]) return;
  globalThis.fetch = keyInQueryFetch(globalThis.fetch.bind(globalThis));
  g[INSTALLED] = true;
}

/** A 429 from the gateway is its spend limit: treat it as quota exhausted so the backup chain runs. */
export function gatewayQuota(error: ProviderError | undefined, viaGateway: boolean, text: string): ProviderError | undefined {
  if (!error || !viaGateway || error.category !== "rate_limit" || !/\b429\b/.test(text)) return error;
  return new ProviderError("quota");
}
