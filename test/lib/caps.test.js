// lib/caps.js: the per-tier count caps (open tasks, registered projects), enforced on create, configurable through MAM_TIERS.
import { addUser, freshDb } from '../helpers.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
await freshDb();
const P = await import('../../server/lib/posts.js');
const C = await import('../../server/lib/caps.js');
const R = await import('../../server/lib/registry.js');
const T = await import('../../server/lib/tiers.js');
let a, b;
beforeEach(async () => { await freshDb(); a = await addUser(); b = await addUser(); delete process.env.MAM_TIERS; process.env.MAM_TIER_DEFAULT = 'low'; });
const todo = (uid, f = {}) => P.createPost(uid, 'todo', { status: 'publish', ...f });
const rejects = (fn, code) => assert.throws(fn, (e) => e instanceof P.ApiError && e.statusCode === 409 && e.code === code);

test('openTodos counts only open tasks of that member: done, archived, trashed, journals and other members are excluded', () => {
  todo(a.id); todo(a.id); todo(b.id);
  const done = todo(a.id); P.setMeta(done.id, '_todo_done', 1);
  todo(a.id, { status: 'bp_archived' }); todo(a.id, { status: 'trash' });
  P.createPost(a.id, 'journal', { status: 'publish' });
  assert.equal(C.openTodos(a.id), 2);
  assert.equal(C.openTodos(b.id), 1);
  P.setMeta(done.id, '_todo_done', 0); // reopened
  assert.equal(C.openTodos(a.id), 3);
});

test('createPost: 409 mam_tier_todos at the cap (default low = 50), and creating works again once one is done or archived', () => {
  for (let i = 0; i < 50; i++) todo(a.id);
  rejects(() => todo(a.id), 'mam_tier_todos');
  assert.equal(C.openTodos(a.id), 50);
  todo(b.id); // another member is unaffected
  const ids = [...Array(60).keys()].map((i) => i + 1).filter((id) => P.ownedPost(a.id, id, 'todo')); // a's todos, oldest first
  P.setMeta(ids[0], '_todo_done', 1);
  todo(a.id);
  rejects(() => todo(a.id), 'mam_tier_todos');
  P.updatePost(a.id, P.ownedPost(a.id, ids[1], 'todo'), { status: 'bp_archived' });
  todo(a.id);
  todo(a.id, { status: 'trash' }); // born closed: never refused
  todo(a.id, { status: 'bp_archived' });
});

test('existing rows are never refused: reopening a done todo and un-archiving work over the cap', () => {
  process.env.MAM_TIERS = JSON.stringify({ low: { maxTodos: 1 } });
  const t = todo(a.id); P.setMeta(t.id, '_todo_done', 1);
  const x = todo(a.id);
  P.setMeta(t.id, '_todo_done', 0);
  assert.equal(C.openTodos(a.id), 2);
  P.updatePost(a.id, P.ownedPost(a.id, x.id), { status: 'bp_archived' });
  P.updatePost(a.id, P.ownedPost(a.id, x.id), { status: 'publish' });
  assert.equal(C.openTodos(a.id), 2);
  rejects(() => todo(a.id), 'mam_tier_todos');
});

test('the unlimited tier never throws', () => {
  T.setTier(a.id, 'unlimited');
  for (let i = 0; i < 60; i++) todo(a.id);
  assert.equal(C.openTodos(a.id), 60);
  C.assertTodoCap(a.id);
  for (let i = 0; i < 5; i++) R.upsertEntry(a.id, `g/p${i}`);
  C.assertProjectCap(a.id);
});

test('MAM_TIERS changes the caps (top-level configuration): maxTodos 2, maxProjects 1; message names plan and number', () => {
  process.env.MAM_TIERS = JSON.stringify({ low: { maxTodos: 2, maxProjects: 1 } });
  assert.deepEqual([T.limitsOf(a.id).maxTodos, T.limitsOf(a.id).maxProjects], [2, 1]);
  todo(a.id); todo(a.id);
  assert.throws(() => todo(a.id), (e) => e.code === 'mam_tier_todos' && /\(low\)/.test(e.message) && /2 open tasks/.test(e.message));
  R.upsertEntry(a.id, 'g/one');
  assert.throws(() => C.assertProjectCap(a.id), (e) => e.statusCode === 409 && e.code === 'mam_tier_projects' && /\(low\)/.test(e.message) && /1 project /.test(e.message));
  assert.deepEqual(C.capsOf(a.id), { todos: { used: 2, max: 2 }, projects: { used: 1, max: 1 } });
  C.assertProjectCap(b.id); // b has none yet
  T.setTier(a.id, 'high'); // a tier not overridden keeps its own numbers
  C.assertProjectCap(a.id); todo(a.id);
});

test('assertProjectCap counts registry rows per member (default low = 3) and updating an existing row is not a create', () => {
  for (let i = 0; i < 3; i++) { C.assertProjectCap(a.id); R.upsertEntry(a.id, `g/p${i}`); }
  rejects(() => C.assertProjectCap(a.id), 'mam_tier_projects');
  R.upsertEntry(a.id, 'g/p0', { name_depth: 1 }); // upsert itself never checks
  assert.equal(C.projectCount(a.id), 3);
  C.assertProjectCap(b.id);
  R.deleteEntry(a.id, 'g/p1');
  C.assertProjectCap(a.id);
});

test('the limits after the unified task: child tasks are free, a task with a folder counts as a project and not as an open task', () => {
  const top = todo(a.id);
  for (let i = 0; i < 60; i++) todo(a.id, { parent: top.id });
  assert.equal(C.openTodos(a.id), 1);
  R.upsertEntry(a.id, 'g/p', {});
  assert.equal(C.openTodos(a.id), 1);
  assert.equal(C.projectCount(a.id), 1);
});
