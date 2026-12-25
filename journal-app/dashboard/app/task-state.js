// task-state.js: the state of a task and of a project, computed in the page. A pure module (dev/spa-split/manifest.json "pure"):
// it imports nothing and touches no browser object, so node imports it as it is (test/lib/taskState.test.js runs it beside the server's).
// The state of a task: the twin of server/lib/taskState.js (test/lib/taskState.test.js runs both; change the two together).
export function taskState(t, today, nowMin) {
	if (t.archived) return 'archived';
	if (t.done) return 'done';
	if (!t.date) return 'new';
	if (t.date > today) return 'planned';
	if (t.kind === 'event') {
		// a timed or all-day entry: done once its end has passed, no carry forward; a repeating one only once its last day has
		if (t.every) return t.until && t.until < today ? 'done' : 'in_progress';
		var last = t.end_date || t.date;
		if (last < today) return 'done';
		if (last === today && t.end_min !== null && t.end_min !== undefined && t.end_min <= nowMin) return 'done';
		return 'in_progress';
	}
	if (t.date === today) return 'in_progress';
	return t.carry ? 'in_progress' : 'backlog';
}
// A project's state (provisional rule D): the twin of server/lib/taskState.js projectState (the same test runs both).
export function projectState(p, today) {
	if (p.archived) return 'archived';
	if (p.done) return 'done';
	if (p.date && p.date > today) return 'planned';
	if (p.paused) return 'backlog';
	return 'in_progress';
}
