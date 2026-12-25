// lib/capacity.js: the per-day capacity counters (migration 033) - the events the runtime notes (a start, a start that waited in line,
// a start refused for room, a host start / stop), the sweeper's sample, and what the admin route and the watch job read.
import { addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { startFakeDocker } from '../docker-fake.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const fd = await startFakeDocker();
const C = await import('../../server/lib/capacity.js');
const R = await import('../../server/lib/runtime/index.js');
const W = await import('../../server/lib/sweep.js');
const keep = { ...C._deps };
const GB = 1024 ** 3;
let clock;
beforeEach(async () => {
  await freshDb(); db.run('DELETE FROM capacity_days'); fd.reset(); R.resetCache(); W._resetMeasure();
  clock = Date.UTC(2026, 11, 24, 10, 0, 0);
  Object.assign(C._deps, keep, { now: () => clock });
  process.env.MAM_TIER_DEFAULT = 'low';
  for (const k of ['MAM_SANDBOX_MEM_BUDGET', 'MAM_SANDBOX_MEM_PER', 'MAM_SANDBOX_START_PARALLEL', 'MAM_SANDBOX_START_SETTLE_MS', 'MAM_SANDBOX_SWEEP_S']) delete process.env[k];
});
after(() => { Object.assign(C._deps, keep); return fd.close(); });

test('one row per UTC day: events add up, a sample feeds the mean and the peak, days() is newest first', () => {
  C.note('starts'); C.note('starts'); C.note('refused'); C.note('host_starts'); C.note('host_stops'); C.note('nonsense');
  C.queued(400); C.queued(1600);
  C.sample({ running: 2, mem: 900 * 1048576, budget: 6 * GB, upS: 300 });
  C.sample({ running: 5, mem: 2250 * 1048576, budget: 6 * GB, upS: 300 });
  C.sample({ running: 1, mem: 450 * 1048576, budget: 6 * GB, upS: 0 });
  C.peak(7, 3150 * 1048576); C.up(60);
  clock += 86400000;
  C.note('starts');
  assert.equal(db.all('SELECT * FROM capacity_days').length, 2);
  const [today, before] = C.days(7);
  assert.deepEqual(today, { day: '2026-12-25', running: { peak: 0, mean: 0 }, memMb: { peak: 0, mean: 0, budget: 0 }, starts: 1, queued: { count: 0, meanMs: 0, maxMs: 0 }, refused: 0, host: { starts: 0, stops: 0, upMin: 0 }, moves: { done: 0, failed: 0, rebalanced: 0 } });
  assert.deepEqual(before, { day: '2026-12-24', running: { peak: 7, mean: 2.67 }, memMb: { peak: 3150, mean: 1200, budget: 6144 }, starts: 2, queued: { count: 2, meanMs: 1000, maxMs: 1600 }, refused: 1, host: { starts: 1, stops: 1, upMin: 11 }, moves: { done: 0, failed: 0, rebalanced: 0 } });
  assert.equal(C.days(1).length, 1);
});

test('a counter never fails what it counts: without the table every write is a no-op and days() is empty', () => {
  db.run('ALTER TABLE capacity_days RENAME TO capacity_days_gone');
  try {
    C.note('starts'); C.queued(5); C.sample({ running: 1 }); C.peak(1); C.up(1);
    assert.deepEqual(C.days(), []);
  } finally { db.run('ALTER TABLE capacity_days_gone RENAME TO capacity_days'); }
});

test('the runtime counts: a start, a start refused for room, and the peak a start reaches between two samples', async () => {
  const [a, b, c] = [await addUser(), await addUser(), await addUser()];
  process.env.MAM_SANDBOX_MEM_BUDGET = '2g'; // two low-tier (1g) workspaces fit
  await R.ensure(a.id); await R.ensure(b.id);
  await assert.rejects(R.ensure(c.id), (e) => e.code === 'mam_host_full');
  await R.ensure(a.id); // already running: not a start
  const [d] = C.days();
  assert.deepEqual([d.starts, d.refused, d.running.peak, d.memMb.peak], [2, 1, 2, 2048]);
});

test('the runtime counts a start that waited in line for a start slot, and how long', async () => {
  const [a, b] = [await addUser(), await addUser()];
  Object.assign(process.env, { MAM_SANDBOX_START_PARALLEL: '1', MAM_SANDBOX_START_SETTLE_MS: '0' });
  let open; const gate = new Promise((r) => { open = r; });
  let held = false; // the first start parks in Docker until the test lets it go: the second one waits for the only slot
  fd.fail = (r) => { if (!held && r.method === 'POST' && /\/start$/.test(r.path)) { held = true; return { status: 204, delay: gate }; } return undefined; };
  const first = R.ensure(a.id);
  await new Promise((r) => setTimeout(r, 40));
  const second = R.ensure(b.id);
  await new Promise((r) => setTimeout(r, 60));
  open(); await first; await second;
  const [d] = C.days();
  assert.equal(d.queued.count, 1);
  assert.ok(d.queued.maxMs >= 40, `waited ${d.queued.maxMs} ms`);
  assert.equal(d.starts, 2);
});

test('the sweeper\'s sample: what runs, what it counts against the budget, and the time the host was up since the last tick', async () => {
  const [a, b] = [await addUser(), await addUser()];
  Object.assign(process.env, { MAM_SANDBOX_MEM_BUDGET: '6g', MAM_SANDBOX_MEM_PER: '450m' });
  const list = [{ uid: a.id }, { uid: b.id }];
  W.measure(list, clock); // the first tick has no "since": no time counted
  W.measure(list, clock + 300000);
  W.measure(null, clock + 600000); // the list could not be read: the time counts, no sample of 0 workspaces
  W.measure([], clock + 600000 + 3600000); // a tick that came late (the app was restarted) counts at most two intervals
  const [d] = C.days();
  assert.deepEqual(d.running, { peak: 2, mean: 1.33 });
  assert.deepEqual(d.memMb, { peak: 900, mean: 600, budget: 6144 });
  assert.equal(d.host.upMin, 5 + 5 + 10);
});

test('GET admin/capacity: the days for an admin, 403 for a member', async () => {
  const app = await makeApp();
  try {
    const adm = await addUser({ role: 'admin' }), mem = await addUser();
    C.note('starts'); C.sample({ running: 3, mem: 3 * GB, budget: 6 * GB, upS: 300 });
    const r = await client(app, await sessionFor(adm))('GET', '/api/bp/v1/admin/capacity?days=3');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.days.map((x) => [x.day, x.starts, x.running.peak, x.host.upMin]), [['2026-12-24', 1, 3, 5]]);
    assert.equal((await client(app, await sessionFor(mem))('GET', '/api/bp/v1/admin/capacity')).body.code, 'bp_feature_off');
  } finally { await app.close(); }
});
