// /mcp 介绍页的文案和接入模板（#1188），只有这一份：Worker 的服务端输出（lib/mcp-intro.js）和网站应用的 /mcp 页
// （dashboard-ui/src/public/McpPage.tsx）都从这里取，改文案只改这里。纯数据，不读请求，不碰绑定。
// 数字来自 worker/mcp-quota.js（日额度 PLANS、每分钟 MCP_MINUTE_LIMIT），文案里不手写第二份。
// 对外契约在私有仓库里，匿名打不开（#1611）。这一页只写接入方式和须知，公开链接只指向本页锚点；账号页的 key 卡片要展示同样的模板时也从这里取。
import { PLANS, MCP_MINUTE_LIMIT } from "../worker/mcp-quota.js";
import { MCP_PRIVACY_NOTES, MCP_PRIVACY_TITLE } from "./mcp-privacy-notes.js";

export const MCP_PATH = "/mcp";
export const MCP_KEY_PLACEHOLDER = "<你的 key>";
const KEY = MCP_KEY_PLACEHOLDER;

/** 各客户端的接入方式。steps 和 code 里的 `{url}` 换成端点（fillEndpoint）；key 只写占位，不写真实密钥。
 *  skill 是装上 skill 的说明，和 MCP 配置同一份（#1619）：paths 里的目录必须出现在 steps 里。
 *  目录按 2026-11-03 的官方说明：Claude Code 用 .claude/skills/ 与 ~/.claude/skills/（platform.claude.com Agent Skills）；
 *  Cursor 用 .cursor/skills/、.agents/skills/ 以及个人目录，并兼容 Claude、Codex 的目录（cursor.com/docs/skills）；
 *  Codex 用 .agents/skills/。网页版不读目录：Claude 在 Settings > Features 上传 zip，ChatGPT 在 Skills 页上传 zip
 *  （压缩包是一个名为 jiajia 的文件夹，OpenAI 的 Skills 指南要求 zip 里只有一个顶层文件夹）。 */
export const MCP_CLIENTS = [
  {
    id: "claude-code", name: "Claude Code", auth: "key 或 OAuth",
    steps: ["在「账号设置」里生成 key，然后在终端运行下面的命令；想用 OAuth 就去掉 --header，之后在 Claude Code 里输入 /mcp 完成登录。"],
    code: `claude mcp add --transport http jiajia {url} --header "Authorization: Bearer ${KEY}"`,
    // #1611：想把配置写进项目的 .mcp.json 时用这一段。.mcp.json 常会提交进仓库，所以 key 走环境变量，不写进文件。
    alt: {
      note: "想写进项目的 .mcp.json：先把 key 放进环境变量 JIAJIA_MCP_KEY，再把下面的内容放进 .mcp.json。文件里不写 key，别把 key 提交进仓库。",
      code: `{\n  "mcpServers": {\n    "jiajia": {\n      "type": "http",\n      "url": "{url}",\n      "headers": { "Authorization": "Bearer \${JIAJIA_MCP_KEY}" }\n    }\n  }\n}`,
    },
    skill: {
      paths: [".claude/skills/jiajia/", "~/.claude/skills/jiajia/"],
      steps: ["把 SKILL.md 放到项目的 .claude/skills/jiajia/，或个人目录 ~/.claude/skills/jiajia/。文件夹名要和文件里的 name 一致。"],
    },
  },
  {
    id: "cursor", name: "Cursor", auth: "key",
    steps: ["把下面的内容放进项目的 .cursor/mcp.json（或全局的 ~/.cursor/mcp.json）。"],
    code: `{\n  "mcpServers": {\n    "jiajia": {\n      "url": "{url}",\n      "headers": { "Authorization": "Bearer ${KEY}" }\n    }\n  }\n}`,
    skill: {
      paths: [".cursor/skills/jiajia/", ".agents/skills/jiajia/", "~/.cursor/skills/jiajia/", "~/.agents/skills/jiajia/", ".claude/skills/", ".codex/skills/"],
      steps: ["放到项目的 .cursor/skills/jiajia/ 或 .agents/skills/jiajia/，个人用 ~/.cursor/skills/jiajia/ 或 ~/.agents/skills/jiajia/。Cursor 也读 Claude 和 Codex 的技能目录（.claude/skills/、.codex/skills/）。"],
    },
  },
  {
    id: "codex", name: "Codex", auth: "key",
    steps: ["先把 key 放进环境变量 JIAJIA_MCP_KEY，再把下面的内容放进 ~/.codex/config.toml。"],
    code: `[mcp_servers.jiajia]\nurl = "{url}"\nbearer_token_env_var = "JIAJIA_MCP_KEY"`,
    skill: {
      paths: [".agents/skills/jiajia/", "~/.agents/skills/jiajia/"],
      steps: ["放到项目的 .agents/skills/jiajia/，或个人目录 ~/.agents/skills/jiajia/。"],
    },
  },
  {
    id: "claude-web", name: "Claude 网页版", auth: "OAuth",
    // 步骤按 Claude 帮助中心「Get started with custom connectors using remote MCP」（2026-11-02 查询）。#1582 起支持
    // Client ID Metadata Document，默认推荐的「公开身份」就能连；动态注册也保留，选「自动注册」同样可以。
    steps: [
      "打开 Customize（自定义）→ Connectors（连接器），点「+ Add」→「Add custom connector」，地址填 {url}。",
      "认证选「Sign in now」，OAuth client 保持默认的「公开身份」（published identity）即可，选「自动注册」也可以；然后在夹夹的授权页点「允许」。不需要 key。",
      "聊天时点输入框左下角的「+」→ Connectors，把它打开。免费版最多加 1 个自定义连接器。",
    ],
    skill: {
      paths: [],
      steps: ["打开 Settings（设置）→ Features（功能），上传这一页给出的 zip。需要已打开代码执行；哪些套餐可以上传，以 Claude 的说明为准。"],
    },
  },
  {
    id: "chatgpt", name: "ChatGPT", auth: "OAuth",
    // 步骤按 OpenAI 帮助中心「Connecting custom MCP servers in ChatGPT」（2026-11-02 查询，入口已从开发者模式改到 Plugins）。
    steps: [
      "打开 Plugins，点「+」→「Add custom MCP server」，地址填 {url}，认证选 OAuth，勾选风险提示后创建，然后在夹夹的授权页点「允许」。不需要 key。",
      "新开一个对话，在输入框里输入 @ 选中它。目前只有付费的工作区套餐（如 Business、Enterprise/Edu）能加自定义 MCP，以 OpenAI 的说明为准。",
    ],
    skill: {
      paths: [],
      steps: ["打开 Skills 页，上传这一页给出的 zip。哪些套餐可以上传，以 OpenAI 的说明为准。"],
    },
  },
];

/** 「装上 skill」一节。路径和 MCP 一起关：MCP 没开时这些地址也是 404。 */
export const SKILL_PAGE = {
  title: "装上 skill",
  lead: "Skill 告诉 agent 什么时候该用夹夹、怎么查、怎么引用。它不替代 MCP 连接，两步都要做：先按上面接上 MCP，再装这份 skill。客户端若支持 Skills 扩展，连上后可以直接 list 这份 skill，内容和发现索引是同一份。",
  index: { label: "发现索引", path: "/.well-known/agent-skills/index.json" },
  file: { label: "SKILL.md", path: "/.well-known/agent-skills/jiajia/SKILL.md" },
  zip: {
    label: "上传用的 zip",
    path: "/.well-known/agent-skills/jiajia.zip",
    note: "给 Claude 网页版和 ChatGPT。压缩包里只有一个文件夹 jiajia/，其中是 SKILL.md。套餐和入口以各家说明为准。",
  },
};

export const fillEndpoint = (s, endpoint) => s.replaceAll("{url}", endpoint);

function mcpOrigin(endpoint) {
  return endpoint.startsWith("http") && endpoint.endsWith(MCP_PATH)
    ? endpoint.slice(0, -MCP_PATH.length)
    : "";
}

function toBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** 支持官方 deeplink 协议的客户端一键安装链接。纯数据生成，动态读取 endpoint，不含明文 key。 */
export function mcpInstallLinks(endpoint) {
  const cursorConfig = JSON.stringify({
    url: endpoint,
    headers: { Authorization: "Bearer ${env:JIAJIA_MCP_KEY}" },
  });
  const vscodeConfig = JSON.stringify({
    name: "jiajia",
    type: "http",
    url: endpoint,
  });
  const lmStudioConfig = JSON.stringify({
    url: endpoint,
    headers: { Authorization: `Bearer ${KEY}` },
  });
  return [
    {
      id: "cursor",
      name: "Cursor",
      label: "在 Cursor 中一键安装",
      href: `cursor://anysphere.cursor-deeplink/mcp/install?name=jiajia&config=${encodeURIComponent(toBase64(cursorConfig))}`,
      note: "写入环境变量引用 JIAJIA_MCP_KEY，不含明文 key。",
    },
    {
      id: "vscode",
      name: "VS Code",
      label: "在 VS Code 中一键安装",
      href: `vscode:mcp/install?${encodeURIComponent(vscodeConfig)}`,
      note: "使用远程 HTTP 端点，支持 OAuth 登录。",
    },
    {
      id: "vscode-insiders",
      name: "VS Code Insiders",
      label: "在 VS Code Insiders 中一键安装",
      href: `vscode-insiders:mcp/install?${encodeURIComponent(vscodeConfig)}`,
      note: "与 VS Code 相同，拉起 Insiders 版。",
    },
    {
      id: "lm-studio",
      name: "LM Studio",
      label: "在 LM Studio 中一键安装",
      href: `lmstudio://add_mcp?name=jiajia&config=${encodeURIComponent(toBase64(lmStudioConfig))}`,
      note: "写入占位符，安装后在 LM Studio 内替换为你的 key。",
    },
  ];
}

/** 复制给任意 coding agent 的自动配置提示词：含端点、三级认证降级（不暴露明文 key）与 skill 检查。 */
export function agentSetupPrompt(endpoint) {
  const origin = mcpOrigin(endpoint);
  const skillUrl = `${origin}${SKILL_PAGE.file.path}`;
  const indexUrl = `${origin}${SKILL_PAGE.index.path}`;
  return [
    "请帮我把「夹夹 MCP」接入当前开发环境，并检查 skill 是否已装好：",
    "",
    "1. 服务名：jiajia",
    "2. 传输协议：Streamable HTTP（远程 MCP）",
    `3. 端点 URL：${endpoint}`,
    "4. 认证方式（严禁向我索要明文 key）：",
    "   a. 若当前客户端支持远程 MCP 的 OAuth，直接配置端点 URL，由我自己完成登录授权；",
    "   b. 若不支持 OAuth 但支持环境变量，配置 Authorization: Bearer 并引用环境变量 JIAJIA_MCP_KEY，完成后提醒我在本地终端设置；",
    `   c. 若两者都不支持，在配置文件写入占位符 Authorization: Bearer ${KEY}，把文件路径告诉我，由我自己替换（切勿提交到 Git）。`,
    `5. Skill 检查：若客户端支持 MCP Skills 扩展，连接后检查 skills/list；否则读取 ${skillUrl}（发现索引：${indexUrl}），按当前客户端的规范放进对应的 jiajia/SKILL.md 目录。`,
    "6. 完成后告诉我改动了哪些文件、下一步如何完成认证，并用一句简单查询验证连接是否可用。",
  ].join("\n");
}

/** 账号的额度：每分钟、每天的工具调用次数。 */
export function mcpLimits() {
  return { perMinute: MCP_MINUTE_LIMIT, perDay: PLANS.free.daily };
}

/** 页面的文案。两边按同样的顺序呈现：lead，what，login，clients，skill，quota，privacy，docs。 */
export const MCP_PAGE = {
  title: "夹夹 MCP：在 Claude Code、Cursor 里直接查夹夹",
  description: "夹夹 MCP 的接入说明：要登录（key 或 OAuth），各客户端怎么接、怎么装 skill，额度和隐私说明。",
  h1: "接入夹夹 MCP",
  lead: "夹夹 MCP 让你自己的 agent 工具直接读夹夹的内容：已审核、已去除联系方式的问答、精选答案、面经和报告；登录后还能用夹夹提问、读自己的问答。",
  what: { title: "它是什么", text: "夹夹是一个 Agent 工程踩坑问答站。MCP 是它给 agent 工具的接口：同一份公开内容，工具里直接查，不用开网页。", endpoint: "接口地址" },
  login: {
    title: "需要登录",
    text: "所有请求都要登录，没有匿名访问。两种方式：在「账号设置」里生成 key，放进请求头 Authorization: Bearer；或用支持 OAuth 的客户端直接连接，登录后点「允许」。key 和 OAuth 对应同一个账号，看到的内容和额度一样。",
    action: { href: "/account", label: "去账号设置生成 key" },
  },
  clients: {
    title: "怎么接入",
    // #1659：旧协议在 tools/call 上带不了 clientInfo。说清楚认得出什么、认不出时怎么自己带一个产品名。不写额度数字。
    note: "用量按接入软件归类，不保存名称原文，也不影响额度。认得出的是：每次请求里的 clientInfo 名称（claude-code、Cursor、codex-mcp-client）；没有这项时，请求头 User-Agent 的产品名（Cursor、claude-code、codex-mcp-client）；以及 OAuth 客户端名称（Claude、ChatGPT）。都没有就记为未知。旧版客户端可以在配置的 headers 里加 User-Agent，产品名用上面之一。",
  },
  quickStart: {
    id: "quickstart",
    title: "快速接入",
    lead: "支持协议链接的客户端可以直接一键安装；也可以把下面的引导提示词发给你的 coding agent 自动配置。",
    installTitle: "一键安装协议链接",
    promptTitle: "让 Agent 自己配置",
    promptNote: "复制下面这段提示词发给 Claude Code、Cursor、Codex 或其他 coding agent。真实 key 绝不发给模型：优先 OAuth 或环境变量 JIAJIA_MCP_KEY，不支持时只写占位符由你自行替换。",
  },
  firstRun: {
    id: "first-run",
    title: "首次试跑",
    lead: "接好之后，在新对话里直接发下面这句验证连接：",
    prompt: "用夹夹 MCP 查一下社区里关于 Agent 工具调用或上下文管理的常见踩坑，给出 2 条带原链接的要点。",
    expect: "预期返回：agent 会先调用 `search` 获取摘要，再用 `get_answer` 或 `get_discussion` 读全文，最后给出带站内链接的中文回答。如果返回 401 未登录，请检查环境变量 JIAJIA_MCP_KEY 是否生效，或重新完成 OAuth 授权。",
  },
  quota: {
    title: "额度",
    /** 「每个账号每分钟 N 次、每天 M 次工具调用」 */
    limits: ({ perMinute, perDay }) => `每个账号每分钟 ${perMinute} 次、每天 ${perDay} 次工具调用`,
    rule: "只有真正执行的工具调用计数，初始化、列出工具不计。ask 工具还会另外占用网页提问的次数。",
    // #1537：超额时在这一页解释一次。分钟额度最多等这一分钟；日额度要到下一个日界（北京时间早上八点，最长将近一天）。不写次数，次数只从 mcpLimits() 来。
    over: "分钟额度用完，等这一分钟结束再试。每天的额度用完，要等到第二天北京时间早上八点才重置，最长将近一天，不是等一会儿。两种都不要换个说法立刻重试。今天用了多少，在账号设置里看。",
    note: "目前免费，额度可能调整。",
  },
  // 隐私与权限：中间几条就是 #1538 定稿的站内说明（lib/mcp-privacy-notes.js，账号页和授权页读同一份），这里只在前后补
  // 这一页才讲的两条：能读到什么，key 怎么保管。text 里反引号包住的是工具名，两边都显示成代码。
  privacy: {
    title: MCP_PRIVACY_TITLE,
    items: [
      { key: "scope", label: "能读什么", text: "只读公开内容；已验证的群友账号还能读到自己有权限看的内容，其他人读不到。" },
      ...MCP_PRIVACY_NOTES,
      { key: "key", label: "保管 key", text: "key 只在生成时显示一次，不要贴进公开仓库或聊天；在「账号设置」里可以随时吊销 key 和已授权的应用。" },
    ],
  },
  // #1611：不链私有仓库。id 是本页锚点，服务端文章和网站应用用同一份。
  docs: {
    title: "文档与说明",
    id: "docs",
    text: "接入方式、额度和隐私规则都在本页。",
    links: [
      { id: "clients", label: "怎么接入" },
      { id: "quota", label: "额度" },
      { id: "privacy", label: "隐私与权限" },
    ],
  },
};
