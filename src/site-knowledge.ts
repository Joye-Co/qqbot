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
    body: '在 /login 输入邮箱，点邮件里的链接，或输入邮件里的 6 位验证码（10 分钟内有效，没收到看垃圾邮件）。登录后有每日提问次数、工作台（/home）和账号设置（/account）。游客不登录也能浏览内容，并有少量免费的问夹夹次数。',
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
    body: '/home 是工作台（我的问答等），/home/profile 是个人资料，/account 是账号设置（含绑定状态）。给 Cursor、Claude Code 这类 agent 工具用的 MCP key 也在这里生成，同一页写明 MCP 每天和每分钟的次数上限、今天已用多少；问夹夹(ask)还会占网页每天的提问次数。/u/<名字> 是贡献者公开页。',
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
    body: '首页打开就是问夹夹的输入框。其他页面在顶部点「问夹夹」，打开后直接提问，回答会带站内出处链接。搜索结果和回答末尾的来源里，同一句问题只出现一条更完整的；问题很短、标题分不清时，会附上日期和回答开头。搜已经整理好的答案：每个页面顶部都有「搜索」按钮（首页在手机和电脑上都有），点开后输入关键词，也可以直接打开 /search。登录用户每天有固定次数（见每日提问次数）。同一句在一分钟内再问，会先提示刚刚已经回答过，可以回到上一条回答，也可以仍然发送。QQ 上则是在已开通的群里 @夹夹提问。',
  },
  {
    id: 'browse', title: '站内内容导航', paths: ['/', '/entries', '/discussions', '/topics', '/picks', '/reports', '/weekly', '/trends', '/about'],
    asks: ['站内有哪些功能', '网站有什么', '话题页是什么', '答案页是什么', '周报在哪', '面经在哪'],
    body: '/entries 是整理好的答案，/discussions 是原始讨论，/topics 是按话题归类的页面（/topics?filter=picks 是推荐），/interviews 是公开面经，/reports 是夹夹周报列表。单期周报的地址是 /reports/weekly-开始日-结束日，单期日报是 /reports/daily-日期；旧的 /reports?id= 会跳到这个地址。/weekly 是每周精选，/trends 是讨论趋势，/about 介绍夹夹和本站（含隐私说明）。',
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
];

/** The prompt block for 网页问夹夹. */
export function renderSiteHelp(): string {
  return [
    '【站点帮助：夹夹知识库网站自己的功能，用户问到时只按这里答，并给站内路径；站点没有客服，不要建议「找客服」「联系站点客服」。不知道的功能不要编造，引导到「遇到问题？报告给夹夹」】',
    ...SITE_ENTRIES.map(e => `- ${e.title}：${e.body}`),
  ].join('\n');
}

/** corpus/about-site.md, read by corpus_search in QQ group and private chats. Regenerate with `pnpm site-knowledge`. */
export function renderSiteDoc(): string {
  return [
    '# 站点帮助：夹夹网站有哪些功能、怎么用（绑定 QQ、每日次数、投稿、话题页、问夹夹）',
    '',
    '<!-- 由 src/site-knowledge.ts 生成，不要手改；改功能时改那里再运行 pnpm site-knowledge。 -->',
    '',
    '这是夹夹配套知识库站点的功能说明。用户问站内功能、绑定、次数、投稿时按下面答，并给站内路径；站点没有客服。',
    '',
    ...SITE_ENTRIES.flatMap(e => [`## ${e.title}`, '', `常见问法：${e.asks.join('、')}。`, '', e.body, '']),
  ].join('\n');
}

/** Questions about how the binding code is built, not how to use it: general technical questions, not site help. */
const TECHNICAL = /算法|设计|实现|原理|源码|代码|加密|哈希|hash|随机数|数据库|架构|碰撞|熵|安全性/i;

/** A question about the site itself (not the QQ bot's usage, not general technical questions). */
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
    || /解读页/.test(query) && /(?:追问|登录|谁能看)/.test(query) && !TECHNICAL.test(query);
}
