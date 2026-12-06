// Regression tests for #20: topicList, topicDetail and entryStats must redact account shapes and apply nickname cleaning.
// Full D1 + dashboard_pseudonyms route coverage lives in test/edge-routes.ts (plain node cannot import src/*.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { redactPublicAccounts } from "../lib/public-accounts.js";
import { entryStats, topicDetail, topicList } from "../lib/public-entries.js";

const now = "2026-12-04T00:00:00.000Z";

function sampleTopics() {
  return [
    {
      id: "agent-ops",
      name: "星尘旅人 Agent 专题 群 80861001",
      intro: "讨论经验请加 QQ 80862002 或联系星尘旅人 user@example.com 13800138000",
      steps: ["Kaito 入门 80863003", "进阶实践"],
      stepIds: ["basics", "advanced"],
    },
    {
      id: "only-account-intro",
      name: "纯账号简介 80864004",
      intro: "QQ 80865005",
      steps: ["步骤一 80866006"],
      stepIds: ["step-1"],
    },
  ];
}

function sampleEntries() {
  return [
    {
      id: "e1",
      title: "缓存策略总结",
      conclusion: "先测延迟再加缓存",
      points: ["命中率优先"],
      topic: { id: "agent-ops", name: "群友 2 Agent 专题" },
      step: 0,
      createdAt: now,
      updatedAt: now,
      revisions: [{ at: now, summary: "初稿" }],
    },
  ];
}

test("topicList and topicDetail redact QQ numbers, group numbers, emails and mobiles by default (#20)", () => {
  const topics = sampleTopics();
  const entries = sampleEntries();

  const list = topicList(entries, topics);
  const listText = JSON.stringify(list);
  for (const leaked of ["80861001", "80862002", "80863003", "80864004", "80865005", "80866006", "user@example.com", "13800138000"]) {
    assert.equal(listText.includes(leaked), false, `topicList leaked ${leaked}: ${listText}`);
  }
  const first = list.items.find((item) => item.id === "agent-ops");
  assert.equal(first.entryCount, 1);
  assert.equal(first.steps[0].count, 1);
  assert.doesNotMatch(first.name, /80861001/);
  assert.doesNotMatch(first.intro, /80862002|example\.com|13800138000/);
  assert.doesNotMatch(first.steps[0].name, /80863003/);

  const onlyAccount = list.items.find((item) => item.id === "only-account-intro");
  assert.ok(onlyAccount.intro.trim().length > 0, "stored intro stripped to empty falls back to a non-empty clean intro");
  assert.doesNotMatch(onlyAccount.intro, /80864004|80865005|80866006/);

  const detail = topicDetail(entries, topics, "agent-ops");
  const detailText = JSON.stringify(detail);
  for (const leaked of ["80861001", "80862002", "80863003", "user@example.com", "13800138000"]) {
    assert.equal(detailText.includes(leaked), false, `topicDetail leaked ${leaked}: ${detailText}`);
  }
  assert.equal(detail.items[0].steps[0].entries.length, 1);
  assert.equal("revisions" in detail.items[0].steps[0].entries[0], false, "topicDetail summarizes entries");
});

test("topicList, topicDetail and entryStats apply custom nickname + account cleaner consistently (#20)", () => {
  const topics = sampleTopics();
  const entries = sampleEntries();
  const cleanWithAliases = (text) => redactPublicAccounts(
    String(text ?? "").replaceAll("星尘旅人", "群友 2").replaceAll("Kaito", "群友 3"),
  );

  const list = topicList(entries, topics, cleanWithAliases);
  const detail = topicDetail(entries, topics, "agent-ops", cleanWithAliases);
  const stats = entryStats(entries, topics, Date.parse("2026-12-04T12:00:00.000Z"), cleanWithAliases);

  for (const [label, payload] of [["topicList", list], ["topicDetail", detail], ["entryStats", stats]]) {
    const serialized = JSON.stringify(payload);
    for (const leaked of ["星尘旅人", "Kaito", "80861001", "80862002", "80863003"]) {
      assert.equal(serialized.includes(leaked), false, `${label} leaked ${leaked}: ${serialized}`);
    }
  }
  assert.match(list.items[0].name, /群友 2 Agent 专题/);
  assert.match(list.items[0].intro, /联系群友 2/);
  assert.match(list.items[0].steps[0].name, /群友 3 入门/);
  assert.match(detail.items[0].name, /群友 2 Agent 专题/);
  assert.match(stats.hotTopics[0].name, /群友 2 Agent 专题/);
});
