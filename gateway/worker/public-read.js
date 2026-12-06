// #1186：MCP 读公开内容的唯一入口。以「没登录的访客」身份构造一个新的内部 GET，交给网站自己的路由
// （dispatchEdgeRoute；路由组不在 Worker 上时回源），不直接查表（#1186「沿用 #958」）。
// 契约：MCP 和网页走同一份读取代码；服务端读内容时不带调用者的 cookie 和身份头。原昵称只在请求带着群友 cookie 时才显示，这里从不复制调用者的请求头，所以拿到的就是访客看到的样子。
// dispatch 和 proxy 由 index.js 注入，避免 mcp → index 的循环引用。
import { limitPublicSearch } from "./search-limit.js";
import { forceViewer } from "../../src/accounts/forced-viewer.js";

// 只放行 MCP 工具要读的公开接口。贡献者、工作台、后台的路径不在这里。
const PATHS = new Set([
  "/api/public/meta",
  "/api/public/search",
  "/api/public/entries",
  "/api/public/topics",
  "/api/public/conversations",
  "/api/public/reports",
  "/api/public/interviews",
]);

// 防住异常大的响应拖垮 isolate。详情工具按契约一次返回全文、不截断（「决定：详情工具一次返回全文」），
// 这个上限只拦异常；上线前在 staging 量正文最大长度。
export const MAX_READ_BYTES = 4 * 1024 * 1024;

// #1296：登录账号才能读的本人接口。只放「我的问答」，并且只在带着账号身份时放行；它按身份取数据，请求里没有任何 id 可改。
const ACCOUNT_PATHS = new Set(["/api/workspace/questions"]);

export class PublicReadError extends Error {
  constructor(reason, status) {
    super(`public read failed: ${reason}`);
    this.name = "PublicReadError";
    this.reason = reason;
    this.status = status;
  }
}

/**
 * publicReader({ origin, env, clientIp, signal, dispatch, proxy, account }) → read(pathWithQuery) → { status, body }
 * account 是 mcp-account.js 的已登录账号（#1296）；不传就是纯访客读取。
 * body 是解析后的 JSON；状态码原样给出，由工具层决定是 not_found、site_closed 还是 unavailable。
 * clientIp 是调用者的 IP，MCP 的读取和网页访问按同一个 IP 计数：
 *   - 公开接口的每分钟次数在 dispatchEdgeRoute 里计，内部读取同样经过；
 *   - 搜索的每分钟 30 次（SEARCH_LIMIT，#684）在 index.js 的 /api 分支里计，内部读取不经过那里，所以在这里补上：
 *     每一次带搜索词的读取各计一次（/api/public/search，以及带 q 的分组续页和带话题时直接读的分组）。
 */
export function publicReader({ origin, env, clientIp, signal, dispatch, account }) {
  return async (pathWithQuery) => {
    const target = new URL(pathWithQuery, origin);
    const own = !!account && ACCOUNT_PATHS.has(target.pathname);
    if (target.origin !== origin || !(PATHS.has(target.pathname) || own) || target.hash) throw new PublicReadError("path not allowed");
    const headers = { accept: "application/json", "x-real-ip": clientIp || "unknown" };
    if (target.pathname === "/api/public/search" || target.searchParams.has("q")) {
      // 用网站自己的限流函数和同一个键：构造一个只用于计数的搜索请求。
      const limited = await limitPublicSearch(new Request(new URL("/api/public/search", origin), { headers }), env);
      if (limited) return { status: limited.status, body: await readJson(limited) };
    }
    const internal = new Request(target, { method: "GET", signal, headers });
    // #1296：只有已验证的群友读公开接口时带身份，范围和网页上群友看到的是同一份读取代码的结果；其余账号和以前的访客一样。
    // 「我的问答」按账号身份取。身份挂在这个请求对象上，不进请求头。
    if (own || account?.tier === "member") forceViewer(internal, account.viewer);
    const res = (await dispatch(internal, env)) ?? Response.json({ error: "not found" }, { status: 404 });
    return { status: res.status, body: await readJson(res) };
  };
}

async function readJson(res) {
  const reader = res.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder();
  let raw = "";
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_READ_BYTES) {
      await reader.cancel();
      throw new PublicReadError("response too large", res.status);
    }
    raw += decoder.decode(value, { stream: true });
  }
  raw += decoder.decode();
  if (!raw.trim()) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new PublicReadError("response is not JSON", res.status);
  }
}
