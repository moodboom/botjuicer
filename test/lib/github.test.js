import { addUser, freshDb, mockFetch } from '../helpers.js';
import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
Object.assign(process.env, { MAM_GITHUB_CLIENT_ID: 'cid', MAM_GITHUB_CLIENT_SECRET: 'csecret', MAM_GITHUB_API: 'http://gh.test', MAM_GITHUB_OAUTH: 'http://oauth.test' });
const db = await freshDb();
const G = await import('../../server/lib/github.js');
const { seal } = await import('../../server/lib/seal.js');
let u, calls;
const connect = (uid, login = 'octoalice') => {
  db.setUserKv(uid, 'github_token', seal('gho_tok'));
  db.setUserKv(uid, 'github', { login, id: 1, avatar_url: '', scopes: 'repo', connected_at: 1 });
};
const repo = (id, owner, name, extra = {}) => ({ id, name, full_name: `${owner}/${name}`, owner: { login: owner, id: owner === 'octoalice' ? 1001 : 2002 }, html_url: `https://github.com/${owner}/${name}`, ssh_url: 'ssh', clone_url: 'https', description: null, archived: false, pushed_at: 'p', ...extra });
beforeEach(async () => { await freshDb(); u = await addUser(); G.dropRepoCache(u.id); calls = []; });
afterEach(() => mock.restoreAll());
const route = (table) => mockFetch(mock, (r) => { calls.push(r); const f = table[`${r.method} ${r.url.pathname}`]; return f ? (typeof f === 'function' ? f(r) : f) : [404, { message: 'Not Found' }]; });

test('githubConfigured is true with both halves; callbackUrl hangs off the base URL', () => {
  assert.equal(G.githubConfigured(), true);
  assert.equal(G.callbackUrl(), 'http://localhost:3000/app/github/callback');
});

test('githubConnectUrl: authorize URL with client id, redirect, scope and a state remembered for 10 minutes', () => {
  const url = new URL(G.githubConnectUrl(u.id));
  assert.equal(url.origin + url.pathname, 'http://oauth.test/login/oauth/authorize');
  assert.equal(url.searchParams.get('client_id'), 'cid');
  assert.equal(url.searchParams.get('redirect_uri'), G.callbackUrl());
  assert.equal(url.searchParams.get('scope'), 'repo read:user');
  const st = db.getUserKv(u.id, 'github_state');
  assert.equal(url.searchParams.get('state'), st.state);
  assert.match(st.state, /^[0-9a-f]{32}$/);
  assert.ok(st.exp > Date.now() + 9 * 60_000 && st.exp <= Date.now() + 10 * 60_000);
  assert.notEqual(new URL(G.githubConnectUrl(u.id)).searchParams.get('state'), st.state);
});

const oauthRoutes = (over = {}) => route({
  'POST /login/oauth/access_token': (r) => (r.body.code === 'goodcode' ? [200, { access_token: 'gho_tok', scope: 'repo,read:user' }] : [200, { error: 'bad_verification_code' }]),
  'GET /user': (r) => (r.headers.authorization === 'Bearer gho_tok' ? [200, { login: 'octoalice', id: 1001, avatar_url: 'av' }] : [401, { message: 'Bad credentials' }]),
  ...over,
});
const startState = () => new URL(G.githubConnectUrl(u.id)).searchParams.get('state');

test('githubFinish: good code connects, stores the token sealed and the profile', async () => {
  oauthRoutes();
  const state = startState();
  assert.equal(await G.githubFinish(u.id, { code: 'goodcode', state }), 'connected');
  assert.equal(G.githubToken(u.id), 'gho_tok');
  assert.notEqual(db.getUserKv(u.id, 'github_token'), 'gho_tok');
  const meta = G.githubMeta(u.id);
  assert.deepEqual([meta.login, meta.id, meta.avatar_url, meta.scopes], ['octoalice', 1001, 'av', 'repo,read:user']);
  assert.deepEqual(G.githubBoot(u.id), { configured: true, connected: true, login: 'octoalice' });
  const ex = calls.find((c) => c.url.pathname.endsWith('access_token'));
  assert.deepEqual(ex.body, { client_id: 'cid', client_secret: 'csecret', code: 'goodcode', redirect_uri: G.callbackUrl() });
  assert.equal(db.getUserKv(u.id, 'github_state'), null);
});

test('githubFinish: wrong, missing and expired state are error:state, and the state is consumed', async () => {
  oauthRoutes();
  startState();
  assert.equal(await G.githubFinish(u.id, { code: 'goodcode', state: 'wrong' }), 'error:state');
  assert.equal(db.getUserKv(u.id, 'github_state'), null);
  assert.equal(await G.githubFinish(u.id, { code: 'goodcode' }), 'error:state');
  const s2 = startState();
  db.setUserKv(u.id, 'github_state', { state: s2, exp: Date.now() - 1 });
  assert.equal(await G.githubFinish(u.id, { code: 'goodcode', state: s2 }), 'error:state');
  assert.equal(calls.length, 0, 'no network before the state checks out');
});

test('githubFinish: a replayed callback (state already used) is error:state', async () => {
  oauthRoutes();
  const state = startState();
  assert.equal(await G.githubFinish(u.id, { code: 'goodcode', state }), 'connected');
  assert.equal(await G.githubFinish(u.id, { code: 'goodcode', state }), 'error:state');
});

test('githubFinish: state of another member does not work for this one', async () => {
  oauthRoutes();
  const other = await addUser();
  const state = new URL(G.githubConnectUrl(other.id)).searchParams.get('state');
  assert.equal(await G.githubFinish(u.id, { code: 'goodcode', state }), 'error:state');
});

test('githubFinish: user denied -> error:denied (before any state use); no code -> error:code', async () => {
  oauthRoutes();
  assert.equal(await G.githubFinish(u.id, { error: 'access_denied' }), 'error:denied');
  assert.equal(await G.githubFinish(u.id, { state: startState() }), 'error:code');
});

test('githubFinish: GitHub rejecting the code, or the exchange failing, is error:exchange and stores nothing', async () => {
  oauthRoutes();
  assert.equal(await G.githubFinish(u.id, { code: 'badcode', state: startState() }), 'error:exchange');
  assert.equal(G.githubToken(u.id), '');
  mock.restoreAll();
  mockFetch(mock, () => new Error('network down'));
  assert.equal(await G.githubFinish(u.id, { code: 'goodcode', state: startState() }), 'error:exchange');
});

test('githubFinish: a token that cannot identify the user is forgotten (error:whoami)', async () => {
  oauthRoutes({ 'GET /user': [200, {}] });
  assert.equal(await G.githubFinish(u.id, { code: 'goodcode', state: startState() }), 'error:whoami');
  assert.equal(G.githubToken(u.id), '');
  assert.deepEqual(G.githubMeta(u.id), {});
});

test('githubBoot of a member who never connected', () => {
  assert.deepEqual(G.githubBoot(u.id), { configured: true, connected: false, login: '' });
});

test('ghApi: not connected is 403 bp_gh_not_connected', () => {
  assert.throws(() => G.ghApi(u.id, 'GET', '/user'), (e) => e.statusCode === 403 && e.code === 'bp_gh_not_connected');
});

test('ghApi sends the Bearer token, API version, UA and query string; returns the JSON', async () => {
  connect(u.id);
  route({ 'GET /thing': [200, { a: 1 }] });
  assert.deepEqual(await G.ghApi(u.id, 'GET', '/thing', null, { x: 'y z' }), { a: 1 });
  const c = calls[0];
  assert.equal(c.url.searchParams.get('x'), 'y z');
  assert.equal(c.headers.authorization, 'Bearer gho_tok');
  assert.equal(c.headers['x-github-api-version'], '2022-11-28');
  assert.equal(c.headers['user-agent'], 'my-ai-mind');
});

test('ghApi POST sends a JSON body with a content type', async () => {
  connect(u.id);
  route({ 'POST /x': [201, { ok: 1 }] });
  await G.ghApi(u.id, 'POST', 'x', { n: 1 });
  assert.deepEqual(calls[0].body, { n: 1 });
  assert.equal(calls[0].headers['content-type'], 'application/json');
});

test('ghApi 401: the expired token is forgotten and a 422 bp_gh_auth is raised (never 401)', async () => {
  connect(u.id);
  route({ 'GET /user': [401, { message: 'Bad credentials' }] });
  await assert.rejects(G.ghApi(u.id, 'GET', '/user'), (e) => e.statusCode === 422 && e.code === 'bp_gh_auth');
  assert.equal(G.githubToken(u.id), '');
  assert.deepEqual(G.githubMeta(u.id), {});
});

test('ghApi maps 404 -> 404, other 4xx/5xx -> 502 with GitHub\'s message, unreachable -> 502 bp_gh_unreachable', async () => {
  connect(u.id);
  route({ 'GET /a': [404, { message: 'Not Found' }], 'GET /b': [500, { message: 'oops' }], 'GET /c': [403, null], 'GET /d': [200, 'str'] });
  await assert.rejects(G.ghApi(u.id, 'GET', '/a'), (e) => e.statusCode === 404 && e.code === 'bp_gh_status' && /Not Found/.test(e.message));
  await assert.rejects(G.ghApi(u.id, 'GET', '/b'), (e) => e.statusCode === 502 && /oops/.test(e.message));
  await assert.rejects(G.ghApi(u.id, 'GET', '/c'), (e) => e.statusCode === 502 && /HTTP 403/.test(e.message));
  assert.deepEqual(await G.ghApi(u.id, 'GET', '/d'), []); // a non-object body degrades to []
  mock.restoreAll();
  mockFetch(mock, () => new Error('ECONNREFUSED'));
  await assert.rejects(G.ghApi(u.id, 'GET', '/x'), (e) => e.statusCode === 502 && e.code === 'bp_gh_unreachable' && /ECONNREFUSED/.test(e.message));
});

test('ghPaged follows pages of 100 and stops on a short page', async () => {
  connect(u.id);
  route({ 'GET /list': (r) => [200, Array.from({ length: r.url.searchParams.get('page') === '1' ? 100 : 20 }, (_, i) => ({ i }))] });
  const rows = await G.ghPaged(u.id, '/list', { k: 'v' });
  assert.equal(rows.length, 120);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url.searchParams.get('per_page'), '100');
  assert.equal(calls[0].url.searchParams.get('k'), 'v');
});

test('ghPaged never goes beyond 5 pages', async () => {
  connect(u.id);
  route({ 'GET /list': () => [200, Array.from({ length: 100 }, (_, i) => ({ i }))] });
  assert.equal((await G.ghPaged(u.id, '/list')).length, 500);
  assert.equal(calls.length, 5);
});

test('githubRepos: shape, own repos get the bare name, others owner/repo, empty description ""', async () => {
  connect(u.id);
  route({ 'GET /user/repos': [200, [repo(11, 'octoalice', 'notes'), repo(12, 'acme', 'tools', { archived: true })]] });
  const list = await G.githubRepos(u.id);
  assert.deepEqual(list.map((r) => [r.id, r.path, r.full_name, r.owner, r.owner_id, r.archived, r.board_url, r.description]), [
    [11, 'notes', 'octoalice/notes', 'octoalice', 1001, false, 'https://github.com/octoalice/notes/issues', ''],
    [12, 'acme/tools', 'acme/tools', 'acme', 2002, true, 'https://github.com/acme/tools/issues', ''],
  ]);
  assert.equal(calls[0].url.searchParams.get('affiliation'), 'owner,collaborator,organization_member');
});

test('githubRepos caches for 5 minutes per member; fresh bypasses; dropRepoCache clears; cachedRepos peeks', async () => {
  connect(u.id);
  route({ 'GET /user/repos': [200, [repo(11, 'octoalice', 'notes')]] });
  assert.equal(G.cachedRepos(u.id), null);
  await G.githubRepos(u.id);
  await G.githubRepos(u.id);
  assert.equal(calls.length, 1);
  assert.equal(G.cachedRepos(u.id).length, 1);
  await G.githubRepos(u.id, true);
  assert.equal(calls.length, 2);
  G.dropRepoCache(u.id);
  assert.equal(G.cachedRepos(u.id), null);
  await G.githubRepos(u.id);
  assert.equal(calls.length, 3);
});

test('githubRepo: from the cached list, else a direct /repositories/<id> lookup', async () => {
  connect(u.id);
  route({ 'GET /user/repos': [200, [repo(11, 'octoalice', 'notes')]], 'GET /repositories/99': [200, repo(99, 'acme', 'direct')], 'GET /repositories/5': [404, { message: 'Not Found' }] });
  assert.equal((await G.githubRepo(u.id, '11')).path, 'notes');
  assert.equal((await G.githubRepo(u.id, 99)).full_name, 'acme/direct');
  await assert.rejects(G.githubRepo(u.id, 5), (e) => e.statusCode === 404);
});

test('githubRepo falls through to the direct lookup when listing fails', async () => {
  connect(u.id);
  route({ 'GET /user/repos': [500, { message: 'x' }], 'GET /repositories/7': [200, repo(7, 'octoalice', 'seven')] });
  assert.equal((await G.githubRepo(u.id, 7)).name, 'seven');
});

test('githubIssues: open issues only as {iid,title,state,web_url,labels,updated_at}, pull requests dropped', async () => {
  connect(u.id);
  route({
    'GET /user/repos': [200, [repo(11, 'octoalice', 'notes')]],
    'GET /repos/octoalice/notes/issues': [200, [
      { number: 7, title: 'Bug', state: 'open', html_url: 'u7', labels: [{ name: 'bug' }, 'plain'], updated_at: 't' },
      { number: 8, title: 'PR', state: 'open', html_url: 'u8', labels: [], pull_request: {} },
      { number: 9, title: 'Bare', state: 'open', html_url: 'u9' },
    ]],
  });
  const issues = await G.githubIssues(u.id, 11);
  assert.deepEqual(issues, [
    { iid: 7, title: 'Bug', state: 'open', web_url: 'u7', labels: ['bug', 'plain'], updated_at: 't' },
    { iid: 9, title: 'Bare', state: 'open', web_url: 'u9', labels: [], updated_at: '' },
  ]);
  const q = calls.find((c) => c.url.pathname.endsWith('/issues')).url.searchParams;
  assert.deepEqual([q.get('state'), q.get('per_page'), q.get('sort')], ['open', '50', 'updated']);
});

test('githubDisconnect revokes the grant at GitHub with Basic auth, then forgets everything', async () => {
  connect(u.id);
  route({ 'DELETE /applications/cid/grant': [204] });
  G.dropRepoCache(u.id);
  await G.githubDisconnect(u.id);
  const c = calls[0];
  assert.equal(c.headers.authorization, 'Basic ' + Buffer.from('cid:csecret').toString('base64'));
  assert.deepEqual(c.body, { access_token: 'gho_tok' });
  assert.equal(G.githubToken(u.id), '');
  assert.deepEqual(G.githubBoot(u.id).connected, false);
});

test('githubDisconnect still forgets locally when the revoke call fails; a never-connected member makes no call', async () => {
  connect(u.id);
  route({ 'DELETE /applications/cid/grant': [500, { message: 'down' }] });
  await G.githubDisconnect(u.id);
  assert.equal(G.githubToken(u.id), '');
  calls.length = 0;
  await G.githubDisconnect(u.id);
  assert.equal(calls.length, 0);
});

test('githubForget clears token, profile, pending state and the repo cache', async () => {
  connect(u.id);
  db.setUserKv(u.id, 'github_state', { state: 's', exp: 1 });
  route({ 'GET /user/repos': [200, [repo(11, 'octoalice', 'notes')]] });
  await G.githubRepos(u.id);
  G.githubForget(u.id);
  assert.deepEqual([G.githubToken(u.id), G.githubMeta(u.id), db.getUserKv(u.id, 'github_state'), G.cachedRepos(u.id)], ['', {}, null, null]);
});
