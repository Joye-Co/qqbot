/**
 * Sync repo `corpus/*.md` + configured `BLOG_ORIGIN` blog/notes into local SQLite `group_corpus`, and optionally run an
 * `xhigh` Bootstrap Dreaming pass over recent `group_messages` episodes (#1718).
 *
 *   pnpm exec tsx scripts/persona-dream-bootstrap.ts [--production | --env staging|production] [--db <sqlite>] [--sync-only] [--from YYYY-MM-DD] [--to YYYY-MM-DD]
 *
 * Uses local SQLite via `openLocalSqlDb` and calls Gemini 4 Hydrogen on Google AI Studio with `xhigh`
 * thinking, key from the private file `~/.config/qqbot/google-ai-studio-key`. Never prints QQ numbers or secrets.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertProductionDbPath, assertStagingDbPath, openLocalSqlDb, resolveSqlitePath, type SqliteEnv } from "../src/db/local-db.js";
import type { SqlDb } from "../src/db/sql.js";
import { syncBlogToCorpus } from "../src/dream/blog-sync.js";
import { runDreamCycle } from "../src/dream/engine.js";
import { GEMINI4_HYDROGEN_LIMITS, GEMINI4_HYDROGEN_MODEL, GOOGLE_AI_STUDIO_BASE_URL, GOOGLE_AI_STUDIO_PROVIDER } from "../src/google-ai-studio.js";
import { geminiStream } from "../src/google-ai-studio-stream.js";
import { normalizeContext } from "@earendil-works/pi-ai";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function syncRepoAboutFiles(sql: SqlDb): Promise<number> {
  const dir = path.join(ROOT, "corpus");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md"));
  const nowIso = new Date().toISOString();
  let written = 0;
  for (const name of files) {
    const value = fs.readFileSync(path.join(dir, name), "utf8");
    const hash = createHash("sha256").update(value).digest("hex");
    const key = `file:${name}`;
    const cur = await sql.prepare("SELECT hash FROM group_corpus WHERE key = ?").bind(key).first<{ hash: string }>();
    if (cur?.hash === hash) continue;
    await sql
      .prepare("INSERT INTO group_corpus(key, value, hash, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, hash = excluded.hash, updated_at = excluded.updated_at")
      .bind(key, value, hash, nowIso)
      .run();
    written++;
  }
  return written;
}

async function callHydrogenXhigh(system: string, user: string): Promise<{ text: string; model: string }> {
  const keyPath = path.join(os.homedir(), ".config/qqbot/google-ai-studio-key");
  if (!fs.existsSync(keyPath)) throw new Error("缺少 ~/.config/qqbot/google-ai-studio-key");
  const apiKey = fs.readFileSync(keyPath, "utf8").trim();
  const model = {
    id: GEMINI4_HYDROGEN_MODEL, name: "Gemini 4 Hydrogen", api: "google-generative-ai" as const, provider: GOOGLE_AI_STUDIO_PROVIDER,
    baseUrl: GOOGLE_AI_STUDIO_BASE_URL, reasoning: true, input: ["text" as const], ...GEMINI4_HYDROGEN_LIMITS,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const context = normalizeContext({ systemPrompt: system, messages: [{ role: "user", content: user, timestamp: Date.now() }] });
  const result = await geminiStream(model, context, {
    apiKey, reasoning: "xhigh", maxTokens: 32768, signal: AbortSignal.timeout(300_000),
  }).result();
  if (result.stopReason === "error" || result.stopReason === "aborted") throw new Error(`Gemini: ${(result.errorMessage ?? result.stopReason).slice(0, 300)}`);
  const content = result.content.filter(block => block.type === "text").map(block => block.text).join("").trim();
  if (!content) throw new Error("Gemini returned empty content");
  return { text: content, model: `${GOOGLE_AI_STUDIO_PROVIDER}/${GEMINI4_HYDROGEN_MODEL}` };
}

async function main() {
  const argv = process.argv.slice(2);
  const argOf = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const envFlag = argOf("--env");
  if (envFlag !== undefined && envFlag !== "staging" && envFlag !== "production") {
    throw new Error("--env 只能是 staging 或 production");
  }
  const env: SqliteEnv = envFlag ?? (argv.includes("--production") ? "production" : "staging");
  const syncOnly = argv.includes("--sync-only");
  const fromDay = argOf("--from") ?? "2026-10-20";
  const toDay = argOf("--to") ?? new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);

  const dbPath = resolveSqlitePath({ db: argOf("--db"), env });
  if (env === "production") assertProductionDbPath(dbPath);
  else assertStagingDbPath(dbPath);

  const local = openLocalSqlDb(dbPath);
  try {
    const aboutWritten = await syncRepoAboutFiles(local.sql);
    const blogResult = await syncBlogToCorpus(local.sql, { maxFetches: 60 });
    console.log(JSON.stringify({ env, aboutWritten, blogChecked: blogResult.checked, blogFetched: blogResult.fetched, blogWritten: blogResult.written }));

    if (syncOnly) return;

    const groupRows = await local.sql.prepare("SELECT DISTINCT group_id FROM group_messages").all<{ group_id: number }>();
    const groups = groupRows.map((r) => Number(r.group_id)).filter((n) => Number.isSafeInteger(n) && n > 0);
    const outcome = await runDreamCycle({
      sql: local.sql,
      groups,
      generate: ({ system, user }: { system: string; user: string }) => callHydrogenXhigh(system, user),
      log: (event: string, data: Record<string, unknown>) => console.log(JSON.stringify({ event, ...data })),
    }, { kind: "bootstrap", fromDay, toDay, skipBlogSync: true, force: true });

    console.log(JSON.stringify({ bootstrap: "done", ...outcome }));
  } finally {
    local.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
