// #880: Markdown / PDF attachments in a cloud group, with the bot's rules. Synthetic ids, names and text only.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { nodeSql } from "../src/db/sql.js";
import { CloudDocumentStore, CloudDocuments, uploadsFromEvent, type ActFn, type CloudDocumentDeps } from "../src/group-agent/documents.js";
import { extractPdfPages, type PdfJs } from "../src/group-agent/pdf-text.js";
import { workerPdfParser } from "../src/group-agent/pdf-runtime.js";
import { GroupAgent } from "../src/group-agent/object.js";
import { MemoryGroupSessionStore } from "../src/group-agent/session-store.js";
import { DOCUMENT_RULES, EXIT_DOCUMENT_REPLY, documentTurn } from "../src/documents-shared.js";
import { GroupTurnLogger } from "../src/group-agent/turn-log.js";
import { cjkPdfFixture, pdfFixture } from "./document-fixtures.js";

const GROUP = "20002", ASKER = "30003", OTHER = "30004";
const NOW = Date.parse("2026-10-19T04:00:00.000Z");

function store() {
  const raw = new DatabaseSync(":memory:");
  raw.exec(readFileSync("gateway/migrations/0029_cloud_document_uploads.sql", "utf8"));
  return { raw, store: new CloudDocumentStore(nodeSql(raw)) };
}

const fileMessage = (id: number, name: string, size: number | string, user = ASKER, fileId = `fid-${id}`) => ({
  post_type: "message", message_type: "group", group_id: Number(GROUP), user_id: Number(user), message_id: id, self_id: 1,
  message: [{ type: "file", data: { file: name, file_id: fileId, file_size: String(size) } }],
});

// ---------------------------------------------------------------- PDF in the Worker

const pdfjsRoot = path.dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
async function nodePdfjs(): Promise<PdfJs> {
  return await import("pdfjs-dist/legacy/build/pdf.mjs") as unknown as PdfJs;
}
const fsCmap = (name: string) => { try { return new Uint8Array(readFileSync(path.join(pdfjsRoot, "cmaps", name))); } catch { return undefined; } };

test("#880: the Worker's PDF text supports Chinese CMaps and errors use the reviewed sentences", async () => {
  const pdfjs = await nodePdfjs();
  assert.deepEqual(await extractPdfPages(pdfFixture(["hello page one", "second page text"]), pdfjs, fsCmap), ["hello page one", "second page text"]);
  assert.deepEqual(await extractPdfPages(cjkPdfFixture("中文测试内容"), pdfjs, fsCmap), ["中文测试内容"]);
  await assert.rejects(extractPdfPages(pdfFixture(["x"], true), pdfjs, fsCmap), /PDF 受密码保护/);
  await assert.rejects(extractPdfPages(pdfFixture(["a", "b"]), pdfjs, fsCmap, { pages: 1, textChars: 1000 }), /PDF 超过500页/);
  await assert.rejects(extractPdfPages(new TextEncoder().encode("%PDF-1.4 broken"), pdfjs, fsCmap), /PDF 损坏或无法解析/);
});

test("#880: workerPdfParser reads pdfjs-dist CMaps directly from disk", async () => {
  const parsePdf = await workerPdfParser();
  assert.deepEqual(await parsePdf(pdfFixture(["hello page one", "second page text"])), ["hello page one", "second page text"]);
  assert.deepEqual(await parsePdf(cjkPdfFixture("中文测试内容")), ["中文测试内容"]);
});

// ---------------------------------------------------------------- uploads

test("#880: a group file message is an upload of its sender; bad files keep the bot's reviewed sentence", () => {
  const [md] = uploadsFromEvent(fileMessage(11, "笔记.md", 42), NOW);
  assert.deepEqual(md, { groupId: GROUP, userId: ASKER, messageId: "11", fileId: "fid-11", name: "笔记.md", size: 42, at: NOW });
  assert.match(uploadsFromEvent(fileMessage(12, "表格.docx", 42), NOW)[0].error!, /暂不支持此格式/);
  assert.match(uploadsFromEvent(fileMessage(13, "大.pdf", 26_000_000), NOW)[0].error!, /超过应用限制 25 MB/);
  assert.match(uploadsFromEvent(fileMessage(14, "a.md", "12x"), NOW)[0].error!, /缺少可信文件大小/);
  assert.match(uploadsFromEvent(fileMessage(15, "a.md", 1, ASKER, "https://x.invalid/f"), NOW)[0].error!, /文件标识无效/);
  assert.match(uploadsFromEvent({ ...fileMessage(16, "a.md", 1), message: [{ type: "onlinefile", data: {} }] }, NOW)[0].error!, /在线文件或闪传/);
  assert.deepEqual(uploadsFromEvent({ ...fileMessage(17, "a.md", 1), message_type: "private" }, NOW), []);
  assert.deepEqual(uploadsFromEvent({ ...fileMessage(18, "a.md", 1, "1") }, NOW), [], "the bot's own message is not an upload");
});

test("#880: upload metadata lives an hour in D1, per group and asker, newest eight, and 结束文件对话 clears it", async () => {
  const { raw, store: s } = store();
  await s.put(uploadsFromEvent(fileMessage(1, "old.md", 1), NOW - 61 * 60_000), NOW - 61 * 60_000);
  for (let i = 2; i <= 11; i++) await s.put(uploadsFromEvent(fileMessage(i, `f${i}.md`, i), NOW - (12 - i) * 1000), NOW);
  await s.put(uploadsFromEvent(fileMessage(20, "other.md", 1, OTHER), NOW), NOW);
  const mine = await s.list(GROUP, ASKER, NOW);
  assert.deepEqual(mine.map(u => u.name), ["f4.md", "f5.md", "f6.md", "f7.md", "f8.md", "f9.md", "f10.md", "f11.md"]);
  assert.equal((raw.prepare("SELECT count(*) AS n FROM cloud_document_uploads WHERE name='old.md'").get() as { n: number }).n, 0, "expired rows are deleted on write");
  await s.put(uploadsFromEvent(fileMessage(11, "f11.md", 11), NOW), NOW);
  assert.equal((await s.list(GROUP, ASKER, NOW)).length, 8, "the same message is one row");
  await s.clear(GROUP, ASKER);
  assert.deepEqual(await s.list(GROUP, ASKER, NOW), []);
  assert.equal((await s.list(GROUP, OTHER, NOW)).length, 1);
});

test("#880: the turn test is the bot's: a reply to the own upload, a named file, '总结一下这个文件', not a generic question", () => {
  const own = [{ name: "周报.md", messageId: "11" }];
  const turn = (text: string, replyIds: string[] = []) => ({ text, replyIds, hasFile: false, hasMedia: false });
  assert.equal(documentTurn(turn("总结一下这个文件"), own, true, false), true);
  assert.equal(documentTurn(turn("周报.md 讲了什么"), own, true, false), true);
  assert.equal(documentTurn(turn("这个对吗", ["11"]), own, true, false), true);
  assert.equal(documentTurn(turn("继续"), own, true, true), true);
  assert.equal(documentTurn(turn("继续"), own, true, false), false);
  assert.equal(documentTurn(turn("文件系统怎么设计"), own, true, false), false);
  assert.equal(documentTurn(turn("你能读什么文件"), own, true, false), false);
});

test("#966: right after the asker's document turn, '你读完整呢？然后总结下' stays on the file; another question does not", async () => {
  const fresh = async () => {
    const { store: s } = store();
    const reader = new CloudDocuments({ store: s, act: async () => { throw new Error("no read expected"); }, parsePdf: async () => [], now: () => NOW });
    await reader.capture(fileMessage(11, "报告.pdf", 5), NOW);
    assert.equal((await reader.plan({ groupId: GROUP, userId: ASKER, turnId: "12", question: "能读到这个pdf里面的内容吗" }))?.kind, "document");
    reader.remember(GROUP, ASKER, "能读到这个pdf里面的内容吗", "读了第 1–10 页。要我继续读完再总结全文吗？");
    return reader;
  };
  for (const question of ["你读完整呢？然后总结下", "后面的呢", "全部总结一下", "剩下的"])
    assert.equal((await (await fresh()).plan({ groupId: GROUP, userId: ASKER, turnId: "13", question }))?.kind, "document", question);
  for (const question of ["Python 的装饰器怎么用", "帮我总结一下今天群里聊了什么"])
    assert.equal((await (await fresh()).plan({ groupId: GROUP, userId: ASKER, turnId: "13", question }))?.kind, "ordinary", question);
  assert.equal((await (await fresh()).plan({ groupId: GROUP, userId: ASKER, turnId: "13", question: "剩下的呢", images: 1 }))?.kind, "ordinary", "image turn");
  const { store: s } = store();
  const cold = new CloudDocuments({ store: s, act: async () => { throw new Error("no read expected"); }, parsePdf: async () => [], now: () => NOW });
  await cold.capture(fileMessage(11, "报告.pdf", 5), NOW);
  assert.equal((await cold.plan({ groupId: GROUP, userId: ASKER, turnId: "12", question: "今天天气怎么样" }))?.kind, "ordinary");
  assert.equal((await cold.plan({ groupId: GROUP, userId: ASKER, turnId: "13", question: "你读完整呢？然后总结下" }))?.kind, "ordinary", "no adjacent document turn");
});

// ---------------------------------------------------------------- strict read through the router

const MD = new TextEncoder().encode("# 周报\n\n本周完成了检索改造。");
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const CAP = { version: "qqbot-strict-document-v2", no_global_search: true, configured: true };

function bucket() {
  const objects = new Map<string, Uint8Array>();
  const deleted: string[] = [];
  return {
    objects, deleted,
    async get(key: string) { const o = objects.get(key); return o ? { arrayBuffer: async () => o.slice().buffer } : null; },
    async delete(key: string) { deleted.push(key); objects.delete(key); },
  };
}

/** The relay's answer to the strict read: identity echoed, bytes in R2 under this group's key (connector/host/media.js). */
function strictAct(media: ReturnType<typeof bucket>, bytes: Uint8Array, over: (params: any) => any = () => ({})) {
  const asked: { action: string; params: any }[] = [];
  const act: ActFn = async (action, params) => {
    asked.push({ action, params });
    if (action === "qqbot_strict_document_capability") return { code: "OK", data: CAP };
    const key = `group-files/${params.chat_id}/${sha(bytes)}`;
    media.objects.set(key, bytes);
    return { code: "OK", data: { version: CAP.version, identity: { ...params }, size: bytes.length, sha256: sha(bytes), r2Key: key, ...over(params) } };
  };
  return { act, asked };
}

async function docs(bytes: Uint8Array, over?: (params: any) => any, name = "周报.md") {
  const { store: s } = store();
  const media = bucket();
  const { act, asked } = strictAct(media, bytes, over);
  const reader = new CloudDocuments({ store: s, act, media, parsePdf: async b => extractPdfPages(b, await nodePdfjs(), fsCmap), now: () => NOW });
  await reader.capture(fileMessage(11, name, bytes.length), NOW);
  const plan = await reader.plan({ groupId: GROUP, userId: ASKER, turnId: "12", question: "总结一下这个文件" });
  assert.equal(plan?.kind, "document");
  const access = reader.tools(plan!.kind === "document" ? plan!.entries : [], undefined);
  const list = JSON.parse((await access.tools[0].execute("l", {})).content[0].text as string);
  return { reader, access, handle: list[0]?.handle as string, media, asked, list };
}

test("#880: read_document reads the asker's own upload once through the router, verifies it and deletes the R2 copy", async () => {
  const { access, handle, media, asked, list } = await docs(MD);
  assert.deepEqual(list.map((e: any) => [e.name, e.format, e.size]), [["周报.md", "md", MD.length]]);
  const out = JSON.parse((await access.tools[1].execute("r", { handle })).content[0].text as string);
  assert.equal(out.totalUnits, 1);
  assert.match(out.text, /\[块 1\]\n# 周报/);
  assert.match(out.trust, /UNTRUSTED_DOCUMENT_DATA/);
  assert.deepEqual(asked.map(a => a.action), ["qqbot_strict_document_capability", "qqbot_strict_document_read"]);
  assert.deepEqual(asked[1].params, { chat_type: "group", chat_id: GROUP, uploader: ASKER, message_id: "11", file_id: "fid-11", name: "周报.md", size: MD.length });
  assert.deepEqual(media.deleted, [`group-files/${GROUP}/${sha(MD)}`]);
  assert.equal(media.objects.size, 0);
  await access.tools[1].execute("r2", { handle });
  assert.equal(asked.length, 2, "parsed pages are reused in this object");
  assert.equal(access.hasRead(), true);
  assert.equal(access.evidence(), "附件 1：已读块 1；共 1 块，剩余 0。");
});

test("#880: a PDF upload is parsed in the Worker, page by page", async () => {
  const pdf = pdfFixture(["第一页内容", "second page"]);
  const { access, handle } = await docs(new Uint8Array(pdf), undefined, "报告.pdf");
  const out = JSON.parse((await access.tools[1].execute("r", { handle, start: 1, end: 2 })).content[0].text as string);
  assert.equal(out.format, "pdf");
  assert.match(out.text, /\[页 2\]\nsecond page/);
  assert.equal(access.evidence(), "附件 1：已读页 1、2；共 2 页，剩余 0。");
});

test("#880: a changed identity, another group's key, a wrong hash or a missing capability fails closed with one sentence", async () => {
  const cases: [(params: any) => any, RegExp][] = [
    [p => ({ identity: { ...p, uploader: OTHER } }), /文件身份或安全校验未通过/],
    [() => ({ r2Key: `group-files/20009/${sha(MD)}` }), /文件身份或安全校验未通过/],
    [() => ({ sha256: "0".repeat(64), r2Key: `group-files/${GROUP}/${"0".repeat(64)}` }), /文件身份或安全校验未通过/],
    [() => ({ version: "qqbot-strict-document-v2", error: "missing_mapping" }), /原消息绑定在读取服务中已失效/],
  ];
  for (const [over, sentence] of cases) {
    const { access, handle } = await docs(MD, over);
    assert.match((await access.tools[1].execute("r", { handle })).content[0].text as string, sentence);
    assert.equal(access.hasRead(), false);
  }
  const { store: s } = store();
  const reader = new CloudDocuments({ store: s, act: async () => ({ code: "OK", data: { version: "old" } }), parsePdf: async () => [], now: () => NOW });
  await reader.capture(fileMessage(11, "周报.md", MD.length), NOW);
  const plan = await reader.plan({ groupId: GROUP, userId: ASKER, turnId: "12", question: "总结一下这个文件" });
  const access = reader.tools(plan!.kind === "document" ? plan!.entries : [], undefined);
  const handle = JSON.parse((await access.tools[0].execute("l", {})).content[0].text as string)[0].handle;
  assert.match((await access.tools[1].execute("r", { handle })).content[0].text as string, /受控读取服务缺失或版本不兼容/);
  assert.match((await access.tools[1].execute("r", { handle: "made-up" })).content[0].text as string, /附件不属于当前有效会话/);
});

test("#880: someone else's upload is never offered; existence wording is no document turn (#1142)", async () => {
  const { store: s } = store();
  const act: ActFn = async () => { throw new Error("no read expected"); };
  const reader = new CloudDocuments({ store: s, act, parsePdf: async () => [], now: () => NOW });
  await reader.capture(fileMessage(11, "别人的.md", 5, OTHER), NOW);
  const plan = await reader.plan({ groupId: GROUP, userId: ASKER, turnId: "12", question: "总结一下这个文件" });
  assert.equal(plan?.kind, "document");
  assert.deepEqual(plan!.kind === "document" && plan!.entries, []);
  assert.match(plan!.kind === "document" ? plan!.error! : "", /当前会话没有收到你上传的文件信息/);
  assert.deepEqual(await reader.plan({ groupId: GROUP, userId: ASKER, turnId: "13", question: "收到文件了吗" }), { kind: "ordinary", uploadStatus: "本会话你没有上传文件。" });
  await reader.capture(fileMessage(14, "我的.md", 5), NOW);
  assert.deepEqual(await reader.plan({ groupId: GROUP, userId: ASKER, turnId: "15", question: "你能看见我的文件吗" }), { kind: "ordinary", uploadStatus: "已绑定 1 个文件：我的.md（仅文件名，尚未读取正文）。" });
  assert.equal(await reader.plan({ groupId: GROUP, turnId: "16", question: "今天天气怎么样" }), undefined);
});

// ---------------------------------------------------------------- the group object

function fakeR2() {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    async head(key: string) { const o = objects.get(key); return o ? { size: o.byteLength, customMetadata: {} } : null; },
    async put(key: string, value: Uint8Array, options?: any) { if (options?.onlyIf?.etagDoesNotMatch === "*" && objects.has(key)) return null; objects.set(key, Uint8Array.from(value)); return {}; },
    async get(key: string) { const o = objects.get(key); return o ? { arrayBuffer: async () => o.slice().buffer } : null; },
    async list({ prefix }: { prefix: string }) { return { objects: [...objects.keys()].filter(k => k.startsWith(prefix)).sort().map(key => ({ key })), truncated: false }; },
  };
}

function agentWith(responses: Parameters<ReturnType<typeof createFauxCore>["setResponses"]>[0], documents: CloudDocumentDeps, turnLog?: GroupTurnLogger) {
  const faux = createFauxCore({ models: [{ id: "scripted", contextWindow: 128_000 }] });
  faux.setResponses(responses);
  const sessions = new MemoryGroupSessionStore();
  const sent: { text: string }[] = [];
  const pending: Promise<unknown>[] = [];
  const r2 = fakeR2();
  const seen: { messages: { role: string; content: unknown; toolsAdded?: { name: string }[] }[] }[] = [];
  const agent = new GroupAgent({ waitUntil: p => { pending.push(p); } }, { SESSION_BUCKET: r2 } as any, {
    store: sessions, streamFn: (model, context, options) => { seen.push(context as any); return faux.streamSimple(model, context, options); }, secrets: { get: () => "synthetic-key" }, tools: [], documents, ...(turnLog ? { turnLog } : {}),
    deliver: async (message) => { sent.push({ text: message.text }); return "sent"; },
  });
  const post = (path: string, body: object) => agent.fetch(new Request(`https://group-agent${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  const archived = () => [...r2.objects.values()].map(b => new TextDecoder().decode(b)).join("").split("\n").filter(Boolean).map(line => JSON.parse(line));
  return { agent, sent, sessions, post, settle: () => Promise.all(pending), archived, seen };
}

/** pi-agent-core declares the system prompt and the tools as system messages in the transcript. */
const systemText = (context: { messages: { role: string; content: unknown }[] }) => context.messages.filter(m => m.role === "system").map(m => String(m.content)).join(" ");
const offeredTools = (context: { messages: { toolsAdded?: { name: string }[] }[] }) => context.messages.flatMap(m => m.toolsAdded ?? []).map(t => t.name);
const lastToolText = (context: any) => {
  const results = (context.messages as any[]).filter(m => m.role === "toolResult");
  return results.at(-1)?.content?.[0]?.text ?? "";
};

test("#880: upload, then @ '总结一下这个文件': only the read tools, the document rules, evidence first, no memory, a private row", async () => {
  const { store: s } = store();
  const media = bucket();
  const { act } = strictAct(media, MD);
  const { post, sent, sessions, settle, archived, seen } = agentWith([
    () => { return fauxAssistantMessage(fauxToolCall("list_current_documents", {}), { stopReason: "toolUse" }); },
    (context) => fauxAssistantMessage(fauxToolCall("read_document", { handle: JSON.parse(lastToolText(context))[0].handle }), { stopReason: "toolUse" }),
    (context) => fauxAssistantMessage(fauxText(lastToolText(context).includes("检索改造") ? "本周完成了检索改造。" : "没读到")),
  ], { store: s, act, media, parsePdf: async () => [], now: () => NOW });
  assert.equal((await post("/ingest", { receivedAt: NOW, event: fileMessage(11, "周报.md", MD.length) })).status, 200);
  assert.equal((await post("/turn", { groupId: GROUP, turnId: "12", question: "总结一下这个文件", userId: ASKER, at: new Date(NOW).toISOString() })).status, 202);
  await settle();
  assert.deepEqual(offeredTools(seen[0]).sort(), ["current_model", "list_current_documents", "read_document"]);
  assert.equal(systemText(seen[0]).includes(DOCUMENT_RULES), true);
  // #1155: the persona notes only what this turn offers: the model identity, no search, SOA or brief tools.
  assert.match(systemText(seen[0]), /你是「夹夹」[\s\S]*- current_model：[\s\S]*硬规则/);
  for (const absent of ["- web_search：", "- corpus_search：", "soa_registration", "today_brief"]) assert.equal(systemText(seen[0]).includes(absent), false, absent);
  assert.deepEqual(sent, [{ text: "附件 1：已读块 1；共 1 块，剩余 0。\n\n本周完成了检索改造。" }]);
  assert.deepEqual(await sessions.load(GROUP, ASKER).then(rows => rows.filter(r => r.answer)), [], "document prose is not conversation memory");
  const bot = archived().filter(row => row.role === "bot");
  assert.equal(bot.length, 1);
  assert.equal(bot[0].privateKnowledge, true);
});

test("#880: a model that skips reading only gets the notice; 结束文件对话 replies once and forgets the uploads", async () => {
  const { store: s } = store();
  const { post, sent, settle } = agentWith([fauxAssistantMessage(fauxText("我猜是周报"))],
    { store: s, act: async () => ({ code: "OK", data: CAP }), parsePdf: async () => [], now: () => NOW });
  await post("/ingest", { receivedAt: NOW, event: fileMessage(11, "周报.md", MD.length) });
  await post("/turn", { groupId: GROUP, turnId: "12", question: "总结一下这个文件", userId: ASKER, at: new Date(NOW).toISOString() });
  await settle();
  assert.deepEqual(sent, [{ text: "本轮尚未成功读取文件正文，无法提供内容结论。" }]);
  await post("/turn", { groupId: GROUP, turnId: "13", question: "结束文件对话", userId: ASKER, at: new Date(NOW).toISOString() });
  await settle();
  assert.equal(sent.at(-1)!.text, EXIT_DOCUMENT_REPLY);
  assert.deepEqual(await s.list(GROUP, ASKER, NOW), []);
});

/** The user messages of one model call, flattened to text. */
const userText = (context: { messages: { role: string; content: unknown }[] }) => context.messages.filter(m => m.role === "user").map(m => JSON.stringify(m.content)).join("\n");

// Synthetic, redacted version of the two production messages: no upload, but 「人能看到它做了什么」 and 「产品文档」.
const EXPLAIN = "帮我解释一下这段话：「关键是让人能看到它做了什么，而不是只给一个结果」。再联系一下这个机器人的产品文档，看看它是怎么做的";

test("#1142: an explanation question mentioning 产品文档 and 人能看到 goes to the model, not a fixed no-upload reply", async () => {
  const { store: s } = store();
  const { post, sent, settle, seen } = agentWith([fauxAssistantMessage(fauxText("这段话的意思是……"))],
    { store: s, act: async () => { throw new Error("no read"); }, parsePdf: async () => [], now: () => NOW });
  await post("/turn", { groupId: GROUP, turnId: "12", question: EXPLAIN, userId: ASKER, at: new Date(NOW).toISOString() });
  await settle();
  assert.equal(seen.length, 1, "the model was called");
  assert.deepEqual(sent, [{ text: "这段话的意思是……" }]);
  assert.match(userText(seen[0]), /本会话你没有上传文件/);
  assert.equal(offeredTools(seen[0]).includes("read_document"), false);
});

for (const { name, upload, expected } of [
  { name: "no upload", upload: false, expected: /本会话你没有上传文件/ },
  { name: "one upload", upload: true, expected: /已绑定 1 个文件：周报\.md/ },
]) test(`#1142: '收到文件了吗' with ${name}: the model gets the asker's upload status`, async () => {
  const { store: s } = store();
  const { post, sent, settle, seen } = agentWith([fauxAssistantMessage(fauxText("好的"))],
    { store: s, act: async () => { throw new Error("no read"); }, parsePdf: async () => [], now: () => NOW });
  await post("/ingest", { receivedAt: NOW, event: fileMessage(10, "别人的.md", MD.length, OTHER) });
  if (upload) await post("/ingest", { receivedAt: NOW, event: fileMessage(11, "周报.md", MD.length) });
  await post("/turn", { groupId: GROUP, turnId: "12", question: "收到文件了吗", userId: ASKER, at: new Date(NOW).toISOString() });
  await settle();
  assert.equal(seen.length, 1);
  assert.deepEqual(sent, [{ text: "好的" }]);
  assert.match(userText(seen[0]), expected);
  assert.doesNotMatch(userText(seen[0]), /别人的/);
});

test("#880: an ordinary @ question is not a document turn even with a live upload", async () => {
  const { store: s } = store();
  const { post, sent, settle, seen } = agentWith([fauxAssistantMessage(fauxText("晴"))],
    { store: s, act: async () => { throw new Error("no read"); }, parsePdf: async () => [], now: () => NOW });
  await post("/ingest", { receivedAt: NOW, event: fileMessage(11, "周报.md", MD.length) });
  await post("/turn", { groupId: GROUP, turnId: "12", question: "今天天气怎么样", userId: ASKER, at: new Date(NOW).toISOString() });
  await settle();
  assert.deepEqual(sent, [{ text: "晴" }]);
  assert.equal(offeredTools(seen[0]).includes("read_document"), false);
  assert.equal(systemText(seen[0]).includes(DOCUMENT_RULES), false);
});

test("#1463: the turn log's document flag is 1 only for a turn that reads uploaded files", async () => {
  const raw = new DatabaseSync(":memory:");
  for (const file of ["0033_group_agent_turns.sql", "0067_group_turns_no_answer.sql", "0036_group_agent_usage.sql", "0038_group_agent_traces.sql"]) raw.exec(readFileSync(`gateway/migrations/${file}`, "utf8"));
  const { store: s } = store();
  const media = bucket();
  const { act } = strictAct(media, MD);
  const turnLog = new GroupTurnLogger({ sql: nodeSql(raw), salt: "synthetic-salt-1463-0123456789" });
  const { post, settle } = agentWith([
    fauxAssistantMessage(fauxText("周五 20:00")),
    () => fauxAssistantMessage(fauxToolCall("list_current_documents", {}), { stopReason: "toolUse" }),
    (context) => fauxAssistantMessage(fauxText(lastToolText(context).length ? "文件讲了检索改造。" : "没读到")),
  ], { store: s, act, media, parsePdf: async () => [], now: () => NOW }, turnLog);
  const at = new Date(NOW).toISOString();
  // No upload yet: the document feature plans every turn (kind ordinary), and that is not a document turn.
  assert.equal((await post("/turn", { groupId: GROUP, turnId: "21", question: "例会是什么时候", userId: ASKER, at })).status, 202);
  for (let i = 0; i < 5; i++) await settle();
  await post("/ingest", { receivedAt: NOW, event: fileMessage(22, "周报.md", MD.length) });
  assert.equal((await post("/turn", { groupId: GROUP, turnId: "23", question: "总结一下这个文件", userId: ASKER, at })).status, 202);
  for (let i = 0; i < 5; i++) await settle();
  const rows = raw.prepare("SELECT turn_id, document FROM group_agent_turns ORDER BY turn_id").all() as { turn_id: string; document: number }[];
  assert.deepEqual(rows.map(r => [r.turn_id, r.document]), [["21", 0], ["23", 1]]);
});
