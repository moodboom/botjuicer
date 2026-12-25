import { BOOT, BP, api, preview, state, toast } from './core.js';
import { GH_CONNECT, bridgeOff } from './account.js';
import { renderProjects, renderRecents, renderToday } from './shell.js';
import { renderProjArchives } from './settings.js';
import { followMoveElsewhere, loadTaskStates, renderTodos } from './tasks.js';
import { calSync } from './calendar.js';
import { stepsSync } from './steps.js';
// ---- data loads --------------------------------------------------------
export function loadToday() {
	return api('GET', BP + 'today').then(function (t) { state.today = { id: t.id, date: t.date, content: t.content }; });
}
export function loadTodos(ifChanged) { // ifChanged (the cross-tab sync): leave the list alone when the server's is the same
	loadTaskStates(); // the left bar's list by state moves with every reload of the tasks
	return api('GET', BP + 'todo?context=edit&status=publish&folder=0&per_page=100&orderby=menu_order&order=asc').then(function (list) {
		var next = list.map(function (p) {
			return { id: p.id, title: (p.title.raw || p.title.rendered || '(untitled)'), menu_order: p.menu_order, done: p.meta && p.meta._todo_done ? 1 : 0 };
		});
		if (ifChanged && JSON.stringify(next) === JSON.stringify(state.todos)) return;
		state.todos = next;
		renderTodos();
	});
}
// Cross-tab sync (owner 2026-11-11: the phone archived to-dos into today's journal and the desktop tab never saw them). Every
// `recents` poll carries the member's change revision (`rev`: it moves on any todo / journal write by any tab, device or the chat).
// When it moved, reload what this tab shows: the to-do list, the Today card and the open journal entry or todo (notes, title, chat) and the ARCHIVED list - never over unsaved
// typing (journalSync skips a dirty editor; its save is then refused by the base guard and recovers there). This tab's own
// saves move the rev too: the reload then finds nothing new and changes nothing.
var seenRev = (window.BP_BOOT && window.BP_BOOT.rev) || '';
var chatSync = null; // set by the open todo pane: rebuild its chat when the transcript moved on elsewhere
var todoSync = null; // set by the open todo pane: adopt its notes / title unless it has unsaved edits
var dayLineSync = null; // set by the open journal editor: re-read the day's task / event counts
export var journalSync = null; // set by the open journal editor: reload the entry unless it has unsaved typing; returns true while it is dirty on today
export function revSeen(rev) {
	if (!rev || rev === seenRev) return;
	var first = !seenRev; seenRev = rev;
	if (first) return;
	loadTodos(true).catch(function () {});
	if (!followMoveElsewhere()) refreshShownNames(); // another tab may have renamed or moved an ancestor; an open project view reloads the list itself and follows its folder when that moved
	if (todoSync && (state.view.type === 'todo' || state.view.type === 'project') && document.getElementById('bp-todo-body')) todoSync();
	if (stepsSync && (state.view.type === 'project' || state.view.type === 'todo') && document.getElementById('bp-psteps')) stepsSync();
	if (chatSync && (state.view.type === 'todo' || state.view.type === 'project') && (document.getElementById('bp-chatlog') || document.querySelector('.td-split.no-chat'))) chatSync();
	if (dayLineSync && state.view.type === 'journal' && document.getElementById('bp-day-line')) dayLineSync();
	if (calSync && state.view.type === 'calendar') calSync();
	api('GET', BP + 'todo?context=edit&status=bp_archived&folder=0&per_page=100&orderby=modified&order=desc').then(function (list) { // the ARCHIVED dropdown
		var next = list.map(function (p) { return { id: p.id, title: (p.title.raw || p.title.rendered || '(untitled)') }; });
		if (JSON.stringify(next) === JSON.stringify(state.archived)) return;
		state.archived = next;
	}).catch(function () {});
	var typingToday = journalSync && document.getElementById('bp-journal-body') ? journalSync() : false;
	if (!typingToday) {
		api('GET', BP + 'today').then(function (t) {
			if (t.id === state.today.id && t.content === state.today.content && t.date === state.today.date) return;
			state.today = { id: t.id, date: t.date, content: t.content }; renderToday();
		}).catch(function () {});
	}
}
// A project's SHOWN name carries its parents' titles (owner 2026-12-23: the setting "Parent names shown"), so a rename or a move of an
// ANCESTOR changes it: reload the project list when one of the projects shows parents (the title in the open task view follows).
export var topNameSync = null; // set by the open task view of a project: re-reads the shown name from state.projects
export function refreshShownNames(force) { // force: the renamed task is a project itself (its own shown name changes)
	if (!force && !(state.projects || []).some(function (p) { return p.name_depth > 0; })) return;
	loadProjects().then(function () { renderRecents(); }).catch(function () {});
}
export function loadProjects() {
	if (BOOT.github && !BOOT.github.connected) { // GitHub not connected: the member's own registry projects (W4) can still be listed
		return api('GET', BP + 'github/repos').then(function (list) { state.projects = list || []; state.projectsError = state.projects.length ? '' : GH_CONNECT; renderProjects(); })
			.catch(function () { state.projects = []; state.projectsError = GH_CONNECT; renderProjects(); });
	}
	return api('GET', BP + 'github/repos').then(function (list) {
		state.projects = list; state.projectsError = ''; renderProjects();
	}).catch(function (e) {
		state.projects = []; state.projectsError = e.message; renderProjects();
	});
}
// FAIL SAFE (same rule as the terminal health check): a scan that FAILED is a
// question we could not answer — keep the last known list rather than blank it,
// which would render ▶ start over sessions that are still running.
// fresh: the server asks the workspace now instead of serving its 15 s cache (a terminal just ended on this page). quiet: no toast for a
// scan that failed, and the failed state is left as it was (the caller only looks at the returned true = the list is a real answer).
var clawGoneChecks = []; // the waits of waitForClawGone: every list that arrives, whoever asked for it, is looked at by them
export function loadClaw(fresh, quiet) {
	if (bridgeOff()) { state.claw = []; return Promise.resolve(true); }
	return api('GET', BP + 'claw/sessions' + (fresh ? '?fresh=1' : '')).then(function (list) {
		state.claw = list || []; state.clawScanFailed = false;
		clawGoneChecks.slice().forEach(function (f) { f(); });
		return true;
	}).catch(function (e) {
		if (quiet) return false;
		if (!state.clawScanFailed) { toast('Session scan failed (' + ((e && e.message) || 'no answer') + ') — showing the last known sessions', true); } state.clawScanFailed = true;
		return false;
	});
}
// Poll the session list until host:name is gone — resolves true — or maxMs passes
// (false). Used by 🛑 checkpoint-then-stop, where the kill happens host-side (Stop
// hook) and nothing busts the 20s discovery cache, so expect up to ~25s of lag.
export function waitForClawGone(host, name, maxMs) {
	var deadline = Date.now() + maxMs;
	return new Promise(function (resolve) {
		var over = false;
		function end(v) { over = true; var i = clawGoneChecks.indexOf(chk); if (i >= 0) clawGoneChecks.splice(i, 1); resolve(v); }
		// Runs on EVERY session list that arrives (loadClaw), so the list the terminal's own end-watcher fetched (watchUpdating) ends this
		// wait in the same moment, not at the next 5 s tick.
		function chk() { if (!over && !(state.claw || []).some(function (c) { return c.host === host && c.name === name; })) end(true); }
		clawGoneChecks.push(chk);
		(function tick() {
			loadClaw().then(function () {
				if (over) return;
				if (Date.now() > deadline) return end(false);
				setTimeout(tick, 5000);
			});
		})();
	});
}
// A ▶ start on the member's sandbox can return before the container is RUNNING
// (seconds); embedding ttyd then would hit the proxy's 403. Poll claw/sandbox
// until it is up (or 3 min), relaying the state to the button. Resolves with the
// start response; a LAN host resolves at once.
export function waitSandbox(s, btn) {
	if (!s || !s.sandbox || s.sandbox.status === 'RUNNING') return Promise.resolve(s);
	var t0 = Date.now();
	return new Promise(function (res, rej) {
		(function poll() {
			api('GET', BP + 'claw/sandbox').then(function (st) {
				if (st.status === 'RUNNING' && st.address) return res(s);
				if (st.status === 'STOPPED' || /^(DEPROVISIONING|STOPPING)$/.test(st.status)) return rej(new Error('Sandbox stopped: ' + (st.reason || st.status)));
				if (Date.now() - t0 > 180000) return rej(new Error('Sandbox did not come up in 3 minutes (' + st.status + ')'));
				if (btn) btn.textContent = 'sandbox ' + (st.status || '').toLowerCase() + '…';
				setTimeout(poll, 250); // a wake is ~1 s + the agent: poll fast so the embed follows at once (1 s here was a third of the cold start)
			}).catch(rej);
		})();
	});
}

// ---- claw: in-browser terminals for Claude Code tmux sessions ----------
export function repoName(p) { return (p || '').split('/').pop().toLowerCase(); }

// ---- archived tasks (the switcher and RECENT leave them out) -----------
export function loadArchived() {
	return api('GET', BP + 'todo?context=edit&status=bp_archived&folder=0&per_page=100&orderby=modified&order=desc').then(function (list) {
		state.archived = list.map(function (p) { return { id: p.id, title: (p.title.raw || p.title.rendered || '(untitled)') }; });
	}).catch(function () { state.archived = []; });
}

// A project that left the list (archived, removed) leaves RECENT in the same moment; the server drops it from the saved recents too.
export function dropProjectRecent(path) {
	var ids = {}; (state.projects || []).forEach(function (x) { if ((x.full_path || x.path) === path) ids[String(x.id)] = 1; });
	state.projects = (state.projects || []).filter(function (x) { return (x.full_path || x.path) !== path; }); // (an active session of it would re-add it through the minds)
	state.recents = (state.recents || []).filter(function (r) { return !(r.type === 'project' && ids[String(r.id)]); });
	renderRecents();
}
// ---- project archives (listed in Settings > Your data since 2026-12-21; the poll also reports a finished pack or restore) ----------
// A project is archived from its own settings (⚙ > Archive project): the sandbox packs the whole folder into one file in the
// member's ~/archives and the project leaves the list. Packing and restoring run in the background, so the list is polled while
// one is under way (also with Settings closed: the result arrives as a toast and the project list reloads).
var paTimer = 0;
// Full-text hits for the quick switcher (was the left column's search row until 2026-11-09): journal entries and todos whose
// CONTENT matches (titles are already filtered client-side by the switcher). Resolves [{type, id, title, prev}].
export function contentSearch(q) {
	var e = encodeURIComponent(q);
	return Promise.all([
		api('GET', BP + 'journal?context=edit&status=private,publish,draft&per_page=15&search=' + e).catch(function () { return []; }),
		api('GET', BP + 'todo?context=edit&status=publish,bp_archived&closed_steps=0&per_page=15&search=' + e).catch(function () { return []; })
	]).then(function (r) {
		return r[0].map(function (p) { return { type: 'journal', id: p.id, title: (p.title.raw || p.title.rendered || ('#' + p.id)), prev: preview(p.content.raw, 80) }; })
			.concat(r[1].map(function (p) { return { type: 'todo', id: p.id, title: (p.title.raw || p.title.rendered || '(untitled)'), prev: preview(p.content.raw, 80) }; }));
	});
}
export function loadProjArchives() {
	clearTimeout(paTimer);
	if (bridgeOff()) { if (!state.projArchives) state.projArchives = []; renderProjArchives(); return Promise.resolve(); } // no workspace on this account: the route would only answer 403; the list is empty, not loading
	return api('GET', BP + 'projects/archives').then(function (r) {
		state.projArchives = r.archives || [];
		(r.notices || []).forEach(function (n) { toast(n.text, !n.ok); });
		if (r.changed) loadProjects();
		renderProjArchives();
		if (state.projArchives.some(function (a) { return a.state !== 'ready'; })) paTimer = setTimeout(loadProjArchives, 2500);
	}).catch(function () {
		var busy = (state.projArchives || []).some(function (a) { return a.state !== 'ready'; });
		if (!state.projArchives) state.projArchives = [];
		renderProjArchives();
		if (busy) paTimer = setTimeout(loadProjArchives, 6000);
	});
}

// Setters for the variables that another module assigns (generated by dev/spa-split: an imported name cannot be assigned).
export function set_dayLineSync(v) { return dayLineSync = v; }
export function set_journalSync(v) { return journalSync = v; }
export function set_topNameSync(v) { return topNameSync = v; }
export function set_todoSync(v) { return todoSync = v; }
export function set_chatSync(v) { return chatSync = v; }
