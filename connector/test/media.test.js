import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import worker from "../worker/index.js";
import { handleMedia } from "../worker/media.js";
import { FILE_BYTES, IMAGE_BYTES, IMAGE_TTL_MS, MEDIA_PREFIX, mediaKeyAllowed, mediaKeyMatches, mediaObjectKey, parseMediaKey } from "../lib/media-keys.js";

const KEY = "k".repeat(43);
const GROUP = "20002";
const OTHER = "20003";
const USER = "30003";
const SHA = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

class Bucket {
  constructor() { this.objects = new Map(); this.puts = 0; }
  async put(key, value, opts) {
    this.puts += 1;
    const bytes = value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(await new Response(value).arrayBuffer());
    this.objects.set(key, { bytes, customMetadata: { ...(opts?.customMetadata ?? {}) } });
  }
  async get(key) {
    const hit = this.objects.get(key);
    if (!hit) return null;
    const bytes = hit.bytes;
    return {
      customMetadata: hit.customMetadata,
      async arrayBuffer() {
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        return copy.buffer;
      },
    };
  }
  async delete(key) { this.objects.delete(key); }
}

const envFor = (bucket, over = {}) => ({
  CONNECTOR_KEY: KEY,
  MEDIA_BUCKET: bucket,
  ROUTER: { idFromName() { throw new Error("router touched"); }, get() { throw new Error("router touched"); } },
  ...over,
});

const auth = (headers = {}) => ({ authorization: `Bearer ${KEY}`, ...headers });

function put(bucket, kind, scope, bytes, headers = {}, now) {
  return handleMedia(new Request("https://connector.example/media", {
    method: "PUT",
    headers: auth({ "x-qqbot-media-kind": kind, "x-qqbot-media-scope": scope, ...headers }),
    body: bytes,
  }), envFor(bucket), now ? { now } : {});
}

function read(bucket, key, scopeKind, scope, now) {
  return handleMedia(new Request("https://connector.example/media", {
    method: "GET",
    headers: auth({ "x-qqbot-media-key": key, "x-qqbot-media-scope": scope, "x-qqbot-media-scope-kind": scopeKind }),
  }), envFor(bucket), now ? { now } : {});
}

test("media keys use the #331 group-file prefix and reject another scope", () => {
  assert.equal(mediaObjectKey("groupFile", GROUP, SHA), `${MEDIA_PREFIX.groupFile}/${GROUP}/${SHA}`);
  assert.equal(MEDIA_PREFIX.groupFile, "group-files");
  assert.equal(parseMediaKey(`group-files/${GROUP}/${SHA}`).role, "file");
  assert.equal(mediaKeyAllowed(`group-files/${GROUP}/${SHA}`, { kind: "group", id: GROUP }), true);
  assert.equal(mediaKeyAllowed(`group-files/${GROUP}/${SHA}`, { kind: "group", id: OTHER }), false);
  assert.equal(mediaKeyAllowed(`group-files/${GROUP}/${SHA}`, { kind: "private", id: GROUP }), false);
  assert.equal(mediaKeyMatches(`group-images/${GROUP}/${SHA}`, { kind: "group", id: GROUP }, "image"), true);
  assert.equal(mediaKeyMatches(`group-files/${GROUP}/${SHA}`, { kind: "group", id: GROUP }, "image"), false);
  assert.equal(mediaKeyMatches(`private-files/${USER}/${SHA}`, { kind: "private", id: USER }, "file"), true);
  for (const bad of ["", "group-files", `group-files/${GROUP}`, `../group-files/${GROUP}/${SHA}`, `group-files/0/${SHA}`, `group-files/${GROUP}/${SHA} `, `group-files/${GROUP}/${"A".repeat(64)}`, `group-files/${GROUP}/..`]) {
    assert.equal(parseMediaKey(bad), null, bad);
  }
  assert.equal(FILE_BYTES, 25_000_000);
  assert.equal(IMAGE_BYTES, 15 * 1024 * 1024);
});

test("upload stores content-addressed bytes and does not hand back a URL", async () => {
  const bucket = new Bucket();
  const bytes = new TextEncoder().encode("abc");
  const res = await put(bucket, "groupFile", GROUP, bytes);
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.deepEqual(body, { r2Key: `group-files/${GROUP}/${SHA}`, sha256: SHA, size: 3 });
  assert.equal(JSON.stringify(body).includes("http"), false);
  assert.equal(bucket.objects.has(body.r2Key), true);
  const again = await put(bucket, "groupFile", GROUP, bytes);
  assert.equal(again.status, 201);
  assert.equal(bucket.puts, 2, "the same bytes land on the same key");
  assert.equal(bucket.objects.size, 1);
});

test("a group cannot read or delete another group's object", async () => {
  const bucket = new Bucket();
  const bytes = new TextEncoder().encode("abc");
  const stored = await (await put(bucket, "groupFile", GROUP, bytes)).json();
  const foreign = await read(bucket, stored.r2Key, "group", OTHER);
  assert.equal(foreign.status, 404);
  assert.equal(bucket.objects.has(stored.r2Key), true);
  const removed = await handleMedia(new Request("https://connector.example/media", {
    method: "DELETE",
    headers: auth({ "x-qqbot-media-key": stored.r2Key, "x-qqbot-media-scope": OTHER, "x-qqbot-media-scope-kind": "group" }),
  }), envFor(bucket));
  assert.equal(removed.status, 404);
  assert.equal(bucket.objects.has(stored.r2Key), true);
  const own = await read(bucket, stored.r2Key, "group", GROUP);
  assert.equal(own.status, 200);
  assert.equal(Buffer.from(await own.arrayBuffer()).toString(), "abc");
  assert.equal(bucket.objects.has(stored.r2Key), true, "group files stay after a read");
});

test("a private file is gone after it is read", async () => {
  const bucket = new Bucket();
  const stored = await (await put(bucket, "privateFile", USER, new TextEncoder().encode("abc"))).json();
  assert.equal(stored.r2Key, `private-files/${USER}/${SHA}`);
  const first = await read(bucket, stored.r2Key, "private", USER);
  assert.equal(first.status, 200);
  assert.equal(bucket.objects.has(stored.r2Key), false);
  const second = await read(bucket, stored.r2Key, "private", USER);
  assert.equal(second.status, 404);
  const asGroup = await read(bucket, `private-files/${USER}/${SHA}`, "group", USER);
  assert.equal(asGroup.status, 404);
});

test("chat images and group files are retained permanently without auto-expiry", async () => {
  const bucket = new Bucket();
  const clock = { now: 1_000 };
  const now = () => clock.now;
  const image = await (await put(bucket, "groupImage", GROUP, new TextEncoder().encode("abc"), {}, now)).json();
  assert.equal(bucket.objects.get(image.r2Key).customMetadata.expiresAt, undefined);
  clock.now = 1_000 + IMAGE_TTL_MS * 2;
  assert.equal((await read(bucket, image.r2Key, "group", GROUP, now)).status, 200);
  assert.equal(bucket.objects.has(image.r2Key), true);
  // Legacy migrated images that still carry an old expiresAt remain readable and are not deleted on read.
  bucket.objects.get(image.r2Key).customMetadata.expiresAt = String(1_000 + IMAGE_TTL_MS);
  assert.equal((await read(bucket, image.r2Key, "group", GROUP, now)).status, 200);
  assert.equal(bucket.objects.has(image.r2Key), true);
  const file = await (await put(bucket, "groupFile", GROUP, new TextEncoder().encode("abc"), {}, now)).json();
  assert.equal(bucket.objects.get(file.r2Key).customMetadata.expiresAt, undefined);
  clock.now += IMAGE_TTL_MS * 2;
  assert.equal((await read(bucket, file.r2Key, "group", GROUP, now)).status, 200);
});

test("oversize uploads are refused and not stored", async () => {
  const bucket = new Bucket();
  const declared = await put(bucket, "groupImage", GROUP, new Uint8Array(1), { "content-length": String(IMAGE_BYTES + 1) });
  assert.equal(declared.status, 413);
  assert.deepEqual(await declared.json(), { error: "too_large" });
  assert.equal(bucket.objects.size, 0);
  const fileCap = await put(bucket, "groupFile", GROUP, new Uint8Array(1), { "content-length": String(FILE_BYTES + 1) });
  assert.equal(fileCap.status, 413);
  assert.equal(bucket.objects.size, 0);
  let sent = 0;
  const chunk = 64 * 1024;
  const stream = new ReadableStream({
    pull(controller) {
      if (sent > IMAGE_BYTES) { controller.close(); return; }
      const n = Math.min(chunk, IMAGE_BYTES + 1 - sent);
      controller.enqueue(new Uint8Array(n));
      sent += n;
      if (sent > IMAGE_BYTES) controller.close();
    },
  });
  const streamed = await handleMedia(new Request("https://connector.example/media", {
    method: "PUT",
    headers: auth({ "x-qqbot-media-kind": "groupImage", "x-qqbot-media-scope": GROUP }),
    body: stream,
    duplex: "half",
  }), envFor(bucket));
  assert.equal(streamed.status, 413);
  assert.equal(bucket.objects.size, 0);
});

test("media route fails closed and does not wake the router", async () => {
  const bucket = new Bucket();
  const bytes = new TextEncoder().encode("abc");
  const missing = await worker.fetch(new Request("https://connector.example/media", { method: "PUT", headers: auth(), body: bytes }), envFor(bucket, { CONNECTOR_KEY: "short" }));
  assert.equal(missing.status, 503);
  const denied = await worker.fetch(new Request("https://connector.example/media", { method: "GET", headers: { authorization: "Bearer " + "x".repeat(43) } }), envFor(bucket));
  assert.equal(denied.status, 401);
  const unbound = await worker.fetch(new Request("https://connector.example/media", { method: "PUT", headers: auth({ "x-qqbot-media-kind": "groupFile", "x-qqbot-media-scope": GROUP }), body: bytes }), envFor(undefined, { MEDIA_BUCKET: undefined }));
  assert.equal(unbound.status, 503);
  assert.equal(bucket.objects.size, 0);
  const badHash = await put(bucket, "groupFile", GROUP, bytes, { "x-qqbot-media-sha256": "ab".repeat(32) });
  assert.equal(badHash.status, 400);
  assert.equal(bucket.objects.size, 0);
});
