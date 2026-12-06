// Clean single-commit OSS exporter (#111): exports tracked files via `git archive`,
// initializes a fresh main/production git history without private history or gitignored configs,
// and verifies privacy, hygiene, and gitleaks gates on the exported tree.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const FORBIDDEN_CONFIG_RE = /(?:^|\/)(?:config(?:\.local|\.override)?\.json|\.env(?:\.(?!example$|sample$|template$)[^/]+)?)$/;
const FORBIDDEN_DEPLOY_ENV_RE = /(?:^|\/)deploy\/(?:vps|langfuse)\/(?!.*\.(?:example|sample|template)\.env$).+\.env$/;
const FORBIDDEN_REAL_CADDY_RE = /(?:^|\/)deploy\/vps\/Caddyfile\.vps$/;
const FORBIDDEN_WRANGLER_RE = /(?:^|\/)wrangler(?:\.[^/]+)?\.jsonc$/;
const FORBIDDEN_WRANGLER_CACHE_RE = /(?:^|\/)\.wrangler\//;

function git(args, cwd, extra = {}) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', ...extra });
}

function realPathWithMissing(targetPath) {
  const abs = path.resolve(targetPath);
  const parts = [];
  let cur = abs;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    parts.unshift(path.basename(cur));
    cur = parent;
  }
  const base = fs.existsSync(cur) ? fs.realpathSync(cur) : cur;
  return path.join(base, ...parts);
}

function isSameOrInside(parentDir, childDir) {
  const rel = path.relative(parentDir, childDir);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function findForbiddenPaths(paths) {
  const bad = [];
  for (const filePath of paths) {
    if (FORBIDDEN_WRANGLER_CACHE_RE.test(filePath)) {
      bad.push(`forbidden .wrangler cache tracked: ${filePath}`);
      continue;
    }
    if (FORBIDDEN_CONFIG_RE.test(filePath) || FORBIDDEN_DEPLOY_ENV_RE.test(filePath)) {
      bad.push(`forbidden config file tracked: ${filePath}`);
    }
    if (FORBIDDEN_REAL_CADDY_RE.test(filePath)) {
      bad.push(`forbidden real Caddyfile tracked: ${filePath}`);
    }
    if (FORBIDDEN_WRANGLER_RE.test(filePath)) {
      bad.push(`forbidden real wrangler config tracked: ${filePath}`);
    }
  }
  return bad;
}

/** Verifies single-commit structure, branch refs, zero real configs, and tracked parity. */
export function verifyExportedTree(outDir, { expectedPaths = null } = {}) {
  const count = Number(git(['rev-list', '--count', 'HEAD'], outDir).trim());
  if (count !== 1) {
    throw new Error(`Expected exactly 1 commit in exported repo, got ${count}`);
  }
  const mainSha = git(['rev-parse', '--verify', 'refs/heads/main'], outDir).trim();
  const prodSha = git(['rev-parse', '--verify', 'refs/heads/production'], outDir).trim();
  if (mainSha !== prodSha) {
    throw new Error(`Expected main (${mainSha}) and production (${prodSha}) to point to the initial commit`);
  }

  const tracked = git(['ls-files', '-z'], outDir).split('\0').filter(Boolean);
  const trackedSet = new Set(tracked);
  const bad = findForbiddenPaths(tracked);
  if (bad.length) {
    throw new Error(`Exported tree contains forbidden files:\n${bad.join('\n')}`);
  }
  if (Array.isArray(expectedPaths)) {
    const missing = expectedPaths.filter(filePath => !trackedSet.has(filePath));
    if (missing.length) {
      throw new Error(`Exported tree missing force-tracked files:\n${missing.join('\n')}`);
    }
  }
  return { commitCount: count, sha: mainSha, trackedCount: tracked.length };
}

async function auditPrivacy(outDir, { strict, denylistFile }) {
  const args = ['scripts/ci/oss-privacy-check.mjs'];
  if (strict) args.push('--strict');
  if (denylistFile) args.push('--denylist', path.resolve(denylistFile));
  execFileSync(process.execPath, args, { cwd: outDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  if (strict) return { legacyAuditCount: 0 };

  // Also audit `--strict`: every finding must already be explicitly recorded in LEGACY_ALLOWLIST or VPS_CUTOVER_ALLOWLIST.
  const privacyMod = await import(pathToFileURL(path.join(outDir, 'scripts/ci/oss-privacy-check.mjs')).href);
  const allowSet = new Set([
    ...(privacyMod.LEGACY_ALLOWLIST ?? []),
    ...(privacyMod.VPS_CUTOVER_ALLOWLIST ?? []),
  ]);
  const strictRun = spawnSync(process.execPath, [
    'scripts/ci/oss-privacy-check.mjs',
    '--strict',
    ...(denylistFile ? ['--denylist', path.resolve(denylistFile)] : []),
  ], { cwd: outDir, encoding: 'utf8' });

  if (strictRun.status === 0) return { legacyAuditCount: 0 };
  const strictLines = (strictRun.stderr || '').split(/\r?\n/).filter(Boolean);
  const unexpected = strictLines.filter((line) => {
    const file = line.slice(0, line.indexOf(':'));
    return !allowSet.has(file);
  });
  if (unexpected.length) {
    throw new Error(`Unexpected findings in strict privacy audit:\n${unexpected.join('\n')}`);
  }
  return { legacyAuditCount: strictLines.length };
}

function runGitleaks(outDir, { requireGitleaks }) {
  const version = spawnSync('gitleaks', ['version'], { encoding: 'utf8' });
  if (version.error?.code === 'ENOENT' || version.status !== 0) {
    if (requireGitleaks) {
      throw new Error('gitleaks is required (--require-gitleaks) but was not found on PATH');
    }
    return 'skipped';
  }
  const scan = spawnSync('gitleaks', ['git', '--no-banner', '--redact', '.'], {
    cwd: outDir,
    encoding: 'utf8',
  });
  if (scan.status !== 0) {
    throw new Error(`gitleaks failed on exported repo:\n${scan.stderr || scan.stdout}`);
  }
  return 'passed';
}

/** Exports `<ref>` from `sourceDir` into a fresh 1-commit repository at `outDir` and verifies it. */
export async function exportCleanRepo({
  outDir,
  sourceDir = ROOT,
  ref = 'HEAD',
  message = 'Initial public release',
  denylistFile = '',
  apply = false,
  force = false,
  strict = false,
  requireGitleaks = false,
  checkPrivacy = true,
  checkHygiene = true,
  checkGitleaks = true,
} = {}) {
  if (!outDir) throw new Error('Missing required --out <dir>');
  const realSource = fs.realpathSync(sourceDir);
  const realOut = realPathWithMissing(outDir);

  if (isSameOrInside(realSource, realOut) || isSameOrInside(realOut, realSource)) {
    throw new Error(`Refusing --out inside or enclosing source repository: ${outDir}`);
  }

  const refPaths = git(['ls-tree', '-r', '-z', '--name-only', ref], realSource).split('\0').filter(Boolean);
  if (!refPaths.length) {
    throw new Error(`No tracked files found at ref ${ref}`);
  }
  const badSource = findForbiddenPaths(refPaths);
  if (badSource.length) {
    throw new Error(`Source ref ${ref} contains forbidden tracked files:\n${badSource.join('\n')}`);
  }

  if (!apply) {
    return {
      apply: false,
      sourceDir: realSource,
      outDir: realOut,
      ref,
      trackedCount: refPaths.length,
    };
  }

  if (fs.existsSync(realOut)) {
    const existing = fs.readdirSync(realOut);
    if (existing.length > 0 && !force) {
      throw new Error(`Target directory is not empty: ${outDir} (pass --force to replace)`);
    }
    if (force) fs.rmSync(realOut, { recursive: true, force: true });
  }
  fs.mkdirSync(realOut, { recursive: true });

  const tar = execFileSync('git', ['archive', '--format=tar', ref], {
    cwd: realSource,
    maxBuffer: 256 * 1024 * 1024,
  });
  execFileSync('tar', ['-xf', '-', '-C', realOut], { input: tar });

  git(['init', '-b', 'main'], realOut, { stdio: 'ignore' });
  const existingName = spawnSync('git', ['config', 'user.name'], { cwd: realOut, encoding: 'utf8' });
  if (existingName.status !== 0 || !existingName.stdout.trim()) {
    git(['config', 'user.name', 'qqbot-release-bot'], realOut);
  }
  const existingEmail = spawnSync('git', ['config', 'user.email'], { cwd: realOut, encoding: 'utf8' });
  if (existingEmail.status !== 0 || !existingEmail.stdout.trim()) {
    git(['config', 'user.email', 'release@users.noreply.github.com'], realOut);
  }

  // Force-add the exact archived refPaths so force-tracked assets under ignored dirs (e.g. gateway/public/robots.txt) survive.
  git(['add', '--force', '--pathspec-from-file=-', '--pathspec-file-nul'], realOut, {
    input: `${refPaths.join('\0')}\0`,
  });
  git(['commit', '-m', message], realOut, { stdio: 'ignore' });
  git(['branch', 'production'], realOut);

  const treeCheck = verifyExportedTree(realOut, { expectedPaths: refPaths });
  const privacy = checkPrivacy ? await auditPrivacy(realOut, { strict, denylistFile }) : { legacyAuditCount: 0 };
  if (checkHygiene) {
    execFileSync(process.execPath, ['scripts/ci/check-hygiene.mjs'], {
      cwd: realOut,
      encoding: 'utf8',
      env: {
        ...process.env,
        ...(denylistFile ? { OSS_PRIVACY_DENYLIST_FILE: path.resolve(denylistFile) } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  const gitleaks = checkGitleaks ? runGitleaks(realOut, { requireGitleaks }) : 'skipped';

  return {
    apply: true,
    sourceDir: realSource,
    outDir: realOut,
    ref,
    ...treeCheck,
    legacyAuditCount: privacy.legacyAuditCount,
    hygiene: checkHygiene ? 'passed' : 'skipped',
    gitleaks,
  };
}

function parseCliArgs(argv) {
  const opts = {
    outDir: '',
    ref: 'HEAD',
    message: 'Initial public release',
    denylistFile: '',
    apply: false,
    force: false,
    strict: false,
    requireGitleaks: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out' && i + 1 < argv.length) opts.outDir = argv[++i];
    else if (arg.startsWith('--out=')) opts.outDir = arg.slice('--out='.length);
    else if (arg === '--ref' && i + 1 < argv.length) opts.ref = argv[++i];
    else if (arg.startsWith('--ref=')) opts.ref = arg.slice('--ref='.length);
    else if (arg === '--message' && i + 1 < argv.length) opts.message = argv[++i];
    else if (arg.startsWith('--message=')) opts.message = arg.slice('--message='.length);
    else if (arg === '--denylist' && i + 1 < argv.length) opts.denylistFile = argv[++i];
    else if (arg.startsWith('--denylist=')) opts.denylistFile = arg.slice('--denylist='.length);
    else if (arg === '--apply') opts.apply = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--strict') opts.strict = true;
    else if (arg === '--require-gitleaks') opts.requireGitleaks = true;
    else if (arg === '--help' || arg === '-h') {
      throw new Error('Usage: node scripts/oss-export.mjs --out <dir> [--ref HEAD] [--message "..."] [--denylist <path>] [--apply] [--force] [--strict] [--require-gitleaks]');
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const result = await exportCleanRepo(opts);
    if (!result.apply) {
      console.log(`dry-run ok: ref=${result.ref} tracked=${result.trackedCount} -> ${result.outDir} (pass --apply to write)`);
    } else {
      console.log(
        `oss-export ok: sha=${result.sha.slice(0, 12)} commits=${result.commitCount} tracked=${result.trackedCount} ` +
        `legacyAudit=${result.legacyAuditCount} hygiene=${result.hygiene} gitleaks=${result.gitleaks} -> ${result.outDir}`,
      );
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
