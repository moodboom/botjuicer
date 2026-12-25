// A fresh install's own defaults (E2 of the layering plan; helpers.js pins the old ones for the rest of the suite, this file takes
// the pins away): the first account on an empty database is an admin, sign-up then closes unless MAM_SIGNUP_OPEN=1, a member without
// a tier of their own is on `unlimited`, and an install without mail on a localhost base address shows the verify link on the page.
import { browser, freshDb, makeApp } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
for (const k of ['MAM_SIGNUP_OPEN', 'MAM_FIRST_ADMIN', 'MAM_TIER_DEFAULT', 'MAM_ACCOUNT_MAIL']) delete process.env[k];
await freshDb();
const db = await import('../../server/lib/db.js');
const auth = await import('../../server/lib/auth.js');
const tiers = await import('../../server/lib/tiers.js');
const { config } = await import('../../server/lib/config.js');
let app;
before(async () => { app = await makeApp(); });
after(() => app.close());

const users = () => db.all('SELECT id, email, role, verified_at FROM users ORDER BY id');
const signup = async (b, email) => {
  const page = await b('GET', '/');
  return b('POST', '/login/', { from: 'welcome', action: 'signup', mam_auth: b.token(page.text), email, pwd: 'password123', pwd2: 'password123' });
};
const LINK = /<a class="bp-ask-btn wz-go" id="wz-confirm" href="(http:\/\/localhost:3000\/login\/\?[^"]*action=verify[^"]*)"/;
let first; // the browser that makes the first account
const LOCAL = { socket: { remoteAddress: '127.0.0.1' }, headers: {} }; // a request from this machine itself

test('an empty database: sign-up is open (nothing set), the mode is auto', async () => {
  assert.equal(config.signupMode, 'auto');
  assert.equal(config.firstAdmin, true);
  assert.equal(auth.signupOpen(), true);
  first = browser(app, '127.0.0.1'); // the person at this machine
  const r = await first('GET', '/');
  assert.match(r.text, /"signupOpen":true/);
  assert.match(r.text, /name="email"/);
  assert.match((await browser(app)('GET', '/login/')).text, /Create an account/);
});

test('the first account is an admin on the unlimited tier; with no mail on localhost its verify link is on the page', async () => {
  assert.equal(auth.linkOnPage(LOCAL), true);
  const r = await signup(first, 'owner@example.test');
  assert.deepEqual(users().map((u) => [u.email, u.role, u.verified_at]), [['owner@example.test', 'admin', null]]);
  assert.equal(tiers.defaultTier(), 'unlimited');
  assert.equal(tiers.tierOf(1).name, 'unlimited');
  assert.match(r.text, /This install has no mail server/);
  assert.match(r.text, LINK);
  assert.doesNotMatch(r.text, /We sent a link/);
  assert.match(r.text, /"signupOpen":true[^<]*"part":"b"/, 'the browser that made the account still gets its confirm step');
});

test('sign-up is closed from then on: the page says so, a POST makes no account, the login page offers none', async () => {
  assert.equal(auth.signupOpen(), false);
  const other = browser(app, '10.0.0.2');
  const page = await other('GET', '/');
  assert.match(page.text, /Sign-ups are closed\./);
  assert.match(page.text, /"signupOpen":false/);
  assert.doesNotMatch(page.text, /action=verify/);
  const r = await other('POST', '/login/', { from: 'welcome', action: 'signup', mam_auth: other.token(page.text), email: 'second@example.test', pwd: 'password123', pwd2: 'password123' });
  assert.match(r.text, /Sign-ups are closed\./);
  assert.equal(users().length, 1);
  assert.doesNotMatch((await other('GET', '/login/')).text, /Create an account/);
});

test('the first browser comes back to its confirm step with a working link; the link signs it in and the account is verified', async () => {
  const again = await first('GET', '/');
  const link = LINK.exec(again.text)?.[1];
  assert.ok(link, 'the reloaded page shows the link again');
  assert.doesNotMatch(again.text, /Send it again/, 'nothing to send: the page shows the link instead of the button');
  const form = await first('GET', '/login/?action=resend'); // the route still answers (an older page, a hand-made request)
  const sent = await first('POST', '/login/', { from: 'welcome', action: 'resend', mam_auth: first.token(form.text) });
  const newer = LINK.exec(sent.text)?.[1];
  assert.ok(newer && newer !== link, '"send it again" has no mail to send: it shows a new link');
  const u = new URL(newer.replace(/&amp;/g, '&'));
  const done = await first('GET', u.pathname + u.search);
  assert.equal(done.status, 302);
  assert.match(done.location, /\/app\/$/);
  assert.ok(users()[0].verified_at > 0);
  assert.ok(first.jar(), 'signed in');
  const stale = new URL(link.replace(/&amp;/g, '&'));
  assert.equal((await browser(app, '10.0.0.3')('GET', stale.pathname + stale.search)).status, 200, 'the older link no longer verifies');
});

test('MAM_SIGNUP_OPEN=1 keeps sign-up open after the first account; the second account is a plain member', async () => {
  process.env.MAM_SIGNUP_OPEN = '1';
  assert.equal(auth.signupOpen(), true);
  const b = browser(app, '127.0.0.4'); // this machine: the page shows the link
  const r = await signup(b, 'second@example.test');
  assert.match(r.text, LINK);
  assert.deepEqual(users().map((u) => [u.email, u.role]), [['owner@example.test', 'admin'], ['second@example.test', 'member']]);
  process.env.MAM_SIGNUP_OPEN = '0';
  assert.equal(auth.signupOpen(), false);
  delete process.env.MAM_SIGNUP_OPEN;
});

// "the base address is localhost" is a setting; where the request came from is a fact.
test('linkOnPage: only a request from this machine: a loopback peer with no proxy header, or the edge of a stack published on loopback (MAM_EDGE_BIND); never a network peer, a workspace, or a header', () => {
  const from = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });
  for (const a of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.equal(auth.linkOnPage(from(a)), true, a);
  for (const a of ['192.168.1.50', '10.0.0.7', '172.18.0.4', '203.0.113.9', '::ffff:192.168.1.50', '', undefined]) assert.equal(auth.linkOnPage(from(a)), false, String(a));
  assert.equal(auth.linkOnPage(undefined), false);
  assert.equal(auth.linkOnPage(from('192.168.1.50', { host: 'localhost:3000', 'x-forwarded-for': '127.0.0.1' })), false); // what the visitor writes never counts
  assert.equal(auth.linkOnPage(from('127.0.0.1', { 'x-forwarded-for': '203.0.113.9' })), false); // a proxy on this machine passes somebody on
  process.env.MAM_EDGE_BIND = '127.0.0.1'; // the compose stack of deploy/local/up.sh: the edge's port is on loopback only
  try {
    assert.equal(auth.linkOnPage(from('172.18.0.4', { 'x-forwarded-for': '172.18.0.1' })), true); // the edge container
    assert.equal(auth.linkOnPage(from('172.29.0.3')), true); // the edge's address on the sandbox bridge
    assert.equal(auth.linkOnPage(from('172.29.0.9')), false); // a workspace calling the app directly
    assert.equal(auth.linkOnPage(from('172.29.17.2')), false);
    assert.equal(auth.linkOnPage(from('203.0.113.9')), false);
    process.env.MAM_EDGE_BIND = '0.0.0.0'; // published on the network
    assert.equal(auth.linkOnPage(from('172.18.0.4')), false);
  } finally { delete process.env.MAM_EDGE_BIND; }
});

test('reached over the network (a peer that is not this machine), the localhost install\'s pages never carry the confirm link: sign-up closed page, "Send it again", the resend form', async () => {
  process.env.MAM_SIGNUP_OPEN = '1';
  try {
    const lan = browser(app, '192.168.1.50');
    const r = await signup(lan, 'lan@example.test');
    assert.match(r.text, /We sent a link to <b>lan@example\.test<\/b>/);
    assert.doesNotMatch(r.text, /action=verify|wz-confirm|no mail server/);
    assert.doesNotMatch((await lan('GET', '/')).text, /action=verify|wz-confirm/); // the reloaded confirm step
    const page = await lan('GET', '/login/?action=resend');
    const again = await lan('POST', '/login/', { action: 'resend', mam_auth: lan.token(page.text), email: 'lan@example.test' });
    assert.doesNotMatch(again.text, /action=verify|no mail server/);
    assert.match(again.text, /a new link is on its way/);
    // the same account from this machine: the link is shown
    const here = browser(app, '127.0.0.1');
    const p2 = await here('GET', '/login/?action=resend');
    assert.match((await here('POST', '/login/', { action: 'resend', mam_auth: here.token(p2.text), email: 'lan@example.test' })).text, /action=verify/);
  } finally { delete process.env.MAM_SIGNUP_OPEN; }
});

test('an install that can send mail never shows the link, localhost or not', async () => {
  process.env.MAM_SIGNUP_OPEN = '1';
  process.env.MAM_ACCOUNT_MAIL = 'http-relay'; // a configured backend (its own settings are missing here: the send fails and is logged)
  const err = console.error; console.error = () => {};
  try {
    assert.equal(auth.linkOnPage(LOCAL), false);
    const r = await signup(browser(app, '10.0.0.5'), 'third@example.test');
    await auth.lastMail;
    assert.match(r.text, /We sent a link to <b>third@example\.test<\/b>/);
    assert.doesNotMatch(r.text, /action=verify|wz-confirm|no mail server/);
    assert.equal(auth.pageLink(users()[2], LOCAL), '');
    process.env.MAM_ACCOUNT_MAIL = 'smtp'; // the operator's word that links belong in the log: not on the page either
    assert.equal(auth.linkOnPage(LOCAL), false);
  } finally { console.error = err; delete process.env.MAM_ACCOUNT_MAIL; delete process.env.MAM_SIGNUP_OPEN; }
});

test('MAM_FIRST_ADMIN=0: the first account of an empty database is a member unless MAM_ADMIN_EMAILS names it', async () => {
  await freshDb('first-admin-off.sqlite');
  process.env.MAM_FIRST_ADMIN = '0';
  try {
    assert.equal(auth.createUser('a@example.test', 'A', auth.unusablePassword(), true).role, 'member');
  } finally { delete process.env.MAM_FIRST_ADMIN; }
  await freshDb('first-admin-on.sqlite');
  assert.equal(auth.createUser('a@example.test', 'A', auth.unusablePassword(), true).role, 'admin'); // also the first sign-in with Google / Apple: the same function
  assert.equal(auth.createUser('b@example.test', 'B', auth.unusablePassword(), true).role, 'member');
});
