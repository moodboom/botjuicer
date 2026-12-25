// Mail caps (mail abuse guard): per-IP and per-recipient fixed hourly windows in the throttle table.
import { freshDb } from '../helpers.js';
import { test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
Object.assign(process.env, { MAM_MAIL_IP_HOUR: '3', MAM_MAIL_TO_HOUR: '2' });
const db = await freshDb();
const A = await import('../../server/lib/auth.js');
let log;
beforeEach(() => {
  db.run('DELETE FROM users'); db.run('DELETE FROM throttle');
  mock.restoreAll();
  log = mock.method(console, 'log', () => {});
});
const mails = () => log.mock.calls.filter((c) => String(c.arguments[0]).startsWith('MAIL-LINK')).length;

test('signup: over the per-IP cap refuses BEFORE creating the account', async () => {
  for (let i = 0; i < 3; i++) assert.ok((await A.signup(`a${i}@x.test`, 'secret123', '', '1.2.3.4')).user);
  const r = await A.signup('a9@x.test', 'secret123', '', '1.2.3.4');
  assert.equal(r.error, 'Too many emails from here — wait an hour and try again.');
  assert.equal(db.get("SELECT id FROM users WHERE email = 'a9@x.test'"), undefined);
  assert.ok((await A.signup('b@x.test', 'secret123', '', '5.6.7.8')).user); // another IP is unaffected
});

test('signup without an ip skips the IP key (internal callers)', async () => {
  for (let i = 0; i < 5; i++) assert.ok((await A.signup(`n${i}@x.test`, 'secret123')).user);
  assert.equal(db.get("SELECT key FROM throttle WHERE key LIKE 'mail-ip:%'"), undefined);
});

test('resend/lost: per-recipient cap silently skips the send; the case of the address does not matter', async () => {
  const { user } = await A.signup('Who@x.test', 'secret123', '', '9.9.9.1'); // mail 1 to who@x.test
  assert.ok(user);
  await A.resend('who@x.test', '9.9.9.2'); // mail 2
  assert.equal(mails(), 2);
  await A.resend('who@x.test', '9.9.9.3'); // capped
  await A.lost('Who@x.test', '9.9.9.4');   // capped
  assert.equal(mails(), 2);
  assert.equal(db.get("SELECT fails FROM throttle WHERE key = 'mail-to:who@x.test'").fails, 2);
});

test('an expired window restarts the count', async () => {
  await A.signup('w@x.test', 'secret123', '', '8.8.8.8');
  db.run("UPDATE throttle SET until = 1 WHERE key LIKE 'mail-%'");
  assert.equal(A.mailAllowed('w@x.test', '8.8.8.8'), true);
  assert.equal(db.get("SELECT fails FROM throttle WHERE key = 'mail-ip:8.8.8.8'").fails, 1);
});
