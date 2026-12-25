import { addUser, freshDb } from '../helpers.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
await freshDb();
const N = await import('../../server/lib/netuse.js');
const { setTier } = await import('../../server/lib/tiers.js');
const { startFailure } = await import('../../server/lib/exec.js');
const T0 = Date.UTC(2026, 11, 18, 12) / 1000; // 2026-12-18
const G = 1073741824;
let u;
beforeEach(async () => { await freshDb(); u = await addUser(); delete process.env.MAM_TIERS; });

test('account: first sight counts the whole counter; unchanged adds nothing; growth adds the delta', () => {
  let s = N.account(null, { now: T0, counter: 500, cid: 'c1' });
  assert.deepEqual(s, { month: '2026-12', bytes: 500, cid: 'c1', last: 500 });
  s = N.account(s, { now: T0 + 300, counter: 500, cid: 'c1' });
  assert.equal(s.bytes, 500);
  s = N.account(s, { now: T0 + 600, counter: 1700, cid: 'c1' });
  assert.deepEqual(s, { month: '2026-12', bytes: 1700, cid: 'c1', last: 1700 });
});
test('account: a restart (new cid, or the counter went down) adds the counter itself', () => {
  const s0 = { month: '2026-12', bytes: 1000, cid: 'c1', last: 900 };
  assert.deepEqual(N.account(s0, { now: T0, counter: 40, cid: 'c2' }), { month: '2026-12', bytes: 1040, cid: 'c2', last: 40 });
  assert.equal(N.account(s0, { now: T0, counter: 100, cid: 'c1' }).bytes, 1100); // same cid, counter < last
  assert.equal(N.account(s0, { now: T0, counter: 'junk', cid: 'c1' }).bytes, 1000 + 0);
});
test('account: a new month starts from zero (the delta since the last pass counts in the new month)', () => {
  const dec = { month: '2026-12', bytes: 9e9, cid: 'c1', last: 1000 };
  const jan = Date.UTC(2027, 0, 1, 0, 3) / 1000;
  assert.deepEqual(N.account(dec, { now: jan, counter: 1300, cid: 'c1' }), { month: '2027-01', bytes: 300, cid: 'c1', last: 1300 });
  assert.equal(N.usedBytes(dec, jan), 0);
  assert.equal(N.usedBytes(dec, T0), 9e9);
});
test('record / overAllowance: low = 150g; past it is over, a new month is not; unlimited is never over; reset zeroes', () => {
  assert.equal(N.allowanceOf(u.id), 150 * G);
  N.record(u.id, { counter: 150 * G, cid: 'a', now: T0 });
  assert.equal(N.overAllowance(u.id, T0), false); // exactly at it
  N.record(u.id, { counter: 150 * G + 1, cid: 'a', now: T0 + 60 });
  assert.equal(N.overAllowance(u.id, T0 + 60), true);
  assert.equal(N.overAllowance(u.id, Date.UTC(2027, 0, 2) / 1000), false);
  N.reset(u.id, T0 + 120);
  assert.equal(N.usedBy(u.id, T0 + 120), 0);
  assert.equal(N.overAllowance(u.id, T0 + 120), false);
  N.record(u.id, { counter: 100 * G, cid: 'b', now: T0 + 180 });
  setTier(u.id, 'unlimited');
  assert.equal(N.allowanceOf(u.id), 0);
  assert.equal(N.overAllowance(u.id, T0 + 180), false);
});
test('human sizes; the refused start says so with the support address (mam_net_used)', () => {
  assert.equal(N.human(0), '0 B');
  assert.equal(N.human(1536), '1.50 KB');
  assert.equal(N.human(50 * G), '50.00 GB');
  const e = startFailure(Object.assign(new Error('x'), { code: 'mam_net_used' }));
  assert.equal(e.code, 'mam_net_used');
  assert.equal(e.statusCode, 422);
  assert.equal(e.message, "This month's network allowance is used up. It starts again on the 1st.", 'no support address set: none is named');
  process.env.MAM_SUPPORT_EMAIL = 'help@example.test';
  try { assert.equal(startFailure(Object.assign(new Error('x'), { code: 'mam_net_used' })).message, "This month's network allowance is used up. It starts again on the 1st. Write to help@example.test if you need more."); } finally { delete process.env.MAM_SUPPORT_EMAIL; }
});
