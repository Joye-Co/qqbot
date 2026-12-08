import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SITE_ENTRIES, NOT_DOCUMENTED, SITE_DAILY_LIMIT, SITE_MCP_DAILY, SITE_MCP_PER_MINUTE, isSiteHelpQuery, renderSiteDoc, renderSiteHelp } from '../src/site-knowledge.js';
import { MCP_MINUTE_LIMIT, PLANS } from '../gateway/worker/mcp-quota.js';
import { searchCorpus } from './helpers/corpus-local.js';
import { CORPUS_SEARCH_DESCRIPTION } from '../src/group-agent/corpus-core.js';
import { WEB_SYSTEM } from '../src/web-agent/edge-ask.js';
import { edgeLimits } from '../src/web-agent/edge-quota.js';

// #1460: 一份产品知识库，网页（WEB_SYSTEM）和 QQ（corpus_search → about-site）都从 src/site-knowledge.ts 读。
const docFile = fileURLToPath(new URL('../corpus/about-site.md', import.meta.url));

test('corpus/about-site.md is exactly what src/site-knowledge.ts renders (run pnpm site-knowledge)', () => {
  assert.equal(readFileSync(docFile, 'utf8'), renderSiteDoc());
});

test('the web prompt and the QQ corpus carry the same entry bodies', () => {
  const doc = renderSiteDoc();
  for (const e of SITE_ENTRIES) {
    assert(WEB_SYSTEM.includes(e.body), `web prompt misses ${e.id}`);
    assert(doc.includes(e.body), `QQ corpus misses ${e.id}`);
  }
  assert.equal(WEB_SYSTEM.includes(renderSiteHelp()), true);
});

test('entries are well formed: unique ids, paths, no customer service advice, no user data', () => {
  assert.equal(new Set(SITE_ENTRIES.map(e => e.id)).size, SITE_ENTRIES.length);
  for (const e of SITE_ENTRIES) {
    assert(e.title && e.body && e.asks.length > 0, e.id);
    for (const p of e.paths) assert(p.startsWith('/'), `${e.id}: ${p}`);
    assert.doesNotMatch(e.body, /联系(?:站点)?客服(?!，)|找(?:站点)?客服(?!」)/, e.id);
    assert.doesNotMatch(e.body + e.asks.join(), /@\w+\.\w+|\b\d{6,}\b/, `${e.id}: looks like an email or an ID`);
  }
  for (const [path, reason] of Object.entries(NOT_DOCUMENTED)) assert(path.startsWith('/') && reason, path);
});

test('the daily limit in the knowledge base is the real default', () => {
  assert.equal(SITE_DAILY_LIMIT, edgeLimits({}).dailyLimit);
});

test('the MCP quota in the knowledge base is the real one (#1539)', () => {
  assert.equal(SITE_MCP_DAILY, PLANS.free.daily);
  assert.equal(SITE_MCP_PER_MINUTE, MCP_MINUTE_LIMIT);
  const body = SITE_ENTRIES.find(e => e.id === 'mcp')!.body;
  assert.match(body, /分钟额度用完，等这一分钟结束再试/);
  assert.match(body, /日额度用完，要等到第二天/);
  assert.match(body, /不是等一会儿/);
  assert.doesNotMatch(body, /至少等一会儿/);
  assert.match(body, /像人名的英文昵称/);
  assert.match(body, /不要换个说法立刻重试/);
  assert.match(body, /用量在 \/account 看/);
});

// QQ side: group chats and private chats both call corpus_search; these are the acceptance questions.
const top = (q: string) => searchCorpus(q, 3);
for (const [q, must, path] of [
  ['怎么绑定 QQ', /私聊发给\*\*?QQ 上的夹夹|私聊发给/, '/account/bind'],
  ['我的绑定码发在哪里', /私聊发给/, '/account/bind'],
  ['绑定qq', /私聊发给/, '/account/bind'],
  ['网站每天能问夹夹几次，次数用完了怎么办', new RegExp(`${SITE_DAILY_LIMIT} 次`), '/login'],
  ['面经怎么投稿', /投稿公开面经/, '/interviews'],
  ['网站的话题页是什么', /\/topics/, '/topics'],
  ['站点有客服吗，怎么反馈问题', /报告给夹夹/, '遇到问题'],
  // #1539：MCP 的三类问题，答案里要有入口和真实的额度。
  ['怎么接 MCP', /OAuth/, '/mcp'],
  ['MCP key 在哪里', /「MCP key」/, '/account'],
  ['MCP 有额度吗', new RegExp(`一天 ${SITE_MCP_DAILY} 次、一分钟 ${SITE_MCP_PER_MINUTE} 次`), '/account'],
  ['怎么装夹夹的 skill', /装上 skill/, '/.well-known/agent-skills/index.json'],
] as const) {
  test(`QQ corpus_search answers: ${q}`, () => {
    assert(isSiteHelpQuery(q), 'routed as a site question');
    const hits = top(q);
    assert(hits[0]?.source.startsWith('about-site'), JSON.stringify(hits.map(h => h.source)));
    const text = hits.filter(h => h.source.startsWith('about-site')).map(h => h.text).join('\n');
    assert.match(text, must);
    assert(text.includes(path), `${path} missing`);
    assert.doesNotMatch(text, /没有这个功能/);
  });
}

test('QQ side recognises 换绑 and 8位码发哪里, and the knowledge base says to confirm within 5 minutes', () => {
  for (const q of ['怎么换绑', '我想换绑 QQ', '8位码发哪里', '那个八位码发给谁']) assert(isSiteHelpQuery(q), q);
  assert.match(SITE_ENTRIES.find(e => e.id === 'bind-qq')!.body, /5 分钟内回「确认」/);
  assert.match(renderSiteDoc(), /5 分钟内回「确认」/);
  assert(searchCorpus('绑定码发给夹夹之后要多久内回确认', 3).some(h => h.source.startsWith('about-site')));
});

test('technical questions about the bind code are not site help', () => {
  for (const q of ['绑定码生成算法怎么设计', '绑定码怎么实现的，用什么随机数', '绑定码的哈希和数据库设计']) {
    assert(!isSiteHelpQuery(q), q);
  }
  for (const q of ['绑定码是什么', '我的绑定码发在哪里']) assert(isSiteHelpQuery(q), q);
});

test('site questions do not pull the site doc into technical or bot-usage retrieval', () => {
  for (const q of ['React 缓存怎么用', 'Transformer 注意力机制', 'Linux 用户权限', '你怎么用', '群管能做什么', 'MCP 是什么协议', 'MCP 和 function calling 有什么区别', 'MCP 协议的实现原理']) {
    assert(!isSiteHelpQuery(q), q);
    assert(searchCorpus(q, 10).every(h => !h.source.startsWith('about-site')), q);
  }
});

test('corpus_search tool description sends site questions to about-site', () => {
  assert.match(CORPUS_SEARCH_DESCRIPTION, /about-site/);
});

// #1613: 点子墙公开页署名一律是「群友」，知识库不能再说显示昵称。
test('#1650 the digest page is for any signed-in account; questions stay with the group', () => {
  const body = SITE_ENTRIES.find(e => e.id === 'link-digest')!.body;
  assert.match(body, /登录后能看到标题、一段话总结和要点/);
  assert.match(body, /追问只给这个群的成员看/);
  assert(isSiteHelpQuery('解读页为什么看不到追问'));
  const hits = searchCorpus('解读页为什么看不到追问', 3);
  assert(hits[0]?.source.startsWith('about-site'), JSON.stringify(hits.map(h => h.source)));
  assert.match(hits.filter(h => h.source.startsWith('about-site')).map(h => h.text).join('\n'), /追问只给这个群的成员看/);
});

test('the idea wall entry says the byline is always 群友, never a nickname', () => {
  const body = SITE_ENTRIES.find(e => e.paths.includes('/ideas'))?.body ?? '';
  assert(body.includes('只显示点子和日期，署名一律是群友'));
  assert.doesNotMatch(body, /昵称/);
  assert.doesNotMatch(readFileSync(docFile, 'utf8'), /只显示点子、昵称/);
});

for (const [q, must, expectedRef] of [
  ['qqbot 是什么项目？架构是怎样的？', /SQLite WAL/, 'connector/host/'],
  ['普通用户怎么用夹夹，群里有限频吗？', /每分钟 5 次/, 'config.example.json'],
  ['开发者怎么本地启动和预览网站？目录结构是什么？', /Node\.js >= 24/, 'mock-api-server.mjs'],
  ['怎么自托管部署 qqbot？', /deploy\/vps\/env\.example/, 'qqbot-vps-deploy.sh'],
  ['怎么参与贡献？提 Issue 用什么模板？', /AGENTS\.md/, '.github/ISSUE_TEMPLATE/'],
  ['怎么给 qqbot 提 PR？Fork PR 注意什么？', /ubuntu-24\.04/, 'pull_request_template.md'],
  ['遇到报错先看哪里？哪些事 bot 不做？', /umask 0022/, 'SECURITY.md'],
  ['能帮我改代码或写这个 PR 吗？', /CONTRIBUTING\.md/, 'Claude Code'],
] as const) {
  test(`QQ corpus_search answers community onboarding: ${q}`, () => {
    assert(isSiteHelpQuery(q), 'routed as a site/onboarding question');
    const hits = searchCorpus(q, 3, { publicEnabled: false });
    assert(hits[0]?.source.startsWith('about-site'), JSON.stringify(hits.map(h => h.source)));
    const text = hits.filter(h => h.source.startsWith('about-site')).map(h => h.text).join('\n');
    assert.match(text, must);
    assert(text.includes(expectedRef), `${expectedRef} missing`);
  });
}

test('generic dev/ops questions do not pull about-site into corpus_search', () => {
  for (const q of ['Docker 怎么部署 Nginx', 'pnpm 常用命令有哪些', 'GitHub PR review 怎么写好', 'SQLite WAL 原理是什么']) {
    assert(!isSiteHelpQuery(q), q);
    assert(searchCorpus(q, 10).every(h => !h.source.startsWith('about-site')), q);
  }
});
