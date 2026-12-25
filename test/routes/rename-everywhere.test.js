// A rename from every place asks (owner 2026-12-22): the chat answers in words and renames on a yes (confirm), a session renames only with an
// explicit "move the files" (mam-calendar change --move-files; mam-task change --move-files is in task-cli.test.js), History restore brings
// the text back and hands the title to the rename route (`title_wanted`) so it asks like everywhere else.
import { addUser, client, freshDb, makeApp, sessionFor, fakeAgent, resetAgent } from '../helpers.js';
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeDocker } from '../docker-fake.js';
import { fakeWorkspace } from '../fake-workspace.js';
await freshDb();
const P = await import('../../server/lib/posts.js');
const D = await import('../../server/lib/db.js');
const F = await import('../../server/lib/folderMove.js');
const Tl = await import('../../server/chat/tools.js');
const Store = await import('../../server/chat/store.js');
const Turn = await import('../../server/chat/turn.js');
const chatOf = (tid) => Store.resolveOrCreate(a.id, tid, 0);
const said = (chat, text) => Turn.ask(a.id, chat, text); // the member writes a message in the chat
const { calendarCredential } = await import('../../server/lib/chatd.js');
const CLI = fileURLToPath(new URL('../../sandbox/bin/mam-calendar', import.meta.url));
const fd = await startFakeDocker();
let app, ca, ag, a, ws, home, base;
before(async () => { app = await makeApp(); await app.listen({ port: 0, host: '127.0.0.1' }); base = `http://127.0.0.1:${app.server.address().port}/api/bp/v1/calendar`; home = mkdtempSync(join(tmpdir(), 'mam-ren-')); });
after(async () => { await app.close(); await fd.close(); rmSync(home, { recursive: true, force: true }); });
beforeEach(async () => {
  for (const t of ['task_dir', 'post_kv', 'posts', 'revisions']) D.run(`DELETE FROM ${t}`);
  D.run('DELETE FROM user_kv WHERE key = :k', { k: F.PENDING_KEY });
  a = await addUser(); ca = client(app, await sessionFor(a));
  (await import('../../server/lib/tiers.js')).setTier(a.id, 'unlimited');
  fd.reset(); (await import('../../server/lib/runtime/index.js')).resetCache(); process.env.MAM_RUNTIME = 'docker';
  fd.seed(`mam-sandbox-u${a.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(a.id) }, ip: '127.0.0.1' });
  ws = fakeWorkspace();
  ag = fakeAgent({ ops: (op, args) => ws.ops(op, args) }).install();
});
afterEach(() => { resetAgent(); });
const create = (b) => ca('POST', '/api/bp/v1/projects/create', b);
const row = (id) => D.get('SELECT * FROM posts WHERE id = :id', { id });
const dirOf = (id) => D.get('SELECT full_path FROM task_dir WHERE todo = :id', { id })?.full_path;
const mkProject = async (name) => -(await create({ name })).body.id;
const relocs = () => ag.opsCalls.filter((c) => c.op === 'project_relocate').length;

test('chat todo_set_title: a rename that moves folders changes nothing the first time and says what it will do; confirm does it with the shown folders', async () => {
  const tid = await mkProject('Alpha'); const chat = await chatOf(tid); said(chat, 'rename it to Beta');
  let t = await Tl.setTitle(a.id, tid, 'Beta', false, chat);
  assert.match(t, /^NOT renamed yet: renaming "Alpha" to "Beta" renames its folder on disk:\n {2}alpha -> beta\n/);
  assert.match(t, /session running in them is closed/); assert.match(t, /needs the member's yes/); assert.match(t, /confirm: true/);
  assert.deepEqual([row(tid).title, dirOf(tid), relocs()], ['Alpha', 'alpha', 0]);
  // a confirm for a title nothing was shown for is refused
  await assert.rejects(Tl.setTitle(a.id, tid, 'Gamma', true, chat), /Nothing was shown to the member/);
  // B3: the same turn (no newer message from the member) cannot confirm, whatever a note said
  await assert.rejects(Tl.setTitle(a.id, tid, 'Beta', true, chat), /has not answered since you showed them/);
  const other = Store.resolveOrCreate(a.id, tid, 0); // a second chat of the same task
  said(other, 'a message in another chat'); said(other, 'yes (in the other chat)');
  await assert.rejects(Tl.setTitle(a.id, tid, 'Beta', true, other), /shown in another chat/, 'item 13: a plan shown in chat A is not confirmed from chat B');
  await assert.rejects(Tl.setTitle(a.id, tid, 'Beta', true, 0), /another chat/);
  assert.deepEqual([row(tid).title, relocs()], ['Alpha', 0]);
  said(chat, 'yes');
  assert.equal(row(tid).title, 'Alpha');
  t = await Tl.setTitle(a.id, tid, 'Beta', true, chat);
  assert.match(t, /^Renamed "Alpha" to "Beta"; renamed on disk:\n {2}alpha -> beta/);
  assert.deepEqual([row(tid).title, dirOf(tid), relocs()], ['Beta', 'beta', 1]);
  await assert.rejects(Tl.setTitle(a.id, tid, 'Delta', true, chat), /Nothing was shown/); // the shown plan is used once
});

test('chat todo_set_title: a plan that changed after it was shown is refused, not done', async () => {
  const tid = await mkProject('Alpha'); const chat = await chatOf(tid); said(chat, 'rename it');
  await Tl.setTitle(a.id, tid, 'Beta', false, chat);
  // a different folder set: a child project appears under it, so the plan has two folders now
  await Tl.setTitle(a.id, tid, 'Beta', false, chat);
  await create({ name: 'Kid', parent: tid });
  said(chat, 'yes');
  await assert.rejects(Tl.setTitle(a.id, tid, 'Beta', true, chat), (e) => e.code === 'bp_move_changed');
  assert.equal(row(tid).title, 'Alpha');
});

test('chat todo_set_title: with "ask before moving files" off it renames at once and says what moved; a plain rename needs nothing', async () => {
  const tid = await mkProject('Alpha');
  F.setAskMoveFiles(a.id, false);
  const t = await Tl.setTitle(a.id, tid, 'Beta');
  assert.match(t, /^Renamed "Alpha" to "Beta"; renamed on disk \(any session in them was closed\):\n {2}alpha -> beta/);
  assert.deepEqual([row(tid).title, dirOf(tid)], ['Beta', 'beta']);
  F.setAskMoveFiles(a.id, true);
  assert.equal(await Tl.setTitle(a.id, tid, 'BETA!'), 'Title set: "BETA".'); // the same folder name: no folder moves
  const plain = P.createPost(a.id, 'todo', { title: 'keywords keywords', status: 'publish' });
  assert.equal(await Tl.setTitle(a.id, plain.id, 'Plain name'), 'Title set: "Plain name".');
});

test('History restore: the text comes back, a title that would rename folders is handed to the rename route (title_wanted), which asks', async () => {
  const tid = await mkProject('Alpha');
  P.updatePost(a.id, row(tid), { content: '<p>first notes</p>' });
  const r1 = await ca('POST', `/api/bp/v1/todo/${tid}/rename`, { title: 'Beta', move_files: true, folders: [{ from: 'alpha', to: 'beta' }] });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  P.updatePost(a.id, row(tid), { content: '<p>second notes</p>' });
  D.run("INSERT INTO revisions (post_id, created_at, title, made_by, content) VALUES (:id, 1000, 'Alpha', 'you', '<p>first notes</p>')", { id: tid }); // a version from before the rename
  const old = (await ca('GET', `/api/bp/v1/posts/${tid}/versions`)).body.find((v) => v.title === 'Alpha');
  assert.ok(old);
  const rs = await ca('POST', `/api/bp/v1/posts/${tid}/versions/${old.id}/restore`);
  assert.equal(rs.status, 200, JSON.stringify(rs.body));
  assert.equal(rs.body.title_wanted, 'Alpha');
  assert.equal(rs.body.title, 'Beta');
  assert.match(row(tid).content, /first notes/);
  assert.equal(dirOf(tid), 'beta', 'nothing moved by the restore itself');
  // the page then asks, through the rename route
  const ask = await ca('POST', `/api/bp/v1/todo/${tid}/rename`, { title: 'Alpha' });
  assert.deepEqual([ask.status, ask.body.code, ask.body.folders], [409, 'bp_move_files', [{ from: 'beta', to: 'alpha' }]]);
  const yes = await ca('POST', `/api/bp/v1/todo/${tid}/rename`, { title: 'Alpha', move_files: true, folders: ask.body.folders });
  assert.deepEqual([yes.status, row(tid).title, dirOf(tid)], [200, 'Alpha', 'alpha']);
  // a restore whose title moves nothing brings both back at once, without title_wanted
  const plain = P.createPost(a.id, 'todo', { title: 'Plain one', status: 'publish', content: '<p>a</p>' });
  P.updatePost(a.id, P.ownedPost(a.id, plain.id), { title: 'Plain two', content: '<p>b</p>' });
  D.run("INSERT INTO revisions (post_id, created_at, title, made_by, content) VALUES (:id, 1000, 'Plain one', 'you', '<p>a</p>')", { id: plain.id });
  const pv = (await ca('GET', `/api/bp/v1/posts/${plain.id}/versions`)).body.find((v) => v.title === 'Plain one');
  const pr = await ca('POST', `/api/bp/v1/posts/${plain.id}/versions/${pv.id}/restore`);
  assert.deepEqual([pr.body.title, pr.body.title_wanted], ['Plain one', undefined]);
});

const cal = (args, cwd) => new Promise((res) => execFile(process.execPath, [CLI, ...args], {
  cwd, timeout: 15000, env: { PATH: process.env.PATH, HOME: home, MAM_CALENDAR_URL: base, MAM_CALENDAR_CREDENTIAL: calendarCredential(a.id), MAM_CALENDAR_UID: String(a.id) },
}, (e, stdout, stderr) => res({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, stdout, stderr })));

test('mam-calendar change --title: a rename that moves folders is refused unless --move-files; a session in the folder is told it restarts', async () => {
  const tid = await mkProject('Alpha');
  const inside = join(home, 'projects', 'alpha', 'src'); mkdirSync(inside, { recursive: true });
  let r = await cal(['change', String(tid), '--title', 'Beta'], inside);
  assert.equal(r.code, 1); assert.match(r.stderr, /--move-files/); assert.match(r.stderr, /alpha/);
  assert.deepEqual([row(tid).title, relocs()], ['Alpha', 0]);
  r = await cal(['change', String(tid), '--title', 'Beta', '--move-files'], inside);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /this session runs in alpha: it is closed by this and started again in beta/);
  assert.deepEqual([row(tid).title, dirOf(tid), relocs()], ['Beta', 'beta', 1]);
  // from elsewhere: no such line
  r = await cal(['change', String(tid), '--title', 'Gamma', '--move-files'], home);
  assert.equal(r.code, 0, r.stderr); assert.doesNotMatch(r.stderr, /this session runs in/);
  // a title that moves nothing needs no word, and a date change alone still works
  r = await cal(['change', String(tid), '--title', 'GAMMA!'], home);
  assert.equal(r.code, 0, r.stderr);
});

test('B5 calendar PATCH with a title AND other fields: a field that is refused stops the request BEFORE the rename (no folder moved, no session closed)', async () => {
  const tid = await mkProject('Alpha');
  const inside = join(home, 'projects', 'alpha', 'src'); mkdirSync(inside, { recursive: true });
  let r = await cal(['change', String(tid), '--title', 'Beta', '--move-files', '--date', '2026-13-45'], inside);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.deepEqual([row(tid).title, dirOf(tid), relocs()], ['Alpha', 'alpha', 0], 'nothing was renamed');
  r = await cal(['change', String(tid), '--title', 'Beta', '--move-files', '--task', '--date', '2026-12-31'], inside);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual([row(tid).title, dirOf(tid), relocs()], ['Beta', 'beta', 1], 'both applied when both are good');
});

const SHARED = 'the Claude Code memory of -tmp-x stays where it is: another folder shares its key';
test('item 5 what the op reports (Claude\'s memory that stayed behind) reaches the answer in the member\'s words: the route, the chat tool, mam-calendar', async () => {
  const tid = await mkProject('Alpha');
  ws.warnNext([SHARED, '2 Claude Code conversations of -tmp-x could not be told from another folder\'s and stay where they are']);
  const r = await ca('POST', `/api/bp/v1/todo/${tid}/rename`, { title: 'Beta', move_files: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.warnings, ["Claude's memory for this folder stayed with the old name because another folder shares it.", "2 earlier Claude conversations could not be told from another folder's and stayed with the old name."]);
  // the chat tool
  const chat = await chatOf(tid); said(chat, 'rename to Gamma');
  await Tl.setTitle(a.id, tid, 'Gamma', false, chat); said(chat, 'yes');
  ws.warnNext([SHARED]);
  const t = await Tl.setTitle(a.id, tid, 'Gamma', true, chat);
  assert.match(t, /Note for the member: Claude's memory for this folder stayed with the old name because another folder shares it\./);
  // mam-calendar prints it
  ws.warnNext([SHARED]);
  const c = await cal(['change', String(tid), '--title', 'Delta', '--move-files'], home);
  assert.equal(c.code, 0, c.stderr); assert.match(c.stderr, /mam-calendar: Claude's memory for this folder stayed with the old name/);
  // a move with no warning says nothing
  const e = await cal(['change', String(tid), '--title', 'Epsilon', '--move-files'], home);
  assert.doesNotMatch(e.stderr, /memory/);
});

test('item 10 a stale collision mark is cleared: "Beta" in beta-2 (marked beta) renamed "Beta 2" is beta-2 by name, so the mark goes; a same-slug save clears it too', async () => {
  const B = await mkProject('Beta'); const B2 = await mkProject('Beta');
  assert.deepEqual([dirOf(B), dirOf(B2), F.suffixOf(B2)], ['beta', 'beta-2', 'beta']);
  const r = await ca('POST', `/api/bp/v1/todo/${B2}/rename`, { title: 'Beta 2', move_files: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([dirOf(B2), F.suffixOf(B2)], ['beta-2', ''], 'a rename whose generated name IS the leaf clears the mark (no folder moves)');
  const C = await mkProject('Gamma'); const C2 = await mkProject('Gamma');
  assert.deepEqual([dirOf(C2), F.suffixOf(C2)], ['gamma-2', 'gamma']);
  await ca('POST', `/api/bp/v1/todo/${C2}/rename`, { title: 'Gamma 2' });
  assert.equal(F.suffixOf(C2), '', 'the plain title save clears it too');
  void C;
});
