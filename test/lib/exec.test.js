import { FAKE_SECRET, addUser, dir, fakeAgent, freshDb, resetAgent } from '../helpers.js';
import { test, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startFakeDocker } from '../docker-fake.js';
await freshDb();
const fd = await startFakeDocker();
const X = await import('../../server/lib/exec.js');
const R = await import('../../server/lib/runtime/index.js');
let u, status;
beforeEach(async () => {
  await freshDb(); u = await addUser(); fd.reset(); R.resetCache(); status = 'running';
  process.env.MAM_RUNTIME = 'docker';
  seed();
});
afterEach(() => { resetAgent(); });
after(() => fd.close());
// the member's container in the given state (null = none)
const seed = () => { fd.containers.clear(); R.resetCache(); if (status) fd.seed(`mam-sandbox-u${u.id}`, { status, ip: '127.0.0.1', labels: { 'mam.stack': 'mam' } }); };
const read = (f) => readFileSync(f, 'utf8');

test('execAvailable follows the sandbox runtime config', () => {
  assert.equal(X.execAvailable(), true);
  delete process.env.MAM_RUNTIME;
  assert.equal(X.execAvailable(), false);
});

test('exec when unconfigured is 501 mam_exec_unavailable', async () => {
  delete process.env.MAM_RUNTIME;
  await assert.rejects(X.exec('true', u.id), (e) => e.statusCode === 501 && e.code === 'mam_exec_unavailable');
});

test('exec when the sandbox is not RUNNING (or gone) is 409 mam_exec_not_running', async () => {
  fakeAgent().install();
  status = 'created'; seed();
  await assert.rejects(X.exec('true', u.id), (e) => e.statusCode === 409 && e.code === 'mam_exec_not_running');
  status = null; seed();
  await assert.rejects(X.exec('true', u.id), (e) => e.statusCode === 409);
});

test('exec POSTs {script, timeout_s} with the member bearer to the agent and returns {code,out}', async () => {
  const f = fakeAgent({ routes: [{ match: 'echo hi', lines: ['one', 'two'], code: 7 }] }).install();
  const r = await X.exec('echo hi', u.id, 9);
  assert.deepEqual(r, { code: 7, out: ['one', 'two'] });
  assert.deepEqual(f.calls, [{ script: 'echo hi', timeout_s: 9, auth: 'Bearer ' + FAKE_SECRET }]);
});

test('exec with stdin sends it in the body beside the script (never inside the script text); without stdin the body has no stdin field', async () => {
  const f = fakeAgent().install();
  await X.exec('cat', u.id, 5, 'secret-value');
  await X.exec('true', u.id, 5);
  assert.deepEqual(f.calls, [{ script: 'cat', timeout_s: 5, auth: 'Bearer ' + FAKE_SECRET, stdin: 'secret-value' }, { script: 'true', timeout_s: 5, auth: 'Bearer ' + FAKE_SECRET }]);
});

test('a non-zero script exit is a normal result, not an error', async () => {
  fakeAgent({ routes: [{ match: 'false', code: 1 }] }).install();
  assert.deepEqual(await X.exec('false', u.id), { code: 1, out: [] });
});

test('the agent reporting timed_out is 422 mam_exec_timeout', async () => {
  fakeAgent({ timedOut: true }).install();
  await assert.rejects(X.exec('x', u.id, 1), (e) => e.statusCode === 422 && e.code === 'mam_exec_timeout');
});

test('an agent that never answers is aborted shortly after timeout_s and reported as 422 mam_exec_timeout', async () => {
  fakeAgent({ sleep: 6000 }).install();
  const t0 = Date.now();
  await assert.rejects(X.exec('x', u.id, 0.2), (e) => e.statusCode === 422 && e.code === 'mam_exec_timeout');
  assert.ok(Date.now() - t0 < 4000);
});

test('401 from the agent (wrong secret) is 422 mam_exec_failed', async () => {
  fakeAgent().install();
  process.env.MAM_CHATD_SECRET = 'wrong';
  await assert.rejects(X.exec('x', u.id), (e) => e.statusCode === 422 && e.code === 'mam_exec_failed' && /unauthorized/.test(e.message));
});

test('a 500, a non-JSON body, and an unreachable agent are all 422 mam_exec_failed', async () => {
  fakeAgent({ status: 500 }).install();
  await assert.rejects(X.exec('x', u.id), (e) => e.code === 'mam_exec_failed' && /forced 500/.test(e.message));
  fakeAgent({ routes: [{ match: 'x', raw: 'garbage' }] }).install();
  await assert.rejects(X.exec('x', u.id), (e) => e.code === 'mam_exec_failed' && /agent answered 200/.test(e.message));
  resetAgent(); // no MAM_CHATD_URL and nothing listens at the container address (127.0.0.1:7682): unreachable
  await assert.rejects(X.exec('x', u.id), (e) => e.code === 'mam_exec_failed');
});

const TMUX = (lines) => fakeAgent({ routes: [{ match: 'tmux -L claw ls', lines }] });

test('tmuxSessions: only claude-* names, cmd keeps embedded colons, malformed lines skipped', async () => {
  TMUX(['claude-a-12345678:/home/mam/projects/a:claude', 'claude-b:/x:bash:extra', 'nocolon', 'other-sess:/x:y', 'claude-bad name:/x:y', 'claude-ok:/p']).install();
  assert.deepEqual(await X.tmuxSessions(u.id), [
    { name: 'claude-a-12345678', cwd: '/home/mam/projects/a', cmd: 'claude' },
    { name: 'claude-b', cwd: '/x', cmd: 'bash:extra' },
    { name: 'claude-ok', cwd: '/p', cmd: '' },
  ]);
});

test('tmuxSessions: no sessions is [], an unavailable/failed channel is null', async () => {
  TMUX([]).install();
  assert.deepEqual(await X.tmuxSessions(u.id), []);
  resetAgent();
  assert.equal(await X.tmuxSessions(u.id), null);
  fakeAgent({ status: 500 }).install();
  assert.equal(await X.tmuxSessions(u.id), null);
});

test('tmuxActivity parses [{name, attached, activity}] and skips malformed lines and non-claude sessions', async () => {
  TMUX(['claude-a:1:1700000000', 'claude-b:x:1', 'claude-c:0:5', 'bash:0:1', 'claude-d:1', 'claude-e:1:2:3']).install();
  assert.deepEqual(await X.tmuxActivity(u.id), [
    { name: 'claude-a', attached: 1, activity: 1700000000 },
    { name: 'claude-c', attached: 0, activity: 5 },
  ]);
});

test('tmuxActivity is null when the probe fails', async () => {
  fakeAgent({ status: 500 }).install();
  assert.equal(await X.tmuxActivity(u.id), null);
});

test('tmuxKill rejects a non-claude name with 400 before running anything', async () => {
  const f = fakeAgent();
  f.install();
  for (const bad of ['bash', 'claude-', 'claude-a b', 'claude-a;rm', '']) {
    await assert.rejects(X.tmuxKill(bad, u.id), (e) => e.statusCode === 400 && e.code === 'bp_claw_session', bad);
  }
  assert.equal(f.calls.length, 0);
});

test('tmuxKill runs an exact-match kill (=NAME) in the task and returns true', async () => {
  const f = fakeAgent({ routes: [{ match: 'kill-session -t "=claude-a-1"', lines: [], sh: `echo killed > '${join(dir, 'killed.txt')}'` }] });
  f.install();
  assert.equal(await X.tmuxKill('claude-a-1', u.id), true);
  assert.equal(read(join(dir, 'killed.txt')).trim(), 'killed');
});

test('activityProbe also reads the eth0 tx_bytes counter (NETTX line); no counter = null', async () => {
  TMUX(['NETTX:123456', 'claude-a:1:1700000000']).install();
  assert.deepEqual(await X.activityProbe(u.id), { sessions: [{ name: 'claude-a', attached: 1, activity: 1700000000 }], tx: 123456 });
  TMUX(['NETTX:', 'claude-a:1:1700000000']).install();
  assert.equal((await X.activityProbe(u.id)).tx, null);
});
