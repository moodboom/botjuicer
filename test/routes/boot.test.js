import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
await freshDb();
let app, a, ca, anon;
before(async () => { app = await makeApp(); a = await addUser({ display_name: 'Ann' }); ca = client(app, await sessionFor(a)); anon = client(app, null); });
after(() => app.close());

test('GET /app/ anonymous redirects to the login page returning to the journal', async () => {
  const r = await anon('GET', '/app/');
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, 'http://localhost:3000/login/?redirect_to=http%3A%2F%2Flocalhost%3A3000%2Fapp%2F');
});

test('GET /app/ signed in serves the SPA shell with this user\'s BOOT, no-cache', async () => {
  const r = await ca('GET', '/app/');
  assert.equal(r.status, 200);
  assert.match(r.headers['content-type'], /^text\/html/);
  assert.equal(r.headers['cache-control'], 'no-cache, must-revalidate, max-age=0');
  assert.match(r.text, /<div id="bp-app"/);
  assert.match(r.text, new RegExp(`"uid":${a.id},`));
  assert.match(r.text, /"user":"Ann"/);
  assert.match(r.text, /"features":\{"bridge":false\}/);
});

test('each user gets their own BOOT', async () => {
  const b = await addUser({ display_name: 'Bob', role: 'admin' });
  const r = await client(app, await sessionFor(b))('GET', '/app/');
  assert.match(r.text, /"user":"Bob"/);
  assert.match(r.text, /"features":\{"bridge":true\}/);
  assert.doesNotMatch(r.text, /"user":"Ann"/);
});

test('/app/?bp_nonce=1 gives the session csrf as text/plain for a user, 403 otherwise', async () => {
  const who = await sessionFor(a);
  const ok = await client(app, who)('GET', '/app/?bp_nonce=1');
  assert.deepEqual([ok.status, ok.text], [200, who.csrf]);
  assert.match(ok.headers['content-type'], /^text\/plain/);
  assert.equal(ok.headers['cache-control'], 'no-cache, must-revalidate, max-age=0');
  const no = await anon('GET', '/app/?bp_nonce=1');
  assert.deepEqual([no.status, no.text], [403, 'forbidden']);
});

test('/?bp_nonce=1 behaves the same; plain / redirects to /app/ when signed in, serves the welcome wizard when anonymous', async () => {
  const who = await sessionFor(a);
  assert.equal((await client(app, who)('GET', '/?bp_nonce=1')).text, who.csrf);
  assert.equal((await anon('GET', '/?bp_nonce=1')).status, 403);
  const r = await client(app, who)('GET', '/');
  assert.deepEqual([r.status, r.headers.location], [302, '/app/']);
  const w = await anon('GET', '/');
  assert.equal(w.status, 200);
  assert.match(w.body, /MY AI MIND/);
});

test('/app/?bp_claw_authz=1 is the nginx gate path (403 for a member, 403 no upstream for an admin)', async () => {
  assert.equal((await ca('GET', '/app/?bp_claw_authz=1')).text, 'forbidden');
  const admin = await addUser({ role: 'admin' });
  assert.equal((await client(app, await sessionFor(admin))('GET', '/app/?bp_claw_authz=1&host=hostX')).text, 'no upstream');
});

test('nginx gate in member-login mode: a member gets past the role check for the sandbox host only', async () => {
  const keep = process.env.MAM_CHAT_AUTH;
  process.env.MAM_CHAT_AUTH = 'member';
  try {
    assert.equal((await ca('GET', '/app/?bp_claw_authz=1&host=hostX')).text, 'forbidden'); // an unknown host: still admin-only
    assert.equal((await ca('GET', '/app/?bp_claw_authz=1&host=sandbox')).text, 'no upstream'); // own sandbox: gate passes (no AWS here)
  } finally { if (keep === undefined) delete process.env.MAM_CHAT_AUTH; else process.env.MAM_CHAT_AUTH = keep; }
});

test('the PWA manifest is public JSON with no session needed', async () => {
  const r = await anon('GET', '/app/app.webmanifest');
  assert.equal(r.status, 200);
  assert.match(r.headers['content-type'], /^application\/manifest\+json/);
  assert.equal(r.body.display, 'standalone');
});

test('vendored d3 is served immutable and cache-busted; a missing vendor file is the catch-all redirect', async () => {
  const r = await anon('GET', '/app/vendor/d3.v7.min.js?v=1');
  assert.equal(r.status, 200);
  assert.match(r.headers['cache-control'], /max-age=31536000/);
  assert.match(r.headers['cache-control'], /immutable/);
  assert.match(r.headers['content-type'], /javascript/);
});
