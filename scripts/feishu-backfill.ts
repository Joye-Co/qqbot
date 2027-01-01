/**
 * Optional cold-start knowledge backfill CLI for an authorized Feishu / Lark group (#90).
 *
 * Pulls recent group messages (default 180 days, newest-first slices), deduplicates referenced
 * Feishu documents and public links, pre-filters low-signal noise, and distills private draft
 * entries with checkpoint resume. Never writes to public_* tables or logs raw IDs / secrets.
 *
 * Usage:
 *   pnpm exec tsx scripts/feishu-backfill.ts --chat-id <oc_...> [options]
 *   pnpm exec tsx scripts/feishu-backfill.ts --input <export.jsonl> --chat-id <label> [options]
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createJsonFileAdapter,
  createLarkCliAdapter,
  createOpenAiCompatGenerator,
  createSafeHttpLinkFetcher,
  hashChatId,
  loadFeishuMessagesFromFile,
  runFeishuBackfill,
} from '../src/feishu-backfill/index.js';

const USAGE = `Usage: pnpm exec tsx scripts/feishu-backfill.ts --chat-id <id> [options]

Options:
  --chat-id <id>         Feishu chat_id (or logical label when using --input)
  --days <n>             Lookback window in days (default: 180, max: 365)
  --as <user|bot>        lark-cli identity (default: user)
  --profile <name>       Optional lark-cli profile name
  --lark-bin <path>      Optional lark-cli binary path (default: lark-cli)
  --input <file>         Read offline exported JSON/JSONL messages instead of lark-cli
  --out <dir>            Output directory (default: data/feishu-backfill/<chat-hash>)
  --dry-run              Fetch/cluster/pre-filter only without calling LLM
  --fetch-resources      Also fetch docs & links during --dry-run
  --no-links             Skip fetching external HTTP links
  --max-docs <n>         Max unique Feishu docs to fetch (default: 100)
  --max-links <n>        Max unique external links to fetch (default: 100)
  --max-llm-calls <n>    Max LLM batches per run (default: 60)
  --model <id>           Model ID for OpenAI-compatible endpoint (env: FEISHU_BACKFILL_MODEL)
  --api-base <url>       API base URL (env: FEISHU_BACKFILL_API_BASE)
  --api-key-env <name>   Env var holding API key (default: FEISHU_BACKFILL_API_KEY)
  -h, --help             Show this help message`;

function parseIntFlag(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`invalid ${name}: ${raw}`);
  return n;
}

export async function runCli(argv: string[]): Promise<number> {
  if (argv.includes('-h') || argv.includes('--help')) {
    console.log(USAGE);
    return 0;
  }

  const argOf = (flag: string): string | undefined => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
  };

  const chatId = argOf('--chat-id');
  if (!chatId) {
    console.error('Missing required --chat-id\n\n' + USAGE);
    return 2;
  }

  const asFlag = argOf('--as') ?? 'user';
  if (asFlag !== 'user' && asFlag !== 'bot') {
    throw new Error('--as must be "user" or "bot"');
  }

  const dryRun = argv.includes('--dry-run');
  const fetchResourcesInDryRun = argv.includes('--fetch-resources');
  const skipLinks = argv.includes('--no-links');
  const inputPath = argOf('--input');
  const outDir = path.resolve(argOf('--out') ?? path.join('data', 'feishu-backfill', hashChatId(chatId)));

  let generate: ((system: string, prompt: string, timeoutMs: number) => Promise<string>) | undefined;
  if (!dryRun) {
    const apiBase = argOf('--api-base') ?? process.env.FEISHU_BACKFILL_API_BASE;
    const model = argOf('--model') ?? process.env.FEISHU_BACKFILL_MODEL;
    const keyEnv = argOf('--api-key-env') ?? 'FEISHU_BACKFILL_API_KEY';
    const apiKey = process.env[keyEnv];
    if (!apiBase || !model || !apiKey) {
      throw new Error(`LLM distillation requires --api-base, --model, and env ${keyEnv} (or pass --dry-run)`);
    }
    generate = createOpenAiCompatGenerator({ apiBase, apiKey, model });
  }

  const fetchLink = skipLinks ? undefined : createSafeHttpLinkFetcher();
  const adapter = inputPath
    ? createJsonFileAdapter({
      messages: loadFeishuMessagesFromFile(inputPath),
      fetchLink,
      generate,
    })
    : createLarkCliAdapter({
      bin: argOf('--lark-bin'),
      as: asFlag,
      profile: argOf('--profile'),
      fetchLink,
      generate,
    });

  const result = await runFeishuBackfill(adapter, {
    chatId,
    outDir,
    days: parseIntFlag(argOf('--days'), '--days'),
    dryRun,
    fetchResourcesInDryRun,
    maxDocs: parseIntFlag(argOf('--max-docs'), '--max-docs'),
    maxLinks: parseIntFlag(argOf('--max-links'), '--max-links'),
    maxLlmCalls: parseIntFlag(argOf('--max-llm-calls'), '--max-llm-calls'),
    log: (event, data) => console.log(JSON.stringify({ event, ...data })),
  });

  console.log(JSON.stringify({
    status: result.status,
    chatHash: result.chatHash,
    estimatedLlmBatches: result.estimatedLlmBatches,
    remainingClusters: result.remainingClusters,
    stats: result.stats,
  }));
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  runCli(process.argv.slice(2))
    .then((code) => { if (code !== 0) process.exit(code); })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
