// recents.js: the RECENT list and last-open view (per-user kv). Replaces bp_save_last_view, bp_recents_for_user
// and bp_recents_remove in includes/dashboard.php.
import { get, getUserKv, setUserKv } from './db.js';
import { shownName, shownNameOfTask } from './shownName.js';

export const VIEW_TYPES = ['journal', 'todo', 'project', 'manage-projects', 'tasks', 'graph', 'calendar', 'settings', 'sessions', 'minds', 'empty'];
const MAX = 20;

// sanitize_key(): lowercase [a-z0-9_-].
export const sanitizeKey = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
// sanitize_text_field(): strip tags, collapse whitespace.
export const sanitizeText = (s) => String(s ?? '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();

// bp_save_last_view() body: store the view and push todo/project onto RECENT (deduped, newest first, capped).
export function saveLastView(uid, type, id, title) {
  setUserKv(uid, '_bp_last_view', { type, id });
  recentsAdd(uid, type, id, title);
}
// Front of the recents. Also called by the server the moment a todo or project is CREATED (2026-12-08: a new item must be at
// the top of the list whatever the page does next; before, only the browser's later "view" call put it there).
export function recentsAdd(uid, type, id, title) {
  if (!['todo', 'project'].includes(type) || !id) return;
  const list = getUserKv(uid, '_bp_recents', []);
  const rest = (Array.isArray(list) ? list : []).filter((r) => !(r && r.type === type && Number(r.id) === id));
  rest.unshift({ type, id, title, ts: Math.floor(Date.now() / 1000) });
  setUserKv(uid, '_bp_recents', rest.slice(0, MAX));
}

// bp_recents_for_user(): the stored list pruned of archived/trashed/missing todos, with current titles.
export function recentsForUser(uid) {
  const list = getUserKv(uid, '_bp_recents', []);
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item || item.type === undefined || item.id === undefined) continue;
    if (item.type === 'todo') {
      const p = get("SELECT title, status FROM posts WHERE id = :id AND user_id = :uid AND type = 'todo'", { id: Number(item.id), uid });
      if (!p || ['bp_archived', 'trash'].includes(p.status)) continue;
      item.title = p.title;
    }
    // a registry project (negative id = minus its row id) whose row is gone was archived or removed: not a recent any more
    // Its title is the row's CURRENT path, like a todo's (2026-12-08: a removed project's row id was given to a new project, and
    // the old recents entry came back to life under the old name, so the search could not find the new project by its name).
    if (item.type === 'project' && Number(item.id) < 0) {
      const pr = get('SELECT p.title, p.parent_id, d.name_depth FROM task_dir d JOIN posts p ON p.id = d.todo WHERE d.todo = :id AND d.uid = :uid', { id: -Number(item.id), uid });
      if (!pr) continue;
      item.title = shownName(uid, pr); // the project's SHOWN name (its title behind its parent titles: 2026-12-23), read now, never the path
    }
    out.push(item);
  }
  // one task, one entry: a task with a folder is stored as project:-N (its folder view) and as todo:N (the task); the folder entry stays
  // (in the place of whichever was opened last, with the later stamp)
  const folders = new Map(out.filter((r) => r.type === 'project' && Number(r.id) < 0).map((r) => [-Number(r.id), r]));
  const seen = new Set();
  return out.map((r) => {
    const tid = r.type === 'todo' ? Number(r.id) : r.type === 'project' && Number(r.id) < 0 ? -Number(r.id) : 0, f = folders.get(tid);
    if (!f) return r;
    if (seen.has(tid)) return null;
    seen.add(tid);
    return { ...f, ts: Math.max(Number(f.ts) || 0, Number(r.ts) || 0) };
  }).filter(Boolean).slice(0, MAX);
}

// bp_recents_remove(): drop one item (a project that was archived or removed from the list: routes/archives.js dropProjectRecent).
export function recentsRemove(uid, type, id) {
  const list = getUserKv(uid, '_bp_recents', []);
  if (!Array.isArray(list)) return;
  const out = list.filter((r) => !(r && r.type === type && Number(r.id) === Number(id)));
  if (out.length !== list.length) setUserKv(uid, '_bp_recents', out);
}

// The SHOWN name of the task that has a folder (its title behind its parent titles), '' when none: what a project recent stores (never a path).
export const projectTitle = shownNameOfTask;

// A task's folder moved or was renamed (lib/folderMove.js rewritePaths): the stored project recent of that task (id = minus the task id, the
// same before and after) carries the task's title (never the path: 2026-12-22), read now. Order, ts and
// ids stay. The last view holds {type, id} only: the task id is unchanged by a move, so it already points at the same task.
export function recentsFollowMove(uid, moves) {
  const list = getUserKv(uid, '_bp_recents', null);
  if (!Array.isArray(list)) return;
  const to = new Map(moves.map((m) => [-Number(m.id), projectTitle(uid, m.id)]));
  let changed = false;
  const out = list.map((r) => {
    if (r && r.type === 'project' && to.has(Number(r.id)) && r.title !== to.get(Number(r.id))) { changed = true; return { ...r, title: to.get(Number(r.id)) }; }
    return r;
  });
  if (changed) setUserKv(uid, '_bp_recents', out);
}
