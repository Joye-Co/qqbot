/**
 * #1146: a reasoning model (hydrogen) that does not stream may take longer than 20 s to its first output.
 * The no-progress watch gives each turn a first-output allowance (policy.firstProgressMs / the catalog's
 * firstProgressMs) and, once the model has produced something, the 20 s idle limit. Synthetic models on
 * a fake clock; nothing here calls a provider.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Type } from "typebox";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { GroupAgent } from "../src/group-agent/object.js";
import { MemoryGroupSessionStore } from "../src/group-agent/session-store.js";
import type { HostTool } from "../src/group-agent/loop.js";
import type { DeliveryInput } from "../src/group-agent/deliver.js";
import type { Delivery } from "../src/group-agent/session-store.js";
import { ProgressWatch, type Clock } from "../src/protected-queue.js";
import { uncertainOperationNotice, userNotice } from "../src/user-notice.js";
import { GROUP_API_MODELS, firstProgressMsOf } from "../src/group-agent/catalog.js";
import { fallbackFloorMs, firstProgressMsFor, initialPolicy } from "../src/queue-policy.js";

const GROUP = "7";
const HYDROGEN = { provider: "google-ai-studio", id: "gemini-4-hydrogen" };
const DS41 = { provider: "deepseek-official", id: "deepseek-flash" };

class FakeClock implements Clock {
  time = Date.parse("2026-10-19T03:00:00.000Z"); next = 0; timers = new Map<number, { at: number; fn: () => void }>();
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
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

/** One model call: what it returns, how long before its first output, the gap between later outputs, and whether it goes silent after N outputs. */
interface Step { message: AssistantMessage; first?: number; gap?: number; stallAfter?: number }
const CONTENT = new Set(["text_delta", "thinking_delta", "toolcall_delta", "toolcall_end"]);
const LONG = "活动定在周五晚上八点，地点在二楼会议室，请提前十分钟到场签到，迟到的同学请从后门进入，不要打扰已经开始的环节。";

/** The fake clock, not wall time, paces the events; an abort ends the stream like a real provider's. */
function paced(clock: Clock, steps: Step[]) {
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses(steps.map(step => step.message));
  const starts: number[] = [];
  const streamFn = ((model, context, options) => {
    const step = steps[starts.length] ?? { message: fauxAssistantMessage(fauxText("")) };
    starts.push(clock.now());
    const inner = faux.streamSimple(model, context, options);
    const outer = createAssistantMessageEventStream();
    const wait = (ms: number) => new Promise<boolean>(resolve => {
      if (options?.signal?.aborted) return resolve(false);
      const timer = ms === Infinity ? undefined : clock.set(() => resolve(true), ms);
      options?.signal?.addEventListener("abort", () => { if (timer !== undefined) clock.clear(timer); resolve(false); }, { once: true });
    });
    void (async () => {
      let seen = 0;
      let partial: AssistantMessage | undefined;
      const aborted = () => outer.push({ type: "error", reason: "aborted", error: { ...(partial ?? step.message), stopReason: "aborted", errorMessage: "aborted" } });
      for await (const event of inner) {
        if ("partial" in event) partial = event.partial;
        if (CONTENT.has(event.type)) {
          const stalled = step.stallAfter !== undefined && seen >= step.stallAfter;
          const ms = stalled ? Infinity : seen === 0 ? step.first ?? 0 : step.gap ?? 0;
          seen++;
          if (ms && !await wait(ms)) return aborted();
        }
        outer.push(event);
      }
    })();
    return outer;
  }) as typeof faux.streamSimple;
  return { streamFn, starts };
}

const readTool = (): HostTool => ({
  name: "corpus_search", description: "Look something up.", parameters: Type.Object({ query: Type.String() }), effect: "read",
  async execute() { return { content: [{ type: "text", text: "资料" }] }; },
});
const writeTool = (name: string): HostTool => ({
  name, description: "Write.", parameters: Type.Object({ text: Type.String() }), effect: "write",
  async execute() { return { content: [{ type: "text", text: "ok" }] }; },
});

function setup(steps: Step[], options: { tools?: HostTool[]; deliver?: "absent" | "throw" | Delivery; selected?: { provider: string; id: string }; admin?: boolean } = {}) {
  const clock = new FakeClock();
  const store = new MemoryGroupSessionStore();
  const sent: DeliveryInput[] = [];
  const logs: { event: string; data: Record<string, unknown> }[] = [];
  const pending: Promise<unknown>[] = [];
  const model = paced(clock, steps);
  const deliver = options.deliver === "absent" ? undefined
    : async (input: DeliveryInput) => { sent.push(input); if (options.deliver === "throw") throw new Error("router unreachable"); return options.deliver ?? "sent"; };
  const agent = new GroupAgent({ waitUntil: p => { pending.push(p); } }, {}, {
    store, streamFn: model.streamFn, secrets: { get: () => "synthetic-key" }, tools: options.tools ?? [], clock,
    log: (event, data) => { logs.push({ event, data }); }, ...(deliver ? { deliver } : {}),
    ...(options.admin ? { promptState: async () => ({ corrections: "", entertainment: {}, policy: { admins: [1001], groups: [Number(GROUP)] } }) } : {}),
  });
  const ask = async (turnId = "1", userId = "1001") => {
    const res = await agent.fetch(new Request("https://group-agent/turn", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ groupId: GROUP, turnId, userId, question: "活动几点", at: new Date(clock.now()).toISOString(), selected: options.selected ?? HYDROGEN }),
    }));
    assert.equal(res.status, 202);
    await settle();
  };
  return { clock, store, sent, logs, ask, starts: model.starts };
}

const answer = (text = LONG) => fauxAssistantMessage(fauxText(text));
const silent = (): Step => ({ message: answer("迟到的回答"), first: Infinity });
const result = (logs: { event: string; data: Record<string, unknown> }[]) => logs.find(line => line.event === "group_turn_result")?.data;

test("first output at 30 s: the reasoning model answers on its own turn, no backup", async () => {
  const { clock, sent, logs, ask, starts } = setup([{ message: answer(), first: 30_000, gap: 100 }]);
  await ask();
  await clock.tick(29_000);
  assert.deepEqual(sent, [], "still thinking at 29 s");
  await clock.tick(5_000);
  assert.deepEqual(sent.map(s => s.text), [LONG]);
  assert.equal(starts.length, 1, "the backup was not started");
  assert.equal(result(logs)?.failure, undefined);
});

test("first output at 50 s: still aborted after the first-output allowance, and the group is told once", async () => {
  // The backup is silent too, so the only thing that can reach the group is the notice.
  const { clock, sent, logs, ask, starts } = setup([{ message: answer(), first: 50_000 }, silent()]);
  await ask();
  await clock.tick(44_000);
  assert.equal(starts.length, 1, "hydrogen is still inside its 45 s allowance");
  await clock.tick(2_000);
  assert.equal(starts.length, 2, "aborted after 45 s, the backup starts");
  await clock.tick(250_000);
  assert.deepEqual(sent.map(s => [s.replyTo, s.text]), [["1", userNotice("service")]], "one notice, and no deadline notice after it");
  assert.deepEqual(logs.filter(l => l.event === "group_notice").map(l => l.data), [{ code: "no_progress", delivery: "sent" }]);
  assert.equal(result(logs)?.failure, "no_progress");
});

test("output then 20 s of silence: aborted as no_progress", async () => {
  const { clock, sent, ask, starts } = setup([{ message: answer(), first: 5_000, gap: 100, stallAfter: 2 }, silent()]);
  await ask();
  await clock.tick(5_000 + 19_000);
  assert.equal(starts.length, 1, "19 s of silence is tolerated");
  await clock.tick(2_000);
  assert.equal(starts.length, 2, "20 s after the last output the attempt is cut");
  await clock.tick(70_000);
  assert.deepEqual(sent.map(s => s.text), [userNotice("service")]);
});

test("tool call, then a slow first output of the next turn: 30 s answers, 50 s aborts", async () => {
  const call = (): Step => ({ message: fauxAssistantMessage([fauxToolCall("corpus_search", { query: "x" })], { stopReason: "toolUse" }), first: 2_000 });
  const ok = setup([call(), { message: answer(), first: 30_000, gap: 100 }], { tools: [readTool()] });
  await ok.ask();
  await ok.clock.tick(40_000);
  assert.deepEqual(ok.sent.map(s => s.text), [LONG]);
  assert.equal(ok.starts.length, 2, "one call for the tool, one for the answer; no backup");

  const slow = setup([call(), { message: answer(), first: 50_000 }, silent()], { tools: [readTool()] });
  await slow.ask();
  await slow.clock.tick(2_000 + 44_000);
  assert.equal(slow.starts.length, 2, "the second turn gets the same first-output allowance, not 20 s");
  await slow.clock.tick(2_000);
  assert.equal(slow.starts.length, 3, "cut after 45 s of the second turn");
  await slow.clock.tick(40_000);
  assert.deepEqual(slow.sent.map(s => s.text), [userNotice("service")]);
});

test("no_progress with a write tool already run: one uncertain-operation notice, no replay", async () => {
  const call: Step = { message: fauxAssistantMessage([fauxToolCall("submit_interview", { text: "x" })], { stopReason: "toolUse" }), first: 1_000 };
  const turn = setup([call, { message: answer(), first: Infinity }, silent()], { tools: [writeTool("submit_interview")] });
  await turn.ask();
  await turn.clock.tick(80_000);
  assert.deepEqual(turn.sent.map(s => s.text), [uncertainOperationNotice("no_progress", "write")]);
  assert.equal(turn.starts.length, 2, "the backup never ran after a write");
});

test("send_group_message already started: only the send_uncertain notice, nothing resent", async () => {
  const send: HostTool = { ...writeTool("send_group_message") };
  const call: Step = { message: fauxAssistantMessage([fauxToolCall("send_group_message", { text: "公告" })], { stopReason: "toolUse" }), first: 1_000 };
  const { clock, sent, starts, ask } = setup([call, { message: answer(), first: Infinity }, silent()], { tools: [send], admin: true });
  await ask();
  await clock.tick(80_000);
  assert.deepEqual(sent.map(s => s.text), [userNotice("send_uncertain")]);
  assert.equal(starts.length, 2, "no backup after a started send");
});

test("a failed or missing notice delivery is logged, never swallowed", async () => {
  const thrown = setup([silent(), silent()], { deliver: "throw" });
  await thrown.ask();
  await thrown.clock.tick(90_000);
  assert.equal(thrown.sent.length, 1, "tried once, not retried");
  assert.deepEqual(thrown.logs.filter(l => l.event === "group_notice_failed").map(l => l.data), [{ code: "no_progress", reason: "deliver_threw" }]);

  const failed = setup([silent(), silent()], { deliver: "failed" });
  await failed.ask();
  await failed.clock.tick(90_000);
  assert.equal(failed.logs.filter(l => l.event === "group_notice_failed").length, 1);

  const absent = setup([silent(), silent()], { deliver: "absent" });
  await absent.ask();
  await absent.clock.tick(90_000);
  assert.deepEqual(absent.logs.filter(l => l.event === "group_notice_failed").map(l => l.data), [{ code: "no_progress", reason: "no_deliver" }]);
});

test("policy: hydrogen waits 45 s for its first output, the others 20 s, and the allowance leaves the backup its floor", () => {
  assert.equal(initialPolicy.progressMs, 20_000);
  const gemini = GROUP_API_MODELS.find(m => m.id === HYDROGEN.id)!;
  const ds = GROUP_API_MODELS.find(m => m.id === DS41.id)!;
  assert.equal(gemini.firstProgressMs, 45_000);
  assert.equal(ds.firstProgressMs, 20_000);
  // brain.ts looks the allowance up by name; a model without a catalog entry keeps the idle limit.
  assert.equal(firstProgressMsOf(HYDROGEN), 45_000);
  assert.equal(firstProgressMsOf({ provider: "openai", id: "other" }), undefined);
  assert.equal(firstProgressMsFor(initialPolicy, firstProgressMsOf({ provider: "openai", id: "other" })), 20_000);
  for (const model of GROUP_API_MODELS) {
    const ms = firstProgressMsFor(initialPolicy, model.firstProgressMs);
    assert.ok(ms <= initialPolicy.totalMs - fallbackFloorMs(initialPolicy), `${model.id}: ${ms}`);
    assert.ok(ms >= initialPolicy.progressMs);
  }
  // A short budget clamps the allowance to totalMs - floor, but never below the idle limit.
  const short = { ...initialPolicy, totalMs: 40_000 };
  assert.equal(firstProgressMsFor(short, 45_000), 30_000);
  assert.equal(firstProgressMsFor({ ...initialPolicy, totalMs: 20_000 }, 45_000), 20_000);
});

test("ProgressWatch: first allowance until the first output, then the idle limit, re-armed on every turn", () => {
  const clock = new FakeClock();
  let fired = 0;
  const watch = new ProgressWatch(clock, { firstMs: 45_000, idleMs: 20_000 }, () => { fired++; });
  const delta = { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x" } };
  watch.event({ type: "turn_start" });
  clock.time += 44_000; for (const t of [...clock.timers.values()]) assert.equal(t.at - Date.parse("2026-10-19T03:00:00.000Z"), 45_000);
  watch.event(delta);
  assert.deepEqual([...clock.timers.values()].map(t => t.at - clock.time), [20_000]);
  watch.event({ type: "message_end", message: { role: "assistant" } });
  assert.equal(clock.timers.size, 0, "no timer while a tool runs");
  watch.event({ type: "turn_start" });
  assert.deepEqual([...clock.timers.values()].map(t => t.at - clock.time), [45_000], "the next turn starts with the first allowance again");
  assert.equal(fired, 0);
});
