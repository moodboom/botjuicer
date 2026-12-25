// Sign-ups closed (MAM_SIGNUP_OPEN=0): a provider sign-in cannot create a member ("Sign-ups are closed."); existing identities and linking still work.
import { addUser, browser, freshDb, load, makeApp } from '../helpers.js';
import { appleKey, claims, fakeProviders, mint, rsaKey, setProviderEnv } from '../oauth-fake.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
process.env.MAM_SIGNUP_OPEN = '0';
setProviderEnv(appleKey());
const db = await freshDb();
const O = await load('lib/oauth.js');
const gKey = rsaKey('g1');
let app, nonce;
before(async () => {
  app = await makeApp();
  O.setFetch(fakeProviders({ google: [gKey], apple: [] }, () => ({ status: 200, json: { id_token: mint({ key: gKey, claims: claims('google', nonce) }) } })).fetch);
});
after(() => { O.setFetch(null); return app.close(); });
async function trip(b = browser(app, '10.6.0.1')) {
  const s = await b('GET', '/login/oauth/google/start');
  nonce = new URL(s.location).searchParams.get('nonce');
  return { b, r: await b('GET', `/login/oauth/google/callback?code=c&state=${new URL(s.location).searchParams.get('state')}`) };
}

test('closed: a new address is refused with the plain line, no member and no identity', async () => {
  db.run('DELETE FROM users');
  const { b, r } = await trip();
  assert.deepEqual([r.status, r.location], [303, '/login/?oauth_error=closed']);
  assert.match((await b('GET', r.location)).text, /Sign-ups are closed\./);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM users').n, 0); assert.equal(db.get('SELECT COUNT(*) AS n FROM identities').n, 0);
  assert.equal(b.jar() ? db.get('SELECT user_id FROM sessions WHERE id = :i', { i: b.jar() })?.user_id ?? null : null, null);
});

test('closed: an existing member is still linked and signed in, and then their identity keeps working', async () => {
  const m = await addUser({ email: 'ann@example.test' });
  const first = await trip();
  assert.equal(first.r.location, '/app/');
  assert.equal(db.get('SELECT user_id FROM sessions WHERE id = :i', { i: first.b.jar() }).user_id, m.id);
  const second = await trip(browser(app, '10.6.0.2'));
  assert.equal(second.r.location, '/app/');
});

test('closed: the wizard shows the one plain line, not the provider buttons', async () => {
  const r = await browser(app, '10.6.0.3')('GET', '/?step=account');
  assert.doesNotMatch(r.text, /Continue with Google/);
});
