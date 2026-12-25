// The six states of a task, worked out from four stored facts: the day, done, archived and
// carry forward. Nothing is stored and nothing runs at midnight: this is a pure function of the row, the member's own day and
// the member's minute of that day. The SPA holds a twin (journal-app/dashboard/app.js taskState); test/lib/taskState.test.js
// runs both over the same cases, so change the two together.
//   t = { archived, done, date, end_date, start_min, end_min, kind, every, until, carry }   (date null = no day)
export const TASK_STATES = ['new', 'planned', 'in_progress', 'backlog', 'done', 'archived'];
export const TASK_STATE_LABELS = { new: 'new', planned: 'planned', in_progress: 'in progress', backlog: 'backlog', done: 'done', archived: 'archived' };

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

// A parent shows in progress when any child is in progress (computed, not stored). A done or archived parent stays what it is.
export function parentState(own, childStates) {
	if (own === 'done' || own === 'archived') return own;
	return childStates.includes('in_progress') ? 'in_progress' : own;
}

// A PROJECT (provisional rule D): a task that has a folder AND has had a session at least
// once (post_kv `_had_session`). Its state does not follow its steps: archived / done as stored; planned when its day is in the future;
// backlog while the member has paused it (post_kv `_paused`; starting a session clears it); else in progress. A project shows on a
// journal day or as carried forward only when it has a day (those lists read the day, never this state).
//   p = { archived, done, date, paused }
export function projectState(p, today) {
	if (p.archived) return 'archived';
	if (p.done) return 'done';
	if (p.date && p.date > today) return 'planned';
	if (p.paused) return 'backlog';
	return 'in_progress';
}
