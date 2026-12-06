// #1154: cloud group messages in D1 (0050 group_messages + FTS5 trigram, 0051 backfill watermark): the dual write next
// to R2, the resumable R2 backfill, history_search on FTS5 with ranges and time decay, recentGroupMessages, and (#1172)
// the recent group chat read from D1 within the conversation epoch and the read-only R2-vs-D1 verification script.
// Synthetic group ids, QQ ids and text only.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { d1Sql, nodeSql, type SqlDb, type SqlStatement, type SqlValue } from "../src/db/sql.js";
import { fakeD1 } from "./fake-d1.js";
import { GroupIngest, botEntry, entriesFromEvent, type CloudSessionEntry } from "../src/group-agent/ingest.js";
import { GroupAgent } from "../src/group-agent/object.js";
import { messageMeta, recentGroupMessages, rowStatements, writeStatements, D1_TEXT_MAX, daysRows, daysStamp, dayStamps, groupsComplete } from "../src/group-agent/group-messages.js";
import { backfillGroupMessages } from "../src/group-agent/messages-backfill.js";
import { HALF_LIFE_DAYS, historyTerms, rankHits, searchGroupHistory } from "../src/group-agent/history-search.js";
import { createGroupTools, groupToolDeps } from "../src/group-agent/host-tools.js";
import { clearRawCache } from "../src/dashboard/cloud-projection.js";
import { importMarkerKey } from "../src/conversation/messages-import-sql.js";
import { auditOnlyRow, messageIdAsync, storeDayOf } from "../src/dashboard/message-rules.js";
import { jevDerived } from "../src/jev-boundary.js";
import { MemorySegmentBucket } from "./helpers/memory-bucket.js";
import worker from "../src/group-agent/worker.js";
import { SEAL_CRON } from "../src/group-agent/seal-days.js";
import { recentGroup, recentGroupD1, recentGroupFrom, type RecentGroup, type RecentInput } from "../src/group-agent/recent-chat.js";
import { D1GroupSessionStore } from "../src/group-agent/session-store.js";
import { RECENT_ANSWERS_LABEL } from "../src/group-context-text.js";
import { r2SegmentBucket } from "../src/sessions/r2-segments.js";
import { EMPTY_SHA256, execute as verify, parseList, rowsSql, s3ReadBucket, signV4 } from "../scripts/group-messages-verify.js";
import { readOnlySelect } from "../eval/trace-replay.js";

const GROUP = 20002, OTHER_GROUP = 20009, ASKER = 30003, OTHER = 30004;
const NOW = Date.parse("2026-10-25T04:00:00.000Z"); // Sunday 12:00 in Asia/Shanghai
const ZONE = "Asia/Shanghai";
const DAY_MS = 86_400_000;

const KV_STATE_DDL = "CREATE TABLE IF NOT EXISTS kv_state (namespace TEXT NOT NULL CHECK(length(namespace) BETWEEN 1 AND 64), key TEXT NOT NULL CHECK(length(key) BETWEEN 1 AND 128), value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (namespace, key)) STRICT;";

function migrated(...files: string[]): DatabaseSync {
  const raw = new DatabaseSync(":memory:");
  for (const file of ["0007_conversation_state.sql", ...files]) raw.exec(fs.readFileSync(`gateway/migrations/${file}`, "utf8"));
  if (files.includes("0051_group_messages_backfill.sql")) raw.exec(KV_STATE_DDL);
  return raw;
}
const full = () => migrated("0050_group_messages.sql", "0051_group_messages_backfill.sql");

/** An R2 binding: list (prefix, startAfter), get, head, put-if-absent; counts gets. */
function r2() {
  const objects = new Map<string, { bytes: Uint8Array; meta: Record<string, string> }>();
  const reads: string[] = [];
  return {
    objects, reads,
    async list({ prefix, startAfter }: { prefix: string; startAfter?: string; cursor?: string }) {
      return { objects: [...objects.keys()].filter(k => k.startsWith(prefix) && (!startAfter || k > startAfter)).sort().map(key => ({ key })), truncated: false };
    },
    async get(key: string) { reads.push(key); const o = objects.get(key); return o ? { arrayBuffer: async () => o.bytes.slice().buffer } : null; },
    async head(key: string) { const o = objects.get(key); return o ? { size: o.bytes.byteLength, customMetadata: o.meta } : null; },
    async put(key: string, bytes: Uint8Array, options?: any) {
      if (options?.onlyIf?.etagDoesNotMatch === "*" && objects.has(key)) return null;
      objects.set(key, { bytes: Uint8Array.from(bytes), meta: options?.customMetadata ?? {} });
      return {};
    },
  };
}
type R2 = ReturnType<typeof r2>;
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const lines = (rows: object[]) => new TextEncoder().encode(rows.map(r => JSON.stringify(r)).join("\n") + "\n");
function put(b: R2, key: string, bytes: Uint8Array) { b.objects.set(key, { bytes, meta: { sha256: sha(bytes) } }); }
const cloud = (group = GROUP) => `cloud-groups/${group}/`;
function historyObject(b: R2, day: string, rows: object[], upto = rows.length, group = GROUP) { put(b, `${cloud(group)}history/${day}/upto-${upto}.jsonl`, lines(rows)); }
function part(b: R2, root: string, day: string, seq: number, rows: object[]) { const bytes = lines(rows); put(b, `${root}sessions/${day}/part-${seq}-${sha(bytes)}.jsonl`, bytes); }
function botDay(b: R2, day: string, rows: object[]) { put(b, `sessions/${day}.jsonl`, lines(rows)); }

const iso = (ms: number) => new Date(ms).toISOString();
const ago = (days: number, hours = 0) => iso(NOW - days * DAY_MS - hours * 3_600_000);
const row = (t: string, text: string, extra: Record<string, unknown> = {}): CloudSessionEntry =>
  ({ t, kind: "group", role: "user", groupId: GROUP, userId: ASKER, nick: "小明", text, ...extra }) as CloudSessionEntry;

const groupMsg = (id: number, message: object[], over: Record<string, unknown> = {}) => ({
  post_type: "message", message_type: "group", self_id: 10001, group_id: GROUP, user_id: ASKER, message_id: id, sender: { nickname: "昵称甲" }, message, ...over,
});
const ingestReq = (event: unknown, receivedAt: number) => new Request("https://group-agent/ingest", { method: "POST", body: JSON.stringify({ receivedAt, event }) });
const all = (raw: DatabaseSync, sql: string, ...v: SqlValue[]) => raw.prepare(sql).all(...v).map(r => ({ ...r }));

test("/ingest copies every row to group_messages next to R2: same id, flags, epoch, quoted ids and images; a resend is one row", async () => {
  const raw = full();
  raw.prepare("INSERT INTO kv_state (namespace, key, value, updated_at) VALUES ('conversation_epochs', ?, '3', ?)").run(`group:${GROUP}`, iso(NOW));
  const bucket = r2();
  const logs: unknown[][] = [];
  const agent = new GroupAgent({}, { DB: fakeD1(raw), SESSION_BUCKET: bucket } as any, { log: (...args) => logs.push(args) });
  const at = Date.parse("2026-10-24T02:00:00.000Z");
  const event = groupMsg(41, [{ type: "reply", data: { id: "-123" } }, { type: "text", data: { text: "看这张图 向量数据库" } }, { type: "image", data: { file: "a.jpg" } }, { type: "image", data: { file: "b.jpg" } }]);
  for (let i = 0; i < 2; i++) assert.equal((await agent.fetch(ingestReq(event, at))).status, 200);
  assert.equal(bucket.objects.size, 1, "R2 as before");
  const rows = all(raw, "SELECT group_id, id, at, day, role, user_id, nick, text, turn_id, reply_to, images, private_knowledge, audit_only, jev, epoch, source FROM group_messages ORDER BY seq");
  const [textRow] = entriesFromEvent(event, at);
  assert.deepEqual(rows, [
    { group_id: GROUP, id: await messageIdAsync(textRow), at: "2026-10-24T02:00:00.000Z", day: "2026-10-24", role: "user", user_id: ASKER, nick: "昵称甲", text: "看这张图 向量数据库", turn_id: "41", reply_to: '["-123"]', images: 0, private_knowledge: 0, audit_only: 0, jev: 0, epoch: 3, source: "ingest" },
    { group_id: GROUP, id: rows[1].id, at: "2026-10-24T02:00:00.000Z", day: "2026-10-24", role: "user", user_id: ASKER, nick: "昵称甲", text: "[发送了一张图片]", turn_id: "41", reply_to: '["-123"]', images: 2, private_knowledge: 0, audit_only: 0, jev: 0, epoch: 3, source: "ingest" },
  ]);
  assert.equal(all(raw, "SELECT rowid FROM group_messages_fts WHERE group_messages_fts MATCH ?", '"数据库"').length, 1, "indexed for search");
  assert.deepEqual(logs.filter(l => l[0] === "group_messages_failed"), []);
  // Flags are the R2 readers' predicates: learning text is private knowledge, JEV text is JEV, an uncertain answer is audit-only.
  const ingest = new GroupIngest({ sql: nodeSql(raw), bucket: new MemorySegmentBucket(), dashboardGroups: [] });
  await ingest.ingest(entriesFromEvent(groupMsg(42, [{ type: "text", data: { text: "收录：内部资料 数据库" } }]), at + 1000));
  await ingest.ingest(entriesFromEvent(groupMsg(43, [{ type: "text", data: { text: "Jev判一判 数据库" } }]), at + 2000));
  await ingest.ingest([botEntry({ groupId: String(GROUP), userId: String(ASKER), turnId: "41", text: "回答：数据库", at: iso(at + 3000), uncertain: true })!]);
  await ingest.ingest([botEntry({ groupId: String(GROUP), userId: String(ASKER), turnId: "41", text: "文档回答 数据库", at: iso(at + 4000), uncertain: false, privateKnowledge: true })!]);
  await ingest.ingest([botEntry({ groupId: String(GROUP), userId: String(ASKER), turnId: "41", text: "普通回答 数据库", at: iso(at + 5000), uncertain: false })!]);
  assert.deepEqual(all(raw, "SELECT role, private_knowledge, audit_only, jev, turn_id, reply_to FROM group_messages WHERE seq > 2 ORDER BY seq"), [
    { role: "user", private_knowledge: 1, audit_only: 0, jev: 0, turn_id: "42", reply_to: null },
    { role: "user", private_knowledge: 0, audit_only: 0, jev: 1, turn_id: "43", reply_to: null },
    { role: "bot", private_knowledge: 0, audit_only: 1, jev: 0, turn_id: "41", reply_to: '["41"]' },
    { role: "bot", private_knowledge: 1, audit_only: 0, jev: 0, turn_id: "41", reply_to: '["41"]' },
    { role: "bot", private_knowledge: 0, audit_only: 0, jev: 0, turn_id: "41", reply_to: '["41"]' },
  ]);
  assert.equal(all(raw, "SELECT rowid FROM group_messages_fts WHERE group_messages_fts MATCH ?", '"数据库"').length, 2, "flagged rows never enter the index");
  // An UPDATE that flags a row takes it out of the index (0050's update trigger); a DELETE too.
  raw.prepare("UPDATE group_messages SET private_knowledge = 1 WHERE text = '普通回答 数据库'").run();
  assert.equal(all(raw, "SELECT rowid FROM group_messages_fts WHERE group_messages_fts MATCH ?", '"数据库"').length, 1);
  raw.prepare("DELETE FROM group_messages WHERE seq = 1").run();
  assert.equal(all(raw, "SELECT rowid FROM group_messages_fts WHERE group_messages_fts MATCH ?", '"数据库"').length, 0);
});

test("a D1 failure logs group_messages_failed with fixed fields and changes neither the R2 write nor the response", async () => {
  const raw = migrated(); // no 0050: the table is missing
  const bucket = r2();
  const logs: unknown[][] = [];
  const agent = new GroupAgent({}, { DB: fakeD1(raw), SESSION_BUCKET: bucket } as any, { log: (...args) => logs.push(args) });
  const response = await agent.fetch(ingestReq(groupMsg(51, [{ type: "text", data: { text: "原文不能进日志" } }]), Date.parse("2026-10-24T02:00:00.000Z")));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { stored: true, raw: 1, dashboard: 0 });
  assert.equal(bucket.objects.size, 1);
  assert.deepEqual(logs.filter(l => l[0] === "group_messages_failed").map(l => l[1]), [{ stage: "ingest", name: "Error" }]);
  assert.equal(JSON.stringify(logs).includes("原文"), false);
  assert.equal(JSON.stringify(logs).includes(String(ASKER)), false);
  // Without DB nothing is tried and nothing is logged.
  const quiet: unknown[][] = [];
  await new GroupIngest({ bucket: new MemorySegmentBucket(), dashboardGroups: [], log: (...a) => quiet.push(a) }).ingest([row(ago(1), "无库")]);
  assert.deepEqual(quiet, []);
  // An R2 failure still copies the row to D1 (R2 stays the record and the ingest still fails as before).
  const db = full();
  const broken = { head: async () => null, putIfAbsent: async () => { throw new Error("r2 down"); }, get: async () => null, list: async () => [] };
  await assert.rejects(new GroupIngest({ sql: nodeSql(db), bucket: broken as any, dashboardGroups: [] }).ingest([row(ago(1), "R2 坏了")]));
  assert.equal(all(db, "SELECT text FROM group_messages").length, 1);
});

test("messageMeta reads quoted ids and image segments; long text is cut and flagged", async () => {
  assert.deepEqual(messageMeta({ message: [{ type: "reply", data: { id: 77 } }, { type: "reply", data: { id: "bad id" } }, { type: "image", data: {} }] }), { replyTo: ["77"], images: 1 });
  assert.deepEqual(messageMeta(null), {});
  const raw = full();
  const sql = nodeSql(raw);
  const long = "长".repeat(D1_TEXT_MAX + 5);
  await writeStatements(sql, await rowStatements(sql, [row(ago(1), long), row(ago(1), "别的群", { groupId: OTHER_GROUP }), row("not a time", "坏时间")], GROUP, { source: "ingest", now: iso(NOW) }));
  assert.deepEqual(all(raw, "SELECT length(text) AS n, truncated, epoch FROM group_messages"), [{ n: D1_TEXT_MAX, truncated: 1, epoch: 0 }], "another group's row and a bad time are skipped");
});

/** Five finished days in R2 for GROUP: history objects, a late part, a private row, and one day still all parts. */
function seeded(): R2 {
  const b = r2();
  const day = (n: number) => storeDayOf(ago(n));
  historyObject(b, day(6), [row(ago(6), "第一天 例会"), row(ago(6, -1), "第一天 私有", { privateKnowledge: true })]);
  historyObject(b, day(5), [row(ago(5), "第二天 例会"), { ...row(ago(5, -1), "第二天 回答"), role: "bot", nick: "bot", turnId: "9" }]);
  part(b, cloud(), day(5), 3, [row(ago(5, -2), "第二天 晚到的分段")]);
  part(b, cloud(), day(5), 1, [row(ago(5), "第二天 例会")]); // sealed: read through the history object only
  historyObject(b, day(3), [row(ago(3), "第四天 例会")]);
  part(b, cloud(), day(2), 1, [row(ago(2), "第五天 没合的分段")]);
  part(b, cloud(), day(2), 2, [row(ago(2, -1), "第五天 第二个分段")]);
  part(b, cloud(), day(0), 1, [row(ago(0, 1), "今天 还没结束")]);
  historyObject(b, day(4), [row(ago(4), "别的群", { groupId: OTHER_GROUP })], 1, OTHER_GROUP);
  return b;
}

test("backfill copies finished days from R2 in order, resumes from its watermark, and a second run adds nothing", async () => {
  clearRawCache();
  const raw = full();
  const bucket = seeded();
  const env = { DB: fakeD1(raw), SESSION_BUCKET: bucket, CLOUD_GROUPS: `${GROUP}` };
  const logs: unknown[][] = [];
  // A row the live dual write already stored is not stored again.
  const sql = d1Sql(fakeD1(raw));
  await writeStatements(sql, await rowStatements(sql, [row(ago(5), "第二天 例会")], GROUP, { source: "ingest", now: iso(NOW) }));
  assert.deepEqual(await backfillGroupMessages({ CLOUD_GROUPS: `${GROUP}` }, NOW, () => {}), { status: "not_configured", days: 0, rows: 0, inserted: 0, complete: 0, waiting: 0 });
  // A tight row budget stops after the first day with rows; the watermark says where.
  const first = await backfillGroupMessages(env, NOW, (...a) => logs.push(a), { rows: 1 });
  assert.equal(first.status, "done");
  const state = () => ({ ...raw.prepare("SELECT json_extract(value, '$.through_day') AS through_day, json_extract(value, '$.live_day') AS live_day, CAST(json_extract(value, '$.complete') AS INTEGER) AS complete, CAST(json_extract(value, '$.copied') AS INTEGER) AS copied FROM kv_state WHERE namespace = 'group_messages_backfill' AND key = ?").get(String(GROUP)) });
  assert.deepEqual(state(), { through_day: storeDayOf(ago(6)), live_day: storeDayOf(iso(NOW)), complete: 0, copied: 2 });
  const second = await backfillGroupMessages(env, NOW, (...a) => logs.push(a));
  assert.equal(second.status, "done");
  assert.deepEqual(state(), { through_day: storeDayOf(ago(1)), live_day: storeDayOf(iso(NOW)), complete: 0, copied: 7 });
  assert.deepEqual(all(raw, "SELECT text, source, epoch, private_knowledge FROM group_messages ORDER BY at, seq").map(r => [r.text, r.source, r.epoch, r.private_knowledge]), [
    ["第一天 例会", "backfill", null, 0], ["第一天 私有", "backfill", null, 1],
    ["第二天 例会", "ingest", 0, 0], ["第二天 回答", "backfill", null, 0], ["第二天 晚到的分段", "backfill", null, 0],
    ["第四天 例会", "backfill", null, 0], ["第五天 没合的分段", "backfill", null, 0], ["第五天 第二个分段", "backfill", null, 0],
  ], "today's part waits for tomorrow; the other group is not read; the dual-written row stays as it was");
  assert.ok(!bucket.reads.some(k => k.includes(`${storeDayOf(ago(5))}/part-1-`)), "a sealed day's parts are not read");
  const before = all(raw, "SELECT count(*) AS n FROM group_messages")[0].n;
  // Nothing new: the watermark is at yesterday; tomorrow the live day finishes and the group is complete.
  assert.equal((await backfillGroupMessages(env, NOW, () => {})).days, 0);
  assert.equal(all(raw, "SELECT count(*) AS n FROM group_messages")[0].n, before);
  // Re-reading days already copied (watermark moved back by hand) inserts nothing: ON CONFLICT(group_id, id).
  raw.prepare("UPDATE kv_state SET value = json_set(value, '$.through_day', '2026-09-30') WHERE namespace = 'group_messages_backfill' AND key = ?").run(String(GROUP));
  clearRawCache();
  assert.equal((await backfillGroupMessages(env, NOW, () => {})).inserted, 0);
  assert.equal(all(raw, "SELECT count(*) AS n FROM group_messages")[0].n, before);
  const tomorrow = await backfillGroupMessages(env, NOW + DAY_MS, () => {});
  assert.equal(tomorrow.inserted, 1, "the live day's part, once the day has ended");
  assert.equal(state().complete, 1);
  assert.deepEqual(logs.map(l => l[0]), ["group_messages_backfill", "group_messages_backfill"]);
  assert.equal(JSON.stringify(logs).includes("例会"), false);
  // Without 0050/0051 the run fails with one line and throws nothing.
  const failed: unknown[][] = [];
  assert.equal((await backfillGroupMessages({ ...env, DB: fakeD1(migrated()) }, NOW, (...a) => failed.push(a))).status, "failed");
  assert.deepEqual(failed.map(l => l[0]), ["group_messages_backfill_failed", "group_messages_backfill"]);
});

test("backfill: a finished day that is still too many parts waits instead of being copied half", async () => {
  clearRawCache();
  const raw = full();
  const bucket = seeded();
  const result = await backfillGroupMessages({ DB: fakeD1(raw), SESSION_BUCKET: bucket, CLOUD_GROUPS: `${GROUP}` }, NOW, () => {}, { objects: 3 });
  assert.equal(result.waiting, 1);
  assert.equal(raw.prepare("SELECT json_extract(value, '$.through_day') AS through_day FROM kv_state WHERE namespace = 'group_messages_backfill'").get()!.through_day, storeDayOf(ago(4)), "stops before the day of parts");
});

test("the daily SEAL_CRON seals yesterday's parts first, then copies the day into D1", async () => {
  clearRawCache();
  const raw = full();
  const bucket = r2();
  const now = Date.now(), yesterday = storeDayOf(iso(now - DAY_MS));
  const t = (minutes: number) => iso(Date.parse(`${yesterday}T00:00:00.000Z`) + minutes * 60_000);
  part(bucket, cloud(), yesterday, 1, [row(t(1), "昨天 第一条")]);
  part(bucket, cloud(), yesterday, 2, [row(t(2), "昨天 第二条")]);
  const env = { DB: fakeD1(raw), SESSION_BUCKET: bucket, CLOUD_GROUPS: `${GROUP}` };
  const original = console.log;
  console.log = () => {};
  try {
    const waited: Promise<unknown>[] = [];
    await worker.scheduled({ cron: SEAL_CRON }, env as never, { waitUntil: p => { waited.push(p); } });
    await Promise.all(waited);
  } finally {
    console.log = original;
  }
  assert.ok([...bucket.objects.keys()].some(k => k.startsWith(`${cloud()}history/${yesterday}/upto-2`)), "sealed");
  assert.ok(bucket.reads.includes([...bucket.objects.keys()].find(k => k.includes("/history/"))!), "the copy reads the new history object");
  assert.deepEqual(all(raw, "SELECT text, source FROM group_messages ORDER BY at").map(r => [r.text, r.source]), [["昨天 第一条", "backfill"], ["昨天 第二条", "backfill"]]);
});

/** A D1 with rows for search tests. complete: the backfill state the search requires. */
async function searchDb(rows: CloudSessionEntry[], complete = true) {
  const raw = full();
  const sql = nodeSql(raw);
  await writeStatements(sql, await rowStatements(sql, rows, GROUP, { source: "backfill", now: iso(NOW) }));
  raw.prepare("INSERT INTO kv_state (namespace, key, value, updated_at) VALUES ('group_messages_backfill', ?, json_object('through_day', '2026-10-24', 'live_day', '2026-10-20', 'complete', ?, 'copied', 0), ?)").run(String(GROUP), complete ? 1 : 0, iso(NOW));
  return { raw, sql };
}
const search = (sql: SqlDb | undefined, query: string, extra: { since?: string; until?: string } = {}, bucket?: R2) =>
  searchGroupHistory(String(GROUP), { query, ...extra }, { ...(sql ? { sql } : {}), ...(bucket ? { bucket } : {}), zone: ZONE, now: NOW });
const hitLines = (out: string) => out.split("\n").filter(l => l.startsWith("【"));

test("history_search on FTS5: CJK, filler words, mixed language, 1–2 character terms, and the date, weekday and age", async () => {
  const { sql } = await searchDb([
    row(ago(1), "我们在做向量数据库选型"),
    row(ago(2), "Redis 缓存击穿怎么处理", { userId: OTHER, nick: "小红" }),
    row(ago(3), "我家猫咪今天很乖"),
    row(ago(4), "AI 模型又更新了"),
    row(ago(4, 1), "完全无关的一句话"),
  ]);
  const vector = await search(sql, "向量数据库");
  assert.match(vector, /^（检索范围 09-24 至 10-25；按相关度排序，越近的越靠前）/);
  assert.match(vector, /【10-24 周六 12:00，昨天】小明\(30003\): 我们在做向量数据库选型/);
  assert.match(await search(sql, "上周说的那个向量数据库"), /向量数据库选型/, "filler around the keyword still matches");
  const redis = await search(sql, "redis 缓存");
  assert.match(hitLines(redis)[0], /【10-23 周五 12:00，2 天前】小红\(30004\): Redis 缓存击穿怎么处理/, "case-insensitive latin phrase, CJK short term");
  assert.match(await search(sql, "猫"), /我家猫咪今天很乖/, "one CJK character: LIKE within the window");
  assert.match(await search(sql, "AI 模型"), /AI 模型又更新了/, "two short terms");
  assert.equal(await search(sql, "完全不存在的词"), "（群聊历史里没有搜到相关内容）");
  assert.equal(await search(sql, "！？"), "（群聊历史里没有搜到相关内容）");
  assert.deepEqual(historyTerms("上周说的那个向量数据库 AI"), { phrases: ["上周说的那个向量数据库", "上周说", "周说的", "说的那", "的那个", "那个向", "个向量", "向量数", "量数据", "数据库"].slice(0, 10), short: ["ai"] });
  // Context: two rows each side, from D1.
  assert.match(redis, /当时上下文：\n {2}\[10-21 12:00\] 小明\(30003\): AI 模型又更新了/);
});

test("history_search: time decay without a range, relevance within a range, the range in the report zone", async () => {
  const { sql } = await searchDb([
    row(ago(20), "向量数据库 向量数据库 向量数据库"),
    row(ago(1), "今天大家随便聊了聊天气，后来也顺带提到向量数据库这件事"),
    // 10-20 17:30 UTC is 10-21 01:30 in Shanghai.
    row("2026-10-20T17:30:00.000Z", "向量数据库 夜里说的"),
  ]);
  const plain = hitLines(await search(sql, "向量数据库"));
  assert.ok(plain.findIndex(l => /天气/.test(l)) < plain.findIndex(l => /向量数据库 向量数据库/.test(l)), "the recent row wins over the more relevant old one");
  const ranged = hitLines(await search(sql, "向量数据库", { since: "2026-10-01", until: "2026-10-25" }));
  assert.match(ranged[0], /向量数据库 向量数据库/, "within a range relevance comes first");
  const day20 = await search(sql, "向量数据库", { since: "2026-10-20", until: "2026-10-20" });
  assert.equal(hitLines(day20).length, 0, "10-21 01:30 Shanghai is not on 10-20");
  assert.match(hitLines(await search(sql, "向量数据库", { since: "2026-10-21", until: "2026-10-21" }))[0], /【10-21 周三 01:30，4 天前】.*夜里说的/);
  assert.match(await search(sql, "向量数据库", { since: "2026-01-01" }), /更早的超出最近 30 天、没有检索/);
  assert.equal(await search(sql, "向量数据库", { since: "2026-10-30", until: "2026-10-01" }).catch(e => e.message), "时间范围无效：since 不能晚于 until。");
  // rankHits: same relevance, the newer first; the decay halves per HALF_LIFE_DAYS.
  const hit = (days: number, rel: number) => ({ row: { t: ago(days) }, rel });
  assert.deepEqual(rankHits([[hit(10, 1), hit(1, 1)]], NOW, false).map(h => h.row.t), [ago(1), ago(10)]);
  assert.deepEqual(rankHits([[hit(HALF_LIFE_DAYS, 1), hit(0, 0.49)]], NOW, false).map(h => h.rel), [1, 0.49]);
  assert.deepEqual(rankHits([[hit(HALF_LIFE_DAYS, 1), hit(0, 0.51)]], NOW, false).map(h => h.rel), [0.51, 1]);
});

test("history_search never returns private, audit-only or JEV rows, as hits or as context, nor other groups", async () => {
  const { sql } = await searchDb([
    row(ago(1, 3), "前文 普通"),
    row(ago(1, 2), "私有资料 向量数据库", { privateKnowledge: true }),
    { ...row(ago(1, 1), "结果不明 向量数据库"), role: "bot", nick: "bot", delivery: "uncertain", commitTurn: "5" } as CloudSessionEntry,
    row(ago(1, 0.5), "Jev判一判 向量数据库"),
    row(ago(1), "公开的 向量数据库"),
  ]);
  await writeStatements(sql, await rowStatements(sql, [row(ago(1), "另一个群 向量数据库", { groupId: OTHER_GROUP })], OTHER_GROUP, { source: "backfill", now: iso(NOW) }));
  const out = await search(sql, "向量数据库");
  assert.equal(hitLines(out).length, 1);
  assert.match(out, /公开的 向量数据库/);
  assert.match(out, /前文 普通/, "the context skips the flagged rows and reaches the earlier one");
  assert.doesNotMatch(out, /私有资料|结果不明|Jev|另一个群/);
  assert.doesNotMatch(await search(sql, "私有"), /私有资料/, "LIKE path too");
});

test("history_search reads R2 when D1 is unavailable or the group's backfill is not complete, and the bot's archive before the first cloud row", async () => {
  clearRawCache();
  const bucket = r2();
  part(bucket, cloud(), storeDayOf(ago(2)), 1, [row(ago(2), "只在 R2 的 向量数据库")]);
  const broken: SqlDb = { prepare() { throw new Error("no such table: group_messages"); }, batch() { throw new Error("down"); } };
  assert.match(await search(broken, "向量数据库", {}, bucket), /只在 R2 的 向量数据库/);
  const { sql } = await searchDb([row(ago(2), "只在 D1 的 向量数据库")], false);
  const pending = await search(sql, "向量数据库", {}, bucket);
  assert.match(pending, /只在 R2/);
  assert.doesNotMatch(pending, /只在 D1/);
  assert.equal(await search(broken, "向量数据库"), "（群聊历史暂时读不到，稍后再试）", "no D1, no bucket");
  // Complete: D1 for the cloud rows, the bot's archive (sessions/) only before the first cloud row.
  const done = await searchDb([row(ago(2), "云上 向量数据库")]);
  botDay(bucket, storeDayOf(ago(10)), [row(ago(10), "上云前 向量数据库"), row(ago(10), "上云前 别的群 向量数据库", { groupId: OTHER_GROUP })]);
  part(bucket, "", storeDayOf(ago(2)), 1, [row(ago(2), "云上 向量数据库"), row(ago(1), "bot 之后又记的 向量数据库")]);
  const merged = await search(done.sql, "向量数据库", {}, bucket);
  assert.deepEqual(hitLines(merged).map(l => l.replace(/^【[^】]+】小明\(30003\): /, "")), ["云上 向量数据库", "上云前 向量数据库"]);
  // The tool: since / until reach the search; unknown parameters are refused.
  const tool = createGroupTools({ groupId: String(GROUP) }, { ...groupToolDeps({}), sql: done.sql, sessions: bucket, now: () => NOW }).find(t => t.name === "history_search")!;
  const textOf = async (params: Record<string, unknown>) => (await tool.execute("c", params)).content.map(c => (c as { text?: string }).text ?? "").join("");
  assert.match(await textOf({ query: "向量数据库", since: "2026-10-23" }), /云上 向量数据库/);
  assert.doesNotMatch(await textOf({ query: "向量数据库", since: "2026-10-23" }), /上云前/);
  assert.equal(await textOf({ query: "向量数据库", since: "10/23" }), "时间范围无效：since / until 要写成 YYYY-MM-DD。");
  assert.equal(await textOf({ query: "向量数据库", group: "1" }), "检索参数无效。");
});

test("history_search skips the bot's archive only once the pre-cloud import is marked complete (#1169)", async () => {
  clearRawCache();
  const bucket = r2();
  botDay(bucket, storeDayOf(ago(10)), [row(ago(10), "归档里的 向量数据库")]);
  // The import's rows are ordinary backfill rows before the first cloud row.
  const { raw, sql } = await searchDb([row(ago(10, 1), "导入的 向量数据库"), row(ago(2), "云上 向量数据库")]);
  const archived = () => bucket.reads.some(k => k.startsWith("sessions/"));
  const setMarker = (value: string) => raw.prepare("INSERT INTO kv_state (namespace, key, value, updated_at) VALUES ('conversation_meta', ?, ?, ?) ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(importMarkerKey(GROUP), value, iso(NOW));
  const marker = (complete: boolean) => JSON.stringify({ before: ago(2), batch: "0123456789abcdef", complete, rows: 1, updatedAt: iso(NOW) });
  for (const [value, reads] of [[undefined, true], [marker(false), true], ["{not json", true], [marker(true), false]] as const) {
    if (value !== undefined) setMarker(value);
    bucket.reads.length = 0;
    clearRawCache();
    const out = await search(sql, "向量数据库", {}, bucket);
    assert.equal(archived(), reads, String(value));
    assert.match(out, /导入的 向量数据库/);
    assert.equal(/归档里的/.test(out), false, "the archive is read only before the oldest D1 row, which is the imported one");
  }
});

test("recentGroupMessages: the newest visible rows oldest first, by role, of one epoch (a backfilled row counts as epoch 0)", async () => {
  const raw = full();
  const sql = nodeSql(raw);
  await writeStatements(sql, await rowStatements(sql, [row(ago(3), "旧的回填")], GROUP, { source: "backfill", now: iso(NOW) }));
  raw.prepare("INSERT INTO kv_state (namespace, key, value, updated_at) VALUES ('conversation_epochs', ?, '1', ?)").run(`group:${GROUP}`, iso(NOW));
  await writeStatements(sql, await rowStatements(sql, [row(ago(2), "第一段")], GROUP, { source: "ingest", now: iso(NOW) }));
  raw.prepare("UPDATE kv_state SET value = '2' WHERE namespace = 'conversation_epochs'").run();
  await writeStatements(sql, await rowStatements(sql, [
    row(ago(1, 3), "重置之后 一"), row(ago(1, 2), "私有", { privateKnowledge: true }), { ...row(ago(1, 1), "夹夹回答"), role: "bot", nick: "bot", turnId: "7" } as CloudSessionEntry, row(ago(1), "重置之后 二"),
  ], GROUP, { source: "ingest", now: iso(NOW) }));
  const since = ago(30);
  assert.deepEqual((await recentGroupMessages(sql, GROUP, { since, limit: 3 })).map(m => m.text), ["重置之后 一", "夹夹回答", "重置之后 二"]);
  assert.deepEqual((await recentGroupMessages(sql, GROUP, { since, role: "user" })).map(m => m.text), ["旧的回填", "第一段", "重置之后 一", "重置之后 二"]);
  assert.deepEqual((await recentGroupMessages(sql, GROUP, { since, epoch: 2 })).map(m => [m.text, m.epoch]), [["重置之后 一", 2], ["夹夹回答", 2], ["重置之后 二", 2]]);
  assert.deepEqual((await recentGroupMessages(sql, GROUP, { since, epoch: 1 })).map(m => [m.text, m.epoch]), [["第一段", 1]]);
  assert.deepEqual((await recentGroupMessages(sql, GROUP, { since, epoch: 0 })).map(m => [m.text, m.epoch]), [["旧的回填", null]]);
  const [answer] = await recentGroupMessages(sql, String(GROUP), { since, role: "bot" });
  assert.deepEqual({ ...answer, seq: 0, id: "", t: "" }, { seq: 0, id: "", t: "", day: storeDayOf(ago(1, 1)), kind: "group", role: "bot", groupId: GROUP, userId: ASKER, nick: "bot", text: "夹夹回答", turnId: "7", replyTo: ["7"], images: 0, epoch: 2 });
  assert.deepEqual(await recentGroupMessages(sql, "not-a-group", { since }), []);
  assert.deepEqual((await recentGroupMessages(sql, GROUP, { since: ago(1, 2.5), until: ago(1, 0.5) })).map(m => m.text), ["夹夹回答"]);
});

test("#1172 第 2 步: store days of rows as the R2 segment holds them, flags as the R2 fields, a cut row sends the reader to R2", async () => {
  const raw = full();
  const sql = nodeSql(raw);
  // 2026-10-01 is AEST (UTC+10): 13:59:59Z is the last second of the store day, 14:00Z the first of the next.
  const at = (s: string) => `2026-10-${s}Z`;
  const ingest = new GroupIngest({ sql, bucket: new MemorySegmentBucket(), dashboardGroups: [] });
  const rows: CloudSessionEntry[] = [
    ...entriesFromEvent(groupMsg(61, [{ type: "text", data: { text: "前一天 最后一秒" } }, { type: "image", data: { file: "a.jpg" } }]), Date.parse(at("01T13:59:59.000"))),
    ...entriesFromEvent(groupMsg(62, [{ type: "text", data: { text: "收录：内部资料" } }]), Date.parse(at("02T01:00:00.000"))),
    ...entriesFromEvent(groupMsg(63, [{ type: "text", data: { text: "Jev判一判 这条" } }]), Date.parse(at("02T02:00:00.000"))),
    botEntry({ groupId: String(GROUP), userId: String(ASKER), turnId: "61", text: "结果不明的回答", at: at("02T03:00:00.000"), uncertain: true })!,
    botEntry({ groupId: String(GROUP), userId: String(ASKER), turnId: "62", text: "读了文档的回答", at: at("02T04:00:00.000"), uncertain: false, privateKnowledge: true })!,
    botEntry({ groupId: String(GROUP), userId: String(ASKER), turnId: "61", text: "普通回答", at: at("02T05:00:00.000"), uncertain: false })!,
    ...entriesFromEvent(groupMsg(64, [{ type: "text", data: { text: "后一天 第一秒" } }]), Date.parse(at("02T14:00:00.000"))),
  ];
  for (const r of rows) await ingest.ingest([r]);
  // Other groups and the days around are not read.
  await writeStatements(sql, await rowStatements(sql, [{ ...rows[0], groupId: OTHER_GROUP }], OTHER_GROUP, { source: "backfill", now: iso(NOW) }));
  const fields = (e: Record<string, unknown>) => Object.fromEntries(["t", "kind", "role", "groupId", "userId", "nick", "text", "turnId", "commitTurn", "outcome", "delivery"].filter(k => e[k] !== undefined).map(k => [k, e[k]]));
  const all = (await daysRows(sql, GROUP, "2026-10-02", "2026-10-02", { flagged: true }))!;
  const day2 = rows.filter(r => storeDayOf(r.t) === "2026-10-02");
  assert.deepEqual(all.map(r => fields(r.entry as any)), day2.map(r => fields(r as any)), "every row of the day, in order, with the fields the readers look at");
  assert.deepEqual(all.map(r => [!!r.entry.privateKnowledge, auditOnlyRow(r.entry), jevDerived(r.entry)]), day2.map(r => [!!r.privateKnowledge, auditOnlyRow(r), jevDerived(r)]), "the R2 predicates give the same answer");
  for (const r of all) assert.equal(r.id, await messageIdAsync(r.entry), "the id is the row's own");
  const visible = (await daysRows(sql, GROUP, "2026-10-01", "2026-10-03"))!;
  assert.deepEqual(visible.map(r => r.entry.text), ["前一天 最后一秒", "[发送了一张图片]", "普通回答", "后一天 第一秒"], "text row before its image row; flagged rows left out");
  assert.deepEqual((await daysRows(sql, GROUP, "2026-10-01", "2026-10-01"))!.map(r => r.entry.text), ["前一天 最后一秒", "[发送了一张图片]"]);
  assert.deepEqual(await daysStamp(sql, GROUP, "2026-10-02", "2026-10-02"), { n: 5, last: 7, cut: false }, "flagged rows count too");
  assert.deepEqual([...await dayStamps(sql, GROUP, "2026-09-30", "2026-10-04")], [["2026-10-01", "2:2"], ["2026-10-02", "5:7"], ["2026-10-03", "1:8"]]);
  assert.deepEqual(await daysStamp(sql, GROUP, "2026-10-05", "2026-10-06"), { n: 0, last: 0, cut: false });
  // Completeness: every group asked for, and only complete ones.
  assert.equal(await groupsComplete(sql, [GROUP]), false);
  raw.prepare("INSERT INTO kv_state (namespace, key, value, updated_at) VALUES ('group_messages_backfill', ?, json_object('through_day', '2026-10-24', 'live_day', '2026-10-20', 'complete', 1, 'copied', 0), ?)").run(String(GROUP), iso(NOW));
  raw.prepare("INSERT INTO kv_state (namespace, key, value, updated_at) VALUES ('group_messages_backfill', ?, json_object('through_day', '2026-10-10', 'live_day', '2026-10-20', 'complete', 0, 'copied', 0), ?)").run(String(OTHER_GROUP), iso(NOW));
  assert.equal(await groupsComplete(sql, [GROUP, GROUP]), true);
  assert.equal(await groupsComplete(sql, [GROUP, OTHER_GROUP]), false);
  assert.equal(await groupsComplete(sql, []), false);
  // A visible row cut at D1_TEXT_MAX: the stamp says so and the rows are not returned (the reader reads R2's whole text).
  await ingest.ingest(entriesFromEvent(groupMsg(65, [{ type: "text", data: { text: "长".repeat(D1_TEXT_MAX + 5) } }]), Date.parse(at("03T01:00:00.000"))));
  assert.equal((await daysStamp(sql, GROUP, "2026-10-03", "2026-10-03")).cut, true);
  assert.equal(await daysRows(sql, GROUP, "2026-10-03", "2026-10-03"), undefined);
  assert.equal((await daysRows(sql, GROUP, "2026-10-02", "2026-10-02"))!.length, 1, "other days are unaffected");
});

type Plan = { sql: string; steps: string[] };
function recorder(inner: SqlDb, db: DatabaseSync, plans: Map<string, Plan>): SqlDb {
  const record = (text: string, values: SqlValue[]) => {
    if (!plans.has(text)) plans.set(text, { sql: text, steps: (db.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...values) as { detail: string }[]).map(r => r.detail) });
  };
  type Rec = SqlStatement & { inner: SqlStatement; text: string; values: SqlValue[] };
  const wrap = (s: SqlStatement, text: string, values: SqlValue[] = []): Rec => ({
    inner: s, text, values,
    bind: (...v: SqlValue[]) => wrap(s.bind(...v), text, v),
    first: () => { record(text, values); return s.first(); },
    all: () => { record(text, values); return s.all(); },
    run: () => { record(text, values); return s.run(); },
  }) as Rec;
  return {
    prepare: text => wrap(inner.prepare(text), text),
    batch: statements => { for (const s of statements) record((s as Rec).text, (s as Rec).values); return inner.batch(statements.map(s => (s as Rec).inner)); },
  };
}

test("query plans: every group_messages statement uses an index", async () => {
  clearRawCache();
  const raw = full();
  const plans = new Map<string, Plan>();
  const sql = recorder(nodeSql(raw), raw, plans);
  const ingest = new GroupIngest({ sql, bucket: new MemorySegmentBucket(), dashboardGroups: [] });
  await ingest.ingest([row(ago(1), "向量数据库 选型")]);
  await writeStatements(sql, await rowStatements(sql, [row(ago(2), "回填 猫")], GROUP, { source: "backfill", now: iso(NOW) }));
  raw.prepare("INSERT INTO kv_state (namespace, key, value, updated_at) VALUES ('group_messages_backfill', ?, json_object('through_day', '2026-10-24', 'live_day', '2026-10-20', 'complete', 1, 'copied', 0), ?)").run(String(GROUP), iso(NOW));
  for (const q of ["向量数据库", "猫"]) await search(sql, q, { since: "2026-10-01" }, r2());
  await recentGroupMessages(sql, GROUP, { since: ago(30), epoch: 0, role: "user" });
  await recentGroupD1(sql, { groupId: String(GROUP), turnId: "1", now: NOW, shown: new Set() });
  await recentGroupMessages(sql, GROUP, { since: ago(30), fromEpoch: 0, role: "user" });
  // #1172 第 2 步: the store-day reads of the review, the reports, the workspace and the daily rollup.
  await groupsComplete(sql, [GROUP, OTHER_GROUP]);
  await daysStamp(sql, GROUP, storeDayOf(ago(7)), storeDayOf(ago(0)));
  await dayStamps(sql, GROUP, storeDayOf(ago(30)), storeDayOf(ago(0)));
  await daysRows(sql, GROUP, storeDayOf(ago(7)), storeDayOf(ago(0)));
  await daysRows(sql, GROUP, storeDayOf(ago(7)), storeDayOf(ago(0)), { flagged: true });
  const bucket = seeded();
  // The backfill's own statements, through a recording D1 binding.
  await backfillPlans(raw, plans, bucket);
  if (process.env.PRINT_PLANS) for (const p of plans.values()) console.log(`${p.sql}\n  ${p.steps.join("\n  ")}\n`);
  assert.ok(plans.size >= 16, `statements seen: ${plans.size}`);
  const allowed = (step: string) => /^SCAN CONSTANT ROW/.test(step)
    // FTS5 MATCH: the trigram index, not a table scan.
    || /^SCAN group_messages_fts VIRTUAL TABLE INDEX \d+:=?M/.test(step)
    // The LIKE path reads the window's newest LIKE_ROWS rows through group_messages_at, then filters that bounded set.
    || /^SCAN \(subquery-\d+\)$/.test(step) || /^SCAN [a-z_]+ \(subquery/.test(step);
  const scans = [...plans.values()].flatMap(p => p.steps.filter(s => /^SCAN /.test(s) && !allowed(s)).map(step => ({ sql: p.sql, step })));
  assert.deepEqual(scans, []);
  // Each FTS match is one rowid lookup, not a walk of the group's window per match.
  const fts = [...plans.values()].filter(p => p.sql.includes("MATCH"));
  assert.equal(fts.length, 2);
  for (const p of fts) assert.ok(p.steps.some(s => /SEARCH m USING INTEGER PRIMARY KEY/.test(s)) && !p.steps.some(s => /group_messages_at/.test(s)), p.steps.join("; "));
  // #1172 第 2 步: store days are a (group_id, at) range; the rows come in index order, no sort.
  const days = [...plans.values()].filter(p => /day >= \? AND day <= \?/.test(p.sql));
  assert.equal(days.length, 3);
  for (const p of days) assert.ok(p.steps.some(s => /^SEARCH group_messages USING INDEX group_messages_at \(group_id=\? AND at>\? AND at<\?\)/.test(s)), p.steps.join("; "));
  assert.ok(days.filter(p => /ORDER BY at, seq/.test(p.sql)).every(p => !p.steps.some(s => /TEMP B-TREE/.test(s))));
  const complete = [...plans.values()].find(p => /FROM kv_state WHERE namespace = 'group_messages_backfill' AND key IN/.test(p.sql))!;
  assert.ok(complete.steps.every(s => /^SEARCH kv_state USING (?:COVERING )?INDEX sqlite_autoindex_kv_state_1/.test(s)), complete.steps.join("; "));
});

/** Runs the backfill against `raw` through a D1 binding that records each statement's plan. */
async function backfillPlans(raw: DatabaseSync, plans: Map<string, Plan>, bucket: R2) {
  const base = fakeD1(raw);
  const binding = {
    prepare(text: string) {
      const make = (values: unknown[]): any => {
        const inner = values.length ? base.prepare(text).bind(...values) : base.prepare(text);
        const note = () => { if (!plans.has(text)) plans.set(text, { sql: text, steps: (raw.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...(values as SqlValue[])) as { detail: string }[]).map(r => r.detail) }); };
        return { bind: (...v: unknown[]) => make(v), first: async () => { note(); return inner.first(); }, all: async () => { note(); return inner.all(); }, run: async () => { note(); return inner.run(); }, _inner: inner, _note: note };
      };
      return make([]);
    },
    async batch(statements: any[]) { for (const s of statements) s._note(); return base.batch(statements.map(s => s._inner)); },
  };
  const result = await backfillGroupMessages({ DB: binding as any, SESSION_BUCKET: bucket, CLOUD_GROUPS: `${GROUP}` }, NOW, () => {});
  assert.equal(result.status, "done");
}

// ---------- #1172: recent group chat from D1 ----------

const minute = (min: number) => iso(NOW - (60 - min) * 60_000);
const chatUser = (min: number, userId: number, nick: string, text: string, extra: Record<string, unknown> = {}) =>
  ({ t: minute(min), kind: "group", role: "user", groupId: GROUP, userId, nick, text, turnId: String(800 + min), ...extra }) as CloudSessionEntry;
const chatAnswer = (min: number, userId: number, text: string, uncertain = false) =>
  botEntry({ groupId: String(GROUP), userId: String(userId), turnId: String(800 + min - 1), text, at: minute(min), uncertain })!;
const complete = (raw: DatabaseSync, flag = 1) => raw.prepare(`INSERT INTO kv_state (namespace, key, value, updated_at)
  VALUES ('group_messages_backfill', ?, json_object('through_day', '2026-10-24', 'live_day', '2026-10-24', 'complete', ?, 'copied', 0), ?)
  ON CONFLICT(namespace, key) DO UPDATE SET value = json_set(kv_state.value, '$.complete', json_extract(excluded.value, '$.complete')), updated_at = excluded.updated_at`).run(String(GROUP), flag, iso(NOW));
const turn = (turnId: string, shown: string[] = []): RecentInput => ({ groupId: String(GROUP), turnId, now: NOW, shown: new Set(shown) });
/** #1152 puts each line's time first (「[5 分钟前] 」); these tests compare which rows are carried, so drop it. */
const untimed = (g: RecentGroup | undefined) => g && { chat: g.chat.replace(/^\[[^\]\n]*\] /gm, ""), answers: g.answers.replace(/^\[[^\]\n]*\] /gm, "") };

/** The #873 busy group, ingested through /ingest's writer: every segment in R2 and every row in D1. */
async function chatGroup() {
  clearRawCache();
  const raw = full();
  const sql = nodeSql(raw);
  const bucket = r2();
  const ingest = new GroupIngest({ sql, bucket: r2SegmentBucket(bucket as any), dashboardGroups: [] });
  const segments: CloudSessionEntry[][] = [
    [{ ...chatUser(0, OTHER, "阿青", "前天的话"), t: ago(2) }],
    [{ ...chatUser(0, OTHER, "阿青", "昨天的话题"), t: ago(1) }],
    ...Array.from({ length: 6 }, (_, i) => [chatUser(i, OTHER, "阿青", `第${i}条`)]),
    [chatAnswer(6, OTHER, "最早的回答")],
    [chatAnswer(7, OTHER, "第二个回答")],
    [chatUser(8, OTHER, "阿青", "收录：学习资料别外传", { privateKnowledge: true })],
    [chatUser(9, ASKER, "小周", "上面说的那个怎么配置"), chatUser(9, ASKER, "小周", "[发送了一张图片]")],
    [chatAnswer(10, ASKER, "结果不明的回答", true)],
    [chatAnswer(11, ASKER, "最新的回答")],
    [chatUser(12, OTHER, "阿青", "Jev判一判 这句")],
    [chatUser(13, OTHER, "阿青", "我也想问")],
    [chatUser(14, ASKER, "小周", "这个对吗")],
  ];
  for (const rows of segments) await ingest.ingest(rows);
  return { raw, sql, bucket, ingest };
}

test("#1172: with the group complete in D1, recent chat and answers read group_messages, byte for byte the R2 reader's text", async () => {
  const { raw, sql, bucket } = await chatGroup();
  complete(raw);
  const lines = [
    "昨天的话题", "第0条", "第1条", "第2条", "第3条", "第4条", "第5条",
  ].map((t, i) => i === 0 ? `阿青(30004): ${t}\n【中间隔了 23 小时没人说话】` : `阿青(30004): ${t}`).concat([
    "小周(30003): 上面说的那个怎么配置", "小周(30003): [发送了一张图片]", "阿青(30004): 我也想问",
  ]);
  const expected = { chat: lines.join("\n"), answers: `${RECENT_ANSWERS_LABEL}第二个回答\n---\n最新的回答` };
  clearRawCache();
  const r2 = await recentGroup(bucket, turn("814"));
  assert.deepEqual(untimed(r2), expected, "the R2 reader on the same rows");
  assert.deepEqual(await recentGroupD1(sql, turn("814")), r2, "byte for byte, times included (#1152); private, JEV and uncertain rows stay out; the day before yesterday is outside the window");
  assert.deepEqual(untimed(await recentGroupD1(sql, turn("814", ["810"]))), { ...expected, answers: `${RECENT_ANSWERS_LABEL}第二个回答` }, "an answer shown with its question is not repeated");
  // recentGroupFrom takes D1 and does not read R2.
  bucket.reads.length = 0;
  clearRawCache();
  assert.deepEqual(await recentGroupFrom({ sql, bucket }, turn("814")), r2);
  assert.deepEqual(bucket.reads, []);
  // A quiet day reaches into yesterday, like the R2 reader.
  raw.prepare("DELETE FROM group_messages WHERE at > ?").run(ago(1));
  assert.deepEqual(untimed(await recentGroupD1(sql, turn("999"))), { chat: "【以下是 24 小时前的聊天】\n阿青(30004): 昨天的话题", answers: "" }, "with #1152's gap line");
});

test("#1172: before the backfill is complete, without its row or when D1 fails, the R2 reader runs unchanged", async () => {
  const { raw, sql, bucket } = await chatGroup();
  // D1 lacks a row R2 has: which reader answered shows in the text.
  raw.prepare("DELETE FROM group_messages WHERE text = '我也想问'").run();
  const r2Text = (await recentGroup(bucket, turn("814"))).chat;
  assert.match(r2Text, /我也想问/);
  assert.equal(await recentGroupD1(sql, turn("814")), undefined, "no backfill row: not whole in D1");
  assert.equal((await recentGroupFrom({ sql, bucket }, turn("814"))).chat, r2Text);
  complete(raw, 0);
  assert.equal((await recentGroupFrom({ sql, bucket }, turn("814"))).chat, r2Text);
  complete(raw, 1);
  assert.doesNotMatch((await recentGroupFrom({ sql, bucket }, turn("814"))).chat, /我也想问/);
  // Tables missing (0050/0051 not applied): one fixed log line, then R2.
  const logs: unknown[][] = [];
  assert.equal((await recentGroupFrom({ sql: nodeSql(migrated()), bucket, log: (...a) => logs.push(a) }, turn("814"))).chat, r2Text);
  assert.deepEqual(logs, [["group_recent_d1_failed", { name: "Error" }]]);
  assert.deepEqual(await recentGroupFrom({}, turn("814")), { chat: "", answers: "" });
  assert.deepEqual(await recentGroupFrom({ sql: nodeSql(full()) }, turn("814")), { chat: "", answers: "" }, "D1 only and not complete: no background");
});

test("#1172: after a reset only the current epoch's chat is carried; a backfilled row counts only while the group was never reset", async () => {
  const { raw, sql, bucket, ingest } = await chatGroup();
  complete(raw);
  // A backfilled row (epoch unknown) in the window: kept while the group has never been reset.
  await writeStatements(sql, await rowStatements(sql, [chatUser(15, OTHER, "阿青", "补齐的行")], GROUP, { source: "backfill", now: iso(NOW) }));
  assert.match((await recentGroupD1(sql, turn("999")))!.chat, /补齐的行/);
  await new D1GroupSessionStore(sql).resetContext(String(GROUP));
  assert.deepEqual(await recentGroupD1(sql, turn("999")), { chat: "", answers: "" }, "everything before the reset, the backfilled row too, stays out");
  await ingest.ingest([chatUser(20, ASKER, "小周", "重置之后 一")]);
  await ingest.ingest([chatAnswer(21, ASKER, "重置之后的回答")]);
  await ingest.ingest([chatUser(22, ASKER, "小周", "重置之后 二")]);
  assert.deepEqual(untimed(await recentGroupD1(sql, turn("822"))), { chat: "小周(30003): 重置之后 一", answers: `${RECENT_ANSWERS_LABEL}重置之后的回答` });
  // The R2 fallback keeps #873's behaviour: it has no epoch.
  clearRawCache();
  assert.match((await recentGroup(bucket, turn("822"))).chat, /我也想问/);
});

// ---------- #1172: scripts/group-messages-verify.ts ----------

/** Read-only SQLite selector against `raw`: checks readOnlySelect and records every statement. */
function sqliteSelector(raw: DatabaseSync, seen: string[]) {
  return async (sql: string) => {
    seen.push(sql);
    assert.ok(readOnlySelect(sql), sql);
    return raw.prepare(sql).all().map(r => ({ ...r })) as Record<string, unknown>[];
  };
}

test("#1172 verify: per group and day, R2 rows and SQLite rows agree in count and content; output has no ids or text", async () => {
  clearRawCache();
  const raw = full();
  const bucket = seeded();
  await backfillGroupMessages({ DB: fakeD1(raw), SESSION_BUCKET: bucket, CLOUD_GROUPS: `${GROUP}` }, NOW, () => {});
  const out: string[] = [], err: string[] = [], seen: string[] = [];
  const io = { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t), env: {}, select: sqliteSelector(raw, seen), bucket, now: NOW };
  const range = ["--env", "staging", "--from", storeDayOf(ago(6)), "--to", storeDayOf(ago(1))];
  clearRawCache();
  assert.equal(await verify(range, io), 0, out.join("\n") + err.join("\n"));
  const text = out.join("\n");
  assert.match(text, new RegExp(`OK +群1 +${storeDayOf(ago(6))} +2/ +1 +2/ +1 +一致`), "a private row counts in all rows, not in the visible ones");
  assert.match(text, /群1 +补齐未完成/);
  assert.equal(out.filter(l => l.startsWith("OK")).length, 6);
  assert.match(text, /全部一致/);
  for (const secret of [String(GROUP), String(ASKER), "例会", "第五天"]) assert.equal(text.includes(secret) || err.join("").includes(secret), false, secret);
  // A changed text and a missing row are both found, on their day only.
  raw.prepare("UPDATE group_messages SET text = '改过' WHERE text = '第四天 例会'").run();
  raw.prepare("DELETE FROM group_messages WHERE text = '第五天 第二个分段'").run();
  out.length = 0;
  clearRawCache();
  assert.equal(await verify(range, io), 1);
  assert.deepEqual(out.filter(l => l.startsWith("不同")).map(l => l.split(/\s+/).slice(1, 3).join(" ")), [`群1 ${storeDayOf(ago(3))}`, `群1 ${storeDayOf(ago(2))}`]);
  assert.match(out.find(l => l.includes(storeDayOf(ago(3))))!, /1\/ +1 +1\/ +1 +不同$/);
  assert.match(out.find(l => l.includes(storeDayOf(ago(2))))!, /2\/ +2 +1\/ +1 +不同$/);
  // Every SQLite read is one SELECT; pages go through the (at, seq) keyset; literals are checked before they are spelled out.
  assert.ok(seen.every(s => /^SELECT /.test(s)));
  // The row pages walk group_messages_at; only the one-row-per-group watermark table is read whole.
  for (const statement of new Set([...seen, rowsSql(GROUP, ago(2), ago(1), { at: ago(1, 1), seq: 7 })])) {
    const steps = (raw.prepare(`EXPLAIN QUERY PLAN ${statement}`).all() as { detail: string }[]).map(r => r.detail);
    assert.deepEqual(steps.filter(s => /^SCAN /.test(s)), [], `${statement}\n${steps.join("\n")}`);
    if (statement.includes("FROM group_messages ")) assert.ok(steps.some(s => /USING INDEX group_messages_at \(group_id=\? AND at>\? AND at<\?\)/.test(s)), steps.join("\n"));
  }
  assert.match(rowsSql(GROUP, ago(2), ago(1), { at: ago(1, 1), seq: 7 }), /at >= '.*' AND \(at > '.*' OR seq > 7\) ORDER BY at, seq LIMIT 500$/);
  assert.throws(() => rowsSql(GROUP, "2026-10-24' OR 1=1 --", ago(1)), /形状不对/);
});

test("#1172 verify: --env is required, finished days only, no R2 credentials means no run", async () => {
  const out: string[] = [], err: string[] = [];
  const io = { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t), env: {}, select: async () => { throw new Error("must not run"); }, now: NOW };
  assert.equal(await verify(["--from", "2026-10-20", "--to", "2026-10-21"], io), 2);
  assert.match(err.join(""), /--env staging 或 --env production/);
  assert.equal(await verify(["--env", "dev", "--from", "2026-10-20", "--to", "2026-10-21"], io), 2);
  assert.equal(await verify(["--env", "staging", "--from", "2026-10-20", "--to", storeDayOf(iso(NOW))], io), 2);
  assert.match(err.join(""), /最晚是昨天/);
  assert.equal(await verify(["--env", "production", "--from", "2026-09-01", "--to", "2026-10-21"], io), 2);
  assert.equal(await verify(["--env", "production", "--from", "2026-10-20", "--to", "2026-10-21"], io), 2);
  assert.match(err.join(""), /缺少 R2 凭据/);
  assert.deepEqual(out, []);
});

test("#1172 verify: SigV4 matches AWS's published examples; the R2 reader only sends signed GETs", async () => {
  const creds = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };
  const scope = { region: "us-east-1", service: "s3" };
  const base = { host: "examplebucket.s3.amazonaws.com", "x-amz-content-sha256": EMPTY_SHA256, "x-amz-date": "20130524T000000Z" };
  assert.match(signV4({ method: "GET", path: "/test.txt", query: [], headers: { ...base, range: "bytes=0-9" } }, creds, scope),
    /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
  assert.match(signV4({ method: "GET", path: "/", query: [["max-keys", "2"], ["prefix", "J"]], headers: base }, creds, scope),
    /Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7$/);
  assert.deepEqual(parseList("<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>a/b&amp;c.jsonl</Key><Size>1</Size></Contents><NextContinuationToken>t+1</NextContinuationToken></ListBucketResult>"),
    { keys: ["a/b&c.jsonl"], truncated: true, next: "t+1" });
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFake = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url.includes("list-type=2")) return new Response("<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>cloud-groups/1/sessions/2026-10-24/part-1-x.jsonl</Key></Contents></ListBucketResult>");
    return url.endsWith("missing.jsonl") ? new Response("", { status: 404 }) : new Response("{}\n");
  }) as unknown as typeof fetch;
  const account = "0".repeat(32);
  const bucket = s3ReadBucket({ accountId: account, bucket: "qqbot-sessions-staging", creds, fetch: fetchFake, now: () => new Date(NOW) });
  assert.deepEqual(await bucket.list({ prefix: "cloud-groups/1/sessions/", startAfter: "cloud-groups/1/sessions/2026-10-23~" }), { objects: [{ key: "cloud-groups/1/sessions/2026-10-24/part-1-x.jsonl" }], truncated: false });
  assert.equal(await bucket.get("cloud-groups/1/missing.jsonl"), null);
  assert.equal(new TextDecoder().decode(await (await bucket.get("cloud-groups/1/a.jsonl"))!.arrayBuffer()), "{}\n");
  assert.equal(calls[0]!.url, `https://${account}.r2.cloudflarestorage.com/qqbot-sessions-staging?list-type=2&prefix=cloud-groups%2F1%2Fsessions%2F&start-after=cloud-groups%2F1%2Fsessions%2F2026-10-23~`);
  assert.equal(calls[2]!.url, `https://${account}.r2.cloudflarestorage.com/qqbot-sessions-staging/cloud-groups/1/a.jsonl`);
  for (const { init } of calls) {
    assert.equal(init.method, "GET");
    assert.match(String((init.headers as Record<string, string>).authorization), /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20261025\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  }
});
