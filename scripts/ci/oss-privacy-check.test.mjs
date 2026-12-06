// Offline tests for scripts/ci/oss-privacy-check.mjs (#1751).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LEGACY_ALLOWLIST,
  SAFE_HOME_NAMES,
  VPS_CUTOVER_ALLOWLIST,
  loadDenylistHashes,
  ossPrivacyProblems,
} from './oss-privacy-check.mjs';

const CHECKER_PATH = path.resolve(import.meta.dirname, 'oss-privacy-check.mjs');
const sha256 = value => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
const homeDir = (root, user, sub = 'work') => ['', root, user, sub].join('/') + '/';
const tildeBin = name => '~' + '/bin/' + name;
const loopbackPort = (host, port) => `${host}:${port}`;

test('flags tracked real config files, deploy env files, Caddyfile.vps, and .wrangler cache while allowing examples', () => {
  const problems = ossPrivacyProblems({
    files: [
      { path: 'config.json', text: '{}' },
      { path: 'nested/config.local.json', text: '{}' },
      { path: 'config.override.json', text: '{}' },
      { path: '.env', text: 'SECRET=1' },
      { path: 'sub/.env.production', text: 'SECRET=1' },
      { path: 'deploy/vps/prod.env', text: 'SECRET=1' },
      { path: 'deploy/langfuse/prod.env', text: 'SECRET=1' },
      { path: 'deploy/vps/Caddyfile.vps', text: 'example.com {}' },
      { path: 'gateway/.wrangler/cache/cf.json', text: '{"account":"secret"}' },
      { path: 'config.example.json', text: '{}' },
      { path: 'eval/loop/config.example.json', text: '{}' },
      { path: 'deploy/vps/env.example', text: 'SECRET=placeholder' },
      { path: 'deploy/vps/Caddyfile.example', text: '{$SITE_HOST:example.com} {}' },
      { path: '.env.example', text: 'SECRET=placeholder' },
      { path: '.env.sample', text: 'SECRET=placeholder' },
      { path: '.env.template', text: 'SECRET=placeholder' },
    ],
    strict: true,
    denylistFile: '',
  });

  assert.equal(problems.length, 9, problems.join('\n'));
  assert.match(problems[0], /^config\.json:/);
  assert.match(problems[1], /^nested\/config\.local\.json:/);
  assert.match(problems[2], /^config\.override\.json:/);
  assert.match(problems[3], /^\.env:/);
  assert.match(problems[4], /^sub\/\.env\.production:/);
  assert.match(problems[5], /^deploy\/vps\/prod\.env:/);
  assert.match(problems[6], /^deploy\/langfuse\/prod\.env:/);
  assert.match(problems[7], /^deploy\/vps\/Caddyfile\.vps: tracked real Caddy config/);
  assert.match(problems[8], /^gateway\/\.wrangler\/cache\/cf\.json: tracked \.wrangler cache/);
});

test('flags non-example personal home paths and ~/bin invocations while allowing safe placeholders', () => {
  const safeFiles = SAFE_HOME_NAMES.flatMap(name => [
    { path: `safe-mac-${name}.ts`, text: `const p = "${homeDir('Users', name)}";\n` },
    { path: `safe-linux-${name}.ts`, text: `const p = "${homeDir('home', name)}";\n` },
  ]);

  const problems = ossPrivacyProblems({
    files: [
      ...safeFiles,
      { path: 'src/routes.md', text: 'Visit /home/profile and /home/account for settings.\n' },
      { path: 'src/personal-mac.ts', text: `const p = "${homeDir('Users', 'alice-private', 'repo')}";\n` },
      { path: 'src/personal-linux.ts', text: `const p = "${homeDir('home', 'bob-private', 'app')}";\n` },
      { path: 'scripts/local-run.sh', text: `exec ${tildeBin('sync-notes.sh')}\n` },
    ],
    strict: true,
    denylistFile: '',
  });

  assert.equal(problems.length, 3);
  assert.match(problems[0], /^src\/personal-mac\.ts:1: non-example personal home path/);
  assert.match(problems[1], /^src\/personal-linux\.ts:1: non-example personal home path/);
  assert.match(problems[2], /^scripts\/local-run\.sh:1: personal script invocation/);
});

test('flags hardcoded loopback gateway ports while allowing unrelated ports', () => {
  const problems = ossPrivacyProblems({
    files: [
      { path: 'src/ok.ts', text: 'const url = "http://127.0.0.1:4319/api";\nconst other = ":34250";\n' },
      { path: 'src/gw-a.ts', text: `const url = "http://${loopbackPort('127.0.0.1', '3425')}/v1";\n` },
      { path: 'src/gw-b.ts', text: `const url = "ws://${loopbackPort('localhost', '17322')}/ws";\n` },
      { path: 'src/gw-c.ts', text: `const port = "${loopbackPort('', '17322')}";\n` },
    ],
    strict: true,
    denylistFile: '',
  });

  assert.equal(problems.length, 3);
  assert.match(problems[0], /^src\/gw-a\.ts:1: hardcoded personal loopback gateway port/);
  assert.match(problems[1], /^src\/gw-b\.ts:1: hardcoded personal loopback gateway port/);
  assert.match(problems[2], /^src\/gw-c\.ts:1: hardcoded personal loopback gateway port/);
});

test('excludes lockfiles, SVGs, and binary content from text scanning', () => {
  const badHome = homeDir('Users', 'private-person');
  const problems = ossPrivacyProblems({
    files: [
      { path: 'pnpm-lock.yaml', text: `path: ${badHome}\n` },
      { path: 'sub/package-lock.json', text: `path: ${badHome}\n` },
      { path: 'yarn.lock', text: `path: ${badHome}\n` },
      { path: 'assets/diagram.svg', text: `<svg><!-- ${badHome} --></svg>\n` },
      { path: 'assets/icon.png', text: badHome },
      { path: 'data/blob.txt', text: `bin\0${badHome}` },
    ],
    strict: true,
    denylistFile: '',
  });

  assert.deepEqual(problems, []);
});

test('respects LEGACY_ALLOWLIST in default mode, ignores it in strict mode, and keeps VPS_CUTOVER_ALLOWLIST empty', () => {
  assert.deepEqual(VPS_CUTOVER_ALLOWLIST, []);
  const legacyFile = LEGACY_ALLOWLIST[0];
  const files = [
    { path: legacyFile, text: `const p = "${homeDir('Users', 'legacy-person')}";\n` },
    { path: 'src/brand-new.ts', text: 'const ok = true;\n' },
  ];

  assert.deepEqual(ossPrivacyProblems({ files, strict: false, denylistFile: '' }), []);

  const strictProblems = ossPrivacyProblems({ files, strict: true, denylistFile: '' });
  assert.equal(strictProblems.length, 1);
  assert.match(strictProblems[0], new RegExp(`^${legacyFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:1:`));
});

test('supports optional SHA-256 denylist file without leaking matched keywords', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oss-privacy-denylist-'));
  try {
    const canaryDomain = 'canary-private-host.invalid';
    const canaryNum = '999888777';
    const canaryCorp = 'CanaryCorpInternal';
    const denylistPath = path.join(tmpDir, 'denylist.sha256');
    fs.writeFileSync(
      denylistPath,
      [
        '# synthetic SHA-256 denylist for tests',
        '',
        sha256(canaryDomain),
        `sha256:${sha256(canaryNum)}  # numeric id`,
        sha256(canaryCorp.toLowerCase()),
      ].join('\n'),
      'utf8',
    );

    const loaded = loadDenylistHashes(denylistPath);
    assert.deepEqual(loaded.problems, []);
    assert.equal(loaded.hashes.size, 3);

    const problems = ossPrivacyProblems({
      files: [
        {
          path: 'src/leak.ts',
          text: [
            `const u = "https://${canaryDomain}/api";`,
            `const g = "group_${canaryNum}";`,
            `const c = "worked at ${canaryCorp}";`,
            'const clean = "https://example.com/ok";',
          ].join('\n'),
        },
      ],
      strict: true,
      denylistFile: denylistPath,
    });

    assert.equal(problems.length, 3);
    for (const p of problems) {
      assert.match(p, /^src\/leak\.ts:\d+: matched SHA-256 denylist entry \([0-9a-f]{12}\.\.\.\)$/);
      assert.equal(p.includes(canaryDomain), false);
      assert.equal(p.includes(canaryNum), false);
      assert.equal(p.includes(canaryCorp), false);
    }

    const badPathProblems = ossPrivacyProblems({
      files: [],
      denylistFile: path.join(tmpDir, 'missing.sha256'),
    });
    assert.equal(badPathProblems.length, 1);
    assert.match(badPathProblems[0], /failed to read/);

    const invalidLinePath = path.join(tmpDir, 'bad.sha256');
    fs.writeFileSync(invalidLinePath, 'not-a-sha256-hash\n', 'utf8');
    const invalidProblems = ossPrivacyProblems({
      files: [],
      denylistFile: invalidLinePath,
    });
    assert.equal(invalidProblems.length, 1);
    assert.match(invalidProblems[0], /expected 64-hex SHA-256 digest/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI runs against git ls-files with default, --strict, and OSS_PRIVACY_DENYLIST_FILE', () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oss-privacy-cli-'));
  try {
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    // Put a finding in an allowlisted path to verify default vs --strict.
    const allowlistedPath = LEGACY_ALLOWLIST[0];
    fs.mkdirSync(path.join(repoDir, path.dirname(allowlistedPath)), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, allowlistedPath),
      `export const GW = "http://${loopbackPort('127.0.0.1', '3425')}/v1";\n`,
      'utf8',
    );
    fs.writeFileSync(path.join(repoDir, 'src/clean.ts'), 'export const OK = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });

    const defaultRun = spawnSync(process.execPath, [CHECKER_PATH], {
      cwd: repoDir,
      env: { ...process.env, OSS_PRIVACY_DENYLIST_FILE: '' },
      encoding: 'utf8',
    });
    assert.equal(defaultRun.status, 0, defaultRun.stderr);
    assert.match(defaultRun.stdout, /oss-privacy ok \(2 tracked files checked\)/);

    const strictRun = spawnSync(process.execPath, [CHECKER_PATH, '--strict'], {
      cwd: repoDir,
      env: { ...process.env, OSS_PRIVACY_DENYLIST_FILE: '' },
      encoding: 'utf8',
    });
    assert.equal(strictRun.status, 1);
    assert.match(strictRun.stderr, new RegExp(`^${allowlistedPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:1: hardcoded personal loopback gateway port`));

    const canary = 'cli-canary-secret-token';
    const denylistPath = path.join(repoDir, 'private.sha256');
    fs.writeFileSync(denylistPath, `${sha256(canary)}\n`, 'utf8');
    fs.writeFileSync(path.join(repoDir, 'src/clean.ts'), `export const X = "${canary}";\n`, 'utf8');

    const denylistRun = spawnSync(process.execPath, [CHECKER_PATH], {
      cwd: repoDir,
      env: { ...process.env, OSS_PRIVACY_DENYLIST_FILE: denylistPath },
      encoding: 'utf8',
    });
    assert.equal(denylistRun.status, 1);
    assert.match(denylistRun.stderr, /src\/clean\.ts:1: matched SHA-256 denylist entry/);
    assert.equal(denylistRun.stderr.includes(canary), false);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('this guard implementation, its tests, and harness files pass strict check', () => {
  const problems = ossPrivacyProblems({
    files: [
      'AGENTS.md',
      'CONTRIBUTING.md',
      'README.md',
      'scripts/ci/check-hygiene.mjs',
      'scripts/ci/oss-privacy-check.mjs',
      'scripts/ci/oss-privacy-check.test.mjs',
    ],
    strict: true,
    denylistFile: '',
  });
  assert.deepEqual(problems, []);
});

test('flags tracked wrangler configs and non-placeholder D1 UUIDs', () => {
  const realUuid = '12345678-1234-4234-8234-1234567890ab';
  const nilUuid = '00000000-0000-0000-0000-000000000000';
  const problems = ossPrivacyProblems({
    files: [
      { path: 'gateway/wrangler.jsonc', text: '{"name":"qqbot-dashboard"}\n' },
      { path: 'group-agent/wrangler.staging.jsonc', text: '{"name":"x"}\n' },
      { path: 'gateway/wrangler.example.jsonc', text: '{"database_id": "<your-prod-d1-database-id>"}\n' },
      { path: 'config.example.json', text: `{"database_id": "${nilUuid}"}\n` },
      { path: 'config.sample.json', text: `{"database_id": "${realUuid}"}\n` },
    ],
    strict: true,
    denylistFile: '',
  });
  assert.equal(problems.length, 4, problems.join('\n'));
  assert.match(problems[0], /^gateway\/wrangler\.jsonc: tracked wrangler config/);
  assert.match(problems[1], /^group-agent\/wrangler\.staging\.jsonc: tracked wrangler config/);
  assert.match(problems[2], /^gateway\/wrangler\.example\.jsonc: tracked wrangler config/);
  assert.match(problems[3], /^config\.sample\.json:1: non-placeholder D1 database_id UUID/);
});
