// convert.js: what is left of the one-way conversion of projects and their steps to tasks. The
// conversion itself ran once per site at the cutover and went with the clean-up (part 4, 2026-12-23): convertProjects / convertAllProjects
// (every `projects` row -> a task + a `task_dir` row; the table is dropped by 031_drop_projects.sql), convertUser and the cli command
// `convert-tasks` (the steps files read from the workspaces). What stays is what live code uses:
//   - the post_kv keys of a step (who added it, when, prompt, wontdo, the resume note, the import mark);
//   - importSteps: step TEXT handed over at a project's creation (lib/projects.js, parsed by lib/stepsParse.js) becomes child tasks. A
//     task that holds the mark `_steps_import` is never imported twice. It does not call createPost: the plan limit never refuses it.
//   - fixStepPrefixes: the once-per-database repair of step titles imported with the "NEW STEP date:" marker.
import { all, getSiteKv, run, setSiteKv, tx } from './db.js';
import { bumpRev, mysqlNow, setMeta, getMeta } from './posts.js';
import { TITLE_MAX, clipTitle, countSteps, stripPrefix } from './stepsParse.js';

export const STEP_BY_KEY = '_step_by', STEP_ADDED_KEY = '_step_added';
export const IMPORT_KEY = '_steps_import', RESUME_KEY = '_resume_note', PROMPT_KEY = '_todo_prompt', WONTDO_KEY = '_todo_wontdo';
export const LEFTOVER_TITLE = 'Imported notes';
const now = () => Math.floor(Date.now() / 1000);
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// A task's notes are HTML (the editor's content): one paragraph per block of text, the line breaks inside it kept.
export const notesHtml = (text) => String(text || '').split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)
  .map((p) => `<p>${p.split('\n').map(esc).join('<br>')}</p>`).join('');

const insertTask = (uid, f) => run(`INSERT INTO posts (user_id, type, parent_id, title, content, status, menu_order, created_at, updated_at)
  VALUES (:uid, 'todo', :parent, :title, :content, :status, :mo, :t, :t)`, { uid, parent: f.parent ?? null, title: f.title, content: f.content || '', status: f.status || 'publish', mo: f.mo || 0, t: f.t }).id;

// Child tasks imported before the parser dropped the marker ("⏰ NEW STEP 2026-12-18: ..."): the marker leaves the title, its day and
// the origin go to `_step_added` / `_step_by`. A title that had been cut (ends with an ellipsis, the notes start with the whole paragraph) is
// made again from the clean text: the whole paragraph becomes the title when it now fits, else the title is cut again; the marker leaves
// the notes too. Only steps that came from the steps-file import are touched: the descendants of a task that holds `_steps_import`,
// not going down into a task that is a project of its own (a nested project is a root of its own, marked or not), so a title a member
// types later ("NEW STEP 2027-01-04: call Bob") keeps its words and gets no "session" label. Runs ONCE per database: the site flag
// FIX_PREFIX_FLAG is set after the pass and later starts do no scan at all (the key is new with this restriction, so a database where
// the earlier, unrestricted pass ran gets the restricted one once more: harmless, it is idempotent). Returns the rows changed.
export const FIX_PREFIX_FLAG = 'step_prefix_fix2_done'; // fix2 (2026-12-22): the marker without a colon right after its day is dropped too
const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
export function fixStepPrefixes() {
  if (getSiteKv(FIX_PREFIX_FLAG, false)) return 0;
  const rows = all(`WITH RECURSIVE sub(id) AS (
      SELECT p.id FROM posts p JOIN post_kv k ON k.post_id = p.parent_id AND k.key = :mark WHERE p.type = 'todo'
      UNION SELECT p.id FROM posts p JOIN sub ON p.parent_id = sub.id
        WHERE p.type = 'todo' AND NOT EXISTS (SELECT 1 FROM task_dir d WHERE d.todo = sub.id))
    SELECT p.id, p.user_id, p.title, p.content FROM posts p JOIN sub ON sub.id = p.id
    WHERE NOT EXISTS (SELECT 1 FROM task_dir d WHERE d.todo = p.id) AND p.title LIKE '%NEW %' AND (p.title LIKE '%STEP%' OR p.title LIKE '%TASK%')`, { mark: IMPORT_KEY });
  let n = 0;
  const users = new Set();
  tx(() => {
    for (const r of rows) {
      const { text, added } = stripPrefix(r.title);
      if (!added) continue;
      let title = text, content = r.content;
      const first = /^<p>([^<]*)<\/p>/.exec(r.content || '');
      if (r.title.endsWith('…') && first) {
        const para = stripPrefix(unesc(first[1]).replace(/\s+/g, ' ').trim());
        if (para.added === added && para.text.startsWith(text.slice(0, -1).trimEnd())) {
          const tail = r.content.slice(first[0].length);
          if (para.text.length <= TITLE_MAX) { title = para.text; content = tail; } else { title = clipTitle(para.text); content = `<p>${esc(para.text)}</p>${tail}`; }
        }
      }
      run('UPDATE posts SET title = :title, content = :content WHERE id = :id', { id: r.id, title, content });
      if (!getMeta(r.id, STEP_ADDED_KEY, null)) setMeta(r.id, STEP_ADDED_KEY, added);
      setMeta(r.id, STEP_BY_KEY, 'session');
      users.add(r.user_id); n++;
    }
    setSiteKv(FIX_PREFIX_FLAG, true);
  });
  for (const u of users) bumpRev(u);
  return n;
}

export const stepsImported = (todo) => !!getMeta(todo, IMPORT_KEY, null);

// The steps of one project as child tasks of its task, in file order:
//   open = a task with no day (so it reads as new); done = done AND archived; wontdo = archived; a prompt = a task flagged as a prompt;
//   an open step ABOVE the DONE anchor is history: archived, not done; everything under a done, wontdo or history step is archived with it; the open resume items = the resume note of the task, per seat;
//   text no step owns = one archived task "Imported notes".
// `parsed` is parseSteps() output. Returns the counts; { skipped: true } when this task was imported before.
export function importSteps(uid, todo, parsed, { file = '', dry = false } = {}) {
  if (!dry && stepsImported(todo)) return { skipped: true };
  const n = { tasks: countSteps(parsed.tasks), open: 0, done: 0, prompt: 0, wontdo: 0, history: 0, resume: parsed.resume.length, leftover: parsed.leftover ? 1 : 0 };
  const stamp = mysqlNow();
  const walk = (list, parent, closed) => {
    let mo = 0;
    for (const s of list) {
      n[s.state]++;
      const shut = closed || !!s.history || s.state === 'done' || s.state === 'wontdo';
      if (s.history && (s.state === 'open' || s.state === 'prompt')) n.history++;
      let id = 0;
      if (!dry) {
        id = insertTask(uid, { parent, title: s.title || '(no text)', content: notesHtml(s.notes), status: shut ? 'bp_archived' : 'publish', mo: ++mo, t: now() });
        if (s.state === 'done') { setMeta(id, '_todo_done', 1); setMeta(id, '_todo_done_date', stamp); }
        if (s.state === 'wontdo') setMeta(id, WONTDO_KEY, 1);
        if (s.state === 'prompt') setMeta(id, PROMPT_KEY, 1);
        if (s.added) { setMeta(id, STEP_ADDED_KEY, s.added); setMeta(id, STEP_BY_KEY, s.by || 'session'); }
      }
      walk(s.children, id, shut);
    }
    return mo;
  };
  const work = () => {
    const last = walk(parsed.tasks, todo, false);
    if (dry) return;
    if (parsed.leftover) insertTask(uid, { parent: todo, title: LEFTOVER_TITLE, content: notesHtml(parsed.leftover), status: 'bp_archived', mo: last + 1, t: now() });
    if (parsed.resume.length) {
      const note = {};
      for (const r of parsed.resume) note[r.seat] = note[r.seat] ? `${note[r.seat]}\n\n${r.text}` : r.text;
      setMeta(todo, RESUME_KEY, note);
    }
    setMeta(todo, IMPORT_KEY, { file, at: now(), ...n });
  };
  if (dry) work(); else { tx(work); bumpRev(uid); }
  return n;
}
