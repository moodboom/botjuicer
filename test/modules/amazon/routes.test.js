// Amazon cart links over HTTP: the sandbox helper's bearer routes (/api/bp/v1/amazon/<uid>/...), the SPA's session routes, and sandbox/bin/mam-amazon
// end to end against a listening app.
import { addUser, client, freshDb, makeApp, sessionFor } from '../../helpers.js';
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
process.env.MAM_AMAZON_TAG = 'site-20'; // the site's own Associate tag (unset = no tag: lib.test.js)
const db = await freshDb();
const { amazonCredential, scheduleCredential } = await import('../../../server/lib/chatd.js');
const A = await import('../../../server/modules/amazon/amazon.js');
const DB = await import('../../../server/lib/db.js');

let app, base, u, v;
before(async () => { app = await makeApp(); await app.listen({ port: 0, host: '127.0.0.1' }); base = `http://127.0.0.1:${app.server.address().port}/api/bp/v1/amazon`; });
after(async () => { await app.close(); });
beforeEach(async () => { await freshDb(); u = await addUser(); v = await addUser(); });
afterEach(() => { delete process.env.MAM_TOOLS_DISABLED; });
const call = (uid, method, path, body, cred = amazonCredential(uid)) => fetch(`${base}/${uid}${path}`, { method, headers: { authorization: cred === null ? '' : `Bearer ${cred}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const items = [{ asin: 'B08N5WRWNW', quantity: 2 }, { asin: 'b07xj8c8f5' }];

test('amazonCredential: hex HMAC per member, its own purpose string (not the schedule one)', () => {
  assert.match(amazonCredential(u.id), /^[0-9a-f]{64}$/);
  assert.notEqual(amazonCredential(u.id), amazonCredential(v.id));
  assert.notEqual(amazonCredential(u.id), scheduleCredential(u.id));
});

test('auth: no, forged, another member\'s, the schedule credential and an unknown uid are all 401', async () => {
  for (const [uid, cred] of [[u.id, null], [u.id, 'x'.repeat(64)], [u.id, amazonCredential(v.id)], [u.id, scheduleCredential(u.id)], [99999, 'a'.repeat(64)]]) {
    for (const [m, p, b] of [['GET', '/status'], ['POST', '/link', { items }]]) {
      const r = await call(uid, m, p, b, cred);
      assert.equal(r.status, 401, `${m} ${p} ${uid}`);
      assert.equal(r.body.code, 'bp_amazon_auth');
    }
  }
});

test('link: built with THIS member\'s marketplace and tag; validation errors are 422; status reports the setup', async () => {
  let r = await call(u.id, 'POST', '/link', { items });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.ok, r.body.domain, r.body.tag], [true, 'www.amazon.com', true]); // the service's tag
  assert.equal(r.body.link, 'https://www.amazon.com/gp/aws/cart/add.html?ASIN.1=B08N5WRWNW&Quantity.1=2&ASIN.2=B07XJ8C8F5&Quantity.2=1&AssociateTag=site-20');
  DB.setUserKv(u.id, '_mam_tier', 'med');
  A.setConfig(u.id, { domain: 'www.amazon.fr', tag: 'moi-21' });
  r = await call(u.id, 'POST', '/link', { items: [{ asin: 'B08N5WRWNW' }] });
  assert.equal(r.body.link, 'https://www.amazon.fr/gp/aws/cart/add.html?ASIN.1=B08N5WRWNW&Quantity.1=1&AssociateTag=moi-21');
  assert.match((await call(v.id, 'POST', '/link', { items: [{ asin: 'B08N5WRWNW' }] })).body.link, /^https:\/\/www\.amazon\.com\/.*(?<!AssociateTag=moi-21)$/);
  r = await call(u.id, 'POST', '/link', { items: [{ asin: 'short' }] });
  assert.deepEqual([r.status, r.body.code], [422, 'bp_amazon']);
  assert.equal((await call(u.id, 'POST', '/link', {})).status, 422);
  r = await call(u.id, 'GET', '/status');
  assert.deepEqual(r.body, { ok: true, enabled: true, domain: 'www.amazon.fr', tag: true });
});

test('the tool off: link is refused 403 bp_amazon_off, status still answers enabled:false', async () => {
  process.env.MAM_TOOLS_DISABLED = 'amazon';
  const r = await call(u.id, 'POST', '/link', { items });
  assert.deepEqual([r.status, r.body.code], [403, 'bp_amazon_off']);
  assert.equal((await call(u.id, 'GET', '/status')).body.enabled, false);
});

test('session routes (SPA): GET shape, PUT validates and saves for the session user only, CSRF + login required, 403 while off', async () => {
  const c = client(app, await sessionFor(u)), cv = client(app, await sessionFor(v)), anon = client(app, null);
  assert.deepEqual([(await cv('PUT', '/api/bp/v1/amazon', { domain: 'www.amazon.com', tag: 'low-20' })).status, (await cv('GET', '/api/bp/v1/amazon')).body.canTag], [403, false], 'an own tag needs the med tier');
  DB.setUserKv(u.id, '_mam_tier', 'med');
  assert.equal((await anon('GET', '/api/bp/v1/amazon')).status, 401);
  let r = await c('GET', '/api/bp/v1/amazon');
  assert.deepEqual([r.status, r.body.tool, r.body.domain, r.body.tag, r.body.marketplaces], [200, true, 'www.amazon.com', '', A.MARKETPLACES]);
  assert.equal((await c('PUT', '/api/bp/v1/amazon', { domain: 'www.amazon.de' }, { nonce: '' })).status, 403, 'no CSRF');
  r = await c('PUT', '/api/bp/v1/amazon', { domain: 'www.amazon.de', tag: 'mine-21' });
  assert.deepEqual([r.status, r.body], [200, { domain: 'www.amazon.de', tag: 'mine-21' }]);
  assert.deepEqual((await c('GET', '/api/bp/v1/amazon')).body.tag, 'mine-21');
  assert.deepEqual([(await cv('GET', '/api/bp/v1/amazon')).body.domain, (await cv('GET', '/api/bp/v1/amazon')).body.tag], ['www.amazon.com', ''], 'another member is untouched');
  assert.equal((await c('PUT', '/api/bp/v1/amazon', { domain: 'amazon.com' })).status, 422);
  assert.equal((await c('PUT', '/api/bp/v1/amazon', { domain: 'www.amazon.de', tag: 'bad tag' })).status, 422);
  assert.equal((await c('GET', '/api/bp/v1/amazon')).body.tag, 'mine-21');
  process.env.MAM_TOOLS_DISABLED = 'amazon';
  r = await c('GET', '/api/bp/v1/amazon');
  assert.equal(r.body.tool, false);
  assert.equal((await c('PUT', '/api/bp/v1/amazon', { domain: 'www.amazon.ca' })).status, 403);
});

/* ---- sandbox/bin/mam-amazon against the live app ---- */
const CLI = fileURLToPath(new URL('../../../sandbox/bin/mam-amazon', import.meta.url));
const mam = (args, o = {}) => new Promise((res) => execFile(process.execPath, [CLI, ...args], {
  timeout: 15000,
  env: { PATH: process.env.PATH, ...(o.env === null ? {} : { MAM_AMAZON_URL: base, MAM_AMAZON_CREDENTIAL: amazonCredential(u.id), MAM_AMAZON_UID: String(u.id), ...(o.env || {}) }) },
}, (e, stdout, stderr) => res({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, stdout, stderr })));

test('mam-amazon: exit 2 without the env, a bad bearer is refused, usage errors are 2', async () => {
  assert.equal((await mam(['--status'], { env: null })).code, 2);
  assert.equal((await mam(['link', 'B08N5WRWNW'], { env: null })).code, 2);
  assert.equal((await mam(['--status'], { env: { MAM_AMAZON_CREDENTIAL: 'f'.repeat(64) } })).code, 1);
  assert.equal((await mam([])).code, 2);
  assert.equal((await mam(['link'])).code, 2);
  assert.equal((await mam(['link', 'B08N5WRWNW', '--bogus'])).code, 2);
  assert.equal((await mam(['link', 'a:b:c'])).code, 2);
});

test('mam-amazon: link prints the link (ASIN or ASIN:qty), 1 on a bad ASIN, status words, exit 2 when the tool is off', async () => {
  DB.setUserKv(u.id, '_mam_tier', 'med');
  A.setConfig(u.id, { domain: 'www.amazon.co.uk', tag: 'abc-21' });
  let r = await mam(['link', 'B08N5WRWNW:3', 'b07xj8c8f5']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'https://www.amazon.co.uk/gp/aws/cart/add.html?ASIN.1=B08N5WRWNW&Quantity.1=3&ASIN.2=B07XJ8C8F5&Quantity.2=1&AssociateTag=abc-21');
  r = await mam(['link', 'nope']);
  assert.equal(r.code, 1); assert.match(r.stderr, /not an ASIN/);
  r = await mam(['--status']);
  assert.equal(r.code, 0); assert.match(r.stdout, /enabled; marketplace www\.amazon\.co\.uk; Associate tag set/);
  process.env.MAM_TOOLS_DISABLED = 'amazon';
  r = await mam(['link', 'B08N5WRWNW']);
  assert.equal(r.code, 2); assert.match(r.stderr, /not enabled/);
  assert.equal((await mam(['--status'])).code, 2);
});


test('the Amazon button machinery is gone: no /clear, no amazon/hidden, no amazon/hide; mam-amazon clear is a usage error', async () => {
  assert.equal((await call(u.id, 'POST', '/clear', { keys: ['dp:AAAAAAAAAA'] })).status, 404);
  const c = client(app, await sessionFor(u));
  assert.equal((await c('GET', '/api/bp/v1/amazon/hidden')).status, 404);
  assert.equal((await c('POST', '/api/bp/v1/amazon/hide', { url: 'https://www.amazon.com/dp/B07FH8XH4S' })).status, 404);
  const r = await mam(['clear']);
  assert.equal(r.code, 2);
  for (const k of ['hiddenKeys', 'hideKeys', 'clearedAt', 'markCleared', 'unhideKey', 'amazonKey', 'amazonKeysIn', 'amazonDesc']) assert.equal(A[k], undefined, k);
});

test('set-up gate: a member who is not set up gets 422 bp_2fa_required on the sandbox routes; set up -> unchanged', async () => {
  process.env.MAM_TWOSTEP_REQUIRED = '1';
  try {
    for (const [m, p, b] of [['GET', '/status'], ['POST', '/link', { items }]]) {
      const r = await call(u.id, m, p, b);
      assert.deepEqual([r.status, r.body.code], [422, 'bp_2fa_required'], `${m} ${p}`);
    }
    assert.equal((await call(u.id, 'GET', '/status', undefined, 'x'.repeat(64))).status, 401); // a bad credential is still 401, never the gate's answer
    DB.run('UPDATE users SET totp_secret = :s, totp_confirmed_at = 5 WHERE id = :id', { s: 'x', id: u.id });
    assert.equal((await call(u.id, 'GET', '/status')).status, 200);
  } finally { process.env.MAM_TWOSTEP_REQUIRED = '0'; }
});
