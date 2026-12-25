import { BOOT, BP, api, debounce, el, state, toast } from './core.js';
import { bpConfirm, bpOverflow, bpPrompt, calModal } from './ui.js';
import { contentSearch, loadTodos } from './data.js';
import { bpSwitcherItems, buildTopName, bumpRecent, renderRecents, setTopTitle } from './shell.js';
import { renderTodos } from './tasks.js';
import { set_calCleanup, showView } from './nav.js';
import { CAL_DOW, calDayLabel, calPlural, shiftDate, showWhenForm } from './when.js';
// ---- the Calendar view (docs/design/calendar.md, phase 1b) --------------------------------------------------------------------------
// A full-pane view like the graph: renderRight() gives it #bp-right. Month layout (7 columns x 6 weeks, each cell drawn by MEASURED FIT: lines, then
// counts, then dots) or List layout (days with something, in a date range). Filters are applied here, in the page, over what GET calendar loaded.
// Layout + filters live per device in localStorage `bp_cal_opts`; the month shown is not kept. The scheduled jobs (BOOT.schedule) are one ⏱ button per
// day (a modal lists them) and a list under the grid; a job opens its own editor (showJobEditor).
var CAL_OPTS_KEY = 'bp_cal_opts';
export var calSync = null;    // the open view's reload, run when the change poll sees a new revision
export var calKeys = null;    // the open view's bare-letter keys; onHotkey asks it only while state.view.type is 'calendar'
function calDefaults() {
	return { layout: 'month', find: '', from: '', to: '', projects: [], projMode: 'only', todos: [], todoMode: 'only', kinds: { task: true, event: true, job: true, day: true }, notDone: false };
}
function calLoadOpts() {
	var o = calDefaults(), s = null;
	try { s = JSON.parse(localStorage.getItem(CAL_OPTS_KEY) || 'null'); } catch (e) {}
	if (!s || typeof s !== 'object') return o;
	if (s.layout === 'list') o.layout = 'list';
	if (typeof s.find === 'string') o.find = s.find;
	if (/^\d{4}-\d{2}-\d{2}$/.test(s.from || '')) o.from = s.from;
	if (/^\d{4}-\d{2}-\d{2}$/.test(s.to || '')) o.to = s.to;
	if (Array.isArray(s.projects)) o.projects = s.projects.filter(function (p) { return typeof p === 'string'; });
	if (s.projMode === 'hide') o.projMode = 'hide';
	if (Array.isArray(s.todos)) o.todos = s.todos.filter(function (t) { return t && +t.id > 0; }).map(function (t) { return { id: +t.id, title: String(t.title || '') }; });
	if (s.todoMode === 'hide') o.todoMode = 'hide';
	if (s.kinds && typeof s.kinds === 'object') ['task', 'event', 'job', 'day'].forEach(function (k) { if (s.kinds[k] === false) o.kinds[k] = false; });
	if (s.notDone === true) o.notDone = true;
	return o;
}
// 0 = Sunday .. 6 = Saturday. The browser's own answer when it has one (Intl.Locale weekInfo), else Sunday for en-US-like locales, Monday otherwise.
export function calWeekStart() {
	try {
		var l = new Intl.Locale(navigator.language || 'en-US'), wi = l.getWeekInfo ? l.getWeekInfo() : l.weekInfo;
		if (wi && wi.firstDay >= 1 && wi.firstDay <= 7) return wi.firstDay % 7;
	} catch (e) {}
	var m = /[-_]([A-Za-z]{2})\b/.exec(navigator.language || '');
	return (!m || m[1].toUpperCase() === 'US' || m[1].toUpperCase() === 'CA') ? 0 : 1;
}
function calDaysBetween(a, b) { var x = a.split('-'), y = b.split('-'); return Math.round((Date.UTC(+y[0], +y[1] - 1, +y[2]) - Date.UTC(+x[0], +x[1] - 1, +x[2])) / 86400000); }
export function calYmd(y, m, d) { return y + '-' + ('0' + (m + 1)).slice(-2) + '-' + ('0' + d).slice(-2); } // m is 0-based
function calTodoTitle(id) {
	var t = (state.todos || []).filter(function (x) { return String(x.id) === String(id); })[0] || (state.archived || []).filter(function (x) { return String(x.id) === String(id); })[0];
	return t ? t.title : 'task ' + id;
}
// The filters as predicates. o = { re, from, to, proj: {set, mode}|null, todo: {ids, mode}|null, kinds, notDone, sch }.
function calMatcher(o) {
	function projOk(paths) {
		if (!o.proj) return true;
		var any = paths.length ? paths.some(function (p) { return o.proj.set.indexOf(p) >= 0; }) : o.proj.set.indexOf('') >= 0;
		return o.proj.mode === 'hide' ? !any : any;
	}
	function todoOk(ids) {
		if (!o.todo) return true;
		var any = ids.some(function (i) { return o.todo.ids.indexOf(+i) >= 0; });
		return o.todo.mode === 'hide' ? !any : any;
	}
	function anyRe(list) { return list.some(function (s) { return o.re.test(s || ''); }); }
	return {
		date: function (d) { return (!o.from || d >= o.from) && (!o.to || d <= o.to); },
		item: function (i) {
			var k = i.kind === 'event' ? 'event' : 'task';
			if (!o.kinds[k]) return false;
			if (o.notDone && !(k === 'task' && !i.done)) return false;
			if (o.re && !anyRe([i.title].concat(i.projects || []))) return false;
			return projOk(i.projects || []) && todoOk([i.id].concat(i.under || []));
		},
		job: function (j) {
			if (!o.sch || !o.kinds.job || o.notDone) return false;
			if (o.re && !anyRe([j.name, j.kind === 'prompt' ? j.prompt : j.command, j.project_title || '', j.project])) return false;
			return projOk(j.project ? [j.project] : []) && todoOk(j.todo ? [j.todo] : []);
		},
		day: function (dd) { // the journal-day mark
			if (!dd.written || !o.kinds.day || o.notDone) return false;
			if (o.re && !anyRe(dd.projects || [])) return false;
			return projOk(dd.projects || []) && todoOk(dd.todos || []);
		}
	};
}
function calSortItems(items) {
	var rank = function (i) { return i.kind === 'event' ? (i.start ? 1 : 0) : 2; };
	return items.map(function (i, n) { return { i: i, n: n }; }).sort(function (a, b) {
		var ra = rank(a.i), rb = rank(b.i);
		if (ra !== rb) return ra - rb;
		if (ra === 1 && a.i.start !== b.i.start) return a.i.start < b.i.start ? -1 : 1;
		if (ra === 2 && !a.i.done !== !b.i.done) return a.i.done ? 1 : -1;
		return a.n - b.n;
	}).map(function (x) { return x.i; });
}
function calOpenDay(ymd) { // a journal day by date, never creating it: GET journal/day/<date> looks up only (id 0 = not written yet)
	api('GET', BP + 'journal/day/' + ymd).then(function (j) {
		if (j && j.id) showView('journal', j.id); else showView('journal', 0, { date: ymd });
	}).catch(function (e) { toast(e.message, true); });
}
// The ONE add-task path (the day line and this view): ask for a title, POST calendar/task, refresh the todo list. after(p) = the new todo.
function calAfterAdd(p) { loadTodos().then(function () { renderTodos(); if (p && p.id) bumpRecent('todo', p.id, p.title && (p.title.raw || p.title.rendered) || ''); }); }
function calAddTask(d, after) {
	bpPrompt('', '', { title: 'Add task · ' + calDayLabel(d), okLabel: 'Add' }).then(function (v) {
		if (!v) return;
		api('POST', BP + 'calendar/task', { date: d, title: v }).then(function (p) { calAfterAdd(p); if (after) after(p); }).catch(function (e) { toast(e.message, true); });
	});
}
// A task / event row (the selected day's list, the List layout): time column, title, ↻.
function calRow(i) {
	var r = el('button', 'bp-cal-item' + (i.done ? ' done' : '')); r.type = 'button';
	r.appendChild(el('span', 'bp-cal-time', i.kind === 'event' ? (i.start ? i.start + ' - ' + i.end : 'all day') : (i.done ? '☑' : '☐')));
	r.appendChild(el('span', 'bp-cal-itxt', i.title || '(untitled)'));
	if (i.repeat) r.appendChild(el('span', 'bp-cal-rep', '↻'));
	r.addEventListener('click', function () { showView('todo', i.id); });
	return r;
}
export function calJobLine(e, onOpen) { // a job's entry of one day
	var r = el('button', 'bp-cal-item bp-cal-jobline' + (e.status === 'failed' ? ' fail' : '')); r.type = 'button';
	r.appendChild(el('span', 'bp-cal-time', '⏱ ' + (e.n > 1 ? '' : e.at)));
	r.appendChild(el('span', 'bp-cal-itxt', e.n > 1 ? e.name + ' ×' + e.n + (e.many ? '+' : '') : e.name));
	if (e.status === 'failed') r.appendChild(el('span', 'bp-cal-rep', 'failed'));
	r.addEventListener('click', function () { onOpen(e); });
	return r;
}

export function renderCalendarView(box) {
	box.classList.add('bp-right--fill');
	setTopTitle(buildTopName(el('button', 'bp-top-name-txt', 'Calendar')));
	var sch = !!BOOT.schedule, ws = calWeekStart(), today = state.today.date;
	var opts = calLoadOpts(), v0 = state.view, scope = null;
	if (v0.project) {
		var pj = (state.projects || []).filter(function (p) { return (p.path || p.full_path) === v0.project; })[0];
		scope = { type: 'project', path: v0.project, name: pj ? (pj.name || pj.path) : v0.project };
	} else if (v0.todo) scope = { type: 'todo', id: +v0.todo, name: calTodoTitle(v0.todo) };
	if (v0.preset) { var pr = v0.preset, d0 = calDefaults(); d0.layout = pr.layout || opts.layout; ['from', 'to', 'notDone'].forEach(function (k) { if (pr[k] !== undefined) d0[k] = pr[k]; }); opts = d0; } // a preset is not saved until the member changes something
	var cv = { m: { y: +today.slice(0, 4), m: +today.slice(5, 7) - 1 }, sel: today, data: { days: {} }, jobsById: {}, limits: null, seq: 0, pop: null, level: 1, selHidden: false, note: '', M: null, re: null, bad: false };
	var cells = [], dead = false;

	// ---- head row
	var head = el('div', 'bp-head bp-cal-head');
	var nav = el('div', 'bp-cal-nav bp-ovf-keep'), prev = el('button', 'bp-navbtn', '‹'), todayB = el('button', 'bp-navbtn', 'today'), next = el('button', 'bp-navbtn', '›');
	prev.type = todayB.type = next.type = 'button'; prev.title = 'Previous month'; todayB.title = 'Back to today'; next.title = 'Next month';
	nav.appendChild(prev); nav.appendChild(todayB); nav.appendChild(next);
	var label = el('h2', 'bp-cal-month bp-ovf-keep', '');
	var find = el('input', 'bp-cal-find'); find.type = 'search'; find.placeholder = 'find…'; find.value = opts.find; find.setAttribute('autocomplete', 'off'); find.spellcheck = false;
	find.title = 'A regular expression (case ignored) matched against titles, job names and commands, and project paths. / focuses this box.';
	var filtB = el('button', 'bp-navbtn bp-cal-filt', 'Filter'); filtB.type = 'button'; filtB.title = 'Filter by date, project, task, kind';
	var seg = el('div', 'bp-cal-seg'), segM = el('button', 'bp-navbtn', 'Month'), segL = el('button', 'bp-navbtn', 'List');
	segM.type = segL.type = 'button'; seg.appendChild(segM); seg.appendChild(segL);
	var addB = el('button', 'bp-dayline-btn bp-dayline-act', 'Add task'), evB = el('button', 'bp-dayline-btn bp-dayline-act bp-cal-plus bp-ovf-keep', '+'); // the one place a new event starts; never in ⋯, it sits left of it (owner 2026-12-16)
	addB.type = evB.type = 'button'; addB.title = 'Add a task on the selected day (A)'; evB.title = 'New event on the selected day (E)'; evB.setAttribute('aria-label', 'New event');
	var chips = el('span', 'bp-cal-chips');
	[nav, label, find, filtB, seg, addB, chips, evB].forEach(function (n) { head.appendChild(n); });
	var ovf = bpOverflow(head);
	box.appendChild(head);

	// ---- body: month grid | list, then the lists under it
	var body = el('div', 'bp-cal-body'), grid = el('div', 'bp-cal'), listEl = el('div', 'bp-cal-list-pane'), under = el('div', 'bp-cal-under');
	body.appendChild(grid); body.appendChild(listEl); body.appendChild(under); box.appendChild(body);

	// ---- filters in force
	function eff() {
		var f = { re: cv.re, from: opts.from, to: opts.to, proj: null, todo: null, kinds: opts.kinds, notDone: opts.notDone, sch: sch };
		if (scope) { if (scope.type === 'project') f.proj = { set: [scope.path], mode: 'only' }; else f.todo = { ids: [scope.id], mode: 'only' }; }
		else {
			if (opts.projects.length) f.proj = { set: opts.projects, mode: opts.projMode };
			if (opts.todos.length) f.todo = { ids: opts.todos.map(function (t) { return t.id; }), mode: opts.todoMode };
		}
		return f;
	}
	function compile() {
		cv.re = null; cv.bad = false;
		if (opts.find) { try { cv.re = new RegExp(opts.find, 'i'); } catch (e) { cv.bad = true; } }
		find.classList.toggle('bad', cv.bad);
		cv.M = calMatcher(eff());
	}
	function kindsOff() { return ['task', 'event', 'job', 'day'].filter(function (k) { return opts.kinds[k] === false && (k !== 'job' || sch); }); }
	function fcount() {
		return (scope ? 1 : (opts.projects.length ? 1 : 0) + (opts.todos.length ? 1 : 0)) + (opts.from || opts.to ? 1 : 0) + (opts.find ? 1 : 0) + (kindsOff().length ? 1 : 0) + (opts.notDone ? 1 : 0);
	}
	function save() { try { localStorage.setItem(CAL_OPTS_KEY, JSON.stringify(opts)); } catch (e) {} }
	function changed(reload) { save(); compile(); paintHead(); if (reload) load(); else paint(); }
	function names(paths) {
		return paths.map(function (p) { if (p === '') return 'no project'; var q = (state.projects || []).filter(function (x) { return (x.path || x.full_path) === p; })[0]; return q ? (q.name || q.path) : p; });
	}
	function chip(text, onX, onOpen) {
		var c = el('span', 'bp-cal-chip'), t = el('button', 'bp-cal-chip-t', text), x = el('button', 'bp-cal-chip-x', '✕');
		t.type = x.type = 'button'; x.title = 'Remove this filter'; x.setAttribute('aria-label', 'Remove this filter'); t.title = text;
		t.addEventListener('click', onOpen || function () { openFilter(filtB); }); x.addEventListener('click', onX);
		c.appendChild(t); c.appendChild(x); return c;
	}
	function paintHead() {
		var n = fcount();
		filtB.textContent = n ? 'Filter (' + n + ')' : 'Filter'; filtB.classList.toggle('on', n > 0);
		segM.classList.toggle('on', opts.layout === 'month'); segL.classList.toggle('on', opts.layout === 'list');
		prev.disabled = next.disabled = opts.layout !== 'month'; todayB.disabled = opts.layout !== 'month';
		var lr = listRange();
		label.textContent = opts.layout === 'month' ? new Date(cv.m.y, cv.m.m, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' }) : calDayLabel(lr.from) + ' – ' + calDayLabel(lr.to);
		chips.innerHTML = '';
		if (scope) {
			chips.appendChild(chip(scope.name, function () { scope = null; v0.project = v0.todo = null; cv.data = { days: {} }; compile(); paintHead(); load(); }));
		} else {
			if (opts.projects.length) chips.appendChild(chip((opts.projMode === 'hide' ? 'hide ' : '') + (opts.projects.length > 1 ? opts.projects.length + ' projects' : names(opts.projects)[0]), function () { opts.projects = []; changed(); }));
			if (opts.todos.length) chips.appendChild(chip((opts.todoMode === 'hide' ? 'hide ' : '') + (opts.todos.length > 1 ? opts.todos.length + ' tasks' : opts.todos[0].title), function () { opts.todos = []; changed(); }));
		}
		if (opts.from || opts.to) chips.appendChild(chip((opts.from ? calDayLabel(opts.from) : '…') + ' – ' + (opts.to ? calDayLabel(opts.to) : '…'), function () { opts.from = opts.to = ''; changed(true); }));
		if (kindsOff().length) chips.appendChild(chip(['task', 'event', 'job', 'day'].filter(function (k) { return opts.kinds[k] !== false && (k !== 'job' || sch); }).map(function (k) { return { task: 'tasks', event: 'events', job: 'jobs', day: 'days' }[k]; }).join(', ') || 'nothing', function () { opts.kinds = calDefaults().kinds; changed(); }));
		if (opts.notDone) chips.appendChild(chip('not done', function () { opts.notDone = false; changed(); }));
		// Typing in find while it sits in the ⋯ menu: the changes above make the overflow fit again, and a fit moves the field out and back in, which
		// drops the caret after the first letter (the next letters then ran as the calendar's keys). Fit now, and give the field its focus back.
		if (document.activeElement === find) { ovf.fit(); if (document.activeElement !== find) find.focus(); }
	}

	// ---- the data
	function listRange() { // the List layout's days: default today .. +60; a Date filter sets it; the server takes at most 400 days
		var f = opts.from, t = opts.to, note = '';
		if (!f && !t) { f = today; t = shiftDate(today, 60); }
		else if (f && !t) t = shiftDate(f, 60);
		else if (!f && t) f = t < today ? shiftDate(t, -399) : today;
		if (t < f) { t = f; note = 'The end day is before the start day: showing the start day only.'; }
		if (calDaysBetween(f, t) > 399) { t = shiftDate(f, 399); note = 'At most 400 days are shown: ' + calDayLabel(f) + ' to ' + calDayLabel(t) + '.'; }
		return { from: f, to: t, note: note };
	}
	function gridFirst() {
		var first = new Date(cv.m.y, cv.m.m, 1), back = (first.getDay() - ws + 7) % 7;
		return shiftDate(calYmd(cv.m.y, cv.m.m, 1), -back);
	}
	function load() {
		var r, my = ++cv.seq;
		if (opts.layout === 'month') { var g = gridFirst(); r = { from: g, to: shiftDate(g, 41), note: '' }; } else r = listRange();
		cv.note = r.note;
		var qs = 'calendar?from=' + r.from + '&to=' + r.to + (scope && scope.type === 'project' ? '&project=' + encodeURIComponent(scope.path) : scope && scope.type === 'todo' ? '&todo=' + scope.id : '');
		var lim = sch && !cv.limits ? api('GET', BP + 'schedule').then(function (s) { return (s && s.limits) || null; }, function () { return null; }) : Promise.resolve(cv.limits);
		return Promise.all([api('GET', BP + qs), lim]).then(function (rr) {
			if (dead || my !== cv.seq || !box.isConnected) return;
			cv.data = rr[0] || { days: {} }; if (!cv.data.days) cv.data.days = {}; cv.limits = rr[1];
			cv.jobsById = {}; (cv.data.jobs || []).forEach(function (j) { cv.jobsById[j.id] = j; });
			paint();
		}).catch(function (e) { if (!dead && my === cv.seq) toast(e.message, true); });
	}
	function after() { return load().then(function () { refreshCals(true); }); }
	calSync = function () { if (!dead) load(); };

	// ---- one day as the page shows it (filters applied)
	function dayView(d) {
		var dd = cv.data.days[d], out = { items: [], jobs: [], written: false };
		if (!dd || !cv.M.date(d)) return out;
		out.items = calSortItems((dd.items || []).filter(cv.M.item));
		out.jobs = (dd.jobs || []).filter(function (e) { return cv.M.job(cv.jobsById[e.id] || { name: e.name, kind: 'command', command: '', project: '', todo: null }); });
		out.written = cv.M.day(dd);
		return out;
	}

	// ---- the Month layout
	function buildGrid() {
		grid.innerHTML = ''; cells = [];
		for (var i = 0; i < 7; i++) grid.appendChild(el('div', 'bp-cal-wd', new Date(2023, 0, 1 + (ws + i) % 7).toLocaleDateString(undefined, { weekday: 'short' })));
		var first = gridFirst(), mk = calYmd(cv.m.y, cv.m.m, 1).slice(0, 7);
		for (var k = 0; k < 42; k++) (function (k) {
			var d = shiftDate(first, k), c = el('div', 'bp-cal-cell'), top = el('div', 'bp-cal-top'), num = el('button', 'bp-cal-num', String(+d.slice(8)));
			num.type = 'button'; num.tabIndex = -1; num.title = calDayLabel(d) + ': click to select, double-click to open the journal day';
			var mark = el('span', 'bp-cal-wr'); mark.title = 'A journal page exists for this day'; mark.hidden = true;
			var lines = el('div', 'bp-cal-lines');
			var jb = el('span', 'bp-cal-jobbtn', '⏱'); jb.hidden = true; // a mark only: the day's jobs are listed under the calendar
			top.appendChild(num); top.appendChild(mark); c.appendChild(top); c.appendChild(lines); c.appendChild(jb);
			c.dataset.d = d; if (d.slice(0, 7) !== mk) c.classList.add('out'); if (d === today) c.classList.add('today'); if (d === cv.sel) c.classList.add('sel');
			// ANY click in a cell only selects its day (owner 2026-12-16): nothing opens or pops up; the day's tasks, events and jobs are
			// listed under the calendar and open from there. A double click opens the journal day.
			c.addEventListener('click', function () { select(d); });
			c.addEventListener('dblclick', function () { calOpenDay(d); });
			grid.appendChild(c); cells.push({ d: d, el: c, mark: mark, lines: lines, jb: jb, col: k % 7 });
		})(k);
	}
	function lineBtn(cls, text, tip, fn) {
		var b = el('button', 'bp-cal-ln ' + cls, text); b.type = 'button'; b.tabIndex = -1; b.title = tip || text;
		if (fn) b.addEventListener('click', fn); // the click also reaches the cell, which selects the day
		return b;
	}
	function specsOf(c, v) { // the cell's lines at level 1, in order: all-day events, timed events, tasks, jobs
		var out = [];
		v.items.forEach(function (i) {
			var open = function () { showView('todo', i.id); };
			if (i.kind === 'event') {
				var cl = c.col > 0 && ((cv.data.days[shiftDate(c.d, -1)] || {}).items || []).some(function (p) { return p.id === i.id; }), cr = c.col < 6 && !!i.end_date && c.d < i.end_date;
				var txt = (i.start ? i.start + ' ' : '') + (i.title || '(untitled)') + (i.repeat ? ' ↻' : '');
				out.push({ cls: 'ev' + (i.start ? '' : ' ad') + (cl ? ' cl' : '') + (cr ? ' cr' : ''), text: txt, fn: open });
			} else out.push({ cls: 'tk' + (i.done ? ' done' : ''), text: (i.done ? '☑ ' : '☐ ') + (i.title || '(untitled)'), fn: open });
		});
					return out;
	}
	function countsText(v) {
		var tasks = v.items.filter(function (i) { return i.kind !== 'event'; }).length, evs = v.items.length - tasks, p = [];
		if (tasks) p.push(calPlural(tasks, 'task')); if (evs) p.push(calPlural(evs, 'event')); 
		return p.join(', ');
	}
	function paintCell(c, v, level, nLines) {
		c.mark.hidden = !v.written; c.lines.innerHTML = '';
			var nj = v.jobs.length, bad = v.jobs.some(function (e) { return e.status === 'failed'; });
			c.jb.hidden = !nj; c.jb.classList.toggle('fail', bad); c.lines.classList.toggle('jb', nj > 0); if (nj) nLines = Math.max(nLines - 1, 0);
			c.jb.title = calPlural(nj, 'scheduled job') + (bad ? ' (a run failed)' : ''); c.jb.setAttribute('aria-label', calPlural(nj, 'scheduled job'));
		if (level === 1) {
			var sp = specsOf(c, v), shown = sp.length > nLines ? Math.max(nLines - 1, 0) : sp.length;
			sp.slice(0, shown).forEach(function (s) { c.lines.appendChild(lineBtn(s.cls, s.text, '', null)); });
			if (sp.length > shown) { c.lines.appendChild(lineBtn('more', '+' + (sp.length - shown), (sp.length - shown) + ' more: select the day to list them', function () { under.scrollIntoView({ block: 'nearest' }); })); if (c.d === cv.sel) cv.selHidden = true; }
		} else if (level === 2) {
			var t = countsText(v); if (t) c.lines.appendChild(el('div', 'bp-cal-sum', t));
		} else {
			var dots = el('div', 'bp-cal-dots'), has = {};
			v.items.forEach(function (i) { has[i.kind === 'event' ? 'event' : 'task'] = 1; });
							['task', 'event'].forEach(function (k) { if (has[k]) dots.appendChild(el('i', 'd-' + k)); });
			if (dots.firstChild) c.lines.appendChild(dots);
		}
	}
	function measure() { // how many lines fit a cell, and whether a typical timed line fits its width
		var c = cells[0]; if (!c) return { n: 0, wide: false };
		var p = el('div', 'bp-cal-ln probe', '15:00 Abcdef'); p.style.display = 'inline-block'; p.style.width = 'auto'; p.style.maxWidth = 'none'; p.style.visibility = 'hidden'; p.style.alignSelf = 'flex-start'; p.style.flex = 'none';
		c.lines.appendChild(p); var lh = p.offsetHeight || 16, w = p.offsetWidth; c.lines.removeChild(p);
		return { n: Math.floor(c.lines.clientHeight / lh), wide: w <= c.lines.clientWidth };
	}
	function paintMonth() {
		if (!cells.length) buildGrid();
		var bh = body.clientHeight; if (!bh) return;
		var full = Math.max(340, Math.floor(bh * 0.85)); grid.style.height = full + 'px'; // 15% of the pane stays free under the grid: the day's list shows, so it is clear there is more to scroll to (owner 2026-12-16)
		var m = measure(), level = m.n >= 2 && m.wide ? 1 : 2;
		if (level > 1) { grid.style.height = Math.max(300, Math.floor(bh * 0.5)) + 'px'; m = measure(); }
		var views = cells.map(function (c) { return dayView(c.d); });
		cv.selHidden = false;
		cells.forEach(function (c, i) { paintCell(c, views[i], level, m.n); });
		if (level === 2 && cells.some(function (c) { var s = c.lines.firstChild; return s && s.scrollWidth > s.clientWidth + 1; })) {
			level = 3; cells.forEach(function (c, i) { paintCell(c, views[i], 3, m.n); });
		}
		cv.level = level;
		paintUnder();
	}
	function select(d) {
		cv.sel = d;
		cells.forEach(function (c) { c.el.classList.toggle('sel', c.d === d); });
		if (opts.layout === 'month') paintMonth(); // the under list and the "+N" need of the new day
	}
	function gotoMonth(y, mo) {
		var dt = new Date(y, mo, 1); cv.m = { y: dt.getFullYear(), m: dt.getMonth() };
		var tm = today.slice(0, 7) === calYmd(cv.m.y, cv.m.m, 1).slice(0, 7);
		cv.sel = tm ? today : calYmd(cv.m.y, cv.m.m, 1);
		cells = []; paintHead(); paintMonthSkeleton(); load();
	}
	function paintMonthSkeleton() { buildGrid(); paint(); }
	function moveSel(delta) {
		var nd = shiftDate(cv.sel, delta), mk = calYmd(cv.m.y, cv.m.m, 1).slice(0, 7);
		if (nd.slice(0, 7) !== mk) { cv.m = { y: +nd.slice(0, 4), m: +nd.slice(5, 7) - 1 }; cv.sel = nd; cells = []; paintHead(); paintMonthSkeleton(); load(); } else select(nd);
	}

	// ---- under the grid: the selected day (when its cell cannot show it) and the jobs
	function secHead(text, extra) { var h = el('div', 'bp-cal-sec-h'); h.appendChild(extra || el('span', null, text)); return h; }
	function dayHeading(d, v) {
		var b = el('button', 'bp-cal-dayh', calDayLabel(d) + (d === today ? ' · today' : '')); b.type = 'button'; b.title = 'Open the journal day';
		b.addEventListener('click', function () { calOpenDay(d); });
		var h = el('div', 'bp-cal-sec-h'); h.appendChild(b); if (v.written) { var w = el('span', 'bp-cal-wr'); w.title = 'A journal page exists for this day'; h.appendChild(w); }
		return h;
	}
	function dayRows(d, v, sec, addToday) {
		v.items.forEach(function (i) {
			if (addToday && i.kind === 'task' && !i.done && d < today) {
				var row = el('div', 'bp-cal-urow'), b = el('button', 'bp-cal-mini', 'Add to today'); b.type = 'button';
				b.addEventListener('click', function () {
					b.disabled = true;
					api('POST', BP + 'todo/' + i.id + '/task', {}).then(function () { return after(); }).catch(function (e) { b.disabled = false; toast(e.message, true); });
				});
				var r = calRow(i); r.style.flex = '1 1 auto'; row.appendChild(r); row.appendChild(b); sec.appendChild(row);
			} else sec.appendChild(calRow(i));
		});
		if (v.jobs.length) {
			var jr = el('button', 'bp-cal-item bp-cal-jobsum' + (v.jobs.some(function (e) { return e.status === 'failed'; }) ? ' fail' : '')); jr.type = 'button';
			jr.appendChild(el('span', 'bp-cal-time', '⏱')); jr.appendChild(el('span', 'bp-cal-itxt', calPlural(v.jobs.length, 'scheduled job')));
			jr.addEventListener('click', function () { showDayJobs(d); });
			sec.appendChild(jr);
		}
	}
	// The modal of one day's scheduled jobs (the cell's ⏱ and the day's ⏱ row): a row per job, a row opens that job's editor.
	function showDayJobs(d) {
		var v = dayView(d), m = calModal(calDayLabel(d) + ' · scheduled jobs', 'bp-cal-list'), list = el('div', 'bp-modal-list');
		if (!v.jobs.length) list.appendChild(el('div', 'bp-modal-empty', 'No scheduled jobs on this day.'));
		v.jobs.forEach(function (e) {
			var j = cv.jobsById[e.id], r = el('button', 'bp-cal-item bp-cal-jobline' + (e.status === 'failed' ? ' fail' : '')); r.type = 'button';
			r.appendChild(el('span', 'bp-cal-time', '⏱ ' + e.at));
			r.appendChild(el('span', 'bp-cal-itxt', e.name + (e.n > 1 ? ' ×' + e.n + (e.many ? '+' : '') : '')));
			var where = j ? (j.target === 'todo' ? (j.title || 'a task') : (j.project_title || j.project || '')) : '';
			if (where) r.appendChild(el('span', 'bp-cal-jwhere', where));
			if (e.status) r.appendChild(el('span', 'bp-cal-rep', e.status));
			r.addEventListener('click', function () { if (j) { m.close(); showJobEditor(j, after); } });
			list.appendChild(r);
		});
		m.modal.appendChild(list);
	}
	function limitsText(l) {
		if (!l) return '';
		var p = [];
		if (l.jobs > 0) p.push(calPlural(l.jobs, 'job'));
		if (l.min_interval > 0) p.push('at most every ' + l.min_interval + ' minutes');
		if (l.timeout > 0) p.push(l.timeout + ' minutes per run');
		return p.length ? 'Your plan: ' + p.join(', ') + '.' : '';
	}
	function jobsSection(host) {
		if (!sch || opts.kinds.job === false) return;
		var sec = el('div', 'bp-cal-sec bp-cal-jobs'); sec.appendChild(secHead('Scheduled jobs'));
		var all = cv.data.jobs || [], jobs = all.filter(cv.M.job);
		if (!jobs.length) sec.appendChild(el('div', 'bp-modal-empty', all.length ? 'No scheduled job matches the filters.' : 'No scheduled jobs yet.'));
		jobs.forEach(function (j) {
			var row = el('div', 'bp-cal-jobrow' + (j.enabled ? '' : ' off')), top = el('div', 'bp-cal-jobtop'), nm = el('button', 'bp-cal-jname', j.name); nm.type = 'button'; nm.title = 'Open the job: change its schedule, switch it off, run it now or remove it';
			nm.addEventListener('click', function () { showJobEditor(j, after); });
			top.appendChild(nm);
			var where = j.target === 'todo' ? (j.title || 'a task') : (j.project_title || j.project || '');
			if (where) top.appendChild(el('span', 'bp-cal-jwhere', where));
			if (!j.enabled) top.appendChild(el('span', 'bp-cal-joff', 'off'));
			row.appendChild(top);
			row.appendChild(el('div', 'bp-cal-jsub', (j.words || j.cron) + (j.enabled ? ' · next ' + jobWhen(j.next_at) : ' · off') + ' · last: ' + jobLast(j)));
			sec.appendChild(row);
		});
		var lt = limitsText(cv.limits); if (lt) sec.appendChild(el('div', 'bp-sched-note bp-cal-limits', lt));
		var add = el('div', 'bp-sched-add');
		add.appendChild(el('div', 'bp-sched-h', 'Add one'));
		if (scope && scope.type === 'todo') {
			add.appendChild(el('div', null, 'Ask in this task’s chat, for example:'));
			add.appendChild(el('div', 'bp-sched-code', 'check this every Monday at 9 and add a note'));
		} else {
			add.appendChild(el('div', null, 'Open a session in a project and ask, for example:'));
			add.appendChild(el('div', 'bp-sched-code', 'run the report script every weekday at 7am'));
			add.appendChild(el('div', 'bp-sched-note', 'Or type it yourself: mam-schedule add nightly "0 3 * * *" -- ./backup.sh'));
			add.appendChild(el('div', 'bp-sched-note', 'To have Claude do the work: mam-schedule add digest "0 7 * * 1" --prompt "summarize last week"'));
			if (!scope) add.appendChild(el('div', 'bp-sched-note', 'For a task, ask in that task’s chat.'));
		}
		sec.appendChild(add); host.appendChild(sec);
	}
	function paintUnder() {
		under.innerHTML = '';
		if (opts.layout !== 'month') return;
		{ // always drawn (owner 2026-12-16: a cell only selects, so this list is how a day's todos and jobs open at every fit level)
			var v = dayView(cv.sel), sec = el('div', 'bp-cal-sec bp-cal-selday'); sec.appendChild(dayHeading(cv.sel, v));
			if (!v.items.length && !v.jobs.length) sec.appendChild(el('div', 'bp-modal-empty', 'Nothing on this day.')); else dayRows(cv.sel, v, sec, true);
			under.appendChild(sec);
		}
		jobsSection(under);
	}

	// ---- the List layout
	function paintList() {
		listEl.innerHTML = ''; under.innerHTML = '';
		if (cv.note) listEl.appendChild(el('div', 'bp-sched-note bp-cal-note', cv.note));
		var days = Object.keys(cv.data.days).sort(), n = 0;
		days.forEach(function (d) {
			var v = dayView(d); if (!v.items.length && !v.jobs.length) return;
			n++; var sec = el('div', 'bp-cal-sec'); sec.appendChild(dayHeading(d, v)); dayRows(d, v, sec, true); listEl.appendChild(sec);
		});
		if (!n) listEl.appendChild(el('div', 'bp-modal-empty', fcount() ? 'Nothing matches the filters in this range.' : 'Nothing in this range.'));
		jobsSection(listEl);
	}
	function paint() {
		grid.hidden = opts.layout !== 'month'; listEl.hidden = opts.layout !== 'list'; under.hidden = opts.layout !== 'month';
		if (opts.layout === 'month') { listEl.innerHTML = ''; paintMonth(); } else { grid.style.height = ''; paintList(); }
	}

	// ---- the Filter popup: ONE, position:fixed on <body>; Esc and a click outside close it; a refresh never rebuilds it
	function closePop() {
		if (!cv.pop) return;
		document.removeEventListener('mousedown', cv.popDown, true); document.removeEventListener('keydown', cv.popKey, true);
		cv.pop.remove(); cv.pop = null; filtB.classList.remove('open');
	}
	function openFilter(anchor) {
		if (cv.pop) { closePop(); return; }
		var pop = el('div', 'bp-cal-pop'); cv.pop = pop; pop.setAttribute('role', 'dialog'); pop.setAttribute('aria-label', 'Filter');
		function sec(title) { var s = el('div', 'bp-cal-psec'); s.appendChild(el('div', 'bp-cal-ptitle', title)); pop.appendChild(s); return s; }
		function chk(parent, text, checked, onChange) {
			var l = el('label', 'bp-cal-chk'), c = el('input'); c.type = 'checkbox'; c.checked = checked; c.addEventListener('change', function () { onChange(c.checked); });
			l.appendChild(c); l.appendChild(el('span', null, text)); parent.appendChild(l); return c;
		}
		function modeToggle(parent, get, set) {
			var w = el('div', 'bp-cal-seg bp-cal-mode'), a = el('button', 'bp-navbtn', 'Show only checked'), b = el('button', 'bp-navbtn', 'Hide checked');
			a.type = b.type = 'button';
			function p() { a.classList.toggle('on', get() === 'only'); b.classList.toggle('on', get() === 'hide'); }
			a.addEventListener('click', function () { set('only'); p(); }); b.addEventListener('click', function () { set('hide'); p(); });
			w.appendChild(a); w.appendChild(b); parent.appendChild(w); p();
		}
		var topRow = el('div', 'bp-cal-phead'); topRow.appendChild(el('span', 'bp-cal-ptitle', 'Filter'));
		var clear = el('button', 'bp-navbtn', 'Clear'); clear.type = 'button'; clear.title = 'Remove every filter';
		var xb = el('button', 'bp-modal-x', '✕'); xb.type = 'button'; xb.title = 'Close';
		topRow.appendChild(clear); topRow.appendChild(xb); pop.appendChild(topRow);
		if (scope) pop.appendChild(el('div', 'bp-sched-note', 'Opened for ' + scope.name + ': that chip stands in for the project and task filters below, which are kept.'));
		// date
		var sD = sec('Date'), dr = el('div', 'bp-cal-drow'), fi = el('input', 'bp-cal-in'), ti = el('input', 'bp-cal-in');
		fi.type = ti.type = 'date'; fi.value = opts.from; ti.value = opts.to; fi.title = 'From'; ti.title = 'To';
		dr.appendChild(fi); dr.appendChild(el('span', 'bp-cal-to', '–')); dr.appendChild(ti); sD.appendChild(dr);
		function dateChange() { opts.from = fi.value; opts.to = ti.value; if (opts.from || opts.to) opts.layout = 'list'; changed(true); }
		fi.addEventListener('change', dateChange); ti.addEventListener('change', dateChange);
		// projects
		var sP = sec('Projects');
		modeToggle(sP, function () { return opts.projMode; }, function (m) { opts.projMode = m; changed(); });
		var pl = el('div', 'bp-cal-checks'); sP.appendChild(pl);
		var plist = (state.projects || []).slice().sort(function (a, b) { return String(a.name || a.path).toLowerCase() < String(b.name || b.path).toLowerCase() ? -1 : 1; });
		function togProj(path, on) { var i = opts.projects.indexOf(path); if (on && i < 0) opts.projects.push(path); if (!on && i >= 0) opts.projects.splice(i, 1); changed(); }
		plist.forEach(function (p) { var path = p.path || p.full_path; chk(pl, p.name || path, opts.projects.indexOf(path) >= 0, function (on) { togProj(path, on); }); });
		chk(pl, 'No project', opts.projects.indexOf('') >= 0, function (on) { togProj('', on); });
		// todos
		var sT = sec('Tasks');
		modeToggle(sT, function () { return opts.todoMode; }, function (m) { opts.todoMode = m; changed(); });
		var ti2 = el('input', 'bp-cal-in'); ti2.type = 'text'; ti2.placeholder = 'Find a task…'; ti2.setAttribute('autocomplete', 'off'); sT.appendChild(ti2);
		var res = el('div', 'bp-cal-res'), tchips = el('div', 'bp-cal-tchips'); sT.appendChild(res); sT.appendChild(tchips);
		function paintTodoChips() {
			tchips.innerHTML = '';
			opts.todos.forEach(function (t) {
				var c = el('span', 'bp-cal-chip'), tx = el('span', 'bp-cal-chip-t', t.title || ('task ' + t.id)), x = el('button', 'bp-cal-chip-x', '✕'); x.type = 'button'; x.title = 'Remove';
				x.addEventListener('click', function () { opts.todos = opts.todos.filter(function (o) { return o.id !== t.id; }); paintTodoChips(); changed(); });
				c.appendChild(tx); c.appendChild(x); tchips.appendChild(c);
			});
		}
		function addTodo(r) { if (!opts.todos.some(function (o) { return o.id === +r.id; })) opts.todos.push({ id: +r.id, title: r.title }); ti2.value = ''; res.innerHTML = ''; paintTodoChips(); changed(); }
		var hitSeq = 0;
		function showRes(list) {
			res.innerHTML = '';
			list.slice(0, 8).forEach(function (r) { var b = el('button', 'bp-cal-resrow', r.title || ('task ' + r.id)); b.type = 'button'; b.addEventListener('click', function () { addTodo(r); }); res.appendChild(b); });
		}
		var more = debounce(function (q, my) {
			contentSearch(q).then(function (hits) {
				if (my !== hitSeq || !cv.pop) return;
				var have = {};
				var cur = ti2._shown || []; cur.forEach(function (r) { have[r.id] = 1; });
				var add = hits.filter(function (h) { return h.type === 'todo' && !have[h.id]; });
				ti2._shown = cur.concat(add); showRes(ti2._shown);
			});
		}, 250);
		ti2.addEventListener('input', function () {
			var q = ti2.value.trim().toLowerCase(), my = ++hitSeq;
			if (!q) { ti2._shown = []; res.innerHTML = ''; return; }
			ti2._shown = bpSwitcherItems().filter(function (r) { return r.type === 'todo' && (r.title || '').toLowerCase().indexOf(q) >= 0; });
			showRes(ti2._shown); if (q.length >= 2) more(q, my);
		});
		paintTodoChips();
		// kinds
		var sK = sec('Kinds'), kl = el('div', 'bp-cal-checks');
		[['task', 'Tasks'], ['event', 'Events'], ['job', 'Scheduled jobs'], ['day', 'Journal days']].forEach(function (k) {
			if (k[0] === 'job' && !sch) return;
			chk(kl, k[1], opts.kinds[k[0]] !== false, function (on) { opts.kinds[k[0]] = on; changed(); });
		});
		sK.appendChild(kl);
		var sN = sec('Not done'); chk(sN, 'Only tasks that are not done', opts.notDone, function (on) { opts.notDone = on; changed(); });
		clear.addEventListener('click', function () {
			var l = opts.layout; opts = calDefaults(); opts.layout = l; scope = null; v0.project = v0.todo = null; find.value = '';
			save(); compile(); paintHead(); cv.data = { days: {} }; load(); closePop(); openFilter(anchor);
		});
		xb.addEventListener('click', closePop);
		document.body.appendChild(pop);
		var r = anchor.getBoundingClientRect(), vw = document.documentElement.clientWidth, vh = window.innerHeight, w = pop.offsetWidth;
		pop.style.left = Math.max(8, Math.min(r.left, vw - w - 8)) + 'px';
		var top = r.bottom + 6; if (top + 200 > vh) top = Math.max(8, vh - 8 - Math.min(pop.offsetHeight, vh * 0.8)); pop.style.top = top + 'px';
		cv.popDown = function (e) { if (!pop.contains(e.target) && !filtB.contains(e.target) && !e.target.closest('.bp-modal-ov')) closePop(); };
		cv.popKey = function (e) { if (e.key === 'Escape' && !document.querySelector('.bp-modal-ov')) { e.preventDefault(); e.stopPropagation(); closePop(); filtB.focus(); } };
		document.addEventListener('mousedown', cv.popDown, true); document.addEventListener('keydown', cv.popKey, true);
		filtB.classList.add('open');
	}

	// ---- wiring
	prev.addEventListener('click', function () { gotoMonth(cv.m.y, cv.m.m - 1); });
	next.addEventListener('click', function () { gotoMonth(cv.m.y, cv.m.m + 1); });
	todayB.addEventListener('click', function () { gotoMonth(+today.slice(0, 4), +today.slice(5, 7) - 1); cv.sel = today; select(today); });
	var findT = debounce(function () { changed(); }, 120);
	find.addEventListener('input', function () { opts.find = find.value.trim(); findT(); });
	find.addEventListener('keydown', function (e) { if (e.key === 'Escape') { find.blur(); } });
	filtB.addEventListener('click', function () { openFilter(filtB); });
	function setLayout(l) { if (opts.layout === l) return; opts.layout = l; save(); cells = []; paintHead(); load(); }
	segM.addEventListener('click', function () { setLayout('month'); }); segL.addEventListener('click', function () { setLayout('list'); });
	addB.addEventListener('click', function () { calAddTask(cv.sel, after); });
	evB.addEventListener('click', function () { showWhenForm({ withTitle: true, date: cv.sel, onDone: function (p) { calAfterAdd(p); after(); } }); });
	calKeys = function (e, id) { // id: a SHORTCUTS action (true when it acted); else the fixed grid keys of keydown e
		if (document.querySelector('.bp-modal-ov') || cv.pop) return false;
		var month = opts.layout === 'month';
		if (id) {
			if (id === 'cal_today') todayB.click();
			else if (id === 'cal_next') { if (!month) return false; moveSel(1); }
			else if (id === 'cal_prev') { if (!month) return false; moveSel(-1); }
			else if (id === 'cal_add_task') addB.click();
			else if (id === 'cal_add_event') evB.click();
			else if (id === 'cal_find') {
				// find sits in the ⋯ menu: open it, and fit NOW. Opening changes the menu, which the overflow's observer answers with a re-fit that puts
				// every moved item back and moves it again; that took the focus from the field right after it was given (the caret never landed).
				if (!find.offsetParent) { var ob = head.querySelector('.bp-ovf-btn'); if (ob) { ob.click(); ovf.fit(); } }
				find.focus(); find.select();
			} else return false;
			return true;
		}
		if (e.ctrlKey || e.metaKey || e.altKey) return false;
		var k = e.key, tag = (e.target.tagName || '').toLowerCase();
		if (k === 'ArrowRight') { if (!month) return false; moveSel(1); }
		else if (k === 'ArrowLeft') { if (!month) return false; moveSel(-1); }
		else if (k === 'ArrowDown') { if (!month) return false; moveSel(7); }
		else if (k === 'ArrowUp') { if (!month) return false; moveSel(-7); }
		else if (k === 'Enter') { if (tag === 'button' || tag === 'a' || tag === 'select') return false; calOpenDay(cv.sel); }
		else return false;
		return true;
	};
	var raf = 0, ro = window.ResizeObserver ? new ResizeObserver(function () { if (raf) return; raf = requestAnimationFrame(function () { raf = 0; if (!dead && opts.layout === 'month' && cells.length) paintMonth(); }); }) : null;
	if (ro) ro.observe(body);
	set_calCleanup(function () { dead = true; closePop(); if (ro) ro.disconnect(); if (raf) cancelAnimationFrame(raf); calSync = null; calKeys = null; });

	compile(); paintHead();
	if (opts.layout === 'month') buildGrid();
	var go = function () { paint(); load(); };
	if (scope && scope.type === 'todo') { // a todo that has a day: open on that day's month
		api('GET', BP + 'todo/' + scope.id + '/well').then(function (w) {
			var t = w && w.todo, wh = t && t.when, d = wh && (wh.date || wh.next);
			if (t && typeof t.title === 'string' && scope.name.indexOf('task ') === 0) { scope.name = t.title; }
			if (d && /^\d{4}-\d{2}-\d{2}$/.test(d)) { cv.m = { y: +d.slice(0, 4), m: +d.slice(5, 7) - 1 }; cv.sel = d; cells = []; if (opts.layout === 'month') buildGrid(); }
			paintHead(); go();
		}, function () { go(); });
	} else go();
}
// ---- the calendar buttons (docs/design/calendar.md) and scheduled jobs (docs/design/schedule.md): ONE icon builder, ONE job editor ----
// The calendar-page icon showing TODAY's date (its month + day repaint when the tab is looked at again): the RECENT head, the project terminal's
// bottom bar and the todo chat's bottom bar all use this. cls = the host's button class ('bp-fold-act' | 'term-key').
function paintCals() {
	var n = new Date(), m = n.toLocaleDateString(undefined, { month: 'short' }), d = String(n.getDate());
	Array.prototype.forEach.call(document.querySelectorAll('.bp-fold-cal'), function (b) { b.firstChild.textContent = m; b.lastChild.textContent = d; });
}
var calTimer = null;
// A calendar button with nothing behind it is MUTED (owner 2026-11-23), never disabled: it still opens the Calendar. key = '' (RECENT: everything
// of the member), 'p' + project path, 't' + todo id: the keys of GET calendar/counts (a missing key = 0). calCounts = null: not known yet, not muted.
export var calCounts = null, calAt = 0, calBusy = false, calWait = null;
function muteCals() {
	if (!calCounts) return;
	Array.prototype.forEach.call(document.querySelectorAll('.bp-fold-cal'), function (b) { b.classList.toggle('is-empty', !calCounts[b.dataset.sched || '']); });
}
export function refreshCals(force) { // at most one request per 20 s unless forced (the calendar changed, a chat turn ended)
	if (calBusy || document.hidden || (!force && Date.now() - calAt < 20000)) return;
	calBusy = true; calAt = Date.now();
	var hung = setTimeout(function () { calBusy = false; }, 15000); // api() has no timeout: a hung request must not stop later refreshes
	var done = function () { clearTimeout(hung); calBusy = false; };
	api('GET', BP + 'calendar/counts').then(function (r) { done(); var was = JSON.stringify(calCounts && calCounts.ev); calCounts = r && typeof r === 'object' ? r : null; calAt = Date.now(); muteCals(); if (JSON.stringify(calCounts && calCounts.ev) !== was) renderRecents(); }, done);
}
export function buildCalButton(cls, title, onClick, key) {
	var b = el('button', cls + ' bp-fold-cal'); b.type = 'button'; b.title = title; b.setAttribute('aria-label', title);
	b.dataset.sched = key || '';
	if (calCounts && !calCounts[b.dataset.sched]) b.classList.add('is-empty');
	clearTimeout(calWait); calWait = setTimeout(refreshCals, 50); // several buttons built in one render: one request
	b.appendChild(el('span', 'm')); b.appendChild(el('span', 'd'));
	b.addEventListener('click', onClick);
	setTimeout(paintCals, 0); // this button is not in the page yet: paint again once it is
	if (!calTimer) { calTimer = setInterval(paintCals, 600000); setInterval(refreshCals, 60000); document.addEventListener('visibilitychange', function () { if (!document.hidden) { paintCals(); refreshCals(); } }); }
	var n = new Date(); b.firstChild.textContent = n.toLocaleDateString(undefined, { month: 'short' }); b.lastChild.textContent = String(n.getDate());
	return b;
}
function jobWhen(sec) { return sec ? new Date(sec * 1000).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''; } // the BROWSER's zone
function jobLast(j) {
	if (j.running) return 'running now';
	if (!j.last_status) return 'not run yet';
	var w = { ok: 'ok', fail: 'failed', timeout: 'timed out', skipped: 'skipped', error: 'could not run' }[j.last_status] || j.last_status;
	return w + (j.last_at ? ' ' + jobWhen(j.last_at) : '') + (j.last_note && (!j.enabled || j.last_status !== 'ok') ? ' (' + j.last_note + ')' : '');
}
// The job editor (the calendar view's small modal; replaces the old Scheduled jobs dialog). j = a job as GET schedule / GET calendar give it;
// onChange() runs after anything that changed it. The repeat control WRITES a 5-field cron line (hour / day / weekday / week on days / month on a
// day); a cron line the control cannot express shows its words and a plain text input holding the line instead.
var JOB_ALIAS = { '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *' };
function jobParseCron(c) {
	c = String(c || '').trim().replace(/\s+/g, ' '); if (JOB_ALIAS[c]) c = JOB_ALIAS[c];
	var f = c.split(' '); if (f.length !== 5) return null;
	var num = function (s, lo, hi) { return /^\d{1,2}$/.test(s) && +s >= lo && +s <= hi; };
	if (!num(f[0], 0, 59)) return null;
	var o = { min: +f[0], hour: 9, mode: '', dows: [], dom: 1 };
	if (f[1] === '*' && f[2] === '*' && f[3] === '*' && f[4] === '*') { o.mode = 'hour'; return o; }
	if (!num(f[1], 0, 23)) return null;
	o.hour = +f[1];
	if (f[2] === '*' && f[3] === '*') {
		if (f[4] === '*') { o.mode = 'day'; return o; }
		if (f[4] === '1-5' || f[4] === '1,2,3,4,5') { o.mode = 'weekday'; return o; }
		if (/^[0-7](,[0-7])*$/.test(f[4])) {
			var seen = {}; f[4].split(',').forEach(function (x) { seen[+x % 7] = 1; });
			o.dows = Object.keys(seen).map(Number).sort(); o.mode = 'week'; return o;
		}
		return null;
	}
	if (num(f[2], 1, 31) && f[3] === '*' && f[4] === '*') { o.mode = 'month'; o.dom = +f[2]; return o; }
	return null;
}
export function showJobEditor(j, onChange) {
	var m = calModal(j.name, 'bp-cal-form bp-job-ed'), modal = m.modal;
	function row(label, node) { var r = el('div', 'bp-cal-row'); r.appendChild(el('span', 'bp-cal-lab', label)); r.appendChild(node); modal.appendChild(r); return r; }
	function pad(n) { return ('0' + n).slice(-2); }
	// what it runs, and where
	var run = el('div', 'bp-sched-code bp-job-run', (j.kind === 'prompt' ? j.prompt : j.command) || ''); run.title = j.kind === 'prompt' ? 'Asked of Claude on every run' : 'Run on every run';
	var runLab = el('div', 'bp-cal-lab bp-job-lab', j.kind === 'prompt' ? 'Asks Claude' : 'Runs'); modal.appendChild(runLab); modal.appendChild(run);
	var where = el('div', 'bp-job-where');
	if (j.target === 'todo') {
		var tb = el('button', 'bp-cal-link', j.title || 'the task'); tb.type = 'button'; tb.addEventListener('click', function () { m.close(); showView('todo', j.todo); });
		where.appendChild(el('span', 'bp-cal-lab', 'In')); where.appendChild(tb);
	} else if (j.project) {
		var pr = (state.projects || []).filter(function (p) { return (p.path || p.full_path) === j.project; })[0], pb = el('button', 'bp-cal-link', (pr && pr.name) || j.project_title || j.project); pb.type = 'button'; pb.title = j.project;
		pb.addEventListener('click', function () { if (pr) { m.close(); showView('project', pr.id); } }); pb.disabled = !pr;
		where.appendChild(el('span', 'bp-cal-lab', 'In')); where.appendChild(pb);
	}
	if (where.firstChild) modal.appendChild(where);
	var status = el('div', 'bp-job-status');
	function paintStatus() { status.textContent = (j.enabled ? 'Next run: ' + jobWhen(j.next_at) : 'Off: it does not run') + ' · last: ' + jobLast(j) + (j.tz ? ' · times in ' + j.tz : ''); }
	paintStatus(); modal.appendChild(status);

	// When
	var cur = jobParseCron(j.cron), custom = !cur;
	if (!cur) cur = { mode: 'day', min: 0, hour: 9, dows: [1], dom: 1 };
	var when = el('div', 'bp-job-when'); modal.appendChild(when);
	var sel = el('select', 'bp-cal-in'); [['hour', 'Every hour'], ['day', 'Every day'], ['weekday', 'Every weekday'], ['week', 'Every week on…'], ['month', 'Every month on day…']].forEach(function (o) { var op = el('option', null, o[1]); op.value = o[0]; sel.appendChild(op); });
	sel.value = cur.mode;
	var time = el('input', 'bp-cal-in'); time.type = 'time'; time.value = pad(cur.hour) + ':' + pad(cur.min);
	var mins = el('input', 'bp-cal-in'); mins.type = 'number'; mins.min = '0'; mins.max = '59'; mins.value = String(cur.min); mins.title = 'Minute of the hour';
	var dom = el('input', 'bp-cal-in'); dom.type = 'number'; dom.min = '1'; dom.max = '31'; dom.value = String(cur.dom);
	var dows = el('div', 'bp-job-dows'), dowCb = [];
	[1, 2, 3, 4, 5, 6, 0].forEach(function (d) {
		var l = el('label', 'bp-job-dow'), c = el('input'); c.type = 'checkbox'; c.checked = cur.dows.indexOf(d) >= 0; c.dataset.d = d;
		l.appendChild(c); l.appendChild(document.createTextNode(CAL_DOW[d])); dows.appendChild(l); dowCb.push(c);
	});
	var timeRow = row('At', time), minRow = row('At minute', mins), domRow = row('Day', dom), dowRow = row('On', dows);
	var cronIn = el('input', 'bp-cal-in bp-job-cron'); cronIn.type = 'text'; cronIn.value = j.cron; cronIn.spellcheck = false; cronIn.setAttribute('autocomplete', 'off');
	var words = el('div', 'bp-job-words', j.words || j.cron), cronRow = row('Cron line', cronIn);
	var selRow = row('Repeat', sel);
	[selRow, timeRow, minRow, domRow, dowRow, words, cronRow].forEach(function (n) { when.appendChild(n); });
	function paintWhen() {
		var md = sel.value;
		selRow.hidden = custom; timeRow.hidden = custom || md === 'hour'; minRow.hidden = custom || md !== 'hour'; domRow.hidden = custom || md !== 'month'; dowRow.hidden = custom || md !== 'week';
		words.hidden = !custom; cronRow.hidden = !custom;
	}
	sel.addEventListener('change', paintWhen); paintWhen();
	function build() {
		var md = sel.value, tm = /^(\d{1,2}):(\d{2})$/.exec(time.value || '');
		if (md === 'hour') { var mi = parseInt(mins.value, 10); if (!(mi >= 0 && mi <= 59)) return { error: 'The minute is 0 to 59.' }; return { cron: mi + ' * * * *' }; }
		if (!tm) return { error: 'Choose the time of day.' };
		var base = +tm[2] + ' ' + (+tm[1]);
		if (md === 'day') return { cron: base + ' * * *' };
		if (md === 'weekday') return { cron: base + ' * * 1-5' };
		if (md === 'week') { var ds = dowCb.filter(function (c) { return c.checked; }).map(function (c) { return +c.dataset.d; }).sort(); if (!ds.length) return { error: 'Choose at least one day of the week.' }; return { cron: base + ' * * ' + ds.join(',') }; }
		var dd = parseInt(dom.value, 10); if (!(dd >= 1 && dd <= 31)) return { error: 'The day of the month is 1 to 31.' };
		return { cron: base + ' ' + dd + ' * *' };
	}
	var err = el('div', 'bp-cal-err'); err.setAttribute('role', 'alert'); err.hidden = true; modal.appendChild(err);
	function fail(msg) { err.textContent = msg; err.hidden = false; }
	// on / off
	var onL = el('label', 'bp-cal-allday bp-job-on'), onC = el('input'); onC.type = 'checkbox'; onC.checked = j.enabled; onL.appendChild(onC); onL.appendChild(el('span', null, 'On')); modal.appendChild(onL);
	var acts = el('div', 'bp-ask-acts'), rm = el('button', 'bp-ask-btn danger-txt', 'Remove'), runB = el('button', 'bp-ask-btn', 'Run now'), save = el('button', 'bp-ask-btn bp-ask-ok', 'Save');
	rm.type = runB.type = save.type = 'button'; rm.style.marginRight = 'auto'; runB.disabled = !BOOT.schedule || !!j.running; runB.title = 'Run it once now';
	acts.appendChild(rm); acts.appendChild(runB); acts.appendChild(save); modal.appendChild(acts);
	function busy(on) { save.disabled = on; rm.disabled = on; }
	function adopt(r) { if (r && typeof r === 'object') { for (var k in r) j[k] = r[k]; } paintStatus(); }
	function doSave() {
		err.hidden = true;
		var b = custom ? { cron: cronIn.value.trim() } : build();
		if (b.error) return fail(b.error);
		if (!b.cron) return fail('Write the cron line.');
		busy(true);
		api('POST', BP + 'schedule/' + j.id, { cron: b.cron }).then(function (r) { adopt(r); m.close(); if (onChange) onChange(); }).catch(function (e) { busy(false); fail(e.message); });
	}
	onC.addEventListener('change', function () {
		err.hidden = true;
		api('POST', BP + 'schedule/' + j.id, { enabled: onC.checked }).then(function (r) { adopt(r); if (onChange) onChange(); }).catch(function (e) { onC.checked = !onC.checked; fail(e.message); });
	});
	runB.addEventListener('click', function () {
		runB.disabled = true; err.hidden = true;
		api('POST', BP + 'schedule/' + j.id + '/run').then(function () { toast('started ' + j.name); if (onChange) onChange(); }).catch(function (e) { runB.disabled = false; fail(e.message); });
	});
	rm.addEventListener('click', function () {
		bpConfirm('Remove the scheduled job ' + j.name + '?', { title: 'Remove', okLabel: 'Remove', danger: true }).then(function (ok) {
			if (!ok) return;
			busy(true); api('DELETE', BP + 'schedule/' + j.id).then(function () { m.close(); if (onChange) onChange(); }).catch(function (e) { busy(false); fail(e.message); });
		});
	});
	save.addEventListener('click', doSave); m.onEnter = doSave;
}
