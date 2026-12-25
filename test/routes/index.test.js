import { addUser, client, dir, freshDb, makeApp, sessionFor, load } from '../helpers.js';
import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
await freshDb();
let app, a, ca, anon;
before(async () => { app = await makeApp(); a = await addUser(); ca = client(app, await sessionFor(a)); anon = client(app, null); });
after(() => app.close());

test('/healthz is open and returns {"ok":true}', async () => {
  const r = await anon('GET', '/healthz');
  assert.deepEqual([r.status, r.text], [200, '{"ok":true}']);
});

test('trailing slashes are ignored for routes', async () => {
  assert.equal((await anon('GET', '/healthz/')).status, 200);
  assert.equal((await ca('GET', '/api/bp/v1/recents/')).status, 200);
});

test('any unknown non-API GET/HEAD goes back to /app/ (302); other methods are a 404 JSON', async () => {
  for (const m of ['GET', 'HEAD']) {
    const r = await anon(m, '/some/page');
    assert.deepEqual([r.status, r.headers.location], [302, '/app/'], m);
  }
  const r = await anon('POST', '/some/page', {});
  assert.deepEqual([r.status, r.body], [404, { code: 'not_found', message: 'Not found.' }]);
});

test('unknown /api/ paths are the rest_no_route 404 for every method', async () => {
  for (const m of ['GET', 'DELETE']) {
    const r = await anon(m, '/api/nothing/here');
    assert.deepEqual([r.status, r.body.code], [404, 'rest_no_route'], m);
  }
});

test('the nginx gate /_claw_authz works on a cookie session only (no CSRF header), 403 anonymous', async () => {
  const r = await anon('GET', '/_claw_authz');
  assert.deepEqual([r.status, r.text], [403, 'forbidden']);
  assert.equal(r.headers['cache-control'], 'no-store, private');
  const admin = await addUser({ role: 'admin' });
  assert.equal((await client(app, await sessionFor(admin))('GET', '/_claw_authz')).text, 'no upstream');
});

test('/_claw_authz answers an upgrade-headed request (Caddy forward_auth for /claw/ws) with its HTTP verdict, never a 101', async () => {
  // @fastify/websocket is scoped to the chat + relay routes: at the root its route wrapper turned this into a 101 + close and no terminal connected.
  const { createConnection } = await import('node:net');
  const { buildApp } = await load('index.js');
  const app4 = await buildApp();
  await app4.listen({ port: 0, host: '127.0.0.1' });
  const port = app4.server.address().port;
  const raw = (path, extra = '') => new Promise((resolve, reject) => {
    const sock = createConnection({ port, host: '127.0.0.1' }, () => sock.write(`GET ${path} HTTP/1.1\r\nHost: x\r\n${extra}Upgrade: websocket\r\nConnection: Upgrade\r\n`
      + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'));
    let buf = ''; const t = setTimeout(() => { sock.destroy(); resolve(buf); }, 1500);
    sock.on('data', (d) => { buf += d; if (buf.includes('\r\n\r\n') && !buf.startsWith('HTTP/1.1 101')) { clearTimeout(t); sock.destroy(); resolve(buf); } });
    sock.on('error', reject);
  });
  try {
    const authz = await raw('/_claw_authz?arg=sandbox&arg=claude-x');
    assert.match(authz.split('\r\n')[0], /^HTTP\/1\.1 403 /, authz);
    // and the server lets go of that socket (an upgrade socket has no http parser left to close it): no leaked connection, app.close returns
    for (let i = 0; i < 50 && await new Promise((r) => app4.server.getConnections((e, n) => r(n))); i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(await new Promise((r) => app4.server.getConnections((e, n) => r(n))), 0);
    // (that the chat + relay routes still upgrade is the chat and relay suites' job)
  } finally { await app4.close(); }
});

test('an unexpected error is a JSON 500 that never leaks the message or stack', async () => {
  const posts = await load('lib/posts.js');
  const { buildApp } = await load('index.js');
  const app3 = await buildApp();
  const log = mock.method(console, 'error', () => {});
  app3.get('/boom', () => { throw new Error('secret internal detail /etc/passwd'); });
  app3.get('/api-error', () => { throw new posts.ApiError(503, 'bp_gh_unconfigured', 'GitHub down'); });
  app3.get('/api-500', () => { throw new posts.ApiError(500, 'weird', 'api500 detail'); });
  app3.get('/client', () => { const e = new Error('bad input'); e.statusCode = 418; e.code = 'teapot'; throw e; });
  await app3.ready();
  const get = async (u) => { const r = await app3.inject({ method: 'GET', url: u }); return { status: r.statusCode, body: r.json() }; };
  assert.deepEqual(await get('/boom'), { status: 500, body: { code: 'internal_error', message: 'Internal error.', data: { status: 500 } } });
  assert.deepEqual(await get('/api-error'), { status: 503, body: { code: 'bp_gh_unconfigured', message: 'GitHub down', data: { status: 503 } } });
  assert.equal((await get('/api-500')).body.message, 'Internal error.');
  assert.deepEqual(await get('/client'), { status: 418, body: { code: 'teapot', message: 'bad input', data: { status: 418 } } });
  await app3.close();
  log.mock.restore();
});

test('buildApp is repeatable (each call a fresh instance)', async () => {
  const x = await makeApp(), y = await makeApp();
  assert.notEqual(x, y);
  await x.close(); await y.close();
});

// main(): the real entry point in a child process (loopback only) - listen, serve, shut down cleanly on SIGTERM.
test('node server/index.js listens, answers /healthz, and exits 0 on SIGTERM with a shutdown line', async () => {
  const port = await new Promise((ok) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
  const child = spawn(process.execPath, [fileURLToPath(new URL('../../server/index.js', import.meta.url))], {
    env: { ...process.env, MAM_PORT: String(port), MAM_HOST: '127.0.0.1', MAM_DB: join(dir, 'main', 'm.sqlite'), MAM_BASE_URL: `http://127.0.0.1:${port}`, MAM_SECRETS: '/dev/null' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const exited = new Promise((ok) => child.on('exit', (code, sig) => ok({ code, sig })));
  try {
    for (let i = 0; i < 100 && !/listening on/.test(out); i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(out, new RegExp(`my-ai-mind listening on 127\\.0\\.0\\.1:${port}`));
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.deepEqual(await res.json(), { ok: true });
    child.kill('SIGTERM');
    const { code } = await exited;
    assert.equal(code, 0);
    assert.match(out, /SIGTERM: shutting down/);
  } finally { child.kill('SIGKILL'); }
});
