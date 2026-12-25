// relay.js: the "Connect a computer" relay (docs/design/connect-computer.md, piece 2). Two WebSocket endpoints under /api/bp/v1/connect:
//   agent?m=<machine id>                the member's computer: ONE standing control socket (text frames from us: `open <id>`, `hb`)
//   agent?m=<machine id>&data=<id>      the same computer answering `open <id>`: one data socket per tunnel, piped to its own sshd
//   dial?uid=<uid>&name=<machine>       the member's sandbox (sandbox/bin/mam-connect, an ssh ProxyCommand): one socket per ssh connection
// plus the installer's one public POST register?m=<id> (lib/connect.js registerMachine). Machines come from the `machines` table
// (lib/connect.js): an agent's bearer is ITS machine's token, checked with machineForToken, so one machine is revoked alone (removeMachine
// + dropMachine). The in-memory key is the machine id: several systems of one computer share a name, and a dial goes to the one connected now.
// The app only pipes binary frames between a dial and the data socket of the SAME member + machine: ssh runs end to end, we carry
// ciphertext. PUBLIC routes (neither end is a browser: no cookie, no CSRF, no Origin rule); auth = Authorization: Bearer, checked in
// constant time before the upgrade (the media.js pattern): dial = connectCredential(uid) recomputed from the uid in the query. OFF unless
// MAM_CONNECT=1 (404). A member may hold at most MAX_TUNNELS tunnels (pending + open): a dial beyond that closes 4429. No bytes/day cap yet.
// Liveness: every socket gets a protocol ping each MAM_CONNECT_PING_S (25 s; Cloudflare drops a socket idle for 100 s) and is
// terminated when the previous one went unanswered; a control socket also gets the text frame `hb` so the agent can time out a dead line.
// A dial fails FAST: close 4404 when the machine is not connected, 4408 when its agent does not open the data socket within 10 s.
// Every connect / disconnect / tunnel end is logged with its age, bytes and close code: the record for the edge-drop question.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFile, rename, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { config } from './config.js';
import { all, get } from './db.js';
import { connectCredential } from './chatd.js';
import { notReadyUid } from './ready.js';
import { MACHINE_NAME, machineForToken, probeMachine, registerMachine, syncMachines, touchMachine } from './connect.js';

export { MACHINE_NAME };

export const connectEnabled = () => process.env.MAM_CONNECT === '1';
const MAX_TUNNELS = 8;
const PAIR_MS = 10000;
const HIGH = 1 << 20; // pause the reading side while the writing side has this much queued
const LOW = 1 << 18;

const agents = new Map(); // machine id -> { socket, uid, name, at }: one control socket per SYSTEM (several systems of one computer share a name)
const pending = new Map(); // tunnel id -> { key, label, dial, buf, hold, timer }
const openTunnels = new Map(); // key (`${uid}:${machine id}`) -> number of open tunnels (for the per-member cap)
const sockets = new Set(); // every relay socket, for the ping sweep
let sweep = null;

const digest = (s) => createHash('sha256').update(String(s)).digest();
const same = (a, b) => timingSafeEqual(digest(a), digest(b));
// Every line also goes to connect.log next to the database (kept across rolls, which replace the container and its console log:
// the tunnel-drop question of 2026-12-10 could not be answered because the record was gone). One previous file is kept at 2 MB.
const LOG_FILE = process.env.MAM_CONNECT_LOG === '0' ? '' : join(dirname(config.dbFile), 'connect.log');
let logChain = Promise.resolve();
const log = (msg) => {
  console.log(`connect: ${msg}`);
  if (!LOG_FILE) return;
  const line = `${new Date().toISOString()} ${msg}\n`;
  logChain = logChain.then(async () => {
    const st = await stat(LOG_FILE).catch(() => null);
    if (st && st.size > 2 * 1024 * 1024) await rename(LOG_FILE, `${LOG_FILE}.1`);
    await appendFile(LOG_FILE, line);
  }).catch(() => {});
};
const age = (t0) => `${Math.round((Date.now() - t0) / 1000)}s`;

const bearerOf = (req) => /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1] || '';
const off = (reply) => { reply.code(404).send({ ok: false, error: 'not found' }); };

const auth = (kind) => (req, reply, done) => {
  if (!connectEnabled()) { off(reply); return; }
  const bearer = bearerOf(req);
  let ok = false;
  if (kind === 'agent') {
    req.machine = bearer ? machineForToken(req.query.m, bearer) : null;
    ok = !!req.machine;
  } else {
    const uid = Number(req.query.uid);
    const name = String(req.query.name || '');
    ok = Number.isInteger(uid) && uid > 0 && MACHINE_NAME.test(name) && bearer && get('SELECT 1 AS x FROM users WHERE id = :uid', { uid })
      && same(bearer, connectCredential(uid));
  }
  if (!ok) { reply.code(401).send({ ok: false, error: 'bad credential' }); return; }
  if (kind !== 'agent') { // the sandbox's dial is gated like every token route (lib/ready.js); the machine agent is not the sandbox
    const why = notReadyUid(req.query.uid);
    if (why) { reply.code(422).send({ ok: false, code: why.code, message: why.message }); return; }
  }
  done();
};

function track(socket) {
  socket.alive = true;
  sockets.add(socket);
  socket.on('pong', () => { socket.alive = true; });
  socket.on('message', () => { socket.alive = true; }); // a socket that carries data is alive, whatever became of the pong
  socket.on('close', () => sockets.delete(socket));
  socket.on('error', () => {});
  if (!sweep) {
    sweep = setInterval(() => {
      for (const s of sockets) {
        // A socket we PAUSED ourselves (pipe: the other side is slow) cannot deliver its pong: that is back-pressure, not a dead line.
        if (!s.alive && !s.isPaused) { log(`socket terminated: no pong${s.control ? ' (control)' : ''}`); s.terminate(); continue; }
        s.alive = false;
        try { s.ping(); if (s.control) s.send('hb'); } catch { /* closing */ }
      }
    }, (Number(process.env.MAM_CONNECT_PING_S) || 25) * 1000);
    sweep.unref();
  }
}

// One direction of a tunnel: binary frames a -> b, pausing a while b's send queue is long.
function pipe(a, b, count) {
  a.on('message', (d) => {
    if (b.readyState !== 1) return;
    count(d.length);
    b.send(d, { binary: true }, () => { if (a.isPaused && b.bufferedAmount < LOW) a.resume(); });
    if (b.bufferedAmount > HIGH) a.pause();
  });
}

function agentConn(socket, req) {
  const { id: machineId, uid, name } = req.machine;
  const key = `${uid}:${machineId}`;
  const label = `${uid}:${name}`;
  track(socket);
  if (req.query.data) return pair(socket, key, String(req.query.data), label);
  socket.control = true;
  touchMachine(machineId);
  const t0 = Date.now();
  const old = agents.get(machineId)?.socket;
  const entry = { socket, uid, name, at: Date.now() };
  agents.set(machineId, entry);
  if (old) old.close(4000, 'replaced');
  log(`agent ${label} connected${old ? ' (replaced the previous socket)' : ''}`);
  // the workspace signs in once the agent is up: the end-to-end check and the shell facts for context.md (at most every 10 min per machine)
  const row = get('SELECT shell, probed_at, probe_error FROM machines WHERE id = :id', { id: machineId });
  if (row?.shell && (row.probe_error || row.probed_at < Date.now() / 1000 - 600)) checkMachine(uid, machineId).catch(() => {});
  socket.on('close', (code) => {
    if (agents.get(machineId) === entry) agents.delete(machineId);
    touchMachine(machineId);
    log(`agent ${label} disconnected after ${age(t0)} code=${code}`);
  });
  return undefined;
}

// The system of computer `name` whose agent is connected now (the most recently connected when several are) -> { id, socket, name, at } | null.
export function liveMachine(uid, name) {
  let best = null;
  for (const [id, a] of agents) if (a.uid === Number(uid) && a.name === name && a.socket.readyState === 1 && (!best || a.at >= best.at)) best = { id, ...a };
  return best;
}

function dialConn(socket, req) {
  const uid = Number(req.query.uid);
  const live = liveMachine(uid, String(req.query.name));
  const key = `${uid}:${live ? live.id : 0}`;
  const label = `${uid}:${req.query.name}`;
  track(socket);
  const agent = live?.socket;
  let n = 0;
  for (const p of pending.values()) if (p.key.startsWith(`${uid}:`)) n++;
  for (const k of openTunnels.keys()) if (k.startsWith(`${uid}:`)) n += openTunnels.get(k);
  if (n >= MAX_TUNNELS) { socket.close(4429, 'too many connections'); return; }
  if (!agent || agent.readyState !== 1) { socket.close(4404, 'machine not connected'); return; }
  const id = randomBytes(16).toString('hex');
  const p = { key, label, dial: socket, buf: [], hold: (d) => p.buf.push(d), timer: null };
  p.timer = setTimeout(() => { pending.delete(id); log(`tunnel ${id.slice(0, 8)} ${label}: agent did not answer`); socket.close(4408, 'machine did not answer'); }, PAIR_MS);
  pending.set(id, p);
  socket.on('message', p.hold); // ssh speaks at once: keep its first bytes until the data socket is there
  socket.on('close', () => { clearTimeout(p.timer); pending.delete(id); });
  agent.send(`open ${id}`);
}

function pair(data, key, id, label = key) {
  const p = /^[0-9a-f]{32}$/.test(id) ? pending.get(id) : null;
  if (!p || p.key !== key) { data.close(4404, 'no such tunnel'); return; }
  pending.delete(id);
  clearTimeout(p.timer);
  const { dial } = p;
  const t = { t0: Date.now(), up: 0, down: 0, done: false };
  dial.off('message', p.hold);
  for (const d of p.buf) { t.up += d.length; data.send(d, { binary: true }); }
  pipe(dial, data, (n) => { t.up += n; });
  pipe(data, dial, (n) => { t.down += n; });
  const end = (who, other) => (code) => {
    if (!t.done) { t.done = true; log(`tunnel ${id.slice(0, 8)} ${label} closed by ${who} code=${code} after ${age(t.t0)} up=${t.up} down=${t.down}`); }
    if (other.readyState <= 1) other.close(1000);
  };
  dial.on('close', end('dial', data));
  data.on('close', end('agent', dial));
  openTunnels.set(key, (openTunnels.get(key) || 0) + 1);
  data.on('close', () => { const c = (openTunnels.get(key) || 1) - 1; if (c > 0) openTunnels.set(key, c); else openTunnels.delete(key); });
  log(`tunnel ${id.slice(0, 8)} ${label} open`);
}

// Sign in from the member's workspace (probeMachine) and, when what it found differs from what was known, rewrite the context.md of the
// projects that use the machine. -> probeMachine's answer (null = the workspace could not be asked).
// The probe signs in with `ssh <name>`, which reaches the system that is up: only that system's row may take the facts. Both callers run
// for a connected agent (agentConn, /check); one that is NOT the live system of its computer (another system connected after it) is not probed.
export async function checkMachine(uid, id) {
  const row = get('SELECT name FROM machines WHERE id = :id AND uid = :uid', { id: Number(id) || 0, uid });
  const live = row ? liveMachine(uid, row.name) : null;
  if (live && live.id !== Number(id)) return null;
  const r = await probeMachine(uid, id);
  if (r?.changed) {
    const { deliverContext, projectsWithMachine } = await import('./registry.js');
    for (const p of projectsWithMachine(uid, id)) await deliverContext(uid, p).catch(() => false);
  }
  return r;
}

// The machines of a member that have a control socket right now (the wizard's "Connected" will read this).
export const connectedMachines = (uid) => [...new Set([...agents.values()].filter((a) => a.uid === Number(uid) && a.socket.readyState === 1).map((a) => a.name))];
// The ids of the member's systems that have a control socket right now.
export const connectedMachineIds = (uid) => [...agents].filter(([, a]) => a.uid === Number(uid) && a.socket.readyState === 1).map(([id]) => id);

// Close a removed machine's control socket (its agent stops redialling: the token no longer checks out). A renamed machine's agent
// is closed the same way (4002) but redials at once and comes back under its new name.
// `id` given = only that system's socket; else every system of the computer `name`.
export function dropMachine(uid, name, code = 4001, why = 'removed', id = 0) {
  for (const [mid, a] of agents) if (a.uid === Number(uid) && (id ? mid === Number(id) : a.name === name)) a.socket.close(code, why);
}

// Needs @fastify/websocket on the app (index.js registers it once, for the chat too).
export async function relayRoutes(app) {
  app.get('/agent', { websocket: true, preValidation: auth('agent') }, agentConn);
  app.post('/register', (req, reply) => { // the installer's one call: bearer = the machine token, ?m=<id>
    if (!connectEnabled()) return off(reply);
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const id = Number(req.query.m);
    const r = registerMachine(id, bearerOf(req), b);
    log(`machine ${r.uid}:${r.name} registered${r.sibling ? ' (another system of that computer)' : ''}${r.replaced ? ` (replaces machine ${r.replaced.id})` : ''}`);
    const after = async () => {
      if (r.replaced) { // the same computer set up again: close the old agent's socket, keep its projects
        dropMachine(r.uid, r.replaced.name, 4001, 'removed', r.replaced.id);
        const { deliverContext, replaceMachine } = await import('./registry.js');
        for (const p of replaceMachine(r.uid, r.replaced.id, id)) await deliverContext(r.uid, p).catch(() => false);
      }
      await syncMachines(r.uid);
    };
    after().catch((e) => log(`sync after register failed: ${e.message}`)); // best effort, never awaited
    return { ok: true, name: r.name, replaced: !!r.replaced };
  });
  // The installer's last call (bearer = the machine token): is this computer's agent connected, and can the member's workspace sign in?
  // -> { ok, name, connected, signin: 'ok' | 'failed' | 'unknown', error }. 'unknown' = the workspace is not running now (nothing is started for this).
  app.get('/check', async (req, reply) => {
    if (!connectEnabled()) return off(reply);
    const m = machineForToken(req.query.m, bearerOf(req));
    if (!m) return reply.code(401).send({ ok: false, error: 'bad credential' });
    const sock = agents.get(m.id)?.socket;
    const connected = !!sock && sock.readyState === 1;
    if (!connected || !m.shell) return { ok: true, name: m.name, connected, signin: 'unknown', error: '' };
    const r = await checkMachine(m.uid, m.id);
    if (r) log(`machine ${m.uid}:${m.name} sign-in from the workspace: ${r.signed_in ? 'ok' : `failed (${r.error})`}`);
    return { ok: true, name: m.name, connected, signin: !r ? 'unknown' : r.signed_in ? 'ok' : 'failed', error: r?.error || '' };
  });
  app.get('/dial', { websocket: true, preValidation: auth('dial') }, dialConn);
  // Which system of computer ?name= is up: same credential as the dial (the sandbox's mam-connect which <name>).
  // -> { name, up, os?, flavor?, shell?, systems: [{ os, flavor, up }] }; 404 = no such computer.
  app.get('/which', { preValidation: auth('dial') }, (req, reply) => {
    const uid = Number(req.query.uid);
    const name = String(req.query.name);
    const rows = all('SELECT id, os, flavor, login_shell FROM machines WHERE uid = :uid AND name = :n ORDER BY id', { uid, n: name });
    if (!rows.length) return reply.code(404).send({ ok: false, error: 'no such computer' });
    const live = liveMachine(uid, name);
    const systems = rows.map((r) => ({ os: r.os, flavor: r.flavor, up: live?.id === r.id }));
    const up = rows.find((r) => r.id === live?.id);
    return up ? { ok: true, name, up: true, os: up.os, flavor: up.flavor, shell: up.login_shell || '', systems } : { ok: true, name, up: false, systems };
  });
  app.addHook('onClose', async () => {
    clearInterval(sweep); sweep = null;
    for (const s of sockets) s.terminate();
    for (const p of pending.values()) clearTimeout(p.timer);
    agents.clear(); pending.clear(); openTunnels.clear(); sockets.clear();
  });
}
