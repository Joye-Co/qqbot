/** The login entry (#475): it returns to the page the visitor was on, including the workspace. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { loginHrefFor } from '../src/public/guest-login.ts'

test('the login entry returns to the current page and stays on /login', () => {
  assert.equal(loginHrefFor('/', ''), '/login?next=%2F')
  assert.equal(loginHrefFor('/entries', '?id=e1'), '/login?next=%2Fentries%3Fid%3De1')
  assert.equal(loginHrefFor('/c/t1', ''), '/login?next=%2Fc%2Ft1')
})
