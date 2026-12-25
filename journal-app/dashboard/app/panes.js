import { el, isNarrow, state, toast } from './core.js';
import { injectTermText } from './terminal.js';
import { selectInFiles } from './files.js';
import { uploadFile } from './upload.js';
// ---- todo body/session resizable split ---------------------------------
export var SPLIT_RATIO_KEY = 'bp_td_body_ratio', SPLIT_MODE_KEY = 'bp_td_split_mode';
export function splitMode(split) { return split.getAttribute('data-mode') || 'split'; }
// auto: the app chose the mode (opening a task), not the member: nothing is remembered. A task with a folder remembers the member's own
// choice per task (PICK_KEY), which wins over the default (the session full height when one runs, else both halves).
var PICK_KEY = 'bp_task_split:';
export function setTodoSplitMode(split, m, auto) {
	split.setAttribute('data-mode', m);
	split.classList.toggle('mode-body', m === 'body');
	split.classList.toggle('mode-session', m === 'session');
	var up = split.querySelector('.td-split-btn.up'), dn = split.querySelector('.td-split-btn.dn');
	if (up) up.classList.toggle('active', m === 'body');
	if (dn) dn.classList.toggle('active', m === 'session');
	// keep the narrow-mode tab control in sync (ToDo tab covers body+split)
	var tt = split.querySelector('.td-tab.todo'), ta = split.querySelector('.td-tab.ai');
	if (tt) tt.classList.toggle('active', m !== 'session');
	if (ta) ta.classList.toggle('active', m === 'session');
	try {
		if (!split._taskId) localStorage.setItem(SPLIT_MODE_KEY, m);
		else if (!auto) localStorage.setItem(PICK_KEY + split._taskId, m);
	} catch (e) {}
}
// ⤢ MAXIMIZE one pane to the WHOLE TAB: the top bar, the left panel and every bit
// of view chrome (head, title, links panel, the other pane, tabs, splitter) hide;
// only the pane and its own toolbar remain, where the same button reads ⤡
// (shrink). CSS-driven: `bp-max` on #bp-app + `data-max`/max-* on the split. A
// change to ANOTHER view starts un-maximized (renderRight; MAX_KEY below) — and the split
// MODE is left untouched so shrink restores the exact prior layout.
// A page RELOAD keeps it (owner 2026-12-12: a deploy's quiet reload dropped a maximized terminal): this tab's sessionStorage holds
// '<view type>:<id>|<pane>' while a pane is maximized. renderRight reads it: a redraw of that same view (after a reload, or a refresh)
// sets pendMax and applyTodoSplit maximizes the new split again; any other view forgets it.
var MAX_KEY = 'bp_td_max', pendMax = '';
export function paneMax(split) { return split ? (split.getAttribute('data-max') || '') : ''; }
export function setPaneMax(split, which) {
	var app = document.getElementById('bp-app');
	if (which) split.setAttribute('data-max', which); else split.removeAttribute('data-max');
	split.classList.toggle('max-body', which === 'body');
	split.classList.toggle('max-session', which === 'session');
	if (app) app.classList.toggle('bp-max', !!which);
	document.body.classList.toggle('bp-max', !!which); // body-mounted chrome (the fixed build chip) hides via CSS too
	try { if (which) sessionStorage.setItem(MAX_KEY, state.view.type + ':' + state.view.id + '|' + which); else sessionStorage.removeItem(MAX_KEY); } catch (e) {}
	var bs = document.querySelectorAll('.td-max-btn');
	for (var i = 0; i < bs.length; i++) { bs[i].textContent = which ? '⤡' : '⤢'; bs[i].title = which ? 'Shrink back to the normal layout' : 'Maximize this pane to the whole tab'; }
	window.dispatchEvent(new Event('resize')); // terminal iframe / editors refit to the new box
}
// The toolbar button. Self-locating (finds its pane + split on click), so the four
// toolbar builders — RTE toolbar, ToDo.txt bar, chat keys, terminal keys — need no
// split reference; CSS hides it wherever there is no .td-split ancestor (the
// journal-day RTE, standalone terminals).
export function maxBtn() {
	var b = el('button', 'td-max-btn', '⤢'); b.type = 'button'; b.title = 'Maximize this pane to the whole tab';
	b.addEventListener('mousedown', function (e) { e.preventDefault(); }); // keep the editor's focus + caret
	b.addEventListener('click', function () {
		var split = b.closest('.td-split'), pane = b.closest('.td-pane'); if (!split || (!pane && !b.closest('.td-solo-keys'))) return;
		var which = pane && pane.classList.contains('td-session') ? 'session' : 'body'; // the bar of a chatless todo sits under the notes
		setPaneMax(split, paneMax(split) === which ? '' : which);
		// Land focus IN the pane's editor. Without this, a click here can leave focus
		// on <body>, and the todo view's bare-letter hotkeys (x/a/t/b, onHotkey) then
		// eat the next thing typed — 2026-09-27: an "a" archived a todo silently.
		focusPane(split, which === 'session' ? 'down' : 'up');
	});
	return b;
}
// Focus the editable in a pane ('up' = ToDo/body, 'down' = AI chat / terminal).
export function focusPane(split, dir) {
	setTimeout(function () {
		if (dir === 'up') {
			var t = split.querySelector('.td-body textarea, .td-body [contenteditable="true"]');
			// A task with a folder folds its notes to one line (the editor is there but hidden: focus() on it does nothing) and shows the steps.
			// Then: the first editor that is shown (the notes when open), else the add-step box, else the pane itself. Without a focus in the
			// pane the second Ctrl+Up never maximized it (focusedPane), and keys typed next went to the terminal.
			if (!t || !t.getClientRects().length) {
				var body = split.querySelector('.td-body'), shown = function (n) { return n.getClientRects().length > 0; };
				t = Array.prototype.filter.call(split.querySelectorAll('.td-body textarea, .td-body [contenteditable="true"], .td-body .psteps-add'), shown)[0] || null;
				if (!t && body) { if (!body.hasAttribute('tabindex')) body.setAttribute('tabindex', '-1'); t = body; }
			}
			if (t) t.focus();
		} else {
			var chat = split.querySelector('.td-session .chat-input textarea');
			if (chat) { chat.focus(); return; }
			// If the pencil's compose box (typer) is open, focus IT — not tmux — so
			// Ctrl+Down from the ToDo editor lands in the lower text editor.
			var typer = split.querySelector('#bp-term .term-typer');
			if (typer && typer.style.display !== 'none') { var tt = typer.querySelector('textarea'); if (tt) { tt.focus(); return; } }
			var ifr = split.querySelector('#bp-term .term-frame');
			if (ifr) { try { ifr.contentWindow.focus(); var x = ifr.contentDocument.querySelector('.xterm-helper-textarea, textarea'); if (x) x.focus(); } catch (e) {} return; }
			var go = split.querySelector('.td-session .claw-go'); // no session yet: the ▶ start button (Enter starts it)
			if (go && go.getClientRects().length) go.focus();
		}
	}, 0);
}
// Which pane holds focus now ('up'/'down'/null). The terminal iframe counts as
// 'down' (when it's focused, activeElement is the <iframe> inside .td-session).
function focusedPane(split) {
	var a = document.activeElement; if (!a) return null;
	var sess = split.querySelector('.td-session'), body = split.querySelector('.td-body');
	if (sess && sess.contains(a)) return 'down';
	if (body && body.contains(a)) return 'up';
	return null;
}
// Ctrl+Up / Ctrl+Down across the ToDo (top) and AI/terminal (bottom) panes, with a
// step-wise maximize: 1st press → focus that pane; 2nd press (already focused) →
// maximize it; pressing the OTHER direction → re-split + focus the other pane; press
// again → maximize that one. Narrow view stays one-pane-at-a-time. Returns true when
// a split exists (so the caller preventDefaults).
export function switchPane(dir) {
	var split = document.querySelector('.td-split'); if (!split) return false;
	if (split.classList.contains('no-chat')) { // a todo without a chat: Down adds the chat half, Up is the notes
		if (dir === 'down' && split._showChat) split._showChat(); else focusPane(split, 'up');
		return true;
	}
	if (paneMax(split)) setPaneMax(split, ''); // whole-tab maximize → back to the split layout first
	var targetMax = dir === 'up' ? 'body' : 'session';
	var otherMax = dir === 'up' ? 'session' : 'body';
	if (isNarrow()) { setTodoSplitMode(split, targetMax); focusPane(split, dir); return true; }
	var mode = splitMode(split);
	if (mode === otherMax) { setTodoSplitMode(split, 'split'); }              // direction change → re-split
	else if (mode !== targetMax && focusedPane(split) === dir) { setTodoSplitMode(split, targetMax); } // 2nd press → maximize
	// else: 1st press (just focus) or already maximized this way (stay)
	focusPane(split, dir);
	return true;
}
// The current project's ToDo editor exposes its jumpFirstTodo here so the terminal
// iframe and the pencil typer can trigger it (Ctrl/Cmd+Shift+Enter), breaking out of
// tmux / the compose box to center the first to-do.
var bpTodoFirst = null;
// The ToDo pane also exposes save + hot here so the checkpoint buttons can flush the
// pane to disk BEFORE the checkpoint (so the AI edits the current content) and tighten
// the pane's standing poll AFTER — the poll adopts the AI's `> resume —` / pickup writes
// as they land, never clobbering unsaved edits (see reloadFromFile in renderProjectTodo).
// These are (re)assigned by renderProjectTodo and always point at the open project's pane.
export var bpTodoSave = null, bpTodoHot = null;
export function bpJumpFirstTodo() {
	var split = document.querySelector('.td-split');
	if (split && paneMax(split) === 'session') setPaneMax(split, ''); // whole-tab AI maximize → shrink first
	if (split && splitMode(split) === 'session') setTodoSplitMode(split, 'split'); // un-maximize the terminal first
	if (bpTodoFirst && document.querySelector('.td-split .td-body textarea')) bpTodoFirst();
}
// Narrow-screen tab control (ToDo | AI), pinned at the top of the split —
// replaces the mid-screen toggle buttons, which were painful to reach/grok
// on mobile. Hidden on wide screens (the draggable splitter rules there).
export function buildPaneTabs(split, session) {
	var tabs = el('div', 'td-tabs');
	[['Task', 'todo', 'body'], [session ? 'Session' : 'AI', 'ai', 'session']].forEach(function (t) {
		var b = el('button', 'td-tab ' + t[1], t[0]);
		b.addEventListener('click', function () { setTodoSplitMode(split, t[2]); });
		tabs.appendChild(b);
	});
	return tabs;
}
export function applyTodoSplit(split) {
	if (split.classList.contains('no-chat')) { // no AI half: the notes take the whole height; the stored mode is the member's choice for todos WITH a chat, left alone
		split.setAttribute('data-mode', 'body'); split.classList.add('mode-body');
		var pm0 = pendMax; pendMax = ''; if (pm0 === 'body') setPaneMax(split, 'body');
		return;
	}
	var ratio = parseFloat(localStorage.getItem(SPLIT_RATIO_KEY));
	if (ratio > 0.1 && ratio < 0.9) split.style.setProperty('--body-h', (ratio * 100) + '%');
	var m = localStorage.getItem(SPLIT_MODE_KEY) || 'split';
	if (split._taskId) { var pick = ''; try { pick = localStorage.getItem(PICK_KEY + split._taskId) || ''; } catch (e) {} m = pick || (split._running() ? 'session' : 'split'); } // a task with a folder: its own choice wins, else the session when one runs
	if (isNarrow() && m === 'split') m = 'body'; // narrow: one pane at a time, body first
	setTodoSplitMode(split, m, true);
	var pm = pendMax; pendMax = '';
	if (pm === 'body' || pm === 'session') setPaneMax(split, pm);
}
// The bar between the halves. A task with a folder (`proj`) makes it the session's bar: "Session", 🗂 Files (the files panel beside the steps),
// 📎 (attach a file to the folder), then ▲ Task and ▼ Session.
export function buildTodoSplitter(split, proj) {
	var bar = el('div', 'td-splitter' + (proj ? ' td-sessbar' : ''));
	if (proj) {
		var lab = el('span', 'td-sess-lab'), dot = el('span', 'td-sess-dot');
		lab.appendChild(dot); lab.appendChild(el('span', null, 'Session')); bar.appendChild(lab);
		var fb = el('button', 'td-files-btn td-sess-files', '🗂 Files'); fb.type = 'button'; fb.title = 'The files of this task'; bar.appendChild(fb); split._filesBtn = fb;
		var fin = el('input'); fin.type = 'file'; fin.style.display = 'none'; fin.setAttribute('aria-hidden', 'true');
		var ab = el('button', 'td-files-btn td-sess-att', '📎'); ab.type = 'button'; ab.title = 'Attach a file to this task’s folder'; ab.setAttribute('aria-label', 'Attach a file');
		ab.addEventListener('click', function () { fin.click(); });
		fin.addEventListener('change', function () {
			var f = fin.files && fin.files[0]; fin.value = ''; if (!f) return;
			uploadFile('sandbox', f, proj.path).then(function (path) {
				var base = String(path || '').split('/').pop(), ifr = document.querySelector('#bp-term .term-frame');
				toast('attached ' + f.name); selectInFiles(proj.path, 'upload/' + base, null);
				if (ifr) injectTermText(ifr, path + ' ');
			}).catch(function (e) { toast('attach failed: ' + e.message, true); });
		});
		bar.appendChild(ab); bar.appendChild(fin);
		var paintDot = function () { if (!bar.isConnected) { clearInterval(dotT); return; } dot.classList.toggle('on', split._running()); };
		var dotT = setInterval(paintDot, 3000); paintDot();
	}
	bar.appendChild(el('div', 'td-grip'));
	var btns = el('div', 'td-split-btns');
	var up = el('button', 'td-split-btn up', '▲ Task'); up.title = 'Maximize the Task pane';
	var dn = el('button', 'td-split-btn dn', '▼ Session'); dn.title = 'Maximize the lower pane';
	up.addEventListener('click', function () { setTodoSplitMode(split, splitMode(split) === 'body' ? 'split' : 'body'); });
	dn.addEventListener('click', function () { setTodoSplitMode(split, splitMode(split) === 'session' ? 'split' : 'session'); });
	btns.appendChild(up); btns.appendChild(dn); bar.appendChild(btns);
	function begin(e) {
		if (isNarrow() || e.target.closest('button')) return; // narrow = tap buttons, not drag
		if (splitMode(split) !== 'split') setTodoSplitMode(split, 'split');
		if (e.cancelable) e.preventDefault();
		dragTodoSplit(split, e);
	}
	bar.addEventListener('mousedown', begin);
	bar.addEventListener('touchstart', begin, { passive: false });
	return bar;
}
function dragTodoSplit(split, startEvt) {
	var rect = split.getBoundingClientRect();
	function move(ev) {
		var y = ev.touches ? ev.touches[0].clientY : ev.clientY;
		var ratio = Math.min(0.85, Math.max(0.15, (y - rect.top) / rect.height));
		split.style.setProperty('--body-h', (ratio * 100) + '%');
		try { localStorage.setItem(SPLIT_RATIO_KEY, String(ratio)); } catch (e) {}
	}
	function up() {
		document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up);
		document.removeEventListener('touchmove', move); document.removeEventListener('touchend', up);
		window.removeEventListener('blur', up);
		document.body.style.userSelect = '';
		document.body.classList.remove('bp-dragging');
	}
	document.body.style.userSelect = 'none';
	// bp-dragging blanks pointer-events on iframes (app.css): without it the ttyd
	// terminal iframe EATS mouse events mid-drag — fast mousing over it "drops" the
	// drag, and a release over it hides the mouseup so the pane later "sticks" to
	// the mouse. window blur also ends the drag (release outside the window).
	document.body.classList.add('bp-dragging');
	document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
	document.addEventListener('touchmove', move, { passive: true }); document.addEventListener('touchend', up);
	window.addEventListener('blur', up);
	move(startEvt);
}

// Setters for the variables that another module assigns (generated by dev/spa-split: an imported name cannot be assigned).
export function set_pendMax(v) { return pendMax = v; }
