// store.js: chat posts (type `chat`, child of a todo) and their kv state. Replaces bp_chat_resolve_or_create,
// bp_chat_prompt, bp_chat_sanitize_model, bp_chat_try_lock/unlock, bp_chat_context_preamble and
// bp_chat_get/set_transcript in includes/rest.php.
import { get, run } from '../lib/db.js';
import { ApiError, getMeta, notFound, ownedPost, setMeta } from '../lib/posts.js';

export const KV_TRANSCRIPT = '_bp_chat_transcript';
export const KV_SESSION = '_bp_chat_session';
export const KV_SUMMARY = '_bp_chat_summary';
export const KV_SUMMARY_N = '_bp_chat_summary_n'; // transcript turns the summary covers (set by compact; absent on an imported summary)
export const MODELS = ['sonnet', 'opus', 'haiku', 'fable'];

const now = () => Math.floor(Date.now() / 1000);

// bp_chat_sanitize_model(): the four chat aliases, anything else '' (= the mode's default).
export function sanitizeModel(raw) {
  const m = String(raw ?? '').trim();
  return MODELS.includes(m) ? m : '';
}

// bp_chat_resolve_or_create(): an owned chat child of the owned todo (400 when chat_id is not one), or a new private chat.
export function resolveOrCreate(uid, todoId, chatId) {
  const todo = ownedPost(uid, todoId, 'todo');
  if (!todo) throw notFound();
  const id = Number(chatId) || 0;
  if (id) {
    const chat = ownedPost(uid, id, 'chat');
    if (!chat || chat.parent_id !== todo.id) throw new ApiError(400, 'bp_bad_chat', 'chat_id is not a chat child of this task.');
    return id;
  }
  const t = now();
  return run(`INSERT INTO posts (user_id, type, parent_id, title, content, status, menu_order, created_at, updated_at)
    VALUES (:uid, 'chat', :parent, :title, '', 'private', 0, :t, :t)`,
  { uid, parent: todo.id, title: `Chat — ${todo.title}`, t }).id;
}

// The todo's chat the scheduler (and the todo pane: w.chats[0]) uses: the first by menu order, 0 = none yet (resolveOrCreate then makes one).
export function findChat(uid, todoId) {
  const r = get("SELECT id FROM posts WHERE user_id = :uid AND parent_id = :t AND type = 'chat' AND status IN ('publish', 'private', 'draft', 'bp_archived') ORDER BY menu_order, id LIMIT 1", { uid, t: todoId });
  return r ? r.id : 0;
}

// bp_chat_get_transcript() / bp_chat_set_transcript(): the displayed history [{role, content, ts}].
export function getTranscript(chatId) {
  const v = getMeta(chatId, KV_TRANSCRIPT, []);
  return Array.isArray(v) ? v : [];
}
// The chat's row is touched too: its updated_at is when the chat was last used (GET todo/<id>/well `used`: a first terminal resumes the latest).
export function setTranscript(chatId, turns) { setMeta(chatId, KV_TRANSCRIPT, turns); run('UPDATE posts SET updated_at = :t WHERE id = :id', { id: chatId, t: Math.floor(Date.now() / 1000) }); }
export const getSession = (chatId) => String(getMeta(chatId, KV_SESSION, '') || '');
// delete_post_meta(_bp_chat_session): next turn starts a fresh, preamble-seeded session.
export const dropSession = (chatId) => { run('DELETE FROM post_kv WHERE post_id = :id AND key = :key', { id: chatId, key: KV_SESSION }); };
export const getSummary = (chatId) => String(getMeta(chatId, KV_SUMMARY, '') || '');

// wp_strip_all_tags(): script/style blocks with their text, then the tags, then trim.
const stripTags = (h) => String(h ?? '').replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '').replace(/<[^>]*>/g, '').trim();

// bp_chat_context_preamble(): the first-turn context block (text kept byte-for-byte with the PHP original).
export function preamble(todoId) {
  const todo = get('SELECT title, content FROM posts WHERE id = :id', { id: todoId }) || { title: '', content: '' };
  const body = stripTags(todo.content);
  const lines = [
    'You are a journaling and task assistant inside a personal dashboard. Keep replies focused and concise.',
    "This is a personal TASK (a note/reminder), NOT a project. To add to or update this task's NOTES, call the todo_note_append tool -- it appends to THIS task's note body automatically (no id needed). Do NOT use project_step_add / project_step_done for that: those add and finish the steps of a PROJECT, which is a different thing. If unsure, the note the user means is the one shown below.",
    "Links + hierarchy: this task can have ONE parent task (todo_set_parent -- exact title or id, 'none' clears), child tasks, and wikilinks/mentions to and from other tasks and journal days (todo_links shows them; todo_find searches task titles; [[Exact Title]] inside todo_note_append text becomes a real link). See CLAUDE.md.",
    "Answer at once: treat every message as a question or request to you, even when it is phrased as a statement, a fragment or a rough voice transcript, and give your best answer right away. Never ask the user to rephrase, restructure or format their message; if something is ambiguous, say in one short clause what you assumed and answer on that basis. If the Title below is not a clear short name for what they asked (a run of keywords, or the whole question), FIRST call todo_set_title with 3 to 7 plain words, without mentioning it, then answer.",
    'We are discussing this task:',
    'Title: ' + (todo.title === '' ? '(untitled)' : todo.title),
  ];
  if (body !== '') lines.push('Body:\n' + body);
  return lines.join('\n');
}

// The stored turns no Claude session and no summary carries, as text for a session-less prompt: an imported chat (session ids are
// not portable), a chat whose session file died, or the turns since the last compact. Minus the question being asked (chat/ask
// already appended it). Newest turns win: CARRY_MAX chars in all, CARRY_TURN per turn. A summary without its turn count (imported
// from WordPress) covers an unknown part, so nothing is added to it.
const CARRY_MAX = 24000, CARRY_TURN = 4000;
export function carried(chatId, message, hasSummary) {
  const n = hasSummary ? getMeta(chatId, KV_SUMMARY_N, null) : 0;
  if (n === null) return '';
  let t = getTranscript(chatId).slice(Math.max(0, parseInt(n, 10) || 0));
  const last = t[t.length - 1];
  if (last && last.role === 'user' && String(last.content ?? '').trim() === String(message).trim()) t = t.slice(0, -1);
  const lines = [];
  let size = 0;
  for (let i = t.length - 1; i >= 0; i--) {
    let c = String(t[i].content ?? '');
    if (c.length > CARRY_TURN) c = c.slice(0, CARRY_TURN) + ' […]';
    const line = (t[i].role === 'assistant' ? 'Assistant: ' : 'You: ') + c;
    if (size + line.length > CARRY_MAX) { lines.unshift('(older turns left out)'); break; }
    lines.unshift(line); size += line.length;
  }
  return lines.join('\n');
}

// bp_chat_prompt(): a resumed session already carries context, so the raw message; a fresh one (first turn, or after a
// compact) gets the todo preamble plus the stored compaction summary, then the stored turns nothing else carries.
export function prompt(todoId, chatId, sessionId, message) {
  if (sessionId) return message;
  let p = preamble(todoId);
  const summary = getSummary(chatId);
  if (summary !== '') p += '\n\nSummary of the earlier conversation (compacted to keep this session fast):\n' + summary;
  const turns = carried(chatId, message, summary !== '');
  if (turns !== '') p += '\n\n' + (summary !== '' ? 'The conversation since that summary' : 'The conversation so far') + ' ("You" = the person you are talking to):\n' + turns;
  return p + '\n\n' + message;
}

// bp_chat_try_lock() / bp_chat_unlock(): one turn per chat. In-process (the daemon lives in this process now), so a
// Set replaces the 200 s transient; every holder releases in a finally.
const locks = new Set();
export function tryLock(chatId) {
  if (locks.has(chatId)) return false;
  locks.add(chatId);
  return true;
}
export const unlock = (chatId) => { locks.delete(chatId); };
export const isLocked = (chatId) => locks.has(chatId); // a turn is in flight (GET minds)

// A turn the SCHEDULER asked (ws.js scheduledTurn, docs/design/schedule.md): the chat tools read this to refuse schedule_add inside it (a scheduled prompt
// must not multiply itself). In-process like the lock; one turn per chat, so a Set of chat ids is the whole state.
const scheduled = new Set();
export const markScheduled = (chatId) => { scheduled.add(chatId); };
export const unmarkScheduled = (chatId) => { scheduled.delete(chatId); };
export const isScheduledTurn = (chatId) => scheduled.has(chatId);
