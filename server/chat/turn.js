// turn.js: the never-lose-a-question durability model as internal calls (the old secret-gated chat/begin, chat/ask and
// chat/persist routes of includes/rest.php, plus bp_chat_usage_record and the monthly cap).
import { getUserKv, setUserKv } from '../lib/db.js';
import { ApiError, bumpRev, mysqlNow, ownedPost, setMeta } from '../lib/posts.js';
import { localDate } from '../lib/journal.js';
import * as store from './store.js';

export const CAP_TEXT = 'Monthly chat budget reached — resets next month.';
export const KV_USAGE = '_bp_chat_usage';
const USAGE_FIELDS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];

function ownedChat(uid, chatId) {
  const chat = ownedPost(uid, chatId, 'chat');
  if (!chat) throw new ApiError(400, 'bp_bad_chat', 'no such chat');
  return chat;
}

// chat/begin: resolve/create the chat; {chat_id, session_id, preamble}. The preamble only rides a session-less (cold or
// fresh) chat. fresh:true drops a DEAD stored session id first (the CLI deleted the file while the chat sat idle).
export function begin(uid, todoId, chatId, { fresh = false } = {}) {
  const id = store.resolveOrCreate(uid, todoId, chatId);
  if (fresh) store.dropSession(id);
  const session = store.getSession(id);
  return { chat_id: id, session_id: session, preamble: session === '' ? store.preamble(todoId) : '' };
}

// chat/ask: record the question as a trailing user turn BEFORE the run. {run:true,pending:true} = the same question is
// already trailing (no duplicate); {run:false,answer} = resume of a question that finished meanwhile; else append.
export function ask(uid, chatId, message, { resume = false, scheduled = '' } = {}) {
  ownedChat(uid, chatId);
  message = String(message ?? '');
  if (message.trim() === '') return { run: false };
  const t = store.getTranscript(chatId);
  const n = t.length;
  const last = n ? t[n - 1] : null;
  if (last && last.role === 'user' && String(last.content) === message) return { run: true, pending: true };
  if (resume && last && last.role === 'assistant' && n >= 2 && t[n - 2].role === 'user' && String(t[n - 2].content) === message) {
    return { run: false, answer: String(last.content) };
  }
  t.push({ role: 'user', content: message, ts: mysqlNow(), ...(scheduled ? { scheduled: String(scheduled) } : {}) }); // `scheduled` = the job's name: the SPA labels the turn
  store.setTranscript(chatId, t);
  bumpRev(uid); // other tabs showing this chat catch up (cross-tab sync)
  return { run: true };
}

// A scheduled turn that FAILED must not leave its question trailing: the todo pane re-asks a trailing question when it opens (never-lose-a-question),
// which would run the prompt again as if the member had typed it. The job's own result carries the failure; the next tick asks afresh.
export function unask(chatId, message) {
  const t = store.getTranscript(chatId);
  const last = t.length ? t[t.length - 1] : null;
  if (!last || last.role !== 'user' || !last.scheduled || String(last.content) !== String(message)) return false;
  store.setTranscript(chatId, t.slice(0, -1));
  return true;
}

// chat/persist: append the assistant turn + adopt the session id. Self-heals a missing trailing question (`message`).
// An is_error result bills (usage) but never adopts a session id nor writes any answer: the question stays trailing.
export function persist(uid, chatId, { answer = '', session_id = '', is_error = false, usage = null, message = '' } = {}) {
  ownedChat(uid, chatId);
  if (usage) recordUsage(uid, usage);
  if (is_error) return { ok: true, persisted: false };
  const session = String(session_id ?? '').trim();
  if (session !== '') setMeta(chatId, store.KV_SESSION, session);
  const t = store.getTranscript(chatId);
  const last = t.length ? t[t.length - 1] : null;
  message = String(message ?? '');
  if (message !== '' && !(last && last.role === 'user' && String(last.content) === message)) t.push({ role: 'user', content: message, ts: mysqlNow() });
  t.push({ role: 'assistant', content: String(answer ?? ''), ts: mysqlNow() });
  store.setTranscript(chatId, t);
  bumpRev(uid); // other tabs showing this chat catch up (cross-tab sync)
  return { ok: true, persisted: true };
}

const n0 = (v) => (Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : 0);

// bp_chat_usage_record(): user_kv _bp_chat_usage {lifetime, months:{YYYY-MM}, last_ts}. Accepts claude's result object
// ({usage, total_cost_usd}) or a flat usage object; missing fields count 0.
export function recordUsage(uid, data) {
  if (!(uid > 0) || !data || typeof data !== 'object') return null;
  const u = data.usage && typeof data.usage === 'object' ? data.usage : data;
  const cost = Number(data.total_cost_usd ?? u.total_cost_usd ?? 0);
  const turn = { turns: 1, ...Object.fromEntries(USAGE_FIELDS.map((k) => [k, n0(u[k])])), cost_usd: Number.isFinite(cost) ? cost : 0 };
  const rec = getUserKv(uid, KV_USAGE, null);
  const cur = rec && typeof rec === 'object' && !Array.isArray(rec) ? rec : {};
  cur.lifetime = cur.lifetime || {};
  cur.months = cur.months || {};
  const month = localDate().slice(0, 7);
  cur.months[month] = cur.months[month] || {};
  for (const slot of [cur.lifetime, cur.months[month]]) for (const [k, v] of Object.entries(turn)) slot[k] = (slot[k] || 0) + v;
  cur.last_ts = mysqlNow();
  const keys = Object.keys(cur.months).sort();
  for (const k of keys.slice(0, Math.max(0, keys.length - 13))) delete cur.months[k]; // ~a year of buckets
  setUserKv(uid, KV_USAGE, cur);
  return cur;
}

// MAM_CHAT_MONTHLY_USD (default 5; 0 = unlimited): has the member spent the month's budget?
export function monthlyCap() {
  const raw = process.env.MAM_CHAT_MONTHLY_USD;
  const v = raw === undefined || raw === '' ? 5 : Number(raw);
  return Number.isFinite(v) ? v : 5;
}
export function capExceeded(uid) {
  const cap = monthlyCap();
  if (cap <= 0) return false;
  const rec = getUserKv(uid, KV_USAGE, null);
  return Number(rec?.months?.[localDate().slice(0, 7)]?.cost_usd || 0) >= cap;
}
