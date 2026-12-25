// tools.js: the chat tools behind the MCP server: the todo-scoped note_append, set_parent, links, find (each acts for one member
// on ONE todo - both come from the spawn token) and the member-scoped project tools project_list, project_step_add,
// project_step_done (the old names project_task_add / project_task_done answer too; the member comes from the token; they read and write the project's step rows, lib/taskTree.js).
import { ApiError, checkParent, childrenOf, getMeta, notFound, ownedPost, updatePost } from '../lib/posts.js';
import { addStep, changeStep, listSteps, rootFor, showStep, stepOf } from '../lib/taskTree.js';
import { LOGIN_PROJECT, validProjectPath } from '../lib/sandbox.js';
import { canonicalPath, cleanText, projectsTree } from '../lib/projects.js';
import { getUserKv } from '../lib/db.js';
import { pathTitle } from '../lib/registry.js';
import { renameTask } from '../lib/allTasks.js';
import { askMoveFiles, renamePlan, takeWarnings } from '../lib/folderMove.js';

import { allPosts, linksFor } from '../lib/wikilinks.js';
import { addJob, listJobs, removeJob, toolOn } from '../lib/schedule.js';
import { hooks } from '../lib/modules.js';
import { getTranscript, isScheduledTurn } from './store.js';
import { addWithWhen, changeWhen, clearWhen, dayWords, itemOf, memberToday, range, setTask } from '../lib/calendar.js';

const bad = (msg) => new ApiError(422, 'bp_chat_tool', msg);
// bp-journal-mcp's esc(): & < > only (NOT quotes) - the matching below depends on the same function.
const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const rowLabel = (r) => `${r.title} (#${r.id}${r.done ? ', done' : ''}${r.archived ? ', archived' : ''})`;

function todoOf(uid, todoId) {
  const t = ownedPost(uid, todoId, 'todo');
  if (!t) throw notFound();
  return t;
}

// [[Title]] in an ESCAPED paragraph -> the app's id-anchored wikilink anchor when exactly one todo/journal day has that
// title (case-insensitive); otherwise plain text, reported back to the model.
function resolveWikilinks(escaped, rows, unresolved) {
  return escaped.replace(/\[\[([^[\]]+)\]\]/g, (m, t) => {
    const lt = t.trim().toLowerCase();
    const hits = rows.filter((r) => esc(r.title).trim().toLowerCase() === lt);
    if (hits.length !== 1) { unresolved.push(t.trim()); return t.trim(); }
    return `<a class="bp-wikilink" data-bp-link="${hits[0].id}" data-bp-type="${hits[0].type}">${esc(hits[0].title)}</a>`;
  });
}

// Blank lines = paragraphs, a single newline = <br>; the body is stored HTML.
function noteToHtml(text, rows, unresolved) {
  return String(text).replace(/\r\n?/g, '\n').trim().split(/\n{2,}/).map((p) => {
    let h = esc(p);
    if (rows) h = resolveWikilinks(h, rows, unresolved);
    return `<p>${h.replace(/\n/g, '<br>')}</p>`;
  }).join('\n');
}

export function noteAppend(uid, todoId, text) {
  const todo = todoOf(uid, todoId);
  const t = String(text ?? '').trim();
  if (!t) throw bad('text is required');
  const rows = /\[\[[^[\]]+\]\]/.test(t) ? [...allPosts(uid).values()] : null;
  const unresolved = [];
  const add = noteToHtml(t, rows, unresolved);
  const next = todo.content.trim() ? todo.content.replace(/\s+$/, '') + '\n' + add : add;
  updatePost(uid, todo, { content: next });
  return 'Added to this task’s notes.' + (unresolved.length
    ? ' No task/journal day is titled exactly: ' + unresolved.map((x) => `[[${x}]]`).join(', ') + ' -- left as plain text (use todo_find for the exact title).'
    : '');
}

// A todo named by numeric id or EXACT (case-insensitive, trimmed) unique title; anything else errors with candidates.
function resolveTodo(ref, todos) {
  const q = String(ref).trim();
  if (/^\d+$/.test(q)) {
    const byId = todos.find((r) => r.id === parseInt(q, 10));
    if (byId) return byId;
    throw bad(`No task with id ${q}.`);
  }
  const lq = q.toLowerCase();
  const exact = todos.filter((r) => r.title.trim().toLowerCase() === lq);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) throw bad(`Several tasks are titled "${q}": ${exact.map(rowLabel).join('; ')}. Use the id.`);
  const near = todos.filter((r) => r.title.toLowerCase().includes(lq)).slice(0, 8);
  throw bad(`No task titled exactly "${q}".` + (near.length ? ` Near matches: ${near.map(rowLabel).join('; ')}. Use the exact title or the id.` : ''));
}

// todo_set_title: the chat names its own todo (a spoken ask arrives with a keyword title; 2026-11-21) and renames any task the member asks
// to rename. A title that would rename FOLDERS (the task has or holds one) is the member's word first (2026-12-22): with the member's
// setting "ask before moving files", the first call changes nothing and answers exactly what will happen (the title, each folder from -> to, the
// sessions that close) and that it needs the member's yes; the second call, `confirm: true`, does it through renameTask(move_files true, the
// folders it showed), so a plan that changed meanwhile is refused, never done silently. Setting off: it renames at once and says what moved.
// The member's YES must be a member's message (review fix B3, 2026-12-23): the plan is stored with how many messages the MEMBER had written in this chat
// (a scheduled prompt is not one; the transcript only ever grows) and `confirm` is accepted only when there are more now. The model cannot call
// twice in one turn, and a prompt-injected note cannot make it rename folders and close sessions without the member's word.
const memberMessages = (chatId) => (chatId ? getTranscript(chatId).filter((t) => t && t.role === 'user' && !t.scheduled).length : -1);
const shown = new Map(); // `${uid}:${todo}` -> { title, folders: [{from, to}], at, said }: what the last unconfirmed call showed (said = the member's messages then)
const SHOWN_TTL = 30 * 60 * 1000;
// what the move of the folders reported (Claude's memory that stayed behind ...): told to the member in the chat's answer too
const warnLines = (uid) => { const w = takeWarnings(uid); return w.length ? `\nNote for the member: ${w.join(' ')}` : ''; };
export async function setTitle(uid, todoId, title, confirm = false, chatId = 0) {
  const todo = todoOf(uid, todoId);
  const t = cleanText(title).replace(/[\s.?!:;,]+$/, '').slice(0, 120);
  if (!t) throw bad('title is empty: give 3 to 7 plain words.');
  if (t === todo.title) return `Title set: "${t}".`;
  const { plan } = renamePlan(uid, todo.id, t);
  if (!plan.length) { updatePost(uid, todo, { title: t }); return `Title set: "${t}".`; }
  const folders = plan.map((p) => ({ from: p.from, to: p.to })), key = `${uid}:${todo.id}`;
  const list = folders.map((f) => `  ${f.from} -> ${f.to}`).join('\n');
  if (askMoveFiles(uid)) {
    const was = shown.get(key);
    if (confirm !== true) {
      shown.set(key, { title: t, folders, at: Date.now(), said: memberMessages(chatId), chat: Number(chatId) || 0 });
      return `NOT renamed yet: renaming "${todo.title}" to "${t}" renames ${folders.length === 1 ? 'its folder' : `${folders.length} folders`} on disk:\n${list}\n`
        + 'Any terminal session running in them is closed (it starts again in the new folder). This needs the member\'s yes: ask them in plain words, '
        + `and WAIT for their answer: only when a new message from them says yes call todo_set_title again with the same title and confirm: true (never in the same turn). A message in which they asked for the rename AND agreed to it still needs this one more yes (they have not seen what moves): ask once, briefly, in a single sentence.`;
    }
    if (!was || was.title !== t || Date.now() - was.at > SHOWN_TTL) throw bad(`Nothing was shown to the member for "${t}" yet: call todo_set_title without confirm first, tell the member what it renames, and ask.`);
    if (was.chat !== (Number(chatId) || 0)) throw bad(`This rename was shown in another chat: call todo_set_title without confirm here, tell the member what it renames, and ask.`); // (the plan is per chat: a yes given elsewhere is not this chat's)
    if (memberMessages(chatId) <= was.said) throw bad('The member has not answered since you showed them this rename (confirm is accepted only after a NEWER message from them in this chat): ask the member in plain words and wait for their answer, then call again with confirm: true.');
    shown.delete(key);
    const r = await renameTask(uid, todo.id, t, true, was.folders); // a changed plan is refused here (bp_move_changed)
    return `Renamed "${todo.title}" to "${r.title}"; renamed on disk:\n${list}${warnLines(uid)}`;
  }
  const r = await renameTask(uid, todo.id, t, true);
  return `Renamed "${todo.title}" to "${r.title}"; renamed on disk (any session in them was closed):\n${list}${warnLines(uid)}`;
}

export function setParent(uid, todoId, parent) {
  const todo = todoOf(uid, todoId);
  const ref = String(parent ?? '').trim();
  let pid = 0, label = '';
  if (ref && !/^(none|null|0|clear)$/i.test(ref)) {
    const p = resolveTodo(ref, [...allPosts(uid).values()].filter((r) => r.type === 'todo'));
    pid = p.id; label = rowLabel(p);
  }
  try { updatePost(uid, todo, { parent: pid }); } catch (e) { throw e instanceof ApiError ? bad(e.message) : e; } // the hierarchy guard
  return pid ? `Parent set: this task is now under ${label}.` : 'Parent cleared: this task is now top-level.';
}

export function links(uid, todoId) {
  const r = linksFor(uid, todoOf(uid, todoId));
  const h = r.hierarchy || {};
  const kids = h.children || [];
  const ref = (b) => `${b.title} [${b.type} #${b.id}]`;
  return [
    `Task: ${r.target.title} (#${r.target.id})`,
    `Parent: ${h.parent ? `${h.parent.title} (#${h.parent.id})` : '(none -- top-level)'}`,
    `Children (${kids.length}): ${kids.map(rowLabel).join('; ') || '(none)'}`,
    `Linked from (${r.backlinks.length}): ${r.backlinks.map(ref).join('; ') || '(none)'}`,
    `Mentioned in (${r.mentions.length}): ${r.mentions.map(ref).join('; ') || '(none)'}`,
  ].join('\n');
}

export function find(uid, query) {
  const rows = [...allPosts(uid).values()];
  const q = String(query ?? '').trim().toLowerCase();
  const byId = new Map(rows.map((r) => [r.id, r]));
  const hits = rows.filter((r) => r.type === 'todo' && (!q || r.title.toLowerCase().includes(q)));
  if (!hits.length) return `No task title contains "${q}".`;
  return hits.slice(0, 40).map((r) => `#${r.id} ${r.title}${r.parent && byId.get(r.parent) ? ` (under ${byId.get(r.parent).title})` : ''}${r.done ? ' [done]' : ''}${r.archived ? ' [archived]' : ''}`).join('\n')
    + (hits.length > 40 ? `\n… ${hits.length - 40} more; narrow the query.` : '');
}

/* ---- project tools (member-scoped, sandbox host only) ---- */

// A project's canonical path from the model's input (nested paths like group/sub/repo are real projects). A SHORT name is resolved
// against the member's own projects: "website" is work/website when exactly one project ends in it (2026-11-11:
// the chat was told "the website project" and stumbled over the short name); two candidates are named back, never guessed.
async function projectPath(uid, v) {
  const p = canonicalPath(cleanText(v));
  const mp = await memberProjects(uid), known = [...mp.keys()];
  if (known.includes(p)) return p;
  // a project named by its TITLE as the member says it ("12/25 Dinner": a title may hold "/", it is not a path): an exact unique title wins
  const want = cleanText(v).toLowerCase();
  const byTitle = [...mp].filter(([, d]) => [d.title, d.raw].some((t) => String(t || '').trim().toLowerCase() === want)).map(([k]) => k);
  if (byTitle.length === 1) return byTitle[0];
  if (byTitle.length > 1) throw bad(`"${cleanText(v)}" matches several projects: ${byTitle.slice(0, 8).map((k) => `${pathTitle(uid, k)} (${k})`).join(', ')}. Use the full path.`);
  if (!validProjectPath(p)) throw bad('fullPath must be the project path as project_list shows it (owner/name), or its exact title.');
  const tail = known.filter((k) => k.toLowerCase().endsWith('/' + p.toLowerCase()));
  if (tail.length === 1) return tail[0];
  if (tail.length > 1) throw bad(`"${p}" matches several projects: ${tail.slice(0, 8).map((k) => `${pathTitle(uid, k)} (${k})`).join(', ')}. Use the full path.`);
  return p;
}

// The member's projects: their GitHub repos (when connected) plus any project they have started a session for. Never claude-login.
// Map full_path -> { title, desc } (desc = the description suffix). The registry + GitHub tree is the truth; the started-session map (bp_project_hosts) is only the
// fallback for a member with neither, because it keeps stale keys (a bare "website" with no clone and no remote was listed).
async function memberProjects(uid) {
  const seen = new Map();
  try {
    for (const r of (await projectsTree(uid)).projects) if (!r.archived) seen.set(r.full_path, { title: r.name || pathTitle(uid, r.full_path), raw: r.title || '', desc: r.description ? ` - ${String(r.description).slice(0, 80)}` : '' });
  } catch { /* no registry and GitHub not connected: the started projects below */ }
  if (!seen.size) for (const k of Object.keys(getUserKv(uid, 'bp_project_hosts', {}) || {})) seen.set(k, { title: pathTitle(uid, k), desc: '' });
  seen.delete(LOGIN_PROJECT);
  return seen;
}
export async function projectList(uid) {
  const seen = await memberProjects(uid);
  if (!seen.size) return 'No projects yet.';
  // the project's NAME first (2026-12-22), its path second: the path is what the other project tools take as fullPath
  return [...seen].slice(0, 100).map(([k, d]) => `${d.title} (path: ${k})${d.desc}`).join('\n');
}

// A step is a child task of the project's task (lib/taskTree.js, the same rows the page and mam-task use): no workspace is woken.
// `step` for add is the step's title; for done it is the step's number (the task id) or text from its title.
async function projectRoot(uid, fullPath) {
  const path = await projectPath(uid, fullPath);
  try { return rootFor(uid, path); } catch (e) { throw e instanceof ApiError ? bad(`${pathTitle(uid, path)} has no steps here: it is not one of your projects.`) : e; }
}
const flat = (list) => list.flatMap((s) => [s, ...flat(s.children || [])]);
const norm = (t) => String(t).replace(/\s+/g, ' ').trim().toLowerCase();

export async function projectStepAdd(uid, fullPath, step) {
  const t = String(step ?? '').trim();
  if (!t) throw bad('step is required');
  const root = await projectRoot(uid, fullPath);
  let s;
  try { s = addStep(uid, root, { title: t, top: true }, { by: 'session' }); } catch (e) { throw e instanceof ApiError ? bad(e.message) : e; }
  return `Added step ${s.id} to ${root.name || root.title}: ${s.title}`;
}

export async function projectStepDone(uid, fullPath, step, explanation) {
  const t = String(step ?? '').trim();
  const ex = String(explanation ?? '').trim();
  if (!t) throw bad('step is required (the step number or text from its title)');
  if (!ex) throw bad('explanation is required (what was done)');
  const root = await projectRoot(uid, fullPath);
  let id = 0;
  if (/^#?\d+$/.test(t)) {
    id = Number(t.replace('#', ''));
    try { stepOf(uid, root, id); } catch { throw bad(`No step ${id} in ${root.name || root.title}.`); }
  } else {
    const open = flat(listSteps(uid, root)), q = norm(t);
    const hits = open.filter((s) => norm(s.title).includes(q));
    const list = (a) => a.slice(0, 8).map((s) => `  ${s.id}: ${s.title.length > 100 ? s.title.slice(0, 100) + '…' : s.title}`).join('\n');
    if (!hits.length) throw bad(`No open step of ${root.name || root.title} contains "${t}".${open.length ? ' Open steps:\n' + list(open) : ''}`);
    if (hits.length > 1) throw bad(`"${t}" matches ${hits.length} open steps of ${root.name || root.title}; retry with the number of one:\n${list(hits)}`);
    id = hits[0].id;
  }
  const cur = showStep(uid, root, id);
  if (cur.state === 'done') return `Already done in ${root.name || root.title}: step ${id}: ${cur.title}`;
  const notes = cur.notes ? `${cur.notes}\n\nDone: ${ex}` : `Done: ${ex}`;
  let r;
  try { r = changeStep(uid, root, id, { state: 'done', notes }); } catch (e) { throw e instanceof ApiError ? bad(e.message) : e; }
  return `Marked step ${id} done in ${root.name || root.title}: ${r.title}`;
}

/* ---- scheduled prompts of THIS todo (schedule_list / schedule_add / schedule_remove; limits and validation are lib/schedule.js's, one code path) ---- */

const schedOn = (uid) => { if (!toolOn(uid)) throw bad('Scheduled prompts are not enabled for this account.'); };
const when = (j) => (j.next_at && j.enabled ? new Date(j.next_at * 1000).toLocaleString('en-GB', { timeZone: j.tz, dateStyle: 'medium', timeStyle: 'short' }) + ` (${j.tz})` : 'not scheduled');
const jobLine = (j) => `${j.name}: ${j.words} (${j.tz}), ${j.enabled ? 'on' : 'off'}, next run ${when(j)}${j.last_status ? `, last run ${j.last_status}${j.last_note ? ` (${j.last_note})` : ''}` : ''}\n  prompt: ${j.prompt.length > 200 ? j.prompt.slice(0, 200) + '…' : j.prompt}`;

export function scheduleList(uid, todoId) {
  schedOn(uid);
  const jobs = listJobs(uid, { todo: todoOf(uid, todoId).id });
  return jobs.length ? jobs.map(jobLine).join('\n') : 'No scheduled prompts on this task.';
}

// chatId: the chat the call came from; inside a turn the SCHEDULER asked, adding is refused (a scheduled prompt must not multiply itself).
export function scheduleAdd(uid, todoId, chatId, a = {}) {
  schedOn(uid);
  if (isScheduledTurn(chatId)) throw bad('This turn was started by a schedule: it cannot add another one. Tell the member in your answer instead.');
  const todo = todoOf(uid, todoId);
  let j;
  try { j = addJob(uid, { todo: todo.id, name: a.name, cron: a.cron, prompt: a.prompt, ...(a.tz ? { tz: a.tz } : {}) }); } catch (e) { throw e instanceof ApiError ? bad(e.message) : e; }
  return `Scheduled "${j.name}": ${j.words} (${j.tz}), next run ${when(j)}. At that time the prompt is asked in this task's chat.`;
}

export function scheduleRemove(uid, todoId, a = {}) {
  schedOn(uid);
  const todo = todoOf(uid, todoId);
  const name = String(a.name ?? '').trim();
  const j = listJobs(uid, { todo: todo.id }).find((x) => x.name === name);
  if (!j) throw bad(`No scheduled prompt named "${name}" on this task. schedule_list shows the names.`);
  removeJob(uid, j.id);
  return `Removed the scheduled prompt "${name}".`;
}

/* ---- Amazon cart link (amazon_cart_link; the amazon module builds it with the member's marketplace and tag through the `chatTool` hook;
   refused while the tool is off for the member, and when no module answers) ---- */

export function amazonCartLink(uid, a = {}) {
  let text;
  try { text = hooks.first('chatTool', 'amazon_cart_link', uid, a); } catch (e) { throw e instanceof ApiError ? bad(e.message) : e; }
  if (!text) throw bad('Amazon is not enabled for this account.');
  return text;
}

/* ---- the calendar (calendar_list / task_add / event_add; todo_set_task / todo_set_event / todo_clear_when act on THIS todo). One code path with the
   page and mam-calendar: lib/calendar.js and routes/calendar.js. Every write answers the item read back, as stored. ---- */

const calErr = (e) => (e instanceof ApiError ? bad(e.message) : e);
const rangeOf = (a) => (a && typeof a === 'object' ? a : {});
const DAY_ENTRIES = 30; // a day with more is cut here: "+N more"
const hm = (i) => (i.start ? `${i.start}-${i.end}` : 'all day');
function itemLine(i, uid) {
  const kind = i.kind === 'event' ? `event ${hm(i)}${i.repeat ? ' (repeats)' : ''}${i.end_date ? ` until ${i.end_date}` : ''}` : `task${i.done ? ' [done]' : ''}`;
  return `  ${kind}  #${i.id} ${i.title}${i.projects?.length ? `  [${i.projects.map((p) => pathTitle(uid, p)).join(', ')}]` : ''}`;
}
// A date string like Tue 2026-12-15 for the list's day heads.
const head = (d) => `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(`${d}T00:00:00Z`).getUTCDay()]} ${d}`;

export function calendarList(uid, a = {}) {
  a = dayWords(uid, rangeOf(a));
  const today = memberToday(uid);
  const from = a.from ? String(a.from) : today;
  let r;
  try { r = range(uid, from, a.to ? String(a.to) : from, { project: a.project ? String(a.project) : '', todo: a.todo }); } catch (e) { throw calErr(e); }
  const out = [`today: ${today} (the member's own day)`, `range: ${from} .. ${a.to || from}${a.project ? `, project ${a.project}` : ''}${a.todo ? `, todo #${a.todo}` : ''}`, `tasks not done before today: ${r.unfinished}`];
  let n = 0;
  for (const d of Object.keys(r.days).sort()) {
    const day = r.days[d], jobs = day.jobs || [];
    if (!day.items.length && !jobs.length) continue; // a day with only a journal text has nothing to list
    out.push(head(d) + (d === today ? ' (today)' : ''));
    const lines = [...day.items.map((i) => itemLine(i, uid)), ...jobs.map((j) => `  job ${j.at}  ${j.name}${j.n > 1 ? ` x${j.n}` : ''}${j.status ? ` (${j.status})` : ' (coming)'}`)];
    for (const l of lines.slice(0, DAY_ENTRIES)) out.push(l);
    if (lines.length > DAY_ENTRIES) out.push(`  ...and ${lines.length - DAY_ENTRIES} more this day (${lines.length} in all): narrow it with project or task`);
    n += lines.length;
  }
  if (!n) out.push('nothing on the calendar in this range');
  if (r.jobs_truncated) out.push('(some coming job runs are not shown: the range is too long for them)');
  return out.join('\n');
}

// What a write answers: one line the member can be told, then the stored item as JSON (the caller verifies the day and time against it).
function stored(uid, id, verb) {
  const i = itemOf(uid, id), w = i.when;
  const what = !w ? 'a task with no date again' : `${w.kind}${w.text ? `: ${w.text}` : ''}${w.rule ? ` (${w.rule})` : ''}${w.date ? `, first day ${w.date}` : ''}`;
  return `${verb} #${i.id} "${i.title}": ${what}\n${JSON.stringify(i)}`;
}
export function taskAdd(uid, a = {}) {
  try { return stored(uid, addWithWhen(uid, dayWords(uid, rangeOf(a)), 'task').id, 'Added'); } catch (e) { throw calErr(e); }
}
export function eventAdd(uid, a = {}) {
  try { return stored(uid, addWithWhen(uid, dayWords(uid, rangeOf(a)), 'event').id, 'Added'); } catch (e) { throw calErr(e); }
}
export function todoSetTask(uid, todoId, a = {}) {
  const todo = todoOf(uid, todoId);
  try { setTask(uid, todo.id, dayWords(uid, rangeOf(a)).date || memberToday(uid)); } catch (e) { throw calErr(e); }
  return stored(uid, todo.id, 'Set');
}
// Only the fields named change when it is already an event (a move keeps its times and repeat; a time change keeps the day); a plain todo or a task becomes an event.
export function todoSetEvent(uid, todoId, a = {}) {
  const todo = todoOf(uid, todoId);
  try { changeWhen(uid, todo.id, { ...dayWords(uid, rangeOf(a)), kind: 'event' }); } catch (e) { throw calErr(e); }
  return stored(uid, todo.id, 'Set');
}
export function todoClearWhen(uid, todoId) {
  const todo = todoOf(uid, todoId);
  clearWhen(uid, todo.id);
  return stored(uid, todo.id, 'Cleared');
}
