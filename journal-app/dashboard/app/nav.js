import { BOOT, BP, api, debounce, el, isNarrow, pendingAsk, set_pendingAsk, state, toast } from './core.js';
import { renderSessionsView } from './minds.js';
import { bpConfirm } from './ui.js';
import { teardownEditors } from './editor.js';
import { renderGraphView } from './graph.js';
import { repoName } from './data.js';
import { bumpRecent, closeDrawer, renderProjects, renderToday, setTopTitle } from './shell.js';
import { settingsDraw } from './settings.js';
import { renderAllTasks, renderTodos } from './tasks.js';
import { renderCalendarView } from './calendar.js';
import { renderJournalView } from './journal.js';
import { renderTodoView } from './taskview.js';
import { set_pendMax } from './panes.js';
import { renderManageProjects } from './manage.js';
// ---- right page: dispatch ---------------------------------------------
// Remember the last-open view per WP user; restored on the next visit.
// Display title for a view target, for recents (server can't resolve projects).
function viewTitle(type, id) {
	if (type === 'project') { var p = state.projects.filter(function (x) { return String(x.id) === String(id); })[0]; return p ? (p.name || p.path) : ''; }
	if (type === 'todo') {
		var t = state.todos.filter(function (x) { return String(x.id) === String(id); })[0]
			|| state.archived.filter(function (x) { return String(x.id) === String(id); })[0];
		return t ? t.title : '';
	}
	return '';
}
// The focused view is pinned at THREE scopes, most-specific first, so a reload
// restores what THIS tab was showing — not whatever was last opened elsewhere:
//   1. sessionStorage (PER-TAB) — survives a tab refresh, unique to the tab, and
//      NOT shared with other tabs, so two tabs no longer flip each other on reload.
//   2. localStorage (PER-DEVICE) — the machine's last view; the default for a
//      BRAND-NEW tab that has no sessionStorage of its own yet.
//   3. the shared server copy (_bp_last_view) — cross-device fallback.
export var VIEW_KEY = 'bp_view';
// The server copy waits 600 ms (one call for a run of view changes); the tab's and the device's own copies are written AT ONCE, so a reload
// right after opening a view comes back on it (before, they waited too and a quick reload restored the view before).
var postView = debounce(function () {
	if (state.view.type === 'empty') return;
	if (state.view.type === 'journal' && !state.view.id) return; // a day without an entry yet has no id for the server copy
	api('POST', BP + 'view', { type: state.view.type, id: state.view.id, title: state.view.title || '' }).catch(function () {});
}, 600);
export function saveView() {
	if (state.view.type === 'empty') return;
	var sv = { type: state.view.type, id: state.view.id, u: BOOT.uid };
	// A day without an entry is remembered by THIS tab and device all the same: before, a reload on an empty Today came back on the view
	// opened before it. No date = today, whatever the day.
	if (sv.type === 'journal' && !sv.id) { sv.id = 0; sv.date = state.view.date && state.view.date !== state.today.date ? state.view.date : ''; }
	var v = JSON.stringify(sv);
	try { sessionStorage.setItem(VIEW_KEY, v); } catch (e) {} // per-tab: survives this tab's refresh
	try { localStorage.setItem(VIEW_KEY, v); } catch (e) {}   // per-device: default for a fresh tab
	postView();
}
export function pinnedView() {
	var lv = null;
	// Only this member's own: the browser keeps these across accounts (owner 2026-12-18: a new sign-up landed on Settings, the last
	// view of the account deleted in the same browser before it).
	try { lv = JSON.parse(sessionStorage.getItem(VIEW_KEY) || 'null'); } catch (e) {}
	if (lv && lv.type && lv.u === BOOT.uid) return lv;       // 1. THIS tab's own last view (survives refresh)
	try { lv = JSON.parse(localStorage.getItem(VIEW_KEY) || 'null'); } catch (e) {}
	if (lv && lv.type && lv.u === BOOT.uid) return lv;       // 2. this device's last view (new tab)
	return BOOT.last_view || null;       // 3. the shared "last opened"
}
// The task a project in the list is (its folder belongs to that task).
export function taskOfProject(p) { return p.task || -p.id; }
// The project row of a task that holds a folder, or null.
export function projectOfTask(id) { return state.projects.filter(function (p) { return p.registry && taskOfProject(p) === id; })[0] || null; }
export function showView(type, id, opts) {
	if (type === 'todo') { var fp = projectOfTask(id); if (fp) { type = 'project'; id = fp.id; } } // a task with a folder is one view: with its session half
	teardownEditors();
	state.view = { type: type, id: id || 0 };
	if (opts) { for (var k in opts) { state.view[k] = opts[k]; } }
	state.view.title = viewTitle(type, id);
	if (type === 'todo' || type === 'project') bumpRecent(type, id, state.view.title);
	renderRight();
	renderTodos(); renderToday(); renderProjects(); // refresh selection highlights
	if (isNarrow()) closeDrawer();
	saveView();
}
var calCleanup = null; // the open view's cleanup (popup, observers, hooks); renderRight() runs it before drawing anything else
export function renderRight() {
	var box = document.getElementById('bp-right'); if (!box) return;
	if (calCleanup) { var cc = calCleanup; set_calCleanup(null); cc(); } // the Calendar view's popup, observers and keys leave with it
	box.innerHTML = '';
	['bp-top-proj', 'bp-top-cx', 'bp-left-cx'].forEach(function (id) { var t = document.getElementById(id); if (t) t.innerHTML = ''; }); // the project's top-bar controls leave with its view
	box.className = 'bp-right'; // reset per-view modifiers (e.g. the todo split)
	setTopTitle(null); // the header name slot belongs to the todo/project renderers
	var appEl = document.getElementById('bp-app'); if (appEl) appEl.classList.remove('bp-max'); // a view change always un-maximizes
	document.body.classList.remove('bp-max');
	set_pendMax(''); // ...except a redraw of the SAME view (a page reload, a refresh): its maximized pane comes back in applyTodoSplit
	try { var mx = (sessionStorage.getItem('bp_td_max') || '').split('|'); if (mx[0] === state.view.type + ':' + state.view.id) set_pendMax(mx[1] || ''); else sessionStorage.removeItem('bp_td_max'); } catch (e) {}
	if (state.view.type === 'journal') return renderJournalView(box, state.view.id);
	if (state.view.type === 'todo') return renderTodoView(box, state.view.id);
	if (state.view.type === 'project') { // a task that holds a folder: the same view as any task, with the session half
		var vp = state.projects.filter(function (p) { return String(p.id) === String(state.view.id); })[0];
		if (!vp) { box.appendChild(el('div', 'bp-empty', 'Project not found.')); return; }
		return renderTodoView(box, taskOfProject(vp), vp);
	}
	if (state.view.type === 'manage-projects') return renderManageProjects(box);
	if (state.view.type === 'tasks') return renderAllTasks(box);
	if (state.view.type === 'graph') return renderGraphView(box);
	if (state.view.type === 'calendar') return renderCalendarView(box);
	if (state.view.type === 'settings' && settingsDraw) return settingsDraw(box);
	if (state.view.type === 'sessions') return renderSessionsView(box);
	if (state.view.type === 'minds') return renderSessionsView(box); // the Minds page merged into Sessions (2026-11-05)
	box.appendChild(el('div', 'bp-empty', 'Select today, a task, a project, or search.'));
}
// Deep link: /blog/journal/#project=<repo name or path>[&ask=<prompt>] opens that project and,
// when ask is given, types the prompt into its Claude terminal once the pane is live — pressing
// ▶ start on the project's host first if no session is running. Used by an outside status
// board's "Fix" button (2026-10-26). The hash is consumed so a refresh doesn't re-send the prompt.
export function deepLink() {
	var h = location.hash || '';
	if (h.indexOf('project=') === -1) return null;
	var q = new URLSearchParams(h.replace(/^#/, ''));
	var want = (q.get('project') || '').toLowerCase();
	try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
	var proj = (state.projects || []).filter(function (p) { return (p.path || '').toLowerCase() === want || repoName(p.path) === want; })[0];
	if (!proj) { toast('No project "' + want + '" in the journal', true); return null; }
	var ask = (q.get('ask') || '').trim();
	set_pendingAsk(null);
	// A link may only PROPOSE a prompt (any website could link here, and the session runs what it is given
	// without asking). Nothing is started and nothing is typed until the member has read the whole prompt and said yes.
	if (ask) {
		bpConfirm('A link asks to send this to Claude in the project ' + (proj.name || proj.path) + ':\n\n' + ask + '\n\nOnly send it if you made or trust that link.', { title: 'Send this prompt?', okLabel: 'Send to Claude', danger: true, deliberate: true }).then(function (ok) {
			if (ok !== true) return;
			set_pendingAsk({ project: proj.path, text: ask, at: Date.now() });
			showView('project', proj.id);
		});
	}
	return proj;
}
// The confirmed prompt waits for its terminal for two minutes, no longer: a start that failed or was given up must not leave a prompt
// behind that is typed into a session of that project opened some other day.
export function askFor(s) {
	if (pendingAsk && Date.now() - (pendingAsk.at || 0) > 120000) set_pendingAsk(null);
	return pendingAsk && s && repoName(s.project || s.cwd) === repoName(pendingAsk.project) ? pendingAsk : null;
}

// Setters for the variables that another module assigns (generated by dev/spa-split: an imported name cannot be assigned).
export function set_calCleanup(v) { return calCleanup = v; }
