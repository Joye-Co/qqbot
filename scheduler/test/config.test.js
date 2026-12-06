import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { CRONS, MEMBER_REFRESH } from "../lib/catalog.js";

const root = path.join(import.meta.dirname, "..");
const repo = path.join(root, "..");

test("scheduler catalog (#334, #1742): member-refresh is the sole remaining scheduler task", () => {
  assert.deepEqual([...CRONS], [MEMBER_REFRESH.cron]);
  assert.deepEqual([...CRONS], ["25 * * * *"]);
  for (const file of fs.readdirSync(path.join(root, "lib"))) {
    if (!file.endsWith(".js")) continue;
    const source = fs.readFileSync(path.join(root, "lib", file), "utf8");
    assert.equal(source.includes("qqbot-database"), false, file);
    assert.equal(source.includes("@"), false, file);
  }
});

test("scheduler ci (#333): package.json and the gateway job run these tests", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
  assert.match(pkg.scripts["test:scheduler"], /node --test scheduler\/test\/\*\.test\.js/);
  const ci = fs.readFileSync(path.join(repo, ".github/workflows/ci.yml"), "utf8");
  assert.match(ci, /Scheduler cron and alarm tests \(#333\)/);
  assert.match(ci, /node --test scheduler\/test\/\*\.test\.js/);
});
