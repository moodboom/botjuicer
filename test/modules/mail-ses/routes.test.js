import { client, freshDb, makeApp, addUser } from '../../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TOPIC, bounce, makeSigner, notification } from './sns.js';
const db = await freshDb();
const signer = makeSigner();
let app, anon, u;
before(async () => {
  process.env.MAM_MAIL_FEEDBACK_TOPIC = TOPIC;
  const real = globalThis.fetch; // the route fetches the certificate; everything else (inject) is in-process
  globalThis.fetch = async (url, init) => (String(url).endsWith('.pem') ? new Response(signer.cert) : real(url, init));
  app = await makeApp(); anon = client(app); u = await addUser();
});
after(async () => { await app.close(); });
const URL_ = '/api/bp/v1/ses/feedback';
const feedbackRows = () => db.get("SELECT COUNT(*) AS n FROM tool_events WHERE json_extract(meta, '$.feedback') IS NOT NULL").n;

test('ses/feedback: no session and no CSRF needed; SNS text/plain body with a valid signature blocks the member', async () => {
  const r = await anon('POST', URL_, JSON.stringify(notification(signer, bounce(u.id))), { headers: { 'content-type': 'text/plain; charset=UTF-8' } });
  assert.deepEqual([r.status, r.body.action], [200, 'blocked']);
  assert.equal(db.getUserKv(u.id, 'mail_blocked').feedback, 'bounce');
});

test('ses/feedback: a bad signature is refused with 403 and nothing is written', async () => {
  const u2 = await addUser();
  const good = notification(signer, bounce(u2.id));
  for (const body of [{ ...good, Signature: Buffer.from('forged').toString('base64') }, { ...good, Message: good.Message.replace('Permanent', 'Permanent ') }, { Type: 'Notification', Message: good.Message, TopicArn: TOPIC }]) {
    const r = await anon('POST', URL_, body);
    assert.equal(r.status, 403, JSON.stringify(r.body));
  }
  assert.equal(db.getUserKv(u2.id, 'mail_blocked'), null);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM tool_events WHERE uid = :u", { u: u2.id }).n, 0);
});

test('ses/feedback: a signed message for another topic is refused; invalid JSON is 400; the other API routes still need a login', async () => {
  const u3 = await addUser(), before_ = feedbackRows();
  assert.equal((await anon('POST', URL_, notification(signer, bounce(u3.id), { topic: 'arn:aws:sns:us-west-2:1:other' }))).status, 403);
  assert.equal((await anon('POST', URL_, '{nope', { headers: { 'content-type': 'text/plain' } })).status, 400);
  assert.equal(feedbackRows(), before_);
  assert.equal((await anon('GET', '/api/bp/v1/admin/members')).status, 401);
});
