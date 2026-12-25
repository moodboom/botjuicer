// The rule: the UI shows the title, the folder is generated. Server side of the "names shown" batch:
// pathTitle, the project recents, the wikilink targets and label rewrite, the scheduled job's project_title, the folder refusals in words.
import { addUser, freshDb } from '../helpers.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const R = await import('../../server/lib/registry.js');
const Rc = await import('../../server/lib/recents.js');
const W = await import('../../server/lib/wikilinks.js');
const P = await import('../../server/lib/posts.js');
const Pj = await import('../../server/lib/projects.js');
let a;
beforeEach(async () => { await freshDb(); a = await addUser(); W.setProjectProvider(() => []); });

test('pathTitle: the task\'s title, the title a removed project\'s task remembers, else the last folder name made readable', () => {
  const e = R.upsertEntry(a.id, 'work/ada-example', { display_name: 'Ada Example: The Book of Love' });
  assert.equal(R.pathTitle(a.id, 'work/ada-example'), 'Ada Example: The Book of Love');
  P.createPost(a.id, 'todo', { status: 'publish', title: 'a step', parent: e.id }); // a task that holds something is kept
  R.deleteEntry(a.id, 'work/ada-example'); // archived / removed: the task remembers the path
  assert.equal(R.pathTitle(a.id, 'work/ada-example'), 'Ada Example: The Book of Love');
  assert.equal(R.pathTitle(a.id, 'x/some-new-thing'), 'Some New Thing');
  assert.equal(R.pathTitle(a.id, ''), '');
  assert.ok(e.id);
});

test('an empty name leaves the title as it is; a depth is ignored (the title is the name, nothing derives it from the folders)', () => {
  R.upsertEntry(a.id, 'g/h/proj', {});
  assert.equal(R.upsertEntry(a.id, 'g/h/proj', { display_name: '' }).display_name, 'Proj');
  const t = () => db.get('SELECT p.title FROM task_dir d JOIN posts p ON p.id = d.todo WHERE d.full_path = :f', { f: 'g/h/proj' }).title;
  assert.equal(t(), 'Proj');
  R.upsertEntry(a.id, 'g/h/proj', { name_depth: 1 });
  assert.equal(t(), 'Proj');
  R.upsertEntry(a.id, 'g/h/proj', { display_name: 'Proj!' });
  R.upsertEntry(a.id, 'g/h/proj', { display_name: '' });
  assert.equal(t(), 'Proj!');
});

test('a project recent holds the task title, never a path: projectTitle, recentsAdd of a project and followMove', () => {
  const e = R.upsertEntry(a.id, 'work/ada-example', { display_name: 'Ada Example' });
  assert.equal(Rc.projectTitle(a.id, e.id), 'Ada Example');
  assert.equal(Rc.projectTitle(a.id, 999999), '');
  Rc.recentsAdd(a.id, 'project', -e.id, Rc.projectTitle(a.id, e.id));
  Rc.recentsFollowMove(a.id, [{ id: e.id, from: 'work/ada-example', to: 'work/other' }]);
  assert.equal(db.getUserKv(a.id, '_bp_recents', [])[0].title, 'Ada Example');
});

test('links/targets: a registry project carries its title; the label rewrite follows a rename in a project link only while its text is the old title or path', () => {
  const e = R.upsertEntry(a.id, 'work/ada-example', { display_name: 'Ada Example' });
  Pj.installProjectProvider();
  assert.deepEqual(W.linkTargets(a.id).projects, [{ id: -e.id, path: 'work/ada-example', title: 'Ada Example' }]);
  const pl = (t) => `<a class="bp-wikilink" data-bp-proj="${-e.id}" href="#">${t}</a>`;
  const s1 = P.createPost(a.id, 'todo', { status: 'publish', title: 's1', content: `${pl('Ada Example')}` });
  const s2 = P.createPost(a.id, 'todo', { status: 'publish', title: 's2', content: `${pl('work/ada-example')}` });
  const s3 = P.createPost(a.id, 'todo', { status: 'publish', title: 's3', content: `${pl('my own words')}` });
  const r = W.rewriteLabels(a.id, e.id, 'Ada R', 'Ada Example');
  assert.deepEqual(r.map((x) => x.id), [s1.id, s2.id]);
  assert.match(r[0].content, />Ada R<\/a>/); assert.match(r[1].content, />Ada R<\/a>/);
  assert.ok(!r.some((x) => x.id === s3.id));
});

test('the refusals name the tasks, not only the folders', async () => {
  const F = await import('../../server/lib/folderMove.js');
  const T = await import('../../server/lib/treePaths.js');
  const holder = P.createPost(a.id, 'todo', { status: 'publish', title: 'Parent' });
  const e1 = R.upsertEntry(a.id, 'beta', {}), e2 = R.upsertEntry(a.id, 'parent/beta', {});
  T.treeFromPaths(a.id);
  void holder; void e2;
  const plan = F.folderPlan(a.id, [{ id: e1.id, parent: db.get("SELECT id FROM posts WHERE title = 'parent' OR title = 'Parent' ORDER BY id DESC").id }]);
  assert.equal(plan[0].to, 'parent/beta-2', 'a move into a parent that holds the name gets the suffix');
  plan[0].to = 'parent/beta'; // (a plan made by hand or raced: checkPlan still refuses a taken target)
  assert.throws(() => F.checkPlan(a.id, plan), (x) => x.code === 'bp_move_taken' && /Another task under ".*" already has a name that gives the same folder as "Beta".*\[parent\/beta\]/.test(x.message));
  const need = F.needWord(a.id, plan, ['Beta']);
  assert.deepEqual(need.extra.tasks, ['Beta']);
  assert.deepEqual(need.extra.folders, [{ from: plan[0].from, to: plan[0].to }]);
  assert.match(need.message, /^This moves the folder of "Beta" \[beta\] on disk\.$/);
});

test('shown name: a trashed ancestor\'s title never appears in it (it is passed over, the next one up takes its place in the depth)', async () => {
  const S = await import('../../server/lib/shownName.js');
  const top = P.createPost(a.id, 'todo', { status: 'publish', title: 'Top' }), mid = P.createPost(a.id, 'todo', { status: 'publish', title: 'Middle', parent: top.id });
  const kid = P.createPost(a.id, 'todo', { status: 'publish', title: 'Kid', parent: mid.id });
  assert.equal(S.shownName(a.id, { title: 'Kid', parent_id: kid.parent_id, name_depth: 2 }), 'Top/Middle/Kid');
  db.run("UPDATE posts SET status = 'trash' WHERE id = :id", { id: mid.id });
  assert.equal(S.shownName(a.id, { title: 'Kid', parent_id: mid.id, name_depth: 2 }), 'Top/Kid');
  assert.equal(S.shownName(a.id, { title: 'Kid', parent_id: mid.id, name_depth: 1 }), 'Top/Kid');
  db.run("UPDATE posts SET status = 'trash' WHERE id = :id", { id: top.id });
  assert.equal(S.shownName(a.id, { title: 'Kid', parent_id: mid.id, name_depth: 2 }), 'Kid');
});
