// AUTO-SCALE ON, with FAKE hosts (docs/design/autoscale.md): two fake Docker engines (host 1 = the settings' endpoint, a second host that
// is a row or is MADE by a fake host module), a fake power driver and a fake clock. Placement, the two limits, the spend estimate, the
// one notice, a start that waits in line, the counters, and the sweeper's part. No cloud is called anywhere.
import { addUser, freshDb } from '../helpers.js';
import { startFakeDocker } from '../docker-fake.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.MAM_MODULES = 'none';
const db = await freshDb();
const M = await import('../../server/lib/modules.js');
M._resetModules();
const fd1 = await startFakeDocker();
const sock1 = process.env.MAM_DOCKER_HOST;
const fd2 = await startFakeDocker();
process.env.MAM_DOCKER_HOST = sock1; // host 1 is the settings' endpoint
// the fake host module: one slot whose host is the second fake engine
let slots, made, removed, prices;
M.hooks.on('hostPower', async () => 'pending');
M.hooks.on('hostSlots', () => slots);
M.hooks.on('hostCreate', async (slot, env, token) => { made.push([slot.slot, token]); if (slot.fail) throw new Error('InsufficientInstanceCapacity'); return { instance: `i-${slot.slot}`, dockerHost: slot.dockerHost, net: slot.net, size: 'small' }; });
M.hooks.on('hostRemove', async (h) => { removed.push([h.id, h.instance]); return 'shutting-down'; });
M.hooks.on('hostPrices', () => prices);
const R = await import('../../server/lib/runtime/index.js');
const D = await import('../../server/lib/runtime/docker.js');
const H = await import('../../server/lib/runtime/host.js');
const HS = await import('../../server/lib/runtime/hosts.js');
const W = await import('../../server/lib/sweep.js');
const C = await import('../../server/lib/capacity.js');
const A = await import('../../server/lib/autoscale.js');
const keep = { ...H._deps }, keepA = { ...A._deps }, keepC = { ...C._deps };
const ENVS = ['MAM_SANDBOX_AUTOSCALE', 'MAM_SANDBOX_HOSTS_MAX', 'MAM_SANDBOX_SPEND_MAX', 'MAM_SANDBOX_HOST_PRICE_HOUR', 'MAM_SANDBOX_HOST_PRICE_DISK_MONTH', 'MAM_SANDBOX_HOST_MEMBERS_MAX', 'MAM_SANDBOX_HOST_EMPTY_DAYS', 'MAM_SANDBOX_HOST_REMOVE',
  'MAM_SANDBOX_MEM_BUDGET', 'MAM_SANDBOX_MEM_PER', 'MAM_SANDBOX_START_PARALLEL', 'MAM_SANDBOX_START_SETTLE_MS', 'MAM_SANDBOX_HOST_INSTANCE', 'MAM_SANDBOX_HOST_IDLE_MIN'];
const T0 = Date.UTC(2026, 11, 16, 12, 0, 0); // the middle of a 31-day month: 372 hours are left
let clock, alive, calls, logs;
const SLOT = () => ({ slot: 's2', dockerHost: `unix://${fd2.sock}`, net: '10.202' });
beforeEach(async () => {
  await freshDb(); db.run('DELETE FROM member_hosts'); db.run('DELETE FROM hosts WHERE id != 1'); db.run('DELETE FROM capacity_days');
  db.run("UPDATE hosts SET power = '', size = '', up_month = '', up_s = 0, up_mark = 0, empty_since = 0 WHERE id = 1");
  db.run("DELETE FROM site_kv WHERE key LIKE 'sandbox_%' OR key = 'autoscale_notice'");
  for (const k of ENVS) delete process.env[k];
  Object.assign(process.env, { MAM_TIER_DEFAULT: 'low', MAM_SANDBOX_AUTOSCALE: '1', MAM_SANDBOX_MEM_BUDGET: '1g', MAM_SANDBOX_START_SETTLE_MS: '0' }); // one low-tier (1g) workspace per host
  fd1.reset(); fd2.reset(); R.resetCache(); H.reset(); W._resetMeasure(); A._reset();
  slots = [SLOT()]; made = []; removed = []; prices = undefined;
  clock = T0; alive = {}; calls = []; logs = [];
  const up = (h) => alive[h?.id ?? 1] ?? ((h?.id ?? 1) === 1);
  Object.assign(H._deps, keep, { ping: async (h) => up(h), power: async (act, h) => { calls.push(`${act} ${h?.id ?? 1}`); alive[h?.id ?? 1] = act === 'start'; }, now: () => clock, sleep: async (ms) => { clock += ms; }, log: () => {} });
  Object.assign(A._deps, keepA, { now: () => clock, log: (m) => logs.push(m) });
  C._deps.now = () => clock;
});
after(async () => { Object.assign(H._deps, keep); Object.assign(A._deps, keepA); Object.assign(C._deps, keepC); delete process.env.MAM_MODULES; M._resetModules(); db.run('DELETE FROM member_hosts'); db.run('DELETE FROM hosts WHERE id != 1'); await fd1.close(); await fd2.close(); });
const hostOfUser = (u) => HS.of(u.id).id;
const full = (e) => e.code === 'mam_host_full';
const second = (o = {}) => HS.add({ instance: 'i-two', docker_host: `unix://${fd2.sock}`, net: '10.201', slot: '', size: 'small', ...o });
const today = () => C.days(1)[0] || { refused: 0, starts: 0, queued: { count: 0 }, host: { starts: 0 } };

test('the settings: defaults from the environment, an admin\'s value wins and needs no restart, null goes back, a bad value is refused', () => {
  delete process.env.MAM_SANDBOX_AUTOSCALE;
  assert.deepEqual([A.enabled(), A.limits().hostsMax, A.limits().spendMax], [false, 1, 0], 'a stranger\'s install: off, one host, no ceiling');
  Object.assign(process.env, { MAM_SANDBOX_AUTOSCALE: '1', MAM_SANDBOX_HOSTS_MAX: '3', MAM_SANDBOX_SPEND_MAX: '1000' });
  assert.deepEqual([A.enabled(), A.limits().hostsMax, A.limits().spendMax, A.limits().spendMaxSet], [true, 3, 1000, false]);
  const l = A.setLimits({ on: false, hostsMax: 5, spendMax: 250.555 });
  assert.deepEqual([l.on, l.onSet, l.hostsMax, l.hostsMaxSet, l.spendMax, l.spendMaxSet, l.spendMaxDefault], [false, true, 5, true, 250.56, true, 1000]);
  assert.equal(A.enabled(), false, 'the admin\'s off wins over the environment\'s on');
  assert.deepEqual([A.setLimits({ on: null, hostsMax: null, spendMax: null }).hostsMax, A.limits().spendMax, A.enabled()], [3, 1000, true]);
  for (const bad of [{ hostsMax: 0 }, { hostsMax: 1.5 }, { hostsMax: '3' }, { spendMax: -1 }, { spendMax: '10' }, { spendMax: NaN }, { on: 'yes' }]) assert.throws(() => A.setLimits(bad), /whole number|dollars|on or off/);
  assert.equal(A.limits().hostsMax, 3, 'a refused value stored nothing');
});

test('placement among hosts that are up: the most free room wins, a member placed a moment ago counts, a member who has a host keeps it', async () => {
  const h2 = second(); alive[h2.id] = true;
  const [a, b, c] = [await addUser(), await addUser(), await addUser()];
  assert.equal((await R.ensure(a.id)).host, 'local', 'both empty: the first host');
  assert.equal((await R.ensure(b.id)).host, `h${h2.id}`, 'host 1 is full now: the other one');
  assert.deepEqual([[...fd1.containers.keys()], [...fd2.containers.keys()]], [[D.containerName(a.id)], [D.containerName(b.id)]]);
  await R.stop(a.id); await R.stop(b.id);
  HS.assign(c.id, h2.id); // c lives on host 2 already
  assert.equal((await R.ensure(c.id)).host, `h${h2.id}`);
  assert.equal((await R.ensure(a.id)).host, 'local', 'a keeps host 1 whatever room the other has');
  assert.deepEqual([hostOfUser(a), hostOfUser(b), hostOfUser(c)], [1, h2.id, h2.id]);
  assert.deepEqual(made, [], 'no host was made');
  // a burst: two first starts at once are not both sent to the host that looked emptiest
  await R.stop(a.id); await R.stop(c.id); R.resetCache();
  clock += 4 * 60000; // the members placed above are no longer "just placed"
  db.run('UPDATE hosts SET mem_budget = :m WHERE id = :id', { m: 2 * 1024 ** 3, id: h2.id }); // host 2 has room for two, host 1 for one
  const [d, e, f] = [await addUser(), await addUser(), await addUser()];
  const placed = await Promise.all([d, e, f].map((u) => A.place(u.id)));
  assert.deepEqual(placed.map((h) => h.id).sort(), [1, h2.id, h2.id].sort(), 'three first starts fill exactly the room there is');
});

test('MAM_SANDBOX_HOST_MEMBERS_MAX: a host with that many members takes no new one', async () => {
  const h2 = second(); alive[h2.id] = true;
  process.env.MAM_SANDBOX_HOST_MEMBERS_MAX = '1';
  delete process.env.MAM_SANDBOX_MEM_BUDGET; // room without end: only the member cap decides
  const [a, b, c] = [await addUser(), await addUser(), await addUser()];
  assert.deepEqual([(await A.place(a.id)).id, (await A.place(b.id)).id], [1, h2.id]);
  await assert.rejects(A.place(c.id), full);
  assert.equal(HS.placed(c.id), false, 'a refused member is not placed: the next try can land on a host added since');
});

test('a member whose home exists already (no row yet) is recorded where the home is, never placed away from it', async () => {
  const h2 = second(); alive[h2.id] = true;
  const a = await addUser(), b = await addUser();
  HS.assign(b.id, 1); await R.ensure(b.id); // host 1 is full: a new member would go to host 2
  db.setUserKv(a.id, D.KV_PROVISIONED, { runtime: 'docker', host: 'local', volume: D.volumeName(a.id), at: 1 });
  assert.equal((await A.place(a.id)).id, 1);
  const c = await addUser();
  db.setUserKv(c.id, D.KV_PROVISIONED, { runtime: 'docker', host: `h${h2.id}`, volume: D.volumeName(c.id), at: 1 });
  assert.equal((await A.place(c.id)).id, h2.id);
});

test('a STOPPED host is woken for a new member only inside a spend ceiling; with no ceiling set the pool adds nothing', async () => {
  const h2 = second(); alive[h2.id] = false;
  process.env.MAM_SANDBOX_HOSTS_MAX = '2';
  const [a, b] = [await addUser(), await addUser()];
  await R.ensure(a.id); // host 1 is full
  await assert.rejects(R.ensure(b.id), full);
  assert.equal(A.notice().reason, 'ceiling');
  assert.match(A.notice().text, /no spend ceiling is set/);
  assert.deepEqual([calls, made, HS.placed(b.id)], [[], [], false], 'nothing was started, nothing made, nobody placed');
  // a ceiling and a price: host 2 is chosen and b's own start wakes it
  process.env.MAM_SANDBOX_HOST_PRICE_HOUR = '0.10';
  A.setLimits({ spendMax: 1000 });
  assert.equal(A.notice(), null, 'a changed setting clears the notice');
  const t = await R.ensure(b.id);
  assert.deepEqual([t.status, t.host, calls], ['RUNNING', `h${h2.id}`, [`start ${h2.id}`]]);
  assert.deepEqual([...fd2.containers.keys()], [D.containerName(b.id)]);
  assert.equal(today().host.starts, 1);
});

test('host 1 stopped: a new member is placed there and their start wakes it, with no ceiling and whatever the ceiling says', async () => {
  process.env.MAM_SANDBOX_HOST_INSTANCE = 'i-one'; alive[1] = false;
  const a = await addUser();
  const t = await R.ensure(a.id);
  assert.deepEqual([t.status, t.host, calls], ['RUNNING', 'local', ['start 1']]);
  // a ceiling that is passed already never keeps host 1 down for the members who live on it
  await R.stop(a.id); alive[1] = false; H.reset(); calls.length = 0;
  process.env.MAM_SANDBOX_HOST_PRICE_HOUR = '5'; A.setLimits({ spendMax: 1 });
  assert.equal((await R.ensure(a.id)).status, 'RUNNING');
  assert.deepEqual(calls, ['start 1']);
});

test('a NEW host is made when no host has room: in a free slot, inside both limits; two first starts at once make ONE host and the second waits in line', async () => {
  Object.assign(process.env, { MAM_SANDBOX_HOSTS_MAX: '2', MAM_SANDBOX_SPEND_MAX: '1000', MAM_SANDBOX_HOST_PRICE_HOUR: '0.10', MAM_SANDBOX_HOST_PRICE_DISK_MONTH: '8', MAM_SANDBOX_START_PARALLEL: '1' });
  const [a, b, c, d] = [await addUser(), await addUser(), await addUser(), await addUser()];
  await R.ensure(a.id); // host 1 is full
  let open; const gate = new Promise((r) => { open = r; });
  fd2.fail = (r) => (r.method === 'POST' && /\/start$/.test(r.path) ? { status: 204, delay: gate } : undefined); // the new host starts its first workspace slowly
  const first = R.ensure(b.id);
  await new Promise((r) => setTimeout(r, 40));
  const h2 = HS.list().find((h) => h.id !== 1);
  assert.deepEqual([h2.instance, h2.slot, h2.docker_host, h2.net, h2.size], ['i-s2', 's2', `unix://${fd2.sock}`, '10.202', 'small']);
  assert.equal(made.length, 1); assert.match(made[0][1], /^mam-pool-s2-\d+$/, 'the token that makes a repeated call harmless');
  assert.deepEqual(calls, [`start ${h2.id}`], 'the member\'s own start brought the new host up');
  db.run('UPDATE hosts SET mem_budget = :m WHERE id = :id', { m: 2 * 1024 ** 3, id: h2.id }); // room for two there
  const secondStart = R.ensure(c.id); // placed on the host that was just made (no second host), then waits for its start slot
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(hostOfUser(c), h2.id);
  fd2.fail = null; open();
  const [tb, tc] = await Promise.all([first, secondStart]);
  assert.deepEqual([tb.host, tc.host, tc.status], [`h${h2.id}`, `h${h2.id}`, 'RUNNING']);
  assert.equal(made.length, 1, 'ONE host for the two of them');
  // the counters of the day: three starts, one waited in line, one host start, nobody refused
  const day = today();
  assert.deepEqual([day.starts, day.queued.count, day.host.starts, day.refused], [3, 1, 1, 0]);
  // the pool is at its limit of 2 hosts: the next new member is refused, and the admin is told ONCE
  await assert.rejects(R.ensure(d.id), full);
  await assert.rejects(R.ensure(d.id), full);
  assert.equal(A.notice().reason, 'hosts');
  assert.equal(logs.filter((m) => /at its limit of 2 host/.test(m)).length, 1, 'one notice for two refused starts');
  assert.equal(today().refused, 2, 'both are counted');
  assert.equal(made.length, 1);
});

test('the spend ceiling refuses a new host: the estimate is the month so far plus every host that is up staying up, plus the new one', async () => {
  Object.assign(process.env, { MAM_SANDBOX_HOSTS_MAX: '3', MAM_SANDBOX_HOST_PRICE_HOUR: 'small=0.10,0.20', MAM_SANDBOX_HOST_PRICE_DISK_MONTH: '8' });
  // host 1 (no size: 0.20 an hour) has been up 100 hours this month and is up now; 372 hours are left
  HS.power(1, true, Math.floor(T0 / 1000) - 360000); HS.power(1, true, Math.floor(T0 / 1000));
  const s = A.spend(Math.floor(T0 / 1000));
  assert.deepEqual([s.known, s.spent, s.projected, s.month], [true, 28, 102.4, '2026-12'], '100 h x 0.20 + 8 for its disks; then 372 h more at 0.20');
  // one more `small` host: 28 + (0.20 + 0.10) x 372 + 8 = 147.6
  A.setLimits({ spendMax: 147.59 });
  assert.deepEqual(A.mayAdd({ size: 'small', isNew: true }, Math.floor(T0 / 1000)), { ok: false, reason: 'spend' });
  slots[0].size = 'small'; // the slot says what size its host would be
  const [a, b] = [await addUser(), await addUser()];
  await R.ensure(a.id);
  await assert.rejects(R.ensure(b.id), full);
  await assert.rejects(R.ensure(b.id), full);
  assert.deepEqual([made, calls, HS.list().length], [[], [], 1], 'no host was made');
  assert.equal(A.notice().reason, 'spend'); assert.match(A.notice().text, /\$147\.59/);
  assert.equal(logs.filter((m) => /spend ceiling/.test(m)).length, 1);
  // raised by one cent in the admin's settings: in force at the next start, no restart
  A.setLimits({ spendMax: 147.6 });
  assert.equal(A.notice(), null);
  assert.equal((await R.ensure(b.id)).host.startsWith('h'), true);
  assert.equal(made.length, 1);
});

test('a ceiling without a price: the estimate cannot be made, so nothing is added; a host module\'s price is used where the settings have none', async () => {
  Object.assign(process.env, { MAM_SANDBOX_HOSTS_MAX: '2', MAM_SANDBOX_SPEND_MAX: '1000' });
  const [a, b] = [await addUser(), await addUser()];
  await R.ensure(a.id);
  await assert.rejects(R.ensure(b.id), full);
  assert.equal(A.notice().reason, 'price');
  assert.deepEqual(made, []);
  prices = { hour: { small: 0.1 }, diskMonth: 8 };
  assert.equal(A.prices().hourOf('small'), 0.1); assert.equal(A.prices().hourOf('other'), null); assert.equal(A.prices().diskMonth, 8);
  prices = { hour: 0.1, diskMonth: 8 };
  A.setLimits({ spendMax: 1000 });
  assert.equal((await R.ensure(b.id)).status, 'RUNNING');
});

test('no slot left, or a host that could not be made: refused with one notice that says why, and nobody is placed on a host that does not exist', async () => {
  Object.assign(process.env, { MAM_SANDBOX_HOSTS_MAX: '3', MAM_SANDBOX_SPEND_MAX: '1000', MAM_SANDBOX_HOST_PRICE_HOUR: '0.10' });
  const [a, b] = [await addUser(), await addUser()];
  await R.ensure(a.id);
  slots = [{ ...SLOT(), fail: true }];
  await assert.rejects(R.ensure(b.id), full);
  assert.equal(A.notice().reason, 'create'); assert.match(A.notice().text, /InsufficientInstanceCapacity/);
  assert.deepEqual([HS.list().length, HS.placed(b.id)], [1, false]);
  slots = [];
  A.setLimits({ hostsMax: 3 });
  await assert.rejects(R.ensure(b.id), full);
  assert.equal(A.notice().reason, 'slots');
  // a slot a host is in already is not free
  slots = [SLOT()];
  const h2 = second({ slot: 's2' }); alive[h2.id] = true; // a host is in that slot already, and it is full
  const c = await addUser(); HS.assign(c.id, h2.id); await R.ensure(c.id);
  A.setLimits({ hostsMax: 3 });
  await assert.rejects(R.ensure(b.id), full);
  assert.equal(A.notice().reason, 'slots');
  assert.deepEqual(made.map((m) => m[0]), ['s2'], 'only the failed attempt ever reached the host module');
});

test('a member who LIVES on a stopped further host: started inside the ceiling, refused past it, started when no ceiling or price can judge it', async () => {
  const h2 = second(); alive[h2.id] = false;
  const b = await addUser(); HS.assign(b.id, h2.id);
  Object.assign(process.env, { MAM_SANDBOX_HOST_PRICE_HOUR: '0.10' });
  HS.power(1, true, Math.floor(T0 / 1000));
  A.setLimits({ spendMax: 10 }); // 372 h x (0.10 + 0.10) is far past 10
  await assert.rejects(R.ensure(b.id), full);
  assert.equal(A.notice().reason, 'spend');
  assert.deepEqual(calls, [], 'the host was not started');
  A.setLimits({ spendMax: 100 });
  assert.equal((await R.ensure(b.id)).host, `h${h2.id}`);
  assert.deepEqual(calls, [`start ${h2.id}`]);
  // no ceiling set: the host exists and its member's home is on it, so it is started
  await R.stop(b.id); alive[h2.id] = false; H.reset(); calls.length = 0;
  A.setLimits({ spendMax: 0 });
  assert.equal((await R.ensure(b.id)).status, 'RUNNING');
  assert.deepEqual(calls, [`start ${h2.id}`]);
});

test('the sweeper\'s part: a host the pool made with no member for the empty time is reported, removed only when that is switched on; never host 1, never one with a member', async () => {
  process.env.MAM_SANDBOX_HOST_EMPTY_DAYS = '7';
  const h2 = second({ slot: 's2' }), h3 = second({ slot: 's3', instance: 'i-three' }), byHand = second({ slot: '', instance: 'i-hand' });
  alive[h2.id] = false; alive[h3.id] = false; alive[byHand.id] = false;
  const b = await addUser(); HS.assign(b.id, h3.id);
  db.run('UPDATE hosts SET empty_since = 0');
  assert.deepEqual(await A.tick(), { candidates: [], removed: [] });
  assert.ok(HS.byId(h2.id).empty_since > 0); assert.equal(HS.byId(h3.id).empty_since, 0, 'somebody lives there');
  clock += 8 * 86400000;
  const r = await A.tick();
  assert.deepEqual(r.candidates.map((c) => c.id), [h2.id], 'not host 1, not the host with a member, not a host made by hand (no slot)');
  assert.deepEqual([r.removed, removed], [[], []], 'reported only');
  assert.equal(logs.filter((m) => /candidates for removal/.test(m)).length, 1);
  await A.tick();
  assert.equal(logs.filter((m) => /candidates for removal/.test(m)).length, 1, 'reported once, not at every tick');
  process.env.MAM_SANDBOX_HOST_REMOVE = '1';
  assert.deepEqual((await A.tick()).removed, [h2.id]);
  assert.deepEqual(removed, [[h2.id, 'i-two']]);
  assert.equal(HS.byId(h2.id).state, 'removed');
  assert.deepEqual(HS.list().map((h) => h.id), [1, h3.id, byHand.id]);
  assert.equal(A.spend(Math.floor(clock / 1000)).hosts.some((h) => h.id === h2.id), false, 'a removed host that was never up costs nothing');
});

test('status: the settings, each host with its members, power and room, the month\'s spend and the notice', async () => {
  const h2 = second(); alive[h2.id] = false;
  Object.assign(process.env, { MAM_SANDBOX_HOST_PRICE_HOUR: '0.10', MAM_SANDBOX_SPEND_MAX: '1000', MAM_SANDBOX_HOSTS_MAX: '2' });
  const a = await addUser(); await R.ensure(a.id);
  await H.at(h2).ready();
  const s = await A.status();
  assert.deepEqual([s.limits.on, s.limits.hostsMax, s.limits.spendMax], [true, 2, 1000]);
  assert.deepEqual(s.hosts.map((h) => [h.id, h.instance, h.power, h.members, h.running, h.budgetMb]), [[1, 'local', 'always', 1, 1, 1024], [h2.id, 'i-two', 'down', 0, null, 1024]]);
  assert.deepEqual([s.spend.month, s.spend.known, s.notice], ['2026-12', true, null]);
});
