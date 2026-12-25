import { addUser, freshDb } from '../helpers.js';
import { test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
process.env.MAM_ADMIN_EMAILS = ' Boss@Example.test , other@example.test';
const db = await freshDb();
const A = await import('../../server/lib/auth.js');
const sha = (s) => createHash('sha256').update(s).digest('hex');
const now = () => Math.floor(Date.now() / 1000);
let log;
beforeEach(() => {
  db.run('DELETE FROM users'); db.run('DELETE FROM throttle');
  mock.restoreAll();
  log = mock.method(console, 'log', () => {});
});
// The URL the last MAIL-LINK line carried.
const lastLink = () => new URL(log.mock.calls.at(-1).arguments[0].replace('MAIL-LINK: ', ''));

test('hashPassword: scrypt$salt$hash with a random salt each time', () => {
  const a = A.hashPassword('secret123'), b = A.hashPassword('secret123');
  assert.match(a, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.notEqual(a, b);
});

test('verifyPassword: right password true; wrong, empty and unicode-different false', () => {
  const h = A.hashPassword('pässword1');
  assert.equal(A.verifyPassword('pässword1', h), true);
  assert.equal(A.verifyPassword('password1', h), false);
  assert.equal(A.verifyPassword('', h), false);
});

test('verifyPassword: malformed stored hashes are false, never throw', () => {
  for (const bad of ['', 'x', 'bcrypt$a$b', 'scrypt$$abc', 'scrypt$abcd$', null, undefined, 'scrypt$abcd']) {
    assert.equal(A.verifyPassword('pw', bad), false, String(bad));
  }
});

test('passwordProblem: short, mismatch, ok', () => {
  assert.match(A.passwordProblem('short', 'short'), /at least 8/);
  assert.match(A.passwordProblem('longenough', 'different1'), /do not match/);
  assert.equal(A.passwordProblem('longenough', 'longenough'), '');
});

test('loginUrl builds /login/ with an encoded query', () => {
  assert.equal(A.loginUrl(), 'http://localhost:3000/login/');
  assert.equal(A.loginUrl({ a: 'b c' }), 'http://localhost:3000/login/?a=b+c');
});

test('signup: creates an unverified member, mails a verify link, stores the hash not the token', async () => {
  const r = await A.signup('alice@example.test', 'password1', 'Alice');
  assert.equal(r.user.role, 'member');
  assert.equal(r.user.verified_at, null);
  assert.equal(r.user.display_name, 'Alice');
  assert.equal(r.user.login, 'alice');
  const link = lastLink();
  assert.equal(link.searchParams.get('action'), 'verify');
  const token = link.searchParams.get('token');
  const row = db.get("SELECT * FROM tokens WHERE kind = 'verify'");
  assert.equal(row.hash, sha(token));
  assert.notEqual(row.hash, token);
  assert.ok(row.expires_at > now() + 47 * 3600 && row.expires_at <= now() + 48 * 3600);
});

// anybody can sign up with any address, so the role waits for the proof of the mailbox.
test('an email in MAM_ADMIN_EMAILS (case-insensitive, trimmed list) is a member at sign-up and becomes admin when the address is verified (the link, or a password reset)', async () => {
  const log = mock.method(console, 'log', () => {});
  const tokenOf = () => new URL(log.mock.calls.filter((c) => String(c.arguments[0]).startsWith('MAIL-LINK')).at(-1).arguments[0].slice(11)).searchParams;
  const boss = await A.signup('BOSS@example.test', 'password1'); await A.lastMail;
  assert.equal(boss.user.role, 'member');
  assert.equal(A.verifyEmail(boss.user.id, tokenOf().get('token')).role, 'admin');
  const other = await A.signup('other@example.test', 'password1');
  assert.equal(other.user.role, 'member');
  A.resetPassword(other.user, 'password2');
  assert.equal(db.get('SELECT role FROM users WHERE id = :i', { i: other.user.id }).role, 'admin');
  const nobody = await A.signup('nobody@example.test', 'password1'); await A.lastMail;
  assert.equal(A.verifyEmail(nobody.user.id, tokenOf().get('token')).role, 'member');
  assert.equal(A.createUser('third@example.test', '', '!x', true).role, 'member');
  db.run("DELETE FROM users WHERE email = 'boss@example.test'");
  assert.equal(A.createUser('boss@example.test', '', '!x', true).role, 'admin'); // made verified (Google / Apple vouched for the address): at once
});

test('signup: display name defaults to the email local part', async () => {
  assert.equal((await A.signup('zed@example.test', 'password1')).user.display_name, 'zed');
});

test('signup: invalid email, short password, duplicate email are errors and create nothing', async () => {
  assert.match((await A.signup('nope', 'password1')).error, /valid email/);
  assert.match((await A.signup('a@b', 'password1')).error, /valid email/);
  assert.match((await A.signup('ok@example.test', 'short')).error, /at least 8/);
  await A.signup('dup@example.test', 'password1');
  assert.match((await A.signup('dup@example.test', 'password1')).error, /already uses that email/);
  assert.match((await A.signup('DUP@example.test', 'password1')).error, /already uses that email/);
  assert.equal(db.all('SELECT * FROM users').length, 1);
});

test('signup: duplicate login stem gets a numeric suffix', async () => {
  const a = await A.signup('sam@one.test', 'password1');
  const b = await A.signup('sam@two.test', 'password1');
  const c = await A.signup('sam@three.test', 'password1');
  assert.deepEqual([a.user.login, b.user.login, c.user.login], ['sam', 'sam2', 'sam3']);
});

test('signup: login stem strips odd characters, empty falls back to "member"', async () => {
  assert.equal((await A.signup('a+b!c@example.test', 'password1')).user.login, 'abc');
  assert.equal((await A.signup('+++@example.test', 'password1')).user.login, 'member');
});

test('verifyEmail: good token verifies and is single use', async () => {
  const { user } = await A.signup('v@example.test', 'password1');
  const token = lastLink().searchParams.get('token');
  assert.equal(A.verifyEmail(user.id, 'wrong'), null);
  const ok = A.verifyEmail(user.id, token);
  assert.ok(ok.verified_at);
  assert.equal(A.verifyEmail(user.id, token), null);
  assert.equal(db.get('SELECT * FROM tokens'), undefined);
});

test('verifyEmail: expired token, unknown user, empty token all null', async () => {
  const { user } = await A.signup('e@example.test', 'password1');
  const token = lastLink().searchParams.get('token');
  assert.equal(A.verifyEmail(user.id, ''), null);
  assert.equal(A.verifyEmail(9999, token), null);
  assert.equal(A.verifyEmail('abc', token), null);
  db.run('UPDATE tokens SET expires_at = :t', { t: now() - 1 });
  assert.equal(A.verifyEmail(user.id, token), null);
});

test('verifyEmail: a new mint replaces the older token', async () => {
  const { user } = await A.signup('r@example.test', 'password1');
  const first = lastLink().searchParams.get('token');
  await A.resend('r@example.test');
  const second = lastLink().searchParams.get('token');
  assert.notEqual(first, second);
  assert.equal(db.all('SELECT * FROM tokens').length, 1);
  assert.equal(A.verifyEmail(user.id, first), null);
  assert.ok(A.verifyEmail(user.id, second));
});

test('a verify token cannot be used as a reset key and vice versa', async () => {
  const { user } = await A.signup('k@example.test', 'password1');
  const token = lastLink().searchParams.get('token');
  assert.equal(A.checkReset(token, user.login), null);
});

test('resend: unknown address and already-verified address send nothing', async () => {
  await A.resend('ghost@example.test');
  const v = await addUser({ email: 'v@example.test' });
  await A.resend(v.email);
  await A.resend(undefined);
  assert.equal(log.mock.callCount(), 0);
});

test('authenticate: by login and by email (case-insensitive), verified only', async () => {
  const { user } = await A.signup('Login@example.test', 'password1');
  A.verifyEmail(user.id, lastLink().searchParams.get('token'));
  assert.equal(A.authenticate('login', 'password1').user.id, user.id);
  assert.equal(A.authenticate('LOGIN@EXAMPLE.TEST', 'password1').user.id, user.id);
  assert.equal(A.authenticate('  login  ', 'password1').user.id, user.id);
});

test('authenticate: wrong password and unknown user give the identical error', async () => {
  const { user } = await A.signup('same@example.test', 'password1');
  A.verifyEmail(user.id, lastLink().searchParams.get('token'));
  const a = A.authenticate('same', 'nope'), b = A.authenticate('ghost', 'password1');
  assert.deepEqual(a, b);
  assert.match(a.error, /did not match/);
  assert.equal(A.authenticate('', '').error, a.error);
});

test('authenticate: unverified account is refused with the unverified flag only after the correct password', async () => {
  await A.signup('unv@example.test', 'password1');
  const wrong = A.authenticate('unv', 'badpassword');
  assert.equal(wrong.unverified, undefined);
  const right = A.authenticate('unv', 'password1');
  assert.equal(right.unverified, true);
  assert.match(right.error, /verify your email/);
});

test('lost: mails a reset link for login or email; unknown/empty account is silent', async () => {
  const u = await addUser({ login: 'lena', email: 'lena@example.test' });
  await A.lost('ghost');
  await A.lost('');
  assert.equal(log.mock.callCount(), 0);
  await A.lost('lena@example.test');
  const link = lastLink();
  assert.equal(link.searchParams.get('action'), 'rp');
  assert.equal(link.searchParams.get('login'), 'lena');
  assert.ok(A.checkReset(link.searchParams.get('key'), 'lena'));
  await A.lost('lena');
  assert.equal(log.mock.callCount(), 2);
  assert.equal(db.get("SELECT user_id FROM tokens WHERE kind = 'reset'").user_id, u.id);
});

test('checkReset: wrong key, wrong login, expired all null', async () => {
  await addUser({ login: 'rita', email: 'rita@example.test' });
  await A.lost('rita');
  const key = lastLink().searchParams.get('key');
  assert.equal(A.checkReset('bad', 'rita'), null);
  assert.equal(A.checkReset(key, 'someoneelse'), null);
  assert.equal(A.checkReset(key, undefined), null);
  db.run('UPDATE tokens SET expires_at = :t', { t: now() - 1 });
  assert.equal(A.checkReset(key, 'rita'), null);
});

test('resetPassword: sets a new hash, spends the token, verifies the address', async () => {
  const u = await addUser({ login: 'paul', email: 'paul@example.test', verified: false, pass_hash: A.hashPassword('oldpassword') });
  await A.lost('paul');
  const key = lastLink().searchParams.get('key');
  const user = A.checkReset(key, 'paul');
  A.resetPassword(user, 'newpassword1');
  const row = db.get('SELECT * FROM users WHERE id = :id', { id: u.id });
  assert.equal(A.verifyPassword('newpassword1', row.pass_hash), true);
  assert.equal(A.verifyPassword('oldpassword', row.pass_hash), false);
  assert.ok(row.verified_at);
  assert.equal(A.checkReset(key, 'paul'), null);
});

test('resetPassword of an UNVERIFIED account empties what a stranger may have set (name, two-step set-up, recovery codes) and ends every pending sign-up, mailed link and session; returns true', async () => {
  const r = await A.signup('vic@example.test', 'attacker-pw-1', 'Mallory');
  const uid = r.user.id, cookie = A.createPending(uid);
  db.run("UPDATE users SET totp_secret = 'x', totp_pending_secret = 'y', totp_pending_at = 5, totp_setup_sid = 'z' WHERE id = :i", { i: uid });
  db.run("INSERT INTO recovery_codes (user_id, code_hash) VALUES (:i, 'h')", { i: uid });
  db.run("INSERT INTO sessions (id, user_id, csrf, created_at, last_seen, ua) VALUES ('s1', :i, 'c', 1, 1, '')", { i: uid });
  db.run("INSERT INTO twofa_pending (hash, user_id, redirect_to, expires_at) VALUES ('h', :i, '', 9999999999)", { i: uid });
  assert.equal(A.resetPassword(db.get('SELECT * FROM users WHERE id = :i', { i: uid }), 'victim-pw-1'), true);
  const row = db.get('SELECT * FROM users WHERE id = :i', { i: uid });
  assert.ok(row.verified_at);
  assert.equal(row.display_name, 'vic');
  assert.deepEqual([row.totp_secret, row.totp_confirmed_at, row.totp_pending_secret, row.totp_pending_at, row.totp_setup_sid], [null, null, null, null, null]);
  assert.equal(A.verifyPassword('attacker-pw-1', row.pass_hash), false);
  for (const t of ['pending_signups', 'tokens', 'sessions', 'recovery_codes', 'twofa_pending']) assert.equal(db.get(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id = :i`, { i: uid }).n, 0, t);
  assert.equal(A.pendingUser(cookie), null);
});

test('resetPassword of a VERIFIED account keeps the name, two-step and recovery codes; sessions, pending rows, tokens and waiting code steps still end; returns false', async () => {
  const u = await addUser({ login: 'kept', email: 'kept@example.test', pass_hash: A.hashPassword('oldpassword') });
  db.run("UPDATE users SET display_name = 'Kept Name', totp_secret = 'x', totp_confirmed_at = 7 WHERE id = :i", { i: u.id });
  db.run("INSERT INTO recovery_codes (user_id, code_hash) VALUES (:i, 'h')", { i: u.id });
  db.run("INSERT INTO sessions (id, user_id, csrf, created_at, last_seen, ua) VALUES ('s2', :i, 'c', 1, 1, '')", { i: u.id });
  db.run("INSERT INTO twofa_pending (hash, user_id, redirect_to, expires_at) VALUES ('h2', :i, '', 9999999999)", { i: u.id });
  A.createPending(u.id);
  assert.equal(A.resetPassword(db.get('SELECT * FROM users WHERE id = :i', { i: u.id }), 'newpassword1'), false);
  const row = db.get('SELECT * FROM users WHERE id = :i', { i: u.id });
  assert.deepEqual([row.display_name, row.totp_secret, row.totp_confirmed_at], ['Kept Name', 'x', 7]);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = :i', { i: u.id }).n, 1);
  for (const t of ['pending_signups', 'tokens', 'sessions', 'twofa_pending']) assert.equal(db.get(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id = :i`, { i: u.id }).n, 0, t);
});

test('verifyEmail ends every pending sign-up of the account (the browser that opens the link is the one signed in)', async () => {
  const r = await A.signup('two@example.test', 'password1'); await A.lastMail;
  const c1 = A.createPending(r.user.id), c2 = A.createPending(r.user.id);
  assert.ok(A.verifyEmail(r.user.id, lastLink().searchParams.get('token')));
  assert.equal(A.pendingUser(c1), null); assert.equal(A.pendingUser(c2), null);
});

test('throttle: locks at exactly 6 failures, not before', () => {
  for (let i = 1; i <= 5; i++) { A.throttleFail('1.2.3.4'); assert.equal(A.throttleLocked('1.2.3.4'), false, `after ${i}`); }
  A.throttleFail('1.2.3.4');
  assert.equal(A.throttleLocked('1.2.3.4'), true);
  assert.equal(A.MAX_FAILS, 6);
});

test('throttle: keyed per IP', () => {
  for (let i = 0; i < 6; i++) A.throttleFail('9.9.9.9');
  assert.equal(A.throttleLocked('9.9.9.9'), true);
  assert.equal(A.throttleLocked('8.8.8.8'), false);
});

test('throttle: lock ends when the window passes, and a new failure restarts the count at 1', () => {
  for (let i = 0; i < 6; i++) A.throttleFail('5.5.5.5');
  db.run("UPDATE throttle SET until = :t WHERE key = 'ip:5.5.5.5'", { t: now() - 1 });
  assert.equal(A.throttleLocked('5.5.5.5'), false);
  A.throttleFail('5.5.5.5');
  assert.equal(db.get("SELECT fails FROM throttle WHERE key = 'ip:5.5.5.5'").fails, 1);
});

test('throttle: each failure pushes the window out 15 minutes', () => {
  A.throttleFail('6.6.6.6');
  const u = db.get("SELECT until FROM throttle WHERE key = 'ip:6.6.6.6'").until;
  assert.ok(u >= now() + 15 * 60 - 1 && u <= now() + 15 * 60 + 1);
});

test('throttle: clear removes the record', () => {
  for (let i = 0; i < 6; i++) A.throttleFail('7.7.7.7');
  A.throttleClear('7.7.7.7');
  assert.equal(A.throttleLocked('7.7.7.7'), false);
  assert.equal(db.get("SELECT * FROM throttle WHERE key = 'ip:7.7.7.7'"), undefined);
});

test('signup: MAM_SIGNUP_DAY_CAP refuses the account past the cap (no user row); the mail does not hold up the answer', async () => {
  process.env.MAM_SIGNUP_DAY_CAP = '2';
  try {
    assert.ok((await A.signup('cap1@example.test', 'password1')).user);
    assert.ok((await A.signup('cap2@example.test', 'password1')).user);
    const r = await A.signup('cap3@example.test', 'password1');
    assert.match(r.error, /limit for new accounts/);
    assert.equal(r.user, undefined);
  } finally { delete process.env.MAM_SIGNUP_DAY_CAP; }
  await A.lastMail; // account mail is sent behind the response: this is the handle on the newest send
});
