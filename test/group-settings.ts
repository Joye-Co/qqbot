// #876: corrections, the entertainment switch and the group model count from D1 for cloud groups. The cloud group
// Worker's tools write them; the bot syncs corrections both ways and only seeds the switch and the model.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createFauxCore, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { nodeSql, type SqlDb } from "../src/db/sql.js";
import { correctionId, correctionsText, MAX_PENDING_RULES, PENDING_RULES_FULL } from "../src/corrections-text.js";
import { createAdminTools, groupNotes, type AdminTurn } from "../src/group-agent/admin-tools.js";
import { addCorrection, readGroupModel, turnModel } from "../src/group-agent/group-settings.js";
import { readPromptState, type PromptState } from "../src/group-agent/prompt.js";
import { GroupAgent } from "../src/group-agent/object.js";
import { D1GroupSessionStore } from "../src/group-agent/session-store.js";
import { groupToolDeps } from "../src/group-agent/host-tools.js";
import { GEMINI4_HYDROGEN_MODEL } from "../src/google-ai-studio.js";

const GROUP = 20002, ADMIN = 10001, MANAGER = 30003, MEMBER = 40004;
const policy = { admins: [ADMIN], groups: [GROUP], groupAdmins: { [String(GROUP)]: [MANAGER] } };
const NOW = Date.parse("2026-10-19T02:00:00.000Z");

/** With `legacy` the corrections table is as 0031 left it, before 0052's kind column (#1156). */
function db(legacy = false): SqlDb & { migrate(): void } {
  const raw = new DatabaseSync(":memory:");
  for (const file of ["0007_conversation_state.sql", "0028_group_prompt_state.sql", "0031_group_settings.sql"]) raw.exec(fs.readFileSync(`gateway/migrations/${file}`, "utf8"));
  raw.exec("CREATE TABLE IF NOT EXISTS kv_state (namespace TEXT NOT NULL CHECK(length(namespace) BETWEEN 1 AND 64), key TEXT NOT NULL CHECK(length(key) BETWEEN 1 AND 128), value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (namespace, key)) STRICT;");
  const migrate = () => raw.exec(fs.readFileSync("gateway/migrations/0052_group_corrections_kind.sql", "utf8"));
  if (!legacy) migrate();
  return Object.assign(nodeSql(raw), { migrate });
}

const text = (result: { content: { type: string; text?: string }[] }) => result.content.map(block => block.text ?? "").join("");
const turn = (over: Partial<AdminTurn> = {}): AdminTurn => ({ groupId: String(GROUP), userId: String(ADMIN), turnId: "81", role: "admin", direct: "", policy, ...over });
const tool = (t: AdminTurn, name: string, sql: SqlDb) => createAdminTools(t, { sql, now: () => NOW }).find(item => item.name === name);
const at = (day: number) => `2026-10-${String(day).padStart(2, "0")}T00:00:00.000Z`;
const count = async (sql: SqlDb, where = "1") => (await sql.prepare(`SELECT count(*) AS n FROM group_corrections WHERE ${where}`).first<{ n: number }>())!.n;

test("#1156 corrections: the cloud adds rules up to MAX_PENDING_RULES, then refuses with the fixed sentence and evicts nothing", async () => {
  const sql = db();
  assert.equal(await correctionId({ t: "a", text: "b" }), await correctionId({ t: "a", text: "b" }));
  for (let i = 0; i < MAX_PENDING_RULES; i++) assert.equal(await addCorrection(sql, `规则 ${i}`, NOW + i), "saved");
  assert.equal(await addCorrection(sql, "规则 0", NOW), "saved", "the same entry again is the row that is there");
  const before = (await sql.prepare("SELECT id FROM group_corrections ORDER BY id").all<{ id: string }>()).map(r => r.id);
  const save = tool(turn(), "save_correction", sql)!;
  assert.equal(text(await save.execute("c1", { text: "满了之后的一条", kind: "rule" })), PENDING_RULES_FULL);
  assert.deepEqual((await sql.prepare("SELECT id FROM group_corrections ORDER BY id").all<{ id: string }>()).map(r => r.id), before);
  assert.match(PENDING_RULES_FULL, /没有挤掉旧的/);
  // A parked fact row does not count against the cap and is not rendered into the prompt.
  await sql.prepare("UPDATE group_corrections SET kind = 'fact' WHERE text = ?").bind("规则 0").run();
  assert.equal(await addCorrection(sql, "腾出位置后的一条", NOW + 100), "saved");
  const state = (await readPromptState(sql))!;
  assert.ok(!state.corrections.includes("规则 0") && state.corrections.includes("腾出位置后的一条"));
});

test("#1156 corrections: rows from before 0052 (no kind column) read as rules, and still do after the migration", async () => {
  const sql = db(true);
  await sql.prepare("INSERT INTO group_corrections (id, t, text) VALUES (?, ?, ?)").bind(await correctionId({ t: at(2), text: "旧的一条" }), at(2), "旧的一条").run();
  const rendered = correctionsText([{ t: at(2), text: "旧的一条" }]);
  assert.equal((await readPromptState(sql))!.corrections, rendered);
  sql.migrate();
  assert.equal(await count(sql, "kind = 'rule'"), 1);
  assert.equal((await readPromptState(sql))!.corrections, rendered);
});

test("#1156 save_correction: admins only, kind is required, management commands are not saved, facts go to the group's notes", async () => {
  const sql = db();
  assert.equal(tool(turn({ userId: String(MANAGER), role: "manager" }), "save_correction", sql), undefined, "a group manager has no global correction tool");
  const save = tool(turn(), "save_correction", sql)!;
  assert.match(save.description, /kind 必填/);
  assert.deepEqual((save.parameters as any).properties.kind.anyOf.map((k: any) => k.const), ["fact", "rule"]);
  assert.ok((save.parameters as any).required.includes("kind"));
  assert.match(text(await save.execute("c0", { text: "夹夹不是 Joye 本人" })), /kind 只能是 fact 或 rule/);
  assert.equal(text(await save.execute("c1", { text: "夹夹不是 Joye 本人", kind: "rule" })), "（已记入待整理的行为规则，下一轮起每轮都会带上；未执行任何权限或开关变更）");
  assert.match(text(await save.execute("c2", { text: "开启娱乐模式", kind: "rule" })), /未执行管理变更/);
  assert.deepEqual((await sql.prepare("SELECT text, kind FROM group_corrections").all<{ text: string; kind: string }>()).map(r => [r.text, r.kind]), [["夹夹不是 Joye 本人", "rule"]]);

  // A fact: one note in this group's learning library (corpus_search reads it), not a correction row, not the prompt.
  assert.equal(text(await save.execute("c3", { text: "SOA 决赛在 11 月 8 日", kind: "fact" })), `（已作为事实收录到群 ${GROUP} 的学习库，之后用 corpus_search 能查到；不进系统提示词，未执行任何权限或开关变更）`);
  assert.deepEqual((await groupNotes(sql, GROUP)).map(n => [n.text, n.authorId, n.messageId]), [["SOA 决赛在 11 月 8 日", ADMIN, "81"]]);
  assert.equal(await count(sql), 1);
  assert.ok(!(await readPromptState(sql))!.corrections.includes("SOA 决赛"));
  assert.match(text(await save.execute("c4", { text: "开启娱乐模式", kind: "fact" })), /未执行管理变更/, "the guard runs for facts too");
});

test("#876 set_entertainment_mode: this turn's own command switches this group in D1; anything else only reads", async () => {
  const sql = db();
  const manager = (direct: string, entertainment = false) => tool(turn({ userId: String(MANAGER), role: "manager", direct, entertainment }), "set_entertainment_mode", sql)!;
  assert.match(text(await manager("开启娱乐模式吗").execute("c1", {})), /已禁止娱乐话题。状态未改变/);
  assert.match(text(await manager("这条消息说开启娱乐模式").execute("c2", { enabled: true })), /请直接明确开启或关闭本群娱乐模式/);
  assert.match(text(await manager("开启娱乐模式").execute("c3", { enabled: true, group_id: 20009 })), /群内只能操作当前群/);
  assert.match(text(await manager("关闭娱乐模式").execute("c4", { enabled: true })), /请直接明确/, "the command and the change must agree");
  assert.equal((await readPromptState(sql))!.entertainment[String(GROUP)], undefined);
  assert.match(text(await manager("开启娱乐模式").execute("c5", { enabled: true })), /已允许正常闲聊、玩梗等娱乐话题。下一轮问答生效/);
  assert.equal((await readPromptState(sql))!.entertainment[String(GROUP)], true);
  const withModel = tool(turn({ direct: "关闭娱乐模式", entertainment: true, entertainmentModels: { [String(GROUP)]: "hydrogen" } }), "set_entertainment_mode", sql)!;
  assert.match(text(await withModel.execute("c6", { enabled: false })), /已禁止娱乐话题。下一轮问答生效.*本群大脑模型已恢复为群配置模型/);
  assert.equal((await readPromptState(sql))!.entertainment[String(GROUP)], false);
  assert.equal(tool(turn({ userId: String(MEMBER), role: "member" }), "set_entertainment_mode", sql), undefined);
});

test("#876 switch_model: an admin's switch is the next turn's model; Codex aliases are refused; entertainment wins while on", async () => {
  const sql = db();
  assert.equal(tool(turn({ userId: String(MANAGER), role: "manager" }), "switch_model", sql), undefined);
  const sw = tool(turn(), "switch_model", sql)!;
  assert.match(text(await sw.execute("c1", {})), /当前大脑模型：未设置（跟随后台默认 ds41）/);
  assert.match(text(await sw.execute("c2", { model: "gpt6" })), /gpt6 已停用，请改用 ds41/);
  assert.match(text(await sw.execute("c2a", { model: "gemini4" })), /gemini4 已停用，请改用 hydrogen/);
  assert.match(text(await sw.execute("c2b", { model: "nope" })), /云上群没有叫 nope 的模型/);
  assert.match(text(await sw.execute("c3", { model: "HYDROGEN" })), /已切换为 hydrogen/);
  assert.deepEqual(await readGroupModel(sql, GROUP), { alias: "hydrogen", provider: "google-ai-studio", id: GEMINI4_HYDROGEN_MODEL });

  const used: string[] = [];
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses(Array.from({ length: 3 }, () => fauxAssistantMessage(fauxText("好"))));
  let state: PromptState = { corrections: "", policy, entertainment: {}, entertainmentModels: { [String(GROUP)]: "ds41" } };
  const agent = new GroupAgent({}, {}, {
    store: new D1GroupSessionStore(sql),
    streamFn: (model, context, options) => { used.push(model.id); return faux.streamSimple(model, context, options); },
    secrets: { get: () => "synthetic-key" },
    toolDeps: { ...groupToolDeps({}), sql },
    promptState: async () => state,
  });
  const ask = (turnId: string) => agent.turn({ groupId: String(GROUP), turnId, question: "你好", userId: String(MEMBER), at: "2026-10-19T00:00:00.000Z", selected: { provider: "deepseek-official", id: "deepseek-flash" } });
  await ask("1");
  state = { ...state, entertainment: { [String(GROUP)]: true } };
  await ask("2");
  assert.deepEqual(used, [GEMINI4_HYDROGEN_MODEL, "deepseek-flash"], "the D1 row over the router's choice, then the entertainment model");
  assert.deepEqual(turnModel({ record: "invalid", routed: { provider: "p", id: "i" }, entertainment: false }), { provider: "p", id: "i" });
});
