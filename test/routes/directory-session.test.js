// A session on a directory task (owner 2026-12-22): the task is a directory level (a directory task, or a task with folders beneath it).
// Starting a session on it runs IN that directory and the task counts as a project from then on (rule D): no second folder, nothing nested,
// the tree and the folders still agree (treeCheck), it counts against maxProjects and never against maxTodos, and a rename / move of it moves
// the folders beneath as for any project.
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
const A = await import('../../server/lib/allTasks.js');
const C = await import('../../server/lib/caps.js');
const fd = await startFakeDocker();
let app, ca, ag, a, ws;
before(async () => { app = await makeApp(); });
after(async () => { await app.close(); await fd.close(); });
beforeEach(async () => {
  for (const t of ['task_dir', 'post_kv', 'posts']) D.run(`DELETE FROM ${t}`);
  a = await addUser({ role: 'admin' }); ca = client(app, await sessionFor(a));
  (await import('../../server/lib/tiers.js')).setTier(a.id, 'unlimited');
  fd.reset(); (await import('../../server/lib/runtime/index.js')).resetCache(); process.env.MAM_RUNTIME = 'docker';
  fd.seed(`mam-sandbox-u${a.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(a.id) }, ip: '127.0.0.1' });
  ws = fakeWorkspace();
  ag = fakeAgent({ ops: (op, args) => ws.ops(op, args) }).install();
});
afterEach(() => { resetAgent(); });
const base = '/api/bp/v1';
const mk = (title, parent) => P.createPost(a.id, 'todo', { title, parent: parent || 0, status: 'publish', content: 'notes' });
const proj = (title, path, parent) => { const t = mk(title, parent); D.run('INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (:id, :uid, :p, 0, 0)', { id: t.id, uid: a.id, p: path }); ws.add(path + '/README.md'); return t; };
const dir = (id) => D.get('SELECT full_path FROM task_dir WHERE todo = :id', { id })?.full_path;
const nTasks = () => D.get("SELECT COUNT(*) AS n FROM posts WHERE user_id = :uid AND type = 'todo' AND status != 'trash'", { uid: a.id }).n;
const dirTask = (name) => D.all("SELECT p.id FROM posts p JOIN post_kv k ON k.post_id = p.id AND k.key = '_dir_name' WHERE p.user_id = :uid", { uid: a.id }).map((r) => r.id).find((id) => P.getMeta(id, F.DIR_NAME_KEY, '') === name);
const clean = (why = '') => assert.deepEqual(T.treeCheck(a.id), [], `tree-check ${why}`);
function seed() {
  const s = { x: proj('X', 'the-dir/x'), y: proj('Y', 'the-dir/y'), z: proj('Z', 'the-dir/sub/z') };
  T.treeFromPaths(a.id);
  s.A = { id: dirTask('the-dir') }; s.B = { id: dirTask('sub') };
  assert.ok(s.A.id && s.B.id);
  clean('after the pass');
  return s;
}

test('a directory task takes its directory as its folder: no second folder, no new task, tree-check clean, a project once a session started', async () => {
  const s = seed();
  const before = nTasks(), opsBefore = ag.opsCalls.filter((c) => c.op === 'project_create').length;
  assert.deepEqual(A.projectFacts(s.A.id), { project: false, had_session: false, paused: false });
  let r = await ca('POST', `${base}/todo/${s.A.id}/folder`);
  assert.deepEqual([r.status, r.body.full_path, r.body.created, r.body.project_id], [200, 'the-dir', true, -s.A.id]);
  assert.equal(dir(s.A.id), 'the-dir');
  assert.equal(nTasks(), before, 'no task was made');
  assert.equal(P.getMeta(s.A.id, F.DIR_NAME_KEY, ''), '', 'no longer a directory task: its folder is its name');
  assert.equal(ag.opsCalls.filter((c) => c.op === 'project_create').length, opsBefore, 'nothing was written into the directory (no git init, no scaffold)');
  assert.deepEqual([dir(s.x.id), dir(s.z.id)], ['the-dir/x', 'the-dir/sub/z'], 'the projects beneath stay where they are');
  clean('after the directory got its folder');
  assert.deepEqual(ag.opsCalls.filter((c) => c.op === 'project_trust').map((c) => c.args.fullPath), ['the-dir'], "Claude's trust question is pre-answered for the directory, once");
  // asked again: the same answer, nothing more made
  r = await ca('POST', `${base}/todo/${s.A.id}/folder`);
  assert.deepEqual([r.status, r.body.full_path, r.body.created], [200, 'the-dir', false]);
  // it holds a folder but is not a project until a session started in it (rule D)
  assert.deepEqual(A.projectFacts(s.A.id), { project: false, had_session: false, paused: false });
  r = await ca('POST', `${base}/claw/start`, { project: 'the-dir', host: 'sandbox' });
  assert.deepEqual([r.status, r.body.cwd], [200, '/home/mam/projects/the-dir']);
  assert.deepEqual(A.projectFacts(s.A.id), { project: true, had_session: true, paused: false });
  assert.equal(nTasks(), before);
  clean('after the session started');
});

test('a task with folders beneath it (not marked as a directory task) takes its directory the same way; an inner directory task too', async () => {
  const s = seed();
  const holder = mk('Holder'); proj('Inner', 'holder/inner', holder.id);
  clean();
  let r = await ca('POST', `${base}/todo/${holder.id}/folder`);
  assert.deepEqual([r.status, r.body.full_path], [200, 'holder']);
  r = await ca('POST', `${base}/todo/${s.B.id}/folder`);
  assert.deepEqual([r.status, r.body.full_path], [200, 'the-dir/sub'], 'the place the tree gives it, below its parent directory');
  assert.equal(dir(s.z.id), 'the-dir/sub/z');
  clean('both');
});

test('what it counts as: a project (maxProjects), never an open task (maxTodos); a full plan refuses it with the plan message', async () => {
  const s = seed();
  const was = C.capsOf(a.id);
  await ca('POST', `${base}/todo/${s.A.id}/folder`);
  const now = C.capsOf(a.id);
  assert.deepEqual([now.projects.used - was.projects.used, now.todos.used - was.todos.used], [1, 0]);
  // a plan with room for exactly the projects held now: the next directory is refused, nothing changes
  const T2 = await import('../../server/lib/tiers.js');
  process.env.MAM_TIERS = JSON.stringify({ low: { maxProjects: now.projects.used } });
  T2.setTier(a.id, 'low');
  const r = await ca('POST', `${base}/todo/${s.B.id}/folder`);
  assert.deepEqual([r.status, r.body.code], [409, 'mam_tier_projects']);
  assert.equal(dir(s.B.id), undefined);
  assert.equal(P.getMeta(s.B.id, F.DIR_NAME_KEY, ''), 'sub', 'still a directory task');
  delete process.env.MAM_TIERS; T2.setTier(a.id, 'unlimited');
  clean();
});

test('a rename of a directory task that became a project moves its folder and the folders beneath it; the tree and the folders agree', async () => {
  const s = seed();
  await ca('POST', `${base}/todo/${s.A.id}/folder`);
  await ca('POST', `${base}/claw/start`, { project: 'the-dir', host: 'sandbox' });
  let r = await ca('POST', `${base}/todo/${s.A.id}/rename`, { title: 'Alpha' });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_move_files']);
  assert.ok(r.body.folders.some((f) => f.from === 'the-dir' && f.to === 'alpha'), JSON.stringify(r.body.folders));
  r = await ca('POST', `${base}/todo/${s.A.id}/rename`, { title: 'Alpha', move_files: true, folders: r.body.folders });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([dir(s.A.id), dir(s.x.id), dir(s.z.id)], ['alpha', 'alpha/x', 'alpha/sub/z']);
  assert.deepEqual(A.projectFacts(s.A.id), { project: true, had_session: true, paused: false });
  clean('after the rename');
});

test('removing the project again leaves the directory task behind for the projects beneath it (the round trip)', async () => {
  const s = seed();
  await ca('POST', `${base}/todo/${s.A.id}/folder`);
  const R = await import('../../server/lib/registry.js');
  R.deleteEntry(a.id, 'the-dir');
  assert.equal(dir(s.A.id), undefined);
  assert.equal(P.getMeta(s.A.id, F.DIR_PIN_KEY, ''), 'the-dir', 'its directory name is pinned (a plain task is never made a free directory task: _dir_name)');
  assert.equal(P.getMeta(s.A.id, F.DIR_NAME_KEY, ''), '');
  clean('after the removal');
});
