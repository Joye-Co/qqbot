import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAppServer } from '../src/server/qqbot-app.js';
import { createConnectorServer } from '../src/server/qqbot-connector.js';
import { filterOutput } from '../src/output-filter.js';
import {
  exactPassphraseMatch,
  formatPerkReply,
  isPerkReply,
  parsePerkConfig,
  plainPrivateText,
} from '../connector/lib/perk-passphrase.js';
import { RecentSenders, refusal } from '../connector/host/policy.js';
import { CODES, PROTOCOL_VERSION } from '../connector/lib/protocol.js';
import { runPerkPassphraseCli } from '../scripts/perk-passphrase.ts';

const TEST_GROUP = 20002;
const MEMBER_QQ = 30003;
const STRANGER_QQ = 40004;
const BOT_QQ = 10001;
const TEST_PASSPHRASE = 'perk-exact-phrase-demo';
const TEST_BASE_URL = 'https://api.example.com/v1';
const TEST_API_KEY = 'sk-direct-test-key';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value !== undefined) return value;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error('timed out waiting for condition');
}

function connectFakeRelay(port: number, key: string, envName: string, onAction: (frame: Record<string, unknown>) => Record<string, unknown>) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/connect`, {
    headers: { Authorization: `Bearer ${key}` },
  } as never);
  const actions: Array<Record<string, unknown>> = [];
  const acks: number[] = [];
  let welcomeResolve!: () => void;
  const welcome = new Promise<void>((resolve, reject) => {
    welcomeResolve = resolve;
    ws.addEventListener('error', reject);
  });

  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({
      type: 'hello',
      version: PROTOCOL_VERSION,
      env: envName,
      connectorId: 'c-perk-test',
      selfId: BOT_QQ,
      napcat: true,
    }));
  });

  ws.addEventListener('message', ev => {
    const frame = JSON.parse(String(ev.data)) as Record<string, unknown>;
    if (frame.type === 'welcome') {
      welcomeResolve();
    } else if (frame.type === 'ack') {
      acks.push(Number(frame.upTo));
    } else if (frame.type === 'action') {
      actions.push(frame);
      const reply = onAction(frame);
      ws.send(JSON.stringify({ type: 'result', id: frame.id, ...reply }));
    }
  });

  return {
    ws,
    actions,
    acks,
    welcome,
    sendDm(seq: number, userId: number, text: string, extra: Record<string, unknown> = {}) {
      ws.send(JSON.stringify({
        type: 'event',
        seq,
        receivedAt: Date.now(),
        event: {
          post_type: 'message',
          message_type: 'private',
          self_id: BOT_QQ,
          user_id: userId,
          message_id: 9000 + seq,
          message: [{ type: 'text', data: { text } }],
          ...extra,
        },
      }));
    },
    close() {
      ws.close();
    },
  };
}

test('perk passphrase: exact full-char match, config validation, and host relay refusal boundary', () => {
  assert.equal(exactPassphraseMatch(TEST_PASSPHRASE, TEST_PASSPHRASE), true);
  for (const wrong of [` ${TEST_PASSPHRASE}`, `${TEST_PASSPHRASE} `, `${TEST_PASSPHRASE}!`, TEST_PASSPHRASE.toUpperCase(), '']) {
    assert.equal(exactPassphraseMatch(wrong, TEST_PASSPHRASE), false, JSON.stringify(wrong));
  }
  assert.equal(
    plainPrivateText({ message: [{ type: 'text', data: { text: TEST_PASSPHRASE } }, { type: 'image', data: {} }] }),
    null,
  );
  assert.equal(parsePerkConfig(null), null);
  assert.equal(parsePerkConfig({ enabled: false, passphrase: TEST_PASSPHRASE, baseUrl: TEST_BASE_URL, apiKey: TEST_API_KEY }), null);
  assert.equal(
    parsePerkConfig({ enabled: true, passphrase: TEST_PASSPHRASE, baseUrl: TEST_BASE_URL, apiKey: TEST_API_KEY, expiresAt: '2020-01-01T00:00:00Z' }),
    null,
  );

  const replyText = formatPerkReply({ baseUrl: TEST_BASE_URL, apiKey: TEST_API_KEY });
  assert.equal(isPerkReply(replyText), true);
  assert.equal(isPerkReply('你好'), false);

  const now = Date.parse('2026-12-14T12:00:00Z');
  const recent = new RecentSenders();
  recent.note(MEMBER_QQ, now);
  const msg = (text: string) => [{ type: 'text', data: { text } }];
  const opts = { env: 'production', cloudGroups: new Set<string>(), recent, botGroups: [TEST_GROUP], now };
  assert.equal(refusal('send_private_msg', { user_id: MEMBER_QQ, message: msg(replyText) }, opts), undefined);
  assert.equal(refusal('send_private_msg', { user_id: STRANGER_QQ, message: msg(replyText) }, opts), 'not_allowed');
  assert.equal(refusal('send_private_msg', { user_id: MEMBER_QQ, message: msg('普通私聊') }, opts), 'not_allowed');
});

test('perk passphrase: non-member DM is silently denied via live get_group_member_info with redacted logs', async () => {
  const dir = makeTempDir('qqbot-perk-deny-');
  const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
  const key = 'test-connector-key-0123456789abcdef';
  const sharedEnv: Record<string, string> = {
    ENVIRONMENT: 'production',
    CONNECTOR_KEY: key,
    ACCOUNT_SECRET: 'test-account-secret-0123456789abcd',
    PUBLIC_GROUPS: String(TEST_GROUP),
    CLOUD_GROUPS: String(TEST_GROUP),
    ALLOWED_HOSTS: '127.0.0.1',
  };

  let app: Awaited<ReturnType<typeof createAppServer>> | undefined;
  let conn: Awaited<ReturnType<typeof createConnectorServer>> | undefined;
  let relay: ReturnType<typeof connectFakeRelay> | undefined;
  try {
    const dbPath = path.join(dir, 'db', 'qqbot.sqlite');
    const connPort = await freePort();
    app = await createAppServer({
      host: '127.0.0.1',
      port: 0,
      connectorUrl: `http://127.0.0.1:${connPort}`,
      dataDir: dir,
      env: sharedEnv,
      enableCron: false,
      log: (event, data) => logs.push({ event, data }),
    });
    conn = await createConnectorServer({
      host: '127.0.0.1',
      port: connPort,
      appUrl: `http://127.0.0.1:${app.port}`,
      dataDir: dir,
      env: sharedEnv,
      log: (event, data) => logs.push({ event, data }),
    });

    await runPerkPassphraseCli(['set', '--db', dbPath], {
      PERK_PASSPHRASE: TEST_PASSPHRASE,
      PERK_BASE_URL: TEST_BASE_URL,
      PERK_API_KEY: TEST_API_KEY,
    });

    relay = connectFakeRelay(conn.port, key, 'production', frame => {
      if (frame.action === 'get_group_member_info') return { code: CODES.REJECTED, status: 'failed', retcode: 100 };
      return { code: CODES.OK, data: {} };
    });
    await relay.welcome;

    relay.sendDm(1, STRANGER_QQ, TEST_PASSPHRASE);
    await waitFor(() => logs.find(l => l.event === 'perk_claim_denied_not_member'));
    await new Promise(resolve => setTimeout(resolve, 80));

    assert.equal(relay.actions.filter(a => a.action === 'get_group_member_info').length, 1);
    assert.equal(relay.actions.filter(a => a.action === 'send_private_msg').length, 0);

    const logDump = JSON.stringify(logs);
    for (const secret of [TEST_PASSPHRASE, TEST_BASE_URL, TEST_API_KEY, String(STRANGER_QQ)]) {
      assert.equal(logDump.includes(secret), false, `log leaked ${secret}`);
    }
  } finally {
    relay?.close();
    await conn?.close();
    await app?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('perk passphrase: member exact hit delivers raw Base URL & API Key bypassing output-filter/LLM and supports hot clear', async () => {
  const dir = makeTempDir('qqbot-perk-hit-');
  const logs: Array<{ event: string; data: Record<string, unknown> }> = [];
  const key = 'test-connector-key-0123456789abcdef';
  const sharedEnv: Record<string, string> = {
    ENVIRONMENT: 'production',
    CONNECTOR_KEY: key,
    ACCOUNT_SECRET: 'test-account-secret-0123456789abcd',
    PUBLIC_GROUPS: String(TEST_GROUP),
    CLOUD_GROUPS: String(TEST_GROUP),
    ALLOWED_HOSTS: '127.0.0.1',
  };

  let app: Awaited<ReturnType<typeof createAppServer>> | undefined;
  let conn: Awaited<ReturnType<typeof createConnectorServer>> | undefined;
  let relay: ReturnType<typeof connectFakeRelay> | undefined;
  try {
    const dbPath = path.join(dir, 'db', 'qqbot.sqlite');
    const connPort = await freePort();
    app = await createAppServer({
      host: '127.0.0.1',
      port: 0,
      connectorUrl: `http://127.0.0.1:${connPort}`,
      dataDir: dir,
      env: sharedEnv,
      enableCron: false,
      log: (event, data) => logs.push({ event, data }),
    });
    conn = await createConnectorServer({
      host: '127.0.0.1',
      port: connPort,
      appUrl: `http://127.0.0.1:${app.port}`,
      dataDir: dir,
      env: sharedEnv,
      log: (event, data) => logs.push({ event, data }),
    });

    relay = connectFakeRelay(conn.port, key, 'production', frame => {
      if (frame.action === 'get_group_member_info') {
        const params = frame.params as { user_id?: number; group_id?: number };
        if (params.group_id === TEST_GROUP && params.user_id === MEMBER_QQ) {
          return { code: CODES.OK, status: 'ok', retcode: 0, data: { user_id: MEMBER_QQ } };
        }
        return { code: CODES.REJECTED, status: 'failed', retcode: 100 };
      }
      return { code: CODES.OK, status: 'ok', retcode: 0, data: { message_id: 777 } };
    });
    await relay.welcome;

    // Default off: exact passphrase before activation sends nothing and makes no membership lookup.
    relay.sendDm(1, MEMBER_QQ, TEST_PASSPHRASE);
    await waitFor(() => (relay!.acks.includes(1) ? true : undefined));
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(relay.actions.length, 0);

    // Hot-enable via kv_state without restarting either process.
    const setRes = await runPerkPassphraseCli(['set', '--db', dbPath], {
      PERK_PASSPHRASE: TEST_PASSPHRASE,
      PERK_BASE_URL: TEST_BASE_URL,
      PERK_API_KEY: TEST_API_KEY,
      PERK_NOTE: '限时有效，请勿外泄',
    });
    assert.equal(setRes.enabled, true);

    // Non-exact text (trailing space) does not trigger.
    relay.sendDm(2, MEMBER_QQ, `${TEST_PASSPHRASE} `);
    await waitFor(() => (relay!.acks.includes(2) ? true : undefined));
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(relay.actions.length, 0);

    // Exact passphrase DM without group_id hits and sends raw credentials directly.
    relay.sendDm(3, MEMBER_QQ, TEST_PASSPHRASE);
    const sendFrame = await waitFor(() => relay!.actions.find(a => a.action === 'send_private_msg'));
    const params = sendFrame.params as { user_id: number; group_id?: number; message: Array<{ type: string; data: { text: string } }> };
    assert.equal(params.user_id, MEMBER_QQ);
    assert.equal(params.group_id, undefined);
    const sentText = params.message[0]!.data.text;
    assert.ok(sentText.includes(`Base URL: ${TEST_BASE_URL}`));
    assert.ok(sentText.includes(`API Key: ${TEST_API_KEY}`));
    // Confirm output-filter WOULD have redacted the key, proving this path bypasses it.
    assert.ok(filterOutput(sentText).includes('[凭证]'));

    // Host relay accepts this exact outbound action for a recent private sender.
    const recent = new RecentSenders();
    recent.note(MEMBER_QQ, Date.now());
    assert.equal(
      refusal('send_private_msg', params, { env: 'production', cloudGroups: new Set([String(TEST_GROUP)]), recent, botGroups: [TEST_GROUP] }),
      undefined,
    );

    // Zero LLM / conversation / trace writes and zero secret leakage in logs.
    const turns = app.db.prepare('SELECT COUNT(*) AS n FROM conversation_turns').get() as { n: number };
    const traces = app.db.prepare('SELECT COUNT(*) AS n FROM group_agent_traces').get() as { n: number };
    assert.equal(turns.n, 0);
    assert.equal(traces.n, 0);
    const logDump = JSON.stringify(logs);
    assert.ok(logs.some(l => l.event === 'perk_claim_hit'));
    for (const secret of [TEST_PASSPHRASE, TEST_BASE_URL, TEST_API_KEY, String(MEMBER_QQ)]) {
      assert.equal(logDump.includes(secret), false, `log leaked ${secret}`);
    }

    // Hot-disable via CLI takes effect immediately without restart.
    const clearRes = await runPerkPassphraseCli(['clear', '--db', dbPath]);
    assert.equal(clearRes.removed, true);
    const beforeCount = relay.actions.length;
    relay.sendDm(4, MEMBER_QQ, TEST_PASSPHRASE);
    await waitFor(() => (relay!.acks.includes(4) ? true : undefined));
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(relay.actions.length, beforeCount);
  } finally {
    relay?.close();
    await conn?.close();
    await app?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
