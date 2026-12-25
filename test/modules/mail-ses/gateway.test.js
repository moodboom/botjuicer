// The gateway with the mail-ses module: the block marker a bounce, a complaint or an admin sets (the `mailBlocked` hook).
import { addUser, freshDb } from '../../helpers.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
await freshDb();
const { createGateway } = await import('../../../server/mailgw.js');
const { mailCredential } = await import('../../../server/lib/chatd.js');
const P = await import('../../../server/lib/perms.js');
const db = await import('../../../server/lib/db.js');
const { usageOf } = await import('../../../server/lib/toolevents.js');
process.env.MAM_CHATD_SECRET = 'cd'.repeat(32);

let u, sent, fail, server, base, env;
const backend = () => ({ name: 'stub', enabled: true, why: '', async send(m) { if (fail) throw new Error('smtp down'); sent.push(m); return { via: 'stub', messageId: '<1>' }; }, async probe() { return { reachable: true }; } });
async function start(b = backend()) {
  await new Promise((r) => (server?.listening ? server.close(r) : r()));
  server = createGateway({ backend: b, env, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
}
beforeEach(async () => { await freshDb(); u = await addUser(); sent = []; fail = false; env = {}; await start(); });
after(() => server?.close());
const post = (uid, cred, body, raw) => fetch(`${base}/send/${uid}`, { method: 'POST', headers: { authorization: cred === null ? '' : `Bearer ${cred}`, 'content-type': 'application/json' }, body: raw ?? JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
const msg = { to: ['bob@example.org'], subject: 'hello', text: 'body' };
const ok = (uid = u.id) => post(uid, mailCredential(uid), msg);

test('blocked marker: the gateway refuses with 403 until cleared; /status reports it', async () => {
  P.grantPerm(u.id, 'tool_mail');
  assert.equal((await ok()).status, 200);
  const F = await import('../../../server/modules/mail-ses/feedback.js');
  F.setMailBlocked(u.id, true);
  const r = await ok();
  assert.deepEqual([r.status, /suspended/.test(r.body.error)], [403, true]);
  const s = await fetch(`${base}/status/${u.id}`, { headers: { authorization: `Bearer ${mailCredential(u.id)}` } }).then((x) => x.json());
  assert.equal(s.blocked.feedback, 'admin');
  F.setMailBlocked(u.id, false);
  assert.equal((await ok()).status, 200);
  assert.deepEqual(sent.map((m) => m.to[0]), ['bob@example.org', 'bob@example.org']);
});
