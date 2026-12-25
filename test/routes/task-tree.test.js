// The task tree (lib/allTasks.js, routes/todo.js): lazy children per filter, find with ancestor chains, rename, move of any task (top level
// included), bulk actions all-or-nothing, pause / resume, rule D's projects (state, backfill), and the start route's resume id.
import { addUser, client, freshDb, makeApp, sessionFor, fakeAgent, resetAgent } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
await freshDb();
const P = await import('../../server/lib/posts.js');
const D = await import('../../server/lib/db.js');
const A = await import('../../server/lib/allTasks.js');
const C = await import('../../server/lib/calendar.js');
const { resumeIdOf } = await import('../../server/routes/claw.js');
let app, a, b, ca, cb;
before(async () => { app = await makeApp(); a = await addUser(); b = await addUser(); ca = client(app, await sessionFor(a)); cb = client(app, await sessionFor(b)); });
after(async () => { resetAgent(); await app.close(); });
const base = '/api/bp/v1/todo';
const mk = (title, parent, uid = a.id) => P.createPost(uid, 'todo', { title, parent: parent || 0, status: 'publish' });
const folder = (id, path, uid = a.id) => D.run('INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (:id, :uid, :p, 0, 0)', { id, uid, p: path });
const tree = async (parent = 0, filter = 'open', c = ca) => (await c('GET', `${base}/tree?parent=${parent}&filter=${filter}`)).body;
const titles = (r) => r.rows.map((x) => x.title);
const finish = (id) => { P.setMeta(id, '_todo_done', 1); D.run("UPDATE posts SET status = 'bp_archived' WHERE id = :id", { id }); };
const archive = (id) => D.run("UPDATE posts SET status = 'bp_archived' WHERE id = :id", { id });

let G, H, H1, H2, H3, X, F;
test('seed', () => {
  G = mk('Life projects'); H = mk('daw', G.id); H1 = mk('Pick an audio interface', H.id); H2 = mk('Bruschetta', H.id); H3 = mk('Old step', H.id);
  X = mk('Renew the domain'); F = mk('Finished one');
  finish(H3.id); finish(F.id);
  folder(H.id, 'other/daw');
});

test('tree: lazy children of the top level and of a task, with what a row needs; another member sees none of it', async () => {
  const top = await tree();
  assert.ok(titles(top).includes('Life projects') && titles(top).includes('Renew the domain') && !titles(top).includes('Finished one'));
  const g = top.rows.find((r) => r.id === G.id);
  assert.deepEqual([g.has_children, g.children, g.open_children, g.folder, g.is_project, g.kind, g.day], [true, 1, 1, '', false, 'task', null]);
  for (const k of ['id', 'title', 'state', 'kind', 'day', 'folder', 'is_project', 'has_children', 'open_children', 'menu_order']) assert.ok(k in g, k);
  const h = await tree(G.id);
  assert.deepEqual(titles(h), ['daw']);
  assert.equal(h.rows[0].folder, 'other/daw');
  assert.deepEqual(titles(await tree(H.id)), ['Pick an audio interface', 'Bruschetta']);
  assert.deepEqual((await tree(H.id)).chain.map((c) => c.title), ['Life projects', 'daw']);
  const rows = (await ca('GET', `${base}/rows?ids=${H1.id},${G.id},999999`)).body.rows;
  assert.deepEqual(rows.map((r) => r.title), ['Pick an audio interface', 'Life projects']);
  assert.deepEqual((await cb('GET', `${base}/rows?ids=${H1.id}`)).body.rows, []);
  assert.equal((await cb('GET', `${base}/tree?parent=${G.id}`)).status, 404);
  assert.ok(!titles(await tree(0, 'open', cb)).includes('Life projects'));
  assert.equal((await ca('GET', `${base}/tree?filter=nope`)).status, 400);
  // paging: limit / offset / total
  const p1 = (await ca('GET', `${base}/tree?parent=${H.id}&limit=1`)).body;
  assert.deepEqual([p1.total, p1.rows.length, p1.rows[0].title], [2, 1, 'Pick an audio interface']);
});

test('filters: files, finished, archived show the match and the tasks that lead to it (context)', async () => {
  const files = await tree(0, 'files');
  assert.deepEqual(titles(files), ['Life projects']);
  assert.equal(files.rows[0].context, true);
  assert.deepEqual(titles(await tree(G.id, 'files')), ['daw']);
  assert.ok(!(await tree(G.id, 'files')).rows[0].context);
  const fin = await tree(0, 'finished');
  assert.ok(titles(fin).includes('Finished one') && titles(fin).includes('Life projects'));
  assert.deepEqual(titles(await tree(H.id, 'finished')), ['Old step']);
  const Z = mk('Shelved'); archive(Z.id);
  assert.ok(titles(await tree(0, 'archived')).includes('Shelved'));
  assert.ok(!titles(await tree(0, 'archived')).includes('Finished one'));
  assert.ok(!titles(await tree(0)).includes('Shelved'));
  const both = titles(await tree(0, 'finished,archived'));
  assert.ok(both.includes('Shelved') && both.includes('Finished one') && !both.includes('Renew the domain'), both.join());
  const all = titles(await tree(0, 'open,finished,archived'));
  assert.ok(all.includes('Shelved') && all.includes('Finished one') && all.includes('Renew the domain'));
  assert.equal((await ca('GET', `${base}/tree?filter=open,nope`)).status, 400);
});

test('find: matches over titles with their ancestor chain; tenancy', async () => {
  const r = (await ca('GET', `${base}/find?q=audio`)).body;
  assert.equal(r.matches.length, 1);
  assert.deepEqual(r.matches[0].path.map((p) => p.title), ['Life projects', 'daw']);
  assert.equal((await ca('GET', `${base}/find?q=old%20step`)).body.matches.length, 0, 'open filter: a finished step is not found');
  assert.equal((await ca('GET', `${base}/find?q=old%20step&filter=finished`)).body.matches.length, 1);
  assert.equal((await cb('GET', `${base}/find?q=audio`)).body.matches.length, 0);
});

test('rename: the title changes; empty is refused; another member is 404', async () => {
  assert.equal((await ca('POST', `${base}/${H2.id}/rename`, { title: '  Bruschetta recipe from djx ' })).body.title, 'Bruschetta recipe from djx');
  assert.equal(D.get('SELECT title FROM posts WHERE id = :id', { id: H2.id }).title, 'Bruschetta recipe from djx');
  assert.equal((await ca('POST', `${base}/${H2.id}/rename`, { title: ' ' })).status, 422);
  assert.equal((await cb('POST', `${base}/${H2.id}/rename`, { title: 'x' })).status, 404);
});

test('move: any task, to the top level and back under a task; before a sibling; cycles refused; tenancy (the folder rule: test/routes/folder-move.test.js)', async () => {
  // daw holds a folder: a move that changes its parent needs the member's word (move_files); the folder follows it (lib/folderMove.js)
  let r = await ca('POST', `${base}/${H.id}/move`, { parent: null, before: X.id });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_move_files']);
  D.run('DELETE FROM task_dir WHERE todo = :id', { id: H.id }); // from here on a plain task: nothing on disk to move
  r = await ca('POST', `${base}/${H.id}/move`, { parent: null, before: X.id });
  assert.equal(r.status, 200);
  const top = titles(await tree());
  assert.ok(top.indexOf('daw') === top.indexOf('Renew the domain') - 1, top.join(','));
  assert.equal(D.get('SELECT parent_id FROM posts WHERE id = :id', { id: H.id }).parent_id, null);
  // back under Life projects (last)
  r = await ca('POST', `${base}/${H.id}/move`, { parent: G.id });
  assert.equal(r.status, 200); assert.deepEqual(titles(await tree(G.id)), ['daw']);
  folder(H.id, 'other/daw'); // its folder again, for the tests below
  // reorder among siblings: never asks
  assert.equal((await ca('POST', `${base}/${H2.id}/move`, { before: H1.id })).status, 200);
  assert.deepEqual(titles(await tree(H.id)), ['Bruschetta recipe from djx', 'Pick an audio interface']);
  // cycles
  assert.equal((await ca('POST', `${base}/${G.id}/move`, { parent: H1.id })).body.code, 'bp_task_cycle');
  assert.equal((await ca('POST', `${base}/${G.id}/move`, { parent: G.id })).body.code, 'bp_task_cycle');
  // a sibling that is not under the target parent
  assert.equal((await ca('POST', `${base}/${H1.id}/move`, { parent: G.id, before: X.id })).status, 400);
  // tenancy: their task, or my task under theirs
  const theirs = mk('theirs', 0, b.id);
  assert.equal((await cb('POST', `${base}/${H1.id}/move`, { parent: null })).status, 404);
  assert.equal((await ca('POST', `${base}/${H1.id}/move`, { parent: theirs.id })).status, 400);
  assert.equal((await ca('POST', `${base}/${H1.id}/move`, { parent: 'x' })).status, 400);
});

test('move to the top level holds the plan limit of open tasks (and a bulk move is all or none)', async () => {
  const keep = process.env.MAM_TIERS;
  process.env.MAM_TIERS = JSON.stringify({ low: { maxTodos: 2 } });
  try {
    const u = await addUser(); const cu = client(app, await sessionFor(u));
    const t1 = mk('one', 0, u.id), k1 = mk('kid1', t1.id, u.id), k2 = mk('kid2', t1.id, u.id);
    assert.equal((await cu('POST', `${base}/${k1.id}/move`, { parent: null })).status, 200); // 2 open at the top: at the limit
    const r = await cu('POST', `${base}/${k2.id}/move`, { parent: null });
    assert.deepEqual([r.status, r.body.code], [409, 'mam_tier_todos']);
    assert.equal(D.get('SELECT parent_id FROM posts WHERE id = :id', { id: k2.id }).parent_id, t1.id);
    // moving within the top level is not a new one
    assert.equal((await cu('POST', `${base}/${k1.id}/move`, { before: t1.id })).status, 200);
  } finally { if (keep === undefined) delete process.env.MAM_TIERS; else process.env.MAM_TIERS = keep; }
});

test('bulk: move, day, finish, archive, delete; all or nothing when one id is not the member\'s or cannot take it', async () => {
  const p = mk('Bulk parent'), x1 = mk('b1'), x2 = mk('b2'), x3 = mk('b3');
  const theirs = mk('theirs2', 0, b.id);
  const bulk = (body, c = ca) => c('POST', `${base}/bulk`, body);
  // one foreign id: nothing moves
  let r = await bulk({ ids: [x1.id, theirs.id], action: 'move', parent: p.id });
  assert.equal(r.status, 404);
  assert.equal(D.get('SELECT parent_id FROM posts WHERE id = :id', { id: x1.id }).parent_id, null);
  r = await bulk({ ids: [x1.id, x2.id], action: 'move', parent: p.id });
  assert.equal(r.status, 200); assert.deepEqual(titles(await tree(p.id)), ['b1', 'b2']);
  // a cycle in a bulk move refuses the whole request
  assert.equal((await bulk({ ids: [x3.id, p.id], action: 'move', parent: x1.id })).status, 400);
  assert.equal(D.get('SELECT parent_id FROM posts WHERE id = :id', { id: x3.id }).parent_id, null);
  // day
  assert.equal((await bulk({ ids: [x1.id, x2.id], action: 'day', date: '2030-01-02' })).status, 200);
  assert.equal((await tree(p.id)).rows[0].day, '2030-01-02');
  assert.equal((await tree(p.id)).rows[0].state, 'planned');
  const ev = mk('an event'); C.setEvent(a.id, ev.id, { date: '2030-01-01', start: '10:00', end: '11:00' });
  assert.equal((await bulk({ ids: [x3.id, ev.id], action: 'day', date: '2030-01-03' })).status, 422);
  assert.equal(C.whenOf(a.id, x3.id), null, 'all or nothing: the first one got no day');
  assert.equal((await bulk({ ids: [x1.id], action: 'day', date: null })).status, 200);
  assert.equal(C.whenOf(a.id, x1.id), null);
  // finish / archive
  assert.equal((await bulk({ ids: [x1.id], action: 'finish' })).status, 200);
  assert.equal((await tree(p.id, 'finished')).rows.find((r2) => r2.id === x1.id).state, 'done');
  assert.equal((await bulk({ ids: [x2.id], action: 'archive' })).status, 200);
  assert.equal((await tree(p.id, 'archived')).rows.find((r2) => r2.id === x2.id).state, 'archived');
  // delete: a task that holds files, or has one under it, refuses the whole request
  const fx = mk('has files'); folder(fx.id, 'has-files');
  assert.equal((await bulk({ ids: [x3.id, G.id], action: 'delete' })).status, 409);
  assert.equal(D.get('SELECT status FROM posts WHERE id = :id', { id: x3.id }).status, 'publish');
  assert.equal((await bulk({ ids: [x3.id], action: 'delete' })).status, 200);
  assert.equal(D.get('SELECT status FROM posts WHERE id = :id', { id: x3.id }).status, 'trash');
  // bad requests
  assert.equal((await bulk({ ids: [], action: 'finish' })).status, 400);
  assert.equal((await bulk({ ids: [x1.id], action: 'explode' })).status, 400);
  assert.equal((await bulk({ ids: [x2.id], action: 'finish' }, cb)).status, 404);
});

test('rule D: a project (folder + a session once) reads in progress whatever its steps, planned with a future day, backlog when paused', async () => {
  const pr = mk('Website redesign'); folder(pr.id, 'work/website');
  const st = mk('a step', pr.id);
  // a folder without a session is not a project: it rolls up as a plain parent (new)
  let row = (await tree()).rows.find((r) => r.id === pr.id);
  assert.deepEqual([row.is_project, row.state], [false, 'new']);
  assert.equal(A.markSession(a.id, 'work/website'), pr.id);
  row = (await tree()).rows.find((r) => r.id === pr.id);
  assert.deepEqual([row.is_project, row.state], [true, 'in_progress']);
  assert.equal((await ca('GET', `${base}/${pr.id}/well`)).body.todo.state, 'in_progress');
  assert.equal((await ca('GET', `${base}/${pr.id}/well`)).body.todo.project, true);
  // pause -> backlog; resume -> in progress; starting a session clears the pause
  assert.equal((await ca('POST', `${base}/${pr.id}/pause`)).status, 200);
  assert.equal((await tree()).rows.find((r) => r.id === pr.id).state, 'backlog');
  assert.equal((await ca('GET', `${base}/${pr.id}/well`)).body.todo.state, 'backlog');
  assert.equal((await ca('GET', `${base}/states`)).body.groups.backlog.some((r) => r.id === pr.id), true);
  assert.equal((await cb('POST', `${base}/${pr.id}/pause`)).status, 404);
  assert.equal((await ca('POST', `${base}/${pr.id}/resume`)).status, 200);
  assert.equal((await tree()).rows.find((r) => r.id === pr.id).state, 'in_progress');
  await ca('POST', `${base}/${pr.id}/pause`);
  A.markSession(a.id, 'work/website');
  assert.equal((await tree()).rows.find((r) => r.id === pr.id).state, 'in_progress');
  // a future day: planned; a passed day: still in progress (no backlog by day); done as stored
  C.setTask(a.id, pr.id, '2099-01-01');
  assert.equal((await tree()).rows.find((r) => r.id === pr.id).state, 'planned');
  C.setTask(a.id, pr.id, '2020-01-01');
  assert.equal((await tree()).rows.find((r) => r.id === pr.id).state, 'in_progress');
  assert.equal(C.stateOfTodo(a.id, pr.id), 'in_progress');
  // a step's state does not move the project; a plain parent still rolls up (Life projects holds daw, a plain task: in progress via child?)
  C.setTask(a.id, st.id, '2099-01-01');
  assert.equal((await tree()).rows.find((r) => r.id === pr.id).state, 'in_progress');
  // not on a journal day unless it has a day: no day = no calendar item, never carried
  C.clearWhen(a.id, pr.id);
  const cal = C.calendarRange ? null : null; void cal;
  const today = C.memberToday(a.id);
  const range = (await ca('GET', `/api/bp/v1/calendar?from=${today}&to=${today}`)).body;
  const ids = Object.values(range.days || {}).flatMap((d) => (d.items || []).map((i) => i.id)).concat((range.carried || []).map((i) => i.id));
  assert.ok(!ids.includes(pr.id), 'an undated project is on no day');
  P.setMeta(pr.id, '_todo_done', 1); D.run("UPDATE posts SET status = 'bp_archived' WHERE id = :id", { id: pr.id });
  assert.equal((await tree(0, 'finished')).rows.find((r) => r.id === pr.id).state, 'done');
});

test('rule D backfill: every task that holds a folder gets the session mark, once; a second run changes nothing', () => {
  const t = mk('old project'); folder(t.id, 'old-project');
  D.run("DELETE FROM site_kv WHERE key = :k", { k: A.HAD_SESSION_FLAG });
  const n1 = A.backfillHadSession();
  assert.ok(n1 >= 1);
  assert.equal(A.projectFacts(t.id).project, true);
  assert.equal(A.backfillHadSession(), 0, 'the site flag: nothing to do');
  assert.equal(A.backfillHadSession({ force: true }), 0, 'idempotent even when forced');
  // a folder grown after the backfill is not a project until its first session
  const later = mk('grown later'); folder(later.id, 'grown-later');
  A.backfillHadSession();
  assert.equal(A.projectFacts(later.id).project, false);
});

test('resume id: a UUID of one of the member\'s own chats; anything else refused', () => {
  const chat = P.createPost(a.id, 'chat', { title: 'chat', status: 'publish' });
  D.run('UPDATE posts SET parent_id = :p WHERE id = :id', { p: X.id, id: chat.id });
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
  P.setMeta(chat.id, '_bp_chat_session', id);
  assert.equal(resumeIdOf(a.id, undefined), '');
  assert.equal(resumeIdOf(a.id, id.toUpperCase()), id);
  assert.throws(() => resumeIdOf(a.id, 'abc; rm -rf ~'), (e) => e.statusCode === 400);
  assert.throws(() => resumeIdOf(a.id, '../../x'), (e) => e.statusCode === 400);
  assert.throws(() => resumeIdOf(b.id, id), (e) => e.statusCode === 404);
  assert.throws(() => resumeIdOf(a.id, '1f8fad5b-d9cb-469f-a165-70867728950e'), (e) => e.statusCode === 404);
});

test('the well: chats carry `used`; facts had_session / paused / project', async () => {
  const w = (await ca('GET', `${base}/${X.id}/well`)).body;
  assert.equal(typeof w.chats[0].used, 'number');
  assert.deepEqual([w.todo.project, w.todo.had_session, w.todo.paused], [false, false, false]);
});

void fakeAgent;
