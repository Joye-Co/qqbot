#!/usr/bin/env node
// 不跑 JS 的抓取验收（#1371，总 issue #1363 切片 8）。
// 对一个站点根抓固定页面清单加 sitemap 里随机的 /qa/、/a/ 页，每页用 4 种 UA 各取一次，
// 逐页检查正文、元数据和一致性。只发 GET，不带 cookie，不写文件以外的任何东西（--json 才写文件）。
// 用法：node scripts/crawl-check.mjs --base https://example.test [--json out.json] [--seed N] [--samples 5]
//        [--min-text 200] [--delay 200] [--header 'Name: value']...
// 退出码：0 无失败项（待办、零星限流不算失败）；1 有失败项；2 参数错误或 --json 文件写不进去（报告仍会打印）；
//        3 没有失败项，但被限流到什么都没检查成（通过 0，或限流占比超过一半），不能当作通过（#1449）。
// --delay：每个请求之间至少间隔的毫秒数（默认 200），避免短时间从同一 IP 打满公开读限流；429 记为「限流」，不记页面失败。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const USER_AGENTS = {
  browser: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  GPTBot: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.1; +https://openai.com/gptbot',
  ClaudeBot: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)',
  Googlebot: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
};

// 全站默认 title（SPA 外壳里的那个）。页面 title 等于它，说明没有服务端输出。
export const DEFAULT_TITLE = '夹夹 · Agent 工程踩坑问答';

export const PAGE_CHECKS = ['status', 'title', 'description', 'canonical', 'h1', 'text', 'links', 'jsonld', 'ua-same', 'pii'];

// `pending`：这些检查在对应切片合入前允许失败，失败记为「待办」，不计入退出码。
// 切片合入后，把对应页面的 pending 删掉（改成「必须通过」），并在同一个 PR 里更新这份清单。
const ALL = PAGE_CHECKS;
export const FIXED_PAGES = [
  { path: '/', pending: ALL, slice: '#1365' },
  { path: '/entries', pending: ALL, slice: '#1365' },
  { path: '/discussions', pending: ALL, slice: '#1365' },
  { path: '/topics', pending: ALL, slice: '#1366' },
  { path: '/interviews', pending: ALL, slice: '#1367', allowFewLinks: true },
  { path: '/reports', pending: ALL, slice: '#1367', allowFewLinks: true },
  { path: '/trends', pending: ALL, slice: '#1367' },
  { path: '/about', pending: ALL, slice: '#1367' },
  { path: '/picks', pending: ALL, slice: '#1367' },
  { path: '/updates', pending: ['jsonld'], slice: '#1370' },
];
// 从 sitemap 抽样的页面：正文已经是服务端输出，JSON-LD 归 #795，语义化和相关链接归 #1368。
export const SAMPLE_PENDING = {
  '/qa/': ['jsonld'],
  '/a/': ['jsonld'],
};
// 站点级检查的待办：key 是检查名，值是等待的 issue。
export const SITE_PENDING = {
  'llms.txt': '#795',
  'qa.md': '#1369',
  'accept-markdown': '#1369',
};

// sitemapindex 最多取这么多个子 sitemap，多的不取（报告里会写出来）。
export const MAX_CHILD_SITEMAPS = 20;
export const DEFAULT_DELAY_MS = 200;
// 专用退出码：限流太多，等于没检查成。限流项仍不计入失败，所以有失败项时仍是 1。
export const EXIT_RATE_LIMITED = 3;
export const RATE_LIMIT_RATIO = 0.5;

export function exitCodeFor(summary) {
  if (summary.fail > 0) return 1;
  if (summary.limited > 0 && (summary.pass === 0 || summary.limited / summary.total > RATE_LIMIT_RATIO)) return EXIT_RATE_LIMITED;
  return 0;
}

const MISSING_PATH = '/__crawl-check-missing-page__';

export function parseArgs(argv) {
  const opts = { base: '', json: '', seed: null, samples: 5, minText: 200, delay: DEFAULT_DELAY_MS, headers: {}, format: 'text' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} 缺少参数`);
      return v;
    };
    if (a === '--base') opts.base = next();
    else if (a === '--json') opts.json = next();
    else if (a === '--seed') opts.seed = Number(next());
    else if (a === '--samples') opts.samples = Number(next());
    else if (a === '--min-text') opts.minText = Number(next());
    else if (a === '--delay') opts.delay = Number(next());
    else if (a === '--format') opts.format = next();
    else if (a === '--header') {
      // 给 staging 的 Access 之类使用；值只用于请求，不进入任何输出。
      const h = next();
      const at = h.indexOf(':');
      if (at < 1) throw new Error('--header 需要 "Name: value"');
      const name = h.slice(0, at).trim();
      if (/^cookie$/i.test(name)) throw new Error('不允许带 Cookie');
      opts.headers[name] = h.slice(at + 1).trim();
    } else throw new Error(`未知参数 ${a}`);
  }
  if (!/^https?:\/\/[^/\s]+\/?$/.test(opts.base)) throw new Error('--base 需要站点根，例如 https://example.test');
  opts.base = opts.base.replace(/\/$/, '');
  if (!Number.isInteger(opts.samples) || opts.samples < 0) throw new Error('--samples 需要非负整数');
  if (!Number.isFinite(opts.minText) || opts.minText < 0) throw new Error('--min-text 需要非负数');
  if (!Number.isFinite(opts.delay) || opts.delay < 0) throw new Error('--delay 需要非负数（毫秒）');
  if (opts.seed !== null && !Number.isInteger(opts.seed)) throw new Error('--seed 需要整数');
  if (!['text', 'json'].includes(opts.format)) throw new Error('--format 只能是 text 或 json');
  return opts;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function sampleLocs(locs, n, rand) {
  const pool = [...locs];
  const out = [];
  while (out.length < n && pool.length) out.push(pool.splice(Math.floor(rand() * pool.length), 1)[0]);
  return out;
}

export function isSitemapIndex(xml) {
  return /<sitemapindex\b/.test(xml);
}

export function parseSitemap(xml) {
  return [...xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/g)].map(m => decodeEntities(m[1]));
}

function decodeEntities(s) {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");
}

function attr(tag, name) {
  const m = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(tag);
  return m ? decodeEntities(m[2] ?? m[3] ?? '') : null;
}

export function analyzeHtml(html, base) {
  const jsonLdRaw = [...html.matchAll(/<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]);
  const jsonLd = jsonLdRaw.map(raw => { try { return { ok: true, value: JSON.parse(raw), raw }; } catch { return { ok: false, raw }; } });
  const body = html.replace(/<script\b[\s\S]*?<\/script>/gi, '').replace(/<style\b[\s\S]*?<\/style>/gi, '').replace(/<!--[\s\S]*?-->/g, '');
  const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(body)?.[1] ?? '').replace(/\s+/g, ' ').trim();
  let description = null, canonical = null;
  for (const m of body.matchAll(/<meta\b[^>]*>/gi)) {
    if (attr(m[0], 'name')?.toLowerCase() === 'description') description = attr(m[0], 'content');
  }
  for (const m of body.matchAll(/<link\b[^>]*>/gi)) {
    if (attr(m[0], 'rel')?.toLowerCase() === 'canonical') canonical = attr(m[0], 'href');
  }
  const bodyOnly = (/<body\b[^>]*>([\s\S]*)<\/body>/i.exec(body)?.[1]) ?? body;
  const h1Count = (bodyOnly.match(/<h1\b/gi) ?? []).length;
  const text = decodeEntities(bodyOnly.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  let links = 0;
  const host = new URL(base).host;
  for (const m of bodyOnly.matchAll(/<a\b[^>]*>/gi)) {
    const href = attr(m[0], 'href');
    if (!href || href.startsWith('#') || /^(mailto|tel|javascript):/i.test(href)) continue;
    try {
      const u = new URL(href, base);
      if (u.host === host && /^https?:$/.test(u.protocol)) links++;
    } catch { /* 无法解析的 href 不算内部链接 */ }
  }
  return { title, description, canonical, h1Count, text, links, jsonLd, visible: [text, title, description ?? '', ...jsonLdRaw].join('\n') };
}

// 邮箱、手机号、连续 5 位以上数字。只看可见文字、title、description 和 JSON-LD，不看脚本。
export function findPii(s) {
  const hits = [];
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/.test(s)) hits.push('邮箱');
  if (/(?<!\d)1[3-9]\d{9}(?!\d)/.test(s)) hits.push('手机号');
  if (/\d{5,}/.test(s)) hits.push('连续 5 位以上数字');
  return hits;
}

const sha = s => crypto.createHash('sha256').update(s).digest('hex');

export async function fetchOnce(fetchImpl, url, { ua, accept, headers }) {
  const h = { 'user-agent': ua, accept: accept ?? 'text/html,application/xhtml+xml,*/*;q=0.8', ...headers };
  const started = Date.now();
  try {
    const res = await fetchImpl(url, { method: 'GET', headers: h, redirect: 'manual', credentials: 'omit' });
    const buf = Buffer.from(await res.arrayBuffer());
    return { ok: true, status: res.status, type: res.headers.get('content-type') ?? '', location: res.headers.get('location'), body: buf.toString('utf8'), bytes: buf.length, ms: Date.now() - started };
  } catch (e) {
    return { ok: false, status: 0, type: '', body: '', bytes: 0, ms: Date.now() - started, error: e instanceof Error ? e.message : String(e) };
  }
}

function result(scope, path, check, ok, detail, pending, limited = false) {
  // state: pass / fail / todo（待办，失败但被允许）/ todo-pass（待办项已经通过，可以改成必须通过）/ limited（被限流 429，没检查成）
  if (limited) return { scope, path, check, state: 'limited', detail: detail ?? '', ...(pending ? { waiting: pending } : {}) };
  const state = ok ? (pending ? 'todo-pass' : 'pass') : (pending ? 'todo' : 'fail');
  return { scope, path, check, state, detail: detail ?? '', ...(pending ? { waiting: pending } : {}) };
}

export function checkPage({ path, responses, pending = [], slice = '', allowFewLinks = false, minText, base, titleCounts }) {
  const out = [];
  const isPending = c => (pending.includes(c) ? slice || '待办' : '');
  const add = (check, ok, detail) => out.push(result('page', path, check, ok, ok ? '' : detail, isPending(check)));
  const first = responses.browser;
  const limitedUa = Object.entries(responses).filter(([, r]) => r.status === 429).map(([k]) => k);
  if (limitedUa.length) {
    // 被限流的页面没取到正文，逐项检查没有意义；记一条「限流」，不算页面失败。
    return [result('page', path, 'rate-limit', false, `被限流（429）：${limitedUa.join('、')}；调大 --delay 后重跑`, '', true)];
  }
  add('status', first.ok && first.status === 200, first.ok ? `状态码 ${first.status}` : `请求失败：${first.error}`);
  const hashes = Object.fromEntries(Object.entries(responses).map(([k, r]) => [k, r.ok ? sha(r.body) : 'error']));
  const same = new Set(Object.values(hashes)).size === 1 && !Object.values(hashes).includes('error');
  add('ua-same', same, `四种 UA 响应体不同：${Object.entries(hashes).map(([k, v]) => `${k}=${v.slice(0, 8)}`).join(' ')}`);
  if (!first.ok || first.status !== 200) {
    for (const c of PAGE_CHECKS.filter(c => !['status', 'ua-same'].includes(c))) add(c, false, '页面没有取到 200，未检查');
    return out;
  }
  const a = analyzeHtml(first.body, base);
  add('title', !!a.title && a.title !== DEFAULT_TITLE && (titleCounts.get(a.title) ?? 0) === 1,
    !a.title ? '没有 title' : a.title === DEFAULT_TITLE ? 'title 是全站默认值' : `title 在清单内重复：${a.title}`);
  add('description', !!a.description?.trim(), '没有 description');
  add('canonical', !!a.canonical?.trim(), '没有 canonical');
  add('h1', a.h1Count === 1, `h1 数量为 ${a.h1Count}，应恰好 1 个`);
  const len = [...a.text].length;
  add('text', len >= minText, `正文 ${len} 字，少于 ${minText}`);
  const minLinks = allowFewLinks ? 0 : 5;
  add('links', a.links >= minLinks, `内部链接 ${a.links} 个，少于 ${minLinks}`);
  const bad = a.jsonLd.filter(j => !j.ok).length;
  add('jsonld', a.jsonLd.length > 0 && bad === 0, a.jsonLd.length === 0 ? '没有 JSON-LD' : `${bad} 段 JSON-LD 无法解析`);
  const pii = findPii(a.visible);
  add('pii', pii.length === 0, `含有：${pii.join('、')}`);
  return out;
}

const realSleep = ms => new Promise(r => setTimeout(r, ms));

export async function runCrawlCheck({ base, fetchImpl = fetch, seed = null, samples = 5, minText = 200, headers = {}, delay = 0, sleep = realSleep, maxSitemaps = MAX_CHILD_SITEMAPS }) {
  const actualSeed = seed ?? Math.floor(Math.random() * 2 ** 31);
  const rand = mulberry32(actualSeed);
  let requested = 0;
  // 第一个请求之后，每个请求前先等 delay 毫秒。
  const get = async (path, ua = USER_AGENTS.browser, accept) => {
    if (requested++ > 0 && delay > 0) await sleep(delay);
    return fetchOnce(fetchImpl, base + path, { ua, accept, headers });
  };
  const limitedDetail = r => `被限流（429），没检查成；调大 --delay 后重跑`;
  // 站点级结果：429 记「限流」，其余照 ok 判断。
  const site = (p, check, r, ok, detail, pending) =>
    result('site', p, check, ok, r.status === 429 ? limitedDetail(r) : detail, pending, r.status === 429);
  const results = [];
  const rows = [];

  // 站点级：robots / sitemap
  const robots = await get('/robots.txt');
  results.push(site('/robots.txt', 'robots', robots, robots.status === 200 && /^\s*user-agent:/im.test(robots.body) && /^\s*sitemap:/im.test(robots.body),
    robots.ok ? `状态 ${robots.status}，需要 200 且有 User-agent 和 Sitemap 行` : `请求失败：${robots.error}`));
  const sitemap = await get('/sitemap.xml');
  let locs = [];
  let sitemapLimited = sitemap.status === 429;
  const sitemapInfo = { index: false, children: 0, fetched: 0, skipped: 0, capped: 0, max: maxSitemaps };
  if (sitemap.status === 200) {
    if (isSitemapIndex(sitemap.body)) {
      // sitemapindex：逐个取子 sitemap（有上限）。子 sitemap 只取路径、一律请求 --base 的站点（和抽样页一样），所以 --header 的凭据不会发到别的主机。
      sitemapInfo.index = true;
      const kids = parseSitemap(sitemap.body);
      sitemapInfo.children = kids.length;
      sitemapInfo.capped = Math.max(0, kids.length - maxSitemaps);
      for (const kid of kids.slice(0, maxSitemaps)) {
        let u;
        try { u = new URL(kid); } catch { u = null; }
        if (!u || !/^https?:$/.test(u.protocol)) {
          sitemapInfo.skipped++;
          results.push(result('site', kid, 'sitemap-child', false, '子 sitemap 地址无法解析，已跳过'));
          continue;
        }
        const r = await get(u.pathname + u.search);
        sitemapInfo.fetched++;
        if (r.status === 429) { sitemapLimited = true; results.push(site(u.pathname, 'sitemap-child', r, false, '')); continue; }
        const ok = r.status === 200 && /<urlset\b/.test(r.body);
        results.push(result('site', u.pathname, 'sitemap-child', ok, r.ok ? `状态 ${r.status}，需要 200 且有 urlset` : `请求失败：${r.error}`));
        if (ok) locs.push(...parseSitemap(r.body));
      }
    } else locs = parseSitemap(sitemap.body);
  }
  // 子 sitemap 之间、urlset 内的重复地址只保留一个，否则同一页会被抽到两次。
  locs = [...new Set(locs)];
  results.push(result('site', '/sitemap.xml', 'sitemap',
    sitemap.status === 200 && (sitemapInfo.index ? /<sitemapindex\b/.test(sitemap.body) : /<urlset\b/.test(sitemap.body)) && locs.length > 0,
    sitemap.ok ? `状态 ${sitemap.status}，需要 200 且有 urlset（或 sitemapindex）和 loc` : `请求失败：${sitemap.error}`,
    undefined, sitemapLimited));

  const toPath = loc => { try { const u = new URL(loc); return u.pathname + u.search; } catch { return null; } };
  const pick = prefix => sampleLocs(locs.map(toPath).filter(p => p && p.startsWith(prefix) && p.length > prefix.length), samples, rand);
  const qaPaths = pick('/qa/');
  const aPaths = pick('/a/');
  if (samples > 0 && !sitemapLimited) {
    if (qaPaths.length < samples) results.push(result('site', '/sitemap.xml', 'sample-qa', false, `sitemap 里只有 ${qaPaths.length} 个 /qa/，需要 ${samples}`));
    if (aPaths.length < samples) results.push(result('site', '/sitemap.xml', 'sample-a', false, `sitemap 里只有 ${aPaths.length} 个 /a/，需要 ${samples}`));
  }

  const pages = [
    ...FIXED_PAGES,
    ...qaPaths.map(path => ({ path, pending: SAMPLE_PENDING['/qa/'], slice: '#795' })),
    ...aPaths.map(path => ({ path, pending: SAMPLE_PENDING['/a/'], slice: '#795' })),
  ];

  // 逐页：4 种 UA 各取一次
  const fetched = [];
  for (const p of pages) {
    const responses = {};
    for (const [name, ua] of Object.entries(USER_AGENTS)) responses[name] = await get(p.path, ua);
    fetched.push({ p, responses });
  }
  const titleCounts = new Map();
  for (const { responses } of fetched) {
    const r = responses.browser;
    if (r.status === 200) {
      const t = analyzeHtml(r.body, base).title;
      if (t) titleCounts.set(t, (titleCounts.get(t) ?? 0) + 1);
    }
  }
  for (const { p, responses } of fetched) {
    const rs = checkPage({ ...p, responses, minText, base, titleCounts });
    results.push(...rs);
    const hashes = Object.fromEntries(Object.entries(responses).map(([k, r]) => [k, r.ok ? sha(r.body).slice(0, 8) : 'error']));
    rows.push({ path: p.path, status: responses.browser.status, bytes: responses.browser.bytes, ms: responses.browser.ms, hashes, limited: rs.filter(r => r.state === 'limited').length, failed: rs.filter(r => r.state === 'fail').length, todo: rs.filter(r => r.state === 'todo').length });
  }

  // 站点级：不存在的路径、llms.txt、Markdown
  const missing = await get(MISSING_PATH);
  results.push(site(MISSING_PATH, 'not-found-404', missing, missing.status === 404, missing.ok ? `状态 ${missing.status}，应为 404` : `请求失败：${missing.error}`));
  const llms = await get('/llms.txt');
  results.push(site('/llms.txt', 'llms.txt', llms, llms.status === 200 && /^#\s+\S/m.test(llms.body), llms.ok ? `状态 ${llms.status}，需要 200 且以 # 标题开头` : `请求失败：${llms.error}`, SITE_PENDING['llms.txt']));
  const mdSample = qaPaths[0] ?? aPaths[0];
  if (mdSample) {
    const md = await get(`${mdSample}.md`);
    results.push(site(`${mdSample}.md`, 'qa.md', md, md.status === 200 && /markdown|text\/plain/i.test(md.type) && !/<html/i.test(md.body),
      md.ok ? `状态 ${md.status}，类型 ${md.type || '无'}，需要 200 的 Markdown` : `请求失败：${md.error}`, SITE_PENDING['qa.md']));
    const acc = await get(mdSample, USER_AGENTS.browser, 'text/markdown');
    results.push(site(mdSample, 'accept-markdown', acc, acc.status === 200 && /markdown/i.test(acc.type) && !/<html/i.test(acc.body),
      acc.ok ? `状态 ${acc.status}，类型 ${acc.type || '无'}，Accept: text/markdown 应返回 Markdown` : `请求失败：${acc.error}`, SITE_PENDING['accept-markdown']));
  } else {
    const why = sitemapLimited ? 'sitemap 被限流，没有可抽样的页面' : 'sitemap 里没有可抽样的页面';
    results.push(result('site', '/qa/', 'qa.md', false, `${why}，无法检查 .md`, SITE_PENDING['qa.md'], sitemapLimited));
    results.push(result('site', '/qa/', 'accept-markdown', false, `${why}，无法检查 Accept: text/markdown`, SITE_PENDING['accept-markdown'], sitemapLimited));
  }

  const count = s => results.filter(r => r.state === s).length;
  const summary = { base, seed: actualSeed, total: results.length, pass: count('pass'), fail: count('fail'), todo: count('todo'), todoPass: count('todo-pass'), limited: count('limited'), delay, ...(sitemapInfo.index ? { sitemapIndex: { children: sitemapInfo.children, fetched: sitemapInfo.fetched, skipped: sitemapInfo.skipped, capped: sitemapInfo.capped, max: sitemapInfo.max } } : {}) };
  return { summary, rows, results };
}

export function formatReport({ summary, rows, results }) {
  const lines = [];
  lines.push(`抓取验收 ${summary.base}（seed ${summary.seed}）`);
  lines.push('');
  lines.push('| 路径 | 状态 | 字节 | 毫秒 | 四种 UA hash | 失败 | 待办 | 限流 |');
  lines.push('|---|---|---|---|---|---|---|---|');
  for (const r of rows) {
    const h = Object.values(r.hashes);
    lines.push(`| ${r.path} | ${r.status} | ${r.bytes} | ${r.ms} | ${new Set(h).size === 1 ? h[0] : '不一致'} | ${r.failed} | ${r.todo} | ${r.limited ?? 0} |`);
  }
  const bad = results.filter(r => r.state === 'fail');
  if (bad.length) {
    lines.push('', '失败项：');
    for (const r of bad) lines.push(`- FAIL ${r.path} [${r.check}] ${r.detail}`);
  }
  const todo = results.filter(r => r.state === 'todo');
  if (todo.length) {
    const by = new Map();
    for (const r of todo) { const k = `${r.path} ← ${r.waiting}`; by.set(k, [...(by.get(k) ?? []), r.check]); }
    lines.push('', '待办（对应切片合入前允许失败）：');
    for (const [k, checks] of by) lines.push(`- TODO ${k}：${checks.join('、')}`);
  }
  // READY：某个页面（或站点级项）所有待办检查都通过了才输出一行；还有一项没过就不提示。
  const groups = new Map();
  for (const r of results) {
    if (!r.waiting) continue;
    const k = `${r.scope} ${r.path}`;
    const g = groups.get(k) ?? { path: r.path, waiting: r.waiting, checks: [], all: true };
    g.checks.push(r.check);
    if (r.state !== 'todo-pass') g.all = false;
    groups.set(k, g);
  }
  const ready = [...groups.values()].filter(g => g.all);
  if (ready.length) {
    lines.push('', '待办项已全部通过，可以改成必须通过：');
    for (const g of ready) lines.push(`- READY ${g.path}（${g.waiting}）：${g.checks.join('、')}`);
  }
  const limited = results.filter(r => r.state === 'limited');
  if (limited.length) {
    lines.push('', '限流（429，没检查成，不算失败；调大 --delay 后重跑）：');
    for (const r of limited) lines.push(`- LIMITED ${r.path} [${r.check}]`);
  }
  const si = summary.sitemapIndex;
  if (si?.skipped > 0) lines.push('', `sitemapindex 有 ${si.skipped} 个子 sitemap 地址无法解析，已跳过（不是触顶）。`);
  if (si?.capped > 0) lines.push('', `sitemapindex 共 ${si.children} 个子 sitemap，超过上限 ${si.max} 个，只取了前 ${si.max} 个。`);
  if (exitCodeFor(summary) === EXIT_RATE_LIMITED) {
    lines.push('', `限流太多（通过 ${summary.pass}，限流 ${summary.limited}/${summary.total}），几乎没检查成：退出码 ${EXIT_RATE_LIMITED}，不要当作通过；调大 --delay 后重跑。`);
  }
  lines.push('', `合计 ${summary.total} 项：通过 ${summary.pass}，失败 ${summary.fail}，待办 ${summary.todo}，待办已通过 ${summary.todoPass}，限流 ${summary.limited ?? 0}`);
  return lines.join('\n');
}

// 返回空串表示 --json 路径可写；否则返回中文说明。
export function checkWritable(file) {
  const dir = path.dirname(path.resolve(file));
  try {
    if (!fs.statSync(dir).isDirectory()) return `无法写入 --json 文件 ${file}：${dir} 不是目录`;
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) return `无法写入 --json 文件 ${file}：它是目录`;
    fs.accessSync(dir, fs.constants.W_OK);
  } catch (e) {
    return `无法写入 --json 文件 ${file}：目录 ${dir} 不存在或不可写（${e && e.code ? e.code : e}）`;
  }
  return '';
}

export async function main(argv, { fetchImpl = fetch, stdout = process.stdout, stderr = process.stderr } = {}) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) {
    stderr.write(`参数错误：${e instanceof Error ? e.message : e}\n`);
    return 2;
  }
  // --json 的目录先校验：不能写就先提示，但照样跑完、打印报告，最后退出码 2。
  let jsonError = opts.json ? checkWritable(opts.json) : '';
  if (jsonError) stderr.write(`${jsonError}\n`);
  const report = await runCrawlCheck({ ...opts, fetchImpl });
  if (opts.json && !jsonError) {
    try { fs.writeFileSync(opts.json, JSON.stringify(report, null, 2) + '\n'); } catch (e) {
      jsonError = `无法写入 --json 文件 ${opts.json}：${e instanceof Error ? e.message : e}`;
      stderr.write(`${jsonError}\n`);
    }
  }
  stdout.write((opts.format === 'json' ? JSON.stringify(report, null, 2) : formatReport(report)) + '\n');
  if (jsonError) return 2;
  return exitCodeFor(report.summary);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
