// 抓取验收脚本的离线测试（#1371）：本地起一个假站点，验证每条检查都能报出失败，
// 以及脚本只发 GET、不带 cookie、退出码和 JSON 输出。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkTmp } from '../tmp-dir.ts';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
// @ts-ignore .mjs 脚本没有类型声明
import { DEFAULT_TITLE, EXIT_RATE_LIMITED, FIXED_PAGES, MAX_CHILD_SITEMAPS, analyzeHtml, findPii, formatReport, main, parseArgs, parseSitemap, runCrawlCheck, sampleLocs } from '../../scripts/crawl-check.mjs';

type Route = { status?: number; type?: string; body: string | ((req: http.IncomingMessage) => string) };
type Site = { routes: Map<string, Route>; seen: { method: string; url: string; cookie?: string }[]; all429?: boolean };

const LONG = '这是一段足够长的正文，用来满足最小字数的要求。'.repeat(20);
const links = (n: number) => Array.from({ length: n }, (_, i) => `<a href="/qa/${i + 1}-x">问题 ${i}</a>`).join('');

function page(url: string, over: Partial<Record<'title' | 'desc' | 'canonical' | 'h1' | 'text' | 'links' | 'jsonld' | 'extra', string>> = {}) {
  const o = { title: `标题 ${url}`, desc: '描述', canonical: `<link rel="canonical" href="https://x.test${url}">`, h1: '<h1>标题</h1>', text: LONG, links: links(6), jsonld: '<script type="application/ld+json">{"@type":"WebPage","name":"x"}</script>', extra: '', ...over };
  return `<!doctype html><html><head><title>${o.title}</title><meta name="description" content="${o.desc}">${o.canonical}${o.jsonld}<script>var tracking = 1234567;</script></head><body><div id="root">${o.h1}<p>${o.text}</p>${o.links}${o.extra}</div></body></html>`;
}

function goodSite(): Site {
  const routes = new Map<string, Route>();
  for (const f of FIXED_PAGES) routes.set(f.path, { body: page(f.path) });
  const qa = Array.from({ length: 8 }, (_, i) => `/qa/${i + 1}-q`);
  const a = Array.from({ length: 8 }, (_, i) => `/a/${i + 1}-a`);
  for (const p of [...qa, ...a]) routes.set(p, { body: page(p) });
  const urls = [...FIXED_PAGES.map((f: { path: string }) => f.path), ...qa, ...a].map(p => `<url><loc>https://x.test${p}</loc></url>`).join('');
  routes.set('/sitemap.xml', { type: 'application/xml', body: `<?xml version="1.0"?><urlset>${urls}</urlset>` });
  routes.set('/robots.txt', { type: 'text/plain', body: 'User-agent: *\nAllow: /\nSitemap: https://x.test/sitemap.xml\n' });
  routes.set('/llms.txt', { type: 'text/plain', body: '# 站点\n\n- [首页](https://x.test/)\n' });
  for (const p of [...qa, ...a]) routes.set(`${p}.md`, { type: 'text/markdown; charset=utf-8', body: `# ${p}\n\n正文` });
  return { routes, seen: [] };
}

let server: http.Server;
let site: Site;
let base = '';

before(async () => {
  server = http.createServer((req, res) => {
    const url = (req.url ?? '/').split('?')[0];
    site.seen.push({ method: req.method ?? '', url, cookie: req.headers.cookie });
    if (site.all429) { res.writeHead(429, { 'content-type': 'text/plain' }); res.end('slow down'); return; }
    let route = site.routes.get(url);
    // Accept: text/markdown 内容协商，从同一份路由映射到 .md
    if (route && /text\/markdown/.test(String(req.headers.accept)) && site.routes.has(`${url}.md`)) route = site.routes.get(`${url}.md`);
    if (!route) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('Not Found'); return; }
    res.writeHead(route.status ?? 200, { 'content-type': route.type ?? 'text/html; charset=utf-8' });
    res.end(typeof route.body === 'function' ? route.body(req) : route.body);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => { server.close(); });

const run = (over = {}) => runCrawlCheck({ base, seed: 7, samples: 5, minText: 100, ...over });
const failures = (r: { results: { state: string }[] }) => r.results.filter(x => x.state === 'fail') as { path: string; check: string; detail: string }[];

// 把 FIXED_PAGES 里 /updates 当「必须通过」的页面，用它验证每条检查的失败会被指出
const TARGET = '/updates';
// jsonld 在 #795 / #1370 合入前是待办，失败记 todo 而不是 fail；其余检查在 /updates 上是必须通过。
async function breaks(over: Parameters<typeof page>[1], check: string, state = 'fail') {
  site = goodSite();
  site.routes.set(TARGET, { body: page(TARGET, over) });
  const r = await run();
  const f = r.results.filter((x: { path: string; state: string }) => x.path === TARGET && x.state !== 'pass' && x.state !== 'todo-pass');
  assert.deepEqual(f.map((x: { check: string }) => x.check), [check], `应只在 ${TARGET} 上报 ${check}，实际 ${JSON.stringify(f)}`);
  assert.equal(f[0].state, state);
  assert.ok(f[0].detail.length > 0);
}

describe('假站点上的检查', () => {
  test('好站点：无失败，待办项里 jsonld 之外都通过', async () => {
    site = goodSite();
    const r = await run();
    assert.deepEqual(failures(r), []);
    assert.equal(r.rows.length, FIXED_PAGES.length + 10);
    assert.ok(r.results.some(x => x.check === 'jsonld' && x.state === 'pass') || r.results.some(x => x.check === 'jsonld' && x.state === 'todo-pass'));
  });

  test('状态码不是 200', async () => {
    site = goodSite();
    site.routes.set(TARGET, { status: 500, body: 'x' });
    const f = failures(await run()).filter(x => x.path === TARGET);
    assert.ok(f.some(x => x.check === 'status'));
  });
  test('title 是全站默认值', () => breaks({ title: DEFAULT_TITLE }, 'title'));
  test('缺少 description', () => breaks({ desc: '' }, 'description'));
  test('缺少 canonical', () => breaks({ canonical: '' }, 'canonical'));
  test('没有 h1', () => breaks({ h1: '' }, 'h1'));
  test('两个 h1', () => breaks({ h1: '<h1>a</h1><h1>b</h1>' }, 'h1'));
  test('正文太短', () => breaks({ text: '短' }, 'text'));
  test('内部链接太少', () => breaks({ links: links(2) }, 'links'));
  test('外部链接不算内部链接', () => breaks({ links: '<a href="https://other.test/1">a</a>'.repeat(10) }, 'links'));
  test('JSON-LD 无法解析', () => breaks({ jsonld: '<script type="application/ld+json">{oops</script>' }, 'jsonld', 'todo'));
  test('缺少 JSON-LD', () => breaks({ jsonld: '' }, 'jsonld', 'todo'));
  test('正文含邮箱', () => breaks({ extra: '<p>联系 someone@example.test</p>' }, 'pii'));
  test('正文含手机号', () => breaks({ extra: '<p>电话 13800138000</p>' }, 'pii'));
  test('正文含连续 5 位数字', () => breaks({ extra: '<p>编号 123456</p>' }, 'pii'));
  test('脚本里的数字不算', async () => {
    site = goodSite();
    assert.deepEqual(failures(await run()), []);
  });

  test('title 在清单内重复', async () => {
    site = goodSite();
    site.routes.set('/updates', { body: page('/updates', { title: '同一个标题' }) });
    site.routes.set('/qa/1-q', { body: page('/qa/1-q', { title: '同一个标题' }) });
    const f = failures(await run()).filter(x => x.check === 'title');
    assert.deepEqual(f.map(x => x.path).sort(), ['/qa/1-q', '/updates']);
  });

  test('四种 UA 响应体不同', async () => {
    site = goodSite();
    site.routes.set(TARGET, { body: req => page(TARGET, { extra: /GPTBot/.test(String(req.headers['user-agent'])) ? '<p>给爬虫看的</p>' : '' }) });
    const f = failures(await run()).filter(x => x.path === TARGET);
    assert.deepEqual(f.map(x => x.check), ['ua-same']);
  });

  test('robots.txt 缺失或没有 Sitemap', async () => {
    site = goodSite();
    site.routes.delete('/robots.txt');
    assert.ok(failures(await run()).some(x => x.path === '/robots.txt' && x.check === 'robots'));
    site.routes.set('/robots.txt', { body: 'User-agent: *\nAllow: /\n' });
    assert.ok(failures(await run()).some(x => x.check === 'robots'));
  });

  test('sitemap.xml 缺失', async () => {
    site = goodSite();
    site.routes.delete('/sitemap.xml');
    const f = failures(await run());
    assert.ok(f.some(x => x.path === '/sitemap.xml' && x.check === 'sitemap'));
    assert.ok(f.some(x => x.check === 'sample-qa') && f.some(x => x.check === 'sample-a'));
  });

  test('不存在的路径返回 200 算失败', async () => {
    site = goodSite();
    site.routes.set('/__crawl-check-missing-page__', { body: '<html>soft 404</html>' });
    assert.ok(failures(await run()).some(x => x.check === 'not-found-404'));
  });

  test('待办：llms.txt 和 Markdown 缺失只记待办，不失败', async () => {
    site = goodSite();
    site.routes.delete('/llms.txt');
    for (const k of [...site.routes.keys()]) if (k.endsWith('.md')) site.routes.delete(k);
    const r = await run();
    assert.deepEqual(failures(r), []);
    const todo = r.results.filter(x => x.state === 'todo').map(x => x.check);
    for (const c of ['llms.txt', 'qa.md', 'accept-markdown']) assert.ok(todo.includes(c), c);
  });

  test('待办页面：空壳页记待办，不失败；它们变好后提示可改为必须通过', async () => {
    site = goodSite();
    site.routes.set('/entries', { body: '<html><head><title>' + DEFAULT_TITLE + '</title></head><body><div id="root"></div></body></html>' });
    const r = await run();
    assert.deepEqual(failures(r), []);
    assert.ok(r.results.some(x => x.path === '/entries' && x.state === 'todo' && x.waiting === '#1365'));
    assert.ok(r.results.some(x => x.path === '/' && x.state === 'todo-pass'));
  });

  test('只发 GET，不带 cookie，同一个 seed 抽到同样的页面', async () => {
    site = goodSite();
    const a = await run();
    assert.ok(site.seen.length > 50);
    assert.ok(site.seen.every(s => s.method === 'GET' && s.cookie === undefined));
    const b = await run();
    assert.deepEqual(a.rows.map((r: { path: string }) => r.path), b.rows.map((r: { path: string }) => r.path));
  });
});

describe('命令行', () => {
  const sink = () => { let s = ''; return { write: (x: string) => { s += x; return true; }, get out() { return s; } }; };

  test('有失败项退出码为 1，并指出页面和检查；--json 写出文件', async () => {
    site = goodSite();
    site.routes.set(TARGET, { body: page(TARGET, { h1: '' }) });
    const out = sink(), err = sink();
    const file = path.join(mkTmp('crawl-'), 'r.json');
    const code = await main(['--base', base, '--seed', '7', '--min-text', '100', '--delay', '0', '--json', file], { stdout: out as never, stderr: err as never });
    assert.equal(code, 1);
    assert.match(out.out, /FAIL \/updates \[h1\]/);
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(json.summary.fail, 1);
    assert.ok(json.results.some((r: { path: string; check: string; state: string }) => r.path === TARGET && r.check === 'h1' && r.state === 'fail'));
  });

  test('全部通过退出码为 0；--format json 只输出 JSON', async () => {
    site = goodSite();
    const out = sink();
    const code = await main(['--base', base, '--seed', '7', '--min-text', '100', '--delay', '0', '--format', 'json'], { stdout: out as never, stderr: sink() as never });
    assert.equal(code, 0);
    assert.equal(JSON.parse(out.out).summary.fail, 0);
  });

  test('参数错误退出码为 2，不允许带 Cookie', async () => {
    const err = sink();
    assert.equal(await main([], { stdout: sink() as never, stderr: err as never }), 2);
    assert.equal(await main(['--base', base, '--header', 'Cookie: a=b'], { stdout: sink() as never, stderr: err as never }), 2);
    assert.match(err.out, /Cookie/);
  });

  test('--header 只用于请求，不出现在输出里', async () => {
    site = goodSite();
    const out = sink();
    await main(['--base', base, '--seed', '7', '--delay', '0', '--header', 'X-Probe: sekret-value-1'], { stdout: out as never, stderr: sink() as never });
    assert.ok(!out.out.includes('sekret-value-1'));
  });
});

describe('纯函数', () => {
  test('findPii', () => {
    assert.deepEqual(findPii('a@b.co 13800138000 123456'), ['邮箱', '手机号', '连续 5 位以上数字']);
    assert.deepEqual(findPii('2026-10-31 共 1234 条'), []);
  });
  test('parseSitemap / sampleLocs', () => {
    assert.deepEqual(parseSitemap('<urlset><url><loc>https://a/x?a=1&amp;b=2</loc></url></urlset>'), ['https://a/x?a=1&b=2']);
    assert.equal(sampleLocs([1, 2, 3], 5, () => 0.5).length, 3);
  });
  test('analyzeHtml 不把脚本当正文', () => {
    const a = analyzeHtml('<html><head><title>t</title></head><body><script>var x=12345678</script><h1>h</h1>文本</body></html>', 'https://x.test');
    assert.equal(a.h1Count, 1);
    assert.ok(!a.text.includes('12345678'));
  });
  test('parseArgs', () => {
    assert.throws(() => parseArgs(['--base', 'not a url']));
    assert.equal(parseArgs(['--base', 'https://a.test/']).base, 'https://a.test');
  });
});

describe('#1438 收尾', () => {
  const sink = () => { let s = ''; return { write: (x: string) => { s += x; return true; }, get out() { return s; } }; };
  const shell = '<html><head><title>' + DEFAULT_TITLE + '</title></head><body><div id="root"></div></body></html>';

  test('READY：空壳页不输出 READY；全部待办通过的页面只输出一行', async () => {
    site = goodSite();
    for (const f of FIXED_PAGES) if (f.pending.length === 10) site.routes.set(f.path, { body: shell });
    const text = formatReport(await run());
    assert.ok(!/READY \/entries/.test(text), '空壳页不应有 READY');
    assert.ok(!/READY \/discussions/.test(text));
    // 好站点：待办都过了的页面各一行，不再是每项一行
    site = goodSite();
    const lines = formatReport(await run()).split('\n').filter(l => l.startsWith('- READY'));
    assert.equal(lines.filter(l => l.includes('/entries')).length, 1);
    assert.equal(lines.filter(l => l.includes('(#1365)') || l.includes('（#1365）')).length, 3);
    assert.match(lines.find(l => l.includes('/entries')) ?? '', /status.*ua-same|title/);
  });

  test('READY：只差一项没过就不提示', async () => {
    site = goodSite();
    site.routes.set('/entries', { body: page('/entries', { desc: '' }) });
    const text = formatReport(await run());
    assert.ok(!/READY \/entries/.test(text));
    assert.match(text, /TODO \/entries ← #1365：description/);
  });

  test('--json 目录不存在：仍打印报告，退出码 2，中文提示，不抛异常', async () => {
    site = goodSite();
    const out = sink(), err = sink();
    const file = path.join(os.tmpdir(), 'crawl-no-such-dir-1438', 'sub', 'r.json');
    const code = await main(['--base', base, '--seed', '7', '--min-text', '100', '--delay', '0', '--json', file], { stdout: out as never, stderr: err as never });
    assert.equal(code, 2);
    assert.match(err.out, /无法写入 --json 文件/);
    assert.ok(!/ENOTDIR|at .*\.mjs/.test(err.out + out.out));
    assert.match(out.out, /抓取验收/);
    assert.match(out.out, /合计/);
    assert.ok(!fs.existsSync(file));
  });

  test('--json 的上级是文件（ENOTDIR）或路径本身是目录：同样退出码 2 且打印报告', async () => {
    site = goodSite();
    const dir = mkTmp('crawl-');
    const plain = path.join(dir, 'plain');
    fs.writeFileSync(plain, 'x');
    for (const file of [path.join(plain, 'r.json'), dir]) {
      const out = sink(), err = sink();
      const code = await main(['--base', base, '--seed', '7', '--delay', '0', '--json', file], { stdout: out as never, stderr: err as never });
      assert.equal(code, 2, file);
      assert.match(err.out, /无法写入 --json 文件/);
      assert.match(out.out, /合计/);
    }
  });

  test('--delay：默认 200ms，请求之间按间隔等待；0 不等待；非法值是参数错误', async () => {
    assert.equal(parseArgs(['--base', 'https://a.test']).delay, 200);
    assert.equal(parseArgs(['--base', 'https://a.test', '--delay', '0']).delay, 0);
    assert.throws(() => parseArgs(['--base', 'https://a.test', '--delay', '-1']), /--delay/);
    assert.throws(() => parseArgs(['--base', 'https://a.test', '--delay', 'abc']), /--delay/);
    site = goodSite();
    const waits: number[] = [];
    const r = await run({ delay: 150, sleep: async (ms: number) => { waits.push(ms); } });
    assert.equal(waits.length, site.seen.length - 1, '第一个请求之外每个请求前都等');
    assert.ok(waits.every(w => w === 150));
    assert.equal(r.summary.delay, 150);
    waits.length = 0;
    await run({ delay: 0, sleep: async (ms: number) => { waits.push(ms); } });
    assert.deepEqual(waits, []);
  });

  test('429：页面记为限流，不是页面失败，退出码不变', async () => {
    site = goodSite();
    site.routes.set('/trends', { status: 429, body: 'slow down' });
    const r = await run();
    assert.deepEqual(failures(r), []);
    const lim = r.results.filter((x: { state: string }) => x.state === 'limited');
    assert.deepEqual(lim.map((x: { path: string; check: string }) => `${x.path} ${x.check}`), ['/trends rate-limit']);
    assert.equal(r.summary.limited, 1);
    assert.equal(r.rows.find((x: { path: string }) => x.path === '/trends').limited, 1);
    const text = formatReport(r);
    assert.match(text, /LIMITED \/trends/);
    assert.ok(!/FAIL \/trends/.test(text));
    const out = sink();
    const code = await main(['--base', base, '--seed', '7', '--min-text', '100', '--delay', '0'], { stdout: out as never, stderr: sink() as never });
    assert.equal(code, 0);
    assert.match(out.out, /LIMITED \/trends/);
  });

  test('429：站点级检查（robots、llms.txt、404 页）也记限流', async () => {
    site = goodSite();
    site.routes.set('/robots.txt', { status: 429, body: '' });
    site.routes.set('/llms.txt', { status: 429, body: '' });
    const r = await run();
    assert.deepEqual(failures(r), []);
    const lim = r.results.filter((x: { state: string }) => x.state === 'limited').map((x: { check: string }) => x.check).sort();
    assert.deepEqual(lim, ['llms.txt', 'robots']);
  });

  test('429：sitemap 被限流时不报「只有 0 个 /qa/」的假失败', async () => {
    site = goodSite();
    site.routes.set('/sitemap.xml', { status: 429, body: '' });
    const r = await run();
    assert.deepEqual(failures(r), []);
    assert.ok(r.results.some((x: { check: string; state: string }) => x.check === 'sitemap' && x.state === 'limited'));
  });

  const indexSite = (children: number) => {
    site = goodSite();
    const all = [...site.routes.keys()].filter(p => p.startsWith('/qa/') && !p.endsWith('.md')).concat([...site.routes.keys()].filter(p => p.startsWith('/a/') && !p.endsWith('.md')));
    const fixed = FIXED_PAGES.map((f: { path: string }) => f.path);
    const sets: string[][] = Array.from({ length: children }, () => []);
    [...fixed, ...all].forEach((p, i) => sets[i % children].push(p));
    sets.forEach((ps, i) => site.routes.set(`/sitemap-${i}.xml`, { type: 'application/xml', body: `<urlset>${ps.map(p => `<url><loc>https://x.test${p}</loc></url>`).join('')}</urlset>` }));
    const idx = sets.map((_, i) => `<sitemap><loc>https://x.test/sitemap-${i}.xml</loc></sitemap>`).join('');
    site.routes.set('/sitemap.xml', { type: 'application/xml', body: `<?xml version="1.0"?><sitemapindex>${idx}</sitemapindex>` });
  };

  test('sitemapindex：逐个取子 sitemap，抽到 /qa/ 和 /a/，无假失败', async () => {
    indexSite(3);
    const r = await run();
    assert.deepEqual(failures(r), []);
    assert.equal(r.rows.length, FIXED_PAGES.length + 10);
    assert.equal(r.summary.sitemapIndex.children, 3);
    assert.equal(r.summary.sitemapIndex.fetched, 3);
    assert.equal(r.results.filter((x: { check: string }) => x.check === 'sitemap-child').length, 3);
    assert.ok(site.seen.some(s => s.url === '/sitemap-2.xml'));
  });

  test('sitemapindex：子 sitemap 取不到记失败；有上限；跨主机只取路径', async () => {
    indexSite(3);
    site.routes.delete('/sitemap-1.xml');
    const r = await run();
    assert.ok(failures(r).some(x => x.path === '/sitemap-1.xml' && x.check === 'sitemap-child'));

    indexSite(3);
    const before = site.seen.length;
    const capped = await run({ maxSitemaps: 1 });
    assert.equal(capped.summary.sitemapIndex.fetched, 1);
    assert.match(formatReport(capped), /只取了前 1 个/);
    assert.ok(!site.seen.slice(before).some(s => s.url === '/sitemap-2.xml'));
    assert.equal(MAX_CHILD_SITEMAPS, 20);

    // 子 sitemap 写成别的主机：只取路径，仍然请求 --base，不会把凭据发出去；写不成地址的记失败
    indexSite(1);
    site.routes.set('/sitemap.xml', { type: 'application/xml', body: '<sitemapindex><sitemap><loc>https://elsewhere.invalid/sitemap-0.xml</loc></sitemap><sitemap><loc>not a url</loc></sitemap></sitemapindex>' });
    const n = site.seen.length;
    const odd = await run();
    assert.ok(site.seen.slice(n).some(s => s.url === '/sitemap-0.xml'));
    assert.ok(failures(odd).some(x => x.check === 'sitemap-child' && /无法解析/.test(x.detail)));
  });

  test('429（#1449）：全站限流 → 专用退出码 3，不和失败的 1 混用；报告写明', async () => {
    site = goodSite();
    site.all429 = true;
    const out = sink();
    const code = await main(['--base', base, '--seed', '7', '--min-text', '100', '--delay', '0'], { stdout: out as never, stderr: sink() as never });
    assert.equal(EXIT_RATE_LIMITED, 3);
    assert.equal(code, 3);
    assert.match(out.out, /退出码 3/);
    const r = await run();
    assert.equal(r.summary.pass, 0);
    assert.equal(r.summary.fail, 0, JSON.stringify(r.results.filter((x: { state: string }) => x.state === 'fail')));
    assert.ok(r.summary.limited > 0);
  });

  test('429（#1449）：限流占比超过一半 → 退出码 3；零星 429 的干净站点仍为 0；有失败项时仍为 1', async () => {
    const args = ['--base', base, '--seed', '7', '--min-text', '100', '--delay', '0'];
    const go = async () => main(args, { stdout: sink() as never, stderr: sink() as never });
    site = goodSite();
    site.routes.set('/trends', { status: 429, body: '' });
    site.routes.set('/robots.txt', { status: 429, body: '' });
    assert.equal(await go(), 0);
    // 固定页面和抽样页全部限流：有通过项（robots 等），但限流占比超过一半
    site = goodSite();
    for (const f of FIXED_PAGES) site.routes.set(f.path, { status: 429, body: '' });
    for (const p of [...site.routes.keys()].filter(k => k.startsWith('/qa/') || k.startsWith('/a/'))) site.routes.set(p, { status: 429, body: '' });
    assert.equal(await go(), 3);
    // 失败优先：有失败项时退出码是 1，即使也有大量限流
    site = goodSite();
    for (const f of FIXED_PAGES) site.routes.set(f.path, { status: 429, body: '' });
    for (const p of [...site.routes.keys()].filter(k => k.startsWith('/qa/') || k.startsWith('/a/'))) site.routes.set(p, { status: 429, body: '' });
    site.routes.delete('/robots.txt');
    assert.equal(await go(), 1);
  });

  test('sitemapindex（#1449）：子 sitemap 含相同地址只抽到一次，无「title 重复」误报', async () => {
    indexSite(2);
    // 两个子 sitemap 都含全部地址
    const both = site.routes.get('/sitemap-0.xml')!.body as string;
    const other = site.routes.get('/sitemap-1.xml')!.body as string;
    const merged = other.replace('<urlset>', '<urlset>') ;
    site.routes.set('/sitemap-1.xml', { type: 'application/xml', body: both.replace('</urlset>', '') + merged.replace('<urlset>', '') });
    const r = await run({ samples: 8 });
    assert.deepEqual(failures(r), []);
    const sampled = r.rows.map((x: { path: string }) => x.path).filter((p: string) => p.startsWith('/qa/') || p.startsWith('/a/'));
    assert.equal(new Set(sampled).size, sampled.length);
    assert.equal(sampled.length, 16);
  });

  test('urlset（#1449）：重复地址同样去重', async () => {
    site = goodSite();
    const xml = site.routes.get('/sitemap.xml')!.body as string;
    site.routes.set('/sitemap.xml', { type: 'application/xml', body: xml.replace('</urlset>', '') + xml.replace(/^.*<urlset>/, '') });
    const r = await run({ samples: 8 });
    assert.deepEqual(failures(r), []);
    const sampled = r.rows.map((x: { path: string }) => x.path).filter((p: string) => p.startsWith('/qa/') || p.startsWith('/a/'));
    assert.equal(sampled.length, 16);
    assert.equal(new Set(sampled).size, 16);
  });

  test('sitemapindex（#1449）：跳过与触顶的提示分开', async () => {
    // 3 个子地址，1 个写不成地址：被跳过，不是触顶
    indexSite(2);
    site.routes.set('/sitemap.xml', { type: 'application/xml', body: '<sitemapindex><sitemap><loc>https://x.test/sitemap-0.xml</loc></sitemap><sitemap><loc>not a url</loc></sitemap><sitemap><loc>https://x.test/sitemap-1.xml</loc></sitemap></sitemapindex>' });
    const skipped = formatReport(await run());
    assert.match(skipped, /1 个子 sitemap 地址无法解析，已跳过/);
    assert.ok(!/超过上限|只取了前/.test(skipped), skipped);

    // 触顶：3 个都能解析，上限 1
    indexSite(3);
    const capped = formatReport(await run({ maxSitemaps: 1 }));
    assert.match(capped, /共 3 个子 sitemap，超过上限 1 个，只取了前 1 个/);
    assert.ok(!/无法解析，已跳过/.test(capped));

    // 两者同时出现：各写各的
    indexSite(3);
    site.routes.set('/sitemap.xml', { type: 'application/xml', body: '<sitemapindex><sitemap><loc>not a url</loc></sitemap><sitemap><loc>https://x.test/sitemap-0.xml</loc></sitemap><sitemap><loc>https://x.test/sitemap-1.xml</loc></sitemap></sitemapindex>' });
    const both2 = formatReport(await run({ maxSitemaps: 2 }));
    assert.match(both2, /1 个子 sitemap 地址无法解析，已跳过/);
    assert.match(both2, /超过上限 2 个，只取了前 2 个/);
  });

  test('urlset 的 sitemap 行为不变', async () => {
    site = goodSite();
    const r = await run();
    assert.equal(r.summary.sitemapIndex, undefined);
    assert.ok(!r.results.some((x: { check: string }) => x.check === 'sitemap-child'));
  });
});
