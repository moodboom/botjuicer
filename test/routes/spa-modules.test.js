// GET /app/m/<version>/…: the SPA's code as module files (routes/spaModules.js). Signed-in members only, an exact-name allow-list,
// the right type, cacheable only under the current version.
import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// a dashboard of its own, with two module files beside the entry and files that must never be served
const dir = mkdtempSync(join(tmpdir(), 'mam-spa-'));
cpSync(new URL('../../journal-app/dashboard/', import.meta.url), dir, { recursive: true });
mkdirSync(join(dir, 'app'), { recursive: true });
writeFileSync(join(dir, 'app', 'core.js'), 'export var BOOT = 1;\n');
writeFileSync(join(dir, 'app', 'not-loaded.js'), 'export var x = 2;\n');
writeFileSync(join(dir, 'app', 'notes.txt'), 'not code');
writeFileSync(join(dir, 'app', 'Bad_Name.js'), 'var no;');
process.env.MAM_DASHBOARD_DIR = dir;
await freshDb();
const SPA = await import('../../server/lib/spa.js');
let app, ca, anon;
before(async () => { app = await makeApp(); const a = await addUser({ display_name: 'Ann' }); ca = client(app, await sessionFor(a)); anon = client(app, null); });
after(() => { app.close(); rmSync(dir, { recursive: true, force: true }); });
const V = () => SPA.appVersion();

test('the entry and a module file: javascript, nosniff, private and immutable under the current version', async () => {
  for (const f of ['app.js', 'app/core.js', 'app/not-loaded.js']) {
    const r = await ca('GET', `/app/m/${V()}/${f}`);
    assert.equal(r.status, 200, f);
    assert.equal(r.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.headers['cache-control'], 'private, max-age=31536000, immutable');
  }
  assert.equal((await ca('GET', `/app/m/${V()}/app/core.js`)).text, 'export var BOOT = 1;\n');
});

test('another version in the path gets the current file, never cached', async () => {
  const r = await ca('GET', '/app/m/1/app/core.js');
  assert.equal(r.status, 200);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.text, 'export var BOOT = 1;\n');
});

test('without a session there is nothing: the answer of an unknown path', async () => {
  const unknown = await anon('GET', '/no/such/page');
  for (const f of ['app.js', 'app/core.js']) {
    const r = await anon('GET', `/app/m/${V()}/${f}`);
    assert.equal(r.status, unknown.status);
    assert.equal(r.headers.location, unknown.headers.location);
    assert.ok(!String(r.text || '').includes('BOOT'));
  }
});

test('only the entry and the module files of app/: no other file, no traversal, no listing', async () => {
  const unknown = await ca('GET', '/no/such/page');
  for (const f of ['app.css', 'css/10-base.css', 'mascot.js', 'vendor/d3.v7.min.js', 'app/notes.txt', 'app/Bad_Name.js', 'app/', 'app', '', 'app/../app.css', 'app/%2e%2e/app.css', '../app.js', '%2e%2e%2fapp.js', 'app/core.js/', 'app/sub/core.js', 'app/core.js%00', '..%2f..%2fpackage.json']) {
    const r = await ca('GET', `/app/m/${V()}/${f}`);
    assert.equal(r.status, unknown.status, f);
    assert.notEqual(r.status, 200, f);
  }
});

test('the version covers the module files, and the shell preloads what the entry imports', async () => {
  const { utimesSync } = await import('node:fs');
  const later = Math.floor(Date.now() / 1000) + 500;
  utimesSync(join(dir, 'app', 'core.js'), later, later);
  assert.equal(V(), String(later));
  writeFileSync(join(dir, 'app.js'), "import { BOOT } from './app/core.js';\nimport './app/theme.js';\nconsole.log(BOOT);\n");
  const html = (await ca('GET', '/app/')).text;
  const v = V();
  assert.ok(html.includes(`<link rel="modulepreload" href="/app/m/${v}/app/core.js">`));
  assert.ok(html.includes(`<link rel="modulepreload" href="/app/m/${v}/app/theme.js">`));
  assert.ok(!html.includes('not-loaded.js')); // a module the entry does not import is not fetched
  assert.match(html, new RegExp(`<script type="module" nonce="[^"]+" src="/app/m/${v}/app.js"></script>`));
});
