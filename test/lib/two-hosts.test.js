// TWO workspace hosts (docs/design/autoscale.md): two fake Docker engines, host 1 = the settings' endpoint, host 2 = a row of the hosts
// table with its own endpoint and instance. Two members on different hosts start, are listed, exec'd into, swept and stopped each on
// their own host, and one host being stopped or unreachable never blocks or mislabels the other's members.
import { addUser, freshDb } from '../helpers.js';
import { startFakeDocker } from '../docker-fake.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

process.env.MAM_MODULES = 'none'; // the generic part alone: the only power driver is the one of this test
const db = await freshDb();
const M = await import('../../server/lib/modules.js');
M._resetModules();
const driven = [];
M.hooks.on('hostPower', async (action, env, host) => { driven.push([action, host?.id, host?.instance]); return 'pending'; });
const fd1 = await startFakeDocker();
const sock1 = process.env.MAM_DOCKER_HOST;
const fd2 = await startFakeDocker();
process.env.MAM_DOCKER_HOST = sock1; // host 1 is the settings' endpoint; host 2's is in its row
const R = await import('../../server/lib/runtime/index.js');
const D = await import('../../server/lib/runtime/docker.js');
const H = await import('../../server/lib/runtime/host.js');
const HS = await import('../../server/lib/runtime/hosts.js');
const W = await import('../../server/lib/sweep.js');
const X = await import('../../server/lib/exec.js');
const SM = await import('../../server/lib/storeMirror.js');
const { upstreamFor } = await import('../../server/lib/clawAuthz.js');
const keep = { ...H._deps }, keepMirror = { ...SM._deps };
const ENVS = ['MAM_SANDBOX_MEM_BUDGET', 'MAM_SANDBOX_MEM_PER', 'MAM_SANDBOX_START_PARALLEL', 'MAM_SANDBOX_START_SETTLE_MS', 'MAM_SANDBOX_HOST_INSTANCE', 'MAM_SANDBOX_HOST_IDLE_MIN', 'MAM_CHATD_PORT', 'MAM_STORE_MIRROR', 'MAM_CLAUDE_STORE'];
let a, b, h2, clock, alive, calls;
const fakes = () => ({ 1: fd1, 2: fd2 });
const on = (h) => fakes()[h === h2.id ? 2 : 1];
beforeEach(async () => {
  await freshDb(); db.run('DELETE FROM member_hosts'); db.run('DELETE FROM hosts WHERE id != 1'); db.run('DELETE FROM capacity_days');
  for (const k of ENVS) delete process.env[k];
  process.env.MAM_TIER_DEFAULT = 'low';
  fd1.reset(); fd2.reset(); R.resetCache(); H.reset(); W._resetMeasure(); driven.length = 0;
  h2 = HS.add({ instance: 'i-two', docker_host: `unix://${fd2.sock}`, net: '10.201', slot: 's2' });
  a = await addUser(); b = await addUser();
  HS.assign(a.id, 1); HS.assign(b.id, h2.id);
  clock = 1e12; alive = { 1: true, [h2.id]: true }; calls = [];
  Object.assign(H._deps, keep, { ping: async (h) => alive[h?.id ?? 1], power: async (act, h) => { calls.push([act, h?.id ?? 1]); alive[h?.id ?? 1] = act === 'start'; }, now: () => clock, sleep: async (ms) => { clock += ms; }, log: () => {} });
});
after(async () => { Object.assign(H._deps, keep); Object.assign(SM._deps, keepMirror); delete process.env.MAM_MODULES; M._resetModules(); db.run('DELETE FROM member_hosts'); db.run('DELETE FROM hosts WHERE id != 1'); await fd1.close(); await fd2.close(); });
const name = (u) => D.containerName(u.id);

test('two members on two hosts: each starts on their own host, is described with it, and both are listed', async () => {
  const ta = await R.ensure(a.id), tb = await R.ensure(b.id);
  assert.deepEqual([ta.status, ta.host, tb.status, tb.host], ['RUNNING', 'local', 'RUNNING', `h${h2.id}`]);
  assert.deepEqual([[...fd1.containers.keys()], [...fd2.containers.keys()]], [[name(a)], [name(b)]]);
  assert.deepEqual([[...fd1.volumes.keys()], [...fd2.volumes.keys()]], [[D.volumeName(a.id)], [D.volumeName(b.id)]], 'each home on its own host');
  assert.equal(db.getUserKv(a.id, '_mam_sandbox_provisioned').host, 'local');
  assert.equal(db.getUserKv(b.id, '_mam_sandbox_provisioned').host, `h${h2.id}`);
  const list = await R.running();
  assert.deepEqual(list.map((r) => [r.uid, r.host]).sort(), [[a.id, 1], [b.id, h2.id]]);
  assert.deepEqual(list.unreachable, []);
  assert.deepEqual((await R.runningOn(h2)).map((r) => r.uid), [b.id]);
  assert.equal(fd1.calls(new RegExp(name(b))).length, 0, 'host 1 was never asked about the member of host 2');
  assert.equal(fd2.calls(new RegExp(name(a))).length, 0);
  // the terminal's upstream is each member's own container address (the edge dials it: the address is in that host's slice)
  assert.equal(await upstreamFor(a.id, 'sandbox'), `${ta.address}:7681`);
  assert.equal(await upstreamFor(b.id, 'sandbox'), `${tb.address}:7681`);
  await R.stop(b.id);
  assert.deepEqual([fd1.containers.size, fd2.containers.size], [1, 0], 'a stop takes the member\'s own container, on their host');
  assert.deepEqual((await R.running()).map((r) => r.uid), [a.id]);
});

test('exec goes into the member\'s own workspace, on whichever host it runs', async () => {
  const seen = [];
  const agent = (ip) => new Promise((ok) => { const s = createServer((req, res) => { let t = ''; req.on('data', (c) => { t += c; }); req.on('end', () => { seen.push([ip, req.url, req.headers.authorization]); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true, code: 0, out: [`ran on ${ip}`] })); }); }); s.listen(0, ip, () => ok(s)); });
  const s1 = await agent('127.0.0.2');
  const port = s1.address().port;
  const s2 = await new Promise((ok) => { const s = createServer((req, res) => { req.resume(); req.on('end', () => { seen.push(['127.0.0.3', req.url]); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true, code: 0, out: ['ran on 127.0.0.3'] })); }); }); s.listen(port, '127.0.0.3', () => ok(s)); });
  try {
    process.env.MAM_CHATD_PORT = String(port);
    await R.ensure(a.id); await R.ensure(b.id);
    fd1.containers.get(name(a)).NetworkSettings.Networks['mam-sandbox'].IPAddress = '127.0.0.2';
    fd2.containers.get(name(b)).NetworkSettings.Networks['mam-sandbox'].IPAddress = '127.0.0.3';
    R.resetCache();
    assert.deepEqual((await X.exec('true', a.id)).out, ['ran on 127.0.0.2']);
    assert.deepEqual((await X.exec('true', b.id)).out, ['ran on 127.0.0.3']);
    assert.deepEqual(seen.map((x) => x[0]), ['127.0.0.2', '127.0.0.3']);
  } finally { s1.close(); s2.close(); }
});

test('the memory gate is per host: a full host refuses its own member, never the other host\'s; a host\'s own budget wins over the setting', async () => {
  const c = await addUser(), d = await addUser();
  HS.assign(c.id, h2.id); HS.assign(d.id, 1);
  process.env.MAM_SANDBOX_MEM_BUDGET = '1g'; // one low-tier (1g) workspace per host
  await R.ensure(a.id);
  await R.ensure(b.id); // host 2 has its own room: host 1 being full does not count against it
  await assert.rejects(R.ensure(c.id), (e) => e.code === 'mam_host_full');
  await assert.rejects(R.ensure(d.id), (e) => e.code === 'mam_host_full');
  db.run('UPDATE hosts SET mem_budget = :m WHERE id = :id', { m: 2 * 1024 ** 3, id: h2.id }); // a larger host 2
  assert.equal((await R.ensure(c.id)).status, 'RUNNING');
  await assert.rejects(R.ensure(d.id), (e) => e.code === 'mam_host_full', 'host 1 still goes by the setting');
  assert.equal(D.budgetOf(HS.byId(1)), 1024 ** 3);
  assert.equal(D.budgetOf(HS.byId(h2.id)), 2 * 1024 ** 3);
});

test('the start line is per host: a start parked on host 1 does not hold up a start on host 2', async () => {
  Object.assign(process.env, { MAM_SANDBOX_START_PARALLEL: '1', MAM_SANDBOX_START_SETTLE_MS: '0' });
  let open; const gate = new Promise((r) => { open = r; });
  fd1.fail = (r) => (r.method === 'POST' && /\/start$/.test(r.path) ? { status: 204, delay: gate } : undefined);
  const first = R.ensure(a.id);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal((await R.ensure(b.id)).status, 'RUNNING', 'host 2 started its member while host 1 was still busy');
  open(); await first;
  assert.equal((await import('../../server/lib/capacity.js')).days()[0].queued.count, 0, 'nobody waited in line');
});

test('a STOPPED host: its members read as not running and are never listed, the other host is untouched, and a look starts nothing', async () => {
  await R.ensure(a.id); await R.ensure(b.id);
  H.reset(); R.resetCache(); alive[h2.id] = false; calls.length = 0;
  assert.equal(await R.describe(b.id), null);
  assert.equal((await R.describe(a.id)).status, 'RUNNING');
  const list = await R.running();
  assert.deepEqual(list.map((r) => r.uid), [a.id]);
  assert.deepEqual(list.unreachable, [], 'stopped is not unreachable: it runs nothing');
  assert.equal(await R.stop(b.id), true);
  assert.deepEqual(calls, [], 'no power call for a look, a list or a stop');
  assert.equal(H.at(h2).status().state, 'down');
  // the member's next start starts THEIR host, and only theirs
  fd2.reset();
  assert.equal((await R.ensure(b.id)).status, 'RUNNING');
  assert.deepEqual(calls, [['start', h2.id]]);
  assert.deepEqual(driven, [], 'the test driver stands in for the hook here');
});

test('an UNREACHABLE host: the other host\'s members are still listed and reached; its own are an error, never "stopped"', async () => {
  await R.ensure(a.id); await R.ensure(b.id);
  R.resetCache();
  fd2.fail = () => 'close';
  const list = await R.running();
  assert.deepEqual(list.map((r) => [r.uid, r.host]), [[a.id, 1]]);
  assert.deepEqual(list.unreachable, [h2.id]);
  assert.equal((await R.describe(a.id, true)).status, 'RUNNING');
  await assert.rejects(R.describe(b.id, true), (e) => e.code === 'mam_docker_inspect');
  assert.equal(H.at(h2).status().state, 'unknown', 'host 2 is looked at again before anything is believed of it');
  assert.equal(H.at(HS.byId(1)).status().state, 'unknown', 'host 1 is not managed here: it has no state to lose');
  const c = await addUser(); HS.assign(c.id, 1);
  assert.equal((await R.ensure(c.id)).status, 'RUNNING', 'a start on host 1 goes through');
  // the other way round: host 1 gone, host 2 answering
  fd2.fail = null; fd1.fail = () => 'close'; R.resetCache(); alive[h2.id] = true;
  const other = await R.running();
  assert.deepEqual(other.map((r) => [r.uid, r.host]), [[b.id, h2.id]]);
  assert.deepEqual(other.unreachable, [1]);
  assert.equal((await R.describe(b.id, true)).status, 'RUNNING');
  // no host answers at all: the call fails, as it does with one host
  fd2.fail = () => 'close';
  await assert.rejects(R.running(), (e) => e.code === 'mam_docker_list');
});

test('the sweep stops each idle workspace on its own host; the idle stop of a HOST goes by that host\'s own workspaces', async () => {
  process.env.MAM_SANDBOX_HOST_INSTANCE = 'i-one'; // host 1 is power-managed too
  await R.ensure(a.id); await R.ensure(b.id);
  const r = await W.sweep({ idleMin: 1, execOk: false, now: Math.floor(Date.now() / 1000) + 3600, tasks: (await R.running()).filter((t) => t.uid === b.id) });
  assert.deepEqual(r.map((x) => [x.uid, x.action]), [[b.id, 'stopped']]);
  assert.deepEqual([fd1.containers.size, fd2.containers.size], [1, 0]);
  calls.length = 0;
  clock += 11 * 60000; // past the idle window: host 2 runs nothing, host 1 still runs a's workspace
  for (const p of await D.runningByHost()) await H.at(p.host).idleCheck(p.list ? p.list.length : null);
  assert.deepEqual(calls, [['stop', h2.id]]);
  assert.equal(H.at(h2).status().state, 'down');
  assert.equal(H.at(HS.byId(1)).status().state, 'up');
  assert.equal(HS.byId(h2.id).power, 'down'); assert.ok(HS.byId(h2.id).stopped_at > 0, 'the stop is in the host\'s row');
});

test('the power driver is told WHICH host: the hook gets the host with its instance; host 1 keeps the settings\' instance', async () => {
  process.env.MAM_SANDBOX_HOST_INSTANCE = 'i-one';
  H._deps.power = keep.power;
  assert.equal(await H.at(h2).power('stop'), 'pending');
  assert.equal(await H.power('stop'), 'pending');
  assert.deepEqual(driven, [['stop', h2.id, 'i-two'], ['stop', 1, 'i-one']]);
  assert.equal(H.managed(h2), true);
  assert.equal(H.managed({ id: 7, instance: 'local' }), false, 'a host with no instance of its own is not power-managed');
});

test('the stores reach every host: each host\'s volume is written on that host, a stopped one is skipped and synced when it comes up', async () => {
  const { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const root = mkdtempSync(join((await import('../helpers.js')).dir, 'store-'));
  mkdirSync(join(root, 'versions/2.1.3'), { recursive: true }); symlinkSync('versions/2.1.3', join(root, 'current'));
  Object.assign(process.env, { MAM_STORE_MIRROR: '1', MAM_CLAUDE_STORE: root });
  writeFileSync(join(root, 'x'), '');
  try {
    // the helper container itself runs on the host it is asked for
    fd2.logs = 'MIRROR claude=2.1.3 product=- disabled=0 \n';
    await D.runStoreHelper('true', [], { host: h2 });
    assert.equal(fd2.calls(/POST \/containers\/create\?name=mam-store/).length, 1);
    assert.equal(fd1.calls(/mam-store/).length, 0);
    // the mirror: one run per host, a record per host
    const ran = [];
    SM._deps.run = async (script, args, h) => { ran.push(h.id); return `MIRROR claude=${args[0]} product=${args[1]} disabled=${args[2]}\n`; };
    alive[h2.id] = false; H.reset();
    await SM.sync({ force: true, log: () => {} });
    assert.deepEqual(ran, [1], 'the stopped host is not started for it');
    assert.equal(db.getSiteKv('store_mirror').have.claude, '2.1.3');
    assert.equal(db.getSiteKv(`store_mirror_h${h2.id}`), null);
    alive[h2.id] = true; H.reset();
    await SM.sync({ force: true, only: h2.id, log: () => {} }); // what the host's "up" does
    assert.deepEqual(ran, [1, h2.id]);
    assert.equal(db.getSiteKv(`store_mirror_h${h2.id}`).have.claude, '2.1.3');
    assert.deepEqual(SM.status().hosts.map((x) => [x.host, x.have.claude]), [[h2.id, '2.1.3']]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('ONE host: nothing of the above shows - no host on a listed workspace, the plain list call, the marker says local', async () => {
  db.run('DELETE FROM member_hosts'); db.run('DELETE FROM hosts WHERE id != 1'); H.reset();
  const t = await R.ensure(a.id);
  assert.equal(t.host, 'local');
  assert.deepEqual(await R.running(), [{ id: name(a), uid: a.id, status: 'RUNNING', startedAt: fd1.containers.get(name(a)).Created }]);
  assert.equal(fd2.requests.length, 0);
  assert.equal(SM.status().hosts, undefined);
  assert.deepEqual(await R.images(), [{ name: 'mam-sandbox:latest', present: true }, ...(await R.images()).slice(1)]);
});

test('the image audit asks every host: missing on one host is missing (and says where); a stopped host is unknown, never missing', async () => {
  fd2.missingImages.add('mam-sandbox:latest');
  assert.deepEqual((await R.images())[0], { name: 'mam-sandbox:latest', present: false, missingOn: [h2.id] });
  H.reset(); alive[h2.id] = false;
  assert.deepEqual((await R.images())[0], { name: 'mam-sandbox:latest', present: true });
});
