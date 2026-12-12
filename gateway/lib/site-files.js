// Fixed-name static files next to index.html (#276): site icons, the share card and the login mail's
// mascot (#304). Link-preview crawlers and mail clients need stable absolute URLs, so these are not
// content-hashed. Must match
// SITE_IMAGES in dashboard-ui/site-images.ts (a test compares them).
export const SITE_FILES = ["favicon.ico", "favicon.svg", "apple-touch-icon.png", "og.png", "mail-mascot.png"];

// 正式站开放收录（#515），AI 爬虫和搜索引擎一视同仁，不单独屏蔽。
// /api/public/ 放行只为让会执行脚本的爬虫渲染列表页；接口响应都带 X-Robots-Tag: noindex，不会被当成页面收录。
// 后台、账号、登录、个人首页和站内搜索结果不收录。staging 不用这份，见 worker/index.js 的 STAGING_ROBOTS。
export const ROBOTS = "User-agent: *\nAllow: /api/public/\nDisallow: /api/\nDisallow: /admin\nDisallow: /account\nDisallow: /login\nDisallow: /home\nDisallow: /c/\nDisallow: /search\n";
