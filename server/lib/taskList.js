// taskList.js: the left bar's list of the member's tasks by state. Only TOP-LEVEL tasks
// (no parent) show; a task that is not done or archived reads in progress when any task under it, at any depth, is in progress. Only a
// task with a day can be in progress, so the descendants are found from the dated rows (one query) and walked UP the parent map, never by
// walking a project's thousands of undated child tasks one by one.
import { all } from './db.js';
import { memberNowMin, memberToday, projectsByRule, stateOfRow } from './calendar.js';
import { projectState } from './taskState.js';

export const CLOSED_CAP = 100;
const GROUPS = ['in_progress', 'planned', 'new', 'backlog'];
const FIN = "COALESCE(k.value, '') IN ('1', 'true')";

export function taskStates(uid, withClosed = false) {
	const today = memberToday(uid), nowMin = memberNowMin(uid);
	// every dated, not trashed task of the member whose day has come (a planned one cannot be in progress): which of them are in progress
	const live = new Set();
	const dated = all(`SELECT w.*, p.status AS status, ${FIN} AS fin FROM todo_when w JOIN posts p ON p.id = w.todo LEFT JOIN post_kv k ON k.post_id = p.id AND k.key = '_todo_done'
		WHERE w.uid = :uid AND p.type = 'todo' AND p.status != 'trash' AND w.date <= :today`, { uid, today });
	const progress = dated.filter((r) => stateOfRow(r, !!r.fin && r.kind !== 'event', r.status === 'bp_archived' && !r.fin, today, nowMin) === 'in_progress');
	if (progress.length) {
		const parent = new Map();
		for (const p of all("SELECT id, parent_id FROM posts WHERE user_id = :uid AND type = 'todo' AND status != 'trash'", { uid })) parent.set(p.id, p.parent_id || 0);
		for (const r of progress) {
			for (let a = parent.get(r.todo), n = 0; a && n < 64 && !live.has(a); a = parent.get(a), n++) live.add(a);
		}
	}
	const rows = all(`SELECT p.id, p.title, p.status, p.menu_order, p.updated_at, ${FIN} AS fin, w.date, w.end_date, w.start_min, w.end_min, w.kind, w.every, w.until, w.carry, d.full_path AS path
		FROM posts p LEFT JOIN todo_when w ON w.todo = p.id LEFT JOIN post_kv k ON k.post_id = p.id AND k.key = '_todo_done' LEFT JOIN task_dir d ON d.todo = p.id
		WHERE p.user_id = :uid AND p.type = 'todo' AND (p.parent_id IS NULL OR p.parent_id = 0) AND p.status != 'trash'`, { uid });
	const by = { in_progress: [], planned: [], new: [], backlog: [], done: [], archived: [] };
	const proj = projectsByRule(uid); // rule D: a project's state is its own (lib/taskState.js projectState), never rolled up
	for (const r of rows) {
		const isEvent = r.kind === 'event';
		let state = stateOfRow(r.kind ? r : null, !!r.fin && !isEvent, r.status === 'bp_archived' && !r.fin, today, nowMin);
		if (proj.has(r.id)) state = projectState({ archived: r.status === 'bp_archived' && !r.fin, done: !!r.fin && !isEvent, date: r.date, paused: proj.get(r.id).paused }, today);
		else if (state !== 'done' && state !== 'archived' && live.has(r.id)) state = 'in_progress';
		by[state].push({ id: r.id, title: r.title, state, date: r.date || null, folder: !!r.path, path: r.path || '', _o: r.menu_order || 0, _u: r.updated_at || 0 });
	}
	const byDay = (dir) => (a, b) => (a.date === b.date ? a._o - b._o || a.id - b.id : !a.date ? 1 : !b.date ? -1 : (a.date < b.date ? -dir : dir));
	by.in_progress.sort(byDay(1)); by.backlog.sort(byDay(1)); by.planned.sort(byDay(1));
	by.new.sort((a, b) => a._o - b._o || a.id - b.id);
	for (const k of ['done', 'archived']) by[k].sort((a, b) => b._u - a._u || b.id - a.id);
	const clean = (l) => l.map(({ _o, _u, ...r }) => r);
	const groups = {}, closed = { done: by.done.length, archived: by.archived.length };
	for (const k of GROUPS) groups[k] = clean(by[k]);
	if (withClosed) for (const k of ['done', 'archived']) groups[k] = clean(by[k].slice(0, CLOSED_CAP));
	return { ok: true, groups, closed };
}
