import type { SqlDb, SqlValue } from '../db/sql.js';
import { getKvEntry } from '../db/kv-state.js';
import { DEFAULT_MODEL_SETTING } from '../model-settings.js';
import { aggregate, compareCount, compareRate, countOf, rate, type CountCompare } from './aggregate.js';
import { indexedParams, type Bounds } from './range.js';
import type { MetricSection } from './section.js';

/**
 * Model usage and the environment default (#1087). `group_agent_usage` has a UTC `day` and no finer
 * clock, so a row counts on that day for the whole Melbourne date with the same numerals.
 * Audit rows return the alias change only: the actor and any group id stay in the table.
 */

/** Same primary as DEFAULT_MODEL_SETTING when `model_settings` has no row. */
const DEFAULT_PRIMARY = DEFAULT_MODEL_SETTING.primary;
const AUDIT_LIMIT = 50;

const USAGE = `SELECT provider, model,
  COALESCE(SUM(input_tokens), 0) AS input_tokens,
  COALESCE(SUM(output_tokens), 0) AS output_tokens,
  COALESCE(SUM(cache_read_tokens), 0) AS cache_read,
  COALESCE(SUM(cache_write_tokens), 0) AS cache_write
FROM group_agent_usage WHERE day >= ? AND day <= ? GROUP BY provider, model`;

const WEB = `SELECT model,
  COALESCE(SUM(input_tokens), 0) AS input_tokens,
  COALESCE(SUM(output_tokens), 0) AS output_tokens,
  COUNT(*) AS turns
FROM web_agent_turns WHERE day >= ? AND day <= ? AND at >= ? AND at < ? GROUP BY model`;

const AUDIT_COUNT = "SELECT COUNT(*) AS n FROM review_audit WHERE domain = 'model_settings' AND at >= ? AND at < ?";
const AUDIT_ROWS = `SELECT at, detail FROM review_audit WHERE domain = 'model_settings' AND at >= ? AND at < ? ORDER BY at DESC LIMIT ${AUDIT_LIMIT}`;

interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

interface WebUsage {
  input: number;
  output: number;
  turns: number;
}

interface DefaultSide { primary: string; backup: string[] }
interface GroupSide { alias: string | null }
type ChangeItem =
  | { at: string; scope: 'default'; before: DefaultSide; after: DefaultSide }
  | { at: string; scope: 'group'; before: GroupSide; after: GroupSide };

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function side(value: unknown): { scope: 'default'; value: DefaultSide } | { scope: 'group'; value: GroupSide } | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const row = value as Record<string, unknown>;
  if (typeof row.group === 'string') return { scope: 'group', value: { alias: typeof row.alias === 'string' ? row.alias : null } };
  return { scope: 'default', value: { primary: typeof row.primary === 'string' ? row.primary : '', backup: strings(row.backup) } };
}

async function usage(sql: SqlDb, from: string, to: string): Promise<Map<string, Usage & { provider: string; model: string }>> {
  const rows = await sql.prepare(USAGE).bind(from, to).all<Record<string, SqlValue>>();
  const out = new Map<string, Usage & { provider: string; model: string }>();
  for (const row of rows) {
    const provider = String(row.provider);
    const model = String(row.model);
    out.set(`${provider}\n${model}`, {
      provider, model,
      input: countOf(row.input_tokens), output: countOf(row.output_tokens),
      cacheRead: countOf(row.cache_read), cacheWrite: countOf(row.cache_write),
    });
  }
  return out;
}

async function webUsage(sql: SqlDb, bounds: Bounds): Promise<Map<string, WebUsage & { model: string | null }>> {
  const rows = await sql.prepare(WEB).bind(...indexedParams(bounds)).all<Record<string, SqlValue>>();
  const out = new Map<string, WebUsage & { model: string | null }>();
  for (const row of rows) {
    const model = row.model === null ? null : String(row.model);
    out.set(model ?? '', { model, input: countOf(row.input_tokens), output: countOf(row.output_tokens), turns: countOf(row.turns) });
  }
  return out;
}

function cacheHit(row: Usage | undefined): number | null {
  if (!row) return null;
  return rate(row.cacheRead, row.cacheRead + row.input);
}

function count(current: number | undefined, previous: number | undefined): CountCompare {
  return compareCount(current ?? 0, previous ?? 0);
}

export const modelSection: MetricSection = {
  id: 'model',
  async load(sql, range) {
    const [groupCurrent, groupPrevious, webCurrent, webPrevious, changesCurrent, changesPrevious, auditRows, settingRow] = await Promise.all([
      usage(sql, range.from, range.to),
      usage(sql, range.previousFrom, range.previousTo),
      webUsage(sql, range.current),
      webUsage(sql, range.previous),
      aggregate<{ n: SqlValue }>(sql, AUDIT_COUNT, [range.current.start, range.current.end]),
      aggregate<{ n: SqlValue }>(sql, AUDIT_COUNT, [range.previous.start, range.previous.end]),
      sql.prepare(AUDIT_ROWS).bind(range.current.start, range.current.end).all<{ at: string; detail: string }>(),
      getKvEntry(sql, 'model_settings', 'default'),
    ]);
    const groupKeys = [...new Set([...groupCurrent.keys(), ...groupPrevious.keys()])];
    groupKeys.sort((a, b) => {
      const score = (row: Usage | undefined) => (row ? row.input + row.output + row.cacheRead + row.cacheWrite : 0);
      return score(groupCurrent.get(b)) - score(groupCurrent.get(a)) || a.localeCompare(b);
    });
    const webKeys = [...new Set([...webCurrent.keys(), ...webPrevious.keys()])];
    webKeys.sort((a, b) => {
      const score = (row: WebUsage | undefined) => (row ? row.input + row.output : 0);
      return score(webCurrent.get(b)) - score(webCurrent.get(a)) || a.localeCompare(b);
    });
    const items = auditRows.flatMap((row): ChangeItem[] => {
      let parsed: { before?: unknown; after?: unknown };
      try { parsed = JSON.parse(row.detail) as { before?: unknown; after?: unknown }; } catch { return []; }
      const before = side(parsed?.before);
      const after = side(parsed?.after);
      if (!before || !after || before.scope !== after.scope) return [];
      if (before.scope === 'default' && after.scope === 'default') return [{ at: row.at, scope: 'default', before: before.value, after: after.value }];
      if (before.scope === 'group' && after.scope === 'group') return [{ at: row.at, scope: 'group', before: before.value, after: after.value }];
      return [];
    }).reverse();
    let primary = DEFAULT_PRIMARY;
    let backup: string[] = [];
    let updatedAt: string | null = null;
    let source: 'row' | 'default' = 'default';
    if (settingRow) {
      let parsed: { primary_alias?: unknown; primary?: unknown; backup?: unknown; updated_at?: unknown } | undefined;
      try { parsed = JSON.parse(settingRow.value); } catch { parsed = undefined; }
      const rawPrimary = parsed?.primary_alias ?? parsed?.primary;
      primary = typeof rawPrimary === 'string' && rawPrimary ? rawPrimary : DEFAULT_PRIMARY;
      backup = strings(parsed?.backup);
      updatedAt = typeof parsed?.updated_at === 'string' ? parsed.updated_at : settingRow.updated_at;
      source = 'row';
    }
    return {
      groupModels: groupKeys.map(key => {
        const current = groupCurrent.get(key);
        const previous = groupPrevious.get(key);
        const name = current ?? previous!;
        return {
          provider: name.provider,
          model: name.model,
          input: count(current?.input, previous?.input),
          output: count(current?.output, previous?.output),
          cacheRead: count(current?.cacheRead, previous?.cacheRead),
          cacheWrite: count(current?.cacheWrite, previous?.cacheWrite),
          cacheHit: compareRate(cacheHit(current), cacheHit(previous)),
        };
      }),
      webModels: webKeys.map(key => {
        const current = webCurrent.get(key);
        const previous = webPrevious.get(key);
        return {
          model: (current ?? previous)!.model,
          input: count(current?.input, previous?.input),
          output: count(current?.output, previous?.output),
          turns: count(current?.turns, previous?.turns),
        };
      }),
      setting: source === 'row'
        ? { primary, backup, updatedAt, source: 'row' as const }
        : { primary: DEFAULT_PRIMARY, backup: [...DEFAULT_MODEL_SETTING.backup], updatedAt: null, source: 'default' as const },
      changes: { ...compareCount(countOf(changesCurrent.n), countOf(changesPrevious.n)), items },
    };
  },
};
