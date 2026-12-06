// Dashboard route groups (#335, #1742). Production-migrated groups always run in the Worker;
// only feature/canary groups in FEATURE_GROUPS remain switchable via EDGE_ROUTES / ROUTE_*.
// Web agent paths stay out of this table (#326 registers its own module).
// Durable Objects do not store these rows.

const FEATURE_GROUPS = new Set([
  "public-discussions",
  "public-weekly",
  "admin-weekly-picks",
  "admin-weekly-publish",
]);

export const ROUTE_GROUPS = [
  {
    id: "public-entries",
    env: "ROUTE_PUBLIC_ENTRIES",
    paths: ["/api/public/entries", "/api/public/topics", "/api/public/entry-stats"],
  },
  {
    id: "public-projection",
    env: "ROUTE_PUBLIC_PROJECTION",
    paths: ["/api/public/meta", "/api/public/messages", "/api/public/stats", "/api/public/knowledge", "/api/public/conversations", "/api/public/reports", "/api/public/topic-feed"],
  },
  {
    id: "public-discussions",
    env: "ROUTE_PUBLIC_DISCUSSIONS",
    paths: ["/api/public/discussions", "/api/discussions"],
    pattern: /^\/api\/discussions\/[0-9a-f-]{36}\/replies$/,
    requires: ["public-projection"],
  },
  // #1208: the weekly picks page's one read. The table is in D1 and the origin has no such route (it answers 404), so this
  // is also the switch for the /weekly pages: off, they are 404 and not in the sitemap. Staging lists it; production does not.
  {
    id: "public-weekly",
    env: "ROUTE_PUBLIC_WEEKLY",
    paths: ["/api/public/weekly-picks"],
  },
  // #1283: the idea wall's one read (idea_wall, 0080; D1 only, the origin has no such route). Off, /api/public/ideas stays on the origin (404) and the page shows an empty wall.
  {
    id: "public-ideas",
    env: "ROUTE_PUBLIC_IDEAS",
    paths: ["/api/public/ideas"],
  },
  {
    id: "public-forms",
    env: "ROUTE_PUBLIC_FORMS",
    paths: ["/api/public/interviews"],
  },
  // #857: the search page's one request, built from the three groups above. Any of them on the origin keeps it there too.
  {
    id: "public-search",
    env: "ROUTE_PUBLIC_SEARCH",
    paths: ["/api/public/search"],
    requires: ["public-entries", "public-projection", "public-forms"],
  },
  {
    id: "admin-entries",
    env: "ROUTE_ADMIN_ENTRIES",
    paths: ["/api/entries", "/api/entries/edit", "/api/entries/distill", "/api/entries/picks", "/api/entries/picks/nominate", "/api/entries/review"],
  },
  {
    id: "admin-content",
    env: "ROUTE_ADMIN_CONTENT",
    paths: ["/api/public-review", "/api/knowledge", "/api/knowledge/run", "/api/messages", "/api/stats", "/api/meta", "/api/conversations", "/api/reports", "/api/reports/unpublish", "/api/automation"],
  },
  {
    // #735: topic catalog reads and writes on the 0026 tables. Off until the topic copy has run.
    id: "admin-topics",
    env: "ROUTE_ADMIN_TOPICS",
    paths: ["/api/topics", "/api/topics/items"],
  },
  {
    // #735: "我的问答", updates, seen and withdrawal requests. Members' QQ questions come from R2.
    id: "workspace",
    env: "ROUTE_WORKSPACE",
    paths: ["/api/workspace/questions", "/api/workspace/updates", "/api/workspace/seen", "/api/workspace/withdraw"],
  },
  {
    id: "admin-session",
    env: "ROUTE_ADMIN_SESSION",
    paths: ["/api/login", "/api/logout", "/api/me", "/api/change-password"],
  },
  // An admin there is a D1 admin session, and the bytes are on SUPPORT_BUCKET.
  {
    id: "support",
    env: "ROUTE_SUPPORT",
    paths: ["/api/support/reports"],
    pattern: /^\/api\/support\/attachments\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\/link)?$/,
    requires: ["admin-session"],
  },
  // #859: the trend page's counts. Only D1 sessions are admins here, so the login group must be answered here too.
  {
    id: "admin-usage",
    env: "ROUTE_ADMIN_USAGE",
    paths: ["/api/usage-stats"],
    requires: ["admin-session"],
  },
  // #1087 and #1089: one read-only metrics path. Sections: registry (qa, group, model, health) plus content and ops.
  {
    id: "admin-metrics",
    env: "ROUTE_ADMIN_METRICS",
    paths: ["/api/admin/metrics"],
    requires: ["admin-session"],
  },
  // #1541: /api/admin/mcp-usage (the MCP card) shares this group and gate; it reads mcp_usage_daily (0069).
  // #1092: the nightly site snapshot. Only D1 admin sessions are known here. This group reads the table; it does not
  // call out for a live summary.
  {
    id: "admin-analytics",
    env: "ROUTE_ADMIN_ANALYTICS",
    paths: ["/api/admin/analytics-snapshot", "/api/admin/mcp-usage"],
    requires: ["admin-session"],
  },
  // #1202: the knowledge-gap pool tab. D1 only; it reads knowledge_gap_weekly (0057) and writes knowledge_gap_status (0064).
  {
    id: "admin-knowledge-gaps",
    env: "ROUTE_ADMIN_KNOWLEDGE_GAPS",
    paths: ["/api/admin/knowledge-gaps"],
    requires: ["admin-session"],
  },
  // #1207: the weekly picks draft. Staging only: the handler answers 404 anywhere else.
  {
    id: "admin-weekly-picks",
    env: "ROUTE_ADMIN_WEEKLY_PICKS",
    paths: ["/api/admin/weekly-picks"],
    requires: ["admin-session"],
  },
  // #1208: the weekly picks release confirmation (list, preview, publish, withdraw). D1 only: weekly_picks (0060, #1210); it only changes its status.
  // Needs public-weekly too, so the preview is the same code path as the public page. Listed in the staging EDGE_ROUTES only; the handler answers 404 anywhere else.
  {
    id: "admin-weekly-publish",
    env: "ROUTE_ADMIN_WEEKLY_PUBLISH",
    paths: ["/api/admin/weekly-publish"],
    requires: ["admin-session", "public-weekly"],
  },
  // #1283: the idea wall's review list, create, publish and withdraw. D1 only (idea_wall, 0080).
  {
    id: "admin-ideas",
    env: "ROUTE_ADMIN_IDEAS",
    paths: ["/api/admin/ideas"],
    requires: ["admin-session"],
  },
  // #858: the contributor page and the workspace's attribution and level settings. The page is built from the D1
  // projection and entries, and a setting changes what those groups show, so both must be answered here too.
  {
    id: "contributors",
    env: "ROUTE_CONTRIBUTORS",
    paths: ["/api/public/contributors", "/api/workspace/attribution", "/api/workspace/level"],
    requires: ["public-entries", "public-projection"],
  },
  // #960: the default model page. The setting is in D1 and only D1 admin sessions are known here, so the login group
  // must be answered here too. The origin has no such route.
  {
    id: "admin-models",
    env: "ROUTE_ADMIN_MODELS",
    paths: ["/api/model-settings"],
    requires: ["admin-session"],
  },
  // #1035: the account's own mail switches and the unsubscribe link in the mail. The switches and deliveries are in D1
  // and the mail is sent by this Worker's cron, so there is nothing on the origin to fall back to (it answers 404).
  {
    id: "mail",
    env: "ROUTE_MAIL",
    paths: ["/api/workspace/mail", "/api/mail/unsubscribe"],
  },
  // #1333: the digest page of a link the bot read (/digest/<key>) and the signed-in member's search over them. The digests are in D1
  // (0072) and written by the group Worker, so there is nothing on the origin to fall back to. Needs ACCOUNTS_AT_EDGE=1.
  {
    id: "link-digests",
    env: "ROUTE_LINK_DIGESTS",
    paths: ["/api/workspace/link-digests"],
    pattern: /^\/digest\/[0-9a-f]{24}$/,
  },
  // #1296: the account's own MCP keys (create, list, revoke). The keys are in D1 (0070) and only this Worker reads them, so there is
  // nothing on the origin to fall back to (it answers 404). Needs the accounts here (ACCOUNTS_AT_EDGE=1), like the workspace.
  {
    id: "mcp-keys",
    env: "ROUTE_MCP_KEYS",
    paths: ["/api/workspace/mcp-keys"],
  },
  // #1157: the owner's member profile (view, edit, delete one fact). The facts are in D1 and only this Worker writes the
  // owner's side, so there is nothing on the origin to fall back to (it answers 404). Also needs MEMBER_PROFILES=on.
  {
    id: "profiles",
    env: "ROUTE_PROFILES",
    paths: ["/api/workspace/profile"],
  },
  // #1157: the per-group profile switch. Only D1 admin sessions are known here, so the login group must be answered here too.
  {
    id: "admin-profiles",
    env: "ROUTE_ADMIN_PROFILES",
    paths: ["/api/admin/profile-groups"],
    requires: ["admin-session"],
  },
  // Withdrawing unpublishes from the D1 projection, so the admin content group must be answered here too.
  {
    id: "withdrawals",
    env: "ROUTE_WITHDRAWALS",
    paths: ["/api/withdrawals"],
    requires: ["admin-session", "admin-content"],
  },
];

const BY_PATH = new Map(ROUTE_GROUPS.flatMap((group) => group.paths.map((path) => [path, group])));

export function groupFor(pathname) {
  return BY_PATH.get(pathname) ?? ROUTE_GROUPS.find((group) => group.pattern?.test(pathname));
}

/**
 * Production-migrated groups always return "worker". Feature/canary groups in FEATURE_GROUPS
 * require explicit opt-in via ROUTE_* = "worker" or EDGE_ROUTES, and stay "origin" (disabled) otherwise.
 */
export function routeMode(env, groupId) {
  const group = ROUTE_GROUPS.find((item) => item.id === groupId);
  if (!group) return "origin";
  if (group.requires?.some((id) => routeMode(env, id) !== "worker")) return "origin";
  if (!FEATURE_GROUPS.has(group.id)) return "worker";
  const override = env?.[group.env];
  if (override === "origin" || override === "worker") return override;
  const selected = String(env?.EDGE_ROUTES || "").split(",").map((part) => part.trim()).filter(Boolean);
  return selected.includes(group.id) ? "worker" : "origin";
}

export function routeModeForPath(env, pathname) {
  const group = groupFor(pathname);
  return group ? routeMode(env, group.id) : "origin";
}

const PUBLIC_WINDOW_MS = 60_000;
const PUBLIC_MAX = 120;
const PUBLIC_CAP = 5_000;
const publicHits = new Map();

/** Public GETs, per X-Real-IP. Stale windows are dropped; the table is not cleared. */
export function allowPublicRead(ip, now = Date.now()) {
  let row = publicHits.get(ip);
  if (!row || now - row.start >= PUBLIC_WINDOW_MS) {
    if (publicHits.size >= PUBLIC_CAP) {
      for (const [key, old] of publicHits) if (now - old.start >= PUBLIC_WINDOW_MS) publicHits.delete(key);
    }
    if (!publicHits.has(ip) && publicHits.size >= PUBLIC_CAP) return false;
    row = { start: now, count: 0 };
    publicHits.set(ip, row);
  }
  row.count += 1;
  return row.count <= PUBLIC_MAX;
}

/** Tests only. */
export function clearPublicReads() {
  publicHits.clear();
}
