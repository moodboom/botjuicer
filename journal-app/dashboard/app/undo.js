import { BOOT, BP, api, el, toast } from './core.js';
import { htmlToText, toHtml } from './editor.js';
import { loadProjects, loadTodos, refreshShownNames } from './data.js';
import { renderRecents } from './shell.js';
import { MOVE_CANCELLED, withMoveWord } from './tasks.js';
import { projectOfTask } from './nav.js';
// ---- undo: one history per item, in memory and in this tab's browser storage (VS Code's model, owner 2026-12-21) -----------------
// Undo and saved versions are two separate things that never mix: Ctrl+Z / redo walk only the item's own stack of states; older text is
// reached through History (the saved versions) and nothing else. Each item (`todo:<id>`, `journal:<date>`) has a stack of states
// { html, title, sel, selBefore } and a redo stack. An editor attaches on mount (undoAttach) and goes away with its DOM: the stacks stay,
// so coming back, Ctrl+Z goes on where that item's history stopped. At the bottom of the stack Ctrl+Z does nothing.
// THE GUARD: an item's stacks are valid only while the item's text is what the stack last produced. When the text comes back different
// (the editor mounts with other text, or it is replaced under the editor: another tab, a session, a restore on another device), the
// stacks are dropped and start fresh from the new text: never a state the member could undo "through", back over newer text.
// Steps follow actions: a run of typing is one step, ended by a pause (700 ms); a new step starts at a paste, cut, drop or toolbar
// action (any input that is not typing: a step of its own), Enter, a switch between typing and deleting, and a caret moved elsewhere
// before typing again. A state keeps the selection after its step (sel) and before it (selBefore): undo puts back the selection from
// before the step it takes away, redo the one after.
// Kept across a reload of the same tab (deploys and phones reload pages): the stacks are stored in IndexedDB (sessionStorage when there
// is none) under this tab's id (sessionStorage `bp_undo_tab`: two tabs never share a stack) and the member's id; on load a stored
// stack is taken only when the guard holds for the text the item loads with, else it is deleted. Older than 7 days or another
// member's: deleted at load. Log out clears the store. The member's text in it is never logged.
// Memory: at most perItem states and itemChars characters per item, totalChars over all items (the oldest states go first: the oldest of
// the least recently used item, never an item's current state), and maxItems items.
// Ctrl+Z acts only on the editor that has focus (the item in view); with no editor focused it undoes the last one-click action.
var UNDO = { items: {}, order: [], perItem: 200, maxItems: 60, itemChars: 2000000, totalChars: 12000000, chars: 0, applying: false, stored: null, storeT: 0 };
function undoItem(key) {
	var it = UNDO.items[key];
	if (!it) { it = UNDO.items[key] = { key: key, done: [], redo: [], chars: 0, dirty: false }; }
	var i = UNDO.order.indexOf(key); if (i >= 0) UNDO.order.splice(i, 1);
	UNDO.order.push(key);
	while (UNDO.order.length > UNDO.maxItems) { var old = UNDO.order.shift(); UNDO.chars -= UNDO.items[old].chars; delete UNDO.items[old]; undoStore.del(old); } // oldest item first
	return it;
}
function stChars(st) { return (st.html ? st.html.length : 0) + (st.title ? st.title.length : 0); }
// Count a state in (n = 1) or out (n = -1) of an item's stacks.
function undoCount(it, st, n) { var c = stChars(st) * n; it.chars += c; UNDO.chars += c; }
function undoDrop(it) { it.done.concat(it.redo).forEach(function (st) { undoCount(it, st, -1); }); it.done = []; it.redo = []; }
// Drop the oldest states (redo's far end first, then the bottom of the done stack, keeping the current state) of the item, and over
// the whole page of the least recently used items first, until the limits hold.
function undoTrim(it) {
	function dropOne(x) {
		if (x.redo.length) { undoCount(x, x.redo.shift(), -1); x.dirty = true; return true; }
		if (x.done.length > 1) { undoCount(x, x.done.shift(), -1); x.dirty = true; return true; }
		return false;
	}
	while ((it.done.length > UNDO.perItem || it.chars > UNDO.itemChars) && dropOne(it)) { /* oldest first */ }
	for (var i = 0; UNDO.chars > UNDO.totalChars && i < UNDO.order.length; i++) {
		var x = UNDO.items[UNDO.order[i]]; while (UNDO.chars > UNDO.totalChars && dropOne(x)) { /* least recently used item first */ }
	}
}
// The selection as [start, end] character offsets into the body's text, or null when it is elsewhere.
function selOf(body) {
	var s = window.getSelection && window.getSelection();
	if (!s || !s.rangeCount) return null;
	var r = s.getRangeAt(0);
	if (!body.contains(r.startContainer) || !body.contains(r.endContainer)) return null;
	try {
		var pre = document.createRange(); pre.selectNodeContents(body); pre.setEnd(r.startContainer, r.startOffset);
		var a = pre.toString().length; pre.setEnd(r.endContainer, r.endOffset);
		return [a, pre.toString().length];
	} catch (e) { return null; }
}
function pointAt(body, off) { // a text offset -> [node, offset]; null or past the end = the end
	var w = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, null), n, left = off == null ? Infinity : off, last = null;
	while ((n = w.nextNode())) { last = n; if (n.length >= left) return [n, left]; left -= n.length; }
	return last ? [last, last.length] : [body, body.childNodes.length];
}
function setSel(body, sel) {
	var s = window.getSelection && window.getSelection(); if (!s) return;
	var a = pointAt(body, sel ? sel[0] : null), z = pointAt(body, sel ? sel[1] : null), r = document.createRange();
	try { r.setStart(a[0], a[1]); r.setEnd(z[0], z[1]); s.removeAllRanges(); s.addRange(r); } catch (e) { /* the text changed under it */ }
}
function undoState(b) { return { html: b.body.innerHTML, title: b.title ? b.title() : null, sel: selOf(b.body), selBefore: null }; }
// a state's canonical html, worked out once per html (canonHtml parses the document)
function canonOf(st) { if (st.canonFor !== st.html) { st.canon = canonHtml(st.html); st.canonFor = st.html; } return st.canon; }
function sameState(a, c) { return !!a && !!c && a.title === c.title && (a.html === c.html || canonOf(a) === canonOf(c)); }
// The same text, ignoring what the browser or the load path changes by itself: toHtml wraps plain text in <p> (the live editor may
// not), and focusing or typing at the end leaves empty paragraphs (<p></p>, <p><br></p>). Without this an invisible change became a
// state of its own and the next Ctrl+Z only took that away (it looked like Ctrl+Z did nothing).
function canonHtml(h) { return toHtml(h).replace(/<(p|div)>(<br>)?<\/\1>/g, '').replace(/^<p>((?:(?!<\/?p>)[\s\S])*)<\/p>$/, '$1'); }
function sameHtml(a, c) { return a === c || canonHtml(a) === canonHtml(c); }
// Close the open step: put the editor's current state on its item's stack unless it is already the top (then only the live markup is
// refreshed).
export function undoFlush(b) {
	if (!b || UNDO.applying) return;
	clearTimeout(b.timer); b.timer = 0;
	var it = undoItem(b.key), st = undoState(b), top = it.done[it.done.length - 1];
	if (sameState(top, st)) {
		undoCount(it, top, -1); top.html = st.html; top.canon = st.canon; top.canonFor = st.canonFor; undoCount(it, top, 1); // its selection stays: the one after its step
		b.stepStart = null; return;
	}
	st.selBefore = b.stepStart != null ? b.stepStart : (top ? top.sel : null); b.stepStart = null;
	if (b.lastSel) st.sel = b.lastSel; // the selection right after the step's last input (the caret may have moved on since: a new step)
	b.lastSel = null; // the step is closed: the next input starts the next one wherever the caret is
	it.done.push(st); undoCount(it, st, 1);
	it.redo.forEach(function (r) { undoCount(it, r, -1); }); it.redo = [];
	if (it.done.length > 1) actionsEdited(b.key); // the item changed: an Undo of an earlier one-click action on it would overwrite this
	undoTrim(it); undoStoreSoon(it);
}
// The guard: the editor holds the item's text as it is now (mounted, loaded, or replaced under it). When that is what the stack last
// produced, nothing changes; else the stacks are dropped and start from this text.
export function undoSync(b) {
	if (!b || UNDO.applying) return;
	var it = undoItem(b.key), st = undoState(b), top = it.done[it.done.length - 1];
	clearTimeout(b.timer); b.timer = 0; b.stepStart = null; b.kind = null; b.lastSel = null;
	if (!top || sameState(top, st)) { undoFlush(b); return; }
	undoDrop(it); it.done.push(st); undoCount(it, st, 1);
	actionsEdited(b.key); undoStoreSoon(it);
}
// An editor shows an item (mounted, or the journal's day switched): the stored stack of this tab, if the guard holds, then the guard.
export function undoEnter(b) { undoAdoptStored(b); undoSync(b); }
// An editor joins its item's history. o: key, title() / setTitle(t) (a todo), changed() (start the normal autosave), note(text)
// (the editor's own status line), postId() (0 = nothing saved yet); for History (openHistory): flush() (save the pending and in-flight
// typing; a promise of true when all of it is saved), adopt(r) (take a restored text in, as one step), dirty() (typing not saved yet).
export function undoAttach(body, o) {
	var b = { body: body, key: o.key, title: o.title || null, setTitle: o.setTitle || null, changed: o.changed || function () {}, note: o.note || function () {}, postId: o.postId || function () { return 0; }, timer: 0,
		flush: o.flush || null, adopt: o.adopt || null, dirty: o.dirty || null, stepStart: null, kind: null, lastSel: null };
	var prev = body._undo; if (prev) undoFlush(prev);
	body._undo = b;
	undoEnter(b);
	return b;
}
// The journal editor stays mounted when the day changes: its history moves to the new day's key (the caller sets the text, then undoEnter).
export function undoRekey(b, key) { if (!b) return; undoFlush(b); b.key = key; b.stepStart = null; b.kind = null; b.lastSel = null; }
function undoApply(b, st, sel) {
	UNDO.applying = true;
	try {
		b.body.innerHTML = st.html;
		if (b.setTitle && st.title != null) b.setTitle(st.title);
		if (document.activeElement === b.body) setSel(b.body, sel);
		b.changed(); // the normal autosave (it also clears the status line)
	} finally { UNDO.applying = false; }
	b.note('');
}
function undoStep(b, redo) {
	undoFlush(b);
	var it = undoItem(b.key);
	if (redo) {
		if (!it.redo.length) return;
		var nx = it.redo.pop(); it.done.push(nx);
		undoApply(b, nx, nx.sel);
	} else {
		if (it.done.length < 2) return; // the start of this item's history: older text is in History
		var gone = it.done.pop(), cur = it.done[it.done.length - 1]; it.redo.push(gone);
		undoApply(b, cur, gone.selBefore != null ? gone.selBefore : cur.sel);
	}
	b.stepStart = null; b.kind = null; b.lastSel = null;
	undoStoreSoon(it);
}
function versionTime(at) {
	var d = new Date(at * 1000), p = function (n) { return ('0' + n).slice(-2); }, hm = p(d.getHours()) + ':' + p(d.getMinutes());
	var t = new Date(); if (d.toDateString() === t.toDateString()) return hm;
	var y = new Date(t); y.setDate(t.getDate() - 1); if (d.toDateString() === y.toDateString()) return 'yesterday ' + hm;
	return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() === t.getFullYear() ? undefined : 'numeric' }) + ', ' + hm;
}
var UNDO_INS = /^(insertText|insertCompositionText|insertReplacementText)$/, UNDO_DEL = /^delete(Content|Word|SoftLine|HardLine)/, UNDO_ENTER = /^(insertParagraph|insertLineBreak)$/;
function undoKind(t) { return UNDO_INS.test(t) ? 'ins' : UNDO_DEL.test(t) ? 'del' : UNDO_ENTER.test(t) ? 'enter' : 'other'; }
export function undoWire(body) {
	// the browser's own history would undo across a re-render or a toolbar action unevenly: the app's stack decides
	body.addEventListener('beforeinput', function (e) {
		var b = body._undo; if (!b) return;
		if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') { e.preventDefault(); undoStep(b, e.inputType === 'historyRedo'); return; }
		var kind = undoKind(e.inputType || ''), sel = selOf(body);
		var moved = !!(b.lastSel && sel && (sel[0] !== b.lastSel[0] || sel[1] !== b.lastSel[1]));
		// a new step: anything but typing, Enter, typing <-> deleting, or the caret put elsewhere since the last input
		if (kind === 'other' || kind === 'enter' || (b.kind && b.kind !== kind) || moved) undoFlush(b);
		if (b.stepStart == null) b.stepStart = sel; // the selection before the step
		b.kind = kind === 'enter' ? 'ins' : kind;
	});
	body.addEventListener('input', function (e) {
		var b = body._undo; if (!b || UNDO.applying) return;
		b.lastSel = selOf(body);
		if (undoKind(e.inputType || '') === 'other') { undoFlush(b); b.kind = null; return; } // a paste, cut, drop, format: a step of its own
		clearTimeout(b.timer); b.timer = setTimeout(function () { undoFlush(b); }, 700); // typing: the step also ends at a pause
	});
	body.addEventListener('blur', function () { if (body._undo) undoFlush(body._undo); });
}
// Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z and Ctrl+Y: in an editor the app's stack; in any other text field the browser's own undo; with no
// text field focused, the last one-click action (finish, delete, move, archive...).
document.addEventListener('keydown', function (e) {
	if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
	var k = String(e.key || '').toLowerCase(); if (k !== 'z' && k !== 'y') return;
	var redo = k === 'y' || e.shiftKey, t = e.target, body = t && t.closest ? t.closest('.bp-rte-body') : null;
	if (body && body._undo) { e.preventDefault(); undoStep(body._undo, redo); return; }
	var tag = (t && t.tagName || '').toLowerCase();
	if (tag === 'input' || tag === 'textarea' || tag === 'select' || (t && t.isContentEditable)) return; // the browser's own
	if (t && t.closest && t.closest('.bp-modal-ov, .term-frame, .bp-history')) return;
	if (!redo && undoLastAction()) e.preventDefault();
}, true);

// The tab's store of undo stacks (see above). Every failure is quiet: editing never depends on it.
export var undoStore = (function () {
	var AGE = 7 * 86400000, uid = (window.BP_BOOT && window.BP_BOOT.uid) || 0, tab = '', dbp = null;
	function freshTab() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 10); }
	try { tab = sessionStorage.getItem('bp_undo_tab') || ''; if (!tab) { tab = freshTab(); sessionStorage.setItem('bp_undo_tab', tab); } } catch (e) { tab = ''; }
	// "Duplicate tab" copies sessionStorage, the id with it: two live tabs would then store under one id and overwrite each other. So a tab
	// holds a lock named after its id for as long as it lives (Web Locks); a tab that finds the lock taken is a copy and takes a new id.
	// `ready` settles when the id is final: load() waits for it. No Web Locks = as before.
	var ready = Promise.resolve();
	if (tab && navigator.locks && navigator.locks.request) {
		ready = new Promise(function (done) {
			function hold(name, taken) {
				try {
					navigator.locks.request('bp-undo-tab:' + name, { ifAvailable: true }, function (lock) {
						if (!lock) { taken(); return; }
						done(); return new Promise(function () {}); // held until the tab goes
					}).catch(function () { done(); });
				} catch (e) { done(); }
			}
			hold(tab, function () {
				tab = freshTab(); try { sessionStorage.setItem('bp_undo_tab', tab); } catch (e) {}
				hold(tab, done);
			});
		});
	}
	var useIdb = !!tab && typeof indexedDB !== 'undefined';
	var SS = 'bp_undo:'; // the fallback: sessionStorage is per tab already
	function idb() {
		if (!dbp) dbp = new Promise(function (res, rej) {
			var r = indexedDB.open('bp-undo', 1);
			r.onupgradeneeded = function () { r.result.createObjectStore('stacks', { keyPath: 'id' }); };
			r.onsuccess = function () { res(r.result); }; r.onerror = function () { rej(r.error); };
		});
		return dbp;
	}
	function tx(mode, fn) {
		return idb().then(function (db) {
			return new Promise(function (res, rej) {
				var t = db.transaction('stacks', mode), out = fn(t.objectStore('stacks'));
				t.oncomplete = function () { res(out && out.result); }; t.onerror = function () { rej(t.error); }; t.onabort = function () { rej(t.error); };
			});
		});
	}
	function keep(rec) { return rec && rec.uid === uid && Date.now() - rec.at < AGE; }
	return {
		get tab() { return tab; },
		load: function () { var self = this; return ready.then(function () { return self.load0(); }); },
		// -> a promise of { itemKey: record } of this tab; deletes what is too old or another member's
		load0: function () {
			if (!tab) return Promise.resolve({});
			if (!useIdb) {
				var out = {};
				try {
					for (var i = sessionStorage.length - 1; i >= 0; i--) {
						var k = sessionStorage.key(i); if (k.indexOf(SS) !== 0) continue;
						var rec = null; try { rec = JSON.parse(sessionStorage.getItem(k)); } catch (e) { rec = null; }
						if (keep(rec)) out[rec.key] = rec; else sessionStorage.removeItem(k);
					}
				} catch (e) { /* storage refused */ }
				return Promise.resolve(out);
			}
			return tx('readonly', function (s) { return s.getAll(); }).then(function (all) {
				var out = {}, gone = [];
				(all || []).forEach(function (rec) { if (!keep(rec)) gone.push(rec.id); else if (rec.tab === tab) out[rec.key] = rec; });
				if (gone.length) tx('readwrite', function (s) { gone.forEach(function (id) { s.delete(id); }); }).catch(function () {});
				return out;
			}).catch(function () { return {}; });
		},
		put: function (key, rec) {
			if (!tab) return;
			rec.id = tab + '|' + key; rec.tab = tab; rec.uid = uid; rec.key = key; rec.at = Date.now();
			if (!useIdb) { try { sessionStorage.setItem(SS + key, JSON.stringify(rec)); } catch (e) { /* full: not kept */ } return; }
			tx('readwrite', function (s) { s.put(rec); }).catch(function () {});
		},
		del: function (key) {
			if (!tab) return;
			if (!useIdb) { try { sessionStorage.removeItem(SS + key); } catch (e) { /* ignore */ } return; }
			tx('readwrite', function (s) { s.delete(tab + '|' + key); }).catch(function () {});
		},
		clear: function () { // log out: every stack in this browser
			try { for (var i = sessionStorage.length - 1; i >= 0; i--) { var k = sessionStorage.key(i); if (k.indexOf(SS) === 0) sessionStorage.removeItem(k); } } catch (e) { /* ignore */ }
			if (typeof indexedDB !== 'undefined') return tx('readwrite', function (s) { s.clear(); }).catch(function () {});
			return Promise.resolve();
		}
	};
})();
function plainState(st) { return { html: st.html, title: st.title, sel: st.sel, selBefore: st.selBefore }; }
function undoStoreSoon(it) { it.dirty = true; clearTimeout(UNDO.storeT); UNDO.storeT = setTimeout(undoStoreAll, 800); }
function undoStoreAll() {
	clearTimeout(UNDO.storeT);
	if (UNDO.stored === null) return; // not read yet: written once it is (a stored stack is never overwritten before it is looked at)
	Object.keys(UNDO.items).forEach(function (k) {
		var it = UNDO.items[k]; if (!it.dirty) return;
		it.dirty = false;
		if (it.done.length < 2 && !it.redo.length) { if (!UNDO.stored[k]) undoStore.del(k); return; } // nothing to undo: nothing kept
		undoStore.put(k, { done: it.done.map(plainState), redo: it.redo.map(plainState) });
	});
}
// The stored stack of an item, taken when the editor shows the item and the guard holds: its newest state is the text shown now.
function undoAdoptStored(b) {
	var rec = UNDO.stored && UNDO.stored[b.key]; if (!rec) return;
	delete UNDO.stored[b.key];
	var it = undoItem(b.key);
	if (it.done.length > 1 || it.redo.length) return; // edited in this page already: this page's stack is the one (it is stored over it)
	var cur = undoState(b), done = rec.done || [], top = done[done.length - 1];
	if (!top || !sameState(top, cur)) { undoStore.del(b.key); return; } // the item changed since: that stack does not lead to its text
	undoDrop(it);
	done.forEach(function (st) { it.done.push(st); undoCount(it, st, 1); });
	(rec.redo || []).forEach(function (st) { it.redo.push(st); undoCount(it, st, 1); });
	undoCount(it, top, -1); top.html = cur.html; if (cur.sel != null) top.sel = cur.sel; undoCount(it, top, 1); // the live markup
	undoTrim(it);
}
undoStore.load().then(function (recs) {
	UNDO.stored = recs || {};
	Array.prototype.forEach.call(document.querySelectorAll('.bp-rte-body'), function (n) { if (n._undo) undoAdoptStored(n._undo); }); // mounted before the store was read
	undoStoreAll();
});
window.addEventListener('pagehide', undoStoreAll);
document.addEventListener('visibilitychange', function () { if (document.hidden) undoStoreAll(); });
// Log out (the signed link, wherever it is): the store goes first.
document.addEventListener('click', function (e) { var a = e.target && e.target.closest ? e.target.closest('a[href]') : null; if (a && BOOT.logout && a.href === new URL(BOOT.logout, location.href).href) undoStore.clear(); }, true);

// ---- undo for one-click actions: a short stack (page life) and the toast's Undo button -----------------------------------
// undoable(message, undo, key): undo() returns a promise (resolving to a message = the toast says that instead of "Undone"); it runs
// from the toast's Undo or from Ctrl+Z while no text field has focus (the newest action not undone yet). An action lives as long as its
// toast (10 s): Ctrl+Z never runs one from long ago. `key` (an undo item, `todo:<id>` / `journal:<date>`): an edit of that item ends
// the action too (its inverse would overwrite the edit).
var ACTIONS = [];
function dropAction(a) { var i = ACTIONS.indexOf(a); if (i >= 0) ACTIONS.splice(i, 1); if (a.toast) a.toast.remove(); }
function actionsEdited(key) { ACTIONS.slice().forEach(function (a) { if (a.key && a.key === key) dropAction(a); }); }
export function undoable(msg, undo, key) {
	var a = { msg: msg, undo: undo, key: key || null, done: false, toast: null };
	ACTIONS.push(a); if (ACTIONS.length > 20) ACTIONS.shift();
	var t = el('div', 'toast toast-undo'), m = el('span', 'toast-msg', msg), b = el('button', 'toast-act', 'Undo'); b.type = 'button';
	t.setAttribute('role', 'status'); t.appendChild(m); t.appendChild(b);
	Array.prototype.forEach.call(document.querySelectorAll('.toast-undo'), function (o) { o.remove(); }); // one at a time: the newest
	document.body.appendChild(t); a.toast = t;
	var timer = setTimeout(function () { dropAction(a); }, 10000);
	b.addEventListener('mousedown', function (e) { e.preventDefault(); }); // keep the focus where it is
	b.addEventListener('click', function () { clearTimeout(timer); runUndo(a); });
	return a;
}
function runUndo(a) {
	if (!a || a.done) return;
	a.done = true; if (a.toast) a.toast.remove();
	var i = ACTIONS.indexOf(a); if (i >= 0) ACTIONS.splice(i, 1);
	Promise.resolve().then(a.undo).then(function (m) { toast(typeof m === 'string' && m ? m : 'Undone'); }).catch(function (e) { toast(e.message, true); });
}
function undoLastAction() { var a = ACTIONS[ACTIONS.length - 1]; if (!a) return false; runUndo(a); return true; }

// ---- History: the saved versions of a task's notes or a journal day, over the whole right pane (the editor stays mounted under it)
// o: name (the item's name, as text), postId(), binding (its undoAttach: flush() saves pending typing, adopt(r) takes a restored
// text in, dirty()), isTodo. One action: pick a version, Restore.
// The item is fixed when History opens (its post id and its undo key): a restore, and the Undo of a restore, change THAT item on the
// server, and reach an editor only while it shows that same item (the journal's editor stays mounted across days).
// Find the editor that shows an item now (its undo binding), or null.
function liveBinding(key, pid) {
	var hit = null;
	Array.prototype.forEach.call(document.querySelectorAll('.bp-rte-body'), function (n) { var b = n._undo; if (b && b.key === key && b.postId() === pid && !hit) hit = b; });
	return hit;
}
// Save what the editor showing an item holds and has not saved yet: resolves true when nothing is left unsaved.
function flushItem(key, pid) { var b = liveBinding(key, pid); return b && b.flush ? Promise.resolve(b.flush()) : Promise.resolve(true); }
export function openHistory(o) {
	var host = document.getElementById('bp-right'); if (!host) return;
	var was = host.querySelector('.bp-history'); if (was) was.remove();
	if (o.binding) undoFlush(o.binding);
	// typing not saved yet becomes a version first, so the list shows what is on the screen
	Promise.resolve(o.binding && o.binding.flush ? o.binding.flush() : true).then(function () { historyPane(o); }, function () { historyPane(o); });
}
function historyPane(o) {
	var host = document.getElementById('bp-right'); if (!host || (o.binding && !document.body.contains(o.binding.body))) return;
	var was = host.querySelector('.bp-history'); if (was) was.remove();
	var pid = o.postId(), key = o.binding ? o.binding.key : '', sel = 0, rows = {}, versions = [], gen = 0;
	var pane = el('div', 'bp-history'); pane.setAttribute('role', 'region'); pane.setAttribute('aria-label', 'History'); pane.tabIndex = -1;
	var head = el('div', 'bp-history-head');
	head.appendChild(el('h2', 'bp-history-h', 'History'));
	head.appendChild(el('span', 'bp-history-sub', o.name || ''));
	var closeB = el('button', 'bp-navbtn bp-history-close', 'Close'); closeB.type = 'button'; closeB.title = 'Back to the text (Esc)';
	head.appendChild(closeB);
	var main = el('div', 'bp-history-main');
	var list = el('div', 'bp-history-list'); list.setAttribute('role', 'listbox'); list.setAttribute('aria-label', 'Versions');
	var side = el('div', 'bp-history-side');
	var bar = el('div', 'bp-history-bar'), info = el('span', 'bp-history-info', '');
	var restoreB = el('button', 'bp-todo-act bp-history-restore', 'Restore this version'); restoreB.type = 'button'; restoreB.disabled = true;
	bar.appendChild(info); bar.appendChild(restoreB);
	// Restore asks first, in the panel (not a dialog): what happens, Restore / Cancel
	var ask = el('div', 'bp-history-confirm'); ask.hidden = true; ask.setAttribute('role', 'group');
	ask.appendChild(el('span', 'bp-history-confirm-q', 'Replace the current text with this version? The current text stays in History.'));
	var askOk = el('button', 'bp-todo-act bp-history-confirm-ok', 'Restore'), askNo = el('button', 'bp-navbtn bp-history-confirm-no', 'Cancel'); askOk.type = askNo.type = 'button';
	ask.appendChild(askOk); ask.appendChild(askNo);
	// the selected version as text, or compared (with the current text, or with the version before it)
	var modes = el('div', 'bp-history-modes'); modes.setAttribute('role', 'tablist'); modes.setAttribute('aria-label', 'Show');
	var mode = 'text', modeB = {};
	[['text', 'Version'], ['current', 'Compare with current'], ['previous', 'Compare with previous']].forEach(function (m) {
		var b = modeB[m[0]] = el('button', 'bp-history-mode', m[1]); b.type = 'button'; b.setAttribute('role', 'tab');
		b.addEventListener('click', function () { mode = m[0]; paintModes(); var v = versions.filter(function (x) { return x.id === sel; })[0]; if (v) pick(v); });
		modes.appendChild(b);
	});
	function paintModes() { Object.keys(modeB).forEach(function (k) { modeB[k].classList.toggle('is-on', k === mode); modeB[k].setAttribute('aria-selected', String(k === mode)); }); }
	paintModes();
	var ptitle = el('div', 'bp-history-ptitle', ''); ptitle.hidden = true;
	var prev = el('div', 'bp-history-preview bp-rte-body'); prev.setAttribute('aria-label', 'Preview');
	prev.addEventListener('click', function (e) { if (e.target.closest && e.target.closest('a')) e.preventDefault(); }); // read-only: a link does not leave the panel
	var diffBox = el('div', 'bp-history-diff'); diffBox.hidden = true; diffBox.setAttribute('aria-label', 'Comparison');
	side.appendChild(bar); side.appendChild(ask); side.appendChild(modes); side.appendChild(ptitle); side.appendChild(prev); side.appendChild(diffBox);
	main.appendChild(list); main.appendChild(side);
	pane.appendChild(head); pane.appendChild(main);
	host.classList.add('has-history'); host.appendChild(pane);
	var empty = el('div', 'bp-empty bp-history-empty', 'Loading…'); list.appendChild(empty);
	function byWord(v) { return v.by === 'session' ? 'a session' : v.by === 'you' ? 'you' : ''; }
	function close() {
		pane.remove(); host.classList.remove('has-history'); document.removeEventListener('keydown', onKey, true);
		if (o.binding && document.body.contains(o.binding.body) && !o.binding.body.closest('[hidden]')) o.binding.body.focus();
	}
	function onKey(e) {
		if (!document.body.contains(pane)) { document.removeEventListener('keydown', onKey, true); return; } // the view moved on under it
		if (e.key === 'Escape' && !document.querySelector('.bp-modal-ov')) { e.preventDefault(); e.stopPropagation(); close(); }
	}
	document.addEventListener('keydown', onKey, true);
	closeB.addEventListener('click', close);
	function rowFor(v, i) {
		var r = rows[v.id];
		if (!r) {
			r = rows[v.id] = { node: el('button', 'bp-history-row') };
			r.node.type = 'button'; r.node.setAttribute('role', 'option');
			r.when = el('span', 'bp-history-when'); r.who = el('span', 'bp-history-who'); r.t = el('span', 'bp-history-title'); r.ex = el('span', 'bp-history-ex');
			var top = el('span', 'bp-history-rowtop'); top.appendChild(r.when); top.appendChild(r.who);
			[top, r.t, r.ex].forEach(function (n) { r.node.appendChild(n); });
			r.node.addEventListener('click', function () { pick(r.v); });
		}
		r.v = v; r.i = i;
		r.when.textContent = versionTime(v.at) + (i === 0 ? ' · latest' : '');
		r.who.textContent = byWord(v) ? 'by ' + byWord(v) : '';
		var older = versions[i + 1], showT = o.isTodo && v.title != null && (!older || older.title !== v.title);
		r.t.textContent = showT ? v.title : ''; r.t.hidden = !showT;
		r.ex.textContent = v.excerpt || '(empty)'; r.ex.classList.toggle('is-empty', !v.excerpt);
		return r;
	}
	function paintList() {
		empty.hidden = versions.length > 0;
		if (!versions.length) empty.textContent = pid ? 'No saved versions yet.' : 'Nothing is saved for this day yet.';
		var want = versions.map(function (v, i) { return rowFor(v, i).node; });
		Array.prototype.slice.call(list.children).forEach(function (n) { if (n !== empty && want.indexOf(n) === -1) list.removeChild(n); });
		want.forEach(function (n, i) { if (list.children[i + 1] !== n) list.insertBefore(n, list.children[i + 1] || null); });
	}
	var got = {}; // version id -> {content, title}, read once
	function fetchV(id) { return got[id] ? Promise.resolve(got[id]) : api('GET', BP + 'posts/' + pid + '/versions/' + id).then(function (x) { got[id] = x; return x; }); }
	function pick(v) {
		if (sel !== v.id) ask.hidden = true;
		sel = v.id; var my = ++gen;
		Object.keys(rows).forEach(function (k) { var on = +k === sel; rows[k].node.classList.toggle('is-sel', on); rows[k].node.setAttribute('aria-selected', String(on)); });
		info.textContent = versionTime(v.at) + (byWord(v) ? ' · by ' + byWord(v) : '');
		restoreB.disabled = true; prev.classList.add('is-loading'); diffBox.classList.add('is-loading');
		var i = versions.indexOf(v), older = versions[i + 1];
		Promise.all([fetchV(v.id), mode === 'previous' && older ? fetchV(older.id) : null]).then(function (xs) {
			if (my !== gen) return;
			var x = xs[0], live = o.binding && document.body.contains(o.binding.body) ? o.binding : null;
			prev.classList.remove('is-loading'); diffBox.classList.remove('is-loading');
			prev.innerHTML = toHtml(x.content || ''); // the editor's own cleaning path (cleanHtml): member data
			var tt = o.isTodo && x.title != null ? x.title : '';
			ptitle.textContent = tt; ptitle.hidden = !tt || mode !== 'text';
			prev.hidden = mode !== 'text'; diffBox.hidden = mode === 'text';
			if (mode === 'current') {
				if (!live) { diffBox.textContent = 'The current text is not on the screen.'; }
				else renderDiff(diffBox, x.content || '', live.body.innerHTML, o.isTodo && live.title() != null ? x.title : null, o.isTodo ? live.title() : null, 'From this version to the current text:');
			} else if (mode === 'previous') {
				if (!older) diffBox.textContent = 'This is the oldest version kept.';
				else renderDiff(diffBox, xs[1].content || '', x.content || '', o.isTodo ? xs[1].title : null, o.isTodo ? x.title : null, 'From the version before it (' + versionTime(older.at) + ') to this one:');
			}
			var same = live && sameHtml(live.body.innerHTML, toHtml(x.content || '')) && (!o.isTodo || x.title == null || live.title() == null || x.title === live.title());
			restoreB.disabled = !!same; restoreB.title = same ? 'This is the text you have now' : 'Make this the current text (it can be undone)';
		}).catch(function (e) { if (my === gen) { prev.classList.remove('is-loading'); diffBox.classList.remove('is-loading'); prev.textContent = ''; toast(e.message, true); } });
	}
	function load(then) {
		if (!pid) { versions = []; paintList(); return; }
		api('GET', BP + 'posts/' + pid + '/versions').then(function (l) {
			if (!document.body.contains(pane)) return;
			versions = l || []; paintList();
			var keep = versions.filter(function (v) { return v.id === sel; })[0];
			if (then) then(); else if (keep) pick(keep); else if (versions.length) pick(versions[0]);
		}).catch(function (e) { empty.textContent = 'Could not load the versions (' + e.message + ').'; empty.hidden = false; });
	}
	restoreB.addEventListener('click', function () { if (!restoreB.disabled) { ask.hidden = false; askOk.focus(); } });
	askNo.addEventListener('click', function () { ask.hidden = true; restoreB.focus(); });
	askOk.addEventListener('click', function () {
		var v = versions.filter(function (x) { return x.id === sel; })[0]; if (!v || restoreB.disabled) return;
		ask.hidden = true; restoreB.disabled = true;
		var b0 = liveBinding(key, pid); if (b0) undoFlush(b0); // what is shown now stays one Ctrl+Z away
		// typing not saved yet is saved first (it becomes a version: the restore can never take it away)
		flushItem(key, pid).then(function (ok) {
			if (!ok) throw new Error('Your latest typing could not be saved, so nothing was restored.');
			return api('POST', BP + 'posts/' + pid + '/versions/' + v.id + '/restore').then(function (r) { return restoreTitle(pid, r); });
		}).then(function (r) {
			var b = liveBinding(key, pid); if (b && b.adopt) b.adopt(r);
			close();
			undoable('Version from ' + versionTime(v.at) + ' restored', function () { return undoRestore(key, pid, r); }, key);
		}).catch(function (e) { restoreB.disabled = false; toast(e.message, true); });
	});
	load();
	pane.focus();
}
// A restored version brings its TITLE back too (owner 2026-12-22). When that title would rename folders, the server restores the text and answers
// `title_wanted`: the name goes through the rename route with the same "Are you sure?" as everywhere (withMoveWord, which honours "ask before
// moving files"). Cancelled: the text is restored and the page says the name was kept. -> the restore's answer, with the title that now stands.
function restoreTitle(pid, r) {
	if (!r || !r.title_wanted) return Promise.resolve(r);
	var want = r.title_wanted;
	return withMoveWord(function (mf) { return api('POST', BP + 'todo/' + pid + '/rename', Object.assign({ title: want }, mf ? { move_files: true, folders: mf } : {})); }).then(function (res) {
		if (res === MOVE_CANCELLED) { toast('The text is restored; the name was kept (\u201c' + r.title + '\u201d).'); return r; }
		r.title = res.title; delete r.title_wanted;
		loadTodos(true); renderRecents(); if (projectOfTask(pid) || (res.moved && res.moved.length)) loadProjects(); else refreshShownNames();
		return r;
	}, function (e) { toast('The text is restored; the name was kept: ' + e.message, true); return r; });
}
// The Undo of a History restore: the server restores exactly the version that held the state the restore replaced (r.before), and
// only while the item is as the restore left it: no newer version (r.after is still the newest) and no unsaved typing in an editor
// that shows it. Else nothing changes, and the member is told that History still has every version.
function undoRestore(key, pid, r) {
	var refuse = 'Not undone: the text changed after the restore. History still has every version.';
	var b = liveBinding(key, pid);
	if (b && b.dirty && b.dirty()) return Promise.resolve(refuse);
	if (!r || !r.before) return Promise.resolve(refuse);
	return api('GET', BP + 'posts/' + pid + '/versions').then(function (l) {
		if (!l || !l.length || l[0].id !== r.after) return refuse;
		var b2 = liveBinding(key, pid); if (b2 && b2.dirty && b2.dirty()) return refuse;
		return api('POST', BP + 'posts/' + pid + '/versions/' + r.before + '/restore').then(function (r1) { return restoreTitle(pid, r1); }).then(function (r2) {
			var b3 = liveBinding(key, pid); if (b3 && b3.adopt) b3.adopt(r2);
			return '';
		}, function (e) { if (e && e.status === 404) return 'Not undone: that version is no longer kept. History has the others.'; throw e; });
	});
}
// ---- Compare (History): the TEXT of two versions, block by block, then word by word inside a changed block. A plain LCS with the
// common start and end cut first; past DIFF_CELLS of work it gives up and shows the two texts side by side. Everything is text nodes.
var DIFF_CELLS = 2000000;
function diffSeq(a, b) { // -> [[op, item]] (op '=' | '-' | '+'), or null when too large
	var pre = 0, suf = 0;
	while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
	while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
	var A = a.slice(pre, a.length - suf), B = b.slice(pre, b.length - suf), n = A.length, m = B.length;
	if (n * m > DIFF_CELLS) return null;
	var L = [], i, j;
	for (i = 0; i <= n; i++) L.push(new Uint32Array(m + 1));
	for (i = n - 1; i >= 0; i--) for (j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
	var out = a.slice(0, pre).map(function (x) { return ['=', x]; });
	i = 0; j = 0;
	while (i < n || j < m) {
		if (i < n && j < m && A[i] === B[j]) { out.push(['=', A[i]]); i++; j++; }
		else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) { out.push(['+', B[j]]); j++; }
		else { out.push(['-', A[i]]); i++; }
	}
	return out.concat(a.slice(a.length - suf).map(function (x) { return ['=', x]; }));
}
function diffBlocks(html) { return htmlToText(toHtml(html || '')).split('\n').map(function (l) { return l.replace(/\s+$/, ''); }).filter(function (l) { return l !== ''; }); }
// box gets: an optional title line, then the blocks (unchanged runs folded to their edges), or the two texts side by side
function renderDiff(box, aHtml, bHtml, aTitle, bTitle, head) {
	box.textContent = '';
	box.appendChild(el('div', 'bp-diff-head', head));
	var any = false;
	if (aTitle != null && bTitle != null && aTitle !== bTitle) {
		any = true;
		var t = el('div', 'bp-diff-line bp-diff-title'); t.appendChild(document.createTextNode('Title: '));
		t.appendChild(el('del', null, aTitle)); t.appendChild(document.createTextNode(' ')); t.appendChild(el('ins', null, bTitle));
		box.appendChild(t);
	}
	var A = diffBlocks(aHtml), B = diffBlocks(bHtml), ops = diffSeq(A, B);
	if (!ops) { // too large to compare: the two texts side by side
		var two = el('div', 'bp-diff-side');
		[[A, 'Before'], [B, 'After']].forEach(function (c) { var col = el('div', 'bp-diff-col'); col.appendChild(el('div', 'bp-diff-colh', c[1])); col.appendChild(el('div', 'bp-diff-text', c[0].join('\n'))); two.appendChild(col); });
		box.appendChild(two); return;
	}
	var rows = [];
	for (var k = 0; k < ops.length;) { // a run of deleted blocks then inserted ones: paired up, compared word by word
		if (ops[k][0] === '=') { rows.push(ops[k]); k++; continue; }
		var del = [], ins = [];
		while (k < ops.length && ops[k][0] !== '=') { (ops[k][0] === '-' ? del : ins).push(ops[k][1]); k++; }
		for (var p = 0; p < Math.max(del.length, ins.length); p++) {
			if (p < del.length && p < ins.length) rows.push(['~', del[p], ins[p]]); else if (p < del.length) rows.push(['-', del[p]]); else rows.push(['+', ins[p]]);
		}
	}
	function line(cls) { var d = el('div', 'bp-diff-line ' + cls); box.appendChild(d); return d; }
	for (var r = 0; r < rows.length;) {
		if (rows[r][0] !== '=') {
			any = true;
			var x = rows[r];
			if (x[0] === '-') line('is-del').appendChild(el('del', null, x[1]));
			else if (x[0] === '+') line('is-ins').appendChild(el('ins', null, x[1]));
			else {
				var d = line('is-chg'), w = diffSeq(x[1].split(/(\s+)/), x[2].split(/(\s+)/));
				if (!w) { d.appendChild(el('del', null, x[1])); d.appendChild(document.createTextNode(' ')); d.appendChild(el('ins', null, x[2])); }
				else w.forEach(function (o2) { d.appendChild(o2[0] === '=' ? document.createTextNode(o2[1]) : el(o2[0] === '-' ? 'del' : 'ins', null, o2[1])); });
			}
			r++; continue;
		}
		var e = r; while (e < rows.length && rows[e][0] === '=') e++;
		var run = rows.slice(r, e), first = r === 0, last = e === rows.length; // context: 2 blocks next to a change, the rest folded
		var keepA = first ? 0 : 2, keepB = last ? 0 : 2;
		if (run.length <= keepA + keepB + 1) run.forEach(function (q) { line('is-same').textContent = q[1]; });
		else {
			run.slice(0, keepA).forEach(function (q) { line('is-same').textContent = q[1]; });
			line('is-fold').textContent = '⋯ ' + (run.length - keepA - keepB) + ' unchanged';
			run.slice(run.length - keepB).forEach(function (q) { line('is-same').textContent = q[1]; });
		}
		r = e;
	}
	if (!any) box.appendChild(el('div', 'bp-diff-none', 'No differences in the text.'));
}
