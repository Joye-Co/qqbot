/**
 * One web turn (网页问夹夹) as a Langfuse trace, built from the turn log
 * after the answer is out. Named by the turn id, so a vote on the answer finds the same trace. The context and trace
 * are the ones the model saw (fullTurnSource), profile block included.
 */
import { fullTurnSource, type TurnLog } from './turn-log.js';
import type { CallTrace } from '../observability/llm-trace.js';

export const WEB_TURN_KIND = 'web-turn';

export function webTurnTrace(log: TurnLog): CallTrace {
  const full = fullTurnSource.get(log);
  const trace = full?.trace ?? log.trace;
  const start = Date.parse(log.at);
  const failed = log.status !== 'ok' ? [log.status, trace?.error].filter(Boolean).join(': ') : undefined;
  return {
    kind: WEB_TURN_KIND,
    key: log.id,
    start,
    end: start + Math.max(0, log.ms),
    type: 'agent',
    session: `web:${log.threadId ?? log.id}`,
    user: log.viewer.kind === 'account' ? `account:${log.viewer.userId}` : `guest:${log.viewer.key}`,
    input: {
      question: log.question, prompt: log.prompt, context: full?.context ?? log.context, target: log.target,
      ...(log.threadId ? { threadId: log.threadId } : {}), ...(log.origin ? { origin: log.origin } : {}), ...(log.page ? { page: log.page } : {}),
      fromSearch: log.fromSearch,
    },
    output: { answer: log.answer, status: log.status, ...(log.cited?.length ? { cited: log.cited } : {}) },
    metadata: {
      turn: log.id, viewer: log.viewer.kind, target: log.target, status: log.status, retrieved: log.retrieved,
      profileFacts: log.profileFacts, kbMiss: log.kbMiss, webSearched: log.webSearched, handback: log.handback,
      webAvailable: log.webAvailable, toolLimited: log.toolLimited, brief: log.brief, model: trace?.model,
      ...(log.cards?.length ? { cards: log.cards, cardCount: log.cards.length } : {}),
    },
    tags: [WEB_TURN_KIND, log.status, ...(trace?.model ? [trace.model] : []), ...(log.brief ? ['stopped'] : [])],
    ...(failed ? { error: failed } : {}),
    system: trace?.system ?? '',
    ...(trace?.tools ? { tools: trace.tools } : {}),
    attempts: trace ? [{ provider: 'web', id: trace.model, called: true, messages: trace.messages, ...(trace.timing ? { timing: trace.timing } : {}), ...(trace.error ? { error: trace.error, failure: 'service' } : {}) }] : [],
  };
}
