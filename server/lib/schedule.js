// schedule.js: the member's scheduled jobs (docs/design/schedule.md). The SCHEDULE lives here in the control plane (table `jobs`, migrations 011 + 012);
// the JOB runs in the member's sandbox, which the scheduler wakes when one is due and lets sleep again (a hibernated sandbox has no cron).
// A job has a KIND (command | prompt) and ONE target: a project (a command or a `claude -p` prompt run in its folder by mam-ops) or a todo (a prompt
// asked as one turn in the todo's chat through chat/ws.js scheduledTurn: the existing chat machinery, no second path).
// CRUD with validation + the tier's limits, and the scheduler tick (startScheduler, from index.js beside the sweeper) with every effect
// injectable (clock, runtime, exec channel, tool switch) so test/lib/schedule.test.js drives it with no docker.
import { shownNameOfTask } from './shownName.js';
import { all, get, getUserKv, run, setUserKv } from './db.js';
import { ApiError, getMeta, ownedPost } from './posts.js';
import { describe as describeCron, minGapMinutes, next, parse, validTz } from './cron.js';
import { tierOf } from './tiers.js';
import { notReadyUid } from './ready.js';
import { toolsOf } from './tools.js';
import { getEntry, resolveProject } from './registry.js';
import { configured, describe, ensure, validProjectPath } from './sandbox.js';
import { ops, startFailure } from './exec.js';
import { holdForJob, releaseForJob, sweepOne } from './sweep.js';

export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
export const MAX_COMMAND = 2000;
export const MAX_PROMPT = 4000;
export const DEFAULT_TIMEOUT_MIN = 60; // when the job names none (a tier with a cap uses min(cap, this))
export const TIMEOUT_CEILING_MIN = 1440; // even "unlimited" is a day at most
export const CATCHUP_S = 600; // a missed fire younger than this runs once (late); older is dropped
export const DISABLE_AFTER = 5; // consecutive error/timeout results
export const WAKE_KV = '_mam_job_wake'; // {at}: the scheduler woke this member's sandbox (sweep.js: stop it when its last job ends)
const TICK_S = 30;
const nowS = () => Math.floor(Date.now() / 1000);
const err = (status, code, msg) => new ApiError(status, code, msg);

export const limitsFor = (uid) => { const t = tierOf(uid); return { jobs: t.jobs, minInterval: t.jobMinInterval, timeout: t.jobTimeout }; };
export const toolOn = (uid) => toolsOf(uid).includes('schedule');
export const memberTz = (uid) => { const z = getUserKv(uid, 'tz', ''); return validTz(z) ? z : 'UTC'; };

// A job row (with `todo_title` joined in for a todo job) as the API shows it. command is '' for a prompt job, prompt '' for a command job.
export const shape = (r) => ({
  id: r.id, kind: r.kind || 'command', target: r.todo ? 'todo' : 'project', project: r.project, project_title: r.project && r.project_todo ? shownNameOfTask(r.uid, r.project_todo) : '', todo: r.todo ?? null, ...(r.todo ? { title: r.todo_title ?? '' } : {}),
  name: r.name, cron: r.cron, words: describeCron(r.cron), tz: r.tz, command: r.command, prompt: r.prompt || '',
  enabled: !!r.enabled, timeout_min: r.timeout_min, next_at: r.next_at, last_at: r.last_at, last_status: r.last_status, last_exit: r.last_exit ?? null,
  last_ms: r.last_ms, last_note: r.last_note, running: r.running_at > 0,
});

// project_title = the SHOWN name of the task that has the job's folder (2026-12-22: the page and mam-schedule name a project by it)
const SEL = 'SELECT jobs.*, p.title AS todo_title, (SELECT d.todo FROM task_dir d WHERE d.uid = jobs.uid AND d.full_path = jobs.project) AS project_todo FROM jobs LEFT JOIN posts p ON p.id = jobs.todo';
// {project} = that project's jobs, {todo} = that todo's, neither = every job of the member (project jobs by project, then todo jobs by todo title)
export const listJobs = (uid, { project = '', todo = 0 } = {}) => {
  const q = project ? 'AND jobs.project = :project' : todo ? 'AND jobs.todo = :todo' : '';
  const params = project ? { uid, project } : todo ? { uid, todo: Number(todo) || 0 } : { uid };
  return all(`${SEL} WHERE jobs.uid = :uid ${q} ORDER BY (jobs.project = ''), jobs.project, p.title COLLATE NOCASE, jobs.todo, jobs.name`, params).map(shape);
};
const rowOf = (uid, id) => get('SELECT * FROM jobs WHERE id = :id AND uid = :uid', { id: Number(id) || 0, uid }); // EVERY access is scoped to the owner
export const getJob = (uid, id) => { const r = get(`${SEL} WHERE jobs.id = :id AND jobs.uid = :uid`, { id: Number(id) || 0, uid }); return r ? shape(r) : null; };
export const countJobs = (uid) => get('SELECT COUNT(*) AS n FROM jobs WHERE uid = :uid', { uid }).n;
const must = (uid, id) => rowOf(uid, id) || (() => { throw err(404, 'bp_job_missing', 'No such job.'); })();

// ---- validation (shared by add and edit) ----
function checkCron(uid, cron, tz) {
  let c;
  try { c = parse(cron); } catch (e) { throw err(400, 'bp_job_cron', `The schedule is not a valid cron expression: ${e.message}.`); }
  if (!validTz(tz)) throw err(400, 'bp_job_tz', `Unknown time zone ${String(tz).slice(0, 40)} (use a name like America/New_York).`);
  const n = next(c, tz, Date.now());
  if (n === null) throw err(400, 'bp_job_cron', 'That schedule never fires (check the day and month).');
  const min = limitsFor(uid).minInterval;
  if (min > 0 && minGapMinutes(cron, tz) < min) throw err(422, 'bp_job_interval', `Your plan allows a job to run at most every ${min} minutes.`);
  return Math.floor(n / 1000);
}
function checkTimeout(uid, v) {
  const cap = limitsFor(uid).timeout;
  if (v === undefined || v === null || v === '') return cap > 0 ? Math.min(cap, DEFAULT_TIMEOUT_MIN) : DEFAULT_TIMEOUT_MIN;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > TIMEOUT_CEILING_MIN) throw err(400, 'bp_job_timeout', `The timeout is a whole number of minutes, 1 to ${TIMEOUT_CEILING_MIN}.`);
  if (cap > 0 && n > cap) throw err(422, 'bp_job_timeout', `Your plan allows a run of at most ${cap} minutes.`);
  return n;
}
function checkCommand(v) {
  if (typeof v !== 'string' || !v.trim()) throw err(400, 'bp_job_command', 'The command is required.');
  if (v.length > MAX_COMMAND || /[\0\r\n]/.test(v)) throw err(400, 'bp_job_command', `The command is one line of at most ${MAX_COMMAND} characters (put longer steps in a script and run that).`);
  return v;
}
function checkPrompt(v) {
  if (typeof v !== 'string' || !v.trim()) throw err(400, 'bp_job_prompt', 'The prompt is required.');
  if (v.length > MAX_PROMPT || v.includes('\0')) throw err(400, 'bp_job_prompt', `The prompt is at most ${MAX_PROMPT} characters of text.`);
  return v.trim();
}
// A todo target: the member's own OPEN todo (not done, archived or trashed).
function checkTodoTarget(uid, v) {
  const t = ownedPost(uid, v, 'todo');
  if (!t || t.status === 'trash') throw err(404, 'bp_job_todo', 'No such task.');
  if (t.status === 'bp_archived' || Number(getMeta(t.id, '_todo_done', 0))) throw err(409, 'bp_job_todo_closed', 'This task is closed; a closed task has no scheduled prompts.');
  return t.id;
}
const has = (v) => v !== undefined && v !== null && v !== '';

// o: {project | cwd (a path under ~/projects: the registered project containing it) | todo (a post id), kind?, name, cron, tz?, command | prompt, timeout_min?}
// A job belongs to a project OR a todo. A todo job is always a prompt. kind defaults to prompt when only a prompt is given, else command.
export function addJob(uid, o = {}) {
  const toTodo = has(o.todo);
  if (toTodo && (has(o.project) || has(o.cwd))) throw err(400, 'bp_job_target', 'A job belongs to a project or to a task, not both.');
  const kind = has(o.kind) ? String(o.kind) : has(o.prompt) && !has(o.command) ? 'prompt' : 'command';
  if (kind !== 'command' && kind !== 'prompt') throw err(400, 'bp_job_kind', 'The kind is command or prompt.');
  if (toTodo && kind !== 'prompt') throw err(422, 'bp_job_kind', 'A task job is a prompt (a question asked in the task\'s chat).');
  if (kind === 'prompt' && has(o.command)) throw err(400, 'bp_job_kind', 'A prompt job has a prompt, not a command.');
  if (kind === 'command' && has(o.prompt)) throw err(400, 'bp_job_kind', 'A command job has a command, not a prompt.');
  let project = '', todo = null;
  if (toTodo) todo = checkTodoTarget(uid, o.todo);
  else {
    project = o.project ? String(o.project).replace(/^\/+|\/+$/g, '') : resolveProject(uid, String(o.cwd || '').replace(/^\/+|\/+$/g, ''));
    if (!project || !validProjectPath(project) || !getEntry(uid, project)) throw err(422, 'bp_job_project', 'A job belongs to one of your projects: run this from inside a project folder (or name the project).');
  }
  const name = String(o.name ?? '');
  if (!NAME_RE.test(name)) throw err(400, 'bp_job_name', 'The name is 1 to 40 letters, digits, dot, dash or underscore, starting with a letter or digit.');
  const command = kind === 'command' ? checkCommand(o.command) : '';
  const prompt = kind === 'prompt' ? checkPrompt(o.prompt) : '';
  const tz = o.tz ? String(o.tz) : memberTz(uid);
  const next_at = checkCron(uid, o.cron, tz);
  const timeout_min = checkTimeout(uid, o.timeout_min);
  const lim = limitsFor(uid).jobs;
  if (lim > 0 && countJobs(uid) >= lim) throw err(403, 'bp_job_limit', `Your plan allows ${lim} scheduled job${lim === 1 ? '' : 's'}; remove one first.`);
  const t = nowS();
  try {
    const { id } = run(`INSERT INTO jobs (uid, project, todo, kind, name, cron, tz, command, prompt, timeout_min, next_at, created_at, updated_at)
      VALUES (:uid, :project, :todo, :kind, :name, :cron, :tz, :command, :prompt, :timeout_min, :next_at, :t, :t)`, { uid, project, todo, kind, name, cron: String(o.cron).trim(), tz, command, prompt, timeout_min, next_at, t });
    return getJob(uid, id);
  } catch (e) {
    if (/UNIQUE/.test(String(e.message))) throw err(409, 'bp_job_exists', `${toTodo ? 'This task' : 'This project'} already has a job named ${name}.`);
    throw e;
  }
}

// patch: any of {enabled, cron, tz, command (command jobs), prompt (prompt jobs), timeout_min}. Turning a job on (or changing its schedule) recomputes next_at from NOW: no catch-up burst.
export function updateJob(uid, id, patch = {}) {
  const r = must(uid, id);
  const set = { updated_at: nowS() };
  let cron = r.cron, tz = r.tz, enabled = !!r.enabled, reschedule = false;
  if (patch.cron !== undefined) { cron = String(patch.cron).trim(); reschedule = true; }
  if (patch.tz !== undefined) { tz = String(patch.tz); reschedule = true; }
  if (patch.command !== undefined) { if (r.kind !== 'command') throw err(400, 'bp_job_kind', 'A prompt job has a prompt, not a command.'); set.command = checkCommand(patch.command); }
  if (patch.prompt !== undefined) { if (r.kind !== 'prompt') throw err(400, 'bp_job_kind', 'A command job has a command, not a prompt.'); set.prompt = checkPrompt(patch.prompt); }
  if (patch.timeout_min !== undefined) set.timeout_min = checkTimeout(uid, patch.timeout_min);
  if (patch.enabled !== undefined) {
    enabled = !!patch.enabled; set.enabled = enabled ? 1 : 0; set.closed_by = null; // the member's own choice: the task's reopening leaves it as it is
    if (enabled && !r.enabled) { if (r.todo) checkTodoTarget(uid, r.todo); reschedule = true; set.fail_streak = 0; set.last_note = ''; }
  }
  if (reschedule && enabled) { set.next_at = checkCron(uid, cron, tz); set.cron = cron; set.tz = tz; } else if (reschedule) { checkCron(uid, cron, tz); set.cron = cron; set.tz = tz; }
  const cols = Object.keys(set);
  run(`UPDATE jobs SET ${cols.map((c) => `${c} = :${c}`).join(', ')} WHERE id = :id AND uid = :uid`, { ...set, id: r.id, uid });
  return getJob(uid, r.id);
}

export function removeJob(uid, id) {
  const r = must(uid, id);
  run('DELETE FROM jobs WHERE id = :id AND uid = :uid', { id: r.id, uid });
  return { ok: true };
}

// ---- the scheduler ----
// A run's exit code -> the stored result. 124 = timeout(1); 137 = it ignored TERM and was killed by `timeout -k`.
export const statusOfExit = (code) => (code === 0 ? 'ok' : code === 124 || code === 137 ? 'timeout' : 'fail');

// Record the end (or the failed start) of one run. Five consecutive error/timeout results disable the job; ok or fail breaks the streak.
export function finishRun(job, { status, exit = null, ms = 0, note = '', at = nowS() }) {
  const bad = status === 'error' || status === 'timeout';
  const streak = bad ? job.fail_streak + 1 : status === 'skipped' ? job.fail_streak : 0;
  const off = bad && streak >= DISABLE_AFTER;
  run(`UPDATE jobs SET last_status = :status, last_exit = :exit, last_ms = :ms, last_at = :at, last_note = :note, running_at = 0, fail_streak = :streak,
    enabled = CASE WHEN :off THEN 0 ELSE enabled END, updated_at = :at WHERE id = :id`,
  { status, exit, ms, at, note: off ? `disabled after ${DISABLE_AFTER} failures in a row: ${note || status}` : note, streak, off: off ? 1 : 0, id: job.id });
  // the history the calendar reads: `at` there is the START (the row's running_at; a run that never started has none: end minus its length)
  const started = job.running_at > 0 ? job.running_at : Math.max(0, at - Math.ceil(ms / 1000));
  run('INSERT INTO job_runs (job_id, uid, at, status, ms, note) VALUES (:id, :uid, :started, :status, :ms, :note)', { id: job.id, uid: job.uid, started, status, ms, note: String(note || '').slice(0, 300) });
  return { disabled: off };
}

// The real effects; tests replace any of them.
const realDeps = () => ({
  now: () => Date.now(), configured, tools: toolsOf, describe, ensure, ops, startFailure,
  // a todo job: ONE chat turn through the existing chat machinery (chat/ws.js scheduledTurn); imported lazily (the chat layer imports tools.js, which imports this file)
  todoTurn: async (j) => (await import('../chat/ws.js')).scheduledTurn(j.uid, j.todo, { name: j.name, prompt: j.prompt, ms: j.timeout_min * 60000 }),
  settle: (uid) => sweepOne(uid), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), maxStarts: Math.max(1, Number(process.env.MAM_JOBS_CONCURRENT) || 2), log: console.error,
});

// ops() against a sandbox that has only just started: its agent needs a moment, so a "not running / unreachable" answer is retried (<= ~30 s).
async function agentOps(d, op, args, uid, patient) {
  for (let i = 0; ; i++) {
    try { return await d.ops(op, args, uid); } catch (e) {
      const again = patient && i < 20 && ['mam_exec_failed', 'mam_exec_timeout', 'mam_exec_not_running'].includes(e.code);
      if (!again) throw e;
      await d.sleep(1500);
    }
  }
}

// Start one run of a job (the row as stored). Resolves {action: 'started' | 'running' | 'error', note?}. Never throws; a failure is recorded.
export async function startRun(d, job) {
  const uid = job.uid, now = Math.floor(d.now() / 1000);
  holdForJob(uid); // the sweep must not stop the sandbox between its wake and the run being recorded
  try {
    const before = await d.describe(uid).catch(() => null);
    try { await d.ensure(uid, { patient: true }); } catch (e) { throw d.startFailure(e); }
    if (!before || before.status !== 'RUNNING') setUserKv(uid, WAKE_KV, { at: now }); // woken by the scheduler: sweep.js stops it when the last job ends
    const r = await agentOps(d, 'job_start', { id: job.id, name: job.name, project: job.project, kind: job.kind, command: job.command, prompt: job.prompt, timeout_min: job.timeout_min }, uid, !before || before.status !== 'RUNNING');
    if (r === null) throw new Error('your sandbox tools are being updated; this run was skipped');
    if (!r.ok) throw new Error(r.error || 'the sandbox refused the job');
    run('UPDATE jobs SET running_at = :now WHERE id = :id', { now: Number(r.started) || now, id: job.id });
    return { action: r.running ? 'running' : 'started' };
  } catch (e) {
    const note = String(e.message || e).replace(/\s+/g, ' ').slice(0, 300);
    finishRun(job, { status: 'error', note, at: now });
    return { action: 'error', note };
  } finally { releaseForJob(uid); }
}

// Todo runs in flight in THIS process (job id -> promise). A todo run lives in the app, not in a sandbox runner: a row with running_at set and no
// entry here is a run the app lost (it restarted), which pollRunning closes. Tests await settled().
const todoRuns = new Map();
export const settled = () => Promise.all([...todoRuns.values()]);

// Start one run of a TODO job: the prompt is ONE turn in the todo's chat (d.todoTurn). Returns at once ({action: 'started'}); the turn runs on, and its
// outcome is recorded when it ends: ok / fail (the model or login failed: note says why) / timeout / skipped (the chat is busy) / error.
export function startTodoRun(d, job) {
  if (todoRuns.has(job.id)) return { action: 'running' };
  const t0 = d.now();
  run('UPDATE jobs SET running_at = :now WHERE id = :id', { now: Math.floor(t0 / 1000), id: job.id });
  const p = (async () => {
    let r;
    try { r = await d.todoTurn(job); } catch (e) { r = { status: 'error', note: String(e.message || e).replace(/\s+/g, ' ').slice(0, 300) }; }
    const fresh = get('SELECT * FROM jobs WHERE id = :id', { id: job.id }); // the todo may have closed (job deleted) meanwhile
    if (fresh) finishRun(fresh, { status: r.status, note: r.note || '', ms: Math.max(0, d.now() - t0), at: Math.floor(d.now() / 1000) });
    if (fresh && r.status !== 'skipped') await Promise.resolve(d.settle?.(job.uid)).catch(() => {});
  })().finally(() => { todoRuns.delete(job.id); });
  todoRuns.set(job.id, p);
  return { action: 'started' };
}

// Collect the runs that ended. Returns the uids that now have no job in flight.
export async function pollRunning(d) {
  const now0 = Math.floor(d.now() / 1000);
  for (const j of all('SELECT * FROM jobs WHERE running_at > 0 AND todo IS NOT NULL')) { // a todo run the app no longer holds (it restarted mid-turn)
    if (!todoRuns.has(j.id)) finishRun(j, { status: 'error', note: 'the app restarted while the prompt was running', at: now0 });
  }
  const rows = all('SELECT * FROM jobs WHERE running_at > 0 AND todo IS NULL ORDER BY uid, id');
  const byUid = new Map();
  for (const r of rows) byUid.set(r.uid, [...(byUid.get(r.uid) || []), r]);
  const settled = [], report = [];
  const now = Math.floor(d.now() / 1000);
  for (const [uid, jobs] of byUid) {
    let states = null, lost = '';
    try {
      const r = await d.ops('job_state', { ids: jobs.map((j) => j.id) }, uid);
      states = r?.ok ? r.states || {} : null;
    } catch (e) { if (e.code === 'mam_exec_not_running') lost = 'the sandbox stopped while the job was running'; }
    for (const j of jobs) {
      const s = states?.[String(j.id)];
      if (s && s.running) { // a run that outlives its own timeout (+ slack) is not coming back
        if (now - j.running_at > j.timeout_min * 60 + 300) { finishRun(j, { status: 'error', note: 'no end was reported by the sandbox', at: now }); report.push({ id: j.id, action: 'finished', status: 'error' }); }
        continue;
      }
      let res = null;
      if (s && s.ended) res = { status: statusOfExit(Number(s.exit)), exit: Number(s.exit), ms: Math.max(0, (Number(s.ended) - Number(s.started || j.running_at)) * 1000), at: Number(s.ended), note: Number(s.exit) === 124 || Number(s.exit) === 137 ? `timed out after ${j.timeout_min} minutes` : '' };
      else if (s && s.lost) res = { status: 'error', note: 'the run vanished (the sandbox restarted?)', at: now };
      else if (lost) res = { status: 'error', note: lost, at: now };
      else if (states && !s) res = { status: 'error', note: 'the run record is missing in the sandbox', at: now };
      else if (now - j.running_at > j.timeout_min * 60 + 300) res = { status: 'error', note: 'the sandbox did not answer', at: now };
      if (!res) continue;
      finishRun(j, res);
      report.push({ id: j.id, action: 'finished', status: res.status });
    }
    if (!get('SELECT 1 AS x FROM jobs WHERE uid = :uid AND running_at > 0', { uid })) settled.push(uid);
  }
  return { settled, report };
}

// Run history older than this is removed by the tick, at most once an hour (docs/design/calendar.md).
export const RUN_KEEP_S = 90 * 86400;
let lastPrune = 0;
export function pruneRuns(nowMs = Date.now(), force = false) {
  if (!force && nowMs - lastPrune < 3600000) return 0;
  lastPrune = nowMs;
  return run('DELETE FROM job_runs WHERE at < :cut', { cut: Math.floor(nowMs / 1000) - RUN_KEEP_S }).changes;
}

let busy = false;
// One scheduler tick: poll the running jobs, then start the due ones (<= maxStarts per tick across the site, oldest due first).
// Returns [{id, action: 'started' | 'running' | 'skipped' | 'dropped' | 'error' | 'finished' | 'disabled'}], or null when nothing ran.
export async function tick(deps = null) {
  if (busy) return null;
  const d = { ...realDeps(), ...(deps || {}) };
  try { pruneRuns(d.now()); } catch (e) { d.log(`schedule: run history prune failed: ${e.message}`); }
  if (!d.configured()) return null;
  busy = true;
  const report = [];
  try {
    const p = await pollRunning(d);
    report.push(...p.report);
    for (const uid of p.settled) await Promise.resolve(d.settle?.(uid)).catch((e) => d.log(`schedule: settle u${uid} failed: ${e.message}`)); // a scheduler-only wake ends with its last job
    const nowMs = d.now(), now = Math.floor(nowMs / 1000);
    const due = all('SELECT * FROM jobs WHERE enabled = 1 AND next_at > 0 AND next_at <= :now ORDER BY next_at, id', { now });
    const ready = new Map(); // uid -> notReady() answer (null = set up) for this tick
    const on = new Map(); // uid -> the schedule tool is on for them right now (kill switch, tier, grant)
    let started = 0;
    for (const j of due) {
      if (!on.has(j.uid)) on.set(j.uid, d.tools(j.uid).includes('schedule'));
      if (!on.get(j.uid)) continue; // disabled: untouched, so a later re-enable drops what piled up (older than the catch-up window)
      const live = j.running_at === 0 && now - j.next_at < CATCHUP_S; // would start (not overlapping, not too old)
      if (live && started >= d.maxStarts) continue; // over this tick's budget: still due, picked up next tick
      const nxt = next(j.cron, j.tz, Math.max(nowMs, j.next_at * 1000));
      // next_at moves BEFORE anything starts, so a crash mid-start can never loop a job; no future time = nothing left to run
      if (nxt === null) { run('UPDATE jobs SET enabled = 0, last_note = \'the schedule has no further run\' WHERE id = :id', { id: j.id }); report.push({ id: j.id, action: 'disabled' }); continue; }
      run('UPDATE jobs SET next_at = :n WHERE id = :id', { n: Math.floor(nxt / 1000), id: j.id });
      if (j.running_at > 0) { run("UPDATE jobs SET last_status = 'skipped', last_note = 'the previous run was still going' WHERE id = :id", { id: j.id }); report.push({ id: j.id, action: 'skipped' }); continue; }
      if (!ready.has(j.uid)) ready.set(j.uid, notReadyUid(j.uid));
      if (ready.get(j.uid)) { // not set up (lib/ready.js): nothing runs for them, the reason is on the job (next_at already moved: no pile-up, no log spam)
        const why = ready.get(j.uid);
        run("UPDATE jobs SET last_status = 'skipped', last_note = :n WHERE id = :id", { n: `not run: the member is not set up (${why.code})`, id: j.id });
        d.log(`schedule: job ${j.id} of u${j.uid} skipped: not set up (${why.code})`);
        report.push({ id: j.id, action: 'skipped' }); continue;
      }
      if (!live) { report.push({ id: j.id, action: 'dropped' }); continue; } // missed by 10+ minutes: no backlog
      started++;
      const r = j.todo ? startTodoRun(d, j) : await startRun(d, j);
      report.push({ id: j.id, ...r });
      if (r.action === 'error') await Promise.resolve(d.settle?.(j.uid)).catch(() => {}); // a failed start of a scheduler wake: stop it now
    }
    return report;
  } catch (e) {
    d.log(`schedule tick failed: ${e.message}`);
    return report;
  } finally { busy = false; }
}

// Run one job now, once (the member's "run now": does not touch next_at). 409 when its previous run is still going.
export async function runNow(uid, id, deps = null) {
  const r = must(uid, id);
  const why = notReadyUid(uid);
  if (why) throw err(422, why.code, why.message);
  if (r.running_at > 0) throw err(409, 'bp_job_running', 'This job is already running.');
  const d = { ...realDeps(), ...(deps || {}) };
  if (!d.configured()) throw err(501, 'bp_job_runtime', 'Jobs need a sandbox runtime, which this server does not have.');
  const out = r.todo ? startTodoRun(d, r) : await startRun(d, r);
  if (out.action === 'error') throw err(422, 'bp_job_start', `Could not start the job: ${out.note}`);
  return { ok: true, job: getJob(uid, r.id) };
}

// Start the scheduler (index.js main): every 30 s, first run after 20 s, unref'd. Returns a stop fn.
export function startScheduler() {
  const first = setTimeout(() => { tick().catch(() => {}); }, 20000);
  const timer = setInterval(() => { tick().catch(() => {}); }, TICK_S * 1000);
  first.unref(); timer.unref();
  return () => { clearTimeout(first); clearInterval(timer); };
}
