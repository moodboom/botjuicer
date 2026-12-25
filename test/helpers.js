// helpers.js: hermetic test setup. IMPORT THIS FIRST in every test file: it points MAM_DB at a fresh temp dir and clears
// every MAM_* variable of the host before any server module is loaded (server modules read config at import time).
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const dir = mkdtempSync(join(tmpdir(), 'mam-test-'));
for (const k of Object.keys(process.env)) if (k.startsWith('MAM_') || k.startsWith('AWS_')) delete process.env[k];
Object.assign(process.env, {
  MAM_SECRETS: '/dev/null', MAM_DB: join(dir, 'data', 'mam.sqlite'), MAM_BASE_URL: 'http://localhost:3000',
  MAM_SEAL_KEY: 'ab'.repeat(32), MAM_LOG_LEVEL: 'silent',
  MAM_TWOSTEP_REQUIRED: '0', // test members have no authenticator: the mandatory default (and the set-up gate it arms, lib/ready.js) is switched on by the tests that cover it
  MAM_MAIL_IP_HOUR: '10000', MAM_MAIL_TO_HOUR: '10000', // mail caps out of the way; test/lib/mail-caps.test.js sets its own
  // The suite was written for a site with many members: sign-up open, the first account no admin, the default tier `low`. A fresh
  // install's own defaults (sign-up closes after the first account, which is the admin; tier unlimited) are covered by
  // test/lib/fresh-install.test.js, which takes these three away again.
  MAM_SIGNUP_OPEN: '1', MAM_FIRST_ADMIN: '0', MAM_TIER_DEFAULT: 'low',
  MAM_BRAND: 'my AI mind', // the suite's site name (a fresh install's own name, `botjuicer`, is covered by test/lib/fresh-defaults.test.js)
  MAM_ACCOUNT_MAIL: 'smtp', // account mail is set up (no URL: links go to the log as MAIL-LINK, where the tests read them), so no page shows a verify link
});
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

// Speed (2026-12-23). Two idle waits that every file with a fake agent / fake Docker paid, with nothing under test in them:
// 1. global fetch (undici) keeps each connection alive for 4 s after its last answer, and an open client socket keeps the test
//    process alive: a routes file whose tests took 0.7 s exited after 4.2 s. A dispatcher without keep-alive (pipelining 0 = one
//    request per connection) lets the process end with its last test. The class is taken from the dispatcher node installs at
//    the first fetch (undici is not importable by name).
{
  const K = Symbol.for('undici.globalDispatcher.1');
  if (!globalThis[K]) { try { await fetch('data:,'); } catch { /* only here to make node install its dispatcher */ } }
  const Agent = globalThis[K]?.constructor;
  if (Agent) globalThis[K] = new Agent({ pipelining: 0 });
}
// 2. a sandbox start / wake waits up to 8 s for ttyd on <container address>:7681 (lib/clawLive.js waitTtyd): no fake container
//    has one, so every such test sat out the full 8 s. Off here (0 = off, the documented switch); test/lib/clawLive.test.js
//    covers the wait itself with a short bound.
process.env.MAM_TTYD_WAIT_MS = '0';
// 3. the first openDb of a process ran every migration on an empty file, each commit waiting on the disk (WAL, synchronous FULL):
//    260 ms per test file, more when other runs share the disk. The migrated, EMPTY database is built once per set of migrations
//    (by the product's own openDb, so it is exactly what a test would have made), kept beside the temp dirs under a name made of the
//    migrations' hash, and copied to MAM_DB here: openDb then finds nothing to apply. A new or changed migration = a new hash = a
//    new file. Any failure (the file was swept away, a race) is harmless: the copy is skipped and openDb migrates as before.
try {
  const MIG = new URL('../server/db/migrations/', import.meta.url), h = createHash('sha1');
  for (const f of readdirSync(MIG).sort()) h.update(f).update(readFileSync(new URL(f, MIG)));
  const tpl = join(tmpdir(), `mam-dbtpl-${h.digest('hex').slice(0, 16)}.sqlite`);
  if (!existsSync(tpl)) {
    const db = await import(new URL('../server/lib/db.js', import.meta.url).href), tmp = join(dir, 'tpl.sqlite');
    db.openDb(tmp); db.closeDb(); // closing the only connection folds the WAL back into the one file
    renameSync(tmp, tpl); // atomic: another process sees no file or a whole one
  }
  mkdirSync(join(dir, 'data'), { recursive: true });
  copyFileSync(tpl, process.env.MAM_DB);
} catch { /* no template: the first openDb migrates */ }

// Dynamic import of a server module by path under server/ ("lib/db.js"); `?tag` gives a fresh module instance.
export const load = (p) => import(new URL(`../server/${p}`, import.meta.url).href);

// Open (or reopen) the temp database; all tables emptied so each test starts clean.
export async function freshDb(name = 'mam.sqlite') {
  const db = await load('lib/db.js');
  db.closeDb();
  db.openDb(join(dir, 'data', name));
  // A throwaway database needs no fsync: with the default, the ten DELETEs and every later insert each waited on the disk
  // (25 ms per freshDb, run before almost every one of ~850 tests).
  db.run('PRAGMA synchronous = OFF');
  db.run('BEGIN');
  for (const t of ['users', 'sessions', 'tokens', 'posts', 'throttle', 'user_kv', 'post_kv', 'links', 'revisions', 'site_kv']) db.run(`DELETE FROM ${t}`);
  db.run('COMMIT');
  return db;
}

let n = 0;
// Insert a verified member directly (pass_hash is a dummy unless given); returns the row.
export async function addUser(o = {}) {
  const db = await load('lib/db.js');
  n++;
  // ids are unique per process (never reused across freshDb), so module-level per-uid caches cannot leak between tests
  const { id } = db.run(`INSERT INTO users (id, login, email, pass_hash, display_name, role, verified_at, created_at)
    VALUES (:id, :login, :email, :ph, :name, :role, :v, 1)`, {
    id: n, login: o.login ?? `user${n}`, email: o.email ?? `user${n}@example.test`, ph: o.pass_hash ?? 'x',
    name: o.display_name ?? `User ${n}`, role: o.role ?? 'member', v: o.verified === false ? null : 1,
  });
  return db.get('SELECT * FROM users WHERE id = :id', { id });
}

// A fake Fastify reply that records cookies (for session.js unit tests).
export function fakeReply() {
  const r = { cookies: [], cleared: [] };
  r.setCookie = (name, value, opts) => { r.cookies.push({ name, value, opts }); return r; };
  r.clearCookie = (name, opts) => { r.cleared.push({ name, opts }); return r; };
  return r;
}

// Replace globalThis.fetch (via node:test mock) with a router: handler({url: URL, method, headers, body}) -> [status, json] | Error.
// Returns the mock (calls recorded). Call mock.restoreAll() in the test's afterEach.
export function mockFetch(mock, handler) {
  return mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = new URL(String(input));
    const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    let body = init.body;
    if (body instanceof URLSearchParams) body = Object.fromEntries(body);
    else if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* keep text */ } }
    const r = await handler({ url, method: init.method || 'GET', headers, body });
    if (r instanceof Error) throw r;
    const [status, json] = r;
    return new Response(json === undefined ? null : JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
  });
}

// A fake mam-chatd for exec.js: ONE shared node:http server (started at import) answering POST /exec; fakeAgent(...).install()
// points MAM_CHATD_URL/MAM_CHATD_SECRET at it, resetAgent() (afterEach) un-points them (exec then fails: unreachable).
// routes: [{ match: <substring of the script>, lines: [stdout lines], code, sh: <extra shell run first>, raw: <non-JSON body> }];
// the first matching route answers, else {code 0, out []}. status: force an HTTP status (JSON {error}); sleep: ms to delay;
// timedOut: answer timed_out:true. The calls the agent saw are in .calls ({script, timeout_s, auth}).
// POST /ops (mam-ops): recorded in .opsCalls ({op, args, timeout_s, auth}) and answered with the object mam-ops would print, wrapped as
// the agent does ({ok, code 0, stdout: JSON+"\n", timed_out:false}). ops: a function (op, args) -> reply or a per-op map (default {ok:true});
// opsStatus: force an HTTP status on /ops (404 = an old agent without /ops); opsRaw: the stdout text instead of JSON; opsUnsupported:
// mam-ops answering {unsupported:true}.
// opsSkew: N makes the first N /ops calls a 404 (an agent still on the old version). .set({...}) changes any of these mid-test.
import { createServer } from 'node:http';
import { execSync } from 'node:child_process';
export const FAKE_SECRET = 'fake-agent-secret';
let cur = null;
const agentSrv = createServer((req, res) => {
  let body = ''; req.on('data', (d) => { body += d; });
  req.on('end', async () => {
    const send = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    const a = cur; const j = JSON.parse(body || '{}');
    if (a && req.method === 'POST' && req.url === '/ops') {
      a.opsCalls.push({ op: j.op, args: j.args, timeout_s: j.timeout_s, auth: req.headers.authorization });
      if (req.headers.authorization !== 'Bearer ' + FAKE_SECRET) return send(401, { error: 'unauthorized' });
      if (a.opsSleep) await new Promise((r) => setTimeout(r, a.opsSleep));
      if (a.opsSkew > 0) { a.opsSkew--; return send(404, { error: 'not found' }); }
      if (a.opsStatus) return send(a.opsStatus, { error: 'forced ' + a.opsStatus });
      if (a.timedOut) return send(200, { ok: true, code: -1, stdout: '', timed_out: true });
      const reply = a.opsUnsupported ? { ok: false, unsupported: true, error: 'unsupported op' }
        : typeof a.ops === 'function' ? await a.ops(j.op, j.args || {}) : (a.ops?.[j.op] ?? a.ops?.['*'] ?? { ok: true });
      return send(200, { ok: true, code: 0, stdout: a.opsRaw !== undefined ? a.opsRaw : JSON.stringify(reply) + '\n', timed_out: false });
    }
    if (!a || req.method !== 'POST' || req.url !== '/exec') return send(404, { error: 'not found' });
    a.calls.push({ script: j.script, timeout_s: j.timeout_s, auth: req.headers.authorization, ...(j.stdin !== undefined ? { stdin: j.stdin } : {}) });
    if (req.headers.authorization !== 'Bearer ' + FAKE_SECRET) return send(401, { error: 'unauthorized' });
    if (a.sleep) await new Promise((r) => setTimeout(r, a.sleep));
    if (a.status) return send(a.status, { error: 'forced ' + a.status });
    if (a.timedOut) return send(200, { ok: true, code: -1, out: [], timed_out: true });
    const r = a.routes.find((x) => String(j.script).includes(x.match));
    if (r?.raw !== undefined) { res.writeHead(200); return res.end(r.raw); }
    if (r?.sh) { try { execSync(r.sh, { stdio: 'ignore' }); } catch { /* ignore */ } }
    send(200, { ok: true, code: r?.code ?? 0, out: r?.lines || [], timed_out: false });
  });
});
await new Promise((r) => agentSrv.listen(0, '127.0.0.1', r));
agentSrv.unref();
export function fakeAgent({ routes = [], status = 0, sleep = 0, timedOut = false, ops, opsStatus = 0, opsRaw, opsUnsupported = false, opsSkew = 0, opsSleep = 0 } = {}) {
  const a = { routes, status, sleep, timedOut, calls: [], opsCalls: [], ops, opsStatus, opsRaw, opsUnsupported, opsSkew, opsSleep };
  return { ...a, calls: a.calls, opsCalls: a.opsCalls, set(o) { Object.assign(a, o); return this; }, install() {
    cur = a;
    Object.assign(process.env, { MAM_CHATD_URL: `http://127.0.0.1:${agentSrv.address().port}`, MAM_CHATD_SECRET: FAKE_SECRET });
    return this;
  } };
}
export function resetAgent() { cur = null; delete process.env.MAM_CHATD_URL; delete process.env.MAM_CHATD_SECRET; }

// ---- route-level helpers (Fastify inject) ----
// A built app (no listen) over the open temp DB. Call freshDb() first.
export async function makeApp() {
  const { buildApp } = await load('index.js');
  const app = await buildApp();
  await app.ready();
  return app;
}

// A logged-in session for a user row: { cookie, csrf, id, user }.
export async function sessionFor(user) {
  const S = await load('lib/session.js');
  const s = S.createSession(fakeReply(), user ? user.id : null);
  return { cookie: `${S.COOKIE}=${s.id}`, csrf: s.csrf, id: s.id, user };
}

// A request function for one identity: c(method, url, body?, {headers, nonce}) -> { status, headers, body (parsed JSON or text), text }.
// who = a sessionFor() result, or null for anonymous. Writes carry the matching X-WP-Nonce unless opts.nonce is given ('' = none).
export function client(app, who = null) {
  return async (method, url, body, opts = {}) => {
    const headers = { ...(who ? { cookie: who.cookie } : {}), ...(opts.headers || {}) };
    if (who && method !== 'GET' && method !== 'HEAD' && opts.nonce !== '') headers['x-wp-nonce'] = opts.nonce ?? who.csrf;
    let payload;
    if (body !== undefined && opts.form) { payload = new URLSearchParams(body).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
    else if (body !== undefined) { payload = typeof body === 'string' ? body : JSON.stringify(body); headers['content-type'] ??= 'application/json'; }
    const res = await app.inject({ method, url, headers, payload, remoteAddress: opts.ip });
    const text = res.body;
    let parsed = text;
    if ((res.headers['content-type'] || '').includes('json')) { try { parsed = JSON.parse(text); } catch { /* keep text */ } }
    return { status: res.statusCode, headers: res.headers, body: parsed, text, raw: res.rawPayload };
  };
}

// A cookie-jar "browser" for the HTML login flow: b(method, url, form?) -> { status, location, text, cookies }.
// `form` is sent urlencoded. b.jar() exposes the mam_sess value; b.token(html) pulls the form's mam_auth value.
export function browser(app, ip = '10.0.0.1') {
  let sess = '';
  const other = {}; // every cookie but the session (mam_pending ...): name -> value
  const b = async (method, url, form, headers = {}) => {
    const h = { ...headers, cookie: [...(sess ? [`mam_sess=${sess}`] : []), ...Object.entries(other).map(([k, v]) => `${k}=${v}`)].join('; ') };
    if (!h.cookie) delete h.cookie;
    let payload;
    if (form !== undefined) { payload = new URLSearchParams(form).toString(); h['content-type'] = 'application/x-www-form-urlencoded'; }
    const res = await app.inject({ method, url, headers: h, payload, remoteAddress: ip });
    for (const c of res.cookies) {
      const gone = !c.value || c.maxAge === 0 || c.expires?.getTime?.() === 0;
      if (c.name === 'mam_sess') sess = gone ? '' : c.value;
      else if (gone) delete other[c.name]; else other[c.name] = c.value;
    }
    return { status: res.statusCode, location: res.headers.location, text: res.body, cookies: res.cookies, headers: res.headers };
  };
  b.jar = () => sess;
  b.cookie = (name) => other[name] || '';
  b.setCookie = (name, value) => { other[name] = value; };
  b.token = (html) => /name="mam_auth" value="([^"]+)"/.exec(html)?.[1];
  return b;
}

// Which optional in-tree modules the server loads from here on (MAM_MODULES: 'all', 'none', or the names; server/lib/modules.js).
// Forgets what was loaded and registered, so the next hook call loads again. Returns the undo.
export async function withModules(list) {
  const M = await load('lib/modules.js'), was = process.env.MAM_MODULES;
  process.env.MAM_MODULES = Array.isArray(list) ? (list.join(',') || 'none') : String(list);
  M._resetModules();
  return () => { if (was === undefined) delete process.env.MAM_MODULES; else process.env.MAM_MODULES = was; M._resetModules(); };
}
