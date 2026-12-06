// Guardrails preventing orphan tests, script sprawl, and src/ source-scraping regressions (#618, #1721).
import {
  BRAIN_PRELOAD_FILES,
  DOCUMENT_PRELOAD_FILES,
  KNOWN_FAILING,
  LIVE_OR_MANUAL_FILES,
  TEST_CALL,
} from './run-suites.mjs';

const TEST_FILE = /^test\/.+\.(?:[cm]?[jt]sx?)$/;
const SCRAPE_TEST_FILE = /^(?:test|dashboard-ui\/test)\/.+\.(?:[cm]?[jt]sx?)$/;
const DOC_SCRAPE_TEST_FILE = /^(?:test|dashboard-ui\/test|gateway\/test|reports\/test|scheduler\/test)\/.+\.(?:[cm]?[jt]sx?)$/;

// Existing helper/fixture modules sitting directly under test/ (frozen allowlist, #1721).
// New shared helpers belong under test/helpers/ or test/fixtures/ rather than bare files in test/.
export const LEGACY_ROOT_TEST_HELPERS = [
  'test/document-fixtures.ts',
  'test/fake-d1.ts',
  'test/mcp-account-fixture.ts',
  'test/mcp-oauth-helper.ts',
  'test/projection-fixture.ts',
  'test/tmp-dir.ts',
];

// Package.json `test:*` scripts are frozen to live/manual/external-repo entrypoints (#1721).
// Offline tests under test/ are auto-discovered by `pnpm test` (`node scripts/ci/run-suites.mjs <filter>`).
export const ALLOWED_TEST_SCRIPTS = [
  'test:release-announcement',
  'test:scheduler',
];

// Existing tests that scrape src/ source text with readFileSync (frozen baseline, #1721).
// New tests should exercise runtime behavior rather than reading src/ text directly.
export const LEGACY_SRC_READ_FILES = [
  'dashboard-ui/test/admin-data-qa.test.ts',
  'dashboard-ui/test/admin-data.test.ts',
  'dashboard-ui/test/admin-group-tab.test.ts',
  'dashboard-ui/test/admin-users.test.ts',
  'dashboard-ui/test/agent-analytics.test.ts',
  'dashboard-ui/test/agent.test.ts',
  'dashboard-ui/test/agui.test.ts',
  'dashboard-ui/test/analytics.test.ts',
  'dashboard-ui/test/architecture-page.test.ts',
  'dashboard-ui/test/discussion-search.test.ts',
  'dashboard-ui/test/foundation.test.ts',
  'dashboard-ui/test/login-cta-placements.test.ts',
  'dashboard-ui/test/mcp-config.test.ts',
  'dashboard-ui/test/model-cost.test.ts',
  'dashboard-ui/test/public-site.test.ts',
  'dashboard-ui/test/tool-cards.test.ts',
  'dashboard-ui/test/topbar-undock.test.ts',
  'dashboard-ui/test/topic-analytics.test.ts',
  'dashboard-ui/test/updates.test.ts',
];

export function orphanTestProblems({ files, checkStaleAllowlist = false }) {
  const helperSet = new Set(LEGACY_ROOT_TEST_HELPERS);
  const fileMap = new Map(files.map(file => [file.path, file]));
  const runnerHandled = new Set([
    ...LIVE_OR_MANUAL_FILES,
    ...Object.keys(KNOWN_FAILING),
    ...DOCUMENT_PRELOAD_FILES,
    ...BRAIN_PRELOAD_FILES,
  ]);
  const problems = [];
  for (const file of files) {
    if (!TEST_FILE.test(file.path) || file.path.endsWith('.d.ts') || typeof file.text !== 'string') continue;
    if (file.path.startsWith('test/fixtures/') || file.path.startsWith('test/helpers/')) continue;
    const hasTest = TEST_CALL.test(file.text);
    if (helperSet.has(file.path)) {
      if (hasTest) problems.push(`${file.path}: listed in LEGACY_ROOT_TEST_HELPERS but calls test(; remove it from LEGACY_ROOT_TEST_HELPERS`);
      continue;
    }
    if (runnerHandled.has(file.path)) continue;
    if (!hasTest) {
      problems.push(`${file.path}: under test/ without node:test test(); wrap assertions in test() or move shared helpers to test/helpers/ or test/fixtures/`);
    }
  }
  if (checkStaleAllowlist) {
    for (const helperPath of LEGACY_ROOT_TEST_HELPERS) {
      if (!fileMap.has(helperPath)) {
        problems.push(`${helperPath}: listed in LEGACY_ROOT_TEST_HELPERS but file does not exist; remove it from LEGACY_ROOT_TEST_HELPERS`);
      }
    }
  }
  return problems;
}

export function testScriptPolicyProblems(scripts) {
  const allowed = new Set(ALLOWED_TEST_SCRIPTS);
  const problems = [];
  for (const name of Object.keys(scripts ?? {})) {
    if (!name.startsWith('test:')) continue;
    if (!allowed.has(name)) {
      problems.push(`package.json: ${name} is not allowed; pnpm test auto-discovers offline tests (use node scripts/ci/run-suites.mjs <file> for targeted runs, #1721)`);
    }
  }
  return problems;
}

export function stripCommentsAndImports(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/^\s*import\s+['"][^'"]+['"]\s*;?/gm, '')
    .replace(/^\s*import\s+(?:type\s+)?(?:\*\s+as\s+\w+|\{[\s\S]*?\}|\w+(?:\s*,\s*(?:\{[\s\S]*?\}|\*\s+as\s+\w+))?)\s+from\s+['"][^'"]+['"]\s*;?/gm, '')
    .replace(/^\s*import\b.*$/gm, '')
    .replace(/\bimport\s*\(\s*['"][^'"]+['"]\s*\)/g, '')
    .replace(/\bmock\.module\s*\(\s*['"][^'"]+['"]/g, '');
}

const SRC_FILE_CALL = /\b(?:readFileSync|URL|join|resolve|read)\s*\([^;\n]*['"`](?:\.\.?\/)*(?:dashboard-ui\/)?src\//;

export function scrapesSrcWithReadFileSync(text) {
  const stripped = stripCommentsAndImports(text);
  return /\breadFileSync\b/.test(stripped) && SRC_FILE_CALL.test(stripped);
}

export function srcReadScrapeProblems({ files, checkStaleAllowlist = false }) {
  const legacySet = new Set(LEGACY_SRC_READ_FILES);
  const fileMap = new Map(files.map(file => [file.path, file]));
  const problems = [];
  for (const file of files) {
    if (!SCRAPE_TEST_FILE.test(file.path) || file.path.endsWith('.d.ts') || typeof file.text !== 'string') continue;
    if (legacySet.has(file.path)) continue;
    if (scrapesSrcWithReadFileSync(file.text)) {
      problems.push(`${file.path}: reads src/ source text with readFileSync; test runtime behavior instead of scraping source files (#1721)`);
    }
  }
  if (checkStaleAllowlist) {
    for (const legacyPath of LEGACY_SRC_READ_FILES) {
      const found = fileMap.get(legacyPath);
      if (!found || typeof found.text !== 'string' || !scrapesSrcWithReadFileSync(found.text)) {
        problems.push(`${legacyPath}: listed in LEGACY_SRC_READ_FILES but no longer scrapes src/ with readFileSync; remove it from LEGACY_SRC_READ_FILES`);
      }
    }
  }
  return problems;
}

// Runtime/published Markdown data that tests are legitimately allowed to read via readFileSync.
const ALLOWED_MD_READ = /(?:^|\/)(?:skills\/jiajia\/SKILL\.md|corpus\/[^'"`\n]+\.md|release-notes\/[^'"`\n]+\.md|dashboard-ui\/release-history\/[^'"`\n]+\.md)$/i;
const MD_READ_CALL = /\b(?:readFileSync|URL|join|resolve|read)\s*\([^;\n)]*['"`]([^'"`\n]*[^./'"`\n]\.md)['"`]/gi;
const REPO_DOC_LITERAL = /['"`]((?:\.\.?\/)*(?:docs\/[^'"`\n]+\.md|\.agents\/skills\/[^'"`\n]+\.md|(?:AGENTS|CONTRIBUTING|CLAUDE|STAGING)\.md|[A-Za-z0-9_-]+\/(?:[A-Za-z0-9_-]+\/)*(?:README|STAGING)\.md))['"`]/g;

export function scrapesDocWithReadFileSync(text) {
  const stripped = stripCommentsAndImports(text);
  if (!/\breadFileSync\b/.test(stripped)) return false;
  for (const match of stripped.matchAll(MD_READ_CALL)) {
    const target = match[1];
    if (!target.startsWith('/') && !/^[a-z]+:/i.test(target) && !ALLOWED_MD_READ.test(target)) return true;
  }
  for (const match of stripped.matchAll(REPO_DOC_LITERAL)) {
    const after = stripped.slice(match.index + match[0].length, match.index + match[0].length + 4);
    if (/^\s*:/.test(after)) continue;
    if (!ALLOWED_MD_READ.test(match[1])) return true;
  }
  return false;
}

export function docScrapeProblems({ files }) {
  const problems = [];
  for (const file of files) {
    if (!DOC_SCRAPE_TEST_FILE.test(file.path) || file.path.endsWith('.d.ts') || typeof file.text !== 'string') continue;
    if (scrapesDocWithReadFileSync(file.text)) {
      problems.push(`${file.path}: reads Markdown documentation with readFileSync; test runtime behavior or config instead of scraping .md docs`);
    }
  }
  return problems;
}
