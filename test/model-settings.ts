// #960: one default model per environment, in D1, chosen on the admin page. The cloud group Worker's turns and jobs
// read it, the bot follows the copy its dashboard process pulls down, a group's own row and entertainment still win.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createFauxCore, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";

const MODEL_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "qqbot-model-settings-"));
process.env.QQBOT_MODEL_DIR = MODEL_DIR;

const { nodeSql } = await import("../src/db/sql.js");
const { fakeD1 } = await import("./fake-d1.js");
const settings = await import("../src/model-settings.js");
const { DEFAULT_MODEL_SETTING, classifierModels, effectiveModelSetting, modelChoices, readModelAudit, readModelSetting, settingModels, storedModelSetting, validModelSetting, writeModelSetting } = settings;
const { GROUP_API_MODELS, planGroupModels } = await import("../src/group-agent/catalog.js");
const { modelAvailability } = await import("../src/group-agent/model-availability.js");
const { REVIEWED, backupChain, reviewedChain, webModelRoute } = await import("../src/backup-model.js");
const groupWorker = (await import("../src/group-agent/worker.js")).default;
const { readGroupModel, turnModel, writeGroupModel } = await import("../src/group-agent/group-settings.js");
const { GroupAgent } = await import("../src/group-agent/object.js");
const { D1GroupSessionStore } = await import("../src/group-agent/session-store.js");
const { groupToolDeps } = await import("../src/group-agent/host-tools.js");
const { createAdminTools } = await import("../src/group-agent/admin-tools.js");
const { reviewModel } = await import("../src/group-agent/review-job.js");
const { GROUP_AGENT_DEFAULT, MODEL_ALIASES, RETIRED_ALIASES, modelFromGroupRecord } = await import("../src/model-aliases.js");
const { routeMode, groupFor } = await import("../gateway/worker/route-table.js");
const worker = (await import("../gateway/worker/index.js")).default;
type SqlDb = import("../src/db/sql.js").SqlDb;
type PromptState = import("../src/group-agent/prompt.js").PromptState;

const GROUP = 20002, ADMIN = 10001, MEMBER = 40004;
const NOW = Date.parse("2026-10-19T02:00:00.000Z");
const policy = { admins: [ADMIN], groups: [GROUP], groupAdmins: {} };

function raw(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  for (const f of fs.readdirSync("gateway/migrations").filter(f => f.endsWith(".sql")).sort()) db.exec(fs.readFileSync(path.join("gateway/migrations", f), "utf8"));
  return db;
}
const db = (): SqlDb => nodeSql(raw());

test("#960/#988 choices: the primary is any model the cloud can call, the backup only official DeepSeek", () => {
  const choices = modelChoices();
  assert.deepEqual(choices.primary.map(m => m.alias), ["ds41", "hydrogen"]);
  assert.deepEqual(choices.backup.map(m => m.alias), ["ds41"]);
  assert.deepEqual(DEFAULT_MODEL_SETTING, { primary: "ds41", backup: [] }, "official DeepSeek is the default");
  assert.deepEqual(settingModels(DEFAULT_MODEL_SETTING).primary, { provider: "deepseek-official", id: "deepseek-flash" });
});

test("#960 validation: unknown, Codex, unreviewed backups, duplicates and the primary repeated are refused, never repaired", () => {
  assert.deepEqual(validModelSetting({ primary: "HYDROGEN", backup: [" ds41 "] }), { primary: "hydrogen", backup: ["ds41"] });
  assert.deepEqual(validModelSetting({ primary: "ds41", backup: [] }), { primary: "ds41", backup: [] });
  for (const bad of [
    null, "ds41", {}, { primary: "nope", backup: [] }, { primary: "gpt6", backup: [] }, { primary: "sonnet55", backup: [] },
    { primary: "gemini4", backup: [] },
    { primary: "ds41", backup: ["hydrogen"] }, { primary: "ds41", backup: ["ds41"] }, { primary: "hydrogen", backup: ["ds41", "ds41"] },
    { primary: "ds41" }, { primary: "ds41", backup: "ds41" }, { primary: "hydrogen", backup: ["ds41", "ds41", "ds41", "ds41"] },
  ]) assert.equal(validModelSetting(bad), undefined, JSON.stringify(bad));
});

test("#988 Command Code is gone: a new ds is refused on save; a stored ds reads as ds41, deduplicated", () => {
  for (const bad of [{ primary: "ds", backup: [] }, { primary: "hydrogen", backup: ["ds"] }, { primary: "ds41", backup: ["ds"] }, { primary: "gemini4", backup: ["ds41"] }]) {
    assert.equal(validModelSetting(bad), undefined, `save refuses ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(storedModelSetting({ primary: "ds", backup: [] }), { primary: "ds41", backup: [] });
  assert.deepEqual(storedModelSetting({ primary: "ds", backup: ["ds41"] }), { primary: "ds41", backup: [] }, "a backup equal to the new primary goes");
  assert.deepEqual(storedModelSetting({ primary: "hydrogen", backup: ["ds", "ds41"] }), { primary: "hydrogen", backup: ["ds41"] }, "the two DeepSeek tiers become one");
  assert.deepEqual(storedModelSetting({ primary: "HYDROGEN", backup: [" DS "] }), { primary: "hydrogen", backup: ["ds41"] });
  assert.deepEqual(storedModelSetting({ primary: "gemini4", backup: ["ds", "ds41"] }), { primary: "hydrogen", backup: ["ds41"] }, "retired gemini4 reads as hydrogen");
  assert.deepEqual(storedModelSetting({ primary: "GEMINI4", backup: [" DS "] }), { primary: "hydrogen", backup: ["ds41"] });
  assert.equal(storedModelSetting({ primary: "gpt6", backup: [] })?.primary, "ds41", "retired Codex aliases read as ds41");
  assert.equal(storedModelSetting({ primary: "sonnet55", backup: [] }), undefined, "anything else that is invalid stays invalid");
  assert.equal(storedModelSetting({ primary: "ds41", backup: "ds" }), undefined);
  assert.deepEqual(RETIRED_ALIASES, {
    ds: "ds41",
    gpt6: "ds41",
    gpt6a: "ds41",
    gpt6p: "ds41",
    gpt61s: "ds41",
    luna: "ds41",
    "ag-carbon": "hydrogen",
    "ag-argon": "hydrogen",
    "ag-hydrogen": "hydrogen",
    gemini4: "hydrogen",
  });
  assert.equal(MODEL_ALIASES.some(m => m.alias === "ds" || m.provider === "cmd-code"), false, "no alias reaches Command Code");
  assert.equal(MODEL_ALIASES.some(m => m.provider.startsWith("openai-codex")), false, "no alias reaches personal Codex subscriptions");
  assert.equal(MODEL_ALIASES.some(m => m.alias.startsWith("ag-") || m.provider === "magpie-gateway"), false, "no alias reaches Magpie");
  assert.equal(MODEL_ALIASES.some(m => m.alias === "gemini4" || m.provider === "vercel-gateway"), false, "no alias reaches Vercel AI Gateway");
  assert.deepEqual(modelFromGroupRecord({ alias: "ds" }), { provider: "deepseek-official", id: "deepseek-flash", alias: "ds41", source: "group" }, "an old group file follows official DeepSeek");
  assert.deepEqual(modelFromGroupRecord({ alias: "gemini4" }), { provider: "google-ai-studio", id: "gemini-4-hydrogen", alias: "hydrogen", source: "group" }, "an old gemini4 group file falls back to hydrogen");
  assert.deepEqual(modelFromGroupRecord({ alias: "nope" }), { source: "invalid", alias: "nope" });
});

test("#988 no backup chain can contain Command Code", () => {
  assert.deepEqual(REVIEWED, [{ provider: "deepseek-official", id: "deepseek-flash" }]);
  assert.throws(() => reviewedChain([{ provider: "cmd-code", id: "deepseek/deepseek-v4.1-flash" }]), /Unverified/);
  assert.deepEqual(backupChain({}), [{ provider: "deepseek-official", id: "deepseek-flash" }]);
  assert.throws(() => backupChain({ brain: { backup: [{ provider: "cmd-code", id: "deepseek/deepseek-v4.1-flash" }, { provider: "deepseek-official", id: "deepseek-flash" }] } }), /Unverified/, "an old config disables the chain instead of keeping Command Code");
  assert.equal(GROUP_API_MODELS.some(m => m.provider === "cmd-code"), false);
  const plan = planGroupModels({ selected: { provider: "google-ai-studio", id: "gemini-4-hydrogen" }, backup: [{ provider: "cmd-code", id: "deepseek/deepseek-v4.1-flash" }], text: "x", images: 0 });
  assert.deepEqual(plan.attempts.map(m => m.provider), ["google-ai-studio"]);
  assert.deepEqual(plan.skipped, [{ provider: "", id: "", reason: "backup_unverified" }]);
  for (const setting of [DEFAULT_MODEL_SETTING, { primary: "hydrogen", backup: ["ds41"] }, storedModelSetting({ primary: "ds", backup: ["ds41"] })!]) {
    const { primary, backup } = settingModels(setting);
    assert.equal([primary, ...backup].some(m => m.provider === "cmd-code"), false, JSON.stringify(setting));
  }
  const configPath = fs.existsSync("config.json") ? "config.json" : "config.example.json";
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.deepEqual(backupChain(config), [{ provider: "deepseek-official", id: "deepseek-flash" }], "the committed brain.backup");
  const officialWeb = { provider: "deepseek-official", id: "deepseek-flash" };
  assert.deepEqual(webModelRoute({ web: { model: officialWeb } }), { primary: officialWeb, backup: [] }, "the web chain");
  assert.throws(() => webModelRoute({ web: { model: { provider: "cmd-code", id: "deepseek/deepseek-v4.1-flash" } } }), /Unverified web model/);
  assert.throws(() => webModelRoute({ web: { model: officialWeb, backup: [officialWeb] } }), /Unverified web model/, "a backup equal to the primary");
});

test("#960 D1: no row is the default; a save is audited with who, when, before and after", async () => {
  const sql = db();
  assert.deepEqual(await readModelSetting(sql), { setting: { primary: "ds41", backup: [] }, updatedAt: null, updatedBy: null, source: "default" });
  const first = await writeModelSetting(sql, { primary: "hydrogen", backup: ["ds41"] }, "password", NOW);
  assert.deepEqual(first.before, { primary: "ds41", backup: [] });
  await writeModelSetting(sql, { primary: "ds41", backup: [] }, "access:admin@example.org", NOW + 1000);
  assert.deepEqual(await readModelSetting(sql), { setting: { primary: "ds41", backup: [] }, updatedAt: new Date(NOW + 1000).toISOString(), updatedBy: "access:admin@example.org", source: "row" });
  assert.deepEqual(await readModelAudit(sql), [
    { at: new Date(NOW + 1000).toISOString(), actor: "access:admin@example.org", before: { primary: "hydrogen", backup: ["ds41"] }, after: { primary: "ds41", backup: [] } },
    { at: new Date(NOW).toISOString(), actor: "password", before: { primary: "ds41", backup: [] }, after: { primary: "hydrogen", backup: ["ds41"] } },
  ]);
});

test("#988 D1: a row saved with retired ds or gemini4 reads as its replacement, and the next save's audit shows it so", async () => {
  const database = raw();
  const sql = nodeSql(database);
  const at = new Date(NOW).toISOString();
  database.prepare("INSERT INTO kv_state VALUES ('model_settings', 'default', ?, ?)").run(
    JSON.stringify({ primary_alias: "gemini4", backup: ["ds", "ds41"], updated_at: at, updated_by: "password" }),
    at,
  );
  assert.deepEqual((await readModelSetting(sql) as any).setting, { primary: "hydrogen", backup: ["ds41"] });
  database.prepare("UPDATE kv_state SET value = ? WHERE namespace = 'model_settings' AND key = 'default'").run(
    JSON.stringify({ primary_alias: "ds", backup: ["ds41"], updated_at: at, updated_by: "password" }),
  );
  assert.deepEqual(await effectiveModelSetting(sql), { primary: "ds41", backup: [] });
  const saved = await writeModelSetting(sql, { primary: "hydrogen", backup: ["ds41"] }, "password", NOW + 1);
  assert.deepEqual(saved.before, { primary: "ds41", backup: [] });
  database.prepare("INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('group_models', ?, 'ds', ?)").run(String(GROUP), new Date(NOW).toISOString());
  assert.deepEqual(await readGroupModel(sql, GROUP), { alias: "ds41", provider: "deepseek-official", id: "deepseek-flash" }, "a group row with ds");
  assert.deepEqual((await settings.listGroupChoices(sql)).map(g => [g.group, g.alias]), [[String(GROUP), "ds41"]], "the page shows the group on ds41");
  database.prepare("UPDATE kv_state SET value = 'gemini4' WHERE namespace = 'group_models' AND key = ?").run(String(GROUP));
  assert.deepEqual(await readGroupModel(sql, GROUP), { alias: "hydrogen", provider: "google-ai-studio", id: "gemini-4-hydrogen" }, "a group row with retired gemini4");
  assert.deepEqual((await settings.listGroupChoices(sql)).map(g => [g.group, g.alias]), [[String(GROUP), "hydrogen"]], "the page shows the retired gemini4 group on hydrogen");
});

test("#960 D1: a stored value that fails validation is 'invalid'; callers run on the default and say so", async () => {
  const database = raw();
  const sql = nodeSql(database);
  const at = new Date(NOW).toISOString();
  database.prepare("INSERT INTO kv_state VALUES ('model_settings', 'default', ?, ?)").run(
    JSON.stringify({ primary_alias: "sonnet55", backup: [], updated_at: at, updated_by: "x" }),
    at,
  );
  assert.equal(await readModelSetting(sql), "invalid");
  const logs: string[] = [];
  assert.deepEqual(await effectiveModelSetting(sql, e => logs.push(e)), { primary: "ds41", backup: [] });
  assert.deepEqual(await effectiveModelSetting(nodeSql(new DatabaseSync(":memory:")), e => logs.push(e)), { primary: "ds41", backup: [] }, "no table yet");
  assert.deepEqual(logs, ["model_setting_invalid", "model_setting_unreadable"]);
});

test("#960 topic classification follows the setting but stays on DeepSeek V4.1 Flash (official DeepSeek since #988)", () => {
  const official = { provider: "deepseek-official", id: "deepseek-flash" };
  assert.deepEqual(classifierModels({ primary: "ds41", backup: [] }), { primary: official, backup: [] });
  assert.deepEqual(classifierModels({ primary: "hydrogen", backup: ["ds41"] }), { primary: official, backup: [] }, "Gemini is skipped");
  assert.deepEqual(classifierModels({ primary: "hydrogen", backup: [] }), { primary: official, backup: [] });
});

test("#960 plan: no selection is official DeepSeek; an empty backup list is no backup, not an unverified one", () => {
  const unset = planGroupModels({ text: "x", images: 0 });
  assert.deepEqual(unset.attempts.map(m => m.provider), ["deepseek-official"], "the default chain behind it is official DeepSeek only");
  const none = planGroupModels({ selected: { provider: "google-ai-studio", id: "gemini-4-hydrogen" }, backup: [], text: "x", images: 0 });
  assert.deepEqual(none.attempts.map(m => m.provider), ["google-ai-studio"]);
  assert.deepEqual(none.skipped, []);
  assert.deepEqual(GROUP_AGENT_DEFAULT, { provider: "deepseek-official", id: "deepseek-flash" }, "the router's unset model too");
  assert.equal(modelFromGroupRecord(null).alias, "ds41");
  assert.deepEqual(turnModel({ record: undefined, routed: { provider: "p", id: "r" }, defaultModel: { provider: "d", id: "m" }, entertainment: false }), { provider: "d", id: "m" });
});

function groupAgent(sql: SqlDb, used: string[], state: () => PromptState, env: Record<string, unknown> = {}, options: { secrets?: { get(name: string): string | undefined }; log?: (event: string, data: Record<string, unknown>) => void; seen?: { url: string; auth: string | null }[] } = {}) {
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  return {
    faux,
    agent: new GroupAgent({}, env as any, {
      store: new D1GroupSessionStore(sql),
      streamFn: (model, context, options2) => {
        used.push(`${model.provider}/${model.id}`);
        options.seen?.push({ url: model.baseUrl, auth: new Headers((options2 as any)?.headers ?? {}).get("cf-aig-authorization") });
        return faux.streamSimple(model, context, options2);
      },
      secrets: options.secrets ?? { get: () => "synthetic-key" },
      ...(options.log ? { log: options.log } : {}),
      toolDeps: { ...groupToolDeps({}), sql },
      promptState: async () => state(),
    }),
  };
}

test("#960 group turns: no group row follows the setting (primary and backup chain); a group row and entertainment still win", async () => {
  const sql = db();
  const used: string[] = [];
  let state: PromptState = { corrections: "", policy, entertainment: {}, entertainmentModels: { [String(GROUP)]: "hydrogen" } };
  const { agent, faux } = groupAgent(sql, used, () => state);
  const ask = (turnId: string) => agent.turn({ groupId: String(GROUP), turnId, question: "你好", userId: String(MEMBER), at: "2026-10-19T00:00:00.000Z", selected: { provider: "google-ai-studio", id: "gemini-4-hydrogen" } });

  faux.setResponses([fauxAssistantMessage(fauxText("好"))]);
  await ask("1");
  assert.deepEqual(used.splice(0), ["deepseek-official/deepseek-flash"], "no row: the default setting, not the router's selection");

  await writeModelSetting(sql, { primary: "hydrogen", backup: ["ds41"] }, "password", NOW);
  faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" }), fauxAssistantMessage(fauxText("好"))]);
  const backed = await ask("2");
  assert.deepEqual(used.splice(0), ["google-ai-studio/gemini-4-hydrogen", "deepseek-official/deepseek-flash"], "saved: the next turn takes it, backup chain included");
  assert.equal(backed.fallback, true);

  await writeGroupModel(sql, GROUP, "ds41", NOW);
  faux.setResponses([fauxAssistantMessage(fauxText("好"))]);
  await ask("3");
  assert.deepEqual(used.splice(0), ["deepseek-official/deepseek-flash"], "the group's own row");

  await sql.prepare("DELETE FROM kv_state WHERE namespace = 'group_models'").run();
  await writeModelSetting(sql, { primary: "ds41", backup: [] }, "password", NOW);
  state = { ...state, entertainment: { [String(GROUP)]: true } };
  faux.setResponses([fauxAssistantMessage(fauxText("好"))]);
  await ask("4");
  assert.deepEqual(used.splice(0), ["google-ai-studio/gemini-4-hydrogen"], "the entertainment model");

  state = { ...state, entertainmentModels: { [String(GROUP)]: "ds" } };
  await writeModelSetting(sql, { primary: "hydrogen", backup: [] }, "password", NOW);
  faux.setResponses([fauxAssistantMessage(fauxText("好"))]);
  await ask("5");
  assert.deepEqual(used.splice(0), ["deepseek-official/deepseek-flash"], "#988: an entertainment model still named ds is official DeepSeek");

  state = { ...state, entertainmentModels: { [String(GROUP)]: "gemini4" } };
  await writeModelSetting(sql, { primary: "ds41", backup: [] }, "password", NOW);
  faux.setResponses([fauxAssistantMessage(fauxText("好"))]);
  await ask("6");
  assert.deepEqual(used.splice(0), ["google-ai-studio/gemini-4-hydrogen"], "an entertainment model still named gemini4 falls back to hydrogen");
});

const GATEWAY_ON = { MODEL_VIA_AI_GATEWAY: "true", CF_AIG_TOKEN: "synthetic-aig-token", CF_AIG_ACCOUNT_ID: "acct", CF_AIG_GATEWAY_ID: "gw" };

test("#988 availability: through the gateway BYOK models count without a secret, Google AI Studio still needs GEMINI_API_KEY; direct, every model needs its secret", () => {
  const of = (env: Record<string, string>) => modelAvailability(env).map(a => [a.provider, a.available, a.via ?? a.reason]);
  const geminiOff = ["google-ai-studio", false, "missing_secret"];
  assert.deepEqual(of({}), [["deepseek-official", false, "missing_secret"], geminiOff]);
  assert.deepEqual(of({ DEEPSEEK_API_KEY: "k" }), [["deepseek-official", true, "secret"], geminiOff]);
  assert.deepEqual(of({ DEEPSEEK_API_KEY: "k", GEMINI_API_KEY: "k" }), [["deepseek-official", true, "secret"], ["google-ai-studio", true, "secret"]]);
  assert.deepEqual(of(GATEWAY_ON), [["deepseek-official", true, "gateway"], geminiOff], "BYOK needs no secret; the Gemini key travels on the request");
  assert.deepEqual(of({ ...GATEWAY_ON, GEMINI_API_KEY: "k" }), [["deepseek-official", true, "gateway"], ["google-ai-studio", true, "gateway"]]);
  assert.deepEqual(of({ ...GATEWAY_ON, CF_AIG_TOKEN: "" }), [["deepseek-official", false, "missing_secret"], geminiOff], "switch on without a token is direct");
  assert.deepEqual(of({ ...GATEWAY_ON, MODEL_VIA_AI_GATEWAY: "false", GEMINI_API_KEY: "k" }), [["deepseek-official", false, "missing_secret"], ["google-ai-studio", true, "secret"]]);
  assert.equal(JSON.stringify(modelAvailability({ ...GATEWAY_ON, DEEPSEEK_API_KEY: "secret-value" })).includes("secret-value"), false, "no value leaves");
  assert.equal(JSON.stringify(modelAvailability(GATEWAY_ON)).includes("synthetic-aig-token"), false);
});

test("#988 group Worker: Gemini without its secret logs it and moves to the configured backup only; with it Gemini answers", async () => {
  const sql = db();
  await writeModelSetting(sql, { primary: "hydrogen", backup: ["ds41"] }, "password", NOW);
  const state = (): PromptState => ({ corrections: "", policy, entertainment: {} });
  const used: string[] = [];
  const logs: [string, Record<string, unknown>][] = [];
  const noKey = groupAgent(sql, used, state, {}, { secrets: { get: (name: string) => name === "DEEPSEEK_API_KEY" ? "k" : undefined }, log: (e, d) => logs.push([e, d]) });
  noKey.faux.setResponses([fauxAssistantMessage(fauxText("好"))]);
  const result = await noKey.agent.turn({ groupId: String(GROUP), turnId: "g1", question: "你好", userId: String(MEMBER), at: "2026-10-19T00:00:00.000Z" });
  assert.deepEqual(used.splice(0), ["deepseek-official/deepseek-flash"], "Gemini is not called; the backup answers");
  assert.equal(result.fallback, true);
  assert.deepEqual(result.attempts.map((a: any) => [a.provider, a.called, a.failure]), [["google-ai-studio", false, "authentication"], ["deepseek-official", true, undefined]]);
  const line = logs.find(([e]) => e === "group_model_unavailable");
  assert.deepEqual(line?.[1], { provider: "google-ai-studio", model: "gemini-4-hydrogen", reason: "missing_secret", secret: "GEMINI_API_KEY", tier: "primary", next: "deepseek-official/deepseek-flash" });

  await writeModelSetting(sql, { primary: "hydrogen", backup: [] }, "password", NOW);
  const alone = groupAgent(sql, used, state, {}, { secrets: { get: (name: string) => name === "DEEPSEEK_API_KEY" ? "k" : undefined } });
  const none = await alone.agent.turn({ groupId: String(GROUP), turnId: "g2", question: "你好", userId: String(MEMBER), at: "2026-10-19T00:00:00.000Z" });
  assert.deepEqual(used.splice(0), [], "no backup configured: nothing else is tried");
  assert.equal(none.failure, "authentication");

  const keyed = groupAgent(sql, used, state, {}, { secrets: { get: () => "k" } });
  keyed.faux.setResponses([fauxAssistantMessage(fauxText("好"))]);
  await keyed.agent.turn({ groupId: String(GROUP), turnId: "g3", question: "你好", userId: String(MEMBER), at: "2026-10-19T00:00:00.000Z" });
  assert.deepEqual(used.splice(0), ["google-ai-studio/gemini-4-hydrogen"], "with the key Gemini is the primary");
});

test("#988 group Worker through the AI Gateway: DeepSeek goes to deepseek with no provider secret", async () => {
  const sql = db();
  await writeModelSetting(sql, { primary: "ds41", backup: [] }, "password", NOW);
  const used: string[] = [];
  const seen: { url: string; auth: string | null }[] = [];
  const { agent, faux } = groupAgent(sql, used, () => ({ corrections: "", policy, entertainment: {} }), GATEWAY_ON, { secrets: { get: () => undefined }, seen });
  faux.setResponses([fauxAssistantMessage(fauxText("好"))]);
  await agent.turn({ groupId: String(GROUP), turnId: "w1", question: "你好", userId: String(MEMBER), at: "2026-10-19T00:00:00.000Z" });
  assert.deepEqual(used, ["deepseek-official/deepseek-flash"]);
  assert.deepEqual(seen, [{ url: "https://gateway.ai.cloudflare.com/v1/acct/gw/deepseek", auth: "Bearer synthetic-aig-token" }]);
});

test("#960 switch_model without a group row names the setting's model", async () => {
  const sql = db();
  await writeModelSetting(sql, { primary: "hydrogen", backup: [] }, "password", NOW);
  const sw = createAdminTools({ groupId: String(GROUP), userId: String(ADMIN), turnId: "81", role: "admin", direct: "", policy }, { sql, now: () => NOW }).find(t => t.name === "switch_model")!;
  const out = await sw.execute("c1", {});
  assert.match(out.content.map(b => (b as { text?: string }).text ?? "").join(""), /当前大脑模型：未设置（跟随后台默认 hydrogen）/);
});

test("#988 switch_model in a cloud group: retired aliases are rejected, a model this Worker cannot call is refused, the list shows what it can", async () => {
  const sql = db();
  const availability = () => modelAvailability({ DEEPSEEK_API_KEY: "k" });
  const sw = createAdminTools({ groupId: String(GROUP), userId: String(ADMIN), turnId: "82", role: "admin", direct: "", policy }, { sql, now: () => NOW, availability }).find(t => t.name === "switch_model")!;
  const say = async (params: Record<string, unknown>) => (await sw.execute("c", params)).content.map(b => (b as { text?: string }).text ?? "").join("");
  assert.match(await say({ model: "ds" }), /ds 已停用，请改用 ds41/);
  assert.match(await say({ model: "gemini4" }), /gemini4 已停用，请改用 hydrogen/);
  assert.match(await say({ model: "hydrogen" }), /hydrogen 在这个环境调不了，群 Worker 缺 GEMINI_API_KEY，未修改。可用：ds41）/);
  assert.match(await say({ model: "ag-hydrogen" }), /ag-hydrogen 已停用，请改用 hydrogen/);
  assert.equal(await readGroupModel(sql, GROUP), undefined, "nothing written");
  assert.match(await say({}), /可选：ds41$/);
  assert.match(await say({ model: "ds41" }), /已切换为 ds41/);
});

test("#960 jobs: review calls follow the setting; the classifier takes its DeepSeek part and refuses any other answerer", async () => {
  const database = raw();
  const env = { DB: fakeD1(database), DEEPSEEK_API_KEY: "k", GEMINI_API_KEY: "k" } as any;
  const used: string[] = [];
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  const stream = ((model: any, context: any, options: any) => { used.push(model.provider); return faux.streamSimple(model, context, options); }) as any;
  faux.setResponses([fauxAssistantMessage(fauxText("ok"))]);
  const plain = reviewModel(env, undefined, undefined, stream);
  assert.equal(await plain.generate("s", "u", 60_000), "ok");
  assert.deepEqual([used.splice(0), plain.model.provider], [["deepseek-official"], "deepseek-official"], "no row: the default");

  await writeModelSetting(nodeSql(database), { primary: "hydrogen", backup: ["ds41"] }, "password", NOW);
  faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" }), fauxAssistantMessage(fauxText("ok"))]);
  await reviewModel(env, undefined, undefined, stream).generate("s", "u", 60_000);
  assert.deepEqual(used.splice(0), ["google-ai-studio", "deepseek-official"]);

  faux.setResponses([fauxAssistantMessage(fauxText("ok"))]);
  const classifier = reviewModel(env, undefined, { classifier: true }, stream);
  assert.equal(await classifier.generate("s", "u", 60_000), "ok");
  assert.deepEqual(used.splice(0), ["deepseek-official"], "Gemini is not a classifier");
});

// ---------------------------------------------------------------- the admin page's endpoint

const HOST = "site.example";
/** `group` is the group Worker's env behind the GROUP_JOBS binding (#988); null leaves the binding out. */
async function adminEnv(extra: Record<string, unknown> = {}, group: Record<string, string> | null = { DEEPSEEK_API_KEY: "k", GEMINI_API_KEY: "k" }) {
  const database = raw();
  const token = "c".repeat(64);
  database.prepare("INSERT INTO admin_sessions(token_hash, expires_at) VALUES (?, ?)").run(createHash("sha256").update(token).digest("hex"), "2099-01-01T00:00:00.000Z");
  database.prepare("INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('group_models', ?, 'hydrogen', ?)").run(String(GROUP), new Date(NOW).toISOString());
  const asked: string[] = [];
  const jobs = group ? { GROUP_JOBS: { fetch: async (request: Request) => { asked.push(new URL(request.url).pathname); return (groupWorker.fetch as any)(request, group); } } } : {};
  const env: Record<string, unknown> = { DB: fakeD1(database), ALLOWED_HOSTS: HOST, GATEWAY_KEY: "k", UPSTREAM_ORIGIN: "https://origin.example", EDGE_ROUTES: "admin-session,admin-models", AI_GATEWAY_BASE: "https://gateway.example/v1/acct/gw/deepseek", AI_GATEWAY_TOKEN: "t".repeat(20), WEB_AGENT_AT_EDGE: "1", ...jobs, ...extra };
  const call = (method: string, body?: unknown, headers: Record<string, string> = {}) => worker.fetch(new Request(`https://${HOST}/api/model-settings`, {
    method, headers: { origin: `https://${HOST}`, cookie: `qb_dash=${token}`, ...(body ? { "content-type": "application/json" } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }), env, { waitUntil() {} });
  return { database, env, call, asked };
}

test("#960 route table: admin-models is migrated to always route to the Worker", () => {
  assert.equal(groupFor("/api/model-settings")?.id, "admin-models");
  assert.equal(routeMode({}, "admin-models"), "worker");
  assert.equal(routeMode({ ROUTE_ADMIN_MODELS: "origin" }, "admin-models"), "worker");
});

test("#960 GET /api/model-settings: what each place runs, the choices and the audit, admins only", async () => {
  const { call, asked } = await adminEnv({}, { DEEPSEEK_API_KEY: "k" });
  const res = await call("GET");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json() as any;
  assert.deepEqual(body.setting, { primary: "ds41", backup: [] });
  assert.equal(body.source, "default");
  assert.equal(body.availability, "checked");
  assert.deepEqual(asked, ["/models/available"], "asked the group Worker through its binding");
  assert.deepEqual(body.choices.primary.map((m: any) => [m.alias, m.available]), [["ds41", true], ["hydrogen", false]]);
  assert.equal(body.choices.primary.find((m: any) => m.alias === "hydrogen").note, "群 Worker 缺 GEMINI_API_KEY，也没经 AI Gateway");
  assert.deepEqual(body.choices.backup.map((m: any) => m.alias), ["ds41"]);
  assert.deepEqual(body.surfaces.map((s: any) => s.key), ["group", "jobs", "topics", "bot", "web"]);
  assert.deepEqual(body.surfaces.find((s: any) => s.key === "web"), { key: "web", label: "网页夹夹", follows: false, models: [{ alias: null, provider: "deepseek-official", id: "deepseek-chat", name: "DeepSeek 官方" }], note: "经 AI Gateway 的 DeepSeek 端点，只能用 DeepSeek 官方，不跟随这里的设置" });
  assert.deepEqual(body.groups, [{ groupId: String(GROUP), alias: "hydrogen", switchedAt: new Date(NOW).toISOString() }]);
  assert.deepEqual(body.audit, []);
  assert.equal(JSON.stringify(body).includes("gateway.example"), false, "the gateway address is not shown");
  assert.equal(JSON.stringify(body).toLowerCase().includes("command"), false, "#988: no Command Code anywhere");
  assert.equal((await call("GET", undefined, { cookie: "" })).status, 401);
  assert.equal((await call("GET", undefined, { cookie: `qb_dash=${"d".repeat(64)}` })).status, 401);
});

test("#960 POST /api/model-settings: validated, CSRF-checked, saved with an audit row, answered with the new state", async () => {
  const { call, database } = await adminEnv();
  const bad = await call("POST", { primary: "gpt6", backup: [] });
  assert.equal(bad.status, 400);
  assert.equal((await call("POST", { primary: "ds41", backup: ["hydrogen"] })).status, 400);
  assert.equal((await call("POST", { primary: "ds", backup: [] })).status, 400, "#988: ds can no longer be saved");
  assert.equal((await call("POST", { primary: "gemini4", backup: [] })).status, 400, "retired gemini4 can no longer be saved");
  assert.equal((await call("POST", { primary: "hydrogen", backup: ["ds41"] }, { origin: "https://evil.example" })).status, 403);
  assert.equal(database.prepare("SELECT count(*) AS n FROM review_audit WHERE domain = 'model_settings'").get()!.n, 0, "nothing saved yet");
  const ok = await call("POST", { primary: "hydrogen", backup: ["ds41"] });
  assert.equal(ok.status, 200);
  const body = await ok.json() as any;
  assert.deepEqual(body.setting, { primary: "hydrogen", backup: ["ds41"] });
  assert.equal(body.source, "row");
  assert.equal(body.updatedBy, "password");
  assert.deepEqual(body.audit.map((a: any) => [a.actor, a.before, a.after]), [["password", { primary: "ds41", backup: [] }, { primary: "hydrogen", backup: ["ds41"] }]]);
  assert.deepEqual(body.surfaces.find((s: any) => s.key === "topics").models.map((m: any) => m.alias), ["ds41"]);
  assert.equal((await call("PUT", { primary: "ds41", backup: [] })).status, 405);
});

test("#988 Hydrogen without GEMINI_API_KEY on the group Worker: marked unavailable on the page, refused on save", async () => {
  const { call, database } = await adminEnv({}, { DEEPSEEK_API_KEY: "k" });
  const page = await (await call("GET")).json() as any;
  const gemini = page.choices.primary.find((m: any) => m.alias === "hydrogen");
  assert.deepEqual([gemini.available, gemini.note], [false, "群 Worker 缺 GEMINI_API_KEY，也没经 AI Gateway"]);
  assert.equal(page.choices.primary.find((m: any) => m.alias === "ds41").available, true);
  assert.deepEqual(page.surfaces.find((s: any) => s.key === "group").models.map((m: any) => [m.alias, m.available]), [["ds41", true]]);

  const refused = await call("POST", { primary: "hydrogen", backup: ["ds41"] });
  assert.equal(refused.status, 400);
  assert.deepEqual(await refused.json(), { error: "选的模型在这个环境调不了：群 Worker 缺它的凭据，见页面上的标注", code: "MODEL_UNAVAILABLE", unavailable: [{ alias: "hydrogen", note: "群 Worker 缺 GEMINI_API_KEY，也没经 AI Gateway" }] });
  const perGroup = await call("POST", { group: String(GROUP), alias: "hydrogen" });
  assert.equal(perGroup.status, 400, "a group cannot be put on it either");
  assert.equal(database.prepare("SELECT count(*) AS n FROM review_audit WHERE domain = 'model_settings'").get()!.n, 0, "nothing saved");
  assert.equal((await call("POST", { group: String(GROUP), alias: "default" })).status, 200, "sending a group back to the default needs no model check");
  assert.equal((await call("POST", { primary: "ds41", backup: [] })).status, 200);
});

test("#988 through the AI Gateway the group Worker needs no provider secret, except GEMINI_API_KEY for Hydrogen", async () => {
  const { call } = await adminEnv({}, { MODEL_VIA_AI_GATEWAY: "true", CF_AIG_TOKEN: "synthetic-aig-token", CF_AIG_ACCOUNT_ID: "acct", CF_AIG_GATEWAY_ID: "gw" });
  const page = await (await call("GET")).json() as any;
  assert.deepEqual(page.choices.primary.map((m: any) => [m.alias, m.available]), [["ds41", true], ["hydrogen", false]]);
  assert.equal(page.choices.primary.find((m: any) => m.alias === "hydrogen").note, "群 Worker 缺 GEMINI_API_KEY，也没经 AI Gateway");
  const ok = await call("POST", { primary: "ds41", backup: [] });
  assert.equal(ok.status, 200);
  assert.equal(JSON.stringify(await ok.json()).includes("synthetic-aig-token"), false);
  assert.equal((await call("POST", { group: String(GROUP), alias: "hydrogen" })).status, 400);

  const withKey = await adminEnv({}, { MODEL_VIA_AI_GATEWAY: "true", CF_AIG_TOKEN: "synthetic-aig-token", CF_AIG_ACCOUNT_ID: "acct", CF_AIG_GATEWAY_ID: "gw", GEMINI_API_KEY: "synthetic-gemini-key" });
  assert.equal((await withKey.call("POST", { primary: "hydrogen", backup: ["ds41"] })).status, 200);
  const saved = await withKey.call("POST", { group: String(GROUP), alias: "hydrogen" });
  assert.equal(saved.status, 200);
  assert.equal(JSON.stringify(await saved.json()).includes("synthetic-gemini-key"), false, "no value leaves");
});

test("Magpie & Vercel AI Gateway retired: stored ag-* and gemini4 read as hydrogen; without GEMINI_API_KEY the turn moves to the backup, with it Hydrogen answers through the gateway with the Worker's key", async () => {
  const { call } = await adminEnv();
  assert.equal((await call("POST", { primary: "ag-hydrogen", backup: ["ds41"] })).status, 400, "a retired alias cannot be saved");
  assert.equal((await call("POST", { primary: "gemini4", backup: ["ds41"] })).status, 400, "retired gemini4 cannot be saved");
  assert.deepEqual(storedModelSetting({ primary: "ag-carbon", backup: ["ds41"] }), { primary: "hydrogen", backup: ["ds41"] });
  assert.deepEqual(storedModelSetting({ primary: "gemini4", backup: ["ds41"] }), { primary: "hydrogen", backup: ["ds41"] });

  const database = raw();
  const sql = nodeSql(database);
  database.prepare("INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('model_settings', 'default', ?, ?) ON CONFLICT(namespace, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
    .run(JSON.stringify({ primary_alias: "ag-carbon", backup: ["ds41"], updated_at: new Date(NOW).toISOString(), updated_by: "password" }), new Date(NOW).toISOString());
  assert.deepEqual(await effectiveModelSetting(sql), { primary: "hydrogen", backup: ["ds41"] }, "a stored default on ag-carbon");
  database.prepare("UPDATE kv_state SET value = ? WHERE namespace = 'model_settings' AND key = 'default'")
    .run(JSON.stringify({ primary_alias: "gemini4", backup: ["ds41"], updated_at: new Date(NOW).toISOString(), updated_by: "password" }));
  assert.deepEqual(await effectiveModelSetting(sql), { primary: "hydrogen", backup: ["ds41"] }, "a stored default on gemini4");
  database.prepare("INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('group_models', ?, 'ag-argon', ?)").run(String(GROUP), new Date(NOW).toISOString());
  assert.deepEqual(await readGroupModel(sql, GROUP), { alias: "hydrogen", provider: "google-ai-studio", id: "gemini-4-hydrogen" }, "a group row on ag-argon");
  database.prepare("UPDATE kv_state SET value = 'gemini4' WHERE namespace = 'group_models' AND key = ?").run(String(GROUP));
  assert.deepEqual(await readGroupModel(sql, GROUP), { alias: "hydrogen", provider: "google-ai-studio", id: "gemini-4-hydrogen" }, "a group row on gemini4");
  const used: string[] = [];
  const logs: [string, Record<string, unknown>][] = [];
  const noKey = groupAgent(sql, used, () => ({ corrections: "", policy, entertainment: {} }), GATEWAY_ON, { secrets: { get: () => undefined }, log: (e, d) => logs.push([e, d]) });
  noKey.faux.setResponses([fauxAssistantMessage(fauxText("备用回答"))]);
  const turn = await noKey.agent.turn({ groupId: String(GROUP), turnId: "h1", question: "你好", userId: String(MEMBER), at: "2026-10-19T00:00:00.000Z" });
  assert.equal(turn.text, "备用回答");
  assert.equal(turn.fallback, true);
  assert.deepEqual(used, ["deepseek-official/deepseek-flash"]);
  assert.deepEqual(logs.find(([e]) => e === "group_model_unavailable")?.[1], {
    provider: "google-ai-studio", model: "gemini-4-hydrogen", reason: "missing_secret", secret: "GEMINI_API_KEY", tier: "primary", next: "deepseek-official/deepseek-flash",
  });

  const seen: { url: string; auth: string | null }[] = [];
  const withKey = groupAgent(sql, used, () => ({ corrections: "", policy, entertainment: {} }), GATEWAY_ON, { secrets: { get: name => name === "GEMINI_API_KEY" ? "synthetic-gemini-key" : undefined }, seen });
  withKey.faux.setResponses([fauxAssistantMessage(fauxText("氢回答"))]);
  const okTurn = await withKey.agent.turn({ groupId: String(GROUP), turnId: "h2", question: "你好", userId: String(MEMBER), at: "2026-10-19T00:00:00.000Z" });
  assert.equal(okTurn.text, "氢回答");
  assert.deepEqual(used, ["deepseek-official/deepseek-flash", "google-ai-studio/gemini-4-hydrogen"]);
  assert.deepEqual(seen, [{ url: "https://gateway.ai.cloudflare.com/v1/acct/gw/google-ai-studio/v1beta", auth: "Bearer synthetic-aig-token" }]);
});

test("#988 without an answer from the group Worker nothing is offered or saved", async () => {
  const { call } = await adminEnv({}, null);
  const page = await (await call("GET")).json() as any;
  assert.equal(page.availability, "unknown");
  assert.deepEqual(page.choices.primary.map((m: any) => m.available), [false, false]);
  const res = await call("POST", { primary: "ds41", backup: [] });
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: "连不上群 Worker，确认不了哪些模型能调用，暂时不能保存", code: "MODEL_AVAILABILITY_UNKNOWN" });
  const broken = await adminEnv({ GROUP_JOBS: { fetch: async () => new Response("no", { status: 500 }) } });
  assert.equal((await (await broken.call("GET")).json() as any).availability, "unknown", "an error answer counts as none");
});

test("#988 group Worker: GET /models/available answers names and booleans only; other methods are 404", async () => {
  const res = await (groupWorker.fetch as any)(new Request("https://group-jobs/models/available"), { DEEPSEEK_API_KEY: "secret-value" });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.equal(text.includes("secret-value"), false);
  assert.deepEqual(JSON.parse(text).models.map((m: any) => [m.provider, m.available, m.secret ?? m.reason]), [
    ["deepseek-official", true, "DEEPSEEK_API_KEY"],
    ["google-ai-studio", false, "GEMINI_API_KEY"],
  ]);
  assert.equal((await (groupWorker.fetch as any)(new Request("https://group-jobs/models/available", { method: "POST" }), {})).status, 404);
});

test("#960 per group: the page sets a cloud group's model or sends it back to the default, audited; the bot's file cannot seed it back", async () => {
  const { call, database } = await adminEnv();
  database.prepare("INSERT INTO kv_state VALUES ('group_prompt', 'entertainment:20005', '0', ?)").run(new Date(NOW).toISOString());
  const listed = await (await call("GET")).json() as any;
  assert.deepEqual(listed.groups.map((g: any) => [g.groupId, g.alias]), [[String(GROUP), "hydrogen"], ["20005", null]], "cloud groups with and without their own model");

  assert.equal((await call("POST", { group: "20005", alias: "gpt6" })).status, 400, "only models the cloud can call");
  assert.equal((await call("POST", { group: "20005", alias: "ds" })).status, 400, "#988: not the retired alias");
  assert.equal((await call("POST", { group: "20005", alias: "gemini4" })).status, 400, "not retired gemini4 either");
  assert.equal((await call("POST", { group: "30001", alias: "ds41" })).status, 400, "only cloud groups the database knows");
  const set = await (await call("POST", { group: "20005", alias: "ds41" })).json() as any;
  assert.deepEqual(set.groups.map((g: any) => [g.groupId, g.alias]), [[String(GROUP), "hydrogen"], ["20005", "ds41"]]);
  const back = await (await call("POST", { group: String(GROUP), alias: "default" })).json() as any;
  assert.deepEqual(back.groups.map((g: any) => [g.groupId, g.alias]), [[String(GROUP), null], ["20005", "ds41"]]);
  assert.deepEqual(back.audit.slice(0, 2).map((a: any) => [a.before, a.after]), [
    [{ group: String(GROUP), alias: "hydrogen" }, { group: String(GROUP), alias: null }],
    [{ group: "20005", alias: null }, { group: "20005", alias: "ds41" }],
  ]);

  assert.equal(await readGroupModel(nodeSql(database), GROUP), undefined, "back on the default: the turn takes the setting");
});

test("#960 before migration 0034: the endpoint says so instead of failing", async () => {
  const database = new DatabaseSync(":memory:");
  for (const f of fs.readdirSync("gateway/migrations").filter(f => f.endsWith(".sql") && f < "0034").sort()) database.exec(fs.readFileSync(path.join("gateway/migrations", f), "utf8"));
  const token = "c".repeat(64);
  database.prepare("INSERT INTO admin_sessions(token_hash, expires_at) VALUES (?, ?)").run(createHash("sha256").update(token).digest("hex"), "2099-01-01T00:00:00.000Z");
  const env = { DB: fakeD1(database), ALLOWED_HOSTS: HOST, GATEWAY_KEY: "k", UPSTREAM_ORIGIN: "https://origin.example", EDGE_ROUTES: "admin-session,admin-models" };
  const res = await worker.fetch(new Request(`https://${HOST}/api/model-settings`, { headers: { cookie: `qb_dash=${token}` } }), env, { waitUntil() {} });
  assert.equal(res.status, 503);
  assert.equal((await res.json() as any).code, "MODEL_SETTINGS_MISSING");
});
