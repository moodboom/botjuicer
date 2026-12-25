// calendar.js: the "when" of a todo (docs/design/calendar.md; table todo_when, migration 024). No row = a todo; kind 'task' = a todo with a
// day; kind 'event' = a todo with a start and an end (minutes of the day) or all day on one or more days, optionally repeating.
// Everything here is wall-clock: days are YYYY-MM-DD strings worked on as UTC day numbers (no time zones, no DST); `tz` is only stored.
// A repeating event is ONE row; occurrences() works out the days it falls on inside a range, bounded by the range, never by the rule.
import { all, get, getUserKv, run, tx } from './db.js';
import { ApiError, bumpRev, createPost, ownedPost, updatePost } from './posts.js';
import { recentsAdd } from './recents.js';
import { memberDate } from './journal.js';
import { listJobs, toolOn } from './schedule.js';
import { next as cronNext, parse as cronParse } from './cron.js';
import { projectsOf } from './wikilinks.js';
import { listRegistry } from './registry.js';
import { projectState, taskState } from './taskState.js';

const DAY = 86400000;
export const EVERY = ['day', 'weekday', 'week', 'month', 'year'];
export const MAX_RANGE_DAYS = 400;
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n) => String(n).padStart(2, '0');
const bad = (code, message) => new ApiError(422, code, message);

// ---- dates and minutes ----------------------------------------------------

// A real day in YYYY-MM-DD (2026-02-30 is not).
export function isDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s ?? ''));
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}
// A day string as a day number (days since 1970-01-01) and back.
export const dayNum = (s) => { const [y, m, d] = s.split('-').map(Number); return Math.round(Date.UTC(y, m - 1, d) / DAY); };
export const dayStr = (n) => { const d = new Date(n * DAY); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
export const addDays = (s, n) => dayStr(dayNum(s) + n);
const dowOf = (n) => new Date(n * DAY).getUTCDay(); // 0 = Sunday
const dateParts = (n) => { const d = new Date(n * DAY); return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()]; };
const daysIn = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

// "HH:MM" (also "H:MM") as minutes of the day 0..1439; null for empty/absent; 422 for anything else.
export function parseHM(s, what = 'time') {
  if (s === undefined || s === null || s === '') return null;
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(s).trim());
  if (!m) throw bad('bp_bad_time', `The ${what} must be a time like 15:00.`);
  return Number(m[1]) * 60 + Number(m[2]);
}
export const fmtHM = (min) => (min === null || min === undefined ? null : `${pad(Math.floor(min / 60))}:${pad(min % 60)}`);
const needDate = (s, what) => { if (!isDate(s)) throw bad('bp_bad_date', `The ${what} must be a real day like 2026-12-18.`); return String(s); };

// ---- occurrences ------------------------------------------------------------

// The start days (day numbers) of a repeating row inside [lo, hi] (day numbers), from `first`, every n, to `last` (a day number or Infinity).
function startsOf(every, n, first, last, lo, hi) {
  const out = [];
  lo = Math.max(lo, first); hi = Math.min(hi, last);
  if (lo > hi) return out;
  if (every === 'day' || every === 'week') {
    const step = every === 'day' ? n : 7 * n;
    for (let d = first + Math.ceil((lo - first) / step) * step; d <= hi; d += step) out.push(d); // jumps to the range, never walks from `first`
  } else if (every === 'weekday') {
    const ord = (d) => Math.floor((d - 4) / 7) * 5 + Math.min(((dowOf(d) + 6) % 7), 4); // weekday ordinal; day 4 = Monday 1970-01-05
    let f = first;
    while (dowOf(f) === 0 || dowOf(f) === 6) f++; // a start on a weekend begins on the Monday
    for (let d = Math.max(lo, f); d <= hi; d++) {
      if (dowOf(d) === 0 || dowOf(d) === 6) continue;
      if ((ord(d) - ord(f)) % n === 0) out.push(d);
    }
  } else if (every === 'month' || every === 'year') {
    const [fy, fm, fd] = dateParts(first);
    const mi = (y, m) => y * 12 + (m - 1);
    const [ly, lm] = dateParts(lo), [hy, hm] = dateParts(hi);
    const unit = every === 'month' ? 1 : 12;
    for (let k = mi(ly, lm); k <= mi(hy, hm); k++) {
      if (every === 'year' && (k % 12) !== (fm - 1)) continue;
      if ((k - mi(fy, fm)) % (unit * n) !== 0) continue;
      const y = Math.floor(k / 12), m = (k % 12) + 1;
      if (fd > daysIn(y, m)) continue; // a month without that day (the 31st, Feb 29) is skipped
      const d = Math.round(Date.UTC(y, m - 1, fd) / DAY);
      if (d >= lo && d <= hi) out.push(d);
    }
  }
  return out;
}

// The days in [from, to] (YYYY-MM-DD) on which a todo_when row falls, as sorted day strings. A task is its day; an all-day event spans
// date..end_date (every day listed); a repeating event repeats from `date` (every / every_n / until), each occurrence the same length.
export function occurrences(row, from, to) {
  const lo = dayNum(from), hi = dayNum(to);
  const first = dayNum(row.date);
  const len = row.end_date ? dayNum(row.end_date) - first : 0;
  const days = new Set();
  const add = (s, e) => { for (let d = Math.max(s, lo); d <= Math.min(e, hi); d++) days.add(d); };
  if (!row.every) add(first, first + len);
  else {
    const last = row.until ? dayNum(row.until) : Infinity;
    for (const s of startsOf(row.every, Math.max(1, row.every_n || 1), first, last, lo - len, hi)) add(s, s + len);
  }
  return [...days].sort((a, b) => a - b).map(dayStr);
}

// ---- reading and labels ------------------------------------------------------

const rowOf = (uid, todo) => get('SELECT * FROM todo_when WHERE todo = :todo AND uid = :uid', { todo, uid });
const dayLabel = (s) => { const n = dayNum(s); const [, m, d] = dateParts(n); return `${DOW[dowOf(n)]} ${d} ${MON[m - 1]}`; };
const shortDay = (s) => { const [, m, d] = dateParts(dayNum(s)); return `${d} ${MON[m - 1]}`; };
const UNIT = { day: 'day', weekday: 'weekday', week: 'week', month: 'month', year: 'year' };
// 'every week', 'every 2 months', 'every weekday', plus ' until 30 Jun'.
export function ruleWords(r, withUntil = true) {
  if (!r.every) return '';
  const n = r.every_n || 1;
  return `every ${n > 1 ? `${n} ${UNIT[r.every]}s` : UNIT[r.every]}${withUntil && r.until ? ` until ${shortDay(r.until)}` : ''}`;
}
const timesOf = (r) => (r.start_min === null || r.start_min === undefined ? '' : `${fmtHM(r.start_min)} - ${fmtHM(r.end_min)}`);
// The next day on or after `today` a repeating row falls on (null = over). Windows of 800 days, at most 12 (a Feb 29 rule is the long gap).
function nextOf(r, today) {
  let from = today;
  for (let i = 0; i < 12; i++) {
    const to = addDays(from, 799);
    const d = occurrences(r, from, to)[0];
    if (d) return d;
    if (r.until && to >= r.until) return null;
    from = addDays(to, 1);
  }
  return null;
}
// The "when" the todo pane reads: null (a plain todo) or {kind, date, end_date, start, end, every, every_n, until, text, rule?, next?}.
export function whenView(r, today) {
  if (!r) return null;
  let text;
  if (r.every) text = [ruleWords(r, false), timesOf(r), r.until ? `until ${shortDay(r.until)}` : ''].filter(Boolean).join(' ');
  else if (r.end_date && r.end_date !== r.date) text = `${dayLabel(r.date)} - ${dayLabel(r.end_date)}`;
  else text = [dayLabel(r.date), timesOf(r)].filter(Boolean).join(' ');
  const w = {
    kind: r.kind, date: r.date, end_date: r.end_date || null, start: fmtHM(r.start_min), end: fmtHM(r.end_min),
    every: r.every || null, every_n: r.every_n || 1, until: r.until || null, text, carry: r.kind === 'task' && !!r.carry,
  };
  if (r.every) { w.rule = ruleWords(r); w.next = nextOf(r, today); }
  return w;
}
export const memberToday = (uid) => memberDate(uid);
// The member's minute of the day (0-1439) in their own zone (the server's own clock when they have set none, as memberDate does).
export function memberNowMin(uid, ms = Date.now()) {
  const z = String(getUserKv(uid, 'tz', '') || '');
  if (z) {
    try {
      const o = {};
      for (const q of new Intl.DateTimeFormat('en-CA', { timeZone: z, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(ms)) o[q.type] = q.value;
      return Number(o.hour) * 60 + Number(o.minute);
    } catch { /* unknown zone: server clock */ }
  }
  const d = new Date(ms);
  return d.getHours() * 60 + d.getMinutes();
}
// The six states (lib/taskState.js) of a todo from its todo_when row (or null), its done and archived facts.
export const stateOfRow = (r, done, archived, today, nowMin) => taskState(
  { archived, done, date: r ? r.date : null, end_date: r ? r.end_date : null, start_min: r ? r.start_min : null, end_min: r ? r.end_min : null,
    kind: r ? r.kind : null, every: r ? r.every : null, until: r ? r.until : null, carry: r ? !!r.carry : false }, today, nowMin);
// Rule D (lib/allTasks.js): a project is a task with a folder that has had a session. projectOf(id) -> {paused} or null; projectsByRule(uid) -> Map id -> {paused}.
const KV_ON = "IN ('1', 'true')";
export function projectOf(id) {
  const r = get(`SELECT EXISTS (SELECT 1 FROM post_kv k WHERE k.post_id = d.todo AND k.key = '_paused' AND k.value ${KV_ON}) AS paused FROM task_dir d
    JOIN post_kv h ON h.post_id = d.todo AND h.key = '_had_session' AND h.value ${KV_ON} WHERE d.todo = :id`, { id });
  return r ? { paused: !!r.paused } : null;
}
export function projectsByRule(uid) {
  const m = new Map();
  for (const r of all(`SELECT d.todo, EXISTS (SELECT 1 FROM post_kv k WHERE k.post_id = d.todo AND k.key = '_paused' AND k.value ${KV_ON}) AS paused FROM task_dir d
    JOIN post_kv h ON h.post_id = d.todo AND h.key = '_had_session' AND h.value ${KV_ON} WHERE d.uid = :uid`, { uid })) m.set(r.todo, { paused: !!r.paused });
  return m;
}
export function whenOf(uid, todoId) { return whenView(rowOf(uid, todoId), memberDate(uid)); }

// ---- writing -----------------------------------------------------------------

function zoneOf(uid) {
  const z = String(getUserKv(uid, 'tz', '') || '');
  if (z) { try { new Intl.DateTimeFormat('en-CA', { timeZone: z }); return z; } catch { /* unknown zone */ } }
  return 'UTC';
}
const save = (uid, todo, c) => {
  const t = Math.floor(Date.now() / 1000);
  run(`INSERT INTO todo_when (todo, uid, kind, date, end_date, start_min, end_min, tz, every, every_n, until, created_at, updated_at)
       VALUES (:todo, :uid, :kind, :date, :end_date, :start_min, :end_min, :tz, :every, :every_n, :until, :t, :t)
       ON CONFLICT (todo) DO UPDATE SET kind = excluded.kind, date = excluded.date, end_date = excluded.end_date, start_min = excluded.start_min,
         end_min = excluded.end_min, tz = excluded.tz, every = excluded.every, every_n = excluded.every_n, until = excluded.until, updated_at = excluded.updated_at,
         carry = CASE WHEN excluded.kind = 'task' THEN todo_when.carry ELSE 0 END`,
  { todo, uid, tz: zoneOf(uid), t, ...c });
  bumpRev(uid);
};

// Validates a task's day. Returns the columns to store.
export function checkTask(date) { return { kind: 'task', date: needDate(date, 'day'), end_date: null, start_min: null, end_min: null, every: null, every_n: 1, until: null }; }

// Validates an event's fields (strings: date, end_date, start, end, every, every_n, until) against the row the todo has now (the rule is
// kept when `every` is absent and the row is already an event; an explicit '' / null clears it). Returns the columns to store.
export function checkEvent(f, cur) {
  const date = needDate(f.date, 'day');
  let end_date = f.end_date === undefined || f.end_date === null || f.end_date === '' ? null : needDate(f.end_date, 'end day');
  let start_min = parseHM(f.start, 'start'), end_min = parseHM(f.end, 'end');
  if (start_min === null && end_min !== null) throw bad('bp_bad_time', 'An end time needs a start time.');
  if (start_min !== null && end_min === null) end_min = Math.min(start_min + 60, 1439);
  if (start_min !== null && end_min <= start_min) throw bad('bp_bad_time', 'The end must be after the start on the same day.');
  if (end_date === date) end_date = null;
  if (end_date !== null && end_date < date) throw bad('bp_bad_date', 'The last day cannot be before the first day.');
  if (start_min !== null && end_date !== null) throw bad('bp_bad_date', 'An event with times is on one day; use All day for several days.');
  const old = cur && cur.kind === 'event' ? cur : null;
  let every = f.every === undefined ? (old ? old.every : null) : (f.every || null);
  if (every !== null && !EVERY.includes(String(every))) throw bad('bp_bad_repeat', `The repeat must be one of: ${EVERY.join(', ')}.`);
  let every_n = 1, until = null;
  if (every !== null) {
    const n = f.every_n === undefined || f.every_n === null || f.every_n === '' ? (f.every === undefined && old ? old.every_n : 1) : Number(f.every_n);
    if (!Number.isInteger(n) || n < 1 || n > 366) throw bad('bp_bad_repeat', 'The repeat interval must be a whole number from 1 to 366.');
    every_n = n;
    until = f.until === undefined ? (old ? old.until : null) : f.until === null || f.until === '' ? null : needDate(f.until, 'until day');
    if (until !== null && until < date) throw bad('bp_bad_date', 'The repeat cannot end before the first day.');
  }
  return { kind: 'event', date, end_date, start_min, end_min, every, every_n, until };
}

// Make or move a task. An event must be removed first (422).
export function setTask(uid, todoId, date) {
  const c = checkTask(date), cur = rowOf(uid, todoId);
  if (cur && cur.kind === 'event') throw bad('bp_is_event', 'This is an event. Remove it as an event first.');
  save(uid, todoId, c);
  return whenOf(uid, todoId);
}
// Make or change an event (a task's row is replaced).
export function setEvent(uid, todoId, f) {
  const c = checkEvent(f || {}, rowOf(uid, todoId));
  save(uid, todoId, c);
  return whenOf(uid, todoId);
}
// Back to a plain todo; idempotent.
export function clearWhen(uid, todoId) {
  if (run('DELETE FROM todo_when WHERE todo = :todo AND uid = :uid', { todo: todoId, uid }).changes) bumpRev(uid);
}

// ---- the range ------------------------------------------------------------------

const doneSql = "(p.status = 'bp_archived' OR COALESCE(k.value, '') IN ('1', 'true'))";
const JOIN = "FROM todo_when w JOIN posts p ON p.id = w.todo LEFT JOIN post_kv k ON k.post_id = p.id AND k.key = '_todo_done'";
const COLS = 'w.*, p.title AS title, p.status AS status, COALESCE(k.value, \'\') IN (\'1\', \'true\') AS fin, ' + doneSql + ' AS done';
const notFound = () => new ApiError(404, 'bp_not_found', 'Not found.');

// A todo and everything under it in the todo tree (the member's own).
function subtree(uid, id) {
  return new Set(all(`WITH RECURSIVE t(id) AS (SELECT id FROM posts WHERE id = :id AND user_id = :uid AND type = 'todo'
    UNION SELECT p.id FROM posts p JOIN t ON p.parent_id = t.id WHERE p.user_id = :uid AND p.type = 'todo') SELECT id FROM t`, { id, uid }).map((r) => r.id));
}

// A link's target (links.kind 'proj') is a project id: a GitHub repo id, or MINUS the registry row id (wikilinks.js projectsOf names the
// GitHub ones, the registry the rest). Map of String(id) -> project path; every registry row is in it (also one a GitHub repo shadows).
function projectMap(uid) {
  const m = new Map();
  for (const r of listRegistry(uid)) m.set(String(-r.id), r.full_path);
  for (const p of projectsOf(uid)) m.set(String(p.id), p.path);
  return m;
}

// ---- the member's day clock (jobs) -------------------------------------------------

// Day and HH:MM of an instant in a zone, and the instant a day starts there (DST-safe to the hour, which is all a bucket needs).
function zoneClock(tz) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const parts = (ms) => { const o = {}; for (const q of f.formatToParts(ms)) o[q.type] = q.value; return o; };
  const offset = (ms) => { const o = parts(ms); return Date.UTC(+o.year, +o.month - 1, +o.day, +o.hour, +o.minute, +o.second) - Math.floor(ms / 1000) * 1000; };
  return {
    day: (ms) => { const o = parts(ms); return `${o.year}-${o.month}-${o.day}`; },
    hm: (ms) => { const o = parts(ms); return `${o.hour}:${o.minute}`; },
    startOf: (day) => { const w = Date.UTC(...day.split('-').map((v, i) => (i === 1 ? +v - 1 : +v))); return w - offset(w - offset(w)); },
  };
}
export const JOB_DAY_CAP = 48; // runs counted per job per day, then `many`
export const JOB_WALK_CAP = 5000; // cron next() calls per request, shared by the member's jobs
const FAILED = new Set(['fail', 'timeout', 'error']); // the job_runs.status values that roll up to 'failed'

// The jobs on the days of [from, to]: {byDay: {date: [{id, name, at, n, status, many?}]}, truncated}.
// Past runs (job_runs, whatever the job's state now) + coming runs (enabled jobs, projected with cron next() from now), one entry per job
// per member day; today holds both. `status`: null for coming only; past: 'failed' if any run that day failed (fail | timeout | error),
// else the status of the day's last run (ok | skipped).
function jobDays(uid, from, to, jobs, now) {
  const clock = zoneClock(zoneOf(uid));
  const lo = clock.startOf(from), hi = clock.startOf(addDays(to, 1));
  const by = new Map(); // `${job}|${day}` -> entry (+ first: the instant of `at`)
  const put = (j, day, ms, status) => {
    const key = `${j.id}|${day}`;
    let e = by.get(key);
    if (!e) by.set(key, e = { id: j.id, name: j.name, day, first: ms, n: 0, status: null, many: false, failed: false });
    if (e.n >= JOB_DAY_CAP) { e.many = true; return false; }
    e.n++; e.first = Math.min(e.first, ms);
    if (status) { if (FAILED.has(status)) e.failed = true; e.last = status; }
    return true;
  };
  const byId = new Map(jobs.map((j) => [j.id, j]));
  if (byId.size) {
    for (const r of all(`SELECT job_id, at, status FROM job_runs WHERE uid = :uid AND at >= :lo AND at < :hi ORDER BY at, id`, { uid, lo: Math.floor(lo / 1000), hi: Math.ceil(hi / 1000) })) {
      const j = byId.get(r.job_id);
      if (j) put(j, clock.day(r.at * 1000), r.at * 1000, r.status);
    }
  }
  let truncated = false, calls = 0;
  const enabled = jobs.filter((j) => j.enabled);
  const start = Math.max(now, lo);
  if (enabled.length && start < hi) {
    const share = Math.max(1, Math.floor(JOB_WALK_CAP / enabled.length));
    for (const j of enabled) {
      let c; try { c = cronParse(j.cron); } catch { continue; }
      let after = start - 1, mine = 0;
      for (;;) {
        if (mine >= share || calls >= JOB_WALK_CAP) { truncated = true; break; }
        mine++; calls++;
        const n = cronNext(c, j.tz, after);
        if (n === null || n >= hi) break;
        const day = clock.day(n);
        if (put(j, day, n, null)) after = n;
        else after = clock.startOf(addDays(day, 1)) - 1; // over the day's cap: on to the next day
      }
    }
  }
  const byDay = {};
  for (const e of by.values()) {
    const entry = { id: e.id, name: e.name, at: clock.hm(e.first), n: e.n, status: e.failed ? 'failed' : (e.last || null) };
    if (e.many) entry.many = true;
    (byDay[e.day] ||= []).push({ ...entry, _t: e.first });
  }
  for (const list of Object.values(byDay)) { list.sort((a, b) => a._t - b._t || a.id - b.id); for (const x of list) delete x._t; }
  return { byDay, truncated };
}

// GET calendar: the member's tasks, events, journal days and (with the schedule tool) jobs on the days of [from, to] (at most 400 days;
// 422 beyond), only days that have something. Shapes: docs/design/calendar.md and the node-app skill ("Calendar"):
// {days: {date: {items: [{id, title, kind, done, start, end, end_date, repeat, projects, under, carry, state}], jobs?: [{id, name, at, n, status, many?}],
//   written?: true, projects?: [path], todos?: [id]}}, unfinished, carried: [item + date] (today's range only: tasks of an earlier day with carry on, not done), jobs?: [GET schedule's jobs], jobs_truncated?: true}
// An event is never done (decision 12). project= (a project path; unknown = 404) and todo= (the todo and everything under it) narrow all four kinds.
export function range(uid, from, to, { project, todo, now = Date.now() } = {}) { // `now` is for tests
  needDate(from, 'from day'); needDate(to, 'to day');
  if (to < from) throw bad('bp_bad_range', 'The range ends before it starts.');
  if (dayNum(to) - dayNum(from) + 1 > MAX_RANGE_DAYS) throw bad('bp_bad_range', `A range is at most ${MAX_RANGE_DAYS} days.`);
  const pmap = projectMap(uid);
  if (project && ![...pmap.values()].includes(String(project))) throw notFound();
  let only = null;
  if (todo !== undefined && todo !== null && todo !== '') {
    only = subtree(uid, Number(todo));
    if (!only.size) throw notFound();
  }
  const pathsOf = (targets) => [...new Set(targets.map((t) => pmap.get(String(t))).filter(Boolean))].sort();
  const p = { uid, from, to };
  const rows = [
    ...all(`SELECT ${COLS} ${JOIN} WHERE w.uid = :uid AND w.every IS NULL AND p.status != 'trash'
      AND ((w.date >= :from AND w.date <= :to) OR (w.end_date IS NOT NULL AND w.date < :from AND w.end_date >= :from))`, p),
    ...all(`SELECT ${COLS} ${JOIN} WHERE w.uid = :uid AND w.every IS NOT NULL AND p.status != 'trash' AND w.date <= :to AND (w.until IS NULL OR w.until >= :from)`, p),
  ].filter((r) => !only || only.has(r.todo));
  const today = memberDate(uid, new Date(now)), nowMin = memberNowMin(uid, now);
  // tasks carried forward onto today (only when the range holds today): a day before today, not done, not archived, carry on
  const carriedRows = from <= today && today <= to
    ? all(`SELECT ${COLS} ${JOIN} WHERE w.uid = :uid AND w.kind = 'task' AND w.carry = 1 AND w.date < :today AND p.status NOT IN ('trash', 'bp_archived') AND NOT ${doneSql}
        ORDER BY w.date, w.todo`, { uid, today }).filter((r) => !only || only.has(r.todo))
    : [];
  const days = {};
  // what the items link to (projects) and sit under (the todo tree)
  const projOf = new Map(), parent = new Map();
  if (rows.length || carriedRows.length) {
    const want = new Set([...rows, ...carriedRows].map((r) => r.todo));
    for (const l of all("SELECT l.src_post_id AS id, l.target FROM links l JOIN todo_when w ON w.todo = l.src_post_id WHERE w.uid = :uid AND l.kind = 'proj'", { uid })) {
      if (want.has(l.id)) (projOf.get(l.id) || projOf.set(l.id, []).get(l.id)).push(l.target);
    }
    for (const t of all("SELECT id, parent_id FROM posts WHERE user_id = :uid AND type = 'todo'", { uid })) parent.set(t.id, t.parent_id || 0);
  }
  const under = (id) => { const out = []; for (let a = parent.get(id); a && out.length < 20 && !out.includes(a) && a !== id; a = parent.get(a)) out.push(a); return out; };
  const projSet = projectsByRule(uid); // the member's projects (rule D): their state does not follow the day's rules
  const itemOfRow = (r, projects) => ({
    id: r.todo, title: r.title, kind: r.kind, done: r.kind === 'event' ? 0 : (r.done ? 1 : 0), start: fmtHM(r.start_min), end: fmtHM(r.end_min),
    end_date: r.end_date || null, repeat: !!r.every, projects, under: under(r.todo),
    carry: r.kind === 'task' && !!r.carry, state: projSet.has(r.todo) ? projectState({ archived: r.status === 'bp_archived' && !r.fin, done: !!r.fin, date: r.date, paused: projSet.get(r.todo).paused }, today)
      : stateOfRow(r, r.kind !== 'event' && !!r.fin, r.status === 'bp_archived' && !r.fin, today, nowMin),
  });
  for (const r of rows) {
    const projects = pathsOf(projOf.get(r.todo) || []);
    if (project && !projects.includes(project)) continue;
    const item = itemOfRow(r, projects);
    for (const d of occurrences(r, from, to)) (days[d] ||= { items: [] }).items.push(item);
  }
  const carried = [];
  for (const r of carriedRows) {
    const projects = pathsOf(projOf.get(r.todo) || []);
    if (project && !projects.includes(project)) continue;
    carried.push({ ...itemOfRow(r, projects), date: r.date });
  }
  for (const d of Object.values(days)) {
    // events first, all-day before timed (then by start), then tasks; ties by id
    const key = (i) => `${i.kind === 'event' ? 0 : 1}${i.start || ''}`;
    d.items.sort((a, b) => key(a).localeCompare(key(b)) || a.id - b.id);
  }
  // journal days: a written day is listed even with no items; under a filter only the days that link to it
  const links = new Map(); // date -> {projects: [path], todos: [id]}
  for (const r of all(`SELECT d.title, l.kind, l.target, t.id AS todo FROM posts d LEFT JOIN links l ON l.src_post_id = d.id
      LEFT JOIN posts t ON l.kind = 'post' AND t.id = CAST(l.target AS INTEGER) AND t.user_id = :uid AND t.type = 'todo' AND t.status != 'trash'
      WHERE d.user_id = :uid AND d.type = 'journal' AND d.status != 'trash' AND d.title >= :from AND d.title <= :to`, p)) {
    const e = links.get(r.title) || links.set(r.title, { targets: [], todos: [] }).get(r.title);
    if (r.kind === 'proj') e.targets.push(r.target); else if (r.todo) e.todos.push(r.todo);
  }
  for (const [date, e] of links) {
    const projects = pathsOf(e.targets), todos = [...new Set(e.todos)].sort((a, b) => a - b);
    if (project && !projects.includes(project)) continue;
    if (only && !todos.some((t) => only.has(t))) continue;
    const d = days[date] ||= { items: [] };
    Object.assign(d, { written: true, projects, todos });
  }
  const out = { days, unfinished: unfinished(uid), carried };
  if (toolOn(uid)) {
    const jobs = listJobs(uid).filter((j) => (!project || j.project === project) && (!only || (j.todo !== null && only.has(j.todo))));
    const { byDay, truncated } = jobDays(uid, from, to, jobs, now);
    for (const [date, list] of Object.entries(byDay)) { const d = days[date] ||= { items: [] }; d.jobs = list; }
    out.jobs = jobs;
    if (truncated) out.jobs_truncated = true;
  }
  return out;
}

// The member's tasks (never events) on a day before today that are not done and not trashed.
export function unfinished(uid) {
  return get(`SELECT COUNT(*) AS n ${JOIN} WHERE w.uid = :uid AND w.kind = 'task' AND w.date < :today AND p.status != 'trash' AND NOT ${doneSql}`,
    { uid, today: memberDate(uid) }).n;
}

// GET calendar/counts: how many things are on the member's calendar from today on, for the muted state of the three kinds of button:
// {"": all, "p<project path>": n, "t<todo id>": n}; a key only when n > 0 ("" always). A thing is a task not done, an event with an
// occurrence today or later (a repeating one with no end, or an `until` of today or later, is one), and (schedule tool) an enabled job.
// A todo counts in each project it links to; a job in its project, or in the todo whose chat it asks in. No roll-up to descendants.
// The member's events by task id -> the day to show beside the title in a list: the next day a repeat falls on (its first day once it is over),
// else its first day. Trashed and archived ones are left out.
export function eventDays(uid) {
  const today = memberDate(uid), out = {};
  for (const r of all(`SELECT w.* ${JOIN} WHERE w.uid = :uid AND w.kind = 'event' AND p.status = 'publish'`, { uid })) out[r.todo] = (r.every && nextOf(r, today)) || r.date;
  return out;
}
export function counts(uid) {
  const today = memberDate(uid);
  const todos = all(`SELECT w.todo ${JOIN} WHERE w.uid = :uid AND p.status != 'trash' AND (
      (w.kind = 'task' AND NOT ${doneSql})
      OR (w.kind = 'event' AND ((w.every IS NULL AND COALESCE(w.end_date, w.date) >= :today) OR (w.every IS NOT NULL AND (w.until IS NULL OR w.until >= :today)))))`, { uid, today }).map((r) => r.todo);
  const out = { '': todos.length };
  const bump = (k) => { out[k] = (out[k] || 0) + 1; };
  for (const id of todos) bump(`t${id}`);
  if (todos.length) {
    const have = new Set(todos), pmap = projectMap(uid);
    const seen = new Set();
    for (const l of all("SELECT l.src_post_id AS id, l.target FROM links l JOIN todo_when w ON w.todo = l.src_post_id WHERE w.uid = :uid AND l.kind = 'proj'", { uid })) {
      const path = pmap.get(String(l.target)), k = `${l.id}|${path}`;
      if (have.has(l.id) && path && !seen.has(k)) { seen.add(k); bump(`p${path}`); }
    }
  }
  if (toolOn(uid)) {
    for (const j of all('SELECT project, todo FROM jobs WHERE uid = :uid AND enabled = 1', { uid })) {
      out[''] += 1;
      if (j.todo) bump(`t${j.todo}`); else if (j.project) bump(`p${j.project}`);
    }
  }
  return out;
}

// ---- Claude's side: day words, the stored item, a change that touches only the fields named (docs/design/calendar.md "Claude", finding 6) ----

// 'today' | 'tomorrow' | 'yesterday' | '+N' | '-N' (days) as the member's own day (their time zone, not the caller's clock); anything else is passed on
// unchanged for the usual date check. Used by the workspace routes and the chat tools, never by the page's own routes.
export function dayWord(uid, s) {
  if (typeof s !== 'string') return s;
  const w = s.trim().toLowerCase(), today = memberDate(uid);
  if (w === 'today') return today;
  if (w === 'tomorrow') return addDays(today, 1);
  if (w === 'yesterday') return addDays(today, -1);
  const m = /^([+-])(\d{1,5})$/.exec(w);
  return m ? addDays(today, (m[1] === '-' ? -1 : 1) * Number(m[2])) : s;
}
// A copy of an object with dayWord applied to the named keys.
export function dayWords(uid, o, keys = ['date', 'end_date', 'until', 'from', 'to']) {
  const out = { ...o };
  for (const k of keys) if (typeof out[k] === 'string') out[k] = dayWord(uid, out[k]);
  return out;
}

// The state of one of the member's todos (lib/taskState.js), with the member's own today and minute.
export function stateOfTodo(uid, todoId, r = rowOf(uid, todoId)) {
  const p = get("SELECT p.status AS status, COALESCE(k.value, '') IN ('1', 'true') AS fin FROM posts p LEFT JOIN post_kv k ON k.post_id = p.id AND k.key = '_todo_done' WHERE p.id = :id AND p.user_id = :uid", { id: Number(todoId), uid });
  if (!p) return null;
  const done = !!p.fin && !(r && r.kind === 'event'), archived = p.status === 'bp_archived' && !p.fin;
  const pf = projectOf(Number(todoId)); // a project (rule D) does not follow the day's rules
  if (pf) return projectState({ archived, done, date: r ? r.date : null, paused: pf.paused }, memberDate(uid));
  return stateOfRow(r, done, archived, memberDate(uid), memberNowMin(uid));
}
// What a write answers: the todo as it is stored now, read back from the database: {id, title, when}; null when it is not the member's todo.
export function itemOf(uid, todoId) {
  const p = get("SELECT id, title FROM posts WHERE id = :id AND user_id = :uid AND type = 'todo'", { id: Number(todoId), uid });
  if (!p) return null;
  const r = rowOf(uid, p.id);
  return { id: p.id, title: p.title, when: whenView(r, memberDate(uid)), state: stateOfTodo(uid, p.id, r) };
}

export const WHEN_FIELDS = ['date', 'end_date', 'start', 'end', 'all_day', 'every', 'every_n', 'until', 'no_repeat', 'carry'];
const IS_EVENT = 'This is an event. Remove it as an event first.';
// Change the "when" of a todo by overlaying ONLY the fields named in `f` on what it has now, then validating the result like a fresh write.
//   date, end_date, start, end, all_day (true = no times), every, every_n, until, no_repeat (true = no repeat), kind ('task' | 'event').
// A named field with null or '' is cleared (end_date, start, end, until). Moving the day of a several-day event moves its last day with it;
// naming a start alone keeps the length (a timed event) and the day; the repeat survives anything that does not name it.
// kind: a plain todo becomes a task or an event, a task an event (its day is kept unless named); an event never becomes a task (422, as the page).
// Returns the todo's "when" as whenOf does. Throws 422 for nothing named, a field a task cannot have, or any value checkEvent / checkTask refuse.
export function changeWhen(uid, todoId, f = {}) {
  f = f && typeof f === 'object' ? f : {};
  const named = (k) => Object.hasOwn(f, k) && f[k] !== undefined;
  const kind = named('kind') && f.kind !== null && f.kind !== '' ? String(f.kind) : null;
  if (kind !== null && kind !== 'task' && kind !== 'event') throw bad('bp_bad_kind', 'The kind must be task or event.');
  let carry = null; // carry forward: true | false, only for a task with a day
  if (named('carry')) {
    if (f.carry !== true && f.carry !== false && f.carry !== 0 && f.carry !== 1) throw bad('bp_bad_carry', 'Carry forward must be true or false.');
    carry = f.carry === true || f.carry === 1;
  }
  const fields = WHEN_FIELDS.filter((k) => k !== 'carry' && named(k));
  if (carry === true) {
    const c0 = rowOf(uid, todoId);
    const willBeTask = c0 && c0.kind === 'task' ? kind !== 'event' : kind === 'task';
    if (!willBeTask) throw bad('bp_no_carry', 'Only a task with a day can be carried forward.');
  }
  if (carry !== null && !kind && !fields.length) { // carry alone
    if (!rowOf(uid, todoId)) { if (carry) throw bad('bp_no_carry', 'Only a task with a day can be carried forward.'); return whenOf(uid, todoId); }
    run("UPDATE todo_when SET carry = :c, updated_at = :t WHERE todo = :todo AND uid = :uid AND kind = 'task'", { c: carry ? 1 : 0, t: Math.floor(Date.now() / 1000), todo: todoId, uid });
    bumpRev(uid);
    return whenOf(uid, todoId);
  }
  if (!kind && !fields.length) throw bad('bp_nothing', 'Nothing to change: name a field.');
  const cur = rowOf(uid, todoId);
  if (cur && cur.kind === 'event' && kind === 'task') throw bad('bp_is_event', IS_EVENT);
  if (!cur && !kind) throw bad('bp_no_when', 'This task has no date yet: say which kind it becomes (task or event) and give its date.');
  if ((named('start') && f.start) && f.all_day === true) throw bad('bp_bad_time', 'A start time and all day cannot both be set.');
  if (f.no_repeat === true && named('every') && f.every) throw bad('bp_bad_repeat', 'A repeat and no repeat cannot both be set.');
  const asTask = (cur ? cur.kind === 'task' : false) ? kind !== 'event' : kind === 'task';
  if (asTask) { // a task is one day
    const extra = fields.filter((k) => k !== 'date');
    if (extra.length) throw bad('bp_is_task', `This is a task: it has only a day (not ${extra.join(', ')}). Make it an event to give it times or a repeat.`);
    save(uid, todoId, checkTask(named('date') ? f.date : cur?.date));
    if (carry !== null) run('UPDATE todo_when SET carry = :c WHERE todo = :todo', { c: carry ? 1 : 0, todo: todoId });
    return whenOf(uid, todoId);
  }
  // an event: the state it has now (or a task's day, or nothing) with the named fields laid over it
  const ev = cur && cur.kind === 'event' ? cur : null;
  const m = { date: cur ? cur.date : undefined, end_date: ev ? ev.end_date : null, start: ev ? fmtHM(ev.start_min) : null, end: ev ? fmtHM(ev.end_min) : null,
    every: ev ? ev.every : null, every_n: ev ? ev.every_n || 1 : 1, until: ev ? ev.until : null };
  if (named('date')) {
    if (m.end_date && !named('end_date') && isDate(f.date)) m.end_date = addDays(f.date, dayNum(m.end_date) - dayNum(m.date)); // the span moves as a whole
    m.date = f.date;
  }
  if (named('end_date')) m.end_date = f.end_date;
  if (f.all_day === true) { m.start = null; m.end = null; }
  if (named('start')) {
    const s = parseHM(f.start, 'start');
    if (s === null) m.end = null;
    else if (!named('end') && ev && ev.start_min !== null) m.end = fmtHM(Math.min(s + (ev.end_min - ev.start_min), 1439)); // the same length
    else if (!named('end')) m.end = null; // checkEvent: one hour
    m.start = f.start;
  }
  if (named('end')) m.end = f.end;
  if (f.no_repeat === true) { m.every = null; m.every_n = 1; m.until = null; }
  if (named('every')) {
    const e = f.every || null;
    if (e !== m.every) m.every_n = 1;
    m.every = e;
    if (!e) { m.every_n = 1; m.until = null; }
  }
  if (named('every_n') || named('until')) {
    if (!m.every) throw bad('bp_bad_repeat', 'An interval or an end needs a repeat: give every.');
    if (named('every_n')) m.every_n = f.every_n;
    if (named('until')) m.until = f.until;
  }
  save(uid, todoId, checkEvent(m, null));
  return whenOf(uid, todoId);
}

// The new todo as the left list's "New Todo" makes it (published, at the bottom: the highest menu_order + 10), then its when: ONE code path for the
// page (POST calendar/task|event) and for Claude (the workspace routes below, the chat tools). Nothing is left behind when the "when" is refused.
export function addWithWhen(uid, b, kind) {
  b = b && typeof b === 'object' ? b : {};
  const title = String(b.title ?? '').trim();
  if (!title) throw new ApiError(422, 'bp_no_title', 'Write the one line first.');
  if (kind === 'task') checkTask(b.date); else checkEvent(b, null); // refuse before anything is made
  const p = tx(() => {
    const top = get("SELECT MAX(menu_order) AS m FROM posts WHERE user_id = :uid AND type = 'todo' AND status = 'publish'", { uid }).m;
    const todo = createPost(uid, 'todo', { title, status: 'publish', menu_order: (top || 0) + 10 });
    if (kind === 'task') setTask(uid, todo.id, b.date); else setEvent(uid, todo.id, b);
    return todo;
  });
  recentsAdd(uid, 'todo', Number(p.id), String(p.title || ''));
  return p;
}

// Change a todo's title and/or its "when" in one step, only the fields named (lib/calendar.js changeWhen); answers the item read back.
// Would changeItem(b) be accepted? Runs it and rolls it back: throws what it would throw, changes nothing (review fix B5: a title with other fields renames
// folders first, so the other fields must be known good before the rename starts).
const DRY = Symbol('dry run');
export function validateChange(uid, todoId, b) {
  try { tx(() => { changeItem(uid, todoId, b); throw DRY; }); } catch (e) { if (e !== DRY) throw e; }
}
export function changeItem(uid, todoId, b) {
  const t = ownedPost(uid, todoId, 'todo');
  if (!t) throw new ApiError(404, 'bp_not_todo', 'No such task.');
  const hasTitle = b.title !== undefined;
  const title = hasTitle ? String(b.title ?? '').trim() : '';
  if (hasTitle && !title) throw new ApiError(422, 'bp_no_title', 'The title cannot be empty.');
  const whenFields = b.kind !== undefined || WHEN_FIELDS.some((k) => b[k] !== undefined);
  if (!hasTitle && !whenFields) throw new ApiError(422, 'bp_nothing', 'Nothing to change: name a field.');
  tx(() => {
    if (whenFields) changeWhen(uid, t.id, b);
    if (hasTitle) updatePost(uid, t, { title });
  });
  return itemOf(uid, t.id);
}

