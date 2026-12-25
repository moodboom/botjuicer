// oauth.js: sign in with Google and Apple (OpenID Connect, authorization code flow), docs/design/sign-in.md. Node built-ins and the global fetch only.
//   begin(provider, redirect)  -> { id, url }: a `state`, a `nonce` (and PKCE for Google) kept server side, bound to the browser by the
//                                 cookie mam_oauth (its value is `id`; only its sha256 is stored), and the provider's authorize URL.
//   finish(provider, id, q)    -> { ok, profile, redirect } | { ok: false, why }: single use, state compared in constant time, the code
//                                 exchanged over HTTPS, the id_token's signature checked against the provider's JWKS, then iss / aud / exp / nonce.
//   signInMember(provider, profile) -> { user } | { error: 'closed'|'unverified' }: the account rules (identity, link by verified email, create).
// ONE outbound call path (`call`, with a 10 s timeout) that tests replace with setFetch(). `why` is for tests and the log, never for the member.
import { createHash, createPublicKey, randomBytes, sign, timingSafeEqual, verify } from 'node:crypto';
import { all, get, run, tx } from './db.js';
import { config } from './config.js';
import { createUser, dropAccess, proveAddress, sha, signupOpen, unusablePassword } from './auth.js';
import { provisionSoon } from './sandbox.js';

export const PROVIDERS = ['google', 'apple'];
export const COOKIE = 'mam_oauth';
export const STATE_TTL = 10 * 60;
const JWKS_TTL = 3600 * 1000;
const TIMEOUT_MS = 10000;
const URLS = {
  google: { auth: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token', jwks: 'https://www.googleapis.com/oauth2/v3/certs', iss: ['https://accounts.google.com', 'accounts.google.com'] },
  apple: { auth: 'https://appleid.apple.com/auth/authorize', token: 'https://appleid.apple.com/auth/token', jwks: 'https://appleid.apple.com/auth/keys', iss: ['https://appleid.apple.com'] },
};
export const LABELS = { google: 'Google', apple: 'Apple' };
const now = () => Math.floor(Date.now() / 1000);

let fetcher = null;
// Replace the one outbound fetch (tests); null restores the global fetch (looked up at call time, so a mocked globalThis.fetch works too).
export const setFetch = (f) => { fetcher = f; };
const call = (url, init = {}) => (fetcher || globalThis.fetch)(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });

export const configured = (p) => (p === 'google' ? !!(config.googleClientId && config.googleClientSecret)
  : p === 'apple' ? !!(config.appleClientId && config.appleTeamId && config.appleKeyId && config.applePrivateKey) : false);
export const providersOn = () => PROVIDERS.filter(configured);
const clientId = (p) => (p === 'google' ? config.googleClientId : config.appleClientId);
export const redirectUri = (p) => `${config.baseUrl}/login/oauth/${p}/callback`;

const b64u = (b) => Buffer.from(b).toString('base64url');
const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };

// Apple's client secret: an ES256 JWT signed with the .p8 key, valid for 5 minutes (RFC 7519 claims as Apple documents them).
export function appleClientSecret(at = now()) {
  const head = b64u(JSON.stringify({ alg: 'ES256', kid: config.appleKeyId, typ: 'JWT' }));
  const body = b64u(JSON.stringify({ iss: config.appleTeamId, iat: at, exp: at + 300, aud: 'https://appleid.apple.com', sub: config.appleClientId }));
  const sig = sign('sha256', Buffer.from(`${head}.${body}`), { key: config.applePrivateKey, dsaEncoding: 'ieee-p1363' });
  return `${head}.${body}.${b64u(sig)}`;
}

// Start an attempt: store the secrets, return the cookie value and where to send the browser.
export function begin(provider, redirect = '') {
  if (!configured(provider)) throw new Error('provider not configured');
  const id = randomBytes(32).toString('hex'), state = randomBytes(24).toString('hex'), nonce = randomBytes(24).toString('hex');
  const verifier = provider === 'google' ? randomBytes(32).toString('base64url') : '';
  run('DELETE FROM oauth_states WHERE expires_at < :n', { n: now() });
  run(`INSERT INTO oauth_states (id_hash, provider, state_hash, nonce, verifier, redirect_to, expires_at)
       VALUES (:h, :p, :s, :n, :v, :r, :e)`, { h: sha(id), p: provider, s: sha(state), n: nonce, v: verifier, r: redirect, e: now() + STATE_TTL });
  const q = { client_id: clientId(provider), redirect_uri: redirectUri(provider), response_type: 'code', state, nonce };
  if (provider === 'google') Object.assign(q, { scope: 'openid email profile', code_challenge: b64u(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256' });
  else Object.assign(q, { scope: 'name email', response_mode: 'form_post' });
  return { id, url: `${URLS[provider].auth}?${new URLSearchParams(q)}` };
}

/* ---- JWKS ---- */
const jwksCache = new Map(); // provider -> { at, keys }
export const resetJwks = () => jwksCache.clear();
async function fetchJwks(provider) {
  const res = await call(URLS[provider].jwks, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`jwks ${res.status}`);
  const keys = (await res.json())?.keys;
  if (!Array.isArray(keys)) throw new Error('jwks shape');
  jwksCache.set(provider, { at: Date.now(), keys });
  return keys;
}
// The key for `kid`: from the cache (an hour), else one fetch (also what an unknown kid gets, in case the provider rotated).
async function keyFor(provider, kid) {
  const c = jwksCache.get(provider);
  if (c && Date.now() - c.at < JWKS_TTL) { const k = c.keys.find((x) => x.kid === kid); if (k) return k; }
  return (await fetchJwks(provider)).find((x) => x.kid === kid) || null;
}

// Check an id_token: RS256 signature against the provider's key, then iss, aud, exp, nonce. Returns the claims or throws.
export async function verifyIdToken(provider, token, nonce, at = now()) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || parts.some((x) => !/^[A-Za-z0-9_-]+$/.test(x))) throw new Error('shape');
  const head = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  if (head.alg !== 'RS256' || typeof head.kid !== 'string') throw new Error('alg');
  const jwk = await keyFor(provider, head.kid);
  if (!jwk || jwk.kty !== 'RSA') throw new Error('kid');
  const ok = verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url'));
  if (!ok) throw new Error('signature');
  const c = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  if (!URLS[provider].iss.includes(c.iss)) throw new Error('iss');
  if (!(Array.isArray(c.aud) ? c.aud.includes(clientId(provider)) : c.aud === clientId(provider))) throw new Error('aud');
  if (typeof c.exp !== 'number' || c.exp <= at) throw new Error('exp');
  if (typeof c.nonce !== 'string' || !eq(c.nonce, nonce)) throw new Error('nonce');
  if (typeof c.sub !== 'string' || !c.sub) throw new Error('sub');
  return c;
}

const cleanName = (n) => String(n || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 100);
// Apple sends the name only in the first POST, as a JSON `user` field the browser carries: display use only, never trusted for anything else.
function appleName(raw) {
  try { const u = JSON.parse(String(raw || '')); return cleanName([u?.name?.firstName, u?.name?.lastName].filter((x) => typeof x === 'string').join(' ')); } catch { return ''; }
}

// Finish an attempt. `id` = the mam_oauth cookie, q = { code, state, error, user } as the provider sent them.
export async function finish(provider, id, q = {}) {
  const fail = (why) => ({ ok: false, why });
  if (!configured(provider)) return fail('unconfigured');
  const hash = /^[0-9a-f]{64}$/.test(id || '') ? sha(id) : '';
  const row = hash ? get('SELECT * FROM oauth_states WHERE id_hash = :h', { h: hash }) : null;
  if (row) run('DELETE FROM oauth_states WHERE id_hash = :h', { h: hash }); // single use, whatever happens next
  if (!row) return fail('no-cookie-row');
  if (row.provider !== provider) return fail('provider');
  if (row.expires_at < now()) return fail('expired');
  if (typeof q.state !== 'string' || !eq(sha(q.state), row.state_hash)) return fail('state');
  if (q.error) return fail('provider-error');
  if (typeof q.code !== 'string' || !q.code || q.code.length > 4096) return fail('code');
  try {
    const body = new URLSearchParams({ grant_type: 'authorization_code', code: q.code, redirect_uri: redirectUri(provider), client_id: clientId(provider) });
    if (provider === 'google') { body.set('client_secret', config.googleClientSecret); body.set('code_verifier', row.verifier); }
    else body.set('client_secret', appleClientSecret());
    const res = await call(URLS[provider].token, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body });
    const tok = await res.json().catch(() => null);
    if (!res.ok || typeof tok?.id_token !== 'string') return fail(`token ${res.status}`);
    const c = await verifyIdToken(provider, tok.id_token, row.nonce);
    const email = typeof c.email === 'string' ? c.email.trim() : '';
    return {
      ok: true, redirect: row.redirect_to,
      profile: { sub: c.sub, email, emailVerified: (c.email_verified === true || c.email_verified === 'true') && !!email, name: provider === 'google' ? cleanName(c.name) : appleName(q.user) },
    };
  } catch (e) { return fail(`exchange: ${e.message}`); }
}

// The account rules. profile = { sub, email, emailVerified, name }. Returns { user, created? } or { error }.
export function signInMember(provider, profile) {
  const byId = get('SELECT u.* FROM identities i JOIN users u ON u.id = i.user_id WHERE i.provider = :p AND i.subject = :s', { p: provider, s: profile.sub });
  if (byId) return { user: byId }; // 1. a linked member signs in
  if (!profile.email || !profile.emailVerified || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile.email)) return { error: 'unverified' }; // 4. we only trust an address the provider vouches for
  const link = (uid) => run('INSERT INTO identities (provider, subject, user_id, email, created) VALUES (:p, :s, :u, :e, :t)', { p: provider, s: profile.sub, u: uid, e: profile.email, t: now() });
  const existing = get('SELECT * FROM users WHERE email = :e', { e: profile.email });
  if (existing) { // 2. link by the verified address
    tx(() => {
      if (!existing.verified_at) {
        // Someone may have registered this address with a password of their own before its owner ever came: the real owner's sign-in must
        // not hand that account over. Verify it, make the old password unusable, and drop everything the pre-registration could still hold.
        // (auth.js proveAddress / dropAccess: the same two calls as the password reset; the name somebody typed goes too.)
        proveAddress(existing, { passHash: unusablePassword() });
        dropAccess(existing.id);
      }
      link(existing.id);
    });
    if (!existing.verified_at) provisionSoon(existing.id);
    return { user: get('SELECT * FROM users WHERE id = :id', { id: existing.id }) };
  }
  if (!signupOpen()) return { error: 'closed' };
  let user; // 3. a new member, as signup makes one, but already verified and with no password (forgot password sets one later)
  tx(() => { user = createUser(profile.email, profile.name, unusablePassword(), true); link(user.id); });
  provisionSoon(user.id);
  return { user, created: true };
}

// The providers a member has linked, for Settings and the security route.
export const providersOf = (uid) => all('SELECT DISTINCT provider FROM identities WHERE user_id = :u ORDER BY provider', { u: uid }).map((r) => r.provider);
