/**
 * The fixed JOYE image: an @ of the bot whose whole text is JOYE (control-command-rules.js) is answered with it.
 * Sends only accept an `r2Key` inside the group's own media scope (connector/lib/mode.js), so the bundled file is
 * copied there on each use; the media prune deletes week-old objects and the copy refreshes it.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { MediaBucket } from "./turn-images.js";

export const JOYE_IMAGE = new URL("./assets/joye.jpg", import.meta.url);
/** One image per group per window, so repeated @ cannot flood the group. */
export const JOYE_COOLDOWN_MS = 30_000;

/** Stores the image under `group-images/<groupId>/<sha256>` and returns that key. */
export async function stageJoyeImage(groupId: string, media: MediaBucket, read: () => Promise<Uint8Array> = () => readFile(JOYE_IMAGE)): Promise<string> {
  if (!/^[1-9][0-9]{0,19}$/.test(groupId) || typeof media.put !== "function") throw new Error("joye_unavailable");
  const bytes = new Uint8Array(await read());
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const r2Key = `group-images/${groupId}/${sha256}`;
  await media.put(r2Key, bytes, { httpMetadata: { contentType: "image/jpeg" }, customMetadata: { sha256, kind: "groupImage", source: "joye" } });
  return r2Key;
}
