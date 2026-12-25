// The app's stylesheet is slices, journal-app/dashboard/css/NN-name.css; cssBundle() (server/lib/spa.js) joins them in name order and
// is the one thing every page that inlines the styles reads: the app shell, the public welcome wizard, the terms / privacy pages.
import { addUser, freshDb, makeApp, dir } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
await freshDb();
const SPA = await import('../../server/lib/spa.js');
const { config } = await import('../../server/lib/config.js');
const dash = config.dashboardDir;
let app;
before(async () => { app = await makeApp(); });
after(async () => { await app.close(); delete process.env.MAM_LEGAL_DIR; });
// the content of the page's <style> elements
const styles = (html) => [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]);

test('the bundle is every file of css/ joined in name order, nothing added between two slices', () => {
  const all = readdirSync(join(dash, 'css'));
  const files = SPA.cssFiles();
  assert.ok(files.length > 1);
  assert.deepEqual(files, all.slice().sort().map((f) => 'css/' + f), 'a file in css/ whose name the bundle would skip');
  for (const f of all) assert.match(f, /^\d\d-[a-z0-9-]+\.css$/, f); // NN-name.css: the number is the slice's place in the cascade
  const parts = files.map((f) => readFileSync(join(dash, f), 'utf8'));
  for (const [i, p] of parts.entries()) assert.ok(p.endsWith('\n'), files[i] + ' must end with a newline, or its last rule runs into the next slice');
  assert.equal(SPA.cssBundle(), parts.join(''));
  assert.equal(Buffer.byteLength(SPA.cssBundle()), parts.reduce((n, p) => n + Buffer.byteLength(p), 0));
  assert.ok(!SPA.cssBundle().includes('</style'), 'the bundle is put inside a <style> element as it is');
  assert.ok(!existsSync(join(dash, 'app.css')), 'app.css beside css/ would be a second copy that nothing reads');
});

test('the three pages that inline the styles carry the bundle, byte for byte', async () => {
  const css = SPA.cssBundle();
  const u = await addUser({ display_name: 'Ann', role: 'member' });
  const shell = SPA.renderShell(SPA.bootPayload(u, { csrf: 'abcDEF1234567890abcd' }));
  assert.ok(styles(shell).includes(css), 'the app shell');
  const welcome = await app.inject({ method: 'GET', url: '/' });
  assert.equal(welcome.statusCode, 200);
  assert.ok(styles(welcome.body).includes(css), 'the welcome wizard');
  const legal = join(dir, 'legal-css'); mkdirSync(legal, { recursive: true }); writeFileSync(join(legal, 'terms.md'), '# Terms\n\nSome text.\n');
  process.env.MAM_LEGAL_DIR = legal;
  const terms = await app.inject({ method: 'GET', url: '/terms/' });
  assert.equal(terms.statusCode, 200);
  assert.ok(styles(terms.body).includes(css), 'the terms page');
});

test('name order is the order, a css slice counts for the app version, and a dashboard directory without css/ gives its app.css', () => {
  // config is read once and frozen, so another dashboard directory needs its own process
  const d = join(dir, 'dash-css'); rmSync(d, { recursive: true, force: true }); mkdirSync(join(d, 'css'), { recursive: true });
  const spaUrl = new URL('../../server/lib/spa.js', import.meta.url).href;
  const ask = () => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `const S = await import(${JSON.stringify(spaUrl)}); console.log(JSON.stringify({ files: S.cssFiles(), css: S.cssBundle(), v: S.appVersion() }));`], { env: { ...process.env, MAM_DASHBOARD_DIR: d }, encoding: 'utf8' }).trim().split('\n').pop());
  writeFileSync(join(d, 'app.css'), 'old{}\n'); utimesSync(join(d, 'app.css'), 1e9, 1e9);
  assert.deepEqual(ask(), { files: [], css: 'old{}\n', v: '1000000000' }); // css/ is empty
  writeFileSync(join(d, 'css', '20-b.css'), 'b{}\n'); writeFileSync(join(d, 'css', '10-a.css'), 'a{}\n'); writeFileSync(join(d, 'css', 'notes.txt'), 'x');
  utimesSync(join(d, 'css', '10-a.css'), 1e9 + 50, 1e9 + 50); utimesSync(join(d, 'css', '20-b.css'), 1e9 + 20, 1e9 + 20);
  assert.deepEqual(ask(), { files: ['css/10-a.css', 'css/20-b.css'], css: 'a{}\nb{}\n', v: '1000000050' });
});
