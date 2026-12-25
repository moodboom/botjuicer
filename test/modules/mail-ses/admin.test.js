// The admin Members pane with the mail-ses module: the mail block marker in the row, set and cleared by the admin toggle.
import { client, freshDb, makeApp, addUser, sessionFor } from '../../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
await freshDb();
let app, member, cadm;
before(async () => { app = await makeApp(); const adm = await addUser({ role: 'admin' }); member = await addUser({ email: 'mem@example.test' }); cadm = client(app, await sessionFor(adm)); });
after(async () => { await app.close(); });
const base = '/api/bp/v1/admin';

test('mail_blocked (T5): the admin toggle sets and clears the marker; the members row carries it', async () => {
  const url = `${base}/members/${member.id}`;
  let r = await cadm('POST', url, { mail_blocked: true });
  assert.equal(r.body.mailBlocked.feedback, 'admin');
  assert.equal((await cadm('GET', `${base}/members`)).body.find((x) => x.uid === member.id).mailBlocked.feedback, 'admin');
  r = await cadm('POST', url, { mail_blocked: false });
  assert.equal(r.body.mailBlocked, null);
});
