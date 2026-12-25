// todo.js (routes): bp/v1/todo/<id>/{well,note,close,unarchive}. Replaces bp_route_well, bp_route_todo_note_save,
// bp_route_close and bp_route_unarchive in rest.php (the chat routes are batch B5).
import { ApiError, bumpRev, childrenOf, contentRev as md5, getMeta, mysqlNow, ownedPost, setMeta, updatePost } from '../lib/posts.js';
import { appendLine, closeLine, memberTime, todayRow, unlog } from '../lib/journal.js';
import { summarizeTodo, summaryPrompt } from '../chat/summary.js';
import { randomBytes } from 'node:crypto';
import { addStep, finishedCount, listSteps, rootOfTask, showStep } from '../lib/taskTree.js';
import { get, run } from '../lib/db.js';
import { WAS_KEY } from '../lib/registry.js';
import { taskStates } from '../lib/taskList.js';
import { askMoveFiles, changeStepFiles, moveStepFiles, setAskMoveFiles, withWord } from '../lib/folderMove.js';
import { bulkTasks, moveTask, projectFacts, renameTask, setPaused, treeChildren, treeFind, treeRows } from '../lib/allTasks.js';
import { changeItem, clearWhen, memberToday, setEvent, setTask, stateOfTodo, whenOf } from '../lib/calendar.js';

const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
const ID = '/todo/:id(^\\d+$)';
// A missing/foreign todo: 404 with the PHP code of that route.
function todoOr404(req, code, message) {
  const t = ownedPost(req.user.id, req.params.id, 'todo');
  if (!t) throw new ApiError(404, code, message);
  return t;
}

// bp_chat_get_transcript(): the stored transcript array (chat routes land in B5; rows may already exist).
// `used`: when the chat last changed (epoch s); the most recent one is the conversation a first terminal resumes (one conversation per task).
const chatEntry = (c) => ({ id: c.id, title: c.title, used: c.updated_at || 0, session: getMeta(c.id, '_bp_chat_session', ''), transcript: getMeta(c.id, '_bp_chat_transcript', []) });

// Where a task belongs: null at the top, else its parent with `folder` (the parent holds a project folder, `path`) and `children`
// (open child tasks, the number of rows its steps list shows).
function parentOf(uid, t) {
  const p = t.parent_id ? ownedPost(uid, t.parent_id, 'todo') : null;
  if (!p || p.status === 'trash') return null;
  const d = get('SELECT full_path FROM task_dir WHERE todo = :id', { id: p.id });
  return { id: p.id, title: p.title, folder: !!d, path: d ? d.full_path : '' };
}
// The nearest ancestor that holds a folder (the files and terminal of a step are there): {id, title, path}, or null when none does.
function homeOf(uid, t) {
  let p = t;
  for (let i = 0; i < 50 && p?.parent_id; i++) {
    p = ownedPost(uid, p.parent_id, 'todo');
    if (!p || p.status === 'trash') return null;
    const d = get('SELECT full_path FROM task_dir WHERE todo = :id', { id: p.id });
    if (d) return { id: p.id, title: p.title, path: d.full_path };
  }
  return null;
}
const openKids = (uid, id) => get("SELECT COUNT(*) AS n FROM posts WHERE user_id = :uid AND type = 'todo' AND parent_id = :id AND status = 'publish'", { uid, id }).n;

// bp_route_well(): GET todo + chats + attachments, with content_rev for the notes guard.
function well(req) {
  const t = todoOr404(req, 'bp_not_todo', 'No such task.');
  return {
    todo: {
      id: t.id, title: t.title, content: t.content, content_rev: md5(t.content), status: t.status, menu_order: t.menu_order,
      done: Number(getMeta(t.id, '_todo_done', 0)) ? 1 : 0, done_date: String(getMeta(t.id, '_todo_done_date', '')),
      state: stateOfTodo(req.user.id, t.id), // new | planned | in_progress | backlog | done | archived (lib/taskState.js)
      folder: get('SELECT full_path FROM task_dir WHERE todo = :id', { id: t.id })?.full_path || '', // the project folder this task holds ('' = none yet)
      folders_below: !!get(`WITH RECURSIVE s(id) AS (SELECT id FROM posts WHERE parent_id = :id AND status != 'trash' UNION ALL SELECT p.id FROM posts p JOIN s ON p.parent_id = s.id WHERE p.status != 'trash')
        SELECT 1 AS x FROM s JOIN task_dir d ON d.todo = s.id LIMIT 1`, { id: t.id }), // a task under it holds a folder: its title names their directory (the page keeps it out of the notes' undo)
      had_folder: !!getMeta(t.id, WAS_KEY, ''), // its folder was removed: it can take it back (POST todo/<id>/folder), even as a step
      when: whenOf(req.user.id, t.id), // null (a plain todo) or the task / event with its label (lib/calendar.js)
      ...projectFacts(t.id), // project (rule D: a folder and a session once), had_session, paused (lib/allTasks.js)
    },
    parent: parentOf(req.user.id, t),
    home: homeOf(req.user.id, t), // a step's nearest ancestor with a folder (null at the top, or when no ancestor has one)
    children: openKids(req.user.id, t.id),
    chats: childrenOf(req.user.id, t.id, 'chat').map(chatEntry),
    attachments: [],
  };
}

// bp_route_todo_note_save(): POST {content, title?, base} with optimistic concurrency (409 + current state when stale).
function noteSave(req, reply) {
  const t = todoOr404(req, 'bp_no_todo', 'Task not found');
  const b = body(req);
  const base = b.base === undefined || b.base === null ? '' : String(b.base);
  const cur = md5(t.content);
  if (base !== '' && base !== cur) {
    return reply.code(409).send({ conflict: true, message: "This task's notes changed elsewhere since you loaded them.", content: t.content, content_rev: cur, title: t.title });
  }
  const f = { content: String(b.content ?? '') };
  if (b.title !== undefined && b.title !== null) f.title = String(b.title);
  let fresh;
  try { fresh = updatePost(req.user.id, t, f); } catch (e) { if (e instanceof ApiError && e.code === 'bp_move_files') throw e; throw new ApiError(422, 'bp_save_failed', e.message); } // a rename that renames folders goes through todo/<id>/rename
  return { ok: true, content_rev: md5(fresh.content), title: fresh.title };
}

// bp_route_unarchive(): back to publish with the done axis cleared. `was` = what it cleared, for the page's Undo (POST todo/<id>/archive).
function unarchive(req) {
  const t = todoOr404(req, 'bp_not_todo', 'No such task.');
  const was = { status: t.status, done: Number(getMeta(t.id, '_todo_done', 0)) ? 1 : 0, done_date: String(getMeta(t.id, '_todo_done_date', '')) };
  setMeta(t.id, '_todo_done', 0);
  setMeta(t.id, '_todo_done_date', '');
  bumpRev(req.user.id);
  updatePost(req.user.id, t, { status: 'publish' });
  // the Undo of a finish names the line the finish answered (the title line); the summary may have replaced it since (LOG_KEY): take that one
  const log = getMeta(t.id, LOG_KEY, null);
  let u = body(req).unlog;
  if (u && typeof u === 'object' && log && String(u.line || '') === log.first && Number(u.journal_id) === log.journal_id) u = { journal_id: log.journal_id, line: log.line };
  run('DELETE FROM post_kv WHERE post_id = :id AND key = :k', { id: t.id, k: LOG_KEY }); // open again: a summary still on its way leaves the day alone
  return { ok: true, id: t.id, status: 'publish', was, ...unlog(req.user.id, t.id, u) };
}
// POST todo/<id>/archive {done?, done_date?}: the inverse of unarchive (the page's Undo): archived again, with the done flag and its date
// as they were (done_date only with done; a missing date = now). Nothing is written to the journal.
function rearchive(req) {
  const t = todoOr404(req, 'bp_not_todo', 'No such task.');
  if (t.status === 'trash') throw new ApiError(404, 'bp_not_todo', 'No such task.');
  const b = body(req), done = b.done === true || b.done === 1 || b.done === '1';
  const date = done ? (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(String(b.done_date || '')) ? String(b.done_date) : mysqlNow()) : '';
  setMeta(t.id, '_todo_done', done ? 1 : 0);
  setMeta(t.id, '_todo_done_date', date);
  bumpRev(req.user.id);
  updatePost(req.user.id, t, { status: 'bp_archived' });
  return { ok: true, id: t.id, status: 'bp_archived', done: done ? 1 : 0, done_date: date };
}

// bp_route_close(): done + archived, then log it on today's journal day (the member's own day), at once with the title; the summary follows
// in the background into that same line (improveLine below). This is what "✓ Finish task" does (2026-12-23:
// a finished task is a line in today's journal); a task that is finished already gets no second line (`already`).
async function close(req) {
  const uid = req.user.id;
  const t = todoOr404(req, 'bp_not_todo', 'No such task.');
  if (t.status === 'bp_archived' && Number(getMeta(t.id, '_todo_done', 0))) { // finished already (a second press, another tab): no second line
    const d = todayRow(uid);
    return { ok: true, todo_id: t.id, done_date: String(getMeta(t.id, '_todo_done_date', '')), journal_id: d.id, journal_content: d.content, appended: '', summarized: false, chat_ids: [], already: true };
  }
  const now = mysqlNow();
  setMeta(t.id, '_todo_done', 1);
  setMeta(t.id, '_todo_done_date', now);
  bumpRev(req.user.id);
  updatePost(uid, t, { status: 'bp_archived' });
  const day = todayRow(uid);
  const chats = childrenOf(uid, t.id, 'chat');
  const hm = memberTime(uid), line = closeLine(t, hm);
  const updated = appendLine(uid, day.id, line);
  const n = randomBytes(8).toString('hex'), summarizing = summaryPrompt(t, chats) !== '';
  setMeta(t.id, LOG_KEY, { journal_id: day.id, first: line, line, n });
  if (summarizing) { const p = improveLine(uid, t, chats, hm, n).catch(() => {}).finally(() => pending.delete(p)); pending.add(p); }
  return { ok: true, todo_id: t.id, done_date: now, journal_id: day.id, journal_content: updated.content, appended: line, summarized: false, summarizing, chat_ids: chats.map((c) => c.id) };
}
// The line a close wrote, kept on the task: { journal_id, first: the title line the close answered, line: what stands in the day now, n: this
// close }. Dropped when the task is opened again.
const LOG_KEY = '_close_log';
let summarize = summarizeTodo;
const pending = new Set();
export const setSummarizer = (f) => { summarize = f || summarizeTodo; }; // tests
export const summariesSettled = () => Promise.all([...pending]); // tests: every summary on its way has landed (or given up)
// After the answer (2026-12-23: the finish acts at once): the summary (seconds; chat/summary.js, '' when Claude is not reachable or it
// timed out) replaces the title in that same line, only while this close still stands (`n`) and the line is in the day exactly as written (a
// line the member changed, or took out, stays theirs). Never a second line. The page sees it through its rev poll (bumpRev).
async function improveLine(uid, t, chats, hm, n) {
  const summary = await summarize(uid, t, chats);
  if (!summary) return;
  const log = getMeta(t.id, LOG_KEY, null);
  if (!log || log.n !== n) return;
  const day = ownedPost(uid, log.journal_id, 'journal');
  if (!day || day.status === 'trash') return;
  const at = day.content.lastIndexOf(log.line + '\n');
  if (at < 0 || (at > 0 && day.content[at - 1] !== '\n')) return;
  const next = closeLine(t, hm, summary);
  if (next === log.line) return;
  updatePost(uid, day, { content: day.content.slice(0, at) + next + day.content.slice(at + log.line.length) });
  setMeta(t.id, LOG_KEY, { ...log, line: next });
  bumpRev(uid);
}

// POST todo/<id>/task {date?}: the todo is a task on that day (default: the member's today); 422 while it is an event.
function taskSet(req) {
  const t = todoOr404(req, 'bp_not_todo', 'No such task.');
  return { ok: true, when: setTask(req.user.id, t.id, body(req).date || memberToday(req.user.id)) };
}
// POST todo/<id>/event {date, end_date?, start?, end?, every?, every_n?, until?}: the todo is an event (a task's row is replaced).
function eventSet(req) {
  const t = todoOr404(req, 'bp_not_todo', 'No such task.');
  return { ok: true, when: setEvent(req.user.id, t.id, body(req)) };
}
// POST todo/<id>/carry {carry: true|false}: carry forward on or off (422 unless it is a task with a day); answers the when and the state.
function carrySet(req) {
  const t = todoOr404(req, 'bp_not_todo', 'No such task.');
  const item = changeItem(req.user.id, t.id, { carry: body(req).carry });
  return { ok: true, when: item.when, state: item.state };
}
// DELETE todo/<id>/when: a plain todo again (idempotent).
function whenClear(req) {
  const t = todoOr404(req, 'bp_not_todo', 'No such task.');
  clearWhen(req.user.id, t.id);
  return { ok: true, when: null };
}

// GET todo/states[?closed=1]: the left bar's tasks by state (lib/taskList.js); counts of done / archived always, their lists with closed=1.
function states(req) { return taskStates(req.user.id, ['1', 'true'].includes(String(req.query.closed ?? ''))); }

// The child tasks of any task of the member's (the same answers as projects/steps, lib/taskTree.js, scoped to this task's subtree):
//   GET todo/<id>/steps[?all=1] -> { ok, root, steps };  GET todo/<id>/steps/<sid> -> { ok, step };
//   POST todo/<id>/steps {title, notes?, under?, prompt?, top?} -> { ok, step };  POST todo/<id>/steps/<sid> {title?, notes?, under?, prompt?, state?}
const SID = `${ID}/steps/:sid(^\\d+$)`;
const rootOf = (req) => rootOfTask(req.user.id, req.params.id);

// The task tree (lib/allTasks.js): GET todo/tree?parent=&filter=&offset=&limit=, GET todo/find?q=&filter=, POST todo/bulk {ids, action, ...},
// GET todo/rows?ids=, POST todo/<id>/rename {title}, POST todo/<id>/move {parent, before}, POST todo/<id>/pause, POST todo/<id>/resume.
const q = (req) => req.query || {};

export async function todoRoutes(app) {
  app.get('/todo/tree', (req) => treeChildren(req.user.id, q(req)));
  app.get('/todo/find', (req) => treeFind(req.user.id, q(req)));
  app.get('/todo/rows', (req) => treeRows(req.user.id, q(req).ids));
  app.post('/todo/bulk', withWord((req) => bulkTasks(req.user.id, body(req))));
  app.get('/todo/move-ask', (req) => ({ ok: true, ask: askMoveFiles(req.user.id) })); // "Always ask" before a move that moves folders
  app.put('/todo/move-ask', (req) => ({ ok: true, ask: setAskMoveFiles(req.user.id, body(req).ask !== false) }));
  app.post(`${ID}/rename`, withWord(async (req) => ({ ok: true, ...(await renameTask(req.user.id, req.params.id, body(req).title, body(req).move_files === true, body(req).folders)) }))); // {title, move_files?, folders?: the list the page showed}
  app.post(`${ID}/move`, withWord(async (req) => ({ ok: true, ...(await moveTask(req.user.id, req.params.id, body(req))) })));
  app.post(`${ID}/pause`, (req) => ({ ok: true, ...setPaused(req.user.id, req.params.id, true) }));
  app.post(`${ID}/resume`, (req) => ({ ok: true, ...setPaused(req.user.id, req.params.id, false) }));
  app.get(`${ID}/steps`, (req) => { const root = rootOf(req); return { ok: true, root, steps: listSteps(req.user.id, root, { all: !!req.query.all }), finished: finishedCount(req.user.id, root) }; });
  app.get(SID, (req) => ({ ok: true, step: showStep(req.user.id, rootOf(req), req.params.sid) }));
  app.post(`${ID}/steps`, (req) => ({ ok: true, step: addStep(req.user.id, rootOf(req), body(req)) }));
  app.post(`${SID}/move`, withWord(async (req) => ({ ok: true, step: await moveStepFiles(req.user.id, rootOf(req), req.params.sid, body(req), body(req).move_files === true) }))); // {before: <sibling id>|null, parent?, move_files?}
  app.post(SID, withWord(async (req) => ({ ok: true, step: await changeStepFiles(req.user.id, rootOf(req), req.params.sid, body(req), body(req).move_files === true) })));
  app.get('/todo/states', states);
  app.post(`${ID}/task`, taskSet);
  app.post(`${ID}/event`, eventSet);
  app.post(`${ID}/carry`, carrySet);
  app.delete(`${ID}/when`, whenClear);
  app.get(`${ID}/well`, well);
  app.post(`${ID}/note`, noteSave);
  app.post(`${ID}/unarchive`, unarchive);
  app.post(`${ID}/archive`, rearchive);
  app.post(`${ID}/close`, close);
}
