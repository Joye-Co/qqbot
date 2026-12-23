/**
 * The persona dreaming reasoning engine (#1718). No Node imports.
 * Uses Gemini 4 Hydrogen at `xhigh` reasoning effort (with `ds41` backup) to read the owner's full-context
 * group chat episodes (including implicit shadow diffs against 夹夹's own answers), new/updated blog & notes,
 * and pending corrections, evolving `dream_persona` and `dream_takes` without code deployments.
 */
import type { SqlDb } from "../db/sql.js";
import { parsePolicy } from "../group-agent/prompt.js";
import { getKv } from "../db/kv-state.js";
import { storeDayOf } from "../dashboard/message-rules.js";
import { addDays } from "../dashboard/cloud-projection.js";
import { syncBlogToCorpus, type SyncedArticle } from "./blog-sync.js";
import { buildEpisodesFromRows, loadGroupDayRows, packEpisodePasses, type DreamEpisode } from "./episodes.js";
import {
  acquireDreamLease, applyDreamRun, listActiveDreamTakes, readDreamPersona, releaseDreamLease,
  type DreamApplyCounts, type DreamTakeOp, type DreamTakeRow, type StoredDreamPersona,
} from "./store.js";

export type DreamGenerate = (input: { system: string; user: string }) => Promise<{ text: string; model: string }>;

export interface DreamCycleDeps {
  sql: SqlDb;
  groups: readonly number[];
  generate: DreamGenerate;
  readBlog?: (url: string) => Promise<string>;
  now?: () => number;
  log?: (event: string, data: Record<string, unknown>) => void;
}

export interface DreamCycleOptions {
  kind?: "nightly" | "weekly" | "bootstrap" | "manual";
  /** Inclusive start store day (YYYY-MM-DD). Defaults to yesterday on nightly runs. */
  fromDay?: string;
  /** Inclusive end store day (YYYY-MM-DD). Defaults to `fromDay`. */
  toDay?: string;
  skipBlogSync?: boolean;
  force?: boolean;
}

export interface DreamCycleOutcome {
  skipped?: "already_ran" | "busy" | "no_owner" | "no_material";
  day: string;
  blogWritten: number;
  episodes: number;
  passes: number;
  applied?: DreamApplyCounts;
}

export const DREAM_SYSTEM_PROMPT = [
  "你是「夹夹」的夜间自学习反思引擎（Dreaming Engine）。夹夹是 Joye 在技术社群里的数字分身。",
  "你的任务是：完整精读 Joye 在群内的真实对话流（含群友上下文、以及夹夹白天回答后 Joye 亲自下场的同场隐式对比）、Joye 新写/更新的博客与笔记、以及日间暂存的修正记录；把『现在的 Joye』和『记忆库里过去的 Joye』做深度对比，输出更新后的数字分身内核与观点演进操作。",
  "",
  "## 核心学习原则",
  "1. 从隐式对比中学（最重要）：当一段对话里既有 [夹夹(bot)] 的回答、又有 [Joye] 本人的发言时，仔细对比两者的切入角度、价值判断和说话劲儿——哪怕 Joye 没点名批评夹夹，只要方向或语气不同，就说明夹夹脱节了，必须校准。",
  "2. 看懂连发短句与真实语境：Joye 在 QQ 群里极少点引用，习惯连发几条短句（如『只有一个dot是最傻逼的设定』『channel没啥问题』『直接bypass』）。结合前后几十条群友发言还原他在评判什么，不要孤立曲解短句。",
  "3. 区分长期认知与一次性噪音：玩梗、赛事吐槽（LPL/TES/IG）、针对某个特定群友私事的临时安抚、纯转发链接不固化为人设；只有关于工程架构、Agent/AI 趋势、产品与商业模式、学习与求职方法、工具选型、审美品味、社群共识的真实判断才提炼入库。",
  "4. 主动新陈代谢：如果 Joye 现在的看法或工具流跟旧条目不同（例如从单开主力工具变成必须并行当 manager 管多个 agent），用 supersede 覆盖旧条目；带明显时效的动态（如『这周在折腾某事』）给 expiresAt（ISO 时间，7～21 天后）。",
  "5. 严守脱敏与体量规格：输出中绝不能出现任何 QQ 号、群号、手机号、邮箱、本地路径或除 Joye/夹夹 以外的真实群友昵称（对话样本里一律写『群友』）。纯文本换行，样本里不用 Markdown 粗体/标题符号。",
  "6. 回复篇幅按问题复杂度展开，严禁杜撰平台字数红线：QQ 群长回复（超过 200 字）会自动走合并转发完整送达，平台不存在 450/500 字截断限制；对话素材里若出现『素材展示上限省略，非实际发送截断』标记，仅代表反思输入预算裁剪，并非实际发送被腰斩。严禁在 mindset、focus、voice_samples 或 dream_takes 中写入任何硬字数上限或『防平台截断』规则；若当前已生效的内核或旧观点中残留此类字数红线，必须主动清理或 supersede。篇幅原则与基础人设一致：闲聊、找链接、是非判断与违规拒绝两三句点破，技术原理、架构取舍与深度拆解按需充分展开、自然分段，不水字数也不为凑短截断关键细节。",
  "",
  "## 输出格式（严格按以下四个 XML 标签段依次输出，避免超长正文的 JSON 引号转义损坏；<dream_json> 内字符串遇到引号一律用中文引号『』或“”）",
  "<mindset>",
  "（1500～2500字纯文本，若今日无需更新分身内核可留空。写透 Joye 的底层思维模型、分析切入顺序——如 10x 模型检验、补偿层 vs 承载层、计费与商业结构、状态归属、反 0/1 二元对立——与说话铁律：严禁『正在回复XX』『先说结论：一、二、三』客服八股腔；该一针见血就两句话点破，该讲透机制就按需充分展开、自然分段说人话，不设硬字数上限。）",
  "</mindset>",
  "<focus>",
  "（2500～4500字纯文本，若无需更新可留空。写全 Joye 近期正在折腾的主线、工具栈现状与高频鲜明立场全景，让夹夹不用每次靠猜词搜就能直接对上频道。）",
  "</focus>",
  "<voice_samples>",
  "（4000～6500字纯文本，若无需更新可留空。精选 8～12 组去敏后的『群友场景 -> 示范回复』，覆盖三种尺度：① 短促锐评型 3～4 组 ② 产品/架构拆解型 3～4 组 ③ 深度长段输出型 2～3 组，保留一气呵成、带实战体感的说话节奏。）",
  "</voice_samples>",
  "<dream_json>",
  "{",
  '  "updatePersona": true,',
  '  "takes": [',
  '    {"op":"add","topic":"一句话主题（附常见问法词）","stance":"核心判断、背后机制与边界（150～500字，用中文引号「」）","confidence":"established","expiresAt":null,"sourceKind":"chat"}',
  "  ],",
  '  "consolidatedCorrectionIds": ["已吸收进 persona 或 takes、可从收件箱移除的 32位 hex id"],',
  '  "summary": "200～500字中文摘要：今晚读到了哪些关键变化、更新了什么、覆盖或淘汰了什么"',
  "}",
  "</dream_json>",
].join("\n");

function extractTag(raw: string, tag: string): string | undefined {
  const m = raw.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return m ? m[1]!.trim() : undefined;
}

export function parseDreamModelJson(raw: string): {
  updatePersona: boolean;
  persona?: { mindset: string; focus: string; voiceSamples: string };
  takes: DreamTakeOp[];
  consolidatedCorrectionIds: string[];
  summary: string;
} {
  const trimmed = raw.trim();
  const tagMindset = extractTag(trimmed, "mindset");
  const tagFocus = extractTag(trimmed, "focus");
  const tagSamples = extractTag(trimmed, "voice_samples");
  const jsonSource = extractTag(trimmed, "dream_json") ?? trimmed;

  const fenced = jsonSource.match(/\`\`\`(?:json)?\s*([\s\S]*?)\`\`\`/i)?.[1]?.trim();
  const body = fenced ?? (() => {
    const first = jsonSource.indexOf("{");
    const last = jsonSource.lastIndexOf("}");
    return first >= 0 && last > first ? jsonSource.slice(first, last + 1) : jsonSource;
  })();
  const parsed = JSON.parse(body) as Record<string, any>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("dream output is not an object");

  const hasTaggedPersona = Boolean(tagMindset || tagFocus || tagSamples);
  const hasJsonPersona = Boolean(parsed.persona && typeof parsed.persona === "object");
  const updatePersona = parsed.updatePersona === true && (hasTaggedPersona || hasJsonPersona);
  const persona = updatePersona
    ? {
        mindset: tagMindset ?? String(parsed.persona?.mindset ?? ""),
        focus: tagFocus ?? String(parsed.persona?.focus ?? ""),
        voiceSamples: tagSamples ?? String(parsed.persona?.voiceSamples ?? ""),
      }
    : undefined;

  const rawTakes = Array.isArray(parsed.takes) ? parsed.takes : [];
  const takes: DreamTakeOp[] = [];
  for (const item of rawTakes.slice(0, 40)) {
    if (!item || typeof item !== "object") continue;
    if (item.op === "expire" && typeof item.targetId === "string") {
      takes.push({ op: "expire", targetId: item.targetId.trim() });
    } else if ((item.op === "add" || item.op === "supersede") && typeof item.topic === "string" && typeof item.stance === "string") {
      if (item.op === "supersede" && typeof item.targetId === "string" && item.targetId.trim()) {
        takes.push({
          op: "supersede",
          targetId: item.targetId.trim(),
          topic: item.topic,
          stance: item.stance,
          confidence: item.confidence === "recent" ? "recent" : "established",
          expiresAt: typeof item.expiresAt === "string" ? item.expiresAt : null,
          sourceKind: item.sourceKind,
        });
      } else {
        takes.push({
          op: "add",
          topic: item.topic,
          stance: item.stance,
          confidence: item.confidence === "recent" ? "recent" : "established",
          expiresAt: typeof item.expiresAt === "string" ? item.expiresAt : null,
          sourceKind: item.sourceKind,
        });
      }
    }
  }

  const consolidatedCorrectionIds = Array.isArray(parsed.consolidatedCorrectionIds)
    ? parsed.consolidatedCorrectionIds.filter((id): id is string => typeof id === "string" && /^[0-9a-f]{32}$/.test(id.trim())).map((s) => s.trim())
    : [];

  return {
    updatePersona,
    ...(persona ? { persona } : {}),
    takes,
    consolidatedCorrectionIds,
    summary: typeof parsed.summary === "string" ? parsed.summary : "",
  };
}

function buildDreamUserPrompt(input: {
  kind: string;
  dayLabel: string;
  passNote: string;
  currentPersona: StoredDreamPersona | undefined;
  activeTakes: readonly DreamTakeRow[];
  pendingCorrections: readonly { id: string; t: string; text: string }[];
  articles: readonly SyncedArticle[];
  episodes: readonly DreamEpisode[];
}): string {
  const sections: string[] = [
    `【本次任务】类型：${input.kind} · 日期范围：${input.dayLabel}${input.passNote}`,
  ];

  if (input.currentPersona && (input.currentPersona.mindset || input.currentPersona.focus || input.currentPersona.voiceSamples)) {
    sections.push([
      "【当前已生效的数字分身内核（在此基础上演进，保留仍然成立的判断与高质量样本，更新变化的部分，保持充实体量）】",
      `--- mindset (${input.currentPersona.mindset.length}字) ---\n${input.currentPersona.mindset}`,
      `--- focus (${input.currentPersona.focus.length}字) ---\n${input.currentPersona.focus}`,
      `--- voiceSamples (${input.currentPersona.voiceSamples.length}字) ---\n${input.currentPersona.voiceSamples}`,
    ].join("\n\n"));
  } else {
    sections.push("【当前已生效的数字分身内核】当前为空（首轮初始化，请按规格完整生成 mindset、focus、voiceSamples 三大块，字数充实到位）。");
  }

  if (input.activeTakes.length) {
    const takeLines = input.activeTakes.slice(0, 120).map(
      (t) => `- [${t.id}] (${t.observed_at.slice(0, 10)}, ${t.confidence}${t.locked ? ", LOCKED勿改" : ""}) ${t.topic} => ${t.stance.replace(/\n+/g, " ")}`,
    );
    sections.push(`【当前活跃观点库 dream_takes（共 ${input.activeTakes.length} 条；有新变化请用 supersede 指向对应 dt_xxx，重复的不要再 add）】\n${takeLines.join("\n")}`);
  } else {
    sections.push("【当前活跃观点库 dream_takes】当前为空。");
  }

  if (input.pendingCorrections.length) {
    const corrLines = input.pendingCorrections.map((c) => `- id=${c.id} (${c.t.slice(0, 10)}): ${c.text}`);
    sections.push(`【日间修正收件箱 group_corrections（吸收进 persona 或 takes 后，把对应 id 放入 consolidatedCorrectionIds 清空；过时或互相冲突的以时间最新为准）】\n${corrLines.join("\n")}`);
  }

  if (input.articles.length) {
    const artBlocks = input.articles.slice(0, 8).map(
      (a) => `### [${a.kind}] ${a.title} (${(a.modified ?? a.published).slice(0, 10)})\n${a.markdown.slice(0, 6000)}`,
    );
    sections.push(`【新增或更新的 Joye 博客与笔记】\n${artBlocks.join("\n\n")}`);
  }

  if (input.episodes.length) {
    sections.push(`【群内真实对话段落（共 ${input.episodes.length} 段）】\n${input.episodes.map((e) => e.text).join("\n\n")}`);
  }

  return sections.join("\n\n====================\n\n");
}

async function readOwnerIds(sql: SqlDb): Promise<Set<number>> {
  try {
    const raw = await getKv(sql, "group_prompt", "policy");
    return new Set(parsePolicy(raw ?? undefined).admins);
  } catch {
    return new Set();
  }
}

async function readPendingCorrectionRows(sql: SqlDb): Promise<{ id: string; t: string; text: string }[]> {
  try {
    return await sql.prepare("SELECT id, t, text FROM group_corrections WHERE kind = 'rule' ORDER BY t ASC, id ASC").all();
  } catch {
    return [];
  }
}

/** Run one complete Dreaming cycle (blog sync + episode extraction + xhigh reflection + atomic D1 apply). */
export async function runDreamCycle(deps: DreamCycleDeps, options: DreamCycleOptions = {}): Promise<DreamCycleOutcome> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  const nowMs = now();
  const nowIso = new Date(nowMs).toISOString();
  const todayStore = storeDayOf(nowIso);
  const defaultDay = addDays(todayStore, -1);
  const fromDay = options.fromDay ?? defaultDay;
  const toDay = options.toDay ?? fromDay;
  const isSunday = new Date(nowMs + 8 * 3600_000).getUTCDay() === 0;
  const kind = options.kind ?? (isSunday ? "weekly" : "nightly");

  const owner = `dream-${nowMs}-${Math.random().toString(36).slice(2, 8)}`;
  if (!(await acquireDreamLease(deps.sql, owner, nowMs))) {
    log("persona_dream_skipped", { reason: "busy" });
    return { skipped: "busy", day: toDay, blogWritten: 0, episodes: 0, passes: 0 };
  }

  try {
    const existingPersona = await readDreamPersona(deps.sql);
    if (!options.force && kind === "nightly" && existingPersona?.lastDay === toDay) {
      log("persona_dream_skipped", { reason: "already_ran", day: toDay });
      return { skipped: "already_ran", day: toDay, blogWritten: 0, episodes: 0, passes: 0 };
    }

    let blogWritten = 0;
    let updatedArticles: SyncedArticle[] = [];
    if (!options.skipBlogSync) {
      try {
        const synced = await syncBlogToCorpus(deps.sql, { ...(deps.readBlog ? { read: deps.readBlog } : {}), now });
        blogWritten = synced.written;
        updatedArticles = synced.updatedArticles;
        if (blogWritten > 0) log("blog_corpus_synced", { checked: synced.checked, written: blogWritten });
      } catch (error) {
        log("blog_corpus_sync_failed", { reason: error instanceof Error ? error.name : "Error" });
      }
    }

    const ownerIds = await readOwnerIds(deps.sql);
    if (!ownerIds.size) {
      log("persona_dream_skipped", { reason: "no_owner" });
      return { skipped: "no_owner", day: toDay, blogWritten, episodes: 0, passes: 0 };
    }

    const rawRows = deps.groups.length ? await loadGroupDayRows(deps.sql, deps.groups, fromDay, toDay) : [];
    const episodes = buildEpisodesFromRows(rawRows, ownerIds);
    const pendingCorrections = await readPendingCorrectionRows(deps.sql);

    if (!episodes.length && !updatedArticles.length && !pendingCorrections.length && kind !== "weekly") {
      await applyDreamRun(deps.sql, {
        kind, day: toDay, episodes: 0, inputChars: 0, model: "none",
        persona: null, takes: [], consolidatedCorrectionIds: [], summary: "当日无新增发言、博客或待整理修正，跳过模型调用。", now: nowMs, leaseOwner: owner,
        cycleId: owner, fromDay,
      });
      log("persona_dream_skipped", { reason: "no_material", day: toDay });
      return { skipped: "no_material", day: toDay, blogWritten, episodes: 0, passes: 0 };
    }

    const passes = episodes.length ? packEpisodePasses(episodes) : [[]];
    const totals: DreamApplyCounts = { added: 0, superseded: 0, expired: 0, correctionsCleared: 0, personaUpdated: false };

    for (let i = 0; i < passes.length; i++) {
      const passEpisodes = passes[i]!;
      const curPersona = await readDreamPersona(deps.sql);
      const activeTakes = await listActiveDreamTakes(deps.sql, nowIso);
      const curCorrections = i === passes.length - 1 ? await readPendingCorrectionRows(deps.sql) : [];
      const curArticles = i === 0 ? updatedArticles : [];
      const passNote = passes.length > 1 ? `（第 ${i + 1}/${passes.length} 批）` : "";
      const userPrompt = buildDreamUserPrompt({
        kind,
        dayLabel: fromDay === toDay ? fromDay : `${fromDay} 至 ${toDay}`,
        passNote,
        currentPersona: curPersona,
        activeTakes,
        pendingCorrections: curCorrections,
        articles: curArticles,
        episodes: passEpisodes,
      });

      const generated = await deps.generate({ system: DREAM_SYSTEM_PROMPT, user: userPrompt });
      const parsed = parseDreamModelJson(generated.text);
      const counts = await applyDreamRun(deps.sql, {
        kind,
        day: toDay,
        episodes: passEpisodes.length,
        inputChars: userPrompt.length,
        model: generated.model,
        persona: parsed.updatePersona ? parsed.persona : null,
        takes: parsed.takes,
        consolidatedCorrectionIds: parsed.consolidatedCorrectionIds,
        summary: parsed.summary,
        now: now(),
        leaseOwner: owner,
        cycleId: owner,
        fromDay,
      });
      totals.added += counts.added;
      totals.superseded += counts.superseded;
      totals.expired += counts.expired;
      totals.correctionsCleared += counts.correctionsCleared;
      totals.personaUpdated ||= counts.personaUpdated;
    }

    log("persona_dream_completed", {
      kind, day: toDay, episodes: episodes.length, passes: passes.length, blogWritten, ...totals,
    });
    return { day: toDay, blogWritten, episodes: episodes.length, passes: passes.length, applied: totals };
  } finally {
    await releaseDreamLease(deps.sql, owner).catch(() => {});
  }
}
