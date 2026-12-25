import { addUser, freshDb } from '../helpers.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const R = await import('../../server/lib/recents.js');
const P = await import('../../server/lib/posts.js');
let a, b;
beforeEach(async () => { await freshDb(); a = await addUser(); b = await addUser(); });
const todo = (uid, f = {}) => P.createPost(uid, 'todo', { status: 'publish', ...f });

test('sanitizeKey lowercases and strips to [a-z0-9_-]; sanitizeText strips tags and collapses space', () => {
  assert.equal(R.sanitizeKey(' Manage-Projects! '), 'manage-projects');
  assert.equal(R.sanitizeKey(null), '');
  assert.equal(R.sanitizeText('  <b>hi</b>\n  there  '), 'hi there');
});

test('saveLastView stores the view; only todo/project views join RECENT', () => {
  R.saveLastView(a.id, 'journal', 0, '');
  assert.deepEqual(db.getUserKv(a.id, '_bp_last_view'), { type: 'journal', id: 0 });
  assert.equal(db.getUserKv(a.id, '_bp_recents'), null);
  R.saveLastView(a.id, 'todo', 0, 'no id');
  assert.equal(db.getUserKv(a.id, '_bp_recents'), null);
  R.saveLastView(a.id, 'graph', 5, 'g');
  assert.equal(db.getUserKv(a.id, '_bp_recents'), null);
  R.saveLastView(a.id, 'calendar', 0, 'Calendar'); // an id-less view like the graph: remembered, never a RECENT
  assert.deepEqual(db.getUserKv(a.id, '_bp_last_view'), { type: 'calendar', id: 0 });
  assert.equal(db.getUserKv(a.id, '_bp_recents'), null);
});

test('saveLastView dedupes (newest first) and caps at 20', () => {
  R.saveLastView(a.id, 'todo', 1, 'one');
  R.saveLastView(a.id, 'project', 1, 'proj one');
  R.saveLastView(a.id, 'todo', 1, 'one again');
  const l = db.getUserKv(a.id, '_bp_recents');
  assert.deepEqual(l.map((r) => [r.type, r.id, r.title]), [['todo', 1, 'one again'], ['project', 1, 'proj one']]);
  for (let i = 10; i < 40; i++) R.saveLastView(a.id, 'project', i, 'p' + i);
  assert.equal(db.getUserKv(a.id, '_bp_recents').length, 20);
  assert.equal(db.getUserKv(a.id, '_bp_recents')[0].id, 39);
});

test('recentsForUser prunes archived/trashed/missing/foreign todos and refreshes titles; projects pass through', () => {
  const live = todo(a.id, { title: 'Old title' }), arch = todo(a.id, { title: 'arch' }), gone = todo(a.id, { title: 'gone' }), theirs = todo(b.id, { title: 'theirs' });
  for (const [t, id] of [['todo', live.id], ['todo', arch.id], ['todo', gone.id], ['todo', theirs.id], ['todo', 9999], ['project', 77]]) R.saveLastView(a.id, t, id, 'stale');
  P.updatePost(a.id, live, { title: 'New title' });
  P.updatePost(a.id, arch, { status: 'bp_archived' });
  P.updatePost(a.id, gone, { status: 'trash' });
  const out = R.recentsForUser(a.id);
  assert.deepEqual(out.map((r) => [r.type, r.id, r.title]), [['project', 77, 'stale'], ['todo', live.id, 'New title']]);
});

test('recentsForUser tolerates a corrupt stored value and malformed items', () => {
  db.setUserKv(a.id, '_bp_recents', 'garbage');
  assert.deepEqual(R.recentsForUser(a.id), []);
  db.setUserKv(a.id, '_bp_recents', [null, { type: 'project' }, { id: 1 }, { type: 'project', id: 3, title: 'ok' }]);
  assert.deepEqual(R.recentsForUser(a.id).map((r) => r.id), [3]);
});

test('recentsRemove drops one item and leaves the rest; corrupt value is ignored', () => {
  R.saveLastView(a.id, 'project', 1, 'a'); R.saveLastView(a.id, 'project', 2, 'b');
  R.recentsRemove(a.id, 'project', 1);
  assert.deepEqual(db.getUserKv(a.id, '_bp_recents').map((r) => r.id), [2]);
  R.recentsRemove(a.id, 'project', 99);
  db.setUserKv(a.id, '_bp_recents', 'garbage');
  R.recentsRemove(a.id, 'project', 2);
  assert.equal(db.getUserKv(a.id, '_bp_recents'), 'garbage');
});

test('VIEW_TYPES lists the eleven view kinds', () => {
  assert.deepEqual(R.VIEW_TYPES, ['journal', 'todo', 'project', 'manage-projects', 'tasks', 'graph', 'calendar', 'settings', 'sessions', 'minds', 'empty']);
});

test('a registry project in the recents is titled by its task\'s current title, the project\'s name with its own count of parent folders (a reused row id must not revive an old name)', async () => {
  const G = await import('../../server/lib/registry.js');
  const old = G.upsertEntry(a.id, 'things/old-cup', {});
  R.saveLastView(a.id, 'project', -old.id, 'things/old-cup');
  G.deleteEntry(a.id, 'things/old-cup');
  assert.equal(R.recentsForUser(a.id).length, 0);
  const fresh = G.upsertEntry(a.id, 'products/hardware/gamma-laptop', {});
  if (fresh.id === old.id) assert.deepEqual(R.recentsForUser(a.id).map((r) => r.title), ['Gamma Laptop']);
  R.recentsAdd(a.id, 'project', -fresh.id, 'products/hardware/gamma-laptop');
  assert.deepEqual(R.recentsForUser(a.id).map((r) => [Number(r.id), r.title]), [[-fresh.id, 'Gamma Laptop']]);
  G.upsertEntry(a.id, 'products/hardware/gamma-laptop', { display_name: 'GAMMA laptop' }); // the task's title is the name, whatever the folder
  assert.deepEqual(R.recentsForUser(a.id).map((r) => r.title), ['GAMMA laptop']);
});

test('recentsForUser: a task with a folder is one entry (the folder one), where the later of the two was', () => {
  const t = todo(a.id, { title: 'Ada' }), other = todo(a.id, { title: 'other' });
  db.run('INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (:t, :u, :p, 1, 1)', { t: t.id, u: a.id, p: 'ada' });
  R.saveLastView(a.id, 'project', -t.id, 'ada');
  R.saveLastView(a.id, 'todo', other.id, 'other');
  R.saveLastView(a.id, 'todo', t.id, 'Ada');
  assert.deepEqual(R.recentsForUser(a.id).map((r) => [r.type, r.id, r.title]), [['project', -t.id, 'Ada'], ['todo', other.id, 'other']]);
});
