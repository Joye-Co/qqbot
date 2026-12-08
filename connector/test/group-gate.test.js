import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { admitGroupMessage, GROUP_REPLIES, groupQuestionText, managesGroup, mentionsBot } from "../../src/group-trigger.js";
import { GROUP_AGENT_DEFAULT, modelFromGroupRecord, selectedFromGroupRecord } from "../../src/model-aliases.js";
import { annotateGroupEvent } from "../lib/annotate-event.js";

const limits = { perUserPerMin: 5, globalPerHour: 30, maxQuestionLen: 500 };
const selected = { provider: "google-ai-studio", id: "gemini-4-hydrogen" };

function counted(verdict = { ok: true }) {
  const calls = [];
  return { calls, rateCheck: (userId, isAdmin, scope, now) => { calls.push({ userId, isAdmin, scope, now }); return verdict; } };
}

const group = (message, over = {}) => ({
  post_type: "message", message_type: "group", self_id: 5, group_id: 10, user_id: 20, message_id: 1, message, ...over,
});

test("mentionsBot is the bot's @ check, including a numeric string", () => {
  assert.equal(mentionsBot([{ type: "at", data: { qq: 5 } }], 5), true);
  assert.equal(mentionsBot([{ type: "at", data: { qq: "5" } }], 5), true);
  assert.equal(mentionsBot([{ type: "text", data: { text: "@bot hello" } }], 5), false);
  assert.equal(mentionsBot([{ type: "at", data: { qq: 5 } }], 0), false);
  assert.equal(mentionsBot([{ type: "at", data: { qq: 9 } }], 5), false);
  assert.equal(mentionsBot(undefined, 5), false);
});

test("managesGroup matches the group-manager rule", () => {
  const policy = { groups: [10], admins: [20], groupAdmins: { "10": [21] } };
  assert.equal(managesGroup(20, 10, policy), true);
  assert.equal(managesGroup(21, 10, policy), true);
  assert.equal(managesGroup(22, 10, policy), false);
  assert.equal(managesGroup(20, 11, policy), false);
  assert.equal(managesGroup(1.5, 10, policy), false);
});

test("a group model record resolves by alias, and an unknown alias is not the default", () => {
  assert.deepEqual(modelFromGroupRecord({ alias: "hydrogen" }), { provider: "google-ai-studio", id: "gemini-4-hydrogen", alias: "hydrogen", source: "group" });
  assert.deepEqual(modelFromGroupRecord({ alias: "gemini4" }), { provider: "google-ai-studio", id: "gemini-4-hydrogen", alias: "hydrogen", source: "group" });
  assert.deepEqual(modelFromGroupRecord({ alias: "ds41" }), { provider: "deepseek-official", id: "deepseek-flash", alias: "ds41", source: "group" });
  assert.equal(modelFromGroupRecord(null).source, "unset");
  assert.deepEqual(selectedFromGroupRecord(null), GROUP_AGENT_DEFAULT);
  assert.deepEqual(modelFromGroupRecord({ alias: "nope" }), { source: "invalid", alias: "nope" });
  assert.deepEqual(modelFromGroupRecord({ invalid: true }), { source: "invalid" });
  assert.equal(selectedFromGroupRecord({ provider: "google-ai-studio", id: "gemini-4-hydrogen" }), undefined);
  assert.equal(groupQuestionText([{ type: "at", data: { qq: 5 } }, { type: "text", data: { text: "@name  hello" } }]), "hello");
});

test("admitGroupMessage does not rate-limit or reply when the bot is not mentioned", () => {
  const rate = counted();
  assert.deepEqual(admitGroupMessage(group([{ type: "text", data: { text: "hello" } }]), { selfId: 5, selected, limits, rateCheck: rate.rateCheck }), { kind: "ignore" });
  assert.deepEqual(rate.calls, []);
  assert.deepEqual(admitGroupMessage(group([{ type: "at", data: { qq: 5 } }, { type: "text", data: { text: "hi" } }]), { selfId: 5, inScope: false, selected, limits, rateCheck: rate.rateCheck }), { kind: "ignore" });
  assert.deepEqual(rate.calls, []);
});

test("an empty @ replies without a rate check; images use the existing placeholder", () => {
  const rate = counted();
  const opts = { selfId: 5, selected, limits, rateCheck: rate.rateCheck };
  assert.deepEqual(admitGroupMessage(group([{ type: "at", data: { qq: 5 } }]), opts), { kind: "reply", text: GROUP_REPLIES.emptyPing });
  assert.deepEqual(rate.calls, []);
  const image = admitGroupMessage(group([{ type: "at", data: { qq: 5 } }, { type: "image", data: {} }]), opts);
  assert.equal(image.kind, "model");
  assert.equal(image.question, "请解读我发送的图片");
  assert.equal(admitGroupMessage(group([{ type: "at", data: { qq: 5 } }, { type: "file", data: {} }]), opts).kind, "silent");
  assert.equal(rate.calls.length, 1, "only the image placeholder asks the limiter");
});

test("length and rate results match the bot, and a bad model file is not replaced", () => {
  const opts = { selfId: 5, selected, limits: { ...limits, maxQuestionLen: 2 } };
  const none = counted();
  assert.deepEqual(admitGroupMessage(group([{ type: "at", data: { qq: 5 } }, { type: "text", data: { text: "hello" } }]), { ...opts, rateCheck: none.rateCheck }), { kind: "reply", text: GROUP_REPLIES.tooLong });
  assert.deepEqual(none.calls, []);
  const user = counted({ ok: false, reason: "user_rate_limited" });
  assert.deepEqual(admitGroupMessage(group([{ type: "at", data: { qq: 5 } }, { type: "text", data: { text: "hi" } }]), { ...opts, limits, rateCheck: user.rateCheck }).kind, "silent");
  const global = counted({ ok: false, reason: "global_rate_limited" });
  assert.deepEqual(admitGroupMessage(group([{ type: "at", data: { qq: 5 } }, { type: "text", data: { text: "hi" } }]), { ...opts, limits, rateCheck: global.rateCheck }), { kind: "reply", text: GROUP_REPLIES.globalLimited, reason: "global_rate_limited" });
  const missing = counted();
  assert.deepEqual(admitGroupMessage(group([{ type: "at", data: { qq: 5 } }, { type: "text", data: { text: "hi" } }]), { selfId: 5, limits, rateCheck: missing.rateCheck }), { kind: "silent", reason: "model" });
  const ok = counted();
  const admitted = admitGroupMessage(group([{ type: "at", data: { qq: 5 } }, { type: "text", data: { text: "hi" } }]), { selfId: 5, selected, limits, isAdmin: true, now: 9, rateCheck: ok.rateCheck });
  assert.deepEqual(admitted, { kind: "model", question: "hi", selected });
  assert.deepEqual(ok.calls, [{ userId: 20, isAdmin: true, scope: "group:10", now: 9 }]);
});

test("annotateGroupEvent computes scope, admin, moderation flags and rate limits", () => {
  const event = group([{ type: "text", data: { text: "hi" } }]);
  const annotated = annotateGroupEvent(event, { groups: [10], admins: [20], rateLimit: limits });
  assert.equal(annotated.groupModel, undefined);
  assert.equal(annotated.inScope, true);
  assert.equal(annotated.admin, true);
  assert.deepEqual(annotated.rateLimit, limits);
  const outside = annotateGroupEvent({ ...event, group_id: 11, user_id: 21 }, { groups: [10], admins: [20] });
  assert.equal(outside.inScope, false);
  assert.equal(outside.admin, false);
  assert.deepEqual(annotateGroupEvent({ post_type: "notice" }, {}), {});
});
