// calendar.js (routes): bp/v1/calendar (lib/calendar.js, docs/design/calendar.md). The per-todo routes (todo/<id>/{task,event,when}) are in todo.js.
//   GET  calendar?from=&to=[&project=<path>][&todo=<id>] -> { days: {date: {items, jobs?, written?, projects?, todos?}}, unfinished, carried, jobs?, jobs_truncated? }   (at most 400 days; shapes in the node-app skill)
//   GET  calendar/counts                    -> { "": n, "p<project path>": n, "t<todo id>": n, ev: { <id>: day } }   what is on the calendar from today on, per scope
//   POST calendar/task  {date, title}      -> the new todo (the posts shape) + `when`          the "Add task" button on a day
//   POST calendar/event {date, title, end_date?, start?, end?, every?, every_n?, until?}   the "Schedule event" button on a day
// A todo made here goes through createPost (tier cap, links, rev) and the RECENT list exactly like POST todo, then gets its "when" in
// the same transaction: if the "when" is refused no todo is left behind.
import { createHash, timingSafeEqual } from 'node:crypto';
import { ApiError, asWriter, ownedPost, toWpPost } from '../lib/posts.js';
import { get } from '../lib/db.js';
import { addDays, addWithWhen, changeItem, validateChange, clearWhen, counts, dayWords, eventDays, itemOf, memberToday, range, whenOf } from '../lib/calendar.js';
import { calendarCredential } from '../lib/chatd.js';
import { readyError } from '../lib/ready.js';
import { addStep, claimStep, listSteps, resumeOf, rootFor, setResume, showStep, takeResume, unclaimStep } from '../lib/taskTree.js';
import { changeStepFiles, moveStepFiles, withWord } from '../lib/folderMove.js';
import { toolOn } from '../lib/schedule.js';
import { renameTask } from '../lib/allTasks.js';

const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

function makeTodo(req, reply, kind) {
  const p = addWithWhen(req.user.id, body(req), kind);
  return reply.code(201).send({ ...toWpPost(p), when: whenOf(req.user.id, p.id) });
}

export async function calendarRoutes(app) {
  app.get('/calendar/counts', (req) => ({ ...counts(req.user.id), ev: eventDays(req.user.id) })); // ev: { <task id>: 'YYYY-MM-DD' } the member's events (list icon + MM/DD)
  app.get('/calendar', (req) => {
    const q = req.query || {};
    return range(req.user.id, String(q.from ?? ''), String(q.to ?? ''), { project: q.project ? String(q.project) : '', todo: q.todo });
  });
  app.post('/calendar/task', (req, reply) => makeTodo(req, reply, 'task'));
  app.post('/calendar/event', (req, reply) => makeTodo(req, reply, 'event'));
}

// ---- the member's workspace (mam-calendar): PUBLIC bearer routes under /api/bp/v1/calendar/<uid>/..., mounted in index.js ----
//   GET    /<uid>/status                  -> { ok, today, schedule }       today = the member's own day; schedule = job runs are in the list
//   GET    /<uid>/items?from&to&project&todo  -> { ok, today, ...range() }   from default today, to default from + 29 days
//   POST   /<uid>/task {date, title}      -> 201 { ok, item }
//   POST   /<uid>/event {date, title, end_date?, start?, end?, every?, every_n?, until?}   -> 201 { ok, item }
//   PATCH  /<uid>/todos/<id> {title?, move_files?, kind?, date?, end_date?, start?, end?, all_day?, every?, every_n?, until?, no_repeat?, carry?}  -> { ok, item }
//   DELETE /<uid>/todos/<id>/when         -> { ok, item }                  a plain todo again (the todo is NOT deleted)
// item = {id, title, when, state} read back from what is stored. Day fields take today | tomorrow | yesterday | +N | -N (the member's own day).
// Auth = Authorization: Bearer <calendarCredential(uid)>, recomputed from the uid in the path (as routes/schedule.js); every lookup is scoped to that uid.
const digest = (s) => createHash('sha256').update(String(s)).digest();
const same = (a, b) => timingSafeEqual(digest(a), digest(b));
function auth(req, reply, done) {
  const uid = Number(req.params.id);
  const bearer = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1] || '';
  const ok = Number.isInteger(uid) && uid > 0 && get('SELECT 1 AS x FROM users WHERE id = :uid', { uid }) && bearer && same(bearer, calendarCredential(uid));
  done(ok ? readyError(uid) || undefined : new ApiError(401, 'bp_calendar_auth', 'bad credential'));
}

export async function calendarSandboxRoutes(app) {
  // every write here is the session's (mam-calendar, mam-task): a saved version of a body or title it changes names it (posts.js asWriter)
  app.addHook('onRoute', (opts) => { const h = opts.handler; opts.handler = function (req, reply) { return asWriter('session', () => h.call(this, req, reply)); }; });
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, text, done) => {
    if (!text) return done(null, {});
    try { done(null, JSON.parse(text)); } catch { const e = new Error('Invalid JSON body.'); e.statusCode = 400; e.code = 'rest_invalid_json'; done(e); }
  });
  const o = { onRequest: auth };
  const uidOf = (req) => Number(req.params.id);
  app.get('/:id/status', o, (req) => ({ ok: true, today: memberToday(uidOf(req)), schedule: toolOn(uidOf(req)) }));
  app.get('/:id/items', o, (req) => {
    const uid = uidOf(req), q = dayWords(uid, req.query || {}, ['from', 'to']);
    const today = memberToday(uid);
    const from = q.from ? String(q.from) : today;
    const to = q.to ? String(q.to) : (/^\d{4}-\d{2}-\d{2}$/.test(from) ? addDays(from, 29) : from);
    return { ok: true, today, ...range(uid, from, to, { project: q.project ? String(q.project) : '', todo: q.todo }) };
  });
  app.post('/:id/task', o, (req, reply) => {
    const uid = uidOf(req), p = addWithWhen(uid, dayWords(uid, body(req)), 'task');
    return reply.code(201).send({ ok: true, item: itemOf(uid, p.id) });
  });
  app.post('/:id/event', o, (req, reply) => {
    const uid = uidOf(req), p = addWithWhen(uid, dayWords(uid, body(req)), 'event');
    return reply.code(201).send({ ok: true, item: itemOf(uid, p.id) });
  });
  // a new TITLE of a task with (or holding) a folder renames folders: refused 409 bp_move_files with the folders unless the body says move_files
  // (mam-calendar change --title T --move-files), then done through the rename route's code (2026-12-22: every place that can rename asks)
  app.patch('/:id/todos/:tid', o, withWord(async (req) => {
    const uid = uidOf(req), b = body(req), { title, move_files: mf, ...rest } = b;
    let moved = [];
    const has = Object.keys(rest).length > 0 || title === undefined;
    const words = has ? dayWords(uid, rest) : null;
    if (title !== undefined) {
      const t = ownedPost(uid, req.params.tid, 'todo');
      if (!t) throw new ApiError(404, 'bp_not_todo', 'No such task.');
      const nt = String(title ?? '').trim();
      if (!nt) throw new ApiError(422, 'bp_no_title', 'The title cannot be empty.');
      // the other fields are checked BEFORE the rename (it moves folders and closes sessions): a bad date must not leave a half-done request
      if (nt !== t.title && has) validateChange(uid, t.id, words);
      if (nt !== t.title) moved = (await renameTask(uid, t.id, nt, mf === true)).moved;
    }
    return { ok: true, item: has ? changeItem(uid, req.params.tid, words) : itemOf(uid, req.params.tid), ...(moved.length ? { moved } : {}) };
  }));
  app.delete('/:id/todos/:tid/when', o, (req) => {
    const uid = uidOf(req), t = ownedPost(uid, req.params.tid, 'todo');
    if (!t) throw new ApiError(404, 'bp_not_todo', 'No such task.');
    clearWhen(uid, t.id);
    return { ok: true, item: itemOf(uid, t.id) };
  });
  // ---- mam-task: the steps of the project a session runs in (lib/taskTree.js). `cwd` = the session's
  // folder as a path under the member's projects, `seat` = 1 | 2. Every answer names the project it resolved.
  //   GET    /<uid>/steps?cwd&seat[&all=1]        -> { ok, project, root, steps, resume }      the open tree (all: closed ones too), this seat's resume note
  //   GET    /<uid>/steps/<id>?cwd                -> { ok, project, step }                     with notes and children
  //   POST   /<uid>/steps {cwd, title, notes?, under?, prompt?, top?}                          -> 201 { ok, project, step }
  //   PATCH  /<uid>/steps/<id> {cwd, title?, notes?, under?, prompt?, state?}                  state = open | done | wontdo
  //   POST   /<uid>/steps/<id>/move {cwd, before: <sibling id>|null, parent?}                  -> { ok, project, step }
  //   POST   /<uid>/steps/<id>/claim {cwd, seat}  -> { ok, step } | 409 bp_task_claimed        DELETE the same = drop this seat's claim
  //   PUT    /<uid>/resume {cwd, seat, text}      -> { ok, project, resume }                   POST /<uid>/resume/take {cwd, seat} = read and clear
  const src = (req) => ({ ...(req.query || {}), ...body(req) });
  const at = (req) => { const s = src(req), uid = uidOf(req); return { uid, s, root: rootFor(uid, s.cwd) }; };
  app.get('/:id/steps', o, (req) => { const { uid, s, root } = at(req); return { ok: true, project: root.project, project_title: root.name || root.title, root, steps: listSteps(uid, root, { all: !!s.all }), resume: resumeOf(root, s.seat) }; });
  app.get('/:id/steps/:tid', o, (req) => { const { uid, root } = at(req); return { ok: true, project: root.project, project_title: root.name || root.title, step: showStep(uid, root, req.params.tid) }; });
  app.post('/:id/steps', o, (req, reply) => { const { uid, s, root } = at(req); return reply.code(201).send({ ok: true, project: root.project, project_title: root.name || root.title, step: addStep(uid, root, s, { by: 'session' }) }); });
  app.patch('/:id/steps/:tid', o, withWord(async (req) => { const { uid, s, root } = at(req); return { ok: true, project: root.project, project_title: root.name || root.title, step: await changeStepFiles(uid, root, req.params.tid, s, s.move_files === true) }; })); // a title that renames folders: move_files (mam-task change --move-files)
  app.post('/:id/steps/:tid/move', o, withWord(async (req) => { const { uid, s, root } = at(req); return { ok: true, project: root.project, project_title: root.name || root.title, step: await moveStepFiles(uid, root, req.params.tid, s, s.move_files === true) }; })); // {cwd, before: <sibling id>|null, parent?, move_files?: a session must say so (mam-task move --move-files)}
  app.post('/:id/steps/:tid/claim', o, (req) => { const { uid, s, root } = at(req); return { ok: true, project: root.project, project_title: root.name || root.title, step: claimStep(uid, root, req.params.tid, s.seat) }; });
  app.delete('/:id/steps/:tid/claim', o, (req) => { const { uid, s, root } = at(req); return { ok: true, project: root.project, project_title: root.name || root.title, step: unclaimStep(uid, root, req.params.tid, s.seat) }; });
  app.put('/:id/resume', o, (req) => { const { uid, s, root } = at(req); return { ok: true, project: root.project, project_title: root.name || root.title, resume: setResume(uid, root, s.seat, s.text) }; });
  app.post('/:id/resume/take', o, (req) => { const { uid, s, root } = at(req); return { ok: true, project: root.project, project_title: root.name || root.title, resume: takeResume(uid, root, s.seat) }; });
}
