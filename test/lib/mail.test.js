// mail.js with SMTP configured. The no-SMTP "MAIL-LINK" path is in mail-dev.test.js (config is read at import).
import '../helpers.js';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import nodemailer from 'nodemailer';
process.env.MAM_SMTP_URL = 'smtp://localhost:2525';
process.env.MAM_MAIL_FROM = 'Me <me@example.test>';
const { sendMail, accountMail } = await import('../../server/lib/mail.js');
const sent = [];
let failNext = null;
const create = mock.method(nodemailer, 'createTransport', () => ({ sendMail: async (m) => { if (failNext) throw failNext; sent.push(m); } }));

test('sends through nodemailer with from/to/subject/text and returns true', async () => {
  assert.equal(await sendMail('to@example.test', 'verify', 'http://l'), true);
  assert.deepEqual(sent[0], { from: 'Me <me@example.test>', to: 'to@example.test', ...accountMail('verify', 'http://l') });
  assert.equal(create.mock.calls[0].arguments[0], 'smtp://localhost:2525');
});

test('the transport is built once and reused', async () => {
  await sendMail('a@example.test', 'reset', 'http://l');
  await sendMail('b@example.test', 'reset', 'http://l');
  assert.equal(create.mock.callCount(), 1);
  assert.equal(sent.length, 3);
});

test('a send failure is swallowed: false is returned and the error is logged, never thrown', async () => {
  const err = mock.method(console, 'error', () => {});
  failNext = new Error('smtp down');
  assert.equal(await sendMail('a@example.test', 'reset', 'http://l'), false);
  assert.match(err.mock.calls[0].arguments.join(' '), /mail failed: smtp down/);
  failNext = null;
  assert.equal(await sendMail('a@example.test', 'reset', 'http://l'), true, 'recovers on the next send');
});

test('accountMail: two fixed templates carry the link; an unknown kind is refused (false, logged, nothing sent)', async () => {
  for (const k of ['verify', 'reset']) { const m = accountMail(k, 'https://x.test/l?a=1'); assert.match(m.text, /https:\/\/x\.test\/l\?a=1/); assert.ok(m.subject && !/—/.test(m.text + m.subject)); }
  assert.match(accountMail('verify', 'https://x.test/l').subject, /^\[my AI mind\] /); // the brand (MAM_BRAND), not the fixed site name
  assert.equal(accountMail('login', 'l'), null);
  const before = sent.length, err = mock.method(console, 'error', () => {});
  assert.equal(await sendMail('a@example.test', 'newsletter', 'https://x.test'), false);
  assert.match(err.mock.calls[0].arguments.join(' '), /unknown kind/);
  assert.equal(sent.length, before);
  err.mock.restore();
});

test('http-relay: posts {to, kind, link} with the bearer; a failure or a missing config is false, and the token is never logged', async () => {
  const env = { MAM_ACCOUNT_MAIL: 'http-relay', MAM_ACCOUNT_RELAY_URL: 'https://m.test/api/bp/v1/relay/account-mail', MAM_ACCOUNT_RELAY_TOKEN: 'T'.repeat(40) };
  const reqs = [];
  const ok = async (u, init) => { reqs.push([u, init]); return { ok: true, status: 200 }; };
  assert.equal(await sendMail('to@example.test', 'verify', 'https://app.test/l', { env, fetch: ok }), true);
  const [u, init] = reqs[0];
  assert.equal(u, env.MAM_ACCOUNT_RELAY_URL);
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.authorization, `Bearer ${env.MAM_ACCOUNT_RELAY_TOKEN}`);
  assert.deepEqual(JSON.parse(init.body), { to: 'to@example.test', kind: 'verify', link: 'https://app.test/l' });
  assert.ok(init.signal);
  const err = mock.method(console, 'error', () => {});
  assert.equal(await sendMail('a@example.test', 'verify', 'https://app.test/l', { env, fetch: async () => ({ ok: false, status: 401 }) }), false);
  assert.equal(await sendMail('a@example.test', 'verify', 'https://app.test/l', { env, fetch: async () => { throw new Error('boom'); } }), false);
  assert.equal(await sendMail('a@example.test', 'verify', 'https://app.test/l', { env: { ...env, MAM_ACCOUNT_RELAY_TOKEN: '' }, fetch: ok }), false);
  assert.ok(!err.mock.calls.map((c) => c.arguments.join(' ')).join('\n').includes(env.MAM_ACCOUNT_RELAY_TOKEN));
  err.mock.restore();
});
