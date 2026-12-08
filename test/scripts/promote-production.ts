import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  DEFAULT_STAGING_VERSION_URL,
  fetchStagingStatus,
  gitIn,
  planPromotion,
  promote,
  type Git,
} from '../../scripts/promote-production.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promote-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

/** A bare "origin" and a clone with main pushed; every check runs against real git. */
function repo() {
  const dir = fs.mkdtempSync(path.join(root, 'r-'));
  const origin = path.join(dir, 'origin.git'), work = path.join(dir, 'work');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, work], { stdio: 'ignore' });
  const git = gitIn(work);
  git('config', 'user.email', 'test@example.org');
  git('config', 'user.name', 'test');
  git('config', 'commit.gpgsign', 'false');
  git('checkout', '-q', '-b', 'main');
  const commit = (msg: string) => {
    git('commit', '-q', '--allow-empty', '-m', msg);
    return git('rev-parse', 'HEAD');
  };
  const remote = (ref: string) => execFileSync('git', ['rev-parse', ref], { cwd: origin, encoding: 'utf8' }).trim();
  return { git, commit, remote };
}

function versionFetch(payload: () => { status?: number; body?: unknown; throwError?: Error }) {
  const calls: { url: string; headers: Headers }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    const next = payload();
    if (next.throwError) throw next.throwError;
    return new Response(typeof next.body === 'string' ? next.body : JSON.stringify(next.body), {
      status: next.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetchImpl, calls };
}

const quiet = { log: () => {} };

test('first promotion needs --create; then fast-forwards to the commit staging /api/version reports', async () => {
  const r = repo();
  const a = r.commit('a'), b = r.commit('b');
  r.git('push', '-q', 'origin', 'main');
  let serving = a;
  const { fetchImpl, calls } = versionFetch(() => ({
    body: { commit: serving, deployedAt: '2026-11-19T00:00:00.000Z', migrations: { expected: 40, missing: 0 } },
  }));

  await assert.rejects(
    promote({ git: r.git, fetchImpl, apply: true, ...quiet }),
    /--create/,
  );
  assert.deepEqual(
    await promote({ git: r.git, fetchImpl, create: true, apply: true, ...quiet }),
    { from: null, to: a },
  );
  assert.equal(calls[0].url, DEFAULT_STAGING_VERSION_URL);
  assert.equal(r.remote('refs/heads/production'), a);

  serving = b;
  const lines: string[] = [];
  assert.deepEqual(
    await promote({ git: r.git, stagingUrl: 'https://staging.example.test', fetchImpl, apply: true, log: l => lines.push(l) }),
    { from: a, to: b },
  );
  assert.equal(calls[2].url, 'https://staging.example.test/api/version');
  assert.equal(r.remote('refs/heads/production'), b);
  assert.ok(lines.some(l => l.includes('包含 1 个提交')));
  await assert.rejects(
    promote({ git: r.git, fetchImpl, apply: true, ...quiet }),
    /已经是/,
  );
});

test('without --yes nothing is pushed', async () => {
  const r = repo();
  const a = r.commit('a');
  r.git('push', '-q', 'origin', 'main');
  const { fetchImpl } = versionFetch(() => ({ body: { commit: a } }));
  await promote({ git: r.git, fetchImpl, create: true, ...quiet });
  assert.throws(() => r.remote('refs/heads/production'));
});

test('fetchStagingStatus validates 40-hex commit, migrations.missing === 0, HTTP/JSON, and custom headers', async () => {
  const sha = 'A'.repeat(40);
  const { fetchImpl, calls } = versionFetch(() => ({
    body: { commit: sha, deployedAt: '2026-11-19T00:00:00Z', migrations: { expected: 10, missing: 0 } },
  }));
  const status = await fetchStagingStatus('https://staging.example.test/api/version', fetchImpl, {
    'X-Custom-Check': 'ok-1',
  });
  assert.equal(status.commit, 'a'.repeat(40));
  assert.equal(status.migrations?.missing, 0);
  assert.equal(calls[0].headers.get('x-custom-check'), 'ok-1');

  await assert.rejects(
    fetchStagingStatus(DEFAULT_STAGING_VERSION_URL, versionFetch(() => ({ body: { commit: sha.toLowerCase(), migrations: { expected: 10, missing: 2 } } })).fetchImpl, {}),
    /D1 迁移落后 2 个/,
  );
  for (const bad of [
    { body: { commit: 'abc' } },
    { body: { commit: '' } },
    { body: '<html>login</html>' },
    { status: 403, body: { error: 'forbidden' } },
    { throwError: new Error('network down') },
  ]) {
    await assert.rejects(
      fetchStagingStatus(DEFAULT_STAGING_VERSION_URL, versionFetch(() => bad).fetchImpl, {}),
    );
  }
});

test('refuses unless staging runs the target; --skip-staging-check bypasses /api/version while keeping fast-forward checks', async () => {
  const r = repo();
  const a = r.commit('a'), b = r.commit('b');
  r.git('push', '-q', 'origin', 'main');
  const { fetchImpl } = versionFetch(() => ({ body: { commit: a } }));

  await promote({ git: r.git, fetchImpl, create: true, apply: true, ...quiet });
  await assert.rejects(
    promote({ git: r.git, fetchImpl, target: b, apply: true, ...quiet }),
    /staging 当前运行的是/,
  );

  let fetched = 0;
  const neverFetch: typeof fetch = async () => {
    fetched++;
    throw new Error('must not be called');
  };
  assert.deepEqual(
    await promote({ git: r.git, fetchImpl: neverFetch, skipStagingCheck: true, target: b, apply: true, ...quiet }),
    { from: a, to: b },
  );
  assert.equal(fetched, 0);
  assert.equal(r.remote('refs/heads/production'), b);
});

test('refuses a commit that is not on origin/main, and anything but a fast-forward', async () => {
  const r = repo();
  const a = r.commit('a');
  r.git('push', '-q', 'origin', 'main');
  await promote({ git: r.git, fetchImpl: versionFetch(() => ({ body: { commit: a } })).fetchImpl, create: true, apply: true, ...quiet });

  r.git('checkout', '-q', '-b', 'side');
  const side = r.commit('side');
  await assert.rejects(
    promote({ git: r.git, fetchImpl: versionFetch(() => ({ body: { commit: side } })).fetchImpl, apply: true, ...quiet }),
    /不在 origin\/main 上/,
  );

  r.git('push', '-q', 'origin', `${side}:refs/heads/production`, '--force');
  r.git('checkout', '-q', 'main');
  const b = r.commit('b');
  r.git('push', '-q', 'origin', 'main');
  await assert.rejects(
    promote({ git: r.git, fetchImpl: versionFetch(() => ({ body: { commit: b } })).fetchImpl, apply: true, ...quiet }),
    /不是快进/,
  );
  assert.equal(r.remote('refs/heads/production'), side);
});

test('an unknown target is refused before anything else', () => {
  const r = repo();
  const a = r.commit('a');
  r.git('push', '-q', 'origin', 'main');
  const git: Git = r.git;
  assert.throws(
    () => planPromotion(git, { commit: a }, { target: 'f'.repeat(40), create: true }),
    /找不到提交/,
  );
});
