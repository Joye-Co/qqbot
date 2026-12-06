// 公开页服务端输出，切片 4（#1367，总 issue #1363）：/about、/picks。
// /about 的正文取自 dashboard-ui 的 AboutPage（STEPS、隐私说明），运行时由 Worker 写入，不做构建时预渲染：
// 隐私说明里的联系方式提示来自 /api/public/meta 的 deletionNotice（维护者可改），预渲染会让它过期。
// 读不到 meta 时用页面里的默认说明。如何加入（join）可能带群号，不写进服务端输出。
import { ENTRY_CANONICAL_PATH } from "../lib/entry-permalink.js";
import { applyListPage, esc, lookupList, publicLine } from "./page-reports.js";

const STEPS = [
  ["群友提问", "在群里 @夹夹 提问，或者群友之间直接讨论。"],
  ["夹夹回答", "夹夹查资料、读链接，给出回答；群友会补充和纠正。"],
  ["审核后公开", "模型先审一遍，管理员可以随时撤回；涉及隐私的内容直接不公开。"],
  ["归纳成精华", "夹夹把讨论归纳成摘要，每一条都能回到原来的消息。"],
];
const DEFAULT_NOTICE = "如需反馈或删除内容，请在原 QQ 群联系群管理员，并提供消息时间或标题。";
const ABOUT_LEAD = "做 agent 卡住的时候，先来看有没有人问过。做 agent 的工程师在群里真实讨论，夹夹整理成能搜的答案，每条都能回到原话。";

export function aboutDocument(meta) {
  const notice = publicLine(meta?.deletionNotice, 200) || DEFAULT_NOTICE;
  const html = [
    "<p>内容来自一个 QQ 粉丝群：群友在群里提问、争论、分享面经，夹夹负责回答，再把值得留下的讨论整理到这里。这里不是 QQ 官方产品，也不是完整的聊天记录。</p>",
    "<h2>这里的内容是怎么来的</h2>",
    `<ol>${STEPS.map(([title, body]) => `<li><strong>${esc(title)}</strong>：${esc(body)}</li>`).join("")}</ol>`,
    "<h2>夹夹是谁</h2><p>夹夹在群里叫「副校长」，在群里 @ 它就能提问。</p>",
    "<h2>隐私说明</h2><ul>",
    "<li>只公开审核通过的群聊文字；图片、语音、私聊和开发管理记录都不公开。</li>",
    "<li>发言人以稳定的化名出现，不显示 QQ 号。</li>",
    "<li>包含联系方式、密钥，或写明“请勿公开”的消息不会出现在这里。</li>",
    "<li>撤回一条来源消息，引用它的精华和报告也会一起下线。</li>",
    `<li>${esc(notice)}</li></ul>`,
  ].join("");
  return {
    path: "/about",
    title: "关于夹夹 · 夹夹",
    description: "夹夹是做 agent 的工程师的群聊问答库：群里的真实讨论，整理成能搜的答案，每条都能回到原话。只公开审核通过的文字。",
    article: { id: "about-ssr", h1: "关于夹夹", lead: ABOUT_LEAD, html },
  };
}

/** /picks：管理员推荐的答案。接口没有 featured 过滤，和页面一样读一页 50 条再留下推荐的。 */
export function picksDocument(body) {
  if (!Array.isArray(body?.items)) return undefined;
  const items = body.items.filter((e) => e?.featured === true && typeof e.title === "string" && typeof e.path === "string" && ENTRY_CANONICAL_PATH.test(e.path));
  const lead = "管理员挑出来的答案，先看这些。每一条都能回到原始讨论。";
  const rows = items.map((e) => ({ href: e.path, title: publicLine(e.title, 80) || "答案", summary: publicLine(e.conclusion, 110) }));
  const description = rows.length ? `管理员推荐的 ${rows.length} 条答案：${rows.slice(0, 3).map((r) => r.title).join("、")}。`.slice(0, 160) : "还没有推荐的答案，管理员推荐之后会出现在这里。";
  const html = rows.length
    ? `<ul>${rows.map((r) => `<li><a href="${esc(r.href)}">${esc(r.title)}</a>${r.summary ? `<p>${esc(r.summary)}</p>` : ""}</li>`).join("")}</ul>`
    : '<p>还没有推荐的答案，管理员推荐之后会出现在这里。可以先看<a href="/entries">全部答案</a>。</p>';
  return { path: "/picks", title: "推荐 · 夹夹", description, article: { id: "picks-ssr", h1: "推荐", lead, html } };
}

export const STATIC_PAGE_PATHS = ["/about", "/picks"];

/** `shell()` 返回 index.html 的响应；`origin` 是站点 https 源，可以为空。 */
export async function serveStaticPage(request, deps) {
  const path = new URL(request.url).pathname;
  const get = request.method === "GET";
  if (path === "/about") {
    const found = get ? await lookupList(deps.load, "/api/public/meta") : { kind: "unknown" };
    // meta 读不到也能写：正文是固定的，只有 deletionNotice 回退到默认说明。
    return applyListPage(request, deps, aboutDocument(found.kind === "found" ? found.body : undefined));
  }
  if (path === "/picks") {
    const found = get ? await lookupList(deps.load, "/api/public/entries?page=1&pageSize=50") : { kind: "unknown" };
    return applyListPage(request, deps, found.kind === "found" ? picksDocument(found.body) : undefined);
  }
  return deps.shell();
}
