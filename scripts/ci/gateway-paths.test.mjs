// Locks the gateway job's path skip (#675). Hygiene runs this file, so the lock
// still runs when the gateway job itself is skipped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseWorkflowYaml } from './workflow-yaml.mjs';
import {
  GATEWAY_JOB_ROOTS,
  GATEWAY_PATHS,
  gatewayChecksNeeded,
  gatewayEntryFiles,
  gatewayJobRuns,
  gatewayPathHit,
  scanGatewayDependencies,
} from './gateway-paths.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const workflow = readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');

test('gateway path list is exactly the scanned dependency set', () => {
  assert.deepEqual(GATEWAY_PATHS, [
    'gateway/',
    'monitor/',
    'connector/',
    'content-webhook/',
    'reports/',
    'scheduler/',
    'src/admin-metrics/',
    'src/analytics/snapshot.ts',
    'src/analytics/umami-summary.ts',
    'src/accounts/',
    'src/conversation/',
    'src/db/',
    'src/forms/',
    'src/knowledge-gap/channels.ts',
    'src/knowledge-gap/ignore.ts',
    'src/knowledge-gap/no-answer.ts',
    'src/knowledge-gap/partial-miss.ts',
    'src/knowledge-gap/signals.ts',
    'src/knowledge-gap/weekly.ts',
    'src/sessions/',
    'src/observability/',
    'src/web-agent/',
    'src/contributors/levels.ts',
    'src/contributors/my-level.ts',
    'src/contributors/public-levels.ts',
    'src/dashboard/attribution-core.ts',
    'src/dashboard/exact-text.ts',
    'src/dashboard/interview-insights.ts',
    'src/dashboard/login-limit.ts',
    'src/dashboard/nicknames.ts',
    'src/dashboard/present.ts',
    'src/dashboard/public-links.ts',
    'src/dashboard/public-sanitizer.ts',
    'src/dashboard/qa-permalink.ts',
    'src/dashboard/search-query.ts',
    'src/dashboard/secret-key.ts',
    'src/entries/admin-query.ts',
    'src/entries/topic-place.ts',
    'src/entries/write-sql.ts',
    'src/answer-feedback-rules.js',
    'src/control-command-rules.js',
    'src/fortune-mute.js',
    'src/group-trigger.js',
    'src/interview-intent.js',
    'src/model-aliases.js',
    'src/rate-limit.js',
    'src/release-announcement-protocol.js',
    'src/repeat-streak.js',
    'src/report-calendar.ts',
    'src/site-knowledge.ts',
    'src/support/reports.ts',
    'src/tinyfish-api.ts',
    'src/topics/rules.ts',
    'src/backup-model.ts',
    'src/group-agent/gateway.ts',
    'src/group-agent/model-availability.ts',
    'src/provider-error.ts',
    'src/deepseek-official.ts',
    'src/group-agent/catalog.ts',
    'src/model-settings.ts',
    'src/knowledge-gaps.ts',
    'src/mcp/usage-stats.ts',
    'src/redaction.ts',
    'src/token-estimate.ts',
    'src/link-digest/normalize.ts',
    'src/link-digest/page.ts',
    'src/link-digest/store.ts',
    'src/context-assembly.ts',
    'src/shadow-context.ts',
    'src/turn-time.ts',
    'src/profiles/facts.ts',
    'src/weekly-picks/draft.ts',
    'src/vercel-gateway.ts',
    'src/google-ai-studio.ts',
    'src/meta-muse.ts',
    'dashboard-ui/index.html',
    'dashboard-ui/site-images.ts',
    'group-agent/wrangler.example.jsonc',
    'skills/jiajia/SKILL.md',
    'package.json',
    'pnpm-lock.yaml',
    '.github/workflows/ci.yml',
  ]);
});

test('scanned imports and reads stay inside the locked paths', () => {
  const scan = scanGatewayDependencies(root, workflow);
  assert.deepEqual(scan.unresolved, []);
  assert.deepEqual(scan.dynamic, [
    'gateway/scripts/check-worker-bundle.mjs readFileSync: path.join(gateway, \'..\', \'package.json\')',
    'gateway/scripts/check-worker-bundle.mjs readFileSync: path.join(gateway, \'package.json\')',
    'gateway/scripts/static-output.mjs readFileSync: path.join(root, \'index.html\')',
    'gateway/scripts/static-output.mjs readFileSync: path.join(root, \'robots.txt\')',
    'gateway/scripts/static-output.mjs readFileSync: path.join(root, \'updates.html\')',
    'gateway/test/copilot-runtime.test.js readFileSync: path.join(here, "../migrations", file)',
  ]);
  // edge-ask.ts is in the worker graph. The job does not pnpm install, but a
  // lockfile change can still change those packages, so the root lockfile stays.
  // #1391: @ag-ui/client, @copilotkit/runtime/v2 and rxjs resolve from gateway/pnpm-lock.yaml,
  // which the gateway/ root already covers.
  assert.deepEqual(scan.bare, [
    '@ag-ui/client',
    '@copilotkit/runtime/v2',
    '@earendil-works/pi-agent-core',
    '@earendil-works/pi-ai',
    '@earendil-works/pi-ai/api/openai-completions',
    'rxjs',
  ]);
  const uncovered = scan.files.filter(file => !gatewayPathHit(file));
  assert.deepEqual(uncovered, []);
  for (const prefix of GATEWAY_PATHS) {
    if (prefix === 'pnpm-lock.yaml') continue;
    if (prefix.endsWith('/')) assert.ok(scan.files.some(file => file.startsWith(prefix)), prefix);
    else assert.ok(scan.files.includes(prefix), prefix);
  }
  assert.equal(scan.files.includes('src/environment.ts'), false);
  assert.equal(scan.entries.some(file => file.startsWith('connector/host/')), false);
  assert.ok(scan.entries.includes('connector/test/group-gate.test.js'));
  assert.deepEqual(GATEWAY_JOB_ROOTS, [
    'gateway/',
    'monitor/',
    'connector/',
    'content-webhook/',
    'reports/',
    'scheduler/',
  ]);
});

test('gateway job commands are the scan entries', () => {
  const entries = gatewayEntryFiles(workflow, root);
  assert.ok(entries.some(file => file.startsWith('gateway/test/') && file.endsWith('.test.js')));
  assert.ok(entries.includes('gateway/scripts/check-d1-migrations.mjs'));
  assert.ok(entries.some(file => file.startsWith('scheduler/test/') && file.endsWith('.test.js')));
  assert.equal(entries.some(file => file.includes('..')), false);
  // #1391: the gateway dependency install is not an entry, and an unknown command still fails.
  assert.ok(gatewayJobRuns(workflow).some(r => /pnpm@\S+ install --frozen-lockfile/.test(r.run)));
  const install = 'working-directory: gateway\n        run: npx --yes pnpm@10.34.5 install --frozen-lockfile --ignore-scripts';
  assert.ok(workflow.includes(install));
  assert.throws(() => gatewayEntryFiles(workflow.replace(install, install.replace('install', 'mystery')), root), /unclassified/);
});

const cases = [
  ['UI source skips', 'pull_request', ['dashboard-ui/src/App.tsx'], false],
  ['UI lockfile skips', 'pull_request', ['dashboard-ui/pnpm-lock.yaml'], false],
  ['UI shell is read by qa-ssr and runs', 'pull_request', ['dashboard-ui/index.html'], true],
  ['site image list is read and runs', 'pull_request', ['dashboard-ui/site-images.ts'], true],
  ['unrelated src skips', 'pull_request', ['src/brain.ts'], false],
  ['group-files directory skips', 'pull_request', ['src/group-files/protocol.js'], false],
  ['group-files look-alike skips', 'pull_request', ['src/group-files-runtime.ts'], false],
  ['sessions import runs', 'pull_request', ['src/sessions/segment-objects.js'], true],
  ['conversation import runs', 'pull_request', ['src/conversation/state-sql.ts'], true],
  ['accounts import runs', 'pull_request', ['src/accounts/login.ts'], true],
  ['admin metrics import runs', 'pull_request', ['src/admin-metrics/qa.ts'], true],
  ['analytics snapshot import runs', 'pull_request', ['src/analytics/snapshot.ts'], true],
  ['report calendar import runs', 'pull_request', ['src/report-calendar.ts'], true],
  ['web-agent import runs', 'pull_request', ['src/web-agent/edge-http.ts'], true],
  ['connector test imports run', 'pull_request', ['src/group-trigger.js', 'src/model-aliases.js', 'src/rate-limit.js'], true],
  ['host-only file skips', 'pull_request', ['src/group-agent/object.ts'], false],
  ['other dashboard file skips', 'pull_request', ['src/dashboard/cloud-reports.ts'], false],
  ['site knowledge import runs', 'pull_request', ['src/site-knowledge.ts'], true],
  ['tinyfish api import runs', 'pull_request', ['src/tinyfish-api.ts'], true],
  ['entry write-sql import runs', 'pull_request', ['src/entries/write-sql.ts'], true],
  ['other entry file skips', 'pull_request', ['src/entries/cloud-picks.ts'], false],
  ['mcp usage stats import runs', 'pull_request', ['src/mcp/usage-stats.ts'], true],
  ['root manifest runs', 'pull_request', ['package.json'], true],
  ['root lockfile runs', 'pull_request', ['pnpm-lock.yaml'], true],
  ['nested package.json is the package root', 'pull_request', ['scheduler/package.json'], true],
  ['workflow runs', 'pull_request', ['.github/workflows/ci.yml'], true],
  ['other workflow skips', 'pull_request', ['.github/workflows/dashboard.yml'], false],
  ['group Worker wrangler read runs (#851)', 'pull_request', ['group-agent/wrangler.example.jsonc'], true],
  ['dashboard http skips', 'pull_request', ['test/dashboard-http.ts'], false],
  ['other test skips', 'pull_request', ['test/brain.ts'], false],
  ['empty change list runs', 'pull_request', [], true],
  ['unknown change list runs', 'pull_request', null, true],
  ['push runs', 'push', ['src/brain.ts'], true],
  ['schedule runs', 'schedule', ['dashboard-ui/src/App.tsx'], true],
  ['manual dispatch runs', 'workflow_dispatch', ['src/brain.ts'], true],
  ['missing event runs', undefined, ['src/brain.ts'], true],
];
for (const [name, event, files, needed] of cases) {
  test(name, () => {
    const result = gatewayChecksNeeded({ event, files });
    assert.equal(result.needed, needed);
    assert.ok(result.reason);
  });
}

test('a skipped gateway job keeps the required check name', () => {
  const doc = parseWorkflowYaml(workflow);
  assert.equal(doc.on.pull_request ?? null, null);
  assert.equal(doc.jobs.gateway.name, 'gateway');
  assert.equal(doc.jobs.gateway.needs, 'changes');
  assert.match(doc.jobs.gateway.if, /!cancelled\(\)/);
  assert.match(doc.jobs.gateway.if, /needs\.changes\.outputs\.gateway != 'false'/);
  assert.equal(doc.jobs.changes.outputs.gateway, '${{ steps.scope.outputs.gateway }}');
  assert.equal(doc.jobs.changes.outputs.backend, '${{ steps.scope.outputs.backend }}');
  const runs = doc.jobs.gateway.steps.filter(step => step.run).map(step => step.run);
  assert.ok(runs.some(r => /^node --test(?: --test-concurrency=\d+)? test\/\*\.test\.js$/.test(r)));
  assert.ok(runs.includes('node scripts/check-d1-migrations.mjs'));
  assert.ok(runs.includes('node --test scheduler/test/*.test.js'));
  const files = gatewayEntryFiles(workflow, root);
  assert.ok(files.some(f => f.startsWith('gateway/test/')), 'flags on node --test do not break entry discovery');
});
