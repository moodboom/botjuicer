import { addUser, freshDb } from '../helpers.js';
import { test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
const db = await freshDb();
const T = await import('../../server/lib/tiers.js');
let u;
beforeEach(async () => { await freshDb(); u = await addUser(); delete process.env.MAM_TIERS; process.env.MAM_TIER_DEFAULT = 'low'; }); // low = what a site with plans sets; unset is covered below

test('bytes parses k/m/g suffixes, plain numbers, decimals; junk and empty are 0', () => {
  assert.deepEqual(['512m', '2g', '1G', '64k', '100', '1.5g', '2gb', ' 3 m '].map(T.bytes), [512 * 1048576, 2 * 1073741824, 1073741824, 65536, 100, 1.5 * 1073741824, 2 * 1073741824, 3 * 1048576]);
  assert.deepEqual(['', 'abc', undefined, null, '-1', '2x', '1.g'].map(T.bytes), [0, 0, 0, 0, 0, 0, 0]);
  assert.equal(T.bytes(1024), 1024);
});

test('built-in tiers: low, med, high', () => {
  const t = T.tiers();
  assert.deepEqual(Object.keys(t), ['low', 'med', 'high', 'unlimited']);
  assert.deepEqual(t.low, { memory: '1g', cpus: 1, pids: 512, storage: '2g', maxSessions: 2, idle: 30, attach: '6m', media: '25m', maxTodos: 50, maxProjects: 3, machines: 5, seats: 1, jobs: 2, jobMinInterval: 60, jobTimeout: 10, mailRecipients: 5, mailAttach: '10m', netMonth: '150g' });
  assert.equal(t.high.maxSessions, 8);
  assert.deepEqual([t.med.attach, t.med.media, t.high.attach, t.high.media, t.unlimited.attach, t.unlimited.media], ['25m', '50m', '100m', '100m', 0, 0]);
});

test('MAM_TIERS overrides built-ins field by field, adds new tiers on top of low, and a null value is ignored', () => {
  process.env.MAM_TIERS = JSON.stringify({ med: { memory: '3g' }, pro: { cpus: 8, maxSessions: 20 } });
  const t = T.tiers();
  assert.deepEqual(t.med, { memory: '3g', cpus: 2, pids: 1024, storage: '5g', maxSessions: 4, idle: 120, attach: '25m', media: '50m', maxTodos: 500, maxProjects: 10, machines: 5, seats: 1, jobs: 10, jobMinInterval: 15, jobTimeout: 30, mailPerDay: 50, mailRecipients: 5, mailAttach: '10m', netMonth: '300g' });
  assert.deepEqual(t.pro, { memory: '1g', cpus: 8, pids: 512, storage: '2g', maxSessions: 20, idle: 30, attach: '6m', media: '25m', maxTodos: 50, maxProjects: 3, machines: 5, seats: 1, jobs: 2, jobMinInterval: 60, jobTimeout: 10, mailRecipients: 5, mailAttach: '10m', netMonth: '150g' });
  assert.equal(t.low.memory, '1g');
  process.env.MAM_TIERS = 'null';
  assert.deepEqual(Object.keys(T.tiers()), ['low', 'med', 'high', 'unlimited']);
});

test('bad MAM_TIERS JSON falls back to the built-ins and warns exactly once', () => {
  const err = mock.method(console, 'error', () => {});
  try {
    process.env.MAM_TIERS = '{nope';
    assert.deepEqual(Object.keys(T.tiers()), ['low', 'med', 'high', 'unlimited']);
    T.tiers();
    assert.equal(err.mock.calls.length, 1);
    assert.match(String(err.mock.calls[0].arguments[0]), /MAM_TIERS is not valid JSON/);
  } finally { err.mock.restore(); }
});

test('defaultTier: unset = unlimited (a self-hosted install); MAM_TIER_DEFAULT when known; a set but unknown name = low', () => {
  assert.equal(T.defaultTier(), 'low');
  delete process.env.MAM_TIER_DEFAULT;
  assert.equal(T.defaultTier(), 'unlimited');
  process.env.MAM_TIER_DEFAULT = '';
  assert.equal(T.defaultTier(), 'unlimited');
  process.env.MAM_TIER_DEFAULT = 'high';
  assert.equal(T.defaultTier(), 'high');
  process.env.MAM_TIER_DEFAULT = 'bogus';
  assert.equal(T.defaultTier(), 'low');
  process.env.MAM_TIERS = '{"team":{}}'; process.env.MAM_TIER_DEFAULT = 'team';
  assert.equal(T.defaultTier(), 'team');
});

test('tierOf: none = default, stored = that tier, unknown stored = default; values normalized', () => {
  assert.deepEqual(T.tierOf(u.id), { name: 'low', memory: 1073741824, cpus: 1, pids: 512, storage: 2147483648, maxSessions: 2, idle: 30, attach: 6 * 1048576, media: 25 * 1048576, maxTodos: 50, maxProjects: 3, machines: 5, seats: 1, jobs: 2, jobMinInterval: 60, jobTimeout: 10, mailPerDay: null, mailRecipients: 5, mailAttach: 10 * 1048576, netMonth: 150 * 1073741824 });
  process.env.MAM_TIER_DEFAULT = 'med';
  assert.equal(T.tierOf(u.id).name, 'med');
  db.setUserKv(u.id, T.KV_TIER, 'high');
  assert.deepEqual(T.tierOf(u.id), { name: 'high', memory: 4 * 1073741824, cpus: 2, pids: 2048, storage: 10 * 1073741824, maxSessions: 8, idle: 480, attach: 100 * 1048576, media: 100 * 1048576, maxTodos: 5000, maxProjects: 50, machines: 5, seats: 2, jobs: 50, jobMinInterval: 5, jobTimeout: 60, mailPerDay: 500, mailRecipients: 20, mailAttach: 25 * 1048576, netMonth: 600 * 1073741824 });
  db.setUserKv(u.id, T.KV_TIER, 'gone');
  assert.equal(T.tierOf(u.id).name, 'med');
});

test('tierOf: junk fields fall back (memory 1g, cpus 1, pids 512, maxSessions 1, idle 30, storage 0 = unlimited); an explicit 0 stays 0 (no limit)', () => {
  process.env.MAM_TIERS = JSON.stringify({ odd: { memory: 'x', cpus: -2, pids: 'y', storage: 'z', maxSessions: 'n', idle: 'q', attach: 'w', media: -1, maxTodos: 'many', maxProjects: 'x' }, frac: { cpus: 0.5, pids: 99.9, maxSessions: 2.7 }, free: { memory: 0, cpus: '0', pids: 0, storage: 0, maxSessions: 0, idle: 0, attach: 0, media: '0', maxTodos: 0, maxProjects: '0' } });
  db.setUserKv(u.id, T.KV_TIER, 'odd');
  assert.deepEqual(T.tierOf(u.id), { name: 'odd', memory: 1073741824, cpus: 1, pids: 512, storage: 0, maxSessions: 1, idle: 30, attach: 6 * 1048576, media: 25 * 1048576, maxTodos: 50, maxProjects: 3, machines: 5, seats: 1, jobs: 2, jobMinInterval: 60, jobTimeout: 10, mailPerDay: null, mailRecipients: 5, mailAttach: 10 * 1048576, netMonth: 150 * 1073741824 });
  db.setUserKv(u.id, T.KV_TIER, 'free');
  assert.deepEqual(T.tierOf(u.id), { name: 'free', memory: 0, cpus: 0, pids: 0, storage: 0, maxSessions: 0, idle: 0, attach: 0, media: 0, maxTodos: 0, maxProjects: 0, machines: 5, seats: 1, jobs: 2, jobMinInterval: 60, jobTimeout: 10, mailPerDay: null, mailRecipients: 5, mailAttach: 10 * 1048576, netMonth: 150 * 1073741824 });
  db.setUserKv(u.id, T.KV_TIER, 'frac');
  const f = T.tierOf(u.id);
  assert.deepEqual([f.cpus, f.pids, f.maxSessions], [0.5, 99, 2]);
});

test('setTier: sets, returns the tier, clears with an empty name, throws on unknown without changing anything', () => {
  assert.equal(T.setTier(u.id, 'med').name, 'med');
  assert.equal(db.getUserKv(u.id, T.KV_TIER), 'med');
  assert.throws(() => T.setTier(u.id, 'huge'), /unknown tier huge \(known: low, med, high, unlimited\)/);
  assert.equal(db.getUserKv(u.id, T.KV_TIER), 'med');
  assert.equal(T.setTier(u.id, '').name, 'low');
  assert.equal(db.getUserKv(u.id, T.KV_TIER, null), null);
});

test('tiers 2026-11-08: unlimited is all zeros (no limit, never hibernates); small/medium/large are aliases everywhere', async () => {
  assert.deepEqual(T.tierOf(u.id), { ...T.tierOf(u.id), idle: 30 });
  db.setUserKv(u.id, T.KV_TIER, 'unlimited');
  assert.deepEqual(T.tierOf(u.id), { name: 'unlimited', memory: 0, cpus: 0, pids: 0, storage: 0, maxSessions: 0, idle: 0, attach: 0, media: 0, maxTodos: 0, maxProjects: 0, machines: 0, seats: 0, jobs: 0, jobMinInterval: 0, jobTimeout: 0, mailPerDay: 0, mailRecipients: 0, mailAttach: 0, netMonth: 0 });
  db.setUserKv(u.id, T.KV_TIER, 'large'); // a member stored before the rename
  assert.equal(T.tierOf(u.id).name, 'high');
  assert.equal(T.setTier(u.id, 'medium').name, 'med');
  assert.equal(db.getUserKv(u.id, T.KV_TIER), 'med');
  process.env.MAM_TIERS = JSON.stringify({ small: { idle: 5 } }); // an operator's old-name override lands on low
  assert.equal(T.tiers().low.idle, 5);
  assert.equal(T.setTier(u.id, 'small').idle, 5);
  process.env.MAM_TIER_DEFAULT = 'large';
  assert.equal(T.defaultTier(), 'high');
  delete process.env.MAM_TIERS; delete process.env.MAM_TIER_DEFAULT;
});
