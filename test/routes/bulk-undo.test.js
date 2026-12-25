// The Undo of the All tasks view's bulk and row actions (lib/allTasks.js bulkTasks answers `undo`; POST todo/bulk {action: 'restore', undo}
// applies it all or nothing): delete (subtrees, older trash stays), finish / archive (done, date, won't-do, claim, status, jobs), day (the old
// row whole, or none), move (old parent and order), pause / resume (`was`). Refused whole when a task changed since or is not the member's.
import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
await freshDb();
const P = await import('../../server/lib/posts.js');
const D = await import('../../server/lib/db.js');
let app, a, b, ca, cb;
before(async () => { app = await makeApp(); a = await addUser(); b = await addUser(); ca = client(app, await sessionFor(a)); cb = client(app, await sessionFor(b)); });
after(async () => { await app.close(); });
const base = '/api/bp/v1/todo';
const mk = (title, parent, status = 'publish', uid = a.id) => P.createPost(uid, 'todo', { title, parent: parent || 0, status });
const row = (id) => D.get('SELECT status, parent_id, menu_order FROM posts WHERE id = :id', { id });
const st = (id) => row(id).status;
const kidsOf = (id) => D.all("SELECT title FROM posts WHERE parent_id = :id AND status != 'trash' ORDER BY menu_order, id", { id }).map((r) => r.title);
const bulk = (body, c = ca) => c('POST', `${base}/bulk`, body);
const restore = (undo, c = ca) => bulk({ action: 'restore', undo }, c);
const job = (todo, name, enabled = 1) => Number(D.run("INSERT INTO jobs (uid, todo, kind, name, cron, tz, prompt, enabled, created_at, updated_at) VALUES (:u, :t, 'prompt', :n, '0 9 * * *', 'UTC', 'p', :e, 1, 1)", { u: a.id, t: todo, n: name, e: enabled }).id);
const jobsOf = (todo) => D.all('SELECT name, enabled, closed_by FROM jobs WHERE todo = :t ORDER BY name', { t: todo }).map((j) => j.name + ':' + j.enabled + (j.closed_by ? ':' + j.closed_by : ''));
const kv = (id, k) => P.getMeta(id, k, null);
const STALE = [409, 'bp_undo_stale', 'These tasks changed since: nothing was undone.'];
const said = (r) => [r.status, r.body.code, r.body.message];

test('delete: groups with their subtrees come back, each with its status, parent and place; older trash stays; jobs on again', async () => {
  const box = mk('Box'), x = mk('X', box.id), p = mk('P', box.id), y = mk('Y', box.id), q = mk('Q', box.id), z = mk('Z', box.id);
  const k1 = mk('K1', p.id), k2 = mk('K2', p.id), g = mk('G', k2.id), arch = mk('Arch', p.id, 'bp_archived'), old = mk('Old', p.id);
  job(p.id, 'p-on'); job(k2.id, 'k2-on'); job(k2.id, 'k2-off', 0);
  assert.equal((await ca('DELETE', `${base}/${old.id}`)).status, 200); // in the trash before
  const r = await bulk({ ids: [k1.id, p.id, q.id], action: 'delete' }); // K1 is under P: it goes with P's group
  assert.equal(r.status, 200);
  const u = r.body.undo;
  assert.equal(u.action, 'delete');
  assert.deepEqual(u.groups.map((x2) => [x2.id, x2.status, x2.parent, x2.before, x2.after]), [[p.id, 'publish', box.id, y.id, x.id], [q.id, 'publish', box.id, z.id, y.id]]);
  assert.deepEqual(u.groups[0].with.sort(), [k1.id, k2.id, g.id, arch.id].sort());
  assert.deepEqual(kidsOf(box.id), ['X', 'Y', 'Z']);
  assert.deepEqual(jobsOf(k2.id), ['k2-off:0', 'k2-on:0:trash']);
  // the order among the siblings changed meanwhile (a move renumbers them): the places still hold
  await ca('POST', `${base}/${y.id}/move`, { parent: box.id, before: x.id });
  assert.deepEqual(kidsOf(box.id), ['Y', 'X', 'Z']);
  const back = await restore(u);
  assert.deepEqual([back.status, back.body.of, back.body.ids], [200, 'delete', [p.id, q.id]]);
  assert.deepEqual([p, q, k1, k2, g, arch, old].map((t) => st(t.id)), ['publish', 'publish', 'publish', 'publish', 'publish', 'bp_archived', 'trash']);
  assert.deepEqual(kidsOf(box.id), ['P', 'Y', 'X', 'Q', 'Z'], 'each in front of its old next sibling, wherever that one is now');
  assert.deepEqual([jobsOf(p.id), jobsOf(k2.id)], [['p-on:1'], ['k2-off:0', 'k2-on:1']], 'the jobs trashed along are on again, the one turned off by hand stays off');
});

test('delete: refused whole when a group changed since (restored by hand), and a second undo of the same record', async () => {
  const box = mk('Box2'), a1 = mk('A1', box.id), a2 = mk('A2', box.id), c2 = mk('C2', a2.id);
  const r = await bulk({ ids: [a1.id, a2.id], action: 'delete' });
  await ca('POST', `${base}/${a2.id}`, { status: 'publish' }); // brought back elsewhere
  assert.deepEqual(said(await restore(r.body.undo)), STALE);
  assert.deepEqual([a1, a2, c2].map((t) => st(t.id)), ['trash', 'publish', 'publish'], 'nothing undone');
  const r2 = await bulk({ ids: [a2.id], action: 'delete' });
  assert.equal((await restore(r2.body.undo)).status, 200);
  assert.deepEqual(said(await restore(r2.body.undo)), STALE, 'once only');
  // a child trashed along that was taken out of the trash by hand: the group is not what it was
  const r3 = await bulk({ ids: [a2.id], action: 'delete' });
  D.run("UPDATE posts SET status = 'publish' WHERE id = :id", { id: c2.id });
  assert.deepEqual(said(await restore(r3.body.undo)), STALE);
  assert.equal(st(a2.id), 'trash');
});

test('finish and archive: done, its date, won\'t-do, the claim and the status come back exactly; the jobs the close turned off come back on', async () => {
  const box = mk('Box3');
  const open = mk('Open', box.id), wasArch = mk('Was archived', box.id, 'bp_archived'), claimed = mk('Claimed', box.id), wont = mk('Wont', box.id), doneB = mk('Done before', box.id);
  job(open.id, 'on'); job(open.id, 'mine-off', 0);
  P.setMeta(claimed.id, '_claim', { seat: 2, at: 1234 });
  P.setMeta(wont.id, '_todo_wontdo', 1);
  P.setMeta(doneB.id, '_todo_done', 1); P.setMeta(doneB.id, '_todo_done_date', '2026-12-01 10:00:00'); P.updatePost(a.id, P.ownedPost(a.id, doneB.id), { status: 'bp_archived' });
  const ids = [open.id, wasArch.id, claimed.id, wont.id];
  const f = await bulk({ ids, action: 'finish' });
  assert.equal(f.status, 200);
  assert.equal(f.body.undo.action, 'finish');
  assert.deepEqual(ids.map((id) => [st(id), kv(id, '_todo_done')]), ids.map(() => ['bp_archived', 1]));
  assert.equal(kv(claimed.id, '_claim'), null, 'a closed task is nobody\'s');
  assert.equal(kv(wont.id, '_todo_wontdo'), 0);
  assert.deepEqual(jobsOf(open.id), ['mine-off:0', 'on:0:archive']);
  assert.equal((await restore(f.body.undo)).status, 200);
  assert.deepEqual(ids.map(st), ['publish', 'bp_archived', 'publish', 'publish']);
  assert.deepEqual(ids.map((id) => kv(id, '_todo_done')), [null, null, null, null], 'no done flag where there was none');
  assert.deepEqual(kv(claimed.id, '_claim'), { seat: 2, at: 1234 });
  assert.equal(kv(wont.id, '_todo_wontdo'), 1);
  assert.deepEqual(jobsOf(open.id), ['mine-off:0', 'on:1']);
  // archive a done task: done and its date come back
  const ar = await bulk({ ids: [doneB.id, open.id], action: 'archive' });
  assert.deepEqual([kv(doneB.id, '_todo_done'), kv(doneB.id, '_todo_done_date'), st(open.id)], [0, '', 'bp_archived']);
  assert.equal((await restore(ar.body.undo)).status, 200);
  assert.deepEqual([kv(doneB.id, '_todo_done'), kv(doneB.id, '_todo_done_date'), st(doneB.id), st(open.id)], [1, '2026-12-01 10:00:00', 'bp_archived', 'publish']);
  assert.deepEqual(jobsOf(open.id), ['mine-off:0', 'on:1']);
  // finish a done one: its old date comes back
  const f2 = await bulk({ ids: [doneB.id], action: 'finish' });
  assert.notEqual(kv(doneB.id, '_todo_done_date'), '2026-12-01 10:00:00');
  await restore(f2.body.undo);
  assert.equal(kv(doneB.id, '_todo_done_date'), '2026-12-01 10:00:00');
  // refused: one of them opened again in between; nothing undone
  const f3 = await bulk({ ids: [open.id, claimed.id], action: 'finish' });
  await ca('POST', `${base}/${claimed.id}/unarchive`);
  assert.deepEqual(said(await restore(f3.body.undo)), STALE);
  assert.deepEqual([st(open.id), kv(open.id, '_todo_done')], ['bp_archived', 1]);
  // an archive record does not undo a finish of the same tasks
  const a3 = await bulk({ ids: [wasArch.id], action: 'archive' });
  await bulk({ ids: [wasArch.id], action: 'finish' });
  assert.deepEqual(said(await restore(a3.body.undo)), STALE);
});

test('day: the old day comes back whole (carry included), a task that had none gets none; refused when a day changed since', async () => {
  const box = mk('Box4'), had = mk('Had', box.id), none = mk('None', box.id), same = mk('Same', box.id);
  await ca('POST', `${base}/${had.id}/task`, { date: '2026-11-03' });
  await ca('POST', `${base}/${had.id}/carry`, { carry: true });
  await ca('POST', `${base}/${same.id}/task`, { date: '2027-01-05' });
  const when = (id) => D.get('SELECT kind, date, carry, created_at FROM todo_when WHERE todo = :id', { id }) || null;
  const before0 = when(had.id);
  const r = await bulk({ ids: [had.id, none.id, same.id], action: 'day', date: '2027-01-05' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.undo.items.map((x) => [x.id, x.when && x.when.date]), [[had.id, '2026-11-03'], [none.id, null], [same.id, '2027-01-05']]);
  assert.equal((await restore(r.body.undo)).status, 200);
  assert.deepEqual(when(had.id), before0);
  assert.equal(when(none.id), null);
  assert.equal(when(same.id).date, '2027-01-05');
  // no day: the days come back
  const c = await bulk({ ids: [had.id], action: 'day', date: null });
  assert.equal(when(had.id), null);
  await restore(c.body.undo);
  assert.deepEqual(when(had.id), before0);
  // changed since: one moved to another day in between
  const r2 = await bulk({ ids: [had.id, none.id], action: 'day', date: '2027-02-01' });
  await ca('POST', `${base}/${none.id}/task`, { date: '2027-02-02' });
  assert.deepEqual(said(await restore(r2.body.undo)), STALE);
  assert.equal(when(had.id).date, '2027-02-01', 'nothing undone');
});

test('move without folders: back under the old parents, in the old order (adjacent ones, a child with its parent, a vanished sibling)', async () => {
  const box = mk('Box5'), dest = mk('Dest', box.id);
  const s = ['a', 'b', 'c', 'd', 'e'].map((t) => mk(t, box.id)), kid = mk('kid', s[0].id), other = mk('other', s[0].id);
  const r = await bulk({ ids: [s[1].id, s[2].id, s[4].id, kid.id], action: 'move', parent: dest.id });
  assert.equal(r.status, 200);
  assert.deepEqual(kidsOf(dest.id), ['b', 'c', 'e', 'kid']);
  assert.deepEqual(r.body.undo.items.map((x) => [x.id, x.parent, x.before]), [[s[1].id, box.id, s[2].id], [s[2].id, box.id, s[3].id], [s[4].id, box.id, 0], [kid.id, s[0].id, other.id]]);
  assert.equal((await restore(r.body.undo)).status, 200);
  assert.deepEqual(kidsOf(box.id), ['Dest', 'a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(kidsOf(s[0].id), ['kid', 'other']);
  assert.deepEqual(kidsOf(dest.id), []);
  // the next sibling went to the trash meanwhile: after the old previous one
  const r2 = await bulk({ ids: [s[2].id], action: 'move', parent: dest.id });
  await ca('DELETE', `${base}/${s[3].id}`);
  await restore(r2.body.undo);
  assert.deepEqual(kidsOf(box.id), ['Dest', 'a', 'b', 'c', 'e']);
  // moved elsewhere in between: refused, nothing undone
  const r3 = await bulk({ ids: [s[1].id, s[4].id], action: 'move', parent: dest.id });
  await ca('POST', `${base}/${s[4].id}/move`, { parent: s[0].id });
  assert.deepEqual(said(await restore(r3.body.undo)), STALE);
  assert.deepEqual(kidsOf(dest.id), ['b']);
  // the next sibling was deleted for good meanwhile: a place that is gone (after the previous one), not a refusal
  const f1 = mk('f1', box.id), f2 = mk('f2', box.id), f3 = mk('f3', box.id);
  const r5 = await bulk({ ids: [f2.id], action: 'move', parent: dest.id });
  assert.equal((await ca('DELETE', `${base}/${f3.id}?force=true`)).status, 200);
  assert.equal(D.get('SELECT COUNT(*) AS n FROM posts WHERE id = :id', { id: f3.id }).n, 0);
  assert.equal((await restore(r5.body.undo)).status, 200);
  const k5 = kidsOf(box.id);
  assert.equal(k5.indexOf('f2'), k5.indexOf('f1') + 1, k5.join());
  // a task of the record deleted for good: stale, not "not yours"
  const r6 = await bulk({ ids: [f1.id], action: 'move', parent: dest.id });
  await ca('DELETE', `${base}/${f1.id}?force=true`);
  assert.deepEqual(said(await restore(r6.body.undo)), STALE);
  // the old parent went to the trash: refused
  const r4 = await bulk({ ids: [kid.id], action: 'move', parent: dest.id });
  await bulk({ ids: [s[0].id], action: 'delete' });
  assert.deepEqual(said(await restore(r4.body.undo)), STALE);
});

test('a bulk move that carried folders answers no undo record; a restore that would move a folder now is refused', async () => {
  const box = mk('Box6'), dest = mk('Dest6', box.id), plain = mk('Plain6', box.id);
  const r = await bulk({ ids: [plain.id], action: 'move', parent: dest.id });
  // a folder appears under the moved task: putting it back would move that folder
  const f = mk('Files6', plain.id);
  D.run('INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (:id, :uid, :p, 0, 0)', { id: f.id, uid: a.id, p: 'box6/dest6/plain6/files6' });
  assert.deepEqual(said(await restore(r.body.undo)), STALE);
  assert.deepEqual(kidsOf(dest.id), ['Plain6']);
  // (that a move which carried folders answers undo: null is checked with the fake workspace: test/routes/folder-move.test.js)
  const w = await bulk({ ids: [plain.id], action: 'move', parent: box.id });
  assert.deepEqual([w.status, w.body.code], [409, 'bp_move_files']);
});

test('tenancy: another member\'s ids in a record refuse the whole request; another member cannot apply my record', async () => {
  const box = mk('Box7'), m1 = mk('M1', box.id), m2 = mk('M2', box.id);
  const theirs = mk('Theirs', 0, 'publish', b.id);
  const r = await bulk({ ids: [m1.id, m2.id], action: 'delete' });
  assert.equal((await restore(r.body.undo, cb)).status, 404, 'my record, their session');
  assert.deepEqual([st(m1.id), st(m2.id)], ['trash', 'trash']);
  const forged = { action: 'delete', groups: [...r.body.undo.groups, { id: theirs.id, status: 'publish', parent: 0, before: 0, after: 0, with: [] }] };
  const f = await restore(forged);
  assert.deepEqual([f.status, f.body.code], [404, 'bp_not_todo']);
  assert.deepEqual([st(m1.id), st(m2.id), st(theirs.id)], ['trash', 'trash', 'publish'], 'nothing undone');
  const forged2 = { action: 'move', parent: 0, items: [{ id: m1.id, parent: theirs.id, before: 0, after: 0 }] };
  assert.equal((await restore(forged2)).status, 404);
  assert.equal((await restore({ ...r.body.undo, groups: [{ ...r.body.undo.groups[0], with: [theirs.id] }] })).status, 404);
  assert.equal((await restore(r.body.undo)).status, 200);
  assert.deepEqual([st(m1.id), st(m2.id)], ['publish', 'publish']);
  // a malformed record
  assert.equal((await restore({ action: 'nope' })).status, 400);
  assert.equal((await restore({ action: 'finish', items: [] })).status, 400);
});

test('pause / resume answer the flag before', async () => {
  const t = mk('Paused');
  const p1 = (await ca('POST', `${base}/${t.id}/pause`)).body;
  assert.deepEqual([p1.paused, p1.was], [true, { paused: false }]);
  const p2 = (await ca('POST', `${base}/${t.id}/resume`)).body;
  assert.deepEqual([p2.paused, p2.was], [false, { paused: true }]);
});
