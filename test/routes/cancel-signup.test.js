// POST account/cancel-signup (the first-run wizard's Cancel): removes a sign-up that never got through set-up and holds nothing; anybody
// else gets 409 and keeps the account (ready.js freshSignup).
import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const SPA = await import('../../server/lib/spa.js');
const R = await import('../../server/lib/ready.js');
const P = '/api/bp/v1/account/cancel-signup';
let app, u, c;
before(async () => { app = await makeApp(); });
after(() => app.close());
beforeEach(async () => { await freshDb(); process.env.MAM_TWOSTEP_REQUIRED = '1'; u = await addUser(); c = client(app, await sessionFor(u)); });
const row = () => db.get('SELECT id FROM users WHERE id = :i', { i: u.id });

test('a sign-up not through set-up is removed and signed out everywhere', async () => {
  assert.equal(R.freshSignup(u), true);
  const other = client(app, await sessionFor(u)); // a second browser of the same member
  assert.equal((await client(app)('POST', P, {})).status, 401);
  assert.equal((await c('POST', P, {}, { nonce: 'wrong' })).status, 403);
  assert.ok(row());
  const r = await c('POST', P, {});
  assert.deepEqual([r.status, r.body], [200, { ok: true }]);
  assert.equal(row(), undefined);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM sessions WHERE user_id = :i', { i: u.id }).n, 0);
  assert.equal((await other('GET', '/api/bp/v1/account/security')).status, 401);
});

test('not for a member who holds something, who is set up, or an admin', async () => {
  db.run("INSERT INTO posts (user_id, type, status, title, content, created_at, updated_at) VALUES (:u, 'todo', 'publish', 'Keep me', '', 1, 1)", { u: u.id });
  let r = await c('POST', P, {});
  assert.deepEqual([r.status, r.body.code], [409, 'bp_not_fresh']);
  assert.ok(row());
  db.run('DELETE FROM posts');
  assert.equal(R.freshSignup(u), true); // (a card that was added: test/modules/billing-stripe/)
  process.env.MAM_TWOSTEP_REQUIRED = '0'; // nothing is missing any more: the account is set up
  assert.equal(R.freshSignup(u), false);
  r = await c('POST', P, {});
  assert.equal(r.status, 409);
  assert.ok(row());
  process.env.MAM_TWOSTEP_REQUIRED = '1';
  const admin = await addUser({ role: 'admin' });
  assert.equal(R.freshSignup(admin), false);
});

test('BOOT.fresh tells the page which Cancel it has', async () => {
  const s = await sessionFor(u);
  assert.equal(SPA.bootPayload(u, typeof s === 'object' ? s : { csrf: 'x', id: s }).fresh, true);
});

// ---- Settings, Delete account (account/delete): any member, with proof that it is them ----
const D = '/api/bp/v1/account/delete';
const T = await import('../../server/lib/totp.js');
const { unseal } = await import('../../server/lib/seal.js');
const { hashPassword } = await import('../../server/lib/auth.js');
const post = (title = 'Mine') => db.run("INSERT INTO posts (user_id, type, status, title, content, created_at, updated_at) VALUES (:u, 'todo', 'publish', :t, '', 1, 1)", { u: u.id, t: title });

test('delete account with the password: a wrong one deletes nothing, the right one removes the account and its content', async () => {
  process.env.MAM_TWOSTEP_REQUIRED = '0';
  u = await addUser({ pass_hash: hashPassword('right pass 123') }); c = client(app, await sessionFor(u));
  post();
  assert.equal((await client(app)('POST', D, { proof: 'right pass 123' })).status, 401);
  let r = await c('POST', D, { proof: 'wrong' });
  assert.deepEqual([r.status, r.body.code], [422, 'bp_proof']);
  r = await c('POST', D, {});
  assert.equal(r.status, 422);
  assert.ok(row());
  r = await c('POST', D, { proof: 'right pass 123' });
  assert.deepEqual([r.status, r.body], [200, { ok: true }]);
  assert.equal(row(), undefined);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM posts WHERE user_id = :i', { i: u.id }).n, 0);
  assert.equal((await c('GET', '/api/bp/v1/account/security')).status, 401);
});

test('delete account: five wrong passwords lock it for a while', async () => {
  process.env.MAM_TWOSTEP_REQUIRED = '0';
  u = await addUser({ pass_hash: hashPassword('right pass 123') }); c = client(app, await sessionFor(u));
  for (let i = 0; i < 5; i++) assert.equal((await c('POST', D, { proof: 'nope' })).status, 422);
  assert.equal((await c('POST', D, { proof: 'right pass 123' })).status, 429);
  assert.ok(row());
});

test('delete account with two-step on: the password is not enough, a current code is', async () => {
  process.env.MAM_TWOSTEP_REQUIRED = '0';
  u = await addUser({ pass_hash: hashPassword('right pass 123') }); c = client(app, await sessionFor(u));
  await c('POST', '/api/bp/v1/account/2fa/start');
  const secret = () => T.unbase32(unseal(db.get('SELECT totp_secret FROM users WHERE id = :i', { i: u.id }).totp_secret));
  const code = () => T.hotp(secret(), T.stepOf(Date.now() / 1000));
  assert.equal((await c('POST', '/api/bp/v1/account/2fa/confirm', { code: code() })).status, 200);
  db.run('UPDATE users SET totp_last_step = 0 WHERE id = :i', { i: u.id });
  assert.equal((await c('POST', D, { proof: 'right pass 123' })).status, 422);
  assert.ok(row());
  assert.equal((await c('POST', D, { proof: code() })).status, 200);
  assert.equal(row(), undefined);
});

test('delete account: a Google-only account types its email; an admin is refused', async () => {
  process.env.MAM_TWOSTEP_REQUIRED = '0';
  u = await addUser({ email: 'gina@example.test', pass_hash: '!nopass' }); c = client(app, await sessionFor(u));
  assert.equal((await c('POST', D, { proof: 'someone@example.test' })).status, 422);
  assert.equal((await c('POST', D, { proof: ' Gina@Example.test ' })).status, 200);
  assert.equal(row(), undefined);
  u = await addUser({ role: 'admin', pass_hash: hashPassword('right pass 123') }); c = client(app, await sessionFor(u));
  const r = await c('POST', D, { proof: 'right pass 123' });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_admin']);
  assert.ok(row());
});
