// minds.js: GET minds - the Minds view's one poll (docs/design/portable-runtime.md "Minds"). A mind is an open todo (resting
// until it has a chat) or a Claude Code terminal session in the member's sandbox. Todo states come from this process
// (the chat lock = a turn in flight; the transcript tail = asking); session states from mam-chatd /attention.
import { childrenOf, getMeta, listPosts } from '../lib/posts.js';
import * as store from '../chat/store.js';
import { chatdAttention } from '../chat/remote.js';
import { memberMode } from '../lib/chatd.js';
import { LOGIN_PROJECT, SANDBOX_HOST, projectFromCwd, seatFromCwd, sessionFor } from '../lib/sandbox.js';
import { liveForHosts } from '../lib/clawLive.js';
import { labelFor, resolveProject } from '../lib/registry.js';

// Same rule as BPMascotTriggers.asksForInput (mascot-triggers.js) and the claw-attention hook: the last line ends in "?".
export function asksForInput(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return false;
  return /[?？]$/.test(lines[lines.length - 1].replace(/[^\p{L}\p{N}?？]+$/u, ''));
}

// A question older than this is history, not a request (2026-11-05: imported older chats ended in "?").
export const ASK_MAX_AGE_S = 7 * 86400;
// An assistant reply that does not ask anything stays a card ("answered": the mascot wonders what's next) for this long.
export const answeredMin = () => Math.max(1, Number(process.env.MAM_MINDS_ANSWERED_MIN) || 30);
const iso = (sec) => (sec ? new Date(sec * 1000).toISOString() : null);
const toSec = (ts) => { const n = Number(ts) || 0; return n > 1e12 ? Math.floor(n / 1000) : n; };

// One todo -> {id, title, done, chat_id, state: resting|idle|working|asking|answered, at, since}. The newest chat (by its last turn; a turn
// without a ts falls back to the chat's updated_at) speaks for the todo; any chat with a turn in flight makes it working.
// asking = that turn is the assistant's, ends in a question, and carries its own ts from the last ASK_MAX_AGE_S.
export function todoMind(uid, t, now = Math.floor(Date.now() / 1000)) {
  const chats = childrenOf(uid, t.id, 'chat');
  const m = { id: t.id, title: t.title, done: Number(getMeta(t.id, '_todo_done', 0)) ? 1 : 0, chat_id: 0, state: 'resting', at: 0, since: null };
  let last = null, workSince = null;
  for (const c of chats) {
    const tr = store.getTranscript(c.id);
    const tail = tr.length ? tr[tr.length - 1] : null;
    const own = tail ? toSec(tail.ts) : 0;
    const at = own || Number(c.updated_at) || 0;
    if (!last || at >= last.at) last = { id: c.id, tail, at, own, tr };
    if (store.isLocked(c.id)) { m.state = 'working'; const u = [...tr].reverse().find((x) => x.role === 'user' && toSec(x.ts)); if (u) { const w = toSec(u.ts); if (!workSince || at >= workSince.at) workSince = { at, w }; } }
  }
  if (!last) return m;
  m.chat_id = last.id; m.at = last.at;
  const fresh = last.own && now - last.own <= ASK_MAX_AGE_S;
  if (m.state === 'working') { m.since = iso(workSince ? workSince.w : 0); return m; } // the working turn's start = the newest user turn's ts
  const reply = last.tail && last.tail.role === 'assistant';
  if (fresh && reply && asksForInput(last.tail.content)) { m.state = 'asking'; m.since = iso(last.own); }
  else if (fresh && reply && now - last.own <= answeredMin() * 60) { m.state = 'answered'; m.since = iso(last.own); } // the tail is the assistant's, so newer than the last user turn
  else m.state = 'idle';
  return m;
}

// GET minds -> { todos: [todoMind] (only working / asking / answered ones: resting + idle left out - 2026-11-05), sessions: [{key, state, reason, at, since, project, name, agents, models, shells}], running }.
// Never starts the sandbox.
async function minds(req) {
  const uid = req.user.id;
  const { rows } = listPosts(uid, 'todo', { per_page: 100, orderby: 'menu_order', order: 'asc' });
  const att = memberMode() ? await chatdAttention(uid) : { running: false, sessions: [] };
  const login = sessionFor(LOGIN_PROJECT).name; // the Connect Claude sign-in terminal is not a mind
  const now = Math.floor(Date.now() / 1000), win = answeredMin() * 60;
  // A session's hook state file stamps `at` when the state began, except working (refreshed by every tool call: since null,
  // the client times it itself). Stop without a question writes idle/'turn ended': within the window that is an answer.
  // Only terminal sessions (tmux `claude-*` keys) are minds here: the chat's own claude in the sandbox fires the same hook with its
  // session_id as the key, and those turns are already the todo minds above. Each terminal is named by its PROJECT (2026-11-08:
  // never the tmux name): cwd from the hook record, else from the live tmux listing (cached 15 s, never starts the sandbox), then the
  // project's display name (registry name_depth). Unresolvable = the key, so nothing ever disappears.
  const terminals = att.sessions.filter((s) => s.key !== login && /^claude-/.test(String(s.key || '')));
  let live = null;
  if (terminals.some((s) => !s.cwd)) { try { live = (await liveForHosts(uid, [SANDBOX_HOST]))[SANDBOX_HOST]?.entries || []; } catch { live = []; } }
  const sessions = terminals.map((s) => {
    const at = Number(s.at) || 0;
    const cwd = s.cwd || live?.find((e) => e.name === s.key)?.cwd || '';
    const project = resolveProject(uid, projectFromCwd(cwd)); // locked to its (registered) project directory
    const seat = project ? seatFromCwd(cwd) : 1; // a second-seat session is its own card: `<project> \u00b7 2`
    const named = { key: s.key, state: s.state, reason: s.reason, at: s.at, project, ...(seat === 2 ? { seat } : {}), name: project ? labelFor(uid, project, seat) : s.key, agents: Number(s.agents) || 0, shells: Math.max(0, Math.min(16, Math.floor(Number(s.shells)) || 0)), doing: s.state !== 'asking' && s.doing === 'checkpoint' ? 'checkpoint' : '', models: Array.isArray(s.models) ? s.models.slice(0, 16).map((m) => String(m).slice(0, 60)) : [] }; // subagents running now + each one's model ('' = the session's): the mascot's gems
    if (s.state === 'idle' && s.reason === 'turn ended' && at && now - at <= win) return { ...named, state: 'answered', since: iso(at) };
    return { ...named, since: s.state === 'asking' ? iso(at) : null };
  });
  return { todos: rows.map((t) => todoMind(uid, t)).filter((m) => m.state === 'working' || m.state === 'asking' || m.state === 'answered'), sessions, running: att.running };
}

export async function mindRoutes(app) {
  app.get('/minds', minds);
}
