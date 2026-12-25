import '../../helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBackend } from '../../../server/lib/mailbackend.js';
import { sesHeaders } from '../../../server/modules/mail-ses/headers.js';

const mail = { to: ['a@x.io'], subject: 's', text: 't', replyTo: 'm@x.io', attachments: [] };

test('smtp: with MAM_MAIL_SES_CONFIGURATION_SET every send carries the configuration set + the mam_uid tag; without it no extra headers', async () => {
  const seen = [];
  const nm = { createTransport: () => ({ sendMail: async (m) => { seen.push(m); return { messageId: '<id>' }; }, verify: async () => true }) };
  const on = createBackend({ MAM_MAIL_BACKEND: 'smtp', MAM_SMTP_URL: 'smtp://a:1', MAM_MAIL_SES_CONFIGURATION_SET: 'mam-members' }, { nodemailer: nm });
  await on.send(mail, { uid: 42 }); await on.send(mail);
  assert.deepEqual(seen[0].headers, { 'X-SES-CONFIGURATION-SET': 'mam-members', 'X-SES-MESSAGE-TAGS': 'mam_uid=42' });
  assert.deepEqual(seen[1].headers, { 'X-SES-CONFIGURATION-SET': 'mam-members' });
  await createBackend({ MAM_MAIL_BACKEND: 'smtp', MAM_SMTP_URL: 'smtp://a:1' }, { nodemailer: nm }).send(mail, { uid: 42 });
  assert.ok(!('headers' in seen[2]));
  assert.equal(sesHeaders({ MAM_MAIL_SES_CONFIGURATION_SET: 'x\r\nBcc: a@b.c' }, { uid: 1 }), null);
  assert.deepEqual(sesHeaders({ MAM_MAIL_SES_CONFIGURATION_SET: 's' }, { uid: '1; Bcc' }), { 'X-SES-CONFIGURATION-SET': 's' });
});
