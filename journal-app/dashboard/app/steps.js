import { BP, api, el, toast } from './core.js';
import { undoable } from './undo.js';
import { injectTermText, sendTermKey } from './terminal.js';
import { attachFilesPanel } from './files.js';
import { withMoveWord } from './tasks.js';
import { showView } from './nav.js';
import { maxBtn } from './panes.js';
// ---- the project's steps: the child tasks of the project's task, the rows `mam-task` reads and
// writes in the workspace. One row per step: a box to finish it, its title (opens the task), and on the row under the pointer a
// button that sends it to the session. Steps inside a step are folded until their arrow is used. The list is kept current by the
// member's change revision (revSeen): a step a session adds shows up by itself. Rows are kept and updated in place, never rebuilt.
// ONE list serves two places (plan section 6): the project pane (by project path) and the task view (by task id). `src` says which:
//   list(all) / item(id) / add / change(id): the URLs;  body(f): the fields a write carries besides f;  term: a session terminal is on
//   the page (the ▶ send button exists);  proj: the project, for the files panel (the project pane only, with its Done / status / ⤢ / 🗂 bar).
export var stepsSync = null; // set by the open steps list: reload it
// The child tasks of any task (the task view's "Steps" section): `pane` is the section's own box. o: proj (the task holds a folder: the ▶ send
// button, the files panel beside the list), filesBtn (the button that opens it), fin (the heading's "show N finished" link), onLoad(steps, finished).
export function renderTaskSteps(pane, id, o) {
	o = o || {};
	var u = BP + 'todo/' + id + '/steps';
	renderSteps(pane, {
		proj: o.proj || null, term: !!o.proj, filesBtn: o.filesBtn || null, fin: o.fin || null, onLoad: o.onLoad || null,
		list: function (all) { return u + (all ? '?all=1' : ''); },
		item: function (sid) { return u + '/' + sid; },
		add: u,
		change: function (sid) { return u + '/' + sid; },
		move: function (sid) { return u + '/' + sid + '/move'; },
		body: function (f) { return f; }
	});
}
// Per list, for the page's life: the filter and the order the member chose (kept when the list is drawn again).
var stepsPrefs = {};
function renderSteps(pane, src) {
	pane.innerHTML = '';
	var prefKey = src.list(false), prefs = stepsPrefs[prefKey] || (stepsPrefs[prefKey] = { order: 'manual', session: false });
	var showAll = false, open = {}, rows = {}, busy = false, again = false, full = !!src.proj;
	var model = [], idx = {}, sel = 0, drag = null, pending = 0, deferred = false, noClick = false, dropEl = null, ghost = null, hitNode = null;
	var bar = el('div', 'ptodo-bar psteps-bar');
	var add = el('input', 'psteps-add'); add.type = 'text'; add.placeholder = 'Add a step…'; add.setAttribute('aria-label', 'Add a step'); add.maxLength = 300;
	var allBtn = src.fin || el('button', 'ptodo-act', 'Done'); allBtn.type = 'button'; allBtn.title = 'Show finished and dropped steps too'; allBtn.setAttribute('aria-pressed', 'false');
	var finN = 0;
	function paintFin(n) { // the heading's link: how many are finished, or hide them again
		if (!src.fin) return;
		if (n !== undefined) finN = n | 0;
		allBtn.hidden = !finN && !showAll;
		var t = showAll ? 'hide finished' : 'show ' + finN + ' finished';
		if (allBtn.textContent !== t) allBtn.textContent = t;
	}
	var sst = el('span', 'status');
	bar.appendChild(add); if (!src.fin) bar.appendChild(allBtn);
	pane.appendChild(bar);
	// The heading line's controls: only the steps a session added, and the order of the list.
	var ctl = el('div', 'psteps-ctl'); ctl.hidden = true;
	var onlyBtn = el('button', 'psteps-link', 'only ⏰ session'); onlyBtn.type = 'button'; onlyBtn.title = 'Show only the steps a session added';
	var ordBtn = el('button', 'psteps-link', ''); ordBtn.type = 'button'; ordBtn.setAttribute('aria-haspopup', 'menu');
	var ORDERS = [['manual', 'Manual order'], ['new', 'Newest first'], ['old', 'Oldest first']];
	ctl.appendChild(onlyBtn); ctl.appendChild(ordBtn);
	pane.appendChild(ctl);
	var list = el('div', 'psteps'); list.id = 'bp-psteps'; list.tabIndex = -1;
	var empty = el('div', 'bp-empty psteps-empty', ''); empty.hidden = true; list.appendChild(empty);
	if (full) {
		list.classList.add('psteps-full'); // a task with a folder shows the empty sentence; a plain task's empty list is only the add box
		var filesBtn = src.filesBtn || el('button', 'td-files-btn', '🗂'); // the session bar owns the button in the one view
		if (!src.filesBtn) { filesBtn.type = 'button'; filesBtn.title = 'Files'; }
		bar.appendChild(sst); bar.appendChild(maxBtn()); if (!src.filesBtn) bar.appendChild(filesBtn);
		var frow = el('div', 'ptodo-row'); frow.appendChild(list); pane.appendChild(frow);
		attachFilesPanel(src.proj, frow, list, filesBtn);
	} else pane.appendChild(list); // the task view: a calm list under the add box, no empty sentence
	function fail(e) { toast(e.message, true); }
	function reorderOn() { return prefs.order === 'manual' && !prefs.session; }
	function mdOf(d) { var m = /^\d{4}-(\d\d)-(\d\d)/.exec(d || ''); return m ? (+m[1]) + '/' + (+m[2]) : ''; }
	function syncCtl() {
		onlyBtn.setAttribute('aria-pressed', String(prefs.session)); onlyBtn.classList.toggle('on', prefs.session);
		ordBtn.textContent = (ORDERS.filter(function (o) { return o[0] === prefs.order; })[0][1]).toLowerCase() + ' ▾';
		ordBtn.title = reorderOn() ? 'The order of the steps. Drag a step, or Alt+arrows, to move it.' : 'Steps can be moved only in manual order with the session filter off.';
	}
	// What the list shows at one level: the filter, then the order (manual = the order the app keeps).
	function view(steps) {
		// the session filter keeps a step a session added AND the steps above one (owner 2026-12-22): the parent stays as context so the sub-step shows
		function keeps(x) { return x.by === 'session' || (x.children || []).some(keeps); }
		var v = prefs.session ? steps.filter(keeps) : steps.slice();
		if (prefs.order !== 'manual') {
			var dir = prefs.order === 'new' ? -1 : 1;
			v.sort(function (a, b) { return a.added === b.added ? dir * (a.id - b.id) : dir * (a.added < b.added ? -1 : 1); });
		}
		return v;
	}
	function reindex() { // id -> { s, up: the step it is under (null = top), arr: the array it is in }
		idx = {};
		(function walk(arr, up) { arr.forEach(function (s) { idx[s.id] = { s: s, up: up, arr: arr }; walk(s.children || [], s); }); })(model, null);
	}
	function underOf(id, anc) { for (var c = idx[id] && idx[id].up; c; c = idx[c.id] && idx[c.id].up) { if (c.id === anc) return true; } return false; }
	function send(s) { // the step's whole text goes to the session as a prompt
		var ifr = document.querySelector('#bp-term .term-frame');
		if (!ifr) { toast('Start the session first to send a step.', true); return; }
		api('GET', src.item(s.id)).then(function (r) {
			var t = r.step.title, n = r.step.notes || '';
			injectTermText(ifr, /…$/.test(t) && n ? n : (n ? t + '\n\n' + n : t)); // a cut title: the notes hold the whole text
			setTimeout(function () { sendTermKey(ifr, 'Enter', 'Enter', 13, false); }, 80);
			toast('step sent to the session');
		}).catch(fail);
	}
	// finish / open again: the toast offers Undo (and Ctrl+Z with no text field focused), the inverse is the same request with the old state
function setState(s, state) {
var sid = s.id, was = s.state;
api('POST', src.change(sid), src.body({ state: state })).then(function (r) {
	load();
	// the server answers what the change cleared (the done date, a seat's claim): the inverse puts exactly that back
	var w = (r && r.step && r.step.was) || { state: was };
	if (was !== state) undoable(state === 'done' ? 'Step finished' : 'Step open again', function () {
		return api('POST', src.change(sid), src.body({ state: w.state, done_date: w.done_date || undefined, claim: w.claim || undefined })).then(function () { if (document.body.contains(list)) load(); });
	}, 'todo:' + sid);
}).catch(function (e) { fail(e); load(); });
}
// delete: the step goes to the trash with what is under it (they are hidden with it); Undo gives it its status back, children and all
function del(s) {
var sid = s.id, was = s.archived ? 'bp_archived' : 'publish';
if (sel === sid) { var ls = visibleLines(), at = ls.indexOf(rows[sid] && rows[sid].line), nb = ls[at + 1] || ls[at - 1]; if (nb) { select(+nb.parentNode.dataset.id); nb.focus(); } }
api('DELETE', BP + 'todo/' + sid).then(function () {
	load();
	undoable('Step deleted', function () {
		return api('POST', BP + 'todo/' + sid, { status: was }).then(function () { if (document.body.contains(list)) load(); });
	});
}).catch(function (e) { fail(e); load(); });
}
	function select(id) {
		if (sel === id) return;
		if (rows[sel]) rows[sel].node.classList.remove('is-sel');
		sel = id;
		if (rows[sel]) rows[sel].node.classList.add('is-sel');
	}
	function rowFor(s) {
		var r = rows[s.id];
		if (r) return r;
		r = rows[s.id] = { node: el('div', 'pstep'), kids: el('div', 'pstep-kids'), notesAt: 0 };
		r.node.dataset.id = s.id;
		r.line = el('div', 'pstep-line'); r.line.tabIndex = -1;
		r.fold = el('button', 'pstep-fold', ''); r.fold.type = 'button';
		r.box = el('input', 'pstep-box'); r.box.type = 'checkbox';
		r.title = el('button', 'pstep-title', ''); r.title.type = 'button';
		r.flag = el('span', 'pstep-flag', '');
		r.meta = el('span', 'pstep-meta'); r.who = el('span', 'pstep-who'); r.wi = el('span', 'pstep-wi'); r.wt = el('span', 'pstep-wt'); r.who.appendChild(r.wi); r.who.appendChild(r.wt); r.dot = el('span', 'pstep-dot', ' · '); r.date = el('span', 'pstep-date');
		[r.who, r.dot, r.date].forEach(function (n) { r.meta.appendChild(n); });
		[r.fold, r.box, r.title, r.flag, r.meta].forEach(function (n) { r.line.appendChild(n); });
		if (src.term) { r.send = el('button', 'pstep-send', '▶'); r.send.type = 'button'; r.send.title = 'Send this step to the session'; r.line.appendChild(r.send); r.send.addEventListener('click', function () { send(r.s); }); }
r.del = el('button', 'pstep-del', '×'); r.del.type = 'button'; r.del.title = 'Delete this step (Delete)'; r.del.setAttribute('aria-label', 'Delete this step');
r.line.appendChild(r.del); r.del.addEventListener('click', function () { del(r.s); });
		r.notes = el('div', 'pstep-notes'); r.notes.hidden = true;
		r.node.appendChild(r.line); r.node.appendChild(r.notes); r.node.appendChild(r.kids);
		r.fold.addEventListener('click', function () { open[r.s.id] = !open[r.s.id]; paint(r, r.s); });
		r.box.addEventListener('change', function () { r.box.disabled = true; setState(r.s, r.box.checked ? 'done' : 'open'); });
		r.title.addEventListener('click', function () { showView('todo', r.s.id); });
		r.line.addEventListener('focusin', function () { select(r.s.id); });
		// The mouse selects on the press; a finger only on a tap (the click) or when its long press starts a drag: a swipe that scrolls the
		// list must not move the selection to the row it started on (Space / Enter / Alt+arrows would then act on that row).
		r.line.addEventListener('pointerdown', function (e) { if (e.pointerType === 'mouse') select(r.s.id); pressStart(e, r); });
		r.line.addEventListener('click', function () { select(r.s.id); });
		return r;
	}
	function paint(r, s) {
		r.s = s;
		var ctxStep = prefs.session && s.by !== 'session'; // kept by the session filter only because a session-added step is under it
		if (ctxStep && open[s.id] === undefined) open[s.id] = true; // unfolded, so that the sub-step shows (a fold the member made stays)
		var kids = s.children || [], closed = s.state !== 'open', fold = kids.length > 0 || s.has_notes;
		r.node.className = 'pstep' + (closed ? ' is-closed' : '') + (ctxStep ? ' is-context' : '') + (s.prompt ? ' is-prompt' : '') + (s.id === sel ? ' is-sel' : '');
		r.fold.textContent = fold ? (open[s.id] ? '▾' : '▸') : '';
		r.fold.disabled = !fold;
		r.fold.title = fold ? (open[s.id] ? 'Fold' : (s.has_notes ? 'Show the notes' : '') + (s.has_notes && kids.length ? ' and the ' : '') + (kids.length ? kids.length + (kids.length === 1 ? ' step inside' : ' steps inside') : '')) : '';
		r.fold.setAttribute('aria-expanded', fold ? String(!!open[s.id]) : 'false');
		r.box.checked = s.state === 'done'; r.box.disabled = s.state === 'wontdo';
		r.box.title = s.state === 'done' ? 'Finished: untick to open it again' : s.state === 'wontdo' ? 'Dropped' : 'Finish this step';
		if (r.title.textContent !== s.title) r.title.textContent = s.title;
		r.title.title = s.title;
		r.flag.textContent = (s.state === 'wontdo' ? 'dropped' : '') + (s.claim ? (s.state === 'wontdo' ? ' ' : '') + '⚑ seat ' + s.claim.seat : '');
		r.flag.hidden = !r.flag.textContent;
		var ses = s.by === 'session';
		r.wi.textContent = ses ? '⏰' : ''; r.wt.textContent = ses ? ' session' : 'you'; r.who.className = 'pstep-who' + (ses ? ' is-session' : '');
		r.date.textContent = mdOf(s.added); r.meta.title = (ses ? 'Added by a session' : 'Added by you') + (s.added ? ' on ' + s.added : '');
		if (r.send) r.send.hidden = closed;
		r.kids.hidden = !open[s.id] || !kids.length;
		if (open[s.id]) {
			if (s.has_notes) { r.notes.hidden = false; loadNotes(r, s); } else r.notes.hidden = true;
		} else r.notes.hidden = true;
		if (open[s.id]) place(r.kids, view(kids)); // folded steps cost nothing: a project can hold thousands
	}
	function loadNotes(r, s) { // the notes of an opened step, as text (never HTML)
		if (r.notesBusy || Date.now() - r.notesAt < 5000) return;
		r.notesBusy = true;
		api('GET', src.item(s.id)).then(function (x) { r.notesAt = Date.now(); if (r.notes.textContent !== x.step.notes) r.notes.textContent = x.step.notes || ''; }).catch(function () {}).then(function () { r.notesBusy = false; });
	}
	function place(box, steps) { // keep the rows that stay, in the new order; drop the ones that left
		var want = steps.map(function (s) { var r = rowFor(s); paint(r, s); return r.node; });
		Array.prototype.slice.call(box.children).forEach(function (n) { if (n !== empty && want.indexOf(n) === -1) box.removeChild(n); });
		want.forEach(function (n, i) { var at = box === list ? i + 1 : i; if (box.children[at] !== n) box.insertBefore(n, box.children[at] || null); });
	}
	function redraw() { place(list, view(model)); ctl.hidden = !model.length; empty.hidden = !full || model.length > 0; }
	function load() {
		if (!document.body.contains(list)) return Promise.resolve();
		if (busy || pending) { again = true; return Promise.resolve(); }
		busy = true;
		return api('GET', src.list(showAll)).then(function (r) {
			if (!document.body.contains(list)) return;
			if (pending || drag && drag.active) { deferred = true; return; } // a move is under way: its own answer redraws
			model = r.steps; reindex(); paintFin(r.finished); if (src.onLoad) src.onLoad(model, r.finished);
			empty.textContent = showAll ? 'No steps yet. Add the first one above.' : 'No open steps. Add one above.';
			redraw();
			var had = list.contains(document.activeElement);
			if (had && rows[sel] && document.activeElement === list) rows[sel].line.focus();
		}).catch(function (e) {
			empty.textContent = /not one of your projects/.test(e.message || '') ? 'Steps show here once this project is in your workspace.' : 'Could not load the steps (' + e.message + ').';
			empty.hidden = false;
		}).then(function () { busy = false; if (again) { again = false; return load(); } });
	}
	// ---- moving a step: Alt+arrows, the mouse, a long press. One path: moveTo(id, parent, before).
	// parent = the step it goes under (0 = the top level), before = the sibling it goes in front of (null = last).
	function moveTo(id, parent, before) {
		var at = idx[id];
		if (!at || (parent && (parent === id || underOf(parent, id)))) return;
		// already there (before itself, or before the step that follows it under the same parent): nothing to do, no request
		var nx = sibling(id, 1);
		if ((parent || 0) === (at.up ? at.up.id : 0) && ((before || null) === id || (before || null) === (nx ? nx.id : null))) return;
		var oldUp = at.up ? at.up.id : 0, oldNext = nx ? nx.id : null; // where it was: the inverse of this move (Undo)
var arr = parent ? idx[parent].s.children : model, was = list.contains(document.activeElement);
		if (parent && !arr) arr = idx[parent].s.children = [];
		at.arr.splice(at.arr.indexOf(at.s), 1);
		var i = before ? arr.indexOf(idx[before].s) : arr.length;
		arr.splice(i < 0 ? arr.length : i, 0, at.s);
		if (parent) open[parent] = true;
		reindex(); redraw();
		if (rows[id]) { rows[id].node.scrollIntoView({ block: 'nearest' }); if (was) rows[id].line.focus(); }
		pending++;
		withMoveWord(function (mf) {
			return api('POST', src.move(id), src.body(Object.assign({ parent: parent, before: before }, mf ? { move_files: true, folders: mf } : {}))).then(function (res) {
				if (!mf) undoable('Step moved', function () { // a move that took files along is not undone with one click: it closes sessions
					return api('POST', src.move(id), src.body({ parent: oldUp, before: oldNext })).then(function () { if (document.body.contains(list)) load(); });
				});
				return res;
			});
		}).catch(function (e) { fail(e); }).then(function () { pending--; if (!pending) { again = false; load(); } });
	}
	function sibling(id, d) { var at = idx[id], k = at.arr.indexOf(at.s) + d; return at.arr[k] || null; }
	function key(e) {
		var t = e.target, tag = (t.tagName || '').toLowerCase();
		if (tag === 'input' || tag === 'textarea' || tag === 'select' || t.isContentEditable || e.ctrlKey || e.metaKey) return;
		var onLine = t.classList && t.classList.contains('pstep-line');
		if (e.altKey && !e.shiftKey) {
			if (!/^Arrow(Up|Down|Left|Right)$/.test(e.key)) return;
			e.preventDefault();
			if (!reorderOn() || !sel || !idx[sel]) return;
			var at = idx[sel], up = at.up ? at.up.id : 0, k = e.key;
			if (k === 'ArrowUp') { var p = sibling(sel, -1); if (p) moveTo(sel, up, p.id); }
			else if (k === 'ArrowDown') { var n = sibling(sel, 2); if (sibling(sel, 1)) moveTo(sel, up, n ? n.id : null); }
			else if (k === 'ArrowRight') { var q = sibling(sel, -1); if (q) moveTo(sel, q.id, null); }
			else if (at.up) { var after = sibling(at.up.id, 1); moveTo(sel, idx[at.up.id].up ? idx[at.up.id].up.id : 0, after ? after.id : null); }
			return;
		}
		if (e.altKey) return;
		if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
			var lines = visibleLines(), i = lines.map(function (l) { return +l.parentNode.dataset.id; }).indexOf(sel), j = i < 0 ? 0 : i + (e.key === 'ArrowDown' ? 1 : -1);
			e.preventDefault();
			if (lines[j]) { select(+lines[j].parentNode.dataset.id); lines[j].focus(); lines[j].scrollIntoView({ block: 'nearest' }); }
		} else if (onLine && sel && rows[sel] && (e.key === 'Delete' || e.key === 'Backspace')) {
e.preventDefault(); del(rows[sel].s);
} else if (onLine && sel && rows[sel] && (e.key === ' ' || e.key === 'Enter')) {
			e.preventDefault();
			var r = rows[sel];
			if (e.key === 'Enter') showView('todo', sel);
			else if (r.s.state !== 'wontdo' && !r.box.disabled) {
				if (r.s.state === 'open') { var lines2 = visibleLines(), m = lines2.indexOf(r.line), nb = lines2[m + 1] || lines2[m - 1]; if (nb) { sel = 0; select(+nb.parentNode.dataset.id); nb.focus(); } }
				r.box.disabled = true; setState(r.s, r.s.state === 'open' ? 'done' : 'open');
			}
		}
	}
	function visibleLines() { return Array.prototype.slice.call(list.querySelectorAll('.pstep-line')).filter(function (l) { return l.offsetParent !== null; }); }
	list.addEventListener('keydown', key);
	list.addEventListener('click', function (e) { if (noClick) { e.stopPropagation(); e.preventDefault(); } }, true);
	list.addEventListener('touchmove', function (e) { if (drag && drag.active && e.cancelable) e.preventDefault(); }, { passive: false });
	list.addEventListener('contextmenu', function (e) { if (drag) e.preventDefault(); });
	// The mouse: press on a row and move a few pixels. Touch: hold for 400 ms, then move (a short tap is a tap, a swipe scrolls).
	function pressStart(e, r) {
		if (!reorderOn() || drag || (e.pointerType === 'mouse' && e.button !== 0) || e.target.closest('.pstep-fold, .pstep-box, .pstep-send, .pstep-del')) return;
		var p = drag = { id: r.s.id, r: r, x: e.clientX, y: e.clientY, pid: e.pointerId, touch: e.pointerType !== 'mouse', active: false, to: null, timer: 0 };
		if (p.touch) p.timer = setTimeout(function () { if (drag === p) dragBegin(p); }, 400);
		document.addEventListener('pointermove', onMove); document.addEventListener('pointerup', onUp);
		document.addEventListener('pointercancel', dragEnd); document.addEventListener('keydown', onEsc, true);
	}
	function dragBegin(p) {
		p.active = true; select(p.id); p.r.node.classList.add('dragging'); document.body.classList.add('psteps-dragging');
		ghost = el('div', 'psteps-ghost', p.r.s.title); document.body.appendChild(ghost);
		dropEl = el('div', 'psteps-dropline'); dropEl.hidden = true; document.body.appendChild(dropEl);
		moveGhost(p.x, p.y);
	}
	function moveGhost(x, y) { if (ghost) { ghost.style.left = (x + 12) + 'px'; ghost.style.top = (y + 8) + 'px'; } }
	// Where a drop at this point would land: { parent, before, kind, line } or null. Right half of a row's title = a sub-step of it.
	function dropAt(x, y, p) {
		var lines = visibleLines(), hit = null, lr = list.getBoundingClientRect();
		for (var i = 0; i < lines.length; i++) { var b = lines[i].getBoundingClientRect(); if (y >= b.top && y < b.bottom) { hit = lines[i]; break; } }
		if (!hit) {
			var last = lines[lines.length - 1];
			if (last && y >= last.getBoundingClientRect().bottom && y < lr.bottom + 24 && x >= lr.left && x <= lr.right) return { parent: 0, before: null, kind: 'end', line: last, y: last.parentNode.getBoundingClientRect().bottom };
			return null;
		}
		var id = +hit.parentNode.dataset.id, rr = hit.getBoundingClientRect(), tr = rows[id].title.getBoundingClientRect(), at = idx[id];
		if (!at || id === p.id || underOf(id, p.id)) return null;
		if (x > tr.left + tr.width / 2) return { parent: id, before: null, kind: 'into', line: hit };
		var up = at.up ? at.up.id : 0;
		if (y < rr.top + rr.height / 2) return { parent: up, before: id, kind: 'before', line: hit, y: rr.top };
		var kids = at.s.children || [];
		if (open[id] && kids.length) return { parent: id, before: kids[0].id, kind: 'before', line: hit, y: rr.bottom };
		var nx = sibling(id, 1);
		return { parent: up, before: nx ? nx.id : null, kind: 'after', line: hit, y: rows[id].node.getBoundingClientRect().bottom };
	}
	function onMove(e) {
		var p = drag;
		if (!p || e.pointerId !== p.pid) return;
		var dx = e.clientX - p.x, dy = e.clientY - p.y;
		if (!p.active) {
			if (Math.abs(dx) + Math.abs(dy) < (p.touch ? 9 : 5)) return;
			if (p.touch) { dragEnd(); return; } // moved before the hold was long enough: it is a scroll
			dragBegin(p);
		}
		moveGhost(e.clientX, e.clientY);
		var lr = list.getBoundingClientRect();
		if (e.clientY < lr.top + 28) list.scrollTop -= 10; else if (e.clientY > lr.bottom - 28) list.scrollTop += 10;
		var to = p.to = dropAt(e.clientX, e.clientY, p);
		if (hitNode) { hitNode.classList.remove('drop-into'); hitNode = null; }
		if (to && to.kind === 'into') { hitNode = to.line; hitNode.classList.add('drop-into'); }
		dropEl.hidden = !to || to.kind === 'into';
		if (to && to.kind !== 'into') { var b = to.line.getBoundingClientRect(); dropEl.style.left = b.left + 'px'; dropEl.style.width = b.width + 'px'; dropEl.style.top = to.y + 'px'; }
	}
	function onUp(e) {
		var p = drag;
		if (!p || e.pointerId !== p.pid) return;
		var to = p.active ? dropAt(e.clientX, e.clientY, p) : null, was = p.active;
		dragEnd();
		if (was) { noClick = true; setTimeout(function () { noClick = false; }, 60); }
		if (to) moveTo(p.id, to.parent, to.before);
	}
	function onEsc(e) { if (e.key === 'Escape' && drag) { e.stopPropagation(); dragEnd(); } }
	function dragEnd() {
		var p = drag; drag = null;
		if (p) { clearTimeout(p.timer); p.r.node.classList.remove('dragging'); }
		if (hitNode) { hitNode.classList.remove('drop-into'); hitNode = null; }
		[ghost, dropEl].forEach(function (n) { if (n && n.parentNode) n.parentNode.removeChild(n); });
		ghost = dropEl = null;
		document.body.classList.remove('psteps-dragging');
		document.removeEventListener('pointermove', onMove); document.removeEventListener('pointerup', onUp);
		document.removeEventListener('pointercancel', dragEnd); document.removeEventListener('keydown', onEsc, true);
		if (deferred && !pending) { deferred = false; load(); }
	}
	// ---- the controls
	var menu = null;
	function closeMenu() { if (menu) { menu.remove(); menu = null; document.removeEventListener('mousedown', outside, true); } }
	function outside(e) { if (menu && !menu.contains(e.target) && e.target !== ordBtn) closeMenu(); }
	ordBtn.addEventListener('click', function () {
		if (menu) { closeMenu(); return; }
		menu = el('div', 'ptmenu psteps-menu'); menu.setAttribute('role', 'menu');
		ORDERS.forEach(function (o) {
			var it = el('button', 'ptmenu-item', (prefs.order === o[0] ? '✓ ' : '') + o[1]); it.type = 'button'; it.setAttribute('role', 'menuitem');
			it.addEventListener('click', function () { prefs.order = o[0]; closeMenu(); syncCtl(); redraw(); });
			menu.appendChild(it);
		});
		ctl.appendChild(menu);
		document.addEventListener('mousedown', outside, true);
		menu.firstChild.focus();
	});
	ctl.addEventListener('keydown', function (e) { if (e.key === 'Escape' && menu) { closeMenu(); ordBtn.focus(); } });
	onlyBtn.addEventListener('click', function () { prefs.session = !prefs.session; syncCtl(); redraw(); });
	syncCtl();
	add.addEventListener('keydown', function (e) {
		if (e.key !== 'Enter' || !add.value.trim() || add.disabled) return;
		e.preventDefault(); add.disabled = true;
		api('POST', src.add, src.body({ title: add.value.trim() })).then(function () { add.value = ''; return load(); }).catch(fail)
			.then(function () { add.disabled = false; add.focus(); });
	});
	allBtn.addEventListener('click', function () { showAll = !showAll; allBtn.setAttribute('aria-pressed', String(showAll)); allBtn.classList.toggle('on', showAll); paintFin(); load(); });
	stepsSync = load;
	load();
}
