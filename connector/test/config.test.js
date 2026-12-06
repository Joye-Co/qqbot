import test from "node:test";
import assert from "node:assert/strict";
import { MODE, GROUP_SEND_ACTIONS, cloudGroupSet } from "../lib/mode.js";
import { parseHeartbeat } from "../lib/heartbeat.js";

test("connector mode constants stay locked to cloud mode and allowed group send actions", () => {
  assert.equal(MODE, "cloud");
  assert.deepEqual([...GROUP_SEND_ACTIONS].sort(), ["send_group_forward_msg", "send_group_msg", "upload_group_file"]);
  assert.deepEqual([...cloudGroupSet("10001, 10002, invalid, 0")], ["10001", "10002"]);
  assert.deepEqual([...cloudGroupSet([10001, "10002", -5])], ["10001", "10002"]);
});

test("connector heartbeat parser validates v1 heartbeat payloads", () => {
  const valid = {
    v: 1,
    environment: "production",
    connected: true,
    pending: 0,
    overdueTasks: 0,
    degraded: [],
    unhandledRejections: 0,
    uptimeSec: 120,
    commit: "abcdef0",
  };
  assert.deepEqual(parseHeartbeat(valid), valid);
  assert.equal(parseHeartbeat({ v: 2, environment: "production" }), undefined);
});
