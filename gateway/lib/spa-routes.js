// 前端页面路由：Worker 对这些路径返回 index.html。
// 源站 src/dashboard/server.ts 另有一份，改这里时要同步（test/dashboard-http.ts 会检查）。
// 旧精华地址 /knowledge 和 /k/<id> 不在这里：Worker 把它们 301 走（worker/legacy-knowledge.js，#906）。
import { parseReportPath } from "./report-permalink.js";
export const SPA_ROUTES = ["/", "/index.html", "/admin", "/admin/", "/discussions", "/community", "/trends", "/reports", "/interviews", "/about", "/picks", "/ideas", "/ideas/", "/topics", "/entries", "/explore", "/search", "/login", "/account", "/account/bind", "/home", "/home/profile", "/updates", "/unsubscribe"];
const TOPIC_PAGE = /^\/topics\/[a-z0-9-]{1,40}(?:\/[a-z0-9-]{1,40})?$/;
// #794: one answer, /a/<id>-<slug> with the slug percent-encoded. gateway/worker/entry-page.js answers it.
const ENTRY_PAGE = /^\/a\/(?:[A-Za-z0-9._~-]|%[0-9A-Fa-f]{2}){1,1000}$/;
// #1208: the weekly picks list and one week (the Monday's date). gateway/worker/weekly-page.js answers both, and only
// while the public-weekly route group is on the Worker.
const WEEKLY_PAGE = /^\/weekly(?:\/\d{4}-\d{2}-\d{2})?$/;
// #734: a contributor page, /u/<chosen name> with the name percent-encoded.
const CONTRIBUTOR_PAGE = /^\/u\/(?:[A-Za-z0-9._~-]|%[0-9A-Fa-f]{2}){1,200}$/;
// One workspace conversation, /c/<threadId>. The thread is private: the shell carries nothing about it.
const THREAD_PAGE = /^\/c\/[A-Za-z0-9_-]{1,64}$/;

/** Exact shell routes, plus /topics/<slug>, /topics/<slug>/<sub>, /a/<id>-<slug>, /u/<name>, /c/<threadId> and /reports/<publicId>. */
export function isSpaDocument(pathname) {
  return SPA_ROUTES.includes(pathname) || TOPIC_PAGE.test(pathname) || ENTRY_PAGE.test(pathname) || WEEKLY_PAGE.test(pathname) || CONTRIBUTOR_PAGE.test(pathname) || THREAD_PAGE.test(pathname) || Boolean(parseReportPath(pathname));
}
