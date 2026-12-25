import { BOOT, BP, api, debounce, el, extOn, isNarrow, onReturn, preview, set_versionSeen, state, toast, versionSeen } from './core.js';
import { mascotSkinRemote, set_themeNow, themeApply, themeNow, themePrefs } from './theme.js';
import { MIND_LABEL, bpMascotT, bpSessFold, mindForItem, mindRigState, mindsByItem, paintMenuBadge, quietTriggers, renderSessionsPanel, sessPanel, set_bpMascotT, set_bpSessFold, watchMinds } from './minds.js';
import { bpConfirm, foldSection } from './ui.js';
import { contentSearch, revSeen, topNameSync } from './data.js';
import { GH_CONNECT, accountOpen, githubConnect, showWizard } from './account.js';
import { bpVoiceBusy, keywordTitle, wireMic } from './voice.js';
import { showSettings } from './settings.js';
import { buildTasksHead, loadTaskRows, lt, paintTasksMode, taskIcon, taskRowCache } from './tasks.js';
import { deepLink, showView, taskOfProject } from './nav.js';
import { SHORTCUTS, keyMatches, keyOf, onHotkey, scTitle, shortcutKey } from './shortcuts.js';
import { buildCalButton, calCounts } from './calendar.js';
import { createTodo, showNewTodo } from './taskview.js';
import { watchTerminals } from './term-watch.js';
// ---- shell -------------------------------------------------------------
export function renderShell() {
	var app = document.getElementById('bp-app');
	app.removeAttribute('aria-busy'); app.innerHTML = '';
	themeApply(); // once at load: the head script and the CSS already paint the palette, but only this sets meta[name=theme-color] (it stayed at the page's default after a reload)

	var top = el('div', 'bp-top');
	var menu = el('button', 'bp-menu', '☰'); menu.id = 'bp-menu'; menu.title = 'Toggle panel';
	top.appendChild(menu);
	if (window.BPMascot && window.BPMascotTriggers) {
		// No mascot in the bar (owner, 2026-11-06): the triggers drive the SESSIONS panel's quiet card (quietTriggers); the
		// page-load wave plays when that card first appears (renderSessionsPanel). .bp-top keeps its old fixed height in CSS.
		set_bpMascotT(quietTriggers());
		if (BOOT.memberChat) watchTerminals();
		watchMinds();
		// The member using the page ends the quiet mascot's dozing and restarts its 5 min clock (throttled: one call per 5 s).
		// Keys typed inside a terminal iframe don't reach this document; a click on the pane does.
		var actAt = 0;
		['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach(function (evn) {
			document.addEventListener(evn, function () { var t = Date.now(); if (t - actAt < 5000) return; actAt = t; if (bpMascotT) bpMascotT.activity(); }, { capture: true, passive: true });
		});
	}
	// No "Journal" wordmark (2026-10-30, owner): the centre of the bar is the open
	// todo's / project's NAME (#bp-top-title, filled by setTopTitle) — room matters.
	// Voice quick-ask — wired to the new-todo box below.
	var askMic = null;
	if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
		askMic = el('button', 'bp-ask', '🎤 Ask'); askMic.type = 'button'; askMic.title = 'Speak your query (auto-sends on a pause)';
		top.appendChild(askMic);
	}
	// One button right after Ask (owner 2026-12-23): New Task opens the one New Task dialog. A task from a repository is a checkbox in that
	// dialog, so there is no caret and no menu here.
	var newTodoBtn = el('button', 'bp-plus', 'New Task'); newTodoBtn.type = 'button'; newTodoBtn.id = 'bp-newtodo';
	newTodoBtn.addEventListener('click', function () { showNewTodo(); });
	top.appendChild(newTodoBtn);
	top.appendChild(el('span', 'spacer'));
	// Centre: the open todo/project name + ▾ switcher (see setTopTitle / buildTopName).
	top.appendChild((function () { var d = el('span', 'bp-top-title'); d.id = 'bp-top-title'; return d; })());
	// The open PROJECT's own controls (issues, host, seat, model, upgrade) sit right of its name, and its context meter + Compact button
	// just left of the username: one row, no second toolbar (owner 2026-12-04). Filled by mountProject, emptied by renderRight.
	top.appendChild((function () { var d = el('span', 'bp-top-proj'); d.id = 'bp-top-proj'; return d; })());
	top.appendChild(el('span', 'spacer'));
	// Two meters side by side, same look (legend + reading over a bar, no button chrome): the Claude plan usage (filled by initUsageWatch,
	// the same fetch that drives the sidebar bars; a click opens the details) and, for a project, its session's context (bp-top-cx).
	top.appendChild((function () { var d = el('span', 'bp-usage-mini-slot'); d.id = 'bp-usage-mini-slot'; return d; })());
	top.appendChild((function () { var d = el('span', 'bp-top-cx'); d.id = 'bp-top-cx'; return d; })());
	// The username is the SETTINGS button (2026-10-07): opens the settings modal
	// (for now: the appearance / palette picker). On narrow screens the long
	// email hides and only the ⚙ shows, so settings stay reachable on mobile.
	var who = el('button', 'who'); who.type = 'button'; who.title = 'Settings';
	who.appendChild(el('span', 'bp-who-name', BOOT.user || ''));
	who.appendChild(el('span', 'bp-who-gear', '⚙'));
	who.addEventListener('click', function () { showSettings(); });
	// Site-extension slot (BPExt.init hooks.topbarSlot): empty unless an operator's extension fills it. Just left of the username (owner 2026-12-14).
	top.appendChild((function () { var d = el('span', 'bp-ext-topbar'); d.id = 'bp-ext-topbar'; return d; })());
	top.appendChild(who); // log out lives in ⚙ Settings > Account; Log out of Claude is under Settings > Claude
	app.appendChild(top);

	var main = el('div', 'bp-main');
	var left = el('div', 'bp-left');
	// When the open project's context meter, Compact and Stop do not fit the top bar they sit here, at the top of the ☰ panel
	// (placeCx measures and moves the one group between the two slots). A press on one of them closes the drawer.
	var leftCx = el('div', 'bp-left-cx'); leftCx.id = 'bp-left-cx'; left.appendChild(leftCx);
	leftCx.addEventListener('click', function (e) { if (e.target.closest && e.target.closest('.bp-cx-btn, .bp-cx-stop, .bp-cx-item')) closeDrawer(); });

	// 1. (the search row + 🕸 graph button left the column 2026-11-09: search and the graph button live in the header-name
	// quick switcher, openSwitcher)

	// 2. today summary (Journal)
	left.appendChild((function () { var d = el('div'); d.id = 'bp-today'; return d; })());

	// 3. The hidden "title. question" form (owner 2026-11-21: the New task / New project wizards replaced the box).
	// (The + next to Ask in the top bar replaced the New Task / New Project buttons that stood here.)
	// The hidden form the top-bar 🎤 still submits ("title. question", split by createTodo).
	var addrow = el('form', 'bp-addrow'); addrow.hidden = true;
	var addin = el('input'); addin.setAttribute('autocomplete', 'off');
	addrow.appendChild(addin);
	left.appendChild(addrow);
	// The top-bar 🎤 drives that hidden form. Spoken text is shaped into the
	// "title. question" form createTodo already splits on: a keyword title, and
	// the FULL transcript as the question the AI is asked (2026-09-18).
	// A review ("Let me edit the text before it is sent") has no box to land in here (the form is hidden: the text was lost,
	// owner 2026-12-11), so it opens the New todo dialog with the text in its question box.
	if (askMic) wireMic(askMic, addin, addrow, function (t) { var k = keywordTitle(t); return k ? k + '. ' + t : t; }, function (t) { showNewTodo(t); });

	// 4. TASKS (owner 2026-12-21: RECENT and TASKS are one section): a switch Recent | Tree and ⤢ All (All tasks); Recent = the recent items
	// (todos + projects, most-recent first), Tree = the top-level open tasks, expandable (renderLeftTree).
	var bpRecFold = foldSection(left, 'TASKS', 'bp_tasks_collapsed', 'bp-tasks', 'bp-tasks');
	var recBox = el('div', 'bp-recents'); recBox.id = 'bp-recents'; bpRecFold.body.appendChild(recBox);
	var ltBox = el('div', 'bp-ltree'); ltBox.id = 'bp-ltree'; ltBox.setAttribute('role', 'tree'); ltBox.setAttribute('aria-label', 'Tasks'); bpRecFold.body.appendChild(ltBox);
	lt.recBox = recBox; lt.treeBox = ltBox;
	buildTasksHead(bpRecFold);
	// Search icon at the right of the RECENT head, there whether the panel is open or closed: the header-name quick switcher (owner, 2026-11-11).
	var recSearch = el('button', 'bp-fold-act bp-fold-search', '🔍'); recSearch.type = 'button';
	scTitle(recSearch, 'Search tasks, projects and the journal', 'switcher'); recSearch.setAttribute('aria-label', 'Search');
	recSearch.addEventListener('click', function () { openSwitcher(); });
	// Calendar: a calendar page showing TODAY's date, left of the search icon (owner, 2026-11-23; it was a top-bar emoji for a
	// day, whose glyph shows a fixed July 17). Drawn for every member; it opens the Calendar view. buildCalButton is the ONE icon builder (this, the
	// project terminal's bottom bar and the todo chat's bottom bar).
	// 🕸 Mind Graph: left of the all-projects calendar (owner, 2026-11-29; it was in the search list before).
	var recGraph = el('button', 'bp-fold-act bp-fold-search bp-fold-graph', '🕸'); recGraph.type = 'button';
	recGraph.title = 'Mind Graph: how your tasks, projects and journal link together'; recGraph.setAttribute('aria-label', 'Mind Graph');
	recGraph.addEventListener('click', function () { showView('graph', 0); });
	bpRecFold.extra.appendChild(recGraph);
	bpRecFold.extra.appendChild(buildCalButton('bp-fold-act', 'Calendar', function () { showView('calendar', 0); }));
	bpRecFold.extra.appendChild(recSearch);
	paintTasksMode();
	// 4b. SESSIONS — every active todo / terminal session with a full-size mascot (renderSessionsPanel, fed by
	// watchMinds' poll); "all ▸" opens the full Sessions view (every host, idle sessions too).
	set_bpSessFold(foldSection(left, 'SESSIONS', 'bp_sessions_collapsed', 'bp-sess-panel', 'bp-sess-panel'));
	var allSess = el('button', 'bp-fold-act', 'all ▸'); allSess.type = 'button';
	allSess.title = 'Every live Claude / OpenCode session on every host';
	allSess.addEventListener('click', function () { showView('sessions', 0); });
	bpSessFold.extra.appendChild(allSess);
	renderSessionsPanel(sessPanel.last || {});

	// The project selector lives in Settings > Browse (2026-11-11); the tasks by state are the TASKS section above.

	main.appendChild(left);
	var resizer = el('div', 'bp-resizer'); resizer.id = 'bp-resizer';
	main.appendChild(resizer);
	var right = el('div', 'bp-right'); right.id = 'bp-right';
	main.appendChild(right);
	var backdrop = el('div', 'bp-backdrop'); backdrop.id = 'bp-backdrop';
	main.appendChild(backdrop);
	app.appendChild(main);

	// restore persisted left-panel width + collapsed state
	try {
		var savedW = localStorage.getItem('bp_left_w'); if (savedW) main.style.setProperty('--left-w', savedW);
		if (localStorage.getItem('bp_left_collapsed') === '1') main.classList.add('left-collapsed');
	} catch (e) {}
	// ☰ : narrow → slide the drawer; wide → collapse/expand the left panel
	menu.addEventListener('click', function () {
		if (isNarrow()) { main.classList.toggle('drawer-open'); } else {
			main.classList.toggle('left-collapsed');
			try { localStorage.setItem('bp_left_collapsed', main.classList.contains('left-collapsed') ? '1' : '0'); } catch (e) {}
		}
		paintMenuBadge();
	});
	backdrop.addEventListener('click', function () { main.classList.remove('drawer-open'); });
	wireResizer(resizer, main);

	addrow.addEventListener('submit', function (e) { e.preventDefault(); var v = addin.value.trim(); if (v) { createTodo(v); addin.value = ''; } });
	document.addEventListener('keydown', onHotkey);
	// Configurable shortcuts (SHORTCUTS registry, Settings > Keyboard shortcuts): two generic handlers. (1) CAPTURE, the `cap` actions
	// (Ctrl+K switcher, Ctrl+Shift+S checkpoint): beat any field binding and the browser's own (Save), stopPropagation, work with a
	// dialog open. (2) BUBBLE, the rest: never while a dialog is open; a key WITHOUT Ctrl/Alt never acts while the caret is in a
	// text field (typing `<` types `<`); preventDefault only when the action ran. The Terminal group lives in the iframe's own handler.
	function runShortcuts(e, capPhase) {
		var k = keyOf(e); if (!k) return;
		if (!capPhase) {
			if (document.querySelector('.bp-modal-ov')) return;
			var t = e.target, typing = t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || ''));
			if (typing && !/^(Ctrl|Alt)\+/.test(k)) return;
		}
		for (var i = 0; i < SHORTCUTS.length; i++) {
			var a = SHORTCUTS[i]; if (a.group === 'Terminal' || !!a.cap !== capPhase || !keyMatches(shortcutKey(a), k)) continue;
			if (a.run()) { e.preventDefault(); if (capPhase) e.stopPropagation(); return; }
		}
	}
	document.addEventListener('keydown', function (e) { runShortcuts(e, true); }, true);
	document.addEventListener('keydown', function (e) { runShortcuts(e, false); });
	// Pane switch (ToDo ↔ AI/terminal) + switcher, PARITY across platforms: the
	// modifier is Ctrl on Linux, Cmd on macOS (macOS reserves plain Ctrl+Up/Down for
	// Mission Control / App Exposé, so the app never sees them — Cmd+Up/Down is the
	// mac equivalent, mirroring Cmd/Ctrl+K and Cmd/Ctrl+Enter elsewhere). So:
	//   (Ctrl/Cmd)+Up/Down      = switch panes
	//   (Ctrl/Cmd)+Shift+Up     = quick-switcher  (+ Cmd/Ctrl+K)
	// preventDefault only fires when a pane actually switches, so it's a no-op (and
	// text-nav is preserved) outside the project split.
	// (The two pane keys are the pane_up / pane_down actions; the Shift+Up alias for the switcher stays fixed.)
	document.addEventListener('keydown', function (e) {
		if ((e.ctrlKey || e.metaKey) && !e.altKey && e.shiftKey && e.key === 'ArrowUp') { e.preventDefault(); openSwitcher(); }
	});
}

// ---- left: today summary ----------------------------------------------
export function renderToday() {
	var box = document.getElementById('bp-today'); if (!box) return;
	box.innerHTML = '';
	var card = el('div', 'today-card' + (state.view.type === 'journal' && state.view.id === state.today.id ? ' sel' : ''));
	var head = el('div', 'today-head');
	head.appendChild(el('span', 'today-title', 'Today'));
	head.appendChild(el('span', 'today-date', state.today.date));
	card.appendChild(head);
	// Owner 2026-11-08: an empty day is ONE row (head only) - no "(empty)" line and no open-todo count (the todo list below says it).
	var p = preview(state.today.content, 90);
	if (p) card.appendChild(el('div', 'today-prev', p));
	card.title = p ? 'Open today' : 'Open today - click to write';
	card.addEventListener('click', function () { showView('journal', state.today.id); });
	box.appendChild(card);
}

// ---- left: projects dropdown ------------------------------------------
export function renderProjects() {
	if (topNameSync) topNameSync();
	var box = document.getElementById('bp-projects'); if (!box) return; // only exists while the Settings modal is open
	box.innerHTML = '';
	if (state.projectsError && state.projectsError !== GH_CONNECT) {
		var warn = el('div', 'bp-proj-warn');
		if (state.projectsError === GH_CONNECT) {
			warn.appendChild(document.createTextNode('Optional: list your GitHub repositories here. '));
			var cbtn = el('button', 'bp-gh-connect', 'Connect GitHub'); cbtn.type = 'button'; cbtn.addEventListener('click', function () { githubConnect(); }); warn.appendChild(cbtn);
		} else warn.textContent = 'Projects: ' + state.projectsError;
		box.appendChild(warn); return;
	}
	var sel = el('select'); sel.id = 'bp-proj-select';
	var def = el('option', null, state.projects.length ? 'Choose a project…' : 'No projects'); def.value = '';
	sel.appendChild(def);
	state.projects.forEach(function (p) {
		var o = el('option', null, p.name || p.path); o.value = String(p.id);
		if (state.view.type === 'project' && String(state.view.id) === String(p.id)) o.selected = true;
		sel.appendChild(o);
	});
	sel.addEventListener('change', function () { if (sel.value) { showView('project', sel.value); } });
	var prow = el('div', 'bp-browse-row'); prow.appendChild(sel);
	var gear = el('button', 'bp-gear', '⚙'); gear.type = 'button'; gear.title = 'Manage projects'; gear.setAttribute('aria-label', 'Manage projects');
	gear.addEventListener('click', function () { showView('manage-projects', 0); });
	prow.appendChild(gear); box.appendChild(prow);
}

// ---- left: recent items (todos + projects) -----------------------------
var TODO_ICON = '📝', PROJ_ICON = '👷', JOURNAL_ICON = '📓', EVENT_ICON = '📅';
// An event in the RECENT list and the switcher / search list (owner 2026-12-16): the calendar icon and its day as "MM/DD " before the title.
// The days come with GET calendar/counts (calCounts.ev: task id -> YYYY-MM-DD, a repeat's next day); '' = not an event (or not known yet).
function evDay(r) { var d = r.type === 'todo' && calCounts && calCounts.ev && calCounts.ev[r.id]; return d ? d.slice(5, 7) + '/' + d.slice(8, 10) + ' ' : ''; }
function itemIcon(r) { return r.type === 'tasks' ? '⤢' : r.type === 'project' ? PROJ_ICON : r.type === 'journal' ? JOURNAL_ICON : evDay(r) ? EVENT_ICON : TODO_ICON; }
// Quick-switcher (Cmd/Ctrl+K): recents first, then every open todo + project, deduped,
// type-to-filter, ↑/↓ + Enter to switch. Fast keyboard switching across the journal.
// Recents in LAST-ACCESSED order (owner, 2026-11-09; the switcher and the left RECENT panel): an item's stamp is the later of the
// member opening it (the server's recents ts, seconds; the optimistic local bump is ms) and its mind's last activity (a session's
// hook stamp / a todo's newest chat turn), so a project whose terminal is working, or a todo whose chat just answered, rises to the
// top without being pinned. An active item not in the recents yet joins them on its activity stamp. Archived todos are left out.
// The name of a project wherever it is listed (owner 2026-12-22: "use the task title"): the task's title, which IS that name (the
// server's label), never the whole path. (The "parent folders in the name" setting is gone, 2026-12-22.)
// The name of the project that has this folder path (state.projects), else the folder's last name: for a place that has only a path.
export function projectNameFor(path) {
	var p = (state.projects || []).filter(function (x) { return (x.full_path || x.path) === path; })[0];
	return (p && p.name) || String(path || '').split('/').pop();
}
function recentTitle(type, id, title) {
	if (type !== 'project') return title;
	var p = (state.projects || []).filter(function (x) { return String(x.id) === String(id); })[0];
	return (p && p.name) || title;
}
function recentsByAccess() {
	var arch = {}; (state.archived || []).forEach(function (t) { arch['t' + t.id] = 1; });
	var byItem = mindsByItem(), rec = [], has = {};
	function stamp(ts) { ts = Number(ts) || 0; return ts < 1e12 ? ts * 1000 : ts; }
	(state.recents || []).forEach(function (r) {
		if (r.type === 'todo' && arch['t' + r.id]) return;
		var k = r.type + ':' + r.id, a = byItem[k]; has[k] = 1;
		rec.push({ type: r.type, id: r.id, title: recentTitle(r.type, r.id, r.title), ts: Math.max(stamp(r.ts), a ? a.m.acc : 0) });
	});
	Object.keys(byItem).forEach(function (k) { if (has[k]) return; var a = byItem[k], c = k.indexOf(':'); rec.push({ type: k.slice(0, c), id: k.slice(c + 1), title: recentTitle(k.slice(0, c), k.slice(c + 1), a.title), ts: a.m.acc }); });
	// one task, one row: a task with a folder is stored as project:-N when its folder
	// view was opened and as todo:N when the task was; the folder row stays (it opens the whole view) and takes the later stamp
	var proj = {}; rec.forEach(function (r) { if (r.type === 'project' && Number(r.id) < 0) proj[-Number(r.id)] = r; });
	rec = rec.filter(function (r) { var tw = r.type === 'todo' && proj[Number(r.id)]; if (tw) tw.ts = Math.max(tw.ts, r.ts); return !tw; });
	return rec.sort(function (a, b) { return b.ts - a.ts; });
}
export function bpSwitcherItems() {
	var seen = {}, out = [];
	var arch = {}; (state.archived || []).forEach(function (t) { arch['t' + t.id] = 1; });
	// one task, one row (owner 2026-12-22): a task with a folder is listed once, as its project (the folder view), by its title
	var hasFolder = {}; (state.projects || []).forEach(function (p) { if (p.task) hasFolder[p.task] = 1; });
	function add(type, id, title) {
		var k = type + ':' + id; if (seen[k] || (type === 'todo' && hasFolder[id])) return; seen[k] = 1;
		var pj = type === 'project' ? (state.projects || []).filter(function (x) { return String(x.id) === String(id); })[0] : null;
		out.push({ type: type, id: id, title: title || (type + ' ' + id), alt: pj && pj.title && pj.title !== title ? pj.title : '' }); // alt = the raw title of a project: found by it and by its shown name
	}
	add('tasks', 0, 'All tasks'); // the whole tree (view type 'tasks')
	recentsByAccess().forEach(function (r) { add(r.type, r.id, r.title); }); // snapshot: once per switcher open
	(state.todos || []).forEach(function (t) { add('todo', t.id, t.title); });
	(state.projects || []).forEach(function (p) { add('project', p.id, p.name || p.path || p.full_path); });
	return out;
}
// Top-bar name slot (2026-10-30): the open todo's / project's name lives in the
// CENTRE of the page header (not in the view's own head row), always with a ▾
// caret that opens the quick-switcher — todos and projects look and work alike.
// renderRight clears the slot on every view change; the todo/project renderers fill it.
export function setTopTitle(node) {
	var slot = document.getElementById('bp-top-title'); if (!slot) return;
	slot.innerHTML = ''; if (node) slot.appendChild(node);
	fitTopName(); watchTopName();
}
// Fit the header name to the room between the bar's left and right button groups:
// the font shrinks from 22px toward 11px until the whole name fits (ellipsis only
// past that floor). Room = the two flex:1 spacers + the slot itself — exact and
// independent of the neighbours' margins. Re-fits when the bar or any neighbour
// resizes (the usage meter appears late, the phone rotates) — the
// observer is NOT on the slot, since the slot's own size follows the font.
var TOP_NAME_MAX = 22, TOP_NAME_MIN = 11;
export function fitTopName() {
	var slot = document.getElementById('bp-top-title'), txt = slot && slot.querySelector('.bp-top-name-txt'); if (!txt) return;
	var top = slot.parentNode, wrap = txt.parentNode;
	var room = slot.offsetWidth;
	Array.prototype.forEach.call(top.querySelectorAll(':scope > .spacer'), function (sp) { room += sp.offsetWidth; });
	var icons = 0; Array.prototype.forEach.call(wrap.children, function (c) { if (c !== txt) icons += c.offsetWidth + 2; });
	var pad = txt.offsetWidth - txt.clientWidth + 8; // borders + the 4px side paddings
	txt.style.fontSize = TOP_NAME_MAX + 'px';
	var full = txt.scrollWidth - 8; // text width at the max size
	var avail = room - icons - pad - 4;
	var size = full > 0 && avail < full ? Math.floor(TOP_NAME_MAX * avail / full) : TOP_NAME_MAX;
	size = Math.max(TOP_NAME_MIN, Math.min(TOP_NAME_MAX, size)); txt.style.fontSize = size + 'px';
	while (size > TOP_NAME_MIN && txt.scrollWidth > txt.clientWidth + 1) { size--; txt.style.fontSize = size + 'px'; } // the sum can be off (font metrics): never leave the name cut at a size it could still shrink from
}
// FIT, not a pixel width (owner 2026-12-10): the open project's context group (meter, Compact, Stop) is drawn in the fullest layout
// that FITS the top bar as it is right now: 'full' (icons + labels), else 'icons', else 'drawer' (the top of the ☰ panel, labels
// shown). What the bar needs is measured, never guessed from the window width: every visible neighbour's real width, the bar's gaps and
// padding, the name at a readable size (TOP_NAME_FIT px, at most 220px of it), and the group's own width in each layout (a hidden
// clone, so the real node never moves while measuring). Run by the bar's ResizeObserver (watchTopName) and when the group is built.
var TOP_NAME_FIT = 16;
function cxFit(g) {
	var top = document.querySelector('.bp-top'), slot = document.getElementById('bp-top-cx'); if (!top || !slot) return { fit: 'full', usage: true };
	var cs = getComputedStyle(top), room = top.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight), gap = parseFloat(cs.columnGap) || 0;
	var need = 0, n = 1, name = 0, usage = 0; // n counts the slot itself
	top.classList.remove('bp-no-usage'); // measured as if shown: placeCx decides
	var shown = slot.style.display; slot.style.display = 'none'; // measure the neighbours WITHOUT the group: a crowded bar squeezes them, and the answer must not depend on the layout being judged
	Array.prototype.forEach.call(top.children, function (c) {
		if (c === slot || getComputedStyle(c).display === 'none') return;
		n++;
		if (c.classList.contains('spacer')) return;
		if (c.classList.contains('bp-usage-mini-slot')) { var um = getComputedStyle(c); usage = c.offsetWidth + (parseFloat(um.marginLeft) || 0) + (parseFloat(um.marginRight) || 0) + gap; n--; return; }
		var txt = c.id === 'bp-top-title' && c.querySelector('.bp-top-name-txt');
		if (!txt) { need += Math.max(c.offsetWidth, c.scrollWidth); return; } // scrollWidth: a neighbour the crowded bar has squeezed still counts at its full width (else the answer would depend on the layout being judged)
		var icons = 0; Array.prototype.forEach.call(txt.parentNode.children, function (k) { if (k !== txt) icons += k.offsetWidth + 2; });
		var was = txt.style.fontSize; txt.style.fontSize = TOP_NAME_MAX + 'px';
		var full = txt.scrollWidth - 8, pad = txt.offsetWidth - txt.clientWidth + 8;
		txt.style.fontSize = was;
		name = Math.min(220, full * TOP_NAME_FIT / TOP_NAME_MAX); need += name + icons + pad + 4;
	});
	slot.style.display = shown;
	need += gap * (n - 1);
	function width(layout) {
		var c = g.cloneNode(true); c.setAttribute('data-fit', layout); c.style.cssText = 'position:absolute;left:0;top:0;visibility:hidden;pointer-events:none';
		top.appendChild(c); var w = c.offsetWidth; c.remove(); return w;
	}
	// The plan-usage meter is the first thing to go (owner 2026-12-10): it stays only while the name keeps a fifth more than its readable
	// width beside it; the same bars are in the ☰ panel. Order: labels + usage, icons + usage, labels, icons, then the drawer.
	var wf = width('full'), wi = width('icons'), withU = need + usage + name * 0.2;
	var fit = usage && withU + wf <= room ? 'full' : usage && withU + wi <= room ? 'icons' : null;
	if (fit) return { fit: fit, usage: true };
	fit = need + wf <= room ? 'full' : need + wi <= room ? 'icons' : 'drawer';
	return { fit: fit, usage: !usage ? true : fit === 'drawer' && withU <= room };
}
export function placeCx() {
	var g = document.querySelector('#bp-top-cx > .bp-cx, #bp-left-cx > .bp-cx');
	if (g) {
		// cxFit's sum is the first guess; the laid-out bar is the judge (owner 2026-12-10: in a browser with wider fonts the sum said "fits"
		// and the name was cut). Each layout is applied for real and kept only if the name is whole at its readable size (a fifth more
		// beside the usage meter); else the next smaller one: labels + usage, icons + usage, labels, icons, the drawer.
		var r = cxFit(g), bar = document.querySelector('.bp-top'), txt = bar && bar.querySelector('#bp-top-title .bp-top-name-txt');
		var order = [['full', true], ['icons', true], ['full', false], ['icons', false], ['drawer', r.usage], ['drawer', false]];
		var hasU = !!(bar && bar.querySelector('.bp-usage-mini-slot') && bar.querySelector('.bp-usage-mini-slot').firstChild);
		var i = 0; while (i < order.length - 1 && !(order[i][0] === r.fit && order[i][1] === r.usage)) i++;
		for (; i < order.length; i++) {
			var fit = order[i][0], t = document.getElementById(fit === 'drawer' ? 'bp-left-cx' : 'bp-top-cx');
			if (bar) bar.classList.toggle('bp-no-usage', !order[i][1]);
			if (g.getAttribute('data-fit') !== fit) g.setAttribute('data-fit', fit);
			if (t && g.parentNode !== t) t.appendChild(g);
			if (!txt || i === order.length - 1) break;
			var was = txt.style.fontSize; txt.style.fontSize = Math.min(TOP_NAME_MAX, TOP_NAME_FIT * (order[i][1] && hasU ? 1.2 : 1)) + 'px';
			var cut = txt.scrollWidth > txt.clientWidth + 1 || bar.scrollWidth > bar.clientWidth + 1;
			txt.style.fontSize = was;
			if (!cut) break;
		}
	}
	else { var b0 = document.querySelector('.bp-top'); if (b0) b0.classList.remove('bp-no-usage'); }
	fitTopName();
}
export function closeDrawer() { var m = document.querySelector('.bp-main'); if (m) m.classList.remove('drawer-open'); }
function wireResizer(resizer, main) {
	var dragging = false;
	// bp-dragging blanks pointer-events on iframes during the drag (see
	// dragTodoSplit — the terminal iframe otherwise eats mousemove/mouseup).
	resizer.addEventListener('mousedown', function (e) { dragging = true; resizer.classList.add('active'); document.body.style.userSelect = 'none'; document.body.classList.add('bp-dragging'); e.preventDefault(); });
	document.addEventListener('mousemove', function (e) { if (!dragging) return; main.style.setProperty('--left-w', Math.min(560, Math.max(200, e.clientX)) + 'px'); });
	function endDrag() {
		if (!dragging) return; dragging = false; resizer.classList.remove('active'); document.body.style.userSelect = ''; document.body.classList.remove('bp-dragging');
		try { localStorage.setItem('bp_left_w', getComputedStyle(main).getPropertyValue('--left-w').trim()); } catch (e) {}
	}
	document.addEventListener('mouseup', endDrag);
	window.addEventListener('blur', endDrag);
}
var topNameRO = null;
function watchTopName() {
	if (topNameRO || typeof ResizeObserver === 'undefined') return;
	var top = document.querySelector('.bp-top'); if (!top) return;
	topNameRO = new ResizeObserver(function () { placeCx(); }); // the context group first (it may leave or enter the bar), then the name
	topNameRO.observe(top);
	Array.prototype.forEach.call(top.children, function (c) { if (c.id !== 'bp-top-title' && !c.classList.contains('spacer')) topNameRO.observe(c); });
}
// nameNode: the name span — a click on it or on the ▾ opens the switcher (todo and
// project alike). onEdit (todos): adds a ✎ that opens the rename modal. Both buttons
// keep focus where it was (mousedown preventDefault — the todo view's bare-letter
// hotkeys fire whenever focus lands on <body>).
// nameNode (a BUTTON: the name itself opens the switcher, owner 2026-11-08 - no ▾) + [✎ rename] (todos). Project settings are
// reached from the Manage-projects pane's ⚙ only (the header gear went 2026-11-09: rarely needed).
export function buildTopName(nameNode, onEdit) {
	var wrap = el('span', 'bp-top-name');
	nameNode.type = 'button'; scTitle(nameNode, 'Switch task or project', 'switcher');
	nameNode.addEventListener('mousedown', function (e) { e.preventDefault(); });
	nameNode.addEventListener('click', function () { openSwitcher(); });
	wrap.appendChild(nameNode);
	if (onEdit) {
		var pen = el('button', 'bp-top-name-caret bp-top-name-edit', '✎'); pen.type = 'button'; pen.title = 'Rename';
		pen.addEventListener('mousedown', function (e) { e.preventDefault(); });
		pen.addEventListener('click', onEdit);
		wrap.appendChild(pen);
	}
	return wrap;
}
export function openSwitcher() {
	if (document.getElementById('bp-switcher-ov')) return;
	var all = bpSwitcherItems(), view = all, sel = 0;
	var prevFocus = document.activeElement; // restored on a dismiss (Esc / backdrop) so a todo's hotkeys don't inherit <body> focus
	var ov = el('div', 'bp-modal-ov'); ov.id = 'bp-switcher-ov';
	var box = el('div', 'bp-switcher');
	var input = el('input', 'bp-switcher-input'); input.type = 'text'; input.placeholder = 'Switch to a task or project…';
	input.setAttribute('autocapitalize', 'off'); input.setAttribute('autocorrect', 'off'); input.spellcheck = false;
	var listEl = el('div', 'bp-switcher-list');
	// (the 🕸 graph button left the search list for the RECENT head, left of the calendar: owner, 2026-11-29)
	var top = el('div', 'bp-switcher-top'); top.appendChild(input);
	box.appendChild(top); box.appendChild(listEl); ov.appendChild(box); document.body.appendChild(ov);
	// Content hits (journal entries + todos whose text matches, contentSearch) follow the title matches under a divider, 250 ms after
	// typing stops; a hit already listed by title is skipped. Arrow keys and Enter treat them like any row.
	var hits = [], hitsQ = '';
	var fetchHits = debounce(function (q) {
		if (q.length < 2) return;
		contentSearch(q).then(function (list) { if (q !== input.value.trim().toLowerCase() || !document.body.contains(ov)) return; hits = list; hitsQ = q; applyFilter(true); });
	}, 250);
	// A todo or project that is not idle (its mind is working / asking / answered in the last GET minds) shows the animated mascot
	// in that state instead of its icon (owner, 2026-11-09). One rig per row for the life of the switcher: filtering re-parents the
	// face node, so an animation never restarts; every rig is destroyed on close.
	var faces = {};
	function faceFor(r) {
		var m = window.BPMascot ? mindForItem(r.type, r.id) : null; if (!m) return null;
		var k = r.type + ':' + r.id, f = faces[k];
		if (!f) { var n = el('span', 'bp-switcher-face'); f = faces[k] = { node: n, rig: window.BPMascot.mount(n, { size: 24 }), state: '' }; }
		var fk = m.state + '/' + (m.doing || '');
		if (f.state !== fk) { f.state = fk; f.rig.set(mindRigState(m.state, m.doing)); f.node.setAttribute('data-state', m.state); f.node.title = MIND_LABEL[m.state] || m.state; }
		return f.node;
	}
	function render() {
		listEl.innerHTML = '';
		if (!view.length) { listEl.appendChild(el('div', 'bp-switcher-empty', 'No matches')); return; }
		view.forEach(function (r, i) {
			if (r.hit && !(i && view[i - 1].hit)) listEl.appendChild(el('div', 'bp-switcher-sec', 'CONTENT MATCHES'));
			var row = el('div', 'bp-switcher-row' + (i === sel ? ' sel' : ''));
			row.appendChild(faceFor(r) || el('span', 'bp-recent-ico', itemIcon(r)));
			var t = el('span', 'bp-switcher-title', evDay(r) + r.title); row.appendChild(t);
			if (r.prev) t.appendChild(el('span', 'bp-switcher-prev', r.prev));
			row.addEventListener('mousedown', function (e) { e.preventDefault(); choose(r); });
			listEl.appendChild(row);
		});
		var s = listEl.children[sel]; if (s && s.scrollIntoView) { s.scrollIntoView({ block: 'nearest' }); }
	}
	function applyFilter(keepSel) { // keepSel: hits arriving below must not snap the arrowed selection back to the top
		var q = input.value.trim().toLowerCase();
		view = q ? all.filter(function (r) { return (r.title || '').toLowerCase().indexOf(q) !== -1 || (r.alt || '').toLowerCase().indexOf(q) !== -1; }) : all;
		if (q && q === hitsQ) {
			var shown = {}; view.forEach(function (r) { shown[r.type + ':' + r.id] = 1; });
			hits.forEach(function (h) { if (!shown[h.type + ':' + h.id]) view.push({ type: h.type, id: h.id, title: h.title, prev: h.prev, hit: true }); });
		} else if (q) fetchHits(q);
		sel = keepSel ? Math.min(sel, Math.max(0, view.length - 1)) : 0; render();
	}
	function choose(r) { close(); showView(r.type, r.id); }
	function close(dismiss) {
		document.removeEventListener('keydown', onKey, true); ov.remove();
		Object.keys(faces).forEach(function (k) { if (faces[k].rig) faces[k].rig.destroy(); }); faces = {};
		if (dismiss && prevFocus && prevFocus !== document.body && document.body.contains(prevFocus) && prevFocus.focus) prevFocus.focus();
	}
	function onKey(e) {
		if (e.key === 'Escape') { e.preventDefault(); close(true); }
		else if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(sel + 1, view.length - 1); render(); }
		else if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(sel - 1, 0); render(); }
		else if (e.key === 'Enter') { e.preventDefault(); if (view[sel]) { choose(view[sel]); } }
	}
	input.addEventListener('input', function () { applyFilter(false); });
	document.addEventListener('keydown', onKey, true);
	ov.addEventListener('mousedown', function (e) { if (e.target === ov) { close(true); } });
	render(); input.focus();
}
export function renderRecents() {
	var box = document.getElementById('bp-recents'); if (!box) return;
	box.innerHTML = '';
	// Last-accessed order (recentsByAccess; archived todos live in the ARCHIVED dropdown, not here). The minds poll re-renders this
	// panel when the order changes (renderRecentsIfMoved), so a project whose terminal just worked climbs without a reload.
	var items = recentsByAccess().slice(0, 10);
	box.setAttribute('data-sig', items.map(function (r) { return r.type + ':' + r.id; }).join('|'));
	if (!items.length) { box.appendChild(el('div', 'bp-recents-empty', 'Nothing yet — open a task or project.')); return; }
	var need = [];
	items.forEach(function (r) {
		var sel = (state.view.type === r.type && String(state.view.id) === String(r.id)) || (r.type === 'project' && state.view.type === 'todo' && Number(state.view.id) === -Number(r.id));
		var row = el('div', 'bp-recent' + (sel ? ' sel' : ''));
		// a task (or a task's folder) takes the one task icon (rule E: taskIcon) once its row is known; the journal keeps its own
		var tid = recentTaskId(r), tr = tid ? taskRowCache[tid] : null;
		if (tid && !tr) need.push(tid);
		row.appendChild(tr ? taskIcon(tr) : el('span', 'bp-recent-ico', itemIcon(r)));
		row.appendChild(el('span', 'bp-recent-title', evDay(r) + (r.title || (r.type + ' ' + r.id))));
		row.title = (r.type === 'project' ? 'Project: ' : evDay(r) ? 'Event: ' : 'Task: ') + (r.title || r.id);
		row.addEventListener('click', function () { showView(r.type, r.id); });
		box.appendChild(row);
	});
	// the rows are asked for again on each draw (at most every 2 s): a task that became an event, or changed state, gets its icon (no loop: a
	// second draw happens only when a row changed)
	var ids = items.map(recentTaskId).filter(function (x) { return x > 0; }), sig = function () { return JSON.stringify(ids.map(function (x) { return taskRowCache[x] || null; })); }, was = sig();
	if (ids.length && (need.length || Date.now() - (renderRecents.at || 0) > 2000)) { renderRecents.at = Date.now(); loadTaskRows(ids).then(function () { if (sig() !== was) renderRecents(); }); }
}
function recentTaskId(r) { if (r.type === 'todo') return Number(r.id) || 0; if (r.type === 'project') { var p = (state.projects || []).filter(function (x) { return String(x.id) === String(r.id); })[0]; return p && p.registry ? taskOfProject(p) : 0; } return 0; }
export function renderRecentsIfMoved() {
	var box = document.getElementById('bp-recents'); if (!box) return;
	var sig = recentsByAccess().slice(0, 10).map(function (r) { return r.type + ':' + r.id; }).join('|');
	if (sig !== box.getAttribute('data-sig')) renderRecents();
}
// Move an item to the front of the in-memory recents (the server persists on
// the /view POST); keeps the sidebar live without a reload.
export function bumpRecent(type, id, title) {
	if (type !== 'todo' && type !== 'project') return;
	state.recents = (state.recents || []).filter(function (r) { return !(r.type === type && String(r.id) === String(id)); });
	state.recents.unshift({ type: type, id: id, title: title || '', ts: Date.now() });
	state.recents = state.recents.slice(0, 20);
	renderRecents();
}
// Order+identity signature (ignores ts, which differs ms-vs-seconds between the
// optimistic local bump and the server's stored value) — so the poll only re-renders
// on a REAL change, never churns.
function recentsSig(list) {
	return (list || []).map(function (r) { return r.type + ':' + r.id + ':' + (r.title || ''); }).join('|');
}
// Pull the server's canonical RECENT list so adds/selects/removes made in OTHER
// clients (or other devices) show up here without a reload. Server-authoritative:
// it already prunes archived/deleted todos.
export function pollRecents(returning) {
	if (document.hidden) return;
	api('GET', BP + 'recents').then(function (r) {
		var sv = (r && r.recents) || [];
		if (recentsSig(sv) !== recentsSig(state.recents)) { state.recents = sv; renderRecents(); }
		if (r) mascotSkinRemote(r.skin);
		if (r && r.theme && r.theme !== themeNow) { set_themeNow(r.theme); if (themePrefs().mode === 'schedule') themeApply(); }
		versionSeen(r && r.app_version);
		revSeen(r && r.rev);
	}).catch(function () {});
}
// ---- version watch -----------------------------------------------------
// An installed PWA (mobile home-screen app) or a desktop app-mode window keeps
// this SPA in memory and does NOT reliably re-fetch its JS when you reopen it —
// so it can silently run stale code (the source of much grief). Show the loaded
// build, and when the server's asset version changes, reload quietly (see versionSeen below).
// The mechanism bootstraps on the first clean load that includes BOOT.app_version;
// a page old enough to lack it shows "build ?" — itself a clear "you're stale" tell.
function fmtVersion(v) {
	var n = parseInt(v, 10);
	if (!n) return '?';
	var d = new Date(n * 1000), p = function (x) { return (x < 10 ? '0' : '') + x; };
	return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
export function initVersionWatch() {
	var booted = String(BOOT.app_version || '');
	var chip = el('div', 'bp-ver-chip', 'build ' + fmtVersion(booted));
	chip.title = 'Loaded build — tap to force a fresh reload';
	chip.style.cssText = 'position:fixed;left:6px;bottom:6px;z-index:9998;font:11px/1.4 system-ui,sans-serif;color:#6b7280;background:rgba(20,22,26,.7);padding:2px 6px;border-radius:6px;opacity:.5;cursor:pointer;-webkit-user-select:none;user-select:none';
	chip.addEventListener('click', function () { location.reload(); });
	document.body.appendChild(chip);

	// A new build never asks: the tab reloads itself the moment nothing would be lost, and waits silently while something would
	// (owner rule: a deployment is quiet, no "New version" chip). Unsaved = an editor whose 💾 button is showing (journal /
	// todo body / ToDo.md: shown on the first keystroke, hidden by the save), or a draft the member typed into a plain field
	// (chat question, terminal compose, new todo) that is still there. Text the app itself put in a field does not count.
	document.addEventListener('input', function (e) { if (e.target) e.target._bpTyped = true; }, true);
	function hasUnsaved() {
		// The listening window has closed and the words are still being transcribed (owner 2026-12-11: a roll at that moment reloaded
		// the page, the text was lost and the edit dialog never opened).
		if (bpVoiceBusy > 0) return true;
		if (document.querySelector('.bp-modal-ov')) return true; // a dialog is open (a wizard page has no typed field): the reload waits for it
		var sb = document.querySelectorAll('button[title="Save now (unsaved changes)"]'), i;
		for (i = 0; i < sb.length; i++) { if (sb[i].style.display !== 'none' && !sb[i].classList.contains('save-ok')) return true; }
		var f = document.querySelectorAll('textarea, input');
		for (i = 0; i < f.length; i++) {
			var x = f[i];
			if (!x._bpTyped || x.id === 'bp-ptodo' || x.readOnly || x.disabled) continue; // bp-ptodo: its 💾 button is the signal
			if (x.tagName === 'INPUT' && x.type !== 'text') continue;
			if (x.value && x.value.trim()) return true;
		}
		return false;
	}
	// Fed by pollRecents (the server version rides on every recents response, 20s poll + the return path) and by maintBanner
	// when the Updating card clears. The app-version REST route stays for that and for external probes.
	var waiting = null;
	set_versionSeen(function (sv) {
		sv = String(sv || '');
		if (!sv || !booted || sv === booted || waiting) return;
		// One reload per server version: if the reloaded page still disagrees with the server, stop instead of looping.
		try { if (sessionStorage.getItem('bp_ver_reloaded') === sv) return; } catch (e) {}
		(function go() {
			if (!hasUnsaved()) { try { sessionStorage.setItem('bp_ver_reloaded', sv); } catch (e) {} location.reload(); return; }
			waiting = setTimeout(go, 2000);
		})();
	});
}
// ---- the page parts of modules, and the site extension --------------------------------------------------------------------------
// Both get ONE hook surface (extHooks): helpers of the app, and one function per named hook that registers an answer (app/core.js
// extOn; the app asks with extFirst / extAll). The surface is the contract: docs/modules.md "A module's page part".
// - BOOT.modules: the page parts the modules announced for this member (server ctx.assets), as URLs beside the app's own files
//   (/app/m/<version>/x/<module>/<file>), so a part imports the app's modules by relative path: `from '../../app/core.js'` is the very
//   core.js this page runs. A .js part is an ES module that exports init(hooks); loadParts() imports them BEFORE the app starts (the
//   entry awaits it), so a part's screens are there for the first call the server refuses. The shell links a part's .css itself.
// - BOOT.ext (docs/design/site-ext.md): the site extension's /ext/*.css|js, operators only, classic scripts. After boot loadExt()
//   injects them and, once the scripts have loaded, calls window.BPExt.init(hooks).
export var extSettings = []; // settingsPanel registrations: [{label, body}], appended to ⚙ Settings each time it opens
var extSurface = null;
function extHooks() {
	if (extSurface) return extSurface;
	var on = function (name) { return function (fn) { extOn(name, fn); }; };
	return extSurface = {
		api: function (method, path, body) { return api(method, BP + path, body); }, // path relative to /api/bp/v1/, e.g. 'ext/lan/hosts'
		el: el, toast: toast, foldSection: foldSection, onReturn: onReturn,
		confirm: bpConfirm, // (text, {okLabel, danger}) -> Promise<bool>
		get topbarSlot() { return document.getElementById('bp-ext-topbar'); }, // read when used: a page part is handed the surface before the shell is drawn
		// A section of ⚙ Settings (owner 2026-11-08: LAN chores live in Settings, not the left column); returns its body element,
		// which keeps living between opens (the modal only attaches/detaches it) and gets a `bp-show` event each time Settings opens.
		settingsPanel: function (label, key) {
			var body = el('div', 'bp-ext-panel bp-ext-' + key);
			extSettings.push({ label: label, body: body });
			return body;
		},
		// Open <project> (repo name or path) and type <ask> into its Claude terminal: the same path as the #project=&ask= URL.
		deepLink: function (project, ask) {
			location.hash = '#project=' + encodeURIComponent(project) + (ask ? '&ask=' + encodeURIComponent(ask) : '');
			var proj = deepLink(); if (proj) showView('project', proj.id);
		},
		accountOpen: accountOpen, // is the account still being created (two-step missing)
		// One page of the part's own in the first-run wizard's frame: {cls, build(node, {close(), shown()}), noCancel}.
		wizard: function (page) { showWizard({ page: page }); },
		// ---- the named hooks: each takes the function that answers
		onBoot: on('boot'), // fn(): once, when the app starts (a ?query the part's own redirect came back with)
		gate: function (code, fn) { extOn('gate:' + code, fn); }, // fn(code): the screen for a call the server refused with this code (422, a set-up refusal of the module)
		wizardStep: on('wizardStep'), // fn() -> the refusal code whose screen follows the first-run wizard's last page, while the member still has that step
		settingsSection: on('settingsSection'), // fn({group, row, block, once}) -> {id, name, lead, after, build(section), state(set)} or nothing: a category of Settings
		accountRemovalNote: on('accountRemovalNote'), // fn() -> what of theirs the part's module holds ('payment information'), for the "will be removed" sentence
		adminMemberColumns: on('adminMemberColumns'), // fn(member) -> [{text, tone}]: pills on that member's line of the admin Members pane
		claudeConnect: on('claudeConnect'), // fn({panel, optional, poll(), finish(), closed()}) -> {done()} or nothing: controls of its own in the Connect Claude step
	};
}
// -> a promise once every script part is imported and initialised, or null when this member has none (the entry then starts at once).
// A part that fails to load is said once; the app starts without it.
export function loadParts() {
	var files = BOOT.modules || [];
	files.forEach(function (u) { // the shell links these already; a page from another shell gets them here
		if (!/\.css$/.test(u) || document.querySelector('link[rel="stylesheet"][href="' + u + '"]')) return;
		var l = document.createElement('link'); l.rel = 'stylesheet'; l.href = u; document.head.appendChild(l);
	});
	var js = files.filter(function (u) { return /\.js$/.test(u); });
	if (!js.length) return null;
	return Promise.all(js.map(function (u) {
		return import(u).then(function (m) { return m; }, function () { return null; });
	})).then(function (mods) {
		var failed = false;
		mods.forEach(function (m) { // in the order of the list, whatever order they arrived in
			try { if (!m) failed = true; else if (typeof m.init === 'function') m.init(extHooks()); } catch (e) { failed = true; }
		});
		if (failed) toast('A part of this page did not load. Reload the page.', true);
	});
}
export function loadExt() {
	var files = BOOT.ext || [];
	if (!files.length) return;
	var hooks = extHooks();
	var pending = 0, failed = false;
	function done() { if (--pending > 0 || failed) return; try { if (window.BPExt && window.BPExt.init) window.BPExt.init(hooks); } catch (e) { toast('Extension failed: ' + e.message, true); } }
	files.forEach(function (u) {
		if (/\.css$/.test(u)) { var l = document.createElement('link'); l.rel = 'stylesheet'; l.href = u; document.head.appendChild(l); }
	});
	files.forEach(function (u) {
		if (!/\.js$/.test(u)) return;
		pending++;
		var sc = document.createElement('script'); sc.src = u; sc.onload = done; sc.onerror = function () { failed = true; toast('Extension script failed to load', true); };
		document.head.appendChild(sc);
	});
}
