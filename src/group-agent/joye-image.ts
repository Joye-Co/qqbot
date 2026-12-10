/**
 * The fixed JOYE image: an @ of the bot whose whole text is JOYE (control-command-rules.js) is answered with it.
 * Sends only accept an `r2Key` inside the group's own media scope (connector/lib/mode.js), so the object-storage
 * image is fetched and staged under the group's media scope before delivery.
 */
import { IMAGE_BYTES } from "../../connector/lib/media-keys.js";
import { imageMime, type MediaBucket } from "./turn-images.js";

const SCOPE_ID = /^[1-9][0-9]{0,19}$/;

export const DEFAULT_JOYE_IMAGE_URL = "https://pub-5d453927f5eb462dad58b9ac1b2fbacd.r2.dev/qqbot/assets/joye-reply.jpg";
/** One image per group per window, so repeated @ cannot flood the group. */
export const JOYE_COOLDOWN_MS = 30_000;
export const JOYE_FETCH_TIMEOUT_MS = 10_000;
export const JOYE_FALLBACK_TEXT = "JOYE 的图片暂时没加载出来，稍后再试试吧。";

export interface StageJoyeOptions {
  url?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export function resolveJoyeImageUrl(raw?: string): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return DEFAULT_JOYE_IMAGE_URL;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" ? parsed.href : "";
  } catch {
    return "";
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

/** Fetches the image from object storage, stores it under `group-images/<groupId>/<sha256>`, and returns that key. */
export async function stageJoyeImage(groupId: string, media: MediaBucket, options: StageJoyeOptions = {}): Promise<string> {
  if (!SCOPE_ID.test(groupId) || typeof media.put !== "function") throw new Error("joye_unavailable");
  const url = resolveJoyeImageUrl(options.url);
  if (!url) throw new Error("joye_invalid_url");
  const fetchFn = options.fetch ?? fetch;
  const res = await fetchFn(url, { signal: AbortSignal.timeout(options.timeoutMs ?? JOYE_FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`joye_fetch_${res.status}`);
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > IMAGE_BYTES) throw new Error("joye_invalid_size");
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > IMAGE_BYTES) throw new Error("joye_invalid_size");
  const contentType = imageMime(bytes);
  if (!contentType) throw new Error("joye_invalid_image");
  const sha256 = await sha256Hex(bytes);
  const r2Key = `group-images/${groupId}/${sha256}`;
  await media.put(r2Key, bytes, { httpMetadata: { contentType }, customMetadata: { sha256, kind: "groupImage", source: "joye" } });
  return r2Key;
}
