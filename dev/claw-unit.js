// claw-unit.js: pure-logic checks for B4 - the sweep decision rule, usage anchors, authz host parsing, session naming,
// exec sentinels. No server, no AWS. Prints PASS/FAIL lines; exit 1 on any failure.
import assert from 'node:assert/strict';
import { openDb, closeDb, run } from '../server/lib/db.js';
import { decide, sweep } from '../server/lib/sweep.js';
import { trackAnchors } from '../server/lib/usage.js';
import { authzHost } from '../server/lib/clawAuthz.js';
import { sessionFor } from '../server/lib/sandbox.js';
import { projectFromCwd } from '../server/lib/clawLive.js';

let fails = 0;
function t(name, fn) { try { fn(); console.log('PASS ' + name); } catch (e) { fails++; console.log('FAIL ' + name + ': ' + e.message); } }
const NOW = 100000, MIN = 60;
const base = { now: NOW, idleMin: 30, execOk: true };

t('decide: no sessions + old start -> stop', () => assert.equal(decide({ ...base, startedAt: NOW - 31 * MIN, sessions: [] }).action, 'stop'));
t('decide: no sessions + recent start -> keep', () => assert.equal(decide({ ...base, startedAt: NOW - 5 * MIN, sessions: [] }).action, 'kept'));
t('decide: recent activity -> keep', () => assert.equal(decide({ ...base, startedAt: NOW - 600 * MIN, sessions: [{ activity: NOW - 2 * MIN, attached: 0 }] }).action, 'kept'));
t('decide: newest of several sessions wins', () => {
  const d = decide({ ...base, startedAt: NOW - 600 * MIN, sessions: [{ activity: NOW - 90 * MIN, attached: 0 }, { activity: NOW - 1 * MIN, attached: 0 }] });
  assert.equal(d.action, 'kept'); assert.equal(d.idleS, 60);
});
t('decide: probe failure -> unknown (never stop)', () => assert.equal(decide({ ...base, startedAt: 0, sessions: null }).action, 'unknown'));
t('decide: attached but stale -> stop', () => assert.equal(decide({ ...base, startedAt: 0, sessions: [{ activity: NOW - 45 * MIN, attached: 2 }] }).action, 'stop'));
t('decide: idleMin 0 disables', () => assert.equal(decide({ ...base, idleMin: 0, startedAt: 0, sessions: [] }).action, 'kept'));
t('decide: no exec -> max(seen, start)', () => {
  assert.equal(decide({ ...base, execOk: false, startedAt: NOW - 90 * MIN, seen: NOW - 5 * MIN }).action, 'kept');
  assert.equal(decide({ ...base, execOk: false, startedAt: NOW - 90 * MIN, seen: NOW - 40 * MIN }).action, 'stop');
  assert.equal(decide({ ...base, execOk: false, startedAt: NOW - 90 * MIN }).action, 'stop');
});

openDb(':memory:');
run("INSERT INTO users (id, login, email, pass_hash, created_at) VALUES (7, 'u7', 'u7@x.test', 'x', 0)");
const tasks = [{ id: 'mam-sandbox-u7', uid: 7, status: 'RUNNING', startedAt: NOW - 5 * MIN }];
const kept = await sweep({ idleMin: 0, tasks, probe: async () => ({ execOk: true, sessions: [] }), now: NOW });
t('sweep(): idleMin 0 -> kept report', () => assert.deepEqual(kept.map((r) => r.action), ['kept']));
const unk = await sweep({ idleMin: 1, tasks, probe: async () => ({ execOk: true, sessions: null }), now: NOW });
t('sweep(): failed probe -> unknown report', () => assert.deepEqual(unk.map((r) => r.action), ['unknown']));
closeDb();

t('usage anchors: re-base on a utilization drop', () => {
  openDb(':memory:'); run("INSERT INTO users (id, login, email, pass_hash, created_at) VALUES (1, 'a', 'a@x.test', 'x', 0)");
  const mk = (u, reset) => ({ windows: { '7d': { utilization: u, reset } } });
  assert.deepEqual(trackAnchors(1, mk(0.5, 5000), 1000).anchors, {});
  const a = trackAnchors(1, mk(0.04, 5000), 2000).anchors;
  assert.equal(a['pool.7d'].rebased_from, 0.5); assert.equal(a['pool.7d'].rebased_at, 2000);
  const s = trackAnchors(1, mk(0.05, 9000), 3000).anchors; // reset moved with the old window still running
  assert.equal(s['pool.7d'].prev_reset, 5000);
  assert.deepEqual(trackAnchors(1, mk(0.01, 20000), 99999).anchors, {}); // rollover after the old window ended
  closeDb();
});
t('authzHost: ?host= wins, else first arg= of X-Original-URI', () => {
  assert.equal(authzHost({ query: { host: 'sandbox' }, headers: {} }), 'sandbox');
  assert.equal(authzHost({ query: {}, headers: { 'x-original-uri': '/claw/?arg=hostA&arg=proj' } }), 'hostA');
  assert.equal(authzHost({ query: {}, headers: {} }), '');
});
t('sessionFor: name rule', () => {
  const s = sessionFor('grp/my-proj');
  assert.equal(s.cwd, '/home/mam/projects/grp/my-proj'); assert.match(s.name, /^claude-grp-my-proj-[0-9a-f]{8}$/);
});
t('projectFromCwd', () => {
  assert.equal(projectFromCwd('/Users/a/development/g/p/'), 'g/p'); assert.equal(projectFromCwd('/home/mam/projects/p'), 'p'); assert.equal(projectFromCwd('/tmp'), '');
});
console.log(fails ? `${fails} unit FAILED` : 'unit ALL PASS');
process.exit(fails ? 1 : 0);
