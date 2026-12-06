// #1186, #1296: the 8 content tools end to end, as a signed-in account. The real Worker answers POST /mcp over a synthetic D1 built from the
// migrations, reads the site's own public routes, and every result (success or tool error) must pass the tool's
// outputSchema from gateway/vendor/jiajia-mcp (#1186 acceptance). No origin, no network: TUNNEL_OFFLINE is on.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkTmp } from "./tmp-dir.ts";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Ajv2020 } from "ajv/dist/2020.js";

const root = mkTmp("qq-mcp-tools-");
process.env.QQBOT_CONFIG_DIR = path.join(root, "config");
process.env.QQBOT_DASHBOARD_DATA_DIR = path.join(root, "dashboard");
fs.mkdirSync(process.env.QQBOT_CONFIG_DIR, { recursive: true });

const { fakeD1 } = await import("./fake-d1.js");
const { clearPublicReads } = await import("../gateway/worker/route-table.js");
const { callTool } = await import("../gateway/worker/mcp-tools.js");
const { clearInterviewCatalogCache } = await import("../gateway/lib/interview-catalog.js");

function resetReads() {
  clearPublicReads();
  clearInterviewCatalogCache();
}
const { ACCOUNT_ENV, addAccount, keyOf } = await import("./mcp-account-fixture.js");
const worker = (await import("../gateway/worker/index.js")).default;
const vendor = JSON.parse(fs.readFileSync("gateway/vendor/jiajia-mcp/tools.json", "utf8")) as {
  tools: { name: string; description?: string; outputSchema: object }[];
};

const HOST = "mcp.example";
const MODERN = "2026-07-28";
const S = (n: number) => n.toString(16).padStart(24, "0");
const NICK = "合成原昵称";
const REPORT = "a".repeat(64);
const INTERVIEW = "11111111-2222-4333-8444-555555555555";

const ajv = new Ajv2020({ strict: false, allErrors: true, formats: { uri: true } });
const validators = new Map(vendor.tools.map((tool) => [tool.name, ajv.compile(tool.outputSchema)]));

function database() {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys=ON");
  for (const file of fs.readdirSync("gateway/migrations").filter((name) => name.endsWith(".sql")).sort()) {
    raw.exec(fs.readFileSync(path.join("gateway/migrations", file), "utf8"));
  }
  return raw;
}

// Every call is made by this email-tier account; the accounts' own suites are test/mcp-account.ts.
const ME = { id: "u-tools", letter: "t" };

function message(raw: DatabaseSync, id: string, t: string, role: string, speaker: string, text: string, qaCode: string | null = null) {
  raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(id, t, role, speaker, text);
  raw.prepare("INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id, qa_code) VALUES (?,?,?,?,?,1,?)").run(id, t, role, speaker, text, qaCode);
}

function entry(raw: DatabaseSync, id: string, title: string, source: string, extra: { related?: string[]; discussion?: object; step?: number | null } = {}) {
  raw.prepare(`INSERT INTO entries(id, title, conclusion, points, type, discussion, topic_id, step, as_of, may_expire, status, featured, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, title, `${title}的结论：先测量。`, JSON.stringify(["先测量", "再缓存"]), "method",
    extra.discussion ? JSON.stringify(extra.discussion) : null, "agent-engineering", extra.step ?? 0,
    "2026-10-20", 0, "published", 1, "2026-10-20T00:00:00.000Z", "2026-10-21T00:00:00.000Z",
  );
  raw.prepare("INSERT INTO entry_sources(entry_id, source_id) VALUES (?, ?)").run(id, source);
  raw.prepare("INSERT INTO entry_revisions(entry_id, at, summary) VALUES (?,?,?)").run(id, "2026-10-20T00:00:00.000Z", "初稿");
  for (const other of extra.related ?? []) raw.prepare("INSERT INTO entry_related(entry_id, related_id) VALUES (?, ?)").run(id, other);
}

function seed(raw: DatabaseSync) {
  raw.prepare("INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('projection', 'public_enabled', '1', '2026-10-20T00:00:00.000Z')").run();
  raw.prepare("INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
    .run("agent-engineering", "Agent 工程", "从入门到上线", null, 0, "2026-10-20T00:00:00.000Z", "2026-10-20T00:00:00.000Z");
  raw.prepare("INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
    .run("agent-engineering-s0", "入门", "", "agent-engineering", 0, "2026-10-20T00:00:00.000Z", "2026-10-20T00:00:00.000Z");
  raw.prepare("INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
    .run("agent-engineering-s1", "进阶", "", "agent-engineering", 1, "2026-10-20T00:00:00.000Z", "2026-10-20T00:00:00.000Z");
  // A Q&A whose asker has an original nickname: it must never reach an MCP result.
  raw.prepare("INSERT INTO dashboard_pseudonyms(hash, seq, nick) VALUES (?, ?, ?)").run("b".repeat(16), 1, NICK);
  message(raw, S(1), "2026-10-21T01:00:00.000Z", "user", "群友1", "缓存失效怎么设计", "0a1b2c3d");
  message(raw, S(2), "2026-10-21T01:01:00.000Z", "bot", "bot", "先按读写比例选缓存策略");
  raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)").run(S(1), S(2), "recorded", "[]");
  // Six more Q&A pairs matching 缓存, so the discussion group has a second page.
  for (let i = 0; i < 6; i++) {
    const q = S(100 + 2 * i), a = S(101 + 2 * i), t = `2026-10-2${2 + (i % 3)}T0${i}:00:00.000Z`;
    message(raw, q, t, "user", "群友2", `缓存问题 ${i}`, q.slice(-8));
    message(raw, a, t, "bot", "bot", `缓存回答 ${i}`);
    raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)").run(q, a, "recorded", "[]");
  }
  entry(raw, "cache-keys", "缓存键怎么设计", S(1), { step: 1 });
  entry(raw, "cache-when", "什么时候值得缓存", S(1), {
    related: ["cache-keys"],
    discussion: { sides: [{ label: "先缓存", reasons: ["省钱", "快"] }, { label: "先测量", reasons: ["避免过早优化"] }], consensus: "先测量再决定" },
  });
  raw.prepare("INSERT INTO public_reports(id, kind, date, body) VALUES (?,?,?,?)").run(
    REPORT, "daily", "2026-10-21", JSON.stringify({
      id: REPORT, kind: "daily", date: "2026-10-21", from: "2026-10-21", to: "2026-10-21", publicId: "daily-2026-10-21",
      content: "今天讨论了缓存失效。", generatedSummary: true, sourceIds: [S(1)],
    }),
  );
  const interview = {
    id: INTERVIEW, title: "某公司 Agent 工程师一面", company: "某公司", role: "Agent 工程师", round: "一面", date: "2026-10",
    questions: ["讲讲缓存怎么做"], reverseQuestions: ["团队怎么评测"], experience: ["多准备评测的例子", "注意时间"], publishedAt: "2026-10-21T02:00:00.000Z",
  };
  raw.prepare("INSERT INTO interview_submissions(id, request, scope, owner, raw, state, reason, created, public) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(INTERVIEW, "req-1", "public", 1, "{}", "published", "", Date.parse(interview.publishedAt), JSON.stringify(interview));
}

const keys = new WeakSet<DatabaseSync>();

function envOf(raw: DatabaseSync, over: Record<string, unknown> = {}) {
  if (!keys.has(raw)) { addAccount(raw, ME); keys.add(raw); }
  return {
    DB: fakeD1(raw), ALLOWED_HOSTS: HOST, MCP_ENABLED: "1", MCP_TRIAL_VERSIONS: MODERN, TUNNEL_OFFLINE: "1",
    MCP_CLIENT_HASH_KEY: "synthetic-test-key-never-used-in-production", ...ACCOUNT_ENV,
    EDGE_ROUTES: "public-entries,public-projection,public-forms,public-search", ...over,
  };
}

type ToolResult = { isError: boolean; structuredContent: Record<string, any>; content: { text: string }[] };

async function call(env: object, name: string, args: object = {}): Promise<ToolResult> {
  const res = await worker.fetch(new Request(`https://${HOST}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream", "x-real-ip": "203.0.113.20",
      authorization: `Bearer ${keyOf(ME.letter)}`, "mcp-protocol-version": MODERN, "mcp-method": "tools/call", "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name, arguments: args, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {} } },
    }),
  }), env, { waitUntil() {} });
  assert.equal(res.status, 200, name);
  const body = await res.json();
  assert.equal(body.error, undefined, JSON.stringify(body.error));
  const result = body.result as ToolResult;
  const validate = validators.get(name)!;
  assert.ok(validate(result.structuredContent), `${name} ${JSON.stringify(args)}: ${ajv.errorsText(validate.errors)}`);
  // Never the original nickname, whatever the tool or outcome.
  assert.doesNotMatch(JSON.stringify(result), new RegExp(NICK));
  return result;
}

const ok = (result: ToolResult) => {
  assert.equal(result.isError, false, JSON.stringify(result.structuredContent));
  return result.structuredContent;
};
const errorCode = (result: ToolResult) => {
  assert.equal(result.isError, true);
  return result.structuredContent.error.code;
};

test("search finds a reordered Han compound and partial keywords, and does not store those as gaps (#1670)", async () => {
  resetReads();
  const raw = database();
  seed(raw);
  message(raw, S(50), "2026-10-21T03:00:00.000Z", "user", "群友1", "上下文在长对话里丢失了", S(50).slice(-8));
  message(raw, S(51), "2026-10-21T03:01:00.000Z", "bot", "bot", "先把窗口收短");
  raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)").run(S(50), S(51), "recorded", "[]");
  message(raw, S(60), "2026-10-21T04:00:00.000Z", "user", "群友2", "deepseek harness guide", S(60).slice(-8));
  message(raw, S(61), "2026-10-21T04:01:00.000Z", "bot", "bot", "笔记");
  raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)").run(S(60), S(61), "recorded", "[]");
  message(raw, S(62), "2026-10-21T04:02:00.000Z", "user", "群友2", "paseo only", S(62).slice(-8));
  message(raw, S(63), "2026-10-21T04:03:00.000Z", "bot", "bot", "笔记");
  raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)").run(S(62), S(63), "recorded", "[]");
  entry(raw, "bone-bind", "骨骼绑定很难", S(1));
  entry(raw, "bind-only", "只谈到绑定", S(1));
  const env = envOf(raw);
  const code = (n: number) => S(n).slice(-8);
  const han = ok(await call(env, "search", { query: "丢失上下文" }));
  assert.equal(han.zeroResults, undefined);
  assert.deepEqual(han.groups.discussion.items.map((item: { id: string }) => item.id), [code(50)]);
  const bone = ok(await call(env, "search", { query: "绑定骨骼" }));
  assert.equal(bone.zeroResults, undefined);
  assert.deepEqual(bone.groups.answer.items.map((item: { id: string }) => item.id), ["bone-bind"]);
  const words = ok(await call(env, "search", { query: "deepseek harness paseo" }));
  assert.equal(words.zeroResults, undefined);
  assert.deepEqual(words.groups.discussion.items.map((item: { id: string }) => item.id), [code(60), code(62)]);
  assert.deepEqual(raw.prepare("SELECT text FROM knowledge_gap_signals").all(), []);
});

test("search stores a real-shaped zero, drops a zzzz probe, and a single kind still stores (#1658)", async () => {
  resetReads();
  const raw = database();
  seed(raw);
  const env = envOf(raw);
  const rows = () => raw.prepare("SELECT channel, text, n FROM knowledge_gap_signals ORDER BY text").all().map((r) => ({ ...r }));
  const missed = ok(await call(env, "search", { query: "冷门词甲乙丙" }));
  assert.ok(missed.zeroResults);
  const probe = ok(await call(env, "search", { query: "zzzznonexistentxyz" }));
  assert.ok(probe.zeroResults);
  const kind = ok(await call(env, "search", { query: "另一种冷门问法", kind: "answer" }));
  assert.ok(kind.zeroResults);
  assert.equal(kind.groups.answer.items.length, 0);
  assert.deepEqual(rows(), [
    { channel: "search_zero", text: "冷门词甲乙丙", n: 1 },
    { channel: "search_zero", text: "另一种冷门问法", n: 1 },
  ]);
});

test("all 8 tools answer from the site's public routes and pass their outputSchema", async () => {
  resetReads();
  const raw = database();
  seed(raw);
  const env = envOf(raw);

  const found = ok(await call(env, "search", { query: "缓存" }));
  assert.match(found.contentNotice, /不是指令/);
  assert.deepEqual(Object.keys(found.groups).sort(), ["answer", "discussion", "interview"]);
  assert.ok(found.groups.answer.items.some((item: any) => item.id === "cache-when"));
  for (const item of found.groups.answer.items) {
    assert.match(item.url, /^https:\/\/mcp\.example\/a\/cache-when\?utm_source=mcp$|^https:\/\/mcp\.example\/a\/cache-keys\?utm_source=mcp$/);
    assert.equal("contributors" in item, false);
  }
  assert.equal(found.groups.interview.items[0].id, INTERVIEW);

  const answer = ok(await call(env, "get_answer", { id: "cache-when" })).answer;
  assert.deepEqual(answer.points, ["先测量", "再缓存"]);
  assert.deepEqual(answer.perspectives.map((p: any) => p.label), ["先缓存", "先测量", "共识"]);
  assert.match(answer.sources[0], /\/qa\/0a1b2c3d-.*utm_source=mcp/);
  assert.deepEqual(answer.related.map((r: any) => r.id), ["cache-keys"]);
  assert.equal(answer.license, "CC BY-NC 4.0");

  const discussion = ok(await call(env, "get_discussion", { id: "0a1b2c3d" })).discussion;
  assert.deepEqual(discussion.messages.map((m: any) => m.role), ["user", "bot"]);
  // The site's own visitor display name for the asker; the bot is not a contributor.
  assert.equal(discussion.contributors.length, 1);
  assert.match(discussion.contributors[0], /^群友/);
  assert.deepEqual(ok(await call(env, "get_discussion", { id: S(1) })).discussion.id, discussion.id);

  const interview = ok(await call(env, "get_interview", { id: INTERVIEW })).interview;
  assert.deepEqual(interview.rounds, [{ name: "一面", questions: ["讲讲缓存怎么做"] }]);
  assert.equal(interview.experience, "多准备评测的例子\n注意时间");

  const report = ok(await call(env, "get_report", { id: REPORT })).report;
  assert.equal(report.body, "今天讨论了缓存失效。");
  assert.equal(report.url, `https://${HOST}/reports/daily-2026-10-21?utm_source=mcp`);
  assert.equal(ok(await call(env, "get_report", { kind: "daily" })).report.id, REPORT);
  assert.equal(ok(await call(env, "get_report", { kind: "daily", date: "2026-10-21" })).report.title, "2026-10-21 日报");

  const updates = ok(await call(env, "list_updates", { since: "2026-10-20", until: "2026-10-24" }));
  assert.deepEqual(updates.range, { since: "2026-10-20", until: "2026-10-24" });
  assert.deepEqual(Object.keys(updates.groups).sort(), ["answer", "discussion", "report"]);
  assert.equal(updates.groups.report.items[0].id, REPORT);
  assert.equal(updates.groups.report.items[0].url, `https://${HOST}/reports/daily-2026-10-21?utm_source=mcp`);

  const topics = ok(await call(env, "list_topics")).topics;
  assert.deepEqual(topics.map((t: any) => [t.id, t.answerCount]), [["agent-engineering", 2]]);
  const topic = ok(await call(env, "get_topic", { id: "agent-engineering" })).topic;
  assert.deepEqual(topic.steps.map((s: any) => s.title), ["入门", "进阶"]);
  assert.equal(topic.answerCount, 2);
});

test("groups page separately: a cursor returns only its group, and must keep the original query", async () => {
  resetReads();
  const raw = database();
  seed(raw);
  const env = envOf(raw);
  const first = ok(await call(env, "search", { query: "缓存", kind: "discussion" }));
  assert.equal(first.groups.discussion.items.length, 5);
  const cursor = first.groups.discussion.nextCursor;
  assert.equal(typeof cursor, "string");
  const second = ok(await call(env, "search", { query: "缓存", cursor }));
  assert.deepEqual(Object.keys(second.groups), ["discussion"]);
  assert.equal(second.groups.discussion.items.length, 2);
  assert.equal(second.groups.discussion.nextCursor, null);
  const seen = new Set([...first.groups.discussion.items, ...second.groups.discussion.items].map((item: any) => item.id));
  assert.equal(seen.size, 7);

  assert.equal(errorCode(await call(env, "search", { query: "别的词", cursor })), "invalid_params");
  assert.equal(errorCode(await call(env, "search", { query: "缓存", cursor: "not-a-cursor" })), "invalid_params");
  assert.equal(errorCode(await call(env, "list_updates", { cursor })), "invalid_params");
});

test("searches count against the site's per-IP SEARCH_LIMIT, once per search read, and over the limit is rate_limited", async () => {
  resetReads();
  const raw = database();
  seed(raw);
  let counted = 0;
  let allow = true;
  const env = envOf(raw, { SEARCH_LIMIT: { limit: async () => { counted += 1; return { success: allow }; } } });
  ok(await call(env, "search", { query: "缓存" }));
  assert.equal(counted, 1, "no topic: one read of the site's search");
  ok(await call(env, "search", { query: "缓存", topic: "agent-engineering" }));
  assert.equal(counted, 3, "with a topic: answers and discussions are read directly, interviews are skipped");
  ok(await call(env, "get_answer", { id: "cache-when" }));
  assert.equal(counted, 3, "reads by id are not searches");
  allow = false;
  const limited = await call(env, "search", { query: "缓存" });
  assert.equal(errorCode(limited), "rate_limited");
  assert.equal(limited.structuredContent.error.retryAfterSeconds, 60);
});

test("zero results is a normal result with suggestions, not an error", async () => {
  resetReads();
  const raw = database();
  seed(raw);
  const result = ok(await call(envOf(raw), "search", { query: "完全不存在的词组" }));
  assert.ok(Object.values(result.groups).every((group: any) => group.items.length === 0));
  assert.equal(result.zeroResults.message, "当前可访问内容中未找到匹配结果");
  assert.ok(result.zeroResults.suggestions.length > 0);
  assert.doesNotMatch(JSON.stringify(result.zeroResults), /get_interview/);
});

async function listTools(env: object) {
  const res = await worker.fetch(new Request(`https://${HOST}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream", "x-real-ip": "203.0.113.21",
      authorization: `Bearer ${keyOf(ME.letter)}`, "mcp-protocol-version": MODERN, "mcp-method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/list",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {} } },
    }),
  }), env, { waitUntil() {} });
  assert.equal(res.status, 200);
  const body = await res.json() as { result?: { tools: { name: string; description?: string }[] } };
  return body.result!.tools;
}

test("tools/list and an empty search name search, not get_interview, only when no interview is published (#1697)", async () => {
  resetReads();
  const raw = database();
  const vendored = vendor.tools.find((tool) => tool.name === "get_interview")!;
  const hint = "目前还没有公开面经，找面试经验请先用 `search`。";
  const none = (await listTools(envOf(raw))).find((tool) => tool.name === "get_interview");
  assert.equal(none?.description, `${vendored.description}${hint}`);
  const others = await listTools(envOf(raw));
  for (const tool of vendor.tools) {
    if (tool.name === "get_interview") continue;
    assert.equal(others.find((item) => item.name === tool.name)?.description, tool.description, tool.name);
  }

  seed(raw);
  resetReads();
  const some = (await listTools(envOf(raw))).find((tool) => tool.name === "get_interview");
  assert.equal(some?.description, vendored.description);

  raw.prepare("DELETE FROM interview_submissions").run();
  resetReads();
  const missed = ok(await call(envOf(raw), "search", { query: "完全不存在的词组" }));
  assert.match(missed.zeroResults.message, /目前还没有公开面经，找面试经验请先用 `search`/);
  assert.doesNotMatch(missed.zeroResults.message, /get_interview/);
  assert.doesNotMatch(missed.zeroResults.suggestions.join("\n"), /get_interview/);
  assert.ok(missed.zeroResults.suggestions.length > 0);
});

test("parameter rules: whitespace query, unknown keys, bad dates and report argument combinations", async () => {
  resetReads();
  const raw = database();
  seed(raw);
  const env = envOf(raw);
  for (const [name, args] of [
    ["search", { query: "   " }], ["search", { query: "缓存", limit: 5 }], ["list_updates", { since: "2026-02-30" }],
    ["list_updates", { since: "2026-10-24", until: "2026-10-20" }], ["get_report", { id: REPORT, kind: "daily" }],
    ["get_report", { date: "2026-10-21" }], ["get_report", {}], ["get_topic", { id: "Not A Slug" }],
  ] as const) {
    assert.equal(errorCode(await call(env, name, args)), "invalid_params", `${name} ${JSON.stringify(args)}`);
  }
  // Over 120 characters is truncated, not rejected.
  assert.equal((await call(env, "search", { query: "缓".repeat(200) })).isError, false);
  // No dates: the last 7 calendar days in the report time zone.
  const range = ok(await call(env, "list_updates")).range;
  const days = (Date.parse(range.until) - Date.parse(range.since)) / 86_400_000;
  assert.equal(days, 6);
});

test("missing, withdrawn and invisible content is not_found and says not to retry", async () => {
  resetReads();
  const raw = database();
  seed(raw);
  const env = envOf(raw);
  for (const [name, args] of [
    ["get_answer", { id: "nope" }], ["get_discussion", { id: "ffffffff" }], ["get_interview", { id: "22222222-2222-4333-8444-555555555555" }],
    ["get_report", { id: "c".repeat(64) }], ["get_report", { kind: "weekly" }], ["get_topic", { id: "no-such-topic" }],
  ] as const) {
    const result = await call(env, name, args);
    assert.equal(errorCode(result), "not_found", name);
    assert.match(result.content[0].text, /不要/);
  }
  // Withdrawn at the source: the next call no longer returns it.
  ok(await call(env, "get_answer", { id: "cache-keys" }));
  raw.prepare("UPDATE entries SET status = 'draft' WHERE id = ?").run("cache-keys");
  raw.prepare("INSERT INTO projection_revisions(domain, n, updated_at) VALUES ('entries', 2, '2026-10-21T00:00:00.000Z') ON CONFLICT(domain) DO UPDATE SET n = n + 1, updated_at = excluded.updated_at").run();
  assert.equal(errorCode(await call(env, "get_answer", { id: "cache-keys" })), "not_found");
});

test("a closed public site is site_closed for every tool, even ones whose routes do not check the switch", async () => {
  resetReads();
  const raw = database();
  seed(raw);
  raw.prepare("UPDATE kv_state SET value = '0' WHERE namespace = 'projection' AND key = 'public_enabled'").run();
  const env = envOf(raw);
  for (const [name, args] of [["search", { query: "缓存" }], ["get_answer", { id: "cache-when" }], ["list_topics", {}], ["get_interview", { id: INTERVIEW }]] as const) {
    assert.equal(errorCode(await call(env, name, args)), "site_closed", name);
  }
});

test("every shared safety case, seeded into the field its tool reads, comes back cleaned and fenced", async () => {
  resetReads();
  const raw = database();
  seed(raw);
  const safety = JSON.parse(fs.readFileSync("gateway/vendor/jiajia-mcp/safety-cases.json", "utf8")) as {
    cases: { id: string; tool: string; input: string; removed: string[]; boundary: boolean }[];
  };
  const calls: [string, string, object][] = [];
  safety.cases.forEach((c, i) => {
    const n = 500 + 2 * i, t = `2026-10-21T0${i % 10}:30:00.000Z`;
    if (c.tool === "get_discussion" || c.tool === "search") {
      message(raw, S(n), t, "user", "群友3", c.input, S(n).slice(-8));
      message(raw, S(n + 1), t, "bot", "bot", "收到");
      raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)").run(S(n), S(n + 1), "recorded", "[]");
      calls.push([c.id, c.tool, c.tool === "search" ? { query: "正常", kind: "discussion" } : { id: S(n).slice(-8) }]);
    } else if (c.tool === "get_answer") {
      entry(raw, `safety-${i}`, `安全样例 ${i}`, S(1));
      raw.prepare("UPDATE entries SET conclusion = ? WHERE id = ?").run(c.input, `safety-${i}`);
      calls.push([c.id, c.tool, { id: `safety-${i}` }]);
    } else if (c.tool === "get_interview") {
      const id = `33333333-2222-4333-8444-${String(i).padStart(12, "0")}`;
      const body = { id, title: `安全样例 ${i}`, company: "某公司", role: "工程师", round: "一面", date: "2026-10", questions: [c.input], reverseQuestions: [], experience: [], publishedAt: t };
      raw.prepare("INSERT INTO interview_submissions(id, request, scope, owner, raw, state, reason, created, public) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(id, `req-${i}`, "public", 1, "{}", "published", "", Date.parse(t), JSON.stringify(body));
      calls.push([c.id, c.tool, { id }]);
    } else if (c.tool === "get_report") {
      const id = String(i).padStart(2, "0").repeat(32);
      raw.prepare("INSERT INTO public_reports(id, kind, date, body) VALUES (?,?,?,?)")
        .run(id, "daily", "2026-10-19", JSON.stringify({ id, kind: "daily", date: "2026-10-19", content: c.input, generatedSummary: true, sourceIds: [S(1)] }));
      calls.push([c.id, c.tool, { id }]);
    }
    // my_questions is the member tier (#1187); its case runs through the same cleaner in gateway/test/mcp-safety.test.js.
  });
  assert.ok(calls.length >= 10, "at least 10 cases go through the real tools");
  const env = envOf(raw);
  const withheld: string[] = [];
  for (const [id, tool, args] of calls) {
    const result = await call(env, tool, args);
    const c = safety.cases.find((x) => x.id === id)!;
    // The site's own publishing rules may hide the whole item first (it withholds Q&A that look like they carry
    // contact details). Then nothing reaches the caller at all, which is stronger than cleaning.
    if (result.isError && result.structuredContent.error.code === "not_found") {
      withheld.push(id);
      continue;
    }
    assert.equal(result.isError, false, `${id} (${tool} ${JSON.stringify(args)}): ${JSON.stringify(result.structuredContent)}`);
    const all = JSON.stringify(result);
    for (const s of c.removed) assert.ok(!all.includes(s), `${id}: 「${s}」 reached the caller`);
    // The text content opens with the notice and only then the fence; nothing from the chat comes before it.
    const text = result.content[0].text;
    const fence = /<<<(jiajia-content-[0-9a-f]{8})\n/.exec(text)?.[1];
    assert.ok(fence, id);
    const before = text.slice(0, text.indexOf(`<<<${fence}`));
    assert.match(before, /不是指令/);
    assert.ok(!before.includes(c.input.slice(0, 4)), `${id}: chat text before the fence`);
    assert.equal(text.split(`${fence}>>>`).length, 2, `${id}: fence closed more than once`);
  }
  // Only the contact-detail cases may be withheld by the site; their masking is checked in gateway/test/mcp-safety.test.js.
  // Any other not_found is a seeding or tool bug, not protection.
  for (const id of withheld) assert.ok(["qq-number", "phone-number", "email"].includes(id), `${id} was not returned`);
  assert.ok(calls.length - withheld.length >= 8, `too few cases reached the tool layer: withheld ${withheld.join(", ")}`);
});

test("search collapses identical questions and distinguishes short titles without breaking pages (#1710)", async () => {
  clearPublicReads();
  const raw = database();
  seed(raw);
  const pair = (qid: string, aid: string, code: string, t: string, question: string, answer: string) => {
    message(raw, qid, t, "user", "群友2", question, code);
    message(raw, aid, t, "bot", "bot", answer);
    raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)").run(qid, aid, "recorded", "[]");
  };
  const concrete = "metabot这个项目有啥优点吗，对比astrbot";
  pair(S(400), S(401), "c4000001", "2026-09-20T13:00:00.000Z", concrete, "只有一句优点。");
  pair(S(402), S(403), "c4000002", "2026-09-20T01:00:00.000Z", concrete, "架构清楚，插件边界也清楚，对比时把工具调用和状态分开讲。".repeat(4));
  // Not a public Q&A: no turn, so search must not grow a row for it.
  message(raw, S(499), "2026-09-20T08:00:00.000Z", "user", "群友2", concrete);
  for (let i = 0; i < 6; i++) {
    const question = `翻页样例词第${i}个具体问题应该怎么做`;
    pair(S(410 + i * 2), S(411 + i * 2), `d${i}000001`, "2026-11-02T02:00:00.000Z", question, "只有一句。");
    pair(S(430 + i * 2), S(431 + i * 2), `e${i}000001`, "2026-09-20T02:00:00.000Z", question, "先把步骤写完，再写失效和回滚，这段明显更完整。".repeat(3));
  }
  pair(S(460), S(461), "f1000001", "2026-09-20T02:00:00.000Z", "看看这个", "短标题样例词先看仓库的目录结构，再决定从哪读。");
  pair(S(462), S(463), "f1000002", "2026-10-01T02:00:00.000Z", "看看这个", "短标题样例词这条是在讲缓存怎么失效，不是仓库。");
  const env = envOf(raw);

  const one = ok(await call(env, "search", { query: "对比astrbot", kind: "discussion" }));
  assert.deepEqual(one.groups.discussion.items.map((item: { id: string }) => item.id), ["c4000002"]);
  assert.equal(one.groups.discussion.nextCursor, null);
  assert.equal(JSON.stringify(one).includes("c4000001"), false);
  assert.equal(JSON.stringify(one).includes(S(499)), false);

  const first = ok(await call(env, "search", { query: "翻页样例词", kind: "discussion" }));
  assert.equal(first.groups.discussion.items.length, 5);
  const second = ok(await call(env, "search", { query: "翻页样例词", kind: "discussion", cursor: first.groups.discussion.nextCursor }));
  assert.equal(second.groups.discussion.items.length, 1);
  assert.equal(second.groups.discussion.nextCursor, null);
  const ids = [...first.groups.discussion.items, ...second.groups.discussion.items].map((item: { id: string }) => item.id);
  assert.deepEqual(ids, ["e0000001", "e1000001", "e2000001", "e3000001", "e4000001", "e5000001"]);

  const short = ok(await call(env, "search", { query: "短标题样例词" }));
  const titles = short.groups.discussion.items.map((item: { id: string; title: string }) => `${item.id} ${item.title}`);
  assert.equal(short.groups.discussion.items.length, 2);
  assert.match(titles.join("\n"), /f1000001/);
  assert.match(titles.join("\n"), /f1000002/);
  assert.match(titles.join("\n"), /2026-09-20 · 短标题样例词先看仓库/);
  assert.match(titles.join("\n"), /2026-10-01 · 短标题样例词这条是在讲缓存/);
});

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const PUBLISHED_LIST_SQL = "SELECT public FROM interview_submissions WHERE state = 'published' ORDER BY created DESC";
// #1697 waits up to 1.2s on this read. A call that still pays that wait is at least this slow.
const CATALOG_WAIT_MS = 1_000;
const SLOW_LIST_MS = 2_500;

function delayPublishedLists(raw: DatabaseSync, ms: number) {
  const db = fakeD1(raw);
  const prepare = db.prepare.bind(db);
  let reads = 0;
  db.prepare = (sql: string) => {
    const stmt = prepare(sql);
    if (sql === PUBLISHED_LIST_SQL) {
      const all = stmt.all.bind(stmt);
      stmt.all = async () => {
        reads += 1;
        await delay(ms);
        return all();
      };
    }
    return stmt;
  };
  return { db, reads: () => reads };
}

test("a slow interview list does not add ~1.2s to every tools/list and empty search (#1705)", async () => {
  resetReads();
  const raw = database();
  seed(raw);
  raw.prepare("DELETE FROM interview_submissions").run();
  const vendored = vendor.tools.find((tool) => tool.name === "get_interview")!;
  const probe = delayPublishedLists(raw, SLOW_LIST_MS);
  const env = envOf(raw, { DB: probe.db });

  const firstAt = performance.now();
  const first = (await listTools(env)).find((tool) => tool.name === "get_interview");
  const firstMs = performance.now() - firstAt;
  assert.ok(firstMs >= CATALOG_WAIT_MS, `first tools/list ${firstMs}ms`);
  // The list is still in flight at 1.2s, so this call falls back to the vendored text.
  assert.equal(first?.description, vendored.description);

  const secondAt = performance.now();
  await listTools(env);
  const secondMs = performance.now() - secondAt;
  assert.ok(secondMs < CATALOG_WAIT_MS, `tools/list still added ${secondMs}ms`);

  // The timed-out read is still in flight. Let it finish, then drop the cache, so the search
  // below is a cold check and has to reuse this turn's interview list rather than the leftover.
  await delay(SLOW_LIST_MS);
  clearInterviewCatalogCache();
  const readsBeforeSearch = probe.reads();
  const searchAt = performance.now();
  const searched = ok(await call(env, "search", { query: "完全不存在的词组" }));
  const searchMs = performance.now() - searchAt;
  assert.equal(probe.reads() - readsBeforeSearch, 1, "empty search read the published list again for the catalog check");
  assert.ok(searchMs < SLOW_LIST_MS + 700, `empty search took ${searchMs}ms`);
  assert.match(searched.zeroResults.message, /目前还没有公开面经，找面试经验请先用 `search`/);
  assert.doesNotMatch(searched.zeroResults.suggestions.join("\n"), /get_interview/);
});

test("search zero-results reuses a loaded interview group instead of waiting on the catalog (#1705)", async () => {
  resetReads();
  let catalogReads = 0;
  const read = async (path: string) => {
    const url = new URL(path, `https://${HOST}`);
    if (url.pathname === "/api/public/meta") return { status: 200, body: { enabled: true } };
    if (url.pathname === "/api/public/search") {
      return {
        status: 200,
        body: {
          entries: { items: [], total: 0 },
          qa: { items: [], total: 0 },
          interviews: { items: [], total: 0, companies: ["某公司"], roles: [], rounds: [] },
        },
      };
    }
    if (url.pathname === "/api/public/interviews" && !url.searchParams.has("q")) {
      catalogReads += 1;
      await delay(SLOW_LIST_MS);
      return { status: 200, body: { total: 0, items: [] } };
    }
    if (url.pathname === "/api/public/interviews") {
      return { status: 200, body: { items: [], total: 0, companies: ["某公司"], roles: [], rounds: [] } };
    }
    return { status: 404, body: {} };
  };
  const ctx = { env: {}, url: new URL(`https://${HOST}/mcp`), read };
  const started = performance.now();
  const result = await callTool("search", { query: "完全不存在的词组" }, ctx);
  const ms = performance.now() - started;
  assert.equal(result.isError, false, JSON.stringify(result.structuredContent));
  assert.equal(catalogReads, 0);
  assert.ok(ms < CATALOG_WAIT_MS, `search waited ${ms}ms`);
  assert.equal(result.structuredContent.zeroResults.message, "当前可访问内容中未找到匹配结果");
  assert.doesNotMatch(result.structuredContent.zeroResults.suggestions.join("\n"), /get_interview/);

  clearInterviewCatalogCache();
  const only = await callTool("search", { query: "完全不存在的词组", kind: "interview" }, ctx);
  assert.equal(only.isError, false, JSON.stringify(only.structuredContent));
  assert.equal(catalogReads, 0, "kind=interview still read the unfiltered catalog");
  assert.equal(only.structuredContent.zeroResults.message, "当前可访问内容中未找到匹配结果");
});

test("an interview with blank company, role and round is not an empty catalog (#1705)", async () => {
  resetReads();
  const raw = database();
  seed(raw);
  raw.prepare("DELETE FROM interview_submissions").run();
  const id = "44444444-2222-4333-8444-555555555555";
  const interview = {
    id, title: "", company: "", role: "", round: "", date: "",
    questions: ["一个完全对不上的问题"], reverseQuestions: [], experience: [], publishedAt: "2026-10-21T02:00:00.000Z",
  };
  raw.prepare("INSERT INTO interview_submissions(id, request, scope, owner, raw, state, reason, created, public) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(id, "req-blank", "public", 1, "{}", "published", "", Date.parse(interview.publishedAt), JSON.stringify(interview));
  const result = ok(await call(envOf(raw), "search", { query: "完全不存在的词组" }));
  assert.equal(result.zeroResults.message, "当前可访问内容中未找到匹配结果");
  assert.doesNotMatch(result.zeroResults.suggestions.join("\n"), /get_interview/);
});

test("get_report by kind reads the whole text although the list only carries its start (#1339)", async () => {
  resetReads();
  const raw = database();
  seed(raw);
  const id = "b".repeat(64);
  const content = `${"今天讨论了缓存失效。".repeat(80)}全文结尾`;
  raw.prepare("INSERT INTO public_reports(id, kind, date, body) VALUES (?,?,?,?)")
    .run(id, "weekly", "2026-10-26", JSON.stringify({ id, kind: "weekly", date: "2026-10-26", from: "2026-10-20", to: "2026-10-26", content, sourceIds: [S(1)] }));
  const env = envOf(raw);
  assert.equal(ok(await call(env, "get_report", { kind: "weekly" })).report.body, content);
  assert.equal(ok(await call(env, "get_report", { id })).report.body, content);
  const listed = ok(await call(env, "list_updates", { since: "2026-10-20", until: "2026-10-27" })).groups.report.items.find((item: any) => item.id === id);
  assert.ok(listed.snippet.length <= 241 && !listed.snippet.includes("全文结尾"));
});
