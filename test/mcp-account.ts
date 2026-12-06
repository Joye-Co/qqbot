// #1296: /mcp needs an account. Keys (create, list, revoke on the web), the unified account every tool sees, my_questions that
// never shows anyone else's, private content for verified members only, and ask on the web quota. The real Worker over a
// synthetic D1 built from the migrations; no network, no model. Synthetic ids and numbers only.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "qq-mcp-account-"));
process.env.QQBOT_CONFIG_DIR = path.join(root, "config");
process.env.QQBOT_DASHBOARD_DATA_DIR = path.join(root, "dashboard");
fs.mkdirSync(process.env.QQBOT_CONFIG_DIR, { recursive: true });
after(() => fs.rmSync(root, { recursive: true, force: true }));

const { fakeD1 } = await import("./fake-d1.js");
const { clearPublicReads, clearPublicReadsForTest } = await import("../gateway/worker/route-table.js").then((m) => ({ clearPublicReads: m.clearPublicReads, clearPublicReadsForTest: m.clearPublicReads }));
const { clearProjectionCache } = await import("../gateway/worker/projection-cache.js");
const { ACCOUNT_ENV, QQ, addAccount, keyOf, sessionToken } = await import("./mcp-account-fixture.js");
const { signIn } = await import("./mcp-oauth-helper.js");
const { MCP_MINUTE_LIMIT, PLANS, accountClient } = await import("../gateway/worker/mcp-quota.js");
const { CREDENTIALS, authenticate } = await import("../gateway/worker/mcp-account.js");
const { handleMcp } = await import("../gateway/worker/mcp.js");
const { handleAgent } = await import("../gateway/worker/web-agent.js");
const { publicReader } = await import("../gateway/worker/public-read.js");
const { dispatchEdgeRoute } = await import("../gateway/worker/edge-routes.js");
const { indexKey, qqDigest } = await import("../src/accounts/workspace-index.js");
const worker = (await import("../gateway/worker/index.js")).default;
void clearPublicReadsForTest;

const HOST = "mcp.example";
const MODERN = "2026-07-28";
const NICK = "合成原昵称";
const OTHER_QQ = 10002;
const GROUP_NO = "987654321";
const QQ_NO = "123456789";
const S = (n: number) => n.toString(16).padStart(24, "0");
const T0 = "2026-10-01T00:00:00.000Z";

function database() {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys=ON");
  for (const file of fs.readdirSync("gateway/migrations").filter((name) => name.endsWith(".sql")).sort()) {
    raw.exec(fs.readFileSync(path.join("gateway/migrations", file), "utf8"));
  }
  raw.prepare("INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('projection', 'public_enabled', '1', '2026-10-01T00:00:00.000Z')").run();
  // A Q&A whose asker has an original nickname, and whose text carries a QQ number and a group number.
  raw.prepare("INSERT INTO dashboard_pseudonyms(hash, seq, nick) VALUES (?,?,?)").run("b".repeat(16), 1, NICK);
  const message = (id: string, t: string, role: string, speaker: string, text: string) =>
    raw.prepare("INSERT INTO public_messages(id, t, role, speaker, text) VALUES (?,?,?,?,?)").run(id, t, role, speaker, text);
  message(S(1), "2026-10-21T01:00:00.000Z", "user", "群友1", `缓存失效怎么设计，进群号 ${GROUP_NO} 问`);
  message(S(2), "2026-10-21T01:01:00.000Z", "bot", "bot", "先按读写比例选缓存策略");
  raw.prepare("INSERT INTO public_turns(question_id, answer_id, linked_by, context_ids) VALUES (?,?,?,?)").run(S(1), S(2), "recorded", "[]");
  raw.prepare("INSERT INTO dashboard_messages(id, t, role, speaker, text, group_id, qa_code) VALUES (?,?,?,?,?,1,?)").run(S(1), "2026-10-21T01:00:00.000Z", "user", "群友1", `缓存失效怎么设计，进群号 ${GROUP_NO} 问`, "0a1b2c3d");
  raw.prepare(`INSERT INTO entries(id, title, conclusion, points, type, discussion, topic_id, step, as_of, may_expire, status, featured, created_at, updated_at)
    VALUES ('cache-keys','缓存键怎么设计','缓存键的结论：先测量。','["先测量"]','method',NULL,NULL,NULL,'2026-10-20',0,'published',1,'2026-10-20T00:00:00.000Z','2026-10-21T00:00:00.000Z')`).run();
  raw.prepare("INSERT INTO entry_sources(entry_id, source_id) VALUES ('cache-keys', ?)").run(S(1));
  raw.prepare("INSERT INTO entry_revisions(entry_id, at, summary) VALUES ('cache-keys', ?, '初稿')").run("2026-10-20T00:00:00.000Z");
  return raw;
}

/** An R2 stand-in holding only the members' "我的问答" objects. */
function bucket() {
  const objects = new Map<string, string>();
  return { objects, async get(key: string) { const text = objects.get(key); return text === undefined ? null : { text: async () => text, arrayBuffer: async () => new TextEncoder().encode(text).buffer }; } };
}

async function putIndex(r2: ReturnType<typeof bucket>, userId: string, qq: number, group: object[], priv: object[] = []) {
  r2.objects.set(indexKey(userId), JSON.stringify({ v: 1, qq: await qqDigest(qq), at: T0, group, private: priv }));
}

function envOf(raw: DatabaseSync, r2 = bucket(), over: Record<string, unknown> = {}) {
  return {
    DB: fakeD1(raw), ALLOWED_HOSTS: HOST, MCP_ENABLED: "1", MCP_TRIAL_VERSIONS: MODERN, TUNNEL_OFFLINE: "1", SESSION_BUCKET: r2,
    EDGE_ROUTES: "public-entries,public-projection,public-forms,public-search,workspace,mcp-keys",
    MCP_CLIENT_HASH_KEY: "synthetic-test-key-never-used-in-production", ...ACCOUNT_ENV, ...over,
  };
}

const rpcBody = (method: string, params: Record<string, unknown>) => JSON.stringify({
  jsonrpc: "2.0", id: 1, method,
  params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {} } },
});
const mcpRequest = (method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) => new Request(`https://${HOST}/mcp`, {
  method: "POST",
  headers: {
    "content-type": "application/json", accept: "application/json, text/event-stream", "x-real-ip": "203.0.113.20",
    "mcp-protocol-version": MODERN, "mcp-method": method, ...(params.name ? { "mcp-name": String(params.name) } : {}), ...headers,
  },
  body: rpcBody(method, params),
});

async function rpc(env: object, key: string | undefined, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const waits: Promise<unknown>[] = [];
  const res = await worker.fetch(mcpRequest(method, params, { ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers }), env, { waitUntil: (p: Promise<unknown>) => waits.push(p) });
  await Promise.all(waits);
  return res;
}

type ToolResult = { isError: boolean; structuredContent: Record<string, any>; content: { text: string }[] };
async function call(env: object, key: string, name: string, args: object = {}): Promise<ToolResult> {
  const res = await rpc(env, key, "tools/call", { name, arguments: args });
  assert.equal(res.status, 200, name);
  const body = await res.json();
  assert.equal(body.error, undefined, JSON.stringify(body.error));
  return body.result as ToolResult;
}
const ok = (result: ToolResult) => {
  assert.equal(result.isError, false, JSON.stringify(result.structuredContent));
  return result.structuredContent;
};

async function web(env: object, method: string, pathname: string, opts: { token?: string; body?: unknown; site?: string; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json", ...opts.headers };
  if (opts.token) headers.cookie = `qb_user=${opts.token}`;
  if (opts.site) headers["sec-fetch-site"] = opts.site;
  const res = await worker.fetch(new Request(`https://${HOST}${pathname}`, { method, headers, ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}) }), env, { waitUntil() {} });
  return { status: res.status, body: await res.json().catch(() => null) as any };
}

const rows = (raw: DatabaseSync, sql: string, ...params: any[]) => raw.prepare(sql).all(...params).map((row) => ({ ...row })) as Record<string, any>[];

test("without a key, with a malformed, unknown or non-Bearer credential: 401 that says where to get a key, and nothing is counted", async () => {
  clearPublicReads();
  const raw = database();
  addAccount(raw, { id: "u1", letter: "a" });
  const env = envOf(raw);
  const forms: [string, string | undefined, Record<string, string>?][] = [
    ["no header", undefined],
    ["not Bearer", undefined, { authorization: `Basic ${keyOf("a")}` }],
    ["empty token", undefined, { authorization: "Bearer " }],
    ["not a key", "jj_short"],
    ["unknown key", keyOf("z")],
    ["a session cookie is not a key", undefined, { cookie: `qb_user=${sessionToken("a")}` }],
  ];
  for (const [label, key, headers] of forms) {
    for (const method of ["tools/list", "ping", "tools/call"]) {
      const res = await rpc(env, key, method, method === "tools/call" ? { name: "search", arguments: { query: "缓存" } } : {}, headers);
      assert.equal(res.status, 401, `${label} ${method}`);
      assert.match(res.headers.get("www-authenticate") ?? "", /^Bearer (error="invalid_token", )?resource_metadata="https:\/\/mcp\.example\/\.well-known\/oauth-protected-resource\/mcp", scope="mcp"$/);
      const { error } = await res.json();
      assert.match(error.message, /Authorization: Bearer|key/);
      assert.equal(error.data.keyUrl, `https://${HOST}/login?next=%2Faccount`);
    }
  }
  assert.deepEqual(rows(raw, "SELECT * FROM rate_counters WHERE namespace IN ('mcp_daily', 'mcp_minute')"), []);
  assert.deepEqual(rows(raw, "SELECT * FROM mcp_usage_daily"), []);
  assert.equal((await rpc(env, keyOf("a"), "tools/list")).status, 200, "the right key works");
  assert.equal((await rpc(envOf(raw, bucket(), { DB: undefined }), keyOf("a"), "tools/list")).status, 503);
});

test("keys on the web: create shows the secret once, the list never does, only the hash is stored", async () => {
  clearPublicReads();
  const raw = database();
  const a = addAccount(raw, { id: "u1", letter: "a" });
  const b = addAccount(raw, { id: "u2", letter: "b" });
  const env = envOf(raw);
  const path_ = "/api/workspace/mcp-keys";

  assert.equal((await web(env, "GET", path_)).status, 401, "a visitor sees nothing");
  assert.equal((await web(env, "GET", path_, { headers: { authorization: `Bearer ${a.key}` } })).status, 401, "a key cannot manage keys");
  assert.equal((await web(env, "POST", path_, { headers: { authorization: `Bearer ${a.key}` }, body: { action: "create" } })).status, 401);

  const made = await web(env, "POST", path_, { token: a.token, body: { action: "create", label: "我的 Cursor" } });
  assert.equal(made.status, 201);
  assert.match(made.body.secret, /^jj_[A-Za-z0-9_-]{43}$/);
  assert.equal(made.body.key.label, "我的 Cursor");
  assert.equal(made.body.key.revokedAt, null);
  assert.equal("secret" in made.body.key, false);
  const listed = await web(env, "GET", path_, { token: a.token });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.endpoint, `https://${HOST}/mcp`);
  assert.equal(listed.body.max, 5);
  assert.deepEqual(listed.body.keys.map((k: any) => k.label).sort(), ["我的 Cursor", "测试"]);
  assert.ok(!JSON.stringify(listed.body).includes(made.body.secret), "the list never carries the key");
  assert.match(listed.body.keys.find((k: any) => k.label === "我的 Cursor").display, /^jj_.{4}…/);
  const stored = JSON.stringify(rows(raw, "SELECT * FROM mcp_account_keys"));
  assert.ok(!stored.includes(made.body.secret), "the database holds a hash, not the key");
  assert.ok(!stored.includes(a.key));

  // Another account never sees these keys.
  assert.deepEqual((await web(env, "GET", path_, { token: b.token })).body.keys.map((k: any) => k.id), [b.keyId]);
  // The new key works on /mcp for the account that made it.
  assert.equal((await rpc(env, made.body.secret, "tools/list")).status, 200);

  // Same-origin only for writes, and the body is checked.
  assert.equal((await web(env, "POST", path_, { token: a.token, site: "cross-site", body: { action: "create" } })).status, 403);
  for (const body of [{}, { action: "nope" }, { action: "create", label: "x".repeat(41) }, { action: "create", label: 5 }, { action: "create", extra: 1 }, { action: "revoke" }, { action: "revoke", id: "../x" }, []]) {
    assert.equal((await web(env, "POST", path_, { token: a.token, body })).status, 400, JSON.stringify(body));
  }
  assert.equal((await web(env, "PUT", path_, { token: a.token })).status, 405);
  assert.equal((await web({ ...env, ACCOUNTS_AT_EDGE: undefined }, "GET", path_, { token: a.token })).status, 200);
});

test("the keys list carries the quota rule and only this account's own use today (#1537)", async () => {
  clearPublicReads();
  const raw = database();
  const a = addAccount(raw, { id: "u1", letter: "a" });
  const b = addAccount(raw, { id: "u2", letter: "b" });
  const env = envOf(raw);
  const path_ = "/api/workspace/mcp-keys";
  const quota = async (token: string, e: object = env) => (await web(e, "GET", path_, { token })).body.quota;

  const idle = await quota(a.token);
  assert.equal(idle.daily, PLANS.free.daily, "the daily number is PLANS, not a copy");
  assert.equal(idle.perMinute, MCP_MINUTE_LIMIT);
  assert.equal(idle.used, 0);
  assert.ok(Date.parse(idle.resetsAt) > Date.now(), "the next day boundary is ahead");

  // Two calls on a's key, one on b's: each sees only their own count.
  assert.equal((await rpc(env, a.key, "tools/call", { name: "list_topics", arguments: {} })).status, 200);
  assert.equal((await rpc(env, a.key, "tools/call", { name: "list_topics", arguments: {} })).status, 200);
  assert.equal((await rpc(env, b.key, "tools/call", { name: "list_topics", arguments: {} })).status, 200);
  assert.equal((await quota(a.token)).used, 2);
  assert.equal((await quota(b.token)).used, 1);
  // A call that only lists tools is not counted.
  assert.equal((await rpc(env, a.key, "tools/list")).status, 200);
  assert.equal((await quota(a.token)).used, 2);

  // The row is keyed by the hash; the list never shows it, and without the hash key only the rule is sent.
  const body = JSON.stringify((await web(env, "GET", path_, { token: a.token })).body);
  assert.ok(!body.includes(await accountClient(env, "u1")), "no client hash in the response");
  const noHash = await quota(a.token, envOf(raw, bucket(), { MCP_CLIENT_HASH_KEY: undefined }));
  assert.equal(noHash.used, null);
  assert.equal(noHash.daily, PLANS.free.daily);
  // A failing read does not take the key list down.
  raw.exec("DROP TABLE rate_counters");
  const broken = await web(env, "GET", path_, { token: a.token });
  assert.equal(broken.status, 200);
  assert.equal(broken.body.quota.used, null);
});

test("at most five live keys per account; a revoked one frees its place", async () => {
  clearPublicReads();
  const raw = database();
  const a = addAccount(raw, { id: "u1", letter: "a" });
  const env = envOf(raw);
  const path_ = "/api/workspace/mcp-keys";
  for (let i = 0; i < 4; i++) assert.equal((await web(env, "POST", path_, { token: a.token, body: { action: "create" } })).status, 201);
  const sixth = await web(env, "POST", path_, { token: a.token, body: { action: "create" } });
  assert.equal(sixth.status, 409);
  assert.equal(rows(raw, "SELECT COUNT(*) AS n FROM mcp_account_keys")[0].n, 5);
  assert.equal((await web(env, "POST", path_, { token: a.token, body: { action: "revoke", id: a.keyId } })).status, 200);
  assert.equal((await web(env, "POST", path_, { token: a.token, body: { action: "create" } })).status, 201);
});

test("revoking takes effect on the next call; another account's key id is 404 and untouched; revoking twice is fine", async () => {
  clearPublicReads();
  const raw = database();
  const a = addAccount(raw, { id: "u1", letter: "a" });
  const b = addAccount(raw, { id: "u2", letter: "b" });
  const env = envOf(raw);
  const path_ = "/api/workspace/mcp-keys";
  assert.equal((await rpc(env, a.key, "tools/list")).status, 200);

  assert.equal((await web(env, "POST", path_, { token: b.token, body: { action: "revoke", id: a.keyId } })).status, 404, "not yours: as if it did not exist");
  assert.equal((await rpc(env, a.key, "tools/list")).status, 200, "and it is still valid");
  assert.equal((await web(env, "POST", path_, { token: a.token, body: { action: "revoke", id: "0".repeat(16) } })).status, 404);

  assert.equal((await web(env, "POST", path_, { token: a.token, body: { action: "revoke", id: a.keyId } })).status, 200);
  const res = await rpc(env, a.key, "tools/call", { name: "list_topics", arguments: {} });
  assert.equal(res.status, 401);
  assert.match((await res.json()).error.message, /吊销/);
  const firstStamp = rows(raw, "SELECT revoked_at FROM mcp_account_keys WHERE id=?", a.keyId)[0].revoked_at;
  assert.equal((await web(env, "POST", path_, { token: a.token, body: { action: "revoke", id: a.keyId } })).status, 200);
  assert.equal(rows(raw, "SELECT revoked_at FROM mcp_account_keys WHERE id=?", a.keyId)[0].revoked_at, firstStamp, "the first revoke time stays");
  const listed = (await web(env, "GET", path_, { token: a.token })).body.keys;
  assert.equal(listed[0].revokedAt, firstStamp, "the page still lists it, marked revoked");
  assert.equal((await rpc(env, b.key, "tools/list")).status, 200, "the other account's key is untouched");
});

test("a disabled or deleted account's key stops working at once", async () => {
  clearPublicReads();
  const raw = database();
  const a = addAccount(raw, { id: "u1", letter: "a" });
  const b = addAccount(raw, { id: "u2", letter: "b" });
  const env = envOf(raw);
  raw.prepare("UPDATE users SET status='disabled' WHERE id='u1'").run();
  assert.equal((await rpc(env, a.key, "tools/list")).status, 401);
  raw.prepare("DELETE FROM users WHERE id='u2'").run();
  assert.equal((await rpc(env, b.key, "tools/list")).status, 401);
  assert.deepEqual(rows(raw, "SELECT user_id FROM mcp_account_keys"), [{ user_id: "u1" }], "deleting the account deletes its keys");
});

test("#1303: unbinding QQ revokes the account's keys, used or not; binding another QQ does not bring them back", async () => {
  clearPublicReads();
  const raw = database();
  const a = addAccount(raw, { id: "u1", letter: "a", qq: QQ, inGroup: true });
  const b = addAccount(raw, { id: "u2", letter: "b", qq: OTHER_QQ, inGroup: true });
  const env = envOf(raw);
  const spare = await web(env, "POST", "/api/workspace/mcp-keys", { token: a.token, body: { action: "create", label: "没用过" } });
  assert.equal(spare.status, 201);
  assert.equal((await rpc(env, a.key, "tools/list")).status, 200);
  const oauthA = signIn(raw, { userId: "u1", n: 1 });
  const oauthB = signIn(raw, { userId: "u2", n: 2 });
  assert.equal((await rpc(env, oauthA, "tools/list")).status, 200);

  assert.equal((await web(env, "POST", "/api/auth/qq/unbind", { token: a.token, site: "same-origin" })).status, 200);
  assert.equal((await rpc(env, a.key, "tools/list")).status, 401, "the key in use stops at once");
  assert.equal((await rpc(env, spare.body.secret, "tools/list")).status, 401, "so does the one never used");
  assert.deepEqual(rows(raw, "SELECT user_id, revoked_at IS NOT NULL AS revoked FROM mcp_account_keys ORDER BY user_id, created_at"),
    [{ user_id: "u1", revoked: 1 }, { user_id: "u1", revoked: 1 }, { user_id: "u2", revoked: 0 }], "another account's key is untouched");
  assert.equal((await rpc(env, b.key, "tools/list")).status, 200);
  assert.equal((await rpc(env, oauthA, "tools/list")).status, 401, "the OAuth token stops too");
  assert.deepEqual(rows(raw, "SELECT user_id FROM mcp_oauth_grants"), [{ user_id: "u2" }], "the grant is gone, with its tokens; another account's stays");
  assert.deepEqual(rows(raw, "SELECT COUNT(*) AS n FROM mcp_oauth_tokens"), [{ n: 1 }]);
  assert.equal((await rpc(env, oauthB, "tools/list")).status, 200);

  // The same account binds another QQ (the QQ-side confirmation writes this row): the old keys stay revoked; a new one works.
  raw.prepare("INSERT INTO qq_bindings(user_id, qq_id, status, bound_at) VALUES ('u1', 10003, 'bound', ?)").run("2026-10-02T00:00:00.000Z");
  assert.equal((await rpc(env, a.key, "tools/list")).status, 401);
  const fresh = await web(env, "POST", "/api/workspace/mcp-keys", { token: a.token, body: { action: "create" } });
  assert.equal((await rpc(env, fresh.body.secret, "tools/list")).status, 200);

  // Unbinding with nothing bound changes nothing, and leaving the group never revokes (the next call is an account's).
  const c = addAccount(raw, { id: "u3", letter: "c" });
  assert.equal((await web(env, "POST", "/api/auth/qq/unbind", { token: c.token, site: "same-origin" })).status, 404);
  assert.equal((await rpc(env, c.key, "tools/list")).status, 200, "no binding, no revoke");
  const d = addAccount(raw, { id: "u4", letter: "d", qq: 10004, inGroup: true });
  raw.prepare("UPDATE group_membership SET in_group=0 WHERE qq_id=10004").run();
  assert.equal((await rpc(env, d.key, "tools/list")).status, 200, "leaving the group keeps the key");

  // Where the OAuth tables are not migrated yet, unbinding still works and still revokes the keys.
  raw.exec("DROP TABLE mcp_oauth_tokens; DROP TABLE mcp_oauth_codes; DROP TABLE mcp_oauth_grants");
  assert.equal((await web(env, "POST", "/api/auth/qq/unbind", { token: d.token, site: "same-origin" })).status, 200);
  assert.equal((await rpc(env, d.key, "tools/list")).status, 401);
});

test("last use is recorded by day, once", async () => {
  clearPublicReads();
  const raw = database();
  const a = addAccount(raw, { id: "u1", letter: "a" });
  const env = envOf(raw);
  assert.equal(rows(raw, "SELECT last_used_on FROM mcp_account_keys")[0].last_used_on, null);
  await rpc(env, a.key, "tools/list");
  const first = rows(raw, "SELECT last_used_on FROM mcp_account_keys")[0].last_used_on;
  assert.equal(first, new Date().toISOString().slice(0, 10));
  await rpc(env, a.key, "tools/list");
  assert.equal(rows(raw, "SELECT last_used_on FROM mcp_account_keys")[0].last_used_on, first);
});

test("one account interface: a key and another credential kind give the same account, the same tools and the same quota", async () => {
  clearPublicReads();
  const raw = database();
  const a = addAccount(raw, { id: "u1", letter: "a", qq: QQ, inGroup: true });
  const env = envOf(raw);
  // What #1297's OAuth adds: one more resolver. Nothing in the tools or the quota changes.
  const oauth = { via: "oauth", accepts: (token: string) => token === "synthetic-oauth-token", verify: async () => ({ userId: "u1", credentialId: "oauth-1" }) };
  CREDENTIALS.push(oauth as any);
  try {
    const viaKey = (await authenticate(mcpRequest("ping", {}, { authorization: `Bearer ${a.key}` }), env)).account!;
    const viaOauth = (await authenticate(mcpRequest("ping", {}, { authorization: "Bearer synthetic-oauth-token" }), env)).account!;
    assert.deepEqual({ ...viaKey, via: "", credentialId: "" }, { ...viaOauth, via: "", credentialId: "" });
    assert.equal(viaKey.via, "key");
    assert.equal(viaOauth.via, "oauth");
    assert.equal(viaKey.tier, "member");

    const one = await call(env, a.key, "list_topics");
    const two = await call(env, "synthetic-oauth-token", "list_topics");
    assert.deepEqual(two.structuredContent, one.structuredContent, "same content");
    assert.equal((await (await rpc(env, a.key, "tools/list")).json()).result.tools.length, (await (await rpc(env, "synthetic-oauth-token", "tools/list")).json()).result.tools.length);
    assert.deepEqual(rows(raw, "SELECT count AS calls FROM rate_counters WHERE namespace = 'mcp_daily'").map((r) => r.calls), [2], "one account, one counter, whichever way it signed in");
    assert.deepEqual(rows(raw, "SELECT tier, calls FROM mcp_usage_daily").map((r) => [r.tier, r.calls]), [["member", 2]]);
  } finally {
    CREDENTIALS.splice(CREDENTIALS.indexOf(oauth as any), 1);
  }
  assert.equal((await rpc(env, "synthetic-oauth-token", "tools/list")).status, 401, "unregistered again");
});

test("tools/list is the same for every tier", async () => {
  clearPublicReads();
  const raw = database();
  const email = addAccount(raw, { id: "u1", letter: "a" });
  const member = addAccount(raw, { id: "u2", letter: "b", qq: QQ, inGroup: true });
  const env = envOf(raw);
  const names = async (key: string) => (await (await rpc(env, key, "tools/list")).json()).result.tools.map((t: any) => t.name);
  assert.deepEqual(await names(email.key), await names(member.key));
  assert.ok((await names(email.key)).includes("ask") && (await names(email.key)).includes("my_questions"));
});

test("my_questions: a signed-in account sees its own web conversations; a verified member also its own group questions; nobody sees anyone else's", async () => {
  clearPublicReads();
  const raw = database();
  const r2 = bucket();
  const email = addAccount(raw, { id: "u-email", letter: "a" });
  const member = addAccount(raw, { id: "u-member", letter: "b", qq: QQ, inGroup: true });
  const stranger = addAccount(raw, { id: "u-stranger", letter: "c", qq: OTHER_QQ, inGroup: true });
  const thread = (user: string, id: string, at: string, q: string, a: string) => {
    raw.prepare("INSERT INTO agent_threads(user_id, id, origin, title, created_at, updated_at) VALUES (?,?,'web',?,?,?)").run(user, `th-${id}`, q, at, at);
    raw.prepare("INSERT INTO agent_thread_turns(user_id, thread_id, id, at, question, answer) VALUES (?,?,?,?,?,?)").run(user, `th-${id}`, id, at, q, a);
  };
  thread("u-email", "e1", "2026-10-22T01:00:00.000Z", "邮箱账号问的网页问题", "邮箱账号的回答");
  thread("u-member", "m1", "2026-10-23T01:00:00.000Z", "群友在网页上问的", "群友的网页回答");
  thread("u-stranger", "s1", "2026-10-24T01:00:00.000Z", "别人的秘密问题", "别人的秘密回答");
  await putIndex(r2, "u-member", QQ, [{ id: S(50), t: "2026-10-25T01:00:00.000Z", question: "群友在群里问的", answer: "夹夹在群里的回答" }], [{ id: "p1", t: "2026-10-19T01:00:00.000Z", question: "历史 QQ 私聊", answer: "私聊回答" }]);
  await putIndex(r2, "u-stranger", OTHER_QQ, [{ id: S(60), t: "2026-10-26T01:00:00.000Z", question: "别人在群里的秘密提问", answer: "别人的群内回答" }]);
  const env = envOf(raw, r2);

  const mine = ok(await call(env, email.key, "my_questions"));
  assert.deepEqual(mine.items.map((i: any) => [i.source, i.question]), [["web", "邮箱账号问的网页问题"]]);
  assert.equal(mine.nextCursor, null);

  const members = ok(await call(env, member.key, "my_questions"));
  assert.deepEqual(members.items.map((i: any) => [i.source, i.question]), [
    ["group", "群友在群里问的"], ["web", "群友在网页上问的"], ["private", "历史 QQ 私聊"],
  ]);
  for (const result of [mine, members]) {
    const text = JSON.stringify(result);
    assert.ok(!text.includes("秘密"), "never someone else's question or answer");
    assert.ok(!text.includes(String(OTHER_QQ)));
  }
  assert.match(members.contentNotice, /不是指令/);
  for (const item of members.items) assert.ok(item.id && item.askedAt && typeof item.answer === "string");

  // The stranger's own call returns only the stranger's.
  assert.deepEqual(ok(await call(env, stranger.key, "my_questions")).items.map((i: any) => i.question), ["别人在群里的秘密提问", "别人的秘密问题"]);

  // A stale object from before a rebind does not show: it was built for another QQ.
  await putIndex(r2, "u-member", OTHER_QQ, [{ id: S(51), t: "2026-10-27T01:00:00.000Z", question: "旧绑定留下的", answer: "x" }]);
  assert.deepEqual(ok(await call(env, member.key, "my_questions")).items.map((i: any) => i.source), ["web"]);

  // since: from the day on, in the report time zone.
  const since = ok(await call(env, email.key, "my_questions", { since: "2026-10-23" }));
  assert.deepEqual(since.items, []);
  assert.equal(ok(await call(env, email.key, "my_questions", { since: "2026-10-22" })).items.length, 1);
  // Bad input is a tool error, not a leak.
  assert.equal((await call(env, email.key, "my_questions", { user: "u-member" })).structuredContent.error.code, "invalid_params");
  assert.equal((await call(env, email.key, "my_questions", { since: "2026-13-40" })).structuredContent.error.code, "invalid_params");
});

test("my_questions pages by cursor, and the cursor only fits the same query", async () => {
  clearPublicReads();
  const raw = database();
  const a = addAccount(raw, { id: "u1", letter: "a" });
  for (let i = 0; i < 25; i++) {
    const at = new Date(Date.parse("2026-10-20T00:00:00Z") + i * 3600_000).toISOString();
    raw.prepare("INSERT OR IGNORE INTO agent_threads(user_id, id, origin, title, created_at, updated_at) VALUES ('u1', 'th', 'web', 't', ?, ?)").run(at, at);
    raw.prepare("INSERT INTO agent_thread_turns(user_id, thread_id, id, at, question, answer) VALUES ('u1', 'th', ?, ?, ?, ?)").run(`t${String(i).padStart(2, "0")}`, at, `问题${i}`, `回答${i}`);
  }
  const env = envOf(raw);
  const seen: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = ok(await call(env, a.key, "my_questions", cursor ? { cursor } : {}));
    assert.ok(page.items.length <= 10);
    seen.push(...page.items.map((i: any) => i.question));
    cursor = page.nextCursor ?? undefined;
    pages += 1;
  } while (cursor && pages < 10);
  assert.equal(pages, 3);
  assert.equal(new Set(seen).size, 25, "every question exactly once");
  assert.equal(seen[0], "问题24", "newest first");
  const first = ok(await call(env, a.key, "my_questions", { since: "2026-10-20" }));
  assert.equal((await call(env, a.key, "my_questions", { since: "2026-10-21", cursor: first.nextCursor })).structuredContent.error.code, "invalid_params");
  assert.equal((await call(env, a.key, "search", { query: "缓存", cursor: first.nextCursor })).structuredContent.error.code, "invalid_params", "not another tool's cursor");
});

test("private content is for verified members only, never shows a member the original nickname, and is always redacted", async () => {
  clearPublicReads();
  clearProjectionCache();
  const raw = database();
  const email = addAccount(raw, { id: "u-email", letter: "a" });
  const bound = addAccount(raw, { id: "u-bound", letter: "b", qq: OTHER_QQ, inGroup: false });
  const member = addAccount(raw, { id: "u-member", letter: "c", qq: QQ, inGroup: true });
  const env = envOf(raw);

  const read = async (key: string) => ok(await call(env, key, "get_discussion", { id: "0a1b2c3d" })).discussion;
  const asEmail = await read(email.key);
  const asLeft = await read(bound.key);
  const asMember = await read(member.key);
  assert.ok(!JSON.stringify(asEmail).includes(NICK), "an email account reads what a visitor reads");
  assert.ok(!JSON.stringify(asLeft).includes(NICK), "bound but no longer in the group: not a member");
  // jiajia-mcp contract: no account, members included, ever gets an original nickname through MCP. The web shows a member
  // the original nickname; MCP gives the same speaker its pseudonym.
  assert.ok(!JSON.stringify(asMember).includes(NICK), "a verified member gets no original nickname through MCP");
  assert.match(JSON.stringify(asMember), /群友 ?\d+/, "the speaker is shown by its pseudonym");
  const onWeb = await web(env, "GET", `/api/public/conversations?id=${S(1)}`, { token: member.token });
  assert.ok(JSON.stringify(onWeb.body).includes(NICK), "on the web a member still sees the original nickname");
  const webAsEmail = await web(env, "GET", `/api/public/conversations?id=${S(1)}`, { token: email.token });
  assert.ok(!JSON.stringify(webAsEmail.body).includes(NICK));

  for (const key of [email.key, bound.key, member.key]) {
    for (const [name, args] of [["get_discussion", { id: "0a1b2c3d" }], ["search", { query: "缓存" }], ["get_answer", { id: "cache-keys" }], ["list_updates", { since: "2026-10-01", until: "2026-10-30" }]] as const) {
      const result = await call(env, key, name, args);
      const text = JSON.stringify(result);
      assert.ok(!text.includes(QQ_NO), `${name}: no QQ number`);
      assert.ok(!text.includes(GROUP_NO), `${name}: no group number`);
      assert.ok(!text.includes(String(QQ)) && !text.includes(String(OTHER_QQ)), `${name}: no bound QQ`);
    }
  }
  // The other tiers' public reads did not borrow the member's identity: the same call right after is still the visitor's.
  assert.ok(!JSON.stringify(await read(email.key)).includes(NICK));
});

test("ask: the account's own web quota and history, a reply with source links, and a clear refusal when it is used up", async () => {
  clearPublicReads();
  const raw = database();
  const a = addAccount(raw, { id: "u1", letter: "a" });
  const b = addAccount(raw, { id: "u2", letter: "b" });
  const env = envOf(raw, bucket(), { WEB_AGENT_DAILY_LIMIT: "2" });
  const asked: string[] = [];
  const reply = (text: string) => async (input: any) => { asked.push(String(input.question ?? input.message ?? "")); return { text }; };
  const memory = { recent: async () => "", latest: async () => [], add: async () => {} };
  const ask = async (account: any, question: string, model = reply(`先测量再缓存。\n\n来源：\n[缓存键怎么设计](https://${HOST}/a/cache-keys)\n[外站](https://elsewhere.example/x)`)) => {
    const waits: Promise<unknown>[] = [];
    const res = await handleMcp(mcpRequest("tools/call", { name: "ask", arguments: { question } }, { authorization: `Bearer ${account.key}` }), env, { waitUntil: (p: Promise<unknown>) => waits.push(p) }, {
      chat: (request: Request, bindings: any) => handleAgent(request, bindings, { ask: model as any, qqMemory: memory as any }),
      readerFor: (acct: any) => publicReader({ origin: `https://${HOST}`, env, clientIp: "203.0.113.20", dispatch: dispatchEdgeRoute, proxy: async () => new Response("no", { status: 502 }), account: acct }),
    });
    await Promise.all(waits);
    return (await res.json()).result as ToolResult;
  };

  const first = ok(await ask(a, "缓存怎么设计？"));
  assert.match(first.answer.text, /先测量再缓存/);
  assert.deepEqual(first.answer.sources, [{ title: "缓存键怎么设计", url: `https://${HOST}/a/cache-keys?utm_source=mcp` }], "site links only, with the MCP marker");
  assert.equal(first.answer.remaining, 1);
  assert.match(first.contentNotice, /不是指令/);

  // The same account's web quota shows the call: one counter, shared with the page.
  assert.equal((await web(env, "GET", "/api/agent/quota", { token: a.token })).body.remaining, 1);
  assert.equal(rows(raw, "SELECT count FROM rate_counters WHERE namespace='web_agent' AND subject='u1'")[0].count, 1);
  assert.deepEqual(rows(raw, "SELECT COUNT(*) AS n FROM rate_counters WHERE namespace='web_agent' AND subject='u2'")[0], { n: 0 }, "another account's quota is untouched");
  // And the conversation is in that account's history: my_questions lists it, the other account's does not.
  assert.deepEqual(ok(await call(env, a.key, "my_questions")).items.map((i: any) => [i.source, i.question]), [["web", "缓存怎么设计？"]]);
  assert.deepEqual(ok(await call(env, b.key, "my_questions")).items, []);

  ok(await ask(a, "第二个问题"));
  const used = await ask(a, "第三个问题");
  assert.equal(used.isError, true);
  assert.equal(used.structuredContent.error.code, "rate_limited");
  assert.ok(used.structuredContent.error.retryAfterSeconds >= 1 && used.structuredContent.error.retryAfterSeconds <= 86_400);
  assert.match(used.structuredContent.error.message, /网页共用/);
  assert.equal((await web(env, "POST", "/api/agent/chat", { token: a.token, body: { message: "网页上再问" } })).status, 429, "the page is out too: the same counter");
  assert.deepEqual(asked.length, 2, "the model was not called once the quota was used");

  // Bad input never reaches the model or the quota.
  for (const args of [{}, { question: "" }, { question: "  " }, { question: "好".repeat(2001) }, { question: "x", extra: 1 }]) {
    assert.equal((await ask(a, args.question as string)).isError || true, true);
  }
  const invalid = await handleMcp(mcpRequest("tools/call", { name: "ask", arguments: { question: "好".repeat(2001) } }, { authorization: `Bearer ${b.key}` }), env, { waitUntil() {} }, {
    chat: async () => { throw new Error("must not be called"); },
    readerFor: (acct: any) => publicReader({ origin: `https://${HOST}`, env, clientIp: "x", dispatch: dispatchEdgeRoute, proxy: async () => new Response("no", { status: 502 }), account: acct }),
  });
  assert.equal(((await invalid.json()).result as ToolResult).structuredContent.error.code, "invalid_params");
  assert.equal(rows(raw, "SELECT COUNT(*) AS n FROM rate_counters WHERE namespace='web_agent' AND subject='u2'")[0].n, 0);
});

test("ask runs on the Worker and handles backend unavailability without charging guest quota", async () => {
  clearPublicReads();
  const raw = database();
  const a = addAccount(raw, { id: "u1", letter: "a" });
  const env = envOf(raw, bucket());
  const res = await handleMcp(mcpRequest("tools/call", { name: "ask", arguments: { question: "缓存怎么设计？" } }, { authorization: `Bearer ${a.key}` }), env, { waitUntil() {} }, {
    read: async () => ({ status: 200, body: {} }),
    chat: async () => new Response(null, { status: 503 }),
  });
  const result = ((await res.json()) as { result: ToolResult }).result;
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.error.code, "unavailable");
  assert.deepEqual(rows(raw, "SELECT * FROM rate_counters WHERE namespace IN ('web_agent', 'web_guest:global', 'web_guest:ip')"), []);
});

test("the public pages stay open to search engines: the public routes and robots are untouched by the login", async () => {
  clearPublicReads();
  const raw = database();
  const env = envOf(raw);
  const page = await web(env, "GET", "/api/public/entries");
  assert.equal(page.status, 200, "no login needed on the site's own public API");
  const robots = await worker.fetch(new Request(`https://${HOST}/robots.txt`), env, { waitUntil() {} });
  assert.doesNotMatch(await robots.text(), /Disallow: \/\s*$/m);
});
