// agent-unix.test.js: the python agent of "Connect a Mac / Linux computer" (connect/unix/agent.py) against the real relay: a real
// `python3 agent.py` child dials the test server over ws://, a local TCP echo server stands in for sshd, and a dial socket (the sandbox side)
// talks through the tunnel. Skipped when python3 is not on PATH.
import { addUser, freshDb, makeApp } from '../helpers.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

const HAVE_PY = spawnSync('python3', ['--version']).status === 0;
await freshDb();
const { connectCredential } = await import('../../server/lib/chatd.js');
const conn = await import('../../server/lib/connect.js');
const relay = await import('../../server/lib/relay.js');
const AGENT = fileURLToPath(new URL('../../connect/unix/agent.py', import.meta.url));
const PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest mam-connect';
const HOSTKEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIhost';
let app, port, user, mach, echo, echoPort, child, out = '';
const conns = new Set();

before(async () => {
  if (!HAVE_PY) return;
  process.env.MAM_CONNECT = '1';
  app = await makeApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = app.server.address().port;
  user = await addUser();
  const r = conn.redeemCode(conn.createCode(user.id, 'linux', PUB).code);
  mach = { id: r.machineId, token: r.token, name: conn.registerMachine(r.machineId, r.token, { name: 'unixbox', ssh_user: 'me', ssh_port: 22, host_key: HOSTKEY }).name };
  // a stand-in sshd: echoes every byte back, upper-cased
  echo = createServer((s) => { conns.add(s); s.on('close', () => conns.delete(s)); s.on('error', () => {}); s.on('data', (d) => s.write(Buffer.from(d.toString('latin1').toUpperCase(), 'latin1'))); });
  await new Promise((ok) => echo.listen(0, '127.0.0.1', ok));
  echoPort = echo.address().port;
  child = spawn('python3', ['-I', AGENT, '--site', `http://127.0.0.1:${port}`, '--machine', String(mach.id), '--ssh-port', String(echoPort)], { env: { ...process.env, MAM_AGENT_TOKEN: mach.token, PYTHONDONTWRITEBYTECODE: '1' } });
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
});
after(async () => {
  if (child) child.kill('SIGKILL');
  for (const s of conns) s.destroy();
  if (echo) echo.close();
  if (app) await app.close();
});

const until = async (f, ms = 6000) => { for (const t0 = Date.now(); Date.now() - t0 < ms;) { const v = f(); if (v) return v; await new Promise((r) => setTimeout(r, 20)); } throw new Error(`timeout; agent output:\n${out}`); };
function dial() {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/bp/v1/connect/dial?uid=${user.id}&name=${mach.name}`, { headers: { Authorization: `Bearer ${connectCredential(user.id)}` } });
  ws.binaryType = 'arraybuffer';
  const d = { ws, got: [], closed: null };
  ws.onmessage = (ev) => d.got.push(Buffer.from(ev.data));
  ws.onclose = (ev) => { d.closed = ev.code; };
  d.len = () => d.got.reduce((n, b) => n + b.length, 0);
  d.bytes = () => Buffer.concat(d.got);
  d.open = new Promise((ok) => { ws.onopen = () => ok(true); ws.onerror = () => ok(false); });
  return d;
}

test('the python agent connects and a tunnel carries bytes both ways, 64-bit lengths included', { skip: !HAVE_PY && 'python3 is not on PATH' }, async () => {
  await until(() => relay.connectedMachines(user.id).includes(mach.name));
  const d = dial();
  assert.equal(await d.open, true);
  d.ws.send(Buffer.from('ssh-2.0-hello '));
  await until(() => d.bytes().toString() === 'SSH-2.0-HELLO ');
  // 300 KB in one frame (a 64-bit length for the agent to read; the echo writes it back in pieces, each its own frame to the relay)
  const big = Buffer.alloc(300000);
  for (let i = 0; i < big.length; i++) big[i] = 97 + (i % 26);
  d.ws.send(big);
  await until(() => d.len() === 14 + big.length);
  assert.ok(d.bytes().subarray(14).equals(Buffer.from(big.toString('latin1').toUpperCase(), 'latin1')), 'bytes intact and in order');
  // a 70 KB frame (16-bit boundary crossed) and a burst of small ones, still in order
  d.ws.send(Buffer.alloc(70000, 'b'));
  for (let i = 0; i < 50; i++) d.ws.send(Buffer.from(`m${i};`));
  const tail = Array.from({ length: 50 }, (_, i) => `M${i};`).join('');
  await until(() => d.len() === 14 + big.length + 70000 + tail.length);
  assert.equal(d.bytes().subarray(14 + big.length + 70000).toString(), tail);
  d.ws.close(1000);
  await until(() => conns.size === 0); // closing the dial ends the agent's tcp connection to "sshd"
  assert.ok(/tunnel [0-9a-f]{8} closed after/.test(out) || await until(() => /tunnel [0-9a-f]{8} closed after/.test(out)));
});

test('a stand-in sshd that closes ends the tunnel for the dial side too', { skip: !HAVE_PY && 'python3 is not on PATH' }, async () => {
  const d = dial();
  assert.equal(await d.open, true);
  d.ws.send(Buffer.from('x'));
  await until(() => d.len() === 1);
  for (const s of conns) s.end();
  assert.equal(await until(() => d.closed), 1000);
});

test('the agent redials after the relay drops its control socket, and keeps serving', { skip: !HAVE_PY && 'python3 is not on PATH' }, async () => {
  const before = (out.match(/ connected$/gm) || []).length;
  relay.dropMachine(user.id, mach.name, 4002, 'renamed'); // the same close a rename does
  await until(() => (out.match(/ connected$/gm) || []).length > before);
  assert.match(out, /disconnected after \d+s: closed by the relay \(4002 renamed\); retry in 1 s/);
  await until(() => relay.connectedMachines(user.id).includes(mach.name));
  const d = dial();
  assert.equal(await d.open, true);
  d.ws.send(Buffer.from('again'));
  await until(() => d.bytes().toString() === 'AGAIN');
  d.ws.close(1000);
});

test('a wrong token never connects (the agent keeps retrying with backoff)', { skip: !HAVE_PY && 'python3 is not on PATH' }, async () => {
  let log = '';
  const bad = spawn('python3', ['-I', AGENT, '--site', `http://127.0.0.1:${port}`, '--machine', String(mach.id), '--ssh-port', '9'], { env: { ...process.env, MAM_AGENT_TOKEN: 'f'.repeat(64), PYTHONDONTWRITEBYTECODE: '1' } });
  bad.stdout.on('data', (d) => { log += d; });
  try {
    await until(() => /connect failed: ConnectionError: the relay refused the connection \(HTTP\/1\.1 401/.test(log));
    assert.doesNotMatch(log, / connected$/m);
  } finally { bad.kill('SIGKILL'); }
});

test('the python WebSocket reader joins fragments around a ping (answered with a pong), reads 64-bit lengths, and sees a close', { skip: !HAVE_PY && 'python3 is not on PATH' }, () => {
  const code = `
import importlib.util, socket, struct, sys, threading
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('agent', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
a, b = socket.socketpair()
ws = m.WS.__new__(m.WS); ws.sock = a; ws.buf = b''; ws.wlock = threading.Lock(); ws.iolock = threading.Lock(); ws.idle = 5; ws.done = threading.Event()
def fr(op, data, fin=True, ln=None):
    n = len(data)
    head = bytes([(0x80 if fin else 0) | op])
    if n < 126: head += bytes([n])
    elif n < 65536: head += bytes([126]) + struct.pack('>H', n)
    else: head += bytes([127]) + struct.pack('>Q', n)
    return head + data
big = bytes(range(256)) * 400  # 102400 bytes: a 64-bit length frame
b.sendall(fr(1, b'hel', fin=False) + fr(9, b'p') + fr(0, b'l', fin=False) + fr(0, b'o') + fr(2, big) + fr(8, struct.pack('>H', 4002) + b'renamed'))
print(ws.recv())
print(ws.recv()[1] == big)
try:
    ws.recv()
except m.Closed as e:
    print(e.code, e.reason)
# the pong for the ping came back masked: 0x8A, 0x81, mask(4), 1 byte
pong = b.recv(7); print(pong[0], pong[1] & 0x7f, bytes(c ^ pong[2 + i % 4] for i, c in enumerate(pong[6:], 0))[:1])
`;
  const r = spawnSync('python3', ['-I', '-c', code, AGENT], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "(1, b'hello')\nTrue\n4002 renamed\n138 1 b'p'");
});
