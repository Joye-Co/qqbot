/**
 * One group turn's tool-call cap (#1682). The host counts; the model cannot reset it.
 * The 20s reserve is what should stop a long turn; this count only stops a loop.
 * Do not put the count back to 4.
 * The 90s request deadline is unchanged.
 */

/**
 * Tool calls one group turn may run, every attempt of that turn included.
 * The web cap (`WEB_TOOL_CALL_LIMIT`) is a separate counter and stays 4.
 */
export const GROUP_TOOL_CALL_LIMIT = 8;
/** No new tool call once this little of the request budget remains. One model turn may still answer. */
export const GROUP_TOOL_RESERVE_MS = 20_000;

export const PARTIAL_FINDINGS_LEAD = "先说我查到的：";

export type FinalizeReason = "budget" | "time" | "deadline_partial";

const BUDGET_BLOCK = `（本轮工具调用已达上限 ${GROUP_TOOL_CALL_LIMIT} 次，这次没有执行。请只用已经查到的资料作答；资料不够的地方如实说明缺了什么。不要让用户回复某句话来触发下一步。）`;
const TIME_BLOCK = "（剩余时间不够再查了，这次没有执行。请只用已经查到的资料直接作答；没有查到的地方如实说明。）";

function lineOf(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const cap = 120;
  const end = flat.length > cap && /[\uD800-\uDBFF]/.test(flat[cap - 1]!) ? cap - 1 : Math.min(flat.length, cap);
  return flat.slice(0, end);
}

/**
 * A short excerpt of tool text already returned. Undefined when nothing readable came back.
 * Only the deadline notice may quote it (#1643). A turn that hit the tool cap must not (#1669):
 * that text is raw lookup output, and sending it is what reached the group.
 */
export function partialFindings(excerpts: readonly string[]): string | undefined {
  const lines = excerpts.map(lineOf).filter(Boolean).slice(-3);
  if (!lines.length) return undefined;
  return `${PARTIAL_FINDINGS_LEAD}\n${lines.join("\n")}`;
}

/** What the group sees when the cap (or the reserve) stopped the turn and the model never wrote a usable answer. */
export const TOOL_LIMIT_FALLBACK_BODY = "这题我没查完，可以换个问法再问我。";

const RAW_EXCERPT = /先说我查到的|read more|【资料|DATA\s*\/\s*public/i;
const INTERNAL_LIMIT = /工具本轮已经用完|本轮工具调用已达上限|抓取工具|本轮已经用完|这次没有执行|剩余时间不够再查|工具调用已达上限/;
/** A sentence that only makes sense after a main answer that was never sent. */
const SUPPLEMENT_LEAD = /^(?:刚才那部分|刚补一句|补一句|补充一句|接着刚才|接着上(?:面|条)|上一条)/;

/** Nickname safe to put in the reply prefix. Anything else is the generic asker. */
export function toolLimitAddressee(nick?: string): string {
  const name = nick?.replace(/\s+/g, " ").trim() ?? "";
  if (!name || [...name].length > 24 || /[：:\n\r[\]{}<>]/.test(name)) return "某位群友";
  return name;
}

export function toolLimitFallback(nick?: string): string {
  return `正在回复 ${toolLimitAddressee(nick)}：${TOOL_LIMIT_FALLBACK_BODY}`;
}

function piecesOf(text: string): string[] {
  return text.split(/(?<=[。！？!?])|\n+/).map(part => part.trim()).filter(Boolean);
}

/** Drop raw excerpts and talk about the cap. Undefined when nothing said to the asker remains, or it still trails off. */
function usableBody(text: string): string | undefined {
  // A lookup pasted in (even with one clean sentence in front of it) is not an answer.
  if (RAW_EXCERPT.test(text)) return undefined;
  const kept = piecesOf(text).filter(part => !INTERNAL_LIMIT.test(part));
  const body = kept.join("").trim();
  if (!body || INTERNAL_LIMIT.test(body)) return undefined;
  if (/[，、：:]$/.test(body) && !/[。！？!?]/.test(body)) return undefined;
  return body;
}

function supplementBody(text: string): string | undefined {
  const rest = text.replace(SUPPLEMENT_LEAD, "").replace(/^[：:\s，,]+/, "").trim();
  return rest ? usableBody(rest) : undefined;
}

/**
 * The one answer a capped turn may send (#1669). The model's own complete reply is kept.
 * A dangling supplement is appended to that reply, or dropped when there is nothing to append it to.
 * Raw tool text and talk about the cap become one short sentence that still names the asker.
 */
export function settleToolLimitResult(texts: readonly string[], nick?: string): { text: string; fallback: boolean } {
  let main: string | undefined;
  const extras: string[] = [];
  for (const raw of texts) {
    const text = raw.trim();
    if (!text) continue;
    if (SUPPLEMENT_LEAD.test(text)) {
      const extra = supplementBody(text);
      if (extra) extras.push(extra);
      continue;
    }
    const body = usableBody(text);
    if (!body || SUPPLEMENT_LEAD.test(body)) continue;
    main = body;
    extras.length = 0;
  }
  if (!main) return { text: toolLimitFallback(nick), fallback: true };
  if (!extras.length) return { text: main, fallback: false };
  const gap = /[。！？!?]$/.test(main) ? "" : "。";
  return { text: `${main}${gap}${extras.join("")}`, fallback: false };
}

export function settleToolLimitAnswer(texts: readonly string[], nick?: string): string {
  return settleToolLimitResult(texts, nick).text;
}

export interface GroupToolBudget {
  /** Capped excerpts of read results, in call order. The deadline notice reads the same array. */
  readonly findings: string[];
  readonly finalize?: "budget" | "time";
  readonly executed: number;
  /** A blocked batch has already been shown to the model, so the next tool batch must stop the loop. */
  readonly prompted: boolean;
  note(text: string): void;
  decide(remaining: number | undefined): { run: true } | { run: false; message: string; terminate: boolean; reason: "budget" | "time" };
  prompt(): void;
}

/** One budget per user turn. A backup attempt must not reset it (#1436 is the same rule on the web). */
export function groupToolBudget(limit = GROUP_TOOL_CALL_LIMIT): GroupToolBudget {
  let executed = 0;
  let finalize: "budget" | "time" | undefined;
  let prompted = false;
  const findings: string[] = [];
  return {
    findings,
    get finalize() { return finalize; },
    get executed() { return executed; },
    get prompted() { return prompted; },
    note(text) {
      const line = lineOf(text);
      if (line) findings.push(line);
    },
    prompt() { prompted = true; },
    decide(remaining) {
      // Time first (#1682): a call that would start in the last slice does not run, even when the count has room.
      const low = remaining !== undefined && remaining <= GROUP_TOOL_RESERVE_MS;
      if (!low && executed < limit) {
        executed++;
        return { run: true };
      }
      const reason: "budget" | "time" = low && executed < limit ? "time" : "budget";
      finalize ??= reason;
      // The first blocked batch stays in the transcript so the model can answer. The one after it stops.
      return { run: false, reason, message: reason === "time" ? TIME_BLOCK : BUDGET_BLOCK, terminate: prompted };
    },
  };
}

/** RequestBudget aborts with this message. /stop and the test safety abort do not. */
export function abortedByDeadline(signal: AbortSignal | undefined): boolean {
  const reason = signal?.reason;
  return reason instanceof Error && reason.message === "request_deadline";
}
