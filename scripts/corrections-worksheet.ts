/**
 * 整理待整理的修正（#1156）。
 *
 *   pnpm exec tsx scripts/corrections-worksheet.ts worksheet [--env staging|production] [--db <sqlite>] [--out <新目录>]  读本地 SQLite，写整理工作表
 *   pnpm exec tsx scripts/corrections-worksheet.ts worksheet --input <rows.json> [--out <新目录>]                         不连库，读导出的行
 *   pnpm exec tsx scripts/corrections-worksheet.ts deletes --manifest <目录>/manifest.json --input <目录>/rows.json       只打印 DELETE
 *   … --print-command                                                                                                     只打印只读 sqlite3 命令
 *
 * 只读本地 SQLite（`node:sqlite` 只读打开，单条 SELECT）。这个脚本从不写库：deletes 只把语句打印出来，由维护者核对后自己执行。
 * 工作表写进仓库外一个新建的目录（默认在系统临时目录下），里面有修正原文，不要提交、不要贴进 Issue。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PERSONA_BLOCKS } from '../src/persona.js';
import { MAX_PENDING_RULES } from '../src/corrections-text.js';
import { openLocalSqlDb, resolveSqlitePath, type SqliteEnv } from '../src/db/local-db.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export class WorksheetRefused extends Error {}

export interface PendingRow { id: string; t: string; text: string; kind: string }

export interface WorksheetArgs {
  mode: 'worksheet' | 'deletes';
  env: SqliteEnv;
  production: boolean;
  db?: string;
  input?: string;
  out?: string;
  manifest?: string;
  printCommand: boolean;
}

export function parseArgs(argv: readonly string[]): WorksheetArgs {
  const [mode, ...rest] = argv;
  if (mode !== 'worksheet' && mode !== 'deletes') throw new WorksheetRefused('第一个参数是 worksheet 或 deletes');
  const out: WorksheetArgs = { mode, env: 'staging', production: false, printCommand: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const value = () => { const v = rest[++i]; if (!v || v.startsWith('--')) throw new WorksheetRefused(`${a} 后面要有值`); return v; };
    if (a === '--production') { out.env = 'production'; out.production = true; }
    else if (a === '--env') {
      const env = value();
      if (env !== 'staging' && env !== 'production') throw new WorksheetRefused('--env 只能是 staging 或 production');
      out.env = env;
      out.production = env === 'production';
    }
    else if (a === '--db') out.db = path.resolve(value());
    else if (a === '--print-command') out.printCommand = true;
    else if (a === '--input') out.input = path.resolve(value());
    else if (a === '--out') out.out = path.resolve(value());
    else if (a === '--manifest') out.manifest = path.resolve(value());
    else throw new WorksheetRefused(`未知参数：${a}`);
  }
  if (mode === 'deletes' && !out.manifest) throw new WorksheetRefused('deletes 要给 --manifest <manifest.json>');
  if (mode === 'deletes' && out.out) throw new WorksheetRefused('deletes 只打印，不写文件');
  return out;
}

/** The one read. Every kind, so the sheet also shows rows a maintainer parked as 'fact'. */
export const SELECT_PENDING = 'SELECT id, t, text, kind FROM group_corrections ORDER BY t, id';
/** Before 0052 (no kind column): every row is a rule. */
const SELECT_LEGACY = 'SELECT id, t, text FROM group_corrections ORDER BY t, id';

const ID = /^[0-9a-f]{32}$/;

/** Rows from `--input`: a plain array, or JSON results wrapper ([{ results: [...] }]). */
export function parseRows(json: unknown): PendingRow[] {
  const list = Array.isArray(json) && json.length && Array.isArray((json[0] as { results?: unknown })?.results) ? (json[0] as { results: unknown[] }).results : json;
  if (!Array.isArray(list)) throw new WorksheetRefused('输入不是行的数组');
  return list.map((row: any) => {
    if (!row || !ID.test(String(row.id)) || typeof row.t !== 'string' || typeof row.text !== 'string') throw new WorksheetRefused('输入里有不认识的行（要有 id、t、text）');
    return { id: row.id, t: row.t, text: row.text, kind: row.kind === 'fact' ? 'fact' : 'rule' };
  });
}

/** NFKC, lower case, no spaces or punctuation: what two near-copies of a rule still share. */
export function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function bigrams(text: string): Map<string, number> {
  const chars = [...text];
  const out = new Map<string, number>();
  for (let i = 0; i + 1 < chars.length; i++) { const g = chars[i] + chars[i + 1]; out.set(g, (out.get(g) ?? 0) + 1); }
  return out;
}

/** Dice coefficient over character bigrams of the normalized texts; 1 when one contains the other. */
export function similarity(a: string, b: string): number {
  const x = normalize(a), y = normalize(b);
  if (!x || !y) return 0;
  if (x.includes(y) || y.includes(x)) return 1;
  const gx = bigrams(x), gy = bigrams(y);
  let shared = 0;
  for (const [g, n] of gx) shared += Math.min(n, gy.get(g) ?? 0);
  const total = [...gx.values()].reduce((s, n) => s + n, 0) + [...gy.values()].reduce((s, n) => s + n, 0);
  return total ? (2 * shared) / total : 0;
}

export const DUPLICATE_AT = 0.6;

export function likelyDuplicates(rows: readonly PendingRow[], at = DUPLICATE_AT): { a: PendingRow; b: PendingRow; score: number }[] {
  const pairs: { a: PendingRow; b: PendingRow; score: number }[] = [];
  for (let i = 0; i < rows.length; i++) for (let j = i + 1; j < rows.length; j++) {
    const score = similarity(rows[i]!.text, rows[j]!.text);
    if (score >= at) pairs.push({ a: rows[i]!, b: rows[j]!, score });
  }
  return pairs.sort((p, q) => q.score - p.score);
}

/** Persona sections whose text already contains the rule (after normalizing). */
export function inPersona(text: string): string[] {
  const want = normalize(text);
  if (want.length < 6) return [];
  return PERSONA_BLOCKS.flatMap(block => block.sections).filter(s => normalize(s.text).includes(want) || (s.cloud && normalize(s.cloud).includes(want))).map(s => s.id);
}

const quote = (text: string) => text.split('\n').map(line => `> ${line}`).join('\n');

export function worksheet(rows: readonly PendingRow[], source: string, now = new Date()): string {
  const rules = rows.filter(r => r.kind === 'rule');
  const parked = rows.filter(r => r.kind !== 'rule');
  const index = new Map(rows.map((r, i) => [r.id, i + 1]));
  const dups = likelyDuplicates(rules);
  const lines: string[] = [
    '# 待整理修正的工作表',
    '',
    `生成于 ${now.toISOString()}，来源：${source}。待整理的行为规则 ${rules.length} 条（上限 ${MAX_PENDING_RULES}，到了上限 save_correction 会拒绝新的规则）${parked.length ? `，另有 ${parked.length} 条 kind=fact 的行（不进提示词）` : ''}。`,
    '',
    '这份文件有修正原文，只在本机看，不要提交、不要贴进 Issue 或 PR。',
    '',
    '## 怎么整理',
    '',
    '1. 逐条看下面的规则：稳定、以后一直要遵守的，改进 `src/persona.ts` 对应的节（下面列了各节的 id）；重复的合成一条；互相冲突的问 Joye 留哪个；其实是事实的，请管理员在群里用 save_correction（kind=fact）重记一次，或者用 save_to_corpus 收录。',
    '2. 开一个改 `src/persona.ts` 的 PR，按模板写清合进了哪几条，跑回答评测（#1153）对比改前改后。',
    '3. PR 合入、部署之后，把合进人设或已经重记的 id 写进同目录的 `manifest.json` 的 `promoted`，运行 `pnpm exec tsx scripts/corrections-worksheet.ts deletes --manifest <这个目录>/manifest.json --input <这个目录>/rows.json`，核对打印出来的 DELETE，再自己执行。bot 一分钟内跟着删掉本地那份。',
    '',
    '## 待整理的行为规则',
    '',
  ];
  if (!rules.length) lines.push('（没有）', '');
  for (const r of rules) {
    const hits = inPersona(r.text);
    lines.push(`### ${index.get(r.id)}. \`${r.id}\``, '', `记于 ${r.t.slice(0, 10)}，${[...r.text].length} 字${hits.length ? `；人设里已经有同样的话：${hits.map(id => `\`${id}\``).join('、')}` : ''}`, '', quote(r.text), '');
  }
  lines.push('## 可能重复的规则', '', `按去掉空白和标点后的字符二元组算相似度（Dice），不低于 ${DUPLICATE_AT} 或一条包含另一条时列出。只是提示，要人看。`, '');
  if (!dups.length) lines.push('（没有）', '');
  for (const d of dups) lines.push(`- ${index.get(d.a.id)} 和 ${index.get(d.b.id)}：${d.score.toFixed(2)}（\`${d.a.id}\` / \`${d.b.id}\`）`);
  if (dups.length) lines.push('');
  if (parked.length) {
    lines.push('## kind=fact 的行', '', '这些不进提示词，也不同步到 bot。确认已经收进学习库后，一样写进 `promoted` 删掉。', '');
    for (const r of parked) lines.push(`### ${index.get(r.id)}. \`${r.id}\``, '', quote(r.text), '');
  }
  lines.push('## 现在的人设各节', '', '`src/persona.ts` 的 `PERSONA_BLOCKS`。云上群只拼本轮工具用得上的节；有云上措辞的节两种都列出。', '');
  for (const block of PERSONA_BLOCKS) {
    lines.push(`### ${block.id}${block.heading ? `（${block.heading}）` : ''}`, '');
    for (const s of block.sections) {
      lines.push(`- \`${s.id}\`${s.tools ? `（云上只在有 ${s.tools.join(' / ')} 时）` : ''}${s.cloud === null ? '（云上不用）' : ''}`, '', quote(s.text), '');
      if (s.cloud) lines.push('  云上的措辞：', '', quote(s.cloud), '');
    }
  }
  return lines.join('\n');
}

/** The manifest's ids, checked. With the rows read, an id that is not there is refused (a typo would delete nothing). */
export function deleteStatements(manifest: unknown, rows?: readonly PendingRow[]): string[] {
  const promoted = (manifest as { promoted?: unknown })?.promoted;
  if (!Array.isArray(promoted) || !promoted.length) throw new WorksheetRefused('manifest.json 要有非空的 promoted 数组');
  const ids = [...new Set(promoted.map(String))];
  const bad = ids.filter(id => !ID.test(id));
  if (bad.length) throw new WorksheetRefused(`这些不是修正的 id（32 位十六进制）：${bad.slice(0, 5).join('、')}`);
  if (rows) {
    const known = new Set(rows.map(r => r.id));
    const missing = ids.filter(id => !known.has(id));
    if (missing.length) throw new WorksheetRefused(`这些 id 不在读到的行里：${missing.slice(0, 5).join('、')}`);
  }
  return ids.map(id => `DELETE FROM group_corrections WHERE id = '${id}';`);
}

/** Reads pending corrections directly from a local SQLite database in read-only mode. */
export function readPendingRows(dbPath: string): PendingRow[] {
  const local = openLocalSqlDb(dbPath, { readOnly: true });
  try {
    let rawRows: unknown[];
    try {
      rawRows = local.raw.prepare(SELECT_PENDING).all().map(r => ({ ...r }));
    } catch (err) {
      if (err instanceof Error && /no such column: kind/i.test(err.message)) {
        rawRows = local.raw.prepare(SELECT_LEGACY).all().map(r => ({ ...r }));
      } else {
        throw err;
      }
    }
    return parseRows(rawRows);
  } finally {
    local.close();
  }
}

/** A new directory outside the repository: the sheet holds correction text. */
export function outputDir(requested: string | undefined, now = new Date()): string {
  const dir = requested ?? path.join(os.tmpdir(), `qqbot-corrections-${now.toISOString().replace(/[:.]/g, '-')}`);
  const rel = path.relative(root, dir);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) throw new WorksheetRefused('工作表有修正原文，输出目录要在仓库外面');
  if (fs.existsSync(dir)) throw new WorksheetRefused(`输出目录已经存在：${dir}。换一个新目录`);
  return dir;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dbPath = resolveSqlitePath({ db: args.db, env: args.env });
  if (args.printCommand) {
    console.log(`sqlite3 -readonly -json ${/\s/.test(dbPath) ? `"${dbPath}"` : dbPath} "${SELECT_PENDING}"`);
    return;
  }
  const rows = args.input ? parseRows(JSON.parse(fs.readFileSync(args.input, 'utf8'))) : (args.mode === 'worksheet' ? readPendingRows(dbPath) : undefined);
  if (args.mode === 'deletes') {
    const statements = deleteStatements(JSON.parse(fs.readFileSync(args.manifest!, 'utf8')), rows);
    console.log(`-- ${statements.length} 条，SQLite ${dbPath}。这个脚本不执行；核对后写进一个 .sql 文件，用 sqlite3 ${dbPath} < <文件> 执行。`);
    for (const line of statements) console.log(line);
    return;
  }
  const dir = outputDir(args.out);
  fs.mkdirSync(dir, { recursive: false, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'worksheet.md'), worksheet(rows!, args.input ? path.basename(args.input) : `${dbPath}（只读）`), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify({ promoted: [] }, null, 2)}\n`, { mode: 0o600 });
  // The rows as read, so `deletes --input` checks the manifest against them.
  fs.writeFileSync(path.join(dir, 'rows.json'), `${JSON.stringify(rows, null, 1)}\n`, { mode: 0o600 });
  const rules = rows!.filter(r => r.kind === 'rule').length;
  console.log(`已写 ${path.join(dir, 'worksheet.md')}：待整理的规则 ${rules} 条（上限 ${MAX_PENDING_RULES}），可能重复 ${likelyDuplicates(rows!.filter(r => r.kind === 'rule')).length} 对。`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => {
    console.error(e instanceof WorksheetRefused ? `停下：${e.message}` : e instanceof Error ? e.message.slice(0, 300) : 'corrections-worksheet failed');
    process.exitCode = 1;
  });
}
