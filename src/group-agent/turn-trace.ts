/**
 * One group turn as a Langfuse trace: the group object's view of the turn
 * (question, delivery, notice, status) around the loop's attempts as the model saw them. Named by group and turn id, so
 * a 有用/没用 reply on the answer finds the same trace. Built after the answer is out; see object.ts recordTurn.
 */
import type { GroupTurnInput } from "./loop.js";
import type { StagedCardImage } from "./card-image.js";
import type { TurnTrace } from "./turn-log.js";
import { localDay, summarizeToolEvidence, type CallTrace, type OutputMedia } from "../observability/llm-trace.js";

export const GROUP_TURN_KIND = "group-turn";

/** The trace key of a group turn: the turn id is a QQ message id, unique only inside its group. */
export const groupTurnKey = (groupId: string, turnId: string) => `${groupId}:${turnId}`;

export interface TurnEnd {
  answer: string;
  provider: string;
  model: string;
  fallback: boolean;
  tools: readonly string[];
  failure?: string;
  delivery?: string;
}

export interface TurnFacts {
  started: number;
  ms: number;
  status: string;
  notice?: string;
  document?: boolean;
  stopped?: string;
  skipped?: readonly unknown[];
  noAnswer?: boolean;
  error?: string;
  zone?: string;
  cards?: readonly StagedCardImage[];
}

export function groupTurnTrace(input: GroupTurnInput, end: TurnEnd, trace: TurnTrace, facts: TurnFacts): CallTrace {
  const exported = trace.export;
  const role = exported?.role ?? input.role ?? "member";
  const failed = facts.status !== "ok" ? (end.failure ?? facts.notice ?? facts.status) : undefined;
  const cards = facts.cards?.length ? facts.cards : undefined;
  const cardMeta = cards?.map(({ title, r2Key, sha256, width, height, size }) => ({ title, r2Key, sha256, width, height, size }));
  const outputMedia: OutputMedia[] | undefined = cards?.length
    ? cards.map(card => ({
      id: card.sha256,
      mimeType: "image/png",
      bytes: card.png ?? new Uint8Array(0),
      title: card.title,
      width: card.width,
      height: card.height,
      r2Key: card.r2Key,
    }))
    : undefined;
  // The session is the group's day of the message (the router's time), else of when the turn ran.
  const asked = Date.parse(input.at ?? "");
  const attempts = exported?.attempts ?? trace.attempts;
  const toolEvidence = summarizeToolEvidence(attempts);
  const hasAnswer = Boolean(end.answer?.trim());
  return {
    kind: GROUP_TURN_KIND,
    key: groupTurnKey(input.groupId, input.turnId),
    start: facts.started,
    end: facts.started + Math.max(0, facts.ms),
    type: "agent",
    session: `${input.groupId}:${localDay(Number.isFinite(asked) ? asked : facts.started, facts.zone)}`,
    ...(input.userId ? { user: input.userId } : {}),
    input: {
      question: input.question,
      ...(exported?.prompt ?? trace.prompt) !== undefined ? { prompt: exported?.prompt ?? trace.prompt } : {},
      ...(trace.system !== undefined ? { system: trace.system } : {}),
      role,
      ...(input.nick ? { nick: input.nick } : {}),
      ...(input.imageFiles?.length ? { imageFiles: input.imageFiles } : {}),
      ...(trace.images ? { images: trace.images } : {}),
      ...(facts.document ? { document: true } : {}),
    },
    output: {
      answer: end.answer,
      status: facts.status,
      ...(end.delivery ? { delivery: end.delivery } : {}),
      ...(facts.notice ? { notice: facts.notice } : {}),
    },
    ...(outputMedia ? { outputMedia } : {}),
    metadata: {
      group: input.groupId,
      turn: input.turnId,
      ...(input.at ? { at: input.at } : {}),
      role,
      status: facts.status,
      hasAnswer,
      provider: end.provider || undefined,
      model: end.model || undefined,
      fallback: end.fallback || undefined,
      failure: end.failure,
      stopped: facts.stopped,
      notice: facts.notice,
      delivery: end.delivery,
      tools: end.tools.length ? end.tools : undefined,
      toolCallCount: toolEvidence.length,
      ...(toolEvidence.length ? { toolEvidence } : {}),
      toolFailures: trace.toolFailures?.length ? trace.toolFailures : undefined,
      ...(cardMeta ? { cards: cardMeta, cardCount: cardMeta.length } : {}),
      profileFacts: trace.profile?.facts,
      noAnswer: facts.noAnswer || undefined,
      document: facts.document || undefined,
      skipped: facts.skipped?.length ? facts.skipped : undefined,
      error: facts.error,
    },
    tags: [GROUP_TURN_KIND, facts.status, ...(end.model ? [end.model] : []), ...(facts.document ? ["document"] : []), ...(cards ? ["card"] : []), ...(end.fallback ? ["fallback"] : []), ...(!hasAnswer && !cards ? ["empty-answer"] : [])],
    ...(failed ? { error: failed } : {}),
    system: trace.system ?? "",
    attempts,
  };
}
