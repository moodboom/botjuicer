// twostep.js: optional two-step sign-in with an authenticator app (TOTP), docs/design/sign-in.md. The secret lives sealed in users.totp_secret
// (NULL = off; with totp_confirmed_at NULL = set-up started), the last accepted step in users.totp_last_step (no replay), ten single-use
// recovery codes as sha256 in recovery_codes, and the sign-in "first factor passed, code still to come" state in twofa_pending
// (bound to the browser by the cookie mam_2fa). Wrong codes are throttled: 5 per 15 minutes per member, shared by the sign-in and the set-up.
// "Set up again" (a new phone or app) keeps a replacement secret in users.totp_pending_secret / totp_pending_at until its first code: only
// totp_secret ever signs anybody in, so an abandoned replacement changes nothing.
import { randomBytes, randomInt } from 'node:crypto';
import { get, run, tx } from './db.js';
import { config } from './config.js';
import { seal, unseal } from './seal.js';
import { sha, hit } from './auth.js';
import { base32, matchStep, newSecret, unbase32 } from './totp.js';
import { encode, toSvg } from './qr.js';

export const MFA_COOKIE = 'mam_2fa';
export const CHALLENGE_TTL = 5 * 60;
export const MAX_WRONG = 5;
const WRONG_WINDOW = 15 * 60;
export const REPLACE_TTL = 15 * 60; // a pending replacement secret lives this long
const now = () => Math.floor(Date.now() / 1000);
// no 0 O 1 I L: nothing to misread when a code is copied by hand
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

export const isOn = (user) => !!(user && user.totp_secret && user.totp_confirmed_at);

/* ---- the wrong-code counter (table throttle, key 2fa:<uid>) ---- */
const wrongKey = (uid) => `2fa:${uid}`;
export function lockedOut(uid) {
  const r = get('SELECT * FROM throttle WHERE key = :k', { k: wrongKey(uid) });
  return !!r && r.until > now() && r.fails >= MAX_WRONG;
}
function countWrong(uid) {
  const r = get('SELECT * FROM throttle WHERE key = :k', { k: wrongKey(uid) });
  const live = r && r.until > now();
  run(`INSERT INTO throttle (key, fails, until) VALUES (:k, :f, :u)
       ON CONFLICT (key) DO UPDATE SET fails = excluded.fails, until = excluded.until`,
  { k: wrongKey(uid), f: (live ? r.fails : 0) + 1, u: live ? r.until : now() + WRONG_WINDOW });
}
const clearWrong = (uid) => run('DELETE FROM throttle WHERE key = :k', { k: wrongKey(uid) });

/* ---- recovery codes ---- */
const normCode = (c) => String(c || '').toUpperCase().replace(/[\s-]/g, '');
const codeHash = (c) => sha(normCode(c));
// Ten new codes (replacing any older ones), returned ONCE in the shown form XXXXX-XXXXX; only their sha256 is kept.
export function newRecoveryCodes(uid) {
  const codes = Array.from({ length: 10 }, () => Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join(''));
  tx(() => {
    run('DELETE FROM recovery_codes WHERE user_id = :uid', { uid });
    for (const c of codes) run('INSERT INTO recovery_codes (user_id, code_hash) VALUES (:uid, :h)', { uid, h: codeHash(c) });
  });
  return codes.map((c) => `${c.slice(0, 5)}-${c.slice(5)}`);
}
export const recoveryLeft = (uid) => get('SELECT COUNT(*) AS n FROM recovery_codes WHERE user_id = :uid AND used_at IS NULL', { uid }).n;
function takeRecovery(uid, code) {
  const c = normCode(code);
  if (c.length !== 10) return false;
  const row = get('SELECT id FROM recovery_codes WHERE user_id = :uid AND code_hash = :h AND used_at IS NULL', { uid, h: codeHash(c) });
  return !!row && run('UPDATE recovery_codes SET used_at = :t WHERE id = :id AND used_at IS NULL', { t: now(), id: row.id }).changes === 1;
}

/* ---- the code check ---- */
// The step a code matches for a sealed secret, after `after`; 0 when none (or the secret is unreadable).
function stepFor(sealed, code, at, after) {
  let secret = null;
  try { secret = unbase32(unseal(sealed)); } catch { return 0; }
  return secret && secret.length ? matchStep(secret, code, at, { after }) : 0;
}
// Does `code` match the member's secret at a step after the last accepted one? Spends the step (no replay): true / false.
function takeTotp(user, code, at = now()) {
  const step = stepFor(user.totp_secret, code, at, user.totp_last_step || 0);
  // the UPDATE is the lock: two requests with the same code cannot both move last_step past the same step
  return step > 0 && run('UPDATE users SET totp_last_step = :s WHERE id = :id AND totp_last_step < :s', { s: step, id: user.id }).changes === 1;
}
// A code typed at sign-in or when turning it off: a 6-digit app code, or a recovery code. 'ok' | 'bad' | 'locked'. A wrong one is counted;
// the fifth in 15 minutes locks the member's checks (the sign-in challenge is dropped by the caller).
export function verifyCode(uid, input, at = now()) {
  if (lockedOut(uid)) return 'locked';
  const user = get('SELECT * FROM users WHERE id = :id', { id: uid });
  const text = String(input || '').trim();
  const ok = !!user && isOn(user) && (/^\d{6}$/.test(text.replace(/\s/g, '')) ? takeTotp(user, text, at) : takeRecovery(uid, text));
  if (ok) { clearWrong(uid); return 'ok'; }
  countWrong(uid);
  return 'bad';
}

/* ---- set-up ---- */
export const otpauthUri = (secretB32, email) => {
  const brand = encodeURIComponent(config.brand);
  return `otpauth://totp/${brand}:${encodeURIComponent(email)}?secret=${secretB32}&issuer=${brand}&algorithm=SHA1&digits=6&period=30`;
};
// Start the set-up: a secret, sealed. Returns { secret (base32), uri, qr (svg string, '' if it cannot be drawn) }. While the set-up is
// unconfirmed the SAME secret comes back: the page is drawn again by a reload (every roll reloads open pages) or a second visit, and a
// fresh secret each time left the phone holding the one scanned before ("That code did not match", 2026-12-18).
// The same secret comes back ONLY to the session that started the set-up (sessionId; its sha256 is kept in users.totp_setup_sid): any
// other session of the account starts a NEW one, which replaces the first. A second session must never read the secret the member is
// about to confirm.
export function begin(user, sessionId = '') {
  let secret = '';
  const sid = sha(`2fa-setup:${sessionId}`);
  if (user.totp_secret && !user.totp_confirmed_at && user.totp_setup_sid === sid) { try { secret = unseal(user.totp_secret); } catch { /* unreadable: a new one */ } }
  if (!/^[A-Z2-7]{16,}$/.test(secret)) {
    secret = base32(newSecret());
    run('UPDATE users SET totp_secret = :s, totp_confirmed_at = NULL, totp_last_step = 0, totp_setup_sid = :sid WHERE id = :id', { s: seal(secret), sid, id: user.id });
  }
  return forApp(secret, user.email);
}
// { secret, uri, qr } for the page: the QR is '' when it cannot be drawn (too long for version 10: the secret as text still works).
function forApp(secret, email) {
  const uri = otpauthUri(secret, email);
  let qr = '';
  try { qr = toSvg(encode(uri).modules); } catch { /* the secret as text */ }
  return { secret, uri, qr };
}
// Confirm the set-up with a code: turns it on and returns the recovery codes (shown once); 'bad' | 'locked' | 'none' (no set-up started).
export function confirm(uid, code, at = now()) {
  if (lockedOut(uid)) return { error: 'locked' };
  const user = get('SELECT * FROM users WHERE id = :id', { id: uid });
  if (!user || !user.totp_secret || user.totp_confirmed_at) return { error: 'none' };
  if (!takeTotp(user, code, at)) { countWrong(uid); return { error: 'bad' }; }
  clearWrong(uid);
  run('UPDATE users SET totp_confirmed_at = :t, totp_setup_sid = NULL WHERE id = :id', { t: now(), id: uid });
  return { recovery: newRecoveryCodes(uid) };
}

/* ---- set up again: a new phone or app while signed in (the proof of identity is checked by the caller with verifyCode) ---- */
const pendingLive = (user, at) => !!user.totp_pending_secret && Number(user.totp_pending_at) > at - REPLACE_TTL;
// Start a replacement: a NEW sealed secret in the pending columns, returned like begin's. The active secret, its last step and the recovery
// codes are untouched, so the old app signs in until confirmReplace. A pending one younger than REPLACE_TTL comes back unchanged (the same
// reason as in begin); an older one is replaced. null when two-step is not on.
export function beginReplace(user, at = now()) {
  if (!isOn(user)) return null;
  let secret = '';
  if (pendingLive(user, at)) { try { secret = unseal(user.totp_pending_secret); } catch { /* unreadable: a new one */ } }
  if (!/^[A-Z2-7]{16,}$/.test(secret)) {
    secret = base32(newSecret());
    run('UPDATE users SET totp_pending_secret = :s, totp_pending_at = :t WHERE id = :id', { s: seal(secret), t: at, id: user.id });
  }
  return forApp(secret, user.email);
}
// Confirm a replacement with a 6-digit code from the NEW app (never a recovery code: this proves the new app works). On success, in one
// transaction, the pending secret becomes the active one (last step = the accepted step, no replay), the pending columns are cleared and new
// recovery codes replace the old ones: { recovery } (shown once). Else { error: 'bad' | 'locked' | 'none' (none pending, or expired) }.
export function confirmReplace(uid, code, at = now()) {
  if (lockedOut(uid)) return { error: 'locked' };
  const user = get('SELECT * FROM users WHERE id = :id', { id: uid });
  if (!user || !isOn(user) || !pendingLive(user, at)) return { error: 'none' };
  const step = stepFor(user.totp_pending_secret, code, at, 0);
  if (!step) { countWrong(uid); return { error: 'bad' }; }
  let recovery = null;
  tx(() => {
    // the WHERE is the lock: a second request with the same code finds the pending secret gone
    const moved = run(`UPDATE users SET totp_secret = totp_pending_secret, totp_last_step = :s, totp_confirmed_at = :t,
      totp_pending_secret = NULL, totp_pending_at = NULL WHERE id = :id AND totp_pending_secret = :p`,
    { s: step, t: now(), id: uid, p: user.totp_pending_secret }).changes === 1;
    if (moved) recovery = newRecoveryCodes(uid);
  });
  if (!recovery) return { error: 'none' };
  clearWrong(uid);
  return { recovery };
}

// Turn it off for a member (the code was checked by the caller, or the admin CLI asked): the secret, a pending replacement and the recovery codes go.
export function disable(uid) {
  tx(() => {
    run('UPDATE users SET totp_secret = NULL, totp_confirmed_at = NULL, totp_last_step = 0, totp_pending_secret = NULL, totp_pending_at = NULL, totp_setup_sid = NULL WHERE id = :id', { id: uid });
    run('DELETE FROM recovery_codes WHERE user_id = :uid', { uid });
    run('DELETE FROM twofa_pending WHERE user_id = :uid', { uid });
  });
  clearWrong(uid);
}

/* ---- the sign-in challenge: first factor passed, session not yet created ---- */
// Open one for the member: returns the opaque id for the cookie (only its sha256 is stored).
export function createChallenge(uid, redirect = '') {
  const id = randomBytes(32).toString('hex');
  run('DELETE FROM twofa_pending WHERE expires_at < :n', { n: now() });
  run('INSERT INTO twofa_pending (hash, user_id, redirect_to, expires_at) VALUES (:h, :uid, :r, :e)', { h: sha(id), uid, r: redirect, e: now() + CHALLENGE_TTL });
  return id;
}
// { user, redirect } for a cookie value, or null (unknown, malformed, expired: an expired row is deleted).
export function challenge(id) {
  if (!/^[0-9a-f]{64}$/.test(id || '')) return null;
  const row = get('SELECT * FROM twofa_pending WHERE hash = :h', { h: sha(id) });
  if (!row) return null;
  if (row.expires_at < now()) { dropChallenge(id); return null; }
  const user = get('SELECT * FROM users WHERE id = :id', { id: row.user_id });
  return user && isOn(user) ? { user, redirect: row.redirect_to } : null;
}
export function dropChallenge(id) {
  if (typeof id === 'string' && id) run('DELETE FROM twofa_pending WHERE hash = :h', { h: sha(id) });
}
// Per-IP cap on challenge pages and code posts (a fixed 10-minute window): false = over.
export const challengeAllowed = (ip) => hit(`2fa-ip:${ip}`, 60, 600);
