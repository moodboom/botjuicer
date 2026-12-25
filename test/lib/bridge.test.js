import { FAKE_SECRET, addUser, fakeAgent, freshDb, resetAgent } from '../helpers.js';
import { test, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { opsReply } from '../../dev/stubs/fake-ops.js';
import { startFakeDocker } from '../docker-fake.js';
await freshDb();
const fd = await startFakeDocker();
const B = await import('../../server/lib/bridge.js');
const R = await import('../../server/lib/runtime/index.js');
let u, ag;
after(async () => { await fd.close(); });
beforeEach(async () => {
  u = await addUser(); fd.reset(); R.resetCache();
  process.env.MAM_RUNTIME = 'docker'; process.env.MAM_OPS_RETRY_MS = '1';
  fd.seed(`mam-sandbox-u${u.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(u.id) }, ip: '127.0.0.1' });
  ag = fakeAgent({ ops: opsReply }).install();
});
afterEach(() => { resetAgent(); delete process.env.MAM_OPS_RETRY_MS; delete process.env.MAM_RUNTIME; });
const pb = (p) => B.projectBridge({ host: 'sandbox', ...p }, u.id);

test('clawHosts is the virtual sandbox host only, and only once the docker runtime is configured', () => {
  delete process.env.MAM_RUNTIME;
  assert.deepEqual(B.clawHosts(), []);
  process.env.MAM_RUNTIME = 'ecs';
  assert.deepEqual(B.clawHosts(), []);
  process.env.MAM_RUNTIME = 'docker';
  assert.deepEqual(B.clawHosts(), ['sandbox']);
});

test('projectBridge is one /ops request {op, args} (no host), authenticated with the agent secret; the decoded ok reply comes back', async () => {
  const r = await pb({ op: 'project_files', fullPath: 'p' });
  assert.deepEqual([r.ok, r.truncated, r.files.includes('README.md')], [true, false, true]);
  assert.equal(ag.opsCalls.length, 1);
  assert.deepEqual(ag.opsCalls[0], { op: 'project_files', args: { fullPath: 'p', projectDir: '/home/mam/projects/p' }, timeout_s: 25, auth: 'Bearer ' + FAKE_SECRET });
  assert.equal(ag.calls.length, 0, 'no /exec probe on a running sandbox');
});

test('ok:false is a 422 bp_bridge_failed carrying the bridge\'s own message (or a generic one)', async () => {
  await assert.rejects(pb({ op: 'archive_read', fullPath: 'p', name: 'nope.tar.gz' }), (e) => e.statusCode === 422 && e.code === 'bp_bridge_failed' && /no such archive/.test(e.message));
  ag.set({ ops: () => ({ ok: false }) });
  await assert.rejects(pb({ op: 'claw_stop' }), (e) => e.code === 'bp_bridge_failed' && e.message === 'bridge failed');
});

test('unparseable or non-object mam-ops output is a 422 mam_exec_failed', async () => {
  ag.set({ opsRaw: 'not json at all' });
  await assert.rejects(pb({ op: 'claw_stop' }), (e) => e.statusCode === 422 && e.code === 'mam_exec_failed' && /unparseable/.test(e.message));
  ag.set({ opsRaw: '[1,2]' });
  await assert.rejects(pb({ op: 'claw_stop' }), (e) => e.code === 'mam_exec_failed');
});

test('an agent timeout is 422 mam_exec_timeout', async () => {
  ag.set({ timedOut: true });
  await assert.rejects(pb({ op: 'claw_sync', fullPath: 'p' }), (e) => e.statusCode === 422 && e.code === 'mam_exec_timeout');
});

test('only the sandbox host with a uid, and a valid project path (checked before anything is sent)', async () => {
  await assert.rejects(B.projectBridge({ op: 'project_files', fullPath: 'p' }, u.id), (e) => e.statusCode === 400 && e.code === 'bp_claw_host');
  await assert.rejects(B.projectBridge({ op: 'project_files', host: 'evil' }, u.id), (e) => e.code === 'bp_claw_host');
  await assert.rejects(B.projectBridge({ op: 'project_files', host: 'sandbox' }), (e) => e.code === 'bp_claw_host');
  await assert.rejects(pb({ op: 'project_files', fullPath: 'a/../b' }), (e) => e.statusCode === 400 && e.code === 'bp_bad');
  assert.equal(ag.opsCalls.length, 0);
});

test('version skew: a 404 or unsupported answer is retried, then 422 mam_ops_updating; an agent that comes up mid-retry succeeds', async () => {
  ag.set({ opsStatus: 404 });
  await assert.rejects(pb({ op: 'claw_stop', session: 'claude-a' }), (e) => e.statusCode === 422 && e.code === 'mam_ops_updating' && /updating/.test(e.message));
  assert.equal(ag.opsCalls.length, 7);
  ag.set({ opsStatus: 0, opsUnsupported: true }); ag.opsCalls.length = 0;
  await assert.rejects(pb({ op: 'project_files', fullPath: 'p' }), (e) => e.code === 'mam_ops_updating');
  assert.equal(ag.opsCalls.length, 7);
  ag.set({ opsUnsupported: false, opsSkew: 2 }); ag.opsCalls.length = 0;
  assert.equal((await pb({ op: 'project_files', fullPath: 'p' })).ok, true);
  assert.equal(ag.opsCalls.length, 3);
});

test('a stopped sandbox is 409 mam_exec_not_running for a claw op', async () => {
  fd.containers.clear(); R.resetCache();
  fd.seed(`mam-sandbox-u${u.id}`, { status: 'exited', labels: { 'mam.stack': 'mam', 'mam.uid': String(u.id) }, ip: '127.0.0.1' });
  await assert.rejects(pb({ op: 'claw_health', session: 'claude-a' }), (e) => e.statusCode === 409 && e.code === 'mam_exec_not_running');
  assert.equal(ag.opsCalls.length, 0);
});
