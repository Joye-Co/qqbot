import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fakeD1 } from './fake-d1.js';
import { openMigratedDb } from './helpers/migrated-d1.js';

// #1204: 有用/没用 under a web answer. One choice per answer and visitor, one change allowed, guests included,
// tied to the turn and (when logged) the trace, and nothing identifying in the JSON.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-web-feedback-'));
process.env.QQBOT_CONFIG_DIR = path.join(root, 'config');
const { handleWebAgent } = await import('../src/web-agent/edge-http.js');
const { USER_COOKIE } = await import('../src/accounts/auth-api.js');
const { parseVote } = await import('../src/web-agent/feedback.js');
const worker = (await import('../gateway/worker/index.js')).default;
after(() => fs.rmSync(root, { recursive: true, force: true }));

const HOST = 'site.example';
const SECRET = 's'.repeat(43);
const NOW = Date.parse('2026-10-27T02:00:00Z');
const T = '2026-10-27T02:00:00.000Z';
const TURN = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
const GUEST_TURN = 'aaaaaaaa-2222-4333-8444-555555555555';

function open() {
  const db = openMigratedDb();
  db.prepare("INSERT INTO users(id, email, created_at, status) VALUES (?,?,?,'active')").run('user-1', 'a@example.org', T);
  db.prepare("INSERT INTO users(id, email, created_at, status) VALUES (?,?,?,'active')").run('user-2', 'b@example.org', T);
  const index = db.prepare("INSERT INTO web_agent_turns (id, at, day, status, viewer, target, model, input_tokens, output_tokens, tool_calls, retrieved, ms, r2_key) VALUES (?,?,'2026-10-27','ok',?,'web','m',1,1,0,0,5,?)");
  index.run(TURN, T, 'account', `web-agent/2026-10-27/${T}-${TURN}.json`);
  index.run(GUEST_TURN, T, 'guest', `web-agent/2026-10-27/${T}-${GUEST_TURN}.json`);
  // an account thread turn whose trace was never logged (no bucket)
  db.prepare('INSERT INTO agent_threads(user_id, id, origin, title, created_at, updated_at) VALUES (?,?,?,?,?,?)').run('user-1', 'thread0000000001', 'web', '标题', T, T);
  db.prepare('INSERT INTO agent_thread_turns SELECT ?,?,?,?,?,?').run('user-1', 'thread0000000001', OTHER, T, '问', '答');
  return { db, close: () => db.close() };
}
const env = (db: DatabaseSync) => ({ DB: fakeD1(db), ALLOWED_HOSTS: HOST, ACCOUNT_SECRET: SECRET, WEB_AGENT_AT_EDGE: '1' });
function session(db: DatabaseSync, userId: string, token: string) {
  db.prepare('INSERT INTO user_sessions VALUES (?,?,?,?,?)').run(crypto.createHash('sha256').update(token).digest('hex'), userId, T, '2026-12-15T00:00:00.000Z', T);
  return `${USER_COOKIE}=${token}`;
}
const post = (db: DatabaseSync, body: unknown, headers: Record<string, string> = {}) => handleWebAgent(new Request(`https://${HOST}/api/agent/feedback`, {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.7', ...headers }, body: JSON.stringify(body),
}), env(db), { now: () => NOW });
const get = (db: DatabaseSync, turns: string, headers: Record<string, string> = {}) => handleWebAgent(new Request(`https://${HOST}/api/agent/feedback?turns=${turns}`, {
  headers: { 'x-real-ip': '198.51.100.7', ...headers },
}), env(db), { now: () => NOW });
const rows = (db: DatabaseSync) => db.prepare('SELECT * FROM answer_feedback ORDER BY turn_id').all() as Record<string, unknown>[];

test('parseVote accepts only a turn id, up/down and a fixed reason on down', () => {
  assert.deepEqual(parseVote({ turnId: TURN, vote: 'up' }), { turnId: TURN, vote: 'up', reason: null });
  assert.deepEqual(parseVote({ turnId: TURN, vote: 'down', reason: 'slow' }), { turnId: TURN, vote: 'down', reason: 'slow' });
  assert.equal(parseVote({ turnId: TURN, vote: 'up', reason: 'slow' }), undefined);
  assert.equal(parseVote({ turnId: TURN, vote: 'down', reason: '自由文本 12345678' }), undefined);
  assert.equal(parseVote({ turnId: 'x', vote: 'up' }), undefined);
  assert.equal(parseVote({ turnId: TURN, vote: 'maybe' }), undefined);
  assert.equal(parseVote(null), undefined);
});

test('a guest can vote; the same visitor on the same answer is one row, and it carries the turn and trace id', async () => {
  const store = open();
  const first = await post(store.db, { turnId: GUEST_TURN, vote: 'up' });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { vote: 'up', reason: null, locked: false });
  const again = await post(store.db, { turnId: GUEST_TURN, vote: 'up' });
  assert.equal(again.status, 200);
  const [row] = rows(store.db);
  assert.equal(rows(store.db).length, 1);
  assert.equal(row.source, 'web');
  assert.equal(row.turn_id, GUEST_TURN);
  assert.equal(row.trace_id, GUEST_TURN);
  assert.equal(row.viewer, 'guest');
  assert.equal(row.changes, 0);
  // another visitor is another row
  assert.equal((await post(store.db, { turnId: GUEST_TURN, vote: 'down', reason: 'other' }, { 'x-real-ip': '198.51.100.99' })).status, 200);
  assert.equal(rows(store.db).length, 2);
  store.close();
});

test('the vote can change once; the second change is refused and the stored choice is returned', async () => {
  const store = open();
  assert.equal((await post(store.db, { turnId: GUEST_TURN, vote: 'up' })).status, 200);
  const flip = await post(store.db, { turnId: GUEST_TURN, vote: 'down', reason: 'inaccurate' });
  assert.deepEqual(await flip.json(), { vote: 'down', reason: 'inaccurate', locked: true });
  const back = await post(store.db, { turnId: GUEST_TURN, vote: 'up' });
  assert.equal(back.status, 409);
  assert.deepEqual(await back.json(), { error: '已经改过一次了', code: 'locked', vote: 'down', reason: 'inaccurate', locked: true });
  // the same vote may still pick another reason
  const reason = await post(store.db, { turnId: GUEST_TURN, vote: 'down', reason: 'slow' });
  assert.deepEqual(await reason.json(), { vote: 'down', reason: 'slow', locked: true });
  assert.equal(rows(store.db)[0].vote, 'down');
  store.close();
});

test('an account keeps its choice across requests; a turn with no logged trace has a NULL trace id; others cannot vote on it', async () => {
  const store = open();
  const mine = session(store.db, 'user-1', 'a'.repeat(43));
  const other = session(store.db, 'user-2', 'b'.repeat(43));
  assert.equal((await post(store.db, { turnId: OTHER, vote: 'down', reason: 'off_target' }, { cookie: mine })).status, 200);
  const row = rows(store.db)[0];
  assert.equal(row.turn_id, OTHER);
  assert.equal(row.trace_id, null);
  assert.equal(row.viewer, 'account');
  assert.equal((await post(store.db, { turnId: OTHER, vote: 'up' }, { cookie: other })).status, 404, 'a turn that is not theirs and has no trace is unknown');
  const back = await get(store.db, `${OTHER},${TURN}`, { cookie: mine });
  assert.deepEqual(await back.json(), { items: { [OTHER]: { vote: 'down', reason: 'off_target', locked: false } } });
  // a guest never sees the account's choice
  assert.deepEqual(await (await get(store.db, OTHER)).json(), { items: {} });
  store.close();
});

test('an unknown turn is refused, a bad body is 400, a cross-site post is 403, and no identity is stored or returned', async () => {
  const store = open();
  assert.equal((await post(store.db, { turnId: 'ffffffff-2222-4333-8444-555555555555', vote: 'up' })).status, 404);
  assert.equal((await post(store.db, { turnId: TURN, vote: 'sideways' })).status, 400);
  assert.equal((await post(store.db, { turnId: TURN, vote: 'up' }, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal(rows(store.db).length, 0);
  const mine = session(store.db, 'user-1', 'a'.repeat(43));
  const ok = await post(store.db, { turnId: TURN, vote: 'up' }, { cookie: mine });
  const dumped = JSON.stringify(rows(store.db)) + JSON.stringify(await ok.json()) + JSON.stringify(await (await get(store.db, TURN, { cookie: mine })).json());
  assert.doesNotMatch(dumped, /user-1|198\.51\.100|example\.org|qq_id|nickname/i);
  assert.match(String(rows(store.db)[0].voter), /^[0-9a-f]{32,}$/);
  store.close();
});

test('the Worker routes /api/agent/feedback to the web agent when WEB_AGENT_AT_EDGE is on', async () => {
  const store = open();
  const routed = await worker.fetch(new Request(`https://${HOST}/api/agent/feedback`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.7' }, body: JSON.stringify({ turnId: GUEST_TURN, vote: 'up' }),
  }), { ALLOWED_HOSTS: HOST, WEB_AGENT_AT_EDGE: '1', DB: fakeD1(store.db), ACCOUNT_SECRET: SECRET } as any);
  assert.equal(routed.status, 200);
  assert.equal(rows(store.db).length, 1);
  store.close();
});
