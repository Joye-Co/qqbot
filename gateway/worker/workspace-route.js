// "我的问答" and the rest of the workspace from D1 and R2 (#735). Same answers as the origin
// (src/accounts/workspace-routes.ts): every list is keyed by the viewer the Worker resolves from the
// session cookie, never by an id in the request.
//   questions  web turns from agent_thread_turns; a member's group and QQ private questions from their
//              R2 objects (gateway/worker/workspace-index.js: the origin's, and the group Worker's for cloud groups). Public status and links from the D1 projection.
//   updates    published entries (same projection as /api/public/entries, scope "all") and the latest weekly report
//   seen       users.last_visit_at
//   withdraw   withdrawal_requests; ownership from the member's R2 object and the D1 projection
// Off with the accounts: without ACCOUNTS_AT_EDGE the paths are 404, as the origin answers with accounts off.
import { csrfOk, json, readJson, sqlOf } from "./d1-batch.js";
import { sessionViewer } from "./accounts.js";
import { readMemberIndex } from "./workspace-index.js";
import { loadEntries, loadPlacements, loadTopics, project, sourceSet } from "./public-entries-route.js";
import { nicknames, workspaceProjection } from "./public-projection-route.js";
import { projectionRevision } from "./projection-cache.js";
import { qaPublicPath } from "../../src/dashboard/qa-permalink.js";
import {
  QUESTION_SOURCES, groupStatus, insertWithdrawal, markSeen, ownPublic, pageQuestions, privateQuestion, qqDigest,
  shownWithdrawal, updatesSince, webQuestion, withdrawalStates,
} from "../../src/accounts/workspace-index.js";

const POSTS = new Set(["/api/workspace/seen", "/api/workspace/withdraw"]);

/** The public site as the origin links it: this host. The slug is the pseudonymized question, as on the page (#1574). */
function linker(request, codes, maps) {
  const site = new URL("/", request.url);
  return {
    entryUrl: (id) => { const u = new URL("entries", site); u.searchParams.set("id", id); return u.href; },
    qaUrl: (id, text) => {
      const code = codes.get(id);
      if (code) { try { return new URL(qaPublicPath(code, text, maps), site).href; } catch { /* the legacy link below */ } }
      const u = new URL(site); u.searchParams.set("view", "qa"); u.searchParams.set("id", id);
      return u.href;
    },
  };
}

async function qaCodes(sql, ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    const part = ids.slice(i, i + 50);
    // Privacy invariant (#1775 4A): read ONLY dashboard_messages(id, qa_code), never text/speaker/group_id.
    const rows = await sql.prepare(`SELECT id, qa_code FROM dashboard_messages WHERE id IN (${part.map(() => "?").join(",")}) AND qa_code IS NOT NULL`).bind(...part).all();
    for (const row of rows) out.set(row.id, row.qa_code);
  }
  return out;
}

/** Visible entries and public message ids, as the public routes show them. */
async function publicState(sql) {
  const [entries, topics, sources, placements, projection, maps] = await Promise.all([
    loadEntries(sql, "published"),
    loadTopics(sql),
    sourceSet(sql),
    loadPlacements(sql),
    workspaceProjection(sql),
    projectionRevision(sql, ["messages", "entries", "topics", "meta"]).then((rev) => nicknames(sql, rev)),
  ]);
  const visible = project(entries, sources, topics, "all", placements, maps);
  const entryOf = new Map();
  for (const entry of visible) for (const id of entry.sourceIds) if (!entryOf.has(id)) entryOf.set(id, entry.id);
  return { visible, entryOf, ids: projection.ids, weekly: projection.weekly };
}

/** The member's own object, only when it was built for the QQ they are bound to now. */
async function memberIndex(env, viewer) {
  return readMemberIndex(env.SESSION_BUCKET, viewer.userId, await qqDigest(viewer.qqId));
}

export async function handleWorkspace(request, env, deps = {}) {
  const url = new URL(request.url);
  const path = url.pathname;
  const isPost = POSTS.has(path);
  if (request.method !== (isPost ? "POST" : "GET")) return json(405, { error: "method not allowed" });
  if (isPost && !csrfOk(request)) return json(403, { error: "请求来源不合法" });
  const sql = sqlOf(env);
  const viewer = sql && await sessionViewer(request, env, deps);
  if (!viewer) return json(503, { error: "工作台暂时不可用" });
  if (viewer.tier === "visitor" || !viewer.userId) return json(401, { error: "请先登录" });
  const store = { sql };
  const member = viewer.tier === "member" && viewer.qqId ? viewer : undefined;
  try {
    if (path === "/api/workspace/seen") {
      await markSeen(store, viewer.userId);
      return json(200, { ok: true });
    }
    if (path === "/api/workspace/withdraw") {
      // Only a member's own group questions can be public; email accounts have none to withdraw.
      if (!member) return json(403, { error: "绑定 QQ 的群友才能申请撤回" });
      if (!env.SESSION_BUCKET) return json(503, { error: "工作台暂时不可用" });
      const body = await readJson(request);
      const owns = async (id) => {
        const [index, state] = await Promise.all([memberIndex(env, member), publicState(sql)]);
        return !!index && ownPublic(index.group, id, { entryOf: (x) => state.entryOf.get(x), isPublic: (x) => state.ids.has(x), entryUrl: () => undefined, qaUrl: () => undefined });
      };
      const r = body ? await insertWithdrawal(store, viewer.userId, body.questionId, body.reason, owns) : "invalid";
      if (r === "ok") return json(200, { ok: true });
      if (r === "already") return json(409, { error: "已经申请过撤回" });
      if (r === "not_found") return json(404, { error: "没有找到你这条公开的提问" });
      return json(400, { error: "参数无效" });
    }
    if (path === "/api/workspace/updates") {
      const state = await publicState(sql);
      return json(200, await updatesSince(store, viewer.userId, state.visible, state.weekly));
    }
    const p = url.searchParams, page = Number(p.get("page") ?? 1), source = p.get("source");
    if ([...p.keys()].some((k) => !["page", "source"].includes(k) || p.getAll(k).length !== 1) || !Number.isSafeInteger(page) || page < 1 || page > 10000
      || (source !== null && !QUESTION_SOURCES.includes(source))) return json(400, { error: "参数无效" });
    // Same read as src/web-agent/threads.ts accountTurns.
    const turns = await sql.prepare("SELECT thread_id, id, at, question, answer FROM agent_thread_turns WHERE user_id=? ORDER BY at DESC, rowid DESC LIMIT ?").bind(viewer.userId, 2000).all();
    const web = turns.map((r) => webQuestion({ id: r.id, time: r.at, question: r.question, answer: r.answer, threadId: r.thread_id }));
    let group = [], own = [];
    if (member) {
      if (!env.SESSION_BUCKET) return json(503, { error: "工作台暂时不可用" });
      const [index, state] = await Promise.all([memberIndex(env, member), publicState(sql)]);
      if (index) {
        const answered = index.group.filter((q) => q.answer !== undefined);
        const shown = answered.filter((q) => !state.entryOf.has(q.id) && state.ids.has(q.id)).map((q) => q.id);
        const [codes, maps] = await Promise.all([qaCodes(sql, shown), nicknames(sql, await projectionRevision(sql))]);
        const links = linker(request, codes, maps);
        const view = { entryOf: (id) => state.entryOf.get(id), isPublic: (id) => state.ids.has(id), ...links };
        group = answered.map((q) => groupStatus(q, view));
        own = index.private.map((t) => privateQuestion({ id: t.id, t: t.t, question: t.question, answer: t.answer }));
      }
    }
    const mine = pageQuestions(group, own, web, page, 20, source ?? undefined);
    // #228: whether the member already asked to withdraw a group question.
    const states = await withdrawalStates(store, viewer.userId);
    return json(200, { member: !!member, ...mine, items: mine.items.map((q) => ({ ...q, withdrawal: q.source === "group" ? shownWithdrawal(states.get(q.id)) : null })) });
  } catch (error) {
    console.error({ event: "workspace_failed", reason: String(error?.name || "Error") });
    return json(503, { error: "工作台暂时不可用" });
  }
}
