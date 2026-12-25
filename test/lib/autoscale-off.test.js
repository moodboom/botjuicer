// AUTO-SCALE OFF = ONE HOST, AS BEFORE THE POOL (docs/design/autoscale.md). The scenarios of the host / runtime / sweep tests in one run
// (a power-managed host 1 that is down, a first start, a look, the memory gate refusing, the list, the idle sweep, the host's idle
// stop, a second start, a stop, the home removed), with the setting off. What it proves:
//   - the calls the Docker host and the power driver get are EXACTLY the recorded ones of the code of before placement existed (GOLDEN:
//     taken on the commit before lib/autoscale.js was wired into the runtime; a change here is a change for every one-host install)
//   - nothing decides by host: no placement hook is asked, no limit is read into a decision, every member is on host 1, no notice
//   - the same run with rows of FURTHER hosts lying in the table (a pool that was switched off again) still sends a new member to host 1
import { addUser, freshDb } from '../helpers.js';
import { startFakeDocker } from '../docker-fake.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.MAM_MODULES = 'none';
const db = await freshDb();
const M = await import('../../server/lib/modules.js');
M._resetModules();
const asked = [];
for (const hook of ['hostSlots', 'hostCreate', 'hostRemove', 'hostPrices']) M.hooks.on(hook, (...a) => { asked.push(hook); return hook === 'hostSlots' ? [{ slot: 's2', dockerHost: 'unix:///nowhere', net: '10.202' }] : hook === 'hostCreate' ? { instance: 'i-made' } : undefined; });
M.hooks.on('hostPower', async () => 'pending');
const fd = await startFakeDocker();
const R = await import('../../server/lib/runtime/index.js');
const D = await import('../../server/lib/runtime/docker.js');
const H = await import('../../server/lib/runtime/host.js');
const HS = await import('../../server/lib/runtime/hosts.js');
const W = await import('../../server/lib/sweep.js');
const A = await import('../../server/lib/autoscale.js');
const keep = { ...H._deps };
const ENVS = ['MAM_SANDBOX_AUTOSCALE', 'MAM_SANDBOX_HOSTS_MAX', 'MAM_SANDBOX_SPEND_MAX', 'MAM_SANDBOX_HOST_PRICE_HOUR', 'MAM_SANDBOX_MEM_BUDGET', 'MAM_SANDBOX_MEM_PER', 'MAM_SANDBOX_HOST_INSTANCE', 'MAM_SANDBOX_HOST_IDLE_MIN', 'MAM_SANDBOX_START_SETTLE_MS'];
let clock, alive;
beforeEach(async () => {
  await freshDb(); db.run('DELETE FROM member_hosts'); db.run('DELETE FROM hosts WHERE id != 1'); db.run('DELETE FROM capacity_days'); db.run("DELETE FROM site_kv WHERE key LIKE 'sandbox_%' OR key = 'autoscale_notice'");
  for (const k of ENVS) delete process.env[k];
  process.env.MAM_TIER_DEFAULT = 'low';
  fd.reset(); R.resetCache(); H.reset(); W._resetMeasure(); A._reset(); asked.length = 0;
  clock = 1e12; alive = false;
  Object.assign(H._deps, keep, { ping: async () => alive, power: async (act, h) => { fd.requests.push({ method: 'POWER', path: `${act} host ${h?.id ?? 1}` }); alive = act === 'start'; }, now: () => clock, sleep: async (ms) => { clock += ms; }, log: () => {} });
});
after(async () => { Object.assign(H._deps, keep); delete process.env.MAM_MODULES; M._resetModules(); db.run('DELETE FROM member_hosts'); db.run('DELETE FROM hosts WHERE id != 1'); await fd.close(); });

// The scenario -> everything the Docker host and the power driver were asked, in order, with the two members' ids written U and V.
async function scenario() {
  Object.assign(process.env, { MAM_SANDBOX_HOST_INSTANCE: 'i-one', MAM_SANDBOX_MEM_BUDGET: '1g', MAM_SANDBOX_START_SETTLE_MS: '0' });
  const u = await addUser(), v = await addUser();
  const out = [];
  const mark = (what) => {
    for (const r of fd.requests.splice(0)) out.push(`${r.method} ${r.path.replace(/\?filters=.*/, '?filters')}`.replaceAll(`u${u.id}`, 'uU').replaceAll(`u${v.id}`, 'uV'));
    out.push(`-- ${what}`);
  };
  assert.equal(await R.describe(u.id, true), null); mark('a look at a stopped host starts nothing');
  assert.equal((await R.ensure(u.id)).status, 'RUNNING'); mark('first start: the host is started, the home made, the workspace started');
  assert.equal((await R.describe(u.id, true)).host, 'local'); mark('a look');
  await assert.rejects(R.ensure(v.id), (e) => e.code === 'mam_host_full'); mark('the memory gate refuses the second member');
  assert.deepEqual((await R.running()).map((r) => r.uid), [u.id]); mark('the list');
  const swept = await W.sweep({ idleMin: 1, execOk: false, now: Math.floor(Date.now() / 1000) + 3600 });
  assert.deepEqual(swept.map((x) => x.action), ['stopped']); mark('the idle sweep stops the workspace');
  clock += 11 * 60000;
  for (const p of await D.runningByHost()) await H.at(p.host).idleCheck(p.list ? p.list.length : null);
  mark('the idle host is stopped');
  assert.equal((await R.ensure(v.id)).status, 'RUNNING'); mark('the second member starts on the same host');
  await R.stop(v.id); mark('a stop');
  await R.destroyHome(u.id); mark('a home removed');
  return { out, u, v };
}

const GOLDEN = [
  '-- a look at a stopped host starts nothing',
  'POWER start host 1',
  'GET /containers/mam-sandbox-uU/json',
  'GET /containers/json?filters',
  'POST /volumes/create',
  'POST /containers/create?name=mam-sandbox-uU',
  'POST /containers/mam-sandbox-uU/start',
  'GET /containers/mam-sandbox-uU/json',
  '-- first start: the host is started, the home made, the workspace started',
  'GET /containers/mam-sandbox-uU/json',
  '-- a look',
  'GET /containers/mam-sandbox-uV/json',
  'GET /containers/json?filters',
  '-- the memory gate refuses the second member',
  'GET /containers/json?filters',
  '-- the list',
  'GET /containers/json?filters',
  'DELETE /containers/mam-sandbox-uU?force=true',
  '-- the idle sweep stops the workspace',
  'GET /containers/json?filters',
  'POWER stop host 1',
  '-- the idle host is stopped',
  'POWER start host 1',
  'GET /containers/mam-sandbox-uV/json',
  'GET /containers/json?filters',
  'POST /volumes/create',
  'POST /containers/create?name=mam-sandbox-uV',
  'POST /containers/mam-sandbox-uV/start',
  'GET /containers/mam-sandbox-uV/json',
  '-- the second member starts on the same host',
  'DELETE /containers/mam-sandbox-uV?force=true',
  '-- a stop',
  'DELETE /containers/mam-sandbox-uU?force=true',
  '-- a home removed',
];

test('auto-scale off: the calls of every scenario are exactly those of before the pool, every member is on host 1, nothing was asked or decided', async () => {
  const { out, u, v } = await scenario();
  if (process.env.PRINT_GOLDEN) console.log(JSON.stringify(out, null, 1));
  assert.deepEqual(out, GOLDEN);
  assert.deepEqual(asked, [], 'no placement hook was asked');
  assert.deepEqual(db.all('SELECT user_id, host_id FROM member_hosts ORDER BY user_id').map((r) => [r.user_id, r.host_id]), [[u.id, 1], [v.id, 1]]);
  assert.equal(HS.list().length, 1, 'no host was made');
  assert.equal(A.notice(), null);
  assert.equal(await A.tick(), null, 'the sweeper\'s part does nothing');
  assert.equal(A.enabled(), false);
});

test('auto-scale off with limits set and further hosts in the table: still exactly the same calls, a new member still goes to host 1', async () => {
  Object.assign(process.env, { MAM_SANDBOX_HOSTS_MAX: '5', MAM_SANDBOX_SPEND_MAX: '1000', MAM_SANDBOX_HOST_PRICE_HOUR: '0.08' });
  A.setLimits({ hostsMax: 4, spendMax: 500 });
  const h2 = HS.add({ instance: '', docker_host: 'unix:///nowhere', net: '10.201', slot: 's2' }); // an unmanaged, empty further host: never asked
  const { out, u, v } = await scenario();
  assert.deepEqual(out, GOLDEN);
  assert.deepEqual(asked, []);
  assert.deepEqual(db.all('SELECT user_id, host_id FROM member_hosts ORDER BY user_id').map((r) => [r.user_id, r.host_id]), [[u.id, 1], [v.id, 1]]);
  assert.equal(HS.memberCounts()[h2.id], undefined);
});
