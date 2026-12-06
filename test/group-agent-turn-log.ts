/**
 * #961: every group turn on the cloud Worker leaves one D1 row (0033 group_agent_turns) and one full trace,
 * answered or not, and the object's log lines reach the console. #990: the trace is a D1 row too (0038
 * group_agent_traces), capped at 512 KB, and old rows are deleted by day. Synthetic ids and text only.
 */
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Type } from "typebox";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { nodeSql, type SqlDb, type SqlStatement, type SqlValue } from "../src/db/sql.js";
import { GroupAgent } from "../src/group-agent/object.js";
import { MemoryGroupSessionStore } from "../src/group-agent/session-store.js";
import type { HostTool } from "../src/group-agent/loop.js";
import { groupSystemPrompt, type PromptState } from "../src/group-agent/prompt.js";
import { GroupTurnLogger, TRACE_MAX_BYTES, TRACE_RETRY_BYTES, TRACE_DAYS, TURN_DAYS, purgeTurnLogs, systemTrace, textDigest, traceText, turnLoggerFor, type GroupTurnLog } from "../src/group-agent/turn-log.js";
import worker from "../src/group-agent/worker.js";
import { SEAL_CRON } from "../src/group-agent/seal-days.js";
import { fakeD1 } from "./fake-d1.js";
import type { DeliverFn } from "../src/group-agent/deliver.js";
import { queueNotice, userNotice } from "../src/user-notice.js";

const GROUP = "987654321", ASKER = "123456789", OTHER = "123456780", MANAGER = "123456700";
const AT = "2026-10-19T03:00:00.000Z";
const SALT = "synthetic-salt-0123456789";
const state: PromptState = { corrections: "", policy: { admins: [], groups: [Number(GROUP)], groupAdmins: { [GROUP]: [Number(MANAGER)] } }, entertainment: {} };

const MIGRATIONS = ["0033_group_agent_turns.sql", "0067_group_turns_no_answer.sql", "0036_group_agent_usage.sql", "0038_group_agent_traces.sql"];

function rawDb(files = MIGRATIONS): DatabaseSync {
  const raw = new DatabaseSync(":memory:");
  for (const file of files) raw.exec(fs.readFileSync(`gateway/migrations/${file}`, "utf8"));
  return raw;
}

function db(files = MIGRATIONS): SqlDb {
  return nodeSql(rawDb(files));
}

interface TraceRow { grp: string; turn_id: string; at: string; day: string; bytes: number; truncated: number; trace: string }

const traceRow = (sql: SqlDb, grp: string, turnId: string) =>
  sql.prepare("SELECT * FROM group_agent_traces WHERE grp = ? AND turn_id = ?").bind(grp, turnId).first<TraceRow>();

/** A D1 that is down: every statement fails. */
const brokenSql: SqlDb = {
  prepare() {
    const statement = { bind: () => statement, first: () => Promise.reject(new Error("D1 unavailable")), all: () => Promise.reject(new Error("D1 unavailable")), run: () => Promise.reject(new Error("D1 unavailable")) };
    return statement;
  },
  batch: () => Promise.reject(new Error("D1 unavailable")),
};

interface Row {
  grp: string; turn_id: string; at: string; day: string; status: string; failure: string | null; stopped: string | null;
  document: number; provider: string | null; model: string | null; fallback: number; attempts: string; skipped: string;
  tools: string; tool_calls: number; input_tokens: number; output_tokens: number; ms: number; delivery: string | null; r2_key: string | null;
}

interface UsageRow { day: string; grp: string; provider: string; model: string; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number }

/** A corpus_search that waits until it is released or the turn is aborted. */
function gate() {
  let release: () => void = () => {};
  let entered: () => void = () => {};
  const started = new Promise<void>(resolve => { entered = resolve; });
  const tool: HostTool = {
    name: "corpus_search", description: "Look up a saved fact.", parameters: Type.Object({ query: Type.String() }), effect: "read",
    async execute(_id, _params, signal) {
      entered();
      await new Promise<void>(resolve => { release = resolve; signal?.addEventListener("abort", () => resolve(), { once: true }); });
      return { content: [{ type: "text", text: "周五" }] };
    },
  };
  return { tool, started, release: () => release() };
}

/** Gemini then the official backup: without D1 settings nothing selected would be official DeepSeek alone (#960). */
const CMD = { provider: "vercel-gateway", id: "google/gemini-4-argon" };

function harness(responses: Parameters<ReturnType<typeof createFauxCore>["setResponses"]>[0], options: { tools?: HostTool[]; migrations?: string[]; sql?: SqlDb; deliver?: DeliverFn } = {}) {
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses(responses);
  const sql = db(options.migrations);
  const logs: { event: string; data: Record<string, unknown> }[] = [];
  const log = (event: string, data: Record<string, unknown>) => { logs.push({ event, data }); };
  const sent: { replyTo: string; text: string }[] = [];
  const pending: Promise<unknown>[] = [];
  const agent = new GroupAgent({ waitUntil: p => { pending.push(p); } }, {}, {
    store: new MemoryGroupSessionStore(), streamFn: faux.streamSimple, tools: options.tools ?? [],
    secrets: { get: () => "synthetic-key" }, log, promptState: async () => state,
    deliver: options.deliver ?? (async ({ replyTo, text }) => { sent.push({ replyTo, text }); return "sent"; }),
    turnLog: new GroupTurnLogger({ sql: options.sql ?? sql, salt: SALT, log }),
  });
  const post = (path: string, body: object) => agent.fetch(new Request(`https://group-agent${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  const ask = (turnId: string, userId = ASKER, question = "例会是什么时候") => post("/turn", { groupId: GROUP, turnId, question, userId, at: AT, selected: CMD });
  const settle = async () => { for (let i = 0; i < 5; i++) await Promise.all(pending); };
  const rows = () => sql.prepare("SELECT * FROM group_agent_turns ORDER BY turn_id").all<Row>();
  const usage = () => sql.prepare("SELECT * FROM group_agent_usage ORDER BY provider, model").all<UsageRow>();
  const trace = async (row: Pick<Row, "grp" | "turn_id">) => {
    const stored = await traceRow(sql, row.grp, row.turn_id);
    return stored ? JSON.parse(stored.trace) as GroupTurnLog : null;
  };
  return { sql, logs, sent, ask, post, settle, rows, usage, trace };
}

/** Nothing in D1 or in the R2 key names the group or a member. */
function assertPseudonymous(row: Row) {
  const text = JSON.stringify(row);
  for (const id of [GROUP, ASKER, OTHER, MANAGER]) assert.equal(text.includes(id), false, `row must not contain ${id}`);
  assert.match(row.grp, /^g-[0-9a-f]{12}$/);
}

test("#1200 no_answer: a delivered answer that says nothing was found is flagged; a normal answer is not", async () => {
  const miss = harness([fauxAssistantMessage(fauxText("资料库里没有找到相关内容。"))]);
  assert.equal((await miss.ask("61")).status, 202);
  await miss.settle();
  const [missRow] = await miss.rows();
  assert.equal(missRow.status, "ok");
  assert.equal((missRow as unknown as { no_answer: number }).no_answer, 1);
  const hit = harness([fauxAssistantMessage(fauxText("周五 20:00"))]);
  assert.equal((await hit.ask("62")).status, 202);
  await hit.settle();
  const [hitRow] = await hit.rows();
  assert.equal((hitRow as unknown as { no_answer: number }).no_answer, 0);
});

test("#1505 no_answer: the phrasing seen in production is flagged on the group path; an answer with content is not", async () => {
  const miss = harness([fauxAssistantMessage(fauxText("我搜了几轮，暂时没找到某公司的公开工商信息或官网。"))]);
  assert.equal((await miss.ask("63")).status, 202);
  await miss.settle();
  assert.equal(((await miss.rows())[0] as unknown as { no_answer: number }).no_answer, 1);
  const hit = harness([fauxAssistantMessage(fauxText("我搜了几轮，Workers 的 CPU 限制是 30 秒。"))]);
  assert.equal((await hit.ask("64")).status, 202);
  await hit.settle();
  assert.equal(((await hit.rows())[0] as unknown as { no_answer: number }).no_answer, 0);
});

test("#961 #990 an answered turn: one D1 row and one D1 trace with the question, the model's messages and the answer", async () => {
  const h = harness([fauxAssistantMessage(fauxText("周五 20:00"))]);
  assert.equal((await h.ask("51")).status, 202);
  await h.settle();
  assert.deepEqual(h.sent, [{ replyTo: "51", text: "周五 20:00" }]);
  const [row] = await h.rows();
  assert.ok(row);
  assertPseudonymous(row);
  assert.equal(row.turn_id, "51");
  assert.equal(row.at, AT);
  assert.equal(row.day, "2026-10-19");
  assert.equal(row.status, "ok");
  assert.equal(row.failure, null);
  assert.equal(row.document, 0);
  assert.equal(row.delivery, "sent");
  assert.equal(row.fallback, 0);
  assert.ok(row.provider && row.model);
  const attempts = JSON.parse(row.attempts) as { provider: string; id: string; called: boolean }[];
  assert.deepEqual(attempts.map(a => [a.provider, a.id, a.called]), [[row.provider, row.model, true]]);
  assert.equal(row.r2_key, null, "#990: new rows have no R2 key; the trace is in group_agent_traces");
  const stored = (await traceRow(h.sql, row.grp, "51"))!;
  assert.deepEqual([stored.at, stored.day, stored.truncated], [AT, "2026-10-19", 0]);
  assert.equal(stored.bytes, Buffer.byteLength(stored.trace, "utf8"));
  const trace = (await h.trace(row))!;
  assert.equal(trace.id, "51");
  assert.equal("truncated" in trace, false);
  assert.equal(trace.status, "ok");
  assert.equal(trace.group, row.grp);
  assert.equal(trace.question, "例会是什么时候");
  assert.match(trace.prompt ?? "", /例会是什么时候/);
  assert.match(trace.system?.sha256 ?? "", /^[0-9a-f]{64}$/);
  assert.ok((trace.system?.chars ?? 0) > 0);
  // #1166: the whole text the model got (before the model identity), with the digest old readers use. #1155: only the
  // offered tools' notes; this harness offers no host tools, so current_model is the only one.
  const system = groupSystemPrompt(state, GROUP, ASKER, ["current_model"]);
  assert.equal(trace.system?.text, system);
  assert.deepEqual({ ...trace.system }, { ...await textDigest(system), text: system });
  for (const id of [GROUP, ASKER, OTHER, MANAGER]) assert.equal(system.includes(id), false, `the system text must not contain ${id}`);
  assert.equal(trace.attempts.length, 1);
  assert.match(JSON.stringify(trace.attempts[0]!.messages), /周五 20:00/);
});

test("#961 every model fails: the row says failed/service, each attempt keeps the upstream HTTP status, the trace keeps the raw error", async () => {
  const upstream = '503 {"error":{"message":"synthetic subscription ended","type":"billing"}}';
  const h = harness(Array.from({ length: 8 }, () => fauxAssistantMessage([], { stopReason: "error", errorMessage: upstream })));
  await h.ask("52");
  await h.settle();
  assert.deepEqual(h.sent.map(s => s.text), [userNotice("service")]);
  const [row] = await h.rows();
  assert.ok(row);
  assertPseudonymous(row);
  assert.equal(row.status, "failed");
  assert.equal(row.failure, "service");
  assert.equal(row.delivery, null, "a notice is not an answer");
  const attempts = JSON.parse(row.attempts) as { failure?: string; http?: number; called: boolean }[];
  assert.ok(attempts.length >= 2, "the chain moved on to a backup");
  for (const a of attempts) { assert.equal(a.failure, "service"); assert.equal(a.http, 503); assert.equal(a.called, true); }
  assert.equal(row.fallback, 1);
  const trace = (await h.trace(row))!;
  assert.equal(trace.notice, "service");
  for (const a of trace.attempts) assert.equal(a.error, upstream);
  // The console lines: one per failed attempt and one for the turn, no question or answer text.
  const errors = h.logs.filter(l => l.event === "group_attempt_error");
  assert.equal(errors.length, attempts.length);
  assert.match(String(errors[0]!.data.message), /synthetic subscription ended/);
  const result = h.logs.find(l => l.event === "group_turn_result");
  assert.ok(result);
  assert.equal(result.data.answered, false);
  assert.equal(result.data.failure, "service");
  assert.equal(result.data.turnId, "52");
  assert.equal(result.data.group, row.grp);
  assert.equal(JSON.stringify(h.logs).includes("例会是什么时候"), false);
});

test("#961 a model's own refusal delivered as an error is logged as refused, not shopped to a backup", async () => {
  const h = harness([fauxAssistantMessage([], { stopReason: "error", errorMessage: "synthetic content policy" }), fauxAssistantMessage(fauxText("不该出现"))]);
  await h.ask("53");
  await h.settle();
  const [row] = await h.rows();
  assert.equal(row!.status, "refused");
  assert.equal(row!.failure, null);
  assert.equal(JSON.parse(row!.attempts).length, 1);
  assert.equal((await h.trace(row!))!.attempts[0]!.error, "synthetic content policy");
});

test("#960 an upstream error nobody classifies is a service failure: the chain moves on and the backup answers", async () => {
  const h = harness([fauxAssistantMessage([], { stopReason: "error", errorMessage: "402 synthetic plan expired" }), fauxAssistantMessage(fauxText("备用回答"))]);
  await h.ask("54");
  await h.settle();
  const [row] = await h.rows();
  assert.equal(row!.status, "ok");
  assert.equal(row!.fallback, 1);
  const attempts = JSON.parse(row!.attempts) as { failure?: string }[];
  assert.deepEqual(attempts.map(a => a.failure ?? null), ["service", null]);
  assert.ok(h.sent.some(s => s.text.startsWith("备用回答")));
  const line = h.logs.find(l => l.event === "group_attempt_error");
  assert.equal(line?.data.failure, "service");
  assert.equal(line?.data.refused, undefined);
  assert.match(String(line?.data.message), /402 synthetic plan expired/);
});

test("#960 only moderation wording is a refusal (content_filter, content policy, DeepSeek's Content Exists Risk, safety)", async () => {
  const { contentRefusal } = await import("../src/group-agent/loop.js");
  for (const yes of ["finish_reason: content_filter", "400 Content Exists Risk", "blocked by content policy", "safety system", "flagged by moderation"]) assert.equal(contentRefusal(yes), true, yes);
  for (const no of ["402 synthetic plan expired", "500 internal error", "", "invalid model id"]) assert.equal(contentRefusal(no), false, no);
});

test("#961 tool calls are counted by name; a second waiting question from the same asker is logged as dropped", async () => {
  const slow = gate();
  const h = harness([
    fauxAssistantMessage(fauxToolCall("corpus_search", { query: "例会" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxText("周五 20:00")),
    fauxAssistantMessage(fauxText("第二个回答")),
  ], { tools: [slow.tool] });
  await h.ask("61", ASKER);
  await slow.started;
  await h.ask("62", OTHER);
  await h.ask("63", OTHER);
  slow.release();
  await h.settle();
  assert.ok(h.sent.some(s => s.replyTo === "63" && s.text === queueNotice("user_waiting")));
  const rows = await h.rows();
  assert.deepEqual(rows.map(r => [r.turn_id, r.status, r.failure]), [["61", "ok", null], ["62", "ok", null], ["63", "dropped", "queue_user_waiting"]]);
  assert.deepEqual(JSON.parse(rows[0]!.tools), { corpus_search: 1 });
  assert.equal(rows[0]!.tool_calls, 1);
  assert.deepEqual(JSON.parse(rows[2]!.attempts), []);
  for (const row of rows) assertPseudonymous(row);
  const trace = (await h.trace(rows[0]!))!;
  assert.match(JSON.stringify(trace.attempts[0]!.messages), /周五/, "the tool result is in the trace");
  assert.equal((await h.trace(rows[2]!))!.status, "dropped", "a dropped turn has a trace too");
});

test("#961 /stop: the stopped turn is logged as aborted", async () => {
  const slow = gate();
  const h = harness([fauxAssistantMessage(fauxToolCall("corpus_search", { query: "例会" }), { stopReason: "toolUse" }), fauxAssistantMessage(fauxText("周五 20:00"))], { tools: [slow.tool] });
  await h.ask("71");
  await slow.started;
  await h.post("/control", { groupId: GROUP, turnId: "72", userId: MANAGER, command: "stop" });
  await h.settle();
  const [row] = await h.rows();
  assert.equal(row!.turn_id, "71");
  assert.equal(row!.status, "aborted");
  assert.equal(row!.failure, "stopped");
});

test("#990 before 0038 is applied the trace write fails alone: the answer, the 0033 row and the usage are unchanged", async () => {
  const h = harness([fauxAssistantMessage(fauxText("周五 20:00"))], { migrations: ["0033_group_agent_turns.sql", "0067_group_turns_no_answer.sql", "0036_group_agent_usage.sql"] });
  await h.ask("81");
  await h.settle();
  assert.deepEqual(h.sent, [{ replyTo: "81", text: "周五 20:00" }]);
  const [row] = await h.rows();
  assert.equal(row!.status, "ok");
  assert.equal(row!.r2_key, null);
  assert.equal((await h.usage()).length, 1);
  assert.deepEqual(h.logs.filter(l => l.event.startsWith("group_turn_") && l.event.endsWith("_failed")).map(l => l.event), ["group_turn_trace_failed"]);
});

test("#990 D1 down: the answer is still delivered, the logger only logs", async () => {
  const h = harness([fauxAssistantMessage(fauxText("周五 20:00"))], { sql: brokenSql });
  await h.ask("82");
  await h.settle();
  assert.deepEqual(h.sent, [{ replyTo: "82", text: "周五 20:00" }]);
  const failed = h.logs.filter(l => l.event.startsWith("group_turn_") && l.event.endsWith("_failed")).map(l => l.event).sort();
  assert.deepEqual(failed, ["group_turn_index_failed", "group_turn_trace_failed"]);
  assert.ok(h.logs.some(l => l.event === "group_turn_result" && l.data.answered === true));
});

test("#961 #990 missing D1 tables only log a line each", async () => {
  const logs: string[] = [];
  const logger = new GroupTurnLogger({ sql: nodeSql(new DatabaseSync(":memory:")), salt: SALT, log: event => { logs.push(event); } });
  await logger.write({ v: 1, id: "91", at: AT, ms: 5, group: "g-000000000000", document: false, status: "failed", failure: "service", provider: "", model: "", fallback: false, attempts: [], skipped: [], tools: [], question: "x" });
  assert.deepEqual(logs.sort(), ["group_turn_index_failed", "group_turn_trace_failed"]);
});

test("#990 a second write of the same turn keeps the first trace", async () => {
  const sql = db();
  const logger = new GroupTurnLogger({ sql, salt: SALT });
  const base: GroupTurnLog = { v: 1, id: "94", at: AT, ms: 5, group: "g-000000000000", document: false, status: "ok", provider: "p", model: "m", fallback: false, attempts: [], skipped: [], tools: [], question: "第一次" };
  await logger.write(base);
  await logger.write({ ...base, question: "第二次" });
  assert.equal(JSON.parse((await traceRow(sql, base.group, "94"))!.trace).question, "第一次");
  assert.equal((await sql.prepare("SELECT count(*) AS n FROM group_agent_traces").first<{ n: number }>())!.n, 1);
});

test("#964 a tool's failures go to one log line each and to the trace, not to the model; no group or member id", async () => {
  const seeImage: HostTool = {
    name: "see_image", description: "Look at the image.", parameters: Type.Object({}), effect: "external_read",
    async execute() {
      return { content: [{ type: "text", text: "（看图失败：图片暂时取不到，请稍后重发）" }], failures: [{ image: 1, reason: "upload_failed", relay: "download_http" }] };
    },
  };
  const h = harness([
    fauxAssistantMessage(fauxToolCall("see_image", {}), { stopReason: "toolUse" }),
    (context) => fauxAssistantMessage(fauxText(JSON.stringify(context.messages).includes("relay") ? "leaked" : "图没取到")),
  ], { tools: [seeImage] });
  await h.ask("93");
  await h.settle();
  assert.deepEqual(h.sent.map(s => s.text), ["图没取到"], "the model sees only the sentence");
  const lines = h.logs.filter(l => l.event === "group_tool_failure");
  assert.deepEqual(lines.map(l => l.data), [{ turnId: "93", tool: "see_image", image: 1, reason: "upload_failed", relay: "download_http" }]);
  const [row] = await h.rows();
  const trace = (await h.trace(row!))!;
  assert.deepEqual(trace.toolFailures, [{ tool: "see_image", image: 1, reason: "upload_failed", relay: "download_http" }]);
  for (const id of [GROUP, ASKER]) assert.equal(JSON.stringify(lines).includes(id), false, id);
});

test("#961 a see_image result keeps its type and size in the trace, not the image bytes", async () => {
  const sql = db();
  const logger = new GroupTurnLogger({ sql, salt: SALT });
  const image = "A".repeat(4096);
  await logger.write({
    v: 1, id: "92", at: AT, ms: 5, group: "g-000000000000", document: false, status: "ok", provider: "p", model: "m", fallback: false, skipped: [], tools: ["see_image"], question: "x",
    attempts: [{ provider: "p", id: "m", called: true, messages: [{ role: "toolResult", content: [{ type: "image", data: image, mimeType: "image/png" }, { type: "text", text: "图片 1" }] }] }],
  });
  const stored = (await traceRow(sql, "g-000000000000", "92"))!.trace;
  assert.equal(stored.includes(image), false);
  assert.match(stored, /\[4096 base64 chars\]/);
  assert.match(stored, /image\/png/);
});

test("#961 #990 the logger is on only with GROUP_TURN_LOG=on and D1; the object's log lines go to the console", async () => {
  const fakeDb = { prepare: () => { throw new Error("unused"); }, batch: async () => [] } as never;
  assert.equal(turnLoggerFor({ DB: fakeDb }), undefined, "production stays off until it is set");
  assert.equal(turnLoggerFor({ DB: fakeDb, GROUP_TURN_LOG: "off" }), undefined);
  assert.equal(turnLoggerFor({ GROUP_TURN_LOG: "on" }), undefined);
  assert.ok(turnLoggerFor({ DB: fakeDb, GROUP_TURN_LOG: "on", CF_AIG_GROUP_SALT: SALT }), "#990: no R2 binding needed any more");

  const lines: string[] = [];
  const original = console.log;
  console.log = (line: unknown) => { lines.push(String(line)); };
  try {
    const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
    faux.setResponses([fauxAssistantMessage(fauxText("周五 20:00"))]);
    const pending: Promise<unknown>[] = [];
    const agent = new GroupAgent({ waitUntil: p => { pending.push(p); } }, {}, {
      store: new MemoryGroupSessionStore(), streamFn: faux.streamSimple, tools: [], secrets: { get: () => "synthetic-key" },
      deliver: async () => "sent",
    });
    await agent.fetch(new Request("https://group-agent/turn", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ groupId: GROUP, turnId: "95", question: "例会", userId: ASKER, at: AT }) }));
    for (let i = 0; i < 5; i++) await Promise.all(pending);
  } finally {
    console.log = original;
  }
  const events = lines.map(line => (JSON.parse(line) as { event: string }).event);
  assert.ok(events.includes("group_queue"));
  assert.ok(events.includes("group_delivery"));
  assert.ok(events.includes("group_turn_result"));
});

/** An assistant reply with exact usage, as the trace keeps it. */
const reply = (input: number, output: number, cacheRead = 0, cacheWrite = 0) => ({ role: "assistant", usage: { input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite } });
const turnLog = (id: string, attempts: GroupTurnLog["attempts"], over: Partial<GroupTurnLog> = {}): GroupTurnLog => ({
  v: 1, id, at: AT, ms: 5, group: "g-000000000001", document: false, status: "ok", provider: attempts.at(-1)?.provider ?? "", model: attempts.at(-1)?.id ?? "",
  fallback: attempts.length > 1, attempts, skipped: [], tools: [], question: "x", ...over,
});
const usageRows = (sql: SqlDb) => sql.prepare("SELECT day, grp, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM group_agent_usage ORDER BY grp, provider, model").all<UsageRow>();

test("#980 usage: each attempt's replies count for that attempt's model with all four kinds; a fallback no longer moves the first model's usage", async () => {
  const sql = db();
  const logger = new GroupTurnLogger({ sql, salt: SALT });
  await logger.write(turnLog("101", [
    { provider: "vercel-gateway", id: "google/gemini-4-argon", called: true, failure: "service", messages: [{ role: "user" }, reply(100, 20, 300, 0)] },
    { provider: "deepseek", id: "deepseek-chat", called: true, messages: [{ role: "user" }, reply(50, 10, 400, 5), { role: "toolResult" }, reply(60, 30, 450, 0)] },
    { provider: "unused", id: "never-called", called: false, messages: [] },
  ]));
  assert.deepEqual(await usageRows(sql), [
    { day: "2026-10-19", grp: "g-000000000001", provider: "deepseek", model: "deepseek-chat", input_tokens: 110, output_tokens: 40, cache_read_tokens: 850, cache_write_tokens: 5 },
    { day: "2026-10-19", grp: "g-000000000001", provider: "vercel-gateway", model: "google/gemini-4-argon", input_tokens: 100, output_tokens: 20, cache_read_tokens: 300, cache_write_tokens: 0 },
  ]);
  const [turn] = await sql.prepare("SELECT input_tokens, output_tokens FROM group_agent_turns").all<{ input_tokens: number; output_tokens: number }>();
  assert.deepEqual({ ...turn }, { input_tokens: 210, output_tokens: 60 }, "the 0033 row keeps its own meaning");
});

test("#980 usage: the same turn written twice counts once; other turns of the day add up; a turn without usage adds no row", async () => {
  const sql = db();
  const logger = new GroupTurnLogger({ sql, salt: SALT });
  const first = turnLog("111", [{ provider: "deepseek", id: "deepseek-chat", called: true, messages: [reply(10, 2, 30, 1)] }]);
  await logger.write(first);
  await logger.write(first);
  await logger.write(turnLog("112", [{ provider: "deepseek", id: "deepseek-chat", called: true, messages: [reply(5, 1, 7, 0)] }]));
  await logger.write(turnLog("113", [{ provider: "deepseek", id: "deepseek-chat", called: true, messages: [reply(1, 1)] }], { group: "g-000000000002" }));
  await logger.write(turnLog("114", [{ provider: "deepseek", id: "deepseek-chat", called: true, messages: [reply(4, 4)] }], { at: "2026-10-20T01:00:00.000Z" }));
  await logger.write(turnLog("115", [], { status: "dropped", failure: "queue_user_waiting" }));
  await logger.write(turnLog("116", [{ provider: "deepseek", id: "deepseek-chat", called: true, messages: [{ role: "assistant", stopReason: "error" }, reply(0, 0)] }], { status: "failed", failure: "service" }));
  const rows = await usageRows(sql);
  assert.deepEqual(rows.map(r => [r.day, r.grp, r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_write_tokens]), [
    ["2026-10-19", "g-000000000001", 15, 3, 37, 1],
    ["2026-10-20", "g-000000000001", 4, 4, 0, 0],
    ["2026-10-19", "g-000000000002", 1, 1, 0, 0],
  ]);
});

test("#980 usage: without 0036 the turn row is still written and only one line is logged", async () => {
  const sql = db(["0033_group_agent_turns.sql", "0067_group_turns_no_answer.sql", "0038_group_agent_traces.sql"]);
  const logs: string[] = [];
  const logger = new GroupTurnLogger({ sql, salt: SALT, log: event => { logs.push(event); } });
  await logger.write(turnLog("121", [{ provider: "deepseek", id: "deepseek-chat", called: true, messages: [reply(10, 2)] }]));
  assert.equal((await sql.prepare("SELECT turn_id FROM group_agent_turns").all()).length, 1);
  assert.deepEqual(logs, ["group_turn_usage_failed"]);
});

test("#980 usage: an answered turn on the group object leaves usage under the salted label and the attempt's model", async () => {
  const h = harness([fauxAssistantMessage(fauxText("周五 20:00"))]);
  await h.ask("131");
  await h.settle();
  const [row] = await h.rows();
  const usage = await h.usage();
  assert.equal(usage.length, 1);
  assert.equal(usage[0]!.grp, row!.grp);
  assert.deepEqual([usage[0]!.provider, usage[0]!.model], [row!.provider, row!.model]);
  const replies = (await h.trace(row!))!.attempts[0]!.messages.filter(m => (m as { role?: string }).role === "assistant") as { usage: { input: number; output: number; cacheRead: number; cacheWrite: number } }[];
  const sum = (key: "input" | "output" | "cacheRead" | "cacheWrite") => replies.reduce((total, m) => total + m.usage[key], 0);
  assert.ok(sum("input") + sum("output") > 0, "the faux model reports usage, so the check is not empty");
  assert.deepEqual([usage[0]!.input_tokens, usage[0]!.output_tokens, usage[0]!.cache_read_tokens, usage[0]!.cache_write_tokens], [sum("input"), sum("output"), sum("cacheRead"), sum("cacheWrite")]);
  assert.equal(JSON.stringify(usage).includes(GROUP), false);
});

/** "群" is three UTF-8 bytes: four of these strings stay under 512 K characters but are far over 512 KB. */
const wide = (chars: number) => "群".repeat(chars);

test("#990 a trace over 512 KB (UTF-8) is cut to fit: long texts shortened and marked, still JSON, the row says truncated", async () => {
  const sql = db();
  const logger = new GroupTurnLogger({ sql, salt: SALT });
  const huge = wide(120_000);
  await logger.write(turnLog("141", [{
    provider: "p", id: "m", called: true, error: huge,
    messages: [{ role: "user", content: [{ type: "text", text: huge }] }, { role: "toolResult", content: [{ type: "text", text: huge }] }, reply(10, 2)],
  }], { question: "例会是什么时候", prompt: huge }));
  const stored = (await traceRow(sql, "g-000000000001", "141"))!;
  assert.equal(stored.truncated, 1);
  assert.ok(stored.bytes <= TRACE_MAX_BYTES, `${stored.bytes} bytes`);
  assert.equal(stored.bytes, Buffer.byteLength(stored.trace, "utf8"));
  const trace = JSON.parse(stored.trace);
  assert.ok(trace.truncated.bytes > TRACE_MAX_BYTES, "the original size is kept");
  assert.equal(trace.question, "例会是什么时候", "short fields stay whole");
  assert.equal(trace.status, "ok");
  assert.equal(trace.attempts[0].messages.length, 3, "every message is still there");
  assert.match(trace.attempts[0].messages[1].content[0].text, /^群+…\[truncated \d+ chars\]$/);
  assert.match(trace.attempts[0].error, /^群+…\[truncated \d+ chars\]$/);
  assert.deepEqual(trace.attempts[0].messages[2].usage, reply(10, 2).usage, "numbers are not touched");
  const [turn] = await sql.prepare("SELECT input_tokens, output_tokens FROM group_agent_turns WHERE turn_id = '141'").all<{ input_tokens: number; output_tokens: number }>();
  assert.deepEqual({ ...turn }, { input_tokens: 10, output_tokens: 2 });
});

test("#990 when cutting texts cannot fit, the messages are dropped and counted; the turn row still has the full counts", async () => {
  const sql = db();
  const logger = new GroupTurnLogger({ sql, salt: SALT });
  const many = Array.from({ length: 40_000 }, (_, i) => ({ role: "toolResult", content: [{ type: "text", text: `结果 ${i}` }] }));
  await logger.write(turnLog("142", [{ provider: "p", id: "m", called: true, messages: [...many, reply(7, 3)] }]));
  const stored = (await traceRow(sql, "g-000000000001", "142"))!;
  assert.equal(stored.truncated, 1);
  assert.ok(stored.bytes <= TRACE_MAX_BYTES);
  const trace = JSON.parse(stored.trace);
  assert.deepEqual(trace.attempts[0].messages, []);
  assert.equal(trace.attempts[0].droppedMessages, 40_001);
  assert.equal(trace.truncated.messages, "dropped");
  assert.equal(trace.attempts[0].provider, "p");
  const [turn] = await sql.prepare("SELECT input_tokens, output_tokens FROM group_agent_turns WHERE turn_id = '142'").all<{ input_tokens: number; output_tokens: number }>();
  assert.deepEqual({ ...turn }, { input_tokens: 7, output_tokens: 3 });
});

test("#990 traceText leaves a trace under the cap whole", () => {
  const log = turnLog("143", [{ provider: "p", id: "m", called: true, messages: [{ role: "user", content: [{ type: "text", text: wide(1000) }] }] }]);
  const out = traceText(log);
  assert.equal(out.truncated, false);
  assert.equal(out.text, JSON.stringify(log));
  assert.equal(out.bytes, Buffer.byteLength(out.text, "utf8"));
});

/** About as long as the longest production system prompt (with corrections), and 33 KB in UTF-8. */
const LONG_SYSTEM = "示例规则。".repeat(2_200);

test("#1166 the truncation ladder with the system text: whole on the first cut, cut later with its digest kept, gone in the last resort", async () => {
  const system = await systemTrace(LONG_SYSTEM);
  assert.equal(system.chars, 11_000);
  const parsed = (log: GroupTurnLog, max?: number) => { const out = traceText(log, max); assert.ok(out.bytes <= (max ?? TRACE_MAX_BYTES), `${out.bytes} bytes`); return JSON.parse(out.text); };
  const huge = wide(120_000);
  const first = parsed(turnLog("161", [{ provider: "p", id: "m", called: true, messages: [{ role: "toolResult", content: [{ type: "text", text: huge }] }, { role: "toolResult", content: [{ type: "text", text: huge }] }] }], { system, prompt: huge }));
  assert.equal(first.truncated.cap, 16_384);
  assert.deepEqual(first.system, system, "under the first cap the system text stays whole");

  const many = Array.from({ length: 60 }, () => ({ role: "toolResult", content: [{ type: "text", text: wide(5_000) }] }));
  const later = parsed(turnLog("162", [{ provider: "p", id: "m", called: true, messages: many }], { system }));
  assert.equal(later.truncated.cap, 1_024, "texts between 4 K and 16 K characters need a later cap");
  assert.match(later.system.text, /^(示例规则。)+.*…\[truncated \d+ chars\]$/);
  assert.deepEqual([later.system.sha256, later.system.chars], [system.sha256, system.chars], "the digest says what the original was");

  const dropped = parsed(turnLog("163", [{ provider: "p", id: "m", called: true, messages: Array.from({ length: 40_000 }, (_, i) => ({ role: "toolResult", content: [{ type: "text", text: `结果 ${i}` }] })) }], { system }));
  assert.equal(dropped.truncated.messages, "dropped");
  assert.equal(dropped.system.sha256, system.sha256);
  assert.ok(dropped.system.text.length < 300);

  const rest = parsed(turnLog("164", [], { system, tools: Array.from({ length: 60_000 }, () => "web_search") }));
  assert.equal(rest.truncated.rest, "dropped");
  assert.equal("system" in rest, false, "the last resort keeps only the turn's identity and outcome");

  // The 96 KB retry (D1's statement cap) still fits a whole system prompt next to a long tool result.
  const retry = parsed(turnLog("165", [{ provider: "p", id: "m", called: true, messages: [{ role: "toolResult", content: [{ type: "text", text: wide(60_000) }] }] }], { system }), TRACE_RETRY_BYTES);
  assert.deepEqual(retry.system, system);
});

const NOW = Date.parse("2026-10-20T21:00:00.000Z");
const daysAgo = (n: number, now = NOW) => new Date(now - n * 86_400_000).toISOString().slice(0, 10);

test("#990 retention: traces older than 30 days and turn rows older than 180 days are deleted, nothing newer; usage is kept", async () => {
  assert.deepEqual([TRACE_DAYS, TURN_DAYS], [30, 180]);
  const raw = rawDb();
  const sql = nodeSql(raw);
  const logger = new GroupTurnLogger({ sql, salt: SALT });
  const ages = [0, 29, 30, 31, 179, 180, 181, 400];
  for (const age of ages) await logger.write(turnLog(`a${age}`, [{ provider: "p", id: "m", called: true, messages: [reply(1, 1)] }], { at: `${daysAgo(age)}T01:00:00.000Z` }));
  const statements: string[] = [];
  const recording: SqlDb = { prepare: text => { statements.push(text); return sql.prepare(text); }, batch: list => sql.batch(list) };
  const logs: { event: string; data: Record<string, unknown> }[] = [];
  const result = await purgeTurnLogs(recording, NOW, { log: (event, data) => { logs.push({ event, data }); } });
  assert.deepEqual(result, { traces: 5, turns: 2, more: false });
  const left = async (table: string) => (await sql.prepare(`SELECT turn_id FROM ${table}`).all<{ turn_id: string }>()).map(r => r.turn_id).sort();
  assert.deepEqual(await left("group_agent_traces"), ["a0", "a29", "a30"]);
  assert.deepEqual(await left("group_agent_turns"), ["a0", "a179", "a180", "a29", "a30", "a31"]);
  assert.equal((await sql.prepare("SELECT count(*) AS n FROM group_agent_usage").first<{ n: number }>())!.n, ages.length, "token_stats keeps its daily sums");
  assert.deepEqual(logs.map(l => l.event), ["group_turn_purge"]);
  assert.deepEqual(logs[0]!.data, { traces: 5, turns: 2, more: false });
  // Every delete goes through the day indexes, never a scan of the table.
  const deletes = [...new Set(statements.filter(text => /^\s*DELETE/i.test(text)))];
  assert.equal(deletes.length, 2);
  for (const text of deletes) {
    const plan = raw.prepare(`EXPLAIN QUERY PLAN ${text}`).all("2026-01-01", 100) as { detail: string }[];
    const details = plan.map(p => p.detail);
    assert.equal(details.some(d => /^SCAN /.test(d)), false, `${text}: ${details.join(" | ")}`);
    assert.ok(details.some(d => /USING (COVERING )?INDEX group_agent_(traces|turns)_day/.test(d)), details.join(" | "));
  }
});

test("#990 retention deletes in batches, stops at the run's cap and the next run carries on", async () => {
  const sql = db();
  const insert = sql.prepare("INSERT INTO group_agent_traces (grp, turn_id, at, day, bytes, truncated, trace) VALUES (?,?,?,?,2,0,'{}')");
  const old = daysAgo(45);
  await sql.batch(Array.from({ length: 250 }, (_, i) => insert.bind("g-000000000001", `o${i}`, `${old}T01:00:00.000Z`, old)));
  await sql.batch([insert.bind("g-000000000001", "fresh", `${daysAgo(1)}T01:00:00.000Z`, daysAgo(1))]);
  assert.deepEqual(await purgeTurnLogs(sql, NOW, { batch: 100, maxBatches: 2 }), { traces: 200, turns: 0, more: true });
  assert.deepEqual(await purgeTurnLogs(sql, NOW, { batch: 100, maxBatches: 2 }), { traces: 50, turns: 0, more: false });
  const left = await sql.prepare("SELECT turn_id FROM group_agent_traces").all<{ turn_id: string }>();
  assert.deepEqual(left.map(r => r.turn_id), ["fresh"]);
});

test("#990 retention without the tables only logs, once per table", async () => {
  const logs: string[] = [];
  const result = await purgeTurnLogs(nodeSql(new DatabaseSync(":memory:")), NOW, { log: event => { logs.push(event); } });
  assert.deepEqual(result, { traces: 0, turns: 0, more: false });
  assert.deepEqual(logs, ["group_turn_purge_failed", "group_turn_purge_failed", "group_turn_purge"]);
});

test("the daily SEAL_CRON retains group_agent_traces and group_agent_turns permanently for evals", async () => {
  const raw = rawDb();
  const logger = new GroupTurnLogger({ sql: nodeSql(raw), salt: SALT });
  const now = Date.now();
  await logger.write(turnLog("old", [], { at: `${daysAgo(400, now)}T01:00:00.000Z` }));
  await logger.write(turnLog("new", [], { at: new Date(now).toISOString() }));
  const original = console.log;
  console.log = () => {};
  try {
    const waited: Promise<unknown>[] = [];
    await worker.scheduled({ cron: SEAL_CRON }, { DB: fakeD1(raw), GROUP_TURN_LOG: "on" } as never, { waitUntil: p => { waited.push(p); } });
    await Promise.all(waited);
  } finally {
    console.log = original;
  }
  const ids = (table: string) => (raw.prepare(`SELECT turn_id FROM ${table} ORDER BY turn_id`).all() as { turn_id: string }[]).map(r => r.turn_id);
  assert.deepEqual(ids("group_agent_traces"), ["new", "old"]);
  assert.deepEqual(ids("group_agent_turns"), ["new", "old"]);
});

/** A D1 that refuses a bound text over 100 KB in the trace insert, as D1 would if bound values counted toward its statement cap. */
function capsBoundText(sql: SqlDb): SqlDb {
  const wrap = (inner: SqlStatement, values: SqlValue[] = []): SqlStatement => ({
    bind: (...v) => wrap(inner.bind(...v), v),
    first: <T>() => inner.first<T>(),
    all: <T>() => inner.all<T>(),
    run: () => values.some(v => typeof v === "string" && Buffer.byteLength(v, "utf8") > 100_000)
      ? Promise.reject(new Error("D1_ERROR: string or blob too big: SQLITE_TOOBIG"))
      : inner.run(),
  });
  return { prepare: text => text.includes("group_agent_traces") ? wrap(sql.prepare(text)) : sql.prepare(text), batch: list => sql.batch(list) };
}

test("#990 a large trace D1 refuses is written once more under 96 KB, and the refusal is logged", async () => {
  const sql = db();
  const logs: { event: string; data: Record<string, unknown> }[] = [];
  const logger = new GroupTurnLogger({ sql: capsBoundText(sql), salt: SALT, log: (event, data) => { logs.push({ event, data }); } });
  await logger.write(turnLog("144", [{ provider: "p", id: "m", called: true, messages: [{ role: "toolResult", content: [{ type: "text", text: wide(60_000) }] }, reply(1, 1)] }]));
  const stored = (await traceRow(sql, "g-000000000001", "144"))!;
  assert.ok(stored, "the trace is stored after all");
  assert.equal(stored.truncated, 1);
  assert.ok(stored.bytes <= TRACE_RETRY_BYTES, `${stored.bytes} bytes`);
  assert.deepEqual(logs.map(l => l.event), ["group_turn_trace_shrunk"]);
  assert.match(String(logs[0]!.data.message), /SQLITE_TOOBIG/);
  assert.ok((logs[0]!.data.bytes as number) > 180_000, "the first attempt was the whole trace");
});

test("#1463 failure field: a generated answer that was not confirmed sent keeps status ok and records delivery_<code>", async () => {
  const cases: [string, "failed" | "uncertain", string | undefined, string][] = [
    ["1464", "failed", "NOT_CONNECTED", "delivery_not_connected"],
    ["1465", "uncertain", "TIMEOUT", "delivery_timeout"],
    ["1466", "failed", undefined, "delivery_unknown"],
  ];
  for (const [id, delivery, code, failure] of cases) {
    const h = harness([fauxAssistantMessage(fauxText("周五 20:00"))], { deliver: async input => { if (code) input.onResult?.({ delivery, code, attempts: 3, fallback: false }); return delivery; } });
    await h.ask(id);
    await h.settle();
    const [row] = await h.rows();
    assert.equal(row.status, "ok", "the model answered");
    assert.equal(row.delivery, delivery);
    assert.equal(row.failure, failure);
    const sentLog = h.logs.find(l => l.event === "group_delivery");
    assert.equal(sentLog?.data.delivery, delivery);
    if (code) assert.deepEqual([sentLog?.data.code, sentLog?.data.attempts], [code, 3]);
  }
  const thrown = harness([fauxAssistantMessage(fauxText("周五 20:00"))], { deliver: async () => { throw new Error("boom"); } });
  await thrown.ask("1467");
  await thrown.settle();
  const [row] = await thrown.rows();
  assert.deepEqual([row.status, row.delivery, row.failure], ["ok", "uncertain", "delivery_error"]);
});

test("groupLabel is deterministic per (groupId, salt) and never exposes raw groupId", async () => {
  const { groupLabel } = await import("../src/group-agent/group-label.js");
  const a = await groupLabel("123456", "s1");
  assert.match(a, /^g-[0-9a-f]{12}$/);
  assert.equal(a, await groupLabel("123456", "s1"));
  assert.notEqual(a, await groupLabel("123456", "s2"));
  assert.notEqual(a, await groupLabel("123457", "s1"));
});
