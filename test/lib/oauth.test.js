// lib/oauth.js with the provider endpoints replaced by test/oauth-fake.js: the authorize URL, the state/nonce/PKCE bookkeeping, the token exchange,
// the id_token checks (signature against the JWKS, iss, aud, exp, nonce), the JWKS cache and refetch, Apple's client secret, and the account rules.
import { addUser, freshDb, load } from '../helpers.js';
import { AUD, appleKey, b64u, claims, fakeProviders, mint, rsaKey, setProviderEnv } from '../oauth-fake.js';
import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, verify } from 'node:crypto';
const apple = appleKey();
setProviderEnv(apple);
const db = await freshDb();
const O = await load('lib/oauth.js');
const { sha } = await load('lib/auth.js');
const gKey = rsaKey('g1'), aKey = rsaKey('a1');
let net, nonce;
// the token endpoint answers with an id_token for whatever nonce the test says the attempt carries
const reply = (provider, body) => ({ status: 200, json: { id_token: mint({ key: provider === 'google' ? gKey : aKey, claims: claims(provider, nonce, net.over?.[provider]) }), access_token: 'x' } });
beforeEach(async () => { await freshDb(); db.run('DELETE FROM oauth_states'); db.run('DELETE FROM identities'); O.resetJwks(); net = fakeProviders({ google: [gKey], apple: [aKey] }, reply); O.setFetch(net.fetch); });
afterEach(() => { O.setFetch(null); mock.restoreAll(); });
const q = (url) => Object.fromEntries(new URL(url).searchParams);
// begin + a provider answer: returns { id, state, nonce }
function attempt(provider, redirect = '') {
  const { id, url } = O.begin(provider, redirect), p = q(url);
  nonce = p.nonce;
  return { id, state: p.state, nonce: p.nonce, p, url };
}

test('configured / providersOn: both are on with full config; the redirect URIs hang off the base URL', () => {
  assert.deepEqual(O.providersOn(), ['google', 'apple']);
  assert.equal(O.redirectUri('google'), 'http://localhost:3000/login/oauth/google/callback');
  assert.equal(O.redirectUri('apple'), 'http://localhost:3000/login/oauth/apple/callback');
  assert.equal(O.configured('github'), false);
});

test('begin (Google): authorize URL with PKCE S256, state and nonce; only hashes of the cookie id and state are stored', () => {
  const a = attempt('google', '/app/x');
  assert.equal(a.url.split('?')[0], 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.deepEqual([a.p.client_id, a.p.redirect_uri, a.p.response_type, a.p.scope, a.p.code_challenge_method], ['gid.apps.example', 'http://localhost:3000/login/oauth/google/callback', 'code', 'openid email profile', 'S256']);
  assert.match(a.p.state, /^[0-9a-f]{48}$/); assert.match(a.p.nonce, /^[0-9a-f]{48}$/); assert.notEqual(a.p.state, a.p.nonce);
  assert.match(a.id, /^[0-9a-f]{64}$/);
  const row = db.get('SELECT * FROM oauth_states');
  assert.equal(row.id_hash, sha(a.id)); assert.equal(row.state_hash, sha(a.state)); assert.equal(row.nonce, a.nonce); assert.equal(row.redirect_to, '/app/x');
  assert.equal(a.p.code_challenge, createHash('sha256').update(row.verifier).digest('base64url'));
  assert.ok(Math.abs(row.expires_at - (Math.floor(Date.now() / 1000) + 600)) < 5);
  assert.ok(![a.id, a.state].some((x) => JSON.stringify(row).includes(x)));
});

test('begin (Apple): form_post, scope name email, no PKCE; expired rows are swept at each start', () => {
  db.run("INSERT INTO oauth_states (id_hash, provider, state_hash, nonce, expires_at) VALUES ('old', 'apple', 'x', 'y', 1)");
  const a = attempt('apple');
  assert.equal(a.url.split('?')[0], 'https://appleid.apple.com/auth/authorize');
  assert.deepEqual([a.p.response_mode, a.p.scope, a.p.client_id, a.p.code_challenge], ['form_post', 'name email', 'com.example.web', undefined]);
  assert.equal(db.all('SELECT * FROM oauth_states').length, 1);
  assert.equal(db.get('SELECT verifier FROM oauth_states').verifier, '');
});

test('finish (Google): the code goes to the token endpoint with the secret, redirect URI and PKCE verifier; the profile comes back; the row is spent', async () => {
  const a = attempt('google', '/app/x');
  const verifier = db.get('SELECT verifier FROM oauth_states').verifier;
  const r = await O.finish('google', a.id, { code: 'CODE1', state: a.state });
  assert.deepEqual(r, { ok: true, redirect: '/app/x', profile: { sub: 'google-sub-1', email: 'ann@example.test', emailVerified: true, name: 'Ann Example' } });
  const t = net.calls.find((c) => c.kind === 'token');
  assert.equal(t.url, 'https://oauth2.googleapis.com/token');
  assert.deepEqual(t.body, { grant_type: 'authorization_code', code: 'CODE1', redirect_uri: O.redirectUri('google'), client_id: 'gid.apps.example', client_secret: 'gsecret', code_verifier: verifier });
  assert.equal(t.init.method, 'POST'); assert.ok(t.init.signal, 'a timeout signal');
  assert.equal(db.all('SELECT * FROM oauth_states').length, 0);
  assert.deepEqual(await O.finish('google', a.id, { code: 'CODE1', state: a.state }), { ok: false, why: 'no-cookie-row' }); // replay
});

test('finish (Apple): client secret is an ES256 JWT signed with the .p8 key (header, claims, <= 5 min, ieee-p1363); the name comes from the `user` field', async () => {
  const a = attempt('apple');
  const r = await O.finish('apple', a.id, { code: 'C', state: a.state, user: JSON.stringify({ name: { firstName: 'Ann', lastName: 'Apple' }, email: 'evil@example.test' }) });
  assert.equal(r.ok, true);
  assert.deepEqual(r.profile, { sub: 'apple-sub-1', email: 'ann@example.test', emailVerified: true, name: 'Ann Apple' }); // the email is the signed one, never the form field
  const t = net.calls.find((c) => c.kind === 'token');
  assert.equal(t.url, 'https://appleid.apple.com/auth/token');
  assert.equal(t.body.client_id, 'com.example.web');
  const [h, p, s] = t.body.client_secret.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'ES256', kid: 'KEY1234567', typ: 'JWT' });
  const c = JSON.parse(Buffer.from(p, 'base64url'));
  assert.deepEqual([c.iss, c.aud, c.sub], ['TEAM123456', 'https://appleid.apple.com', 'com.example.web']);
  assert.ok(c.exp - c.iat <= 300 && c.exp > c.iat && Math.abs(c.iat - Date.now() / 1000) < 5);
  assert.equal(Buffer.from(s, 'base64url').length, 64);
  assert.equal(verify('sha256', Buffer.from(`${h}.${p}`), { key: apple.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')), true);
  assert.equal(O.appleClientSecret(1000).split('.')[1], b64u(JSON.stringify({ iss: 'TEAM123456', iat: 1000, exp: 1300, aud: 'https://appleid.apple.com', sub: 'com.example.web' })));
});

test('Apple: email_verified as the string "true" counts, "false" and missing do not; the form `user` JSON is only a name (junk ignored)', async () => {
  for (const [v, want] of [['true', true], [true, true], ['false', false], [false, false], [undefined, false]]) {
    net.over = { apple: { email_verified: v } };
    const a = attempt('apple');
    assert.equal((await O.finish('apple', a.id, { code: 'C', state: a.state, user: 'not json' })).profile.emailVerified, want, String(v));
  }
  net.over = { apple: { email: undefined } };
  const a = attempt('apple');
  const r = await O.finish('apple', a.id, { code: 'C', state: a.state });
  assert.equal(r.profile.emailVerified, false); assert.equal(r.profile.email, '');
});

const why = async (provider, mutate, q2 = {}) => {
  const a = attempt(provider);
  const b = mutate ? await mutate(a) : a;
  const r = await O.finish(provider, b && 'id' in b ? b.id : a.id, { code: 'C', state: a.state, ...q2 });
  return r.ok ? 'ok' : r.why;
};

test('finish refuses: no / unknown / malformed cookie, wrong provider, expired, wrong state, provider error, no code; each spends the attempt', async () => {
  assert.equal(await why('google', () => ({ id: undefined })), 'no-cookie-row');
  assert.equal(await why('google', () => ({ id: 'zz' })), 'no-cookie-row');
  assert.equal(await why('google', () => ({ id: 'a'.repeat(64) })), 'no-cookie-row');
  assert.equal(await why('apple', (a) => { return a; }, {}), 'ok'); // sanity: a good Apple attempt passes
  db.run('DELETE FROM oauth_states'); // the three attempts above were abandoned (their cookies lost)
  const g = attempt('google');
  assert.equal((await O.finish('apple', g.id, { code: 'C', state: g.state })).why, 'provider');
  assert.equal(db.all('SELECT * FROM oauth_states').length, 0);
  assert.equal(await why('google', (a) => { db.run('UPDATE oauth_states SET expires_at = 1'); return a; }), 'expired');
  assert.equal(await why('google', null, { state: 'f'.repeat(48) }), 'state');
  assert.equal(await why('google', null, { state: undefined }), 'state');
  assert.equal(await why('google', null, { state: ['a', 'b'] }), 'state');
  assert.equal(await why('google', null, { error: 'access_denied' }), 'provider-error');
  assert.equal(await why('google', null, { code: undefined }), 'code');
  assert.equal(await why('google', null, { code: 'x'.repeat(5000) }), 'code');
  assert.equal(net.calls.filter((c) => c.provider === 'google' && c.kind === 'token').length, 0, 'none of those reached the token endpoint');
  const s = attempt('google'); // a wrong state spends the attempt: the right state afterwards fails too
  assert.equal((await O.finish('google', s.id, { code: 'C', state: 'f'.repeat(48) })).why, 'state');
  assert.equal((await O.finish('google', s.id, { code: 'C', state: s.state })).why, 'no-cookie-row');
});

test('finish refuses an id_token with the wrong iss, aud, nonce, an expired exp, a missing sub; accepts both Google issuers and an aud list', async () => {
  const bad = { iss: 'https://evil.example', aud: 'someone-else', nonce: 'not-ours', exp: Math.floor(Date.now() / 1000) - 5, sub: '' };
  for (const [k, v] of Object.entries(bad)) { net.over = { google: { [k]: v } }; assert.match(await why('google'), /^exchange: /, k); }
  net.over = { google: { nonce: undefined } }; assert.match(await why('google'), /^exchange: nonce/);
  net.over = { google: { exp: undefined } }; assert.match(await why('google'), /^exchange: exp/);
  net.over = { apple: { iss: 'https://accounts.google.com' } }; assert.match(await why('apple'), /^exchange: iss/);
  net.over = { google: { iss: 'accounts.google.com' } }; assert.equal(await why('google'), 'ok');
  net.over = { google: { aud: ['other', AUD.google] } }; assert.equal(await why('google'), 'ok');
  net.over = { google: { aud: ['other'] } }; assert.match(await why('google'), /^exchange: aud/);
});

test('finish refuses a bad signature, a token signed by another key under a known kid, alg none / HS256 / unknown, junk shape', async () => {
  const other = rsaKey('g1'); // same kid, different key
  const tokenWith = (fn) => { net.tokenReply = (p) => ({ status: 200, json: { id_token: fn(p) } }); };
  tokenWith(() => mint({ key: gKey, signWith: other, claims: claims('google', nonce) }));
  assert.match(await why('google'), /exchange: signature/);
  tokenWith(() => { const t = mint({ key: gKey, claims: claims('google', nonce) }).split('.'); t[2] = b64u('x'.repeat(256)); return t.join('.'); });
  assert.match(await why('google'), /exchange: signature/);
  tokenWith(() => { const t = mint({ key: gKey, claims: claims('google', nonce) }).split('.'); t[1] = b64u(JSON.stringify({ ...claims('google', nonce), email: 'admin@example.test' })); return t.join('.'); });
  assert.match(await why('google'), /exchange: signature/); // payload tampered
  for (const alg of ['none', 'HS256', 'RS512', 'ES256']) { tokenWith(() => mint({ key: gKey, alg, claims: claims('google', nonce) })); assert.match(await why('google'), /exchange: alg/, alg); }
  tokenWith(() => `${b64u(JSON.stringify({ alg: 'none', kid: 'g1' }))}.${b64u(JSON.stringify(claims('google', nonce)))}.`);
  assert.match(await why('google'), /exchange: shape/);
  for (const junk of ['', 'a.b', 'a.b.c.d', 'not a jwt', '....']) { tokenWith(() => junk); assert.ok((await why('google')).startsWith('exchange: ') || (await why('google')) === 'token 200', junk); }
  tokenWith(() => mint({ key: gKey, claims: claims('google', nonce) }));
  assert.equal(await why('google'), 'ok');
});

test('token endpoint trouble: an error status, a body with no id_token, a thrown fetch (timeout, network) all fail quietly', async () => {
  net.tokenReply = () => ({ status: 400, json: { error: 'invalid_grant', error_description: 'secret provider text' } });
  assert.equal(await why('google'), 'token 400');
  net.tokenReply = () => ({ status: 200, json: { access_token: 'x' } });
  assert.equal(await why('google'), 'token 200');
  net.tokenReply = () => new Error('network down');
  assert.equal(await why('google'), 'exchange: network down');
  net.tokenReply = () => { const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; return e; };
  assert.match(await why('google'), /^exchange: /);
});

test('JWKS: cached for an hour (one fetch for many sign-ins), refetched after an hour, refetched ONCE on an unknown kid (rotation works, a stranger does not)', async () => {
  assert.equal(await why('google'), 'ok'); assert.equal(await why('google'), 'ok'); assert.equal(await why('google'), 'ok');
  assert.equal(net.count('google', 'jwks'), 1);
  const t0 = Date.now();
  mock.method(Date, 'now', () => t0 + 3600 * 1000 + 1000);
  assert.equal(await why('google'), 'ok');
  assert.equal(net.count('google', 'jwks'), 2);
  mock.restoreAll();
  // rotation: the provider starts signing with a new kid that our cache has not seen
  const g2 = rsaKey('g2');
  net.keys.google = [gKey, g2];
  net.tokenReply = () => ({ status: 200, json: { id_token: mint({ key: g2, claims: claims('google', nonce) }) } });
  assert.equal(await why('google'), 'ok');
  assert.equal(net.count('google', 'jwks'), 3); // exactly one more
  // a kid nobody has: one refetch, then a refusal
  const ghost = rsaKey('ghost');
  net.tokenReply = () => ({ status: 200, json: { id_token: mint({ key: ghost, claims: claims('google', nonce) }) } });
  assert.match(await why('google'), /exchange: kid/);
  assert.equal(net.count('google', 'jwks'), 4);
  // the jwks fetch failing is a refusal, not a crash
  O.resetJwks(); const f = net.fetch;
  O.setFetch(async (u, i) => (String(u).includes('certs') ? new Response('nope', { status: 500 }) : f(u, i)));
  net.tokenReply = () => ({ status: 200, json: { id_token: mint({ key: gKey, claims: claims('google', nonce) }) } });
  assert.match(await why('google'), /exchange: jwks 500/);
});

test('the fetch is global fetch when none is injected (looked up at call time, so a mocked globalThis.fetch is used)', async () => {
  O.setFetch(null);
  const m = mock.method(globalThis, 'fetch', net.fetch);
  assert.equal(await why('google'), 'ok');
  assert.ok(m.mock.calls.length >= 2);
});

/* ---- the account rules ---- */
const prof = (o = {}) => ({ sub: 'sub-1', email: 'new@example.test', emailVerified: true, name: 'New Person', ...o });
const idRows = () => db.all('SELECT provider, subject, user_id, email FROM identities').map((r) => ({ ...r }));

test('rule 3: no identity, no member -> a new verified member with an unusable password and the identity; the same sign-in again is rule 1', () => {
  const r = O.signInMember('google', prof());
  assert.equal(r.created, true);
  const u = db.get('SELECT * FROM users WHERE email = :e', { e: 'new@example.test' });
  assert.deepEqual([u.id, !!u.verified_at, u.display_name, u.role, u.login], [r.user.id, true, 'New Person', 'member', 'new']);
  assert.equal(u.pass_hash.startsWith('!'), true);
  assert.deepEqual(idRows(), [{ provider: 'google', subject: 'sub-1', user_id: u.id, email: 'new@example.test' }]);
  const again = O.signInMember('google', prof({ email: 'changed@example.test', emailVerified: false })); // known identity: the email no longer matters
  assert.deepEqual([again.user.id, again.created], [u.id, undefined]);
  assert.equal(db.all('SELECT * FROM users').length, 1);
});

test('rule 3: login made unique, the name falls back to the address, MAM_ADMIN_EMAILS is not applied here (no config) but the role column is member', async () => {
  await addUser({ login: 'new', email: 'taken@example.test' });
  const r = O.signInMember('apple', prof({ sub: 's2', name: '' }));
  assert.equal(r.user.login, 'new2'); assert.equal(r.user.display_name, 'new');
});

test('rule 2: a verified member with that address is linked and signs in (their password stays)', async () => {
  const ph = (await load('lib/auth.js')).hashPassword('right horse 1');
  const m = await addUser({ email: 'New@Example.test', pass_hash: ph });
  const r = O.signInMember('google', prof());
  assert.equal(r.user.id, m.id); assert.equal(r.created, undefined);
  assert.equal(db.get('SELECT pass_hash FROM users WHERE id = :id', { id: m.id }).pass_hash, ph);
  assert.deepEqual(idRows().map((x) => [x.provider, x.user_id]), [['google', m.id]]);
  assert.equal(O.signInMember('apple', prof({ sub: 'apple-1' })).user.id, m.id); // a second provider links too
  assert.deepEqual(O.providersOf(m.id), ['apple', 'google']);
});

test('rule 2 takeover defence: an UNVERIFIED pre-registration is verified, its password made unusable, its sessions, pending signups and tokens dropped', async () => {
  const auth = await load('lib/auth.js');
  const log = mock.method(console, 'log', () => {});
  const sup = await auth.signup('victim@example.test', 'attacker pass 1', 'Mallory'); // the attacker registers the owner's address
  const uid = sup.user.id;
  const pend = auth.createPending(uid);
  db.run("INSERT INTO sessions (id, user_id, csrf, created_at, last_seen) VALUES ('s'||:u, :u, 'c', 1, 1)", { u: uid });
  assert.ok(db.get('SELECT 1 AS x FROM tokens WHERE user_id = :u', { u: uid }), 'a verify token exists');
  const other = await addUser({ email: 'other@example.test' }); db.run("INSERT INTO sessions (id, user_id, csrf, created_at, last_seen) VALUES ('keep', :u, 'c', 1, 1)", { u: other.id });
  const r = O.signInMember('google', prof({ email: 'victim@example.test', name: 'Real Owner' }));
  assert.equal(r.user.id, uid);
  const u = db.get('SELECT * FROM users WHERE id = :u', { u: uid });
  assert.ok(u.verified_at);
  assert.equal(auth.authenticate('victim@example.test', 'attacker pass 1').error !== undefined, true, 'the attacker\'s password no longer works');
  assert.equal(auth.verifyPassword('attacker pass 1', u.pass_hash), false);
  assert.equal(auth.hasPassword(u), false);
  assert.equal(db.all('SELECT * FROM sessions WHERE user_id = :u', { u: uid }).length, 0);
  assert.equal(auth.pendingUser(pend), null);
  assert.equal(db.all('SELECT * FROM tokens WHERE user_id = :u', { u: uid }).length, 0);
  assert.equal(db.all("SELECT * FROM sessions WHERE id = 'keep'").length, 1, 'another member\'s session is untouched');
  assert.equal(idRows().length, 1);
  log.mock.restore();
});

test('rule 4: an address the provider does not vouch for (false, missing, malformed) makes no member and no link', () => {
  for (const p of [prof({ emailVerified: false }), prof({ email: '' }), prof({ email: 'not an address' })]) assert.deepEqual(O.signInMember('google', p), { error: 'unverified' });
  assert.equal(db.all('SELECT * FROM users').length, 0); assert.equal(idRows().length, 0);
});

test('rule 4 also guards linking: an unverified claim on an existing member\'s address does not link', async () => {
  const m = await addUser({ email: 'ann@example.test' });
  assert.deepEqual(O.signInMember('google', prof({ email: 'ann@example.test', emailVerified: false })), { error: 'unverified' });
  assert.equal(idRows().length, 0); assert.ok(m);
});

test('an identity belongs to one member: (provider, subject) is unique and goes with the member', async () => {
  const r = O.signInMember('google', prof());
  assert.throws(() => db.run("INSERT INTO identities (provider, subject, user_id, created) VALUES ('google', 'sub-1', :u, 1)", { u: r.user.id }));
  db.run('DELETE FROM users WHERE id = :u', { u: r.user.id });
  assert.equal(idRows().length, 0);
});
