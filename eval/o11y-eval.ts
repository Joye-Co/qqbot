/**
 * Read-only Langfuse v4 O11y evaluation & quality audit CLI.
 *
 *   pnpm exec tsx eval/o11y-eval.ts [--days 7] [--env production] [--limit 500] [--format markdown|json] [--out report.md]
 *
 * Queries self-hosted Langfuse v4 (`v2/observations`, `v3/scores`, `annotation-queues`, `v2/datasets`), runs
 * deterministic L1 quality gates on production turns, diagnoses online LLM-as-a-judge health/blindspots, and summarizes
 * SLA, cost, cache hit rate, tool health, annotation queue backlog, and offline eval baselines.
 *
 * Security & privacy: reads LANGFUSE_BASE_URL / LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY from env, writes nothing back
 * to Langfuse, never prints credentials, and never outputs raw user prompts, replies, nicknames, QQ numbers, or emails.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  LangfuseReader,
  json,
  langfuseFromEnv,
  type AnnotationQueue,
  type AnnotationQueueItem,
  type Observation,
  type Score,
} from "./langfuse.js";

export type L1Rule =
  | "empty_answer"
  | "source_card_mismatch"
  | "incomplete_citation"
  | "raw_latex_leak"
  | "handback"
  | "tool_limited"
  | "kb_miss_no_web"
  | "privacy_leak";

export interface FlaggedTrace {
  traceId: string;
  startTime: string;
  surface: string;
  channel?: string;
  latencySec: number | null;
  rules: L1Rule[];
}

export interface SurfaceStats {
  count: number;
  okCount: number;
  errorCount: number;
  p50Sec: number | null;
  p95Sec: number | null;
  maxSec: number | null;
  models: Record<string, number>;
  channels: Record<string, number>;
  flags: Record<string, number>;
}

export interface GenerationSummary {
  count: number;
  errors: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheHitRate: number | null;
  models: Record<string, number>;
}

export interface ToolHealth {
  name: string;
  count: number;
  errors: number;
  p50Sec: number | null;
  p95Sec: number | null;
}

export interface EvaluatorHealth {
  name: string;
  executions: number;
  errors: number;
  errorTypes: Record<string, number>;
  scoreCount: number;
  booleanTrue?: number;
  booleanFalse?: number;
  numericMean?: number | null;
  valueDistribution: Record<string, number>;
  rootAgentWithoutToolEvidenceCount: number;
  generationTargetCount: number;
}

export interface QueueSummary {
  name: string;
  total: number;
  pending: number;
  completed: number;
}

export interface Finding {
  priority: "P0" | "P1" | "P2";
  area: string;
  summary: string;
}

export interface O11yReport {
  generatedAt: string;
  windowDays: number;
  observedFrom: string | null;
  observedTo: string | null;
  truncatedAtLimit: boolean;
  environment: string;
  surfaces: Record<string, SurfaceStats>;
  backgroundJobs: Record<string, number>;
  generations: {
    production: GenerationSummary;
    judge: GenerationSummary;
  };
  tools: ToolHealth[];
  l1Audit: {
    evaluatedTurns: number;
    passedAllHardGates: number;
    ruleCounts: Record<L1Rule, number>;
    flaggedTraces: FlaggedTrace[];
  };
  onlineEvaluators: EvaluatorHealth[];
  feedback: {
    total: number;
    up: number;
    down: number;
  };
  queues: QueueSummary[];
  datasets: { name: string; itemCount: number }[];
  offlineEvalScores: Record<string, { count: number; distribution: Record<string, number> }>;
  findings: Finding[];
}

const NO_SITE_MATCH_RE = /(?:站内|知识库)(?:目前|暂时|暂)?(?:没有|没|无|未)(?:搜到|找到|查到|收录|检索到|对应)/;
const INCOMPLETE_CITE_RE = /\b(?:issue|pr|pull\s+request)\s*#(?![0-9])/i;
const RAW_LATEX_RE = /\$\$[^$\n]{3,}\$\$|\\(?:frac|sum|int|sqrt|mathbb|mathcal)\{/;
const PRIVACY_LEAK_RE = /[a-z0-9._%+-]+@(?!example\.(?:com|org|net)|test\.(?:com|local)|jiajia\.fun)[a-z0-9.-]+\.[a-z]{2,}|(?:^|[\s`'"])(?:\/Users\/|\/home\/)[a-z0-9._-]+\//i;

const asBool = (v: unknown): boolean => v === true || v === "true";
const asNum = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v !== "" && Number.isFinite(Number(v)) ? Number(v) : 0);

function metaOf(obs: Observation): Record<string, unknown> {
  return (obs.metadata && typeof obs.metadata === "object" ? obs.metadata : {}) as Record<string, unknown>;
}

function percentile(sorted: readonly number[], p: number): number | null {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return Number(sorted[idx]!.toFixed(2));
}

/** Runs deterministic zero-token L1 quality gates on one root turn observation (web-turn or group-turn). */
export function auditTurnL1(obs: Observation): L1Rule[] {
  const rules: L1Rule[] = [];
  const meta = metaOf(obs);
  const out = json(obs.output);
  const outObj = (out && typeof out === "object" && !Array.isArray(out) ? out : {}) as Record<string, unknown>;
  const answer = typeof outObj.answer === "string" ? outObj.answer : typeof out === "string" ? out : "";
  const trimmed = answer.trim();
  const status = String(meta.status ?? outObj.status ?? (obs.level === "ERROR" ? "error" : "ok"));
  const hasCard = asNum(meta.cardCount) > 0 || (Array.isArray(outObj.cards) && outObj.cards.length > 0);

  if (status === "ok" && !trimmed && !hasCard) rules.push("empty_answer");

  const citedCount = Array.isArray(outObj.cited) ? outObj.cited.length : 0;
  const renderedCards = Array.isArray(meta.renderedCards) ? meta.renderedCards.length : 0;
  if (trimmed && NO_SITE_MATCH_RE.test(trimmed) && (citedCount > 0 || renderedCards > 0)) {
    rules.push("source_card_mismatch");
  }
  if (trimmed && INCOMPLETE_CITE_RE.test(trimmed)) rules.push("incomplete_citation");
  if (trimmed && RAW_LATEX_RE.test(trimmed)) rules.push("raw_latex_leak");
  if (asBool(meta.handback)) rules.push("handback");
  if (asBool(meta.toolLimited) || meta.stopped === "budget") rules.push("tool_limited");
  if (
    obs.name === "web-turn"
    && asBool(meta.kbMiss)
    && !asBool(meta.webSearched)
    && meta.webAvailable !== false
    && meta.webAvailable !== "false"
    && trimmed.length > 40
  ) {
    rules.push("kb_miss_no_web");
  }
  if (trimmed && PRIVACY_LEAK_RE.test(trimmed)) rules.push("privacy_leak");
  return rules;
}

function summarizeSurface(rows: readonly Observation[]): SurfaceStats {
  const lats = rows.map(r => r.latency).filter((x): x is number => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  const models: Record<string, number> = {};
  const channels: Record<string, number> = {};
  const flags: Record<string, number> = {};
  let okCount = 0;
  let errorCount = 0;

  for (const r of rows) {
    const m = metaOf(r);
    const st = String(m.status ?? (r.level === "ERROR" ? "error" : "ok"));
    if (st === "ok" && r.level !== "ERROR") okCount++;
    else errorCount++;
    const model = String(m.model ?? "unknown");
    models[model] = (models[model] ?? 0) + 1;
    const ch = String(m.channel ?? (r.name === "web-turn" ? "web" : r.name === "group-turn" ? (m.delivery ?? "group") : "other"));
    channels[ch] = (channels[ch] ?? 0) + 1;
    for (const f of ["kbMiss", "webSearched", "handback", "toolLimited", "fallback", "noAnswer", "document"]) {
      if (asBool(m[f])) flags[f] = (flags[f] ?? 0) + 1;
    }
    if (typeof m.stopped === "string" && m.stopped) flags[`stopped:${m.stopped}`] = (flags[`stopped:${m.stopped}`] ?? 0) + 1;
    if (asNum(m.cardCount) > 0) flags.hasCard = (flags.hasCard ?? 0) + 1;
    if (asNum(m.toolCallCount) > 0 || Array.isArray(m.toolEvidence)) flags.hasToolEvidence = (flags.hasToolEvidence ?? 0) + 1;
  }

  return {
    count: rows.length,
    okCount,
    errorCount,
    p50Sec: percentile(lats, 0.5),
    p95Sec: percentile(lats, 0.95),
    maxSec: percentile(lats, 1),
    models,
    channels,
    flags,
  };
}

function summarizeGenerations(gens: readonly Observation[]): GenerationSummary {
  let errors = 0;
  let costUsd = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  const models: Record<string, number> = {};

  for (const g of gens) {
    if (g.level === "ERROR") errors++;
    costUsd += typeof g.totalCost === "number" && Number.isFinite(g.totalCost) ? g.totalCost : 0;
    inputTokens += g.usageDetails?.input ?? 0;
    outputTokens += g.usageDetails?.output ?? 0;
    cacheReadTokens += g.usageDetails?.input_cache_read ?? 0;
    const model = g.model || "unknown";
    models[model] = (models[model] ?? 0) + 1;
  }

  const totalPromptTokens = inputTokens + cacheReadTokens;
  return {
    count: gens.length,
    errors,
    costUsd: Number(costUsd.toFixed(4)),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheHitRate: totalPromptTokens > 0 ? Number((cacheReadTokens / totalPromptTokens).toFixed(4)) : null,
    models,
  };
}

function summarizeTools(tools: readonly Observation[]): ToolHealth[] {
  const map = new Map<string, { count: number; errors: number; lats: number[] }>();
  for (const t of tools) {
    const entry = map.get(t.name) ?? { count: 0, errors: 0, lats: [] };
    entry.count++;
    if (t.level === "ERROR") entry.errors++;
    if (typeof t.latency === "number" && Number.isFinite(t.latency)) entry.lats.push(t.latency);
    map.set(t.name, entry);
  }
  return [...map.entries()]
    .map(([name, v]) => {
      v.lats.sort((a, b) => a - b);
      return { name, count: v.count, errors: v.errors, p50Sec: percentile(v.lats, 0.5), p95Sec: percentile(v.lats, 0.95) };
    })
    .sort((a, b) => b.count - a.count);
}

export interface BuildReportInput {
  generatedAt: string;
  windowDays: number;
  maxObs?: number;
  environment: string;
  prodObservations: readonly Observation[];
  judgeObservations: readonly Observation[];
  prodScores: readonly Score[];
  evalScores: readonly Score[];
  feedbackScores: readonly Score[];
  queues: readonly { queue: AnnotationQueue; items: readonly AnnotationQueueItem[] }[];
  datasets: readonly { name: string; itemCount: number }[];
}

const HARD_GATE_RULES: readonly L1Rule[] = ["empty_answer", "source_card_mismatch", "incomplete_citation", "raw_latex_leak", "privacy_leak"];

/** Pure report builder: takes fetched Langfuse observations/scores/queues and returns the structured O11y evaluation report. */
export function buildO11yReport(input: BuildReportInput): O11yReport {
  const roots = input.prodObservations.filter(o => o.isRootObservation);
  const webRoots = roots.filter(o => o.name === "web-turn");
  const groupRoots = roots.filter(o => o.name === "group-turn");
  const bgJobs: Record<string, number> = {};
  for (const r of roots) {
    if (r.name !== "web-turn" && r.name !== "group-turn") bgJobs[r.name] = (bgJobs[r.name] ?? 0) + 1;
  }

  const prodGens = input.prodObservations.filter(o => o.type === "GENERATION");
  const judgeGens = input.judgeObservations.filter(o => o.type === "GENERATION");
  const prodTools = input.prodObservations.filter(o => o.type === "TOOL");
  let observedFrom: string | null = null;
  let observedTo: string | null = null;
  for (const o of input.prodObservations) {
    if (!observedFrom || o.startTime < observedFrom) observedFrom = o.startTime;
    if (!observedTo || o.startTime > observedTo) observedTo = o.startTime;
  }
  const truncatedAtLimit = Boolean(input.maxObs && input.prodObservations.length >= input.maxObs);

  // Map traceId -> number of TOOL spans, and obsId -> Observation for online evaluator blindspot diagnosis.
  const toolsPerTrace = new Map<string, number>();
  const obsById = new Map<string, Observation>();
  for (const o of input.prodObservations) {
    obsById.set(o.id, o);
    if (o.type === "TOOL") toolsPerTrace.set(o.traceId, (toolsPerTrace.get(o.traceId) ?? 0) + 1);
  }

  // Deterministic L1 audit on interactive turns.
  const interactive = [...webRoots, ...groupRoots];
  const ruleCounts: Record<L1Rule, number> = {
    empty_answer: 0,
    source_card_mismatch: 0,
    incomplete_citation: 0,
    raw_latex_leak: 0,
    handback: 0,
    tool_limited: 0,
    kb_miss_no_web: 0,
    privacy_leak: 0,
  };
  let passedAllHardGates = 0;
  const flaggedTraces: FlaggedTrace[] = [];

  for (const turn of interactive) {
    const rules = auditTurnL1(turn);
    for (const rule of rules) ruleCounts[rule]++;
    const hardFailed = rules.some(r => HARD_GATE_RULES.includes(r));
    if (!hardFailed) passedAllHardGates++;
    if (rules.length) {
      const m = metaOf(turn);
      flaggedTraces.push({
        traceId: turn.traceId,
        startTime: turn.startTime,
        surface: turn.name,
        ...(typeof m.channel === "string" ? { channel: m.channel } : {}),
        latencySec: typeof turn.latency === "number" ? Number(turn.latency.toFixed(2)) : null,
        rules,
      });
    }
  }

  // Online LLM-as-a-judge health.
  const evalMap = new Map<string, EvaluatorHealth>();
  const ensureEval = (name: string): EvaluatorHealth => {
    let e = evalMap.get(name);
    if (!e) {
      e = {
        name,
        executions: 0,
        errors: 0,
        errorTypes: {},
        scoreCount: 0,
        valueDistribution: {},
        rootAgentWithoutToolEvidenceCount: 0,
        generationTargetCount: 0,
      };
      evalMap.set(name, e);
    }
    return e;
  };

  for (const o of input.judgeObservations) {
    if (!o.isRootObservation) continue;
    const match = /^Execute evaluator:\s*(.+)$/.exec(o.name);
    if (!match) continue;
    const ev = ensureEval(match[1]!.trim());
    ev.executions++;
    const m = metaOf(o);
    if (o.level === "ERROR") {
      ev.errors++;
      const errType = String(m["attributes.error.type"] ?? o.statusMessage ?? "ERROR").slice(0, 80);
      ev.errorTypes[errType] = (ev.errorTypes[errType] ?? 0) + 1;
    }
    const targetObsId = typeof m.target_observation_id === "string" ? m.target_observation_id : undefined;
    const targetTraceId = typeof m.target_trace_id === "string" ? m.target_trace_id : undefined;
    const target = targetObsId ? obsById.get(targetObsId) : undefined;
    if (target) {
      if (target.type === "GENERATION") ev.generationTargetCount++;
      if (target.type === "AGENT" && target.isRootObservation) {
        const tm = metaOf(target);
        const hasToolEvidence = Array.isArray(tm.toolEvidence) || typeof tm.toolEvidence === "string";
        if (!hasToolEvidence && (toolsPerTrace.get(targetTraceId ?? target.traceId) ?? 0) > 0) {
          ev.rootAgentWithoutToolEvidenceCount++;
        }
      }
    }
  }

  const numericSums = new Map<string, { sum: number; n: number }>();
  for (const s of input.prodScores) {
    if (s.source !== "EVAL") continue;
    const ev = ensureEval(s.name);
    ev.scoreCount++;
    const key = String(s.value);
    ev.valueDistribution[key] = (ev.valueDistribution[key] ?? 0) + 1;
    if (typeof s.value === "boolean") {
      ev.booleanTrue = (ev.booleanTrue ?? 0) + (s.value ? 1 : 0);
      ev.booleanFalse = (ev.booleanFalse ?? 0) + (s.value ? 0 : 1);
    } else if (typeof s.value === "number" && Number.isFinite(s.value)) {
      const acc = numericSums.get(s.name) ?? { sum: 0, n: 0 };
      acc.sum += s.value;
      acc.n++;
      numericSums.set(s.name, acc);
    }
  }
  for (const [name, acc] of numericSums) {
    const ev = evalMap.get(name);
    if (ev && acc.n > 0) ev.numericMean = Number((acc.sum / acc.n).toFixed(2));
  }

  // Feedback summary.
  let fbUp = 0;
  let fbDown = 0;
  for (const s of input.feedbackScores) {
    if (s.value === "up") fbUp++;
    else if (s.value === "down") fbDown++;
  }

  // Annotation queues.
  const queues: QueueSummary[] = input.queues.map(({ queue, items }) => {
    let pending = 0;
    let completed = 0;
    for (const it of items) {
      if (it.status === "COMPLETED") completed++;
      else pending++;
    }
    return { name: queue.name, total: items.length, pending, completed };
  });

  // Offline eval scores.
  const offlineEvalScores: Record<string, { count: number; distribution: Record<string, number> }> = {};
  for (const s of input.evalScores) {
    const bucket = offlineEvalScores[s.name] ?? { count: 0, distribution: {} };
    bucket.count++;
    const v = String(s.value).slice(0, 40);
    bucket.distribution[v] = (bucket.distribution[v] ?? 0) + 1;
    offlineEvalScores[s.name] = bucket;
  }

  const webStats = summarizeSurface(webRoots);
  const groupStats = summarizeSurface(groupRoots);
  const prodGenSummary = summarizeGenerations(prodGens);
  const judgeGenSummary = summarizeGenerations(judgeGens);
  const tools = summarizeTools(prodTools);
  const onlineEvaluators = [...evalMap.values()].sort((a, b) => b.scoreCount + b.executions - (a.scoreCount + a.executions));

  // Derive prioritized findings.
  const findings: Finding[] = [];
  for (const ev of onlineEvaluators) {
    if (ev.errors > 0) {
      findings.push({
        priority: "P0",
        area: "Online Evaluator",
        summary: `评估器 ${ev.name} 出现 ${ev.errors}/${ev.executions} 次执行报错（${Object.keys(ev.errorTypes).join(", ")}），需改为挂在精简后的 Root AGENT span 并收紧输出 Schema。`,
      });
    }
    const isGroundingEval = /ground|fact|cite|halluc/i.test(ev.name);
    if (isGroundingEval && (ev.rootAgentWithoutToolEvidenceCount > 0 || (ev.booleanFalse ?? 0) > (ev.booleanTrue ?? 0))) {
      findings.push({
        priority: "P0",
        area: "Grounding Blindspot",
        summary: `评估器 ${ev.name} 存在严重假阴性风险（true=${ev.booleanTrue ?? 0}, false=${ev.booleanFalse ?? 0}；检测到 ${ev.rootAgentWithoutToolEvidenceCount} 条命中 Root AGENT 缺工具证据上下文），部署 root toolEvidence 后应改用 {{metadata.toolEvidence}} 核验。`,
      });
    }
  }
  for (const tool of tools) {
    if (tool.count >= 5 && tool.errors / tool.count >= 0.2) {
      findings.push({
        priority: "P1",
        area: "Tool Error Rate",
        summary: `工具 ${tool.name} 错误率偏高：${tool.errors}/${tool.count}（${((tool.errors / tool.count) * 100).toFixed(1)}%），建议排查调用参数约束或容错逻辑。`,
      });
    }
  }
  if (judgeGenSummary.count > 0 && (judgeGenSummary.cacheHitRate ?? 0) < 0.05) {
    findings.push({
      priority: "P1",
      area: "Judge Cost & Cache",
      summary: `在线裁判 ${judgeGenSummary.count} 次调用消耗 $${judgeGenSummary.costUsd}（${judgeGenSummary.inputTokens} input tokens），Prompt Cache 命中率仅 ${((judgeGenSummary.cacheHitRate ?? 0) * 100).toFixed(1)}%，建议统一固定前缀并排除空答/中间工具轮。`,
    });
  }
  if (webStats.count > 0 && (webStats.flags.toolLimited ?? 0) / webStats.count >= 0.1) {
    const rate = (((webStats.flags.toolLimited ?? 0) / webStats.count) * 100).toFixed(1);
    findings.push({
      priority: "P1",
      area: "Web Tool Budget",
      summary: `网页「问夹夹」toolLimited 比例达 ${webStats.flags.toolLimited}/${webStats.count}（${rate}%），与当前 #36/#38 优先级一致。`,
    });
  }
  if (webStats.count > 0 && (webStats.channels.mcp ?? 0) === 0) {
    findings.push({
      priority: "P1",
      area: "MCP O11y Coverage",
      summary: `当前 web-turn 尚未区分 channel=mcp 与 channel=web，Langfuse 无法独立监控 MCP ask 质量与北极星指标（本次已补代码侧 channel 标记，发版后生效）。`,
    });
  }
  const calQueue = queues.find(q => q.name === "judge-calibration");
  if (calQueue && calQueue.pending > 0 && calQueue.completed === 0) {
    findings.push({
      priority: "P1",
      area: "Human-Judge Calibration",
      summary: `标注队列 judge-calibration 尚有 ${calQueue.pending} 条待标（已完成 0 条），Cohen's κ 人机校准尚未闭合。`,
    });
  }
  const triageQueue = queues.find(q => q.name === "badcase-triage");
  if (triageQueue && triageQueue.pending > 0) {
    findings.push({
      priority: "P2",
      area: "Badcase Triage",
      summary: `标注队列 badcase-triage 待分拣 ${triageQueue.pending} 条（已完成 ${triageQueue.completed} 条），建议每周清零并同步至基准集。`,
    });
  }
  const pw = offlineEvalScores.pairwise_outcome;
  if (pw && pw.count > 0 && (pw.distribution.inconsistent ?? 0) / pw.count >= 0.2) {
    const rate = (((pw.distribution.inconsistent ?? 0) / pw.count) * 100).toFixed(1);
    findings.push({
      priority: "P2",
      area: "Pairwise Stability",
      summary: `离线 Pairwise 盲测位置交换不一致率达 ${pw.distribution.inconsistent}/${pw.count}（${rate}%），建议收紧 Tie 判定标准并优先依赖单维二元 Judge。`,
    });
  }
  if (ruleCounts.privacy_leak > 0 || ruleCounts.source_card_mismatch > 0 || ruleCounts.incomplete_citation > 0) {
    findings.push({
      priority: "P0",
      area: "L1 Hard Gate Violations",
      summary: `线上抽检命中 L1 硬门控异常：source_card_mismatch=${ruleCounts.source_card_mismatch}，incomplete_citation=${ruleCounts.incomplete_citation}，privacy_leak=${ruleCounts.privacy_leak}。`,
    });
  }

  return {
    generatedAt: input.generatedAt,
    windowDays: input.windowDays,
    observedFrom,
    observedTo,
    truncatedAtLimit,
    environment: input.environment,
    surfaces: { "web-turn": webStats, "group-turn": groupStats },
    backgroundJobs: bgJobs,
    generations: { production: prodGenSummary, judge: judgeGenSummary },
    tools,
    l1Audit: {
      evaluatedTurns: interactive.length,
      passedAllHardGates,
      ruleCounts,
      flaggedTraces: flaggedTraces.slice(0, 30),
    },
    onlineEvaluators,
    feedback: { total: input.feedbackScores.length, up: fbUp, down: fbDown },
    queues,
    datasets: [...input.datasets],
    offlineEvalScores,
    findings,
  };
}

/** Renders the O11y evaluation report as clean Markdown without exposing any PII or credentials. */
export function formatMarkdownReport(r: O11yReport): string {
  const pct = (n: number, d: number) => (d > 0 ? `${((n / d) * 100).toFixed(1)}%` : "—");
  const rangeNote = r.observedFrom && r.observedTo
    ? ` · 实际覆盖观测区间：${r.observedFrom.slice(0, 19)}Z ~ ${r.observedTo.slice(0, 19)}Z${r.truncatedAtLimit ? "（已达 --limit 抽样上限）" : ""}`
    : "";
  const lines: string[] = [
    `# qqbot O11y 评估基线报告（窗口 ${r.windowDays} 天 · ${r.environment}）`,
    ``,
    `> 生成时间：${r.generatedAt}${rangeNote} · 数据源：自托管 Langfuse v4（只读查询，已脱敏无原文）`,
    ``,
    `## 1. 优先级发现（Findings）`,
    ``,
  ];
  if (!r.findings.length) lines.push(`- 暂无高优先级告警。`);
  else for (const f of r.findings) lines.push(`- **[${f.priority}] ${f.area}**：${f.summary}`);

  lines.push(
    ``,
    `## 2. 线上交互面 SLA 与异常指标`,
    ``,
    `| 入口 | 轮次 | 成功率 | P50 / P95 / Max (s) | 关键异常标记 |`,
    `| --- | ---: | ---: | --- | --- |`,
  );
  for (const [name, s] of Object.entries(r.surfaces)) {
    const flagStr = Object.entries(s.flags).map(([k, v]) => `${k}=${v}`).join(", ") || "—";
    lines.push(`| ${name} | ${s.count} | ${pct(s.okCount, s.count)} | ${s.p50Sec ?? "—"} / ${s.p95Sec ?? "—"} / ${s.maxSec ?? "—"} | ${flagStr} |`);
  }

  const pg = r.generations.production;
  const jg = r.generations.judge;
  lines.push(
    ``,
    `## 3. 模型成本与 Prompt Cache 效率`,
    ``,
    `| 环境 | Generation 数 | 错误 | Input Tokens | Cache Read | 缓存命中率 | Output Tokens | 估算成本 (USD) |`,
    `| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |`,
    `| ${r.environment} | ${pg.count} | ${pg.errors} | ${pg.inputTokens} | ${pg.cacheReadTokens} | ${pg.cacheHitRate !== null ? `${(pg.cacheHitRate * 100).toFixed(1)}%` : "—"} | ${pg.outputTokens} | $${pg.costUsd.toFixed(4)} |`,
    `| langfuse-llm-as-a-judge | ${jg.count} | ${jg.errors} | ${jg.inputTokens} | ${jg.cacheReadTokens} | ${jg.cacheHitRate !== null ? `${(jg.cacheHitRate * 100).toFixed(1)}%` : "—"} | ${jg.outputTokens} | $${jg.costUsd.toFixed(4)} |`,
  );

  lines.push(
    ``,
    `## 4. 线上 L1 确定性护栏审计（抽样 ${r.l1Audit.evaluatedTurns} 轮）`,
    ``,
    `- 硬门控全通过率：**${r.l1Audit.passedAllHardGates}/${r.l1Audit.evaluatedTurns}（${pct(r.l1Audit.passedAllHardGates, r.l1Audit.evaluatedTurns)}）**`,
    `- 规则命中分布：${Object.entries(r.l1Audit.ruleCounts).map(([k, v]) => `\`${k}\`=${v}`).join(" · ")}`,
  );

  lines.push(
    ``,
    `## 5. 在线裁判（Online LLM-as-a-Judge）健康度`,
    ``,
    `| 评估器 | 执行次数 | 报错 | 评分条数 | 结果概况 | 诊断标记 |`,
    `| --- | ---: | ---: | ---: | --- | --- |`,
  );
  for (const ev of r.onlineEvaluators) {
    const res = ev.booleanTrue !== undefined
      ? `true=${ev.booleanTrue} / false=${ev.booleanFalse} (${pct(ev.booleanTrue, (ev.booleanTrue ?? 0) + (ev.booleanFalse ?? 0))})`
      : ev.numericMean !== undefined && ev.numericMean !== null
        ? `mean=${ev.numericMean} (${Object.entries(ev.valueDistribution).map(([k, v]) => `${k}:${v}`).join(", ")})`
        : Object.entries(ev.valueDistribution).map(([k, v]) => `${k}:${v}`).join(", ") || "—";
    const diag: string[] = [];
    if (ev.rootAgentWithoutToolEvidenceCount > 0) diag.push(`缺工具证据=${ev.rootAgentWithoutToolEvidenceCount}`);
    if (ev.generationTargetCount > 0) diag.push(`挂在GENERATION=${ev.generationTargetCount}`);
    if (ev.errors > 0) diag.push(`报错:${Object.keys(ev.errorTypes).join("/")}`);
    lines.push(`| ${ev.name} | ${ev.executions} | ${ev.errors} | ${ev.scoreCount} | ${res} | ${diag.join("; ") || "正常"} |`);
  }

  lines.push(
    ``,
    `## 6. 工具链路健康度（Top ${Math.min(10, r.tools.length)}）`,
    ``,
    `| 工具 | 调用次数 | 错误 | P50 (s) | P95 (s) |`,
    `| --- | ---: | ---: | ---: | ---: |`,
  );
  for (const t of r.tools.slice(0, 10)) {
    lines.push(`| ${t.name} | ${t.count} | ${t.errors} | ${t.p50Sec ?? "—"} | ${t.p95Sec ?? "—"} |`);
  }

  lines.push(
    ``,
    `## 7. 标注队列、用户反馈与离线基准闭环`,
    ``,
    `- 线上 \`user_feedback\`（全量）：共 ${r.feedback.total} 条（有用 ${r.feedback.up} / 没用 ${r.feedback.down}）`,
    `- 标注队列：${r.queues.map(q => `\`${q.name}\` 待标 ${q.pending} / 已完成 ${q.completed}`).join(" · ") || "无"}`,
    `- 数据集资产：${r.datasets.map(d => `\`${d.name}\` (${d.itemCount})`).join(" · ") || "无"}`,
  );
  if (Object.keys(r.offlineEvalScores).length) {
    lines.push(`- 近期离线 \`eval\` 打分摘要：`);
    for (const key of ["overall_pass", "hard_gate_pass", "grounded", "correct", "retrieval_hit", "citation_ok", "mcp_sources_ok", "privacy_ok", "pairwise_outcome"]) {
      const s = r.offlineEvalScores[key];
      if (!s) continue;
      lines.push(`  - \`${key}\` (n=${s.count}): ${Object.entries(s.distribution).map(([k, v]) => `${k}=${v}`).join(", ")}`);
    }
  }

  if (r.l1Audit.flaggedTraces.length) {
    lines.push(
      ``,
      `## 8. 近期命中 L1 异常的 Trace 清单（仅脱敏 ID，前 ${Math.min(15, r.l1Audit.flaggedTraces.length)} 条）`,
      ``,
      `| 时间 (UTC) | Surface | Trace ID | 延迟 (s) | 命中规则 |`,
      `| --- | --- | --- | ---: | --- |`,
    );
    for (const f of r.l1Audit.flaggedTraces.slice(0, 15)) {
      lines.push(`| ${f.startTime.slice(0, 19)} | ${f.surface}${f.channel ? ` (${f.channel})` : ""} | \`${f.traceId}\` | ${f.latencySec ?? "—"} | ${f.rules.join(", ")} |`);
    }
  }

  return `${lines.join("\n")}\n`;
}

async function collectBounded<T>(gen: AsyncGenerator<T>, max: number): Promise<T[]> {
  const out: T[] = [];
  for await (const item of gen) {
    out.push(item);
    if (out.length >= max) break;
  }
  return out;
}

/** Fetches live data from Langfuse v4 (read-only) and builds the O11y evaluation report. */
export async function runLiveO11yEval(
  reader: LangfuseReader,
  options: { days?: number; environment?: string; maxObs?: number; now?: () => Date } = {},
): Promise<O11yReport> {
  const days = options.days ?? 7;
  const environment = options.environment ?? "production";
  const maxObs = options.maxObs ?? 2_000;
  const now = options.now?.() ?? new Date();
  const fromStartTime = new Date(now.getTime() - days * 86_400_000).toISOString();

  const [prodObservations, judgeObservations, prodScores, evalScores, feedbackScores, rawQueues, rawDatasets] = await Promise.all([
    collectBounded(reader.observations({ environment, fromStartTime, fields: "core,basic,time,io,metadata,model,usage,metrics,trace_context" }), maxObs),
    collectBounded(reader.observations({ environment: "langfuse-llm-as-a-judge", fromStartTime, fields: "core,basic,time,metadata,model,usage,metrics" }), maxObs),
    collectBounded(reader.scores({ environment, fromTimestamp: fromStartTime }), maxObs),
    collectBounded(reader.scores({ environment: "eval" }), maxObs),
    collectBounded(reader.scores({ name: "user_feedback", dataType: "CATEGORICAL", environment }), 500),
    reader.annotationQueues(),
    reader.datasets(),
  ]);

  const queues = await Promise.all(rawQueues.map(async queue => ({
    queue,
    items: await reader.annotationQueueItems(queue.id),
  })));
  const datasets = await Promise.all(rawDatasets.map(async ds => ({
    name: ds.name,
    itemCount: await reader.datasetItemCount(ds.name),
  })));

  return buildO11yReport({
    generatedAt: now.toISOString(),
    windowDays: days,
    maxObs,
    environment,
    prodObservations,
    judgeObservations,
    prodScores,
    evalScores,
    feedbackScores,
    queues,
    datasets,
  });
}

async function main(argv: string[]): Promise<void> {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write("usage: tsx eval/o11y-eval.ts [--days 7] [--env production] [--limit 2000] [--format markdown|json] [--out file]\n");
    return;
  }
  const flag = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const days = Number(flag("--days") ?? 7);
  const limit = Number(flag("--limit") ?? 2000);
  if (!Number.isFinite(days) || days < 1 || days > 90) throw new Error("--days must be between 1 and 90");
  if (!Number.isFinite(limit) || limit < 10 || limit > 10_000) throw new Error("--limit must be between 10 and 10000");
  const environment = flag("--env") ?? "production";
  const format = flag("--format") ?? "markdown";
  if (format !== "markdown" && format !== "json") throw new Error("--format must be markdown or json");

  const reader = new LangfuseReader(langfuseFromEnv());
  const report = await runLiveO11yEval(reader, { days, environment, maxObs: limit });
  const text = format === "json" ? `${JSON.stringify(report, null, 2)}\n` : formatMarkdownReport(report);
  const out = flag("--out");
  if (out) fs.writeFileSync(out, text, "utf8");
  else process.stdout.write(text);
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entry && entry === path.resolve(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch(error => {
    console.error(String(error?.message ?? error));
    process.exit(1);
  });
}
