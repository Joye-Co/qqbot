/**
 * #1460: 夹夹的产品自身知识库，一份来源。网页问夹夹（src/web-agent/site-help.ts → WEB_SYSTEM）和 QQ 群聊/私聊
 * （corpus/about-site.md，经 corpus_search 检索）都从这里生成，不要在别处另写站内功能说明。
 * 无 import：网页 Worker 和 bot 都加载它。
 * 改站内功能时同步改这里，再运行 `pnpm site-knowledge`；corpus/about-site.md 与这里不一致、或有站内页面没被条目覆盖，测试会失败。
 */
export const SITE_DAILY_LIMIT = 20;
/** MCP 的额度（#1539）：本文件不能 import，这里是第二份；test/site-knowledge.ts 核对它们和 gateway/worker/mcp-quota.js 的 PLANS、MCP_MINUTE_LIMIT 一致。 */
export const SITE_MCP_DAILY = 300;
export const SITE_MCP_PER_MINUTE = 60;

export interface SiteEntry {
  id: string;
  title: string;
  /** Site paths this entry covers. dashboard-ui/test/site-knowledge.test.ts requires every page in route.ts to appear here or in NOT_DOCUMENTED. */
  paths: readonly string[];
  /** How users ask about it; they go into the corpus text so retrieval finds the entry. */
  asks: readonly string[];
  /** The answer: steps with site paths. Plain text, no user data. */
  body: string;
}

/** Pages that are not features to explain (redirect targets, technical or admin pages). A path listed here needs a reason. */
export const NOT_DOCUMENTED: Readonly<Record<string, string>> = {
  '/index.html': '首页别名',
  '/ideas/': '/ideas 的结尾斜杠写法，同一页',
  '/unsubscribe': '邮件退订落地页，邮件订阅上线后再写',
};

export const SITE_ENTRIES: readonly SiteEntry[] = [
  {
    id: 'community', title: '公开讨论与私下问夹夹', paths: ['/community'],
    asks: ['怎么继续讨论', '怎么参与公开讨论', '社区讨论在哪里', '公开讨论和问夹夹有什么区别', '发言为什么看不到'],
    body: '答案页和原始讨论页的「继续讨论」进入对应社区讨论；只有一条已公开讨论时直接打开，多条时可选择，没有时可在社区发起。成对问答及单条已公开群发言均可作为来源，登录后发言，每个账号每天最多提交 5 条主帖或回复，按北京时间零点重置；「打开原始讨论」只负责查看原文，也可以在 /community 找到已有讨论并回复。主帖和回复都先审核，通过后所有访客可读；公开作者显示为「社区成员」。注销账号不会自动删除已公开的发言，仍以社区成员展示；如需撤回，请通过反馈申请。讨论详情的「打开原始讨论」可回到问题和原回答。来源问答或群发言撤下后关联讨论隐藏。发言提交后暂不支持编辑；举报或申请撤回可在社区详情的反馈入口提交，自动附上讨论和主帖编号，交由管理员核实处理。管理员下线主帖后整个讨论隐藏，下线回复仅隐藏该条，数据保留。私下「问夹夹」是仅自己可见的 AI 对话，不会发布为社区发言。',
  },
  {
    id: 'bind-qq', title: '绑定 QQ', paths: ['/account/bind'],
    asks: ['怎么绑定 QQ', '绑定qq', '绑定码是什么', '绑定码发在哪里', '绑定码过期了怎么办', '8 位码发哪里', '确认超时了怎么办', '怎么换绑', '不绑定可以吗'],
    body: '绑定 QQ 是可选的：先在 /login 用邮箱登录，打开 /account/bind 会得到一个 8 位绑定码，10 分钟内有效、只能用一次。把绑定码**私聊发给 QQ 上的夹夹**（在群里点夹夹头像发起临时会话），夹夹回复后要在 5 分钟内回「确认」，超时了就回 /account/bind 重新获取绑定码；确认后网页会自动显示绑定成功。绑定码不要发在网页问夹夹里，也不要发在群里或发给别人。要求仍在群里；绑定后能看到群友原昵称、「我的问答」包含群里问过的问题、可以署名。码过期或用过了，回 /account/bind 重新获取。不绑定也能在网页问夹夹。已绑定要换绑：先到 /account 解除绑定，再重新获取绑定码。',
  },
  {
    id: 'login', title: '登录', paths: ['/login'],
    asks: ['怎么登录', '登录不了', '要不要注册'],
    body: '在 /login 输入邮箱，点邮件里的链接，或输入邮件里的 6 位验证码（10 分钟内有效，没收到看垃圾邮件）。登录后回到首页的问夹夹工作台，有每日提问次数，对话会保存在左侧边栏；「我的问答」在 /home，账号设置在 /account。游客不登录也能浏览内容，并有少量免费的问夹夹次数。',
  },
  {
    id: 'daily-quota', title: '每日提问次数', paths: [],
    asks: ['每天能问几次', '次数用完了怎么办', '为什么不能再问了', '次数什么时候重置'],
    body: `这里说的是网页问夹夹（站点网页端）：登录用户每天 ${SITE_DAILY_LIMIT} 次提问，北京时间 0 点重置。次数用完后输入框不能再发，到北京时间 0 点恢复。问得太快只是等页面上的秒数，不是次数用完。游客每天只有少量免费提问，在 /login 登录后可以继续。QQ 群里的提问不占这个次数，群里的限频规则见使用说明。`,
  },
  {
    id: 'submit-interview', title: '面经投稿', paths: ['/interviews'],
    asks: ['怎么投稿', '面经怎么投稿', '怎么分享我的面经', '网页上有投稿入口吗'],
    body: '在群里发「投稿公开面经：」加正文（公司、岗位、轮次、题目），审核通过后匿名公开到 /interviews；自动审核拿不准的交给管理员复核，复核通过才公开，发「查询我的面经」能看进度。网页上没有投稿表单，只有 QQ 群里能投。未知的信息不补写。还没有公开面经时，求职和学习的讨论在 /topics/career-learning。',
  },
  {
    id: 'report-issue', title: '报告问题、反馈', paths: [],
    asks: ['怎么反馈问题', '怎么报告问题', '找客服', '有 bug 怎么办', '联系谁'],
    body: '站点没有客服，不要建议「找客服」。遇到问题或站内没有的功能：在问夹夹页面底部点「遇到问题？报告给夹夹」，登录后可以写描述、附图片或 PDF。QQ 群里可以直接 @夹夹说明情况。',
  },
  {
    id: 'report-essence', title: '日报自动设为群精华', paths: [],
    asks: ['日报能自动设精华吗', '夹夹能设精华消息吗', '日报能不能加精', '怎么翻历史日报', '夹夹有管理员权限吗'],
    body: '能，但按群配置：群开了「日报设精华」开关，且夹夹在该群是管理员，日报（周报同样）发到群里成功后夹夹会自动把这条消息设为群精华，历史日报可在群的「精华消息」里翻。目前只有报告群开了，其他群没开就不会设。夹夹不是管理员、接口失败或精华数量已满时只记录日志，不重试、不删旧精华，日报照常发出，这时需要群主或管理员手动设。不要说「没有接口、没有权限」。',
  },
  {
    id: 'email-updates', title: '更新公告与邮件订阅', paths: ['/updates'],
    asks: ['怎么订阅邮件', '有邮件通知吗', '更新公告在哪看'],
    body: '/updates 是更新公告页，邮件订阅还在做，不要承诺具体上线时间；现在群里每次发版会发一条更新提醒。',
  },
  {
    id: 'my-pages', title: '工作台、个人资料与账号设置', paths: ['/home', '/home/profile', '/account', '/u'],
    asks: ['我的问答在哪', '怎么改昵称', '个人页在哪', '账号设置在哪'],
    body: '/home 是「我的问答与全部对话」，/home/profile 是个人资料，/account 是账号设置（含绑定状态）。给 Cursor、Claude Code 这类 agent 工具用的 MCP key 也在这里生成，同一页写明 MCP 每天和每分钟的次数上限、今天已用多少；问夹夹(ask)还会占网页每天的提问次数。/u/<名字> 是贡献者公开页。',
  },
  {
    id: 'mcp', title: '夹夹 MCP（在 agent 工具里用夹夹）', paths: ['/mcp'],
    asks: ['MCP 是什么', '夹夹有 MCP 吗', '怎么接 MCP', '怎么在 Claude Code 里用夹夹', '怎么在 Cursor 里接入夹夹', 'Claude 网页版能连夹夹吗', 'ChatGPT 能连夹夹吗', 'MCP key 在哪里', 'MCP key 在哪生成', 'MCP 要登录吗', 'MCP 有额度吗', 'MCP 的额度是多少', '怎么吊销 MCP 授权'],
    body: `夹夹 MCP（本站 /mcp 端点）让 Claude Code、Cursor、Codex 等 agent 工具直接查夹夹的公开内容，登录后还能用 ask 提问、读自己的问答。必须登录：在 /account 的「MCP key」生成 key 填进工具配置，或用 OAuth 连接（Claude 网页版、ChatGPT 用这种，不需要 key）。各工具的接入步骤、额度和隐私规则都在 /mcp。额度按账号算，一天 ${SITE_MCP_DAILY} 次、一分钟 ${SITE_MCP_PER_MINUTE} 次工具调用，所有 key 和已授权的应用共用，用量在 /account 看。分钟额度用完，等这一分钟结束再试；日额度用完，要等到第二天北京时间早上八点重置，最长将近一天，不是等一会儿。两种都不要换个说法立刻重试。ask 还会用掉一次网站上的提问机会。返回内容里，不含英文和数字、两个字及以上的中文昵称，像人名的英文昵称（一个大写字母开头、后面至少两个小写字母，至少三个字母的全小写或全大写，以及带空格的人名，且不是常见英文词），以及其余满 4 个字符、又不是纯数字、像 QQ 号的数字或常见英文词的昵称会换成化名；单字、不足 4 个字符又不像这些名字的、纯数字和常见英文词会留下。发言人一般是「群友 X」或本人开启的署名。网页问答开头只有整段是在回复某个群友时才写成「群友 X」，普通句子里的「回复」保持原样，前缀不用署名。key 和已授权的应用都在 /account 吊销，立刻失效。/mcp 打不开说明还没开放，不要承诺上线时间。`,
  },
  {
    // 单独一条，不要并进上面的 MCP 条目：那一条已经按 600 字切开，再写长会让「每天能问几次」检索不到每日次数（test/site-knowledge-tool.mts）。
    id: 'skill', title: '装上夹夹 skill', paths: ['/mcp'],
    asks: ['怎么装夹夹的 skill', '夹夹的 skill 在哪'],
    body: '接上夹夹 MCP 之后还要装 skill，它不替代连接，两步都要做。发现索引是 /.well-known/agent-skills/index.json。客户端若支持 Skills 扩展，连上后可以直接 list 这份 skill，内容和发现索引是同一份。各客户端放哪，以及 Claude 网页版和 ChatGPT 上传用的 zip，写在 /mcp 的「装上 skill」。',
  },
  {
    // 不并进上面的 MCP 条目：那一条已经按 600 字切开（test/site-knowledge-tool.mts）。
    id: 'mcp-quickstart', title: '夹夹 MCP 一键安装、自配置提示词与首次试跑', paths: ['/mcp'],
    asks: ['MCP 有一键安装链接吗', '怎么让 agent 自动配置夹夹 MCP', '怎么验证夹夹 MCP 接通了'],
    body: '/mcp 页面提供「快速接入」与「首次试跑」：Cursor、VS Code、VS Code Insiders 与 LM Studio 可直接点一键安装协议链接（不含明文 key）；也可以复制「让 Agent 自己配置」提示词发给 coding agent，按 OAuth → 环境变量 JIAJIA_MCP_KEY → 占位符的顺序配置并顺带检查 skill 安装；接好后可用页内的「首次试跑」提问验证 search 与读取全文是否通畅。',
  },
  {
    // 不并进上面的 MCP 条目：那一条已经按 600 字切开（test/site-knowledge-tool.mts）。
    id: 'mcp-client', title: 'MCP 认得出哪个客户端', paths: ['/mcp'],
    asks: ['MCP 客户端显示未知怎么办', '怎么让用量认出 Cursor', 'MCP 怎么带客户端标识'],
    body: '用量按接入软件归类，不保存名称原文，也不影响额度。认得出的是每次请求里的 clientInfo 名称（claude-code、Cursor、codex-mcp-client）；没有这项时，请求头 User-Agent 的产品名（Cursor、claude-code、codex-mcp-client）；以及 OAuth 客户端名称（Claude、ChatGPT）。都没有就记为未知。旧版客户端可以在配置的 headers 里加 User-Agent，产品名用上面之一。说明写在 /mcp。',
  },
  {
    id: 'ask-jiajia', title: '问夹夹（网页）', paths: ['/search'],
    asks: ['网页怎么问夹夹', '问夹夹在哪', '怎么搜索', '首页怎么搜索'],
    body: '首页就是问夹夹工作台：左侧边栏有「新对话」和你的历史对话（登录后保存，地址是 /c/ 加对话编号，刷新还在），空白对话里有四个快速开始：架构与选型避坑调研、GitHub 项目源码体检、简历/JD/面试评估、Agent 产品点子推演。回答时会实时显示思考过程和查资料等工具步骤，回答带站内出处链接；答案、话题等内容页有「带这篇问夹夹」，会带着这一页回到工作台提问。夹夹生成的交互视图在右侧画布打开，运行在隔离沙箱里，读不到本站登录状态也不能联网。搜索结果和回答末尾的来源里，同一句问题只出现一条更完整的；问题很短、标题分不清时，会附上日期和回答开头。搜已经整理好的答案：左侧边栏（手机在顶栏）有「搜索」，快捷键 Ctrl K，点开后输入关键词，也可以直接打开 /search。登录用户每天有固定次数（见每日提问次数）。同一句在一分钟内再问，会先提示刚刚已经回答过，可以回到上一条回答，也可以仍然发送。QQ 上则是在已开通的群里 @夹夹提问。',
  },
  {
    id: 'browse', title: '站内内容导航', paths: ['/', '/entries', '/explore', '/discussions', '/topics', '/picks', '/reports', '/weekly', '/trends', '/about'],
    asks: ['站内有哪些功能', '网站有什么', '话题页是什么', '答案页是什么', '周报在哪', '面经在哪'],
    body: '左侧边栏三个主入口：工作台（首页）、知识库、接入 MCP（未开放时是关于）。知识库（/entries，也可以打开 /explore）分四个标签：精选答案、专题路线（/topics）、观点对比与周报、条件面经（/interviews，没有公开面经时不显示）。/entries 是整理好的答案，/discussions 是原始讨论，/topics 是按话题归类的页面（/topics?filter=picks 是推荐），/interviews 是公开面经，/reports 是夹夹周报列表。单期周报的地址是 /reports/weekly-开始日-结束日，单期日报是 /reports/daily-日期；旧的 /reports?id= 会跳到这个地址。/weekly 是每周精选，/trends 是讨论趋势，/about 介绍夹夹和本站（含隐私说明）。',
  },
  {
    id: 'ideas', title: '点子墙', paths: ['/ideas'],
    asks: ['点子墙是什么', '点子墙在哪', '群友的点子在哪看', '怎么投点子'],
    body: '/ideas 是点子墙，展示管理员审核通过的群友点子（想搭什么样的 agent），只显示点子和日期，署名一律是群友。点子由管理员在后台录入并审核，目前没有访客投稿入口。',
  },
  {
    id: 'link-digest', title: '链接解读页', paths: [],
    asks: ['解读页是什么', '链接解读谁能看', '解读页为什么看不到追问'],
    body: '群里让夹夹读过的链接会有一页解读，地址形如 /digest/ 加一串编号。登录后能看到标题、一段话总结和要点；不登录打不开，过期的链接没有这一页。群友追问和被问次数只给仍在这个群、并且在这个群发过言的成员看，其他人那一栏是「追问只给这个群的成员看」。',
  },
  {
    id: 'project-overview', title: '项目介绍与整体架构', paths: [],
    asks: ['qqbot 是什么项目', '这个项目是什么', '夹夹能做什么', '项目架构是什么', '整体架构一图流', '开源协议是什么'],
    body: 'Joye-Co/qqbot（夹夹，MIT 开源）把 QQ 群里的工程讨论沉淀为可搜索的知识库网站与 /mcp 服务。核心链路：QQ 群（NapCat）经本地轻转发 connector/host/（单条出站 WebSocket，无需公网入站端口）连到 VPS 上的 Node.js 24 双进程服务——qqbot-connector（src/server/qqbot-connector.ts，路由与媒体中转）和 qqbot-app（src/server/qqbot-app.ts，统一承接 gateway/ 网关、Web 端「问夹夹」、dashboard-ui/ 前端、/mcp、Webhook、Cron 与群 Agent，数据存于 SQLite WAL），复杂图表可经无网只读 gVisor 沙箱（deploy/sandbox/ + qqbot-sandboxd）渲染为 PNG 卡片。dashboard-ui/src/brand/filo/ 角色插画归原作者保留权利，Fork 删除后会自动回退为中性图标。',
  },
  {
    id: 'user-onboarding', title: '普通用户上手与成本引导', paths: [],
    asks: ['普通用户怎么用夹夹', '新群友怎么上手', '群里怎么提问', '有哪些使用场景', '群里限频规则是什么', '为什么建议先搜再问'],
    body: `普通用户有三个入口：1）QQ 群：在已开通群里 @夹夹 提问，支持文字、图片、引用消息、.md/文本 PDF 附件和链接解读；默认单人每分钟 5 次、单群每小时 30 次、单问上限 500 字（见 config.example.json 与 src/rate-limit.js）。2）网页端：先在 /search 搜已有答案，或在 /entries、/discussions、/reports、/interviews 浏览，也可在首页直接「问夹夹」（游客有少量免费提问，/login 登录后每天 ${SITE_DAILY_LIMIT} 次，不占群内频次）。3）MCP（/mcp）：在 Claude Code、Cursor、Codex 中查公开知识库。建议先搜再问，提问附上背景、报错和已试方案，节省社区公共 token 额度。`,
  },
  {
    id: 'dev-quickstart', title: '开发者本地上手与目录导览', paths: [],
    asks: ['开发者怎么上手', '怎么本地启动', '开发环境要求', '常用 pnpm 命令', '仓库目录结构', '怎么本地预览网站'],
    body: '需 Node.js >= 24 与 pnpm（见 package.json），离线开发无需真实 QQ 或密钥。安装：pnpm install --frozen-lockfile --ignore-scripts 与 pnpm --dir dashboard-ui install --frozen-lockfile；从 config.example.json 复制 config.json（勿提交）。预览：pnpm --dir dashboard-ui build 后跑 node dashboard-ui/test/mock-api-server.mjs --dist dashboard-ui/build --data dashboard-ui/test/mock-showcase.json --port 4319。常用：pnpm typecheck、pnpm ci:hygiene、pnpm test、pnpm --dir dashboard-ui test、pnpm site-knowledge。目录：src/（核心与服务）、gateway/（网关与迁移）、connector/（QQ 转发）、dashboard-ui/（前端）、corpus/（语料）、deploy/（部署模板）、.agents/skills/（规范）。',
  },
  {
    id: 'self-hosting', title: '自托管部署最小步骤', paths: [],
    asks: ['怎么自托管部署', '怎么自己部署 qqbot', 'VPS 部署步骤', 'deploy/vps 怎么用', '自托管注意事项'],
    body: '仓库为 0-doc 约定，模板在 deploy/vps/、connector/host/ 与 config.example.json，红线见 .agents/skills/vps-ops/SKILL.md。步骤：1）Linux VPS 备好 Node.js 24 与 Caddy，复制 deploy/vps/env.example（0640），填 ALLOWED_HOSTS、模型密钥（如 DEEPSEEK_API_KEY）与独立内部密钥（CONNECTOR_KEY、ACCOUNT_SECRET 等，勿复用）。2）按 deploy/vps/Caddyfile.example 配反代并清伪造头，启 deploy/vps/qqbot-app@.service 与 qqbot-connector@.service，更新用 deploy/vps/qqbot-vps-deploy.sh（验 /healthz、/api/version 并回滚）。3）NapCat 主机跑 connector/host/ 出站连服务端。4）可选：deploy/sandbox/ 沙箱（勿加 docker 组）、deploy/langfuse/ 观测。禁提交真实 config.json、*.env、Caddyfile.vps、*.sqlite。',
  },
  {
    id: 'contributing-start', title: '如何参与贡献与新手入手点', paths: [],
    asks: ['怎么参与贡献', '新手怎么入手', '怎么认领 Issue', '提 Issue 用什么模板', 'bug 和 feature 模板有什么区别'],
    body: '开工前必读根目录 AGENTS.md、CONTRIBUTING.md，以及 .agents/skills/product-knowhow/SKILL.md（产品定位与不做清单）和 .agents/skills/repo-harness/SKILL.md（0-doc 规范）。提 Issue 请按 .github/ISSUE_TEMPLATE/ 选用模板：bug.md 填可复现缺陷与环境信息，enhancement.md 写场景与期望行为，docs.md 改根目录文档或 .agents/skills/；安全漏洞勿公开提 Issue，走 SECURITY.md 与 GitHub Security Advisories。认领前先确认不在非目标清单内并在 Issue 下留言。适合新手的入手点：已明确复现步骤的小 bug、补离线 node:test 单测、用 mock-api-server 预览的 dashboard-ui/ 界面改进，或完善 src/site-knowledge.ts 帮助条目。',
  },
  {
    id: 'contributing-pr-ci', title: 'PR 规范、测试取舍与 CI 检查', paths: [],
    asks: ['怎么提 PR', '分支命名规范是什么', 'Light Harness 测试有什么要求', 'CI 会跑哪些检查', 'Fork PR 有什么注意事项', 'review 流程是什么'],
    body: '分支用 fix/、feat/、refactor/、docs/、chore/ 前缀，目标分支 main，按 .github/pull_request_template.md 填变更与实测命令。红线：禁建 docs/ 或白名单外子目录 .md；非 release/ 分支禁改 release-announcement.json 与 release-notes/；改用户可见站内功能须同步 src/site-knowledge.ts 并跑 pnpm site-knowledge；全程严格脱敏。Light Harness 测试取舍：离线用 node:test，修 bug 先写合成数据失败测试，不堆无意义 mock，禁新增 readFileSync 爬取 src/ 或 .md，禁新增根 test:* 脚本。CI（.github/workflows/ci.yml）必检 hygiene、typecheck、suites、gateway（UI 跑 dashboard.yml），纯 UI/文档 PR 按 changed-scope.mjs 跳过后端。Fork PR 跑托管 ubuntu-24.04 无密钥 runner，首次贡献需维护者批准 CI 并 review 合入。',
  },
  {
    id: 'community-faq', title: '开发与使用常见 FAQ', paths: [],
    asks: ['遇到报错先看哪里', 'ci:hygiene 报错怎么办', 'native-strict 测试失败怎么办', '哪些事 bot 不做', '去哪里反馈 bug'],
    body: '报错先查：确认 Node.js >= 24 并用 pnpm install --frozen-lockfile --ignore-scripts 安装依赖；pnpm ci:hygiene 失败先看具体提示（常见原因：误建 docs/、未跑 pnpm site-knowledge、误动发版文件或触发 oss-privacy-check 脱敏门禁）；native-strict 测试若因 umask 失败可用 umask 0022 复跑；部署异常先查 systemctl status、/healthz 与 /api/version。bot 明确不做：不代写大段业务代码、不直接修改仓库代码、不查询或操作生产服务器与私有数据，也不替维护者做排期或合入承诺。反馈渠道：站内使用问题点问夹夹底部「遇到问题？报告给夹夹」或在群里 @夹夹；开源代码缺陷与建议到 GitHub Issues 按模板提交（注意脱敏）；安全漏洞走 SECURITY.md 私密通道。',
  },
  {
    id: 'community-guidance', title: '社区引导边界（问上手与贡献时）', paths: [],
    asks: ['能帮我改代码吗', '可以帮我写这个 PR 吗', '夹夹在社区里的定位是什么', '怎么用自己的 agent 开发 qqbot'],
    body: '夹夹（群内常称「副校长」）在社区里承担「知识检索与上手引导」角色，不充当替贡献者写代码的开发代理，以控制群公共 token 消耗。当群友或访客问到项目怎么上手、怎么改代码、怎么提 PR 时，先给出精简要点与仓库真实入口（README.md、AGENTS.md、CONTRIBUTING.md、.agents/skills/ 与对应 Issue），再引导对方在本地克隆仓库、使用自己的 coding agent（如 Claude Code、Cursor、Codex 等）阅读规范并完成开发、测试与提交，不代写大段实现代码，也不编造仓库里不存在的文件或命令。',
  },
];

/** The prompt block for 网页问夹夹. */
export function renderSiteHelp(): string {
  return [
    '【站点帮助：夹夹知识库网站自己的功能及开源项目上手/贡献引导，用户问到时只按这里答，并给站内路径或仓库真实入口；站点没有客服，不要建议「找客服」「联系站点客服」。不知道的功能不要编造，引导到「遇到问题？报告给夹夹」；问到改代码或参与开发时只做入口与流程引导，不代写大段代码】',
    ...SITE_ENTRIES.map(e => `- ${e.title}：${e.body}`),
  ].join('\n');
}

/** corpus/about-site.md, read by corpus_search in QQ group and private chats. Regenerate with `pnpm site-knowledge`. */
export function renderSiteDoc(): string {
  return [
    '# 站点帮助与社区上手指南（站内功能、项目上手、自托管与参与贡献）',
    '',
    '<!-- 由 src/site-knowledge.ts 生成，不要手改；改功能时改那里再运行 pnpm site-knowledge。 -->',
    '',
    '这是夹夹配套知识库站点与开源社区上手/贡献指南。用户问站内功能、绑定、次数、投稿，或问项目是什么、怎么上手、怎么自托管、怎么贡献时按下面答，并给站内路径或仓库真实入口；站点没有客服，开发类请求只做引导、不代写大段代码。',
    '',
    ...SITE_ENTRIES.flatMap(e => [`## ${e.title}`, '', `常见问法：${e.asks.join('、')}。`, '', e.body, '']),
  ].join('\n');
}

/** Questions about how the binding code is built, not how to use it: general technical questions, not site help. */
const TECHNICAL = /算法|设计|实现|原理|源码|代码|加密|哈希|hash|随机数|数据库|架构|碰撞|熵|安全性/i;

/** A question about the site itself or qqbot community onboarding/contributing (not general technical questions). */
export function isSiteHelpQuery(query: string): boolean {
  return /about-site|站点帮助/i.test(query)
    || /(?:网站|站内|站点|网页版?|问夹夹)/i.test(query) && /(?:怎么|如何|在哪|是什么|是啥|有什么功能|有哪些功能|功能|次数|登录|绑定|投稿)/.test(query)
    || (/绑\s*定?\s*(?:qq|扣扣|码)|(?:qq|扣扣).{0,6}绑定|绑定码/i.test(query) && !TECHNICAL.test(query))
    || /换\s*绑|(?:8|八)\s*位\s*(?:绑定)?码|(?:换|重新|解除).{0,3}绑定/.test(query)
    || /(?:每天|每日|今天).{0,6}(?:几次|多少次|次数)|次数.{0,6}(?:用完|不够|上限|重置)/.test(query)
    || /(?:怎么|如何|怎样).{0,4}(?:投稿|报告问题|反馈问题|订阅)|面经.{0,4}投稿|投稿.{0,4}面经/.test(query)
    // #1539：夹夹 MCP 的接入、key、额度、授权，问法里常常没有「网站」二字。只问「MCP 是什么」的多半是问协议本身（这是 Agent
    // 工程群），不算站内问题：要提到夹夹，或者问的是 key、额度、授权、怎么接。
    || /\bmcp\b/i.test(query) && /(?:夹夹|jiajia|\bkey\b|额度|次数|授权|吊销|(?:怎么|如何|怎样)\s*(?:接|连)|接入|连接)/i.test(query) && !TECHNICAL.test(query)
    // #1619：装 skill 也是站内的事。只问 skill 这个词、不提夹夹也不问怎么装，不算。
    || /\bskill\b/i.test(query) && /(?:夹夹|jiajia|(?:怎么|如何|怎样)\s*装)/i.test(query) && !TECHNICAL.test(query)
    // #1650：解读页是站内页。只提到「解读」不算，要连着解读页，并且在问谁能看或为什么没有追问。
    || /解读页/.test(query) && /(?:追问|登录|谁能看)/.test(query) && !TECHNICAL.test(query)
    || /(?:qqbot|夹夹|副校长|本项目|这个项目|开源仓库|这个仓库)/i.test(query) && /(?:是什么|是啥|能做什么|架构|上手|开发|本地|启动|自托管|部署|贡献|提\s*pr|issue|目录|命令|报错|改代码|写代码|生产数据|限频|成本|开源协议|定位)/i.test(query)
    || /(?:怎么|如何|怎样|想|可以|新手).{0,6}(?:参与贡献|贡献代码|贡献|认领\s*issue|提\s*issue|给(?:本项目|这个项目|qqbot|夹夹|仓库)?提\s*pr|本地启动|上手开发|预览网站|入手)/i.test(query)
    || /(?:自托管|deploy\/vps|qqbot-app|qqbot-connector|ci:hygiene|site-knowledge|light\s*harness|fork\s*pr|native-strict|issue\s*模板|pr\s*模板|contributing\.md|agents\.md)/i.test(query)
    || /(?:本地开发|项目|仓库).{0,6}(?:pnpm|目录结构|架构|上手|贡献|本地启动)/i.test(query)
    || /(?:报错先看哪|遇到报错.{0,4}(?:看哪|怎么查)|去哪里反馈|反馈\s*bug|哪些事.{0,4}不做|能帮我改代码|帮我写.{0,4}pr|查生产数据)/i.test(query);
}
