/**
 * #890: a model credential failure in the group Durable Object alerts the maintainer once per
 * 30 minutes through the same webhook JSON as the scheduler and reports Workers. No secrets, no text.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createFauxCore, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { d1Sql, nodeSql, type SqlDb, type SqlStatement, type SqlValue } from "../src/db/sql.js";
import { GroupAgent } from "../src/group-agent/object.js";
import { MemoryGroupSessionStore } from "../src/group-agent/session-store.js";
import { DELIVERY_FAILURE_TYPE, DELIVERY_RECOVERED_TYPE, GroupAlerts, INGEST_STREAK_TYPE, MENTION_SILENCE_TYPE, alertPayload, ingestStreakDetail, mentionSilenceDetail } from "../src/group-agent/alert.js";
import { deliverAlert } from "../src/group-agent/alert.js";
import { GroupWatch, checkDeliveryFailureRate, checkMentionSilence, watchSettings } from "../src/group-agent/watch.js";
import worker from "../src/group-agent/worker.js";
import { MemorySegmentBucket } from "./helpers/memory-bucket.js";
import { fakeD1 } from "./fake-d1.js";

const NOW = Date.parse("2026-10-19T03:00:00.000Z");
const ENV = { ENVIRONMENT: "staging", ALERT_WEBHOOK_URL: "https://alerts.example/hook", ALERT_WEBHOOK_HEADER: "X-Alert", ALERT_WEBHOOK_HEADER_VALUE: "fixture-header" };

function hook() {
  const calls: { url: string; init: RequestInit; body: Record<string, string> }[] = [];
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init!, body: JSON.parse(String(init!.body)) });
    return new Response("{}", { status: 200 });
  };
  return { calls, fetchImpl: fetchImpl as typeof fetch };
}

test("group alert: payload has the scheduler's fields and fixed text only", () => {
  const payload = alertPayload("authentication_unanswered", "google-ai-studio", { ENVIRONMENT: "staging" }, NOW);
  assert.deepEqual(Object.keys(payload), ["type", "env", "ts", "detail", "source"]);
  assert.equal(payload.type, "group_model_authentication");
  assert.equal(payload.source, "group-agent");
  assert.equal(payload.env, "staging");
  assert.equal(payload.detail.startsWith("[qqbot staging] 群 Worker 模型凭据不可用（google-ai-studio）"), true);
  assert.equal(alertPayload("authentication", "../x\n", {}, NOW).detail.includes("../x"), false, "a provider id outside the pattern is not echoed");
});

test("group alert: no webhook is only a log; a bad URL is not called", async () => {
  const { calls, fetchImpl } = hook();
  const logs: Record<string, unknown>[] = [];
  assert.equal(await new GroupAlerts({ ENVIRONMENT: "staging" }, { fetch: fetchImpl, log: (e, d) => logs.push({ e, ...d }) }).credential("google-ai-studio", false), true);
  assert.equal(await new GroupAlerts({ ALERT_WEBHOOK_URL: "http://plain.example/hook" }, { fetch: fetchImpl }).credential("google-ai-studio", false), false);
  assert.equal(calls.length, 0);
  assert.deepEqual(logs.map(l => l.reason), ["webhook_not_configured"]);
});

test("group alert: one credential failure sends one webhook; a second within 30 min does not", async () => {
  let now = NOW;
  const { calls, fetchImpl } = hook();
  const alerts = new GroupAlerts(ENV, { fetch: fetchImpl, now: () => now });
  await alerts.credential("google-ai-studio", false);
  await alerts.credential("google-ai-studio", false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, ENV.ALERT_WEBHOOK_URL);
  assert.equal((calls[0]!.init.headers as Record<string, string>)["X-Alert"], "fixture-header");
  assert.equal(calls[0]!.init.redirect, "manual");
  await alerts.credential("google-ai-studio", true);
  assert.equal(calls.length, 2, "answered and unanswered have their own cooldown, like the bot");
  now += 30 * 60_000;
  await alerts.credential("google-ai-studio", false);
  assert.equal(calls.length, 3);
});

test("group object: a missing model key alerts once, without the question or any key", async () => {
  const { calls, fetchImpl } = hook();
  const pending: Promise<unknown>[] = [];
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses([fauxAssistantMessage(fauxText("备用回答")), fauxAssistantMessage(fauxText("备用回答"))]);
  const agent = new GroupAgent({ waitUntil: p => { pending.push(p); } }, ENV, {
    store: new MemoryGroupSessionStore(), streamFn: faux.streamSimple,
    // The primary's key is missing; the backup's is present.
    secrets: { get: name => name === "GEMINI_API_KEY" ? undefined : "synthetic-key" },
    deliver: async () => "sent", alertFetch: fetchImpl,
  });
  for (const turnId of ["61", "62"]) {
    await agent.fetch(new Request("https://group-agent/turn", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ groupId: "7", turnId, userId: "1001", question: "私密问题内容", at: "2026-10-19T03:00:00.000Z", selected: { provider: "google-ai-studio", id: "gemini-4-hydrogen" } }),
    }));
    await Promise.all(pending);
  }
  assert.equal(calls.length, 1);
  const body = JSON.stringify(calls[0]!.body);
  assert.equal(body.includes("私密问题内容"), false);
  assert.equal(body.includes("synthetic-key"), false);
  assert.equal(calls[0]!.body.detail.includes("备用模型已作答"), true);
});

test("group alert: env comes from ENVIRONMENT, else the gateway's CF_AIG_ENV", () => {
  assert.equal(alertPayload("authentication", "google-ai-studio", { CF_AIG_ENV: "production" }, NOW).env, "production");
  assert.equal(alertPayload("authentication", "google-ai-studio", { ENVIRONMENT: "staging", CF_AIG_ENV: "production" }, NOW).env, "staging");
  assert.equal(alertPayload("authentication", "google-ai-studio", {}, NOW).env, "unspecified");
});

/**
 * #1019: consecutive ingest failures, and an accepted @ with no settlement, alert through the same webhook.
 * Payloads and logs carry fixed text, a count and a reason code. Synthetic ids below must not appear there.
 */
const GROUP = 880000000000123;
const USER = 880000000000456;
const TURN = "880000000000789";
const PRIVATE = "机密原文不要出现";
const FORBIDDEN = [String(GROUP), String(USER), TURN, PRIVATE];

function alertDb(): DatabaseSync {
  const raw = new DatabaseSync(":memory:");
  raw.exec(fs.readFileSync("gateway/migrations/0040_group_agent_alerts.sql", "utf8"));
  raw.exec("CREATE TABLE IF NOT EXISTS kv_state (namespace TEXT NOT NULL CHECK(length(namespace) BETWEEN 1 AND 64), key TEXT NOT NULL CHECK(length(key) BETWEEN 1 AND 128), value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (namespace, key)) STRICT;");
  return raw;
}

function leaked(value: unknown): string | undefined {
  const text = JSON.stringify(value);
  return FORBIDDEN.find(item => text.includes(item));
}

function statusHook(status = 200) {
  const calls: { url: string; init: RequestInit; body: Record<string, string> }[] = [];
  let code = status;
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init!, body: JSON.parse(String(init!.body)) });
    return new Response("{}", { status: code });
  };
  return { calls, fetchImpl: fetchImpl as typeof fetch, setStatus: (next: number) => { code = next; } };
}

function groupEvent(messageId: number, text: string) {
  return {
    post_type: "message", message_type: "group", group_id: GROUP, user_id: USER, self_id: 10001, message_id: messageId,
    sender: { nickname: "甲" }, message: [{ type: "text", data: { text } }],
  };
}

test("watch settings: blank, zero and garbage use the defaults; a spaced integer is kept", () => {
  assert.deepEqual(watchSettings({}), { streak: 5, silenceMs: 10 * 60_000 });
  assert.deepEqual(watchSettings({ GROUP_INGEST_FAIL_STREAK: "", GROUP_MENTION_SILENCE_MINUTES: "0" }), { streak: 5, silenceMs: 10 * 60_000 });
  assert.deepEqual(watchSettings({ GROUP_INGEST_FAIL_STREAK: "nope", GROUP_MENTION_SILENCE_MINUTES: "1441" }), { streak: 5, silenceMs: 10 * 60_000 });
  assert.deepEqual(watchSettings({ GROUP_INGEST_FAIL_STREAK: " 6 ", GROUP_MENTION_SILENCE_MINUTES: "1" }), { streak: 6, silenceMs: 60_000 });
  assert.equal(watchSettings({ GROUP_INGEST_FAIL_STREAK: "1001" }).streak, 5);
  assert.equal(ingestStreakDetail({ ENVIRONMENT: "staging" }, 5).includes("连续失败 5 次"), true);
  assert.equal(ingestStreakDetail({}, 0).includes("多"), true);
  assert.equal(mentionSilenceDetail({ ENVIRONMENT: "staging" }, 10).includes("10 分钟"), true);
  assert.equal(mentionSilenceDetail({}, 0).includes("10 分钟"), true);
});

test("ingest streak: the Nth failure alerts once; a stored row resets; an empty store does not", async () => {
  const raw = alertDb();
  const { calls, fetchImpl } = statusHook();
  const logs: Record<string, unknown>[] = [];
  let now = NOW;
  const watch = new GroupWatch(nodeSql(raw), { ...ENV, GROUP_INGEST_FAIL_STREAK: "2" }, {
    fetch: fetchImpl, now: () => now, log: (e, d) => logs.push({ e, ...d }),
  });
  await watch.onIngest(GROUP, undefined);
  assert.equal(calls.length, 0);
  await watch.onIngest(GROUP, { raw: 0, dashboard: 0 });
  await watch.onIngest(GROUP, undefined);
  assert.equal(calls.length, 1);
  assert.deepEqual(Object.keys(calls[0]!.body), ["type", "env", "ts", "detail", "source"]);
  assert.equal(calls[0]!.body.type, INGEST_STREAK_TYPE);
  assert.equal(calls[0]!.body.source, "group-agent");
  assert.equal(calls[0]!.body.detail.includes("连续失败 2 次"), true);
  await watch.onIngest(GROUP, undefined);
  assert.equal(calls.length, 1, "already alerted");
  await watch.onIngest(GROUP, { raw: 1, dashboard: 0 });
  now += 1;
  await watch.onIngest(GROUP, undefined);
  await watch.onIngest(GROUP, undefined);
  assert.equal(calls.length, 2, "a real store resets the streak");
  assert.equal(leaked(calls), undefined);
  assert.equal(leaked(logs), undefined);
  const row = raw.prepare("SELECT CAST(json_extract(value, '$.ingest_failures') AS INTEGER) AS n, json_extract(value, '$.ingest_alerted_at') AS at FROM kv_state WHERE namespace = 'group_alert_state'").get() as { n: number; at: number };
  assert.equal(row.n >= 2 && row.at != null, true);
});

test("ingest streak: a rejected URL or a failed POST clears the claim so the next failure retries", async () => {
  const raw = alertDb();
  const logs: Record<string, unknown>[] = [];
  const env = { ...ENV, GROUP_INGEST_FAIL_STREAK: "1", ALERT_WEBHOOK_URL: "http://plain.example/hook" };
  const watch = new GroupWatch(nodeSql(raw), env, { fetch: statusHook().fetchImpl, log: (e, d) => logs.push({ e, ...d }) });
  await watch.onIngest(GROUP, undefined);
  assert.equal((raw.prepare("SELECT json_extract(value, '$.ingest_alerted_at') AS at FROM kv_state WHERE namespace = 'group_alert_state'").get() as { at: number | null }).at, null);
  env.ALERT_WEBHOOK_URL = "https://alerts.example/hook";
  const { calls, fetchImpl, setStatus } = statusHook(500);
  const retry = new GroupWatch(nodeSql(raw), env, { fetch: fetchImpl, log: (e, d) => logs.push({ e, ...d }) });
  await retry.onIngest(GROUP, undefined);
  assert.equal(calls.length, 1);
  assert.equal((raw.prepare("SELECT json_extract(value, '$.ingest_alerted_at') AS at FROM kv_state WHERE namespace = 'group_alert_state'").get() as { at: number | null }).at, null);
  setStatus(200);
  await retry.onIngest(GROUP, undefined);
  assert.equal(calls.length, 2);
  assert.equal(leaked(calls), undefined);
  assert.equal(leaked(logs), undefined);
});

test("ingest streak: a missing table is one log line and does not throw", async () => {
  const logs: Record<string, unknown>[] = [];
  const watch = new GroupWatch(nodeSql(new DatabaseSync(":memory:")), { ...ENV, GROUP_INGEST_FAIL_STREAK: "1" }, { log: (e, d) => logs.push({ e, ...d }) });
  await watch.onIngest(GROUP, undefined);
  await watch.onIngest(GROUP, undefined);
  await watch.opened(String(GROUP), TURN);
  assert.deepEqual(logs, [{ e: "group_alert_unavailable", reason: "no_table" }]);
  assert.equal(leaked(logs), undefined);
});

test("mention silence: an open @ past N minutes alerts once; settlement, the window and cooldown do not", async () => {
  const raw = alertDb();
  const sql = nodeSql(raw);
  const { calls, fetchImpl } = statusHook();
  const logs: Record<string, unknown>[] = [];
  let now = NOW;
  const env = { ...ENV, GROUP_MENTION_SILENCE_MINUTES: "10" };
  const deps = { sql, fetch: fetchImpl, now: () => now, log: (e: string, d: Record<string, unknown>) => logs.push({ e, ...d }) };
  const watch = new GroupWatch(sql, env, deps);
  await watch.opened(String(GROUP), "61");
  await checkMentionSilence(env, deps);
  assert.equal(calls.length, 0, "inside the window");
  assert.equal((raw.prepare("SELECT count(*) AS n FROM kv_state WHERE namespace = 'mention_watch'").get() as { n: number }).n, 1);
  await watch.settled(String(GROUP), "61");
  now += 11 * 60_000;
  await checkMentionSilence(env, deps);
  assert.equal(calls.length, 0, "settled");
  await watch.opened(String(GROUP), "62");
  await watch.opened(String(GROUP), "63");
  raw.prepare("UPDATE kv_state SET value = ? WHERE namespace = 'mention_watch'").run(String(now - 11 * 60_000));
  await checkMentionSilence(env, deps);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.body.type, MENTION_SILENCE_TYPE);
  assert.equal(calls[0]!.body.detail.includes("10 分钟"), true);
  assert.equal((raw.prepare("SELECT count(*) AS n FROM kv_state WHERE namespace = 'mention_watch'").get() as { n: number }).n, 0);
  await watch.opened(String(GROUP), "64");
  raw.prepare("UPDATE kv_state SET value = ? WHERE namespace = 'mention_watch'").run(String(now - 11 * 60_000));
  await checkMentionSilence(env, deps);
  assert.equal(calls.length, 1, "30 minute cooldown");
  assert.equal((raw.prepare("SELECT count(*) AS n FROM kv_state WHERE namespace = 'mention_watch'").get() as { n: number }).n, 1);
  await watch.opened("0", "61");
  await watch.opened(String(GROUP), "bad id");
  assert.equal((raw.prepare("SELECT count(*) AS n FROM kv_state WHERE namespace = 'mention_watch'").get() as { n: number }).n, 1);
  assert.equal(leaked(calls), undefined);
  assert.equal(leaked(logs), undefined);
});

test("mention silence: a failed POST puts the rows back and the next check sends", async () => {
  const raw = alertDb();
  const sql = nodeSql(raw);
  const { calls, fetchImpl, setStatus } = statusHook(500);
  const now = NOW;
  const env = { ...ENV, GROUP_MENTION_SILENCE_MINUTES: "1" };
  await sql.prepare("INSERT INTO kv_state (namespace, key, value, updated_at) VALUES ('mention_watch', ?, ?, ?)").bind(`${GROUP}:${TURN}`, String(now - 60_000), new Date(now - 60_000).toISOString()).run();
  await checkMentionSilence(env, { sql, fetch: fetchImpl, now: () => now });
  assert.equal(calls.length, 1);
  assert.equal((raw.prepare("SELECT count(*) AS n FROM kv_state WHERE namespace = 'mention_watch'").get() as { n: number }).n, 1);
  setStatus(200);
  await checkMentionSilence(env, { sql, fetch: fetchImpl, now: () => now });
  assert.equal(calls.length, 2);
  assert.equal((raw.prepare("SELECT count(*) AS n FROM kv_state WHERE namespace = 'mention_watch'").get() as { n: number }).n, 0);
  assert.equal(leaked(calls), undefined);
});

type Plan = { sql: string; steps: string[] };
function recorder(sql: SqlDb, db: DatabaseSync, plans: Map<string, Plan>): SqlDb {
  const record = (text: string, values: SqlValue[]) => {
    if (!plans.has(text)) plans.set(text, { sql: text, steps: (db.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...values) as { detail: string }[]).map(r => r.detail) });
  };
  type Rec = SqlStatement & { inner: SqlStatement; text: string; values: SqlValue[] };
  const wrap = (inner: SqlStatement, text: string, values: SqlValue[] = []): Rec => {
    const s = {
      inner, text, values,
      bind: (...v: SqlValue[]) => wrap(inner.bind(...v), text, v),
      first: () => { record(text, values); return inner.first(); },
      all: () => { record(text, values); return inner.all(); },
      run: () => { record(text, values); return inner.run(); },
    } as Rec;
    return s;
  };
  return {
    prepare: text => wrap(sql.prepare(text), text),
    batch: statements => { for (const s of statements) record((s as Rec).text, (s as Rec).values); return sql.batch(statements.map(s => (s as Rec).inner)); },
  };
}

test("query plans: alert statements do not scan the alert tables", async () => {
  const raw = alertDb();
  const plans = new Map<string, Plan>();
  const sql = recorder(d1Sql(fakeD1(raw)), raw, plans);
  let now = NOW;
  const failing = async () => new Response("no", { status: 500 });
  const watch = new GroupWatch(sql, { ...ENV, GROUP_INGEST_FAIL_STREAK: "1" }, { fetch: failing as typeof fetch, now: () => now });
  await watch.onIngest(GROUP, undefined);
  await watch.onIngest(GROUP, { raw: 1, dashboard: 0 });
  await watch.opened(String(GROUP), "61");
  await watch.settled(String(GROUP), "61");
  await watch.opened(String(GROUP), "62");
  raw.prepare("UPDATE kv_state SET value = ? WHERE namespace = 'mention_watch'").run(String(now - 60_000));
  const env = { ...ENV, GROUP_MENTION_SILENCE_MINUTES: "1" };
  await checkMentionSilence(env, { sql, fetch: failing as typeof fetch, now: () => now });
  await checkMentionSilence(env, { sql, fetch: (async () => new Response("{}", { status: 200 })) as typeof fetch, now: () => now });
  const scans = [...plans.values()].flatMap(p => p.steps.filter(s => /^SCAN (?:group_agent_|kv_state\b)/.test(s)).map(s => ({ sql: p.sql, step: s })));
  assert.deepEqual(scans, []);
  assert.ok(plans.size >= 8, [...plans.keys()].join("\n"));
});

test("group object: two failed ingests alert once, an empty event does not reset, a stored segment does", async () => {
  const raw = alertDb();
  const sql = nodeSql(raw);
  const { calls, fetchImpl } = statusHook();
  const logs: unknown[][] = [];
  const pending: Promise<unknown>[] = [];
  const env = { ...ENV, GROUP_INGEST_FAIL_STREAK: "2" };
  const object = new GroupAgent({ waitUntil: p => { pending.push(p); } }, env, {
    watchSql: sql, alertFetch: fetchImpl, log: (...args) => logs.push(args),
  });
  const post = (event: unknown) => object.fetch(new Request("https://group-agent/ingest", { method: "POST", body: JSON.stringify({ receivedAt: NOW, event }) }));
  assert.equal((await post(groupEvent(1, PRIVATE))).status, 503);
  assert.equal((await post(groupEvent(2, "投稿公开面经：正文"))).status, 200);
  assert.equal(calls.length, 0);
  assert.equal((await post(groupEvent(3, PRIVATE))).status, 503);
  await Promise.all(pending);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.body.type, INGEST_STREAK_TYPE);
  const stored = new GroupAgent({ waitUntil: p => { pending.push(p); } }, env, {
    watchSql: sql, alertFetch: fetchImpl, sessionBucket: new MemorySegmentBucket(), log: (...args) => logs.push(args),
  });
  assert.equal((await stored.fetch(new Request("https://group-agent/ingest", { method: "POST", body: JSON.stringify({ receivedAt: NOW, event: groupEvent(4, PRIVATE) }) }))).status, 200);
  const again = new GroupAgent({ waitUntil: p => { pending.push(p); } }, env, {
    watchSql: sql, alertFetch: fetchImpl, log: (...args) => logs.push(args),
  });
  assert.equal((await again.fetch(new Request("https://group-agent/ingest", { method: "POST", body: JSON.stringify({ receivedAt: NOW, event: groupEvent(5, PRIVATE) }) }))).status, 503);
  assert.equal((await again.fetch(new Request("https://group-agent/ingest", { method: "POST", body: JSON.stringify({ receivedAt: NOW, event: groupEvent(6, PRIVATE) }) }))).status, 503);
  await Promise.all(pending);
  assert.equal(calls.length, 2, "the stored segment cleared the streak");
  assert.equal(leaked(calls), undefined);
  assert.equal(leaked(logs), undefined);
});

test("group object: a finished @ closes its watch and does not send a silence alert", async () => {
  const raw = alertDb();
  const sql = nodeSql(raw);
  let inserts = 0;
  const watchSql: SqlDb = {
    prepare: text => {
      const inner = sql.prepare(text);
      const count = (bound: SqlStatement): SqlStatement => ({
        bind: (...v) => count(bound.bind(...v)),
        first: () => bound.first(),
        all: () => bound.all(),
        run: () => { if (text.includes("INSERT INTO kv_state") && text.includes("ON CONFLICT(namespace, key) DO NOTHING")) inserts += 1; return bound.run(); },
      });
      return count(inner);
    },
    batch: statements => sql.batch(statements),
  };
  const { calls, fetchImpl } = statusHook();
  const pending: Promise<unknown>[] = [];
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses([fauxAssistantMessage(fauxText("备用回答"))]);
  const agent = new GroupAgent({ waitUntil: p => { pending.push(p); } }, ENV, {
    store: new MemoryGroupSessionStore(), streamFn: faux.streamSimple, secrets: { get: () => "synthetic-key" },
    deliver: async () => "sent", alertFetch: fetchImpl, watchSql,
  });
  const res = await agent.fetch(new Request("https://group-agent/turn", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ groupId: "7", turnId: "61", userId: "1001", question: "私密问题内容", at: "2026-10-19T03:00:00.000Z" }),
  }));
  assert.equal(res.status, 202);
  await Promise.all(pending);
  assert.ok(inserts >= 1);
  assert.equal((raw.prepare("SELECT count(*) AS n FROM kv_state WHERE namespace = 'mention_watch'").get() as { n: number }).n, 0);
  assert.equal(calls.length, 0);
});

test("group worker cron: a due @ with no webhook is consumed", async () => {
  const raw = alertDb();
  raw.prepare("INSERT INTO kv_state (namespace, key, value, updated_at) VALUES ('mention_watch', ?, ?, ?)").run(`${GROUP}:${TURN}`, String(NOW - 11 * 60_000), new Date(NOW - 11 * 60_000).toISOString());
  const pending: Promise<unknown>[] = [];
  await worker.scheduled({ cron: "* * * * *" }, { DB: fakeD1(raw), ENVIRONMENT: "staging" } as never, { waitUntil: p => { pending.push(p); } });
  await Promise.all(pending);
  assert.equal((raw.prepare("SELECT count(*) AS n FROM kv_state WHERE namespace = 'mention_watch'").get() as { n: number }).n, 0);
  const cooled = raw.prepare("SELECT json_extract(value, '$.mention_alerted_at') AS at FROM kv_state WHERE namespace = 'group_alert_state'").get() as { at: number } | undefined;
  assert.equal(typeof cooled?.at, "number");
});

test("group alert (#1080): a raw token becomes Bearer; a custom header is unchanged", async () => {
  const token = "synthetic-webhook-token";
  const prefixed = `Bearer ${token}`;
  const base = { ENVIRONMENT: "staging", ALERT_WEBHOOK_URL: "https://alerts.example/hook" };
  const cases: Array<{ name: string; env: Record<string, string>; header?: string; value?: string }> = [
    { name: "raw token", env: { ALERT_WEBHOOK_TOKEN: token }, header: "Authorization", value: `Bearer ${token}` },
    { name: "already prefixed", env: { ALERT_WEBHOOK_TOKEN: prefixed }, header: "Authorization", value: prefixed },
    { name: "prefixed any case", env: { ALERT_WEBHOOK_TOKEN: `bEaReR ${token}` }, header: "Authorization", value: `bEaReR ${token}` },
    { name: "trimmed raw token", env: { ALERT_WEBHOOK_TOKEN: `  ${token}  ` }, header: "Authorization", value: `Bearer ${token}` },
    { name: "trimmed prefixed token", env: { ALERT_WEBHOOK_TOKEN: `  ${prefixed}  ` }, header: "Authorization", value: prefixed },
    { name: "custom header", env: { ALERT_WEBHOOK_HEADER: "X-Alert", ALERT_WEBHOOK_HEADER_VALUE: token }, header: "X-Alert", value: token },
    { name: "custom value keeps spaces", env: { ALERT_WEBHOOK_HEADER: "X-Alert", ALERT_WEBHOOK_HEADER_VALUE: ` ${token} ` }, header: "X-Alert", value: ` ${token} ` },
    { name: "custom wins over token", env: { ALERT_WEBHOOK_HEADER: "X-Alert", ALERT_WEBHOOK_HEADER_VALUE: token, ALERT_WEBHOOK_TOKEN: `other-${token}` }, header: "X-Alert", value: token },
    { name: "custom authorization raw value", env: { ALERT_WEBHOOK_HEADER: "Authorization", ALERT_WEBHOOK_HEADER_VALUE: token }, header: "Authorization", value: token },
    { name: "custom authorization already prefixed", env: { ALERT_WEBHOOK_HEADER: "Authorization", ALERT_WEBHOOK_HEADER_VALUE: prefixed }, header: "Authorization", value: prefixed },
    { name: "no token", env: {} },
    { name: "blank token", env: { ALERT_WEBHOOK_TOKEN: "   " } },
  ];
  for (const row of cases) {
    const { calls, fetchImpl } = hook();
    const logs: Record<string, unknown>[] = [];
    const ok = await new GroupAlerts({ ...base, ...row.env }, { fetch: fetchImpl, now: () => NOW, log: (e, d) => logs.push({ e, ...d }) }).credential("google-ai-studio", false);
    assert.equal(ok, true, row.name);
    assert.equal(calls.length, 1, row.name);
    const headers = calls[0]!.init.headers as Record<string, string>;
    assert.equal(headers["content-type"], "application/json", row.name);
    assert.equal(headers.Authorization, row.header === "Authorization" ? row.value : undefined, row.name);
    if (row.header && row.header !== "Authorization") assert.equal(headers[row.header], row.value, row.name);
    assert.equal(JSON.stringify({ body: calls[0]!.body, logs }).includes(token), false, row.name);
  }
  for (const row of [
    { name: "token line break", env: { ALERT_WEBHOOK_TOKEN: `${token}\nextra` } },
    { name: "half header plus token", env: { ALERT_WEBHOOK_HEADER: "X-Alert", ALERT_WEBHOOK_TOKEN: token } },
  ]) {
    const { calls, fetchImpl } = hook();
    const logs: Record<string, unknown>[] = [];
    const ok = await new GroupAlerts({ ...base, ...row.env }, { fetch: fetchImpl, now: () => NOW, log: (e, d) => logs.push({ e, ...d }) }).credential("google-ai-studio", false);
    assert.equal(ok, false, row.name);
    assert.equal(calls.length, 0, row.name);
    assert.equal(logs.some(entry => entry.reason === "auth_rejected"), true, row.name);
    assert.equal(JSON.stringify(logs).includes(token), false, row.name);
  }
});

// ---------------------------------------------------------------- #1463 delivery failure rate

function deliveryDb(): DatabaseSync {
  const raw = new DatabaseSync(":memory:");
  for (const file of ["0033_group_agent_turns.sql", "0067_group_turns_no_answer.sql", "0073_group_delivery_alert.sql"]) raw.exec(fs.readFileSync(`gateway/migrations/${file}`, "utf8"));
  raw.exec("CREATE TABLE IF NOT EXISTS kv_state (namespace TEXT NOT NULL CHECK(length(namespace) BETWEEN 1 AND 64), key TEXT NOT NULL CHECK(length(key) BETWEEN 1 AND 128), value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (namespace, key)) STRICT;");
  return raw;
}

let turnSeq = 0;
function answered(raw: DatabaseSync, delivery: string | null, at: number) {
  const iso = new Date(at).toISOString();
  raw.prepare(`INSERT INTO group_agent_turns(grp, turn_id, at, day, status, failure, stopped, document, provider, model, fallback, attempts, skipped, tools, tool_calls, input_tokens, output_tokens, ms, delivery, r2_key)
    VALUES ('g-000000000001', ?, ?, ?, 'ok', NULL, NULL, 0, NULL, NULL, 0, '[]', '[]', '{}', 0, 0, 0, 5, ?, NULL)`).run(`t${++turnSeq}`, iso, iso.slice(0, 10), delivery);
}

test("#1463 delivery alert: needs enough answers and the share; one webhook per 30 minutes with counts only", async () => {
  const raw = deliveryDb();
  const sql = nodeSql(raw);
  const { calls, fetchImpl } = statusHook();
  let now = NOW;
  const deps = { sql, fetch: fetchImpl, now: () => now };
  const minute = 60_000;
  // 4 answers, 3 not sent: below the minimum sample.
  for (const d of ["failed", "uncertain", "failed", "sent"]) answered(raw, d, now - 5 * minute);
  await checkDeliveryFailureRate(ENV, deps);
  assert.equal(calls.length, 0, "fewer than 10 answers is not a rate");
  // 20 healthy answers: 3 of 24 is 12%, under 20%.
  for (let i = 0; i < 20; i++) answered(raw, "sent", now - 5 * minute);
  await checkDeliveryFailureRate(ENV, deps);
  assert.equal(calls.length, 0, "12% is under the default 20%");
  // Rows outside the 30 minute window and turns with no answer (null delivery) do not count either way.
  for (let i = 0; i < 30; i++) answered(raw, "failed", now - 45 * minute);
  for (let i = 0; i < 30; i++) answered(raw, null, now - 2 * minute);
  await checkDeliveryFailureRate(ENV, deps);
  assert.equal(calls.length, 0);
  for (let i = 0; i < 4; i++) answered(raw, "failed", now - minute);
  await checkDeliveryFailureRate(ENV, deps);
  assert.equal(calls.length, 1, "7 of 28 is 25%");
  assert.equal(calls[0]!.body.type, DELIVERY_FAILURE_TYPE);
  assert.match(calls[0]!.body.detail, /最近 30 分钟 28 条回答里有 7 条没有确认发出/);
  assert.equal(leaked(calls[0]!.body), undefined);
  await checkDeliveryFailureRate(ENV, deps);
  assert.equal(calls.length, 1, "30 minute cooldown");
  now += 31 * minute;
  for (let i = 0; i < 10; i++) answered(raw, "uncertain", now - minute);
  await checkDeliveryFailureRate(ENV, deps);
  assert.equal(calls.length, 2, "after the cooldown a still-bad rate alerts again");
});

test("#1463 delivery alert: GROUP_DELIVERY_FAIL_PERCENT moves the threshold; a failed webhook is retried next minute; no DB or table is silent", async () => {
  const raw = deliveryDb();
  const sql = nodeSql(raw);
  for (let i = 0; i < 9; i++) answered(raw, "sent", NOW - 60_000);
  answered(raw, "failed", NOW - 60_000);
  const ok = statusHook();
  await checkDeliveryFailureRate(ENV, { sql, fetch: ok.fetchImpl, now: () => NOW });
  assert.equal(ok.calls.length, 0, "10% is under the default");
  await checkDeliveryFailureRate({ ...ENV, GROUP_DELIVERY_FAIL_PERCENT: "10" }, { sql, fetch: ok.fetchImpl, now: () => NOW });
  assert.equal(ok.calls.length, 1, "10% meets a 10% threshold");
  const raw2 = deliveryDb();
  for (let i = 0; i < 10; i++) answered(raw2, "failed", NOW - 60_000);
  const sql2 = nodeSql(raw2);
  const down = statusHook(500);
  await checkDeliveryFailureRate(ENV, { sql: sql2, fetch: down.fetchImpl, now: () => NOW, sleep: async () => {} });
  assert.equal(down.calls.length, 3, "a 5xx is tried once and retried twice, then given up");
  assert.equal((raw2.prepare("SELECT count(*) AS n FROM kv_state WHERE namespace = 'group_delivery_alert' AND key = 'default'").get() as { n: number }).n, 0, "a failed POST gives the claim back");
  const up = statusHook();
  await checkDeliveryFailureRate(ENV, { sql: sql2, fetch: up.fetchImpl, now: () => NOW + 60_000 });
  assert.equal(up.calls.length, 1);
  await checkDeliveryFailureRate(ENV, { fetch: up.fetchImpl });
  const empty = nodeSql(new DatabaseSync(":memory:"));
  const logs: string[] = [];
  await checkDeliveryFailureRate(ENV, { sql: empty, fetch: up.fetchImpl, log: e => logs.push(e) });
  assert.deepEqual(logs, ["group_alert_unavailable"]);
  assert.equal(up.calls.length, 1);
});

test("#1463 delivery alert: a small sample never alerts, GROUP_DELIVERY_MIN_ANSWERS moves the minimum", async () => {
  const raw = deliveryDb();
  const sql = nodeSql(raw);
  const { calls, fetchImpl } = statusHook();
  for (let i = 0; i < 9; i++) answered(raw, "failed", NOW - 60_000);
  await checkDeliveryFailureRate(ENV, { sql, fetch: fetchImpl, now: () => NOW });
  assert.equal(calls.length, 0, "9 answers, all failed: still below the default minimum of 10");
  await checkDeliveryFailureRate({ ...ENV, GROUP_DELIVERY_MIN_ANSWERS: "9" }, { sql, fetch: fetchImpl, now: () => NOW });
  assert.equal(calls.length, 1, "a lower configured minimum lets the same 9 count");
  answered(raw, "failed", NOW - 60_000);
  const raw2 = deliveryDb();
  for (let i = 0; i < 10; i++) answered(raw2, "failed", NOW - 60_000);
  await checkDeliveryFailureRate(ENV, { sql: nodeSql(raw2), fetch: fetchImpl, now: () => NOW });
  assert.equal(calls.length, 2, "10 answers is enough");
});

test("#1463 delivery alert: one recovery notice when the rate falls back under the line", async () => {
  const raw = deliveryDb();
  const sql = nodeSql(raw);
  const { calls, fetchImpl, setStatus } = statusHook();
  const minute = 60_000;
  let now = NOW;
  const deps = { sql, fetch: fetchImpl, now: () => now, sleep: async () => {} };
  for (let i = 0; i < 10; i++) answered(raw, "failed", now - minute);
  await checkDeliveryFailureRate(ENV, deps);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.body.type, DELIVERY_FAILURE_TYPE);
  // Still bad inside the cooldown: no recovery, no second alert.
  now += 5 * minute;
  await checkDeliveryFailureRate(ENV, deps);
  assert.equal(calls.length, 1);
  // 35 minutes later the bad rows left the window and healthy answers fill it.
  now += 31 * minute;
  for (let i = 0; i < 10; i++) answered(raw, "sent", now - minute);
  setStatus(500);
  await checkDeliveryFailureRate(ENV, deps);
  assert.equal(calls.length, 4, "the recovery notice is tried three times while the webhook is down");
  assert.equal(calls[3]!.body.type, DELIVERY_RECOVERED_TYPE);
  assert.equal((raw.prepare("SELECT count(*) AS n FROM kv_state WHERE namespace = 'group_delivery_alert' AND key = 'default'").get() as { n: number }).n, 1, "a failed notice keeps the outstanding alert");
  setStatus(200);
  await checkDeliveryFailureRate(ENV, deps);
  assert.equal(calls.length, 5);
  assert.equal(calls[4]!.body.type, DELIVERY_RECOVERED_TYPE);
  assert.match(calls[4]!.body.detail, /已恢复：最近 30 分钟 10 条回答里有 0 条没有确认发出/);
  assert.equal(leaked(calls[4]!.body), undefined);
  await checkDeliveryFailureRate(ENV, deps);
  assert.equal(calls.length, 5, "recovery is sent once");
  // A new incident alerts immediately: the recovery cleared the cooldown.
  for (let i = 0; i < 10; i++) answered(raw, "failed", now - 1000);
  await checkDeliveryFailureRate(ENV, deps);
  assert.equal(calls.length, 6);
  assert.equal(calls[5]!.body.type, DELIVERY_FAILURE_TYPE);
});

test("#1463 delivery alert: no recovery notice without an earlier alert, or while the sample is too small", async () => {
  const raw = deliveryDb();
  const { calls, fetchImpl } = statusHook();
  for (let i = 0; i < 10; i++) answered(raw, "sent", NOW - 60_000);
  await checkDeliveryFailureRate(ENV, { sql: nodeSql(raw), fetch: fetchImpl, now: () => NOW });
  assert.equal(calls.length, 0);
  const oldAlert = NOW - 40 * 60_000;
  raw.prepare("INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('group_delivery_alert', 'default', ?, ?)").run(JSON.stringify({ alerted_at: oldAlert }), new Date(oldAlert).toISOString());
  const small = deliveryDb();
  small.prepare("INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('group_delivery_alert', 'default', ?, ?)").run(JSON.stringify({ alerted_at: oldAlert }), new Date(oldAlert).toISOString());
  for (let i = 0; i < 3; i++) answered(small, "sent", NOW - 60_000);
  await checkDeliveryFailureRate(ENV, { sql: nodeSql(small), fetch: fetchImpl, now: () => NOW });
  assert.equal(calls.length, 0, "3 healthy answers prove nothing");
});

test("#1463 deliverAlert: 5xx retried a bounded number of times with backoff, 4xx and redirects never", async () => {
  const sleeps: number[] = [];
  const sleep = async (ms: number) => { sleeps.push(ms); };
  const run = async (status: number, retries: number) => {
    const h = statusHook(status);
    const ok = await deliverAlert(ENV, "t", "d", "r", { fetch: h.fetchImpl, sleep, retries }, NOW);
    return { ok, n: h.calls.length };
  };
  assert.deepEqual(await run(503, 2), { ok: false, n: 3 });
  assert.deepEqual(sleeps, [1000, 3000]);
  assert.deepEqual(await run(503, 99), { ok: false, n: 3 }, "never more than two retries");
  assert.deepEqual(await run(503, 0), { ok: false, n: 1 }, "no retry unless asked");
  assert.deepEqual(await run(400, 2), { ok: false, n: 1 });
  assert.deepEqual(await run(302, 2), { ok: false, n: 1 });
  assert.deepEqual(await run(200, 2), { ok: true, n: 1 });
  let calls = 0;
  const flaky = (async () => new Response("{}", { status: ++calls < 2 ? 502 : 200 })) as typeof fetch;
  assert.equal(await deliverAlert(ENV, "t", "d", "r", { fetch: flaky, sleep, retries: 2 }, NOW), true);
  assert.equal(calls, 2, "stops at the first success");
});
