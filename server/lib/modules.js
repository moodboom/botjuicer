// modules.js: optional modules and site extensions, and the named hooks core calls them through (docs/modules.md; it grew out of
// lib/ext.js, docs/design/site-ext.md). The ONLY core file that knows where modules live. A module is a directory with `index.js`:
//   export function setup(ctx)                   once per PROCESS (the server, cli.js, the mail gateway, a test): hooks, cli commands, assets
//   export default function register(app, ctx)   once per built app, inside the /api/bp/v1 scope (auth + CSRF + JSON parser applied): routes
// Loaded in this order:
//   1. every directory of the in-tree module directory (the sibling of lib/), filtered by MAM_MODULES = all (default) | none | a comma list
//   2. every directory in MAM_MODULE_DIRS (colon-separated)
//   3. MAM_EXT_DIR, the site extension as before (`server.js` instead of `index.js`, register(app, ctx) only with the ctx it always
//      had, assets `dashboard/ext.js|ext.css` for operators)
// A module that loads is still inert until its own env is set. Env is read here at call time.
//
// In-tree modules are loaded SYNCHRONOUSLY at the first hook call (require of an ES module): a unit test, the CLI and the mail
// gateway get the same hooks as the server without building an app, and nothing has to await a loader before it may ask a hook.
// They are part of the build, so one that cannot be imported stops the start (as a broken core file would). The directories of 2 and 3
// are imported when an app is built (or by loadModules()): one that fails logs and the app runs without it, unless it says `required`.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { config } from './config.js';
import { all, delUserKv, get, getSiteKv, getUserKv, run, setModuleMigrations, setSiteKv, setUserKv, tx } from './db.js';
import { hasPerm, isAdmin } from './perms.js';
import { ApiError } from './posts.js';

let IN_TREE = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'modules');
const IN_TREE_HOME = IN_TREE;
const requireModule = createRequire(import.meta.url);
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
const FILE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*\.(js|css)$/;

export const extDir = () => (process.env.MAM_EXT_DIR || '').trim();
export const extSshDir = () => (process.env.MAM_EXT_SSH_DIR || '').trim() || '/ext-ssh';
export const isOperator = (user) => !!user && hasPerm(user.id, 'operator');
// The legacy server hook of the site extension: its server.js may export `projectContext(uid, fullPath) -> string[]` (lines for the
// generated .mam/context.md, lib/registry.js contextMarkdown). Filled when the extension loads.
export const extHooks = {};

// preHandler gate: a session user with perm `operator`, else 403. NOT satisfied by admin alone.
export function operatorGate(req, reply, done) {
  if (isOperator(req.user)) return done();
  return done(new ApiError(403, 'bp_feature_off', 'This feature is only available to the site operator.'));
}

/* ---- which modules ---- */
// MAM_MODULES: unset / empty / `all` = every in-tree module, `none` = none, else the comma list of directory names.
export function wantedModules(e = process.env) {
  const v = String(e.MAM_MODULES ?? '').trim();
  if (!v || v === 'all') return null;
  if (v === 'none') return [];
  return v.split(',').map((s) => s.trim()).filter(Boolean);
}
function inTreeDirs() {
  const want = wantedModules();
  if ((want && !want.length) || !existsSync(IN_TREE)) return [];
  return readdirSync(IN_TREE, { withFileTypes: true }).filter((d) => d.isDirectory() && NAME.test(d.name) && existsSync(join(IN_TREE, d.name, 'index.js')))
    .map((d) => d.name).sort().filter((n) => !want || want.includes(n)).map((n) => ({ name: n, dir: join(IN_TREE, n), entry: 'index.js', inTree: true }));
}
// The directories outside the tree: MAM_MODULE_DIRS first, MAM_EXT_DIR (the legacy extension) last.
function outsideDirs() {
  const out = String(process.env.MAM_MODULE_DIRS || '').split(':').map((s) => s.trim()).filter(Boolean)
    .map((d) => ({ name: basename(resolve(d)), dir: resolve(d), entry: 'index.js', inTree: false }));
  if (extDir()) out.push({ name: 'ext', dir: extDir(), entry: 'server.js', inTree: false, legacy: true });
  return out;
}

/* ---- the registry (per process) ---- */
let S;
const fresh = () => ({ hooks: new Map(), cli: new Map(), assets: [], inTree: null, outside: new Map(), seq: 0 });
S = fresh();
// The api paths modules declared with ctx.routes.ungated(). Kept for the life of the process, also across a test's reset: an app built
// before the reset still serves the route, and a declared path only skips the session check (the route exists only where its module registered it).
const UNGATED = new Set();
// Tests: forget everything that was loaded and registered, so the next hook call reads MAM_MODULES / MAM_MODULE_DIRS again.
// `inTree` = a directory to read the in-tree modules from until the next reset (the loader's own test uses fixture modules).
export function _resetModules({ inTree } = {}) { IN_TREE = inTree ? resolve(inTree) : IN_TREE_HOME; S = fresh(); for (const k of Object.keys(extHooks)) delete extHooks[k]; }

function on(name, fn, { order = 500 } = {}) {
  if (typeof name !== 'string' || !name || typeof fn !== 'function') throw new Error('hooks.on(name, fn): a name and a function');
  const l = S.hooks.get(name) || [];
  l.push({ fn, order: Number(order) || 0, seq: S.seq++ });
  l.sort((a, b) => a.order - b.order || a.seq - b.seq);
  S.hooks.set(name, l);
}
const handlers = (name) => { loadInTree(); return (S.hooks.get(name) || []).map((h) => h.fn); };
const empty = (v) => v === undefined || v === null || v === false;

// What core calls. With no module loaded each answers its neutral value, so core never asks "is there a billing module".
// A handler that throws is NOT caught (first / all / merge / each): what it guards must not go on without its answer.
export const hooks = {
  on,
  has: (name) => handlers(name).length > 0,
  // the first answer that is not undefined / null / false, in order; undefined when nobody answers
  first(name, ...args) { for (const fn of handlers(name)) { const v = fn(...args); if (!empty(v)) return v; } return undefined; },
  // every such answer, in order
  all(name, ...args) { return handlers(name).map((fn) => fn(...args)).filter((v) => !empty(v)); },
  // the object answers assigned onto `base` (which is returned): a key base already has keeps its place
  merge(name, base, ...args) { for (const fn of handlers(name)) { const v = fn(...args); if (v && typeof v === 'object') Object.assign(base, v); } return base; },
  // async, one handler after the other, each awaited; the answers as all() gives them. A rejection stops it and is the caller's.
  async each(name, ...args) { const out = []; for (const fn of handlers(name)) { const v = await fn(...args); if (!empty(v)) out.push(v); } return out; },
  // the same for work that must never break the caller: a handler that throws is logged and the next one runs
  async eachSafe(name, ...args) {
    for (const fn of handlers(name)) { try { await fn(...args); } catch (e) { console.error(`hook ${name} failed: ${e?.message || e}`); } }
  },
};

/* ---- loading ---- */
const consoleLog = { info: () => {}, debug: () => {}, warn: (...a) => console.error(...a), error: (...a) => console.error(...a) };
const required = (mod) => { try { return !!(typeof mod?.required === 'function' ? mod.required() : mod?.required); } catch { return true; } };

// The ctx a module gets. `once` = this is the module's first time in this process: hooks, cli and assets are taken then and ignored
// afterwards (register() runs again for every built app; a test process builds many). `open` = where routes.open() collects (register only).
function ctxFor(m, { log = consoleLog, once = true, open = null } = {}) {
  // the site extension keeps exactly the ctx it always had (its tests pin it); a directory in MAM_MODULE_DIRS gets the whole one
  if (m.legacy) return { gate: operatorGate, config, log, getSiteKv, setSiteKv, exec: { sshExec }, dir: m.dir };
  return {
    name: m.name, dir: m.dir, gate: operatorGate, config, log, getSiteKv, setSiteKv, exec: { sshExec },
    db: { get, all, run, tx, getUserKv, setUserKv, delUserKv, getSiteKv, setSiteKv },
    hooks: { on: (name, fn, o) => { if (once) on(name, fn, o); } },
    cli: (name, fn, usage = '') => { if (once) S.cli.set(String(name), { fn, usage: String(usage || ''), module: m.name }); },
    // the module's page part: files of <dir>/dashboard/. `when(user)` (optional) = only while it answers true (a module that is loaded
    // but not configured announces nothing: the page then holds none of its code). It is also asked with user = null: "could any
    // member get this part" (assetsStamp)
    assets: ({ js = [], css = [], audience = 'operator', when = null } = {}) => {
      if (!once) return;
      if (!['operator', 'admin', 'member'].includes(audience)) throw new Error(`assets: unknown audience ${audience}`);
      if (when !== null && typeof when !== 'function') throw new Error('assets: when must be a function');
      for (const f of [].concat(js, css)) { if (!FILE.test(String(f)) || String(f).includes('..')) throw new Error(`assets: bad file name ${f}`); S.assets.push({ module: m.name, dir: m.dir, file: String(f), audience, when }); }
    },
    routes: { open: (prefix, plugin) => {
      if (!open) throw new Error('routes.open(prefix, plugin) belongs in register(app, ctx)');
      if (typeof prefix !== 'string' || !prefix.startsWith('/') || typeof plugin !== 'function') throw new Error('routes.open(prefix, plugin): a path prefix and a plugin');
      open.push({ prefix, plugin, module: m.name });
    },
    // a route of the module INSIDE the api scope that a caller without a session may reach (it authenticates by itself: a signature, a bearer)
    ungated: (name) => {
      if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9/_-]*$/.test(name)) throw new Error('routes.ungated(name): a route name under /api/bp/v1');
      UNGATED.add(`/api/bp/v1/${name}`);
    } },
  };
}

function runSetup(m, mod, log) {
  m.mod = mod;
  if (m.legacy && typeof mod.default !== 'function') throw new Error('server.js has no default export register(app, ctx)');
  if (typeof mod.default !== 'function' && typeof mod.setup !== 'function') throw new Error(`${m.entry} has no default export register(app, ctx) and no setup(ctx)`);
  if (!m.legacy && typeof mod.setup === 'function') mod.setup(ctxFor(m, { log }));
  if (m.legacy && typeof mod.projectContext === 'function') extHooks.projectContext = mod.projectContext;
}

// The in-tree modules: imported and set up at the first call (sync). An import that fails throws: the build is broken.
// A setup() that throws is logged and the module is left out, unless the module says it is required.
function loadInTree() {
  if (S.inTree) return S.inTree;
  const mine = S, list = S.inTree = []; // set first: a hook asked from inside a setup() must not start the load again
  for (const m of inTreeDirs()) {
    const mod = requireModule(join(m.dir, m.entry));
    try { runSetup(m, mod, consoleLog); list.push(m); } catch (e) {
      if (required(mod)) { if (S === mine) S.inTree = null; throw new Error(`module ${m.name} is required and failed to load: ${e.message}`); }
      console.error(`module ${m.name} failed to load; running without it: ${e.message}`);
    }
  }
  return list;
}

// The modules outside the tree: imported once per directory and process (one that failed is tried again at the next call, as the
// extension always was). Returns the loaded ones, in order. Never throws for a module that is not required.
async function loadOutside(log = consoleLog) {
  const out = [];
  for (const m of outsideDirs()) {
    const key = `${m.dir}\0${m.entry}`;
    if (S.outside.has(key)) { out.push(S.outside.get(key)); continue; }
    let mod = null;
    try {
      const file = resolve(m.dir, m.entry);
      if (!existsSync(file)) throw new Error(`${file} not found`);
      mod = await import(pathToFileURL(file).href);
      runSetup(m, mod, log);
      S.outside.set(key, m);
      out.push(m);
    } catch (e) {
      if (mod && required(mod)) throw new Error(`module ${m.dir} is required and failed to load: ${e.message}`);
      log.error({ err: e }, `${m.legacy ? 'extension' : 'module'} ${m.dir} failed to load; running without it`);
    }
  }
  return out;
}

// Everything loaded and set up, for a process that builds no app (cli.js, the mail gateway). The server does it in registerModules.
export async function loadModules(log = consoleLog) { return [...loadInTree(), ...(await loadOutside(log))]; }

// Called once per built app from routes/api.js, with the /api/bp/v1 scope: every module's register(app, ctx). `open` collects what the
// modules hand to ctx.routes.open(): index.js mounts those at the root with mountOpenRoutes. Returns the names that registered.
export async function registerModules(app, open = []) {
  const log = app.log, names = [];
  for (const m of [...loadInTree(), ...(await loadOutside(log))]) {
    if (typeof m.mod.default !== 'function') { names.push(m.name); continue; }
    const first = !m.registered;
    m.registered = true;
    const mine = [];
    try {
      await m.mod.default(app, ctxFor(m, { log, once: first, open: mine }));
      open.push(...mine);
      names.push(m.name);
    } catch (e) {
      if (m.inTree || required(m.mod)) throw new Error(`module ${m.name} failed to register its routes: ${e.message}`);
      log.error({ err: e }, `${m.legacy ? 'extension' : 'module'} ${m.dir} failed to load; running without it`);
    }
  }
  return names;
}
// The site extension alone, as lib/ext.js always offered it: true when MAM_EXT_DIR is set and its server.js registered.
export async function loadExtension(app) {
  if (!extDir()) return false;
  return (await registerModules(app)).includes('ext');
}

// routes/core.js, the api gate: is this path (no query, no trailing slash) one a module declared with ctx.routes.ungated()?
export const ungated = (path) => UNGATED.has(path);
// index.js, at the root scope (outside the api gate, outside the websocket scope): the plugins modules handed to ctx.routes.open().
export async function mountOpenRoutes(app, open = []) {
  for (const o of open) await app.register(o.plugin, { prefix: o.prefix });
}

/* ---- cli ---- */
// { name: { fn, usage, module } } of every command a module registered with ctx.cli (cli.js awaits loadModules() first).
export function cliCommands() { loadInTree(); return Object.fromEntries(S.cli); }

/* ---- migrations ---- */
// A module's NEW tables: <dir>/migrations/NNN_*.sql, applied by lib/db.js after the core ones under the name `<module>:<file>`.
// Looked up from the directories alone (no module code is loaded for it): openDb runs before anything else at the start.
export function moduleMigrationDirs() {
  return [...inTreeDirs(), ...outsideDirs()].map((m) => ({ name: m.name, dir: join(m.dir, 'migrations') })).filter((m) => existsSync(m.dir));
}
setModuleMigrations(moduleMigrationDirs);

/* ---- assets ---- */
const sees = (user, audience) => !!user && (audience === 'member' || (audience === 'admin' && isAdmin(user)) || (audience === 'operator' && isOperator(user)));
const shown = (a, user) => { if (!sees(user, a.audience)) return false; if (!a.when) return true; try { return !!a.when(user); } catch { return false; } };
const LEGACY_ASSETS = ['ext.js', 'ext.css'];
// The BOOT `ext` list for this member: the existing files of <MAM_EXT_DIR>/dashboard (js/css), [] unless an operator on an extended site.
export function bootExt(user) {
  const dir = extDir();
  if (!dir || !isOperator(user)) return [];
  return LEGACY_ASSETS.filter((f) => existsSync(join(dir, 'dashboard', f))).map((f) => `/ext/${f}`);
}
// The page parts this member may load: what modules announced with ctx.assets(), as `x/<module>/<file>` below the SPA's own
// versioned path (lib/spa.js puts /app/m/<version>/ in front for BOOT.modules; routes/spaModules.js serves them).
export function bootModules(user) {
  loadInTree();
  return S.assets.filter((a) => shown(a, user) && existsSync(join(a.dir, 'dashboard', a.file))).map((a) => `x/${a.module}/${a.file}`);
}
// The file behind x/<module>/<file> for this member, or null: only what was announced, only for its audience.
export function moduleAsset(user, module, file) {
  loadInTree();
  const a = S.assets.find((x) => x.module === module && x.file === file);
  return a && shown(a, user) ? resolve(a.dir, 'dashboard', a.file) : null;
}
// The newest change time (seconds) of the announced page parts: counted into the app version, so a changed part is a new build.
// The version is one for the whole site, so `when` is asked with no user (null) here: it must answer true when ANY member could
// get the part (a `when` that throws without a user counts as true). A part nobody gets (billing not configured) does not count.
export function assetsStamp() {
  loadInTree();
  let t = 0;
  for (const a of S.assets) { if (a.when) { let any = true; try { any = !!a.when(null); } catch { /* counts */ } if (!any) continue; } try { t = Math.max(t, Math.floor(statSync(join(a.dir, 'dashboard', a.file)).mtimeMs / 1000)); } catch { /* not there */ } }
  return t;
}

const notFound = (reply) => reply.code(404).send({ code: 'not_found', message: 'Not found.' });
async function sendAsset(reply, dir, f) {
  let body;
  try { body = await readFile(resolve(dir, 'dashboard', f)); } catch { return notFound(reply); }
  return reply.header('Cache-Control', 'no-store, private').type(f.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8').send(body);
}
// GET /ext/<file>: the site extension's assets, operators only; js/css, flat names (no traversal); 404 for everyone else and when no
// extension is configured. (A module's page part, announced with ctx.assets(), is served beside the SPA's own files: routes/spaModules.js.)
export async function extStatic(app) {
  app.get('/ext/:file', async (req, reply) => {
    const dir = extDir(), f = String(req.params.file || '');
    if (!dir || !isOperator(req.user) || !FILE.test(f) || f.includes('..')) return notFound(reply);
    return sendAsset(reply, dir, f);
  });
}

/* ---- what a module may run ---- */
// ssh from the app container with the extension's key dir (id_ed25519 0600 + known_hosts). target = {addr, user, port?, alias?}; resolves
// {code, out, err}; never rejects (a spawn error or timeout is code -1 with err). `input` goes to stdin (a script for `bash -s`).
export function sshExec(target, command, { input = '', timeoutMs = 8000, dir = extSshDir(), spawnFn = spawn } = {}) {
  const a = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=yes',
    '-i', `${dir}/id_ed25519`, '-o', `UserKnownHostsFile=${dir}/known_hosts`];
  if (target.port) a.push('-p', String(target.port));
  if (target.alias) a.push('-o', `HostKeyAlias=${target.alias}`);
  a.push(`${target.user}@${target.addr}`, command);
  return new Promise((done) => {
    let out = '', err = '', fin = false;
    const end = (r) => { if (!fin) { fin = true; clearTimeout(t); done(r); } };
    let c;
    try { c = spawnFn('ssh', a, { stdio: ['pipe', 'pipe', 'pipe'] }); } catch (e) { return done({ code: -1, out: '', err: String(e.message || e) }); }
    const t = setTimeout(() => { try { c.kill('SIGKILL'); } catch { /* gone */ } end({ code: -1, out, err: 'timed out' }); }, timeoutMs);
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.on('error', (e) => end({ code: -1, out, err: String(e.message || e) }));
    c.on('close', (code) => end({ code: code ?? -1, out, err }));
    c.stdin.on('error', () => {});
    c.stdin.end(input);
  });
}
