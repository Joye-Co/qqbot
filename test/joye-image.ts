// @bot JOYE: the group object fetches the configured image into the group's media scope and sends it quoting the message.
// Synthetic group ids, QQ ids and message ids.
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { controlCommand } from "../src/control-command-rules.js";
import { GroupAgent } from "../src/group-agent/object.js";
import { DEFAULT_JOYE_IMAGE_URL, JOYE_COOLDOWN_MS, JOYE_FALLBACK_TEXT } from "../src/group-agent/joye-image.js";
import type { DeliveryInput } from "../src/group-agent/deliver.js";

const GROUP = "20002", SELF = 10001;
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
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

function harness(opts: { media?: boolean; imageUrl?: string; joyeFetch?: typeof fetch } = {}) {
  let now = Date.parse("2026-12-01T00:00:00.000Z");
  const puts: { key: string; bytes: Uint8Array; options: unknown }[] = [];
  const fetched: string[] = [];
  const sent: DeliveryInput[] = [];
  const logs: { event: string; data: Record<string, unknown> }[] = [];
  const pending: Promise<unknown>[] = [];
  const media = { get: async () => null, put: async (key: string, bytes: Uint8Array, options?: unknown) => { puts.push({ key, bytes, options }); } };
  const joyeFetch: typeof fetch = opts.joyeFetch ?? (async input => {
    fetched.push(String(input));
    return new Response(JPEG_BYTES, { status: 200, headers: { "content-type": "image/jpeg" } });
  });
  const env = {
    ...(opts.media === false ? {} : { MEDIA_BUCKET: media }),
    ...(opts.imageUrl !== undefined ? { JOYE_IMAGE_URL: opts.imageUrl } : {}),
  };
  const agent = new GroupAgent({ waitUntil: p => { pending.push(p); } }, env, {
    deliver: async input => { sent.push(input); return "sent"; },
    now: () => now,
    log: (event, data) => { logs.push({ event, data }); },
    joyeFetch,
  });
  const joye = async (turnId: string) => {
    const res = await agent.fetch(new Request("https://group-agent/control", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ groupId: GROUP, turnId, userId: "40004", command: "joye" }) }));
    await Promise.all(pending);
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  return { puts, fetched, sent, logs, joye, advance: (ms: number) => { now += ms; } };
}

test("group object: joye fetches the image into the group's media scope and sends it alone, quoting the message", async () => {
  const h = harness();
  assert.deepEqual(await h.joye("71"), { status: 200, body: { handled: true } });
  const sha256 = createHash("sha256").update(JPEG_BYTES).digest("hex");
  assert.deepEqual(h.fetched, [DEFAULT_JOYE_IMAGE_URL]);
  assert.equal(h.puts.length, 1);
  assert.equal(h.puts[0].key, `group-images/${GROUP}/${sha256}`);
  assert.deepEqual(Buffer.from(h.puts[0].bytes), Buffer.from(JPEG_BYTES));
  assert.deepEqual(h.sent, [{ groupId: GROUP, replyTo: "71", text: "", images: [{ r2Key: `group-images/${GROUP}/${sha256}` }] }]);
  assert.deepEqual(h.logs.filter(l => l.event === "group_joye").map(l => l.data), [{ delivery: "sent" }]);
});

test("group object: joye degrades to a text reply when fetching the image fails", async () => {
  const h = harness({
    imageUrl: "https://assets.example.com/joye.jpg",
    joyeFetch: async () => new Response("unavailable", { status: 503 }),
  });
  assert.deepEqual(await h.joye("71"), { status: 200, body: { handled: true } });
  assert.equal(h.puts.length, 0);
  assert.deepEqual(h.sent, [{ groupId: GROUP, replyTo: "71", text: JOYE_FALLBACK_TEXT }]);
  assert.deepEqual(h.logs.filter(l => l.event === "group_joye").map(l => l.data), [{ delivery: "sent", fallback: true }]);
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
