import { resetAgent, addUser, fakeAgent, freshDb } from '../helpers.js';
import { test, beforeEach, afterEach, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeDocker } from '../docker-fake.js';
const db = await freshDb();
const fd = await startFakeDocker();
const W = await import('../../server/lib/sweep.js');
const S = await import('../../server/lib/runtime/index.js');
const NOW = 100000, MIN = 60;
const base = { now: NOW, idleMin: 30, execOk: true };
let u;
beforeEach(async () => {
  await freshDb(); u = await addUser(); fd.reset(); S.resetCache();
  for (const k of ['MAM_SANDBOX_IDLE_MIN', 'MAM_SANDBOX_SWEEP_S']) delete process.env[k];
  process.env.MAM_RUNTIME = 'docker';
});
afterEach(() => { mock.restoreAll(); mock.timers.reset(); resetAgent(); });
after(() => fd.close());
const stops = () => fd.calls(/^DELETE \/containers\//);
const cname = (uid) => `mam-sandbox-u${uid}`;
const live = (uid, o = {}) => fd.seed(cname(uid), { labels: { 'mam.stack': 'mam', 'mam.uid': String(uid) }, ...o });

/* ---- decide(): the pure rule ---- */
test('decide: no sessions + old start -> stop; recent start -> kept', () => {
  assert.equal(W.decide({ ...base, startedAt: NOW - 31 * MIN, sessions: [] }).action, 'stop');
  assert.equal(W.decide({ ...base, startedAt: NOW - 5 * MIN, sessions: [] }).action, 'kept');
});
test('decide: recent tmux activity keeps even a very old task', () => {
  assert.equal(W.decide({ ...base, startedAt: NOW - 600 * MIN, sessions: [{ activity: NOW - 2 * MIN, attached: 0 }] }).action, 'kept');
});
test('decide: with several sessions the newest activity wins', () => {
  const d = W.decide({ ...base, startedAt: 0, sessions: [{ activity: NOW - 90 * MIN, attached: 0 }, { activity: NOW - 1 * MIN, attached: 0 }, { activity: NOW - 50 * MIN, attached: 1 }] });
  assert.deepEqual([d.action, d.idleS], ['kept', 60]);
});
test('decide: attached but stale still counts as idle', () => {
  assert.equal(W.decide({ ...base, startedAt: 0, sessions: [{ activity: NOW - 45 * MIN, attached: 2 }] }).action, 'stop');
});
test('decide: a failed probe (null/undefined sessions) is unknown with idleS 0, never stop', () => {
  assert.deepEqual(W.decide({ ...base, startedAt: 0, sessions: null }), { idleS: 0, action: 'unknown' });
  assert.deepEqual(W.decide({ ...base, startedAt: 0, sessions: undefined }), { idleS: 0, action: 'unknown' });
});
test('decide: idleMin 0 (or negative) disables stopping', () => {
  assert.equal(W.decide({ ...base, idleMin: 0, startedAt: 0, sessions: [] }).action, 'kept');
  assert.equal(W.decide({ ...base, idleMin: -5, startedAt: 0, sessions: [] }).action, 'kept');
});
test('decide: the idleMin boundary stops at exactly idleMin minutes, not one second earlier', () => {
  assert.equal(W.decide({ ...base, startedAt: NOW - 30 * MIN, sessions: [] }).action, 'stop');
  assert.equal(W.decide({ ...base, startedAt: NOW - 30 * MIN + 1, sessions: [] }).action, 'kept');
  assert.equal(W.decide({ ...base, startedAt: 0, sessions: [{ activity: NOW - 30 * MIN, attached: 0 }] }).action, 'stop');
});
test('decide without exec: idle since max(seen, start); seen refreshes, never-seen falls back to start', () => {
  const nx = { ...base, execOk: false };
  assert.equal(W.decide({ ...nx, startedAt: NOW - 90 * MIN, seen: NOW - 5 * MIN }).action, 'kept');
  assert.equal(W.decide({ ...nx, startedAt: NOW - 90 * MIN, seen: NOW - 40 * MIN }).action, 'stop');
  assert.equal(W.decide({ ...nx, startedAt: NOW - 90 * MIN }).action, 'stop');
  assert.equal(W.decide({ ...nx, startedAt: NOW - 5 * MIN, seen: NOW - 400 * MIN }).action, 'kept');
  assert.equal(W.decide({ ...nx, startedAt: NOW - 90 * MIN, seen: 'junk' }).action, 'stop');
});
test('decide: chat activity keeps an otherwise idle task, with and without exec', () => {
  assert.equal(W.decide({ ...base, startedAt: 0, sessions: [], chatSeen: NOW - 2 * MIN }).action, 'kept');
  assert.equal(W.decide({ ...base, startedAt: 0, sessions: [{ activity: NOW - 90 * MIN, attached: 0 }], chatSeen: NOW - 2 * MIN }).action, 'kept');
  assert.equal(W.decide({ ...base, execOk: false, startedAt: 0, seen: NOW - 90 * MIN, chatSeen: NOW - 2 * MIN }).action, 'kept');
  assert.equal(W.decide({ ...base, execOk: false, startedAt: 0, chatSeen: NOW - 40 * MIN }).action, 'stop');
  assert.equal(W.decide({ ...base, startedAt: 0, sessions: [], chatSeen: 'junk' }).action, 'stop');
  assert.deepEqual(W.decide({ ...base, startedAt: 0, sessions: null, chatSeen: NOW }), { idleS: 0, action: 'unknown' });
});
test('decide with exec: a recent seen (a page in view) keeps a quiet tmux; an old seen does not', () => {
  const quiet = [{ activity: NOW - 90 * MIN, attached: 1 }];
  assert.equal(W.decide({ ...base, startedAt: 0, sessions: quiet, seen: NOW - 2 * MIN }).action, 'kept');
  assert.equal(W.decide({ ...base, startedAt: 0, sessions: [], seen: NOW - 2 * MIN }).action, 'kept', 'no claude-* session but the page is open');
  assert.equal(W.decide({ ...base, startedAt: 0, sessions: quiet, seen: NOW - 31 * MIN }).action, 'stop');
  assert.equal(W.decide({ ...base, startedAt: 0, sessions: quiet, seen: 'junk' }).action, 'stop');
});
test('sweep(): the hibernation record carries the remembered session (for the page-open restore) and forgets it', async () => {
  const { getUserKv, setUserKv } = await import('../../server/lib/db.js');
  live(u.id);
  const session = { name: 'claude-p-1', cwd: '/home/mam/projects/p', project: 'p' };
  setUserKv(u.id, '_mam_sandbox_session', session);
  const now = NOW + 10000;
  const r = await W.sweep({ tasks: [{ uid: u.id, id: cname(u.id), startedAt: now - 3 * 3600 }], execOk: false, now, idleMin: 30 });
  assert.equal(r[0].action, 'stopped'); assert.equal(stops().length, 1);
  assert.equal(getUserKv(u.id, '_mam_sandbox_session', null), null);
  const h = getUserKv(u.id, '_mam_sandbox_hibernated', null);
  assert.ok(h.at > 0); delete h.at; // the record is stamped with the wall clock, not the injected `now`
  assert.deepEqual(h, { idle_min: 30, sessions: [], session });
});
test('touchChat writes _mam_chat_seen at most once a minute and sweep() honours it', async () => {
  const { getUserKv, setUserKv } = await import('../../server/lib/db.js');
  W.touchChat(u.id);
  const t1 = getUserKv(u.id, '_mam_chat_seen', 0);
  assert.ok(t1 > 0);
  setUserKv(u.id, '_mam_chat_seen', t1 + 5); W.touchChat(u.id);
  assert.equal(getUserKv(u.id, '_mam_chat_seen', 0), t1 + 5, 'throttled');
  const now = t1 + 100;
  const tasks = [{ uid: u.id, id: 'x', startedAt: now - 3 * 3600 }];
  const r = await W.sweep({ tasks, execOk: false, now, idleMin: 30 });
  assert.equal(r[0].action, 'kept');
});
test('decide without exec ignores the sessions argument (a null there is not "unknown")', () => {
  assert.equal(W.decide({ ...base, execOk: false, startedAt: NOW - 90 * MIN, sessions: null }).action, 'stop');
});
test('decide never reports negative idle time (clock skew)', () => {
  assert.equal(W.decide({ ...base, startedAt: NOW + 500, sessions: [] }).idleS, 0);
});

/* ---- small helpers ---- */
test('idleMinutes: the global override - unset/junk/empty = null, a number (0 allowed) = that', () => {
  assert.equal(W.idleMinutes(), null);
  process.env.MAM_SANDBOX_IDLE_MIN = '10'; assert.equal(W.idleMinutes(), 10);
  process.env.MAM_SANDBOX_IDLE_MIN = '0'; assert.equal(W.idleMinutes(), 0);
  process.env.MAM_SANDBOX_IDLE_MIN = 'abc'; assert.equal(W.idleMinutes(), null);
  process.env.MAM_SANDBOX_IDLE_MIN = ''; assert.equal(W.idleMinutes(), null);
});
test('touchSeen writes at most once a minute', () => {
  mock.timers.enable({ apis: ['Date'], now: 5_000_000 });
  W.touchSeen(u.id);
  const first = db.getUserKv(u.id, '_mam_sandbox_seen');
  assert.equal(first, 5000);
  mock.timers.tick(59_000); W.touchSeen(u.id);
  assert.equal(db.getUserKv(u.id, '_mam_sandbox_seen'), 5000);
  mock.timers.tick(1_000); W.touchSeen(u.id);
  assert.equal(db.getUserKv(u.id, '_mam_sandbox_seen'), 5060);
});

/* ---- sweep(): effects ---- */
const task = (o = {}) => ({ id: 'x', uid: u.id, status: 'RUNNING', startedAt: NOW - 120 * MIN, ...o });
const sweep = (o) => W.sweep({ idleMin: 30, now: NOW, execOk: true, ...o });

test('sweep stop path: container removed, remembered session cleared, hibernation recorded with session names', async () => {
  live(u.id);
  db.setUserKv(u.id, '_mam_sandbox_session', { name: 'claude-p' });
  const sessions = [{ name: 'claude-p', activity: NOW - 60 * MIN, attached: 0 }];
  const r = await sweep({ tasks: [task()], probe: async () => ({ execOk: true, sessions }) });
  assert.deepEqual(r, [{ uid: u.id, id: 'x', idleS: 3600, action: 'stopped' }]);
  assert.equal(stops().length, 1);
  assert.match(stops()[0].path, new RegExp(`/containers/${cname(u.id)}\\?force=true`));
  assert.equal(fd.containers.size, 0);
  assert.equal(db.getUserKv(u.id, '_mam_sandbox_session'), null);
  assert.deepEqual(db.getUserKv(u.id, '_mam_sandbox_hibernated').sessions, ['claude-p']);
  assert.equal(db.getUserKv(u.id, '_mam_sandbox_hibernated').idle_min, 30);
});

test('hibernate with no probed sessions records an empty list', async () => {
  const r = await sweep({ tasks: [task()], execOk: false, probe: async () => ({ execOk: false }) });
  assert.equal(r[0].action, 'stopped');
  assert.deepEqual(db.getUserKv(u.id, '_mam_sandbox_hibernated').sessions, []);
});

test('sweep keeps busy tasks and reports kept; idleMin 0 never stops', async () => {
  const busy = await sweep({ tasks: [task()], probe: async () => ({ execOk: true, sessions: [{ activity: NOW - 60, attached: 1 }] }) });
  assert.equal(busy[0].action, 'kept');
  const off = await sweep({ idleMin: 0, tasks: [task()], probe: async () => ({ execOk: true, sessions: [] }) });
  assert.equal(off[0].action, 'kept');
  assert.equal(stops().length, 0);
});

test('sweep: a failed probe is reported unknown and nothing is stopped', async () => {
  const r = await sweep({ tasks: [task()], probe: async () => ({ execOk: true, sessions: null }) });
  assert.deepEqual(r, [{ uid: u.id, id: 'x', idleS: 0, action: 'unknown' }]);
  assert.equal(stops().length, 0);
});

test('sweep: a throwing probe or a failing stop is contained per task and carries the error', async () => {
  const other = await addUser();
  let n = 0;
  const probe = async (t) => { if (++n === 1) throw new Error('probe blew up'); return { execOk: true, sessions: [] }; };
  fd.fail = () => ({ status: 500, body: { message: 'AccessDenied' } });
  const r = await sweep({ tasks: [task(), task({ uid: other.id, id: 'y' })], probe });
  assert.deepEqual(r.map((x) => x.action), ['unknown', 'unknown']);
  assert.equal(r[0].error, 'probe blew up');
  assert.match(r[1].error, /AccessDenied/);
});

test('sweep without exec uses the last-seen marker', async () => {
  db.setUserKv(u.id, '_mam_sandbox_seen', NOW - 5 * MIN);
  const kept = await sweep({ execOk: false, tasks: [task()] });
  assert.equal(kept[0].action, 'kept');
  db.setUserKv(u.id, '_mam_sandbox_seen', NOW - 90 * MIN);
  assert.equal((await sweep({ execOk: false, tasks: [task()] }))[0].action, 'stopped');
});

test('sweep with exec uses the real tmux activity through the exec channel (real probeSessions)', async () => {
  live(u.id);
  fakeAgent({ routes: [{ match: 'tmux', lines: [`claude-a:0:${Math.floor(Date.now() / 1000) - 60}`] }] }).install();
  const r = await W.sweep({ idleMin: 30, now: Math.floor(Date.now() / 1000), execOk: true, tasks: [task({ startedAt: 0 })] });
  assert.equal(r[0].action, 'kept');
  fakeAgent({ routes: [{ match: 'tmux', lines: [] }] }).install();
  assert.equal((await W.sweep({ idleMin: 30, now: NOW, execOk: true, tasks: [task()] }))[0].action, 'stopped');
});

test('sweep() with no injected tasks lists the running containers of the stack', async () => {
  live(u.id, { created: NOW - 3 * MIN });
  const r = await W.sweep({ idleMin: 30, now: NOW, execOk: false });
  assert.deepEqual(r, [{ uid: u.id, id: cname(u.id), idleS: 180, action: 'kept' }]);
});

/* ---- tick / startSweeper ---- */
test('tick does nothing while the runtime is unconfigured', async () => {
  delete process.env.MAM_RUNTIME;
  assert.equal(await W.tick(), null);
  assert.equal(fd.requests.length, 0);
});

test('tick runs one sweep and logs only when something was stopped', async () => {
  fakeAgent().install(); // reachable agent, no tmux sessions
  const log = mock.method(console, 'log', () => {});
  assert.deepEqual(await W.tick(), []);
  assert.equal(log.mock.callCount(), 0);
  live(u.id, { created: 1000 });
  const r = await W.tick();
  assert.equal(r[0].action, 'stopped');
  assert.match(log.mock.calls[0].arguments[0], /sandbox sweep: stopped 1 idle sandbox\(es\): u\d+ idle \d+ min/);
});

test('tick never overlaps: a second call while a sweep is in flight returns null', async () => {
  let release;
  const gate = new Promise((ok) => { release = ok; });
  let held = false;
  fd.fail = (r) => { if (r.path.startsWith('/containers/json') && !held) { held = true; return { status: 200, body: [], delay: gate }; } return undefined; };
  const first = W.tick();
  await new Promise((r) => setImmediate(r));
  assert.equal(await W.tick(), null);
  release();
  assert.deepEqual(await first, []);
  assert.deepEqual(await W.tick(), []); // the guard is released afterwards
});

test('tick swallows a failing sweep (logs, returns null) and releases the guard', async () => {
  const err = mock.method(console, 'error', () => {});
  fd.fail = () => 500;
  assert.equal(await W.tick(), null);
  assert.match(err.mock.calls[0].arguments.join(' '), /sandbox sweep failed/);
  fd.fail = null;
  assert.deepEqual(await W.tick(), []);
});

test('startSweeper: first tick after 60 s, then every MAM_SANDBOX_SWEEP_S; the returned fn stops it', async () => {
  process.env.MAM_SANDBOX_SWEEP_S = '120';
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const stop = W.startSweeper();
  const lists = () => fd.calls(/^GET \/containers\/json/).length;
  const flush = async (want) => { for (let i = 0; i < 500 && lists() < want; i++) await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r)); };
  mock.timers.tick(59_000); await flush(0);
  assert.equal(lists(), 0);
  mock.timers.tick(1_000); await flush(1);
  assert.equal(lists(), 1);
  mock.timers.tick(120_000); await flush(2);
  assert.ok(lists() >= 2);
  const n = lists();
  stop();
  mock.timers.tick(600_000); await flush(0);
  assert.equal(lists(), n);
});

test('auditImages: logs the missing list once per change (error when gone, log when back), returns it', async () => {
  W._resetAudit();
  const err = mock.method(console, 'error', () => {}), log = mock.method(console, 'log', () => {});
  const list = (names) => async () => names.map(([name, present]) => ({ name, present }));
  assert.equal(await W.auditImages(list([['a:1', true], ['a-browser:1', false]])), 'a-browser:1');
  assert.equal(await W.auditImages(list([['a:1', true], ['a-browser:1', false]])), 'a-browser:1');
  assert.equal(err.mock.calls.length, 1, 'one error for the same missing list twice');
  assert.match(err.mock.calls[0].arguments[0], /a-browser:1/);
  assert.equal(await W.auditImages(list([['a:1', true], ['a-browser:1', null]])), '', 'an unverifiable image is not missing');
  assert.equal(log.mock.calls.length, 1, 'recovery logged once');
  err.mock.restore(); log.mock.restore();
});

test('idleMinutesFor: the member\'s tier idle (low 30, med 120, high 480, unlimited 0) unless MAM_SANDBOX_IDLE_MIN overrides everyone', async () => {
  const { setTier } = await import('../../server/lib/tiers.js');
  assert.equal(W.idleMinutesFor(u.id), 30);
  setTier(u.id, 'med'); assert.equal(W.idleMinutesFor(u.id), 120);
  setTier(u.id, 'high'); assert.equal(W.idleMinutesFor(u.id), 480);
  setTier(u.id, 'unlimited'); assert.equal(W.idleMinutesFor(u.id), 0);
  process.env.MAM_SANDBOX_IDLE_MIN = '7'; assert.equal(W.idleMinutesFor(u.id), 7);
  delete process.env.MAM_SANDBOX_IDLE_MIN;
});

test('sweep without idleMin uses each member\'s own tier limit: a low member 3 h idle is stopped, an unlimited one is kept', async () => {
  const { setTier } = await import('../../server/lib/tiers.js');
  const v = await addUser({ email: 'vip@example.test' });
  setTier(v.id, 'unlimited');
  const now = NOW;
  const tasks = [{ uid: u.id, id: cname(u.id), startedAt: now - 3 * 3600 }, { uid: v.id, id: cname(v.id), startedAt: now - 3 * 3600 }];
  for (const t of tasks) live(t.uid);
  const r = await W.sweep({ tasks, execOk: false, now });
  assert.deepEqual(r.map((x) => x.action), ['stopped', 'kept']);
});

/* ---- scheduled jobs (docs/design/schedule.md "Hibernation") ---- */
test('decide: a running job never stops a sandbox; a scheduler-only wake stops as soon as no job is left; a failed probe still never stops', () => {
  const old = { ...base, startedAt: NOW - 600 * MIN, sessions: [] };
  assert.equal(W.decide({ ...old, jobRunning: true }).action, 'kept');
  assert.equal(W.decide({ ...old, jobRunning: true, schedulerOnly: true }).action, 'kept');
  assert.equal(W.decide({ ...base, startedAt: NOW - 1 * MIN, sessions: [], schedulerOnly: true }).action, 'stop', 'no waiting for the idle minutes');
  assert.equal(W.decide({ ...base, startedAt: NOW - 1 * MIN, sessions: [] }).action, 'kept');
  assert.deepEqual(W.decide({ ...base, startedAt: 0, sessions: null, schedulerOnly: true }), { idleS: 0, action: 'unknown' });
  assert.equal(W.decide({ ...old, jobRunning: true, idleMin: 0 }).action, 'kept');
});
test('schedulerOnly(): needs a wake marker and no page, chat turn or tmux session since it', () => {
  const w = 5000;
  assert.equal(W.schedulerOnly({ wakeAt: w }), true);
  assert.equal(W.schedulerOnly({ wakeAt: 0 }), false);
  assert.equal(W.schedulerOnly({ wakeAt: w, seen: w }), false, 'a page opened');
  assert.equal(W.schedulerOnly({ wakeAt: w, seen: w - 1 }), true, 'an older page does not count');
  assert.equal(W.schedulerOnly({ wakeAt: w, chatSeen: w + 1 }), false);
  assert.equal(W.schedulerOnly({ wakeAt: w, sessions: [{ activity: w }] }), false);
});
test('sweep(): a job in flight keeps an idle sandbox; a scheduler-only wake is stopped (no hibernation record) once its jobs are done; sweepOne does the same for one member', async () => {
  const { getUserKv, setUserKv, run } = await import('../../server/lib/db.js');
  const { upsertEntry } = await import('../../server/lib/registry.js');
  upsertEntry(u.id, 'p', {});
  run("INSERT INTO jobs (uid, project, name, cron, command, running_at, created_at, updated_at) VALUES (:u, 'p', 'j', '@daily', 'x', :r, 1, 1)", { u: u.id, r: NOW - 5 });
  live(u.id);
  const t = { uid: u.id, id: cname(u.id), startedAt: NOW - 600 * MIN };
  assert.equal((await W.sweep({ idleMin: 30, now: NOW, execOk: true, tasks: [t], probe: async () => ({ execOk: true, sessions: [] }) }))[0].action, 'kept');
  W.holdForJob(u.id); run('UPDATE jobs SET running_at = 0');
  assert.equal((await W.sweep({ idleMin: 30, now: NOW, execOk: true, tasks: [t], probe: async () => ({ execOk: true, sessions: [] }) }))[0].action, 'kept', 'a start in flight');
  W.releaseForJob(u.id);
  setUserKv(u.id, '_mam_job_wake', { at: NOW - 60 });
  const probe = async () => ({ execOk: true, sessions: [] });
  const r = await W.sweepOne(u.id, { idleMin: 30, now: NOW, execOk: true, tasks: [{ ...t, startedAt: NOW - 60 }], probe });
  assert.equal(r.action, 'stopped');
  assert.equal(getUserKv(u.id, '_mam_job_wake', null), null);
  assert.equal(getUserKv(u.id, '_mam_sandbox_hibernated', null), null, 'nothing to restore after a jobs-only wake');
  assert.equal(await W.sweepOne(u.id + 99, { tasks: [] }), null);
});

test('sweep(): a member past their monthly upload allowance is stopped at once (even with a fresh session); under it the tx counter is added up', async () => {
  const N = await import('../../server/lib/netuse.js');
  const v = await addUser({ email: 'net@example.test' });
  const tasks = [{ uid: u.id, id: cname(u.id), startedAt: NOW - 60 }, { uid: v.id, id: cname(v.id), startedAt: NOW - 60 }];
  for (const t of tasks) live(t.uid);
  const G = 1073741824;
  const probe = async (t) => ({ execOk: true, sessions: [{ name: 'claude-a', attached: 1, activity: NOW - 5 }], tx: t.uid === u.id ? 151 * G : 7 * G });
  const r = await W.sweep({ tasks, probe, now: NOW });
  assert.deepEqual(r.map((x) => x.action), ['stopped', 'kept']);
  assert.equal(r[0].reason, 'net');
  assert.equal(N.usedBy(v.id, NOW), 7 * G);
  assert.equal(stops().length, 1);
});

/* ---- a member who is NOT set up ---- */
const memberLogin = () => { process.env.MAM_CHAT_AUTH = 'member'; process.env.MAM_TWOSTEP_REQUIRED = '1'; };
const noGate = () => { delete process.env.MAM_CHAT_AUTH; delete process.env.MAM_CLAUDE_PLANS; process.env.MAM_TWOSTEP_REQUIRED = '0'; };
const setup = (logged, calls = []) => ({ loginProbe: async () => logged, closeLoginTerminal: async () => { calls.push('close'); return true; }, planCheck: async () => { calls.push('plan'); } });
const fresh = () => [{ uid: u.id, id: cname(u.id), startedAt: NOW - 60 }]; // started a minute ago, a session in use: the idle rule would keep it
const busy = async () => ({ execOk: true, sessions: [{ name: 'claude-p', activity: NOW, attached: 1 }] });

test('sweep: a member who is not set up (two-step missing) and never asked the page\'s poll: the pass that first sees the Claude login records it and closes the sign-in terminal, the next pass stops the workspace (no hibernation record); a set-up member is kept', async () => {
  memberLogin();
  try {
    live(u.id);
    db.setUserKv(u.id, '_mam_sandbox_session', { name: 'claude-p' });
    const calls = [];
    const first = await W.sweep({ tasks: fresh(), probe: busy, now: NOW, idleMin: 30, setup: setup(true, calls) });
    assert.equal(first[0].action, 'kept'); assert.equal(stops().length, 0); // one more pass: the wizard's panel gets the workspace's own "connected"
    assert.deepEqual(calls, ['close', 'plan']);
    assert.equal(db.getUserKv(u.id, '_mam_claude_login').logged_in, true); // what the page's own poll would have recorded: the gates refuse the sign-in terminal from here on
    assert.equal(db.getUserKv(u.id, '_mam_login_closed'), true);
    const R = await import('../../server/lib/ready.js');
    assert.equal(R.setupRoute('claw/start', { project: 'claude-login', host: 'sandbox' }, db.get('SELECT * FROM users WHERE id = :i', { i: u.id })), false);
    const r = await W.sweep({ tasks: fresh(), probe: busy, now: NOW, idleMin: 30, setup: setup(true, calls) });
    assert.deepEqual(r, [{ uid: u.id, id: cname(u.id), idleS: 60, action: 'stopped', reason: 'setup' }]);
    assert.equal(stops().length, 1);
    assert.deepEqual(calls, ['close', 'plan', 'plan', 'close']);
    assert.equal(db.getUserKv(u.id, '_mam_sandbox_hibernated', null), null);
    assert.equal(db.getUserKv(u.id, '_mam_sandbox_session', null), null);
    // set up (two-step confirmed): the same workspace is left to the idle rule
    db.run("UPDATE users SET totp_secret = 'x', totp_confirmed_at = 5 WHERE id = :i", { i: u.id });
    fd.reset(); live(u.id);
    const kept = await W.sweep({ tasks: fresh(), probe: busy, now: NOW, idleMin: 30, setup: setup(true) });
    assert.equal(kept[0].action, 'kept'); assert.equal(stops().length, 0);
  } finally { noGate(); }
});

test('sweep: not set up and the Claude sign-in still to do: kept for LOGIN_LIFE_S after the workspace or its sign-in terminal started (the wizard\'s Connect Claude), then stopped', async () => {
  memberLogin();
  try {
    live(u.id);
    const at = (startedAt) => [{ uid: u.id, id: cname(u.id), startedAt }];
    let r = await W.sweep({ tasks: at(NOW - W.LOGIN_LIFE_S + 1), probe: busy, now: NOW, idleMin: 30, setup: setup(false) });
    assert.equal(r[0].action, 'kept'); assert.equal(stops().length, 0);
    assert.equal(db.getUserKv(u.id, '_mam_claude_login').logged_in, false);
    db.setUserKv(u.id, '_mam_login_started', NOW - 60); // an old workspace, the sign-in terminal opened a minute ago
    r = await W.sweep({ tasks: at(NOW - 5 * 3600), probe: busy, now: NOW, idleMin: 30, setup: setup(null) }); // the workspace does not answer: what was known stands
    assert.equal(r[0].action, 'kept'); assert.equal(stops().length, 0);
    db.setUserKv(u.id, '_mam_login_started', NOW - W.LOGIN_LIFE_S);
    r = await W.sweep({ tasks: at(NOW - 5 * 3600), probe: busy, now: NOW, idleMin: 30, setup: setup(false) });
    assert.deepEqual([r[0].action, r[0].reason], ['stopped', 'setup']); assert.equal(stops().length, 1);
  } finally { noGate(); }
});

test('sweep: a member whose subscription ended (a module\'s gate) loses the running workspace; one who only has to reconnect Claude (plan gate on, login expired) keeps it and gets no stop', async () => {
  const { withModules, load } = await import('../helpers.js');
  const undo = await withModules('none');
  process.env.MAM_CHAT_AUTH = 'member';
  try {
    const M = await load('lib/modules.js');
    let lapsed = true;
    M.hooks.on('notReady', (m) => (lapsed && m.id === u.id ? { code: 'bp_billing_required', message: 'x' } : undefined));
    db.setUserKv(u.id, '_mam_claude_login', { logged_in: true, at: 'x' });
    live(u.id);
    let r = await W.sweep({ tasks: fresh(), probe: busy, now: NOW, idleMin: 30, setup: setup(true) });
    assert.deepEqual([r[0].action, r[0].reason], ['stopped', 'setup']); assert.equal(stops().length, 1);
    lapsed = false; process.env.MAM_CLAUDE_PLANS = 'max'; fd.reset(); live(u.id);
    db.setUserKv(u.id, '_mam_claude_login', { logged_in: false, at: 'x' }); // the page noticed the expired login: bp_claude_plan, not gated
    const calls = [];
    r = await W.sweep({ tasks: [{ uid: u.id, id: cname(u.id), startedAt: NOW - 5 * 3600 }], probe: busy, now: NOW, idleMin: 30, setup: setup(false, calls) });
    assert.equal(r[0].action, 'kept'); assert.equal(stops().length, 0); assert.deepEqual(calls, []);
  } finally { undo(); noGate(); }
});
