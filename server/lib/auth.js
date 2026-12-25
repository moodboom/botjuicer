// auth.js: account logic (hashing, signup, verify, login, reset, throttle). Replaces the logic half of
// includes/auth.php (mam_signup, mam_send_verification, mam_check_verification, throttle, wp_signon, reset_password).
import { randomBytes, scryptSync, createHash, timingSafeEqual } from 'node:crypto';
import { get, run, tx } from './db.js';
import { config, workspaceAddr } from './config.js';
import { sendMail, mailConfigured } from './mail.js';

export const VERIFY_TTL = 2 * 24 * 3600;
const RESET_TTL = 24 * 3600;
export const MAX_FAILS = 6;
const LOCK_SECONDS = 15 * 60;
const now = () => Math.floor(Date.now() / 1000);

// wp_hash_password(): "scrypt$salt$hash" (hex), random 16-byte salt.
export function hashPassword(pw) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(pw, salt, 64).toString('hex')}`;
}
// wp_check_password(): constant-time verify.
export function verifyPassword(pw, stored) {
  const [alg, salt, hash] = String(stored).split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const want = Buffer.from(hash, 'hex');
  const got = scryptSync(pw, Buffer.from(salt, 'hex'), want.length);
  return got.length === want.length && timingSafeEqual(got, want);
}

// mam_password_problem(): '' when fine.
export function passwordProblem(p1, p2) {
  if (p1.length < 8) return 'Use a password of at least 8 characters.';
  if (p1 !== p2) return 'The two passwords do not match.';
  return '';
}

export const sha = (s) => createHash('sha256').update(s).digest('hex');
export const loginUrl = (params = {}) => {
  const q = new URLSearchParams(params).toString();
  return `${config.baseUrl}/login/${q ? '?' + q : ''}`;
};

// Mint a token of `kind` for the user (replacing any older one); only the sha256 is stored.
function mintToken(uid, kind, ttl) {
  const token = randomBytes(32).toString('hex');
  run(`INSERT OR REPLACE INTO tokens (user_id, kind, hash, expires_at) VALUES (:uid, :kind, :hash, :exp)`,
    { uid, kind, hash: sha(token), exp: now() + ttl });
  return token;
}
// Check and (on success) consume a token.
function takeToken(uid, kind, token) {
  const row = get('SELECT * FROM tokens WHERE user_id = :uid AND kind = :kind', { uid, kind });
  if (!row || !token || row.expires_at < now()) return false;
  const a = Buffer.from(row.hash), b = Buffer.from(sha(String(token)));
  return a.length === b.length && timingSafeEqual(a, b);
}
const dropToken = (uid, kind) => run('DELETE FROM tokens WHERE user_id = :uid AND kind = :kind', { uid, kind });

/* ---- pending signups: the signup browser's cookie, bound to the new account until its address is confirmed ---- */
export const PENDING_COOKIE = 'mam_pending';
// Open a pending signup for the user: returns the opaque id for the cookie (only its sha256 is stored; it lives as long as the verify token).
export function createPending(uid) {
  const id = randomBytes(32).toString('hex');
  run('INSERT INTO pending_signups (hash, user_id, expires_at) VALUES (:h, :uid, :exp)', { h: sha(id), uid, exp: now() + VERIFY_TTL });
  return id;
}
// The user row a cookie value is bound to ({ user }), or null when unknown, malformed or expired (an expired row is deleted).
export function pendingUser(id) {
  if (!/^[0-9a-f]{64}$/.test(id || '')) return null;
  const row = get('SELECT * FROM pending_signups WHERE hash = :h', { h: sha(id) });
  if (!row) return null;
  if (row.expires_at < now()) { dropPending(id); return null; }
  const user = get('SELECT * FROM users WHERE id = :id', { id: row.user_id });
  return user ? { user } : null;
}
export function dropPending(id) {
  if (typeof id === 'string' && id) run('DELETE FROM pending_signups WHERE hash = :h', { h: sha(id) });
}
// a***@example.com
export function maskEmail(email) {
  const [l, d] = String(email).split('@');
  return `${(l || '').slice(0, 1)}***@${d || ''}`;
}
// Fixed one-minute window per IP for the pending poll (every 3 s is 20 a minute; 60 leaves room for tabs). false = over the cap.
export function pendingAllowed(ip) {
  return windowHit(`pending-ip:${ip}`, 60, 60);
}

// A new verify link for this account (the one before stops working).
function verificationLink(user) {
  const token = mintToken(user.id, 'verify', VERIFY_TTL);
  return loginUrl({ action: 'verify', uid: String(user.id), token });
}
// mam_send_verification(): mint a verify token and mail the link.
export async function sendVerification(user) {
  return sendMail(user.email, 'verify', verificationLink(user));
}
// Did THIS request come from this machine itself? The socket's peer address decides, never a header the visitor writes (Host,
// X-Forwarded-For): a loopback peer with no proxy in between (`npm start` opened on localhost), or, in a compose stack whose edge is
// published on loopback only (config.edgeLocal), the edge: a private-range peer that is not a workspace.
export function localPeer(req) {
  const a = String(req?.socket?.remoteAddress || '').replace(/^::ffff:/i, '');
  if (!a) return false;
  if (a === '::1' || /^127\./.test(a)) return config.edgeLocal || req.headers?.['x-forwarded-for'] === undefined;
  const priv = /^10\./.test(a) || /^192\.168\./.test(a) || /^172\.(1[6-9]|2\d|3[01])\./.test(a) || /^f[cd][0-9a-f]{2}:/i.test(a);
  return config.edgeLocal && priv && !workspaceAddr(a);
}
// The verify link may be SHOWN ON THE PAGE in exactly one case: this install cannot send mail at all AND its base address is this
// machine itself (localhost) AND the request itself came from this machine (localPeer; the base
// address is a setting, and a stock install was reachable from the whole network). The person at the browser is then the person who
// installed it. In every other case the page never shows it: it would hand an account on someone else's address to whoever typed it.
export const linkOnPage = (req) => config.localBase && !mailConfigured() && localPeer(req);
// For the pages: a fresh link for an unconfirmed account when it may be shown to this request, else ''.
export const pageLink = (user, req) => (user && !user.verified_at && linkOnPage(req) ? verificationLink(user) : '');

const noAccounts = () => !get('SELECT 1 AS x FROM users LIMIT 1');
// May a new account be made right now? MAM_SIGNUP_OPEN decides; unset = only while there is none yet (config.signupMode).
export const signupOpen = () => config.signupMode === 'open' || (config.signupMode === 'auto' && noAccounts());

// Insert a member (the one place accounts are made: signup and the first sign-in with Google / Apple): login = the email's local part,
// made unique; admin if listed in MAM_ADMIN_EMAILS, or if it is the first account of an empty database (config.firstAdmin); verified now or not. Returns the user row.
export function createUser(email, name, passHash, verified) {
  const local = localPart(email);
  let login = local;
  for (let i = 2; get('SELECT id FROM users WHERE login = :login', { login }); i++) login = local + i;
  const first = config.firstAdmin && noAccounts();
  // The admin role of MAM_ADMIN_EMAILS is given when the address is PROVEN (roleAtVerify), never at sign-up: anybody can type an address.
  const role = first || (verified && listedAdmin(email)) ? 'admin' : 'member';
  if (first) console.log('the first account of this install: made an admin');
  const { id } = run(`INSERT INTO users (login, email, pass_hash, display_name, role, verified_at, created_at)
                      VALUES (:login, :email, :ph, :name, :role, :v, :t)`,
  { login, email, ph: passHash, name: name || local, role, v: verified ? now() : null, t: now() });
  return get('SELECT * FROM users WHERE id = :id', { id });
}
const listedAdmin = (email) => config.adminEmails.includes(String(email).toLowerCase());
const localPart = (email) => String(email).split('@')[0].replace(/[^A-Za-z0-9 _.\-]/g, '') || 'member';

/* ---- an account whose address was never proven may have been made by SOMEBODY ELSE (anybody can sign up with any address) ----
   The three ways an address gets proven (the mailed verify link, a password reset, Google / Apple) all go through here, so that
   nothing the stranger set or still holds survives into the owner's account. Call inside a tx. */
// Everything that can still sign somebody in to the account without the password: sessions, the sign-up browsers' pending rows,
// mailed links (verify, reset) and sign-ins waiting for their two-step code. `keepSession` = the one session that stays.
export function dropAccess(uid, keepSession = '') {
  run('DELETE FROM sessions WHERE user_id = :uid AND id != :keep', { uid, keep: keepSession || '' });
  for (const t of ['pending_signups', 'tokens', 'twofa_pending']) run(`DELETE FROM ${t} WHERE user_id = :uid`, { uid });
}
// The address of `user` (the row as read BEFORE this call) is proven now: mark it, and give the admin role of MAM_ADMIN_EMAILS.
// When it was NOT proven before, the account is treated as the pre-registration it may be: the name somebody typed, any two-step
// set-up and recovery codes go, and with `passHash` so does the password. Returns true when the account was unproven until now.
export function proveAddress(user, { passHash = '' } = {}) {
  const uid = user.id, fresh = !user.verified_at;
  if (fresh) {
    run(`UPDATE users SET verified_at = :t, display_name = :n, totp_secret = NULL, totp_confirmed_at = NULL, totp_last_step = 0,
         totp_pending_secret = NULL, totp_pending_at = NULL, totp_setup_sid = NULL WHERE id = :id`, { t: now(), n: localPart(user.email), id: uid });
    run('DELETE FROM recovery_codes WHERE user_id = :uid', { uid });
    if (listedAdmin(user.email)) run("UPDATE users SET role = 'admin' WHERE id = :id", { id: uid });
  }
  if (passHash) run('UPDATE users SET pass_hash = :ph WHERE id = :id', { ph: passHash, id: uid });
  return fresh;
}

// A pass_hash nobody can match (verifyPassword wants the scrypt$ form): an account that signs in by a provider only. "Forgot password" sets a real one.
export const unusablePassword = () => `!${randomBytes(16).toString('hex')}`;
export const hasPassword = (user) => /^scrypt\$/.test(user?.pass_hash || '');

// Account mail never holds up the page (2026-11-29: Create account sat on the SMTP round trip before "Confirm your email" showed,
// long enough to make a visitor leave). The mail goes out behind the response; a failure is logged (the page offers "Send it again").
// `lastMail` = the newest such send, for tests and the CLI to await.
export let lastMail = Promise.resolve();
function mailSoon(p) {
  lastMail = Promise.resolve(p).then((ok) => { if (ok === false) console.error('account mail: not sent'); }, (e) => { console.error(`account mail failed: ${e?.message || e}`); });
}

// mam_signup(): create an unverified member (admin if listed in MAM_ADMIN_EMAILS) and mail the link.
// Returns { user, link } or { error }; link = the verify link when it may be shown on the page (linkOnPage), else ''.
export async function signup(emailIn, pass, name = '', ip = null, req = null) {
  const email = String(emailIn || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: 'Enter a valid email address.' };
  if (get('SELECT id FROM users WHERE email = :email', { email })) {
    return { error: 'An account already uses that email — sign in, or reset your password.' };
  }
  const bad = passwordProblem(pass, pass);
  if (bad) return { error: bad };
  if (!mailAllowed(email, ip)) return { error: 'Too many emails from here — wait an hour and try again.' };
  const cap = Number(process.env.MAM_SIGNUP_DAY_CAP) || 0; // site-wide new accounts per rolling 24 h (0 = no cap): bounds growth on a public site
  if (cap > 0 && get('SELECT COUNT(*) AS n FROM users WHERE created_at > :t', { t: now() - 86400 }).n >= cap) {
    console.error(`signup: day cap ${cap} reached`);
    return { error: 'We have reached today\u2019s limit for new accounts. Please come back tomorrow.' };
  }
  const user = createUser(email, name, hashPassword(pass), false);
  const link = verificationLink(user);
  mailSoon(sendMail(user.email, 'verify', link));
  return { user, link: linkOnPage(req) ? link : '' };
}

// Verify an emailed link (mam_check_verification + marking verified): the user row, or null.
export function verifyEmail(uid, token) {
  const user = get('SELECT * FROM users WHERE id = :id', { id: Number(uid) || 0 });
  if (!user || !takeToken(user.id, 'verify', token)) return null;
  // The link proves the mailbox, and the person who opens it is the one who is signed in (login.js). Every sign-up browser still
  // waiting for this account (the pending rows) stops here: one of them may be a stranger who typed this address. The name and
  // the password typed at sign-up stay: the link was mailed for exactly that sign-up (docs/design/sign-in.md says what that leaves open).
  tx(() => {
    run('UPDATE users SET verified_at = :t WHERE id = :id', { t: user.verified_at || now(), id: user.id });
    if (listedAdmin(user.email)) run("UPDATE users SET role = 'admin' WHERE id = :id", { id: user.id });
    dropToken(user.id, 'verify');
    run('DELETE FROM pending_signups WHERE user_id = :uid', { uid: user.id });
  });
  return get('SELECT * FROM users WHERE id = :id', { id: user.id });
}

// resend action: new verification mail for an unverified address; silent about unknown ones.
export async function resend(email, ip = null, req = null) {
  const user = get('SELECT * FROM users WHERE email = :email', { email: String(email || '').trim() });
  if (!user || user.verified_at || !mailAllowed(user.email, ip)) return { link: '' };
  const link = verificationLink(user);
  mailSoon(sendMail(user.email, 'verify', link));
  return { link: linkOnPage(req) ? link : '' }; // as signup(): the link itself only where the page may show it
}

// wp_signon(): by login OR email. Returns { user } or { error, unverified }. A wrong password and an
// unknown account give the same answer; the unverified message appears only after a correct password.
export function authenticate(loginIn, pass) {
  const l = String(loginIn || '').trim();
  const user = get('SELECT * FROM users WHERE login = :l OR email = :l', { l });
  if (!user || !verifyPassword(pass, user.pass_hash)) return { error: 'That email/username and password did not match.' };
  if (!user.verified_at) return { error: 'Please verify your email address first — check your inbox for the link.', unverified: true };
  return { user };
}

// retrieve_password(): mail a reset link when the account exists (never reveals whether it does).
export async function lost(loginIn, ip = null) {
  const l = String(loginIn || '').trim();
  const user = l && get('SELECT * FROM users WHERE login = :l OR email = :l', { l });
  if (!user || !mailAllowed(user.email, ip)) return;
  const key = mintToken(user.id, 'reset', RESET_TTL);
  const url = loginUrl({ action: 'rp', key, login: user.login });
  mailSoon(sendMail(user.email, 'reset', url));
}

// check_password_reset_key(): the user row for a valid key+login, else null.
export function checkReset(key, loginIn) {
  const user = get('SELECT * FROM users WHERE login = :l', { l: String(loginIn || '') });
  return user && takeToken(user.id, 'reset', key) ? user : null;
}
// reset_password(): set the hash and mark the address verified (they proved the mailbox). In ONE transaction every other way in to
// the account ends with it: all sessions, the sign-up browsers' pending rows, every mailed link (this one too) and sign-ins waiting for
// a code. An account that was unverified until now is somebody's pre-registration at worst: proveAddress empties it. Returns true
// when the account was unverified before (the caller starts its workspace, as the verify link does).
export function resetPassword(user, pass) {
  const ph = hashPassword(pass);
  return tx(() => {
    const cur = get('SELECT * FROM users WHERE id = :id', { id: user.id });
    if (!cur) return false;
    const fresh = proveAddress(cur, { passHash: ph });
    dropAccess(cur.id);
    return fresh;
  });
}

/* ---- throttle (per-IP, mam_throttle_*) ---- */
const tkey = (ip) => `ip:${ip}`;
// mam_throttle_locked()
export function throttleLocked(ip) {
  const r = get('SELECT * FROM throttle WHERE key = :k', { k: tkey(ip) });
  return !!r && r.until > now() && r.fails >= MAX_FAILS;
}
// mam_throttle_fail(): count a failure; the window restarts at each one, as the PHP transient did.
export function throttleFail(ip) {
  const r = get('SELECT * FROM throttle WHERE key = :k', { k: tkey(ip) });
  const fails = (r && r.until > now() ? r.fails : 0) + 1;
  run(`INSERT INTO throttle (key, fails, until) VALUES (:k, :f, :u)
       ON CONFLICT (key) DO UPDATE SET fails = excluded.fails, until = excluded.until`, { k: tkey(ip), f: fails, u: now() + LOCK_SECONDS });
}
// mam_throttle_clear()
export function throttleClear(ip) {
  run('DELETE FROM throttle WHERE key = :k', { k: tkey(ip) });
}

/* ---- mail caps (mail abuse guard): fixed hourly window per IP and per recipient, in the throttle table ---- */
const MAIL_WINDOW = 3600;
// Count one hit against `key` in a fixed window of `win` seconds; false (and no count) when the window is already at `cap`.
function windowHit(key, cap, win) {
  const r = get('SELECT * FROM throttle WHERE key = :k', { k: key });
  const live = r && r.until > now();
  if (live && r.fails >= cap) return false;
  run(`INSERT INTO throttle (key, fails, until) VALUES (:k, :f, :u)
       ON CONFLICT (key) DO UPDATE SET fails = excluded.fails, until = excluded.until`,
  { k: key, f: (live ? r.fails : 0) + 1, u: live ? r.until : now() + win });
  return true;
}
// A fixed window of `win` seconds per key: false once `cap` hits are used (the throttle table; keys are namespaced by the caller).
export const hit = windowHit;
const mailHit = (key, cap) => windowHit(key, cap, MAIL_WINDOW);
// May we send a mail to `email` for a request from `ip`? ip null/undefined (internal callers) skips the IP key.
export function mailAllowed(email, ip) {
  const to = `mail-to:${String(email).toLowerCase()}`;
  const r = get('SELECT * FROM throttle WHERE key = :k', { k: to });
  if (r && r.until > now() && r.fails >= config.mailToHour) return false; // check both before counting either
  if (ip) {
    const ri = get('SELECT * FROM throttle WHERE key = :k', { k: `mail-ip:${ip}` });
    if (ri && ri.until > now() && ri.fails >= config.mailIpHour) return false;
    mailHit(`mail-ip:${ip}`, config.mailIpHour);
  }
  return mailHit(to, config.mailToHour);
}
