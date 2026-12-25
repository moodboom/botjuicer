// relay.test.js: the Connect-a-computer relay (server/lib/relay.js) with a stand-in agent, and sandbox/bin/mam-connect against it.
import { addUser, freshDb, makeApp } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

await freshDb();
const { connectCredential } = await import('../../server/lib/chatd.js');
const conn = await import('../../server/lib/connect.js');
const relay = await import('../../server/lib/relay.js');
const db = await import('../../server/lib/db.js');
const MAM_CONNECT = fileURLToPath(new URL('../../sandbox/bin/mam-connect', import.meta.url));
let app, port, alice, bob;
before(async () => {
  process.env.MAM_CONNECT = '1';
  app = await makeApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = app.server.address().port;
  alice = await addUser(); bob = await addUser();
  mAlice = pair(alice, 'authpc'); mBob = pair(bob, 'authpc'); mNew = pair(alice, 'x', false);
});
after(async () => { await app.close(); });

const until = async (f, ms = 4000) => { for (const t0 = Date.now(); Date.now() - t0 < ms;) { const v = f(); if (v) return v; await new Promise((r) => setTimeout(r, 10)); } throw new Error('timeout'); };
function sock(path, bearer) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/bp/v1/connect/${path}`, { headers: bearer ? { Authorization: `Bearer ${bearer}` } : {} });
  ws.binaryType = 'arraybuffer';
  const c = { ws, got: [], closed: null, failed: false };
  ws.onmessage = (ev) => c.got.push(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data));
  ws.onclose = (ev) => { c.closed = ev.code; };
  ws.onerror = () => { c.failed = true; };
  c.open = new Promise((ok) => { ws.onopen = () => ok(true); ws.addEventListener('error', () => ok(false)); });
  c.bytes = () => Buffer.concat(c.got.filter((g) => typeof g !== 'string')).toString();
  return c;
}
const PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest mam-connect';
const HOSTKEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIhost';
// A paired machine of <user> (the real pairing path): { id, token, name }.
function pair(user, name, register = true) {
  for (const o of conn.listMachines(user.id)) if (o.name === name) conn.removeMachine(user.id, o.id); // a fresh machine of that name each time
  const r = conn.redeemCode(conn.createCode(user.id, 'windows', PUB).code);
  const { name: n } = register ? conn.registerMachine(r.machineId, r.token, { name, ssh_user: 'me', ssh_port: 22, host_key: HOSTKEY }) : { name: '' };
  return { id: r.machineId, token: r.token, name: n };
}
// A stand-in agent for <user>/<name>: answers every `open <id>` with a data socket that echoes what it gets, upper-cased.
async function agent(user, name) {
  const m = pair(user, name);
  const q = `agent?m=${m.id}`;
  const tok = m.token;
  const control = sock(q, tok);
  assert.equal(await control.open, true);
  const datas = [];
  control.ws.addEventListener('message', (ev) => {
    const m = /^open ([0-9a-f]{32})$/.exec(String(ev.data));
    if (!m) return;
    const d = sock(`${q}&data=${m[1]}`, tok);
    d.ws.addEventListener('message', (e) => d.ws.send(Buffer.from(Buffer.from(e.data).toString().toUpperCase())));
    datas.push(d);
  });
  await until(() => relay.connectedMachines(user.id).includes(name));
  return { control, datas, m };
}

let mAlice, mBob, mNew;
test('auth: off = 404, wrong or foreign credential = 401 before any upgrade', async () => {
  process.env.MAM_CONNECT = '';
  assert.equal((await app.inject({ url: `/api/bp/v1/connect/dial?uid=${alice.id}&name=pc`, headers: { authorization: `Bearer ${connectCredential(alice.id)}` } })).statusCode, 404);
  process.env.MAM_CONNECT = '1';
  for (const [path, bearer] of [
    [`dial?uid=${alice.id}&name=pc`, ''],
    [`dial?uid=${alice.id}&name=pc`, connectCredential(bob.id)],
    [`dial?uid=${alice.id}&name=pc`, mAlice.token],
    [`agent?m=${mAlice.id}`, connectCredential(alice.id)],
    [`agent?m=${mAlice.id}`, mBob.token],
    [`agent?m=${mAlice.id}`, ''],
    [`agent?m=999999`, mAlice.token],
    [`agent?m=${mNew.id}`, mNew.token], // paired but never registered
    [`agent?uid=${alice.id}&name=pc`, mAlice.token],
    [`dial?uid=999999&name=pc`, 'f'.repeat(64)],
  ]) assert.equal(await sock(path, bearer).open, false, path);
});

test('dial with no agent connected fails at once (4404)', async () => {
  const d = sock(`dial?uid=${alice.id}&name=nowhere`, connectCredential(alice.id));
  await d.open;
  assert.equal(await until(() => d.closed), 4404);
});

test('a tunnel carries bytes both ways, keeps the bytes sent before pairing, and closes both ends', async () => {
  const a = await agent(alice, 'pc');
  const d = sock(`dial?uid=${alice.id}&name=pc`, connectCredential(alice.id));
  await d.open;
  d.ws.send(Buffer.from('ssh-2.0-early ')); // before the agent's data socket exists
  await until(() => a.datas.length === 1);
  d.ws.send(Buffer.from('later'));
  await until(() => d.bytes() === 'SSH-2.0-EARLY LATER');
  const big = Buffer.alloc(900000, 'x'); // under the 1 MiB frame cap, well over the pause threshold in sum
  for (let i = 0; i < 4; i++) d.ws.send(big);
  await until(() => d.bytes().length === 19 + 4 * big.length, 8000);
  d.ws.close(1000);
  await until(() => a.datas[0].closed);
  assert.deepEqual(relay.connectedMachines(alice.id), ['pc']);
  a.control.ws.close();
  await until(() => relay.connectedMachines(alice.id).length === 0);
});

test('a member cannot dial another member machine, and an agent cannot answer a tunnel that is not its own', async () => {
  const a = await agent(alice, 'pc');
  const b = await agent(bob, 'pc');
  const d = sock(`dial?uid=${bob.id}&name=${b.m.name}`, connectCredential(bob.id));
  await d.open;
  await until(() => b.datas.length === 1);
  assert.equal(a.datas.length, 0);
  const d2 = sock(`dial?uid=${alice.id}&name=${a.m.name}`, connectCredential(alice.id));
  await d2.open;
  await until(() => a.datas.length === 1);
  const id = 'f'.repeat(32);
  const own = sock(`agent?m=${a.m.id}&data=${'e'.repeat(32)}`, b.m.token); // another member's token on my machine id
  await own.open;
  assert.equal(own.failed, true);
  const thief = sock(`agent?m=${b.m.id}&data=${id}`, b.m.token);
  await thief.open;
  assert.equal(await until(() => thief.closed), 4404);
  const bobTunnel = (await until(() => b.control.got.find((g) => /^open /.test(g)))).slice(5);
  const thief2 = sock(`agent?m=${a.m.id}&data=${bobTunnel}`, a.m.token); // alice's own, valid token cannot answer BOB's tunnel
  await thief2.open;
  assert.equal(await until(() => thief2.closed), 4404);
  assert.equal(b.datas.length, 1);
  for (const x of [a, b]) x.control.ws.close();
  d.ws.close(); d2.ws.close();
});

test('mam-connect: stdin/stdout through the tunnel; a machine that is not connected exits 1 fast', async () => {
  const a = await agent(alice, 'pc');
  const env = { ...process.env, MAM_CONNECT_URL: `http://127.0.0.1:${port}/api/bp/v1/connect`, MAM_CONNECT_CREDENTIAL: connectCredential(alice.id), MAM_CONNECT_UID: String(alice.id) };
  const run = (args, input) => new Promise((ok) => {
    const p = spawn(process.execPath, [MAM_CONNECT, ...args], { env });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; if (input && out === input.toUpperCase()) p.stdin.end(); });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => ok({ code, out, err }));
    if (input) p.stdin.write(input);
  });
  assert.deepEqual(await run(['pc'], 'hello beta'), { code: 0, out: 'HELLO BETA', err: '' });
  assert.equal((await run(['--status', 'pc'])).code, 0);
  const off = await run(['gone']);
  assert.equal(off.code, 1);
  assert.match(off.err, /gone is not connected/);
  assert.equal((await run([])).code, 2);
  a.control.ws.close();
});

test('a removed machine: its control socket is closed (4001), the token no longer connects, others stay', async () => {
  const a = await agent(alice, 'gone-pc');
  const other = await agent(alice, 'stays-pc');
  conn.removeMachine(alice.id, a.m.id);
  relay.dropMachine(alice.id, 'gone-pc');
  assert.equal(await until(() => a.control.closed), 4001);
  assert.equal(await sock(`agent?m=${a.m.id}`, a.m.token).open, false);
  const d = sock(`dial?uid=${alice.id}&name=gone-pc`, connectCredential(alice.id));
  await d.open;
  assert.equal(await until(() => d.closed), 4404);
  assert.ok(relay.connectedMachines(alice.id).includes('stays-pc'));
  other.control.ws.close();
});

test('at most 8 tunnels per member: the 9th dial is closed 4429, another member is unaffected', async () => {
  const a = await agent(alice, 'busy-pc');
  const b = await agent(bob, 'busy-pc');
  const dials = [];
  for (let i = 0; i < 8; i++) { const d = sock(`dial?uid=${alice.id}&name=busy-pc`, connectCredential(alice.id)); await d.open; dials.push(d); }
  await until(() => a.datas.length === 8);
  const ninth = sock(`dial?uid=${alice.id}&name=busy-pc`, connectCredential(alice.id));
  await ninth.open;
  assert.equal(await until(() => ninth.closed), 4429);
  const bd = sock(`dial?uid=${bob.id}&name=busy-pc`, connectCredential(bob.id));
  await bd.open;
  await until(() => b.datas.length === 1);
  assert.equal(bd.closed, null);
  dials[0].ws.close(1000); // a tunnel ended frees a slot
  await until(() => a.datas[0].closed); // the relay saw both ends close
  const again = sock(`dial?uid=${alice.id}&name=busy-pc`, connectCredential(alice.id));
  await again.open;
  await until(() => a.datas.length === 9);
  for (const d of [...dials, again, bd]) d.ws.close(); a.control.ws.close(); b.control.ws.close();
});

test('set-up gate: the sandbox dial of a member who is not set up is refused (422) before the upgrade; the agent socket is not gated', async () => {
  process.env.MAM_TWOSTEP_REQUIRED = '1';
  try {
    const r = await app.inject({ url: `/api/bp/v1/connect/dial?uid=${alice.id}&name=pc`, headers: { authorization: `Bearer ${connectCredential(alice.id)}` } });
    assert.deepEqual([r.statusCode, r.json().code], [422, 'bp_2fa_required']);
    assert.equal(await sock(`dial?uid=${alice.id}&name=pc`, connectCredential(alice.id)).open, false);
    assert.equal(await sock(`agent?m=${mAlice.id}`, mAlice.token).open, true); // the machine's own token: not the sandbox
    db.run('UPDATE users SET totp_secret = :s, totp_confirmed_at = 5 WHERE id = :id', { s: 'x', id: alice.id });
    assert.equal(await sock(`dial?uid=${alice.id}&name=pc`, connectCredential(alice.id)).open, true);
  } finally { process.env.MAM_TWOSTEP_REQUIRED = '0'; }
});

// ---- one computer, several systems under one host name ----
let carol;
before(async () => { carol = await addUser(); });
const HWX = 'e'.repeat(64);
// Another system of computer <name>: a paired machine registered with the same hardware id (so it shares the name), its agent connected.
async function system(user, name, os, flavor = '') {
  const r = conn.redeemCode(conn.createCode(user.id, os, PUB).code, os);
  const reg = conn.registerMachine(r.machineId, r.token, { name, ssh_user: 'me', ssh_port: 22, host_key: HOSTKEY, hw: HWX, flavor, shell: os === 'windows' ? 'powershell' : '' });
  assert.equal(reg.name, name);
  const q = `agent?m=${r.machineId}`;
  const control = sock(q, r.token);
  assert.equal(await control.open, true);
  const datas = [];
  control.ws.addEventListener('message', (ev) => {
    const m = /^open ([0-9a-f]{32})$/.exec(String(ev.data));
    if (!m) return;
    const d = sock(`${q}&data=${m[1]}`, r.token);
    d.ws.addEventListener('message', (e) => d.ws.send(Buffer.from(`${os.toUpperCase()}:${Buffer.from(e.data)}`)));
    datas.push(d);
  });
  await until(() => relay.liveMachine(user.id, name)?.id === r.machineId);
  return { id: r.machineId, control, datas };
}
const dialTo = async (name) => { const d = sock(`dial?uid=${carol.id}&name=${name}`, connectCredential(carol.id)); await d.open; return d; };
const which = (name, bearer = connectCredential(carol.id)) => app.inject({ url: `/api/bp/v1/connect/which?uid=${carol.id}&name=${name}`, headers: { authorization: `Bearer ${bearer}` } });

test('systems of one computer: a dial reaches the connected one (the latest when both are), none connected = 4404; which says what is up', async () => {
  const w = await system(carol, 'gamma', 'windows');
  const l = await system(carol, 'gamma', 'linux', 'arch'); // connected later: the live one
  assert.deepEqual(conn.listMachines(carol.id).filter((m) => m.name === 'gamma').map((m) => m.os), ['windows', 'linux']);
  let d = await dialTo('gamma');
  d.ws.send(Buffer.from('hi'));
  await until(() => d.bytes() === 'LINUX:hi');
  assert.equal(w.datas.length, 0);
  d.ws.close(1000);
  let r = (await which('gamma')).json();
  assert.deepEqual([r.up, r.os, r.flavor, r.shell], [true, 'linux', 'arch', '']);
  assert.deepEqual(r.systems, [{ os: 'windows', flavor: '', up: false }, { os: 'linux', flavor: 'arch', up: true }]);
  l.control.ws.close(); // the Linux system went down; Windows booted (its agent is still the only one up)
  await until(() => relay.liveMachine(carol.id, 'gamma')?.id === w.id);
  d = await dialTo('gamma');
  d.ws.send(Buffer.from('yo'));
  await until(() => d.bytes() === 'WINDOWS:yo');
  d.ws.close(1000);
  r = (await which('gamma')).json();
  assert.deepEqual([r.up, r.os, r.shell], [true, 'windows', 'powershell']);
  w.control.ws.close();
  await until(() => !relay.liveMachine(carol.id, 'gamma'));
  r = (await which('gamma')).json();
  assert.deepEqual([r.up, r.os, r.systems.map((s) => s.up)], [false, undefined, [false, false]]);
  const gone = await dialTo('gamma');
  assert.equal(await until(() => gone.closed), 4404);
});

test('connect/which: unknown name 404, bad or foreign credential 401, off 404; mam-connect which prints one word and the exit code', async () => {
  const l = await system(carol, 'dual', 'linux', 'ubuntu');
  assert.equal((await which('nobody-here')).statusCode, 404);
  assert.equal((await which('dual', connectCredential(bob.id))).statusCode, 401);
  assert.equal((await which('dual', '')).statusCode, 401);
  assert.equal((await app.inject({ url: `/api/bp/v1/connect/which?uid=${carol.id}&name=dual` })).statusCode, 401);
  const env = { ...process.env, MAM_CONNECT_URL: `http://127.0.0.1:${port}/api/bp/v1/connect`, MAM_CONNECT_CREDENTIAL: connectCredential(carol.id), MAM_CONNECT_UID: String(carol.id) };
  const run = (args, e = env) => new Promise((ok) => {
    const p = spawn(process.execPath, [MAM_CONNECT, ...args], { env: e });
    let out = '', err = '';
    p.stdout.on('data', (x) => { out += x; }); p.stderr.on('data', (x) => { err += x; });
    p.on('close', (code) => ok({ code, out, err }));
  });
  assert.deepEqual(await run(['which', 'dual']), { code: 0, out: 'linux ubuntu\n', err: '' });
  l.control.ws.close();
  await until(() => !relay.liveMachine(carol.id, 'dual'));
  assert.deepEqual(await run(['which', 'dual']), { code: 1, out: 'off\n', err: '' });
  assert.equal((await run(['which', 'nobody-here'])).code, 2);
  assert.equal((await run(['which'])).code, 2);
  assert.equal((await run(['which', 'dual'], { ...env, MAM_CONNECT_CREDENTIAL: 'f'.repeat(64) })).code, 2);
  process.env.MAM_CONNECT = '';
  assert.equal((await which('dual')).statusCode, 404);
  process.env.MAM_CONNECT = '1';
});
