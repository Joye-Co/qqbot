import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { handleMedia } from "../../worker/media.js";
import { capturableImages, captureEventImages, createMediaUploader, napcatErrorKind, napcatParams, rewriteMediaResult, stageGroupUpload } from "../media.js";
import { NAPCAT_TEXT } from "../napcat.js";
import { Journal } from "../journal.js";
import { Upstream } from "../upstream.js";
import { healthHttpStatus, loadConfig } from "../index.js";
import { createCacheReader, readCachedFile } from "../cache-read.js";

const KEY = "k".repeat(43);
const GROUP = "20002";
const USER = "30003";

class Bucket {
  constructor() { this.objects = new Map(); }
  async put(key, value, opts) {
    const bytes = value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(await new Response(value).arrayBuffer());
    this.objects.set(key, { bytes, customMetadata: { ...(opts?.customMetadata ?? {}) } });
  }
  async get(key) {
    const hit = this.objects.get(key);
    if (!hit) return null;
    const bytes = hit.bytes;
    return { customMetadata: hit.customMetadata, async arrayBuffer() { return bytes.slice().buffer; } };
  }
  async delete(key) { this.objects.delete(key); }
}

function uploader(bucket, cacheRoot) {
  const uploads = [];
  const lines = [];
  const media = createMediaUploader({
    endpoint: "https://connector.example/media",
    key: KEY,
    cacheRoot,
    log: { log() {}, warn: (line) => lines.push(line), error: (line) => lines.push(line) },
    fetch: (url, init) => {
      uploads.push(init.headers["x-qqbot-media-kind"]);
      return handleMedia(new Request(url, init), { CONNECTOR_KEY: KEY, MEDIA_BUCKET: bucket });
    },
  });
  return { media, uploads, bucket, lines };
}

const b64 = (text) => Buffer.from(text).toString("base64");

test("document bytes are uploaded under the group-file key and leave the websocket result", async () => {
  const { media, uploads } = uploader(new Bucket());
  const text = "hello-file";
  const bytes = Buffer.from(text);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const payload = b64(text);
  const result = await rewriteMediaResult({
    action: "qqbot_strict_document_read",
    params: { chat_type: "group", chat_id: GROUP },
    result: { code: "OK", status: "ok", data: { version: "qqbot-strict-document-v2", size: bytes.length, sha256, base64: payload, identity: { chat_id: GROUP } } },
    media,
  });
  assert.deepEqual(uploads, ["groupFile"]);
  assert.equal(result.data.r2Key, `group-files/${GROUP}/${sha256}`);
  assert.equal(result.data.sha256, sha256);
  assert.equal(result.status, "ok");
  assert.equal(JSON.stringify(result).includes(payload), false);
  assert.equal(result.data.base64, undefined);
});

test("a private document uses the private-file prefix and a failed upload does not keep base64", async () => {
  const { media } = uploader(new Bucket());
  const text = "private-file";
  const bytes = Buffer.from(text);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const ok = await rewriteMediaResult({
    action: "qqbot_strict_document_read",
    params: { chat_type: "private", chat_id: USER },
    result: { code: "OK", data: { size: bytes.length, sha256, base64: b64(text) } },
    media,
  });
  assert.equal(ok.data.r2Key, `private-files/${USER}/${sha256}`);
  const broken = {
    ...media,
    async upload() { throw new Error("down"); },
  };
  const failed = await rewriteMediaResult({
    action: "qqbot_strict_document_read",
    params: { chat_type: "group", chat_id: GROUP },
    result: { code: "OK", data: { size: bytes.length, sha256, base64: b64(text) } },
    media: broken,
  });
  assert.equal(failed.data.r2Key, undefined);
  assert.equal(failed.data.error, "upload_failed");
  assert.equal(JSON.stringify(failed).includes(b64(text)), false);
});

test("get_image uploads only inside the cache root and only when a scope is given", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-cache-"));
  const inside = path.join(dir, "a.png");
  fs.writeFileSync(inside, Buffer.from("abc"));
  const outside = path.join(os.tmpdir(), `media-outside-${process.pid}`);
  fs.writeFileSync(outside, Buffer.from("abc"));
  const { media, uploads } = uploader(new Bucket(), dir);
  const sha256 = createHash("sha256").update("abc").digest("hex");
  const stored = await rewriteMediaResult({
    action: "get_image",
    params: { file: "id", group_id: Number(GROUP) },
    result: { code: "OK", data: { file: inside, url: "https://cdn.example/a" } },
    media,
  });
  assert.deepEqual(uploads, ["groupImage"]);
  assert.equal(stored.data.r2Key, `group-images/${GROUP}/${sha256}`);
  assert.equal(stored.data.file, undefined);
  assert.equal(stored.data.url, "https://cdn.example/a");
  const escaped = await rewriteMediaResult({
    action: "get_image",
    params: { group_id: GROUP },
    result: { code: "OK", data: { file: outside, url: "https://cdn.example/a" } },
    media,
  });
  assert.equal(uploads.length, 1, "a path outside the cache is not uploaded");
  assert.equal(escaped.data.file, undefined);
  assert.equal(escaped.data.url, "https://cdn.example/a");
  const unscoped = await rewriteMediaResult({
    action: "get_image",
    params: { file: "id" },
    result: { code: "OK", data: { file: inside } },
    media,
  });
  assert.equal(unscoped.data.file, inside, "without a scope the local result is unchanged");
  assert.equal(uploads.length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(outside, { force: true });
});

test("a cache read that throws drops the local path and keeps a url when one exists", async () => {
  const thrown = await rewriteMediaResult({
    action: "get_image",
    params: { group_id: GROUP },
    result: { code: "OK", data: { file: "/tmp/pic.png", url: "https://cdn.example/a" } },
    media: { readCached: async () => { throw new Error("io"); } },
  });
  assert.deepEqual(thrown.data, { url: "https://cdn.example/a", error: "upload_failed", reason: "cache_unreadable" });
});

test("image events are forwarded as they arrived, and get_image does not pass the scope to NapCat", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-upstream-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const uploads = [];
  const journal = new Journal(dir);
  journal.append({ post_type: "message", message_type: "group", message_id: 1, message: [{ type: "image", data: { file: "pic" } }] });
  const napcat = Object.assign(new EventEmitter(), {
    connected: true,
    selfId: 10001,
    async call(_id, action, params) {
      calls.push({ action, params });
      return { code: "OK", data: { file: "/nope" } };
    },
  });
  const media = {
    async readCached() { return Buffer.from("abc"); },
    async upload(info) { uploads.push(info.kind); return { r2Key: "group-images/20002/" + "ab".repeat(32), sha256: "ab".repeat(32), size: 3 }; },
  };
  const sockets = [];
  class WS extends EventEmitter {
    static OPEN = 1;
    constructor() { super(); this.readyState = 1; this.sent = []; sockets.push(this); queueMicrotask(() => this.emit("open")); }
    send(m) { this.sent.push(String(m)); }
    close() { this.readyState = 3; this.emit("close", 1000); }
    terminate() { this.close(); }
  }
  const up = new Upstream({
    url: "ws://127.0.0.1/connect", key: KEY, env: "staging", journal, napcat, media,
    refuse: () => undefined, log: { log() {}, warn() {}, error() {} }, WebSocketImpl: WS,
  });
  up.start();
  await new Promise((resolve) => setImmediate(resolve));
  sockets[0].emit("message", JSON.stringify({ type: "welcome", mode: "cloud" }));
  const events = sockets[0].sent.map((s) => JSON.parse(s)).filter((f) => f.type === "event");
  assert.equal(events.length, 1);
  assert.equal(uploads.length, 0, "an image event does not upload");
  assert.equal(JSON.stringify(events[0]).includes("r2Key"), false);
  await up.act({ id: "a1", action: "get_image", params: { file_id: "f", group_id: 20002, user_id: 30003 }, timeoutMs: 1000 });
  assert.deepEqual(calls, [{ action: "get_image", params: { file_id: "f" } }]);
  assert.deepEqual(napcatParams("get_image", { file_id: "f", group_id: 1 }), { file_id: "f" });
  const results = sockets[0].sent.map((s) => JSON.parse(s)).filter((f) => f.type === "result");
  assert.equal(results[0].data.r2Key.startsWith("group-images/20002/"), true);
  up.stop();
});

test("connector config accepts an optional media upload URL and rejects anything else", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-config-"));
  const file = path.join(dir, "connector.json");
  const base = { env: "staging", url: "wss://connector.example/connect", key: KEY, napcatToken: "token", listenPort: 3201, healthPort: 3202, groups: [1] };
  fs.writeFileSync(file, JSON.stringify({ ...base, mediaUploadUrl: "https://connector.example/media", mediaCacheRoot: dir }), { mode: 0o600 });
  assert.equal(loadConfig(dir).mediaUploadUrl, "https://connector.example/media");
  // #933: the upload URL alone turns uploads on; the cache root is optional.
  fs.writeFileSync(file, JSON.stringify({ ...base, mediaUploadUrl: "https://connector.example/media" }), { mode: 0o600 });
  assert.equal(loadConfig(dir).mediaCacheRoot, undefined);
  fs.writeFileSync(file, JSON.stringify({ ...base, mediaUploadUrl: "http://connector.example/media" }), { mode: 0o600 });
  assert.throws(() => loadConfig(dir), /mediaUploadUrl/);
  fs.rmSync(dir, { recursive: true, force: true });
});

// #933: the relay runs as another macOS user than QQ, so NapCat's cache is often unreadable. Then the image comes
// from the QQ URL in the get_image result: QQ's image hosts only, no redirect elsewhere, capped like the cache.
// #972: requested the way the bot does (src/vision.ts): its browser User-Agent, an http link as given before https.
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
function urlUploader(bucket, respond, cacheRoot, store = (url, init) => handleMedia(new Request(url, init), { CONNECTOR_KEY: KEY, MEDIA_BUCKET: bucket })) {
  const asked = [];
  const agents = [];
  const lines = [];
  let clock = Date.parse("2026-10-19T04:25:00.000Z");
  const base = uploader(bucket, cacheRoot);
  const media = createMediaUploader({
    endpoint: "https://connector.example/media", key: KEY, cacheRoot,
    fetch: (url, init) => { base.uploads.push(init.headers["x-qqbot-media-kind"]); return store(url, init); },
    imageFetch: async (url, init) => { asked.push({ url, redirect: init.redirect }); agents.push(init.headers?.["user-agent"]); return respond(url, init); },
    log: { log() {}, warn: (line) => lines.push(line), error: (line) => lines.push(line) },
    now: () => (clock += 1000),
  });
  return { media, asked, agents, uploads: base.uploads, lines };
}
const image = (url, file = "/nonexistent/qq/pic.png") => ({ action: "get_image", params: { file: "id", group_id: Number(GROUP) }, result: { code: "OK", data: { file, url } } });

test("#933: without a readable cache the image is downloaded from QQ's https image host and uploaded", async () => {
  const { media, asked, uploads } = urlUploader(new Bucket(), () => new Response(PNG, { headers: { "content-type": "image/png", "content-length": String(PNG.length) } }));
  const url = "https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=abc&rkey=xyz";
  const stored = await rewriteMediaResult({ ...image(url), media });
  const sha256 = createHash("sha256").update(PNG).digest("hex");
  assert.equal(stored.data.r2Key, `group-images/${GROUP}/${sha256}`);
  assert.equal(stored.data.file, undefined);
  assert.deepEqual(asked, [{ url, redirect: "manual" }]);
  assert.deepEqual(uploads, ["groupImage"]);
  // #972: a plain-http QQ link is fetched as given, like the bot does.
  const http = await rewriteMediaResult({ ...image("http://gchat.qpic.cn/gchatpic_new/1/2-3/0"), media });
  assert.equal(http.data.r2Key, `group-images/${GROUP}/${sha256}`);
  assert.equal(asked[1].url, "http://gchat.qpic.cn/gchatpic_new/1/2-3/0");
});

test("#933: other hosts, look-alike hosts, credentials and odd ports are never fetched", async () => {
  const { media, asked, uploads } = urlUploader(new Bucket(), () => new Response(PNG));
  for (const url of ["https://cdn.example/a", "https://qpic.cn.evil.example/a", "https://evilqpic.cn/a", "https://notqq.com.cn/a",
    "https://user:pw@gchat.qpic.cn/a", "https://gchat.qpic.cn:8443/a", "ftp://gchat.qpic.cn/a", "file:///etc/passwd", "not a url"]) {
    const out = await rewriteMediaResult({ ...image(url), media });
    assert.equal(out.data.r2Key, undefined, url);
    assert.equal(out.data.reason, "url_not_allowed", url);
  }
  assert.deepEqual(asked, []);
  assert.deepEqual(uploads, []);
});

test("#933: a redirect is followed only to QQ's image hosts; oversized, non-image and failed downloads are not uploaded", async () => {
  const bucket = new Bucket();
  const hops = { "https://gchat.qpic.cn/r1": "https://c2cpicdw.qpic.cn/final", "https://gchat.qpic.cn/out": "https://cdn.example/x" };
  const { media, asked, uploads } = urlUploader(bucket, (url) => {
    if (hops[url]) return new Response(null, { status: 302, headers: { location: hops[url] } });
    if (url.endsWith("/big")) return new Response(PNG, { headers: { "content-length": String(16 * 1024 * 1024) } });
    if (url.endsWith("/stream")) return new Response(new ReadableStream({ start(c) { for (let i = 0; i < 17; i++) c.enqueue(new Uint8Array(1024 * 1024)); c.close(); } }));
    if (url.endsWith("/text")) return new Response("<html>not an image</html>", { headers: { "content-type": "text/html" } });
    if (url.endsWith("/gone")) return new Response("x", { status: 404 });
    return new Response(PNG);
  });
  assert.match((await rewriteMediaResult({ ...image("https://gchat.qpic.cn/r1"), media })).data.r2Key, /^group-images\//);
  assert.deepEqual(asked.map(a => a.url), ["https://gchat.qpic.cn/r1", "https://c2cpicdw.qpic.cn/final"]);
  const reasons = { out: "download_redirect", big: "download_too_large", stream: "download_too_large", text: "download_not_image", gone: "download_http" };
  for (const [tail, reason] of Object.entries(reasons)) {
    const url = `https://gchat.qpic.cn/${tail}`;
    const out = await rewriteMediaResult({ ...image(url), media });
    assert.deepEqual(out.data, { url, error: "upload_failed", reason }, tail);
  }
  assert.equal(asked.some(a => a.url.startsWith("https://cdn.example")), false);
  assert.equal(uploads.length, 1);
});

test("#972: downloads carry the bot's User-Agent; http is tried as given, then https; &amp; is restored", async () => {
  const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36";
  const bad = new Set(["http://gchat.qpic.cn/plain-bad/0", "http://gchat.qpic.cn/both-bad/0", "https://gchat.qpic.cn/both-bad/0",
    "https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=secretfile&rkey=secretrkey"]);
  const hops = { "http://gchat.qpic.cn/hop/0": "http://c2cpicdw.qpic.cn/hop-final", "https://gchat.qpic.cn/hop/0": "http://c2cpicdw.qpic.cn/hop-final",
    "http://c2cpicdw.qpic.cn/hop-final": "https://p.qlogo.qq.com/x" };
  const { media, asked, agents, uploads, lines } = urlUploader(new Bucket(), (url) => {
    if (bad.has(url)) return new Response("bad", { status: 400 });
    if (url === "https://p.qlogo.qq.com/x") return new Response("x", { status: 404 });
    if (hops[url]) return new Response(null, { status: 302, headers: { location: hops[url] } });
    if (url.startsWith("http://gchat.qpic.cn/down")) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    return new Response(PNG);
  });
  const fetched = async (url) => { asked.length = 0; lines.length = 0; return (await rewriteMediaResult({ ...image(url), media })).data; };

  // The escaped query NapCat may hand over is restored before the request.
  assert.match((await fetched("https://multimedia.nt.qq.com.cn/download?appid=1407&amp;fileid=abc&amp;rkey=xyz")).r2Key, /^group-images\//);
  assert.deepEqual(asked.map(a => a.url), ["https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=abc&rkey=xyz"]);

  // http as given works: no https request.
  assert.match((await fetched("http://gchat.qpic.cn/gchatpic_new/1/2-3/0")).r2Key, /^group-images\//);
  assert.deepEqual(asked.map(a => a.url), ["http://gchat.qpic.cn/gchatpic_new/1/2-3/0"]);

  // http refused or unreachable: the same host over https, once.
  for (const url of ["http://gchat.qpic.cn/plain-bad/0", "http://gchat.qpic.cn/down/0"]) {
    assert.match((await fetched(url)).r2Key, /^group-images\//, url);
    assert.deepEqual(asked.map(a => a.url), [url, url.replace("http:", "https:")]);
  }

  // Both refused: the line names the scheme, host kind, the https retry, the hop and the first answer.
  assert.equal((await fetched("http://gchat.qpic.cn/both-bad/0")).reason, "download_http");
  assert.equal(asked.length, 2);
  assert.deepEqual(lines, ["[connector] get_image download failed: download_http HTTP 400 (scheme=http host=qpic upgraded=yes hop=0 first=HTTP_400)"]);

  // An https link is not retried; the NT host is its own kind.
  assert.equal((await fetched("https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=secretfile&rkey=secretrkey")).reason, "download_http");
  assert.equal(asked.length, 1);
  assert.equal(lines.at(-1), "[connector] get_image download failed: download_http HTTP 400 (scheme=https host=nt upgraded=no hop=0)");

  // Redirects stay on QQ hosts hop by hop, http hops included; the failing hop is named.
  assert.equal((await fetched("http://gchat.qpic.cn/hop/0")).reason, "download_http");
  assert.deepEqual(asked.slice(0, 3).map(a => a.url), ["http://gchat.qpic.cn/hop/0", "http://c2cpicdw.qpic.cn/hop-final", "https://p.qlogo.qq.com/x"]);
  assert.match(lines.at(-1), /download_http HTTP 404 \(scheme=http host=qq upgraded=yes hop=2 first=HTTP_404\)$/);

  assert.ok(agents.length > 0 && agents.every(a => a === UA), "every request carries the bot's User-Agent");
  assert.ok(asked.every(a => a.redirect === "manual"));
  assert.equal(uploads.length, 4);
  const logged = lines.join("\n") + JSON.stringify(media.status());
  for (const secret of ["secretfile", "secretrkey", "rkey", "appid", "download?", "gchatpic", "p.qlogo"]) assert.equal(logged.includes(secret), false, secret);
});

test("#933: a readable cache file is still used first, without a download", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-cache-"));
  const inside = path.join(dir, "a.png");
  fs.writeFileSync(inside, PNG);
  const { media, asked } = urlUploader(new Bucket(), () => new Response(PNG), dir);
  const out = await rewriteMediaResult({ ...image("https://gchat.qpic.cn/a", inside), media });
  assert.match(out.data.r2Key, /^group-images\//);
  assert.deepEqual(asked, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

// #882 回发：云上只给 r2Key，转发程序自己从 /media 取字节。#978：NapCat 可能跑在另一个 macOS 用户下，读不到转发程序的
// 私有临时文件，所以字节经 127.0.0.1 上一次性的 http 链接交给 NapCat 下载，调用结束就关。
const LINK = /^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{43}$/;
const reason = async (promise) => { try { await promise; return "resolved"; } catch (e) { return e.reason ?? e.message; } };
const gone = async (url) => { try { const res = await fetch(url); await res.arrayBuffer(); return res.status; } catch { return "closed"; } };
async function archived(bucket, text = "# 纪要 本周讨论") {
  const bytes = Buffer.from(text);
  const sha = createHash("sha256").update(bytes).digest("hex");
  const key = `group-files/${GROUP}/${sha}`;
  await bucket.put(key, bytes, { customMetadata: { sha256: sha, kind: "groupFile" } });
  return { bytes, sha, key };
}

test("#978: a cloud upload is served once at a random 127.0.0.1 link; a wrong path, a second fetch and a closed link get nothing", async () => {
  const bucket = new Bucket();
  const { media } = uploader(bucket);
  const { bytes, sha, key } = await archived(bucket);
  const staged = await stageGroupUpload({ group_id: Number(GROUP), r2Key: key, name: "纪要.md" }, media);
  assert.deepEqual(Object.keys(staged.params), ["group_id", "file", "name"]);
  assert.deepEqual([staged.params.group_id, staged.params.name], [Number(GROUP), "纪要.md"]);
  assert.match(staged.params.file, LINK);
  const other = await stageGroupUpload({ group_id: Number(GROUP), r2Key: key, name: "纪要.md" }, media);
  assert.notEqual(new URL(other.params.file).pathname, new URL(staged.params.file).pathname, "every link has its own token");
  other.cleanup();
  const url = new URL(staged.params.file);
  assert.equal((await fetch(`${url.origin}/${"x".repeat(43)}`)).status, 404);
  assert.equal((await fetch(staged.params.file, { method: "POST" })).status, 404);
  assert.equal(staged.fetched(), "no", "a wrong request does not use the link");
  const res = await fetch(staged.params.file);
  assert.equal(res.status, 200);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
  assert.equal(staged.fetched(), "yes");
  assert.notEqual(await gone(staged.params.file), 200, "served once");
  staged.cleanup();
  staged.cleanup();
  assert.equal(await gone(staged.params.file), "closed");
  assert.ok(bucket.objects.has(key), "the relay does not delete the object; the group object does");

  // Another group's key, a path from the cloud, no name, a missing object and a tampered object are refused by category.
  await bucket.put(`group-files/20009/${sha}`, bytes, { customMetadata: { sha256: sha, kind: "groupFile" } });
  assert.equal(await reason(stageGroupUpload({ group_id: Number(GROUP), r2Key: `group-files/20009/${sha}`, name: "a" }, media)), "fetch_bad_key");
  assert.equal(await reason(stageGroupUpload({ group_id: Number(GROUP), r2Key: key, name: "a", file: "/etc/hosts" }, media)), "bad_request");
  assert.equal(await reason(stageGroupUpload({ group_id: Number(GROUP), r2Key: key }, media)), "bad_request");
  assert.equal(await reason(stageGroupUpload({ group_id: Number(GROUP), r2Key: key, name: "a" }, null)), "no_media");
  assert.equal(await reason(stageGroupUpload({ group_id: Number(GROUP), r2Key: `group-files/${GROUP}/${"0".repeat(64)}`, name: "a" }, media)), "fetch_http");
  await bucket.put(key, Buffer.from("tampered"), { customMetadata: { sha256: sha, kind: "groupFile" } });
  assert.equal(await reason(stageGroupUpload({ group_id: Number(GROUP), r2Key: key, name: "a" }, media)), "fetch_hash");
});

test("#978: the relay hands NapCat only the link, closes it after the call, and logs each failed step by category", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-upload-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bucket = new Bucket();
  const lines = [];
  let clock = Date.parse("2026-10-20T02:00:00.000Z");
  const media = createMediaUploader({
    endpoint: "https://connector.example/media", key: KEY,
    log: { log() {}, warn: (line) => lines.push(line), error: (line) => lines.push(line) },
    fetch: (url, init) => handleMedia(new Request(url, init), { CONNECTOR_KEY: KEY, MEDIA_BUCKET: bucket }),
    now: () => (clock += 1000),
  });
  assert.deepEqual(media.groupFileStatus(), { lastSentAt: null, lastFailureAt: null, lastFailure: null });
  const { key } = await archived(bucket, "payload");
  const calls = [];
  // NapCat downloads an http link itself (uriToLocalFile in NapCat 4.18.19), then answers.
  let answer = async (params) => { const res = await fetch(params.file); return { code: "OK", status: "ok", retcode: 0, data: { file_id: "f" }, body: await res.text() }; };
  const napcat = Object.assign(new EventEmitter(), {
    connected: true, selfId: 10001,
    async call(_id, action, params, timeoutMs) { calls.push({ action, params, timeoutMs }); return answer(params); },
  });
  const sent = [];
  const up = new Upstream({ url: "ws://x", key: KEY, env: "staging", journal: new Journal(dir), napcat, media, refuse: () => undefined, log: { log() {}, warn: (line) => lines.push(line), error() {} } });
  up.send = (frame) => { sent.push(JSON.parse(JSON.stringify(frame))); return true; };
  const act = (id, params) => up.act({ id, action: "upload_group_file", params: { group_id: Number(GROUP), name: "a.md", ...params }, timeoutMs: 60_000 });

  await act("u1", { r2Key: key });
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].action, calls[0].params.group_id, calls[0].params.name, calls[0].timeoutMs], ["upload_group_file", Number(GROUP), "a.md", 60_000]);
  assert.match(calls[0].params.file, LINK);
  assert.deepEqual([sent[0].code, sent[0].body], ["OK", "payload"]);
  assert.equal(await gone(calls[0].params.file), "closed", "the link is closed after the call");
  assert.equal(media.groupFileStatus().lastSentAt, "2026-10-20T02:00:01.000Z");
  assert.deepEqual(lines, []);

  // No bytes: NapCat is not called; the category reaches the cloud in data (the router keeps only code and data).
  await act("u2", { r2Key: `group-files/${GROUP}/${"0".repeat(64)}` });
  assert.equal(calls.length, 1, "no bytes, no NapCat call");
  assert.deepEqual([sent[1].code, sent[1].data], ["REFUSED", { error: "upload_failed", reason: "fetch_http" }]);
  assert.deepEqual(lines, ["[connector] upload_group_file fetch failed: fetch_http HTTP 404"]);
  assert.deepEqual(media.groupFileStatus().lastFailure, { step: "fetch", reason: "fetch_http", http: 404 });

  // NapCat refuses without downloading. Its text names the link, so only its category is kept.
  lines.length = 0;
  answer = async (params) => ({ code: "REJECTED", status: "failed", retcode: 1200, data: null, [NAPCAT_TEXT]: `识别URL失败, uri= ${params.file}` });
  await act("u3", { r2Key: key });
  assert.deepEqual([sent[2].code, sent[2].retcode, sent[2].data], ["REJECTED", 1200, { error: "upload_failed", reason: "napcat_rejected", retcode: 1200, napcat: "bad_uri", fetched: "no" }]);
  assert.deepEqual(lines, ["[connector] upload_group_file napcat failed: napcat_rejected retcode 1200 (napcat=bad_uri fetched=no)"]);
  assert.deepEqual(media.groupFileStatus().lastFailure, { step: "napcat", reason: "napcat_rejected", retcode: 1200, detail: "napcat=bad_uri fetched=no" });
  assert.equal(media.groupFileStatus().lastFailureAt, "2026-10-20T02:00:03.000Z");
  assert.equal(JSON.stringify([sent, lines, media.groupFileStatus()]).includes(new URL(calls[1].params.file).pathname.slice(1)), false, "the token is not kept");

  // NapCat took the bytes and then timed out: unknown outcome, logged as such, never retried.
  lines.length = 0;
  answer = async (params) => { await (await fetch(params.file)).arrayBuffer(); return { code: "TIMEOUT" }; };
  await act("u4", { r2Key: key });
  assert.equal(calls.length, 3);
  assert.deepEqual([sent[3].code, sent[3].data], ["TIMEOUT", { error: "upload_failed", reason: "napcat_timeout", fetched: "yes" }]);
  assert.deepEqual(lines, ["[connector] upload_group_file napcat failed: napcat_timeout (fetched=yes)"]);
  assert.equal(await gone(calls[2].params.file), "closed");

  // Without mediaUploadUrl there is no /media to read: refused and logged.
  lines.length = 0;
  const bare = new Upstream({ url: "ws://x", key: KEY, env: "staging", journal: new Journal(dir), napcat, media: null, refuse: () => undefined, log: { log() {}, warn: (line) => lines.push(line), error() {} } });
  bare.send = (frame) => { sent.push(JSON.parse(JSON.stringify(frame))); return true; };
  await bare.act({ id: "u5", action: "upload_group_file", params: { group_id: Number(GROUP), r2Key: key, name: "a.md" }, timeoutMs: 60_000 });
  assert.deepEqual([sent[4].code, sent[4].data], ["REFUSED", { error: "upload_failed", reason: "no_media" }]);
  assert.deepEqual(lines, ["[connector] upload_group_file fetch failed: no_media"]);
  assert.equal(calls.length, 3);
});

test("#978: NapCat's error text is sorted into a fixed category", () => {
  assert.equal(napcatErrorKind(undefined), "none");
  assert.equal(napcatErrorKind("识别URL失败, uri= /private/var/x"), "bad_uri");
  assert.equal(napcatErrorKind("下载文件失败: Not Found"), "download");
  assert.equal(napcatErrorKind("fetch failed"), "download");
  assert.equal(napcatErrorKind("文件不存在: /x"), "missing_file");
  assert.equal(napcatErrorKind("EACCES: permission denied, open '/x'"), "permission");
  assert.equal(napcatErrorKind("something else"), "other");
});

// #964: every failed step of get_image leaves one log line (category and HTTP status, never the URL, its query, the key
// or the bytes), the cloud gets the category next to upload_failed, and /health keeps the latest outcome.
test("#964: each failed get_image step is logged by category, the result names it, and the status keeps the latest", async () => {
  const url = "https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=secretfile&rkey=secretrkey";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-cache-"));
  let store = async () => new Response("down", { status: 503 });
  const { media, lines } = urlUploader(new Bucket(), (u) => u.includes("/gone") ? new Response("x", { status: 403 }) : new Response(PNG), dir, (u, init) => store(u, init));
  assert.deepEqual(media.status(), {
    configured: true, cacheRoot: true, lastUploadAt: null, lastFailureAt: null, lastFailure: null,
    cache: { inFlight: 0, oldestMs: 0, timedOut: 0, unreaped: 0, bypassed: false, unhealthy: false },
  });

  // The cache file is missing, the download works, the upload answers 503.
  const failed = await rewriteMediaResult({ ...image(url, path.join(dir, "missing.png")), media });
  assert.deepEqual(failed.data, { url, error: "upload_failed", reason: "upload_http" });
  assert.deepEqual(lines, ["[connector] get_image cache failed: cache_missing", "[connector] get_image upload failed: upload_http HTTP 503"]);
  assert.deepEqual(media.status().lastFailure, { step: "upload", reason: "upload_http", http: 503 });
  assert.equal(media.status().lastFailureAt, "2026-10-19T04:25:01.000Z");

  // The default cache path does not exist, then the download is refused: the HTTP status is logged, not the URL.
  lines.length = 0;
  const gone = await rewriteMediaResult({ ...image("https://gchat.qpic.cn/gone?rkey=secretrkey"), media });
  assert.equal(gone.data.reason, "download_http");
  assert.deepEqual(lines, ["[connector] get_image cache failed: cache_missing",
    "[connector] get_image download failed: download_http HTTP 403 (scheme=https host=qpic upgraded=no hop=0)"]);
  assert.deepEqual(media.status().lastFailure, { step: "download", reason: "download_http", http: 403, detail: "scheme=https host=qpic upgraded=no hop=0" });

  // A thrown upload names the error code only.
  lines.length = 0;
  store = async () => { throw Object.assign(new TypeError("fetch failed https://connector.example/media"), { cause: { code: "ECONNREFUSED" } }); };
  assert.equal((await rewriteMediaResult({ ...image(url, path.join(dir, "missing.png")), media })).data.reason, "upload_error");
  assert.equal(lines.at(-1), "[connector] get_image upload failed: upload_error ECONNREFUSED");

  // No chat to scope the image to: nothing is uploaded, and the line says why.
  lines.length = 0;
  const unscoped = await rewriteMediaResult({ action: "get_image", params: { file: "id" }, result: { code: "OK", data: { url } }, media });
  assert.equal(unscoped.data.r2Key, undefined);
  assert.deepEqual(lines, ["[connector] get_image not uploaded: no_scope"]);

  // A success records its time; the latest failure stays readable next to it.
  store = (u, init) => handleMedia(new Request(u, init), { CONNECTOR_KEY: KEY, MEDIA_BUCKET: new Bucket() });
  const ok = await rewriteMediaResult({ ...image(url, path.join(dir, "missing.png")), media });
  assert.match(ok.data.r2Key, /^group-images\//);
  assert.equal(typeof media.status().lastUploadAt, "string");
  assert.equal(media.status().lastFailure.reason, "no_scope");

  const all = lines.join("\n") + JSON.stringify(media.status());
  for (const secret of ["secretfile", "secretrkey", "rkey", KEY, "connector.example", dir, GROUP]) assert.equal(all.includes(secret), false, secret);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("#964: a failed document upload is logged and counted like an image", async () => {
  const { media, lines } = urlUploader(new Bucket(), () => new Response(PNG), undefined, async () => new Response("no", { status: 401 }));
  const bytes = Buffer.from("doc");
  const out = await rewriteMediaResult({
    action: "qqbot_strict_document_read",
    params: { chat_type: "group", chat_id: GROUP },
    result: { code: "OK", data: { size: bytes.length, base64: bytes.toString("base64") } },
    media,
  });
  assert.equal(out.data.error, "upload_failed");
  assert.deepEqual(lines, ["[connector] qqbot_strict_document_read upload failed: upload_http HTTP 401"]);
  assert.deepEqual(media.status().lastFailure, { step: "upload", reason: "upload_http", http: 401 });
});

// #976: NapCat gives the image bytes in the action result (base64), so the relay needs neither QQ's cache nor its links.
// qqbot_strict_image_read (the reviewed strict patch) checks the image belongs to this group's message; the relay checks
// the bytes again before they reach R2. No result or log line ever carries base64.
const IMAGE_B64 = PNG.toString("base64");
const IMAGE_SHA = createHash("sha256").update(PNG).digest("hex");
const strictImage = (data, params = { group_id: GROUP, message_id: "-77", file: "abc.png" }) =>
  ({ action: "qqbot_strict_image_read", params, result: { code: "OK", status: "ok", data } });

test("#976: a strict image read is checked and uploaded under this group's image key; the result keeps no base64", async () => {
  const { media, asked, uploads, lines } = urlUploader(new Bucket(), () => new Response(PNG));
  const out = await rewriteMediaResult({ ...strictImage({ version: "qqbot-strict-image-v1", size: PNG.length, sha256: IMAGE_SHA, base64: IMAGE_B64 }), media });
  assert.deepEqual(out.data, { version: "qqbot-strict-image-v1", r2Key: `group-images/${GROUP}/${IMAGE_SHA}`, sha256: IMAGE_SHA, size: PNG.length });
  assert.equal(out.status, "ok");
  assert.deepEqual(uploads, ["groupImage"]);
  assert.deepEqual(asked, [], "no QQ link is fetched");
  assert.deepEqual(lines, []);
  assert.equal(typeof media.status().lastUploadAt, "string");
});

test("images and documents near the 15 MB limit pass the base64 check", async () => {
  const { media, lines } = urlUploader(new Bucket(), () => new Response(PNG));
  const bytes = Buffer.concat([PNG, Buffer.alloc(14 * 1024 * 1024, 7)]);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const data = { size: bytes.length, sha256, base64: bytes.toString("base64") };
  const picture = await rewriteMediaResult({ ...strictImage({ version: "qqbot-strict-image-v1", ...data }), media });
  assert.equal(picture.data.r2Key, `group-images/${GROUP}/${sha256}`);
  const file = await rewriteMediaResult({ action: "qqbot_strict_document_read", params: { chat_type: "group", chat_id: GROUP }, result: { code: "OK", data }, media });
  assert.equal(file.data.error, undefined);
  assert.equal(file.data.sha256, sha256);
  assert.deepEqual(lines, []);
});

test("#976: a strict image read with bad bytes, a wrong size or hash, or no group is not uploaded and says why", async () => {
  const { media, uploads, lines } = urlUploader(new Bucket(), () => new Response(PNG));
  const good = { version: "qqbot-strict-image-v1", size: PNG.length, sha256: IMAGE_SHA, base64: IMAGE_B64 };
  const text = Buffer.from("not an image at all");
  const cases = [
    [{ ...good, base64: "%%%" }, "base64_invalid"],
    [{ ...good, size: PNG.length + 1 }, "base64_size"],
    [{ ...good, sha256: "0".repeat(64) }, "base64_hash"],
    [{ ...good, sha256: undefined }, "base64_hash"],
    [{ ...good, base64: text.toString("base64"), size: text.length, sha256: createHash("sha256").update(text).digest("hex") }, "base64_not_image"],
    // Longer than 15 MiB once decoded: refused before decoding.
    [{ ...good, base64: "A".repeat(Math.ceil((15 * 1024 * 1024 + 1) / 3) * 4 + 4), size: 15 * 1024 * 1024 + 3 }, "base64_too_large"],
  ];
  for (const [data, reason] of cases) {
    const out = await rewriteMediaResult({ ...strictImage(data), media });
    assert.deepEqual([out.data.error, out.data.reason, out.data.r2Key, out.data.base64], ["upload_failed", reason, undefined, undefined], reason);
  }
  for (const params of [{ message_id: "1", file: "a" }, { user_id: USER, message_id: "1", file: "a" }]) {
    const out = await rewriteMediaResult({ ...strictImage(good, params), media });
    assert.deepEqual([out.data.reason, out.data.base64], ["no_scope", undefined]);
  }
  assert.deepEqual(uploads, []);
  assert.equal(lines[0], "[connector] qqbot_strict_image_read check failed: base64_invalid");
  assert.equal(lines.at(-1), "[connector] qqbot_strict_image_read not uploaded: no_scope");
  // The patch's own refusal passes through as it is: a fixed code and no bytes.
  const refused = await rewriteMediaResult({ ...strictImage({ version: "qqbot-strict-image-v1", error: "scope_mismatch" }), media });
  assert.deepEqual(refused.data, { version: "qqbot-strict-image-v1", error: "scope_mismatch" });
  const upFailed = urlUploader(new Bucket(), () => new Response(PNG), undefined, async () => new Response("no", { status: 503 }));
  const failed = await rewriteMediaResult({ ...strictImage(good), media: upFailed.media });
  assert.deepEqual(failed.data, { version: "qqbot-strict-image-v1", error: "upload_failed", reason: "upload_http" });
  assert.equal(JSON.stringify([lines, upFailed.lines, media.status()]).includes(IMAGE_B64), false);
});

test("#976: get_image uses base64 in the result before the cache and the link; bad base64 falls back to them", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-cache-"));
  const { media, asked, uploads, lines } = urlUploader(new Bucket(), () => new Response(PNG), dir);
  const url = "https://gchat.qpic.cn/gchatpic_new/1/2-3/0";
  const withBytes = { ...image(url, path.join(dir, "missing.png")) };
  withBytes.result = { code: "OK", data: { ...withBytes.result.data, file_size: String(PNG.length), base64: IMAGE_B64 } };
  const out = await rewriteMediaResult({ ...withBytes, media });
  assert.deepEqual(out.data, { url, r2Key: `group-images/${GROUP}/${IMAGE_SHA}`, sha256: IMAGE_SHA, size: PNG.length });
  assert.deepEqual([asked, lines], [[], []], "neither the cache nor the link is touched");
  // Not an image: logged by category, then the cache (missing) and the link are tried.
  const text = Buffer.from("plain text, not a picture");
  withBytes.result = { code: "OK", data: { ...withBytes.result.data, file_size: String(text.length), base64: text.toString("base64") } };
  const fell = await rewriteMediaResult({ ...withBytes, media });
  assert.equal(fell.data.r2Key, `group-images/${GROUP}/${IMAGE_SHA}`);
  assert.deepEqual(lines, ["[connector] get_image base64 failed: base64_not_image", "[connector] get_image cache failed: cache_missing"]);
  assert.equal(asked.length, 1);
  // A declared size that does not match is refused the same way.
  lines.length = 0;
  withBytes.result = { code: "OK", data: { file_size: "999", base64: IMAGE_B64 } };
  const wrong = await rewriteMediaResult({ ...withBytes, media });
  assert.deepEqual(wrong.data, { error: "upload_failed", reason: "base64_size" });
  assert.deepEqual(uploads, ["groupImage", "groupImage"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("#976: base64 never leaves the relay: no scope, a thrown rewrite, or no media uploader at all", async (t) => {
  const { media } = urlUploader(new Bucket(), () => new Response(PNG));
  const unscoped = await rewriteMediaResult({ action: "get_image", params: { file: "id" }, result: { code: "OK", data: { file: "/x.png", url: "https://gchat.qpic.cn/a", base64: IMAGE_B64 } }, media });
  assert.deepEqual(unscoped.data, { file: "/x.png", url: "https://gchat.qpic.cn/a" });
  const onlyBytes = await rewriteMediaResult({ action: "get_image", params: { file: "id" }, result: { code: "OK", data: { base64: IMAGE_B64 } }, media });
  assert.deepEqual(onlyBytes.data, {});
  const thrown = await rewriteMediaResult({ ...strictImage({ size: PNG.length, sha256: IMAGE_SHA, base64: IMAGE_B64 }), media: { upload: () => { throw new Error("boom"); } } });
  assert.equal(thrown.data.base64, undefined);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-none-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const napcat = Object.assign(new EventEmitter(), {
    connected: true, selfId: 10001,
    async call(_id, action, params) { return { code: "OK", data: { file: "/q/a.png", url: "https://gchat.qpic.cn/a", base64: IMAGE_B64, params, action } }; },
  });
  const sent = [];
  const up = new Upstream({ url: "ws://x", key: KEY, env: "staging", journal: new Journal(dir), napcat, media: null, refuse: () => undefined, log: { log() {}, warn() {}, error() {} } });
  up.send = (frame) => { sent.push(frame); return true; };
  await up.act({ id: "n1", action: "get_image", params: { file: "a", group_id: Number(GROUP) }, timeoutMs: 1000 });
  await up.act({ id: "n2", action: "qqbot_strict_image_read", params: { group_id: GROUP, message_id: "1", file: "a" }, timeoutMs: 1000 });
  assert.equal(JSON.stringify(sent).includes(IMAGE_B64), false);
  assert.equal(sent[0].data.file, "/q/a.png", "without an uploader the rest of the result is unchanged");
  // NapCat gets the strict read's parameters as they are: it needs the group to check the message.
  assert.deepEqual(sent[1].data.params, { group_id: GROUP, message_id: "1", file: "a" });
  // A result after its timeout is only counted by the router: it goes without the bytes too.
  napcat.emit("late", { id: "n3", code: "OK", data: { version: "qqbot-strict-image-v1", size: PNG.length, base64: IMAGE_B64 } });
  assert.deepEqual(sent[2], { type: "late-result", id: "n3", code: "OK", data: { version: "qqbot-strict-image-v1", size: PNG.length } });
});

// #1036: a cloud group's message images are stored when the event arrives, and the event carries the R2 key.
const CLOUD = new Set([GROUP]);
const imageEvent = (message, extra = {}) => ({ post_type: "message", message_type: "group", group_id: Number(GROUP), user_id: Number(USER), self_id: 10001, message_id: -77, message, ...extra });
function captureNapcat(answer) {
  const calls = [];
  return { calls, napcat: Object.assign(new EventEmitter(), { connected: true, selfId: 10001, async call(id, action, params, timeoutMs) { calls.push({ id, action, params, timeoutMs }); return answer(action, params); } }) };
}

test("#1036: only a cloud group's message with images, not from the bot, is captured", () => {
  const pic = [{ type: "text", data: { text: "看" } }, { type: "image", data: { file: "a.png" } }];
  assert.equal(capturableImages(imageEvent(pic), CLOUD, 10001), true);
  assert.equal(capturableImages(imageEvent(pic, { group_id: 20009 }), CLOUD, 10001), false, "another group");
  assert.equal(capturableImages(imageEvent(pic, { user_id: 10001 }), CLOUD, 10001), false, "the bot's own message");
  assert.equal(capturableImages(imageEvent([{ type: "text", data: { text: "x" } }]), CLOUD, 10001), false, "no image");
  assert.equal(capturableImages(imageEvent(pic, { message_type: "private" }), CLOUD, 10001), false);
  assert.equal(capturableImages(imageEvent(pic), new Set(), 10001), false, "no cloud groups");
});

test("#1036: the strict read stores the image and the segment gains r2Key, sha256 and size; get_image is the fallback", async () => {
  const { media, uploads } = urlUploader(new Bucket(), () => new Response(PNG));
  const strict = captureNapcat(() => ({ code: "OK", status: "ok", data: { version: "qqbot-strict-image-v1", size: PNG.length, sha256: IMAGE_SHA, base64: IMAGE_B64 } }));
  const event = imageEvent([{ type: "text", data: { text: "看看" } }, { type: "image", data: { file: "a.png", url: "https://gchat.qpic.cn/x" } }]);
  const out = await captureEventImages(event, { napcat: strict.napcat, media, log: { warn() {} } });
  assert.deepEqual(out.message[1].data, { file: "a.png", url: "https://gchat.qpic.cn/x", r2Key: `group-images/${GROUP}/${IMAGE_SHA}`, sha256: IMAGE_SHA, size: PNG.length });
  assert.deepEqual(out.message[0], event.message[0]);
  assert.equal(event.message[1].data.r2Key, undefined, "the journal's event is not changed");
  assert.deepEqual(strict.calls.map(c => [c.action, c.params]), [["qqbot_strict_image_read", { group_id: GROUP, message_id: "-77", file: "a.png" }]]);
  assert.match(strict.calls[0].id, /^capture:/);
  assert.deepEqual(uploads, ["groupImage"]);
  assert.equal(JSON.stringify(out).includes(IMAGE_B64), false);
  // No patch: NapCat rejects the strict read, and get_image's base64 is stored instead.
  const old = captureNapcat((action) => action === "qqbot_strict_image_read" ? { code: "REJECTED", retcode: 1404 } : { code: "OK", data: { file: "/q/a.png", base64: IMAGE_B64 } });
  const fell = await captureEventImages(event, { napcat: old.napcat, media, log: { warn() {} } });
  assert.equal(fell.message[1].data.r2Key, `group-images/${GROUP}/${IMAGE_SHA}`);
  assert.deepEqual(old.calls.map(c => [c.action, c.params]), [["qqbot_strict_image_read", { group_id: GROUP, message_id: "-77", file: "a.png" }], ["get_image", { file: "a.png" }]]);
});

test("#1036: an image that is not stored says why, by category, and over 15 MB is never stored", async () => {
  const { media, uploads } = urlUploader(new Bucket(), () => new Response("no", { status: 400 }));
  const lines = [];
  // staging today: no strict patch, the cache unreadable, the link answering 400.
  const staging = captureNapcat((action) => action === "qqbot_strict_image_read" ? { code: "REJECTED", retcode: 1404 } : { code: "OK", data: { file: "/q/a.png", url: "https://gchat.qpic.cn/x?rkey=secret" } });
  const two = imageEvent([{ type: "image", data: { file: "a.png" } }, { type: "image", data: { file_id: "b.png" } }]);
  const out = await captureEventImages(two, { napcat: staging.napcat, media, log: { warn: (l) => lines.push(l) } });
  assert.deepEqual(out.message.map(s => [s.data.r2Error, s.data.r2Strict]), [["download_http", "napcat_rejected"], ["download_http", "napcat_rejected"]]);
  assert.equal(out.message[0].data.r2Key, undefined);
  // One image at a time: the strict patch answers a second request at once with busy.
  assert.deepEqual(staging.calls.map(c => `${c.action}:${c.params.file}`), ["qqbot_strict_image_read:a.png", "get_image:a.png", "qqbot_strict_image_read:b.png", "get_image:b.png"]);
  assert.deepEqual(lines.filter(l => l.includes("capture")), ["[connector] image capture failed: download_http (strict napcat_rejected)", "[connector] image capture failed: download_http (strict napcat_rejected)"]);
  assert.equal(lines.join("").includes("rkey"), false);
  const big = Buffer.alloc(15 * 1024 * 1024 + 1).toString("base64");
  const huge = captureNapcat((action) => action === "qqbot_strict_image_read" ? { code: "OK", data: { size: 15 * 1024 * 1024 + 1, sha256: "a".repeat(64), base64: big } } : { code: "TIMEOUT" });
  const tooBig = await captureEventImages(imageEvent([{ type: "image", data: { file: "a.png" } }]), { napcat: huge.napcat, media, log: { warn() {} } });
  assert.deepEqual([tooBig.message[0].data.r2Error, tooBig.message[0].data.r2Strict], ["napcat_timeout", "base64_too_large"]);
  assert.deepEqual(uploads, []);
  // A message id NapCat did not give: get_image only.
  const plain = captureNapcat(() => ({ code: "NOT_CONNECTED" }));
  const noId = await captureEventImages(imageEvent([{ type: "image", data: { file: "a.png" } }], { message_id: undefined }), { napcat: plain.napcat, media, log: { warn() {} } });
  assert.deepEqual(plain.calls.map(c => c.action), ["get_image"]);
  assert.equal(noId.message[0].data.r2Error, "napcat_not_connected");
});

test("#1036: an event waits for its images at most the capture wait, and later events never pass it", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-hold-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const journal = new Journal(dir);
  const never = captureNapcat(() => new Promise(() => {}));
  const up = new Upstream({ url: "ws://x", key: KEY, env: "staging", journal, napcat: never.napcat, media: {}, refuse: () => undefined, log: { log() {}, warn() {}, error() {} } });
  const sent = [];
  up.ready = true;
  up.send = (frame) => { sent.push(frame); return true; };
  const first = journal.append(imageEvent([{ type: "image", data: { file: "a.png" } }]));
  up.hold(first.seq, captureEventImages(first.event, { napcat: never.napcat, media: {}, log: { warn() {} }, waitMs: 30 }));
  journal.append({ post_type: "message", message_type: "group", group_id: Number(GROUP), message_id: 2, message: [{ type: "text", data: { text: "后一条" } }] });
  up.notify();
  assert.deepEqual(sent, [], "nothing leaves while the first event's image is read");
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(sent.map(f => f.seq), [first.seq, first.seq + 1]);
  assert.equal(sent[0].event.message[0].data.r2Error, "capture_timeout");
  assert.equal(sent[1].event.message[0].data.text, "后一条");
  // A late NapCat answer to a capture is not the router's action.
  const frames = [];
  up.send = (frame) => { frames.push(frame); return true; };
  never.napcat.emit("late", { id: "capture:-77:0", code: "OK", data: {} });
  never.napcat.emit("late", { id: "a9", code: "OK", data: {} });
  assert.deepEqual(frames.map(f => f.id), ["a9"]);
  // A reconnect resends the stored version of an event that was not acked yet.
  up.lastSent = journal.ackedUpTo;
  up.pump();
  assert.equal(frames.at(-2).event.message[0].data.r2Error, "capture_timeout");
  journal.ack(first.seq + 1);
  up.pump();
  assert.equal(up.held.size, 0);
});

test("#1691: readCachedFile stays inside the root and reports a missing or non-file path", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cache-file-"));
  const outside = path.join(os.tmpdir(), `cache-outside-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(path.join(dir, "a.png"), "abc");
    fs.writeFileSync(outside, "xyz");
    fs.symlinkSync(outside, path.join(dir, "link"));
    fs.mkdirSync(path.join(dir, "sub"));
    assert.equal((await readCachedFile(dir, path.join(dir, "a.png"), 100)).toString(), "abc");
    assert.equal((await readCachedFile(dir, path.join(dir, "a.png"), 3)).toString(), "abc");
    await assert.rejects(readCachedFile(dir, path.join(dir, "a.png"), 2), (e) => e.reason === "cache_too_large");
    await assert.rejects(readCachedFile(dir, path.join(dir, "missing.png"), 100), (e) => e.reason === "cache_missing");
    await assert.rejects(readCachedFile(dir, path.join(dir, "sub"), 1024 * 1024), (e) => e.reason === "cache_not_file");
    await assert.rejects(readCachedFile(dir, path.join(dir, "link"), 100), (e) => e.reason === "cache_outside_root");
    await assert.rejects(readCachedFile(dir, "relative.png", 100), (e) => e.reason === "cache_bad_path");
    assert.equal(await readCachedFile(undefined, path.join(dir, "a.png"), 100), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { force: true });
  }
});

test("#1691: the cache worker returns bytes for a file inside the root and a category for one outside", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cache-worker-"));
  const outside = path.join(os.tmpdir(), `cache-worker-out-${process.pid}-${Date.now()}`);
  fs.writeFileSync(outside, "xyz");
  const reader = createCacheReader({ cacheRoot: dir, timeoutMs: 2_000 });
  try {
    fs.writeFileSync(path.join(dir, "a.png"), "abc");
    assert.equal((await reader.read(path.join(dir, "a.png"), 100)).toString(), "abc");
    const escaped = await reader.read(outside, 100).then(() => null, (e) => e);
    assert.equal(escaped.reason, "cache_outside_root");
    const missing = await reader.read(path.join(dir, "nope.png"), 100).then(() => null, (e) => e);
    assert.equal(missing.reason, "cache_missing");
    assert.equal(reader.stats().timedOut, 0);
    assert.equal(reader.stats().unhealthy, false);
  } finally {
    reader.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { force: true });
  }
});

class HangingChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new EventEmitter();
    this.stdin = { end() {}, on() {} };
    this.killed = null;
    this.dieOnKill = false;
  }
  kill(sig) {
    this.killed = sig;
    if (this.dieOnKill) this.emit("close", null, sig);
  }
}

test("#1691: repeated cache timeouts are killed and then the cache is bypassed", async () => {
  const children = [];
  const lines = [];
  const reader = createCacheReader({
    cacheRoot: "/var/empty",
    timeoutMs: 30,
    stuckMs: 10_000,
    killGraceMs: 10_000,
    bypassAfter: 2,
    bypassMs: 60_000,
    log: { warn: (line) => lines.push(line) },
    spawnImpl() {
      const child = new HangingChild();
      child.dieOnKill = true;
      children.push(child);
      return child;
    },
  });
  assert.equal((await reader.read("/var/empty/a", 10).then(() => null, (e) => e)).reason, "cache_timeout");
  assert.equal(children[0].killed, "SIGKILL");
  assert.equal(reader.stats().timedOut, 1);
  assert.equal(reader.stats().bypassed, false);
  assert.equal((await reader.read("/var/empty/b", 10).then(() => null, (e) => e)).reason, "cache_timeout");
  assert.equal(reader.stats().bypassed, true);
  assert.deepEqual(lines, ["[connector] cache reads bypassed after repeated timeouts"]);
  const spawned = children.length;
  assert.equal((await reader.read("/var/empty/c", 10).then(() => null, (e) => e)).reason, "cache_bypassed");
  assert.equal(children.length, spawned, "a bypassed read does not spawn");
  reader.stop();
});

test("#1691: a child that survives SIGKILL is unhealthy, and another read does not queue behind it", async () => {
  const children = [];
  let now = 1_000;
  const reader = createCacheReader({
    cacheRoot: "/var/empty",
    timeoutMs: 20,
    stuckMs: 10_000,
    killGraceMs: 50,
    maxInFlight: 1,
    bypassAfter: 100,
    now: () => now,
    spawnImpl() {
      const child = new HangingChild();
      children.push(child);
      return child;
    },
  });
  const hung = reader.read("/var/empty/a", 10);
  assert.equal(reader.stats().inFlight, 1);
  assert.equal((await reader.read("/var/empty/b", 10).then(() => null, (e) => e)).reason, "cache_busy");
  assert.equal((await hung.then(() => null, (e) => e)).reason, "cache_timeout");
  assert.equal(children[0].killed, "SIGKILL");
  assert.equal(reader.stats().unhealthy, false, "the kill grace has not elapsed");
  now += 50;
  const stuck = reader.stats();
  assert.equal(stuck.unreaped, 1);
  assert.equal(stuck.inFlight, 1);
  assert.equal(stuck.unhealthy, true);
  assert.equal(healthHttpStatus({ cache: stuck }), 503);
  assert.equal(healthHttpStatus({ configured: false }), 200);
  assert.equal(healthHttpStatus(undefined), 200);
  children[0].emit("close", null, "SIGKILL");
  assert.equal(reader.stats().inFlight, 0);
  assert.equal(reader.stats().unreaped, 0);
  assert.equal(reader.stats().unhealthy, false);
  assert.equal(healthHttpStatus({ cache: reader.stats() }), 200);
});
