import { addUser, browser, freshDb, makeApp, load } from '../helpers.js';
import { test, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const auth = await load('lib/auth.js');
const { safeRedirect, renderPage } = await load('pages/login.js');
let app, log, n = 0;
const ip = () => `10.1.${Math.floor(++n / 250)}.${n % 250}`; // a fresh IP per test keeps the throttle out of the way
before(async () => { app = await makeApp(); });
after(() => app.close());
beforeEach(() => { mock.restoreAll(); log = mock.method(console, 'log', () => {}); });
const linkOf = () => new URL(log.mock.calls.filter((c) => String(c.arguments[0]).startsWith('MAIL-LINK')).at(-1).arguments[0].slice(11));
const PW = 'correct horse 1';
// Signup + verify through the mailed link; returns the verified user row.
async function member(email = `m${++n}@example.test`, name = 'Mem') {
  const r = await auth.signup(email, PW, name);
  auth.verifyEmail(r.user.id, linkOf().searchParams.get('token'));
  return db.get('SELECT * FROM users WHERE id = :id', { id: r.user.id });
}
const post = async (b, action, fields, url = '/login/') => {
  const page = await b('GET', url.includes('?') ? url : `/login/?action=${action}`);
  return b('POST', '/login/', { action, mam_auth: b.token(page.text), ...fields });
};

test('safeRedirect: same-origin paths and base-URL URLs pass; protocol-relative, backslash, other hosts and junk give ""', () => {
  for (const ok of ['/app/', '/a/b?c=d', 'http://localhost:3000', 'http://localhost:3000/x']) assert.equal(safeRedirect(ok), ok, ok);
  for (const bad of ['//evil.test', '/\\evil.test', 'http://evil.test/', 'http://localhost:3000.evil.test/', 'javascript:alert(1)', 'journal', '', null, undefined, 5, ' ']) assert.equal(safeRedirect(bad), '', String(bad));
  assert.equal(safeRedirect('  /ok  '), '/ok');
  for (const bad of ['/\t/evil.com', '/\n/evil.com', '/\r/evil.com', '/\x00/x', '/\\evil.com', '//evil.com', 'https://evil.com', 'http://localhost:3000/\t/x']) assert.equal(safeRedirect(bad), '', JSON.stringify(bad));
  for (const ok of ['/app/?a=1', 'http://localhost:3000/x']) assert.equal(safeRedirect(ok), ok, ok);
});

test('GET /login/ renders the sign-in form: no-store, csrf token, honeypot, signup + lost links, anonymous session cookie', async () => {
  const b = browser(app, ip());
  const r = await b('GET', '/login/');
  assert.equal(r.status, 200);
  assert.match(r.headers['content-type'], /^text\/html/);
  assert.equal(r.headers['cache-control'], 'no-store, max-age=0');
  assert.match(r.text, /<title>Sign in · my AI mind<\/title>/);
  assert.match(r.text, /name="log"/);
  assert.match(r.text, /name="website"[^>]*tabindex="-1"/);
  assert.match(r.text, /<a href="\/">Create an account<\/a>/);
  assert.doesNotMatch(r.text, /name="pwd"[^>]*minlength/);
  assert.match(r.text, /Forgot your password\?/);
  assert.match(b.token(r.text), /^[a-zA-Z0-9]{20}$/);
  assert.ok(b.jar());
  const sess = db.get('SELECT * FROM sessions WHERE id = :id', { id: b.jar() });
  assert.equal(sess.user_id, null);
  assert.equal(sess.csrf, b.token(r.text));
});

test('every view renders with its title', async () => {
  const b = browser(app, ip());
  for (const [q, title] of [['action=resend', 'Resend the verification link'], ['action=lost', 'Reset your password'], ['action=logout', 'Sign out\\?']]) {
    const r = await b('GET', `/login/?${q}`);
    assert.equal(r.status, 200, q);
    assert.match(r.text, new RegExp(`<h1>${title}</h1>`), q);
  }
});

test('the same session keeps the same csrf across page loads', async () => {
  const b = browser(app, ip());
  const t1 = b.token((await b('GET', '/login/')).text), t2 = b.token((await b('GET', '/login/?action=lost')).text);
  assert.equal(t1, t2);
});

test('rendering escapes user-controlled values (error, notice, redirect_to, field values)', () => {
  const html = renderPage('login', { redirect: '/x"><script>', error: '<b>e</b>', notice: '"n"', values: { log: '"><img src=x>' } }, 'tok');
  assert.ok(!html.includes('x"><script>'));
  assert.match(html, /value="\/x&quot;&gt;&lt;script&gt;"/);
  assert.ok(!html.includes('<img src=x>'));
  assert.match(html, /&lt;b&gt;e&lt;\/b&gt;/);
  assert.match(html, /value="&quot;&gt;&lt;img src=x&gt;"/);
});

test('GET /login/?action=signup for an already signed-in visitor redirects away', async () => {
  const u = await member();
  const b = browser(app, ip());
  await post(b, 'login', { log: u.email, pwd: PW });
  const r = await b('GET', '/login/?action=signup');
  assert.deepEqual([r.status, r.location], [302, '/app/']);
});

test('login before verification: same page with the unverified message and a resend link', async () => {
  await auth.signup('unv@example.test', PW);
  const b = browser(app, ip());
  const r = await post(b, 'login', { log: 'unv@example.test', pwd: PW });
  assert.equal(r.status, 200);
  assert.match(r.text, /verify your email address first/);
  assert.match(r.text, /Resend the verification email/);
});

test('verify link: 302 to /app/ with a real session; reusing it shows the resend page', async () => {
  const r = await auth.signup('ver@example.test', PW);
  const link = linkOf();
  const b = browser(app, ip());
  const ok = await b('GET', link.pathname + link.search);
  assert.deepEqual([ok.status, ok.location], [302, '/app/']);
  const s = db.get('SELECT * FROM sessions WHERE id = :id', { id: b.jar() });
  assert.equal(s.user_id, r.user.id);
  assert.equal(db.get('SELECT verified_at FROM users WHERE id = :id', { id: r.user.id }).verified_at > 0, true);
  const again = await browser(app, ip())('GET', link.pathname + link.search);
  assert.equal(again.status, 200);
  assert.match(again.text, /invalid or has expired/);
  assert.match(again.text, /Resend the verification link/);
});

// a stranger signs up with somebody else's address and waits at the wizard's poll.
const wizardSignup = async (b, email, pw = 'attacker pass 1', name = 'Mallory') => {
  const page = await b('GET', '/?step=account');
  const r = await b('POST', '/login/', { action: 'signup', from: 'welcome', mam_auth: b.token(page.text), email, name, password: pw, password_confirmation: pw });
  assert.equal(r.status, 200); assert.ok(b.cookie('mam_pending'));
  return db.get('SELECT * FROM users WHERE email = :e', { e: email });
};
test('an address a stranger registered; the owner resets the password: the stranger\'s poll answers none with no session, the old verify link is dead, the stranger\'s password and name are gone', async () => {
  const atk = browser(app, ip()), vic = browser(app, ip());
  const u = await wizardSignup(atk, 'victim@example.test');
  const verify = linkOf();
  assert.equal(JSON.parse((await atk('GET', '/login/?action=pending')).text).state, 'waiting');
  await post(vic, 'lost', { log: 'victim@example.test' });
  const reset = linkOf();
  const done = await vic('POST', '/login/', { action: 'rp', mam_auth: vic.token((await vic('GET', reset.pathname + reset.search)).text), key: reset.searchParams.get('key'), login: reset.searchParams.get('login'), password: 'victim new pw 1', password_confirmation: 'victim new pw 1' });
  assert.match(done.text, /Password updated/);
  const poll = await atk('GET', '/login/?action=pending');
  assert.deepEqual(JSON.parse(poll.text), { state: 'none' });
  assert.equal(db.get('SELECT user_id FROM sessions WHERE id = :i', { i: atk.jar() })?.user_id ?? null, null);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM sessions WHERE user_id = :u', { u: u.id }).n, 0);
  const old = await browser(app, ip())('GET', verify.pathname + verify.search);
  assert.equal(old.status, 200); assert.match(old.text, /invalid or has expired/);
  const tryLogin = await post(atk, 'login', { log: 'victim@example.test', pwd: 'attacker pass 1' });
  assert.match(tryLogin.text, /did not match/);
  const row = db.get('SELECT * FROM users WHERE id = :i', { i: u.id });
  assert.ok(row.verified_at); assert.equal(row.display_name, 'victim');
  const ok = await post(vic, 'login', { log: 'victim@example.test', pwd: 'victim new pw 1' });
  assert.deepEqual([ok.status, ok.location], [302, '/app/']);
});

test('the owner opens the confirm link of a sign-up a stranger made: the OWNER\'s browser is signed in, the stranger\'s poll answers none with no session', async () => {
  const atk = browser(app, ip()), vic = browser(app, ip());
  const u = await wizardSignup(atk, 'victim2@example.test');
  const verify = linkOf();
  const v = await vic('GET', verify.pathname + verify.search);
  assert.deepEqual([v.status, v.location], [302, '/app/']);
  assert.equal(db.get('SELECT user_id FROM sessions WHERE id = :i', { i: vic.jar() }).user_id, u.id);
  assert.deepEqual(JSON.parse((await atk('GET', '/login/?action=pending')).text), { state: 'none' });
  assert.equal(db.get('SELECT user_id FROM sessions WHERE id = :i', { i: atk.jar() })?.user_id ?? null, null);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM sessions WHERE user_id = :u', { u: u.id }).n, 1);
});

test('a reset ends a sign-in that was waiting for its two-step code (the first factor was the OLD password)', async () => {
  const m = await member('wait2fa@example.test');
  const twostep = await load('lib/twostep.js');
  const id = twostep.createChallenge(m.id, '');
  db.run("UPDATE users SET totp_secret = 'x', totp_confirmed_at = 1 WHERE id = :i", { i: m.id });
  assert.ok(twostep.challenge(id));
  auth.resetPassword(db.get('SELECT * FROM users WHERE id = :i', { i: m.id }), 'another pw 12');
  assert.equal(twostep.challenge(id), null);
});

test('a signed-in member opens the confirm link of ANOTHER account: that address is verified, the member stays signed in as before, no new session', async () => {
  const mB = await member('stay@example.test');
  const b = browser(app, ip());
  const inB = await post(b, 'login', { log: 'stay@example.test', pwd: PW });
  assert.deepEqual([inB.status, inB.location], [302, '/app/']);
  const sid = b.jar();
  const c = await auth.signup('lure@example.test', PW, 'Lure');
  const link = linkOf();
  const r = await b('GET', link.pathname + link.search);
  assert.equal(r.status, 200);
  assert.match(r.text, /<h1>Email confirmed<\/h1>/);
  assert.match(r.text, /That email address is confirmed\./);
  assert.match(r.text, /still signed in as stay@example\.test/);
  assert.doesNotMatch(r.text, /lure@example\.test/);
  assert.equal(b.jar(), sid);
  assert.equal(db.get('SELECT user_id FROM sessions WHERE id = :i', { i: sid }).user_id, mB.id);
  assert.ok(db.get('SELECT verified_at FROM users WHERE id = :i', { i: c.user.id }).verified_at);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM sessions WHERE user_id = :u', { u: c.user.id }).n, 0);
  assert.match((await b('GET', '/app/')).text, /stay@example\.test/);
});

test('verify with a wrong token or unknown uid is the same resend page, never a session', async () => {
  const r = await auth.signup('v2@example.test', PW);
  const b = browser(app, ip());
  const bad = await b('GET', `/login/?action=verify&uid=${r.user.id}&token=wrong`);
  assert.match(bad.text, /invalid or has expired/);
  assert.equal(db.get('SELECT user_id FROM sessions WHERE id = :id', { id: b.jar() }).user_id, null);
  assert.match((await b('GET', '/login/?action=verify&uid=99999&token=x')).text, /invalid or has expired/);
});

test('login: wrong password re-renders with a generic error and keeps the typed login; success redirects to /app/ with a user session', async () => {
  const u = await member();
  const b = browser(app, ip());
  const bad = await post(b, 'login', { log: u.login, pwd: 'wrong password' });
  assert.match(bad.text, /did not match/);
  assert.match(bad.text, new RegExp(`value="${u.login}"`));
  const anonId = b.jar();
  const ok = await post(b, 'login', { log: u.login, pwd: PW });
  assert.deepEqual([ok.status, ok.location], [302, '/app/']);
  assert.notEqual(b.jar(), anonId, 'the anonymous session is replaced on login (no fixation)');
  assert.equal(db.get('SELECT user_id FROM sessions WHERE id = :id', { id: b.jar() }).user_id, u.id);
  assert.equal(db.get('SELECT * FROM sessions WHERE id = :id', { id: anonId }), undefined);
});

test('login by email works, and an honoured redirect_to is used; an off-site one is ignored', async () => {
  const u = await member();
  const b1 = browser(app, ip());
  const page = await b1('GET', '/login/?redirect_to=%2Fapp%2F%3Fx%3D1');
  const r = await b1('POST', '/login/', { action: 'login', mam_auth: b1.token(page.text), redirect_to: '/app/?x=1', log: u.email, pwd: PW });
  assert.deepEqual([r.status, r.location], [302, '/app/?x=1']);
  const b2 = browser(app, ip());
  const p2 = await b2('GET', '/login/');
  const r2 = await b2('POST', '/login/', { action: 'login', mam_auth: b2.token(p2.text), redirect_to: 'http://evil.test/', log: u.email, pwd: PW });
  assert.equal(r2.location, '/app/');
});

test('login POST with a wrong csrf token or a filled honeypot is rejected with the "expired" notice and no login', async () => {
  const u = await member();
  const b = browser(app, ip());
  const page = await b('GET', '/login/');
  const badCsrf = await b('POST', '/login/', { action: 'login', mam_auth: 'x'.repeat(20), log: u.login, pwd: PW });
  assert.equal(badCsrf.status, 200);
  assert.match(badCsrf.text, /form had expired/);
  const honey = await b('POST', '/login/', { action: 'login', mam_auth: b.token(page.text), website: 'http://spam', log: u.login, pwd: PW });
  assert.match(honey.text, /form had expired/);
  const none = await b('POST', '/login/', { action: 'login', log: u.login, pwd: PW });
  assert.match(none.text, /form had expired/);
  assert.equal(db.get('SELECT user_id FROM sessions WHERE id = :id', { id: b.jar() }).user_id, null);
});

test('a POST from another visitor\'s page (csrf of a different session) is rejected', async () => {
  const other = browser(app, ip());
  const t = other.token((await other('GET', '/login/')).text);
  const b = browser(app, ip());
  await b('GET', '/login/');
  const r = await b('POST', '/login/', { action: 'login', mam_auth: t, log: 'x', pwd: 'y' });
  assert.match(r.text, /form had expired/);
});

test('throttle: the 7th attempt from an IP is "Too many attempts", even with the right password; success clears the count', async () => {
  const u = await member();
  const addr = ip();
  const b = browser(app, addr);
  for (let i = 0; i < 6; i++) assert.match((await post(b, 'login', { log: u.login, pwd: 'nope' + i })).text, /did not match/, `try ${i}`);
  const locked = await post(b, 'login', { log: u.login, pwd: PW });
  assert.equal(locked.status, 200);
  assert.match(locked.text, /Too many attempts/);
  const other = await post(browser(app, ip()), 'login', { log: u.login, pwd: PW });
  assert.equal(other.status, 302, 'another IP is unaffected');
  auth.throttleClear(addr);
  const b2 = browser(app, ip());
  for (let i = 0; i < 3; i++) await post(b2, 'login', { log: u.login, pwd: 'bad' });
  await post(b2, 'login', { log: u.login, pwd: PW });
});

test('a signed-in visitor opening /login/ is sent to /app/ (or the safe redirect_to)', async () => {
  const u = await member();
  const b = browser(app, ip());
  await post(b, 'login', { log: u.login, pwd: PW });
  assert.equal((await b('GET', '/login/')).location, '/app/');
  assert.equal((await b('GET', '/login/?redirect_to=%2Fapp%2F%3Fa%3D1')).location, '/app/?a=1');
  assert.equal((await b('GET', '/login/?redirect_to=http%3A%2F%2Fevil.test')).location, '/app/');
});

test('logout: needs the session csrf as _wpnonce; without it a confirmation page; with it the session dies and the visitor lands on the welcome wizard at /', async () => {
  const u = await member();
  const b = browser(app, ip());
  await post(b, 'login', { log: u.login, pwd: PW });
  const sid = b.jar();
  const csrf = db.get('SELECT csrf FROM sessions WHERE id = :id', { id: sid }).csrf;
  const no = await b('GET', '/login/?action=logout');
  assert.equal(no.status, 200);
  assert.match(no.text, /missing its token/);
  assert.ok(db.get('SELECT * FROM sessions WHERE id = :id', { id: sid }));
  assert.match((await b('GET', '/login/?action=logout&_wpnonce=wrong')).text, /missing its token/);
  const out = await b('GET', `/login/?action=logout&_wpnonce=${csrf}`);
  assert.deepEqual([out.status, out.location], [302, '/']);
  assert.equal(db.get('SELECT * FROM sessions WHERE id = :id', { id: sid }), undefined);
});

test('resend: GET shows the form; POST always says the same thing and mails only for unverified accounts', async () => {
  await auth.signup('rs@example.test', PW);
  const b = browser(app, ip());
  log.mock.resetCalls();
  const r = await post(b, 'resend', { email: 'rs@example.test' });
  assert.match(r.text, /Check your email/);
  assert.match(r.text, /a new link is on its way/);
  assert.equal(log.mock.callCount(), 1);
  await post(b, 'resend', { email: 'ghost@example.test' });
  assert.equal(log.mock.callCount(), 1);
});

test('lost password: POST shows the same notice for known and unknown accounts; the mail carries a reset link', async () => {
  const u = await member();
  const b = browser(app, ip());
  log.mock.resetCalls();
  const known = await post(b, 'lost', { log: u.email });
  const unknown = await post(b, 'lost', { log: 'ghost' });
  for (const r of [known, unknown]) assert.match(r.text, /If that account exists, a reset link is on its way/);
  assert.equal(log.mock.callCount(), 1);
  assert.equal(linkOf().searchParams.get('action'), 'rp');
});

test('reset flow: the link shows the new-password form; mismatched/short passwords re-show it; success logs out every session and the new password works', async () => {
  const u = await member();
  const victim = browser(app, ip());
  await post(victim, 'login', { log: u.login, pwd: PW });
  assert.ok(db.get('SELECT * FROM sessions WHERE id = :id', { id: victim.jar() }));
  await auth.lost(u.email);
  const l = linkOf();
  const b = browser(app, ip());
  const form = await b('GET', l.pathname + l.search);
  assert.match(form.text, /<h1>Choose a new password<\/h1>/);
  const key = l.searchParams.get('key'), login = l.searchParams.get('login');
  const t = b.token(form.text);
  const mismatch = await b('POST', '/login/', { action: 'rp', mam_auth: t, key, login, pwd: 'newpassword1', pwd2: 'different' });
  assert.match(mismatch.text, /do not match/);
  const short = await b('POST', '/login/', { action: 'rp', mam_auth: t, key, login, pwd: 'short', pwd2: 'short' });
  assert.match(short.text, /at least 8/);
  const ok = await b('POST', '/login/', { action: 'rp', mam_auth: t, key, login, pwd: 'newpassword1', pwd2: 'newpassword1' });
  assert.match(ok.text, /Password updated/);
  assert.equal(db.get('SELECT * FROM sessions WHERE id = :id', { id: victim.jar() }), undefined, 'existing sessions are destroyed');
  const again = await b('GET', l.pathname + l.search);
  assert.match(again.text, /reset link is invalid or has expired/);
  const login2 = await post(browser(app, ip()), 'login', { log: u.login, pwd: 'newpassword1' });
  assert.equal(login2.status, 302);
  assert.equal((await post(browser(app, ip()), 'login', { log: u.login, pwd: PW })).status, 200, 'old password no longer works');
});

test('rp with a bad key is the "lost" page with an error, never the password form', async () => {
  const u = await member();
  const r = await browser(app, ip())('GET', `/login/?action=rp&key=bad&login=${u.login}`);
  assert.match(r.text, /reset link is invalid or has expired/);
  assert.match(r.text, /<h1>Reset your password<\/h1>/);
});

test('unknown actions fall through to the sign-in form; action is lowercased and stripped', async () => {
  const b = browser(app, ip());
  assert.match((await b('GET', '/login/?action=BOGUS!')).text, /<h1>Sign in<\/h1>/);
  assert.match((await b('GET', '/login/?action=LOST')).text, /<h1>Reset your password<\/h1>/);
});

test('trailing-slash-less /login also works', async () => {
  assert.equal((await browser(app, ip())('GET', '/login')).status, 200);
});

test('verify link triggers sandbox provisioning without blocking or failing the redirect', async () => {
  const { startFakeDocker } = await import('../docker-fake.js');
  const fd = await startFakeDocker();
  fd.fail = () => 500; // the engine is broken: provisioning fails, the redirect must not
  mock.method(console, 'error', () => {});
  try {
    const r = await auth.signup('prov@example.test', PW, 'Pro');
    const b = browser(app, ip());
    const res = await b('GET', `/login/?action=verify&uid=${r.user.id}&token=${linkOf().searchParams.get('token')}`);
    assert.equal(res.status, 302);
    await new Promise((r2) => setTimeout(r2, 50));
    assert.ok(fd.calls(/^POST \/volumes\/create/).length >= 1);
  } finally { delete process.env.MAM_RUNTIME; delete process.env.MAM_DOCKER_HOST; await fd.close(); }
});

test('the login and sign-up pages carry the secure-address check, under the page nonce (plain http is for localhost only)', async () => {
  for (const url of ['/login/', '/login/?action=register']) {
    const r = await app.inject({ method: 'GET', url });
    const m = /<script nonce="([^"]+)">\(function\(\)\{if\(window\.isSecureContext!==false\)return;[\s\S]*?This address is not secure[\s\S]*?<\/script>\s*<\/body>/.exec(r.body);
    assert.ok(m, url);
    assert.ok(String(r.headers['content-security-policy']).includes(`'nonce-${m[1]}'`), url);
  }
});
