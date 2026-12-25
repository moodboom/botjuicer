// projects/steps: the steps of a project as the page reads and writes them (the child tasks of the project's task, lib/taskTree.js;
// the same rows mam-task uses). Member-scoped, CSRF'd, scoped to the one project.
import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
await freshDb();
const R = await import('../../server/lib/registry.js');
const P = await import('../../server/lib/posts.js');
let app, ca, cb, a, b, root;
before(async () => {
  app = await makeApp(); a = await addUser(); b = await addUser(); ca = client(app, await sessionFor(a)); cb = client(app, await sessionFor(b));
  root = R.upsertEntry(a.id, 'grp/app', {}).id;
  R.upsertEntry(a.id, 'other', {});
});
after(async () => { await app.close(); });
const base = '/api/bp/v1/projects/steps';

test('add, list as a tree, read one with its notes, finish, reopen, drop; all=1 shows the closed ones', async () => {
  assert.deepEqual((await ca('GET', `${base}?project=grp/app`)).body.steps, []);
  const one = (await ca('POST', base, { project: 'grp/app', title: ' first  step ', notes: 'a\nb' })).body.step;
  assert.deepEqual([one.title, one.state, one.notes, one.has_notes], ['first step', 'open', 'a\nb', true]);
  const two = (await ca('POST', base, { project: 'grp/app', title: 'second' })).body.step;
  const part = (await ca('POST', base, { project: 'grp/app', title: 'a part', under: one.id, prompt: true })).body.step;
  let list = (await ca('GET', `${base}?project=grp/app`)).body;
  assert.equal(list.root.id, root);
  assert.deepEqual(list.steps.map((s) => [s.id, s.children.map((c) => [c.id, c.prompt])]), [[one.id, [[part.id, true]]], [two.id, []]]);
  assert.equal((await ca('GET', `${base}/${one.id}?project=grp/app`)).body.step.notes, 'a\nb');
  assert.equal((await ca('POST', `${base}/${two.id}`, { project: 'grp/app', state: 'done' })).body.step.state, 'done');
  assert.equal((await ca('POST', `${base}/${part.id}`, { project: 'grp/app', state: 'wontdo' })).body.step.state, 'wontdo');
  list = (await ca('GET', `${base}?project=grp/app`)).body;
  assert.deepEqual(list.steps.map((s) => [s.id, s.children.length]), [[one.id, 0]]);
  list = (await ca('GET', `${base}?project=grp/app&all=1`)).body;
  assert.deepEqual(list.steps.map((s) => [s.state, s.children.map((c) => c.state)]), [['open', ['wontdo']], ['done', []]]);
  assert.equal((await ca('POST', `${base}/${two.id}`, { project: 'grp/app', state: 'open', title: 'second again' })).body.step.title, 'second again');
  assert.equal(P.ownedPost(a.id, two.id).status, 'publish');
});

test('scope: not a project is 404, a step of another project or member is 404, bad input is 422, no session is 401', async () => {
  assert.equal((await ca('GET', `${base}?project=nope`)).body.code, 'bp_task_no_project');
  const mine = (await ca('POST', base, { project: 'grp/app', title: 'mine' })).body.step;
  assert.equal((await ca('POST', `${base}/${mine.id}`, { project: 'other', state: 'done' })).status, 404);
  assert.equal((await ca('GET', `${base}/${mine.id}?project=other`)).status, 404);
  assert.equal((await cb('GET', `${base}?project=grp/app`)).status, 404);
  assert.equal((await cb('POST', `${base}/${mine.id}`, { project: 'grp/app', state: 'done' })).status, 404);
  assert.equal((await ca('POST', base, { project: 'grp/app', title: '  ' })).status, 422);
  assert.equal((await ca('POST', `${base}/${mine.id}`, { project: 'grp/app', state: 'later' })).status, 422);
  assert.equal((await ca('POST', `${base}/${root}`, { project: 'grp/app', state: 'done' })).status, 404); // the project's own task is not a step
  assert.equal((await client(app)('GET', `${base}?project=grp/app`)).status, 401);
  assert.equal((await ca('POST', base, { project: 'grp/app', title: 'x' }, { nonce: 'wrong' })).status, 403);
});

// todo/<id>/steps: the same rows under any task of the member's (a plain task, a child task, a project's task).
test('todo/<id>/steps: add, list, finish under a plain task; scope; the root is not a step; well.parent and well.children', async () => {
  const t = P.createPost(a.id, 'todo', { status: 'publish', title: 'plain task' });
  const url = (id, sid = '') => `/api/bp/v1/todo/${id}/steps${sid ? '/' + sid : ''}`;
  assert.deepEqual((await ca('GET', url(t.id))).body.steps, []);
  assert.equal((await ca('GET', `/api/bp/v1/todo/${t.id}/well`)).body.parent, null);
  assert.equal((await ca('GET', `/api/bp/v1/todo/${t.id}/well`)).body.children, 0);
  const one = (await ca('POST', url(t.id), { title: ' a  child ', notes: 'n1' })).body.step;
  const two = (await ca('POST', url(t.id), { title: 'second' })).body.step;
  const sub = (await ca('POST', url(t.id), { title: 'inside', under: one.id })).body.step;
  assert.deepEqual([one.title, one.state, one.notes], ['a child', 'open', 'n1']);
  let list = (await ca('GET', url(t.id))).body;
  assert.equal(list.root.id, t.id);
  assert.deepEqual(list.steps.map((s) => [s.id, s.children.map((c) => c.id)]), [[one.id, [sub.id]], [two.id, []]]);
  assert.equal((await ca('GET', url(t.id, one.id))).body.step.notes, 'n1');
  assert.equal((await ca('POST', url(t.id, two.id), { state: 'done' })).body.step.state, 'done');
  list = (await ca('GET', url(t.id))).body;
  assert.deepEqual(list.steps.map((s) => s.id), [one.id]);
  assert.equal((await ca('GET', url(t.id) + '?all=1')).body.steps.length, 2);
  // well: a child of a plain task, a child of a project's task, a top-level task
  let w = (await ca('GET', `/api/bp/v1/todo/${one.id}/well`)).body;
  assert.deepEqual(w.parent, { id: t.id, title: 'plain task', folder: false, path: '' });
  assert.equal((await ca('GET', `/api/bp/v1/todo/${t.id}/well`)).body.children, 1); // `one` is open, `two` is done
  const pstep = (await ca('POST', base, { project: 'grp/app', title: 'a project step' })).body.step;
  w = (await ca('GET', `/api/bp/v1/todo/${pstep.id}/well`)).body;
  assert.deepEqual(w.parent, { id: root, title: w.parent.title, folder: true, path: 'grp/app' });
  assert.ok((await ca('GET', `/api/bp/v1/todo/${root}/well`)).body.children >= 1);
  // scope: another member's task and a step of another task are 404; the root is not a step; bad input 422; 401 / 403
  const t2 = P.createPost(a.id, 'todo', { status: 'publish', title: 'other task' });
  assert.equal((await cb('GET', url(t.id))).status, 404);
  assert.equal((await cb('POST', url(t.id), { title: 'x' })).status, 404);
  assert.equal((await ca('GET', url(t2.id, one.id))).status, 404);
  assert.equal((await ca('POST', url(t2.id, one.id), { state: 'done' })).status, 404);
  assert.equal((await ca('POST', url(t.id, t.id), { state: 'done' })).status, 404);
  assert.equal((await ca('POST', url(t.id, root), { state: 'done' })).status, 404);
  assert.equal((await ca('POST', url(t.id), { title: ' ' })).status, 422);
  assert.equal((await ca('GET', url(999999))).status, 404);
  assert.equal((await client(app)('GET', url(t.id))).status, 401);
  assert.equal((await ca('POST', url(t.id), { title: 'x' }, { nonce: 'wrong' })).status, 403);
  P.updatePost(a.id, t2, { status: 'trash' });
  assert.equal((await ca('GET', url(t2.id))).status, 404); // a trashed task has no steps list
});
