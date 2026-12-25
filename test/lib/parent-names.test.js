// The setting is back as a DISPLAY setting (owner 2026-12-23): task_dir.name_depth = how many PARENT task titles are shown in front of the
// title ("Field Notes/App"), computed on every read. It never changes a title or a folder.
import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const R = await import('../../server/lib/registry.js');
const Rc = await import('../../server/lib/recents.js');
const W = await import('../../server/lib/wikilinks.js');
const Pj = await import('../../server/lib/projects.js');
const S = await import('../../server/lib/schedule.js');
const T = await import('../../server/lib/taskTree.js');
let app, ca, a;
before(async () => { app = await makeApp(); a = await addUser(); ca = client(app, await sessionFor(a)); });
after(async () => { await app.close(); });
beforeEach(() => { db.run('DELETE FROM jobs'); db.run('DELETE FROM task_dir'); db.run('DELETE FROM posts'); });
const base = '/api/bp/v1/projects';
const row = (fp) => db.get('SELECT p.id, p.title, p.parent_id, d.name_depth FROM task_dir d JOIN posts p ON p.id = d.todo WHERE d.full_path = :f', { f: fp });
const mk = () => { const e = R.upsertEntry(a.id, 'field-notes/app', { display_name: 'App' }); return e; };

test('the shown name at 0, 1, 2 and with fewer ancestors; a slash in a parent title stays; title and folder are untouched by the number', () => {
  const e = mk();
  const up = row('field-notes/app').parent_id; assert.ok(up);
  db.run("UPDATE posts SET title = 'Field Notes' WHERE id = :id", { id: up });
  assert.deepEqual([e.title, e.display_name, e.name_depth], ['App', 'App', 0]);
  let g = R.upsertEntry(a.id, 'field-notes/app', { name_depth: 1 });
  assert.deepEqual([g.title, g.display_name, g.full_path, g.name_depth], ['App', 'Field Notes/App', 'field-notes/app', 1]);
  assert.equal(R.upsertEntry(a.id, 'field-notes/app', { name_depth: 2 }).display_name, 'Field Notes/App', 'fewer ancestors: as many as there are');
  const top = db.run("INSERT INTO posts (user_id, type, parent_id, title, content, status, menu_order, created_at, updated_at) VALUES (:u, 'todo', NULL, 'Work 12/25', '', 'publish', 1, 1, 1)", { u: a.id }).id;
  db.run('UPDATE posts SET parent_id = :t WHERE id = :id', { t: top, id: up });
  assert.equal(R.upsertEntry(a.id, 'field-notes/app', { name_depth: 2 }).display_name, 'Work 12/25/Field Notes/App');
  assert.equal(R.upsertEntry(a.id, 'field-notes/app', { name_depth: 1 }).display_name, 'Field Notes/App');
  assert.equal(row('field-notes/app').title, 'App'); // the title and the folder never moved
  assert.equal(R.upsertEntry(a.id, 'field-notes/app', { name_depth: 99 }).name_depth, 9);
  assert.equal(R.upsertEntry(a.id, 'field-notes/app', {}).name_depth, 9, 'absent = untouched');
});

test('it follows a parent\'s rename and a move by itself (computed, not stored)', () => {
  mk(); R.upsertEntry(a.id, 'field-notes/app', { name_depth: 1 });
  const up = row('field-notes/app').parent_id;
  db.run("UPDATE posts SET title = 'FN' WHERE id = :id", { id: up });
  assert.equal(R.getEntry(a.id, 'field-notes/app').display_name, 'FN/App');
  const other = db.run("INSERT INTO posts (user_id, type, parent_id, title, content, status, menu_order, created_at, updated_at) VALUES (:u, 'todo', NULL, 'Elsewhere', '', 'publish', 1, 1, 1)", { u: a.id }).id;
  db.run('UPDATE posts SET parent_id = :o WHERE id = (SELECT todo FROM task_dir WHERE full_path = :f)', { o: other, f: 'field-notes/app' });
  assert.equal(R.getEntry(a.id, 'field-notes/app').display_name, 'Elsewhere/App');
});

test('every flat place gives the shown name: tree, labels, recents, links/targets, jobs, archive rows, steps root; the raw title stays beside it', async () => {
  const e = mk(); R.upsertEntry(a.id, 'field-notes/app', { name_depth: 1 });
  const up = row('field-notes/app').parent_id;
  db.run("UPDATE posts SET title = 'Field Notes' WHERE id = :id", { id: up });
  const pr = (await Pj.projectsTree(a.id)).projects.find((p) => p.full_path === 'field-notes/app');
  assert.deepEqual([pr.name, pr.title, pr.name_depth], ['Field Notes/App', 'App', 1]);
  assert.equal(R.labelFor(a.id, 'field-notes/app'), 'Field Notes/App');
  assert.equal(R.labelFor(a.id, 'field-notes/app', 2), 'Field Notes/App \u00b7 2');
  assert.equal(R.pathTitle(a.id, 'field-notes/app'), 'Field Notes/App');
  assert.equal(R.registryProject(R.getEntry(a.id, 'field-notes/app')).name, 'Field Notes/App');
  assert.equal(Rc.projectTitle(a.id, e.id), 'Field Notes/App');
  Rc.recentsAdd(a.id, 'project', -e.id, 'stale');
  assert.equal(Rc.recentsForUser(a.id).find((r) => r.type === 'project').title, 'Field Notes/App', 'read at list time');
  db.run("UPDATE posts SET title = 'FN' WHERE id = :id", { id: up });
  assert.equal(Rc.recentsForUser(a.id).find((r) => r.type === 'project').title, 'FN/App');
  Pj.installProjectProvider();
  assert.equal(W.linkTargets(a.id).projects.find((p) => p.path === 'field-notes/app').title, 'FN/App');
  const j = S.addJob(a.id, { project: 'field-notes/app', name: 'n', cron: '@daily', command: 'x' });
  assert.equal(j.project_title, 'FN/App');
  assert.equal(S.listJobs(a.id)[0].project_title, 'FN/App');
  const root = T.rootFor(a.id, 'field-notes/app');
  assert.deepEqual([root.title, root.name], ['App', 'FN/App']);
});

test('settings: GET gives the raw title, the number and the real parents; PUT of the number alone renames nothing and asks nothing', async () => {
  mk(); const up = row('field-notes/app').parent_id;
  db.run("UPDATE posts SET title = 'Field Notes' WHERE id = :id", { id: up });
  const q = 'project=field-notes/app';
  let g = (await ca('GET', `${base}/settings?${q}`)).body;
  assert.deepEqual([g.display_name, g.title, g.name_depth, g.name, g.parents], ['App', 'App', 0, 'App', ['Field Notes']]);
  const p = await ca('PUT', `${base}/settings`, { project: 'field-notes/app', display_name: 'App', name_depth: 1 }); // the page sends the unchanged name too
  assert.deepEqual([p.status, p.body.name, p.body.name_depth, p.body.project, p.body.display_name], [200, 'Field Notes/App', 1, 'field-notes/app', 'App']);
  assert.equal(row('field-notes/app').title, 'App');
  assert.equal((await ca('PUT', `${base}/settings`, { project: 'field-notes/app', name_depth: 12 })).status, 422);
  assert.equal((await ca('PUT', `${base}/settings`, { project: 'field-notes/app', name_depth: 'x' })).status, 422);
  g = (await ca('GET', `${base}/settings?${q}`)).body;
  assert.deepEqual([g.name_depth, g.name], [1, 'Field Notes/App']);
});

test('a new project starts at 0; a number given at creation is kept', () => {
  assert.equal(R.upsertEntry(a.id, 'solo/thing', {}).name_depth, 0);
  assert.equal(R.upsertEntry(a.id, 'solo/other', { name_depth: 1, display_name: 'Other' }).name_depth, 1);
});
