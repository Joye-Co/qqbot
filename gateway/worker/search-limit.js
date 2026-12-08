// 搜索页一次搜索是一个 GET /api/public/search（#684）。
// 限流绑定每次调用加一，所以必须在回源之前对这一个请求计数，不能等四个分类请求到了源站再各计一次。
// 没有 SEARCH_LIMIT 时放行，源站仍按同样的每分钟 30 次执行。
export async function limitPublicSearch(request, env) {
  const url = new URL(request.url);
  if (request.method !== "GET" || url.pathname !== "/api/public/search" || !env.SEARCH_LIMIT) return undefined;
  const ip = request.headers.get("x-real-ip") || "unknown";
  const { success } = await env.SEARCH_LIMIT.limit({ key: ip });
  if (success) return undefined;
  return Response.json(
    { error: "请求过于频繁，请稍后重试" },
    { status: 429, headers: { "Retry-After": "60", "cache-control": "no-store" } },
  );
}
