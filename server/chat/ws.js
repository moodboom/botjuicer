// ws.js: the chat WebSocket (/blog/chat-ws, what app.js hardcodes, and /chat-ws) - the bp-chat-ws daemon merged into
// the app. Frames: client send/warm/stop; server start/delta/busy/error/done/stopped/ping. A turn belongs to the CHAT,
// not the socket: it keeps running and persists after the browser leaves, and a reconnect re-attaches to it.
import { config } from '../lib/config.js';
import { ownedPost } from '../lib/posts.js';
import * as store from './store.js';
import * as turn from './turn.js';
import * as warm from './warm.js';
import { memberMode } from '../lib/chatd.js';
import { notReady } from '../lib/ready.js';

const DEAD_SESSION = /No conversation found/i;
export const PATHS = ['/blog/chat-ws', '/chat-ws'];
const pingMs = () => (Number(process.env.MAM_CHAT_PING_S) > 0 ? Number(process.env.MAM_CHAT_PING_S) : 25) * 1000;

const live = new Map(); // chatId -> {question, acc, subs:Set<(frame)=>void>} for turns in flight

const errFrame = (text, code) => ({ type: 'error', text, error: text, ...(code ? { code } : {}) }); // app.js reads m.error

// Run one turn to completion: begin/ask were done by the caller. Never throws; frames go to every attached socket (none for a scheduled
// turn). Returns the outcome {ok, text, stage?, timedOut?, stopped?} the scheduler maps to a job result (the socket path ignores it).
// opts.ms = this turn's own timeout (a scheduled job's), default MAM_CHAT_TURN_S.
// What a running tool call reads as in the pane (a `status` frame under the text so far): never the raw tool name.
export function toolLabel(name) {
  if (name === 'WebSearch') return 'Searching the web\u2026';
  if (name === 'WebFetch') return 'Reading a web page\u2026';
  if (name === 'mcp__parallel__web_search') return 'Searching the web\u2026';
  if (name === 'mcp__parallel__web_fetch') return 'Reading a web page\u2026';
  if (/^mcp__.*schedule/.test(name)) return 'Checking your schedule\u2026';
  if (/^mcp__.*lookup/.test(name)) return 'Looking it up\u2026';
  if (/^mcp__/.test(name)) return 'Working on your task\u2026';
  return 'Working\u2026';
}

async function execute(uid, t, todoId, chatId, model, first, opts = {}) {
  const emit = (f) => { for (const s of t.subs) s(f); };
  const out = (frame, o) => { emit(frame); return o; };
  try {
    let b = first, retried = false, result;
    try { await warm.prepare(uid, (text) => emit({ type: 'status', text })); } catch (e) { return out(errFrame(e.message), { ok: false, stage: 'prepare', text: e.message }); } // member mode: sandbox up
    for (;;) {
      if (!warm.isWarm(chatId) || warm.warmInfo(chatId).model !== (model || 'haiku') || retried) warm.spawnWarm(uid, chatId, model, b.session_id, todoId);
      t.acc = '';
      result = await warm.runTurn(chatId, store.prompt(todoId, chatId, b.session_id, t.question), (text) => { t.acc += text; t.doing = ''; emit({ type: 'delta', text }); }, opts.ms, (name) => { t.doing = toolLabel(name); emit({ type: 'status', text: t.doing }); });
      if (result.is_error && DEAD_SESSION.test(result.result) && !retried) { // dead-session self-heal: ONE fresh restart, same turn
        retried = true;
        warm.stopWarm(chatId);
        b = turn.begin(uid, todoId, chatId, { fresh: true });
        continue;
      }
      break;
    }
    if (result.stopped) return out(errFrame('The chat was stopped.'), { ok: false, stage: 'turn', stopped: true, text: 'The chat was stopped.' });
    // member mode: usage is the member's plan's, not metered here
    turn.persist(uid, chatId, { answer: result.result, session_id: result.session_id, is_error: result.is_error, usage: !memberMode() && (result.usage || result.total_cost_usd != null) ? result : null, message: t.question });
    if (result.is_error) {
      if (!result.timedOut && !result.exited) warm.stopWarm(chatId); // state unknown: the next send respawns clean
      console.error(`chat ${chatId}: ${result.result.slice(0, 300)}`);
      return out(errFrame(result.result), { ok: false, stage: 'turn', timedOut: !!result.timedOut, text: result.result });
    }
    return out({ type: 'done', text: result.result, chat_id: chatId }, { ok: true, text: result.result });
  } catch (e) {
    console.error(`chat ${chatId}: turn failed: ${e.message}`);
    return out(errFrame('chat error'), { ok: false, stage: 'error', text: 'chat error' });
  } finally {
    live.delete(chatId);
    store.unlock(chatId);
  }
}

// A turn the SCHEDULER asks (lib/schedule.js, docs/design/schedule.md): the prompt is the question of the todo's FIRST chat (the one the todo pane shows;
// created when the todo has none), marked `scheduled: <job name>` in the transcript, run through the SAME begin / ask / execute / persist path as a
// typed question, with no socket (a tab that opens meanwhile re-attaches to the turn in flight like to any other). Works in the member-login mode
// (the turn runs in the member's sandbox on their own Claude login; prepare() wakes it) and in the local-bridge mode (our API key, the monthly cap
// applies). Resolves {status: ok | fail | timeout | skipped | error, note} - never throws. opts.ms = the job's timeout.
export async function scheduledTurn(uid, todoId, { name, prompt, ms }) {
  const todo = ownedPost(uid, todoId, 'todo');
  if (!todo || todo.status === 'bp_archived' || todo.status === 'trash') return { status: 'error', note: 'the task is closed' };
  if (!memberMode() && turn.capExceeded(uid)) return { status: 'fail', note: turn.CAP_TEXT };
  let chatId = 0, b;
  try {
    chatId = store.findChat(uid, todoId);
    b = turn.begin(uid, todoId, chatId);
  } catch (e) { return { status: 'error', note: String(e.message || e).slice(0, 300) }; }
  if (!store.tryLock(b.chat_id)) return { status: 'skipped', note: "the task's chat was busy with another turn" };
  let started = false;
  try {
    const a = turn.ask(uid, b.chat_id, prompt, { scheduled: name });
    if (!a.run) return { status: 'error', note: 'the prompt is empty' };
    const t = { question: prompt, acc: '', subs: new Set() };
    live.set(b.chat_id, t);
    store.markScheduled(b.chat_id);
    started = true;
    const o = await execute(uid, t, todoId, b.chat_id, '', b, { ms }); // owns (and releases) the lock from here
    if (o.ok) return { status: 'ok', note: '' };
    turn.unask(b.chat_id, prompt); // see turn.unask: a failed run leaves no trailing question for the todo pane to re-ask
    const text = String(o.text || '').replace(/\s+/g, ' ').slice(0, 300);
    if (o.timedOut) return { status: 'timeout', note: `no reply within ${Math.round(ms / 60000)} minutes` };
    if (o.stage === 'prepare' || o.stage === 'error') return { status: 'error', note: text };
    return { status: 'fail', note: LOGIN_HINT.test(text) ? `sign in to Claude again (${text})` : text };
  } finally {
    store.unmarkScheduled(b.chat_id);
    if (!started) store.unlock(b.chat_id);
  }
}
const LOGIN_HINT = /not logged in|please run \/login|log ?in|sign in|authenticat|invalid (api key|credentials)|\b401\b/i;

// send {todo_id, chat_id, message, model, resume}
async function onSend(uid, m, reply) {
  const message = typeof m.message === 'string' ? m.message : '';
  const todoId = parseInt(m.todo_id, 10) || 0;
  if (message.trim() === '' || !todoId) return reply(errFrame('bad request'));
  const chatId = parseInt(m.chat_id, 10) || 0;
  const running = chatId ? live.get(chatId) : null;
  if (running && ownedPost(uid, chatId, 'chat')) { // reconnect: attach to the turn in flight, replay what streamed so far
    if (running.question !== message) return reply({ type: 'busy' });
    reply({ type: 'start', chat_id: chatId });
    if (running.acc) reply({ type: 'delta', text: running.acc });
    if (running.doing) reply({ type: 'status', text: running.doing });
    running.subs.add(reply);
    return undefined;
  }
  if (!memberMode() && turn.capExceeded(uid)) return reply(errFrame(turn.CAP_TEXT, 'bp_chat_cap'));
  let b;
  try { b = turn.begin(uid, todoId, chatId); } catch (e) { return reply(errFrame(e.message)); }
  if (!store.tryLock(b.chat_id)) return reply({ type: 'busy' });
  let started = false;
  try {
    const a = turn.ask(uid, b.chat_id, message, { resume: !!m.resume });
    reply({ type: 'start', chat_id: b.chat_id });
    if (!a.run) { reply({ type: 'done', text: a.answer ?? '', chat_id: b.chat_id }); return undefined; }
    const t = { question: message, acc: '', subs: new Set([reply]) };
    live.set(b.chat_id, t);
    started = true;
    void execute(uid, t, todoId, b.chat_id, store.sanitizeModel(m.model), b); // owns the lock from here
  } finally { // an unexpected throw reaches the connection's catch (-> 'chat error'); the lock never leaks
    if (!started) store.unlock(b.chat_id);
  }
  return undefined;
}

// warm {todo_id, chat_id, model}: pre-warm an EXISTING chat's process (never creates a chat on a glance).
function onWarm(uid, m, reply) {
  const chatId = parseInt(m.chat_id, 10) || 0, todoId = parseInt(m.todo_id, 10) || 0;
  const chat = chatId ? ownedPost(uid, chatId, 'chat') : null;
  if (!chat || chat.parent_id !== todoId) return reply(errFrame('bad request'));
  const model = store.sanitizeModel(m.model) || 'haiku';
  if (!live.has(chatId) && !(warm.isWarm(chatId) && warm.warmInfo(chatId).model === model)) {
    warm.spawnWarm(uid, chatId, model, store.getSession(chatId), todoId);
  }
  return reply({ type: 'warmed', chat_id: chatId });
}

// stop {todo_id, chat_id}: drop the resident process -> stopped {chat_id, was_warm}; busy while a turn streams.
function onStop(uid, m, reply) {
  const chatId = parseInt(m.chat_id, 10) || 0;
  if (!chatId || !ownedPost(uid, chatId, 'chat')) return reply(errFrame('bad request'));
  if (live.has(chatId) || warm.isBusy(chatId)) return reply({ type: 'busy' });
  return reply({ type: 'stopped', chat_id: chatId, was_warm: warm.stopWarm(chatId) });
}

const HANDLERS = { send: onSend, warm: onWarm, stop: onStop };

// The per-connection handler: auth (cookie session + Origin) at upgrade time, then JSON frames.
function connection(socket, req) {
  const origin = new URL(config.baseUrl).origin;
  if (!req.user) return socket.close(4401, 'unauthorized');
  if (req.headers.origin !== origin) return socket.close(4403, 'bad origin');
  warm.setApiBase(`http://127.0.0.1:${req.raw.socket.localPort}`);
  const uid = req.user.id, why = notReady(req.user); // not set up (lib/ready.js): every frame is answered with the reason, nothing runs
  const reply = (frame) => { if (socket.readyState === 1) socket.send(JSON.stringify(frame)); };
  const ping = setInterval(() => reply({ type: 'ping' }), pingMs());
  ping.unref();
  socket.on('close', () => {
    clearInterval(ping);
    for (const t of live.values()) t.subs.delete(reply); // the turn keeps running
  });
  socket.on('error', () => {});
  socket.on('message', (raw) => {
    let m = null;
    try { m = JSON.parse(String(raw)); } catch { /* bad request below */ }
    const h = m && typeof m === 'object' ? HANDLERS[m.type] : null;
    if (!h) { console.error('chat-ws: bad request'); return reply(errFrame('bad request')); }
    if (why) return reply(errFrame(why.message, why.code));
    return Promise.resolve(h(uid, m, reply)).catch((e) => { console.error(`chat-ws: ${m.type} failed: ${e.message}`); reply(errFrame('chat error')); });
  });
  return undefined;
}

export async function chatWs(app) {
  for (const p of PATHS) app.get(p, { websocket: true }, connection);
  app.addHook('onClose', async () => { warm.stopAll(); live.clear(); });
}
