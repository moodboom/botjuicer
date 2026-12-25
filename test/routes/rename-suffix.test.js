// Rename and the generated folder name (owner 2026-12-22): a name that is taken gets the suffix (both for a task with a folder and a directory
// task), the swap of two names, a rename compared with the folder's ACTUAL last segment, an unrelated edit moves nothing.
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
const CAPS = await import('../../server/lib/caps.js');
const { growSlug } = await import('../../server/lib/projects.js');
const fd = await startFakeDocker();
let app, ca, cb, ag, relocs, a, b, ws;
before(async () => { app = await makeApp(); });
after(async () => { await app.close(); await fd.close(); });
beforeEach(async () => {
  for (const t of ['task_dir', 'post_kv', 'posts']) D.run(`DELETE FROM ${t}`);
  D.run('DELETE FROM site_kv WHERE key = :k', { k: T.TREE_PATHS_FLAG });
  D.run('DELETE FROM site_kv WHERE key = :k', { k: 'dir_pins_done' });
  a = await addUser(); b = await addUser(); ca = client(app, await sessionFor(a)); cb = client(app, await sessionFor(b));
  fd.reset(); (await import('../../server/lib/runtime/index.js')).resetCache(); process.env.MAM_RUNTIME = 'docker';
  for (const u of [a, b]) fd.seed(`mam-sandbox-u${u.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(u.id) }, ip: '127.0.0.1' });
  ws = fakeWorkspace(); relocs = ws.relocs; // a workspace that answers every op as mam-ops does, from its simulated disk
  ag = fakeAgent({ ops: (op, args) => ws.ops(op, args) }).install();
});
afterEach(() => { resetAgent(); });
const base = '/api/bp/v1/todo';
const mk = (title, parent, uid = a.id) => P.createPost(uid, 'todo', { title, parent: parent || 0, status: 'publish' });
const folder = (id, path, uid = a.id) => { D.run('INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (:id, :uid, :p, 0, 0)', { id, uid, p: path }); ws.add(path + '/README.md'); };
const proj = (title, path, parent) => { const t = mk(title, parent); folder(t.id, path); return t; };
const dir = (id) => D.get('SELECT full_path FROM task_dir WHERE todo = :id', { id })?.full_path;
const row = (id) => D.get('SELECT * FROM posts WHERE id = :id', { id });
const kids = (parent) => D.all(`SELECT id, title FROM posts WHERE user_id = :uid AND type = 'todo' AND status != 'trash' AND ${parent ? 'parent_id = :p' : '(parent_id IS NULL OR parent_id = 0)'} ORDER BY menu_order, id`, parent ? { uid: a.id, p: parent } : { uid: a.id });
const titles = (parent) => kids(parent).map((k) => k.title);
const dirTask = (parent, name) => kids(parent).find((k) => P.getMeta(k.id, F.DIR_NAME_KEY, '') === name);

const plan = (id, title) => F.renamePlan(a.id, id, title).plan.map((p) => [p.from, p.to]);

test('rename into a name another folder under the same parent has: the next suffix, shown by the dialog, moved by the rename', async () => {
  const x = proj('X', 'a/x'); proj('Y', 'a/y'); T.treeFromPaths(a.id);
  let r = await ca('POST', `${base}/${x.id}/rename`, { title: 'Y' });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_move_files']);
  assert.deepEqual(r.body.folders.map((f) => [f.from, f.to]), [['a/x', 'a/y-2']], 'the dialog lists the suffixed folder');
  r = await ca('POST', `${base}/${x.id}/rename`, { title: 'Y', move_files: true, folders: r.body.folders });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([row(x.id).title, dir(x.id), ws.exists('a/x'), ws.exists('a/y-2')], ['Y', 'a/y-2', false, true]);
  assert.deepEqual(r.body.moved.map((m) => [m.from, m.to]), [['a/x', 'a/y-2']], 'the answer (and so the toast) names the suffixed folder');
  const z = proj('Z', 'a/z'); // a third one: y and y-2 are taken
  assert.deepEqual(plan(z.id, 'y'), [['a/z', 'a/y-3']]);
  assert.deepEqual(plan(z.id, 'Y!'), [['a/z', 'a/y-3']]);
});

test('the swap of two names: each rename lands on a free or suffixed name, the second finds the first one\'s old name free', async () => {
  const x = proj('X', 'a/x'), y = proj('Y', 'a/y'); T.treeFromPaths(a.id);
  assert.deepEqual(plan(x.id, 'Y'), [['a/x', 'a/y-2']]);
  let r = await ca('POST', `${base}/${x.id}/rename`, { title: 'Y', move_files: true });
  assert.equal(r.status, 200);
  assert.deepEqual(plan(y.id, 'X'), [['a/y', 'a/x']], 'a/x is free now');
  r = await ca('POST', `${base}/${y.id}/rename`, { title: 'X', move_files: true });
  assert.deepEqual([r.status, dir(x.id), dir(y.id)], [200, 'a/y-2', 'a/x']);
  // and back: the first gets its own old name again when it is free
  assert.deepEqual(plan(x.id, 'X'), [['a/y-2', 'a/x-2']], 'a/x is held by the other now: suffix');
});

test('a directory task renamed into a taken name gets the suffix; its folders follow', () => {
  proj('B', 'a/b'); proj('C', 'a/c'); proj('Zeta', 'zeta'); T.treeFromPaths(a.id);
  const A = dirTask(0, 'a');
  assert.deepEqual(plan(A.id, 'Zeta').sort(), [['a/b', 'zeta-2/b'], ['a/c', 'zeta-2/c']]);
  assert.equal(F.renamePlan(a.id, A.id, 'Zeta').dirName, 'zeta-2');
  assert.deepEqual(F.renamePlan(a.id, A.id, 'Zeta').plan.dirs.map((d) => [d.from, d.to]), [['a', 'zeta-2']]);
  assert.deepEqual(plan(A.id, 'Elsewhere').sort(), [['a/b', 'elsewhere/b'], ['a/c', 'elsewhere/c']]);
  // a name held by a directory (folders inside it) is taken too
  proj('Inner', 'lib/inner'); T.treeFromPaths(a.id);
  assert.deepEqual(plan(A.id, 'Lib').map((p) => p[1]).sort(), ['lib-2/b', 'lib-2/c']);
});

test('a name held by a former project (remembered folder) is taken; capitals do not matter', () => {
  const x = proj('X', 'a/x'); P.setMeta(mk('old').id, '_task_dir_was', 'a/gone'); proj('Camel', 'a/camel'); T.treeFromPaths(a.id);
  assert.deepEqual(plan(x.id, 'Gone'), [['a/x', 'a/gone-2']]);
  assert.deepEqual(plan(x.id, 'CAMEL'), [['a/x', 'a/camel-2']]);
});

test('a rename compares the new generated name with the folder\'s ACTUAL last segment', () => {
  const t = proj('Old Name', 'a/new-name'), u = proj('Foo', 'a/foo-2'), v = proj('Café', 'a/caf'), w = proj('Foo Bar', 'a/Foo_Bar'); proj('Foo again', 'a/foo'); T.treeFromPaths(a.id);
  assert.deepEqual(plan(t.id, 'New Name'), [], 'the folder already has the name the new title gives: nothing moves');
  assert.deepEqual(plan(u.id, 'Foo!'), [], 'same generated name as the old title: an unrelated edit moves nothing');
  assert.deepEqual(plan(u.id, 'FOO'), [], 'case only');
  assert.deepEqual(plan(v.id, 'Café'), [], 're-saved');
  assert.deepEqual(plan(v.id, 'CAFÉ'), []);
  assert.deepEqual(plan(v.id, 'Cafe Bar'), [['a/caf', 'a/cafe-bar']], 'a legacy folder is renamed to the generated name when the member renames the task');
  assert.deepEqual(plan(w.id, 'Foo Bar!'), []);
  assert.deepEqual(plan(w.id, 'Foo Baz'), [['a/Foo_Bar', 'a/foo-baz']]);
  assert.deepEqual(plan(u.id, 'Foo Two'), [['a/foo-2', 'a/foo-two']]);
  assert.deepEqual(plan(u.id, 'Bar'), [['a/foo-2', 'a/bar']]);
});

test('a title save that does not change the generated name never renames a legacy folder (updatePost passes)', () => {
  const v = proj('Café', 'a/caf'); T.treeFromPaths(a.id);
  P.updatePost(a.id, row(v.id), { title: 'café' });
  P.updatePost(a.id, row(v.id), { title: 'CAFÉ!' });
  assert.deepEqual([row(v.id).title, dir(v.id)], ['CAFÉ!', 'a/caf']);
});

test('the generator for a folder: symbols as words and accents in the grown name', async () => {
  const t = mk('C++ Notes'); const r = await ca('POST', `${base}/${t.id}/folder`, {});
  assert.deepEqual([r.status, r.body.full_path], [200, 'c-plus-plus-notes']);
  const t2 = mk('Café'); const r2 = await ca('POST', `${base}/${t2.id}/folder`, {});
  assert.equal(r2.body.full_path, 'cafe');
  const t3 = mk('Café!'); const r3 = await ca('POST', `${base}/${t3.id}/folder`, {});
  assert.equal(r3.body.full_path, 'cafe-2', 'creating a second one with the same generated name: suffix as before');
});

test('a native title without the switch gives project; with it, the native folder (grown on the fake workspace)', async () => {
  const was = process.env.MAM_NATIVE_FOLDER_NAMES;
  try {
    delete process.env.MAM_NATIVE_FOLDER_NAMES;
    const t0 = mk('日本語'); assert.equal((await ca('POST', `${base}/${t0.id}/folder`, {})).body.full_path, 'project');
    process.env.MAM_NATIVE_FOLDER_NAMES = '1';
    const t1 = mk('日本語'); const r = await ca('POST', `${base}/${t1.id}/folder`, {});
    assert.deepEqual([r.status, r.body.full_path], [200, '日本語']);
    const t2 = mk('Привет'); assert.equal((await ca('POST', `${base}/${t2.id}/folder`, {})).body.full_path, 'привет');
    const rn = await ca('POST', `${base}/${t1.id}/rename`, { title: 'Ελλάδα', move_files: true });
    assert.deepEqual([rn.status, dir(t1.id)], [200, 'ελλάδα']);
  } finally { if (was === undefined) delete process.env.MAM_NATIVE_FOLDER_NAMES; else process.env.MAM_NATIVE_FOLDER_NAMES = was; }
});

// ---- the directory of a plain parent is PINNED (lib/dirPins.js): a changed generator never moves it in the tree's eyes ----
const DP = await import('../../server/lib/dirPins.js');
const pin = (id) => P.getMeta(id, F.DIR_PIN_KEY, '');

test('"R&D": a parent made with the OLD generator (folders at r-d/): the backfill pins it, tree-check is clean, a new child lands in r-d/, a rename moves r-d with its children', async () => {
  const parent = mk('R&D'); const site = proj('Site', 'r-d/site', parent.id); const lab = proj('Lab', 'r-d/lab', parent.id);
  const free = CAPS.openTodos(a.id);
  assert.equal(T.treeCheck(a.id).length, 2, 'before the backfill the tree derives r-and-d from the title: both children look misplaced');
  const dry = DP.backfillDirPins({ dry: true }); assert.deepEqual([dry.pinned, dry.conflicts, dry.nofit], [1, 0, 0]); assert.equal(pin(parent.id), '', 'dry: nothing written');
  const r = DP.backfillDirPins(); assert.deepEqual([r.users, r.pinned, r.conflicts, r.nofit], [1, 1, 0, 0]);
  assert.equal(pin(parent.id), 'r-d'); assert.deepEqual(T.treeCheck(a.id), []);
  assert.equal(CAPS.openTodos(a.id), free, 'a pin does not make it a free directory task (caps unchanged)');
  assert.equal(P.getMeta(parent.id, F.DIR_NAME_KEY, ''), '');
  const again = DP.backfillDirPins(); assert.equal(again.pinned, 0, 'the site flag: once per database');
  assert.equal(DP.backfillDirPins({ force: true }).pinned, 0, 'and idempotent when forced');
  const kid = mk('New one', parent.id);
  assert.equal(T.newFolderPath(a.id, kid.id, 'new-one'), 'r-d/new-one');
  const g = await ca('POST', `${base}/${kid.id}/folder`, {}); assert.equal(g.body.full_path, 'r-d/new-one');
  // a rename of the parent: the real directory moves to the newly generated name, the children with it, and the dialog lists them
  const want = growSlug('R&D Labs');
  assert.deepEqual(plan(parent.id, 'R&D Labs').sort(), [['r-d/lab', `${want}/lab`], ['r-d/new-one', `${want}/new-one`], ['r-d/site', `${want}/site`]]);
  let rn = await ca('POST', `${base}/${parent.id}/rename`, { title: 'R&D Labs' }); assert.deepEqual([rn.status, rn.body.code], [409, 'bp_move_files']);
  rn = await ca('POST', `${base}/${parent.id}/rename`, { title: 'R&D Labs', move_files: true, folders: rn.body.folders });
  assert.equal(rn.status, 200, JSON.stringify(rn.body));
  assert.deepEqual([dir(site.id), dir(lab.id), pin(parent.id)], [`${want}/site`, `${want}/lab`, want]);
  assert.deepEqual(T.treeCheck(a.id), []);
  assert.equal(P.getMeta(parent.id, F.DIR_NAME_KEY, ''), '', 'still a plain task');
});

test('a parent with a 70-character title and one with an accent: pinned at what the children real paths show', () => {
  const long = mk('abcdefg '.repeat(9).trim()); proj('Kid', 'abcdefg-abcdefg-abcdefg-abcdefg-abcdefg-abcdefg-abcdefg-abcd/kid', long.id); // the old generator cut at 60 characters hard
  const cafe = mk('Café'); proj('Bar', 'caf/bar', cafe.id); // the old generator dropped the é
  assert.notEqual(growSlug(long.title), 'abcdefg-abcdefg-abcdefg-abcdefg-abcdefg-abcdefg-abcdefg-abcd');
  assert.equal(T.treeCheck(a.id).length, 2);
  const r = DP.backfillDirPins({ force: true }); assert.deepEqual([r.pinned, r.conflicts, r.nofit], [2, 0, 0]);
  assert.equal(pin(long.id), 'abcdefg-abcdefg-abcdefg-abcdefg-abcdefg-abcdefg-abcdefg-abcd'); assert.equal(pin(cafe.id), 'caf');
  assert.deepEqual(T.treeCheck(a.id), []);
  assert.deepEqual(plan(cafe.id, 'Cafe Bar'), [['caf/bar', 'cafe-bar/bar']]);
});

test('the backfill leaves children that disagree and paths that do not fit the tree alone, and reports them', () => {
  const split = mk('Split'); proj('A', 'one/a', split.id); proj('B', 'two/b', split.id);
  const top = mk('Top'); proj('C', 'c', top.id); // a folder at the top level under a plain parent: the path ran out
  const deep = mk('Deep', mk('Outer').id); proj('D', 'x/y/d', deep.id); // the grandparent would be x, the parent y: fits; the outer plain task is x
  const r = DP.backfillDirPins({ force: true });
  assert.deepEqual([r.conflicts, r.nofit], [1, 1], r.list.join(' | '));
  assert.equal(pin(split.id), ''); assert.equal(pin(top.id), ''); assert.equal(pin(deep.id), 'y');
  assert.equal(r.list.length, 2);
});

test('a plain parent gets its pin when the first folder lands beneath it (grow), and a move that puts a folder under it', async () => {
  const parent = mk('Plan & Notes'); const kid = mk('Kid', parent.id);
  const g = await ca('POST', `${base}/${kid.id}/folder`, {});
  assert.equal(g.body.full_path, 'plan-and-notes/kid'); assert.equal(pin(parent.id), 'plan-and-notes');
  const p2 = mk('50% Done'); const solo = proj('Solo', 'solo');
  const mv = await ca('POST', `${base}/${solo.id}/move`, { parent: p2.id, move_files: true });
  assert.equal(mv.status, 200, JSON.stringify(mv.body)); assert.equal(dir(solo.id), '50-percent-done/solo'); assert.equal(pin(p2.id), '50-percent-done');
});

// ---- the taken-name edge cases of a rename ----
test('every suffix taken: an explicit refusal, not a taken name planned anyway', () => {
  const x = proj('X', 'a/x'); proj('Z', 'a/z');
  for (let n = 2; n <= 100; n++) proj(`Z${n}`, `a/z-${n}`);
  assert.throws(() => F.renamePlan(a.id, x.id, 'Z'), (e) => e.code === 'bp_move_taken' && /No free folder name could be found for "Z"/.test(e.message));
});

test('a task\'s own remembered folder does not count against it (a former project renamed back); another task\'s does', () => {
  const x = proj('X', 'a/x'), y = proj('Y', 'a/y');
  P.setMeta(x.id, '_task_dir_was', 'a/old'); P.setMeta(y.id, '_task_dir_was', 'a/other');
  assert.deepEqual(plan(x.id, 'Old'), [['a/x', 'a/old']]);
  assert.deepEqual(plan(x.id, 'Other'), [['a/x', 'a/other-2']]);
});

test('a name that exists only on disk: the workspace refuses, the plan is made again with the next suffix, the member confirms the new list', async () => {
  const x = proj('X', 'a/x'); ws.add('a/hand-made/notes.txt'); T.treeFromPaths(a.id);
  let r = await ca('POST', `${base}/${x.id}/rename`, { title: 'Hand Made' }); 
  assert.deepEqual([r.status, r.body.code, r.body.folders.map((f) => f.to)], [409, 'bp_move_files', ['a/hand-made']], 'the registry cannot know the folder');
  const shown = r.body.folders;
  r = await ca('POST', `${base}/${x.id}/rename`, { title: 'Hand Made', move_files: true, folders: shown });
  assert.deepEqual([r.status, r.body.code, r.body.folders.map((f) => f.to)], [409, 'bp_move_files', ['a/hand-made-2']], 'the dialog asks again with the folder that will really be made');
  assert.deepEqual([row(x.id).title, dir(x.id)], ['X', 'a/x'], 'nothing moved');
  r = await ca('POST', `${base}/${x.id}/rename`, { title: 'Hand Made', move_files: true, folders: r.body.folders });
  assert.deepEqual([r.status, dir(x.id), row(x.id).title], [200, 'a/hand-made-2', 'Hand Made']);
  assert.ok(ws.exists('a/hand-made/notes.txt'), 'the hand-made folder is untouched');
});

test('the same for a session (no list shown): it goes straight to the next suffix', async () => {
  const x = proj('X', 'a/x'); ws.add('a/disk-only/f.txt'); T.treeFromPaths(a.id);
  const r = await ca('POST', `${base}/${x.id}/rename`, { title: 'Disk Only', move_files: true });
  assert.deepEqual([r.status, dir(x.id)], [200, 'a/disk-only-2']);
});

// ---- moves: the same suffix ----
test('a move into a parent that already holds the folder name: the suffix, listed by the dialog and moved to', async () => {
  const g = proj('G', 'g'); proj('Beta', 'g/beta'); const t = proj('Beta again', 'other/beta'); T.treeFromPaths(a.id);
  let r = await ca('POST', `${base}/${t.id}/move`, { parent: g.id });
  assert.deepEqual([r.status, r.body.code, r.body.folders.map((f) => [f.from, f.to])], [409, 'bp_move_files', [['other/beta', 'g/beta-2']]]);
  r = await ca('POST', `${base}/${t.id}/move`, { parent: g.id, move_files: true, folders: r.body.folders });
  assert.deepEqual([r.status, dir(t.id), r.body.moved.map((m) => m.to)], [200, 'g/beta-2', ['g/beta-2']]);
  assert.ok(ws.exists('g/beta-2/README.md') && ws.exists('g/beta/README.md'));
});

test('a moved folder\'s children follow its suffixed name; two moved folders with one name get different ones', () => {
  const g = proj('G', 'g'); proj('Beta', 'g/beta');
  const t = proj('Beta again', 'other/beta'); proj('Kid', 'other/beta/kid', t.id);
  const u = proj('Beta third', 'third/beta');
  T.treeFromPaths(a.id);
  assert.deepEqual(F.folderPlan(a.id, [{ id: t.id, parent: g.id }]).map((p) => [p.from, p.to]).sort(), [['other/beta', 'g/beta-2'], ['other/beta/kid', 'g/beta-2/kid']]);
  assert.deepEqual(F.folderPlan(a.id, [{ id: t.id, parent: g.id }, { id: u.id, parent: g.id }]).map((p) => p.to).filter((x) => !x.endsWith('/kid')).sort(), ['g/beta-2', 'g/beta-3']);
});

// ---- the names a project keeps for itself ----
test('reserved child names: inside a project\'s folder a generated "sources", "upload", "links", "build" ... gets the suffix; at the top level they are free', async () => {
  const { RESERVED_CHILD_NAMES, DOT_NAMES_OF_A_PROJECT } = await import('../../server/lib/folderName.js');
  assert.deepEqual([...RESERVED_CHILD_NAMES].sort(), ['build', 'dist', 'links', 'node_modules', 'sources', 'todo-chat.md', 'upload']);
  (await import('../../server/lib/tiers.js')).setTier(a.id, 'unlimited'); // (the default tier caps projects)
  const pr = proj('Web', 'web');
  for (const name of ['Sources', 'Upload', 'Links', 'Build', 'dist', 'node_modules']) {
    const k = mk(name, pr.id); const g = await ca('POST', `${base}/${k.id}/folder`, {});
    assert.equal(g.body.full_path, `web/${growSlug(name)}-2`, name + ' ' + JSON.stringify(g.body));
  }
  const top = mk('Sources'); assert.equal((await ca('POST', `${base}/${top.id}/folder`, {})).body.full_path, 'sources', 'at the top level of the workspace: free');
  const fine = mk('Docs', pr.id); assert.equal((await ca('POST', `${base}/${fine.id}/folder`, {})).body.full_path, 'web/docs');
  // rename and move
  const x = proj('X', 'web/x');
  assert.deepEqual(plan(x.id, 'Upload'), [['web/x', 'web/upload-3']]); /* upload-2 is the grown one above */ assert.deepEqual(plan(x.id, 'Todo Chat.md'), [['web/x', 'web/todo-chat.md-2']]);
  const free = proj('Links', 'elsewhere/links'); T.treeFromPaths(a.id);
  assert.deepEqual(F.folderPlan(a.id, [{ id: free.id, parent: pr.id }]).map((p) => p.to), ['web/links-3']);
  for (const n of DOT_NAMES_OF_A_PROJECT) assert.notEqual(growSlug(n), n.toLowerCase(), 'a generated name never starts with a dot: ' + n);
  for (const n of DOT_NAMES_OF_A_PROJECT) assert.ok(!growSlug(n).startsWith('.'));
});

// ---- a pinned plain parent moved into a parent that holds its directory name; disk-only names on a move; undo ----
test('moving a pinned plain parent (folders beneath it) under a parent that holds its name: the directory takes the suffix, the children follow, the pin is written', async () => {
  const px = mk('X'); const kid = proj('Kid', 'x/kid', px.id); const b = proj('B', 'b'); proj('Held', 'b/x', b.id);
  DP.backfillDirPins({ force: true }); assert.equal(pin(px.id), 'x');
  const p = F.folderPlan(a.id, [{ id: px.id, parent: b.id }]);
  assert.deepEqual(p.map((q) => [q.from, q.to]), [['x/kid', 'b/x-2/kid']]); assert.deepEqual(p.pins.map((q) => [q.id, q.name, q.key]), [[px.id, 'x-2', F.DIR_PIN_KEY]]);
  let r = await ca('POST', `${base}/${px.id}/move`, { parent: b.id });
  assert.deepEqual([r.status, r.body.code, r.body.folders.map((f) => f.to)], [409, 'bp_move_files', ['b/x-2/kid']]);
  r = await ca('POST', `${base}/${px.id}/move`, { parent: b.id, move_files: true, folders: r.body.folders });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([dir(kid.id), pin(px.id)], ['b/x-2/kid', 'x-2']); assert.deepEqual(T.treeCheck(a.id), []);
  assert.ok(ws.exists('b/x/README.md') && ws.exists('b/x-2/kid/README.md') && !ws.exists('x/kid/README.md'));
});

test('a move whose new name exists on disk only: the workspace refuses, the next suffix is planned and shown again (dialog) or taken at once (a session)', async () => {
  const g = proj('G', 'g'); ws.add('g/hand/f.txt'); const t = proj('Hand', 'other/hand'); const u = proj('Hand two', 'other2/hand-two'); ws.add('g/hand-two/f.txt'); T.treeFromPaths(a.id);
  let r = await ca('POST', `${base}/${t.id}/move`, { parent: g.id });
  assert.deepEqual([r.status, r.body.folders.map((f) => f.to)], [409, ['g/hand']]);
  r = await ca('POST', `${base}/${t.id}/move`, { parent: g.id, move_files: true, folders: r.body.folders });
  assert.deepEqual([r.status, r.body.code, r.body.folders.map((f) => f.to)], [409, 'bp_move_files', ['g/hand-2']], 'the dialog asks again with the folder that will really be made');
  assert.equal(dir(t.id), 'other/hand');
  r = await ca('POST', `${base}/${t.id}/move`, { parent: g.id, move_files: true, folders: r.body.folders });
  assert.deepEqual([r.status, dir(t.id)], [200, 'g/hand-2']);
  r = await ca('POST', `${base}/${u.id}/move`, { parent: g.id, move_files: true });
  assert.deepEqual([r.status, dir(u.id)], [200, 'g/hand-two-2']);
});

test('undo of a suffixed move: moving back where the name is free gives the original name again (not old/name-2)', async () => {
  const g = proj('G', 'g'); proj('Beta', 'g/beta'); const t = proj('Beta', 'other/beta'); T.treeFromPaths(a.id);
  const other = dirTask(0, 'other');
  let r = await ca('POST', `${base}/${t.id}/move`, { parent: g.id, move_files: true });
  assert.deepEqual([r.status, dir(t.id)], [200, 'g/beta-2']);
  r = await ca('POST', `${base}/${t.id}/move`, { parent: other.id, move_files: true });
  assert.deepEqual([r.status, dir(t.id)], [200, 'other/beta']);
  assert.deepEqual(F.folderPlan(a.id, [{ id: proj('Seven', 'q/odd-7').id, parent: g.id }]).map((p) => p.to), ['g/odd-7'], 'a name that is not a collision suffix of the title is never touched');
});

// ---- A5 (review fixes 2026-12-23): only a name the collision rule itself suffixed is ever de-suffixed ----
test('A5 a legacy taxes-2025 (title "Taxes"), foo-5 and taxes-2026 keep their names on a move; two siblings never swap', () => {
  const g = proj('G', 'g');
  const t1 = proj('Taxes', 'old/taxes-2025'), t2 = proj('Taxes', 'old/taxes-2026'), f = proj('Foo', 'old/foo-5');
  const s1 = proj('Beta', 'pair/beta-2'), s2 = proj('Beta', 'pair/beta');
  T.treeFromPaths(a.id);
  const to = (moves) => Object.fromEntries(F.folderPlan(a.id, moves.map((m) => ({ id: m.id, parent: g.id }))).map((p) => [p.id, p.to]));
  assert.deepEqual(to([t1]), { [t1.id]: 'g/taxes-2025' });
  assert.deepEqual(to([t1, t2, f]), { [t1.id]: 'g/taxes-2025', [t2.id]: 'g/taxes-2026', [f.id]: 'g/foo-5' });
  assert.deepEqual(to([s1, s2]), { [s1.id]: 'g/beta-2', [s2.id]: 'g/beta' }, 'a pair of siblings goes over as it is');
});

test('A5 a folder the collision rule suffixed goes back to its base name (a marker), only where that is free; never another suffix', async () => {
  const g = proj('G', 'g'); proj('Beta', 'g/beta'); const t = proj('Beta', 'other/beta'); T.treeFromPaths(a.id);
  const other = dirTask(0, 'other');
  let r = await ca('POST', `${base}/${t.id}/move`, { parent: g.id, move_files: true });
  assert.deepEqual([r.status, dir(t.id), F.suffixOf(t.id)], [200, 'g/beta-2', 'beta'], 'the move wrote the marker in its transaction');
  const g2 = proj('G2', 'g2'); proj('Beta', 'g2/beta');
  r = await ca('POST', `${base}/${t.id}/move`, { parent: g2.id, move_files: true });
  assert.deepEqual([r.status, dir(t.id), F.suffixOf(t.id)], [200, 'g2/beta-2', 'beta'], 'beta is not free there: the current leaf is kept (not beta-3), the marker stays');
  r = await ca('POST', `${base}/${t.id}/move`, { parent: other.id, move_files: true });
  assert.deepEqual([r.status, dir(t.id), F.suffixOf(t.id)], [200, 'other/beta', ''], 'the undo: the original name, the marker cleared');
});

test('A5 a second folder with the generated name is suffixed with its marker; a rename writes and clears it', async () => {
  const x = mk('Cafe'); const y = mk('Cafe');
  let r = await ca('POST', `${base}/${x.id}/folder`, {}); const r2 = await ca('POST', `${base}/${y.id}/folder`, {});
  assert.deepEqual([r.body.full_path, r2.body.full_path, F.suffixOf(x.id), F.suffixOf(y.id)], ['cafe', 'cafe-2', '', 'cafe']);
  const rn = await ca('POST', `${base}/${y.id}/rename`, { title: 'Bar', move_files: true });
  assert.equal(rn.status, 200, JSON.stringify(rn.body));
  assert.deepEqual([dir(y.id), F.suffixOf(y.id)], ['bar', ''], 'a rename to a free name clears the marker');
  const z = mk('Qux'); await ca('POST', `${base}/${z.id}/folder`, {});
  const rn2 = await ca('POST', `${base}/${y.id}/rename`, { title: 'Qux', move_files: true });
  assert.equal(rn2.status, 200, JSON.stringify(rn2.body));
  assert.deepEqual([dir(y.id), F.suffixOf(y.id)], ['qux-2', 'qux'], 'a rename into a taken name writes it');
});
