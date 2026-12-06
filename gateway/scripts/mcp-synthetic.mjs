// #1530: the synthetic account, login and metering config shared by check-mcp-http.mjs (CI)
// and mcp-synthetic.test.js. Synthetic values only, inserted into an in-memory SQLite DB;
// none is a real key or secret.
import { createHash } from 'node:crypto';

// Without these the account layer or the quota cannot run, and every tools/call is HTTP 200 with isError and
// `unavailable` (#1530「本地实测」).
export const ACCOUNT_VARS = {
  // Synthetic secret for the account-id hash; only the local scripts use it.
  MCP_CLIENT_HASH_KEY: 'synthetic-local-check-key-never-used-in-production',
  // #1296: /mcp has no anonymous layer, so the account layer must be on.
  ACCOUNT_SECRET: 'synthetic-local-check-account-secret-never-in-production',
};

// Faults a local run can inject to reproduce a failure the driver must report as one.
export const FAULTS = {
  // The failure measured in #1530: HTTP 200, isError true, `unavailable`.
  'no-hash-key': (vars) => { const { MCP_CLIENT_HASH_KEY, ...rest } = vars; return rest; },
};

/** accountVars(fault) → ACCOUNT_VARS, with the named fault applied. Throws on an unknown fault. */
export function accountVars(fault) {
  if (fault === undefined) return { ...ACCOUNT_VARS };
  if (!Object.hasOwn(FAULTS, fault)) throw new Error(`unknown fault ${JSON.stringify(fault)}; known: ${Object.keys(FAULTS).join(', ')}`);
  return FAULTS[fault]({ ...ACCOUNT_VARS });
}

// #1297: an OAuth access token is stored as its SHA-256 only, as hashToken in worker/mcp-oauth.js.
export const oauthTokenHash = (token) => createHash('sha256').update(`mcp-oauth-v1\0${token}`).digest('hex');

/** accountSeed({ userId, email, clientId, grantId, token }) → SQL: one active user and one OAuth access token for it. */
export function accountSeed({ userId, email, clientId, grantId, token }) {
  return [
    `INSERT INTO users(id, email, created_at, status) VALUES ('${userId}', '${email}', '2026-10-01T00:00:00.000Z', 'active');`,
    `INSERT INTO mcp_oauth_clients(client_id, client_name, redirect_uris, created_at) VALUES ('${clientId}', '${clientId}', '[]', 0);`,
    `INSERT INTO mcp_oauth_grants(id, user_id, client_id, created_at) VALUES ('${grantId}', '${userId}', '${clientId}', 0);`,
    `INSERT INTO mcp_oauth_tokens(token_hash, kind, grant_id, expires_at) VALUES ('${oauthTokenHash(token)}', 'access', '${grantId}', 4102444800);`,
  ];
}

/**
 * toolCallFailure(status, body) → null when a tools/call answered with a usable result, else why not.
 * A tool error is HTTP 200 with result.isError, so the status alone is not enough.
 */
export function toolCallFailure(status, body) {
  if (status !== 200) return `HTTP ${status}`;
  if (body?.error) return `JSON-RPC error ${body.error.code}: ${body.error.message}`;
  const result = body?.result;
  if (!result) return 'no result';
  if (result.isError !== false) {
    const code = result.structuredContent?.error?.code;
    return `result.isError is ${JSON.stringify(result.isError)}${code ? `, error ${code}` : ''}`;
  }
  return null;
}
