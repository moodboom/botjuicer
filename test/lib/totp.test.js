// lib/totp.js (RFC 4226 / 6238 / 4648 vectors) and lib/twostep.js (set-up, window, replay, throttle, recovery codes, challenge rows).
import { addUser, freshDb, load } from '../helpers.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const T = await load('lib/totp.js');
const S = await load('lib/twostep.js');
const { unseal } = await load('lib/seal.js');
const { sha } = await load('lib/auth.js');
const RFC = Buffer.from('12345678901234567890');

test('base32: RFC 4648 vectors, round trip, case/space tolerant, junk rejected', () => {
  const v = { '': '', f: 'MY', fo: 'MZXQ', foo: 'MZXW6', foob: 'MZXW6YQ', fooba: 'MZXW6YTB', foobar: 'MZXW6YTBOI' };
  for (const [plain, enc] of Object.entries(v)) { assert.equal(T.base32(Buffer.from(plain)), enc); assert.equal(T.unbase32(enc).toString(), plain); }
  assert.equal(T.unbase32('mzxw 6ytb-oi').toString(), 'foobar');
  assert.equal(T.unbase32('MZXW1'), null);
  assert.equal(T.base32(T.newSecret()).length, 32);
  assert.notDeepEqual(T.newSecret(), T.newSecret());
});

test('HOTP: the RFC 4226 Appendix D vectors', () => {
  ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'].forEach((want, c) => assert.equal(T.hotp(RFC, c), want, `counter ${c}`));
});

test('TOTP: the RFC 6238 Appendix B SHA-1 vectors (8 digits), and their 6-digit forms', () => {
  const rows = [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130']];
  for (const [t, code] of rows) { assert.equal(T.totp(RFC, t, 8), code, `T=${t}`); assert.equal(T.totp(RFC, t), code.slice(2), `6 digits T=${t}`); }
});

test('matchStep: the current step and one either side; two away, wrong, short and non-numeric codes do not match; a spent step is refused', () => {
  const t = 1234567890, cur = T.stepOf(t), at = (s) => T.hotp(RFC, s);
  assert.equal(T.matchStep(RFC, at(cur), t), cur);
  assert.equal(T.matchStep(RFC, at(cur - 1), t), cur - 1);
  assert.equal(T.matchStep(RFC, at(cur + 1), t), cur + 1);
  assert.equal(T.matchStep(RFC, at(cur + 2), t), 0);
  assert.equal(T.matchStep(RFC, at(cur - 2), t), 0);
  assert.equal(T.matchStep(RFC, at(cur), t, { after: cur }), 0); // replay
  assert.equal(T.matchStep(RFC, at(cur - 1), t, { after: cur }), 0); // older than the last accepted
  assert.equal(T.matchStep(RFC, at(cur + 1), t, { after: cur }), cur + 1);
  for (const bad of ['', '12345', '1234567', 'abcdef', null, undefined, '12 345']) assert.equal(T.matchStep(RFC, bad, t), 0, String(bad));
  assert.equal(T.matchStep(RFC, ` ${at(cur).slice(0, 3)} ${at(cur).slice(3)} `, t), cur); // spaces as an app shows them
});

let u;
beforeEach(async () => { await freshDb(); u = await addUser({ email: 'two@example.test' }); });
const secretOf = (uid = u.id) => T.unbase32(unseal(db.get('SELECT totp_secret FROM users WHERE id = :id', { id: uid }).totp_secret));
const row = () => db.get('SELECT * FROM users WHERE id = :id', { id: u.id });
const codeAt = (t, off = 0) => T.hotp(secretOf(), T.stepOf(t) + off);
const NOW = 1_900_000_000;
const on = () => { S.begin(u); const r = S.confirm(u.id, codeAt(NOW), NOW); assert.ok(r.recovery, JSON.stringify(r)); return r.recovery; };

test('begin: a base32 secret, the otpauth URI with the brand and address, an SVG QR; stored SEALED, not on yet; a second begin while unconfirmed gives the SAME secret (a reloaded page), a new one once it was turned off', () => {
  const r = S.begin(u);
  assert.match(r.secret, /^[A-Z2-7]{32}$/);
  assert.equal(r.uri, `otpauth://totp/my%20AI%20mind:two%40example.test?secret=${r.secret}&issuer=my%20AI%20mind&algorithm=SHA1&digits=6&period=30`);
  assert.match(r.qr, /^<svg [^>]*viewBox/);
  const stored = row();
  assert.notEqual(stored.totp_secret, r.secret); assert.ok(!stored.totp_secret.includes(r.secret));
  assert.equal(unseal(stored.totp_secret), r.secret);
  assert.equal(stored.totp_confirmed_at, null); assert.equal(S.isOn(stored), false);
  const again = S.begin(row());
  assert.equal(again.secret, r.secret); assert.equal(again.uri, r.uri); assert.equal(row().totp_secret, stored.totp_secret);
  S.disable(u.id);
  assert.notEqual(S.begin(row()).secret, r.secret);
});

test('confirm: needs a started set-up and a right code; turns on, returns 10 recovery codes (XXXXX-XXXXX, no ambiguous characters) stored only as sha256', () => {
  assert.deepEqual(S.confirm(u.id, '123456', NOW), { error: 'none' });
  S.begin(u);
  assert.deepEqual(S.confirm(u.id, '000000', NOW), { error: 'bad' });
  assert.equal(S.isOn(row()), false);
  const r = S.confirm(u.id, codeAt(NOW), NOW);
  assert.equal(r.recovery.length, 10); assert.equal(new Set(r.recovery).size, 10);
  for (const c of r.recovery) assert.match(c, /^[2-9A-HJKMNP-Z]{5}-[2-9A-HJKMNP-Z]{5}$/);
  assert.equal(S.isOn(row()), true); assert.equal(row().totp_last_step, T.stepOf(NOW));
  const stored = db.all('SELECT code_hash, used_at FROM recovery_codes WHERE user_id = :u', { u: u.id });
  assert.equal(stored.length, 10);
  assert.deepEqual(stored.map((x) => x.code_hash).sort(), r.recovery.map((c) => sha(c.replace('-', ''))).sort());
  assert.ok(stored.every((x) => x.used_at === null));
  assert.deepEqual(S.confirm(u.id, codeAt(NOW, 1), NOW), { error: 'none' }); // already on: no second confirm
});

test('verifyCode: replay is refused, one step either side passes, two do not', () => {
  on();
  assert.equal(S.verifyCode(u.id, codeAt(NOW), NOW), 'bad'); // the confirm spent this step
  assert.equal(S.verifyCode(u.id, codeAt(NOW, 1), NOW), 'ok');
  assert.equal(S.verifyCode(u.id, codeAt(NOW, 1), NOW), 'bad'); // replay of the accepted code
  assert.equal(S.verifyCode(u.id, codeAt(NOW, -1), NOW + 30), 'bad'); // older than the last accepted step
  assert.equal(S.verifyCode(u.id, codeAt(NOW, 4), NOW + 90), 'ok'); // a later window (now = step+3, code of step+4)
  assert.equal(S.verifyCode(u.id, codeAt(NOW, 7), NOW + 90), 'bad'); // far future (step+3 +4)
});

test('verifyCode: a member without two-step never passes; a code with spaces passes', () => {
  assert.equal(S.verifyCode(u.id, '123456', NOW), 'bad');
  on();
  const c = codeAt(NOW, 1);
  assert.equal(S.verifyCode(u.id, `${c.slice(0, 3)} ${c.slice(3)}`, NOW), 'ok');
});

test('throttle: 5 wrong in a row lock the member (even the right code), the window is 15 minutes, a right code clears the count', () => {
  on();
  for (let i = 0; i < 4; i++) assert.equal(S.verifyCode(u.id, '000000', NOW), 'bad');
  assert.equal(S.verifyCode(u.id, codeAt(NOW, 1), NOW), 'ok'); // the 5th try is right: counter cleared
  for (let i = 0; i < 5; i++) assert.equal(S.verifyCode(u.id, '000000', NOW), 'bad');
  assert.equal(S.lockedOut(u.id), true);
  assert.equal(S.verifyCode(u.id, codeAt(NOW, 2), NOW + 60), 'locked'); // a fresh, valid step: still locked
  assert.equal(S.verifyCode(u.id, 'ABCDE-FGHJK', NOW), 'locked');
  const t = db.get("SELECT * FROM throttle WHERE key = :k", { k: `2fa:${u.id}` });
  assert.ok(Math.abs(t.until - (Math.floor(Date.now() / 1000) + 900)) < 5);
  db.run('UPDATE throttle SET until = 1 WHERE key = :k', { k: `2fa:${u.id}` });
  assert.equal(S.lockedOut(u.id), false);
  assert.equal(S.verifyCode(u.id, codeAt(NOW, 2), NOW + 60), 'ok');
});

test('recovery codes: single use, case/dash/space tolerant, wrong ones count; a used one never works again; new codes replace the old', () => {
  const codes = on();
  const c = codes[3];
  assert.equal(S.verifyCode(u.id, c.toLowerCase().replace('-', ' '), NOW), 'ok');
  assert.equal(S.verifyCode(u.id, c, NOW), 'bad');
  assert.equal(S.recoveryLeft(u.id), 9);
  assert.equal(S.verifyCode(u.id, codes[4], NOW), 'ok');
  assert.equal(S.verifyCode(u.id, 'AAAAA-AAAAA', NOW), 'bad');
  assert.equal(S.verifyCode(u.id, '23456', NOW), 'bad'); // wrong length
  const fresh = S.newRecoveryCodes(u.id);
  assert.equal(S.recoveryLeft(u.id), 10);
  assert.equal(S.verifyCode(u.id, codes[5], NOW), 'bad');
  assert.equal(S.verifyCode(u.id, fresh[0], NOW), 'ok');
});

test('a recovery code of another member does not work', async () => {
  const codes = on();
  const w = await addUser();
  db.run("UPDATE users SET totp_secret = :s, totp_confirmed_at = 1 WHERE id = :id", { s: db.get('SELECT totp_secret FROM users WHERE id = :id', { id: u.id }).totp_secret, id: w.id });
  assert.equal(S.verifyCode(w.id, codes[0], NOW), 'bad');
});

test('disable: secret, confirmation, recovery codes and pending challenges go; the member is plain again', () => {
  on();
  const id = S.createChallenge(u.id);
  S.disable(u.id);
  const r = row();
  assert.deepEqual([r.totp_secret, r.totp_confirmed_at, r.totp_last_step], [null, null, 0]);
  assert.equal(db.all('SELECT * FROM recovery_codes').length, 0);
  assert.equal(S.challenge(id), null);
});

test('challenge rows: only the sha256 of the cookie value is stored; expiry; a member whose two-step was switched off has no challenge', () => {
  on();
  const id = S.createChallenge(u.id, '/app/?x=1');
  assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(db.all('SELECT * FROM twofa_pending WHERE hash = :h', { h: id }).length, 0);
  assert.deepEqual([S.challenge(id).user.id, S.challenge(id).redirect], [u.id, '/app/?x=1']);
  assert.equal(S.challenge('x'), null); assert.equal(S.challenge('a'.repeat(64)), null); assert.equal(S.challenge(undefined), null);
  db.run('UPDATE twofa_pending SET expires_at = 1');
  assert.equal(S.challenge(id), null);
  assert.equal(db.all('SELECT * FROM twofa_pending').length, 0); // the expired row was deleted
  const id2 = S.createChallenge(u.id);
  db.run('UPDATE users SET totp_confirmed_at = NULL WHERE id = :id', { id: u.id });
  assert.equal(S.challenge(id2), null);
  assert.ok(Math.abs(db.get('SELECT expires_at FROM twofa_pending').expires_at - (Math.floor(Date.now() / 1000) + 300)) < 5);
});

test('the per-IP cap on the code page: 60 per 10 minutes', () => {
  for (let i = 0; i < 60; i++) assert.equal(S.challengeAllowed('9.9.9.9'), true);
  assert.equal(S.challengeAllowed('9.9.9.9'), false);
  assert.equal(S.challengeAllowed('9.9.9.8'), true);
});
