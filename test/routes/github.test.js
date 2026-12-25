import { addUser, client, freshDb, makeApp, mockFetch, sessionFor } from '../helpers.js';
import { test, before, after, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
Object.assign(process.env, { MAM_GITHUB_CLIENT_ID: 'cid', MAM_GITHUB_CLIENT_SECRET: 'csecret', MAM_GITHUB_API: 'http://gh.test', MAM_GITHUB_OAUTH: 'http://oauth.test' });
const db = await freshDb();
const G = await import('../../server/lib/github.js');
let app, a, b, ca, cb, anon, calls;
const repo = (id, owner, name, extra = {}) => ({ id, name, full_name: `${owner}/${name}`, owner: { login: owner, id: 1001 }, html_url: `https://github.com/${owner}/${name}`, ssh_url: 's', clone_url: 'c', description: '', archived: false, pushed_at: '', ...extra });
before(async () => { app = await makeApp(); a = await addUser(); b = await addUser(); ca = client(app, await sessionFor(a)); cb = client(app, await sessionFor(b)); anon = client(app, null); });
after(() => app.close());
beforeEach(() => {
  calls = [];
  mockFetch(mock, (r) => {
    calls.push(r);
    const k = `${r.method} ${r.url.pathname}`;
    if (k === 'POST /login/oauth/access_token') return [200, r.body.code === 'good' ? { access_token: 'gho_t', scope: 'repo' } : { error: 'bad_verification_code' }];
    if (r.headers.authorization !== 'Bearer gho_t' && !k.startsWith('DELETE')) return [401, { message: 'Bad credentials' }];
    if (k === 'GET /user') return [200, { login: 'octoalice', id: 1001, avatar_url: 'av' }];
    if (k === 'GET /user/repos') return [200, r.url.searchParams.get('page') === '1' ? [repo(1, 'octoalice', 'live'), repo(2, 'octoalice', 'gone', { archived: true })] : []];
    if (k === 'GET /repos/octoalice/live/issues') return [200, [{ number: 1, title: 'I', state: 'open', html_url: 'u', labels: [], updated_at: '' }]];
    if (k.startsWith('DELETE /applications/')) return [204];
    return [404, { message: 'Not Found' }];
  });
});
afterEach(() => { mock.restoreAll(); G.githubForget(a.id); G.githubForget(b.id); });
const base = '/api/bp/v1/github';
const connectVia = async (c, uid) => {
  const url = new URL((await c('GET', `${base}/connect`)).body.url);
  const cb_ = await c('GET', `/app/github/callback?code=good&state=${url.searchParams.get('state')}`);
  assert.equal(cb_.headers.location, 'http://localhost:3000/app/?github=connected');
  return uid;
};

test('status before connecting: configured, not connected', async () => {
  assert.deepEqual((await ca('GET', `${base}/status`)).body, { configured: true, connected: false, login: '' });
});

test('connect returns an authorize URL with a fresh state each time', async () => {
  const u1 = (await ca('GET', `${base}/connect`)).body.url, u2 = (await ca('GET', `${base}/connect`)).body.url;
  assert.match(u1, /^http:\/\/oauth\.test\/login\/oauth\/authorize\?/);
  assert.notEqual(new URL(u1).searchParams.get('state'), new URL(u2).searchParams.get('state'));
});

test('callback with a good code connects: 302 to /app/?github=connected, no-store; status then shows the login', async () => {
  await connectVia(ca, a.id);
  assert.deepEqual((await ca('GET', `${base}/status`)).body, { configured: true, connected: true, login: 'octoalice' });
  assert.deepEqual((await cb('GET', `${base}/status`)).body.connected, false, 'other tenants unaffected');
});

test('callback result codes: error:state, error:denied, error:code, error:exchange', async () => {
  const loc = async (q) => (await ca('GET', `/app/github/callback?${q}`)).headers.location;
  const state = () => new URL(G.githubConnectUrl(a.id)).searchParams.get('state');
  assert.equal(await loc('code=good&state=wrong'), 'http://localhost:3000/app/?github=error%3Astate');
  assert.equal(await loc('error=access_denied'), 'http://localhost:3000/app/?github=error%3Adenied');
  assert.equal(await loc(`state=${state()}`), 'http://localhost:3000/app/?github=error%3Acode');
  assert.equal(await loc(`code=bad&state=${state()}`), 'http://localhost:3000/app/?github=error%3Aexchange');
  const r = await ca('GET', '/app/github/callback?code=good&state=x');
  assert.equal(r.headers['cache-control'], 'no-store');
});

test('callback without a session bounces through login and back, keeping code and state', async () => {
  const r = await anon('GET', '/app/github/callback?code=abc&state=xyz');
  assert.equal(r.status, 302);
  const to = new URL(r.headers.location);
  assert.equal(to.pathname, '/login/');
  assert.equal(to.searchParams.get('redirect_to'), 'http://localhost:3000/app/github/callback?code=abc&state=xyz');
});

test('callback is per user: B cannot finish A\'s dance with A\'s state', async () => {
  const state = new URL((await ca('GET', `${base}/connect`)).body.url).searchParams.get('state');
  const r = await cb('GET', `/app/github/callback?code=good&state=${state}`);
  assert.match(r.headers.location, /error%3Astate/);
  assert.equal(G.githubToken(b.id), '');
});

test('repos: not connected is 403 bp_gh_not_connected', async () => {
  const r = await ca('GET', `${base}/repos`);
  assert.deepEqual([r.status, r.body.code], [403, 'bp_gh_not_connected']);
});

test('repos: only REGISTERED projects are listed (a GitHub repo is not a project until it is added); cached unless ?fresh=1', async () => {
  await connectVia(ca, a.id);
  const { upsertEntry, deleteEntry } = await import('../../server/lib/registry.js');
  upsertEntry(a.id, 'docs/notes', {});
  const r = await ca('GET', `${base}/repos`);
  assert.deepEqual(r.body.map((x) => [x.path, x.registry]), [['docs/notes', true]]); // octoalice/live and the archived one are not listed
  after(() => deleteEntry(a.id, 'docs/notes'));
  const n = () => calls.filter((c) => c.url.pathname === '/user/repos').length;
  const before_ = n();
  await ca('GET', `${base}/repos`);
  assert.equal(n(), before_);
  await ca('GET', `${base}/repos?fresh=1`);
  assert.equal(n(), before_ + 1);
  await ca('GET', `${base}/repos?fresh=0`);
  assert.equal(n(), before_ + 1);
});

test('issues: the repo\'s open issues; unknown repo id is 404; non-numeric id has no route', async () => {
  await connectVia(ca, a.id);
  const r = await ca('GET', `${base}/repo/1/issues`);
  assert.deepEqual(r.body.map((i) => i.iid), [1]);
  assert.equal((await ca('GET', `${base}/repo/777/issues`)).status, 404);
  assert.equal((await ca('GET', `${base}/repo/abc/issues`)).body.code, 'rest_no_route');
});

test('an expired token mid-session is a 422 bp_gh_auth (never 401) and disconnects the member', async () => {
  await connectVia(ca, a.id);
  mock.restoreAll();
  mockFetch(mock, () => [401, { message: 'Bad credentials' }]);
  const r = await ca('GET', `${base}/repos?fresh=1`);
  assert.deepEqual([r.status, r.body.code], [422, 'bp_gh_auth']);
  assert.equal((await ca('GET', `${base}/status`)).body.connected, false);
});

test('disconnect revokes at GitHub and forgets; it is ok even when never connected', async () => {
  await connectVia(ca, a.id);
  assert.deepEqual((await ca('POST', `${base}/disconnect`, {})).body, { ok: true });
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.pathname === '/applications/cid/grant'));
  assert.equal((await ca('GET', `${base}/status`)).body.connected, false);
  assert.deepEqual((await cb('POST', `${base}/disconnect`, {})).body, { ok: true });
  assert.ok(db);
});

test('github routes need a session (401) and the nonce on POST', async () => {
  assert.equal((await anon('GET', `${base}/status`)).status, 401);
  assert.equal((await ca('POST', `${base}/disconnect`, {}, { nonce: 'bad' })).status, 403);
});
