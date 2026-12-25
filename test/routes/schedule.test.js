// Scheduled jobs over HTTP: the sandbox helper's bearer routes (/api/bp/v1/schedule/<uid>/...), the SPA's session routes, and
// sandbox/bin/mam-schedule end to end against a listening app.
import { FAKE_SECRET, addUser, client, fakeAgent, freshDb, makeApp, resetAgent, sessionFor } from '../helpers.js';
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeDocker } from '../docker-fake.js';
const db = await freshDb();
const fd = await startFakeDocker();
const RT = await import('../../server/lib/runtime/index.js');
const { scheduleCredential } = await import('../../server/lib/chatd.js');
const { upsertEntry } = await import('../../server/lib/registry.js');
const { setTier } = await import('../../server/lib/tiers.js');
const Sched = await import('../../server/lib/schedule.js');

let app, base, u, v, ag, home;
before(async () => { app = await makeApp(); await app.listen({ port: 0, host: '127.0.0.1' }); base = `http://127.0.0.1:${app.server.address().port}/api/bp/v1/schedule`; });
after(async () => { await app.close(); await fd.close(); });
beforeEach(async () => {
  await freshDb(); u = await addUser(); v = await addUser();
  for (const x of [u, v]) { setTier(x.id, 'high'); upsertEntry(x.id, 'work/app', {}); }
  delete process.env.MAM_RUNTIME; fd.reset(); RT.resetCache();
  home = mkdtempSync(join(tmpdir(), 'sch-'));
});
afterEach(() => { resetAgent(); delete process.env.MAM_RUNTIME; delete process.env.MAM_TOOLS_DISABLED; rmSync(home, { recursive: true, force: true }); });
const call = (uid, method, path, body, cred = scheduleCredential(uid)) => fetch(`${base}/${uid}${path}`, { method, headers: { authorization: cred === null ? '' : `Bearer ${cred}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const job = { cwd: 'work/app/src', name: 'nightly', cron: '0 9 * * *', command: 'echo hi' };

test('scheduleCredential: hex HMAC per member', () => {
  assert.match(scheduleCredential(u.id), /^[0-9a-f]{64}$/);
  assert.notEqual(scheduleCredential(u.id), scheduleCredential(v.id));
});

test('auth: no, forged, another member\'s credential and an unknown uid are all 401; nothing is created', async () => {
  for (const [uid, cred] of [[u.id, null], [u.id, 'x'.repeat(64)], [u.id, scheduleCredential(v.id)], [99999, 'a'.repeat(64)]]) {
    for (const [m, p, b] of [['GET', '/status'], ['GET', '/jobs'], ['POST', '/jobs', job], ['PATCH', '/jobs/1', {}], ['DELETE', '/jobs/1'], ['POST', '/jobs/1/run']]) {
      const r = await call(uid, m, p, b, cred);
      assert.equal(r.status, 401, `${m} ${p} ${uid}`);
      assert.equal(r.body.code, 'bp_schedule_auth');
    }
  }
  assert.equal(db.get('SELECT COUNT(*) AS n FROM jobs').n, 0);
});

test('jobs CRUD over the bearer routes; every access is scoped to the owner', async () => {
  let r = await call(u.id, 'POST', '/jobs', job);
  assert.equal(r.status, 200);
  const j = r.body.job;
  assert.deepEqual([j.project, j.name, j.words, j.enabled], ['work/app', 'nightly', 'daily at 09:00', true]);
  assert.equal((await call(u.id, 'POST', '/jobs', job)).body.code, 'bp_job_exists');
  assert.equal((await call(u.id, 'POST', '/jobs', { ...job, name: 'x', cron: 'bad' })).body.code, 'bp_job_cron');
  r = await call(u.id, 'GET', '/jobs?cwd=work/app/src');
  assert.deepEqual(r.body.jobs.map((x) => x.id), [j.id]);
  assert.deepEqual((await call(u.id, 'GET', '/jobs?cwd=other/place')).body.jobs, [], 'a folder outside every project has none');
  assert.deepEqual((await call(u.id, 'GET', '/jobs')).body.jobs.map((x) => x.id), [j.id], 'no cwd: everything');
  // another member: cannot see, edit, delete, run
  const mine = await call(v.id, 'GET', '/jobs?all=1');
  assert.deepEqual(mine.body.jobs, []);
  for (const [m, p, b] of [['PATCH', `/jobs/${j.id}`, { enabled: false }], ['DELETE', `/jobs/${j.id}`], ['POST', `/jobs/${j.id}/run`]]) assert.equal((await call(v.id, m, p, b)).status, 404, `${m} ${p}`);
  // the bearer of v on u's path is a 401, not a way in
  assert.equal((await call(u.id, 'GET', '/jobs', undefined, scheduleCredential(v.id))).status, 401);
  r = await call(u.id, 'PATCH', `/jobs/${j.id}`, { enabled: false, command: 'echo bye' });
  assert.deepEqual([r.body.job.enabled, r.body.job.command], [false, 'echo bye']);
  assert.equal((await call(u.id, 'PATCH', `/jobs/${j.id}`, { cron: '* * * * *' })).body.code, 'bp_job_interval');
  assert.equal((await call(u.id, 'DELETE', `/jobs/${j.id}`)).status, 200);
  assert.equal((await call(u.id, 'GET', '/jobs?all=1')).body.jobs.length, 0);
  assert.equal((await call(u.id, 'DELETE', `/jobs/${j.id}`)).status, 404);
});

test('status, and the tool switched off (kill switch): status says so, every job route is 403', async () => {
  let r = await call(u.id, 'GET', '/status');
  assert.deepEqual([r.body.ok, r.body.enabled, r.body.count, r.body.limits], [true, true, 0, { jobs: 50, min_interval: 5, timeout: 60 }]);
  process.env.MAM_TOOLS_DISABLED = 'schedule';
  r = await call(u.id, 'GET', '/status');
  assert.equal(r.body.enabled, false);
  for (const [m, p, b] of [['GET', '/jobs'], ['POST', '/jobs', job], ['PATCH', '/jobs/1', {}], ['DELETE', '/jobs/1'], ['POST', '/jobs/1/run']]) {
    r = await call(u.id, m, p, b);
    assert.deepEqual([r.status, r.body.code], [403, 'bp_schedule_off'], `${m} ${p}`);
  }
});

test('plan limits reach the member as readable refusals', async () => {
  setTier(u.id, 'low');
  assert.equal((await call(u.id, 'POST', '/jobs', { ...job, cron: '*/10 * * * *' })).body.code, 'bp_job_interval');
  assert.equal((await call(u.id, 'POST', '/jobs', { ...job, timeout_min: 30 })).body.code, 'bp_job_timeout');
  assert.equal((await call(u.id, 'POST', '/jobs', job)).status, 200);
  assert.equal((await call(u.id, 'POST', '/jobs', { ...job, name: 'b' })).status, 200);
  const r = await call(u.id, 'POST', '/jobs', { ...job, name: 'c' });
  assert.deepEqual([r.status, r.body.code, r.body.message], [403, 'bp_job_limit', 'Your plan allows 2 scheduled jobs; remove one first.']);
});

test('run now: needs a runtime; with one it wakes the sandbox path and starts the job once, a second run is 409', async () => {
  const j = (await call(u.id, 'POST', '/jobs', job)).body.job;
  assert.equal((await call(u.id, 'POST', `/jobs/${j.id}/run`)).body.code, 'bp_job_runtime');
  process.env.MAM_RUNTIME = 'docker';
  fd.seed(`mam-sandbox-u${u.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(u.id) }, ip: '127.0.0.1' });
  ag = fakeAgent({ ops: (op) => (op === 'job_start' ? { ok: true, started: 1234 } : { ok: true, states: {} }) }).install();
  const r = await call(u.id, 'POST', `/jobs/${j.id}/run`);
  assert.equal(r.status, 200);
  assert.equal(r.body.job.running, true);
  const sent = ag.opsCalls.find((x) => x.op === 'job_start');
  assert.deepEqual(sent.args, { id: j.id, name: 'nightly', project: 'work/app', kind: 'command', command: 'echo hi', prompt: '', timeout_min: 60 });
  assert.equal(sent.auth, 'Bearer ' + FAKE_SECRET);
  assert.equal((await call(u.id, 'POST', `/jobs/${j.id}/run`)).status, 409);
  ag.set({ ops: () => ({ ok: false, error: 'the project folder is not in this sandbox yet' }) });
  db.run('UPDATE jobs SET running_at = 0');
  const f = await call(u.id, 'POST', `/jobs/${j.id}/run`);
  assert.deepEqual([f.status, f.body.code], [422, 'bp_job_start']);
});

test('session routes (SPA): list by project, toggle, run, remove; CSRF and login required; another member\'s job is a 404', async () => {
  upsertEntry(u.id, 'work', {});
  const j = Sched.addJob(u.id, { project: 'work/app', name: 'a', cron: '@daily', command: 'x' });
  Sched.addJob(u.id, { project: 'work', name: 'b', cron: '@daily', command: 'x' });
  const c = client(app, await sessionFor(u)), cv = client(app, await sessionFor(v)), anon = client(app, null);
  assert.equal((await anon('GET', '/api/bp/v1/schedule')).status, 401);
  let r = await c('GET', '/api/bp/v1/schedule?project=work/app');
  assert.deepEqual([r.status, r.body.tool, r.body.jobs.map((x) => x.name), r.body.limits], [200, true, ['a'], { jobs: 50, min_interval: 5, timeout: 60 }]);
  Sched.addJob(v.id, { project: 'work/app', name: 'theirs', cron: '@daily', command: 'x' });
  r = await c('GET', '/api/bp/v1/schedule'); // no project: every job of the session user, never another member's
  assert.deepEqual([r.body.jobs.map((x) => x.name), r.body.count, r.body.limits], [['b', 'a'], 2, { jobs: 50, min_interval: 5, timeout: 60 }]);
  r = await cv('GET', '/api/bp/v1/schedule');
  assert.deepEqual([r.body.jobs.map((x) => x.name), r.body.count], [['theirs'], 1]);
  assert.equal((await c('POST', `/api/bp/v1/schedule/${j.id}`, { enabled: false }, { nonce: '' })).status, 403, 'no CSRF');
  r = await c('POST', `/api/bp/v1/schedule/${j.id}`, { enabled: false });
  assert.deepEqual([r.status, r.body.enabled], [200, false]);
  assert.equal((await c('POST', `/api/bp/v1/schedule/${j.id}`, { enabled: 'yes' })).status, 400);
  assert.equal((await cv('POST', `/api/bp/v1/schedule/${j.id}`, { enabled: true })).status, 404);
  assert.equal((await cv('DELETE', `/api/bp/v1/schedule/${j.id}`)).status, 404);
  assert.equal((await cv('POST', `/api/bp/v1/schedule/${j.id}/run`)).status, 404);
  assert.equal((await c('POST', `/api/bp/v1/schedule/${j.id}/run`)).body.code, 'bp_job_runtime');
  r = await c('DELETE', `/api/bp/v1/schedule/${j.id}`);
  assert.equal(r.status, 200);
  assert.equal((await c('GET', '/api/bp/v1/schedule?project=work/app')).body.jobs.length, 0);
});

test('session routes (SPA): POST schedule/<id> {cron} edits the schedule with addJob\'s checks; enabled still works, both may come together; another member\'s job is 404', async () => {
  const j = Sched.addJob(u.id, { project: 'work/app', name: 'a', cron: '0 9 * * *', command: 'x' });
  const c = client(app, await sessionFor(u)), cv = client(app, await sessionFor(v));
  const url = `/api/bp/v1/schedule/${j.id}`;
  db.run('UPDATE jobs SET next_at = 5 WHERE id = :id', { id: j.id });
  let r = await c('POST', url, { cron: '30 6 * * 1-5' });
  assert.deepEqual([r.status, r.body.cron, r.body.words, r.body.enabled, r.body.id], [200, '30 6 * * 1-5', 'weekdays at 06:30', true, j.id]);
  assert.ok(r.body.next_at > 1000); // recomputed from now
  assert.equal(db.get('SELECT next_at FROM jobs WHERE id = :id', { id: j.id }).next_at, r.body.next_at);
  r = await c('POST', url, { cron: '0 7 * * *', enabled: false });
  assert.deepEqual([r.status, r.body.cron, r.body.enabled], [200, '0 7 * * *', false]);
  r = await c('POST', url, { enabled: true, cron: '0 8 * * *', tz: 'Asia/Tokyo' });
  assert.deepEqual([r.status, r.body.cron, r.body.tz, r.body.enabled], [200, '0 8 * * *', 'Asia/Tokyo', true]);
  r = await c('POST', url, { cron: 'every day' }); // refused with addJob's message and code; nothing stored
  assert.deepEqual([r.status, r.body.code], [400, 'bp_job_cron']); assert.match(r.body.message, /not a valid cron expression/);
  assert.equal((await c('POST', url, { cron: '0 0 31 2 *' })).body.code, 'bp_job_cron'); // never fires
  assert.equal((await c('POST', url, { cron: 7 })).status, 400);
  assert.equal((await c('POST', url, {})).status, 400); // nothing to change
  assert.equal(db.get('SELECT cron FROM jobs WHERE id = :id', { id: j.id }).cron, '0 8 * * *');
  setTier(u.id, 'low'); // the plan's minimum interval
  r = await c('POST', url, { cron: '*/5 * * * *' });
  assert.deepEqual([r.status, r.body.code], [422, 'bp_job_interval']);
  assert.equal((await cv('POST', url, { cron: '0 9 * * *' })).status, 404);
  assert.equal(db.get('SELECT cron FROM jobs WHERE id = :id', { id: j.id }).cron, '0 8 * * *');
});

test('todo jobs: GET schedule?todo= is the owner\'s only (404 for another member\'s or a missing todo); the sandbox routes refuse a todo target; a prompt job is made over the bearer', async () => {
  const mk = (uid) => db.run("INSERT INTO posts (user_id, type, status, title, content, created_at, updated_at) VALUES (:u, 'todo', 'publish', 'Plants', '', 1, 1)", { u: uid }).id;
  const mine = mk(u.id), theirs = mk(v.id);
  Sched.addJob(u.id, { todo: mine, name: 'weekly', cron: '0 9 * * 1', prompt: 'Check.' });
  Sched.addJob(v.id, { todo: theirs, name: 'secret', cron: '0 9 * * 1', prompt: 'Private.' });
  Sched.addJob(u.id, { project: 'work/app', name: 'proj', cron: '@daily', prompt: 'Look.' });
  const c = client(app, await sessionFor(u)), cv = client(app, await sessionFor(v));
  let r = await c('GET', `/api/bp/v1/schedule?todo=${mine}`);
  assert.deepEqual([r.status, r.body.jobs.map((x) => [x.name, x.target, x.kind, x.title])], [200, [['weekly', 'todo', 'prompt', 'Plants']]]);
  assert.equal((await c('GET', `/api/bp/v1/schedule?todo=${theirs}`)).status, 404);
  assert.equal((await c('GET', '/api/bp/v1/schedule?todo=99999')).status, 404);
  assert.deepEqual((await cv('GET', `/api/bp/v1/schedule?todo=${theirs}`)).body.jobs.map((x) => x.name), ['secret']);
  r = await c('GET', '/api/bp/v1/schedule');
  assert.deepEqual(r.body.jobs.map((x) => x.name), ['proj', 'weekly']); // project jobs first
  const wk = r.body.jobs.find((x) => x.name === 'weekly');
  assert.equal((await cv('POST', `/api/bp/v1/schedule/${wk.id}`, { enabled: false })).status, 404); // session routes work for todo jobs, owner only
  assert.equal((await c('POST', `/api/bp/v1/schedule/${wk.id}`, { enabled: false })).body.enabled, false);
  const viaBearer = await call(u.id, 'POST', '/jobs', { todo: mine, name: 'x', cron: '@daily', prompt: 'p' });
  assert.deepEqual([viaBearer.status, viaBearer.body.code], [422, 'bp_job_target']);
  const p = await call(u.id, 'POST', '/jobs', { cwd: 'work/app', name: 'ask', cron: '@daily', prompt: 'Look around' });
  assert.deepEqual([p.status, p.body.job.kind, p.body.job.prompt], [200, 'prompt', 'Look around']);
  const all = await call(u.id, 'GET', '/jobs?all=1');
  assert.deepEqual(all.body.jobs.map((x) => x.target).sort(), ['project', 'project', 'todo']);
  assert.deepEqual((await call(u.id, 'GET', '/jobs?cwd=work/app')).body.jobs.map((x) => x.name).sort(), ['ask', 'proj']);
});

/* ---- sandbox/bin/mam-schedule against the live app ---- */
const CLI = fileURLToPath(new URL('../../sandbox/bin/mam-schedule', import.meta.url));
const mam = (args, o = {}) => new Promise((res) => execFile(process.execPath, [CLI, ...args], {
  cwd: o.cwd || home, timeout: 15000,
  env: { PATH: process.env.PATH, HOME: home, ...(o.env === null ? {} : { MAM_SCHEDULE_URL: base, MAM_SCHEDULE_CREDENTIAL: scheduleCredential(u.id), MAM_SCHEDULE_UID: String(u.id), ...(o.env || {}) }) },
}, (e, stdout, stderr) => res({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, stdout, stderr })));

test('mam-schedule: exit 2 without the env or outside a project, usage errors', async () => {
  let r = await mam(['list'], { env: null });
  assert.equal(r.code, 2); assert.match(r.stderr, /not available/);
  r = await mam(['--status'], { env: null });
  assert.equal(r.code, 2); assert.match(r.stdout, /not enabled/);
  const p = join(home, 'projects/work/app'); mkdirSync(p, { recursive: true });
  assert.equal((await mam([], { cwd: p })).code, 2);
  assert.equal((await mam(['frob'], { cwd: p })).code, 2);
  assert.equal((await mam(['add', 'x', '@daily'], { cwd: p })).code, 2, 'no command');
  assert.match((await mam(['add', 'x', '@daily', '--', 'true'], { cwd: home })).stderr, /inside one of your projects/);
  assert.equal((await mam(['add', 'x', '@daily', '--bogus', '--', 'true'], { cwd: p })).code, 2);
});

test('mam-schedule: add, list, show, disable, enable, log, rm against the app (exit 0 ok, 1 refused)', async () => {
  const p = join(home, 'projects/work/app/sub'); mkdirSync(p, { recursive: true });
  let r = await mam(['add', 'nightly', '0 9 * * 1-5', '--tz', 'Europe/Paris', '--timeout', '15', '--', 'echo', 'hi', '&&', 'ls'], { cwd: p });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /added nightly in App: weekdays at 09:00 \(Europe\/Paris\), next run \d{4}-\d\d-\d\d \d\d:\d\d UTC, at most 15 min per run/);
  const row = db.get('SELECT * FROM jobs WHERE uid = :u', { u: u.id });
  assert.deepEqual([row.command, row.tz, row.timeout_min, row.project], ['echo hi && ls', 'Europe/Paris', 15, 'work/app']);
  r = await mam(['add', 'nightly', '@daily', '--', 'true'], { cwd: p });
  assert.equal(r.code, 1); assert.match(r.stderr, /already has a job named nightly/);
  r = await mam(['add', 'bad', 'not cron', '--', 'true'], { cwd: p });
  assert.equal(r.code, 1); assert.match(r.stderr, /not a valid cron expression/);
  r = await mam(['list'], { cwd: p });
  assert.equal(r.code, 0); assert.match(r.stdout, /nightly\s+weekdays at 09:00\s+Europe\/Paris\s+next .* last never run/);
  r = await mam(['list', '--json'], { cwd: p });
  assert.equal(JSON.parse(r.stdout).jobs[0].name, 'nightly');
  assert.match((await mam(['list', '--all'], { cwd: p })).stdout, /^App  /); // the project's title first (owner 2026-12-22)
  assert.equal(Sched.listJobs(u.id)[0].project_title, 'App');
  assert.match((await mam(['show', 'nightly'], { cwd: p })).stdout, /command\s+echo hi && ls/);
  // several words are an argv: each keeps its quoting (live run 2026-12-13: `-- sh -c 'echo $(pwd)'` was stored as `sh -c echo $(pwd)`); one word is a shell line as is
  r = await mam(['add', 'q1', '@daily', '--', 'sh', '-c', "echo it's $(pwd)", '>', 'out.txt'], { cwd: p });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(db.get("SELECT command FROM jobs WHERE name = 'q1'").command, "sh -c 'echo it'\\''s $(pwd)' > out.txt");
  r = await mam(['add', 'q2', '@daily', '--', 'make && make test'], { cwd: p });
  assert.equal(db.get("SELECT command FROM jobs WHERE name = 'q2'").command, 'make && make test');
  assert.equal((await mam(['rm', 'q1'], { cwd: p })).code, 0); assert.equal((await mam(['rm', 'q2'], { cwd: p })).code, 0);
  assert.equal((await mam(['show', 'ghost'], { cwd: p })).code, 1);
  assert.match((await mam(['disable', 'nightly'], { cwd: p })).stdout, /nightly disabled/);
  assert.equal(db.get('SELECT enabled FROM jobs').enabled, 0);
  assert.match((await mam(['enable', 'nightly'], { cwd: p })).stdout, /nightly enabled, next run/);
  // log: nothing yet, then the newest run's tail read locally
  assert.equal((await mam(['log', 'nightly'], { cwd: p })).code, 1);
  const id = row.id, ld = join(home, '.mam/jobs', String(id)); mkdirSync(ld, { recursive: true });
  writeFileSync(join(ld, '20260101T000000Z.log'), 'old\n'); writeFileSync(join(ld, '20260102T000000Z.log'), Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n') + '\n');
  r = await mam(['log', 'nightly', '-n', '3'], { cwd: p });
  assert.equal(r.stdout, 'line 47\nline 48\nline 49\n'); assert.match(r.stderr, /20260102T000000Z\.log/);
  r = await mam(['--status'], { cwd: p });
  assert.equal(r.code, 0); assert.match(r.stdout, /schedule: enabled; 1 job of 50; .*at most every 5 min, 60 min per run/);
  assert.match((await mam(['rm', 'nightly'], { cwd: p })).stdout, /removed nightly/);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM jobs').n, 0);
});

test('mam-schedule: a plan refusal exits 1 with the reason; a switched-off tool exits 2; a wrong credential exits 1', async () => {
  const p = join(home, 'projects/work/app'); mkdirSync(p, { recursive: true });
  setTier(u.id, 'low');
  let r = await mam(['add', 'fast', '*/10 * * * *', '--', 'true'], { cwd: p });
  assert.equal(r.code, 1); assert.match(r.stderr, /at most every 60 minutes/);
  process.env.MAM_TOOLS_DISABLED = 'schedule';
  r = await mam(['list'], { cwd: p });
  assert.equal(r.code, 2); assert.match(r.stderr, /not enabled for your account/);
  assert.equal((await mam(['--status'], { cwd: p })).code, 2);
  delete process.env.MAM_TOOLS_DISABLED;
  r = await mam(['list'], { cwd: p, env: { MAM_SCHEDULE_CREDENTIAL: 'f'.repeat(64) } });
  assert.equal(r.code, 1); assert.match(r.stderr, /bad credential/);
});

test('set-up gate: a member who is not set up gets 422 bp_2fa_required on every sandbox route; set up -> unchanged', async () => {
  process.env.MAM_TWOSTEP_REQUIRED = '1';
  try {
    for (const [m, p, b] of [['GET', '/status'], ['GET', '/jobs'], ['POST', '/jobs', job], ['DELETE', '/jobs/1'], ['POST', '/jobs/1/run']]) {
      const r = await call(u.id, m, p, b);
      assert.deepEqual([r.status, r.body.code], [422, 'bp_2fa_required'], `${m} ${p}`);
    }
    assert.equal((await call(u.id, 'GET', '/status', undefined, 'x'.repeat(64))).status, 401);
    db.run('UPDATE users SET totp_secret = :s, totp_confirmed_at = 5 WHERE id = :id', { s: 'x', id: u.id });
    assert.equal((await call(u.id, 'GET', '/status')).status, 200);
  } finally { process.env.MAM_TWOSTEP_REQUIRED = '0'; }
});
