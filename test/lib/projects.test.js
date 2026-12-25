import { addUser, freshDb, mockFetch } from '../helpers.js';
import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
Object.assign(process.env, { MAM_GITHUB_CLIENT_ID: 'cid', MAM_GITHUB_CLIENT_SECRET: 'csecret', MAM_GITHUB_API: 'http://gh.test', MAM_GITHUB_OAUTH: 'http://oauth.test', MAM_RUNTIME: 'docker' });
const db = await freshDb();
const Pj = await import('../../server/lib/projects.js');
const G = await import('../../server/lib/github.js');
const W = await import('../../server/lib/wikilinks.js');
const { seal } = await import('../../server/lib/seal.js');
let u, calls;
const repo = (id, owner, name, extra = {}) => ({ id, name, full_name: `${owner}/${name}`, owner: { login: owner, id: owner === 'octoalice' ? 1001 : 2002 }, html_url: `https://github.com/${owner}/${name}`, ssh_url: `git@github.com:${owner}/${name}.git`, clone_url: `https://github.com/${owner}/${name}.git`, description: 'd', archived: false, pushed_at: 'p', ...extra });
const REPOS = [repo(11, 'octoalice', 'notes'), repo(12, 'acme', 'tools'), repo(13, 'octoalice', 'old', { archived: true })];
beforeEach(async () => {
  await freshDb(); u = await addUser(); calls = []; G.dropRepoCache(u.id);
  db.setUserKv(u.id, 'github_token', seal('gho_tok'));
  db.setUserKv(u.id, 'github', { login: 'octoalice', id: 1001 });
  delete process.env.MAM_GIT_CLONE_PROTO;
});
afterEach(() => mock.restoreAll());
const gh = (extra = {}) => mockFetch(mock, (r) => {
  calls.push(r);
  const key = `${r.method} ${r.url.pathname}`;
  if (extra[key]) return typeof extra[key] === 'function' ? extra[key](r) : extra[key];
  const table = {
    'GET /user': [200, { login: 'octoalice', id: 1001, html_url: 'https://github.com/octoalice' }],
    'GET /user/orgs': [200, r.url.searchParams.get('page') === '1' ? [{ id: 2002, login: 'acme' }] : []],
    'GET /user/repos': [200, r.url.searchParams.get('page') === '1' ? REPOS : []],
    'POST /user/repos': [201, repo(99, 'octoalice', r.body?.name)],
    'POST /orgs/acme/repos': [201, repo(98, 'acme', r.body?.name)],
  };
  return table[key] || (key.startsWith('PUT /repos/') ? [201, {}] : [404, { message: 'Not Found' }]);
});

test('cleanText strips tags and collapses whitespace; canonicalPath collapses // and trims slashes', () => {
  assert.equal(Pj.cleanText('  <i>a</i>\t b\n'), 'a b');
  assert.equal(Pj.cleanText(null), '');
  assert.equal(Pj.canonicalPath('//a///b/ '), 'a/b');
  assert.equal(Pj.canonicalPath(undefined), '');
});

test('slugify makes GitHub-safe names and falls back to "project"', () => {
  assert.equal(Pj.slugify('  My Cool App!  '), 'my-cool-app');
  assert.equal(Pj.slugify('a_b.c-d'), 'a_b.c-d');
  assert.equal(Pj.slugify('???'), 'project');
  assert.equal(Pj.slugify(null), 'project');
});

test('active host: unset -> "", set on the allowlist persists per user and project, unknown host ignored', async () => {
  const other = await addUser();
  assert.equal(Pj.getHost(u.id, 'p'), '');
  Pj.setHost(u.id, 'p', 'sandbox');
  Pj.setHost(u.id, 'r', 'evil');
  Pj.setHost(u.id, '', 'sandbox');
  assert.deepEqual([Pj.getHost(u.id, 'p'), Pj.getHost(u.id, 'q'), Pj.getHost(u.id, 'r'), Pj.getHost(other.id, 'p')], ['sandbox', '', '', '']);
});

test('getHost tolerates a corrupt stored value', () => {
  db.setUserKv(u.id, 'bp_project_hosts', 'junk');
  assert.equal(Pj.getHost(u.id, 'p'), '');
  db.setUserKv(u.id, 'bp_project_hosts', { p: 5 });
  assert.equal(Pj.getHost(u.id, 'p'), '');
});

test('projectsTree: no registry = no folders/projects; every GitHub repo incl. archived is in github_repos, owners listed, fresh list each call', async () => {
  gh();
  const t = await Pj.projectsTree(u.id);
  assert.deepEqual(t.groups, []);
  assert.deepEqual(t.projects, []);
  assert.deepEqual(t.github_owners, [{ id: 1001, path: 'octoalice' }, { id: 2002, path: 'acme' }]);
  assert.equal(t.github, true);
  assert.deepEqual(t.github_repos.map((p) => [p.id, p.name, p.full_path, p.owner, p.archived]), [
    [11, 'notes', 'octoalice/notes', 'octoalice', false], [12, 'tools', 'acme/tools', 'acme', false], [13, 'old', 'octoalice/old', 'octoalice', true],
  ]);
  const n = calls.filter((c) => c.url.pathname === '/user/repos').length;
  await Pj.projectsTree(u.id);
  assert.equal(calls.filter((c) => c.url.pathname === '/user/repos').length, n + 1);
});

test('projectsEdit: only the given fields are PATCHed (name slugified), cache dropped', async () => {
  gh({ 'PATCH /repos/octoalice/notes': (r) => [200, r.body] });
  await G.githubRepos(u.id);
  assert.deepEqual(await Pj.projectsEdit(u.id, 11, { name: ' New Name ', description: 'desc', archived: 1 }), { ok: true });
  const patch = calls.find((c) => c.method === 'PATCH');
  assert.deepEqual(patch.body, { name: 'new-name', description: 'desc', archived: true });
  assert.equal(G.cachedRepos(u.id), null);
});

test('projectsEdit with no fields makes no PATCH; archived false is sent', async () => {
  gh({ 'PATCH /repos/octoalice/notes': [200, {}] });
  await Pj.projectsEdit(u.id, 11, {});
  assert.equal(calls.some((c) => c.method === 'PATCH'), false);
  await Pj.projectsEdit(u.id, 11, { archived: false });
  assert.deepEqual(calls.find((c) => c.method === 'PATCH').body, { archived: false });
});

test('projectsEdit of an unknown repo id is GitHub\'s 404', async () => {
  gh();
  await assert.rejects(Pj.projectsEdit(u.id, 12345, { name: 'x' }), (e) => e.statusCode === 404);
});

test('projectsTransfer posts new_owner and returns the new full path; bad namespace is 400', async () => {
  gh({ 'POST /repos/octoalice/notes/transfer': [202, {}] });
  assert.deepEqual(await Pj.projectsTransfer(u.id, 11, 2002), { ok: true, full_path: 'acme/notes' });
  assert.deepEqual(calls.find((c) => c.url.pathname.endsWith('/transfer')).body, { new_owner: 'acme' });
  await assert.rejects(Pj.projectsTransfer(u.id, 11, 777), (e) => e.statusCode === 400 && e.code === 'bp_bad');
});

test('projectsCreate: name and namespace required (400), unknown namespace 400', async () => {
  gh();
  for (const b of [{}, { namespace_id: 1001 }, { name: '  ', namespace_id: 1001 }, { name: '  ' }]) { // no namespace = the page's create (a name and a parent task): it still needs a name
    await assert.rejects(Pj.projectsCreate(u.id, b), (e) => e.statusCode === 400 && e.code === 'bp_bad');
  }
  await assert.rejects(Pj.projectsCreate(u.id, { name: 'x', namespace_id: 555 }), (e) => e.statusCode === 400);
});

test('projectsCreate under the member: private repo, then four scaffold files committed (no steps file)', async () => {
  gh();
  const r = await Pj.projectsCreate(u.id, { name: 'My New App', namespace_id: 1001, description: 'about', todo: '- [ ] seeded\n' });
  assert.deepEqual(r, { ok: true, id: 99, full_path: 'octoalice/my-new-app', web_url: 'https://github.com/octoalice/my-new-app', wiki_url: 'https://github.com/octoalice/my-new-app/wiki' });
  const post = calls.find((c) => c.method === 'POST' && c.url.pathname === '/user/repos');
  assert.deepEqual(post.body, { name: 'my-new-app', description: 'about', private: true, auto_init: false, has_wiki: true });
  const puts = calls.filter((c) => c.method === 'PUT');
  assert.deepEqual(puts.map((c) => c.url.pathname.split('/contents/')[1]), ['CLAUDE.md', '.claude/settings.json', 'README.md', '.gitignore']);
  assert.match(Buffer.from(puts[0].body.content, 'base64').toString(), /mam-task list/);
  assert.match(Buffer.from(puts[0].body.content, 'base64').toString(), /^# My New App\n\nabout/);
  assert.match(puts[0].body.message, /scaffold \(CLAUDE\.md\)/);
});

test('projectsCreate with no seed or description uses the placeholder description (and writes no steps file)', async () => {
  gh();
  await Pj.projectsCreate(u.id, { name: 'Bare', namespace_id: 1001 });
  const puts = calls.filter((c) => c.method === 'PUT');
  assert.ok(!puts.some((c) => /ToDo/.test(c.url.pathname)));
  assert.match(Buffer.from(puts[0].body.content, 'base64').toString(), /TODO: one-line description/);
});

test('projectsCreate under an org uses /orgs/<org>/repos', async () => {
  gh();
  const r = await Pj.projectsCreate(u.id, { name: 'org thing', namespace_id: 2002 });
  assert.equal(r.full_path, 'acme/org-thing');
  assert.ok(calls.some((c) => c.method === 'POST' && c.url.pathname === '/orgs/acme/repos'));
});

test('projectsCreate: a failing scaffold file is 502 bp_create_partial naming the file', async () => {
  gh({ 'PUT /repos/octoalice/halfway/contents/README.md': [422, { message: 'nope' }] });
  await assert.rejects(Pj.projectsCreate(u.id, { name: 'halfway', namespace_id: 1001 }), (e) => e.statusCode === 502 && e.code === 'bp_create_partial' && /README\.md/.test(e.message));
});

test('projectsCreate drops the repo cache', async () => {
  gh();
  await G.githubRepos(u.id);
  await Pj.projectsCreate(u.id, { name: 'fresh', namespace_id: 1001 });
  assert.equal(G.cachedRepos(u.id), null);
});

test('warmProjects fills the cache; a failing API is swallowed', async () => {
  gh();
  await Pj.warmProjects(u.id);
  assert.equal(G.cachedRepos(u.id).length, 3);
  mock.restoreAll();
  mockFetch(mock, () => new Error('down'));
  G.dropRepoCache(u.id);
  await Pj.warmProjects(u.id);
  assert.equal(G.cachedRepos(u.id), null);
});

test('installProjectProvider feeds wikilinks with non-archived cached repos as {id,path}', async () => {
  gh();
  Pj.installProjectProvider();
  assert.deepEqual(W.linkTargets(u.id).projects, []);
  await Pj.warmProjects(u.id);
  assert.deepEqual(W.linkTargets(u.id).projects, [{ id: 11, path: 'notes', title: 'notes' }, { id: 12, path: 'acme/tools', title: 'tools' }]);
});
