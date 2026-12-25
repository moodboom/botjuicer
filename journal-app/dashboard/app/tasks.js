import { BP, api, el, state, toast } from './core.js';
import { mindForItem } from './minds.js';
import { bpPrompt, calModal, paMenu } from './ui.js';
import { setEditor, toHtml } from './editor.js';
import { undoable } from './undo.js';
import { journalSync, loadArchived, loadProjects, loadTodos, refreshShownNames } from './data.js';
import { paneKey } from './models.js';
import { filesPanels } from './files.js';
import { buildTopName, pollRecents, projectNameFor, renderRecents, renderToday, setTopTitle } from './shell.js';
import { projectOfTask, showView, taskOfProject } from './nav.js';
import { CAL_DOW, calPickDay } from './when.js';
import { refreshCals } from './calendar.js';
import { renderTodoView, showNewTodo } from './taskview.js';
import { showProjectSettings } from './project-settings.js';
import { hostSelValue } from './project.js';
import { paneSeat } from './term-attach.js';
// ---- task icons (provisional rule E) ---------------------------------------------------
// ONE icon slot per task row wherever a task is listed (the left bar, All tasks, the recents, the switcher): taskIcon(t[, node]) makes or
// updates it. A plain task: one SHAPE per state (data-shape; the colour follows the state too). An event: the calendar; a project (rule D):
// the folder; both take the state as colour and a tick when done. A task with a folder that is not a project: a small "has files" mark.
// A project whose session waits for the member (attention `asking`): a dot; `working`: a soft ring (data-att, paintTaskAtt on every minds poll).
// t = { id, state, kind ('task' | 'event'), is_project, folder }
export var TG = [['in_progress', 'In progress'], ['planned', 'Planned'], ['new', 'New'], ['backlog', 'Backlog'], ['done', 'Done'], ['archived', 'Archived']];
var TASK_SHAPES = { new: 'ring', planned: 'diamond', in_progress: 'play', backlog: 'pause', done: 'check', archived: 'box' };
var TI_SVG = {
	ring: '<circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" stroke-width="2"/>',
	diamond: '<path d="M8 2.2 13.8 8 8 13.8 2.2 8Z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>',
	play: '<path d="M4.5 2.8 13 8l-8.5 5.2Z" fill="currentColor"/>',
	pause: '<rect x="3.5" y="3" width="3.2" height="10" rx="1" fill="currentColor"/><rect x="9.3" y="3" width="3.2" height="10" rx="1" fill="currentColor"/>',
	check: '<path d="M2.8 8.6l3.4 3.4L13.2 4.6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>',
	box: '<rect x="2" y="2.8" width="12" height="3.6" rx="1" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M3.2 6.4v6.4h9.6V6.4M6.4 9.2h3.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
	event: '<rect x="2" y="3" width="12" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M2 6.6h12M5.4 1.6v3M10.6 1.6v3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
	eventTick: '<path d="M5.4 10.2l1.8 1.8 3.6-3.6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
	project: '<path d="M1.5 4.2a1 1 0 0 1 1-1h3.6l1.6 1.6h5.8a1 1 0 0 1 1 1v6.9a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1Z" fill="currentColor"/>',
	projectTick: '<path d="M5.4 9.3l1.8 1.8 3.6-3.6" fill="none" stroke="var(--panel)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>'
};
function taskStateLabel(st) { var g = TG.filter(function (x) { return x[0] === st; })[0]; return g ? g[1] : st; }
// The attention of the folder task's session: 'asking' (waiting for the member), 'working', or ''.
function taskAtt(t) {
	if (!t || !t.folder) return '';
	var p = projectOfTask(t.id), m = p ? mindForItem('project', p.id) : null;
	return m && (m.state === 'asking' || m.state === 'working') ? m.state : '';
}
export function taskIcon(t, node) {
	var n = node || el('span', 'bp-ti');
	var st = t.state || 'new', kind = t.kind === 'event' ? 'event' : t.is_project ? 'project' : 'task';
	var shape = kind === 'task' ? (TASK_SHAPES[st] || 'ring') : kind, files = kind === 'task' && !!t.folder;
	var sig = shape + '|' + st + '|' + (files ? 'f' : '');
	if (n._sig !== sig) {
		n._sig = sig;
		n.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">' + TI_SVG[shape] +
			(st === 'done' && kind === 'event' ? TI_SVG.eventTick : st === 'done' && kind === 'project' ? TI_SVG.projectTick : '') + '</svg>' +
			(files ? '<span class="bp-ti-files" aria-hidden="true"></span>' : '');
		n.setAttribute('data-shape', shape); n.setAttribute('data-state', st); n.setAttribute('data-kind', kind);
		n.setAttribute('data-files', files ? '1' : '0');
		n.title = (kind === 'project' ? 'Project · ' : kind === 'event' ? 'Event · ' : '') + taskStateLabel(st) + (files ? ' · has files' : '');
	}
	n._t = t; n.setAttribute('data-tid', String(t.id));
	var att = taskAtt(t);
	if ((n.getAttribute('data-att') || '') !== att) { if (att) n.setAttribute('data-att', att); else n.removeAttribute('data-att'); }
	return n;
}
export function paintTaskAtt() { // every minds poll: the session marks on the icons of tasks with a folder
	Array.prototype.forEach.call(document.querySelectorAll('.bp-ti[data-tid]'), function (n) { if (n._t && n._t.folder) taskIcon(n._t, n); });
}
// The rows of tasks by id (GET todo/rows): state, kind, folder, for the icons of the recents. Cached for the page; refreshed with loadTodos.
export var taskRowCache = {};
export function loadTaskRows(ids) {
	ids = ids.filter(function (x) { return x > 0; });
	if (!ids.length) return Promise.resolve();
	return api('GET', BP + 'todo/rows?ids=' + ids.join(',')).then(function (r) { (r.rows || []).forEach(function (x) { taskRowCache[x.id] = x; }); }).catch(function () {});
}
function shortDay(d) { return d ? d.slice(5, 7) + '/' + d.slice(8, 10) : ''; }
function openTaskRow(t) { showView('todo', t.id); } // a task with a folder opens as one view with its session half (showView converts)

// ---- left: the TASKS section (owner 2026-12-21: RECENT and TASKS are one section with a switch Recent | Tree) ---------------------------
// Recent = what RECENT listed (renderRecents, #bp-recents). Tree = the top-level open tasks (#bp-ltree), expandable (lazy: GET todo/tree per
// parent), a count of open children, the first LT_FEW children of a task and "N more…" (All tasks, opened on that task), and "Show finished and
// archived" at the end (All tasks with those filters). The mode and the open rows are remembered per device. Rows are keyed by id and kept.
var LT_FEW = 5;
export var lt = { kids: {}, totals: {}, rows: {}, open: null, seq: 0 };
function ltMode() { try { return localStorage.getItem('bp_ltasks_mode') === 'tree' ? 'tree' : 'recent'; } catch (e) { return 'recent'; } }
function ltOpen() { if (!lt.open) { try { lt.open = JSON.parse(localStorage.getItem('bp_ltree_open') || '{}') || {}; } catch (e) { lt.open = {}; } } return lt.open; }
function ltSaveOpen() { try { localStorage.setItem('bp_ltree_open', JSON.stringify(lt.open)); } catch (e) {} }
export function paintTasksMode() {
	var m = ltMode(), rec = lt.recBox || document.getElementById('bp-recents'), tr = lt.treeBox || document.getElementById('bp-ltree'); // the boxes may not be in the page yet (the shell is built first)
	if (rec) rec.hidden = m !== 'recent';
	if (tr) tr.hidden = m !== 'tree';
	(lt.swBtns || []).forEach(function (b) { var on = b.getAttribute('data-mode') === m; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); });
	if (m === 'tree') loadLeftTree(); else renderRecents();
}
export function buildTasksHead(fold) {
	var sw = el('span', 'bp-tsw'); sw.setAttribute('role', 'group'); sw.setAttribute('aria-label', 'Show'); lt.swBtns = [];
	[['recent', 'Recent'], ['tree', 'Tree']].forEach(function (o) {
		var b = el('button', 'bp-tsw-btn', o[1]); b.type = 'button'; b.setAttribute('data-mode', o[0]);
		b.addEventListener('click', function () { try { localStorage.setItem('bp_ltasks_mode', o[0]); } catch (e) {} paintTasksMode(); });
		sw.appendChild(b); lt.swBtns.push(b);
	});
	var all = el('button', 'bp-tall', 'All'); all.type = 'button'; all.title = 'All tasks: the whole tree, to move, rename and tidy up';
	all.addEventListener('click', function () { showView('tasks', 0); });
	fold.extra.classList.add('bp-tasks-x'); fold.extra.appendChild(sw); fold.extra.appendChild(all);
}
function ltLoad(pid) {
	return api('GET', BP + 'todo/tree?parent=' + pid + '&limit=' + (pid ? LT_FEW : 200)).then(function (r) {
		lt.kids[pid] = r.rows || []; lt.totals[pid] = r.total || 0;
	}).catch(function (e) { if (pid && e && /No such task/.test(e.message || '')) { delete ltOpen()[pid]; ltSaveOpen(); } });
}
function loadLeftTree() {
	if (ltMode() !== 'tree' || !(lt.treeBox || document.getElementById('bp-ltree'))) return Promise.resolve();
	var seq = ++lt.seq, open = ltOpen();
	return ltLoad(0).then(function () {
		// the open rows that are in view: one request each (a closed parent's children are not asked for)
		var want = [];
		(function walk(pid) { (lt.kids[pid] || []).forEach(function (t) { if (open[t.id] && t.has_children) want.push(t.id); }); })(0);
		return Promise.all(want.map(ltLoad)).then(function () {
			var more = [];
			want.forEach(function (pid) { (lt.kids[pid] || []).forEach(function (t) { if (open[t.id] && t.has_children && !lt.kids[t.id]) more.push(t.id); }); });
			return Promise.all(more.map(ltLoad));
		});
	}).then(function () { if (seq === lt.seq) renderLeftTree(); });
}
function ltRow(key) {
	var r = lt.rows[key]; if (r) return r;
	r = lt.rows[key] = el('div', 'bp-lt-row'); r.setAttribute('role', 'treeitem'); r.tabIndex = 0;
	r._car = el('button', 'bp-lt-car'); r._car.type = 'button'; r._car.tabIndex = -1;
	r._ico = el('span', 'bp-ti'); r._t = el('span', 'bp-lt-title'); r._n = el('span', 'bp-lt-n');
	r.appendChild(r._car); r.appendChild(r._ico); r.appendChild(r._t); r.appendChild(r._n);
	r._car.addEventListener('click', function (e) {
		e.stopPropagation(); var t = r._task; if (!t || !t.has_children) return;
		var open = ltOpen(); if (open[t.id]) delete open[t.id]; else open[t.id] = 1; ltSaveOpen();
		if (open[t.id] && !lt.kids[t.id]) ltLoad(t.id).then(renderLeftTree); else renderLeftTree();
	});
	r.addEventListener('click', function () { if (r._more) showView('tasks', 0, { focus: r._more }); else if (r._task) openTaskRow(r._task); });
	r.addEventListener('keydown', function (e) {
		if (e.key === 'Enter') { e.preventDefault(); r.click(); }
		else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && r._task && r._task.has_children && (!!ltOpen()[r._task.id]) !== (e.key === 'ArrowRight')) { e.preventDefault(); r._car.click(); }
		else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); var s = e.key === 'ArrowDown' ? r.nextElementSibling : r.previousElementSibling; while (s && !s.classList.contains('bp-lt-row')) s = e.key === 'ArrowDown' ? s.nextElementSibling : s.previousElementSibling; if (s) s.focus(); }
	});
	return r;
}
function renderLeftTree() {
	var box = lt.treeBox || document.getElementById('bp-ltree'); if (!box) return;
	var open = ltOpen(), order = [], keep = {};
	function walk(pid, depth) {
		(lt.kids[pid] || []).forEach(function (t) {
			var r = ltRow(t.id); keep[t.id] = 1; order.push(r);
			r._task = t; r._more = 0;
			r.style.paddingLeft = (4 + depth * 14) + 'px';
			var isOpen = !!open[t.id] && t.has_children;
			var car = t.has_children ? (isOpen ? '▾' : '▸') : '';
			if (r._car.textContent !== car) r._car.textContent = car;
			r._car.setAttribute('aria-label', t.has_children ? (isOpen ? 'Fold' : 'Unfold') : '');
			r._car.style.visibility = t.has_children ? '' : 'hidden';
			if (t.has_children) r.setAttribute('aria-expanded', isOpen ? 'true' : 'false'); else r.removeAttribute('aria-expanded');
			taskIcon(t, r._ico);
			var ttl = t.title || '(untitled)'; if (r._t.textContent !== ttl) r._t.textContent = ttl;
			var n = t.open_children ? String(t.open_children) : (t.day && t.state !== 'in_progress' ? shortDay(t.day) : '');
			if (r._n.textContent !== n) r._n.textContent = n;
			r.title = ttl + (t.folder ? '\n' + t.folder : '');
			r.classList.toggle('sel', state.view.type === 'todo' ? String(state.view.id) === String(t.id) : state.view.type === 'project' && (projectOfTask(t.id) || {}).id === state.view.id);
			if (isOpen && lt.kids[t.id]) walk(t.id, depth + 1);
		});
		var rest = pid ? (lt.totals[pid] || 0) - (lt.kids[pid] || []).length : 0;
		if (rest > 0) {
			var k = 'more:' + pid, m = ltRow(k); keep[k] = 1; order.push(m);
			m._task = null; m._more = pid; m.classList.add('bp-lt-more'); m.style.paddingLeft = (4 + depth * 14) + 'px';
			m._car.style.visibility = 'hidden'; m._ico.style.display = 'none';
			var tx = rest + ' more…'; if (m._t.textContent !== tx) m._t.textContent = tx;
			m.title = 'Open All tasks on this one'; m._n.textContent = '';
		}
	}
	walk(0, 0);
	var endK = 'end', end = lt.rows[endK];
	if (!end) {
		end = lt.rows[endK] = el('button', 'bp-lt-end', 'Show finished and archived'); end.type = 'button';
		end.addEventListener('click', function () { showView('tasks', 0, { filters: ['finished', 'archived'] }); });
	}
	keep[endK] = 1;
	var empty = lt.rows.empty || (lt.rows.empty = el('div', 'bp-recents-empty', 'No open tasks.'));
	if (!(lt.kids[0] || []).length) { keep.empty = 1; order.unshift(empty); }
	order.push(end);
	var ref = box.firstChild;
	order.forEach(function (n) { if (n === ref) ref = ref.nextSibling; else box.insertBefore(n, ref); });
	Object.keys(lt.rows).forEach(function (k) { if (!keep[k]) { var n = lt.rows[k]; if (n.parentNode) n.parentNode.removeChild(n); if (k !== 'end' && k !== 'empty') delete lt.rows[k]; } });
}
export function loadTaskStates() { // every reload of the tasks (loadTodos): the left tree, the recents' icons and an open All tasks view follow
	loadLeftTree();
	var ids = Object.keys(taskRowCache); taskRowCache = {};
	if (ids.length) loadTaskRows(ids.map(Number)).then(function () { if (ltMode() === 'recent') renderRecents(); });
	if (AT && AT.box && AT.box.isConnected) atRefresh();
}
function renderTaskStates() { renderLeftTree(); }

// ---- All tasks (view type 'tasks', owner 2026-12-21: a complete tree of all tasks with move, rename etc.; it replaces managing the project list)
// The table: Task, State, Day, Files, actions. Children are loaded when a row opens
// (GET todo/tree, 200 at a time with "N more…"); the filters Open / With files / Finished / Archived are toggles (the union shows); a find over
// titles (GET todo/find) lists the matches with the tasks above them. Rows are keyed by id and updated in place: a change repaints the rows it
// touches and never rebuilds the table. Keyboard (the table has focus): ↑ ↓ select, ← → fold and unfold, Alt+arrows move as in the steps list,
// Space ticks the row, Enter opens it, F2 renames, Delete puts it in the trash. A drag moves a row; the line shows where and at which level
// (touch: hold 400 ms first). Ticked rows get the bar at the bottom: Move to…, Set day, Finish, Archive, Delete (POST todo/bulk, all or nothing).
// A move that takes folders along (lib/folderMove.js) needs the member's word: the server answers 409 bp_move_files with `ask` (the member's
// "Always ask", on by default, stored on the server). send(moveFiles) makes the request; with ask on, the dialog with the fixed wording comes
// first; unticking "Always ask" and pressing Move stops the asking for every later move (PUT todo/move-ask). Resolves the answer, or
// MOVE_CANCELLED when the member pressed Cancel (nothing was changed). send(false) asks; send(folders) moves, with the list the server
// answered (and the dialog showed) sent back as `folders`: the server refuses (bp_move_changed) when its fresh list differs.
export var MOVE_CANCELLED = { cancelled: true };
export function withMoveWord(send) {
	var snap = moveSnapshot(); // what the open view holds, BEFORE the move closes its session
	return ownMove(send(false)).catch(function (e) {
		if (!(e && e.status === 409 && e.data && e.data.code === 'bp_move_files')) throw e;
		var folders = e.data.folders || [];
		if (!e.data.ask) return ownMove(send(folders));
		return confirmMoveFiles(folders, e.data.tasks).then(function (c) {
			if (!c) return MOVE_CANCELLED;
			if (!c.always) api('PUT', BP + 'todo/move-ask', { ask: false }).catch(function () {});
			return ownMove(send(folders));
		});
	}).then(function (res) {
		if (res && res !== MOVE_CANCELLED && res.moved && res.moved.length) followMove(snap, res.moved, res.closed); // every route that takes folders along answers `moved`
		if (res && res !== MOVE_CANCELLED && res.warnings && res.warnings.length) toast(res.warnings.join(' ')); // what the move could not carry (Claude's memory that stayed with another folder ...), in the member's words
		return res;
	});
}
// A move or rename that took folders along closed the sessions in them (mam-ops stop_sessions_info) and changed their paths. What the page holds
// by the old path follows here, in place (no rebuild of the view): the open task's path, the Recent row and the stored last view, the Files panel,
// the remembered per-path choices, and its session pane, which starts again in the new folder. The server's answer says which sessions it closed
// (`closed`: {name, seat, rel, convo}); ONLY the one of the shown seat in this very folder is started again, inside the conversation it was
// writing (`--resume <convo>`: the transcripts moved with the folder). A task with no such session shows what a task with no session shows.
// The view's own object (`termBox._proj`) is the one that is updated: state.projects is replaced by every loadProjects().
var CONVO_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function moveSnapshot() {
	var v = state.view; if (v.type !== 'project') return null;
	var tb = document.querySelector('.td-sess-term');
	var p = tb && tb._proj && String(tb._proj.id) === String(v.id) ? tb._proj : state.projects.filter(function (q) { return String(q.id) === String(v.id); })[0];
	return p && p.path ? { proj: p, path: p.path, seat: paneSeat(p), host: hostSelValue() } : null;
}
function movedPath(path, moved) { // the new place of `path`: under the deepest moved folder that holds it
	var best = null;
	moved.forEach(function (m) { if ((path === m.from || path.indexOf(m.from + '/') === 0) && (!best || m.from.length > best.from.length)) best = m; });
	return best ? best.to + path.slice(best.from.length) : '';
}
function copyPathKeys(was, np, host) { // the per-path choices the page keeps follow the folder (the old ones stay: harmless)
	var keys = ['bp_startmodel:', 'bp_seat:', 'bp_files_open:', 'bp_files_w:', 'bp_files_view:', 'bp_files_types:'].map(function (k) { return [k + was, k + np]; });
	keys.push([paneKey(host || 'sandbox', was), paneKey(host || 'sandbox', np)]);
	keys.forEach(function (k) { try { var v = localStorage.getItem(k[0]); if (v !== null) localStorage.setItem(k[1], v); } catch (e) {} });
	try { var h = sessionStorage.getItem('bp_host:' + was); if (h !== null) sessionStorage.setItem('bp_host:' + np, h); } catch (e) {}
}
function followMove(snap, moved, closed) {
	if (moved && moved.length) toast(moved.length === 1 ? 'Folder ' + moved[0].from + ' \u2192 ' + moved[0].to : moved.length + ' folders moved.'); // the folder as it is now: a name that was taken carries its suffix
	var np = snap ? movedPath(snap.path, moved) : '';
	if (np && state.view.type === 'project' && String(state.view.id) === String(snap.proj.id)) {
		var proj = snap.proj, was = proj.path;
		var ran = (closed || []).filter(function (c) { return c && c.seat === snap.seat && c.rel === was; })[0]; // a session of THIS pane was closed
		copyPathKeys(was, np, snap.host);
		proj.path = np; if (proj.full_path) proj.full_path = np; // the open view's closures read it
		state.view.title = proj.name || np; // the project's name, not its folder
		renderRecents();
		var fp = filesPanels[was]; if (fp) { delete filesPanels[was]; filesPanels[np] = fp; fp.repath(); } // only the Files panel is built again
		var tb = document.querySelector('.td-sess-term');
		if (tb && tb._remount) tb._remount(!!ran, ran && CONVO_RE.test(ran.convo || '') ? ran.convo : '');
	}
	pollRecents(); // the server's list names the new folders (the stored titles followed the move)
}
// The folder of the open task moved in ANOTHER tab or on another device (the cross-tab sync, revSeen in data.js: the tab that made the move
// follows it from the server's answer, above). This tab learns the new path from the project list and follows the move the same way (followMove:
// the view's path, the remembered choices, Recent, the Files panel, the session pane), with ONE difference: it starts no session by itself. It
// did not make the move, it may be in the background, and the tab that did restarts the closed session; the pane here is drawn again for the new
// folder and shows that session when it runs, else its start button, which now starts in the new folder (it started in the old one, which the
// workspace then made again, empty). While a move of THIS tab is on its way the answer of that move is what the tab follows (it names the
// closed session to start again): a sync that arrives then is put off until the answer is in.
var moveBusy = 0, moveMissed = false;
function ownMove(p) {
	moveBusy++;
	function over() { moveBusy--; if (!moveBusy && moveMissed) { moveMissed = false; setTimeout(followMoveElsewhere, 0); } } // after followMove of the answer
	return p.then(function (v) { over(); return v; }, function (e) { over(); throw e; });
}
export function followMoveElsewhere() {
	var snap = moveSnapshot(); if (!snap) return false;
	if (moveBusy) { moveMissed = true; return true; }
	loadProjects().then(function () {
		renderRecents(); // a shown name that carries a renamed parent (refreshShownNames)
		if (moveBusy) { moveMissed = true; return; }
		var now = state.projects.filter(function (q) { return String(q.id) === String(snap.proj.id); })[0];
		if (!now || !now.path || snap.proj.path !== snap.path || now.path === snap.path) return; // gone from the list, followed meanwhile, or where it was
		if (now.name) snap.proj.name = now.name;
		followMove(snap, [{ from: snap.path, to: now.path }], []);
	});
	return true;
}
function confirmMoveFiles(folders, tasks) {
	return new Promise(function (done) {
		var m = calModal('Move files', 'bp-movefiles'), out = null;
		// the task(s) the member is renaming or moving, by title, above the folders (owner 2026-12-22); else the tasks the folders belong to
		var names = (tasks && tasks.length ? tasks : []).filter(function (t, i, a) { return t && a.indexOf(t) === i; });
		if (names.length) m.modal.appendChild(el('p', 'bp-movefiles-n', names.slice(0, 3).map(function (t) { return '\u201c' + t + '\u201d'; }).join(', ') + (names.length > 3 ? ' and ' + (names.length - 3) + ' more' : '')));
		m.modal.appendChild(el('p', 'bp-movefiles-t', 'Are you sure? Any running session will be closed and files will be moved.'));
		if (folders.length) { var ul = el('ul', 'bp-movefiles-list'); folders.slice(0, 6).forEach(function (f) { ul.appendChild(el('li', null, f.from + ' → ' + f.to)); }); if (folders.length > 6) ul.appendChild(el('li', null, '… ' + (folders.length - 6) + ' more')); m.modal.appendChild(ul); }
		var lab = el('label', 'bp-movefiles-ask'), cb = el('input'); cb.type = 'checkbox'; cb.checked = true; cb.className = 'bp-movefiles-cb';
		lab.appendChild(cb); lab.appendChild(document.createTextNode(' Always ask')); m.modal.appendChild(lab);
		var row = el('div', 'bp-movefiles-btns'), can = el('button', 'bp-ask-btn bp-movefiles-cancel', 'Cancel'), go = el('button', 'bp-ask-btn bp-movefiles-go', 'Move');
		can.type = go.type = 'button'; row.appendChild(can); row.appendChild(go); m.modal.appendChild(row);
		var close0 = m.close; m.close = function () { close0(); done(out); };
		can.addEventListener('click', function () { m.close(); });
		go.addEventListener('click', function () { out = { always: cb.checked }; m.close(); });
		setTimeout(function () { go.focus(); }, 0);
	});
}
var AT = null;
var AT_FILTERS = [['open', 'Open'], ['files', 'With files'], ['finished', 'Finished'], ['archived', 'Archived']];
var AT_PAGE = 200, AT_INDENT = 20;
function atFiltersSaved() { try { var f = JSON.parse(localStorage.getItem('bp_at_filters') || 'null'); if (Array.isArray(f) && f.length) return f; } catch (e) {} return ['open']; }
export function renderAllTasks(box) {
	var t0 = performance.now();
	box.classList.add('bp-right--fill');
	setTopTitle(buildTopName(el('button', 'bp-top-name-txt', 'All tasks')));
	var v = state.view;
	var at = AT = { box: box, filters: (v.filters && v.filters.length ? v.filters : atFiltersSaved()).slice(), q: '', matches: null, nodes: {}, kids: {}, totals: {}, open: {}, sel: 0, checked: {}, rows: {}, seq: 0, list: [], focus: v.focus || 0, t0: t0, firstMs: 0 };
	var pane = el('div', 'bp-at'); pane.id = 'bp-at';
	var head = el('div', 'bp-at-head');
	head.appendChild(el('h2', 'bp-at-h', 'All tasks'));
	var find = el('input', 'bp-at-find'); find.type = 'search'; find.placeholder = 'Find a task…'; find.setAttribute('aria-label', 'Find a task');
	find.setAttribute('autocapitalize', 'off'); find.setAttribute('autocorrect', 'off'); find.spellcheck = false;
	head.appendChild(find);
	var chips = el('div', 'bp-at-chips'); chips.setAttribute('role', 'group'); chips.setAttribute('aria-label', 'Show');
	AT_FILTERS.forEach(function (f) {
		var c = el('button', 'bp-at-chip', f[1]); c.type = 'button'; c.setAttribute('data-filter', f[0]);
		c.addEventListener('click', function () {
			var i = at.filters.indexOf(f[0]);
			if (i >= 0) { if (at.filters.length === 1) return; at.filters.splice(i, 1); } else at.filters.push(f[0]);
			try { localStorage.setItem('bp_at_filters', JSON.stringify(at.filters)); } catch (e) {}
			paintChips(); at.kids = {}; at.totals = {}; atRefresh();
		});
		chips.appendChild(c);
	});
	function paintChips() { Array.prototype.forEach.call(chips.children, function (c) { var on = at.filters.indexOf(c.getAttribute('data-filter')) >= 0; c.classList.toggle('on', on); c.setAttribute('aria-pressed', on ? 'true' : 'false'); }); }
	paintChips();
	head.appendChild(chips);
	var newB = el('button', 'bp-ask-btn bp-at-new', '+ New task'); newB.type = 'button';
	newB.addEventListener('click', function () { showNewTodo(); });
	head.appendChild(newB);
	pane.appendChild(head);
	var table = el('div', 'bp-at-table');
	var hrow = el('div', 'bp-at-hrow');
	['', 'Task', 'State', 'Day', 'Files', ''].forEach(function (h, i) { hrow.appendChild(el('span', 'bp-at-hc bp-at-c' + i, h)); });
	table.appendChild(hrow);
	var body = el('div', 'bp-at-body'); body.tabIndex = 0; body.setAttribute('role', 'treegrid'); body.setAttribute('aria-label', 'All tasks');
	table.appendChild(body); pane.appendChild(table);
	var bar = el('div', 'bp-at-bulk'); bar.hidden = true; bar.setAttribute('role', 'toolbar'); bar.setAttribute('aria-label', 'Selected tasks');
	var barN = el('span', 'bp-at-bulk-n'); bar.appendChild(barN);
	[['Move to…', function () { atPickParent('Move ' + atCheckedIds().length + ' to…').then(function (p) { if (p !== null) atBulk('move', { parent: p }); }); }],
		['Set day', function () { calPickDay('', '', '').then(function (r) { if (r && r.date) atBulk('day', { date: r.date }); }); }],
		['Finish', function () { atBulk('finish'); }], ['Archive', function () { atBulk('archive'); }], ['Delete', function () { atBulk('delete'); }, true]
	].forEach(function (a) { var b = el('button', 'bp-at-bulk-btn' + (a[2] ? ' danger' : ''), a[0]); b.type = 'button'; b.addEventListener('click', a[1]); bar.appendChild(b); });
	pane.appendChild(bar);
	box.appendChild(pane);
	at.body = body; at.bar = bar; at.barN = barN; at.pane = pane; at.find = find;
	// narrow: the Day and Files columns leave first (what fits, never a guessed width)
	if (typeof ResizeObserver !== 'undefined') { var ro = new ResizeObserver(function () { pane.classList.toggle('bp-at-narrow', pane.clientWidth < 700); pane.classList.toggle('bp-at-tiny', pane.clientWidth < 460); }); ro.observe(pane); at.ro = ro; }
	var findT = 0;
	find.addEventListener('input', function () {
		clearTimeout(findT);
		var qq = find.value.trim();
		findT = setTimeout(function () {
			at.q = qq;
			if (!qq) { at.matches = null; atPaint(); return; }
			var s = ++at.seq;
			api('GET', BP + 'todo/find?q=' + encodeURIComponent(qq) + '&filter=' + at.filters.join(',')).then(function (r) {
				if (s !== at.seq || at.q !== qq) return;
				at.matches = r.matches || []; (r.matches || []).forEach(function (m) { at.nodes[m.id] = m; }); atPaint();
				if (at.matches.length) atSelect(at.matches[0].id);
			}).catch(function (e) { toast(e.message, true); });
		}, 200);
	});
	find.addEventListener('keydown', function (e) {
		if (e.key === 'Escape' && find.value) { e.preventDefault(); e.stopPropagation(); find.value = ''; at.q = ''; at.matches = null; atPaint(); }
		else if (e.key === 'ArrowDown' || e.key === 'Enter') { if (at.list.length) { e.preventDefault(); body.focus(); if (e.key === 'Enter' && at.sel) atOpen(at.sel); } }
	});
	body.addEventListener('keydown', atKey);
	atWireDrag(at);
	var first = at.focus ? atReveal(at.focus) : atLoadKids(0);
	first.then(function () { at.firstMs = Math.round(performance.now() - t0); window.__atFirstMs = at.firstMs; if (!at.focus) body.focus({ preventScroll: true }); });
}
function atCheckedIds() { return Object.keys(AT ? AT.checked : {}).map(Number); }
function atLoadKids(pid, more) {
	var at = AT; if (!at) return Promise.resolve();
	var off = more ? (at.kids[pid] || []).length : 0;
	return api('GET', BP + 'todo/tree?parent=' + pid + '&filter=' + at.filters.join(',') + '&offset=' + off + '&limit=' + AT_PAGE).then(function (r) {
		if (AT !== at) return r;
		(r.rows || []).forEach(function (x) { at.nodes[x.id] = x; });
		var ids = (r.rows || []).map(function (x) { return x.id; });
		at.kids[pid] = more ? (at.kids[pid] || []).concat(ids) : ids; at.totals[pid] = r.total || 0;
		atPaint();
		return r;
	}).catch(function (e) { if (pid && AT === at) { delete at.open[pid]; delete at.kids[pid]; atPaint(); } else toast(e.message, true); });
}
// Open the tree down to `id` (its ancestors from GET todo/tree's chain) and select it.
function atReveal(id) {
	var at = AT;
	return api('GET', BP + 'todo/tree?parent=' + id + '&filter=' + at.filters.join(',') + '&limit=1').then(function (r) {
		var chain = (r.chain || []).map(function (c) { return c.id; });
		return atLoadKids(0).then(function () {
			return chain.reduce(function (p, cid) { return p.then(function () { at.open[cid] = true; return at.kids[cid] ? null : atLoadKids(cid); }); }, Promise.resolve());
		}).then(function () { atSelect(id, true); at.body.focus({ preventScroll: true }); });
	}).catch(function () { return atLoadKids(0); });
}
// Everything in view again (another tab changed something, a filter changed, a bulk action): the top level and each open row, then one paint.
function atRefresh() {
	var at = AT; if (!at) return Promise.resolve();
	var want = [0].concat(Object.keys(at.open).filter(function (k) { return at.open[k]; }).map(Number));
	var seq = ++at.seq;
	return Promise.all(want.map(function (pid) {
		return api('GET', BP + 'todo/tree?parent=' + pid + '&filter=' + at.filters.join(',') + '&limit=' + Math.max(AT_PAGE, (at.kids[pid] || []).length)).then(function (r) { return [pid, r]; }, function () { return [pid, null]; });
	})).then(function (res) {
		if (AT !== at || seq !== at.seq) return;
		res.forEach(function (x) {
			if (!x[1]) { delete at.kids[x[0]]; delete at.open[x[0]]; return; }
			(x[1].rows || []).forEach(function (n) { at.nodes[n.id] = n; });
			at.kids[x[0]] = (x[1].rows || []).map(function (n) { return n.id; }); at.totals[x[0]] = x[1].total || 0;
		});
		Object.keys(at.checked).forEach(function (k) { if (!atVisible(+k)) delete at.checked[k]; });
		atPaint();
	});
}
function atVisible(id) { var at = AT; for (var k in at.kids) if (at.kids[k].indexOf(id) >= 0) return true; return false; }
function atParentOf(id) { var n = AT.nodes[id]; return n ? (n.parent || 0) : 0; }
function atUnder(id, anc) { for (var p = atParentOf(id), i = 0; p && i < 64; p = atParentOf(p), i++) if (p === anc) return true; return false; }
// The rows in view, in order: [{key, id, depth}] (a "N more…" row has more = its parent).
function atWalk() {
	var at = AT, out = [];
	if (at.matches) { at.matches.forEach(function (m) { out.push({ key: 'f' + m.id, id: m.id, depth: 0, path: m.path }); }); return out; }
	(function walk(pid, depth) {
		(at.kids[pid] || []).forEach(function (id) {
			out.push({ key: String(id), id: id, depth: depth });
			if (at.open[id] && at.kids[id]) walk(id, depth + 1);
		});
		if ((at.totals[pid] || 0) > (at.kids[pid] || []).length) out.push({ key: 'm' + pid, more: pid, depth: depth });
	})(0, 0);
	return out;
}
function atRowEl(key) {
	var at = AT, r = at.rows[key]; if (r) return r;
	r = at.rows[key] = el('div', 'bp-at-row'); r.setAttribute('role', 'row');
	var cb = el('input', 'bp-at-cb'); cb.type = 'checkbox'; cb.tabIndex = -1; cb.setAttribute('aria-label', 'Select');
	var cell = el('span', 'bp-at-c1 bp-at-task');
	var car = el('button', 'bp-at-car'); car.type = 'button'; car.tabIndex = -1;
	var ico = el('span', 'bp-ti'), ttl = el('span', 'bp-at-title'), path = el('span', 'bp-at-path');
	cell.appendChild(car); cell.appendChild(ico); cell.appendChild(path); cell.appendChild(ttl);
	var stc = el('span', 'bp-at-c2 bp-at-state'), dot = el('span', 'bp-at-dot'), stl = el('span', 'bp-at-stl'); stc.appendChild(dot); stc.appendChild(stl);
	var day = el('span', 'bp-at-c3 bp-at-day'), files = el('span', 'bp-at-c4 bp-at-files');
	var acts = el('span', 'bp-at-c5 bp-at-acts'), gear = el('button', 'bp-at-gear', '⚙'), more = el('button', 'bp-at-more', '⋯');
	gear.type = more.type = 'button'; gear.tabIndex = more.tabIndex = -1; gear.title = 'Folder settings: second seat, email, web search, repository'; more.title = 'More';
	more.setAttribute('aria-label', 'Actions'); gear.setAttribute('aria-label', 'Folder settings');
	acts.appendChild(gear); acts.appendChild(more);
	[cb, cell, stc, day, files, acts].forEach(function (n) { r.appendChild(n); });
	r._cb = cb; r._car = car; r._ico = ico; r._ttl = ttl; r._path = path; r._dot = dot; r._stl = stl; r._day = day; r._files = files; r._gear = gear; r._more = more; r._cell = cell;
	cb.addEventListener('click', function (e) { e.stopPropagation(); if (r._id) atCheck(r._id, cb.checked); });
	car.addEventListener('click', function (e) { e.stopPropagation(); if (r._id) atToggle(r._id); });
	gear.addEventListener('click', function (e) { e.stopPropagation(); var n = AT.nodes[r._id]; if (n && n.folder) showProjectSettings({ path: n.folder, name: n.title || projectNameFor(n.folder) }); });
	more.addEventListener('click', function (e) { e.stopPropagation(); if (r._id) { atSelect(r._id); atMenu(more, r._id); } });
	r.addEventListener('click', function (e) {
		if (r._moreOf !== undefined) { atLoadKids(r._moreOf, true); return; }
		if (!r._id || e.target.closest('.bp-at-rename')) return;
		atSelect(r._id); AT.body.focus({ preventScroll: true });
	});
	r.addEventListener('dblclick', function (e) { if (r._id && !e.target.closest('button, input')) atRename(r._id); });
	return r;
}
function atPaintRow(r, e) {
	var at = AT;
	if (e.more !== undefined) {
		r._id = 0; r._moreOf = e.more; r.classList.add('bp-at-morerow');
		var tx = ((at.totals[e.more] || 0) - (at.kids[e.more] || []).length) + ' more…';
		if (r._ttl.textContent !== tx) r._ttl.textContent = tx;
		r._cell.style.paddingLeft = (e.depth * AT_INDENT + 22) + 'px';
		r._cb.style.visibility = 'hidden'; r._car.style.visibility = 'hidden'; r._ico.style.display = 'none'; r._acts && (r._acts.style.display = 'none');
		r._gear.hidden = r._more.hidden = true;
		return;
	}
	var n = at.nodes[e.id]; if (!n) return;
	r._id = e.id; r._moreOf = undefined; r.setAttribute('data-id', String(e.id)); r.setAttribute('data-depth', String(e.depth));
	r.setAttribute('aria-level', String(e.depth + 1));
	var isOpen = !!at.open[e.id] && n.has_children && !at.matches;
	if (n.has_children && !at.matches) r.setAttribute('aria-expanded', isOpen ? 'true' : 'false'); else r.removeAttribute('aria-expanded');
	r._cell.style.paddingLeft = (e.depth * AT_INDENT) + 'px';
	var car = n.has_children && !at.matches ? (isOpen ? '▾' : '▸') : '';
	if (r._car.textContent !== car) r._car.textContent = car;
	r._car.style.visibility = car ? '' : 'hidden';
	r._car.setAttribute('aria-label', car ? (isOpen ? 'Fold' : 'Unfold') : '');
	taskIcon(n, r._ico);
	if (!r._editing) { var ttl = n.title || '(untitled)'; if (r._ttl.textContent !== ttl) r._ttl.textContent = ttl; }
	var pth = e.path && e.path.length ? e.path.map(function (p) { return p.title; }).join(' › ') + ' › ' : '';
	if (r._path.textContent !== pth) r._path.textContent = pth;
	var stl = taskStateLabel(n.state);
	if (r._stl.textContent !== stl) r._stl.textContent = stl;
	r._dot.setAttribute('data-state', n.state);
	var d = n.day ? calDayShort(n.day) : '';
	if (r._day.textContent !== d) r._day.textContent = d;
	if (r._files.textContent !== (n.folder || '')) { r._files.textContent = n.folder || ''; r._files.title = n.folder || ''; }
	r._gear.hidden = !n.folder; r._more.hidden = false;
	r.classList.toggle('bp-at-context', !!n.context);
	r.classList.toggle('sel', at.sel === e.id);
	var ck = !!at.checked[e.id];
	r.classList.toggle('checked', ck); if (r._cb.checked !== ck) r._cb.checked = ck;
	r.setAttribute('aria-selected', at.sel === e.id ? 'true' : 'false');
}
function calDayShort(ymd) { var a = String(ymd).split('-'), d = new Date(+a[0], +a[1] - 1, +a[2]); return CAL_DOW[d.getDay()] + ' ' + a[1] + '/' + a[2]; }
function atPaint() {
	var at = AT; if (!at || !at.body.isConnected) return;
	var list = at.list = atWalk(), keep = {}, ref = at.body.firstChild;
	list.forEach(function (e) {
		var r = atRowEl(e.key); keep[e.key] = 1; atPaintRow(r, e);
		if (r === ref) ref = ref.nextSibling; else at.body.insertBefore(r, ref);
	});
	Object.keys(at.rows).forEach(function (k) { if (!keep[k]) { var r = at.rows[k]; if (r.parentNode) r.parentNode.removeChild(r); delete at.rows[k]; } });
	var empty = at.empty || (at.empty = el('div', 'bp-at-empty'));
	empty.textContent = at.matches ? 'No task matches.' : 'Nothing here.';
	if (!list.length) { if (empty.parentNode !== at.body) at.body.appendChild(empty); } else if (empty.parentNode) empty.parentNode.removeChild(empty);
	var n = atCheckedIds().length;
	at.bar.hidden = !n; var bt = n + ' selected'; if (at.barN.textContent !== bt) at.barN.textContent = bt;
	at.pane.classList.toggle('bp-at-bulkon', !!n);
}
function atRowOf(id) { var at = AT; return at.rows[at.matches ? 'f' + id : String(id)]; }
function atSelect(id, scroll) {
	var at = AT, prev = at.rows[at.matches ? 'f' + at.sel : String(at.sel)];
	at.sel = id;
	if (prev) { prev.classList.remove('sel'); prev.setAttribute('aria-selected', 'false'); }
	var r = atRowOf(id); if (r) { r.classList.add('sel'); r.setAttribute('aria-selected', 'true'); if (r.scrollIntoView) r.scrollIntoView({ block: scroll ? 'center' : 'nearest' }); }
}
function atCheck(id, on) { var at = AT; if (on) at.checked[id] = 1; else delete at.checked[id]; var r = atRowOf(id); if (r) { r.classList.toggle('checked', !!on); r._cb.checked = !!on; } var n = atCheckedIds().length; at.bar.hidden = !n; at.barN.textContent = n + ' selected'; at.pane.classList.toggle('bp-at-bulkon', !!n); }
function atToggle(id, to) {
	var at = AT, n = at.nodes[id]; if (!n || !n.has_children || at.matches) return;
	var open = to === undefined ? !at.open[id] : to;
	if (open === !!at.open[id]) return;
	at.open[id] = open;
	if (open && !at.kids[id]) atLoadKids(id); else atPaint();
}
function atOpen(id) { var n = AT.nodes[id]; if (n) openTaskRow(n); }
function atKey(e) {
	var at = AT; if (!at || e.target !== at.body) return;
	var ids = at.list.filter(function (x) { return x.id; }).map(function (x) { return x.id; }), i = ids.indexOf(at.sel), id = at.sel, n = at.nodes[id];
	var k = e.key;
	if (e.altKey && /^Arrow/.test(k)) { e.preventDefault(); if (n && !at.matches) atKeyMove(id, k); return; }
	if (e.ctrlKey || e.metaKey) return;
	if (k === 'ArrowDown' || k === 'ArrowUp') { e.preventDefault(); if (!ids.length) return; i = i < 0 ? 0 : Math.max(0, Math.min(ids.length - 1, i + (k === 'ArrowDown' ? 1 : -1))); atSelect(ids[i]); return; }
	if (!n) return;
	if (k === 'ArrowRight') { e.preventDefault(); if (n.has_children && !at.open[id]) atToggle(id, true); else if (at.open[id] && at.kids[id] && at.kids[id][0]) atSelect(at.kids[id][0]); }
	else if (k === 'ArrowLeft') { e.preventDefault(); if (at.open[id] && n.has_children) atToggle(id, false); else if (n.parent && at.nodes[n.parent]) atSelect(n.parent); }
	else if (k === ' ') { e.preventDefault(); atCheck(id, !at.checked[id]); }
	else if (k === 'Enter') { e.preventDefault(); atOpen(id); }
	else if (k === 'F2') { e.preventDefault(); atRename(id); }
	else if (k === 'Delete') { e.preventDefault(); atDelete([id]); }
	else if (k === 'Escape' && atCheckedIds().length) { e.preventDefault(); at.checked = {}; atPaint(); }
}
// Alt+arrows, as in the steps list: up / down among the siblings, right = the last child of the row above, left = out, after the former parent.
function atKeyMove(id, k) {
	var at = AT, p = atParentOf(id), sib = at.kids[p] || [], i = sib.indexOf(id);
	if (i < 0) return;
	if (k === 'ArrowUp') { if (i > 0) atMove(id, p, sib[i - 1]); }
	else if (k === 'ArrowDown') { if (i < sib.length - 1) atMove(id, p, sib[i + 2] || null); }
	else if (k === 'ArrowRight') { if (i > 0) atMove(id, sib[i - 1], null); }
	else if (k === 'ArrowLeft') { if (p) { var gp = atParentOf(p), gs = at.kids[gp] || [], j = gs.indexOf(p); atMove(id, gp, j >= 0 && gs[j + 1] ? gs[j + 1] : null); } }
}
// Move one task: under `parent` (0 = the top level) before `before` (null = last). The two parents are read again and repainted in place.
function atMove(id, parent, before, isUndo) {
	var at = AT, from = atParentOf(id), t0 = performance.now();
	if (from === parent && before === id) return Promise.resolve();
	var sibs = at.kids[from || 0] || [], si = sibs.indexOf(id), oldNext = si >= 0 && si + 1 < sibs.length ? sibs[si + 1] : null; // where it was, for Undo
	return withMoveWord(function (mf) { return api('POST', BP + 'todo/' + id + '/move', Object.assign({ parent: parent || null, before: before || null }, mf ? { move_files: true, folders: mf } : {})); }).then(function (res) {
		if (res === MOVE_CANCELLED) return;
		if (parent) at.open[parent] = true;
		var ids = [from, parent].filter(function (x, j, a) { return a.indexOf(x) === j; });
		return Promise.all(ids.map(function (pid) { return atLoadKidsQuiet(pid); }).concat([atReloadRows([from, parent].filter(Boolean))])).then(function () {
			atPaint(); atSelect(id); at.body.focus({ preventScroll: true });
			window.__atMoveMs = Math.round(performance.now() - t0);
			if (res && res.moved && res.moved.length) loadProjects(); else refreshShownNames(); // the folders moved with it: the project list holds their paths
			loadTodos(true); renderRecents();
			// a drag or Alt+arrow that took no files along is undone with one click (a slip of the mouse); one that moved folders is not (it closed sessions)
			if (!isUndo && !(res && res.moved && res.moved.length) && AT === at) undoable('Task moved', function () { if (AT === at) return atMove(id, from, oldNext, true); return api('POST', BP + 'todo/' + id + '/move', { parent: from || null, before: oldNext || null }); }, 'todo:' + id);
		});
	}).catch(function (e) { toast(e.message, true); atRefresh(); });
}
function atLoadKidsQuiet(pid) {
	var at = AT;
	return api('GET', BP + 'todo/tree?parent=' + pid + '&filter=' + at.filters.join(',') + '&limit=' + Math.max(AT_PAGE, (at.kids[pid] || []).length + 1)).then(function (r) {
		(r.rows || []).forEach(function (x) { at.nodes[x.id] = x; });
		at.kids[pid] = (r.rows || []).map(function (x) { return x.id; }); at.totals[pid] = r.total || 0;
	});
}
function atReloadRows(ids) { // the rows of these tasks again (their counts, state and caret after a move)
	var at = AT; ids = ids.filter(function (x) { return x > 0; });
	if (!ids.length) return Promise.resolve();
	return api('GET', BP + 'todo/rows?ids=' + ids.join(',')).then(function (r) { (r.rows || []).forEach(function (x) { var old = at.nodes[x.id]; at.nodes[x.id] = old && old.context ? Object.assign(x, { context: old.context }) : x; }); });
}
function atRename(id) {
	var at = AT, r = atRowOf(id), n = at.nodes[id]; if (!r || !n || r._editing) return;
	r._editing = true;
	var inp = el('input', 'bp-at-rename'); inp.type = 'text'; inp.value = n.title || ''; inp.setAttribute('aria-label', 'Task name');
	r._ttl.textContent = ''; r._ttl.appendChild(inp); inp.focus(); inp.select();
	var done = false;
	function end(save) {
		if (done) return; done = true;
		var v = inp.value.replace(/\s+/g, ' ').trim();
		r._editing = false; r._ttl.textContent = n.title || '(untitled)';
		at.body.focus({ preventScroll: true });
		if (!save || !v || v === n.title) return;
		r._ttl.textContent = v;
		// a rename that renames folders (the task's own, or those beneath it) asks first, as a move does (withMoveWord)
		withMoveWord(function (mf) { return api('POST', BP + 'todo/' + id + '/rename', Object.assign({ title: v }, mf ? { move_files: true, folders: mf } : {})); }).then(function (res) {
			if (res === MOVE_CANCELLED) { r._ttl.textContent = n.title || '(untitled)'; return; }
			var oldTitle = n.title;
			n.title = res.title; atPaint(); loadTodos(true); renderRecents();
			if (!(res.moved && res.moved.length) && oldTitle) undoable('Task renamed', function () { // a rename that moved folders is its own confirmed action: no one-click Undo
				return api('POST', BP + 'todo/' + id + '/rename', { title: oldTitle }).then(function (b) { var m = AT && AT.nodes[id]; if (m) { m.title = b.title; atPaint(); } loadTodos(true); renderRecents(); });
			}, 'todo:' + id);
			var p = projectOfTask(id); if (p || (res.moved && res.moved.length)) loadProjects(); else refreshShownNames();
		}).catch(function (e) { toast(e.message, true); r._ttl.textContent = n.title || '(untitled)'; });
	}
	inp.addEventListener('keydown', function (e) {
		e.stopPropagation();
		if (e.key === 'Enter') { e.preventDefault(); end(true); } else if (e.key === 'Escape') { e.preventDefault(); end(false); }
	});
	inp.addEventListener('blur', function () { end(true); });
	inp.addEventListener('click', function (e) { e.stopPropagation(); });
}
function atBulk(action, extra) {
	var ids = atCheckedIds(); if (!ids.length) return Promise.resolve();
	return atAct(action, ids, extra).then(function (ok) { if (ok && action !== 'day') { AT.checked = {}; atPaint(); } });
}
// The toast of an action in the tree, in plain words with the count: "3 tasks deleted", "Task finished", "Day set for 4 tasks".
function atActMsg(action, n) {
	if (action === 'day') return n === 1 ? 'Day set' : 'Day set for ' + n + ' tasks';
	var w = { move: 'moved', finish: 'finished', archive: 'archived', delete: 'deleted' }[action];
	return n === 1 ? 'Task ' + w : n + ' tasks ' + w;
}
// A bulk action (the bar) or a row's (`single`: the row menu, the Delete key). The server answers `undo`, the record that reverses it
// (null for a move that carried folders: a plain toast); the toast's Undo (or Ctrl+Z) sends it back (POST todo/bulk {action: 'restore'}).
function atAct(action, ids, extra, single) {
	var at = AT, openBefore = Object.assign({}, at.open), checkedBefore = Object.assign({}, at.checked);
	return withMoveWord(function (mf) { return api('POST', BP + 'todo/bulk', Object.assign({ ids: ids, action: action }, extra || {}, mf ? { move_files: true, folders: mf } : {})); }).then(function (res) {
		if (res === MOVE_CANCELLED) return false;
		if (res && res.moved && res.moved.length) loadProjects();
		adoptDay(res); // a finish wrote its lines into today's journal
		var msg = atActMsg(action, ids.length);
		if (res && res.undo) { var rec = res.undo; undoable(msg, function () { return atUndo(rec, ids, openBefore, single ? checkedBefore : null); }); } else toast(msg);
		if (action === 'move' && extra && extra.parent) at.open[extra.parent] = true;
		return atRefresh().then(function () { loadTodos(true); refreshCals(true); return true; });
	}).catch(function (e) { toast(e.message, true); return false; });
}
// The inverse: the server puts the tasks back all or nothing (its refusal is the toast, and nothing changes here); the rows in view are
// read again and repainted in place, the rows that were open open again, the selection back on the affected rows (a bulk action: all of
// them ticked; a row's action: the ticks as they were), the first selected.
function atUndo(rec, ids, openBefore, checkedBefore) {
	return api('POST', BP + 'todo/bulk', { action: 'restore', undo: rec }).then(function (res) {
		loadTodos(true); refreshCals(true); adoptDay(res);
		var at = AT; if (!at) return;
		Object.keys(openBefore).forEach(function (k) { if (openBefore[k]) at.open[k] = true; });
		return atRefresh().then(function () {
			if (AT !== at) return;
			if (checkedBefore) ids.forEach(function (id) { if (checkedBefore[id]) at.checked[id] = 1; });
			else { at.checked = {}; ids.forEach(function (id) { if (atVisible(id)) at.checked[id] = 1; }); }
			atPaint();
			var first = ids.filter(atVisible)[0]; if (first) atSelect(first);
			window.__atUndone = (window.__atUndone || 0) + 1;
			return res && res.of === 'delete' && ids.length === 1 ? 'Task restored' : 'Undone';
		});
	});
}
function atDelete(ids) { return atAct('delete', ids, null, true).then(function (ok) { if (ok) ids.forEach(function (x) { delete AT.checked[x]; }); }); }
function atMenu(anchor, id) {
	var at = AT, n = at.nodes[id]; if (!n) return;
	if (document.querySelector('.bp-pa-menu')) { document.querySelector('.bp-pa-menu')._off(); return; }
	var rowsAgain = function () { if (AT) return atReloadRows([id]).then(function () { atPaint(); loadTodos(true); }); loadTodos(true); };
	var items = [['Open', function () { atOpen(id); }], ['Rename', function () { atRename(id); }],
		['Add a step', function () {
			bpPrompt('', '', { title: 'Add a step to “' + (n.title || 'the task') + '”', okLabel: 'Add' }).then(function (v) {
				if (!v) return;
				var shown = function () { if (!AT) return; AT.open[id] = true; return Promise.all([atLoadKidsQuiet(id), atReloadRows([id])]).then(atPaint); };
				api('POST', BP + 'todo/' + id + '/steps', { title: v }).then(function (r) {
					var sid = r && r.step && r.step.id;
					if (sid) undoable('Step added', function () { return api('DELETE', BP + 'todo/' + sid).then(function () { if (AT) return atRefresh().then(function () { return atReloadRows([id]); }).then(atPaint); }); }, 'todo:' + sid);
					return shown();
				}).catch(function (e) { toast(e.message, true); });
			});
		}],
		['Move to…', function () { atPickParent('Move “' + (n.title || 'the task') + '” to…', id).then(function (p) { if (p !== null) atAct('move', [id], { parent: p }, true); }); }]];
	if (n.is_project) items.push([n.paused ? 'Resume' : 'Pause', function () {
		var on = !n.paused;
		api('POST', BP + 'todo/' + id + '/' + (on ? 'pause' : 'resume')).then(function (res) {
			var was = res && res.was ? !!res.was.paused : !on;
			undoable(on ? 'Project paused' : 'Project resumed', function () { return api('POST', BP + 'todo/' + id + '/' + (was ? 'pause' : 'resume')).then(rowsAgain); }, 'todo:' + id);
			return rowsAgain();
		}).catch(function (e) { toast(e.message, true); });
	}]);
	items.push(['Finish', function () { atAct('finish', [id], null, true); }], ['Archive', function () { atAct('archive', [id], null, true); }], ['Delete', function () { atDelete([id]); }, true]);
	paMenu(anchor, items);
}
// A small picker of where to move: "Top level" and the open tasks, with a find. -> a parent id (0 = the top level), or null when closed.
export function atPickParent(title, not) {
	return new Promise(function (resolve) {
		var m = calModal(title, 'bp-at-pick'), out = null;
		var inp = el('input', 'bp-at-pick-find'); inp.type = 'search'; inp.placeholder = 'Find a task…'; inp.setAttribute('aria-label', 'Find a task');
		var list = el('div', 'bp-at-pick-list'); list.setAttribute('role', 'listbox');
		m.modal.appendChild(inp); m.modal.appendChild(list);
		var close0 = m.close; m.close = function () { close0(); resolve(out); };
		function pick(pid, label) { out = pid; atPickParent.lastTitle = label || ''; m.close(); }
		function row(label, pid, path, t) {
			var b = el('button', 'bp-at-pick-row'); b.type = 'button'; b.setAttribute('role', 'option');
			if (t) b.appendChild(taskIcon(t)); else b.appendChild(el('span', 'bp-ti bp-ti-top', '⤒'));
			if (path) b.appendChild(el('span', 'bp-at-path', path));
			b.appendChild(el('span', 'bp-at-pick-t', label));
			b.addEventListener('click', function () { pick(pid, pid ? label : ''); });
			list.appendChild(b);
		}
		function show(rows, withPath) {
			list.innerHTML = '';
			row('Top level', 0, '', null);
			rows.forEach(function (t) { if (t.id === not || (not && (t.path || []).some(function (p) { return p.id === not; }))) return; row(t.title || '(untitled)', t.id, withPath && t.path && t.path.length ? t.path.map(function (p) { return p.title; }).join(' › ') + ' › ' : '', t); });
		}
		api('GET', BP + 'todo/tree?parent=0&limit=100').then(function (r) { if (!inp.value.trim()) show(r.rows || [], false); }).catch(function () { show([], false); });
		var tm = 0;
		inp.addEventListener('input', function () {
			clearTimeout(tm); var qq = inp.value.trim();
			tm = setTimeout(function () {
				if (!qq) { api('GET', BP + 'todo/tree?parent=0&limit=100').then(function (r) { show(r.rows || [], false); }); return; }
				api('GET', BP + 'todo/find?q=' + encodeURIComponent(qq)).then(function (r) { if (inp.value.trim() === qq) show(r.matches || [], true); });
			}, 180);
		});
		m.onEnter = function () { var b = list.querySelectorAll('.bp-at-pick-row')[inp.value.trim() ? 1 : 0]; if (b) b.click(); };
		setTimeout(function () { inp.focus(); }, 0);
	});
}
// Drag a row to move it (the approach of the steps list: pointer events, the mouse after a few pixels, touch after a 400 ms hold). The line shows
// where it lands and at which level (its left edge is that level's indent); over the middle of a row's title it goes INTO that row (last child).
function atWireDrag(at) {
	var drag = null, ghost = null, line = null, hit = null, noClick = false;
	at.body.addEventListener('pointerdown', function (e) {
		var r = e.target.closest('.bp-at-row');
		if (!r || !r._id || at.matches || drag || (e.pointerType === 'mouse' && e.button !== 0) || e.target.closest('button, input')) return;
		var p = drag = { id: r._id, r: r, x: e.clientX, y: e.clientY, pid: e.pointerId, touch: e.pointerType !== 'mouse', active: false, timer: 0 };
		if (p.touch) p.timer = setTimeout(function () { if (drag === p) begin(p); }, 400);
		document.addEventListener('pointermove', onMove); document.addEventListener('pointerup', onUp);
		document.addEventListener('pointercancel', end); document.addEventListener('keydown', onEsc, true);
	});
	at.body.addEventListener('click', function (e) { if (noClick) { e.stopPropagation(); e.preventDefault(); } }, true);
	at.body.addEventListener('touchmove', function (e) { if (drag && drag.active && e.cancelable) e.preventDefault(); }, { passive: false });
	at.body.addEventListener('contextmenu', function (e) { if (drag) e.preventDefault(); });
	function begin(p) {
		p.active = true; atSelect(p.id); p.r.classList.add('dragging'); document.body.classList.add('bp-at-dragging');
		ghost = el('div', 'psteps-ghost', (at.nodes[p.id] || {}).title || ''); document.body.appendChild(ghost);
		line = el('div', 'bp-at-dropline'); line.hidden = true; document.body.appendChild(line);
		moveGhost(p.x, p.y);
	}
	function moveGhost(x, y) { if (ghost) { ghost.style.left = (x + 12) + 'px'; ghost.style.top = (y + 8) + 'px'; } }
	function dropAt(x, y, p) {
		var rows = at.list.filter(function (e) { return e.id; }), found = null, fr = null;
		for (var i = 0; i < rows.length; i++) { var rr = at.rows[rows[i].key]; if (!rr) continue; var b = rr.getBoundingClientRect(); if (y >= b.top && y < b.bottom) { found = rows[i]; fr = b; break; } }
		var br = at.body.getBoundingClientRect();
		if (!found) {
			var last = rows[rows.length - 1], lr = last && at.rows[last.key];
			if (lr && y >= lr.getBoundingClientRect().bottom && y < br.bottom + 24) return { parent: 0, before: null, depth: 0, y: lr.getBoundingClientRect().bottom };
			return null;
		}
		var id = found.id, n = at.nodes[id];
		if (id === p.id || atUnder(id, p.id)) return null;
		var tr = at.rows[found.key]._ttl.getBoundingClientRect(), par = atParentOf(id), sib = at.kids[par] || [];
		if (y < fr.top + fr.height * 0.3) return { parent: par, before: id, depth: found.depth, y: fr.top };
		if (y < fr.top + fr.height * 0.7 && x > tr.left + 24) return { parent: id, before: null, into: true, row: at.rows[found.key] };
		if (at.open[id] && at.kids[id] && at.kids[id].length) return { parent: id, before: at.kids[id][0], depth: found.depth + 1, y: fr.bottom };
		var nx = sib[sib.indexOf(id) + 1];
		if (nx === p.id) nx = sib[sib.indexOf(id) + 2];
		return { parent: par, before: nx || null, depth: found.depth, y: fr.bottom };
	}
	function onMove(e) {
		var p = drag; if (!p || e.pointerId !== p.pid) return;
		var dx = e.clientX - p.x, dy = e.clientY - p.y;
		if (!p.active) { if (Math.abs(dx) + Math.abs(dy) < (p.touch ? 9 : 5)) return; if (p.touch) { end(); return; } begin(p); }
		moveGhost(e.clientX, e.clientY);
		var br = at.body.getBoundingClientRect();
		if (e.clientY < br.top + 28) at.body.scrollTop -= 12; else if (e.clientY > br.bottom - 28) at.body.scrollTop += 12;
		var to = p.to = dropAt(e.clientX, e.clientY, p);
		if (hit) { hit.classList.remove('drop-into'); hit = null; }
		if (to && to.into) { hit = to.row; hit.classList.add('drop-into'); }
		line.hidden = !to || !!to.into;
		if (to && !to.into) {
			var any = at.body.querySelector('.bp-at-task'), cl = any ? any.getBoundingClientRect().left : br.left;
			var left = cl + 22 + to.depth * AT_INDENT;
			line.style.left = left + 'px'; line.style.width = Math.max(40, br.right - 12 - left) + 'px'; line.style.top = to.y + 'px';
			line.setAttribute('data-depth', String(to.depth));
		}
	}
	function onUp(e) {
		var p = drag; if (!p || e.pointerId !== p.pid) return;
		var to = p.active ? dropAt(e.clientX, e.clientY, p) : null, was = p.active;
		end();
		if (was) { noClick = true; setTimeout(function () { noClick = false; }, 60); }
		if (to) atMove(p.id, to.parent, to.before);
	}
	function onEsc(e) { if (e.key === 'Escape' && drag) { e.stopPropagation(); end(); } }
	function end() {
		var p = drag; drag = null;
		if (p) { clearTimeout(p.timer); p.r.classList.remove('dragging'); }
		if (hit) { hit.classList.remove('drop-into'); hit = null; }
		[ghost, line].forEach(function (n) { if (n && n.parentNode) n.parentNode.removeChild(n); });
		ghost = line = null; document.body.classList.remove('bp-at-dragging');
		document.removeEventListener('pointermove', onMove); document.removeEventListener('pointerup', onUp);
		document.removeEventListener('pointercancel', end); document.removeEventListener('keydown', onEsc, true);
	}
}
export function renderTodos() {
	renderToday(); // open-task count
	renderTaskStates();
}

// ---- search ------------------------------------------------------------
// taskState and projectState (the twins of server/lib/taskState.js) are in task-state.js, which node tests import.

// ---- drag reorder ------------------------------------------------------
var dragId = 0;
function wireDrag(row) {
	row.addEventListener('dragstart', function () { dragId = +row.dataset.id; row.classList.add('dragging'); });
	row.addEventListener('dragend', function () { row.classList.remove('dragging'); clearMarks(); });
	row.addEventListener('dragover', function (e) { e.preventDefault(); clearMarks(); row.classList.add('dropbefore'); });
	row.addEventListener('drop', function (e) { e.preventDefault(); clearMarks(); var tgt = +row.dataset.id; if (dragId && dragId !== tgt) reorder(dragId, tgt); });
}
function clearMarks() { Array.prototype.forEach.call(document.querySelectorAll('.todo.dropbefore'), function (r) { r.classList.remove('dropbefore'); }); }
function reorder(movingId, beforeId) {
	var ids = state.todos.map(function (t) { return t.id; }).filter(function (i) { return i !== movingId; });
	ids.splice(ids.indexOf(beforeId), 0, movingId);
	var changed = [];
	ids.forEach(function (id, i) { var t = state.todos.filter(function (x) { return x.id === id; })[0]; var want = (i + 1) * 10; if (t && t.menu_order !== want) { t.menu_order = want; changed.push({ id: id, order: want }); } });
	state.todos.sort(function (a, b) { return a.menu_order - b.menu_order; }); renderTodos();
	Promise.all(changed.map(function (c) { return api('POST', BP + 'todo/' + c.id, { menu_order: c.order }); })).catch(function (e) { toast(e.message, true); loadTodos(); });
}
function setOrder(id, order) { return api('POST', BP + 'todo/' + id, { menu_order: order }).then(loadTodos); }
export function curTodo() { // the task in view: a plain task, or the task of the project in view (a task with a folder is the view type "project")
	if (state.view.type === 'todo') return state.view.id;
	if (state.view.type !== 'project') return 0;
	var vp = state.projects.filter(function (p) { return String(p.id) === String(state.view.id); })[0];
	return vp && vp.registry ? taskOfProject(vp) : 0;
}
export function toTop() { var id = curTodo(); if (!id) return; setOrder(id, Math.min.apply(null, state.todos.map(function (t) { return t.menu_order; })) - 1); }
export function toBottom() { var id = curTodo(); if (!id) return; setOrder(id, Math.max.apply(null, state.todos.map(function (t) { return t.menu_order; })) + 1); }
export function archiveTodo(idArg) {
	var id = idArg || curTodo(); if (!id) return;
	api('POST', BP + 'todo/' + id, { status: 'bp_archived' }).then(function () {
		// Stay on the todo (2026-10-21, owner request): re-render it in place so the
		// chat and notes remain readable, with the header flipping to "· archived" +
		// ↩ unarchive — the mirror of what unarchive does. (It used to blank the view,
		// which read as "my chat vanished"; the only way back was the ARCHIVED list.)
		var box = document.getElementById('bp-right');
		var vp = state.view.type === 'project' ? projectOfTask(id) : null;
		if (box && (vp ? String(state.view.id) === String(vp.id) : (state.view.type === 'todo' && state.view.id === id))) {
			if (!(vp && box._setArchived && box._setArchived(id, true))) renderTodoView(box, id, vp); // a task with a folder keeps its session half
		}
		Promise.all([loadTodos(), loadArchived()]).then(function () { renderTodos(); renderRecents(); });
		undoable('Archived', function () { return api('POST', BP + 'todo/' + id + '/unarchive').then(function () { afterOpenAgain(id); }); });
	}).catch(function (e) { toast(e.message, true); });
}
// A task is open again (an Undo of archive / finish / delete): the lists, and the task itself when it is in view.
function afterOpenAgain(id) {
	Promise.all([loadTodos(), loadArchived()]).then(function () { renderTodos(); renderRecents(); });
	var box = document.getElementById('bp-right'), vp = state.view.type === 'project' ? projectOfTask(id) : null;
	if (box && (vp ? String(state.view.id) === String(vp.id) : (state.view.type === 'todo' && state.view.id === id))) {
		if (!(vp && box._setArchived && box._setArchived(id, false))) renderTodoView(box, id, vp);
	}
}
// Delete a task (none with a folder: that one is removed under Manage projects): it goes to the trash, the view goes to its parent or
// to today; Undo brings it back and opens it.
export function deleteTodo(id) {
	var up = 0;
	api('GET', BP + 'todo/' + id + '/well').then(function (w) {
		up = w.parent ? w.parent.id : 0;
		return api('DELETE', BP + 'todo/' + id);
	}).then(function () {
		if (state.view.type === 'todo' && state.view.id === id) { if (up) showView('todo', up); else showView('journal', state.today.id); }
		Promise.all([loadTodos(), loadArchived()]).then(function () { renderTodos(); renderRecents(); });
		undoable('Task deleted', function () {
			return api('POST', BP + 'todo/' + id, { status: 'publish' }).then(function () { Promise.all([loadTodos(), loadArchived()]).then(function () { renderTodos(); renderRecents(); }); showView('todo', id); });
		});
	}).catch(function (e) { toast(e.message, true); });
}
var closing = false; // one close at a time (the server gives a second one no second line either)
// A finish wrote to (or an undo took a line from) a journal day: the Today box and the day in view show it at once.
function adoptDay(r) {
	if (!r || !r.journal_id || typeof r.journal_content !== 'string') return;
	if (r.journal_id === state.today.id) { state.today.content = r.journal_content; renderToday(); }
	if (journalSync && document.getElementById('bp-journal-body')) journalSync(); // the day in view catches up unless it has unsaved typing (then its save meets the change)
}
// Finish a task: done, and a line in today's journal. `stay` (the "✓ Finish task" button): the task stays in view, drawn as finished;
// without it (the key x) the view goes to the journal day it was logged to.
export function closeTodo(idArg, stay) {
	var id = idArg || curTodo(); if (!id || closing) return;
	closing = true; // the answer is at once (the title line); a summary replaces the title in that line a little later, seen through the rev poll
	api('POST', BP + 'todo/' + id + '/close').then(function (res) {
		closing = false;
		if (res.journal_id === state.today.id) { state.today.content = res.journal_content; renderToday(); } // refresh the left Today summary
		if (state.view.type === 'journal' && state.view.id === res.journal_id) setEditor('bp-journal-body', toHtml(res.journal_content)); // stored HTML: cleaned like every body that becomes innerHTML
		var box = document.getElementById('bp-right'), vp = state.view.type === 'project' ? projectOfTask(id) : null;
		if (!stay) showView('journal', res.journal_id || state.today.id); // it's archived now — jump to the journal day it was logged to
		else if (box && (vp ? String(state.view.id) === String(vp.id) : (state.view.type === 'todo' && state.view.id === id))) {
			if (!(vp && box._setArchived && box._setArchived(id, true))) renderTodoView(box, id, vp); // as archiveTodo: a task with a folder keeps its session half
		}
		Promise.all([loadTodos(), loadArchived()]).then(function () { renderTodos(); renderRecents(); });
		// Undo: open again, and take the journal line back while it is still there as written (the server checks); else it stays, and the toast says so
		undoable('Done · logged to the journal', function () {
			return api('POST', BP + 'todo/' + id + '/unarchive', { unlog: { journal_id: res.journal_id, line: res.appended } }).then(function (u) {
				afterOpenAgain(id);
				if (u && u.unlogged) {
					if (u.journal_id === state.today.id) { state.today.content = u.journal_content; renderToday(); }
					if (journalSync && document.getElementById('bp-journal-body')) journalSync(); // the day in view catches up unless it has unsaved typing (then its save meets the change)
					return 'Reopened, and the journal line is taken back.';
				}
				return 'Reopened. The journal line stays.';
			});
		}, 'todo:' + id);
	}).catch(function (e) { closing = false; toast(e.message, true); });
}
