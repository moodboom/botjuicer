// chatd.test.js: sandbox/bin/mam-chatd.mjs as a real child process with a stub bridge. Does not need test/helpers.js.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, chmodSync, rmSync, existsSync, utimesSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const CHATD = resolve('sandbox/bin/mam-chatd.mjs');
const SECRET = 's3cret-value';
const tmp = mkdtempSync(join(tmpdir(), 'chatd-'));
const stub = join(tmp, 'bridge.mjs');
writeFileSync(stub, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const e = process.env;
createInterface({ input: process.stdin }).on('line', (l) => {
  const text = JSON.parse(l).message.content;
  if (text === 'die') { process.stderr.write('boom happened'); process.exit(3); }
  if (text === 'slow') return;
  console.log(JSON.stringify({ type: 'stream_event', event: { delta: { text } } }));
  console.log(JSON.stringify({ type: 'result', result: text, pid: process.pid, token: e.BP_CHAT_TOKEN, auth: e.BP_CHAT_AUTH,
    tools: e.BP_CHAT_TOOLS, model: e.BP_CHAT_MODEL, secret: e.MAM_CHATD_SECRET || null, root: e.BP_CHAT_ROOT }));
});
`);
chmodSync(stub, 0o755);

const freePort = () => new Promise((res) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

async function start(extra = {}) {
  const home = mkdtempSync(join(tmp, 'home-'));
  const port = await freePort();
  const env = { PATH: process.env.PATH, HOME: home, MAM_CHATD_PORT: String(port), MAM_CHATD_HOST: '127.0.0.1', BP_CLAUDE_BRIDGE: stub, MAM_CHATD_SECRET: SECRET, ...extra };
  if (extra.MAM_CHATD_SECRET === null) delete env.MAM_CHATD_SECRET;
  const p = spawn(process.execPath, [CHATD], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = ''; p.stderr.on('data', (d) => { err += d; });
  for (let i = 0; i < 100 && !/listening/.test(err); i++) await new Promise((r) => setTimeout(r, 50));
  const url = `http://127.0.0.1:${port}`;
  const call = (path, body, { auth = `Bearer ${SECRET}`, signal } = {}) => fetch(url + path, {
    method: body === undefined ? 'GET' : 'POST', signal,
    headers: { ...(auth ? { authorization: auth } : {}), 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { p, home, call, log: () => err };
}
const spawnArg = (o = {}) => ({ uid: 5, todo_id: 9, model: 'haiku', session_id: '', tools_url: 'http://app.test/api/bp/v1/chat-tools', token: 'tok1', ...o });
const turn = (d, text, o = {}, id = '1', opts) => d.call('/turn', { chat_id: id, text, spawn: spawnArg(o) }, opts);
const lines = async (r) => (await r.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l));

const daemons = [];
const mk = async (x) => { const d = await start(x); daemons.push(d); return d; };
after(() => { for (const d of daemons) d.p.kill('SIGKILL'); rmSync(tmp, { recursive: true, force: true }); });

let d;
before(async () => { d = await mk(); });

test('401 without and with a wrong bearer', async () => {
  assert.equal((await d.call('/status', undefined, { auth: '' })).status, 401);
  assert.equal((await d.call('/status', undefined, { auth: 'Bearer nope' })).status, 401);
  assert.equal((await turn(d, 'hi', {}, '1', { auth: 'Bearer nope' })).status, 401);
});

test('turn streams delta + result, env is allowlisted, same pid reused, token change respawns', async () => {
  const r = await turn(d, 'hello');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /ndjson/);
  const a = await lines(r);
  assert.equal(a.length, 2);
  assert.equal(a[0].type, 'stream_event');
  assert.equal(a[1].type, 'result');
  assert.equal(a[1].result, 'hello');
  assert.equal(a[1].auth, 'member');
  assert.equal(a[1].token, 'tok1');
  assert.equal(a[1].tools, 'http://app.test/api/bp/v1/chat-tools');
  assert.equal(a[1].secret, null);
  assert.equal(a[1].root, `${d.home}/.local/state/my-ai-mind/chat`);
  const b = await lines(await turn(d, 'again'));
  assert.equal(b[1].pid, a[1].pid);
  const c = await lines(await turn(d, 'new token', { token: 'tok2' }));
  assert.notEqual(c[1].pid, a[1].pid);
  assert.equal(c[1].token, 'tok2');
  const m = await lines(await turn(d, 'new model', { token: 'tok2', model: 'sonnet' }));
  assert.notEqual(m[1].pid, c[1].pid);
  assert.equal(m[1].model, 'sonnet');
});

test('validation rejects bad input', async () => {
  assert.equal((await turn(d, 'x', { uid: 'a;b' })).status, 400);
  assert.equal((await turn(d, 'x', { model: 'Bad Model' })).status, 400);
  assert.equal((await turn(d, 'x', { session_id: 'nope' })).status, 400);
  assert.equal((await turn(d, 'x', {}, 'abc')).status, 400);
});

test('409 busy, /stop ends the turn with an exit line', async () => {
  const slow = await turn(d, 'slow', {}, '2');
  assert.equal(slow.status, 200);
  const second = await turn(d, 'other', {}, '2');
  assert.equal(second.status, 409);
  assert.deepEqual(await second.json(), { error: 'busy' });
  const st = await (await d.call('/status')).json();
  assert.equal(st.chats.find((c) => c.chat_id === '2').busy, true);
  const stop = await (await d.call('/stop', { chat_id: '2' })).json();
  assert.deepEqual(stop, { ok: true, was_running: true });
  const out = await lines(slow);
  assert.equal(out.at(-1).type, 'exit');
  assert.deepEqual(await (await d.call('/stop', { chat_id: '2' })).json(), { ok: true, was_running: false });
});

test('bridge exit -> exit line with stderr tail', async () => {
  const out = await lines(await turn(d, 'die', {}, '3'));
  assert.equal(out.length, 1);
  assert.equal(out[0].type, 'exit');
  assert.equal(out[0].code, 3);
  assert.match(out[0].stderr, /boom happened/);
  const st = await (await d.call('/status')).json();
  assert.equal(st.chats.find((c) => c.chat_id === '3'), undefined);
});

test('client abort kills the bridge', async () => {
  const ac = new AbortController();
  const r = await turn(d, 'slow', {}, '4', { signal: ac.signal });
  assert.equal(r.status, 200);
  ac.abort();
  let gone = false;
  for (let i = 0; i < 40 && !gone; i++) {
    await new Promise((x) => setTimeout(x, 50));
    gone = !(await (await d.call('/status')).json()).chats.some((c) => c.chat_id === '4');
  }
  assert.ok(gone);
});

test('/status logged_in follows ~/.claude/.credentials.json', async () => {
  assert.equal((await (await d.call('/status')).json()).logged_in, false);
  mkdirSync(join(d.home, '.claude'), { recursive: true });
  writeFileSync(join(d.home, '.claude', '.credentials.json'), '{}');
  const s = await (await d.call('/status')).json();
  assert.equal(s.ok, true);
  assert.equal(s.logged_in, true);
  const cred = (end) => writeFileSync(join(d.home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { expiresAt: 1, refreshTokenExpiresAt: end } }));
  cred(Date.now() - 1000); // the sign-in itself has ended: Claude Code asks for /login, so this is not signed in
  assert.equal((await (await d.call('/status')).json()).logged_in, false);
  cred(Date.now() + 3600e3); // only the access token is old: it renews by itself
  assert.equal((await (await d.call('/status')).json()).logged_in, true);
});

test('idle bridge is reaped', async () => {
  const x = await mk({ MAM_CHAT_IDLE_S: '1' });
  await lines(await turn(x, 'hi', {}, '7'));
  assert.equal((await (await x.call('/status')).json()).chats.length, 1);
  let n = 1;
  for (let i = 0; i < 50 && n; i++) { await new Promise((r) => setTimeout(r, 100)); n = (await (await x.call('/status')).json()).chats.length; }
  assert.equal(n, 0);
  assert.match(x.log(), /reap chat=7/);
});

test('no MAM_CHATD_SECRET -> everything refused', async () => {
  const x = await mk({ MAM_CHATD_SECRET: null });
  assert.equal((await x.call('/status')).status, 503);
  assert.equal((await x.call('/status', undefined, { auth: 'Bearer ' })).status, 503);
  assert.equal((await turn(x, 'hi')).status, 503);
});

test('/attention lists claw-attention state files, drops stale asking; /status.asking follows', async () => {
  const x = await mk();
  assert.deepEqual(await (await x.call('/attention')).json(), { ok: true, sessions: [], logged_in: false }); // logged_in: no login file in this home
  assert.equal((await (await x.call('/status')).json()).asking, false);
  const dir = join(x.home, '.cache', 'claw-attention'); mkdirSync(dir, { recursive: true });
  const now = Math.floor(Date.now() / 1000);
  writeFileSync(join(dir, 'a.json'), JSON.stringify({ state: 'working', reason: 'PreToolUse', at: now, cwd: '/x', agents: ['a1', 'a2'], models: { a1: 'haiku' }, doing: 'checkpoint' }));
  writeFileSync(join(dir, 'old.json'), JSON.stringify({ state: 'asking', reason: 'question', at: now - 7 * 3600 }));
  writeFileSync(join(dir, 'junk.json'), '{nope');
  writeFileSync(join(dir, 'bad.json'), JSON.stringify({ state: 'weird', at: now }));
  let j = await (await x.call('/attention')).json();
  assert.deepEqual(j.sessions, [{ key: 'a', state: 'working', reason: 'PreToolUse', at: now, cwd: '/x', agents: 2, shells: 0, ctx: 0, ctx_max: 0, doing: 'checkpoint', models: ['haiku', ''] }]); // agents = running subagents, models = one per agent ('' = the session's)
  assert.equal((await (await x.call('/status')).json()).asking, false);
  // a checkpoint that just ended: the plunger loop is held for CK_HOLD_S (one minds poll always lands inside it); an old one is not
  writeFileSync(join(dir, 'k1.json'), JSON.stringify({ state: 'idle', reason: 'turn ended', at: now, ck: now - 1 }));
  writeFileSync(join(dir, 'k2.json'), JSON.stringify({ state: 'idle', reason: 'turn ended', at: now, ck: now - 60 }));
  j = await (await x.call('/attention')).json();
  assert.deepEqual(j.sessions.map((s) => [s.key, s.doing]).sort(), [['a', 'checkpoint'], ['k1', 'checkpoint'], ['k2', '']]);
  rmSync(join(dir, 'k1.json')); rmSync(join(dir, 'k2.json'));
  writeFileSync(join(dir, 'b.json'), JSON.stringify({ state: 'asking', reason: 'permission_prompt', at: now - 60 }));
  j = await (await x.call('/attention')).json();
  assert.deepEqual(j.sessions.map((s) => s.key).sort(), ['a', 'b']);
  assert.equal((await (await x.call('/status')).json()).asking, true);
  assert.equal((await x.call('/attention', undefined, { auth: 'Bearer nope' })).status, 401);
});

test('/attention shells: the Bash-tool shells running under the session\'s claude process, of any age; a reused pid counts nothing', async () => {
  const proc = mkdtempSync(join(tmp, 'proc-'));
  const P = (pid, ppid, comm, cmd, startS) => { mkdirSync(join(proc, String(pid)), { recursive: true });
    writeFileSync(join(proc, String(pid), 'stat'), `${pid} (${comm}) S ${ppid} ${Array(17).fill(0).join(' ')} ${startS * 100} 0 0`);
    writeFileSync(join(proc, String(pid), 'comm'), comm + '\n'); writeFileSync(join(proc, String(pid), 'cmdline'), cmd.split(' ').join('\0')); };
  writeFileSync(join(proc, 'uptime'), '1000.00 900.00\n');
  const sh = '/bin/bash -c source /home/mam/.claude/shell-snapshots/snapshot-bash-1.sh && ';
  P(50, 1, 'claude', 'claude --continue', 10);
  P(51, 50, 'bash', sh + 'npm run gate', 900);                 // a long command: counts
  P(52, 50, 'bash', sh + 'deploy/build.sh', 990);              // a background build: counts
  P(53, 50, 'bash', sh + 'ls', 999);                           // 1 s old: counts too (no minimum age)
  P(54, 50, 'node', 'node mcp-server.js', 20);                 // an MCP server: not a shell command
  P(55, 50, 'sh', 'sh -c /usr/local/bin/claw-attention /home/mam/.claude/shell-snapshots/x', 900); // the hook itself
  P(60, 1, 'bash', 'bash', 5); P(61, 60, 'bash', sh + 'sleep 99', 900); // pid 60 is no longer a claude
  const x = await mk({ MAM_CHATD_PROC: proc });
  const dir = join(x.home, '.cache', 'claw-attention'); mkdirSync(dir, { recursive: true });
  const now = Math.floor(Date.now() / 1000);
  writeFileSync(join(dir, 'a.json'), JSON.stringify({ state: 'working', reason: 'PreToolUse', at: now, pid: 50 }));
  writeFileSync(join(dir, 'b.json'), JSON.stringify({ state: 'working', reason: 'PreToolUse', at: now, pid: 60 }));
  writeFileSync(join(dir, 'c.json'), JSON.stringify({ state: 'working', reason: 'PreToolUse', at: now }));
  const j = await (await x.call('/attention')).json();
  assert.deepEqual(j.sessions.map((s) => [s.key, s.shells]).sort(), [['a', 3], ['c', 0]]);
});

test('/attention: an ended turn with a live background agent is working; an agent with no recent sign of life is dropped', async () => {
  const x = await mk();
  const dir = join(x.home, '.cache', 'claw-attention'), tdir = join(x.home, 'sub'); mkdirSync(dir, { recursive: true }); mkdirSync(tdir, { recursive: true });
  const now = Math.floor(Date.now() / 1000);
  writeFileSync(join(tdir, 'agent-t1.jsonl'), '{}'); // t1: started long ago, transcript written just now = alive
  writeFileSync(join(dir, 'bg.json'), JSON.stringify({ state: 'idle', reason: 'turn ended', at: now - 5, agents: ['t1', 'dead', 'new'], models: { t1: 'sonnet', new: 'haiku' }, started: { t1: now - 5000, dead: now - 5000, new: now - 30 }, tdir }));
  writeFileSync(join(dir, 'gone.json'), JSON.stringify({ state: 'idle', reason: 'turn ended', at: now - 5, agents: ['dead'], started: { dead: now - 5000 }, tdir: join(x.home, 'sub-gone') })); // its own (empty) transcript dir: a fresh transcript there would count, listed or not
  writeFileSync(join(dir, 'ask.json'), JSON.stringify({ state: 'asking', reason: 'question', at: now - 5, agents: ['new'], started: { new: now - 30 } }));
  const by = Object.fromEntries((await (await x.call('/attention')).json()).sessions.map((s) => [s.key, [s.state, s.reason, s.agents, s.models]]));
  assert.deepEqual(by, { bg: ['working', 'background agents', 2, ['sonnet', 'haiku']], gone: ['idle', 'turn ended', 0, []], ask: ['asking', 'question', 1, ['']] }); // a question still wins
});

test('/attention: the transcript directory says which agents are alive: one that stopped and runs again is counted, one whose transcript went quiet is dropped; asking + live agents reports both', async () => {
  const proc = mkdtempSync(join(tmp, 'proc-'));
  const P = (pid, ppid, comm, cmd) => { mkdirSync(join(proc, String(pid)), { recursive: true });
    writeFileSync(join(proc, String(pid), 'stat'), `${pid} (${comm}) S ${ppid} 0 0`);
    writeFileSync(join(proc, String(pid), 'comm'), comm + '\n'); writeFileSync(join(proc, String(pid), 'cmdline'), cmd.split(' ').join('\0')); };
  P(70, 1, 'claude', 'claude'); P(71, 70, 'bash', '/bin/bash -c source /home/mam/.claude/shell-snapshots/s.sh && npm test'); // a session with one running command
  P(80, 1, 'claude', 'claude');                                                                                       // a session with none
  const x = await mk({ MAM_CHATD_PROC: proc });
  const dir = join(x.home, '.cache', 'claw-attention'), tdir = join(x.home, 'sub'); mkdirSync(dir, { recursive: true }); mkdirSync(tdir, { recursive: true });
  const now = Math.floor(Date.now() / 1000);
  const tr = (id, age) => { const f = join(tdir, `agent-${id}.jsonl`); writeFileSync(f, '{}'); utimesSync(f, now - age, now - age); };
  tr('back', 3);    // stopped 200 s ago (it ended its turn), no new start seen, transcript written 3 s ago = it runs again
  tr('done', 200);  // stopped 199 s ago, last write just before: finished, not alive
  tr('quiet', 900); // never seen stopping, transcript quiet for 15 min: dropped
  tr('lost', 20);   // the hooks never listed it (a lost event), its transcript is being written: alive
  writeFileSync(join(tdir, 'agent-lost.meta.json'), '{}'); writeFileSync(join(tdir, 'model-calls'), ''); // not transcripts
  const st = { agents: [], started: {}, stopped: { back: now - 200, done: now - 199 }, models: {}, tdir };
  writeFileSync(join(dir, 'idle.json'), JSON.stringify({ state: 'idle', reason: 'turn ended', at: now - 5, ...st }));
  writeFileSync(join(dir, 'ask.json'), JSON.stringify({ state: 'asking', reason: 'question', at: now - 5, ...st }));
  writeFileSync(join(dir, 'oldask.json'), JSON.stringify({ state: 'asking', reason: 'question', at: now - 7 * 3600, ...st })); // a stale question, but its agents run
  writeFileSync(join(dir, 'none.json'), JSON.stringify({ state: 'idle', reason: 'turn ended', at: now - 5, agents: ['quiet'], started: { quiet: now - 5000 }, stopped: { done: now - 199 }, tdir: join(x.home, 'nosuch') }));
  // waiting agents (ended their turn on their own background command): alive while the session runs a shell, for a bounded time
  const w = { agents: [], waiting: { w1: ['sh1'] }, models: { w1: 'sonnet' } };
  writeFileSync(join(dir, 'wait.json'), JSON.stringify({ state: 'idle', reason: 'turn ended', at: now - 5, pid: 70, ...w, wsince: { w1: now - 300 } }));
  writeFileSync(join(dir, 'waitask.json'), JSON.stringify({ state: 'asking', reason: 'question', at: now - 5, pid: 70, ...w, wsince: { w1: now - 300 } }));
  writeFileSync(join(dir, 'waitold.json'), JSON.stringify({ state: 'idle', reason: 'turn ended', at: now - 5, pid: 70, ...w, wsince: { w1: now - 4000 } })); // a dev server left behind
  writeFileSync(join(dir, 'waitnosh.json'), JSON.stringify({ state: 'idle', reason: 'turn ended', at: now - 5, pid: 80, ...w, wsince: { w1: now - 300 } })); // no shell runs: nothing to wait for
  const by = Object.fromEntries((await (await x.call('/attention')).json()).sessions.map((s) => [s.key, [s.state, s.reason, s.agents, s.models]]));
  assert.deepEqual(by, {
    idle: ['working', 'background agents', 2, ['', '']], ask: ['asking', 'question', 2, ['', '']], oldask: ['working', 'background agents', 2, ['', '']],
    none: ['idle', 'turn ended', 0, []],
    wait: ['working', 'background agents', 1, ['sonnet']], waitask: ['asking', 'question', 1, ['sonnet']], waitold: ['idle', 'turn ended', 0, []], waitnosh: ['idle', 'turn ended', 0, []],
  });
});

const exec = (script, timeout_s, opts) => d.call('/exec', { script, ...(timeout_s === undefined ? {} : { timeout_s }) }, opts);

test('/exec: needs the bearer, runs sh -c in $HOME, returns stdout lines and the exit code', async () => {
  assert.equal((await exec('true', undefined, { auth: '' })).status, 401);
  const j = await (await exec('pwd; printf "a b  \\nc\\n"; echo err >&2; exit 3')).json();
  assert.deepEqual(j, { ok: true, code: 3, out: [d.home, 'a b', 'c'], timed_out: false });
  assert.equal((await (await exec('true')).json()).code, 0);
});

test('/exec: a missing script is 400', async () => {
  assert.equal((await d.call('/exec', {})).status, 400);
});

test('/exec: timeout kills the whole process group and reports timed_out', async () => {
  const t0 = Date.now();
  const j = await (await exec('sleep 30 & sleep 30', 0.3)).json();
  assert.equal(j.timed_out, true);
  assert.notEqual(j.code, 0);
  assert.ok(Date.now() - t0 < 5000);
});

test('/exec: captured output is capped at 1 MiB', async () => {
  const j = await (await exec('head -c 3000000 /dev/zero | tr "\\0" x; echo', 10)).json();
  assert.ok(j.out.join('\n').length <= (1 << 20) + 1);
});

test('/ops: needs the bearer and an op; runs this version\'s bin/mam-ops with {op,args} on stdin and returns its stdout whole', async () => {
  assert.equal((await d.call('/ops', { op: 'claw_stop' }, { auth: '' })).status, 401);
  assert.equal((await d.call('/ops', {})).status, 400);
  const j = await (await d.call('/ops', { op: 'claw_stop', args: { session: 'a;b' } })).json(); // the real mam-ops beside the daemon
  assert.deepEqual({ ...j, stdout: JSON.parse(j.stdout) }, { ok: true, code: 0, stdout: { ok: false, error: 'invalid session' }, timed_out: false });
  assert.equal(JSON.parse((await (await d.call('/ops', { op: 'nope' })).json()).stdout).unsupported, true);
});

test('/ops: a request over the 1 MiB /exec cap is accepted; a stub sees exactly {op,args}; timeout and a missing program are reported', async () => {
  const echo = join(tmp, 'ops-echo'); writeFileSync(echo, '#!/bin/sh\ncat\n'); chmodSync(echo, 0o755);
  const slow = join(tmp, 'ops-slow'); writeFileSync(slow, '#!/bin/sh\nsleep 30\n'); chmodSync(slow, 0o755);
  const big = 'x'.repeat(2 << 20);
  const e = await mk({ MAM_OPS: echo });
  const j = await (await e.call('/ops', { op: 'o', args: { big }, timeout_s: 10, extra: 'dropped' })).json();
  assert.deepEqual(JSON.parse(j.stdout), { op: 'o', args: { big } });
  const s = await mk({ MAM_OPS: slow });
  const t = await (await s.call('/ops', { op: 'o', timeout_s: 0.3 })).json();
  assert.equal(t.timed_out, true);
  const m = await mk({ MAM_OPS: join(tmp, 'no-such-program') });
  assert.deepEqual(await (await m.call('/ops', { op: 'o' })).json(), { ok: false, error: 'mam_ops_unavailable' });
});

test('/attention: a working state needs evidence of life: a dead Claude process or a long silence reads as idle; a running shell, a growing transcript or a live subagent keeps it working', async () => {
  const proc = mkdtempSync(join(tmp, 'proc-'));
  const P = (pid, ppid, comm, cmd) => { mkdirSync(join(proc, String(pid)), { recursive: true });
    writeFileSync(join(proc, String(pid), 'stat'), `${pid} (${comm}) S ${ppid} ${Array(17).fill(0).join(' ')} 100 0 0`);
    writeFileSync(join(proc, String(pid), 'comm'), comm + '\n'); writeFileSync(join(proc, String(pid), 'cmdline'), cmd.split(' ').join('\0')); };
  P(50, 1, 'claude', 'claude --continue'); P(51, 50, 'bash', '/bin/bash -c source /home/mam/.claude/shell-snapshots/s.sh && npm run gate'); // a long command
  P(70, 1, 'claude', 'claude --continue'); // alive, nothing running under it
  P(80, 1, 'bash', 'bash');                 // pid 80 is no longer a claude
  const x = await mk({ MAM_CHATD_PROC: proc });
  const dir = join(x.home, '.cache', 'claw-attention'); mkdirSync(dir, { recursive: true });
  const now = Math.floor(Date.now() / 1000), old = now - 3600;
  const tr = join(x.home, 'tr'); mkdirSync(join(tr, 'fresh', 'subagents'), { recursive: true }); mkdirSync(join(tr, 'quiet', 'subagents'), { recursive: true });
  writeFileSync(join(tr, 'fresh.jsonl'), '{}'); // the session transcript, written just now
  writeFileSync(join(tr, 'quiet', 'subagents', 'agent-a9.jsonl'), '{}'); // a subagent transcript, written just now
  const W = (k, o) => writeFileSync(join(dir, k + '.json'), JSON.stringify({ state: 'working', reason: 'SubagentStop', cwd: '/x', ...o }));
  W('stuck', { at: old, pid: 70 });                                  // the 2026-11-25 case: 'working' with no sign of life for an hour
  W('nopid', { at: old });                                           // an older hook's file, just as silent
  W('gone', { at: now, pid: 80 });                                   // the Claude process is gone
  W('missing', { at: now, pid: 99999 });
  for (const k of ['gone', 'recent', 'orphan', 'fresh']) writeFileSync(join(dir, k + '.json.lock'), ''); // the hook's lock files
  utimesSync(join(dir, 'orphan.json.lock'), old, old); // a lock whose session ended long ago; 'fresh' = a first hook event being written now
  W('recent', { at: now - 60, pid: 70 });                            // a hook event a minute ago
  W('shell', { at: old, pid: 50 });                                  // a long command still runs
  W('writing', { at: old, pid: 70, tdir: join(tr, 'fresh', 'subagents') }); // the transcript still grows
  W('agent', { at: old, pid: 70, agents: ['a9'], started: { a9: old }, tdir: join(tr, 'quiet', 'subagents') }); // a subagent still writes
  W('deadagent', { at: old, pid: 70, agents: ['a1'] });              // listed, but no stamp and no transcript: no evidence
  const by = Object.fromEntries((await (await x.call('/attention')).json()).sessions.map((s) => [s.key, [s.state, s.reason, s.agents]]));
  assert.deepEqual(by, {
    stuck: ['idle', 'no activity', 0], nopid: ['idle', 'no activity', 0], // gone + missing: the Claude process ended, so the session is dropped and its file removed
    recent: ['working', 'SubagentStop', 0], shell: ['working', 'SubagentStop', 0], writing: ['working', 'SubagentStop', 0],
    agent: ['working', 'SubagentStop', 1], deadagent: ['idle', 'no activity', 0],
  });
  // the lock goes with its state file, and so does an old lock with no state file; a live session's lock and a brand-new lock stay
  assert.deepEqual(['gone', 'orphan', 'recent', 'fresh'].map((k) => existsSync(join(dir, k + '.json.lock'))), [false, false, true, true]);
});

test('logged_in is the member\'s login file alone: a file of the session environment (env.d) does not make the workspace signed in', async () => {
  const { rmSync } = await import('node:fs');
  rmSync(join(d.home, '.claude', '.credentials.json'), { force: true });
  mkdirSync(join(d.home, '.config', 'mam', 'env.d'), { recursive: true });
  writeFileSync(join(d.home, '.config', 'mam', 'env.d', '10-site.sh'), "export HTTPS_PROXY='http://proxy.example:3128'\n");
  const s = await (await d.call('/status')).json();
  assert.equal(s.logged_in, false);
  assert.equal('own_login' in s, false);
  rmSync(join(d.home, '.config', 'mam', 'env.d'), { recursive: true });
});

test('/exec stdin: the body\'s stdin string is the script\'s standard input (and without it the script reads nothing)', async () => {
  const r = await (await d.call('/exec', { script: 'cat', stdin: 'abc-secret', timeout_s: 5 })).json();
  assert.deepEqual([r.ok, r.code, r.out], [true, 0, ['abc-secret']]);
  const n = await (await d.call('/exec', { script: 'cat', timeout_s: 5 })).json();
  assert.deepEqual([n.code, n.out], [0, []]);
});
