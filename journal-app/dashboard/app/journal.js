import { BOOT, BP, api, debounce, deferLoading, el, preview, state, toast } from './core.js';
import { bpOverflow, copyText } from './ui.js';
import { buildRTE, flashSave, getEditor, hideSave, htmlToText, setEditor, toHtml, unflashSave } from './editor.js';
import { openHistory, undoAttach, undoEnter, undoFlush, undoRekey } from './undo.js';
import { buildLinksPanel } from './links.js';
import { set_dayLineSync, set_journalSync } from './data.js';
import { buildTopName, renderToday, setTopTitle } from './shell.js';
import { saveView } from './nav.js';
import { scTitle } from './shortcuts.js';
import { buildDayLine, shiftDate } from './when.js';
export var journalDayNav = null; // the open journal's ‹ › buttons, for the day_prev / day_next shortcuts
// ---- right page: journal editor ---------------------------------------
export function renderJournalView(box, id) {
	// Header name "<user>'s Journal", the same switcher button the todo / project pages have (owner, 2026-11-11).
	setTopTitle(buildTopName(el('button', 'bp-top-name-txt', (BOOT.user ? BOOT.user + '’s ' : '') + 'Journal')));
	if (!id) { renderJournalEditor(box, { id: 0, date: state.view.date || state.today.date, content: '', rev: EMPTY_REV }); return; }
	var loaded = deferLoading(box);
	api('GET', BP + 'journal/' + id + '?context=edit').then(function (p) {
		loaded();
		if (state.view.type !== 'journal' || state.view.id !== id) return;
		renderJournalEditor(box, { id: id, date: (p.title.raw || p.title.rendered || '').trim(), content: p.content.raw || '', rev: p.content_rev || '' });
	}).catch(function (e) { loaded(); box.innerHTML = ''; box.appendChild(el('div', 'bp-empty', 'Could not load entry: ' + e.message)); });
}
var EMPTY_REV = 'd41d8cd98f00b204e9800998ecf8427e'; // content_rev of an empty body (md5 of ''): the base of a day that does not exist yet
function renderJournalEditor(box, entry) {
	box.innerHTML = '';
	// The content_rev this editor's text is based on: every save names it (`base`) and the server refuses the save (409) when the
	// entry changed elsewhere meanwhile, instead of replacing the whole entry (the same guard as the todo notes).
	var baseRev = entry.rev || '';
	box.classList.add('bp-right--fill'); // editor fills the panel; autosave on blur
	var curId = entry.id; // 0 until materialized on first edit
	var date = entry.date;
	var navDate = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : state.today.date;
	var gen = 0; // bumps on each in-place day switch (guards stale save callbacks)

	var head = el('div', 'bp-head');
	var h2 = el('h2', 'bp-ovf-keep', date); head.appendChild(h2); // no "· today" suffix (date width stays stable)
	var nav = el('div', 'bp-daynav bp-ovf-group');
	var navspin = el('span', 'bp-navspin'); // loading indicator, left of the nav buttons
	var prev = el('button', 'bp-navbtn', '‹'); scTitle(prev, 'Previous day', 'day_prev');
	var todayB = el('button', 'bp-navbtn', 'today'); todayB.title = 'Jump to today';
	var next = el('button', 'bp-navbtn', '›'); scTitle(next, 'Next day', 'day_next');
	if (curId && curId === state.today.id) { todayB.disabled = true; } // already on today → grayed
	journalDayNav = { prev: prev, next: next }; // the day_prev / day_next shortcuts (document handler in boot) press these
	prev.addEventListener('click', function () { switchDay(shiftDate(navDate, -1)); });
	next.addEventListener('click', function () { switchDay(shiftDate(navDate, 1)); });
	todayB.addEventListener('click', function () { switchDay(state.today.date); });
	nav.appendChild(navspin); nav.appendChild(prev); nav.appendChild(todayB); nav.appendChild(next); head.appendChild(nav);
	// 💾 appears while typed changes haven't reached the server (save is on blur),
	// same affordance as the ToDo panes' save button; click = save now.
	var saveBtn = el('button', 'bp-navbtn', '💾'); saveBtn.title = 'Save now (unsaved changes)';
	saveBtn.style.display = 'none';
	var saveTimer; // debounced autosave — saves 3s after typing stops (same as the ToDo panes)
	saveBtn.addEventListener('mousedown', function (e) { e.preventDefault(); }); // keep editor focus + caret
	saveBtn.addEventListener('click', function () { clearTimeout(saveTimer); saveJournal(); });
	head.appendChild(saveBtn);
	var status = el('span', 'bp-autosave'); status.id = 'bp-journal-status'; head.appendChild(status);
	bpOverflow(head);
	box.appendChild(head);
	var dayLine = buildDayLine(function () { return navDate; }); // `3 tasks, 2 events`, `4 unfinished earlier` (docs/design/calendar.md)
	box.appendChild(dayLine.el); box.appendChild(dayLine.tasks);
	box.appendChild(buildRTE('bp-journal-body', entry.content || '', { save: function () { clearTimeout(saveTimer); saveJournal(); }, history: function () {
		openHistory({ name: date, postId: function () { return curId; }, binding: jUndo, isTodo: false });
	} }));
	var linksPanel = buildLinksPanel(curId); // the "⇠ linked · mentions" control for this day (the list opens in a popover)
	box.appendChild(linksPanel);

	dayLine.load(); set_dayLineSync(dayLine.load);
	var savedJ = getEditor('bp-journal-body'); // baseline = editor's normalized HTML
	var saving = false, saveAgain = false;
	// the day's undo history (kept by the app per day: leaving the day and coming back, Ctrl+Z goes on where it stopped)
	var jBody = document.getElementById('bp-journal-body');
	var jUndo = undoAttach(jBody, { key: 'journal:' + navDate, changed: function () { jBody.dispatchEvent(new Event('input')); }, note: function (t) { status.textContent = t; }, postId: function () { return curId; },
		flush: flushJournal, dirty: jDirty,
		// History's restore (openHistory finds this binding by the day's key and post id: it is the day in view)
		adopt: function (r) { adopt({ id: curId, content: r.content, content_rev: r.content_rev }, true); } });
	// typing not saved yet (a blank day that does not exist yet is not: it is never created blank)
	function jDirty() { var c = getEditor('bp-journal-body'); return c !== savedJ && !(!curId && preview(c) === ''); }
	// The pending and in-flight saves of the day in view done: a promise of true when what the editor holds is saved (History, the day
	// switch). A save in flight with typing after it saves again when it lands (saveAgain); the promise waits for that one too.
	var saveWaiters = [];
	function settleSaves(ok) { var w = saveWaiters; saveWaiters = []; w.forEach(function (f) { f(ok && !jDirty()); }); }
	function flushJournal() {
		clearTimeout(saveTimer); saveTimer = 0;
		return new Promise(function (res) {
			if (saving) { saveAgain = true; saveWaiters.push(res); return; }
			saveJournal();
			if (saving) saveWaiters.push(res); else res(!jDirty());
		});
	}

	function saveJournal() {
		if (!document.getElementById('bp-journal-body')) return; // editor gone
		var content = getEditor('bp-journal-body');
		if (content === savedJ) { hideSave(saveBtn); return; } // unchanged
		if (!curId && preview(content) === '') { hideSave(saveBtn); return; } // virtual day still blank — don't create
		// One save at a time: a second one sent on the same base (blur right after the debounce fired) would be refused as stale.
		if (saving) { saveAgain = true; return; }
		saving = true;
		var fin = function () { saving = false; if (saveAgain) { saveAgain = false; saveJournal(); } if (!saving) settleSaves(true); };
		var myGen = gen, sid = curId, sdate = navDate; // capture — a day switch may follow
		var done = function (realId, rev) {
			if (myGen === gen) { // still on the same day — safe to touch editor-bound state
				if (rev) baseRev = rev; // advance to the just-written rev
				savedJ = content; status.textContent = '';
				if (getEditor('bp-journal-body') === content) flashSave(saveBtn); // else: typed during the save — 💾 stays, the debounce re-saves
				if (!sid) {
					curId = realId;
					linksPanel.refresh(curId);
					if (state.view.type === 'journal' && !state.view.id && state.view.date === sdate) { state.view.id = curId; saveView(); }
					if (curId === state.today.id) { todayB.disabled = true; }
				}
			}
			if (realId === state.today.id) { state.today.content = content; renderToday(); }
			fin();
		};
		var err = function (e) {
			saving = false; saveAgain = false; // no automatic retry after a failure: the next edit or blur saves again
			settleSaves(false);
			if (myGen === gen) { status.textContent = ''; }
			// 409 = the entry changed elsewhere since this editor loaded it (another tab or device, a to-do archived into the day).
			// Same recovery as the todo notes: once typing has stopped, put the member's text on the clipboard and show the latest
			// version; while they still type, keep the stale base so the next debounced save lands here again.
			if (e && e.status === 409 && e.data && e.data.conflict) {
				if (myGen !== gen) { toast('That day changed elsewhere, so your edit to it was not saved.', true); return; }
				if (getEditor('bp-journal-body') === content) {
					copyText(htmlToText(content));
					adopt(e.data);
					toast('This entry changed elsewhere — it now shows the latest version; your text is on the clipboard, paste to re-apply.', true);
				} else {
					toast('This entry changed elsewhere — it will catch up once you pause typing (your text is safe).', true);
				}
				return;
			}
			toast(e.message, true);
		};
		var payload = baseRev ? { content: content, base: baseRev } : { content: content };
		if (!sid) { api('POST', BP + 'journal/day/' + sdate, payload).then(function (j) { done(j.id, j.content_rev); }).catch(err); }
		else { api('POST', BP + 'journal/' + sid, payload).then(function (p) { done(sid, p && p.content_rev); }).catch(err); }
	}
	// Show the server's version of this day ({id, content, content_rev}) and make it the new baseline.
	// asStep: the member's own History restore (one step of the day's undo history); else a change from elsewhere (the guard drops the stack)
	function adopt(j, asStep) {
		if (asStep) { undoFlush(jUndo); jBody.innerHTML = toHtml(j.content || ''); undoFlush(jUndo); } else setEditor('bp-journal-body', toHtml(j.content || ''));
		savedJ = getEditor('bp-journal-body'); baseRev = j.content_rev || '';
		clearTimeout(saveTimer); status.textContent = ''; hideSave(saveBtn);
		if (j.id && j.id !== curId) {
			curId = j.id; linksPanel.refresh(curId);
			if (state.view.type === 'journal' && !state.view.id && state.view.date === navDate) { state.view.id = curId; saveView(); }
			todayB.disabled = curId === state.today.id;
		}
		if (curId && curId === state.today.id) { state.today.content = j.content || ''; renderToday(); }
	}
	// Cross-tab sync (revSeen): reload this day when it changed elsewhere, unless it has unsaved typing. Returns true while the
	// editor is dirty on today (the Today card then keeps showing what is being typed).
	set_journalSync(function () {
		var dirty = getEditor('bp-journal-body') !== savedJ;
		if (dirty) return curId === state.today.id;
		var myGen = gen;
		api('GET', BP + 'journal/day/' + navDate).then(function (j) {
			if (myGen !== gen || !document.getElementById('bp-journal-body')) return;
			if (getEditor('bp-journal-body') !== savedJ) return; // typing began meanwhile: the save guard takes it from here
			if ((j.content_rev || '') !== baseRev) adopt(j);
		}).catch(function () {});
		return false;
	});
	var jb = document.getElementById('bp-journal-body'); if (jb) jb.addEventListener('blur', saveJournal);
	if (jb) jb.addEventListener('input', function () { // unsaved typing → show 💾 immediately + autosave 3s after typing stops
		unflashSave(saveBtn); saveBtn.style.display = ''; status.textContent = '';
		clearTimeout(saveTimer); saveTimer = setTimeout(saveJournal, 3000);
	});
	// Live-refresh the left Today summary as you type (the persisted save still happens
	// on blur). Only when editing today's entry; the card lives in the left bar so
	// re-rendering it doesn't disturb the editor's focus/caret.
	if (jb) jb.addEventListener('input', debounce(function () {
		if (curId === state.today.id && document.getElementById('bp-journal-body')) {
			state.today.content = getEditor('bp-journal-body'); renderToday();
		}
	}, 300));

	// In-place day switch: load the target day and swap content WITHOUT unmounting the editor. Typing not saved yet is saved to the day
	// it was typed on FIRST (the pending save and one in flight, awaited); a save that fails keeps the day (the text is never dropped,
	// and never lands on the next day); typing that starts while the next day loads restarts the switch (that typing is saved first).
	var switchReq = 0;
	function switchDay(ymd) {
		var my = ++switchReq;
		navspin.classList.add('on');
		flushJournal().then(function (ok) {
			if (my !== switchReq) return null; // a newer switch took over
			if (!ok) { navspin.classList.remove('on'); toast('This day is not saved yet, so the day did not change. Try again.', true); return null; }
			var myGen = ++gen;
			return api('GET', BP + 'journal/day/' + ymd).then(function (j) { return myGen === gen ? j : null; }); // null: superseded
		}).then(function (j) {
			if (!j || my !== switchReq) return; // superseded by a newer switch
			if (jDirty() || saving) { switchDay(ymd); return; } // typed while the day loaded: saved first, then the switch
			navspin.classList.remove('on');
			curId = j.id || 0;
			date = j.date || ymd;
			navDate = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : state.today.date;
			h2.textContent = date;
			undoRekey(jUndo, 'journal:' + navDate); // the day before keeps its history; this day continues its own
			jBody.innerHTML = toHtml(j.content || ''); undoEnter(jUndo); // the guard: this day's stack only if it leads to this text
			savedJ = getEditor('bp-journal-body'); baseRev = j.content_rev || '';
			status.textContent = ''; hideSave(saveBtn);
			todayB.disabled = !!(curId && curId === state.today.id);
			state.view = { type: 'journal', id: curId, date: navDate };
			linksPanel.refresh(curId);
			dayLine.load();
			renderToday(); saveView();
		}).catch(function (e) { if (my === switchReq) navspin.classList.remove('on'); toast(e.message, true); });
	}
}
