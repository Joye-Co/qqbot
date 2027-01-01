// /mcp 介绍页（#1188）的服务端输出：纯函数，不读请求头，更不看 User-Agent，同一个地址同样的输出。
// 文案、接入模板和额度数字都在 lib/mcp-guide.js，网站应用的 /mcp 页读同一份；这里只负责拼成不跑脚本也能读的 HTML。
// 外壳里的应用脚本照常保留（和 /about、/qa/ 等公开页一样）：浏览器里应用接管后渲染带站点样式的同一页。
import { renderPage, text, link, list, esc } from "./page-document.js";
import { MCP_CLIENTS, MCP_PAGE, MCP_PATH, SKILL_PAGE, agentSetupPrompt, fillEndpoint, mcpInstallLinks, mcpLimits } from "./mcp-guide.js";
import toolsFile from "../vendor/jiajia-mcp/tools.json" with { type: "json" };
import { interviewLlmsTitle } from "./interview-catalog.js";

export { mcpEntryHtml } from "./qa-document.js";
export { MCP_CLIENTS, MCP_PATH, agentSetupPrompt, mcpInstallLinks, mcpLimits } from "./mcp-guide.js";

/** 契约里的工具：名字和一句话用途（title）。只从 vendored tools.json 来，不另写一份。 */
export function mcpToolSummaries() {
  return toolsFile.tools.map((tool) => ({ name: tool.name, title: tool.title }));
}

/**
 * llms.txt 的 MCP 一节（行数组）。origin 是 https 源。
 * 文档链接是介绍页锚点，不指向私有仓库（#1612）。
 * #docs 用「协议文档」；其余锚点用 MCP_PAGE.docs.links，每个 id 只出现一次。
 * Skill 只给发现索引（#1619），不替代上面的 MCP 连接。
 */
export function mcpLlmsLines(origin, { noInterviews = false } = {}) {
  const tools = mcpToolSummaries();
  const page = `${origin}${MCP_PATH}`;
  return [
    "## MCP",
    "",
    // #1696：地址只出现在 Markdown 链接的目的地里，后面的全角标点不和地址连在同一个空白段。
    `- [端点（Streamable HTTP，POST）](${page})`,
    "- 需要登录：用网站账号生成的 key（Authorization: Bearer），或支持 OAuth 的客户端直接连接；没有匿名访问",
    `- [接入说明：Claude Code、Cursor、Codex、Claude 网页版、ChatGPT 的接入方式、额度和隐私说明](${page})`,
    `- [接入说明（Markdown）](${page}.md)`,
    `- [协议文档](${page}#${MCP_PAGE.docs.id})`,
    ...MCP_PAGE.docs.links.map((item) => `- [${item.label}](${page}#${item.id})`),
    `- [Skill 发现索引（不替代上面的 MCP 连接）](${origin}${SKILL_PAGE.index.path})`,
    "",
    "工具：",
    ...tools.map((tool) => `- \`${tool.name}\`：${tool.name === "get_interview" ? interviewLlmsTitle(tool.title, noInterviews) : tool.title}`),
    "",
    "- 推荐流程：先用 `search` 找摘要，再用对应的 `get_*` 读全文，引用时带上结果里的 `url`",
  ];
}

/** 文字里反引号包住的工具名写成 <code>，其余照常转义。 */
const withCode = (value) => text(value).replace(/`([^`<>]+)`/g, "<code>$1</code>");

const pre = (code, endpoint) => code ? `<pre style="overflow-x:auto;background:#f3eee3;padding:.75rem 1rem;border-radius:12px;font-size:.85rem;line-height:1.5"><code>${esc(fillEndpoint(code, endpoint))}</code></pre>` : "";

const SAFE_INSTALL_SCHEME = /^(?:cursor|vscode|vscode-insiders|lmstudio):/i;
const installLink = (href, label) => (typeof href === "string" && SAFE_INSTALL_SCHEME.test(href) ? `<a href="${esc(href)}">${text(label)}</a>` : text(label));

function quickStartBlock(endpoint) {
  const { quickStart } = MCP_PAGE;
  const installs = mcpInstallLinks(endpoint);
  const prompt = agentSetupPrompt(endpoint);
  const installItems = installs.map((item) => `${installLink(item.href, item.label)}：${text(item.note)}`);
  return section(
    quickStart.title,
    `<p>${text(quickStart.lead)}</p>` +
      `<h3>${text(quickStart.installTitle)}</h3>${list(installItems)}` +
      `<h3>${text(quickStart.promptTitle)}</h3><p>${text(quickStart.promptNote)}</p>${pre(prompt, endpoint)}`,
    quickStart.id,
  );
}

function firstRunBlock(endpoint) {
  const { firstRun } = MCP_PAGE;
  return section(
    firstRun.title,
    `<p>${text(firstRun.lead)}</p>${pre(firstRun.prompt, endpoint)}<p>${withCode(firstRun.expect)}</p>`,
    firstRun.id,
  );
}

function section(title, inner, id) {
  return `<section${id ? ` id="${esc(id)}"` : ""}><h2>${text(title)}</h2>${inner}</section>`;
}

function skillBlock(endpoint) {
  const origin = endpoint.startsWith("http") ? endpoint.slice(0, -MCP_PATH.length) : "";
  const href = (path) => `${origin}${path}`;
  const { title, lead, index, file, zip } = SKILL_PAGE;
  const links = [index, file, zip].map((item) => `<li>${link(href(item.path), item.label)}</li>`).join("");
  const clients = MCP_CLIENTS.map((c) =>
    `<section id="skill-${esc(c.id)}"><h3>${text(c.name)}</h3>${c.skill.steps.map((s) => `<p>${text(s)}</p>`).join("")}</section>`).join("");
  return `<section id="skill"><h2>${text(title)}</h2><p>${text(lead)}</p><ul>${links}</ul><p>${text(zip.note)}</p>${clients}</section>`;
}

export function mcpIntroBody(endpoint) {
  const { what, login, clients, quota, privacy, docs } = MCP_PAGE;
  const steps = MCP_CLIENTS.map((c) =>
    `<section id="${esc(c.id)}"><h3>${text(c.name)}（${text(c.auth)}）</h3>${c.steps.map((s) => `<p>${text(fillEndpoint(s, endpoint))}</p>`).join("")}${pre(c.code, endpoint)}${c.alt ? `<p>${text(c.alt.note)}</p>${pre(c.alt.code, endpoint)}` : ""}</section>`).join("");
  return [
    `<p><a href="/">← 回到夹夹首页</a></p><p>${text(MCP_PAGE.lead)}</p><p><a href="#skill">${text(SKILL_PAGE.title)}</a></p>`,
    section(what.title, `<p>${text(what.text)}</p><p>${text(`${what.endpoint}：`)}<code style="overflow-wrap:anywhere">${esc(endpoint)}</code></p>`),
    section(login.title, `<p>${text(login.text)}</p><p>${link(login.action.href, login.action.label)}</p>`, "login"),
    quickStartBlock(endpoint),
    section(clients.title, `<p>${text(clients.note)}</p>${steps}`, "clients"),
    skillBlock(endpoint),
    firstRunBlock(endpoint),
    section(quota.title, `<p>${text(`${quota.limits(mcpLimits())}；${quota.rule}`)}</p><p>${text(quota.over)}</p><p>${text(quota.note)}</p>`, "quota"),
    section(privacy.title, list(privacy.items.map((n) => `<strong>${text(n.label)}</strong>：${withCode(n.text)}`)), "privacy"),
    section(docs.title, `<p>${text(docs.text)}</p><p>${docs.links.map((item) => link(`${MCP_PATH}#${item.id}`, item.label)).join("、")}</p>`, docs.id),
  ].join("");
}

export function mcpIntroJsonLd(canonical, endpoint) {
  return {
    "@context": "https://schema.org",
    "@type": "WebPage",
    name: "夹夹 MCP：在 agent 工具里查夹夹",
    url: canonical,
    inLanguage: "zh-CN",
    about: { "@type": "SoftwareApplication", name: "夹夹 MCP", applicationCategory: "DeveloperApplication", operatingSystem: "Any", url: endpoint, isAccessibleForFree: true },
  };
}

/** 完整的介绍页：shell 是 index.html 的文本，origin 是站点 https 源（可空，空时用站内路径）。 */
export function renderMcpIntro(shell, { origin, noindex = false } = {}) {
  const base = origin || "";
  const canonical = `${base}${MCP_PATH}`;
  const endpoint = origin ? canonical : MCP_PATH;
  return renderPage(shell, {
    title: MCP_PAGE.title, description: MCP_PAGE.description,
    canonical, h1: MCP_PAGE.h1, body: mcpIntroBody(endpoint), jsonLd: mcpIntroJsonLd(canonical, endpoint),
    alternates: [{ href: `${canonical}.md`, type: "text/markdown" }],
    noindex, id: "mcp-ssr",
  });
}

/** /mcp 的 Markdown。文字和 mcpIntroBody 同一份（MCP_PAGE、MCP_CLIENTS、mcpLimits），只换标记。canonicalHref 是 HTML 页的绝对地址。 */
export function mcpMarkdown(canonicalHref) {
  const endpoint = canonicalHref;
  const origin = canonicalHref.endsWith(MCP_PATH) ? canonicalHref.slice(0, -MCP_PATH.length) : "";
  const abs = (href) => (href.startsWith("http") ? href : `${origin}${href}`);
  const { what, login, quickStart, clients, firstRun, quota, privacy, docs } = MCP_PAGE;
  const installs = mcpInstallLinks(endpoint);
  const setupPrompt = agentSetupPrompt(endpoint);
  const lines = [
    canonicalHref,
    "",
    `# ${MCP_PAGE.h1}`,
    "",
    `[← 回到夹夹首页](${abs("/")})`,
    "",
    MCP_PAGE.lead,
    "",
    `[${SKILL_PAGE.title}](#skill)`,
    "",
    `## ${what.title}`,
    "",
    what.text,
    "",
    `${what.endpoint}：\`${endpoint}\``,
    "",
    `## ${login.title}`,
    "",
    login.text,
    "",
    `[${login.action.label}](${abs(login.action.href)})`,
    "",
    `## ${quickStart.title}`,
    "",
    quickStart.lead,
    "",
    `### ${quickStart.installTitle}`,
    "",
    ...installs.map((item) => `- [${item.label}](${item.href})：${item.note}`),
    "",
    `### ${quickStart.promptTitle}`,
    "",
    quickStart.promptNote,
    "",
    "```",
    setupPrompt,
    "```",
    "",
    `## ${clients.title}`,
    "",
    clients.note,
  ];
  for (const client of MCP_CLIENTS) {
    lines.push("", `### ${client.name}（${client.auth}）`);
    for (const step of client.steps) lines.push("", fillEndpoint(step, endpoint));
    if (client.code) lines.push("", "```", fillEndpoint(client.code, endpoint), "```");
    if (client.alt) {
      lines.push("", fillEndpoint(client.alt.note, endpoint));
      if (client.alt.code) lines.push("", "```", fillEndpoint(client.alt.code, endpoint), "```");
    }
  }
  // 和 mcpIntroBody 的 skillBlock 同一段文字：标题、说明、三个链接、zip 备注，然后每个客户端的安装步骤。
  lines.push("", `## ${SKILL_PAGE.title}`, "", SKILL_PAGE.lead, "");
  for (const item of [SKILL_PAGE.index, SKILL_PAGE.file, SKILL_PAGE.zip]) lines.push(`- [${item.label}](${abs(item.path)})`);
  lines.push("", SKILL_PAGE.zip.note);
  for (const client of MCP_CLIENTS) {
    lines.push("", `### ${client.name}`);
    for (const step of client.skill.steps) lines.push("", step);
  }
  lines.push(
    "",
    `## ${firstRun.title}`,
    "",
    firstRun.lead,
    "",
    "```",
    firstRun.prompt,
    "```",
    "",
    firstRun.expect,
    "",
    `## ${quota.title}`,
    "",
    `${quota.limits(mcpLimits())}；${quota.rule}`,
    "",
    // #1537：和 mcpIntroBody 同一段。分钟额度等这一分钟，日额度等到第二天，不把日额度说成等一会儿。
    quota.over,
    "",
    quota.note,
    "",
    `## ${privacy.title}`,
    "",
    ...privacy.items.map((note) => `- **${note.label}**：${note.text}`),
    "",
    `## ${docs.title}`,
    "",
    docs.text,
    "",
    docs.links.map((item) => `[${item.label}](${canonicalHref}#${item.id})`).join("、"),
    "",
  );
  return lines.join("\n");
}
