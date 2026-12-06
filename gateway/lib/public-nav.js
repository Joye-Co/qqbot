// 公开页服务端输出共用的站内导航（#1446，总 issue #1363）。纯 HTML 字符串，不带脚本。
// 不跑 JS 的访问者（agent、爬虫、链接预览）靠它从 /updates 走到别的公开页。
// 同一份清单对所有 UA 相同；只列公开页，不列 /admin、/account 等需要登录的路径。
export const PUBLIC_NAV_LINKS = [
  { href: "/", label: "首页" },
  { href: "/entries", label: "精选答案" },
  { href: "/discussions", label: "讨论" },
  { href: "/topics", label: "话题" },
  { href: "/picks", label: "每周精选" },
  { href: "/interviews", label: "面经" },
  { href: "/trends", label: "趋势" },
  { href: "/about", label: "关于夹夹" },
  { href: "/updates", label: "更新公告" },
];

/** `<nav>` with one link per public page; `current` (a path) is marked with aria-current and not linked to itself. */
export function publicNavHtml(current = "") {
  const items = PUBLIC_NAV_LINKS.map(({ href, label }) =>
    href === current
      ? `<li style="display:inline-block;margin:0 .9rem .3rem 0"><span aria-current="page">${label}</span></li>`
      : `<li style="display:inline-block;margin:0 .9rem .3rem 0"><a href="${href}">${label}</a></li>`,
  ).join("");
  return `<nav aria-label="站内导航" style="margin:1.5rem 0;font-size:.95rem"><ul style="list-style:none;padding:0;margin:0">${items}</ul></nav>`;
}
