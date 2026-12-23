/** Offline tests for the 问夹夹 conversation rules (#227). The stream itself is covered by agui-native.test.ts. */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { BUSY_NOTICE, QUOTA_NOTICE, REPEAT_WINDOW_MS, nextAction, rateLimitText, retryAfterSeconds, sameQuestionAgain, sendBlocked, stopOnLeave, stopServerTurn, agentOffersRetry, agentStatus, answerRetryOffered, canDelete, hideBindCode, deletedOpen, deletePath, hasReadMark, isQuota, originLabel, qqPrivateOff, QQ_OFF_SUBTITLE, readOnlyThread, threadSubtitle, OUTPUTTING, quotaHeldOnSend, quotaNote, refusal, SEARCHING, shownQuota, suggestions, THINKING, TIMED_OUT, waitLabel, type AgentContext, type RecentQuestion } from '../src/public/agent.ts'
import { sameOriginPath } from '../src/public/links.ts'

test('panel: starters follow the page; the quota line follows the viewer', () => {
  assert.equal(suggestions(null).length, 3)
  // #1194: the default starter matches the recent-Q&A capability and never promises chat history.
  const recent = suggestions(null).find(x => /最近/.test(x.label))
  assert.equal(recent?.label, '最近大家在问什么')
  assert.match(recent!.prompt, /最近大家在问什么/)
  assert.ok(!suggestions(null).some(x => /群里在(聊|讨论)什么/.test(x.label + x.prompt)))
  for (const x of suggestions(null).filter(y => y.label !== recent?.label)) assert.doesNotMatch(`${x.label} ${x.prompt}`, /最近|群聊|群里在|群里关于|讨论/)
  assert.match(suggestions({ kind: 'entry', id: 'e', title: 'repo harness' })[0].prompt, /《repo harness》/)
  assert.equal(suggestions({ kind: 'entry', id: 'e', title: 'repo harness' })[0].label, '展开讲讲')
  assert.match(suggestions({ kind: 'topic', id: 't', title: 'Agent 工程' })[0].prompt, /「Agent 工程」/)
  assert.equal(quotaNote({ tier: 'guest', limit: 1, remaining: 1 }), '访客可以先免费问 1 次 · 只查公开内容')
  assert.equal(quotaNote({ tier: 'guest', limit: 1, remaining: 0 }), '登录后每天都能问 · 只查公开内容')
  assert.equal(quotaNote({ tier: 'account', limit: 20, remaining: 18 }), '今天还能问 18 次 · 只查公开内容')
  const account = { tier: 'account' as const, limit: 20, remaining: 18 }
  const held = quotaHeldOnSend(account)
  assert.equal(held, 17)
  assert.equal(quotaNote(shownQuota(account, held)), '今天还能问 17 次 · 只查公开内容')
  assert.equal(quotaNote(shownQuota(account, null)), '今天还能问 18 次 · 只查公开内容')
  assert.deepEqual(shownQuota({ ...account, remaining: 17 }, 17), { ...account, remaining: 17 })
  assert.equal(quotaHeldOnSend({ tier: 'account', limit: 20, remaining: 0 }), null)
  assert.equal(quotaHeldOnSend({ tier: 'guest', limit: 1, remaining: 1 }), 0)
  assert.equal(quotaNote(shownQuota({ tier: 'guest', limit: 1, remaining: 1 }, 0)), '登录后每天都能问 · 只查公开内容')
  assert.equal(OUTPUTTING, '输出中')
  assert.equal(THINKING, '夹夹正在思考…')
  assert.equal(SEARCHING, '正在查资料')
  assert.equal(waitLabel('thinking', 0), THINKING)
  assert.equal(waitLabel('thinking', 999), THINKING)
  assert.equal(waitLabel('thinking', 1000), '夹夹正在思考… 1 秒')
  assert.equal(waitLabel('thinking', 12_400), '夹夹正在思考… 12 秒')
  assert.equal(waitLabel('search', 12_400), SEARCHING, 'a lookup does not show the tool name or the thinking text')
  assert.ok(isQuota({ tier: 'account', limit: 20, remaining: 0 }) && !isQuota({ tier: 'x', limit: 1, remaining: 1 }) && !isQuota(null))
  const panel = fs.readFileSync(new URL('../src/public/AgentPanel.tsx', import.meta.url), 'utf8')
  const chat = fs.readFileSync(new URL('../src/public/use-agent.ts', import.meta.url), 'utf8')
  assert.match(panel, /\{OUTPUTTING\}/)
  assert.match(panel, /waitLabel/)
  assert.match(panel, /TIMED_OUT/)
  assert.doesNotMatch(panel, /正在翻知识库/)
  assert.doesNotMatch(panel, /thinking_delta|toolName/)
  const hold = chat.indexOf('quotaHeldOnSend')
  const stream = chat.indexOf('runAgent(')
  assert.ok(hold > 0 && hold < stream, 'the remaining count drops when the question is sent')
  assert.match(chat, /shownQuota/)
  const refused = chat.slice(chat.indexOf("out.status === 'refused'"))
  assert.match(refused, /setHeldRemaining\(null\)/)
})

test('links: answers link to this site in place, everything else stays external or plain', () => {
  const origin = 'https://site.example'
  assert.equal(sameOriginPath('https://site.example/entries?id=e1#top', origin), '/entries?id=e1#top')
  assert.equal(sameOriginPath('/entries?id=e1', origin), '/entries?id=e1')
  for (const other of ['https://other.example/entries', '//other.example/x', 'javascript:alert(1)', 'mailto:a@b.c', '']) assert.equal(sameOriginPath(other, origin), null, other)
})



const recent = (over: Partial<RecentQuestion> = {}): RecentQuestion => ({ text: '同样的问题', at: 1_000, accountKey: 'acct-a', answerId: 'a1', ...over })

test('same question within a minute prompts; a different question, a later minute, or another account does not (#1709)', () => {
  const now = recent().at + REPEAT_WINDOW_MS
  assert.equal(sameQuestionAgain(recent(), '同样的问题', 'acct-a', now)?.answerId, 'a1')
  assert.equal(sameQuestionAgain(recent(), '  同样的问题  ', 'acct-a', now)?.answerId, 'a1', 'the text that would be sent')
  assert.equal(sameQuestionAgain(recent(), '同样的问题', 'acct-a', recent().at + REPEAT_WINDOW_MS + 1), null, 'past one minute')
  assert.equal(sameQuestionAgain(recent(), '另一句', 'acct-a', now), null)
  assert.equal(sameQuestionAgain(recent(), '同样的问题', 'acct-b', now), null, 'another account')
  assert.equal(sameQuestionAgain(recent(), '同样的问题', '', now), null, 'a visitor has no account')
  assert.equal(sameQuestionAgain(null, '同样的问题', 'acct-a', now), null)
  assert.equal(sameQuestionAgain(recent({ text: '同样的问题' }), '同样的问题呀', 'acct-a', now), null)
})

test('deleting web conversations (#225): never the QQ thread; the open thread resets the panel', () => {
  assert.equal(canDelete('qq'), false, 'the QQ private chat is QQ memory')
  assert.equal(canDelete('AbCdEfGhIjKlMnOp'), true)
  assert.equal(deletePath('AbCd_EfGh-IjKlMn'), '/api/agent/threads/AbCd_EfGh-IjKlMn/delete')
  assert.equal(deletePath('a/b'), '/api/agent/threads/a%2Fb/delete')
  assert.equal(deletePath(), '/api/agent/threads/delete-all')
  assert.equal(deletedOpen('t1', 't1'), true)
  assert.equal(deletedOpen('t1', 't2'), false)
  assert.equal(deletedOpen('t1'), true, 'delete all takes the open web thread too')
  assert.equal(deletedOpen('qq'), false, 'but never the QQ thread')
  assert.equal(deletedOpen(null), false)
})

test('read marks (#1004): opening a web thread marks it read, the QQ thread has no read mark', () => {
  assert.equal(hasReadMark('qq'), false)
  assert.equal(hasReadMark('AbCdEfGhIjKlMnOp'), true)
})

test('agent status (#350): a temporary shutdown or any other quota failure keeps the entry and offers retry', () => {
  const quota = { tier: 'account', limit: 20, remaining: 20 }
  assert.equal(agentStatus({}), 'loading')
  assert.equal(agentOffersRetry('loading'), false, 'the entry stays hidden until the first answer')
  assert.equal(agentStatus({ data: quota }), 'on')
  assert.equal(agentOffersRetry('on'), false)
  for (const error of [{ kind: 'http', status: 404 }, { kind: 'http', status: 502 }, { kind: 'http', status: 401 }, { kind: 'network', status: 0 }, { kind: 'format', status: 200 }] as const) {
    assert.equal(agentStatus({ error }), 'error', JSON.stringify(error))
    assert.equal(agentOffersRetry('error'), true, JSON.stringify(error))
  }
  assert.equal(agentStatus({ data: quota, error: { kind: 'network', status: 0 } }), 'on', 'a failed refresh keeps the last good answer')
})

test('retry (#821): a cut-off answer offers 重新问一次, except to a visitor whose free question is used up', () => {
  assert.equal(answerRetryOffered({ last: true, first: false, busy: false, login: false }), true)
  assert.equal(answerRetryOffered({ last: true, first: false, busy: false, login: true }), false, 'the visitor gets the login card instead')
  assert.equal(answerRetryOffered({ last: true, first: false, busy: true, login: false }), false)
  assert.equal(answerRetryOffered({ last: false, first: false, busy: false, login: false }), false)
  assert.equal(answerRetryOffered({ last: true, first: true, busy: false, login: false }), false, 'nothing to ask again before the first question')
  const panel = fs.readFileSync(new URL('../src/public/AgentPanel.tsx', import.meta.url), 'utf8')
  assert.match(panel, /canRetry=\{answerRetryOffered\(\{[^}]*\blogin \}\)\}/, 'the side panel passes its login state')
})

test('#901: with qqPrivateOff on the quota the QQ thread is read-only; without it nothing changes', () => {
  assert.ok(isQuota({ tier: 'account', limit: 20, remaining: 3, qqPrivateOff: true }))
  assert.equal(qqPrivateOff({ tier: 'account', limit: 20, remaining: 3, qqPrivateOff: true }), true)
  for (const q of [null, undefined, { tier: 'account' as const, limit: 20, remaining: 3 }, { tier: 'account' as const, limit: 20, remaining: 3, qqPrivateOff: false }]) assert.equal(qqPrivateOff(q), false)
  assert.equal(readOnlyThread('qq', true), true)
  assert.equal(readOnlyThread('qq', false), false, 'flag missing or false: the QQ thread still takes questions')
  assert.equal(readOnlyThread('AbCdEfGhIjKlMnOp', true), false, 'web threads are not affected')
  assert.equal(readOnlyThread(null, true), false)
  assert.equal(QQ_OFF_SUBTITLE, 'QQ 私聊（已停用）· 只能查看')
  assert.equal(threadSubtitle('qq', 'QQ 私聊', true), QQ_OFF_SUBTITLE)
  assert.equal(threadSubtitle('qq', 'QQ 私聊', false), 'QQ 私聊')
  assert.equal(threadSubtitle('t1', '评测集多大', true), '评测集多大')
  assert.equal(threadSubtitle(null, '', true), '只查群里公开的内容，回答带出处')
})

test('#1331: busy copy, the stop call, the leave beacon, and what a question typed mid-answer does', async () => {
  assert.equal(BUSY_NOTICE, '夹夹还在回答上一句，可以点停止后马上问')
  assert.equal(nextAction(false, false, 'replace'), 'send')
  assert.equal(nextAction(false, true, 'queue'), 'send', 'nothing is running: ask now')
  assert.equal(nextAction(true, false, 'replace'), 'replace', 'default: stop the running one, answer this')
  assert.equal(nextAction(true, true, 'replace'), 'replace')
  assert.equal(nextAction(true, false, 'queue'), 'queue')
  assert.equal(nextAction(true, true, 'queue'), 'queue-full', 'at most one waits')
  const TURN = '0b9c8e6e-1f4a-4c53-9d2e-7a1b3c5d7e9f'
  const seen: { url: string; method?: string; keepalive?: boolean; credentials?: string; body?: unknown }[] = []
  const ok = (async (url: string, init: RequestInit) => { seen.push({ url, method: init.method, keepalive: init.keepalive, credentials: init.credentials, body: init.body }); return new Response('{"ok":true}') }) as unknown as typeof fetch
  assert.equal(await stopServerTurn(TURN, ok), true)
  assert.deepEqual(seen, [{ url: '/api/agent/stop', method: 'POST', keepalive: true, credentials: 'same-origin', body: JSON.stringify({ turnId: TURN }) }], 'the stop names this turn')
  assert.equal(await stopServerTurn(null, ok), true)
  assert.equal(seen[1].body, '{}', 'without an id (busy notice after a refresh) the body carries none; the server only accepts that from an account')
  assert.equal(await stopServerTurn(TURN, (async () => { throw new Error('offline') }) as unknown as typeof fetch), false, 'never throws')
  assert.equal(await stopServerTurn(TURN, (async () => new Response('', { status: 503 })) as unknown as typeof fetch), false)
  const beacons: string[] = []
  assert.equal(stopOnLeave(TURN, (url: string) => { beacons.push(url); return true }), true)
  assert.deepEqual(beacons, ['/api/agent/stop'])
  assert.equal(stopOnLeave(TURN, undefined), false)
})

test('fixed answers get no feedback row and no reserved space, and the bind code is masked before it is stored', () => {
  const panel = fs.readFileSync(new URL('../src/public/AgentPanel.tsx', import.meta.url), 'utf8')
  assert.match(panel, /m\.state === 'done' && m\.text && !m\.fixed && <AnswerFeedback/)
  assert.match(panel, /const reserve = latest && m\.state === 'done' && !!m\.text && !m\.fixed/)
  const chat = fs.readFileSync(new URL('../src/public/use-agent.ts', import.meta.url), 'utf8')
  assert.match(chat, /if \(out\.fixed\) update\(question\.id, \{ text: hideBindCode\(text\) \}\)/)
  for (const raw of ['K7MQ4XW9', 'k7mq-4xw9', '绑定 K7MQ4XW9', 'SK7MQ-4XW9']) {
    const shown = hideBindCode(raw)
    assert.match(shown, /\[绑定码已隐藏\]/)
    assert.doesNotMatch(shown.toUpperCase(), /K7MQ|4XW9/)
  }
  assert.equal(hideBindCode('绑定qq'), '绑定qq')
  assert.equal(hideBindCode('怎么绑定 QQ'), '怎么绑定 QQ')
})
