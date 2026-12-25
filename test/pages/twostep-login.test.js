// The two-step page of sign-in (action=2fa): every first factor (password, Google, Apple, the wizard's pending hand-over, the verify link) stops at the
// code page when the member has two-step on; the code and recovery-code checks, throttle, cookie, expiry, csrf, and "password reset does not bypass it".
import { addUser, browser, freshDb, load, makeApp } from '../helpers.js';
import { appleKey, claims, fakeProviders, mint, rsaKey, setProviderEnv } from '../oauth-fake.js';
import { test, before, after, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
setProviderEnv(appleKey());
const db = await freshDb();
const O = await load('lib/oauth.js');
const auth = await load('lib/auth.js');
const S = await load('lib/twostep.js');
const T = await load('lib/totp.js');
const { unseal } = await load('lib/seal.js');
const gKey = rsaKey('g1'), aKey = rsaKey('a1');
let app, nonce, n = 0, u, recovery;
const ip = () => `10.9.${Math.floor(++n / 250)}.${n % 250}`;
const PW = 'correct horse 1';
before(async () => { app = await makeApp(); });
after(() => app.close());
let log;
beforeEach(async () => {
  await freshDb(); db.run('DELETE FROM oauth_states'); O.resetJwks();
  O.setFetch(fakeProviders({ google: [gKey], apple: [aKey] }, (p) => ({ status: 200, json: { id_token: mint({ key: p === 'google' ? gKey : aKey, claims: claims(p, nonce) }) } })).fetch);
  log = mock.method(console, 'log', () => {});
  u = await addUser({ email: 'ann@example.test', pass_hash: auth.hashPassword(PW) });
  S.begin(u); recovery = S.confirm(u.id, T.totp(secret(), Date.now() / 1000)).recovery;
});
afterEach(() => { O.setFetch(null); mock.restoreAll(); });
const secret = () => T.unbase32(unseal(db.get('SELECT totp_secret FROM users WHERE id = :i', { i: u.id }).totp_secret));
// the current code, with the replay guard rewound (each test signs in more than once within one 30 s step)
const code = (off = 0) => { db.run('UPDATE users SET totp_last_step = 0 WHERE id = :i', { i: u.id }); return T.hotp(secret(), T.stepOf(Date.now() / 1000) + off); };
const sess = (b) => (b.jar() ? db.get('SELECT user_id FROM sessions WHERE id = :i', { i: b.jar() })?.user_id ?? null : null);
const pwLogin = async (b, extra = {}) => { const page = await b('GET', '/login/' + (extra.redirect_to ? `?redirect_to=${encodeURIComponent(extra.redirect_to)}` : '')); return b('POST', '/login/', { action: 'login', mam_auth: b.token(page.text), log: 'ann@example.test', pwd: PW, ...extra }); };
const codePage = (b) => b('GET', '/login/?action=2fa');
const send = async (b, c, extra = {}) => { const p = await codePage(b); return b('POST', '/login/', { action: '2fa', mam_auth: b.token(p.text), code: c, ...extra }); };
const challenges = () => db.all('SELECT * FROM twofa_pending').length;

test('password sign-in with two-step on: 303 to the code page, NO member session, mam_2fa set (HttpOnly, Lax, /login, 5 min), only its sha256 stored', async () => {
  const b = browser(app, ip());
  const r = await pwLogin(b);
  assert.deepEqual([r.status, r.location], [303, '/login/?action=2fa']);
  assert.equal(sess(b), null);
  const c = r.cookies.find((x) => x.name === 'mam_2fa');
  assert.match(c.value, /^[0-9a-f]{64}$/);
  assert.deepEqual([c.httpOnly, c.sameSite, c.path, c.maxAge, !!c.secure], [true, 'Lax', '/login', 300, false]);
  const row = db.get('SELECT * FROM twofa_pending'); assert.equal(row.hash, auth.sha(c.value)); assert.equal(row.user_id, u.id);
  assert.equal((await b('GET', '/app/')).status, 302); // the app still bounces to login: no session yet
});

test('the code page: plain text, one code box, the quiet recovery link, csrf token and honeypot, no password field', async () => {
  const b = browser(app, ip());
  await pwLogin(b);
  const p = await codePage(b);
  assert.equal(p.status, 200); assert.equal(p.headers['cache-control'], 'no-store, max-age=0');
  assert.match(p.text, /<h1>Two-step sign-in<\/h1>/);
  assert.match(p.text, /Enter the 6-digit code from your authenticator app\./);
  assert.match(p.text, /name="code"[^>]*autocomplete="one-time-code"/); assert.match(p.text, /inputmode="numeric"/);
  assert.match(p.text, /Use a recovery code/); assert.match(p.text, /name="website"/); assert.match(b.token(p.text), /^[a-zA-Z0-9]{20}$/);
  assert.doesNotMatch(p.text, /name="pwd"|—/);
  const rc = await b('GET', '/login/?action=2fa&mode=recovery');
  assert.match(rc.text, /Enter one of your recovery codes\./); assert.match(rc.text, /Use the app instead/); assert.match(rc.text, /name="mode" value="recovery"/);
});

test('the right code: the session is created, the cookie and challenge go, the anonymous session is replaced, redirect_to survives', async () => {
  const b = browser(app, ip());
  const first = await pwLogin(b, { redirect_to: '/app/?p=7' });
  const anon = b.jar();
  const r = await send(b, code(1));
  assert.deepEqual([r.status, r.location], [302, '/app/?p=7']);
  assert.equal(sess(b), u.id); assert.notEqual(b.jar(), anon);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM sessions WHERE id = :i', { i: anon }).n, 0);
  assert.equal(b.cookie('mam_2fa'), ''); assert.equal(challenges(), 0);
  assert.equal((await b('GET', '/app/')).status, 200);
  const old = browser(app, ip()); old.setCookie('mam_2fa', first.cookies.find((x) => x.name === 'mam_2fa').value); // the spent cookie
  assert.match((await send(old, code(1))).text, /That sign-in expired/);
});

test('a wrong code: the page again with one plain line, the challenge stays; a code from the app with spaces is fine', async () => {
  const b = browser(app, ip());
  await pwLogin(b);
  const r = await send(b, '000000');
  assert.equal(r.status, 200); assert.match(r.text, /That code did not work\. Try again\./); assert.match(r.text, /Enter the 6-digit code/);
  assert.equal(sess(b), null); assert.equal(challenges(), 1);
  const c = code(1);
  assert.equal((await send(b, `${c.slice(0, 3)} ${c.slice(3)}`)).status, 302);
});

test('five wrong codes: the sixth sign-in attempt is over (challenge deleted, cookie cleared), and even a right code is refused until the 15 minutes pass', async () => {
  const b = browser(app, ip());
  await pwLogin(b);
  for (let i = 0; i < 4; i++) assert.match((await send(b, '000000')).text, /That code did not work/);
  const r5 = await send(b, '000000');
  assert.match(r5.text, /Too many wrong codes\. Wait a few minutes, then sign in again\./); assert.match(r5.text, /name="pwd"/); // back on the sign-in form
  assert.equal(challenges(), 0); assert.equal(b.cookie('mam_2fa'), '');
  await pwLogin(b); // start again: the password is right, the code page opens
  const r = await send(b, code(1));
  assert.match(r.text, /Too many wrong codes/); assert.equal(sess(b), null); assert.equal(challenges(), 0);
  db.run('UPDATE throttle SET until = 1 WHERE key = :k', { k: `2fa:${u.id}` });
  await pwLogin(b);
  assert.equal((await send(b, code(1))).status, 302); assert.equal(sess(b), u.id);
});

test('a recovery code signs in once; the same code again, in a new sign-in, does not', async () => {
  const b = browser(app, ip());
  await pwLogin(b);
  const r = await send(b, recovery[2].toLowerCase(), { mode: 'recovery' });
  assert.deepEqual([r.status, r.location], [302, '/app/']); assert.equal(sess(b), u.id);
  const b2 = browser(app, ip());
  await pwLogin(b2);
  assert.match((await send(b2, recovery[2], { mode: 'recovery' })).text, /That code did not work/);
  assert.equal((await send(b2, recovery[3])).status, 302); // the app-code box takes a recovery code too
});

test('a form without its token, or with the honeypot filled, is refused without counting a try', async () => {
  const b = browser(app, ip());
  await pwLogin(b);
  const p = await codePage(b);
  const a = await b('POST', '/login/', { action: '2fa', mam_auth: 'nope', code: code(1) });
  assert.match(a.text, /That form had expired/); assert.match(a.text, /Enter the 6-digit code/);
  const h = await b('POST', '/login/', { action: '2fa', mam_auth: b.token(p.text), website: 'x', code: code(1) });
  assert.match(h.text, /That form had expired/);
  assert.equal(sess(b), null); assert.equal(db.get('SELECT COUNT(*) AS n FROM throttle WHERE key = :k', { k: `2fa:${u.id}` }).n, 0);
  assert.equal((await send(b, code(1))).status, 302);
});

test('no cookie, a junk cookie, an unknown one, an expired one, or two-step switched off meanwhile: "That sign-in expired." on the sign-in form', async () => {
  const none = browser(app, ip());
  let r = await codePage(none);
  assert.match(r.text, /That sign-in expired\. Sign in again\./); assert.match(r.text, /name="pwd"/);
  for (const v of ['junk', 'a'.repeat(64)]) { const b = browser(app, ip()); b.setCookie('mam_2fa', v); assert.match((await codePage(b)).text, /That sign-in expired/, v); }
  const b = browser(app, ip()); await pwLogin(b);
  db.run('UPDATE twofa_pending SET expires_at = 1');
  assert.match((await send(b, code(1))).text, /That sign-in expired/);
  const b2 = browser(app, ip()); await pwLogin(b2);
  S.disable(u.id);
  assert.match((await codePage(b2)).text, /That sign-in expired/);
});

test('a member without two-step signs in at once with a password (no change)', async () => {
  S.disable(u.id);
  const b = browser(app, ip());
  const r = await pwLogin(b);
  assert.deepEqual([r.status, r.location], [302, '/app/']); assert.equal(sess(b), u.id);
  assert.equal(b.cookie('mam_2fa'), '');
});

test('Google first factor: the callback ends at the code page with no session; the code then signs in', async () => {
  const b = browser(app, ip());
  const s = await b('GET', '/login/oauth/google/start?redirect_to=%2Fapp%2F%3Fg%3D1');
  const p = Object.fromEntries(new URL(s.location).searchParams); nonce = p.nonce;
  db.run("INSERT INTO identities (provider, subject, user_id, created) VALUES ('google', 'google-sub-1', :u, 1)", { u: u.id });
  const r = await b('GET', `/login/oauth/google/callback?code=c&state=${p.state}`);
  assert.deepEqual([r.status, r.location], [303, '/login/?action=2fa']);
  assert.equal(sess(b), null);
  const done = await send(b, code(1));
  assert.deepEqual([done.status, done.location], [302, '/app/?g=1']); assert.equal(sess(b), u.id);
});

test('Apple first factor: the cross-site POST ends at the code page (303), no session; then the code', async () => {
  const b = browser(app, ip());
  const s = await b('GET', '/login/oauth/apple/start');
  const p = Object.fromEntries(new URL(s.location).searchParams); nonce = p.nonce;
  const r = await b('POST', '/login/oauth/apple/callback', { code: 'c', state: p.state });
  assert.deepEqual([r.status, r.location], [303, '/login/?action=2fa']); // linked by the verified address, then the second step
  assert.equal(sess(b), null);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM identities WHERE user_id = :u', { u: u.id }).n, 1);
  const done = await send(b, code(1));
  assert.equal(done.status, 302); assert.equal(sess(b), u.id);
});

test('the verify link (opened elsewhere) and the pending poll of the sign-up browser (an account the operator verified) both stop at the code page', async () => {
  const fresh = await auth.signup('wiz@example.test', PW, 'Wiz');
  db.run("UPDATE users SET totp_secret = :s, totp_confirmed_at = 1 WHERE id = :i", { s: db.get('SELECT totp_secret FROM users WHERE id = :i', { i: u.id }).totp_secret, i: fresh.user.id });
  const link = new URL(log.mock.calls.filter((c) => String(c.arguments[0]).startsWith('MAIL-LINK')).at(-1).arguments[0].slice(11));
  const orig = browser(app, ip());
  const page = await orig('GET', '/?step=account');
  assert.ok(page.text.includes('name="email"'));
  orig.setCookie('mam_pending', auth.createPending(fresh.user.id));
  db.run('UPDATE users SET verified_at = unixepoch() WHERE id = :i', { i: fresh.user.id }); // as cli.js verify does; the link itself ends the pending rows
  const poll = await orig('GET', '/login/?action=pending');
  assert.deepEqual(JSON.parse(poll.text), { state: 'twostep' }); assert.equal(sess(orig), null);
  assert.ok(orig.cookie('mam_2fa'), 'the poll opened the challenge for this browser');
  assert.equal(orig.cookie('mam_pending'), '');
  const other = browser(app, ip());
  const v = await other('GET', link.pathname + link.search);
  assert.deepEqual([v.status, v.location], [303, '/login/?action=2fa']); assert.equal(sess(other), null);
});

test('password reset does not bypass it: the reset signs nobody in, and the next sign-in still asks for the code', async () => {
  const b = browser(app, ip());
  await b('GET', '/login/?action=lost');
  const lost = await b('POST', '/login/', { action: 'lost', mam_auth: b.token((await b('GET', '/login/?action=lost')).text), log: 'ann@example.test' });
  assert.equal(lost.status, 200);
  const link = new URL(log.mock.calls.filter((c) => String(c.arguments[0]).startsWith('MAIL-LINK')).at(-1).arguments[0].slice(11));
  const form = await b('GET', link.pathname + link.search);
  assert.match(form.text, /name="password_confirmation"/);
  const done = await b('POST', '/login/', { action: 'rp', mam_auth: b.token(form.text), key: link.searchParams.get('key'), login: link.searchParams.get('login'), pwd: 'brand new pass 9', pwd2: 'brand new pass 9' });
  assert.match(done.text, /Password updated/); assert.equal(sess(b), null);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM sessions WHERE user_id = :u', { u: u.id }).n, 0);
  const page = await b('GET', '/login/');
  const r = await b('POST', '/login/', { action: 'login', mam_auth: b.token(page.text), log: 'ann@example.test', pwd: 'brand new pass 9' });
  assert.deepEqual([r.status, r.location], [303, '/login/?action=2fa']); assert.equal(sess(b), null);
  assert.equal((await send(b, code(1))).status, 302); assert.equal(sess(b), u.id);
});

test('nothing secret reaches a log line: codes, recovery codes, cookies', async () => {
  const b = browser(app, ip());
  const logs = [];
  for (const m of ['log', 'info', 'warn', 'error']) mock.method(console, m, (...a) => logs.push(a.join(' ')));
  await pwLogin(b);
  const c = code(1);
  await send(b, '123456'); await send(b, c);
  const all = logs.join('\n');
  for (const secretish of [c, recovery[0], b.jar(), T.base32(secret()), PW]) assert.equal(all.includes(secretish), false);
});

test('set up again, not yet confirmed: the OLD app still signs in; a code from the pending replacement secret does not', async () => {
  const fresh = () => db.get('SELECT * FROM users WHERE id = :i', { i: u.id });
  const r = S.beginReplace(fresh());
  const pendingCode = T.totp(T.unbase32(r.secret), Date.now() / 1000);
  const b = browser(app, ip());
  await pwLogin(b);
  const bad = await send(b, pendingCode);
  assert.equal(sess(b), null); assert.notEqual(bad.status, 302);
  const b2 = browser(app, ip());
  await pwLogin(b2);
  assert.equal((await send(b2, code())).status, 302); assert.equal(sess(b2), u.id);
  assert.ok(fresh().totp_pending_secret); // still pending: signing in never touches it
});
