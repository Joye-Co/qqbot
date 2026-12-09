// #334 第 6 项: the daily and weekly report of a cloud group, built by the group Worker from R2 raw segments and D1
// (src/dashboard/cloud-reports.ts) for the staging report Workflow. Synthetic ids and text only.
import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SECRET = "synthetic-pseudonym-secret-0123456789";
const { d1Sql } = await import("../src/db/sql.js");
const { fakeD1 } = await import("./fake-d1.js");
const { clearRawCache } = await import("../src/dashboard/cloud-projection.js");
const { storeDayOf } = await import("../src/dashboard/message-rules.js");
const { cloudGroupPrefix } = await import("../src/sessions/r2-segments.js");
const { publicReportText, reportHeading } = await import("../src/dashboard/digest-core.js");
const { GroupIngest } = await import("../src/group-agent/ingest.js");
const { MemorySegmentBucket } = await import("./helpers/memory-bucket.js");
const { REPORT_SQL, recoverRunSql, reportObjectKey, runCloudReportStep } = await import("../src/dashboard/cloud-reports.js");
const { prepareReportCoverageWith, summarizeCoverageWith, checkpointOf } = await import("../src/dashboard/report-coverage-core.js");
const { reportFailure } = await import("../src/dashboard/report-failure.js");
const { reviewModel: groupReviewModel } = await import("../src/group-agent/review-job.js");
const { cloudReportGroup, cloudReportMode, handleReportStep, reportOptions, reportSite, routerGroupSend } = await import("../src/group-agent/report-steps.js");
type SqlDb = import("../src/db/sql.js").SqlDb;
type SqlStatement = import("../src/db/sql.js").SqlStatement;
type SqlValue = import("../src/db/sql.js").SqlValue;
type SessionEntry = import("../src/session-types.js").SessionEntry;
type Options = import("../src/dashboard/cloud-reports.js").CloudReportOptions;

const PUBLIC = 20002;
const PUBLIC_SITE = { current: "https://example.org/", previous: [] };
const A = 30003, B = 30004;
const NOW = Date.parse("2026-10-15T06:00:00.000Z");
const DAY = "2026-10-13";
const ZONE = "Asia/Shanghai";
const ANSWER = "缓存要按输入的哈希做键，检索结果和模型输出分开存；依赖的文档版本一变就让对应条目失效，再配一个较短的过期时间兜底，避免旧答案长期留在线上，这样 agent 的上下文也更稳定。";
const REFERENCE = "分享一篇检索增强生成的工程实践总结：先做离线评测集，再按召回率和延迟两个指标迭代分块策略，最后把缓存放在向量检索之前，线上延迟大约降低一半，答案质量保持稳定，评测集每周随真实问题更新一次，避免指标和用户体验脱节。";

const row = (t: string, role: "user" | "bot", userId: number, text: string, turnId?: string): SessionEntry =>
  ({ t, kind: "group", role, groupId: PUBLIC, userId, text, ...(turnId ? { turnId } : {}) }) as SessionEntry;
const RAW: SessionEntry[] = [
  row("2026-10-12T20:00:00.000Z", "user", B, "早上好，今天继续看评测集。"),
  row("2026-10-13T02:00:00.000Z", "user", A, "请问 agent 的上下文缓存应该怎么设计，才能避免每次都重新计算昂贵的检索结果？", "101"),
  row("2026-10-13T02:00:30.000Z", "bot", A, ANSWER, "101"),
  row("2026-10-13T03:00:00.000Z", "user", B, "工具调用失败后，agent 应该怎样重试才不会重复执行有副作用的操作？", "102"),
  row("2026-10-13T03:00:30.000Z", "bot", B, `有副作用的工具先写幂等键，${ANSWER}`, "102"),
  row("2026-10-13T04:00:00.000Z", "user", B, REFERENCE),
  row("2026-10-13T05:00:00.000Z", "user", A, "我的邮箱是 someone@real-mail.net，QQ号 123456789，有问题联系我", "105"),
  row("2026-10-13T05:10:00.000Z", "user", B, "哈哈"),
  row("2026-10-14T01:00:00.000Z", "user", A, "模型推理时如何控制并发数量，防止 API 调用超出限额？", "103"),
  row("2026-10-14T01:00:30.000Z", "bot", A, `并发用令牌桶控制，${ANSWER}`, "103"),
];

/** One model for both sides: review verdicts, coverage summaries, the digest. Records every call. */
const calls: { system: string; prompt: string }[] = [];
const model = async (system: string, prompt: string) => {
  calls.push({ system, prompt });
  assert.ok(!/30003|30004|123456789|real-mail/.test(prompt), "no member number or email reaches the model");
  const input = JSON.parse(prompt);
  if (Array.isArray(input)) return JSON.stringify(input.map((u: { id: string }) => ({ id: u.id, decision: "accept", reason: "synthetic fixture" })));
  if (system.includes("群聊覆盖压缩器")) return JSON.stringify({ summary: "讨论了上下文缓存与工具重试。" });
  if (input.recommendationCandidates) {
    const ids = (input.recommendationCandidates as { messages: { id: string }[] }[]).map(c => c.messages[0].id);
    return JSON.stringify({ overview: "今天精选了关于缓存和重试的讨论。", items: ids.slice(0, 2).map((sourceId, i) => ({ sourceId, title: i ? "工具重试怎么避免副作用" : "上下文缓存怎么设计", reason: "适合在做 agent 工程、想减少重复计算的开发者阅读。" })) });
  }
  return JSON.stringify({ summary: "群里讨论了 agent 上下文缓存、工具重试和检索评测。" });
};
const reviewModel = { model: { provider: "mock", id: "fixture" }, generate: (s: string, p: string) => model(s, p) };

function migrated(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  for (const file of fs.readdirSync("gateway/migrations").filter(f => f.endsWith(".sql")).sort()) db.exec(fs.readFileSync(path.join("gateway/migrations", file), "utf8"));
  return db;
}

/** R2 with etags, upload times on `clock` and conditional puts (onlyIf etagMatches, or If-None-Match: * as Headers). */
function fakeR2(clock: () => number = Date.now) {
  const objects = new Map<string, { bytes: Uint8Array; meta: Record<string, string>; etag?: string; uploaded?: Date }>();
  let version = 0;
  const meets = (key: string, onlyIf: any) => {
    const current = objects.get(key);
    if (!onlyIf) return true;
    if (onlyIf instanceof Headers) return onlyIf.get("if-none-match") === "*" ? !current : !onlyIf.get("if-match") || current?.etag === onlyIf.get("if-match");
    return onlyIf.etagMatches === undefined || current?.etag === onlyIf.etagMatches;
  };
  return {
    objects,
    async head(key: string) { const o = objects.get(key); return o ? { size: o.bytes.byteLength, customMetadata: o.meta } : null; },
    async put(key: string, value: Uint8Array, options?: any) {
      if (!meets(key, options?.onlyIf)) return null;
      const etag = `v${++version}`, uploaded = new Date(clock());
      objects.set(key, { bytes: Uint8Array.from(value), meta: options?.customMetadata ?? {}, etag, uploaded });
      return { key, etag, uploaded };
    },
    async get(key: string) {
      const o = objects.get(key);
      return o ? { etag: o.etag ?? "v0", uploaded: o.uploaded ?? new Date(0), arrayBuffer: async () => o.bytes.slice().buffer } : null;
    },
    async delete(key: string) { objects.delete(key); },
    async list({ prefix, startAfter, cursor }: { prefix: string; startAfter?: string; cursor?: string }) {
      const keys = [...objects.keys()].filter(k => k.startsWith(prefix) && (!startAfter || k > startAfter)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = keys.slice(start, start + 2);
      const truncated = start + 2 < keys.length;
      return { objects: page.map(key => ({ key })), truncated, ...(truncated ? { cursor: String(start + 2) } : {}) };
    },
  };
}
function cloudBucket(clock?: () => number) {
  const r2 = fakeR2(clock);
  const byDay = new Map<string, string>();
  for (const e of RAW) byDay.set(storeDayOf(e.t), (byDay.get(storeDayOf(e.t)) ?? "") + JSON.stringify(e) + "\n");
  for (const [day, text] of byDay) {
    const bytes = new TextEncoder().encode(text);
    const sha = crypto.createHash("sha256").update(bytes).digest("hex");
    r2.objects.set(`${cloudGroupPrefix(PUBLIC)}sessions/${day}/part-1-${sha}.jsonl`, { bytes, meta: { sha256: sha } });
  }
  return r2;
}
const rows = (db: DatabaseSync, query: string, ...values: SQLValue[]) => db.prepare(query).all(...values).map(r => ({ ...r })) as Record<string, any>[];
type SQLValue = string | number | null;

async function cloudDb() {
  const db = migrated();
  const sql = d1Sql(fakeD1(db));
  const ingest = new GroupIngest({ sql, bucket: new MemorySegmentBucket(), secret: SECRET, dashboardGroups: [PUBLIC] });
  await ingest.ingest(RAW as any);
  return { db, sql };
}

const sent: { group: number; text: string }[] = [];
function opts(sql: SqlDb, bucket: ReturnType<typeof fakeR2>, over: Partial<Options> = {}): Options {
  return {
    sql, bucket, group: PUBLIC, zone: ZONE, site: PUBLIC_SITE, model: reviewModel, mode: "publish", sendAt: "08:30",
    now: () => NOW,
    send: async (group, text) => { sent.push({ group, text }); return { code: "OK", messageId: "7001" }; },
    ...over,
  };
}
const step = (s: Parameters<typeof runCloudReportStep>[0], o: Options, kind: "daily" | "weekly" = "daily", from = DAY, to = DAY) => runCloudReportStep(s, kind, from, to, o);

test("cloud generate calls coverage and digest once and saves private report + coverage objects", async () => {
  clearRawCache();
  const { db, sql } = await cloudDb();
  const r2 = cloudBucket();
  const o = opts(sql, r2);
  assert.deepEqual(await step("collect", o), { disposition: "ok", runStatus: "running" });
  calls.length = 0;
  assert.deepEqual(await step("generate", o), { disposition: "ok", runStatus: "running" });
  const cloudCalls = calls.splice(0);
  assert.equal(cloudCalls.length, 2);
  assert.ok(cloudCalls[0].system.includes("群聊覆盖压缩器"));
  assert.ok(JSON.parse(cloudCalls[1].prompt).recommendationCandidates);
  const run = rows(db, "SELECT * FROM cloud_report_runs")[0];
  assert.equal(run.status, "review_pending");
  assert.equal(run.window_key, `daily-${DAY}`);
  const stored = JSON.parse(new TextDecoder().decode(r2.objects.get(reportObjectKey(PUBLIC, run.report_id))!.bytes));
  assert.equal(stored.kind, "daily");
  assert.equal(stored.from, DAY);
  assert.equal(stored.to, DAY);
  assert.equal(stored.date, DAY);
  assert.equal(stored.timeZone, ZONE);
  assert.equal(stored.cutoff, "2026-10-13T15:59:59.999Z");
  assert.ok(stored.content && stored.digest && Array.isArray(stored.sourceIds) && stored.sourceHash);
  assert.ok(r2.objects.has(reportObjectKey(PUBLIC, `coverage/${stored.coverageId}`)), "the coverage checkpoint is a private R2 object");
  assert.equal(rows(db, "SELECT count(*) AS n FROM public_reports")[0].n, 0, "nothing public before review");
  // A second generate (a Workflow retry) calls no model and keeps the report.
  assert.deepEqual(await step("generate", o), { disposition: "ok", runStatus: "running" });
  assert.equal(calls.length, 0);
});

/** #1172 第 2 步: RAW in D1 group_messages (0050) as the backfill writes them, with the group's 0051 flag. */
async function withGroupMessages(cloud: { db: DatabaseSync; sql: SqlDb }, complete = true) {
  const { rowStatements, writeStatements } = await import("../src/group-agent/group-messages.js");
  await writeStatements(cloud.sql, await rowStatements(cloud.sql, RAW as any, PUBLIC, { source: "backfill", now: new Date(NOW).toISOString() }));
  cloud.db.prepare("INSERT INTO kv_state (namespace, key, value, updated_at) VALUES ('group_messages_backfill', ?, json_object('through_day', '2026-10-14', 'live_day', '2026-10-14', 'complete', ?, 'copied', 0), '2026-10-15T00:00:00.000Z')").run(String(PUBLIC), complete ? 1 : 0);
  return cloud;
}

test("#1172 第 2 步: with the group whole in D1 the steps read group_messages, never the R2 segments, and make the same model calls", async () => {
  clearRawCache();
  const base = await cloudDb();
  const baseR2 = cloudBucket();
  await step("collect", opts(base.sql, baseR2));
  calls.length = 0;
  await step("generate", opts(base.sql, baseR2));
  const r2Calls = calls.splice(0);
  const r2Run = rows(base.db, "SELECT report_id FROM cloud_report_runs")[0];
  const r2Stored = JSON.parse(new TextDecoder().decode(baseR2.objects.get(reportObjectKey(PUBLIC, r2Run.report_id))!.bytes));

  clearRawCache();
  const { db, sql } = await withGroupMessages(await cloudDb());
  // No segments in R2: only the report's own objects. Any read of cloud-groups/<g>/sessions/ or history/ is recorded.
  const r2 = fakeR2();
  const segmentLists: string[] = [];
  const list = r2.list.bind(r2);
  r2.list = async (o: { prefix: string; startAfter?: string; cursor?: string }) => { if (/\/(sessions|history)\/$/.test(o.prefix)) segmentLists.push(o.prefix); return list(o); };
  const logs: string[] = [];
  const o = opts(sql, r2, { log: (event, data) => logs.push(JSON.stringify({ event, ...data })) });
  assert.deepEqual(await step("collect", o), { disposition: "ok", runStatus: "running" });
  calls.length = 0;
  assert.deepEqual(await step("generate", o), { disposition: "ok", runStatus: "running" });
  const cloudCalls = calls.splice(0);
  assert.deepEqual(cloudCalls.map(c => c.prompt), r2Calls.map(c => c.prompt), "same coverage input and digest prompt");
  const run = rows(db, "SELECT * FROM cloud_report_runs")[0];
  const stored = JSON.parse(new TextDecoder().decode(r2.objects.get(reportObjectKey(PUBLIC, run.report_id))!.bytes));
  for (const field of ["content", "digest", "sourceIds", "sourceHash"] as const) assert.deepEqual(stored[field], r2Stored[field], field);
  assert.deepEqual(segmentLists, []);
  assert.ok(logs.some(l => JSON.parse(l).event === "cloud_review" && JSON.parse(l).source === "d1"));
  assert.equal(logs.some(l => l.includes("group_messages_read_failed")), false);
});

test("review, archive and publish: accepted report is published to public_reports; deliver skips in publish mode", async () => {
  clearRawCache();
  const { db, sql } = await cloudDb();
  const r2 = cloudBucket();
  const early = opts(sql, r2, { now: () => Date.parse("2026-10-13T20:00:00.000Z") });
  for (const s of ["collect", "generate", "review"] as const) assert.equal((await step(s, early)).disposition, "ok", s);
  const cloudId = rows(db, "SELECT report_id FROM cloud_report_runs")[0].report_id;
  const decisions = rows(db, "SELECT unit_id, decision FROM dashboard_review_decisions WHERE unit_id = ?", `report:${cloudId}`);
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].decision, "accept");
  assert.deepEqual(await step("archive", early), { disposition: "wait", runStatus: "pending", reason: "awaiting_send_time", sendAt: "2026-10-14T00:30:00.000Z" });
  const pub = rows(db, "SELECT id, kind, date, body FROM public_reports");
  assert.equal(pub.length, 1);
  const body = JSON.parse(pub[0].body);
  assert.equal(body.kind, "daily");
  assert.equal(body.date, DAY);
  assert.ok(body.content && body.digest && Array.isArray(body.sourceIds));
  assert.equal(rows(db, "SELECT published FROM cloud_report_runs")[0].published, 1);
  assert.deepEqual(await step("archive", opts(sql, r2)), { disposition: "ok", runStatus: "running" });
  sent.length = 0;
  assert.deepEqual(await step("deliver", opts(sql, r2)), { disposition: "ok", runStatus: "sent", channels: { qq: "skip", telegram: "skip" } });
  assert.equal(sent.length, 0, "publish mode never posts");
  assert.equal(rows(db, "SELECT count(*) AS n FROM cloud_report_runs WHERE delivery_state IS NOT NULL")[0].n, 0);
});

async function published() {
  clearRawCache();
  const { db, sql } = await cloudDb();
  const r2 = cloudBucket();
  for (const s of ["collect", "generate", "review", "archive"] as const) await step(s, opts(sql, r2));
  assert.equal(rows(db, "SELECT count(*) AS n FROM public_reports")[0].n, 1);
  const reportId = rows(db, "SELECT report_id FROM cloud_report_runs")[0].report_id;
  const report = JSON.parse(new TextDecoder().decode(r2.objects.get(reportObjectKey(PUBLIC, reportId))!.bytes));
  return { db, sql, r2, report };
}

test("send mode: one QQ message, the wire text; a retry never sends twice", async () => {
  const { db, sql, r2, report } = await published();
  sent.length = 0;
  const o = opts(sql, r2, { mode: "send" });
  assert.deepEqual(await step("deliver", o), { disposition: "ok", runStatus: "sent", channels: { qq: "sent", telegram: "skip" } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].group, PUBLIC);
  assert.equal(sent[0].text, `${reportHeading(report)}\n${publicReportText(report, PUBLIC_SITE)}`);
  const ledger = rows(db, "SELECT delivery_state AS state, delivery_attempts AS attempts, delivery_message_id AS message_id, delivery_reason AS reason FROM cloud_report_runs WHERE delivery_state IS NOT NULL")[0];
  assert.deepEqual(ledger, { state: "sent", attempts: 1, message_id: "7001", reason: null });
  assert.deepEqual(await step("deliver", o), { disposition: "ok", runStatus: "sent", channels: { qq: "sent", telegram: "skip" } });
  assert.equal(sent.length, 1, "sent is never sent again");
});

test("#1333: the daily report message ends with 今天大家在读 when the group had links read that day; a weekly report and a day without links get none", async () => {
  const { db, sql, r2, report } = await published();
  db.prepare("INSERT INTO link_digests (key, group_id, url, host, title, body, first_fetched_at, fetched_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, 1, 1, 9)").run("a".repeat(24), String(PUBLIC), "https://example.com/post", "example.com", "初级工程师怎么成长", "body");
  for (const [group, day] of [[String(PUBLIC), DAY], [String(PUBLIC), DAY], ["999", DAY], [String(PUBLIC), "2026-10-12"]]) {
    db.prepare("INSERT INTO link_digest_asks (key, group_id, day, asked_at, hit, question) VALUES (?, ?, ?, 1, 0, '')").run("a".repeat(24), group, day);
  }
  sent.length = 0;
  assert.equal((await step("deliver", opts(sql, r2, { mode: "send" }))).runStatus, "sent");
  assert.equal(sent[0].text, `${reportHeading(report)}\n${publicReportText(report, PUBLIC_SITE)}\n\n今天大家在读：初级工程师怎么成长（2 次）`);
});

test("#1333: with the table but no link asked that day, the daily message is the report text alone", async () => {
  const { db, sql, r2, report } = await published();
  sent.length = 0;
  await step("deliver", opts(sql, r2, { mode: "send" }));
  assert.equal(sent[0].text, `${reportHeading(report)}\n${publicReportText(report, PUBLIC_SITE)}`);
});

test("send ledger: sending and unknown hold; only a proven failure is claimed again", async () => {
  const { db, sql, r2 } = await published();
  const results: string[] = [];
  const o = (code: string) => opts(sql, r2, { mode: "send", send: async (_g, _t) => { results.push(code); return code === "OK" ? { code, messageId: "7002" } : { code }; } });
  // REJECTED: the router proved nothing was sent.
  assert.deepEqual(await step("deliver", o("REJECTED")), { disposition: "retry", runStatus: "pending", reason: "target_delivery_failed", channels: { qq: "failed", telegram: "skip" } });
  assert.equal(rows(db, "SELECT delivery_state AS state FROM cloud_report_runs")[0].state, "failed");
  // TIMEOUT: may have reached the group.
  assert.deepEqual(await step("deliver", o("TIMEOUT")), { disposition: "hold", runStatus: "needs_reconciliation", reason: "target_delivery_unknown", channels: { qq: "unknown", telegram: "skip" } });
  assert.deepEqual(rows(db, "SELECT delivery_state AS state, delivery_attempts AS attempts, delivery_reason AS reason FROM cloud_report_runs")[0], { state: "unknown", attempts: 2, reason: "timeout" });
  assert.equal((await step("deliver", o("OK"))).disposition, "hold");
  assert.deepEqual(results, ["REJECTED", "TIMEOUT"], "unknown is never sent again");
  // A crash between the intent and the receipt leaves sending: held, never sent.
  db.prepare("UPDATE cloud_report_runs SET delivery_state = 'sending'").run();
  assert.equal((await step("deliver", o("OK"))).runStatus, "needs_reconciliation");
  // A thrown send is unknown, not failed.
  db.prepare("UPDATE cloud_report_runs SET delivery_state = 'failed'").run();
  assert.equal((await step("deliver", opts(sql, r2, { mode: "send", send: async () => { throw new Error("socket"); } }))).runStatus, "needs_reconciliation");
  assert.equal(rows(db, "SELECT delivery_state AS state FROM cloud_report_runs")[0].state, "unknown");
  // A failed row for another payload is not claimed.
  db.prepare("UPDATE cloud_report_runs SET delivery_state = 'failed', delivery_payload_hash = ?").run("0".repeat(64));
  assert.equal((await step("deliver", o("OK"))).runStatus, "needs_reconciliation");
  assert.deepEqual(results, ["REJECTED", "TIMEOUT"]);
  // The matching failed row is claimed once and sent.
  db.prepare("UPDATE cloud_report_runs SET delivery_report_id = NULL, delivery_id = NULL, delivery_payload_hash = NULL, delivery_state = NULL, delivery_attempts = 0, delivery_message_id = NULL, delivery_reason = NULL, delivery_updated_at = NULL").run();
  await step("deliver", o("NOT_CONNECTED"));
  assert.equal((await step("deliver", o("OK"))).runStatus, "sent");
  assert.deepEqual(rows(db, "SELECT delivery_state AS state, delivery_attempts AS attempts, delivery_message_id AS message_id FROM cloud_report_runs")[0], { state: "sent", attempts: 2, message_id: "7002" });
});

test("hidden or withdrawn before the send: nothing posts", async () => {
  const { db, sql, r2 } = await published();
  const id = rows(db, "SELECT id FROM public_reports")[0].id;
  db.prepare("INSERT INTO review_overrides (kind, id, approved, source, updated_at) VALUES ('report', ?, 0, 'override', '2026-10-15T00:00:00.000Z')").run(id);
  sent.length = 0;
  assert.deepEqual(await step("deliver", opts(sql, r2, { mode: "send" })), { disposition: "stop", runStatus: "not_public", reason: "publication_withdrawn_before_send" });
  db.prepare("DELETE FROM review_overrides WHERE kind = 'report'").run();
  db.prepare("DELETE FROM public_reports").run();
  assert.equal((await step("deliver", opts(sql, r2, { mode: "send" }))).runStatus, "not_public", "an admin unpublish removes the row");
  assert.equal(sent.length, 0);
});

test("generate outcomes: no group context, no public sources, no model, a corrupt report", async () => {
  clearRawCache();
  const { db, sql } = await cloudDb();
  const r2 = cloudBucket();
  const empty = "2026-10-10";
  assert.deepEqual(await step("generate", opts(sql, r2), "daily", empty, empty), { disposition: "stop", runStatus: "no_recommendations", reason: "no_public_recommendations" });
  assert.equal(rows(db, "SELECT status FROM cloud_report_runs WHERE window_key = ?", `daily-${empty}`)[0].status, "no_group_context");
  assert.equal((await step("generate", opts(sql, r2, { model: undefined }))).runStatus, "failed");
  assert.equal((await step("collect", opts(sql, r2, { model: undefined }))).runStatus, "disabled");
  // The 14th has a Q/A whose answer is public; the collect step is skipped here, so the cloud has no public projection yet.
  db.prepare("DELETE FROM public_turns").run();
  assert.equal((await step("generate", opts(sql, r2), "daily", "2026-10-14", "2026-10-14")).runStatus, "no_recommendations");
  assert.equal(rows(db, "SELECT status FROM cloud_report_runs WHERE window_key = 'daily-2026-10-14'")[0].status, "no_public_sources");
  // Another group's run, or a report object that no longer matches its hash, holds.
  db.prepare("INSERT INTO cloud_report_runs (window_key, kind, from_day, to_day, group_id, status, report_id, updated_at) VALUES ('daily-2026-10-11', 'daily', '2026-10-11', '2026-10-11', 1, 'review_pending', ?, 'x')").run("a".repeat(64));
  assert.equal((await step("generate", opts(sql, r2), "daily", "2026-10-11", "2026-10-11")).runStatus, "failed");
  db.prepare("UPDATE cloud_report_runs SET group_id = ? WHERE window_key = 'daily-2026-10-11'").run(PUBLIC);
  assert.equal((await step("generate", opts(sql, r2), "daily", "2026-10-11", "2026-10-11")).runStatus, "failed");
  assert.equal((await step("review", opts(sql, r2), "daily", "2026-10-11", "2026-10-11")).runStatus, "not_public");
  assert.equal((await step("deliver", opts(sql, r2, { mode: "send" }), "daily", "2026-10-11", "2026-10-11")).runStatus, "needs_reconciliation");
  await assert.rejects(() => step("collect", opts(sql, r2), "daily", "2026-10-11", "2026-10-12"), /invalid report window/);
});

test("weekly: the same steps over seven days", async () => {
  clearRawCache();
  const { db, sql } = await cloudDb();
  const r2 = cloudBucket();
  const from = "2026-10-08", to = "2026-10-14";
  for (const s of ["collect", "generate", "review"] as const) assert.equal((await step(s, opts(sql, r2), "weekly", from, to)).disposition, "ok", s);
  assert.deepEqual(await step("archive", opts(sql, r2), "weekly", from, to), { disposition: "ok", runStatus: "running" });
  const pub = rows(db, "SELECT kind, date FROM public_reports");
  assert.deepEqual(pub, [{ kind: "weekly", date: to }]);
});

test("no QQ number or email in D1 report state, the report objects or the public row", async () => {
  const { db, r2 } = await published();
  const dump = ["cloud_report_runs", "public_reports"].map(t => JSON.stringify(rows(db, `SELECT * FROM ${t}`))).join("\n")
    + [...r2.objects.entries()].filter(([k]) => k.includes("/reports/")).map(([, v]) => new TextDecoder().decode(v.bytes)).join("\n");
  for (const secret of [String(A), String(B), "123456789", "someone@real-mail.net", "real-mail"]) assert.equal(dump.includes(secret), false, `no ${secret.length}-char identifier`);
  assert.ok(!JSON.stringify(rows(db, "SELECT * FROM cloud_report_runs")).includes("缓存"), "no report text in the run table");
});

test("group Worker: off by default, the report group must be a content group, POST /reports/step speaks the contract", async () => {
  const db = migrated();
  const base = { DB: fakeD1(db) as any, SESSION_BUCKET: fakeR2() as any, CLOUD_GROUPS: `${PUBLIC},5`, DASHBOARD_GROUPS: String(PUBLIC) };
  assert.equal(cloudReportMode({}), "off");
  assert.equal(cloudReportMode({ CLOUD_REPORTS: " Send " }), "send");
  assert.equal(cloudReportGroup({ ...base, CLOUD_REPORT_GROUP: "5" }), undefined, "not a dashboard group");
  assert.equal(cloudReportGroup({ ...base, CLOUD_REPORT_GROUP: String(PUBLIC) }), PUBLIC);
  assert.deepEqual(reportOptions({ ...base }), { off: "cloud_reports_off" });
  assert.deepEqual(reportOptions({ ...base, CLOUD_REPORTS: "publish", CLOUD_REPORT_GROUP: "x" }), { off: "cloud_report_group_invalid" });
  assert.deepEqual(reportOptions({ ...base, CLOUD_REPORTS: "send", CLOUD_REPORT_GROUP: String(PUBLIC) }), { off: "cloud_reports_unbound" }, "send needs the router");
  const on = reportOptions({ ...base, CLOUD_REPORTS: "publish", CLOUD_REPORT_GROUP: String(PUBLIC), REPORT_SEND_AT: "25:00", REPORT_TIME_ZONE: "Nowhere/City" }) as Options;
  assert.equal(on.mode, "publish");
  assert.equal(on.send, undefined);
  assert.equal(on.sendAt, "08:30");
  assert.equal(on.zone, "Asia/Shanghai");
  assert.deepEqual(on.site, { previous: [] });
  assert.deepEqual(reportSite("https://example.org/"), { current: "https://example.org/", previous: [] });
  assert.deepEqual(reportSite("https://example.org/path"), { previous: [] });
  const request = (body: unknown) => new Request("https://group-agent/reports/step", { method: "POST", body: JSON.stringify(body) });
  const logs: string[] = [];
  const log = (event: string, data: Record<string, unknown>) => { logs.push(JSON.stringify({ event, ...data })); };
  const off = await handleReportStep(request({ v: 1, environment: "staging", instanceId: `daily-${DAY}`, step: "collect", kind: "daily", from: DAY, to: DAY }), base, log);
  assert.deepEqual(await off.json(), { v: 1, disposition: "stop", runStatus: "disabled", reason: "cloud_reports_off" });
  assert.equal((await handleReportStep(request({ v: 1, environment: "staging", instanceId: "daily-x", step: "collect", kind: "daily", from: DAY, to: DAY }), base, log)).status, 400);
  assert.equal((await handleReportStep(request({ v: 1, environment: "staging", instanceId: `daily-${DAY}`, step: "collect", kind: "daily", from: DAY, to: DAY, text: "正文" }), base, log)).status, 400);
  assert.equal((await handleReportStep(new Request("https://group-agent/reports/step"), base, log)).status, 404);
  assert.ok(logs.every(l => !l.includes(String(PUBLIC))));
  // The router's answer: OK with its message id, or the code alone.
  const router = (reply: unknown, seen: unknown[] = []) => ({ idFromName: (n: string) => n, get: () => ({ fetch: async (r: Request) => { seen.push(await r.json()); return new Response(JSON.stringify(reply)); } }) });
  const seen: any[] = [];
  assert.deepEqual(await routerGroupSend(router({ code: "OK", status: "ok", retcode: 0, data: { message_id: 42 } }, seen))(PUBLIC, "日报"), { code: "OK", messageId: "42" });
  assert.deepEqual(seen[0], { action: "send_group_msg", params: { group_id: PUBLIC, message: [{ type: "text", data: { text: "日报" } }] } });
  assert.deepEqual(await routerGroupSend(router({ code: "REJECTED" }))(PUBLIC, "日报"), { code: "REJECTED" });
  assert.deepEqual(await routerGroupSend(router("not json"))(PUBLIC, "日报"), { code: "UNKNOWN" });
  assert.deepEqual(await routerGroupSend({ idFromName: (n: string) => n, get: () => ({ fetch: async () => { throw new Error("down"); } }) })(PUBLIC, "日报"), { code: "UNKNOWN" });
});

type Plan = { sql: string; steps: string[] };
function recorder(sql: SqlDb, db: DatabaseSync, plans: Map<string, Plan>): SqlDb {
  const record = (text: string, values: SqlValue[]) => {
    if (!plans.has(text)) plans.set(text, { sql: text, steps: (db.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...values) as { detail: string }[]).map(r => r.detail) });
  };
  type Rec = SqlStatement & { inner: SqlStatement; text: string; values: SqlValue[] };
  const wrap = (inner: SqlStatement, text: string, values: SqlValue[] = []): Rec => ({
    inner, text, values,
    bind: (...v: SqlValue[]) => wrap(inner.bind(...v), text, v),
    first: () => { record(text, values); return inner.first(); },
    all: () => { record(text, values); return inner.all(); },
    run: () => { record(text, values); return inner.run(); },
  }) as Rec;
  return {
    prepare: text => wrap(sql.prepare(text), text),
    batch: statements => { for (const s of statements) record((s as Rec).text, (s as Rec).values); return sql.batch(statements.map(s => (s as Rec).inner)); },
  };
}

test("query plans: every report statement uses an index", async () => {
  clearRawCache();
  const { db, sql: plain } = await cloudDb();
  const plans = new Map<string, Plan>();
  const sql = recorder(plain, db, plans);
  const r2 = cloudBucket();
  for (const s of ["collect", "generate", "review", "archive"] as const) await step(s, opts(sql, r2));
  await step("deliver", opts(sql, r2, { mode: "send", send: async () => ({ code: "REJECTED" }) }));
  await step("deliver", opts(sql, r2, { mode: "send" }));
  await step("deliver", opts(sql, r2, { mode: "send" }));
  if (process.env.PRINT_PLANS) for (const p of plans.values()) console.log(`${p.sql}\n  ${p.steps.join("\n  ")}\n`);
  const texts = [...plans.keys()];
  for (const [name, statement] of Object.entries(REPORT_SQL)) {
    const needle = (typeof statement === "function" ? statement(1) : statement).split(" IN (")[0];
    assert.ok(texts.some(t => t.startsWith(needle)), name);
  }
  // Every statement the steps ran, the source review's included.
  // #1574: the two nickname tables are read whole for the digest's Q&A slug (one row per member; see test/cloud-review.ts).
  const { NICKNAME_SQL } = await import("../src/dashboard/nicknames.js");
  const allowed = new Set<string>([NICKNAME_SQL.labels]);
  const scans = [...plans.values()].flatMap(p => p.steps.filter(s => /^SCAN /.test(s) && !/^SCAN CONSTANT ROW/.test(s) && !/^SCAN \d+-ROW VALUES CLAUSE$/.test(s)).map(s => ({ sql: p.sql, step: s })))
    .filter(s => !allowed.has(s.sql));
  assert.deepEqual(scans, []);
});

// ---------------------------------------------------------------- #944: interrupted generation, time budget, recovery

const coverageKey = (r2: ReturnType<typeof fakeR2>) => [...r2.objects.keys()].find(k => /\/reports\/coverage\/[0-9a-f]{64}\.json$/.test(k));
const checkpointIn = (r2: ReturnType<typeof fakeR2>) => JSON.parse(new TextDecoder().decode(r2.objects.get(coverageKey(r2)!)!.bytes));
const startedCall = (c: any) => !!c?.manifest.calls.some((call: any) => call.invocations?.some((i: any) => i.status === "started"));
async function until(ok: () => boolean) {
  for (let i = 0; i < 500 && !ok(); i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(ok(), "state reached");
}
const callKind = (system: string) => system.includes("群聊覆盖压缩器") ? "map" : system.includes("分块证据汇总器") ? "reduce" : "digest";
/** The fixture model, recording each call's kind; with `hangFirst` the first call never returns (the Worker was cut off). */
function countingModel(seen: string[], hangFirst = false) {
  return { model: reviewModel.model, generate: (s: string, p: string) => { seen.push(callKind(s)); return hangFirst && seen.length === 1 ? new Promise<string>(() => {}) : model(s, p); } };
}

test("#944 interrupted coverage call: not replayed while it may still run, then settled as interrupted, charged and resumed", async () => {
  clearRawCache();
  const { db, sql } = await cloudDb();
  let t = NOW;
  const r2 = cloudBucket(() => t);
  const at = (over: Partial<Options> = {}) => opts(sql, r2, { now: () => t, ...over });
  await step("collect", at());
  const seen: string[] = [];
  void step("generate", at({ model: countingModel(seen, true) }));
  await until(() => !!coverageKey(r2) && startedCall(checkpointIn(r2)));
  // The Workflow retries a minute later: the call may still be running, so it is neither replayed nor held.
  t += 60_000;
  assert.deepEqual(await step("generate", at({ model: countingModel(seen) })), { disposition: "retry", runStatus: "pending", reason: "report_generation_retryable" });
  assert.deepEqual(seen, ["map"]);
  assert.equal(rows(db, "SELECT status FROM cloud_report_runs")[0].status, "generating");
  // The call's limit (180 s) and the grace (60 s) after the last checkpoint write: it cannot still be running.
  t = NOW + 240_000;
  assert.deepEqual(await step("generate", at({ model: countingModel(seen) })), { disposition: "ok", runStatus: "running" });
  assert.deepEqual(seen, ["map", "map", "digest"]);
  const c = checkpointIn(r2);
  const map = c.manifest.calls.find((call: any) => call.stage === "map");
  assert.deepEqual(map.invocations.map((i: any) => [i.status, i.failure?.code ?? null]), [["failed", "coverage_call_interrupted"], ["completed", null]]);
  assert.equal(c.manifest.execution.usedCalls, 2, "the interrupted call stays charged");
  assert.equal(rows(db, "SELECT status FROM cloud_report_runs")[0].status, "review_pending");
});

test("#944 a checkpoint another writer changed stops this one before its next model call", async () => {
  clearRawCache();
  const { db, sql } = await cloudDb();
  const r2 = cloudBucket();
  await step("collect", opts(sql, r2));
  const seen: string[] = [];
  const rival = { model: reviewModel.model, generate: async (s: string, p: string) => {
    seen.push(callKind(s));
    const out = await model(s, p);
    const key = coverageKey(r2)!;
    r2.objects.set(key, { ...r2.objects.get(key)!, etag: "rival" });
    return out;
  } };
  assert.deepEqual(await step("generate", opts(sql, r2, { model: rival })), { disposition: "retry", runStatus: "pending", reason: "report_generation_retryable" });
  assert.deepEqual(seen, ["map"], "no digest call after losing the checkpoint");
  assert.equal(r2.objects.get(coverageKey(r2)!)!.etag, "rival", "the other writer's checkpoint is not overwritten");
  assert.equal(rows(db, "SELECT status FROM cloud_report_runs")[0].status, "generating");
});

test("#944 a long generate continues in the next Workflow step instead of starting a model call late", async () => {
  clearRawCache();
  const { sql } = await cloudDb();
  let t = NOW;
  const r2 = cloudBucket(() => t);
  await step("collect", opts(sql, r2, { now: () => t }));
  const seen: string[] = [];
  const slow = { model: reviewModel.model, generate: async (s: string, p: string) => { seen.push(callKind(s)); t += 11 * 60_000; return model(s, p); } };
  assert.deepEqual(await step("generate", opts(sql, r2, { now: () => t, model: slow })), { disposition: "continue", runStatus: "running", reason: "generation_in_progress" });
  assert.deepEqual(seen, ["map"]);
  assert.deepEqual(await step("generate", opts(sql, r2, { now: () => t, model: slow })), { disposition: "ok", runStatus: "running" });
  assert.deepEqual(seen, ["map", "digest"], "the finished map is not called again");
});

test("#944 core, cloud options: yield before a new call; a started reduce in its time is not replayed; once interrupted it resumes; the bot still holds", async () => {
  const text = "上午讨论缓存设计和工具重试，下午讨论评测集怎么更新，各自给了做法。".repeat(450);
  const entries = ["2026-10-13T02:00:00.000Z", "2026-10-13T08:00:00.000Z"].map(t => ({ t, kind: "group", role: "user", groupId: PUBLIC, userId: A, text })) as SessionEntry[];
  const idOf = (e: SessionEntry) => crypto.createHash("sha256").update(e.t).digest("hex").slice(0, 24);
  const stored = entries.map(e => ({ id: idOf(e), t: e.t, role: "user" as const, speaker: "甲", text, groupId: PUBLIC }));
  const prep = () => prepareReportCoverageWith(idOf, { kind: "daily", from: DAY, to: DAY, cutoff: "2026-10-13T15:59:59.999Z", entries, stored, groups: [PUBLIC], overrides: {}, timeZone: ZONE });
  assert.equal(prep().chunks.length, 2, "two chunks, one reduce");
  let saved: any;
  const store = { load: () => saved && structuredClone(saved), save: (m: any, e: any) => { saved = structuredClone(checkpointOf(m, e)); } };
  const out = JSON.stringify({ summary: "上午讨论缓存设计，下午讨论评测集。" });
  const made: string[] = [];
  const gen = (hangReduce = false) => async (s: string) => { made.push(callKind(s)); return hangReduce && callKind(s) === "reduce" ? new Promise<string>(() => {}) : out; };
  const code = (want: string) => (e: any) => e?.code === want;
  await assert.rejects(summarizeCoverageWith(prep(), gen(), store, { modelKey: () => "k", shouldYield: () => made.length >= 1 }), code("coverage_step_yield"));
  assert.deepEqual(made, ["map"]);
  assert.ok(!saved.manifest.calls.some((c: any) => c.stage === "map" && c.index === 1), "nothing recorded for the call not started");
  void summarizeCoverageWith(prep(), gen(true), store, { modelKey: () => "k", interrupted: () => false });
  await until(() => startedCall(saved));
  assert.deepEqual(made, ["map", "map", "reduce"]);
  await assert.rejects(summarizeCoverageWith(prep(), gen(), store, { modelKey: () => "k" }), code("coverage_checkpoint_hold"), "the bot's rule is unchanged");
  const inFlight = await summarizeCoverageWith(prep(), gen(), store, { modelKey: () => "k", interrupted: () => false }).then(() => undefined, e => e);
  assert.deepEqual([inFlight?.code, reportFailure(inFlight).retryable], ["coverage_call_in_flight", true]);
  assert.deepEqual(made, ["map", "map", "reduce"], "not replayed");
  const done = await summarizeCoverageWith(prep(), gen(), store, { modelKey: () => "k", interrupted: () => true });
  assert.equal(done.summary, "上午讨论缓存设计，下午讨论评测集。");
  assert.deepEqual(made, ["map", "map", "reduce", "reduce"]);
  const reduce = saved.manifest.calls.find((c: any) => c.stage === "reduce");
  assert.deepEqual(reduce.invocations.map((i: any) => [i.status, i.failure?.code ?? null]), [["failed", "coverage_call_interrupted"], ["completed", null]]);
  assert.equal(saved.manifest.execution.usedCalls, 4);
});

test("#944 operator recovery: a failed window with nothing sent reopens once, and coverage starts afresh", async () => {
  clearRawCache();
  const { db, sql } = await cloudDb();
  let t = NOW;
  const r2 = cloudBucket(() => t);
  const at = (over: Partial<Options> = {}) => opts(sql, r2, { now: () => t, ...over });
  await step("collect", at());
  const seen: string[] = [];
  void step("generate", at({ model: countingModel(seen, true) }));
  await until(() => !!coverageKey(r2) && startedCall(checkpointIn(r2)));
  const held = coverageKey(r2)!;
  // What the old code left: the window failed on the started call.
  db.prepare("UPDATE cloud_report_runs SET status = 'failed', reason = 'coverage_checkpoint_hold'").run();
  t += 3 * 3_600_000;
  assert.equal((await step("generate", at({ model: countingModel(seen) }))).runStatus, "failed", "held until an operator reopens it");
  const key = `daily-${DAY}`, when = new Date(t).toISOString();
  assert.throws(() => recoverRunSql("daily-2026-10-13'; DROP TABLE x; --", when));
  const script = await import("../scripts/cloud-report-recover.js");
  assert.deepEqual(rows(db, script.stateSql(key)), [{ status: "failed", reason: "coverage_checkpoint_hold", has_report: 0, published: 0, updated_at: rows(db, "SELECT updated_at FROM cloud_report_runs")[0].updated_at, deliveries: 0 }]);
  assert.deepEqual(script.parseArgs(["--env", "staging", "--kind", "weekly", "--from", "2026-10-12", "--to", "2026-10-18"]), { env: "staging", kind: "weekly", from: "2026-10-12", to: "2026-10-18", apply: false, verified: false });
  assert.deepEqual(script.parseArgs(["--env", "staging", "--db", "/tmp/test.sqlite", "--kind", "weekly", "--from", "2026-10-12", "--to", "2026-10-18"]), { env: "staging", db: "/tmp/test.sqlite", kind: "weekly", from: "2026-10-12", to: "2026-10-18", apply: false, verified: false });
  assert.throws(() => script.parseArgs(["--env", "prod", "--kind", "weekly", "--from", "2026-10-12", "--to", "2026-10-18"]));
  assert.throws(() => script.parseArgs(["--env", "staging", "--kind", "weekly", "--from", "2026-10-12", "--to", "2026-10-19"]), /invalid report window/);
  // Direct local SQLite recovery reopens failed cloud_report_runs and clears kv_state report_workflow rows.
  const tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "cloud-report-recover-"));
  try {
    const fileDbPath = path.join(tmpDir, "qqbot.sqlite");
    const fileDb = new DatabaseSync(fileDbPath);
    for (const file of fs.readdirSync("gateway/migrations").filter(f => f.endsWith(".sql")).sort()) {
      fileDb.exec(fs.readFileSync(path.join("gateway/migrations", file), "utf8"));
    }
    fileDb.prepare("INSERT INTO cloud_report_runs (window_key, kind, from_day, to_day, group_id, status, reason, published, updated_at) VALUES (?, 'daily', ?, ?, ?, 'failed', 'coverage_checkpoint_hold', 0, ?)").run(key, DAY, DAY, PUBLIC, when);
    fileDb.prepare("INSERT INTO kv_state (namespace, key, value, updated_at) VALUES ('report_workflow', ?, ?, ?)").run(`run:${key}`, JSON.stringify({ id: key, status: "errored" }), when);
    fileDb.prepare("INSERT INTO kv_state (namespace, key, value, updated_at) VALUES ('report_workflow', ?, ?, ?)").run(`step:${key}:generate`, JSON.stringify({ done: true }), when);
    fileDb.close();
    const dry = script.recoverWindow(fileDbPath, { env: "staging", kind: "daily", from: DAY, to: DAY, apply: false, verified: false }, new Date(t));
    assert.equal(dry.reopened, false);
    assert.equal(dry.workflowStatus, "errored");
    assert.throws(() => script.recoverWindow(fileDbPath, { env: "staging", kind: "daily", from: DAY, to: DAY, apply: true, verified: false }, new Date(t)), /--verified-no-delivery/);
    const applied = script.recoverWindow(fileDbPath, { env: "staging", kind: "daily", from: DAY, to: DAY, apply: true, verified: true }, new Date(t));
    assert.equal(applied.reopened, true);
    assert.equal(applied.workflowCleared, 2);
    assert.match(applied.trigger ?? "", /http:\/\/127\.0\.0\.1:4200\/internal\/reports\/trigger/);
    const checkDb = new DatabaseSync(fileDbPath, { readOnly: true });
    try {
      assert.deepEqual(rows(checkDb, "SELECT status, reason FROM cloud_report_runs WHERE window_key = ?", key)[0], { status: "generating", reason: "operator_recovered" });
      assert.equal(rows(checkDb, "SELECT key FROM kv_state WHERE namespace = 'report_workflow'").length, 0);
    } finally {
      checkDb.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  const apply = () => (db.prepare(recoverRunSql(key, when)).run() as { changes: number }).changes;
  db.prepare("UPDATE cloud_report_runs SET delivery_report_id = ?, delivery_id = 'd', delivery_payload_hash = ?, delivery_state = 'failed', delivery_attempts = 1, delivery_updated_at = 'x' WHERE window_key = ?").run("a".repeat(64), "b".repeat(64), key);
  assert.equal(apply(), 0, "any delivery state refuses");
  db.prepare("UPDATE cloud_report_runs SET delivery_report_id = NULL, delivery_id = NULL, delivery_payload_hash = NULL, delivery_state = NULL, delivery_attempts = 0, delivery_updated_at = NULL WHERE window_key = ?").run(key);
  db.prepare("UPDATE cloud_report_runs SET report_id = ?").run("c".repeat(64));
  assert.equal(apply(), 0, "a generated report refuses");
  db.prepare("UPDATE cloud_report_runs SET report_id = NULL").run();
  assert.equal(apply(), 1);
  assert.equal(apply(), 0, "only a failed window reopens");
  assert.deepEqual(rows(db, "SELECT status, reason FROM cloud_report_runs")[0], { status: "generating", reason: "operator_recovered" });
  seen.length = 0;
  assert.deepEqual(await step("generate", at({ model: countingModel(seen) })), { disposition: "ok", runStatus: "running" });
  assert.deepEqual(seen, ["map", "digest"], "fresh coverage");
  assert.ok([...r2.objects.keys()].some(k => k.startsWith(held.replace(/\.json$/, ".recovered-"))), "the held checkpoint is kept for inspection");
  const c = checkpointIn(r2);
  assert.equal(c.manifest.execution.usedCalls, 1, "a new execution with its own budget and deadline");
  assert.deepEqual(rows(db, "SELECT status, reason FROM cloud_report_runs")[0], { status: "review_pending", reason: null });
});

test("#944 the group Worker's model call ends at its time limit as a retryable timeout; provider failures keep their kind", async () => {
  const signals: AbortSignal[] = [];
  const hang = ((_m: unknown, _c: unknown, options?: { signal?: AbortSignal }) => {
    if (options?.signal) signals.push(options.signal);
    return { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }), result: () => new Promise(() => {}) };
  }) as any;
  const keys = { DEEPSEEK_API_KEY: "k", GEMINI_API_KEY: "k", META_API_KEY: "k" } as any;
  const began = Date.now();
  const error = await groupReviewModel(keys, undefined, undefined, hang).generate("s", "u", 50).then(() => undefined, e => e);
  assert.ok(Date.now() - began < 5_000, "returns at the limit");
  assert.deepEqual([reportFailure(error).code, reportFailure(error).retryable], ["model_timeout", true]);
  assert.ok(signals.length >= 1 && signals.every(s => s.aborted), "the provider stream was aborted");
  const { createFauxCore, fauxAssistantMessage } = await import("@earendil-works/pi-ai/providers/faux");
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses([1, 2, 3].map(() => fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 too many requests" })));
  const limited = await groupReviewModel(keys, undefined, undefined, faux.streamSimple as any).generate("s", "u", 60_000).then(() => undefined, e => e);
  assert.deepEqual([reportFailure(limited).code, reportFailure(limited).retryable], ["model_rate_limit", true]);
});

// ---------------------------------------------------------------- #952: cutover gap, review outcome in the run table

test("#952 rows D1 has but the raw segments lack (copied before the cutover) hold generation without a model call", async () => {
  clearRawCache();
  const { db, sql } = await cloudDb();
  const r2 = cloudBucket();
  await step("collect", opts(sql, r2));
  // A morning message the origin copied into D1 before the group moved to the cloud: no raw row in R2.
  db.prepare("INSERT INTO dashboard_messages (id, t, role, speaker, text, group_id) VALUES (?, ?, 'user', '群友9', ?, ?)").run("e".repeat(24), "2026-10-13T01:00:00.000Z", "切换前的讨论。", PUBLIC);
  const seen: string[] = [];
  assert.deepEqual(await step("generate", opts(sql, r2, { model: countingModel(seen) })), { disposition: "stop", runStatus: "failed", reason: "report_generation_held" });
  assert.deepEqual(seen, [], "no model call");
  assert.deepEqual(rows(db, "SELECT status, reason, report_id FROM cloud_report_runs")[0], { status: "failed", reason: "coverage_raw_incomplete", report_id: null });
  // Outside the window, another group, or after the cutoff: not this report's input.
  db.prepare("UPDATE dashboard_messages SET t = '2026-10-15T01:00:00.000Z' WHERE id = ?").run("e".repeat(24));
  db.prepare("DELETE FROM cloud_report_runs").run();
  assert.equal((await step("generate", opts(sql, r2))).disposition, "ok");
});

test("#952 the review step records its outcome in the run table, like the bot's report statuses", async () => {
  for (const [decision, status, reason] of [["accept", "review_accepted", null], ["uncertain", "review_uncertain", "report_not_public"], ["reject", "review_rejected", "report_not_public"]] as const) {
    clearRawCache();
    const { db, sql } = await cloudDb();
    const r2 = cloudBucket();
    const judge = { model: reviewModel.model, generate: async (s: string, p: string) => {
      const input = JSON.parse(p);
      if (Array.isArray(input) && input.some((u: { id: string }) => u.id.startsWith("report:"))) return JSON.stringify(input.map((u: { id: string }) => ({ id: u.id, decision, reason: "synthetic fixture" })));
      return model(s, p);
    } };
    for (const s of ["collect", "generate"] as const) await step(s, opts(sql, r2, { model: judge }));
    const outcome = await step("review", opts(sql, r2, { model: judge }));
    assert.equal(outcome.runStatus, decision === "accept" ? "running" : "not_public", decision);
    assert.deepEqual(rows(db, "SELECT status, reason FROM cloud_report_runs")[0], { status, reason }, decision);
  }
  // Hidden by an admin: not_public with the reason.
  const { db, sql, r2 } = await published();
  db.prepare("INSERT INTO review_overrides (kind, id, approved, source, updated_at) VALUES ('report', ?, 0, 'override', '2026-10-15T00:00:00.000Z')").run(rows(db, "SELECT report_id FROM cloud_report_runs")[0].report_id);
  await step("review", opts(sql, r2));
  assert.deepEqual(rows(db, "SELECT status, reason FROM cloud_report_runs")[0], { status: "not_public", reason: "report_not_public" });
});

const HELD_LEASE_OWNER = "held-by-the-minute-job";
const HELD_LEASE_UNTIL = Date.parse("2099-01-01T00:00:00.000Z");

test("#1001 collect: a held review lease answers continue at once instead of waiting inside the request", async () => {
  clearRawCache();
  const { db, sql } = await cloudDb();
  const r2 = cloudBucket();
  db.prepare("INSERT INTO job_leases (job_name, owner, lease_until, cursor, updated_at) VALUES ('dashboard_review', ?, ?, NULL, '2026-10-15T00:00:00.000Z')").run(HELD_LEASE_OWNER, HELD_LEASE_UNTIL);
  const seen: string[] = [];
  assert.deepEqual(await step("collect", opts(sql, r2, { model: countingModel(seen) })), { disposition: "continue", runStatus: "running", reason: "source_review_locked" });
  assert.deepEqual(seen, [], "no model call");
  assert.equal(rows(db, "SELECT owner FROM job_leases WHERE job_name = 'dashboard_review'")[0].owner, HELD_LEASE_OWNER, "the holder's lease is left alone");
  db.prepare("DELETE FROM job_leases WHERE job_name = 'dashboard_review'").run();
  assert.deepEqual(await step("collect", opts(sql, r2)), { disposition: "ok", runStatus: "running" });
});

test("#1001 collect: a review budget that runs out continues; the next part keeps the saved decisions and finishes", async () => {
  clearRawCache();
  const { db, sql } = await cloudDb();
  const r2 = cloudBucket();
  // Nothing reviewed yet for the window: the source review has real work.
  db.prepare("DELETE FROM dashboard_review_decisions").run();
  const seen: string[] = [];
  assert.deepEqual(await step("collect", opts(sql, r2, { reviewBudgetMs: 0, model: countingModel(seen) })), { disposition: "continue", runStatus: "running", reason: "source_review_partial" });
  assert.deepEqual(seen, [], "no batch starts after the budget");
  assert.deepEqual(await step("collect", opts(sql, r2, { model: countingModel(seen) })), { disposition: "ok", runStatus: "running" });
  const decided = rows(db, "SELECT count(*) AS n FROM dashboard_review_decisions")[0].n;
  assert.ok(decided > 0 && seen.length > 0, "the second part reviewed the window");
  seen.length = 0;
  assert.deepEqual(await step("collect", opts(sql, r2, { model: countingModel(seen) })), { disposition: "ok", runStatus: "running" });
  assert.deepEqual(seen, [], "a third part reviews nothing again");
  assert.equal(rows(db, "SELECT count(*) AS n FROM dashboard_review_decisions")[0].n, decided);
});

test("#1001 collect: reads the report window's store days and today, not every CLOUD_REVIEW_DAYS day", async () => {
  clearRawCache();
  const { sql } = await cloudDb();
  const r2 = cloudBucket();
  // A raw segment four days before the window: inside the minute job's 7 days, outside the daily report's.
  const old = new TextEncoder().encode(JSON.stringify(row("2026-10-09T01:00:00.000Z", "user", B, "四天前的讨论。")) + "\n");
  const sha = crypto.createHash("sha256").update(old).digest("hex");
  const oldKey = `${cloudGroupPrefix(PUBLIC)}sessions/2026-10-09/part-1-${sha}.jsonl`;
  r2.objects.set(oldKey, { bytes: old, meta: { sha256: sha } });
  const read: string[] = [];
  const get = r2.get.bind(r2);
  r2.get = async (key: string) => { read.push(key); return get(key); };
  assert.deepEqual(await step("collect", opts(sql, r2)), { disposition: "ok", runStatus: "running" });
  assert.ok(read.some(k => k.includes("/sessions/2026-10-13/")), "the window is read");
  assert.ok(!read.includes(oldKey), "days before the window are not read");
});

test("#1001 review: a held review lease answers continue at once", async () => {
  clearRawCache();
  const { db, sql } = await cloudDb();
  const r2 = cloudBucket();
  for (const s of ["collect", "generate"] as const) await step(s, opts(sql, r2));
  db.prepare("INSERT INTO job_leases (job_name, owner, lease_until, cursor, updated_at) VALUES ('dashboard_review', ?, ?, NULL, '2026-10-15T00:00:00.000Z')").run(HELD_LEASE_OWNER, HELD_LEASE_UNTIL);
  assert.deepEqual(await step("review", opts(sql, r2)), { disposition: "continue", runStatus: "running", reason: "report_review_locked" });
  assert.equal(rows(db, "SELECT status FROM cloud_report_runs")[0].status, "review_pending");
  db.prepare("DELETE FROM job_leases WHERE job_name = 'dashboard_review'").run();
  assert.equal((await step("review", opts(sql, r2))).disposition, "ok");
});

// ---------------------------------------------------------------- #1010: a chunk too long after compression is split

test("#1010 cloud generate: a chunk still too long after its compression is halved, and the report is reviewed and published", async () => {
  clearRawCache();
  const { db, sql } = await cloudDb();
  const r2 = cloudBucket();
  await step("collect", opts(sql, r2));
  const seen: string[] = [];
  // The 2026-10-19 shape: the summary grows with the messages it covers, compression takes 4% off.
  const verbose = { model: reviewModel.model, generate: async (s: string, p: string) => {
    const input = JSON.parse(p);
    if (s.includes("群聊覆盖压缩器")) {
      seen.push(`map${input.messages.length}`);
      return JSON.stringify({ summary: "讨论了上下文缓存与工具重试。" + "细".repeat(Math.max(0, 300 * input.messages.length - 14)) });
    }
    if (input.candidate) { seen.push("compress"); const cps = [...input.candidate]; return JSON.stringify({ summary: cps.slice(0, Math.floor(cps.length * 0.96)).join("") }); }
    seen.push(callKind(s));
    return model(s, p);
  } };
  assert.deepEqual(await step("generate", opts(sql, r2, { model: verbose })), { disposition: "ok", runStatus: "running" });
  const whole = Number(seen[0].slice(3)), half = Math.floor(whole / 2);
  assert.ok(whole >= 4 && 300 * whole * 0.96 > 1400 && 300 * (whole - half) <= 1400, `${whole} messages in the chunk`);
  assert.deepEqual(seen, [`map${whole}`, "compress", `map${half}`, `map${whole - half}`, "reduce", "digest"]);
  const c = checkpointIn(r2);
  assert.equal(c.manifest.execution.version, 5, "#1047: new executions are version 5");
  assert.deepEqual(c.manifest.calls.filter((call: any) => call.stage === "map").map((call: any) => [call.span ?? null, call.status]),
    [[null, "overflow"], [[0, half], "completed"], [[half, whole], "completed"]]);
  assert.equal(rows(db, "SELECT status FROM cloud_report_runs")[0].status, "review_pending");
  // The reviewer gets the halves as supporting summaries; nothing of the failed candidate.
  assert.equal((await step("review", opts(sql, r2))).disposition, "ok");
  assert.equal(rows(db, "SELECT status FROM cloud_report_runs")[0].status, "review_accepted");
  assert.equal((await step("archive", opts(sql, r2))).disposition, "ok");
  assert.equal(rows(db, "SELECT count(*) AS n FROM public_reports")[0].n, 1);
});

// ---------------------------------------------------------------- #1029: schema slips stay inside the generate request

test("#1029 cloud generate: a schema slip is called again in the same request, not by a Workflow retry; logs name extra keys, never values", async () => {
  const SUMMARY = "讨论了上下文缓存与工具重试。";
  {
    clearRawCache();
    const { db, sql } = await cloudDb();
    const r2 = cloudBucket();
    await step("collect", opts(sql, r2));
    const logs: Record<string, unknown>[] = [], seen: string[] = [];
    const log = (event: string, data: Record<string, unknown>) => { logs.push({ event, ...data }); };
    // First a key that may carry text (retried), then a numeric length (taken, dropped).
    const slipping = { model: reviewModel.model, generate: async (s: string, p: string) => {
      const kind = callKind(s); seen.push(kind);
      if (kind === "map" && seen.length === 1) return JSON.stringify({ summary: SUMMARY, 备注: "夹带的内容" });
      if (kind === "map") return JSON.stringify({ summary: SUMMARY, length: [...SUMMARY].length });
      return model(s, p);
    } };
    assert.deepEqual(await step("generate", opts(sql, r2, { model: slipping, log })), { disposition: "ok", runStatus: "running" }, "one step, no Workflow retry");
    assert.deepEqual(seen, ["map", "map", "digest"]);
    assert.equal(rows(db, "SELECT status FROM cloud_report_runs")[0].status, "review_pending");
    const generated = logs.find(l => l.event === "cloud_report_generated")!;
    assert.deepEqual([generated.schemaInvalid, generated.schemaExtraIgnored, generated.schemaExtraKeys], [1, 1, "length,other"]);
    assert.doesNotMatch(JSON.stringify(logs), /夹带|备注/);
    const map = checkpointIn(r2).manifest.calls.find((call: any) => call.stage === "map");
    assert.deepEqual(map.invocations.map((i: any) => [i.status, i.failure?.code ?? null]), [["failed", "coverage_schema"], ["completed", null]]);
  }
  {
    clearRawCache();
    const { db, sql } = await cloudDb();
    const r2 = cloudBucket();
    await step("collect", opts(sql, r2));
    const logs: Record<string, unknown>[] = [], seen: string[] = [];
    const log = (event: string, data: Record<string, unknown>) => { logs.push({ event, ...data }); };
    const stubborn = { model: reviewModel.model, generate: async (s: string, p: string) => {
      seen.push(callKind(s));
      return callKind(s) === "map" ? JSON.stringify({ summary: SUMMARY, topics: ["夹带的话题"] }) : model(s, p);
    } };
    assert.deepEqual(await step("generate", opts(sql, r2, { model: stubborn, log })), { disposition: "retry", runStatus: "pending", reason: "report_generation_retryable" });
    assert.deepEqual(seen, ["map", "map", "map"], "bounded: one call and two retries in the request");
    const failed = logs.find(l => l.event === "cloud_report_generation_failed")!;
    assert.deepEqual([failed.code, failed.schemaInvalid, failed.schemaExtraKeys], ["coverage_schema", 3, "topics"]);
    assert.doesNotMatch(JSON.stringify(logs), /夹带/);
    assert.equal(rows(db, "SELECT status FROM cloud_report_runs")[0].status, "generating");
    // The Workflow's retry resumes the same call; a good answer finishes it.
    assert.deepEqual(await step("generate", opts(sql, r2)), { disposition: "ok", runStatus: "running" });
    assert.equal(checkpointIn(r2).manifest.execution.usedCalls, 4, "the failed attempts stay charged");
  }
});

// ---------------------------------------------------------------- #1040: a long weekly keeps its Workflow retries for requests that get nowhere

test("#1040 cloud generate: a retryable failure after this request's calls continues in a new part; one with no progress still retries", async () => {
  const { ProviderError } = await import("../src/provider-error.js");
  clearRawCache();
  const { db, sql } = await cloudDb();
  const r2 = cloudBucket();
  await step("collect", opts(sql, r2));
  const seen: string[] = [];
  let digestFailures = 2;
  const flaky = { model: reviewModel.model, generate: async (s: string, p: string) => {
    const kind = callKind(s); seen.push(kind);
    if (kind === "digest" && digestFailures-- > 0) throw new ProviderError("service");
    return model(s, p);
  } };
  // The map finished in this request, then the digest failed: the next part (with fresh retries), not a retry of this one.
  assert.deepEqual(await step("generate", opts(sql, r2, { model: flaky })), { disposition: "continue", runStatus: "running", reason: "generation_retry_after_progress" });
  assert.deepEqual(seen, ["map", "digest"]);
  assert.equal(rows(db, "SELECT status FROM cloud_report_runs")[0].status, "generating");
  // Nothing new finished in this one: the Workflow's retry (with its backoff), as before.
  assert.deepEqual(await step("generate", opts(sql, r2, { model: flaky })), { disposition: "retry", runStatus: "pending", reason: "report_generation_retryable" });
  assert.deepEqual(seen, ["map", "digest", "digest"], "the finished map is not called again");
  assert.deepEqual(await step("generate", opts(sql, r2, { model: flaky })), { disposition: "ok", runStatus: "running" });
  assert.equal(rows(db, "SELECT status FROM cloud_report_runs")[0].status, "review_pending");
  // A failure that is not retryable still settles the window, progress or not.
  clearRawCache();
  const other = await cloudDb();
  const r2b = cloudBucket();
  await step("collect", opts(other.sql, r2b));
  const denied = { model: reviewModel.model, generate: async (s: string, p: string) => { if (callKind(s) === "digest") throw new ProviderError("authentication"); return model(s, p); } };
  assert.deepEqual(await step("generate", opts(other.sql, r2b, { model: denied })), { disposition: "stop", runStatus: "failed", reason: "report_generation_held" });
  assert.equal(rows(other.db, "SELECT status FROM cloud_report_runs")[0].status, "failed");
});

test("#1040 cloud generate: a digest the checks reject is asked again in the same request, at most twice more", async () => {
  const bad = JSON.stringify({ overview: "精选", items: [{ sourceId: "0".repeat(24), title: "不存在的来源", reason: "合成的错误输出，来源不在候选里。" }] });
  {
    clearRawCache();
    const { db, sql } = await cloudDb();
    const r2 = cloudBucket();
    await step("collect", opts(sql, r2));
    const seen: string[] = [], logs: Record<string, unknown>[] = [];
    let wrong = 2;
    const slipping = { model: reviewModel.model, generate: async (s: string, p: string) => {
      const kind = callKind(s); seen.push(kind);
      return kind === "digest" && wrong-- > 0 ? bad : model(s, p);
    } };
    assert.deepEqual(await step("generate", opts(sql, r2, { model: slipping, log: (event, data) => { logs.push({ event, ...data }); } })), { disposition: "ok", runStatus: "running" }, "one step");
    assert.deepEqual(seen, ["map", "digest", "digest", "digest"]);
    assert.deepEqual(logs.filter(l => l.event === "cloud_report_digest_retry").map(l => [l.code, l.attempt]), [["digest_source", 1], ["digest_source", 2]]);
    assert.equal(rows(db, "SELECT status FROM cloud_report_runs")[0].status, "review_pending");
    assert.equal((await step("review", opts(sql, r2))).disposition, "ok", "the recorded digest call is the one that was accepted");
  }
  {
    clearRawCache();
    const { sql } = await cloudDb();
    const r2 = cloudBucket();
    await step("collect", opts(sql, r2));
    const seen: string[] = [];
    const stubborn = { model: reviewModel.model, generate: async (s: string, p: string) => { const kind = callKind(s); seen.push(kind); return kind === "digest" ? bad : model(s, p); } };
    // Bounded: three digests in the request; the map finished in it, so the next part follows (#1040), then a retry.
    assert.equal((await step("generate", opts(sql, r2, { model: stubborn }))).disposition, "continue");
    assert.deepEqual(seen, ["map", "digest", "digest", "digest"]);
    assert.deepEqual(await step("generate", opts(sql, r2, { model: stubborn })), { disposition: "retry", runStatus: "pending", reason: "report_generation_retryable" });
    assert.deepEqual(seen.slice(4), ["digest", "digest", "digest"]);
  }
});
