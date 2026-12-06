// Password login for the dashboard (#335, #105). The hash is in D1 kv_state (namespace 'admin_password', key 'default'),
// written by change-password here (#735); while there is no row it is env.DASHBOARD_PASSWORD_HASH. This module never
// writes that secret. Deleting the row goes back to it.
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { loginRetryAfterSec, recordLoginFailure, recordLoginSuccess } from "../../src/dashboard/login-limit.js";
import { getKvJson, kvUpsertSql } from "../../src/db/kv-state.js";
import { clientIp, cookie, csrfOk, json, readJson, runBatch, sqlOf } from "./d1-batch.js";
import { ADMIN_COOKIE, SESSION_MAX_AGE, passwordVia, sessionExpiry, tokenHash } from "./admin-auth.js";

/** Same stored format as src/dashboard/auth.ts verifyPassword. Not imported: that module reads the filesystem. */
export function verifyPassword(password, stored) {
  if (!stored || typeof password !== "string") return false;
  const parts = stored.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, hashHex] = parts;
  if (!/^[0-9a-f]+$/i.test(hashHex) || hashHex.length % 2 !== 0) return false;
  const expected = Buffer.from(hashHex, "hex");
  if (expected.length === 0) return false;
  const actual = scryptSync(password, salt, expected.length);
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

/** Same format and cost as src/dashboard/auth.ts hashPassword. */
export function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  return `scrypt:${salt}:${scryptSync(password, salt, 64).toString("hex")}`;
}

/** Same rule as src/dashboard/auth.ts passwordPolicyError. */
export function passwordPolicyError(password) {
  if (typeof password !== "string" || password.length < 12) return "密码至少 12 个字符";
  if (password.length > 200) return "密码过长";
  return null;
}

/** The D1 row, else the secret. A database without 0088 reads as no row, so login keeps working. */
export async function currentPasswordHash(sql, env) {
  try {
    const row = await getKvJson(sql, "admin_password", "default");
    if (row?.hash) return row.hash;
  } catch (error) {
    console.error({ event: "admin_password_read_failed", reason: String(error?.name || "Error") });
  }
  return env.DASHBOARD_PASSWORD_HASH || "";
}

function dashCookie(token, maxAge) {
  return `${ADMIN_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}; Secure`;
}

async function brake(request, env) {
  if (request.method !== "POST" || !env.AUTH_LIMIT) return undefined;
  const { success } = await env.AUTH_LIMIT.limit({ key: clientIp(request) });
  if (!success) return json(429, { ok: false, error: "请求过于频繁，请稍后再试" }, { "Retry-After": "60" });
  return undefined;
}

export async function handleAdminSession(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const limited = await brake(request, env);
  if (limited) return limited;
  if (path === "/api/login") return login(request, env);
  if (path === "/api/logout") return logout(request, env);
  if (path === "/api/me") return me(request, env);
  if (path === "/api/change-password") return changePassword(request, env);
  return json(404, { error: "not found" });
}

async function login(request, env) {
  if (request.method !== "POST") return json(405, { ok: false, error: "method not allowed" });
  if (!csrfOk(request)) return json(403, { ok: false, error: "请求来源不合法" });
  const ip = clientIp(request);
  const wait = loginRetryAfterSec(ip);
  if (wait > 0) return json(429, { ok: false, error: `尝试过多，请 ${wait} 秒后再试` }, { "Retry-After": String(wait) });
  const sql = sqlOf(env);
  if (!sql) return json(503, { ok: false, error: "登录还没打开", code: "EDGE_SECRET" });
  const hash = await currentPasswordHash(sql, env);
  if (!hash) return json(503, { ok: false, error: "登录还没打开", code: "EDGE_SECRET" });
  const body = await readJson(request);
  if (!body || typeof body !== "object") return json(400, { ok: false, error: "请求格式不正确" });
  if (!verifyPassword(String(body.password ?? ""), hash)) {
    recordLoginFailure(ip);
    return json(401, { ok: false, error: "密码错误" });
  }
  recordLoginSuccess(ip);
  const token = randomBytes(32).toString("hex");
  await sql.prepare("INSERT INTO admin_sessions(token_hash, expires_at) VALUES (?, ?)").bind(tokenHash(token), sessionExpiry()).run();
  return json(200, { ok: true }, { "Set-Cookie": dashCookie(token, SESSION_MAX_AGE) });
}

async function logout(request, env) {
  if (request.method !== "POST") return json(405, { error: "method not allowed" });
  if (!csrfOk(request)) return json(403, { error: "请求来源不合法" });
  const sql = sqlOf(env);
  const token = cookie(request, ADMIN_COOKIE);
  if (sql && token) await sql.prepare("DELETE FROM admin_sessions WHERE token_hash = ?").bind(tokenHash(token)).run();
  return json(200, { ok: true }, { "Set-Cookie": dashCookie("", 0) });
}

async function me(request, env) {
  if (request.method !== "GET" && request.method !== "HEAD") return json(405, { error: "method not allowed" });
  const via = await passwordVia(request, env);
  if (request.method === "HEAD") return new Response(null, { status: via ? 200 : 401, headers: { "cache-control": "no-store" } });
  return json(via ? 200 : 401, via ? { authed: true, via } : { authed: false });
}

async function changePassword(request, env) {
  if (request.method !== "POST") return json(405, { ok: false, error: "method not allowed" });
  if (!csrfOk(request)) return json(403, { ok: false, error: "请求来源不合法" });
  const via = await passwordVia(request, env);
  if (!via) return json(401, { ok: false, error: "未登录" });
  const ip = clientIp(request);
  const wait = loginRetryAfterSec(ip);
  if (wait > 0) return json(429, { ok: false, error: `尝试过多，请 ${wait} 秒后再试` }, { "Retry-After": String(wait) });
  const sql = sqlOf(env);
  if (!sql) return json(503, { ok: false, error: "改密码还没打开", code: "EDGE_SECRET" });
  const body = await readJson(request);
  if (!body || typeof body !== "object") return json(400, { ok: false, error: "请求格式不正确" });
  const stored = await currentPasswordHash(sql, env);
  if (!stored) return json(503, { ok: false, error: "改密码还没打开", code: "EDGE_SECRET" });
  if (!verifyPassword(String(body.currentPassword ?? ""), stored)) {
    recordLoginFailure(ip);
    return json(401, { ok: false, error: "当前密码错误" });
  }
  const next = String(body.newPassword ?? "");
  const policy = passwordPolicyError(next);
  if (policy) return json(400, { ok: false, error: policy });
  // Same as the origin: every other session ends, and this browser gets a fresh one. One batch, so a
  // failure leaves the old password and the old sessions in place.
  const token = randomBytes(32).toString("hex");
  const at = new Date().toISOString();
  try {
    await runBatch(env.DB, [
      kvUpsertSql("admin_password", "default", JSON.stringify({ hash: hashPassword(next), updated_at: at }), at),
      { sql: "DELETE FROM admin_sessions" },
      { sql: "INSERT INTO admin_sessions(token_hash, expires_at) VALUES (?, ?)", params: [tokenHash(token), sessionExpiry()] },
    ]);
  } catch (error) {
    console.error({ event: "admin_password_write_failed", reason: String(error?.name || "Error") });
    return json(503, { ok: false, error: "改密码还没打开", code: "EDGE_PASSWORD_TABLE" });
  }
  return json(200, { ok: true }, { "Set-Cookie": dashCookie(token, SESSION_MAX_AGE) });
}
