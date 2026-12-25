// Response hardening: the security headers + nonce CSP on every response (lib/csp.js), and the anonymous-session flood cap
// (lib/session.js anonSession: 60 new cookieless sessions per client IP per hour, then 429 and no row).
import { addUser, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
let app;
before(async () => { app = await makeApp(); });
after(() => app.close());
afterEach(() => { delete process.env.MAM_CSP; });
const get = (url, remoteAddress = '10.7.0.1', cookie) => app.inject({ method: 'GET', url, remoteAddress, ...(cookie ? { headers: { cookie } } : {}) });
const inlineScripts = (html) => [...html.matchAll(/<script(\s[^>]*)?>/g)].filter((m) => !/\ssrc=/.test(m[1] || ''));
const nonceOf = (csp) => /'nonce-([^']+)'/.exec(csp)?.[1];

test('the login page and the welcome page carry the four headers and an enforced CSP whose nonce is on every inline script', async () => {
  for (const url of ['/login/', '/']) {
    const r = await get(url);
    assert.equal(r.statusCode, 200, url);
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.headers['referrer-policy'], 'strict-origin-when-cross-origin');
    assert.equal(r.headers['x-frame-options'], 'SAMEORIGIN');
    assert.equal(r.headers['strict-transport-security'], undefined, 'http base: no HSTS');
    assert.equal(r.headers['content-security-policy-report-only'], undefined);
    const csp = r.headers['content-security-policy'];
    assert.match(csp, /default-src 'self'; script-src 'self' 'nonce-[^']+'; /);
    assert.match(csp, /object-src 'none'$/);
    const nonce = nonceOf(csp), scripts = inlineScripts(r.body);
    assert.ok(nonce && scripts.length, url);
    for (const m of scripts) assert.equal(m[0], `<script nonce="${nonce}">`, url);
  }
  assert.notEqual(nonceOf((await get('/login/')).headers['content-security-policy']), nonceOf((await get('/login/')).headers['content-security-policy']), 'a fresh nonce per request');
});

test('the signed-in SPA shell: every inline script has the nonce', async () => {
  const u = await addUser(); const s = await sessionFor(u);
  const r = await get('/app/', '10.7.0.2', s.cookie);
  assert.equal(r.statusCode, 200);
  const nonce = nonceOf(r.headers['content-security-policy']), scripts = inlineScripts(r.body);
  assert.ok(nonce && scripts.length >= 5);
  for (const m of scripts) assert.equal(m[0], `<script nonce="${nonce}">`);
});

test('MAM_CSP: enforced by default, report switches the header name, off drops it, the other headers stay; JSON gets no CSP', async () => {
  let r = await get('/login/');
  assert.ok(r.headers['content-security-policy'] && !r.headers['content-security-policy-report-only']);
  process.env.MAM_CSP = 'report';
  r = await get('/login/');
  assert.ok(r.headers['content-security-policy-report-only'] && !r.headers['content-security-policy']);
  process.env.MAM_CSP = 'off';
  r = await get('/login/');
  assert.deepEqual([r.headers['content-security-policy'], r.headers['content-security-policy-report-only'], r.headers['x-frame-options']], [undefined, undefined, 'SAMEORIGIN']);
  delete process.env.MAM_CSP;
  r = await get('/healthz');
  assert.deepEqual([r.headers['content-security-policy'], r.headers['x-content-type-options']], [undefined, 'nosniff']);
});

test('a route that sets its own CSP keeps it (the project file preview)', async () => {
  const { installSecurityHeaders } = await import('../../server/lib/csp.js');
  const Fastify = (await import('fastify')).default;
  const f = Fastify(); installSecurityHeaders(f);
  f.get('/own', (req, reply) => reply.header('Content-Security-Policy', "sandbox; default-src 'none'").header('X-Content-Type-Options', 'nosniff').type('text/html').send('<p>x</p>'));
  const r = await f.inject({ url: '/own' });
  assert.deepEqual([r.headers['content-security-policy'], r.headers['content-security-policy-report-only']], ["sandbox; default-src 'none'", undefined]);
  await f.close();
});

test('anonymous sessions: 60 new per client IP per hour, then 429 with no row; another IP and a cookie holder are not affected', async () => {
  const ip = '10.7.1.1';
  db.run('DELETE FROM sessions');
  let cookie;
  for (let i = 0; i < 60; i++) { const r = await get(i % 2 ? '/login/' : '/', ip); assert.equal(r.statusCode, 200, String(i)); cookie ||= r.headers['set-cookie']; }
  assert.equal(db.get('SELECT COUNT(*) AS n FROM sessions').n, 60);
  for (const url of ['/', '/login/']) {
    const r = await get(url, ip);
    assert.equal(r.statusCode, 429, url);
    assert.match(r.body, /^Too many visits/);
  }
  assert.equal(db.get('SELECT COUNT(*) AS n FROM sessions').n, 60, 'the refused requests created no row');
  assert.equal((await get('/', '10.7.1.2')).statusCode, 200);
  const ck = String(cookie).split(';')[0];
  assert.equal((await get('/', ip, ck)).statusCode, 200, 'a visitor that already holds a session is not a new session');
});
