// schedule.js: job CRUD + validation + tier limits, and the scheduler tick with an injected clock / runtime / exec channel.
import { addUser, freshDb } from '../helpers.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
await freshDb();
const db = await import('../../server/lib/db.js');
const S = await import('../../server/lib/schedule.js');
const { upsertEntry, deleteEntry } = await import('../../server/lib/registry.js');
const { setTier } = await import('../../server/lib/tiers.js');

let u, other;
beforeEach(async () => {
  await freshDb();
  u = await addUser(); other = await addUser();
  upsertEntry(u.id, 'work/app', {}); upsertEntry(u.id, 'work', {}); upsertEntry(other.id, 'work/app', {});
  setTier(u.id, 'high'); setTier(other.id, 'high');
});
const code = (fn) => { try { fn(); } catch (e) { return e.code; } return null; };
const add = (o = {}) => S.addJob(u.id, { project: 'work/app', name: 'nightly', cron: '0 9 * * *', command: 'echo hi', ...o });
const row = (id) => db.get('SELECT * FROM jobs WHERE id = :id', { id });

/* ---- CRUD + validation ---- */
test('addJob: defaults (member tz, timeout, next_at in the future), shape, uniqueness per project', () => {
  db.setUserKv(u.id, 'tz', 'America/New_York');
  const j = add();
  assert.equal(j.tz, 'America/New_York');
  assert.equal(j.timeout_min, 60);
  assert.equal(j.enabled, true);
  assert.ok(j.next_at > Date.now() / 1000);
  assert.equal(j.words, 'daily at 09:00');
  assert.equal(code(() => add()), 'bp_job_exists');
  assert.ok(add({ name: 'other' }));
  assert.ok(add({ project: 'work', name: 'nightly' })); // same name in another project is fine
  assert.equal(S.listJobs(u.id, { project: 'work/app' }).length, 2);
  assert.equal(S.listJobs(u.id).length, 3);
});

test('addJob: cwd resolves to the registered project containing it; unknown or unregistered projects are refused', () => {
  assert.equal(S.addJob(u.id, { cwd: 'work/app/src/deep', name: 'a', cron: '@daily', command: 'x' }).project, 'work/app');
  assert.equal(code(() => S.addJob(u.id, { cwd: 'nope/x', name: 'a2', cron: '@daily', command: 'x' })), 'bp_job_project');
  assert.equal(code(() => S.addJob(u.id, { project: '../etc', name: 'a3', cron: '@daily', command: 'x' })), 'bp_job_project');
  assert.equal(code(() => S.addJob(u.id, { name: 'a4', cron: '@daily', command: 'x' })), 'bp_job_project');
});

test('addJob: name, cron, tz, command, timeout, todo validation', () => {
  for (const name of ['', '-x', 'a b', 'x'.repeat(41), '.hidden', 'a/b']) assert.equal(code(() => add({ name })), 'bp_job_name', name);
  assert.equal(code(() => add({ name: 'c1', cron: 'nonsense' })), 'bp_job_cron');
  assert.equal(code(() => add({ name: 'c2', cron: '0 0 31 2 *' })), 'bp_job_cron');
  assert.equal(code(() => add({ name: 'c3', tz: 'Mars/Base' })), 'bp_job_tz');
  for (const command of ['', '  ', 'a\nb', 'x'.repeat(2001), 5, undefined]) assert.equal(code(() => add({ name: 'm', command })), 'bp_job_command');
  assert.equal(code(() => add({ name: 't1', timeout_min: 0 })), 'bp_job_timeout');
  assert.equal(code(() => add({ name: 't2', timeout_min: 1.5 })), 'bp_job_timeout');
  assert.equal(code(() => add({ name: 't3', timeout_min: 5000 })), 'bp_job_timeout');
  assert.equal(code(() => add({ project: undefined, name: 't4', todo: 99999, command: undefined, prompt: 'x' })), 'bp_job_todo');
});

test('tier limits: job count, minimum interval, run length', () => {
  setTier(u.id, 'low'); // 2 jobs, 60 min apart, 10 min runs
  assert.equal(code(() => add({ name: 'fast', cron: '*/30 * * * *' })), 'bp_job_interval');
  assert.ok(add({ name: 'hourly', cron: '@hourly' }));
  assert.equal(code(() => add({ name: 'long', timeout_min: 11 })), 'bp_job_timeout');
  assert.equal(add({ name: 'dflt' }).timeout_min, 10); // the default never exceeds the plan's cap
  assert.equal(code(() => add({ name: 'third' })), 'bp_job_limit');
  setTier(u.id, 'unlimited');
  assert.ok(add({ name: 'third', cron: '*/5 * * * *', timeout_min: 600 }));
  assert.equal(add({ name: 'fourth' }).timeout_min, 60);
});

test('updateJob: edit, enable resets the streak and recomputes next_at, a bad cron is refused, the plan interval applies', () => {
  const j = add();
  db.run("UPDATE jobs SET enabled = 0, fail_streak = 5, last_note = 'disabled after', next_at = 5 WHERE id = :id", { id: j.id });
  const on = S.updateJob(u.id, j.id, { enabled: true });
  assert.equal(on.enabled, true);
  assert.equal(on.last_note, '');
  assert.ok(on.next_at > 1000);
  assert.equal(row(j.id).fail_streak, 0);
  assert.equal(S.updateJob(u.id, j.id, { cron: '30 6 * * 1-5' }).words, 'weekdays at 06:30');
  assert.equal(code(() => S.updateJob(u.id, j.id, { cron: 'x' })), 'bp_job_cron');
  assert.equal(S.updateJob(u.id, j.id, { command: 'ls', timeout_min: 5 }).command, 'ls');
  setTier(u.id, 'low');
  assert.equal(code(() => S.updateJob(u.id, j.id, { cron: '*/5 * * * *' })), 'bp_job_interval');
  assert.equal(S.updateJob(u.id, j.id, { enabled: false }).enabled, false);
});

test('tenancy: another member cannot see, edit, remove or run a job; ids are scoped to the owner', async () => {
  const j = add();
  assert.equal(S.getJob(other.id, j.id), null);
  assert.equal(S.listJobs(other.id).length, 0);
  assert.equal(code(() => S.updateJob(other.id, j.id, { enabled: false })), 'bp_job_missing');
  assert.equal(code(() => S.removeJob(other.id, j.id)), 'bp_job_missing');
  await assert.rejects(S.runNow(other.id, j.id, { configured: () => true }), (e) => e.code === 'bp_job_missing');
  assert.equal(S.getJob(u.id, j.id).name, 'nightly');
});

test('jobs go with their project and their member', () => {
  add(); add({ name: 'b', project: 'work' });
  assert.equal(deleteEntry(u.id, 'work/app'), true);
  assert.deepEqual(S.listJobs(u.id).map((x) => x.name), ['b']);
  db.run('DELETE FROM users WHERE id = :id', { id: u.id });
  assert.equal(db.get('SELECT COUNT(*) AS n FROM jobs').n, 0);
});

/* ---- the scheduler ---- */
const T0 = 1_800_000_000; // a fixed "now" in seconds
function rig(o = {}) {
  const calls = [];
  const c = {
    ops: o.ops || ((op, args, uid) => { calls.push({ op, args, uid }); return op === 'job_start' ? { ok: true, started: Math.floor(c.nowMs / 1000) } : { ok: true, states: {} }; }),
  };
  c.nowMs = (o.now ?? T0) * 1000;
  c.calls = calls; c.ensured = []; c.settled = []; c.slept = 0;
  c.deps = {
    now: () => c.nowMs, configured: () => true, tools: o.tools || (() => ['schedule']),
    describe: async () => o.describe ?? { status: 'RUNNING' },
    ensure: async (uid) => { if (o.ensureFails) throw Object.assign(new Error('docker said no'), { code: 'mam_docker_start' }); c.ensured.push(uid); },
    ops: (op, args, uid) => Promise.resolve(c.ops_(op, args, uid)),
    startFailure: (e) => new Error('Could not start your sandbox: ' + e.message),
    settle: async (uid) => { c.settled.push(uid); }, sleep: async () => { c.slept++; }, maxStarts: o.maxStarts ?? 2, log: () => {},
  };
  c.ops_ = c.ops;
  return c;
}
const due = (id, at, extra = '') => db.run(`UPDATE jobs SET next_at = :at ${extra} WHERE id = :id`, { id, at });
const startsOf = (c) => c.calls.filter((x) => x.op === 'job_start');

test('tick: a due job starts (ensure + job_start with the right args), next_at moves forward FIRST, running is recorded', async () => {
  const j = add({ cron: '*/5 * * * *', command: 'echo go', timeout_min: 7 });
  due(j.id, T0 - 30);
  const c = rig();
  let seen = null;
  c.ops_ = (op, args) => { if (op === 'job_start') seen = row(j.id).next_at; return { ok: true, started: T0 }; }; // next_at was already advanced when the start ran
  const r = await S.tick(c.deps);
  assert.deepEqual(r.map((x) => x.action), ['started']);
  assert.ok(seen > T0 && seen <= T0 + 300, `next_at ${seen}`);
  assert.deepEqual(c.ensured, [u.id]);
  const s = row(j.id);
  assert.equal(s.running_at, T0);
  assert.equal(s.next_at, seen);
});

test('tick: job_start args carry id, name, project, command, timeout', async () => {
  const j = add({ command: 'echo go', timeout_min: 7 });
  due(j.id, T0 - 5);
  const c = rig();
  await S.tick(c.deps);
  assert.deepEqual(startsOf(c)[0].args, { id: j.id, name: 'nightly', project: 'work/app', kind: 'command', command: 'echo go', prompt: '', timeout_min: 7 });
  assert.equal(startsOf(c)[0].uid, u.id);
});

test('tick: not due, disabled jobs and a disabled tool start nothing (and the disabled tool leaves next_at alone)', async () => {
  const a = add({ name: 'later' }); due(a.id, T0 + 100);
  const b = add({ name: 'off' }); due(b.id, T0 - 5, ', enabled = 0');
  const c1 = add({ name: 'noTool' }); due(c1.id, T0 - 5);
  const c = rig({ tools: () => [] });
  assert.deepEqual(await S.tick(c.deps), []);
  assert.equal(startsOf(c).length, 0);
  assert.equal(row(c1.id).next_at, T0 - 5);
  // the tool comes back after a long outage: what piled up is dropped, not run
  const c2 = rig({ now: T0 + 7200 });
  const r = await S.tick(c2.deps);
  assert.equal(startsOf(c2).length, 0);
  assert.deepEqual(r.map((x) => x.action), ['dropped', 'dropped']); // the piled-up fires of both jobs
  assert.ok(row(c1.id).next_at > T0 + 7200);
});

test('tick: catch-up runs ONE late fire under 10 minutes; older is dropped; next_at is always in the future (no backlog)', async () => {
  const a = add({ name: 'late', cron: '*/5 * * * *' }); due(a.id, T0 - 599);
  const b = add({ name: 'old', cron: '*/5 * * * *' }); due(b.id, T0 - 601);
  const c = rig();
  const r = await S.tick(c.deps);
  assert.deepEqual(r.map((x) => `${x.id === a.id ? 'a' : 'b'}:${x.action}`).sort(), ['a:started', 'b:dropped']);
  assert.equal(startsOf(c).length, 1);
  for (const j of [a, b]) assert.ok(row(j.id).next_at > T0, 'future');
  // the second tick finds nothing due
  db.run('UPDATE jobs SET running_at = 0');
  const c2 = rig();
  assert.deepEqual(await S.tick(c2.deps), []);
});

test('tick: overlap is skipped (and next_at still moves); a run still going is not started twice', async () => {
  const j = add({ cron: '*/5 * * * *' });
  db.run('UPDATE jobs SET next_at = :a, running_at = :r WHERE id = :id', { a: T0 - 5, r: T0 - 100, id: j.id });
  const c = rig();
  c.ops_ = (op) => (op === 'job_state' ? { ok: true, states: { [j.id]: { running: true, started: T0 - 100 } } } : { ok: true, started: T0 });
  const r = await S.tick(c.deps);
  assert.deepEqual(r.map((x) => x.action), ['skipped']);
  assert.equal(startsOf(c).length, 0);
  assert.equal(row(j.id).last_status, 'skipped');
  assert.ok(row(j.id).next_at > T0);
  assert.equal(row(j.id).running_at, T0 - 100);
});

test('tick: at most maxStarts per tick across members, oldest due first; the rest stay due', async () => {
  const ids = [];
  for (let i = 0; i < 4; i++) { const j = S.addJob(i % 2 ? other.id : u.id, { project: 'work/app', name: `j${i}`, cron: '@hourly', command: 'x' }); ids.push(j.id); due(j.id, T0 - 100 + i); }
  const c = rig({ maxStarts: 2 });
  await S.tick(c.deps);
  assert.deepEqual(startsOf(c).map((x) => x.args.id), [ids[0], ids[1]]);
  assert.equal(row(ids[2]).next_at, T0 - 98); // untouched: due again
  const c2 = rig({ maxStarts: 2 });
  await S.tick(c2.deps);
  assert.deepEqual(startsOf(c2).map((x) => x.args.id), [ids[2], ids[3]]);
});

test('tick: a sandbox that cannot start records an error and the job stays enabled; five in a row disable it', async () => {
  const j = add({ cron: '*/5 * * * *' });
  for (let i = 1; i <= 4; i++) {
    due(j.id, T0 - 5);
    const c = rig({ ensureFails: true });
    const r = await S.tick(c.deps);
    assert.equal(r[0].action, 'error');
    const s = row(j.id);
    assert.equal(s.last_status, 'error');
    assert.match(s.last_note, /docker said no/);
    assert.equal(s.enabled, 1);
    assert.equal(s.fail_streak, i);
    assert.deepEqual(c.settled, [u.id]); // a failed start stops a scheduler-only wake at once
  }
  due(j.id, T0 - 5);
  await S.tick(rig({ ensureFails: true }).deps);
  const s = row(j.id);
  assert.equal(s.enabled, 0);
  assert.match(s.last_note, /disabled after 5 failures in a row/);
  // a later success (after the member re-enables) starts the streak over
  S.updateJob(u.id, j.id, { enabled: true });
  assert.equal(row(j.id).fail_streak, 0);
});

test('tick: an ok or failing exit breaks the error streak; timeout counts toward it', async () => {
  const j = add({ cron: '*/5 * * * *', timeout_min: 3 });
  db.run('UPDATE jobs SET running_at = :r, fail_streak = 3 WHERE id = :id', { r: T0 - 50, id: j.id });
  const c = rig();
  c.ops_ = () => ({ ok: true, states: { [j.id]: { running: false, started: T0 - 50, ended: T0 - 10, exit: 124 } } });
  await S.tick(c.deps);
  let s = row(j.id);
  assert.equal(s.last_status, 'timeout'); assert.equal(s.last_exit, 124); assert.equal(s.last_ms, 40000); assert.equal(s.fail_streak, 4); assert.equal(s.running_at, 0);
  assert.match(s.last_note, /timed out after 3 minutes/);
  db.run('UPDATE jobs SET running_at = :r WHERE id = :id', { r: T0 - 50, id: j.id });
  c.ops_ = () => ({ ok: true, states: { [j.id]: { running: false, started: T0 - 50, ended: T0 - 10, exit: 2 } } });
  await S.tick(c.deps);
  s = row(j.id);
  assert.equal(s.last_status, 'fail'); assert.equal(s.fail_streak, 0);
  db.run('UPDATE jobs SET running_at = :r WHERE id = :id', { r: T0 - 50, id: j.id });
  c.ops_ = () => ({ ok: true, states: { [j.id]: { running: false, started: T0 - 50, ended: T0 - 10, exit: 0 } } });
  await S.tick(c.deps);
  assert.equal(row(j.id).last_status, 'ok');
});

test('tick: finishing the last job of a member settles that sandbox (sweep.sweepOne); one still running does not', async () => {
  const a = add({ name: 'a', cron: '@hourly' }), b = add({ name: 'b', cron: '@hourly' });
  db.run('UPDATE jobs SET running_at = :r WHERE id IN (:a, :b)', { r: T0 - 50, a: a.id, b: b.id });
  const c = rig();
  c.ops_ = () => ({ ok: true, states: { [a.id]: { running: false, started: T0 - 50, ended: T0 - 5, exit: 0 }, [b.id]: { running: true, started: T0 - 50 } } });
  await S.tick(c.deps);
  assert.deepEqual(c.settled, []);
  c.ops_ = () => ({ ok: true, states: { [b.id]: { running: false, started: T0 - 50, ended: T0 - 1, exit: 0 } } });
  await S.tick(c.deps);
  assert.deepEqual(c.settled, [u.id]);
});

test('tick: a sandbox that stopped under a running job, a lost run and an overdue silent one all end as error', async () => {
  const a = add({ name: 'a', cron: '@hourly' }), b = add({ name: 'b', cron: '@hourly', timeout_min: 1 });
  db.run('UPDATE jobs SET running_at = :r WHERE id IN (:a, :b)', { r: T0 - 50, a: a.id, b: b.id });
  const c = rig();
  c.ops_ = () => { throw Object.assign(new Error('x'), { code: 'mam_exec_not_running' }); };
  await S.tick(c.deps);
  assert.match(row(a.id).last_note, /sandbox stopped/);
  assert.equal(row(a.id).last_status, 'error');
  db.run('UPDATE jobs SET running_at = :r WHERE id = :id', { r: T0 - 50, id: a.id });
  c.ops_ = () => ({ ok: true, states: { [a.id]: { running: false, lost: true, started: T0 - 50 } } });
  await S.tick(c.deps);
  assert.match(row(a.id).last_note, /vanished/);
  // a transient exec failure leaves the run alone until it is overdue (timeout + 5 min)
  db.run('UPDATE jobs SET running_at = :r WHERE id = :id', { r: T0 - 50, id: b.id });
  c.ops_ = () => { throw Object.assign(new Error('x'), { code: 'mam_exec_failed' }); };
  await S.tick(c.deps);
  assert.equal(row(b.id).running_at, T0 - 50);
  c.nowMs = (T0 + 400) * 1000;
  await S.tick(c.deps);
  assert.equal(row(b.id).running_at, 0);
  assert.match(row(b.id).last_note, /did not answer/);
});

test('tick: an old sandbox without the job ops (ops null) is an error with a plain reason, not a crash', async () => {
  const j = add({ cron: '*/5 * * * *' }); due(j.id, T0 - 5);
  const c = rig();
  c.ops_ = () => null;
  const r = await S.tick(c.deps);
  assert.equal(r[0].action, 'error');
  assert.match(row(j.id).last_note, /being updated/);
});

test('tick: a freshly woken sandbox is waited for (agent not up yet), and the wake is recorded for the sweep', async () => {
  const j = add({ cron: '*/5 * * * *' }); due(j.id, T0 - 5);
  const c = rig({ describe: { status: 'STOPPED' } });
  let n = 0;
  c.ops_ = (op) => { if (op === 'job_start' && n++ < 2) throw Object.assign(new Error('x'), { code: 'mam_exec_failed' }); return { ok: true, started: T0 }; };
  const r = await S.tick(c.deps);
  assert.equal(r[0].action, 'started');
  assert.equal(c.slept, 2);
  assert.equal(db.getUserKv(u.id, '_mam_job_wake').at, T0);
  // an already-running sandbox is not "woken by the scheduler"
  db.delUserKv(u.id, '_mam_job_wake'); due(j.id, T0 - 5, ', running_at = 0');
  const c2 = rig();
  await S.tick(c2.deps);
  assert.equal(db.getUserKv(u.id, '_mam_job_wake', null), null);
});

test('tick: no runtime = nothing happens; runNow starts once without touching next_at and refuses a running job', async () => {
  const j = add();
  assert.equal(await S.tick({ ...rig().deps, configured: () => false }), null);
  const before = row(j.id).next_at;
  const c = rig();
  const r = await S.runNow(u.id, j.id, c.deps);
  assert.equal(r.job.running, true);
  assert.equal(row(j.id).next_at, before);
  assert.equal(startsOf(c).length, 1);
  await assert.rejects(S.runNow(u.id, j.id, c.deps), (e) => e.code === 'bp_job_running');
  db.run('UPDATE jobs SET running_at = 0 WHERE id = :id', { id: j.id });
  await assert.rejects(S.runNow(u.id, j.id, rig({ ensureFails: true }).deps), (e) => e.code === 'bp_job_start');
  await assert.rejects(S.runNow(u.id, j.id, { ...rig().deps, configured: () => false }), (e) => e.code === 'bp_job_runtime');
});

test('statusOfExit', () => {
  assert.deepEqual([0, 1, 124, 137, 2].map(S.statusOfExit), ['ok', 'fail', 'timeout', 'timeout', 'fail']);
});

test('the tool: on by tier for everyone, off through the kill switch', async () => {
  assert.equal(S.toolOn(u.id), true);
  process.env.MAM_TOOLS_DISABLED = 'schedule';
  assert.equal(S.toolOn(u.id), false);
  delete process.env.MAM_TOOLS_DISABLED;
});

/* ---- kinds and targets (migration 012; docs/design/schedule.md "Scheduled prompts and todo tasks") ---- */
const mkTodo = (uid = u.id, extra = '') => db.run(`INSERT INTO posts (user_id, type, status, title, content, created_at, updated_at) VALUES (:u, 'todo', 'publish', 'Water the plants', '', 1, 1)`, { u: uid }).id;
const addT = (todo, o = {}) => S.addJob(u.id, { todo, name: 'weekly', cron: '0 9 * * 1', prompt: 'Check the soil.\nAdd a note.', ...o });

test('kinds: a prompt job stores the prompt (multi-line, trimmed) and no command; a command job the reverse; shape carries kind, target, prompt', () => {
  const p = add({ name: 'ask', command: undefined, prompt: '  Summarize the week.\nBe brief.  ' });
  assert.deepEqual([p.kind, p.target, p.command, p.prompt, p.todo], ['prompt', 'project', '', 'Summarize the week.\nBe brief.', null]);
  const c = add({ name: 'cmd' });
  assert.deepEqual([c.kind, c.target, c.command, c.prompt], ['command', 'project', 'echo hi', '']);
  assert.equal(add({ name: 'explicit', kind: 'prompt', command: undefined, prompt: 'x' }).kind, 'prompt');
});

test('kinds: validation (kind, prompt length, NUL, mixing)', () => {
  const noCmd = { command: undefined };
  assert.equal(code(() => add({ name: 'k1', kind: 'shell' })), 'bp_job_kind');
  assert.equal(code(() => add({ name: 'k2', kind: 'prompt' })), 'bp_job_kind'); // command given with kind prompt
  assert.equal(code(() => add({ name: 'k3', prompt: 'x' })), 'bp_job_kind'); // both given, no kind: a command job with a stray prompt
  for (const prompt of ['', '   ', 'x'.repeat(4001), 'a\0b', 5]) assert.equal(code(() => add({ name: 'p', ...noCmd, kind: 'prompt', prompt })), 'bp_job_prompt', String(prompt).slice(0, 8));
  assert.ok(add({ name: 'maxp', ...noCmd, prompt: 'x'.repeat(4000) }));
});

test('targets: a todo job needs the member\'s own OPEN todo, is always a prompt, and never names a project too', () => {
  const t = mkTodo(), theirs = mkTodo(other.id);
  const j = addT(t);
  assert.deepEqual([j.kind, j.target, j.todo, j.project, j.title], ['prompt', 'todo', t, '', 'Water the plants']);
  assert.equal(code(() => addT(theirs, { name: 'x1' })), 'bp_job_todo');
  assert.equal(code(() => addT(999999, { name: 'x2' })), 'bp_job_todo');
  assert.equal(code(() => addT(t, { name: 'x3', project: 'work/app' })), 'bp_job_target');
  assert.equal(code(() => S.addJob(u.id, { todo: t, name: 'x4', cron: '@daily', command: 'echo' })), 'bp_job_kind');
  assert.equal(code(() => addT(t)), 'bp_job_exists'); // unique per todo
  assert.ok(addT(mkTodo(), { name: 'weekly' })); // the same name on another todo is fine
  assert.ok(add({ name: 'weekly' })); // ... and on a project
  db.run("UPDATE posts SET status = 'bp_archived' WHERE id = :id", { id: t });
  assert.equal(code(() => addT(t, { name: 'closed' })), 'bp_job_todo_closed');
  const d = mkTodo(); db.run("INSERT INTO post_kv (post_id, key, value) VALUES (:id, '_todo_done', '1')", { id: d });
  assert.equal(code(() => addT(d, { name: 'done' })), 'bp_job_todo_closed');
});

test('listJobs: filtered by project or todo, unfiltered = project jobs first then todo jobs by title; counts toward the plan limit', () => {
  const t = mkTodo(), t2 = mkTodo();
  add({ name: 'a' }); addT(t); addT(t2, { name: 'other' });
  assert.deepEqual(S.listJobs(u.id, { project: 'work/app' }).map((x) => x.name), ['a']);
  assert.deepEqual(S.listJobs(u.id, { todo: t }).map((x) => x.name), ['weekly']);
  assert.deepEqual(S.listJobs(u.id).map((x) => x.target), ['project', 'todo', 'todo']);
  assert.deepEqual(S.listJobs(other.id, { todo: t }), []);
  setTier(u.id, 'low'); // 2 jobs
  assert.equal(code(() => addT(mkTodo(), { name: 'third', cron: '@daily' })), 'bp_job_limit');
});

test('updateJob: prompt only on a prompt job, command only on a command job; enabling a job of a closed todo is refused', () => {
  const t = mkTodo(), j = addT(t), c = add();
  assert.equal(S.updateJob(u.id, j.id, { prompt: 'New text' }).prompt, 'New text');
  assert.equal(code(() => S.updateJob(u.id, j.id, { command: 'ls' })), 'bp_job_kind');
  assert.equal(code(() => S.updateJob(u.id, c.id, { prompt: 'x' })), 'bp_job_kind');
  assert.equal(code(() => S.updateJob(u.id, j.id, { prompt: '' })), 'bp_job_prompt');
  S.updateJob(u.id, j.id, { enabled: false });
  db.run("UPDATE posts SET status = 'bp_archived' WHERE id = :id", { id: t });
  assert.equal(code(() => S.updateJob(u.id, j.id, { enabled: true })), 'bp_job_todo_closed');
});

test('todo lifecycle: archived/done and trash turn the jobs off (marked), reopening turns those back on, a forced delete cascades (jobs.todo FK)', async () => {
  const P = await import('../../server/lib/posts.js');
  const mk = () => P.createPost(u.id, 'todo', { title: 'T', status: 'publish' });
  const a = mk(), b = mk(), c = mk();
  const ja = addT(a.id), jb = addT(b.id), jc = addT(c.id);
  P.updatePost(u.id, a, { status: 'bp_archived' });
  const r = S.getJob(u.id, ja.id);
  assert.deepEqual([r.enabled, r.last_note], [false, 'the task is closed']);
  P.deletePost(u.id, b, false); // trash: off, kept (the Undo of the delete brings it back), deleted only with the task
  assert.deepEqual([S.getJob(u.id, jb.id).enabled, S.getJob(u.id, jb.id).last_note], [false, 'the task is in the trash']);
  P.deletePost(u.id, c, true); // force
  assert.equal(S.getJob(u.id, jc.id), null);
  P.updatePost(u.id, P.requirePost(u.id, a.id), { status: 'publish' }); // reopened: the jobs its closing turned off are on again
  assert.equal(S.getJob(u.id, ja.id).enabled, true);
  P.updatePost(u.id, P.requirePost(u.id, b.id), { status: 'publish' });
  assert.equal(S.getJob(u.id, jb.id).enabled, true);
});

test('migration 012 applied over a populated 011 table: rows keep their ids and become project/command jobs (the todo label is dropped)', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { readFileSync } = await import('node:fs');
  const m = (f) => readFileSync(new URL(`../../server/db/migrations/${f}`, import.meta.url), 'utf8');
  const d = new DatabaseSync(':memory:');
  d.exec('PRAGMA foreign_keys = ON; CREATE TABLE users (id INTEGER PRIMARY KEY); CREATE TABLE posts (id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1); INSERT INTO posts VALUES (7);');
  d.exec(m('011_jobs.sql'));
  d.exec("INSERT INTO jobs (id, uid, project, todo, name, cron, command, created_at, updated_at, last_status, fail_streak) VALUES (5, 1, 'a/b', 7, 'n', '@daily', 'echo x', 1, 2, 'ok', 3)");
  d.exec(m('012_job_targets.sql'));
  const r = d.prepare('SELECT * FROM jobs').all();
  assert.equal(r.length, 1);
  assert.deepEqual([r[0].id, r[0].project, r[0].todo, r[0].kind, r[0].command, r[0].prompt, r[0].last_status, r[0].fail_streak], [5, 'a/b', null, 'command', 'echo x', '', 'ok', 3]);
  d.close();
});

test('migration 012: the table refuses both targets, no target and a todo command', async () => {
  const t = mkTodo();
  const base = { uid: u.id };
  assert.throws(() => db.run("INSERT INTO jobs (uid, project, todo, name, cron, created_at, updated_at) VALUES (:uid, 'work/app', :t, 'n', '@daily', 1, 1)", { ...base, t }), /CHECK/);
  assert.throws(() => db.run("INSERT INTO jobs (uid, project, todo, name, cron, created_at, updated_at) VALUES (:uid, '', NULL, 'n', '@daily', 1, 1)", base), /CHECK/);
  assert.throws(() => db.run("INSERT INTO jobs (uid, project, todo, kind, name, cron, created_at, updated_at) VALUES (:uid, '', :t, 'command', 'n', '@daily', 1, 1)", { ...base, t }), /CHECK/);
});

/* ---- the todo run: the chat layer is injected (never a real turn) ---- */
const todoRig = (turn) => { const c = rig(); c.deps.todoTurn = turn; return c; };
const flush = async () => { await S.settled(); };

test('tick: a due todo job asks ONE turn (the prompt, the todo, the job\'s timeout), records ok, and touches no sandbox op', async () => {
  const t = mkTodo(), j = addT(t, { cron: '*/5 * * * *', timeout_min: 7 });
  due(j.id, T0 - 5);
  const asked = [];
  const c = todoRig(async (job) => { asked.push([job.uid, job.todo, job.name, job.prompt, job.timeout_min, row(j.id).running_at]); return { status: 'ok', note: '' }; });
  const r = await S.tick(c.deps);
  assert.deepEqual(r.map((x) => x.action), ['started']);
  await flush();
  assert.deepEqual(asked, [[u.id, t, 'weekly', 'Check the soil.\nAdd a note.', 7, T0]]); // running_at was set before the turn
  const s = row(j.id);
  assert.deepEqual([s.last_status, s.running_at, s.fail_streak], ['ok', 0, 0]);
  assert.ok(s.next_at > T0);
  assert.equal(c.calls.length, 0); assert.deepEqual(c.ensured, []);
});

test('tick: the todo run outcome maps to the job result (ok / fail with the reason / timeout / skipped / error), and a skipped run keeps the streak', async () => {
  const t = mkTodo();
  for (const [res, status, note] of [[{ status: 'fail', note: 'sign in to Claude again (Not logged in)' }, 'fail', 'sign in to Claude again (Not logged in)'], [{ status: 'timeout', note: 'no reply within 7 minutes' }, 'timeout', 'no reply within 7 minutes'],
    [{ status: 'skipped', note: "the task's chat was busy with another turn" }, 'skipped', "the task's chat was busy with another turn"], [{ status: 'error', note: 'workspace down' }, 'error', 'workspace down']]) {
    const j = addT(t, { name: 'n' + status }); due(j.id, T0 - 5);
    db.run('UPDATE jobs SET fail_streak = 2 WHERE id = :id', { id: j.id });
    await S.tick(todoRig(async () => res).deps); await flush();
    const s = row(j.id);
    assert.deepEqual([s.last_status, s.last_note, s.running_at], [status, note, 0]);
    assert.equal(s.fail_streak, status === 'fail' ? 0 : status === 'skipped' ? 2 : 3, status);
  }
  const x = addT(t, { name: 'boom' }); due(x.id, T0 - 5);
  await S.tick(todoRig(async () => { throw new Error('kaput'); }).deps); await flush();
  assert.deepEqual([row(x.id).last_status, row(x.id).last_note], ['error', 'kaput']);
});

test('tick: a todo run still going is skipped, not doubled; a run the app lost (restart) is closed as error', async () => {
  const t = mkTodo(), j = addT(t); due(j.id, T0 - 5);
  let release;
  const gate = new Promise((r) => { release = r; });
  const c = todoRig(() => gate.then(() => ({ status: 'ok', note: '' })));
  await S.tick(c.deps);
  assert.equal(row(j.id).running_at, T0);
  due(j.id, T0 + 20); c.nowMs = (T0 + 30) * 1000;
  assert.deepEqual((await S.tick(c.deps)).map((x) => x.action), ['skipped']);
  release(); await flush();
  assert.equal(row(j.id).last_status, 'ok');
  const k = addT(t, { name: 'lost' }); db.run('UPDATE jobs SET running_at = :n WHERE id = :id', { n: T0 - 100, id: k.id }); // marked running, no turn in this process
  await S.tick(rig().deps);
  assert.deepEqual([row(k.id).last_status, row(k.id).running_at], ['error', 0]);
});

test('runNow: a todo job starts one turn without touching next_at; the todo closing mid-run deletes the row and the result is dropped', async () => {
  const t = mkTodo(), j = addT(t);
  const before = row(j.id).next_at;
  let n = 0;
  const c = todoRig(async () => { n++; return { status: 'ok', note: '' }; });
  const r = await S.runNow(u.id, j.id, c.deps);
  assert.equal(r.ok, true);
  await flush();
  assert.deepEqual([n, row(j.id).last_status, row(j.id).next_at], [1, 'ok', before]);
  const gone = addT(t, { name: 'gone' });
  const c2 = todoRig(async () => { db.run('DELETE FROM jobs WHERE id = :id', { id: gone.id }); return { status: 'ok', note: '' }; });
  await S.runNow(u.id, gone.id, c2.deps); await flush();
  assert.equal(row(gone.id), undefined);
});

test('tick: a prompt PROJECT job goes through job_start with kind and prompt', async () => {
  const j = add({ name: 'ask', command: undefined, prompt: 'Look around.' }); due(j.id, T0 - 5);
  const c = rig();
  await S.tick(c.deps);
  assert.deepEqual(startsOf(c)[0].args, { id: j.id, name: 'ask', project: 'work/app', kind: 'prompt', command: '', prompt: 'Look around.', timeout_min: 60 });
});

test('tick + runNow: a member who is not set up (lib/ready.js) gets nothing started; the job says why and next_at moves on', async () => {
  process.env.MAM_TWOSTEP_REQUIRED = '1';
  try {
    const j = add({ cron: '*/5 * * * *' });
    due(j.id, T0 - 30);
    const c = rig();
    const r = await S.tick(c.deps);
    assert.deepEqual(r.map((x) => x.action), ['skipped']);
    assert.equal(startsOf(c).length, 0);
    const s = row(j.id);
    assert.equal(s.last_status, 'skipped');
    assert.match(s.last_note, /not set up \(bp_2fa_required\)/);
    assert.ok(s.next_at > T0);
    await assert.rejects(S.runNow(u.id, j.id, c.deps), (e) => e.statusCode === 422 && e.code === 'bp_2fa_required');
    db.run('UPDATE users SET totp_secret = :s, totp_confirmed_at = 5 WHERE id = :id', { s: 'x', id: u.id });
    due(j.id, T0 - 30);
    assert.deepEqual((await S.tick(c.deps)).map((x) => x.action), ['started']);
  } finally { process.env.MAM_TWOSTEP_REQUIRED = '0'; }
});

/* ---- run history (migration 025, job_runs): the calendar's past runs ---- */
const runs = (id) => db.all('SELECT job_id, uid, at, status, ms, note FROM job_runs WHERE job_id = :id ORDER BY id', { id }).map((r) => ({ ...r }));

test('job_runs: finishRun writes one row per finished run (start time, status, ms, note); a failed start is a run too; a polled run keeps its own start', async () => {
  const j = add({ cron: '*/5 * * * *', timeout_min: 3 });
  db.run('UPDATE jobs SET running_at = :r WHERE id = :id', { r: T0 - 50, id: j.id });
  const c = rig();
  c.ops_ = () => ({ ok: true, states: { [j.id]: { running: false, started: T0 - 50, ended: T0 - 10, exit: 124 } } });
  await S.tick(c.deps);
  assert.deepEqual(runs(j.id), [{ job_id: j.id, uid: u.id, at: T0 - 50, status: 'timeout', ms: 40000, note: 'timed out after 3 minutes' }]);
  S.finishRun(row(j.id), { status: 'error', note: 'x'.repeat(500), at: T0 }); // no run in flight: `at` is the end minus its length
  S.finishRun({ ...row(j.id), running_at: 0 }, { status: 'ok', ms: 4500, at: T0 });
  const r = runs(j.id);
  assert.deepEqual([r.length, r[1].status, r[1].at, r[1].note.length, r[2].status, r[2].at, r[2].ms], [3, 'error', T0, 300, 'ok', T0 - 5, 4500]);
});

test('job_runs: the tick prunes rows older than 90 days, at most once an hour; a removed job takes its rows', async () => {
  const j = add(), k = add({ name: 'other' });
  const put = (id, at) => db.run("INSERT INTO job_runs (job_id, uid, at, status, ms, note) VALUES (:id, :u, :at, 'ok', 1, '')", { id, u: u.id, at });
  const now = 1_900_000_000, day = 86400;
  put(j.id, now - 91 * day); put(j.id, now - 89 * day); put(k.id, now - 100 * day);
  const c = rig({ now });
  await S.tick(c.deps);
  assert.deepEqual(runs(j.id).map((r) => r.at), [now - 89 * day]);
  assert.equal(runs(k.id).length, 0);
  put(j.id, now - 95 * day);
  c.nowMs = (now + 600) * 1000; await S.tick(c.deps); // within the hour: left alone
  assert.equal(runs(j.id).length, 2);
  c.nowMs = (now + 3700) * 1000; await S.tick(c.deps);
  assert.equal(runs(j.id).length, 1);
  S.removeJob(u.id, j.id);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM job_runs WHERE job_id = :id', { id: j.id }).n, 0);
});

test('updateJob: a tz change recomputes next_at (the schedule is editable from the calendar)', () => {
  const j = add({ cron: '0 9 * * *', tz: 'UTC' });
  const n = S.updateJob(u.id, j.id, { cron: '30 6 * * *', tz: 'Asia/Tokyo' });
  assert.deepEqual([n.cron, n.tz, n.words], ['30 6 * * *', 'Asia/Tokyo', 'daily at 06:30']);
  assert.ok(n.next_at > Math.floor(Date.now() / 1000));
  assert.equal(code(() => S.updateJob(u.id, j.id, { tz: 'Mars/Base' })), 'bp_job_tz');
});
