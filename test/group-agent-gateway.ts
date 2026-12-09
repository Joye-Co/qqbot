import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createFauxCore, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { DEEPSEEK_OFFICIAL_PROVIDER } from "../src/deepseek-official.js";
import { GOOGLE_AI_STUDIO_PROVIDER, GEMINI4_HYDROGEN_MODEL } from "../src/google-ai-studio.js";
import { META_MUSE_PROVIDER } from "../src/meta-muse.js";
import { GEMINI4_ARGON_MODEL, VERCEL_GATEWAY_PROVIDER } from "../src/vercel-gateway.js";
import { GROUP_API_MODELS, toAgentModel } from "../src/group-agent/catalog.js";
import { geminiStream } from "../src/google-ai-studio-stream.js";
import { KEY_IN_QUERY_HEADER, VERCEL_CUSTOM_SLUG, customCostHeader, gatewayBaseUrl, gatewayCost, gatewayHeaders, gatewayPricedByCatalog, groupLabel, keyInQueryFetch, resolveGateway, type GatewayEnv } from "../src/group-agent/gateway.js";
import { runGroupRaw, runGroupTurn } from "../src/group-agent/loop.js";
import { GroupAgent } from "../src/group-agent/object.js";
import { MemoryGroupSessionStore } from "../src/group-agent/session-store.js";

const TOKEN = "synthetic-aig-token";
const ON: GatewayEnv = {
  MODEL_VIA_AI_GATEWAY: "true",
  CF_AIG_ACCOUNT_ID: "acct0001",
  CF_AIG_GATEWAY_ID: "gw-test",
  CF_AIG_TOKEN: TOKEN,
};
const secrets = { get: () => "synthetic-provider-key" };

interface Seen { baseUrl: string; headers?: Record<string, string>; provider: string; apiKey?: string; fetch?: typeof fetch; reasoning?: string }

function recorder(responses: Parameters<ReturnType<typeof createFauxCore>["setResponses"]>[0]) {
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses(responses);
  const seen: Seen[] = [];
  const streamFn: Parameters<typeof runGroupTurn>[1]["streamFn"] = (model, context, options) => {
    seen.push({ baseUrl: model.baseUrl, headers: options?.headers as Record<string, string> | undefined, provider: model.provider, apiKey: options?.apiKey, fetch: (options as { fetch?: typeof fetch } | undefined)?.fetch, reasoning: options?.reasoning });
    return faux.streamSimple(model, context, options);
  };
  return { seen, streamFn };
}

/** These tests follow the Gemini tier then the official backup; with nothing selected the default is official DeepSeek only (#960). */
const GEMINI = { provider: VERCEL_GATEWAY_PROVIDER, id: GEMINI4_ARGON_MODEL };
const VERCEL_DIRECT = "https://ai-gateway.vercel.sh/v1";

async function turn(env: GatewayEnv, responses: Parameters<typeof recorder>[0], extra: { selected?: { provider: string; id: string } } = {}, keys: { get: (name: string) => string | undefined } = secrets) {
  const { seen, streamFn } = recorder(responses);
  const logs: { event: string; data: Record<string, unknown> }[] = [];
  const resolved = resolveGateway(env);
  const result = await runGroupTurn({ groupId: "123456", turnId: "t1", question: "hi", at: "2026-10-15T00:00:00.000Z", selected: GEMINI, ...extra }, {
    store: new MemoryGroupSessionStore(), secrets: keys, tools: [], streamFn,
    gateway: resolved.config, gatewayFallback: resolved.fallbackReason,
    log: (event, data) => logs.push({ event, data }),
  });
  return { seen, logs, result };
}

test("switch off or unset: direct URL, no gateway headers, no log", async () => {
  for (const env of [{}, { ...ON, MODEL_VIA_AI_GATEWAY: undefined }, { ...ON, MODEL_VIA_AI_GATEWAY: "false" }]) {
    const { seen, logs, result } = await turn(env, [fauxAssistantMessage(fauxText("ok"))]);
    assert.equal(result.text, "ok");
    assert.equal(seen[0].baseUrl, GROUP_API_MODELS.find(m => m.provider === VERCEL_GATEWAY_PROVIDER)!.baseUrl);
    assert.equal(seen[0].baseUrl, VERCEL_DIRECT);
    assert.equal(seen[0].headers, undefined);
    assert.deepEqual(logs, []);
  }
});

test("switch on: gateway URL, auth, metadata without the group number, one attempt", async () => {
  const { seen, result } = await turn(ON, [fauxAssistantMessage(fauxText("ok"))]);
  assert.equal(result.text, "ok");
  assert.equal(seen[0].baseUrl, "https://gateway.ai.cloudflare.com/v1/acct0001/gw-test/custom-vercel/v1");
  const headers = seen[0].headers!;
  assert.equal(headers["cf-aig-authorization"], `Bearer ${TOKEN}`);
  assert.equal(headers["cf-aig-max-attempts"], "1");
  assert.equal(headers["cf-aig-collect-log-payload"], "false");
  const meta = JSON.parse(headers["cf-aig-metadata"]);
  assert.deepEqual(Object.keys(meta).sort(), ["env", "group", "task"]);
  assert.equal(meta.env, "staging");
  assert.equal(meta.task, "group-turn");
  assert.match(meta.group, /^g-[0-9a-f]{12}$/);
  assert.equal(headers["cf-aig-metadata"].includes("123456"), false);
  // #1734: Vercel is a custom provider (no price list in the gateway) whose key is stored there.
  assert.deepEqual(JSON.parse(headers["cf-aig-custom-cost"]), { per_token_in: 0.000002, per_token_out: 0.00001, per_cache_read_token: 0.0000001 });
  assert.equal(headers[KEY_IN_QUERY_HEADER], undefined, "a stored key: nothing to move");
});

test("#1734 custom cost: per-token rates without exponents, catalog-priced providers only, nothing for a zero price", () => {
  assert.equal(customCostHeader({ input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 }), '{"per_token_in":0.0000015,"per_token_out":0.0000075,"per_cache_read_token":0.000000075}');
  assert.equal(customCostHeader({ input: 1, output: 2, cacheRead: 0, cacheWrite: 0.5 }), '{"per_token_in":0.000001,"per_token_out":0.000002,"per_cache_write_token":0.0000005}');
  assert.equal(customCostHeader({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }), undefined);
  assert.equal(gatewayPricedByCatalog(GOOGLE_AI_STUDIO_PROVIDER), true, "newer than the gateway's price list");
  assert.equal(gatewayPricedByCatalog(VERCEL_GATEWAY_PROVIDER), true, "custom provider");
  assert.equal(gatewayPricedByCatalog(DEEPSEEK_OFFICIAL_PROVIDER), false, "built-in: the gateway prices it itself");
  assert.equal(gatewayPricedByCatalog("constructor"), false);
  const hydrogen = { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 };
  assert.deepEqual(gatewayCost(GOOGLE_AI_STUDIO_PROVIDER, hydrogen), { input: 1.5, output: 7.5, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(gatewayCost(VERCEL_GATEWAY_PROVIDER, hydrogen), hydrogen, "others keep their cache rate");
  const plain = gatewayHeaders(resolveGateway(ON).config!, { group: "g-x", task: "group-turn" });
  assert.equal(plain["cf-aig-custom-cost"], undefined);
  assert.equal(plain[KEY_IN_QUERY_HEADER], undefined);
});

test("#988 every catalog model goes through the gateway: deepseek built-in, vercel to custom-vercel, Google AI Studio built-in with the Worker's key in the URL", async () => {
  const config = resolveGateway(ON).config;
  assert.equal(gatewayBaseUrl(config, DEEPSEEK_OFFICIAL_PROVIDER), "https://gateway.ai.cloudflare.com/v1/acct0001/gw-test/deepseek");
  assert.equal(gatewayBaseUrl(config, VERCEL_GATEWAY_PROVIDER), "https://gateway.ai.cloudflare.com/v1/acct0001/gw-test/custom-vercel/v1");
  assert.equal(gatewayBaseUrl(config, GOOGLE_AI_STUDIO_PROVIDER), "https://gateway.ai.cloudflare.com/v1/acct0001/gw-test/google-ai-studio/v1beta");
  assert.equal(gatewayBaseUrl(config, "magpie-gateway"), undefined, "Magpie has no path any more");
  assert.equal(VERCEL_CUSTOM_SLUG, "vercel");
  assert.equal(gatewayBaseUrl(config, "cmd-code"), undefined, "Command Code has no path any more");
  assert.equal(gatewayBaseUrl(config, "constructor"), undefined, "only the table's own keys");
  assert.equal(gatewayBaseUrl(config, META_MUSE_PROVIDER), undefined, "Meta Muse is direct-only (CF AI Gateway retired)");
  for (const model of GROUP_API_MODELS.filter(m => m.provider !== META_MUSE_PROVIDER)) assert.ok(gatewayBaseUrl(config, model.provider), model.provider);
  const { seen } = await turn(ON, [fauxAssistantMessage(fauxText("d"))], { selected: { provider: DEEPSEEK_OFFICIAL_PROVIDER, id: "deepseek-flash" } }, { get: () => undefined });
  assert.equal(seen[0].baseUrl, "https://gateway.ai.cloudflare.com/v1/acct0001/gw-test/deepseek");
  assert.equal(seen[0].headers!["cf-aig-authorization"], `Bearer ${TOKEN}`);
  assert.equal(seen[0].headers!["cf-aig-custom-cost"], undefined, "DeepSeek is built in: the gateway has its price");
  const gemini = await turn(ON, [fauxAssistantMessage(fauxText("g"))], { selected: { provider: GOOGLE_AI_STUDIO_PROVIDER, id: GEMINI4_HYDROGEN_MODEL } }, { get: name => name === "GEMINI_API_KEY" ? "synthetic-gemini-key" : undefined });
  assert.equal(gemini.result.text, "g");
  assert.equal(gemini.seen[0].baseUrl, "https://gateway.ai.cloudflare.com/v1/acct0001/gw-test/google-ai-studio/v1beta");
  assert.equal(gemini.seen[0].headers!["cf-aig-authorization"], `Bearer ${TOKEN}`);
  assert.equal(gemini.seen[0].apiKey, "synthetic-gemini-key", "the Worker's own key, not the BYOK placeholder");
  assert.equal(gemini.seen[0].fetch, undefined, "the native adapter refuses a custom fetch");
  assert.equal(gemini.seen[0].reasoning, "low");
  assert.deepEqual(JSON.parse(gemini.seen[0].headers!["cf-aig-custom-cost"]), { per_token_in: 0.0000015, per_token_out: 0.0000075 }, "Google's list price without a cache rate: the gateway double-counted cached tokens");
  assert.equal(gemini.seen[0].headers![KEY_IN_QUERY_HEADER], "1", "marked for keyInQueryFetch: the gateway takes this key only from the URL (2044)");
});

test("#1734 keyInQueryFetch: a marked gateway request carries the key in the URL, nothing else changes", async () => {
  const calls: { url: string; headers: Headers }[] = [];
  const inner = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: input instanceof Request ? input.url : String(input), headers: new Headers(init?.headers) });
    return new Response("ok");
  }) as typeof fetch;
  const wrapped = keyInQueryFetch(inner);
  const url = "https://gateway.ai.cloudflare.com/v1/a/g/google-ai-studio/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse";
  await wrapped(url, { method: "POST", headers: { "x-goog-api-key": "synthetic-gemini-key", [KEY_IN_QUERY_HEADER]: "1", "cf-aig-authorization": "Bearer t" }, body: "{}" });
  const moved = new URL(calls[0].url);
  assert.equal(moved.searchParams.get("key"), "synthetic-gemini-key");
  assert.equal(moved.searchParams.get("alt"), "sse", "the SDK's own parameter stays");
  assert.equal(calls[0].headers.get("x-goog-api-key"), null, "one place only");
  assert.equal(calls[0].headers.get(KEY_IN_QUERY_HEADER), null, "the marker never leaves the Worker");
  assert.equal(calls[0].headers.get("cf-aig-authorization"), "Bearer t");
  await wrapped(url, { headers: { "x-goog-api-key": "synthetic-gemini-key" } });
  assert.equal(new URL(calls[1].url).searchParams.get("key"), null, "unmarked: untouched");
  assert.equal(calls[1].headers.get("x-goog-api-key"), "synthetic-gemini-key");
  await wrapped("https://generativelanguage.googleapis.com/v1beta/models/x:generateContent", { headers: { "x-goog-api-key": "k", [KEY_IN_QUERY_HEADER]: "1" } });
  assert.equal(new URL(calls[2].url).searchParams.get("key"), null, "only the gateway host gets a key in the URL");
  assert.equal(calls[2].headers.get("x-goog-api-key"), "k");
  assert.equal(calls[2].headers.get(KEY_IN_QUERY_HEADER), null);
});

test("#1734 the real Google SDK through keyInQueryFetch sends the key as ?key= and no key header", async () => {
  const seen: { url: string; key: string | undefined; marker: string | undefined }[] = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url ?? "", key: req.headers["x-goog-api-key"] as string | undefined, marker: req.headers[KEY_IN_QUERY_HEADER] as string | undefined });
    res.writeHead(400, { "content-type": "application/json" });
    res.end('{"error":{"code":400,"message":"synthetic"}}');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const original = globalThis.fetch;
  globalThis.fetch = keyInQueryFetch(original, host);
  try {
    const model = { ...GROUP_API_MODELS.find(m => m.provider === GOOGLE_AI_STUDIO_PROVIDER)!, baseUrl: `http://${host}/v1/a/g/google-ai-studio/v1beta` };
    const stream = geminiStream(toAgentModel(model, model.baseUrl) as never, { systemPrompt: "s", messages: [{ role: "user", content: "hi", timestamp: 0 }] } as never,
      { apiKey: "synthetic-gemini-key", headers: { [KEY_IN_QUERY_HEADER]: "1" } } as never);
    for await (const _ of stream) { /* drain to the synthetic error */ }
  } finally {
    globalThis.fetch = original;
    server.close();
  }
  assert.equal(seen.length, 1);
  const url = new URL(seen[0].url, `http://${host}`);
  assert.equal(url.pathname, "/v1/a/g/google-ai-studio/v1beta/models/gemini-4-hydrogen:streamGenerateContent");
  assert.equal(url.searchParams.get("key"), "synthetic-gemini-key");
  assert.equal(seen[0].key, undefined);
  assert.equal(seen[0].marker, undefined);
});

test("payload logging is off by default and on only for an explicit true", () => {
  assert.equal(resolveGateway(ON).config?.collectPayload, false);
  assert.equal(resolveGateway({ ...ON, CF_AIG_COLLECT_LOG_PAYLOAD: "" }).config?.collectPayload, false);
  assert.equal(resolveGateway({ ...ON, CF_AIG_COLLECT_LOG_PAYLOAD: "1" }).config?.collectPayload, false);
  const staging = resolveGateway({ ...ON, CF_AIG_COLLECT_LOG_PAYLOAD: "true", CF_AIG_ENV: "staging" }).config!;
  assert.equal(gatewayHeaders(staging, { group: "g-x", task: "group-turn" })["cf-aig-collect-log-payload"], "true");
});

test("switch on without a token falls back to direct and logs one line without secrets", async () => {
  const { CF_AIG_TOKEN: _drop, ...noToken } = ON;
  const { seen, logs, result } = await turn(noToken, [fauxAssistantMessage(fauxText("ok"))]);
  assert.equal(result.text, "ok");
  assert.equal(seen[0].baseUrl, VERCEL_DIRECT);
  assert.equal(seen[0].headers, undefined);
  assert.deepEqual(logs, [{ event: "ai_gateway_direct", data: { reason: "missing_token" } }]);
  assert.equal(resolveGateway({ ...ON, CF_AIG_GATEWAY_ID: undefined }).fallbackReason, "missing_gateway");
});

test("gateway 429 counts as quota and runs the backup chain; direct 429 keeps its category", async () => {
  const { seen, result } = await turn(ON, [
    fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 spend limit exceeded" }),
    fauxAssistantMessage(fauxText("备用")),
  ]);
  assert.equal(result.text, "备用");
  assert.equal(result.fallback, true);
  assert.equal(seen.length, 2);
  assert.equal(seen[1].provider, DEEPSEEK_OFFICIAL_PROVIDER);
  assert.equal(seen[1].baseUrl, "https://gateway.ai.cloudflare.com/v1/acct0001/gw-test/deepseek");
  const direct = await turn({}, [fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 too many requests" }), fauxAssistantMessage([], { stopReason: "error", errorMessage: "429" })]);
  assert.equal(direct.result.failure, "rate_limit");
});

test("raw prompts carry task group-raw and the same switch", async () => {
  const { seen, streamFn } = recorder([fauxAssistantMessage(fauxText("report"))]);
  const config = resolveGateway(ON).config;
  const result = await runGroupRaw({ system: "s", user: "u", groupId: "123456", selected: GEMINI }, { secrets, streamFn, gateway: config });
  assert.equal(result.text, "report");
  assert.equal(JSON.parse(seen[0].headers!["cf-aig-metadata"]).task, "group-raw");
  const off = recorder([fauxAssistantMessage(fauxText("report"))]);
  await runGroupRaw({ system: "s", user: "u", groupId: "123456", selected: GEMINI }, { secrets, streamFn: off.streamFn });
  assert.equal(off.seen[0].headers, undefined);
  assert.equal(off.seen[0].baseUrl, VERCEL_DIRECT);
});

test("group label is stable, salted and does not contain the group id", async () => {
  const a = await groupLabel("123456", "s1");
  assert.equal(a, await groupLabel("123456", "s1"));
  assert.notEqual(a, await groupLabel("123456", "s2"));
  assert.notEqual(a, await groupLabel("123457", "s1"));
  assert.equal(a.includes("123456"), false);
});

test("GroupAgent reads the switch from its env", async () => {
  const { seen, streamFn } = recorder([fauxAssistantMessage(fauxText("ok")), fauxAssistantMessage(fauxText("ok"))]);
  const on = new GroupAgent({}, { ...ON }, { streamFn, store: new MemoryGroupSessionStore() });
  await on.turn({ groupId: "123456", turnId: "a", question: "hi", selected: GEMINI });
  const off = new GroupAgent({}, { VERCEL_AI_GATEWAY_KEY: "k" }, { streamFn, store: new MemoryGroupSessionStore() });
  await off.turn({ groupId: "123456", turnId: "a", question: "hi", selected: GEMINI });
  assert.equal(seen[0].baseUrl, "https://gateway.ai.cloudflare.com/v1/acct0001/gw-test/custom-vercel/v1", "through the gateway without VERCEL_AI_GATEWAY_KEY");
  assert.equal(seen[1].baseUrl, VERCEL_DIRECT);
});

test("switch on: no provider key on the request, so the gateway's stored key applies (#722)", async () => {
  const { seen, result } = await turn(ON, [fauxAssistantMessage(fauxText("ok"))], {}, { get: () => undefined });
  assert.equal(result.text, "ok");
  assert.notEqual(seen[0].apiKey, "synthetic-provider-key");
  const sent: Headers[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => { sent.push(new Headers(init?.headers)); return new Response("{}"); }) as typeof fetch;
  try {
    await seen[0].fetch!("https://gateway.ai.cloudflare.com/v1/acct0001/gw-test/deepseek/chat/completions", {
      headers: { Authorization: "Bearer byok", "cf-aig-authorization": `Bearer ${TOKEN}` },
    });
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(sent[0].get("authorization"), null);
  assert.equal(sent[0].get("cf-aig-authorization"), `Bearer ${TOKEN}`);
});

test("switch off still needs the provider key and sends it directly", async () => {
  const missing = await turn({}, [fauxAssistantMessage(fauxText("ok"))], {}, { get: () => undefined });
  assert.equal(missing.result.failure, "authentication");
  const { seen } = await turn({}, [fauxAssistantMessage(fauxText("ok"))]);
  assert.equal(seen[0].apiKey, "synthetic-provider-key");
  assert.equal(seen[0].fetch, undefined);
});
