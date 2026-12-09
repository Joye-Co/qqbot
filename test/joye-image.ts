// @bot JOYE: the group object copies the bundled image into the group's media scope and sends it quoting the message.
// Synthetic group ids, QQ ids and message ids.
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { controlCommand } from "../src/control-command-rules.js";
import { GroupAgent } from "../src/group-agent/object.js";
import { JOYE_COOLDOWN_MS, JOYE_IMAGE } from "../src/group-agent/joye-image.js";
import type { DeliveryInput } from "../src/group-agent/deliver.js";

const GROUP = "20002", SELF = 10001;
const at = (qq = SELF) => ({ type: "at", data: { qq } });
const text = (t: string) => ({ type: "text", data: { text: t } });

test("controlCommand: joye needs an @ of the bot and exactly JOYE", () => {
  assert.equal(controlCommand([at(), text(" JOYE ")], SELF), "joye");
  assert.equal(controlCommand([text("JOYE "), at()], SELF), "joye");
  assert.equal(controlCommand([text("JOYE")], SELF), undefined);
  assert.equal(controlCommand([at(), text("joye")], SELF), undefined);
  assert.equal(controlCommand([at(), text("JOYE!")], SELF), undefined);
  assert.equal(controlCommand([at(99999), text("JOYE")], SELF), undefined);
  assert.equal(controlCommand([at(), at(99999), text("JOYE")], SELF), undefined);
  assert.equal(controlCommand([{ type: "reply", data: { id: "5" } }, at(), text("JOYE")], SELF), undefined);
  assert.equal(controlCommand([at(), text("JOYE"), { type: "image", data: {} }], SELF), undefined);
});

function harness(opts: { media?: boolean } = {}) {
  let now = Date.parse("2026-12-01T00:00:00.000Z");
  const puts: { key: string; bytes: Uint8Array; options: unknown }[] = [];
  const sent: DeliveryInput[] = [];
  const logs: { event: string; data: Record<string, unknown> }[] = [];
  const pending: Promise<unknown>[] = [];
  const media = { get: async () => null, put: async (key: string, bytes: Uint8Array, options?: unknown) => { puts.push({ key, bytes, options }); } };
  const agent = new GroupAgent({ waitUntil: p => { pending.push(p); } }, opts.media === false ? {} : { MEDIA_BUCKET: media }, {
    deliver: async input => { sent.push(input); return "sent"; },
    now: () => now,
    log: (event, data) => { logs.push({ event, data }); },
  });
  const joye = async (turnId: string) => {
    const res = await agent.fetch(new Request("https://group-agent/control", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ groupId: GROUP, turnId, userId: "40004", command: "joye" }) }));
    await Promise.all(pending);
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  return { puts, sent, logs, joye, advance: (ms: number) => { now += ms; } };
}

test("group object: joye stores the image under the group's scope and sends it alone, quoting the message", async () => {
  const h = harness();
  assert.deepEqual(await h.joye("71"), { status: 200, body: { handled: true } });
  const bytes = fs.readFileSync(JOYE_IMAGE);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  assert.equal(h.puts.length, 1);
  assert.equal(h.puts[0].key, `group-images/${GROUP}/${sha256}`);
  assert.deepEqual(Buffer.from(h.puts[0].bytes), bytes);
  assert.deepEqual(h.sent, [{ groupId: GROUP, replyTo: "71", text: "", images: [{ r2Key: `group-images/${GROUP}/${sha256}` }] }]);
  assert.deepEqual(h.logs.filter(l => l.event === "group_joye").map(l => l.data), [{ delivery: "sent" }]);
});

test("group object: a redelivered joye and one inside the cooldown send nothing; after it, one more is sent", async () => {
  const h = harness();
  await h.joye("71");
  assert.deepEqual((await h.joye("71")).body, { handled: true, duplicate: true });
  h.advance(JOYE_COOLDOWN_MS - 1);
  assert.deepEqual((await h.joye("72")).body, { handled: true, cooldown: true });
  h.advance(1);
  assert.deepEqual((await h.joye("73")).body, { handled: true });
  assert.deepEqual(h.sent.map(s => s.replyTo), ["71", "73"]);
});

test("group object: without a media bucket joye is not handled and nothing is sent", async () => {
  const h = harness({ media: false });
  assert.deepEqual(await h.joye("71"), { status: 200, body: { handled: false } });
  assert.equal(h.sent.length, 0);
});
