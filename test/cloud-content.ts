import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { GROUP_AGENT_CRONS } from "../src/server/qqbot-app.js";

const { d1Sql } = await import("../src/db/sql.js");
const { fakeD1 } = await import("./fake-d1.js");
const { runCloudKnowledge, KNOWLEDGE_SQL, LEASE_SQL } = await import("../src/dashboard/cloud-knowledge.js");
const { runCloudEntries, cloudConversations, dayInZone, ENTRIES_SQL } = await import("../src/entries/cloud-distill.js");
const { LEGACY_REPORT_TIME_ZONE } = await import("../src/report-calendar.js");
const { contentJobs, contentGroups, runContentJob, CONTENT_CRONS } = await import("../src/group-agent/content-jobs.js");
const worker = (await import("../src/group-agent/worker.js")).default;
const { WORKSPACE_CRON } = await import("../src/group-agent/workspace-job.js");
const { SEAL_CRON } = await import("../src/group-agent/seal-days.js");
const { DREAM_CRON } = await import("../src/group-agent/dream-job.js");
const { DAILY_STATS_CRON } = await import("../src/group-agent/daily-stats-job.js");
const { PROFILE_CRON } = await import("../src/group-agent/profile-job.js");
const { CONTRIBUTOR_STATS_CRON } = await import("../src/group-agent/contributor-stats-job.js");
type SqlDb = import("../src/db/sql.js").SqlDb;
type SqlStatement = import("../src/db/sql.js").SqlStatement;
type SqlValue = import("../src/db/sql.js").SqlValue;
type DashMessage = import("../src/dashboard/store-types.js").DashMessage;

const CLOUD = 40001, OTHER = 40002;
const ZONE = LEGACY_REPORT_TIME_ZONE;
const hex = (seed: string) => crypto.createHash("sha256").update(seed).digest("hex").slice(0, 24);
const msg = (seed: string, t: string, role: "user" | "bot", speaker: string, text: string, groupId: number): DashMessage => ({ id: hex(seed), t, role, speaker, text, groupId });

function migrated(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const file of fs.readdirSync("gateway/migrations").filter(f => f.endsWith(".sql")).sort()) {
    db.exec(fs.readFileSync(path.join("gateway/migrations", file), "utf8"));
  }
  return db;
}
const putDashboard = (db: DatabaseSync, rows: DashMessage[]) => {
  for (const m of rows) db.prepare("INSERT INTO dashboard_messages (id, t, role, speaker, text, group_id) VALUES (?, ?, ?, ?, ?, ?)").run(m.id, m.t, m.role, m.speaker, m.text, m.groupId ?? null);
};
const meta = (db: DatabaseSync, key: string) => (db.prepare("SELECT value FROM kv_state WHERE namespace = 'dashboard_review' AND key = ?").get(key) as { value: string } | undefined)?.value;
const setMeta = (db: DatabaseSync, key: string, value: string) => db.prepare("INSERT INTO kv_state (namespace, key, value, updated_at) VALUES ('dashboard_review', ?, ?, '2026-10-15T00:00:00.000Z') ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(key, value);

// ---------------------------------------------------------------- knowledge

const K_MSGS = [
  msg("k1", "2026-10-14T01:00:00.000Z", "user", "群友1", "工具调用失败后怎样重试才不会重复执行有副作用的操作？", CLOUD),
  msg("k2", "2026-10-14T01:00:30.000Z", "bot", "bot", "先给有副作用的工具写幂等键，重试时带上同一个键，服务端按键去重。", CLOUD),
  msg("o1", "2026-10-14T01:10:00.000Z", "user", "群友2", "别的群的问题：评测集多久更新一次？", OTHER),
  msg("k3", "2026-10-14T02:00:00.000Z", "user", "群友2", "分享一个检索评测的做法：先建离线评测集，再按召回率迭代分块。", CLOUD),
  msg("k4", "2026-10-14T02:05:00.000Z", "user", "群友1", "哈哈", CLOUD),
];

/** A deterministic model: items for the ids it is shown, including a duplicate topic, a made-up source and a bad kind. */
function knowledgeModel(calls: string[]) {
  return async (_system: string, prompt: string) => {
    calls.push(prompt);
    const ids = [...prompt.matchAll(/^\[([0-9a-f]{24})\]/gm)].map(m => m[1]);
    const items: unknown[] = [];
    if (ids.includes(hex("k1"))) {
      items.push({ kind: "qa", topic: "工具调用 重试 与幂等", summary: "有副作用的工具用幂等键重试。", confidence: "high", sourceIds: [hex("k1"), hex("k2")] });
      items.push({ kind: "qa", topic: "工具调用重试与幂等", summary: "重复的主题只留一条。", confidence: "low", sourceIds: [hex("k1")] });
    }
    if (ids.includes(hex("k3"))) items.push({ kind: "reference", topic: "检索评测的做法", summary: "先建离线评测集，再按召回率迭代分块。", confidence: "low", sourceIds: [hex("k3"), "not-a-real-id"] });
    items.push({ kind: "qa", topic: "编造来源", summary: "没有真实来源", confidence: "high", sourceIds: ["ffffffffffffffffffffffff"] });
    items.push({ kind: "chat", topic: "坏类型", summary: "kind 不对", confidence: "high", sourceIds: ids.slice(0, 1) });
    return "```json\n" + JSON.stringify(items) + "\n```";
  };
}
const shape = (items: { kind: string; topic: string; summary: string; confidence: string; sourceRefs: unknown }[]) =>
  items.map(({ kind, topic, summary, confidence, sourceRefs }) => ({ kind, topic, summary, confidence, sourceRefs })).sort((a, b) => a.topic.localeCompare(b.topic));
const cloudItems = (db: DatabaseSync) => (db.prepare("SELECT kind, topic, summary, confidence, source_refs FROM dashboard_knowledge_items").all() as any[])
  .map(r => ({ kind: r.kind, topic: r.topic, summary: r.summary, confidence: r.confidence, sourceRefs: JSON.parse(r.source_refs) }));
const NOW = Date.parse("2026-10-15T00:00:00.000Z");

test("knowledge: without a copied state the first run starts at the current time and calls no model", async () => {
  const db = migrated();
  putDashboard(db, K_MSGS);
  const calls: string[] = [];
  const result = await runCloudKnowledge({ sql: d1Sql(fakeD1(db)), groups: [CLOUD], generate: knowledgeModel(calls), now: () => NOW });
  assert.equal(result.status, "started");
  assert.equal(calls.length, 0);
  assert.equal(JSON.parse(meta(db, "knowledge_state")!).cursorTime, new Date(NOW).toISOString());
  assert.equal((await runCloudKnowledge({ sql: d1Sql(fakeD1(db)), groups: [CLOUD], generate: knowledgeModel(calls), now: () => NOW + 1 })).status, "no_new_messages");
  assert.equal(calls.length, 0);
  assert.equal((await runCloudKnowledge({ sql: d1Sql(fakeD1(db)), groups: [], generate: knowledgeModel(calls) })).status, "not_configured");
});

test("knowledge: extracts cloud group items only and bumps revision for the review job", async () => {
  const db = migrated();
  putDashboard(db, K_MSGS);
  setMeta(db, "knowledge_state", JSON.stringify({ cursorTime: "2026-10-13T00:00:00.000Z", consecutiveFailures: 0 }));
  setMeta(db, "revision", "copy-1");
  const cloudCalls: string[] = [];
  const result = await runCloudKnowledge({ sql: d1Sql(fakeD1(db)), groups: [CLOUD], generate: knowledgeModel(cloudCalls), now: () => NOW });
  assert.deepEqual({ status: result.status, added: result.added, scanned: result.scanned }, { status: "ok", added: 2, scanned: 4 });
  assert.ok(!cloudCalls.join("").includes(hex("o1")), "other groups never reach the prompt");
  assert.deepEqual(shape(cloudItems(db)), [
    { kind: "qa", topic: "工具调用 重试 与幂等", summary: "有副作用的工具用幂等键重试。", confidence: "high", sourceRefs: [{ id: hex("k1"), t: K_MSGS[0].t, speaker: "群友1" }, { id: hex("k2"), t: K_MSGS[1].t, speaker: "bot" }] },
    { kind: "reference", topic: "检索评测的做法", summary: "先建离线评测集，再按召回率迭代分块。", confidence: "low", sourceRefs: [{ id: hex("k3"), t: K_MSGS[3].t, speaker: "群友2" }] },
  ]);

  const state = JSON.parse(meta(db, "knowledge_state")!);
  assert.equal(state.cursorTime, K_MSGS[4].t);
  assert.equal(state.consecutiveFailures, 0);
  assert.notEqual(meta(db, "revision"), "copy-1");
  const sources = db.prepare("SELECT message_id FROM dashboard_knowledge_sources ORDER BY message_id").all().map((r: any) => r.message_id);
  assert.deepEqual(sources, [hex("k1"), hex("k2"), hex("k3")].sort());
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM dashboard_knowledge_items WHERE dedupe_key IS NOT NULL").get() as { n: number }).n, 2);
  // Nothing new: no model call, nothing written.
  const again = await runCloudKnowledge({ sql: d1Sql(fakeD1(db)), groups: [CLOUD], generate: knowledgeModel(cloudCalls), now: () => NOW + 1 });
  assert.equal(again.status, "no_new_messages");
  assert.equal(cloudCalls.length, 1);
});

test("knowledge: items copied from the bot get dedupe keys before the next batch", async () => {
  const db = migrated();
  putDashboard(db, K_MSGS);
  setMeta(db, "knowledge_state", JSON.stringify({ cursorTime: "2026-10-13T00:00:00.000Z", consecutiveFailures: 0 }));
  db.prepare("INSERT INTO dashboard_knowledge_items (id, created_at, kind, topic, summary, confidence, source_refs) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run("copied-item", "2026-10-12T00:00:00.000Z", "qa", "工具调用重试与幂等", "源站提炼过的同一主题。", "high", JSON.stringify([{ id: hex("k1"), t: K_MSGS[0].t, speaker: "群友1" }]));
  setMeta(db, "revision", "copy-2");
  const result = await runCloudKnowledge({ sql: d1Sql(fakeD1(db)), groups: [CLOUD], generate: knowledgeModel([]), now: () => NOW });
  assert.equal(result.added, 1, "the copied topic is not added again");
  assert.deepEqual(cloudItems(db).map(i => i.topic).sort(), ["工具调用重试与幂等", "检索评测的做法"].sort());
});

test("knowledge: a failed model call or an unparsable reply backs off and keeps the cursor", async () => {
  const db = migrated();
  putDashboard(db, K_MSGS);
  setMeta(db, "knowledge_state", JSON.stringify({ cursorTime: "2026-10-13T00:00:00.000Z", consecutiveFailures: 0 }));
  const sql = d1Sql(fakeD1(db));
  const failing = await runCloudKnowledge({ sql, groups: [CLOUD], generate: async () => { throw new Error("upstream said: secret text"); }, now: () => NOW });
  assert.deepEqual({ status: failing.status, reason: failing.reason }, { status: "error", reason: "model_error" });
  let state = JSON.parse(meta(db, "knowledge_state")!);
  assert.equal(state.consecutiveFailures, 1);
  assert.equal(state.lastError, "model_error", "only the code is stored");
  assert.equal(state.cursorTime, "2026-10-13T00:00:00.000Z");
  let called = false;
  assert.equal((await runCloudKnowledge({ sql, groups: [CLOUD], generate: async () => { called = true; return "[]"; }, now: () => NOW + 60_000 })).status, "backoff_pending");
  assert.equal(called, false);
  const bad = await runCloudKnowledge({ sql, groups: [CLOUD], generate: async () => "not json", now: () => NOW + 11 * 60_000 });
  assert.equal(bad.reason, "invalid_json");
  state = JSON.parse(meta(db, "knowledge_state")!);
  assert.equal(state.consecutiveFailures, 2);
  assert.equal(Date.parse(state.nextRetryAt), NOW + 11 * 60_000 + 20 * 60_000);
  assert.equal(cloudItems(db).length, 0);
});

test("knowledge: one run at a time", async () => {
  const db = migrated();
  db.prepare("INSERT INTO job_leases (job_name, owner, lease_until, cursor, updated_at) VALUES ('cloud_knowledge', 'other', ?, NULL, ?)").run(NOW + 60_000, new Date(NOW).toISOString());
  assert.equal((await runCloudKnowledge({ sql: d1Sql(fakeD1(db)), groups: [CLOUD], generate: knowledgeModel([]), now: () => NOW })).status, "locked");
  // An expired lease is taken over.
  assert.equal((await runCloudKnowledge({ sql: d1Sql(fakeD1(db)), groups: [CLOUD], generate: knowledgeModel([]), now: () => NOW + 120_000 })).status, "started");
  assert.equal(db.prepare("SELECT owner FROM job_leases WHERE job_name = 'cloud_knowledge'").get(), undefined, "the lease is released");
});

// ---------------------------------------------------------------- entries

const E_NOW = Date.parse("2026-10-15T06:00:00.000Z");
const PUB = [
  msg("q1", "2026-10-14T01:00:00.000Z", "user", "群友1", "agent 的上下文缓存应该怎么设计，才能避免重复计算检索结果？", CLOUD),
  msg("a1", "2026-10-14T01:00:30.000Z", "bot", "bot", "按输入哈希做缓存键，检索结果和模型输出分开存，文档版本变化时让条目失效。", CLOUD),
  msg("q2", "2026-10-14T02:00:00.000Z", "user", "群友2", "闲聊：今天的会开完了吗？", CLOUD),
  msg("a2", "2026-10-14T02:00:30.000Z", "bot", "bot", "开完了。", CLOUD),
  msg("s1", "2026-10-14T03:00:00.000Z", "user", "群友2", "分享检索评测的做法：先建离线评测集，再按召回率迭代分块策略。", CLOUD),
  msg("q3", "2026-10-14T04:00:00.000Z", "user", "群友3", "别的群：怎么选向量库？", OTHER),
  msg("a3", "2026-10-14T04:00:30.000Z", "bot", "bot", "看数据量和过滤需求。", OTHER),
  msg("old", "2026-09-01T01:00:00.000Z", "user", "群友1", "窗口之外的旧分享：提示词要写清边界。", CLOUD),
];

function seedEntries(db: DatabaseSync) {
  putDashboard(db, PUB);
  for (const m of PUB) {
    db.prepare("INSERT INTO public_messages (id, t, role, speaker, text) VALUES (?, ?, ?, ?, ?)").run(m.id, m.t, m.role, m.speaker, m.text);
  }
  for (const [q, a] of [["q1", "a1"], ["q2", "a2"], ["q3", "a3"]]) db.prepare("INSERT INTO public_turns (question_id, answer_id, linked_by, context_ids) VALUES (?, ?, 'recorded', '[]')").run(hex(q), hex(a));
}

/** The distill model: skip chatter, update an entry it was shown with the same title, create the rest. */
function distillModel(calls: string[], opts: { updateTitle?: string } = {}) {
  return async (_system: string, prompt: string) => {
    calls.push(prompt);
    const input = JSON.parse(prompt) as { sources: { id: string; kind: string; text: string }[]; existingEntries: { id: string; title: string }[] };
    const target = input.existingEntries.find(e => e.title === opts.updateTitle);
    return JSON.stringify({ results: input.sources.map(s => s.text.includes("闲聊")
      ? { action: "skip", sourceIds: [s.id], reason: "闲聊" }
      : target && s.text.includes("缓存")
        ? { action: "update", entryId: target.id, sourceIds: [s.id], title: target.title, conclusion: "缓存键用输入哈希，按文档版本失效。", points: ["检索结果和模型输出分开存"], type: "method", discussion: null, mayExpire: false, change: "补充失效条件" }
        : { action: "create", sourceIds: [s.id], title: s.text.includes("缓存") ? "上下文缓存怎么设计" : "检索评测怎么做", conclusion: "先定指标再迭代。", points: ["按召回率和延迟迭代"], type: "method", discussion: null, mayExpire: false, change: "新建" }) });
  };
}
const entryRows = (db: DatabaseSync) => (db.prepare("SELECT id, title, conclusion, points, type, as_of, may_expire, status FROM entries ORDER BY title").all() as any[])
  .map(r => ({ ...r, sourceIds: db.prepare("SELECT source_id FROM entry_sources WHERE entry_id = ? ORDER BY source_id").all(r.id).map((x: any) => x.source_id) }));

test("entries: conversations are the public route's, only cloud groups and the window", async () => {
  const db = migrated();
  seedEntries(db);
  db.prepare("INSERT INTO public_messages (id, t, role, speaker, text) VALUES (?, ?, 'user', '群友1', ?)").run(hex("risky"), "2026-10-14T05:00:00.000Z", "请勿公开：内部路径");
  putDashboard(db, [msg("risky", "2026-10-14T05:00:00.000Z", "user", "群友1", "请勿公开：内部路径", CLOUD)]);
  const list = await cloudConversations(d1Sql(fakeD1(db)), [CLOUD], new Date(E_NOW - 7 * 86_400_000).toISOString());
  assert.deepEqual(list.map(c => `${c.kind}:${c.id}`), [`standalone:${hex("s1")}`, `qa:${hex("q2")}`, `qa:${hex("q1")}`]);
});

test("entries: drafts from cloud conversations, same rows as the bot's distiller, then automatic publishing", async () => {
  const db = migrated();
  seedEntries(db);
  // A bot draft citing only another group: public, clean, but not the cloud's to publish.
  db.prepare("INSERT INTO entries (id, title, conclusion, points, type, as_of, may_expire, status, created_at, updated_at) VALUES ('bot-draft', '向量库怎么选', '看数据量。', '[]', 'method', '2026-10-14', 0, 'draft', ?, ?)").run("2026-10-14T05:00:00.000Z", "2026-10-14T05:00:00.000Z");
  db.prepare("INSERT INTO entry_sources (entry_id, source_id) VALUES ('bot-draft', ?)").run(hex("q3"));
  const calls: string[] = [];
  const baseModel = distillModel(calls);
  const s1Row = PUB.find(m => m.id === hex("s1"))!;
  // s1 is withdrawn after the projection (before auto-publish), so its draft waits.
  const result = await runCloudEntries({
    sql: d1Sql(fakeD1(db)), groups: [CLOUD], zone: ZONE, days: 7, now: () => E_NOW,
    generate: async (system, prompt) => {
      db.prepare("DELETE FROM public_messages WHERE id = ?").run(hex("s1"));
      return baseModel(system, prompt);
    },
  });
  assert.deepEqual({ ...result }, { status: "ok", created: 2, updated: 0, pending: 0, skipped: 1, scanned: 3, batches: 1, published: 1 });
  const prompt = JSON.parse(calls[0]);
  assert.deepEqual(prompt.sources.map((s: any) => s.id), [hex("q1"), hex("q2"), hex("s1")]);
  assert.ok(!calls[0].includes("群友"), "speakers never reach the prompt");
  const rows = entryRows(db);
  assert.deepEqual(rows.map(r => [r.title, r.status]), [["上下文缓存怎么设计", "published"], ["向量库怎么选", "draft"], ["检索评测怎么做", "draft"]]);
  assert.equal(rows[0].as_of, dayInZone(ZONE)(PUB[1].t));
  const auto = db.prepare("SELECT summary FROM entry_revisions WHERE entry_id = ? ORDER BY seq").all(rows[0].id).map((r: any) => r.summary);
  assert.deepEqual(auto, ["新建", "审核：自动发布"]);
  assert.deepEqual(db.prepare("SELECT source_id, outcome FROM distill_sources ORDER BY source_id").all().map((r: any) => [r.source_id, r.outcome]),
    [[hex("q1"), "entry"], [hex("q2"), "skipped"], [hex("s1"), "entry"]].sort((a, b) => a[0].localeCompare(b[0])));

  // Nothing new: no model call; s1 becomes public again and its draft goes out on the next sweep.
  db.prepare("INSERT INTO public_messages (id, t, role, speaker, text) VALUES (?, ?, ?, ?, ?)").run(s1Row.id, s1Row.t, s1Row.role, s1Row.speaker, s1Row.text);
  const next = await runCloudEntries({ sql: d1Sql(fakeD1(db)), groups: [CLOUD], generate: distillModel(calls), zone: ZONE, days: 7, now: () => E_NOW + 1000 });
  assert.deepEqual({ status: next.status, published: next.published }, { status: "no_new_sources", published: 1 });
  assert.equal(calls.length, 1);
  assert.deepEqual(entryRows(db).map(r => r.status), ["published", "draft", "published"]);
  // CLOUD_AUTO_PUBLISH=off: distill only.
  db.prepare("UPDATE entries SET status = 'draft' WHERE title = '检索评测怎么做'").run();
  assert.equal((await runCloudEntries({ sql: d1Sql(fakeD1(db)), groups: [CLOUD], generate: distillModel(calls), zone: ZONE, days: 7, now: () => E_NOW + 2000, autoPublish: false })).published, 0);
});

test("entries: an update of a published entry waits as a pending revision", async () => {
  const db = migrated();
  seedEntries(db);
  db.prepare("INSERT INTO entries (id, title, conclusion, points, type, as_of, may_expire, status, created_at, updated_at) VALUES ('pub', '上下文缓存怎么设计', '旧结论。', '[]', 'method', '2026-10-01', 0, 'published', ?, ?)").run("2026-10-01T00:00:00.000Z", "2026-10-01T00:00:00.000Z");
  db.prepare("INSERT INTO entry_sources (entry_id, source_id) VALUES ('pub', ?)").run(hex("old"));
  const result = await runCloudEntries({ sql: d1Sql(fakeD1(db)), groups: [CLOUD], generate: distillModel([], { updateTitle: "上下文缓存怎么设计" }), zone: ZONE, days: 7, now: () => E_NOW, autoPublish: false });
  assert.equal(result.pending, 1);
  const row = db.prepare("SELECT status, conclusion FROM entries WHERE id = 'pub'").get() as any;
  assert.deepEqual({ ...row }, { status: "published", conclusion: "旧结论。" });
  const pending = JSON.parse((db.prepare("SELECT pending_payload FROM entries WHERE id = 'pub'").get() as any).pending_payload);
  assert.deepEqual(pending.sourceIds, [hex("old"), hex("q1")].sort());
  assert.equal(pending.conclusion, "缓存键用输入哈希，按文档版本失效。");
});

test("entries: an admin edit during the model call wins; the batch is rolled back and retried later", async () => {
  const db = migrated();
  seedEntries(db);
  db.prepare("INSERT INTO entries (id, title, conclusion, points, type, as_of, may_expire, status, created_at, updated_at) VALUES ('draft', '上下文缓存怎么设计', '旧结论。', '[]', 'method', '2026-10-01', 0, 'draft', ?, ?)").run("2026-10-01T00:00:00.000Z", "2026-10-01T00:00:00.000Z");
  db.prepare("INSERT INTO entry_sources (entry_id, source_id) VALUES ('draft', ?)").run(hex("old"));
  const model = distillModel([], { updateTitle: "上下文缓存怎么设计" });
  const result = await runCloudEntries({
    sql: d1Sql(fakeD1(db)), groups: [CLOUD], zone: ZONE, days: 7, now: () => E_NOW, autoPublish: false,
    generate: async (system, prompt, timeout) => {
      db.prepare("UPDATE entries SET status = 'hidden', updated_at = ? WHERE id = 'draft'").run("2026-10-15T05:59:00.000Z");
      return model(system, prompt, timeout);
    },
  });
  assert.deepEqual({ status: result.status, reason: result.reason }, { status: "error", reason: "write" });
  assert.equal((db.prepare("SELECT status FROM entries WHERE id = 'draft'").get() as any).status, "hidden");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM distill_sources").get() as any).n, 0);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM entries").get() as any).n, 1, "no entry was created by the rolled-back batch");
  assert.equal(JSON.parse((db.prepare("SELECT value FROM kv_state WHERE namespace = 'cloud_content' AND key = 'entries_state'").get() as any).value).failures, 1);
});

test("entries: three failures in a row skip the oldest source only", async () => {
  const db = migrated();
  seedEntries(db);
  const sql = d1Sql(fakeD1(db));
  let now = E_NOW;
  const run = () => runCloudEntries({ sql, groups: [CLOUD], generate: async () => "not json", zone: ZONE, days: 7, now: () => now, autoPublish: false });
  assert.equal((await run()).reason, "invalid_json");
  assert.equal((await run()).status, "backoff_pending");
  now += 11 * 60_000;
  assert.equal((await run()).gaveUp, undefined);
  now += 21 * 60_000;
  const third = await run();
  assert.deepEqual({ reason: third.reason, gaveUp: third.gaveUp }, { reason: "invalid_json", gaveUp: true });
  assert.deepEqual(db.prepare("SELECT source_id, outcome, reason FROM distill_sources").all().map((r: any) => ({ ...r })), [{ source_id: hex("q1"), outcome: "skipped", reason: "failed:invalid_json" }]);
  assert.equal(JSON.parse((db.prepare("SELECT value FROM kv_state WHERE namespace = 'cloud_content' AND key = 'entries_state'").get() as any).value).failures, undefined);
  // The bot's own distill keys in kv_state are not touched.
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM kv_state WHERE namespace = 'distill'").get() as any).n, 0);
});

// ---------------------------------------------------------------- the Worker

test("worker: jobs are off unless named, groups are CLOUD_GROUPS within DASHBOARD_GROUPS, crons match runtime schedule", async () => {
  assert.deepEqual([...contentJobs({ CLOUD_CONTENT: " knowledge, Entries ,on" } as any)].sort(), ["entries", "knowledge"]);
  assert.equal(contentJobs({} as any).size, 0);
  assert.deepEqual(contentGroups({ CLOUD_GROUPS: `${CLOUD},${OTHER}`, DASHBOARD_GROUPS: `${CLOUD}` } as any), [CLOUD]);
  let touched = false;
  const env = { get DB() { touched = true; return undefined; } } as any;
  assert.equal(await runContentJob("knowledge", env), undefined);
  assert.equal(touched, false, "an unnamed job does not even look for D1");
  const crons = [...GROUP_AGENT_CRONS];
  assert.deepEqual(crons.filter(c => c !== "* * * * *" && c !== WORKSPACE_CRON && c !== SEAL_CRON && c !== DAILY_STATS_CRON && c !== PROFILE_CRON && c !== DREAM_CRON && c !== CONTRIBUTOR_STATS_CRON).sort(), Object.keys(CONTENT_CRONS).sort());
  // Each cron runs its own job. The every-minute cron also checks an open mention (#1019) and the answer delivery failure rate (#1463) and is the one that looks for D1.
  const waited: Promise<unknown>[] = [];
  for (const cron of crons) await worker.scheduled({ cron }, env, { waitUntil: p => { waited.push(p); } });
  assert.equal(waited.length, crons.length + 2);
  assert.deepEqual(await Promise.all(waited), Array(crons.length + 2).fill(undefined));
  assert.equal(touched, true, "the every-minute cron looks for D1 to check an open mention, and stops when DB is missing");
});

const runNow = (env: any, body: unknown, method = "POST") =>
  worker.fetch(new Request("https://group-jobs/content/run", { method, headers: { "content-type": "application/json" }, ...(method === "POST" ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}) }), env);

test("run now (#851): POST /content/run runs the named job once with the cron's code, off unless CLOUD_CONTENT names it", async () => {
  let touched = false;
  const off = { CLOUD_GROUPS: `${CLOUD}`, DASHBOARD_GROUPS: `${CLOUD}`, get DB() { touched = true; return undefined; } } as any;
  for (const job of ["entries", "picks", "knowledge"]) {
    const res = await runNow(off, { job });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "skipped", reason: "disabled" });
  }
  assert.equal(touched, false, "a job that is not named does not even look for D1");
  for (const body of [{ job: "topics" }, { job: "qa" }, {}, "x", { job: "entries".repeat(100) }]) assert.equal((await runNow(off, body)).status, 400, JSON.stringify(body));
  assert.equal((await runNow(off, null, "GET")).status, 404);
  const unbound = await runNow({ CLOUD_CONTENT: "entries", CLOUD_GROUPS: `${CLOUD}`, DASHBOARD_GROUPS: `${CLOUD}` }, { job: "entries" });
  assert.deepEqual(await unbound.json(), { status: "error", reason: "d1_unavailable" });

  const db = migrated();
  const env = { DB: fakeD1(db), CLOUD_CONTENT: "knowledge,entries,picks", CLOUD_GROUPS: `${CLOUD}`, DASHBOARD_GROUPS: `${CLOUD}` } as any;
  // None of these reaches a model: no public conversations, no published entries, no knowledge cursor yet.
  assert.deepEqual(await (await runNow(env, { job: "entries" })).json(), { status: "no_new_sources", created: 0, updated: 0, pending: 0, skipped: 0, scanned: 0, batches: 0, published: 0 });
  assert.deepEqual(await (await runNow(env, { job: "picks" })).json(), { status: "skipped", reason: "no_candidates" });
  assert.deepEqual(await (await runNow(env, { job: "picks" })).json(), { status: "skipped", reason: "already_today" }, "one round a day, shared with the cron");
  assert.equal((await (await runNow(env, { job: "knowledge" })).json()).status, "started");

  // Like the bot's manual run, the button skips the knowledge backoff; the cron keeps it.
  const state = JSON.parse(meta(db, "knowledge_state")!);
  setMeta(db, "knowledge_state", JSON.stringify({ ...state, consecutiveFailures: 1, nextRetryAt: "2099-01-01T00:00:00.000Z" }));
  assert.equal((await runContentJob("knowledge", env, () => {}))?.status, "backoff_pending");
  assert.equal((await (await runNow(env, { job: "knowledge" })).json()).status, "no_new_messages");

  // A cron run holding the lease: the button gets "locked" and writes nothing.
  const cronUntil = Date.parse("2099-01-01T00:00:00.000Z");
  db.prepare("INSERT INTO job_leases (job_name, owner, lease_until, cursor, updated_at) VALUES ('cloud_entries', 'held-by-cron', ?, NULL, '2026-10-15T00:00:00.000Z')").run(cronUntil);
  assert.equal((await (await runNow(env, { job: "entries" })).json()).status, "locked");
  assert.deepEqual({ ...db.prepare("SELECT owner, lease_until FROM job_leases WHERE job_name = 'cloud_entries'").get() }, { owner: "held-by-cron", lease_until: cronUntil });
});

// ---------------------------------------------------------------- query plans

/**
 * Accepted scans. The trigram table keeps entry_id UNINDEXED, so replacing an entry's search row scans entries_fts.
 * It is write-sql.ts's upsert, the statement the bot's D1 writes and the admin route already send; here it runs once
 * per entry the job creates or rewrites (a few every three hours), over one row per entry.
 */
const ALLOWED_SCANS = new Set(["DELETE FROM entries_fts WHERE entry_id=?"]);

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

test("query plans: every statement of both jobs uses an index", async () => {
  const db = migrated();
  const plans = new Map<string, Plan>();
  const sql = recorder(d1Sql(fakeD1(db)), db, plans);
  putDashboard(db, K_MSGS);
  await runCloudKnowledge({ sql, groups: [CLOUD], generate: knowledgeModel([]), now: () => NOW - 86_400_000 * 3 });
  db.prepare("UPDATE kv_state SET value = ? WHERE namespace = 'dashboard_review' AND key = 'knowledge_state'").run(JSON.stringify({ cursorTime: "2026-10-13T00:00:00.000Z", consecutiveFailures: 0 }));
  db.prepare("INSERT INTO dashboard_knowledge_items (id, created_at, kind, topic, summary, confidence, source_refs) VALUES ('copied', '2026-10-12T00:00:00.000Z', 'qa', '旧主题', '旧的。', 'high', '[]')").run();
  await runCloudKnowledge({ sql, groups: [CLOUD], generate: knowledgeModel([]), now: () => NOW });
  await runCloudKnowledge({ sql, groups: [CLOUD], generate: async () => "x", now: () => NOW + 1 });
  seedEntries(db);
  db.prepare("INSERT INTO entries (id, title, conclusion, points, type, as_of, may_expire, status, created_at, updated_at) VALUES ('pub', '上下文缓存怎么设计', '旧结论。', '[]', 'method', '2026-10-01', 0, 'published', ?, ?)").run("2026-10-01T00:00:00.000Z", "2026-10-01T00:00:00.000Z");
  db.prepare("INSERT INTO entry_sources (entry_id, source_id) VALUES ('pub', ?)").run(hex("old"));
  await runCloudEntries({ sql, groups: [CLOUD], generate: distillModel([], { updateTitle: "上下文缓存怎么设计" }), zone: ZONE, days: 7, now: () => E_NOW });
  db.prepare("DELETE FROM distill_sources").run();
  await runCloudEntries({ sql, groups: [CLOUD], generate: async () => "x", zone: ZONE, days: 7, now: () => E_NOW + 1 });
  db.prepare("INSERT INTO kv_state (namespace, key, value, updated_at) VALUES ('cloud_content', 'entries_state', ?, '2026-10-15T00:00:00.000Z') ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(JSON.stringify({ head: hex("q1"), failures: 2 }));
  await runCloudEntries({ sql, groups: [CLOUD], generate: async () => "x", zone: ZONE, days: 7, now: () => E_NOW + 2 });
  if (process.env.PRINT_PLANS) for (const p of plans.values()) console.log(`${p.sql}\n  ${p.steps.join("\n  ")}\n`);
  const texts = [...plans.keys()];
  for (const needed of [KNOWLEDGE_SQL.pending(1), KNOWLEDGE_SQL.itemPage, KNOWLEDGE_SQL.putItem, LEASE_SQL.lease, ENTRIES_SQL.publicSince, ENTRIES_SQL.turns(1).split(" IN ")[0], ENTRIES_SQL.guard, ENTRIES_SQL.publish, ENTRIES_SQL.publishLog, ENTRIES_SQL.giveUp, ENTRIES_SQL.drafts, "UPDATE entries SET pending_payload=?", "INSERT INTO distill_sources"]) {
    assert.ok(texts.some(k => k.includes(needed)), needed);
  }
  const scans = [...plans.values()].flatMap(p => p.steps.filter(s => /^SCAN /.test(s) && !/^SCAN CONSTANT ROW/.test(s) && !/^SCAN \d+-ROW VALUES CLAUSE$/.test(s)).map(s => ({ sql: p.sql, step: s })))
    .filter(s => !ALLOWED_SCANS.has(s.sql));
  assert.deepEqual(scans, []);
});
