#!/usr/bin/env node
// mam-chatd - the todo chat daemon inside a member's sandbox (docs/design/chat-member-login.md, "mam-chatd wire protocol").
// Keeps one resident bp-claude-bridge (member-login mode) per chat_id and streams its stdout back as NDJSON.
//   POST /turn {chat_id,text,spawn:{uid,todo_id,model,session_id,tools_url,token}} -> NDJSON, ends after the "result" line
//   POST /exec {script, timeout_s[, stdin]} -> {ok, code, out:[stdout lines], timed_out}: `sh -c script` as this user in $HOME (the app's exec channel,
//     docs/design/portable-runtime.md P1)
//   POST /ops {op, args, timeout_s} -> {ok, code, stdout, timed_out}: the request as JSON on the stdin of this version's bin/mam-ops, its
//     stdout back whole (one JSON object; docs/design/bridge-port.md). An agent without this route answers 404 and the app falls back.
//   POST /stop {chat_id}   GET /status   GET /attention (claw-attention hook state)   every request needs Authorization: Bearer $MAM_CHATD_SECRET
// Dependency-free (node: builtins only). Env: MAM_CHATD_SECRET MAM_CHATD_PORT(7682) MAM_CHATD_HOST(0.0.0.0)
// BP_CLAUDE_BRIDGE BP_MCP_SERVER MAM_CHAT_IDLE_S(900).
import http from 'node:http';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { timingSafeEqual, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const SECRET = process.env.MAM_CHATD_SECRET || '';
const PORT = Number(process.env.MAM_CHATD_PORT) || 7682;
const HOST = process.env.MAM_CHATD_HOST || '0.0.0.0';
// The bridge and MCP server sit beside this file in the product bundle (<bundle>/bin/mam-chatd.mjs, <bundle>/chat/...): node resolves
// the main module's real path, so a daemon started through mam-shim uses the files of ITS OWN version.
const SELF = fs.realpathSync(fileURLToPath(import.meta.url));
const BUNDLE = fileURLToPath(new URL('..', import.meta.url));
const BRIDGE = process.env.BP_CLAUDE_BRIDGE || BUNDLE + 'chat/bin/bp-claude-bridge';
const MCP = process.env.BP_MCP_SERVER || BUNDLE + 'chat/mcp.js';
const OPS = process.env.MAM_OPS || BUNDLE + 'bin/mam-ops';
const IDLE_MS = (Number(process.env.MAM_CHAT_IDLE_S) || 900) * 1000;
const HOME = process.env.HOME || '/home/mam';
const MAX_BODY = 1 << 20, OPS_MAX_BODY = 16 << 20, OPS_MAX_OUT = 16 << 20; // /ops carries whole task files and uploads in one request
const ASK_STALE_S = 6 * 3600; // an asking terminal older than this is dropped (the session died without a SessionEnd)
const EXEC_MAX_S = 120, EXEC_DEFAULT_S = 20, EXEC_MAX_OUT = 1 << 20; // /exec: timeout cap + default, captured stdout+stderr cap
const OPS_MAX_S = 600; // /ops: a folder move (project_relocate) may take minutes; the app's RELOC_MAX_S (server/lib/bridge.js) is the same
const log = (m) => process.stderr.write(`mam-chatd: ${m}\n`);

const chats = new Map(); // chat_id -> { child, pid, model, token, busy, idle, tail, buf, turn }

const sha = (s) => createHash('sha256').update(s).digest();
const authed = (req) => {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  return !!m && timingSafeEqual(sha(m[1]), sha(SECRET));
};
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

function readBody(req, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let n = 0; const parts = [];
    req.on('data', (d) => { n += d.length; if (n > max) { reject(Object.assign(new Error('too large'), { code: 413 })); req.destroy(); } else parts.push(d); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString() || '{}')); } catch { reject(Object.assign(new Error('bad json'), { code: 400 })); } });
    req.on('error', reject);
  });
}

function validate(b) {
  const s = b && b.spawn;
  if (!b || typeof b.text !== 'string' || !b.text) return 'text required';
  if (!/^\d{1,12}$/.test(String(b.chat_id))) return 'chat_id must be digits';
  if (!s || typeof s !== 'object') return 'spawn required';
  if (!/^\d{1,12}$/.test(String(s.uid))) return 'uid must be digits';
  if (s.todo_id != null && s.todo_id !== '' && !/^\d{1,12}$/.test(String(s.todo_id))) return 'todo_id must be digits';
  if (s.session_id && !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(s.session_id)) return 'bad session_id';
  if (!/^[a-z0-9.-]{1,40}$/.test(String(s.model || ''))) return 'bad model';
  if (typeof s.tools_url !== 'string' || !/^https?:\/\/\S+$/.test(s.tools_url)) return 'bad tools_url';
  if (typeof s.token !== 'string' || !s.token || /\s/.test(s.token)) return 'bad token';
  return '';
}

const isResult = (l) => { try { return JSON.parse(l).type === 'result'; } catch { return false; } };

function killChat(id) {
  const c = chats.get(id);
  if (!c) return false;
  chats.delete(id); clearTimeout(c.idle);
  const was = !c.child.exitCode && !c.child.signalCode;
  if (was) c.child.kill('SIGKILL');
  return was;
}

function armIdle(id, c) {
  clearTimeout(c.idle);
  c.idle = setTimeout(() => { if (!c.busy) { log(`reap chat=${id} pid=${c.pid} idle`); killChat(id); } else armIdle(id, c); }, IDLE_MS);
  c.idle.unref();
}

function spawnBridge(id, s) {
  const env = { BP_CHAT_STREAM: '1', BP_CHAT_AUTH: 'member', BP_CHAT_UID: String(s.uid), BP_CHAT_TODO_ID: String(s.todo_id || ''),
    BP_CHAT_MODEL: s.model, BP_CHAT_SESSION: s.session_id || '', BP_MCP_SERVER: MCP, BP_CHAT_TOOLS: s.tools_url, BP_CHAT_TOKEN: s.token,
    BP_CHAT_ROOT: `${HOME}/.local/state/my-ai-mind/chat` };
  for (const k of Object.keys(process.env)) if (/^(PATH|HOME|LANG|TZ|USER|TMPDIR|LC_.*)$/.test(k)) env[k] = process.env[k];
  const child = spawn(BRIDGE, [], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const c = { child, pid: child.pid, model: s.model, token: s.token, busy: false, idle: null, tail: '', buf: '', turn: null };
  child.stdin.on('error', () => {});
  child.stderr.on('data', (d) => { c.tail = (c.tail + d).slice(-2000); });
  child.stdout.on('data', (d) => {
    c.buf += d;
    let i;
    while ((i = c.buf.indexOf('\n')) >= 0) {
      const line = c.buf.slice(0, i); c.buf = c.buf.slice(i + 1);
      if (line.trim() && c.turn) c.turn.line(line);
    }
  });
  child.on('error', (e) => { c.tail = String(e.message); });
  child.on('close', (code, sig) => {
    log(`exit chat=${id} pid=${c.pid} code=${code ?? sig}`);
    if (chats.get(id) === c) { chats.delete(id); clearTimeout(c.idle); }
    if (c.turn) c.turn.exit(code ?? 1, c.tail);
  });
  log(`spawn chat=${id} pid=${c.pid} model=${s.model} uid=${s.uid}`);
  chats.set(id, c);
  armIdle(id, c);
  return c;
}

async function turn(req, res, b) {
  const err = validate(b);
  if (err) return json(res, 400, { error: err });
  const id = String(b.chat_id), s = b.spawn;
  let c = chats.get(id);
  if (c && c.busy) return json(res, 409, { error: 'busy' });
  if (c && (c.model !== s.model || c.token !== s.token)) { killChat(id); c = null; }
  const fresh = !c;
  if (!c) c = spawnBridge(id, s);
  c.busy = true; clearTimeout(c.idle);
  res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
  res.flushHeaders();
  let done = false;
  const finish = () => { if (done) return; done = true; c.turn = null; c.busy = false; armIdle(id, c); res.end(); };
  // Timing, one log line per turn (ms from the request): init = Claude Code's process is up (its system/init line), first_text =
  // first answer text, done = result. api / model_turns come from Claude Code's own result line. `spawned` = this turn started the
  // process, `warm` = it was already running.
  const t0 = Date.now(), tm = { init: null, text: null, tools: 0 };
  const mark = (l) => {
    let j; try { j = JSON.parse(l); } catch { return; }
    if (tm.init === null && j.type === 'system' && j.subtype === 'init') tm.init = Date.now() - t0;
    else if (tm.text === null && j.type === 'stream_event' && j.event?.delta?.type === 'text_delta') tm.text = Date.now() - t0;
    else if (j.type === 'assistant') { for (const b of j.message?.content || []) if (b.type === 'tool_use') tm.tools++; }
    else if (j.type === 'result') log(`turn chat=${id} ${fresh ? 'spawned' : 'warm'} init=${tm.init ?? '-'}ms first_text=${tm.text ?? '-'}ms tools=${tm.tools} done=${Date.now() - t0}ms api=${j.duration_api_ms ?? '-'}ms model_turns=${j.num_turns ?? '-'}`);
  };
  c.turn = {
    line: (l) => { mark(l); res.write(l + '\n'); if (isResult(l)) finish(); },
    exit: (code, stderr) => { if (!done) { res.write(JSON.stringify({ type: 'exit', code, stderr }) + '\n'); finish(); } },
  };
  res.on('close', () => { if (!done) { done = true; log(`abort chat=${id} pid=${c.pid}`); c.turn = null; if (chats.get(id) === c) killChat(id); } });
  c.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: b.text } }) + '\n');
}

// ~/.cache/claw-attention/*.json, written by the claw-attention Claude Code hook -> [{key, state, reason, at, cwd}]. Stale asking dropped.
// The subagents of a session that are alive right now. The hook's `agents` list is only half the truth: an entry can be lost (a lost
// event, a state file removed and made again) and an agent that stopped can start again under the same id, so the session's subagent
// transcript directory (`tdir`, <transcript>/subagents/agent-<id>.jsonl, worktree agents included) is read too. Alive =
//   - listed by the hook, with a sign of life in the last AGENT_QUIET_S: its transcript was written, or it started (an agent that died
//     without a SubagentStop must not hold its gem); no stamp at all (a file from an older hook) = the session itself is working;
//   - NOT listed, but its transcript was written in the last AGENT_QUIET_S and after its last SubagentStop (`stopped`, + STOP_SLACK_S:
//     the transcript's last write can land just after the hook): it runs whatever the hooks said;
//   - waiting (`waiting`: it ended its turn with its own background command running, and starts again when that ends), while the
//     session still runs a Bash-tool shell and for at most WAIT_MAX_S (a dev server an agent left behind is not work for ever).
const AGENT_QUIET_S = 600, STOP_SLACK_S = 5, WAIT_MAX_S = Number(process.env.MAM_CHATD_WAIT_MAX_S) || 1800;
function agentSeen(j, a) { try { return j.tdir && /^[A-Za-z0-9._-]+$/.test(a) ? fs.statSync(`${j.tdir}/agent-${a}.jsonl`).mtimeMs / 1000 : 0; } catch { return 0; } }
function agentFiles(j, now) { // id -> when its transcript was last written, only those inside AGENT_QUIET_S
  const m = new Map();
  let names = [];
  try { if (j.tdir) names = fs.readdirSync(String(j.tdir)); } catch { return m; }
  for (const n of names) {
    const x = /^agent-([A-Za-z0-9._-]+)\.jsonl$/.exec(n);
    if (!x) continue;
    try { const t = fs.statSync(`${j.tdir}/${n}`).mtimeMs / 1000; if (now - t < AGENT_QUIET_S) m.set(x[1], t); } catch { /* removed meanwhile */ }
  }
  return m;
}
function liveAgents(j, now, shellCount = 0) {
  const listed = Array.isArray(j.agents) ? j.agents.map(String) : [];
  const live = listed.filter((a) => {
    const last = Math.max(agentSeen(j, a), Number(j.started?.[a]) || 0);
    return last ? now - last < AGENT_QUIET_S : j.state === 'working';
  });
  for (const [a, t] of agentFiles(j, now)) if (!listed.includes(a) && t > (Number(j.stopped?.[a]) || 0) + STOP_SLACK_S) live.push(a);
  if (shellCount > 0 && j.waiting && typeof j.waiting === 'object') {
    for (const a of Object.keys(j.waiting)) if (!live.includes(a) && now - (Number(j.wsince?.[a]) || 0) < WAIT_MAX_S) live.push(a);
  }
  return live;
}
// The shell commands a session is running right now (the mascot's shell gems): the child processes of its Claude Code process (`pid`
// in the state file, verified to still be a `claude`) that are Bash-tool shells (Claude Code starts each as `bash -c source
// <home>/.claude/shell-snapshots/...`), foreground or background, of any age (2026-11-12: the 3 s minimum hid nearly every command).
// One /proc scan per attention() call, shared by every session. MAM_CHATD_PROC points the tests at a fake tree.
const PROC = process.env.MAM_CHATD_PROC || '/proc';
function procShells() {
  const by = new Map(); // ppid -> number of running Bash-tool shells
  let pids = [];
  try { pids = fs.readdirSync(PROC).filter((n) => /^\d+$/.test(n)); } catch { return by; }
  for (const n of pids) {
    try {
      const f = fs.readFileSync(`${PROC}/${n}/stat`, 'utf8'); const rest = f.slice(f.lastIndexOf(')') + 2).split(' '); // rest[0] = state, [1] = ppid
      const cmd = fs.readFileSync(`${PROC}/${n}/cmdline`, 'utf8');
      if (!cmd.includes('/.claude/shell-snapshots/') || cmd.includes('claw-attention')) continue;
      by.set(Number(rest[1]), (by.get(Number(rest[1])) || 0) + 1);
    } catch { /* the process ended meanwhile */ }
  }
  return by;
}
function liveShells(j, by) {
  const pid = Number(j.pid) || 0;
  if (pid <= 1 || !by.get(pid)) return 0;
  try { if (fs.readFileSync(`${PROC}/${pid}/comm`, 'utf8').trim() !== 'claude') return 0; } catch { return 0; } // the pid was reused
  return Math.min(by.get(pid), 16);
}
// A 'working' state is only a claim: it is true until a Stop hook says otherwise, and a Stop can be lost (the Claude process is killed
// or crashes, a turn is cut off, a hook event arrives after /clear: 2026-11-25, an idle session showed a busy mascot for 13 hours). So
// the claim needs evidence. Not working when: the session's Claude process (`pid`) is gone; or NOTHING shows life for WORK_QUIET_S:
// no hook event (`at`), no write to the session's transcript, no live subagent, no running Bash-tool shell. A long command keeps a
// shell alive and a long Agent call keeps a subagent transcript growing, so real work is never cut off by the clock alone.
const WORK_QUIET_S = Number(process.env.MAM_CHATD_WORK_QUIET_S) || 900;
function pidGone(j) {
  const pid = Number(j.pid) || 0;
  if (pid <= 1) return false; // an older hook wrote no pid: no evidence either way
  try { return fs.readFileSync(`${PROC}/${pid}/comm`, 'utf8').trim() !== 'claude'; } catch { return true; }
}
function transcriptAt(j) { // tdir = <transcript minus .jsonl>/subagents (claw-attention)
  const t = String(j.tdir || '');
  if (!t.endsWith('/subagents')) return 0;
  try { return fs.statSync(t.slice(0, -'/subagents'.length) + '.jsonl').mtimeMs / 1000; } catch { return 0; }
}
function staleWork(j, now, liveAgentCount, shellCount) {
  if (liveAgentCount > 0 || shellCount > 0) return '';
  return now - Math.max(Number(j.at) || 0, transcriptAt(j)) > WORK_QUIET_S ? 'no activity' : '';
}
const CK_HOLD_S = 3; // the plunger loop outlives the checkpoint by this (idle sessions only: one that works on something else, e.g. the pickup, drops it at once; the SPA polls every 2 s while a checkpoint runs)
// Is the member signed in to Claude? The login file exists AND its sign-in has not ended (`refreshTokenExpiresAt`, epoch ms: past it
// Claude Code asks for /login in every session; an expired ACCESS token is normal, it renews by itself). Only that one date is read.
function loggedIn() {
  const f = `${HOME}/.claude/.credentials.json`;
  if (!fs.existsSync(f)) return false;
  try { const end = Number(JSON.parse(fs.readFileSync(f, 'utf8'))?.claudeAiOauth?.refreshTokenExpiresAt); if (end > 0 && end < Date.now()) return false; } catch {}
  return true;
}
function attention() {
  const dir = `${HOME}/.cache/claw-attention`, now = Date.now() / 1000, out = [];
  let names = [], shells = null;
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const n of names) {
    // A lock whose state file is gone (a session that ended before the lock was removed with it, 2026-12-13): nothing holds it. The age
    // guard keeps the lock of a session whose first hook event is being written right now (lock made, state file not yet).
    if (n.endsWith('.json.lock') && !names.includes(n.slice(0, -5))) {
      try { if (now - fs.statSync(`${dir}/${n}`).mtimeMs / 1000 > 60) fs.unlinkSync(`${dir}/${n}`); } catch { /* gone already */ }
      continue;
    }
    if (!n.endsWith('.json')) continue;
    try {
      const j = JSON.parse(fs.readFileSync(`${dir}/${n}`, 'utf8'));
      if (!['asking', 'working', 'idle'].includes(j.state)) continue;
      const at = Number(j.at) || 0;
      // The session's Claude process is gone and no SessionEnd removed the file (🛑 stop, kill-session, a crash, a sandbox restart): the
      // session ended, in whatever state it was. Without this a stopped session kept its SESSIONS card - 'answered' for the whole
      // answered window, 'needs you' for ASK_STALE_S (2026-12-12). The file goes too: nothing will ever update it.
      if (pidGone(j)) { for (const x of [n, `${n}.lock`]) { try { fs.unlinkSync(`${dir}/${x}`); } catch { /* raced with the hook, or no lock */ } } continue; }
      const nsh = j.pid ? liveShells(j, shells || (shells = procShells())) : 0;
      const live = liveAgents(j, now, nsh);
      const oldAsk = j.state === 'asking' && now - at > ASK_STALE_S; // a question nobody answered for hours: the session died without a SessionEnd ...
      if (oldAsk && !live.length) continue;
      // a turn that ended while its background agents still run is not waiting on the member: it resumes by itself when they report in
      // (... unless its agents are alive: then it works). A session that ASKS with live agents stays 'asking' and carries their count:
      // both are true, and the page shows both.
      const bg = (j.state === 'idle' || oldAsk) && live.length > 0;
      // agents the hook still lists but that show no life do not count as evidence (liveAgents keeps them only by the 'working' claim itself)
      const proven = live.filter((a) => !(Array.isArray(j.agents) ? j.agents.map(String) : []).includes(a) || Number(j.started?.[a]) || agentSeen(j, a)).length;
      const stale = j.state === 'working' ? staleWork(j, now, proven, nsh) : '';
      out.push({ key: n.slice(0, -5), state: stale ? 'idle' : bg ? 'working' : j.state, reason: stale || (bg ? 'background agents' : String(j.reason || '')), at, cwd: String(j.cwd || ''), agents: stale ? 0 : live.length, shells: nsh, ctx: Math.max(0, Number(j.ctx) || 0), ctx_max: Math.max(0, Number(j.ctx_max) || 0), doing: (j.state === 'working' && j.doing === 'checkpoint') || (j.state === 'idle' && now - (Number(j.ck) || 0) < CK_HOLD_S) ? 'checkpoint' : '', // the turn runs /checkpoint (claw-attention): the mascot's plunger loop
        models: (stale ? [] : live).slice(0, 16).map((a) => String((j.models && j.models[a]) || '').slice(0, 60)) }); // one per LIVE subagent, '' = the session's model
    } catch { /* half-written or foreign file */ }
  }
  return out;
}

// POST /exec: run `sh -c script` in $HOME (optional `stdin` string on its standard input); stdout lines come back (stderr is captured and dropped, like the old channel's chatter).
// The whole process group dies on timeout. Output past EXEC_MAX_OUT is discarded (the child keeps running to its end/timeout).
let execs = 0; // /exec calls in flight (the hot-update restart below waits for 0)
function execScript(script, timeoutS, stdin) {
  execs++;
  return new Promise((settle) => {
    const resolve = (v) => { execs--; settle(v); };
    const p = spawn('sh', ['-c', script], { cwd: HOME, detached: true, stdio: [typeof stdin === 'string' ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    if (typeof stdin === 'string') { p.stdin.on('error', () => {}); p.stdin.end(stdin); } // a secret for the script: never logged, never in argv
    let buf = '', total = 0, timedOut = false;
    const take = (keep) => (d) => { const room = EXEC_MAX_OUT - total; if (room <= 0) return; d = String(d).slice(0, room); total += d.length; if (keep) buf += d; };
    p.stdout.on('data', take(true)); p.stderr.on('data', take(false));
    const t = setTimeout(() => { timedOut = true; try { process.kill(-p.pid, 'SIGKILL'); } catch { p.kill('SIGKILL'); } }, timeoutS * 1000);
    const done = (code) => {
      clearTimeout(t);
      const out = buf.split(/\r?\n/).map((l) => l.trimEnd());
      if (out.length && out[out.length - 1] === '') out.pop();
      resolve({ ok: true, code: timedOut ? -1 : (code ?? -1), out, timed_out: timedOut });
    };
    p.on('error', () => done(-1));
    p.on('close', done);
  });
}

// POST /ops: one project operation. {op, args} goes to mam-ops on stdin; its stdout comes back as one string (stderr dropped). Counts
// as an exec in flight; the whole process group dies on timeout. A mam-ops that cannot start is ok:false "mam_ops_unavailable".
function runOps(input, timeoutS) {
  execs++;
  return new Promise((settle) => {
    let buf = '', timedOut = false, over = false, done = false;
    const resolve = (v) => { if (done) return; done = true; clearTimeout(t); execs--; settle(v); };
    const p = spawn(OPS, [], { cwd: HOME, detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const t = setTimeout(() => { timedOut = true; try { process.kill(-p.pid, 'SIGKILL'); } catch { p.kill('SIGKILL'); } }, timeoutS * 1000);
    p.stdout.on('data', (d) => { if (buf.length + d.length > OPS_MAX_OUT) over = true; else buf += d; });
    p.on('error', () => resolve({ ok: false, error: 'mam_ops_unavailable' }));
    p.on('close', (code) => resolve(over ? { ok: false, error: 'mam-ops output too large' } : { ok: true, code: timedOut ? -1 : (code ?? -1), stdout: buf, timed_out: timedOut }));
    p.stdin.on('error', () => {}); // a mam-ops that exits before reading stdin
    p.stdin.end(JSON.stringify(input));
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (!SECRET) return json(res, 503, { error: 'MAM_CHATD_SECRET unset' });
    if (!authed(req)) return json(res, 401, { error: 'unauthorized' });
    const path = (req.url || '').split('?')[0];
    if (req.method === 'GET' && path === '/attention') return json(res, 200, { ok: true, sessions: attention(), logged_in: loggedIn() });
    if (req.method === 'GET' && path === '/status') {
      return json(res, 200, { ok: true, logged_in: loggedIn(), asking: attention().some((a) => a.state === 'asking'),
        chats: [...chats].map(([chat_id, c]) => ({ chat_id, busy: c.busy, model: c.model, pid: c.pid })) });
    }
    if (req.method !== 'POST' || (path !== '/turn' && path !== '/stop' && path !== '/exec' && path !== '/ops')) return json(res, 404, { error: 'not found' });
    const b = await readBody(req, path === '/ops' ? OPS_MAX_BODY : MAX_BODY);
    if (path === '/ops') {
      if (typeof b.op !== 'string' || !b.op) return json(res, 400, { error: 'op required' });
      const ts = Number(b.timeout_s);
      return json(res, 200, await runOps({ op: b.op, args: b.args && typeof b.args === 'object' ? b.args : {} }, ts > 0 ? Math.min(ts, OPS_MAX_S) : EXEC_DEFAULT_S));
    }
    if (path === '/exec') {
      if (typeof b.script !== 'string' || !b.script) return json(res, 400, { error: 'script required' });
      const ts = Number(b.timeout_s);
      return json(res, 200, await execScript(b.script, ts > 0 ? Math.min(ts, EXEC_MAX_S) : EXEC_DEFAULT_S, typeof b.stdin === 'string' ? b.stdin : undefined));
    }
    if (path === '/stop') return json(res, 200, { ok: true, was_running: killChat(String(b.chat_id)) });
    await turn(req, res, b);
  } catch (e) {
    if (!res.headersSent) json(res, e.code === 413 || e.code === 400 ? e.code : 500, { error: e.message });
    else res.end();
  }
});
server.listen(PORT, HOST, () => log(`listening ${HOST}:${PORT}${SECRET ? '' : ' (no secret: refusing all requests)'}`));
// Hot product update (server/lib/productStore.js): when the path mam-shim would run now is no longer this file, exit - only while
// idle (no chat turn, no exec in flight) - and sandbox-entry's loop refreshes the home and starts the new version. Terminals are
// separate processes and are not touched.
const STORE = process.env.MAM_PRODUCT_STORE || '/opt/mam/claude/product'; // the two roots are env-overridable for the tests only
const IMAGE = process.env.MAM_PRODUCT_IMAGE || '/opt/mam/image';
function wanted() {
  const live = STORE + '/current/bin/mam-chatd.mjs';
  try { if (!fs.existsSync(STORE + '/disabled') && fs.existsSync(live)) return fs.realpathSync(live); } catch { /* fall through */ }
  try { return fs.realpathSync(IMAGE + '/bin/mam-chatd.mjs'); } catch { return SELF; }
}
const installed = (() => { try { return SELF.startsWith(fs.realpathSync(IMAGE) + '/') || SELF.startsWith(fs.realpathSync(STORE) + '/'); } catch { return false; } })();
// only an installed daemon follows the store (a repo checkout under test never does)
if (installed) setInterval(() => {
  if (chats.size === 0 && execs === 0 && wanted() !== SELF) { log('product updated: restarting on the new version'); process.exit(0); }
}, Number(process.env.MAM_CHATD_HOT_MS) || 10000).unref();
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { for (const id of [...chats.keys()]) killChat(id); process.exit(0); });
