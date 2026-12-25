// journal.js: the per-user journal day (one per date, title = date). Replaces includes/today.php
// (bp_today, bp_find_journal_by_date, bp_journal_append). The UNIQUE partial index enforces one day per user.
import { get, getUserKv } from './db.js';
import { ApiError, createPost, ownedPost, requirePost, updatePost } from './posts.js';
import { config } from './config.js';
import { wikilinkAnchor, escHtml, CLOSE_LINK_LABEL } from './wikilinks.js';

const pad = (n) => String(n).padStart(2, '0');
// current_time('Y-m-d'): the server's local date.
export function localDate(d = new Date()) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
// The route's date validation: a real calendar day in YYYY-MM-DD.
export function validDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  return d.getFullYear() === +m[1] && d.getMonth() === +m[2] - 1 && d.getDate() === +m[3];
}
// bp_today()'s slug (kept in the API output: slugs were site-unique in WP, hence the -u<uid>).
export const daySlug = (date, uid) => `journal-${date}-u${uid}`;

// bp_find_journal_by_date(): the user's live (non-trashed) day row for a date, or undefined.
export function findDay(uid, date) {
  return get("SELECT * FROM posts WHERE user_id = :uid AND type = 'journal' AND title = :date AND status != 'trash'", { uid, date });
}

// bp_today(): get-or-create the day (a trashed one is revived, as the UNIQUE index would refuse a twin).
// The member's own date: their browser's time zone (kv 'tz', posted by the SPA), else the server's. 2026-12-08: "today"
// at 7pm opened tomorrow, because the server's clock is UTC.
export function memberDate(uid, d = new Date()) {
  const tz = String(getUserKv(uid, 'tz', '') || '');
  if (tz) { try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d); } catch { /* unknown zone: server date */ } }
  return localDate(d);
}
// The member's own time of day, "HH:MM" (their zone as memberDate; else the server's).
export function memberTime(uid, d = new Date()) {
  const tz = String(getUserKv(uid, 'tz', '') || '');
  if (tz) { try { return new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d); } catch { /* unknown zone: server time */ } }
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
export function todayRow(uid, date = memberDate(uid)) {
  const live = findDay(uid, date);
  if (live) return live;
  const dead = get("SELECT * FROM posts WHERE user_id = :uid AND type = 'journal' AND title = :date", { uid, date });
  return dead ? updatePost(uid, dead, { status: 'private' }) : createPost(uid, 'journal', { title: date, status: 'private' });
}

// bp_journal_append(): add a line (newline-terminated) to a journal day of the user's; 400 when it is not theirs.
export function appendLine(uid, id, line) {
  let row;
  try { row = requirePost(uid, id, 'journal'); } catch { throw new ApiError(400, 'bp_not_journal', 'Target is not a journal entry of yours.'); }
  let content = row.content;
  if (content !== '' && !content.endsWith('\n')) content += '\n';
  return updatePost(uid, row, { content: content + line + '\n' });
}

// The journal block a finished task leaves on the member's day: "✓ HH:MM <one or two sentence summary>. link" (2026-11-17) - the word
// "link" is the wikilink to the finished task (its notes and chats), after the last period. No summary (nothing but a title, Claude not
// reachable: chat/summary.js, or a finish of many at once: lib/allTasks.js) = the title stands in for it.
export function closeLine(t, hm, summary = '') { // hm: memberTime(uid), the member's own clock as the day is the member's own
  const href = `${config.baseUrl}/wp-admin/post.php?post=${t.id}&action=edit`; // the SPA's adminPostLink fallback form
  let text = summary || (t.title.trim() === '' ? '(untitled task)' : t.title.trim());
  if (!/[.!?…]$/.test(text)) text += '.';
  return `<p>✓ ${escHtml(hm)} ${escHtml(text)} ${wikilinkAnchor(t.id, 'todo', CLOSE_LINK_LABEL, href)}</p>`;
}
// The Undo of a finish also takes back the line the finish wrote: {journal_id, line} as the finish answered them (`journal_id`,
// `appended`). Only when that exact line, which links this task, is still in that day of the member's: one the member changed (or a day
// that is gone) stays as it is. -> { unlogged, journal_id, journal_content } (the removal is a saved version of the day).
export function unlog(uid, todoId, u) {
  if (!u || typeof u !== 'object') return {};
  const line = String(u.line || ''), day = ownedPost(uid, u.journal_id, 'journal');
  if (!day || day.status === 'trash' || !line.includes(`data-bp-link="${todoId}"`) || !/^<p>✓ /.test(line)) return { unlogged: false };
  const at = day.content.lastIndexOf(line + '\n');
  if (at < 0 || (at > 0 && day.content[at - 1] !== '\n')) return { unlogged: false, journal_id: day.id };
  const fresh = updatePost(uid, day, { content: day.content.slice(0, at) + day.content.slice(at + line.length + 1) });
  return { unlogged: true, journal_id: fresh.id, journal_content: fresh.content };
}
