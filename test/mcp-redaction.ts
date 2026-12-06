// #1538: offline redaction spot check for what /mcp returns (synthetic data, no network, no model, no real QQ).
// #1512 (topic intro with QQ and group numbers) and #1513 (nicknames in entry titles, conclusions, points and topic
// names) are the two known public-route gaps; this asserts what an external agent actually receives from every tool
// that carries those fields. Pattern: no original nickname, no 5+ digit run, no email, no phone number.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mkTmp } from "./tmp-dir.ts";

const root = mkTmp("qq-mcp-redaction-");
process.env.QQBOT_CONFIG_DIR = path.join(root, "config");
process.env.QQBOT_DASHBOARD_DATA_DIR = path.join(root, "dashboard");
fs.mkdirSync(process.env.QQBOT_CONFIG_DIR, { recursive: true });

const { fakeD1 } = await import("./fake-d1.js");
const { clearPublicReads } = await import("../gateway/worker/route-table.js");
const { ACCOUNT_ENV, addAccount, keyOf } = await import("./mcp-account-fixture.js");
const worker = (await import("../gateway/worker/index.js")).default;
const { handleMcp } = await import("../gateway/worker/mcp.js");
const { handleAgent } = await import("../gateway/worker/web-agent.js");
const { publicReader } = await import("../gateway/worker/public-read.js");
const { dispatchEdgeRoute } = await import("../gateway/worker/edge-routes.js");

const HOST = "mcp.example";
const MODERN = "2026-07-28";
const S = (n: number) => n.toString(16).padStart(24, "0");
const NICK = "合成昵称甲乙";
const NICK2 = "SyntheticNick";
// Synthetic and fake: reserved example domain, a number range that is not a real phone or QQ.
const QQ_NO = "10000001", GROUP_NO = "20000002", BARE_NO = "30000003", EMAIL = "someone@mail.example", PHONE = "13800138000";
const ME = { id: "u-redact", letter: "r" };

function database() {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys=ON");
  for (const file of fs.readdirSync("gateway/migrations").filter((name) => name.endsWith(".sql")).sort()) {
    raw.exec(fs.readFileSync(path.join("gateway/migrations", file), "utf8"));
  }
  return raw;
}

function seed(raw: DatabaseSync) {
  raw.prepare("INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('projection', 'public_enabled', '1', '2026-10-20T00:00:00.000Z')").run();
  raw.prepare("INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?)").run(
    "leaky-topic", `${NICK}的专题`, `欢迎加群 ${GROUP_NO} 交流，QQ：${QQ_NO}，邮箱 ${EMAIL}，电话 ${PHONE}，${NICK2} 维护`, null, 0,
    "2026-10-20T00:00:00.000Z", "2026-10-20T00:00:00.000Z",
  );
  raw.prepare("INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
    .run("leaky-topic-s0", `${NICK}的入门`, "", "leaky-topic", 0, "2026-10-20T00:00:00.000Z", "2026-10-20T00:00:00.000Z");
  raw.prepare("INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
    .run("leaky-topic-s1", "进阶", "", "leaky-topic", 1, "2026-10-20T00:00:00.000Z", "2026-10-20T00:00:00.000Z");
  raw.prepare("INSERT INTO dashboard_pseudonyms(hash, seq, nick) VALUES (?, ?, ?)").run("b".repeat(16), 1, NICK);
  raw.prepare("INSERT INTO dashboard_pseudonyms(hash, seq, nick) VALUES (?, ?, ?)").run("c".repeat(16), 2, NICK2);
  raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(S(1), "2026-10-21T01:00:00.000Z", "user", "群友1", "缓存失效怎么设计");
  raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(S(2), "2026-10-21T01:01:00.000Z", "bot", "bot", "先按读写比例选缓存策略");
  raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)").run(S(1), S(2), "recorded", "[]");
  raw.prepare("INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id, qa_code) VALUES (?,?,?,?,?,1,?)").run(S(1), "2026-10-21T01:00:00.000Z", "user", "群友1", "缓存失效怎么设计", "0a1b2c3d");
  addEntry(raw, "nick-entry", `${NICK}教你缓存`, `${NICK2}的结论：先测量`, [`${NICK}说先测量`],
    { sides: [{ label: `${NICK}的看法`, reasons: [`${NICK2}认为省钱`] }], consensus: `${NICK}和${NICK2}都同意` });
  // Contact details inside an entry: the site's publish rule may drop the whole entry (then the tool says not_found), and
  // whatever does come back must still be masked.
  addEntry(raw, "contact-entry", `缓存联系方式 QQ：${QQ_NO}`, `加群 ${GROUP_NO}，${EMAIL}，${PHONE}`, [`联系 QQ：${QQ_NO}`, `群号：${GROUP_NO}`], null);
}

function addEntry(raw: DatabaseSync, id: string, title: string, conclusion: string, points: string[], discussion: object | null) {
  raw.prepare(`INSERT INTO entries(id, title, conclusion, points, type, discussion, topic_id, step, as_of, may_expire, status, featured, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, title, conclusion, JSON.stringify(points), "method", discussion ? JSON.stringify(discussion) : null,
    "leaky-topic", 0, "2026-10-20", 0, "published", 1, "2026-10-20T00:00:00.000Z", "2026-10-21T00:00:00.000Z",
  );
  raw.prepare("INSERT INTO entry_sources(entry_id, source_id) VALUES (?, ?)").run(id, S(1));
  raw.prepare("INSERT INTO entry_revisions(entry_id, at, summary) VALUES (?,?,?)").run(id, "2026-10-20T00:00:00.000Z", "初稿");
}

function envOf(raw: DatabaseSync) {
  addAccount(raw, ME);
  return {
    DB: fakeD1(raw), ALLOWED_HOSTS: HOST, MCP_ENABLED: "1", MCP_TRIAL_VERSIONS: MODERN, TUNNEL_OFFLINE: "1",
    MCP_CLIENT_HASH_KEY: "synthetic-test-key-never-used-in-production", ...ACCOUNT_ENV,
    EDGE_ROUTES: "public-entries,public-projection,public-forms,public-search",
  };
}

const request = (name: string, args: object) => new Request(`https://${HOST}/mcp`, {
  method: "POST",
  headers: {
    "content-type": "application/json", accept: "application/json, text/event-stream", "x-real-ip": "203.0.113.21",
    authorization: `Bearer ${keyOf(ME.letter)}`, "mcp-protocol-version": MODERN, "mcp-method": "tools/call", "mcp-name": name,
  },
  body: JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name, arguments: args, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {} } },
  }),
});

async function call(env: object, name: string, args: object = {}) {
  const res = await worker.fetch(request(name, args), env, { waitUntil() {} });
  assert.equal(res.status, 200, name);
  return JSON.stringify((await res.json()).result);
}

/** ask with a synthetic model reply: the web agent's real route, no network, no model. */
async function ask(env: any, reply: string) {
  const memory = { recent: async () => "", latest: async () => [], add: async () => {} };
  const waits: Promise<unknown>[] = [];
  const res = await handleMcp(request("ask", { question: "缓存怎么设计？" }), env, { waitUntil: (p: Promise<unknown>) => waits.push(p) }, {
    chat: (req: Request, bindings: any) => handleAgent(req, bindings, { ask: (async () => ({ text: reply })) as any, qqMemory: memory as any }),
    readerFor: (acct: any) => publicReader({ origin: `https://${HOST}`, env, clientIp: "203.0.113.21", dispatch: dispatchEdgeRoute, proxy: async () => new Response("no", { status: 502 }), account: acct }),
  });
  await Promise.all(waits);
  assert.equal(res.status, 200, "ask");
  return (await res.json()).result;
}

const LEAKS: [string, RegExp][] = [
  ["5+ digit run", /\d{5,}/],
  ["email", /[\w.+-]+@[\w-]+\.[\w.-]+/],
  ["phone", /1[3-9]\d{9}/],
];
const NICKNAMES = new RegExp(`${NICK}|${NICK2}`);

// Every tool that carries the fields of #1512 / #1513.
const CALLS: [string, object][] = [
  ["search", { query: "缓存" }],
  ["get_answer", { id: "nick-entry" }],
  ["get_answer", { id: "contact-entry" }],
  ["list_updates", { since: "2026-10-20", until: "2026-10-24" }],
  ["list_topics", {}],
  ["get_topic", { id: "leaky-topic" }],
  ["get_discussion", { id: "0a1b2c3d" }],
];

async function result(tool: string, args: object) {
  clearPublicReads();
  const raw = database();
  seed(raw);
  // The random boundary id is hex and can hold five digits by chance; it is not content.
  return (await call(envOf(raw), tool, args)).replace(/jiajia-content-[0-9a-f]{8}/g, "jiajia-content-FENCE");
}

for (const [tool, args] of CALLS) {
  test(`${tool} ${JSON.stringify(args)}: no 5+ digit number, email or phone reaches an agent (#1512)`, async () => {
    const out = await result(tool, args);
    for (const [what, pattern] of LEAKS) assert.ok(!pattern.test(out), `${tool} leaks a ${what}: ${out.match(pattern)?.[0]}`);
  });
}

test("the topic tools do answer with the intro, so the checks above are not vacuous", async () => {
  const out = await result("get_topic", { id: "leaky-topic" });
  assert.match(out, /欢迎加群 \[已打码\] 交流/);
  assert.match(out, /邮箱已打码/);
  assert.match(out, /手机号已打码/);
});

// #1513, #1547: the public routes still return nicknames in titles, conclusions and topic names; callTool replaces them
// with the site's nickname table before the result leaves (mcp-tools.js nicknamePass).
for (const [tool, args] of CALLS) {
  test(`${tool} ${JSON.stringify(args)}: no original nickname reaches an agent (#1513)`, async () => {
    const out = await result(tool, args); assert.ok(!NICKNAMES.test(out), `${tool} leaks a nickname: ${out.match(NICKNAMES)?.[0]} in ${out.slice(0, 600)}`);
  });
}

// #1547: the nickname pass also covers nicknames the site's own rule skips (two capitals, ASCII), and fails closed.
test("strictMaps replaces every table nickname of 4+ characters but not digits, account-like ids or common words", async () => {
  const { strictMaps } = await import("../src/dashboard/nicknames.ts");
  const { nicknameMaps } = await import("../gateway/worker/public-projection-route.js");
  const maps = strictMaps(nicknameMaps(
    [{ label: "群友1" }, { label: "群友2" }, { label: "群友3" }, { label: "群友4" }],
    undefined,
    [{ label: "群友1", nick: "SyntheticNick" }, { label: "群友2", nick: "12345678" }, { label: "群友3", nick: "go" }, { label: "群友4", nick: "合成昵称甲乙" }],
  ));
  const shown = maps.toDisplay.map(([nick]) => nick);
  assert.ok(shown.includes("SyntheticNick") && shown.includes("合成昵称甲乙"));
  assert.ok(!shown.includes("12345678") && !shown.includes("go"));
  assert.equal(maps.strict, true);
});

// Scout 复测用的编造昵称：白桃、石榴樱、Bob、ab12 会换；夹、XY、a_1、Azure、test 不换。
// 同意页和 /mcp「发言人」必须按 strictMaps 的结果说，不能再写「不足 4 个字符一律不换」或「不给昵称」。
test("consent copy and the speaker note match strictMaps (#1611)", async () => {
  const { MCP_CONSENT_COPY } = await import("../gateway/worker/mcp-consent-copy.js");
  const { MCP_PRIVACY_NOTES } = await import("../gateway/lib/mcp-privacy-notes.js");
  const { strictMaps, pseudonymizeText } = await import("../src/dashboard/nicknames.ts");
  const { nicknameMaps } = await import("../gateway/worker/public-projection-route.js");
  const changed = ["白桃", "石榴樱", "Bob", "ab12"];
  const kept = ["夹", "XY", "a_1", "Azure", "test"];
  const rows = [...changed, ...kept].map((nick, i) => ({ label: `群友${i + 1}`, nick }));
  const maps = strictMaps(nicknameMaps(rows.map((row) => ({ label: row.label })), undefined, rows));
  for (const nick of changed) assert.match(pseudonymizeText(nick, maps), /^群友/, nick);
  for (const nick of kept) assert.equal(pseudonymizeText(nick, maps), nick, nick);

  const read = MCP_CONSENT_COPY.read;
  assert.equal(read.includes("一律换成化名"), false);
  assert.equal(read.includes("不足 4 个字符或是常见英文词的昵称不换"), false);
  assert.match(read, /不含英文和数字、两个字及以上的中文昵称会换/);
  assert.match(read, /一个大写字母开头、后面至少两个小写字母/);
  assert.match(read, /至少三个字母的全小写或全大写，以及带空格的人名，且不是常见英文词/);
  assert.match(read, /其余满 4 个字符、又不是纯数字、像 QQ 号的数字或常见英文词的也会换/);
  assert.match(read, /单字、不足 4 个字符又不像上述中文名或英文人名的、纯数字、像 QQ 号的数字和常见英文词不换/);

  const speakers = MCP_PRIVACY_NOTES.find((note) => note.key === "speakers")!.text;
  assert.equal(speakers.includes("不给昵称"), false);
  assert.match(speakers, /「群友 X」或本人开启的署名/);
  assert.match(speakers, /单字、不像中文名或英文人名的短昵称，以及常见英文词会留下/);
  assert.match(speakers, /不给 QQ 号、邮箱/);
});

test("a missing nickname table never lets a nickname through", async () => {
  clearPublicReads();
  const raw = database();
  seed(raw);
  const env = envOf(raw);
  raw.exec("DROP TABLE dashboard_pseudonyms");
  clearPublicReads();
  const out = await call(env, "list_topics", {});
  assert.doesNotMatch(out, NICKNAMES);
});

// The ask reply's source links carry titles taken from entry titles and question text (the web agent's search results):
// the title is content, only the url is structure.
test("ask: source titles are pseudonymized and masked like the answer text, the url stays as given", async () => {
  clearPublicReads();
  const raw = database();
  seed(raw);
  const result = await ask(envOf(raw), `看这条。\n\n来源：\n[${NICK}教你缓存 QQ ${QQ_NO}](https://${HOST}/a/nick-entry)`);
  assert.equal(result.isError, false, JSON.stringify(result));
  const [source] = result.structuredContent.answer.sources;
  assert.equal(source.url, `https://${HOST}/a/nick-entry?utm_source=mcp`);
  assert.match(source.title, /^群友 ?\d+教你缓存 QQ \[已打码\]$/);
  const out = JSON.stringify(result);
  assert.ok(!NICKNAMES.test(out), `ask leaks a nickname: ${out.match(NICKNAMES)?.[0]}`);
  assert.ok(!out.includes(QQ_NO), "ask leaks the QQ number");
});

test("the pseudonym replaces the nickname (not a deletion), so the nickname checks are not vacuous", async () => {
  assert.match(await result("get_answer", { id: "nick-entry" }), /群友 ?\d+教你缓存/);
  assert.match(await result("get_topic", { id: "leaky-topic" }), /群友 ?\d+的专题/);
});

test("text without a nickname is returned as written (no NFKC rewrite of the ellipsis or full-width marks)", async () => {
  const raw = database();
  seed(raw);
  raw.prepare("UPDATE topic_nodes SET intro = ? WHERE id = 'leaky-topic'").run("省略号…和全角（括号）原样");
  clearPublicReads();
  const out = await call(envOf(raw), "list_topics", {});
  assert.ok(out.includes("省略号…和全角（括号）原样"), out.slice(0, 400));
  assert.ok(!out.includes("..."));
});
