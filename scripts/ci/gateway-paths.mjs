// Paths that can change the result of the CI gateway job (#675).
// The job runs plain `node --test` (no TypeScript loader) for gateway, monitor,
// connector, content-webhook, reports and scheduler, plus the local D1 migration
// check. A pull request skips that job only when none of these paths changed.
// Skipping uses the job `if`, so the required check name `gateway` still passes.
// Push, schedule, manual runs, and an unknown or empty file list always run it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Directory prefixes end with '/'. Anything else is one file.
// Job roots cover every file those packages contain. The src entries are the
// value-import closure of the job (static and dynamic, type-only imports
// omitted) plus files the tests read. connector/host tests are not in this
// job; they run under test:connector-host. src/edge/agent-base.ts is not loaded
// by this job, and src/edge/group-handoff-port.ts is type-only, so neither is
// listed. pnpm-lock.yaml is included because the worker graph imports packages
// named in the root manifest.
export const GATEWAY_PATHS = [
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
];

export const GATEWAY_JOB_ROOTS = GATEWAY_PATHS.filter(p => p.endsWith('/') && !p.startsWith('src/'));

export function gatewayPathHit(file) {
  return GATEWAY_PATHS.some(prefix => prefix.endsWith('/') ? file.startsWith(prefix) : file === prefix);
}

export function gatewayChecksNeeded({ event, files }) {
  if (event !== 'pull_request') return { needed: true, reason: `event ${event ?? '(none)'} always runs gateway` };
  if (!Array.isArray(files)) return { needed: true, reason: 'changed files unknown' };
  if (!files.length) return { needed: true, reason: 'no changed files found' };
  const hit = files.filter(gatewayPathHit);
  if (hit.length) return { needed: true, reason: `${hit.length} gateway path(s), e.g. ${hit[0]}` };
  return { needed: false, reason: `none of ${files.length} changed path(s) is a gateway dependency` };
}

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function stripComments(src) {
  let out = '';
  let i = 0;
  let mode = 'code';
  while (i < src.length) {
    const two = src.slice(i, i + 2);
    if (mode === 'code') {
      if (two === '//') { mode = 'line'; i += 2; continue; }
      if (two === '/*') { mode = 'block'; i += 2; continue; }
      if (src[i] === "'" || src[i] === '"' || src[i] === '`') { mode = src[i]; out += src[i]; i++; continue; }
      out += src[i];
      i++;
      continue;
    }
    if (mode === 'line') {
      if (src[i] === '\n') { mode = 'code'; out += '\n'; }
      i++;
      continue;
    }
    if (mode === 'block') {
      if (two === '*/') { mode = 'code'; i += 2; continue; }
      if (src[i] === '\n') out += '\n';
      i++;
      continue;
    }
    out += src[i];
    if (src[i] === '\\') { out += src[i + 1] ?? ''; i += 2; continue; }
    if (src[i] === mode) mode = 'code';
    i++;
  }
  return out;
}

function typeOnlyImport(clause) {
  const text = clause.trim();
  if (/^type\b/.test(text)) return true;
  const braces = text.match(/\{([\s\S]*)\}/);
  if (!braces) return false;
  const parts = braces[1].split(',').map(part => part.trim()).filter(Boolean);
  return parts.length > 0 && parts.every(part => /^type\b/.test(part));
}

function resolveSpecifier(fromFile, spec, root) {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(root, path.dirname(fromFile), spec);
  const candidates = [base];
  if (!path.extname(spec)) {
    for (const ext of ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.mts']) candidates.push(base + ext);
    candidates.push(path.join(base, 'index.js'), path.join(base, 'index.ts'));
  }
  if (spec.endsWith('.js')) {
    const stem = base.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`);
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return path.relative(root, candidate).split(path.sep).join('/');
  }
  return undefined;
}

function splitArgs(inner) {
  const args = [];
  let current = '';
  let depth = 0;
  let quote = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      current += ch;
      if (ch === '\\') { current += inner[++i] ?? ''; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; current += ch; continue; }
    if (ch === '(') { depth++; current += ch; continue; }
    if (ch === ')') { depth--; current += ch; continue; }
    if (ch === ',' && depth === 0) { args.push(current.trim()); current = ''; continue; }
    current += ch;
  }
  if (current.trim()) args.push(current.trim());
  return args;
}

function asList(value) {
  if (value == null) return null;
  return Array.isArray(value) ? value : [value];
}

function fanJoin(parts) {
  const lists = parts.map(part => Array.isArray(part) ? part : [part]);
  if (lists.some(list => list.some(item => typeof item !== 'string'))) return null;
  return lists.reduce((acc, list) => acc.flatMap(prefix => list.map(item => prefix.concat(item))), [[]])
    .map(items => path.join(...items));
}

// What the gateway job actually executes, taken from the workflow so a new
// step cannot drift away from this scan.
export function gatewayJobRuns(workflowText) {
  const start = workflowText.search(/^  gateway:\n/m);
  if (start < 0) throw new Error('ci.yml has no gateway job');
  const rest = workflowText.slice(start);
  const next = rest.slice(1).search(/\n  [A-Za-z0-9_-]+:/);
  const job = next < 0 ? rest : rest.slice(0, next + 1);
  const runs = [];
  const steps = job.split(/\n {6}- /).slice(1);
  for (const step of steps) {
    let cwd = '';
    let run = '';
    for (const line of step.split('\n')) {
      const wd = line.match(/^ {8}working-directory: (\S+)/);
      const command = line.match(/^ {8}run: (.*)$/);
      if (wd) cwd = wd[1];
      if (command) run = command[1];
    }
    if (run) runs.push({ cwd, run });
  }
  if (!runs.length) throw new Error('gateway job has no run steps');
  return runs;
}

export function gatewayEntryFiles(workflowText, root) {
  const files = [];
  for (const { cwd, run } of gatewayJobRuns(workflowText)) {
    const tests = run.match(/^node --test (.+)$/);
    const script = run.match(/^node (\S+\.mjs)$/);
    // #1391: a dependency install reads no repo source file, so it is not a scan entry.
    if (/^npx --yes pnpm@\S+ install --frozen-lockfile --ignore-scripts$/.test(run)) continue;
    if (tests) {
      for (const token of tests[1].split(/\s+/)) {
        if (!token || token.startsWith('-')) continue;
        const dir = path.join(root, cwd, path.dirname(token));
        const base = path.basename(token);
        const re = new RegExp(`^${base.replace(/\./g, '\\.').replace(/\*/g, '[^/]*')}$`);
        for (const name of fs.readdirSync(dir)) {
          if (!re.test(name)) continue;
          files.push(path.join(cwd, path.dirname(token), name).split(path.sep).join('/').replace(/^\//, ''));
        }
      }
    } else if (script) {
      files.push(path.join(cwd, script[1]).split(path.sep).join('/').replace(/^\//, ''));
    } else {
      throw new Error(`unclassified gateway run: ${run}`);
    }
  }
  return files;
}

function objectKeys(text, name) {
  const marker = `const ${name} = {`;
  const at = text.indexOf(marker);
  if (at < 0) return null;
  let depth = 0;
  let quote = '';
  const bodyStart = at + marker.length - 1;
  let end = -1;
  for (let i = bodyStart; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end < 0) return null;
  const body = text.slice(bodyStart + 1, end);
  return [...body.matchAll(/(?:^|[,{]\s*)['"]([^'"]+)['"]\s*:/g)].map(match => match[1]);
}

function evalExpr(expr, scope, root) {
  const text = expr.trim().replace(/;$/, '');
  const quoted = text.match(/^(['"])([\s\S]*)\1$/);
  if (quoted) return quoted[2];
  const template = text.match(/^`([^`$]*)\$\{(\w+)\}`$/);
  if (template) {
    const values = scope.get(template[2]);
    const list = asList(values);
    if (!list || list.some(item => typeof item !== 'string')) return null;
    return list.map(item => template[1] + item);
  }
  if (text === 'import.meta.dirname' || text === 'import.meta.url') return scope.get(text);
  if (scope.has(text)) return scope.get(text);
  const join = text.match(/^path\.join\(([\s\S]*)\)$/);
  if (join) {
    const parts = splitArgs(join[1]).map(arg => evalExpr(arg, scope, root));
    if (parts.some(part => part == null)) return null;
    const joined = fanJoin(parts);
    return joined && joined.length === 1 ? joined[0] : joined;
  }
  const dirname = text.match(/^path\.dirname\(([\s\S]*)\)$/);
  if (dirname) {
    const inner = evalExpr(dirname[1], scope, root);
    return typeof inner === 'string' ? path.dirname(inner) : null;
  }
  const fromUrl = text.match(/^fileURLToPath\(([\s\S]*)\)$/);
  if (fromUrl) {
    const inner = evalExpr(fromUrl[1], scope, root);
    return typeof inner === 'string' ? fileURLToPath(inner) : null;
  }
  const url = text.match(/^new URL\(([\s\S]*)\)$/);
  if (url) {
    const args = splitArgs(url[1]);
    if (args[1]?.trim() !== 'import.meta.url') return null;
    const rel = evalExpr(args[0], scope, root);
    const list = asList(rel);
    if (!list) return null;
    const base = scope.get('import.meta.url');
    const out = list.map(item => fileURLToPath(new URL(item, base)));
    return out.length === 1 ? out[0] : out;
  }
  const readdir = text.match(/^(?:fs\.)?readdirSync\(([\s\S]*)\)$/);
  if (readdir) {
    const dir = evalExpr(readdir[1], scope, root);
    if (typeof dir !== 'string' || !fs.existsSync(dir)) return null;
    return fs.readdirSync(dir);
  }
  const entries = text.match(/^Object\.entries\((\w+)\)$/);
  if (entries) return objectKeys(scope.get('__source') ?? '', entries[1]);
  const array = text.match(/^\[([\s\S]*)\]$/);
  if (array) {
    const items = splitArgs(array[1]).map(arg => evalExpr(arg, scope, root));
    if (items.some(item => typeof item !== 'string')) return null;
    return items;
  }
  return null;
}

function rememberConsts(text, scope, root) {
  for (const match of text.matchAll(/^const\s+(\w+)\s*=\s*(.+)$/gm)) {
    const value = evalExpr(match[2], scope, root);
    if (typeof value === 'string') scope.set(match[1], value);
  }
}

function readBalanced(text, start) {
  let depth = 0;
  let quote = '';
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0 && ch === ')') return { expr: text.slice(start, i), end: i };
      depth--;
    }
  }
  return null;
}

function callsOf(text, name) {
  const out = [];
  const needle = `${name}(`;
  let from = 0;
  while (from < text.length) {
    const at = text.indexOf(needle, from);
    if (at < 0) break;
    if (/\bfunction\s+$/.test(text.slice(Math.max(0, at - 20), at))) { from = at + needle.length; continue; }
    const open = at + needle.length - 1;
    let depth = 0;
    let quote = '';
    let end = -1;
    for (let i = open; i < text.length; i++) {
      const ch = text[i];
      if (quote) {
        if (ch === '\\') { i++; continue; }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) { end = i; break; }
      }
    }
    if (end < 0) break;
    out.push({ args: text.slice(open + 1, end), at });
    from = end + 1;
  }
  return out;
}

function loopLocals(text, scope, root) {
  const loops = [];
  const re = /for\s*\(\s*const\s+(?:\[\s*(\w+)\s*,[^\]]*\]|(\w+))\s+of\s+/g;
  for (const match of text.matchAll(re)) {
    const binding = match[1] || match[2];
    const read = readBalanced(text, match.index + match[0].length);
    if (!read) continue;
    const values = evalExpr(read.expr, scope, root);
    if (!Array.isArray(values) || values.some(item => typeof item !== 'string')) continue;
    const after = text.slice(read.end + 1);
    const brace = after.match(/^\s*\{/);
    if (!brace) continue;
    const bodyStart = read.end + 1 + brace.index + brace[0].length;
    let depth = 0;
    let quote = '';
    let bodyEnd = -1;
    for (let i = bodyStart - 1; i < text.length; i++) {
      const ch = text[i];
      if (quote) {
        if (ch === '\\') { i++; continue; }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) { bodyEnd = i; break; }
      }
    }
    if (bodyEnd < 0) continue;
    const local = new Map(scope);
    local.set(binding, values);
    loops.push({ start: bodyStart, end: bodyEnd, local });
  }
  return loops;
}

function recordRead(abs, root, found, unresolved, where) {
  if (typeof abs !== 'string') {
    unresolved.push(`${where}: not a path`);
    return;
  }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    unresolved.push(`${where}: missing ${abs}`);
    return;
  }
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    unresolved.push(`${where}: outside repo ${rel}`);
    return;
  }
  found.add(rel.split(path.sep).join('/'));
}

function readsOf(file, text, root) {
  const found = new Set();
  const unresolved = [];
  const dynamic = [];
  const absFile = path.join(root, file);
  const scope = new Map();
  scope.set('__source', text);
  scope.set('import.meta.dirname', path.dirname(absFile));
  scope.set('import.meta.url', pathToFileURL(absFile).href);
  rememberConsts(text, scope, root);

  // A helper whose parameter is the only unknown part of a URL read. Call sites
  // are resolved; the helper body is not a second dependency.
  const wrappers = new Map();
  for (const match of text.matchAll(/function\s+(\w+)\s*\(\s*(\w+)\s*\)\s*\{([\s\S]*?)\n\}/g)) {
    if (match[3].includes(`readFileSync(new URL(${match[2]}, import.meta.url)`)) wrappers.set(match[1], match[2]);
  }

  const loops = loopLocals(text, scope, root);

  function scopesAt(index) {
    const matches = loops.filter(loop => index >= loop.start && index <= loop.end).map(loop => loop.local);
    return matches.length ? matches : [scope];
  }

  function take(expr, where, asUrl, index) {
    const snippet = expr.replace(/\s+/g, ' ').slice(0, 140);
    let resolved = false;
    for (const local of scopesAt(index)) {
      const value = evalExpr(expr, local, root);
      const list = asList(value);
      if (!list || list.some(item => typeof item !== 'string')) continue;
      resolved = true;
      const base = scope.get('import.meta.url');
      for (const item of list) {
        const abs = asUrl ? fileURLToPath(new URL(item, base)) : item;
        recordRead(abs, root, found, unresolved, where);
      }
    }
    if (!resolved) dynamic.push(`${where}: ${snippet}`);
  }

  for (const call of callsOf(text, 'readFileSync')) {
    const expr = splitArgs(call.args)[0] ?? '';
    // Wrapper bodies forward their parameter; the call sites below are the reads.
    if ([...wrappers.values()].some(param => expr.includes(`(${param},`) || expr.includes(`(${param})`))) continue;
    take(expr, `${file} readFileSync`, false, call.at);
  }
  for (const name of wrappers.keys()) {
    for (const call of callsOf(text, name)) take(splitArgs(call.args)[0] ?? '', `${file} ${name}`, true, call.at);
  }
  return { found, unresolved, dynamic };
}

// Files the gateway job can load or read. Relative imports are followed,
// including dynamic import(). Type-only imports are not. Bare specifiers are
// returned separately; they are why the root lockfile stays on the path list.
export function scanGatewayDependencies(root = repoRoot, workflowText = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8')) {
  const entries = gatewayEntryFiles(workflowText, root);
  const seen = new Set();
  const bare = new Set();
  const unresolved = [];
  const dynamic = [];
  const queue = [...entries];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const abs = path.join(root, file);
    if (!fs.existsSync(abs)) {
      unresolved.push(`missing entry ${file}`);
      continue;
    }
    const text = stripComments(fs.readFileSync(abs, 'utf8'));
    const specs = new Set();
    for (const match of text.matchAll(/\b(?:import|export)\s+([\s\S]*?)\sfrom\s+['"]([^'"]+)['"]/g)) {
      if (!typeOnlyImport(match[1])) specs.add(match[2]);
    }
    for (const match of text.matchAll(/\bimport\s+['"]([^'"]+)['"]/g)) specs.add(match[1]);
    for (const match of text.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.add(match[1]);
    for (const spec of specs) {
      if (spec.startsWith('node:') || spec.startsWith('data:') || spec.startsWith('file:')) continue;
      if (!spec.startsWith('.')) { bare.add(spec); continue; }
      const resolved = resolveSpecifier(file, spec, root);
      if (resolved === undefined) unresolved.push(`${file} import ${spec}`);
      else if (resolved) queue.push(resolved);
    }
    const reads = readsOf(file, text, root);
    for (const read of reads.found) seen.add(read);
    unresolved.push(...reads.unresolved);
    dynamic.push(...reads.dynamic);
  }
  return {
    files: [...seen].sort(),
    bare: [...bare].sort(),
    unresolved,
    dynamic: [...new Set(dynamic)].sort(),
    entries: entries.sort(),
  };
}
