import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { Journal } from "../journal.js";
import { UPSTREAM_LIMITS, Upstream } from "../upstream.js";
import { LIMITS } from "../../lib/protocol.js";

const quiet = { log() {}, warn() {}, error() {} };
const ev = (id) => ({ post_type: "message", message_type: "group", message_id: id });

class FakeWS extends EventEmitter {
  static OPEN = 1;
  static CLOSED = 3;
  constructor(url, opts) {
    super();
    this.url = url;
    this.opts = opts;
    this.readyState = FakeWS.OPEN;
    this.sent = [];
    this.terminated = false;
    queueMicrotask(() => this.emit("open"));
  }
  send(m) { if (this.readyState === FakeWS.OPEN) this.sent.push(String(m)); }
  close(code = 1000) { this.readyState = FakeWS.CLOSED; this.emit("close", code); }
  terminate() { this.terminated = true; this.readyState = FakeWS.CLOSED; this.emit("close", 1006); }
}
const frames = (ws) => ws.sent.map((s) => { try { return JSON.parse(s); } catch { return { type: s }; } });
const ofType = (ws, type) => frames(ws).filter((f) => f.type === type);

async function until(check, ms = 1000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await new Promise((r) => setImmediate(r)); }
  throw new Error("timed out");
}

function harness(t, { journal, napcat, refuse = () => undefined, annotate, now = Date.now, random = () => 0, handshakeTimeoutMs, welcomeTimeoutMs } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "connector-upstream-"));
  const sockets = [];
  class WS extends FakeWS { constructor(...args) { super(...args); sockets.push(this); } }
  const n = Object.assign(new EventEmitter(), { connected: false, selfId: null, async call() { return { code: "OK" }; }, ...napcat });
  const j = journal ?? new Journal(dir);
  const up = new Upstream({
    url: "ws://127.0.0.1/connect", key: "k".repeat(32), env: "staging", journal: j, napcat: n, refuse, annotate, now, log: quiet, random, WebSocketImpl: WS,
    handshakeTimeoutMs, welcomeTimeoutMs,
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { up, n, j, sockets, dir };
}

test("upstream: a napcat change between hello and welcome is sent once the router is ready", async (t) => {
  const { up, n, sockets } = harness(t);
  up.start();
  await until(() => sockets[0]?.sent.length);
  assert.equal(ofType(sockets[0], "hello")[0].napcat, false);
  n.connected = true;
  n.emit("connected");
  assert.equal(ofType(sockets[0], "napcat").length, 0, "not ready yet, so the update is held");
  sockets[0].emit("message", JSON.stringify({ type: "welcome", mode: "cloud" }));
  assert.deepEqual(ofType(sockets[0], "napcat"), [{ type: "napcat", connected: true }]);
  n.connected = false;
  n.emit("disconnected");
  assert.deepEqual(ofType(sockets[0], "napcat").at(-1), { type: "napcat", connected: false });
});

test("upstream: at most 200 events are in flight, then the rest follow the ack", async (t) => {
  const { up, j, sockets } = harness(t);
  for (let i = 1; i <= LIMITS.inFlightEvents + 50; i++) j.append(ev(i));
  up.start();
  await until(() => sockets[0]?.sent.length);
  sockets[0].emit("message", JSON.stringify({ type: "welcome", mode: "cloud" }));
  const first = ofType(sockets[0], "event");
  assert.equal(first.length, LIMITS.inFlightEvents);
  sockets[0].emit("message", JSON.stringify({ type: "ack", upTo: first.at(-1).seq }));
  assert.equal(ofType(sockets[0], "event").length, LIMITS.inFlightEvents + 50);
});

test("upstream: hello reports drops, and welcome clears that count", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "connector-upstream-drop-"));
  const j = new Journal(dir, { limits: { ...LIMITS, bufferEvents: 2 } });
  j.append(ev(1));
  j.append(ev(2));
  j.append(ev(3));
  assert.equal(j.dropped, 1);
  const { up, sockets } = harness(t, { journal: j });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  up.start();
  await until(() => sockets[0]?.sent.length);
  assert.equal(ofType(sockets[0], "hello")[0].dropped, 1);
  sockets[0].emit("message", JSON.stringify({ type: "welcome", mode: "cloud" }));
  assert.equal(j.dropped, 0);
});

test("upstream: silence reconnects with backoff; a refused hello waits the full cap; stop does not reconnect", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const clock = { now: 1_000_000 };
  const { up, sockets } = harness(t, { now: () => clock.now, random: () => 0 });
  up.start();
  await until(() => sockets.length === 1 && sockets[0].sent.length);
  sockets[0].emit("message", "{{{");
  sockets[0].emit("message", '{"type":"pong"}');
  assert.equal(up.ready, false);
  clock.now += LIMITS.staleMs + 1;
  t.mock.timers.tick(LIMITS.pingMs);
  assert.equal(sockets[0].terminated, true);
  t.mock.timers.tick(LIMITS.backoffMinMs * 0.8 - 1);
  assert.equal(sockets.length, 1);
  t.mock.timers.tick(1);
  await until(() => sockets.length === 2);
  sockets[1].emit("close", 4003);
  t.mock.timers.tick(LIMITS.backoffMaxMs * 0.8 - 1);
  assert.equal(sockets.length, 2);
  t.mock.timers.tick(1);
  await until(() => sockets.length === 3);
  up.stop();
  sockets[2].emit("close", 1006);
  t.mock.timers.tick(LIMITS.backoffMaxMs);
  assert.equal(sockets.length, 3, "stop cancels the reconnect");
});

test("upstream: cloud refusals never call napcat; a read's result is forwarded", async (t) => {
  const calls = [];
  const { up, sockets, n } = harness(t, {
    napcat: { async call(id, action) { calls.push(action); return { code: "OK", data: { id } }; } },
    refuse: (action) => (action === "send_group_msg" ? "not_allowed" : undefined),
  });
  up.start();
  await until(() => sockets[0]?.sent.length);
  sockets[0].emit("message", JSON.stringify({ type: "welcome", mode: "cloud" }));
  sockets[0].emit("message", JSON.stringify({ type: "action", id: "s", action: "send_group_msg", params: { message: "x" }, timeoutMs: 1000 }));
  sockets[0].emit("message", JSON.stringify({ type: "action", id: "r", action: "get_msg", params: {}, timeoutMs: 1000 }));
  await until(() => ofType(sockets[0], "result").length === 2);
  const byId = Object.fromEntries(ofType(sockets[0], "result").map((f) => [f.id, f]));
  assert.equal(byId.s.code, "REFUSED");
  assert.equal(byId.s.error, "not_allowed");
  assert.equal(byId.r.code, "OK");
  assert.deepEqual(calls, ["get_msg"]);
  assert.equal(up.status().mode, "cloud");
  assert.equal(up.status().expectedMode, "cloud");
  assert.equal(n.connected, false);
});

test("upstream: a group event keeps its type and carries the group model file", async (t) => {
  const { up, j, sockets } = harness(t, {
    annotate: () => ({ type: "hijack", seq: 99, groupModel: { alias: "hydrogen" }, inScope: true, admin: false, rateLimit: { perUserPerMin: 5, globalPerHour: 30, maxQuestionLen: 500 } }),
  });
  j.append({ post_type: "message", message_type: "group", group_id: 10, message_id: 4 });
  up.start();
  await until(() => sockets[0]?.sent.length);
  sockets[0].emit("message", JSON.stringify({ type: "welcome", mode: "cloud" }));
  const [frame] = ofType(sockets[0], "event");
  assert.equal(frame.type, "event");
  assert.equal(frame.seq, 1);
  assert.equal(frame.event.message_id, 4);
  assert.deepEqual(frame.groupModel, { alias: "hydrogen" });
  assert.equal(frame.inScope, true);
  assert.equal(frame.admin, false);
  assert.equal(frame.rateLimit.maxQuestionLen, 500);
  assert.equal(ofType(sockets[0], "hello")[0].groupModel, undefined);
});

test("upstream: the socket does not negotiate compression and gives up when welcome never arrives", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { up, sockets } = harness(t, { random: () => 0 });
  up.start();
  await until(() => sockets.length === 1 && sockets[0].sent.length);
  assert.equal(sockets[0].opts.perMessageDeflate, false);
  assert.equal(sockets[0].opts.handshakeTimeout, UPSTREAM_LIMITS.handshakeTimeoutMs);
  t.mock.timers.tick(UPSTREAM_LIMITS.welcomeTimeoutMs - 1);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].terminated, false);
  t.mock.timers.tick(1);
  assert.equal(sockets[0].terminated, true);
  t.mock.timers.tick(LIMITS.backoffMinMs * 0.8);
  await until(() => sockets.length === 2);
  assert.equal(sockets[1].opts.perMessageDeflate, false);
  up.stop();
});

test("upstream: a handshake that never finishes reconnects", async (t) => {
  const server = net.createServer();
  const accepted = [];
  server.on("connection", (socket) => { accepted.push(socket); socket.on("error", () => {}); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "connector-handshake-"));
  const up = new Upstream({
    url: `ws://127.0.0.1:${server.address().port}/connect`,
    key: "k".repeat(32),
    env: "staging",
    journal: new Journal(dir),
    napcat: Object.assign(new EventEmitter(), { connected: false, selfId: null, async call() { return { code: "OK" }; } }),
    refuse: () => undefined,
    log: quiet,
    random: () => 0,
    handshakeTimeoutMs: 200,
    welcomeTimeoutMs: 30_000,
  });
  t.after(() => {
    up.stop();
    for (const socket of accepted) socket.destroy();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  up.start();
  await until(() => accepted.length >= 2, 3_000);
});

test("#1691: four cache opens that never return still let the upstream send, receive and reconnect", async () => {
  const script = fileURLToPath(new URL("./cache-hang-check.js", import.meta.url));
  const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "pipe"], timeout: 18_000, killSignal: "SIGKILL" });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 0, err || out);
  const line = out.trim().split("\n").find((item) => item.startsWith("RESULT "));
  assert.ok(line, out);
  const result = JSON.parse(line.slice("RESULT ".length));
  assert.ok(result.hellos >= 2, "reconnected and said hello again");
  assert.ok(result.pings >= 2, "ping was received before and after reconnect");
  assert.equal(result.timedOut, 4);
  assert.equal(result.deflate, false);
  assert.equal(result.lookup, true);
  assert.equal(result.readFile, true);
  assert.equal(result.unhealthyDuring, true);
  assert.equal(result.unhealthyAfter, false);
  assert.equal(result.bypassed, true);
});
