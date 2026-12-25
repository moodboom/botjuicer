// A task moved in the tree takes its folder along (lib/folderMove.js): the path rule, the refusals, the member's word (move_files, "Always ask"),
// the workspace op first and one transaction after it, the inverse op when the transaction fails.
import { addUser, client, freshDb, makeApp, sessionFor, fakeAgent, resetAgent } from '../helpers.js';
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeDocker } from '../docker-fake.js';
import { opsReply } from '../../dev/stubs/fake-ops.js';
await freshDb();
const P = await import('../../server/lib/posts.js');
const D = await import('../../server/lib/db.js');
const F = await import('../../server/lib/folderMove.js');
const fd = await startFakeDocker();
let app, a, b, ca, cb, ag, relocs, relocClosed = [];
before(async () => { app = await makeApp(); a = await addUser(); b = await addUser(); ca = client(app, await sessionFor(a)); cb = client(app, await sessionFor(b)); });
after(async () => { await app.close(); await fd.close(); });
beforeEach(async () => {
  fd.reset(); (await import('../../server/lib/runtime/index.js')).resetCache(); process.env.MAM_RUNTIME = 'docker';
  for (const u of [a, b]) fd.seed(`mam-sandbox-u${u.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(u.id) }, ip: '127.0.0.1' });
  relocs = [];
  ag = fakeAgent({ ops: (op, args) => { if (op === 'project_relocate') { relocs.push(args.moves); return { ok: true, moved: args.moves, closed: relocClosed }; } return opsReply(op, args); } }).install();
  D.run('DELETE FROM user_kv WHERE key = :k', { k: F.PENDING_KEY });
});
afterEach(() => { resetAgent(); });
const base = '/api/bp/v1/todo';
const mk = (title, parent, uid = a.id) => P.createPost(uid, 'todo', { title, parent: parent || 0, status: 'publish' });
const folder = (id, path, uid = a.id) => D.run('INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (:id, :uid, :p, 0, 0)', { id, uid, p: path });
const dir = (id) => D.get('SELECT full_path FROM task_dir WHERE todo = :id', { id })?.full_path;
const plan = (moves) => F.folderPlan(a.id, moves).map((p) => [p.id, p.from, p.to]);

test('the path rule: a parent with a folder; folderless ancestors as plain directories (their slugs); the top level; a nested subtree; order only and no folder move nothing', () => {
  const work = mk('Work'); folder(work.id, 'work');
  const life = mk('Life projects'); const garden = mk('Garden plan', life.id);
  const daw = mk('daw'); folder(daw.id, 'other/daw');
  const inner = mk('mixing', daw.id); folder(inner.id, 'other/daw/mixing');
  const plain = mk('plain step', daw.id);
  const loose = mk('Loose');
  // under a task with a folder
  assert.deepEqual(plan([{ id: daw.id, parent: work.id }]), [[daw.id, 'other/daw', 'work/daw'], [inner.id, 'other/daw/mixing', 'work/daw/mixing']]);
  // under folderless ancestors: their slugs as directories
  assert.deepEqual(plan([{ id: daw.id, parent: garden.id }]), [[daw.id, 'other/daw', 'life-projects/garden-plan/daw'], [inner.id, 'other/daw/mixing', 'life-projects/garden-plan/daw/mixing']]);
  // the inner one to the top level: directly under the projects root
  assert.deepEqual(plan([{ id: inner.id, parent: 0 }]), [[inner.id, 'other/daw/mixing', 'mixing']]);
  // order only (same parent) and a subtree without folders: nothing
  assert.deepEqual(plan([{ id: daw.id, parent: 0 }]), []);
  assert.deepEqual(plan([{ id: plain.id, parent: loose.id }]), []);
  assert.deepEqual(plan([{ id: loose.id, parent: work.id }]), []);
});

test('refusals: a target held by another folder, remembered by another task, or a folder that holds another task\'s folder', () => {
  const t1 = mk('Alpha'); folder(t1.id, 'alpha');
  const t2 = mk('Beta'); folder(t2.id, 'g/beta');
  const holder = mk('G'); folder(holder.id, 'taken');
  const host = mk('Taken'); folder(host.id, 'taken/beta');
  const bump = (plan, to) => { plan[0].to = to; return plan; }; // (checkPlan still refuses a taken target of a plan made by hand or raced)
  const p1 = F.folderPlan(a.id, [{ id: t2.id, parent: holder.id }]);
  assert.equal(p1[0].to, 'taken/beta-2', 'a move into a parent that holds the name gets the suffix, not a refusal');
  assert.throws(() => F.checkPlan(a.id, bump(p1, 'taken/beta')), (e) => e.code === 'bp_move_taken' && /Another task under "G" already has a name that gives the same folder as "Beta".*\[taken\/beta\]/.test(e.message));
  P.setMeta(mk('old').id, '_task_dir_was', 'alpha/beta');
  const p2 = F.folderPlan(a.id, [{ id: t2.id, parent: t1.id }]);
  assert.equal(p2[0].to, 'alpha/beta-2', 'a remembered folder counts as taken');
  assert.throws(() => F.checkPlan(a.id, bump(p2, 'alpha/beta')), (e) => e.code === 'bp_move_taken');
  const outer = mk('Outer'); folder(outer.id, 'outer'); const stranger = mk('Stranger'); folder(stranger.id, 'outer/inside');
  assert.throws(() => F.checkPlan(a.id, F.folderPlan(a.id, [{ id: outer.id, parent: t1.id }])), (e) => /holds the folder of another task, "Stranger".*\[outer\]/.test(e.message));
  void host;
});

test('POST todo/<id>/move: 409 bp_move_files with the folders and `ask` first; with move_files the op runs, then task_dir, jobs and hosts follow', async () => {
  const proj = mk('Website'); folder(proj.id, 'other/website');
  const dest = mk('Work 2'); folder(dest.id, 'work2');
  D.run("INSERT INTO jobs (uid, project, name, cron, command, created_at, updated_at) VALUES (:u, 'other/website', 'nightly', '0 3 * * *', 'true', 0, 0)", { u: a.id });
  D.setUserKv(a.id, 'bp_project_hosts', { 'other/website': 'sandbox' });
  let r = await ca('POST', `${base}/${proj.id}/move`, { parent: dest.id });
  assert.deepEqual([r.status, r.body.code, r.body.ask, r.body.folders], [409, 'bp_move_files', true, [{ from: 'other/website', to: 'work2/website' }]]);
  assert.equal(dir(proj.id), 'other/website'); assert.equal(relocs.length, 0);
  r = await ca('POST', `${base}/${proj.id}/move`, { parent: dest.id, move_files: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(relocs, [[{ from: 'other/website', to: 'work2/website' }]]);
  assert.equal(dir(proj.id), 'work2/website');
  assert.equal(D.get('SELECT parent_id FROM posts WHERE id = :id', { id: proj.id }).parent_id, dest.id);
  assert.equal(D.get("SELECT project FROM jobs WHERE uid = :u AND name = 'nightly'", { u: a.id }).project, 'work2/website');
  assert.deepEqual(D.getUserKv(a.id, 'bp_project_hosts', {}), { 'work2/website': 'sandbox' });
  // an order-only move asks nothing and runs no op
  const sib = mk('sibling', dest.id);
  r = await ca('POST', `${base}/${proj.id}/move`, { before: sib.id });
  assert.equal(r.status, 200); assert.equal(relocs.length, 1);
  // bulk: the same word
  const t = mk('Bulk with files'); folder(t.id, 'bwf');
  r = await ca('POST', `${base}/bulk`, { ids: [t.id], action: 'move', parent: dest.id });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_move_files']);
  r = await ca('POST', `${base}/bulk`, { ids: [t.id], action: 'move', parent: dest.id, move_files: true });
  assert.equal(r.status, 200); assert.equal(dir(t.id), 'work2/bwf');
  assert.equal(r.body.undo, null, 'a move that carried folders answers no undo record (it closed sessions)');
  // another member: 404, nothing asked
  assert.equal((await cb('POST', `${base}/${proj.id}/move`, { parent: 0, move_files: true })).status, 404);
});

test('a failed op changes nothing (the workspace says so); a failed transaction moves the folders back (the inverse op) and says so', async () => {
  const t = mk('Rollback'); folder(t.id, 'rb');
  const dest = mk('Dest'); folder(dest.id, 'dest');
  ag.set({ ops: (op, args) => (op === 'project_relocate' ? { ok: false, error: 'could not move rb: forced' } : opsReply(op, args)) });
  let r = await ca('POST', `${base}/${t.id}/move`, { parent: dest.id, move_files: true });
  assert.equal(r.status, 422); assert.equal(r.body.message, 'could not move rb: forced. Nothing was moved.');
  assert.equal(dir(t.id), 'rb'); assert.equal(D.get('SELECT parent_id FROM posts WHERE id = :id', { id: t.id }).parent_id, null);
  assert.equal(F.hasPending(a.id), false);
  const calls = [];
  const op = async (payload) => { calls.push([payload.op, payload.moves]); return { ok: true }; };
  const pl = F.folderPlan(a.id, [{ id: t.id, parent: dest.id }]);
  await assert.rejects(F.withFolders(a.id, pl, () => D.run('UPDATE posts SET parent_id = :p WHERE id = :id', { p: dest.id, id: t.id }), { op, failTx: () => { throw new Error('disk I/O error'); } }), /disk I\/O error/);
  assert.deepEqual(calls, [['project_relocate', [{ from: 'rb', to: 'dest/rb' }]], ['project_relocate', [{ from: 'dest/rb', to: 'rb' }]]]);
  assert.equal(dir(t.id), 'rb'); assert.equal(D.get('SELECT parent_id FROM posts WHERE id = :id', { id: t.id }).parent_id, null, 'the transaction rolled back');
  assert.equal(F.hasPending(a.id), false);
  r = await ca('POST', `${base}/${t.id}/move`, { parent: dest.id });
  assert.equal(r.body.code, 'bp_move_files');
});

// A scripted workspace for withFolders: relocate fails as told, status answers as told, every call recorded.
function workspace({ relocate = () => ({ ok: true }), status = () => ({ ok: true, busy: false, journal: false, state: 'from' }), recover = (p) => ({ ok: true, recovered: true, state: p.direction === 'forward' ? 'to' : 'from' }) } = {}) {
  const calls = [];
  const op = async (p) => {
    calls.push(p.op + (p.direction ? ':' + p.direction : ''));
    const f = { project_relocate: relocate, project_relocate_status: status, project_relocate_recover: recover }[p.op];
    const out = await f(p);
    if (out instanceof Error) throw out;
    if (!out.ok) throw Object.assign(new Error(out.error), { code: 'bp_bridge_failed', statusCode: 422 });
    return out;
  };
  return { op, calls };
}
const timeout = () => Object.assign(new Error('The sandbox exec channel timed out.'), { code: 'mam_exec_timeout', statusCode: 422 });
const place = (id, parent) => () => D.run('UPDATE posts SET parent_id = :p WHERE id = :id', { p: parent, id });
const parentOf = (id) => D.get('SELECT parent_id FROM posts WHERE id = :id', { id }).parent_id;

test('withFolders after an op error asks the workspace: all at `to` completes, a journal at `to` is finished, anything else is reversed', async () => {
  const dest = mk('W dest'); folder(dest.id, 'wdest');
  // timed out, but the move finished (no journal, everything at to): the database follows
  let t = mk('W1'); folder(t.id, 'w1');
  let w = workspace({ relocate: timeout, status: () => ({ ok: true, busy: false, journal: false, state: 'to' }) });
  await F.withFolders(a.id, F.folderPlan(a.id, [{ id: t.id, parent: dest.id }]), place(t.id, dest.id), { op: w.op });
  assert.deepEqual(w.calls, ['project_relocate', 'project_relocate_status']);
  assert.deepEqual([dir(t.id), parentOf(t.id), F.hasPending(a.id)], ['wdest/w1', dest.id, false]);
  // killed with every step done (journal kept): recover forward, then the database
  t = mk('W2'); folder(t.id, 'w2');
  w = workspace({ relocate: timeout, status: () => ({ ok: true, busy: false, journal: true, state: 'to' }) });
  await F.withFolders(a.id, F.folderPlan(a.id, [{ id: t.id, parent: dest.id }]), place(t.id, dest.id), { op: w.op });
  assert.deepEqual(w.calls, ['project_relocate', 'project_relocate_status', 'project_relocate_recover:forward']);
  assert.deepEqual([dir(t.id), parentOf(t.id)], ['wdest/w2', dest.id]);
  // killed half way: recover reverse, the move fails, nothing changed
  t = mk('W3'); folder(t.id, 'w3');
  w = workspace({ relocate: timeout, status: () => ({ ok: true, busy: false, journal: true, state: 'partial' }) });
  await assert.rejects(F.withFolders(a.id, F.folderPlan(a.id, [{ id: t.id, parent: dest.id }]), place(t.id, dest.id), { op: w.op }),
    (e) => e.message === 'The sandbox exec channel timed out. Nothing was moved.');
  assert.deepEqual(w.calls, ['project_relocate', 'project_relocate_status', 'project_relocate_recover:reverse']);
  assert.deepEqual([dir(t.id), parentOf(t.id), F.hasPending(a.id)], ['w3', null, false]);
});

test('withFolders: a workspace that cannot be asked leaves the move pending; later moves are refused until reconcile (also at start-up) has put it back', async () => {
  const dest = mk('P dest'); folder(dest.id, 'pdest');
  const t = mk('P1'); folder(t.id, 'p1');
  const other = mk('P2'); folder(other.id, 'p2');
  const loose = mk('P loose'); const loose2 = mk('P loose 2');
  let w = workspace({ relocate: timeout, status: timeout });
  await assert.rejects(F.withFolders(a.id, F.folderPlan(a.id, [{ id: t.id, parent: dest.id }]), place(t.id, dest.id), { op: w.op }),
    (e) => e.code === 'bp_move_pending' && /stopped answering during the folder move/.test(e.message));
  assert.deepEqual([dir(t.id), parentOf(t.id), F.hasPending(a.id)], ['p1', null, true]);
  // the page: this task, and any folder move, are refused while the workspace still does not answer (the agent here answers nothing useful)
  ag.set({ ops: (op) => (op === 'project_relocate_status' ? { ok: false, error: 'unreachable' } : { ok: true }) });
  let r = await ca('POST', `${base}/${t.id}/move`, { parent: 0, move_files: true });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_move_pending']);
  r = await ca('POST', `${base}/${other.id}/move`, { parent: dest.id, move_files: true });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_move_pending']); assert.match(r.body.message, /could not be checked yet/);
  r = await ca('POST', `${base}/${loose.id}/move`, { parent: loose2.id }); // no folder, not the pending task: fine
  assert.equal(r.status, 200);
  // start-up: the workspace answers now; the move had finished on disk -> moved back (the database is what counts)
  w = workspace({ status: (p) => ({ ok: true, busy: false, journal: false, state: p.id && p.moves[0].from === 'p1' ? 'to' : 'from' }) });
  await F.reconcileAll(null, { op: w.op });
  assert.deepEqual(w.calls, ['project_relocate_status', 'project_relocate']);
  assert.equal(F.hasPending(a.id), false);
  // an interrupted one (journal): reversed by recover; then moves go again
  await assert.rejects(F.withFolders(a.id, F.folderPlan(a.id, [{ id: t.id, parent: dest.id }]), place(t.id, dest.id), { op: workspace({ relocate: timeout, status: timeout }).op }));
  w = workspace({ status: () => ({ ok: true, busy: false, journal: true, state: 'partial' }) });
  assert.equal((await F.reconcile(a.id, { op: w.op })).length, 1);
  assert.deepEqual(w.calls, ['project_relocate_status', 'project_relocate_recover:reverse']);
  ag.set({ ops: (op, args) => (op === 'project_relocate' ? { ok: true, moved: args.moves } : opsReply(op, args)) });
  r = await ca('POST', `${base}/${t.id}/move`, { parent: dest.id, move_files: true });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(dir(t.id), 'pdest/p1');
});

test('the op is sent ONCE: an agent error is never retried; the status is asked instead', async () => {
  const t = mk('Once'); folder(t.id, 'once'); const dest = mk('Once dest'); folder(dest.id, 'oncedest');
  ag.set({ opsStatus: 502 });
  const r = await ca('POST', `${base}/${t.id}/move`, { parent: dest.id, move_files: true });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_move_pending']);
  assert.equal(ag.opsCalls.filter((c) => c.op === 'project_relocate').length, 1);
  assert.ok(ag.opsCalls.some((c) => c.op === 'project_relocate_status'));
  const reloc = ag.opsCalls.find((c) => c.op === 'project_relocate');
  assert.ok(reloc.timeout_s >= 60 && reloc.timeout_s <= 600, 'minutes, not the default 20 s');
  assert.match(reloc.args.id, /^[A-Za-z0-9-]+$/);
});

test('one move at a time per member: the second waits for the first, then its cycle is refused; a target trashed during the op aborts with the inverse op', async () => {
  const x = mk('Lock X'); folder(x.id, 'lockx');
  const y = mk('Lock Y'); folder(y.id, 'locky');
  let open; const gate = new Promise((r) => { open = r; });
  const seen = [];
  ag.set({ ops: async (op, args) => { if (op === 'project_relocate') { seen.push(args.moves[0].from); if (seen.length === 1) await gate; return { ok: true, moved: args.moves }; } return opsReply(op, args); } });
  const first = ca('POST', `${base}/${x.id}/move`, { parent: y.id, move_files: true });
  await new Promise((r) => setTimeout(r, 150));
  const second = ca('POST', `${base}/${y.id}/move`, { parent: x.id, move_files: true });
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(seen, ['lockx'], 'the second has not reached its op');
  open();
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.status, 200); assert.deepEqual([r2.status, r2.body.code], [400, 'bp_task_cycle']);
  assert.equal(parentOf(x.id), y.id); assert.equal(parentOf(y.id), null);
  // the target goes to the trash while the folders move: the transaction refuses, the folders go back
  const t = mk('Lock T'); folder(t.id, 'lockt'); const z = mk('Lock Z');
  const moved = [];
  ag.set({ ops: (op, args) => { if (op === 'project_relocate') { moved.push(args.moves); if (moved.length === 1) D.run("UPDATE posts SET status = 'trash' WHERE id = :id", { id: z.id }); return { ok: true, moved: args.moves }; } return opsReply(op, args); } });
  const r = await ca('POST', `${base}/${t.id}/move`, { parent: z.id, move_files: true });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_move_changed']); // the plan made again in the transaction no longer matches
  assert.deepEqual(moved, [[{ from: 'lockt', to: 'lock-z/lockt' }], [{ from: 'lock-z/lockt', to: 'lockt' }]]);
  assert.deepEqual([dir(t.id), parentOf(t.id)], ['lockt', null]);
});

test('move_files must be exactly true; the page sends back the folders it showed and a changed plan is refused', async () => {
  const t = mk('Strict'); folder(t.id, 'strict'); const dest = mk('Strict dest'); folder(dest.id, 'sdest');
  for (const mf of ['false', 'true', 1]) {
    let r = await ca('POST', `${base}/bulk`, { ids: [t.id], action: 'move', parent: dest.id, move_files: mf });
    assert.deepEqual([r.status, r.body.code], [409, 'bp_move_files'], `bulk ${mf}`);
    r = await ca('POST', `${base}/${t.id}/move`, { parent: dest.id, move_files: mf });
    assert.deepEqual([r.status, r.body.code], [409, 'bp_move_files'], `move ${mf}`);
  }
  assert.equal(relocs.length, 0);
  let r = await ca('POST', `${base}/${t.id}/move`, { parent: dest.id, move_files: true, folders: [{ from: 'strict', to: 'elsewhere/strict' }] });
  assert.deepEqual([r.status, r.body.code, r.body.message], [409, 'bp_move_changed', 'The folders changed: look again.']);
  r = await ca('POST', `${base}/bulk`, { ids: [t.id], action: 'move', parent: dest.id, move_files: true, folders: [] });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_move_changed']);
  assert.equal(relocs.length, 0);
  r = await ca('POST', `${base}/${t.id}/move`, { parent: dest.id, move_files: true, folders: [{ from: 'strict', to: 'sdest/strict' }] });
  assert.equal(r.status, 200); assert.equal(dir(t.id), 'sdest/strict');
});

test('"Always ask": on by default, per member, stored on the server', async () => {
  assert.deepEqual((await ca('GET', `${base}/move-ask`)).body, { ok: true, ask: true });
  assert.deepEqual((await ca('PUT', `${base}/move-ask`, { ask: false })).body, { ok: true, ask: false });
  assert.equal((await ca('GET', `${base}/move-ask`)).body.ask, false);
  assert.equal((await cb('GET', `${base}/move-ask`)).body.ask, true);
  const t = mk('Ask off'); folder(t.id, 'ask-off'); const dest = mk('Somewhere');
  const r = await ca('POST', `${base}/${t.id}/move`, { parent: dest.id });
  assert.deepEqual([r.body.code, r.body.ask], ['bp_move_files', false]); // the page then moves without the dialog
  await ca('PUT', `${base}/move-ask`, { ask: true });
  assert.equal((await ca('GET', `${base}/move-ask`)).body.ask, true);
});

test('recents and the last view follow a rename and a move that carry folders: the project recent takes the new path, id and place stay, another member\'s list is untouched', async () => {
  const R = await import('../../server/lib/recents.js');
  const dest = mk('Recents dest'); folder(dest.id, 'rdest');
  const t = mk('Rodriguez and the Book of Love'); folder(t.id, 'example-and-the-book-of-love');
  const other = mk('Other'); folder(other.id, 'other-keeps');
  R.saveLastView(a.id, 'project', -other.id, 'other-keeps');
  R.saveLastView(a.id, 'project', -t.id, 'example-and-the-book-of-love'); // the open view: front of the list and the last view
  R.recentsAdd(b.id, 'project', -t.id, 'example-and-the-book-of-love'); // the same id in another member's kv: not ours to touch
  const titles = () => D.getUserKv(a.id, '_bp_recents', []).map((r) => [r.type, r.id, r.title]);
  // rename
  let r = await ca('POST', `${base}/${t.id}/rename`, { title: 'Ada Example: The Book of Love', move_files: true });
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.moved.length, 1);
  const p1 = dir(t.id); assert.match(p1, /ada-example/);
  assert.deepEqual(titles(), [['project', -t.id, 'Ada Example: The Book of Love'], ['project', -other.id, 'other-keeps']], 'the task\'s title (never the new path), same id, same order');
  assert.deepEqual(D.getUserKv(a.id, '_bp_last_view', null), { type: 'project', id: -t.id });
  assert.equal(R.recentsForUser(a.id)[0].title, 'Ada Example: The Book of Love', 'the list the page gets names the project by its task title');
  assert.equal(D.getUserKv(b.id, '_bp_recents', [])[0].title, 'example-and-the-book-of-love', 'another member untouched');
  // move
  r = await ca('POST', `${base}/${t.id}/move`, { parent: dest.id, move_files: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const p2 = dir(t.id); assert.notEqual(p2, p1);
  assert.deepEqual(titles()[0], ['project', -t.id, 'Ada Example: The Book of Love']);
  assert.deepEqual(D.getUserKv(a.id, '_bp_last_view', null), { type: 'project', id: -t.id });
  // an order-only move changes no folder: nothing touched
  const before = JSON.stringify(D.getUserKv(a.id, '_bp_recents', []));
  r = await ca('POST', `${base}/${t.id}/move`, { before: 0 });
  assert.equal(JSON.stringify(D.getUserKv(a.id, '_bp_recents', [])), before);
});

test('the sessions the op closed come back in the answer (rename, move, bulk, project settings), cleaned: a bad conversation id is dropped, nothing leaks into the next answer', async () => {
  const ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
  const t = mk('Closed one'); folder(t.id, 'closed-one');
  relocClosed = [{ name: 'claude-closed-one-1', seat: 2, rel: 'closed-one', convo: ID, cwd: '/x/secret' }, { name: 'claude-x', seat: 1, rel: 'closed-one/sub', convo: 'rm -rf /' }, { nope: 1 }];
  let r = await ca('POST', `${base}/${t.id}/rename`, { title: 'Closed renamed', move_files: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.closed, [{ name: 'claude-closed-one-1', seat: 2, rel: 'closed-one', convo: ID }, { name: 'claude-x', seat: 1, rel: 'closed-one/sub', convo: '' }]);
  relocClosed = [];
  const dest = mk('Closed dest'); folder(dest.id, 'cdest');
  r = await ca('POST', `${base}/${t.id}/move`, { parent: dest.id, move_files: true });
  assert.deepEqual(r.body.closed, [], 'the earlier answer did not leak');
  relocClosed = [{ name: 'claude-b', seat: 1, rel: 'cdest/closed-renamed', convo: ID }];
  r = await ca('POST', `${base}/bulk`, { ids: [t.id], action: 'move', parent: 0, move_files: true });
  assert.equal(r.body.closed[0].convo, ID);
  relocClosed = [];
});
