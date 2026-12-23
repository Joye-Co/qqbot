/**
 * Sending a group answer from the group Durable Object (#723). The answer goes to the routing object's
 * /act in qqbot-connector-staging, which sends it through the host relay. Both the routing object and
 * the relay refuse it unless the group is on their cloud group list.
 *
 * At most once per message: a send that may have reached QQ (no result, TIMEOUT, CONNECTION_CLOSED) is never
 * repeated. Only a result that certainly did not reach QQ is retried (#1463):
 * NOT_CONNECTED (NapCat was between reconnects) is retried after a short wait, and a REJECTED merged forward falls
 * back to ordinary chunks. The first chunk quotes the question. A chunk that is refused or finds NapCat offline
 * for good stops the rest; a chunk with no result also stops the rest and makes the whole answer uncertain.
 */
import { splitPlainReply, shouldForward, REPLY_INTERVAL_MS } from "../reply-presentation.js";
import { semanticChunks } from "../semantic-chunks.js";
import type { Delivery } from "./session-store.js";

export interface RouterNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

export interface DeliveryInput {
  groupId: string;
  /** The question's message id, quoted by the first chunk. */
  replyTo: string;
  text: string;
  /** Optional rendered card image(s) staged in MEDIA_BUCKET (`group-images/<groupId>/<sha256>`). */
  images?: readonly { r2Key: string }[];
  /** The asker's explicit choice (`explicitForward` of the question, #924). Undefined: by length. */
  forward?: boolean;
  /** #1205: called with the id QQ gave each sent message, so a quoting reply can be tied to the turn. Never affects the result. */
  onMessage?: (id: string) => void;
  /** #1463: why the answer ended as it did, for the turn log. `code` is the router's last result code; never text. */
  onResult?: (info: DeliveryResult) => void;
}

export type DeliveryMode = "forward" | "plain" | "card";

export interface DeliveryResult {
  delivery: Delivery;
  /** The last code the router gave, or "ERROR" when the call itself threw. Empty when nothing was attempted. */
  code: string;
  /** Sends made, counting NOT_CONNECTED retries. */
  attempts: number;
  /** The merged forward was rejected and the ordinary chunks were used. */
  fallback: boolean;
  mode?: DeliveryMode;
  /** Router result code from a failed or rejected merged forward attempt. */
  forwardCode?: string;
}

export type DeliverFn = (input: DeliveryInput) => Promise<Delivery>;

/** Codes that mean the chunk certainly did not reach QQ. */
const NOT_SENT = new Set(["REJECTED", "NOT_CONNECTED", "REFUSED"]);
/** Same values as config.json `forward` and `botName` on the bot. */
const FORWARD = { enabled: true, threshold: 200, nodeMaxLen: 450 };
const BOT_NAME = "夹夹";
/** Waits before each NOT_CONNECTED retry (#1463). Short: the turn deadline keeps running while we wait. */
export const NOT_CONNECTED_WAITS_MS = [1500, 4500] as const;

/** The turn log's `failure` for an answer that was not confirmed sent (#1463): `delivery_` plus the router's lowercase result code. */
export function deliveryFailure(code: string | undefined): string {
  const reason = /^[A-Z_]{2,24}$/.test(code ?? "") ? code!.toLowerCase() : "unknown";
  return `delivery_${reason}`;
}

export function routerDelivery(ns: RouterNamespace, wait: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms))): DeliverFn {
  return async ({ groupId, replyTo, text, images, forward, onMessage, onResult }) => {
    const router = ns.get(ns.idFromName("main"));
    let attempts = 0;
    let lastCode = "";
    let fellBack = false;
    let mode: DeliveryMode = "plain";
    let forwardCode: string | undefined;
    const finish = (delivery: Delivery): Delivery => {
      try {
        onResult?.({ delivery, code: lastCode, attempts, fallback: fellBack, mode, ...(forwardCode ? { forwardCode } : {}) });
      } catch { /* the log is best effort */ }
      return delivery;
    };
    const post = async (action: string, params: Record<string, unknown>) => {
      attempts++;
      const res = await router.fetch(new Request("https://router/act", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, params }),
      }));
      const body = (await res.json()) as { code?: unknown; data?: { user_id?: unknown; message_id?: unknown } };
      lastCode = String(body.code ?? "");
      return body;
    };
    /** One send. NOT_CONNECTED means nothing left the relay, so it is repeated; any other result is final. Throws when the call has no result. */
    const act = async (action: string, params: Record<string, unknown>) => {
      let body = await post(action, params);
      for (const ms of NOT_CONNECTED_WAITS_MS) {
        if (lastCode !== "NOT_CONNECTED") break;
        await wait(ms);
        body = await post(action, params);
      }
      return body;
    };
    const noteId = (data: { message_id?: unknown } | undefined) => {
      const id = data?.message_id;
      if (typeof id === "number" || typeof id === "string") try { onMessage?.(String(id)); } catch { /* feedback ids are best effort */ }
    };
    const imageSegments = (images ?? [])
      .filter(img => typeof img?.r2Key === "string" && img.r2Key.length > 0)
      .slice(0, 4)
      .map(img => ({ type: "image", data: { r2Key: img.r2Key } }));
    const sendImageTail = async () => {
      if (!imageSegments.length) return;
      await wait(REPLY_INTERVAL_MS);
      try {
        const imgBody = await act("send_group_msg", { group_id: Number(groupId), message: imageSegments });
        if (String(imgBody.code ?? "") === "OK") noteId(imgBody.data);
      } catch { /* text already delivered; best-effort image tail never marks sent text failed */ }
    };
    const quoteSegment = /^[1-9][0-9]{0,18}$/.test(replyTo) ? [{ type: "reply", data: { id: replyTo } }] : [];

    // When a rendered card image accompanies a concise reply (<= 450 chars, not explicitly forwarded),
    // send quote + brief intro + card image together in one single QQ message bubble.
    if (imageSegments.length && forward !== true && text.length <= 450) {
      mode = "card";
      const message = [
        ...quoteSegment,
        ...(text.trim() ? [{ type: "text", data: { text } }] : []),
        ...imageSegments,
      ];
      let code = "";
      try {
        const body = await act("send_group_msg", { group_id: Number(groupId), message });
        code = String(body.code ?? "");
        if (code === "OK") noteId(body.data);
      } catch {
        lastCode = "ERROR";
        return finish("uncertain");
      }
      if (code === "OK") return finish("sent");
      return finish(NOT_SENT.has(code) ? "failed" : "uncertain");
    }

    // Like the bot (onebot.ts, config.forward: 200 / 450): a long answer is one merged forward, not several messages.
    let nodes: string[] | undefined;
    if (shouldForward(text, forward, FORWARD)) {
      try { nodes = semanticChunks(text, FORWARD.nodeMaxLen); } catch { nodes = undefined; }
      // Indivisible links/blocks must not drop a long answer back to plain text; split into bounded forward nodes instead.
      if (!nodes?.length) nodes = splitPlainReply(text, FORWARD.nodeMaxLen);
    }
    if (nodes?.length) {
      mode = "forward";
      let selfId = "10000";
      try { const login = await act("get_login_info", {}); if (/^[1-9][0-9]{4,12}$/.test(String(login.data?.user_id ?? ""))) selfId = String(login.data!.user_id); } catch { /* the default id only changes the avatar */ }
      const message = nodes.map(chunk => ({ type: "node", data: { user_id: selfId, nickname: BOT_NAME, content: [{ type: "text", data: { text: chunk } }] } }));
      let code = "";
      try { const sentForward = await act("send_group_forward_msg", { group_id: Number(groupId), message }); code = String(sentForward.code ?? ""); if (code === "OK") noteId(sentForward.data); } catch { lastCode = "ERROR"; forwardCode = "ERROR"; return finish("uncertain"); }
      if (code === "OK") {
        await sendImageTail();
        return finish("sent");
      }
      forwardCode = code || "UNKNOWN";
      // REJECTED is certain nondelivery: the ordinary chunks cannot duplicate it. Any other code ends here.
      if (code !== "REJECTED") return finish(NOT_SENT.has(code) ? "failed" : "uncertain");
      fellBack = true;
      mode = "plain";
    }
    const chunks = splitPlainReply(text);
    let sent = 0;
    for (const [index, chunk] of chunks.entries()) {
      if (index > 0) await wait(REPLY_INTERVAL_MS);
      const isLast = index === chunks.length - 1;
      const message = [
        ...(index === 0 ? quoteSegment : []),
        { type: "text", data: { text: chunk } },
        ...(isLast && imageSegments.length && chunks.length === 1 ? imageSegments : []),
      ];
      let code = "";
      try {
        const body = await act("send_group_msg", { group_id: Number(groupId), message });
        code = String(body.code ?? "");
        if (code === "OK") noteId(body.data);
      } catch {
        lastCode = "ERROR";
        return finish("uncertain");
      }
      if (code === "OK") { sent++; continue; }
      if (NOT_SENT.has(code)) return finish(sent > 0 ? "uncertain" : "failed");
      return finish("uncertain");
    }
    if (imageSegments.length && chunks.length !== 1) await sendImageTail();
    return finish("sent");
  };
}
