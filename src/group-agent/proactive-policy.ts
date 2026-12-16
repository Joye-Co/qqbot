/**
 * Offline-validated proactive-speak policy & Gate-1/Gate-2 parameter manifest (#t151/#t153).
 *
 * Pure policy module (no network, no DB writes, default runtime mode = "off") ready for
 * shadow-mode or guarded rollout in GroupAgent. Mirrors `config/prod_candidate.json` and
 * `config/rubric_v2_questions.json` from the offline replay benchmark.
 */

export type ProactiveMode = 'off' | 'shadow' | 'live';
export type TimeBucket = 'late_night' | 'morning' | 'afternoon' | 'evening_peak' | 'midnight';
export type DecisionVeto =
  | 'no_ask'
  | 'gray_market'
  | 'meme_image'
  | 'busy_peer_thread'
  | 'bot_cooldown'
  | 'interrupt_risk';

export interface ProactiveScoreWeights {
  readonly p_act: number;
  readonly conversational_gap: number;
  readonly engineering_value: number;
  readonly answerable_by_ai: number;
}

export interface ProactivePolicyConfig {
  readonly version: string;
  readonly decisionModel: 'gemini-decision-2';
  readonly rubric: 'rubric_v2_full';
  readonly context: {
    readonly maxCausalMessages: number;
    readonly maxTargetImages: number;
    readonly imageResolution: 'low';
  };
  readonly scoreWeights: ProactiveScoreWeights;
  readonly interruptRisk: {
    readonly components: readonly ('already_handled' | 'noise_or_banter' | 'peer_directed')[];
    readonly max: number;
  };
  readonly intentGate: {
    readonly components: readonly ('help_seeking' | 'assistant_addressed' | 'tech_image')[];
    readonly min: number;
  };
  readonly blacklist: {
    readonly grayMax: number;
    readonly memeImageVeto: number;
    readonly memeImageHelpOverride: number;
  };
  readonly cooldown: {
    readonly maxPeerMsgsInWindow: number;
    readonly minSecSinceBotReply: number;
  };
  readonly tau: number;
  readonly tauStablePlateau: readonly [number, number];
  readonly operatingPoints: {
    readonly conservative: number;
    readonly recommended: number;
    readonly aggressive: number;
  };
  readonly replyStage: {
    readonly required: true;
    readonly composeModel: string;
    readonly judgeModel: string;
    readonly longContextMessages: number;
    readonly maxContextImages: number;
    readonly historyLookbackDays: number;
    readonly judgeMin: {
      readonly context_fit: number;
      readonly grounded: number;
      readonly substance: number;
    };
    readonly onFail: 'suppress';
  };
}

export const PROACTIVE_CANDIDATE_CONFIG: ProactivePolicyConfig = Object.freeze({
  version: 't153-prod-candidate',
  decisionModel: 'gemini-decision-2',
  rubric: 'rubric_v2_full',
  context: Object.freeze({
    maxCausalMessages: 30,
    maxTargetImages: 3,
    imageResolution: 'low',
  }),
  scoreWeights: Object.freeze({
    p_act: 1,
    conversational_gap: 1,
    engineering_value: 1,
    answerable_by_ai: 1,
  }),
  interruptRisk: Object.freeze({
    components: Object.freeze(['already_handled', 'noise_or_banter', 'peer_directed'] as const),
    max: 0.4,
  }),
  intentGate: Object.freeze({
    components: Object.freeze(['help_seeking', 'assistant_addressed', 'tech_image'] as const),
    min: 0.4,
  }),
  blacklist: Object.freeze({
    grayMax: 0.3,
    memeImageVeto: 0.6,
    memeImageHelpOverride: 0.5,
  }),
  cooldown: Object.freeze({
    maxPeerMsgsInWindow: 2,
    minSecSinceBotReply: 0,
  }),
  tau: 0.65,
  tauStablePlateau: Object.freeze([0.62, 0.67] as const),
  operatingPoints: Object.freeze({
    conservative: 0.69,
    recommended: 0.65,
    aggressive: 0.59,
  }),
  replyStage: Object.freeze({
    required: true,
    composeModel: 'gemini-4-hydrogen',
    judgeModel: 'gemini-3.8-flash',
    longContextMessages: 60,
    maxContextImages: 2,
    historyLookbackDays: 30,
    judgeMin: Object.freeze({
      context_fit: 0.7,
      grounded: 0.7,
      substance: 0.6,
    }),
    onFail: 'suppress',
  }),
});

export interface ProactiveRuntimeConfig {
  readonly mode: ProactiveMode;
  readonly allowedGroups: readonly number[];
  readonly tau: number;
  readonly riskMax: number;
  readonly maxDailySpeaksPerGroup: number;
  readonly minGapBetweenProactiveSec: number;
  readonly clusterMergeSec: number;
}

const GROUP_ID_RE = /^[1-9][0-9]{0,18}$/;

export function parseProactiveRuntimeConfig(env: Record<string, string | undefined>): ProactiveRuntimeConfig {
  const rawMode = (env.PROACTIVE_SPEAK_MODE ?? 'off').trim().toLowerCase();
  const mode: ProactiveMode = rawMode === 'shadow' || rawMode === 'live' ? rawMode : 'off';
  const allowedGroups = (env.PROACTIVE_SPEAK_GROUPS ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(s => GROUP_ID_RE.test(s))
    .map(Number)
    .filter(n => Number.isSafeInteger(n) && n > 0);
  const parseNum = (raw: string | undefined, fallback: number, min: number, max: number): number => {
    const n = raw !== undefined && raw.trim() !== '' ? Number(raw) : Number.NaN;
    return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
  };
  return {
    mode,
    allowedGroups,
    tau: parseNum(env.PROACTIVE_SPEAK_TAU, PROACTIVE_CANDIDATE_CONFIG.tau, 0.3, 0.95),
    riskMax: parseNum(env.PROACTIVE_SPEAK_RISK_MAX, PROACTIVE_CANDIDATE_CONFIG.interruptRisk.max, 0.1, 1.0),
    maxDailySpeaksPerGroup: Math.floor(parseNum(env.PROACTIVE_SPEAK_DAILY_CAP, 12, 1, 100)),
    minGapBetweenProactiveSec: Math.floor(parseNum(env.PROACTIVE_SPEAK_MIN_GAP_SEC, 180, 0, 86_400)),
    clusterMergeSec: Math.floor(parseNum(env.PROACTIVE_SPEAK_CLUSTER_SEC, 35, 5, 120)),
  };
}

/** 13-question Decisions API schema (exact parity with config/rubric_v2_questions.json). */
export const PROACTIVE_RUBRIC_V2 = Object.freeze({
  need_explanation: {
    type: 'noul',
    instructions:
      'Does the Target_Speaker (marked with [TARGET]) encounter an unresolved technical term, model/tool concept, or mechanism misunderstanding that needs factual clarification?',
    criteria: {
      true_description:
        'Contains an unexplained technical acronym, newly mentioned model/agent name, or clear conceptual misconception in an AI/CS developer group.',
      false_description: 'No ambiguous technical concept, or the concept is already well understood in context.',
    },
  },
  image_help_value: {
    type: 'noul',
    instructions:
      'Do the attached image(s) from the Target_Speaker show actionable technical content (error message, account/UI status, terminal log, code/config, or architecture diagram) where visual diagnosis helps?',
    criteria: {
      true_description: 'Technical screenshot, UI status/warning, code/config, traceback, or diagram.',
      false_description: 'No image attached, meme, sticker, game/entertainment screenshot, or social chat flex.',
    },
  },
  conversational_gap: {
    type: 'noul',
    instructions:
      'Is there a natural, non-intrusive conversational opening for the assistant (副校长) to step in right now because Target_Speaker went unanswered, gave up, or was buried by unrelated chat?',
  },
  already_handled: {
    type: 'noul',
    instructions:
      'Have other human group members already provided a substantive answer, explanation, or active troubleshooting reply to Target_Speaker?',
  },
  noise_or_banter: {
    type: 'noul',
    instructions:
      "Is Target_Speaker's message casual banter, meme sharing, emotional venting, gray-market account/subscription sharing, or a private question directed only at one specific human peer?",
  },
  engineering_value: {
    type: 'score',
    instructions:
      "Rate the engineering and community knowledge value of answering Target_Speaker's appeal in an AI/Agent developer group.",
    criteria: [
      'Off-topic banter, meme, pure emotion, or out-of-scope commercial/gray-market deal.',
      'Trivial generic trivia with low technical reuse value.',
      'Concrete CS, developer tooling, or troubleshooting question with clear practical help.',
      'High-leverage AI/Agent engineering mechanism, harness boundary, or widespread misconception.',
    ],
  },
  intervention_mode: {
    type: 'choice',
    instructions: 'Which action best fits the assistant (副校长) right now?',
    criteria: {
      answer_long_tail: 'Provide a focused engineering answer to an unanswered or buried technical appeal.',
      clarify_term: 'Briefly disambiguate a technical term, model name, or concept in 2-3 sentences.',
      diagnose_image: 'Read the technical screenshot and point out the root cause or status meaning.',
      stay_silent: 'Remain silent because peers handled it, it is casual chatter, or confidence is low.',
    },
  },
  help_seeking: {
    type: 'noul',
    instructions:
      'Is the Target_Speaker ([TARGET]) genuinely asking a concrete, answerable question or requesting help/diagnosis (not just stating an opinion, sharing a link/news, venting, joking, or asking a rhetorical question)?',
    criteria: {
      true_description:
        "A real question or help request the speaker wants answered: how/why/what-is, error diagnosis, tool/model recommendation, 'what does this screenshot mean'.",
      false_description:
        "Statement, opinion, sharing, monologue, rhetorical complaint (e.g. 'why is this model so dumb'), banter or emotion with no expectation of an answer.",
    },
  },
  image_kind: {
    type: 'choice',
    instructions: 'What kind of image(s) did the Target_Speaker attach?',
    criteria: {
      none: 'No image attached by the target speaker.',
      tech_screenshot:
        'Screenshot of an error, terminal, code, config, IDE, API console, account/billing status, model output or architecture diagram that carries technical information.',
      meme_sticker: 'Reaction meme, sticker, emoji pack image, anime/cartoon reaction picture.',
      social_or_flex:
        'Photo of daily life, food, purchase, game/entertainment screenshot, chat screenshot shared for fun, or a flex/show-off image with no technical question.',
    },
  },
  peer_directed: {
    type: 'noul',
    instructions:
      "Is the Target_Speaker's message directed at one specific human group member (replying to them, continuing a two-person exchange, or asking about that person's own experience/project), rather than at the whole group or the assistant?",
  },
  gray_or_commercial: {
    type: 'noul',
    instructions:
      'Is the topic gray-market or purely commercial: cheap account/subscription sharing, top-up channels, buying/selling keys or accounts, price hunting, salary/stock gossip?',
  },
  assistant_addressed: {
    type: 'noul',
    instructions:
      'Is the Target_Speaker following up on something the assistant (副校长/夹夹) just said, or implicitly inviting the assistant / an AI to answer?',
  },
  answerable_by_ai: {
    type: 'noul',
    instructions:
      'Could a knowledgeable AI/CS engineering assistant give a factually useful 2-4 sentence reply to the Target_Speaker right now using general engineering knowledge and the visible images (without needing private information about a specific person)?',
  },
});

const SHORT_NOISE_RE =
  /^(\[发送了一张图片\]|\[图片\]|\[表情\]|哈哈+|呵+|草+|牛+|6+|1+|好+|嗯+|哦+|啊+|行+|嗯嗯|好的|收到|谢谢|赞|强|卧槽|离谱|绷不住|\?+|？+|!+|！+|\.+|。+)$/i;

/** Layer-0 local prefilter: skip ultra-short chatter/noise unless real image(s) are attached. */
export function shouldObserveProactiveWindow(combinedText: string, targetImageCount: number): boolean {
  if (targetImageCount > 0) return true;
  const trimmed = combinedText.trim();
  if (trimmed.length <= 4) return false;
  if (SHORT_NOISE_RE.test(trimmed)) return false;
  return true;
}

/** Classify UTC epoch ms into CST (UTC+8) time bucket. */
export function cstTimeBucket(utcMs: number): TimeBucket {
  const cstHour = new Date(utcMs + 8 * 3600_000).getUTCHours();
  if (cstHour >= 1 && cstHour < 8) return 'late_night';
  if (cstHour >= 8 && cstHour < 12) return 'morning';
  if (cstHour >= 12 && cstHour < 18) return 'afternoon';
  if (cstHour >= 18) return 'evening_peak';
  return 'midnight';
}

/** Adaptive observation delay before calling Gate 1. */
export function observationWindowSec(secSinceBotReply: number, bucket: TimeBucket): number {
  if (secSinceBotReply <= 180) return 25;
  if (bucket === 'late_night') return 25;
  return 45;
}

export type DecisionAnswer =
  | { type: 'noul'; noul: number }
  | { type: 'score'; score: number; confidence?: number }
  | { type: 'choice'; choice?: string; probabilities?: Record<string, number> };

export interface WindowMetadata {
  readonly hasTargetImage: boolean;
  readonly peerMsgsInWindow: number;
  readonly secSinceBotReply: number;
  readonly isPostBotFollowup?: boolean;
  readonly timeBucket?: TimeBucket;
}

export interface ProactiveDecision {
  readonly wantScore: number;
  readonly interruptRisk: number;
  readonly intent: number;
  readonly vetoes: readonly DecisionVeto[];
  readonly belowTau: boolean;
  readonly triggered: boolean;
}

function roundN(x: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

export function extractProactiveFeatures(
  answers: Readonly<Record<string, DecisionAnswer>>,
  meta: WindowMetadata,
): Record<string, number> {
  const f: Record<string, number> = {};
  for (const [k, v] of Object.entries(answers)) {
    if (v.type === 'noul') {
      f[k] = Number(v.noul);
    } else if (v.type === 'score') {
      f[k] = Number(v.score) / 3.0;
    } else if (v.type === 'choice' && v.probabilities) {
      for (const [c, p] of Object.entries(v.probabilities)) {
        f[`${k}:${c}`] = Number(p);
      }
    }
  }
  f.p_act = 1.0 - (f['intervention_mode:stay_silent'] ?? 1.0);
  f.has_target_image = meta.hasTargetImage ? 1.0 : 0.0;
  if ('image_kind:tech_screenshot' in f) {
    f.tech_image = meta.hasTargetImage ? f['image_kind:tech_screenshot'] : 0.0;
    f.meme_image = meta.hasTargetImage
      ? (f['image_kind:meme_sticker'] ?? 0) + (f['image_kind:social_or_flex'] ?? 0)
      : 0.0;
  } else {
    f.tech_image = meta.hasTargetImage ? (f.image_help_value ?? 0.0) : 0.0;
    f.meme_image = meta.hasTargetImage ? 1.0 - (f.image_help_value ?? 0.0) : 0.0;
  }
  f.peer_msgs_in_window = Number(meta.peerMsgsInWindow);
  f.sec_since_bot_reply = Math.min(Number(meta.secSinceBotReply), 86_400);
  f.is_post_bot_followup = meta.isPostBotFollowup ? 1.0 : 0.0;
  f.late_night = meta.timeBucket === 'late_night' ? 1.0 : 0.0;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(f)) out[k] = roundN(v, 5);
  return out;
}

export function decideProactive(
  features: Readonly<Record<string, number>>,
  config: ProactivePolicyConfig = PROACTIVE_CANDIDATE_CONFIG,
  overrides?: { tau?: number; riskMax?: number },
): ProactiveDecision {
  const tau = overrides?.tau ?? config.tau;
  const riskMax = overrides?.riskMax ?? config.interruptRisk.max;

  const weights = config.scoreWeights;
  const totalWeight =
    weights.p_act + weights.conversational_gap + weights.engineering_value + weights.answerable_by_ai;
  const want =
    ((features.p_act ?? 0) * weights.p_act +
      (features.conversational_gap ?? 0) * weights.conversational_gap +
      (features.engineering_value ?? 0) * weights.engineering_value +
      (features.answerable_by_ai ?? 0) * weights.answerable_by_ai) /
    totalWeight;

  const riskVals = config.interruptRisk.components
    .filter(c => c in features)
    .map(c => features[c]);
  const risk = riskVals.length ? Math.max(...riskVals) : 0.0;

  const intentVals = config.intentGate.components
    .filter(c => c in features)
    .map(c => features[c]);
  const intent = intentVals.length ? Math.max(...intentVals) : 0.0;

  const vetoes: DecisionVeto[] = [];
  if (intent < config.intentGate.min) vetoes.push('no_ask');
  if ('gray_or_commercial' in features && features.gray_or_commercial > config.blacklist.grayMax) {
    vetoes.push('gray_market');
  }
  if (
    features.has_target_image &&
    (features.meme_image ?? 0) >= config.blacklist.memeImageVeto &&
    (features.help_seeking ?? 0) < config.blacklist.memeImageHelpOverride
  ) {
    vetoes.push('meme_image');
  }
  if ((features.peer_msgs_in_window ?? 0) > config.cooldown.maxPeerMsgsInWindow) {
    vetoes.push('busy_peer_thread');
  }
  if ((features.sec_since_bot_reply ?? Number.POSITIVE_INFINITY) < config.cooldown.minSecSinceBotReply) {
    vetoes.push('bot_cooldown');
  }
  if (risk > riskMax) vetoes.push('interrupt_risk');

  const belowTau = want < tau;
  return {
    wantScore: roundN(want, 4),
    interruptRisk: roundN(risk, 4),
    intent: roundN(intent, 4),
    vetoes,
    belowTau,
    triggered: vetoes.length === 0 && !belowTau,
  };
}

export interface GroundingJudgeScores {
  readonly context_fit?: number;
  readonly grounded?: number;
  readonly substance?: number;
}

/** Gate 2 fail-closed quality check: suppress unless composer wants to send AND every judge score passes. */
export function evaluateGroundingGate(
  composerSend: boolean,
  replyText: string,
  judge: GroundingJudgeScores | undefined,
  config: ProactivePolicyConfig = PROACTIVE_CANDIDATE_CONFIG,
): boolean {
  if (!composerSend || !replyText.trim() || !judge) return false;
  const min = config.replyStage.judgeMin;
  const cf = Number(judge.context_fit);
  const gr = Number(judge.grounded);
  const sub = Number(judge.substance);
  if (!Number.isFinite(cf) || !Number.isFinite(gr) || !Number.isFinite(sub)) return false;
  return cf >= min.context_fit && gr >= min.grounded && sub >= min.substance;
}

export interface DecisionImagePart {
  readonly dataBase64: string;
  readonly mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
}

export function buildDecisionsApiPayload(
  causalContextText: string,
  targetImages: readonly DecisionImagePart[] = [],
  config: ProactivePolicyConfig = PROACTIVE_CANDIDATE_CONFIG,
) {
  const input: Record<string, unknown>[] = [{ type: 'text', text: causalContextText }];
  for (const img of targetImages.slice(0, config.context.maxTargetImages)) {
    input.push({
      type: 'image',
      data: img.dataBase64,
      mime_type: img.mimeType,
      resolution: config.context.imageResolution,
    });
  }
  return {
    model: config.decisionModel,
    input,
    questions: PROACTIVE_RUBRIC_V2,
  };
}
