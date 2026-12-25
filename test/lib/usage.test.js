import { addUser, freshDb } from '../helpers.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const { trackAnchors } = await import('../../server/lib/usage.js');
let u;
beforeEach(async () => { await freshDb(); u = await addUser(); });
const mk = (util, reset, extra = {}) => ({ windows: { '7d': { utilization: util, reset } }, ...extra });
const stored = () => db.getUserKv(u.id, 'bp_usage_anchors', {});

test('the first reading is stored and exposes no events; anchors is {} and the payload is mutated in place', () => {
  const r = mk(0.5, 5000);
  assert.equal(trackAnchors(u.id, r, 1000), r);
  assert.deepEqual(r.anchors, {});
  assert.deepEqual(stored()['pool.7d'], { reset: 5000, util: 0.5, at: 1000 });
});

test('a utilization drop beyond jitter with the same reset is a re-base', () => {
  trackAnchors(u.id, mk(0.5, 5000), 1000);
  const a = trackAnchors(u.id, mk(0.04, 5000), 2000).anchors;
  assert.deepEqual(a['pool.7d'], { rebased_at: 2000, rebased_from: 0.5 });
});

test('a drop within 0.02 jitter is not a re-base; rising utilization is not either', () => {
  trackAnchors(u.id, mk(0.5, 5000), 1000);
  assert.deepEqual(trackAnchors(u.id, mk(0.49, 5000), 2000).anchors, {});
  assert.deepEqual(trackAnchors(u.id, mk(0.9, 5000), 3000).anchors, {});
});

test('re-base events persist across later same-window readings', () => {
  trackAnchors(u.id, mk(0.5, 5000), 1000);
  trackAnchors(u.id, mk(0.04, 5000), 2000);
  const a = trackAnchors(u.id, mk(0.06, 5000), 3000).anchors;
  assert.equal(a['pool.7d'].rebased_from, 0.5);
});

test('reset moved while the old window had >60 s left is a boundary shift', () => {
  trackAnchors(u.id, mk(0.5, 5000), 1000);
  const a = trackAnchors(u.id, mk(0.05, 9000), 3000).anchors;
  assert.deepEqual(a['pool.7d'], { shifted_at: 3000, prev_reset: 5000 });
});

test('reset moved after the old window ended is a normal rollover: events clear', () => {
  trackAnchors(u.id, mk(0.5, 5000), 1000);
  trackAnchors(u.id, mk(0.04, 5000), 2000);
  assert.deepEqual(trackAnchors(u.id, mk(0.01, 20000), 99999).anchors, {});
  assert.equal(stored()['pool.7d'].rebased_at, undefined);
});

test('resets within 60 s of each other count as the same window (header jitter)', () => {
  trackAnchors(u.id, mk(0.5, 5000), 1000);
  assert.deepEqual(trackAnchors(u.id, mk(0.5, 5030), 1500).anchors, {});
});

test('tier windows are keyed "<tier>.<win>" alongside pool windows', () => {
  const r = { windows: { '5h': { utilization: 0.1, reset: 100 } }, tiers: { opus: { windows: { '7d': { utilization: 0.2, reset: 200 } } } } };
  trackAnchors(u.id, r, 10);
  assert.deepEqual(Object.keys(stored()).sort(), ['opus.7d', 'pool.5h']);
});

test('windows without numeric utilization/reset, and non-object payload parts, are skipped', () => {
  const r = { windows: { a: { utilization: 'x', reset: 1 }, b: { utilization: 1 }, c: null, d: { utilization: '', reset: 5 }, e: { utilization: '0.3', reset: '50' } }, tiers: { t: null, u: { windows: 5 } } };
  trackAnchors(u.id, r, 10);
  assert.deepEqual(Object.keys(stored()), ['pool.e']);
  assert.deepEqual(stored()['pool.e'], { reset: 50, util: 0.3, at: 10 });
  trackAnchors(u.id, { windows: [1, 2] }, 11);
  trackAnchors(u.id, {}, 12);
});

test('a corrupt stored anchors value is replaced, not fatal', () => {
  db.setUserKv(u.id, 'bp_usage_anchors', 'garbage');
  trackAnchors(u.id, mk(0.2, 100), 5);
  assert.deepEqual(Object.keys(stored()), ['pool.7d']);
});

test('anchors are per user', async () => {
  const other = await addUser();
  trackAnchors(u.id, mk(0.5, 5000), 1000);
  assert.deepEqual(db.getUserKv(other.id, 'bp_usage_anchors', {}), {});
});

test('default now is the wall clock', () => {
  const r = trackAnchors(u.id, mk(0.5, 5000));
  assert.ok(Math.abs(stored()['pool.7d'].at - Date.now() / 1000) < 5);
  assert.ok(r.anchors);
});
