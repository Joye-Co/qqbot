// Request helpers with no TypeScript imports. index.js can load these under plain `node --test`.

export const json = (status, body, extra = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
});

export function clientIp(request) {
  return request.headers.get("x-real-ip") || "unknown";
}

export function csrfOk(request) {
  const site = (request.headers.get("sec-fetch-site") || "").toLowerCase();
  if (site && site !== "same-origin" && site !== "none") return false;
  const origin = request.headers.get("origin");
  if (!origin) return true;
  // 页面的 Referrer-Policy 是 no-referrer 时，浏览器的表单 POST 发 Origin: null；此时只认 Sec-Fetch-Site: same-origin。
  if (origin === "null") return site === "same-origin";
  try { return new URL(origin).host === new URL(request.url).host; } catch { return false; }
}

export async function readJson(request, limit = 64 * 1024) {
  const text = await request.text();
  if (text.length > limit) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}

export function cookie(request, name) {
  const raw = request.headers.get("cookie") || "";
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return "";
}

/** A bare https origin, or undefined. */
export function siteUrl(raw) {
  try {
    const u = new URL(String(raw ?? ""));
    return u.protocol === "https:" && u.pathname === "/" && !u.search && !u.hash && !u.username && !u.password ? u.href : undefined;
  } catch { return undefined; }
}
