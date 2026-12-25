import { addUser, freshDb } from '../../helpers.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { CERT_URL, TOPIC, bounce, complaint, makeSigner, notification } from './sns.js';
const db = await freshDb();
const F = await import('../../../server/modules/mail-ses/feedback.js');
const P = await import('../../../server/lib/perms.js');
const { countSince, dayStart } = await import('../../../server/lib/toolevents.js');
const signer = makeSigner();
let u, fetched, certFails;
const fetchImpl = async (url) => {
  fetched.push(String(url));
  if (certFails) return new Response('no', { status: 500 });
  return new Response(String(url) === CERT_URL ? signer.cert : 'ok', { status: 200 });
};
beforeEach(async () => { await freshDb(); u = await addUser(); fetched = []; certFails = false; });
const rows = () => db.all("SELECT uid, tool, meta FROM tool_events WHERE json_extract(meta, '$.feedback') IS NOT NULL");
const opts = { topic: TOPIC, fetchImpl };

test('verifySns: both signature versions verify; a tampered field, a wrong key and a missing signature do not', async () => {
  for (const v of [1, 2]) assert.equal(await F.verifySns(notification(signer, bounce(u.id), { version: v }), { fetchImpl }), true, `v${v}`);
  const good = notification(signer, bounce(u.id));
  assert.equal(await F.verifySns({ ...good, Message: good.Message.replace(String(u.id), '999') }, { fetchImpl }), false);
  assert.equal(await F.verifySns({ ...good, Signature: makeSigner().sign({ Type: 'Notification', Message: 'x' }).Signature }, { fetchImpl }), false);
  assert.equal(await F.verifySns({ ...good, Signature: undefined }, { fetchImpl }), false);
  assert.equal(await F.verifySns({ ...good, SignatureVersion: '3' }, { fetchImpl }), false);
  assert.equal(await F.verifySns(null, { fetchImpl }), false);
});

test('verifySns: the certificate URL must be https on an sns.<region>.amazonaws.com .pem; nothing is fetched otherwise; the cert is cached', async () => {
  const good = notification(signer, bounce(u.id));
  for (const bad of ['http://sns.us-west-2.amazonaws.com/c.pem', 'https://evil.example.com/c.pem', 'https://sns.us-west-2.amazonaws.com.evil.com/c.pem', 'https://sns.us-west-2.amazonaws.com/c.txt', 'https://u:p@sns.us-west-2.amazonaws.com/c.pem', 'https://sns.us-west-2.amazonaws.com:8443/c.pem', 'file:///etc/passwd']) {
    assert.equal(await F.verifySns({ ...good, SigningCertURL: bad }, { fetchImpl }), false, bad);
  }
  assert.deepEqual(fetched, []);
  await F.verifySns(good, { fetchImpl }); await F.verifySns(good, { fetchImpl });
  assert.ok(fetched.length <= 1, 'cached'); // (an earlier test may have cached it already)
});

test('verifySns: a failing certificate fetch is "not verified", not an exception', async () => {
  const other = makeSigner();
  certFails = true;
  assert.equal(await F.verifySns(notification(other, bounce(u.id)), { fetchImpl }), false);
});

test('canonical: the documented key order, Subject only when present', () => {
  assert.equal(F.canonical({ Type: 'Notification', Message: 'm', MessageId: 'i', Timestamp: 't', TopicArn: 'a' }), 'Message\nm\nMessageId\ni\nTimestamp\nt\nTopicArn\na\nType\nNotification\n');
  assert.match(F.canonical({ Type: 'SubscriptionConfirmation', SubscribeURL: 'u', Token: 'k' }), /^SubscribeURL\nu\nToken\nk\nType\n/);
});

test('handleFeedback: a permanent bounce revokes an explicit grant, sets the marker and writes a feedback row that is not a send', async () => {
  P.grantPerm(u.id, 'tool_mail');
  db.run("INSERT INTO tool_events (uid, tool, at, meta) VALUES (:u, 'mail', :at, '{}')", { u: u.id, at: dayStart() + 5 });
  const r = await F.handleFeedback(notification(signer, bounce(u.id)), opts);
  assert.deepEqual([r.status, r.body.action, r.body.revoked], [200, 'blocked', true]);
  assert.ok(!P.permsOf(u.id).includes('tool_mail'));
  assert.equal(F.mailBlockedOf(u.id).feedback, 'bounce');
  const [row] = rows();
  assert.deepEqual([row.uid, row.tool, JSON.parse(row.meta).feedback], [u.id, 'mail', 'bounce']);
  assert.equal(countSince('mail', dayStart(), u.id), 1, 'only the real send counts');
});

test('handleFeedback: a complaint blocks; transient bounces, unknown members and other event types change nothing; Reply-To finds the member', async () => {
  assert.equal((await F.handleFeedback(notification(signer, bounce(u.id, 'Transient')), opts)).body.action, 'ignored');
  assert.equal((await F.handleFeedback(notification(signer, bounce(9999)), opts)).body.action, 'ignored');
  assert.equal((await F.handleFeedback(notification(signer, { eventType: 'Delivery', mail: { tags: { mam_uid: [String(u.id)] } } }), opts)).body.action, 'ignored');
  assert.deepEqual([F.mailBlockedOf(u.id), rows().length], [null, 0]);
  const byReply = { ...complaint(0), mail: { commonHeaders: { replyTo: [`User <${u.email}>`] } } };
  const r = await F.handleFeedback(notification(signer, byReply), opts);
  assert.deepEqual([r.body.action, r.body.uid, F.mailBlockedOf(u.id).feedback], ['blocked', u.id, 'complaint']);
  F.setMailBlocked(u.id, false);
  assert.equal(F.mailBlockedOf(u.id), null);
  F.setMailBlocked(u.id, true);
  assert.equal(F.mailBlockedOf(u.id).feedback, 'admin');
});

test('handleFeedback: the topic must match; unset topic = off; a bad signature writes nothing', async () => {
  const good = notification(signer, complaint(u.id));
  assert.equal((await F.handleFeedback(good, { ...opts, topic: '' })).status, 404);
  assert.equal((await F.handleFeedback(good, { ...opts, topic: 'arn:aws:sns:us-west-2:1:other' })).status, 403);
  assert.equal((await F.handleFeedback({ ...good, Signature: 'AAAA' }, opts)).status, 403);
  assert.deepEqual([F.mailBlockedOf(u.id), rows().length], [null, 0]);
});

test('handleFeedback: SubscriptionConfirmation fetches SubscribeURL only when signed, on the topic and on an sns host', async () => {
  const sub = (o = {}) => signer.sign({ Type: 'SubscriptionConfirmation', MessageId: 'c', Token: 't', TopicArn: TOPIC, Message: 'confirm', SubscribeURL: 'https://sns.us-west-2.amazonaws.com/?Action=ConfirmSubscription&Token=t', Timestamp: '2026-11-06T12:00:00.000Z', ...o });
  fetched = [];
  assert.deepEqual((await F.handleFeedback(sub(), opts)).body, { ok: true, confirmed: true });
  assert.equal(fetched.filter((x) => x.includes('ConfirmSubscription')).length, 1);
  fetched = [];
  assert.equal((await F.handleFeedback(sub({ SubscribeURL: 'https://evil.example.com/?x' }), opts)).status, 400);
  assert.equal((await F.handleFeedback(sub({ TopicArn: 'arn:aws:sns:us-west-2:1:other' }), opts)).status, 403);
  assert.equal((await F.handleFeedback({ ...sub(), Token: 'forged' }, opts)).status, 403);
  assert.equal(fetched.filter((x) => !x.endsWith('.pem')).length, 0);
});
