// allTasks.js: the tree of ALL the member's tasks (the "All tasks" view and the left bar's Tree).
// Read lazily, one parent at a time, with the filters open (default) | files | finished | archived; a find over titles
// with each match's chain of ancestors; rename, move (any task, the top level included), bulk actions on a list of ids, pause / resume.
//
// One request reads the member's task rows ONCE (one query: id, parent, the stored facts) and answers from memory: 4,000 rows are a few
// milliseconds, and every rule (the state of a row, which rows a filter shows, how many children a row has) is then plain code.
//
// A PROJECT (provisional rule D): a task with a folder (`task_dir`) that has had a session (post_kv HAD_SESSION_KEY). Its state is
// lib/taskState.js projectState; every other task is taskState rolled up with parentState (in progress when anything under it is).
// A move that changes a parent takes the folders of the moved subtree along (lib/folderMove.js; the member's word first: move_files).
import { all, get, getSiteKv, run, setSiteKv, tx } from './db.js';
import { ApiError, RENAME_OK, STATUSES, TRASHED_WITH_KEY, bumpRev, getMeta, mysqlNow, ownedPost, setMeta, updatePost } from './posts.js';
import { EVERY, clearWhen, memberNowMin, memberToday, setTask, stateOfRow } from './calendar.js';
import { parentState, projectState } from './taskState.js';
import { openTodos } from './caps.js';
import { limitsOf } from './tiers.js';
import { CLAIM_KEY, placeTask } from './taskTree.js';
import { WONTDO_KEY } from './convert.js';
import { closeLine, memberTime, todayRow, unlog } from './journal.js';
import { DIR_NAME_KEY, folderPlan, lockedMove, needWord, renameWithFolders, samePlanShown, takeClosed, withFolders } from './folderMove.js';

export const HAD_SESSION_KEY = '_had_session', PAUSED_KEY = '_paused';
export const FILTERS = ['open', 'files', 'finished', 'archived'];
const ON = "IN ('1', 'true')";
const TITLE_MAX = 300, BULK_MAX = 1000, PAGE_MAX = 500, FIND_MAX = 100;
const bad = (msg, code = 'bp_task_bad') => new ApiError(400, code, msg);
const none = () => new ApiError(404, 'bp_not_todo', 'No such task.');
const kvOn = (key) => `EXISTS (SELECT 1 FROM post_kv x WHERE x.post_id = p.id AND x.key = '${key}' AND x.value ${ON})`;

// Every not-trashed task of the member with what a row needs, its state, and the parent -> children map (menu_order, id).
function snapshot(uid) {
  const today = memberToday(uid), nowMin = memberNowMin(uid);
  const rows = all(`SELECT p.id, p.title, p.status, p.menu_order, COALESCE(p.parent_id, 0) AS parent, COALESCE(k.value, '') ${ON} AS fin,
      w.date, w.end_date, w.start_min, w.end_min, w.kind, w.every, w.until, w.carry, d.full_path AS path,
      ${kvOn(HAD_SESSION_KEY)} AS had, ${kvOn(PAUSED_KEY)} AS paused
    FROM posts p LEFT JOIN todo_when w ON w.todo = p.id LEFT JOIN post_kv k ON k.post_id = p.id AND k.key = '_todo_done' LEFT JOIN task_dir d ON d.todo = p.id
    WHERE p.user_id = :uid AND p.type = 'todo' AND p.status != 'trash' ORDER BY p.menu_order, p.id`, { uid });
  const byId = new Map(), kids = new Map();
  for (const r of rows) { byId.set(r.id, r); (kids.get(r.parent) || kids.set(r.parent, []).get(r.parent)).push(r); }
  // a row whose parent is trashed or not the member's hangs nowhere: it is not shown (it went to the trash with its parent)
  for (const r of rows) {
    const isEvent = r.kind === 'event';
    r.done = !!r.fin && !isEvent; r.archived = r.status === 'bp_archived' && !r.fin;
    r.project = !!r.path && !!r.had;
    r.own = r.project ? projectState({ archived: r.archived, done: r.done, date: r.date, paused: !!r.paused }, today)
      : stateOfRow(r.kind ? r : null, r.done, r.archived, today, nowMin);
  }
  // the roll-up: an in-progress task makes every ancestor in progress (a project's own state does not follow it)
  const live = new Set();
  for (const r of rows) {
    if (r.own !== 'in_progress') continue;
    for (let a = byId.get(r.parent), n = 0; a && n < 64 && !live.has(a.id); a = byId.get(a.parent), n++) live.add(a.id);
  }
  for (const r of rows) r.state = r.project ? r.own : parentState(r.own, live.has(r.id) ? ['in_progress'] : []);
  return { byId, kids, today };
}

// Which rows a filter shows. open: a row that is open, under an open parent (a closed task hides its subtree). The others show a row that
// matches or that holds a match somewhere under it (`context`: shown only to lead there).
const MATCH = {
  open: (r) => r.state !== 'done' && r.state !== 'archived',
  files: (r) => !!r.path,
  finished: (r) => r.state === 'done',
  archived: (r) => r.state === 'archived',
};
// filter: one name or a comma list (the union: a row any of them shows).
function shower(s, filter) {
  const names = filter.split(','), others = names.filter((f) => f !== 'open').map((f) => MATCH[f]);
  const open = names.includes('open');
  const other = (r) => others.some((m) => m(r));
  const anc = new Set();
  if (others.length) {
    for (const r of s.byId.values()) {
      if (!other(r)) continue;
      for (let a = s.byId.get(r.parent), n = 0; a && n < 64 && !anc.has(a.id); a = s.byId.get(a.parent), n++) anc.add(a.id);
    }
  }
  const match = (r) => (open && MATCH.open(r)) || other(r);
  return { show: (r) => match(r) || anc.has(r.id), context: (r) => !match(r), match };
}
const checkFilter = (f) => {
  const l = [...new Set(String(f || 'open').split(',').map((x) => x.trim()).filter(Boolean))];
  if (!l.length || l.some((x) => !FILTERS.includes(x))) throw bad(`filter is one or more of ${FILTERS.join(', ')}.`);
  return l.join(',');
};

function shapeRow(s, sh, r) {
  const ks = s.kids.get(r.id) || [];
  const shown = ks.filter(sh.show);
  return {
    id: r.id, title: r.title, state: r.state, kind: r.kind === 'event' ? 'event' : 'task', day: r.date || null,
    folder: r.path || '', is_project: r.project, paused: !!r.paused, parent: r.parent || 0, menu_order: r.menu_order || 0,
    has_children: shown.length > 0, children: shown.length, open_children: ks.filter(MATCH.open).length,
    ...(sh.context(r) ? { context: true } : {}),
  };
}

// GET todo/tree?parent=<id|0>&filter=&offset=&limit=: the children of one task (0 = the top level) that the filter shows, in order.
export function treeChildren(uid, { parent = 0, filter = 'open', offset = 0, limit = 200 } = {}) {
  filter = checkFilter(filter);
  const pid = Number(parent) || 0;
  const s = snapshot(uid), sh = shower(s, filter);
  if (pid && !s.byId.has(pid)) throw none();
  const list = (s.kids.get(pid) || []).filter(sh.show);
  const off = Math.max(0, Math.floor(Number(offset) || 0)), lim = Math.min(PAGE_MAX, Math.max(1, Math.floor(Number(limit) || 200)));
  // chain: the parent and its ancestors from the top ([{id, title}], [] at the top level): a view opened on a task deep down expands to it
  const chain = [];
  for (let a = s.byId.get(pid), n = 0; a && n < 64; a = s.byId.get(a.parent), n++) chain.unshift({ id: a.id, title: a.title });
  return { ok: true, parent: pid, filter, total: list.length, offset: off, chain, rows: list.slice(off, off + lim).map((r) => shapeRow(s, sh, r)) };
}

// GET todo/rows?ids=1,2,3: the rows of the named tasks (the icon and state of a task wherever it is listed: the recents, the links); ids that
// are not the member's (or are trashed) are left out. Up to 200.
export function treeRows(uid, ids) {
  const want = [...new Set(String(ids || '').split(',').map((v) => Number(v)).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 200);
  if (!want.length) return { ok: true, rows: [] };
  const s = snapshot(uid), sh = shower(s, 'open');
  return { ok: true, rows: want.filter((id) => s.byId.has(id)).map((id) => shapeRow(s, sh, s.byId.get(id))) };
}

// GET todo/find?q=&filter=: tasks whose title holds every word of q (any case), each with `path`, its ancestors from the top
// ([{id, title}]). The filter's rule decides which rows can match (ancestors are returned whatever they are).
export function treeFind(uid, { q = '', filter = 'open', limit = 50 } = {}) {
  filter = checkFilter(filter);
  const words = String(q).toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return { ok: true, matches: [], more: false };
  const s = snapshot(uid), sh = shower(s, filter), match = sh.match;
  const lim = Math.min(FIND_MAX, Math.max(1, Math.floor(Number(limit) || 50)));
  const reach = (r) => { for (let a = s.byId.get(r.parent), n = 0; a && n < 64; a = s.byId.get(a.parent), n++) if (filter === 'open' && !match(a)) return false; return true; };
  const out = [];
  for (const r of s.byId.values()) {
    const t = String(r.title || '').toLowerCase();
    if (!words.every((w) => t.includes(w)) || !match(r) || !reach(r)) continue;
    if (out.length === lim) return { ok: true, matches: out, more: true };
    const path = [];
    for (let a = s.byId.get(r.parent), n = 0; a && n < 64; a = s.byId.get(a.parent), n++) path.unshift({ id: a.id, title: a.title });
    out.push({ ...shapeRow(s, sh, r), path });
  }
  return { ok: true, matches: out, more: false };
}

const mine = (uid, id) => { const r = ownedPost(uid, id, 'todo'); if (!r || r.status === 'trash') throw none(); return r; };
const cleanTitle = (v) => { const t = String(v ?? '').replace(/\s+/g, ' ').trim(); if (!t) throw new ApiError(422, 'bp_task_bad', 'A task needs a title.'); if (t.length > TITLE_MAX) throw new ApiError(422, 'bp_task_bad', `A title holds up to ${TITLE_MAX} characters: put the rest in the notes.`); return t; };
// a parent / before id: 0 / null = none; a positive whole number (or its digits); anything else is refused
const idArg = (v, what) => {
  if (v === undefined || v === null || v === '' || v === 0 || v === '0') return 0;
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  if (!Number.isSafeInteger(n) || n < 0) throw bad(`That is not a task to put it ${what}.`, 'bp_task_bad_target');
  return n;
};
const target = (uid, id) => { const r = ownedPost(uid, id, 'todo'); if (!r || r.status === 'trash') throw bad('That task is not one of yours.', 'bp_task_bad_target'); return r; };
const isTop = (r) => !r.parent_id;
const openTop = (r) => r.status === 'publish' && !get(`SELECT 1 AS x FROM task_dir WHERE todo = :id`, { id: r.id }) && !get(`SELECT 1 AS x FROM post_kv WHERE post_id = :id AND key = '${DIR_NAME_KEY}'`, { id: r.id })
  && !get(`SELECT 1 AS x FROM post_kv WHERE post_id = :id AND key = '_todo_done' AND value ${ON}`, { id: r.id });
// A move that makes open tasks top-level ones counts them against the plan's limit (lib/caps.js openTodos): all of them or none.
function checkCap(uid, rows) {
  const t = limitsOf(uid), n = rows.filter((r) => !isTop(r) && openTop(r)).length;
  if (n && t.maxTodos > 0 && openTodos(uid) + n > t.maxTodos) {
    throw new ApiError(409, 'mam_tier_todos', `Your plan (${t.name}) holds up to ${t.maxTodos} open tasks at the top - finish or archive one, or upgrade your plan.`);
  }
}
// The new parent of `row`: 400 for the task itself or anything under it.
function noCycle(uid, row, dest) {
  for (let cur = dest, seen = new Set(); cur && !seen.has(cur); cur = get('SELECT parent_id FROM posts WHERE id = :id', { id: cur })?.parent_id) {
    if (cur === row.id) throw bad('A task cannot go under itself.', 'bp_task_cycle');
    seen.add(cur);
  }
}

// POST todo/<id>/rename {title, move_files?, folders?}: a rename that renames folders (lib/folderMove.js renamePlan) answers 409 bp_move_files
// (with the folders) unless move_files is true, as a move does; `folders` (the list the page showed) must still be the plan. Under the
// member's folder-move lock. -> { id, title, moved: [{from, to}] }.
export async function renameTask(uid, id, title, moveFiles = false, folders = undefined) {
  const row = mine(uid, id);
  const t = cleanTitle(title);
  if (t === row.title) return { id: row.id, title: t, moved: [] };
  const { moved, closed } = await renameWithFolders(uid, row, t, moveFiles, () => updatePost(uid, mine(uid, row.id), { title: t, [RENAME_OK]: true }), { shown: folders });
  return { id: row.id, title: t, moved, closed };
}

// POST todo/<id>/move {parent: <id>|0|null (top level), before: <sibling id>|0|null (last), move_files?}: parent absent = where it is now.
// A move whose subtree holds folders that would move answers 409 bp_move_files (with the folders) unless move_files is true.
export const moveTask = (uid, id, { parent, before, move_files: moveFiles, folders } = {}) => lockedMove(uid, async () => {
  const row = mine(uid, id);
  const dest = parent === undefined ? (row.parent_id || 0) : idArg(parent, 'under');
  if (dest) { target(uid, dest); noCycle(uid, row, dest); }
  const b = idArg(before, 'in front of');
  const at = b ? target(uid, b) : null;
  if (at && (at.parent_id || 0) !== dest) throw bad('That task is not next to the place it should go.', 'bp_task_bad_target');
  if (at && at.id === row.id) return { id: row.id, parent: dest, moved: [] };
  if (!dest) checkCap(uid, [row]);
  const moves = [{ id: row.id, parent: dest }];
  const plan = folderPlan(uid, moves);
  if (plan.length && moveFiles !== true) throw needWord(uid, plan, [row.title]);
  if (plan.length) samePlanShown(plan, folders);
  await withFolders(uid, plan, () => { // inside the transaction, after the folders moved: the place must still hold (another request may have changed it)
    const now = mine(uid, row.id);
    if (dest) { target(uid, dest); noCycle(uid, now, dest); } else checkCap(uid, [now]);
    if (at) { const a = target(uid, at.id); if ((a.parent_id || 0) !== dest) throw bad('That task is not next to the place it should go.', 'bp_task_bad_target'); }
    placeTask(uid, now, dest, at);
  }, { moves, ids: [row.id] });
  return { id: row.id, parent: dest, moved: plan.map((p) => ({ from: p.from, to: p.to })), closed: takeClosed(uid) };
});

// The task and every not-trashed task under it.
function subtreeIds(uid, id) {
  return all(`WITH RECURSIVE t(id) AS (SELECT :id UNION ALL SELECT p.id FROM posts p JOIN t ON p.parent_id = t.id WHERE p.type = 'todo' AND p.status != 'trash' AND p.user_id = :uid)
    SELECT id FROM t`, { uid, id }).map((r) => r.id);
}

// POST todo/bulk {ids: [...], action: move | day | finish | archive | delete, parent?, date?}: one transaction; the whole request is refused
// (nothing changes) when any id is not one of the member's tasks or any one of them cannot take the action.
//   move: under `parent` (0 / null = the top level), last, in the order given;  day: `date` (YYYY-MM-DD, or null = no day);
//   finish: done, with a line per task in today's journal (the title; `journal_id`, `journal_content` in the answer, `undo.log` the lines);  archive: archived;  delete: to the trash (a task that holds files, or
//   has one under it, is refused: it is removed with its files elsewhere; a selected task under another selected one goes with that one's
//   group). Finish and archive drop a seat's claim (a closed task is nobody's, as a closed step); finish clears won't-do.
// Every answer carries `undo`, the record that reverses it exactly (null for a move that carried folders: that closes sessions and is not
// undone with one click). POST todo/bulk {action: 'restore', undo: <that record>} applies it (restoreBulk below).
export const BULK_ACTIONS = ['move', 'day', 'finish', 'archive', 'delete', 'restore'];
const UNDOABLE = ['move', 'day', 'finish', 'archive', 'delete'];
const notMine = () => new ApiError(404, 'bp_not_todo', 'One of these is not a task of yours.');
const stale = () => new ApiError(409, 'bp_undo_stale', 'These tasks changed since: nothing was undone.');
const dropKv = (id, k) => run('DELETE FROM post_kv WHERE post_id = :id AND key = :k', { id, k });
// The not-trashed tasks under `parent` (0 = the top level), in order (ids).
const siblingsOf = (uid, parent) => (parent
  ? all("SELECT id FROM posts WHERE user_id = :uid AND type = 'todo' AND status != 'trash' AND parent_id = :p ORDER BY menu_order, id", { uid, p: parent })
  : all("SELECT id FROM posts WHERE user_id = :uid AND type = 'todo' AND status != 'trash' AND (parent_id IS NULL OR parent_id = 0) ORDER BY menu_order, id", { uid })).map((r) => r.id);
// Where a task stands: { parent, before: the next sibling (0 = last), after: the one above (0 = first) }.
function placeOf(uid, r) {
  const parent = r.parent_id || 0, sib = siblingsOf(uid, parent), i = sib.indexOf(r.id);
  return { parent, before: i >= 0 ? sib[i + 1] || 0 : 0, after: i > 0 ? sib[i - 1] : 0 };
}
// Put tasks back at their places ({id, parent, before, after}): in front of `before` when it is under that parent now; else right after
// `after` when it is; else last. An item whose `before` is another one being put back waits for it (siblings make no loop).
function putBack(uid, items) {
  const left = items.slice(), pending = new Set(items.map((x) => x.id));
  while (left.length) {
    const i = Math.max(0, left.findIndex((x) => !pending.has(x.before)));
    const it = left.splice(i, 1)[0];
    pending.delete(it.id);
    const sib = siblingsOf(uid, it.parent).filter((id) => id !== it.id);
    let at = 0;
    if (it.before && sib.includes(it.before)) at = it.before;
    else if (it.after && sib.includes(it.after)) at = sib[sib.indexOf(it.after) + 1] || 0;
    placeTask(uid, ownedPost(uid, it.id, 'todo'), it.parent, at ? ownedPost(uid, at, 'todo') : null);
  }
}
const underAny = (r, set) => {
  for (let p = r.parent_id, n = 0; p && n < 64; p = get('SELECT parent_id FROM posts WHERE id = :id', { id: p })?.parent_id, n++) if (set.has(p)) return true;
  return false;
};
const whenRow = (uid, id) => get('SELECT kind, date, end_date, start_min, end_min, tz, every, every_n, until, carry, created_at FROM todo_when WHERE todo = :id AND uid = :uid', { id, uid }) || null;
const closedWas = (r) => ({ id: r.id, status: r.status, done: getMeta(r.id, '_todo_done', null), done_date: getMeta(r.id, '_todo_done_date', null),
  wontdo: getMeta(r.id, WONTDO_KEY, null), claim: getMeta(r.id, CLAIM_KEY, null) });

export async function bulkTasks(uid, b = {}) {
  const action = String(b.action || '');
  if (!BULK_ACTIONS.includes(action)) throw bad(`action is ${BULK_ACTIONS.join(', ')}.`);
  if (action === 'restore') return restoreBulk(uid, b.undo);
  if (!Array.isArray(b.ids) || !b.ids.length) throw bad('ids: a list of task ids.');
  if (b.ids.length > BULK_MAX) throw bad(`Up to ${BULK_MAX} tasks at once.`);
  const ids = [...new Set(b.ids.map((v) => idArg(v, 'here')))];
  const rows = ids.map((id) => { const r = id && ownedPost(uid, id, 'todo'); if (!r || r.status === 'trash') throw notMine(); return r; });
  if (action === 'move') return lockedMove(uid, async () => { // with the folders that follow (lib/folderMove.js): the member's word first (move_files === true)
    const dest = idArg(b.parent, 'under');
    const valid = () => { // again inside the transaction: the place must still hold
      const now = ids.map((id) => mine(uid, id));
      if (dest) { target(uid, dest); for (const r of now) noCycle(uid, r, dest); } else checkCap(uid, now);
      return now;
    };
    const now = valid();
    const moves = ids.map((id) => ({ id, parent: dest }));
    const plan = folderPlan(uid, moves);
    if (plan.length && b.move_files !== true) throw needWord(uid, plan, now.map((r) => r.title));
    if (plan.length) samePlanShown(plan, b.folders);
    let was = [];
    await withFolders(uid, plan, () => {
      const now = valid();
      was = now.map((r) => ({ id: r.id, ...placeOf(uid, r) })); // every place first: the moves change the siblings
      for (const r of now) placeTask(uid, ownedPost(uid, r.id, 'todo'), dest, null);
    }, { moves, ids });
    return { ok: true, action, ids, moved: plan.map((p) => ({ from: p.from, to: p.to })), closed: takeClosed(uid), undo: plan.length ? null : { action, parent: dest, items: was } };
  });
  let undo = null, journal = null;
  tx(() => {
    if (action === 'day') {
      const date = b.date === null || b.date === '' || b.date === undefined ? null : String(b.date);
      undo = { action, date, items: rows.map((r) => ({ id: r.id, when: whenRow(uid, r.id) })) };
      for (const r of rows) { if (date) setTask(uid, r.id, date); else clearWhen(uid, r.id); }
    } else if (action === 'finish' || action === 'archive') {
      const fin = action === 'finish', at = fin ? mysqlNow() : '';
      undo = { action, at, items: rows.map(closedWas) };
      if (fin) { // a line per task that was not finished already, on the member's today (the title: no summary for many at once)
        const fresh = rows.filter((r) => !(r.status === 'bp_archived' && ['1', 'true'].includes(String(getMeta(r.id, '_todo_done', '')))));
        if (fresh.length) {
          const day = todayRow(uid), hm = memberTime(uid), lines = fresh.map((r) => ({ id: r.id, line: closeLine(r, hm) }));
          let content = day.content;
          for (const l of lines) content = (content === '' || content.endsWith('\n') ? content : content + '\n') + l.line + '\n';
          journal = updatePost(uid, day, { content });
          undo.log = { journal_id: day.id, lines };
        }
      }
      for (const r of rows) {
        setMeta(r.id, '_todo_done', fin ? 1 : 0); setMeta(r.id, '_todo_done_date', at);
        if (fin && getMeta(r.id, WONTDO_KEY, null) !== null) setMeta(r.id, WONTDO_KEY, 0);
        dropKv(r.id, CLAIM_KEY);
        updatePost(uid, r, { status: 'bp_archived' });
      }
    } else if (action === 'delete') {
      for (const r of rows) {
        const sub = subtreeIds(uid, r.id);
        if (get(`SELECT 1 AS x FROM task_dir WHERE todo IN (${sub.map(Number).join(',')})`)) throw new ApiError(409, 'bp_task_has_folder', `"${r.title}" holds files (or a task under it does): remove them first.`);
      }
      const sel = new Set(ids), tops = rows.filter((r) => !underAny(r, sel)); // a selected task under a selected one goes with that one
      const groups = tops.map((r) => ({ id: r.id, status: r.status, ...placeOf(uid, r) })); // every place first
      for (const g of groups) {
        updatePost(uid, ownedPost(uid, g.id, 'todo'), { status: 'trash' });
        g.with = all(`SELECT post_id FROM post_kv WHERE key = '${TRASHED_WITH_KEY}' AND value = :g`, { g: JSON.stringify(g.id) }).map((x) => x.post_id);
      }
      undo = { action, groups };
    }
  });
  bumpRev(uid);
  return { ok: true, action, ids, undo, ...(journal ? { journal_id: journal.id, journal_content: journal.content } : {}) };
}

// POST todo/bulk {action: 'restore', undo}: the record a bulk action answered, applied all or nothing (one transaction). Every id it names
// must be the member's (else 404, nothing read further), and every task must still be as the action left it (else 409 bp_undo_stale,
// "These tasks changed since: nothing was undone."):
//   delete:  each group's task in the trash, asked for (no marker), its parent not in the trash, exactly the tasks trashed with it still
//            there; each comes back with its own status (restoreSubtree), the group's task in front of its old next sibling (else after its
//            old previous one, else last). Tasks that were in the trash before the delete stay there.
//   finish / archive: archived, with the done flag and date the action set; done, its date, won't-do, the claim and the status come back
//            (a finish: its journal lines are taken back while they are still there as written, the day in the answer)
//            exactly (a status that opens the task turns on the jobs the action turned off: lib/posts.js closeTodoJobs).
//   day:     the day the action set (or none); the old day row comes back whole (times, repeat, carry), or none.
//   move:    still under the parent the move put them under; each goes back under its old parent, before its old next sibling while that
//            one is still there (else after its old previous one, else last). A place that would move a folder now is refused (stale).
// -> { ok, action: 'restore', of: <the action>, ids }.
async function restoreBulk(uid, u) {
  if (!u || typeof u !== 'object' || !UNDOABLE.includes(u.action)) throw bad('undo: the record a bulk action answered.');
  const list = u.action === 'delete' ? u.groups : u.items;
  if (!Array.isArray(list) || !list.length || list.length > BULK_MAX || list.some((x) => !x || typeof x !== 'object')) throw bad('undo: the record a bulk action answered.');
  // tenancy first: an id that names another member's row (or not a task) refuses the whole request; one that names no row at all (deleted
  // for good since) is a change: refused as stale below, or for a sibling, a place that is gone
  const seen = (v) => {
    const id = Number(v);
    if (!Number.isSafeInteger(id) || id <= 0) throw notMine();
    const r = get('SELECT user_id, type FROM posts WHERE id = :id', { id });
    if (r && (r.user_id !== uid || r.type !== 'todo')) throw notMine();
    return id;
  };
  const ids = list.map((x) => seen(x.id));
  if (new Set(ids).size !== ids.length) throw bad('undo: the record a bulk action answered.');
  for (const x of list) {
    for (const k of ['parent', 'before', 'after']) if (x[k]) seen(x[k]);
    if (u.action === 'delete') { if (!Array.isArray(x.with) || x.with.length > 100000) throw bad('undo: the record a bulk action answered.'); x.with.forEach(seen); }
  }
  const own = (v) => { const r = ownedPost(uid, Number(v), 'todo'); if (!r) throw stale(); return r; };
  if (u.action === 'move') {
    return lockedMove(uid, async () => {
      tx(() => restoreMove(uid, u, list, own));
      bumpRev(uid);
      return { ok: true, action: 'restore', of: u.action, ids };
    });
  }
  let journal = null;
  tx(() => {
    if (u.action === 'delete') restoreDelete(uid, list, own);
    else if (u.action === 'day') restoreDay(uid, u, list, own);
    else {
      restoreClosed(uid, u, list, own);
      // the lines the finish wrote go too, each while it is still in the day as written and links a task of this record (lib/journal.js unlog)
      const log = u.action === 'finish' && u.log && typeof u.log === 'object' && Array.isArray(u.log.lines) ? u.log : null;
      for (const l of log ? log.lines.slice(0, BULK_MAX) : []) {
        if (!l || !ids.includes(Number(l.id))) continue;
        const r = unlog(uid, Number(l.id), { journal_id: log.journal_id, line: l.line });
        if (r.unlogged) journal = r;
      }
    }
  });
  bumpRev(uid);
  return { ok: true, action: 'restore', of: u.action, ids, ...(journal ? { journal_id: journal.journal_id, journal_content: journal.journal_content } : {}) };
}
const openStatus = (s) => { if (!STATUSES.includes(s) || s === 'trash') throw bad('undo: not a status to go back to.'); return s; };
function restoreDelete(uid, list, own) {
  for (const g of list) {
    const r = own(g.id);
    if (r.status !== 'trash' || getMeta(r.id, TRASHED_WITH_KEY, null) !== null || (r.parent_id || 0) !== (Number(g.parent) || 0)) throw stale();
    if (r.parent_id) { const p = ownedPost(uid, r.parent_id, 'todo'); if (!p || p.status === 'trash') throw stale(); }
    const now = all(`SELECT p.id, p.status FROM posts p JOIN post_kv k ON k.post_id = p.id AND k.key = '${TRASHED_WITH_KEY}' AND k.value = :g
      WHERE p.user_id = :uid AND p.type = 'todo'`, { uid, g: JSON.stringify(r.id) });
    const want = new Set(g.with.map(Number));
    if (now.length !== want.size || now.some((x) => x.status !== 'trash' || !want.has(x.id))) throw stale();
    openStatus(g.status);
  }
  for (const g of list) updatePost(uid, own(g.id), { status: g.status }); // and the tasks trashed with it (restoreSubtree)
  putBack(uid, list.map((g) => ({ id: Number(g.id), parent: Number(g.parent) || 0, before: Number(g.before) || 0, after: Number(g.after) || 0 })));
}
function restoreClosed(uid, u, list, own) {
  const fin = u.action === 'finish', at = fin ? String(u.at || '') : '';
  for (const x of list) {
    const r = own(x.id);
    const done = ['1', 'true'].includes(String(getMeta(r.id, '_todo_done', '')));
    if (r.status !== 'bp_archived' || done !== fin || String(getMeta(r.id, '_todo_done_date', '') ?? '') !== at) throw stale();
    openStatus(x.status);
    if (x.done_date !== null && x.done_date !== undefined && !/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})?$/.test(String(x.done_date))) throw bad('undo: not a done date.');
  }
  const put = (id, k, v) => (v === null || v === undefined ? dropKv(id, k) : setMeta(id, k, v === true || v === 1 || v === '1' ? 1 : v === false || v === 0 || v === '0' ? 0 : String(v)));
  for (const x of list) {
    const id = Number(x.id);
    put(id, '_todo_done', x.done === null || x.done === undefined ? null : (['1', 'true'].includes(String(x.done)) ? 1 : 0));
    if (x.done_date === null || x.done_date === undefined) dropKv(id, '_todo_done_date'); else setMeta(id, '_todo_done_date', String(x.done_date));
    put(id, WONTDO_KEY, x.wontdo === null || x.wontdo === undefined ? null : (['1', 'true'].includes(String(x.wontdo)) ? 1 : 0));
    if (x.claim && typeof x.claim === 'object' && !getMeta(id, CLAIM_KEY, null)) {
      const at2 = Number(x.claim.at);
      setMeta(id, CLAIM_KEY, { seat: Number(x.claim.seat) === 2 ? 2 : 1, at: Number.isInteger(at2) && at2 > 0 ? at2 : Math.floor(Date.now() / 1000) });
    }
    updatePost(uid, own(id), { status: x.status }); // an open status turns on the jobs the close turned off
  }
}
const YMD = /^\d{4}-\d{2}-\d{2}$/;
function restoreDay(uid, u, list, own) {
  const date = u.date === null || u.date === undefined || u.date === '' ? null : String(u.date);
  for (const x of list) {
    const w = whenRow(uid, own(x.id).id);
    if (date ? !(w && w.kind === 'task' && w.date === date) : !!w) throw stale();
  }
  for (const x of list) {
    const id = Number(x.id), w = x.when;
    run('DELETE FROM todo_when WHERE todo = :id AND uid = :uid', { id, uid });
    if (!w) continue;
    const day = (v, nul) => { if (nul && (v === null || v === undefined)) return null; if (!YMD.test(String(v))) throw bad('undo: not a day.'); return String(v); };
    const min = (v) => { if (v === null || v === undefined) return null; if (!Number.isInteger(v) || v < 0 || v > 1439) throw bad('undo: not a time.'); return v; };
    const n = Number(w.every_n ?? 1);
    if (!['task', 'event'].includes(w.kind) || (w.every !== null && w.every !== undefined && !EVERY.includes(w.every)) || !Number.isInteger(n) || n < 1) throw bad('undo: not a day this task can have.');
    try {
      run(`INSERT INTO todo_when (todo, uid, kind, date, end_date, start_min, end_min, tz, every, every_n, until, carry, created_at, updated_at)
        VALUES (:id, :uid, :kind, :date, :end_date, :start_min, :end_min, :tz, :every, :every_n, :until, :carry, :c, :t)`, {
        id, uid, kind: w.kind, date: day(w.date), end_date: day(w.end_date, true), start_min: min(w.start_min), end_min: min(w.end_min),
        tz: String(w.tz || 'UTC').slice(0, 64), every: w.every || null, every_n: n, until: day(w.until, true), carry: w.carry ? 1 : 0,
        c: Number.isInteger(w.created_at) ? w.created_at : Math.floor(Date.now() / 1000), t: Math.floor(Date.now() / 1000),
      });
    } catch (e) { if (/constraint/i.test(String(e.message))) throw bad('undo: not a day this task can have.'); throw e; }
  }
}
function restoreMove(uid, u, list, own) {
  const dest = Number(u.parent) || 0;
  const items = list.map((x) => ({ id: Number(x.id), parent: Number(x.parent) || 0, before: Number(x.before) || 0, after: Number(x.after) || 0 }));
  const toTop = [];
  for (const it of items) {
    const r = own(it.id);
    if (r.status === 'trash' || (r.parent_id || 0) !== dest) throw stale();
    if (it.parent) {
      const p = ownedPost(uid, it.parent, 'todo');
      if (!p || p.status === 'trash') throw stale();
      try { noCycle(uid, r, it.parent); } catch { throw stale(); }
    } else toTop.push(r);
  }
  checkCap(uid, toTop);
  if (folderPlan(uid, items.map((it) => ({ id: it.id, parent: it.parent }))).length) throw stale(); // a folder came under them since: never moved by an Undo
  putBack(uid, items);
}

// POST todo/<id>/pause | resume: a paused project reads backlog (rule D); starting a session resumes it (markSession). `was` = the flag before
// (the page's Undo sends the other route).
export function setPaused(uid, id, on) {
  const row = mine(uid, id);
  const was = { paused: !!get(`SELECT 1 AS x FROM post_kv WHERE post_id = :id AND key = '${PAUSED_KEY}' AND value ${ON}`, { id: row.id }) };
  if (on) setMeta(row.id, PAUSED_KEY, 1); else run('DELETE FROM post_kv WHERE post_id = :id AND key = :k', { id: row.id, k: PAUSED_KEY });
  bumpRev(uid);
  return { id: row.id, paused: !!on, was };
}

// A session was started in `project` (a folder path): its task has had a session (it is a project from now on) and is no longer paused.
export function markSession(uid, project) {
  const d = get('SELECT todo FROM task_dir WHERE uid = :uid AND full_path = :p', { uid, p: String(project || '') });
  if (!d) return null;
  setMeta(d.todo, HAD_SESSION_KEY, 1);
  run('DELETE FROM post_kv WHERE post_id = :id AND key = :k', { id: d.todo, k: PAUSED_KEY });
  bumpRev(uid);
  return d.todo;
}

// The facts of one task: { project, had_session, paused } (the well, the start route).
export function projectFacts(id) {
  const had = !!get(`SELECT 1 AS x FROM post_kv WHERE post_id = :id AND key = '${HAD_SESSION_KEY}' AND value ${ON}`, { id });
  const paused = !!get(`SELECT 1 AS x FROM post_kv WHERE post_id = :id AND key = '${PAUSED_KEY}' AND value ${ON}`, { id });
  const folder = !!get('SELECT 1 AS x FROM task_dir WHERE todo = :id', { id });
  return { project: folder && had, had_session: had, paused };
}

// Rule D's backfill: every task that holds a folder when this first runs was a project of the old screens and had its sessions there. Runs
// once per database (site flag); INSERT OR IGNORE, so a second run changes nothing either way. Projects converted later get the mark from
// lib/convert.js. -> the rows marked.
export const HAD_SESSION_FLAG = 'had_session_backfill_done';
export function backfillHadSession({ force = false } = {}) {
  if (!force && getSiteKv(HAD_SESSION_FLAG, false)) return 0;
  return tx(() => {
    const n = run(`INSERT OR IGNORE INTO post_kv (post_id, key, value) SELECT d.todo, '${HAD_SESSION_KEY}', '1' FROM task_dir d JOIN posts p ON p.id = d.todo`).changes;
    setSiteKv(HAD_SESSION_FLAG, true);
    return n;
  });
}
