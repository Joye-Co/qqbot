import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createFauxCore, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { nodeSql, type SqlDb } from "../src/db/sql.js";
import { fakeD1 } from "./fake-d1.js";
import { buildEpisodesFromRows, EPISODE_TRUNCATED_NOTE, EPISODE_WINDOW, packEpisodePasses, type RawChatRow } from "../src/dream/episodes.js";
import { DREAM_PERSONA_HEADING, renderDreamPersona, sanitizeDreamText } from "../src/dream/sanitize.js";
import { corpusKeyForUrl, htmlToArticleMarkdown, parseSitemapArticles, syncBlogToCorpus } from "../src/dream/blog-sync.js";
import { applyDreamRun, listActiveDreamTakes, readDreamPersona, rollbackDreamPersona } from "../src/dream/store.js";
import { DREAM_SYSTEM_PROMPT, parseDreamModelJson, runDreamCycle } from "../src/dream/engine.js";
import { DREAM_CRON, dreamGenerator, handleDreamRun, runDreamJob } from "../src/group-agent/dream-job.js";
import { groupSystemPrompt, readPromptState } from "../src/group-agent/prompt.js";
import { createGroupTools, groupToolDeps } from "../src/group-agent/host-tools.js";
import { GOOGLE_AI_STUDIO_PROVIDER, GEMINI4_HYDROGEN_MODEL } from "../src/google-ai-studio.js";
import { DEEPSEEK_OFFICIAL_PROVIDER, DEEPSEEK_V41_MODEL } from "../src/deepseek-official.js";

const OWNER = 10001;
const GROUP = 20002;
const MEMBER_A = 888123456;
const MEMBER_B = 999654321;
const NOW = Date.parse("2026-11-14T19:35:00.000Z");

function migratedDb(): { raw: DatabaseSync; sql: SqlDb } {
  const raw = new DatabaseSync(":memory:");
  for (const f of fs.readdirSync("gateway/migrations").filter((f) => f.endsWith(".sql")).sort()) {
    raw.exec(fs.readFileSync(path.join("gateway/migrations", f), "utf8"));
  }
  return { raw, sql: nodeSql(raw) };
}

test("#1718 episodes: keeps rapid-fire <15 char owner lines, expands 50/25 context, merges <=30m gaps, anonymizes members, flags implicit bot diff", () => {
  const base = Date.parse("2026-11-13T04:00:00.000Z");
  const rows: RawChatRow[] = [];
  let seq = 1;
  // 40 member lines before Joye speaks (no reply_to!)
  for (let i = 0; i < 40; i++) {
    rows.push({
      seq: seq++,
      at: new Date(base + i * 20_000).toISOString(),
      day: "2026-11-13",
      role: "user",
      user_id: i % 2 === 0 ? MEMBER_A : MEMBER_B,
      text: i === 5 ? "等待AI回复的碎片时间大家怎么利用？联系 13812345678 或 foo@bar.com" : `讨论消息 ${i}`,
      reply_to: null,
      turn_id: String(100 + i),
    });
  }
  // Bot answers with old stance
  rows.push({
    seq: seq++,
    at: new Date(base + 820_000).toISOString(),
    day: "2026-11-13",
    role: "bot",
    user_id: MEMBER_A,
    text: "正在回复 某群友：建议只开一个 coding agent 专注等待。",
    reply_to: '["105"]',
    turn_id: "199",
  });
  // Joye sends rapid-fire short lines (<15 chars) without reply_to
  rows.push({
    seq: seq++,
    at: new Date(base + 900_000).toISOString(),
    day: "2026-11-13",
    role: "user",
    user_id: OWNER,
    text: "只有一个dot是最傻逼的设定",
    reply_to: null,
    turn_id: "200",
  });
  rows.push({
    seq: seq++,
    at: new Date(base + 920_000).toISOString(),
    day: "2026-11-13",
    role: "user",
    user_id: OWNER,
    text: "直接并行开三个",
    reply_to: null,
    turn_id: "201",
  });

  const episodes = buildEpisodesFromRows(rows, new Set([OWNER]));
  assert.equal(episodes.length, 1);
  const ep = episodes[0]!;
  assert.equal(ep.hasImplicitDiff, true);
  assert.equal(ep.ownerMessages, 2);
  assert.equal(ep.botMessages, 1);
  // Early question 35 messages before Joye was captured!
  assert.match(ep.text, /等待AI回复的碎片时间/);
  // Short owner lines (<15 chars) were kept intact!
  assert.equal(ep.text.includes("[12:15 Joye] 只有一个dot是最傻逼的设定"), true);
  assert.equal(ep.text.includes("[12:15 Joye] 直接并行开三个"), true);
  assert.match(ep.text, /含夹夹与 Joye 同场对比/);
  // Member PII (phone, email, raw QQ IDs) scrubbed and anonymized as 群友#1 / 群友#2
  assert.match(ep.text, /群友#1/);
  assert.match(ep.text, /群友#2/);
  assert.equal(ep.text.includes(String(MEMBER_A)), false);
  assert.equal(ep.text.includes("13812345678"), false);
  assert.equal(ep.text.includes("foo@bar.com"), false);

  assert.equal(packEpisodePasses([ep], 120_000).length, 1);
});

test("episodes: preserves >900-char bot replies intact and marks over-cap excerpts explicitly for dreaming", () => {
  const base = Date.parse("2026-11-13T04:00:00.000Z");
  const longBotTail = "完整收尾句号。";
  const longBotText = `${"技".repeat(1400)}${longBotTail}`;
  const overflowCount = 120;
  const overCapBotText = `${"详".repeat(EPISODE_WINDOW.maxBotChars)}${"余".repeat(overflowCount)}`;
  const rows: RawChatRow[] = [
    {
      seq: 1,
      at: new Date(base).toISOString(),
      day: "2026-11-13",
      role: "bot",
      user_id: MEMBER_A,
      text: longBotText,
      reply_to: null,
      turn_id: "301",
    },
    {
      seq: 2,
      at: new Date(base + 30_000).toISOString(),
      day: "2026-11-13",
      role: "bot",
      user_id: MEMBER_A,
      text: overCapBotText,
      reply_to: null,
      turn_id: "302",
    },
    {
      seq: 3,
      at: new Date(base + 60_000).toISOString(),
      day: "2026-11-13",
      role: "user",
      user_id: OWNER,
      text: "这段机制讲得没问题",
      reply_to: null,
      turn_id: "303",
    },
  ];

  const episodes = buildEpisodesFromRows(rows, new Set([OWNER]));
  assert.equal(episodes.length, 1);
  const lines = episodes[0]!.text.split("\n");
  const longLine = lines.find((line) => line.includes(longBotTail));
  assert.ok(longLine, "bot replies above 900 chars must not be silently truncated");
  assert.equal(longLine.includes(EPISODE_TRUNCATED_NOTE), false);

  const overCapLine = lines.find((line) => line.includes("详".repeat(20)));
  assert.ok(overCapLine, "over-cap bot reply should still be included");
  assert.equal(overCapLine.includes(EPISODE_TRUNCATED_NOTE), true);
  assert.equal(overCapLine.includes(`后略 ${overflowCount} 字`), true);
  assert.equal(overCapLine.includes("余"), false);

  assert.equal(DREAM_SYSTEM_PROMPT.includes(EPISODE_TRUNCATED_NOTE), true);
  assert.match(DREAM_SYSTEM_PROMPT, /合并转发/);
  assert.match(DREAM_SYSTEM_PROMPT, /严禁.*硬字数上限/);
});

test("#1718 sanitizer: strips QQ/group/phone numbers, emails, paths and secrets while keeping technical numbers like 256000 and 10x", () => {
  const out = sanitizeDreamText("群 555123456 里 QQ 666987654 说 256000 tokens 窗口比 10x 模型重要，路径 /Users/alice/.env 密钥 sk-abcdefghijkl12345 邮箱 a@b.co", 1000);
  assert.equal(out.includes("555123456"), false);
  assert.equal(out.includes("666987654"), false);
  assert.equal(out.includes("/Users/alice"), false);
  assert.equal(out.includes("sk-abcdefghijkl12345"), false);
  assert.equal(out.includes("a@b.co"), false);
  assert.equal(out.includes("256000 tokens"), true);
  assert.equal(out.includes("10x"), true);
});

test("dreamGenerator: Gemini 4 Hydrogen on Google AI Studio at xhigh thinking with the Worker's key; DeepSeek fallback without reasoning", async () => {
  const seen: Array<{ model: string; reasoning?: string; apiKey?: string; baseUrl: string }> = [];
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses([
    fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 upstream unavailable" }),
    fauxAssistantMessage(fauxText("ok")),
  ]);
  const env = { GEMINI_API_KEY: "synthetic-gemini-key", DEEPSEEK_API_KEY: "synthetic-deepseek-key" };
  const generate = dreamGenerator(env, () => {}, (model, context, options) => {
    seen.push({ model: `${model.provider}/${model.id}`, reasoning: options?.reasoning, apiKey: options?.apiKey, baseUrl: model.baseUrl });
    return faux.streamSimple(model, context, options);
  });
  const res = await generate({ system: "S", user: "U" });
  assert.deepEqual(res, { text: "ok", model: `${DEEPSEEK_OFFICIAL_PROVIDER}/${DEEPSEEK_V41_MODEL}` });
  assert.deepEqual(seen, [
    { model: `${GOOGLE_AI_STUDIO_PROVIDER}/${GEMINI4_HYDROGEN_MODEL}`, reasoning: "xhigh", apiKey: "synthetic-gemini-key", baseUrl: "https://generativelanguage.googleapis.com/v1beta" },
    { model: `${DEEPSEEK_OFFICIAL_PROVIDER}/${DEEPSEEK_V41_MODEL}`, reasoning: undefined, apiKey: "synthetic-deepseek-key", baseUrl: "https://api.deepseek.com" },
  ]);
});

test("#1718 store, prompt injection, corpus_search recency & rollback: full lifecycle", async () => {
  const { raw, sql } = migratedDb();
  const policyJson = JSON.stringify({ admins: [OWNER], groups: [GROUP], groupAdmins: {} });
  await sql.prepare("INSERT INTO kv_state(namespace, key, value, updated_at) VALUES ('group_prompt', 'policy', ?, '2026-11-14T00:00:00.000Z')").bind(policyJson).run();
  const corrId = "a".repeat(32);
  await sql.prepare("INSERT INTO group_corrections(id, t, text, kind) VALUES (?, '2026-11-13T10:00:00.000Z', '别劝人单开一个 agent', 'rule')").bind(corrId).run();
  await sql.prepare(
    "INSERT INTO group_messages(group_id, id, at, day, role, user_id, nick, text, truncated, images, private_knowledge, audit_only, jev, epoch, source, ingested_at) VALUES (?, ?, '2026-11-13T05:00:00.000Z', '2026-11-13', 'user', ?, 'Joye', '每个人都要像 manager 一样并行开至少三个 agent', 0, 0, 0, 0, 0, 0, 'ingest', '2026-11-13T05:00:01.000Z')",
  ).bind(GROUP, "b".repeat(24), OWNER).run();

  // First dream cycle
  const firstOut = await runDreamCycle({
    sql,
    groups: [GROUP],
    skipBlogSync: true,
    now: () => NOW,
    generate: async () => ({
      model: "google-ai-studio/gemini-4-hydrogen",
      text: JSON.stringify({
        updatePersona: true,
        persona: {
          mindset: "用 10x 模型判准看问题，直接切入机制和计费，不写客服八股。",
          focus: "近期主攻多 Agent 并发管理与人机同群协作。",
          voiceSamples: "场景：群友问等 AI 时干嘛\n示范：别只开一个干等，起码并行开三个当 manager 管。",
        },
        takes: [
          { op: "add", topic: "coding agent 并发数量", stance: "起码并行开三个，单开干等会被淘汰。", confidence: "established", sourceKind: "chat" },
        ],
        consolidatedCorrectionIds: [corrId],
        summary: "吸收并行 Agent 立场并清空 1 条日间修正。",
      }),
    }),
  }, { fromDay: "2026-11-13", toDay: "2026-11-13", skipBlogSync: true });

  assert.equal(firstOut.episodes, 1);
  assert.equal(firstOut.applied?.added, 1);
  assert.equal(firstOut.applied?.correctionsCleared, 1);
  assert.equal(firstOut.applied?.personaUpdated, true);
  assert.equal((raw.prepare("SELECT count(*) AS n FROM group_corrections").get() as { n: number }).n, 0, "consolidated correction deleted");

  // Prompt state carries the deterministic dream_persona block
  const promptState = await readPromptState(sql);
  assert.ok(promptState?.dreamPersona?.includes(DREAM_PERSONA_HEADING));
  const sys = groupSystemPrompt(promptState, String(GROUP), String(MEMBER_A), ["corpus_search", "current_model"]);
  assert.match(sys, /用 10x 模型判准看问题/);
  assert.match(sys, /严禁用「先说结论：」/);

  // corpus_search surfaces active dream_takes with recency boost
  const tools = createGroupTools({ groupId: String(GROUP), turnId: "t1", question: "coding agent 并发" }, groupToolDeps({ DB: fakeD1(raw) }));
  const corpus = tools.find((t) => t.name === "corpus_search")!;
  const searchOut = await corpus.execute("c1", { query: "coding agent 并发数量" });
  const searchText = searchOut.content.map((c) => ("text" in c ? c.text : "")).join("");
  assert.match(searchText, /about-dream-takes · Joye 观点：coding agent 并发数量/);
  assert.match(searchText, /起码并行开三个/);

  // Supersede + locked protection + one-step rollback
  const takes1 = await listActiveDreamTakes(sql, new Date(NOW).toISOString());
  assert.equal(takes1.length, 1);
  const oldId = takes1[0]!.id;

  // Lock a second take and verify Dreaming cannot expire or supersede it
  await applyDreamRun(sql, {
    kind: "manual", day: "2026-11-13", episodes: 1, inputChars: 100, model: "test",
    persona: { mindset: "第二版思维", focus: "第二版重心", voiceSamples: "第二版样本" },
    takes: [{ op: "supersede", targetId: oldId, topic: "coding agent 并发演进", stance: "主 agent 拆任务加 sub-agent 并发推进。" }],
    consolidatedCorrectionIds: [], summary: "演进观点", now: NOW + 1000,
  });
  const takes2 = await listActiveDreamTakes(sql, new Date(NOW + 2000).toISOString());
  assert.deepEqual(takes2.map((t) => t.topic), ["coding agent 并发演进"]);
  assert.equal((await readDreamPersona(sql))?.mindset, "第二版思维");

  // Lock the active take, try to expire it -> must remain active!
  raw.prepare("UPDATE dream_takes SET locked = 1 WHERE id = ?").run(takes2[0]!.id);
  await applyDreamRun(sql, {
    kind: "manual", day: "2026-11-13", episodes: 0, inputChars: 10, model: "test",
    persona: null, takes: [{ op: "expire", targetId: takes2[0]!.id }], consolidatedCorrectionIds: [], summary: "尝试过期锁定项", now: NOW + 3000,
  });
  assert.equal((await listActiveDreamTakes(sql, new Date(NOW + 4000).toISOString())).length, 1, "locked take is untouched");

  // Rollback via handleDreamRun restores first persona
  const rbRes = await handleDreamRun(new Request("https://group-jobs/dream/run", { method: "POST", body: JSON.stringify({ action: "rollback" }) }), { DB: fakeD1(raw) });
  assert.equal(rbRes.status, 200);
  assert.match((await readDreamPersona(sql))!.mindset, /用 10x 模型判准看问题/);

  // #1771: applyDreamRun with a stale or mismatched leaseOwner must not overwrite dream_persona in kv_state
  const beforeStale = (await readDreamPersona(sql))!.mindset;
  await sql.prepare("INSERT INTO job_leases(job_name, owner, lease_until, updated_at) VALUES ('dream_persona', 'holder-a', ?, ?) ON CONFLICT(job_name) DO UPDATE SET owner = excluded.owner, lease_until = excluded.lease_until, updated_at = excluded.updated_at")
    .bind(NOW + 60_000, new Date(NOW).toISOString()).run();
  await applyDreamRun(sql, {
    kind: "manual", day: "2026-11-13", episodes: 0, inputChars: 10, model: "test",
    persona: { mindset: "被错误租约覆写", focus: "错误", voiceSamples: "错误" },
    takes: [], consolidatedCorrectionIds: [], summary: "租约不匹配", now: NOW + 5000, leaseOwner: "holder-b",
  });
  assert.equal((await readDreamPersona(sql))!.mindset, beforeStale, "mismatched leaseOwner must not overwrite dream_persona");
  await applyDreamRun(sql, {
    kind: "manual", day: "2026-11-13", episodes: 0, inputChars: 10, model: "test",
    persona: { mindset: "被过期租约覆写", focus: "过期", voiceSamples: "过期" },
    takes: [], consolidatedCorrectionIds: [], summary: "租约已过期", now: NOW + 120_000, leaseOwner: "holder-a",
  });
  assert.equal((await readDreamPersona(sql))!.mindset, beforeStale, "expired leaseOwner must not overwrite dream_persona");

  // Off switch in runDreamJob does nothing
  let called = false;
  await runDreamJob({ PERSONA_DREAM: "off", get DB() { called = true; return undefined; } });
  assert.equal(called, false);
  assert.equal(DREAM_CRON, "35 19 * * *");
  assert.equal(renderDreamPersona(undefined), "");
  assert.equal(parseDreamModelJson('{"updatePersona":false,"takes":[],"summary":"ok"}').updatePersona, false);
  const tagged = parseDreamModelJson('<mindset>带英文"双引号"也不怕</mindset><focus>重心</focus><voice_samples>样本</voice_samples><dream_json>{"updatePersona":true,"takes":[],"summary":"s"}</dream_json>');
  assert.equal(tagged.updatePersona, true);
  assert.equal(tagged.persona?.mindset, '带英文"双引号"也不怕');
});

test("#1718 blog-sync: parses sitemap lastmod, extracts clean article markdown, incremental sync & deduplicates legacy me-blog rows", async () => {
  const { sql } = migratedDb();
  await sql.prepare("INSERT INTO group_corpus(key, value, hash, updated_at) VALUES ('file:site/me-blog-old.md', 'old', ?, '2026-10-20T00:00:00.000Z')").bind("0".repeat(64)).run();

  const sitemap = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <url><loc>https://www.blog.example.com/blog/20261011---alwaysonagents/post</loc><lastmod>2026-10-11T00:00:00.000Z</lastmod></url>
    <url><loc>https://www.blog.example.com/notes/1126-deepseek-super-agent</loc><lastmod>2026-11-02T00:00:00.000Z</lastmod></url>
    <url><loc>https://www.blog.example.com/en/notes/1126-deepseek-super-agent</loc><lastmod>2026-11-02T00:00:00.000Z</lastmod></url>
  </urlset>`;

  const page = (url: string, title: string, date: string) => `<!doctype html><html><head>
    <link rel="canonical" href="${url}">
  </head><body><main><article><div id="content">
    <script type="application/ld+json">{"@context":"https://schema.org","@type":"BlogPosting","mainEntityOfPage":"${url}","headline":"${title}","datePublished":"${date}","dateModified":"${date}"}</script>
    <h2 id="sec">核心机制<a class="anchor" href="#sec">#</a></h2>
    <p>这是关于超级智能体与承载层设计的核心正文段落，足够超过八十个字符长度以便通过正文校验并进入知识库分块检索。</p>
  </div></article></main></body></html>`;

  const parsed = parseSitemapArticles(sitemap);
  assert.equal(parsed.length, 2, "English mirror skipped");
  assert.equal(corpusKeyForUrl(parsed[0]!.url), "file:cloud-site/blog-20261011---alwaysonagents.md");
  assert.equal(corpusKeyForUrl(parsed[1]!.url), "file:cloud-site/notes-1126-deepseek-super-agent.md");

  let fetches = 0;
  const read = async (url: string) => {
    fetches++;
    if (url.endsWith("/sitemap.xml")) return sitemap;
    if (url.includes("alwaysonagents")) return page(url, "Personal Agent 拆解", "2026-10-11T00:00:00.000Z");
    return page(url, "一个 agent 同时干很多活", "2026-11-02T00:00:00.000Z");
  };

  const first = await syncBlogToCorpus(sql, { read, now: () => NOW });
  assert.equal(first.checked, 2);
  assert.equal(first.fetched, 2);
  assert.equal(first.written, 2);
  const keys = (await sql.prepare("SELECT key FROM group_corpus ORDER BY key").all<{ key: string }>()).map((r) => r.key);
  assert.deepEqual(keys, [
    "file:cloud-site/blog-20261011---alwaysonagents.md",
    "file:cloud-site/notes-1126-deepseek-super-agent.md",
  ], "legacy me-blog duplicate cleaned up once cloud-site covers blog + notes");

  // Second run with unchanged <lastmod> makes only 1 HTTP request (sitemap.xml)!
  fetches = 0;
  const second = await syncBlogToCorpus(sql, { read, now: () => NOW + 60_000 });
  assert.equal(second.fetched, 0);
  assert.equal(fetches, 1);
  assert.match(htmlToArticleMarkdown({ url: parsed[1]!.url, title: "标题", published: "2026-11-02T00:00:00.000Z", kind: "notes" }, await read(parsed[1]!.url)), /## 核心机制/);
});
