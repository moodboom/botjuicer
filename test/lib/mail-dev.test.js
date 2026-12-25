// mail.js without MAM_SMTP_URL: the dev path that prints the link.
import '../helpers.js';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import nodemailer from 'nodemailer';
const { sendMail } = await import('../../server/lib/mail.js');

test('the link is logged as "MAIL-LINK: <url>" and true is returned; nodemailer is never touched', async () => {
  const log = mock.method(console, 'log', () => {});
  const create = mock.method(nodemailer, 'createTransport', () => { throw new Error('must not be called'); });
  assert.equal(await sendMail('a@b.test', 'verify', 'http://x/y?z=1'), true);
  assert.deepEqual(log.mock.calls[0].arguments, ['MAIL-LINK: http://x/y?z=1']);
  assert.equal(create.mock.callCount(), 0);
});
