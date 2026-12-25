// The tree rebuilt to match the folder paths (lib/treePaths.js) and a rename that renames folders (lib/folderMove.js renamePlan): directory
// tasks, reuse, order, "left as is", idempotence, the site flag, the plan's limit, the invariant; the rename's word, op, refusals and rollback.
import { addUser, client, freshDb, makeApp, sessionFor, fakeAgent, resetAgent } from '../helpers.js';
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeDocker } from '../docker-fake.js';
import { fakeWorkspace } from '../fake-workspace.js';
await freshDb();
const P = await import('../../server/lib/posts.js');
const D = await import('../../server/lib/db.js');
const F = await import('../../server/lib/folderMove.js');
const T = await import('../../server/lib/treePaths.js');
const CAPS = await import('../../server/lib/caps.js');
const fd = await startFakeDocker();
let app, ca, cb, ag, relocs, a, b, ws;
before(async () => { app = await makeApp(); });
after(async () => { await app.close(); await fd.close(); });
beforeEach(async () => {
  for (const t of ['task_dir', 'post_kv', 'posts']) D.run(`DELETE FROM ${t}`);
  D.run('DELETE FROM site_kv WHERE key = :k', { k: T.TREE_PATHS_FLAG });
  a = await addUser(); b = await addUser(); ca = client(app, await sessionFor(a)); cb = client(app, await sessionFor(b));
  fd.reset(); (await import('../../server/lib/runtime/index.js')).resetCache(); process.env.MAM_RUNTIME = 'docker';
  for (const u of [a, b]) fd.seed(`mam-sandbox-u${u.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(u.id) }, ip: '127.0.0.1' });
  ws = fakeWorkspace(); relocs = ws.relocs; // a workspace that answers every op as mam-ops does, from its simulated disk
  ag = fakeAgent({ ops: (op, args) => ws.ops(op, args) }).install();
});
afterEach(() => { resetAgent(); });
const base = '/api/bp/v1/todo';
const mk = (title, parent, uid = a.id) => P.createPost(uid, 'todo', { title, parent: parent || 0, status: 'publish' });
const folder = (id, path, uid = a.id) => { D.run('INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (:id, :uid, :p, 0, 0)', { id, uid, p: path }); ws.add(path + '/README.md'); };
const proj = (title, path, parent) => { const t = mk(title, parent); folder(t.id, path); return t; };
const dir = (id) => D.get('SELECT full_path FROM task_dir WHERE todo = :id', { id })?.full_path;
const row = (id) => D.get('SELECT * FROM posts WHERE id = :id', { id });
const kids = (parent) => D.all(`SELECT id, title FROM posts WHERE user_id = :uid AND type = 'todo' AND status != 'trash' AND ${parent ? 'parent_id = :p' : '(parent_id IS NULL OR parent_id = 0)'} ORDER BY menu_order, id`, parent ? { uid: a.id, p: parent } : { uid: a.id });
const titles = (parent) => kids(parent).map((k) => k.title);
const dirTask = (parent, name) => kids(parent).find((k) => P.getMeta(k.id, F.DIR_NAME_KEY, '') === name);
// The invariant: every folder is where the tree puts it, or the pass left it as is.
function invariant(uid, left = []) {
  const { byId, dirs, names } = F.treeOf(uid);
  const placeOf = F.placer(byId, names, (x) => dirs.get(x));
  for (const [id, path] of dirs) if (!left.includes(id)) assert.equal(F.rulePath(placeOf, byId, id, path), path, `task ${id} at ${path}`);
}
// The realistic set: a/b/c, two projects sharing a/, a project inside another project's folder, a top-level one, names slugging would change,
// a task whose parent the member chose; an ordinary task titled "a" that must not be reused.
function seed() {
  const s = {};
  s.note = mk('A plain todo');
  s.c = proj('Deep C', 'a/b/c');
  s.solo = proj('Solo', 'solo');
  s.x = proj('X', 'a/x');
  s.p = proj('Outer project', 'proj');
  s.q = proj('Inner q', 'proj/lib/q');
  s.q2 = proj('Inner q2', 'proj/q2');
  s.m = proj('Mmm', 'My.Dir/m');
  s.u = proj('Under', '_x/u');
  s.y = proj('Y', 'a/y');
  s.plainA = mk('a');
  s.garden = mk('Garden'); s.site = proj('Site', 'work/site', s.garden.id); // the member put it here: left as is
  return s;
}

test('the pass: directory tasks per level, shared and reused, a project inside a project, exact names, order kept, left as is, the invariant', () => {
  const s = seed();
  const todosBefore = CAPS.openTodos(a.id);
  const dry = T.treeFromPaths(a.id, { dry: true });
  assert.equal(D.get("SELECT COUNT(*) AS n FROM post_kv WHERE key = '_dir_name'").n, 0, 'dry: nothing written');
  assert.equal(row(s.c.id).parent_id, null);
  const r = T.treeFromPaths(a.id);
  assert.deepEqual([r.created, r.moved.length, r.left.length, r.ok, r.total], [dry.created, dry.moved.length, dry.left.length, dry.ok, dry.total]);
  assert.deepEqual(r.created.sort(), ['My.Dir', '_x', 'a', 'a/b', 'proj/lib'].sort());
  assert.deepEqual(r.left.map((l) => [l.id, l.path, l.rule]), [[s.site.id, 'work/site', 'garden/site']]);
  assert.deepEqual([r.after.match, r.after.left, r.total], [9, 1, 10]);
  // the top level: the new directory tasks take the place of the first project they contain; the ordinary "a" is not reused
  assert.deepEqual(titles(0), ['A plain todo', 'A', 'Solo', 'Outer project', 'My.Dir', 'X', 'a', 'Garden']);
  const A = dirTask(0, 'a');
  assert.notEqual(A.id, s.plainA.id);
  assert.deepEqual(titles(A.id), ['B', 'X', 'Y']);
  assert.deepEqual(titles(dirTask(A.id, 'b').id), ['Deep C']);
  assert.deepEqual(titles(s.p.id), ['Lib', 'Inner q2']); // inside another project's folder: under that task
  assert.deepEqual(titles(dirTask(s.p.id, 'lib').id), ['Inner q']);
  assert.equal(row(s.m.id).parent_id, dirTask(0, 'My.Dir').id);
  assert.equal(row(s.u.id).parent_id, dirTask(0, '_x').id);
  assert.equal(row(s.site.id).parent_id, s.garden.id);
  invariant(a.id, [s.site.id]);
  // no file was touched, directory tasks have no folder and do not count against the plan's limit
  assert.equal(relocs.length, 0);
  assert.equal(D.get('SELECT COUNT(*) AS n FROM task_dir').n, 10);
  assert.equal(CAPS.openTodos(a.id), todosBefore);
  // idempotent
  const again = T.treeFromPaths(a.id);
  assert.deepEqual([again.created.length, again.moved.length, again.left.length, again.ok], [0, 0, 1, 9]);
  assert.deepEqual(titles(0), ['A plain todo', 'A', 'Solo', 'Outer project', 'My.Dir', 'X', 'a', 'Garden']);
  // a later project under an existing directory reuses it
  const z = proj('Z', 'a/b/z');
  const r3 = T.treeFromPaths(a.id);
  assert.deepEqual([r3.created.length, r3.moved.length], [0, 1]);
  assert.equal(row(z.id).parent_id, dirTask(A.id, 'b').id);
  invariant(a.id, [s.site.id]);
  // the report names what it does
  const lines = T.treePathsReport(dry, true).join('\n');
  assert.match(lines, /a\/b\/c: under "a" \/ "b"/);
  assert.match(lines, /left as is: work\/site/);
  assert.match(lines, /would make 5 directory tasks/);
  assert.match(lines, /after: 9 of 10 folders where the tree puts them, 1 left as is/);
});

test('the pass runs once per database (site flag); force runs it again; other members are their own', () => {
  const c = proj('C', 'g/c');
  const other = proj('O', 'h/o', 0); D.run('UPDATE posts SET user_id = :u WHERE id = :id', { u: b.id, id: other.id }); D.run('UPDATE task_dir SET uid = :u WHERE todo = :id', { u: b.id, id: other.id });
  const s1 = T.treeFromPathsAll();
  assert.deepEqual([s1.users, s1.created, s1.moved], [2, 2, 2]);
  assert.equal(D.getSiteKv(T.TREE_PATHS_FLAG, false), true);
  const late = proj('Late', 'k/late');
  assert.deepEqual(T.treeFromPathsAll(), { users: 0, created: 0, moved: 0, left: 0 });
  assert.equal(row(late.id).parent_id, null);
  assert.equal(T.treeFromPathsAll({ force: true }).moved, 1);
  assert.notEqual(row(late.id).parent_id, null);
  void c;
});

test('a move after the pass keeps the outer directories (the bug this fixes)', async () => {
  const s = seed(); T.treeFromPaths(a.id);
  const work = proj('Work', 'work2');
  let r = await ca('POST', `${base}/${s.p.id}/move`, { parent: work.id, move_files: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(relocs.pop().sort((x, y) => x.from.localeCompare(y.from)), [{ from: 'proj', to: 'work2/proj' }, { from: 'proj/lib/q', to: 'work2/proj/lib/q' }, { from: 'proj/q2', to: 'work2/proj/q2' }]);
  // a directory task moved takes its directory name along: a/b/c and a/x stay under "a"
  const A = dirTask(0, 'a');
  r = await ca('POST', `${base}/${A.id}/move`, { parent: work.id, move_files: true });
  assert.equal(r.status, 200);
  assert.deepEqual([dir(s.c.id), dir(s.x.id), dir(s.y.id)], ['work2/a/b/c', 'work2/a/x', 'work2/a/y']);
  invariant(a.id, [s.site.id]);
});

test('rename: a task with a folder renames its last segment after the word; same slug, no folder: no dialog, no op', async () => {
  const s = seed(); T.treeFromPaths(a.id);
  let r = await ca('POST', `${base}/${s.x.id}/rename`, { title: 'Ex Files' });
  assert.deepEqual([r.status, r.body.code, r.body.ask, r.body.folders], [409, 'bp_move_files', true, [{ from: 'a/x', to: 'a/ex-files' }]]);
  assert.deepEqual([row(s.x.id).title, dir(s.x.id), relocs.length], ['X', 'a/x', 0]);
  r = await ca('POST', `${base}/${s.x.id}/rename`, { title: 'Ex Files', move_files: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.moved, [{ from: 'a/x', to: 'a/ex-files' }]);
  assert.deepEqual(relocs, [[{ from: 'a/x', to: 'a/ex-files' }]]);
  assert.deepEqual([row(s.x.id).title, dir(s.x.id)], ['Ex Files', 'a/ex-files']);
  // a change that slugs to the same name: no word, no op
  r = await ca('POST', `${base}/${s.x.id}/rename`, { title: 'ex  files!' });
  assert.deepEqual([r.status, r.body.moved, relocs.length, dir(s.x.id)], [200, [], 1, 'a/ex-files']);
  // a folderless task with no folder beneath
  r = await ca('POST', `${base}/${s.note.id}/rename`, { title: 'Another name' });
  assert.deepEqual([r.status, r.body.moved, relocs.length], [200, [], 1]);
  // a project with projects inside: they follow
  r = await ca('POST', `${base}/${s.p.id}/rename`, { title: 'Outer', move_files: true });
  assert.equal(r.status, 200);
  assert.deepEqual(relocs.pop(), [{ from: 'proj', to: 'outer' }, { from: 'proj/lib/q', to: 'outer/lib/q' }, { from: 'proj/q2', to: 'outer/q2' }]);
  invariant(a.id, [s.site.id]);
  assert.equal((await cb('POST', `${base}/${s.x.id}/rename`, { title: 'z', move_files: true })).status, 404);
});

test('rename: a directory task with two folders beneath renames its directory and its name; a plain task with folders under it too', async () => {
  const s = seed(); T.treeFromPaths(a.id);
  const A = dirTask(0, 'a');
  let r = await ca('POST', `${base}/${A.id}/rename`, { title: 'Alpha Stuff' });
  assert.deepEqual(r.body.folders, [{ from: 'a/b/c', to: 'alpha-stuff/b/c' }, { from: 'a/x', to: 'alpha-stuff/x' }, { from: 'a/y', to: 'alpha-stuff/y' }]);
  r = await ca('POST', `${base}/${A.id}/rename`, { title: 'Alpha Stuff', move_files: true });
  assert.equal(r.status, 200);
  assert.equal(P.getMeta(A.id, F.DIR_NAME_KEY, ''), 'alpha-stuff');
  assert.deepEqual([dir(s.c.id), dir(s.x.id), dir(s.y.id)], ['alpha-stuff/b/c', 'alpha-stuff/x', 'alpha-stuff/y']);
  invariant(a.id, [s.site.id]);
  // "My.Dir" -> "my.dir" slugs alike: the exact name stays, nothing moves; another name renames the exact directory
  const M = dirTask(0, 'My.Dir');
  r = await ca('POST', `${base}/${M.id}/rename`, { title: 'my.dir' });
  assert.deepEqual([r.status, r.body.moved, P.getMeta(M.id, F.DIR_NAME_KEY, ''), dir(s.m.id)], [200, [], 'My.Dir', 'My.Dir/m']);
  r = await ca('POST', `${base}/${M.id}/rename`, { title: 'Mine' });
  assert.deepEqual(r.body.folders, [{ from: 'My.Dir/m', to: 'mine/m' }]);
  // the member's own task above the left-as-is project: its folder is not where the tree puts it, so nothing follows
  r = await ca('POST', `${base}/${s.garden.id}/rename`, { title: 'Yard' });
  assert.deepEqual([r.status, r.body.moved], [200, []]);
  // a plain task whose folders came by moves: they follow its new name
  const life = mk('Life projects'); const daw = proj('daw', 'daw');
  await ca('POST', `${base}/${daw.id}/move`, { parent: life.id, move_files: true });
  assert.equal(dir(daw.id), 'life-projects/daw');
  r = await ca('POST', `${base}/${life.id}/rename`, { title: 'Life', move_files: true });
  assert.deepEqual([r.status, dir(daw.id)], [200, 'life/daw']);
});

test('rename: a taken name gets the suffix (the dialog lists it); a failed op changes nothing; a failed transaction moves the folders back', async () => {
  const s = seed(); T.treeFromPaths(a.id);
  let r = await ca('POST', `${base}/${s.x.id}/rename`, { title: 'Y' });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_move_files']); assert.deepEqual(r.body.folders.map((f) => [f.from, f.to]), [['a/x', 'a/y-2']], 'the dialog shows the suffixed folder');
  assert.deepEqual([row(s.x.id).title, relocs.length], ['X', 0]);
  ws.failNext('could not move a/x: forced'); // the op refuses and reverses itself; asked afterwards, the workspace says nothing moved
  r = await ca('POST', `${base}/${s.x.id}/rename`, { title: 'Xylo', move_files: true });
  assert.deepEqual([r.status, r.body.message], [422, 'could not move a/x: forced. Nothing was moved.']);
  assert.deepEqual([row(s.x.id).title, dir(s.x.id), ws.exists('a/x'), ws.exists('a/xylo')], ['X', 'a/x', true, false]);
  assert.equal(D.getUserKv(a.id, F.PENDING_KEY, null), null, 'nothing left pending');
  const calls = [];
  const op = async (payload) => { calls.push(payload.moves); return { ok: true }; };
  await assert.rejects(F.renameWithFolders(a.id, row(s.x.id), 'Xylo', true, () => P.updatePost(a.id, row(s.x.id), { title: 'Xylo', [P.RENAME_OK]: true }), { op, failTx: () => { throw new Error('disk I/O error'); } }), /disk I\/O error/);
  assert.deepEqual(calls, [[{ from: 'a/x', to: 'a/xylo' }], [{ from: 'a/xylo', to: 'a/x' }]]);
  assert.deepEqual([row(s.x.id).title, dir(s.x.id)], ['X', 'a/x']);
});

test('every other rename path refuses a rename that would move folders (it cannot ask) and lets the rest through', async () => {
  const s = seed(); T.treeFromPaths(a.id);
  assert.throws(() => P.updatePost(a.id, row(s.x.id), { title: 'Elsewhere' }), (e) => e.code === 'bp_move_files' && /a\/x/.test(e.message));
  let r = await ca('POST', `${base}/${s.x.id}/note`, { title: 'Elsewhere', content: '' });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_move_files']);
  assert.equal(row(s.x.id).title, 'X');
  P.updatePost(a.id, row(s.x.id), { title: 'x' }); // same slug
  assert.equal(row(s.x.id).title, 'x');
  // a directory task with nothing beneath any more: its name follows the title
  const U = dirTask(0, '_x');
  D.run('DELETE FROM task_dir WHERE todo = :id', { id: s.u.id });
  P.updatePost(a.id, row(U.id), { title: 'Under dir' });
  assert.equal(P.getMeta(U.id, F.DIR_NAME_KEY, ''), 'under-dir');
  assert.equal(relocs.length, 0);
});
