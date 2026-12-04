import { SITE_BRAND } from '../brand/site-brand.ts'

/** Public architecture copy for the self-hosted VPS runtime. Counts are checked in architecture-page.test.ts. */

export const ARCHITECTURE_PATH = '/about/architecture' as const

/** Long-running Node services defined by deploy/vps/qqbot-{app,connector}@.service. */
export const NODE_PROCESS_NAMES = ['qqbot-app', 'qqbot-connector'] as const
export const SANDBOX_SERVICE_NAME = 'qqbot-sandboxd' as const
export const PRODUCTION_SERVICE_NAMES = [...NODE_PROCESS_NAMES, SANDBOX_SERVICE_NAME] as const

export type Tone = 'cream' | 'blue' | 'purple' | 'amber' | 'rose' | 'green'

export type HeroStat = { value: string; detail: string }

export type ArchitectureFacts = { nodeProcessCount: number; entryCount: number; aiBotCount: number }

/** Headline numbers for the hero; the counts come from the lists below, not from literals. */
export function heroStats(f: ArchitectureFacts): HeroStat[] {
  return [
    { value: '1 群 1 agent', detail: '群聊循环按群隔离，语料、审核与持久化状态落在 SQLite' },
    { value: String(f.nodeProcessCount), detail: '个 Node 24 进程：应用 / 网站与 QQ 接入中继' },
    { value: String(f.entryCount), detail: '个入口：QQ 群、访客、登录用户、后台' },
    { value: `1 + ${f.aiBotCount}`, detail: `1 个人类负责人 + ${f.aiBotCount} 个 AI bot 协作开发` },
  ]
}

export const CORE_IDEAS = [
  { tag: '价值', tone: 'purple', title: '来源即价值', body: '不比「能对话」，比「有出处」：每条答案都回到原始群聊，只列模型实际用到的来源，闲聊不贴。' },
  { tag: '架构', tone: 'blue', title: '数据自己掌握', body: 'qqbot-app 跑 agent、网站与定时任务，qqbot-connector 维护 QQ 长连接；SQLite WAL 与本地对象存储保存状态和文件。' },
  { tag: '演进', tone: 'amber', title: '自托管主路径', body: '生产主路径运行在 Linux VPS 的 Node 24 上，由 Caddy 提供 TLS 与反向代理，卡片渲染放进 gVisor 沙箱。' },
] as const

/** Layered map. `local` boxes are dashed: they live on the local QQ relay side. */
export type DiagramBox = { title: string; sub: string; local?: boolean; hot?: boolean }
export type DiagramLayer = { id: string; label: string; sub: string; tone: Tone; boxes: DiagramBox[]; link?: string; below?: string }

export const LAYERS: DiagramLayer[] = [
  {
    id: 'edge', label: '接入层', sub: '本地 QQ 接入端', tone: 'cream', link: '→', below: 'WebSocket',
    boxes: [
      { title: 'QQ', sub: '群消息 / 私聊绑定码', local: true },
      { title: 'NapCat', sub: 'QQ 协议端', local: true },
      { title: '轻转发程序', sub: '一条 WebSocket 连到 VPS', local: true },
    ],
  },
  {
    id: 'compute', label: '应用层', sub: '自托管 VPS · Node 24', tone: 'blue', link: '⇄',
    boxes: [
      { title: 'qqbot-connector', sub: 'QQ 接入、鉴权、去重与消息发送' },
      { title: 'qqbot-app', sub: 'agent 循环、网站 / API、定时任务与日报', hot: true },
    ],
  },
  {
    id: 'site', label: '网站路由', sub: SITE_BRAND.siteDomain, tone: 'purple', link: '→', below: '反向代理',
    boxes: [
      { title: '浏览器', sub: '访客 / 登录用户 / admin' },
      { title: 'Caddy', sub: 'TLS、压缩与反向代理到 127.0.0.1:4100' },
    ],
  },
  {
    id: 'store', label: '存储 / 隔离', sub: '本机数据目录', tone: 'amber',
    boxes: [
      { title: 'SQLite WAL', sub: 'qqbot.sqlite 与 router-state.sqlite：语料、审核、迁移' },
      { title: '本地对象存储', sub: 'dataDir/blobs：会话、媒体、群文件与日志' },
      { title: 'gVisor runsc', sub: 'qqbot-sandboxd：非 root、掉 capabilities、无网络渲染卡片' },
      { title: 'Langfuse', sub: '可选的回环观测与 OTLP 采集' },
    ],
  },
]

export const MESSAGE_FLOW_STEPS = [
  { title: '群友 @夹夹', hint: 'QQ 群里提问，可带图 / PDF' },
  { title: 'NapCat', hint: '本地收到 QQ 事件' },
  { title: '轻转发', hint: '经 WebSocket 推到 VPS' },
  { title: 'connector', hint: '鉴权、去重，转发给 qqbot-app' },
  { title: 'qqbot-app', hint: '检索 SQLite / 文件并调模型一轮' },
  { title: '原路返回', hint: 'qqbot-app → connector → 转发 → NapCat' },
] as const

export const MESSAGE_FLOW_NOTE = { lead: '白名单群由自托管 VPS 上的 agent 回答', rest: '，两个 Node 进程经内部 HTTP 鉴权连接。', strong: '私聊问答已下线', tail: '，私聊只收账号绑定码。' } as const

export type ServiceCard = { glyph: string; tone: Tone; names: readonly string[]; line: string; meta: string }

export const SERVICE_CARDS: ServiceCard[] = [
  { glyph: '接', tone: 'cream', names: ['qqbot-connector'], line: '维护 QQ WebSocket 接入，路由事件与发送消息', meta: 'Node 24 · router-state.sqlite · 内部 /act' },
  { glyph: '群', tone: 'blue', names: ['qqbot-app'], line: '按群跑 agent，提供网站 / API，并执行提炼、审核与日报任务', meta: 'Node 24 · qqbot.sqlite WAL · blobs · cron / workflow' },
  { glyph: '沙', tone: 'green', names: ['qqbot-sandboxd'], line: '通过 Unix socket 接收卡片渲染任务，在 gVisor 中隔离执行', meta: 'runsc · 非 root · 只读根文件系统 · 无网络' },
]

export const FLYWHEEL_STEPS = [
  { title: '存档', body: '群聊、文件、每轮回答写入 SQLite 与本地 blobs' },
  { title: '提炼', body: '应用内定时任务和 SQLite workflow 做知识、条目与日报提炼' },
  { title: '审核', body: '精选提名、待审修订，管理员在 /admin 把关' },
  { title: '分发', body: '网站答案 / 话题 / 面经，日报周报推回群' },
] as const

export const FLYWHEEL_LOOP = { before: '循环：用户点', strong1: '「有用 / 没用」', mid: '、再次 @ 提问 → 新的语料回到第 1 步 · 北极星：', strong2: '每周从知识库得到答案的独立用户数' } as const

export const ENTRY_CARDS = [
  { tag: 'QQ 群', tone: 'blue', title: '@夹夹', body: '答问、读图 / MD / PDF、搜 30 天群聊、群文件检索回发、面经投稿、活动报名、日报周报' },
  { tag: '访客', tone: 'amber', title: '网站浏览', body: '一次搜索查答案、讨论、精华、面经；固定链接；免登录点「有用」；一次免费问夹夹' },
  { tag: '登录用户', tone: 'purple', title: '工作台', body: '问夹夹（可联网、附来源）、多对话串、绑定 QQ、贡献者署名与等级' },
  { tag: '管理员', tone: 'rose', title: '/admin', body: '全局或按群切换模型、话题目录、草稿与待审修订' },
] as const

export const IDENTITY_FLOW = [
  { title: '访客', note: '' },
  { title: '邮箱账号', note: '验证码登录' },
  { title: '群友', note: '网站发码 · QQ 私聊回传' },
] as const

export const IDENTITY_END = '已退群'

export const PIPELINE_STEPS = [
  { title: 'Issue', note: '已排期才做' },
  { title: 'PR + CI', note: '4 项必需检查' },
  { title: 'Forge', note: '审代码' },
  { title: 'Scout', note: '双宽度验界面' },
  { title: 'Tata', note: '整理确认卡' },
  { title: 'Joye', note: '合并', end: true },
] as const

export const RELEASE_ENVS = [
  { title: 'main', note: '合并即自动部署 staging', tone: 'amber' },
  { title: 'staging', note: '发送保护：只发测试群', tone: 'amber' },
  { title: 'production', note: '只快进 main，Joye 攒批发版', tone: 'dark' },
] as const

export const BOT_ROLES = [
  { glyph: 'J', tone: 'dark', name: 'Joye', role: '人类负责人', does: '拍板 · 部署 · 密钥' },
  { glyph: 'T', tone: 'purple', name: 'Tata', role: '产品', does: '确认卡' },
  { glyph: 'F', tone: 'blue', name: 'Forge', role: '开发', does: '审代码和测试' },
  { glyph: 'S', tone: 'amber', name: 'Scout', role: 'QA', does: 'staging 验界面' },
  { glyph: 'W', tone: 'rose', name: 'Watch', role: '运维', does: '告警' },
  { glyph: 'L', tone: 'green', name: 'Ledger', role: '数据', does: '指标' },
] as const

/** Everyone in BOT_ROLES except the human owner. */
export const AI_BOT_COUNT = BOT_ROLES.length - 1

export const TAKEAWAYS = [
  { title: '每群一个 agent 循环', body: '按群隔离内存实例，语料、审核与持久化状态仍写入 SQLite' },
  { title: '接入层与 agent 解耦', body: '协议端 → 轻转发 → connector → app，换平台只改接入' },
  { title: '先用好检索，再谈向量', body: '不自建向量检索，相关才引用，来源可回溯' },
  { title: '定时任务留在应用内', body: 'CronScheduler 与 SQLite workflow 完成提炼、日报和清理' },
  { title: 'staging 加发送保护', body: '共用一个机器人号，但 staging 只能发测试群' },
  { title: '本地模拟后端', body: '合成数据 + 切身份 + 注错误，无需密钥就能开发' },
  { title: '旧链接永远可用', body: '改版保旧路径，固定链接 + 自动跳转' },
  { title: '只盯一个北极星', body: '每周得到答案的独立用户，不看群人数和条数' },
] as const

export const SECTIONS = [
  { id: 'ideas', no: '01', title: '三个核心思路', note: '先想清楚这三件事，再写代码。' },
  { id: 'overview', no: '02', title: '整体架构', note: '四层：接入 → VPS 应用 → 网站路由 → 存储与隔离。虚线框是本地接入端。' },
  { id: 'message', no: '03', title: '一条 @夹夹 消息怎么走', note: '完整的一轮对话，回答按原路返回。' },
  { id: 'workers', no: '04', title: '服务怎么分工', note: '两个 Node 24 进程加一个 gVisor 沙箱服务；systemd 负责常驻与重启。' },
  { id: 'flywheel', no: '05', title: '内容飞轮', note: 'bot 不只是回答，还在后台把群聊沉淀成知识库。' },
  { id: 'entry', no: '06', title: '入口与身份', note: '同一个知识库，四个入口；身份逐级解锁能力。' },
  { id: 'pipeline', no: '07', title: '开发与发布流水线', note: '人只做拍板，日常开发、测试、运维交给 AI bot。' },
  { id: 'takeaways', no: '08', title: '做自己的 bot，可以直接抄', note: `从夹夹的实现里提炼出的 ${TAKEAWAYS.length} 条做法。` },
] as const
