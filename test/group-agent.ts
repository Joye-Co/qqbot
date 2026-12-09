import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { backupChain } from "../src/backup-model.js";
import { DEEPSEEK_OFFICIAL_PROVIDER, DEEPSEEK_V41_MODEL } from "../src/deepseek-official.js";
import { GROUP_API_MODELS, groupThinkingLevel, isCodexSubscription, planGroupModels } from "../src/group-agent/catalog.js";
import { GEMINI4_ARGON_MODEL, VERCEL_GATEWAY_PROVIDER } from "../src/vercel-gateway.js";
import { runGroupRaw, runGroupTurn, type HostTool } from "../src/group-agent/loop.js";
import { GroupAgent } from "../src/group-agent/object.js";
import { MemoryGroupSessionStore } from "../src/group-agent/session-store.js";
import { LOCAL_ONLY_TOOLS, RENAMED_TOOLS, toolNamesFor } from "../src/group-agent/tools.js";
import { createGroupTools, groupToolDeps, imageMime } from "../src/group-agent/host-tools.js";
import { searchResultsText } from "../src/group-agent/shared-text.js";
import { nodeSql } from "../src/db/sql.js";
import { storeDayOf } from "../src/dashboard/message-rules.js";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import worker from "../src/group-agent/worker.js";
import { initialPolicy } from "../src/queue-policy.js";

const ANTHROPIC_OFFICIAL_PROVIDER = "anthropic-official";
const SONNET55 = "claude-sonnet-4-6";

const modelDir = mkdtempSync(join(tmpdir(), "group-settings-"));
process.env.QQBOT_MODEL_DIR = modelDir;

const SECRET = "synthetic-key";
const corpus: HostTool = {
  name: "corpus_search",
  description: "Look up a saved fact.",
  parameters: Type.Object({ query: Type.String() }),
  effect: "read",
  async execute() { return { content: [{ type: "text", text: "周五 20:00" }] }; },
};
const send: HostTool = {
  name: "send_group_message",
  description: "Send a notice.",
  parameters: Type.Object({ text: Type.String() }),
  effect: "write",
  async execute() { return { content: [{ type: "text", text: "sent" }] }; },
};

function secrets(allow: (name: string) => boolean = () => true) {
  const seen: string[] = [];
  return {
    seen,
    get(name: "DEEPSEEK_API_KEY" | "VERCEL_AI_GATEWAY_KEY") {
      seen.push(name);
      return allow(name) ? SECRET : undefined;
    },
  };
}

function scripted(responses: Parameters<ReturnType<typeof createFauxCore>["setResponses"]>[0]) {
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses(responses);
  return faux;
}

/** Gemini first, then the reviewed backup (official DeepSeek): the two-tier chain the backup tests exercise. */
const CMD = { provider: VERCEL_GATEWAY_PROVIDER, id: GEMINI4_ARGON_MODEL };

test("memory store keeps groups apart and ignores a repeated claim", async () => {
  const store = new MemoryGroupSessionStore();
  assert.deepEqual(await store.load("7"), []);
  assert.equal(await store.claim("7", { id: "t1", at: "2026-10-15T00:00:00.000Z", question: "第一问" }), true);
  assert.equal(await store.claim("7", { id: "t1", at: "2026-10-15T00:00:00.000Z", question: "第一问" }), false);
  await store.finish("7", "t1", { answer: "第一答", provider: "deepseek-official", model: "m", fallback: false, tools: ["corpus_search"] });
  assert.equal(await store.claim("8", { id: "t1", at: "2026-10-15T00:00:01.000Z", question: "另一群" }), true);
  assert.deepEqual((await store.load("7")).map(row => row.answer), ["第一答"]);
  assert.equal((await store.load("8"))[0]?.phase, "running");
  const other = new MemoryGroupSessionStore();
  assert.equal(await other.find("7", "t1"), undefined);
  await assert.rejects(() => store.claim("0", { id: "t1", at: "2026-10-15T00:00:00.000Z", question: "x" }));
  await assert.rejects(() => store.claim("7", { id: "../x", at: "2026-10-15T00:00:00.000Z", question: "x" }));
});

test("group tool names keep cloud replacements and omit local-only handoff", () => {
  assert.equal(toolNamesFor("admin").includes("forward_to_agent"), false);
  assert.equal(toolNamesFor("manager").includes("compact_conversation_context"), true);
  assert.equal(toolNamesFor("admin").includes("reset_conversation_context"), false);
  assert.equal(LOCAL_ONLY_TOOLS.includes("forward_to_agent"), true);
  assert.equal(RENAMED_TOOLS.reset_conversation_context, "compact_conversation_context");
});

test("thinking level and codex classification for group models", () => {
  assert.equal(groupThinkingLevel({ provider: "anthropic-official", id: "claude-sonnet-4-6" }), "low");
  assert.equal(groupThinkingLevel({ provider: "deepseek-official", id: "deepseek-flash" }), undefined);
  assert.equal(groupThinkingLevel({ provider: "vercel-gateway", id: "google/gemini-4-argon" }), "medium");
  assert.equal(isCodexSubscription({ provider: "openai-codex", id: "gpt-6-astra" }), true);
  assert.equal(isCodexSubscription(GROUP_API_MODELS[0]!), false);
});

test("the API plan is the reviewed backup chain, and Codex is not an attempt", () => {
  const backup = [{ provider: DEEPSEEK_OFFICIAL_PROVIDER, id: DEEPSEEK_V41_MODEL }];
  const plan = planGroupModels({ text: "hi", images: 0, selected: CMD, backup });
  assert.deepEqual(plan.attempts.map(model => ({ provider: model.provider, id: model.id })), [
    { provider: VERCEL_GATEWAY_PROVIDER, id: GEMINI4_ARGON_MODEL },
    ...backupChain({ brain: { backup } }),
  ]);
  assert.deepEqual(planGroupModels({ text: "hi", images: 0, backup }).attempts.map(model => model.provider), ["meta-muse", DEEPSEEK_OFFICIAL_PROVIDER]);
  const dropped = planGroupModels({ text: "hi", images: 0, selected: { provider: "openai-codex", id: "gpt-6-astra" }, backup });
  assert.equal(dropped.attempts.some(model => model.provider.includes("codex")), false);
  assert.equal(dropped.skipped[0]?.reason, "codex_not_retained");
  assert.equal(dropped.attempts[0]?.provider, "meta-muse");
  const tiny = { ...GROUP_API_MODELS[0]!, input: ["text"] as ("text" | "image")[], contextWindow: 10 };
  assert.equal(planGroupModels({ text: "hi", images: 1 }, [tiny]).skipped.some(skip => skip.reason === "image_unsupported"), true);
  assert.equal(planGroupModels({ text: "字".repeat(8), images: 0 }, [tiny]).skipped.some(skip => skip.reason === "context_too_large"), true);
});

test("a scripted turn keeps the model, the backup path, and the tool sequence", async () => {
  const store = new MemoryGroupSessionStore();
  const key = secrets();
  const prompts: string[] = [];
  const primary = scripted([
    (context) => {
      prompts.push(JSON.stringify(context));
      return fauxAssistantMessage(fauxToolCall("corpus_search", { query: "例会" }), { stopReason: "toolUse" });
    },
    fauxAssistantMessage(fauxText("周五 20:00")),
  ]);
  const answered = await runGroupTurn({ groupId: "7", turnId: "t1", question: "例会是什么时候？", at: "2026-10-15T01:00:00.000Z", selected: CMD }, {
    store, secrets: key, tools: [corpus], streamFn: primary.streamSimple,
  });
  assert.equal(answered.text, "周五 20:00");
  assert.deepEqual(answered.tools, ["corpus_search"]);
  assert.equal(answered.fallback, false);
  assert.deepEqual(answered.attempts, [{ provider: VERCEL_GATEWAY_PROVIDER, id: GEMINI4_ARGON_MODEL, called: true }]);
  assert.equal(prompts.some(text => text.includes(SECRET)), false);

  const quota = scripted([
    fauxAssistantMessage(fauxToolCall("corpus_search", { query: "例会" }), { stopReason: "toolUse" }),
    fauxAssistantMessage([], { stopReason: "error", errorMessage: "quota exceeded" }),
    fauxAssistantMessage(fauxText("备用回答")),
  ]);
  const fell = await runGroupTurn({ groupId: "7", turnId: "t2", question: "再问一次", at: "2026-10-15T01:01:00.000Z", selected: CMD }, {
    store, secrets: key, tools: [corpus], streamFn: quota.streamSimple,
  });
  assert.equal(fell.fallback, true);
  assert.equal(fell.text, "备用回答");
  assert.deepEqual(fell.tools, ["corpus_search"]);
  assert.deepEqual(fell.attempts.map(item => item.provider), [VERCEL_GATEWAY_PROVIDER, DEEPSEEK_OFFICIAL_PROVIDER]);
  assert.equal((await store.load("7")).map(row => row.answer).join("|"), "周五 20:00|备用回答");

  const blocked = scripted([
    fauxAssistantMessage(fauxToolCall("send_group_message", { text: "notice" }), { stopReason: "toolUse" }),
    fauxAssistantMessage([], { stopReason: "error", errorMessage: "quota exceeded" }),
    fauxAssistantMessage(fauxText("should not run")),
  ]);
  const unsafe = await runGroupTurn({ groupId: "7", turnId: "t3", question: "发一条通知", role: "admin", at: "2026-10-15T01:02:00.000Z", selected: CMD }, {
    store, secrets: key, tools: [corpus, send], streamFn: blocked.streamSimple,
  });
  assert.equal(unsafe.fallback, false);
  assert.deepEqual(unsafe.tools, ["send_group_message"]);
  assert.equal(unsafe.attempts.length, 1);
  assert.equal(blocked.getPendingResponseCount(), 1);

  let reads = 0;
  const timed = scripted([
    fauxAssistantMessage([], { stopReason: "error", errorMessage: "quota exceeded" }),
    fauxAssistantMessage(fauxText("too late")),
  ]);
  const late = await runGroupTurn({ groupId: "7", turnId: "t4", question: "来不及", at: "2026-10-15T01:03:00.000Z", selected: CMD }, {
    store, secrets: key, tools: [corpus], streamFn: timed.streamSimple,
    remaining: () => reads++ === 0 ? initialPolicy.totalMs : 1_000,
  });
  assert.equal(late.fallback, false);
  assert.equal(late.failure, "quota");
  assert.equal(timed.getPendingResponseCount(), 1);

  const again = await runGroupTurn({ groupId: "7", turnId: "t1", question: "例会是什么时候？", at: "2026-10-15T01:00:00.000Z", selected: CMD }, {
    store, secrets: key, tools: [corpus], streamFn: primary.streamSimple,
  });
  assert.equal(again.duplicate, true);
  assert.equal(again.text, "周五 20:00");
  assert.equal(primary.state.callCount, 2);
});

test("a missing primary secret falls through once, and Codex is never requested", async () => {
  const store = new MemoryGroupSessionStore();
  const key = secrets(name => name === "META_API_KEY");
  const faux = scripted([fauxAssistantMessage(fauxText("ember"))]);
  const result = await runGroupTurn({
    groupId: "7", turnId: "t9", question: "hi", at: "2026-10-15T02:00:00.000Z",
    selected: { provider: "openai-codex-personalplus", id: "gpt-6-astra" },
  }, { store, secrets: key, tools: [corpus], streamFn: faux.streamSimple });
  assert.equal(result.text, "ember");
  assert.equal(result.fallback, false, "a Codex selection runs the API default");
  assert.deepEqual(result.attempts, [{ provider: "meta-muse", id: "muse-ember-1.1", called: true }]);
  assert.deepEqual(key.seen, ["META_API_KEY"]);
  assert.equal(JSON.stringify(result).includes(SECRET), false);

  const cmdKey = secrets(name => name === "DEEPSEEK_API_KEY");
  const fell = await runGroupTurn({ groupId: "7", turnId: "t10", question: "hi", at: "2026-10-15T02:01:00.000Z", selected: CMD },
    { store, secrets: cmdKey, tools: [corpus], streamFn: scripted([fauxAssistantMessage(fauxText("official"))]).streamSimple });
  assert.equal(fell.fallback, true);
  assert.deepEqual(fell.attempts, [
    { provider: VERCEL_GATEWAY_PROVIDER, id: GEMINI4_ARGON_MODEL, called: false, failure: "authentication" },
    { provider: DEEPSEEK_OFFICIAL_PROVIDER, id: DEEPSEEK_V41_MODEL, called: true },
  ]);
  assert.deepEqual(cmdKey.seen, ["VERCEL_AI_GATEWAY_KEY", "DEEPSEEK_API_KEY"]);
});

test("the group object accepts a turn before the model finishes and does not touch storage", async () => {
  const store = new MemoryGroupSessionStore();
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  let secondPrompt = "";
  const faux = scripted([
    () => gate.then(() => fauxAssistantMessage(fauxText("one"))),
    (context) => { secondPrompt = JSON.stringify(context); return fauxAssistantMessage(fauxText("two")); },
  ]);
  const pending: Promise<unknown>[] = [];
  const touched: string[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) { pending.push(promise); },
    get storage() { touched.push("storage"); throw new Error("storage"); },
  };
  const agent = new GroupAgent(ctx, {}, { store, streamFn: faux.streamSimple, tools: [corpus], secrets: secrets() });
  const first = await agent.fetch(new Request("https://group-agent/turn", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ groupId: "7", turnId: "a", question: "第一", at: "2026-10-15T03:00:00.000Z" }),
  }));
  const second = await agent.fetch(new Request("https://group-agent/turn", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ groupId: "7", turnId: "b", question: "第二", at: "2026-10-15T03:00:01.000Z" }),
  }));
  assert.equal(first.status, 202);
  assert.equal(second.status, 202);
  assert.equal((await store.find("7", "a"))?.phase, "running");
  assert.equal((await store.find("7", "b"))?.phase, "running");
  assert.deepEqual(touched, []);
  release();
  await Promise.all(pending);
  assert.deepEqual((await store.load("7")).map(row => row.answer), ["one", "two"]);
  assert.equal(secondPrompt.includes("one"), true);
  assert.equal(secondPrompt.includes(SECRET), false);

  const otherPending: Promise<unknown>[] = [];
  const quick = scripted([fauxAssistantMessage(fauxText("other"))]);
  const other = new GroupAgent(
    { waitUntil(promise) { otherPending.push(promise); }, get storage() { throw new Error("storage"); } },
    {},
    { store, streamFn: quick.streamSimple, tools: [corpus], secrets: secrets() },
  );
  const held = agent.fetch(new Request("https://group-agent/turn", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ groupId: "7", turnId: "c", question: "还在等", at: "2026-10-15T03:00:02.000Z" }),
  }));
  const side = await other.fetch(new Request("https://group-agent/turn", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ groupId: "8", turnId: "c", question: "旁边", at: "2026-10-15T03:00:02.000Z" }),
  }));
  assert.equal(side.status, 202);
  await Promise.all(otherPending);
  assert.equal((await store.find("8", "c"))?.answer, "other");
  await held;
  await Promise.all(pending);
});

test("a raw prompt uses the same chain and does not write a session row", async () => {
  const store = new MemoryGroupSessionStore();
  const faux = scripted([
    fauxAssistantMessage(fauxText("")),
    fauxAssistantMessage(fauxText("report")),
  ]);
  const agent = new GroupAgent({ waitUntil() {} }, {}, { store, streamFn: faux.streamSimple, secrets: secrets() });
  const response = await agent.fetch(new Request("https://group-agent/raw", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ system: "summarize", user: "notes", selected: CMD }),
  }));
  const body = await response.json() as { text: string; fallback: boolean; tools: string[] };
  assert.equal(body.text, "report");
  assert.equal(body.fallback, true);
  assert.deepEqual(body.tools, []);
  assert.deepEqual(await store.load("7"), []);
  const direct = await runGroupRaw({ system: "s", user: "u", selected: CMD }, { secrets: secrets(() => false), streamFn: faux.streamSimple });
  assert.equal(direct.text, "");
  assert.equal(direct.failure, "authentication");
});

test("#960 a raw prompt moves on after an upstream error nobody classifies, but stops on a moderation refusal", async () => {
  const odd = scripted([fauxAssistantMessage([], { stopReason: "error", errorMessage: "402 synthetic plan expired" }), fauxAssistantMessage(fauxText("report"))]);
  const moved = await runGroupRaw({ system: "s", user: "u", selected: CMD }, { secrets: secrets(), streamFn: odd.streamSimple });
  assert.equal(moved.text, "report");
  assert.equal(moved.fallback, true);
  const refused = scripted([fauxAssistantMessage([], { stopReason: "error", errorMessage: "400 Content Exists Risk" }), fauxAssistantMessage(fauxText("不该出现"))]);
  const stopped = await runGroupRaw({ system: "s", user: "u", selected: CMD }, { secrets: secrets(), streamFn: refused.streamSimple });
  assert.equal(stopped.text, "");
  assert.equal(stopped.attempts.length, 1);
  assert.equal(refused.getPendingResponseCount(), 1);
});

test("the worker routes one object per group and drops a mismatched body", async () => {
  const names: string[] = [];
  const env = {
    GROUP_AGENT: {
      idFromName: (name: string) => { names.push(name); return name; },
      get: (id: unknown) => ({ fetch: async (request: Request) => new Response(JSON.stringify({ id, path: new URL(request.url).pathname }), { status: 202 }) }),
    },
  };
  const ok = await worker.fetch(new Request("https://group.example/groups/7/turn", {
    method: "POST", body: JSON.stringify({ groupId: "7", turnId: "t", question: "hi" }),
  }), env);
  assert.equal(ok.status, 202);
  assert.deepEqual(names, ["7"]);
  assert.equal((await worker.fetch(new Request("https://group.example/groups/7/turn", {
    method: "POST", body: JSON.stringify({ groupId: "8", turnId: "t", question: "hi" }),
  }), env)).status, 400);
  assert.equal((await worker.fetch(new Request("https://group.example/groups/7/turn"), env)).status, 404);
});

test("a configured model stays the first attempt, and an unavailable one is not replaced", () => {
  const gemini = { provider: VERCEL_GATEWAY_PROVIDER, id: GEMINI4_ARGON_MODEL };
  const planned = planGroupModels({ text: "hi", images: 0, selected: gemini, backup: [] });
  assert.deepEqual(planned.attempts[0] && { provider: planned.attempts[0].provider, id: planned.attempts[0].id }, gemini);
  assert.equal(planned.attempts.some(model => model.provider === "cmd-code"), false);
  const blocked = planGroupModels({ text: "hi", images: 0, selected: { provider: ANTHROPIC_OFFICIAL_PROVIDER, id: SONNET55 } });
  assert.equal(blocked.attempts.length, 0);
  assert.equal(blocked.skipped.some(skip => skip.reason === "unavailable"), true);
  assert.equal(blocked.attempts.some(model => model.provider === "cmd-code"), false);
});

test("a turn uses the selected group model instead of the API default", async () => {
  const store = new MemoryGroupSessionStore();
  const key = secrets();
  const faux = scripted([fauxAssistantMessage(fauxText("gemini"))]);
  const seen: { provider: string; id: string }[] = [];
  const result = await runGroupTurn({
    groupId: "10", turnId: "g1", question: "hi", at: "2026-10-15T03:00:00.000Z",
    selected: { provider: VERCEL_GATEWAY_PROVIDER, id: GEMINI4_ARGON_MODEL },
  }, {
    store, secrets: key, tools: [],
    streamFn: (model, context, options) => {
      seen.push({ provider: model.provider, id: model.id });
      return faux.streamSimple(model, context, options);
    },
  });
  assert.equal(result.text, "gemini");
  assert.equal(result.provider, VERCEL_GATEWAY_PROVIDER);
  assert.equal(result.model, GEMINI4_ARGON_MODEL);
  assert.deepEqual(seen[0], { provider: VERCEL_GATEWAY_PROVIDER, id: GEMINI4_ARGON_MODEL });
  assert.equal(key.seen[0], "VERCEL_AI_GATEWAY_KEY");
  const calls = { n: 0 };
  const skipped = await runGroupTurn({
    groupId: "10", turnId: "g2", question: "hi", at: "2026-10-15T03:01:00.000Z",
    selected: { provider: ANTHROPIC_OFFICIAL_PROVIDER, id: SONNET55 },
  }, {
    store, secrets: secrets(), tools: [],
    streamFn: () => { calls.n += 1; return faux.streamSimple({} as never, {} as never); },
  });
  assert.equal(calls.n, 0);
  assert.equal(skipped.attempts.length, 0);
  assert.equal(skipped.provider, "");
});

// ---------------------------------------------------------------- wrangler (#837)

/** The repo's wrangler files only carry whole-line comments, the same reading the other config tests use. */
function wranglerConfig(dir: string) {
  const raw = readFileSync(join(dir, "wrangler.example.jsonc"), "utf8");
  return { raw, config: JSON.parse(raw.replace(/^\s*\/\/.*$/gm, "")) };
}

const GROUP_CRONS = ["* * * * *", "0 */3 * * *", "30 */3 * * *", "*/10 * * * *", "15 * * * *", "*/5 * * * *", "5 16 * * *", "7 * * * *", "37 * * * *", "35 19 * * *", "12 */6 * * *"];
const STAGING_DB = { binding: "DB", database_name: "qqbot-database-staging", database_id: "<your-staging-d1-database-id>" };
const PRODUCTION_DB = { binding: "DB", database_name: "qqbot-database", database_id: "<your-prod-d1-database-id>" };

test("group-agent wrangler (#837): the top level is still exactly staging, env.production uses production resources only", () => {
  const { raw, config } = wranglerConfig("group-agent");
  const { env, ...staging } = config;
  // `npx wrangler deploy --config group-agent/wrangler.jsonc` (no --env) keeps deploying this, unchanged.
  assert.deepEqual(staging, {
    name: "qqbot-group-agent-staging",
    main: "../src/group-agent/worker.ts",
    compatibility_date: "2026-10-01",
    compatibility_flags: ["nodejs_compat"],
    rules: [{ type: "Data", globs: ["**/*.bcmap"] }],
    keep_vars: true,
    // #961: staging logs every turn; vars are not inherited, so production stays off until its dashboard sets it.
    vars: { GROUP_TURN_LOG: "on", CLOUD_DAILY_STATS: "on", MEMBER_PROFILES: "on", KNOWLEDGE_GAP: "on", PERSONA_DREAM: "on" },
    workers_dev: false,
    preview_urls: false,
    durable_objects: { bindings: [
      { name: "GROUP_AGENT", class_name: "GroupAgent" },
      { name: "ROUTER", class_name: "Router", script_name: "qqbot-connector-staging" },
    ] },
    // #1203: bge-m3 for the knowledge-gap board; used when KNOWLEDGE_GAP_VECTOR=on.
    ai: { binding: "AI" },
    d1_databases: [STAGING_DB],
    // #914: see_image reads the bucket the connector's /media writes.
    // #882: the group-file archive, staging only; production declaring it is the opt-in.
    r2_buckets: [
      { binding: "SESSION_BUCKET", bucket_name: "qqbot-sessions-staging" },
      { binding: "MEDIA_BUCKET", bucket_name: "qqbot-media-staging" },
      { binding: "GROUP_FILE_BUCKET", bucket_name: "qqbot-group-files-staging" },
    ],
    triggers: { crons: GROUP_CRONS },
    // #870: the blog deployment Queue's Worker consumer, staging only.
    queues: { consumers: [{ queue: "qqbot-content-webhook-staging", max_batch_size: 1, max_concurrency: 1, max_retries: 20 }] },
    observability: { enabled: true, head_sampling_rate: 1 },
    // The model-call traces' release when no GIT_COMMIT is set.
    version_metadata: { binding: "CF_VERSION_METADATA" },
    migrations: [{ tag: "v1", new_sqlite_classes: ["GroupAgent"] }],
  });
  assert.deepEqual(Object.keys(env), ["production"]);
  // Bindings are not inherited by wrangler environments, so production spells every one of them out.
  assert.deepEqual(env.production, {
    name: "qqbot-group-agent",
    durable_objects: { bindings: [
      { name: "GROUP_AGENT", class_name: "GroupAgent" },
      { name: "ROUTER", class_name: "Router", script_name: "qqbot-connector" },
    ] },
    // #1736: the same Workers AI binding; vector mode still needs KNOWLEDGE_GAP_VECTOR=on in the production dashboard.
    ai: { binding: "AI" },
    d1_databases: [PRODUCTION_DB],
    // #1034: declaring the archive bucket is production's opt-in for the main group's files.
    r2_buckets: [
      { binding: "SESSION_BUCKET", bucket_name: "qqbot-sessions" },
      { binding: "MEDIA_BUCKET", bucket_name: "qqbot-media" },
      { binding: "GROUP_FILE_BUCKET", bucket_name: "qqbot-group-files" },
    ],
    triggers: { crons: GROUP_CRONS },
    // #1032: the production blog deployment Queue, same parameters as staging.
    queues: { consumers: [{ queue: "qqbot-content-webhook", max_batch_size: 1, max_concurrency: 1, max_retries: 20 }] },
    version_metadata: { binding: "CF_VERSION_METADATA" },
    migrations: [{ tag: "v1", new_sqlite_classes: ["GroupAgent"] }],
  });
  assert.equal(JSON.stringify(env.production).includes("staging"), false);
  assert.equal(JSON.stringify(staging).includes(PRODUCTION_DB.database_id), false);
  assert.equal(env.production.vars, undefined, "variables and secrets stay in the console (keep_vars)");
  // #1736: every top-level binding is spelled out for production, so wrangler has nothing to warn about.
  for (const key of ["durable_objects", "ai", "d1_databases", "r2_buckets", "triggers", "queues", "version_metadata", "migrations"]) {
    assert.ok(key in env.production, `env.production.${key}`);
  }
  assert.equal(raw.includes("@"), false);
});

test("wrangler (#837): the production Workers bind each other by their production names", () => {
  const group = wranglerConfig("group-agent").config;
  const connector = wranglerConfig("connector").config;
  const scheduler = wranglerConfig("scheduler").config;
  const reports = wranglerConfig("reports").config;
  const groupName = group.env.production.name;
  const connectorName = connector.name;
  assert.equal(connectorName, "qqbot-connector");
  const script = (bindings: { name: string; script_name?: string }[], name: string) => bindings.find(b => b.name === name)?.script_name;
  assert.equal(script(group.env.production.durable_objects.bindings, "ROUTER"), connectorName);
  assert.equal(script(connector.durable_objects.bindings, "GROUP_AGENT"), groupName);
  assert.equal(script(scheduler.env.production.durable_objects.bindings, "ROUTER"), connectorName);
  assert.deepEqual(reports.env.production.services, [{ binding: "GROUP_REPORTS", service: groupName }]);
  // Staging keeps pointing at staging.
  assert.equal(script(group.durable_objects.bindings, "ROUTER"), connector.env.staging.name);
  assert.equal(script(connector.env.staging.durable_objects.bindings, "GROUP_AGENT"), group.name);
  assert.equal(script(scheduler.durable_objects.bindings, "ROUTER"), connector.env.staging.name);
  assert.deepEqual(reports.services, [{ binding: "GROUP_REPORTS", service: group.name }]);
  // #914: see_image reads the same media bucket the connector's /media writes, in each environment.
  const media = (buckets: { binding: string; bucket_name: string }[]) => buckets.find(b => b.binding === "MEDIA_BUCKET")?.bucket_name;
  assert.equal(media(group.env.production.r2_buckets), "qqbot-media");
  assert.equal(media(group.env.production.r2_buckets), media(connector.r2_buckets));
  assert.equal(media(group.r2_buckets), media(connector.env.staging.r2_buckets));
  // #1034: the group Worker archives into the bucket the website Worker reads, in each environment.
  const archive = (buckets: { binding: string; bucket_name: string }[] = []) => buckets.find(b => b.binding === "GROUP_FILE_BUCKET")?.bucket_name;
  const gateway = wranglerConfig("gateway").config;
  assert.equal(archive(group.env.production.r2_buckets), "qqbot-group-files");
  assert.equal(archive(group.env.production.r2_buckets), archive(gateway.r2_buckets));
  assert.equal(archive(group.r2_buckets), "qqbot-group-files-staging");
  assert.equal(archive(group.r2_buckets), archive(gateway.env.staging.r2_buckets));
  // The production D1 is the one the website already uses.
  assert.deepEqual(wranglerConfig("gateway").config.d1_databases.map(({ migrations_dir, ...db }: any) => db), [PRODUCTION_DB]);
  assert.deepEqual(scheduler.env.production.d1_databases, [PRODUCTION_DB]);
});

// ---------------------------------------------------------------- #892: the group Worker's member tools

const TOOL_GROUP = "20002", TOOL_ASKER = "30003", TOOL_OTHER = "30004";
const TOOL_NOW = Date.parse("2026-10-18T04:00:00.000Z");
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);

function toolDb() {
  const raw = new DatabaseSync(":memory:");
  for (const file of ["0004_entries.sql", "0006_web_agent.sql", "0007_conversation_state.sql"]) raw.exec(readFileSync(join("gateway/migrations", file), "utf8"));
  raw.exec("CREATE TABLE IF NOT EXISTS kv_state (namespace TEXT NOT NULL CHECK(length(namespace) BETWEEN 1 AND 64), key TEXT NOT NULL CHECK(length(key) BETWEEN 1 AND 128), value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (namespace, key)) STRICT;");
  const T = "2026-10-15T02:00:00.000Z";
  raw.prepare(`INSERT INTO entries (id, title, conclusion, points, type, as_of, may_expire, status, featured, created_at, updated_at) VALUES (?,?,?,?,'method','2026-10-01',0,'published',0,?,?)`)
    .run("entry0001", "工具调用重试策略", "失败的写操作不要自动重放", JSON.stringify(["读操作可以重试"]), T, T);
  raw.prepare("INSERT INTO entries_fts (entry_id, body) VALUES (?,?)").run("entry0001", "工具调用重试策略\n失败的写操作不要自动重放");
  raw.prepare("INSERT INTO public_qa (id, question, answer, asked_on, url, visitor) VALUES (?,?,?,?,?,0)").run("qa00000001", "工具调用重试策略怎么定", "按副作用分级", "2026-10-02", "/qa/qa00000001");
  raw.prepare("INSERT INTO public_qa_fts (qa_id, body) VALUES (?,?)").run("qa00000001", "工具调用重试策略怎么定\n按副作用分级");
  const turn = raw.prepare(`INSERT INTO conversation_turns(scope, id, time, question, answer, epoch, private_knowledge, shadow_eligible, shadow_unsafe, shadow_derived, delivery, outcome)
    VALUES (?, ?, ?, ?, ?, 0, ?, 0, 0, 0, ?, 'answer')`);
  turn.run(`group:${TOOL_GROUP}:user:${TOOL_ASKER}`, "m1", "2026-10-16T01:00:00.000Z", "向量数据库选哪个", "先用 SQLite 全文检索".repeat(200), 0, null);
  turn.run(`group:${TOOL_GROUP}:user:${TOOL_ASKER}`, "m2", "2026-10-16T02:00:00.000Z", "向量数据库要不要自己部署", "不用", 0, "uncertain");
  turn.run(`group:${TOOL_GROUP}:user:${TOOL_ASKER}`, "m3", "2026-10-16T03:00:00.000Z", "向量数据库的私有资料", "私有", 1, null);
  turn.run(`group:${TOOL_GROUP}:user:${TOOL_OTHER}`, "m4", "2026-10-16T04:00:00.000Z", "向量数据库别人问的", "别人的答案", 0, null);
  return nodeSql(raw);
}

/** cloud-groups/<group>/sessions/<day>/part-1-<sha>.jsonl, the layout the group object's ingest writes. */
function rawBucket(rowsByGroup: Record<string, object[]>) {
  const objects = new Map<string, Uint8Array>();
  const listed: string[] = [];
  for (const [group, rows] of Object.entries(rowsByGroup)) {
    const byDay = new Map<string, string>();
    for (const row of rows as { t: string }[]) byDay.set(storeDayOf(row.t), (byDay.get(storeDayOf(row.t)) ?? "") + JSON.stringify(row) + "\n");
    for (const [day, lines] of byDay) {
      const bytes = new TextEncoder().encode(lines);
      objects.set(`cloud-groups/${group}/sessions/${day}/part-1-${createHash("sha256").update(bytes).digest("hex")}.jsonl`, bytes);
    }
  }
  return {
    listed,
    async list({ prefix }: { prefix: string; startAfter?: string; cursor?: string }) {
      listed.push(prefix);
      return { objects: [...objects.keys()].filter(key => key.startsWith(prefix)).sort().map(key => ({ key })), truncated: false };
    },
    async get(key: string) {
      const bytes = objects.get(key);
      return bytes ? { arrayBuffer: async () => bytes.slice().buffer } : null;
    },
  };
}

function imageRouter(reply: (params: { file: string; group_id: number }) => unknown) {
  const asked: { action: string; params: { file: string; group_id: number }; timeoutMs: number }[] = [];
  return {
    asked,
    idFromName: (name: string) => name,
    get: () => ({
      async fetch(request: Request) {
        const body = await request.json() as typeof asked[number];
        asked.push(body);
        return Response.json(reply(body.params));
      },
    }),
  };
}

const textOf = (result: { content: { type: string; text?: string }[] }) => result.content.map(block => block.text ?? "").join("");
const toolNamed = (tools: HostTool[], name: string) => tools.find(tool => tool.name === name)!;

test("#892: each tool appears only with its secret or binding, in the member order, and production without them has none", () => {
  const turn = { groupId: TOOL_GROUP, userId: TOOL_ASKER };
  // joye_github (#874) reads the public GitHub API and needs no secret or binding.
  const bare = (deps: Parameters<typeof groupToolDeps>[0]) => createGroupTools(turn, groupToolDeps(deps)).map(tool => tool.name);
  assert.deepEqual(bare({}), ["joye_github"]);
  assert.deepEqual(bare({ TINYFISH_API_KEY: "  " }), ["joye_github"], "a blank key is no key");
  const db = { prepare() { throw new Error("unused"); }, batch() { throw new Error("unused"); } } as any;
  const all = createGroupTools(turn, groupToolDeps({
    TINYFISH_API_KEY: "tf-key", DB: db, SESSION_BUCKET: rawBucket({}), MEDIA_BUCKET: { get: async () => null }, ROUTER: imageRouter(() => ({})),
  }));
  const names = all.map(tool => tool.name);
  assert.deepEqual(names, ["corpus_search", "web_search", "web_fetch", "save_link_digest", "joye_github", "history_search", "conversation_history", "see_image", "today_brief"]);
  // save_link_digest is group-only (#1333, LINK_DIGEST_TOOLS): not in the bot-shared whitelist, and the one member tool that writes.
  assert.deepEqual(names.filter(name => name !== "save_link_digest"), toolNamesFor("member").filter(name => names.includes(name)), "same order as the QQ whitelist");
  assert.ok(all.filter(tool => tool.name !== "save_link_digest").every(tool => tool.effect === "read" || tool.effect === "external_read"));
  assert.equal(all.find(tool => tool.name === "save_link_digest")!.effect, "write");
  // No asker, no personal memory; no router, no image path.
  assert.equal(createGroupTools({ groupId: TOOL_GROUP }, groupToolDeps({ DB: db })).some(tool => tool.name === "conversation_history"), false);
  assert.deepEqual(bare({ MEDIA_BUCKET: { get: async () => null } }), ["joye_github"]);
  assert.equal(groupToolDeps({}).zone, "Asia/Shanghai");
});

test("#892: web_search and web_fetch use the TinyFish key from the secret and the bot's text, and errors stay one sentence", async () => {
  const calls: { url: string; key: string | null }[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, key: new Headers(init?.headers).get("X-API-Key") });
    if (url.includes("search")) return Response.json({ results: [{ title: "发布说明", url: "https://example.invalid/r", snippet: "10 月发布" }] });
    if (JSON.parse(String(init?.body)).urls[0].includes("broken")) return new Response("internal detail https://secret.invalid", { status: 500 });
    return Response.json({ results: [{ title: "页面", text: "正文" }] });
  }) as typeof fetch;
  const tools = createGroupTools({ groupId: TOOL_GROUP }, { ...groupToolDeps({ TINYFISH_API_KEY: "tf-key" }), fetch: fetchImpl });
  const search = await toolNamed(tools, "web_search").execute("c1", { query: "最新版本" });
  assert.equal(textOf(search), searchResultsText([{ title: "发布说明", url: "https://example.invalid/r", snippet: "10 月发布" }]));
  assert.equal(calls[0].key, "tf-key");
  assert.equal(textOf(await toolNamed(tools, "web_fetch").execute("c2", { url: "https://example.invalid/a" })), "【页面】\n正文");
  assert.equal(textOf(await toolNamed(tools, "web_fetch").execute("c3", { url: "https://example.invalid/broken" })), "（抓取失败，稍后再试）");
  assert.equal(textOf(await toolNamed(tools, "web_fetch").execute("c4", { url: "file:///etc/passwd" })), "链接无效，需要完整的 http(s) 地址。");
  assert.equal(textOf(await toolNamed(tools, "web_search").execute("c5", { query: "x", group: "1" })), "搜索参数无效。");
  assert.equal(calls.length, 3, "invalid parameters never call out");
});

test("#1788: web_fetch posts ttl 0 for our sites and a one-hour ttl for every other host", async () => {
  const bodies: { urls: string[]; ttl: number }[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = String(init?.body ?? "");
    assert.equal(raw.includes("tf-key"), false, "the request body is the fetch, not the key");
    bodies.push(JSON.parse(raw) as { urls: string[]; ttl: number });
    assert.equal(String(input), "https://api.fetch.tinyfish.ai/");
    return Response.json({ results: [{ title: "页面", text: "正文" }] });
  }) as typeof fetch;
  const tools = createGroupTools({ groupId: TOOL_GROUP }, { ...groupToolDeps({ TINYFISH_API_KEY: "tf-key" }), fetch: fetchImpl });
  const fetchUrl = (url: string) => toolNamed(tools, "web_fetch").execute("c", { url });
  for (const url of [
    "https://blog.example.com/notes",
    "https://www.blog.example.com/blog",
    "https://Blog.Example.com/sitemap.xml",
    "https://site.example/",
    "https://www.site.example/notes",
    "https://example.invalid/a",
  ]) await fetchUrl(url);
  assert.deepEqual(bodies.map(body => body.ttl), [0, 0, 0, 0, 0, 3600]);
  assert.deepEqual(bodies.map(body => body.urls), [
    ["https://blog.example.com/notes"],
    ["https://www.blog.example.com/blog"],
    ["https://Blog.Example.com/sitemap.xml"],
    ["https://site.example/"],
    ["https://www.site.example/notes"],
    ["https://example.invalid/a"],
  ]);
});

test("#892/#919: corpus_search reads the bot's corpus copied into D1 group_corpus (see test/group-corpus.ts)", async () => {
  const raw = new DatabaseSync(":memory:");
  for (const file of ["0007_conversation_state.sql", "0030_group_corpus.sql"]) raw.exec(readFileSync(join("gateway/migrations", file), "utf8"));
  raw.exec("CREATE TABLE IF NOT EXISTS kv_state (namespace TEXT NOT NULL CHECK(length(namespace) BETWEEN 1 AND 64), key TEXT NOT NULL CHECK(length(key) BETWEEN 1 AND 128), value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (namespace, key)) STRICT;");
  const hash = "0".repeat(64);
  raw.prepare("INSERT INTO group_corpus (key, value, hash, updated_at) VALUES (?, ?, ?, ?)").run("file:site/retry.md", "# 工具调用重试策略\n\n失败的写操作不要自动重放，读操作可以重试，按副作用分级决定能不能重放。", hash, "2026-10-19T00:00:00.000Z");
  raw.prepare("INSERT INTO group_corpus (key, value, hash, updated_at) VALUES (?, ?, ?, ?)").run(`public:${TOOL_GROUP}`, "1", hash, "2026-10-19T00:00:00.000Z");
  const tools = createGroupTools({ groupId: TOOL_GROUP }, { ...groupToolDeps({}), sql: nodeSql(raw) });
  const hit = textOf(await toolNamed(tools, "corpus_search").execute("c1", { query: "工具调用重试策略" }));
  assert.match(hit, /【资料 DATA \/ public 来源: site\/retry · 工具调用重试策略】/);
  assert.equal(textOf(await toolNamed(tools, "corpus_search").execute("c2", { query: "完全无关的词语" })), "（语料中没有匹配内容）");
  assert.equal(textOf(await toolNamed(tools, "corpus_search").execute("c3", { query: "x", groupId: "1" })), "检索参数无效，不能指定其他群或路径。");
});

test("#892: history_search reads only this group's raw rows of the last days, skips private ones, and keeps the bot's format", async () => {
  const at = (minutes: number) => new Date(TOOL_NOW - minutes * 60_000).toISOString();
  const row = (minutes: number, text: string, extra: object = {}) => ({ t: at(minutes), kind: "group", role: "user", groupId: Number(TOOL_GROUP), userId: Number(TOOL_ASKER), nick: "小明", text, ...extra });
  const bucket = rawBucket({
    [TOOL_GROUP]: [
      row(60, "大家觉得 LangGraph 好用吗"),
      row(59, "LangGraph 的检查点挺好用", { userId: Number(TOOL_OTHER), nick: "小红" }),
      row(58, "LangGraph 适合长流程", { role: "bot", nick: "bot" }),
      row(57, "LangGraph 私有资料", { privateKnowledge: true }),
      row(60 * 24 * 40, "LangGraph 一个月前的旧消息"),
    ],
    "20009": [row(30, "LangGraph 另一个群")],
  });
  const tools = createGroupTools({ groupId: TOOL_GROUP }, { ...groupToolDeps({}), sessions: bucket, now: () => TOOL_NOW });
  const found = textOf(await toolNamed(tools, "history_search").execute("c1", { query: "LangGraph" }));
  // #1154: date, weekday and age in the report zone.
  assert.match(found, /【10-18 周日 11:00，今天】小明\(30003\): 大家觉得 LangGraph 好用吗/);
  assert.match(found, /小红\(30004\): LangGraph 的检查点挺好用/);
  assert.match(found, /bot: LangGraph 适合长流程/);
  assert.match(found, /当时上下文：/);
  assert.doesNotMatch(found, /私有资料|另一个群|一个月前/);
  assert.ok(bucket.listed.every(prefix => [`cloud-groups/${TOOL_GROUP}/sessions/`, `cloud-groups/${TOOL_GROUP}/history/`, "sessions/"].includes(prefix)), "this group's prefixes and the bot's archive only");
  assert.equal(textOf(await toolNamed(tools, "history_search").execute("c2", { query: "完全无关" })), "（群聊历史里没有搜到相关内容）");
});

test("#892: conversation_history searches and pages only the asker's own turns in this group", async () => {
  const tools = createGroupTools({ groupId: TOOL_GROUP, userId: TOOL_ASKER }, { ...groupToolDeps({}), sql: toolDb() });
  const tool = toolNamed(tools, "conversation_history");
  const found = JSON.parse(textOf(await tool.execute("c1", { query: "向量数据库" })));
  assert.deepEqual(found.items.map((item: { id: string }) => item.id).sort(), ["m1", "m2"]);
  assert.equal(found.items.find((item: { id: string }) => item.id === "m2").deliveryUnconfirmed, true);
  assert.equal(found.items.find((item: { id: string }) => item.id === "m1").truncated, true);
  const page = JSON.parse(textOf(await tool.execute("c2", { turnId: "m1", offset: 0 })));
  assert.equal(page.text.length, 1800);
  assert.equal(page.nextOffset, 1800);
  assert.match(JSON.parse(textOf(await tool.execute("c3", { turnId: "m4" }))).error, /没有这条问答/, "another member's turn is not found");
  assert.match(JSON.parse(textOf(await tool.execute("c4", { turnId: "m3" }))).error, /没有这条问答/, "a private-knowledge turn stays out");
  assert.match(JSON.parse(textOf(await tool.execute("c5", {}))).error, /query/);
});

test("#892: see_image asks the router for this message's images and reads them from R2 in this group's scope only", async () => {
  const sha = "a".repeat(64);
  const router = imageRouter(params => params.file === "gone.jpg" ? { code: "TIMEOUT" }
    : params.file === "other.jpg" ? { code: "OK", data: { r2Key: `group-images/20009/${sha}` } }
    : { code: "OK", data: { r2Key: `group-images/${TOOL_GROUP}/${sha}` } });
  const reads: string[] = [];
  const media = { async get(key: string) { reads.push(key); return { arrayBuffer: async () => PNG.slice().buffer }; } };
  const build = (imageFiles?: string[]) => toolNamed(createGroupTools({ groupId: TOOL_GROUP, imageFiles }, { ...groupToolDeps({}), media, router }), "see_image");
  const seen = await build(["a1.jpg"]).execute("c1", {});
  assert.deepEqual(seen.content, [{ type: "image", mimeType: "image/png", data: Buffer.from(PNG).toString("base64") }]);
  assert.deepEqual(router.asked[0], { action: "get_image", params: { file: "a1.jpg", group_id: Number(TOOL_GROUP) }, timeoutMs: 20_000 });
  assert.deepEqual(reads, [`group-images/${TOOL_GROUP}/${sha}`]);
  assert.match(textOf(await build([]).execute("c2", {})), /没有可分析的图片/);
  assert.equal(textOf(await build(["gone.jpg"]).execute("c3", {})), "（看图失败：图片暂时取不到，请稍后重发）");
  assert.equal(textOf(await build(["other.jpg"]).execute("c4", {})), "（看图失败：图片暂时取不到，请稍后重发）", "another group's key is never read");
  assert.equal(reads.length, 1);
  assert.equal(imageMime(new Uint8Array([255, 216, 255, 224])), "image/jpeg");
  assert.equal(imageMime(new TextEncoder().encode("not an image")), "");
});

// #964: every way an image is not read gets its own reason for the log and the trace; the model's sentence stays the same.
test("#964: see_image names why each image was not read, keeps the model's sentence, and leaves out group ids and bytes", async () => {
  const sha = "b".repeat(64);
  const own = `group-images/${TOOL_GROUP}/${sha}`;
  const BIG = new Uint8Array(15 * 1024 * 1024 + 1);
  const replies: Record<string, unknown> = {
    "code.jpg": { code: "NO_CONNECTION", error: `connector for ${TOOL_GROUP} is offline` },
    "upload.jpg": { code: "OK", data: { url: "https://gchat.qpic.cn/x?rkey=secret", error: "upload_failed", reason: "download_http" } },
    "local.jpg": { code: "OK", data: { file: "/Users/someone/pic.png", url: "https://gchat.qpic.cn/x" } },
    "empty.jpg": { code: "OK", data: {} },
    "other.jpg": { code: "OK", data: { r2Key: `group-images/20009/${sha}` } },
  };
  // The last hex digit of this group's key tells the fake bucket what to answer.
  const ending: Record<string, string> = { "gone.jpg": "0", "too-big.jpg": "1", "fmt.jpg": "2", "r2.jpg": "3" };
  const router = imageRouter(params => replies[params.file] ?? { code: "OK", data: { r2Key: `${own.slice(0, -1)}${ending[params.file]}` } });
  const thrower = { idFromName: (name: string) => name, get: () => ({ async fetch(): Promise<Response> { throw new Error("Network connection lost"); } }) };
  const media = {
    async get(key: string) {
      if (key.endsWith("0")) return null;
      if (key.endsWith("3")) throw new Error("R2 internal error");
      const bytes = key.endsWith("1") ? BIG : new TextEncoder().encode("not an image");
      return { arrayBuffer: async () => bytes.slice().buffer };
    },
  };
  const cases: [string, string, Record<string, unknown>][] = [
    ["code.jpg", "图片暂时取不到，请稍后重发", { reason: "reply_code", code: "NO_CONNECTION", error: "connector for <id> is offline" }],
    ["upload.jpg", "图片暂时取不到，请稍后重发", { reason: "upload_failed", relay: "download_http" }],
    ["local.jpg", "图片暂时取不到，请稍后重发", { reason: "no_media" }],
    ["empty.jpg", "图片暂时取不到，请稍后重发", { reason: "no_r2_key" }],
    ["other.jpg", "图片暂时取不到，请稍后重发", { reason: "wrong_scope" }],
    ["gone.jpg", "图片已过期，请重新发送", { reason: "r2_missing" }],
    ["too-big.jpg", "图片太大（>15MB）", { reason: "too_large", size: BIG.length }],
    ["fmt.jpg", "不支持或损坏的图片格式", { reason: "bad_format", size: 12 }],
    ["r2.jpg", "图片暂时取不到，请稍后重发", { reason: "r2_error", error: "R2 internal error" }],
  ];
  for (const [file, sentence, failure] of cases) {
    const tool = toolNamed(createGroupTools({ groupId: TOOL_GROUP, imageFiles: [file] }, { ...groupToolDeps({}), media, router }), "see_image");
    const result = await tool.execute("c1", {});
    assert.equal(textOf(result), `（看图失败：${sentence}）`, file);
    assert.deepEqual(result.failures, [{ image: 1, ...failure }], file);
    assert.equal(JSON.stringify(result.failures).includes(TOOL_GROUP), false, file);
    assert.equal(JSON.stringify(result.failures).includes("rkey"), false, file);
  }
  const offline = toolNamed(createGroupTools({ groupId: TOOL_GROUP, imageFiles: ["a.jpg"] }, { ...groupToolDeps({}), media, router: thrower }), "see_image");
  const lost = await offline.execute("c2", {});
  assert.equal(textOf(lost), "（看图失败：图片暂时取不到，请稍后重发）");
  assert.deepEqual(lost.failures, [{ image: 1, reason: "router_error", error: "Network connection lost" }]);
  // No usable selector: the model hears there is no image, the log hears how many selectors the router passed.
  const none = await toolNamed(createGroupTools({ groupId: TOOL_GROUP, imageFiles: ["bad selector"] }, { ...groupToolDeps({}), media, router }), "see_image").execute("c3", {});
  assert.match(textOf(none), /没有可分析的图片/);
  assert.deepEqual(none.failures, [{ reason: "no_image", given: 1 }]);
  // One image read, one not: the read one reaches the model and only the other is a failure.
  const mixedRouter = imageRouter(params => params.file === "ok.jpg" ? { code: "OK", data: { r2Key: own } } : { code: "TIMEOUT" });
  const png = { async get() { return { arrayBuffer: async () => PNG.slice().buffer }; } };
  const mixed = await toolNamed(createGroupTools({ groupId: TOOL_GROUP, imageFiles: ["ok.jpg", "late.jpg"] }, { ...groupToolDeps({}), media: png, router: mixedRouter }), "see_image").execute("c4", {});
  assert.equal(mixed.content[0]!.type, "image");
  assert.deepEqual(mixed.failures, [{ image: 2, reason: "reply_code", code: "TIMEOUT" }]);
});

// #976: when the group message holding an image is known, see_image first asks the strict patch for it
// (qqbot_strict_image_read: NapCat reads the bytes itself and the relay uploads them); get_image is the fallback.
test("#976: see_image tries the strict image read for an image of a known message, then falls back to get_image", async () => {
  const own = `group-images/${TOOL_GROUP}/${"c".repeat(64)}`;
  const png = { async get(key: string) { return key === own ? { arrayBuffer: async () => PNG.slice().buffer } : null; } };
  const build = (router: ReturnType<typeof imageRouter>, imageFiles: string[], imageMessageIds?: string[]) =>
    toolNamed(createGroupTools({ groupId: TOOL_GROUP, imageFiles, imageMessageIds }, { ...groupToolDeps({}), media: png, router }), "see_image");
  const calls = (router: ReturnType<typeof imageRouter>) => router.asked.map(a => [a.action, a.params]);

  // The patch answers: one call, no get_image.
  const strict = imageRouter(() => ({ code: "OK", data: { version: "qqbot-strict-image-v1", r2Key: own, sha256: "c".repeat(64), size: 12 } }));
  const read = await build(strict, ["a.jpg"], ["-42"]).execute("c1", {});
  assert.equal(read.content[0]!.type, "image");
  assert.equal(read.failures, undefined);
  assert.deepEqual(calls(strict), [["qqbot_strict_image_read", { group_id: TOOL_GROUP, message_id: "-42", file: "a.jpg" }]]);
  assert.equal(strict.asked[0]!.timeoutMs, 20_000);

  // No patch installed (NapCat rejects the unknown action): get_image reads it, and nothing counts as a failure.
  const old = imageRouter(params => "message_id" in params ? { code: "REJECTED", retcode: 1404 } : { code: "OK", data: { r2Key: own } });
  const fellBack = await build(old, ["a.jpg"], ["-42"]).execute("c2", {});
  assert.equal(fellBack.content[0]!.type, "image");
  assert.equal(fellBack.failures, undefined);
  assert.deepEqual(calls(old).map(([action]) => action), ["qqbot_strict_image_read", "get_image"]);
  assert.deepEqual(old.asked[1]!.params, { file: "a.jpg", group_id: Number(TOOL_GROUP) });

  // Both fail: the failure is get_image's, with the strict step's reason and the patch's own code next to it.
  const neither = imageRouter(params => "message_id" in params ? { code: "OK", data: { version: "qqbot-strict-image-v1", error: "scope_mismatch" } }
    : { code: "OK", data: { error: "upload_failed", reason: "cache_unreadable" } });
  const unread = await build(neither, ["a.jpg"], ["7"]).execute("c3", {});
  assert.equal(textOf(unread), "（看图失败：图片暂时取不到，请稍后重发）");
  assert.deepEqual(unread.failures, [{ image: 1, reason: "upload_failed", relay: "cache_unreadable", strict: "no_r2_key", strictDetail: "scope_mismatch" }]);
  const relayFailed = imageRouter(params => "message_id" in params ? { code: "OK", data: { error: "upload_failed", reason: "base64_hash" } } : { code: "TIMEOUT" });
  assert.deepEqual((await build(relayFailed, ["a.jpg"], ["7"]).execute("c4", {})).failures,
    [{ image: 1, reason: "reply_code", code: "TIMEOUT", strict: "upload_failed", strictDetail: "base64_hash" }]);

  // Unknown or malformed message ids (a forwarded image, an older turn): get_image only, as before.
  const plain = imageRouter(() => ({ code: "OK", data: { r2Key: own } }));
  await build(plain, ["a.jpg", "b.jpg", "c.jpg"], ["", "12 34"]).execute("c5", {});
  await build(plain, ["d.jpg"]).execute("c6", {});
  assert.deepEqual(calls(plain).map(([action]) => action), ["get_image", "get_image", "get_image", "get_image"]);
});

test("#892: the group object builds tools per turn from its sources, and the model's tool call reaches TinyFish", async () => {
  const faux = scripted([
    fauxAssistantMessage(fauxToolCall("web_search", { query: "今天的新闻" }), { stopReason: "toolUse" }),
    (context) => fauxAssistantMessage(fauxText(JSON.stringify(context.messages).includes("10 月发布") ? "搜到了" : "没搜到")),
  ]);
  const fetchImpl = (async () => Response.json({ results: [{ title: "新闻", url: "https://example.invalid/n", snippet: "10 月发布" }] })) as typeof fetch;
  const agent = new GroupAgent({}, {}, { store: new MemoryGroupSessionStore(), streamFn: faux.streamSimple, secrets: secrets(), toolDeps: { ...groupToolDeps({ TINYFISH_API_KEY: "tf-key" }), fetch: fetchImpl } });
  const result = await agent.turn({ groupId: TOOL_GROUP, turnId: "t1", question: "今天有什么新闻", userId: TOOL_ASKER, at: "2026-10-18T04:00:00.000Z" });
  assert.equal(result.text, "搜到了");
  assert.deepEqual(result.tools, ["web_search"]);
});
