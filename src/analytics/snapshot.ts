/**
 * Nightly site snapshot stored in SQLite (#1092). scripts/analytics-weekly.ts upserts one row.
 * This module only reads and writes SQL. It does not open a network connection.
 */
import path from 'node:path';
import type { SqlDb, SqlValue } from '../db/sql.js';

export const SNAPSHOT_BASIS_VERSION = '2026-11-02';
export const SNAPSHOT_TIME_ZONE = 'Australia/Melbourne';

export const SNAPSHOT_COLUMNS = [
  'period', 'day',
  'excluded_sessions', 'visitors', 'pageviews',
  'ask_questions', 'ask_successes', 'ask_failures', 'ask_rate_limited',
  'ask_first_token_ms_median', 'ask_total_ms_median',
  'ask_empty_retrieval', 'ask_entry_bottom_right', 'ask_entry_top_bar', 'ask_entry_home',
  'searches', 'searches_zero_result',
  'login_page_opens', 'login_successes', 'devices_registered',
  'onboarding_welcome', 'onboarding_first_question', 'onboarding_bind_qq',
  'basis_version', 'note', 'json', 'written_at',
] as const;

export type SnapshotColumn = (typeof SNAPSHOT_COLUMNS)[number];

const COUNT_COLUMNS = new Set<SnapshotColumn>([
  'excluded_sessions', 'visitors', 'pageviews',
  'ask_questions', 'ask_successes', 'ask_failures', 'ask_rate_limited',
  'ask_empty_retrieval', 'ask_entry_bottom_right', 'ask_entry_top_bar', 'ask_entry_home',
  'searches', 'searches_zero_result',
  'login_page_opens', 'login_successes', 'devices_registered',
  'onboarding_welcome', 'onboarding_first_question', 'onboarding_bind_qq',
]);

const MEDIAN_COLUMNS = new Set<SnapshotColumn>(['ask_first_token_ms_median', 'ask_total_ms_median']);

export interface AnalyticsSnapshotRow {
  period: 'day' | 'week';
  day: string;
  excluded_sessions: number;
  visitors: number;
  pageviews: number;
  ask_questions: number;
  ask_successes: number;
  ask_failures: number;
  ask_rate_limited: number;
  ask_first_token_ms_median: number | null;
  ask_total_ms_median: number | null;
  ask_empty_retrieval: number;
  ask_entry_bottom_right: number;
  ask_entry_top_bar: number;
  /** 0078. Rows written before basis 2026-11-02 read 0. */
  ask_entry_home: number;
  searches: number;
  searches_zero_result: number;
  login_page_opens: number;
  login_successes: number;
  devices_registered: number;
  onboarding_welcome: number;
  onboarding_first_question: number;
  onboarding_bind_qq: number;
  basis_version: string;
  note: string;
  json: string;
  written_at: string;
}

export type AnalyticsSnapshotItem = Omit<AnalyticsSnapshotRow, 'json'> & { json: unknown };

export interface AnalyticsSnapshotView {
  timeZone: string;
  from: string;
  to: string;
  asOf: string | null;
  items: AnalyticsSnapshotItem[];
}

export class SnapshotQueryError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const WRITTEN_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const BASIS = /^[A-Za-z0-9._-]{1,40}$/;

export function melbourneDay(t: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: SNAPSHOT_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(t));
}

function shiftDay(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

export function isSnapshotDay(value: string): boolean {
  if (!DAY.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function bad(name: string): never {
  throw new Error(`快照字段 ${name} 不合法`);
}

function count(name: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 1_000_000_000) bad(name);
  return value;
}

function median(name: string, value: unknown): number | null {
  if (value === null) return null;
  return count(name, value);
}

/** Values in SNAPSHOT_COLUMNS order. Rejects anything that is not a snapshot row. */
export function snapshotValues(row: AnalyticsSnapshotRow): SqlValue[] {
  if (row.period !== 'day' && row.period !== 'week') bad('period');
  if (!isSnapshotDay(row.day)) bad('day');
  if (!BASIS.test(row.basis_version)) bad('basis_version');
  if (typeof row.note !== 'string' || row.note.length > 500 || row.note.includes('\u0000')) bad('note');
  if (typeof row.json !== 'string' || row.json.length < 2 || row.json.length > 100_000 || row.json.includes('\u0000')) bad('json');
  let parsed: unknown;
  try { parsed = JSON.parse(row.json); } catch { bad('json'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) bad('json');
  if (typeof row.written_at !== 'string' || !WRITTEN_AT.test(row.written_at)) bad('written_at');
  return SNAPSHOT_COLUMNS.map((name) => {
    if (name === 'period') return row.period;
    if (name === 'day') return row.day;
    if (name === 'basis_version') return row.basis_version;
    if (name === 'note') return row.note;
    if (name === 'json') return row.json;
    if (name === 'written_at') return row.written_at;
    if (MEDIAN_COLUMNS.has(name)) return median(name, row[name]);
    if (COUNT_COLUMNS.has(name)) return count(name, row[name]);
    return bad(name);
  });
}

function sqlLiteral(value: SqlValue): string {
  if (value === null) return 'NULL';
  if (typeof value === 'number') return String(value);
  return `'${value.replace(/'/g, "''")}'`;
}

const UPSERT_ASSIGN = SNAPSHOT_COLUMNS.filter((c) => c !== 'period' && c !== 'day').map((c) => `${c}=excluded.${c}`).join(', ');

export const UPSERT_SNAPSHOT_SQL =
  `INSERT INTO analytics_snapshots (${SNAPSHOT_COLUMNS.join(', ')}) VALUES (${SNAPSHOT_COLUMNS.map(() => '?').join(', ')}) ON CONFLICT(period, day) DO UPDATE SET ${UPSERT_ASSIGN}`;

export const SELECT_SNAPSHOTS_SQL =
  `SELECT ${SNAPSHOT_COLUMNS.join(', ')} FROM analytics_snapshots WHERE period = ? AND day >= ? AND day <= ? ORDER BY day`;

/** One statement a SQL file can execute. Quotes are escaped; unsafe rows throw before any text is built. */
export function snapshotUpsertSql(row: AnalyticsSnapshotRow): string {
  const values = snapshotValues(row).map(sqlLiteral);
  return `INSERT INTO analytics_snapshots (${SNAPSHOT_COLUMNS.join(', ')}) VALUES (${values.join(', ')}) ON CONFLICT(period, day) DO UPDATE SET ${UPSERT_ASSIGN};\n`;
}

export async function upsertSnapshot(sql: SqlDb, row: AnalyticsSnapshotRow): Promise<void> {
  await sql.prepare(UPSERT_SNAPSHOT_SQL).bind(...snapshotValues(row)).run();
}

/** Local SQLite path for snapshot reads/writes. Null means the script writes JSON/stdout and skips SQLite. */
export function snapshotSqlitePath(env: Record<string, string | undefined>, dbFlag?: string): string | null {
  const rawDb = dbFlag?.trim() ?? '';
  if (rawDb) {
    if (/[\u0000\r\n]/.test(rawDb)) throw new SnapshotTargetError('--db 路径包含非法字符');
    return rawDb === ':memory:' || rawDb.startsWith('file:') ? rawDb : path.resolve(rawDb);
  }
  const envPath = env.QQBOT_SQLITE_PATH?.trim() ?? '';
  if (envPath) {
    if (/[\u0000\r\n]/.test(envPath)) throw new SnapshotTargetError('QQBOT_SQLITE_PATH 包含非法字符');
    return envPath === ':memory:' || envPath.startsWith('file:') ? envPath : path.resolve(envPath);
  }
  const envDataDir = env.QQBOT_DATA_DIR?.trim() ?? '';
  if (envDataDir) {
    if (/[\u0000\r\n]/.test(envDataDir)) throw new SnapshotTargetError('QQBOT_DATA_DIR 包含非法字符');
    return path.resolve(envDataDir, 'db', 'qqbot.sqlite');
  }
  return null;
}

export class SnapshotTargetError extends Error {}

/**
 * Melbourne date of the last complete day (#1661). A run just after local midnight records
 * yesterday. The partial new day stays on the evening report, which does not pass `--snapshot`.
 */
export function scheduledSnapshotDay(now: number): string {
  return shiftDay(melbourneDay(now), -1);
}

/** True on a Melbourne Monday, when the previous Monday–Sunday week has ended. */
export function scheduledWeekDue(now: number): boolean {
  const [y, m, d] = melbourneDay(now).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 1;
}

export interface SnapshotTarget {
  dbPath: string;
}

/** A scheduled run must name a local SQLite target. Unset is a failure, not a skipped success (#1661). */
export function assertSnapshotTarget(env: Record<string, string | undefined>, dbFlag?: string): SnapshotTarget {
  const dbPath = snapshotSqlitePath(env, dbFlag);
  if (!dbPath) throw new SnapshotTargetError('未设置 --db、QQBOT_SQLITE_PATH 或 QQBOT_DATA_DIR，定时快照不能把没写入当成成功');
  return { dbPath };
}

function rangeOf(params: URLSearchParams, now: number): { period: 'day' | 'week'; from: string; to: string } {
  const raw = params.get('period') ?? 'day';
  if (raw !== 'day' && raw !== 'week') throw new SnapshotQueryError(400, 'period 只能是 day 或 week');
  const hasFrom = params.has('from');
  const hasTo = params.has('to');
  if (hasFrom !== hasTo) throw new SnapshotQueryError(400, 'from 和 to 要一起给');
  let from: string;
  let to: string;
  if (!hasFrom) {
    to = melbourneDay(now);
    from = shiftDay(to, -6);
  } else {
    from = params.get('from') ?? '';
    to = params.get('to') ?? '';
    if (!isSnapshotDay(from) || !isSnapshotDay(to)) throw new SnapshotQueryError(400, '日期要写成 YYYY-MM-DD');
    if (from > to) throw new SnapshotQueryError(400, 'from 不能晚于 to');
    const inclusive = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
    if (inclusive > 366) throw new SnapshotQueryError(400, '日期范围最长 366 天');
  }
  return { period: raw, from, to };
}

export async function readAnalyticsSnapshots(sql: SqlDb, params: URLSearchParams, now: number): Promise<AnalyticsSnapshotView> {
  const { period, from, to } = rangeOf(params, now);
  const rows = await sql.prepare(SELECT_SNAPSHOTS_SQL).bind(period, from, to).all<AnalyticsSnapshotRow>();
  const items = rows.map((row) => {
    let detail: unknown;
    try { detail = JSON.parse(row.json); } catch { throw new Error('snapshot json'); }
    if (!detail || typeof detail !== 'object' || Array.isArray(detail)) throw new Error('snapshot json');
    return { ...row, json: detail };
  });
  return { timeZone: SNAPSHOT_TIME_ZONE, from, to, asOf: items.at(-1)?.day ?? null, items };
}
