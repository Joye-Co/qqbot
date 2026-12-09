/**
 * #885: the group Durable Object queues @ turns like the bot's protected queue (queue-fallback.ts):
 * one active turn, 3 waiting (1 per asker), 30 s wait, 90 s budget, 20 s no-progress (hydrogen's first output: 45 s), 300 s hard release.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Type } from "typebox";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { GroupAgent } from "../src/group-agent/object.js";
import { MemoryGroupSessionStore } from "../src/group-agent/session-store.js";
import type { HostTool } from "../src/group-agent/loop.js";
import type { DeliveryInput } from "../src/group-agent/deliver.js";
import type { Clock } from "../src/protected-queue.js";
import { queueNotice, uncertainOperationNotice, userNotice } from "../src/user-notice.js";

const GROUP = "7";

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

const secrets = { get: () => "synthetic-key" };

/** A model step that never answers; it ends only when the request is aborted. */
const hang = (_context: unknown, options?: { signal?: AbortSignal }) => new Promise<ReturnType<typeof fauxAssistantMessage>>(resolve => {
  options?.signal?.addEventListener("abort", () => resolve(fauxAssistantMessage(fauxText("迟到的回答"))), { once: true });
});

function slowTool(name: string, effect: HostTool["effect"], honorsAbort = true): HostTool {
  return {
    name,
    description: "Look something up.",
    parameters: Type.Object({ query: Type.String() }),
    effect,
    execute: (_id, _params, signal) => new Promise((resolve, reject) => {
      if (honorsAbort) signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }),
  };
}

function setup(responses: Parameters<ReturnType<typeof createFauxCore>["setResponses"]>[0], tools: HostTool[] = []) {
  const clock = new FakeClock();
  const store = new MemoryGroupSessionStore();
  const sent: DeliveryInput[] = [];
  const pending: Promise<unknown>[] = [];
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses(responses);
  const agent = new GroupAgent({ waitUntil: p => { pending.push(p); } }, {}, {
    store, streamFn: faux.streamSimple, secrets, tools, clock,
    deliver: async input => { sent.push(input); return "sent"; },
  });
  const ask = async (turnId: string, userId: string, question = `问题${turnId}`) => {
    const res = await agent.fetch(new Request("https://group-agent/turn", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ groupId: GROUP, turnId, userId, question, at: new Date(clock.now()).toISOString(), selected: { provider: "google-ai-studio", id: "gemini-4-hydrogen" } }),
    }));
    assert.equal(res.status, 202);
    await settle();
  };
  return { clock, store, sent, pending, faux, ask };
}

test("group queue: a full queue and a second waiting question from the same asker get the bot's notices", async () => {
  const { clock, store, sent, ask } = setup([hang, fauxAssistantMessage(fauxText("答2")), fauxAssistantMessage(fauxText("答3")), fauxAssistantMessage(fauxText("答4"))]);
  await ask("1", "1001");
  await ask("2", "1002");
  await ask("3", "1002");
  await ask("4", "1003");
  await ask("5", "1004");
  await ask("6", "1005");
  assert.deepEqual(sent.map(s => [s.replyTo, s.text]), [
    ["3", queueNotice("user_waiting")],
    ["6", queueNotice("full")],
  ]);
  assert.equal((await store.find(GROUP, "3"))?.phase, "done");
  assert.equal((await store.find(GROUP, "3"))?.answer, "", "a notice is not remembered as an answer");
  assert.equal((await store.find(GROUP, "6"))?.failure, "queue_full");
  // Let the waiters expire so nothing is left behind.
  await clock.tick(300_000);
});

test("group queue: a question that waited 30 s is not run and gets the expiry notice", async () => {
  const { clock, store, sent, ask } = setup([
    fauxAssistantMessage([fauxToolCall("corpus_search", { query: "x" })], { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxText("不该出现")),
  ], [slowTool("corpus_search", "read")]);
  await ask("1", "1001");
  await ask("2", "1002");
  await clock.tick(30_000);
  assert.deepEqual(sent.map(s => [s.replyTo, s.text]), [["2", queueNotice("expired", 30_000)]]);
  assert.equal((await store.find(GROUP, "2"))?.failure, "queue_wait");
  await clock.tick(300_000);
  assert.equal(sent.some(s => s.text === "不该出现"), false);
});

test("group queue: a silent primary is cut after its first-output allowance (hydrogen: 45 s, #1146) and the backup answers", async () => {
  const { clock, sent, ask } = setup([hang, fauxAssistantMessage(fauxText("备用的回答"))]);
  await ask("1", "1001");
  await clock.tick(44_000);
  assert.deepEqual(sent, []);
  await clock.tick(1_000);
  assert.deepEqual(sent.map(s => s.replyTo), ["1"]);
  assert.match(sent[0]!.text, /^备用的回答\n\n（本次由备用 .+ 回答）$/);
});

test("group queue: a hung tool hits the 90 s budget, the asker is told once, and the next question runs", async () => {
  const { clock, store, sent, ask } = setup([
    fauxAssistantMessage([fauxToolCall("corpus_search", { query: "x" })], { stopReason: "toolUse" }),
    // The aborted turn may still make one more model call; it is never sent.
    fauxAssistantMessage(fauxText("下一个回答")),
    fauxAssistantMessage(fauxText("下一个回答")),
  ], [slowTool("corpus_search", "read")]);
  await ask("1", "1001");
  await clock.tick(70_000);
  await ask("2", "1002");
  assert.deepEqual(sent, []);
  await clock.tick(20_000);
  assert.deepEqual(sent.map(s => [s.replyTo, s.text]), [["1", userNotice("deadline")], ["2", "下一个回答"]]);
  assert.equal((await store.find(GROUP, "1"))?.failure, "deadline");
  assert.equal((await store.find(GROUP, "1"))?.answer, "");
});

test("group queue: after the deadline a write tool that may have run gets the uncertain notice, never the answer", async () => {
  const { clock, sent, ask } = setup([
    fauxAssistantMessage([fauxToolCall("submit_interview", { query: "x" })], { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxText("不该发出")),
  ], [slowTool("submit_interview", "write")]);
  await ask("1", "1001");
  await clock.tick(90_000);
  assert.deepEqual(sent.map(s => s.text), [uncertainOperationNotice(undefined, "write")]);
  await clock.tick(300_000);
  assert.equal(sent.length, 1);
});

test("group queue: a tool that ignores the abort releases the group after the 300 s hard timeout", async () => {
  const { clock, store, sent, ask } = setup([
    fauxAssistantMessage([fauxToolCall("corpus_search", { query: "x" })], { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxText("终于轮到我")),
  ], [slowTool("corpus_search", "read", false)]);
  await ask("1", "1001");
  await clock.tick(90_000);
  assert.deepEqual(sent.map(s => s.text), [userNotice("deadline")]);
  await clock.tick(210_000);
  assert.equal((await store.find(GROUP, "1"))?.phase, "done", "the stuck turn is closed at the hard timeout");
  await ask("2", "1002");
  await clock.tick(1_000);
  assert.deepEqual(sent.map(s => [s.replyTo, s.text]).at(-1), ["2", "终于轮到我"]);
});
