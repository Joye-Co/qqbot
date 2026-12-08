/**
 * #1201: the weekly knowledge-gap leaderboard. Synthetic phrases and ids only. Covers the pure board (NFKC, alias
 * clusters, ranking, kind, redaction) and the job over the real migrations (group signals, stored signals, rerun,
 * two weeks in a row, gating, no identifier in any output).
 */
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { nodeSql, type SqlDb } from "../src/db/sql.js";
import { fakeD1 } from "./fake-d1.js";
import { buildBoard, matchTopic, normalize, redactPhrase, similarity, TOP, type GapSignal } from "../src/knowledge-gap/board.js";
import { collectGroupSignals, handleKnowledgeGap, readBoard, runKnowledgeGap, weekBounds, type KnowledgeGapEnv } from "../src/group-agent/knowledge-gap-job.js";
import { groupLabel } from "../src/group-agent/group-label.js";
import worker, { type Env } from "../src/group-agent/worker.js";

const GROUP = 987654321;
const SALT = "synthetic-salt-0123456789";
const asker = (n: number) => 123456700 + n;

function raw(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  for (const file of ["0006_web_agent.sql", "0033_group_agent_turns.sql", "0050_group_messages.sql", "0057_knowledge_gap_weekly.sql", "0065_knowledge_gap_vector.sql", "0083_knowledge_gap_partial_miss.sql"]) db.exec(fs.readFileSync(`gateway/migrations/${file}`, "utf8"));
  return db;
}

let seq = 0;
function addTurn(db: DatabaseSync, label: string, input: { at: string; text: string; user: number; status?: string; fallback?: number }) {
  const id = String(5000 + ++seq);
  db.prepare("INSERT INTO group_agent_turns (grp, turn_id, at, day, status, document, fallback, attempts, skipped, tools, tool_calls, input_tokens, output_tokens, ms) VALUES (?, ?, ?, ?, ?, 0, ?, '[]', '[]', '[]', 0, 0, 0, 0)")
    .run(label, id, input.at, input.at.slice(0, 10), input.status ?? "ok", input.fallback ?? 0);
  db.prepare("INSERT INTO group_messages (group_id, id, at, day, role, user_id, nick, text, turn_id, source, ingested_at) VALUES (?, ?, ?, ?, 'user', ?, ?, ?, ?, 'ingest', ?)")
    .run(GROUP, String(seq).padStart(24, "0"), input.at, input.at.slice(0, 10), input.user, "昵称甲", input.text, id, input.at);
}

function addAnswer(db: DatabaseSync, label: string, input: { at: string; user: number; answer: string; status?: string; fallback?: number }): string {
  const id = String(8000 + ++seq);
  db.prepare("INSERT INTO group_agent_turns (grp, turn_id, at, day, status, document, fallback, attempts, skipped, tools, tool_calls, input_tokens, output_tokens, ms) VALUES (?, ?, ?, ?, ?, 0, ?, '[]', '[]', '[]', 0, 0, 0, 0)")
    .run(label, id, input.at, input.at.slice(0, 10), input.status ?? "ok", input.fallback ?? 0);
  db.prepare("INSERT INTO group_messages (group_id, id, at, day, role, user_id, nick, text, turn_id, source, ingested_at) VALUES (?, ?, ?, ?, 'bot', ?, NULL, ?, ?, 'ingest', ?)")
    .run(GROUP, String(seq).padStart(24, "a"), input.at, input.at.slice(0, 10), input.user, input.answer, id, input.at);
  return id;
}

const env = (db: DatabaseSync, over: Partial<KnowledgeGapEnv> = {}): KnowledgeGapEnv => ({
  DB: fakeD1(db) as never, KNOWLEDGE_GAP: "on", CF_AIG_GROUP_SALT: SALT, CLOUD_REPORT_GROUP: String(GROUP), CLOUD_GROUPS: String(GROUP), DASHBOARD_GROUPS: String(GROUP), ...over,
});

test("board: NFKC normalization and alias clusters merge spelling variants", () => {
  assert.equal(normalize("ＬｅｅｔＣｏｄｅ，　刷题！"), "leetcode 刷题");
  assert.equal(matchTopic(normalize("简历怎么写")), "简历");
  assert.equal(matchTopic(normalize("Ｒｅｓｕｍｅ template")), "简历");
  assert.equal(matchTopic(normalize("pcv")), null, "ASCII aliases match whole words only");
  assert.equal(matchTopic(normalize("h1b 抽签")), "签证与身份");
  const signals: GapSignal[] = [
    { channel: "search_zero", text: "ｒｅｓｕｍｅ", n: 2 },
    { channel: "search_zero", text: "简历模板", n: 3 },
    { channel: "web_no_answer", text: "Resume 怎么改", n: 1 },
  ];
  const board = buildBoard(signals);
  assert.equal(board.length, 1);
  assert.deepEqual([board[0].topic, board[0].count, board[0].rank], ["简历", 6, 1]);
  assert.ok(board[0].samples.length <= 3 && board[0].samples.length >= 2);
});

test("board: a partial miss weighs less than a full miss, and channels stay on the topic (#1694)", () => {
  const board = buildBoard([
    { channel: "web_no_answer", text: "甲乙丙丁戊己庚辛问答", n: 2 },
    { channel: "web_partial_miss", text: "子丑寅卯辰巳午未问答", n: 2 },
    { channel: "group_unanswered", text: "简历怎么写", n: 2 },
    { channel: "group_partial_miss", text: "简历模板", n: 2 },
    { channel: "search_zero", text: "resume 怎么改", n: 1 },
  ]);
  const byTopic = Object.fromEntries(board.map((t) => [t.topic, t]));
  assert.equal(byTopic["甲乙丙丁戊己庚辛问答"]?.score, 4);
  assert.equal(byTopic["子丑寅卯辰巳午未问答"]?.score, 2);
  assert.ok(byTopic["甲乙丙丁戊己庚辛问答"]!.score > byTopic["子丑寅卯辰巳午未问答"]!.score);
  assert.equal(byTopic["简历"]?.score, 11);
  assert.deepEqual(byTopic["简历"]?.channels, ["group_unanswered", "group_partial_miss", "search_zero"]);
});

test("board: score is count × channel weight (group > web > search) plus the re-ask bonus", () => {
  const board = buildBoard([
    { channel: "search_zero", text: "算法题", n: 6 },
    { channel: "web_no_answer", text: "面试题", n: 4 },
    { channel: "group_unanswered", text: "薪资谈判", n: 3 },
    { channel: "group_reask", text: "实习机会", n: 2 },
  ]);
  assert.deepEqual(board.map((t) => [t.topic, t.score]), [["实习", 15], ["薪资", 9], ["面试", 8], ["算法刷题", 6]]);
  assert.deepEqual(board.map((t) => t.rank), [1, 2, 3, 4]);
});

test("board: retrieval problem when most signals say the site already has the content, else missing content", () => {
  const board = buildBoard([
    { channel: "web_no_answer", text: "简历怎么写", n: 3, retrieved: true },
    { channel: "search_zero", text: "简历写法", n: 1, retrieved: false },
    { channel: "search_zero", text: "签证", n: 2, retrieved: false },
  ]);
  const byTopic = Object.fromEntries(board.map((t) => [t.topic, t.kind]));
  assert.deepEqual(byTopic, { 简历: "retrieval", 签证与身份: "missing_content" });
});

test("board: at most 20 topics; a phrase no alias covers needs two askings; reruns are identical", () => {
  const many: GapSignal[] = Array.from({ length: 30 }, (_, i) => ({ channel: "search_zero" as const, text: `独特话题${String.fromCharCode(0x4e00 + i * 7)}${String.fromCharCode(0x4e01 + i * 7)}内容`, n: 2 + (i % 3) }));
  const first = buildBoard(many);
  assert.equal(first.length, TOP);
  assert.deepEqual(buildBoard([...many].reverse()), first);
  assert.equal(buildBoard([{ channel: "search_zero", text: "只问过一次的怪话题", n: 1 }]).length, 0);
});

test("redaction: numbers, e-mails, mentions, links and CQ codes never reach a phrase", () => {
  for (const dirty of ["我的号 123456789 怎么改简历", "联系 a.b@example.test 看简历", "＠某某 简历怎么写", "看 https://example.test/x?uid=1 的简历", "[CQ:at,qq=1] 简历", "１２３４５６７８９ 简历"]) {
    const out = redactPhrase(dirty);
    assert.ok(out === null || (!/\d{5,}/.test(out) && !/[@＠]|https?:|CQ:/.test(out)), `${dirty} -> ${out}`);
  }
  assert.equal(redactPhrase("12345678901"), null);
  assert.equal(redactPhrase(42), null);
  assert.equal(redactPhrase("a"), null);
  const board = buildBoard([{ channel: "group_unanswered", text: "我的号 123456789 简历怎么写", n: 2 }]);
  assert.ok(!JSON.stringify(board).match(/\d{5,}/));
});

test("job: what is stored in knowledge_gap_weekly is already redacted, QQ spellings included (#1258)", async () => {
  const db = raw();
  const label = await groupLabel(String(GROUP), SALT);
  const texts = ["QQ：1234-5678-90 简历怎么写", "QQ(2026-10-19) 简历怎么写", "加Q 20261019 简历怎么写", "Q号 1234 5678 简历怎么写"];
  texts.forEach((text, i) => addTurn(db, label, { at: `2026-10-20T03:0${i}:00.000Z`, text, user: asker(i + 1), status: "failed" }));
  await runKnowledgeGap(env(db), { from: "2026-10-19", to: "2026-10-25" }, () => {});
  const rows = db.prepare("SELECT topic, samples FROM knowledge_gap_weekly").all() as Array<{ topic: string; samples: string }>;
  assert.ok(rows.length > 0);
  assert.ok(!JSON.stringify(rows).match(/\d{4}|QQ|Q号/i), JSON.stringify(rows));
  assert.deepEqual(JSON.parse(rows[0].samples), ["简历怎么写"]);
});

test("similarity: near-duplicate wording is close, a different question is not", () => {
  assert.ok(similarity("简历怎么写才好看", "简历怎么写才好看呢") >= 0.8);
  assert.ok(similarity("简历怎么写", "明天天气怎么样") < 0.4);
  assert.equal(similarity("", "x"), 0);
});

test("weekBounds: only a Monday-to-Sunday week on the report calendar", () => {
  assert.deepEqual(weekBounds("2026-10-19", "2026-10-25"), { week: "2026-10-19", start: "2026-10-18T16:00:00.000Z", end: "2026-10-25T16:00:00.000Z" });
  for (const bad of [["2026-10-20", "2026-10-26"], ["2026-10-19", "2026-10-24"], ["2026-10-19", "2026-10-26"], ["x", "y"], [null, null], ["2026-02-30", "2026-03-08"]]) assert.equal(weekBounds(bad[0], bad[1]), null, String(bad));
});

test("group signals: non-ok and fallback turns count; a near-duplicate re-ask within 10 minutes by the same person counts once more", async () => {
  const db = raw();
  const label = await groupLabel(String(GROUP), SALT);
  const bounds = weekBounds("2026-10-19", "2026-10-25")!;
  addTurn(db, label, { at: "2026-10-20T03:00:00.000Z", text: "简历怎么写才好看", user: asker(1), status: "failed" });
  addTurn(db, label, { at: "2026-10-20T03:05:00.000Z", text: "简历怎么写才好看呢", user: asker(1) });
  addTurn(db, label, { at: "2026-10-20T03:30:00.000Z", text: "简历怎么写才好看", user: asker(1) });
  addTurn(db, label, { at: "2026-10-20T03:06:00.000Z", text: "简历怎么写才好看", user: asker(2) });
  addTurn(db, label, { at: "2026-10-21T01:00:00.000Z", text: "签证怎么办", user: asker(3), fallback: 1 });
  addTurn(db, label, { at: "2026-10-21T02:00:00.000Z", text: "今天吃什么", user: asker(3) });
  addTurn(db, label, { at: "2026-10-27T02:00:00.000Z", text: "窗口之外的签证问题", user: asker(3), status: "failed" });
  const other = await groupLabel("111111111", SALT);
  addTurn(db, other, { at: "2026-10-20T04:00:00.000Z", text: "别的群的签证问题", user: asker(4), status: "failed" });
  const signals = await collectGroupSignals(nodeSql(db), { group: GROUP, label, ...bounds });
  const tally = (channel: string) => signals.filter((s) => s.channel === channel).map((s) => s.text).sort();
  assert.deepEqual(tally("group_unanswered"), ["签证怎么办", "简历怎么写才好看"]);
  assert.deepEqual(tally("group_reask"), ["简历怎么写才好看呢"], "only the same asker's repeat inside 10 minutes");
});

test("group signals: one partial-miss phrase from a delivered answer, not from a full miss or a failed turn (#1694)", async () => {
  const db = raw();
  const label = await groupLabel(String(GROUP), SALT);
  const bounds = weekBounds("2026-10-19", "2026-10-25")!;
  const turn = addAnswer(db, label, { at: "2026-10-20T03:00:00.000Z", user: asker(1), answer: "简历一般先列项目。站内检索没找到讲模型套餐（QQ：12345678901，群号 987654321，@小明）的问答。" });
  db.prepare("INSERT INTO group_messages (group_id, id, at, day, role, user_id, text, turn_id, source, ingested_at) VALUES (?, ?, ?, ?, 'bot', ?, ?, ?, 'ingest', ?)")
    .run(GROUP, "b".padStart(24, "b"), "2026-10-20T03:00:01.000Z", "2026-10-20", asker(1), "这一轮没有查到算法题的题解。", turn, "2026-10-20T03:00:01.000Z");
  addAnswer(db, label, { at: "2026-10-20T04:00:00.000Z", user: asker(2), answer: "抱歉，没有找到相关资料。请换个问法。" });
  addAnswer(db, label, { at: "2026-10-20T05:00:00.000Z", user: asker(3), answer: "站内没有后端岗位的同类面经。", status: "failed" });
  addAnswer(db, label, { at: "2026-10-20T06:00:00.000Z", user: asker(4), answer: "站内那条问答说先做自我介绍。" });
  addAnswer(db, label, { at: "2026-10-20T07:00:00.000Z", user: asker(5), answer: "站内没有简历写法的同类面经。" });
  db.prepare("UPDATE group_messages SET private_knowledge = 1 WHERE text LIKE '站内没有简历%'").run();
  const signals = await collectGroupSignals(nodeSql(db), { group: GROUP, label, ...bounds });
  const partial = signals.filter((s) => s.channel === "group_partial_miss");
  assert.equal(partial.length, 1, "one phrase per answer, and the second sentence of the same turn is not a second row");
  assert.equal(partial[0]?.text, "模型套餐");
  assert.equal(/\d{5,}|@|小明|987654321|12345678901/.test(JSON.stringify(partial)), false);
  assert.equal(signals.some((s) => s.channel === "group_unanswered"), false);
});

test("group signals: private-knowledge rows are never read", async () => {
  const db = raw();
  const label = await groupLabel(String(GROUP), SALT);
  addTurn(db, label, { at: "2026-10-20T03:00:00.000Z", text: "私有的简历问题", user: asker(1), status: "failed" });
  db.prepare("UPDATE group_messages SET private_knowledge = 1").run();
  assert.deepEqual(await collectGroupSignals(nodeSql(db), { group: GROUP, label, ...weekBounds("2026-10-19", "2026-10-25")! }), []);
});

test("job: builds the week from stored and group signals, marks retrieval vs missing, and a rerun replaces the same rows", async () => {
  const db = raw();
  const label = await groupLabel(String(GROUP), SALT);
  db.prepare("INSERT INTO public_qa (id, question, answer, asked_on, visitor) VALUES ('qa-0000001', '简历怎么写', '先列项目再写结果', '2026-10-01', 0)").run();
  db.prepare("INSERT INTO public_qa_fts (qa_id, body) VALUES ('qa-0000001', '简历怎么写 先列项目再写结果')").run();
  const add = db.prepare("INSERT INTO knowledge_gap_signals (week, channel, text, n, retrieved) VALUES (?, ?, ?, ?, ?)");
  add.run("2026-10-19", "search_zero", "签证", 4, 0);
  add.run("2026-10-19", "web_no_answer", "h1b 抽签怎么算", 2, 0);
  add.run("2026-10-19", "search_zero", "zzzznonexistentxyz", 8, 0);
  add.run("2026-10-12", "search_zero", "上一周的词", 9, 0);
  addTurn(db, label, { at: "2026-10-20T03:00:00.000Z", text: "简历怎么写", user: asker(1), status: "failed" });
  addTurn(db, label, { at: "2026-10-22T03:00:00.000Z", text: "简历怎么写", user: asker(2), fallback: 1 });
  const logs: Array<[string, Record<string, unknown>]> = [];
  const result = await runKnowledgeGap(env(db), { from: "2026-10-19", to: "2026-10-25" }, (e, d) => logs.push([e, d]), new Date("2026-10-26T16:20:00Z"));
  assert.deepEqual(result, { status: "ok", week: "2026-10-19", topics: 2, signals: { group: 2, stored: 2 } });
  const board = await readBoard(nodeSql(db), "2026-10-19");
  assert.deepEqual(board.map((t) => [t.rank, t.topic, t.kind, t.count]), [[1, "签证与身份", "missing_content", 6], [2, "简历", "retrieval", 2]]);
  assert.deepEqual(board[1].samples, ["简历怎么写"]);
  const before = JSON.stringify(board);
  await runKnowledgeGap(env(db), { from: "2026-10-19", to: "2026-10-25" }, () => {}, new Date("2026-10-26T18:00:00Z"));
  assert.equal(JSON.stringify(await readBoard(nodeSql(db), "2026-10-19")), before);
  assert.equal((db.prepare("SELECT count(*) AS n FROM knowledge_gap_weekly").get() as { n: number }).n, 2);
  assert.ok(!JSON.stringify(logs).match(/简历|签证|\d{6,}/), "log lines carry counts only");
});

test("job: two weeks in a row each leave their own board; the second does not touch the first", async () => {
  const db = raw();
  const label = await groupLabel(String(GROUP), SALT);
  addTurn(db, label, { at: "2026-10-20T03:00:00.000Z", text: "面试怎么准备", user: asker(1), status: "timeout" });
  await runKnowledgeGap(env(db), { from: "2026-10-19", to: "2026-10-25" }, () => {});
  const firstWeek = JSON.stringify(await readBoard(nodeSql(db), "2026-10-19"));
  addTurn(db, label, { at: "2026-10-28T03:00:00.000Z", text: "实习怎么找", user: asker(2), status: "failed" });
  await runKnowledgeGap(env(db), { from: "2026-10-26", to: "2026-11-01" }, () => {});
  assert.equal(JSON.stringify(await readBoard(nodeSql(db), "2026-10-19")), firstWeek);
  assert.deepEqual((await readBoard(nodeSql(db), "2026-10-26")).map((t) => t.topic), ["实习"]);
});

test("job: off unless KNOWLEDGE_GAP=on, unbound without D1, rejects a window that is not a report week", async () => {
  const db = raw();
  assert.deepEqual(await runKnowledgeGap(env(db, { KNOWLEDGE_GAP: undefined }), { from: "2026-10-19", to: "2026-10-25" }), { status: "disabled" });
  assert.deepEqual(await runKnowledgeGap(env(db, { DB: undefined }), { from: "2026-10-19", to: "2026-10-25" }), { status: "unbound" });
  await assert.rejects(runKnowledgeGap(env(db), { from: "2026-10-20", to: "2026-10-26" }), RangeError);
  assert.equal((db.prepare("SELECT count(*) AS n FROM knowledge_gap_weekly").get() as { n: number }).n, 0);
});

test("HTTP: run and read go through the group Worker, answer status and topics only, and hold no original text", async () => {
  const db = raw();
  const label = await groupLabel(String(GROUP), SALT);
  addTurn(db, label, { at: "2026-10-20T03:00:00.000Z", text: "我的号 123456789 的简历怎么写 联系 x@example.test", user: asker(1), status: "failed" });
  const e = env(db) as unknown as Env;
  const post = (path: string, body: unknown) => worker.fetch(new Request(`https://group-agent${path}`, { method: "POST", body: JSON.stringify(body) }), e);
  assert.equal((await post("/knowledge-gaps/run", { from: "2026-10-20", to: "2026-10-26" })).status, 400);
  assert.equal((await post("/knowledge-gaps/run", { from: "2026-10-19", to: "2026-10-25", text: "x" })).status, 200, "unknown fields are ignored, not echoed");
  const run = await post("/knowledge-gaps/run", { from: "2026-10-19", to: "2026-10-25" });
  assert.deepEqual(await run.json(), { status: "ok", week: "2026-10-19", topics: 1, signals: { group: 1, stored: 0 } });
  const read = await worker.fetch(new Request("https://group-agent/knowledge-gaps/weekly?week=2026-10-19"), e);
  const text = await read.text();
  const body = JSON.parse(text);
  assert.equal(body.topics.length, 1);
  assert.deepEqual(Object.keys(body.topics[0]).sort(), ["channels", "clusterBy", "count", "coveredBy", "kind", "rank", "samples", "score", "topic", "variants"]);
  assert.ok(!/\d{5,}|@|example\.test|昵称甲/.test(text), text);
  assert.equal((await worker.fetch(new Request("https://group-agent/knowledge-gaps/weekly?week=bad"), e)).status, 400);
  const off = await worker.fetch(new Request("https://group-agent/knowledge-gaps/weekly?week=2026-10-19"), { ...e, KNOWLEDGE_GAP: "off" });
  assert.deepEqual(await off.json(), { status: "disabled" });
  assert.equal((await worker.fetch(new Request("https://group-agent/knowledge-gaps/run"), e)).status, 404);
});
