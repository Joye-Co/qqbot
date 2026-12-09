// The admin page's models (#960): GET shows what each place runs, the cloud groups and the change log. POST either saves
// the default model (a primary and backup chain) or sets one cloud group's own model / sends it back to the default;
// both with an audit row. Same admin gate as the other admin groups. The group Worker and the bot read the same D1
// rows (src/model-settings.ts).
// #988: a model is offered only when this environment's group Worker can call it. The group Worker says so through the
// GROUP_JOBS service binding (GET /models/available, src/group-agent/model-availability.ts); a model it cannot call is
// marked unavailable and refused on save, and without an answer nothing can be saved.
import { adminGate } from "./admin-auth.js";
import { json, readJson, sqlOf } from "./d1-batch.js";
import { classifierModels, listGroupChoices, modelChoices, modelLabel, readModelAudit, readModelSetting, settingModels, validModelSetting, writeGroupChoice, writeModelSetting, DEFAULT_MODEL_SETTING, GROUP_DEFAULT_ALIAS } from "../../src/model-settings.js";
import { MODEL_AVAILABILITY_PATH } from "../../src/group-agent/model-availability.js";

const UNAVAILABLE = "选的模型在这个环境调不了：群 Worker 缺它的凭据，见页面上的标注";
const UNKNOWN = "连不上群 Worker，确认不了哪些模型能调用，暂时不能保存";

/** The group Worker's answer: [{ provider, id, available, secret, via?, reason? }], or undefined when it cannot be had. */
async function groupAvailability(env) {
  if (typeof env.GROUP_JOBS?.fetch !== "function") return undefined;
  try {
    const res = await env.GROUP_JOBS.fetch(new Request(`https://group-jobs${MODEL_AVAILABILITY_PATH}`));
    if (!res.ok) return undefined;
    const body = await res.json();
    if (!Array.isArray(body?.models)) return undefined;
    return body.models.filter((m) => m && typeof m.provider === "string" && typeof m.id === "string" && typeof m.available === "boolean");
  } catch {
    return undefined;
  }
}

/** { available, note? } for one model. Unknown (no answer) is not available; the note says why in words. */
function availabilityOf(list, m) {
  if (!list) return { available: false, note: "连不上群 Worker，确认不了凭据" };
  const found = list.find((a) => a.provider === m.provider && a.id === m.id);
  if (!found) return { available: false, note: "群 Worker 没有这个模型" };
  if (found.available) return { available: true };
  return { available: false, note: `群 Worker 缺 ${typeof found.secret === "string" ? found.secret : "凭据"}，也没经 AI Gateway` };
}

const ALIASES = () => [...modelChoices().primary, ...modelChoices().backup];
const named = (list) => (m) => {
  const alias = ALIASES().find((c) => c.provider === m.provider && c.id === m.id)?.alias ?? null;
  return { alias, provider: m.provider, id: m.id, name: alias ? modelLabel(alias) : m.id, ...availabilityOf(list, m) };
};
const chain = (list, { primary, backup }) => [primary, ...backup].map(named(list));

/** The web agent's model: either direct DeepSeek (when AI_GATEWAY_BASE is unset and DEEPSEEK_API_KEY is set) or the AI Gateway endpoint. */
function webSurface(env) {
  const base = { key: "web", label: "网页夹夹", follows: false };
  const gwBase = String(env.AI_GATEWAY_BASE || "").trim();
  if (!gwBase && String(env.DEEPSEEK_API_KEY || "").trim()) {
    const id = String(env.WEB_AGENT_MODEL || "").trim() || "deepseek-flash";
    return { ...base, models: [{ alias: null, provider: "deepseek-official", id, name: "DeepSeek 官方" }], note: "直连 DeepSeek 官方，不跟随这里的设置" };
  }
  let provider = "";
  try { provider = new URL(gwBase).pathname.replace(/\/$/, "").split("/").at(-1) || ""; } catch { provider = ""; }
  if (!provider || String(env.AI_GATEWAY_TOKEN || "").length < 16) return { ...base, models: [], note: "网页夹夹的 AI Gateway 还没配置，回答会失败" };
  const id = env.AI_GATEWAY_MODEL || "deepseek-chat";
  const model = provider === "deepseek" ? { alias: null, provider: "deepseek-official", id, name: "DeepSeek 官方" } : { alias: null, provider, id, name: provider };
  return { ...base, models: [model], note: `经 AI Gateway 的 ${provider === "deepseek" ? "DeepSeek" : provider} 端点，只能用${provider === "deepseek" ? " DeepSeek 官方" : "这个提供方的模型"}，不跟随这里的设置` };
}

async function state(sql, env, list) {
  const stored = await readModelSetting(sql);
  const valid = stored === "invalid" ? { setting: { primary: DEFAULT_MODEL_SETTING.primary, backup: [...DEFAULT_MODEL_SETTING.backup] }, updatedAt: null, updatedBy: null, source: "invalid" } : stored;
  const models = settingModels(valid.setting);
  const groups = (await listGroupChoices(sql)).map((g) => ({ groupId: g.group, alias: g.alias, switchedAt: g.switchedAt }));
  const choices = modelChoices();
  const withName = (items) => items.map((m) => ({ ...m, name: modelLabel(m.alias), ...availabilityOf(list, m) }));
  return {
    ...valid,
    availability: list ? "checked" : "unknown",
    choices: { primary: withName(choices.primary), backup: withName(choices.backup) },
    surfaces: [
      { key: "group", label: "QQ 群回答（云上群）", follows: true, models: chain(list, models), note: "没有单独设置模型的群用这里，下一轮生效" },
      { key: "jobs", label: "后台任务：审核、提炼、日报", follows: true, models: chain(list, models), note: "下一次任务生效" },
      { key: "topics", label: "话题归类", follows: true, models: chain(list, classifierModels(valid.setting)), note: "只用其中的 DeepSeek V4.1 Flash；都不是时用 DeepSeek 官方" },
      { key: "bot", label: "Mac mini 上的 bot", follows: true, models: chain(list, models), note: "约 1 分钟内同步下去；bot 自己回答的群，群模型文件仍优先。bot 用自己的密钥文件直连，不看上面的标注" },
      webSurface(env),
    ],
    groups,
    audit: await readModelAudit(sql),
  };
}

async function actorOf(request, env, via) {
  if (via !== "access") return "password";
  const { accessEmail } = await import("./index.js");
  const email = await accessEmail(request, env);
  return email ? `access:${String(email).slice(0, 180)}` : "access";
}

/** The aliases of `wanted` the group Worker cannot call, with why; undefined when the answer is missing. */
function refusedAliases(list, wanted) {
  if (!list) return undefined;
  const all = ALIASES();
  return wanted.map((alias) => ({ alias, ...availabilityOf(list, all.find((c) => c.alias === alias)) })).filter((a) => !a.available).map(({ alias, note }) => ({ alias, note }));
}

export async function handleAdminModels(request, env, now = Date.now) {
  const gate = await adminGate(request, env);
  if (gate instanceof Response) return gate;
  const sql = sqlOf(env);
  if (!sql) return json(503, { error: "数据库未连接" });
  try {
    await sql.prepare("SELECT key FROM kv_state WHERE namespace = 'model_settings' AND key = 'default' LIMIT 1").first();
  } catch {
    return json(503, { error: "模型设置还没打开（缺数据库迁移 0034 / 0088）", code: "MODEL_SETTINGS_MISSING" });
  }
  try {
    const list = await groupAvailability(env);
    if (request.method === "POST") {
      const body = await readJson(request);
      if (body && typeof body === "object" && "group" in body) {
        // One cloud group's own model (group_models, the row switch_model writes in the group), or back to the default.
        const group = typeof body.group === "string" ? body.group : "";
        const wanted = typeof body.alias === "string" ? body.alias.trim().toLowerCase() : "";
        const alias = wanted === GROUP_DEFAULT_ALIAS ? null : modelChoices().primary.find((m) => m.alias === wanted)?.alias;
        const known = (await listGroupChoices(sql)).some((g) => g.group === group);
        if (!known || alias === undefined) return json(400, { error: "只能给列表里的群选列表里的模型" });
        if (alias !== null) {
          const refused = refusedAliases(list, [alias]);
          if (!refused) return json(503, { error: UNKNOWN, code: "MODEL_AVAILABILITY_UNKNOWN" });
          if (refused.length) return json(400, { error: UNAVAILABLE, code: "MODEL_UNAVAILABLE", unavailable: refused });
        }
        await writeGroupChoice(sql, group, alias, await actorOf(request, env, gate), now());
        console.log({ event: "group_model_saved", alias: alias ?? GROUP_DEFAULT_ALIAS });
      } else {
        const next = validModelSetting(body);
        if (!next) return json(400, { error: "只能从列表里选：一个主模型，加最多三个不重复的备用模型" });
        const refused = refusedAliases(list, [next.primary, ...next.backup]);
        if (!refused) return json(503, { error: UNKNOWN, code: "MODEL_AVAILABILITY_UNKNOWN" });
        if (refused.length) return json(400, { error: UNAVAILABLE, code: "MODEL_UNAVAILABLE", unavailable: refused });
        await writeModelSetting(sql, next, await actorOf(request, env, gate), now());
        console.log({ event: "model_setting_saved", primary: next.primary, backup: next.backup.join(",") });
      }
    }
    return json(200, await state(sql, env, list));
  } catch (error) {
    console.error({ event: "model_setting_failed", reason: String(error?.name || "Error") });
    return json(503, { error: "模型设置暂时读写不了", code: "MODEL_SETTINGS_FAILED" });
  }
}
