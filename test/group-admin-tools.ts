// #875: the group object reads the asker's role from the admin lists in D1 group_prompt_state, never from the request,
// and offers the management tools by the bot's role rule. Writes land in D1 in the bot's file shapes.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { nodeSql, type SqlDb } from "../src/db/sql.js";
import { GroupAgent } from "../src/group-agent/object.js";
import { D1GroupSessionStore } from "../src/group-agent/session-store.js";
import { groupToolDeps } from "../src/group-agent/host-tools.js";
import { createAdminTools, groupNotes, groupRoleFor, publicKnowledgeEnabled, type AdminTurn } from "../src/group-agent/admin-tools.js";
import type { PromptState } from "../src/group-agent/prompt.js";
import type { RouterNamespace } from "../src/group-agent/deliver.js";
import { CloudDocumentStore } from "../src/group-agent/documents.js";

const GROUP = 20002, OTHER = 20003, ADMIN = 10001, MANAGER = 30003, MEMBER = 40004;
const policy = { admins: [ADMIN], groups: [GROUP, OTHER], groupAdmins: { [String(GROUP)]: [MANAGER] } };
const state: PromptState = { corrections: "", policy, entertainment: {} };
const MANAGEMENT = ["send_group_message", "set_public_knowledge", "save_to_corpus"];

function db(): SqlDb {
  const raw = new DatabaseSync(":memory:");
  for (const file of ["0007_conversation_state.sql", "0028_group_prompt_state.sql", "0031_group_settings.sql"]) raw.exec(fs.readFileSync(`gateway/migrations/${file}`, "utf8"));
  raw.exec("CREATE TABLE IF NOT EXISTS kv_state (namespace TEXT NOT NULL CHECK(length(namespace) BETWEEN 1 AND 64), key TEXT NOT NULL CHECK(length(key) BETWEEN 1 AND 128), value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (namespace, key)) STRICT;");
  return nodeSql(raw);
}

function router(reply: (body: any) => unknown = () => ({ code: "OK", data: { message_id: 1 } })): RouterNamespace & { acts: any[] } {
  const acts: any[] = [];
  return {
    acts,
    idFromName: name => name,
    get: () => ({ fetch: async (request: Request) => { const body = await request.json(); acts.push(body); return Response.json(reply(body)); } }),
  };
}

/** pi-agent-core declares the callable tools on system messages (toolsAdded), not on the context. */
const declared = (context: { messages: unknown[] }) => (context.messages as { toolsAdded?: { name: string }[] }[]).flatMap(m => m.toolsAdded ?? []).map(t => t.name);
const text = (result: { content: { type: string; text?: string }[] }) => result.content.map(block => block.text ?? "").join("");
const turn = (over: Partial<AdminTurn> = {}): AdminTurn => ({ groupId: String(GROUP), userId: String(ADMIN), turnId: "71", role: "admin", direct: "", policy, ...over });
const tool = (t: AdminTurn, name: string, deps: Parameters<typeof createAdminTools>[1]) => {
  const found = createAdminTools(t, deps).find(item => item.name === name);
  assert.ok(found, name);
  return found;
};

test("#875 role: the bot's rule from the copied admin lists; anything unknown is a member", () => {
  assert.equal(groupRoleFor(policy, String(GROUP), String(ADMIN)), "admin");
  assert.equal(groupRoleFor(policy, String(GROUP), String(MANAGER)), "manager");
  assert.equal(groupRoleFor(policy, String(OTHER), String(MANAGER)), "member", "a manager of one group is a member elsewhere");
  assert.equal(groupRoleFor(policy, String(GROUP), String(MEMBER)), "member");
  assert.equal(groupRoleFor(policy, "20009", String(ADMIN)), "member", "a group off the list grants nothing");
  assert.equal(groupRoleFor(undefined, String(GROUP), String(ADMIN)), "member", "no copied lists, nobody is an admin");
  assert.equal(groupRoleFor(policy, String(GROUP), undefined), "member");
  assert.deepEqual(createAdminTools(turn({ role: "member" }), { sql: db(), router: router() }), []);
});

test("#875 group object: members never get management tools, a role in the request is ignored, admins and managers get theirs", async () => {
  const offered: string[][] = [];
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses(Array.from({ length: 5 }, () => fauxAssistantMessage(fauxText("好"))));
  const sql = db();
  const agent = new GroupAgent({}, {}, {
    store: new D1GroupSessionStore(sql),
    streamFn: (model, context, options) => { offered.push(declared(context)); return faux.streamSimple(model, context, options); },
    secrets: { get: () => "synthetic-key" },
    toolDeps: { ...groupToolDeps({}), sql, router: router() },
    promptState: async () => state,
  });
  const ask = (turnId: string, userId: number, extra: object = {}) => agent.turn({ groupId: String(GROUP), turnId, question: "你好", userId: String(userId), at: "2026-10-19T00:00:00.000Z", ...extra });
  await ask("1", MEMBER);
  await ask("2", MEMBER, { role: "admin" });
  await ask("3", MANAGER);
  await ask("4", ADMIN);
  assert.ok(offered[0].includes("corpus_search"), "the member tools are declared, so the check below is not empty");
  for (const names of offered.slice(0, 2)) assert.equal(names.some(name => MANAGEMENT.includes(name)), false, names.join(","));
  for (const names of offered.slice(2)) assert.deepEqual(names.filter(name => MANAGEMENT.includes(name)).sort(), [...MANAGEMENT].sort());

  // Through fetch as the router calls it: the body's role is dropped.
  const pending: Promise<unknown>[] = [];
  const served = new GroupAgent({ waitUntil: p => { pending.push(p); } }, {}, {
    store: new D1GroupSessionStore(db()),
    streamFn: (model, context, options) => { offered.push(declared(context)); return faux.streamSimple(model, context, options); },
    secrets: { get: () => "synthetic-key" }, deliver: async () => "sent",
    toolDeps: { ...groupToolDeps({}), sql, router: router() },
    promptState: async () => state,
  });
  const res = await served.fetch(new Request("https://group-agent/turn", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ groupId: String(GROUP), turnId: "5", question: "你好", userId: String(MEMBER), role: "admin", at: "2026-10-19T00:00:00.000Z" }),
  }));
  assert.equal(res.status, 202);
  await Promise.all(pending);
  assert.equal(offered.at(-1)!.some(name => MANAGEMENT.includes(name)), false);
});

test("#875 save_to_corpus: an admin's direct request is saved once in D1 as the bot's note; quotes, other groups and members are refused", async () => {
  const sql = db();
  const deps = { sql, now: () => Date.parse("2026-10-19T01:00:00.000Z") };
  const save = tool(turn({ direct: "收录：例会改到周六 20:00" }), "save_to_corpus", deps);
  assert.equal(text(await save.execute("c1", { text: "例会改到周六 20:00" })), `已收录到群 ${GROUP} 的独立学习库；仅作为资料，不改变全局行为规则。`);
  await save.execute("c2", { text: "例会改到周六 20:00" });
  assert.deepEqual(await groupNotes(sql, GROUP), [{ sourceScope: "group", groupId: GROUP, authorId: ADMIN, messageId: "71", time: "2026-10-19T01:00:00.000Z", text: "例会改到周六 20:00" }]);

  const undirected = tool(turn({ direct: "这条说得对吗" }), "save_to_corpus", deps);
  assert.match(text(await undirected.execute("c3", { text: "别的" })), /仅管理员本轮直接收录要求有效/);
  const manager = tool(turn({ userId: String(MANAGER), role: "manager", direct: "收录：x" }), "save_to_corpus", deps);
  assert.equal(text(await manager.execute("c4", { text: "x", group_id: OTHER })), "不能操作其他群。");
  assert.equal(text(await save.execute("c5", { text: "x", group_id: 20009 })), "不能操作其他群。", "only groups on the admin list");
  assert.equal((await groupNotes(sql, GROUP)).length, 1);
  assert.deepEqual(await groupNotes(sql, OTHER), []);
  // #1771: groupNotes range scan uses kv_state PK index (key >= ? AND key < ?), never LIKE/SCAN.
  const plan = (await sql.prepare("EXPLAIN QUERY PLAN SELECT value FROM kv_state WHERE namespace = 'group_state:group-knowledge' AND key >= ? AND key < ? ORDER BY key")
    .bind(`${GROUP}/notes/`, `${GROUP}/notes0`).all<{ detail: string }>()).map((r) => r.detail).join("\n");
  assert.match(plan, /SEARCH kv_state USING INDEX sqlite_autoindex_kv_state_1 \(namespace=\? AND key>\? AND key<\?\)/, plan);
  assert.doesNotMatch(plan, /\bSCAN\b/, plan);
});

test("#54 save_to_corpus through /turn with documents on: the prepared turn's admin lists survive the ordinary-turn copy", async () => {
  const sql = db();
  const uploads = new DatabaseSync(":memory:");
  uploads.exec(fs.readFileSync("gateway/migrations/0029_cloud_document_uploads.sql", "utf8"));
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  const lastTool = (context: { messages: unknown[] }) => (context.messages as { role: string; content?: { text?: string }[] }[]).filter(m => m.role === "toolResult").at(-1)?.content?.[0]?.text ?? "";
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("save_to_corpus", { text: "例会改到周六 20:00" }), { stopReason: "toolUse" }),
    (context) => fauxAssistantMessage(fauxText(lastTool(context))),
  ]);
  const pending: Promise<unknown>[] = [];
  const sent: string[] = [];
  const agent = new GroupAgent({ waitUntil: p => { pending.push(p); } }, {}, {
    store: new D1GroupSessionStore(sql),
    streamFn: (model, context, options) => faux.streamSimple(model, context, options),
    secrets: { get: () => "synthetic-key" },
    toolDeps: { ...groupToolDeps({}), sql, router: router() },
    promptState: async () => state,
    documents: { store: new CloudDocumentStore(nodeSql(uploads)), act: async () => ({ code: "OK" }), parsePdf: async () => [] },
    deliver: async message => { sent.push(message.text); return "sent"; },
  });
  const res = await agent.fetch(new Request("https://group-agent/turn", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ groupId: String(GROUP), turnId: "81", question: "收录：例会改到周六 20:00", userId: String(ADMIN), at: "2026-10-19T00:00:00.000Z" }),
  }));
  assert.equal(res.status, 202);
  await Promise.all(pending);
  assert.deepEqual(sent, [`已收录到群 ${GROUP} 的独立学习库；仅作为资料，不改变全局行为规则。`]);
  assert.deepEqual((await groupNotes(sql, GROUP)).map(note => note.text), ["例会改到周六 20:00"]);
});

test("#875 set_public_knowledge: on by default, switched only by a direct request, read back from D1", async () => {
  const sql = db();
  const deps = { sql, now: () => Date.parse("2026-10-19T01:00:00.000Z") };
  assert.equal(await publicKnowledgeEnabled(sql, GROUP), true);
  const query = tool(turn({ userId: String(MANAGER), role: "manager", direct: "公开库开着吗" }), "set_public_knowledge", deps);
  assert.match(text(await query.execute("c1", {})), /共享公开库：开启/);
  assert.equal(text(await query.execute("c2", { enabled: false })), "仅本轮直接公开库开关要求有效。");
  const off = tool(turn({ userId: String(MANAGER), role: "manager", direct: "关闭本群共享公开库" }), "set_public_knowledge", deps);
  assert.match(text(await off.execute("c3", { enabled: false })), /共享公开库：关闭/);
  assert.equal(await publicKnowledgeEnabled(sql, GROUP), false);
  assert.equal(await publicKnowledgeEnabled(sql, OTHER), true);
  await sql.prepare("UPDATE kv_state SET value='{' WHERE namespace='group_state:group-knowledge'").run();
  assert.equal(await publicKnowledgeEnabled(sql, GROUP), false, "a row that does not parse is off, as on the bot");
});

test("#875 send_group_message: a manager sends one plain message to this group only; an admin may name a listed group", async () => {
  const r = router();
  const manager = tool(turn({ userId: String(MANAGER), role: "manager" }), "send_group_message", { router: r });
  assert.equal(text(await manager.execute("c1", { text: " 今晚例会取消 " })), "（已发到粉丝群）");
  assert.deepEqual(r.acts, [{ action: "send_group_msg", params: { group_id: GROUP, message: [{ type: "text", data: { text: "今晚例会取消" } }] } }]);
  assert.equal(text(await manager.execute("c2", { text: "x", group_id: OTHER })), "当前身份没有目标群管理权限。");
  assert.equal(text(await manager.execute("c3", { text: "  " })), "（消息为空）");
  const admin = tool(turn(), "send_group_message", { router: r });
  assert.equal(text(await admin.execute("c4", { text: "通知", group_id: OTHER })), "（已发到粉丝群）");
  assert.equal(r.acts.at(-1).params.group_id, OTHER);
  assert.equal(r.acts.length, 2);

  const refused = tool(turn(), "send_group_message", { router: router(() => ({ code: "REFUSED", error: "shadow mode" })) });
  assert.match(text(await refused.execute("c5", { text: "通知" })), /发送失败/);
  const lost = tool(turn(), "send_group_message", { router: router(() => ({ code: "TIMEOUT" })) });
  assert.match(text(await lost.execute("c6", { text: "通知" })), /结果不明/);
});

function usageDb(): SqlDb {
  const raw = new DatabaseSync(":memory:");
  raw.exec(fs.readFileSync("gateway/migrations/0036_group_agent_usage.sql", "utf8"));
  return nodeSql(raw);
}
const HERE = "g-0000000000aa", ELSEWHERE = "g-0000000000bb";
async function addUsage(sql: SqlDb, day: string, grp: string, provider: string, model: string, tokens: [number, number, number, number]) {
  await sql.prepare("INSERT INTO group_agent_usage (day, grp, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens) VALUES (?,?,?,?,?,?,?,?)").bind(day, grp, provider, model, ...tokens).run();
}

test("#980 token_stats: an admin gets the bot's layout over all cloud groups, by model, with this group's share and the cloud's scope", async () => {
  const sql = usageDb();
  await addUsage(sql, "2026-10-20", HERE, "deepseek", "deepseek-chat", [1000, 200, 30000, 0]);
  await addUsage(sql, "2026-10-21", HERE, "deepseek", "deepseek-chat", [500, 100, 2000, 0]);
  await addUsage(sql, "2026-10-21", ELSEWHERE, "deepseek", "deepseek-chat", [10, 10, 10, 0]);
  await addUsage(sql, "2026-10-21", ELSEWHERE, "google-ai-studio", "gemini-4-hydrogen", [100, 20, 0, 5]);
  const stats = tool(turn(), "token_stats", { sql, groupLabel: async () => HERE });
  const answer = text(await stats.execute("t1", {}));
  const parts = answer.split("\n\n");
  assert.equal(parts[0], "云上群累计用量（全部云上群，2026-10-20 起的记录）");
  assert.equal(parts[1], "合计：33,955 token");
  assert.equal(parts[2], "其中本群：33,800 token");
  assert.equal(parts[3], "deepseek/deepseek-chat：33,830 token\n输入 1,510；输出 310；缓存读取 32,010；缓存写入 0");
  assert.equal(parts[4], "google-ai-studio/gemini-4-hydrogen：125 token\n输入 100；输出 20；缓存读取 0；缓存写入 5");
  assert.match(parts[5]!, /^口径：总量=非缓存输入\+输出\+缓存读取\+缓存写入/);
  assert.match(parts[5]!, /不含/);
  assert.match(answer, /网页夹夹/);
  assert.equal(answer.includes(HERE) || answer.includes(ELSEWHERE), false, "labels are not shown");
  assert.equal(text(await stats.execute("t2", { group_id: OTHER })), "参数无效。");
});

test("#980 token_stats: owner only; no records, no label and an unreadable table each give a plain sentence", async () => {
  const sql = usageDb();
  assert.equal(createAdminTools(turn({ userId: String(MANAGER), role: "manager" }), { sql }).some(t => t.name === "token_stats"), false);
  assert.equal(createAdminTools(turn({ role: "member" }), { sql }).some(t => t.name === "token_stats"), false);
  const stats = tool(turn(), "token_stats", { sql });
  assert.equal(text(await stats.execute("t1", {})), "云上群还没有用量记录。记录从群轮次日志和用量表（0036）上线后开始。");
  await addUsage(sql, "2026-10-20", HERE, "deepseek", "deepseek-chat", [1, 2, 3, 4]);
  const answer = text(await stats.execute("t2", {}));
  assert.match(answer, /合计：10 token/);
  assert.equal(answer.includes("其中本群"), false, "without a salted label this group cannot be told apart");
  assert.equal(text(await tool(turn(), "token_stats", { sql, groupLabel: async () => "unsalted" }).execute("t3", {})).includes("其中本群"), false);
  const broken = tool(turn(), "token_stats", { sql: db() });
  assert.equal(text(await broken.execute("t4", {})), "（用量记录暂时读不了，稍后再试）");
});

test("#980 group object: an admin is offered token_stats and it reads this group's label; a manager is not offered it", async () => {
  const offered: string[][] = [];
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("token_stats", {}), { stopReason: "toolUse" }),
    (context) => fauxAssistantMessage(fauxText(/其中本群：3 token/.test(JSON.stringify(context.messages)) ? "本群 3" : "没有本群")),
    fauxAssistantMessage(fauxText("好")),
  ]);
  const raw = new DatabaseSync(":memory:");
  for (const file of ["0007_conversation_state.sql", "0028_group_prompt_state.sql", "0031_group_settings.sql", "0036_group_agent_usage.sql"]) raw.exec(fs.readFileSync(`gateway/migrations/${file}`, "utf8"));
  raw.exec("CREATE TABLE IF NOT EXISTS kv_state (namespace TEXT NOT NULL CHECK(length(namespace) BETWEEN 1 AND 64), key TEXT NOT NULL CHECK(length(key) BETWEEN 1 AND 128), value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (namespace, key)) STRICT;");
  const sql = nodeSql(raw);
  const { groupLabel } = await import("../src/group-agent/group-label.js");
  const salt = "synthetic-salt-0123456789";
  await addUsage(sql, "2026-10-20", await groupLabel(String(GROUP), salt), "deepseek", "deepseek-chat", [1, 1, 1, 0]);
  await addUsage(sql, "2026-10-20", ELSEWHERE, "deepseek", "deepseek-chat", [5, 0, 0, 0]);
  const agent = new GroupAgent({}, { CF_AIG_GROUP_SALT: salt }, {
    store: new D1GroupSessionStore(sql),
    streamFn: (model, context, options) => { offered.push(declared(context)); return faux.streamSimple(model, context, options); },
    secrets: { get: () => "synthetic-key" },
    toolDeps: { ...groupToolDeps({}), sql, router: router() },
    promptState: async () => state,
  });
  const admin = await agent.turn({ groupId: String(GROUP), turnId: "1", question: "用了多少 token", userId: String(ADMIN), at: "2026-10-20T00:00:00.000Z" });
  await agent.turn({ groupId: String(GROUP), turnId: "2", question: "用了多少 token", userId: String(MANAGER), at: "2026-10-20T00:00:00.000Z" });
  assert.ok(offered[0]!.includes("token_stats"));
  assert.equal(admin.text, "本群 3", "the tool read this group's salted label");
  assert.equal(offered.at(-1)!.includes("token_stats"), false);
});
