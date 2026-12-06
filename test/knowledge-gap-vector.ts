/**
 * #1203: vector clustering and "the site actually has it" for the weekly knowledge-gap board. Synthetic phrases, ids and a
 * fake embedder only: a concept dictionary stands in for bge-m3, so a phrase's vector is the concepts it mentions.
 * Covers fewer fragments after clustering, the coverage judgement, redaction staying as it was, the 2-week recurrence
 * metric, the embedder wrapper and migration 0065.
 */
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { nodeSql } from "../src/db/sql.js";
import { fakeD1 } from "./fake-d1.js";
import { buildBoard, clusterStats, type GapSignal } from "../src/knowledge-gap/board.js";
import { cosine, clusterVectors, workersAiEmbedder, type Embedder } from "../src/knowledge-gap/vector.js";
import { COVER_THRESHOLD, coverThreshold, findCoverage } from "../src/knowledge-gap/coverage.js";
import { computeRecurrence, sameByText, sameByVector } from "../src/knowledge-gap/recurrence.js";
import { collectGroupSignals, handleKnowledgeGap, readBoard, runKnowledgeGap, weekBounds, type KnowledgeGapEnv } from "../src/group-agent/knowledge-gap-job.js";
import { groupLabel } from "../src/group-agent/group-label.js";

const GROUP = 987654321;
const SALT = "synthetic-salt-0123456789";

// A concept a phrase mentions puts weight on that axis; the first matching rule per axis wins, "mood" overrides the rest.
const CONCEPTS: Array<[string, RegExp]> = [["mood", /焦虑|压力/], ["time", /学习|时间|计划|安排/], ["rent", /租|房|室友/], ["cook", /做饭|菜谱|厨房/], ["sleep", /睡眠|失眠/]];
function vectorOf(text: string): number[] {
  const mood = CONCEPTS[0][1].test(text);
  const v = CONCEPTS.map(([name, re]) => (name === "mood" ? (mood ? 1 : 0) : !mood && re.test(text) ? 1 : 0));
  return [...v, v.some(Boolean) ? 0 : 1];
}
const fakeEmbedder = (calls: string[][] = []): Embedder => async (texts) => { calls.push([...texts]); return texts.map(vectorOf); };

const sig = (text: string, n = 1, channel: GapSignal["channel"] = "search_zero"): GapSignal => ({ channel, text, n });
const vectorsFor = (signals: GapSignal[]) => new Map(signals.map((s) => [s.text, vectorOf(s.text)]));

// None of these phrases is in the alias table, and each is asked once: keyword clustering leaves every one on its own.
const SCATTERED: GapSignal[] = [
  sig("每天怎么安排学习"), sig("学习计划怎么排"), sig("时间总是不够用"), sig("考前学习安排表"),
  sig("合租怎么找室友"), sig("租房避坑清单"), sig("想租个靠谱的房子"),
  sig("新手做饭入门"), sig("新手菜谱推荐"),
];

test("vectors: cosine, deterministic greedy clustering, and a size mismatch is not a match", () => {
  assert.equal(cosine([1, 0], [1, 0]), 1);
  assert.equal(cosine([1, 0], [0, 1]), 0);
  assert.equal(cosine([1, 0], [1]), 0);
  assert.equal(cosine([0, 0], [1, 0]), 0);
  const items = SCATTERED.map((s) => ({ text: s.text, weight: s.n, vector: vectorOf(s.text) }));
  const a = clusterVectors(items);
  assert.equal(new Set(a).size, 3, "study, rent and cooking");
  const reversed = clusterVectors([...items].reverse());
  assert.deepEqual([...reversed].reverse().map((c, i) => [c, a[i]]).every(([x, y], i, all) => all.every(([x2, y2]) => (x === x2) === (y === y2))), true, "same grouping whatever the input order");
});

test("board: vector clustering leaves fewer fragment topics than the keyword table over the same signals", () => {
  const before = clusterStats(SCATTERED);
  const after = clusterStats(SCATTERED, vectorsFor(SCATTERED));
  assert.deepEqual(before, { phrases: 9, topics: 9, fragments: 9 });
  assert.deepEqual(after, { phrases: 9, topics: 3, fragments: 0 });
  assert.equal(buildBoard(SCATTERED).length, 0, "keyword mode: each phrase is below the two-askings bar, the board is empty");
  const board = buildBoard(SCATTERED, { vectors: vectorsFor(SCATTERED) });
  assert.deepEqual(board.map((t) => [t.count, t.variants, t.clusterBy]), [[4, 4, "vector"], [3, 3, "vector"], [2, 2, "vector"]]);
  assert.deepEqual(board.map((t) => t.topic), ["学习计划怎么排", "合租怎么找室友", "新手做饭入门"], "an unaliased cluster is named by its heaviest (then first) phrasing");
});

test("board: a vector cluster is named by its hottest phrasing (not the alias), and phrases without a vector keep their keyword key", () => {
  const signals = [sig("简历怎么写", 2), sig("履历写法", 2), sig("想知道自己的CV行不行", 1), sig("签证", 3)];
  const vectors = new Map<string, number[]>([["简历怎么写", [1, 0]], ["履历写法", [0.95, 0.1]], ["想知道自己的CV行不行", [0.9, 0.15]]]);
  const board = buildBoard(signals, { vectors });
  assert.deepEqual(board.map((t) => [t.topic, t.count, t.variants]), [["履历写法", 5, 3], ["签证", 3, 1]]);
});

test("board: without options the result is the keyword board of #1201", () => {
  const keyword = buildBoard([sig("简历怎么写", 3), sig("签证", 2)]);
  assert.deepEqual(keyword.map((t) => [t.topic, t.clusterBy, t.coveredBy, t.variants]), [["简历", "keyword", "", 1], ["签证与身份", "keyword", "", 1]]);
});

function siteDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  for (const file of ["0004_entries.sql", "0006_web_agent.sql", "0033_group_agent_turns.sql", "0050_group_messages.sql", "0057_knowledge_gap_weekly.sql", "0064_knowledge_gap_status.sql", "0065_knowledge_gap_vector.sql", "0083_knowledge_gap_partial_miss.sql"]) db.exec(fs.readFileSync(`gateway/migrations/${file}`, "utf8"));
  return db;
}
function addEntry(db: DatabaseSync, id: string, title: string, o: { featured?: number; status?: string } = {}) {
  db.prepare("INSERT INTO entries (id, title, conclusion, type, as_of, status, featured, created_at, updated_at) VALUES (?, ?, '结论', 'method', '2026-10-01', ?, ?, '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z')").run(id, title, o.status ?? "published", o.featured ?? 0);
  db.prepare("INSERT INTO entries_fts (entry_id, body) VALUES (?, ?)").run(id, `${title} 结论`);
}
function addQa(db: DatabaseSync, id: string, question: string) {
  db.prepare("INSERT INTO public_qa (id, question, answer, asked_on, visitor) VALUES (?, ?, '答案', '2026-10-01', 0)").run(id, question);
  db.prepare("INSERT INTO public_qa_fts (qa_id, body) VALUES (?, ?)").run(id, `${question} 答案`);
}

test("coverage: an essence, an entry or a Q&A that answers the phrase marks it; a lexical overlap with another meaning does not", async () => {
  const db = siteDb();
  addEntry(db, "e-0000001", "学习时间怎么安排", { featured: 1 });
  addEntry(db, "e-0000002", "租房合同要看哪几条");
  addEntry(db, "e-0000003", "学习时代的焦虑怎么办", { featured: 1 });
  addEntry(db, "e-0000004", "失眠怎么办", { status: "draft" });
  addQa(db, "qa-0000001", "新手菜谱有哪些推荐");
  const phrases = ["每天怎么安排学习时间", "租房合同看什么", "新手菜谱推荐", "总是失眠", "每天安排学习时间的焦虑"].map((text) => ({ text, n: 2 }));
  const vectors = new Map(phrases.map((p) => [p.text, vectorOf(p.text)]));
  const hits = await findCoverage(nodeSql(db), phrases, vectors, fakeEmbedder());
  assert.deepEqual([...hits].map(([t, h]) => [t, h.source]).sort(), [["新手菜谱推荐", "qa"], ["每天怎么安排学习时间", "essence"], ["租房合同看什么", "entry"], ["每天安排学习时间的焦虑", "essence"]].sort());
  assert.ok(!hits.has("总是失眠"), "a draft entry is not on the site");
  const mood = hits.get("每天安排学习时间的焦虑")!;
  assert.ok(mood.score! >= 0.78, "its mood-concept neighbour is the covering essence");
});

test("coverage: the same shortlist is not enough alone, the vector decides", async () => {
  const db = siteDb();
  addEntry(db, "e-0000009", "学习时代的焦虑怎么办", { featured: 1 });
  const phrases = [{ text: "每天安排学习时间", n: 3 }];
  const hits = await findCoverage(nodeSql(db), phrases, new Map([["每天安排学习时间", vectorOf("每天安排学习时间")]]), fakeEmbedder());
  assert.equal(hits.size, 0, "shares 学习时 with the title, but one is time management and the other anxiety");
});

test("coverage: without an embedder it falls back to #1201's all-windows-match rule", async () => {
  const db = siteDb();
  addQa(db, "qa-0000002", "简历怎么写才好看");
  const hits = await findCoverage(nodeSql(db), [{ text: "简历怎么写", n: 2 }, { text: "签证抽签", n: 2 }], undefined, null);
  assert.deepEqual([...hits].map(([t, h]) => [t, h.source, h.score]), [["简历怎么写", "qa", null]]);
});

const env = (db: DatabaseSync, over: Partial<KnowledgeGapEnv> = {}): KnowledgeGapEnv => ({
  DB: fakeD1(db) as never, KNOWLEDGE_GAP: "on", KNOWLEDGE_GAP_VECTOR: "on", CF_AIG_GROUP_SALT: SALT, CLOUD_REPORT_GROUP: String(GROUP), CLOUD_GROUPS: String(GROUP), DASHBOARD_GROUPS: String(GROUP), ...over,
});
const addSignals = (db: DatabaseSync, rows: Array<[string, string, number]>) => {
  const stmt = db.prepare("INSERT INTO knowledge_gap_signals (week, channel, text, n, retrieved) VALUES ('2026-10-19', ?, ?, ?, 0)");
  for (const [channel, text, n] of rows) stmt.run(channel, text, n);
};
const WEEK = { from: "2026-10-19", to: "2026-10-25" };

test("job: vector mode clusters, flags what the site has as retrieval (not missing content), and reports the before/after counts", async () => {
  const db = siteDb();
  addEntry(db, "e-0000001", "学习时间怎么安排", { featured: 1 });
  addSignals(db, SCATTERED.map((s): [string, string, number] => ["search_zero", s.text, 1]));
  const logs: Array<[string, Record<string, unknown>]> = [];
  const result = await runKnowledgeGap(env(db), WEEK, (e, d) => logs.push([e, d]), new Date("2026-10-26T16:20:00Z"), fakeEmbedder());
  assert.deepEqual(result.cluster, { phrases: 9, keyword: { topics: 9, fragments: 9 }, vector: { topics: 3, fragments: 0 }, covered: 4 });
  const board = await readBoard(nodeSql(db), "2026-10-19");
  assert.deepEqual(board.map((t) => [t.topic, t.kind, t.coveredBy, t.variants, t.clusterBy]), [
    ["学习计划怎么排", "retrieval", "essence", 4, "vector"],
    ["合租怎么找室友", "missing_content", "", 3, "vector"],
    ["新手做饭入门", "missing_content", "", 2, "vector"],
  ]);
  assert.equal(JSON.stringify(logs).match(/学习|租|厨房|\d{6,}/), null, "log lines carry counts only");
  const before = JSON.stringify(board);
  await runKnowledgeGap(env(db), WEEK, () => {}, new Date("2026-10-26T18:00:00Z"), fakeEmbedder());
  assert.equal(JSON.stringify(await readBoard(nodeSql(db), "2026-10-19")), before, "a rerun gives the same rows");
});

test("job: KNOWLEDGE_GAP_VECTOR off or an embedder that fails keeps the keyword board and never calls the model", async () => {
  const db = siteDb();
  addSignals(db, [["search_zero", "简历怎么写", 2], ["web_no_answer", "每天怎么安排学习", 1]]);
  const calls: string[][] = [];
  const off = await runKnowledgeGap(env(db, { KNOWLEDGE_GAP_VECTOR: undefined }), WEEK, () => {}, new Date(), fakeEmbedder(calls));
  assert.equal(calls.length, 0);
  assert.equal(off.cluster, undefined);
  assert.deepEqual((await readBoard(nodeSql(db), "2026-10-19")).map((t) => [t.topic, t.clusterBy]), [["简历", "keyword"]]);
  const failed = await runKnowledgeGap(env(db), WEEK, () => {}, new Date(), async () => null);
  assert.equal(failed.cluster, undefined);
  assert.deepEqual((await readBoard(nodeSql(db), "2026-10-19")).map((t) => t.clusterBy), ["keyword"]);
  const noBinding = await runKnowledgeGap(env(db), WEEK, () => {}, new Date());
  assert.equal(noBinding.cluster, undefined, "KNOWLEDGE_GAP_VECTOR=on without the AI binding is the keyword board");
});

test("redaction is unchanged: only redacted phrases reach the embedder, the board, the table and the output", async () => {
  const db = siteDb();
  const label = await groupLabel(String(GROUP), SALT);
  const bounds = weekBounds("2026-10-19", "2026-10-25")!;
  const dirty = ["我的号 123456789 每天怎么安排学习", "联系 a.b@example.test 学习计划怎么排", "＠某某 时间总是不够用", "看 https://example.test/x?uid=1 的考前学习安排表", "[CQ:at,qq=1] 合租怎么找室友", "１２３４５６７８９ 租房避坑清单"];
  dirty.forEach((text, i) => {
    const id = String(7000 + i);
    db.prepare("INSERT INTO group_agent_turns (grp, turn_id, at, day, status, document, fallback, attempts, skipped, tools, tool_calls, input_tokens, output_tokens, ms) VALUES (?, ?, '2026-10-20T03:00:00.000Z', '2026-10-20', 'failed', 0, 0, '[]', '[]', '[]', 0, 0, 0, 0)").run(label, id);
    db.prepare("INSERT INTO group_messages (group_id, id, at, day, role, user_id, nick, text, turn_id, source, ingested_at) VALUES (?, ?, '2026-10-20T03:00:00.000Z', '2026-10-20', 'user', ?, '昵称甲', ?, ?, 'ingest', '2026-10-20T03:00:00.000Z')").run(GROUP, String(i + 1).padStart(24, "0"), 123456700 + i, text, id);
  });
  assert.equal((await collectGroupSignals(nodeSql(db), { group: GROUP, label, ...bounds })).length, 6);
  const calls: string[][] = [];
  await runKnowledgeGap(env(db), WEEK, () => {}, new Date(), fakeEmbedder(calls));
  const sent = JSON.stringify(calls);
  assert.ok(calls.length > 0 && !/\d{5,}|@|＠|https?:|CQ:|example\.test|昵称甲/.test(sent), sent);
  const stored = JSON.stringify(db.prepare("SELECT * FROM knowledge_gap_weekly").all());
  assert.ok(stored.includes("学习") && !/\d{5,}|@|＠|https?:|CQ:|example\.test|昵称甲/.test(stored), stored);
});

test("write side uses the read side's rule: spelled-out addresses and numbers never reach the embedder, samples or output (#1244)", async () => {
  const db = siteDb();
  const label = await groupLabel(String(GROUP), SALT);
  const dirty = ["校招 邮箱 demo.user(at)example.com 时间", "校招 邮箱 demo[at]example[dot]com 时间", "校招 邮箱 demo(at)example。com 时间", "校招 小明艾特example点com 时间", "校招 demo艾特163 时间", "校招 号码 一三八零零一三八零零零 时间", "校招 138.0013.8000 时间", "校招 微信号 demo_user_9 时间", "校招 look at the dot product 时间"];
  dirty.forEach((text, i) => {
    const id = String(8000 + i);
    db.prepare("INSERT INTO group_agent_turns (grp, turn_id, at, day, status, document, fallback, attempts, skipped, tools, tool_calls, input_tokens, output_tokens, ms) VALUES (?, ?, '2026-10-20T03:00:00.000Z', '2026-10-20', 'failed', 0, 0, '[]', '[]', '[]', 0, 0, 0, 0)").run(label, id);
    db.prepare("INSERT INTO group_messages (group_id, id, at, day, role, user_id, nick, text, turn_id, source, ingested_at) VALUES (?, ?, '2026-10-20T03:00:00.000Z', '2026-10-20', 'user', ?, '昵称甲', ?, ?, 'ingest', '2026-10-20T03:00:00.000Z')").run(GROUP, String(i + 101).padStart(24, "0"), 123456700 + i, text, id);
  });
  const calls: string[][] = [];
  // The scanned row includes built_at. A live clock's milliseconds can be 138 or 163, which this
  // assertion treats as a leaked phone number, so the clock stays fixed.
  await runKnowledgeGap(env(db), WEEK, () => {}, new Date("2026-10-26T18:00:00Z"), fakeEmbedder(calls));
  const seen = JSON.stringify(calls) + JSON.stringify(db.prepare("SELECT * FROM knowledge_gap_weekly").all());
  assert.ok(!/example|\(at\)|\[at\]|艾特|163|demo|一三八|138|微信号|\d{5,}/.test(seen), seen);
  assert.ok(seen.includes("look at the dot product"), "plain English with 'at' and 'dot' stays");
});

test("board: vector clusters are named by their hottest phrasing and every topic in a week is unique (#1244)", () => {
  // Two clusters whose phrasings both hit the alias 「面试」: by alias they would both be 「面试」.
  const signals = [sig("面试焦虑怎么办", 5), sig("面试压力太大", 2), sig("面试时间怎么安排", 4), sig("面试学习计划", 3)];
  const board = buildBoard(signals, { vectors: vectorsFor(signals) });
  assert.equal(board.length, 2);
  assert.deepEqual(board.map((t) => t.topic).sort(), ["面试时间怎么安排", "面试焦虑怎么办"].sort().map((x) => x));
  assert.equal(new Set(board.map((t) => t.topic)).size, board.length);
  // Same hottest phrasing can only repeat through the keyword fallback; a repeat gets a suffix.
  const twice = buildBoard([sig("面试焦虑怎么办", 3), sig("面试压力太大", 2), sig("面试时间怎么安排", 3)], { vectors: new Map([["面试焦虑怎么办", vectorOf("焦虑")], ["面试压力太大", vectorOf("焦虑")]]) });
  assert.equal(new Set(twice.map((t) => t.topic)).size, twice.length);
});

test("coverage: the cover threshold is configurable and a bad value falls back to 0.78 (#1244)", () => {
  assert.equal(coverThreshold(undefined), COVER_THRESHOLD);
  assert.equal(coverThreshold(""), COVER_THRESHOLD);
  assert.equal(coverThreshold("abc"), COVER_THRESHOLD);
  assert.equal(coverThreshold("0"), COVER_THRESHOLD);
  assert.equal(coverThreshold("1.5"), COVER_THRESHOLD);
  assert.equal(coverThreshold("0.9"), 0.9);
});

test("recurrence: filled topics that come back on a board within 14 days, by cohort week; later boards and other topics do not count", () => {
  const filled = [
    { week: "2026-10-05", topic: "简历", status_at: "2026-10-14T03:00:00.000Z" }, // Wednesday; boards of 10-19 and 10-26 are inside, 11-02 is not
    { week: "2026-10-05", topic: "面试", status_at: "2026-10-14T04:00:00.000Z" },
    { week: "2026-10-05", topic: "实习", status_at: "2026-10-15T04:00:00.000Z" },
  ];
  const boards = [
    { week: "2026-10-05", topic: "简历", count: 9 }, // the board it was filled from: not "after"
    { week: "2026-10-19", topic: "简历", count: 4 },
    { week: "2026-10-26", topic: "简历", count: 3 },
    { week: "2026-11-02", topic: "简历", count: 50 }, // outside the 14 days
    { week: "2026-10-19", topic: "签证", count: 7 },
    { week: "2026-11-09", topic: "实习", count: 2 }, // outside the 14 days
  ];
  const done = computeRecurrence(filled, boards, new Date("2026-11-20T00:00:00Z"));
  assert.deepEqual(done.cohorts, [{ week: "2026-10-12", filled: 3, reappeared: 1, occurrences: 7, closed: true }]);
  assert.equal(done.windowDays, 14);
  assert.equal(computeRecurrence(filled, boards, new Date("2026-10-20T00:00:00Z")).cohorts[0].closed, false, "the window of 14 days is still running");
});

test("recurrence: a rephrased topic is the same when the vectors say so", () => {
  const filled = [{ week: "2026-10-05", topic: "每天怎么安排学习", status_at: "2026-10-14T03:00:00.000Z" }];
  const boards = [{ week: "2026-10-19", topic: "学习计划怎么排", count: 3 }, { week: "2026-10-26", topic: "合租怎么找室友", count: 5 }];
  assert.equal(computeRecurrence(filled, boards, new Date("2026-11-20T00:00:00Z"), sameByText).cohorts[0].reappeared, 0);
  const same = sameByVector(new Map([...filled.map((f) => f.topic), ...boards.map((b) => b.topic)].map((t) => [t, vectorOf(t)])), 0.72);
  assert.deepEqual(computeRecurrence(filled, boards, new Date("2026-11-20T00:00:00Z"), same).cohorts[0], { week: "2026-10-12", filled: 1, reappeared: 1, occurrences: 3, closed: true });
});

test("HTTP: GET /knowledge-gaps/recurrence reads the filled topics and later boards from D1, counts only", async () => {
  const db = siteDb();
  const board = db.prepare("INSERT INTO knowledge_gap_weekly (week, rank, topic, kind, count, score, samples, built_at) VALUES (?, 1, ?, 'missing_content', ?, 1, '[]', '2026-10-26T00:00:00Z')");
  board.run("2026-10-12", "简历", 6);
  board.run("2026-10-19", "简历", 3);
  board.run("2026-11-09", "简历", 8);
  db.prepare("INSERT INTO knowledge_gap_status (week, topic, status, status_at) VALUES ('2026-10-12', '简历', 'filled', '2026-10-15T01:00:00.000Z')").run();
  const get = (e: KnowledgeGapEnv) => handleKnowledgeGap(new Request("https://group-agent/knowledge-gaps/recurrence"), e, () => {});
  const body = await (await get(env(db, { KNOWLEDGE_GAP_VECTOR: undefined }))).json() as { status: string; windowDays: number; cohorts: Array<Record<string, unknown>> };
  assert.equal(body.status, "ok");
  assert.deepEqual(body.cohorts.map(({ week, filled, reappeared, occurrences }) => ({ week, filled, reappeared, occurrences })), [{ week: "2026-10-12", filled: 1, reappeared: 1, occurrences: 3 }]);
  assert.deepEqual(await (await get(env(db, { KNOWLEDGE_GAP: undefined }))).json(), { status: "disabled" });
  assert.equal((await handleKnowledgeGap(new Request("https://group-agent/knowledge-gaps/recurrence", { method: "POST" }), env(db), () => {})).status, 404);
});

test("workersAiEmbedder: batches of 50 in order; a missing binding, a throw or a malformed answer is null", async () => {
  assert.equal(workersAiEmbedder(undefined), null);
  const seen: number[] = [];
  const ok = workersAiEmbedder({ async run(model, input) { assert.equal(model, "@cf/baai/bge-m3"); seen.push(input.text.length); return { data: input.text.map((t) => [t.length, 1]) }; } })!;
  const texts = Array.from({ length: 120 }, (_, i) => "x".repeat(i + 1));
  const out = await ok(texts);
  assert.deepEqual(seen, [50, 50, 20]);
  assert.deepEqual(out!.map((v) => v[0]), texts.map((t) => t.length));
  assert.equal(await workersAiEmbedder({ async run() { throw new Error("down"); } })!(["a"]), null);
  assert.equal(await workersAiEmbedder({ async run() { return { data: [[1, 2]] }; } })!(["a", "b"]), null, "wrong row count");
  assert.equal(await workersAiEmbedder({ async run() { return { data: [["x"]] }; } })!(["a"]), null, "not numbers");
  assert.equal(await workersAiEmbedder({ async run() { return {}; } })!(["a"]), null);
});

test("migration 0065: rows written before it stay valid and the new columns are bounded", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(fs.readFileSync("gateway/migrations/0057_knowledge_gap_weekly.sql", "utf8"));
  db.exec("INSERT INTO knowledge_gap_weekly (week, rank, topic, kind, count, score, samples, built_at) VALUES ('2026-10-12', 1, '简历', 'missing_content', 3, 9, '[]', '2026-10-19T00:00:00Z')");
  db.exec(fs.readFileSync("gateway/migrations/0065_knowledge_gap_vector.sql", "utf8"));
  assert.deepEqual({ ...(db.prepare("SELECT covered_by, variants, cluster_by FROM knowledge_gap_weekly").get() as object) }, { covered_by: "", variants: 1, cluster_by: "keyword" });
  const insert = (covered: string, variants: number, by: string) => db.prepare("INSERT INTO knowledge_gap_weekly (week, rank, topic, kind, count, score, samples, built_at, covered_by, variants, cluster_by) VALUES ('2026-10-19', 1, 't', 'retrieval', 1, 1, '[]', 'x', ?, ?, ?)").run(covered, variants, by);
  insert("essence", 3, "vector");
  assert.throws(() => insert("other", 1, "vector"));
  assert.throws(() => insert("qa", 0, "vector"));
  assert.throws(() => insert("qa", 1, "graph"));
  assert.equal(fs.readdirSync("gateway/migrations").filter((f) => f.startsWith("0065_")).length, 1);
});
