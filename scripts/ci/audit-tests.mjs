// Periodic CI Check & Test GC diagnostics (#1728): measures test-to-source ratios,
// allowlist debt, @temporary lifecycle tags, subprocess spawners, fragmentation clusters,
// and source-scraping hotspots without external dependencies.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  LEGACY_ROOT_TEST_HELPERS,
  LEGACY_SRC_READ_FILES,
  orphanTestProblems,
  srcReadScrapeProblems,
} from './orphan-tests.mjs';
import { KNOWN_FAILING } from './run-suites.mjs';

const CODE_EXT = /\.(?:[cm]?[jt]sx?|py)$/;
const SUBPROCESS_CALL = /\b(?:spawn|spawnSync|execFile|execFileSync|fork)\s*\(/;
const TEMPORARY_TAG = /\/\/\s*@temporary:\s*(.+)/g;
const REF_PATH = /\b(?:scripts|src|gateway|connector|scheduler|reports|content-webhook|dashboard-ui\/src)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+\b/g;

function countLines(text) {
  if (!text) return 0;
  return text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length;
}

function ratio(testLines, srcLines) {
  return srcLines > 0 ? Number((testLines / srcLines).toFixed(3)) : null;
}

function listTrackedFiles(repoRoot) {
  return execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
}

function prefixOf(filePath, baseDir) {
  const rel = filePath.slice(baseDir.length).replace(/\.test\.[A-Za-z0-9]+$|\.[A-Za-z0-9]+$/, '');
  const base = rel.includes('/') ? rel.split('/')[0] : rel.split('-')[0];
  return base || rel;
}

function topClusters(files, baseDir, minFiles = 6) {
  const counts = new Map();
  for (const file of files) {
    const key = prefixOf(file.path, baseDir);
    const entry = counts.get(key) ?? { prefix: key, files: 0, lines: 0 };
    entry.files += 1;
    entry.lines += file.lines;
    counts.set(key, entry);
  }
  return [...counts.values()]
    .filter(c => c.files >= minFiles)
    .sort((a, b) => b.files - a.files || b.lines - a.lines);
}

/**
 * Compute structured CI Check / Test GC metrics from tracked repository files.
 * @param {{ repoRoot?: string, trackedFiles?: Array<{ path: string, text: string }> }} [options]
 */
export function analyzeTestSuite({ repoRoot = process.cwd(), trackedFiles } = {}) {
  const files = trackedFiles
    ? trackedFiles.map(f => ({ path: f.path, text: f.text, lines: countLines(f.text) }))
    : listTrackedFiles(repoRoot)
      .map(rel => {
        const abs = path.join(repoRoot, rel);
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
        const text = CODE_EXT.test(rel) ? fs.readFileSync(abs, 'utf8') : '';
        return { path: rel, text, lines: CODE_EXT.test(rel) ? countLines(text) : 0 };
      })
      .filter(Boolean);

  const trackedSet = new Set(files.map(f => f.path));
  const codeFiles = files.filter(f => CODE_EXT.test(f.path));

  const bucket = prefix => {
    const matched = codeFiles.filter(f => f.path.startsWith(prefix));
    return {
      files: matched.length,
      lines: matched.reduce((sum, f) => sum + f.lines, 0),
      items: matched,
    };
  };

  const rootSrc = bucket('src/');
  const rootTest = bucket('test/');
  const uiSrc = bucket('dashboard-ui/src/');
  const uiTest = bucket('dashboard-ui/test/');
  const gatewayTest = bucket('gateway/test/');
  const connectorTest = bucket('connector/test/');
  const schedulerTest = bucket('scheduler/test/');
  const reportsTest = bucket('reports/test/');
  const contentWebhookTest = bucket('content-webhook/test/');

  const staleHelpers = orphanTestProblems({ files: rootTest.items, checkStaleAllowlist: true })
    .filter(msg => msg.includes('listed in LEGACY_ROOT_TEST_HELPERS'));
  const staleSrcReads = srcReadScrapeProblems({
    files: [...rootTest.items, ...uiTest.items],
    checkStaleAllowlist: true,
  }).filter(msg => msg.includes('listed in LEGACY_SRC_READ_FILES'));

  const temporary = [];
  const subprocessSpawners = [];
  const tombstoneSignals = [];

  for (const file of [...rootTest.items, ...uiTest.items]) {
    for (const match of file.text.matchAll(TEMPORARY_TAG)) {
      const note = match[1].trim();
      const targetPaths = [...new Set(note.match(REF_PATH) ?? [])];
      const missingTargets = targetPaths.filter(target => !trackedSet.has(target));
      temporary.push({
        file: file.path,
        note,
        targetPaths,
        missingTargets,
        readyToDelete: missingTargets.length > 0,
      });
    }
    if (SUBPROCESS_CALL.test(file.text)) {
      const callMatches = file.text.match(new RegExp(SUBPROCESS_CALL.source, 'g')) ?? [];
      subprocessSpawners.push({
        file: file.path,
        lines: file.lines,
        callSites: callMatches.length,
      });
    }
    if (/\bexistsSync\b/.test(file.text) && /(?:false|!fs\.existsSync)/.test(file.text)) {
      tombstoneSignals.push(file.path);
    }
  }

  subprocessSpawners.sort((a, b) => b.callSites - a.callSites || b.lines - a.lines);

  return {
    volumes: {
      root: {
        srcFiles: rootSrc.files,
        srcLines: rootSrc.lines,
        testFiles: rootTest.files,
        testLines: rootTest.lines,
        testToSrcRatio: ratio(rootTest.lines, rootSrc.lines),
      },
      dashboardUi: {
        srcFiles: uiSrc.files,
        srcLines: uiSrc.lines,
        testFiles: uiTest.files,
        testLines: uiTest.lines,
        testToSrcRatio: ratio(uiTest.lines, uiSrc.lines),
      },
      workers: {
        gatewayTestFiles: gatewayTest.files,
        gatewayTestLines: gatewayTest.lines,
        connectorTestFiles: connectorTest.files,
        connectorTestLines: connectorTest.lines,
        schedulerTestFiles: schedulerTest.files,
        schedulerTestLines: schedulerTest.lines,
        reportsTestFiles: reportsTest.files,
        reportsTestLines: reportsTest.lines,
        contentWebhookTestFiles: contentWebhookTest.files,
        contentWebhookTestLines: contentWebhookTest.lines,
      },
    },
    allowlists: {
      legacySrcReadFiles: {
        total: LEGACY_SRC_READ_FILES.length,
        dashboardUi: LEGACY_SRC_READ_FILES.filter(p => p.startsWith('dashboard-ui/test/')).length,
        root: LEGACY_SRC_READ_FILES.filter(p => p.startsWith('test/')).length,
        stale: staleSrcReads,
      },
      legacyRootTestHelpers: {
        total: LEGACY_ROOT_TEST_HELPERS.length,
        stale: staleHelpers,
      },
      knownFailing: Object.keys(KNOWN_FAILING),
    },
    temporary,
    hotspots: {
      subprocessSpawners,
      tombstoneSignals: tombstoneSignals.sort(),
      rootClusters: topClusters(rootTest.items, 'test/'),
      uiClusters: topClusters(uiTest.items, 'dashboard-ui/test/'),
    },
  };
}

/**
 * Format an audit report as concise Markdown for maintainers and agents running ci-check.
 * @param {ReturnType<typeof analyzeTestSuite>} report
 */
export function formatAuditReport(report) {
  const { root, dashboardUi, workers } = report.volumes;
  const pct = r => (r == null ? 'n/a' : `${(r * 100).toFixed(1)}%`);
  const lines = [
    '# CI Check / Test Audit Report',
    '',
    '## 1. Volume & Test-to-Source Ratio',
    `- root: ${root.testFiles} test files (${root.testLines} lines) vs ${root.srcFiles} src files (${root.srcLines} lines) — ratio ${pct(root.testToSrcRatio)}`,
    `- dashboard-ui: ${dashboardUi.testFiles} test files (${dashboardUi.testLines} lines) vs ${dashboardUi.srcFiles} src files (${dashboardUi.srcLines} lines) — ratio ${pct(dashboardUi.testToSrcRatio)}`,
    `- workers: gateway ${workers.gatewayTestFiles} (${workers.gatewayTestLines}L), connector ${workers.connectorTestFiles} (${workers.connectorTestLines}L), scheduler ${workers.schedulerTestFiles} (${workers.schedulerTestLines}L), reports ${workers.reportsTestFiles} (${workers.reportsTestLines}L), content-webhook ${workers.contentWebhookTestFiles} (${workers.contentWebhookTestLines}L)`,
    '',
    '## 2. Allowlist & Known-Failing Debt',
    `- LEGACY_SRC_READ_FILES: ${report.allowlists.legacySrcReadFiles.total} (dashboard-ui: ${report.allowlists.legacySrcReadFiles.dashboardUi}, root: ${report.allowlists.legacySrcReadFiles.root}, stale: ${report.allowlists.legacySrcReadFiles.stale.length})`,
    `- LEGACY_ROOT_TEST_HELPERS: ${report.allowlists.legacyRootTestHelpers.total} (stale: ${report.allowlists.legacyRootTestHelpers.stale.length})`,
    `- KNOWN_FAILING: ${report.allowlists.knownFailing.length} (${report.allowlists.knownFailing.join(', ') || 'none'})`,
    '',
    `## 3. @temporary Lifecycle Tags (${report.temporary.length})`,
  ];
  if (!report.temporary.length) {
    lines.push('- (none tagged yet)');
  } else {
    for (const item of report.temporary) {
      const flag = item.readyToDelete ? `READY_TO_DELETE (missing: ${item.missingTargets.join(', ')})` : 'active';
      lines.push(`- [${flag}] ${item.file}: ${item.note}`);
    }
  }
  lines.push(
    '',
    '## 4. Hotspots',
    `- Subprocess spawners: ${report.hotspots.subprocessSpawners.length} files (top 5: ${report.hotspots.subprocessSpawners.slice(0, 5).map(s => `${s.file} (${s.lines}L)`).join(', ') || 'none'})`,
    `- Tombstone existsSync=false candidates: ${report.hotspots.tombstoneSignals.length} files`,
    `- Root prefix clusters (>=6 files): ${report.hotspots.rootClusters.map(c => `${c.prefix} (${c.files} files/${c.lines}L)`).join(', ') || 'none'}`,
    `- UI prefix clusters (>=6 files): ${report.hotspots.uiClusters.map(c => `${c.prefix} (${c.files} files/${c.lines}L)`).join(', ') || 'none'}`,
  );
  return lines.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const json = process.argv.includes('--json');
  const report = analyzeTestSuite({ repoRoot: process.cwd() });
  console.log(json ? JSON.stringify(report, null, 2) : formatAuditReport(report));
}
