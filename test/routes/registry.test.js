// W4 routes: projects/settings GET|PUT (renamed 2026-11-09), projects/registry POST|DELETE, and the registry rows in github/repos. Member-scoped, CSRF'd.
import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
let app, ca, cb, a, b;
before(async () => { app = await makeApp(); a = await addUser(); b = await addUser(); ca = client(app, await sessionFor(a)); cb = client(app, await sessionFor(b)); });
after(async () => { await app.close(); });
beforeEach(() => { db.run('DELETE FROM posts WHERE id IN (SELECT todo FROM task_dir)'); });
const base = '/api/bp/v1/projects';

test('PUT settings registers the project, GET returns it; an unknown project reads as unregistered', async () => {
  assert.deepEqual((await ca('GET', `${base}/settings?project=grp/proj`)).body, { project: 'grp/proj', registered: false, remote: '', display_name: '', title: '', name_depth: 0, parents: [], show_hidden: false, machines: [], seat2: false, email: false, name: 'proj', own_key: false });
  const p = await ca('PUT', `${base}/settings`, { project: 'grp/proj', remote: 'alpha:/srv/git/grp/proj.git' });
  assert.deepEqual([p.status, p.body.ok, p.body.registered, p.body.delivered], [200, true, true, false]); // no running sandbox here: delivery of the generated context.md is best effort
  const g = (await ca('GET', `${base}/settings?project=grp/proj`)).body;
  assert.deepEqual([g.registered, g.remote, 'context' in g], [true, 'alpha:/srv/git/grp/proj.git', false]);
  const d = await ca('PUT', `${base}/settings`, { project: 'grp/proj', name_depth: 1 }); // a DISPLAY setting again (owner 2026-12-23): the title stays, the shown name has one parent
  assert.deepEqual([d.status, d.body.name_depth, d.body.name, d.body.display_name, d.body.remote], [200, 1, 'Grp/Proj', 'Proj', 'alpha:/srv/git/grp/proj.git']);
  assert.equal((await ca('PUT', `${base}/settings`, { project: 'grp/proj', name_depth: 12 })).status, 422);
  assert.equal((await ca('PUT', `${base}/settings`, { project: 'grp/proj', name_depth: 0 })).body.name, 'Proj');
  // a typed name wins over the folder name; it is the task's title, so one that renames the folder asks first (tree-drift.test.js renames it)
  let n = await ca('PUT', `${base}/settings`, { project: 'grp/proj', display_name: '  My\n Project ' });
  assert.deepEqual([n.status, n.body.code, n.body.folders], [409, 'bp_move_files', [{ from: 'grp/proj', to: 'grp/my-project' }]]);
  n = await ca('PUT', `${base}/settings`, { project: 'grp/proj', display_name: '  Proj\n! ' }); // the folder's own name in other letters: nothing to ask
  assert.deepEqual([n.status, n.body.project, n.body.display_name, n.body.name], [200, 'grp/proj', 'Proj !', 'Proj !']);
  assert.equal((await ca('PUT', `${base}/settings`, { project: 'grp/proj', display_name: 'x'.repeat(301) })).status, 422);
  const sl = await ca('PUT', `${base}/settings`, { project: 'grp/proj', display_name: 'Proj / 12/25' }); // a title may hold "/" (owner 2026-12-22: dates in titles); the folder is 'proj' already
  assert.deepEqual([sl.status, sl.body.display_name], [409, undefined]); // its slug is another folder: it asks first, like any rename
  const n0 = await ca('PUT', `${base}/settings`, { project: 'grp/proj', display_name: '' }); // empty = the name stays as it is (owner 2026-12-22), nothing moves
  assert.deepEqual([n0.body.display_name, n0.body.name, n0.body.moved], ['Proj !', 'Proj !', []]);
  assert.equal((await ca('PUT', `${base}/settings`, { project: 'grp/proj', context: 'legacy text' })).status, 400); // the old field no longer counts as something to set
});

test('projects/tree without GitHub: 403 while the registry is empty, else the registry projects under folders derived from their paths', async () => {
  assert.ok([403, 503].includes((await ca('GET', `${base}/tree`)).status)); // the GitHub error (not connected / not configured here) still surfaces with nothing to show
  await ca('POST', `${base}/registry`, { project: 'grp/sub/one', remote: '' });
  await ca('POST', `${base}/registry`, { project: 'grp/two' });
  await ca('PUT', `${base}/settings`, { project: 'solo', name_depth: 0 });
  const t = (await ca('GET', `${base}/tree`)).body;
  assert.equal(t.github, false);
  assert.deepEqual(t.groups.map((g) => [g.id, g.full_path, g.parent_id, g.kind]), [['dir:grp', 'grp', 0, undefined], ['dir:grp/sub', 'grp/sub', 'dir:grp', undefined]]);
  assert.deepEqual(t.projects.map((p) => [p.full_path, p.path, p.namespace_id, p.local, p.id < 0]), [['grp/sub/one', 'one', 'dir:grp/sub', true, true], ['grp/two', 'two', 'dir:grp', true, true], ['solo', 'solo', 0, true, true]]);
});

test('tenancy: member B sees nothing of A and cannot change or delete it', async () => {
  await ca('PUT', `${base}/settings`, { project: 'grp/proj', name_depth: 1 });
  assert.equal((await cb('GET', `${base}/settings?project=grp/proj`)).body.registered, false);
  assert.equal((await cb('DELETE', `${base}/registry?project=grp/proj`)).status, 404);
  await cb('PUT', `${base}/settings`, { project: 'grp/proj', show_hidden: true });
  assert.equal((await ca('GET', `${base}/settings?project=grp/proj`)).body.show_hidden, false);
  assert.equal((await cb('GET', `${base}/settings?project=grp/proj`)).body.show_hidden, true);
});

test('validation: 400 bad path / nothing to set, 422 bad remote, CSRF and login enforced', async () => {
  for (const project of ['../x', 'a/../b', 'a/./b', '.git/x', 'a b', '']) assert.equal((await ca('GET', `${base}/settings?project=${encodeURIComponent(project)}`)).status, 400, project);
  assert.equal((await ca('PUT', `${base}/settings`, { project: 'grp/proj' })).status, 400);
  for (const remote of ['-oProxyCommand=x', 'ext::sh -c id', 'file:///etc/passwd', '/local/path', 'host:/a b'])
    assert.equal((await ca('PUT', `${base}/settings`, { project: 'grp/proj', remote })).body.code, 'bp_bad_remote', remote);
  assert.equal((await ca('PUT', `${base}/settings`, { project: 'grp/proj', name_depth: 1 }, { nonce: '' })).status, 403);
  assert.equal((await ca('DELETE', `${base}/registry?project=grp/proj`, undefined, { nonce: 'wrong' })).status, 403);
  assert.equal((await client(app)('GET', `${base}/settings?project=grp/proj`)).status, 401);
  assert.equal(db.all('SELECT * FROM task_dir').length, 0);
});

test('POST registry adds (409 on a duplicate), DELETE removes (404 when absent); the entry appears in github/repos without GitHub', async () => {
  const add = await ca('POST', `${base}/registry`, { project: 'the-workshop/website', remote: 'alpha:/srv/git/the-workshop/website.git' });
  assert.deepEqual([add.status, add.body.ok, add.body.registered], [200, true, true]);
  assert.equal((await ca('POST', `${base}/registry`, { project: 'the-workshop/website' })).status, 409);
  assert.equal((await ca('POST', `${base}/registry`, { project: 'x/y', remote: 'bad remote' })).status, 422);
  const list = (await ca('GET', '/api/bp/v1/github/repos')).body; // GitHub not connected: the registry alone serves the list
  assert.deepEqual(list.map((p) => [p.path, p.registry, p.remote]), [['the-workshop/website', true, 'alpha:/srv/git/the-workshop/website.git']]);
  assert.equal((await cb('GET', '/api/bp/v1/github/repos')).status >= 400, true); // B: empty registry and no GitHub = the old error
  assert.equal((await ca('DELETE', `${base}/registry?project=the-workshop/website`)).body.ok, true);
  assert.equal((await ca('DELETE', `${base}/registry?project=the-workshop/website`)).status, 404);
});

test('POST registry over the tier cap is 409 mam_tier_projects; PUT settings on a registered project still works at the cap, a new project is 409', async () => {
  const keep = process.env.MAM_TIERS;
  process.env.MAM_TIERS = JSON.stringify({ low: { maxProjects: 2 } });
  try {
    assert.equal((await ca('POST', `${base}/registry`, { project: 'g/one' })).status, 200);
    assert.equal((await ca('POST', `${base}/registry`, { project: 'g/two' })).status, 200);
    const r = await ca('POST', `${base}/registry`, { project: 'g/three' });
    assert.deepEqual([r.status, r.body.code], [409, 'mam_tier_projects']);
    assert.match(r.body.message, /\(low\)/); assert.match(r.body.message, /2 projects/);
    assert.equal((await ca('PUT', `${base}/settings`, { project: 'g/one', name_depth: 1 })).status, 200); // existing row at the cap
    const n = await ca('PUT', `${base}/settings`, { project: 'g/new', name_depth: 1 });
    assert.deepEqual([n.status, n.body.code], [409, 'mam_tier_projects']);
    assert.equal((await cb('POST', `${base}/registry`, { project: 'g/one' })).status, 200); // per member
  } finally { if (keep === undefined) delete process.env.MAM_TIERS; else process.env.MAM_TIERS = keep; }
});
