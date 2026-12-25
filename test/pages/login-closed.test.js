// The login page with signups closed (MAM_SIGNUP_OPEN=0; config is read at import so this is its own process).
import { browser, freshDb, makeApp } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
process.env.MAM_SIGNUP_OPEN = '0';
await freshDb();
let app;
before(async () => { app = await makeApp(); });
after(() => app.close());

test('the sign-in page has no "Create an account" link', async () => {
  const r = await browser(app)('GET', '/login/');
  assert.doesNotMatch(r.text, /Create an account/);
});

test('?action=signup still redirects to the wizard account page (which says sign-ups are closed)', async () => {
  const r = await browser(app)('GET', '/login/?action=signup');
  assert.deepEqual([r.status, r.location], [302, '/?step=account']);
});

test('POST signup is refused and creates no user', async () => {
  const b = browser(app);
  const page = await b('GET', '/login/');
  const r = await b('POST', '/login/', { action: 'signup', mam_auth: b.token(page.text), email: 'x@example.test', pwd: 'password123' });
  assert.match(r.text, /Sign-ups are closed\./);
  assert.equal(b.cookie('mam_pending'), '');
  const db = await import('../../server/lib/db.js');
  assert.equal(db.all('SELECT * FROM users').length, 0);
});
