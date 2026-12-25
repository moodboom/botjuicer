// chat.js (routes): the member-facing chat REST routes - GET chat/<id>, POST todo/<id>/chat (the blocking one-shot)
// and POST todo/<id>/chat/compact. Replaces bp_route_chat and bp_route_chat_compact in rest.php; the daemon's
// begin/ask/persist routes are internal calls now (server/chat/turn.js) and are not routes.
import { ApiError, ownedPost, requirePost, setMeta, toWpPost } from '../lib/posts.js';
import * as store from '../chat/store.js';
import * as turn from '../chat/turn.js';
import { claudeSend } from '../chat/oneshot.js';
import { stopWarm } from '../chat/warm.js';

const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
const ID = '/todo/:id(^\\d+$)';

// POST todo/<id>/chat {message, chat_id?, model?}: one blocking turn (latent: the SPA streams over the WebSocket).
async function chat(req) {
  const uid = req.user.id;
  const todo = ownedPost(uid, req.params.id, 'todo');
  if (!todo) throw new ApiError(404, 'bp_not_todo', 'No such task.');
  const b = body(req);
  const message = String(b.message ?? '').trim();
  if (message === '') throw new ApiError(400, 'bp_empty_message', 'message cannot be empty.');
  const chatId = store.resolveOrCreate(uid, todo.id, parseInt(b.chat_id, 10) || 0);
  const session = store.getSession(chatId);
  const prompt = store.prompt(todo.id, chatId, session, message);
  const model = store.sanitizeModel(b.model);
  if (turn.capExceeded(uid)) throw new ApiError(429, 'bp_chat_cap', turn.CAP_TEXT);
  if (!store.tryLock(chatId)) throw new ApiError(409, 'bp_chat_busy', 'A reply is still in progress for this chat — wait for it to finish.');
  try {
    const r = await claudeSend(uid, prompt, session, model);
    // persist() self-heals the user turn and adopts the session id (re-reads the transcript after the long call).
    turn.persist(uid, chatId, { answer: r.reply, session_id: r.session_id, message });
    return { ok: true, todo_id: todo.id, chat_id: chatId, reply: r.reply, transcript: store.getTranscript(chatId), cost_usd: r.cost_usd };
  } finally {
    store.unlock(chatId);
  }
}

// POST todo/<id>/chat/compact {chat_id}: haiku summary -> _bp_chat_summary, session cleared (history kept).
async function compact(req) {
  const uid = req.user.id;
  const chatId = parseInt(body(req).chat_id, 10) || 0;
  const c = ownedPost(uid, chatId, 'chat');
  if (!c || c.parent_id !== Number(req.params.id)) throw new ApiError(400, 'bp_bad_chat', 'chat_id is not a chat child of this task.');
  const transcript = store.getTranscript(chatId);
  if (transcript.length < 2) throw new ApiError(400, 'bp_nothing', 'Nothing to compact yet.');
  if (!store.tryLock(chatId)) throw new ApiError(409, 'bp_chat_busy', 'A reply is in progress — wait for it to finish.');
  try {
    const lines = transcript.map((t) => `${t.role === 'assistant' ? 'Assistant' : 'You'}: ${t.content ?? ''}`);
    const existing = store.getSummary(chatId);
    let prompt = 'Summarize the conversation below so it can be continued later with full continuity. '
      + 'Keep key facts, decisions, data, names, and open threads; drop pleasantries. Write tight notes-to-self, not prose. Output ONLY the summary — no preamble, no questions, no offers.\n\n';
    if (existing !== '') prompt += 'Earlier summary to fold in:\n' + existing + '\n\n';
    prompt += 'Conversation:\n' + lines.join('\n');
    const r = await claudeSend(uid, prompt, '', 'haiku');
    const summary = r.reply.trim();
    if (summary === '') throw new ApiError(502, 'bp_compact_failed', 'Could not summarize the chat.');
    setMeta(chatId, store.KV_SUMMARY, summary);
    setMeta(chatId, store.KV_SUMMARY_N, transcript.length);
    store.dropSession(chatId); // next turn = fresh, fast, summary-seeded
    stopWarm(chatId);          // and the resident process (still on the old session) goes now, not at the idle reap
    return { ok: true, summary };
  } finally {
    store.unlock(chatId);
  }
}

export async function chatRoutes(app) {
  app.get('/chat/:id(^\\d+$)', (req) => toWpPost(requirePost(req.user.id, req.params.id, 'chat'))); // adminPostLink fallback
  app.post(`${ID}/chat`, chat);
  app.post(`${ID}/chat/compact`, compact);
}
