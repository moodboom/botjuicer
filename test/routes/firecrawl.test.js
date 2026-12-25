// The member's own Firecrawl key (docs/design/tooling.md): routes/firecrawl.js hands the key to the sandbox's mam-firecrawl (faked by the stub
// agent's exec routes) and stores nothing.
import { fakeAgent, resetAgent, addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeDocker } from '../docker-fake.js';
const db = await freshDb();
let app, m, cm, anon, ag;
const fd = await startFakeDocker();
before(async () => { app = await makeApp(); m = await addUser(); cm = client(app, await sessionFor(m)); anon = client(app, null); });
after(async () => { await app.close(); await fd.close(); });
const base = '/api/bp/v1', KEY = 'fc-0123456789abcdef0123456789abcdef';
const agent = (routes) => { ag = fakeAgent({ routes }).install(); };
beforeEach(async () => {
  fd.reset(); (await import('../../server/lib/runtime/index.js')).resetCache(); process.env.MAM_RUNTIME = 'docker';
  fd.seed(`mam-sandbox-u${m.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(m.id) }, ip: '127.0.0.1' });
});
afterEach(() => { resetAgent(); });
const scripts = () => ag.calls.map((c) => c.script);
const decoded = (script) => Buffer.from(script.match(/printf %s '([A-Za-z0-9+/=]+)'/)[1], 'base64').toString();

test('firecrawl/account: needs a session; GET reports the tool\'s status without any secret; a tool that does not answer is 503', async () => {
  assert.equal((await anon('GET', `${base}/firecrawl/account`)).status, 401);
  agent([{ match: 'mam-firecrawl status', lines: [JSON.stringify({ ok: true, configured: true, hint: 'fc-…cdef', credits: 42, key: 'leak' })] }]);
  const r = await cm('GET', `${base}/firecrawl/account`);
  assert.deepEqual([r.status, r.body], [200, { ok: true, configured: true, mode: '', pending: false, hint: 'fc-…cdef', credits: 42 }]);
  assert.ok(!r.text.includes('leak'));
  agent([{ match: 'mam-firecrawl status', lines: [JSON.stringify({ ok: true, configured: false })], code: 3 }]);
  assert.deepEqual((await cm('GET', `${base}/firecrawl/account`)).body, { ok: true, configured: false, mode: '', pending: false, hint: '', credits: null });
  agent([{ match: 'mam-firecrawl status', lines: ['sh: mam-firecrawl: not found'], code: 127 }]);
  const gone = await cm('GET', `${base}/firecrawl/account`);
  assert.deepEqual([gone.status, gone.body.code], [503, 'bp_firecrawl_unavailable']);
});

test('POST firecrawl/account: validates, hands the JSON to `mam-firecrawl setup --json-stdin`, answers without the key; a refusal is 422 with the reason', async () => {
  agent([{ match: 'setup --json-stdin', lines: [JSON.stringify({ ok: true, configured: true, hint: 'fc-…cdef', credits: 7, warning: 'the search tools could not be installed yet' })] }]);
  for (const b of [{}, { key: '' }, { key: 5 }, { key: 'fc- has space' }, { key: 'fc-' + 'x'.repeat(300) }]) assert.equal((await cm('POST', `${base}/firecrawl/account`, b)).status, 400);
  assert.equal(ag.calls.length, 0);
  assert.equal((await cm('POST', `${base}/firecrawl/account`, { key: KEY }, { nonce: '' })).status, 403);
  const r = await cm('POST', `${base}/firecrawl/account`, { key: ` ${KEY} ` });
  assert.deepEqual([r.status, r.body], [200, { ok: true, configured: true, mode: '', pending: false, hint: 'fc-…cdef', credits: 7, warning: 'the search tools could not be installed yet' }]);
  assert.ok(!r.text.includes(KEY));
  const s = scripts().find((x) => x.includes('setup --json-stdin'));
  assert.ok(!s.includes(KEY), 'the key is not in the script in clear');
  assert.deepEqual(JSON.parse(decoded(s)), { key: KEY });
  agent([{ match: 'setup --json-stdin', lines: [JSON.stringify({ ok: false, error: 'Unauthorized: Invalid token' })], code: 1 }]);
  const bad = await cm('POST', `${base}/firecrawl/account`, { key: KEY });
  assert.deepEqual([bad.status, bad.body.code], [422, 'bp_firecrawl_refused']);
  assert.match(bad.body.message, /Invalid token/);
  assert.equal(db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%firecrawl%'").length, 0);
});

test('POST firecrawl/forget: runs the tool and says not configured', async () => {
  agent([{ match: 'mam-firecrawl forget', lines: [] }]);
  assert.equal((await anon('POST', `${base}/firecrawl/forget`, {})).status, 401);
  const r = await cm('POST', `${base}/firecrawl/forget`, {});
  assert.deepEqual([r.status, r.body], [200, { ok: true, configured: false, mode: '', pending: false, hint: '', credits: null }]);
  assert.ok(scripts().some((x) => x.includes('mam-firecrawl forget')));
});

const REDIR = 'http://localhost:45678/callback?code=SECRETCODE123&state=SECRETSTATE';
const AUTH = 'https://www.firecrawl.dev/api/oauth/authorize?client_id=abc&state=SECRETSTATE';

test('firecrawl status: the account mode and a pending sign-in are shaped', async () => {
  agent([{ match: 'mam-firecrawl status', lines: [JSON.stringify({ ok: true, configured: true, mode: 'account', hint: '', credits: null })] }]);
  assert.deepEqual((await cm('GET', `${base}/firecrawl/account`)).body, { ok: true, configured: true, mode: 'account', pending: false, hint: '', credits: null });
  agent([{ match: 'mam-firecrawl status', lines: [JSON.stringify({ ok: true, configured: false, pending: true })], code: 3 }]);
  assert.deepEqual((await cm('GET', `${base}/firecrawl/account`)).body, { ok: true, configured: false, mode: '', pending: true, hint: '', credits: null });
});

test('firecrawl/login/start: session + CSRF; answers the authorize URL; a refusal is 422; an unanswering tool is 503; nothing is stored', async () => {
  agent([{ match: 'login-start', lines: [JSON.stringify({ ok: true, url: AUTH })] }]);
  assert.equal((await anon('POST', `${base}/firecrawl/login/start`, {})).status, 401);
  assert.equal((await cm('POST', `${base}/firecrawl/login/start`, {}, { nonce: '' })).status, 403);
  assert.equal(ag.calls.length, 0);
  const r = await cm('POST', `${base}/firecrawl/login/start`, {});
  assert.deepEqual([r.status, r.body], [200, { ok: true, url: AUTH }]);
  assert.ok(scripts().some((x) => x.includes('mam-firecrawl login-start --json')));
  agent([{ match: 'login-start', lines: [JSON.stringify({ ok: true, configured: true, mode: 'key' })] }]);
  assert.deepEqual((await cm('POST', `${base}/firecrawl/login/start`, {})).body, { ok: true, configured: true, mode: 'key' });
  agent([{ match: 'login-start', lines: [JSON.stringify({ ok: true, url: 'javascript:alert(1)' })] }]);
  assert.equal((await cm('POST', `${base}/firecrawl/login/start`, {})).status, 422);
  agent([{ match: 'login-start', lines: [JSON.stringify({ ok: false, error: 'The sign-in page did not show up.' })], code: 1 }]);
  const bad = await cm('POST', `${base}/firecrawl/login/start`, {});
  assert.deepEqual([bad.status, bad.body.code, bad.body.message], [422, 'bp_firecrawl_refused', 'The sign-in page did not show up.']);
  agent([{ match: 'login-start', lines: ['sh: mam-firecrawl: not found'], code: 127 }]);
  assert.equal((await cm('POST', `${base}/firecrawl/login/start`, {})).status, 503);
  assert.equal(db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%firecrawl%'").length, 0);
});

test('firecrawl/login/finish: validates, hands the address over base64 (never in the script in clear), answers connected without echoing it', async () => {
  agent([{ match: 'login-finish --json-stdin', lines: [JSON.stringify({ ok: true, configured: true, mode: 'account' })] }]);
  assert.equal((await anon('POST', `${base}/firecrawl/login/finish`, { redirect: REDIR })).status, 401);
  assert.equal((await cm('POST', `${base}/firecrawl/login/finish`, { redirect: REDIR }, { nonce: '' })).status, 403);
  for (const b of [{}, { redirect: '' }, { redirect: 7 }, { redirect: 'http://localhost:1/callback?code=a b' }, { redirect: 'http://localhost:1/callback?code=' + 'a'.repeat(4000) }]) {
    assert.equal((await cm('POST', `${base}/firecrawl/login/finish`, b)).status, 400);
  }
  assert.equal(ag.calls.length, 0);
  const r = await cm('POST', `${base}/firecrawl/login/finish`, { redirect: ` ${REDIR} ` });
  assert.deepEqual([r.status, r.body], [200, { ok: true, configured: true, mode: 'account', pending: false, hint: '', credits: null }]);
  assert.ok(!r.text.includes('SECRETCODE123'));
  const s = scripts().find((x) => x.includes('login-finish'));
  assert.ok(!s.includes('SECRETCODE123') && !s.includes(REDIR));
  assert.deepEqual(JSON.parse(decoded(s)), { redirect: REDIR });
  agent([{ match: 'login-finish', lines: [JSON.stringify({ ok: false, error: 'The sign-in window expired. Start again.' })], code: 1 }]);
  const bad = await cm('POST', `${base}/firecrawl/login/finish`, { redirect: REDIR });
  assert.deepEqual([bad.status, bad.body.code, bad.body.message], [422, 'bp_firecrawl_refused', 'The sign-in window expired. Start again.']);
  assert.ok(!bad.text.includes('SECRETCODE123'));
});

test('firecrawl/login/cancel: runs the tool', async () => {
  agent([{ match: 'login-cancel', lines: [] }]);
  assert.equal((await anon('POST', `${base}/firecrawl/login/cancel`, {})).status, 401);
  const r = await cm('POST', `${base}/firecrawl/login/cancel`, {});
  assert.deepEqual([r.status, r.body], [200, { ok: true, cancelled: true }]);
  assert.ok(scripts().some((x) => x.includes('mam-firecrawl login-cancel')));
});
