// Web account endpoints (/api/auth/*) answered by the Worker from D1 (#324). The endpoints are the same
// code the origin runs (src/accounts/auth-api.ts); only the transport and the storage differ.
//
// Off unless ACCOUNTS_AT_EDGE is "1"; on in staging and production since the cutover (2026-10-06). Only while
// the origin uses D1 too (dashboard.accounts.storage "d1"): with the
// origin on its local file, turning this on would split accounts between two stores.
//
// Bindings and variables:
//   DB                D1 database (wrangler.jsonc)
//   AUTH_LIMIT        optional rate limiter for POSTs per client IP (wrangler.jsonc)
//   ACCOUNT_SECRET    secret, at least 32 characters: the origin's accountSecret. Codes, counters and binding
//                     codes are keyed hashes, so it must be the same value or existing codes stop matching.
//   MAIL_PROVIDER     resend (default) | postmark
//   MAIL_FROM         sender, e.g. 夹夹 <login@mail.example.org>
//   MAIL_TOKEN        secret: the provider's API token
//   PUBLIC_SITE_URL   https://<site>/ for the login link in the mail; without it the mail carries the code only
//   ENVIRONMENT       "staging" marks the mail as a test (wrangler.jsonc, env.staging)
//   ADMIN_EMAILS      optional comma-separated emails. Unset or blank: isAdmin is false (#454, until #452)
import { accountFeatures } from "./account-features.js";
import { AUTH_PATHS, USER_COOKIE, authApi } from "../../src/accounts/auth-api.js";
import { LoginService } from "../../src/accounts/login.js";
import { BindingService } from "../../src/accounts/binding.js";
import { accountDb } from "../../src/accounts/account-db.js";
import { resolveViewer } from "../../src/accounts/viewer.js";
import { forcedViewerOf } from "../../src/accounts/forced-viewer.js";
import { buildLoginCodeMessage, buildLoginLink } from "../../src/accounts/login-message.js";
import { sendMail, validateProvider } from "../../src/accounts/mailer.js";
import { d1Sql } from "../../src/db/sql.js";
import { markActiveDay } from "../../src/accounts/usage-stats.js";
import { clientIp, siteUrl } from "./http.js";
import { revokeKeysOnUnbind } from "./mcp-keys.js";
import { revokeGrantsOnUnbind } from "./mcp-oauth.js";

const MAX_BODY = 64 * 1024;
const reply = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });

export { siteUrl };

/** The provider from MAIL_*, or undefined when it is not configured. The subscription mail (#1035) uses the same one. */
export function mailProvider(env) {
  const provider = env.MAIL_PROVIDER || "resend";
  try { return { provider, config: validateProvider(provider, { from: env.MAIL_FROM, token: env.MAIL_TOKEN }) }; }
  catch { return undefined; }
}

function mailer(env, fetchImpl) {
  const mail = mailProvider(env);
  if (!mail) return undefined;
  const { provider, config } = mail;
  const options = { staging: env.ENVIRONMENT === "staging", site: siteUrl(env.PUBLIC_SITE_URL) };
  return async (to, code, link) => (await sendMail(provider, config, buildLoginCodeMessage(to, code, link, options), fetchImpl)).accepted;
}

/** The origin's rule (src/dashboard/server.ts csrfOk): a browser's cross-site request is refused. */
function csrfOk(request, host) {
  const site = (request.headers.get("sec-fetch-site") || "").toLowerCase();
  if (site && site !== "same-origin" && site !== "none") return false;
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try { return new URL(origin).host === host; } catch { return false; }
}

function cookie(request, name) {
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

async function readJson(request) {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY) throw new Error("too large");
  const text = await request.text();
  if (text.length > MAX_BODY) throw new Error("too large");
  return JSON.parse(text);
}

/**
 * #796: each resolved session marks its account active for the day, after the response (waitUntil). INSERT OR IGNORE
 * with no cache here: the first request of the day writes the row, later ones change nothing. A failed write is
 * logged without the user id and dropped.
 */
function markingActive(login, sql, now, waitUntil) {
  if (!waitUntil) return login;
  const session = login.session.bind(login);
  login.session = async (token) => {
    const s = await session(token);
    if (s) waitUntil(markActiveDay(sql, s.userId, now()).catch((e) => console.error({ event: "account_day_failed", reason: String(e?.name || "Error") })));
    return s;
  };
  return login;
}

function services(env, secret, now, send, waitUntil) {
  const db = accountDb(d1Sql(env.DB));
  const login = markingActive(new LoginService(db, secret, send, undefined, now, undefined, (token) => buildLoginLink(token, siteUrl(env.PUBLIC_SITE_URL))), db.sql, now, waitUntil);
  // QQ is reachable only from the origin: no live membership lookup here; the recorded answer counts.
  // #1303: unbinding here also revokes the account's MCP keys and OAuth grants, in the same batch. Migration order
  // (0070 keys, then 0071 OAuth): a database without the OAuth tables still revokes the keys.
  const binder = new BindingService(db, secret, async () => { throw new Error("QQ membership is checked at the origin"); }, now,
    env.ENVIRONMENT === "staging" ? "staging" : "production", (userId, at) => [revokeKeysOnUnbind(db.sql, userId, at), revokeGrantsOnUnbind(db.sql, userId)]);
  return { db, login, binder };
}

/** The viewer behind the request's user cookie, as a Viewer for routes the Worker answers itself (#735). Undefined when not configured. */
export async function sessionViewer(request, env, deps = {}) {
  // #1296: an internal request /mcp built for a signed-in account carries its viewer; a client cannot forge this.
  const forced = forcedViewerOf(request);
  if (forced) return forced;
  const secret = env.ACCOUNT_SECRET || "";
  if (!env.DB || secret.length < 32) return undefined;
  const token = cookie(request, USER_COOKIE);
  if (!token) return { tier: "visitor" };
  const { db, login, binder } = services(env, secret, deps.now ?? Date.now, () => undefined, deps.waitUntil);
  return resolveViewer(await login.session(token), db, binder.inGroup);
}

/**
 * #1296: the viewer of an account id (an MCP key's owner): email, or member while the bound QQ is still in the group.
 * Undefined when the accounts are not configured here, or the account is gone or disabled.
 */
export async function userViewer(env, userId, deps = {}) {
  const secret = env.ACCOUNT_SECRET || "";
  if (!env.DB || secret.length < 32) return undefined;
  const { db, binder } = services(env, secret, deps.now ?? Date.now, () => undefined, undefined);
  const user = await db.sql.prepare("SELECT status FROM users WHERE id=?").bind(userId).first();
  if (user?.status !== "active") return undefined;
  return resolveViewer({ userId }, db, binder.inGroup);
}

/**
 * Answers an /api/auth/* request from D1, or returns undefined when the path is not one of them (the
 * caller then proxies as before). `deps` replaces the clock and fetch in tests; `deps.waitUntil` is the request
 * context's, for the account-day mark (#796).
 */
export async function handleAuth(request, env, deps = {}) {
  const url = new URL(request.url);
  if (!AUTH_PATHS.has(url.pathname)) return undefined;
  const host = url.hostname.toLowerCase();
  const allowed = String(env.ALLOWED_HOSTS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  // Same as the proxy: only the site's own hosts, never workers.dev or preview URLs.
  if (!allowed.includes(host)) return new Response("not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
  const secret = env.ACCOUNT_SECRET || "";
  if (!env.DB || secret.length < 32) return reply(503, { error: "邮箱登录暂不可用" });
  const ip = clientIp(request);
  // A cheap per-IP brake before any database work; the daily counters in D1 stay the real limit.
  if (request.method === "POST" && env.AUTH_LIMIT) {
    const { success } = await env.AUTH_LIMIT.limit({ key: ip });
    if (!success) return reply(429, { error: "请求过于频繁，请稍后再试" }, { "Retry-After": "60" });
  }
  const send = mailer(env, deps.fetch ?? fetch);
  const { login, binder } = services(env, secret, deps.now ?? Date.now, () => send, deps.waitUntil);
  const r = await authApi({
    method: request.method, pathname: url.pathname, token: cookie(request, USER_COOKIE), ip, secure: true,
    csrfOk: csrfOk(request, host), body: () => readJson(request),
  }, { login, binder, inGroup: binder.inGroup, adminEmails: typeof env.ADMIN_EMAILS === 'string' ? env.ADMIN_EMAILS : undefined, features: accountFeatures(env) });
  return reply(r.status, r.body, r.headers);
}
