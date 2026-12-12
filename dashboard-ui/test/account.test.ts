/** Offline tests for login, account and the signed-in workspace (#225, #226). */
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseRoute, publicNav, navLabelFor } from '../src/public/route.ts'
import { Window } from 'happy-dom'
import { accountFromMe, featureOn, accountState, clearAddressToken, emailCheckAfterBlur, emailFieldError, normalizeCode, retryText, safeNext, shownEmailError, looksLikeEmail, linkToken, withoutToken } from '../src/public/account.ts'
import { navFor } from '../src/site-nav.ts'

test('route: login, account and workspace pages', () => {
  assert.deepEqual(parseRoute('/login', '?next=%2Fpicks'), { page: 'login', id: '' })
  assert.deepEqual(parseRoute('/account', ''), { page: 'account', id: '' })
  assert.deepEqual(parseRoute('/home', ''), { page: 'workspace', id: '' })
  assert.equal(navLabelFor('workspace'), '工作台')
})

test('nav: the workspace leads for everyone; reports are not a main destination', () => {
  assert.deepEqual(publicNav().map(l => l.label), ['工作台', '知识库', '关于'])
  assert.ok(!publicNav().some(l => l.label.includes('报')))
  for (const link of navFor(true)) assert.notEqual(parseRoute(link.href, '').page, 'notfound', link.href)
})

test('account: the /api/auth/me answer decides what the header shows', () => {
  assert.equal(accountState({ status: 200 }), 'in')
  assert.equal(accountState({ status: 200, loggedIn: false }), 'out', 'a guest 200 is signed out, not an error')
  assert.equal(accountState({ status: 401 }), 'out')
  assert.equal(accountState({ status: 404 }), 'off', 'accounts switched off on the origin')
  assert.equal(accountState({ status: 500 }), 'unknown')
  assert.equal(accountState(undefined), 'unknown')
})

test('account: a guest /api/auth/me is signed out, whether the answer is 200 or an older 401', () => {
  assert.deepEqual(accountFromMe(200, { loggedIn: false }), { state: 'out' })
  assert.deepEqual(accountFromMe(401, { loggedIn: false }), { state: 'out' })
  assert.deepEqual(accountFromMe(401, undefined), { state: 'out' })
  assert.deepEqual(accountFromMe(404, { error: 'not found' }), { state: 'off' })
  assert.deepEqual(accountFromMe(500, { error: 'no' }), { state: 'unknown' })
  assert.deepEqual(accountFromMe(200, { loggedIn: true, tier: 'email', email: 'r***@example.org', id: 'abc', isAdmin: false }), { state: 'in', me: { loggedIn: true, tier: 'email', email: 'r***@example.org', id: 'abc' } })
  assert.equal(accountFromMe(200, { loggedIn: true, tier: 'member', email: 'a***@example.org', isAdmin: true }).me?.isAdmin, true)
  assert.equal(accountFromMe(200, { loggedIn: true }).state, 'unknown', 'a 200 without a tier is not a signed-in account')
})

test('account: only same-site paths are followed after login', () => {
  assert.equal(safeNext('/picks?type=method'), '/picks?type=method')
  assert.equal(safeNext('/entries?id=e1#x'), '/entries?id=e1#x')
  for (const bad of [null, '', 'https://evil.example/', '//evil.example', '/\\evil.example', 'javascript:alert(1)', '/login', '/login?next=/x', '/admin', 'picks'])
    assert.equal(safeNext(bad), '/', String(bad))
})

test('account: login returns to the page it started from; the workspace is /', () => {
  for (const home of ['/', '/#join', '/c/t1']) assert.equal(safeNext(home), home, home)
  assert.equal(safeNext('/?view=qa&id=c1'), '/?view=qa&id=c1')
})

test('account: email field errors are empty or bad format, and only those', () => {
  assert.equal(emailFieldError(''), '请输入邮箱')
  assert.equal(emailFieldError('   '), '请输入邮箱')
  assert.equal(emailFieldError('a@'), '邮箱格式不正确')
  assert.equal(emailFieldError('not-an-email'), '邮箱格式不正确')
  assert.equal(emailFieldError('a@b.co'), '')
  assert.equal(emailFieldError(' reader@example.org '), '')
})

test('account: the login email error waits for blur or submit (#545)', () => {
  assert.equal(shownEmailError('pristine', ''), '')
  assert.equal(shownEmailError('pristine', 'not-an-email'), '')
  assert.equal(emailCheckAfterBlur('pristine', false), 'pristine', 'autofocus blur is not the reader leaving the field')
  assert.equal(shownEmailError(emailCheckAfterBlur('pristine', false), ''), '')
  assert.equal(shownEmailError(emailCheckAfterBlur('pristine', true), ''), '请输入邮箱')
  assert.equal(shownEmailError('blur', 'not-an-email'), '邮箱格式不正确')
  assert.equal(shownEmailError('submit', ''), '请输入邮箱')
  assert.equal(shownEmailError('submit', 'a@b.co'), '')
  assert.equal(emailCheckAfterBlur('submit', true), 'submit')
})

test('account: code input, email check and resend wait', () => {
  assert.equal(normalizeCode(' 12 34-56 '), '123456')
  assert.equal(normalizeCode('1234567'), '123456')
  assert.equal(normalizeCode('１２３'), '123', 'full-width digits from Chinese keyboards')
  assert.ok(looksLikeEmail('a@b.co'))
  for (const bad of ['', 'a@', '@b.co', 'a b@c.d', 'a@b']) assert.ok(!looksLikeEmail(bad), bad)
  assert.equal(retryText(45), '45 秒后可以重新发送')
  assert.equal(retryText(60), '60 秒后可以重新发送')
  assert.equal(retryText(61), '2 分钟后可以重新发送')
  assert.equal(retryText(0), '')
})

test('bind QQ: route, code display and expiry', async () => {
  const { formatBindCode, expiryText } = await import('../src/public/account.ts')
  assert.deepEqual(parseRoute('/account/bind', ''), { page: 'bind', id: '' })
  assert.equal(formatBindCode('K7Q4M29X'), 'K7Q4-M29X')
  assert.equal(formatBindCode('SABCD2345'), 'S-ABCD-2345')
  assert.equal(formatBindCode('sabcd2345'), 'S-ABCD-2345')
  assert.equal(formatBindCode('abc'), 'ABC')
  const now = Date.parse('2026-10-03T10:00:00Z')
  assert.equal(expiryText('2026-10-03T10:09:30Z', now), '9 分钟 30 秒内有效')
  assert.equal(expiryText('2026-10-03T10:00:45Z', now), '45 秒内有效')
  assert.equal(expiryText('2026-10-03T09:59:00Z', now), '已过期')
})

test('bind QQ (#290): a quiet minute after the code is shown asks to check it; a received code never does', async () => {
  const { bindProgress } = await import('../src/public/account.ts')
  const issued = Date.parse('2026-10-03T10:00:00Z')
  assert.equal(bindProgress(issued, issued + 59_000, false), 'waiting')
  assert.equal(bindProgress(issued, issued + 60_000, false), 'quiet')
  assert.equal(bindProgress(issued, issued + 30_000, true), 'received')
  assert.equal(bindProgress(issued, issued + 5 * 60_000, true), 'received', 'waiting for 确认 is not the wrong-code case')
})

test('magic link (#260): the token comes from /login?token=, and leaves the address bar', () => {
  const token = 'Ab3_-'.repeat(9)
  assert.equal(linkToken(`?token=${token}`), token)
  assert.equal(linkToken(`?next=%2Fhome&token=${token}`), token)
  for (const bad of ['', '?token=', '?token=short', `?token=${token}%3Cscript%3E`, `?token=${'a'.repeat(300)}`]) assert.equal(linkToken(bad), '', bad)
  assert.equal(withoutToken('/login', `?next=%2Fentries&token=${token}`), '/login?next=%2Fentries')
  assert.equal(withoutToken('/login', `?token=${token}`), '/login')
})

test('magic link (#342): the token rides in the fragment, which never reaches the edge logs', () => {
  const token = 'Ab3_-'.repeat(9)
  assert.equal(linkToken('', `#token=${token}`), token)
  assert.equal(linkToken('?next=%2Fhome', `#token=${token}`), token)
  assert.equal(linkToken(`?token=${'b'.repeat(40)}`, `#token=${token}`), token, 'the fragment wins over an old query link')
  for (const bad of ['#token=', '#token=short', `#token=${token}%3Cscript%3E`, '#other=1']) assert.equal(linkToken('', bad), '', bad)
  assert.equal(withoutToken('/login', '?next=%2Fentries', `#token=${token}`), '/login?next=%2Fentries')
  assert.equal(withoutToken('/login', `?token=${token}`, `#token=${token}`), '/login')
  assert.equal(withoutToken('/login', '', '#section'), '/login#section', 'an unrelated fragment stays')
})

test('magic link (#474): reading the token removes it from the address bar', () => {
  const token = 'Ab3_-'.repeat(9)
  const replace = (win: Window, href: string) => win.history.replaceState(win.history.state, '', href)
  for (const start of [`/login#token=${token}`, `/login?token=${token}`, `/login?next=%2Fhome&token=${token}#token=${token}`]) {
    const win = new Window({ url: `https://site.example${start}` })
    assert.equal(clearAddressToken(win.location, href => replace(win, href)), token, start)
    assert.equal(win.location.pathname, '/login', start)
    assert.doesNotMatch(`${win.location.search}${win.location.hash}${win.location.href}`, /token/i, start)
  }
  const kept = new Window({ url: `https://site.example/login?next=%2Fentries&token=${token}#section` })
  clearAddressToken(kept.location, href => replace(kept, href))
  assert.equal(kept.location.pathname + kept.location.search + kept.location.hash, '/login?next=%2Fentries#section')
  const unrelated = new Window({ url: 'https://site.example/about#privacy' })
  assert.equal(clearAddressToken(unrelated.location, href => replace(unrelated, href)), '')
  assert.equal(unrelated.location.hash, '#privacy', 'a page without a token is left alone')
})

test('binding records (#225): every event type has a label; unknown ones stay neutral', async () => {
  const { bindingEventLabel } = await import('../src/public/account.ts')
  assert.equal(bindingEventLabel('bound'), '绑定了 QQ')
  assert.equal(bindingEventLabel('unbound'), '解除了绑定')
  assert.match(bindingEventLabel('membership_lost'), /不在群里/)
  assert.equal(bindingEventLabel('deleted'), '账号变更')
})

test('account: features from /api/auth/me decide which endpoints the pages call (#1317)', () => {
  const me = (features?: unknown) => accountFromMe(200, { loggedIn: true, tier: 'email', email: 'r***@example.org', ...(features ? { features } : {}) }).me
  assert.deepEqual(me({ profile: false, mcpKeys: false, mcpClients: true, extra: 1, bad: 'x' })?.features, { profile: false, mcpKeys: false, mcpClients: true })
  assert.equal(me()?.features, undefined, 'the origin sends none')
  assert.equal(featureOn(me({ profile: false }), 'profile'), false)
  assert.equal(featureOn(me({ profile: false }), 'mcpKeys'), true, 'a flag that is not sent is unknown: ask as before')
  assert.equal(featureOn(me(), 'profile'), true, 'no features at all: ask as before')
  assert.equal(featureOn(me({ profile: true }), 'profile'), true)
  assert.equal(featureOn(undefined, 'profile'), false, 'not signed in, or not known yet: no request')
})
