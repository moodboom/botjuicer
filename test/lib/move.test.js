// MOVING A MEMBER between two workspace hosts (server/lib/move.js; docs/design/autoscale.md "Moving a member"): two fake Docker engines
// in homes mode, host 1 = the settings' endpoint, host 2 = a row. A move end to end, every point it can fail at, the lock that makes a
// start wait, the undo, the kept home and its sweep, and every "never" of the rebalance rule.
import { addUser, freshDb } from '../helpers.js';
import { startFakeDocker } from '../docker-fake.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

process.env.MAM_MODULES = 'none';
const db = await freshDb();
const M = await import('../../server/lib/modules.js');
M._resetModules();
M.hooks.on('hostPower', async () => 'pending');
const fd1 = await startFakeDocker();
const sock1 = process.env.MAM_DOCKER_HOST;
const fd2 = await startFakeDocker();
process.env.MAM_DOCKER_HOST = sock1;
const R = await import('../../server/lib/runtime/index.js');
const D = await import('../../server/lib/runtime/docker.js');
const H = await import('../../server/lib/runtime/host.js');
const HS = await import('../../server/lib/runtime/hosts.js');
const C = await import('../../server/lib/capacity.js');
const A = await import('../../server/lib/autoscale.js');
const W = await import('../../server/lib/sweep.js');
const MV = await import('../../server/lib/move.js');
const CP = await import('../../server/lib/runtime/copy.js');
const keep = { ...H._deps }, keepMv = { ...MV._deps }, keepGate = { ...D._move };
const ENVS = ['MAM_SANDBOX_AUTOSCALE', 'MAM_SANDBOX_REBALANCE', 'MAM_SANDBOX_MOVES_DAY', 'MAM_SANDBOX_MOVE_KEEP_H', 'MAM_SANDBOX_MEM_BUDGET', 'MAM_SANDBOX_MEM_PER', 'MAM_SANDBOX_HOST_MEMBERS_MAX', 'MAM_SANDBOX_HOST_INSTANCE', 'MAM_SANDBOX_START_SETTLE_MS'];
let a, h2, alive, powered, logs, ahead;
const key = (u) => `u${u.id}`;
const nowS = () => Math.floor(Date.now() / 1000);
const DAY = 86400;
beforeEach(async () => {
  await freshDb();
  for (const t of ['member_moves', 'member_hosts', 'capacity_days']) db.run(`DELETE FROM ${t}`);
  db.run('DELETE FROM hosts WHERE id != 1'); db.run('UPDATE hosts SET refused_at = 0 WHERE id = 1');
  db.run("DELETE FROM site_kv WHERE key LIKE 'sandbox_%' OR key = 'autoscale_notice'");
  for (const k of ENVS) delete process.env[k];
  Object.assign(process.env, { MAM_TIER_DEFAULT: 'low', MAM_SANDBOX_HOMES: '/srv/homes', MAM_SANDBOX_HOMES_DEVICE: '/dev/sdz1', MAM_SANDBOX_START_SETTLE_MS: '0' });
  fd1.reset(); fd2.reset(); R.resetCache(); H.reset(); W._resetMeasure(); A._reset(); MV._reset();
  h2 = HS.add({ instance: 'i-two', docker_host: `unix://${fd2.sock}`, net: '10.201', slot: '' });
  a = await addUser();
  HS.assign(a.id, 1);
  alive = { 1: true, [h2.id]: true }; powered = []; logs = []; ahead = 0;
  Object.assign(H._deps, keep, { ping: async (h) => alive[h?.id ?? 1], power: async (act, h) => { powered.push(`${act} ${h?.id ?? 1}`); alive[h?.id ?? 1] = act === 'start'; }, log: () => {} });
  Object.assign(MV._deps, keepMv, { log: (m) => logs.push(m), now: () => Date.now() + ahead * 1000 });
  Object.assign(D._move, keepGate);
});
after(async () => {
  Object.assign(H._deps, keep); Object.assign(MV._deps, keepMv); Object.assign(D._move, keepGate);
  for (const k of [...ENVS, 'MAM_SANDBOX_HOMES', 'MAM_SANDBOX_HOMES_DEVICE', 'MAM_MODULES']) delete process.env[k];
  M._resetModules(); db.run('DELETE FROM member_moves'); db.run('DELETE FROM member_hosts'); db.run('DELETE FROM hosts WHERE id != 1');
  await fd1.close(); await fd2.close();
});
// a member with a home of `size` random bytes on host 1
async function homeOn1(u = a, size = 300000) {
  await R.provision(u.id);
  const data = randomBytes(size);
  fd1.homes.set(key(u), data);
  fd1.requests.length = 0;
  return data;
}
const moves = () => db.all('SELECT * FROM member_moves ORDER BY id');
const marker = (u = a) => db.getUserKv(u.id, '_mam_sandbox_provisioned');
const names = (fd, re) => fd.calls(re).map((r) => `${r.method} ${r.path.split('?')[0]}`);
// after a failed move: the member is where they were, their home untouched, nothing of theirs on host 2, and they start on host 1
async function stillOnHost1(data, { target = 'none' } = {}) {
  assert.equal(HS.of(a.id).id, 1);
  assert.equal(marker().host, 'local');
  assert.ok(fd1.homes.get(key(a)).equals(data), 'the source home is as it was');
  if (target === 'none') assert.equal(fd2.homes.has(key(a)), false, 'nothing is left on the target');
  assert.equal(HS.moving(a.id), null, 'the lock is gone');
  const t = await R.ensure(a.id);
  assert.deepEqual([t.status, t.host], ['RUNNING', 'local']);
  assert.equal(fd2.containers.size, 0);
  assert.equal(C.days(1)[0].moves.failed, 1);
}

test('a move end to end: the bytes arrive, quota and ownership are the quota helper\'s, both homes agree, the switch, the old home kept a day then swept', async () => {
  const data = await homeOn1();
  const seen = [];
  const r = await MV.moveMember(a.id, h2.id, { progress: (p) => seen.push(p.phase) });
  assert.ok(fd2.homes.get(key(a)).equals(data), 'the home arrived whole');
  assert.ok(fd1.homes.get(key(a)).equals(data), 'the old home is kept');
  assert.deepEqual([r.from, r.to, r.copied, r.sum.bytes, r.streamBytes], [1, h2.id, true, data.length, data.length]);
  assert.deepEqual(seen, ['target home', 'verify']);
  // the target home was made by the quota helper of host 2: the member's quota (2g = 2097152k), owner 1000, project id
  const quota = fd2.requests.find((q) => q.method === 'POST' && q.path.startsWith(`/containers/create?name=mam-quota-u${a.id}`)).body;
  assert.match(quota.Cmd[0], new RegExp(`chown 1000:1000 /homes/mam-u${a.id}.new`));
  assert.match(quota.Cmd[0], /limit -p bhard=2097152k/);
  // the reader has the home READ-ONLY and no way to write; the unpacker has the same home on the other host, read-write
  const out = fd1.requests.find((q) => q.path.startsWith(`/containers/create?name=mam-moveout-u${a.id}`)).body;
  const inn = fd2.requests.find((q) => q.path.startsWith(`/containers/create?name=mam-movein-u${a.id}`)).body;
  assert.deepEqual(out.HostConfig.Mounts, [{ Type: 'bind', Source: `/srv/homes/mam-u${a.id}`, Target: '/home/mam', ReadOnly: true }]);
  assert.deepEqual(inn.HostConfig.Mounts, [{ Type: 'bind', Source: `/srv/homes/mam-u${a.id}`, Target: '/home/mam', ReadOnly: false }]);
  for (const b of [out, inn]) assert.deepEqual([b.User, b.HostConfig.CapDrop, b.HostConfig.NetworkMode, b.HostConfig.ReadonlyRootfs, b.HostConfig.LogConfig.Type, b.HostConfig.CapAdd], ['1000:1000', ['ALL'], 'none', true, 'none', undefined]);
  // host 1 was only ever READ: no quota helper, no unpacker there; the order on each host
  assert.deepEqual(names(fd1, /quota|movein/), []);
  assert.deepEqual(names(fd1, /POST .*(create|attach|start)/), ['POST /containers/create', `POST /containers/mam-moveout-u${a.id}/attach`, `POST /containers/mam-moveout-u${a.id}/start`, 'POST /containers/create', `POST /containers/mam-movesum-u${a.id}/start`]);
  assert.deepEqual([fd1.containers.size, fd2.containers.size], [0, 0], 'no helper is left');
  // the switch: the row, the marker and the move's record, together
  assert.equal(HS.of(a.id).id, h2.id);
  assert.deepEqual([marker().host, marker().home, marker().storage], [`h${h2.id}`, `/srv/homes/mam-u${a.id}`, 2 * 1024 ** 3]);
  const [m] = moves();
  assert.deepEqual([m.state, m.keep_host, m.files, m.bytes, m.stream_bytes, m.tree.length, m.data.length, m.dirty], ['done', 1, 1, data.length, data.length, 64, 64, 1]);
  assert.ok(Math.abs(m.keep_until - (nowS() + DAY)) < 5, 'kept for a day');
  assert.deepEqual(HS.memberCounts(), { [h2.id]: 1 });
  assert.deepEqual(C.days(1)[0].moves, { done: 1, failed: 0, rebalanced: 0 });
  assert.match(logs[0], new RegExp(`^move: u${a.id} host 1 -> ${h2.id} \\(cli\\): 1 entries, 1 files, 300000 bytes`));
  // the next start is on host 2, on the moved home, with no second quota run
  fd2.requests.length = 0;
  const t = await R.ensure(a.id);
  assert.deepEqual([t.status, t.host], ['RUNNING', `h${h2.id}`]);
  assert.deepEqual(names(fd2, /quota/), []);
  assert.equal(fd1.containers.size, 0);
  // the kept home: not before its day is over, then removed by the sweeper (through the quota helper of host 1)
  assert.deepEqual(await MV.sweepKept(), { removed: 0, left: 0, stale: 0 });
  assert.ok(fd1.homes.has(key(a)));
  ahead = DAY + 60;
  assert.deepEqual(await MV.sweepKept(), { removed: 1, left: 0, stale: 0 });
  assert.equal(fd1.homes.has(key(a)), false);
  assert.ok(fd2.homes.get(key(a)).equals(data), 'the member\'s own home is untouched');
  assert.equal(moves()[0].keep_host, 0);
  assert.deepEqual(await MV.sweepKept(), { removed: 0, left: 0, stale: 0 });
});

test('refused before anything is made: a running workspace, the same host, a host that is not there, a move already running, named volumes', async () => {
  const data = await homeOn1();
  await assert.rejects(MV.moveMember(a.id, 1), { code: 'mam_move_refused', message: /already/ });
  await assert.rejects(MV.moveMember(a.id, 99), { code: 'mam_move_refused' });
  assert.equal(moves().length, 0);
  await R.ensure(a.id);
  fd1.requests.length = 0;
  await assert.rejects(MV.moveMember(a.id, h2.id), { code: 'mam_move_refused', message: /running/ });
  assert.deepEqual(names(fd1, /move|quota/), []); assert.equal(fd2.requests.length, 0, 'the target was not asked anything');
  assert.equal(fd1.containers.size, 1, 'the running workspace was not touched');
  await R.stop(a.id);
  db.run("INSERT INTO member_moves (user_id, from_host, to_host, state, started_at, beat) VALUES (:u, 1, :t, 'copying', :n, :n)", { u: a.id, t: h2.id, n: nowS() });
  await assert.rejects(MV.moveMember(a.id, h2.id), { code: 'mam_move_refused', message: /a move of this member is running/ });
  db.run('DELETE FROM member_moves');
  delete process.env.MAM_SANDBOX_HOMES;
  await assert.rejects(MV.moveMember(a.id, h2.id), { code: 'mam_move_refused', message: /homes mode/ });
  process.env.MAM_SANDBOX_HOMES = '/srv/homes';
  assert.ok(fd1.homes.get(key(a)).equals(data));
  assert.equal(HS.of(a.id).id, 1);
});

for (const [what, arrange, expect] of [
  ['the target home cannot be made', () => { let n = 0; fd2.fail = (q) => (q.method === 'POST' && /create\?name=mam-quota/.test(q.path) && ++n === 1 ? 500 : undefined); }, /quota/],
  ['the reader fails (a file it may not read)', () => { fd1.move.outCode = 2; }, /reading the home failed \(tar exit 2\).*Permission denied/],
  ['the stream breaks off half-way', () => { fd1.move.outCut = 100000; }, /broke|failed/],
  ['the unpacker fails half-way', () => { fd2.move.inCode = 2; }, /writing the home failed \(tar exit 2\)/],
  ['the copy does not match the home', () => { fd2.move.inTamper = (b) => { const c = Buffer.from(b); c[7] ^= 1; return c; }; }, /does not match/],
  ['one file less arrived', () => { fd2.move.sumTamper = (l) => l.replace('files=1', 'files=0'); }, /does not match/],
  ['the target\'s listing cannot be made', () => { fd2.move.sumTamper = () => 'find: error'; }, /listing of the home on host/],
  ['the unpacker cannot be made (its image is missing)', () => { fd2.fail = (q) => (/create\?name=mam-movein/.test(q.path) ? { status: 404, body: { message: 'No such image: mam-sandbox:latest' } } : undefined); }, /image/],
  ['the attach is refused', () => { fd2.fail = (q) => (/attach/.test(q.path) ? 403 : undefined); }, /attach movein answered 403/],
]) {
  test(`a failed move leaves the member where they were, startable, with nothing on the target: ${what}`, async () => {
    const data = await homeOn1();
    arrange();
    await assert.rejects(MV.moveMember(a.id, h2.id), expect);
    fd1.move = {}; fd2.move = {}; fd2.fail = null; fd2.onCreate = null; fd2.missingImages.clear();
    const [m] = moves();
    assert.deepEqual([m.state, m.keep_host], ['failed', 0]);
    assert.match(logs.at(-1), /FAILED.*they stay on host 1/);
    await stillOnHost1(data);
    // and the same move goes through afterwards
    await R.stop(a.id);
    await MV.moveMember(a.id, h2.id);
    assert.ok(fd2.homes.get(key(a)).equals(data));
  });
}

test('a workspace that appears during the copy stops the switch (the look is taken again after the verification)', async () => {
  const data = await homeOn1();
  MV._deps.step = async (at) => { if (at === 'verified') fd1.seed(D.containerName(a.id), { status: 'running', labels: { 'mam.stack': 'mam', 'mam.uid': String(a.id) } }); };
  await assert.rejects(MV.moveMember(a.id, h2.id), { code: 'mam_move_refused', message: /running/ });
  assert.equal(HS.of(a.id).id, 1); assert.equal(marker().host, 'local');
  assert.equal(fd2.homes.has(key(a)), false, 'the verified copy is removed: it is not the member\'s home');
  assert.ok(fd1.homes.get(key(a)).equals(data));
});

test('a target home that already holds something is never written into and never removed', async () => {
  const data = await homeOn1();
  const stranger = Buffer.from('somebody put this here');
  fd2.homes.set(key(a), stranger);
  await assert.rejects(MV.moveMember(a.id, h2.id), { code: 'mam_move_target_not_empty' });
  assert.ok(fd2.homes.get(key(a)).equals(stranger), 'left exactly as it was');
  assert.deepEqual([moves()[0].state, moves()[0].keep_host], ['failed', 0]);
  await stillOnHost1(data, { target: 'kept' });
});

test('an archive larger than the allowance lets a home be is cut off', async () => {
  const data = await homeOn1();
  await D.makeHomeOn(a.id, h2);
  await assert.rejects(D.copyHome(a.id, HS.byId(1), h2, { maxBytes: 100000 }), /larger than its allowance/);
  assert.ok((fd2.homes.get(key(a)) || Buffer.alloc(0)).length < data.length, 'the whole home did not arrive');
  assert.deepEqual([fd1.containers.size, fd2.containers.size], [0, 0]);
});

test('what a failed move wrote that could not be removed at once is removed by the sweeper, and a mover that died locks nothing', async () => {
  const data = await homeOn1();
  fd2.move.inCode = 2;
  let n = 0;
  fd2.fail = (q) => (/create\?name=mam-quota/.test(q.path) && ++n > 1 ? 500 : undefined); // the first quota run makes the home, the removal fails
  await assert.rejects(MV.moveMember(a.id, h2.id), /writing the home failed/);
  fd2.move = {}; fd2.fail = null;
  assert.deepEqual([moves()[0].state, moves()[0].keep_host], ['failed', h2.id]);
  assert.ok(fd2.homes.has(key(a)), 'half a home lies on the target');
  await assert.rejects(MV.moveMember(a.id, h2.id), { code: 'mam_move_refused', message: /still lies on host/ });
  assert.deepEqual(await MV.sweepKept(), { removed: 1, left: 0, stale: 0 });
  assert.equal(fd2.homes.has(key(a)), false);
  // a mover that died half-way: its row stops beating
  await D.makeHomeOn(a.id, h2); fd2.homes.set(key(a), data.subarray(0, 1000));
  db.run("INSERT INTO member_moves (user_id, from_host, to_host, state, started_at, beat, dirty) VALUES (:u, 1, :t, 'copying', :n, :n, 1)", { u: a.id, t: h2.id, n: nowS() - 30 });
  assert.ok(HS.moving(a.id), 'while it beats it locks');
  assert.deepEqual(await MV.sweepKept(), { removed: 0, left: 0, stale: 0 }, 'a fresh lock is not the sweeper\'s');
  db.run('UPDATE member_moves SET beat = :n WHERE state = :s', { n: nowS() - 200, s: 'copying' });
  assert.equal(HS.moving(a.id), null, 'a lock that stopped beating locks nothing');
  assert.equal((await R.ensure(a.id)).host, 'local');
  assert.deepEqual(await MV.sweepKept(), { removed: 1, left: 0, stale: 1 });
  assert.equal(fd2.homes.has(key(a)), false);
  assert.ok(fd1.homes.get(key(a)).equals(data));
  assert.equal(moves().at(-1).state, 'failed');
});

test('the sweeper never removes the home the member lives in, and never starts a host to remove a kept one', async () => {
  const data = await homeOn1();
  await MV.moveMember(a.id, h2.id);
  // a record that would point at the member's own home (it cannot arise from a move: the guard is asked anyway)
  db.run('UPDATE member_moves SET keep_host = :h, keep_until = 1', { h: h2.id });
  assert.deepEqual(await MV.sweepKept(), { removed: 0, left: 1, stale: 0 });
  assert.ok(fd2.homes.get(key(a)).equals(data));
  db.run('UPDATE member_moves SET keep_host = 1, keep_until = 1');
  process.env.MAM_SANDBOX_HOST_INSTANCE = 'i-one'; H.reset(); alive[1] = false; // host 1 is power-managed and stopped
  assert.deepEqual(await MV.sweepKept(), { removed: 0, left: 1, stale: 0 });
  assert.deepEqual(powered, [], 'no host was started');
  alive[1] = true; H.reset();
  assert.deepEqual(await MV.sweepKept(), { removed: 1, left: 0, stale: 0 });
});

test('a start of the member WAITS while a move holds the lock and then runs on the host they live on after it; one that waits too long gets "starting"; a move refuses while a start is in flight', async () => {
  const data = await homeOn1();
  // a mover in another process that is slow to look at its row: its lock is a fresh row, and the home is on host 2 already
  await D.makeHomeOn(a.id, h2); fd2.homes.set(key(a), data);
  const lockId = db.run("INSERT INTO member_moves (user_id, from_host, to_host, state, started_at, beat) VALUES (:u, 1, :t, 'copying', :n, :n)", { u: a.id, t: h2.id, n: nowS() }).id;
  fd1.requests.length = 0; fd2.requests.length = 0;
  // an impatient caller: the page's own wait is over before the move is
  D._move.waitMs = 60; D._move.stepMs = 10;
  await assert.rejects(R.ensure(a.id), { code: 'mam_host_starting' });
  await assert.rejects(R.provision(a.id), { code: 'mam_host_starting' });
  assert.equal(moves()[0].wanted, 1, 'the wait was marked on the move\'s row');
  D._move.waitMs = 20000;
  let started = false;
  const start = R.ensure(a.id).then((t) => { started = true; return t; });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(started, false, 'the start waits');
  assert.deepEqual([names(fd1, /(POST|DELETE) .*sandbox-u/), names(fd2, /sandbox-u/)], [[], []], 'no host was asked to make or remove the workspace while the lock was held');
  // that mover had made its switch before it saw the mark: the move is over, and the start goes to the new host
  HS.assign(a.id, h2.id);
  db.setUserKv(a.id, '_mam_sandbox_provisioned', { ...marker(), host: `h${h2.id}` });
  db.run("UPDATE member_moves SET state = 'done', keep_host = 1, keep_until = :u WHERE id = :id", { id: lockId, u: nowS() + DAY });
  const t = await start;
  assert.deepEqual([t.status, t.host], ['RUNNING', `h${h2.id}`]);
  assert.equal(fd1.containers.size, 0, 'never a start on the old home');
  assert.ok(fd2.homes.get(key(a)).equals(data));
  // the other way round: a start that is in flight (its create is slow) makes a move refuse
  await R.stop(a.id);
  await MV.dropKept(a.id);
  let go;
  fd2.fail = (q) => (/create\?name=mam-sandbox/.test(q.path) ? { delay: new Promise((r) => { go = r; }), status: 500, body: { message: 'slow' } } : undefined);
  const slow = R.ensure(a.id).catch((e) => e);
  while (!go) await new Promise((r) => setTimeout(r, 5));
  assert.equal(D.busy(a.id), true);
  await assert.rejects(MV.moveMember(a.id, 1), { code: 'mam_move_refused', message: /being started/ });
  go(); await slow; fd2.fail = null;
  assert.equal(D.busy(a.id), false);
});

test('a start that passed the gate before the move began does not make its container on the old host', async () => {
  await homeOn1();
  // the start is held between its gate and its create (the quota helper's wait), the member moves meanwhile
  db.setUserKv(a.id, '_mam_sandbox_provisioned', { ...marker(), storage: 1 }); // a tier change: the next start runs the quota helper first
  let go;
  fd1.fail = (q) => (q.method === 'POST' && /mam-quota-u\d+\/wait/.test(q.path) && !go ? { delay: new Promise((r) => { go = r; }), status: 200, body: { StatusCode: 0 } } : undefined);
  const start = R.ensure(a.id);
  while (!go) await new Promise((r) => setTimeout(r, 5));
  fd1.fail = null;
  // (a mover in another process: this process's own would have refused on busy())
  HS.assign(a.id, h2.id);
  db.setUserKv(a.id, '_mam_sandbox_provisioned', { ...marker(), host: `h${h2.id}`, storage: 2 * 1024 ** 3 });
  fd2.homes.set(key(a), Buffer.from('moved'));
  go();
  const t = await start;
  assert.equal(t.host, `h${h2.id}`, 'it started over, on the host the member lives on now');
  assert.deepEqual(names(fd1, /create\?name=mam-sandbox/), []);
});

test('moveBack undoes a move while the kept home is there: the old host again, the other home kept in its turn', async () => {
  const data = await homeOn1();
  await assert.rejects(MV.moveBack(a.id), { code: 'mam_move_refused', message: /no move/ });
  await MV.moveMember(a.id, h2.id);
  const since = Buffer.from('work done on host 2 after the move');
  fd2.homes.set(key(a), since);
  await R.ensure(a.id);
  await assert.rejects(MV.moveBack(a.id), { code: 'mam_move_refused', message: /running/ });
  assert.equal(HS.of(a.id).id, h2.id);
  await R.stop(a.id);
  const r = await MV.moveBack(a.id);
  assert.deepEqual([r.from, r.to], [h2.id, 1]);
  assert.equal(HS.of(a.id).id, 1); assert.equal(marker().host, 'local');
  assert.ok(fd1.homes.get(key(a)).equals(data), 'the home as it was at the move');
  assert.ok(fd2.homes.get(key(a)).equals(since), 'what was done since is kept, not deleted');
  assert.deepEqual(moves().filter((m) => m.state !== 'refused').map((m) => [m.state, m.by, m.keep_host]), [['back', 'cli', 0], ['done', 'back', h2.id]]);
  assert.equal((await R.ensure(a.id)).host, 'local');
  await R.stop(a.id);
  await assert.rejects(MV.moveMember(a.id, h2.id), { code: 'mam_move_refused', message: /still lies on host/ });
  // an undo can be undone in its turn while that home is kept: no copy, each home stays as it is
  await MV.moveBack(a.id);
  assert.equal(HS.of(a.id).id, h2.id); assert.equal(marker().host, `h${h2.id}`);
  assert.ok(fd2.homes.get(key(a)).equals(since)); assert.ok(fd1.homes.get(key(a)).equals(data));
  await MV.moveBack(a.id);
  assert.equal(HS.of(a.id).id, 1);
  assert.deepEqual(await MV.dropKept(a.id), { removed: [h2.id], left: [], busy: 0 });
  assert.equal(fd2.homes.has(key(a)), false);
  await assert.rejects(MV.moveBack(a.id), { code: 'mam_move_refused', message: /is gone/ });
  await MV.moveMember(a.id, h2.id);
  assert.ok(fd2.homes.get(key(a)).equals(data));
  // once the kept home is swept there is nothing to go back to
  ahead = DAY + 60; await MV.sweepKept();
  await assert.rejects(MV.moveBack(a.id), { code: 'mam_move_refused', message: /is gone/ });
});

test('a member with no home yet only changes place; removing a member\'s home removes the kept copy on the other host too', async () => {
  const r = await MV.moveMember(a.id, h2.id);
  assert.deepEqual([r.copied, HS.of(a.id).id, marker()], [false, h2.id, null]);
  // host 1 was asked ONE thing: whether a home is there after all (a helper over the directory: the engine says it is not). Host 2 nothing.
  assert.deepEqual([names(fd1, /POST|PUT/), fd2.requests.filter((q) => q.method !== 'GET').length], [['POST /containers/create'], 0]);
  // a home that IS there though no record names it is never left behind
  const lost = await addUser(); HS.assign(lost.id, 1);
  fd1.homes.set(key(lost), Buffer.from('a home without a record'));
  await assert.rejects(MV.moveMember(lost.id, h2.id), { code: 'mam_move_refused', message: /though no record names it/ });
  fd1.homes.delete(key(lost));
  fd1.fail = (q) => (/create\?name=mam-movesum/.test(q.path) ? 403 : undefined); // and when the host cannot say, nobody moves
  await assert.rejects(MV.moveMember(lost.id, h2.id), { code: 'mam_move_refused', message: /could not tell/ });
  fd1.fail = null;
  assert.equal(HS.of(lost.id).id, 1);
  assert.equal((await R.ensure(a.id)).host, `h${h2.id}`);
  await R.stop(a.id);
  fd2.homes.set(key(a), Buffer.from('a home'));
  await MV.moveMember(a.id, 1);
  assert.deepEqual([fd1.homes.has(key(a)), fd2.homes.has(key(a))], [true, true]);
  assert.deepEqual(await R.destroyHome(a.id), { home: 'removed' });
  assert.deepEqual([fd1.homes.has(key(a)), fd2.homes.has(key(a))], [false, false], 'removed means removed, on both hosts');
  assert.equal(moves().filter((m) => m.user_id === a.id).length, 0);
});

test('an account is not removed while a copy of its home cannot be; what an account that IS gone left behind is swept wherever it lies', async () => {
  await homeOn1();
  await MV.moveMember(a.id, h2.id);
  fd1.fail = (q) => (/create\?name=mam-quota/.test(q.path) ? 500 : undefined); // host 1 cannot remove the kept copy now
  const purged = []; M.hooks.on('accountRemoval.purge', (uid) => { purged.push(uid); });
  const RA = await import('../../server/lib/removeAccount.js');
  await assert.rejects(RA.removeAccount(a.id), { code: 'mam_home_copy_left', message: /could not be removed yet, so nothing was removed/ });
  await assert.rejects(R.destroyHome(a.id), { code: 'mam_home_copy_left' });
  // the refusal leaves the member WHOLE: no billing purge was asked, the row, the record and their own home are there, they start
  assert.deepEqual(purged, []);
  assert.ok(db.get('SELECT 1 AS x FROM users WHERE id = :u', { u: a.id }));
  assert.equal(marker().host, `h${h2.id}`); assert.ok(fd2.homes.has(key(a)), 'their own home was not touched');
  assert.equal((await R.ensure(a.id)).host, `h${h2.id}`); await R.stop(a.id);
  assert.equal(moves().length, 1, 'the record of where the copy lies is kept');
  assert.ok(fd1.homes.has(key(a)));
  fd1.fail = null;
  // the account goes all the same (by hand): its id now defaults to host 1, where the copy lies - it is still removed
  db.run('DELETE FROM member_hosts WHERE user_id = :u', { u: a.id }); db.run('DELETE FROM users WHERE id = :u', { u: a.id });
  ahead = DAY + 60;
  assert.deepEqual(await MV.sweepKept(), { removed: 1, left: 0, stale: 0 });
  assert.equal(fd1.homes.has(key(a)), false);
});

test('account removal settles a mover that died first: what it wrote on the target goes with the account, then the account', async () => {
  const data = await homeOn1();
  await D.makeHomeOn(a.id, h2); fd2.homes.set(key(a), data.subarray(0, 500));
  db.run("INSERT INTO member_moves (user_id, from_host, to_host, state, started_at, beat, dirty) VALUES (:u, 1, :t, 'copying', :n, :n, 1)", { u: a.id, t: h2.id, n: nowS() - 500 });
  assert.deepEqual(HS.kept(a.id), [], 'the dead mover\'s row names no copy yet');
  const RA = await import('../../server/lib/removeAccount.js');
  await RA.removeAccount(a.id);
  assert.deepEqual([fd1.homes.has(key(a)), fd2.homes.has(key(a))], [false, false], 'the home and the half-made copy are both gone');
  assert.equal(db.get('SELECT 1 AS x FROM users WHERE id = :u', { u: a.id }), undefined);
  assert.equal(moves().length, 0);
});

test('move-back against the sweeper that is removing the kept home: the member is never switched onto a home that is going', async () => {
  const data = await homeOn1();
  await MV.moveMember(a.id, h2.id);
  // (a) its day is over: refused before the sweeper even runs
  ahead = DAY + 60;
  await assert.rejects(MV.moveBack(a.id), { code: 'mam_move_refused', message: /time .* kept for is over/ });
  // (b) the sweep is under way (its removal helper's create is sent, held here), move-back is asked
  let go;
  fd1.fail = (q) => (q.method === 'POST' && /create\?name=mam-quota/.test(q.path) && !go ? { delay: new Promise((r) => { go = r; }), status: 500, body: { message: 'held, then failed' } } : undefined);
  const sweep = MV.sweepKept();
  while (!go) await new Promise((r) => setTimeout(r, 2));
  ahead = 0; // even with the clock back inside the day: the row is MARKED from the sweeper's last look on
  assert.ok(moves()[0].keep_until < 0, 'the remover\'s claim');
  await assert.rejects(MV.moveBack(a.id), { code: 'mam_move_refused', message: /is being removed/ });
  assert.equal(HS.of(a.id).id, h2.id); assert.equal(marker().host, `h${h2.id}`);
  fd1.fail = null; go();
  assert.deepEqual(await sweep, { removed: 0, left: 1, stale: 0 }, 'the removal failed this time');
  await assert.rejects(MV.moveBack(a.id), { code: 'mam_move_refused', message: /the time the home on host 1 was kept for is over/ }, 'a removal that failed half-way gives its claim back as "due now": never a home to return to');
  assert.deepEqual(await MV.sweepKept(), { removed: 1, left: 0, stale: 0 }, 'and the sweeper tries again');
  // the member lives on a WHOLE home, and starts on it
  assert.ok(fd2.homes.get(key(a)).equals(data));
  assert.equal((await R.ensure(a.id)).host, `h${h2.id}`);
});

test('move-back looks at the kept home before the switch: gone, cut short or changed = refused, the member stays on a whole home', async () => {
  const data = await homeOn1();
  await MV.moveMember(a.id, h2.id);
  const kept = fd1.homes.get(key(a)); fd1.requests.length = 0;
  for (const [what, arrange, expect] of [
    ['gone', () => fd1.homes.delete(key(a)), /cannot be read/],
    ['half removed', () => fd1.homes.set(key(a), kept.subarray(0, 1000)), /is not the one that was kept/],
    ['changed', () => { const c = Buffer.from(kept); c[3] ^= 1; fd1.homes.set(key(a), c); }, /is not the one that was kept/],
  ]) {
    arrange();
    await assert.rejects(MV.moveBack(a.id), { code: 'mam_move_refused', message: expect }, what);
    assert.equal(HS.of(a.id).id, h2.id, what); assert.equal(marker().host, `h${h2.id}`, what);
    assert.equal(HS.moving(a.id), null, what);
  }
  assert.ok(fd2.homes.get(key(a)).equals(data));
  fd1.homes.set(key(a), kept);
  // host 1 was only READ by all of it (a listing helper), and with the home whole the undo goes through
  assert.deepEqual(names(fd1, /POST .*create\?name=mam-(quota|movein|moveout)/), []);
  await MV.moveBack(a.id);
  assert.equal(HS.of(a.id).id, 1);
  const undo = moves().at(-1);
  assert.deepEqual([undo.by, undo.state, undo.keep_host, undo.bytes, undo.tree.length], ['back', 'done', h2.id, data.length, 64], 'the undo records the home it left, for an undo of the undo');
  // move-clean next to a move-back: the copy on host 2 is marked while it is removed
  let go;
  fd2.fail = (q) => (q.method === 'POST' && /create\?name=mam-quota/.test(q.path) && !go ? { delay: new Promise((r) => { go = r; }), status: 500, body: { message: 'held' } } : undefined);
  const clean = MV.dropKept(a.id);
  while (!go) await new Promise((r) => setTimeout(r, 2));
  await assert.rejects(MV.moveBack(a.id), { code: 'mam_move_refused', message: /is being removed/ });
  fd2.fail = null; go(); await clean;
  assert.equal(HS.of(a.id).id, 1);
});

/* ---- the rebalance rule ---- */
// host 1 refused a start a few minutes ago; three members live on it with homes, placed long ago, none running
async function fullHost1() {
  const b = await addUser(), c = await addUser();
  for (const u of [a, b, c]) { HS.assign(u.id, 1); await homeOn1(u, 5000); }
  db.run('UPDATE member_hosts SET placed_at = :t', { t: nowS() - 3 * DAY });
  HS.noteRefused(1, nowS() - 300);
  for (const [u, hoursAgo] of [[a, 5], [b, 50], [c, 20]]) db.setUserKv(u.id, '_mam_sandbox_seen', nowS() - hoursAgo * 3600);
  A.setLimits({ on: true }); MV.setSettings({ rebalance: true });
  logs.length = 0;
  return { b, c };
}
const engineCalls = () => fd1.requests.length + fd2.requests.length;

test('rebalance is off by default, and never runs with auto-scale off', async () => {
  await fullHost1();
  A.setLimits({ on: null }); MV.setSettings({ rebalance: null });
  fd1.requests.length = 0;
  assert.deepEqual([MV.settings().rebalance, A.enabled()], [false, false]);
  assert.equal(await MV.rebalance(), null);
  MV.setSettings({ rebalance: true }); // the rule on, auto-scale off
  assert.equal(await MV.rebalance(), null);
  A.setLimits({ on: true }); MV.setSettings({ rebalance: false }); // auto-scale on, the rule off
  assert.equal(await MV.rebalance(), null);
  assert.equal(engineCalls(), 0, 'no host was asked anything');
  assert.equal(moves().length, 0);
  assert.equal(await W.tick() !== undefined, true); // the sweeper's tick with the rule off moves nobody either
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(moves().length, 0);
});

test('rebalance moves ONE member of the host that refused a start: the one unused the longest, logged in one line and counted', async () => {
  const { b } = await fullHost1();
  const r = await MV.rebalance();
  assert.deepEqual([r.moved, r.from, r.to], [b.id, 1, h2.id]);
  assert.equal(HS.of(b.id).id, h2.id); assert.equal(HS.of(a.id).id, 1);
  assert.deepEqual(moves().map((m) => [m.user_id, m.by, m.state]), [[b.id, 'rebalance', 'done']]);
  assert.deepEqual(C.days(1)[0].moves, { done: 1, failed: 0, rebalanced: 1 });
  const line = logs.filter((l) => l.startsWith('rebalance:'));
  assert.equal(line.length, 1);
  assert.match(line[0], new RegExp(`^rebalance: moved u${b.id} from host 1 to host ${h2.id}: host 1 refused a start 5 min ago; u${b.id} is its member unused the longest \\(50 h\\); host ${h2.id} has room$`));
  // the next tick: host 2 would then hold as many members as host 1 keeps (2 against 1): nobody else moves
  const again = await MV.rebalance();
  assert.equal(again.moved, null);
  assert.equal(moves().length, 1);
});

test('rebalance: every "never"', async () => {
  const { b, c } = await fullHost1();
  const part = async (what, fn) => { try { await fn(); } catch (e) { e.message = `${what}: ${e.message}`; throw e; } }; // one state for all parts (a subtest would run beforeEach again)
  const nothing = async (why) => { const r = await MV.rebalance(); assert.equal(r.moved, null, why); assert.equal(moves().filter((m) => m.by === 'rebalance').length, 0, why); return r; };
  await part('never without a host that refused a start for room in the last hour', async () => {
    db.run('UPDATE hosts SET refused_at = :t WHERE id = 1', { t: nowS() - 2 * 3600 });
    assert.match((await nothing('an old refusal')).why, /no host refused/);
    await MV.rebalance();
    assert.equal(logs.filter((l) => /nothing moves/.test(l)).length, 1, 'the same "nothing" is logged once, not at every tick');
    HS.noteRefused(1, nowS() - 300);
  });
  await part('never under a running session', async () => {
    for (const u of [a, b, c]) fd1.seed(D.containerName(u.id), { status: 'running', labels: { 'mam.stack': 'mam', 'mam.uid': String(u.id) } });
    assert.match((await nothing('all three run')).why, /no member who may move/);
    fd1.containers.clear(); R.resetCache();
  });
  await part('never a member placed or moved in the last day, nor one whose move failed in the last week', async () => {
    db.run('UPDATE member_hosts SET placed_at = :t', { t: nowS() - 3600 });
    await nothing('all placed an hour ago');
    db.run('UPDATE member_hosts SET placed_at = :t', { t: nowS() - 3 * DAY });
    for (const u of [a, b, c]) db.run("INSERT INTO member_moves (user_id, from_host, to_host, by, state, started_at) VALUES (:u, 1, :t, 'cli', 'failed', :n)", { u: u.id, t: h2.id, n: nowS() - 7200 });
    await nothing('each had a failed move two hours ago');
    db.run('UPDATE member_moves SET started_at = :n', { n: nowS() - 5 * DAY });
    await nothing('a failed move keeps a member out for a week');
    db.run('DELETE FROM member_moves');
  });
  await part('never more than N moves in a day (tries count)', async () => {
    MV.setSettings({ movesDay: 2 });
    for (const st of ['done', 'failed']) db.run("INSERT INTO member_moves (user_id, from_host, to_host, by, state, started_at) VALUES (999999, 1, :t, 'rebalance', :st, :n)", { t: h2.id, st, n: nowS() - 3600 });
    const r = await MV.rebalance();
    assert.deepEqual([r.moved, r.why], [null, 'the 2 move(s) of a day are used']);
    db.run('DELETE FROM member_moves'); MV.setSettings({ movesDay: null });
  });
  await part('never onto a host that would then be the fuller one, by members or by its budget in use; never past its member limit', async () => {
    const x = await addUser(), y = await addUser();
    HS.assign(x.id, h2.id); HS.assign(y.id, h2.id); // host 2 holds 2, host 1 holds 3: after a move 3 against 2
    assert.match((await nothing('members')).why, /no other host is up with room/);
    db.run('DELETE FROM member_hosts WHERE user_id IN (:x, :y)', { x: x.id, y: y.id });
    process.env.MAM_SANDBOX_HOST_MEMBERS_MAX = '1'; HS.assign(x.id, h2.id);
    await nothing('the member limit of host 2');
    delete process.env.MAM_SANDBOX_HOST_MEMBERS_MAX; db.run('DELETE FROM member_hosts WHERE user_id = :x', { x: x.id });
    // by budget: host 1 has 1 of 4 GiB in use, host 2 would have 1 of 1 GiB with the member's workspace
    process.env.MAM_SANDBOX_MEM_BUDGET = '4g'; db.run('UPDATE hosts SET mem_budget = :b WHERE id = :h', { b: 1024 ** 3, h: h2.id });
    fd1.seed(D.containerName(x.id), { status: 'running', labels: { 'mam.stack': 'mam', 'mam.uid': String(x.id) } });
    await nothing('host 2 would be the fuller one');
    fd2.seed(D.containerName(y.id), { status: 'running', labels: { 'mam.stack': 'mam', 'mam.uid': String(y.id) } });
    await nothing('host 2 has no room');
    fd1.containers.clear(); fd2.containers.clear(); delete process.env.MAM_SANDBOX_MEM_BUDGET; db.run('UPDATE hosts SET mem_budget = 0');
  });
  await part('never starts a host for it, and never onto one that does not answer', async () => {
    db.run("UPDATE hosts SET instance = 'i-two' WHERE id = :h", { h: h2.id }); H.reset(); alive[h2.id] = false;
    await nothing('host 2 is stopped');
    assert.deepEqual(powered, []);
    alive[h2.id] = true; H.reset();
    fd2.fail = (q) => (/containers\/json/.test(q.path) ? 'close' : undefined);
    await nothing('host 2 does not answer');
    fd2.fail = null; H.reset();
  });
  await part('never two at a time', async () => {
    let open;
    fd1.move.outGate = new Promise((r) => { open = r; });
    const first = MV.rebalance();
    while (!fd1.calls(/moveout-u\d+\/start/).length) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(await MV.rebalance(), { moved: null, why: 'a move is running' });
    assert.equal((await MV.decide()).why, 'a move is running', 'another process sees the lock too');
    open();
    assert.equal((await first).moved, b.id);
    assert.equal(moves().length, 1);
  });
});

/* ---- the member comes first; the lock in one transaction; whose home the target is; who is counted; a home that cannot be read ---- */
const until = async (fn, what, ms = 5000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) assert.fail(`waited ${ms} ms for ${what}`); await new Promise((r) => setTimeout(r, 5)); } };
const WANTED = { code: 'mam_move_refused', wanted: true };
const helpersLeft = () => [...fd1.containers.keys(), ...fd2.containers.keys()].filter((n) => /-(move|quota)/.test(n));
const quick = () => { D._move.stepMs = 10; MV._deps.wantMs = 10; };
// after a move that gave way: its row says so, the member lives on host 1 on the home as it was, and nothing is counted as failed
function gaveWay(data, { u = a, kept = 0 } = {}) {
  const m = moves().at(-1);
  assert.deepEqual([m.state, m.why, m.wanted, m.keep_host], ['refused', 'wanted', 1, kept]);
  assert.equal(HS.of(u.id).id, 1); assert.equal(marker(u).host, 'local');
  assert.ok(fd1.homes.get(key(u)).equals(data), 'the home they live in is as it was');
  assert.equal(HS.moving(u.id), null, 'the lock is gone');
  assert.equal(C.days(1)[0]?.moves.failed || 0, 0, 'giving way is not a failed move');
}

test('giving way: a member who returns during the copy does not wait for it: the move gives up, what it wrote is removed, the start runs on the old host', async () => {
  const data = await homeOn1();
  let open;
  fd1.move.outGate = new Promise((r) => { open = r; }); // the reader holds its bytes back: this copy never ends by itself
  quick();
  const moving = MV.moveMember(a.id, h2.id).then(() => 'moved', (e) => e);
  await until(() => fd1.calls(/moveout-u\d+\/start/).length, 'the copy to begin');
  assert.ok(fd2.homes.has(key(a)), 'the target home was made');
  const t0 = Date.now();
  const t = await R.ensure(a.id);
  assert.deepEqual([t.status, t.host], ['RUNNING', 'local']);
  assert.ok(Date.now() - t0 < 3000, 'at once, not at the end of the copy and not at a later try');
  const e = await moving; // the reader is still held back: the move ended without its copy
  assert.deepEqual([e.code, e.wanted], ['mam_move_refused', true]);
  open();
  gaveWay(data);
  assert.equal(fd2.homes.has(key(a)), false, 'what was written on the target is removed');
  assert.deepEqual(helpersLeft(), []);
  assert.match(logs.find((l) => /GIVEN UP/.test(l)), new RegExp(`^move: u${a.id} host 1 -> ${h2.id} \\(cli\\) GIVEN UP: their workspace was asked for`));
  // the same move goes through once their workspace is stopped again
  await R.stop(a.id);
  await MV.moveMember(a.id, h2.id);
  assert.ok(fd2.homes.get(key(a)).equals(data));
});

test('giving way: a mark that comes before anything was made on the target ends the move with nothing made', async () => {
  for (const at of ['locked', 'stopped']) {
    const data = await homeOn1();
    fd2.requests.length = 0;
    MV._deps.step = async (s) => { if (s === at) assert.equal(HS.want(moves().at(-1).id), true); }; // what the gate of a waiting start writes
    await assert.rejects(MV.moveMember(a.id, h2.id), WANTED, at);
    assert.deepEqual(names(fd2, /create/), [], `${at}: host 2 was not asked to make anything`);
    assert.equal(moves().at(-1).dirty, 0);
    gaveWay(data);
  }
});

test('giving way: a member who returns during the verification does not wait for the listings: the whole copy is removed again', async () => {
  const data = await homeOn1();
  let open;
  const held = new Promise((r) => { open = r; });
  fd2.fail = (q) => (q.method === 'POST' && /movesum-u\d+\/wait/.test(q.path) ? { delay: held, status: 200, body: { StatusCode: 0 } } : undefined);
  quick();
  const moving = MV.moveMember(a.id, h2.id).then(() => 'moved', (e) => e);
  await until(() => fd2.calls(/movesum-u\d+\/wait/).length, 'the listing on the target to begin');
  assert.ok(fd2.homes.get(key(a)).equals(data), 'the copy is whole');
  const t = await R.ensure(a.id);
  assert.deepEqual([t.status, t.host], ['RUNNING', 'local']);
  const e = await moving; // the listing is still held back
  assert.deepEqual([e.code, e.wanted], ['mam_move_refused', true]);
  open(); fd2.fail = null;
  gaveWay(data);
  assert.equal(fd2.homes.has(key(a)), false);
  assert.deepEqual(helpersLeft(), []);
});

test('giving way: the switch asks once more: a mark just before it switches nothing; a mark after it marks nothing and the start goes to the new host', async () => {
  const data = await homeOn1();
  MV._deps.wantMs = 600000; // the mover's own look does not come in between: only the switch's transaction can see the mark
  MV._deps.step = async (s) => { if (s === 'verified') HS.want(moves().at(-1).id); };
  await assert.rejects(MV.moveMember(a.id, h2.id), WANTED);
  gaveWay(data);
  assert.equal(fd2.homes.has(key(a)), false, 'the verified copy is not their home: removed');
  MV._deps.step = async () => {};
  const r = await MV.moveMember(a.id, h2.id);
  assert.equal(HS.want(r.id), false, 'a move that made its switch takes no mark');
  assert.deepEqual([moves().at(-1).state, moves().at(-1).wanted], ['done', 0]);
  const t = await R.ensure(a.id);
  assert.deepEqual([t.status, t.host], ['RUNNING', `h${h2.id}`]);
  assert.ok(fd1.homes.get(key(a)).equals(data), 'the old home is kept as after any move');
});

test('giving way: the lock goes before the target is removed: the start does not wait for the removal, and a removal that fails is the sweeper\'s', async () => {
  const data = await homeOn1();
  let open, go, n = 0;
  fd1.move.outGate = new Promise((r) => { open = r; });
  // the first quota helper makes the target home; the one that would remove it is held back and then fails
  fd2.fail = (q) => (q.method === 'POST' && /create\?name=mam-quota/.test(q.path) && ++n > 1 ? { delay: new Promise((r) => { go = r; }), status: 500, body: { message: 'held' } } : undefined);
  quick();
  const moving = MV.moveMember(a.id, h2.id).then(() => 'moved', (e) => e);
  await until(() => fd1.calls(/moveout-u\d+\/start/).length, 'the copy to begin');
  const t = await R.ensure(a.id);
  assert.deepEqual([t.status, t.host], ['RUNNING', 'local']);
  await until(() => go, 'the removal to be asked for');
  // they run on host 1 while half a home still lies on host 2: the row names it as a copy to remove, never as a home
  assert.deepEqual([moves()[0].state, moves()[0].keep_host], ['refused', h2.id]);
  assert.ok(fd2.homes.has(key(a)));
  assert.equal(HS.of(a.id).id, 1);
  go();
  assert.equal((await moving).wanted, true);
  open(); fd2.fail = null;
  assert.match(logs.at(-1), /left for the sweeper/);
  assert.deepEqual(await MV.sweepKept(), { removed: 1, left: 0, stale: 0 });
  assert.equal(fd2.homes.has(key(a)), false);
  gaveWay(data);
});

test('giving way: a member who returns during a move the rule began is not locked out, and the rule does not come back for them that day', async () => {
  const { b, c } = await fullHost1();
  const data = fd1.homes.get(key(b));
  let open;
  fd1.move.outGate = new Promise((r) => { open = r; });
  quick();
  const tick = MV.rebalance();
  await until(() => fd1.calls(/moveout-u\d+\/start/).length, 'the copy to begin');
  const t = await R.ensure(b.id);
  assert.deepEqual([t.status, t.host], ['RUNNING', 'local']);
  const r = await tick;
  assert.deepEqual([r.moved, r.failed], [null, b.id]);
  open();
  gaveWay(data, { u: b });
  assert.equal(moves()[0].by, 'rebalance');
  assert.deepEqual(C.days(1)[0]?.moves || { done: 0, failed: 0, rebalanced: 0 }, { done: 0, failed: 0, rebalanced: 0 });
  await R.stop(b.id);
  assert.equal((await MV.rebalance()).moved, c.id, 'the next member, not the one who came back');
});

test('giving way: an undo gives way too: the member stays on the host they live on', async () => {
  const data = await homeOn1();
  await MV.moveMember(a.id, h2.id);
  fd1.requests.length = 0;
  let open;
  const held = new Promise((r) => { open = r; });
  fd1.fail = (q) => (q.method === 'POST' && /movesum-u\d+\/wait/.test(q.path) ? { delay: held, status: 200, body: { StatusCode: 0 } } : undefined);
  quick();
  const undo = MV.moveBack(a.id).then(() => 'undone', (e) => e);
  await until(() => fd1.calls(/movesum-u\d+\/wait/).length, 'the listing of the kept home to begin');
  const t = await R.ensure(a.id);
  assert.deepEqual([t.status, t.host], ['RUNNING', `h${h2.id}`]);
  assert.equal((await undo).wanted, true);
  open(); fd1.fail = null;
  assert.deepEqual(moves().map((m) => [m.by, m.state, m.keep_host]), [['cli', 'done', 1], ['back', 'refused', 0]]);
  assert.equal(HS.of(a.id).id, h2.id);
  assert.ok(fd1.homes.get(key(a)).equals(data) && fd2.homes.get(key(a)).equals(data), 'both homes are as they were');
});

test('giving way: a move that waits for a stopped host lets go at once', async () => {
  const data = await homeOn1();
  db.run("UPDATE hosts SET instance = 'i-two' WHERE id = :h", { h: h2.id }); H.reset(); alive[h2.id] = false;
  H._deps.power = async (act, h) => { powered.push(`${act} ${h?.id ?? 1}`); }; // asked to start, and it takes its time
  H._deps.sleep = () => new Promise((r) => setTimeout(r, 20));
  quick();
  const moving = MV.moveMember(a.id, h2.id).then(() => 'moved', (e) => e);
  await until(() => powered.length, 'host 2 to be asked to start');
  const t = await R.ensure(a.id);
  assert.deepEqual([t.status, t.host], ['RUNNING', 'local']);
  assert.equal((await moving).wanted, true);
  assert.equal(H.at(HS.byId(h2.id)).status().state, 'starting', 'the move did not wait for the host');
  alive[h2.id] = true;
  await new Promise((r) => setTimeout(r, 80)); // the host comes up: the work that waited for it finds the move given up and does nothing
  assert.deepEqual(names(fd2, /create/), []);
  gaveWay(data);
});

// another process on the same database: a second connection, which does not wait for a lock
const other = () => new DatabaseSync(db.all('PRAGMA database_list')[0].file);
const locked = (e) => (/locked|busy/i.test(e.message) ? 'refused' : e.message);

test('one transaction: the lock is looked for and taken in one transaction: no other process gets a move of the same member in between', async () => {
  const data = await homeOn1();
  const o = other(), tries = [];
  let armed = true;
  MV._deps.now = () => { // the mover's clock is read between its look and its insert: the moment another mover would need
    if (armed) {
      armed = false;
      try { o.prepare("INSERT INTO member_moves (user_id, from_host, to_host, by, state, started_at, beat) VALUES (?, 1, ?, 'cli', 'copying', ?, ?)").run(a.id, h2.id, nowS(), nowS()); tries.push('taken'); } catch (e) { tries.push(locked(e)); }
    }
    return Date.now();
  };
  try { await MV.moveMember(a.id, h2.id); } finally { o.close(); }
  assert.deepEqual(tries, ['refused']);
  assert.deepEqual(moves().map((m) => m.state), ['done'], 'one lock, one move');
  assert.ok(fd2.homes.get(key(a)).equals(data));
});

test('one transaction: the switch holds the write lock from its look at the row to its last update', async () => {
  await homeOn1();
  const o = other(), probes = [];
  let armed = false;
  MV._deps.step = async (s) => { if (s === 'verified') armed = true; };
  MV._deps.now = () => { // every look at the clock between the verification and the end of the switch: could another process write the row now?
    if (armed && moves()[0]?.state === 'copying') {
      try { o.prepare("UPDATE member_moves SET note = note WHERE state = 'copying'").run(); probes.push('let in'); } catch (e) { probes.push(locked(e)); }
    }
    return Date.now();
  };
  try { await MV.moveMember(a.id, h2.id); } finally { o.close(); }
  assert.ok(probes.length >= 1, 'the switch read the clock');
  assert.deepEqual([...new Set(probes)], ['refused']);
  assert.equal(HS.of(a.id).id, h2.id);
});

test('one transaction: an error after the switch does not rewrite the move: its row stays done and still names the home it kept', async () => {
  const data = await homeOn1();
  MV._deps.log = (m) => { logs.push(m); if (/is kept until/.test(m)) throw new Error('the log is broken'); };
  await assert.rejects(MV.moveMember(a.id, h2.id), /the log is broken/);
  const [m] = moves();
  assert.deepEqual([m.state, m.keep_host], ['done', 1]);
  assert.deepEqual(HS.kept(a.id).map((k) => k.keep_host), [1], 'the kept home is not forgotten');
  assert.equal(HS.of(a.id).id, h2.id); assert.equal(marker().host, `h${h2.id}`);
  assert.ok(fd2.homes.get(key(a)).equals(data), 'the home they live in was not removed');
  assert.equal(C.days(1)[0]?.moves.failed || 0, 0);
  assert.match(logs.at(-1), /an error AFTER the move had ended/);
  // a row that is not the lock any more is not switched either
  await R.stop(a.id).catch(() => {});
  MV._deps.log = (x) => logs.push(x);
  await MV.dropKept(a.id);
  MV._deps.step = async (s) => { if (s === 'verified') db.run("UPDATE member_moves SET state = 'failed' WHERE state = 'copying'"); }; // settled as a dead mover's by somebody else
  await assert.rejects(MV.moveMember(a.id, 1), /lost its lock/);
  assert.equal(HS.of(a.id).id, h2.id);
  assert.equal(moves().at(-1).state, 'failed');
});

test('whose home: a move removes from the target only a home it made itself', async () => {
  const data = await homeOn1();
  // the helper that would make the target home cannot be made, and a directory of that member lies there that no row names
  const stranger = Buffer.from('nobody knows whose');
  fd2.homes.set(key(a), stranger);
  let n = 0;
  fd2.fail = (q) => (q.method === 'POST' && /create\?name=mam-quota/.test(q.path) && ++n === 1 ? 500 : undefined);
  await assert.rejects(MV.moveMember(a.id, h2.id), /quota/);
  assert.ok(fd2.homes.get(key(a))?.equals(stranger), 'not this move\'s: left exactly as it was');
  // the helper's end was never heard: the row says "being made", and the only removal asked for is one of an EMPTY directory
  assert.deepEqual([moves()[0].state, moves()[0].dirty, moves()[0].keep_host], ['failed', 2, 0]);
  const asked = fd2.requests.filter((q) => q.method === 'POST' && /create\?name=mam-quota/.test(q.path)).map((q) => q.body?.Cmd?.[0] || '');
  assert.equal(asked.length, 2);
  assert.ok(asked[1].startsWith('rmdir ') && !/rm -rf|own\(\)/.test(asked[1]), 'rmdir only: nothing in a home is deleted by it');
  fd2.homes.delete(key(a));
  // a home that IS there says so itself: nothing of this move's, no removal at all
  fd2.homes.set(key(a), stranger); fd2.fail = null; fd2.requests.length = 0;
  await assert.rejects(MV.moveMember(a.id, h2.id), { code: 'mam_move_target_not_empty' });
  assert.deepEqual([moves()[1].dirty, moves()[1].keep_host, names(fd2, /create\?name=mam-quota/).length], [0, 0, 1]);
  assert.ok(fd2.homes.get(key(a)).equals(stranger));
  db.run('DELETE FROM member_moves'); fd2.homes.delete(key(a));
  // the helper ran, found the path free and ended badly: what lies there now is its own half-made home, and this move's to remove
  n = 0;
  fd2.fail = (q) => (q.method === 'POST' && /mam-quota-u\d+\/wait/.test(q.path) && ++n === 1 ? { status: 200, body: { StatusCode: 1 } } : undefined);
  await assert.rejects(MV.moveMember(a.id, h2.id), /helper exited 1/);
  fd2.fail = null;
  assert.deepEqual([moves()[0].state, moves()[0].dirty, moves()[0].keep_host], ['failed', 1, 0]);
  assert.equal(fd2.homes.has(key(a)), false, 'the half-made home is removed');
  assert.ok(fd1.homes.get(key(a)).equals(data));
  assert.equal(HS.of(a.id).id, 1);
});

test('who is counted: "not onto a fuller host" counts the members of host 1 who have a home and no row', async () => {
  const { b } = await fullHost1();
  const [x, y, p, q, s, z] = [await addUser(), await addUser(), await addUser(), await addUser(), await addUser(), await addUser()];
  HS.assign(x.id, h2.id); HS.assign(y.id, h2.id);
  assert.equal((await MV.decide()).uid, undefined, 'three against two: host 2 would then be the fuller one');
  // two members from before the pool: a home on host 1 and no row yet (s has neither: counted nowhere)
  for (const u of [p, q]) db.setUserKv(u.id, '_mam_sandbox_provisioned', { runtime: 'docker', host: 'local', home: `/srv/homes/mam-u${u.id}`, storage: 0, at: 1 });
  assert.ok(s.id);
  assert.deepEqual(HS.livingCounts(), { 1: 5, [h2.id]: 2 });
  assert.deepEqual(HS.memberCounts(), { 1: 3, [h2.id]: 2 }, 'the rows alone, as placement counts them');
  const d = await MV.decide();
  assert.deepEqual([d.uid, d.from, d.to], [b.id, 1, h2.id], 'five against two: one may go');
  // the other way: host 2 refused a start, and every member of host 1 is one without a row
  db.run('UPDATE hosts SET refused_at = 0 WHERE id = 1'); HS.noteRefused(h2.id, nowS() - 60);
  db.run('DELETE FROM member_hosts WHERE host_id = 1');
  HS.assign(z.id, h2.id);
  db.run('UPDATE member_hosts SET placed_at = :t', { t: nowS() - 3 * DAY });
  assert.deepEqual([HS.memberCounts()[1], HS.livingCounts()[1]], [undefined, 5]);
  assert.equal((await MV.decide()).uid, undefined, 'host 1 holds five, not none: nobody is moved onto it from a host of three');
});

test('unreadable: a home with an entry its owner may not read: the move says which, and the rule leaves that member alone', async () => {
  assert.deepEqual(CP.unreadable('tar: ./a b/secret: Cannot open: Permission denied\ntar: ./d: Cannot open: Permission denied\ntar: ./gone: Cannot stat: No such file or directory\ntar: Exiting with failure status due to previous errors\n'), ['./a b/secret', './d']);
  assert.deepEqual(CP.unreadable('tar: write error\n'), []);
  const { b, c } = await fullHost1();
  const data = fd1.homes.get(key(b));
  fd1.move.outCode = 2; // the reader ends on "tar: ./x: Cannot open: Permission denied"
  const r = await MV.rebalance();
  fd1.move = {};
  assert.equal(r.failed, b.id);
  assert.match(r.why, /reading the home failed \(tar exit 2\): the home holds an entry its owner may not read \(Permission denied\): \.\/x\. It is moved when/);
  const [m] = moves();
  assert.deepEqual([m.state, m.why, m.keep_host], ['failed', 'unreadable', 0]);
  assert.match(m.note, /\.\/x/, 'the row an operator reads names the entry');
  assert.equal(fd2.homes.has(key(b)), false);
  assert.ok(fd1.homes.get(key(b)).equals(data)); assert.equal(HS.of(b.id).id, 1);
  // more than the week a failed move keeps a member out: the same home would fail the same way, so the rule takes the next member
  db.run('UPDATE member_moves SET started_at = :t, done_at = :t', { t: nowS() - 9 * DAY });
  assert.equal((await MV.decide()).uid, c.id);
  // a move by hand is how it is tried again; one that goes through ends it
  await MV.moveMember(b.id, h2.id);
  assert.deepEqual([moves().at(-1).state, moves().at(-1).why], ['done', '']);
});

/* ---- a lock that went stale; one remover at a time; a row that cannot be written; the lock and the try; a home being made; a member who always comes back ---- */

test('a stale lock never beats again: a mover that stood still does not switch after the member was in on the old host', async () => {
  const data = await homeOn1();
  MV._deps.beatMs = 15; MV._deps.wantMs = 600000; // no look for the mark comes in between: the lock alone decides
  let written = null;
  MV._deps.step = async (s) => {
    if (s !== 'verified') return;
    // the mover stood still longer than the stale time (the row as it then reads): for everybody else there is no lock
    db.run("UPDATE member_moves SET beat = :b WHERE state = 'copying'", { b: nowS() - HS.MOVE_STALE_S - 5 });
    assert.equal(HS.moving(a.id), null);
    const t = await R.ensure(a.id); // the member's start goes through, on the home they live in
    assert.deepEqual([t.status, t.host], ['RUNNING', 'local']);
    written = Buffer.concat([data, Buffer.from(' and what they wrote in that session')]);
    fd1.homes.set(key(a), written);
    await R.stop(a.id);
    await new Promise((r) => setTimeout(r, 80)); // the mover wakes: several heartbeats are due
  };
  await assert.rejects(MV.moveMember(a.id, h2.id), /lost its lock/);
  assert.equal(HS.of(a.id).id, 1); assert.equal(marker().host, 'local');
  assert.ok(fd1.homes.get(key(a)).equals(written), 'the home they live in holds what they wrote');
  assert.equal(fd2.homes.has(key(a)), false, 'the copy of before that session is removed');
  const [m] = moves();
  assert.deepEqual([m.state, m.keep_host], ['failed', 0]);
  assert.ok(m.beat <= nowS() - HS.MOVE_STALE_S, 'the heartbeat did not come back');
  assert.equal((await R.ensure(a.id)).host, 'local');
});

test('one remover at a time: a removal that is on its way keeps every other remover and the next move away; a dead claim is taken over', async () => {
  const data = await homeOn1();
  let open, go, n = 0;
  fd1.move.outGate = new Promise((r) => { open = r; });
  quick();
  const first = MV.moveMember(a.id, h2.id).then(() => 'moved', (e) => e);
  await until(() => fd1.calls(/moveout-u\d+\/start/).length, 'the copy to begin');
  // the first thing the mover's own removal asks of host 2 hangs
  fd2.fail = (q) => (q.method === 'DELETE' && /mam-quota/.test(q.path) && ++n === 1 ? { delay: new Promise((r) => { go = r; }), status: 404, body: { message: 'No such container' } } : undefined);
  HS.want(moves()[0].id);
  await until(() => go, 'the mover\'s removal to be asked for');
  open(); fd1.move = {};
  assert.ok(moves()[0].keep_until < 0, 'claimed');
  assert.deepEqual(await MV.sweepKept(), { removed: 0, left: 1, stale: 0 }, 'the sweeper leaves it');
  assert.deepEqual(await MV.dropKept(a.id), { removed: [], left: [h2.id], busy: 1 }, 'and so does a clean by hand');
  assert.deepEqual([moves()[0].state, moves()[0].keep_host], ['refused', h2.id], 'the row still names the copy');
  await assert.rejects(MV.moveMember(a.id, h2.id), { code: 'mam_move_refused', message: /still lies on host/ });
  assert.ok(fd2.homes.has(key(a)), 'nobody else removed it');
  go();
  assert.equal((await first).wanted, true);
  fd2.fail = null;
  assert.equal(moves()[0].keep_host, 0); assert.equal(fd2.homes.has(key(a)), false);
  assert.ok(fd1.homes.get(key(a)).equals(data));
  // a remover that died holds its claim for CLAIM_S and no longer
  const lying = async (until_) => { await D.makeHomeOn(a.id, h2); fd2.homes.set(key(a), data.subarray(0, 100)); db.run('UPDATE member_moves SET keep_host = :h, keep_until = :u WHERE id = :id', { h: h2.id, u: until_, id: moves()[0].id }); };
  await lying(-(nowS() - 30));
  assert.deepEqual(await MV.sweepKept(), { removed: 0, left: 1, stale: 0 });
  assert.ok(fd2.homes.has(key(a)));
  db.run('UPDATE member_moves SET keep_until = :u', { u: -(nowS() - MV.CLAIM_S - 5) });
  assert.deepEqual(await MV.sweepKept(), { removed: 1, left: 0, stale: 0 });
  assert.equal(fd2.homes.has(key(a)), false);
  // a removal that fails gives its claim back: due again at once, and never "in the future" for an undo
  await lying(1);
  fd2.fail = (q) => (q.method === 'POST' && /create\?name=mam-quota/.test(q.path) ? 500 : undefined);
  assert.deepEqual(await MV.sweepKept(), { removed: 0, left: 1, stale: 0 });
  fd2.fail = null;
  assert.ok(moves()[0].keep_until > 0 && moves()[0].keep_until <= nowS());
  assert.deepEqual(await MV.sweepKept(), { removed: 1, left: 0, stale: 0 });
});

test('giving way: an account removal during the copy ends with nothing on either host, at the first try', async () => {
  await homeOn1();
  let open;
  fd1.move.outGate = new Promise((r) => { open = r; });
  quick(); MV._deps.retryMs = 10;
  const moving = MV.moveMember(a.id, h2.id).then(() => 'moved', (e) => e);
  await until(() => fd1.calls(/moveout-u\d+\/start/).length, 'the copy to begin');
  assert.deepEqual(await R.destroyHome(a.id), { home: 'removed' });
  assert.equal((await moving).wanted, true);
  open();
  assert.deepEqual([fd1.homes.has(key(a)), fd2.homes.has(key(a)), moves().filter((m) => m.keep_host > 0 || m.state === 'copying').length], [false, false, 0]);
  assert.deepEqual(helpersLeft(), []);
});

test('giving way: a row that cannot be written at first is ended at the second try, and the member is not kept out', async () => {
  const data = await homeOn1();
  const o = other();
  db.run('PRAGMA busy_timeout = 30');
  MV._deps.wantMs = 600000;
  MV._deps.step = async (s) => { if (s === 'made') { HS.want(moves()[0].id); o.exec('BEGIN IMMEDIATE'); } }; // a start waits, and another process holds the database
  let waited = 0;
  MV._deps.sleep = async (ms) => { if (ms === MV._deps.retryMs) { waited++; assert.ok(HS.moving(a.id), 'the first try could not end the row'); o.exec('ROLLBACK'); } };
  try { await assert.rejects(MV.moveMember(a.id, h2.id), WANTED); } finally { try { o.exec('ROLLBACK'); } catch { /* ended above */ } o.close(); db.run('PRAGMA busy_timeout = 5000'); }
  assert.equal(waited, 1);
  gaveWay(data);
  assert.equal(fd2.homes.has(key(a)), false);
});

test('nothing between the lock and the work can leave the lock behind', async () => {
  await homeOn1();
  MV._deps.limits = () => { throw new Error('no tier to be read'); };
  await assert.rejects(MV.moveMember(a.id, h2.id), /no tier to be read/);
  assert.deepEqual(moves().filter((m) => m.state === 'copying'), [], 'what can throw is asked before the lock');
  MV._deps.limits = keepMv.limits;
  MV._deps.step = async (s) => { if (s === 'locked') throw new Error('broke at once'); };
  await assert.rejects(MV.moveMember(a.id, h2.id), /broke at once/);
  assert.deepEqual(moves().map((m) => m.state), ['failed']);
  assert.equal(HS.moving(a.id), null);
  assert.equal((await R.ensure(a.id)).host, 'local');
});

test('whose home: a mover that died while the target home was being made leaves at most an empty directory, and only that is removed', async () => {
  const data = await homeOn1();
  const seen = {};
  MV._deps.step = async (s) => { if (s === 'making' || s === 'made') seen[s] = moves()[0].dirty; };
  await MV.moveMember(a.id, h2.id);
  assert.deepEqual(seen, { making: 2, made: 1 }, 'the row says "being made" before the helper is asked for');
  await MV.moveBack(a.id); await MV.dropKept(a.id); db.run('DELETE FROM member_moves');
  const died = () => db.run("INSERT INTO member_moves (user_id, from_host, to_host, state, started_at, beat, dirty) VALUES (:u, 1, :t, 'copying', :n, :n, 2)", { u: a.id, t: h2.id, n: nowS() - 200 });
  // the helper had made the home, the mover died before it could say so
  await D.makeHomeOn(a.id, h2); died();
  assert.deepEqual(await MV.sweepKept(), { removed: 1, left: 0, stale: 1 });
  assert.equal(fd2.homes.has(key(a)), false, 'the empty home is gone: the next move there is not refused for it');
  // the same row over a directory with something in it: not that move's, never emptied
  const stranger = Buffer.from('nobody knows whose');
  fd2.homes.set(key(a), stranger); died();
  assert.deepEqual(await MV.sweepKept(), { removed: 1, left: 0, stale: 1 });
  assert.ok(fd2.homes.get(key(a)).equals(stranger));
  assert.deepEqual(moves().map((m) => [m.state, m.keep_host]), [['failed', 0], ['failed', 0]]);
  assert.ok(fd1.homes.get(key(a)).equals(data));
});

test('the rule leaves a member alone for a week after two moves of theirs gave way', async () => {
  const { b, c } = await fullHost1();
  const gave = (daysAgo) => db.run("INSERT INTO member_moves (user_id, from_host, to_host, by, state, why, wanted, started_at) VALUES (:u, 1, :t, 'rebalance', 'refused', 'wanted', 1, :n)", { u: b.id, t: h2.id, n: nowS() - daysAgo * DAY });
  gave(3);
  assert.equal((await MV.decide()).uid, b.id, 'once is not a habit');
  gave(2);
  assert.equal((await MV.decide()).uid, c.id, 'twice in a week: the next member');
  db.run('UPDATE member_moves SET started_at = started_at - :w', { w: 6 * DAY });
  assert.equal((await MV.decide()).uid, b.id, 'a week later they may be tried again');
});

test('giving way: a mark that comes together with another failure is still a give-way, not a failed move', async () => {
  const data = await homeOn1();
  MV._deps.wantMs = 600000; // the mover's own look does not see the mark before the copy has failed
  fd2.move.inCode = 2; // the unpacker fails half-way
  fd2.fail = (q) => { if (/movein-u\d+\/start/.test(q.path)) HS.want(moves()[0].id); return undefined; }; // and a start asks meanwhile
  const e = await MV.moveMember(a.id, h2.id).then(() => 'moved', (x) => x);
  fd2.move = {}; fd2.fail = null;
  assert.deepEqual([e.code, e.wanted], ['mam_move_refused', true]);
  gaveWay(data);
  assert.equal(fd2.homes.has(key(a)), false);
});
