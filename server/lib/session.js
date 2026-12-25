// session.js: cookie sessions + per-session CSRF token. Replaces WordPress auth cookies (wp_set_auth_cookie,
// wp_validate_auth_cookie) and wp_create_nonce('wp_rest') / wp_verify_nonce.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { get, run } from './db.js';
import { config } from './config.js';
import { hit } from './auth.js';

export const COOKIE = 'mam_sess';
const TTL = 30 * 24 * 3600; // sliding 30 days
const TOUCH_EVERY = 60;     // write last_seen at most once a minute
const now = () => Math.floor(Date.now() / 1000);

// The csrf token is 20 alphanumerics: app.js only accepts /^[a-zA-Z0-9]{6,20}$/ from the nonce gate.
const newCsrf = () => randomBytes(10).toString('hex');

// Constant-time string compare (nonce checks).
export function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? '')), y = Buffer.from(String(b ?? ''));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

// Set (or refresh) the session cookie on a reply.
export function setSessionCookie(reply, id) {
  reply.setCookie(COOKIE, id, { httpOnly: true, sameSite: 'lax', path: '/', secure: config.cookieSecure, maxAge: TTL });
}

// wp_set_auth_cookie(): insert a session (uid null = anonymous, form-CSRF only) and set the cookie.
export function createSession(reply, uid, ua = '') {
  const id = randomBytes(32).toString('hex');
  const t = now();
  run('INSERT INTO sessions (id, user_id, csrf, created_at, last_seen, ua) VALUES (:id, :uid, :csrf, :t, :t, :ua)',
    { id, uid, csrf: newCsrf(), t, ua: String(ua).slice(0, 200) });
  setSessionCookie(reply, id);
  return get('SELECT * FROM sessions WHERE id = :id', { id });
}

// wp_logout(): drop the session row and the cookie.
export function destroySession(reply, id) {
  if (id) run('DELETE FROM sessions WHERE id = :id', { id });
  reply.clearCookie(COOKIE, { path: '/' });
}

// Delete a user's other sessions (after a password reset).
export function destroyUserSessions(uid) {
  run('DELETE FROM sessions WHERE user_id = :uid', { uid });
}

// Every session of the member but `keepId` (two-step was just turned on or moved to a new app: nothing older may outlive it).
export function destroyOtherSessions(uid, keepId) {
  run('DELETE FROM sessions WHERE user_id = :uid AND id != :keep', { uid, keep: keepId || '' });
}

// Housekeeping timer body: delete sessions idle past the TTL, and anonymous ones (never got a user: a cookieless GET of /, /login/) after 24 h.
const ANON_TTL = 24 * 3600;
export function purgeSessions() {
  run('DELETE FROM sessions WHERE last_seen < :cut OR (user_id IS NULL AND created_at < :anon)', { cut: now() - TTL, anon: now() - ANON_TTL });
}

// The anonymous session of a cookieless visitor (form CSRF only), or null once this client IP has made ANON_PER_HOUR of them in the hour
// (req.ip is the proxy-resolved client address; the count lives in the throttle table). A flood of cookieless GETs would otherwise fill the table.
export const ANON_PER_HOUR = 60;
export function anonSession(req, reply) {
  if (!hit(`anon-sess:${req.ip}`, ANON_PER_HOUR, 3600)) return null;
  return createSession(reply, null, req.headers['user-agent']);
}
export const tooManyAnon = (reply) => reply.code(429).header('Retry-After', '3600').header('Cache-Control', 'no-store').type('text/plain; charset=utf-8').send('Too many visits from your address. Please try again in an hour.');

// The session row for a cookie value, or undefined when unknown/expired; slides last_seen.
function lookup(id, reply) {
  if (!/^[0-9a-f]{64}$/.test(id || '')) return undefined;
  const s = get('SELECT * FROM sessions WHERE id = :id', { id });
  if (!s || s.last_seen < now() - TTL) return undefined;
  if (now() - s.last_seen >= TOUCH_EVERY) {
    run('UPDATE sessions SET last_seen = :t WHERE id = :id', { t: now(), id });
    setSessionCookie(reply, id);
  }
  return s;
}

// onRequest hook body: sets req.session (row or null) and req.user (row or null).
export function attachSession(req, reply, done) {
  const s = lookup(req.cookies?.[COOKIE], reply);
  req.session = s || null;
  req.user = s?.user_id ? get('SELECT * FROM users WHERE id = :id', { id: s.user_id }) || null : null;
  done();
}

// Called directly on the root instance (not register()ed, which would encapsulate the hook): decorate the request
// and install the session hook.
export function installSession(app) {
  app.decorateRequest('session', null);
  app.decorateRequest('user', null);
  app.addHook('onRequest', attachSession);
}
