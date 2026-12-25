// taskTree.js: the steps of a project as its session reads and writes them: the child tasks of
// the task that holds the project's folder. Behind `mam-task` in the workspace (the bearer routes of routes/calendar.js); the
// skills checkpoint, pickup and newstep are written on it. Everything is scoped twice: to the member (uid) and to the subtree of
// ONE project's task (root), so a session can never touch a task outside the project it runs in.
//   state of a step: open | done (done AND archived, as the close button does) | wontdo (archived, flagged)
//   a prompt step:   an open step flagged as a prompt for Claude
//   a claim:         which seat works on a step (two seats, docs/design/second-seat.md): { seat, at }
//   the resume note: one text per seat on the project's task, written by checkpoint and taken (read and cleared) by pickup
import { shownNameOfTask } from './shownName.js';
import { all, get, getUserKv, run, tx } from './db.js';
import { ApiError, RENAME_OK, bumpRev, createPost, getMeta, mysqlNow, ownedPost, setMeta, updatePost, hasBody } from './posts.js';
import { resolveProject } from './registry.js';
import { PROMPT_KEY, RESUME_KEY, STEP_ADDED_KEY, STEP_BY_KEY, WONTDO_KEY, notesHtml } from './convert.js';
import { memberDate } from './journal.js';

export const CLAIM_KEY = '_claim';
const TITLE_MAX = 300, NOTES_MAX = 100000, RESUME_MAX = 20000;
const bad = (msg) => new ApiError(422, 'bp_task_bad', msg);
const none = () => new ApiError(404, 'bp_task_none', 'No such step in this project.');
const seatOf = (v) => (Number(v) === 2 ? 2 : 1);
const now = () => Math.floor(Date.now() / 1000);
const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
// A task's notes (the editor's HTML) as plain text for a terminal.
export const notesText = (html) => unesc(String(html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h[1-6])>/gi, '\n\n').replace(/<[^>]*>/g, '')).replace(/\n{3,}/g, '\n\n').trim();

// The project a session runs in: `cwd` is its folder as a path under the member's projects (a sub-folder counts).
export function rootFor(uid, cwd) {
  const path = resolveProject(uid, String(cwd || '').replace(/^\/+|\/+$/g, ''));
  const d = path ? get('SELECT d.todo, d.full_path, p.title FROM task_dir d JOIN posts p ON p.id = d.todo WHERE d.uid = :uid AND d.full_path = :path', { uid, path }) : null;
  if (!d) throw new ApiError(404, 'bp_task_no_project', 'This folder is not one of your projects.');
  return { id: d.todo, project: d.full_path, title: d.title, name: shownNameOfTask(uid, d.todo) || d.title }; // name = the SHOWN name (title behind parent titles: 2026-12-23)
}

// Any task of the member's as a root (a plain task's child tasks): 404 when it is not theirs or is in the trash.
export function rootOfTask(uid, id) {
  const row = ownedPost(uid, id, 'todo');
  if (!row || row.status === 'trash') throw new ApiError(404, 'bp_not_todo', 'No such task.');
  return { id: row.id, title: row.title };
}

// The member's day of an epoch second (their zone, else the server's); the formatter is made once per call of a list.
function dayFn(uid) {
  let fmt = null;
  const tz = String(getUserKv(uid, 'tz', '') || '');
  if (tz) { try { fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }); } catch { /* unknown zone */ } }
  return (sec) => { const d = new Date(sec * 1000); return fmt ? fmt.format(d) : memberDate(uid, d); };
}
const flag = (id, key) => !!Number(getMeta(id, key, 0));
function shape(r, { notes = false, day = dayFn(r.user_id) } = {}) {
  const done = flag(r.id, '_todo_done'), wontdo = flag(r.id, WONTDO_KEY);
  const o = { id: r.id, title: r.title, state: done ? 'done' : wontdo ? 'wontdo' : 'open', archived: r.status === 'bp_archived', prompt: flag(r.id, PROMPT_KEY), claim: getMeta(r.id, CLAIM_KEY, null), has_notes: hasBody(r.content),
    by: getMeta(r.id, STEP_BY_KEY, '') === 'session' ? 'session' : 'you', added: getMeta(r.id, STEP_ADDED_KEY, '') || day(r.created_at) };
  if (notes) o.notes = notesText(r.content);
  return o;
}
// The rows under one task, in order. Trashed tasks are gone for a session.
const kids = (uid, id) => all("SELECT * FROM posts WHERE user_id = :uid AND type = 'todo' AND parent_id = :id AND status != 'trash' ORDER BY menu_order, id", { uid, id });

// The step `id` of this project (a descendant of root), or 404.
export function stepOf(uid, root, id) {
  const row = ownedPost(uid, id, 'todo');
  if (!row || row.status === 'trash') throw none();
  const seen = new Set();
  for (let cur = row.parent_id; cur && !seen.has(cur); cur = get('SELECT parent_id FROM posts WHERE id = :id', { id: cur })?.parent_id) {
    if (cur === root.id) return row;
    seen.add(cur);
  }
  throw none();
}

// The tree of steps. all: the closed ones too (done, wontdo, archived); default = what is open.
export function listSteps(uid, root, { all: every = false } = {}) {
  const day = dayFn(uid);
  const walk = (id) => kids(uid, id).filter((r) => every || (r.status !== 'bp_archived' && !flag(r.id, '_todo_done'))).map((r) => ({ ...shape(r, { day }), children: walk(r.id) }));
  return walk(root.id);
}
// How many steps under the task are finished or dropped (all levels): the number the steps heading offers as "show N finished".
export const finishedCount = (uid, root) => get(`WITH RECURSIVE t(id) AS (
    SELECT id FROM posts WHERE user_id = :uid AND parent_id = :root AND type = 'todo' AND status != 'trash'
    UNION ALL SELECT p.id FROM posts p JOIN t ON p.parent_id = t.id WHERE p.type = 'todo' AND p.status != 'trash')
  SELECT COUNT(*) AS n FROM t JOIN posts p ON p.id = t.id WHERE p.status = 'bp_archived'`, { uid, root: root.id }).n;
export const showStep = (uid, root, id) => { const r = stepOf(uid, root, id); return { ...shape(r, { notes: true }), parent: r.parent_id === root.id ? 0 : r.parent_id, children: listSteps(uid, { id: r.id }, { all: true }) }; };

const cleanTitle = (v) => { const t = String(v ?? '').replace(/\s+/g, ' ').trim(); if (!t) throw bad('A step needs a title.'); if (t.length > TITLE_MAX) throw bad(`A title holds up to ${TITLE_MAX} characters: put the rest in the notes.`); return t; };
const cleanNotes = (v) => { const t = String(v ?? ''); if (t.length > NOTES_MAX) throw bad('The notes are too long.'); return notesHtml(t.replace(/\r\n?/g, '\n')); };

// A new open step: last under the project (or under the step `under`), first with top. `by` is who adds it, from the caller and never from the
// request body: 'session' (the workspace command, the chat tools) is remembered as `_step_by`; the page adds as the member (nothing stored).
export function addStep(uid, root, f = {}, { by = '' } = {}) {
  const parent = f.under ? stepOf(uid, root, f.under).id : root.id;
  const edge = get(`SELECT COALESCE(MIN(menu_order), 0) AS lo, COALESCE(MAX(menu_order), 0) AS hi FROM posts WHERE parent_id = :parent AND type = 'todo'`, { parent });
  const row = tx(() => {
    const p = createPost(uid, 'todo', { status: 'publish', parent, title: cleanTitle(f.title), content: f.notes === undefined ? '' : cleanNotes(f.notes), menu_order: f.top ? edge.lo - 1 : edge.hi + 1 });
    if (f.prompt) setMeta(p.id, PROMPT_KEY, 1);
    if (by === 'session') setMeta(p.id, STEP_BY_KEY, 'session');
    return p;
  });
  return shape(row, { notes: true });
}

// Change only what is named: title, notes, under (0 = directly under the project), prompt, state (open | done | wontdo).
// A title that renames folders goes through lib/folderMove.js changeStepFiles, which passes renameOk (it moved them).
// A state change answers `was` on the step: { state, done_date, claim } as they were, for the page's Undo, which sends them back:
//   done_date (with state done): that date instead of now (YYYY-MM-DD HH:MM:SS; anything else = now);
//   claim (with state open): {seat, at} puts the seat's claim back, unless a seat holds one now.
const DATE_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
export function changeStep(uid, root, id, f = {}, { renameOk = false } = {}) {
  const row = stepOf(uid, root, id);
  const set = {};
  const was = f.state === undefined ? null
    : { state: flag(row.id, '_todo_done') ? 'done' : flag(row.id, WONTDO_KEY) ? 'wontdo' : 'open', done_date: String(getMeta(row.id, '_todo_done_date', '') || ''), claim: getMeta(row.id, CLAIM_KEY, null) };
  if (f.title !== undefined) set.title = cleanTitle(f.title);
  if (f.notes !== undefined) set.content = cleanNotes(f.notes);
  if (f.under !== undefined) set.parent = Number(f.under) ? stepOf(uid, root, f.under).id : root.id;
  if (f.state !== undefined && !['open', 'done', 'wontdo'].includes(f.state)) throw bad('state is open, done or wontdo.');
  tx(() => {
    if (f.state === 'open') { setMeta(row.id, '_todo_done', 0); setMeta(row.id, '_todo_done_date', ''); setMeta(row.id, WONTDO_KEY, 0); set.status = 'publish'; }
    if (f.state === 'done') { setMeta(row.id, '_todo_done', 1); setMeta(row.id, '_todo_done_date', DATE_RE.test(String(f.done_date || '')) ? String(f.done_date) : mysqlNow()); setMeta(row.id, WONTDO_KEY, 0); set.status = 'bp_archived'; }
    if (f.state === 'wontdo') { setMeta(row.id, '_todo_done', 0); setMeta(row.id, '_todo_done_date', ''); setMeta(row.id, WONTDO_KEY, 1); set.status = 'bp_archived'; }
    if (f.state === 'done' || f.state === 'wontdo') run('DELETE FROM post_kv WHERE post_id = :id AND key = :k', { id: row.id, k: CLAIM_KEY }); // a closed step is nobody's
    if (f.state === 'open' && f.claim && typeof f.claim === 'object' && !getMeta(row.id, CLAIM_KEY, null)) setMeta(row.id, CLAIM_KEY, { seat: seatOf(f.claim.seat), at: Number.isInteger(Number(f.claim.at)) && Number(f.claim.at) > 0 ? Number(f.claim.at) : now() });
    if (f.prompt !== undefined) setMeta(row.id, PROMPT_KEY, f.prompt ? 1 : 0);
    if (Object.keys(set).length) updatePost(uid, row, renameOk ? { ...set, [RENAME_OK]: true } : set);
  });
  bumpRev(uid);
  const step = showStep(uid, root, row.id);
  return was ? { ...step, was } : step;
}

// Move a step: before the sibling `before` (null / absent = last) under `parent` (absent = where it is; 0 = directly under the project).
// The siblings are renumbered in one transaction. 400 for a parent that is the step or lies under it, and for a parent or sibling that is not
// a step of this project (or not the member's); 404 for the step itself.
// Where a move of a step lands, checked (the part moveStep and lib/folderMove.js moveStepFiles share): { row, dest, at } (at null = last).
export function stepMoveTarget(uid, root, id, { before, parent } = {}) {
  const row = stepOf(uid, root, id);
  const target = (v) => { try { return stepOf(uid, root, v); } catch { throw new ApiError(400, 'bp_task_bad_target', 'That step is not in this project.'); } };
  // parent / before, when given: 0 or a positive whole number (a number or its digits); anything else is refused, never read as 0
  const idArg = (v, name) => {
    if (v === undefined || v === null) return v;
    const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
    if (!Number.isSafeInteger(n) || n < 0) throw new ApiError(400, 'bp_task_bad_target', `That is not a step to put it ${name === 'parent' ? 'under' : 'in front of'}.`);
    return n;
  };
  parent = idArg(parent, 'parent'); before = idArg(before, 'before');
  let dest = row.parent_id;
  if (parent !== undefined && parent !== null) {
    const p = Number(parent);
    if (p && p !== root.id) {
      const up = target(p);
      for (let cur = up.id, seen = new Set(); cur && !seen.has(cur); cur = get('SELECT parent_id FROM posts WHERE id = :id', { id: cur })?.parent_id) {
        if (cur === row.id) throw new ApiError(400, 'bp_task_cycle', 'A step cannot go under itself.');
        seen.add(cur);
      }
      dest = up.id;
    } else dest = root.id;
  }
  const at = before === undefined || before === null || Number(before) === 0 ? null : target(before);
  if (at && at.parent_id !== dest) throw new ApiError(400, 'bp_task_bad_target', 'That step is not next to the place it should go.');
  return { row, dest, at };
}
// A move that would take folders along (a parent changes and the subtree holds one) goes through lib/folderMove.js moveStepFiles instead.
export function moveStep(uid, root, id, args = {}) {
  const { row, dest, at } = stepMoveTarget(uid, root, id, args);
  if (at && at.id === row.id) return showStep(uid, root, row.id);
  tx(() => placeTask(uid, row, dest, at));
  bumpRev(uid);
  return showStep(uid, root, row.id);
}

// Put `row` under `dest` (0 = the top level) before the sibling `at` (null = last) and renumber the siblings 1..n. The caller has checked
// ownership and cycles and runs this in a transaction (lib/allTasks.js moveTask and bulkTasks use it for any task). The folders that follow a
// move are lib/folderMove.js's: this only places the row.
export function placeTask(uid, row, dest, at) {
  const sibs = (dest ? kids(uid, dest) : all("SELECT * FROM posts WHERE user_id = :uid AND type = 'todo' AND (parent_id IS NULL OR parent_id = 0) AND status != 'trash' ORDER BY menu_order, id", { uid }))
    .filter((r) => r.id !== row.id);
  const i = at ? sibs.findIndex((r) => r.id === at.id) : sibs.length;
  sibs.splice(i < 0 ? sibs.length : i, 0, row);
  sibs.forEach((r, k) => {
    if (r.id === row.id) { if ((row.parent_id || 0) !== dest || row.menu_order !== k + 1) run('UPDATE posts SET parent_id = :dest, menu_order = :mo, updated_at = :t WHERE id = :id', { id: r.id, dest: dest || null, mo: k + 1, t: now() }); }
    else if (r.menu_order !== k + 1) run('UPDATE posts SET menu_order = :mo WHERE id = :id', { id: r.id, mo: k + 1 });
  });
}

// A seat takes a step. The other seat's claim stands: 409 with `claimed_by`. unclaim drops this seat's own claim only.
export function claimStep(uid, root, id, seat) {
  const row = stepOf(uid, root, id), s = seatOf(seat), c = getMeta(row.id, CLAIM_KEY, null);
  if (c && c.seat !== s) throw new ApiError(409, 'bp_task_claimed', `Seat ${c.seat} is working on this step.`);
  if (!c) { setMeta(row.id, CLAIM_KEY, { seat: s, at: now() }); bumpRev(uid); }
  return shape(row, { notes: true });
}
export function unclaimStep(uid, root, id, seat) {
  const row = stepOf(uid, root, id), c = getMeta(row.id, CLAIM_KEY, null);
  if (c && c.seat === seatOf(seat)) { run('DELETE FROM post_kv WHERE post_id = :id AND key = :k', { id: row.id, k: CLAIM_KEY }); bumpRev(uid); }
  return shape(row, { notes: true });
}

// The resume note of this seat: checkpoint writes it (it replaces this seat's earlier one), pickup takes it (read and cleared).
const notes = (root) => { const n = getMeta(root.id, RESUME_KEY, null); return n && typeof n === 'object' ? n : {}; };
export const resumeOf = (root, seat) => String(notes(root)[seatOf(seat)] || '');
export function setResume(uid, root, seat, text) {
  const t = String(text ?? '').trim();
  if (!t) throw bad('The resume note is empty.');
  if (t.length > RESUME_MAX) throw bad('The resume note is too long: keep the status short and put the rest in the project.');
  setMeta(root.id, RESUME_KEY, { ...notes(root), [seatOf(seat)]: t });
  bumpRev(uid);
  return t;
}
export function takeResume(uid, root, seat) {
  const n = notes(root), s = seatOf(seat), t = String(n[s] || '');
  if (t) { delete n[s]; setMeta(root.id, RESUME_KEY, n); bumpRev(uid); }
  return t;
}
