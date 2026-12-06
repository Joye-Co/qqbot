// #1205: group answer feedback. A quoting reply 有用 / 没用 marks the turn in answer_feedback (0058), the last mark wins,
// 撤销反馈 takes it back, and the row carries no QQ or group number. Synthetic ids and text only.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { nodeSql } from "../src/db/sql.js";
import { feedbackIntent } from "../src/answer-feedback-rules.js";
import { applyGroupFeedback, recordAnswerMessages } from "../src/group-agent/answer-feedback.js";
import { routerDelivery } from "../src/group-agent/deliver.js";

const AT = "2026-10-27T01:00:00.000Z";
const GRP = "g-aaaaaaaaaaaa", OTHER = "g-bbbbbbbbbbbb", SALT = "test-salt";
const GROUP_NUMBER = "20002", ASKER = "40004", OTHER_USER = "50005";

const db = () => {
  const raw = new DatabaseSync(":memory:");
  for (const file of ["0058_answer_feedback.sql", "0059_group_answer_messages.sql"]) raw.exec(fs.readFileSync(`gateway/migrations/${file}`, "utf8"));
  return { raw, sql: nodeSql(raw) };
};
const event = (text: string, quoted: string | number = "900", user = ASKER, extra: unknown[] = []) => ({
  post_type: "message", message_type: "group", group_id: Number(GROUP_NUMBER), user_id: Number(user),
  message: [{ type: "reply", data: { id: String(quoted) } }, { type: "at", data: { qq: "10000" } }, { type: "text", data: { text } }, ...extra],
});

test("#1205 feedbackIntent reads only a quote plus one of the words", () => {
  assert.deepEqual(feedbackIntent(event("有用")), { verdict: "up", quotedId: "900" });
  assert.deepEqual(feedbackIntent(event(" 没用 ")), { verdict: "down", quotedId: "900" });
  assert.deepEqual(feedbackIntent(event("👎", -12)), { verdict: "down", quotedId: "-12" });
  assert.deepEqual(feedbackIntent(event("撤销反馈")), { verdict: "clear", quotedId: "900" });
  assert.equal(feedbackIntent(event("有用，谢谢")), undefined);
  assert.equal(feedbackIntent(event("有用", "900", ASKER, [{ type: "image", data: { file: "x" } }])), undefined);
  assert.equal(feedbackIntent(event("有用", "abc")), undefined);
  assert.equal(feedbackIntent({ ...event("有用"), message: [{ type: "text", data: { text: "有用" } }] }), undefined);
  assert.equal(feedbackIntent({ ...event("有用"), message_type: "private" }), undefined);
  assert.equal(feedbackIntent({ ...event("有用"), message: [{ type: "reply", data: { id: "1" } }, { type: "reply", data: { id: "2" } }, { type: "text", data: { text: "有用" } }] }), undefined);
});

test("#1205 a mark is one row per voter; the last mark wins and 撤销反馈 deletes it", async () => {
  const { raw, sql } = db();
  await recordAnswerMessages(sql, GRP, "turn-1", ["900", "901"], AT);
  const apply = (e: unknown, grp = GRP) => applyGroupFeedback(sql, { event: e, grp, salt: SALT, at: AT });
  assert.equal(await apply(event("有用")), "recorded");
  assert.equal(await apply(event("有用", "901")), "recorded", "another message of the same answer is the same row");
  let rows = raw.prepare("SELECT * FROM answer_feedback").all() as any[];
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].source, rows[0].turn_id, rows[0].trace_id, rows[0].vote, rows[0].viewer, rows[0].reason], ["group", `${GRP}:turn-1`, `${GRP}:turn-1`, "up", "guest", null]);
  assert.equal(await apply(event("没用")), "recorded");
  rows = raw.prepare("SELECT * FROM answer_feedback").all() as any[];
  assert.deepEqual([rows.length, rows[0].vote], [1, "down"], "overridden, not duplicated");
  assert.equal(await apply(event("有用", "900", OTHER_USER)), "recorded");
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM answer_feedback").get()!.n, 2, "another member is another voter");
  assert.equal(await apply(event("撤销反馈")), "cleared");
  rows = raw.prepare("SELECT * FROM answer_feedback").all() as any[];
  assert.deepEqual(rows.map(r => r.vote), ["up"]);
});

test("#1205 a quote of something that is not a recorded bot answer writes nothing", async () => {
  const { raw, sql } = db();
  await recordAnswerMessages(sql, GRP, "turn-1", ["900"], AT);
  assert.equal(await applyGroupFeedback(sql, { event: event("有用", "777"), grp: GRP, salt: SALT, at: AT }), "unknown_message");
  assert.equal(await applyGroupFeedback(sql, { event: event("有用"), grp: OTHER, salt: SALT, at: AT }), "unknown_message", "message ids are per group");
  assert.equal(await applyGroupFeedback(sql, { event: event("你好"), grp: GRP, salt: SALT, at: AT }), "none");
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM answer_feedback").get()!.n, 0);
});

test("#1205 stored rows carry no QQ or group number", async () => {
  const { raw, sql } = db();
  await recordAnswerMessages(sql, GRP, "turn-1", ["900"], AT);
  await applyGroupFeedback(sql, { event: event("没用"), grp: GRP, salt: SALT, at: AT });
  const dump = JSON.stringify([raw.prepare("SELECT * FROM answer_feedback").all(), raw.prepare("SELECT * FROM group_answer_messages").all()]);
  for (const secret of [GROUP_NUMBER, ASKER]) assert.ok(!dump.includes(secret), secret);
});

test("#1205 delivery reports each sent message id and a failing callback changes nothing", async () => {
  const ns = { idFromName: () => "main", get: () => ({ fetch: async (request: Request) => {
    const { action } = await request.json() as { action: string };
    return Response.json({ code: "OK", data: action === "send_group_msg" ? { message_id: 4242 } : {} });
  } }) };
  const ids: string[] = [];
  assert.equal(await routerDelivery(ns, async () => {})({ groupId: GROUP_NUMBER, replyTo: "1", text: "好的", onMessage: id => ids.push(id) }), "sent");
  assert.deepEqual(ids, ["4242"]);
  assert.equal(await routerDelivery(ns, async () => {})({ groupId: GROUP_NUMBER, replyTo: "1", text: "好的", onMessage: () => { throw new Error("x"); } }), "sent");
});

// The group object end to end: the answer's sent message id maps to the turn, a quoting reply marks it.
import { createFauxCore, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { GroupAgent } from "../src/group-agent/object.js";
import { D1GroupSessionStore } from "../src/group-agent/session-store.js";
import { groupToolDeps } from "../src/group-agent/host-tools.js";
import { groupLabel } from "../src/group-agent/group-label.js";

test("#1205 /feedback on the group object: an answer's message id rates its turn; unknown quotes and non-feedback match nothing", async () => {
  const raw = new DatabaseSync(":memory:");
  for (const file of ["0007_conversation_state.sql", "0058_answer_feedback.sql", "0059_group_answer_messages.sql"]) raw.exec(fs.readFileSync(`gateway/migrations/${file}`, "utf8"));
  raw.exec("CREATE TABLE IF NOT EXISTS kv_state (namespace TEXT NOT NULL CHECK(length(namespace) BETWEEN 1 AND 64), key TEXT NOT NULL CHECK(length(key) BETWEEN 1 AND 128), value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (namespace, key)) STRICT;");
  const sql = nodeSql(raw);
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses([fauxAssistantMessage(fauxText("周五 20:00"))]);
  const pending: Promise<unknown>[] = [];
  const logs: { event: string; data: Record<string, unknown> }[] = [];
  const agent = new GroupAgent({ waitUntil: p => { pending.push(p); } }, { CF_AIG_GROUP_SALT: SALT }, {
    store: new D1GroupSessionStore(sql),
    streamFn: (model, context, opts) => faux.streamSimple(model, context, opts),
    secrets: { get: () => "synthetic-key" },
    deliver: async ({ onMessage }) => { onMessage?.("900"); return "sent"; },
    promptState: async () => ({ corrections: "", policy: { admins: [], groups: [20002], groupAdmins: {} }, entertainment: {} }),
    now: () => Date.parse(AT),
    log: (event, data) => { logs.push({ event, data }); },
    toolDeps: { ...groupToolDeps({}), sql },
  });
  const post = (path: string, body: object) => agent.fetch(new Request(`https://group-agent${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  assert.equal((await post("/turn", { groupId: GROUP_NUMBER, turnId: "turn-9", question: "例会是什么时候", userId: ASKER, at: AT })).status, 202);
  for (let n = -1; n !== pending.length;) { n = pending.length; await Promise.all(pending); }
  const grp = await groupLabel(GROUP_NUMBER, SALT);
  assert.deepEqual(raw.prepare("SELECT grp, message_id, turn_id FROM group_answer_messages").all().map(r => ({ ...r })), [{ grp, message_id: "900", turn_id: "turn-9" }]);

  const rate = async (e: object) => await (await post("/feedback", { receivedAt: Date.parse(AT), event: e })).json();
  assert.deepEqual(await rate(event("没用")), { matched: true });
  assert.deepEqual(await rate(event("有用")), { matched: true });
  assert.deepEqual(raw.prepare("SELECT source, turn_id, vote FROM answer_feedback").all().map(r => ({ ...r })), [{ source: "group", turn_id: `${grp}:turn-9`, vote: "up" }]);
  assert.deepEqual(await rate(event("有用", "777")), { matched: false });
  assert.deepEqual(await rate(event("随便聊聊")), { matched: false });
  assert.deepEqual(await rate(event("撤销反馈")), { matched: true });
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM answer_feedback").get()!.n, 0);
  assert.equal((await post("/feedback", { receivedAt: "x", event: event("有用") })).status, 400);
  assert.ok(!JSON.stringify(logs).includes(GROUP_NUMBER) && !JSON.stringify(logs).includes(ASKER), "logs carry no ids");
});
