import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exportCleanRepo, verifyExportedTree } from '../oss-export.mjs';

function makeSyntheticRepo() {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-oss-src-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: src, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Example Test'], { cwd: src });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: src });

  fs.writeFileSync(path.join(src, '.gitignore'), 'config.json\ndeploy/vps/prod.env\ngateway/public/\n');
  fs.writeFileSync(path.join(src, 'README.md'), '# Synthetic Repo\n');
  fs.writeFileSync(path.join(src, 'config.example.json'), '{"admins":[]}\n');
  fs.writeFileSync(path.join(src, 'config.json'), '{"admins":[123456]}\n');
  fs.mkdirSync(path.join(src, 'deploy/vps'), { recursive: true });
  fs.writeFileSync(path.join(src, 'deploy/vps/env.example'), 'SECRET=placeholder\n');
  fs.writeFileSync(path.join(src, 'deploy/vps/prod.env'), 'SECRET=real-local-secret\n');
  fs.mkdirSync(path.join(src, 'gateway/public'), { recursive: true });
  fs.writeFileSync(path.join(src, 'gateway/public/robots.txt'), 'User-agent: *\n');
  execFileSync('git', ['add', '-A'], { cwd: src });
  execFileSync('git', ['add', '--force', 'gateway/public/robots.txt'], { cwd: src });
  execFileSync('git', ['commit', '-m', 'first commit'], { cwd: src, stdio: 'ignore' });
  fs.writeFileSync(path.join(src, 'README.md'), '# Synthetic Repo\nSecond commit history\n');
  execFileSync('git', ['add', 'README.md'], { cwd: src });
  execFileSync('git', ['commit', '-m', 'second commit'], { cwd: src, stdio: 'ignore' });
  return src;
}

test('oss-export creates a clean single-commit main/production repo excluding gitignored configs', async () => {
  const src = makeSyntheticRepo();
  const out = path.join(os.tmpdir(), `qqbot-oss-out-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  try {
    const dry = await exportCleanRepo({ outDir: out, sourceDir: src, apply: false });
    assert.equal(dry.apply, false);
    assert.equal(fs.existsSync(out), false);

    await assert.rejects(
      () => exportCleanRepo({ outDir: path.join(src, 'nested-out'), sourceDir: src, apply: true }),
      /inside or enclosing/,
    );

    const res = await exportCleanRepo({
      outDir: out,
      sourceDir: src,
      apply: true,
      checkPrivacy: false,
      checkHygiene: false,
      checkGitleaks: false,
    });
    assert.equal(res.commitCount, 1);
    assert.equal(fs.existsSync(path.join(out, 'config.json')), false);
    assert.equal(fs.existsSync(path.join(out, 'deploy/vps/prod.env')), false);
    assert.equal(fs.existsSync(path.join(out, 'config.example.json')), true);
    assert.equal(fs.existsSync(path.join(out, 'deploy/vps/env.example')), true);
    const outTracked = execFileSync('git', ['ls-files'], { cwd: out, encoding: 'utf8' });
    assert.match(outTracked, /gateway\/public\/robots\.txt/);

    const verified = verifyExportedTree(out);
    assert.equal(verified.commitCount, 1);
    const branches = execFileSync('git', ['branch'], { cwd: out, encoding: 'utf8' });
    assert.match(branches, /\bmain\b/);
    assert.match(branches, /\bproduction\b/);
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('oss-export CLI rejects missing --out and handles --help cleanly', () => {
  const missing = spawnSync(process.execPath, ['scripts/oss-export.mjs'], { encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Missing required --out/);

  const help = spawnSync(process.execPath, ['scripts/oss-export.mjs', '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 1);
  assert.match(help.stderr, /Usage:/);
});
