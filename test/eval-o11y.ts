/**
 * eval/o11y-eval.ts: deterministic L1 quality gates, online evaluator blindspot diagnosis, report aggregation,
 * Markdown formatting, and zero-PII guarantees. Synthetic fixtures only; fetch is faked.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { LangfuseReader, type Observation, type Score } from "../eval/langfuse.js";
import { auditTurnL1, buildO11yReport, formatMarkdownReport, runLiveO11yEval } from "../eval/o11y-eval.js";

const obs = (over: Partial<Observation>): Observation => ({
  id: "o1",
  traceId: "t1",
  parentObservationId: null,
  type: "AGENT",
  name: "web-turn",
  startTime: "2026-12-06T08:00:00.000Z",
  endTime: "2026-12-06T08:00:05.000Z",
  latency: 5,
  environment: "production",
  isRootObservation: true,
  ...over,
});

test("auditTurnL1 flags source_card_mismatch, incomplete_citation, empty_answer, handback, tool_limited, kb_miss_no_web, and privacy_leak", () => {
  const mismatch = obs({
    output: JSON.stringify({ answer: "站内目前没有搜到相关讨论，参考 issue # 的说明。", status: "ok", cited: ["q:1234"] }),
    metadata: { status: "ok", handback: true, toolLimited: true },
  });
  assert.deepEqual(auditTurnL1(mismatch), ["source_card_mismatch", "incomplete_citation", "handback", "tool_limited"]);

  const empty = obs({ name: "group-turn", output: JSON.stringify({ answer: "   ", status: "ok" }), metadata: { status: "ok" } });
  assert.deepEqual(auditTurnL1(empty), ["empty_answer"]);

  const cardOnly = obs({ name: "group-turn", output: JSON.stringify({ answer: "", status: "ok" }), metadata: { status: "ok", cardCount: 1 } });
  assert.deepEqual(auditTurnL1(cardOnly), []);

  const kbMissNoWeb = obs({
    output: JSON.stringify({ answer: "这是一个超过四十个字符的通用技术解释段落，用于确认在站内知识库未命中且联网可用时，没有触发任何联网检索工具会被规则捕获。", status: "ok" }),
    metadata: { status: "ok", kbMiss: true, webSearched: false, webAvailable: true },
  });
  assert.deepEqual(auditTurnL1(kbMissNoWeb), ["kb_miss_no_web"]);

  const shortSocial = obs({
    output: JSON.stringify({ answer: "你好，有什么可以帮你的？", status: "ok" }),
    metadata: { status: "ok", kbMiss: true, webSearched: false, webAvailable: true },
  });
  assert.deepEqual(auditTurnL1(shortSocial), []);

  const privacy = obs({
    output: JSON.stringify({ answer: "日志位于 /Users/test-only/secret/app.log 且联系 someone@company.io", status: "ok" }),
    metadata: { status: "ok" },
  });
  assert.deepEqual(auditTurnL1(privacy), ["privacy_leak"]);

  const clean = obs({
    output: JSON.stringify({ answer: "依据 PR #262 的记录，当前未合入主干。", status: "ok", cited: ["q:abcd"] }),
    metadata: { status: "ok", kbMiss: false, webSearched: false },
  });
  assert.deepEqual(auditTurnL1(clean), []);
});

test("buildO11yReport detects grounding blindspot, evaluator schema errors, 0% judge cache, and emits PII-free markdown", () => {
  const prodObservations: Observation[] = [
    obs({
      id: "r-group-1", traceId: "trace-g1", name: "group-turn", latency: 12.4,
      output: JSON.stringify({ answer: "实测结论见 PR #123。", status: "ok" }),
      metadata: { status: "ok", model: "deepseek-flash", delivery: "sent", stopped: "budget" },
    }),
    obs({ id: "tool-g1", traceId: "trace-g1", parentObservationId: "r-group-1", isRootObservation: false, type: "TOOL", name: "web_fetch", latency: 2.1 }),
    ...Array.from({ length: 5 }, (_, i) => obs({
      id: `tool-err-${i}`, traceId: "trace-g1", parentObservationId: "r-group-1", isRootObservation: false, type: "TOOL",
      name: "save_link_digest", latency: 0.05, level: i < 2 ? "ERROR" : "DEFAULT",
    })),
    obs({
      id: "gen-g1", traceId: "trace-g1", parentObservationId: "r-group-1", isRootObservation: false, type: "GENERATION",
      name: "deepseek-flash", model: "deepseek-flash", totalCost: 0.005,
      usageDetails: { input: 2000, output: 300, input_cache_read: 6000 },
    }),
    obs({
      id: "r-web-1", traceId: "trace-w1", name: "web-turn", latency: 8.2,
      output: JSON.stringify({ answer: "站内暂无对应问答，参考 issue # 的背景。", status: "ok", cited: ["q:999"] }),
      metadata: { status: "ok", model: "deepseek-flash", kbMiss: true, webSearched: false, toolLimited: true },
    }),
    obs({
      id: "gen-w1", traceId: "trace-w1", parentObservationId: "r-web-1", isRootObservation: false, type: "GENERATION",
      name: "deepseek-flash", model: "deepseek-flash", totalCost: 0.004,
      usageDetails: { input: 1000, output: 200, input_cache_read: 3000 },
    }),
  ];

  const judgeObservations: Observation[] = [
    obs({
      id: "ev-1", traceId: "ev-t1", environment: "langfuse-llm-as-a-judge", name: "Execute evaluator: jiajia_grounded_deepseek",
      metadata: { target_trace_id: "trace-g1", target_observation_id: "r-group-1" },
    }),
    obs({
      id: "ev-2", traceId: "ev-t2", environment: "langfuse-llm-as-a-judge", name: "Execute evaluator: web_turn_relevance_and_format",
      level: "ERROR", statusMessage: "No object generated",
      metadata: { target_trace_id: "trace-w1", target_observation_id: "gen-w1", "attributes.error.type": "AI_NoObjectGeneratedError" },
    }),
    obs({
      id: "ev-gen-1", traceId: "ev-t1", parentObservationId: "ev-1", isRootObservation: false, environment: "langfuse-llm-as-a-judge",
      type: "GENERATION", name: "deepseek-flash", model: "deepseek-flash", totalCost: 0.01,
      usageDetails: { input: 15000, output: 400, input_cache_read: 0 },
    }),
  ];

  const prodScores: Score[] = [
    { id: "s1", name: "jiajia_grounded_deepseek", value: false, dataType: "BOOLEAN", source: "EVAL", timestamp: "2026-12-06T08:01:00.000Z", environment: "production" },
  ];
  const evalScores: Score[] = [
    { id: "e1", name: "overall_pass", value: true, dataType: "BOOLEAN", source: "API", timestamp: "2026-12-05T01:00:00.000Z", environment: "eval" },
    { id: "e2", name: "pairwise_outcome", value: "inconsistent", dataType: "CATEGORICAL", source: "API", timestamp: "2026-12-05T01:00:00.000Z", environment: "eval" },
  ];
  const feedbackScores: Score[] = [
    { id: "f1", name: "user_feedback", value: "down", dataType: "CATEGORICAL", source: "API", timestamp: "2026-12-05T01:00:00.000Z", environment: "production" },
  ];

  const report = buildO11yReport({
    generatedAt: "2026-12-06T09:00:00.000Z",
    windowDays: 7,
    environment: "production",
    prodObservations,
    judgeObservations,
    prodScores,
    evalScores,
    feedbackScores,
    queues: [{
      queue: { id: "q1", name: "judge-calibration", scoreConfigIds: [], createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" },
      items: [{ id: "i1", queueId: "q1", objectId: "trace-g1", objectType: "TRACE", status: "PENDING", createdAt: "2026-12-01T00:00:00Z" }],
    }],
    datasets: [{ name: "qqbot-bench-qq", itemCount: 50 }],
  });

  assert.equal(report.surfaces["group-turn"]?.count, 1);
  assert.equal(report.surfaces["web-turn"]?.count, 1);
  assert.equal(report.generations.production.cacheHitRate, 0.75);
  assert.equal(report.generations.judge.cacheHitRate, 0);
  const grounded = report.onlineEvaluators.find(e => e.name === "jiajia_grounded_deepseek")!;
  assert.equal(grounded.rootAgentWithoutToolEvidenceCount, 1);
  const webRel = report.onlineEvaluators.find(e => e.name === "web_turn_relevance_and_format")!;
  assert.equal(webRel.errors, 1);
  assert.equal(webRel.generationTargetCount, 1);
  assert.ok(report.findings.some(f => f.priority === "P0" && f.area === "Grounding Blindspot"));
  assert.ok(report.findings.some(f => f.priority === "P0" && f.area === "Online Evaluator"));
  assert.ok(report.findings.some(f => f.priority === "P1" && f.area === "Tool Error Rate"));
  assert.ok(report.findings.some(f => f.priority === "P1" && f.area === "Human-Judge Calibration"));
  assert.equal(report.observedFrom, "2026-12-06T08:00:00.000Z");

  const md = formatMarkdownReport(report);
  assert.match(md, /qqbot O11y 评估基线报告/);
  assert.match(md, /Grounding Blindspot/);
  assert.match(md, /trace-w1/);
  assert.doesNotMatch(md, /实测结论见 PR #123/, "markdown report must not echo raw answer text");
});

test("runLiveO11yEval queries Langfuse v4 endpoints via LangfuseReader", async () => {
  const reader = new LangfuseReader({ baseUrl: "https://langfuse.test", publicKey: "pk", secretKey: "sk" }, {
    fetch: (async (input: URL | RequestInfo) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/v2/observations")) return Response.json({ data: [], meta: {} });
      if (url.pathname.endsWith("/v3/scores")) return Response.json({ data: [], meta: {} });
      if (url.pathname.endsWith("/annotation-queues")) return Response.json({ data: [], meta: { totalPages: 1 } });
      if (url.pathname.endsWith("/v2/datasets")) return Response.json({ data: [{ id: "d1", name: "inbox", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" }], meta: { totalPages: 1 } });
      if (url.pathname.endsWith("/dataset-items")) return Response.json({ data: [], meta: { totalItems: 3 } });
      return Response.json({ data: [], meta: {} });
    }) as typeof fetch,
  });
  const report = await runLiveO11yEval(reader, { days: 7, now: () => new Date("2026-12-06T09:00:00.000Z") });
  assert.equal(report.datasets[0]?.name, "inbox");
  assert.equal(report.datasets[0]?.itemCount, 3);
});
