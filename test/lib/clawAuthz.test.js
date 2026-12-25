import { addUser, freshDb } from '../helpers.js';
import { startFakeDocker } from '../docker-fake.js';
import { test, beforeEach, afterEach, after, mock } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const fd = await startFakeDocker();
const Z = await import('../../server/lib/clawAuthz.js');
const R = await import('../../server/lib/runtime/index.js');
let u;
beforeEach(async () => {
  await freshDb(); u = await addUser({ role: 'admin' }); fd.reset(); R.resetCache();
  for (const k of ['MAM_RUNTIME']) delete process.env[k];
});
afterEach(() => mock.restoreAll());
after(() => fd.close());
const docker = () => { process.env.MAM_RUNTIME = 'docker'; };
const running = (o = {}) => fd.seed(`mam-sandbox-u${u.id}`, { ip: '10.1.1.1', ...o });
const reply = () => { const r = { headers: {}, code: 0, body: null }; r.header = (k, v) => { r.headers[k] = v; return r; }; r.type = (t) => { r.ct = t; return r; }; r.code_ = r.code; r.code = (c) => { r.status = c; return r; }; r.send = (b) => { r.body = b; return r; }; return r; };

test('authzHost: ?host= wins (even empty), else the first arg= of X-Original-URI (decoded, tags stripped), else ""', () => {
  assert.equal(Z.authzHost({ query: { host: ' sandbox ' }, headers: { 'x-original-uri': '/claw/?arg=other' } }), 'sandbox');
  assert.equal(Z.authzHost({ query: { host: '' }, headers: { 'x-original-uri': '/claw/?arg=other' } }), '');
  assert.equal(Z.authzHost({ query: {}, headers: { 'x-original-uri': '/claw/?arg=hostA&arg=proj' } }), 'hostA');
  assert.equal(Z.authzHost({ query: {}, headers: { 'x-original-uri': '/claw/?x=1&arg=host%20B' } }), 'host B');
  assert.equal(Z.authzHost({ query: {}, headers: { 'x-original-uri': '/claw/?arg=%E0%A4%A' } }), '');
  assert.equal(Z.authzHost({ query: {}, headers: { 'x-original-uri': '/claw/' } }), '');
  assert.equal(Z.authzHost({ query: {}, headers: {} }), '');
  assert.equal(Z.authzHost({ headers: {} }), '');
});

test('upstreamFor sandbox: "" while unconfigured, no task, or not RUNNING', async () => {
  assert.equal(await Z.upstreamFor(u.id, 'sandbox'), '');
  docker();
  assert.equal(await Z.upstreamFor(u.id, 'sandbox'), '');
  running({ status: 'created' }); R.resetCache();
  assert.equal(await Z.upstreamFor(u.id, 'sandbox'), '');
});

test('upstreamFor sandbox: RUNNING container -> its address:7681, "" when it has no address', async () => {
  docker(); running();
  assert.equal(await Z.upstreamFor(u.id, 'sandbox'), '10.1.1.1:7681');
  running({ ip: '' }); R.resetCache();
  assert.equal(await Z.upstreamFor(u.id, 'sandbox'), '');
});

test('upstreamFor sandbox: a Docker failure is "" (the gate then refuses)', async () => {
  docker(); fd.fail = () => 'close';
  assert.equal(await Z.upstreamFor(u.id, 'sandbox'), '');
});

test('clawAuthz: no-store, text/plain; non-admin and anonymous are 403 "forbidden"', async () => {
  const member = await addUser();
  for (const user of [member, null]) {
    const r = reply();
    await Z.clawAuthz({ user, query: { host: 'sandbox' }, headers: {} }, r);
    assert.deepEqual([r.status, r.body], [403, 'forbidden']);
    assert.equal(r.headers['Cache-Control'], 'no-store, private');
    assert.match(r.ct, /text\/plain/);
  }
});

test('clawAuthz: admin with no upstream is 403 "no upstream"', async () => {
  const r = reply();
  await Z.clawAuthz({ user: u, query: { host: 'sandbox' }, headers: {} }, r);
  assert.deepEqual([r.status, r.body], [403, 'no upstream']);
});

test('clawAuthz: a foreign Origin is 403 "bad origin" before anything else; the own origin and no Origin go on as before', async () => {
  docker(); running();
  const base = new URL((await import('../../server/lib/config.js')).config.baseUrl).origin;
  let r = reply();
  await Z.clawAuthz({ user: u, query: { host: 'sandbox' }, headers: { origin: 'https://evil.example' } }, r);
  assert.deepEqual([r.status, r.body], [403, 'bad origin']);
  r = reply();
  await Z.clawAuthz({ user: null, query: {}, headers: { origin: 'https://evil.example' } }, r);
  assert.deepEqual([r.status, r.body], [403, 'bad origin']);
  r = reply();
  await Z.clawAuthz({ user: u, query: { host: 'sandbox' }, headers: { origin: base } }, r);
  assert.deepEqual([r.status, r.body], [200, 'ok']);
  r = reply();
  await Z.clawAuthz({ user: u, query: { host: 'sandbox' }, headers: {} }, r);
  assert.deepEqual([r.status, r.body], [200, 'ok']);
});

test('clawAuthz: admin + running sandbox is 200 with X-Claw-Upstream and marks the sandbox as seen', async () => {
  docker(); running();
  const r = reply();
  await Z.clawAuthz({ user: u, query: { host: 'sandbox' }, headers: {} }, r);
  assert.deepEqual([r.status, r.body, r.headers['X-Claw-Upstream']], [200, 'ok', '10.1.1.1:7681']);
  assert.ok(db.getUserKv(u.id, '_mam_sandbox_seen') > 0);
});

test('clawAuthz: a no-arg request (ttyd token / favicon) targets the sandbox when one is configured, else no upstream', async () => {
  docker(); running();
  const r = reply();
  await Z.clawAuthz({ user: u, query: {}, headers: { 'x-original-uri': '/claw/token' } }, r);
  assert.deepEqual([r.status, r.headers['X-Claw-Upstream']], [200, '10.1.1.1:7681']);
  delete process.env.MAM_RUNTIME;
  const r2 = reply();
  await Z.clawAuthz({ user: u, query: {}, headers: { 'x-original-uri': '/claw/token' } }, r2);
  assert.deepEqual([r2.status, r2.body], [403, 'no upstream']);
});

test('clawAuthz: the sandbox 200 carries X-Claw-Auth = Basic base64(ttydCredential); 403s do not', async () => {
  const { ttydCredential } = await import('../../server/lib/chatd.js');
  docker(); running();
  const r = reply();
  await Z.clawAuthz({ user: u, query: { host: 'sandbox' }, headers: {} }, r);
  assert.equal(r.status, 200);
  assert.match(r.headers['X-Claw-Auth'], /^Basic /);
  assert.equal(Buffer.from(r.headers['X-Claw-Auth'].slice(6), 'base64').toString(), ttydCredential(u.id));
  const r403 = reply();
  await Z.clawAuthz({ user: await addUser(), query: { host: 'sandbox' }, headers: {} }, r403);
  assert.equal(r403.status, 403);
  assert.equal(r403.headers['X-Claw-Auth'], undefined);
});

test('clawAuthz: a terminal websocket stamps `att` on the remembered session it names; the page, the token and another session do not', async () => {
  docker(); running();
  const kv = () => db.getUserKv(u.id, '_mam_sandbox_session', null);
  db.setUserKv(u.id, '_mam_sandbox_session', { name: 'claude-p-1', cwd: '/home/mam/projects/p' });
  const go = async (uri) => { const r = reply(); await Z.clawAuthz({ user: u, query: {}, headers: { 'x-original-uri': uri } }, r); assert.equal(r.status, 200); };
  await go('/claw/?arg=sandbox&arg=claude-p-1&arg=%2Fhome'); await go('/claw/token'); await go('/claw/ws?arg=sandbox&arg=claude-q-2&arg=%2Fhome');
  assert.equal(kv().att, undefined);
  await go('/claw/ws?arg=sandbox&arg=claude-p-1&arg=%2Fhome');
  assert.equal(kv().att > 0, true);
  assert.equal(Z.attachedSession('/claw/ws?arg=other&arg=claude-p-1'), '');
  assert.equal(Z.attachedSession('/claw/ws?arg=sandbox&arg=%E0%A4%A'), '');
});

test('clawAuthz: a member who is not set up (mandatory two-step missing) reaches only the sign-in terminal', async () => {
  docker(); running(); process.env.MAM_TWOSTEP_REQUIRED = '1';
  const was = process.env.MAM_CHAT_AUTH; process.env.MAM_CHAT_AUTH = 'member';
  try {
    const S = await import('../../server/lib/sandbox.js');
    const L = S.sessionFor(S.LOGIN_PROJECT), login = encodeURIComponent(L.name), cwd = encodeURIComponent(L.cwd);
    const go = async (uri, user = u) => { const r = reply(); await Z.clawAuthz({ user, query: {}, headers: { 'x-original-uri': uri } }, r); return r; };
    let r = await go('/claw/ws?arg=sandbox&arg=claude-me-app-12345678&arg=%2Fhome');
    assert.deepEqual([r.status, r.body, r.headers['X-Claw-Auth']], [403, 'set up first', undefined]);
    assert.equal((await go('/claw/ws')).status, 403);
    assert.equal((await go(`/claw/ws?arg=sandbox&arg=${login}&arg=${cwd}&arg=-&arg=start-abc123`)).status, 200); // exactly what the page opens
    assert.equal((await go('/claw/token')).status, 200);
    // another folder, a model, a conversation to resume are refused ...
    for (const bad of [`arg=sandbox&arg=${login}&arg=%2Fhome%2Fmam`, `arg=sandbox&arg=${login}&arg=${cwd}&arg=opus&arg=start`, `arg=sandbox&arg=${login}&arg=${cwd}&arg=-&arg=start-a&arg=11111111-1111-1111-1111-111111111111`]) {
      r = await go('/claw/ws?' + bad);
      assert.deepEqual([r.status, r.body], [403, 'set up first'], bad);
    }
    // ... and so is the sign-in terminal itself once the member is connected to Claude (it is a full session then)
    db.setUserKv(u.id, '_mam_claude_login', { logged_in: true, at: 'x' });
    r = await go(`/claw/ws?arg=sandbox&arg=${login}&arg=${cwd}&arg=-&arg=start-abc123`);
    assert.deepEqual([r.status, r.body], [403, 'set up first']);
    assert.equal((await go('/claw/token')).status, 200); // page assets open nothing
    db.setUserKv(u.id, '_mam_claude_login', { logged_in: false, at: 'x' }); // the login expired or was signed out: Reconnect Claude works again
    assert.equal((await go(`/claw/ws?arg=sandbox&arg=${login}&arg=${cwd}&arg=-&arg=start-abc124`)).status, 200);
    r = await go('/claw/ws?arg=sandbox&arg=claude-me-app-12345678&arg=%2Fhome', { ...u, totp_secret: 'x', totp_confirmed_at: 5 });
    assert.equal(r.status, 200); // set up: any session of theirs
  } finally { process.env.MAM_TWOSTEP_REQUIRED = '0'; if (was === undefined) delete process.env.MAM_CHAT_AUTH; else process.env.MAM_CHAT_AUTH = was; }
});
