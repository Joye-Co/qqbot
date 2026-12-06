// #1297: OAuth for /mcp end to end on a synthetic D1 built from the migrations. Discovery metadata, dynamic client
// registration, authorization code + PKCE, token refresh with rotation, the account's list of authorized clients and
// revocation, and that an OAuth token and a different account resolve to separate accounts. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { mkTmp } from "./tmp-dir.ts";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const root = mkTmp("qq-mcp-oauth-");
process.env.QQBOT_CONFIG_DIR = path.join(root, "config");
process.env.QQBOT_DASHBOARD_DATA_DIR = path.join(root, "dashboard");
fs.mkdirSync(process.env.QQBOT_CONFIG_DIR, { recursive: true });

const { fakeD1 } = await import("./fake-d1.js");
const { ACCOUNT_ENV, addAccount } = await import("./mcp-account-fixture.js");
const { handleOAuth, purgeOAuth, ACCESS_TTL, resolveAccessToken } = await import("../gateway/worker/mcp-oauth.js");
const { handleMcpClients } = await import("../gateway/worker/mcp-clients-route.js");
const { handleMcp } = await import("../gateway/worker/mcp.js");
const worker = (await import("../gateway/worker/index.js")).default;

const HOST = "mcp.example";
const MODERN = "2026-07-28";
const CALLBACK = "https://client.example/callback";
const b64 = (buf: Buffer) => buf.toString("base64url");

function database() {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys=ON");
  for (const file of fs.readdirSync("gateway/migrations").filter((name) => name.endsWith(".sql")).sort()) {
    raw.exec(fs.readFileSync(path.join("gateway/migrations", file), "utf8"));
  }
  // Both accounts exist and are active: /mcp resolves the token's user to a viewer, as it does for a key.
  raw.prepare("INSERT INTO users(id, email, created_at, status) VALUES ('u-one', 'one@example.org', '2026-10-01T00:00:00.000Z', 'active')").run();
  raw.prepare("INSERT INTO users(id, email, created_at, status) VALUES ('u-two', 'two@example.org', '2026-10-01T00:00:00.000Z', 'active')").run();
  return raw;
}
const envOf = (raw: DatabaseSync, over: Record<string, unknown> = {}) => ({ DB: fakeD1(raw), ALLOWED_HOSTS: HOST, MCP_ENABLED: "1", MCP_TRIAL_VERSIONS: MODERN, ...ACCOUNT_ENV, ...over });
const count = (raw: DatabaseSync, table: string) => (raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

type Viewer = { tier: string; userId?: string } | undefined;
const session = (viewer: Viewer) => async () => viewer;
const SIGNED_IN = { tier: "email", userId: "u-one" };
const OTHER = { tier: "email", userId: "u-two" };

const pkce = () => {
  const verifier = b64(crypto.randomBytes(32));
  return { verifier, challenge: b64(crypto.createHash("sha256").update(verifier).digest()) };
};

async function register(env: object, body: unknown = { client_name: "合成客户端", redirect_uris: [CALLBACK] }) {
  return handleOAuth(new Request(`https://${HOST}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), env, {});
}

function authorizeParams(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  return new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: "S256",
    state: "st-1", resource: `https://${HOST}/mcp`, scope: "mcp", ...extra,
  });
}

/** Runs the whole grant for `viewer`; returns the tokens. */
async function connect(env: object, viewer: Viewer, name = "合成客户端", extra: Record<string, string> = {}) {
  const client = (await (await register(env, { client_name: name, redirect_uris: [CALLBACK] })).json()).client_id as string;
  const { verifier, challenge } = pkce();
  const params = authorizeParams(client, challenge, extra);
  const page = await handleOAuth(new Request(`https://${HOST}/oauth/authorize?${params}`), env, { session: session(viewer) });
  assert.equal(page.status, 200);
  const approve = await handleOAuth(new Request(`https://${HOST}/oauth/authorize`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...Object.fromEntries(params), decision: "allow" }),
  }), env, { session: session(viewer) });
  assert.equal(approve.status, 200);
  const link = /url=([^"]+)"/.exec(await approve.text())![1].replaceAll("&amp;", "&");
  const back = new URL(link);
  assert.equal(back.origin + back.pathname, CALLBACK);
  assert.equal(back.searchParams.get("state"), "st-1");
  const code = back.searchParams.get("code")!;
  const tokens = await exchange(env, { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: client, code_verifier: verifier });
  return { client, verifier, code, tokens };
}

const exchange = (env: object, form: Record<string, string>) => handleOAuth(new Request(`https://${HOST}/oauth/token`, {
  method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form),
}), env, {});

async function listTools(env: object, bearer?: string) {
  return worker.fetch(new Request(`https://${HOST}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": MODERN, "mcp-method": "tools/list",
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": MODERN } } }),
  }), env, { waitUntil() {} });
}

test("discovery: a 401 points at the protected resource metadata, which points at the authorization server", async () => {
  const raw = database();
  const env = envOf(raw);
  const denied = await listTools(env);
  assert.equal(denied.status, 401);
  const header = denied.headers.get("www-authenticate")!;
  const url = /resource_metadata="([^"]+)"/.exec(header)![1];
  assert.equal(url, `https://${HOST}/.well-known/oauth-protected-resource/mcp`);

  for (const p of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
    const res = await worker.fetch(new Request(`https://${HOST}${p}`), env, { waitUntil() {} });
    assert.equal(res.status, 200, p);
    assert.deepEqual(await res.json(), {
      resource: `https://${HOST}/mcp`, authorization_servers: [`https://${HOST}`], bearer_methods_supported: ["header"], scopes_supported: ["mcp"], resource_name: "夹夹",
    });
  }
  const meta = await (await worker.fetch(new Request(`https://${HOST}/.well-known/oauth-authorization-server`), env, { waitUntil() {} })).json();
  assert.equal(meta.issuer, `https://${HOST}`);
  assert.deepEqual(meta.code_challenge_methods_supported, ["S256"], "PKCE S256 only");
  assert.deepEqual(meta.token_endpoint_auth_methods_supported, ["none"]);
  for (const key of ["authorization_endpoint", "token_endpoint", "registration_endpoint", "revocation_endpoint"]) assert.ok(meta[key].startsWith(`https://${HOST}/`), key);
  assert.ok(meta.grant_types_supported.includes("refresh_token"));
  // offline_access is advertised: we always issue refresh tokens, and ChatGPT only asks for them when it is listed.
  assert.deepEqual(meta.scopes_supported, ["mcp", "offline_access"]);
  // #1582: Client ID Metadata Documents (Claude's default "published identity"), next to dynamic registration.
  assert.equal(meta.client_id_metadata_document_supported, true);
  assert.equal(meta.registration_endpoint, `https://${HOST}/oauth/register`);
  // Off or on another host: not there at all.
  assert.equal((await worker.fetch(new Request(`https://${HOST}/.well-known/oauth-authorization-server`), envOf(raw, { MCP_ENABLED: "0" }), { waitUntil() {} })).status, 404);
  assert.equal((await worker.fetch(new Request(`https://other.example/oauth/token`, { method: "POST" }), env, { waitUntil() {} })).status, 404);
  assert.equal((await worker.fetch(new Request(`https://${HOST}/oauth/nope`), env, { waitUntil() {} })).status, 404);
});

test("dynamic registration: public clients with https (or loopback) redirects only", async () => {
  const raw = database();
  const env = envOf(raw);
  const ok = await register(env);
  assert.equal(ok.status, 201);
  const body = await ok.json();
  assert.match(body.client_id, /^jjc_/);
  assert.equal(body.token_endpoint_auth_method, "none");
  assert.equal(body.client_secret, undefined, "no secret is issued");
  assert.equal((await register(env, { redirect_uris: ["http://localhost:8123/cb"] })).status, 201, "loopback http is allowed");
  for (const bad of [
    { redirect_uris: [] }, { redirect_uris: ["http://client.example/cb"] }, { redirect_uris: ["javascript:alert(1)"] },
    { redirect_uris: ["https://client.example/cb#frag"] }, { redirect_uris: ["https://u:p@client.example/cb"] },
    { redirect_uris: [CALLBACK], token_endpoint_auth_method: "client_secret_basic" }, [], { redirect_uris: Array(6).fill(CALLBACK) },
  ]) {
    const res = await register(env, bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
  const rows = raw.prepare("SELECT client_name FROM mcp_oauth_clients ORDER BY client_name").all().map((r) => r.client_name);
  assert.deepEqual(rows, ["合成客户端", "未命名客户端"]);
  const limited = await register(envOf(raw, { AUTH_LIMIT: { limit: async () => ({ success: false }) } }));
  assert.equal(limited.status, 429);
});

test("the full flow: login → consent → code → token → /mcp works as that account; refresh rotates; revoking cuts it off", async () => {
  const raw = database();
  const env = envOf(raw);
  const { client, tokens } = await connect(env, SIGNED_IN);
  assert.equal(tokens.status, 200);
  assert.equal(tokens.headers.get("cache-control"), "no-store");
  const t = await tokens.json();
  assert.equal(t.token_type, "Bearer");
  assert.equal(t.expires_in, ACCESS_TTL);
  assert.match(t.access_token, /^jjo_/);
  // #1659：解析访问令牌时带上已落库的 client_name，用量归类用，不另查一次。
  assert.equal((await resolveAccessToken(env, t.access_token))?.clientName, "合成客户端");

  // Tokens are stored hashed: the database never holds the token itself.
  const dump = JSON.stringify(raw.prepare("SELECT * FROM mcp_oauth_tokens").all());
  assert.ok(!dump.includes(t.access_token) && !dump.includes(t.refresh_token));

  const listed = await listTools(env, t.access_token);
  assert.equal(listed.status, 200);
  const tools = (await listed.json()).result.tools.map((tool: { name: string }) => tool.name);
  assert.ok(tools.includes("search"));

  // Refresh rotates: the old refresh token is dead once used, and the new access token works.
  const refreshed = await exchange(env, { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: client });
  assert.equal(refreshed.status, 200);
  const r = await refreshed.json();
  assert.notEqual(r.refresh_token, t.refresh_token);
  assert.equal((await exchange(env, { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: client })).status, 400, "a used refresh token is gone");
  assert.equal((await listTools(env, r.access_token)).status, 200);

  // The account sees the client and revokes it; the tokens stop working at once.
  const list = await handleMcpClients(new Request(`https://${HOST}/api/account/mcp-clients`), env, { session: session(SIGNED_IN) });
  const items = (await list.json()).items;
  assert.equal(items.length, 1);
  assert.deepEqual(Object.keys(items[0]).sort(), ["createdAt", "host", "id", "name"], "no token, redirect path, user id or client id in the list");
  assert.equal(items[0].name, "合成客户端");
  const gone = await handleMcpClients(new Request(`https://${HOST}/api/account/mcp-clients/${items[0].id}`, { method: "DELETE" }), env, { session: session(SIGNED_IN) });
  assert.equal(gone.status, 200);
  assert.equal((await listTools(env, r.access_token)).status, 401, "the access token is revoked");
  assert.equal((await exchange(env, { grant_type: "refresh_token", refresh_token: r.refresh_token, client_id: client })).status, 400, "so is the refresh token");
  assert.equal(count(raw, "mcp_oauth_tokens"), 0);
});

test("unknown scopes are ignored, not refused: the grant is always mcp, with a refresh token", async () => {
  // ChatGPT asks for offline_access, other clients add openid/profile; refusing them made the whole connection fail.
  for (const scope of ["mcp offline_access", "offline_access", "openid profile email", "admin", ""]) {
    const raw = database();
    const env = envOf(raw);
    const { tokens } = await connect(env, SIGNED_IN, "合成客户端", { scope });
    assert.equal(tokens.status, 200, scope);
    const t = await tokens.json();
    assert.equal(t.scope, "mcp", `granted scope for "${scope}"`);
    assert.ok(t.refresh_token, `refresh token for "${scope}"`);
    assert.equal((await listTools(env, t.access_token)).status, 200, scope);
  }
});

test("authorization: PKCE, redirect_uri, client and resource are enforced; the code works once", async () => {
  const raw = database();
  const env = envOf(raw);
  const client = (await (await register(env)).json()).client_id as string;
  const { challenge } = pkce();
  const get = (params: URLSearchParams, viewer: Viewer = SIGNED_IN) => handleOAuth(new Request(`https://${HOST}/oauth/authorize?${params}`), env, { session: session(viewer) });

  // A bad client or redirect never redirects (no open redirect): an error page.
  for (const params of [authorizeParams("jjc_unknown", challenge), authorizeParams(client, challenge, { redirect_uri: "https://evil.example/cb" })]) {
    const res = await get(params);
    assert.equal(res.status, 400);
    assert.equal(res.headers.get("location"), null);
  }
  // Other mistakes go back to the registered redirect with an error.
  for (const [extra, error] of [
    [{ code_challenge_method: "plain" }, "invalid_request"], [{ code_challenge: "short" }, "invalid_request"],
    [{ response_type: "token" }, "unsupported_response_type"], [{ resource: "https://other.example/mcp" }, "invalid_target"],
  ] as [Record<string, string>, string][]) {
    const res = await get(authorizeParams(client, challenge, extra));
    assert.equal(res.status, 302, JSON.stringify(extra));
    const back = new URL(res.headers.get("location")!);
    assert.equal(back.origin + back.pathname, CALLBACK);
    assert.equal(back.searchParams.get("error"), error);
    assert.equal(back.searchParams.get("state"), "st-1");
  }

  // Not signed in: a login page that comes back here afterwards; nothing is granted.
  const loggedOut = await get(authorizeParams(client, challenge), { tier: "visitor" });
  assert.equal(loggedOut.status, 401);
  const html = await loggedOut.text();
  assert.match(html, /href="\/login\?next=%2Foauth%2Fauthorize%3F/);
  assert.equal(count(raw, "mcp_oauth_grants"), 0);
  // A cross-site POST cannot approve on the user's behalf.
  const cross = await handleOAuth(new Request(`https://${HOST}/oauth/authorize`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "cross-site" },
    body: new URLSearchParams({ ...Object.fromEntries(authorizeParams(client, challenge)), decision: "allow" }),
  }), env, { session: session(SIGNED_IN) });
  assert.equal(cross.status, 403);
  assert.equal(count(raw, "mcp_oauth_grants"), 0);
  // Denying grants nothing.
  const deny = await handleOAuth(new Request(`https://${HOST}/oauth/authorize`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...Object.fromEntries(authorizeParams(client, challenge)), decision: "deny" }),
  }), env, { session: session(SIGNED_IN) });
  assert.match(await deny.text(), /error=access_denied/);
  assert.equal(count(raw, "mcp_oauth_grants"), 0);

  // The consent page escapes the client's self-chosen name.
  const evil = (await (await register(env, { client_name: `<script>alert(1)</script>`, redirect_uris: [CALLBACK] })).json()).client_id as string;
  const consent = await (await get(authorizeParams(evil, challenge))).text();
  assert.ok(!consent.includes("<script>alert"));
  assert.match(consent, /&lt;script&gt;/);

  // #1528: the consent copy states what the grant really does, and no longer claims it can't change anything.
  const honest = await (await get(authorizeParams(client, challenge))).text();
  for (const point of ["对话记录", "提问次数", "吊销", "「我的问答」", "MCP 额度"]) assert.ok(honest.includes(point), `consent page mentions ${point}`);
  assert.ok(!honest.includes("不能改任何东西"));
  // 「我的问答」是所有登录账号都能读的（my_questions），不能写成只有群友才有。
  assert.ok(honest.indexOf("「我的问答」") < honest.indexOf("已验证的群友"), "我的问答 is not in the member-only clause");
  assert.ok(honest.includes("已授权的应用"));
  assert.match(honest, /name="decision" value="allow"/);
  assert.match(honest, /name="decision" value="deny"/);
  assert.ok(!/\d+ ?次/.test(honest.replace(/<[^>]+>/g, "")), "no hand-written quota numbers in the copy");

  // Token exchange: wrong verifier, wrong redirect, wrong client, replay.
  // A different name is a different client (identical registrations are deliberately merged, #1557).
  const other = (await (await register(env, { client_name: "另一个客户端", redirect_uris: [CALLBACK] })).json()).client_id as string;
  const flow = await connect(env, SIGNED_IN);
  assert.equal(flow.tokens.status, 200);
  assert.equal((await exchange(env, { grant_type: "authorization_code", code: flow.code, redirect_uri: CALLBACK, client_id: flow.client, code_verifier: flow.verifier })).status, 400, "the code is single use");
  for (const [tweak, why] of [
    [{ code_verifier: pkce().verifier }, "wrong verifier"], [{ redirect_uri: "https://client.example/other" }, "wrong redirect"], [{ client_id: other }, "wrong client"], [{ code_verifier: "short" }, "short verifier"],
  ] as [Record<string, string>, string][]) {
    const fresh = await newCode(env, SIGNED_IN);
    const res = await exchange(env, { grant_type: "authorization_code", code: fresh.code, redirect_uri: CALLBACK, client_id: fresh.client, code_verifier: fresh.verifier, ...tweak });
    assert.equal(res.status, 400, why);
    assert.equal((await res.json()).error, "invalid_grant", why);
    assert.equal((await exchange(env, { grant_type: "authorization_code", code: fresh.code, redirect_uri: CALLBACK, client_id: fresh.client, code_verifier: fresh.verifier })).status, 400, `${why}: the code is spent even on a failed attempt`);
  }
  assert.equal((await exchange(env, { grant_type: "password" })).status, 400);
  const wrongType = await handleOAuth(new Request(`https://${HOST}/oauth/token`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), env, {});
  assert.equal(wrongType.status, 400);
});

async function newCode(env: object, viewer: Viewer) {
  const client = (await (await register(env)).json()).client_id as string;
  const { verifier, challenge } = pkce();
  const params = authorizeParams(client, challenge);
  const approve = await handleOAuth(new Request(`https://${HOST}/oauth/authorize`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...Object.fromEntries(params), decision: "allow" }),
  }), env, { session: session(viewer) });
  const code = new URL(/url=([^"]+)"/.exec(await approve.text())![1].replaceAll("&amp;", "&")).searchParams.get("code")!;
  return { client, verifier, code };
}

test("an expired code or access token is refused; the cron drops expired rows and idle clients", async () => {
  const raw = database();
  const env = envOf(raw);
  const { tokens } = await connect(env, SIGNED_IN);
  const t = await tokens.json();
  raw.prepare("UPDATE mcp_oauth_tokens SET expires_at = 1 WHERE kind = 'access'").run();
  assert.equal((await listTools(env, t.access_token)).status, 401, "expired access token");
  const expiredCode = await newCode(env, SIGNED_IN);
  raw.prepare("UPDATE mcp_oauth_codes SET expires_at = 1").run();
  assert.equal((await exchange(env, { grant_type: "authorization_code", code: expiredCode.code, redirect_uri: CALLBACK, client_id: expiredCode.client, code_verifier: expiredCode.verifier })).status, 400);

  await register(env); // never authorized
  raw.prepare("UPDATE mcp_oauth_clients SET created_at = 1 WHERE client_id NOT IN (SELECT client_id FROM mcp_oauth_grants)").run();
  await newCode(env, SIGNED_IN);
  raw.prepare("UPDATE mcp_oauth_codes SET expires_at = 1").run();
  await purgeOAuth(env);
  assert.equal(count(raw, "mcp_oauth_codes"), 0);
  assert.equal(count(raw, "mcp_oauth_tokens"), 1, "only the live refresh token is left");
  assert.equal((raw.prepare("SELECT COUNT(*) AS n FROM mcp_oauth_clients WHERE created_at = 1").get() as { n: number }).n, 0);
  assert.ok(count(raw, "mcp_oauth_clients") >= 1, "clients with a grant stay");
});

test("an account only ever sees and revokes its own authorizations", async () => {
  const raw = database();
  const env = envOf(raw);
  const mine = await connect(env, SIGNED_IN, "我的客户端");
  const theirs = await connect(env, OTHER, "别人的客户端");
  const ids = (viewer: Viewer) => handleMcpClients(new Request(`https://${HOST}/api/account/mcp-clients`), env, { session: session(viewer) }).then((r) => r.json());
  assert.deepEqual((await ids(SIGNED_IN)).items.map((i: { name: string }) => i.name), ["我的客户端"]);
  const otherId = (await ids(OTHER)).items[0].id as string;

  const attempt = await handleMcpClients(new Request(`https://${HOST}/api/account/mcp-clients/${otherId}`, { method: "DELETE" }), env, { session: session(SIGNED_IN) });
  assert.equal(attempt.status, 404, "someone else's grant looks like it does not exist");
  assert.equal(count(raw, "mcp_oauth_grants"), 2);
  assert.equal((await listTools(env, (await theirs.tokens.json()).access_token)).status, 200);

  // Signed out, wrong method, cross-site and malformed ids.
  assert.equal((await handleMcpClients(new Request(`https://${HOST}/api/account/mcp-clients`), env, { session: session({ tier: "visitor" }) })).status, 401);
  assert.equal((await handleMcpClients(new Request(`https://${HOST}/api/account/mcp-clients`), env, { session: session(undefined) })).status, 503);
  assert.equal((await handleMcpClients(new Request(`https://${HOST}/api/account/mcp-clients`, { method: "POST" }), env, { session: session(SIGNED_IN) })).status, 405);
  assert.equal((await handleMcpClients(new Request(`https://${HOST}/api/account/mcp-clients/x`, { method: "DELETE" }), env, { session: session(SIGNED_IN) })).status, 404);
  const myId = (await ids(SIGNED_IN)).items[0].id as string;
  const cross = await handleMcpClients(new Request(`https://${HOST}/api/account/mcp-clients/${myId}`, { method: "DELETE", headers: { "sec-fetch-site": "cross-site" } }), env, { session: session(SIGNED_IN) });
  assert.equal(cross.status, 403);
  assert.equal(count(raw, "mcp_oauth_grants"), 2);
  void mine;
});

test("the token holder can revoke through /oauth/revoke; the whole grant goes", async () => {
  const raw = database();
  const env = envOf(raw);
  const { tokens } = await connect(env, SIGNED_IN);
  const t = await tokens.json();
  const res = await handleOAuth(new Request(`https://${HOST}/oauth/revoke`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: t.refresh_token }),
  }), env, {});
  assert.equal(res.status, 200);
  assert.equal((await listTools(env, t.access_token)).status, 401);
  assert.equal(count(raw, "mcp_oauth_grants"), 0);
  // Revoking an unknown token is not an error (RFC 7009).
  const again = await handleOAuth(new Request(`https://${HOST}/oauth/revoke`, { method: "POST", body: new URLSearchParams({ token: "jjo_nope" }) }), env, {});
  assert.equal(again.status, 200);
});

test("OAuth and a key of the same account resolve to the same account: same tier, same quota client, same tools", async () => {
  const raw = database();
  raw.prepare("DELETE FROM users WHERE id = 'u-one'").run();
  const one = addAccount(raw, { id: "u-one", letter: "a" });
  const env = envOf(raw);
  const { tokens } = await connect(env, SIGNED_IN);
  const t = await tokens.json();
  const { authenticate } = await import("../gateway/worker/mcp-account.js");
  const { accountClient } = await import("../gateway/worker/mcp-quota.js");
  const req = (bearer: string) => new Request(`https://${HOST}/mcp`, { method: "POST", headers: { authorization: `Bearer ${bearer}` } });
  const viaOAuth = (await authenticate(req(t.access_token), env)).account;
  const viaKey = (await authenticate(req(one.key), env)).account;
  assert.equal(viaOAuth.via, "oauth");
  assert.equal(viaKey.via, "key");
  assert.equal(viaOAuth.userId, viaKey.userId);
  assert.equal(viaOAuth.tier, viaKey.tier);
  assert.equal(await accountClient(env, viaOAuth.userId), await accountClient(env, viaKey.userId), "one quota for both ways in");
  const names = async (bearer: string) => ((await (await listTools(env, bearer)).json()).result.tools as { name: string }[]).map((tool) => tool.name);
  assert.deepEqual(await names(t.access_token), await names(one.key));
  // A disabled account's token stops working, like its key.
  raw.prepare("UPDATE users SET status = 'disabled' WHERE id = 'u-one'").run();
  assert.equal((await listTools(env, t.access_token)).status, 401);
  assert.equal((await listTools(env, one.key)).status, 401);
});

test("a browser form POST under no-referrer sends Origin: null: same-origin is let through, cross-site is not", async () => {
  const raw = database();
  const env = envOf(raw);
  const client = (await (await register(env)).json()).client_id as string;
  const { challenge } = pkce();
  const post = (headers: Record<string, string>, decision = "allow") => handleOAuth(new Request(`https://${HOST}/oauth/authorize`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: "null", ...headers },
    body: new URLSearchParams({ ...Object.fromEntries(authorizeParams(client, challenge)), decision }),
  }), env, { session: session(SIGNED_IN) });
  assert.equal((await post({ "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await post({})).status, 403, "Origin: null with no Sec-Fetch-Site proves nothing");
  assert.equal(count(raw, "mcp_oauth_grants"), 0);
  const allowed = await post({ "sec-fetch-site": "same-origin" });
  assert.equal(allowed.status, 200);
  assert.match(await allowed.text(), /code=/);
  assert.equal(count(raw, "mcp_oauth_grants"), 1);
  const denied = await post({ "sec-fetch-site": "same-origin" }, "deny");
  assert.equal(denied.status, 200);
  assert.match(await denied.text(), /error=access_denied/);
  const page = await handleOAuth(new Request(`https://${HOST}/oauth/authorize?${authorizeParams(client, challenge)}`), env, { session: session(SIGNED_IN) });
  assert.match(await page.text(), /<meta name="referrer" content="same-origin">/);
});

test("deleting an account cascades to its grants, codes, and tokens via FK (#1774)", async () => {
  const raw = database();
  const env = envOf(raw);
  await connect(env, SIGNED_IN);
  await newCode(env, SIGNED_IN);
  await connect(env, OTHER, "别人的客户端");
  assert.equal(count(raw, "mcp_oauth_grants"), 2);
  assert.equal(count(raw, "mcp_oauth_codes"), 1);
  raw.prepare("DELETE FROM users WHERE id = 'u-one'").run();
  // Cascade happens immediately on DELETE FROM users, before purgeOAuth runs.
  assert.equal(count(raw, "mcp_oauth_grants"), 1);
  assert.equal(count(raw, "mcp_oauth_codes"), 0);
  assert.equal(count(raw, "mcp_oauth_tokens"), 2, "only the other account's access and refresh tokens are left");
  assert.equal((raw.prepare("SELECT user_id FROM mcp_oauth_grants").get() as { user_id: string }).user_id, "u-two");
  await purgeOAuth(env);
  assert.equal(count(raw, "mcp_oauth_grants"), 1);
  assert.equal(count(raw, "mcp_oauth_tokens"), 2);
});

test("#1774: migration 0098 rebuilds mcp_oauth_grants with users FK under PRAGMA foreign_keys = ON without wiping active tokens", () => {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON");
  const files = fs.readdirSync("gateway/migrations").filter((name) => name.endsWith(".sql")).sort();
  for (const file of files.filter((f) => f < "0098")) {
    raw.exec(fs.readFileSync(path.join("gateway/migrations", file), "utf8"));
  }
  // Seed two active accounts, two clients, active grants/tokens/codes, and an orphan grant (user deleted pre-0098) with its own token & code.
  raw.prepare("INSERT INTO users(id, email, created_at, status) VALUES ('u-keep-1', 'k1@example.org', '2026-10-01T00:00:00.000Z', 'active')").run();
  raw.prepare("INSERT INTO users(id, email, created_at, status) VALUES ('u-keep-2', 'k2@example.org', '2026-10-01T00:00:00.000Z', 'active')").run();
  raw.prepare("INSERT INTO mcp_oauth_clients(client_id, client_name, redirect_uris, created_at) VALUES ('c-1', 'Client One', '[\"https://client.example/cb\"]', 1000)").run();
  raw.prepare("INSERT INTO mcp_oauth_clients(client_id, client_name, redirect_uris, created_at) VALUES ('c-2', 'Client Two', '[\"https://client.example/cb\"]', 1001)").run();

  raw.prepare("INSERT INTO mcp_oauth_grants(id, user_id, client_id, created_at) VALUES ('g-keep-1', 'u-keep-1', 'c-1', 1700000001)").run();
  raw.prepare("INSERT INTO mcp_oauth_grants(id, user_id, client_id, created_at) VALUES ('g-keep-2', 'u-keep-2', 'c-2', 1700000002)").run();
  raw.prepare("INSERT INTO mcp_oauth_grants(id, user_id, client_id, created_at) VALUES ('g-orphan', 'u-deleted', 'c-1', 1700000003)").run();

  raw.prepare("INSERT INTO mcp_oauth_tokens(token_hash, kind, grant_id, expires_at) VALUES ('tok-keep-1-acc', 'access', 'g-keep-1', 2000000001)").run();
  raw.prepare("INSERT INTO mcp_oauth_tokens(token_hash, kind, grant_id, expires_at) VALUES ('tok-keep-1-ref', 'refresh', 'g-keep-1', 2000000002)").run();
  raw.prepare("INSERT INTO mcp_oauth_tokens(token_hash, kind, grant_id, expires_at) VALUES ('tok-keep-2-acc', 'access', 'g-keep-2', 2000000003)").run();
  raw.prepare("INSERT INTO mcp_oauth_tokens(token_hash, kind, grant_id, expires_at) VALUES ('tok-orphan-acc', 'access', 'g-orphan', 2000000004)").run();

  raw.prepare("INSERT INTO mcp_oauth_codes(code_hash, grant_id, redirect_uri, code_challenge, expires_at) VALUES ('code-keep-1', 'g-keep-1', 'https://client.example/cb', 'chal-1', 2000000010)").run();
  raw.prepare("INSERT INTO mcp_oauth_codes(code_hash, grant_id, redirect_uri, code_challenge, expires_at) VALUES ('code-orphan', 'g-orphan', 'https://client.example/cb', 'chal-2', 2000000011)").run();

  // Execute 0098 with PRAGMA foreign_keys = ON (matches Cloudflare D1 production runtime).
  raw.exec(fs.readFileSync("gateway/migrations/0098_rebuild_mcp_oauth_grants_fk.sql", "utf8"));

  // 1. Active grants survive 100%; orphan grant is removed.
  assert.deepEqual(
    raw.prepare("SELECT id, user_id, client_id, created_at FROM mcp_oauth_grants ORDER BY id").all().map((r) => ({ ...r })),
    [
      { id: "g-keep-1", user_id: "u-keep-1", client_id: "c-1", created_at: 1700000001 },
      { id: "g-keep-2", user_id: "u-keep-2", client_id: "c-2", created_at: 1700000002 },
    ],
  );
  // 2. Active tokens survive 100%; orphan token is removed.
  assert.deepEqual(
    raw.prepare("SELECT token_hash, kind, grant_id, expires_at FROM mcp_oauth_tokens ORDER BY token_hash").all().map((r) => ({ ...r })),
    [
      { token_hash: "tok-keep-1-acc", kind: "access", grant_id: "g-keep-1", expires_at: 2000000001 },
      { token_hash: "tok-keep-1-ref", kind: "refresh", grant_id: "g-keep-1", expires_at: 2000000002 },
      { token_hash: "tok-keep-2-acc", kind: "access", grant_id: "g-keep-2", expires_at: 2000000003 },
    ],
  );
  // 3. Active codes survive 100%; orphan code is removed.
  assert.deepEqual(
    raw.prepare("SELECT code_hash, grant_id, redirect_uri, code_challenge, expires_at FROM mcp_oauth_codes ORDER BY code_hash").all().map((r) => ({ ...r })),
    [
      { code_hash: "code-keep-1", grant_id: "g-keep-1", redirect_uri: "https://client.example/cb", code_challenge: "chal-1", expires_at: 2000000010 },
    ],
  );
  // 4. Temporary staging tables are cleaned up.
  const leftover = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE '%0098%' OR name = 'mcp_oauth_grants_new')").all();
  assert.deepEqual(leftover, []);
  // 5. Foreign keys, indexes, and integrity check are in place.
  const fks = raw.prepare("PRAGMA foreign_key_list(mcp_oauth_grants)").all().map((r: any) => ({ table: r.table, from: r.from, to: r.to, on_delete: r.on_delete }));
  assert.deepEqual(
    fks.sort((a, b) => a.from.localeCompare(b.from)),
    [
      { table: "mcp_oauth_clients", from: "client_id", to: "client_id", on_delete: "CASCADE" },
      { table: "users", from: "user_id", to: "id", on_delete: "CASCADE" },
    ],
  );
  const indexes = raw.prepare("PRAGMA index_list(mcp_oauth_grants)").all().map((r: any) => r.name);
  assert.ok(indexes.includes("mcp_oauth_grants_user"), "recreated (user_id, created_at) index");
  assert.ok(indexes.includes("mcp_oauth_grants_client"), "recreated (client_id) index");
  assert.deepEqual(raw.prepare("PRAGMA foreign_key_check").all(), []);

  // 6. Inserting a grant for a missing user is now rejected by FK.
  assert.throws(
    () => raw.prepare("INSERT INTO mcp_oauth_grants(id, user_id, client_id, created_at) VALUES ('g-bad', 'u-missing', 'c-1', 1)").run(),
    /FOREIGN KEY constraint failed/,
  );

  // 7. Deleting a users row cascades cleanly to mcp_oauth_grants, mcp_oauth_tokens, and mcp_oauth_codes without affecting other users.
  raw.prepare("DELETE FROM users WHERE id = 'u-keep-1'").run();
  assert.deepEqual(
    raw.prepare("SELECT id, user_id FROM mcp_oauth_grants").all().map((r) => ({ ...r })),
    [{ id: "g-keep-2", user_id: "u-keep-2" }],
  );
  assert.deepEqual(
    raw.prepare("SELECT token_hash, grant_id FROM mcp_oauth_tokens").all().map((r) => ({ ...r })),
    [{ token_hash: "tok-keep-2-acc", grant_id: "g-keep-2" }],
  );
  assert.equal(count(raw, "mcp_oauth_codes"), 0);
  raw.close();
});

test("without migration 0071 register and the client list answer 503, not 500", async () => {
  const raw = database();
  const env = envOf(raw);
  for (const table of ["mcp_oauth_tokens", "mcp_oauth_codes", "mcp_oauth_grants", "mcp_oauth_clients"]) raw.exec(`DROP TABLE ${table}`);
  assert.equal((await register(env)).status, 503);
  const list = await handleMcpClients(new Request(`https://${HOST}/api/account/mcp-clients`), env, { session: session(SIGNED_IN) });
  assert.equal(list.status, 503);
});

test("a refresh from the wrong client is refused without burning the real client's refresh token", async () => {
  const raw = database();
  const env = envOf(raw);
  const { client, tokens } = await connect(env, SIGNED_IN);
  const t = await tokens.json();
  const wrong = await exchange(env, { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: "jjc_someoneelse" });
  assert.equal(wrong.status, 400);
  assert.equal(count(raw, "mcp_oauth_tokens"), 2, "nothing was revoked");
  assert.equal((await exchange(env, { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: client })).status, 200);
});

test("#1557: registering the same client again (a re-login) reuses the client; the account still has one authorization", async () => {
  const raw = database();
  const env = envOf(raw);
  const first = await connect(env, SIGNED_IN, "Cursor");
  const second = await connect(env, SIGNED_IN, "Cursor");
  assert.equal(second.client, first.client, "same name and redirect_uris give the same client_id");
  assert.equal(count(raw, "mcp_oauth_clients"), 1);
  assert.equal(count(raw, "mcp_oauth_grants"), 1);
  const list = await handleMcpClients(new Request(`https://${HOST}/api/account/mcp-clients`), env, { session: session(SIGNED_IN) }).then((r) => r.json());
  assert.equal(list.items.length, 1);
  // Consent is still asked every time: reuse never auto-approves.
  const { challenge } = pkce();
  const page = await handleOAuth(new Request(`https://${HOST}/oauth/authorize?${authorizeParams(first.client, challenge)}`), env, { session: session(SIGNED_IN) });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /name="decision" value="allow"/);
  // Same redirect_uris in another order is the same client; a different name or different redirect is not.
  const a = (await (await register(env, { client_name: "多回调", redirect_uris: [CALLBACK, "http://localhost:8787/cb"] })).json()).client_id;
  const b = (await (await register(env, { client_name: "多回调", redirect_uris: ["http://localhost:8787/cb", CALLBACK] })).json()).client_id;
  assert.equal(a, b);
  assert.notEqual((await (await register(env, { client_name: "多回调", redirect_uris: [CALLBACK] })).json()).client_id, a);
  assert.notEqual((await (await register(env, { client_name: "另一个", redirect_uris: [CALLBACK, "http://localhost:8787/cb"] })).json()).client_id, a);
});

test("#1557 P2: re-registering refreshes created_at, so the cron does not purge a client the user is consenting to", async () => {
  const raw = database();
  const env = envOf(raw);
  const day = 86_400;
  const t0 = 1_800_000_000;
  const at = (s: number) => ({ now: () => s * 1000 });
  const reg = (s: number) => handleOAuth(new Request(`https://${HOST}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Cursor", redirect_uris: [CALLBACK] }) }), env, at(s));
  const first = (await (await reg(t0)).json()).client_id;
  // 2 days later an old, never-authorized client is registered again (a re-login): same id, fresh created_at.
  const again = (await (await reg(t0 + 2 * day)).json()).client_id;
  assert.equal(again, first);
  assert.equal((raw.prepare("SELECT created_at FROM mcp_oauth_clients WHERE client_id = ?").get(first) as { created_at: number }).created_at, t0 + 2 * day);
  // The cron runs while the user is on the consent page: the client survives and authorize still works.
  await purgeOAuth(env, (t0 + 2 * day + 3600) * 1000);
  assert.equal(count(raw, "mcp_oauth_clients"), 1);
  const { challenge } = pkce();
  const page = await handleOAuth(new Request(`https://${HOST}/oauth/authorize?${authorizeParams(first, challenge)}`), env, { session: session(SIGNED_IN), ...at(t0 + 2 * day + 3600) });
  assert.equal(page.status, 200);
  // Without a re-registration an idle client is still purged after a day.
  await purgeOAuth(env, (t0 + 4 * day) * 1000);
  assert.equal(count(raw, "mcp_oauth_clients"), 0);
});

test("#1557 P3: 0076 stays compatible with old code (no UNIQUE); duplicates resolve to the smallest client_id; the list shows the callback host", async () => {
  const raw = database();
  const env = envOf(raw);
  // Old code inserts a fresh random client_id on every registration. After 0076 that must still work: the migration is applied before deploy.
  raw.prepare("INSERT INTO mcp_oauth_clients(client_id, client_name, redirect_uris, created_at) VALUES ('jjc_b','n','[\"https://x.example/c\"]',1)").run();
  raw.prepare("INSERT INTO mcp_oauth_clients(client_id, client_name, redirect_uris, created_at) VALUES ('jjc_a','n','[\"https://x.example/c\"]',1)").run();
  // New code reuses one of them, always the same one, and adds no row.
  for (let i = 0; i < 2; i++) assert.equal((await (await register(env, { client_name: "n", redirect_uris: ["https://x.example/c"] })).json()).client_id, "jjc_a");
  assert.equal(count(raw, "mcp_oauth_clients"), 2);
  const db2 = database();
  const env2 = envOf(db2);
  for (const redirect of ["https://one.example/cb", "https://two.example/cb"]) {
    const client = (await (await register(env2, { client_name: "同名", redirect_uris: [redirect] })).json()).client_id;
    const now = Math.floor(Date.now() / 1000);
    db2.prepare("INSERT INTO mcp_oauth_grants(id, user_id, client_id, created_at) VALUES (?,?,?,?)").run(`jjg_${client}`, "u-one", client, now);
  }
  const list = await handleMcpClients(new Request(`https://${HOST}/api/account/mcp-clients`), env2, { session: session(SIGNED_IN) }).then((r) => r.json());
  assert.deepEqual(list.items.map((i: { host: string }) => i.host).sort(), ["one.example", "two.example"]);
  assert.ok(!JSON.stringify(list).includes("/cb"), "host only, no path");
});

test("#1557 P3: migration 0076 merges existing duplicates and keeps one authorization per account", () => {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys=ON");
  const files = fs.readdirSync("gateway/migrations").filter((name) => name.endsWith(".sql")).sort();
  for (const file of files.filter((f) => f < "0076")) raw.exec(fs.readFileSync(path.join("gateway/migrations", file), "utf8"));
  const uris = JSON.stringify([CALLBACK]);
  for (const [id, at] of [["old", 1], ["new", 2], ["third", 3]] as const) raw.prepare("INSERT INTO mcp_oauth_clients VALUES (?,?,?,?)").run(id, "Cursor", uris, at);
  raw.prepare("INSERT INTO mcp_oauth_clients VALUES ('other','Other',?,1)").run(uris);
  raw.prepare("INSERT INTO users(id, email, created_at, status) VALUES ('u1','u1@example.org','2026-10-01T00:00:00.000Z','active')").run();
  raw.prepare("INSERT INTO users(id, email, created_at, status) VALUES ('u2','u2@example.org','2026-10-01T00:00:00.000Z','active')").run();
  for (const [g, u, c] of [["g1", "u1", "old"], ["g2", "u1", "new"], ["g3", "u2", "new"]]) raw.prepare("INSERT INTO mcp_oauth_grants VALUES (?,?,?,5)").run(g, u, c);
  raw.exec(fs.readFileSync("gateway/migrations/0076_mcp_oauth_clients_reuse.sql", "utf8"));
  assert.deepEqual(raw.prepare("SELECT client_id FROM mcp_oauth_clients ORDER BY client_id").all().map((r) => (r as { client_id: string }).client_id), ["old", "other"]);
  assert.deepEqual(raw.prepare("SELECT user_id, client_id FROM mcp_oauth_grants ORDER BY user_id").all().map((r) => ({ ...r })), [{ user_id: "u1", client_id: "old" }, { user_id: "u2", client_id: "old" }]);
});

// ---- #1582: Client ID Metadata Documents ----
// The client_id is an https URL; the server fetches the document there. All synthetic: fetch is a stub, no network.

const CIMD = "https://app.example/oauth/client.json";
const goodDoc = (over: Record<string, unknown> = {}) => ({
  client_id: CIMD, client_name: "合成网页客户端", redirect_uris: [CALLBACK],
  grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"], response_types: ["code"], token_endpoint_auth_method: "none", ...over,
});
type Served = Response | (() => Response | Promise<Response>);
/** A stub fetch serving `doc` at CIMD; records every call. */
function docFetch(serve: Served | ((url: string) => Served) = () => Response.json(goodDoc())) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    let out: unknown = serve;
    if (typeof out === "function") out = await (out as (u: string) => unknown)(url);
    if (typeof out === "function") out = await (out as () => unknown)();
    return out as Response;
  };
  return Object.assign(fn, { calls });
}

const getAuthorize = (env: object, params: URLSearchParams, fetchDoc: unknown, viewer: Viewer = SIGNED_IN, now?: () => number) =>
  handleOAuth(new Request(`https://${HOST}/oauth/authorize?${params}`, { headers: { "x-real-ip": "203.0.113.9" } }), env, { session: session(viewer), fetchDoc, ...(now ? { now } : {}) });
const postAuthorize = (env: object, params: URLSearchParams, fetchDoc: unknown, now?: () => number) => handleOAuth(new Request(`https://${HOST}/oauth/authorize`, {
  method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...Object.fromEntries(params), decision: "allow" }),
}), env, { session: session(SIGNED_IN), fetchDoc, ...(now ? { now } : {}) });
const codeOf = async (res: Response) => new URL(/url=([^"]+)"/.exec(await res.text())![1].replaceAll("&amp;", "&")).searchParams.get("code")!;

test("#1582 CIMD: a valid metadata document completes the whole flow; authorize → consent → token → /mcp → refresh → revoke", async () => {
  const raw = database();
  const env = envOf(raw);
  const fetchDoc = docFetch();
  const { verifier, challenge } = pkce();
  const params = authorizeParams(CIMD, challenge);

  const page = await getAuthorize(env, params, fetchDoc);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes("合成网页客户端"));
  assert.ok(html.includes("<code>app.example</code>"), "the client_id host is shown");
  assert.ok(html.includes("自报"), "the name is marked as self-reported");
  assert.ok(html.includes("<code>https://client.example</code>"), "the callback host is shown as before");
  // Fetched once, GET, no credentials, redirects not followed, with a deadline.
  assert.equal(fetchDoc.calls.length, 1);
  const { url, init } = fetchDoc.calls[0];
  assert.equal(url, CIMD);
  assert.equal(init.method, "GET");
  assert.equal(init.redirect, "manual");
  assert.ok(init.signal, "a timeout signal");
  const sent = new Headers(init.headers);
  for (const h of ["authorization", "cookie"]) assert.equal(sent.get(h), null, h);
  assert.equal(init.credentials, undefined);

  // The client is stored under the URL, so the grant's foreign key and the account's list work.
  const row = raw.prepare("SELECT client_name, redirect_uris FROM mcp_oauth_clients WHERE client_id = ?").get(CIMD) as { client_name: string; redirect_uris: string };
  assert.equal(row.client_name, "合成网页客户端");
  assert.deepEqual(JSON.parse(row.redirect_uris), [CALLBACK]);

  const code = await codeOf(await postAuthorize(env, params, fetchDoc));
  assert.equal(fetchDoc.calls.length, 1, "the cached document is reused within the day");
  const tokens = await exchange(env, { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: CIMD, code_verifier: verifier });
  assert.equal(tokens.status, 200);
  const t = await tokens.json();
  assert.equal(t.scope, "mcp");
  assert.equal((await listTools(env, t.access_token)).status, 200);
  assert.equal(fetchDoc.calls.length, 1, "the token endpoint does not fetch the document");

  const list = await handleMcpClients(new Request(`https://${HOST}/api/account/mcp-clients`), env, { session: session(SIGNED_IN) }).then((r) => r.json());
  assert.deepEqual(list.items.map((i: { name: string; host: string }) => [i.name, i.host]), [["合成网页客户端", "client.example"]]);

  assert.equal((await exchange(env, { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: "https://app.example/oauth/other.json" })).status, 400, "another client_id cannot refresh");
  const refreshed = await exchange(env, { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: CIMD });
  assert.equal(refreshed.status, 200);
  const r = await refreshed.json();
  assert.equal((await listTools(env, r.access_token)).status, 200);
  const revoked = await handleOAuth(new Request(`https://${HOST}/oauth/revoke`, { method: "POST", body: new URLSearchParams({ token: r.refresh_token, client_id: CIMD }) }), env, {});
  assert.equal(revoked.status, 200);
  assert.equal((await listTools(env, r.access_token)).status, 401);
  assert.equal(count(raw, "mcp_oauth_grants"), 0);
});

test("#1582 CIMD: an invalid client_id URL or document is the 'client not found' page; nothing is redirected or stored", async () => {
  const big = JSON.stringify({ ...goodDoc(), padding: "x".repeat(6 * 1024) });
  const jsonHeaders = { "content-type": "application/json" };
  const urlCases: [string, string][] = [
    ["http://app.example/oauth/client.json", "not https"],
    ["https://127.0.0.1/oauth/client.json", "IPv4 literal"],
    ["https://[::1]/oauth/client.json", "IPv6 literal"],
    ["https://10.0.0.8/client.json", "private IPv4"],
    ["https://0x7f.0.0.1/client.json", "hex IPv4 (normalized by the URL parser)"],
    ["https://localhost/oauth/client.json", "localhost"],
    ["https://api.localhost/oauth/client.json", "under localhost"],
    ["https://printer.local/client.json", ".local"],
    ["https://svc.internal/client.json", ".internal"],
    ["https://intranet/client.json", "single label"],
    ["https://app.example:8443/oauth/client.json", "non-default port"],
    ["https://u:p@app.example/oauth/client.json", "userinfo"],
    ["https://app.example/oauth/client.json#x", "fragment"],
    ["https://app.example/oauth/client.json?v=1", "query"],
    ["https://app.example/", "no path"],
    ["https://app.example/a/../client.json", "dot segment"],
    ["https://APP.example/oauth/client.json", "not canonical"],
    [`https://${HOST}/oauth/client.json`, "our own host"],
    [`https://x.${HOST}/oauth/client.json`, "under our own host"],
  ];
  const docCases: [Served, string][] = [
    [() => Response.json(goodDoc({ client_id: "https://app.example/oauth/someone-else.json" })), "client_id does not match the URL"],
    [() => Response.json(goodDoc({ redirect_uris: ["https://client.example/elsewhere"] })), "redirect_uri not listed"],
    [() => Response.json(goodDoc({ redirect_uris: [CALLBACK, "http://client.example/cb"] })), "a listed redirect is not https or loopback"],
    [() => Response.json(goodDoc({ redirect_uris: CALLBACK })), "redirect_uris is not an array"],
    [() => Response.json(goodDoc({ redirect_uris: Array.from({ length: 11 }, (_, i) => `${CALLBACK}${i}`).concat(CALLBACK) })), "too many redirects"],
    [() => Response.json(goodDoc({ token_endpoint_auth_method: "client_secret_basic" })), "a confidential client"],
    [() => Response.json(goodDoc({ token_endpoint_auth_method: "private_key_jwt" })), "private_key_jwt"],
    [() => Response.json(goodDoc({ client_secret: "s3cret" })), "a client secret in the document"],
    [() => Response.json([goodDoc()]), "not an object"],
    [() => new Response(big, { headers: jsonHeaders }), "oversized (no content-length check)"],
    [() => new Response(JSON.stringify(goodDoc()), { headers: { ...jsonHeaders, "content-length": "999999" } }), "declared oversized"],
    [() => new Response("<html>not json</html>", { headers: jsonHeaders }), "not JSON"],
    [() => new Response(JSON.stringify(goodDoc()), { headers: { "content-type": "text/html" } }), "not a JSON content type"],
    [() => new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest" } }), "a redirect"],
    [() => new Response(JSON.stringify(goodDoc()), { status: 404, headers: jsonHeaders }), "an error status"],
    [() => { throw new DOMException("timed out", "TimeoutError"); }, "a timeout"],
  ];
  const raw = database();
  const env = envOf(raw);
  const { challenge } = pkce();
  const refused = async (clientId: string, fetchDoc: ReturnType<typeof docFetch>, why: string) => {
    for (const res of [await getAuthorize(env, authorizeParams(clientId, challenge), fetchDoc), await postAuthorize(env, authorizeParams(clientId, challenge), fetchDoc)]) {
      assert.equal(res.status, 400, why);
      assert.equal(res.headers.get("location"), null, `${why}: no redirect`);
      const html = await res.text();
      assert.match(html, /客户端或回调地址无效/, why);
      assert.doesNotMatch(html, /code=|url=/, `${why}: no hand-off to the client`);
    }
    assert.equal(count(raw, "mcp_oauth_clients"), 0, `${why}: nothing stored`);
    assert.equal(count(raw, "mcp_oauth_grants"), 0, `${why}: nothing granted`);
  };
  for (const [clientId, why] of urlCases) {
    const fetchDoc = docFetch((url) => Response.json(goodDoc({ client_id: url })));
    await refused(clientId, fetchDoc, why);
    assert.equal(fetchDoc.calls.length, 0, `${why}: never fetched`);
  }
  for (const [serve, why] of docCases) {
    const fetchDoc = docFetch(serve);
    await refused(CIMD, fetchDoc, why);
    assert.ok(fetchDoc.calls.length >= 1, `${why}: fetched`);
    assert.ok(fetchDoc.calls.every((c) => c.url === CIMD && c.init.redirect === "manual"), why);
  }
});

test("#1582 CIMD: cached for a day, refetched after; a failed refetch keeps the grant; registration never reuses a CIMD row", async () => {
  const raw = database();
  const env = envOf(raw);
  const t0 = 1_800_000_000;
  const at = (s: number) => () => s * 1000;
  let name = "合成网页客户端";
  let down = false;
  const fetchDoc = docFetch(() => down ? new Response("down", { status: 503 }) : Response.json(goodDoc({ client_name: name })));
  const { verifier, challenge } = pkce();
  const params = authorizeParams(CIMD, challenge);
  const code = await codeOf(await postAuthorize(env, params, fetchDoc, at(t0)));
  assert.equal((await exchange(env, { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: CIMD, code_verifier: verifier })).status, 200);
  assert.equal(fetchDoc.calls.length, 1);
  // Within the day: no refetch. A redirect the cached copy doesn't list triggers one (the client may have added it).
  assert.equal((await getAuthorize(env, params, fetchDoc, SIGNED_IN, at(t0 + 3600))).status, 200);
  assert.equal(fetchDoc.calls.length, 1);
  assert.equal((await getAuthorize(env, authorizeParams(CIMD, challenge, { redirect_uri: "https://client.example/new" }), fetchDoc, SIGNED_IN, at(t0 + 3600))).status, 400);
  assert.equal(fetchDoc.calls.length, 2);
  // After a day: refetched, the name follows the document.
  name = "改名后的客户端";
  const later = await (await getAuthorize(env, params, fetchDoc, SIGNED_IN, at(t0 + 86_400 + 60))).text();
  assert.equal(fetchDoc.calls.length, 3);
  assert.ok(later.includes("改名后的客户端"));
  // The document is down: authorize shows the error page, the existing grant and its tokens stay.
  down = true;
  assert.equal((await getAuthorize(env, params, fetchDoc, SIGNED_IN, at(t0 + 3 * 86_400))).status, 400);
  assert.equal(count(raw, "mcp_oauth_grants"), 1);
  assert.equal(count(raw, "mcp_oauth_clients"), 1);
  // Dynamic registration with the same name and redirects gets its own jjc_ client, never the CIMD URL.
  const reg = await (await register(env, { client_name: "改名后的客户端", redirect_uris: [CALLBACK] })).json();
  assert.match(reg.client_id, /^jjc_/);
});

test("#1582 CIMD: the idle-client cron cannot break a consent in progress", async () => {
  const raw = database();
  const env = envOf(raw);
  const day = 86_400;
  const t0 = 1_800_000_000;
  const at = (s: number) => () => s * 1000;
  const fetchDoc = docFetch();
  const { verifier, challenge } = pkce();
  const params = authorizeParams(CIMD, challenge);
  // Seen once, never authorized; the user comes back just before the cached copy expires.
  assert.equal((await getAuthorize(env, params, fetchDoc, SIGNED_IN, at(t0))).status, 200);
  assert.equal((await getAuthorize(env, params, fetchDoc, SIGNED_IN, at(t0 + day - 60))).status, 200);
  // The cron runs while they read the consent page and drops the idle row…
  await purgeOAuth(env, (t0 + day + 60) * 1000);
  assert.equal(count(raw, "mcp_oauth_clients"), 0);
  // …and "允许" still works: the document is fetched again and the client stored before the grant.
  const code = await codeOf(await postAuthorize(env, params, fetchDoc, at(t0 + day + 120)));
  assert.equal((await exchange(env, { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: CIMD, code_verifier: verifier })).status, 200);
  // A fetch refreshes created_at, so a cron right after a fresh fetch keeps the row.
  raw.exec("DELETE FROM mcp_oauth_grants");
  await getAuthorize(env, params, fetchDoc, SIGNED_IN, at(t0 + 5 * day));
  await purgeOAuth(env, (t0 + 5 * day + 3600) * 1000);
  assert.equal(count(raw, "mcp_oauth_clients"), 1);
});

test("#1582 CIMD: fetches are rate limited per IP like registration", async () => {
  const raw = database();
  const env = envOf(raw, { AUTH_LIMIT: { limit: async () => ({ success: false }) } });
  const fetchDoc = docFetch();
  const res = await getAuthorize(env, authorizeParams(CIMD, pkce().challenge), fetchDoc);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("location"), null);
  assert.equal(fetchDoc.calls.length, 0);
  // A registered client is not affected.
  const client = (await (await register(envOf(raw))).json()).client_id as string;
  assert.equal((await getAuthorize(env, authorizeParams(client, pkce().challenge), fetchDoc)).status, 200);
});

test("#1582 CIMD: a loopback-only redirect gets a warning on the consent page", async () => {
  const raw = database();
  const env = envOf(raw);
  const loop = "http://127.0.0.1:33418/callback";
  const fetchDoc = docFetch(() => Response.json(goodDoc({ redirect_uris: [loop] })));
  const html = await (await getAuthorize(env, authorizeParams(CIMD, pkce().challenge, { redirect_uri: loop }), fetchDoc)).text();
  assert.ok(html.includes("本机"), "loopback warning");
  const https = await (await getAuthorize(env, authorizeParams(CIMD, pkce().challenge), docFetch())).text();
  assert.ok(!https.includes("本机"));
});
