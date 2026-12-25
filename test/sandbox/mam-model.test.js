// sandbox/bin/mam-model run directly (docs/design/connect-model.md pieces 4 and 5): probe, the forward, the OpenCode config. A fake Ollama /
// OpenAI-compatible server runs in this process; a fake `ssh` on PATH turns `ssh -N -L 127.0.0.1:L:host:port <machine>` into a local TCP
// proxy, so the whole chain except the relay is real. HOME is a temp dir.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const BIN = resolve(import.meta.dirname, '../../sandbox/bin/mam-model');
const HOME = mkdtempSync(join(tmpdir(), 'mm-'));
const BINDIR = join(HOME, 'bin');
const BASE = 22000 + (process.pid % 2000) * 5; // this run's own forward ports, below the range the system hands out (32768 up): a second run of this file on the machine has its own
mkdirSync(BINDIR);
writeFileSync(join(BINDIR, 'ssh'), `#!/usr/bin/env node
const net = require('node:net');
const a = process.argv.slice(2);
const [bh, bp, th, tp] = a[a.indexOf('-L') + 1].split(':');
net.createServer((c) => { const u = net.connect(+tp, th); c.pipe(u); u.pipe(c); u.on('error', () => c.destroy()); c.on('error', () => u.destroy()); }).listen(+bp, bh);
`);
writeFileSync(join(BINDIR, 'online'), '#!/bin/sh\nexit 0\n');
writeFileSync(join(BINDIR, 'offline'), '#!/bin/sh\necho "x is not connected" >&2\nexit 1\n');
chmodSync(join(BINDIR, 'ssh'), 0o755); chmodSync(join(BINDIR, 'offline'), 0o755); chmodSync(join(BINDIR, 'online'), 0o755);
const env = { ...process.env, HOME, PATH: `${BINDIR}:${process.env.PATH}`, MAM_CONNECT_BIN: join(BINDIR, 'online'), MAM_MODEL_KEEP_MS: '150', MAM_MODEL_BASE_PORT: String(BASE) }; // mam-connect --status: online unless a test says otherwise
const run = (args, extra = {}) => new Promise((ok) => {
  const c = spawn(BIN, args, { env: { ...env, ...extra }, cwd: HOME }); let out = ''; let err = '';
  c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
  c.on('close', (code) => ok({ code, out, err }));
});
const conf = (connections) => { mkdirSync(join(HOME, '.config', 'mam'), { recursive: true }); writeFileSync(join(HOME, '.config', 'mam', 'models.json'), JSON.stringify({ connections })); };

// the fake model servers
let loaded = new Set(); let psHasCtx = true; const gens = [];
const CTX = { 'qwen3-coder:30b': 65536, 'llama3:8b': 8192 };
const ollama = createServer((req, res) => {
  const j = (o) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
  if (req.url === '/') return res.end('Ollama is running');
  if (req.url === '/api/tags') return j({ models: Object.keys(CTX).map((name) => ({ name })) });
  if (req.url === '/api/ps') return j({ models: [...loaded].map((name) => ({ name, ...(psHasCtx ? { context_length: CTX[name] } : {}) })) });
  if (req.url === '/api/generate' && req.method === 'POST') { let b = ''; req.on('data', (d) => { b += d; }).on('end', () => { const o = JSON.parse(b); gens.push(o); loaded.add(o.model); j({ done: true }); }); return undefined; }
  res.statusCode = 404; return res.end('no');
});
const openai = createServer((req, res) => {
  if (req.url === '/v1/models') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ data: [{ id: 'qwen/qwen3-coder-30b' }, { id: 'bad id;rm' }] })); }
  res.statusCode = 404; return res.end('no');
});
let P1, P2;
before(async () => {
  await Promise.all([ollama, openai].map((s) => new Promise((ok) => s.listen(0, '127.0.0.1', ok))));
  P1 = ollama.address().port; P2 = openai.address().port;
});
after(async () => { await run(['sync']); conf([]); await run(['sync']); ollama.close(); openai.close(); rmSync(HOME, { recursive: true, force: true }); });
const c1 = () => ({ id: 3, name: 'beta', machine: 'beta', host: '127.0.0.1', port: P1, runtime: 'ollama', models: [] });
const c2 = () => ({ id: 4, name: 'lms', machine: 'lms', host: '127.0.0.1', port: P2, runtime: 'openai', models: [] });

test('usage and unknown connections: exit 2 for bad usage, 1 with a plain reason for a connection that is not set up', async () => {
  for (const a of [[], ['up'], ['up', 'x'], ['up', '1', '2'], ['frob']]) assert.equal((await run(a)).code, 2, a.join(' '));
  conf([c1()]);
  const r = await run(['up', '9']);
  assert.equal(r.code, 1); assert.match(r.err, /connection 9 is not set up/);
});

test('probe: Ollama gives the serving context per model from /api/ps after a minimal load (prompt "", default keep_alive)', async () => {
  conf([c1()]);
  const r = await run(['probe', '3']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), { runtime: 'ollama', models: [{ id: 'qwen3-coder:30b', ctx: 65536 }, { id: 'llama3:8b', ctx: 8192 }] });
  assert.deepEqual(gens.map((g) => [g.model, g.prompt, 'keep_alive' in g]), [['qwen3-coder:30b', '', false], ['llama3:8b', '', false]]);
  gens.length = 0;
  const again = await run(['probe', '3']); // both are resident now: read, not loaded again
  assert.equal(again.code, 0); assert.equal(gens.length, 0);
});

test('probe: no context_length in /api/ps = 32768 for every model', async () => {
  loaded = new Set(); psHasCtx = false; conf([c1()]);
  const r = await run(['probe', '3']);
  psHasCtx = true; loaded = new Set();
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out).models.map((m) => m.ctx), [32768, 32768]);
});

test('probe: an OpenAI-compatible server (/v1/models), ids outside the safe charset dropped, context 32768', async () => {
  conf([c2()]);
  const r = await run(['probe', '4']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), { runtime: 'openai', models: [{ id: 'qwen/qwen3-coder-30b', ctx: 32768 }] });
});

test('up: the forward is on the base port + conn, idempotent (same pid), and a stopped model server is a plain refusal', async () => {
  conf([c1()]);
  assert.equal((await run(['up', '3'])).code, 0);
  const pid1 = JSON.parse(readFileSync(join(HOME, '.local/state/mam/models/3.json'), 'utf8')).pid;
  assert.match(await (await fetch(`http://127.0.0.1:${BASE + 3}/`)).text(), /Ollama is running/);
  assert.equal((await run(['up', '3'])).code, 0);
  assert.equal(JSON.parse(readFileSync(join(HOME, '.local/state/mam/models/3.json'), 'utf8')).pid, pid1);
  const st = await run(['--status']);
  assert.equal(st.code, 0); assert.match(st.out, /^3 beta 127\.0\.0\.1:\d+ via beta: up$/m);
  // a connection whose model server is not there: connected, but nothing answers
  conf([c1(), { ...c2(), id: 5, port: 1 }]);
  const r = await run(['up', '5']);
  assert.equal(r.code, 1); assert.match(r.err, /nothing answers at 127\.0\.0\.1:1/);
});

test('up: a forward that dies under a running session is reopened by its keeper; a stopped forward takes its keeper with it', async () => {
  conf([c1()]);
  assert.equal((await run(['up', '3'])).code, 0);
  const f = join(HOME, '.local/state/mam/models/3.json');
  const rec = JSON.parse(readFileSync(f, 'utf8'));
  assert.ok(rec.keeper > 1);
  process.kill(rec.pid, 'SIGKILL'); // the tunnel drops
  let now = rec;
  for (let i = 0; i < 40 && now.pid === rec.pid; i++) { await new Promise((r) => setTimeout(r, 100)); now = JSON.parse(readFileSync(f, 'utf8')); }
  assert.notEqual(now.pid, rec.pid); assert.equal(now.keeper, rec.keeper);
  let body = '';
  for (let i = 0; i < 20 && !body; i++) { try { body = await (await fetch(`http://127.0.0.1:${BASE + 3}/`)).text(); } catch { await new Promise((r) => setTimeout(r, 100)); } }
  assert.match(body, /Ollama is running/);
  conf([]); await run(['sync']); // the connection is removed: forward stopped, the keeper ends by itself
  let gone = false;
  for (let i = 0; i < 40 && !gone; i++) { await new Promise((r) => setTimeout(r, 100)); try { process.kill(rec.keeper, 0); } catch { gone = true; } }
  assert.ok(gone, 'the keeper is still running');
  assert.ok(!existsSync(f));
  conf([c1()]); assert.equal((await run(['up', '3'])).code, 0); // back up for the tests below
});

test('up: an offline machine is refused fast with a plain reason and no forward is started', async () => {
  conf([{ ...c1(), id: 6, machine: 'gone' }]);
  const t0 = Date.now();
  const r = await run(['up', '6'], { MAM_CONNECT_BIN: join(BINDIR, 'offline') });
  assert.equal(r.code, 1); assert.match(r.err, /gone is offline/);
  assert.ok(Date.now() - t0 < 5000);
  assert.ok(!existsSync(join(HOME, '.local/state/mam/models/6.json')));
});

test('sync: provider m<id>, limit.context / output 8192, tools off, AGENTS.md; a removed connection loses its forward', async () => {
  conf([{ ...c1(), models: [{ id: 'qwen3-coder:30b', ctx: 65536 }] }, { ...c2(), models: [{ id: 'qwen/qwen3-coder-30b', ctx: 32768 }] }]);
  const r = await run(['sync']);
  assert.equal(r.code, 0, r.err);
  const cfg = JSON.parse(readFileSync(join(HOME, '.config/opencode/opencode.json'), 'utf8'));
  assert.deepEqual(Object.keys(cfg.provider), ['m3', 'm4']);
  assert.equal(cfg.provider.m3.npm, '@ai-sdk/openai-compatible');
  assert.equal(cfg.provider.m3.options.baseURL, `http://127.0.0.1:${BASE + 3}/v1`);
  assert.equal(cfg.provider.m4.options.baseURL, `http://127.0.0.1:${BASE + 4}/v1`);
  assert.deepEqual(cfg.provider.m3.models['qwen3-coder:30b'].limit, { context: 65536, output: 8192 });
  assert.deepEqual(cfg.provider.m4.models['qwen/qwen3-coder-30b'].limit, { context: 32768, output: 8192 });
  assert.deepEqual(cfg.tools, { skill: false, webfetch: false, websearch: false });
  assert.equal(cfg.model, 'm3/qwen3-coder:30b');
  const ag = readFileSync(join(HOME, '.config/opencode/AGENTS.md'), 'utf8');
  assert.match(ag, /Call a tool FIRST/); assert.doesNotMatch(ag, /searxng|beta|wordpress/i);
  assert.ok(existsSync(join(HOME, '.local/state/mam/models/3.json')), 'still configured: forward kept');
  conf([{ ...c2(), models: [{ id: 'qwen/qwen3-coder-30b', ctx: 32768 }] }]);
  assert.equal((await run(['sync'])).code, 0);
  assert.ok(!existsSync(join(HOME, '.local/state/mam/models/3.json')), 'removed connection: forward stopped');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(HOME, '.config/opencode/opencode.json'), 'utf8')).provider), ['m4']);
});

test('sync: an opencode.json (or AGENTS.md) the member wrote or edited is never touched; ours goes beside it and says so', async () => {
  const d = join(HOME, '.config/opencode');
  conf([]); await run(['sync']); // clean slate: ours removed
  assert.ok(!existsSync(join(d, 'opencode.json')) && !existsSync(join(d, 'AGENTS.md')));
  writeFileSync(join(d, 'opencode.json'), '{"theme":"mine"}\n');
  writeFileSync(join(d, 'AGENTS.md'), 'my rules\n');
  conf([{ ...c1(), models: [{ id: 'qwen3-coder:30b', ctx: 65536 }] }]);
  const r = await run(['sync']);
  assert.equal(r.code, 0);
  assert.equal(readFileSync(join(d, 'opencode.json'), 'utf8'), '{"theme":"mine"}\n');
  assert.equal(readFileSync(join(d, 'AGENTS.md'), 'utf8'), 'my rules\n');
  assert.match(r.err, /written by hand and is left alone/);
  assert.ok(JSON.parse(readFileSync(join(d, 'opencode.mam.json'), 'utf8')).provider.m3);
  rmSync(join(d, 'opencode.json'));
  assert.equal((await run(['sync'])).code, 0); // the hand-written file is gone: ours takes its place, the side copy goes
  assert.ok(JSON.parse(readFileSync(join(d, 'opencode.json'), 'utf8')).provider.m3);
  assert.ok(!existsSync(join(d, 'opencode.mam.json')));
  writeFileSync(join(d, 'opencode.json'), readFileSync(join(d, 'opencode.json'), 'utf8').replace('"autoupdate": false', '"autoupdate": true')); // an edit of our own file
  assert.match((await run(['sync'])).err, /written by hand/);
  assert.match(readFileSync(join(d, 'opencode.json'), 'utf8'), /"autoupdate": true/);
});

test('claw-attach: open_cmd builds the OpenCode launch for open:m<conn>/<id> and refuses a pin of the wrong shape', async () => {
  const CA = resolve(import.meta.dirname, '../../sandbox/bin/claw-attach');
  const sh = (pin, cont) => new Promise((ok) => {
    const c = spawn('bash', ['-c', `eval "$(sed -n '/^open_cmd() {/,/^}/p' '${CA}')"; open_cmd "$1" "$2"`, 'x', pin, cont], { env });
    let out = ''; c.stdout.on('data', (d) => { out += d; }); c.on('close', (code) => ok({ code, out }));
  });
  const r = await sh('open:m12/hf.co/acme/qwen:Q4_K_M', '--continue');
  assert.equal(r.code, 0);
  assert.match(r.out, / up 12 \|\| \{ printf "\\nPress a key to close\.\\n"; IFS= read -rsn1 _ 2>\/dev\/null \|\| read _; exit 1; \}; OPENCODE_DISABLE_CLAUDE_CODE_PROMPT=1 opencode --continue --model 'm12\/hf\.co\/acme\/qwen:Q4_K_M'$/);
  assert.match(r.out, /^export PATH="\$HOME\/\.opencode\/bin:/);
  for (const bad of ['open:mx/a', 'open:m12', 'open:m12/', 'open:12/a', 'open:/a']) assert.equal((await sh(bad, '')).code, 1, bad);
});
