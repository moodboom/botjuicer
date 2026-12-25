// The public welcome wizard (server/pages/welcome.js): anonymous `/` is the new-account path only; the signup, the pending-signup cookie
// and the `action=pending` poll (pages/login.js); returning members sign in on the stand-alone /login/ page.
import { addUser, browser, client, freshDb, makeApp, sessionFor, load } from '../helpers.js';
import { test, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const db = await freshDb();
const auth = await load('lib/auth.js');
let app, log, n = 0;
const ip = () => `10.2.${Math.floor(++n / 250)}.${n % 250}`;
before(async () => { app = await makeApp(); });
after(() => app.close());
beforeEach(() => { mock.restoreAll(); log = mock.method(console, 'log', () => {}); });
const PW = 'correct horse 1';
const sha = (s) => createHash('sha256').update(s).digest('hex');
const links = () => log.mock.calls.filter((c) => String(c.arguments[0]).startsWith('MAIL-LINK')).map((c) => new URL(c.arguments[0].slice(11)));
const wiz = async (b, fields) => {
  const page = await b('GET', '/');
  return b('POST', '/login/', { from: 'welcome', mam_auth: b.token(page.text), ...(fields.pwd ? { pwd2: fields.pwd } : {}), ...fields });
};
const pend = async (b) => { const r = await b('GET', '/login/?action=pending'); return { ...r, json: JSON.parse(r.text) }; };
// A browser that has just created an account through the wizard form.
async function signedUp(email) {
  const b = browser(app, ip());
  const r = await wiz(b, { action: 'signup', email, name: 'Wiz', pwd: PW });
  return { b, r, link: links().at(-1) };
}

test('anonymous / serves the wizard: 200, no-store, upper-cased brand, token, honeypot, signup fields, NO sign-in form, no member data', async () => {
  const r = await browser(app, ip())('GET', '/');
  assert.equal(r.status, 200);
  assert.equal(r.headers['cache-control'], 'no-store, max-age=0');
  assert.match(r.text, /<title>MY AI MIND<\/title>/);
  assert.match(r.text, /"brand":"my AI mind"/);
  assert.match(r.text, /"step":"welcome","part":"a"/);
  assert.match(r.text, /name="mam_auth" value="[a-zA-Z0-9]{20}"/);
  assert.match(r.text, /name="from" value="welcome"/);
  assert.match(r.text, /name="website"[^>]*tabindex="-1"/);
  assert.match(r.text, /name="name"/); assert.match(r.text, /name="password"[^>]*minlength="8"/); assert.match(r.text, /name="password_confirmation"[^>]*autocomplete="new-password"/);
  assert.match(r.text, /id="wz-corner" href="\/login\/"/); // the corner link is the stand-alone sign-in page
  assert.doesNotMatch(r.text, /name="log"|I already have an account|id="wz-login"/);
  assert.doesNotMatch(r.text, /BP_BOOT|id="bp-app"|bpRevealApp|mam_signed_in/);
});

test('?step=account opens on the account page; ?loggedout and ?mode=login are no longer states', async () => {
  const b = browser(app, ip());
  assert.match((await b('GET', '/?step=account')).text, /"step":"account","part":"a"[^}]*"forced":true/);
  const o = await b('GET', '/?loggedout=1&mode=login');
  assert.match(o.text, /"step":"welcome"/);
  assert.doesNotMatch(o.text, /You are signed out/);
});

test('signed in: / goes to /app/; anonymous /app/ goes to /login/ with redirect_to', async () => {
  const c = client(app, await sessionFor(await addUser()));
  const r = await c('GET', '/');
  assert.deepEqual([r.status, r.headers.location], [302, '/app/']);
  assert.match((await c('GET', '/app/')).body, /id="bp-app"/);
  const a = await browser(app, ip())('GET', '/app/');
  assert.deepEqual([a.status, a.location], [302, 'http://localhost:3000/login/?redirect_to=http%3A%2F%2Flocalhost%3A3000%2Fapp%2F']);
});

test('/login/?action=signup redirects to /?step=account', async () => {
  const r = await browser(app, ip())('GET', '/login/?action=signup&redirect_to=%2Fapp%2F');
  assert.deepEqual([r.status, r.location], [302, '/?step=account']);
});

test('signup through the wizard: part b (email, send again), a pending cookie with the right attributes, only its sha256 stored', async () => {
  const { b, r } = await signedUp('w1@example.test');
  assert.equal(r.status, 200);
  assert.match(r.text, /"step":"account","part":"b","email":"w1@example\.test"/);
  assert.match(r.text, /We sent a link to <b>w1@example\.test<\/b>\. Open it to continue\./);
  assert.match(r.text, /Send it again/);
  assert.doesNotMatch(r.text, /name="email"|name="password"/); // part a is done and the resend form types no address again
  const c = r.cookies.find((x) => x.name === 'mam_pending');
  assert.match(c.value, /^[0-9a-f]{64}$/);
  assert.deepEqual([c.httpOnly, c.sameSite, c.path, c.maxAge, !!c.secure], [true, 'Lax', '/', 2 * 24 * 3600, false]);
  const row = db.get('SELECT * FROM pending_signups WHERE hash = :h', { h: sha(c.value) });
  assert.equal(row.user_id, db.get("SELECT id FROM users WHERE email = 'w1@example.test'").id);
  assert.ok(Math.abs(row.expires_at - (Math.floor(Date.now() / 1000) + 2 * 24 * 3600)) < 5);
  assert.equal(db.all('SELECT * FROM pending_signups WHERE hash = :h', { h: c.value }).length, 0); // the id itself is never stored
  assert.equal(b.cookie('mam_pending'), c.value);
  assert.ok(!JSON.stringify(log.mock.calls).includes(c.value)); // never logged
});

test('a browser holding the pending cookie gets / on part b again (a reload keeps its place)', async () => {
  const { b } = await signedUp('w1b@example.test');
  assert.match((await b('GET', '/')).text, /"step":"account","part":"b","email":"w1b@example\.test"/);
  assert.match((await browser(app, ip())('GET', '/')).text, /"step":"welcome","part":"a"/);
});

test('action=pending: none without a cookie, with a junk or unknown one; waiting (masked) for an unverified account', async () => {
  const b0 = browser(app, ip());
  assert.deepEqual((await pend(b0)).json, { state: 'none' });
  assert.equal((await pend(b0)).headers['cache-control'], 'no-store, max-age=0');
  b0.setCookie('mam_pending', 'x'); assert.deepEqual((await pend(b0)).json, { state: 'none' });
  b0.setCookie('mam_pending', 'a'.repeat(64)); assert.deepEqual((await pend(b0)).json, { state: 'none' });
  const { b } = await signedUp('waiter@example.test');
  const w = await pend(b);
  assert.deepEqual(w.json, { state: 'waiting', email: 'w***@example.test' });
  assert.equal(b.jar() !== '' && db.get('SELECT user_id FROM sessions WHERE id = :i', { i: b.jar() }).user_id, null); // still only the anonymous session
  assert.ok(!w.cookies.some((c) => c.name === 'mam_sess' && c.value && db.get('SELECT user_id FROM sessions WHERE id = :i', { i: c.value })?.user_id));
});

// the browser that OPENS the link is the one signed in. The sign-up browser may be a stranger who typed
// somebody else's address: its pending row ends with the verification, its poll signs nobody in.
test('the verify link opened in ANOTHER browser signs THAT browser in; the sign-up browser\'s pending row is gone and its poll answers none, with no session', async () => {
  const { b, link } = await signedUp('hand2@example.test');
  const uid = db.get("SELECT id FROM users WHERE email = 'hand2@example.test'").id;
  const other = browser(app, ip());
  const v = await other('GET', link.pathname + link.search);
  assert.deepEqual([v.status, v.location], [302, '/app/']);
  assert.equal(db.get('SELECT user_id FROM sessions WHERE id = :i', { i: other.jar() }).user_id, uid);
  assert.equal(db.all('SELECT * FROM pending_signups WHERE user_id = :u', { u: uid }).length, 0);
  const p = await pend(b);
  assert.deepEqual(p.json, { state: 'none' });
  assert.equal(db.get('SELECT user_id FROM sessions WHERE id = :i', { i: b.jar() }).user_id, null); // still only the anonymous session
  assert.equal(db.all('SELECT * FROM sessions WHERE user_id = :u', { u: uid }).length, 1);
});

test('action=pending: an account the OPERATOR verified (cli.js verify) -> the sign-up browser is signed in, once; the row and cookie go', async () => {
  const { b } = await signedUp('hand@example.test');
  db.run("UPDATE users SET verified_at = unixepoch() WHERE email = 'hand@example.test'");
  const p = await pend(b);
  assert.deepEqual(p.json, { state: 'verified' });
  const s = db.get('SELECT * FROM sessions WHERE id = :i', { i: b.jar() });
  assert.equal(s.user_id, db.get("SELECT id FROM users WHERE email = 'hand@example.test'").id);
  assert.equal(b.cookie('mam_pending'), ''); // cleared
  assert.equal((await b('GET', '/app/')).status, 200); // a normal session: the app opens
  assert.equal(db.all("SELECT * FROM pending_signups WHERE user_id = :u", { u: s.user_id }).length, 0);
  // single use: replaying the old cookie in a fresh browser finds nothing
  assert.deepEqual((await pend(browser(app, ip()))).json, { state: 'none' });
});

test('action=pending: single use (a copied cookie signs in nobody the second time)', async () => {
  const { b } = await signedUp('once@example.test');
  const cookie = b.cookie('mam_pending');
  db.run("UPDATE users SET verified_at = unixepoch() WHERE email = 'once@example.test'");
  assert.deepEqual((await pend(b)).json, { state: 'verified' });
  const thief = browser(app, ip()); thief.setCookie('mam_pending', cookie);
  const t = await pend(thief);
  assert.deepEqual(t.json, { state: 'none' });
  assert.equal(thief.jar(), '');
});

test('action=pending: an expired pending row is none and is deleted; a cookie never reveals another account', async () => {
  const { b } = await signedUp('old@example.test');
  db.run('UPDATE pending_signups SET expires_at = :t WHERE hash = :h', { t: Math.floor(Date.now() / 1000) - 5, h: sha(b.cookie('mam_pending')) });
  assert.deepEqual((await pend(b)).json, { state: 'none' });
  assert.equal(db.all('SELECT * FROM pending_signups WHERE hash = :h', { h: sha(b.cookie('mam_pending')) }).length, 0);
  const x = await signedUp('xa@example.test'), y = await signedUp('yb@example.test');
  assert.equal((await pend(x.b)).json.email, 'x***@example.test');
  assert.equal((await pend(y.b)).json.email, 'y***@example.test');
});

test('action=pending: an unverified account is never signed in, whatever the cookie', async () => {
  const { b } = await signedUp('never@example.test');
  for (let i = 0; i < 3; i++) assert.equal((await pend(b)).json.state, 'waiting');
  const uid = db.get("SELECT id FROM users WHERE email = 'never@example.test'").id;
  assert.equal(db.all('SELECT * FROM sessions WHERE user_id = :u', { u: uid }).length, 0);
  assert.equal(db.get("SELECT verified_at FROM users WHERE id = :u", { u: uid }).verified_at, null);
});

test('action=pending is rate limited per IP: 60 a minute, then 429', async () => {
  const b = browser(app, '10.9.9.9');
  for (let i = 0; i < 60; i++) assert.equal((await b('GET', '/login/?action=pending')).status, 200, String(i));
  const r = await b('GET', '/login/?action=pending');
  assert.equal(r.status, 429);
  assert.deepEqual(JSON.parse(r.text), { error: 'Too many requests.' });
  assert.equal((await browser(app, '10.9.9.10')('GET', '/login/?action=pending')).status, 200); // another IP is unaffected
});

test('send it again uses the pending cookie (no address typed); without one it says the sign-up ended', async () => {
  const { b } = await signedUp('again@example.test');
  const before = links().length;
  const r = await wiz(b, { action: 'resend' });
  assert.match(r.text, /"part":"b","email":"again@example\.test"/);
  assert.match(r.text, /A new link is on its way\./);
  assert.equal(links().length, before + 1);
  assert.equal(links().at(-1).searchParams.get('uid'), String(db.get("SELECT id FROM users WHERE email = 'again@example.test'").id));
  // a typed address is ignored: nobody else's mailbox can be targeted from here
  await auth.signup('victim@example.test', PW);
  const k = links().length;
  await wiz(b, { action: 'resend', email: 'victim@example.test' });
  assert.equal(links().at(-1).searchParams.get('uid'), String(db.get("SELECT id FROM users WHERE email = 'again@example.test'").id));
  assert.equal(links().length, k + 1);
  const bare = await wiz(browser(app, ip()), { action: 'resend', email: 'again@example.test' });
  assert.match(bare.text, /"part":"a"/);
  assert.match(bare.text, /That sign-up has ended/);
  assert.equal(links().length, k + 1);
});

test('verify link in the SAME browser: signed in, pending row and cookie cleared, lands in the app', async () => {
  const { b, link } = await signedUp('same@example.test');
  const v = await b('GET', link.pathname + link.search);
  assert.deepEqual([v.status, v.location], [302, '/app/']);
  assert.equal(db.all('SELECT * FROM pending_signups').filter((r) => r.user_id === db.get("SELECT id FROM users WHERE email = 'same@example.test'").id).length, 0);
  assert.equal(b.cookie('mam_pending'), '');
  assert.match((await b('GET', '/app/')).text, /id="bp-app"/);
  assert.deepEqual((await pend(b)).json, { state: 'none' });
});

test('signup validation errors come back on part a with the message inline, values kept, and no pending cookie', async () => {
  const b = browser(app, ip());
  const r = await wiz(b, { action: 'signup', email: 'w2@example.test', name: 'Two', pwd: 'short' });
  assert.equal(r.status, 200);
  assert.match(r.text, /"step":"account","part":"a"/);
  assert.match(r.text, /class="wz-msg err"[^>]*>Use a password of at least 8/);
  assert.match(r.text, /value="w2@example\.test"/);
  assert.equal(b.cookie('mam_pending'), '');
  await auth.signup('taken@example.test', PW);
  const mm = await wiz(browser(app, ip()), { action: 'signup', email: 'mm@example.test', pwd: PW, pwd2: PW + 'x' }); // typed twice, must match
  assert.match(mm.text, /The two passwords do not match\./);
  assert.equal(db.get('SELECT id FROM users WHERE email = :e', { e: 'mm@example.test' }), undefined);
  const t = await wiz(browser(app, ip()), { action: 'signup', email: 'taken@example.test', pwd: PW });
  assert.match(t.text, /class="wz-msg err"[^>]*>An account already uses that email/);
});

test('a bad token or a filled honeypot is refused inline and creates nothing', async () => {
  const b = browser(app, ip());
  const r = await b('POST', '/login/', { from: 'welcome', action: 'signup', mam_auth: 'nope', email: 'bad@example.test', pwd: PW });
  assert.match(r.text, /"part":"a"/);
  assert.match(r.text, /expired/);
  const page = await b('GET', '/');
  const h = await b('POST', '/login/', { action: 'signup', mam_auth: b.token(page.text), website: 'x', email: 'bad@example.test', pwd: PW });
  assert.match(h.text, /expired/);
  assert.equal(db.all("SELECT * FROM users WHERE email = 'bad@example.test'").length, 0);
  assert.equal(b.cookie('mam_pending'), '');
});

test('the stand-alone login page keeps sign-in, errors inline and a quiet Create an account link; old action links work', async () => {
  await auth.signup('w3@example.test', PW);
  const verify = links().at(-1);
  auth.verifyEmail(verify.searchParams.get('uid'), verify.searchParams.get('token'));
  const b = browser(app, ip());
  const page = await b('GET', '/login/');
  assert.match(page.text, /<a href="\/">Create an account<\/a>/);
  const bad = await b('POST', '/login/', { action: 'login', mam_auth: b.token(page.text), log: 'w3@example.test', pwd: 'wrong wrong' });
  assert.match(bad.text, /<title>Sign in/); assert.match(bad.text, /class="msg err"/);
  const ok = await b('POST', '/login/', { action: 'login', mam_auth: b.token(page.text), log: 'w3@example.test', pwd: PW });
  assert.deepEqual([ok.status, ok.location], [302, '/app/']);
  for (const q of ['action=lost', 'action=resend']) assert.equal((await browser(app, ip())('GET', `/login/?${q}`)).status, 200, q);
  assert.match((await browser(app, ip())('GET', '/login/?action=verify&uid=999&token=zzz')).text, /invalid or has expired/);
});

test('the in-app wizard has no replay and no intro pages (static check of app.js)', async () => {
  const { readFileSync } = await import('node:fs');
  const { spaSource } = await import('../spa-src.js');
  const js = spaSource();
  assert.doesNotMatch(js, /Replay the intro|replay:\s*true|wizard\/reset|mam_signed_in/);
  assert.match(js, /W\.account\(\{ parts:/);
});
