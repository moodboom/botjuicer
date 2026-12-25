// server/lib/modules.js: the hook helpers, which modules load (MAM_MODULES, MAM_MODULE_DIRS), and what a module may do through its
// ctx (hooks, a cli command, assets for an audience, routes inside and outside the api gate, its own migrations). docs/modules.md.
import { addUser, client, dir as tmp, freshDb, makeApp, sessionFor, load, withModules } from '../helpers.js';
import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const db = await freshDb();
const M = await load('lib/modules.js');
const R = await load('lib/ready.js');
afterEach(() => { delete process.env.MAM_MODULES; delete process.env.MAM_MODULE_DIRS; M._resetModules(); });
const bootOf = (r) => JSON.parse(/window\.BP_BOOT = (.*?);<\/script>/s.exec(r.text)[1]);
// The loader is tested with FIXTURE modules only (temporary directories, loaded through the loader's two real paths: the in-tree
// directory and MAM_MODULE_DIRS). What each real module registers is pinned by its own test under test/modules/<name>/ (or, for
// a site's private module, next to it under site/), so adding, moving or removing a module never touches this file.
const inTreeRoot = (mods) => {
  const root = mkdtempSync(join(tmp, 'intree-'));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  for (const [name, index] of Object.entries(mods)) { mkdirSync(join(root, name)); if (index !== null) writeFileSync(join(root, name, 'index.js'), index); }
  return root;
};
const ALPHA = "export function setup(ctx) { ctx.hooks.on('alpha', () => 'a'); ctx.hooks.on('shared', () => 'alpha'); ctx.cli('alpha', () => 'A', 'alpha'); }";
const BETA = "export function setup(ctx) { ctx.hooks.on('beta', () => 'b'); ctx.hooks.on('shared', () => 'beta'); ctx.hooks.on('setupPaths', () => ['beta/setup']); }\nexport default async function register(app) { app.get('/beta', async () => ({ beta: true })); }";

test('MAM_MODULES: unset, empty or all = every in-tree module, none = none, else the names', () => {
  assert.equal(M.wantedModules({}), null);
  assert.equal(M.wantedModules({ MAM_MODULES: '' }), null);
  assert.equal(M.wantedModules({ MAM_MODULES: 'all' }), null);
  assert.deepEqual(M.wantedModules({ MAM_MODULES: 'none' }), []);
  assert.deepEqual(M.wantedModules({ MAM_MODULES: ' amazon, mail-ses ' }), ['amazon', 'mail-ses']);
});

test('in-tree modules: the default loads every directory with an index.js, sorted by name; a list loads only the named ones; none loads none', async () => {
  const root = inTreeRoot({ beta: BETA, alpha: ALPHA, 'no-index': null, '.hidden': ALPHA });
  M._resetModules({ inTree: root });
  assert.deepEqual(M.hooks.all('shared'), ['alpha', 'beta']);
  assert.deepEqual(Object.keys(M.cliCommands()), ['alpha']);
  assert.equal(R.setupRoute('beta/setup'), true);
  const app = await makeApp(); // the same in-tree modules register their routes inside the api gate
  try { assert.deepEqual((await client(app, await sessionFor(await addUser()))('GET', '/api/bp/v1/beta')).body, { beta: true }); } finally { await app.close(); }

  process.env.MAM_MODULES = 'beta';
  M._resetModules({ inTree: root });
  assert.deepEqual([M.hooks.has('alpha'), M.hooks.has('beta'), M.hooks.all('shared')], [false, true, ['beta']]);
  assert.deepEqual(Object.keys(M.cliCommands()), []);

  process.env.MAM_MODULES = 'none';
  M._resetModules({ inTree: root });
  assert.deepEqual([M.hooks.has('alpha'), M.hooks.has('beta'), R.setupRoute('beta/setup')], [false, false, false]);

  delete process.env.MAM_MODULES;
  M._resetModules(); // back to the real directory: a reset without `inTree` never keeps a fixture
  assert.equal(M.hooks.has('alpha'), false);
});

test('an in-tree module whose setup fails is logged and left out; one that says required stops the first hook call; one that cannot be imported always does', () => {
  const err = mock.method(console, 'error', () => {});
  try {
    M._resetModules({ inTree: inTreeRoot({ alpha: ALPHA, bad: "export function setup() { throw new Error('no setup'); }" }) });
    assert.equal(M.hooks.first('alpha'), 'a');
    assert.match(String(err.mock.calls.at(-1).arguments[0]), /module bad failed to load.*no setup/);
    M._resetModules({ inTree: inTreeRoot({ needed: "export const required = true; export function setup() { throw new Error('no gate'); }" }) });
    assert.throws(() => M.hooks.has('x'), /needed is required and failed to load: no gate/);
    M._resetModules({ inTree: inTreeRoot({ broken: 'import "./not-there.js";' }) });
    assert.throws(() => M.hooks.has('x'));
  } finally { err.mock.restore(); }
});

test('hooks: first, all, merge, each, eachSafe; order decides, then the order of registration', async () => {
  await withModules('none');
  const h = M.hooks, seen = [];
  assert.equal(h.first('x', 1), undefined);
  assert.deepEqual(h.all('x'), []);
  assert.deepEqual(h.merge('x', { a: 1 }), { a: 1 });
  assert.deepEqual(await h.each('x'), []);
  h.on('x', () => 'late', { order: 900 });
  h.on('x', () => null);
  h.on('x', (n) => (n > 1 ? { n } : false));
  h.on('x', () => 'second');
  assert.equal(h.first('x', 1), 'second');
  assert.deepEqual(h.first('x', 2), { n: 2 });
  assert.deepEqual(h.all('x', 2), [{ n: 2 }, 'second', 'late']);
  h.on('m', () => ({ b: 2, a: 5 }));
  h.on('m', () => 'not an object');
  assert.deepEqual(Object.entries(h.merge('m', { a: 1, z: 0 })), [['a', 5], ['z', 0], ['b', 2]]);
  h.on('e', async () => { seen.push(1); return 'one'; });
  h.on('e', () => { seen.push(2); });
  assert.deepEqual(await h.each('e'), ['one']);
  assert.deepEqual(seen, [1, 2]);
  h.on('bad', () => { throw new Error('boom'); });
  h.on('bad', () => { seen.push('after'); });
  assert.throws(() => h.first('bad'), /boom/);
  await assert.rejects(h.each('bad'), /boom/);
  const err = mock.method(console, 'error', () => {});
  await h.eachSafe('bad');
  err.mock.restore();
  assert.equal(seen.at(-1), 'after');
  assert.throws(() => h.on('', () => {}), /a name and a function/);
});

const moduleDir = (name, index, files = {}) => {
  const d = join(mkdtempSync(join(tmp, 'mods-')), name);
  mkdirSync(join(d, 'dashboard'), { recursive: true });
  mkdirSync(join(d, 'migrations'));
  writeFileSync(join(d, 'index.js'), index);
  for (const [f, body] of Object.entries(files)) writeFileSync(join(d, f), body);
  return d;
};

test('a directory in MAM_MODULE_DIRS: setup once per process, register per app; hooks, cli, assets, gated and open routes, migrations', async () => {
  const d = moduleDir('hello', `
    let setups = 0;
    export function setup(ctx) {
      setups++;
      ctx.hooks.on('boot', (user) => ({ hello: 'hi ' + user.id }));
      ctx.hooks.on('setupPaths', () => ['hello/setup']);
      ctx.cli('hello', ({ args }) => 'hello ' + args[0], 'hello <name>   (says hello)');
      ctx.assets({ js: 'hello.js', audience: 'member' });
      ctx.assets({ css: ['admin.css'], audience: 'admin' });
    }
    export default async function register(app, ctx) {
      ctx.hooks.on('boot', () => ({ twice: true })); // taken at the first build only
      app.get('/hello', async (req) => ({ uid: req.user.id, setups, keys: Object.keys(ctx).sort(), rows: ctx.db.all('SELECT word FROM hello_words').map((r) => r.word) }));
      ctx.routes.open('/open/hello', async (o) => { o.get('/ping', async () => ({ pong: true })); });
      app.get('/hello/signed', async (req) => ({ user: !!req.user }));
      ctx.routes.ungated('hello/signed');
    }`, { 'dashboard/hello.js': 'window.hello = 1;', 'dashboard/admin.css': 'b{}', 'migrations/001_words.sql': "CREATE TABLE hello_words (word TEXT); INSERT INTO hello_words VALUES ('one');" });
  process.env.MAM_MODULES = 'none';
  process.env.MAM_MODULE_DIRS = d;
  M._resetModules();
  assert.deepEqual(M.moduleMigrationDirs().map((m) => m.name), ['hello']);
  await freshDb(); // reopens: the module's migration is applied after the core ones, under its own name
  await freshDb(); // and only once
  assert.deepEqual(db.all("SELECT name FROM schema_migrations WHERE name LIKE '%:%'").map((r) => r.name), ['hello:001_words.sql']);
  const u = await addUser(), adm = await addUser({ role: 'admin' });
  (await load('lib/perms.js')).grantPerm(adm.id, 'admin');
  for (const round of [1, 2]) {
    const app = await makeApp();
    try {
      const c = client(app, await sessionFor(u)), ca = client(app, await sessionFor(adm)), anon = client(app, null);
      const r = await c('GET', '/api/bp/v1/hello');
      assert.deepEqual([r.status, r.body.uid, r.body.setups, r.body.rows], [200, u.id, 1, ['one']], `round ${round}`);
      assert.deepEqual(r.body.keys, ['assets', 'cli', 'config', 'db', 'dir', 'exec', 'gate', 'getSiteKv', 'hooks', 'log', 'name', 'routes', 'setSiteKv']);
      assert.ok([401, 403].includes((await anon('GET', '/api/bp/v1/hello')).status)); // inside the api gate
      assert.deepEqual((await anon('GET', '/open/hello/ping')).body, { pong: true }); // outside it
      assert.deepEqual((await anon('GET', '/api/bp/v1/hello/signed')).body, { user: false }); // inside it, declared ungated: no session needed
      const boot = bootOf(await c('GET', '/app/'));
      // the page part: listed in BOOT.modules and served beside the SPA's own files, under the same version (routes/spaModules.js)
      const X = `/app/m/${boot.app_version}/x/hello`, gone = (await c('GET', '/no/such/page')).status;
      assert.deepEqual([boot.hello, boot.twice, boot.modules], [`hi ${u.id}`, true, [`${X}/hello.js`]]);
      assert.deepEqual(bootOf(await ca('GET', '/app/')).modules, [`${X}/hello.js`, `${X}/admin.css`]);
      const js = await c('GET', `${X}/hello.js`);
      assert.deepEqual([js.status, js.text, js.headers['content-type'], js.headers['cache-control']], [200, 'window.hello = 1;', 'text/javascript; charset=utf-8', 'private, max-age=31536000, immutable']);
      assert.equal((await c('GET', `${X}/admin.css`)).status, gone); // not this member's audience
      const css = await ca('GET', `${X}/admin.css`);
      assert.deepEqual([css.status, css.headers['content-type']], [200, 'text/css; charset=utf-8']);
      assert.notEqual((await anon('GET', `${X}/hello.js`)).status, 200);
      assert.equal((await c('GET', `${X}/index.js`)).status, gone); // only what was announced
      assert.equal((await c('GET', '/ext/hello/hello.js')).status, gone); // the address of before the page parts moved beside the SPA
      assert.equal(R.setupRoute('hello/setup'), true);
    } finally { await app.close(); }
  }
  assert.equal(M.hooks.all('boot', u).length, 2); // not registered again by the second build
  const cmd = M.cliCommands().hello;
  assert.deepEqual([cmd.usage, cmd.module, cmd.fn({ args: ['you'] })], ['hello <name>   (says hello)', 'hello', 'hello you']);
});

test('a module outside the tree that fails is logged and the app runs without it; one that says required stops the start', async () => {
  process.env.MAM_MODULES = 'none';
  process.env.MAM_MODULE_DIRS = [moduleDir('broken', 'export default function register() { throw new Error("no good"); }'), moduleDir('nothing', 'export const x = 1;'), join(tmp, 'not-there')].join(':');
  M._resetModules();
  const app = await makeApp();
  try { assert.equal((await client(app, await sessionFor(await addUser()))('GET', '/api/bp/v1/app-version')).status, 200); } finally { await app.close(); }
  process.env.MAM_MODULE_DIRS = moduleDir('needed', 'export const required = () => true; export default function register() { throw new Error("no gate"); }');
  M._resetModules();
  await assert.rejects(makeApp(), /needed.*no gate/);
});
