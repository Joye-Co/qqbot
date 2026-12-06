import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkTmp } from '../tmp-dir.ts';
import path from 'node:path';
import { connectorConfig, setup } from '../../scripts/connector-setup.js';

test('setup: the environment, ports and groups come from the checkout; a URL for the other environment is refused', () => {
  const random = (n: number) => 'r'.repeat(n);
  const staging = connectorConfig('wss://relay-staging.example.com/connect', { environment: 'staging', groups: [111, '222'] }, random);
  assert.deepEqual(staging, { env: 'staging', url: 'wss://relay-staging.example.com/connect', key: 'r'.repeat(32), napcatToken: 'r'.repeat(24), listenPort: 3301, healthPort: 3302, groups: [111, 222] });
  const prod = connectorConfig('wss://relay.example.com/connect', { groups: [333] }, random);
  assert.equal(prod.env, 'production');
  assert.equal(prod.listenPort, 3201);
  assert.equal('groups' in prod, false);
  assert.throws(() => connectorConfig('wss://relay.example.com/connect', { environment: 'staging', groups: [1] }), /指向的是生产/);
  assert.throws(() => connectorConfig('wss://relay-staging.example.com/connect', {}), /指向的是 staging/);
  assert.throws(() => connectorConfig('https://relay.example.com/connect', {}), /wss/);
  assert.throws(() => connectorConfig('wss://relay-staging.example.com/connect', { environment: 'staging', groups: [] }), /groups/);
  for (const url of [
    'wss://localhost/connect',
    'wss://127.0.0.1/connect',
    'wss://relay-staging.example.com:8443/connect',
    'wss://relay-staging.example.com/connect?x=1',
    'wss://user@relay-staging.example.com/connect',
    'wss://relay-staging.example.com/other',
  ]) {
    assert.throws(() => connectorConfig(url, { environment: 'staging', groups: [1] }), /--url/, url);
  }
});

test('setup: writes connector.json atomically with 0600 and refuses silent overwrite without --force', () => {
  const dir = mkTmp('connector-setup-');
  const file = path.join(dir, 'connector.json');
  const url = 'wss://relay-staging.example.com/connect', cfg = { environment: 'staging', groups: [1] };
  const first = setup({ file, url, cfg });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).key, first.key);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.throws(() => setup({ file, url, cfg }), /已经存在/, 'no silent key change');
  const second = setup({ file, url, cfg, force: true });
  assert.notEqual(second.key, first.key);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).key, second.key);
  assert.deepEqual(fs.readdirSync(dir), ['connector.json'], 'no temp file left behind');
});
