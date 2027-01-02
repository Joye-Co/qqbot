// Turns NapCat's local path or base64 action result into an R2 reference (#329).
// #976: image bytes come from NapCat itself, as base64 in the result: qqbot_strict_image_read (the reviewed strict patch)
// checks the image belongs to that group message. get_image uses base64 in its result
// first too, then the local cache file (needs a readable QQ container), and last the QQ image URL, on QQ's image hosts
// only, requested like the bot does (#933, #972).
// Base64 never leaves this process: not in a result to the cloud, not in a log line.
// #1036: a cloud group's message images are stored when the event arrives (captureEventImages): the event goes on
// with r2Key / sha256 / size, or r2Error, on each image segment. Read actions still upload as before.
// Upload uses HTTP PUT to the connector Worker, never the routing WebSocket.
// #964: each failed step is one log line with a fixed category and the HTTP status or error code, never a URL, path,
// key or bytes. The cloud gets the category as `reason` next to upload_failed; /health shows the latest outcome.
// #1691: a mediaCacheRoot read runs in a child process. open() of QQ's container can block forever in the kernel;
// doing it on this process's libuv pool stalls the upstream socket.
// upload_group_file (#882, #978): the bytes come from /media and NapCat downloads them once from a 127.0.0.1 link.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import path from "node:path";
import { createCacheReader } from "./cache-read.js";
import { CODES } from "../lib/protocol.js";
import { NAPCAT_TEXT } from "./napcat.js";
import { FILE_BYTES, IMAGE_BYTES, mediaKeyMatches, mediaObjectKey, parseMediaKey, scopeIdOk } from "../lib/media-keys.js";

const KIND_BY_NAME = {
  "group-file": "groupFile",
  "group-image": "groupImage",
  "private-file": "privateFile",
  "private-image": "privateImage",
};

/** get_image does not need the chat id; NapCat only sees the file selector. The strict image read keeps its group. */
export function napcatParams(action, params) {
  if (action !== "get_image" || !params || typeof params !== "object") return params;
  const { group_id, user_id, ...rest } = params;
  return rest;
}

function imageScope(params) {
  if (scopeIdOk(String(params?.group_id ?? ""))) return { kind: "group", id: String(params.group_id) };
  if (scopeIdOk(String(params?.user_id ?? ""))) return { kind: "private", id: String(params.user_id) };
  return null;
}

function documentScope(params) {
  const id = String(params?.chat_id ?? "");
  if (!scopeIdOk(id)) return null;
  if (params?.chat_type === "private") return { kind: "private", id };
  if (params?.chat_type === "group") return { kind: "group", id };
  return null;
}

/** A failed step of a media read: a fixed category, and the HTTP status or error code when there is one. */
export class MediaFailure extends Error {
  constructor(reason, { http, code, retcode } = {}) {
    super(reason);
    this.reason = reason;
    if (http) this.http = http;
    if (code) this.code = code;
    if (Number.isSafeInteger(retcode)) this.retcode = retcode;
  }
}

/** Only a thrown error's code or name: its message can carry a URL or a path. */
function errorCode(e) {
  const code = e?.cause?.code ?? e?.code ?? e?.name;
  return typeof code === "string" && /^[A-Za-z_]{1,40}$/.test(code) ? code : undefined;
}

/** A thrown value as a MediaFailure; anything else (a bug, a test fake) is the step's generic category. */
const asFailure = (e, reason) => e instanceof MediaFailure ? e : new MediaFailure(reason, { code: errorCode(e) });

/** Null without a cache root (since #933 the URL is then the source). Throws MediaFailure otherwise. */
async function readCached(cacheRoot, file, maxBytes, reader) {
  if (typeof cacheRoot !== "string" || !path.isAbsolute(cacheRoot)) return null;
  if (typeof file !== "string" || !path.isAbsolute(file)) throw new MediaFailure("cache_bad_path");
  if (!reader) throw new MediaFailure("cache_unreadable");
  try {
    return await reader.read(file, maxBytes);
  } catch (e) {
    if (e instanceof MediaFailure) throw e;
    // Only the child's errno. errorCode() also falls back to the Error name, which is not a disk error.
    const code = typeof e?.code === "string" && /^[A-Za-z_]{1,40}$/.test(e.code) ? e.code : undefined;
    const reason = typeof e?.reason === "string" && /^[a-z0-9_]{1,40}$/.test(e.reason) ? e.reason : "cache_unreadable";
    throw new MediaFailure(reason, { code });
  }
}

/** QQ's image hosts: qpic.cn, qq.com and qq.com.cn, and their subdomains. Nothing else is downloaded. */
const QQ_IMAGE_HOST = /(?:^|\.)(?:qpic\.cn|qq\.com|qq\.com\.cn)$/i;
const MAX_REDIRECTS = 3;
const DOWNLOAD_MS = 15_000;
/** #972: the bot's User-Agent (src/vision.ts toDataUrl). With Node's default and http forced to https, QQ answered 400. */
const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36";
/** Failures after which an http link is tried again over https on the same host. */
const RETRY_HTTPS = new Set(["download_http", "download_error"]);

/** http or https on a QQ image host, without credentials or a port; an escaped `&amp;` is restored first (#972). */
export function qqImageUrl(raw) {
  let url;
  try { url = new URL(String(raw).replaceAll("&amp;", "&")); } catch { return null; }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.port || !QQ_IMAGE_HOST.test(url.hostname)) return null;
  return url;
}

/** Which kind of QQ host, for logs: never the host name itself. */
const hostKind = (url) => /(?:^|\.)qpic\.cn$/i.test(url.hostname) ? "qpic" : /(?:^|\.)nt\.qq\.com\.cn$/i.test(url.hostname) ? "nt" : "qq";
const answer = (failure) => failure.http ? `HTTP_${failure.http}` : failure.code ?? failure.reason;

function imageBytes(bytes) {
  const head = (n) => String.fromCharCode(...bytes.subarray(0, n));
  return [137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => bytes[i] === b) || (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
    || /^GIF8[79]a$/.test(head(6)) || (head(4) === "RIFF" && String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP") || head(2) === "BM";
}

/**
 * The image at a QQ URL, requested like the bot does: its User-Agent, an http link as given, then over https when
 * that answers with an error or does not connect (#972). Redirects are followed by hand and each hop must be a QQ
 * image host. Throws MediaFailure; its `detail` names the scheme, host kind, retry and hop, never the URL.
 */
async function downloadImage(raw, maxBytes, fetchImpl) {
  const url = qqImageUrl(raw);
  if (!url) throw new MediaFailure("url_not_allowed");
  const signal = AbortSignal.timeout(DOWNLOAD_MS);
  const tries = [url];
  if (url.protocol === "http:") tries.push(Object.assign(new URL(url.href), { protocol: "https:" }));
  let first = null;
  for (const [i, start] of tries.entries()) {
    const at = { hop: 0, url: start };
    try { return await fetchImage(at, maxBytes, fetchImpl, signal); } catch (e) {
      const failure = e instanceof MediaFailure ? e : new MediaFailure(e?.name === "TimeoutError" ? "download_timeout" : "download_error", { code: errorCode(e) });
      failure.detail = `scheme=${url.protocol.slice(0, -1)} host=${hostKind(at.url)} upgraded=${i > 0 ? "yes" : "no"} hop=${at.hop}${first ? ` first=${answer(first)}` : ""}`;
      if (i + 1 < tries.length && RETRY_HTTPS.has(failure.reason)) { first = failure; continue; }
      throw failure;
    }
  }
}

/** One request chain from `at.url`; `at` keeps the current hop and its URL for the failure's detail. */
async function fetchImage(at, maxBytes, fetchImpl, signal) {
  for (; at.hop <= MAX_REDIRECTS; at.hop++) {
    const res = await fetchImpl(at.url.href, { redirect: "manual", signal, headers: { "user-agent": USER_AGENT } });
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get("location");
      await res.body?.cancel();
      const url = next ? qqImageUrl(new URL(next, at.url).href) : null;
      if (!url) throw new MediaFailure("download_redirect", { http: res.status });
      if (at.hop === MAX_REDIRECTS) break;
      at.url = url;
      continue;
    }
    if (!res.ok || !res.body) { await res.body?.cancel(); throw new MediaFailure("download_http", { http: res.status }); }
    const length = Number(res.headers.get("content-length"));
    if (Number.isFinite(length) && length > maxBytes) { await res.body.cancel(); throw new MediaFailure("download_too_large"); }
    const chunks = [];
    let total = 0;
    for await (const chunk of res.body) {
      total += chunk.byteLength;
      if (total > maxBytes) throw new MediaFailure("download_too_large");
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    if (bytes.length > 0 && imageBytes(bytes)) return bytes;
    throw new MediaFailure("download_not_image");
  }
  throw new MediaFailure("download_redirect");
}

/** #976: decoded, 15 MiB is at most this many base64 characters; anything longer is refused before decoding. */
const IMAGE_BASE64_CHARS = Math.ceil(IMAGE_BYTES / 3) * 4;
const sha256Of = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** NapCat's declared size: a number, or get_image's decimal-string file_size. Undefined when there is none. */
function declaredSize(value) {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d{1,12}$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * #976: the image bytes NapCat put in an action result, checked like a download: at most 15 MiB, the declared size,
 * the sha256 when given (the strict read always gives one), and an image format. Throws MediaFailure.
 */
function imageFromBase64(data, { size, hashRequired }) {
  const text = data.base64;
  if (typeof text !== "string" || !text) throw new MediaFailure("base64_invalid");
  if (text.length > IMAGE_BASE64_CHARS) throw new MediaFailure("base64_too_large");
  const bytes = decodeBase64(text);
  if (!bytes) throw new MediaFailure("base64_invalid");
  if (bytes.length > IMAGE_BYTES) throw new MediaFailure("base64_too_large");
  if (size !== undefined && bytes.length !== size) throw new MediaFailure("base64_size");
  if ((hashRequired || typeof data.sha256 === "string") && data.sha256 !== sha256Of(bytes)) throw new MediaFailure("base64_hash");
  if (!imageBytes(bytes)) throw new MediaFailure("base64_not_image");
  return bytes;
}

/** The result's data without base64; anything else as it was. */
function dropBase64(data) {
  if (!data || typeof data !== "object" || !("base64" in data)) return data;
  const { base64, ...rest } = data;
  return rest;
}

const IMAGE_ACTIONS = new Set(["get_image", "qqbot_strict_image_read"]);

/** #976: with no uploader configured an image result goes to the cloud as NapCat gave it, except the bytes. */
export function withoutImageBytes(action, result) {
  return IMAGE_ACTIONS.has(action) && result?.data ? { ...result, data: dropBase64(result.data) } : result;
}

/** A result that arrived after its timeout: the router only counts it, so the bytes never go (#976). */
export const lateResult = (result) => result?.data ? { ...result, data: dropBase64(result.data) } : result;

function stripBytes(data) {
  const { base64, file, path: filePath, ...rest } = data;
  return rest;
}

function withoutBytes(data, error) {
  if (!data || typeof data !== "object") return { error };
  const { base64, file, path: filePath, ...rest } = data;
  return { ...rest, error: rest.error ?? error };
}

/**
 * @param {object} o
 * @param {string} o.endpoint  https://…/media
 * @param {string} o.key       CONNECTOR_KEY
 * @param {string} [o.cacheRoot] absolute directory NapCat image files must stay inside
 * @param {{ read: Function, stats: Function, stop?: Function }} [o.cacheReader] replaces the child-process reader (tests)
 * @param {typeof fetch} [o.imageFetch] downloads QQ image URLs (tests)
 * @param {{ warn?: (line: string) => void }} [o.log] one line per failed step (#964)
 */
export function createMediaUploader({ endpoint, key, cacheRoot, cacheReader, fetch: fetchImpl = globalThis.fetch, imageFetch = globalThis.fetch, log = console, now = Date.now }) {
  const reader = cacheReader ?? (typeof cacheRoot === "string" && path.isAbsolute(cacheRoot) ? createCacheReader({ cacheRoot, log }) : null);
  const state = { lastUploadAt: null, lastFailureAt: null, lastFailure: null };
  const sends = { lastSentAt: null, lastFailureAt: null, lastFailure: null };
  const failureRecord = (step, failure) => ({
    step, reason: failure.reason, ...(failure.http ? { http: failure.http } : {}), ...(failure.retcode !== undefined ? { retcode: failure.retcode } : {}),
    ...(failure.code ? { code: failure.code } : {}), ...(failure.detail ? { detail: failure.detail } : {}),
  });
  return {
    cacheRoot,
    /** /health (#964, #1691): uploads, the latest failure, and cache reads still running in a child. */
    status: () => ({
      configured: true, cacheRoot: typeof cacheRoot === "string", ...state, lastFailure: state.lastFailure && { ...state.lastFailure },
      ...(reader ? { cache: reader.stats() } : {}),
    }),
    /** Kills cache-read children. The relay calls this on shutdown so a stuck open does not outlive it. */
    close() { try { reader?.stop?.(); } catch { /* already stopped */ } },
    /** /health (#978): the latest upload_group_file sent, and the latest that was not. */
    groupFileStatus: () => ({ ...sends, lastFailure: sends.lastFailure && { ...sends.lastFailure } }),
    /** One log line per failed step: the category and the HTTP status, NapCat's retcode or the error code. */
    note(action, step, failure) {
      const number = failure.http ? ` HTTP ${failure.http}` : failure.retcode !== undefined ? ` retcode ${failure.retcode}` : failure.code ? ` ${failure.code}` : "";
      const detail = number + (failure.detail ? ` (${failure.detail})` : "");
      log.warn?.(`[connector] ${action} ${step === "scope" ? "not uploaded" : `${step} failed`}: ${failure.reason}${detail}`);
    },
    /** How a read ended: null after an upload, else the failure that left it without an r2Key. */
    outcome(step, failure) {
      const at = new Date(now()).toISOString();
      if (!failure) { state.lastUploadAt = at; return; }
      state.lastFailureAt = at;
      state.lastFailure = { step, reason: failure.reason, ...(failure.http ? { http: failure.http } : {}), ...(failure.detail ? { detail: failure.detail } : {}) };
    },
    /** How an upload_group_file ended: null when NapCat answered OK, else the step that failed. */
    sendOutcome(step, failure) {
      const at = new Date(now()).toISOString();
      if (!failure) { sends.lastSentAt = at; return; }
      sends.lastFailureAt = at;
      sends.lastFailure = failureRecord(step, failure);
    },
    readCached: (file, maxBytes) => readCached(cacheRoot, file, maxBytes, reader),
    download: (url, maxBytes) => downloadImage(url, maxBytes, imageFetch),
    /** #882: one group file from /media, checked against the hash in its key. Throws MediaFailure when it is missing or wrong. */
    async fetchGroupFile(groupId, r2Key) {
      if (!scopeIdOk(groupId) || !mediaKeyMatches(r2Key, { kind: "group", id: groupId }, "file")) throw new MediaFailure("fetch_bad_key");
      let res;
      try {
        res = await fetchImpl(endpoint, {
          method: "GET",
          headers: { authorization: `Bearer ${key}`, "x-qqbot-media-key": r2Key, "x-qqbot-media-scope": groupId, "x-qqbot-media-scope-kind": "group" },
        });
      } catch (e) { throw new MediaFailure("fetch_error", { code: errorCode(e) }); }
      if (!res.ok) { await res.body?.cancel?.(); throw new MediaFailure("fetch_http", { http: res.status }); }
      const length = Number(res.headers.get("content-length"));
      if (Number.isFinite(length) && length > FILE_BYTES) { await res.body?.cancel?.(); throw new MediaFailure("fetch_too_large"); }
      let bytes;
      try { bytes = Buffer.from(await res.arrayBuffer()); } catch (e) { throw new MediaFailure("fetch_error", { code: errorCode(e) }); }
      if (!bytes.length) throw new MediaFailure("fetch_empty");
      if (bytes.length > FILE_BYTES) throw new MediaFailure("fetch_too_large");
      if (createHash("sha256").update(bytes).digest("hex") !== parseMediaKey(r2Key).sha256) throw new MediaFailure("fetch_hash");
      return bytes;
    },
    /** Fetch one group image from /media, checking scope, byte limit, sha256, and image magic bytes. */
    async fetchGroupImage(groupId, r2Key) {
      if (!scopeIdOk(groupId) || !mediaKeyMatches(r2Key, { kind: "group", id: groupId }, "image")) throw new MediaFailure("fetch_bad_key");
      let res;
      try {
        res = await fetchImpl(endpoint, {
          method: "GET",
          headers: { authorization: `Bearer ${key}`, "x-qqbot-media-key": r2Key, "x-qqbot-media-scope": groupId, "x-qqbot-media-scope-kind": "group" },
        });
      } catch (e) { throw new MediaFailure("fetch_error", { code: errorCode(e) }); }
      if (!res.ok) { await res.body?.cancel?.(); throw new MediaFailure("fetch_http", { http: res.status }); }
      const length = Number(res.headers.get("content-length"));
      if (Number.isFinite(length) && length > IMAGE_BYTES) { await res.body?.cancel?.(); throw new MediaFailure("fetch_too_large"); }
      let bytes;
      try { bytes = Buffer.from(await res.arrayBuffer()); } catch (e) { throw new MediaFailure("fetch_error", { code: errorCode(e) }); }
      if (!bytes.length) throw new MediaFailure("fetch_empty");
      if (bytes.length > IMAGE_BYTES) throw new MediaFailure("fetch_too_large");
      if (createHash("sha256").update(bytes).digest("hex") !== parseMediaKey(r2Key).sha256) throw new MediaFailure("fetch_hash");
      if (!imageBytes(bytes)) throw new MediaFailure("fetch_not_image");
      return bytes;
    },
    async upload({ kind, scopeId, bytes }) {
      const name = KIND_BY_NAME[kind] ? kind : null;
      if (!name) throw new MediaFailure("upload_bad_request");
      let res;
      try {
        res = await fetchImpl(endpoint, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${key}`,
            "content-type": "application/octet-stream",
            "x-qqbot-media-kind": KIND_BY_NAME[name],
            "x-qqbot-media-scope": scopeId,
          },
          body: bytes,
        });
      } catch (e) { throw new MediaFailure("upload_error", { code: errorCode(e) }); }
      if (!res.ok) { await res.body?.cancel?.(); throw new MediaFailure("upload_http", { http: res.status }); }
      const body = await res.json().catch(() => null);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const expected = mediaObjectKey(KIND_BY_NAME[name], scopeId, sha256);
      if (!body || body.r2Key !== expected || body.sha256 !== sha256 || body.size !== bytes.length || body.url) throw new MediaFailure("upload_bad_response");
      return { r2Key: body.r2Key, sha256: body.sha256, size: body.size };
    },
  };
}

/** Longer than the router's 60 s action ceiling; the caller closes the link sooner, when NapCat answers. */
const LINK_MS = 75_000;

/**
 * #978: `bytes` at http://127.0.0.1:<random port>/<256-bit token>, for NapCat's upload_group_file to download. NapCat may
 * run as another macOS user and cannot read this user's private temp files; loopback TCP is not per user. Served to the
 * first GET of the exact path only, then the listener closes. `fetched()` is "no", "partial" or "yes".
 * No file on disk, no world-readable directory, no base64 over the WebSocket.
 */
export async function serveOnce(bytes, { ttlMs = LINK_MS } = {}) {
  const token = randomBytes(32).toString("base64url");
  const expected = Buffer.from(`/${token}`);
  let fetched = "no";
  const server = http.createServer((req, res) => {
    const got = Buffer.from(String(req.url ?? ""));
    if (req.method !== "GET" || fetched !== "no" || got.length !== expected.length || !timingSafeEqual(got, expected)) {
      res.writeHead(404, { connection: "close" }).end();
      return;
    }
    fetched = "partial";
    server.close();
    res.on("finish", () => { fetched = "yes"; });
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(bytes.length), "cache-control": "no-store", connection: "close" });
    res.end(bytes);
  });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
  } catch (e) { throw new MediaFailure("serve_error", { code: errorCode(e) }); }
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  };
  const timer = setTimeout(close, ttlMs);
  timer.unref?.();
  return { url: `http://127.0.0.1:${server.address().port}/${token}`, fetched: () => fetched, close };
}

/**
 * #882: the cloud's upload_group_file carries { group_id, r2Key, name } (lib/mode.js refuses anything else). The bytes
 * come from /media and are served once on 127.0.0.1 (#978); the caller closes the link after the call, sent or not.
 * A `file` from the cloud is never used: it would name a path on this machine. Throws MediaFailure.
 */
export async function stageGroupUpload(params, media) {
  if (!media || typeof media.fetchGroupFile !== "function") throw new MediaFailure("no_media");
  if ("file" in (params ?? {}) || typeof params?.name !== "string") throw new MediaFailure("bad_request");
  const groupId = String(params.group_id ?? "");
  const bytes = await media.fetchGroupFile(groupId, params.r2Key);
  const link = await serveOnce(bytes);
  return { params: { group_id: Number(groupId), file: link.url, name: params.name }, fetched: link.fetched, cleanup: link.close };
}

/** NapCat's error text as a fixed category; the text itself can name the link or a path and is never kept. */
const NAPCAT_ERROR_KINDS = [
  ["bad_uri", /识别URL失败/],
  ["missing_file", /文件不存在|ENOENT|no such file/i],
  ["permission", /EACCES|EPERM|permission/i],
  ["download", /下载|fetch failed|ECONNREFUSED|ECONNRESET|socket/i],
  ["timeout", /超时|timeout|timed out/i],
];
export function napcatErrorKind(text) {
  if (typeof text !== "string" || !text) return "none";
  return NAPCAT_ERROR_KINDS.find(([, pattern]) => pattern.test(text))?.[0] ?? "other";
}

const NAPCAT_FAILURES = { [CODES.REJECTED]: "napcat_rejected", [CODES.TIMEOUT]: "napcat_timeout", [CODES.CONNECTION_CLOSED]: "napcat_closed", [CODES.NOT_CONNECTED]: "napcat_not_connected" };

/** The `data` of a failed upload: the step's category and NapCat's numbers, the shape see_image gets (#964). */
function uploadFailed(failure) {
  return { error: "upload_failed", reason: failure.reason, ...(failure.retcode !== undefined ? { retcode: failure.retcode } : {}), ...(failure.fields ?? {}) };
}

/**
 * #978: one upload_group_file from the router. Every failed step (fetch: the bytes from /media; serve: the local link;
 * napcat: NapCat's answer) is one log line and the latest /health record, with categories and numbers only.
 * NapCat is called at most once; a failure is never retried here.
 */
export async function uploadGroupFile({ id, params, timeoutMs }, napcat, media, log = console) {
  const fail = (step, failure) => {
    if (media?.note) media.note("upload_group_file", step, failure);
    else log.warn?.(`[connector] upload_group_file ${step} failed: ${failure.reason}`);
    media?.sendOutcome?.(step, failure);
  };
  let staged;
  try { staged = await stageGroupUpload(params, media); } catch (e) {
    const failure = asFailure(e, "fetch_error");
    fail(failure.reason === "serve_error" ? "serve" : "fetch", failure);
    return { code: CODES.REFUSED, error: "upload_unavailable", data: uploadFailed(failure) };
  }
  let result;
  try { result = await napcat.call(id, "upload_group_file", staged.params, timeoutMs); }
  finally { try { staged.cleanup(); } catch {} }
  if (result?.code === CODES.OK) { media.sendOutcome?.("napcat", null); return result; }
  const kind = result?.code === CODES.REJECTED ? napcatErrorKind(result[NAPCAT_TEXT]) : undefined;
  const fields = { ...(kind ? { napcat: kind } : {}), fetched: staged.fetched() };
  const failure = new MediaFailure(NAPCAT_FAILURES[result?.code] ?? "napcat_error", { retcode: result?.retcode });
  failure.fields = fields;
  failure.detail = Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(" ");
  fail("napcat", failure);
  return { ...result, data: uploadFailed(failure) };
}

/** True when `send_group_msg` carries at least one `image` segment that needs media resolution. */
export function hasGroupMessageImages(params) {
  return Array.isArray(params?.message) && params.message.some((seg) => seg && typeof seg === "object" && seg.type === "image");
}

/**
 * Resolves cloud `image` segments (`{ type: "image", data: { r2Key } }`) from `/media` and passes them to NapCat
 * as in-memory `base64://...` on localhost, so raw image bytes never cross the WebSocket and host paths are never accepted.
 */
export async function sendGroupMsgWithMedia({ id, params, timeoutMs }, napcat, media, log = console) {
  const fail = (step, failure) => {
    if (media?.note) media.note("send_group_msg", step, failure);
    else log.warn?.(`[connector] send_group_msg ${step} failed: ${failure.reason}`);
  };
  if (!media || typeof media.fetchGroupImage !== "function") {
    const failure = new MediaFailure("no_media");
    fail("fetch", failure);
    return { code: CODES.REFUSED, error: "media_unavailable", data: uploadFailed(failure) };
  }
  const groupId = String(params?.group_id ?? "");
  const parts = Array.isArray(params?.message) ? params.message : [];
  const rewritten = [];
  let imageCount = 0;
  try {
    for (const seg of parts) {
      if (!seg || typeof seg !== "object" || seg.type !== "image") {
        rewritten.push(seg);
        continue;
      }
      imageCount++;
      if (imageCount > 4) throw new MediaFailure("bad_request");
      const data = seg.data;
      if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length !== 1 || typeof data.r2Key !== "string") {
        throw new MediaFailure("bad_request");
      }
      const bytes = await media.fetchGroupImage(groupId, data.r2Key);
      rewritten.push({ type: "image", data: { file: `base64://${bytes.toString("base64")}` } });
    }
  } catch (e) {
    const failure = asFailure(e, "fetch_error");
    fail("fetch", failure);
    return { code: CODES.REFUSED, error: "media_unavailable", data: uploadFailed(failure) };
  }
  return napcat.call(id, "send_group_msg", { ...params, message: rewritten }, timeoutMs);
}

export async function rewriteMediaResult({ action, params, result, media }) {
  try {
    if (!result || result.code !== "OK" || !result.data || typeof result.data !== "object") return result;
    if (action === "get_image") return await rewriteImage(params, result, media);
    if (action === "qqbot_strict_image_read") return await rewriteStrictImage(params, result, media);
    if (action === "qqbot_strict_document_read") return await rewriteDocument(params, result, media);
    return result;
  } catch (e) {
    if (!IMAGE_ACTIONS.has(action) && action !== "qqbot_strict_document_read") return result;
    failedRead(media, action, "rewrite", asFailure(e, "internal_error"));
    return { ...result, data: withoutBytes(result?.data, "upload_failed") };
  }
}

/** Logs a failed step and, when it ends the read, records it for /health. Test fakes may lack these hooks. */
function failedRead(media, action, step, failure, final = true) {
  media?.note?.(action, step, failure);
  if (final) media?.outcome?.(step, failure);
}

async function rewriteImage(params, result, media) {
  const data = result.data;
  const file = typeof data.file === "string" ? data.file : typeof data.path === "string" ? data.path : null;
  const url = typeof data.url === "string" ? data.url : null;
  const sent = "base64" in data;
  if (!file && !url && !sent) return result;
  const scope = imageScope(params);
  if (!scope) { failedRead(media, "get_image", "scope", new MediaFailure("no_scope")); return { ...result, data: dropBase64(data) }; }
  let bytes = null;
  let last = null;
  const fail = (step, failure) => { last = { step, failure }; failedRead(media, "get_image", step, failure, false); };
  // #976: bytes NapCat already gave need neither QQ's container nor its links.
  if (sent) {
    try { bytes = imageFromBase64(data, { size: declaredSize(data.file_size) }); } catch (e) { fail("base64", asFailure(e, "base64_invalid")); }
  }
  if (!bytes && file) {
    try { bytes = await media.readCached(file, IMAGE_BYTES); } catch (e) { fail("cache", asFailure(e, "cache_unreadable")); }
  }
  if (!bytes && url && typeof media.download === "function") {
    try { bytes = await media.download(url, IMAGE_BYTES); if (!bytes) throw new MediaFailure("download_error"); }
    catch (e) { fail("download", asFailure(e, "download_error")); }
  }
  if (!bytes) {
    // Only a local path, and no cache root to read it from.
    if (!last) fail("cache", new MediaFailure("no_cache_root"));
    media.outcome?.(last.step, last.failure);
    return imageFallback(result, data, last.failure.reason);
  }
  try {
    const stored = await media.upload({ kind: scope.kind === "private" ? "private-image" : "group-image", scopeId: scope.id, bytes });
    media.outcome?.("upload", null);
    return { ...result, data: { ...(url ? { url } : {}), ...stored } };
  } catch (e) {
    const failure = asFailure(e, "upload_error");
    failedRead(media, "get_image", "upload", failure);
    return imageFallback(result, data, failure.reason);
  }
}

/**
 * #976: qqbot_strict_image_read. The patch checked the image is in this group's message; here the bytes are checked
 * again and stored under the group's image key. Only a group scope: the cloud asks for group images only.
 * The patch's own refusal (`error`, no base64) goes back as it is.
 */
async function rewriteStrictImage(params, result, media) {
  const data = result.data;
  if (!("base64" in data)) return result;
  const { base64, ...rest } = data;
  const failed = (step, failure) => {
    failedRead(media, "qqbot_strict_image_read", step, failure);
    return { ...result, data: { ...(typeof data.version === "string" ? { version: data.version } : {}), error: "upload_failed", reason: failure.reason } };
  };
  const groupId = String(params?.group_id ?? "");
  if (!scopeIdOk(groupId)) return failed("scope", new MediaFailure("no_scope"));
  let bytes;
  try { bytes = imageFromBase64(data, { size: declaredSize(data.size) ?? -1, hashRequired: true }); }
  catch (e) { return failed("check", asFailure(e, "base64_invalid")); }
  try {
    const stored = await media.upload({ kind: "group-image", scopeId: groupId, bytes });
    media.outcome?.("upload", null);
    return { ...result, data: { ...rest, ...stored } };
  } catch (e) {
    return failed("upload", asFailure(e, "upload_error"));
  }
}

/** The URL stays for the cloud's own fallback; `reason` is the category of the step that failed (#964). */
function imageFallback(result, data, reason) {
  return { ...result, data: { ...(typeof data.url === "string" ? { url: data.url } : {}), error: "upload_failed", reason } };
}

async function rewriteDocument(params, result, media) {
  const data = result.data;
  if (typeof data.base64 !== "string") return result;
  const scope = documentScope(params);
  const bytes = decodeBase64(data.base64);
  const sha256 = bytes ? createHash("sha256").update(bytes).digest("hex") : "";
  const sizeOk = bytes && bytes.length === data.size && bytes.length > 0 && bytes.length <= FILE_BYTES;
  const hashOk = typeof data.sha256 !== "string" || data.sha256 === sha256;
  if (!scope || !sizeOk || !hashOk) {
    failedRead(media, "qqbot_strict_document_read", "check", new MediaFailure(!scope ? "no_scope" : !sizeOk ? "document_size" : "document_hash"));
    return { ...result, data: withoutBytes(data, "upload_failed") };
  }
  try {
    const stored = await media.upload({
      kind: scope.kind === "private" ? "private-file" : "group-file",
      scopeId: scope.id,
      bytes,
    });
    media.outcome?.("upload", null);
    return { ...result, data: { ...stripBytes(data), ...stored } };
  } catch (e) {
    failedRead(media, "qqbot_strict_document_read", "upload", asFailure(e, "upload_error"));
    return { ...result, data: withoutBytes(data, "upload_failed") };
  }
}

function decodeBase64(text) {
  // No repeated group here: V8 overflows its stack on one past about 4 MB of text.
  if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
  const bytes = Buffer.from(text, "base64");
  return bytes.length ? bytes : null;
}

/** #1036: how long an event with images waits for them before it goes on without (r2Error "capture_timeout"). */
export const CAPTURE_WAIT_MS = 10_000;
/** Each NapCat read of a capture. Two of them (strict, then get_image) usually fit in CAPTURE_WAIT_MS. */
const CAPTURE_CALL_MS = 6_000;
/** A NapCat message id, which may be negative (connector/lib/group-turn.js REPLY_ID). */
const CAPTURE_MESSAGE_ID = /^-?[0-9]{1,20}$/;
/** A failure category as the cloud keeps it (src/group-agent/message-images.ts checks the same shape). */
const CATEGORY = /^[a-z0-9_]{1,40}$/;

/**
 * #1036: the image segments of a message as the turn picks them (connector/lib/group-turn.js imageFilesOf: the
 * segment's `file`, else its `file_id`, at most 3), with their position in the message.
 */
function imageSegmentsOf(parts) {
  const out = [];
  for (const [index, part] of (Array.isArray(parts) ? parts : []).entries()) {
    if (!part || part.type !== "image" || !part.data) continue;
    const file = typeof part.data.file === "string" && part.data.file ? part.data.file : part.data.file_id;
    if (typeof file !== "string" || !file || file.length > 512) continue;
    out.push({ index, file });
    if (out.length === 3) break;
  }
  return out;
}

/**
 * #1036: whether this event's images are stored on arrival: a group message of a cloud group (the bot config's
 * cloudGroups, the list that already decides which groups the cloud answers), not from the bot itself, with at
 * least one image segment. Every other event goes on exactly as before.
 */
export function capturableImages(event, cloudGroups, selfId) {
  if (!event || event.post_type !== "message" || event.message_type !== "group") return false;
  const groupId = String(event.group_id ?? "");
  if (!(cloudGroups instanceof Set) || !cloudGroups.has(groupId) || !scopeIdOk(groupId)) return false;
  if (selfId != null && String(event.user_id) === String(selfId)) return false;
  return imageSegmentsOf(event.message).length > 0;
}

/** The stored image of a rewritten read result, only under this group's image key. */
function storedImage(out, groupId) {
  const data = out?.code === CODES.OK && out.data && typeof out.data === "object" ? out.data : null;
  if (!data || !mediaKeyMatches(data.r2Key, { kind: "group", id: groupId }, "image")) return null;
  return { r2Key: data.r2Key, ...(typeof data.sha256 === "string" ? { sha256: data.sha256 } : {}), ...(Number.isSafeInteger(data.size) ? { size: data.size } : {}) };
}

/** Why a read result has no stored image: the #964 categories, never NapCat's text or a path. */
function captureFailure(out) {
  if (!out || out.code !== CODES.OK) return NAPCAT_FAILURES[out?.code] ?? "napcat_error";
  const data = out.data && typeof out.data === "object" ? out.data : {};
  if (data.error === "upload_failed") return typeof data.reason === "string" && CATEGORY.test(data.reason) ? data.reason : "upload_failed";
  if (typeof data.file === "string" || typeof data.path === "string") return "no_media";
  if (typeof data.error === "string" && CATEGORY.test(data.error)) return data.error;
  return typeof data.r2Key === "string" ? "wrong_scope" : "no_r2_key";
}

/**
 * #1036: one image of a cloud group message, read through NapCat on this machine and stored under the group's image
 * key: the strict image read first (#976: NapCat checks the image is in that message and gives the bytes), then
 * get_image (its base64, the local cache, the QQ link last). The same checks and upload as the read actions
 * (rewriteMediaResult), so an image over 15 MB is never stored. Resolves to the stored key or a category.
 */
async function captureOne({ groupId, messageId, file }, napcat, media, id) {
  let strict;
  if (messageId) {
    const params = { group_id: groupId, message_id: messageId, file };
    const result = await napcat.call(id, "qqbot_strict_image_read", params, CAPTURE_CALL_MS);
    const out = result?.code === CODES.OK ? await rewriteMediaResult({ action: "qqbot_strict_image_read", params, result, media }) : result;
    const stored = storedImage(out, groupId);
    if (stored) return stored;
    strict = captureFailure(out);
  }
  const params = { file, group_id: Number(groupId) };
  const result = await napcat.call(id, "get_image", napcatParams("get_image", params), CAPTURE_CALL_MS);
  const out = result?.code === CODES.OK ? await rewriteMediaResult({ action: "get_image", params, result, media }) : result;
  const stored = storedImage(out, groupId);
  if (stored) return stored;
  return { r2Error: captureFailure(out), ...(strict ? { r2Strict: strict } : {}) };
}

/** Capture calls carry this id prefix; their late NapCat answers are not sent to the router (upstream.js). */
export const CAPTURE_ID = "capture";

/**
 * #1036: the event with each of its first three image segments stored in R2 as it arrived. A stored image's segment
 * gains `r2Key`, `sha256` and `size`; one that was not gains `r2Error` (and `r2Strict`, the strict read's category,
 * when that was tried too). Waits at most `waitMs`; a read still running then is `capture_timeout`. Each failure is
 * one log line with categories only. Never throws, and changes nothing else in the event.
 */
export async function captureEventImages(event, { napcat, media, log = console, waitMs = CAPTURE_WAIT_MS }) {
  const groupId = String(event.group_id);
  const raw = typeof event.message_id === "number" && Number.isSafeInteger(event.message_id) ? String(event.message_id) : event.message_id;
  const messageId = typeof raw === "string" && CAPTURE_MESSAGE_ID.test(raw) ? raw : undefined;
  const segments = imageSegmentsOf(event.message);
  // One image at a time: the strict patch reads one image at once and answers a second request with `busy`.
  // What is not done when the wait ends stays capture_timeout.
  const results = segments.map(() => ({ r2Error: "capture_timeout" }));
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, waitMs); timer.unref?.(); });
  let over = false;
  const all = (async () => {
    for (const [n, { file }] of segments.entries()) {
      const got = await captureOne({ groupId, messageId, file }, napcat, media, `${CAPTURE_ID}:${messageId ?? "?"}:${n}`).catch(() => ({ r2Error: "internal_error" }));
      if (over) return;
      results[n] = got;
    }
  })();
  await Promise.race([all, late]);
  over = true;
  clearTimeout(timer);
  const message = event.message.slice();
  for (const [n, { index }] of segments.entries()) {
    const got = results[n];
    if (got.r2Error) log.warn?.(`[connector] image capture failed: ${got.r2Error}${got.r2Strict ? ` (strict ${got.r2Strict})` : ""}`);
    message[index] = { ...message[index], data: { ...message[index].data, ...got } };
  }
  return { ...event, message };
}
