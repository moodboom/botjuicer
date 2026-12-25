// Account mail in the core alone (MAM_MODULES=none, no module outside the tree): sign-up and forgot-password go out through plain
// SMTP (MAM_SMTP_URL), and the routes of the mail modules are not there. The SMTP server is a few lines on 127.0.0.1: nothing leaves.
import { addUser, browser, client, freshDb, makeApp, sessionFor, withModules } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';

// The least SMTP that nodemailer needs: no TLS, no auth; every accepted message is kept as {from, to, data}.
const got = [];
const smtp = createServer((sock) => {
  let buf = '', data = null, msg = { to: [] };
  sock.write('220 test ESMTP\r\n');
  sock.on('error', () => {});
  sock.on('data', (d) => {
    buf += d;
    for (;;) {
      if (data !== null) {
        const end = buf.indexOf('\r\n.\r\n');
        if (end < 0) return;
        got.push({ ...msg, data: buf.slice(0, end) }); buf = buf.slice(end + 5); data = null; msg = { to: [] };
        sock.write('250 queued\r\n');
        continue;
      }
      const nl = buf.indexOf('\r\n');
      if (nl < 0) return;
      const line = buf.slice(0, nl); buf = buf.slice(nl + 2);
      if (/^EHLO|^HELO/i.test(line)) sock.write('250 test\r\n');
      else if (/^MAIL FROM:/i.test(line)) { msg.from = /<([^>]*)>/.exec(line)?.[1]; sock.write('250 ok\r\n'); }
      else if (/^RCPT TO:/i.test(line)) { msg.to.push(/<([^>]*)>/.exec(line)?.[1]); sock.write('250 ok\r\n'); }
      else if (/^DATA/i.test(line)) { data = ''; sock.write('354 go\r\n'); }
      else if (/^QUIT/i.test(line)) { sock.end('221 bye\r\n'); return; }
      else sock.write('250 ok\r\n');
    }
  });
});
await new Promise((r) => smtp.listen(0, '127.0.0.1', r));
process.env.MAM_SMTP_URL = `smtp://127.0.0.1:${smtp.address().port}`; // read by config.js at import: before anything loads it
process.env.MAM_MAIL_FROM = 'Core <core@example.test>';
delete process.env.MAM_ACCOUNT_MAIL;
delete process.env.MAM_MODULE_DIRS;

const db = await freshDb();
const undo = await withModules('none');
let app, u;
before(async () => { app = await makeApp(); u = await addUser(); });
after(async () => { await app.close(); undo(); smtp.close(); });
// the app does not wait for the mail before it answers: wait until the server holds n messages
const arrived = async (n) => { for (let i = 0; i < 400 && got.length < n; i++) await new Promise((r) => setTimeout(r, 25)); return got.length; };
// the mail's text, soft line breaks of quoted-printable undone
const text = (m) => m.data.replace(/=\r\n/g, '').replace(/=3D/g, '=');

test('no mail module: ses/feedback and relay/account-mail answer 404, signed in and anonymous, also with a bearer', async () => {
  const c = client(app, await sessionFor(u)), anon = client(app, null);
  for (const p of ['ses/feedback', 'relay/account-mail']) {
    for (const who of [c, anon]) assert.deepEqual([p, (await who('POST', `/api/bp/v1/${p}`, {})).status], [p, 404]);
    assert.equal((await anon('POST', `/api/bp/v1/${p}`, {}, { headers: { authorization: `Bearer ${'k'.repeat(40)}` } })).status, 404);
  }
});

test('sign-up: the confirmation mail goes out through SMTP, From the configured sender, and its link confirms the account', async () => {
  const b = browser(app, '10.9.1.1');
  const page = await b('GET', '/');
  const r = await b('POST', '/login/', { from: 'welcome', mam_auth: b.token(page.text), action: 'signup', email: 'solo@example.test', name: 'Solo', pwd: 'correct horse 1', pwd2: 'correct horse 1' });
  assert.equal(r.status, 200);
  assert.equal(await arrived(1), 1);
  assert.deepEqual([got[0].from, got[0].to], ['core@example.test', ['solo@example.test']]);
  assert.match(got[0].data, /^Subject: .*Confirm your email/m);
  const link = new URL(/https?:\/\/\S+/.exec(text(got[0]))[0]);
  assert.equal(db.get("SELECT verified_at FROM users WHERE email = 'solo@example.test'").verified_at, null);
  assert.ok((await b('GET', link.pathname + link.search)).status < 400);
  assert.ok(db.get("SELECT verified_at FROM users WHERE email = 'solo@example.test'").verified_at > 0);
});

test('forgot password: the reset mail goes out through SMTP to the account address', async () => {
  const b = browser(app, '10.9.1.2'), before = got.length;
  const r = await b('POST', '/login/', { action: 'lost', mam_auth: b.token((await b('GET', '/login/?action=lost')).text), log: u.email });
  assert.ok(r.status < 400);
  assert.equal(await arrived(before + 1), before + 1);
  assert.deepEqual(got.at(-1).to, [u.email]);
  assert.match(got.at(-1).data, /^Subject: .*Reset your password/m);
  assert.match(text(got.at(-1)), /https?:\/\/\S+action=rp/);
});
