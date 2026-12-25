// summary.js: the one or two sentence summary of a todo that POST todo/<id>/close logs on the journal day (2026-11-17:
// a concise summary of the information, then the word "link" to the archived todo). One haiku turn: in member-login mode it runs
// in the member's OWN sandbox on their own Claude login (through mam-chatd, like every chat turn); else the local bridge on our key.
// Best effort by design: '' (the caller then logs the title) when there is nothing to summarize, Claude is not connected, the
// sandbox is not reachable or the turn takes longer than MAM_CLOSE_SUMMARY_S (40).
import { randomBytes } from 'node:crypto';
import { memberMode } from '../lib/chatd.js';
import { getMeta } from '../lib/posts.js';
import { claudeSend } from './oneshot.js';
import * as remote from './remote.js';

const NOTES_MAX = 8000, CHAT_MAX = 12000, OUT_MAX = 400;
const timeoutMs = () => (Number(process.env.MAM_CLOSE_SUMMARY_S) > 0 ? Number(process.env.MAM_CLOSE_SUMMARY_S) : 40) * 1000;

// Stored HTML -> plain text (tags out, the few entities the editor writes back in).
export const plain = (html) => String(html ?? '').replace(/<(br|\/p|\/div|\/li|\/h\d)\b[^>]*>/gi, '\n').replace(/<[^>]*>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, '&')
  .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
// A long text keeps its head and its tail (the outcome is usually at the end).
const clip = (s, max) => (s.length <= max ? s : `${s.slice(0, Math.floor(max * 0.4))}\n[...]\n${s.slice(-Math.floor(max * 0.6))}`);

// The prompt, or '' when the todo holds nothing beyond its title.
export function summaryPrompt(t, chats) {
  const notes = plain(t.content);
  const talk = chats.flatMap((c) => { const tr = getMeta(c.id, '_bp_chat_transcript', []); return Array.isArray(tr) ? tr : []; })
    .map((m) => `${m.role === 'assistant' ? 'Assistant' : 'Me'}: ${String(m.content ?? '').trim()}`).filter((l) => l.length > 12).join('\n');
  if (!notes && !talk) return '';
  let p = 'This task is being archived to the journal. Write its journal log line: ONE or at most TWO short sentences (40 words at most) that state the '
    + 'SUBSTANCE of it - the answer, findings, decisions and key facts found in the chat and the notes below. It is archived, not discarded: '
    + 'take the question as answered and the matter as settled, and report what the answer was. Never comment on the task itself, its status, '
    + 'whether anything was done or completed, or what is missing; no excuses, no caveats, no meta remarks. If the material is thin, state '
    + 'what it does say. Plain text only: no markdown, no quotes, no list, no preamble, no link, no questions. Do not use any tool. Output ONLY the summary.\n\n'
    + `Task title: ${t.title || '(untitled)'}\n`;
  if (notes) p += `\nNotes:\n${clip(notes, NOTES_MAX)}\n`;
  if (talk) p += `\nChat about it:\n${clip(talk, CHAT_MAX)}\n`;
  return p;
}

// The model's reply -> one clean line ending in a period ('' when unusable).
export function tidy(reply) {
  let s = String(reply ?? '').replace(/[*_`#>]+/g, '').replace(/\s+/g, ' ').trim().replace(/^["'“]+|["'”]+$/g, '').trim();
  if (!s) return '';
  if (s.length > OUT_MAX) { const cut = s.slice(0, OUT_MAX); const dot = cut.lastIndexOf('. '); s = dot > 80 ? cut.slice(0, dot + 1) : `${cut.trimEnd()}…`; }
  return /[.!?…]$/.test(s) ? s : `${s}.`;
}

// One turn through the member's chatd on a throwaway chat id (12 digits, above any real post id), no session, no usable tool token.
async function remoteOnce(uid, t, prompt, signal) {
  const e = { uid, chatId: Number(`9${String(t.id).padStart(11, '0')}`), todoId: '', model: 'haiku', session: '', token: randomBytes(16).toString('hex') };
  let result = null;
  try {
    await remote.prepare(uid);
    if (signal.aborted) return '';
    await remote.stream(e, prompt, signal, (line) => {
      let m; try { m = JSON.parse(line); } catch { return; }
      if (m && m.type === 'result') result = m;
    });
  } finally { remote.stop(uid, e.chatId); } // the process is of no further use
  return result && !result.is_error ? String(result.result ?? '') : '';
}

// -> the summary line, or '' (never throws).
export async function summarizeTodo(uid, t, chats) {
  const prompt = summaryPrompt(t, chats);
  if (!prompt) return '';
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs());
  try {
    const run = memberMode() ? remoteOnce(uid, t, prompt, ctl.signal) : claudeSend(uid, prompt, '', 'haiku').then((r) => r.reply);
    const gaveUp = new Promise((ok) => ctl.signal.addEventListener('abort', () => ok(''), { once: true }));
    return tidy(await Promise.race([run, gaveUp]));
  } catch { return ''; } finally { clearTimeout(timer); }
}
