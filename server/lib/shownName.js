// shownName.js: the name a project is SHOWN by wherever it is named flat (2026-12-23): its task's title, behind it the titles of
// that many PARENT tasks (task_dir.name_depth, 0..9, a DISPLAY setting: it never changes a title or a folder). Computed on every read, never
// stored, so it follows a rename or a move of an ancestor by itself. Imports only the database (no cycles).
import { get } from './db.js';

export const MAX_NAME_DEPTH = 9;
export const NAME_SEP = '/';
export const cleanDepth = (v) => Math.max(0, Math.min(MAX_NAME_DEPTH, Math.trunc(Number(v)) || 0));

// The titles of the parents shown for a task whose parent is `parentId`: up to `depth` ancestors, nearest last. Fewer ancestors = as many as there are.
export function parentTitles(uid, parentId, depth) {
  const names = [];
  let pid = Number(parentId) || 0;
  const want = cleanDepth(depth);
  // a TRASHED ancestor's title is never shown (it is not in the member's tree any more): it is passed over and does not count towards the depth
  for (let i = 0, hops = 0; pid && i < want && hops < 64; hops++) {
    const a = get('SELECT title, parent_id, status FROM posts WHERE id = :id AND user_id = :uid', { id: pid, uid });
    if (!a) break;
    if (a.status !== 'trash') { names.unshift(String(a.title ?? '')); i++; }
    pid = Number(a.parent_id) || 0;
  }
  return names;
}
// row = { title, parent_id, name_depth }
export const shownName = (uid, row) => parentTitles(uid, row.parent_id, row.name_depth).concat(String(row.title ?? '')).join(NAME_SEP);
// The shown name of the task that has a folder, '' when it has none.
export function shownNameOfTask(uid, taskId) {
  const r = get('SELECT p.title, p.parent_id, d.name_depth FROM task_dir d JOIN posts p ON p.id = d.todo WHERE d.todo = :id AND d.uid = :uid', { id: Number(taskId) || 0, uid });
  return r ? shownName(uid, r) : '';
}
