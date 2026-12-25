// The verify link is NEVER on the page of an install whose base address is not this machine, even when it cannot send mail
// (config is read at import: its own process). There it would hand an account on someone else's address to whoever typed it.
import { browser, freshDb, makeApp } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
Object.assign(process.env, { MAM_BASE_URL: 'https://example.test' });
for (const k of ['MAM_SIGNUP_OPEN', 'MAM_FIRST_ADMIN', 'MAM_SMTP_URL', 'MAM_ACCOUNT_MAIL']) delete process.env[k];
await freshDb();
const auth = await import('../../server/lib/auth.js');
const mail = await import('../../server/lib/mail.js');
let app;
before(async () => { app = await makeApp(); });
after(() => app.close());

test('no mail backend, a public base address: the link goes to the log only, the page says "we sent a link"', async () => {
  assert.equal(mail.mailConfigured(), false);
  assert.equal(auth.linkOnPage({ socket: { remoteAddress: '127.0.0.1' }, headers: {} }), false);
  const log = console.log; const lines = []; console.log = (...a) => lines.push(a.join(' '));
  let r, again, plain;
  try {
    const b = browser(app);
    const page = await b('GET', '/');
    r = await b('POST', '/login/', { from: 'welcome', action: 'signup', mam_auth: b.token(page.text), email: 'owner@example.test', pwd: 'password123', pwd2: 'password123' });
    await auth.lastMail;
    again = await b('GET', '/');
    const c = browser(app, '10.0.0.9');
    const lp = await c('GET', '/login/?action=resend');
    plain = await c('POST', '/login/', { action: 'resend', mam_auth: c.token(lp.text), email: 'owner@example.test' });
    await auth.lastMail;
  } finally { console.log = log; }
  for (const t of [r.text, again.text, plain.text]) assert.doesNotMatch(t, /action=verify|wz-confirm|no mail server/);
  assert.match(r.text, /We sent a link to <b>owner@example\.test<\/b>/);
  assert.ok(lines.some((l) => /^MAIL-LINK: https:\/\/example\.test\/login\/\?.*action=verify/.test(l)), 'the operator still finds it in the log');
  const db = await import('../../server/lib/db.js');
  assert.equal(auth.pageLink(db.get('SELECT * FROM users WHERE id = 1'), { socket: { remoteAddress: '127.0.0.1' }, headers: {} }), '');
});
