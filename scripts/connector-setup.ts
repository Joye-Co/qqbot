/**
 * 转发程序的一次性配置（#328）：生成 <配置目录>/connector.json（0600），并给出在 VPS `/etc/qqbot/<env>.env` 配置 `CONNECTOR_KEY` 的指引。
 * 在 Mac mini 上、要运行转发程序的那个用户的仓库检出目录里执行：
 *
 *   pnpm exec tsx scripts/connector-setup.ts --url wss://relay-staging.example.com/connect
 *
 * - 环境、端口、群号从这个检出目录的 config 里取：staging 用 3301/3302 和 config.groups，生产用 3201/3202。
 * - 已经有 connector.json 时拒绝执行（重新生成会换掉密钥），确实要换就加 --force。
 * - 只打印 NapCat 要填的地址和 token 与 VPS env 同步步骤，不打印 CONNECTOR_KEY。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRepoConfig } from '../src/db/local-db.js';
import { writeFileAtomic } from '../src/atomic-file.js';

const isStaging = (cfg: any): boolean => cfg?.environment === 'staging';
const configDir = () => process.env.QQBOT_CONFIG_DIR || path.join(os.homedir(), '.config', 'qqbot');
const VALID_HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function connectorConfig(url: string, cfg: any, random = (n: number) => crypto.randomBytes(n).toString('base64url')) {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error('--url 不是合法的地址'); }
  if (u.protocol !== 'wss:' || u.pathname !== '/connect' || u.search || u.hash || u.port || u.username || u.password) {
    throw new Error('--url 要写成 wss://<中继域名>/connect');
  }
  const hostname = u.hostname.toLowerCase();
  if (!VALID_HOST.test(hostname)) {
    throw new Error('--url 的域名不合法，必须是完整的公开域名');
  }
  const staging = isStaging(cfg);
  const urlIsStaging = /(?:^|[.-])staging(?:[.-]|$)/.test(hostname);
  if (staging !== urlIsStaging) {
    throw new Error(`这个检出目录是${staging ? ' staging' : '生产'}，但 --url 指向的是${staging ? '生产' : ' staging'}的中继域名`);
  }
  const groups = (cfg.groups ?? []).map(Number).filter((g: number) => Number.isSafeInteger(g) && g > 0);
  if (staging && !groups.length) throw new Error('staging 的 config 里没有 groups');
  return {
    env: staging ? 'staging' : 'production',
    url: u.href,
    key: random(32),
    napcatToken: random(24),
    listenPort: staging ? 3301 : 3201,
    healthPort: staging ? 3302 : 3202,
    ...(staging ? { groups } : {}),
  };
}

/**
 * Generates and atomically writes `file` (0600) for `url`. Refuses to overwrite an existing
 * `connector.json` unless `force` is true.
 */
export function setup({ file, url, cfg, force = false }: { file: string; url: string; cfg: any; force?: boolean }) {
  if (fs.existsSync(file) && !force) throw new Error(`${file} 已经存在。重新生成会换掉密钥，确实要换就加 --force`);
  const c = connectorConfig(url, cfg);
  writeFileAtomic(file, JSON.stringify(c, null, 2) + '\n', 0o600);
  return c;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const args = process.argv.slice(2);
  const urlIndex = args.indexOf('--url');
  const url = urlIndex >= 0 ? args[urlIndex + 1] : undefined;
  const file = path.join(configDir(), 'connector.json');
  try {
    if (urlIndex < 0 || !url) throw new Error('用法: pnpm exec tsx scripts/connector-setup.ts --url wss://<中继域名>/connect [--force]');
    const c = setup({ file, url, cfg: loadRepoConfig(), force: args.includes('--force') });
    const vpsEnv = c.env === 'staging' ? 'staging' : 'prod';
    console.log(`已写入 ${file}（0600），环境：${c.env}`);
    console.log(`\n在 VPS 的 /etc/qqbot/${vpsEnv}.env 中设置 CONNECTOR_KEY（从本机 ${file} 的 key 字段复制，不要打印到日志），然后重启服务：`);
    console.log(`  sudo systemctl restart qqbot-connector@${vpsEnv} qqbot-app@${vpsEnv}`);
    console.log('\n在 NapCat 的网络配置里新增一个“WebSocket 客户端”（反向 WS）：');
    console.log(`  地址：ws://127.0.0.1:${c.listenPort}`);
    console.log(`  token：${c.napcatToken}`);
    console.log(`然后启动：pm2 start connector/host/main.js --name ${c.env === 'staging' ? 'qqbot-connector-staging' : 'qqbot-connector'} --interpreter "$(command -v node)"`);
  } catch (e: any) {
    console.error(`未完成：${e?.message ?? e}`);
    process.exitCode = 1;
  }
}
