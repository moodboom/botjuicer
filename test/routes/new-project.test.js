// A new project asks for a NAME and a PARENT task (owner 2026-12-22): the title is the typed name, the folder is generated from it by the grow
// rule (<the parent's place>/growSlug(title), -N when taken); a title that is a folder's name holds no "/" (a plain task may keep it).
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
const fd = await startFakeDocker();
let app, ca, ag, a, ws, cloneFails;
before(async () => { app = await makeApp(); });
after(async () => { await app.close(); await fd.close(); });
beforeEach(async () => {
  for (const t of ['task_dir', 'post_kv', 'posts']) D.run(`DELETE FROM ${t}`);
  a = await addUser(); ca = client(app, await sessionFor(a));
  (await import('../../server/lib/tiers.js')).setTier(a.id, 'unlimited');
  fd.reset(); (await import('../../server/lib/runtime/index.js')).resetCache(); process.env.MAM_RUNTIME = 'docker';
  fd.seed(`mam-sandbox-u${a.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(a.id) }, ip: '127.0.0.1' });
  ws = fakeWorkspace(); cloneFails = false;
  ag = fakeAgent({ ops: (op, args) => {
    if (op === 'project_clone') { if (cloneFails) return { ok: false, error: 'Permission denied (publickey)' }; ws.add(args.fullPath + '/README.md'); return { ok: true, cloned: true }; }
    if (op === 'project_files') return ws.exists(args.fullPath) ? { ok: true, files: ['README.md'] } : { ok: false, error: 'the project folder is not in your workspace yet' };
    if (op === 'repo_check') return { ok: true, reachable: false, error: 'no route to host' };
    return ws.ops(op, args);
  } }).install();
});
afterEach(() => { resetAgent(); });
const create = (b) => ca('POST', '/api/bp/v1/projects/create', b);
const mk = (title, parent) => P.createPost(a.id, 'todo', { title, parent: parent || 0, status: 'publish', content: 'notes' });
const row = (id) => D.get('SELECT * FROM posts WHERE id = :id', { id });
const dirOf = (id) => D.get('SELECT full_path FROM task_dir WHERE todo = :id', { id })?.full_path;
const byPath = (fp) => D.get('SELECT p.* FROM task_dir d JOIN posts p ON p.id = d.todo WHERE d.full_path = :fp', { fp });
const taskId = (r) => -r.body.id;
const until = async (fn, ms = 4000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 25)); } return fn(); };
const untilFail = async (path) => until(async () => (await import('../../server/lib/folderGone.js')).cloneStateOf(a.id, path)?.state === 'failed');
const clean = () => assert.deepEqual(T.treeCheck(a.id), []);

test('the title is the typed name exactly, the folder is generated from it at the top level; the README and CLAUDE.md carry the typed name', async () => {
  const r = await create({ name: '  My   Great App! ', parent: 0 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.full_path, 'my-great-app');
  assert.equal(r.body.title, 'My Great App!');
  assert.equal(row(taskId(r)).title, 'My Great App!');
  assert.equal(row(taskId(r)).parent_id, null);
  const files = ag.opsCalls.filter((c) => c.op === 'project_create').at(-1).args.files;
  assert.match(files['README.md'], /^# My Great App!\n/);
  assert.match(files['CLAUDE.md'], /^# My Great App!\n/);
  assert.equal(R.getEntry(a.id, 'my-great-app').display_name, 'My Great App!');
  clean();
});

test('the folder goes under the parent task\'s place; a taken name gets the next -N and keeps its title; a project can be the parent', async () => {
  const work = mk('Work'), side = mk('Side Things', work.id);
  let r = await create({ name: 'App One', parent: side.id });
  assert.deepEqual([r.status, r.body.full_path, r.body.title], [200, 'work/side-things/app-one', 'App One']);
  assert.equal(row(taskId(r)).parent_id, side.id);
  r = await create({ name: 'App One', parent: side.id });
  assert.deepEqual([r.body.full_path, r.body.title], ['work/side-things/app-one-2', 'App One']);
  const first = byPath('work/side-things/app-one');
  r = await create({ name: 'Inner Tool', parent: first.id }); // a project is a parent like any task
  assert.equal(r.body.full_path, 'work/side-things/app-one/inner-tool');
  r = await create({ name: 'Other' }); // no parent = the top level
  assert.equal(r.body.full_path, 'other');
  clean();
});

test('a folder that is on disk already is never taken: the next name is tried; a failing op leaves nothing behind', async () => {
  ws.add('taken/README.md');
  let r = await create({ name: 'Taken' });
  assert.equal(r.body.full_path, 'taken-2');
  const before = D.get('SELECT COUNT(*) AS n FROM posts').n;
  ag.set({ ops: (op, args) => (op === 'project_create' ? { ok: false, error: 'disk full' } : ws.ops(op, args)) });
  r = await create({ name: 'Never' });
  assert.notEqual(r.status, 200);
  assert.equal(D.get('SELECT COUNT(*) AS n FROM posts').n, before, 'the new task goes again');
  assert.equal(D.get("SELECT COUNT(*) AS n FROM task_dir WHERE full_path = 'never'").n, 0);
});

test('a parent that is not one of the member\'s tasks is refused; so is an empty name; a trashed parent too', async () => {
  const other = await addUser(); const foreign = P.createPost(other.id, 'todo', { title: 'Theirs', status: 'publish' });
  for (const parent of [foreign.id, 987654, 'x']) assert.equal((await create({ name: 'A', parent })).status, 400, String(parent));
  assert.equal((await create({ name: '   ' })).status, 400);
  const gone = mk('Gone'); D.run("UPDATE posts SET status = 'trash' WHERE id = :id", { id: gone.id });
  assert.equal((await create({ name: 'A', parent: gone.id })).status, 400);
  assert.equal(D.get('SELECT COUNT(*) AS n FROM task_dir').n, 0);
});

test('clone: the title is the typed name, the folder comes from it, the remote is the clone address; a failed clone leaves no task, no row', async () => {
  const url = 'git@github.com:octo/support-desk-chatbot.git';
  let r = await create({ name: 'Support Desk Chatbot', clone_url: url }); // the page pre-fills humanName(repo); no parent = the top level (no folder named after the GitHub owner)
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.full_path, r.body.title, r.body.cloning], ['support-desk-chatbot', 'Support Desk Chatbot', true]);
  assert.ok(await until(() => ws.exists('support-desk-chatbot')), 'the clone ran in the background');
  assert.equal(R.getEntry(a.id, 'support-desk-chatbot').remote, url);
  const tr = ag.opsCalls.filter((c) => c.op === 'project_clone' && !c.args.probe).at(-1).args;
  assert.deepEqual([tr.fullPath, tr.cloneUrl], ['support-desk-chatbot', url]);
  assert.equal(ag.opsCalls.filter((c) => c.op === 'project_create').length, 0, 'a clone is not scaffolded');
  const work = mk('Work');
  r = await create({ name: 'The Chatbot', clone_url: url, parent: work.id });
  assert.deepEqual([r.body.full_path, r.body.title], ['work/the-chatbot', 'The Chatbot']);
  // a failing clone (item 3): the create answers when the task exists; the clone fails in the background and the task STAYS with its remote and the not-cloned notice
  cloneFails = true;
  r = await create({ name: 'Broken', clone_url: url });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual([r.body.cloning, r.body.cloned], [true, false]);
  assert.ok(await untilFail('broken'), 'the failure is the member\'s state');
  process.env.MAM_CHAT_AUTH = 'member'; // the member's own workspace routes (the Files listing)
  const fl = await ca('GET', '/api/bp/v1/projects/files?project=broken'); delete process.env.MAM_CHAT_AUTH;
  assert.deepEqual([fl.body.not_cloned, fl.body.cloning, /Git said: no route to host/.test(fl.body.clone_error)], [true, undefined, true], JSON.stringify(fl.body));
  assert.ok(byPath('broken') && R.getEntry(a.id, 'broken').remote === url && !ws.exists('broken'), 'task and record stay, no folder');
  cloneFails = false;
  const again = await ca('POST', `/api/bp/v1/todo/${byPath('broken').id}/folder/clone`);
  assert.equal(again.body.cloning, true);
  assert.ok(await until(() => ws.exists('broken')), 'Clone it works again');
  assert.equal((await create({ name: 'Bad', clone_url: 'file:///etc' })).status, 422);
  clean();
});

test('the first steps and a promoted todo\'s chat still go with a new project; the tier\'s project cap is checked before anything is made', async () => {
  let r = await create({ name: 'Seeded', todo: '- [ ] first step\n- [ ] second step\n' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(D.all("SELECT title FROM posts WHERE parent_id = :id ORDER BY menu_order, id", { id: taskId(r) }).map((x) => x.title), ['first step', 'second step']);
  const keep = process.env.MAM_TIERS;
  process.env.MAM_TIERS = JSON.stringify({ low: { maxProjects: 1 } });
  try {
    (await import('../../server/lib/tiers.js')).setTier(a.id, 'low');
    const n = D.get('SELECT COUNT(*) AS n FROM posts').n;
    r = await create({ name: 'Over the cap' });
    assert.deepEqual([r.status, r.body.code], [409, 'mam_tier_projects']);
    assert.equal(D.get('SELECT COUNT(*) AS n FROM posts').n, n);
  } finally { if (keep === undefined) delete process.env.MAM_TIERS; else process.env.MAM_TIERS = keep; (await import('../../server/lib/tiers.js')).setTier(a.id, 'unlimited'); }
});

test('adopting an existing folder by path (cli, tests): the project is titled humanName(leaf), never the raw slug; directory tasks too', async () => {
  let r = await create({ name: 'whatever', folder: 'work/old-things' }); // the caller names a folder: the folder is work/old-things/whatever
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.title, 'Whatever');
  assert.equal(byPath('work/old-things/whatever').title, 'Whatever');
  const work = D.get("SELECT p.* FROM post_kv k JOIN posts p ON p.id = k.post_id WHERE k.key = '_dir_name' AND k.value LIKE '%work%'");
  assert.equal(work.title, 'Work');
  assert.equal(D.get("SELECT p.title FROM post_kv k JOIN posts p ON p.id = k.post_id WHERE k.key = '_dir_name' AND k.value LIKE '%old-things%'").title, 'Old Things');
  assert.equal(P.getMeta(work.id, '_dir_name', ''), 'work', 'the exact directory stays in _dir_name');
  r = await ca('POST', '/api/bp/v1/projects/registry', { project: 'deep/er/thing-one' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(byPath('deep/er/thing-one').title, 'Thing One');
  assert.equal(R.getEntry(a.id, 'deep/er/thing-one').display_name, 'Thing One');
  clean();
});

test('a title may hold "/" (dates): create, rename, list, chat tool by title; the folder gets a dash', async () => {
  let r = await create({ name: '12/25 Dinner' });
  assert.deepEqual([r.status, r.body.full_path, r.body.title], [200, '12-25-dinner', '12/25 Dinner']);
  const tid = -r.body.id;
  assert.equal(row(tid).title, '12/25 Dinner');
  assert.equal(R.getEntry(a.id, '12-25-dinner').display_name, '12/25 Dinner');
  const t = (await ca('GET', '/api/bp/v1/projects/tree')).body;
  assert.equal(t.projects.find((p) => p.full_path === '12-25-dinner').name, '12/25 Dinner');
  // renamed to another date: the slug changes, so it asks first (the folder follows), and the title keeps its slash
  r = await ca('POST', `/api/bp/v1/todo/${tid}/rename`, { title: '12/26 Dinner' });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_move_files']);
  r = await ca('POST', `/api/bp/v1/todo/${tid}/rename`, { title: '12/26 Dinner', move_files: true, folders: [{ from: '12-25-dinner', to: '12-26-dinner' }] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([row(tid).title, dirOf(tid)], ['12/26 Dinner', '12-26-dinner']);
  r = await ca('POST', `/api/bp/v1/todo/${tid}/rename`, { title: '12 / 26 dinner!' }); // the same folder name: no folder moves
  assert.deepEqual([r.status, row(tid).title], [200, '12 / 26 dinner!']);
  // the chat tool finds the project by its title
  const Tl = await import('../../server/chat/tools.js');
  assert.match(await Tl.projectStepAdd(a.id, '12 / 26 DINNER!', 'buy wine'), /^Added step \d+ to 12 \/ 26 dinner!: buy wine/);
  assert.match(await Tl.projectList(a.id), /12 \/ 26 dinner! \(path: 12-26-dinner\)/);
  // a plain task keeps it too, and gets the same folder name later
  const plain = mk('12/25 dinner');
  r = await ca('POST', `/api/bp/v1/todo/${plain.id}/folder`);
  assert.deepEqual([r.status, r.body.full_path, row(plain.id).title], [200, '12-25-dinner', '12/25 dinner']);
  // a child project under a task whose title has a slash: the parent's place is its slug
  const slashy = mk('A/B parent');
  r = await create({ name: 'Child', parent: slashy.id });
  assert.deepEqual([r.status, r.body.full_path], [200, 'a-b-parent/child']);
  clean();
});

test('a project that was archived and comes back keeps its title; a folder with no task left is titled humanName(leaf)', async () => {
  const e = R.upsertEntry(a.id, 'arch/zed-app', {});
  assert.equal(row(e.id).title, 'Zed App');
  R.upsertEntry(a.id, 'arch/zed-app', { display_name: 'ZED app!' }); // the same folder name in other letters
  P.createPost(a.id, 'todo', { title: 'a step', parent: e.id, status: 'publish' }); // the task holds something: it stays when the folder is removed
  assert.equal(R.deleteEntry(a.id, 'arch/zed-app'), true);
  const back = R.upsertEntry(a.id, 'arch/zed-app', {}); // an older archive carries no name
  assert.equal(back.id, e.id);
  assert.equal(back.display_name, 'ZED app!');
  const again = R.upsertEntry(a.id, 'arch/zed-app', { display_name: 'ZED app!' }); // the title the archive's record carries
  assert.equal(again.display_name, 'ZED app!');
  R.deleteEntry(a.id, 'arch/zed-app');
  D.run('DELETE FROM posts WHERE id = :id', { id: e.id });
  assert.equal(R.upsertEntry(a.id, 'arch/zed-app', {}).display_name, 'Zed App');
});

test('projects/tree: a folder level carries the task that stands for it, so "+ project" under it needs no path', async () => {
  const w = (await create({ name: 'Wide', parent: 0 })).body;
  const inner = (await create({ name: 'Inner', parent: -w.id })).body;
  assert.equal(inner.full_path, 'wide/inner');
  const t = (await ca('GET', '/api/bp/v1/projects/tree')).body;
  const g = t.groups.find((x) => x.full_path === 'wide');
  assert.deepEqual([g.task, g.task_title], [-w.id, 'Wide']);
});

void F;
