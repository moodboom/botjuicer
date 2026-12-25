// The tree and the folders never drift apart (owner 2026-12-21; lib/folderMove.js, lib/treePaths.js): a rename is as safe as a move (lock,
// strict word, the shown list, the plan made again, the pending record and reconcile), new folders are made where the tree puts them, every
// parent change moves folders or is refused, a directory's other contents follow it, the settings name is the title, a former project's
// folder comes back where the tree puts it now. treeCheck (the invariant) after every scenario.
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
const R = await import('../../server/lib/registry.js');
const TOOLS = await import('../../server/chat/tools.js');
const fd = await startFakeDocker();
let app, ca, ag, a, ws;
before(async () => { app = await makeApp(); });
after(async () => { await app.close(); await fd.close(); });
beforeEach(async () => {
  for (const t of ['task_dir', 'post_kv', 'posts']) D.run(`DELETE FROM ${t}`);
  D.run('DELETE FROM user_kv WHERE key = :k', { k: F.PENDING_KEY });
  a = await addUser(); ca = client(app, await sessionFor(a));
  (await import('../../server/lib/tiers.js')).setTier(a.id, 'unlimited'); // the low tier caps projects
  fd.reset(); (await import('../../server/lib/runtime/index.js')).resetCache(); process.env.MAM_RUNTIME = 'docker';
  fd.seed(`mam-sandbox-u${a.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(a.id) }, ip: '127.0.0.1' });
  ws = fakeWorkspace();
  ag = fakeAgent({ ops: (op, args) => ws.ops(op, args) }).install();
});
afterEach(() => { resetAgent(); });
const base = '/api/bp/v1/todo';
const mk = (title, parent) => P.createPost(a.id, 'todo', { title, parent: parent || 0, status: 'publish', content: 'notes' });
const folder = (id, path) => { D.run('INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (:id, :uid, :p, 0, 0)', { id, uid: a.id, p: path }); ws.add(path + '/README.md'); };
const proj = (title, path, parent) => { const t = mk(title, parent); folder(t.id, path); return t; };
const dir = (id) => D.get('SELECT full_path FROM task_dir WHERE todo = :id', { id })?.full_path;
const row = (id) => D.get('SELECT * FROM posts WHERE id = :id', { id });
const kids = (parent) => D.all(`SELECT id, title FROM posts WHERE user_id = :uid AND type = 'todo' AND status != 'trash' AND ${parent ? 'parent_id = :p' : '(parent_id IS NULL OR parent_id = 0)'} ORDER BY menu_order, id`, parent ? { uid: a.id, p: parent } : { uid: a.id });
const dirTask = (parent, name) => kids(parent).find((k) => P.getMeta(k.id, F.DIR_NAME_KEY, '') === name);
const clean = (why = '') => assert.deepEqual(T.treeCheck(a.id), [], `tree-check ${why}`);
const pendingNone = () => assert.equal(D.getUserKv(a.id, F.PENDING_KEY, null), null, 'nothing pending');
// a/x, a/y, a/b/c under the directory tasks "a" and "a/b"; proj with proj/q2 inside it
function seed() {
  const s = { x: proj('X', 'a/x'), y: proj('Y', 'a/y'), c: proj('Deep C', 'a/b/c'), p: proj('Outer', 'proj'), q2: proj('Inner q2', 'proj/q2'), note: mk('A plain todo') };
  T.treeFromPaths(a.id);
  s.A = dirTask(0, 'a'); s.B = dirTask(s.A.id, 'b');
  clean('after the pass');
  return s;
}

test('rename is as safe as a move: move_files must be exactly true, the shown list must still hold, no stale list renames', async () => {
  const s = seed();
  for (const mf of ['yes', 1, 'true']) {
    const r = await ca('POST', `${base}/${s.x.id}/rename`, { title: 'Ex', move_files: mf });
    assert.deepEqual([r.status, r.body.code], [409, 'bp_move_files'], `move_files ${mf}`);
  }
  let r = await ca('POST', `${base}/${s.x.id}/rename`, { title: 'Ex', move_files: true, folders: [{ from: 'a/x', to: 'a/other' }] });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_move_changed']);
  assert.deepEqual([row(s.x.id).title, dir(s.x.id), ws.relocs.length], ['X', 'a/x', 0]);
  r = await ca('POST', `${base}/${s.x.id}/rename`, { title: 'Ex', move_files: true, folders: [{ from: 'a/x', to: 'a/ex' }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([row(s.x.id).title, dir(s.x.id), ws.exists('a/ex/README.md'), ws.exists('a/x')], ['Ex', 'a/ex', true, false]);
  clean();
});

test('a rename and a move at once run one after the other (the member lock); the tree and the folders agree after both', async () => {
  const s = seed();
  const work = proj('Work', 'work');
  const [r1, r2] = await Promise.all([
    ca('POST', `${base}/${s.A.id}/rename`, { title: 'Alpha', move_files: true }),
    ca('POST', `${base}/${s.A.id}/move`, { parent: work.id, move_files: true }),
  ]);
  assert.equal(r1.status, 200, JSON.stringify(r1.body)); assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.deepEqual([dir(s.x.id), dir(s.c.id)], ['work/alpha/x', 'work/alpha/b/c']);
  assert.ok(!ws.exists('a') && !ws.exists('alpha'));
  clean();
});

test('an interrupted rename: pending, nothing applied; reconcile puts the folders back; the title and the directory name stay as they were', async () => {
  const s = seed();
  // the op moved the folders but its answer never came; the status cannot be asked either
  ag.set({ ops: (op, args) => {
    if (op === 'project_relocate') { ws.ops(op, args); return { ok: false, error: 'The sandbox exec channel timed out.' }; }
    if (op === 'project_relocate_status') return { ok: false, error: 'unreachable' };
    return ws.ops(op, args);
  } });
  let r = await ca('POST', `${base}/${s.A.id}/rename`, { title: 'Alpha', move_files: true });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_move_pending']);
  assert.deepEqual([row(s.A.id).title, P.getMeta(s.A.id, F.DIR_NAME_KEY, ''), dir(s.x.id)], ['A', 'a', 'a/x']);
  assert.ok(ws.exists('alpha/x') && !ws.exists('a'), 'the disk moved');
  const pend = D.getUserKv(a.id, F.PENDING_KEY, []);
  assert.deepEqual(pend[0].ids.sort(), [s.A.id, s.x.id, s.y.id, s.c.id].sort(), 'the pending record names the renamed task and its folders');
  assert.ok(pend[0].moves.some((m) => m.kind === 'dir' && m.from === 'a' && m.to === 'alpha'));
  // a rename of that task (or a move of it) is refused while pending
  r = await ca('POST', `${base}/${s.A.id}/rename`, { title: 'Beta', move_files: true });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_move_pending']);
  // the workspace answers again: the move finished, its transaction did not -> moved back, the directory with it
  ag.set({ ops: (op, args) => ws.ops(op, args) });
  await F.reconcile(a.id);
  pendingNone();
  assert.ok(ws.exists('a/x/README.md') && ws.exists('a/b/c/README.md') && !ws.exists('alpha'), ws.list().join(' '));
  assert.deepEqual([row(s.A.id).title, P.getMeta(s.A.id, F.DIR_NAME_KEY, '')], ['A', 'a']);
  clean('after reconcile');
  // and now the rename goes through
  r = await ca('POST', `${base}/${s.A.id}/rename`, { title: 'Alpha', move_files: true });
  assert.equal(r.status, 200);
  assert.deepEqual([row(s.A.id).title, P.getMeta(s.A.id, F.DIR_NAME_KEY, ''), dir(s.x.id)], ['Alpha', 'alpha', 'alpha/x']);
  clean();
});

test('a directory renamed or moved takes its other contents along and is removed; a taken name is refused beforehand', async () => {
  const s = seed();
  ws.add('a/README.md'); ws.add('a/notes/todo.txt'); ws.add('a/b/loose.txt');
  let r = await ca('POST', `${base}/${s.A.id}/rename`, { title: 'Alpha Stuff', move_files: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(ws.relocs.at(-1).at(-1), { from: 'a', to: 'alpha-stuff', kind: 'dir' });
  assert.deepEqual(ws.list('a'), []);
  assert.deepEqual(ws.list('alpha-stuff'), ['alpha-stuff/README.md', 'alpha-stuff/b/c/README.md', 'alpha-stuff/b/loose.txt', 'alpha-stuff/notes/todo.txt', 'alpha-stuff/x/README.md', 'alpha-stuff/y/README.md']);
  clean();
  // a directory of that name already on disk (not a task's folder): never merged; the rename goes to the next free name (beta-2)
  ws.add('beta/keep.txt');
  r = await ca('POST', `${base}/${s.A.id}/rename`, { title: 'Beta', move_files: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([row(s.A.id).title, dir(s.x.id), ws.list('beta')], ['Beta', 'beta-2/x', ['beta/keep.txt']]);
  pendingNone();
  // a move takes the directory along too
  const work = proj('Work', 'work');
  r = await ca('POST', `${base}/${s.A.id}/move`, { parent: work.id, move_files: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(ws.list('beta-2'), []);
  assert.ok(ws.exists('work/beta/notes/todo.txt'), 'moved where the name is free, the collision suffix is gone again (a move back is an undo)');
  clean();
});

test('a directory that is still another task\'s place stays (only the moved folders leave it)', async () => {
  const s = seed();
  const life = mk('Life projects'); const daw = proj('daw', 'daw');
  await ca('POST', `${base}/${daw.id}/move`, { parent: life.id, move_files: true });
  const other = proj('Other', 'life-projects/other'); // the pass would place it under a directory task "life-projects": another task, same place
  T.treeFromPaths(a.id);
  clean();
  const r = await ca('POST', `${base}/${life.id}/rename`, { title: 'Life', move_files: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(!ws.relocs.at(-1).some((m) => m.kind === 'dir'), 'no directory move while another task lives in it');
  assert.deepEqual([dir(daw.id), dir(other.id)], ['life/daw', 'life-projects/other']);
  clean();
  void s;
});

test('a new folder is made where the tree puts it: under a directory task, inside a project, numbered when taken; a task with folders beneath gets none', async () => {
  const s = seed();
  const n1 = mk('Notes', s.A.id), n2 = mk('Notes', s.p.id), n3 = mk('Notes'), n4 = mk('Plan', s.note.id);
  let r = await ca('POST', `${base}/${n1.id}/folder`);
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.full_path, 'a/notes');
  r = await ca('POST', `${base}/${n2.id}/folder`); assert.equal(r.body.full_path, 'proj/notes');
  r = await ca('POST', `${base}/${n3.id}/folder`); assert.equal(r.body.full_path, 'notes');
  r = await ca('POST', `${base}/${n4.id}/folder`); assert.equal(r.body.full_path, 'a-plain-todo/plan');
  // a name taken at that place (on disk or by a folder): the next free one there
  ws.add('a/b/notes/old.txt');
  const n5 = mk('Notes', s.B.id);
  r = await ca('POST', `${base}/${n5.id}/folder`); assert.equal(r.body.full_path, 'a/b/notes-2');
  clean();
  // the directory task "a" has folders beneath it: it takes that directory (owner 2026-12-22; test/routes/directory-session.test.js)
  r = await ca('POST', `${base}/${s.A.id}/folder`);
  assert.deepEqual([r.status, r.body.full_path], [200, 'a']);
  assert.equal(dir(s.A.id), 'a');
  clean();
});

test('a new project (nested path, inside a project, registry add) goes under the tasks of its directories, made when missing', async () => {
  const s = seed();
  let r = await ca('POST', '/api/bp/v1/projects/create', { name: 'Zed', folder: 'a/b' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const zed = D.get("SELECT todo FROM task_dir WHERE full_path = 'a/b/zed'").todo;
  assert.equal(row(zed).parent_id, s.B.id);
  r = await ca('POST', '/api/bp/v1/projects/create', { name: 'Lib', folder: 'proj/libs' });
  const lib = D.get("SELECT todo FROM task_dir WHERE full_path = 'proj/libs/lib'").todo;
  assert.equal(row(row(lib).parent_id).parent_id, s.p.id); // under a new directory task "libs" inside the project's task
  r = await ca('POST', '/api/bp/v1/projects/registry', { project: 'deep/er/thing' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const deep = dirTask(0, 'deep');
  assert.ok(deep); assert.ok(dirTask(deep.id, 'er'));
  clean();
});

test('every parent change that would move folders is refused where it cannot ask; the move route asks; the rest goes through', async () => {
  const s = seed();
  const work = proj('Work', 'work'), plain = mk('Plain');
  assert.throws(() => P.updatePost(a.id, row(s.x.id), { parent: work.id }), (e) => e.code === 'bp_move_files' && /move it in All tasks or in the task view/.test(e.message));
  let r = await ca('POST', `${base}/${s.x.id}`, { parent: work.id }); // the plain post route (an old page, a script)
  assert.deepEqual([r.status, r.body.code], [409, 'bp_move_files']);
  assert.throws(() => TOOLS.setParent(a.id, s.A.id, String(work.id)), /move it in All tasks/); // the chat's tool
  assert.throws(() => P.updatePost(a.id, row(s.c.id), { parent: 0 }), (e) => e.code === 'bp_move_files'); // to the top level too
  // a task without folders anywhere beneath: free to move by any path
  P.updatePost(a.id, row(plain.id), { parent: work.id });
  assert.equal(row(plain.id).parent_id, work.id);
  // the page's parent "set": the move route, which asks and then moves
  r = await ca('POST', `${base}/${s.x.id}/move`, { parent: work.id });
  assert.deepEqual([r.status, r.body.folders], [409, [{ from: 'a/x', to: 'work/x' }]]);
  r = await ca('POST', `${base}/${s.x.id}/move`, { parent: work.id, move_files: true, folders: r.body.folders });
  assert.equal(r.status, 200); assert.equal(dir(s.x.id), 'work/x');
  // a hard delete would put the rows under it at the top level: refused while one of them has a folder
  assert.throws(() => P.deletePost(a.id, row(s.A.id), true), (e) => e.code === 'bp_task_has_folder');
  clean();
});

test('a session changes a step: --under and --title that move folders need --move-files; one at a time', async () => {
  const s = seed();
  const root = { id: s.p.id };
  const lib = mk('Lib', s.p.id);
  await assert.rejects(F.changeStepFiles(a.id, root, s.q2.id, { under: lib.id }), (e) => e.code === 'bp_move_files');
  await assert.rejects(F.changeStepFiles(a.id, root, s.q2.id, { under: lib.id, title: 'Q3' }, true), (e) => e.code === 'bp_task_bad');
  let st = await F.changeStepFiles(a.id, root, s.q2.id, { under: lib.id, notes: 'moved' }, true);
  assert.equal(dir(s.q2.id), 'proj/lib/q2'); assert.match(st.notes || row(s.q2.id).content, /moved/);
  await assert.rejects(F.changeStepFiles(a.id, root, s.q2.id, { title: 'Q three' }), (e) => e.code === 'bp_move_files');
  st = await F.changeStepFiles(a.id, root, s.q2.id, { title: 'Q three' }, true);
  assert.deepEqual([row(s.q2.id).title, dir(s.q2.id)], ['Q three', 'proj/lib/q-three']);
  clean();
});

test('the project settings name is the title: a typed one that renames the folder asks and renames it; a derived one never moves it', async () => {
  const s = seed();
  const set = (b) => ca('PUT', '/api/bp/v1/projects/settings', { project: 'a/x', ...b });
  let r = await set({ display_name: 'Ex Name' });
  assert.deepEqual([r.status, r.body.code, r.body.folders], [409, 'bp_move_files', [{ from: 'a/x', to: 'a/ex-name' }]]);
  assert.deepEqual([row(s.x.id).title, dir(s.x.id)], ['X', 'a/x']);
  r = await set({ display_name: 'Ex Name', move_files: true, folders: r.body.folders });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.project, r.body.moved, row(s.x.id).title, dir(s.x.id)], ['a/ex-name', [{ from: 'a/x', to: 'a/ex-name' }], 'Ex Name', 'a/ex-name']);
  // the same slug: no word, no op
  const n = ws.relocs.length;
  r = await ca('PUT', '/api/bp/v1/projects/settings', { project: 'a/ex-name', display_name: 'ex  name' });
  assert.deepEqual([r.status, row(s.x.id).title, ws.relocs.length], [200, 'ex name', n]);
  // an empty name (owner 2026-12-22) leaves the title as it is; a depth moves nothing
  r = await ca('PUT', '/api/bp/v1/projects/settings', { project: 'a/ex-name', display_name: '', name_depth: 1 });
  assert.deepEqual([r.status, row(s.x.id).title, dir(s.x.id), ws.relocs.length], [200, 'ex name', 'a/ex-name', n]);
  // registry.upsertEntry with a typed name that would rename the folder: refused (it cannot ask)
  assert.throws(() => R.upsertEntry(a.id, 'a/ex-name', { display_name: 'Totally else' }), (e) => e.code === 'bp_move_files');
  clean();
});

test('a former project grows its folder back at the place the tree gives it NOW (moved there through the op); the registry gives it back the same way', async () => {
  const s = seed();
  const old = proj('Old', 'old');
  R.deleteEntry(a.id, 'old'); // archived, remembers "old"; the folder stays on disk
  assert.equal(P.getMeta(old.id, R.WAS_KEY, ''), 'old');
  let r = await ca('POST', `${base}/${old.id}/move`, { parent: s.A.id }); // no folder now: nothing to ask
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await ca('POST', `${base}/${old.id}/folder`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.full_path, 'a/old');
  assert.ok(ws.exists('a/old/README.md') && !ws.exists('old'));
  assert.deepEqual(ws.relocs.at(-1), [{ from: 'old', to: 'a/old' }]);
  assert.equal(P.getMeta(old.id, R.WAS_KEY, ''), '');
  pendingNone(); clean();
  // removed again, moved again; the folder comes back through the registry (an archive restore, "add"): the task goes where the path is
  R.deleteEntry(a.id, 'a/old');
  r = await ca('POST', `${base}/${old.id}/move`, { parent: s.p.id });
  assert.equal(r.status, 200);
  R.upsertEntry(a.id, 'a/old', {});
  assert.equal(dir(old.id), 'a/old');
  assert.equal(row(old.id).parent_id, s.A.id);
  clean();
  // its old folder is gone from disk: a new one at the tree's place
  R.deleteEntry(a.id, 'a/old'); ws.disk.forEach((p) => { if (p.startsWith('a/old/')) ws.disk.delete(p); });
  await ca('POST', `${base}/${old.id}/move`, { parent: s.p.id });
  r = await ca('POST', `${base}/${old.id}/folder`);
  assert.equal(r.body.full_path, 'proj/old');
  clean();
});

test('a project removed with projects inside it stays their directory: the tree still gives them their paths', () => {
  const s = seed();
  R.deleteEntry(a.id, 'proj');
  assert.deepEqual([dir(s.p.id), dir(s.q2.id), P.getMeta(s.p.id, F.DIR_PIN_KEY, '')], [undefined, 'proj/q2', 'proj']); // (pinned, never _dir_name: review fix B2)
  clean();
  R.upsertEntry(a.id, 'proj', {}); // given back (a restore, "add"): the same task
  assert.equal(dir(s.p.id), 'proj');
  clean();
});

test('tree-check names every folder that is not where the tree puts it, and why', () => {
  const s = seed();
  D.run('UPDATE posts SET parent_id = :p WHERE id = :id', { p: s.p.id, id: s.x.id }); // drift made by hand
  const bad = T.treeCheck(a.id);
  assert.deepEqual(bad.map((b) => [b.id, b.path, b.rule]), [[s.x.id, 'a/x', 'proj/x']]);
  assert.match(T.treeCheckLines(bad)[0], /#\d+ "X": folder a\/x, the tree puts it at proj\/x \(under "Outer" \(#\d+\), which the tree places at proj\)/);
});
