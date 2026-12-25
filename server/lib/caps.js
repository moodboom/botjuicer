// caps.js: the per-tier COUNT caps (2026-11-17) - how many open todos and registered projects one member may hold. The numbers
// are the tier table's `maxTodos` / `maxProjects` (lib/tiers.js; 0 = no limit; MAM_TIERS overrides them per deploy). Enforced where a
// NEW one is created (posts.js createPost, the projects registry / create routes); nothing that exists is ever taken away, so
// lowering a cap or reopening a finished todo never fails - only the next create does.
import { get } from './db.js';
import { limitsOf } from './tiers.js';
import { ApiError } from './posts.js';

// Counted = an open TOP-LEVEL task without a folder: not finished, archived or trashed. Child tasks
// (the steps of a task) are free; a task with a folder counts as a project instead; a directory task (post_kv _dir_name: lib/treePaths.js) is free.
export const openTodos = (uid) => get(`SELECT COUNT(*) AS n FROM posts p WHERE p.user_id = :uid AND p.type = 'todo' AND p.status NOT IN ('trash', 'bp_archived')
  AND p.parent_id IS NULL AND NOT EXISTS (SELECT 1 FROM task_dir d WHERE d.todo = p.id)
  AND NOT EXISTS (SELECT 1 FROM post_kv k WHERE k.post_id = p.id AND k.key = '_dir_name')
  AND NOT EXISTS (SELECT 1 FROM post_kv k WHERE k.post_id = p.id AND k.key = '_todo_done' AND k.value IN ('1', '"1"', 'true'))`, { uid }).n;
export const projectCount = (uid) => get('SELECT COUNT(*) AS n FROM task_dir WHERE uid = :uid', { uid }).n; // tasks with a folder

// {todos: {used, max}, projects: {used, max}} (max 0 = no limit).
export function capsOf(uid) {
  const t = limitsOf(uid);
  return { todos: { used: openTodos(uid), max: t.maxTodos }, projects: { used: projectCount(uid), max: t.maxProjects } };
}

// 409 mam_tier_todos / mam_tier_projects when one more would pass the member's cap (the SPA shows the message as is).
export function assertTodoCap(uid) {
  const t = limitsOf(uid);
  if (t.maxTodos > 0 && openTodos(uid) >= t.maxTodos) {
    throw new ApiError(409, 'mam_tier_todos', `Your plan (${t.name}) holds up to ${t.maxTodos} open tasks - finish or archive one, or upgrade your plan.`);
  }
}
export function assertProjectCap(uid) {
  const t = limitsOf(uid);
  if (t.maxProjects > 0 && projectCount(uid) >= t.maxProjects) {
    throw new ApiError(409, 'mam_tier_projects', `Your plan (${t.name}) holds up to ${t.maxProjects} project${t.maxProjects === 1 ? '' : 's'} - remove one, or upgrade your plan.`);
  }
}
