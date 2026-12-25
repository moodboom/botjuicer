import { BP, api, el, state, toast } from './core.js';
import { bpConfirm, bpOverflow, calModal } from './ui.js';
import { journalSync, loadArchived, loadTodos } from './data.js';
import { renderRecents } from './shell.js';
import { renderTodos } from './tasks.js';
import { showView } from './nav.js';
import { calJobLine, calWeekStart, calYmd, refreshCals, showJobEditor } from './calendar.js';
// ---- tasks and events: the "when" of a todo (docs/design/calendar.md; server lib/calendar.js) --------------------------------------
// todo = a one-line item, task = a todo with a day, event = a todo with a start and an end or all day. Three names, one object: the
// todo's `when` (null | {kind, date, end_date, start, end, every, every_n, until, text, rule?, next?}) comes with the todo's well.
export var CAL_DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], CAL_MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function calDayLabel(ymd) { var a = String(ymd).split('-'), d = new Date(+a[0], +a[1] - 1, +a[2]); return CAL_DOW[d.getDay()] + ' ' + d.getDate() + ' ' + CAL_MON[d.getMonth()]; }
export function calPlural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }
export function shiftDate(ymd, delta) {
	var a = ymd.split('-'); var d = new Date(+a[0], +a[1] - 1, +a[2]); d.setDate(d.getDate() + delta);
	return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
}
function calPlusHour(hm) { var m = /^(\d{1,2}):(\d{2})$/.exec(hm || ''); if (!m) return ''; var t = Math.min(+m[1] * 60 + (+m[2]) + 60, 1439); return ('0' + Math.floor(t / 60)).slice(-2) + ':' + ('0' + (t % 60)).slice(-2); }
// The day picker (owner 2026-12-18, New Task's "Set date/time"): one month, ‹ › to move, TODAY in the accent colour so it stands out, the day chosen
// before (sel) outlined. A click SELECTS a day (it does not close); then the optional Start/End times appear under the grid and the buttons read
// Cancel + "Set date" ("Set date and time" with a start time, plus "Clear time"). It resolves { date, start, end } (start/end '' when none) or null
// (Cancel, ✕, Esc, a click outside). st/en = the times chosen before.
export function calPickDay(sel, st, en) {
	return new Promise(function (done) {
		var m = calModal('Choose a day', 'bp-daypick'), today = state.today.date, ws = calWeekStart(), out = null, cur = sel || '', endAuto = true;
		var a = (sel || today).split('-'), y = +a[0], mo = +a[1] - 1;
		var nav = el('div', 'bp-daypick-nav'), prev = el('button', 'bp-navbtn', '‹'), next = el('button', 'bp-navbtn', '›'), lab = el('span', 'bp-daypick-month');
		prev.type = next.type = 'button'; prev.setAttribute('aria-label', 'Previous month'); next.setAttribute('aria-label', 'Next month');
		nav.appendChild(prev); nav.appendChild(lab); nav.appendChild(next); m.modal.appendChild(nav);
		var grid = el('div', 'bp-daypick-grid'); m.modal.appendChild(grid);
		function paint() {
			lab.textContent = new Date(y, mo, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
			grid.textContent = '';
			for (var i = 0; i < 7; i++) grid.appendChild(el('span', 'bp-daypick-dow', CAL_DOW[(ws + i) % 7].slice(0, 2)));
			var back = (new Date(y, mo, 1).getDay() - ws + 7) % 7, n = new Date(y, mo + 1, 0).getDate();
			for (var k = 0; k < back; k++) grid.appendChild(el('span'));
			for (var d = 1; d <= n; d++) (function (ymd) {
				var b = el('button', 'bp-daypick-day' + (ymd === today ? ' today' : '') + (ymd === cur ? ' sel' : ''), String(+ymd.slice(8))); b.type = 'button'; b.dataset.d = ymd;
				b.title = calDayLabel(ymd) + (ymd === today ? ' (today)' : ''); if (ymd === today) b.setAttribute('aria-current', 'date');
				b.addEventListener('click', function () { cur = ymd; Array.prototype.forEach.call(grid.querySelectorAll('.bp-daypick-day'), function (o) { o.classList.toggle('sel', o === b); }); paintSel(); });
				grid.appendChild(b);
			})(calYmd(y, mo, d));
		}
		function move(by) { var t = new Date(y, mo + by, 1); y = t.getFullYear(); mo = t.getMonth(); paint(); }
		prev.addEventListener('click', function () { move(-1); }); next.addEventListener('click', function () { move(1); });
		// the lower part (times + Set date) is built once, hidden until a day is selected; a click then only toggles it and the button text
		var start = el('input', 'bp-ask-input bp-daypick-start'), end = el('input', 'bp-ask-input bp-daypick-end'); start.type = end.type = 'time';
		start.setAttribute('aria-label', 'Start time'); end.setAttribute('aria-label', 'End time'); start.value = st || ''; end.value = en || ''; endAuto = !end.value;
		var timeRow = el('div', 'bp-daypick-time'); timeRow.appendChild(el('span', 'bp-np-lab', 'Start')); timeRow.appendChild(start); timeRow.appendChild(el('span', 'bp-np-lab', 'End')); timeRow.appendChild(end);
		timeRow.appendChild(el('span', 'bp-daypick-opt', 'optional')); m.modal.appendChild(timeRow);
		var acts = el('div', 'bp-ask-acts'), cancel = el('button', 'bp-ask-btn', 'Cancel'), clear = el('button', 'bp-ask-btn bp-daypick-clear', 'Clear time'), okB = el('button', 'bp-ask-btn bp-ask-ok bp-daypick-ok', 'Set date');
		cancel.type = clear.type = okB.type = 'button'; acts.appendChild(cancel); acts.appendChild(clear); acts.appendChild(okB); m.modal.appendChild(acts);
		function paintSel() { timeRow.hidden = !cur; okB.hidden = !cur; clear.hidden = !cur || !start.value; okB.textContent = start.value ? 'Set date and time' : 'Set date'; }
		function setIt() { if (!cur) return; out = { date: cur, start: start.value, end: start.value ? end.value : '' }; m.close(); }
		var shut = m.close; m.close = function () { shut(); done(out); }; // every way out goes through here
		cancel.addEventListener('click', function () { m.close(); }); okB.addEventListener('click', setIt); m.onEnter = setIt;
		clear.addEventListener('click', function () { start.value = end.value = ''; endAuto = true; paintSel(); start.focus(); });
		start.addEventListener('change', function () { if (!start.value) end.value = ''; else if (endAuto || !end.value) { end.value = calPlusHour(start.value); endAuto = true; } paintSel(); });
		start.addEventListener('input', paintSel); end.addEventListener('change', function () { endAuto = false; });
		paint(); paintSel();
		try { (grid.querySelector('.sel') || grid.querySelector('.today') || cancel).focus(); } catch (e) {}
	});
}
// The Schedule event form. o = { todo: id (an existing todo) | withTitle: true (a new one: POST calendar/event), when: the todo's when, date: the day to
// start on, onDone(r) } - r.when is the todo's new when (null after Remove), r also the new todo when one was made. A repeating event shows its rule
// as one read-only line: the page has no repeat control (a session sets it), and a save leaves the rule alone.
export function showWhenForm(o) {
	var w0 = o.when && o.when.kind === 'event' ? o.when : null;
	var m = calModal(o.withTitle ? 'New event' : 'Schedule event', 'bp-cal-form'), modal = m.modal;
	function row(label, node) { var r = el('label', 'bp-cal-row'); r.appendChild(el('span', 'bp-cal-lab', label)); r.appendChild(node); modal.appendChild(r); return r; }
	function inp(type, cls) { var i = el('input', type === 'checkbox' ? '' : 'bp-cal-in' + (cls ? ' ' + cls : '')); i.type = type; return i; }
	var title = null;
	if (o.withTitle) { title = inp('text', 'bp-cal-title'); title.placeholder = 'What is it?'; title.setAttribute('autocomplete', 'off'); row('Event', title); }
	var date = inp('date'); date.value = (w0 && w0.date) || o.date || state.today.date; row('Day', date);
	var ad = el('label', 'bp-cal-allday'), allday = inp('checkbox'); allday.checked = !!(w0 && !w0.start);
	ad.appendChild(allday); ad.appendChild(el('span', null, 'All day')); modal.appendChild(ad);
	var until = inp('date'); until.value = (w0 && w0.end_date) || date.value; var untilRow = row('Until', until);
	var start = inp('time'); start.value = (w0 && w0.start) || ''; var end = inp('time'); end.value = (w0 && w0.end) || '';
	var times = el('div', 'bp-cal-times'); times.appendChild(el('span', 'bp-cal-lab', 'Time')); times.appendChild(start); times.appendChild(el('span', 'bp-cal-to', '–')); times.appendChild(end); modal.appendChild(times);
	var endAuto = !end.value, untilAuto = !(w0 && w0.end_date);
	start.addEventListener('change', function () { if (endAuto || !end.value) { end.value = calPlusHour(start.value); endAuto = true; } });
	end.addEventListener('change', function () { endAuto = false; });
	date.addEventListener('change', function () { if (untilAuto || until.value < date.value) { until.value = date.value; untilAuto = true; } });
	until.addEventListener('change', function () { untilAuto = false; });
	function paintKind() { untilRow.hidden = !allday.checked; times.hidden = allday.checked; }
	allday.addEventListener('change', paintKind); paintKind();
	if (w0 && w0.every) { var rule = el('div', 'bp-cal-rule', '↻ ' + (w0.rule || w0.text)); rule.title = 'A repeat is set in a session; changing the day or time here keeps it'; modal.appendChild(rule); }
	var err = el('div', 'bp-cal-err'); err.setAttribute('role', 'alert'); err.hidden = true; modal.appendChild(err);
	function fail(msg) { err.textContent = msg; err.hidden = false; }
	var acts = el('div', 'bp-ask-acts'), rm = null;
	if (w0) { rm = el('button', 'bp-ask-btn danger-txt', 'Remove'); rm.type = 'button'; rm.style.marginRight = 'auto'; acts.appendChild(rm); }
	var save = el('button', 'bp-ask-btn bp-ask-ok', 'Save'); save.type = 'button'; acts.appendChild(save); modal.appendChild(acts);
	function busy(on) { save.disabled = on; if (rm) rm.disabled = on; }
	function doSave() {
		err.hidden = true;
		var b = { date: date.value };
		if (!date.value) return fail('Choose the day.');
		if (allday.checked) { b.start = ''; b.end = ''; b.end_date = until.value && until.value > date.value ? until.value : ''; }
		else {
			if (!start.value) return fail('Choose a start time, or tick All day.');
			b.start = start.value; b.end = end.value || ''; b.end_date = '';
		}
		var req;
		if (o.withTitle) { b.title = title.value.trim(); if (!b.title) return fail('Write what it is first.'); req = api('POST', BP + 'calendar/event', b); }
		else req = api('POST', BP + 'todo/' + o.todo + '/event', b);
		busy(true);
		req.then(function (r) { m.close(); if (o.onDone) o.onDone(r); }).catch(function (e) { busy(false); fail(e.message); });
	}
	function doRemove() {
		var go = function () {
			busy(true);
			api('DELETE', BP + 'todo/' + o.todo + '/when').then(function (r) { m.close(); if (o.onDone) o.onDone(r); }).catch(function (e) { busy(false); fail(e.message); });
		};
		if (w0.every) bpConfirm('This removes it from every day it repeats on.', { title: 'Remove event', okLabel: 'Remove', danger: true }).then(function (ok) { if (ok) go(); });
		else go();
	}
	save.addEventListener('click', doSave); if (rm) rm.addEventListener('click', doRemove); m.onEnter = doSave;
	try { (title || (allday.checked ? date : start.value ? date : start)).focus(); } catch (e) {}
}
// The head label of a todo's when (after the title): its text, and for a repeating event the next day it falls on.
export function whenHeadText(wh) { return wh ? wh.text + (wh.every ? (wh.next ? ' · next ' + calDayLabel(wh.next) : ' · over') : '') : ''; }
// Add to today + Schedule event for a todo's bottom bar. One press on Add to today, no dialog; pressed while the todo is a task ON TODAY, a press then
// makes it a plain todo; hidden while it is an event (an event is removed as an event first). Schedule event opens the form; pressed while an event.
export function buildWhenButtons(w) {
	var todayB = el('button', 'term-key bp-when-btn', 'Add to today'), evB = el('button', 'term-key bp-when-btn', 'Schedule event');
	var carryB = el('button', 'term-key bp-when-btn bp-carry-btn', 'Carry forward');
	todayB.type = evB.type = carryB.type = 'button';
	todayB.title = 'Put this task on today'; evB.title = 'Give this task a start and an end, or make it an all-day event';
	function paint() {
		var wh = w.todo.when, ev = !!(wh && wh.kind === 'event'), on = !!(wh && wh.kind === 'task' && wh.date === state.today.date);
		todayB.hidden = ev; todayB.classList.toggle('on', on); todayB.setAttribute('aria-pressed', on ? 'true' : 'false');
		todayB.title = on ? 'On today: press to take the date off' : 'Put this task on today';
		var cr = !!(wh && wh.kind === 'task' && wh.carry); // Carry forward: only a task with a day; on = it stays on today's list until done
		carryB.hidden = !(wh && wh.kind === 'task'); carryB.classList.toggle('on', cr); carryB.setAttribute('aria-pressed', cr ? 'true' : 'false');
		carryB.title = cr ? 'It stays on today\u2019s list every day until it is done: press to stop' : 'Keep this task on today\u2019s list every day until it is done';
		evB.hidden = ev; // an event's schedule under its name opens the form (owner 2026-12-16)
	}
	function changed(wh) { w.todo.when = wh || null; if (w.paintWhen) w.paintWhen(); paint(); refreshCals(true); }
	w.paintBtns = paint;
	todayB.addEventListener('click', function () {
		var wh = w.todo.when, on = !!(wh && wh.kind === 'task' && wh.date === state.today.date);
		todayB.disabled = true;
		(on ? api('DELETE', BP + 'todo/' + w.todo.id + '/when') : api('POST', BP + 'todo/' + w.todo.id + '/task', {}))
			.then(function (r) { changed(r && r.when); }).catch(function (e) { toast(e.message, true); }).then(function () { todayB.disabled = false; });
	});
	carryB.addEventListener('click', function () {
		var wh = w.todo.when; if (!wh || wh.kind !== 'task') return;
		carryB.disabled = true;
		api('POST', BP + 'todo/' + w.todo.id + '/carry', { carry: !wh.carry })
			.then(function (r) { changed(r && r.when); }).catch(function (e) { toast(e.message, true); }).then(function () { carryB.disabled = false; });
	});
	evB.addEventListener('click', function () {
		showWhenForm({ todo: w.todo.id, when: w.todo.when, date: state.today.date, onDone: function (r) { changed(r && r.when); } });
	});
	paint();
	return w.topCarry ? [todayB, evB] : [todayB, carryB, evB]; // the one view draws the carry switch in its top line
}
// A list popup of a day's tasks and events (the counts line): events first (all day, then by start), then tasks, done ones struck through; a row opens the todo.
function showDayList(date, items, jobs, alljobs, onChange) {
	var m = calModal(calDayLabel(date), 'bp-cal-list'), list = el('div', 'bp-modal-list');
	var evs = items.filter(function (i) { return i.kind === 'event'; }), tasks = items.filter(function (i) { return i.kind !== 'event'; });
	evs.sort(function (a, b) { return (a.start || '') < (b.start || '') ? -1 : (a.start || '') > (b.start || '') ? 1 : 0; });
	evs.concat(tasks).forEach(function (i) {
		var r = el('button', 'bp-cal-item' + (i.done ? ' done' : '')); r.type = 'button';
		r.appendChild(el('span', 'bp-cal-time', i.kind === 'event' ? (i.start ? i.start + ' - ' + i.end : 'all day') : (i.done ? '☑' : '☐')));
		r.appendChild(el('span', 'bp-cal-itxt', i.title || '(untitled)'));
		if (i.repeat) r.appendChild(el('span', 'bp-cal-rep', '↻'));
		r.addEventListener('click', function () { m.close(); showView('todo', i.id); });
		list.appendChild(r);
	});
	(jobs || []).forEach(function (e) { // the day's scheduled jobs, after the tasks
		var j = (alljobs || []).filter(function (x) { return x.id === e.id; })[0];
		list.appendChild(calJobLine(e, function () { if (j) { m.close(); showJobEditor(j, onChange); } }));
	});
	m.modal.appendChild(list);
}
// The tasks of a journal day under its line: each row = a box that finishes the task (the task view's close),
// its title (opens the task), an event's time. On today a second group "Carried forward" lists the carried tasks of earlier days, each with
// "Stop carrying". Rows are keyed by task id and updated in place on every reload: the list is never cleared and rebuilt.
function syncKeyed(box, items, keyOf, build, update) {
	var have = {}, prev = null;
	Array.prototype.forEach.call(box.children, function (c) { if (c.dataset && c.dataset.key) have[c.dataset.key] = c; });
	items.forEach(function (it) {
		var k = String(keyOf(it)), row = have[k];
		if (row) delete have[k]; else { row = build(it); row.dataset.key = k; }
		update(row, it);
		var want = prev ? prev.nextSibling : box.firstChild;
		if (row !== want) box.insertBefore(row, want);
		prev = row;
	});
	Object.keys(have).forEach(function (k) { box.removeChild(have[k]); });
}
function buildDayTasks(getDate, reload) {
	var wrap = el('div', 'bp-daytasks'), list = el('div', 'bp-daytasks-list'), head = el('div', 'bp-daytasks-head', 'Carried forward'), clist = el('div', 'bp-daytasks-list');
	wrap.hidden = true; head.hidden = true; list.setAttribute('role', 'list'); clist.setAttribute('role', 'list');
	wrap.appendChild(list); wrap.appendChild(head); wrap.appendChild(clist);
	function finish(i, cb) {
		cb.disabled = true;
		api('POST', BP + 'todo/' + i.id + '/close').then(function () {
			toast('done \u00b7 logged to journal');
			Promise.all([loadTodos(), loadArchived()]).then(function () { renderTodos(); renderRecents(); });
			if (journalSync && document.getElementById('bp-journal-body')) journalSync(); // adopts the logged line unless there is typing
			return reload();
		}).catch(function (e) { cb.checked = false; cb.disabled = false; toast(e.message, true); });
	}
	function stop(i, b) {
		b.disabled = true;
		api('POST', BP + 'todo/' + i.id + '/carry', { carry: false }).then(function () { return reload(); }).catch(function (e) { b.disabled = false; toast(e.message, true); });
	}
	function build() {
		var row = el('div', 'bp-daytask'); row.setAttribute('role', 'listitem');
		var cb = el('input', 'bp-daytask-box'); cb.type = 'checkbox'; cb.setAttribute('aria-label', 'Finish this task');
		var tm = el('span', 'bp-daytask-time');
		var t = el('button', 'bp-daytask-title'); t.type = 'button';
		var from = el('span', 'bp-daytask-from'), st = el('button', 'bp-dayline-btn bp-daytask-stop', 'Stop carrying'); st.type = 'button';
		st.title = 'It stays on its own day and goes to the backlog';
		row._cb = cb; row._tm = tm; row._t = t; row._from = from; row._st = st;
		cb.addEventListener('change', function () { if (cb.checked) finish(row._i, cb); });
		t.addEventListener('click', function () { showView('todo', row._i.id); });
		st.addEventListener('click', function () { stop(row._i, st); });
		[cb, tm, t, from, st].forEach(function (n) { row.appendChild(n); });
		return row;
	}
	function update(row, i, carried) {
		row._i = i;
		var ev = i.kind === 'event', done = !ev && !!i.done, title = i.title || '(untitled)';
		row.classList.toggle('done', done);
		row._cb.hidden = ev; row._cb.checked = done; row._cb.disabled = done;
		row._tm.hidden = !ev; row._tm.textContent = ev ? (i.start ? i.start + '\u2013' + i.end : 'all day') : '';
		if (row._t.textContent !== title) row._t.textContent = title;
		row._from.hidden = row._st.hidden = !carried;
		if (carried) row._from.textContent = calDayLabel(i.date);
	}
	function paint(cur) {
		var ok = !!cur && cur.date === getDate(), items = ok ? cur.items : [], car = ok ? cur.carried : [];
		syncKeyed(list, items, function (i) { return i.id; }, build, function (r, i) { update(r, i, false); });
		syncKeyed(clist, car, function (i) { return i.id; }, build, function (r, i) { update(r, i, true); });
		head.hidden = !car.length; wrap.hidden = !items.length && !car.length;
	}
	return { el: wrap, paint: paint };
}
// The journal day's one line: `3 tasks, 2 events` (drawn only when there is something) and, on today, `4 unfinished earlier`. No Add task
// button here (owner 2026-12-18: the sidebar's New Task, which has "Set date", is the one way; a second button was noise), and the whole
// line is hidden on a day with nothing to count. The row overflows into ⋯ by fit (bpOverflow). load() re-reads the day without touching
// the editor, focus or an open popup. getDate() = the day shown.
export function buildDayLine(getDate) {
	var line = el('div', 'bp-dayline'); line.id = 'bp-day-line';
	var cnt = el('button', 'bp-dayline-btn bp-dayline-cnt'), unf = el('button', 'bp-dayline-btn bp-dayline-unf'), sp = el('span', 'bp-dayline-sp bp-ovf-keep');
	cnt.type = unf.type = 'button'; cnt.hidden = unf.hidden = true; line.hidden = true;
	cnt.title = 'The tasks and events of this day'; unf.title = 'Tasks of earlier days that are not done';
	var cur = null, seq = 0;
	var dayTasks = buildDayTasks(getDate, function () { return load(); });
	function paint() {
		var d = getDate(), items = cur && cur.date === d ? cur.items : [], parts = [];
		var tasks = items.filter(function (i) { return i.kind === 'task'; }).length, evs = items.length - tasks, jn = cur && cur.date === d ? cur.jobs.length : 0;
		if (tasks) parts.push(calPlural(tasks, 'task')); if (evs) parts.push(calPlural(evs, 'event')); if (jn) parts.push(calPlural(jn, 'job'));
		cnt.textContent = parts.join(', '); cnt.hidden = !parts.length;
		var n = cur && d === state.today.date ? cur.unfinished : 0;
		unf.textContent = n + ' unfinished earlier'; unf.hidden = !(n > 0);
		line.hidden = cnt.hidden && unf.hidden;
		dayTasks.paint(cur);
	}
	function load() {
		var d = getDate(), my = ++seq;
		return api('GET', BP + 'calendar?from=' + d + '&to=' + d).then(function (r) {
			if (my !== seq || !line.isConnected || d !== getDate()) return; // a newer read, another day or another view
			var dd = (r.days || {})[d] || { items: [] };
			cur = { date: d, items: dd.items, jobs: dd.jobs || [], alljobs: r.jobs || [], unfinished: r.unfinished || 0, carried: d === state.today.date ? (r.carried || []) : [] }; paint();
		}).catch(function () {});
	}
	cnt.addEventListener('click', function () { if (cur && cur.date === getDate()) showDayList(cur.date, cur.items, cur.jobs, cur.alljobs, load); });
	unf.addEventListener('click', function () { var y = shiftDate(state.today.date, -1); showView('calendar', 0, { preset: { layout: 'list', notDone: true, to: y } }); }); // the earlier days' tasks that are not done
	[cnt, unf, sp].forEach(function (n) { line.appendChild(n); });
	bpOverflow(line);
	return { el: line, tasks: dayTasks.el, load: load };
}
