/**
 * 网站使用记录的每日核心数和每周汇总（#438）。
 *
 *   pnpm exec tsx scripts/analytics-weekly.ts day  [--date YYYY-MM-DD] [--json out.json] [--db <sqlite>]   当天（默认今天到现在）
 *   pnpm exec tsx scripts/analytics-weekly.ts week [--date YYYY-MM-DD] [--json out.json] [--db <sqlite>]   周一到周日（默认上一个完整周）
 *
 * 由 Claude 项目的「夹夹每晚日报」定时任务调用：每天把 day 的输出写进开发日报的数据小节，周一再把
 * week 的输出写进 Notion。Markdown 打到标准输出，--json 另存一份给管理后台（#265）。
 *
 * 需要 UMAMI_URL、UMAMI_USERNAME、UMAMI_PASSWORD（umami 只读账号）。缺任何一个就报错退出，不出空汇总。
 * UMAMI_WEBSITE_ID 默认是正式站。ANALYTICS_EXCLUDE_ACCOUNTS 是逗号分隔的账号 id（内部测试账号），
 * 这些账号的事件不计入任何数字。
 *
 * 给出 --db、QQBOT_SQLITE_PATH 或 QQBOT_DATA_DIR 时，把同一份汇总 upsert 进本地 SQLite 的 analytics_snapshots（#1092）。
 * 没设时仍写出 --json 和标准输出，并在标准错误说明快照没写入，退出码 0。
 * --snapshot（#1661）是定时任务：没设 SQLite 路径则退出码 1，不能把没写入当成成功。
 * day 且没给 --date 时写上一个完整的墨尔本日。--if-due 在不是墨尔本周一时退出 0（仍先检查目标路径）。
 * 写入失败则退出码 1。
 */
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { openLocalSqlDb, type LocalSqlDb } from '../src/db/local-db.js';
import { gapIgnoreFromEnv } from '../src/knowledge-gap/ignore.js';
import { gapWeekSql, weekOf } from '../src/knowledge-gap/weekly.js';
import { lastFullWeek, readMcpWindow, readSkillDownloads, renderMcpMarkdown, renderSkillDownloads } from '../src/mcp/usage-stats.js';
import {
  SnapshotTargetError, assertSnapshotTarget, scheduledSnapshotDay, scheduledWeekDue, snapshotSqlitePath, upsertSnapshot,
} from '../src/analytics/snapshot.js';
import {
  MissingCredentials, REPORT_TIME_ZONE, collectRows, renderMarkdown, reportRange, snapshotFromSummary, snapshotNoteForRange, summarize, umamiConfig, umamiSource, type Period,
} from '../src/analytics/umami-summary.js';

/** #1200: 周表只在 week 周期写：词、次数、周次。 */
function writeGapTerms(local: LocalSqlDb | null, summary: ReturnType<typeof summarize>): void {
  if (summary.period !== 'week' || !local) return;
  const week = weekOf(summary.from);
  const sqlText = gapWeekSql(week, summary.search.zeroTerms.map((t) => ({ term: t.term, count: t.count })), gapIgnoreFromEnv(process.env));
  if (!sqlText.trim()) {
    console.error(`零结果词周表 ${week} 没有要写入的词。`);
    return;
  }
  local.raw.exec('BEGIN IMMEDIATE');
  try {
    local.raw.exec(sqlText);
    local.raw.exec('COMMIT');
  } catch (e) {
    try { local.raw.exec('ROLLBACK'); } catch {}
    throw e;
  }
  console.error(`零结果词周表已写入 ${week}。`);
}

async function writeSnapshot(local: LocalSqlDb | null, row: ReturnType<typeof snapshotFromSummary>): Promise<void> {
  if (!local) {
    console.error(values.json
      ? '未设置 --db、QQBOT_SQLITE_PATH 或 QQBOT_DATA_DIR，JSON 已写出，SQLite 快照未写入。'
      : '未设置 --db、QQBOT_SQLITE_PATH 或 QQBOT_DATA_DIR，SQLite 快照未写入。');
    return;
  }
  await upsertSnapshot(local.sql, row);
  console.error(`SQLite 快照已写入 ${row.period} ${row.day}。`);
}

/** #1619: 周报的 Skill 下载一节。表还没迁移时只在标准错误说明，不拖垮 MCP 一节。 */
async function skillSection(local: LocalSqlDb | null, summary: ReturnType<typeof summarize>): Promise<string> {
  if (summary.period !== 'week' || !local) return '';
  try {
    const { from, to } = lastFullWeek(Date.now(), summary.from);
    return '\n' + renderSkillDownloads(await readSkillDownloads(local.sql, from, to), from, to);
  } catch (e) {
    console.error(`Skill 下载一节未生成：${(e as Error).message}`);
    return '';
  }
}

/** #1541: 周报的 MCP 一节。没有设 SQLite 目标时不出这一节；读取失败只在标准错误说明，不拖垮 umami 汇总。 */
async function mcpSection(local: LocalSqlDb | null, summary: ReturnType<typeof summarize>): Promise<string> {
  if (summary.period !== 'week' || !local) return '';
  try {
    const { to } = lastFullWeek(Date.now(), summary.from);
    return '\n' + renderMcpMarkdown(await readMcpWindow(local.sql, to, 7));
  } catch (e) {
    console.error(`MCP 一节未生成：${(e as Error).message}`);
    return '';
  }
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    date: { type: 'string' },
    json: { type: 'string' },
    db: { type: 'string' },
    snapshot: { type: 'boolean' },
    'if-due': { type: 'boolean' },
  },
});
const period = positionals[0] as Period;
class Stop extends Error {}
class Skip extends Error {}

try {
  if (period !== 'day' && period !== 'week') throw new Stop('用法：analytics-weekly.ts day|week [--date YYYY-MM-DD] [--json out.json] [--db <sqlite>] [--snapshot] [--if-due]');
  if (values.date && !/^\d{4}-\d{2}-\d{2}$/.test(values.date)) throw new Stop('--date 要写成 YYYY-MM-DD');
  const dbPath = (values.snapshot || values['if-due'])
    ? assertSnapshotTarget(process.env, values.db).dbPath
    : snapshotSqlitePath(process.env, values.db);
  if (values['if-due'] && !scheduledWeekDue(Date.now())) throw new Skip('今天不是墨尔本周一，不写周快照。');
  const config = umamiConfig(process.env);
  const date = values.date ?? (values.snapshot && period === 'day' ? scheduledSnapshotDay(Date.now()) : undefined);
  const range = reportRange(period, Date.now(), REPORT_TIME_ZONE, date);
  const rows = await collectRows(await umamiSource(config), range.startAt, range.endAt);
  const excludeAccounts = (process.env.ANALYTICS_EXCLUDE_ACCOUNTS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const summary = summarize(rows, { period, from: range.from, to: range.to, excludeAccounts });
  if (values.json) fs.writeFileSync(values.json, JSON.stringify(summary, null, 2) + '\n');
  const local = dbPath ? openLocalSqlDb(dbPath) : null;
  try {
    await writeSnapshot(local, snapshotFromSummary(summary, {
      writtenAt: new Date().toISOString(),
      note: snapshotNoteForRange(range.endAt, range.to, REPORT_TIME_ZONE),
    }));
    writeGapTerms(local, summary);
    process.stdout.write(renderMarkdown(summary) + await mcpSection(local, summary) + await skillSection(local, summary));
  } finally {
    local?.close();
  }
} catch (e) {
  if (e instanceof Skip) {
    console.error(e.message);
    process.exit(0);
  }
  if (e instanceof SnapshotTargetError) {
    console.error(e.message);
    process.exit(1);
  }
  const known = e instanceof MissingCredentials || e instanceof Stop;
  console.error(known ? (e as Error).message : `汇总失败：${(e as Error).message}`);
  process.exit(known ? 2 : 1);
}
