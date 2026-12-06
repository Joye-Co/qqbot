// /llms.txt（#1363 → #795）。给 agent 的入口清单：站点说明、公开页的规范地址、话题文件夹和 sitemap。
// 只列地址和固定说明，不输出任何用户内容：话题只用 slug（TOPIC_SLUG 校验过），不读标题。
// 同一个地址对所有 User-Agent 输出相同，不分爬虫。staging（ROBOTS_NOINDEX=1）没有这份文件。
// #1696：绝对地址都放进 Markdown 链接，全角标点不紧跟在地址后面。周报和搜索不在 SITEMAP_PAGES 里，这里照样列。
import { SITEMAP_PAGES, latestWeeklyPath, topicUrls } from "./sitemap.js";
import { mcpLlmsLines } from "../lib/mcp-intro.js";
import { loadSaysNoInterviews } from "../lib/interview-catalog.js";

const PAGE_NOTES = {
  "/": "首页",
  "/entries": "精选答案列表",
  "/discussions": "公开问答列表",
  "/topics": "话题文件夹",
  "/interviews": "面经",
  "/trends": "趋势",
  "/about": "关于夹夹",
  "/updates": "更新公告",
};

/** 纯函数：origin 是 https 源（无末尾斜杠），topics 是 topicUrls 的结果。 */
export function renderLlmsTxt(origin, topics = [], { mcp = false, weeklyPath = "", noInterviews = false } = {}) {
  const lines = [
    "# 夹夹",
    "",
    "> 夹夹是一个 Agent 工程踩坑问答站：群友提问、夹夹回答，整理成公开的问答和精选答案。内容均已去除联系方式。",
    "",
    "## 公开页",
    "",
    ...SITEMAP_PAGES.map((path) => `- [${PAGE_NOTES[path] ?? path}](${origin}${path})`),
    // #1696：导航里的周报。单篇形状始终写上；最新一篇的具体地址仍只在新鲜时加（#1672）。
    `- [周报（单篇 /reports/<publicId>）](${origin}/reports)`,
    `- [站内搜索（带关键词 /search?q=<关键词>，不跑脚本也能读第一页）](${origin}/search)`,
  ];
  // #1672: the latest weekly, only while it is still inside the sitemap freshness window. The path is dates, not report text.
  if (weeklyPath) lines.push(`- [最新周报](${origin}${weeklyPath})`);
  if (topics.length) lines.push("", "## 话题", "", ...topics.map((t) => `- [${t.path}](${origin}${t.path})`));
  // #1188: the MCP section, only where /mcp is on.
  if (mcp) lines.push("", ...mcpLlmsLines(origin, { noInterviews }));
  lines.push("", "## 机器可读", "", `- [sitemap.xml：全部公开问答 \`/qa/\` 和答案 \`/a/\` 的规范地址](${origin}/sitemap.xml)`, `- [robots.txt](${origin}/robots.txt)`, "");
  return lines.join("\n");
}

/** 话题或最新周报读不到就略过那一节，不让 /llms.txt 变成 5xx。 */
export async function buildLlmsTxt(origin, load, { mcp = false } = {}) {
  let topics = [];
  let weeklyPath = "";
  try { topics = await topicUrls(load); } catch { /* 固定页面已够用 */ }
  try { weeklyPath = await latestWeeklyPath(load); } catch { /* 没有这一期的链接也可以 */ }
  // #1697：只有确认一篇公开面经都没有时，才改 get_interview 那一行。读不到就保持 title。
  const noInterviews = mcp ? await loadSaysNoInterviews(load) : false;
  return renderLlmsTxt(origin, topics, { mcp, weeklyPath, noInterviews });
}
