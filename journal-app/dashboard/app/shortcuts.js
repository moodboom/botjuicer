import { BOOT, state } from './core.js';
import { openSwitcher } from './shell.js';
import { archiveTodo, closeTodo, curTodo, toBottom, toTop } from './tasks.js';
import { calKeys } from './calendar.js';
import { journalDayNav } from './journal.js';
import { switchPane } from './panes.js';
import { bpRecyclePlus } from './project.js';
// ---- Configurable keyboard shortcuts. ADD ONE: a line in SHORTCUTS (id, label, group, def, run() -> true when it acted) AND the id in
// server/lib/shortcuts.js (id, label, group, default). Notation (storage, matching, display): optional `Ctrl+` (ctrlKey OR metaKey), `Alt+`, then the
// key: a printable char as typed (Shift implied: `<`, `?`, `A`) or a named key (ArrowLeft, F2...) that may carry `Shift+`.
function pressDay(which) { var b = journalDayNav && journalDayNav[which]; if (!b || !b.isConnected || !b.getClientRects().length || document.querySelector('.bp-modal-ov')) return false; b.click(); return true; }
// One action per line, the id/label/group/def literal first (test/lib/shortcuts.test.js reads it: KEEP IN SYNC with server/lib/shortcuts.js).
// `cap`: runs in the capture phase and works with a dialog open; `pass`: (Terminal group) lets the browser act, only hides the key from xterm.
// Group = where it is live and what it conflicts with: two actions clash on one key when in the same group or either is Everywhere.
export var SHORTCUTS = [
	{ id: 'switcher', label: 'Search or switch', group: 'Everywhere', def: 'Ctrl+k', cap: true, run: function () { openSwitcher(); return true; } },
	{ id: 'checkpoint', label: 'Full checkpoint', group: 'Everywhere', def: 'Ctrl+Shift+s', cap: true, run: function () { bpRecyclePlus(); return true; } },
	{ id: 'pane_up', label: 'Upper pane', group: 'Everywhere', def: 'Ctrl+ArrowUp', run: function () { return switchPane('up'); } },
	{ id: 'pane_down', label: 'Lower pane', group: 'Everywhere', def: 'Ctrl+ArrowDown', run: function () { return switchPane('down'); } },
	{ id: 'day_prev', label: 'Previous day', group: 'Journal', def: '<', run: function () { return pressDay('prev'); } },
	{ id: 'day_next', label: 'Next day', group: 'Journal', def: '>', run: function () { return pressDay('next'); } },
	{ id: 'task_done', label: 'Finish and log', group: 'Task', def: 'x', run: function () { if (!curTodo()) return false; closeTodo(); return true; } },
	{ id: 'task_archive', label: 'Archive', group: 'Task', def: 'a', run: function () { if (!curTodo()) return false; archiveTodo(); return true; } },
	{ id: 'task_top', label: 'Move to top', group: 'Task', def: 't', run: function () { if (!curTodo()) return false; toTop(); return true; } },
	{ id: 'task_bottom', label: 'Move to bottom', group: 'Task', def: 'b', run: function () { if (!curTodo()) return false; toBottom(); return true; } },
	{ id: 'cal_today', label: 'Today', group: 'Calendar', def: 't', run: function () { return calAct('cal_today'); } },
	{ id: 'cal_next', label: 'Next day', group: 'Calendar', def: 'j', run: function () { return calAct('cal_next'); } },
	{ id: 'cal_prev', label: 'Previous day', group: 'Calendar', def: 'k', run: function () { return calAct('cal_prev'); } },
	{ id: 'cal_add_task', label: 'Add task', group: 'Calendar', def: 'a', run: function () { return calAct('cal_add_task'); } },
	{ id: 'cal_add_event', label: 'Add event', group: 'Calendar', def: 'e', run: function () { return calAct('cal_add_event'); } },
	{ id: 'cal_find', label: 'Find', group: 'Calendar', def: '/', run: function () { return calAct('cal_find'); } },
	{ id: 'term_address', label: 'Address bar', group: 'Terminal', def: 'Ctrl+l', pass: true, run: function () { return true; } }
];
function calAct(id) { return state.view.type === 'calendar' && !!calKeys && calKeys(null, id); }
export function keyOf(e) { // a keydown -> the notation; '' for a lone modifier
	var k = e.key; if (!k || /^(Control|Shift|Alt|Meta|AltGraph|CapsLock|Dead|OS)$/.test(k)) return '';
	if (k === ' ') k = 'Space';
	var mod = e.ctrlKey || e.metaKey || e.altKey, letter = /^[A-Za-z]$/.test(k);
	if (mod && letter) k = k.toLowerCase(); // with Ctrl/Alt a letter is lowercase and Shift is explicit (Ctrl+Shift+s)
	return (e.ctrlKey || e.metaKey ? 'Ctrl+' : '') + (e.altKey ? 'Alt+' : '') + ((k.length > 1 || (mod && letter)) && e.shiftKey ? 'Shift+' : '') + k;
}
export function keyNorm(k) { return /^[A-Za-z]$/.test(k) ? k.toLowerCase() : k; } // a bare letter is stored lowercase and matches either case
export function keyMatches(sk, k) { return k === sk || (sk.length === 1 && keyNorm(k) === sk); }
function shortcutClash(a, b) { return a.group === b.group || a.group === 'Everywhere' || b.group === 'Everywhere'; }
// The key each action really has: its default, or the member's override unless that collides (a later clashing / fixed one is ignored).
function shortcutKeys() {
	var out = {}, ov = BOOT.shortcuts || {}, own = function (a) { return typeof ov[a.id] === 'string' ? keyNorm(ov[a.id]) : ''; };
	SHORTCUTS.forEach(function (a, i) { // an earlier action's resolved key, or a later one's default, blocks an override (KEEP IN SYNC: server effectiveKeys)
		var o = own(a), taken = o && SHORTCUTS.some(function (b, j) { return b !== a && shortcutClash(a, b) && keyNorm(j < i ? out[b.id] : own(b) ? '' : b.def) === o; });
		out[a.id] = o && !taken && SHORTCUT_FIXED.indexOf(o) < 0 ? o : a.def;
	});
	return out;
}
export function shortcutKey(a) { return shortcutKeys()[a.id]; }
// '' or why `a` may not have key k (nothing is saved then)
export function shortcutProblem(a, k) {
	k = keyNorm(k); if (SHORTCUT_FIXED.indexOf(k) >= 0) return 'That key is used by the app.';
	var keys = shortcutKeys(), b = SHORTCUTS.filter(function (o) { return o !== a && shortcutClash(a, o) && keyNorm(keys[o.id]) === k; })[0];
	return b ? 'Already used for ' + b.label + '.' : '';
}
export function keyShow(k) {
	return k.replace(/^Ctrl\+/, 'Cmd/Ctrl+').replace(/\+([a-z])$/, function (m, c) { return '+' + c.toUpperCase(); }).replace(/Arrow(Left|Right|Up|Down)/, function (m, d) { return { Left: '←', Right: '→', Up: '↑', Down: '↓' }[d]; });
}
// the keys the app itself uses (no action may take them; the server's SHORTCUT_FIXED is the same list). Calendar grid arrows/Enter, editor
// and terminal keys; Alt+d / F6 are the second keys of the Address bar action.
var SHORTCUT_FIXED = ['Escape', 'Enter', 'Tab', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Ctrl+Enter', 'Ctrl+Shift+Enter', 'Ctrl+Shift+ArrowUp',
	'Ctrl+v', 'Ctrl+Shift+v', 'Ctrl+Shift+Delete', 'F5', 'F6', 'Alt+d'];
// A tooltip that names a key: base text + the action's CURRENT key; keyTitles() refreshes them all after a change in Settings.
export function scTitle(node, base, id) { node.dataset.sc = id; node.dataset.scBase = base; node.title = base + ' (' + keyShow(shortcutKeys()[id]) + ')'; }
export function keyTitles() {
	var keys = shortcutKeys();
	Array.prototype.forEach.call(document.querySelectorAll('[data-sc]'), function (n) { n.title = n.dataset.scBase + ' (' + keyShow(keys[n.dataset.sc]) + ')'; });
}
// The Calendar grid's fixed keys (arrows, Enter); its configurable ones and the task keys are SHORTCUTS actions.
export function onHotkey(e) {
	var tag = (e.target.tagName || '').toLowerCase();
	if (tag === 'input' || tag === 'textarea' || e.target.isContentEditable) return;
	if (e.target.closest && e.target.closest('.bp-modal-ov')) return; // a button inside a dialog (Save, Remove) is not the todo view
	if (state.view.type === 'calendar' && calKeys && calKeys(e)) e.preventDefault();
}
