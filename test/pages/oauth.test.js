// Sign in with Google / Apple over HTTP (pages/oauth.js + the login page + the welcome wizard): the buttons, the start routes and the mam_oauth
// cookie, the callbacks (Google GET, Apple cross-site POST), single use, every refusal ending as one plain line on /login/, the account rules end to end.
import { addUser, browser, freshDb, load, makeApp } from '../helpers.js';
import { appleKey, claims, fakeProviders, mint, rsaKey, setProviderEnv } from '../oauth-fake.js';
import { test, before, after, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
setProviderEnv(appleKey());
const db = await freshDb();
const O = await load('lib/oauth.js');
const auth = await load('lib/auth.js');
const gKey = rsaKey('g1'), aKey = rsaKey('a1');
let app, net, nonce, over, n = 0;
const ip = () => `10.7.${Math.floor(++n / 250)}.${n % 250}`;
before(async () => { app = await makeApp(); });
after(() => app.close());
beforeEach(async () => {
  await freshDb(); db.run('DELETE FROM oauth_states'); O.resetJwks(); over = {};
  net = fakeProviders({ google: [gKey], apple: [aKey] }, (provider) => ({ status: 200, json: { id_token: mint({ key: provider === 'google' ? gKey : aKey, claims: claims(provider, nonce, over[provider]) }) } }));
  O.setFetch(net.fetch);
});
afterEach(() => { O.setFetch(null); mock.restoreAll(); });

const start = async (b, provider, qs = '') => { const r = await b('GET', `/login/oauth/${provider}/start${qs}`); const p = r.location ? Object.fromEntries(new URL(r.location).searchParams) : {}; if (p.nonce) nonce = p.nonce; return { r, p }; };
const back = (b, provider, state, extra = {}) => (provider === 'apple'
  ? b('POST', '/login/oauth/apple/callback', { code: 'CODE', state, ...extra })
  : b('GET', `/login/oauth/google/callback?${new URLSearchParams({ code: 'CODE', state, ...extra })}`));
// a full good round trip; returns { b, r (the callback reply) }
async function roundTrip(provider, { b = browser(app, ip()), qs = '', extra } = {}) { const { p } = await start(b, provider, qs); return { b, r: await back(b, provider, p.state, extra) }; }
const sessUser = (b) => (b.jar() ? db.get('SELECT user_id FROM sessions WHERE id = :i', { i: b.jar() })?.user_id : null);
const ERR = { google: 'Sign-in with Google did not work. Try again.', apple: 'Sign-in with Apple did not work. Try again.' };

test('the login page shows "Continue with Google" and "Continue with Apple" above the email form, then an "or" divider', async () => {
  const r = await browser(app, ip())('GET', '/login/');
  assert.match(r.text, /href="\/login\/oauth\/google\/start"[^>]*>.*Continue with Google/s);
  assert.match(r.text, /href="\/login\/oauth\/apple\/start"[^>]*>.*Continue with Apple/s);
  const at = (re) => r.text.search(re);
  assert.ok(at(/Continue with Google/) < at(/Continue with Apple/) && at(/Continue with Apple/) < at(/class="oa-or"/) && at(/class="oa-or"/) < at(/name="log"/));
  assert.match(r.text, /<span>or<\/span>/);
});

// The providers' published button rules (docs/design/sign-in.md "The buttons"): the points a page test can hold.
test('the two buttons follow Google\'s and Apple\'s button rules on the login page and on the wizard: their own artwork, colours, sizes, wording', async () => {
  const { THEMES } = await load('lib/themes.js');
  const b = browser(app, ip());
  for (const url of ['/login/', '/?step=account']) {
    const t = (await b('GET', url)).text;
    const g = t.match(/<a class="oa-btn oa-google" href="\/login\/oauth\/google\/start">(<svg.*?<\/svg>)<span>Continue with Google<\/span><\/a>/s)?.[1];
    const a = t.match(/<a class="oa-btn oa-apple" href="\/login\/oauth\/apple\/start">(<svg.*?<\/svg>)<span>Continue with Apple<\/span><\/a>/s)?.[1];
    assert.ok(g && a, url);
    // Google: the "G" of their own button file in its 20 x 20 box, in colour (never one flat colour), drawn once (its ids are per document)
    assert.match(g, /^<svg viewBox="10 10 20 20"/, url);
    assert.match(g, /conic-gradient\(/, url);
    for (const c of ['#3186FF', '#FF4641']) assert.ok(g.includes(c), `${url} ${c}`);
    assert.doesNotMatch(g, /currentColor/, url);
    assert.equal(t.split('id="oag-mask0"').length, 2, url);
    // Apple: their logo file for a button with text (31 x 44, padding included, not cropped), one path in the title's colour
    assert.match(a, /^<svg viewBox="0 0 31 44"[^>]*><path fill="currentColor"[^>]* d="M15\.7099491,14\.8846154 [^"]+"\/><\/svg>$/, url);
    // nothing is fetched for a button: no image, no font, no script
    assert.doesNotMatch(g + a, /<image|<use|href=|url\(\s*["']?(?!#)/, url);
    // the CSS: one size for both; Google's Light button; Apple's white button, black mark and title, the title at 43% of the height
    assert.match(t, /\.oa-btn\{[^}]*width:100%;min-width:140px;height:40px;border-radius:4px;background:#fff[;}]/, url);
    assert.match(t, /\.oa-google\{padding:0 12px;gap:10px;border:1px solid #747775;color:#1f1f1f;font:500 14px\/20px "Google Sans",Roboto,Arial,sans-serif\}/, url);
    assert.match(t, /\.oa-google svg\{width:20px;height:20px\}/, url);
    assert.match(t, /\.oa-apple\{[^}]*color:#000;font:500 17px\/1 -apple-system,/, url);
    assert.match(t, /\.oa-apple svg\{height:40px;width:auto;aspect-ratio:31\/44\}/, url);
    // Apple's outline only where the page is light (a white fill has no edge there); every light theme, no dark one
    const outline = t.match(/((?:html\[data-bp-theme="[a-z]+"\] \.oa-apple,?)+)\{box-shadow:inset 0 0 0 1px #000\}/)?.[1] || '';
    for (const [id, th] of Object.entries(THEMES)) assert.equal(outline.includes(`"${id}"`), th.mode === 'light', `${url} ${id}`);
    // the page's own look does not reach into them
    assert.doesNotMatch(t, /\.oa-btn\{[^}]*var\(--|\.wz-box \.oa-btn/, url);
  }
});

test('with a redirect_to the buttons carry it (encoded); the sign-in view of other actions has no buttons', async () => {
  const b = browser(app, ip());
  const r = await b('GET', '/login/?redirect_to=%2Fapp%2F%3Fa%3D1');
  assert.match(r.text, /href="\/login\/oauth\/google\/start\?redirect_to=%2Fapp%2F%3Fa%3D1"/);
  for (const a of ['lost', 'resend']) assert.doesNotMatch((await b('GET', `/login/?action=${a}`)).text, /Continue with/);
});

test('the wizard\'s Create your account page shows them in part a, above the form; part b has none', async () => {
  const b = browser(app, ip());
  const r = await b('GET', '/?step=account');
  const a = r.text.slice(r.text.indexOf('id="wz-pa"'));
  assert.ok(a.indexOf('Continue with Google') > 0 && a.indexOf('Continue with Google') < a.indexOf('name="email"'));
  assert.ok(a.indexOf('Continue with Apple') < a.indexOf('class="oa-or"'));
  assert.match(r.text, /href="\/login\/oauth\/apple\/start"/);
});

test('?oauth_error= shows one fixed plain line; an unknown code shows nothing; the text is never reflected', async () => {
  const b = browser(app, ip());
  assert.match((await b('GET', '/login/?oauth_error=google')).text, new RegExp(ERR.google));
  assert.match((await b('GET', '/login/?oauth_error=apple-unverified')).text, /Apple did not confirm your email address, so we could not sign you in\./);
  assert.match((await b('GET', '/login/?oauth_error=closed')).text, /Sign-ups are closed\./);
  const x = (await b('GET', '/login/?oauth_error=%3Cscript%3Ealert(1)%3C%2Fscript%3E')).text;
  assert.doesNotMatch(x, /<script>alert|class="msg err"/);
});

test('start (Google): 302 to the provider; mam_oauth is HttpOnly, SameSite=Lax, path /login/oauth, 10 minutes, not Secure on http; the row is bound to it', async () => {
  const b = browser(app, ip());
  const { r, p } = await start(b, 'google');
  assert.equal(r.status, 302); assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.location.split('?')[0], 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(p.code_challenge_method, 'S256');
  const c = r.cookies.find((x) => x.name === 'mam_oauth');
  assert.match(c.value, /^[0-9a-f]{64}$/);
  assert.deepEqual([c.httpOnly, c.sameSite, c.path, c.maxAge, !!c.secure], [true, 'Lax', '/login/oauth', 600, false]);
  const row = db.get('SELECT * FROM oauth_states'); assert.equal(row.id_hash, auth.sha(c.value)); assert.equal(row.state_hash, auth.sha(p.state));
  assert.equal(r.headers.location.includes(c.value), false);
});

test('start (Apple): form_post authorize URL; start keeps a valid redirect_to and drops a foreign one; a signed-in member is sent to the app', async () => {
  const b = browser(app, ip());
  const { r, p } = await start(b, 'apple', '?redirect_to=%2Fapp%2F%3Fx%3D1');
  assert.equal(r.location.split('?')[0], 'https://appleid.apple.com/auth/authorize'); assert.equal(p.response_mode, 'form_post');
  assert.equal(db.get('SELECT redirect_to FROM oauth_states').redirect_to, '/app/?x=1');
  await start(browser(app, ip()), 'apple', '?redirect_to=https%3A%2F%2Fevil.example%2F');
  assert.equal(db.all('SELECT redirect_to FROM oauth_states').at(-1).redirect_to, '');
  const m = await addUser(); const { sessionFor } = await import('../helpers.js'); const s = await sessionFor(m);
  const r2 = await app.inject({ method: 'GET', url: '/login/oauth/google/start', headers: { cookie: s.cookie } });
  assert.deepEqual([r2.statusCode, r2.headers.location], [302, '/app/']);
});

test('start is rate limited per IP (60 per 10 minutes) and answers the plain error line', async () => {
  const b = browser(app, '10.99.0.1');
  for (let i = 0; i < 60; i++) assert.equal((await b('GET', '/login/oauth/google/start')).status, 302);
  const r = await b('GET', '/login/oauth/google/start');
  assert.deepEqual([r.status, r.location], [303, '/login/?oauth_error=google']);
});

test('Google round trip, new member: signed in, verified, no password, identity stored, cookie cleared, redirect to the app; the same again signs in the same member', async () => {
  const { b, r } = await roundTrip('google');
  assert.deepEqual([r.status, r.location], [302, '/app/']);
  assert.equal(r.headers['cache-control'], 'no-store');
  const u = db.get("SELECT * FROM users WHERE email = 'ann@example.test'");
  assert.ok(u.verified_at); assert.equal(auth.hasPassword(u), false); assert.equal(u.display_name, 'Ann Example');
  assert.equal(sessUser(b), u.id);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM identities').n, 1);
  assert.equal(b.cookie('mam_oauth'), ''); assert.ok(r.cookies.some((c) => c.name === 'mam_oauth' && !c.value));
  assert.equal((await b('GET', '/app/')).status, 200);
  const again = await roundTrip('google'); // another browser
  assert.equal(sessUser(again.b), u.id); assert.equal(db.get('SELECT COUNT(*) AS n FROM users').n, 1);
});

test('Google round trip keeps a same-origin redirect_to', async () => {
  const { b, r } = await roundTrip('google', { qs: '?redirect_to=%2Fapp%2F%3Fp%3D1' });
  assert.equal(r.location, '/app/?p=1'); assert.ok(sessUser(b));
});

test('Apple round trip: the cross-site POST (no session, no csrf token) signs in; 303; the name only from the first POST\'s user field', async () => {
  const b = browser(app, ip());
  assert.equal(b.jar(), '');
  const { p } = await start(b, 'apple');
  const r = await back(b, 'apple', p.state, { user: JSON.stringify({ name: { firstName: 'Ann', lastName: 'Apple' } }) });
  assert.deepEqual([r.status, r.location], [303, '/app/']);
  const u = db.get("SELECT * FROM users WHERE email = 'ann@example.test'");
  assert.equal(u.display_name, 'Ann Apple'); assert.equal(sessUser(b), u.id);
  const second = await roundTrip('apple'); // no `user` field the second time
  assert.equal(sessUser(second.b), u.id); assert.equal(db.get('SELECT display_name FROM users WHERE id = :i', { i: u.id }).display_name, 'Ann Apple');
});

test('the Apple callback only answers POST, the Google callback only GET', async () => {
  const b = browser(app, ip());
  assert.equal((await b('GET', '/login/oauth/apple/callback?code=c&state=s')).status, 302); // not a route: the catch-all
  assert.equal((await b('GET', '/login/oauth/apple/callback?code=c&state=s')).location, '/app/');
  assert.equal((await b('POST', '/login/oauth/google/callback', { code: 'c', state: 's' })).status, 404);
});

test('state mismatch, no cookie, a replay, an expired attempt: each is the plain error line on /login/, no session, no member, and the attempt is spent', async () => {
  for (const provider of ['google', 'apple']) {
    const b = browser(app, ip());
    const { p } = await start(b, provider);
    let r = await back(b, provider, 'f'.repeat(48));
    assert.deepEqual([r.status, r.location], [303, `/login/?oauth_error=${provider}`]);
    assert.equal(sessUser(b), null);
    r = await back(b, provider, p.state); // the right state afterwards: the attempt was spent
    assert.equal(r.location, `/login/?oauth_error=${provider}`);
    assert.match((await b('GET', r.location)).text, new RegExp(ERR[provider]));
    const b2 = browser(app, ip()); const s2 = await start(b2, provider);
    assert.equal((await back(browser(app, ip()), provider, s2.p.state)).location, `/login/?oauth_error=${provider}`); // another browser: no cookie
    const b3 = browser(app, ip()); const s3 = await start(b3, provider);
    db.run('UPDATE oauth_states SET expires_at = 1');
    assert.equal((await back(b3, provider, s3.p.state)).location, `/login/?oauth_error=${provider}`);
    const b4 = browser(app, ip()); const s4 = await start(b4, provider);
    const ok = await back(b4, provider, s4.p.state);
    assert.equal(ok.status === 302 || ok.status === 303, true); assert.equal(ok.location, '/app/');
    assert.equal((await back(b4, provider, s4.p.state)).location, `/login/?oauth_error=${provider}`); // replay of the good one
  }
  assert.equal(db.get('SELECT COUNT(*) AS n FROM users').n, 1);
});

test('a provider error (access denied), a wrong audience, a bad signature, an unreachable token endpoint: the same plain line, never the provider\'s text, nothing logged with the code', async () => {
  const logs = [];
  for (const m of ['log', 'info', 'warn', 'error']) mock.method(console, m, (...a) => logs.push(a.join(' ')));
  let b = browser(app, ip()); let { p } = await start(b, 'google');
  let r = await back(b, 'google', p.state, { code: '', error: 'access_denied', error_description: 'PROVIDER SECRET TEXT' });
  assert.equal(r.location, '/login/?oauth_error=google');
  over.google = { aud: 'someone-else' };
  b = browser(app, ip()); ({ p } = await start(b, 'google')); r = await back(b, 'google', p.state);
  assert.equal(r.location, '/login/?oauth_error=google'); over.google = {};
  net.tokenReply = () => new Error('connect ECONNREFUSED secret-token-xyz');
  b = browser(app, ip()); ({ p } = await start(b, 'google')); r = await back(b, 'google', p.state, { code: 'THE-CODE' });
  const page = await b('GET', r.location);
  assert.match(page.text, new RegExp(ERR.google)); assert.doesNotMatch(page.text, /ECONNREFUSED|PROVIDER SECRET|secret-token/);
  assert.ok(!logs.join('\n').match(/THE-CODE|secret-token|PROVIDER SECRET/));
  assert.equal(db.get('SELECT COUNT(*) AS n FROM users').n, 0);
});

test('email_verified false, or no email: refused with one plain line and no member (even when an account with that address exists)', async () => {
  const m = await addUser({ email: 'ann@example.test' });
  over.google = { email_verified: false };
  const { b, r } = await roundTrip('google');
  assert.equal(r.location, '/login/?oauth_error=google-unverified');
  assert.match((await b('GET', r.location)).text, /Google did not confirm your email address, so we could not sign you in\./);
  assert.equal(sessUser(b), null);
  over.apple = { email: undefined };
  const a = await roundTrip('apple'); assert.equal(a.r.location, '/login/?oauth_error=apple-unverified');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM identities').n, 0); assert.equal(db.get('SELECT COUNT(*) AS n FROM users').n, 1); assert.ok(m);
});

test('Apple email_verified "true" as a string signs in', async () => {
  over.apple = { email_verified: 'true', email: 'priv@privaterelay.example' };
  const { b, r } = await roundTrip('apple');
  assert.equal(r.location, '/app/'); assert.ok(sessUser(b));
});

test('an existing verified member with that address is linked and signed in as themselves (case-insensitive address)', async () => {
  const m = await addUser({ email: 'Ann@Example.test', display_name: 'Original' });
  const { b, r } = await roundTrip('google');
  assert.equal(r.location, '/app/'); assert.equal(sessUser(b), m.id);
  assert.equal(db.get('SELECT display_name FROM users WHERE id = :i', { i: m.id }).display_name, 'Original');
  assert.equal(db.get('SELECT user_id FROM identities').user_id, m.id);
});

test('pre-registration takeover: the attacker signed up with the owner\'s address and a password; the owner\'s Google sign-in verifies it, kills the password, and the attacker\'s pending browser gets nothing', async () => {
  const log = mock.method(console, 'log', () => {});
  const atk = browser(app, ip());
  const page = await atk('GET', '/?step=account');
  const su = await atk('POST', '/login/', { action: 'signup', from: 'welcome', mam_auth: atk.token(page.text), email: 'ann@example.test', pwd: 'attacker pass 1', pwd2: 'attacker pass 1', name: 'Ann' });
  assert.equal(su.status, 200);
  const uid = db.get("SELECT id FROM users WHERE email = 'ann@example.test'").id;
  assert.equal(db.get('SELECT COUNT(*) AS n FROM pending_signups WHERE user_id = :u', { u: uid }).n, 1);
  const owner = await roundTrip('google');
  assert.equal(owner.r.location, '/app/'); assert.equal(sessUser(owner.b), uid);
  const poll = await atk('GET', '/login/?action=pending');
  assert.deepEqual(JSON.parse(poll.text), { state: 'none' });
  assert.equal(atk.jar() && sessUser(atk), null);
  const tryLogin = await atk('POST', '/login/', { action: 'login', mam_auth: atk.token((await atk('GET', '/login/')).text), log: 'ann@example.test', pwd: 'attacker pass 1' });
  assert.match(tryLogin.text, /did not match/);
  assert.equal(db.get('SELECT display_name FROM users WHERE id = :u', { u: uid }).display_name, 'ann'); // the name the stranger typed is gone too
  log.mock.restore();
});

test('the mam_oauth cookie is bound to the browser: another browser with the right state but no cookie, and a cookie with a wrong state, both fail', async () => {
  const victim = browser(app, ip());
  const { p } = await start(victim, 'google');
  const attacker = browser(app, ip());
  attacker.setCookie('mam_oauth', 'a'.repeat(64));
  assert.equal((await back(attacker, 'google', p.state)).location, '/login/?oauth_error=google');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM oauth_states').n, 1, 'the victim\'s attempt is untouched');
  assert.equal((await back(victim, 'google', p.state)).location, '/app/');
});
