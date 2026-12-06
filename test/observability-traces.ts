/**
 * Every model call leaves one Langfuse trace through the OTLP Collector, and 有用/没用 votes
 * become `user_feedback` scores on the same trace. A group turn, a background-job call (runGroupRaw) and a web turn
 * become span trees with the full input, every reply block and every tool call; the exporter gzips OTLP JSON to the
 * Collector, retries, and never throws. Synthetic ids and text only.
 */
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Type } from "typebox";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { nodeSql } from "../src/db/sql.js";
import { GroupAgent } from "../src/group-agent/object.js";
import { D1GroupSessionStore } from "../src/group-agent/session-store.js";
import { groupToolDeps } from "../src/group-agent/host-tools.js";
import { runGroupRaw, type HostTool } from "../src/group-agent/loop.js";
import { DEEPSEEK_OFFICIAL_PROVIDER, DEEPSEEK_V41_MODEL } from "../src/deepseek-official.js";
import { callSpans, traceIdFor, type CallTrace } from "../src/observability/llm-trace.js";
import { TraceExporter, flushTraces, releaseOf, traceConfig, type ScoreInput, type TraceTarget } from "../src/observability/exporter.js";
import { otlpTraces, type SpanRecord } from "../src/observability/otlp.js";
import { fullTurnSource, type TurnLog } from "../src/web-agent/turn-log.js";
import { webTurnTrace } from "../src/web-agent/turn-trace.js";

const AT = "2026-10-27T01:00:00.000Z";
const GROUP = "20002", ASKER = "40004", SALT = "test-salt";
const CMD = { provider: "vercel-gateway", id: "google/gemini-4-argon" };

function fakeTraces(environment = "staging") {
  const calls: CallTrace[] = [];
  const scores: ScoreInput[] = [];
  const deleted: { traceId: string; voter: string }[] = [];
  const target: TraceTarget = {
    call: async trace => { calls.push(trace); },
    traceId: (kind, key) => traceIdFor(environment, kind, key),
    score: async score => { scores.push(score); },
    deleteScore: async (traceId, voter) => { deleted.push({ traceId, voter }); },
  };
  return { calls, scores, deleted, target };
}

const attr = (span: SpanRecord, key: string) => span.attributes[key];
const ofType = (spans: SpanRecord[], type: string) => spans.filter(span => attr(span, "langfuse.observation.type") === type);
const parsed = (span: SpanRecord, key: string) => JSON.parse(String(attr(span, key)));

const event = (text: string, quoted = "900") => ({
  post_type: "message", message_type: "group", group_id: Number(GROUP), user_id: Number(ASKER), message_id: 1001,
  message: [{ type: "reply", data: { id: quoted } }, { type: "text", data: { text } }],
});

test("otlp: span records become OTLP JSON with hex ids, nanosecond times, typed attributes and an error status", () => {
  const body = otlpTraces({ "service.name": "svc", "service.version": undefined }, [{
    traceId: "0".repeat(32), spanId: "1".repeat(16), parentSpanId: "2".repeat(16), name: "x", start: 1_700_000_000_123, end: 1_700_000_000_100,
    attributes: { s: "v", i: 3, d: 0.5, b: true, list: ["a", "b"], none: undefined, empty: [] }, error: "boom",
  }]);
  const span = body.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
  assert.deepEqual(body.resourceSpans[0]!.resource.attributes, [{ key: "service.name", value: { stringValue: "svc" } }]);
  assert.equal(span.startTimeUnixNano, "1700000000123000000");
  assert.equal(span.endTimeUnixNano, "1700000000123000000", "an end before the start is clamped to the start");
  assert.deepEqual(span.attributes.map(a => a.key), ["s", "i", "d", "b", "list"]);
  assert.deepEqual(span.attributes[1]!.value, { intValue: "3" });
  assert.deepEqual(span.attributes[4]!.value, { arrayValue: { values: [{ stringValue: "a" }, { stringValue: "b" }] } });
  assert.deepEqual(span.status, { code: 2, message: "boom" });
  assert.equal(span.parentSpanId, "2".repeat(16));
});

test("a group turn: one agent trace named by group and turn, with the full input, each request's context and reply (thinking, tool calls), each tool call; votes score it", async () => {
  const raw = new DatabaseSync(":memory:");
  for (const file of ["0007_conversation_state.sql", "0058_answer_feedback.sql", "0059_group_answer_messages.sql"]) raw.exec(fs.readFileSync(`gateway/migrations/${file}`, "utf8"));
  raw.exec("CREATE TABLE IF NOT EXISTS kv_state (namespace TEXT NOT NULL CHECK(length(namespace) BETWEEN 1 AND 64), key TEXT NOT NULL CHECK(length(key) BETWEEN 1 AND 128), value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (namespace, key)) STRICT;");
  const sql = nodeSql(raw);
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses([
    fauxAssistantMessage([fauxThinking("先查一下例会时间"), fauxToolCall("corpus_search", { query: "例会" }, { id: "call-1" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxThinking("资料说周五"), fauxText("周五 20:00")]),
  ]);
  const search: HostTool = {
    name: "corpus_search", description: "Look up a saved fact.", parameters: Type.Object({ query: Type.String() }), effect: "read",
    async execute() { return { content: [{ type: "text", text: "例会：每周五 20:00" }] }; },
  };
  const traces = fakeTraces();
  const pending: Promise<unknown>[] = [];
  const agent = new GroupAgent({ waitUntil: p => { pending.push(p); } }, { CF_AIG_GROUP_SALT: SALT }, {
    store: new D1GroupSessionStore(sql),
    streamFn: (model, context, opts) => faux.streamSimple(model, context, opts),
    tools: [search],
    secrets: { get: () => "synthetic-key" },
    deliver: async ({ onMessage }) => { onMessage?.("900"); return "sent"; },
    promptState: async () => ({ corrections: "", policy: { admins: [], groups: [Number(GROUP)], groupAdmins: {} }, entertainment: {} }),
    now: () => Date.parse(AT),
    log: () => {},
    toolDeps: { ...groupToolDeps({}), sql },
    traces: traces.target,
  });
  const post = (path: string, body: object) => agent.fetch(new Request(`https://group-agent${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  assert.equal((await post("/turn", { groupId: GROUP, turnId: "turn-9", question: "例会是什么时候", userId: ASKER, at: AT, selected: CMD })).status, 202);
  for (let n = -1; n !== pending.length;) { n = pending.length; await Promise.all(pending); }

  assert.equal(traces.calls.length, 1);
  const [call] = traces.calls;
  assert.equal(call!.kind, "group-turn");
  assert.equal(call!.key, `${GROUP}:turn-9`);
  assert.equal(call!.user, ASKER);
  assert.equal(call!.session, `${GROUP}:2026-10-27`);
  const input = call!.input as { question: string; prompt: string; system: string; role: string };
  assert.equal(input.question, "例会是什么时候");
  assert.match(input.prompt, /例会是什么时候/);
  assert.ok(input.system.length > 100, "the whole system prompt");
  assert.deepEqual(call!.output, { answer: "周五 20:00", status: "ok", delivery: "sent" });
  const [attempt] = call!.attempts;
  const roles = (attempt!.messages as { role: string }[]).map(m => m.role);
  assert.deepEqual(roles.filter(r => r !== "system"), ["user", "assistant", "toolResult", "assistant"], roles.join(","));
  assert.equal(attempt!.timing?.requests.length, 2);
  assert.ok(attempt!.tools?.some(t => t.name === "corpus_search") && attempt!.tools?.some(t => t.name === "current_model"));
  assert.ok(attempt!.system && attempt!.system.startsWith(input.system), "the attempt's system prompt adds the model identity");

  const spans = await callSpans(call!, { environment: "staging", release: "a".repeat(40) });
  const traceId = await traceIdFor("staging", "group-turn", `${GROUP}:turn-9`);
  assert.ok(spans.every(span => span.traceId === traceId));
  assert.ok(spans.every(span => attr(span, "langfuse.trace.name") === "group-turn" && attr(span, "user.id") === ASKER && attr(span, "langfuse.environment") === "staging"));
  const [root] = ofType(spans, "agent");
  assert.equal(root!.parentSpanId, undefined);
  assert.equal(parsed(root!, "langfuse.observation.input").question, "例会是什么时候");
  assert.equal(attr(root!, "langfuse.trace.metadata.group"), GROUP);
  const [attemptSpan] = ofType(spans, "span");
  assert.equal(attemptSpan!.name, `${attempt!.provider}/${attempt!.id}`);
  const generations = ofType(spans, "generation");
  assert.equal(generations.length, 2);
  const first = generations[0]!, second = generations[1]!;
  const firstInput = parsed(first, "langfuse.observation.input");
  assert.equal(firstInput.system, attempt!.system);
  assert.equal(firstInput.messages[0].role, "user");
  assert.ok(firstInput.tools.some((t: { name: string; input_schema: unknown }) => t.name === "corpus_search" && t.input_schema));
  assert.deepEqual(parsed(first, "langfuse.observation.output").content.map((b: { type: string }) => b.type), ["thinking", "tool_use"]);
  assert.equal(parsed(first, "langfuse.observation.output").content[0].thinking, "先查一下例会时间");
  assert.ok(parsed(first, "langfuse.observation.usage_details").input > 0);
  assert.equal(JSON.parse(String(attr(second, "langfuse.observation.input"))).messages.at(-1).content[0].type, "tool_result");
  assert.deepEqual(parsed(second, "langfuse.observation.output").content.map((b: { type: string }) => b.type), ["thinking", "text"]);
  const [tool] = ofType(spans, "tool");
  assert.equal(tool!.name, "corpus_search");
  assert.equal(attr(tool!, "langfuse.observation.input"), JSON.stringify({ query: "例会" }));
  assert.equal(attr(tool!, "langfuse.observation.output"), "例会：每周五 20:00");
  assert.equal(new Set(spans.map(span => span.spanId)).size, spans.length);
  assert.deepEqual((await callSpans(call!, { environment: "staging" })).map(span => span.spanId), spans.map(span => span.spanId), "the same call gives the same ids");

  const rate = async (text: string) => await (await post("/feedback", { receivedAt: Date.parse(AT) + 60_000, event: event(text) })).json();
  assert.deepEqual(await rate("没用"), { matched: true });
  assert.deepEqual(await rate("有用"), { matched: true });
  assert.deepEqual(await rate("撤销反馈"), { matched: true });
  for (let n = -1; n !== pending.length;) { n = pending.length; await Promise.all(pending); }
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(traces.scores.map(s => [s.traceId, s.name, s.value]), [[traceId, "user_feedback", "down"], [traceId, "user_feedback", "up"]]);
  assert.equal(traces.scores[0]!.voter, traces.scores[1]!.voter, "a changed vote is the same score");
  assert.equal(traces.scores[0]!.timestamp, traces.scores[1]!.timestamp, "the answer's time, not the vote's");
  assert.deepEqual(traces.deleted, [{ traceId, voter: traces.scores[0]!.voter }]);
});

test("runGroupRaw: one chain trace per call with the job's kind, the whole prompt, every attempt (a failed one marked ERROR) and the reply's thinking", async () => {
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses([
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 upstream unavailable" }),
    fauxAssistantMessage([fauxThinking("回顾一下昨天"), fauxText("{\"persona\":\"ok\"}")]),
  ]);
  const traces = fakeTraces();
  const result = await runGroupRaw(
    { system: "SYSTEM PROMPT", user: "USER MESSAGE", selected: CMD, backup: [{ provider: DEEPSEEK_OFFICIAL_PROVIDER, id: DEEPSEEK_V41_MODEL }], trace: { kind: "dream", metadata: { run: "r1" } } },
    { secrets: { get: () => "synthetic-key" }, streamFn: (model, context, opts) => faux.streamSimple(model, context, opts), traces: traces.target, now: () => Date.parse(AT) },
  );
  assert.equal(result.text, "{\"persona\":\"ok\"}");
  assert.equal(result.fallback, true);
  const [call] = traces.calls;
  assert.equal(call!.kind, "dream");
  assert.deepEqual(call!.input, { system: "SYSTEM PROMPT", user: "USER MESSAGE", selected: CMD, backup: [{ provider: DEEPSEEK_OFFICIAL_PROVIDER, id: DEEPSEEK_V41_MODEL }] });
  assert.equal((call!.metadata as { run: string }).run, "r1");
  assert.equal(call!.attempts.length, 2);
  assert.ok(call!.attempts[0]!.failure);
  assert.equal(call!.error, undefined);
  const spans = await callSpans(call!, { environment: "staging" });
  const [root] = ofType(spans, "chain");
  assert.equal(root!.name, "dream");
  const attemptSpans = ofType(spans, "span");
  assert.equal(attr(attemptSpans[0]!, "langfuse.observation.level"), "ERROR");
  assert.match(String(attr(attemptSpans[0]!, "langfuse.observation.status_message")), /503 upstream unavailable/);
  assert.equal(attr(attemptSpans[1]!, "langfuse.observation.level"), undefined);
  const generations = ofType(spans, "generation");
  assert.equal(generations.length, 2);
  assert.equal(attr(generations[0]!, "langfuse.observation.level"), "ERROR");
  assert.equal(parsed(generations[1]!, "langfuse.observation.input").system, "SYSTEM PROMPT");
  assert.equal(parsed(generations[1]!, "langfuse.observation.output").content[0].thinking, "回顾一下昨天");
});

test("a failed runGroupRaw call is a trace marked ERROR; without deps.traces nothing is sent", async () => {
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "500 broken" })]);
  const traces = fakeTraces();
  const result = await runGroupRaw({ system: "S", user: "U", selected: CMD, backup: [], trace: { kind: "profile" } }, { secrets: { get: () => "k" }, streamFn: (m, c, o) => faux.streamSimple(m, c, o), traces: traces.target });
  assert.equal(result.text, "");
  assert.equal(traces.calls[0]!.kind, "profile");
  assert.ok(traces.calls[0]!.error);
  faux.setResponses([fauxAssistantMessage(fauxText("ok"))]);
  assert.equal((await runGroupRaw({ system: "S", user: "U", selected: CMD, backup: [] }, { secrets: { get: () => "k" }, streamFn: (m, c, o) => faux.streamSimple(m, c, o) })).text, "ok");
  assert.equal(traces.calls.length, 1);
});

test("a web turn: the trace has the context the model saw (profile block included), named by the turn id", () => {
  const log: TurnLog = {
    v: 1, id: "11111111-2222-4333-8444-555555555555", at: AT, ms: 1_500, viewer: { kind: "account", userId: "user-1" }, target: "thread", threadId: "th-1",
    fromSearch: false, question: "Q", prompt: "Q", context: "[画像 2 条]", status: "ok", answer: "A", retrieved: 2, profileFacts: 2,
    trace: { model: "m-1", system: "S", messages: [{ role: "user", content: "Q", timestamp: Date.parse(AT) }, { role: "assistant", content: [{ type: "text", text: "A" }], timestamp: Date.parse(AT) + 10 }] },
  };
  fullTurnSource.set(log, { context: "群友画像：喜欢 Rust", trace: log.trace });
  const call = webTurnTrace(log);
  assert.equal(call.kind, "web-turn");
  assert.equal(call.key, log.id);
  assert.equal(call.user, "account:user-1");
  assert.equal(call.session, "web:th-1");
  assert.equal((call.input as { context: string }).context, "群友画像：喜欢 Rust");
  assert.equal(call.attempts[0]!.messages.length, 2);
  assert.equal(call.error, undefined);
  assert.equal(call.metadata?.channel, "web");
  assert.equal(call.metadata?.hasAnswer, true);
  assert.match(webTurnTrace({ ...log, status: "timeout" }).error ?? "", /timeout/);

  const mcpCall = webTurnTrace({
    ...log,
    channel: "mcp",
    trace: {
      model: "m-1",
      system: "S",
      messages: [
        { role: "user", content: "Q", timestamp: Date.parse(AT) },
        { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "show_answer_card", arguments: { qaId: "abcdef12" } }], timestamp: Date.parse(AT) + 5 },
        { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "shown" }], timestamp: Date.parse(AT) + 6 },
        { role: "assistant", content: [{ type: "text", text: "A" }], timestamp: Date.parse(AT) + 10 },
      ],
    },
  });
  assert.equal(mcpCall.metadata?.channel, "mcp");
  assert.ok(mcpCall.tags?.includes("mcp-ask"));
  assert.deepEqual(mcpCall.metadata?.renderedCards, ["qa:abcdef12"]);
  assert.equal(mcpCall.metadata?.toolCallCount, 1);
  assert.deepEqual((mcpCall.metadata?.toolEvidence as { name: string; output?: string }[])[0]?.name, "show_answer_card");
  assert.deepEqual((mcpCall.metadata?.toolEvidence as { name: string; output?: string }[])[0]?.output, "shown");
});

test("the exporter: gzipped OTLP JSON to <endpoint>/v1/traces with the bearer token; a 503 is tried three times, a 401 once; it never throws", async () => {
  const requests: { url: string; init: RequestInit }[] = [];
  let statuses: (number | Error)[] = [503, 503, 200];
  const logs: { event: string; data: Record<string, unknown> }[] = [];
  const config = traceConfig({ OTLP_ENDPOINT: "https://collector.test/otlp/", OTLP_TOKEN: "t0k3n", TRACE_ENVIRONMENT: "dev", GIT_COMMIT: "A".repeat(40), LANGFUSE_BASE_URL: "https://langfuse.test", LANGFUSE_PUBLIC_KEY: "pk-lf-1", LANGFUSE_SECRET_KEY: "sk-lf-1" }, "svc")!;
  const exporter = new TraceExporter(config, {
    fetch: async (url, init) => {
      requests.push({ url: String(url), init: init! });
      const next = statuses.shift() ?? 200;
      if (next instanceof Error) throw next;
      return new Response(null, { status: next });
    },
    sleep: async () => {},
    log: (event, data) => { logs.push({ event, data }); },
  });
  const call: CallTrace = { kind: "raw", start: Date.parse(AT), end: Date.parse(AT) + 5, input: "in", output: "out", system: "", attempts: [] };
  await exporter.call(call);
  assert.equal(requests.length, 3);
  assert.equal(requests[0]!.url, "https://collector.test/otlp/v1/traces");
  const headers = new Headers(requests[0]!.init.headers);
  assert.equal(headers.get("authorization"), "Bearer t0k3n");
  assert.equal(headers.get("content-encoding"), "gzip");
  const body = JSON.parse(await new Response(new Blob([requests[2]!.init.body as ArrayBuffer]).stream().pipeThrough(new DecompressionStream("gzip"))).text());
  const resource = Object.fromEntries(body.resourceSpans[0].resource.attributes.map((a: { key: string; value: { stringValue: string } }) => [a.key, a.value.stringValue]));
  assert.equal(resource["deployment.environment.name"], "dev");
  assert.equal(resource["service.version"], "a".repeat(40));
  assert.equal(body.resourceSpans[0].scopeSpans[0].spans[0].name, "raw");
  assert.equal(logs.length, 0);

  statuses = [401];
  requests.length = 0;
  await exporter.call(call);
  assert.equal(requests.length, 1);
  assert.deepEqual(logs.map(l => [l.event, l.data.error]), [["trace_export_failed", "HTTP 401"]]);

  statuses = [new Error("network down"), new Error("network down"), new Error("network down")];
  requests.length = 0;
  await exporter.call(call);
  assert.equal(requests.length, 3);
  assert.equal(logs.at(-1)!.data.error, "network down");

  statuses = [200];
  requests.length = 0;
  const traceId = await exporter.traceId("web-turn", "t-1");
  void exporter.score({ traceId, voter: "v-1", name: "user_feedback", value: "down", comment: "slow", timestamp: AT });
  await flushTraces();
  assert.equal(requests[0]!.url, "https://langfuse.test/api/public/scores");
  assert.equal(new Headers(requests[0]!.init.headers).get("authorization"), `Basic ${btoa("pk-lf-1:sk-lf-1")}`);
  const score = JSON.parse(String(requests[0]!.init.body));
  assert.deepEqual({ ...score, id: typeof score.id }, { id: "string", traceId, name: "user_feedback", value: "down", dataType: "CATEGORICAL", environment: "dev", timestamp: AT, comment: "slow" });
  statuses = [202];
  await exporter.deleteScore(traceId, "v-1");
  assert.equal(requests[1]!.url, `https://langfuse.test/api/public/scores/${score.id}`);
  assert.equal(requests[1]!.init.method, "DELETE");
});

test("traceConfig: off, missing endpoint or token, the environment's fallbacks, and the release", () => {
  const base = { OTLP_ENDPOINT: "https://collector.test/otlp", OTLP_TOKEN: "t" };
  assert.equal(traceConfig({ ...base, TRACE_EXPORT: "off" }, "svc"), undefined);
  assert.equal(traceConfig({ OTLP_ENDPOINT: base.OTLP_ENDPOINT }, "svc"), undefined);
  assert.equal(traceConfig({ ...base, OTLP_ENDPOINT: "collector.test" }, "svc"), undefined);
  assert.equal(traceConfig(base, "svc")!.environment, "staging");
  assert.equal(traceConfig(base, "svc", "production")!.environment, "production");
  assert.equal(traceConfig({ ...base, CF_AIG_ENV: "production" }, "svc")!.environment, "production");
  assert.equal(traceConfig({ ...base, ENVIRONMENT: "staging", CF_AIG_ENV: "production" }, "svc", "production")!.environment, "staging");
  assert.equal(traceConfig({ ...base, TRACE_ENVIRONMENT: "dev", ENVIRONMENT: "staging" }, "svc")!.environment, "dev");
  assert.equal(traceConfig(base, "svc")!.scores, undefined, "scores need all three Langfuse values");
  assert.equal(releaseOf({ GIT_COMMIT: "not-a-sha", CF_VERSION_METADATA: { id: "v-1", tag: "" } }), "v-1");
  assert.equal(releaseOf({ CF_VERSION_METADATA: { id: "v-1", tag: "b".repeat(40) } }), "b".repeat(40));
  assert.equal(releaseOf({}), undefined);
});
