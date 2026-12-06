// Member profiles (#1157). Two route groups, both answered only here (the origin has no such paths and answers 404):
//   `profiles`        GET  /api/workspace/profile   the signed-in owner's facts, grouped by scope:
//                          {scopes: [{kind: "group" | "web", key, paused, facts: [{id, category, label, text, origin,
//                          confidence, observedAt, eventAt, updatedAt, expired, basis: [{at, question}]}]}]}
//                     POST /api/workspace/profile   {action: "edit", id, text} or {action: "delete", id} (same-origin).
//                          Edit makes the fact the owner's (origin user): extraction never changes it again. Delete clears
//                          the text at once. Someone else's fact, or a malformed id, is 404, the same as a missing one.
//   `admin-profiles`  GET  /api/admin/profile-groups  {groups: [{groupId, enabled, updatedAt, updatedBy}]}; no row is on.
//                     POST /api/admin/profile-groups  {group, enabled}: one group's switch. Same admin gate as the others.
// The owner is the session's account: its `web:` scope, and the QQ person of its live binding (also after leaving the
// group, so they can still see and delete what is kept). Never another account or QQ id; responses carry no scope,
// QQ number or group number (`key` is a keyed hash of the group). Off unless MEMBER_PROFILES=on and ACCOUNTS_AT_EDGE=1.
import { adminGate } from "./admin-auth.js";
import { sessionViewer } from "./accounts.js";
import { clientIp, csrfOk, json, readJson, sqlOf } from "./d1-batch.js";
import { cleanFactText, deleteOwnFact, editOwnFact, listSwitches, ownerProfile, profilesOn, setGroupSwitch, validGroupId, webScope } from "../../src/profiles/facts.js";

export const PROFILE_PATH = "/api/workspace/profile";
export const PROFILE_GROUPS_PATH = "/api/admin/profile-groups";
const UNAVAILABLE = { error: "画像暂时不可用" };
const PROBLEM = {
  length: "每条 2 到 80 个字",
  shape: "内容格式不对",
  number: "不要写号码",
  contact: "不要写联系方式和链接",
  name: "不要写真实姓名",
  location: "不要写所在地",
  org: "不要写学校或公司的名字",
};
const SENSITIVE = "这条涉及不适合记下的内容（健康、政治、宗教、性取向、财务、家庭或对人的评价）";

/** The viewer's own subjects: `web:<账号>`, plus `qq:<QQ>` of the account's live binding. */
async function ownerSubjects(sql, userId) {
  const row = await sql.prepare("SELECT qq_id FROM qq_bindings WHERE user_id = ? AND status = 'bound'").bind(userId).first();
  return [webScope(userId), ...(row?.qq_id ? [`qq:${row.qq_id}`] : [])];
}

async function groupKeyer(secret) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(`member-profile-group:${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return async (groupId) => {
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(groupId)));
    return `g${[...mac.slice(0, 6)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  };
}

export async function handleProfiles(request, env, deps = {}) {
  if (!profilesOn(env)) return json(404, { error: "not found" });
  const sql = sqlOf(env);
  const secret = String(env.ACCOUNT_SECRET || "");
  if (!sql || secret.length < 32) return json(503, UNAVAILABLE);
  const isPost = request.method === "POST";
  if (!isPost && request.method !== "GET") return json(405, { error: "method not allowed" });
  if (isPost && !csrfOk(request)) return json(403, { error: "请求来源不合法" });
  if (isPost && env.AUTH_LIMIT) {
    const { success } = await env.AUTH_LIMIT.limit({ key: clientIp(request) });
    if (!success) return json(429, { error: "请求过于频繁，请稍后再试" }, { "Retry-After": "60" });
  }
  try {
    const viewer = await sessionViewer(request, env, deps);
    if (!viewer) return json(503, UNAVAILABLE);
    if (viewer.tier === "visitor" || !viewer.userId) return json(401, { error: "请先登录" });
    const subjects = await ownerSubjects(sql, viewer.userId);
    const now = (deps.now ?? Date.now)();
    if (isPost) {
      const body = await readJson(request, 4 * 1024);
      const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body).sort().join(",") : "";
      if (keys === "action,id,text" && body.action === "edit" && typeof body.id === "string") {
        const clean = cleanFactText(body.text);
        if ("problem" in clean) return json(400, { error: PROBLEM[clean.problem] ?? SENSITIVE, code: clean.problem });
        if (!(await editOwnFact(sql, subjects, body.id, clean.text, now))) return json(404, { error: "找不到这条" });
      } else if (keys === "action,id" && body.action === "delete" && typeof body.id === "string") {
        if (!(await deleteOwnFact(sql, subjects, body.id, now))) return json(404, { error: "找不到这条" });
      } else return json(400, { error: "参数无效" });
      console.log({ event: "member_profile_owner", action: body.action });
    }
    return json(200, await ownerProfile(sql, subjects, await groupKeyer(secret)));
  } catch (error) {
    console.error({ event: "member_profile_route_failed", reason: String(error?.name || "Error") });
    return json(503, UNAVAILABLE);
  }
}

export async function handleAdminProfiles(request, env, now = Date.now) {
  const gate = await adminGate(request, env);
  if (gate instanceof Response) return gate;
  const sql = sqlOf(env);
  if (!sql) return json(503, { error: "数据库未连接" });
  try {
    if (request.method === "POST") {
      const body = await readJson(request, 1024);
      const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body).sort().join(",") : "";
      if (keys !== "enabled,group" || !validGroupId(body.group) || typeof body.enabled !== "boolean") return json(400, { error: "参数无效：要 {group, enabled}" });
      await setGroupSwitch(sql, body.group, body.enabled, "password", now());
      console.log({ event: "member_profile_switch", enabled: body.enabled });
    }
    return json(200, { groups: await listSwitches(sql), defaultEnabled: true, available: profilesOn(env) });
  } catch (error) {
    console.error({ event: "member_profile_switch_failed", reason: String(error?.name || "Error") });
    return json(503, { error: "画像开关暂时读写不了（缺数据库迁移 0053？）" });
  }
}
