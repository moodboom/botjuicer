// posts.js: post CRUD over posts/post_kv/revisions, tenancy (ownedPost), the status axis, parent checks, revisions
// and the WP-shaped serializer. Replaces includes/cpt.php (bp_owned_post, bp_scope_query_to_owner, meta) and the
// WP_REST_Posts_Controller the facade in rest.php delegated to.
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { get, all, run, tx, getUserKv } from './db.js';
import { config } from './config.js';
import { escHtml, reindexLinks, renderContent, rewriteLabels } from './wikilinks.js';
import { assertTodoCap } from './caps.js';
import { next as nextRun } from './cron.js';

export const STATUSES = ['publish', 'private', 'draft', 'bp_archived', 'trash'];
export const TYPES = ['todo', 'journal'];
const now = () => Math.floor(Date.now() / 1000);

// An app-level failure the client reads: the index.js error handler turns it into {code, message, data:{status}}.
export class ApiError extends Error {
  constructor(status, code, message) { super(message); this.statusCode = status; this.code = code; }
}
export const notFound = () => new ApiError(404, 'bp_not_found', 'Not found.');

// bp_owned_post(): the row only if it is the user's own of that type (any of todo|journal|chat when null), else null.
export function ownedPost(uid, id, type = null) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) return null;
  const row = get('SELECT * FROM posts WHERE id = :id AND user_id = :uid', { id: n, uid });
  return row && (type ? row.type === type : true) ? row : null;
}
// bp_owner_check() as an exception: ownedPost or a 404.
export function requirePost(uid, id, type = null) {
  const row = ownedPost(uid, id, type);
  if (!row) throw notFound();
  return row;
}

// get_post_meta()/update_post_meta() over post_kv (JSON values).
export function getMeta(id, key, dflt = null) {
  const r = get('SELECT value FROM post_kv WHERE post_id = :id AND key = :key', { id, key });
  if (!r) return dflt;
  try { return JSON.parse(r.value); } catch { return dflt; }
}
export function setMeta(id, key, value) {
  run(`INSERT INTO post_kv (post_id, key, value) VALUES (:id, :key, :value)
       ON CONFLICT (post_id, key) DO UPDATE SET value = excluded.value`, { id, key, value: JSON.stringify(value) });
}

// A body that holds no text and nothing to see (the empty paragraph an editor leaves behind when it was clicked and left, or its text was
// deleted) is stored as '': such a task has no notes, and nothing lists it as having some.
export const hasBody = (html) => { const s = String(html ?? ''); return /<(img|video|audio|iframe|hr|table|input|svg)\b/i.test(s) || s.replace(/<[^>]*>/g, '').replace(/&nbsp;|&#160;|[\s\u200b\ufeff]/g, '') !== ''; };
const bodyOf = (v) => { const s = str(v); return hasBody(s) ? s : ''; };

// ---- change revisions -----------------------------------------------------

// content_rev: the base a guarded save names (POST todo/<id>/note, journal/<id>, journal/day/<ymd>): a write whose base is no longer
// the stored body is refused with 409 instead of replacing what another tab, device or the chat wrote.
export const contentRev = (s) => createHash('md5').update(String(s ?? '')).digest('hex');
// The 409 body of a refused guarded save: the current state, for the client to adopt.
export const staleBody = (row, message) => ({ conflict: true, message, id: row.id, content: row.content, content_rev: contentRev(row.content), title: row.title });
// A stale base? (No base = an unguarded write: older clients, the chat tools.)
export const isStale = (row, base) => base !== undefined && base !== null && String(base) !== '' && String(base) !== contentRev(row.content);

// The member's change revision (GET recents `rev`): moves on every todo / journal write, whoever made it (a tab, another device, the
// chat tools), so every open tab knows to reload what it shows. In memory: one process serves everyone, and a restart changes the
// prefix, which makes every tab resync once.
const REV_BOOT = Date.now().toString(36);
const revs = new Map();
export function bumpRev(uid) { revs.set(uid, (revs.get(uid) || 0) + 1); }
export const userRev = (uid) => `${REV_BOOT}.${revs.get(uid) || 0}`;

// ---- serializer ----------------------------------------------------------

const pad = (n) => String(n).padStart(2, '0');
// WP's local `YYYY-MM-DDTHH:MM:SS` (server time zone).
export function wpDate(epoch) {
  const d = new Date(epoch * 1000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
const wpDateGmt = (epoch) => new Date(epoch * 1000).toISOString().slice(0, 19);
// current_time('mysql'): `YYYY-MM-DD HH:MM:SS` server local.
export const mysqlNow = () => wpDate(now()).replace('T', ' ');

// The meta object of a todo (_todo_done int, _todo_done_date string); journals have none.
function metaOf(row) {
  if (row.type !== 'todo') return {};
  return { _todo_done: Number(getMeta(row.id, '_todo_done', 0)) ? 1 : 0, _todo_done_date: String(getMeta(row.id, '_todo_done_date', '')) };
}

// WP_REST_Posts_Controller::prepare_item_for_response(): the JSON subset app.js reads (context=edit shape).
export function toWpPost(row, { rendered = true } = {}) {
  return {
    id: row.id,
    date: wpDate(row.created_at), date_gmt: wpDateGmt(row.created_at),
    modified: wpDate(row.updated_at), modified_gmt: wpDateGmt(row.updated_at),
    slug: row.type === 'journal' ? `journal-${row.title}-u${row.user_id}` : `${row.type}-${row.id}`,
    status: row.status, type: row.type,
    link: `${config.baseUrl}/?${row.type}=${row.id}`,
    title: { raw: row.title, rendered: escHtml(row.title) },
    content: { raw: row.content, rendered: rendered ? renderContent(row.content) : '', protected: false },
    author: row.user_id,
    parent: row.parent_id || 0,
    menu_order: row.menu_order,
    meta: metaOf(row),
    content_rev: contentRev(row.content),
  };
}

// ---- hierarchy guard -----------------------------------------------------

// bp_todo_parent_check(): 0 clears; the parent must be the user's todo (404 else) and must not sit under the child (409).
export function checkParent(uid, childId, parentId) {
  const pid = parseInt(parentId, 10) || 0;
  if (pid <= 0) return null;
  if (!ownedPost(uid, pid, 'todo')) throw notFound();
  const seen = new Set();
  for (let cur = pid; cur && !seen.has(cur);) {
    if (childId && cur === childId) throw new ApiError(409, 'bp_parent_cycle', "That task is inside this one's own subtree.");
    seen.add(cur);
    cur = get('SELECT parent_id FROM posts WHERE id = :id', { id: cur })?.parent_id || 0;
  }
  return pid;
}

// ---- revisions -----------------------------------------------------------

// Saved versions (table `revisions`): every write that changes a todo's or a journal day's body or title stores the new state, skipping an
// unchanged repeat, with who made it (`made_by`). The page reads them back (lib/versions.js: the History panel, and Ctrl+Z past what the
// page holds in memory). Thinning, applied at each write, makes them reach back in time instead of covering only the last minutes of
// autosaves. The rule:
//   - the newest FLOOR versions always stay (whatever their age);
//   - past those, by age: every version of the last 10 minutes, the newest one per minute up to an hour, per 10 minutes up to a day,
//     per hour up to a week, per day (the member's own day) up to 90 days; older than 90 days goes;
//   - at most CAP per post. Each tier has a QUOTA (they add up to CAP - FLOOR), so a long writing hour can never push the old tiers out:
//     a tier with more than its room is thinned INSIDE itself (its buckets made wider until it fits), and room a tier does
//     not use goes to the others, the OLDEST tier first. So the cut always falls on the densest recent tiers, and the tiers older than an
//     hour keep at least their quotas (180 of the 300) whenever they have that many versions.
export const VERSIONS = { floor: 20, cap: 300, merge: 10 }; // merge: seconds (snapshot)
const DAY = 86400;
// [age under, one per this many seconds (0 = every version, 'day' = per member day), quota]
const TIERS = [[600, 0, 30], [3600, 60, 50], [DAY, 600, 60], [7 * DAY, 3600, 60], [90 * DAY, 'day', 80]];
const utcDay = (s) => Math.floor(s / DAY);
// rows [{id, created_at}] -> the Set of ids to keep at time t (pure, for the tests). dayOf(seconds) -> the member's day of that moment.
export function thinKeep(rows, t, dayOf = utcDay) {
  const sorted = rows.slice().sort((a, b) => b.created_at - a.created_at || b.id - a.id);
  const keyOf = (step, r) => (step === 'day' ? 'd' + dayOf(r.created_at) : step ? Math.floor(r.created_at / step) : 'i' + r.id);
  const floor = sorted.slice(0, VERSIONS.floor), seen = TIERS.map(() => new Set()), cands = TIERS.map(() => []);
  sorted.forEach((r, i) => {
    const k = TIERS.findIndex(([lim]) => t - r.created_at < lim);
    if (k < 0) return; // older than 90 days (a floor row stays all the same)
    const key = keyOf(TIERS[k][1], r);
    if (seen[k].has(key)) return;
    seen[k].add(key); // a floor row takes its bucket too: the next one in the same bucket is not needed
    if (i >= VERSIONS.floor) cands[k].push(r);
  });
  // room per tier: its quota (or what it has, when less), then what is left over goes to the tiers that want more, oldest first
  const alloc = cands.map((c, k) => Math.min(c.length, TIERS[k][2]));
  let spare = VERSIONS.cap - floor.length - alloc.reduce((a, b) => a + b, 0);
  for (let k = TIERS.length - 1; k >= 0 && spare > 0; k--) { const more = Math.min(spare, cands[k].length - alloc[k]); alloc[k] += more; spare -= more; }
  const keep = new Set(floor.map((r) => r.id));
  cands.forEach((c, k) => {
    let pick = c;
    // over its room: buckets a tenth wider each round until it fits (aligned to the clock, so mostly the same versions stay from write to
    // write), then the room left is filled with the newest of the others in the tier
    const base = TIERS[k][1] === 'day' ? DAY : TIERS[k][1] || 1;
    for (let w = base === 1 ? 1 : Math.ceil(base * 1.1); pick.length > alloc[k]; w = Math.ceil(w * 1.1)) {
      const b = new Set(); pick = c.filter((r) => { const key = Math.floor(r.created_at / w); if (b.has(key)) return false; b.add(key); return true; });
    }
    if (pick.length < alloc[k]) { const inPick = new Set(pick); pick = pick.concat(c.filter((r) => !inPick.has(r)).slice(0, alloc[k] - pick.length)); }
    pick.forEach((r) => keep.add(r.id));
  });
  return keep;
}
// The member's day of a moment (seconds), in their time zone (user_kv `tz`, as journal.js memberDate reads it; none = the server's).
const dayFmts = new Map();
function memberDayOf(uid) {
  const tz = String(getUserKv(uid, 'tz', '') || '');
  let f = dayFmts.get(tz);
  if (!f) {
    try { f = new Intl.DateTimeFormat('en-CA', { ...(tz ? { timeZone: tz } : {}), year: 'numeric', month: '2-digit', day: '2-digit' }); } catch { f = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }); }
    dayFmts.set(tz, f);
  }
  return (s) => f.format(s * 1000);
}
// Who is writing: 'you' (the page, the default) or 'session' (asWriter around the workspace bearer routes and the chat tools).
const writer = new AsyncLocalStorage();
export const asWriter = (by, fn) => writer.run(by, fn);
// Store the state of a post as a version (skipping an unchanged repeat), then thin. Exported for the restore (lib/versions.js), which
// makes sure the state it replaces is a version first.
// A save within VERSIONS.merge seconds of the newest version (counted from when that version was first written), by the same writer,
// replaces that version's text instead of adding one: a burst of autosaves is one version. Never into a version a restore marked.
export function snapshot(postId, content, title) {
  const last = get('SELECT id, content, title, made_by, created_at, mark FROM revisions WHERE post_id = :id ORDER BY id DESC LIMIT 1', { id: postId });
  // a NULL title (a version from before titles were kept) is "not known", never "the same": a rename after it is a version of its own
  if (last && last.content === content && last.title === title) return;
  const t = now(), by = writer.getStore() || 'you';
  if (last && !last.mark && last.made_by === by && t - last.created_at < VERSIONS.merge) {
    run('UPDATE revisions SET content = :content, title = :title WHERE id = :id', { id: last.id, content, title });
    return;
  }
  run('INSERT INTO revisions (post_id, content, title, made_by, created_at) VALUES (:id, :content, :title, :by, :t)', { id: postId, content, title, by, t });
  const rows = all('SELECT id, created_at FROM revisions WHERE post_id = :id', { id: postId });
  if (rows.length <= VERSIONS.floor) return;
  const uid = get('SELECT user_id FROM posts WHERE id = :id', { id: postId })?.user_id;
  const keep = thinKeep(rows, t, uid ? memberDayOf(uid) : undefined), drop = rows.filter((r) => !keep.has(r.id)).map((r) => r.id);
  for (let i = 0; i < drop.length; i += 500) {
    const params = {};
    run(`DELETE FROM revisions WHERE id IN (${ph(drop.slice(i, i + 500), 'd', params)})`, params);
  }
}
const versioned = (type) => type === 'todo' || type === 'journal';

// ---- writes --------------------------------------------------------------

const str = (v) => (v && typeof v === 'object' ? String(v.raw ?? '') : String(v ?? ''));
const has = (o, k) => o[k] !== undefined && o[k] !== null;

// rest_validate_request_arg for `status`.
function checkStatus(s) {
  if (!STATUSES.includes(s)) throw new ApiError(400, 'rest_invalid_param', 'Invalid parameter(s): status');
  return s;
}
// A UNIQUE(user,title) journal collision as a typed 422 (never a 5xx).
function wrapDb(fn) {
  try { return fn(); } catch (e) {
    if (/UNIQUE constraint/.test(String(e.message))) throw new ApiError(422, 'bp_duplicate_day', 'A journal entry for that date already exists.');
    throw e;
  }
}

// WP create_item: a new post for the user (status defaults to draft like core), revision + link index included.
export function createPost(uid, type, f = {}) {
  const status = has(f, 'status') ? checkStatus(String(f.status)) : 'draft';
  const parent = type === 'todo' && has(f, 'parent') ? checkParent(uid, 0, f.parent) : null;
  const content = bodyOf(f.content);
  if (type === 'todo' && !parent && status !== 'trash' && status !== 'bp_archived') assertTodoCap(uid); // the tier's maxTodos (lib/caps.js): top-level tasks only, a child task is free
  return wrapDb(() => tx(() => {
    const t = now();
    const { id } = run(`INSERT INTO posts (user_id, type, parent_id, title, content, status, menu_order, created_at, updated_at)
      VALUES (:uid, :type, :parent, :title, :content, :status, :mo, :t, :t)`,
    { uid, type, parent, title: str(f.title), content, status, mo: parseInt(f.menu_order, 10) || 0, t });
    if (versioned(type) && (content || (type === 'todo' && str(f.title)))) snapshot(id, content, str(f.title));
    reindexLinks(id, content);
    bumpRev(uid);
    return get('SELECT * FROM posts WHERE id = :id', { id });
  }));
}

// The column changes an update request asks for, validated (parent only applies to todos).
function planChanges(uid, row, f) {
  const set = {};
  if (has(f, 'title')) set.title = str(f.title);
  if (has(f, 'content')) set.content = bodyOf(f.content);
  if (has(f, 'status')) set.status = checkStatus(String(f.status));
  if (has(f, 'menu_order')) set.menu_order = parseInt(f.menu_order, 10) || 0;
  if (has(f, 'parent') && row.type === 'todo') set.parent_id = checkParent(uid, row.id, f.parent);
  return set;
}

// wp_update_post()/update_item: apply changes; revision + reindex on a content change; rename-in-place label sync.
// A rename of a task may rename folders (lib/folderMove.js registers the guard): the paths that can ask the member pass RENAME_OK in `f`
// and move the folders themselves; every other rename meets the guard, which refuses one that would move folders (409 bp_move_files) and
// may answer a follow-up to run in the same transaction (a directory task's name).
export const RENAME_OK = Symbol('renameOk');
let titleGuard = null;
export const setTitleGuard = (fn) => { titleGuard = fn; };
export const guardTitle = (uid, row, title) => (titleGuard && row.type === 'todo' ? titleGuard(uid, row, title) : null); // lib/registry.js (a typed project name)
// A new parent may move folders too (the tree gives every folder its path): the parent guard (lib/folderMove.js) refuses a parent change
// that would move folders, on every path through here (none of them can ask); the moves that ask place the row themselves (taskTree.js placeTask).
let parentGuard = null;
export const setParentGuard = (fn) => { parentGuard = fn; };

export function updatePost(uid, row, f = {}) {
  const set = planChanges(uid, row, f);
  const cols = Object.keys(set).filter((k) => set[k] !== row[k]);
  if (!cols.length) return row;
  if (row.type === 'todo' && cols.includes('parent_id') && (set.parent_id || 0) !== (row.parent_id || 0) && parentGuard) parentGuard(uid, row, set.parent_id || 0);
  const after = row.type === 'todo' && cols.includes('title') && titleGuard && !f[RENAME_OK] ? titleGuard(uid, row, set.title) : null;
  return wrapDb(() => tx(() => {
    if (after) after();
    run(`UPDATE posts SET ${cols.map((c) => `${c} = :${c}`).join(', ')}, updated_at = :t WHERE id = :id`,
      { ...Object.fromEntries(cols.map((c) => [c, set[c]])), t: now(), id: row.id });
    if (versioned(row.type) && (cols.includes('content') || cols.includes('title'))) snapshot(row.id, cols.includes('content') ? set.content : row.content, cols.includes('title') ? set.title : row.title);
    if (cols.includes('content')) reindexLinks(row.id, set.content);
    if (cols.includes('title') && set.title.trim()) {
      for (const r of rewriteLabels(uid, row.id, set.title, row.title)) updatePost(uid, get('SELECT * FROM posts WHERE id = :id', { id: r.id }), { content: r.content });
    }
    if (row.type === 'todo' && cols.includes('status')) {
      closeTodoJobs(row.id, set.status);
      if (set.status === 'trash') trashSubtree(uid, row);
      else if (row.status === 'trash') restoreSubtree(uid, row);
    }
    bumpRev(uid);
    return get('SELECT * FROM posts WHERE id = :id', { id: row.id });
  }));
}

// A task goes to the trash with everything under it (every path: the Delete key, bulk delete, Delete task, the step x; reviewed
// 2026-12-21: children left open under a trashed parent vanished from All tasks but stayed on the calendar). Each one trashed along carries
// TRASHED_WITH_KEY = the id of the task the delete was for and TRASHED_WAS_KEY = its status before; restoring that task brings back exactly
// those (one already in the trash before stays there). A task with a folder anywhere in the subtree refuses the whole delete (a folder is
// removed with its project, never hidden in the trash). Called inside updatePost's transaction.
export const TRASHED_WITH_KEY = '_trashed_with', TRASHED_WAS_KEY = '_trashed_was';
function trashSubtree(uid, row) {
  const sub = all(`WITH RECURSIVE t(id) AS (SELECT id FROM posts WHERE parent_id = :id AND user_id = :uid AND type = 'todo' AND status != 'trash'
      UNION ALL SELECT p.id FROM posts p JOIN t ON p.parent_id = t.id WHERE p.user_id = :uid AND p.type = 'todo' AND p.status != 'trash')
    SELECT p.id, p.status FROM t JOIN posts p ON p.id = t.id`, { uid, id: row.id });
  const ids = [row.id, ...sub.map((r) => Number(r.id))];
  const f = get(`SELECT p.id, p.title FROM task_dir d JOIN posts p ON p.id = d.todo WHERE d.todo IN (${ids.join(',')}) ORDER BY p.id = :id DESC, p.id LIMIT 1`, { id: row.id });
  if (f) throw new ApiError(409, 'bp_task_has_folder', f.id === row.id ? `"${row.title}" holds files: remove them first.` : `"${f.title}", under "${row.title}", holds files: remove them first.`);
  run('DELETE FROM post_kv WHERE post_id = :id AND key IN (:a, :b)', { id: row.id, a: TRASHED_WITH_KEY, b: TRASHED_WAS_KEY }); // the task itself was asked for
  const t = now();
  for (const r of sub) {
    run("UPDATE posts SET status = 'trash', updated_at = :t WHERE id = :id", { id: r.id, t });
    closeTodoJobs(r.id, 'trash');
    setMeta(r.id, TRASHED_WITH_KEY, row.id);
    setMeta(r.id, TRASHED_WAS_KEY, r.status);
  }
}
function restoreSubtree(uid, row) {
  run('DELETE FROM post_kv WHERE post_id = :id AND key IN (:a, :b)', { id: row.id, a: TRASHED_WITH_KEY, b: TRASHED_WAS_KEY });
  const t = now();
  for (const r of all(`SELECT p.id, p.status, w.value AS was FROM posts p JOIN post_kv k ON k.post_id = p.id AND k.key = :a AND k.value = :g
      LEFT JOIN post_kv w ON w.post_id = p.id AND w.key = :b WHERE p.user_id = :uid AND p.type = 'todo'`, { uid, a: TRASHED_WITH_KEY, b: TRASHED_WAS_KEY, g: JSON.stringify(row.id) })) {
    let was = 'publish';
    try { const v = JSON.parse(r.was); if (STATUSES.includes(v) && v !== 'trash') was = v; } catch { /* publish */ }
    if (r.status === 'trash') { run('UPDATE posts SET status = :s, updated_at = :t WHERE id = :id', { s: was, id: r.id, t }); closeTodoJobs(r.id, was); } // its jobs as the status says (trashed along: turned off then)
    run('DELETE FROM post_kv WHERE post_id = :id AND key IN (:a, :b)', { id: r.id, a: TRASHED_WITH_KEY, b: TRASHED_WAS_KEY });
  }
}

// A todo that leaves the open list takes its scheduled jobs with it (docs/design/schedule.md; the ONE place, so done (= archived by close), archived and
// trashed all pass here): archived or trashed -> its jobs that were on are turned off and marked with why (closed_by), so that the task's
// way back (unarchive, the Undo of a delete or an archive) turns on exactly those again, never a job the member turned off. A job of a
// trashed task is deleted only when the task is deleted for good (the forced delete: the jobs.todo foreign key, ON DELETE CASCADE).
//   -> 'bp_archived': on -> off 'archive'; off 'trash' -> off 'archive' (back from the trash, still closed)
//   -> 'trash':       on -> off 'trash' (one already off 'archive' keeps that)
//   -> any open status: every job off 'archive' or 'trash' -> on, its next run from now (no catch-up)
function closeTodoJobs(todoId, status) {
  const t = now();
  if (status === 'bp_archived') {
    run("UPDATE jobs SET enabled = 0, closed_by = 'archive', last_note = 'the task is closed', updated_at = :t WHERE todo = :id AND (enabled = 1 OR closed_by = 'trash')", { id: todoId, t });
  } else if (status === 'trash') {
    run("UPDATE jobs SET enabled = 0, closed_by = 'trash', last_note = 'the task is in the trash', updated_at = :t WHERE todo = :id AND enabled = 1", { id: todoId, t });
  } else {
    for (const j of all("SELECT id, cron, tz FROM jobs WHERE todo = :id AND closed_by IN ('archive', 'trash')", { id: todoId })) {
      let at = null;
      try { at = nextRun(j.cron, j.tz, Date.now()); } catch { at = null; }
      // no further run (or a schedule that no longer parses): it stays off, with the reason, as the scheduler leaves such a job
      if (at === null) run("UPDATE jobs SET closed_by = NULL, last_note = 'the schedule has no further run', updated_at = :t WHERE id = :id", { id: j.id, t });
      else run("UPDATE jobs SET enabled = 1, closed_by = NULL, next_at = :n, fail_streak = 0, last_note = '', updated_at = :t WHERE id = :id", { id: j.id, n: Math.floor(at / 1000), t });
    }
  }
}

// WP delete_item: trash (status) unless force, which removes the row and everything hanging off it.
export function deletePost(uid, row, force) {
  if (force) {
    // a task with a folder is a project: deleting the row would drop the project unseen (its scheduled jobs too); it is removed as a project
    if (get('SELECT 1 AS x FROM task_dir WHERE todo = :id', { id: row.id })) throw new ApiError(409, 'bp_task_has_folder', 'This task has files. Remove it under Manage projects first.');
    // the rows under it would go to the top level (ON DELETE SET NULL): a folder among them would no longer be where the tree puts it
    const f = get(`WITH RECURSIVE t(id) AS (SELECT id FROM posts WHERE parent_id = :id UNION ALL SELECT p.id FROM posts p JOIN t ON p.parent_id = t.id)
      SELECT p.title FROM t JOIN task_dir d ON d.todo = t.id JOIN posts p ON p.id = t.id LIMIT 1`, { id: row.id });
    if (f) throw new ApiError(409, 'bp_task_has_folder', `"${f.title}", under this task, holds files: remove them first.`);
    run('DELETE FROM posts WHERE id = :id', { id: row.id }); bumpRev(uid); return null;
  }
  if (row.status === 'trash') throw new ApiError(410, 'rest_already_trashed', 'The post has already been trashed.');
  return updatePost(uid, row, { status: 'trash' });
}

// ---- reads ---------------------------------------------------------------

// A request value that may be a CSV or a repeated param, as a string array.
const csv = (v) => [].concat(v ?? []).join(',').split(',').map((s) => s.trim()).filter(Boolean);
const ints = (v) => csv(v).map((s) => parseInt(s, 10)).filter((n) => Number.isInteger(n));
// Bind a list as :prefix0, :prefix1 ... and return the placeholder list.
function ph(list, prefix, params) {
  return list.map((v, i) => { params[prefix + i] = v; return ':' + prefix + i; }).join(', ');
}
const ORDERBY = { date: 'created_at', id: 'id', modified: 'updated_at', menu_order: 'menu_order', title: 'title COLLATE NOCASE', slug: 'id', relevance: 'created_at', include: 'id' };

// WP status param: default publish; `any` = every status except trash and the excluded-from-search bp_archived.
function statusList(q) {
  const list = csv(q.status);
  if (!list.length) return ['publish'];
  if (list.includes('any')) return ['publish', 'private', 'draft'];
  return list.map(checkStatus);
}

// WHERE fragments for parent/include/exclude/search (all AND-ed, search terms AND-ed like core).
function filters(q, params) {
  const w = [];
  if (q.parent !== undefined) {
    const ps = ints(q.parent);
    w.push(`(${ps.includes(0) ? 'parent_id IS NULL OR ' : ''}parent_id IN (${ph(ps, 'par', params) || 'NULL'}))`);
  }
  // folder=0: without the tasks that have a folder (the former projects) and everything under them (their steps). The old task lists
  // ask for this, the project list shows those (part 1); the new screens of part 3 drop it.
  if (String(q.folder ?? '') === '0') w.push('id NOT IN (WITH RECURSIVE f(id) AS (SELECT todo FROM task_dir UNION SELECT c.id FROM posts c JOIN f ON c.parent_id = f.id) SELECT id FROM f)');
  // closed_steps=0: without archived child tasks (the finished history of a task's steps): the quick switcher's text search asks for it
  if (String(q.closed_steps ?? '') === '0') w.push("NOT (parent_id IS NOT NULL AND status = 'bp_archived')");
  if (q.include !== undefined) w.push(`id IN (${ph(ints(q.include), 'inc', params) || 'NULL'})`);
  if (q.exclude !== undefined && ints(q.exclude).length) w.push(`id NOT IN (${ph(ints(q.exclude), 'exc', params)})`); // empty exclude = exclude nothing (WP)
  String(q.search ?? '').split(/\s+/).filter(Boolean).forEach((t, i) => {
    params['q' + i] = '%' + t.replace(/[\\%_]/g, '\\$&') + '%';
    w.push(`(title LIKE :q${i} ESCAPE '\\' OR content LIKE :q${i} ESCAPE '\\')`);
  });
  return w;
}

// WP get_items: the user's posts of one type, filtered/ordered/paged -> { rows, total, pages }.
export function listPosts(uid, type, q = {}) {
  const per = q.per_page === undefined ? 10 : parseInt(q.per_page, 10);
  const page = q.page === undefined ? 1 : parseInt(q.page, 10);
  if (!(per >= 1 && per <= 100) || !(page >= 1)) throw new ApiError(400, 'rest_invalid_param', 'Invalid parameter(s): per_page, page');
  const orderby = q.orderby === undefined ? 'date' : String(q.orderby);
  if (!ORDERBY[orderby]) throw new ApiError(400, 'rest_invalid_param', 'Invalid parameter(s): orderby');
  const params = { uid, type };
  const where = ['user_id = :uid', 'type = :type', `status IN (${ph(statusList(q), 's', params)})`, ...filters(q, params)].join(' AND ');
  const total = get(`SELECT COUNT(*) AS n FROM posts WHERE ${where}`, params).n;
  const pages = Math.ceil(total / per);
  if (page > pages && total > 0) throw new ApiError(400, 'rest_post_invalid_page_number', 'The page number requested is larger than the number of pages available.');
  const dir = String(q.order ?? 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const rows = all(`SELECT * FROM posts WHERE ${where} ORDER BY ${ORDERBY[orderby]} ${dir}, id ${dir} LIMIT ${per} OFFSET ${(page - 1) * per}`, params);
  return { rows, total, pages };
}

// A todo's children of one type (well / close: chats), in menu order.
export function childrenOf(uid, parentId, type, statuses = ['publish', 'private', 'draft', 'bp_archived']) {
  const params = { uid, parent: parentId, type };
  return all(`SELECT * FROM posts WHERE user_id = :uid AND parent_id = :parent AND type = :type
    AND status IN (${ph(statuses, 's', params)}) ORDER BY menu_order, id`, params);
}
