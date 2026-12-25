// The second seat through the routes (docs/design/second-seat.md): projects/settings seat2 on/off (the bridge ops are faked by the stub agent), the
// refusal to remove a seat with unsaved work, project delete, the shared origin on a remote change, claw start/sync/sessions with `seat`.
import { FAKE_SECRET, fakeAgent, resetAgent, addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeDocker } from '../docker-fake.js';
const db = await freshDb();
const S = await import('../../server/lib/sandbox.js');
const Rg = await import('../../server/lib/registry.js');
let app, m, adm, cm, cadm, ag, opsLog;
const fd = await startFakeDocker();
before(async () => {
  app = await makeApp(); m = await addUser(); adm = await addUser({ role: 'admin' });
  cm = client(app, await sessionFor(m)); cadm = client(app, await sessionFor(adm));
  const T = await import('../../server/lib/tiers.js'); T.setTier(m.id, 'high'); T.setTier(adm.id, 'high'); // two seats need the high plan (or unlimited)
});
after(async () => { await app.close(); await fd.close(); });
const base = '/api/bp/v1', P = 'grp/proj';
let blocked = '', seatFail = false, cloneFail = false, convo = null;
beforeEach(async () => {
  db.run('DELETE FROM posts WHERE id IN (SELECT todo FROM task_dir)'); blocked = ''; seatFail = false; cloneFail = false;
  fd.reset(); (await import('../../server/lib/runtime/index.js')).resetCache(); process.env.MAM_RUNTIME = 'docker';
  for (const u of [m, adm]) fd.seed(`mam-sandbox-u${u.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(u.id) }, ip: '127.0.0.1' });
  ag = fakeAgent({ ops: (op, a) => {
    if (op === 'seat_create') return cloneFail ? { ok: false, error: 'the project has no clone in your workspace yet' } : seatFail ? { ok: false, error: 'could not clone grp/proj for the second seat' } : { ok: true, created: true, hub: false };
    if (op === 'seat_remove') return blocked ? { ok: true, removed: false, blocked } : { ok: true, removed: true };
    if (op === 'seat_origin' || op === 'repo_link') return op === 'seat_origin' ? { ok: true, updated: true } : { ok: true, linked: true, pushed: false };
    if (op === 'seat_status') return { ok: true, exists: true, branch: 'research', main: 'main', dirty: 2, ahead: 1, behind: 0, unmerged: 3, behind_main: '4', fetched: !!a.fetch, extra: 'x' };
    if (op === 'claw_sync') return { ok: true, output: 'synced ' + a.projectDir };
    if (op === 'claw_convo') return convo === 'fail' ? { ok: false, error: 'boom' } : { ok: true, exists: convo === a.id };
    return { ok: true };
  } }).install();
  opsLog = () => ag.opsCalls.map((c) => c.op).filter((o) => o !== 'source_list'); // (every context delivery reads the code sources: not what these tests count)
});
afterEach(() => { resetAgent(); });
const settings = (b) => cm('PUT', `${base}/projects/settings`, { project: P, ...b });

test('settings: seat2 defaults off in GET/PUT output and the tree; turning it on creates the seat (the op checks that seat 1 has a clone), sets the flag and delivers context to BOTH clones', async () => {
  assert.equal((await cm('GET', `${base}/projects/settings?project=${P}`)).body.seat2, false);
  const r = await settings({ seat2: true });
  assert.deepEqual([r.status, r.body.ok, r.body.seat2, r.body.registered], [200, true, true, true]);
  assert.deepEqual(opsLog(), ['seat_create']); // the op itself refuses when seat 1 has no clone (it never clones)
  const seatCall = ag.opsCalls.find((c) => c.op === 'seat_create');
  assert.deepEqual([seatCall.args.fullPath, seatCall.args.projectDir], [P, '/home/mam/projects/grp/proj']); // the server derives the dirs; seat 2's is derived in mam-ops
  assert.equal((await cm('GET', `${base}/projects/settings?project=${P}`)).body.seat2, true);
  assert.equal(Rg.getEntry(m.id, P).seat2, true);
  const scripts = ag.calls.map((c) => c.script);
  assert.equal(scripts.filter((s) => s.includes("d='/home/mam/.local/share/mam/seats/2/grp/proj'")).length, 1);
  assert.equal(scripts.filter((s) => s.includes("d='/home/mam/projects/grp/proj'")).length, 1);
  assert.ok(scripts.every((s) => /\.mam\/seat/.test(s)), 'each clone gets (or loses) its .mam/seat');
  const t = (await cm('GET', `${base}/projects/tree`)).body;
  assert.equal(t.projects.find((p) => p.full_path === P).seat2, true);
  // already on: nothing is redone
  const n = opsLog().length;
  assert.equal((await settings({ seat2: true })).body.seat2, true);
  assert.equal(opsLog().length, n);
});

test('settings: seat creation failures are clean - no clone for seat 1 is 409, a failing clone is 422, and the flag stays off', async () => {
  cloneFail = true;
  let r = await settings({ seat2: true });
  assert.deepEqual([r.status, r.body.code], [409, 'bp_seat_clone']);
  assert.match(r.body.message, /no copy in your workspace yet/);
  assert.deepEqual(opsLog(), ['seat_create']);
  cloneFail = false; seatFail = true;
  r = await settings({ seat2: true });
  assert.deepEqual([r.status, r.body.code], [422, 'bp_bridge_failed']);
  assert.match(r.body.message, /could not clone grp\/proj for the second seat/);
  assert.equal(Rg.getEntry(m.id, P).seat2, false);
});

test('settings: turning the seat off is REFUSED (409, says what is there) while it holds unsaved work; otherwise it kills the session, clears the flag and re-delivers', async () => {
  await settings({ seat2: true });
  ag.opsCalls.length = 0; ag.calls.length = 0;
  blocked = 'The second seat still has 2 uncommitted changes and 1 commit not on origin. Commit and push them from the second seat first.';
  let r = await settings({ seat2: false });
  assert.deepEqual([r.status, r.body.code, r.body.message], [409, 'bp_seat_busy', blocked]);
  assert.equal(Rg.getEntry(m.id, P).seat2, true);
  assert.equal(ag.calls.length, 0, 'a refusal changes nothing in the clones');
  blocked = '';
  r = await settings({ seat2: false });
  assert.deepEqual([r.status, r.body.seat2], [200, false]);
  const rm = ag.opsCalls.filter((c) => c.op === 'seat_remove').at(-1);
  assert.deepEqual([rm.args.fullPath, rm.args.session], [P, S.sessionFor(P, 2).name]); // the server names the session, never the client
  assert.equal(Rg.getEntry(m.id, P).seat2, false);
  assert.ok(ag.calls.length >= 1 && ag.calls.every((c) => !c.script.includes('/seats/2/')), 'only seat 1 is delivered to now, without a seat file');
  assert.ok(ag.calls.every((c) => c.script.includes('rm -f "$d/.mam/seat"')));
  const n = opsLog().length;
  assert.equal((await settings({ seat2: false })).body.seat2, false); // already off: no op
  assert.equal(opsLog().length, n);
});

test('settings: a changed remote also re-points the second seat (seat_origin with the same address); no seat 2 = no seat op', async () => {
  const url = 'alpha:/srv/git/grp/proj.git';
  await settings({ remote: url });
  assert.ok(!opsLog().includes('seat_origin'));
  await settings({ seat2: true });
  ag.opsCalls.length = 0;
  const r = await settings({ remote: 'alpha:/srv/git/grp/other.git' });
  assert.equal(r.body.link.linked, true);
  const o = ag.opsCalls.find((c) => c.op === 'seat_origin');
  assert.equal(o.args.url, 'alpha:/srv/git/grp/other.git');
  assert.deepEqual(opsLog().filter((x) => x === 'repo_link' || x === 'seat_origin'), ['repo_link', 'seat_origin']);
});

test('context: each seat\'s .mam/context.md lists the code sources of ITS OWN clone (source_list per seat); an op failure means no lines, never a failed delivery', async () => {
  await settings({ seat2: true });
  const lists = { 1: [{ name: 'lib', url: 'git@github.com:o/lib.git', branch: 'main', state: 'ready' }, { name: 'big', url: 'u', branch: '', state: 'cloning' }], 2: [] };
  let fail = false;
  ag.set({ ops: (op, a) => (op === 'source_list' ? (fail ? { ok: false, error: 'boom' } : { ok: true, sources: lists[a.seat === 2 ? 2 : 1] }) : { ok: true }) });
  const md = () => Object.fromEntries(ag.calls.map((c) => [/seats\/2\//.test(c.script.split('\n')[0]) ? 2 : 1, Buffer.from(/printf %s '([^']*)'/.exec(c.script)[1], 'base64').toString()]));
  ag.calls.length = 0; ag.opsCalls.length = 0;
  await Rg.deliverContext(m.id, P); // (the stub agent answers no DELIVERED: only the scripts it was handed matter here)
  const got = md();
  assert.match(got[1], /^- Code source `sources\/lib`: a separate git repository \(`git@github\.com:o\/lib\.git`, branch `main`\)/m);
  assert.ok(!/sources\/big/.test(got[1]), 'a copy that is still running is not listed');
  assert.ok(!/Code source/.test(got[2]), 'seat 2 has its own clone and its own list');
  assert.deepEqual(ag.opsCalls.filter((c) => c.op === 'source_list').map((c) => c.args.seat ?? 1), [1, 2]);
  assert.deepEqual(ag.opsCalls.find((c) => c.op === 'source_list').args, { fullPath: P, projectDir: '/home/mam/projects/grp/proj' });
  fail = true; ag.calls.length = 0;
  await Rg.deliverContext(m.id, P); // (the stub agent answers no DELIVERED: only the scripts it was handed matter here)
  assert.ok(!/Code source/.test(md()[1]));
});

test('settings: a second seat is made through settings only (registry POST ignores seat2); validation and tenancy', async () => {
  const a = await cm('POST', `${base}/projects/registry`, { project: 'grp/reg', seat2: true });
  assert.deepEqual([a.status, a.body.seat2], [200, false]);
  assert.equal(opsLog().length, 0);
  assert.equal((await settings({ seat2: 'yes' })).body.seat2, false); // anything but true/1/'1'/'true' means off
  assert.equal(Rg.getEntry(m.id, P)?.seat2 ?? false, false);
  const other = client(app, await sessionFor(await addUser()));
  assert.equal((await other('GET', `${base}/projects/settings?project=${P}`)).body.seat2, false);
});

test('DELETE registry with a second seat: the same refusal as turning it off (409), then the seat is removed with the row; without a seat there is no seat op', async () => {
  await settings({ seat2: true });
  ag.opsCalls.length = 0;
  blocked = 'The second seat still has 1 uncommitted change. Commit and push them from the second seat first.';
  let r = await cm('DELETE', `${base}/projects/registry?project=${P}`);
  assert.deepEqual([r.status, r.body.code], [409, 'bp_seat_busy']);
  assert.ok(Rg.getEntry(m.id, P), 'the row stays');
  blocked = '';
  r = await cm('DELETE', `${base}/projects/registry?project=${P}`);
  assert.equal(r.body.ok, true);
  assert.deepEqual(opsLog().filter((x) => x === 'seat_remove').length, 2);
  assert.equal(Rg.getEntry(m.id, P), null);
  await cm('POST', `${base}/projects/registry`, { project: 'grp/plain' });
  ag.opsCalls.length = 0;
  assert.equal((await cm('DELETE', `${base}/projects/registry?project=grp/plain`)).body.ok, true);
  assert.equal(opsLog().length, 0);
});

test('claw start with seat: seat 2 only for a project that has one (409 otherwise), the cwd is derived by the server, the session name is its own; sync runs in the seat\'s clone', async () => {
  Rg.upsertEntry(adm.id, P, {});
  const plain = await cadm('POST', `${base}/claw/start`, { project: P, host: 'sandbox' });
  assert.deepEqual([plain.status, plain.body.cwd, 'seat' in plain.body], [200, '/home/mam/projects/grp/proj', false]);
  const no = await cadm('POST', `${base}/claw/start`, { project: P, host: 'sandbox', seat: 2 });
  assert.deepEqual([no.status, no.body.code], [409, 'bp_seat_off']);
  Rg.upsertEntry(adm.id, P, { seat2: true });
  const two = await cadm('POST', `${base}/claw/start`, { project: P, host: 'sandbox', seat: 2, cwd: '/etc' });
  assert.deepEqual([two.status, two.body.cwd, two.body.seat], [200, '/home/mam/.local/share/mam/seats/2/grp/proj', 2]);
  assert.equal(two.body.name, S.sessionFor(P, 2).name);
  assert.notEqual(two.body.name, plain.body.name);
  const one = await cadm('POST', `${base}/claw/start`, { project: P, host: 'sandbox', seat: 1 });
  assert.equal(one.body.name, plain.body.name);
  assert.equal((await cadm('POST', `${base}/claw/sync`, { project: P, host: 'sandbox' })).body.output, 'synced /home/mam/projects/grp/proj');
  assert.equal((await cadm('POST', `${base}/claw/sync`, { project: P, host: 'sandbox', seat: 2 })).body.output, 'synced /home/mam/.local/share/mam/seats/2/grp/proj');
  assert.equal((await cadm('POST', `${base}/claw/sync`, { project: 'grp/plain', host: 'sandbox', seat: 2 })).body.code, 'bp_seat_off');
  await cadm('POST', `${base}/claw/kill`, { host: 'sandbox', session: two.body.name });
});

test('claw start with resume (one conversation per task): the id of one of the member\'s chats, checked in the workspace; missing = a plain start with resume_missing; the folder\'s task is a project and no longer paused', async () => {
  const Po = await import('../../server/lib/posts.js');
  const A = await import('../../server/lib/allTasks.js');
  const row = Rg.upsertEntry(adm.id, P, {});
  const task = db.get('SELECT todo FROM task_dir WHERE uid = :u AND full_path = :p', { u: adm.id, p: P }).todo;
  Po.setMeta(task, '_paused', 1);
  const chat = Po.createPost(adm.id, 'chat', { title: 'c', parent: task, status: 'publish' });
  const id = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
  Po.setMeta(chat.id, '_bp_chat_session', id);
  convo = id;
  const ok = await cadm('POST', `${base}/claw/start`, { project: P, host: 'sandbox', resume: id });
  assert.deepEqual([ok.status, ok.body.resume, 'resume_missing' in ok.body], [200, id, false]);
  assert.deepEqual(ag.opsCalls.filter((c) => c.op === 'claw_convo').at(-1).args, { id });
  assert.deepEqual(A.projectFacts(task), { project: true, had_session: true, paused: false });
  convo = null; // not in the workspace: a fresh session, said so
  const miss = await cadm('POST', `${base}/claw/start`, { project: P, host: 'sandbox', resume: id });
  assert.deepEqual([miss.status, 'resume' in miss.body, miss.body.resume_missing], [200, false, true]);
  convo = 'fail'; // the op fails (an older workspace): the same fallback
  assert.equal((await cadm('POST', `${base}/claw/start`, { project: P, host: 'sandbox', resume: id })).body.resume_missing, true);
  assert.deepEqual([(await cadm('POST', `${base}/claw/start`, { project: P, host: 'sandbox', resume: 'not-a-uuid' })).status], [400]);
  assert.equal((await cadm('POST', `${base}/claw/start`, { project: P, host: 'sandbox', resume: '6ba7b811-9dad-11d1-80b4-00c04fd430c8' })).status, 404);
  const plain = await cadm('POST', `${base}/claw/start`, { project: P, host: 'sandbox' });
  assert.deepEqual([plain.status, 'resume' in plain.body, 'resume_missing' in plain.body], [200, false, false]);
  void row;
});

test('claw/sessions maps a session in the seats root to its project with seat 2 and the label "<project> \\u00b7 2"; seat 1 sessions keep the exact old shape', async () => {
  Rg.upsertEntry(adm.id, P, { seat2: true, name_depth: 0 });
  const s1 = S.sessionFor(P), s2 = S.sessionFor(P, 2);
  ag.set({ routes: [{ match: 'tmux -L claw ls', lines: [`${s1.name}:${s1.cwd}:claude`, `${s2.name}:${s2.cwd}/sub:claude`] }] });
  const r = (await cadm('GET', `${base}/claw/sessions`)).body;
  const one = r.find((x) => x.name === s1.name), two = r.find((x) => x.name === s2.name);
  assert.deepEqual(one, { name: s1.name, host: 'sandbox', cwd: s1.cwd, project: P, label: 'Proj', harness: 'claude' });
  assert.deepEqual(two, { name: s2.name, host: 'sandbox', cwd: s2.cwd + '/sub', project: P, seat: 2, label: 'Proj · 2', harness: 'claude' });
});

test('the plan decides: low and med have one seat per project (403, nothing is created, a seat-2 start is refused), high has two, unlimited has no limit', async () => {
  const T = await import('../../server/lib/tiers.js');
  const R = await import('../../server/lib/registry.js');
  const u = await addUser(); const c = client(app, await sessionFor(u));
  R.upsertEntry(u.id, 'g/plan', {});
  for (const tier of ['low', 'med']) {
    T.setTier(u.id, tier);
    const r = await c('PUT', '/api/bp/v1/projects/settings', { project: 'g/plan', seat2: true });
    assert.equal(r.status, 403, tier); assert.equal(r.body.code, 'bp_seat_plan'); assert.match(r.body.message, /one seat per project/);
    assert.equal(!!R.getEntry(u.id, 'g/plan').seat2, false);
  }
  assert.deepEqual(['low', 'med', 'high', 'unlimited'].map((t) => { T.setTier(u.id, t); return T.limitsOf(u.id).seats; }), [1, 1, 2, 0]);
  // a member whose plan dropped below two keeps the seat (to remove it) but cannot start it
  R.upsertEntry(adm.id, 'g/plan', { seat2: true }); T.setTier(adm.id, 'low');
  try {
    const s = await cadm('POST', '/api/bp/v1/claw/start', { project: 'g/plan', host: 'sandbox', seat: 2 });
    assert.equal(s.status, 403); assert.equal(s.body.code, 'bp_seat_plan');
  } finally { T.setTier(adm.id, 'high'); }
});

test('projects/seat-status: the seat\'s clone against its remote (op seat_status), numbers only, behind the sandbox gate; seat 2 only when the project has one; not a project = 404', async () => {
  assert.equal((await cadm('GET', `${base}/projects/seat-status?project=${P}`)).status, 404);
  await cadm('PUT', `${base}/projects/settings`, { project: P, seat2: false }); // registers the project, one seat
  let r = await cadm('GET', `${base}/projects/seat-status?project=${P}&seat=2&fetch=1`);
  assert.deepEqual(r.body, { ok: true, seat: 1, exists: true, branch: 'research', main: 'main', dirty: 2, ahead: 1, behind: 0, unmerged: 3, behind_main: 4, fetched: true });
  await cadm('PUT', `${base}/projects/settings`, { project: P, seat2: true });
  r = await cadm('GET', `${base}/projects/seat-status?project=${P}&seat=2`);
  assert.deepEqual([r.status, r.body.seat, r.body.fetched], [200, 2, false]);
  const c = ag.opsCalls.filter((x) => x.op === 'seat_status').pop();
  assert.deepEqual([c.args.fullPath, c.args.projectDir, c.args.clone, c.args.fetch], [P, '/home/mam/projects/grp/proj', 2, false]);
});
