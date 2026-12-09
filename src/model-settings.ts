/**
 * The environment's default model (#960): a primary and an ordered backup chain, chosen on the admin page and kept in
 * D1 (gateway/migrations/0034_model_settings.sql). The cloud group Worker reads it for group turns and its jobs, and
 * the bot follows the copy its dashboard process pulls down. Only aliases are stored; the alias table
 * (src/model-aliases.js) says what each one means.
 */
import { REVIEWED, type BackupOption } from "./backup-model.js";
import { GROUP_API_MODELS } from "./group-agent/catalog.js";
import { MODEL_ALIASES, storedAlias } from "./model-aliases.js";
import type { SqlDb } from "./db/sql.js";
import { getKv, getKvEntry, listKvNamespace, setKvJsonStmt, setKvStmt } from "./db/kv-state.js";

export const MODEL_SETTINGS_NAMESPACE = "model_settings";
export const GROUP_MODELS_NAMESPACE = "group_models";
export const MODEL_SETTINGS_KEY = "default";
export const MODEL_SETTINGS_AUDIT_TABLE = "review_audit";
export const MODEL_SETTINGS_AUDIT_DOMAIN = "model_settings";
/** Rows kept for model_settings in review_audit; older ones go on the next save. */
export const MODEL_AUDIT_KEEP = 200;
export const MAX_BACKUP_TIERS = 3;

export interface ModelSetting { primary: string; backup: string[] }
export interface ModelChoice { alias: string; provider: string; id: string }

/** No row: Meta Muse Ember 1.1 with official DeepSeek as backup. */
export const DEFAULT_MODEL_SETTING: Readonly<ModelSetting> = Object.freeze({ primary: "ember", backup: ["ds41"] as string[] });

const choice = (m: { alias: string; provider: string; id: string }): ModelChoice => ({ alias: m.alias, provider: m.provider, id: m.id });
const same = (a: { provider: string; id: string }, b: { provider: string; id: string }) => a.provider === b.provider && a.id === b.id;

/**
 * Primary: what the cloud group Worker's catalog has (no Codex subscriptions). Backup: the reviewed backup list. Whether
 * this environment's group Worker holds the credential is a separate check (src/group-agent/model-availability.ts),
 * made by the admin route.
 */
export function modelChoices(): { primary: ModelChoice[]; backup: ModelChoice[] } {
  return {
    primary: MODEL_ALIASES.filter(m => GROUP_API_MODELS.some(c => same(c, m))).map(choice),
    backup: MODEL_ALIASES.filter(m => REVIEWED.some(r => same(r, m))).map(choice),
  };
}

/**
 * A setting that may be stored, or undefined: a known primary, then up to three distinct reviewed backups that are
 * not the primary. Aliases are matched case-insensitively and stored lower-case. Nothing is guessed or dropped.
 */
export function validModelSetting(value: unknown): ModelSetting | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { primary, backup } = value as { primary?: unknown; backup?: unknown };
  const choices = modelChoices();
  const norm = (alias: unknown) => typeof alias === "string" ? alias.trim().toLowerCase() : "";
  const p = choices.primary.find(m => m.alias === norm(primary));
  if (!p || !Array.isArray(backup) || backup.length > MAX_BACKUP_TIERS) return undefined;
  const chain: ModelChoice[] = [];
  for (const entry of backup) {
    const b = choices.backup.find(m => m.alias === norm(entry));
    if (!b || same(b, p) || chain.some(c => same(c, b))) return undefined;
    chain.push(b);
  }
  return { primary: p.alias, backup: chain.map(c => c.alias) };
}

/**
 * A stored setting (the D1 row, the bot's pulled copy) as it is read now (#988): retired aliases become their
 * replacement (`ds` → `ds41`), then a backup that repeats an earlier tier or the primary is dropped, and the result must
 * still pass validModelSetting. So `{ gemini4, [ds, ds41] }` reads as `{ gemini4, [ds41] }` and `{ ds, [ds41] }` as
 * `{ ds41, [] }`. Only for reading what is already stored: a save goes through validModelSetting alone.
 */
export function storedModelSetting(value: unknown): ModelSetting | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { primary, backup } = value as { primary?: unknown; backup?: unknown };
  const norm = (alias: unknown) => typeof alias === "string" ? storedAlias(alias.trim().toLowerCase()) : alias;
  const p = norm(primary);
  if (!Array.isArray(backup)) return undefined;
  const chain: unknown[] = [];
  for (const entry of backup.map(norm)) if (entry !== p && !chain.includes(entry)) chain.push(entry);
  return validModelSetting({ primary: p, backup: chain });
}

/** provider/id for each alias of a valid setting. */
export function settingModels(setting: ModelSetting): { primary: BackupOption; backup: BackupOption[] } {
  const all = MODEL_ALIASES;
  const of = (alias: string) => { const m = all.find(x => x.alias === alias)!; return { provider: m.provider, id: m.id }; };
  return { primary: of(setting.primary), backup: setting.backup.map(of) };
}

/**
 * Topic classification (#530) stays on DeepSeek V4.1 Flash, the model its stored label names: the setting's primary
 * and backups that are reviewed (official DeepSeek since #988), in the setting's order. When none is, official DeepSeek.
 */
export function classifierModels(setting: ModelSetting): { primary: BackupOption; backup: BackupOption[] } {
  const { primary, backup } = settingModels(setting);
  const chain = [primary, ...backup].filter(m => REVIEWED.some(r => same(r, m)));
  const official = REVIEWED[0]!;
  return chain.length ? { primary: chain[0], backup: chain.slice(1) } : { primary: official, backup: [] };
}

export interface StoredModelSetting { setting: ModelSetting; updatedAt: string | null; updatedBy: string | null; source: "row" | "default" }

/** The row, or the default when there is none; "invalid" when the stored value fails storedModelSetting. Throws without the table. */
export async function readModelSetting(sql: SqlDb): Promise<StoredModelSetting | "invalid"> {
  const row = await getKvEntry(sql, MODEL_SETTINGS_NAMESPACE, MODEL_SETTINGS_KEY);
  if (!row) return { setting: { primary: DEFAULT_MODEL_SETTING.primary, backup: [...DEFAULT_MODEL_SETTING.backup] }, updatedAt: null, updatedBy: null, source: "default" };
  let parsed: { primary_alias?: unknown; primary?: unknown; backup?: unknown; updated_at?: unknown; updated_by?: unknown };
  try { parsed = JSON.parse(row.value); } catch { return "invalid"; }
  const setting = storedModelSetting({ primary: parsed?.primary_alias ?? parsed?.primary, backup: parsed?.backup });
  if (!setting) return "invalid";
  const updatedAt = typeof parsed?.updated_at === "string" ? parsed.updated_at : row.updated_at;
  const updatedBy = typeof parsed?.updated_by === "string" ? parsed.updated_by : null;
  return { setting, updatedAt, updatedBy, source: "row" };
}

/** The setting a caller should run with: the stored one, else the default (no table, unreadable or invalid). */
export async function effectiveModelSetting(sql: SqlDb | undefined, log?: (event: string, data: Record<string, unknown>) => void): Promise<ModelSetting> {
  if (sql) {
    try {
      const stored = await readModelSetting(sql);
      if (stored !== "invalid") return stored.setting;
      log?.("model_setting_invalid", {});
    } catch {
      log?.("model_setting_unreadable", {});
    }
  }
  return { primary: DEFAULT_MODEL_SETTING.primary, backup: [...DEFAULT_MODEL_SETTING.backup] };
}

/** One group's own model as the page sees it: an alias, or null when it follows the default. */
export interface GroupChoice { group: string; alias: string | null }
export interface ModelAuditRow { at: string; actor: string; before: ModelSetting | GroupChoice; after: ModelSetting | GroupChoice }

/**
 * The value a group_models row holds when the page sent the group back to the default. A row is kept (not deleted) so
 * the bot's copy, which seeds a missing row from its group file, cannot bring the old model back. readGroupModel
 * reads it as no row.
 */
export const GROUP_DEFAULT_ALIAS = "default";

/** Save and audit in one batch. `next` must already be valid. Returns the value it replaced. */
export async function writeModelSetting(sql: SqlDb, next: ModelSetting, actor: string, now: number): Promise<ModelAuditRow> {
  const current = await readModelSetting(sql);
  const before = current === "invalid" ? { primary: DEFAULT_MODEL_SETTING.primary, backup: [...DEFAULT_MODEL_SETTING.backup] } : current.setting;
  const at = new Date(now).toISOString();
  await sql.batch([
    setKvJsonStmt(sql, MODEL_SETTINGS_NAMESPACE, MODEL_SETTINGS_KEY, {
      primary_alias: next.primary,
      backup: next.backup,
      updated_at: at,
      updated_by: actor,
    }, at),
    sql.prepare(`INSERT INTO ${MODEL_SETTINGS_AUDIT_TABLE} (at, action, unit_id, detail, domain, actor) VALUES (?, 'default_model', 'default', ?, ?, ?)`)
      .bind(at, JSON.stringify({ before, after: next }), MODEL_SETTINGS_AUDIT_DOMAIN, actor),
    sql.prepare(`DELETE FROM ${MODEL_SETTINGS_AUDIT_TABLE} WHERE domain = ? AND seq NOT IN (SELECT seq FROM ${MODEL_SETTINGS_AUDIT_TABLE} WHERE domain = ? ORDER BY seq DESC LIMIT ?)`)
      .bind(MODEL_SETTINGS_AUDIT_DOMAIN, MODEL_SETTINGS_AUDIT_DOMAIN, MODEL_AUDIT_KEEP),
  ]);
  return { at, actor, before, after: next };
}

/** Newest first. A row that does not parse is shown as it was stored, never dropped. */
export async function readModelAudit(sql: SqlDb, limit = 20): Promise<ModelAuditRow[]> {
  const rows = await sql.prepare(`SELECT at, actor, detail FROM ${MODEL_SETTINGS_AUDIT_TABLE} WHERE domain = ? ORDER BY seq DESC LIMIT ?`)
    .bind(MODEL_SETTINGS_AUDIT_DOMAIN, limit)
    .all<{ at: string; actor: string | null; detail: string }>();
  const parseSide = (v: unknown): ModelSetting | GroupChoice => {
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      if (typeof o.group === "string") return { group: o.group, alias: typeof o.alias === "string" ? o.alias : null };
      return { primary: String(o.primary ?? ""), backup: Array.isArray(o.backup) ? o.backup.map(String) : [] };
    }
    return { primary: "", backup: [] };
  };
  const parseDetail = (raw: string): { before: ModelSetting | GroupChoice; after: ModelSetting | GroupChoice } => {
    try {
      const parsed = JSON.parse(raw) as { before?: unknown; after?: unknown };
      return { before: parseSide(parsed?.before), after: parseSide(parsed?.after) };
    } catch {
      return { before: { primary: "", backup: [] }, after: { primary: "", backup: [] } };
    }
  };
  return rows.map(r => ({ at: r.at, actor: r.actor ?? "", ...parseDetail(r.detail) }));
}

const LABELS: Record<string, string> = {
  ember: "Meta Muse Ember 1.1 · Meta AI",
  ds41: "DeepSeek V4.1 Flash · DeepSeek 官方",
  gemini4: "Gemini 4 Argon · Vercel AI Gateway",
  hydrogen: "Gemini 4 Hydrogen · Google AI Studio",
};
/** The admin page's name for an alias. */
export function modelLabel(alias: string): string {
  return LABELS[alias] ?? alias;
}

/** A group row's own alias as it is read now (a retired one is its replacement, #988), or null for the default marker. */
const own = (alias: string | null | undefined) => alias && alias !== GROUP_DEFAULT_ALIAS ? storedAlias(alias) : null;

/**
 * The cloud groups the page can set: every group with a group_models row or an entertainment switch in
 * group_prompt_state (the bot seeds that key for each of its cloud groups), with its own model or null.
 */
export async function listGroupChoices(sql: SqlDb): Promise<(GroupChoice & { switchedAt: string | null })[]> {
  const rows = await listKvNamespace(sql, GROUP_MODELS_NAMESPACE);
  const keys = await sql.prepare("SELECT key FROM kv_state WHERE namespace = 'group_prompt' AND key GLOB 'entertainment:[1-9]*'").all<{ key: string }>();
  const groups = new Map<string, GroupChoice & { switchedAt: string | null }>();
  for (const k of keys) { const g = k.key.slice("entertainment:".length); groups.set(g, { group: g, alias: null, switchedAt: null }); }
  for (const r of rows) groups.set(r.key, { group: r.key, alias: own(r.value), switchedAt: r.updated_at });
  return [...groups.values()].sort((a, b) => a.group.localeCompare(b.group, "en", { numeric: true }));
}

/** Set one listed cloud group's model (a primary choice) or send it back to the default; audited in the same batch. */
export async function writeGroupChoice(sql: SqlDb, group: string, alias: string | null, actor: string, now: number): Promise<ModelAuditRow> {
  const at = new Date(now).toISOString();
  const currentAlias = await getKv(sql, GROUP_MODELS_NAMESPACE, String(Number(group)));
  const before: GroupChoice = { group, alias: own(currentAlias) };
  const after: GroupChoice = { group, alias };
  await sql.batch([
    setKvStmt(sql, GROUP_MODELS_NAMESPACE, String(Number(group)), alias ?? GROUP_DEFAULT_ALIAS, at),
    sql.prepare(`INSERT INTO ${MODEL_SETTINGS_AUDIT_TABLE} (at, action, unit_id, detail, domain, actor) VALUES (?, 'group_model', ?, ?, ?, ?)`)
      .bind(at, `group:${group}`, JSON.stringify({ before, after }), MODEL_SETTINGS_AUDIT_DOMAIN, actor),
    sql.prepare(`DELETE FROM ${MODEL_SETTINGS_AUDIT_TABLE} WHERE domain = ? AND seq NOT IN (SELECT seq FROM ${MODEL_SETTINGS_AUDIT_TABLE} WHERE domain = ? ORDER BY seq DESC LIMIT ?)`)
      .bind(MODEL_SETTINGS_AUDIT_DOMAIN, MODEL_SETTINGS_AUDIT_DOMAIN, MODEL_AUDIT_KEEP),
  ]);
  return { at, actor, before, after };
}
