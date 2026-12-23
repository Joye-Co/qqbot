/** Authorized MCP clients (#1297): the list's shape, the revoke path, and that the login page hands the consent page to the Worker. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { grantedAt, mcpClients, revokePath } from '../src/public/mcp-clients.ts'
import { isServerPath, safeNext } from '../src/public/account.ts'

test('the list keeps well-formed rows only and carries no other field', () => {
  const good = { id: 'jjg_abc-1', name: '合成客户端', createdAt: '2026-10-29T01:00:00.000Z' }
  assert.deepEqual(mcpClients({ items: [{ ...good, token: 'jjo_x', redirect: 'https://x' }, { id: 'bad id', name: 'x', createdAt: good.createdAt }, { ...good, createdAt: 'nope' }, null, { ...good, id: 3 }] }), [good])
  assert.deepEqual(mcpClients({ items: [] }), [])
  for (const bad of [null, {}, { items: 'x' }, []]) assert.equal(mcpClients(bad), null)
})

test('the callback host is carried when present and capped; a missing host stays absent', () => {
  const row = { id: 'jjg_abc-1', name: 'Cursor', createdAt: '2026-10-29T01:00:00.000Z' }
  assert.deepEqual(mcpClients({ items: [{ ...row, host: 'cursor.example' }] }), [{ ...row, host: 'cursor.example' }])
  assert.deepEqual(mcpClients({ items: [{ ...row, host: '' }, { ...row, id: 'jjg_2', host: 3 }] }), [row, { ...row, id: 'jjg_2' }])
  assert.equal(mcpClients({ items: [{ ...row, host: 'a'.repeat(300) }] })![0].host!.length, 120)
})

test('the grant time is Beijing time and says so (#1528)', () => {
  // 03:44 UTC is 11:44 in Asia/Shanghai. The page must not show the UTC clock unlabeled.
  assert.equal(grantedAt('2026-11-02T03:44:00.000Z'), '11-02 11:44（北京时间）')
  assert.equal(grantedAt('2026-11-02T16:00:00.000Z'), '11-03 00:00（北京时间）', 'past 16:00 UTC is the next Beijing day')
})

test('revoke goes to the account route with the id encoded', () => {
  assert.equal(revokePath('jjg_a-b'), '/api/account/mcp-clients/jjg_a-b')
  assert.equal(revokePath('../x'), '/api/account/mcp-clients/..%2Fx')
})

test('after login the consent page is a full page load; every other next stays in the app', () => {
  const next = '/oauth/authorize?client_id=jjc_x&state=s'
  assert.equal(safeNext(next), next, 'the login page keeps it as next')
  assert.equal(isServerPath(next), true)
  for (const other of ['/home', '/account', '/oauth/token', '/oauth/authorizeX?a=1']) assert.equal(isServerPath(other), false, other)
  assert.equal(safeNext('//evil.example/oauth/authorize?a=1'), '/', 'still no protocol-relative next')
})
