import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DAILY_CRON, WEEKLY_CRON } from "../lib/schedule.js";

const root = path.join(import.meta.dirname, "..");

const WEEKDAY = "([1-7]|SUN|MON|TUE|WED|THU|FRI|SAT)";
const WEEKDAY_FIELD = new RegExp(`^(\\*|${WEEKDAY}([-,]${WEEKDAY})*)$`, "i");

test("report schedules (#810): cron definitions are valid 5-field expressions", () => {
  assert.deepEqual([DAILY_CRON, WEEKLY_CRON], ["10 16 * * *", "20 16 * * SUN"]);
  for (const cron of [DAILY_CRON, WEEKLY_CRON]) {
    const fields = cron.split(" ");
    assert.equal(fields.length, 5, cron);
    assert.match(fields[4], WEEKDAY_FIELD, cron);
  }
});

test("report library (#332): lib modules stay free of hardcoded database names or email addresses", () => {
  for (const file of fs.readdirSync(path.join(root, "lib"))) {
    if (!file.endsWith(".js")) continue;
    const source = fs.readFileSync(path.join(root, "lib", file), "utf8");
    assert.equal(source.includes("qqbot-database"), false, file);
    assert.equal(source.includes("@"), false, file);
  }
});

test("report ci (#332): the gateway job runs this package's tests", () => {
  const ci = fs.readFileSync(path.join(root, "..", ".github", "workflows", "ci.yml"), "utf8");
  assert.match(ci, /working-directory: reports/);
  assert.match(ci, /node --test test\/\*\.test\.js/);
});
