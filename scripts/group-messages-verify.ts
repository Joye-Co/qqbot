/**
 * 云上群消息 R2 和本地 SQLite 逐日核对（#1172）：每个云上群、每个存储日（墨尔本），R2 分段（cloud-groups/<群>/，历史日对象加之后的
 * 分段，和补齐读的同一批）里的行和本地 SQLite group_messages 里的行比行数，再比隐私过滤之后 (id, at, role, text) 的摘要。
 * 停写 R2 分段之前每天跑一次，连续 7 天一致才进下一步。
 *
 *   pnpm exec tsx scripts/group-messages-verify.ts --env staging|production [--db <sqlite>] --from YYYY-MM-DD --to YYYY-MM-DD
 *
 * 只读：本地 SQLite 以只读模式打开并仅执行 SELECT（和 eval/trace-replay.ts 同一个只读校验），R2 只发 GET
 * （S3 兼容接口的 ListObjectsV2 和 GetObject）。R2 凭据只读环境变量 CLOUDFLARE_ACCOUNT_ID、R2_ACCESS_KEY_ID、
 * R2_SECRET_ACCESS_KEY，建议用只给这个 bucket「Object Read only」的 R2 API 令牌。不写任何文件。
 * 输出只有群的编号（群1、群2…，按群号排序，不打印群号）、日期、行数和一致与否；没有消息正文、QQ 号和消息 id。
 * 只核对已经结束的日子（--to 最晚是昨天），在每天的 SEAL_CRON（16:05 UTC）之后跑：实时写失败的行由那次补齐补上。
 * 退出码：0 全部一致，1 有不一致，2 参数或读取出错。
 */
import { createHash, createHmac } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLocalSqlDb, resolveSqlitePath, type SqliteEnv } from '../src/db/local-db.js';
import { addDays, listGroupRaw, readObjects, type RawBucket } from '../src/dashboard/cloud-projection.js';
import { STORE_TIME_ZONE, storeDayOf } from '../src/dashboard/message-rules.js';
import { endOfDayIn, instantAt } from '../src/report-calendar.js';
import { rowValues, type GroupRowInput } from '../src/group-agent/group-messages.js';
import { readOnlySelect } from '../eval/trace-replay.js';

export const VERIFY_ENVS: Record<SqliteEnv, { bucket: string }> = {
  staging: { bucket: 'qqbot-sessions-staging' },
  production: { bucket: 'qqbot-sessions' },
};
export type VerifyEnv = SqliteEnv;
/** Days per run at most: the history_search window. */
export const MAX_DAYS = 31;
/** Rows per SELECT page. */
export const PAGE = 500;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const validDay = (d: string) => DAY.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;

// ---------- SQLite (SELECT only) ----------

export const groupsSql = () =>
  "SELECT CAST(key AS INTEGER) AS group_id, CAST(json_extract(value, '$.complete') AS INTEGER) AS complete FROM kv_state WHERE namespace = 'group_messages_backfill' ORDER BY key";

/** One page of a group's rows in [since, until], keyset on (at, seq) through group_messages_at (no OFFSET scans). */
export function rowsSql(group: number, since: string, until: string, after?: { at: string; seq: number }): string {
  if (!Number.isSafeInteger(group) || group <= 0 || !AT.test(since) || !AT.test(until)) throw new Error('查询参数形状不对，已停止');
  if (after && !(AT.test(after.at) && Number.isSafeInteger(after.seq) && after.seq > 0)) throw new Error('续页游标形状不对，已停止');
  const where = [`group_id = ${group}`, `at >= '${after?.at ?? since}'`, `at <= '${until}'`, ...(after ? [`(at > '${after.at}' OR seq > ${after.seq})`] : [])];
  return `SELECT seq, id, at, day, role, text, private_knowledge, audit_only, jev FROM group_messages WHERE ${where.join(' AND ')} ORDER BY at, seq LIMIT ${PAGE}`;
}

// ---------- R2 (GET only, S3-compatible API with SigV4) ----------

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest();
/** RFC 3986 percent-encoding, as SigV4 wants it (encodeURIComponent leaves !'()* alone). */
const encode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
export const EMPTY_SHA256 = sha256('');

export interface Credentials { accessKeyId: string; secretAccessKey: string }

/**
 * The Authorization header of an AWS Signature V4 request without a body. `path` is already encoded per segment;
 * `headers` are the headers to sign (host, x-amz-date and x-amz-content-sha256 among them), lower-case names.
 */
export function signV4(req: { method: string; path: string; query: readonly (readonly [string, string])[]; headers: Record<string, string> }, creds: Credentials, scope: { region: string; service: string }): string {
  const amzDate = req.headers['x-amz-date']!;
  const date = amzDate.slice(0, 8);
  const query = [...req.query].map(([k, v]) => [encode(k), encode(v)] as const).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1).map(([k, v]) => `${k}=${v}`).join('&');
  const names = Object.keys(req.headers).map(n => n.toLowerCase()).sort();
  const canonicalHeaders = names.map(n => `${n}:${String(req.headers[n]).trim().replace(/\s+/g, ' ')}\n`).join('');
  const signed = names.join(';');
  const canonical = [req.method, req.path, query, canonicalHeaders, signed, req.headers['x-amz-content-sha256'] ?? EMPTY_SHA256].join('\n');
  const credentialScope = `${date}/${scope.region}/${scope.service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${creds.secretAccessKey}`, date), scope.region), scope.service), 'aws4_request');
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  return `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${credentialScope}, SignedHeaders=${signed}, Signature=${signature}`;
}

const xmlText = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** The keys, truncation and next token of a ListObjectsV2 response. */
export function parseList(xml: string): { keys: string[]; truncated: boolean; next?: string } {
  const keys = [...xml.matchAll(/<Contents>[\s\S]*?<Key>([\s\S]*?)<\/Key>[\s\S]*?<\/Contents>/g)].map(m => xmlText(m[1]!));
  const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
  const next = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1];
  return { keys, truncated, ...(next ? { next: xmlText(next) } : {}) };
}

/** A RawBucket over R2's S3 API that only ever sends GET (ListObjectsV2, GetObject). */
export function s3ReadBucket(opts: { accountId: string; bucket: string; creds: Credentials; fetch?: typeof fetch; now?: () => Date }): RawBucket {
  const host = `${opts.accountId}.r2.cloudflarestorage.com`;
  const doFetch = opts.fetch ?? fetch;
  const get = async (pathname: string, query: [string, string][]) => {
    const amzDate = (opts.now?.() ?? new Date()).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const headers = { host, 'x-amz-content-sha256': EMPTY_SHA256, 'x-amz-date': amzDate };
    const authorization = signV4({ method: 'GET', path: pathname, query, headers }, opts.creds, { region: 'auto', service: 's3' });
    const qs = query.map(([k, v]) => `${encode(k)}=${encode(v)}`).join('&');
    const { host: _host, ...sent } = headers;
    return doFetch(`https://${host}${pathname}${qs ? `?${qs}` : ''}`, { method: 'GET', headers: { ...sent, authorization } });
  };
  const bucketPath = `/${encode(opts.bucket)}`;
  return {
    async list({ prefix, startAfter, cursor }) {
      const query: [string, string][] = [['list-type', '2'], ['prefix', prefix], ...(startAfter && !cursor ? [['start-after', startAfter] as [string, string]] : []), ...(cursor ? [['continuation-token', cursor] as [string, string]] : [])];
      const res = await get(bucketPath, query);
      if (!res.ok) throw new Error(`R2 列举失败：HTTP ${res.status}`);
      const page = parseList(await res.text());
      return { objects: page.keys.map(key => ({ key })), truncated: page.truncated, ...(page.next ? { cursor: page.next } : {}) };
    },
    async get(key) {
      const res = await get(`${bucketPath}/${key.split('/').map(encode).join('/')}`, []);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`R2 读取失败：HTTP ${res.status}`);
      const bytes = await res.arrayBuffer();
      return { arrayBuffer: async () => bytes };
    },
  };
}

// ---------- the comparison ----------

interface Side { rows: number; visible: number; lines: string[] }
export interface DayCheck { day: string; r2: { rows: number; visible: number }; d1: { rows: number; visible: number }; sameContent: boolean; same: boolean }

const side = (): Side => ({ rows: 0, visible: 0, lines: [] });
const digest = (lines: string[]) => sha256([...lines].sort().join('\n'));
const lineOf = (id: string, at: string, role: string, text: string) => `${id}\t${at}\t${role}\t${text}`;

/**
 * One group's days fromDay..toDay. R2: the rows the backfill reads, each turned into the SQLite row it becomes (rowValues:
 * the same id, time, store day, 20000-character cut and privacy flags), one per id. SQLite: every row of those days.
 * `visible` and the digest cover only rows without a privacy flag (VISIBLE in group-messages.ts).
 */
export async function compareGroup(io: { bucket: RawBucket; select: (sql: string) => Promise<Record<string, unknown>[]> }, group: number, fromDay: string, toDay: string): Promise<DayCheck[]> {
  const r2 = new Map<string, Side>(), d1 = new Map<string, Side>();
  const at = (map: Map<string, Side>, day: string) => { let s = map.get(day); if (!s) map.set(day, s = side()); return s; };
  const seen = new Set<string>();
  for (const rows of await readObjects(io.bucket, (await listGroupRaw(io.bucket, group, fromDay, toDay)).sort((a, b) => a.day.localeCompare(b.day) || a.seq - b.seq))) {
    for (const row of rows) {
      const values = await rowValues(row as unknown as GroupRowInput, group, {}, '');
      if (!values) continue;
      // The order of group-messages.ts COLUMNS: group_id, id, at, day, role, user_id, nick, text, … private_knowledge, audit_only, jev.
      const [, id, rowAt, day, role, , , text, , , , , pk, audit, jev] = values as [number, string, string, string, string, number, string | null, string, number, string | null, string | null, number, number, number, number, string];
      if (seen.has(id) || day < fromDay || day > toDay) continue;
      seen.add(id);
      const s = at(r2, day);
      s.rows++;
      if (!pk && !audit && !jev) { s.visible++; s.lines.push(lineOf(id, rowAt, role, text)); }
    }
  }
  const since = instantAt(fromDay, '00:00', STORE_TIME_ZONE), until = endOfDayIn(toDay, STORE_TIME_ZONE);
  let after: { at: string; seq: number } | undefined;
  for (;;) {
    const page = await io.select(rowsSql(group, since, until, after));
    for (const r of page) {
      const day = String(r.day);
      if (day < fromDay || day > toDay) continue;
      const s = at(d1, day);
      s.rows++;
      if (!Number(r.private_knowledge) && !Number(r.audit_only) && !Number(r.jev)) { s.visible++; s.lines.push(lineOf(String(r.id), String(r.at), String(r.role), String(r.text))); }
    }
    const last = page.at(-1);
    if (page.length < PAGE || !last) break;
    after = { at: String(last.at), seq: Number(last.seq) };
  }
  const out: DayCheck[] = [];
  for (let day = fromDay; day <= toDay; day = addDays(day, 1)) {
    const a = r2.get(day) ?? side(), b = d1.get(day) ?? side();
    const sameContent = a.visible === b.visible && digest(a.lines) === digest(b.lines);
    out.push({ day, r2: { rows: a.rows, visible: a.visible }, d1: { rows: b.rows, visible: b.visible }, sameContent, same: sameContent && a.rows === b.rows });
  }
  return out;
}

export interface VerifyIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
  /** Tests: run a single validated SELECT instead of opening a SQLite file. */
  select?: (sql: string) => Promise<Record<string, unknown>[]> | Record<string, unknown>[];
  /** Tests: the R2 bucket instead of the S3 API. */
  bucket?: RawBucket;
  now?: number;
}

export function usageText(): string {
  return [
    '用法：pnpm exec tsx scripts/group-messages-verify.ts --env staging|production [--db <sqlite>] --from YYYY-MM-DD --to YYYY-MM-DD',
    `日期是存储日（墨尔本），最多 ${MAX_DAYS} 天，--to 最晚是昨天。本地 SQLite 只读打开且只执行 SELECT，R2 只发 GET，不写任何东西。`,
    'R2 凭据读环境变量 CLOUDFLARE_ACCOUNT_ID、R2_ACCESS_KEY_ID、R2_SECRET_ACCESS_KEY（建议只读令牌），不打印。',
    '输出只有群的编号、日期和行数。退出码 0 一致，1 不一致，2 出错。',
  ].join('\n');
}

function parse(argv: readonly string[]): Map<string, string> {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const m = /^--(env|db|from|to)(?:=(.*))?$/.exec(argv[i]!);
    if (!m) throw new Error(`无法识别的参数：${argv[i]}`);
    const value = m[2] ?? argv[++i];
    if (!value) throw new Error(`--${m[1]} 需要值`);
    values.set(m[1]!, value);
  }
  return values;
}

const pad = (n: number, width = 6) => String(n).padStart(width);

export async function execute(argv: readonly string[], io: VerifyIo): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) { io.stdout(usageText()); return 0; }
  let env: VerifyEnv, from: string, to: string, dbFlag: string | undefined;
  try {
    const p = parse(argv);
    const e = p.get('env');
    if (e !== 'staging' && e !== 'production') throw new Error('必须写 --env staging 或 --env production');
    env = e;
    dbFlag = p.get('db');
    from = p.get('from') ?? ''; to = p.get('to') ?? '';
    if (!validDay(from) || !validDay(to) || from > to) throw new Error('--from / --to 必须是 YYYY-MM-DD，且 from 不晚于 to');
    const today = storeDayOf(new Date(io.now ?? Date.now()).toISOString());
    if (to >= today) throw new Error(`--to 最晚是昨天（${addDays(today, -1)}）：今天的行还在写`);
    if (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`) >= MAX_DAYS * 86_400_000) throw new Error(`一次最多 ${MAX_DAYS} 天`);
  } catch (error) {
    io.stderr(`${(error as Error).message}\n${usageText()}`);
    return 2;
  }
  let local: ReturnType<typeof openLocalSqlDb> | undefined;
  try {
    let bucket = io.bucket;
    if (!bucket) {
      const accountId = io.env.CLOUDFLARE_ACCOUNT_ID ?? '', accessKeyId = io.env.R2_ACCESS_KEY_ID ?? '', secretAccessKey = io.env.R2_SECRET_ACCESS_KEY ?? '';
      if (!/^[0-9a-f]{32}$/.test(accountId) || !accessKeyId || !secretAccessKey) throw new Error('缺少 R2 凭据：CLOUDFLARE_ACCOUNT_ID、R2_ACCESS_KEY_ID、R2_SECRET_ACCESS_KEY（只读环境变量，不打印值）');
      bucket = s3ReadBucket({ accountId, bucket: VERIFY_ENVS[env].bucket, creds: { accessKeyId, secretAccessKey } });
    }
    const select = async (sql: string): Promise<Record<string, unknown>[]> => {
      if (!readOnlySelect(sql)) throw new Error('只允许一条 SELECT');
      if (io.select) return await io.select(sql);
      if (!local) {
        const dbPath = resolveSqlitePath({ db: dbFlag, env, processEnv: io.env });
        local = openLocalSqlDb(dbPath, { readOnly: true });
      }
      return local.raw.prepare(sql).all().map(r => ({ ...r })) as Record<string, unknown>[];
    };
    const groups = (await select(groupsSql())).map(r => ({ group: Number(r.group_id), complete: Number(r.complete) === 1 }))
      .filter(g => Number.isSafeInteger(g.group) && g.group > 0)
      .sort((a, b) => a.group - b.group);
    if (!groups.length) { io.stdout('group_messages_backfill 里没有群：补齐还没运行过。'); return 1; }
    io.stdout(`${env}  ${from} 至 ${to}（存储日）  行数：全部/无隐私标记`);
    io.stdout('     群    日            R2 全部/可见     SQLite 全部/可见   内容');
    let bad = 0;
    for (const [i, g] of groups.entries()) {
      const alias = `群${i + 1}`;
      if (!g.complete) io.stdout(`     ${alias}  补齐未完成（最近群聊和 history_search 仍读 R2）`);
      for (const c of await compareGroup({ bucket, select }, g.group, from, to)) {
        if (!c.same) bad++;
        io.stdout(`${c.same ? 'OK  ' : '不同'} ${alias.padEnd(5)} ${c.day}   ${pad(c.r2.rows)}/${pad(c.r2.visible)}   ${pad(c.d1.rows)}/${pad(c.d1.visible)}   ${c.sameContent ? '一致' : '不同'}`);
      }
    }
    io.stdout(bad ? `${bad} 个群日不一致。不要停写 R2；先看是哪一边多：SQLite 多是 R2 写失败的行，R2 多是实时写库失败、还没被补齐补上的行。` : '全部一致。');
    return bad ? 1 : 0;
  } catch (error) {
    // Errors carry HTTP statuses and SQLite/IO messages, never row contents or credentials.
    io.stderr(`核对中断：${String((error as Error)?.message ?? error).slice(0, 300)}`);
    return 2;
  } finally {
    local?.close();
  }
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entry && entry === path.resolve(fileURLToPath(import.meta.url))) {
  const line = (stream: NodeJS.WritableStream) => (text: string) => { stream.write(text.endsWith('\n') ? text : `${text}\n`); };
  execute(process.argv.slice(2), { stdout: line(process.stdout), stderr: line(process.stderr), env: process.env })
    .then(code => { process.exitCode = code; }, () => { process.stderr.write('group-messages-verify failed\n'); process.exitCode = 2; });
}
