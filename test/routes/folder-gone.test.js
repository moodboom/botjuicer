// A task whose folder was moved or renamed by hand says "this task's folder is gone" (owner 2026-12-22; lib/folderGone.js): the Files listing
// answers `gone`, a session start holds instead of making an empty folder, tree-check has a disk finding; the one action lets the task go of the
// dead folder so it can grow a new one. The task is never renamed from the folder and no other folder is adopted.
import { addUser, client, freshDb, makeApp, sessionFor, fakeAgent, resetAgent } from '../helpers.js';
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeDocker } from '../docker-fake.js';
import { fakeWorkspace } from '../fake-workspace.js';
await freshDb();
const P = await import('../../server/lib/posts.js');
const D = await import('../../server/lib/db.js');
const F = await import('../../server/lib/folderMove.js');
const G = await import('../../server/lib/folderGone.js');
const T = await import('../../server/lib/treePaths.js');
const fd = await startFakeDocker();
let app, ca, ag, a, ws, asleep;
before(async () => { app = await makeApp(); });
after(async () => { await app.close(); await fd.close(); });
beforeEach(async () => {
  for (const t of ['task_dir', 'post_kv', 'posts', 'jobs']) D.run(`DELETE FROM ${t}`);
  D.run('DELETE FROM user_kv WHERE key = :k', { k: F.PENDING_KEY });
  a = await addUser(); ca = client(app, await sessionFor(a));
  (await import('../../server/lib/tiers.js')).setTier(a.id, 'unlimited');
  fd.reset(); (await import('../../server/lib/runtime/index.js')).resetCache(); process.env.MAM_RUNTIME = 'docker';
  fd.seed(`mam-sandbox-u${a.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(a.id) }, ip: '127.0.0.1' });
  process.env.MAM_CHAT_AUTH = 'member'; // the member's own workspace routes (the Files listing, a session start)
  ws = fakeWorkspace(); asleep = false;
  ag = fakeAgent({ ops: (op, args) => {
    if (asleep && op === 'project_relocate_status') return { ok: false, error: 'the workspace did not answer' };
    if (op === 'project_files') return ws.exists(args.fullPath) ? { ok: true, files: ['README.md'], truncated: false } : { ok: false, error: 'the project folder is not in your workspace yet' };
    return ws.ops(op, args);
  } }).install();
});
afterEach(() => { resetAgent(); delete process.env.MAM_CHAT_AUTH; });
const create = (b) => ca('POST', '/api/bp/v1/projects/create', b);
const row = (id) => D.get('SELECT * FROM posts WHERE id = :id', { id });
const dirOf = (id) => D.get('SELECT full_path FROM task_dir WHERE todo = :id', { id })?.full_path;
const mkProject = async (name, parent) => -(await create({ name, parent })).body.id;
const until = async (fn, ms = 4000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 25)); } return fn(); };
const lose = (path) => { for (const d of [...ws.disk]) if (d === path || d.startsWith(path + '/')) ws.disk.delete(d); }; // moved or renamed by hand

test('the Files listing of a task whose folder is gone says so (gone: true), and lists nothing; a folder that is there lists as before', async () => {
  const tid = await mkProject('Zed');
  let r = await ca('GET', '/api/bp/v1/projects/files?project=zed');
  assert.deepEqual([r.status, r.body.gone, r.body.files], [200, undefined, ['README.md']]);
  lose('zed');
  r = await ca('GET', '/api/bp/v1/projects/files?project=zed');
  assert.deepEqual([r.status, r.body.gone, r.body.files, r.body.message], [200, true, [], "This task's folder is gone (zed). It may have been moved or renamed outside the app."]);
  assert.equal(row(tid).title, 'Zed', 'the task is never renamed from the folder'); // and nothing was adopted: its path is as it was
  assert.equal(dirOf(tid), 'zed');
});

test('a session start in a registered folder that is gone is refused, not made empty; a folder that is there starts', async () => {
  await mkProject('Zed');
  lose('zed');
  const r = await ca('POST', '/api/bp/v1/claw/start', { project: 'zed', host: 'sandbox' });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_folder_gone']);
  assert.match(r.body.message, /^This task's folder is gone \(zed\)\. It may have been moved or renamed outside the app\./);
  const other = await ca('POST', '/api/bp/v1/claw/start', { project: 'not-registered', host: 'sandbox' });
  assert.notEqual(other.body.code, 'bp_folder_gone'); // a path that is no task's folder is not this rule's business
});

test('the one action: the task lets go of the dead folder (title, notes and children stay), then it grows a new one named from its title', async () => {
  const tid = await mkProject('Zed');
  P.updatePost(a.id, row(tid), { content: '<p>notes</p>' });
  D.run("INSERT INTO jobs (uid, project, name, cron, command, created_at, updated_at) VALUES (:u, 'zed', 'j', '0 9 * * *', 'true', 0, 0)", { u: a.id });
  let r = await ca('POST', `/api/bp/v1/todo/${tid}/folder/gone`);
  assert.equal(r.status, 409, 'the folder is there'); assert.equal(r.body.code, 'bp_folder_here');
  asleep = true;
  r = await ca('POST', `/api/bp/v1/todo/${tid}/folder/gone`);
  assert.equal(r.status, 503, 'not known while the workspace does not answer'); assert.equal(dirOf(tid), 'zed');
  asleep = false; lose('zed');
  r = await ca('POST', `/api/bp/v1/todo/${tid}/folder/gone`);
  assert.deepEqual([r.status, r.body.ok, r.body.path], [200, true, 'zed']);
  assert.deepEqual([row(tid).title, row(tid).status, dirOf(tid)], ['Zed', 'publish', undefined]);
  assert.match(row(tid).content, /notes/);
  assert.deepEqual([D.get('SELECT COUNT(*) AS n FROM jobs').n, D.get('SELECT enabled FROM jobs').enabled, r.body.jobs_off], [1, 0, 1], 'item 2: its jobs are KEPT and switched off (they cannot run without the folder), and the answer says so');
  assert.equal((await ca('POST', `/api/bp/v1/todo/${tid}/folder/gone`)).body.code, 'bp_no_folder');
  r = await ca('POST', `/api/bp/v1/todo/${tid}/folder`); // the page's own choice for a task without files
  assert.deepEqual([r.status, r.body.full_path, row(tid).title], [200, 'zed', 'Zed']);
  assert.deepEqual(T.treeCheck(a.id), []);
});

test('B2 a task with a project inside it: the folders inside the dead one are probed in the same call and go with it (jobs too); no _dir_name is written; the task then grows a NEW folder from its title', async () => {
  const outer = await mkProject('Outer');
  const inner = await mkProject('Inner', outer);
  assert.equal(dirOf(inner), 'outer/inner');
  D.run("INSERT INTO jobs (uid, project, name, cron, command, created_at, updated_at) VALUES (:u, 'outer/inner', 'j', '0 9 * * *', 'true', 0, 0)", { u: a.id });
  ws.disk.delete('outer/README.md'); // only the outer folder's own file is gone: the inner folder is still there, so outer still "exists" as a directory
  assert.equal((await G.foldersMissing(a.id, ['outer'])).size, 0);
  let r = await ca('POST', `/api/bp/v1/todo/${outer}/folder/gone`);
  assert.deepEqual([r.status, r.body.code], [409, 'bp_folder_here'], 'the folder is there after all');
  lose('outer/inner'); ws.disk.delete('outer/README.md'); ws.disk.add('outer/README.md'); // outer's own file is back, inner is lost: outer is not gone
  assert.equal((await ca('POST', `/api/bp/v1/todo/${outer}/folder/gone`)).body.code, 'bp_folder_here');
  lose('outer'); // everything
  r = await ca('POST', `/api/bp/v1/todo/${outer}/folder/gone`);
  assert.deepEqual([r.status, r.body.ok, r.body.forgotten], [200, true, 1], JSON.stringify(r.body));
  assert.deepEqual([dirOf(outer), dirOf(inner)], [undefined, undefined], 'the dead folder and the one inside it are forgotten');
  assert.equal(P.getMeta(outer, F.DIR_NAME_KEY, ''), '', 'a plain task is never made a free directory task');
  assert.equal(P.getMeta(outer, F.DIR_PIN_KEY, ''), '');
  assert.deepEqual([D.get('SELECT COUNT(*) AS n FROM jobs').n, D.get('SELECT COUNT(*) AS n FROM jobs WHERE enabled = 1').n, r.body.jobs_off], [1, 0, 1], 'item 2: the job of the inner folder is kept, switched off');
  assert.deepEqual([row(outer).title, row(inner).title, row(outer).status], ['Outer', 'Inner', 'publish']);
  r = await ca('POST', `/api/bp/v1/todo/${outer}/folder`); // a terminal / an attachment: the folder comes from the TITLE, the dead path is not adopted again
  assert.deepEqual([r.status, r.body.full_path, r.body.directory], [200, 'outer', undefined], JSON.stringify(r.body));
  assert.ok(ws.exists('outer'), 'a new folder, made fresh');
  assert.deepEqual(T.treeCheck(a.id), []);
});

test('B2 a task whose child folder is registered elsewhere keeps being its directory (pinned), and a deleted project does not become a directory task (registry)', async () => {
  const R = await import('../../server/lib/registry.js');
  const outer = await mkProject('Outer');
  const kid = await mkProject('Kid', outer);
  lose('outer/kid');
  D.run("UPDATE task_dir SET full_path = 'elsewhere/kid' WHERE todo = :k", { k: kid }); ws.add('elsewhere/kid/README.md'); // the child's folder lives outside the dead one
  lose('outer');
  const r = await ca('POST', `/api/bp/v1/todo/${outer}/folder/gone`);
  assert.deepEqual([r.status, r.body.forgotten], [200, 0], JSON.stringify(r.body));
  assert.equal(dirOf(kid), 'elsewhere/kid');
  assert.equal(P.getMeta(outer, F.DIR_NAME_KEY, ''), '', 'never _dir_name');
  assert.equal(P.getMeta(outer, F.DIR_PIN_KEY, ''), 'elsewhere', 'its directory is pinned where its child really is');
  // registry.deleteEntry: a project with folders beneath it is archived with a pin, not a directory name
  const two = await mkProject('Two'); await mkProject('Under', two);
  R.deleteEntry(a.id, 'two');
  assert.equal(P.getMeta(two, F.DIR_NAME_KEY, ''), ''); assert.equal(P.getMeta(two, F.DIR_PIN_KEY, ''), 'two');
});

test('B1 a folder move that is still pending: the Files view, the action, the clone and a session start refuse (409, plain words); the reconcile runs first and the folder is looked at again', async () => {
  const tid = await mkProject('Zed');
  D.run("INSERT INTO jobs (uid, project, name, cron, command, created_at, updated_at) VALUES (:u, 'zed', 'j', '0 9 * * *', 'true', 0, 0)", { u: a.id });
  // an interrupted rename zed -> beta: the folder is at beta, the record is at zed (the op's journal is not reachable: nothing settles it)
  lose('zed'); ws.add('beta/README.md');
  D.setUserKv(a.id, F.PENDING_KEY, [{ id: 'x-1', moves: [{ from: 'zed', to: 'beta' }], ids: [tid], at: 1 }]);
  ag.set({ ops: (op, args) => (op === 'project_relocate_status' && args.id === 'x-1' ? { ok: false, error: 'the workspace did not answer' } : op === 'project_files' ? (ws.exists(args.fullPath) ? { ok: true, files: ['README.md'] } : { ok: false, error: 'the project folder is not in your workspace yet' }) : ws.ops(op, args)) });
  const words = /earlier move of this folder has not finished/;
  let r = await ca('GET', '/api/bp/v1/projects/files?project=zed');
  assert.deepEqual([r.status, r.body.code], [409, 'bp_move_pending']); assert.match(r.body.message, words);
  r = await ca('POST', `/api/bp/v1/todo/${tid}/folder/gone`);
  assert.deepEqual([r.status, r.body.code], [409, 'bp_move_pending']); assert.match(r.body.message, words);
  assert.equal(dirOf(tid), 'zed', 'the record stays'); assert.equal(D.get('SELECT COUNT(*) AS n FROM jobs').n, 1, 'and so do the jobs');
  r = await ca('POST', `/api/bp/v1/todo/${tid}/folder/clone`);
  assert.deepEqual([r.status, r.body.code], [409, 'bp_move_pending']);
  r = await ca('POST', '/api/bp/v1/claw/start', { project: 'zed', host: 'sandbox' });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_move_pending']); assert.equal(ws.clones.length, 0);
  // the workspace answers again: the reconcile puts the folder back (beta -> zed) and the folder is there: nothing is forgotten
  ag.set({ ops: (op, args) => (op === 'project_files' ? (ws.exists(args.fullPath) ? { ok: true, files: ['README.md'] } : { ok: false, error: 'the project folder is not in your workspace yet' }) : ws.ops(op, args)) });
  r = await ca('GET', '/api/bp/v1/projects/files?project=zed');
  assert.deepEqual([r.status, r.body.gone, r.body.files], [200, undefined, ['README.md']], JSON.stringify(r.body));
  assert.ok(ws.exists('zed') && !ws.exists('beta') && !F.hasPending(a.id), 'the interrupted move was put back first');
  r = await ca('POST', `/api/bp/v1/todo/${tid}/folder/gone`);
  assert.equal(r.body.code, 'bp_folder_here');
});

test('B1 the op says busy (a move or its recovery runs): a missing folder is not believed', async () => {
  const tid = await mkProject('Zed'); lose('zed');
  ag.set({ ops: (op, args) => (op === 'project_relocate_status' ? { ...ws.ops(op, args), busy: true } : op === 'project_files' ? { ok: false, error: 'the project folder is not in your workspace yet' } : ws.ops(op, args)) });
  assert.equal(await G.foldersMissing(a.id, ['zed']), null, 'unknown (tree-check)');
  for (const [m, u] of [['POST', `/api/bp/v1/todo/${tid}/folder/gone`], ['POST', `/api/bp/v1/todo/${tid}/folder/clone`], ['GET', '/api/bp/v1/projects/files?project=zed'], ['POST', '/api/bp/v1/claw/start']]) {
    const r = await ca(m, u, m === 'POST' && u.endsWith('start') ? { project: 'zed', host: 'sandbox' } : undefined);
    assert.deepEqual([r.status, r.body.code], [409, 'bp_move_pending'], u);
  }
  assert.equal(dirOf(tid), 'zed');
});

test('foldersMissing / goneFolders (tree-check\'s disk finding): the missing ones; null while the workspace does not answer', async () => {
  const a1 = await mkProject('One'), a2 = await mkProject('Two');
  lose('two');
  assert.deepEqual([...await G.foldersMissing(a.id, ['one', 'two'])], ['two']);
  assert.deepEqual((await G.goneFolders(a.id)).map((g) => [g.id, g.title, g.path]), [[a2, 'Two', 'two']]);
  assert.deepEqual(G.goneLines(await G.goneFolders(a.id)), [`  #${a2} "Two": This task's folder is gone (two). It may have been moved or renamed outside the app.`]);
  asleep = true;
  assert.equal(await G.foldersMissing(a.id, ['two']), null);
  assert.equal(await G.goneFolders(a.id), null);
  void a1;
});

test('A6 a project with a repository address and no folder is "not cloned yet", never "gone": the Files listing says so with ONE action; a session start NEVER clones, it refuses (bp_not_cloned)', async () => {
  const R = await import('../../server/lib/registry.js');
  const tid = await mkProject('Zed');
  R.upsertEntry(a.id, 'zed', { remote: 'https://example.com/me/zed.git' });
  lose('zed');
  let r = await ca('GET', '/api/bp/v1/projects/files?project=zed');
  assert.deepEqual([r.status, r.body.gone, r.body.not_cloned, r.body.files, r.body.message], [200, undefined, true, [], 'This project\u2019s files are not in your workspace yet. They may also have been moved or renamed outside the app.']);
  r = await ca('POST', '/api/bp/v1/claw/start', { project: 'zed', host: 'sandbox' });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_not_cloned'], JSON.stringify(r.body));
  assert.match(r.body.message, /files are not in your workspace yet/); assert.match(r.body.message, /Files/);
  assert.ok(!ws.exists('zed') && ws.clones.length === 0, 'the start cloned nothing: a folder moved by hand (site -> site-old) must not get a fresh clone at its place');
  r = await ca('POST', `/api/bp/v1/todo/${tid}/folder/clone`);
  assert.deepEqual([r.status, r.body.cloning], [200, true], JSON.stringify(r.body));
  assert.ok(await until(() => ws.exists('zed')), 'the one action clones it (in the background)');
  assert.ok(await until(() => G.cloneStateOf(a.id, 'zed') === null), 'and the state is over');
  assert.equal(dirOf(tid), 'zed'); assert.equal(row(tid).title, 'Zed');
  r = await ca('POST', `/api/bp/v1/todo/${tid}/folder/clone`);
  assert.deepEqual([r.status, r.body.cloned, r.body.cloning], [200, false, undefined], 'a folder that is there is left alone');
  const plain = await mkProject('Plain'); lose('plain');
  r = await ca('POST', `/api/bp/v1/todo/${plain}/folder/clone`);
  assert.deepEqual([r.status, r.body.code], [409, 'bp_no_remote']);
  r = await ca('POST', '/api/bp/v1/claw/start', { project: 'plain', host: 'sandbox' });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_folder_gone'], 'no address: gone');
});

test('A7 a local-only folder deleted by hand is "gone", never offered the clone of an unrelated connected GitHub repository with the same path', async () => {
  const R = await import('../../server/lib/registry.js');
  const tid = await mkProject('Website', 0); R.upsertEntry(a.id, 'website', {}); // (a registered folder without an address)
  lose('website');
  assert.equal(await G.cloneAddress(a.id, 'website'), '');
  const r = await ca('GET', '/api/bp/v1/projects/files?project=website');
  assert.deepEqual([r.status, r.body.gone, r.body.not_cloned], [200, true, undefined]);
  assert.match(G.goneLines([{ id: tid, title: 'Website', path: 'website', remote: '' }])[0], /folder is gone/);
  assert.match(G.goneLines((await G.goneFolders(a.id)))[0], /folder is gone/, 'tree-check and the Files route agree');
});

test('item 3 the clone runs OUTSIDE the move lock: the request answers at once, the state is kept per member and path (a second tab and a reload find it, nothing starts twice), the Files answer polls it, a failure shows git\'s words', async () => {
  const R = await import('../../server/lib/registry.js');
  const tid = await mkProject('Zed');
  R.upsertEntry(a.id, 'zed', { remote: 'https://example.com/me/zed.git' });
  lose('zed');
  const release = ws.holdClone();
  const url = `/api/bp/v1/todo/${tid}/folder/clone`;
  const t0 = Date.now();
  const first = await ca('POST', url);
  assert.deepEqual([first.status, first.body.cloning, typeof first.body.started], [200, true, 'number'], JSON.stringify(first.body));
  assert.ok(Date.now() - t0 < 2000, 'answered at once, not after the transfer');
  assert.ok(await until(() => ws.clones.length === 1));
  const second = await ca('POST', url);
  assert.deepEqual([second.body.cloning, second.body.started], [true, first.body.started], 'a second tab finds it running');
  assert.equal(ws.clones.length, 1, 'never started twice');
  let r = await ca('GET', '/api/bp/v1/projects/files?project=zed');
  assert.deepEqual([r.body.not_cloned, r.body.cloning, r.body.message], [true, true, 'Cloning\u2026'], 'the Files answer (a page reload finds it too)');
  // the move lock is free meanwhile: a folder move of another task goes through
  const other = await mkProject('Other');
  assert.equal((await ca('POST', `/api/bp/v1/todo/${other}/rename`, { title: 'Other Two', move_files: true })).status, 200, 'the member\'s move lock is not held by the clone');
  release();
  assert.ok(await until(() => ws.exists('zed') && G.cloneStateOf(a.id, 'zed') === null));
  r = await ca('GET', '/api/bp/v1/projects/files?project=zed');
  assert.deepEqual([r.body.not_cloned, r.body.files], [undefined, ['README.md']]);
  // a failing clone: the state says so with git's words, the record stays, Clone it starts again
  lose('zed'); ws.failClone('Permission denied (publickey)');
  assert.equal((await ca('POST', url)).body.cloning, true);
  assert.ok(await until(() => G.cloneStateOf(a.id, 'zed')?.state === 'failed'));
  r = await ca('GET', '/api/bp/v1/projects/files?project=zed');
  assert.deepEqual([r.body.not_cloned, r.body.cloning, /could not be cloned/.test(r.body.clone_error)], [true, undefined, true], JSON.stringify(r.body));
  assert.equal(dirOf(tid), 'zed', 'the record stays');
  assert.equal((await ca('POST', url)).body.cloning, true, 'again');
  assert.ok(await until(() => ws.exists('zed')));
  const call = ag.opsCalls.filter((c) => c.op === 'project_clone' && !c.args.probe).at(-1);
  assert.ok(call.timeout_s >= 300, 'its own, longer budget: ' + call.timeout_s);
});

test('item 12 a clone whose call failed while the op still runs is not "failed": the workspace is asked (probe) until it is over, and a clone that landed is a success', async () => {
  const R = await import('../../server/lib/registry.js');
  const G2 = await import('../../server/lib/folderGone.js');
  G2.cloneTuning.pollMs = 20; G2.cloneTuning.maxMs = 2000;
  const tid = await mkProject('Zed'); R.upsertEntry(a.id, 'zed', { remote: 'https://example.com/me/zed.git' }); lose('zed');
  let probes = 0;
  ag.set({ ops: (op, args) => {
    if (op === 'project_clone' && args.probe) { probes++; if (probes === 3) ws.add('zed/README.md'); return { ok: true, present: ws.exists('zed'), running: !ws.exists('zed') }; }
    if (op === 'project_clone') return { ok: false, error: 'The sandbox exec channel timed out.' };
    if (op === 'project_files') return ws.exists(args.fullPath) ? { ok: true, files: ['README.md'] } : { ok: false, error: 'the project folder is not in your workspace yet' };
    return ws.ops(op, args);
  } });
  assert.equal((await ca('POST', `/api/bp/v1/todo/${tid}/folder/clone`)).body.cloning, true);
  assert.ok(await until(() => ws.exists('zed') && G2.cloneStateOf(a.id, 'zed') === null), 'watched until it landed: a success, not a failure');
  assert.ok(probes >= 3 && dirOf(tid) === 'zed');
  G2.cloneTuning.pollMs = 5000; G2.cloneTuning.maxMs = 12 * 60 * 1000;
});

test('item 4 a pending move blocks only the folders it touches; the refusal carries reconcile\'s own reason', async () => {
  const one = await mkProject('One'), two = await mkProject('Two'); lose('one'); lose('two');
  D.setUserKv(a.id, F.PENDING_KEY, [{ id: 'x-9', moves: [{ from: 'two', to: 'beta' }], ids: [two], at: 1 }]);
  ag.set({ ops: (op, args) => (op === 'project_relocate_status' && args.id === 'x-9' ? { ok: false, error: 'workspace journal unreadable' } : op === 'project_files' ? { ok: false, error: 'the project folder is not in your workspace yet' } : ws.ops(op, args)) });
  let r = await ca('POST', `/api/bp/v1/todo/${one}/folder/gone`);
  assert.deepEqual([r.status, r.body.ok], [200, true], 'a pending move of "two" does not block "one"');
  r = await ca('POST', `/api/bp/v1/todo/${two}/folder/gone`);
  assert.deepEqual([r.status, r.body.code], [409, 'bp_move_pending']); assert.match(r.body.message, /workspace journal unreadable/, 'reconcile\'s own reason is shown');
  assert.equal(dirOf(two), 'two');
});

test('item 2 the notice before the press says how many folders of tasks inside it are gone too', async () => {
  const outer = await mkProject('Outer'); await mkProject('A', outer); await mkProject('B', outer);
  lose('outer');
  const r = await ca('GET', '/api/bp/v1/projects/files?project=outer');
  assert.deepEqual([r.body.gone, r.body.inner_gone], [true, 2]);
  assert.match(r.body.message, /2 folders of tasks inside it are gone too\.$/);
  const one = await mkProject('Solo'); await mkProject('Kid', one); lose('solo');
  assert.match((await ca('GET', '/api/bp/v1/projects/files?project=solo')).body.message, /1 folder of a task inside it is gone too\.$/);
});
