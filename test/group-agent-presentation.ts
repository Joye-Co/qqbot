/**
 * #924: the group Durable Object honours「合并转发给我」/「不要合并」like the bot (explicitForward) and
 * marks a backup model's answer with the bot's footnote. Memory keeps the answer without the footnote.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { GroupAgent } from "../src/group-agent/object.js";
import { routerDelivery, type DeliveryResult } from "../src/group-agent/deliver.js";
import { MemoryGroupSessionStore } from "../src/group-agent/session-store.js";
import { SemanticChunkError, semanticChunks } from "../src/semantic-chunks.js";

const GROUP = "7";
const LONG = "这是一段很长的回答。".repeat(30);

function fakeRouter() {
  const sent: { action: string; params: { message: { type: string; data: Record<string, unknown> }[] } }[] = [];
  return {
    sent,
    ns: {
      idFromName: (name: string) => name,
      get: () => ({
        async fetch(request: Request) {
          const body = await request.json() as typeof sent[number];
          if (body.action === "get_login_info") return Response.json({ code: "OK", data: { user_id: 3000000001 } });
          sent.push(body);
          return Response.json({ code: "OK" });
        },
      }),
    },
  };
}

async function run(question: string, answers: string[]) {
  const router = fakeRouter();
  const store = new MemoryGroupSessionStore();
  const pending: Promise<unknown>[] = [];
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses(answers.map(text => fauxAssistantMessage(fauxText(text))));
  const agent = new GroupAgent({ waitUntil: p => { pending.push(p); } }, {}, {
    store, streamFn: faux.streamSimple, secrets: { get: () => "synthetic-key" }, deliver: routerDelivery(router.ns, async () => {}),
  });
  await agent.fetch(new Request("https://group-agent/turn", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ groupId: GROUP, turnId: "71", userId: "1001", question, at: "2026-10-19T03:00:00.000Z", selected: { provider: "vercel-gateway", id: "google/gemini-4-argon" } }),
  }));
  await Promise.all(pending);
  return { sent: router.sent, store };
}

const text = (sent: Awaited<ReturnType<typeof run>>["sent"]) => sent.map(s => s.action === "send_group_forward_msg"
  ? s.params.message.map(node => (node.data.content as { data: { text: string } }[])[0]!.data.text).join("")
  : s.params.message.filter(seg => seg.type === "text").map(seg => seg.data.text).join("")).join("");

test("presentation: the three ways of asking × short and long answers are delivered like the bot", async () => {
  const cases: [string, string, string[]][] = [
    ["活动几点", "周五 20:00", ["send_group_msg"]],
    ["活动几点", LONG, ["send_group_forward_msg"]],
    ["活动几点，合并转发给我", "周五 20:00", ["send_group_forward_msg"]],
    ["活动几点，合并转发给我", LONG, ["send_group_forward_msg"]],
    ["活动几点，不要合并", "周五 20:00", ["send_group_msg"]],
    ["活动几点，不要合并", LONG, ["send_group_msg"]],
  ];
  for (const [question, answer, actions] of cases) {
    const { sent } = await run(question, [answer]);
    assert.deepEqual(sent.map(s => s.action), actions, `${question} / ${answer.length}`);
    assert.equal(text(sent), answer);
  }
});

test("presentation: a backup answer carries the footnote with the model's public name; memory does not", async () => {
  const { sent, store } = await run("活动几点", ["", "周五 20:00"]);
  const shown = text(sent);
  assert.match(shown, /^周五 20:00\n\n（本次由备用 .+ 回答）$/);
  assert.equal(shown.includes("undefined"), false);
  const row = await store.find(GROUP, "71");
  assert.equal(row?.answer, "周五 20:00");
  assert.equal(row?.fallback, true);
});

test("presentation: a primary answer has no footnote", async () => {
  const { sent } = await run("活动几点", ["周五 20:00"]);
  assert.equal(text(sent), "周五 20:00");
});

// ---------------------------------------------------------------- #1463 delivery retries

/** A router that answers each /act with the next scripted code ("THROW" drops the call without a result). */
function scripted(codes: string[]) {
  const calls: { action: string; text?: string }[] = [];
  const results: DeliveryResult[] = [];
  let i = 0;
  const ns = {
    idFromName: (name: string) => name,
    get: () => ({
      async fetch(request: Request) {
        const body = await request.json() as { action: string; params: { message?: { type: string; data: { text?: string } }[] } };
        if (body.action === "get_login_info") return Response.json({ code: "OK", data: { user_id: 3000000001 } });
        calls.push({ action: body.action, text: body.params.message?.map(m => m.data.text ?? "").join("") });
        const code = codes[Math.min(i++, codes.length - 1)]!;
        if (code === "THROW") throw new Error("socket closed");
        return Response.json({ code, ...(code === "OK" ? { data: { message_id: 900 + i } } : {}) });
      },
    }),
  };
  const waits: number[] = [];
  const deliver = routerDelivery(ns, async ms => { waits.push(ms); });
  const send = (text: string, forward?: boolean) => deliver({ groupId: GROUP, replyTo: "71", text, forward, onResult: r => results.push(r) });
  return { calls, results, waits, send };
}

test("#1463 NOT_CONNECTED is retried after a short wait and the answer goes out once", async () => {
  const r = scripted(["NOT_CONNECTED", "NOT_CONNECTED", "OK"]);
  assert.equal(await r.send("短回答"), "sent");
  assert.deepEqual(r.calls.map(c => c.action), ["send_group_msg", "send_group_msg", "send_group_msg"]);
  assert.deepEqual(r.waits, [1500, 4500]);
  assert.deepEqual([r.results[0]!.code, r.results[0]!.attempts], ["OK", 3]);
});

test("#1463 NOT_CONNECTED that never recovers is failed after the bounded retries, with the code reported", async () => {
  const r = scripted(["NOT_CONNECTED"]);
  assert.equal(await r.send("短回答"), "failed");
  assert.equal(r.calls.length, 3, "one send and two retries, never more");
  assert.deepEqual([r.results[0]!.delivery, r.results[0]!.code, r.results[0]!.attempts], ["failed", "NOT_CONNECTED", 3]);
});

test("#1463 only a certain nondelivery is retried: REFUSED is final, TIMEOUT and a thrown call are uncertain and never repeated", async () => {
  const refused = scripted(["REFUSED"]);
  assert.equal(await refused.send("短回答"), "failed");
  assert.equal(refused.calls.length, 1);
  const timeout = scripted(["TIMEOUT"]);
  assert.equal(await timeout.send("短回答"), "uncertain");
  assert.equal(timeout.calls.length, 1);
  assert.equal(timeout.results[0]!.code, "TIMEOUT");
  const thrown = scripted(["THROW"]);
  assert.equal(await thrown.send("短回答"), "uncertain");
  assert.equal(thrown.calls.length, 1);
  assert.deepEqual([thrown.results[0]!.delivery, thrown.results[0]!.code], ["uncertain", "ERROR"]);
});

test("#1463 a rejected merged forward falls back to ordinary chunks once; other forward failures do not", async () => {
  const fallback = scripted(["REJECTED", "OK"]);
  assert.equal(await fallback.send(LONG, true), "sent");
  assert.deepEqual(fallback.calls.map(c => c.action), ["send_group_forward_msg", "send_group_msg"]);
  assert.equal(fallback.calls[1]!.text!.length > 0, true, "the whole answer is still delivered as plain text");
  assert.equal(fallback.results[0]!.fallback, true);
  const timeout = scripted(["TIMEOUT"]);
  assert.equal(await timeout.send(LONG, true), "uncertain");
  assert.deepEqual(timeout.calls.map(c => c.action), ["send_group_forward_msg"], "a forward that may have gone out is never re-sent as chunks");
  const both = scripted(["REJECTED"]);
  assert.equal(await both.send(LONG, true), "failed");
  assert.equal(both.calls.at(-1)!.action, "send_group_msg");
});

test("#1463 a later chunk that cannot be sent after earlier ones went out is uncertain, not failed", async () => {
  const r = scripted(["OK", "REFUSED"]);
  assert.equal(await r.send(Array.from({ length: 12 }, (_, i) => `第${i}段。`.repeat(60)).join("\n\n"), false), "uncertain");
  assert.equal(r.calls.length, 2);
});

test("#40 an oversized URL (451..1800 chars) stays intact in its own forward node instead of silently falling back to plain spam", async () => {
  const longUrl = `https://example.com/search?q=${"a".repeat(500)}`;
  const body = `${"前面是一段正常的技术说明与背景介绍。".repeat(12)}\n参考链接：${longUrl}\n${"后面是补充结论与实践建议。".repeat(12)}`;
  const nodes = semanticChunks(body, 450);
  assert.equal(nodes.join(""), body, "chunking must remain lossless");
  assert.ok(nodes.includes(longUrl), "oversized URL should occupy its own intact node");

  const r = scripted(["OK"]);
  assert.equal(await r.send(body), "sent");
  assert.deepEqual(r.calls.map(c => c.action), ["send_group_forward_msg"]);
  assert.equal(r.results[0]!.chunkError, undefined);

  // Pathological links past the hard ceiling still fail cleanly and surface chunkError instead of being swallowed silently.
  const hugeUrl = `https://example.com/x?p=${"b".repeat(1900)}`;
  assert.throws(() => semanticChunks(`说明：${hugeUrl}`, 450), (err: unknown) => err instanceof SemanticChunkError && err.code === "indivisible_link");
  const fallback = scripted(["OK", "OK"]);
  assert.equal(await fallback.send(`说明：${hugeUrl}`), "sent");
  assert.equal(fallback.calls[0]!.action, "send_group_msg");
  assert.equal(fallback.results[0]!.chunkError, "indivisible_link");
});
