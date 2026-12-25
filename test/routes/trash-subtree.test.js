// A task goes to the trash with everything under it, and comes back with exactly that (lib/posts.js trashSubtree / restoreSubtree): the
// Delete key and bulk delete (POST todo/bulk), Delete task and the step x (DELETE todo/<id>), Undo (POST todo/<id> {status}).
import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
await freshDb();
const P = await import('../../server/lib/posts.js');
const D = await import('../../server/lib/db.js');
let app, a, ca;
before(async () => { app = await makeApp(); a = await addUser(); ca = client(app, await sessionFor(a)); });
after(async () => { await app.close(); });
const base = '/api/bp/v1/todo';
const mk = (title, parent, status = 'publish') => P.createPost(a.id, 'todo', { title, parent: parent || 0, status });
const st = (id) => D.get('SELECT status FROM posts WHERE id = :id', { id }).status;
const folder = (id, path) => D.run('INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (:id, :uid, :p, 0, 0)', { id, uid: a.id, p: path });

test('DELETE todo/<id> trashes the subtree; Undo brings back exactly what went with it, with each status as it was', async () => {
  const top = mk('Top'), kid = mk('Kid', top.id), grand = mk('Grand', kid.id), arch = mk('Archived kid', top.id, 'bp_archived');
  const gone = mk('Already gone', top.id);
  assert.equal((await ca('DELETE', `${base}/${gone.id}`)).status, 200);
  assert.equal((await ca('DELETE', `${base}/${top.id}`)).status, 200);
  assert.deepEqual([top, kid, grand, arch, gone].map((r) => st(r.id)), ['trash', 'trash', 'trash', 'trash', 'trash']);
  // not on the calendar's lists either (they read status != 'trash')
  assert.equal(D.get("SELECT COUNT(*) AS n FROM posts WHERE parent_id IN (:a, :b) AND status != 'trash'", { a: top.id, b: kid.id }).n, 0);
  assert.equal((await ca('POST', `${base}/${top.id}`, { status: 'publish' })).status, 200);
  assert.deepEqual([top, kid, grand, arch, gone].map((r) => st(r.id)), ['publish', 'publish', 'publish', 'bp_archived', 'trash']);
  assert.equal(D.get("SELECT COUNT(*) AS n FROM post_kv WHERE key IN ('_trashed_with', '_trashed_was')").n, 0, 'the markers go on restore');
  // the step x on a child: only its own subtree
  assert.equal((await ca('DELETE', `${base}/${kid.id}`)).status, 200);
  assert.deepEqual([top, kid, grand].map((r) => st(r.id)), ['publish', 'trash', 'trash']);
  await ca('POST', `${base}/${kid.id}`, { status: 'publish' });
  assert.deepEqual([kid, grand].map((r) => st(r.id)), ['publish', 'publish']);
});

test('bulk delete trashes the subtrees in one go; a folder anywhere under a task refuses the whole request, naming the task', async () => {
  const p1 = mk('B1'), c1 = mk('B1 child', p1.id), p2 = mk('B2'), c2 = mk('B2 child', p2.id);
  let r = await ca('POST', `${base}/bulk`, { ids: [p1.id, c1.id, p2.id], action: 'delete' });
  assert.equal(r.status, 200);
  assert.deepEqual([p1, c1, p2, c2].map((x) => st(x.id)), ['trash', 'trash', 'trash', 'trash']);
  const h = mk('Holder'), mid = mk('Middle', h.id), f = mk('With files', mid.id); folder(f.id, 'with-files');
  r = await ca('DELETE', `${base}/${h.id}`);
  assert.deepEqual([r.status, r.body.code, r.body.message], [409, 'bp_task_has_folder', '"With files", under "Holder", holds files: remove them first.']);
  r = await ca('POST', `${base}/bulk`, { ids: [h.id], action: 'delete' });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_task_has_folder']);
  assert.deepEqual([h, mid, f].map((x) => st(x.id)), ['publish', 'publish', 'publish']);
  r = await ca('DELETE', `${base}/${f.id}`);
  assert.deepEqual([r.status, r.body.message], [409, '"With files" holds files: remove them first.']);
});
