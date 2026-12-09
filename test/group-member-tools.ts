// #874 (first half): the group Worker's today_brief, current_model, contributor_level and joye_github. Same names,
// descriptions and reply text as the bot's tools; the data comes from D1 and the public GitHub API.
import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { nodeSql } from "../src/db/sql.js";
import { createGroupTools, currentModelTool, groupToolDeps } from "../src/group-agent/host-tools.js";
import { toolNamesFor } from "../src/group-agent/tools.js";
import { GroupAgent } from "../src/group-agent/object.js";
import { MemoryGroupSessionStore } from "../src/group-agent/session-store.js";
import type { HostTool } from "../src/group-agent/loop.js";
import { BRIEF_NOT_CONFIGURED, NO_BRIEF, briefText } from "../src/group-agent/shared-text.js";
import { publicReportText } from "../src/dashboard/digest-core.js";
import { pseudonymHashAsync } from "../src/dashboard/message-rules.js";
import { NO_LEVEL } from "../src/contributors/level-reply.js";
import { DEEPSEEK_OFFICIAL_PROVIDER, DEEPSEEK_V41_MODEL } from "../src/deepseek-official.js";

const GROUP = "20002", OTHER_GROUP = "20009", ASKER = "30003", STRANGER = "30005";
const SECRET = "synthetic-pseudonym-secret";
const NOW = Date.parse("2026-10-18T04:00:00.000Z"); // 12:00 on the report calendar (Asia/Shanghai)
const SITE = "https://example.org";

const textOf = (result: { content: { type: string; text?: string }[] }) => result.content.map(block => block.text ?? "").join("");
const named = (tools: HostTool[], name: string) => tools.find(tool => tool.name === name)!;

function db() {
  const raw = new DatabaseSync(":memory:");
  for (const file of readdirSync("gateway/migrations").filter(f => f.endsWith(".sql")).sort()) {
    raw.exec(readFileSync(join("gateway/migrations", file), "utf8"));
  }
  return raw;
}

function report(raw: DatabaseSync, id: string, kind: "daily" | "weekly", from: string, to: string, content: string) {
  raw.prepare("INSERT INTO public_reports (id, kind, date, body) VALUES (?, ?, ?, ?)")
    .run(id.repeat(64).slice(0, 64), kind, to, JSON.stringify({ id, kind, date: to, from, to, content }));
}

const env = (raw: DatabaseSync, extra: Record<string, string> = {}) => ({
  ...groupToolDeps({ CLOUD_REPORT_GROUP: GROUP, CLOUD_GROUPS: `${GROUP},${OTHER_GROUP}`, DASHBOARD_GROUPS: GROUP, REPORT_SITE_URL: SITE, DASHBOARD_PSEUDONYM_SECRET: SECRET, ...extra }),
  sql: nodeSql(raw),
  now: () => NOW,
});

test("#874: the new tools sit in the bot's member order; joye_github needs nothing, the others need D1 and their variables", () => {
  const sqlOnly = { prepare() { throw new Error("unused"); }, batch() { throw new Error("unused"); } } as any;
  assert.deepEqual(createGroupTools({ groupId: GROUP, userId: ASKER }, groupToolDeps({})).map(t => t.name), ["joye_github"]);
  const all = createGroupTools({ groupId: GROUP, userId: ASKER }, groupToolDeps({ DB: sqlOnly, DASHBOARD_PSEUDONYM_SECRET: SECRET, TINYFISH_API_KEY: "tf" }));
  const names = all.map(t => t.name);
  assert.deepEqual(names, ["corpus_search", "web_search", "web_fetch", "save_link_digest", "joye_github", "conversation_history", "today_brief", "contributor_level"]);
  // save_link_digest is group-only (#1333, LINK_DIGEST_TOOLS), so it is not in the bot-shared whitelist.
  assert.deepEqual(names.filter(name => name !== "save_link_digest"), toolNamesFor("member").filter(name => names.includes(name)), "same order as the QQ whitelist");
  // A short secret is no secret, and without an asker there is nobody to look up.
  assert.equal(createGroupTools({ groupId: GROUP, userId: ASKER }, groupToolDeps({ DB: sqlOnly, DASHBOARD_PSEUDONYM_SECRET: "short" })).some(t => t.name === "contributor_level"), false);
  assert.equal(createGroupTools({ groupId: GROUP }, groupToolDeps({ DB: sqlOnly, DASHBOARD_PSEUDONYM_SECRET: SECRET })).some(t => t.name === "contributor_level"), false);
  assert.ok(all.filter(tool => tool.name !== "save_link_digest").every(tool => tool.effect === "read" || tool.effect === "external_read"));
});

test("#874: today_brief reads the newest daily report of the last 7 days for the report group, in the bot's words", async () => {
  const raw = db();
  report(raw, "a", "daily", "2026-10-16", "2026-10-16", "16 日群聊要点");
  report(raw, "b", "daily", "2026-10-17", "2026-10-17", "17 日群聊要点");
  report(raw, "c", "weekly", "2026-10-11", "2026-10-17", "周报不算日报");
  report(raw, "d", "daily", "2026-10-19", "2026-10-19", "明天的不该出现");
  const brief = named(createGroupTools({ groupId: GROUP }, env(raw)), "today_brief");
  const expected = briefText("2026-10-17", publicReportText({ kind: "daily", from: "2026-10-17", to: "2026-10-17", content: "17 日群聊要点" }, { current: `${SITE}/`, previous: [] }));
  assert.equal(textOf(await brief.execute("c1", {})), expected);
  assert.match(expected, /^最近一期日报（10月17日，当天的内容要到第二天早上才有）：\n17 日群聊要点\n\n日报：https:\/\/example\.org\/\?view=reports&id=daily-2026-10-17$/);
  // Another cloud group has no report, like the bot's reportGroupIds.
  assert.equal(textOf(await named(createGroupTools({ groupId: OTHER_GROUP }, env(raw)), "today_brief").execute("c2", {})), BRIEF_NOT_CONFIGURED);
  assert.equal(textOf(await named(createGroupTools({ groupId: GROUP }, env(raw, { CLOUD_REPORT_GROUP: "" })), "today_brief").execute("c3", {})), BRIEF_NOT_CONFIGURED);
  // Older than 7 days is "none yet".
  const stale = db();
  report(stale, "e", "daily", "2026-10-09", "2026-10-09", "太旧");
  assert.equal(textOf(await named(createGroupTools({ groupId: GROUP }, env(stale)), "today_brief").execute("c4", {})), NO_BRIEF);
  // Without a site there is no link, like the cloud report delivery.
  const noSite = textOf(await named(createGroupTools({ groupId: GROUP }, env(raw, { REPORT_SITE_URL: "" })), "today_brief").execute("c5", {}));
  assert.equal(noSite, briefText("2026-10-17", "17 日群聊要点"));
});

test("#874: contributor_level answers only the asker, from the D1 copy, with the bot's sentence", async () => {
  const raw = db();
  raw.prepare("INSERT INTO dashboard_pseudonyms (hash, seq) VALUES (?, ?)").run(await pseudonymHashAsync(SECRET, Number(ASKER)), 7);
  raw.prepare("INSERT INTO dashboard_pseudonyms (hash, seq) VALUES (?, ?)").run(await pseudonymHashAsync(SECRET, Number(STRANGER)), 8);
  raw.prepare("INSERT INTO contributor_stats (label, rank, months, ranked_up_on, score, answer, useful, correction, interview, updated_at) VALUES ('群友7', 2, 5, NULL, 30, 20, 5, 5, 0, '2026-10-18T00:00:00.000Z')").run();
  raw.prepare("INSERT INTO kv_state (namespace, key, value, updated_at) VALUES ('contributors', 'thresholds', ?, '2026-10-18T00:00:00.000Z')").run(JSON.stringify([0, 10, 40, 90]));
  const level = named(createGroupTools({ groupId: GROUP, userId: ASKER }, env(raw)), "contributor_level");
  assert.match(textOf(await level.execute("c1", {})), /「踩坑人」（第 2 级），30 分，入群 5 个月。离「填坑人」还差 10 分。/);
  // Someone with a pseudonym but no level row, and someone never seen, both get "no record yet".
  assert.equal(textOf(await named(createGroupTools({ groupId: GROUP, userId: STRANGER }, env(raw)), "contributor_level").execute("c2", {})), NO_LEVEL);
  assert.equal(textOf(await named(createGroupTools({ groupId: GROUP, userId: "30099" }, env(raw)), "contributor_level").execute("c3", {})), NO_LEVEL);
  assert.equal(textOf(await level.execute("c4", { who: STRANGER })), "参数无效：只能查询你自己的等级。");
  // Without the copied thresholds the default ones apply, as for an empty snapshot.
  raw.exec("DELETE FROM kv_state WHERE namespace = 'contributors' AND key = 'thresholds'");
  assert.match(textOf(await level.execute("c5", {})), /离「填坑人」还差 15 分/);
});

test("#874: joye_github reads only the public repo list, refuses other repos, caches the list and keeps errors to one line", async () => {
  const calls: { url: string; auth: string | null; agent: string | null }[] = [];
  let status = 200;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, auth: headers.get("authorization"), agent: headers.get("user-agent") });
    if (status !== 200) return new Response("rate limited", { status });
    if (url.includes("/users/example-owner/repos")) return Response.json([{ name: "blog", stargazers_count: 3, language: "TypeScript", pushed_at: "2026-10-17T01:00:00Z", description: "个人博客" }]);
    if (url.includes("/repos/example-owner/blog/commits")) return Response.json([{ commit: { message: "写一篇新文章\n\n正文", author: { date: "2026-10-17T01:00:00Z" } } }]);
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const deps = { ...groupToolDeps({ GITHUB_TOKEN: "ghp-read-only", OWNER_GITHUB_USER: "example-owner" }), fetch: fetchImpl };
  const tool = named(createGroupTools({ groupId: GROUP }, deps), "joye_github");
  assert.equal(textOf(await tool.execute("c1", {})), "维护者（github.com/example-owner）共有 1 个公开仓库，最近活跃的：\n• blog（⭐3，TypeScript，最近更新 2026-10-17） —— 个人博客");
  assert.equal(textOf(await tool.execute("c2", { repo: "blog" })), "【blog】⭐3 · TypeScript · 主语言栈见仓库\n简介：个人博客\n最近提交：\n• 2026-10-17 写一篇新文章");
  assert.match(textOf(await tool.execute("c3", { repo: "work-project" })), /不在公开仓库列表里/);
  assert.equal(calls.filter(c => c.url.includes("/users/example-owner/repos")).length, 1, "the repo list is cached");
  assert.ok(calls.every(c => c.agent === "qqbot-corpus" && c.auth === "Bearer ghp-read-only"));
  assert.equal(textOf(await tool.execute("c4", { repo: "blog", owner: "someone" })), "参数无效：只能传仓库名 repo。");
  status = 403;
  assert.equal(textOf(await named(createGroupTools({ groupId: GROUP }, { ...groupToolDeps({ OWNER_GITHUB_USER: "example-owner" }), fetch: fetchImpl }), "joye_github").execute("c5", {})), "（GitHub 查询失败：GitHub API 403）");
  assert.match(textOf(await named(createGroupTools({ groupId: GROUP }, { ...groupToolDeps({}), fetch: fetchImpl }), "joye_github").execute("c6", {})), /未配置 OWNER_GITHUB_USER/);
});

test("#874: current_model names the model of the attempt it runs in, with the bot's text and refusal", async () => {
  const tool = currentModelTool({ provider: DEEPSEEK_OFFICIAL_PROVIDER, id: DEEPSEEK_V41_MODEL });
  assert.equal(textOf(await tool.execute("c1", {})), "当前对话本轮选用模型：DeepSeek V4.1 Flash。");
  assert.equal(textOf(await tool.execute("c2", { group: GROUP })), "当前没有有效的本轮模型查询范围，或参数无效。");
  assert.equal(textOf(await currentModelTool({ provider: "unknown", id: "x" }).execute("c3", {})), "无法确认当前对话本轮模型的公开名称。");

  // In a real turn the loop offers it to a member, next to the role's tools.
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("current_model", {}), { stopReason: "toolUse" }),
    (context) => fauxAssistantMessage(fauxText(JSON.stringify(context.messages).includes("Meta Muse Ember 1.1") ? "是 Meta Muse Ember 1.1" : "不知道")),
  ]);
  const agent = new GroupAgent({}, {}, { store: new MemoryGroupSessionStore(), streamFn: faux.streamSimple, secrets: { get: () => "synthetic-key" }, toolDeps: groupToolDeps({}) });
  const result = await agent.turn({ groupId: GROUP, turnId: "t1", question: "你现在是什么模型", userId: ASKER, at: "2026-10-18T04:00:00.000Z" });
  assert.equal(result.text, "是 Meta Muse Ember 1.1");
  assert.deepEqual(result.tools, ["current_model"]);
});
