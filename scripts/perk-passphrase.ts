import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { d1Sql, nodeD1 } from '../src/db/sql.js';
import { deleteKv, getKvEntry, setKvJson } from '../src/db/kv-state.js';
import { openNodeSqlite } from '../src/server/sqlite.js';
import {
  PERK_KV_KEY,
  PERK_KV_NAMESPACE,
  parseGroupList,
  parsePerkConfig,
} from '../connector/lib/perk-passphrase.js';

function flagValue(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function readStdinJson(): Record<string, unknown> {
  const raw = fs.readFileSync(0, 'utf8').trim();
  if (!raw) throw new Error('stdin JSON is empty');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('stdin JSON must be an object');
  }
  return parsed as Record<string, unknown>;
}

export async function runPerkPassphraseCli(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<Record<string, unknown>> {
  const [cmd, ...rest] = argv;
  const dbPath = flagValue(rest, '--db') ?? env.QQBOT_DB_PATH ?? '/srv/qqbot/prod/db/qqbot.sqlite';
  if (!cmd || !['set', 'status', 'clear', 'disable'].includes(cmd)) {
    throw new Error('Usage: tsx scripts/perk-passphrase.ts <set|status|clear> [--db <path>] [--stdin]');
  }

  const db = openNodeSqlite(dbPath);
  try {
    const sql = d1Sql(nodeD1(db));
    if (cmd === 'clear' || cmd === 'disable') {
      const removed = await deleteKv(sql, PERK_KV_NAMESPACE, PERK_KV_KEY);
      return { ok: true, action: 'clear', removed, enabled: false };
    }
    if (cmd === 'status') {
      const entry = await getKvEntry(sql, PERK_KV_NAMESPACE, PERK_KV_KEY);
      if (!entry) return { ok: true, enabled: false, configured: false };
      const parsed = parsePerkConfig(entry.value);
      return {
        ok: true,
        configured: true,
        enabled: parsed !== null,
        groupsCount: parsed?.groups.length ?? 0,
        expiresAt: parsed?.expiresAt ?? null,
        updatedAt: entry.updated_at,
      };
    }

    const input = rest.includes('--stdin')
      ? readStdinJson()
      : {
          passphrase: env.PERK_PASSPHRASE,
          baseUrl: env.PERK_BASE_URL,
          apiKey: env.PERK_API_KEY,
          note: env.PERK_NOTE,
          groups: parseGroupList(env.PERK_GROUPS),
          expiresAt: env.PERK_EXPIRES_AT,
        };
    const candidate = {
      enabled: true,
      passphrase: input.passphrase,
      baseUrl: input.baseUrl,
      apiKey: input.apiKey,
      ...(typeof input.note === 'string' && input.note.trim() ? { note: input.note.trim() } : {}),
      groups: parseGroupList(input.groups),
      ...(typeof input.expiresAt === 'string' && input.expiresAt.trim() ? { expiresAt: input.expiresAt.trim() } : {}),
    };
    const valid = parsePerkConfig(candidate);
    if (!valid) {
      throw new Error('Invalid perk config: require non-empty passphrase, http(s) baseUrl, non-whitespace apiKey, and future expiresAt (if set)');
    }
    await setKvJson(sql, PERK_KV_NAMESPACE, PERK_KV_KEY, valid);
    return {
      ok: true,
      action: 'set',
      enabled: true,
      groupsCount: valid.groups.length,
      expiresAt: valid.expiresAt ?? null,
    };
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runPerkPassphraseCli(process.argv.slice(2)).then(out => {
    console.log(JSON.stringify(out));
  }).catch(err => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
