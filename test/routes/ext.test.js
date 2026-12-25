import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
await freshDb();
const { grantPerm } = await import('../../server/lib/perms.js');
let plain, adm, op;
before(async () => {
  plain = await addUser(); adm = await addUser({ role: 'admin' }); op = await addUser();
  grantPerm(op.id, 'operator');
});
const mk = async () => {
  const app = await makeApp();
  return { app, cp: client(app, await sessionFor(plain)), ca: client(app, await sessionFor(adm)), co: client(app, await sessionFor(op)), anon: client(app, null) };
};
const bootOf = (r) => JSON.parse(/window\.BP_BOOT = (.*?);<\/script>/s.exec(r.text)[1]);

test('no MAM_EXT_DIR: no routes, /ext/x.js 404, BOOT has no ext (even for an operator)', async () => {
  delete process.env.MAM_EXT_DIR;
  const { app, co } = await mk();
  try {
    assert.equal((await co('GET', '/ext/ext.js')).status, 404);
    assert.equal((await co('GET', '/api/bp/v1/ext/ping')).status, 404);
    assert.equal('ext' in bootOf(await co('GET', '/app/')), false);
  } finally { await app.close(); }
});

test('with an ext dir: operator gets BOOT.ext + the files; member/admin-only get 404/403; failing module is survived', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mam-ext-'));
  mkdirSync(join(dir, 'dashboard'));
  writeFileSync(join(dir, 'dashboard', 'ext.js'), 'window.BPExt={init(){}};');
  writeFileSync(join(dir, 'server.js'), "export default (app, ctx) => { app.get('/ext/ping', { preHandler: ctx.gate }, async () => ({ pong: Object.keys(ctx).sort() })); };");
  process.env.MAM_EXT_DIR = dir;
  const { app, cp, ca, co, anon } = await mk();
  try {
    assert.deepEqual(bootOf(await co('GET', '/app/')).ext, ['/ext/ext.js']); // ext.css absent -> not listed
    for (const c of [cp, ca]) assert.equal('ext' in bootOf(await c('GET', '/app/')), false);
    const f = await co('GET', '/ext/ext.js');
    assert.deepEqual([f.status, f.headers['cache-control'], f.text], [200, 'no-store, private', 'window.BPExt={init(){}};']);
    assert.match(f.headers['content-type'], /javascript/);
    for (const c of [cp, ca, anon]) assert.equal((await c('GET', '/ext/ext.js')).status, 404);
    for (const p of ['/ext/server.js', '/ext/..%2Fserver.js', '/ext/ext.css', '/ext/x.txt']) assert.equal((await co('GET', p)).status, 404, p);
    // operatorGate: 200 for the operator (ctx handed over), 403 for member and admin-without-operator
    const ok = await co('GET', '/api/bp/v1/ext/ping');
    assert.deepEqual([ok.status, ok.body.pong], [200, ['config', 'dir', 'exec', 'gate', 'getSiteKv', 'log', 'setSiteKv']]);
    for (const c of [cp, ca]) assert.equal((await c('GET', '/api/bp/v1/ext/ping')).status, 403);
    assert.equal((await anon('GET', '/api/bp/v1/ext/ping')).status, 401);
  } finally { await app.close(); }

  const bad = mkdtempSync(join(tmpdir(), 'mam-ext-')); // a fresh path: ESM caches modules by URL
  writeFileSync(join(bad, 'server.js'), "throw new Error('boom');");
  process.env.MAM_EXT_DIR = bad;
  const b = await mk();
  try { assert.equal((await b.co('GET', '/app/')).status, 200); assert.equal((await b.co('GET', '/api/bp/v1/ext/ping')).status, 404); } finally { await b.app.close(); }
  delete process.env.MAM_EXT_DIR;
});

test('operator is a known perm, independent of admin', async () => {
  const P = await import('../../server/lib/perms.js');
  assert.ok(P.knownPerms().includes('operator'));
  assert.equal(P.isAdmin(op), false);
});
