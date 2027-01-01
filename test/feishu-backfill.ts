import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildClusters,
  createJsonFileAdapter,
  createLarkCliAdapter,
  createSafeHttpLinkFetcher,
  isPrivateIp,
  loadFeishuMessagesFromFile,
  normalizeFeishuMessage,
  parseFeishuDocRef,
  retrieveRelevantEntries,
  runFeishuBackfill,
  SpeakerPseudonymizer,
  validateDistillResponse,
  type BackfillEntry,
  type FeishuRawMessage,
} from '../src/feishu-backfill/index.js';
import { runCli } from '../scripts/feishu-backfill.js';

const DAY_MS = 86_400_000;
const NOW = Date.parse('2026-12-20T08:00:00.000Z');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('parser extracts Feishu docs, public links, rich text, and scrubs raw identifiers', () => {
  const pseudo = new SpeakerPseudonymizer('test-salt');

  assert.deepEqual(
    parseFeishuDocRef('https://acme.feishu.cn/docx/DoxcnSyntheticToken001?from=from_copylink'),
    { kind: 'docx', token: 'DoxcnSyntheticToken001', url: 'https://acme.feishu.cn/docx/DoxcnSyntheticToken001' },
  );
  assert.deepEqual(
    parseFeishuDocRef('https://team.larkoffice.com/wiki/WikcnSyntheticNode002'),
    { kind: 'wiki', token: 'WikcnSyntheticNode002', url: 'https://team.larkoffice.com/wiki/WikcnSyntheticNode002' },
  );
  assert.equal(parseFeishuDocRef('https://acme.feishu.cn/wiki/settings'), undefined);

  const postMsg: FeishuRawMessage = {
    message_id: 'om_post_001',
    msg_type: 'post',
    create_time: String(NOW - 2 * DAY_MS),
    sender: { id: 'ou_synthetic_alice_001', sender_type: 'user' },
    body: {
      content: JSON.stringify({
        zh_cn: {
          title: 'SQLite WAL 排查纪要',
          content: [[
            { tag: 'text', text: '详见文档 ' },
            { tag: 'a', text: '复盘文档', href: 'https://acme.feishu.cn/docx/DoxcnSyntheticToken001' },
            { tag: 'text', text: ' 以及参考 ' },
            { tag: 'a', text: '官方文档', href: 'https://sqlite.org/wal.html?utm_source=feishu' },
            { tag: 'text', text: '，不要抓私链 https://notion.so/private-doc 或 https://example.com/a?token=secret123456，联系 alice@corp-demo.org 找 ou_synthetic_bob_002' },
            { tag: 'img', image_key: 'img_001' },
          ]],
        },
      }),
    },
  };

  const normalized = normalizeFeishuMessage(postMsg, pseudo);
  assert.ok(normalized);
  assert.equal(normalized.speaker, '成员1');
  assert.equal(normalized.isBot, false);
  assert.equal(normalized.hasImage, true);
  assert.deepEqual(normalized.docRefs.map((d) => `${d.kind}:${d.token}`), ['docx:DoxcnSyntheticToken001']);
  assert.deepEqual(normalized.externalUrls, ['https://sqlite.org/wal.html']);
  assert.doesNotMatch(normalized.text, /ou_synthetic_bob_002/);
  assert.doesNotMatch(normalized.text, /alice@corp-demo\.org/);

  const deleted = normalizeFeishuMessage({
    message_id: 'om_deleted',
    msg_type: 'text',
    deleted: true,
    create_time: String(NOW),
    sender: { id: 'ou_synthetic_alice_001', sender_type: 'user' },
    body: { content: JSON.stringify({ text: '已撤回' }) },
  }, pseudo);
  assert.equal(deleted, undefined);
});

test('clusterer groups threads and reply chains, filters chitchat noise, and sorts newest first', () => {
  const pseudo = new SpeakerPseudonymizer('cluster-salt');
  const raw: FeishuRawMessage[] = [
    // Low-signal chitchat
    {
      message_id: 'om_noise_1',
      msg_type: 'text',
      create_time: String(NOW - 50 * DAY_MS),
      sender: { id: 'ou_u1', sender_type: 'user' },
      body: { content: JSON.stringify({ text: '收到' }) },
    },
    {
      message_id: 'om_noise_2',
      msg_type: 'text',
      create_time: String(NOW - 50 * DAY_MS + 60_000),
      sender: { id: 'ou_u2', sender_type: 'user' },
      body: { content: JSON.stringify({ text: '+1 辛苦了' }) },
    },
    // Pure bot alert with no human discussion or links
    {
      message_id: 'om_bot_alert',
      msg_type: 'text',
      create_time: String(NOW - 40 * DAY_MS),
      sender: { id: 'cli_bot_01', sender_type: 'app' },
      body: { content: JSON.stringify({ text: '定时巡检完成：今日无告警事件发生，系统状态正常。' }) },
    },
    // Older high-signal thread (30 days ago)
    {
      message_id: 'om_old_root',
      thread_id: 'omt_old_thread',
      msg_type: 'text',
      create_time: String(NOW - 30 * DAY_MS),
      sender: { id: 'ou_u1', sender_type: 'user' },
      body: { content: JSON.stringify({ text: '排查 MCP OAuth 401 报错的原因是什么？' }) },
    },
    {
      message_id: 'om_old_reply',
      thread_id: 'omt_old_thread',
      root_id: 'om_old_root',
      msg_type: 'text',
      create_time: String(NOW - 30 * DAY_MS + 120_000),
      sender: { id: 'ou_u2', sender_type: 'user' },
      body: { content: JSON.stringify({ text: '定位到了，staging 环境 Caddy basic_auth 会拦掉 credentials=omit 的请求，改成 same-origin 解决。' }) },
    },
    // Newer high-signal doc share (5 days ago)
    {
      message_id: 'om_new_doc',
      msg_type: 'text',
      create_time: String(NOW - 5 * DAY_MS),
      sender: { id: 'ou_u3', sender_type: 'user' },
      body: { content: JSON.stringify({ text: '最新架构决策文档已整理好：https://acme.feishu.cn/docx/DoxcnArchNote001' }) },
    },
  ];

  const normalized = raw.map((m) => normalizeFeishuMessage(m, pseudo)).filter((m): m is NonNullable<typeof m> => !!m);
  const { kept, filtered } = buildClusters(normalized);

  assert.equal(kept.length, 2);
  assert.equal(filtered.length, 2);
  // Newest first
  assert.equal(kept[0]!.messages[0]!.id, 'om_new_doc');
  assert.equal(kept[1]!.kind, 'thread');
  assert.deepEqual(kept[1]!.messages.map((m) => m.id), ['om_old_root', 'om_old_reply']);
});

test('lexical retrieval surfaces entries sharing doc tokens or technical terms within Top-K', () => {
  const entries: BackfillEntry[] = Array.from({ length: 25 }, (_, i) => ({
    id: `entry_${i}`,
    title: `常规运维主题 ${i}`,
    conclusion: `无关背景结论 ${i}`,
    points: [`普通记录 ${i}`],
    type: 'method',
    asOf: '2026-11-01',
    mayExpire: false,
    sourceClusterIds: [`cl_${i}`],
    sourceMessageIds: [`om_${i}`],
    sourceDocTokens: [],
    sourceUrls: [],
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
  }));
  entries[18]!.title = 'SQLite WAL 锁竞争优化实践';
  entries[18]!.conclusion = '开启 WAL 并设置 busy_timeout 避免并发写入报错';
  entries[18]!.sourceDocTokens = ['DoxcnWalGuide001'];

  const pseudo = new SpeakerPseudonymizer('ret-salt');
  const msg = normalizeFeishuMessage({
    message_id: 'om_q1',
    msg_type: 'text',
    create_time: String(NOW - DAY_MS),
    sender: { id: 'ou_u1', sender_type: 'user' },
    body: { content: JSON.stringify({ text: '补充一下 SQLite WAL 并发写入和 busy_timeout 的坑：https://acme.feishu.cn/docx/DoxcnWalGuide001' }) },
  }, pseudo)!;
  const { kept } = buildClusters([msg]);
  const top = retrieveRelevantEntries(entries, kept, {}, {}, 5);

  assert.equal(top.length, 5);
  assert.equal(top[0]!.id, 'entry_18');
});

test('runFeishuBackfill deduplicates docs/links, respects 403 permissions, resumes from checkpoint, and merges entries', async () => {
  const outDir = makeTempDir('qqbot-feishu-backfill-');
  try {
    const messages: FeishuRawMessage[] = [
      // Outside 180-day window (220 days ago) — must be excluded
      {
        message_id: 'om_too_old',
        msg_type: 'text',
        create_time: String(NOW - 220 * DAY_MS),
        sender: { id: 'ou_u1', sender_type: 'user' },
        body: { content: JSON.stringify({ text: '很早以前的文档 https://acme.feishu.cn/docx/DoxcnOldIgnore001' }) },
      },
      // Older discussion inside 180-day window (100 days ago) referencing the SAME doc & external URL
      {
        message_id: 'om_m1',
        thread_id: 'omt_older',
        msg_type: 'text',
        create_time: String(NOW - 100 * DAY_MS),
        sender: { id: 'ou_u1', sender_type: 'user' },
        body: { content: JSON.stringify({ text: '群里讨论一下 gVisor 沙箱隔离方案，文档：https://acme.feishu.cn/docx/DoxcnShared001 参考：https://gvisor.dev/docs/?utm_medium=chat' }) },
      },
      {
        message_id: 'om_m2',
        thread_id: 'omt_older',
        root_id: 'om_m1',
        msg_type: 'text',
        create_time: String(NOW - 100 * DAY_MS + 180_000),
        sender: { id: 'ou_u2', sender_type: 'user' },
        body: { content: JSON.stringify({ text: '另外这里有篇内部权限受限的文档 https://acme.feishu.cn/wiki/WikcnSecret403001 和一张表格 https://acme.feishu.cn/sheets/ShtcnData000001' }) },
      },
      // Newer discussion (10 days ago) referencing the SAME doc again (tests global doc dedupe + entry update)
      {
        message_id: 'om_m3',
        thread_id: 'omt_newer',
        msg_type: 'text',
        create_time: String(NOW - 10 * DAY_MS),
        sender: { id: 'ou_u3', sender_type: 'user' },
        body: { content: JSON.stringify({ text: '关于 gVisor 沙箱最新压测结论已更新到 https://acme.feishu.cn/docx/DoxcnShared001 ，内存上限设 512MB 最稳。' }) },
      },
      {
        message_id: 'om_m4',
        thread_id: 'omt_newer',
        root_id: 'om_m3',
        msg_type: 'text',
        create_time: String(NOW - 10 * DAY_MS + 60_000),
        sender: { id: 'ou_u1', sender_type: 'user' },
        body: { content: JSON.stringify({ text: '确认，同时容器必须 --network=none 并且只读根文件系统。' }) },
      },
    ];

    const docCalls: string[] = [];
    const linkCalls: string[] = [];
    const llmPrompts: any[] = [];

    const baseAdapter = createJsonFileAdapter({ messages });
    const adapter = {
      ...baseAdapter,
      async fetchDoc(ref: { kind: any; token: string; url: string }) {
        docCalls.push(ref.token);
        if (ref.token === 'DoxcnShared001') {
          return { token: ref.token, kind: ref.kind, status: 'ok' as const, title: 'gVisor 沙箱规范', content: '必须禁用网络、只读根文件系统，并限制内存 512MB。' };
        }
        if (ref.token === 'WikcnSecret403001') {
          return { token: ref.token, kind: ref.kind, status: 'permission_denied' as const, reason: 'code_1770032' };
        }
        return { token: ref.token, kind: ref.kind, status: 'unsupported' as const, reason: 'unsupported_kind_sheet' };
      },
      async fetchLink(normalizedUrl: string) {
        linkCalls.push(normalizedUrl);
        return { normalizedUrl, status: 'ok' as const, title: 'gVisor Docs', excerpt: 'User-space application kernel for containers.' };
      },
      async generate(_system: string, prompt: string) {
        const parsed = JSON.parse(prompt);
        llmPrompts.push(parsed);
        const clusterId = parsed.clusters[0].id;
        if (parsed.existingEntries.length === 0) {
          return JSON.stringify({
            results: [{
              action: 'create',
              sourceClusterIds: [clusterId],
              title: 'gVisor 卡片沙箱资源与安全基线',
              conclusion: '沙箱容器应启用只读根文件系统、禁用网络并将内存上限设为 512MB。',
              points: ['必须配置 --network=none 与只读根文件系统', '压测确认 512MB 内存上限较稳定'],
              type: 'method',
              mayExpire: false,
            }],
          });
        }
        return JSON.stringify({
          results: [{
            action: 'update',
            entryId: parsed.existingEntries[0].id,
            sourceClusterIds: [clusterId],
            title: 'gVisor 卡片沙箱资源与安全基线',
            conclusion: '沙箱容器应启用只读根文件系统、禁用网络、512MB 内存上限，并参考官方架构说明。',
            points: ['必须配置 --network=none 与只读根文件系统', '压测确认 512MB 内存上限较稳定', '结合 gVisor 用户态内核文档排查兼容性'],
            type: 'method',
            mayExpire: false,
          }],
        });
      },
    };

    // 1) Dry run with resource inventory
    const dry = await runFeishuBackfill(adapter, {
      chatId: 'oc_synthetic_group_001',
      outDir,
      days: 180,
      nowMs: NOW,
      dryRun: true,
      fetchResourcesInDryRun: true,
      batchSize: 1,
    });
    assert.equal(dry.status, 'dry_run');
    assert.equal(dry.stats.normalizedMessages, 4);
    assert.equal(dry.stats.keptClusters, 2);
    assert.equal(dry.stats.docsDiscovered, 3);
    assert.equal(dry.stats.docsFetched, 1);
    assert.equal(dry.stats.docsPermissionDenied, 1);
    assert.equal(dry.stats.docsUnsupported, 1);
    assert.equal(dry.stats.linksFetched, 1);
    assert.equal(dry.estimatedLlmBatches, 2);
    assert.equal(llmPrompts.length, 0);
    // Shared doc referenced twice was only fetched ONCE
    assert.deepEqual(docCalls.sort(), ['DoxcnShared001', 'ShtcnData000001', 'WikcnSecret403001']);
    assert.deepEqual(linkCalls, ['https://gvisor.dev/docs']);

    // 2) First distill pass bounded to 1 LLM call -> newest cluster first, budget exhausted
    const pass1 = await runFeishuBackfill(adapter, {
      chatId: 'oc_synthetic_group_001',
      outDir,
      days: 180,
      nowMs: NOW,
      batchSize: 1,
      maxLlmCalls: 1,
    });
    assert.equal(pass1.status, 'budget_exhausted');
    assert.equal(pass1.remainingClusters, 1);
    assert.equal(pass1.stats.entriesCreated, 1);
    assert.equal(docCalls.length, 3, 'resumed run must not re-fetch cached docs');
    assert.equal(linkCalls.length, 1, 'resumed run must not re-fetch cached links');
    assert.equal(llmPrompts[0].clusters[0].messages[0].text.includes('512MB'), true, 'newest cluster runs first');

    // 3) Second pass resumes checkpoint and merges older cluster into the existing entry
    const pass2 = await runFeishuBackfill(adapter, {
      chatId: 'oc_synthetic_group_001',
      outDir,
      days: 180,
      nowMs: NOW,
      batchSize: 1,
      maxLlmCalls: 5,
    });
    assert.equal(pass2.status, 'completed');
    assert.equal(pass2.remainingClusters, 0);
    assert.equal(pass2.stats.entriesCreated, 1);
    assert.equal(pass2.stats.entriesUpdated, 1);

    const entries = JSON.parse(fs.readFileSync(pass2.entriesPath, 'utf8')) as BackfillEntry[];
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.sourceClusterIds.length, 2);
    assert.deepEqual(entries[0]!.sourceDocTokens, ['DoxcnShared001', 'ShtcnData000001', 'WikcnSecret403001']);
    assert.deepEqual(entries[0]!.sourceUrls, ['https://gvisor.dev/docs']);

    const md = fs.readFileSync(pass2.markdownPath, 'utf8');
    assert.match(md, /gVisor 卡片沙箱资源与安全基线/);
    assert.match(md, /无权限跳过 1/);
    assert.doesNotMatch(md, /ou_u\d/);
    assert.doesNotMatch(md, /oc_synthetic_group_001/);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('validateDistillResponse rejects raw Feishu IDs, contact leaks, and unknown entries', () => {
  const batchIds = new Set(['th_001']);
  const shownIds = new Set(['entry_valid']);

  assert.deepEqual(
    validateDistillResponse({
      results: [{
        action: 'create',
        sourceClusterIds: ['th_001'],
        title: '排查记录',
        conclusion: '请联系 ou_synthetic_leak001 处理',
        points: ['步骤一'],
        type: 'method',
        mayExpire: false,
      }],
    }, batchIds, shownIds),
    { ok: false, reason: 'privacy_risk' },
  );

  assert.deepEqual(
    validateDistillResponse({
      results: [{
        action: 'update',
        entryId: 'entry_missing',
        sourceClusterIds: ['th_001'],
        title: '排查记录',
        conclusion: '有效结论',
        points: ['步骤一'],
        type: 'method',
        mayExpire: false,
      }],
    }, batchIds, shownIds),
    { ok: false, reason: 'unknown_entry' },
  );
});

test('createLarkCliAdapter resolves wiki -> docx and classifies permission denied cleanly', async () => {
  const calls: string[][] = [];
  const adapter = createLarkCliAdapter({
    profile: 'team',
    as: 'user',
    exec: async (_bin, args) => {
      calls.push(args);
      const joined = args.join(' ');
      if (joined.includes('wiki spaces get_node') && joined.includes('WikcnAllowed001')) {
        return { stdout: JSON.stringify({ code: 0, data: { node: { obj_type: 'docx', obj_token: 'DoxcnTarget001', title: '部署手册' } } }), stderr: '' };
      }
      if (joined.includes('docx documents raw_content') && joined.includes('DoxcnTarget001')) {
        return { stdout: JSON.stringify({ code: 0, data: { content: '第一步：检查健康接口。' } }), stderr: '' };
      }
      if (joined.includes('docx documents raw_content') && joined.includes('DoxcnDenied001')) {
        const err: any = new Error('exit 1');
        err.stdout = JSON.stringify({ code: 1770032, msg: 'no permission to access document' });
        throw err;
      }
      return { stdout: JSON.stringify({ code: 0, data: { items: [], has_more: false } }), stderr: '' };
    },
  });

  const okDoc = await adapter.fetchDoc!({ kind: 'wiki', token: 'WikcnAllowed001', url: 'https://acme.feishu.cn/wiki/WikcnAllowed001' });
  assert.equal(okDoc.status, 'ok');
  assert.equal(okDoc.title, '部署手册');
  assert.equal(okDoc.content, '第一步：检查健康接口。');

  const deniedDoc = await adapter.fetchDoc!({ kind: 'docx', token: 'DoxcnDenied001', url: 'https://acme.feishu.cn/docx/DoxcnDenied001' });
  assert.equal(deniedDoc.status, 'permission_denied');
  assert.equal(deniedDoc.reason, 'code_1770032');

  assert.equal(calls[0]![0], '--profile');
  assert.equal(calls[0]![1], 'team');
});

test('createSafeHttpLinkFetcher blocks private IPs/redirects and extracts public HTML', async () => {
  assert.equal(isPrivateIp('127.0.0.1'), true);
  assert.equal(isPrivateIp('10.1.2.3'), true);
  assert.equal(isPrivateIp('::ffff:7f00:1'), true);
  assert.equal(isPrivateIp('93.184.216.34'), false);

  const fetcher = createSafeHttpLinkFetcher({
    lookupHost: async (host) => {
      if (host === 'rebind.test-host.org') return [{ address: '10.0.0.8' }];
      return [{ address: '93.184.216.34' }];
    },
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.includes('redirect-local')) {
        return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:8080/admin' } });
      }
      return new Response('<html><head><title>Test &amp; Guide</title></head><body><script>evil()</script><p>Hello world</p></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    },
  });

  const blockedDns = await fetcher('https://rebind.test-host.org/doc');
  assert.equal(blockedDns.status, 'blocked');
  assert.equal(blockedDns.reason, 'private_dns_target');

  const blockedRedirect = await fetcher('https://public-site.org/redirect-local');
  assert.equal(blockedRedirect.status, 'blocked');
  assert.equal(blockedRedirect.reason, 'unsafe_or_private_url');

  const ok = await fetcher('https://public-site.org/article');
  assert.equal(ok.status, 'ok');
  assert.equal(ok.title, 'Test & Guide');
  assert.equal(ok.excerpt, 'Hello world');
});

test('CLI supports offline JSONL --input with --dry-run end to end', async () => {
  const dir = makeTempDir('qqbot-feishu-cli-');
  try {
    const inputFile = path.join(dir, 'messages.jsonl');
    const outDir = path.join(dir, 'out');
    const lines: FeishuRawMessage[] = [
      {
        message_id: 'om_cli_1',
        msg_type: 'text',
        create_time: String(Date.now() - 2 * DAY_MS),
        sender: { id: 'ou_cli_user_1', sender_type: 'user' },
        body: { content: JSON.stringify({ text: '离线导入测试：排查 SQLite checkpoint 写入性能问题，附文档 https://acme.feishu.cn/docx/DoxcnCliTest001' }) },
      },
      {
        message_id: 'om_cli_2',
        msg_type: 'text',
        create_time: String(Date.now() - 2 * DAY_MS + 30_000),
        sender: { id: 'ou_cli_user_2', sender_type: 'user' },
        body: { content: JSON.stringify({ text: '收到' }) },
      },
    ];
    fs.writeFileSync(inputFile, lines.map((l) => JSON.stringify(l)).join('\n'));
    assert.equal(loadFeishuMessagesFromFile(inputFile).length, 2);

    const code = await runCli(['--chat-id', 'oc_cli_synthetic', '--input', inputFile, '--out', outDir, '--dry-run', '--no-links']);
    assert.equal(code, 0);
    const produced = fs.readdirSync(outDir).sort();
    assert.ok(produced.includes('checkpoint.json'));
    assert.ok(produced.includes('entries.json'));
    assert.equal(produced.filter((name) => name.endsWith('.md')).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
