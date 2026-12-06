// #1186, #1296: the MCP quota and usage per account on a synthetic D1 built from the migrations, through the real Worker.
// Rules: https://github.com/Joye-Co/jiajia-mcp/blob/main/docs/mcp.md「层级与限额」 and write-cost / zero-result / content-return invariants.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkTmp } from "./tmp-dir.ts";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const root = mkTmp("qq-mcp-quota-");
process.env.QQBOT_CONFIG_DIR = path.join(root, "config");
process.env.QQBOT_DASHBOARD_DATA_DIR = path.join(root, "dashboard");
fs.mkdirSync(process.env.QQBOT_CONFIG_DIR, { recursive: true });

const { fakeD1 } = await import("./fake-d1.js");
const { clearPublicReads } = await import("../gateway/worker/route-table.js");
const { MCP_MINUTE_LIMIT, PLANS, accountClient, dailyLimitOf, minuteLimitOf, nextResetAt, purgeQuota, quotaView } = await import("../gateway/worker/mcp-quota.js");
const { ACCOUNT_ENV, addAccount, keyOf } = await import("./mcp-account-fixture.js");
const worker = (await import("../gateway/worker/index.js")).default;

const HOST = "mcp.example";
const MODERN = "2026-07-28";
const IP = "203.0.113.77";
const DAILY = PLANS.free.daily;
const BURST = 75;
const MINUTE = PLANS.free.perMinute;
const KEY = "synthetic-test-key-never-used-in-production";

function database() {
  const raw = new DatabaseSync(":memory:");
  for (const file of fs.readdirSync("gateway/migrations").filter((name) => name.endsWith(".sql")).sort()) {
    raw.exec(fs.readFileSync(path.join("gateway/migrations", file), "utf8"));
  }
  raw.prepare("INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('projection', 'public_enabled', '1', '2026-10-01T00:00:00.000Z')").run();
  raw.prepare("INSERT INTO topic_nodes(id, name, intro, parent_id, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?)").run("cache", "缓存", "缓存设计", null, 0, "2026-10-01T00:00:00.000Z", "2026-10-01T00:00:00.000Z");
  addAccount(raw, { id: "u-quota", letter: "q" });
  return raw;
}

function envOf(raw: DatabaseSync, minute: { allow: boolean; calls: number } = { allow: true, calls: 0 }, over: Record<string, unknown> = {}) {
  return {
    DB: fakeD1(raw), ALLOWED_HOSTS: HOST, MCP_ENABLED: "1", MCP_TRIAL_VERSIONS: MODERN, TUNNEL_OFFLINE: "1",
    EDGE_ROUTES: "public-entries,public-projection,public-forms,public-search", MCP_CLIENT_HASH_KEY: KEY, ...ACCOUNT_ENV,
    MCP_LIMIT: { limit: async () => { minute.calls += 1; return { success: minute.allow }; } }, ...over,
  };
}

async function rpc(env: object, method: string, params: Record<string, unknown> = {}) {
  const waits: Promise<unknown>[] = [];
  const res = await worker.fetch(new Request(`https://${HOST}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream", "cf-connecting-ip": IP,
      authorization: `Bearer ${keyOf("q")}`, "mcp-protocol-version": MODERN, "mcp-method": method, ...(params.name ? { "mcp-name": String(params.name) } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method,
      params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientInfo": { name: "Some-Client", version: "1" } } },
    }),
  }), env, { waitUntil: (p: Promise<unknown>) => waits.push(p) });
  await Promise.all(waits);
  return (await res.json()).result;
}

const tool = (env: object, name: string, args: object = {}) => rpc(env, "tools/call", { name, arguments: args });
const today = () => new Date().toISOString().slice(0, 10);
// node:sqlite rows have a null prototype; copy them into plain objects for deepEqual.
const quota = (raw: DatabaseSync) => raw.prepare("SELECT window AS day, subject AS client, count AS calls FROM rate_counters WHERE namespace = 'mcp_daily' ORDER BY window").all().map((row) => ({ ...row })) as { day: string; client: string; calls: number }[];
const FUTURE_EXP = 4_102_444_800_000;
const seedDaily = (raw: DatabaseSync, day: string, client: string, calls: number) =>
  raw.prepare("INSERT INTO rate_counters(namespace, subject, window, count, meta, expires_at) VALUES ('mcp_daily', ?, ?, ?, NULL, ?)").run(client, day, calls, FUTURE_EXP);
const seedMinute = (raw: DatabaseSync, minute: number, client: string, calls: number) =>
  raw.prepare("INSERT INTO rate_counters(namespace, subject, window, count, meta, expires_at) VALUES ('mcp_minute', ?, ?, ?, NULL, ?)").run(client, String(minute), calls, (minute + 5) * 60_000);
const usage = (raw: DatabaseSync) => raw.prepare("SELECT * FROM mcp_usage_daily ORDER BY tool, day").all().map((row) => ({ ...row })) as Record<string, unknown>[];

test("only accepted tools/call count: one quota row per account and day, keyed on an HMAC of the account id, never the id or the IP", async () => {
  clearPublicReads();
  const raw = database();
  const minute = { allow: true, calls: 0 };
  const env = envOf(raw, minute);
  await rpc(env, "tools/list");
  await rpc(env, "prompts/list");
  await rpc(env, "server/discover");
  assert.deepEqual(quota(raw), [], "listing and discovery are free");
  assert.equal(minute.calls, 0);

  assert.equal((await tool(env, "list_topics")).isError, false);
  assert.equal((await tool(env, "search", { query: "完全不存在的词组" })).isError, false);
  assert.equal((await tool(env, "get_answer", { id: "nope" })).structuredContent.error.code, "not_found");
  const client = await accountClient({ MCP_CLIENT_HASH_KEY: KEY }, "u-quota");
  assert.match(client, /^[0-9a-f]{64}$/);
  assert.deepEqual(quota(raw), [{ day: today(), client, calls: 3 }], "a tool error still counts against the quota");
  assert.equal(minute.calls, 3);

  // Usage: a row per tool; content and zero results are counted, errors are neither. Unverified client names are unknown.
  assert.deepEqual(usage(raw).map((row) => [row.tool, row.calls, row.zero_results, row.content_returns, row.client_kind, row.tier]), [
    ["get_answer", 1, 0, 0, "unknown", "account"],
    ["list_topics", 1, 0, 1, "unknown", "account"],
    ["search", 1, 1, 0, "unknown", "account"],
  ]);
  // Nothing in the quota or usage tables holds the raw IP or the account id.
  const dump = JSON.stringify([quota(raw), usage(raw)]);
  assert.ok(!dump.includes(IP));
  assert.ok(!dump.includes("u-quota"));
  assert.ok(!dump.includes("Some-Client"), "the self-reported client name is not stored");
});

test("the minute limit refuses without touching the daily count; the daily cap refuses at the plan's daily limit without adding", async () => {
  clearPublicReads();
  const raw = database();
  const client = await accountClient({ MCP_CLIENT_HASH_KEY: KEY }, "u-quota");

  const minute = { allow: false, calls: 0 };
  const limited = await tool(envOf(raw, minute), "list_topics");
  assert.equal(limited.structuredContent.error.code, "rate_limited");
  assert.equal(limited.structuredContent.error.retryAfterSeconds, 60);
  assert.deepEqual(quota(raw), [], "a refused call does not consume the daily quota");
  assert.deepEqual(usage(raw), [], "nor is it recorded as a call");

  seedDaily(raw, today(), client, DAILY);
  const capped = await tool(envOf(raw), "list_topics");
  assert.equal(capped.structuredContent.error.code, "rate_limited");
  const wait = capped.structuredContent.error.retryAfterSeconds;
  const midnight = Math.ceil((Date.parse(`${today()}T00:00:00Z`) + 86_400_000 - Date.now()) / 1000);
  assert.ok(Math.abs(wait - midnight) <= 2, `waits until UTC midnight: ${wait} vs ${midnight}`);
  assert.deepEqual(quota(raw).map((row) => row.calls), [DAILY], "the cap is never exceeded");

  // Both limits hit: the later recovery wins.
  const both = await tool(envOf(raw, { allow: false, calls: 0 }), "list_topics");
  assert.ok(both.structuredContent.error.retryAfterSeconds > 60);
});

test("the daily limit comes from the account's plan, not from the key or the client", async () => {
  assert.equal(dailyLimitOf({ userId: "u", tier: "account", via: "key" }), DAILY);
  assert.equal(dailyLimitOf({ userId: "u", tier: "member", via: "oauth" }), DAILY, "a verified member and an OAuth sign-in get the same limit today");
});

test("one under the cap is the last call let through", async () => {
  clearPublicReads();
  const raw = database();
  const client = await accountClient({ MCP_CLIENT_HASH_KEY: KEY }, "u-quota");
  seedDaily(raw, today(), client, DAILY - 1);
  assert.equal((await tool(envOf(raw), "list_topics")).isError, false);
  assert.equal((await tool(envOf(raw), "list_topics")).structuredContent.error.code, "rate_limited");
  assert.deepEqual(quota(raw).map((row) => row.calls), [DAILY]);
});

test("without MCP_CLIENT_HASH_KEY nothing is served or written; a missing usage table does not break answers", async () => {
  clearPublicReads();
  const raw = database();
  const noKey = await tool(envOf(raw, undefined, { MCP_CLIENT_HASH_KEY: undefined }), "list_topics");
  assert.equal(noKey.structuredContent.error.code, "unavailable");
  assert.deepEqual(quota(raw), []);

  raw.exec("DROP TABLE mcp_usage_daily");
  assert.equal((await tool(envOf(raw), "list_topics")).isError, false, "usage is written after the answer; its failure is only logged");
});

test("the cron drops quota rows older than yesterday and leaves usage alone", async () => {
  const raw = database();
  const now = Date.parse("2026-10-29T12:00:00Z");
  for (const day of ["2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29"]) {
    seedDaily(raw, day, "c", 1);
    raw.prepare("INSERT INTO mcp_usage_daily(day, client, client_kind, tier, tool, calls) VALUES (?, 'c', 'unknown', 'account', 'search', 1)").run(day);
  }
  await purgeQuota({ DB: fakeD1(raw) }, now);
  assert.deepEqual(quota(raw).map((row) => row.day), ["2026-10-28", "2026-10-29"]);
  assert.equal(usage(raw).length, 4);
  // The Worker's scheduled handler runs it only where /mcp is on: a production without MCP never writes D1 for it.
  seedDaily(raw, "2020-01-01", "old", 1);
  await worker.scheduled({}, { DB: fakeD1(raw), ENVIRONMENT: "production" }, { waitUntil() {} });
  assert.ok(quota(raw).some((row) => row.day === "2020-01-01"), "MCP off: no purge");
  // On: purged. (The purge starts before the mail step and has its own catch; the mail step returns early here, so
  // a failing mail run is not reproduced in this test.)
  const waits: Promise<unknown>[] = [];
  await worker.scheduled({}, { DB: fakeD1(raw), ENVIRONMENT: "production", MCP_ENABLED: "1" }, { waitUntil: (p: Promise<unknown>) => waits.push(p) });
  await Promise.allSettled(waits);
  assert.ok(!quota(raw).some((row) => row.day === "2020-01-01"), "MCP on: purged");
});

test("#1558: the minute cap is exact under a concurrent burst even when the rate-limit binding lets everything through", async () => {
  clearPublicReads();
  const raw = database();
  const env = envOf(raw); // the binding always says success, like an approximate counter that missed the burst
  const results = await Promise.all(Array.from({ length: BURST }, () => tool(env, "list_topics")));
  const refused = results.filter((r) => r.isError && r.structuredContent.error.code === "rate_limited");
  assert.equal(results.length - refused.length, MINUTE, "exactly the per-minute limit is admitted");
  assert.equal(refused.length, BURST - MINUTE);
  assert.ok(refused[0].structuredContent.error.retryAfterSeconds >= 1 && refused[0].structuredContent.error.retryAfterSeconds <= 60);
  assert.deepEqual(quota(raw).map((row) => row.calls), [MINUTE], "refused calls do not consume the daily quota");
  assert.equal(raw.prepare("SELECT count AS calls FROM rate_counters WHERE namespace = 'mcp_minute'").get()?.calls, MINUTE);
});

test("#1558: 60 per minute and 300 per day for the free plan", () => {
  assert.equal(minuteLimitOf({ userId: "u" }), 60);
  assert.equal(PLANS.free.daily, 300);
  assert.equal(MINUTE, 60);
});

test("#1558: a missing MCP_LIMIT binding fails closed, loudly, and counts nothing", async () => {
  clearPublicReads();
  const raw = database();
  const logs: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logs.push(args[0]); };
  try {
    const env = envOf(raw, undefined, { MCP_LIMIT: undefined });
    const res = await tool(env, "list_topics");
    assert.equal(res.isError, true);
    assert.equal(res.structuredContent.error.code, "unavailable");
    await tool(env, "list_topics");
  } finally { console.error = original; }
  assert.equal(logs.filter((l) => (l as { event?: string })?.event === "mcp_minute_limit_missing").length, 2, "logged on every refusal");
  assert.deepEqual(quota(raw), []);
  assert.equal(raw.prepare("SELECT count(*) AS n FROM rate_counters WHERE namespace = 'mcp_minute'").get()?.n, 0);
});

test("#1558: the next minute window starts fresh and old minute rows are purged", async () => {
  clearPublicReads();
  const raw = database();
  const client = await accountClient({ MCP_CLIENT_HASH_KEY: KEY }, "u-quota");
  const nowMin = Math.floor(Date.now() / 60_000);
  seedMinute(raw, nowMin, client, MINUTE);
  const refused = await tool(envOf(raw), "list_topics");
  assert.equal(refused.structuredContent.error.code, "rate_limited");
  raw.prepare("DELETE FROM rate_counters WHERE namespace = 'mcp_minute'").run();
  seedMinute(raw, nowMin - 1, client, MINUTE);
  assert.equal((await tool(envOf(raw), "list_topics")).isError, false, "last minute's full window does not block this one");
  seedMinute(raw, nowMin - 10, "stale", 1);
  await purgeQuota(envOf(raw));
  assert.deepEqual(raw.prepare("SELECT CAST(window AS INTEGER) AS minute FROM rate_counters WHERE namespace = 'mcp_minute' ORDER BY minute").all().map((r) => r.minute), [nowMin - 1, nowMin]);
});

test("the minute number shown on the account page is the one the rate-limit binding enforces (#1537)", async () => {
  const { defaultRateLimits } = await import("../src/server/rate-limit.js");
  const limits = defaultRateLimits();
  try {
    assert.equal(limits.MCP_LIMIT.maxRequests, MCP_MINUTE_LIMIT);
    assert.equal(limits.MCP_LIMIT.periodSeconds, 60, "it is a per-minute number only while the period is 60 seconds");
  } finally {
    limits.AUTH_LIMIT.close();
    limits.SEARCH_LIMIT.close();
    limits.MCP_LIMIT.close();
  }
});

test("resetsAt is the exact next UTC day boundary, no request-time milliseconds; 300/300 reads as used up (#1552)", async () => {
  for (const now of [Date.UTC(2026, 10, 2, 0, 0, 0, 0), Date.UTC(2026, 10, 2, 13, 45, 12, 789), Date.UTC(2026, 10, 2, 23, 59, 59, 999)]) {
    assert.equal(nextResetAt(now), "2026-11-03T00:00:00.000Z");
    const view = await quotaView(envOf(database()), { userId: "u-quota" }, now);
    assert.equal(view.resetsAt, "2026-11-03T00:00:00.000Z");
  }
  const raw = database();
  const env = envOf(raw);
  const now = Date.UTC(2026, 10, 2, 13, 45, 12, 789);
  seedDaily(raw, "2026-11-02", await accountClient(env, "u-quota"), DAILY);
  const full = await quotaView(env, { userId: "u-quota" }, now);
  assert.equal(full.used, full.daily);
  assert.equal(full.used, DAILY);
});
