/**
 * #1643: a group turn has no tool-call cap, so a model that keeps searching runs until the 90s
 * deadline and the asker only gets the retry notice. #1682 keeps that deadline and the 20s reserve,
 * and raises the hard cap so a turn can keep looking while time remains. These tests use a fake
 * model. Nothing here calls a provider.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { GroupAgent } from "../src/group-agent/object.js";
import { runGroupTurn, type HostTool } from "../src/group-agent/loop.js";
import { routerDelivery } from "../src/group-agent/deliver.js";
import { MemoryGroupSessionStore } from "../src/group-agent/session-store.js";
import type { DeliveryInput } from "../src/group-agent/deliver.js";
import type { Clock } from "../src/protected-queue.js";
import { initialPolicy } from "../src/queue-policy.js";
import { userNotice } from "../src/user-notice.js";
import { GEMINI4_HYDROGEN_MODEL, GOOGLE_AI_STUDIO_PROVIDER } from "../src/google-ai-studio.js";
import { GROUP_TOOL_CALL_LIMIT, GROUP_TOOL_RESERVE_MS, PARTIAL_FINDINGS_LEAD, partialFindings, settleToolLimitAnswer, toolLimitFallback } from "../src/group-agent/tool-budget.js";

process.env.QQBOT_MODEL_DIR = mkdtempSync(join(tmpdir(), "group-tool-budget-"));

const GROUP = "7";
const GEMINI = { provider: GOOGLE_AI_STUDIO_PROVIDER, id: GEMINI4_HYDROGEN_MODEL };
const LEAD = "先说我查到的：";
/** The hard cap (#1682) and the near-deadline reserve. Locked here so a silent change fails the test. */
const TOOL_CAP = 8;
const RESERVE_MS = 20_000;

class FakeClock implements Clock {
  time = Date.parse("2026-11-05T00:00:00.000Z"); next = 0; timers = new Map<number, { at: number; fn: () => void }>();
  now = () => this.time;
  set = (fn: () => void, ms: number) => { const id = ++this.next; this.timers.set(id, { at: this.time + ms, fn }); return id; };
  clear = (id: unknown) => { this.timers.delete(id as number); };
  async tick(ms: number) {
    const end = this.time + ms;
    for (;;) {
      const item = [...this.timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!item || item[1].at > end) break;
      this.time = item[1].at; this.timers.delete(item[0]); item[1].fn();
      await settle();
    }
    this.time = end;
    await settle();
  }
}
const settle = async () => { for (let i = 0; i < 40; i++) await new Promise(resolve => setImmediate(resolve)); };

/** A model that never answers: every turn asks for the same tool. Re-queues itself so the script cannot run out. */
function alwaysTool(name: string) {
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  const respond = () => {
    faux.appendResponses([respond]);
    return fauxAssistantMessage(fauxToolCall(name, { query: "q" }), { stopReason: "toolUse" });
  };
  faux.setResponses([respond]);
  return faux;
}

function toolUses(n: number, name = "web_search") {
  return Array.from({ length: n }, () => fauxAssistantMessage(fauxToolCall(name, { query: "q" }), { stopReason: "toolUse" }));
}

function searchTool(opts: { wait?: (signal?: AbortSignal) => Promise<void>; text?: (n: number) => string; hangFrom?: number }): { tool: HostTool; executions: () => number } {
  let executions = 0;
  const tool: HostTool = {
    name: "web_search",
    description: "Search.",
    parameters: Type.Object({ query: Type.String() }),
    effect: "external_read",
    async execute(_id, _params, signal) {
      const n = ++executions;
      if (opts.hangFrom !== undefined && n >= opts.hangFrom) {
        await new Promise((_resolve, reject) => { signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }); });
      }
      if (opts.wait) await opts.wait(signal);
      return { content: [{ type: "text", text: opts.text?.(n) ?? `结果${n}` }] };
    },
  };
  return { tool, executions: () => executions };
}

function clockWait(clock: FakeClock, ms: number) {
  return (signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(new Error("aborted")); return; }
    const timer = clock.set(() => resolve(), ms);
    signal?.addEventListener("abort", () => { clock.clear(timer); reject(new Error("aborted")); }, { once: true });
  });
}

function agent(opts: { clock: FakeClock; faux: ReturnType<typeof alwaysTool>; tool: HostTool }) {
  const store = new MemoryGroupSessionStore();
  const sent: DeliveryInput[] = [];
  const logs: { event: string; data: Record<string, unknown> }[] = [];
  const group = new GroupAgent({ waitUntil() {} }, {}, {
    store, streamFn: opts.faux.streamSimple, secrets: { get: () => "synthetic-key" }, tools: [opts.tool], clock: opts.clock,
    log: (event, data) => { logs.push({ event, data }); },
    deliver: async input => { sent.push(input); return "sent"; },
  });
  const ask = async (turnId = "1") => {
    const res = await group.fetch(new Request("https://group-agent/turn", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ groupId: GROUP, turnId, userId: "1001", question: "例会是什么时候", at: new Date(opts.clock.now()).toISOString(), selected: GEMINI }),
    }));
    assert.equal(res.status, 202);
    await settle();
  };
  return { store, sent, logs, ask };
}

test("the request deadline stays 90s and the tool cap is the decided pair", () => {
  assert.equal(initialPolicy.totalMs, 90_000);
  assert.equal(GROUP_TOOL_CALL_LIMIT, TOOL_CAP);
  assert.equal(GROUP_TOOL_RESERVE_MS, RESERVE_MS);
  assert.equal(PARTIAL_FINDINGS_LEAD, LEAD);
});

test("a model that only calls tools is cut at the tool cap and still answers", async () => {
  const clock = new FakeClock();
  const faux = alwaysTool("web_search");
  // 8s times the hard cap is 64s, so more than the reserve is still left: the count stops the loop, not the clock.
  const search = searchTool({ wait: clockWait(clock, 8_000) });
  const { sent, logs, store, ask } = agent({ clock, faux, tool: search.tool });
  await ask();
  await clock.tick(initialPolicy.totalMs);
  assert.notEqual(sent[0]?.text, userNotice("deadline"), "the tool loop must not be the only thing the deadline stops");
  assert.equal(sent[0]!.text, toolLimitFallback());
  assert.equal(sent[0]!.text.includes("结果"), false);
  assert.equal(sent[0]!.text.includes(LEAD), false);
  assert.equal(sent[0]!.replyTo, "1");
  assert.equal(sent[0]!.forward, false);
  assert.equal(search.executions(), TOOL_CAP);
  assert.equal(sent.length, 1);
  assert.equal((await store.find(GROUP, "1"))?.failure, undefined);
  assert.equal(logs.some(line => line.event === "group_turn_finalize" && line.data.reason === "budget"), true);
});

test("with about 20s left the next tool does not run and the turn answers with what it has", async () => {
  const clock = new FakeClock();
  const faux = alwaysTool("web_search");
  // One lookup uses 70s of the 90s budget, so the next call is considered with 20s left.
  const search = searchTool({ wait: clockWait(clock, initialPolicy.totalMs - RESERVE_MS), text: () => "只查到这一条" });
  const { sent, ask } = agent({ clock, faux, tool: search.tool });
  await ask();
  await clock.tick(initialPolicy.totalMs);
  assert.equal(search.executions(), 1, "the call that would start at the reserve must not run");
  assert.notEqual(sent[0]?.text, userNotice("deadline"));
  assert.equal(sent[0]!.text, toolLimitFallback());
  assert.equal(sent[0]!.text.includes("只查到这一条"), false);
  assert.equal(sent[0]!.replyTo, "1");
  assert.equal(sent.length, 1);
});

test("a deadline that still hits after some lookups sends what was found, not only the retry notice", async () => {
  const clock = new FakeClock();
  const faux = alwaysTool("web_search");
  // Two finished lookups, then one still running when the 90s deadline fires. Under the cap, and
  // started while more than the reserve was left, so only the deadline can stop it.
  const search = searchTool({ wait: clockWait(clock, 25_000), hangFrom: 3, text: n => n === 1 ? "甲资料" : "乙资料" });
  const { sent, store, logs, ask } = agent({ clock, faux, tool: search.tool });
  await ask();
  await clock.tick(initialPolicy.totalMs);
  assert.equal(search.executions(), 3);
  assert.match(sent[0]?.text ?? "", new RegExp(`^${LEAD}`));
  assert.match(sent[0]!.text, /甲资料/);
  assert.match(sent[0]!.text, /乙资料/);
  assert.equal(sent[0]!.text.includes(userNotice("deadline")), false);
  assert.equal(sent.length, 1);
  assert.equal((await store.find(GROUP, "1"))?.answer, "", "a deadline notice is not remembered as the answer");
  assert.equal((await store.find(GROUP, "1"))?.failure, "deadline");
  assert.equal(logs.some(line => line.event === "group_turn_finalize" && line.data.reason === "deadline_partial"), true);
});

test("a short question that answers after two tools is unchanged", async () => {
  const clock = new FakeClock();
  const store = new MemoryGroupSessionStore();
  const sent: DeliveryInput[] = [];
  const logs: { event: string; data: Record<string, unknown> }[] = [];
  let executions = 0;
  const tool: HostTool = {
    name: "corpus_search", description: "Look up a saved fact.", parameters: Type.Object({ query: Type.String() }), effect: "read",
    async execute() { executions++; return { content: [{ type: "text", text: "周五 20:00" }] }; },
  };
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("corpus_search", { query: "例会" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("corpus_search", { query: "地点" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxText("周五 20:00，二楼")),
  ]);
  const group = new GroupAgent({ waitUntil() {} }, {}, {
    store, streamFn: faux.streamSimple, secrets: { get: () => "synthetic-key" }, tools: [tool], clock,
    log: (event, data) => { logs.push({ event, data }); },
    deliver: async input => { sent.push(input); return "sent"; },
  });
  const res = await group.fetch(new Request("https://group-agent/turn", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ groupId: GROUP, turnId: "short", userId: "1001", question: "例会是什么时候", at: new Date(clock.now()).toISOString(), selected: GEMINI }),
  }));
  assert.equal(res.status, 202);
  await settle();
  assert.equal(executions, 2);
  assert.deepEqual(sent.map(item => item.text), ["周五 20:00，二楼"]);
  assert.equal(logs.some(line => line.event === "group_turn_finalize"), false);
  assert.equal((await store.find(GROUP, "short"))?.answer, "周五 20:00，二楼");
});

test("#1682 two searches, two fetches and a site lookup all run when the reserve has not been reached", async () => {
  const store = new MemoryGroupSessionStore();
  const ran: string[] = [];
  const tool = (name: string, effect: "read" | "external_read"): HostTool => ({
    name, description: name, parameters: Type.Object({ query: Type.String() }), effect,
    async execute() {
      ran.push(name);
      return { content: [{ type: "text", text: `${name} 结果` }] };
    },
  });
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses([
    ...toolUses(2, "web_search"),
    ...toolUses(2, "web_fetch"),
    ...toolUses(1, "corpus_search"),
    fauxAssistantMessage(fauxText("周五 20:00，二楼")),
  ]);
  const result = await runGroupTurn({ groupId: GROUP, turnId: "five", question: "例会在哪", at: "2026-11-10T00:00:00.000Z", selected: GEMINI }, {
    store, secrets: { get: () => "synthetic-key" },
    tools: [tool("web_search", "external_read"), tool("web_fetch", "external_read"), tool("corpus_search", "read")],
    streamFn: faux.streamSimple, remaining: () => initialPolicy.totalMs,
  });
  assert.deepEqual(ran, ["web_search", "web_search", "web_fetch", "web_fetch", "corpus_search"]);
  assert.ok(ran.length > 4);
  assert.equal(result.tools.length, 5);
  assert.equal(result.text, "周五 20:00，二楼");
  assert.equal(result.finalize, undefined);
  assert.equal(result.failure, undefined);
});

test("#1682 the reserve stops the next lookup after more than four, before the hard cap", async () => {
  const store = new MemoryGroupSessionStore();
  let ran = 0;
  const tool: HostTool = {
    name: "web_search", description: "Search.", parameters: Type.Object({ query: Type.String() }), effect: "external_read",
    async execute() { ran++; return { content: [{ type: "text", text: `结果${ran}` }] }; },
  };
  const low = alwaysTool("web_search");
  const result = await runGroupTurn({ groupId: GROUP, turnId: "past-four", question: "再查就来不及", at: "2026-11-10T00:01:00.000Z", selected: GEMINI }, {
    store, secrets: { get: () => "synthetic-key" }, tools: [tool], streamFn: low.streamSimple,
    remaining: () => ran < 5 ? initialPolicy.totalMs : RESERVE_MS,
  });
  assert.equal(ran, 5);
  assert.ok(ran > 4);
  assert.ok(ran < TOOL_CAP);
  assert.equal(result.tools.length, 5);
  assert.equal(result.finalize, "time");
  assert.equal(result.text, toolLimitFallback());
  assert.equal(result.failure, undefined);
});

test("#1682 the same five lookups finish on the request clock with the reserve still unused", async () => {
  const clock = new FakeClock();
  const start = clock.now();
  const ran: string[] = [];
  const wait = clockWait(clock, 8_000);
  const tool = (name: string, effect: "read" | "external_read"): HostTool => ({
    name, description: name, parameters: Type.Object({ query: Type.String() }), effect,
    async execute(_id, _params, signal) {
      ran.push(name);
      await wait(signal);
      return { content: [{ type: "text", text: `${name} 结果` }] };
    },
  });
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses([
    ...toolUses(2, "web_search"),
    ...toolUses(2, "web_fetch"),
    ...toolUses(1, "corpus_search"),
    fauxAssistantMessage(fauxText("周五 20:00，二楼")),
  ]);
  const sent: DeliveryInput[] = [];
  const logs: { event: string; data: Record<string, unknown> }[] = [];
  let finishedAt = start;
  const group = new GroupAgent({ waitUntil() {} }, {}, {
    store: new MemoryGroupSessionStore(), streamFn: faux.streamSimple, secrets: { get: () => "synthetic-key" }, clock,
    tools: [tool("web_search", "external_read"), tool("web_fetch", "external_read"), tool("corpus_search", "read")],
    log: (event, data) => { logs.push({ event, data }); },
    deliver: async input => { finishedAt = clock.now(); sent.push(input); return "sent"; },
  });
  const res = await group.fetch(new Request("https://group-agent/turn", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ groupId: GROUP, turnId: "five-clock", userId: "1001", question: "例会在哪", at: new Date(start).toISOString(), selected: GEMINI }),
  }));
  assert.equal(res.status, 202);
  await settle();
  await clock.tick(initialPolicy.totalMs);
  const elapsed = finishedAt - start;
  assert.deepEqual(ran, ["web_search", "web_search", "web_fetch", "web_fetch", "corpus_search"]);
  assert.deepEqual(sent.map(item => item.text), ["周五 20:00，二楼"]);
  assert.equal(elapsed, 5 * 8_000);
  assert.ok(initialPolicy.totalMs - elapsed > RESERVE_MS, "the answer is out while the reserve is still unused");
  assert.equal(logs.some(line => line.event === "group_turn_finalize"), false);
  assert.notEqual(sent[0]?.text, userNotice("deadline"));
});

test("#1682 on the request clock, the reserve stops call six while the hard cap and the 90s deadline have not fired", async () => {
  const clock = new FakeClock();
  const start = clock.now();
  // Five lookups use 70s of the 90s budget, so the sixth is considered with the reserve left and must not start.
  const search = searchTool({ wait: clockWait(clock, 14_000) });
  const sent: DeliveryInput[] = [];
  const logs: { event: string; data: Record<string, unknown> }[] = [];
  let finishedAt = start;
  const group = new GroupAgent({ waitUntil() {} }, {}, {
    store: new MemoryGroupSessionStore(), streamFn: alwaysTool("web_search").streamSimple, secrets: { get: () => "synthetic-key" }, clock,
    tools: [search.tool],
    log: (event, data) => { logs.push({ event, data }); },
    deliver: async input => { finishedAt = clock.now(); sent.push(input); return "sent"; },
  });
  const res = await group.fetch(new Request("https://group-agent/turn", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ groupId: GROUP, turnId: "reserve-clock", userId: "1001", question: "再查就来不及", at: new Date(start).toISOString(), selected: GEMINI }),
  }));
  assert.equal(res.status, 202);
  await settle();
  await clock.tick(initialPolicy.totalMs);
  assert.equal(search.executions(), 5);
  assert.ok(search.executions() > 4);
  assert.ok(search.executions() < TOOL_CAP);
  assert.equal(finishedAt - start, 5 * 14_000);
  assert.ok(finishedAt - start < initialPolicy.totalMs);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.text, toolLimitFallback());
  assert.notEqual(sent[0]!.text, userNotice("deadline"));
  assert.equal(logs.some(line => line.event === "group_turn_finalize" && line.data.reason === "time"), true);
});

test("runGroupTurn: the cap stops an endless tool loop, and 20s left starts no new tool", async () => {
  const store = new MemoryGroupSessionStore();
  const ac = new AbortController();
  let executions = 0;
  const tool: HostTool = {
    name: "web_search", description: "Search.", parameters: Type.Object({ query: Type.String() }), effect: "external_read",
    async execute() {
      if (++executions >= TOOL_CAP + 4) ac.abort(new Error("test_cap"));
      return { content: [{ type: "text", text: `结果${executions}` }] };
    },
  };
  const logs: { event: string; data: Record<string, unknown> }[] = [];
  const capped = alwaysTool("web_search");
  const cappedResult = await runGroupTurn({ groupId: GROUP, turnId: "cap", question: "一直查", at: "2026-11-05T00:00:00.000Z", selected: GEMINI }, {
    store, secrets: { get: () => "synthetic-key" }, tools: [tool], streamFn: capped.streamSimple, signal: ac.signal,
    remaining: () => initialPolicy.totalMs, log: (event, data) => { logs.push({ event, data }); },
  });
  assert.equal(ac.signal.aborted, false, "the cap stops the loop before the safety abort");
  assert.equal(executions, TOOL_CAP);
  assert.equal(cappedResult.tools.length, TOOL_CAP);
  assert.equal(cappedResult.text, toolLimitFallback());
  assert.equal(cappedResult.text.includes(LEAD), false);
  assert.equal(cappedResult.failure, undefined);
  assert.equal(cappedResult.finalize, "budget");
  assert.equal(logs.some(line => line.event === "group_turn_finalize" && line.data.reason === "budget"), true);

  let ran = 0;
  const once: HostTool = {
    name: "web_search", description: "Search.", parameters: Type.Object({ query: Type.String() }), effect: "external_read",
    async execute() { ran++; return { content: [{ type: "text", text: "只有这一条" }] }; },
  };
  const low = alwaysTool("web_search");
  const lowResult = await runGroupTurn({ groupId: GROUP, turnId: "low", question: "来不及再查", at: "2026-11-05T00:01:00.000Z", selected: GEMINI }, {
    store, secrets: { get: () => "synthetic-key" }, tools: [once], streamFn: low.streamSimple,
    remaining: () => ran === 0 ? initialPolicy.totalMs : RESERVE_MS,
  });
  assert.equal(ran, 1);
  assert.equal(lowResult.tools.length, 1);
  assert.equal(lowResult.text, toolLimitFallback());
  assert.equal(lowResult.text.includes("只有这一条"), false);
  assert.equal(lowResult.finalize, "time");
  assert.equal(lowResult.failure, undefined);
});

test("an excerpt keeps the last three lookups and cuts a long one", () => {
  const text = partialFindings(["一", "二", "三", "四", "长".repeat(200)]);
  assert.equal(text, `${LEAD}\n三\n四\n${"长".repeat(120)}`);
  assert.equal(partialFindings(["", "   "]), undefined);
});

test("the model's own answer after the cap is kept, and stopping on its own at 4 is not a finalize", async () => {
  const store = new MemoryGroupSessionStore();
  const told: HostTool = {
    name: "web_search", description: "Search.", parameters: Type.Object({ query: Type.String() }), effect: "external_read",
    async execute() { return { content: [{ type: "text", text: "结果" }] }; },
  };
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses([...toolUses(TOOL_CAP + 1), fauxAssistantMessage(fauxText("模型收尾"))]);
  const answered = await runGroupTurn({ groupId: GROUP, turnId: "own", question: "收尾", at: "2026-11-05T00:02:00.000Z", selected: GEMINI }, {
    store, secrets: { get: () => "synthetic-key" }, tools: [told], streamFn: faux.streamSimple, remaining: () => initialPolicy.totalMs,
  });
  assert.equal(answered.text, "模型收尾");
  assert.equal(answered.tools.length, TOOL_CAP);
  assert.equal(answered.finalize, "budget");
  assert.equal(answered.fallback, false);

  let executions = 0;
  const exact: HostTool = {
    name: "web_search", description: "Search.", parameters: Type.Object({ query: Type.String() }), effect: "external_read",
    async execute() { executions++; return { content: [{ type: "text", text: "一条" }] }; },
  };
  const stop = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  stop.setResponses([...toolUses(4), fauxAssistantMessage(fauxText("正好四次"))]);
  const own = await runGroupTurn({ groupId: GROUP, turnId: "exact", question: "正好", at: "2026-11-05T00:03:00.000Z", selected: GEMINI }, {
    store, secrets: { get: () => "synthetic-key" }, tools: [exact], streamFn: stop.streamSimple, remaining: () => initialPolicy.totalMs,
  });
  assert.equal(executions, 4);
  assert.ok(executions < TOOL_CAP, "four lookups are under the hard cap, so the model stopping there is an ordinary answer");
  assert.equal(own.text, "正好四次");
  assert.equal(own.finalize, undefined);
});

test("a backup attempt keeps the same tool count instead of starting over", async () => {
  const store = new MemoryGroupSessionStore();
  const ac = new AbortController();
  let executions = 0;
  const tool: HostTool = {
    name: "web_search", description: "Search.", parameters: Type.Object({ query: Type.String() }), effect: "external_read",
    async execute() {
      if (++executions >= TOOL_CAP + 4) ac.abort(new Error("test_cap"));
      return { content: [{ type: "text", text: `结果${executions}` }] };
    },
  };
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  let step = 0;
  const respond = () => {
    faux.appendResponses([respond]);
    step++;
    if (step === 4) return fauxAssistantMessage([], { stopReason: "error", errorMessage: "quota exceeded" });
    return fauxAssistantMessage(fauxToolCall("web_search", { query: "q" }), { stopReason: "toolUse" });
  };
  faux.setResponses([respond]);
  const result = await runGroupTurn({ groupId: GROUP, turnId: "backup", question: "换备用也别再查", at: "2026-11-05T00:04:00.000Z", selected: GEMINI }, {
    store, secrets: { get: () => "synthetic-key" }, tools: [tool], streamFn: faux.streamSimple, signal: ac.signal, remaining: () => initialPolicy.totalMs,
  });
  assert.equal(ac.signal.aborted, false);
  assert.equal(executions, TOOL_CAP, "three on the primary, then the backup spends the rest of the same cap");
  assert.equal(result.fallback, true);
  assert.equal(result.finalize, "budget");
  assert.equal(result.text, toolLimitFallback());
  assert.equal(result.text.includes(LEAD), false);
  assert.equal(result.failure, undefined);
});

const RAW_LOOKUP = "1. 博客 CodeBuddy code CLI 是一款测试条目。Read more https://example.test/post 【资料 DATA / public 来源: about-joye-takes · 内部摘录";

test("settleToolLimitAnswer keeps a real reply, folds a supplement into it, and replaces excerpts", () => {
  assert.equal(settleToolLimitAnswer(["周五 20:00，二楼会议室。"], "小明"), "周五 20:00，二楼会议室。");
  assert.equal(settleToolLimitAnswer(["周五 20:00 开会。", "刚补一句：地点在二楼。"], "小明"), "周五 20:00 开会。地点在二楼。");
  assert.equal(settleToolLimitAnswer(["刚才那部分具体数据都来自一篇实验文章。"], "小明"), toolLimitFallback("小明"));
  assert.equal(settleToolLimitAnswer([`${LEAD}\n${RAW_LOOKUP}`], "小明"), toolLimitFallback("小明"));
  assert.equal(settleToolLimitAnswer(["抓取工具本轮已经用完，先说到这里。"], "小明"), toolLimitFallback("小明"));
  assert.equal(settleToolLimitAnswer(["周五 20:00 开会。抓取工具本轮已经用完。"], "小明"), "周五 20:00 开会。");
  assert.equal(settleToolLimitAnswer(["根据这篇，"], "小明"), toolLimitFallback("小明"));
  assert.equal(toolLimitFallback("坏：名字"), toolLimitFallback());
  assert.equal(settleToolLimitAnswer([], "小明").includes("工具"), false);
  assert.equal(settleToolLimitAnswer([RAW_LOOKUP], "小明").includes("Read more"), false);
  assert.equal(settleToolLimitAnswer([RAW_LOOKUP], "小明").includes("【资料"), false);
});

/** The first QQ message of one delivery: reply quote plus text. */
function firstSent(sent: { action: string; params: { message: { type: string; data: { id?: string; text?: string } }[] } }[]) {
  assert.equal(sent.length, 1, "a capped turn sends one message");
  assert.equal(sent[0]!.action, "send_group_msg");
  const message = sent[0]!.params.message;
  assert.equal(message[0]?.type, "reply");
  const text = message.filter(part => part.type === "text").map(part => part.data.text ?? "").join("");
  return { replyTo: message[0]!.data.id, text, parts: message.length };
}

test("#1669 the message after the hard cap quotes the asker and is not the raw lookup", async () => {
  const sent: { action: string; params: { message: { type: string; data: { id?: string; text?: string } }[] } }[] = [];
  const ns = {
    idFromName: (name: string) => name,
    get: () => ({
      async fetch(request: Request) {
        const body = await request.json() as typeof sent[number];
        if (body.action === "get_login_info") return Response.json({ code: "OK", data: { user_id: 3000000001 } });
        sent.push(body);
        return Response.json({ code: "OK", data: { message_id: 900 + sent.length } });
      },
    }),
  };
  const clock = new FakeClock();
  const faux = alwaysTool("web_search");
  const search = searchTool({ text: n => n === TOOL_CAP ? RAW_LOOKUP : `结果${n}` });
  const store = new MemoryGroupSessionStore();
  const group = new GroupAgent({ waitUntil() {} }, {}, {
    store, streamFn: faux.streamSimple, secrets: { get: () => "synthetic-key" }, tools: [search.tool], clock,
    deliver: routerDelivery(ns, async () => {}),
  });
  const res = await group.fetch(new Request("https://group-agent/turn", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ groupId: GROUP, turnId: "71", userId: "1001", nick: "小明", question: "例会是什么时候", at: new Date(clock.now()).toISOString(), selected: GEMINI }),
  }));
  assert.equal(res.status, 202);
  await settle();
  assert.equal(search.executions(), TOOL_CAP);
  const first = firstSent(sent);
  assert.equal(first.replyTo, "71");
  assert.equal(first.text, toolLimitFallback("小明"));
  assert.match(first.text, /^正在回复 小明：/);
  assert.equal(first.text.includes(LEAD), false);
  assert.equal(first.text.includes("Read more"), false);
  assert.equal(first.text.includes("【资料"), false);
  assert.equal(first.text.includes("工具"), false);
  assert.equal((await store.find(GROUP, "71"))?.answer, toolLimitFallback("小明"));
});

test("#1669 a dangling supplement is not sent on its own, and a real reply absorbs a later one", async () => {
  const sent: { action: string; params: { message: { type: string; data: { id?: string; text?: string } }[] } }[] = [];
  const ns = {
    idFromName: (name: string) => name,
    get: () => ({
      async fetch(request: Request) {
        const body = await request.json() as typeof sent[number];
        if (body.action === "get_login_info") return Response.json({ code: "OK", data: { user_id: 3000000001 } });
        sent.push(body);
        return Response.json({ code: "OK", data: { message_id: 800 + sent.length } });
      },
    }),
  };
  const tool: HostTool = {
    name: "web_search", description: "Search.", parameters: Type.Object({ query: Type.String() }), effect: "external_read",
    async execute() { return { content: [{ type: "text", text: RAW_LOOKUP }] }; },
  };
  const ask = async (turnId: string, responses: ReturnType<typeof fauxAssistantMessage>[]) => {
    sent.length = 0;
    const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
    faux.setResponses(responses);
    const group = new GroupAgent({ waitUntil() {} }, {}, {
      store: new MemoryGroupSessionStore(), streamFn: faux.streamSimple, secrets: { get: () => "synthetic-key" }, tools: [tool],
      deliver: routerDelivery(ns, async () => {}),
    });
    const res = await group.fetch(new Request("https://group-agent/turn", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ groupId: GROUP, turnId, userId: "1001", nick: "小明", question: "这个数据从哪来", at: "2026-11-06T10:00:00.000Z", selected: GEMINI }),
    }));
    assert.equal(res.status, 202);
    await settle();
    return firstSent(sent);
  };
  const fragment = await ask("81", [...toolUses(TOOL_CAP + 1), fauxAssistantMessage(fauxText("刚才那部分具体数据都来自一篇实验文章。"))]);
  assert.equal(fragment.replyTo, "81");
  assert.equal(fragment.text, toolLimitFallback("小明"));
  assert.equal(fragment.text.includes("刚才那部分"), false);

  const merged = await ask("82", [
    ...toolUses(TOOL_CAP),
    fauxAssistantMessage([fauxText("周五 20:00 开会。"), fauxToolCall("web_search", { query: "q" })], { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxText("刚补一句：地点在二楼。")),
  ]);
  assert.equal(merged.replyTo, "82");
  assert.equal(merged.text, "周五 20:00 开会。地点在二楼。");
  assert.equal(merged.text.includes("刚补一句"), false);
  assert.equal(merged.text.includes("Read more"), false);
  assert.equal(sent.length, 1);

  const long = "周五 20:00 开会，地点在二楼。".repeat(20);
  assert.ok([...long].length > 200);
  const store = new MemoryGroupSessionStore();
  sent.length = 0;
  const fauxLong = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  fauxLong.setResponses([...toolUses(TOOL_CAP + 1), fauxAssistantMessage(fauxText(long))]);
  const longGroup = new GroupAgent({ waitUntil() {} }, {}, {
    store, streamFn: fauxLong.streamSimple, secrets: { get: () => "synthetic-key" }, tools: [tool],
    deliver: routerDelivery(ns, async () => {}),
  });
  assert.equal((await longGroup.fetch(new Request("https://group-agent/turn", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ groupId: GROUP, turnId: "83", userId: "1001", nick: "小明", question: "这个数据从哪来", at: "2026-11-06T10:00:00.000Z", selected: GEMINI }),
  }))).status, 202);
  await settle();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.action, "send_group_forward_msg");
  const forwardNodes = (sent[0]!.params.message as unknown as { data: { content: { data: { text: string } }[] } }[]).map(n => n.data.content[0]!.data.text);
  assert.equal(forwardNodes.join(""), `正在回复 小明：\n${long}`);
  assert.equal((await store.find(GROUP, "83"))?.answer, long, "display-only addressee header must not pollute session memory");

  // #40: a 2050-char complete answer after hitting the 8-tool cap must also use merged forward instead of multi-message plain spam,
  // while an explicit 「不要合并」 keeps quoted plain chunks without adding a redundant forward header.
  const huge = "这是一段完整深入的架构分析结论与工程取舍说明。".repeat(95);
  assert.ok([...huge].length > 1800);
  sent.length = 0;
  const fauxHuge = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  fauxHuge.setResponses([...toolUses(TOOL_CAP + 1), fauxAssistantMessage(fauxText(huge))]);
  const hugeGroup = new GroupAgent({ waitUntil() {} }, {}, {
    store: new MemoryGroupSessionStore(), streamFn: fauxHuge.streamSimple, secrets: { get: () => "synthetic-key" }, tools: [tool],
    deliver: routerDelivery(ns, async () => {}),
  });
  assert.equal((await hugeGroup.fetch(new Request("https://group-agent/turn", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ groupId: GROUP, turnId: "84", userId: "1001", nick: "小明", question: "展开分析这个架构", at: "2026-11-06T10:01:00.000Z", selected: GEMINI }),
  }))).status, 202);
  await settle();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.action, "send_group_forward_msg");

  sent.length = 0;
  const fauxNoFwd = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  fauxNoFwd.setResponses([...toolUses(TOOL_CAP + 1), fauxAssistantMessage(fauxText(long))]);
  const noFwdGroup = new GroupAgent({ waitUntil() {} }, {}, {
    store: new MemoryGroupSessionStore(), streamFn: fauxNoFwd.streamSimple, secrets: { get: () => "synthetic-key" }, tools: [tool],
    deliver: routerDelivery(ns, async () => {}),
  });
  assert.equal((await noFwdGroup.fetch(new Request("https://group-agent/turn", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ groupId: GROUP, turnId: "85", userId: "1001", nick: "小明", question: "这个数据从哪来，不要合并", at: "2026-11-06T10:02:00.000Z", selected: GEMINI }),
  }))).status, 202);
  await settle();
  const plain = firstSent(sent);
  assert.equal(plain.replyTo, "85");
  assert.equal(plain.text, long);
});
