// account/security and account/2fa/* over HTTP: the session + CSRF gate, the set-up (start, confirm, recovery codes shown once), turning it off with an app
// code or a recovery code, the 429 after five wrong codes, tenancy (each member their own), and what is stored.
import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const T = await import('../../server/lib/totp.js');
const { unseal } = await import('../../server/lib/seal.js');
const { hashPassword } = await import('../../server/lib/auth.js');
process.env.MAM_TWOSTEP_REQUIRED = '0'; // these tests cover the optional mode (turning it off); the mandatory default has its own test at the end
let app, u, c;
before(async () => { app = await makeApp(); });
after(() => app.close());
beforeEach(async () => { await freshDb(); u = await addUser({ email: 'ann@example.test', pass_hash: hashPassword('pw pw pw pw 1') }); c = client(app, await sessionFor(u)); });
const secretOf = (id = u.id) => T.unbase32(unseal(db.get('SELECT totp_secret FROM users WHERE id = :i', { i: id }).totp_secret));
const code = (off = 0, id = u.id) => T.hotp(secretOf(id), T.stepOf(Date.now() / 1000) + off);
const rewind = (id = u.id) => db.run('UPDATE users SET totp_last_step = 0 WHERE id = :i', { i: id });
const enable = async () => { await c('POST', '/api/bp/v1/account/2fa/start'); return (await c('POST', '/api/bp/v1/account/2fa/confirm', { code: code() })).body.recovery; };

test('every route needs a session; the writes need the csrf token', async () => {
  const anon = client(app);
  assert.equal((await anon('GET', '/api/bp/v1/account/security')).status, 401);
  for (const p of ['start', 'confirm', 'off', 'replace', 'replace/confirm']) assert.equal((await anon('POST', `/api/bp/v1/account/2fa/${p}`, {})).status, 401, p);
  for (const p of ['start', 'confirm', 'off', 'replace', 'replace/confirm']) { const r = await c('POST', `/api/bp/v1/account/2fa/${p}`, {}, { nonce: 'wrong' }); assert.equal(r.status, 403, p); assert.equal(r.body.code, 'rest_cookie_invalid_nonce'); }
  assert.equal(db.get('SELECT totp_secret FROM users WHERE id = :i', { i: u.id }).totp_secret, null);
});

// a second session of the account (a stranger's) must not read the secret the member is about to
// confirm, and must not outlive the moment two-step goes on.
test('a second session\'s 2fa/start returns a DIFFERENT secret (the first one is replaced); the session that started a set-up keeps getting its own', async () => {
  const other = client(app, await sessionFor(u));
  const a1 = (await other('POST', '/api/bp/v1/account/2fa/start')).body.secret;
  assert.equal((await other('POST', '/api/bp/v1/account/2fa/start')).body.secret, a1);
  const v1 = (await c('POST', '/api/bp/v1/account/2fa/start')).body.secret;
  assert.match(v1, /^[A-Z2-7]{32}$/); assert.notEqual(v1, a1);
  assert.equal((await c('POST', '/api/bp/v1/account/2fa/start')).body.secret, v1);
  assert.equal(T.base32(secretOf()), v1); // the one in force is the member's
});

test('after 2fa/confirm every OTHER session of the member is ended (GET recents 401), this one stays, and pending sign-ups are dropped', async () => {
  const other = client(app, await sessionFor(u));
  const { createPending, pendingUser } = await import('../../server/lib/auth.js');
  const cookie = createPending(u.id);
  assert.equal((await other('GET', '/api/bp/v1/recents')).status, 200);
  await c('POST', '/api/bp/v1/account/2fa/start');
  assert.equal((await c('POST', '/api/bp/v1/account/2fa/confirm', { code: code() })).status, 200);
  assert.equal((await other('GET', '/api/bp/v1/recents')).status, 401);
  assert.equal((await c('GET', '/api/bp/v1/recents')).status, 200);
  assert.equal(pendingUser(cookie), null);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM sessions WHERE user_id = :u', { u: u.id }).n, 1);
});

test('2fa/replace/confirm (a new phone) also ends every other session and any sign-in waiting for a code of the old app', async () => {
  await enable(); rewind();
  const other = client(app, await sessionFor(u));
  const tw = await import('../../server/lib/twostep.js');
  const ch = tw.createChallenge(u.id, '');
  const r = await c('POST', '/api/bp/v1/account/2fa/replace', { code: code() });
  assert.equal(r.status, 200);
  const done = await c('POST', '/api/bp/v1/account/2fa/replace/confirm', { code: T.hotp(T.unbase32(r.body.secret), T.stepOf(Date.now() / 1000)) });
  assert.equal(done.status, 200);
  assert.equal((await other('GET', '/api/bp/v1/recents')).status, 401);
  assert.equal((await c('GET', '/api/bp/v1/recents')).status, 200);
  assert.equal(tw.challenge(ch), null);
});

test('GET account/security: off, no providers, has a password; then with a linked provider and a provider-only account', async () => {
  assert.deepEqual((await c('GET', '/api/bp/v1/account/security')).body, { twoStep: false, twoStepMethod: null, providers: [], hasPassword: true, paidUntil: 0, deleteAt: 0 });
  db.run("INSERT INTO identities (provider, subject, user_id, created) VALUES ('google', 'g', :u, 1), ('apple', 'a', :u, 1)", { u: u.id });
  db.run("UPDATE users SET pass_hash = '!x' WHERE id = :u", { u: u.id });
  assert.deepEqual((await c('GET', '/api/bp/v1/account/security')).body, { twoStep: false, twoStepMethod: null, providers: ['apple', 'google'], hasPassword: false, paidUntil: 0, deleteAt: 0 });
});

test('start: a secret, the otpauth URI and an SVG QR; the secret is sealed at rest; not on until confirmed; a second start (a reloaded page) gives the SAME secret', async () => {
  const r = await c('POST', '/api/bp/v1/account/2fa/start');
  assert.equal(r.status, 200);
  assert.match(r.body.secret, /^[A-Z2-7]{32}$/);
  assert.equal(r.body.uri, `otpauth://totp/my%20AI%20mind:ann%40example.test?secret=${r.body.secret}&issuer=my%20AI%20mind&algorithm=SHA1&digits=6&period=30`);
  assert.match(r.body.qr, /^<svg [^>]*viewBox="0 0 \d+ \d+"/);
  assert.equal(db.get('SELECT totp_secret FROM users WHERE id = :i', { i: u.id }).totp_secret.includes(r.body.secret), false);
  assert.equal((await c('GET', '/api/bp/v1/account/security')).body.twoStep, false);
  const r2 = await c('POST', '/api/bp/v1/account/2fa/start');
  assert.equal(r2.body.secret, r.body.secret); assert.equal(r2.body.uri, r.body.uri);
  assert.equal((await c('POST', '/api/bp/v1/account/2fa/confirm', { code: T.hotp(T.unbase32(r.body.secret), T.stepOf(Date.now() / 1000)) })).status, 200); // the code scanned before the reload still works
});

test('confirm: a wrong code is 422 and changes nothing; the right one turns it on and returns ten recovery codes ONCE; start then answers 409', async () => {
  assert.equal((await c('POST', '/api/bp/v1/account/2fa/confirm', { code: '123456' })).status, 409); // nothing started
  await c('POST', '/api/bp/v1/account/2fa/start');
  const bad = await c('POST', '/api/bp/v1/account/2fa/confirm', { code: '000000' });
  assert.equal(bad.status, 422); assert.equal(bad.body.code, 'bp_2fa_code'); assert.equal((await c('GET', '/api/bp/v1/account/security')).body.twoStep, false);
  for (const junk of [undefined, 5, null, {}]) assert.equal((await c('POST', '/api/bp/v1/account/2fa/confirm', { code: junk })).status, 422);
  db.run('DELETE FROM throttle'); // five wrong codes so far would lock it (next test)
  const ok = await c('POST', '/api/bp/v1/account/2fa/confirm', { code: code() });
  assert.equal(ok.status, 200); assert.equal(ok.body.recovery.length, 10);
  for (const r of ok.body.recovery) assert.match(r, /^[2-9A-HJKMNP-Z]{5}-[2-9A-HJKMNP-Z]{5}$/);
  assert.deepEqual((await c('GET', '/api/bp/v1/account/security')).body.twoStep, true);
  assert.equal((await c('POST', '/api/bp/v1/account/2fa/start')).status, 409);
  assert.equal((await c('POST', '/api/bp/v1/account/2fa/confirm', { code: code(1) })).status, 409);
  assert.equal(db.all('SELECT * FROM recovery_codes').every((x) => /^[0-9a-f]{64}$/.test(x.code_hash)), true);
});

test('off: needs the right app code (or an unused recovery code); a wrong one is 422; then secret and codes are gone and start works again', async () => {
  assert.equal((await c('POST', '/api/bp/v1/account/2fa/off', { code: '123456' })).status, 409); // not on
  const rec = await enable();
  assert.equal((await c('POST', '/api/bp/v1/account/2fa/off', { code: '000000' })).status, 422);
  assert.equal((await c('POST', '/api/bp/v1/account/2fa/off', {})).status, 422);
  assert.equal((await c('GET', '/api/bp/v1/account/security')).body.twoStep, true);
  const off = await c('POST', '/api/bp/v1/account/2fa/off', { code: rec[0] });
  assert.deepEqual([off.status, off.body], [200, { ok: true }]);
  assert.deepEqual((await c('GET', '/api/bp/v1/account/security')).body.twoStep, false);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM recovery_codes').n, 0); assert.equal(db.get('SELECT totp_secret FROM users WHERE id = :i', { i: u.id }).totp_secret, null);
  await enable(); rewind();
  assert.equal((await c('POST', '/api/bp/v1/account/2fa/off', { code: code(1) })).status, 200); // an app code works too
});

test('five wrong codes in 15 minutes: 429, even for the right code, on confirm and off alike; one counter per member', async () => {
  await c('POST', '/api/bp/v1/account/2fa/start');
  for (let i = 0; i < 5; i++) assert.equal((await c('POST', '/api/bp/v1/account/2fa/confirm', { code: '000000' })).status, 422);
  const r = await c('POST', '/api/bp/v1/account/2fa/confirm', { code: code() });
  assert.equal(r.status, 429); assert.equal(r.body.code, 'bp_2fa_locked');
  const w = await addUser({ email: 'bob@example.test' }); const cw = client(app, await sessionFor(w));
  await cw('POST', '/api/bp/v1/account/2fa/start');
  assert.equal((await cw('POST', '/api/bp/v1/account/2fa/confirm', { code: code(0, w.id) })).status, 200); // Bob is not locked
  db.run('UPDATE throttle SET until = 1 WHERE key = :k', { k: `2fa:${u.id}` });
  assert.equal((await c('POST', '/api/bp/v1/account/2fa/confirm', { code: code() })).status, 200);
  for (let i = 0; i < 5; i++) await c('POST', '/api/bp/v1/account/2fa/off', { code: '000000' });
  assert.equal((await c('POST', '/api/bp/v1/account/2fa/off', { code: code(1) })).status, 429);
});

test('members are separate: Bob\'s set-up never touches Ann\'s, and Ann\'s recovery code does not turn off Bob\'s', async () => {
  const annCodes = await enable();
  const w = await addUser({ email: 'bob@example.test' }); const cw = client(app, await sessionFor(w));
  await cw('POST', '/api/bp/v1/account/2fa/start'); await cw('POST', '/api/bp/v1/account/2fa/confirm', { code: code(0, w.id) });
  assert.equal((await cw('POST', '/api/bp/v1/account/2fa/off', { code: annCodes[0] })).status, 422);
  assert.equal((await c('GET', '/api/bp/v1/account/security')).body.twoStep, true);
  assert.equal((await cw('GET', '/api/bp/v1/account/security')).body.twoStep, true);
});

test('a recovery code left over from a switched-off set-up is gone with it', async () => {
  const rec = await enable();
  await c('POST', '/api/bp/v1/account/2fa/off', { code: rec[1] });
  await enable();
  rewind();
  assert.equal((await c('POST', '/api/bp/v1/account/2fa/off', { code: rec[2] })).status, 422);
});

test('mandatory two-step (the default, MAM_TWOSTEP_REQUIRED): it cannot be turned off, even with the right code', async () => {
  await enable(); // a member WITH two-step (one without never reaches the route: the set-up gate answers 422 first)
  process.env.MAM_TWOSTEP_REQUIRED = '1';
  try {
    const r = await c('POST', '/api/bp/v1/account/2fa/off', { code: '000000' });
    assert.deepEqual([r.status, r.body.code], [403, 'bp_2fa_required']);
    db.run('UPDATE users SET totp_secret = NULL, totp_confirmed_at = NULL WHERE id = :i', { i: u.id });
    const g = await c('POST', '/api/bp/v1/account/2fa/off', { code: '000000' });
    assert.deepEqual([g.status, g.body.code], [422, 'bp_2fa_required']); // not set up: the gate
  } finally { process.env.MAM_TWOSTEP_REQUIRED = '0'; }
});

/* ---- set up again (a new phone or app): account/2fa/replace + replace/confirm ---- */
const S = await import('../../server/lib/twostep.js');
const row = (id = u.id) => db.get('SELECT * FROM users WHERE id = :i', { i: id });
const at = (secretB32, off = 0) => T.hotp(T.unbase32(secretB32), T.stepOf(Date.now() / 1000) + off);
const replace = (body) => c('POST', '/api/bp/v1/account/2fa/replace', body);
const rconfirm = (body) => c('POST', '/api/bp/v1/account/2fa/replace/confirm', body);
const wrongs = (id = u.id) => db.get('SELECT fails FROM throttle WHERE key = :k', { k: `2fa:${id}` })?.fails ?? 0;

test('replace: refused while two-step is off (409), for an unknown method (400), without or with a wrong proof (422, counted toward the lock)', async () => {
  assert.deepEqual([(await replace({ code: '123456' })).status, (await replace({ code: '123456' })).body.code], [409, 'bp_2fa_off']);
  await enable(); rewind();
  for (const m of ['sms', 'email', 5, null, '']) { const r = await replace({ code: code(), method: m }); assert.deepEqual([r.status, r.body.code], [400, 'bp_2fa_method'], String(m)); }
  assert.equal(row().totp_pending_secret, null);
  for (const b of [{}, { code: '' }, { code: '000000' }, { code: 'AAAAA-AAAAA' }]) assert.equal((await replace(b)).status, 422);
  assert.equal(wrongs(), 4);
  assert.equal((await replace({ code: '000001' })).status, 422);
  const r = await replace({ code: code(1) });
  assert.deepEqual([r.status, r.body.code], [429, 'bp_2fa_locked']); // the fifth locked it: even the right code waits
  assert.equal(row().totp_pending_secret, null);
  const g = await c('GET', '/api/bp/v1/account/security');
  assert.deepEqual([g.body.twoStep, g.body.twoStepMethod], [true, 'totp']);
});

test('replace: proof by an app code or by a recovery code (spent); the old app keeps verifying, the pending secret never does', async () => {
  const rec = await enable(); rewind();
  const r = await replace({ code: rec[0], method: 'totp' });
  assert.equal(r.status, 200); assert.match(r.body.secret, /^[A-Z2-7]{32}$/); assert.match(r.body.qr, /^<svg/); assert.ok(r.body.uri.includes(`secret=${r.body.secret}`));
  assert.equal(db.get('SELECT used_at FROM recovery_codes WHERE used_at IS NOT NULL').used_at > 0, true); // spent
  assert.equal((await replace({ code: rec[0] })).status, 422); // and never again
  const u0 = row();
  assert.notEqual(u0.totp_pending_secret, null); assert.equal(u0.totp_pending_secret.includes(r.body.secret), false); // sealed at rest
  assert.equal(S.verifyCode(u.id, at(r.body.secret)), 'bad'); // the pending secret signs nobody in
  rewind();
  assert.equal(S.verifyCode(u.id, code()), 'ok'); // the old app does
  rewind();
  const r2 = await replace({ code: code() }); // proof by an app code; within 15 minutes the SAME pending secret comes back
  assert.equal(r2.status, 200); assert.equal(r2.body.secret, r.body.secret);
  assert.equal(S.recoveryLeft(u.id), 9); // the recovery codes are untouched until confirm (one was spent as proof)
});

test('replace: after 15 minutes a new pending secret; replace/confirm then answers none for the old one', async () => {
  await enable(); rewind();
  const r = await replace({ code: code() });
  db.run('UPDATE users SET totp_pending_at = totp_pending_at - 901 WHERE id = :i', { i: u.id });
  const late = await rconfirm({ code: at(r.body.secret) });
  assert.deepEqual([late.status, late.body.code], [409, 'bp_2fa_none']);
  rewind();
  const r2 = await replace({ code: code() });
  assert.notEqual(r2.body.secret, r.body.secret);
  assert.equal((await rconfirm({ code: at(r2.body.secret) })).status, 200);
});

test('replace/confirm: nothing pending -> none; an OLD-app code and a recovery code fail; the NEW app\'s code switches over in one go', async () => {
  const rec = await enable(); rewind();
  assert.deepEqual([(await rconfirm({ code: code() })).status], [409]); // none pending
  rewind();
  const oldSecret = secretOf();
  const r = await replace({ code: code() });
  rewind();
  assert.equal((await rconfirm({ code: code() })).status, 422); // the old app does not prove the new one
  assert.equal((await rconfirm({ code: rec[1] })).status, 422); // nor does a recovery code
  assert.equal(S.recoveryLeft(u.id), 10); // and it was not spent
  assert.equal(row().totp_pending_secret !== null, true);
  const newCode = at(r.body.secret);
  const ok = await rconfirm({ code: newCode });
  assert.equal(ok.status, 200); assert.equal(ok.body.recovery.length, 10);
  for (const x of ok.body.recovery) assert.match(x, /^[2-9A-HJKMNP-Z]{5}-[2-9A-HJKMNP-Z]{5}$/);
  const after = row();
  assert.deepEqual([after.totp_pending_secret, after.totp_pending_at], [null, null]);
  assert.equal(after.totp_last_step >= T.stepOf(Date.now() / 1000) - 1, true);
  assert.deepEqual(T.unbase32(unseal(after.totp_secret)), T.unbase32(r.body.secret));
  assert.notDeepEqual(T.unbase32(unseal(after.totp_secret)), oldSecret);
  assert.equal(S.verifyCode(u.id, newCode), 'bad'); // the confirming code cannot be replayed
  assert.equal((await rconfirm({ code: newCode })).status, 409); // nor confirmed twice
  assert.equal(S.verifyCode(u.id, T.hotp(oldSecret, T.stepOf(Date.now() / 1000))), 'bad'); // the old app is done
  assert.equal(S.verifyCode(u.id, T.hotp(oldSecret, T.stepOf(Date.now() / 1000) + 1)), 'bad');
  assert.equal(S.verifyCode(u.id, rec[2]), 'bad'); // the old recovery codes are gone
  assert.equal(S.verifyCode(u.id, ok.body.recovery[0]), 'ok'); // the new ones work
  db.run('DELETE FROM throttle');
  assert.equal(S.verifyCode(u.id, at(r.body.secret, 1)), 'ok'); // the new app signs in
});

test('replace/confirm: wrong codes count toward the same lock', async () => {
  await enable(); rewind();
  const r = await replace({ code: code() });
  for (let i = 0; i < 5; i++) assert.equal((await rconfirm({ code: '000000' })).status, 422);
  const l = await rconfirm({ code: at(r.body.secret) });
  assert.deepEqual([l.status, l.body.code], [429, 'bp_2fa_locked']);
  assert.equal(S.verifyCode(u.id, code(1)), 'locked');
});

test('disable clears a pending replacement', async () => {
  await enable(); rewind();
  await replace({ code: code() });
  assert.notEqual(row().totp_pending_secret, null);
  S.disable(u.id);
  assert.deepEqual([row().totp_pending_secret, row().totp_pending_at], [null, null]);
  assert.equal((await rconfirm({ code: '123456' })).status, 409);
});

test('replace is per member: Bob\'s session cannot start, confirm or see Ann\'s replacement; Ann\'s codes do not prove Bob', async () => {
  const annRec = await enable(); rewind();
  const w = await addUser({ email: 'bob@example.test' }); const cw = client(app, await sessionFor(w));
  await cw('POST', '/api/bp/v1/account/2fa/start'); await cw('POST', '/api/bp/v1/account/2fa/confirm', { code: code(0, w.id) });
  const r = await replace({ code: code() });
  assert.equal((await cw('POST', '/api/bp/v1/account/2fa/replace', { code: annRec[0] })).status, 422);
  assert.equal((await cw('POST', '/api/bp/v1/account/2fa/replace/confirm', { code: at(r.body.secret) })).status, 409); // Bob has none pending
  assert.equal(row(w.id).totp_pending_secret, null);
  assert.notEqual(row().totp_pending_secret, null);
  assert.equal(S.recoveryLeft(u.id), 10);
  assert.equal((await rconfirm({ code: at(r.body.secret) })).status, 200); // Ann's is untouched
});

test('replace works where two-step is mandatory (the off route stays refused there)', async () => {
  await enable(); rewind();
  process.env.MAM_TWOSTEP_REQUIRED = '1';
  try {
    const r = await replace({ code: code() });
    assert.equal(r.status, 200);
    assert.equal((await rconfirm({ code: at(r.body.secret) })).status, 200);
    assert.equal((await c('POST', '/api/bp/v1/account/2fa/off', { code: '000000' })).status, 403);
  } finally { process.env.MAM_TWOSTEP_REQUIRED = '0'; }
});
