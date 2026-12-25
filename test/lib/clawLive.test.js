import { resetAgent, addUser, dir, fakeAgent, freshDb } from '../helpers.js';
import { test, beforeEach, afterEach, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startFakeDocker } from '../docker-fake.js';
const db = await freshDb();
const fd = await startFakeDocker();
const L = await import('../../server/lib/clawLive.js');
const S = await import('../../server/lib/sandbox.js');
const R = await import('../../server/lib/runtime/index.js');
const Pj = await import('../../server/lib/projects.js');
let u;
beforeEach(async () => {
  await freshDb(); u = await addUser(); fd.reset(); R.resetCache(); delete process.env.MAM_RUNTIME;
});
afterEach(() => { mock.restoreAll(); mock.timers.reset(); resetAgent(); });
after(() => fd.close());
const docker = () => { process.env.MAM_RUNTIME = 'docker'; };
const cname = () => `mam-sandbox-u${u.id}`;
// a RUNNING container whose address is loopback (nothing listens on 7682 there: an unreachable exec agent unless fakeAgent is installed)
const runningTask = () => fd.seed(cname(), { labels: { 'mam.stack': 'mam', 'mam.uid': String(u.id) }, ip: '127.0.0.1' });

test('the cache helpers: remember/cached/forgetKey, expiry by seconds', () => {
  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  assert.equal(L.cached('k'), undefined);
  assert.deepEqual(L.remember('k', { a: 1 }, 10), { a: 1 });
  assert.deepEqual(L.cached('k'), { a: 1 });
  mock.timers.tick(9_999);
  assert.deepEqual(L.cached('k'), { a: 1 });
  mock.timers.tick(2);
  assert.equal(L.cached('k'), undefined);
  L.remember('k2', 0, 10);
  assert.equal(L.cached('k2'), 0);
  L.forgetKey('k2');
  assert.equal(L.cached('k2'), undefined);
});

test('projectFromCwd: clones under /development/, sandbox projects flat under /home/mam/projects, else ""', () => {
  assert.equal(L.projectFromCwd('/Users/a/development/g/p/'), 'g/p');
  assert.equal(L.projectFromCwd('/home/u/development//g/p'), 'g/p');
  assert.equal(L.projectFromCwd('/home/mam/projects/p/'), 'p');
  for (const x of ['/tmp', '', null, undefined, '/home/mam/other/p']) assert.equal(L.projectFromCwd(x), '', String(x));
});

test('liveForHosts sandbox: not reachable without a RUNNING container', async () => {
  docker();
  const live = await L.liveForHosts(u.id, ['sandbox']);
  assert.deepEqual(live.sandbox, { reachable: false, entries: [] });
});

test('liveForHosts sandbox: RUNNING container without exec still lists the session remembered at start', async () => {
  docker(); runningTask();
  db.setUserKv(u.id, '_mam_sandbox_session', { name: 'claude-p-1', cwd: '/home/mam/projects/p' });
  assert.deepEqual((await L.liveForHosts(u.id, ['sandbox'])).sandbox, { reachable: true, entries: [{ name: 'claude-p-1', cwd: '/home/mam/projects/p', cmd: 'claude' }], failed: true });
});

test('liveForHosts sandbox: a scan that fails after a good one keeps the last good list (not an empty one)', async () => {
  docker(); runningTask();
  const agent = fakeAgent({ routes: [{ match: 'tmux', lines: ['claude-p-1:/home/mam/projects/p:claude', 'claude-q-2:/home/mam/projects/q:claude'] }] });
  agent.install();
  assert.equal((await L.liveForHosts(u.id, ['sandbox'])).sandbox.entries.length, 2);
  L.forgetKey(`live:${u.id}:sandbox`); resetAgent(); // the 15 s cache is gone and the exec channel no longer answers
  const again = (await L.liveForHosts(u.id, ['sandbox'])).sandbox;
  assert.equal(again.failed, true);
  assert.deepEqual(again.entries.map((e) => e.name).sort(), ['claude-p-1', 'claude-q-2']);
});

test('liveForHosts sandbox: tmux sessions are unioned with the remembered one, without duplicates', async () => {
  docker(); runningTask();
  fakeAgent({ routes: [{ match: 'tmux', lines: ['claude-p-1:/home/mam/projects/p:claude', 'claude-q-2:/home/mam/projects/q:opencode'] }] }).install();
  db.setUserKv(u.id, '_mam_sandbox_session', { name: 'claude-p-1', cwd: '/home/mam/projects/p' });
  const e = (await L.liveForHosts(u.id, ['sandbox'])).sandbox.entries;
  assert.deepEqual(e.map((x) => [x.name, x.cmd]), [['claude-p-1', 'claude'], ['claude-q-2', 'opencode']]);
});

// the scan's first line names the run of the container (lib/exec.js tmuxSessions `.run`)
const RUN_A = 'run:ea0fe2f5-8559-46f2-99c0-0f16f567dfda-1000', RUN_B = 'run:ea0fe2f5-8559-46f2-99c0-0f16f567dfda-2000';
const P1 = 'claude-p-1:/home/mam/projects/p:claude', Q2 = 'claude-q-2:/home/mam/projects/q:claude';
const scan = async (lines) => { resetAgent(); L.bustLive(u.id, 'sandbox'); fakeAgent({ routes: [{ match: 'tmux', lines }] }).install(); return (await L.liveForHosts(u.id, ['sandbox'])).sandbox.entries.map((e) => e.name); };
const kvS = () => db.getUserKv(u.id, '_mam_sandbox_session', null);
const remember1 = (more = {}) => db.setUserKv(u.id, '_mam_sandbox_session', { name: 'claude-p-1', cwd: '/home/mam/projects/p', project: 'p', ...more });

test('liveForHosts sandbox: seen in run A, absent in run A = ended: not listed, forgotten (compact-and-stop, /exit)', async () => {
  docker(); runningTask(); remember1();
  // started, not made yet (claw-attach makes it on the first connection): the remembered one stands in
  assert.deepEqual(await scan([RUN_A]), ['claude-p-1']);
  assert.equal(kvS().seen, undefined);
  assert.deepEqual(await scan([RUN_A, P1]), ['claude-p-1']);
  assert.equal(kvS().seen, RUN_A.slice(4));
  assert.equal(kvS().project, 'p');
  // the session ended in the workspace (no kill route ran): the very next scan of the same run drops it
  assert.deepEqual(await scan([RUN_A, Q2]), ['claude-q-2']);
  assert.equal(kvS(), null);
});

test('liveForHosts sandbox: seen in run A, absent in run B (the container or its host was restarted) = kept and listed, the mark reset; then run B has its own say', async () => {
  docker(); runningTask(); remember1();
  await scan([RUN_A, P1]);
  assert.equal(kvS().seen, RUN_A.slice(4));
  assert.deepEqual(await scan([RUN_B]), ['claude-p-1']); // tmux is empty after the restart: the page re-attaches and claw-attach makes it again
  assert.equal(kvS().name, 'claude-p-1');
  assert.equal(kvS().seen, undefined);
  assert.deepEqual(await scan([RUN_B]), ['claude-p-1']); // still not made: still standing in
  assert.deepEqual(await scan([RUN_B, P1]), ['claude-p-1']);
  assert.equal(kvS().seen, RUN_B.slice(4));
  assert.deepEqual(await scan([RUN_B]), []); // and ended in run B
  assert.equal(kvS(), null);
});

test('liveForHosts sandbox: a run that cannot be named never ends a session (no run line, half a run line, a mark of another kind)', async () => {
  docker(); runningTask(); remember1();
  assert.deepEqual(await scan([P1]), ['claude-p-1']); // a scan without a run line marks nothing
  assert.equal(kvS().seen, undefined);
  assert.deepEqual(await scan([]), ['claude-p-1']);
  await scan([RUN_A, P1]);
  assert.deepEqual(await scan([]), ['claude-p-1']); // seen in A, then absent in an unnamed run: kept, mark off
  assert.equal(kvS().seen, undefined);
  await scan([RUN_A, P1]);
  assert.deepEqual(await scan(['run:-1000']), ['claude-p-1']); // the boot id could not be read: no identity
  assert.equal(kvS().name, 'claude-p-1');
  remember1({ seen: true }); // a mark that is no run identity
  assert.deepEqual(await scan([RUN_A]), ['claude-p-1']);
  assert.equal(kvS().seen, undefined);
});

// F3 (staging pass 2026-12-23): a session that ended before any scan saw it in tmux has no `seen` mark
const ago = (ms) => Date.now() - ms;
test('liveForHosts sandbox: never seen, but its terminal connected in this run and tmux does not hold it after the grace = ended: not listed, forgotten (/exit within the 15 s cache)', async () => {
  docker(); runningTask(); remember1({ run: RUN_A.slice(4), since: ago(30000), att: ago(L.ATTACH_GRACE_MS + 2000) });
  assert.deepEqual(await scan([RUN_A, Q2]), ['claude-q-2']);
  assert.equal(kvS(), null);
});

test('liveForHosts sandbox: never seen and not proven ended = stands in (no connection yet, inside the grace, connected before the run was known, another run, a run without a name)', async () => {
  docker(); runningTask();
  remember1({ run: RUN_A.slice(4), since: ago(3600000) }); // a woken workspace whose pane was never opened: no connection, however long
  assert.deepEqual(await scan([RUN_A]), ['claude-p-1']);
  remember1({ run: RUN_A.slice(4), since: ago(30000), att: ago(1000) }); // just connected: claw-attach is making it
  assert.deepEqual(await scan([RUN_A]), ['claude-p-1']);
  assert.equal(kvS().att > 0, true);
  remember1({ att: ago(60000) }); // connected before any scan named the run: this scan only anchors the run
  assert.deepEqual(await scan([RUN_A]), ['claude-p-1']);
  assert.equal(kvS().run, RUN_A.slice(4));
  assert.equal(kvS().since > kvS().att, true);
  assert.deepEqual(await scan([RUN_A]), ['claude-p-1']); // and the old connection still proves nothing
  remember1({ run: RUN_A.slice(4), since: ago(90000), att: ago(60000) }); // connected in run A, the container was restarted since
  assert.deepEqual(await scan([RUN_B]), ['claude-p-1']);
  assert.equal(kvS().run, RUN_B.slice(4));
  assert.deepEqual(await scan([RUN_B]), ['claude-p-1']);
  remember1({ run: RUN_A.slice(4), since: ago(90000), att: ago(60000) });
  assert.deepEqual(await scan([]), ['claude-p-1']); // a run that cannot be named ends nothing
  assert.equal(kvS().name, 'claude-p-1');
});

test('the start names the run, the terminal gate stamps the connection: started, connected, ended unseen = gone after the grace; the wake strips the marks', async () => {
  docker(); fakeAgent({ routes: [{ match: 'tmux', lines: [RUN_A] }] }).install();
  const r = await L.startSandbox(u.id, 'p');
  assert.equal(kvS().run, RUN_A.slice(4));
  assert.equal(kvS().since <= Date.now(), true);
  L.noteAttach(u.id, 'claude-other-1'); // another session's terminal is not this one's
  assert.equal(kvS().att, undefined);
  L.noteAttach(u.id, r.name);
  assert.equal(kvS().att >= kvS().since, true);
  assert.deepEqual(await scan([RUN_A]), [r.name]); // inside the grace
  db.setUserKv(u.id, '_mam_sandbox_session', { ...kvS(), since: ago(30000), att: ago(L.ATTACH_GRACE_MS + 1) });
  assert.deepEqual(await scan([RUN_A]), []);
  assert.equal(kvS(), null);
  db.setUserKv(u.id, '_mam_sandbox_hibernated', { at: 1, session: { name: r.name, cwd: r.cwd, project: 'p', seen: 'x', run: 'x', since: 1, att: 2 } });
  await L.restoreHibernated(u.id);
  assert.deepEqual(kvS(), { name: r.name, cwd: r.cwd, project: 'p' });
});

test('tmuxSessions: the run line is read into .run and is not a session; no run line = ""', async () => {
  docker(); runningTask();
  const X = await import('../../server/lib/exec.js');
  fakeAgent({ routes: [{ match: 'tmux', lines: [RUN_A, P1] }] }).install();
  const a = await X.tmuxSessions(u.id);
  assert.equal(a.run, RUN_A.slice(4));
  assert.deepEqual(a.map((e) => e.name), ['claude-p-1']);
  assert.equal(JSON.stringify(a), JSON.stringify([{ name: 'claude-p-1', cwd: '/home/mam/projects/p', cmd: 'claude' }]));
  resetAgent(); fakeAgent({ routes: [{ match: 'tmux', lines: [P1] }] }).install();
  assert.equal((await X.tmuxSessions(u.id)).run, '');
});

test('liveForHosts sandbox: a scan that could not be made never ends a seen session', async () => {
  docker(); runningTask(); remember1({ seen: RUN_A.slice(4) });
  const live = (await L.liveForHosts(u.id, ['sandbox'])).sandbox; // no exec agent: the scan fails
  assert.equal(live.failed, true);
  assert.deepEqual(live.entries.map((e) => e.name), ['claude-p-1']);
  assert.equal(kvS().seen, RUN_A.slice(4));
});

test('startSandbox: ensures the container, remembers the session, clears hibernation, pins the project to the sandbox host', async () => {
  docker(); fakeAgent().install(); // an agent answers: without one every exec in the start sat out its full timeout
  db.setUserKv(u.id, '_mam_sandbox_hibernated', { at: 1 });
  const r = await L.startSandbox(u.id, 'grp/proj');
  const s = S.sessionFor('grp/proj');
  assert.deepEqual([r.ok, r.name, r.host, r.cwd, r.project, r.sandbox.id, r.sandbox.status], [true, s.name, 'sandbox', s.cwd, 'grp/proj', cname(), 'RUNNING']);
  assert.deepEqual(db.getUserKv(u.id, '_mam_sandbox_session'), { name: s.name, cwd: s.cwd, project: 'grp/proj' });
  assert.equal(db.getUserKv(u.id, '_mam_sandbox_hibernated'), null);
  assert.equal(Pj.getHost(u.id, 'grp/proj'), 'sandbox');
});

test('startSandbox: the sign-in terminal of a member who is not set up stamps _mam_login_started and can be opened LOGIN_STARTS_HOUR times an hour, then 429; a set-up member is not counted', async () => {
  docker(); process.env.MAM_TWOSTEP_REQUIRED = '1';
  try {
    for (let i = 0; i < L.LOGIN_STARTS_HOUR; i++) assert.equal((await L.startSandbox(u.id, 'claude-login')).ok, true, String(i));
    assert.ok(db.getUserKv(u.id, '_mam_login_started') > 0);
    await assert.rejects(L.startSandbox(u.id, 'claude-login'), (e) => e.statusCode === 429 && e.code === 'bp_login_starts');
    db.run("UPDATE users SET totp_secret = 'x', totp_confirmed_at = 5 WHERE id = :i", { i: u.id });
    assert.equal((await L.startSandbox(u.id, 'claude-login')).ok, true);
  } finally { process.env.MAM_TWOSTEP_REQUIRED = '0'; }
});

test('startSandbox: a Docker failure is 422 bp_claw_start_failed', async () => {
  docker();
  fd.fail = (r) => (r.path.startsWith('/containers/create') ? 500 : undefined);
  await assert.rejects(L.startSandbox(u.id, 'p'), (e) => e.statusCode === 422 && e.code === 'bp_claw_start_failed' && /Could not start your sandbox/.test(e.message));
  assert.equal(db.getUserKv(u.id, '_mam_sandbox_session'), null);
});

test('startSandbox: a missing sandbox image is 422 mam_sandbox_image that blames the server, not the member', async () => {
  docker();
  fd.missingImages.add('mam-sandbox:latest');
  const err = mock.method(console, 'error', () => {});
  await assert.rejects(L.startSandbox(u.id, 'p'), (e) => e.statusCode === 422 && e.code === 'mam_sandbox_image' && /missing on the server/.test(e.message) && /not yours/.test(e.message));
  assert.ok(err.mock.calls.some((c) => /sandbox image missing on the docker host/.test(c.arguments[0])), 'logged for the operator');
  err.mock.restore();
  assert.equal(db.getUserKv(u.id, '_mam_sandbox_session'), null);
});

test('killSandbox without an exec channel (runtime unconfigured) falls back to stopping the container', async () => {
  runningTask();
  assert.deepEqual(await L.killSandbox(u.id, 'claude-p-1'), { ok: true, stopped: true });
  assert.equal(fd.containers.size, 0);
});

test('killSandbox with the exec agent unreachable falls back to stopping the container', async () => {
  docker(); runningTask();
  assert.deepEqual(await L.killSandbox(u.id, 'claude-p-1'), { ok: true, stopped: true });
  assert.equal(fd.containers.size, 0);
});

test('killSandbox with exec: kills the session and forgets it; the container stays even when no claude-* session is left (the sweeper + tier idle rule decide)', async () => {
  docker(); runningTask();
  const ls = join(dir, 'ls.txt');
  writeFileSync(ls, 'claude-p-1:/home/mam/projects/p:claude\n');
  const f = fakeAgent({ routes: [
    { match: 'kill-session', lines: [], sh: `: > '${ls}'` },
    { match: 'tmux -L claw ls', lines: [], sh: ':' },
  ] });
  f.install();
  db.setUserKv(u.id, '_mam_sandbox_session', { name: 'claude-p-1' });
  assert.deepEqual(await L.killSandbox(u.id, 'claude-p-1'), { ok: true, stopped: false });
  assert.equal(db.getUserKv(u.id, '_mam_sandbox_session'), null);
  assert.equal(fd.containers.size, 1);
  assert.ok(!/tmux -L claw ls/.test(JSON.stringify(f.calls)), 'no session listing: nothing depends on what is left');
});

test('killSandbox with exec: another session still running keeps the container (stopped:false) and the other remembered session', async () => {
  docker(); runningTask();
  fakeAgent({ routes: [{ match: 'kill-session', lines: [] }, { match: 'tmux -L claw ls', lines: ['claude-q-2:/home/mam/projects/q:claude'] }] }).install();
  db.setUserKv(u.id, '_mam_sandbox_session', { name: 'claude-q-2' });
  assert.deepEqual(await L.killSandbox(u.id, 'claude-p-1'), { ok: true, stopped: false });
  assert.equal(fd.containers.size, 1);
  assert.deepEqual(db.getUserKv(u.id, '_mam_sandbox_session'), { name: 'claude-q-2' });
});

test('killSandbox with exec: an unreadable session list never stops the container', async () => {
  docker(); runningTask();
  fakeAgent({ routes: [{ match: 'kill-session', lines: [] }, { match: 'tmux -L claw ls', raw: 'channel garbled' }] }).install();
  const r = await L.killSandbox(u.id, 'claude-p-1');
  assert.equal(r.ok, true);
  assert.equal(fd.containers.size, 1);
});

test('killSandbox rejects a non-claude session name when the exec channel is up', async () => {
  docker(); runningTask(); fakeAgent().install();
  await assert.rejects(L.killSandbox(u.id, 'bash'), (e) => e.statusCode === 400 && e.code === 'bp_claw_session');
});

/* ---- tier session cap ---- */
const ls = (...names) => fakeAgent({ routes: [{ match: 'tmux', lines: names.map((n) => `${n}:/home/mam/projects/p:claude`) }] }).install();

test('checkSessionCap: no exec channel (runtime unconfigured) allows', async () => {
  await L.checkSessionCap(u.id, 'claude-new-1');
});

test('checkSessionCap: an unavailable probe (agent unreachable) allows', async () => {
  docker(); runningTask();
  await L.checkSessionCap(u.id, 'claude-new-1');
});

test('checkSessionCap: an existing session name allows even at the cap', async () => {
  docker(); runningTask(); ls('claude-a-1', 'claude-b-2');
  await L.checkSessionCap(u.id, 'claude-a-1');
});

test('checkSessionCap: at the tier cap a NEW session is 409 mam_tier_sessions naming the tier and number', async () => {
  docker(); runningTask(); ls('claude-a-1', 'claude-b-2');
  await assert.rejects(L.checkSessionCap(u.id, 'claude-new-1'), (e) => e.statusCode === 409 && e.code === 'mam_tier_sessions'
    && e.message.includes('(low)') && e.message.includes('up to 2 sessions'));
});

const mem = (names, meminfo) => fakeAgent({ routes: [{ match: 'MEMPROBE', lines: meminfo }, { match: 'tmux', lines: names.map((n) => `${n}:/home/mam/projects/p:claude`) }] }).install();

test('memory guard: a NEW session is 503 mam_low_memory when the host has too little left; an existing one still attaches', async () => {
  docker(); runningTask(); mem(['claude-a-1'], ['MEMPROBE', 'MemAvailable:  204800 kB', 'SwapFree:  2048 kB', 'max max', 'cur 1200000000']);
  await assert.rejects(L.checkSessionCap(u.id, 'claude-new-1'), (e) => e.statusCode === 503 && e.code === 'mam_low_memory' && /\(202 MB free, 512 MB needed\)/.test(e.message));
  await L.checkSessionCap(u.id, 'claude-a-1');
});

test('memory guard: enough host memory allows; the sandbox own limit counts too (page cache given back); 0 turns it off', async () => {
  docker(); runningTask(); mem(['claude-a-1'], ['MEMPROBE', 'MemAvailable:  4096000 kB', 'SwapFree:  0 kB', 'max max', 'cur 1200000000']);
  await L.checkSessionCap(u.id, 'claude-new-1');
  mem(['claude-a-1'], ['MEMPROBE', 'MemAvailable:  4096000 kB', 'SwapFree:  0 kB', 'max 1073741824', 'cur 1000000000', 'file 104857600']);
  await assert.rejects(L.checkSessionCap(u.id, 'claude-new-1'), (e) => e.code === 'mam_low_memory' && /\(170 MB free/.test(e.message));
  process.env.MAM_SESSION_MIN_FREE_MB = '0';
  try { await L.checkSessionCap(u.id, 'claude-new-1'); } finally { delete process.env.MAM_SESSION_MIN_FREE_MB; }
});

test('memory guard: an unreadable probe allows the start', async () => {
  docker(); runningTask(); mem(['claude-a-1'], ['MEMPROBE']);
  await L.checkSessionCap(u.id, 'claude-new-1');
});

test('checkSessionCap: a one-session tier says "session" in the singular', async () => {
  docker(); runningTask(); ls('claude-a-1');
  process.env.MAM_TIERS = '{"solo":{"maxSessions":1}}';
  db.setUserKv(u.id, '_mam_tier', 'solo');
  try {
    await assert.rejects(L.checkSessionCap(u.id, 'claude-new-1'), (e) => /\(solo\) runs up to 1 session at once/.test(e.message));
  } finally { delete process.env.MAM_TIERS; }
});

test('checkSessionCap: below the cap allows; a med tier raises the cap', async () => {
  docker(); runningTask(); ls('claude-a-1');
  await L.checkSessionCap(u.id, 'claude-new-1');
  ls('claude-a-1', 'claude-b-2');
  await assert.rejects(L.checkSessionCap(u.id, 'claude-new-1'), (e) => e.code === 'mam_tier_sessions');
  db.setUserKv(u.id, '_mam_tier', 'med');
  await L.checkSessionCap(u.id, 'claude-new-1');
});

test('startSandbox: at the cap propagates the 409 and remembers nothing', async () => {
  docker(); ls('claude-a-1', 'claude-b-2');
  await assert.rejects(L.startSandbox(u.id, 'grp/proj'), (e) => e.statusCode === 409 && e.code === 'mam_tier_sessions');
  assert.equal(db.getUserKv(u.id, '_mam_sandbox_session'), null);
  assert.equal(Pj.getHost(u.id, 'grp/proj'), '');
});

/* ---- the claude-login pseudo-project ---- */
test('claude-login: starting it records no project host; it is not listed, not capped, not a project; a stale host entry is dropped', async () => {
  docker(); runningTask();
  const login = S.sessionFor(S.LOGIN_PROJECT).name;
  const f = fakeAgent({ routes: [{ match: 'tmux -L claw ls', lines: [`${login}:/home/mam/projects/claude-login:claude`, 'claude-p-1:/home/mam/projects/p:claude'] }] });
  f.install();
  db.setUserKv(u.id, '_mam_login_closed', true);
  await L.startSandbox(u.id, 'claude-login');
  assert.equal(db.getUserKv(u.id, '_mam_login_closed'), null, 'a new sign-in re-arms the close');
  assert.equal(Pj.getHost(u.id, 'claude-login'), '');
  assert.deepEqual((await L.liveForHosts(u.id, ['sandbox'])).sandbox.entries.map((e) => e.name), ['claude-p-1']);
  process.env.MAM_TIERS = JSON.stringify({ low: { maxSessions: 1 } });
  try {
    await assert.rejects(L.checkSessionCap(u.id, 'claude-new-1'), (e) => e.code === 'mam_tier_sessions');
    await L.checkSessionCap(u.id, login); // the sign-in terminal is never capped
  } finally { delete process.env.MAM_TIERS; }
});

test('closeLoginSession: exact-match tmux kill of the sign-in session, forgets it and any stale host entry; unreachable = false; never touches other sessions', async () => {
  docker(); runningTask();
  const login = S.sessionFor(S.LOGIN_PROJECT).name;
  db.setUserKv(u.id, 'bp_project_hosts', { 'claude-login': 'sandbox', 'o/keep': 'sandbox' });
  db.setUserKv(u.id, '_mam_sandbox_session', { name: login });
  const f = fakeAgent({ routes: [{ match: 'kill-session', lines: [] }] });
  f.install();
  assert.equal(await L.closeLoginSession(u.id), true);
  const kills = f.calls.filter((c) => c.script.includes('kill-session'));
  assert.equal(kills.length, 1);
  assert.ok(kills[0].script.includes(`"=${login}"`));
  assert.deepEqual(db.getUserKv(u.id, 'bp_project_hosts'), { 'o/keep': 'sandbox' });
  assert.equal(db.getUserKv(u.id, '_mam_sandbox_session'), null);
  assert.equal(fd.containers.size, 1, 'the sandbox keeps running');
  resetAgent();
  assert.equal(await L.closeLoginSession(u.id), false);
});

test('checkSessionCap: unlimited_sessions lifts the cap', async () => {
  docker(); runningTask();
  fakeAgent({ routes: [{ match: 'tmux -L claw ls', lines: ['claude-a-1:/x:claude', 'claude-b-2:/y:claude'] }] }).install();
  await assert.rejects(L.checkSessionCap(u.id, 'claude-c-3'), (e) => e.code === 'mam_tier_sessions');
  (await import('../../server/lib/perms.js')).grantPerm(u.id, 'unlimited_sessions');
  await L.checkSessionCap(u.id, 'claude-c-3');
});

// waitTtyd: test/helpers.js switches the wait off (MAM_TTYD_WAIT_MS=0) so no start / wake test sits out 8 s; the wait itself is covered here.
test('waitTtyd: off at 0, skipped for a target that is not a RUNNING local container, returns at once when the port listens, else gives up at the bound', async () => {
  const net = await import('node:net');
  const took = async (t) => { const s = Date.now(); await L.waitTtyd(t); return Date.now() - s; };
  const local = { status: 'RUNNING', address: '127.0.0.1', host: 'local' };
  try {
    assert.ok(await took({ ...local, address: '192.0.2.1' }) < 200, '0 = off: no connect at all'); // TEST-NET-1 never answers
    process.env.MAM_TTYD_WAIT_MS = '5000';
    for (const t of [null, { ...local, status: 'STOPPED' }, { ...local, address: '' }, { ...local, address: '192.0.2.1', host: 'sandbox-host' }]) assert.ok(await took(t) < 200, JSON.stringify(t));
    // something listens on 127.0.0.1:7681: back long before the 5 s bound
    const srv = net.createServer((c) => c.destroy());
    await new Promise((ok) => { srv.once('error', ok); srv.listen(7681, '127.0.0.1', ok); });
    // the port is fixed in the product: when another process holds it (a real ttyd, another checkout's run of this test) it may let
    // go mid-wait, so the claim is only made while the listener is ours
    if (srv.listening) { assert.ok(await took(local) < 2000, 'a listening port ends the wait'); await new Promise((ok) => srv.close(ok)); }
    process.env.MAM_TTYD_WAIT_MS = '300';
    const ms = await took({ ...local, address: '192.0.2.1' }); // each try gives up after 500 ms, none is started past the bound
    assert.ok(ms >= 300 && ms < 2500, `bounded, never throws (${ms} ms)`);
  } finally { process.env.MAM_TTYD_WAIT_MS = '0'; }
});
