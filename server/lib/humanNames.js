// humanNames.js: the names of before the unified task were folder names ("support-desk-chatbot"). The rule (2026-12-22): the
// page shows the name the member typed, the folder name is GENERATED from it, never the other way round. For the data that already exists
// names like support-desk-chatbot are converted to Support Desk Chatbot: this pass, once per database.
//
// Only a name that is still the folder's own is touched (a task with a folder whose title is its folder-derived label at name depth 0, and a
// directory task whose title is its directory's name): a name the member typed stays. And only when the new name GENERATES the folder
// name that is already there (growSlug(new) === the folder's last segment), so nothing moves on disk and the rule holds from then on: the
// member's next rename renames the folder like any other. A title that carries parent folders (name depth > 0, "taxes/2025") is left as it
// is and counted: its human name and its folder cannot both stay (the site's operator decides).
import { all, getSiteKv, run, setSiteKv, tx } from './db.js';
import { bumpRev } from './posts.js';
import { projectLabel } from './registry.js';
import { growSlug } from './projects.js';
import { DIR_NAME_KEY } from './folderMove.js';

export const HUMAN_NAMES_FLAG = 'human_names_done';
// "support-desk-chatbot" -> "Support Desk Chatbot"; "example.com" -> "Example.com"; "444-maple" -> "444 Maple"
export const humanName = (leaf) => String(leaf || '').split(/[-_]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');

// -> { renamed, kept (names with parent folders in them), skipped (the new name would not give the same folder) }; dry = change nothing.
export function humanizeNames({ dry = false, force = false } = {}) {
  const out = { renamed: 0, kept: [], skipped: [], list: [] };
  if (!dry && !force && getSiteKv(HUMAN_NAMES_FLAG, false)) return out;
  const jobs = [];
  for (const r of all('SELECT p.id, p.user_id, p.title, d.full_path, d.name_depth FROM task_dir d JOIN posts p ON p.id = d.todo', {})) {
    const leaf = String(r.full_path).split('/').filter(Boolean).pop() || '';
    if (r.title !== projectLabel(r.full_path, r.name_depth)) continue; // a typed name
    if (Number(r.name_depth) > 0) { out.kept.push(r.title); continue; }
    jobs.push({ id: r.id, uid: r.user_id, was: r.title, leaf });
  }
  for (const r of all(`SELECT p.id, p.user_id, p.title, k.value FROM post_kv k JOIN posts p ON p.id = k.post_id WHERE k.key = :k AND p.type = 'todo'`, { k: DIR_NAME_KEY })) {
    let name = r.value; try { name = JSON.parse(r.value); } catch { /* stored bare */ }
    if (typeof name !== 'string' || !name || r.title !== name) continue; // renamed by the member already
    jobs.push({ id: r.id, uid: r.user_id, was: r.title, leaf: name });
  }
  const users = new Set();
  const work = () => {
    for (const j of jobs) {
      const title = humanName(j.leaf);
      if (!title || title === j.was) continue;
      if (growSlug(title) !== j.leaf) { out.skipped.push(j.was); continue; }
      out.list.push([j.was, title]);
      if (!dry) { run('UPDATE posts SET title = :title WHERE id = :id', { id: j.id, title }); users.add(j.uid); }
      out.renamed++;
    }
    if (!dry) setSiteKv(HUMAN_NAMES_FLAG, true);
  };
  if (dry) work(); else tx(work);
  for (const u of users) bumpRev(u);
  return out;
}

// ---- the second pass (2026-12-22) ----
// "Parent folders in the name" is gone: a name is the task's title, full stop, and a title that stands for a folder holds no "/". A title that
// is still the folder-derived label WITH parent folders ("taxes/2025" for finances/taxes/2025, "field-notes/app") becomes the human name
// of the folder's last segment ("2025", "App") when that generates the folder that is there (growSlug), so NOTHING moves on disk; the tree
// shows the parent. A title the member typed stays. A new site flag, so it runs once more on a database where the first pass ran.
export const PARENT_NAMES_FLAG = 'human_names_parents_done';
export function humanizeParentNames({ dry = false, force = false } = {}) {
  const out = { renamed: 0, skipped: [], list: [] };
  if (!dry && !force && getSiteKv(PARENT_NAMES_FLAG, false)) return out;
  const jobs = [];
  for (const r of all('SELECT p.id, p.user_id, p.title, d.full_path FROM task_dir d JOIN posts p ON p.id = d.todo', {})) {
    const segs = String(r.full_path).split('/').filter(Boolean), leaf = segs[segs.length - 1] || '';
    let derived = false;
    for (let d = 1; d < segs.length && !derived; d++) derived = r.title === projectLabel(r.full_path, d);
    if (derived) jobs.push({ id: r.id, uid: r.user_id, was: r.title, leaf });
  }
  const users = new Set();
  const work = () => {
    for (const j of jobs) {
      const title = humanName(j.leaf);
      if (!title || growSlug(title) !== j.leaf) { out.skipped.push(j.was); continue; }
      out.list.push([j.was, title]);
      if (!dry) { run('UPDATE posts SET title = :title WHERE id = :id', { id: j.id, title }); users.add(j.uid); }
      out.renamed++;
    }
    if (!dry) setSiteKv(PARENT_NAMES_FLAG, true);
  };
  if (dry) work(); else tx(work);
  for (const u of users) bumpRev(u);
  return out;
}
