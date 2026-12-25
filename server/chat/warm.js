// warm.js: one resident bin/bp-claude-bridge (persistent stream-json mode) per chat - the in-process replacement for the
// external bp-chat-ws daemon's spawnWarm. Owns the child, its turn timeout, its idle reap and the per-spawn MCP token.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import { config } from '../lib/config.js';
import { memberMode } from '../lib/chatd.js';
import * as remote from './remote.js';

// Debug/observability tap: 'system' (the CLI's init event), 'spawn', 'exit'. The headless probe prints these.
export const events = new EventEmitter();

const procs = new Map();   // chatId -> entry
const tokens = new Map();  // per-spawn MCP token -> {uid, todoId, chatId}; revoked when the process exits
let apiBase = '';

export const bridgePath = () => process.env.MAM_CLAUDE_BRIDGE || resolve(config.root, 'journal-app', 'bin', 'bp-claude-bridge');
export const mcpPath = () => resolve(config.root, 'server', 'chat', 'mcp.js');
export const chatRoot = () => process.env.MAM_CHAT_ROOT || resolve(config.dbFile, '..', 'chat');
const secs = (name, dflt) => (Number(process.env[name]) > 0 ? Number(process.env[name]) : dflt);
export const turnMs = () => secs('MAM_CHAT_TURN_S', 180) * 1000; // SILENCE limit: no stream line for this long = hung
export const turnMaxMs = () => Math.max(turnMs(), secs('MAM_CHAT_TURN_MAX_S', 1800) * 1000); // the whole turn, however busy
const idleMs = () => secs('MAM_CHAT_IDLE_S', 900) * 1000;

// The loopback base the MCP servers call back (the port this process listens on); set by the websocket route.
export const setApiBase = (url) => { apiBase = url; };
export const getApiBase = () => apiBase || `http://127.0.0.1:${config.port}`;

// Token registry for server/routes/internal.js: the todo comes from here, never from a request body.
export const tokenInfo = (t) => (typeof t === 'string' ? tokens.get(t) || null : null);

const PASS = /^(PATH|HOME|LANG|LC_[A-Z_]+|TMPDIR|TZ|USER|LOGNAME|SHELL|XDG_[A-Z_]+|ANTHROPIC_API_KEY|MAM_SECRETS_DIR|BP_[A-Z0-9_]+|(HTTPS?|NO|ALL)_PROXY|(https?|no|all)_proxy|SSL_CERT_(FILE|DIR)|NODE_EXTRA_CA_CERTS)$/;

// The child's environment: an allowlist, not process.env - the bridge (and the claude it execs) must not see the
// control plane's own secrets (MAM_SEAL_KEY, AWS keys, SMTP URL). MAM_CHAT_ENV_PASS adds named extras.
export function bridgeEnv(extra = {}) {
  const env = {};
  const extras = new Set(String(process.env.MAM_CHAT_ENV_PASS || '').split(',').map((s) => s.trim()).filter(Boolean));
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && (PASS.test(k) || extras.has(k))) env[k] = v;
  if (process.env.MAM_ANTHROPIC_KEY_FILE) env.BP_ANTHROPIC_KEY_FILE = process.env.MAM_ANTHROPIC_KEY_FILE;
  if (process.env.MAM_PARALLEL_URL) env.MAM_PARALLEL_URL = process.env.MAM_PARALLEL_URL; // the web search server of the chat: `off` or another URL (bp-claude-bridge)
  env.BP_CHAT_ROOT = chatRoot();
  return Object.assign(env, extra);
}

export const isWarm = (chatId) => procs.has(chatId);
export const isBusy = (chatId) => !!procs.get(chatId)?.turn;
export const warmInfo = (chatId) => {
  const e = procs.get(chatId);
  return e ? { model: e.model, session: e.session, pid: e.proc?.pid ?? 0 } : null;
};

function armIdle(e) {
  clearTimeout(e.idle);
  e.idle = setTimeout(() => { if (!e.turn) killEntry(e); }, idleMs());
  e.idle.unref();
}

// Settle the running turn (once) with a result-shaped object.
function settle(e, result) {
  const t = e.turn;
  if (!t) return;
  clearTimeout(t.timer);
  e.turn = null;
  armIdle(e);
  t.resolve(result);
}

function killEntry(e) {
  if (e.dead) return;
  e.dead = true;
  procs.delete(e.chatId);
  tokens.delete(e.token);
  clearTimeout(e.idle);
  if (e.remote) { e.ctl?.abort(); remote.stop(e.uid, e.chatId); return; } // chatd kills the bridge on abort
  try { e.proc.kill('SIGTERM'); } catch { /* already gone */ }
  const hard = setTimeout(() => { try { e.proc.kill('SIGKILL'); } catch { /* gone */ } }, 3000);
  hard.unref();
  e.proc.once('exit', () => clearTimeout(hard));
}

// One stdout line of stream-json: text deltas feed the turn, `result` ends it, `system` is tapped.
function onLine(e, line) {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  e.turn?.alive?.(); // any line is progress: a long research turn (web fetches, thinking) is not a hung one
  if (m.type === 'system') events.emit('system', { chatId: e.chatId, event: m });
  else if (m.type === 'assistant' && e.turn?.onTool) { // a tool call starts: the pane shows what the reply is doing
    for (const b of m.message?.content || []) if (b?.type === 'tool_use' && typeof b.name === 'string') e.turn.onTool(b.name);
  } else if (m.type === 'stream_event') {
    const d = m.event?.type === 'content_block_delta' ? m.event.delta : null;
    if (d?.type === 'text_delta' && typeof d.text === 'string' && e.turn) e.turn.onDelta?.(d.text);
  } else if (m.type === 'result' && e.turn) {
    settle(e, { is_error: !!m.is_error, result: typeof m.result === 'string' ? m.result : '', session_id: m.session_id || '', usage: m.usage || null, total_cost_usd: m.total_cost_usd ?? null });
  }
}

// prepare(): member mode only - start the member's sandbox and wait for chatd (onStatus(text) for the browser).
export const prepare = (uid, onStatus) => (memberMode() ? remote.prepare(uid, onStatus) : Promise.resolve());

// The remote entry (member mode): same shape as a local one minus the process; the bridge lives in the sandbox.
function spawnRemote(uid, chatId, model, sessionId, todoId, token) {
  const e = { uid, chatId, todoId, model: model || 'haiku', session: sessionId || '', token, remote: true, proc: null, turn: null, idle: null, dead: false, err: '' };
  procs.set(chatId, e);
  armIdle(e);
  events.emit('spawn', { chatId, pid: 0 });
  return e;
}

// spawnWarm(): start the resident bridge for a chat (replacing any existing one). Returns the entry.
export function spawnWarm(uid, chatId, model, sessionId, todoId) {
  stopWarm(chatId);
  const token = randomBytes(24).toString('hex');
  tokens.set(token, { uid, todoId, chatId });
  if (memberMode()) return spawnRemote(uid, chatId, model, sessionId, todoId, token);
  const env = bridgeEnv({
    BP_CHAT_STREAM: '1', BP_CHAT_UID: String(uid), BP_CHAT_TODO_ID: String(todoId), BP_CHAT_MODEL: model || 'haiku',
    BP_CHAT_SESSION: sessionId || '', BP_MCP_SERVER: mcpPath(), BP_CHAT_API: getApiBase(), BP_CHAT_TOKEN: token,
    ...(process.env.MAM_CHAT_MAX_USD ? { BP_CHAT_MAX_USD: process.env.MAM_CHAT_MAX_USD } : {}),
  });
  const proc = spawn(bridgePath(), [], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const e = { uid, chatId, todoId, model: model || 'haiku', session: sessionId || '', token, proc, turn: null, idle: null, dead: false, err: '', buf: '' };
  procs.set(chatId, e);
  proc.stdout.on('data', (d) => {
    e.buf += d;
    let i;
    while ((i = e.buf.indexOf('\n')) >= 0) { const line = e.buf.slice(0, i); e.buf = e.buf.slice(i + 1); if (line) onLine(e, line); }
  });
  proc.stderr.on('data', (d) => { e.err = (e.err + d).slice(-2000); });
  proc.stdin.on('error', () => {}); // a bridge that died before reading
  proc.on('error', (err) => { e.err = `could not start the chat bridge: ${err.message}`; finish(e, null); });
  // 'exit' can arrive before the last stderr bytes are read (a turn then failed with "exited (code 1)" instead of the reason: a test
  // flaked on it under load, 2026-12-11). Wait for 'close' (stdio drained), at most 250 ms (a grandchild may hold the pipes open).
  proc.on('exit', (code) => { const t = setTimeout(() => finish(e, code), 250); proc.once('close', () => { clearTimeout(t); finish(e, code); }); });
  armIdle(e);
  events.emit('spawn', { chatId, pid: proc.pid });
  return e;
}

// The process is gone: drop it and fail the turn in flight (the stderr tail is the reason - e.g. "No conversation found").
function finish(e, code) {
  if (!e.dead) { e.dead = true; procs.delete(e.chatId); tokens.delete(e.token); clearTimeout(e.idle); }
  events.emit('exit', { chatId: e.chatId, code });
  if (e.turn) {
    if (e.err.trim()) console.error(`chat ${e.chatId}: bridge exited (${code}): ${e.err.trim().slice(-300)}`);
    settle(e, { is_error: true, result: e.err.trim() || `The chat process exited (code ${code}).`, session_id: '', usage: null, total_cost_usd: null, exited: true });
  }
}

// runTurn(): write one user message to the chat's bridge; resolves with the result-shaped object, never rejects.
// onDelta(text) streams; onTool(name) = a tool call started. Timeouts (2026-11-29: a fixed 180 s killed a web-research turn that was
// working, and the reopened pane re-ran it from scratch, for ever): by default a turn dies after MAM_CHAT_TURN_S of SILENCE (no stream
// line) or MAM_CHAT_TURN_MAX_S in all. A caller's own ms (a scheduled job's) stays one fixed limit. The question stays trailing.
export function runTurn(chatId, text, onDelta, ms = 0, onTool = null) {
  const fixed = ms > 0, quiet = fixed ? ms : turnMs(), total = fixed ? ms : turnMaxMs();
  const e = procs.get(chatId);
  if (!e || e.turn) return Promise.resolve({ is_error: true, result: 'The chat process is not available.', usage: null });
  return new Promise((resolveTurn) => {
    clearTimeout(e.idle);
    const ctl = new AbortController();
    const t0 = Date.now();
    const expire = (why, s) => () => {
      console.error(`chat ${chatId}: turn timed out (${why} ${s}s) - killing the process`);
      settle(e, { is_error: true, result: `The reply timed out after ${Math.round(s)}s${why === 'silent' ? ' without progress' : ''}.`, session_id: '', usage: null, total_cost_usd: null, timedOut: true });
      killEntry(e);
    };
    const turn = { onDelta, onTool, resolve: resolveTurn, timer: null };
    const arm = () => { // whichever comes first: the silence limit from now, or what is left of the whole-turn limit
      clearTimeout(turn.timer);
      const left = total - (Date.now() - t0);
      turn.timer = left <= quiet ? setTimeout(expire('total', total / 1000), Math.max(0, left)) : setTimeout(expire('silent', quiet / 1000), quiet);
    };
    if (!fixed) turn.alive = arm;
    arm();
    e.turn = turn;
    if (e.remote) { // a stream that returns a value failed (exit line, 409, network): settle it; abort returns null
      const mine = e.turn;
      e.ctl = ctl;
      void remote.stream(e, text, ctl.signal, (line) => onLine(e, line)).then((bad) => {
        if (!bad || e.turn !== mine) return; // aborted, or the turn already settled (a later turn is not ours)
        if (bad.exited && !e.dead) { e.dead = true; procs.delete(chatId); tokens.delete(e.token); clearTimeout(e.idle); } // bridge gone
        settle(e, bad);
      });
      return;
    }
    e.proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
  });
}

// stopWarm(): drop the chat's resident process. Returns whether one was running (a mid-turn caller must check isBusy).
export function stopWarm(chatId) {
  const e = procs.get(chatId);
  if (!e) return false;
  if (e.turn) settle(e, { is_error: true, result: 'The chat was stopped.', session_id: '', usage: null, total_cost_usd: null, stopped: true });
  killEntry(e);
  return true;
}

export function stopAll() {
  for (const id of [...procs.keys()]) stopWarm(id);
}
