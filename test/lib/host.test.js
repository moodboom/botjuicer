// runtime/host.js: the sandbox host's power, with a test driver answering the `hostPower` hook and no module loaded. Unmanaged = no-op;
// managed = reads never start it, up() starts and waits, a long start goes on in the background, the sweeper's idle check stops it, a
// machine started by somebody else is noticed. The EC2 driver itself: test/modules/host-aws/.
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.MAM_MODULES = 'none'; // the generic part alone: the only power driver is the one of this test
const M = await import('../../server/lib/modules.js');
M._resetModules();
const driven = [];
M.hooks.on('hostPower', async (action, env) => { driven.push([action, env === process.env]); return 'pending'; });
after(() => { delete process.env.MAM_MODULES; delete process.env.MAM_SANDBOX_HOST_INSTANCE; M._resetModules(); });
const H = await import('../../server/lib/runtime/host.js');
const keep = { ...H._deps };
let clock, alive, calls, logs;
beforeEach(() => {
  H.reset(); clock = 1e12; alive = false; calls = []; logs = [];
  Object.assign(H._deps, keep, { ping: async () => alive, power: async (a) => { calls.push(a); if (a === 'start') alive = true; else alive = false; }, now: () => clock, sleep: async (ms) => { clock += ms; }, log: (m) => logs.push(m) });
  process.env.MAM_SANDBOX_HOST_INSTANCE = 'i-test';
  delete process.env.MAM_SANDBOX_HOST_IDLE_MIN;
});

test('unmanaged: always ready, up() and hold() do nothing, no power call', async () => {
  delete process.env.MAM_SANDBOX_HOST_INSTANCE;
  assert.equal(await H.ready(), true);
  await H.up();
  assert.equal(await H.hold(async () => 7), 7);
  assert.equal(await H.idleCheck(0), null);
  assert.deepEqual(calls, []);
});

test('a look never starts it; up() starts it, waits for the ping and tells the listeners once', async () => {
  let ups = 0; H.onUp(() => ups++);
  assert.equal(await H.ready(), false);
  assert.deepEqual(calls, []);
  assert.equal(H.status().state, 'down');
  assert.equal(await H.hold(async () => 'ran'), 'ran');
  assert.deepEqual(calls, ['start']);
  assert.equal(H.status().state, 'up'); assert.equal(ups, 1);
  await H.up(); assert.deepEqual(calls, ['start'], 'already up: nothing more');
  assert.equal(await H.ready(), true);
});

test('already running at boot (a deploy started it): the probe finds it, no start', async () => {
  alive = true;
  assert.equal(await H.ready(), true);
  await H.up();
  assert.deepEqual(calls, []);
});

test('a start that takes longer than the wait: the caller gets mam_host_starting, the start goes on, one start for many callers', async () => {
  let ok;
  H._deps.power = async (a) => { calls.push(a); };
  H._deps.sleep = () => new Promise((r) => { ok = r; }); // the ping loop parks here until the test lets it go
  const a = H.up(20), b = H.up(20);
  const [ra, rb] = await Promise.allSettled([a, b]);
  assert.equal(ra.reason?.code, 'mam_host_starting'); assert.equal(rb.reason?.code, 'mam_host_starting');
  assert.deepEqual(calls, ['start']);
  assert.equal(H.status().state, 'starting');
  assert.equal(await H.ready(), false);
  alive = true; ok();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(H.status().state, 'up');
  await H.up(20);
});

test('EC2 refuses a start while the instance is still stopping: retried; another refusal is the failure', async () => {
  let n = 0;
  H._deps.power = async (a) => { calls.push(a); if (++n < 3) throw Object.assign(new Error('still stopping'), { code: 'IncorrectInstanceState' }); alive = true; };
  await H.up();
  assert.equal(calls.length, 3);
  H.reset(); alive = false;
  H._deps.power = async () => { throw Object.assign(new Error('UnauthorizedOperation: no'), { code: 'UnauthorizedOperation' }); };
  await assert.rejects(H.up(), (e) => e.code === 'mam_host_start_failed' && /UnauthorizedOperation/.test(e.message));
  assert.equal(H.status().state, 'down');
  assert.match(logs.at(-1), /start FAILED/);
});

test('idle stop: only after the idle window with no sandbox and no call in flight; then a look finds it down', async () => {
  await H.up(); calls.length = 0;
  assert.equal(await H.idleCheck(0), null, 'just came up');
  clock += 9 * 60000; assert.equal(await H.idleCheck(0), null);
  clock += 2 * 60000; assert.equal(await H.idleCheck(1), null, 'a sandbox runs: the window starts again');
  clock += 9 * 60000; assert.equal(await H.idleCheck(0), null);
  clock += 2 * 60000; assert.equal(await H.idleCheck(null), null, 'the list could not be read: no decision');
  let release; const held = H.hold(() => new Promise((r) => { release = r; }));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(await H.idleCheck(0), null, 'a call is in flight');
  release(); await held;
  clock += 11 * 60000;
  assert.equal(await H.idleCheck(0), 'stopped');
  assert.deepEqual(calls, ['stop']);
  assert.equal(await H.ready(), false);
  assert.equal(await H.idleCheck(0), null);
  alive = true; // somebody else started it
  await H.idleCheck(0);
  assert.equal(H.status().state, 'up');
});

test('lost(): a failed call on a host believed up means look again', async () => {
  await H.up(); alive = false; H.lost();
  assert.equal(await H.ready(), false);
  calls.length = 0; await H.up();
  assert.deepEqual(calls, ['start']);
});

test('the power call goes to the hostPower hook with the action and the env; no driver = not managed', async () => {
  H._deps.power = keep.power;
  assert.equal(H.managed(), true);
  assert.equal(await H.power('stop'), 'pending');
  alive = false; H._deps.ping = async () => driven.some(([a]) => a === 'start');
  await H.up();
  assert.deepEqual(driven, [['stop', true], ['start', true]]);
  M._resetModules();
  try {
    assert.equal(H.managed(), false);
    await assert.rejects(H.power('start'), /no power driver/);
  } finally { M.hooks.on('hostPower', async () => 'pending'); }
});
