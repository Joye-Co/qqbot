import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocketServer } from "ws";
import {
  HEARTBEAT_INTERVAL_MS,
  HeartbeatSender,
  buildHeartbeat,
  heartbeatConfigFile,
  loadHeartbeatConfig,
  startHeartbeat,
} from "../heartbeat.js";
import { startRelay } from "../index.js";
import { parseHeartbeat } from "../../lib/heartbeat.js";

const KEY = "k".repeat(43);

function tmpConfig(t, content, mode = 0o600) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "connector-heartbeat-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = heartbeatConfigFile(dir);
  if (content !== undefined) {
    fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content), { mode });
  }
  return { dir, file };
}

test("heartbeat config (#1740): missing means off; validates 0600, https without credentials, and key >= 32", (t) => {
  assert.equal(HEARTBEAT_INTERVAL_MS, 60_000);
  const empty = tmpConfig(t);
  assert.equal(loadHeartbeatConfig(empty.file), undefined);

  const valid = tmpConfig(t, { url: "https://monitor.example/heartbeat", key: KEY });
  assert.deepEqual(loadHeartbeatConfig(valid.file), { url: "https://monitor.example/heartbeat", key: KEY });

  for (const bad of [
    { url: "http://monitor.example/heartbeat", key: KEY },
    { url: "https://user:pass@monitor.example/heartbeat", key: KEY },
    { url: "https://user@monitor.example/heartbeat", key: KEY },
    { url: "not a url", key: KEY },
    { url: "https://monitor.example/heartbeat", key: "short" },
    { url: "https://monitor.example/heartbeat", key: 12345 },
    "not json",
  ]) {
    const { file } = tmpConfig(t, bad);
    assert.throws(() => loadHeartbeatConfig(file), /heartbeat\.json/, JSON.stringify(bad));
  }

  if (process.platform !== "win32") {
    const publicMode = tmpConfig(t, { url: "https://monitor.example/heartbeat", key: KEY }, 0o644);
    assert.throws(() => loadHeartbeatConfig(publicMode.file), /chmod 600/);
  }
});

test("buildHeartbeat (#1740): whitelists v1 fields, tracks degraded flags, and passes monitor parseHeartbeat", () => {
  const healthy = buildHeartbeat(
    {
      napcat: { loggedIn: true, token: "secret-napcat-token", selfId: 10001 },
      journal: { size: 3, ackedUpTo: 99 },
      upstream: { status: () => ({ connected: true, mode: "shadow" }) },
      media: { status: () => ({ configured: true, cache: { unhealthy: false } }) },
      extraSecret: "should-not-leak",
      group_id: 123456789,
    },
    { environment: "production", uptimeSec: 61.9, commit: "abc1234" },
  );
  assert.deepEqual(healthy, {
    v: 1,
    environment: "production",
    connected: true,
    pending: 3,
    overdueTasks: 0,
    degraded: [],
    unhandledRejections: 0,
    uptimeSec: 61,
    commit: "abc1234",
  });
  assert.deepEqual(parseHeartbeat(healthy), healthy);
  const raw = JSON.stringify(healthy);
  for (const leak of ["secret-napcat-token", "should-not-leak", "123456789", "10001"]) {
    assert.equal(raw.includes(leak), false, leak);
  }

  const degradedBoth = buildHeartbeat(
    {
      napcat: { loggedIn: false },
      journal: { size: 12 },
      upstream: { status: () => ({ connected: false }) },
      media: { status: () => ({ configured: true, cache: { unhealthy: true } }) },
    },
    { environment: "staging", uptimeSec: -5, commit: "main" },
  );
  assert.deepEqual(degradedBoth, {
    v: 1,
    environment: "staging",
    connected: false,
    pending: 12,
    overdueTasks: 0,
    degraded: ["upstream", "media_cache"],
    unhandledRejections: 0,
    uptimeSec: 0,
  });
  assert.deepEqual(parseHeartbeat(degradedBoth), degradedBoth);

  const coerced = buildHeartbeat(
    {
      napcat: { loggedIn: "yes" },
      journal: { size: -3 },
      upstream: { status: () => ({ connected: true }) },
      media: null,
    },
    { environment: "production", uptimeSec: Number.NaN },
  );
  assert.deepEqual(coerced, {
    v: 1,
    environment: "production",
    connected: false,
    pending: 0,
    overdueTasks: 0,
    degraded: [],
    unhandledRejections: 0,
    uptimeSec: 0,
  });
});

test("HeartbeatSender (#1740): sends v1 payload with redirect error & timeout, and throttles failure/recovery logs", async () => {
  const calls = [];
  const logs = [];
  const errors = [];
  const responses = [204, 503, new TypeError("fetch failed https://monitor.example/heartbeat"), 401, 204, 204];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const next = responses.shift() ?? 204;
    if (next instanceof Error) throw next;
    return new Response(null, { status: next });
  };
  const sender = new HeartbeatSender(
    { url: "https://monitor.example/heartbeat", key: KEY },
    () => buildHeartbeat({ napcat: { loggedIn: true }, journal: { size: 2 }, upstream: { status: () => ({ connected: true }) } }, { environment: "production", uptimeSec: 10 }),
    fetchImpl,
    { log: (line) => logs.push(line), error: (line) => errors.push(line) },
  );
  for (let i = 0; i < 6; i++) await sender.beat();
  assert.equal(calls.length, 6);
  assert.equal(calls[0].url, "https://monitor.example/heartbeat");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.redirect, "error");
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.equal(calls[0].init.headers.authorization, `Bearer ${KEY}`);
  assert.equal(JSON.parse(calls[0].init.body).pending, 2);
  assert.deepEqual(errors, ["[heartbeat] 推送失败（503），之后连续失败不再重复记录"]);
  assert.deepEqual(logs, ["[heartbeat] 推送恢复"]);
  assert.equal([...errors, ...logs].join("\n").includes(KEY), false);
  assert.equal([...errors, ...logs].join("\n").includes("monitor.example"), false);

  // Throwing source never escapes beat().
  const safe = new HeartbeatSender(
    { url: "https://monitor.example/heartbeat", key: KEY },
    () => { throw new Error("boom"); },
    async () => new Response(null, { status: 204 }),
    { log: (line) => logs.push(line), error: (line) => errors.push(line) },
  );
  await safe.beat();
  assert.equal(errors.at(-1), "[heartbeat] 推送失败（Error），之后连续失败不再重复记录");
});

test("startHeartbeat (#1740): missing or invalid config disables cleanly; stop() halts interval beats", async (t) => {
  const missing = tmpConfig(t);
  const infoLogs = [];
  const warnLogs = [];
  const off = startHeartbeat({
    dir: missing.dir,
    environment: "production",
    napcat: { loggedIn: true },
    journal: { size: 0 },
    upstream: { status: () => ({ connected: true }) },
    fetchImpl: async () => { throw new Error("should not fetch"); },
    log: { log: (m) => infoLogs.push(m), warn: (m) => warnLogs.push(m), error() {} },
  });
  assert.equal(off.active, false);
  assert.equal(typeof off.stop, "function");
  off.stop();
  assert.equal(warnLogs.length, 0);
  assert.equal(infoLogs.length, 1);

  const bad = tmpConfig(t, "not-json");
  const badRes = startHeartbeat({
    dir: bad.dir,
    environment: "production",
    napcat: { loggedIn: true },
    journal: { size: 0 },
    upstream: { status: () => ({ connected: true }) },
    fetchImpl: async () => { throw new Error("should not fetch"); },
    log: { log() {}, warn: (m) => warnLogs.push(m), error() {} },
  });
  assert.equal(badRes.active, false);
  assert.equal(warnLogs.length, 1);
  assert.match(warnLogs[0], /heartbeat disabled/);

  t.mock.timers.enable({ apis: ["setInterval"] });
  const valid = tmpConfig(t, { url: "https://monitor.example/heartbeat", key: KEY });
  let hits = 0;
  const bodies = [];
  const hb = startHeartbeat({
    dir: valid.dir,
    environment: "staging",
    napcat: { loggedIn: true },
    journal: { size: 4 },
    upstream: { status: () => ({ connected: true }) },
    commit: "1d874f7",
    uptimeSec: () => 42,
    fetchImpl: async (_url, init) => {
      hits++;
      bodies.push(JSON.parse(init.body));
      return new Response(null, { status: 204 });
    },
    log: { log() {}, warn() {}, error() {} },
  });
  assert.equal(hb.active, true);
  await Promise.resolve();
  assert.equal(hits, 1);
  assert.deepEqual(bodies[0], {
    v: 1,
    environment: "staging",
    connected: true,
    pending: 4,
    overdueTasks: 0,
    degraded: [],
    unhandledRejections: 0,
    uptimeSec: 42,
    commit: "1d874f7",
  });

  t.mock.timers.tick(HEARTBEAT_INTERVAL_MS);
  await Promise.resolve();
  assert.equal(hits, 2);

  hb.stop();
  t.mock.timers.tick(HEARTBEAT_INTERVAL_MS * 3);
  await Promise.resolve();
  assert.equal(hits, 2);
});

test("startRelay (#1740): invalid heartbeat.json warns without crashing the relay", async () => {
  const freePort = () => new Promise((resolve) => {
    const s = new WebSocketServer({ port: 0, host: "127.0.0.1" }, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "connector-heartbeat-"));
  fs.writeFileSync(heartbeatConfigFile(dir), "{bad", { mode: 0o600 });
  const warns = [];
  const relay = await startRelay(
    {
      env: "production",
      url: "wss://127.0.0.1:1/connect",
      key: KEY,
      napcatToken: "napcat-token",
      listenPort: await freePort(),
      healthPort: await freePort(),
      mediaUploadUrl: "https://connector.example/media",
    },
    dir,
    { log() {}, warn: (m) => warns.push(m), error() {} },
  );
  try {
    assert.equal(warns.length, 1);
    assert.match(warns[0], /heartbeat disabled/);
  } finally {
    await relay.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
