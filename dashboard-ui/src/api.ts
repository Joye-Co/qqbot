/** Dashboard API client. Status and media type are diagnosed before any parsing, so
 * gateway HTML pages, empty bodies and malformed JSON become short, safe messages.
 * Response bodies are never shown to users; a 4xx JSON `error` is shown only when it
 * exactly matches a reviewed static message the dashboard server is known to send. */
export type ApiErrorKind = 'network' | 'http' | 'format'
export class ApiError extends Error {
  readonly kind: ApiErrorKind
  readonly status: number
  constructor(kind: ApiErrorKind, status: number, message: string) { super(message); this.name = 'ApiError'; this.kind = kind; this.status = status }
}
export type ApiOptions<T> = { validate?: (value: unknown) => value is T; cache?: RequestCache }

const FORMAT_MESSAGE = '服务返回了无法识别的数据，请稍后重试'
// Exact static 4xx messages reviewed in src/dashboard (server.ts, auth.ts, public-projection.ts,
// public-service.ts). Anything else, and every 5xx, falls back to fixed status text.
const KNOWN_SERVER_MESSAGES = new Set([
  '未登录', '密码错误', '当前密码错误', '请求来源不合法', '请求格式不正确', '请求必须为 JSON', '密码至少 12 个字符', '密码过长',
  '请求过于频繁，请稍后重试', '公开接口只读', '公开内容尚未开放', '只读验收服务', '参数无效', '内容暂不可用', '面经不存在或已撤回',
  '问答查询参数无效', '报告查询参数无效', '无效报告', '审核参数不正确', '此记录不符合公开条件', '请先审核全部来源消息',
  '无效查询参数', '搜索最多 120 字', '日期格式错误', '日期范围错误', '分页参数超出范围', '来源标识无效',
  // Entry review and withdrawal requests (#228): src/entries/routes.ts, src/accounts/withdrawals.ts, workspace-routes.ts.
  '条目不存在', '没有待审核的更新', '还有来源问答未公开，先公开来源再发布条目', '条目还没有发布，不能精选', '条目内容不符合要求', '专题不存在', '专题没有这一步',
  '已发布的条目只能通过更新修改', '申请不存在或已处理', '已经申请过撤回', '没有找到你这条公开的提问', '绑定 QQ 的群友才能申请撤回',
  // Topic admin (#531): src/topics/admin.ts
  '话题参数不正确', '话题不存在',
  // Attribution (#734): src/accounts/attribution.ts, workspace-routes.ts, src/dashboard/attributions.ts
  '请填写显示名', '显示名需要 2–20 个字', '显示名只能包含文字、数字、空格和 _ . -', '显示名不能包含 QQ 号、手机号这类长数字', '这个显示名不能用',
  '显示名不能包含联系方式或隐私信息', '链接不能超过 200 个字符', '链接格式不对', '只能填 https 开头的链接', '链接里不能有邮箱或 QQ 号、手机号这类长数字',
  '这个显示名已经有人在用了', '绑定 QQ 的群友才能开启署名', '没有这位贡献者',
  // Default model (#960): gateway/worker/admin-models-route.js
  '只能从列表里选：一个主模型，加最多三个不重复的备用模型', '只能给列表里的群选列表里的模型',
  // Admin metrics (#1089): gateway/worker/admin-metrics-route.js. 503 stays on the fixed status text.
  '日期无效', '未知的 section', '区间过长',
  // #988: the same route, a model the group Worker cannot call or no answer from it
  '选的模型在这个环境调不了：群 Worker 缺它的凭据，见页面上的标注', '连不上群 Worker，确认不了哪些模型能调用，暂时不能保存',
  // Usage range (#1090): src/accounts/usage-stats.ts
  '时间范围不正确',
  // Knowledge gaps (#1202): gateway/worker/admin-knowledge-gaps-route.js
  '知识缺口参数无效', '找不到这条缺口',
  // Weekly picks release confirmation (#1208): gateway/worker/admin-weekly-publish-route.js
  '找不到这一周', '草稿刚刚更新过，请重新预览后再发布', '预览没通过脱敏，不能发布', '这一周现在没有公开，不用撤回',
  // Idea wall (#1283): gateway/worker/ideas-route.js, gateway/lib/idea-wall.js
  '找不到这条点子', '这条点子已经展示', '这条点子现在没有展示，不用撤回', '这条点子没通过检查，不能展示', '点子不能为空', '点子最多 200 个字', '昵称最多 20 个字', '不要写号码、联系方式和链接',
  // 我的画像 (#1157, #1167): gateway/worker/profile-route.js
  '每条 2 到 80 个字', '内容格式不对', '不要写号码', '不要写联系方式和链接', '不要写真实姓名', '不要写所在地', '不要写学校或公司的名字',
  '这条涉及不适合记下的内容（健康、政治、宗教、性取向、财务、家庭或对人的评价）', '找不到这条', '请先登录', '请求过于频繁，请稍后再试',
])
const LOGIN_RETRY = /^尝试过多，请 [1-9]\d{0,4} 秒后再试$/
const knownServerMessage = (value: unknown) => typeof value === 'string' && (KNOWN_SERVER_MESSAGES.has(value) || LOGIN_RETRY.test(value)) ? value : ''

function statusMessage(status: number) {
  if (status === 401) return '登录已失效，请重新登录'
  if (status === 403) return '没有权限访问此内容'
  if (status === 404) return '内容暂不可用'
  if (status === 408 || status === 504) return `服务响应超时（HTTP ${status}），请稍后重试`
  if (status === 429) return '请求过于频繁，请稍后重试'
  if (status >= 500) return `服务暂时不可用（HTTP ${status}），请稍后重试`
  return `请求未完成（HTTP ${status}），请稍后重试`
}

const isJson = (response: Response) => /^application\/(?:[\w.+-]+\+)?json\b/i.test(response.headers.get('content-type') ?? '')

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text()
  if (!text.trim()) throw new ApiError('format', response.status, FORMAT_MESSAGE)
  try { return JSON.parse(text) } catch { throw new ApiError('format', response.status, FORMAT_MESSAGE) }
}

/** Converts a received Response into data or a safe ApiError. Exported for tests. */
export async function parseResponse<T>(response: Response, options: ApiOptions<T> = {}): Promise<T> {
  if (!response.ok) {
    let server = ''
    if (response.status < 500 && isJson(response)) { try { server = knownServerMessage((await readJson(response) as { error?: unknown } | null)?.error) } catch { /* diagnose by status */ } }
    throw new ApiError('http', response.status, server || statusMessage(response.status))
  }
  if (response.status === 204) return undefined as T
  if (!isJson(response)) throw new ApiError('format', response.status, FORMAT_MESSAGE)
  const value = await readJson(response)
  if (options.validate && !options.validate(value)) throw new ApiError('format', response.status, FORMAT_MESSAGE)
  return value as T
}

/** Normalizes anything thrown by fetch/parse. Abort errors are rethrown by api() instead. */
export function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error
  return new ApiError('network', 0, '网络连接失败，请检查网络后重试')
}

/** Data that can safely stay on screen after this failure (same scope only).
 * Explicit auth, permission, not-found or bad-request answers must hide it. */
export const isTransient = (error: ApiError) => error.kind !== 'http' || error.status >= 500 || error.status === 408 || error.status === 429

/** Public requests carry no cookies, except on staging behind gateway basic auth where `credentials: 'omit'`
 * would strip the Authorization header and trigger 401; the staging shell injects this meta marker. */
const publicCredentials = (): RequestCredentials =>
  typeof document !== 'undefined' && document.querySelector<HTMLMetaElement>('meta[name="qqbot-public-credentials"]')?.content === 'same-origin' ? 'same-origin' : 'omit'

export async function api<T>(url: string, body?: unknown, signal?: AbortSignal, publicOnly = false, options: ApiOptions<T> = {}): Promise<T> {
  let response: Response
  try {
    response = await fetch(url, { credentials: publicOnly ? publicCredentials() : 'same-origin', signal, ...(options.cache ? { cache: options.cache } : {}), ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) })
  } catch (error) {
    if (signal?.aborted) throw error
    throw toApiError(error)
  }
  try { return await parseResponse(response, options) } catch (error) {
    if (signal?.aborted) throw error
    throw toApiError(error)
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
export const isObject = <T>(value: unknown): value is T => isRecord(value)
export const hasItems = <T>(value: unknown): value is T => isRecord(value) && Array.isArray(value.items)
export const isStatsShape = <T>(value: unknown): value is T => isRecord(value) && Array.isArray(value.dailyTrend) && ['totalUser', 'totalBot', 'activeSpeakers'].every(k => typeof value[k] === 'number')
