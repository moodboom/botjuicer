// sandbox/bin/mam-task end to end against a listening app (the steps routes of routes/calendar.js, lib/taskTree.js): the steps of the
// project a session runs in, the two seats' claims, the resume note of checkpoint and pickup; exit codes 0 / 1 / 2 / 3.
import { addUser, freshDb, makeApp } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const db = await freshDb();
const { calendarCredential } = await import('../../server/lib/chatd.js');
const R = await import('../../server/lib/registry.js');
const P = await import('../../server/lib/posts.js');
const C = await import('../../server/lib/caps.js');
const CLI = fileURLToPath(new URL('../../sandbox/bin/mam-task', import.meta.url));
let app, base, u, v, home, seat1, seat2, sub, other, root;
before(async () => {
  app = await makeApp(); await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${app.server.address().port}/api/bp/v1/calendar`;
  u = await addUser(); v = await addUser();
  home = mkdtempSync(join(tmpdir(), 'mam-task-'));
  seat1 = join(home, 'projects/grp/app'); sub = join(seat1, 'src/deep'); seat2 = join(home, '.local/share/mam/seats/2/grp/app'); other = join(home, 'projects/else');
  for (const d of [sub, seat2, other]) mkdirSync(d, { recursive: true });
  root = R.upsertEntry(u.id, 'grp/app', { display_name: 'The App' }).id;
  R.upsertEntry(v.id, 'grp/app', {});
});
after(async () => { await app.close(); rmSync(home, { recursive: true, force: true }); });
const mam = (args, o = {}) => new Promise((res) => {
  const c = execFile(process.execPath, [CLI, ...args], {
    cwd: o.cwd || seat1, timeout: 15000,
    env: { PATH: process.env.PATH, HOME: home, ...(o.env === null ? {} : { MAM_CALENDAR_URL: base, MAM_CALENDAR_CREDENTIAL: calendarCredential(u.id), MAM_CALENDAR_UID: String(u.id), ...(o.env || {}) }) },
  }, (e, stdout, stderr) => res({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, stdout, stderr }));
  c.stdin.end(o.stdin || '');
});
const idOf = (r) => Number(/#(\d+)/.exec(r.stdout)[1]);

test('mam-task: exit 2 without the env, outside a project, on bad usage; --help; --status names the project and the seat', async () => {
  let r = await mam(['list'], { env: null });
  assert.equal(r.code, 2); assert.match(r.stderr, /not available in this workspace/);
  r = await mam(['list'], { cwd: home });
  assert.equal(r.code, 2); assert.match(r.stderr, /inside one of your projects/);
  r = await mam(['list'], { cwd: other });
  assert.equal(r.code, 2); assert.match(r.stderr, /not one of your projects/);
  for (const args of [[], ['frob'], ['add'], ['show'], ['done', 'x'], ['change', '5'], ['add', 'x', '--bogus'], ['resume'], ['resume', 'set'], ['list', 'extra'], ['change', '5', '--prompt', '--no-prompt']]) {
    assert.equal((await mam(args)).code, 2, args.join(' '));
  }
  r = await mam(['--help']);
  assert.equal(r.code, 0); assert.match(r.stdout, /mam-task resume set/);
  assert.match((await mam(['--status'])).stdout, /project The App \(task #\d+, folder grp\/app\), seat 1/);
  assert.match((await mam(['--status'], { cwd: seat2 })).stdout, /seat 2/);
  assert.match((await mam(['--status'], { cwd: sub })).stdout, /project The App \(task #\d+, folder grp\/app\)/); // a sub-folder belongs to its project
});

test('mam-task: add, list as a tree, show with notes, change, done / reopen / wontdo; the steps are child tasks of the project', async () => {
  assert.match((await mam(['list'])).stdout, /no open steps/);
  const a = idOf(await mam(['add', 'first step', '--notes', 'line one\nline <two>']));
  const b = idOf(await mam(['add', 'second step']));
  const k = idOf(await mam(['add', 'a part', '--under', String(a), '--prompt']));
  const top = idOf(await mam(['add', 'urgent', '--top', '--notes', '-'], { stdin: 'from stdin' }));
  assert.equal(P.ownedPost(u.id, a, 'todo').parent_id, root);
  assert.equal(P.ownedPost(u.id, k, 'todo').parent_id, a);
  let r = await mam(['list']);
  assert.deepEqual(r.stdout.trim().split('\n'), [`project The App (task #${root}, folder grp/app)`, `#${top} [ ] urgent  (notes)`, `#${a} [ ] first step  (notes)`, `  #${k} [>] a part`, `#${b} [ ] second step`]);
  r = await mam(['show', String(a)]);
  assert.match(r.stdout, /line one\nline <two>/); assert.match(r.stdout, new RegExp(`  #${k} \\[>\\] a part`));
  assert.match((await mam(['show', String(top)])).stdout, /from stdin/);
  r = await mam(['change', String(b), '--title', 'second, renamed', '--under', String(a), '--notes', 'why']);
  assert.match(r.stdout, /changed #\d+ \[ \] second, renamed/);
  assert.equal(P.ownedPost(u.id, b, 'todo').parent_id, a);
  assert.equal((await mam(['change', String(a), '--under', String(k)])).code, 1); // under its own child: refused
  assert.equal(P.ownedPost(u.id, (await mam(['change', String(b), '--under', '0']), b), 'todo').parent_id, root);
  r = await mam(['done', `#${k}`]);
  assert.match(r.stdout, /done #\d+ \[x\] a part/);
  assert.deepEqual([P.ownedPost(u.id, k).status, Number(P.getMeta(k, '_todo_done'))], ['bp_archived', 1]);
  assert.doesNotMatch((await mam(['list'])).stdout, /a part/);
  assert.match((await mam(['list', '--all'])).stdout, new RegExp(`  #${k} \\[x\\] a part`));
  assert.match((await mam(['reopen', String(k)])).stdout, /open again #\d+ \[>\] a part/);
  assert.equal(P.ownedPost(u.id, k).status, 'publish');
  assert.match((await mam(['wontdo', String(top)])).stdout, /dropped #\d+ \[-\] urgent/);
  const j = JSON.parse((await mam(['list', '--json'])).stdout);
  assert.deepEqual([j.ok, j.project, j.steps.map((s) => s.title)], [true, 'grp/app', ['first step', 'second, renamed']]);
  assert.equal(C.openTodos(u.id), 0); // steps and the project's own task do not count against the plan limit
});

test('mam-task: a step outside this project is not there; another member is refused; an unreachable app exits 1', async () => {
  const mine = P.createPost(u.id, 'todo', { status: 'publish', title: 'a plain task' });
  const theirs = P.createPost(v.id, 'todo', { status: 'publish', title: 'theirs', parent: R.getEntry(v.id, 'grp/app').id });
  for (const id of [mine.id, theirs.id, root, 999999]) {
    const r = await mam(['done', String(id)]);
    assert.equal(r.code, 1, String(id)); assert.match(r.stderr, /No such step in this project/);
  }
  assert.equal((await mam(['add', 'x', '--under', String(mine.id)])).code, 1);
  let r = await mam(['list'], { env: { MAM_CALENDAR_CREDENTIAL: 'wrong' } });
  assert.equal(r.code, 1); assert.match(r.stderr, /bad credential/);
  r = await mam(['list'], { env: { MAM_CALENDAR_URL: 'http://127.0.0.1:9' } });
  assert.equal(r.code, 1); assert.match(r.stderr, /cannot reach the app/);
  assert.equal((await mam(['add', ' '])).code, 1);
});

test('mam-task: claim per seat (exit 3 + CLAIMED_BY for the other seat), unclaim, a finished step is released', async () => {
  const s = idOf(await mam(['add', 'shared step']));
  assert.match((await mam(['claim', String(s)], { cwd: seat2 })).stdout, /seat 2 has #\d+ \[ \] shared step {2}⚑ seat 2/);
  assert.equal((await mam(['claim', String(s)], { cwd: seat2 })).code, 0); // its own claim again: fine
  let r = await mam(['claim', String(s)]);
  assert.equal(r.code, 3); assert.match(r.stdout, /CLAIMED_BY=seat 2/);
  assert.match((await mam(['list'])).stdout, /shared step {2}⚑ seat 2/);
  await mam(['unclaim', String(s)]); // seat 1 cannot drop seat 2's claim
  assert.equal(P.getMeta(s, '_claim').seat, 2);
  await mam(['unclaim', String(s)], { cwd: seat2 });
  assert.equal(P.getMeta(s, '_claim', null), null);
  assert.equal((await mam(['claim', String(s)])).code, 0);
  await mam(['done', String(s)]);
  assert.equal(P.getMeta(s, '_claim', null), null);
});

test('mam-task resume: one note per seat, set replaces, take prints and clears, exit 3 when there is none', async () => {
  assert.equal((await mam(['resume', 'take'])).code, 3);
  await mam(['resume', 'set', 'status one. NEXT: do A.']);
  await mam(['resume', 'set', '-'], { stdin: 'status two.\nNEXT: do B.\n' });
  await mam(['resume', 'set', 'seat two note'], { cwd: seat2 });
  assert.match((await mam(['list'])).stdout, /a resume note is waiting: mam-task resume take/);
  assert.equal((await mam(['resume', 'show'])).stdout, 'status two.\nNEXT: do B.\n');
  let r = await mam(['resume', 'take']);
  assert.deepEqual([r.code, r.stdout], [0, 'status two.\nNEXT: do B.\n']);
  assert.equal((await mam(['resume', 'take'])).code, 3);
  r = await mam(['resume', 'take', '--json'], { cwd: seat2 });
  assert.deepEqual(JSON.parse(r.stdout), { ok: true, project: 'grp/app', resume: 'seat two note' });
  assert.deepEqual(db.all("SELECT COUNT(*) AS n FROM posts WHERE title LIKE '%status%'")[0].n, 0); // the note is not a task
});

test('mam-task move: before a sibling, --end, --under; the step is added as a session step; usage errors exit 2, a refusal exit 1', async () => {
  const a = idOf(await mam(['add', 'mv a'])), b = idOf(await mam(['add', 'mv b'])), c = idOf(await mam(['add', 'mv c']));
  assert.match((await mam(['move', String(c), '--before', String(a)])).stdout, /moved #\d+ \[ \] mv c/);
  const names = async () => JSON.parse((await mam(['list', '--json'])).stdout).steps.filter((s) => /^mv /.test(s.title));
  assert.deepEqual((await names()).map((s) => s.title), ['mv c', 'mv a', 'mv b']);
  assert.equal((await mam(['move', String(c), '--end'])).code, 0);
  assert.deepEqual((await names()).map((s) => [s.title, s.by]), [['mv a', 'session'], ['mv b', 'session'], ['mv c', 'session']]);
  assert.equal((await mam(['move', String(c), '--under', String(a), '--end'])).code, 0);
  assert.equal(P.ownedPost(u.id, c, 'todo').parent_id, a);
  assert.equal((await mam(['move', String(a), '--under', String(c), '--end'])).code, 1); // under its own child
  assert.equal((await mam(['move', String(c), '--under', '0', '--before', String(b)])).code, 0);
  assert.equal(P.ownedPost(u.id, c, 'todo').parent_id, root);
  for (const args of [['move'], ['move', String(a)], ['move', String(a), '--end', '--before', String(b)], ['move', 'x', '--end'], ['move', String(a), '--before']]) assert.equal((await mam(args)).code, 2, args.join(' '));
  assert.match((await mam(['--help'])).stdout, /mam-task move ID --before ID \| --end/);
});

test('mam-task change --title: a step whose folder the new name renames is refused unless --move-files; a name that slugs alike needs nothing', async () => {
  const inner = idOf(await mam(['add', 'rn inner']));
  db.run('INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (:id, :uid, :p, 0, 0)', { id: inner, uid: u.id, p: 'grp/app/rn-inner' });
  let r = await mam(['change', String(inner), '--title', 'Renamed inner']);
  assert.equal(r.code, 1); assert.match(r.stderr + r.stdout, /--move-files/); assert.match(r.stderr, /grp\/app\/renamed-inner/);
  assert.equal(P.ownedPost(u.id, inner, 'todo').title, 'rn inner');
  assert.equal((await mam(['change', String(inner), '--title', 'RN  Inner!'])).code, 0); // slugs to rn-inner: no folder changes
  assert.equal(P.ownedPost(u.id, inner, 'todo').title, 'RN Inner!');
  const { fakeAgent, resetAgent } = await import('../helpers.js');
  const { startFakeDocker } = await import('../docker-fake.js');
  const fd = await startFakeDocker(); (await import('../../server/lib/runtime/index.js')).resetCache(); process.env.MAM_RUNTIME = 'docker';
  fd.seed(`mam-sandbox-u${u.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(u.id) }, ip: '127.0.0.1' });
  const ag = fakeAgent({ ops: () => ({ ok: true }) }).install();
  try {
    r = await mam(['change', String(inner), '--title', 'Renamed inner', '--move-files']);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(ag.opsCalls.filter((c) => c.op === 'project_relocate').map((c) => c.args.moves), [[{ from: 'grp/app/rn-inner', to: 'grp/app/renamed-inner' }]]);
    assert.equal(db.get('SELECT full_path FROM task_dir WHERE todo = :id', { id: inner }).full_path, 'grp/app/renamed-inner');
    assert.equal(P.ownedPost(u.id, inner, 'todo').title, 'Renamed inner');
  } finally { resetAgent(); delete process.env.MAM_RUNTIME; await fd.close(); }
});

test('mam-task move: a step with a folder of its own is refused unless --move-files (a session is never asked); with it the workspace moves the folder', async () => {
  const outer = idOf(await mam(['add', 'mf outer'])), inner = idOf(await mam(['add', 'mf inner']));
  db.run('INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (:id, :uid, :p, 0, 0)', { id: inner, uid: u.id, p: 'grp/app/mf-inner' });
  let r = await mam(['move', String(inner), '--under', String(outer), '--end']);
  assert.equal(r.code, 1); assert.match(r.stderr + r.stdout, /--move-files/);
  assert.equal(P.ownedPost(u.id, inner, 'todo').parent_id, root);
  // order only: no folder moves, no flag needed
  assert.equal((await mam(['move', String(inner), '--before', String(outer)])).code, 0);
  const { fakeAgent, resetAgent } = await import('../helpers.js');
  const { startFakeDocker } = await import('../docker-fake.js');
  const fd = await startFakeDocker(); (await import('../../server/lib/runtime/index.js')).resetCache(); process.env.MAM_RUNTIME = 'docker';
  fd.seed(`mam-sandbox-u${u.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(u.id) }, ip: '127.0.0.1' });
  const ag = fakeAgent({ ops: () => ({ ok: true }) }).install();
  try {
    r = await mam(['move', String(inner), '--under', String(outer), '--end', '--move-files']);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(ag.opsCalls.filter((c) => c.op === 'project_relocate').map((c) => c.args.moves), [[{ from: 'grp/app/mf-inner', to: 'grp/app/mf-outer/mf-inner' }]]);
    assert.equal(db.get('SELECT full_path FROM task_dir WHERE todo = :id', { id: inner }).full_path, 'grp/app/mf-outer/mf-inner');
    assert.equal(P.ownedPost(u.id, inner, 'todo').parent_id, outer);
  } finally { resetAgent(); delete process.env.MAM_RUNTIME; await fd.close(); }
});
