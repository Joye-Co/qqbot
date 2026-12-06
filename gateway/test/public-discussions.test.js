import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { startLocalHttpServer } from "../scripts/local-http.mjs";
import { beijingDay } from "../lib/discussion-day.js";

const token = "a".repeat(64);
const adminToken = "b".repeat(64);
const secondToken = "c".repeat(64);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const answerId = "0123456789abcdef01234567";
const standaloneId = "2123456789abcdef01234567";
const questionId = "1123456789abcdef01234567";
const now = "2026-11-02T10:00:00.000Z";

let worker;

before(async () => {
  worker = await startLocalHttpServer({
    name: "public-discussions-test",
    entry: `import { handlePublicDiscussions } from ${JSON.stringify(new URL("../worker/public-discussions-route.js", import.meta.url).pathname)};
      import { handleAdminContent } from ${JSON.stringify(new URL("../worker/admin-content-route.js", import.meta.url).pathname)};
      const CLEAR = [
        'DELETE FROM discussion_posts',
        "DELETE FROM rate_counters WHERE namespace = 'discussion_daily'",
        'DELETE FROM public_discussions',
        'DELETE FROM review_audit',
        'DELETE FROM public_turns',
        'DELETE FROM public_messages',
        'DELETE FROM admin_sessions',
        'DELETE FROM user_sessions',
        'DELETE FROM users',
      ];
      export default { async fetch(request, env) {
        const path = new URL(request.url).pathname;
        if (path === '/test/reset' && request.method === 'POST') {
          const { statements = [] } = await request.json();
          await env.DB.batch([...CLEAR, ...statements].map((sql) => env.DB.prepare(sql)));
          return new Response('ok');
        }
        if (path === '/test/hide-standalone') { await env.DB.prepare('DELETE FROM public_messages WHERE id = ?').bind('${standaloneId}').run(); return new Response('ok'); }
        if (path === '/test/hide-answer') { await env.DB.prepare('DELETE FROM public_messages WHERE id = ?').bind('${answerId}').run(); return new Response('ok'); }
        if (path === '/test/hide-question') { await env.DB.prepare('DELETE FROM public_messages WHERE id = ?').bind('${questionId}').run(); return new Response('ok'); }
        if (path === '/test/state') {
          const posts = (await env.DB.prepare('SELECT id, body, status FROM discussion_posts ORDER BY id').all()).results;
          const audits = (await env.DB.prepare('SELECT action, unit_id FROM review_audit ORDER BY seq').all()).results;
          return Response.json({ posts, audits });
        }
        if (path === '/api/public-review') return handleAdminContent(request, env);
        if (path.startsWith('/api/public/discussions') || path.startsWith('/api/discussions')) return handlePublicDiscussions(request, env);
        return new Response('not found', { status: 404 });
      } };`,
    vars: { ALLOWED_HOSTS: "127.0.0.1", ACCOUNTS_AT_EDGE: "1" },
    minuteLimit: 50,
    healthPath: "/api/public/discussions",
    seed: "",
  });
});

after(async () => {
  await worker?.stop();
});

async function resetDb(statements = []) {
  const res = await fetch(`${worker.base}/test/reset`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ statements }),
  });
  assert.equal(res.status, 200);
}

test("daily discussion quota follows the Beijing calendar day", () => {
  assert.equal(beijingDay("2026-11-02T15:59:59.999Z"), "2026-11-02");
  assert.equal(beijingDay("2026-11-02T16:00:00.000Z"), "2026-11-03");
});

test("public discussions stay hidden until approved and disappear with their public answer", async () => {
  await resetDb([
    `INSERT INTO users(id,email,created_at,status) VALUES ('user-1','user@example.test','${now}','active')`,
    `INSERT INTO users(id,email,created_at,status) VALUES ('user-2','other@example.test','${now}','active')`,
    `INSERT INTO user_sessions(token_hash,user_id,created_at,expires_at,last_seen_at) VALUES ('${hash(secondToken)}','user-2','${now}','2099-01-01T00:00:00.000Z','${now}')`,
    `INSERT INTO user_sessions(token_hash,user_id,created_at,expires_at,last_seen_at) VALUES ('${hash(token)}','user-1','${now}','2099-01-01T00:00:00.000Z','${now}')`,
    `INSERT INTO admin_sessions(token_hash,expires_at) VALUES ('${hash(adminToken)}','2099-01-01T00:00:00.000Z')`,
    `INSERT INTO public_messages(id,t,role,speaker,text) VALUES
      ('${standaloneId}','${now}','user','群友2','公开单条发言'),
      ('${questionId}','${now}','user','群友1','如何验证缓存一致性？'),
      ('${answerId}','${now}','bot','bot','用可重复的对照测试验证。')`,
    `INSERT INTO public_turns(question_id,answer_id,linked_by) VALUES ('${questionId}','${answerId}','recorded')`,
  ]);
  const read = async () => worker.base + `/api/public/discussions?answerId=${answerId}`;
  const empty = await fetch(await read()).then((r) => r.json());
  assert.deepEqual(empty.items, []);

  const headers = { "content-type": "application/json", cookie: `qb_user=${token}`, origin: worker.base };
  const created = await fetch(`${worker.base}/api/discussions`, { method: "POST", headers, body: JSON.stringify({ answerId, body: "我会先固定输入，再比较每次读取的版本。" }) });
  assert.equal(created.status, 202);
  const pending = await created.json();
  assert.equal(pending.status, "pending");
  assert.deepEqual((await fetch(await read()).then((r) => r.json())).items, []);

  const queue = await fetch(`${worker.base}/api/public-review`, { headers: { cookie: `qb_dash=${adminToken}` } }).then((r) => r.json());
  assert.equal(queue.discussionPosts.length, 1);
  assert.equal(queue.discussionPosts[0].body, "我会先固定输入，再比较每次读取的版本。");
  const reviewed = await fetch(`${worker.base}/api/public-review`, {
    method: "POST", headers: { ...headers, cookie: `qb_dash=${adminToken}` },
    body: JSON.stringify({ kind: "discussion_post", id: pending.postId, approved: true }),
  });
  assert.equal(reviewed.status, 200);

  const visible = await fetch(await read()).then((r) => r.json());
  assert.equal(visible.items.length, 1);
  assert.equal(visible.items[0].author, "社区成员");
  const detail = await fetch(`${worker.base}/api/public/discussions?id=${pending.id}`).then((r) => r.json());
  assert.equal(detail.posts.length, 1);
  assert.equal(detail.posts[0].body, "我会先固定输入，再比较每次读取的版本。");
  assert.equal(detail.discussion.questionId, questionId);
  assert.equal(detail.discussion.question, "如何验证缓存一致性？");
  assert.equal(detail.discussion.answer, "用可重复的对照测试验证。");

  const reply = await fetch(`${worker.base}/api/discussions/${pending.id}/replies`, {
    method: "POST", headers, body: JSON.stringify({ body: "我也会记录每次读取的版本。" }),
  });
  assert.equal(reply.status, 202);
  const replyPending = await reply.json();
  assert.equal(replyPending.status, "pending");
  const replyReview = await fetch(`${worker.base}/api/public-review`, {
    method: "POST", headers: { ...headers, cookie: `qb_dash=${adminToken}` },
    body: JSON.stringify({ kind: "discussion_post", id: replyPending.postId, approved: true }),
  });
  assert.equal(replyReview.status, 200);
  const withReply = await fetch(`${worker.base}/api/public/discussions?id=${pending.id}`).then((r) => r.json());
  assert.equal(withReply.posts.length, 2);
  assert.equal(withReply.posts[1].parentId, pending.postId);

  const other = await fetch(`${worker.base}/api/discussions/${pending.id}/replies`, {
    method: "POST", headers: { ...headers, cookie: `qb_user=${secondToken}` }, body: JSON.stringify({ body: "另一位读者补充可重复的失败案例。" }),
  });
  assert.equal(other.status, 202);
  const otherPending = await other.json();
  assert.equal((await fetch(`${worker.base}/api/public/discussions?id=${pending.id}`).then(r => r.json())).posts.length, 2, 'pending reply stays private');
  const approveOther = () => fetch(`${worker.base}/api/public-review`, {
    method: "POST", headers: { ...headers, cookie: `qb_dash=${adminToken}` },
    body: JSON.stringify({ kind: "discussion_post", id: otherPending.postId, approved: true }),
  });
  assert.equal((await approveOther()).status, 200);
  assert.equal((await approveOther()).status, 404, 'review cannot be repeated');
  const multiple = await fetch(`${worker.base}/api/public/discussions?id=${pending.id}`).then(r => r.json());
  assert.equal(multiple.posts.filter(p => p.parentId === null).length, 1);
  assert.equal(multiple.posts.length, 3);
  const listed = await fetch(`${worker.base}/api/public/discussions`).then(r => r.json());
  assert.equal(listed.total, 1);
  assert.equal(listed.items[0].replyCount, 2);
  assert.equal(listed.page, 1);
  assert.equal(listed.pageSize, 20);
  const sourcePage = await fetch(`${worker.base}/api/public/discussions?answerId=${answerId}&page=1&pageSize=1`).then(r => r.json());
  assert.equal(sourcePage.total, 1);
  assert.equal(sourcePage.items.length, 1);
  assert.equal(sourcePage.pageSize, 1);
  for (const query of ['page=NaN', 'page=1.5', 'pageSize=Infinity', 'pageSize=0', 'page=1&page=2']) {
    assert.equal((await fetch(`${worker.base}/api/public/discussions?${query}`)).status, 400, query);
  }
  assert.equal((await fetch(`${worker.base}/api/public/discussions?answerId=${answerId}&pageSize=0`)).status, 400);

  const createSource = sourceId => fetch(`${worker.base}/api/discussions`, { method: 'POST', headers, body: JSON.stringify({ sourceId, body: '围绕公开单条发言补充经验。' }) });
  assert.equal((await createSource('f'.repeat(24))).status, 404, 'unknown/private source is rejected');
  const rawCreated = await createSource(standaloneId);
  assert.equal(rawCreated.status, 202);
  const rawPending = await rawCreated.json();
  const rawUrl = `${worker.base}/api/public/discussions?id=${rawPending.id}`;
  assert.equal((await fetch(rawUrl)).status, 404, 'new source still requires moderation');
  const rawQueue = await fetch(`${worker.base}/api/public-review`, { headers: { cookie: `qb_dash=${adminToken}` } }).then(r => r.json());
  assert.equal(rawQueue.discussionPosts.find(p => p.id === rawPending.postId).question, '公开单条发言');
  assert.equal((await fetch(`${worker.base}/api/public-review`, { method: 'POST', headers: { ...headers, cookie: `qb_dash=${adminToken}` }, body: JSON.stringify({ kind: 'discussion_post', id: rawPending.postId, approved: true }) })).status, 200);
  const rawDetail = await fetch(rawUrl).then(r => r.json());
  assert.equal(rawDetail.discussion.sourceId, standaloneId);
  assert.equal(rawDetail.discussion.questionId, standaloneId);
  assert.equal(rawDetail.discussion.answer, '');
  assert.equal(rawDetail.discussion.answerId, null);
  assert.equal((await fetch(`${worker.base}/api/public/discussions?sourceId=${standaloneId}`).then(r => r.json())).items.length, 1);
  assert.equal((await fetch(`${worker.base}/api/public/discussions`).then(r => r.json())).total, 2);
  assert.equal((await fetch(`${worker.base}/api/discussions/${rawPending.id}/replies`, { method: 'POST', headers: { ...headers, cookie: `qb_user=${secondToken}` }, body: JSON.stringify({ body: '其他人也能参与单条来源讨论。' }) })).status, 202);
  await fetch(`${worker.base}/test/hide-standalone`);
  assert.equal((await fetch(rawUrl)).status, 404);
  assert.equal((await fetch(`${worker.base}/api/discussions/${rawPending.id}/replies`, { method: 'POST', headers, body: JSON.stringify({ body: '来源撤回后不能继续发言。' }) })).status, 404);
  assert.equal((await fetch(`${worker.base}/api/public/discussions`).then(r => r.json())).total, 1);

  await fetch(`${worker.base}/test/hide-question`);
  const hidden = await fetch(`${worker.base}/api/public/discussions`).then(r => r.json());
  assert.equal(hidden.total, 0);
  assert.deepEqual(hidden.items, []);

  await fetch(`${worker.base}/test/hide-answer`);
  assert.equal((await fetch(`${worker.base}/api/public/discussions?id=${pending.id}`)).status, 404);
});

test("discussion writes enforce login, same-origin and public-answer checks", async () => {
  await resetDb();
  const url = `${worker.base}/api/discussions`;
  const body = JSON.stringify({ answerId, body: "一个有效的讨论内容。" });
  assert.equal((await fetch(url, { method: "POST", headers: { "content-type": "application/json", origin: worker.base }, body })).status, 401);
  assert.equal((await fetch(url, { method: "POST", headers: { "content-type": "application/json", cookie: `qb_user=${token}`, origin: "https://evil.example" }, body })).status, 403);
  assert.equal((await fetch(url, { method: "POST", headers: { "content-type": "application/json", cookie: `qb_user=${token}`, origin: worker.base }, body })).status, 401);
});

test("only admins withdraw approved community posts, retaining rows and hiding a withdrawn root", async () => {
  const threadId = '11111111-1111-4111-8111-111111111111';
  const rootId = '22222222-2222-4222-8222-222222222222';
  const replyId = '33333333-3333-4333-8333-333333333333';
  const pendingId = '44444444-4444-4444-8444-444444444444';
  await resetDb([
    `INSERT INTO users(id,email,created_at,status) VALUES ('user-1','reader@example.test','${now}','active')`,
    `INSERT INTO user_sessions(token_hash,user_id,created_at,expires_at,last_seen_at) VALUES ('${hash(token)}','user-1','${now}','2099-01-01T00:00:00.000Z','${now}')`,
    `INSERT INTO admin_sessions(token_hash,expires_at) VALUES ('${hash(adminToken)}','2099-01-01T00:00:00.000Z')`,
    `INSERT INTO public_messages(id,t,role,speaker,text) VALUES ('${questionId}','${now}','user','群友1','公开讨论来源'), ('${answerId}','${now}','bot','bot','公开回答')`,
    `INSERT INTO public_turns(question_id,answer_id,linked_by) VALUES ('${questionId}','${answerId}','recorded')`,
    `INSERT INTO public_discussions(id,source_id,created_by,created_at) VALUES ('${threadId}','${answerId}','user-1','${now}')`,
    `INSERT INTO discussion_posts(id,discussion_id,parent_id,user_id,body,status,created_at) VALUES
      ('${rootId}','${threadId}',NULL,'user-1','公开主帖','approved','${now}'),
      ('${replyId}','${threadId}','${rootId}','user-1','公开回复','approved','${now}'),
      ('${pendingId}','${threadId}','${rootId}','user-1','待审核回复','pending','${now}')`,
  ]);
  const adminHeaders = { 'content-type': 'application/json', cookie: `qb_dash=${adminToken}`, origin: worker.base };
  const withdraw = (id, headers = adminHeaders) => fetch(`${worker.base}/api/public-review`, {
    method: 'POST', headers, body: JSON.stringify({ kind: 'discussion_post', id, action: 'withdraw' }),
  });
  assert.equal((await withdraw(replyId, { ...adminHeaders, cookie: '' })).status, 401, 'anonymous readers cannot withdraw posts');
  assert.equal((await withdraw(replyId, { ...adminHeaders, cookie: `qb_user=${token}` })).status, 401, 'the post author has no admin authority');
  assert.equal((await withdraw(replyId, { ...adminHeaders, origin: 'https://evil.example' })).status, 403);
  assert.equal((await withdraw('55555555-5555-4555-8555-555555555555')).status, 404);
  assert.equal((await withdraw(pendingId)).status, 409, 'pending content stays in the review flow');
  assert.equal((await fetch(`${worker.base}/api/public-review`, { method: 'POST', headers: adminHeaders,
    body: JSON.stringify({ kind: 'discussion_post', id: replyId, action: 'withdraw', approved: true }),
  })).status, 400, 'conflicting action fields are rejected');

  const concurrent = await Promise.all([withdraw(replyId), withdraw(replyId)]);
  assert.deepEqual(concurrent.map(r => r.status).sort(), [200, 409], 'a concurrent/repeated withdrawal has one winner');
  const replyHidden = await fetch(`${worker.base}/api/public/discussions?id=${threadId}`).then(r => r.json());
  assert.equal(replyHidden.posts.length, 1);
  assert.equal(replyHidden.posts[0].id, rootId);
  const listed = await fetch(`${worker.base}/api/public/discussions`).then(r => r.json());
  assert.equal(listed.total, 1);
  assert.equal(listed.items[0].replyCount, 0);
  assert.equal((await withdraw(replyId)).status, 409);
  let state = await fetch(`${worker.base}/test/state`).then(r => r.json());
  assert.equal(state.audits.length, 1, 'failed repeats write no extra audit');
  assert.equal(state.posts.find(p => p.id === replyId).body, '公开回复', 'withdrawal retains the original text');
  assert.equal(state.posts.find(p => p.id === pendingId).status, 'pending');

  assert.equal((await withdraw(rootId)).status, 200);
  assert.equal((await fetch(`${worker.base}/api/public/discussions?id=${threadId}`)).status, 404, 'a hidden root hides the complete thread');
  assert.equal((await fetch(`${worker.base}/api/public/discussions`).then(r => r.json())).total, 0);
  assert.equal((await fetch(`${worker.base}/api/public/discussions?sourceId=${answerId}`).then(r => r.json())).total, 0);
  assert.equal((await fetch(`${worker.base}/api/discussions/${threadId}/replies`, { method: 'POST',
    headers: { ...adminHeaders, cookie: `qb_user=${token}` }, body: JSON.stringify({ body: '下线后继续回复' }),
  })).status, 404, 'a withdrawn thread accepts no new reply');
  assert.equal((await withdraw(rootId)).status, 409);
  state = await fetch(`${worker.base}/test/state`).then(r => r.json());
  assert.equal(state.posts.length, 3, 'all posts are retained');
  assert.equal(state.posts.find(p => p.id === rootId).status, 'rejected');
  assert.deepEqual(state.audits, [
    { action: 'unapprove', unit_id: `discussion_post:${replyId}` },
    { action: 'unapprove', unit_id: `discussion_post:${rootId}` },
  ]);
});
