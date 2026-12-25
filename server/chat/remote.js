// remote.js: the member-login transport of warm.js - the turn runs in the member's sandbox through mam-chatd
// (HTTP + NDJSON on <task ip>:7682, wire protocol in docs/design/chat-member-login.md). No child process here; warm.js owns
// the entries, the per-spawn token and the shared settle/idle logic, this file owns the network.
import { config } from '../lib/config.js';
import { chatdBase, secretFor } from '../lib/chatd.js';
import { ensure } from '../lib/sandbox.js';
import { touchChat } from '../lib/sweep.js';
import { flushClaudeLogout } from '../lib/claudeLogout.js';
import { hooks } from '../lib/modules.js';

const num = (name, dflt) => (Number(process.env[name]) > 0 ? Number(process.env[name]) : dflt);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const toolsUrl = () => process.env.MAM_CHAT_TOOLS_URL || `${config.baseUrl}/api/bp/v1/chat-tools`;
const auth = (uid) => ({ authorization: 'Bearer ' + secretFor(uid), 'content-type': 'application/json' });

const baseUrl = chatdBase;

// Does chatd answer /status on the member's task?
async function ready(uid, fresh) {
  try {
    const r = await fetch((await baseUrl(uid, fresh)) + '/status', { headers: auth(uid), signal: AbortSignal.timeout(3000) });
    return r.ok;
  } catch { return false; }
}

// The workspace's yes/no on the member's Claude sign-in, or null. A chatd of before 2026-12-24 (one keeps running until its chats are
// idle after an app roll) answered that file check as `own_login`; that field wins while it is sent. Remove with the next release.
const loginOf = (j) => (typeof j?.own_login === 'boolean' ? j.own_login : typeof j?.logged_in === 'boolean' ? j.logged_in : null);

// GET claw/sandbox/claude: is the member's task up, and does chatd say a Claude login exists there (it checks file
// PRESENCE only; the credential is never read or relayed). -> { running, logged_in: true|false|null }, never throws.
export async function chatdStatus(uid) {
  let base;
  try { base = await baseUrl(uid); } catch { return { running: false, logged_in: null, chats: [] }; }
  try {
    const r = await fetch(base + '/status', { headers: auth(uid), signal: AbortSignal.timeout(3000) });
    const j = r.ok ? await r.json() : null;
    return { running: true, logged_in: loginOf(j), chats: Array.isArray(j?.chats) ? j.chats : [] };
  } catch { return { running: true, logged_in: null, chats: [] }; }
}

// GET claw/sandbox/attention: which Claude Code sessions in the member's terminals wait on them (claw-attention hook state read by
// chatd). Never starts the sandbox. -> { running, asking, sessions:[{key,state,reason,at}] }, never throws.
export async function chatdAttention(uid) {
  const none = { running: false, asking: false, sessions: [] };
  try {
    const base = await baseUrl(uid);
    const r = await fetch(base + '/attention', { headers: auth(uid), signal: AbortSignal.timeout(3000) });
    const j = r.ok ? await r.json() : null;
    if (!j || !Array.isArray(j.sessions)) return none;
    // logged_in: the sandbox's own yes/no on the Claude sign-in (an open page notices a sign-in that ended); absent from an older chatd
    return { running: true, asking: j.sessions.some((s) => s.state === 'asking'), sessions: j.sessions, ...(loginOf(j) !== null ? { logged_in: loginOf(j) } : {}) };
  } catch { return none; }
}

// prepare(): make sure the member's sandbox is up and chatd answers before the first turn (cold start: a few seconds; GET claw/sandbox/claude warms it at page load).
// onStatus(text) tells the browser. Throws an Error with a member-facing message after MAM_CHATD_WAIT_S (120).
export async function prepare(uid, onStatus = () => {}) {
  if (process.env.MAM_CHATD_URL) return;
  if (await ready(uid, false)) { await flushClaudeLogout(uid); await hooks.eachSafe('sessionStart', uid); return; } // a pending app sign-out lands before the turn runs
  onStatus('starting your workspace…');
  const t = await ensure(uid).catch((e) => { throw new Error(e.message || 'Could not start your workspace.'); });
  const end = Date.now() + num('MAM_CHATD_WAIT_S', 120) * 1000;
  while (Date.now() < end) {
    if (await ready(uid, true)) { await flushClaudeLogout(uid); await hooks.eachSafe('sessionStart', uid); onStatus(''); return; } // '' = back to the plain pending line
    await sleep(num('MAM_CHATD_POLL_MS', 300));
  }
  throw new Error(`Your workspace did not start in time (${t.status || 'unknown'}) - try again in a minute.`);
}

// The settled-result shapes (same fields as warm.js's).
const fail = (result, extra = {}) => ({ is_error: true, result, session_id: '', usage: null, total_cost_usd: null, ...extra });

// Run one turn against chatd: every stdout line goes to onLine(line); resolves with a result-shaped object ONLY for
// failures (a normal `result` line settles the turn via onLine). Never rejects. signal aborts the request.
export async function stream(e, text, signal, onLine) {
  try {
    touchChat(e.uid);
    const body = JSON.stringify({ chat_id: e.chatId, text, spawn: { uid: e.uid, todo_id: e.todoId, model: e.model, session_id: e.session, tools_url: toolsUrl(), token: e.token } });
    const r = await fetch((await baseUrl(e.uid)) + '/turn', { method: 'POST', headers: auth(e.uid), body, signal });
    if (r.status === 409) return fail('A reply is already in progress for this chat.');
    if (!r.ok || !r.body) return fail(`The workspace chat service answered HTTP ${r.status}.`);
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        const x = line ? exitLine(line) : null;
        if (x) return x;
        if (line) onLine(line);
      }
    }
    return fail('The chat stream ended before a reply.');
  } catch (err) {
    if (signal.aborted) return null; // timeout/stop: the caller already settled
    return fail(`Could not reach your workspace: ${err.message}`);
  }
}

// {"type":"exit","code":N,"stderr":"..."} = the bridge died before its result.
function exitLine(line) {
  let m;
  try { m = JSON.parse(line); } catch { return null; }
  if (m?.type !== 'exit') return null;
  const err = typeof m.stderr === 'string' ? m.stderr.trim() : '';
  return fail(err || `The chat process exited (code ${m.code}).`, { exited: true });
}

// Best-effort POST /stop for a chat (idle reap, stopWarm, timeout).
export function stop(uid, chatId) {
  baseUrl(uid).then((b) => fetch(b + '/stop', { method: 'POST', headers: auth(uid), body: JSON.stringify({ chat_id: chatId }), signal: AbortSignal.timeout(3000) }))
    .catch(() => {});
}
