// oauth-fake.js: a stand-in for Google's and Apple's endpoints, for tests that must never touch the network. Keys are generated here (RSA for the
// id_token signatures and the JWKS, EC P-256 for Apple's .p8 client-secret key). Use: set the MAM_GOOGLE_* / MAM_APPLE_* env FIRST (the config is read
// at import), then `lib.setFetch(fake.fetch)`.
import { generateKeyPairSync, sign } from 'node:crypto';

export const b64u = (b) => Buffer.from(b).toString('base64url');
export function rsaKey(kid) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } };
}
// A p8-style EC key: the PEM text as the env var holds it (newlines as a literal backslash-n), and the public key for checking Apple's client secret.
export function appleKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  return { envValue: pem.trim().replace(/\n/g, '\\n'), publicKey };
}
export function setProviderEnv(apple) {
  Object.assign(process.env, {
    MAM_GOOGLE_CLIENT_ID: 'gid.apps.example', MAM_GOOGLE_CLIENT_SECRET: 'gsecret',
    MAM_APPLE_CLIENT_ID: 'com.example.web', MAM_APPLE_TEAM_ID: 'TEAM123456', MAM_APPLE_KEY_ID: 'KEY1234567', MAM_APPLE_PRIVATE_KEY: apple.envValue,
  });
}
export const AUD = { google: 'gid.apps.example', apple: 'com.example.web' };
export const ISS = { google: 'https://accounts.google.com', apple: 'https://appleid.apple.com' };
const nowSec = () => Math.floor(Date.now() / 1000);

// Sign a JWT. o = { key (from rsaKey), kid, alg (header), claims }
export function mint({ key, kid = key.kid, alg = 'RS256', claims, signWith = key }) {
  const h = b64u(JSON.stringify({ alg, kid, typ: 'JWT' })), p = b64u(JSON.stringify(claims));
  return `${h}.${p}.${b64u(sign('RSA-SHA256', Buffer.from(`${h}.${p}`), signWith.privateKey))}`;
}
// Good claims for a provider; `over` overrides (undefined removes a claim).
export function claims(provider, nonce, over = {}) {
  const c = { iss: ISS[provider], aud: AUD[provider], sub: `${provider}-sub-1`, email: 'ann@example.test', email_verified: true, iat: nowSec(), exp: nowSec() + 600, nonce, ...(provider === 'google' ? { name: 'Ann Example' } : {}) };
  for (const [k, v] of Object.entries(over)) { if (v === undefined) delete c[k]; else c[k] = v; }
  return c;
}

// The fake network. keys = { google: [rsaKey...], apple: [...] } served as each JWKS; `tokenReply(provider, body, init)` answers the token endpoint
// ({ status, json } or an Error to throw). calls = every request seen ({ provider, kind: 'jwks'|'token', url, body, init }).
export function fakeProviders(keys, tokenReply) {
  const f = { keys, tokenReply, calls: [] };
  f.fetch = async (url, init = {}) => {
    const u = String(url), provider = u.includes('google') ? 'google' : u.includes('apple') ? 'apple' : '';
    const kind = /certs|keys$/.test(u) ? 'jwks' : /token$/.test(u) ? 'token' : '';
    if (!provider || !kind) throw new Error(`unexpected fetch ${u}`);
    const body = init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : init.body;
    f.calls.push({ provider, kind, url: u, body, init });
    let r = kind === 'jwks' ? { status: 200, json: { keys: f.keys[provider].map((k) => k.jwk) } } : f.tokenReply(provider, body, init);
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.json), { status: r.status, headers: { 'content-type': 'application/json' } });
  };
  f.count = (provider, kind) => f.calls.filter((c) => c.provider === provider && c.kind === kind).length;
  return f;
}
