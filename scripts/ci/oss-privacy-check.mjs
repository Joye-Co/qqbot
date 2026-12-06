// OSS privacy CI gate (#1751): catches tracked real config files, deploy env secrets,
// .wrangler cache artifacts, non-example personal home paths, ~/bin script calls,
// hardcoded loopback gateway ports, non-placeholder D1 UUIDs, and optional SHA-256 denylists.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SAFE_HOME_NAMES = Object.freeze([
  'example',
  'test-only',
  'your-user',
  'runner',
  'ci',
  'ubuntu',
  'runneradmin',
  'qqbot-deploy',
]);

// Existing tests using synthetic non-standard home placeholders.
// Default `ci:hygiene` skips these; `--strict` reports everything.
export const LEGACY_ALLOWLIST = Object.freeze([
  'test/dashboard-public-links.ts',
  'test/group-agent.ts',
  'test/group-ingest.ts',
  'test/persona-dreaming.ts',
  'test/release-announcement.ts',
]);

// VPS deployment cutover is complete; keep empty export so scripts/oss-export.mjs stays compatible.
export const VPS_CUTOVER_ALLOWLIST = Object.freeze([]);

const TRACKED_CONFIG_RE = /(?:^|\/)(?:config(?:\.local|\.override)?\.json|\.env(?:\.(?!example$|sample$|template$)[^/]+)?)$/;
const TRACKED_DEPLOY_ENV_RE = /(?:^|\/)deploy\/(?:vps|langfuse)\/(?!.*\.(?:example|sample|template)\.env$).+\.env$/;
const TRACKED_REAL_CADDY_RE = /(?:^|\/)deploy\/vps\/Caddyfile\.vps$/;
const TRACKED_REAL_WRANGLER_RE = /(?:^|\/)wrangler(?:\.[^/]+)?\.jsonc$/;
const TRACKED_WRANGLER_CACHE_RE = /(?:^|\/)\.wrangler\//;
const REAL_D1_ID_RE = /"database_id"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i;
const LOCKFILE_RE = /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$/;
const BINARY_EXT_RE = /\.(?:svg|png|jpe?g|gif|webp|ico|bmp|tiff|avif|woff2?|ttf|otf|eot|pdf|zip|gz|tar|tgz|br|wasm|db|sqlite|sqlite3|mp3|mp4|wav|ogg|webm|mov|exe|dll|so|dylib|bin|pyc|class)$/i;
const HOME_PATH_RE = /(?:\/Users|\/home)\/([A-Za-z0-9._-]+)\//g;
const TILDE_BIN_RE = /~\/bin\//;
const LOOPBACK_PORTS = ['3425', '17322'];
const LOOPBACK_PORT_RE = new RegExp(`(?:127\\.0\\.0\\.1|localhost|0\\.0\\.0\\.0)?:(?:${LOOPBACK_PORTS.join('|')})\\b`);
const SHA256_HEX_RE = /^(?:sha256:)?([0-9a-f]{64})$/i;
const TOKEN_RE = /[^\s"'`<>()[\]{},;:=]+/g;
const SUBTOKEN_SPLIT_RE = /[/\\?&#@]+/;
const IDENT_RE = /[A-Za-z0-9._-]+/g;
const DIGITS_RE = /\d{5,}/g;

export function isExcludedContentPath(filePath) {
  return LOCKFILE_RE.test(filePath) || BINARY_EXT_RE.test(filePath);
}

/** Parse a local SHA-256 denylist file (one 64-hex digest per line, `#` comments allowed). */
export function loadDenylistHashes(filePath) {
  const hashes = new Set();
  const problems = [];
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    problems.push(`OSS_PRIVACY_DENYLIST_FILE (${filePath}): failed to read (${err.code ?? err.message})`);
    return { hashes, problems };
  }
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const cleaned = lines[i].replace(/#.*$/, '').trim();
    if (!cleaned) continue;
    const m = SHA256_HEX_RE.exec(cleaned);
    if (!m) {
      problems.push(`OSS_PRIVACY_DENYLIST_FILE (${filePath}:${i + 1}): expected 64-hex SHA-256 digest`);
      continue;
    }
    hashes.add(m[1].toLowerCase());
  }
  return { hashes, problems };
}

function addCandidate(out, value) {
  if (!value) return;
  out.add(value);
  const lower = value.toLowerCase();
  if (lower !== value) out.add(lower);
}

function extractDenylistCandidates(line) {
  const out = new Set();
  for (const m of line.matchAll(TOKEN_RE)) {
    const token = m[0];
    addCandidate(out, token);
    if (SUBTOKEN_SPLIT_RE.test(token)) {
      for (const part of token.split(SUBTOKEN_SPLIT_RE)) addCandidate(out, part);
    }
  }
  for (const m of line.matchAll(IDENT_RE)) addCandidate(out, m[0]);
  for (const m of line.matchAll(DIGITS_RE)) out.add(m[0]);
  return out;
}

function matchDenylistDigest(candidate, targetHashes, hashCache) {
  let hit = hashCache.get(candidate);
  if (hit !== undefined) return hit;
  const digest = crypto.createHash('sha256').update(candidate, 'utf8').digest('hex');
  hit = targetHashes.has(digest) ? digest : null;
  hashCache.set(candidate, hit);
  return hit;
}

export function listTrackedFiles(rootDir = process.cwd()) {
  return execFileSync('git', ['ls-files', '-z'], { cwd: rootDir, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
}

function readTrackedText(rootDir, filePath) {
  const absPath = path.resolve(rootDir, filePath);
  if (!fs.existsSync(absPath)) return null;
  const stat = fs.statSync(absPath);
  if (!stat.isFile()) return null;
  const buf = fs.readFileSync(absPath);
  if (buf.includes(0)) return null;
  return buf.toString('utf8');
}

export function ossPrivacyProblems({
  files,
  rootDir = process.cwd(),
  strict = false,
  allowlist = [...LEGACY_ALLOWLIST, ...VPS_CUTOVER_ALLOWLIST],
  denylistHashes = null,
  denylistFile = process.env.OSS_PRIVACY_DENYLIST_FILE,
} = {}) {
  const problems = [];
  const entries = files ?? listTrackedFiles(rootDir);
  const allowSet = new Set(allowlist);
  const safeHomes = new Set(SAFE_HOME_NAMES);

  let targetHashes = null;
  if (denylistHashes) {
    targetHashes = new Set([...denylistHashes].map(h => String(h).toLowerCase()));
  } else if (typeof denylistFile === 'string' && denylistFile.trim()) {
    const loaded = loadDenylistHashes(denylistFile.trim());
    problems.push(...loaded.problems);
    targetHashes = loaded.hashes.size ? loaded.hashes : null;
  }
  const hashCache = targetHashes ? new Map() : null;

  for (const entry of entries) {
    const filePath = typeof entry === 'string' ? entry : entry.path;
    if (!strict && allowSet.has(filePath)) continue;

    if (TRACKED_WRANGLER_CACHE_RE.test(filePath)) {
      problems.push(`${filePath}: tracked .wrangler cache artifact must not be committed to git`);
      continue;
    }

    if (TRACKED_CONFIG_RE.test(filePath) || TRACKED_DEPLOY_ENV_RE.test(filePath)) {
      problems.push(`${filePath}: tracked real/local config file must not be committed to git`);
    }

    if (TRACKED_REAL_CADDY_RE.test(filePath)) {
      problems.push(`${filePath}: tracked real Caddy config must not be committed (use deploy/vps/Caddyfile.example)`);
    }

    if (TRACKED_REAL_WRANGLER_RE.test(filePath)) {
      problems.push(`${filePath}: tracked wrangler config must not be committed`);
    }

    if (isExcludedContentPath(filePath)) continue;

    let text;
    if (typeof entry === 'string') {
      text = readTrackedText(rootDir, filePath);
      if (text === null) continue;
    } else {
      if (typeof entry.text !== 'string' || entry.text.includes('\0')) continue;
      text = entry.text;
    }

    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineNo = i + 1;

      for (const m of line.matchAll(HOME_PATH_RE)) {
        if (!safeHomes.has(m[1])) {
          problems.push(`${filePath}:${lineNo}: non-example personal home path "${m[0]}"`);
        }
      }

      if (TILDE_BIN_RE.test(line)) {
        problems.push(`${filePath}:${lineNo}: personal script invocation using ~/bin`);
      }

      const portMatch = LOOPBACK_PORT_RE.exec(line);
      if (portMatch) {
        problems.push(`${filePath}:${lineNo}: hardcoded personal loopback gateway port "${portMatch[0]}"`);
      }

      const d1Match = REAL_D1_ID_RE.exec(line);
      if (d1Match && d1Match[1] !== '00000000-0000-0000-0000-000000000000') {
        problems.push(`${filePath}:${lineNo}: non-placeholder D1 database_id UUID must not be committed`);
      }

      if (targetHashes) {
        const reported = new Set();
        for (const candidate of extractDenylistCandidates(line)) {
          const matched = matchDenylistDigest(candidate, targetHashes, hashCache);
          if (matched && !reported.has(matched)) {
            reported.add(matched);
            problems.push(`${filePath}:${lineNo}: matched SHA-256 denylist entry (${matched.slice(0, 12)}...)`);
          }
        }
      }
    }
  }

  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  let strict = false;
  let denylistFile = process.env.OSS_PRIVACY_DENYLIST_FILE;
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--strict') {
      strict = true;
    } else if (arg === '--denylist' && i + 1 < args.length) {
      denylistFile = args[++i];
    } else if (arg.startsWith('--denylist=')) {
      denylistFile = arg.slice('--denylist='.length);
    } else {
      console.error(`Unknown option: ${arg}\nUsage: node scripts/ci/oss-privacy-check.mjs [--strict] [--denylist <path>]`);
      process.exit(2);
    }
  }

  const files = listTrackedFiles(process.cwd());
  const problems = ossPrivacyProblems({ files, strict, denylistFile });
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  console.log(`oss-privacy ok (${files.length} tracked files checked${strict ? ', strict' : ''})`);
}
