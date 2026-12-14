import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker, { Router } from "../worker/index.js";
import { groupTurnFromEvent, interviewFromEvent } from "../lib/group-turn.js";
import { MODE, cloudGroupSet, groupSendAllowed } from "../lib/mode.js";
import { CODES, LIMITS, PROTOCOL_VERSION, PROVABLY_NOT_SENT, actionKind, dedupeMaterial, eventKind, parseConnectorFrame, parseRouterFrame } from "../lib/protocol.js";

const KEY = "k".repeat(43);

/** ctx.storage.sql over node:sqlite, with the cursor shape the Workers runtime returns. */
function fakeSql() {
  const db = new DatabaseSync(":memory:");
  return {
    db,
    exec(query, ...bindings) {
      if (!bindings.length && query.includes(";")) { db.exec(query); return { toArray: () => [], rowsWritten: 0 }; }
      const stmt = db.prepare(query);
      if (/^\s*select/i.test(query)) { const rows = stmt.all(...bindings).map((r) => ({ ...r })); return { toArray: () => rows, one: () => rows[0], rowsWritten: 0 }; }
      const { changes } = stmt.run(...bindings);
      return { toArray: () => [], rowsWritten: Number(changes) };
    },
  };
}
function fakeSocket() {
  let att = null;
  return {
    sent: [], closed: null,
    send(m) { if (this.closed) throw new Error("closed"); this.sent.push(JSON.parse(m)); },
    close(code, reason) { this.closed = { code, reason }; },
    serializeAttachment(v) { att = structuredClone(v); },
    deserializeAttachment() { return att && structuredClone(att); },
    frames(type) { return this.sent.filter((f) => f.type === type); },
  };
}
// Tests that bind a group object put the synthetic groups on the cloud list (#723) unless they say otherwise.
function router(env = { ENVIRONMENT: "production" }) {
  if (env.GROUP_AGENT && env.CLOUD_GROUPS === undefined) env = { ...env, CLOUD_GROUPS: "20002, 11" };
  if (env.GROUP_AGENT && !Object.hasOwn(env, "GROUP_INGEST")) env = { ...env, GROUP_INGEST: "off" };
  const sql = fakeSql(), sockets = [], clock = { now: Date.parse("2026-10-07T01:00:00Z") };
  const ctx = { storage: { sql }, getWebSockets: () => sockets.filter((s) => !s.closed), acceptWebSocket: (s) => sockets.push(s), setWebSocketAutoResponse() {} };
  const r = new Router(ctx, env, { now: () => clock.now });
  const connect = (hello = {}) => {
    const ws = fakeSocket();
    ctx.acceptWebSocket(ws);
    return { ws, say: (frame) => r.webSocketMessage(ws, JSON.stringify(frame)), hello: () => r.webSocketMessage(ws, JSON.stringify({ type: "hello", version: PROTOCOL_VERSION, env: "production", connectorId: "c1", selfId: 10001, napcat: true, ...hello })) };
  };
  // #1147 模拟 DO 被驱逐：同一份存储和同一批 WebSocket，重新跑 constructor。
  const rebuild = () => new Router(ctx, env, { now: () => clock.now });
  return { r, sql, clock, connect, rebuild };
}
const groupMsg = (id, over = {}) => ({ post_type: "message", message_type: "group", self_id: 10001, group_id: 20002, user_id: 30003, message_id: id, message: [{ type: "text", data: { text: "hi" } }], ...over });
const atBot = (id, text = "hello", over = {}) => {
  const { qq = 10001, ...rest } = over;
  return groupMsg(id, { ...rest, message: [{ type: "at", data: { qq } }, ...(text == null ? [] : [{ type: "text", data: { text } }])] });
};
const event = (seq, ev, receivedAt, extra = {}) => ({ type: "event", seq, receivedAt, event: ev, ...extra });
function groupAgent(onFetch) {
  const calls = [];
  return {
    calls,
    ns: {
      idFromName: (name) => name,
      get: (id) => ({
        fetch: async (request) => {
          const body = JSON.parse(await request.text());
          calls.push({ id, body, path: new URL(request.url).pathname });
          return onFetch ? onFetch(body, id) : new Response(JSON.stringify({ accepted: true }), { status: 202 });
        },
      }),
    },
  };
}
/** Answer every action frame the router wrote, so no send is left waiting on its timer. */
async function settle(c) {
  for (const frame of c.ws.frames("action")) await c.say({ type: "result", id: frame.id, code: CODES.OK, data: { message_id: 1 } });
}

function watchAct(r) {
  const sent = [];
  const orig = r.act.bind(r);
  r.act = async (req) => { sent.push(req); return orig(req); };
  return sent;
}

test("protocol: frames parse strictly, and only listed actions count as reads", () => {
  assert.equal(parseConnectorFrame('{"type":"hello","version":1,"env":"production","connectorId":"c","selfId":1,"napcat":true}').type, "hello");
  for (const bad of ["", "x", "[]", '{"type":"hello","version":2,"env":"p","connectorId":"c","selfId":1,"napcat":true}', '{"type":"event","seq":-1,"receivedAt":1,"event":{}}',
    '{"type":"result","id":"a","code":"MAYBE"}', '{"type":"other"}', "x".repeat(LIMITS.frameBytes + 1)]) assert.equal(parseConnectorFrame(bad), undefined, bad.slice(0, 40));
  assert.equal(parseRouterFrame('{"type":"action","id":"a","action":"get_msg","params":{},"timeoutMs":15000}').action, "get_msg");
  assert.equal(parseRouterFrame('{"type":"action","id":"a","action":"get_msg","params":{},"timeoutMs":999999}'), undefined, "timeout capped");
  for (const a of ["get_msg", "get_group_member_info", "get_image", "can_send_image", "qqbot_strict_document_read", "qqbot_strict_image_read"]) assert.equal(actionKind(a), "read", a);
  for (const a of ["send_group_msg", "send_private_msg", "delete_msg", "set_group_ban", "send_group_forward_msg", "set_friend_add_request", "anything_new"]) assert.equal(actionKind(a), "send", a);
  assert.deepEqual([...PROVABLY_NOT_SENT].sort(), ["NOT_CONNECTED", "REFUSED", "REJECTED"]);
  assert.equal(eventKind(groupMsg(1)), "message.group");
  assert.equal(eventKind({ post_type: "notice", notice_type: "group_decrease" }), "notice.group_decrease");
  assert.equal(dedupeMaterial(groupMsg(5)), dedupeMaterial({ ...groupMsg(5), message: [] }), "a message is identified by its id");
  assert.notEqual(dedupeMaterial({ post_type: "notice", notice_type: "group_recall", group_id: 1, message_id: 7 }), dedupeMaterial({ post_type: "notice", notice_type: "group_recall", group_id: 1, message_id: 8 }));
});

test("worker: fails closed, needs the key, and only upgrades /connect", async () => {
  const hits = [];
  const env = { CONNECTOR_KEY: KEY, ROUTER: { idFromName: (n) => n, get: (id) => ({ fetch: (req) => { hits.push([id, new URL(typeof req === "string" ? req : req.url).pathname]); return new Response("routed"); } }) } };
  const req = (path, headers = {}, method = "GET") => new Request(`https://connector.example${path}`, { method, headers });
  assert.equal((await worker.fetch(req("/connect", { authorization: `Bearer ${KEY}`, upgrade: "websocket" }), { ...env, CONNECTOR_KEY: "short" })).status, 503);
  assert.equal((await worker.fetch(req("/elsewhere", { authorization: `Bearer ${KEY}` }), env)).status, 404);
  assert.equal((await worker.fetch(req("/connect", { authorization: `Bearer ${"x".repeat(43)}`, upgrade: "websocket" }), env)).status, 401);
  assert.equal((await worker.fetch(req("/connect", { upgrade: "websocket" }), env)).status, 401);
  assert.equal((await worker.fetch(req("/connect", { authorization: `Bearer ${KEY}` }), env)).status, 426, "a plain request is not an upgrade");
  assert.equal(await (await worker.fetch(req("/connect", { authorization: `Bearer ${KEY}`, upgrade: "websocket" }), env)).text(), "routed");
  assert.equal((await worker.fetch(req("/stats", { authorization: `Bearer ${KEY}` }, "POST"), env)).status, 405);
  await worker.fetch(req("/stats", { authorization: `Bearer ${KEY}` }), env);
  // Rotation: the next key works alongside the current one.
  const NEXT = "n".repeat(43);
  assert.equal(await (await worker.fetch(req("/connect", { authorization: `Bearer ${NEXT}`, upgrade: "websocket" }), { ...env, CONNECTOR_KEY_NEXT: NEXT })).text(), "routed");
  assert.deepEqual(hits, [["main", "/connect"], ["main", "/stats"], ["main", "/connect"]], "one router per environment");
});

test("router: hello first, right environment only; then events are counted, acknowledged and deduplicated", async () => {
  const { r, clock, connect } = router();
  const a = connect();
  await a.say(event(1, groupMsg(1), clock.now));
  assert.deepEqual(a.ws.closed, { code: 4002, reason: "hello first" });
  const b = connect();
  await r.webSocketMessage(b.ws, JSON.stringify({ type: "hello", version: PROTOCOL_VERSION, env: "staging", connectorId: "c", selfId: 1, napcat: true }));
  assert.deepEqual(b.ws.closed, { code: 4003, reason: "wrong environment" });

  const c = connect();
  await c.hello();
  assert.deepEqual(c.ws.frames("welcome"), [{ type: "welcome", version: PROTOCOL_VERSION, mode: "cloud" }]);
  await c.say(event(1, groupMsg(100), clock.now - 40));
  await c.say(event(2, { post_type: "notice", notice_type: "group_decrease", group_id: 20002, user_id: 30003, time: 1 }, clock.now - 10));
  // The connector resends after a lost ack, and NapCat replays the same message under a new sequence number.
  await c.say(event(1, groupMsg(100), clock.now));
  await c.say(event(3, groupMsg(100), clock.now));
  await c.say(event(4, groupMsg(101), clock.now));
  assert.deepEqual(c.ws.frames("ack").map((f) => f.upTo), [1, 2, 1, 3, 4], "every event is acknowledged, duplicates too");
  const today = r.stats().days["2026-10-07"];
  assert.deepEqual(today["event:message.group"], { n: 2, latencyAvgMs: 20, latencyMaxMs: 40 });
  assert.equal(today["event:notice.group_decrease"].n, 1);
  assert.equal(today.duplicate, 2);
  assert.equal(r.stats().selfId, 10001);
});

test("router: cloud mode refuses unpermitted sends in code; reads go to the connector and come back with the same codes", async () => {
  assert.equal(MODE, "cloud");
  const { r, connect } = router();
  assert.deepEqual(await r.act({ action: "get_msg", params: { message_id: 1 } }), { code: CODES.NOT_CONNECTED }, "nobody connected");
  const c = connect();
  await c.hello();
  for (const action of ["send_group_msg", "send_private_msg", "delete_msg", "set_group_ban", "something_unknown"]) {
    assert.equal((await r.act({ action, params: { group_id: 1, message: "x" } })).code, CODES.REFUSED, action);
  }
  assert.equal(c.ws.frames("action").length, 0, "nothing was sent to the connector");
  assert.equal(r.stats().days["2026-10-07"].refused_send, 5);

  const pending = r.act({ action: "get_group_member_info", params: { group_id: 1, user_id: 2 } });
  const [frame] = c.ws.frames("action");
  assert.equal(frame.kind, "read");
  await c.say({ type: "result", id: frame.id, code: CODES.OK, status: "ok", retcode: 0, data: { role: "member" } });
  assert.deepEqual(await pending, { code: CODES.OK, status: "ok", retcode: 0, data: { role: "member" } });

  // NapCat gone: reads are provably not sent.
  await c.say({ type: "napcat", connected: false });
  assert.equal((await r.act({ action: "get_msg", params: {} })).code, CODES.NOT_CONNECTED);
  assert.equal(r.stats().napcat, false);
});

test("router: a dropped connection answers in-flight actions as unknown, never as sent or not sent", async () => {
  const { r, connect } = router();
  const c = connect();
  await c.hello();
  const pending = r.act({ action: "get_msg", params: { message_id: 1 } });
  c.ws.close(1006, "gone");
  await r.webSocketClose(c.ws, 1006);
  assert.deepEqual(await pending, { code: CODES.CONNECTION_CLOSED });
  assert.ok(!PROVABLY_NOT_SENT.has(CODES.CONNECTION_CLOSED));
  assert.equal(r.stats().days["2026-10-07"].disconnect, 1);
});

test("router: the in-flight action cap refuses instead of queueing; a result after the timeout is only recorded", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { r, connect } = router();
  const c = connect();
  await c.hello();
  const waiting = Array.from({ length: LIMITS.inFlightActions }, () => r.act({ action: "get_msg", params: {}, timeoutMs: 1000 }));
  assert.equal((await r.act({ action: "get_msg", params: {} })).code, CODES.REFUSED);
  t.mock.timers.tick(1000 + 5000);
  assert.ok((await Promise.all(waiting)).every((x) => x.code === CODES.TIMEOUT));
  await c.say({ type: "late-result", id: c.ws.frames("action")[0].id, code: CODES.OK });
  assert.equal(r.stats().days["2026-10-07"].late_result, 1);
});

test("router: a second connection replaces the first; stats and bad frames stay on this object", async (t) => {
  const made = [];
  class Pair {
    constructor() {
      const client = fakeSocket(), server = fakeSocket();
      const close = server.close.bind(server);
      server.close = (code, reason) => { server.closes.push({ code, reason }); close(code, reason); };
      server.closes = [];
      this[0] = client;
      this[1] = server;
      made.push(server);
    }
  }
  t.after(() => { delete globalThis.WebSocketPair; });
  globalThis.WebSocketPair = Pair;
  const { r, clock, connect } = router();
  // Node's Response only allows status 200–599, so the 101 upgrade throws after the socket work. workerd accepts 101.
  await assert.rejects(() => r.fetch(new Request("https://router/connect")), /status/);
  await assert.rejects(() => r.fetch(new Request("https://router/connect")), /status/);
  assert.deepEqual(made[0].closes, [{ code: 4000, reason: "replaced" }], "the previous socket is closed before the new one is accepted");
  const body = await (await r.fetch(new Request("https://router/stats"))).json();
  assert.equal(body.mode, "cloud");
  assert.equal(body.connected, true);

  const c = connect();
  await c.hello({ dropped: 0 });
  await r.webSocketMessage(c.ws, "not-json");
  await r.webSocketMessage(c.ws, new TextEncoder().encode(JSON.stringify({ type: "napcat", connected: false })));
  await c.say({ type: "result", id: "nobody", code: CODES.OK });
  await c.say({ type: "ping" });
  const day = r.stats().days["2026-10-07"];
  assert.equal(day.dropped, undefined, "a zero drop count is not a drop");
  assert.equal(day.malformed, 2);
  assert.equal(day.napcat_down, 1, "a binary frame is still a frame");
  assert.equal(day.orphan_result, 1);
  assert.equal(r.stats().napcat, false);

  clock.now += 20 * 86_400_000;
  await c.say(event(1, groupMsg(1), clock.now));
  assert.deepEqual(Object.keys(r.stats().days), ["2026-10-27"], "only the last 14 UTC days are reported");
});

test("router: local refusals and a broken socket never look like a delivery", async () => {
  const { r, connect } = router();
  assert.equal((await r.act({ action: "send_group_msg", params: { message: "x" } })).error, "not allowed", "allowlist check runs before the connection check");
  assert.equal((await r.act({ action: "Send", params: {} })).error, "invalid action");
  assert.equal((await r.act({ action: "get_msg", params: [] })).error, "invalid action");
  assert.equal((await r.act({ action: "get_msg", params: null })).error, "invalid action");
  assert.equal((await r.act()).error, "invalid action");
  const c = connect();
  await c.hello();
  const read = r.act({ action: "get_msg", params: { message_id: 1 }, timeoutMs: 1 });
  const capped = r.act({ action: "get_group_info", params: {}, timeoutMs: LIMITS.maxActionTimeoutMs + 50 });
  const frames = c.ws.frames("action");
  assert.deepEqual(frames.map((f) => f.timeoutMs), [1, LIMITS.maxActionTimeoutMs]);
  const send = c.ws.send.bind(c.ws);
  c.ws.send = () => { throw new Error("socket gone"); };
  assert.equal((await r.act({ action: "get_image", params: {} })).code, CODES.NOT_CONNECTED);
  c.ws.send = send;
  for (const frame of frames) await c.say({ type: "result", id: frame.id, code: CODES.OK });
  assert.equal((await read).code, CODES.OK);
  assert.equal((await capped).code, CODES.OK);
  const pending = r.act({ action: "get_msg", params: {} });
  await r.webSocketError(c.ws);
  assert.deepEqual(await pending, { code: CODES.CONNECTION_CLOSED });
  const fresh = connect();
  await fresh.hello();
  await r.webSocketClose(fresh.ws, 1005);
  assert.deepEqual(fresh.ws.closed, { code: 1000, reason: "closing" }, "1005 is not a code a peer is allowed to send");
});

test("worker: /act rejects edge annotations before the router, and /connect still accepts them", async () => {
  const hits = [];
  const env = { CONNECTOR_KEY: KEY, ROUTER: { idFromName: (n) => n, get: () => ({ fetch: async (req) => { hits.push(new URL(req.url).pathname); return new Response("routed"); } }) } };
  const act = (headers = {}, method = "POST") => new Request("https://connector.example/act", {
    method, headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json", ...headers }, body: method === "POST" ? "{}" : undefined,
  });
  assert.equal((await worker.fetch(act({ "cf-ray": "abc" }), env)).status, 403);
  assert.equal((await worker.fetch(act({ origin: "https://example.test" }), env)).status, 403);
  assert.equal(hits.length, 0, "an annotated /act never reaches the router");
  assert.equal((await worker.fetch(new Request("https://connector.example/act", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), env)).status, 401);
  assert.equal((await worker.fetch(act({}, "GET"), env)).status, 405);
  assert.equal((await worker.fetch(act(), { ...env, CONNECTOR_KEY: "short" })).status, 503);
  assert.equal(await (await worker.fetch(new Request("https://connector.example/connect", { headers: { authorization: `Bearer ${KEY}`, upgrade: "websocket", "cf-ray": "abc" } }), env)).text(), "routed");
  assert.deepEqual(hits, ["/connect"]);
});

test("router: /act allows only the operator actions, and cloud mode still refuses unpermitted sends", async () => {
  const { r, connect } = router();
  const post = (body) => r.fetch(new Request("https://router/act", { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) }));
  const denied = await (await post({ action: "send_private_msg", params: { user_id: 1, message: "x" } })).json();
  assert.equal(denied.code, CODES.REFUSED);
  assert.equal(denied.error, "invalid action");
  const c = connect();
  await c.hello();
  assert.equal(c.ws.frames("action").length, 0, "a non-whitelisted action does not touch the socket");
  const refused = await (await post({ action: "send_group_msg", params: { group_id: 1, message: "x" } })).json();
  assert.equal(refused.code, CODES.REFUSED);
  assert.equal(refused.error, "not allowed");
  assert.equal(c.ws.frames("action").length, 0);
  const pending = post({ action: "get_login_info", params: {} });
  await new Promise((resolve) => setImmediate(resolve));
  const frame = c.ws.frames("action").at(-1);
  assert.equal(frame.action, "get_login_info");
  await c.say({ type: "result", id: frame.id, code: CODES.OK, data: { user_id: 7, nickname: "bot" } });
  assert.equal((await (await pending).json()).code, CODES.OK);
  // Read-only aggregate group info: validates group_id and strips non-aggregate fields from the response.
  assert.equal((await (await post({ action: "get_group_info", params: {} })).json()).error, "invalid action");
  assert.equal((await (await post({ action: "get_group_info", params: { group_id: -1 } })).json()).error, "invalid action");
  const groupInfo = post({ action: "get_group_info", params: { group_id: "12345", no_cache: true, extra: "drop" }, timeoutMs: 10_000 });
  await new Promise((resolve) => setImmediate(resolve));
  const groupFrame = c.ws.frames("action").at(-1);
  assert.deepEqual([groupFrame.action, groupFrame.kind, groupFrame.params], ["get_group_info", "read", { group_id: 12345, no_cache: true }]);
  await c.say({
    type: "result",
    id: groupFrame.id,
    code: CODES.OK,
    data: { group_id: 12345, group_name: "Demo Group", member_count: 42, max_member_count: 500, owner_id: 99999, members: [1, 2], group_memo: "secret" },
  });
  const groupBody = await (await groupInfo).json();
  assert.equal(groupBody.code, CODES.OK);
  assert.deepEqual(groupBody.data, { group_name: "Demo Group", member_count: 42, max_member_count: 500 });
  // #334: the scheduler Worker reads membership through /act. A read, so shadow mode lets it through.
  const member = post({ action: "get_group_member_info", params: { group_id: 1, user_id: 2, no_cache: true }, timeoutMs: 10_000 });
  await new Promise((resolve) => setImmediate(resolve));
  const lookup = c.ws.frames("action").at(-1);
  assert.equal(lookup.action, "get_group_member_info");
  assert.equal(lookup.kind, "read");
  assert.equal(lookup.timeoutMs, 10_000);
  await c.say({ type: "result", id: lookup.id, code: CODES.REJECTED, status: "failed", retcode: 100, data: null });
  assert.equal((await (await member).json()).code, CODES.REJECTED);
  // #892: the group object's see_image asks for an image through /act. A read, so shadow mode lets it through.
  const image = post({ action: "get_image", params: { file: "a1.jpg", group_id: 1 }, timeoutMs: 20_000 });
  await new Promise((resolve) => setImmediate(resolve));
  const fetchImage = c.ws.frames("action").at(-1);
  assert.equal(fetchImage.action, "get_image");
  assert.equal(fetchImage.kind, "read");
  await c.say({ type: "result", id: fetchImage.id, code: CODES.OK, data: { r2Key: `group-images/1/${"a".repeat(64)}` } });
  assert.equal((await (await image).json()).data.r2Key, `group-images/1/${"a".repeat(64)}`);
  // #976: see_image first asks the strict patch for the image of a known group message. A read too.
  const strictImage = post({ action: "qqbot_strict_image_read", params: { group_id: "1", message_id: "-5", file: "a1.jpg" }, timeoutMs: 20_000 });
  await new Promise((resolve) => setImmediate(resolve));
  const strictFrame = c.ws.frames("action").at(-1);
  assert.deepEqual([strictFrame.action, strictFrame.kind, strictFrame.params], ["qqbot_strict_image_read", "read", { group_id: "1", message_id: "-5", file: "a1.jpg" }]);
  await c.say({ type: "result", id: strictFrame.id, code: CODES.OK, data: { r2Key: `group-images/1/${"b".repeat(64)}` } });
  assert.equal((await (await strictImage).json()).data.r2Key, `group-images/1/${"b".repeat(64)}`);
  // #881: the group object reads a quoted message through /act. A read, so shadow mode lets it through.
  const quoted = post({ action: "get_msg", params: { message_id: "77" }, timeoutMs: 5_000 });
  await new Promise((resolve) => setImmediate(resolve));
  const getMsg = c.ws.frames("action").at(-1);
  assert.equal(getMsg.action, "get_msg");
  assert.equal(getMsg.kind, "read");
  await c.say({ type: "result", id: getMsg.id, code: CODES.OK, data: { message_type: "group", group_id: 1, message: [] } });
  assert.equal((await (await quoted).json()).data.group_id, 1);
  // #880: the group object's read_document uses the two strict document actions. Reads, so shadow mode lets them through.
  for (const action of ["qqbot_strict_document_capability", "qqbot_strict_document_read"]) {
    const doc = post({ action, params: { chat_type: "group", chat_id: "1" }, timeoutMs: 20_000 });
    await new Promise((resolve) => setImmediate(resolve));
    const sent = c.ws.frames("action").at(-1);
    assert.equal(sent.action, action);
    assert.equal(sent.kind, "read");
    await c.say({ type: "result", id: sent.id, code: CODES.OK, data: { version: "qqbot-strict-document-v2" } });
    assert.equal((await (await doc).json()).code, CODES.OK, action);
  }
  // #882: qqbot_strict_document_notice is allowed too (the archive resolves group_upload notices); see the #882 test below.
  for (const action of ["get_group_member_list", "set_group_kick", "send_private_msg"]) {
    assert.equal((await (await post({ action, params: { group_id: 1, user_id: 2 } })).json()).error, "invalid action", action);
  }
  assert.equal((await post("not-json")).status, 200);
  assert.equal((await (await post("not-json")).json()).error, "invalid action");
  assert.equal((await r.fetch(new Request("https://router/act", { method: "POST", body: "x".repeat(1_000_001) }))).status, 413);
});

test("router: hello carries what the connector had to drop; old duplicate records expire after a day", async () => {
  const { r, sql, clock, connect } = router();
  const c = connect();
  await c.hello();
  await c.say({ type: "hello", version: PROTOCOL_VERSION, env: "production", connectorId: "c1", selfId: 10001, napcat: true, dropped: 7 });
  assert.equal(r.stats().days["2026-10-07"].dropped, 7);
  for (let i = 1; i <= 256; i++) await c.say(event(i, groupMsg(i), clock.now));
  clock.now += 25 * 3600_000;
  for (let i = 257; i <= 512; i++) await c.say(event(i, groupMsg(i), clock.now));
  assert.equal(sql.db.prepare("SELECT count(*) AS n FROM seen").get().n, 256, "the first day's keys are gone");
  assert.equal(r.stats().days["2026-10-08"]["event:message.group"].n, 256);
});

test("group turn: only a group text message is handed to the group object", () => {
  assert.equal(groupTurnFromEvent({ post_type: "notice", notice_type: "group_increase" }), undefined);
  assert.deepEqual(groupTurnFromEvent(groupMsg(4)), { groupId: "20002", turnId: "4", question: "hi", userId: "30003" });
  const turn = groupTurnFromEvent({ ...groupMsg(4), message: [{ type: "text", data: { text: "hello" } }, { type: "image", data: { url: "https://example.invalid/a" } }] });
  assert.equal(turn.question, "hello");
  assert.equal(JSON.stringify(turn).includes("example.invalid"), false);
  assert.equal(turn.imageFiles, undefined, "an image without a file selector is not offered");
  // #892: the file selectors (never the URL or bytes) go along, at most three, so see_image can ask for them.
  const withImages = groupTurnFromEvent({ ...groupMsg(4), message: [
    { type: "text", data: { text: "这是什么" } },
    { type: "image", data: { file: "a1.jpg", url: "https://example.invalid/a" } },
    { type: "image", data: { file_id: "b2" } },
    { type: "image", data: { file: "c3.png" } },
    { type: "image", data: { file: "d4.png" } },
  ] });
  assert.deepEqual(withImages, { groupId: "20002", turnId: "4", question: "这是什么", userId: "30003", images: 3, imageFiles: ["a1.jpg", "b2", "c3.png"] });
  assert.equal(JSON.stringify(withImages).includes("example.invalid"), false);
  // #880: quoted message ids go along (a reply to the asker's own upload selects that file); nothing else of the quote.
  const quoting = groupTurnFromEvent({ ...groupMsg(4), message: [
    { type: "reply", data: { id: "-123" } }, { type: "reply", data: { id: "../x" } }, { type: "text", data: { text: "总结一下" } },
  ] });
  assert.deepEqual(quoting.replyIds, ["-123"]);
  assert.equal(groupTurnFromEvent({ post_type: "message", message_type: "private", user_id: 3, message_id: 4, message: [{ type: "text", data: { text: "hi" } }] }), undefined);
});

test("router: a group message is accepted before the model finishes, and a failed accept is not acked", async () => {
  let release;
  const model = new Promise((resolve) => { release = resolve; });
  const seen = [];
  const ns = {
    idFromName: (name) => name,
    get: (id) => ({
      fetch: async (request) => {
        seen.push(JSON.parse(await request.text()).groupId === id);
        void model;
        return new Response(JSON.stringify({ accepted: true }), { status: 202 });
      },
    }),
  };
  const { r, connect } = router({ ENVIRONMENT: "production", GROUP_AGENT: ns });
  const c = connect();
  await c.hello();
  await c.say(event(1, { ...groupMsg(9), message: [{ type: "at", data: { qq: 10001 } }, { type: "text", data: { text: "hello" } }] }, Date.parse("2026-10-07T01:00:00Z")));
  assert.deepEqual(c.ws.frames("ack"), [{ type: "ack", upTo: 1 }]);
  assert.deepEqual(seen, [true]);
  release();

  let accept = false;
  const calls = [];
  const failing = {
    idFromName: (name) => name,
    get: () => ({
      fetch: async () => {
        calls.push(accept);
        return new Response(null, { status: accept ? 202 : 500 });
      },
    }),
  };
  const again = router({ ENVIRONMENT: "production", GROUP_AGENT: failing });
  const socket = again.connect();
  await socket.hello();
  const frame = event(1, { ...groupMsg(10), message: [{ type: "at", data: { qq: 10001 } }, { type: "text", data: { text: "hello" } }] }, Date.parse("2026-10-07T01:00:00Z"));
  await socket.say(frame);
  assert.deepEqual(socket.ws.frames("ack"), [], "the connector must retry when the group object did not accept");
  assert.equal(again.sql.db.prepare("SELECT count(*) AS n FROM seen").get().n, 0);
  accept = true;
  await socket.say(frame);
  assert.deepEqual(socket.ws.frames("ack"), [{ type: "ack", upTo: 1 }]);
  assert.deepEqual(calls, [false, true], "the failed accept did not consume the dedupe key");
});

const WHEN = Date.parse("2026-10-07T01:00:00Z");
const dayStats = (r) => r.stats().days["2026-10-07"] ?? {};

test("router: a group message that does not mention the bot does not call the model or reply", async () => {
  const agent = groupAgent();
  const { r, connect } = router({ ENVIRONMENT: "production", GROUP_AGENT: agent.ns });
  const sent = watchAct(r);
  const c = connect();
  await c.hello();
  await c.say(event(1, groupMsg(11), WHEN));
  assert.deepEqual(agent.calls, []);
  assert.deepEqual(sent, []);
  assert.equal(dayStats(r).refused_send, undefined);
  assert.deepEqual(c.ws.frames("ack"), [{ type: "ack", upTo: 1 }]);
});

test("router: an @ of the bot is handed to the group object, including a string qq", async () => {
  const agent = groupAgent();
  const { r, connect } = router({ ENVIRONMENT: "production", GROUP_AGENT: agent.ns, rateLimit: { perUserPerMin: 5, globalPerHour: 30, maxQuestionLen: 500 } });
  const c = connect();
  await c.hello();
  await c.say(event(1, atBot(12, "hello", { qq: "10001" }), WHEN));
  assert.equal(agent.calls.length, 1);
  assert.equal(agent.calls[0].body.question, "hello");
  assert.equal(agent.calls[0].body.groupId, "20002");
  assert.deepEqual(c.ws.frames("ack").map((f) => f.upTo), [1]);
});

test("router: an empty @ replies and does not call the model or spend the rate limit", async () => {
  const agent = groupAgent();
  const { r, connect } = router({ ENVIRONMENT: "production", GROUP_AGENT: agent.ns, rateLimit: { perUserPerMin: 1, globalPerHour: 30, maxQuestionLen: 500 } });
  const sent = watchAct(r);
  const c = connect();
  await c.hello();
  await c.say(event(1, atBot(13, null), WHEN));
  await c.say(event(2, atBot(14, "now"), WHEN));
  assert.equal(agent.calls.length, 1);
  assert.equal(agent.calls[0].body.turnId, "14");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, "send_group_msg");
  assert.equal(sent[0].params.message[0].data.text, "在的，有什么想问的？");
  assert.equal(dayStats(r).cloud_send, 1, "the reply goes out for a group on the cloud list");
  await settle(c);
});

test("router: a too-long question uses the existing reply and does not call the model", async () => {
  const agent = groupAgent();
  const limits = { perUserPerMin: 1, globalPerHour: 30, maxQuestionLen: 2 };
  const { r, connect } = router({ ENVIRONMENT: "production", GROUP_AGENT: agent.ns, rateLimit: limits });
  const sent = watchAct(r);
  const c = connect();
  await c.hello();
  await c.say(event(1, atBot(15, "hello"), WHEN, { rateLimit: limits }));
  await c.say(event(2, atBot(16, "ok"), WHEN));
  assert.equal(agent.calls.length, 1);
  assert.equal(agent.calls[0].body.question, "ok");
  assert.equal(sent[0].params.message[0].data.text, "问题有点长，能精简一下吗 🙏");
  assert.equal(dayStats(r).cloud_send, 1);
  await settle(c);
});

test("router: the per-user limit stays silent and the group limit replies, without a model call", async () => {
  const agent = groupAgent();
  const { r, connect } = router({ ENVIRONMENT: "production", GROUP_AGENT: agent.ns, rateLimit: { perUserPerMin: 1, globalPerHour: 30, maxQuestionLen: 500 } });
  const sent = watchAct(r);
  const c = connect();
  await c.hello();
  await c.say(event(1, atBot(17, "one"), WHEN));
  await c.say(event(2, atBot(18, "two"), WHEN));
  assert.deepEqual(agent.calls.map((call) => call.body.turnId), ["17"]);
  assert.deepEqual(sent, []);
  assert.equal(dayStats(r).refused_send, undefined);

  const hourly = groupAgent();
  const limited = router({ ENVIRONMENT: "production", GROUP_AGENT: hourly.ns, rateLimit: { perUserPerMin: 5, globalPerHour: 1, maxQuestionLen: 500 } });
  const replies = watchAct(limited.r);
  const socket = limited.connect();
  await socket.hello();
  await socket.say(event(1, atBot(19, "first", { user_id: 30003 }), WHEN));
  await socket.say(event(2, atBot(20, "second", { user_id: 30004 }), WHEN));
  assert.deepEqual(hourly.calls.map((call) => call.body.turnId), ["19"]);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].params.message[0].data.text, "今天问题有点多，我先歇会儿 😴");
  assert.equal(dayStats(limited.r).cloud_send, 1);
  await settle(socket);
});

test("router: a group admin is not rate limited", async () => {
  const agent = groupAgent();
  const { r, connect } = router({
    ENVIRONMENT: "production",
    GROUP_AGENT: agent.ns,
    groups: [20002],
    admins: [30003],
    rateLimit: { perUserPerMin: 1, globalPerHour: 1, maxQuestionLen: 500 },
  });
  const c = connect();
  await c.hello();
  await c.say(event(1, atBot(21, "one"), WHEN));
  await c.say(event(2, atBot(22, "two"), WHEN));
  assert.deepEqual(agent.calls.map((call) => call.body.turnId), ["21", "22"]);
});

test("router: a group outside the whitelist is ignored", async () => {
  const agent = groupAgent();
  const { r, connect } = router({ ENVIRONMENT: "production", GROUP_AGENT: agent.ns });
  const c = connect();
  await c.hello();
  await c.say(event(1, atBot(23, "hello"), WHEN, { inScope: false, groupModel: { alias: "hydrogen" } }));
  assert.deepEqual(agent.calls, []);
  assert.deepEqual(c.ws.frames("ack"), [{ type: "ack", upTo: 1 }]);
  assert.equal(r.stats().days["2026-10-07"]["event:message.group"].n, 1);
});

test("router (#1742): handOff omits selected so the group object resolves models from D1", async () => {
  const limits = { perUserPerMin: 20, globalPerHour: 20, maxQuestionLen: 500 };
  const agent = groupAgent();
  const { connect } = router({
    ENVIRONMENT: "production",
    GROUP_AGENT: agent.ns,
    rateLimit: limits,
    groupModels: { "20002": { alias: "ds41" } },
  });
  const c = connect();
  await c.hello();
  await c.say(event(1, atBot(30, "hello"), WHEN, { groupModel: { alias: "hydrogen" }, rateLimit: limits }));
  assert.equal(agent.calls.length, 1);
  assert.equal(agent.calls[0].body.selected, undefined);
});

test("router: a failed accept releases the rate slot so the retry still reaches the object", async () => {
  let accept = false;
  const agent = groupAgent(() => new Response(null, { status: accept ? 202 : 500 }));
  const { connect, sql } = router({
    ENVIRONMENT: "production",
    GROUP_AGENT: agent.ns,
    rateLimit: { perUserPerMin: 1, globalPerHour: 30, maxQuestionLen: 500 },
  });
  const c = connect();
  await c.hello();
  const frame = event(1, atBot(35, "retry"), WHEN);
  await c.say(frame);
  assert.equal(agent.calls.length, 1);
  assert.equal(sql.db.prepare("SELECT count(*) AS n FROM seen").get().n, 0);
  accept = true;
  await c.say(frame);
  assert.equal(agent.calls.length, 2);
  assert.deepEqual(c.ws.frames("ack"), [{ type: "ack", upTo: 1 }]);
});

test("cloud groups (#723): the list parses strictly and only a group message to a listed group passes", () => {
  assert.deepEqual([...cloudGroupSet("20002, 11\n 0 x 012 -3")], ["20002", "11"]);
  assert.deepEqual([...cloudGroupSet([20002, "11", 1.5, null])], ["20002", "11"]);
  assert.equal(cloudGroupSet(undefined).size, 0);
  const groups = cloudGroupSet("20002");
  assert.equal(groupSendAllowed("send_group_msg", { group_id: 20002 }, groups), true);
  assert.equal(groupSendAllowed("send_group_forward_msg", { group_id: "20002" }, groups), true);
  assert.equal(groupSendAllowed("send_group_msg", { group_id: 11 }, groups), false);
  for (const action of ["send_private_msg", "delete_msg", "set_group_ban", "send_msg", "upload_group_file"])
    assert.equal(groupSendAllowed(action, { group_id: 20002, user_id: 1 }, groups), false, action);
  assert.equal(groupSendAllowed("send_group_msg", { group_id: 20002 }, new Set()), false);
});

test("router (#723): only a group message to a group on CLOUD_GROUPS is sent; everything else is still refused in code", async () => {
  const { r, connect } = router({ ENVIRONMENT: "staging", CLOUD_GROUPS: "20002" });
  const c = connect();
  await c.say({ type: "hello", version: PROTOCOL_VERSION, env: "staging", connectorId: "c1", selfId: 10001, napcat: true });
  for (const [action, params] of [["send_group_msg", { group_id: 11, message: [] }], ["send_private_msg", { user_id: 30003, message: [] }], ["set_group_ban", { group_id: 20002, user_id: 30003 }], ["delete_msg", { message_id: 1 }]]) {
    const res = await r.act({ action, params });
    assert.deepEqual([res.code, res.error], [CODES.REFUSED, "not allowed"], action);
  }
  assert.equal(c.ws.frames("action").length, 0);
  const pending = r.act({ action: "send_group_msg", params: { group_id: 20002, message: [] } });
  const frame = c.ws.frames("action")[0];
  assert.equal(frame.kind, "send");
  await c.say({ type: "result", id: frame.id, code: CODES.OK, data: { message_id: 9 } });
  assert.equal((await pending).code, CODES.OK);
  const stats = r.stats();
  assert.equal(stats.cloudGroups, 1);
  assert.equal(JSON.stringify(stats).includes("20002"), false, "stats count the list, never show a group id");
  assert.equal(stats.days["2026-10-07"].cloud_send, 1);
  assert.equal(stats.days["2026-10-07"].refused_send, 4);
});

test("router (#723): a group not on CLOUD_GROUPS stays shadow even with the group object bound", async () => {
  for (const list of ["", "11"]) {
    const agent = groupAgent();
    const { r, connect } = router({ ENVIRONMENT: "production", GROUP_AGENT: agent.ns, CLOUD_GROUPS: list });
    const c = connect();
    await c.hello();
    await c.say(event(1, atBot(60, "hello"), WHEN));
    await c.say(event(2, atBot(61, null), WHEN));
    assert.deepEqual(agent.calls, [], `list ${JSON.stringify(list)}`);
    assert.equal(c.ws.frames("action").length, 0, "no empty-@ reply either");
    assert.deepEqual(c.ws.frames("ack").map((f) => f.upTo), [1, 2]);
    assert.equal(r.stats().days["2026-10-07"]["event:message.group"].n, 2);
  }
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
// #334 撤回复读：路由 DO 用 bot 的同一份判断，只在云上群、只对标了 antiRepeat 的事件。
const say4 = async (c, start, frameExtra = { antiRepeat: true }, over = {}) => {
  for (let i = 0; i < 4; i++) await c.say(event(start + i, groupMsg(100 + start + i, { user_id: 30003 + i, message: [{ type: "text", data: { text: "复读" } }], ...over }), WHEN, frameExtra));
};

test("router (#334): the fourth copy in a cloud group withdraws all four and warns once; the repeat is not handed to the model", async () => {
  const agent = groupAgent();
  const { r, connect } = router({ ENVIRONMENT: "staging", GROUP_AGENT: agent.ns, CLOUD_GROUPS: "20002" });
  const c = connect();
  await c.say({ type: "hello", version: PROTOCOL_VERSION, env: "staging", connectorId: "c1", selfId: 10001, napcat: true });
  await say4(c, 1);
  await tick();
  const deletes = c.ws.frames("action").filter((f) => f.action === "delete_msg");
  assert.deepEqual(deletes.map((f) => f.params.message_id).sort(), [101, 102, 103, 104]);
  for (const f of deletes) await c.say({ type: "result", id: f.id, code: CODES.OK, status: "ok", retcode: 0 });
  await tick();
  const warns = c.ws.frames("action").filter((f) => f.action === "send_group_msg");
  assert.equal(warns.length, 1);
  assert.equal(warns[0].params.group_id, 20002);
  assert.equal(warns[0].params.message[0].data.text, "本群禁止复读");
  // A fifth copy, even @ the bot, is withdrawn on its own and never reaches the group object.
  await c.say(event(5, groupMsg(105, { message: [{ type: "text", data: { text: "复读" } }] }), WHEN, { antiRepeat: true }));
  await tick();
  assert.deepEqual(c.ws.frames("action").filter((f) => f.action === "delete_msg").map((f) => f.params.message_id).at(-1), 105);
  assert.equal(c.ws.frames("action").filter((f) => f.action === "send_group_msg").length, 1, "one warning per streak");
  assert.deepEqual(c.ws.frames("ack").map((f) => f.upTo), [1, 2, 3, 4, 5]);
  const day = r.stats().days["2026-10-07"];
  assert.equal(day.anti_repeat, 2);
  assert.equal(day.anti_repeat_withdrawn, 4);
});

test("router (#334): no withdrawal outside the cloud list, without the host's antiRepeat mark, or for a message it never saw", async () => {
  for (const [list, extra] of [["11", { antiRepeat: true }], ["20002", {}], ["20002", { antiRepeat: false }]]) {
    const { connect } = router({ ENVIRONMENT: "staging", CLOUD_GROUPS: list });
    const c = connect();
    await c.say({ type: "hello", version: PROTOCOL_VERSION, env: "staging", connectorId: "c1", selfId: 10001, napcat: true });
    await say4(c, 1, extra);
    await tick();
    assert.equal(c.ws.frames("action").length, 0, `list ${list} ${JSON.stringify(extra)}`);
  }
  const { r, connect } = router({ ENVIRONMENT: "staging", CLOUD_GROUPS: "20002" });
  const c = connect();
  await c.say({ type: "hello", version: PROTOCOL_VERSION, env: "staging", connectorId: "c1", selfId: 10001, napcat: true });
  await c.say(event(1, groupMsg(101), WHEN, { antiRepeat: true }));
  assert.deepEqual([(await r.act({ action: "delete_msg", params: { message_id: 999 } })).code], [CODES.REFUSED], "an id from nowhere");
  assert.equal(c.ws.frames("action").length, 0);
  // A message seen in a cloud group may be withdrawn; once the group leaves the list it may not.
  const pending = r.act({ action: "delete_msg", params: { message_id: 101 } });
  const frame = c.ws.frames("action")[0];
  await c.say({ type: "result", id: frame.id, code: CODES.OK, status: "ok", retcode: 0 });
  assert.equal((await pending).code, CODES.OK);
  r.env = { ...r.env, CLOUD_GROUPS: "" };
  assert.equal((await r.act({ action: "delete_msg", params: { message_id: 101 } })).code, CODES.REFUSED);
});

test("worker (#334): /act still refuses delete_msg from outside", async () => {
  const { r } = router({ ENVIRONMENT: "staging", CLOUD_GROUPS: "20002" });
  const res = await r.actHttp(new Request("https://router/act", { method: "POST", body: JSON.stringify({ action: "delete_msg", params: { message_id: 1 } }) }));
  assert.deepEqual(await res.json(), { code: CODES.REFUSED, error: "invalid action" });
});

// #334 算命禁言：路由 DO 用 bot 的同一份判断（src/fortune-mute.js）。
const fortuneAsk = (id, over = {}) => groupMsg(id, { message: [{ type: "at", data: { qq: 10001 } }, { type: "text", data: { text: "帮我算命" } }], ...over });
async function answer(c, reply) {
  for (let i = 0; i < 20; i++) {
    await tick();
    const open = c.ws.frames("action").filter((f) => !c.answered?.has(f.id));
    if (!open.length) continue;
    c.answered ??= new Set();
    for (const f of open) { c.answered.add(f.id); await c.say({ type: "result", id: f.id, code: CODES.OK, status: "ok", retcode: 0, ...reply(f) }); }
  }
}
const roles = (botRole, targetRole) => (f) => f.action === "get_group_member_info"
  ? { data: { group_id: f.params.group_id, user_id: f.params.user_id, role: f.params.user_id === 10001 ? botRole : targetRole } }
  : { data: { message_id: 1 } };

test("router (#334): a direct fortune request in a cloud group mutes the member for a day, posts the neutral notice, and never reaches the model", async () => {
  const agent = groupAgent();
  const { r, connect } = router({ ENVIRONMENT: "staging", GROUP_AGENT: agent.ns, CLOUD_GROUPS: "20002" });
  const c = connect();
  await c.say({ type: "hello", version: PROTOCOL_VERSION, env: "staging", connectorId: "c1", selfId: 10001, napcat: true });
  await c.say(event(1, fortuneAsk(201), WHEN, { fortuneMute: true }));
  await answer(c, roles("admin", "member"));
  const actions = c.ws.frames("action");
  assert.deepEqual(actions.filter((f) => f.action === "set_group_ban").map((f) => f.params), [{ group_id: 20002, user_id: 30003, duration: 86400 }]);
  assert.ok(actions.filter((f) => f.action === "get_group_member_info").every((f) => f.params.no_cache === true));
  assert.deepEqual(actions.filter((f) => f.action === "send_group_msg").map((f) => f.params.message[0].data.text), ["本群不受理算命、占卜、算卦请求。"]);
  assert.deepEqual(agent.calls, []);
  assert.deepEqual(c.ws.frames("ack").map((f) => f.upTo), [1]);
  // The same event again (connector resend) is a duplicate: no second ban.
  await c.say(event(2, fortuneAsk(201), WHEN, { fortuneMute: true }));
  await answer(c, roles("admin", "member"));
  assert.equal(c.ws.frames("action").filter((f) => f.action === "set_group_ban").length, 1);
  assert.equal(r.stats().days["2026-10-07"].fortune_sent, 1);
});

test("router (#334): no ban for admins, a bot without rights, unmarked groups, or a quote of someone else; the quote case still reaches the model", async () => {
  for (const [extra, reply, label] of [
    [{ fortuneMute: true, admin: true }, roles("admin", "member"), "configured admin"],
    [{ fortuneMute: true }, roles("member", "member"), "bot is not admin"],
    [{ fortuneMute: true }, roles("admin", "admin"), "target is admin"],
    [{}, roles("admin", "member"), "switch off"],
  ]) {
    const { connect } = router({ ENVIRONMENT: "staging", CLOUD_GROUPS: "20002" });
    const c = connect();
    await c.say({ type: "hello", version: PROTOCOL_VERSION, env: "staging", connectorId: "c1", selfId: 10001, napcat: true });
    await c.say(event(1, fortuneAsk(201), WHEN, extra));
    await answer(c, reply);
    assert.equal(c.ws.frames("action").filter((f) => f.action === "set_group_ban").length, 0, label);
  }
  const agent = groupAgent();
  const { connect } = router({ ENVIRONMENT: "staging", GROUP_AGENT: agent.ns, CLOUD_GROUPS: "20002" });
  const c = connect();
  await c.say({ type: "hello", version: PROTOCOL_VERSION, env: "staging", connectorId: "c1", selfId: 10001, napcat: true });
  const quoting = groupMsg(301, { message: [{ type: "reply", data: { id: "55" } }, { type: "at", data: { qq: 10001 } }, { type: "text", data: { text: "帮我算命" } }] });
  const said = c.say(event(1, quoting, WHEN, { fortuneMute: true }));
  await answer(c, (f) => f.action === "get_msg" ? { data: { message_id: 55, group_id: 20002, user_id: 30009 } } : {});
  await said;
  assert.equal(c.ws.frames("action").filter((f) => f.action === "set_group_ban").length, 0);
  assert.equal(agent.calls.length, 1, "not the bot's message: handled like any other @");
});

test("router (#334): set_group_ban passes only as the fortune rule: a cloud group, a day, someone seen speaking there", async () => {
  const { r, connect } = router({ ENVIRONMENT: "staging", CLOUD_GROUPS: "20002" });
  const c = connect();
  await c.say({ type: "hello", version: PROTOCOL_VERSION, env: "staging", connectorId: "c1", selfId: 10001, napcat: true });
  await c.say(event(1, groupMsg(401), WHEN));
  for (const params of [{ group_id: 20002, user_id: 30003, duration: 60 }, { group_id: 20002, user_id: 49999, duration: 86400 }, { group_id: 11, user_id: 30003, duration: 86400 }]) {
    assert.equal((await r.act({ action: "set_group_ban", params })).code, CODES.REFUSED, JSON.stringify(params));
  }
  const pending = r.act({ action: "set_group_ban", params: { group_id: 20002, user_id: 30003, duration: 86400 } });
  const frame = c.ws.frames("action")[0];
  await c.say({ type: "result", id: frame.id, code: CODES.OK, status: "ok", retcode: 0 });
  assert.equal((await pending).code, CODES.OK);
});

// #334 存档：GROUP_INGEST=on 时，云上群的每条群消息先交给群 DO 的 /ingest。#1018：存档失败仍回 ack、仍交给模型；对象不可达才不回 ack。
function ingestingAgent(ingestStatus = () => 200) {
  const ingests = [], turns = [];
  return {
    ingests, turns,
    ns: {
      idFromName: (name) => name,
      get: (id) => ({
        fetch: async (request) => {
          const body = JSON.parse(await request.text());
          if (new URL(request.url).pathname === "/ingest") {
            ingests.push({ id, body });
            return new Response(null, { status: ingestStatus(body) });
          }
          turns.push({ id, body });
          return new Response(JSON.stringify({ accepted: true }), { status: 202 });
        },
      }),
    },
  };
}

test("router (#334): with GROUP_INGEST on, every cloud group message is ingested before the ack, mentioned or not", async () => {
  const agent = ingestingAgent();
  const { r, connect } = router({ ENVIRONMENT: "production", GROUP_AGENT: agent.ns, CLOUD_GROUPS: "20002", GROUP_INGEST: "on" });
  const c = connect();
  await c.hello();
  await c.say(event(1, groupMsg(201), WHEN));
  await c.say(event(2, atBot(202, "hello"), WHEN));
  await c.say(event(3, groupMsg(203, { group_id: 11 }), WHEN));
  await c.say(event(4, { post_type: "notice", notice_type: "group_increase", group_id: 20002 }, WHEN));
  await c.say(event(1, groupMsg(201), WHEN));
  assert.deepEqual(agent.ingests.map((i) => [i.id, i.body.event.message_id, i.body.receivedAt]), [["20002", 201, WHEN], ["20002", 202, WHEN]], "other groups, notices and duplicates are not ingested");
  assert.deepEqual(agent.turns.map((t) => t.body.turnId), ["202"], "only the mention reaches the model");
  assert.deepEqual(c.ws.frames("ack").map((f) => f.upTo), [1, 2, 3, 4, 1]);
  assert.equal(r.stats().days["2026-10-07"].ingest, 2);
});

test("router (#1018): a failed ingest still opens the turn and is acked once; a resend is not a second turn", async () => {
  const agent = ingestingAgent(() => 503);
  const { r, connect } = router({ ENVIRONMENT: "staging", GROUP_AGENT: agent.ns, CLOUD_GROUPS: "20002", GROUP_INGEST: "on" });
  const c = connect();
  await c.say({ type: "hello", version: PROTOCOL_VERSION, env: "staging", connectorId: "c1", selfId: 10001, napcat: true });
  const frame = event(1, atBot(301, "hello"), WHEN, { antiRepeat: true });
  await c.say(frame);
  await c.say(frame);
  assert.deepEqual(c.ws.frames("ack").map((f) => f.upTo), [1, 1]);
  assert.deepEqual(agent.turns.map((t) => t.body.turnId), ["301"]);
  assert.equal(r.stats().days["2026-10-07"].ingest_failed, 1, "the resend is a duplicate and is not ingested again");
  assert.equal(agent.ingests.length, 1);
  // The handled message counts once. Two more copies are not yet a streak of four.
  for (let i = 2; i <= 3; i++) await c.say(event(i, groupMsg(300 + i, { user_id: 30003 + i, message: [{ type: "at", data: { qq: 10001 } }, { type: "text", data: { text: "hello" } }] }), WHEN, { antiRepeat: true }));
  await tick();
  assert.equal(c.ws.frames("action").filter((f) => f.action === "delete_msg").length, 0);
  // A message that does not mention the bot is still acked when only the archive failed.
  await c.say(event(4, groupMsg(304), WHEN));
  assert.deepEqual(c.ws.frames("ack").map((f) => f.upTo).slice(-1), [4]);
  assert.equal(agent.turns.length, 3, "the plain message is not a turn; the two extra mentions are");
  // The object being unreachable still withholds ack, so the connector retries.
  const throwing = { idFromName: (n) => n, get: () => ({ fetch: async () => { throw new Error("down"); } }) };
  const other = router({ ENVIRONMENT: "production", GROUP_AGENT: throwing, CLOUD_GROUPS: "20002", GROUP_INGEST: "on" });
  const d = other.connect();
  await d.hello();
  await d.say(event(1, groupMsg(310), WHEN));
  assert.deepEqual(d.ws.frames("ack"), []);
  assert.equal(other.r.stats().days["2026-10-07"].ingest_failed, 1);
});

test("router (#334, #1742): GROUP_INGEST defaults on; repeats are ingested unless GROUP_INGEST is 'off'", async () => {
  const agent = ingestingAgent();
  const { connect } = router({ ENVIRONMENT: "staging", GROUP_AGENT: agent.ns, CLOUD_GROUPS: "20002", GROUP_INGEST: undefined });
  const c = connect();
  await c.say({ type: "hello", version: PROTOCOL_VERSION, env: "staging", connectorId: "c1", selfId: 10001, napcat: true });
  await say4(c, 1);
  await tick();
  assert.equal(agent.ingests.length, 4);
  for (const f of c.ws.frames("action")) await c.say({ type: "result", id: f.id, code: CODES.OK, status: "ok", retcode: 0 });
  const off = ingestingAgent();
  const plain = router({ ENVIRONMENT: "production", GROUP_AGENT: off.ns, CLOUD_GROUPS: "20002", GROUP_INGEST: "off" });
  const p = plain.connect();
  await p.hello();
  await p.say(event(1, groupMsg(401), WHEN));
  assert.deepEqual(off.ingests, []);
  assert.deepEqual(p.ws.frames("ack").map((f) => f.upTo), [1]);
});

const SUBMISSION = "投稿公开面经：一面问了重试和幂等，二面问了限流。";
const textMsg = (id, text, over = {}) => groupMsg(id, { message: [{ type: "text", data: { text } }], ...over });

test("#923 interview entry: the bot's command shape, with or without @, and whether it is text only", () => {
  assert.deepEqual(interviewFromEvent(textMsg(31, `  ${SUBMISSION} `), 10001), { groupId: "20002", turnId: "31", userId: "30003", text: SUBMISSION, directOnly: true });
  assert.equal(interviewFromEvent(atBot(32, SUBMISSION), 10001).directOnly, true);
  assert.equal(interviewFromEvent(atBot(33, SUBMISSION, { qq: 99999 }), 10001).directOnly, false, "an @ of someone else is not direct text");
  const withImage = groupMsg(34, { message: [{ type: "text", data: { text: SUBMISSION } }, { type: "image", data: { file: "a.jpg" } }] });
  assert.equal(interviewFromEvent(withImage, 10001).directOnly, false);
  const quoted = groupMsg(35, { message: [{ type: "reply", data: { id: "9" } }, { type: "text", data: { text: SUBMISSION } }] });
  assert.equal(interviewFromEvent(quoted, 10001).directOnly, false);
  assert.equal(interviewFromEvent(textMsg(36, "查询我的面经"), 10001).text, "查询我的面经");
  for (const text of ["他说投稿公开面经：很好", "面经怎么投稿", "hi"]) assert.equal(interviewFromEvent(textMsg(37, text), 10001), undefined);
  assert.equal(interviewFromEvent({ ...textMsg(38, SUBMISSION), message_type: "private" }, 10001), undefined);
  assert.equal(interviewFromEvent(textMsg(39, SUBMISSION, { user_id: "x" }), 10001), undefined);
});

test("#923 router: an interview command goes to /interview, never to /turn, and spends no rate limit", async () => {
  const agent = groupAgent();
  const { r, connect } = router({ ENVIRONMENT: "production", GROUP_AGENT: agent.ns, rateLimit: { perUserPerMin: 1, globalPerHour: 30, maxQuestionLen: 500 } });
  const sent = watchAct(r);
  const c = connect();
  await c.hello();
  await c.say(event(1, textMsg(41, SUBMISSION), WHEN));
  await c.say(event(2, atBot(42, SUBMISSION), WHEN));
  assert.deepEqual(agent.calls.map((call) => [call.path, call.body.turnId]), [["/interview", "41"], ["/interview", "42"]]);
  assert.deepEqual(agent.calls[0].body, { groupId: "20002", turnId: "41", userId: "30003", text: SUBMISSION, directOnly: true });
  // The one-per-minute slot is still free for an ordinary question.
  await c.say(event(3, atBot(43, "普通问题"), WHEN));
  assert.deepEqual(agent.calls.map((call) => call.path), ["/interview", "/interview", "/turn"]);
  assert.deepEqual(sent, []);
  assert.deepEqual(c.ws.frames("ack").map((f) => f.upTo), [1, 2, 3]);
  assert.equal(dayStats(r).interview, 2);
});

test("#923 router: not for a group outside the cloud list or the whitelist, and a refused accept is not acked", async () => {
  const agent = groupAgent();
  const { connect } = router({ ENVIRONMENT: "production", GROUP_AGENT: agent.ns, CLOUD_GROUPS: "11" });
  const c = connect();
  await c.hello();
  await c.say(event(1, textMsg(51, SUBMISSION), WHEN));
  assert.deepEqual(agent.calls, []);
  const scoped = groupAgent();
  const second = router({ ENVIRONMENT: "production", GROUP_AGENT: scoped.ns }).connect();
  await second.hello();
  await second.say(event(1, textMsg(52, SUBMISSION), WHEN, { inScope: false }));
  assert.deepEqual(scoped.calls, []);
  const failing = groupAgent(() => new Response(null, { status: 503 }));
  const third = router({ ENVIRONMENT: "production", GROUP_AGENT: failing.ns }).connect();
  await third.hello();
  await third.say(event(1, textMsg(53, SUBMISSION), WHEN));
  assert.equal(failing.calls.length, 1);
  assert.deepEqual(third.ws.frames("ack"), []);
});

// #882 群文件：云上群的文件消息、上传通知和撤回交给群 DO 的 /files。存档在群 DO 里排队，不挡 ack。
function filesAgent(status = () => 202) {
  const files = [], turns = [];
  return {
    files, turns,
    ns: {
      idFromName: (name) => name,
      get: (id) => ({
        fetch: async (request) => {
          const body = JSON.parse(await request.text());
          if (new URL(request.url).pathname === "/files") {
            files.push({ id, body });
            return new Response(null, { status: status(body) });
          }
          turns.push({ id, body });
          return new Response(JSON.stringify({ accepted: true }), { status: 202 });
        },
      }),
    },
  };
}
const fileMsg = (id, over = {}) => groupMsg(id, { message: [{ type: "file", data: { file: "notes.md", file_id: "/abc", file_size: "12" } }], ...over });
const uploadNotice = (over = {}) => ({ post_type: "notice", notice_type: "group_upload", group_id: 20002, user_id: 30003, file: { id: "/abc", name: "notes.md", size: 12, busid: 102 }, ...over });
const recallNotice = (over = {}) => ({ post_type: "notice", notice_type: "group_recall", group_id: 20002, user_id: 30003, operator_id: 30003, message_id: 501, ...over });

test("router (#882): file messages, upload notices and recalls of a cloud group go to its object's /files, nothing else does", async () => {
  const agent = filesAgent();
  const { r, connect } = router({ ENVIRONMENT: "staging", GROUP_AGENT: agent.ns, CLOUD_GROUPS: "20002" });
  const c = connect();
  await c.say({ type: "hello", version: PROTOCOL_VERSION, env: "staging", connectorId: "c1", selfId: 10001, napcat: true });
  await c.say(event(1, fileMsg(501), WHEN));
  await c.say(event(2, uploadNotice(), WHEN));
  await c.say(event(3, recallNotice(), WHEN));
  await c.say(event(4, groupMsg(502), WHEN));
  await c.say(event(5, fileMsg(503, { group_id: 11 }), WHEN));
  await c.say(event(6, uploadNotice({ group_id: 11 }), WHEN));
  await c.say(event(7, { post_type: "notice", notice_type: "group_increase", group_id: 20002, user_id: 30003 }, WHEN));
  await c.say(event(8, fileMsg(504, { message_type: "private", group_id: undefined }), WHEN));
  await c.say(event(1, fileMsg(501), WHEN));
  assert.deepEqual(agent.files.map((f) => [f.id, f.body.event.post_type, f.body.event.notice_type ?? f.body.event.message_id]),
    [["20002", "message", 501], ["20002", "notice", "group_upload"], ["20002", "notice", "group_recall"]], "other groups, plain messages, other notices, private files and duplicates are not sent");
  assert.deepEqual(c.ws.frames("ack").map((f) => f.upTo), [1, 2, 3, 4, 5, 6, 7, 8, 1]);
  assert.equal(r.stats().days["2026-10-07"].group_files, 3);
});

test("router (#882): a failed /files is counted and still acked; archiving never holds the event", async () => {
  const agent = filesAgent(() => 503);
  const { r, connect } = router({ ENVIRONMENT: "staging", GROUP_AGENT: agent.ns, CLOUD_GROUPS: "20002" });
  const c = connect();
  await c.say({ type: "hello", version: PROTOCOL_VERSION, env: "staging", connectorId: "c1", selfId: 10001, napcat: true });
  await c.say(event(1, fileMsg(601), WHEN));
  assert.deepEqual(c.ws.frames("ack").map((f) => f.upTo), [1]);
  assert.equal(r.stats().days["2026-10-07"].group_files_failed, 1);
  const none = router({ ENVIRONMENT: "staging", CLOUD_GROUPS: "20002" });
  const d = none.connect();
  await d.say({ type: "hello", version: PROTOCOL_VERSION, env: "staging", connectorId: "c1", selfId: 10001, napcat: true });
  await d.say(event(1, fileMsg(602), WHEN));
  assert.deepEqual(d.ws.frames("ack").map((f) => f.upTo), [1], "without a group object binding the event is only recorded");
});

test("router (#882): the group object's archive reads through /act with the three strict-document reads only", async () => {
  const { r, connect } = router({ ENVIRONMENT: "staging", CLOUD_GROUPS: "20002" });
  const c = connect();
  await c.say({ type: "hello", version: PROTOCOL_VERSION, env: "staging", connectorId: "c1", selfId: 10001, napcat: true });
  const post = (body) => r.fetch(new Request("https://router/act", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  for (const action of ["qqbot_strict_document_capability", "qqbot_strict_document_notice", "qqbot_strict_document_read"]) {
    const pending = post({ action, params: { chat_id: "20002" }, timeoutMs: 60_000 });
    await new Promise((resolve) => setImmediate(resolve));
    const frame = c.ws.frames("action").at(-1);
    assert.equal(frame.action, action);
    assert.equal(frame.kind, "read");
    await c.say({ type: "result", id: frame.id, code: CODES.OK, data: { version: "v" } });
    assert.equal((await (await pending).json()).code, CODES.OK, action);
  }
  for (const action of ["qqbot_strict_document_other", "get_file", "upload_private_file"]) {
    assert.equal((await (await post({ action, params: { group_id: 20002 } })).json()).error, "invalid action", action);
  }
});

// #882 回发：upload_group_file 只放行往云上群、只带本群存档对象的 r2Key，绝不带本机路径。
test("cloud groups (#882): upload_group_file passes only to a listed group, with that group's archive key and a plain name", async () => {
  const groups = cloudGroupSet("20002");
  const key = `group-files/20002/${"a".repeat(64)}`;
  assert.equal(groupSendAllowed("upload_group_file", { group_id: 20002, r2Key: key, name: "纪要.md" }, groups), true);
  for (const params of [
    { group_id: 11, r2Key: `group-files/11/${"a".repeat(64)}`, name: "a.md" },
    { group_id: 20002, r2Key: `group-files/20009/${"a".repeat(64)}`, name: "a.md" },
    { group_id: 20002, r2Key: `group-images/20002/${"a".repeat(64)}`, name: "a.md" },
    { group_id: 20002, r2Key: key, name: "a.md", file: "/etc/hosts" },
    { group_id: 20002, file: "/etc/hosts", name: "a.md" },
    { group_id: 20002, r2Key: key, name: "../a.md" },
    { group_id: 20002, r2Key: key },
  ]) assert.equal(groupSendAllowed("upload_group_file", params, groups), false, JSON.stringify(params));
  const { r, connect } = router({ ENVIRONMENT: "staging", CLOUD_GROUPS: "20002" });
  const c = connect();
  await c.say({ type: "hello", version: PROTOCOL_VERSION, env: "staging", connectorId: "c1", selfId: 10001, napcat: true });
  const post = (body) => r.fetch(new Request("https://router/act", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  const pending = post({ action: "upload_group_file", params: { group_id: 20002, r2Key: key, name: "纪要.md" }, timeoutMs: 60_000 });
  await new Promise((resolve) => setImmediate(resolve));
  const frame = c.ws.frames("action").at(-1);
  assert.deepEqual([frame.action, frame.kind, frame.params], ["upload_group_file", "send", { group_id: 20002, r2Key: key, name: "纪要.md" }]);
  await c.say({ type: "result", id: frame.id, code: CODES.OK, data: null });
  assert.equal((await (await pending).json()).code, CODES.OK);
  assert.equal((await (await post({ action: "upload_group_file", params: { group_id: 20002, file: "/etc/hosts", name: "x" } })).json()).error, "not allowed");
});


// #877: /stop and /reset-context in a cloud group go to the group object's /control, before the trigger check and the
// rate limit, and are never asked as a question. Other groups are untouched.
test("router: a cloud group's control command goes to /control, never to /turn", async () => {
  const paths = [];
  let status = 200;
  const ns = {
    idFromName: (name) => name,
    get: (id) => ({ fetch: async (request) => { paths.push({ id, path: new URL(request.url).pathname, body: JSON.parse(await request.text()) }); return new Response("{}", { status }); } }),
  };
  const { connect } = router({ ENVIRONMENT: "production", GROUP_AGENT: ns, rateLimit: { perUserPerMin: 1, globalPerHour: 30, maxQuestionLen: 500 } });
  const c = connect();
  await c.hello();
  await c.say(event(1, groupMsg(41, { message: [{ type: "text", data: { text: "/stop" } }] }), WHEN));
  await c.say(event(2, groupMsg(42, { message: [{ type: "text", data: { text: "/reset-context" } }] }), WHEN));
  await c.say(event(3, atBot(43, " /stop"), WHEN));
  assert.deepEqual(paths.map((p) => p.path), ["/control", "/control", "/control"]);
  assert.deepEqual(paths[1], { id: "20002", path: "/control", body: { groupId: "20002", turnId: "42", command: "reset_context", userId: "30003" } });
  assert.deepEqual(c.ws.frames("ack").map((f) => f.upTo), [1, 2, 3]);
  // Not acked when the object fails, so the connector sends it again.
  status = 503;
  await c.say(event(4, groupMsg(44, { message: [{ type: "text", data: { text: "/stop" } }] }), WHEN));
  assert.deepEqual(c.ws.frames("ack").map((f) => f.upTo), [1, 2, 3]);
  // "/stop" with other content is an ordinary message: no @, no model.
  status = 200;
  await c.say(event(5, groupMsg(45, { message: [{ type: "text", data: { text: "/stop 一下" } }] }), WHEN));
  assert.equal(paths.length, 4);
  // #1171: /compact is the same command as /reset-context, under the same wire name.
  await c.say(event(6, groupMsg(46, { message: [{ type: "text", data: { text: "/compact" } }] }), WHEN));
  assert.deepEqual(paths[4], { id: "20002", path: "/control", body: { groupId: "20002", turnId: "46", command: "reset_context", userId: "30003" } });
});

test("router: /refusal and /reply-blocklist carry their text to /control (#878)", async () => {
  const bodies = [];
  const ns = { idFromName: (name) => name, get: () => ({ fetch: async (request) => { bodies.push(JSON.parse(await request.text())); return new Response("{}", { status: 200 }); } }) };
  const { connect } = router({ ENVIRONMENT: "production", GROUP_AGENT: ns });
  const c = connect();
  await c.hello();
  await c.say(event(1, groupMsg(51, { message: [{ type: "text", data: { text: " /refusal status 40004 " } }] }), WHEN));
  await c.say(event(2, groupMsg(52, { message: [{ type: "text", data: { text: "/reply-blocklist global block 40005" } }] }), WHEN));
  assert.deepEqual(bodies.map((b) => [b.command, b.text]), [["refusal", "/refusal status 40004"], ["reply_blocklist", "/reply-blocklist global block 40005"]]);
});

test("router: @bot JOYE goes to /control as joye; JOYE without the @, lowercase or with more text stays ordinary", async () => {
  const paths = [];
  const ns = { idFromName: (name) => name, get: () => ({ fetch: async (request) => { paths.push({ path: new URL(request.url).pathname, body: JSON.parse(await request.text()) }); return new Response("{}", { status: 202 }); } }) };
  const { connect } = router({ ENVIRONMENT: "production", GROUP_AGENT: ns, rateLimit: { perUserPerMin: 30, globalPerHour: 30, maxQuestionLen: 500 } });
  const c = connect();
  await c.hello();
  await c.say(event(1, atBot(61, " JOYE "), WHEN));
  assert.deepEqual(paths, [{ path: "/control", body: { groupId: "20002", turnId: "61", command: "joye", userId: "30003" } }]);
  await c.say(event(2, groupMsg(62, { message: [{ type: "text", data: { text: "JOYE" } }] }), WHEN));
  await c.say(event(3, atBot(63, "joye"), WHEN));
  await c.say(event(4, atBot(64, "JOYE 你好"), WHEN));
  await c.say(event(5, atBot(65, "JOYE", { qq: 99999 }), WHEN));
  assert.deepEqual(paths.slice(1).map((p) => p.body.command), [undefined, undefined]);
  assert.deepEqual(c.ws.frames("ack").map((f) => f.upTo), [1, 2, 3, 4, 5]);
});

// #1147 复读计数和云上群消息 id 存 DO SQLite：消息之间重建 DO（模拟休眠驱逐）也照常计数。
const sayRepeat = (router, ws, i) => router.webSocketMessage(ws, JSON.stringify(event(i, groupMsg(100 + i, { user_id: 30003 + i, message: [{ type: "text", data: { text: "复读" } }] }), WHEN, { antiRepeat: true })));

test("router (#1147): evicting the DO between copies still withdraws on the fourth and warns once", async () => {
  const { r, connect, rebuild } = router({ ENVIRONMENT: "staging", CLOUD_GROUPS: "20002" });
  const c = connect();
  await c.say({ type: "hello", version: PROTOCOL_VERSION, env: "staging", connectorId: "c1", selfId: 10001, napcat: true });
  let live = r, acting = r;
  for (let i = 1; i <= 4; i++) {
    await sayRepeat(live, c.ws, i);
    acting = live;
    live = rebuild(); // 每条之后都驱逐
  }
  await tick();
  const deletes = c.ws.frames("action").filter((f) => f.action === "delete_msg");
  assert.deepEqual(deletes.map((f) => f.params.message_id).sort(), [101, 102, 103, 104]);
  for (const f of deletes) await acting.webSocketMessage(c.ws, JSON.stringify({ type: "result", id: f.id, code: CODES.OK, status: "ok", retcode: 0 }));
  await tick();
  assert.equal(c.ws.frames("action").filter((f) => f.action === "send_group_msg").length, 1, "one warning");
  // 驱逐后第五条单独撤回，不再警告；重放第 5 条不重复撤回。
  live = rebuild();
  await sayRepeat(live, c.ws, 5);
  live = rebuild();
  await sayRepeat(live, c.ws, 5);
  await tick();
  assert.deepEqual(c.ws.frames("action").filter((f) => f.action === "delete_msg").map((f) => f.params.message_id).slice(4), [105]);
  assert.equal(c.ws.frames("action").filter((f) => f.action === "send_group_msg").length, 1);
});

test("router (#1147): a streak older than ten minutes does not count; a rebuilt DO still knows recent cloud message ids", async () => {
  const { r, clock, connect, rebuild } = router({ ENVIRONMENT: "staging", CLOUD_GROUPS: "20002" });
  const c = connect();
  await c.say({ type: "hello", version: PROTOCOL_VERSION, env: "staging", connectorId: "c1", selfId: 10001, napcat: true });
  for (let i = 1; i <= 3; i++) await sayRepeat(r, c.ws, i);
  clock.now += 11 * 60_000;
  const later = rebuild();
  await sayRepeat(later, c.ws, 4);
  await tick();
  assert.equal(c.ws.frames("action").length, 0, "the old three expired, so this is copy one");
  const again = rebuild();
  const pending = again.act({ action: "delete_msg", params: { message_id: 104 } });
  const frame = c.ws.frames("action")[0];
  assert.equal(frame.action, "delete_msg", "allowed from the persisted message ids");
  await again.webSocketMessage(c.ws, JSON.stringify({ type: "result", id: frame.id, code: CODES.OK, status: "ok", retcode: 0 }));
  assert.equal((await pending).code, CODES.OK);
});

test("router (#1147): a failed withdrawal is counted with its retcode, never a group or user id", async () => {
  const { r, connect } = router({ ENVIRONMENT: "staging", CLOUD_GROUPS: "20002" });
  const c = connect();
  await c.say({ type: "hello", version: PROTOCOL_VERSION, env: "staging", connectorId: "c1", selfId: 10001, napcat: true });
  for (let i = 1; i <= 4; i++) await sayRepeat(r, c.ws, i);
  await tick();
  const deletes = c.ws.frames("action").filter((f) => f.action === "delete_msg");
  for (const f of deletes) await c.say({ type: "result", id: f.id, code: CODES.OK, status: "failed", retcode: 1200, wording: "no permission" });
  await tick();
  const day = r.stats().days["2026-10-07"];
  assert.equal(day["anti_repeat_failed:retcode_1200"], 4);
  assert.equal(day.anti_repeat_warn_failed === undefined, true);
  assert.equal(/2000\d|3000\d/.test(JSON.stringify(r.stats())), false);
});

// #1205: a quoting reply 有用 / 没用 goes to the group object's /feedback; when it rated a bot answer it is not a question.
const quoteFeedback = (id, text, quoted = 900) => groupMsg(id, { message: [{ type: "reply", data: { id: String(quoted) } }, { type: "at", data: { qq: 10001 } }, { type: "text", data: { text } }] });

test("router: feedback on a bot answer is consumed and never becomes a question", async () => {
  const agent = groupAgent((body) => new Response(JSON.stringify({ matched: true }), { status: 200 }));
  const { r, connect } = router({ ENVIRONMENT: "production", GROUP_AGENT: agent.ns });
  const c = connect();
  await c.hello();
  await c.say(event(1, quoteFeedback(31, "没用"), WHEN));
  assert.deepEqual(agent.calls.filter((call) => call.path === "/feedback").map((call) => call.body.event.message_id), [31]);
  assert.deepEqual(agent.calls.filter((call) => call.path === "/turn"), []);
  assert.deepEqual(c.ws.frames("ack"), [{ type: "ack", upTo: 1 }]);
});

test("router: a quote the group object does not know, or a failing /feedback, is handled as before", async () => {
  const unknown = groupAgent((body) => new Response(JSON.stringify({ matched: false }), { status: 200 }));
  const a = router({ ENVIRONMENT: "production", GROUP_AGENT: unknown.ns, rateLimit: { perUserPerMin: 5, globalPerHour: 30, maxQuestionLen: 500 } });
  const ca = a.connect();
  await ca.hello();
  await ca.say(event(1, quoteFeedback(32, "有用"), WHEN));
  assert.equal(unknown.calls.filter((call) => call.path === "/turn").length, 1);
  const failing = groupAgent(() => new Response(null, { status: 503 }));
  const b = router({ ENVIRONMENT: "production", GROUP_AGENT: failing.ns });
  const cb = b.connect();
  await cb.hello();
  await cb.say(event(1, groupMsg(33, { message: [{ type: "text", data: { text: "有用" } }] }), WHEN));
  assert.deepEqual(failing.calls.filter((call) => call.path === "/feedback"), [], "not a quote: never sent");
  assert.deepEqual(cb.ws.frames("ack"), [{ type: "ack", upTo: 1 }]);
});

test("router: pending action timeout timer is unref'd so idle actions do not block exit", async () => {
  const { r, connect } = router();
  const c = connect();
  await c.hello();
  const pending = r.act({ action: "get_msg", params: { message_id: 1 } });
  const entries = [...r.pending.values()];
  assert.equal(entries.length, 1);
  assert.equal(typeof entries[0].timer?.hasRef === "function" ? entries[0].timer.hasRef() : false, false);
  await settle(c);
  assert.equal((await pending).code, CODES.OK);
});
