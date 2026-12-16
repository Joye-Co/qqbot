import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PROACTIVE_CANDIDATE_CONFIG,
  PROACTIVE_RUBRIC_V2,
  buildDecisionsApiPayload,
  cstTimeBucket,
  decideProactive,
  evaluateGroundingGate,
  extractProactiveFeatures,
  observationWindowSec,
  parseProactiveRuntimeConfig,
  shouldObserveProactiveWindow,
  type DecisionAnswer,
} from '../src/group-agent/proactive-policy.js';

function strongAskAnswers(overrides: Record<string, DecisionAnswer> = {}): Record<string, DecisionAnswer> {
  return {
    need_explanation: { type: 'noul', noul: 0.72 },
    image_help_value: { type: 'noul', noul: 0.05 },
    conversational_gap: { type: 'noul', noul: 0.82 },
    already_handled: { type: 'noul', noul: 0.08 },
    noise_or_banter: { type: 'noul', noul: 0.06 },
    engineering_value: { type: 'score', score: 2.4 },
    intervention_mode: {
      type: 'choice',
      choice: 'answer_long_tail',
      probabilities: {
        answer_long_tail: 0.65,
        clarify_term: 0.2,
        diagnose_image: 0.05,
        stay_silent: 0.1,
      },
    },
    help_seeking: { type: 'noul', noul: 0.85 },
    image_kind: {
      type: 'choice',
      choice: 'none',
      probabilities: { none: 0.98, tech_screenshot: 0.01, meme_sticker: 0.005, social_or_flex: 0.005 },
    },
    peer_directed: { type: 'noul', noul: 0.12 },
    gray_or_commercial: { type: 'noul', noul: 0.02 },
    assistant_addressed: { type: 'noul', noul: 0.15 },
    answerable_by_ai: { type: 'noul', noul: 0.88 },
    ...overrides,
  };
}

test('runtime config defaults to safe off mode and parses explicit overrides', () => {
  const def = parseProactiveRuntimeConfig({});
  assert.equal(def.mode, 'off');
  assert.deepEqual(def.allowedGroups, []);
  assert.equal(def.tau, 0.65);
  assert.equal(def.riskMax, 0.4);

  const shadow = parseProactiveRuntimeConfig({
    PROACTIVE_SPEAK_MODE: 'shadow',
    PROACTIVE_SPEAK_GROUPS: '10001, bad, 10002',
    PROACTIVE_SPEAK_TAU: '0.69',
    PROACTIVE_SPEAK_DAILY_CAP: '8',
  });
  assert.equal(shadow.mode, 'shadow');
  assert.deepEqual(shadow.allowedGroups, [10001, 10002]);
  assert.equal(shadow.tau, 0.69);
  assert.equal(shadow.maxDailySpeaksPerGroup, 8);
});

test('Layer-0 prefilter filters short chatter while keeping real questions and images', () => {
  assert.equal(shouldObserveProactiveWindow('哈哈哈哈', 0), false);
  assert.equal(shouldObserveProactiveWindow('收到', 0), false);
  assert.equal(shouldObserveProactiveWindow('????', 0), false);
  assert.equal(shouldObserveProactiveWindow('好', 1), true);
  assert.equal(shouldObserveProactiveWindow('MCP server 连接超时 403 怎么排查', 0), true);
});

test('CST time bucket and adaptive observation delay match offline replay', () => {
  const lateNightUtc = Date.parse('2026-12-01T19:30:00Z'); // 03:30 CST
  const afternoonUtc = Date.parse('2026-12-01T07:00:00Z'); // 15:00 CST
  assert.equal(cstTimeBucket(lateNightUtc), 'late_night');
  assert.equal(cstTimeBucket(afternoonUtc), 'afternoon');
  assert.equal(observationWindowSec(600, 'late_night'), 25);
  assert.equal(observationWindowSec(90, 'afternoon'), 25);
  assert.equal(observationWindowSec(600, 'afternoon'), 45);
});

test('decideProactive triggers on high-value unanswered ask and enforces every veto', () => {
  const baseFeatures = extractProactiveFeatures(strongAskAnswers(), {
    hasTargetImage: false,
    peerMsgsInWindow: 1,
    secSinceBotReply: 600,
    timeBucket: 'afternoon',
  });
  const ok = decideProactive(baseFeatures);
  assert.equal(ok.triggered, true);
  assert.deepEqual(ok.vetoes, []);
  assert.equal(ok.wantScore, 0.85);
  assert.equal(ok.interruptRisk, 0.12);

  // busy peer thread veto (>2 peer messages in observation window)
  const busy = decideProactive(
    extractProactiveFeatures(strongAskAnswers(), {
      hasTargetImage: false,
      peerMsgsInWindow: 3,
      secSinceBotReply: 600,
    }),
  );
  assert.equal(busy.triggered, false);
  assert.ok(busy.vetoes.includes('busy_peer_thread'));

  // gray market veto
  const gray = decideProactive(
    extractProactiveFeatures(strongAskAnswers({ gray_or_commercial: { type: 'noul', noul: 0.45 } }), {
      hasTargetImage: false,
      peerMsgsInWindow: 0,
      secSinceBotReply: 600,
    }),
  );
  assert.equal(gray.triggered, false);
  assert.ok(gray.vetoes.includes('gray_market'));

  // meme image veto when not asking for help
  const meme = decideProactive(
    extractProactiveFeatures(
      strongAskAnswers({
        help_seeking: { type: 'noul', noul: 0.2 },
        assistant_addressed: { type: 'noul', noul: 0.1 },
        image_kind: {
          type: 'choice',
          choice: 'meme_sticker',
          probabilities: { none: 0.02, tech_screenshot: 0.08, meme_sticker: 0.75, social_or_flex: 0.15 },
        },
      }),
      { hasTargetImage: true, peerMsgsInWindow: 0, secSinceBotReply: 600 },
    ),
  );
  assert.equal(meme.triggered, false);
  assert.ok(meme.vetoes.includes('meme_image'));
  assert.ok(meme.vetoes.includes('no_ask'));

  // peer-directed interrupt risk veto
  const peer = decideProactive(
    extractProactiveFeatures(strongAskAnswers({ peer_directed: { type: 'noul', noul: 0.55 } }), {
      hasTargetImage: false,
      peerMsgsInWindow: 0,
      secSinceBotReply: 600,
    }),
  );
  assert.equal(peer.triggered, false);
  assert.ok(peer.vetoes.includes('interrupt_risk'));
});

test('grounding gate is fail-closed and Decisions API payload caps images at 3 low-res', () => {
  assert.equal(evaluateGroundingGate(true, '排查方向：检查 token 权限。', { context_fit: 0.9, grounded: 0.85, substance: 0.8 }), true);
  assert.equal(evaluateGroundingGate(true, '排查方向', { context_fit: 0.65, grounded: 0.9, substance: 0.9 }), false);
  assert.equal(evaluateGroundingGate(false, '排查方向', { context_fit: 1, grounded: 1, substance: 1 }), false);
  assert.equal(evaluateGroundingGate(true, '   ', { context_fit: 1, grounded: 1, substance: 1 }), false);
  assert.equal(evaluateGroundingGate(true, '排查方向', undefined), false);

  const payload = buildDecisionsApiPayload('context', [
    { dataBase64: 'a', mimeType: 'image/jpeg' },
    { dataBase64: 'b', mimeType: 'image/jpeg' },
    { dataBase64: 'c', mimeType: 'image/jpeg' },
    { dataBase64: 'd', mimeType: 'image/jpeg' },
  ]);
  assert.equal(payload.model, 'gemini-decision-2');
  assert.equal(payload.input.length, 4); // 1 text + max 3 images
  assert.equal(Object.keys(payload.questions).length, 13);
  assert.equal(Object.keys(PROACTIVE_RUBRIC_V2).length, 13);
  assert.equal(PROACTIVE_CANDIDATE_CONFIG.tau, 0.65);
});
