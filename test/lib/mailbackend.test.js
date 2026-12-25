import { withModules } from '../helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBackend } from '../../server/lib/mailbackend.js';

const mail = { to: ['a@x.io'], subject: 's', text: 't', replyTo: 'm@x.io', attachments: [] };

test('none / unknown / misconfigured backends are disabled and say why', async () => {
  for (const [e, re] of [[{}, /none/], [{ MAM_MAIL_BACKEND: 'bogus' }, /unknown/], [{ MAM_MAIL_BACKEND: 'smtp' }, /MAM_MAIL_SMTP_URL/]]) {
    const b = createBackend(e);
    assert.equal(b.enabled, false);
    assert.match(b.why, re);
    await assert.rejects(b.send(mail));
    assert.equal((await b.probe()).reachable, false);
  }
});

test('smtp: transport from MAM_MAIL_SMTP_URL (else MAM_SMTP_URL); From is fixed by the config and wins over anything in the message', async () => {
  const seen = [];
  const nm = { createTransport: (url) => ({ sendMail: async (m) => { seen.push({ url, m }); return { messageId: '<id>' }; }, verify: async () => true }) };
  const b = createBackend({ MAM_MAIL_BACKEND: 'smtp', MAM_SMTP_URL: 'smtp://app:1', MAM_MAIL_GW_FROM: 'members <m@x.io>' }, { nodemailer: nm });
  assert.deepEqual(await b.send({ ...mail, from: 'evil@x.io' }), { via: 'smtp', messageId: '<id>' });
  assert.deepEqual([seen[0].url, seen[0].m.from, seen[0].m.replyTo], ['smtp://app:1', 'members <m@x.io>', 'm@x.io']);
  assert.deepEqual(await b.probe(), { reachable: true });
  const b2 = createBackend({ MAM_MAIL_BACKEND: 'smtp', MAM_MAIL_SMTP_URL: 'smtp://gw:2', MAM_SMTP_URL: 'smtp://app:1', MAM_MAIL_FROM: 'fallback <f@x.io>' }, { nodemailer: nm });
  await b2.send(mail);
  assert.deepEqual([seen[1].url, seen[1].m.from], ['smtp://gw:2', 'fallback <f@x.io>']);
});

test('smtp: a module may add headers to a send (the mailHeaders hook); nobody answers = no headers key', async () => {
  const seen = [];
  const nm = { createTransport: () => ({ sendMail: async (m) => { seen.push(m); return { messageId: '<id>' }; }, verify: async () => true }) };
  const undo = await withModules('none');
  try {
    const b = createBackend({ MAM_MAIL_BACKEND: 'smtp', MAM_SMTP_URL: 'smtp://a:1', MAM_MAIL_SES_CONFIGURATION_SET: 'mam-members' }, { nodemailer: nm });
    await b.send(mail, { uid: 42 });
    assert.ok(!('headers' in seen[0]));
  } finally { undo(); }
});
