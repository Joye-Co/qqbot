// #870: article announcements from the cloud group Worker. The queue consumer and the admin tool share the bot's
// rules (src/content-announcement-core.ts) and one D1 ledger (0037); sends go through the routing object's /act.
// Synthetic group ids, deployment ids and posts only.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { nodeSql, type SqlDb } from "../src/db/sql.js";
import { encodeQueueMessage, BLOG_PROJECT, BLOG_TEAM } from "../content-webhook/lib/contract.js";
import { CONTENT_GROUP, type Post } from "../src/content-announcement-core.js";
import { CloudAnnouncer, D1ContentLedger, announceTarget, announceTool } from "../src/group-agent/content-announce.js";
import { consumeContentQueue, type QueueMessageLike } from "../src/group-agent/content-queue.js";
import { ADMIN_TOOLS } from "../src/group-agent/tools.js";

const TARGET = 20002, OTHER = 20003;
const origin = "https://www.blog.example.com";
const post = (slug: string, kind: "blog" | "notes" = "notes", day = 1, modified?: string): Post => ({
  url: `${origin}/${kind}/${slug}${kind === "blog" ? "/post" : ""}`, title: slug, kind,
  published: `2026-09-${String(day).padStart(2, "0")}T00:00:00.000Z`, ...(modified ? { modified } : {}),
});
const b = post("old-blog", "blog"), n = post("old-note");

const KV_AND_LEASES_DDL = `
  CREATE TABLE IF NOT EXISTS kv_state (namespace TEXT NOT NULL CHECK(length(namespace) BETWEEN 1 AND 64), key TEXT NOT NULL CHECK(length(key) BETWEEN 1 AND 128), value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (namespace, key)) STRICT;
  CREATE TABLE IF NOT EXISTS job_leases (job_name TEXT PRIMARY KEY CHECK(length(job_name) BETWEEN 1 AND 80), owner TEXT NOT NULL CHECK(length(owner) BETWEEN 1 AND 128), lease_until INTEGER NOT NULL CHECK(lease_until >= 0), cursor TEXT, updated_at TEXT NOT NULL) STRICT;
`;

function db(): SqlDb {
  const raw = new DatabaseSync(":memory:");
  raw.exec(fs.readFileSync("gateway/migrations/0037_content_announcements.sql", "utf8"));
  raw.exec(KV_AND_LEASES_DDL);
  raw.exec(KV_AND_LEASES_DDL);
  return nodeSql(raw);
}

/** A routing object's send: records each text and answers with the next code. */
function fakeSend(codes: string[] = []) {
  const sent: { group: number; text: string }[] = [];
  let id = 900;
  return {
    sent,
    send: async (group: number, text: string) => {
      sent.push({ group, text });
      const code = codes.shift() ?? "OK";
      return code === "OK" ? { code, messageId: String(++id) } : { code };
    },
  };
}

function fixture(codes: string[] = []) {
  const sql = db();
  let posts = [b, n];
  let now = 1_800_000_000_000;
  const router = fakeSend(codes);
  const logs: { event: string; data: Record<string, unknown> }[] = [];
  const make = (owner?: string) => new CloudAnnouncer({
    sql, target: TARGET, send: router.send, discover: async () => posts, now: () => now, sleep: async ms => { now += ms; },
    log: (event, data) => logs.push({ event, data }), owner,
  });
  return {
    sql, router, logs, announcer: make(), make,
    setPosts: (v: Post[]) => { posts = v; },
    advance: (ms: number) => { now += ms; },
    now: () => now,
  };
}

const event = (deployment = "dpl_one", id = "evt_one") => encodeQueueMessage({ id, deployment, project: BLOG_PROJECT, team: BLOG_TEAM, type: "deployment.promoted", environment: "production", createdAt: 1_700_000_000_000 });

function message(body: unknown) {
  const calls: string[] = [];
  const m: QueueMessageLike & { calls: string[] } = {
    body, calls,
    ack() { calls.push("ack"); },
    retry(options?: { delaySeconds?: number }) { calls.push(`retry:${options?.delaySeconds ?? 0}`); },
  };
  return m;
}

async function deliver(f: ReturnType<typeof fixture>, body: unknown) {
  const m = message(body);
  await consumeContentQueue([m], { sql: f.sql, announcer: f.announcer, now: f.now, log: (event, data) => f.logs.push({ event, data }) });
  return m.calls;
}

async function eventRow(sql: SqlDb, deployment = "dpl_one") {
  return sql.prepare("SELECT status, attempts, reason, sent, held, next_at FROM content_announcement_events WHERE deployment = ?").bind(deployment).first<{ status: string; attempts: number; reason: string; sent: number; held: number; next_at: number }>();
}

test("the target is CONTENT_ANNOUNCE_GROUP only when it is one of CLOUD_GROUPS; no fallback", () => {
  assert.equal(announceTarget({ CONTENT_ANNOUNCE_GROUP: String(TARGET), CLOUD_GROUPS: `${OTHER},${TARGET}` }), TARGET);
  assert.equal(announceTarget({ CONTENT_ANNOUNCE_GROUP: String(TARGET), CLOUD_GROUPS: String(OTHER) }), undefined);
  assert.equal(announceTarget({ CLOUD_GROUPS: String(TARGET) }), undefined);
  assert.equal(announceTarget({ CONTENT_ANNOUNCE_GROUP: "abc", CLOUD_GROUPS: String(TARGET) }), undefined);
  assert.equal(announceTarget({ CONTENT_ANNOUNCE_GROUP: ` ${TARGET} `, CLOUD_GROUPS: ` ${TARGET} ` }), TARGET);
});

test("a deployment before any baseline announces nothing and keeps being retried", async () => {
  const f = fixture();
  f.setPosts([b, n, post("new")]);
  assert.deepEqual(await deliver(f, event()), ["retry:15"]);
  assert.equal(f.router.sent.length, 0);
  const row = await eventRow(f.sql);
  assert.equal(row?.status, "retry");
  assert.equal(row?.reason, "source_transport_disabled_or_ledger_error");
  assert.ok(f.logs.some(l => l.event === "content_announce_event" && l.data.error === "existing baseline required"));
});

test("baseline is silent; a new post is announced once across the visibility window and redeliveries", async () => {
  const f = fixture();
  assert.equal((await f.announcer.run("check", () => true)).baseline, 2);
  assert.equal(f.router.sent.length, 0);
  const fresh = post("new-note", "notes", 2);
  f.setPosts([b, n, fresh]);
  assert.deepEqual(await deliver(f, event()), ["retry:15"]);
  assert.equal(f.router.sent.length, 1);
  assert.deepEqual(f.router.sent[0], { group: TARGET, text: `【新发布】Joye 发布了一篇笔记：new-note\n${fresh.url}` });
  // Delivered early (before next_at): waits, no second check.
  assert.deepEqual(await deliver(f, event()), ["retry:15"]);
  assert.equal((await eventRow(f.sql))?.attempts, 1);
  for (const [delay, next] of [[15_000, "retry:45"], [45_000, "retry:120"], [120_000, "ack"]] as const) {
    f.advance(delay);
    assert.deepEqual(await deliver(f, event()), [next]);
  }
  const row = await eventRow(f.sql);
  assert.equal(row?.status, "done");
  assert.equal(row?.attempts, 4);
  assert.equal(row?.reason, "visibility_window_complete");
  assert.equal(row?.sent, 1);
  // The same deployment again (another event id), and a restart with a fresh announcer: acked, never resent.
  assert.deepEqual(await deliver(f, event("dpl_one", "evt_again")), ["ack"]);
  f.advance(600_000);
  assert.equal((await f.make().run("check", () => true)).sent, 0);
  assert.equal(f.router.sent.length, 1);
  const ledger = await new D1ContentLedger(f.sql, "reader", f.now).load();
  assert.equal(ledger?.entries[fresh.url].status, "sent");
  assert.equal(ledger?.entries[fresh.url].messageId, "901");
});

test("a later edit gets exactly one 更新; a site-wide modified-date change is recorded silently", async () => {
  const f = fixture();
  await f.announcer.run("check", () => true);
  f.advance(10_000);
  f.setPosts([post("old-blog", "blog", 1, "2026-09-05T00:00:00.000Z"), n]);
  assert.equal((await f.announcer.run("check", () => true)).type, "update");
  assert.match(f.router.sent[0].text, /^【更新】Joye 更新了一篇博客：old-blog/);
  f.advance(10_000);
  assert.equal((await f.announcer.run("check", () => true)).sent, 0);
  const many = ["a", "b", "c", "d"].map(s => post(`p-${s}`));
  f.setPosts([post("old-blog", "blog", 1, "2026-09-05T00:00:00.000Z"), n, ...many]);
  f.advance(10_000);
  await f.announcer.run("check", () => true, { drain: true });
  const before = f.router.sent.length;
  f.setPosts([post("old-blog", "blog", 1, "2026-09-05T00:00:00.000Z"), n, ...many.map(p => ({ ...p, modified: "2026-09-20T00:00:00.000Z" }))]);
  f.advance(10_000);
  const burst = await f.announcer.run("check", () => true, { drain: true });
  assert.equal(burst.sent, 0);
  assert.equal(f.router.sent.length, before);
});

test("TIMEOUT is held and never resent; a clear refusal is retried on the next check", async () => {
  const f = fixture(["TIMEOUT", "NOT_CONNECTED", "OK"]);
  await f.announcer.run("check", () => true);
  f.setPosts([b, n, post("held", "notes", 2), post("later", "notes", 3)]);
  f.advance(10_000);
  const first = await f.announcer.run("check", () => true, { drain: true });
  assert.equal(first.outcome, "failed");
  assert.equal(first.held, 1);
  f.advance(10_000);
  const second = await f.announcer.run("check", () => true, { drain: true });
  assert.equal(second.sent, 1);
  assert.equal(second.held, 1);
  assert.deepEqual(f.router.sent.map(s => s.text.split("：")[1].split("\n")[0]), ["held", "later", "later"]);
});

test("one check at a time: a held lease refuses a second runner, and an expired lease is taken over", async () => {
  const f = fixture();
  await f.announcer.run("check", () => true);
  const holder = new D1ContentLedger(f.sql, "holder", f.now);
  assert.equal(await holder.acquire(), true);
  await assert.rejects(f.announcer.run("check", () => true), /busy/);
  f.advance(11 * 60_000);
  assert.equal((await f.announcer.run("check", () => true)).sent, 0);
  // The old holder lost its lease: it can no longer write.
  await assert.rejects(holder.save({ version: 1, group: CONTENT_GROUP, initialized: new Date(0).toISOString(), lastAttempt: 0, entries: {} } as never), /lease/);
});

test("a malformed queue message is acked and logged, never stored; an exhausted event becomes error", async () => {
  const f = fixture();
  assert.deepEqual(await deliver(f, "not json"), ["ack"]);
  assert.deepEqual(await deliver(f, { v: 1 }), ["ack"]);
  assert.equal((await f.sql.prepare("SELECT COUNT(*) AS n FROM content_announcement_events").first<{ n: number }>())?.n, 0);
  assert.ok(f.logs.some(l => l.event === "content_announce_queue_rejected"));
  // No baseline: six checks, then error and ack.
  const calls: string[][] = [];
  for (let i = 0; i < 6; i++) { calls.push(await deliver(f, event("dpl_two", "evt_two"))); f.advance(600_000); }
  assert.deepEqual(calls.at(-1), ["ack"]);
  const row = await eventRow(f.sql, "dpl_two");
  assert.equal(row?.status, "error");
  assert.equal(row?.attempts, 6);
  assert.deepEqual(await deliver(f, event("dpl_two", "evt_two")), ["ack"]);
});

test("without a target the consumer sends nothing and says why", async () => {
  const f = fixture();
  const m = message(event());
  await consumeContentQueue([m], { sql: f.sql, announcer: undefined, now: f.now, log: (event, data) => f.logs.push({ event, data }) });
  assert.deepEqual(m.calls, ["retry:15"]);
  assert.ok(f.logs.some(l => l.data.error === "content announcement target unset"));
});

test("announce_new_posts: global admin in the target group only; status, preview and check share the ledger", async () => {
  assert.ok((ADMIN_TOOLS as readonly string[]).includes("announce_new_posts"));
  const f = fixture();
  const tool = (role: "member" | "manager" | "admin", groupId = String(TARGET)) => announceTool({ role, groupId }, f.announcer);
  const call = async (t: ReturnType<typeof tool>, params: Record<string, unknown>) => (await t.execute("id", params)).content[0].text;
  for (const t of [tool("member"), tool("manager"), tool("admin", String(OTHER))]) assert.match(await call(t, { mode: "check" }), /管理员/);
  const admin = tool("admin");
  for (const p of [{ mode: ["check"] }, { mode: "check", text: "injected" }, { mode: "check", group_id: OTHER }, {}]) assert.match(await call(admin, p), /参数/);
  assert.equal(JSON.parse(await call(admin, { mode: "status" })).initialized, null);
  assert.equal(JSON.parse(await call(admin, { mode: "preview" })).baselineRequired, true);
  assert.equal(JSON.parse(await call(admin, { mode: "check" })).baseline, 2);
  f.setPosts([b, n, post("tool-new", "blog", 2)]);
  assert.equal(JSON.parse(await call(admin, { mode: "preview" })).candidates.length, 1);
  f.advance(10_000);
  assert.equal(JSON.parse(await call(admin, { mode: "check" })).sent, 1);
  assert.equal(f.router.sent.length, 1);
  const unset = announceTool({ role: "admin", groupId: String(TARGET) }, undefined);
  assert.match((await unset.execute("id", { mode: "status" })).content[0].text, /没有配置/);
});

test("worker queue(): retried without DB; with DB but no baseline nothing is fetched or sent", async () => {
  const { fakeD1 } = await import("./fake-d1.js");
  const worker = (await import("../src/group-agent/worker.js")).default;
  const raw = new DatabaseSync(":memory:");
  raw.exec(fs.readFileSync("gateway/migrations/0037_content_announcements.sql", "utf8"));
  raw.exec(KV_AND_LEASES_DDL);
  const acts: unknown[] = [];
  const ROUTER = { idFromName: (name: string) => name, get: () => ({ fetch: async (request: Request) => { acts.push(await request.json()); return Response.json({ code: "OK", data: { message_id: 1 } }); } }) };
  const lines: string[] = [];
  const original = console.log;
  console.log = (line: string) => { lines.push(line); };
  try {
    const unbound = message(event());
    await worker.queue({ messages: [unbound] }, { GROUP_AGENT: undefined } as never);
    assert.deepEqual(unbound.calls, ["retry:600"]);
    const unset = message(event());
    await worker.queue({ messages: [unset] }, { DB: fakeD1(raw), ROUTER, CLOUD_GROUPS: String(TARGET) } as never);
    assert.deepEqual(unset.calls, ["retry:15"]);
    assert.ok(lines.some(line => JSON.parse(line).event === "content_announce_target_unset"));
    const bound = message(event("dpl_three", "evt_three"));
    await worker.queue({ messages: [bound] }, { DB: fakeD1(raw), ROUTER, CLOUD_GROUPS: String(TARGET), CONTENT_ANNOUNCE_GROUP: String(TARGET) } as never);
    assert.deepEqual(bound.calls, ["retry:15"]);
    assert.ok(lines.some(line => JSON.parse(line).error === "existing baseline required"));
  } finally { console.log = original; }
  assert.deepEqual(acts, []);
});
