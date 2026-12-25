// The cookie attributes on https: mam_oauth Secure, SameSite=None for Apple (it returns by a cross-site POST), Lax for Google; mam_2fa Secure + Lax.
import { addUser, browser, freshDb, load, makeApp } from '../helpers.js';
import { appleKey, claims, fakeProviders, mint, rsaKey, setProviderEnv } from '../oauth-fake.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
process.env.MAM_BASE_URL = 'https://mam.example.test';
setProviderEnv(appleKey());
const db = await freshDb();
const O = await load('lib/oauth.js');
const S = await load('lib/twostep.js');
const gKey = rsaKey('g1'), aKey = rsaKey('a1');
let app, nonce;
before(async () => {
  app = await makeApp();
  O.setFetch(fakeProviders({ google: [gKey], apple: [aKey] }, (p) => ({ status: 200, json: { id_token: mint({ key: p === 'google' ? gKey : aKey, claims: claims(p, nonce) }) } })).fetch);
});
after(() => { O.setFetch(null); return app.close(); });

test('redirect URIs and authorize URLs use the https base URL', async () => {
  assert.equal(O.redirectUri('apple'), 'https://mam.example.test/login/oauth/apple/callback');
  const r = await browser(app, '10.5.0.1')('GET', '/login/oauth/apple/start');
  assert.equal(new URL(r.location).searchParams.get('redirect_uri'), 'https://mam.example.test/login/oauth/apple/callback');
});

test('mam_oauth: Secure on https; SameSite=None for Apple, Lax for Google; the same attributes clear it again', async () => {
  const b = browser(app, '10.5.0.2');
  const g = await b('GET', '/login/oauth/google/start'), a = await b('GET', '/login/oauth/apple/start');
  const cg = g.cookies.find((c) => c.name === 'mam_oauth'), ca = a.cookies.find((c) => c.name === 'mam_oauth');
  assert.deepEqual([cg.secure, cg.httpOnly, cg.sameSite, cg.path, cg.maxAge], [true, true, 'Lax', '/login/oauth', 600]);
  assert.deepEqual([ca.secure, ca.httpOnly, ca.sameSite, ca.path, ca.maxAge], [true, true, 'None', '/login/oauth', 600]);
  nonce = new URL(a.location).searchParams.get('nonce');
  const cb = await b('POST', '/login/oauth/apple/callback', { code: 'c', state: new URL(a.location).searchParams.get('state') });
  const cleared = cb.cookies.find((c) => c.name === 'mam_oauth');
  assert.deepEqual([cleared.value, cleared.secure, cleared.sameSite, cleared.path], ['', true, 'None', '/login/oauth']);
  const sess = cb.cookies.find((c) => c.name === 'mam_sess');
  assert.deepEqual([sess.secure, sess.httpOnly, sess.sameSite], [true, true, 'Lax']);
});

test('mam_2fa: HttpOnly, Secure, SameSite=Lax, path /login, 5 minutes; the first factor (Google) leaves only an anonymous session', async () => {
  await freshDb();
  const u = await addUser({ email: 'ann@example.test' });
  const T = await load('lib/totp.js'), { unseal } = await load('lib/seal.js');
  S.begin(u);
  S.confirm(u.id, T.totp(T.unbase32(unseal(db.get('SELECT totp_secret FROM users WHERE id = :i', { i: u.id }).totp_secret)), Date.now() / 1000));
  const b = browser(app, '10.5.0.3');
  const s = await b('GET', '/login/oauth/google/start');
  nonce = new URL(s.location).searchParams.get('nonce');
  const r = await b('GET', `/login/oauth/google/callback?code=c&state=${new URL(s.location).searchParams.get('state')}`);
  assert.deepEqual([r.status, r.location], [303, '/login/?action=2fa']);
  const c = r.cookies.find((x) => x.name === 'mam_2fa');
  assert.match(c.value, /^[0-9a-f]{64}$/);
  assert.deepEqual([c.httpOnly, c.secure, c.sameSite, c.path, c.maxAge], [true, true, 'Lax', '/login', 300]);
  assert.equal(b.jar() ? db.get('SELECT user_id FROM sessions WHERE id = :i', { i: b.jar() })?.user_id ?? null : null, null);
});
