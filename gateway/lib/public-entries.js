// Pure public topic list, topic detail and entry stats builders shared by public-entries-route.js
// and plain-node gateway/test/ unit tests (no TypeScript imports).
import { redactPublicAccounts } from "./public-accounts.js";

const defaultSummary = ({ revisions, ...rest }) => rest;

function defaultTopicIntro(topic) {
  const stored = typeof topic.intro === "string" ? topic.intro.trim() : "";
  if (stored) return stored;
  const steps = Array.isArray(topic.steps) ? topic.steps.slice(0, 3) : [];
  return steps.length ? `${topic.name}：${steps.join("、")}等方面的答案。` : `${topic.name}方面整理好的答案。`;
}

function cleanTopic(topic, clean, introOf) {
  const name = clean(topic.name);
  const steps = topic.steps.map(clean);
  const stored = clean(typeof topic.intro === "string" ? topic.intro : "");
  // Clean before and after folderIntro so an intro stripped down to empty falls back cleanly (#1334, #20).
  const intro = clean(introOf({ ...topic, name, intro: stored, steps }));
  return { name, intro, steps };
}

// #906: answers are the only count.
export function topicList(all, topics, clean = redactPublicAccounts, introOf = defaultTopicIntro) {
  // #1334: folders plus `unclassifiedCount` are `total`; an intro is never empty.
  return {
    total: all.length,
    unclassifiedCount: all.filter((entry) => !entry.topic).length,
    items: topics.map((topic) => {
      const { name, intro, steps } = cleanTopic(topic, clean, introOf);
      return {
        id: topic.id,
        slug: topic.id,
        name,
        intro,
        steps: steps.map((stepName, index) => ({
          index,
          name: stepName,
          ...(topic.stepIds?.[index] ? { slug: topic.stepIds[index] } : {}),
          count: all.filter((entry) => entry.topic?.id === topic.id && entry.step === index).length,
        })),
        entryCount: all.filter((entry) => entry.topic?.id === topic.id).length,
      };
    }),
  };
}

export function topicDetail(all, topics, id, clean = redactPublicAccounts, introOf = defaultTopicIntro, summarize = defaultSummary) {
  const topic = topics.find((item) => item.id === id);
  if (!topic) return undefined;
  const { name, intro, steps } = cleanTopic(topic, clean, introOf);
  const mine = all.filter((entry) => entry.topic?.id === topic.id).map(summarize);
  return {
    items: [{
      id: topic.id,
      name,
      intro,
      steps: steps.map((stepName, index) => ({
        index,
        name: stepName,
        ...(topic.stepIds?.[index] ? { slug: topic.stepIds[index] } : {}),
        entries: mine.filter((entry) => entry.step === index),
      })),
      unstepped: mine.filter((entry) => entry.step == null),
    }],
  };
}

export function entryStats(all, topics, now = Date.now(), clean = redactPublicAccounts) {
  const since = now - 7 * 24 * 3600_000;
  const fresh = all.filter((entry) => Date.parse(entry.createdAt) >= since);
  const updated = all.filter((entry) => Date.parse(entry.createdAt) < since && Date.parse(entry.updatedAt) >= since);
  const counts = new Map();
  for (const entry of [...fresh, ...updated]) if (entry.topic) counts.set(entry.topic.id, (counts.get(entry.topic.id) ?? 0) + 1);
  const hotTopics = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3)
    .map(([id, count]) => ({ id, name: clean(topics.find((topic) => topic.id === id)?.name ?? ""), count }));
  return { total: all.length, newThisWeek: fresh.length, updatedThisWeek: updated.length, hotTopics };
}
