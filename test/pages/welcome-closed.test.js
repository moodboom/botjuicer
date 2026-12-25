// The public welcome wizard with signups closed (MAM_SIGNUP_OPEN=0; config is read at import so this is its own process).
import { browser, freshDb, makeApp } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
process.env.MAM_SIGNUP_OPEN = '0';
process.env.MAM_BRAND = 'BotJuicer';
await freshDb();
let app;
before(async () => { app = await makeApp(); });
after(() => app.close());

test('the account page is one plain closed line and a Sign in button to /login/; the brand is upper-cased', async () => {
  const r = await browser(app)('GET', '/');
  assert.match(r.text, /<title>BOTJUICER<\/title>/);
  assert.match(r.text, /Sign-ups are closed\./);
  assert.match(r.text, /<a class="bp-ask-btn wz-go" href="\/login\/"[^>]*>Sign in<\/a>/);
  assert.doesNotMatch(r.text, /name="password"|name="email"|name="log"/);
  assert.match(r.text, /"signupOpen":false/);
});

test('a signup POST from the wizard is refused on the closed page and creates no user and no pending cookie', async () => {
  const b = browser(app);
  const page = await b('GET', '/');
  const r = await b('POST', '/login/', { from: 'welcome', action: 'signup', mam_auth: b.token(page.text), email: 'x@example.test', pwd: 'password123' });
  assert.match(r.text, /Sign-ups are closed\./);
  assert.match(r.text, /"signupOpen":false/);
  assert.equal(b.cookie('mam_pending'), '');
  const db = await import('../../server/lib/db.js');
  assert.equal(db.all('SELECT * FROM users').length, 0);
});
