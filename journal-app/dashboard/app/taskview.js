import { BP, api, deferLoading, el, isNarrow, set_autoResume, set_autoStart, state, toast } from './core.js';
import { bpOverflow, bpPrompt, calModal, copyText } from './ui.js';
import { buildRTE, flashSave, getEditor, hideSave, htmlToText, setEditor, toHtml, unflashSave } from './editor.js';
import { openHistory, undoAttach, undoFlush, undoSync, undoable } from './undo.js';
import { buildLinksPanel } from './links.js';
import { loadArchived, loadProjects, loadTodos, refreshShownNames, set_chatSync, set_todoSync, set_topNameSync } from './data.js';
import { selectInFiles } from './files.js';
import { keywordTitle, wireMic } from './voice.js';
import { buildTopName, fitTopName, projectNameFor, renderRecents, setTopTitle } from './shell.js';
import { MOVE_CANCELLED, TG, archiveTodo, atPickParent, closeTodo, deleteTodo, renderTodos, withMoveWord } from './tasks.js';
import { projectOfTask, showView } from './nav.js';
import { buildWhenButtons, calDayLabel, calPickDay, showWhenForm, whenHeadText } from './when.js';
import { buildCalButton, refreshCals } from './calendar.js';
import { SPLIT_MODE_KEY, applyTodoSplit, buildPaneTabs, buildTodoSplitter, focusPane, maxBtn, paneMax, setPaneMax, setTodoSplitMode, splitMode } from './panes.js';
import { renderChat } from './chat.js';
import { fillAccessKey, showProjectSettings } from './project-settings.js';
import { mountProject } from './project.js';
import { renderTaskSteps } from './steps.js';
import { pmLoad } from './manage.js';
import { clawForProject, paneSeat } from './term-attach.js';
import { uploadFile, uploadRefusal } from './upload.js';
// ---- right page: todo detail (title + body + chat) ---------------------
// Folder tree picker (full depth; the member's project folders only). opts: { title, body, groups, selected, noSub }
// (groups from projects/tree; selected = a full_path to preselect; noSub hides the new-subfolder field).
// Resolves { group, sub }: group = the picked tree group (null = top level), sub = optional new subfolder path ('' when none).
// null on cancel.
function pickProjectFolder(opts) {
	opts = opts || {};
	return new Promise(function (resolve) {
		var groups = opts.groups || [], byParent = {}, known = {}, sel = null, rows = [], rowG = [];
		groups.forEach(function (g) { known[g.id] = 1; });
		groups.forEach(function (g) { var k = known[g.parent_id] ? g.parent_id : 0; (byParent[k] = byParent[k] || []).push(g); });
		Object.keys(byParent).forEach(function (k) { byParent[k].sort(function (a, b) { return a.full_path.localeCompare(b.full_path); }); });
		var ov = el('div', 'bp-modal-ov'), modal = el('div', 'bp-modal bp-ask');
		var head = el('div', 'bp-modal-head'); head.appendChild(el('span', 'bp-modal-title', opts.title || 'Pick a folder'));
		var x = el('button', 'bp-modal-x', '✕'); head.appendChild(x); modal.appendChild(head);
		if (opts.body) modal.appendChild(el('div', 'bp-ask-body', opts.body));
		var tree = el('div', 'bp-pick-tree');
		var sub = el('input', 'bp-ask-input'); sub.type = 'text'; sub.placeholder = 'New subfolder (optional), e.g. a/b';
		sub.setAttribute('autocapitalize', 'off'); sub.setAttribute('autocorrect', 'off'); sub.spellcheck = false;
		function choose(g, btn) {
			sel = g;
			rows.forEach(function (r) { r.classList.toggle('sel', r === btn); });
		}
		function row(g, depth, label) {
			var btn = el('button', 'bp-pick-row', label); btn.type = 'button';
			btn.style.paddingLeft = (depth * 16 + 8) + 'px';
			btn.addEventListener('click', function () { choose(g, btn); });
			btn.addEventListener('dblclick', function () { choose(g, btn); yes(); });
			rows.push(btn); rowG.push(g); tree.appendChild(btn);
		}
		row(null, 0, '📁 (top level)');
		(function walk(pid, depth) {
			(byParent[pid] || []).forEach(function (g) { row(g, depth, '📁 ' + g.path); walk(g.id, depth + 1); });
		})(0, 0);
		modal.appendChild(tree);
		if (!opts.noSub) modal.appendChild(sub);
		var acts = el('div', 'bp-ask-acts');
		var cancel = el('button', 'bp-ask-btn', 'Cancel'), ok = el('button', 'bp-ask-btn bp-ask-ok', opts.okLabel || 'OK');
		acts.appendChild(cancel); acts.appendChild(ok); modal.appendChild(acts);
		ov.appendChild(modal); document.body.appendChild(ov);
		function done(v) { document.removeEventListener('keydown', onKey, true); ov.remove(); resolve(v); }
		function yes() { done({ group: sel, sub: opts.noSub ? '' : sub.value.trim().replace(/^\/+|\/+$/g, '') }); }
		function onKey(e) {
			if (e.key === 'Escape') { e.preventDefault(); done(null); }
			else if (e.key === 'Enter' && document.activeElement !== cancel && !(document.activeElement && document.activeElement.classList.contains('bp-pick-row'))) { e.preventDefault(); yes(); }
		}
		x.addEventListener('click', function () { done(null); });
		cancel.addEventListener('click', function () { done(null); });
		ok.addEventListener('click', yes);
		ov.addEventListener('mousedown', function (e) { if (e.target === ov) done(null); });
		document.addEventListener('keydown', onKey, true);
		var pre = 0;
		if (opts.selected) rowG.forEach(function (g, i) { if (g && g.full_path === opts.selected) pre = i; });
		choose(rowG[pre], rows[pre]);
		rows[pre].focus();
	});
}
// "support-desk-chatbot" -> "Support Desk Chatbot" (server/lib/humanNames.js humanName): the name a clone starts with, editable.
export function humanOfLeaf(leaf) { return String(leaf || '').split(/[-_]+/).filter(Boolean).map(function (w) { return w.charAt(0).toUpperCase() + w.slice(1); }).join(' '); }
// The one finish button of a task. "✓ Finish task" marks it done and writes its line into today's journal (owner 2026-12-23: a finished
// task shows in today's journal; the server's close), staying on the task; the caret menu holds "Archive, no journal line" (the old plain
// finish: put away, nothing written). `id` = the task.
function buildFinish(id) {
	var main = el('button', 'bp-todo-act bp-finish-main', '✓ Finish task'); main.type = 'button'; main.title = 'Mark this task done and add it to today’s journal';
	main.addEventListener('click', function () { closeTodo(id, true); });
	return buildSplitBtn('bp-finish', main, 'More ways to finish', function () {
		var out = [{ label: 'Archive, no journal line', title: 'Put it away without marking it done; nothing is written to the journal (a)', run: function () { archiveTodo(id); } }];
if (!projectOfTask(id)) out.push({ label: 'Delete task', title: 'Move it to the trash (Undo brings it back)', run: function () { deleteTodo(id); } });
return out;
	});
}
// One action and its variants in a caret menu (the rule: one action visible, the rest behind the caret). items() -> [{label, title, run}],
// read at each open, so the menu says what is true then.
function buildSplitBtn(cls, main, moreTitle, items, kind) { // kind: the class stem of the caret and its menu ('bp-finish' by default)
	kind = kind || 'bp-finish';
	var wrap = el('span', cls);
	var more = el('button', 'bp-todo-act ' + kind + '-more'); more.type = 'button'; more.title = moreTitle; more.setAttribute('aria-label', moreTitle); more.setAttribute('aria-haspopup', 'menu'); more.setAttribute('aria-expanded', 'false');
	more.appendChild(el('span', 'bp-cx-caret'));
	var menu = null, off = null;
	function close() { if (!menu) return; menu.remove(); menu = null; more.setAttribute('aria-expanded', 'false'); if (off) { off(); off = null; } }
	function open() {
		close();
		menu = el('div', 'ptmenu bp-plusmenu ' + kind + '-menu'); menu.setAttribute('role', 'menu');
		var first = null;
		items().forEach(function (x) {
			var it = el('button', 'ptmenu-item', x.label); it.type = 'button'; it.setAttribute('role', 'menuitem'); it.title = x.title || '';
			it.addEventListener('click', function () { close(); x.run(); });
			menu.appendChild(it); if (!first) first = it;
		});
		document.body.appendChild(menu);
		var r = more.getBoundingClientRect(), mw = menu.offsetWidth;
		menu.style.left = Math.max(8, Math.min(r.right - mw, window.innerWidth - mw - 8)) + 'px'; menu.style.top = Math.round(r.bottom + 4) + 'px';
		more.setAttribute('aria-expanded', 'true'); if (first) first.focus();
		function onDown(e) { if (!menu.contains(e.target) && !more.contains(e.target)) close(); }
		function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); more.focus(); } else if (e.key === 'Tab') close(); }
		document.addEventListener('mousedown', onDown, true); document.addEventListener('keydown', onKey, true); window.addEventListener('resize', close);
		off = function () { document.removeEventListener('mousedown', onDown, true); document.removeEventListener('keydown', onKey, true); window.removeEventListener('resize', close); };
	}
	more.addEventListener('click', function () { if (menu) close(); else open(); });
	wrap.appendChild(main); wrap.appendChild(more);
	return wrap;
}
// The day controls in the top line of a task with a folder (its lower half is the session, so it has no bar with them): Add to today
// (Take off today once it is on today) and, behind the caret, Schedule event and the calendar of this task. The same requests and form
// as buildWhenButtons; w.paintWhen (called by every change of the day, here or in a chat bar) repaints it.
function buildDayActs(w) {
	var main = el('button', 'bp-todo-act bp-day-main', 'Add to today'); main.type = 'button';
	function onToday() { var wh = w.todo.when; return !!(wh && wh.kind === 'task' && wh.date === state.today.date); }
	function isEvent() { var wh = w.todo.when; return !!(wh && wh.kind === 'event'); }
	function changed(wh) { w.todo.when = wh || null; if (w.paintWhen) w.paintWhen(); if (w.paintBtns) w.paintBtns(); refreshCals(true); }
	function paint() {
		var on = onToday(), t = isEvent() ? 'Change event' : on ? 'Take off today' : 'Add to today';
		if (main.textContent !== t) main.textContent = t;
		main.title = isEvent() ? 'Change the day or time' : on ? 'On today: press to take the date off' : 'Put this task on today';
	}
	main.addEventListener('click', function () {
		if (isEvent()) { showWhenForm({ todo: w.todo.id, when: w.todo.when, date: state.today.date, onDone: function (r) { changed(r && r.when); } }); return; }
		main.disabled = true;
		(onToday() ? api('DELETE', BP + 'todo/' + w.todo.id + '/when') : api('POST', BP + 'todo/' + w.todo.id + '/task', {}))
			.then(function (r) { changed(r && r.when); }).catch(function (e) { toast(e.message, true); }).then(function () { main.disabled = false; });
	});
	var wrap = buildSplitBtn('bp-day-acts bp-ovf-keep', main, 'More day choices', function () {
		var out = [];
		if (!isEvent()) out.push({ label: 'Schedule event', title: 'Give this task a start and an end, or make it an all-day event', run: function () { showWhenForm({ todo: w.todo.id, when: w.todo.when, date: state.today.date, onDone: function (r) { changed(r && r.when); } }); } });
		out.push({ label: 'Calendar of this task', title: 'The calendar with this task’s days', run: function () { showView('calendar', 0, { todo: w.todo.id }); } });
		return out;
	}, 'bp-day');
	var prev = w.paintWhen;
	w.paintWhen = function () { if (prev) prev(); paint(); };
	paint();
	return wrap;
}
// The bottom row of a task with no folder: either button gives THIS task a folder (the same task, not a
// second one) and goes on: a terminal starts as ▶ start does on a project, a picked file is attached into the new folder.
// The chat a task had before its first terminal, read only (one conversation per task: the session goes on with it; its messages stay stored).
function showEarlierChat(title, chats) {
	var m = calModal('Earlier chat · ' + (title || 'task'), 'bp-earlier-chat'), box = el('div', 'bp-ec-list');
	chats.forEach(function (c) {
		(c.transcript || []).forEach(function (t) {
			var r = el('div', 'bp-ec-turn bp-ec-' + (t.role === 'user' ? 'you' : 'ai'));
			r.appendChild(el('div', 'bp-ec-who', (t.role === 'user' ? 'You' : 'AI') + (t.ts ? ' · ' + String(t.ts).slice(0, 16) : '')));
			r.appendChild(el('div', 'bp-ec-text', String(t.content || '')));
			box.appendChild(r);
		});
	});
	m.modal.appendChild(box);
}
function buildNoFilesRow(id, parent, home, hadFolder, chats, foldersBelow) {
	var row = el('div', 'bp-nofiles');
	if (foldersBelow) { // its tasks hold the folders: it is their directory (owner 2026-12-22): a session starts IN that directory, which then counts as a project
		row.classList.add('bp-nofiles-dir');
		row.appendChild(el('span', 'bp-nofiles-t', 'The files are in the tasks under this one.'));
		var dacts = el('span', 'bp-nofiles-acts'), dterm = el('button', 'bp-todo-act bp-nofiles-btn bp-nofiles-term bp-nofiles-dirterm', '▶ Open a terminal'); dterm.type = 'button';
		dterm.title = 'Start a session in this directory: it sees all the projects beneath it, and this task becomes a project';
		var dconvo = (chats || []).filter(function (c) { return c.session; }).sort(function (x, y) { return (y.used || 0) - (x.used || 0); })[0]; // one conversation per task
		dterm.addEventListener('click', function () {
			dterm.disabled = true;
			api('POST', BP + 'todo/' + id + '/folder').then(function (r) {
				return Promise.all([loadProjects(), loadTodos()]).then(function () { return r; });
			}).then(function (r) {
				var np = projectOfTask(id);
				if (!np) throw new Error('The directory was taken, but the list has not caught up: reload the page.');
				set_autoStart(r.full_path); set_autoResume(dconvo ? { path: r.full_path, id: dconvo.session } : null); showView('project', np.id);
			}).catch(function (e) { dterm.disabled = false; toast(e.message, true); });
		});
		dacts.appendChild(dterm); row.appendChild(dacts);
		return row;
	}
	if (home && home.id && !hadFolder) { // provisional rule C: a task without a folder uses the nearest task above it that holds one (`home`); it may
		// still get its own (any task at any depth may have a folder): the quiet "Give it its own folder" below
		var pn = home.title || 'its task';
		row.appendChild(el('span', 'bp-nofiles-t', 'This is a step of “' + pn + '”. Its files and terminal are there.'));
		var pa = el('span', 'bp-nofiles-acts'), go = el('button', 'bp-todo-act bp-nofiles-btn bp-nofiles-term bp-nofiles-up', '↑ Open ' + pn); go.type = 'button';
		go.addEventListener('click', function () { showView('todo', home.id); });
		var own = el('button', 'bp-todo-act bp-nofiles-btn bp-nofiles-own', 'Give it its own folder'); own.type = 'button';
		own.addEventListener('click', function () {
			own.disabled = true;
			api('POST', BP + 'todo/' + id + '/folder').then(function () { return Promise.all([loadProjects(), loadTodos()]); }).then(function () { var np = projectOfTask(id); if (np) showView('project', np.id); }).catch(function (e) { own.disabled = false; toast(e.message, true); });
		});
		pa.appendChild(go); pa.appendChild(own); row.appendChild(pa);
		return row;
	}
	row.appendChild(el('span', 'bp-nofiles-t', 'This task has no files yet.'));
	var acts = el('span', 'bp-nofiles-acts');
	var term = el('button', 'bp-todo-act bp-nofiles-btn bp-nofiles-term', '▶ Open a terminal'); term.type = 'button'; term.title = 'Give this task a folder and start a session in it';
	var att = el('button', 'bp-todo-act bp-nofiles-btn bp-nofiles-att', '📎 Attach a file'); att.type = 'button'; att.title = 'Give this task a folder and put a file in it';
	var fin = el('input'); fin.type = 'file'; fin.style.display = 'none'; fin.setAttribute('aria-hidden', 'true');
	acts.appendChild(term); acts.appendChild(att); acts.appendChild(fin); row.appendChild(acts);
	function busy(on) { term.disabled = att.disabled = on; }
	function grow() {
		busy(true);
		return api('POST', BP + 'todo/' + id + '/folder').then(function (r) {
			return Promise.all([loadProjects(), loadTodos()]).then(function () { return r; });
		}).then(function (r) {
			var np = projectOfTask(id);
			if (!np) throw new Error('The folder was made, but the list has not caught up: reload the page.');
			return { r: r, np: np };
		});
	}
	function fail(e) { busy(false); toast(e.message, true); }
	// one conversation per task: a task that has a chat starts its first terminal inside the most recently used chat's conversation
	var convo = (chats || []).filter(function (c) { return c.session; }).sort(function (a, b) { return (b.used || 0) - (a.used || 0); })[0];
	if (convo) term.title = 'Give this task a folder and go on with its chat in a terminal';
	term.addEventListener('click', function () {
		grow().then(function (g) { set_autoStart(g.r.full_path); set_autoResume(convo ? { path: g.r.full_path, id: convo.session } : null); showView('project', g.np.id); }).catch(fail);
	});
	att.addEventListener('click', function () { fin.click(); }); // the picker opens on the press itself (a browser allows it only there); the folder follows the choice
	fin.addEventListener('change', function () {
		var f = fin.files && fin.files[0]; fin.value = '';
		if (!f) return;
		var no = uploadRefusal(f); if (no) { toast(no, true); return; } // refused before the folder is made (it would use a project of the plan)
		grow().then(function (g) {
			return uploadFile('sandbox', f, g.r.full_path).then(function (path) {
				showView('project', g.np.id);
				var rel = 'upload/' + String(path || '').split('/').pop();
				toast('attached ' + f.name);
				setTimeout(function () { selectInFiles(g.r.full_path, rel, null); }, 900);
			}, function (e) { showView('project', g.np.id); toast(e.message, true); }); // the folder is there now: its view, with the upload's error
		}).catch(fail);
	});
	return row;
}
// The one view of a task: its state, day and notes, its steps, the chat, and, once it holds a folder
// (`proj`, its row in the project list), the session half below with its files. A task without one ends in a row that gives it a folder.
var notesOpen = {}; // task id -> true when the member opened the folded notes (kept for the page's life)
export function renderTodoView(box, id, proj) {
	var loaded = deferLoading(box);
	function here() { return proj ? (state.view.type === 'project' && String(state.view.id) === String(proj.id)) : (state.view.type === 'todo' && state.view.id === id); }
	api('GET', BP + 'todo/' + id + '/well').then(function (w) {
		loaded();
		if (!here()) return;
		if (!proj && w.todo.folder) { var fp = projectOfTask(id); if (fp) { showView('project', fp.id); return; } } // it holds a folder: the view with the session half
		box.innerHTML = '';
		box.classList.add('bp-right--split'); // the split manages its own scrolling

		var head = el('div', 'bp-head bp-task-head');
		var archived = w.todo.status === 'bp_archived';
		// The top line of the one task view: its state (the server computes it: new / planned / in progress / backlog / done / archived), its
		// day, the carry toggle; at the right Chat and the one finish button. The NAME is in the page header (setTopTitle below).
		var chip = el('span', 'bp-state-chip bp-ovf-keep'), chip2 = null; // chip2: the same chip in the strip above a full-height session
		function paintChip() {
			var st = archived ? 'archived' : (w.todo.state || 'new'), lab = TG.filter(function (g) { return g[0] === st; })[0];
			[chip, chip2].forEach(function (c) { if (!c) return; var t = lab ? lab[1] : st; if (c.textContent !== t) c.textContent = t; c.setAttribute('data-state', st); });
		}
		paintChip(); head.appendChild(chip);
		var chipReady = false;
		function refreshChip() { // the day or the carry changed: the server says what state that is now
			api('GET', BP + 'todo/' + id + '/well').then(function (w2) { if (w2 && w2.todo && here()) { w.todo.state = w2.todo.state; paintChip(); } }).catch(function () {});
		}
		// The todo's "when" after its title, muted (a task's day, an event's day and times, a repeat's rule and next day); kept current by the
		// Add to today / Schedule event buttons of the bottom bar (w.paintWhen), no reload. An event's is a button that opens the Schedule
		// event form (owner 2026-12-16), a task's is text.
		var whenEl = el('button', 'bp-todo-when bp-ovf-keep'); whenEl.type = 'button';
		var carryT = el('button', 'bp-carry-btn bp-carry-toggle bp-ovf-keep'); carryT.type = 'button'; // the same switch as the Carry forward button of the bottom bars, which no longer draws one
		carryT.appendChild(el('span', 'bp-sw')); carryT.appendChild(el('span', 'bp-sw-t', 'Carry forward'));
		w.topCarry = true;
		w.paintWhen = function () {
			var wh = w.todo.when, t = whenHeadText(wh), ev = !!(wh && wh.kind === 'event');
			whenEl.textContent = t; whenEl.disabled = !ev; whenEl.title = ev ? 'Change the day or time' : t; whenEl.hidden = !t;
			var cr = !!(wh && wh.kind === 'task' && wh.carry); // only a task with a day; on = it stays on today's list until done
			carryT.hidden = !(wh && wh.kind === 'task'); carryT.classList.toggle('on', cr); carryT.setAttribute('aria-pressed', cr ? 'true' : 'false');
			carryT.title = cr ? 'It stays on today’s list every day until it is done: press to stop' : 'Keep this task on today’s list every day until it is done';
			if (chipReady) refreshChip();
		};
		w.paintWhen(); chipReady = true;
		head.appendChild(whenEl); head.appendChild(carryT);
		if (proj) head.appendChild(buildDayActs(w)); // its lower half is the session: the day's actions live in the top line
		carryT.addEventListener('click', function () {
			var wh = w.todo.when; if (!wh || wh.kind !== 'task') return;
			carryT.disabled = true;
			api('POST', BP + 'todo/' + w.todo.id + '/carry', { carry: !wh.carry })
				.then(function (r) { w.todo.when = (r && r.when) || null; w.paintWhen(); if (w.paintBtns) w.paintBtns(); refreshCals(true); }).catch(function (e) { toast(e.message, true); }).then(function () { carryT.disabled = false; });
		});
		whenEl.addEventListener('mousedown', function (e) { e.preventDefault(); });
		whenEl.addEventListener('click', function () {
			showWhenForm({ todo: w.todo.id, when: w.todo.when, date: state.today.date, onDone: function (r) { w.todo.when = (r && r.when) || null; w.paintWhen(); if (w.paintBtns) w.paintBtns(); refreshCals(true); } });
		});
		// Header name (same slot + ▾ as a project's name) + ✎ → rename modal; a task with a folder also has the ⚙ (its folder's settings, the
		// project settings of before). titleIn is the title's WORKING VALUE (what saveTodo sends), no longer an input element.
		var titleIn = { value: w.todo.title };
		// A title that carries a folder (the task's own, or folders beneath it: w.todo.folders_below, or a rename that moved some) is not part
		// of the notes' undo history: renaming it renames folders, its own confirmed action (the undoAttach title/setTitle hooks below)
		var titleFolders = !!proj || !!w.todo.folder || !!w.todo.folders_below;
		// The top bar shows the project's SHOWN name (owner 2026-12-23: its title behind its parent titles); the rename box and titleIn keep the raw
		// title. The parents part is a prefix of the shown name that follows a rename of an ancestor (topNameSync, after loadProjects).
		function shownPrefix() { var p = proj && (state.projects || []).filter(function (x) { return x.id === proj.id; })[0] || proj; var n = (p && p.name) || '', t = (p && p.title) || ''; return t && n.length > t.length && n.slice(-t.length) === t ? n.slice(0, n.length - t.length) : ''; }
		function topText(t) { return (proj ? shownPrefix() : '') + (t || 'Task'); }
		var nameTxt = el('button', 'bp-top-name-txt', topText(w.todo.title));
		if (proj) set_topNameSync(function () { if (!document.body.contains(nameTxt)) { set_topNameSync(null); return; } nameTxt.textContent = topText(titleIn.value); fitTopName(); });
		var topCol = el('span', 'bp-top-col');
		var topName = buildTopName(nameTxt, function () {
			bpPrompt('', titleIn.value, { title: 'Rename task', okLabel: 'Rename' }).then(function (v) {
				v = v ? v.replace(/\s+/g, ' ').trim() : v;
				if (!v || v === titleIn.value) return;
				var was = titleIn.value;
				// the rename route first: a rename that renames folders asks (withMoveWord) and is not undone with one click (it closes sessions)
				withMoveWord(function (mf) { return api('POST', BP + 'todo/' + id + '/rename', Object.assign({ title: v }, mf ? { move_files: true, folders: mf } : {})); }).then(function (res) {
					if (res === MOVE_CANCELLED || !document.body.contains(nameTxt)) return;
					var moved = !!(res.moved && res.moved.length);
					if (moved) titleFolders = true; // from now on the title stays out of the undo history
					if (tUndo) undoFlush(tUndo);
					titleIn.value = res.title; nameTxt.textContent = topText(res.title);
					if (tUndo) undoFlush(tUndo); // the title is part of the task's undo history (Ctrl+Z in the notes goes back through it too)
					clearTimeout(saveTimer); saveTodo();
					if (moved) { loadProjects(); loadTodos().then(renderTodos); toast('Renamed · the folder too'); return; }
					refreshShownNames(!!proj);
					undoable('Renamed', function () { // Ctrl+Z with no text field focused, or the toast's Undo
						if (document.body.contains(nameTxt) && titleIn.value === v) { undoFlush(tUndo); titleIn.value = was; nameTxt.textContent = topText(was); undoFlush(tUndo); clearTimeout(saveTimer); saveTodo(); return; }
						return api('POST', BP + 'todo/' + id + '/rename', { title: was }).then(function () { loadTodos().then(renderTodos); refreshShownNames(!!proj); });
					}, 'todo:' + id);
				}).catch(function (e) { toast(e.message, true); });
			});
		});
		if (proj) {
			var topGear = el('button', 'bp-top-name-caret bp-top-name-gear', '⚙'); topGear.type = 'button'; topGear.title = 'Project settings'; topGear.setAttribute('aria-label', 'Project settings');
			topGear.addEventListener('mousedown', function (e) { e.preventDefault(); });
			topGear.addEventListener('click', function () { showProjectSettings({ path: proj.path, name: proj.name || projectNameFor(proj.path) }); });
			topName.appendChild(topGear);
		}
		topCol.appendChild(topName); setTopTitle(topCol);
		// Tappable action buttons (replace the old keyboard-only legend); the x/a/t/b hotkeys still work for keyboard users via onHotkey.
		var acts = el('div', 'bp-todo-acts bp-task-acts');
		function actBtn(label, fn, title) { var b = el('button', 'bp-todo-act', label); b.title = title; b.addEventListener('click', fn); return b; }
		var chatB = actBtn('Chat', function () { onChatBtn(); }, 'Talk to the AI about this task'); chatB.type = 'button'; chatB.classList.add('td-chat-btn');
		// One conversation per task (owner 2026-12-21): once the task has a session (one runs now, or it had one: `had_session`), the chat goes on
		// in the terminal and the Chat button is not shown; the stored chat stays readable behind "Earlier chat".
		var hadSess = !!w.todo.had_session || !!(proj && clawForProject(proj, paneSeat(proj)).length);
		if (hadSess) {
			chatB.hidden = true; chatB.classList.add('td-chat-gone');
			var said = (w.chats || []).filter(function (c) { return Array.isArray(c.transcript) && c.transcript.length; });
			if (said.length) { var ec = actBtn('Earlier chat', function () { showEarlierChat(w.todo.title, said); }, 'The chat this task had before its terminal (read only)'); ec.type = 'button'; ec.classList.add('td-earlier-chat'); acts.appendChild(ec); }
		}
		acts.appendChild(chatB);
		// An archived todo (reached via search, the graph, a wikilink or RECENT history) shows ↩ unarchive in place of the finish button: back
		// to publish + the done flag cleared, so it returns to the open list. A task with a folder flips in place (setArchived): its session
		// half stays mounted; a task without one is drawn again.
		var finSlot = el('span', 'bp-fin-slot'); finSlot.style.display = 'contents'; acts.appendChild(finSlot);
		var stripFin = null, strip = null;
		function paintFinish() {
			finSlot.textContent = '';
			if (archived) finSlot.appendChild(actBtn('↩ unarchive', function () {
				api('POST', BP + 'todo/' + id + '/unarchive').then(function (u) { // bp/v1: status → publish + done cleared (core wp/v2 ignores meta here)
					var was = (u && u.was) || {};
					undoable('Back in the open list', function () {
						return api('POST', BP + 'todo/' + id + '/archive', { done: was.done, done_date: was.done_date }).then(function () {
							Promise.all([loadTodos(), loadArchived()]).then(function () { renderTodos(); renderRecents(); });
							var bx = document.getElementById('bp-right');
							if (bx && (proj ? state.view.type === 'project' : (state.view.type === 'todo' && state.view.id === id))) { if (!(proj && bx._setArchived && bx._setArchived(id, true))) renderTodoView(bx, id, proj); }
						});
					});
					Promise.all([loadTodos(), loadArchived()]).then(function () { renderTodos(); renderRecents(); });
					if (proj) setArchived(false); else renderTodoView(box, id, proj); // re-render: header + toolbar switch back to the open-todo set
				}).catch(function (e) { toast(e.message, true); });
			}, 'Restore this task to the open list (clears done)'));
			else finSlot.appendChild(buildFinish(id));
			if (stripFin) { stripFin.remove(); stripFin = null; }
			if (strip && !archived) { stripFin = buildFinish(id); stripFin.classList.add('td-strip-fin'); strip.appendChild(stripFin); }
		}
		function setArchived(on) { archived = !!on; w.todo.status = on ? 'bp_archived' : 'publish'; paintChip(); paintFinish(); refreshChip(); }
		paintFinish();
		// 💾 appears while typed changes haven't reached the server, same affordance
		// as the journal/ToDo.txt panes; click = save now.
		var saveTimer;
		var saveBtn = actBtn('💾', function () { clearTimeout(saveTimer); saveTodo(); }, 'Save now (unsaved changes)');
		saveBtn.style.display = 'none';
		saveBtn.addEventListener('mousedown', function (e) { e.preventDefault(); }); // keep editor focus + caret
		acts.appendChild(saveBtn);
		var sst = el('span', 'status'); acts.appendChild(sst);
		head.appendChild(acts);
		// Chat session controls — 🛑 stop · ⟳ recycle — in a right-hand slot that
		// renderChat fills, mirroring the project head's 🛑 ⟳ ⟳+ ⬆ group.
		var right = el('div', 'bp-head-right bp-ovf-group'); right.style.marginLeft = '0'; // acts already carries the auto margin
		var chatActs = el('span', 'bp-term-acts bp-ovf-group'); chatActs.id = 'bp-chat-acts'; right.appendChild(chatActs);
		head.appendChild(right);
		box.appendChild(head);

		// resizable split: body pane (top) + Claude session pane (bottom)
		var split = el('div', 'td-split');
		var bodyPane = el('div', 'td-pane td-body');
		// A child task shows where it belongs: one quiet line, an up arrow and the parent's title; it opens the parent (the project
		// view when the parent holds a folder, else the task view).
		if (w.parent) {
			var up = el('button', 'bp-todo-parent', '↑ ' + (w.parent.title || 'Task')); up.type = 'button';
			up.title = 'Open ' + (w.parent.title || 'the parent task');
			up.addEventListener('click', function () { showView('todo', w.parent.id); });
			bodyPane.appendChild(up);
		}
		// NOTES: the editor as ever. While the task's lower half is a session (a task with a folder) it folds to one line (the first
		// line of the text, an ellipsis) with an "open" link; the choice is kept per task for the page's life.
		var notesSec = el('div', 'bp-notes-sec');
		var notesHead = el('div', 'bp-sec-head'), notesFold = el('button', 'psteps-link bp-notes-fold', 'open'); notesFold.type = 'button';
		notesHead.appendChild(el('h3', 'bp-steps-h', 'Notes')); notesHead.appendChild(notesFold);
		var notesLine = el('div', 'bp-notes-line'); notesLine.hidden = true;
		var rte = buildRTE('bp-todo-body', w.todo.content || '', { save: function () { clearTimeout(saveTimer); saveTodo(); }, history: function () {
			openHistory({ name: titleIn.value || 'Task', postId: function () { return id; }, binding: tUndo, isTodo: true });
		} });
		notesSec.appendChild(notesHead); notesSec.appendChild(notesLine); notesSec.appendChild(rte);
		bodyPane.appendChild(notesSec);
		function paintNotes() {
			var folded = !!proj && !notesOpen[id];
			rte.hidden = folded; notesLine.hidden = !folded; notesFold.hidden = !proj;
			// no notes: one slim line ("Add notes…") instead of a large empty box; it opens on focus and shrinks again when left empty (CSS :focus-within)
			notesSec.classList.toggle('is-slim', !folded && !(htmlToText(getEditor('bp-todo-body') || '') || '').trim() && !/<(img|table|hr)\b/i.test(getEditor('bp-todo-body') || ''));
			notesFold.textContent = folded ? 'open' : 'fold'; notesFold.setAttribute('aria-expanded', String(!folded));
			if (folded) {
				var first = (htmlToText(getEditor('bp-todo-body') || '') || '').split('\n').map(function (l) { return l.trim(); }).filter(Boolean)[0] || '';
				notesLine.textContent = first || 'No notes yet.'; notesLine.classList.toggle('is-empty', !first);
			}
		}
		notesFold.addEventListener('click', function () { notesOpen[id] = !notesOpen[id]; paintNotes(); if (notesOpen[id]) focusPane(split, 'up'); });
		notesLine.addEventListener('click', function () { notesOpen[id] = true; paintNotes(); focusPane(split, 'up'); });
		// STEPS: the child tasks (the former steps list, the same component as ever); a link on the heading line shows the finished ones.
		var stepsSec = el('div', 'bp-steps-sec'), stepsBox = el('div', 'bp-steps-box'), stepsHead = el('div', 'bp-sec-head');
		var finLink = el('button', 'psteps-link bp-steps-fin', 'show 0 finished'); finLink.type = 'button'; finLink.hidden = true;
		stepsHead.appendChild(el('h3', 'bp-steps-h', 'Steps')); stepsHead.appendChild(finLink);
		stepsSec.appendChild(stepsHead); stepsSec.appendChild(stepsBox);
		bodyPane.appendChild(stepsSec);
		// No Save button — the body autosaves on blur; status shows in the header (sst).
		if (w.attachments.length) {
			var as = el('div', 'well-section'); as.appendChild(el('h3', null, 'Files'));
			w.attachments.forEach(function (a) { var lk = el('a', 'welllink', a.title || a.url); lk.href = a.url; lk.target = '_blank'; as.appendChild(lk); });
			bodyPane.appendChild(as);
		}
		// The links line: the parent row and the "⇠ linked · mentions" control (its list opens in a popover; a task with a folder
		// counts the notes that link the folder by its path too: the server merges them, so there is one control).
		var linksPanel = buildLinksPanel(id);
		bodyPane.appendChild(linksPanel);
		var sessPane = el('div', 'td-pane td-session');
		var termBox = null, chatBox = null; // a task with a folder: the lower half holds the session (termBox) and, on demand, the chat (chatBox)
		if (proj) { termBox = el('div', 'td-sess-term'); chatBox = el('div', 'td-sess-chat'); sessPane.appendChild(termBox); sessPane.appendChild(chatBox); }
		var chatPane = chatBox || sessPane;
		split._taskId = proj ? id : 0;
		split._running = function () { return !!proj && clawForProject(proj).length > 0; };
		split.appendChild(buildPaneTabs(split, !!proj)); // narrow-screen Task|Session (or Task|AI) tabs (top)
		split.appendChild(bodyPane);
		// The task in one line while the session has the whole height: its state, the first open step (a click goes to the Task half), how many
		// are open, and the finish button.
		var stripStep = null, stripN = null;
		if (proj) {
			strip = el('div', 'td-strip');
			chip2 = el('span', 'bp-state-chip'); paintChip();
			stripStep = el('button', 'td-strip-step', ''); stripStep.type = 'button'; stripStep.title = 'Go to the task'; stripN = el('span', 'td-strip-n', '');
			stripStep.addEventListener('click', function () { setTodoSplitMode(split, 'body'); });
			strip.appendChild(chip2); strip.appendChild(stripStep); strip.appendChild(stripN);
			paintFinish(); // its finish button
			split.appendChild(strip);
		}
		split.appendChild(buildTodoSplitter(split, proj));
		split.appendChild(sessPane);
		box.appendChild(split);
		box._setArchived = proj ? function (tid, on) { if (tid !== id || !document.body.contains(split)) return false; setArchived(on); return true; } : null; // archiveTodo flips a task with a folder in place
		// A task with no folder ends in a row that gives it one, on a press: no dialog, no question.
		if (!proj) box.appendChild(buildNoFilesRow(id, w.parent, w.home, w.todo.had_folder, w.chats, w.todo.folders_below));
		function onSteps(steps, finished) { // what the strip says about the steps (the list reports each load)
			if (!stripStep) return;
			var n = 0, first = null;
			(function walk(a) { a.forEach(function (x) { if (x.state === 'open') { n++; if (!first) first = x; } walk(x.children || []); }); })(steps);
			var t = first ? '▸ ' + first.title : 'No open step';
			if (stripStep.textContent !== t) stripStep.textContent = t;
			stripStep.disabled = !first;
			var c = n === 1 ? '1 step open' : n + ' steps open';
			if (stripN.textContent !== c) stripN.textContent = c;
		}
		renderTaskSteps(stepsBox, id, { proj: proj, filesBtn: split._filesBtn, fin: finLink, onLoad: onSteps }); // after the split is on the page: the list loads only into a pane that is
		w.todo.content = getEditor('bp-todo-body'); // normalize baseline so the change-guard is accurate
		paintNotes();
		var baseRev = w.todo.content_rev || ''; // the notes-body rev this pane's edits descend from (optimistic-concurrency guard)
		// the task's undo history: its notes and its title, kept by the app per task (leave it, come back, Ctrl+Z goes on)
		var tUndo = undoAttach(document.getElementById('bp-todo-body'), {
			key: 'todo:' + id, title: function () { return titleFolders ? null : titleIn.value; },
			setTitle: function (t) { if (titleFolders) return; titleIn.value = t; nameTxt.textContent = topText(t); },
			changed: function () { noteDirty(); paintNotes(); }, note: function (t) { sst.textContent = t; }, postId: function () { return id; },
			flush: flushTodo, adopt: adoptRestored, dirty: todoDirty
		});
		function todoDirty() { return document.body.contains(nameTxt) && (titleIn.value !== w.todo.title || getEditor('bp-todo-body') !== w.todo.content); }
		// The pending and in-flight saves done (History: before the list and before a restore): true when nothing is left unsaved.
		function flushTodo() {
			clearTimeout(saveTimer);
			return Promise.resolve(todoSaving).then(function () { return saveTodo(); }).then(function (ok) { return ok && todoDirty() ? saveTodo() : ok; }).then(function (ok) { return ok && !todoDirty(); });
		}
		// History > Restore: the server saved it; this pane adopts it as its new baseline (setEditor: the item's undo gets the step)
		function adoptRestored(r) {
			if (!document.body.contains(nameTxt)) return;
			clearTimeout(saveTimer);
			undoFlush(tUndo); // body and title change together: ONE step of the task's undo history
			document.getElementById('bp-todo-body').innerHTML = toHtml(r.content || '');
			w.todo.content = getEditor('bp-todo-body'); baseRev = r.content_rev || baseRev;
			if (r.title != null) { w.todo.title = r.title; titleIn.value = r.title; nameTxt.textContent = topText(r.title); }
			undoFlush(tUndo); hideSave(saveBtn); sst.textContent = ''; paintNotes();
			var t = state.todos.filter(function (x) { return x.id === id; })[0];
			if (t && r.title != null && t.title !== r.title) { t.title = r.title; renderTodos(); }
		}

		var todoSaving = null; // the save in flight (its promise), for flushTodo
		// -> a promise of true (saved, or nothing to save) / false (not saved: a conflict or an error, already reported)
		function saveTodo() {
			// Identity check, not getElementById — a later render of ANOTHER todo makes a
			// new #bp-todo-body, and a stale listener must not save ITS content to this id.
			if (!document.body.contains(nameTxt)) return Promise.resolve(true); // editor gone (navigated away — renderRight cleared the header slot)
			var payload = { title: titleIn.value, content: getEditor('bp-todo-body'), base: baseRev };
			if (payload.title === w.todo.title && payload.content === w.todo.content) { hideSave(saveBtn); return Promise.resolve(true); } // unchanged
			// Base-guarded save (bp/v1/todo/<id>/note): the server refuses a write whose
			// base no longer matches the current body — so a concurrent tab/device or the
			// chat AI's note-append can never be silently clobbered.
			var renamed = payload.title !== w.todo.title;
			var p = todoSaving = api('POST', BP + 'todo/' + id + '/note', payload).then(function (r) {
				w.todo.title = payload.title; w.todo.content = payload.content;
				// A rename redefines this todo's mention set — re-query the panel.
				if (renamed) linksPanel.refresh(id);
				if (r && r.content_rev) baseRev = r.content_rev; // advance to the just-written rev
				if (titleIn.value === payload.title && getEditor('bp-todo-body') === payload.content) {
					sst.textContent = ''; flashSave(saveBtn);
				} // else: typed during the save — 💾 stays, the pending debounce re-saves
				var t = state.todos.filter(function (x) { return x.id === id; })[0];
				if (t) { t.title = payload.title; renderTodos(); }
				// Keep the RECENT sidebar label live too (its server copy re-resolves
				// current titles, so other tabs/devices catch up via the poll).
				var rc = state.recents.filter(function (x) { return x.type === 'todo' && String(x.id) === String(id); })[0];
				if (rc && rc.title !== payload.title) { rc.title = payload.title; renderRecents(); }
				return true;
			}).catch(function (e) {
				sst.textContent = '';
				// 409 = optimistic-concurrency conflict (someone/the AI wrote since our base).
				// Recover in place, like the ToDo.txt pane's unmergeable-refusal path (minus
				// auto-merge): back up the user's text, adopt the latest, let one paste re-apply.
				// Only yank the editor once typing has STOPPED (editor still === what we tried to
				// save); else keep the stale base so the next debounced save conflicts + recovers.
				if (e && e.status === 409 && e.data && e.data.conflict) {
					if (getEditor('bp-todo-body') === payload.content) {
						copyText(htmlToText(payload.content));
						baseRev = e.data.content_rev || baseRev;
						setEditor('bp-todo-body', toHtml(e.data.content || ''));
						w.todo.content = getEditor('bp-todo-body'); // new baseline = adopted server body
						if (e.data.title != null) { w.todo.title = e.data.title; titleIn.value = e.data.title; nameTxt.textContent = topText(e.data.title); undoSync(tUndo); }
						hideSave(saveBtn);
						toast('These notes changed elsewhere and couldn’t be auto-merged — the pane now shows the latest version; your text is on the clipboard, paste to re-apply.', true);
					} else {
						toast('These notes changed elsewhere — the pane will catch up once you pause typing (your text is safe).', true);
					}
					return false;
				}
				toast(e.message, true);
				return false;
			}).then(function (ok) { if (todoSaving === p) todoSaving = null; return ok; });
			return p;
		}
		var tdb = document.getElementById('bp-todo-body'); if (tdb) { tdb.addEventListener('blur', saveTodo); } // autosave on focus change
		function noteDirty() { // unsaved typing → show 💾 + autosave 3s after typing stops
			unflashSave(saveBtn); saveBtn.style.display = ''; sst.textContent = '';
			clearTimeout(saveTimer); saveTimer = setTimeout(saveTodo, 3000);
		}
		if (tdb) tdb.addEventListener('input', noteDirty);
		// Tab/app switch: blur does NOT fire on Cmd+Tab / tab close — save on the way out.
		// saveTodo's editor-gone guard makes stale listeners from previous renders no-ops.
		document.addEventListener('visibilitychange', function () { if (document.hidden) saveTodo(); });

		// The chat's Claude can append to THIS todo's notes (todo_note_append MCP
		// tool → the WP post body). After each answer, pull the body back from the
		// server so an AI-added note appears live — but ONLY when the user has no
		// unsaved edits (never clobber live typing), and refresh the baseline so the
		// next autosave doesn't overwrite the AI's append (the body save is a plain
		// last-writer-wins content replace, unlike the base-guarded ToDo.txt pane).
		function refreshTodoBody() {
			if (getEditor('bp-todo-body') !== w.todo.content) return; // unsaved user edits — leave them alone (stale base; next save recovers)
			api('GET', BP + 'todo/' + id + '/well').then(function (w2) {
				if (!document.getElementById('bp-todo-body')) return; // navigated away
				if (!w2 || !w2.todo) return;
				if (getEditor('bp-todo-body') !== w.todo.content) return; // user started typing during the fetch
				var fresh = w2.todo.content || '', rev = w2.todo.content_rev || '';
				if (getEditor('bp-todo-body') === fresh) { w.todo.content = fresh; if (rev) baseRev = rev; return; } // already current — just refresh the rev
				setEditor('bp-todo-body', toHtml(fresh));
				w.todo.content = getEditor('bp-todo-body'); // new baseline so autosave won't clobber
				paintNotes();
				if (rev) baseRev = rev; // adopt the server's rev so the next save descends from it
			}).catch(function () {});
		}

		// Cross-tab sync (revSeen): the notes or the title changed in another tab or device. Adopt them when this pane has no unsaved
		// edits (a dirty pane is left alone; its save then meets the base guard above). The plain post read, not /well: no transcripts.
		set_todoSync(function () {
			if (getEditor('bp-todo-body') !== w.todo.content || titleIn.value !== w.todo.title) return;
			api('GET', BP + 'todo/' + id + '?context=edit').then(function (p) {
				if (!document.getElementById('bp-todo-body') || !here()) return; // navigated away
				if (getEditor('bp-todo-body') !== w.todo.content || titleIn.value !== w.todo.title) return; // typing began meanwhile
				var rev = p.content_rev || '', title = p.title ? (p.title.raw || '') : w.todo.title;
				if (rev && rev !== baseRev) {
					setEditor('bp-todo-body', toHtml((p.content && p.content.raw) || ''));
					w.todo.content = getEditor('bp-todo-body'); baseRev = rev; paintNotes();
				}
				if (title !== w.todo.title) { w.todo.title = title; titleIn.value = title; nameTxt.textContent = topText(title); undoSync(tUndo); } // changed elsewhere: the guard
			}).catch(function () {});
		});

		// The chat (Max) lives in the lower pane, and is OPTIONAL (docs/design/calendar.md 1c): a todo with no chat post opens as its notes at full
		// height with its own bottom bar (Chat, the calendar, Add to today, Schedule event, ⤢); Chat adds the half exactly as it is drawn for a
		// todo that has one. The post itself is made at the first turn (server chat store), never by pressing Chat. A pending quick-ask
		// (from the new-todo box) auto-fires as the first turn - consume it once so a later re-render of the same todo doesn't re-send it.
		var ask = state.view.ask; state.view.ask = null;
		var chatSig = function (c) { var t = (c && c.transcript) || [], l = t[t.length - 1]; return (c ? c.id : 0) + '|' + t.length + '|' + (l ? l.role + ':' + String(l.content || '').length : ''); };
		var chatKnown = '', chatMounted = false;
		var soloBar = null;
		function buildSoloBar() { // the todo's bar while it has no chat: the controls that make sense without one
			var bar = el('div', 'term-keys chat-keys td-solo-keys');
			bar.appendChild(buildCalButton('term-key', 'Calendar of this task', function () { showView('calendar', 0, { todo: w.todo.id }); }, 't' + w.todo.id));
			buildWhenButtons(w).forEach(function (b) { bar.appendChild(b); });
			bar.appendChild(maxBtn());
			bpOverflow(bar, 'term-key');
			return bar;
		}
		function mountChat(initialAsk) {
			split.classList.remove('no-chat');
			if (soloBar) { soloBar.remove(); soloBar = null; } // the chat's own bar carries the same controls from here on
			chatMounted = true;
			if (!proj) chatB.remove(); // the chat is there: nothing left to add (with a folder the button swaps the chat and the session)
			renderChat(chatPane, w, saveTodo, initialAsk, refreshTodoBody);
			chatKnown = chatSig(w.chats[0]);
		}
		// The Chat button. A task with a folder has the session in its lower half: Chat swaps the half for the chat, pressed again it
		// brings the session back (the terminal stays alive underneath).
		function onChatBtn() {
			if (chatB.hidden) return; // one conversation per task: the session has it
			if (!proj) { showChat(true); return; }
			if (!chatMounted) mountChat(null);
			var on = !split.classList.contains('show-chat');
			split.classList.toggle('show-chat', on); chatB.classList.toggle('on', on); chatB.setAttribute('aria-pressed', String(on));
			if (paneMax(split) === 'body') setPaneMax(split, '');
			if (isNarrow()) setTodoSplitMode(split, 'session'); else if (splitMode(split) === 'body') setTodoSplitMode(split, 'split');
			if (on) focusPane(split, 'down'); else window.dispatchEvent(new Event('resize'));
		}
		// Add the chat half to a chatless pane. pressed = the member pressed Chat: it must be visible (a collapsed or maximized-notes layout
		// opens to the split; a narrow screen selects the new AI tab) with the focus in the chat box; else (the poll found a chat made
		// elsewhere) the layout follows the stored mode as for any todo that has a chat, the focus and the typing stay where they are.
		function showChat(pressed) {
			if (!split.classList.contains('no-chat')) return;
			if (pressed && paneMax(split)) setPaneMax(split, '');
			mountChat(null);
			var m = localStorage.getItem(SPLIT_MODE_KEY) || 'split';
			if (pressed) m = isNarrow() ? 'session' : (m === 'body' ? 'split' : m);
			else if (isNarrow() && m === 'split') m = 'body';
			setTodoSplitMode(split, m);
			if (pressed) focusPane(split, 'down');
		}
		split._showChat = function () { showChat(true); }; // Ctrl+Down (switchPane) on a chatless todo
		var unsent = false; // a question typed here that never got an answer (renderChat's pendKey / qKey): that todo shows its chat so the question comes back (never lose a question)
		try { unsent = !!(localStorage.getItem('bp_chat_pending:' + w.todo.id) || localStorage.getItem('bp_chat_queue:' + w.todo.id) || localStorage.getItem('bp_chat_box:' + w.todo.id)); } catch (e) {}
		if (!ask && !unsent && !(w.chats && w.chats.length)) {
			if (!proj) { split.classList.add('no-chat'); soloBar = buildSoloBar(); split.appendChild(soloBar); }
		} else {
			mountChat(ask);
			// An ask is answered in the AI pane: show it (owner 2026-12-07: on a narrow screen the new todo opened on its notes and the answer was hidden).
			if (ask) { if (proj) onChatBtn(); else { if (isNarrow()) setTodoSplitMode(split, 'session'); else if (splitMode(split) === 'body') setTodoSplitMode(split, 'split'); focusPane(split, 'down'); } }
		}
		// Cross-tab sync (revSeen): this todo's chat moved on in another tab or device. Rebuild the chat pane from the server's
		// transcript, as reopening the todo does (a question still being answered elsewhere resumes and streams here too), keeping
		// what is typed in the box. Never while this tab has a turn in flight, and not for this tab's own turns: a send marks the
		// log (`bpOwn`), and the next sync then only adopts the server's state as known. A chatless pane that finds the todo has
		// gained a chat (a scheduled job asked in it) adds the half without touching the notes.
		set_chatSync(function () {
			if (!chatMounted) {
				api('GET', BP + 'todo/' + id + '/well').then(function (w2) {
					if (!w2 || !w2.chats || !w2.chats.length || !here() || chatMounted || !document.body.contains(split)) return;
					w.chats = w2.chats; if (proj) mountChat(null); else showChat(false);
				}).catch(function () {});
				return;
			}
			var busy = function () { var b = chatPane.querySelector('.chat-input button'); return !b || b.disabled; };
			if (busy()) return;
			api('GET', BP + 'todo/' + id + '/well').then(function (w2) {
				var logEl = chatPane.querySelector('.chatlog');
				if (!logEl || !w2 || !w2.chats || !here() || busy()) return;
				var sig = chatSig(w2.chats[0]);
				if (sig === chatKnown) return;
				chatKnown = sig;
				if (logEl.bpOwn) { logEl.bpOwn = 0; return; } // this tab's own turn: already on screen
				var ta = chatPane.querySelector('.chat-input textarea'), draft = ta ? ta.value : '', focused = ta && document.activeElement === ta;
				w.chats = w2.chats;
				chatPane.innerHTML = '';
				renderChat(chatPane, w, saveTodo, null, refreshTodoBody);
				ta = chatPane.querySelector('.chat-input textarea');
				if (ta && draft) ta.value = draft;
				if (ta && focused) ta.focus();
			}).catch(function () {});
		});

		applyTodoSplit(split); // restore persisted ratio / collapse
		if (proj) mountProject(box, proj, state.view.id, split, termBox); // the session half: its controls in the top bar, the session in the lower pane
	}).catch(function (e) { loaded(); box.innerHTML = ''; box.appendChild(el('div', 'bp-empty', 'Could not load task: ' + e.message)); });
}

// ---- todo actions ------------------------------------------------------
// Create a todo from the quick-ask box and immediately fire its first AI turn.
// "title. question" → title before the first dot, question after; no usable dot
// → the whole line is both the title and the question.
export function createTodo(input, when, parent) {
	input = (input || '').trim(); if (!input) return;
	var title = input, ask = input;
	var dot = input.indexOf('.');
	if (dot > 0) {
		var before = input.slice(0, dot).trim(), after = input.slice(dot + 1).trim();
		if (before && after) { title = before; ask = after; }
	}
	createTodoWith(title, ask, when, parent);
}
// A todo with this title; `ask` (optional) is fired as its first AI message.
// when (optional): 'YYYY-MM-DD' = the todo becomes a task on that day before it opens; { date, start, end } = an event with those times
// (a refused day or time is told, the todo stays).
// parent (optional): the id of the task it goes under.
function createTodoWith(title, ask, when, parent) {
	var order = state.todos.length ? Math.max.apply(null, state.todos.map(function (t) { return t.menu_order; })) + 10 : 10;
	return api('POST', BP + 'todo', { title: title, status: 'publish', menu_order: order }).then(function (p) {
		if (!parent) return p;
		return api('POST', BP + 'todo/' + p.id + '/move', { parent: parent }).then(function () { return p; }, function (e) { toast(e.message, true); return p; });
	}).then(function (p) {
		if (!when) return p;
		var ev = typeof when === 'object';
		return api('POST', BP + 'todo/' + p.id + (ev ? '/event' : '/task'), ev ? { date: when.date, start: when.start, end: when.end || '', end_date: '' } : { date: when }).then(function () { refreshCals(true); return p; }, function (e) { toast(e.message, true); return p; });
	}).then(function (p) {
		loadTodos().then(function () { renderTodos(); showView('todo', p.id, ask ? { ask: ask } : undefined); });
	}).catch(function (e) { toast(e.message, true); });
}
// The New Task dialog (owner 2026-11-21; tasks AND events since 2026-12-18, see "When" below): 🎤 Ask (speak it: the todo is created and asked at once), or a title and a
// question typed by hand; Create / Cancel. A question alone gets a keyword title; a title alone IS the question (owner 2026-11-29: every new todo answers at once).
// ask (optional): spoken text to start the question box with (the top-bar 🎤 in a review); added to an open dialog's box.
// opts (optional): { defaultName, parent (a task id), parentTitle, clone, cloneUrl, folder }. ONE dialog makes every task (owner 2026-12-23: the
// separate New Project dialog and the + caret menu are gone). "Under" = the parent task, chosen by title (the top level at the start).
// "Clone from a repository" ticked = the task starts with a folder cloned from a URL (any git server; a GitHub picker when connected, Test
// access, the workspace's ssh key): date and question are not asked then, an empty title takes the repository's name. folder = Manage
// projects' "+ project": the task gets its folder at once. Both of those go through POST projects/create and land on the project page.
export function showNewTodo(ask, opts) {
	opts = opts || {};
	var openQ = document.querySelector('.bp-newtodo-m .bp-newtodo-q');
	if (openQ) { if (ask) { var was = openQ.value.trim(); openQ.value = was ? was + ' ' + ask : ask; openQ.focus(); } return; }
	var ov = el('div', 'bp-modal-ov'), modal = el('div', 'bp-modal bp-ask bp-newproj bp-newtodo-m');
	var head = el('div', 'bp-modal-head'); var headT = el('span', 'bp-modal-title', 'New task'); head.appendChild(headT);
	var x = el('button', 'bp-modal-x', '✕'); x.type = 'button'; head.appendChild(x); modal.appendChild(head);
	function close() { document.removeEventListener('keydown', onKey, true); ov.remove(); }
	var folder = !!opts.folder, parent = opts.parent || 0, parentTitle = opts.parent ? (opts.parentTitle || '') : '', titleTouched = !!opts.defaultName;
	var plainOnly = []; // the parts of a plain task (speak it, When, Question): hidden while the task starts with a folder
	if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
		var mic = el('button', 'bp-ask bp-newtodo-mic', '🎤 Ask'); mic.type = 'button'; mic.title = 'Speak your question (it sends itself on a pause)';
		var vf = el('form'), vi = el('input'); vf.hidden = true; vf.appendChild(vi);
		vf.addEventListener('submit', function (e) { e.preventDefault(); var v = vi.value.trim(); if (v) { close(); createTodo(v, when(), parent); } });
		wireMic(mic, vi, vf, function (t) { var k = keywordTitle(t); return k ? k + '. ' + t : t; },
			function (t) { var cur = q.value.trim(); q.value = cur ? cur + ' ' + t : t; q.focus(); }); // a review: into the question box below
		var orT = el('div', 'bp-newtodo-or', 'or type it');
		modal.appendChild(mic); modal.appendChild(vf); modal.appendChild(orT); plainOnly.push(mic, orT);
	}
	function field(label, input) { var l = el('label', 'bp-np-field'); l.appendChild(el('span', 'bp-np-lab', label)); l.appendChild(input); return l; }
	function plain(inp) { inp.setAttribute('autocapitalize', 'off'); inp.setAttribute('autocorrect', 'off'); inp.spellcheck = false; return inp; }
	var title = el('input', 'bp-ask-input'); title.type = 'text'; title.maxLength = 300; title.placeholder = 'Title'; title.setAttribute('autocomplete', 'off'); title.value = opts.defaultName || '';
	title.addEventListener('input', function () { titleTouched = true; });
	var q = el('textarea', 'bp-ask-input bp-newtodo-q'); q.rows = 4; q.placeholder = 'Question for the AI (leave empty to ask the title)';
	// Under: a parent TASK chosen by its title with the page's own picker ("Move to…"), never a folder path.
	var where = el('button', 'bp-ask-btn bp-np-where'); where.type = 'button'; where.setAttribute('aria-label', 'Under');
	function paintWhere() { where.textContent = parent ? (parentTitle || 'A task') : 'Top level'; }
	where.addEventListener('click', function () {
		atPickParent('Put the task under…').then(function (p) { if (p === null) return; parent = p; parentTitle = p ? (atPickParent.lastTitle || '') : ''; paintWhere(); });
	});
	paintWhere();
	// When (owner 2026-12-18): ONE row of three decides what is made, there is no type to choose. "No date" (the start) = a task; "Today" = a
	// task on today; "Set date/time" opens the day picker (calPickDay: a day or Cancel, nothing else), then shows start and end: a start time
	// makes it an event, none a task on that day. The third button then reads the picked day and opens the picker again.
	var mode = 'none', picked = '';
	var noneB = el('button', 'bp-ask-btn bp-newtodo-none', 'No date'), todayB = el('button', 'bp-ask-btn bp-newtodo-today', 'Today'), setB = el('button', 'bp-ask-btn bp-newtodo-set', 'Set date/time');
	noneB.type = todayB.type = setB.type = 'button';
	var whenRow = el('div', 'bp-newtodo-when'); whenRow.setAttribute('role', 'group'); whenRow.setAttribute('aria-label', 'When');
	whenRow.appendChild(noneB); whenRow.appendChild(todayB); whenRow.appendChild(setB);
	var whenBox = el('div', 'bp-np-field'); whenBox.appendChild(el('span', 'bp-np-lab', 'When')); whenBox.appendChild(whenRow);
	var ok = el('button', 'bp-ask-btn bp-ask-ok', 'Create task'), pStart = '', pEnd = '';
	function dayVal() { return mode === 'today' ? state.today.date : mode === 'set' ? picked : ''; }
	function isEvent() { return mode === 'set' && !!pStart; }
	function when() { var d = dayVal(); return !d ? '' : isEvent() ? { date: d, start: pStart, end: pEnd } : d; }
	function paintWhen() {
		if (mode !== 'set') { pStart = pEnd = ''; picked = ''; }
		[[noneB, 'none'], [todayB, 'today'], [setB, 'set']].forEach(function (c) { var is = mode === c[1]; c[0].classList.toggle('on', is); c[0].setAttribute('aria-pressed', is ? 'true' : 'false'); });
		setB.textContent = mode === 'set' ? calDayLabel(picked) + (pStart ? ' · ' + pStart + (pEnd ? '–' + pEnd : '') : '') : 'Set date/time'; setB.title = mode === 'set' ? 'Change the day or time' : 'Choose a day, and a time if you like';
	}
	noneB.addEventListener('click', function () { mode = 'none'; paintWhen(); }); todayB.addEventListener('click', function () { mode = 'today'; paintWhen(); });
	setB.addEventListener('click', function () {
		calPickDay(picked, pStart, pEnd).then(function (r) { if (!r) { setB.focus(); return; } mode = 'set'; picked = r.date; pStart = r.start; pEnd = r.end; paintWhen(); setB.focus(); }); // Cancel: the row stays as it was
	});
	var qField = field('Question', q);
	modal.appendChild(field('Title', title)); modal.appendChild(field('Under', where)); modal.appendChild(whenBox); modal.appendChild(qField);
	plainOnly.push(whenBox, qField);

	// Clone from a repository: the checkbox and what it opens.
	var cl = el('label', 'bp-ask-check'), chk = el('input'); chk.type = 'checkbox'; chk.checked = !!(opts.clone || opts.cloneUrl);
	cl.appendChild(chk); cl.appendChild(el('span', 'bp-ask-check-text', 'Clone from a repository')); modal.appendChild(cl);
	var helper = el('div', 'bp-np-helper'), gh = { repos: [], on: false };
	var urlIn = plain(el('input', 'bp-ask-input')); urlIn.type = 'text'; urlIn.value = opts.cloneUrl || ''; urlIn.placeholder = 'git@github.com:you/repo.git';
	helper.appendChild(field('Clone URL', urlIn));
	helper.appendChild(el('div', 'bp-np-note', 'The ssh or https clone URL, from GitHub, GitLab or any git server.'));
	var ghHold = el('div', 'bp-np-gh'); helper.appendChild(ghHold);
	var testRow = el('div', 'bp-np-test'), testBtn = el('button', 'bp-ask-btn', 'Test access'), testOut = el('span', 'bp-np-testout');
	testBtn.type = 'button'; testRow.appendChild(testBtn); testRow.appendChild(testOut); helper.appendChild(testRow);
	var keyBox = el('div', 'bp-np-key'); keyBox.hidden = true; helper.appendChild(keyBox);
	modal.appendChild(helper);
	function repoFromUrl(u) { var m = String(u || '').trim().replace(/\/+$/, '').replace(/\.git$/i, '').split(/[\/:]/).pop() || ''; return humanOfLeaf(m.replace(/[^A-Za-z0-9._-]+/g, '-')); }
	var keyLoaded = false;
	function paintKey() {
		var u = urlIn.value.trim();
		keyBox.hidden = !(chk.checked && u && !/^https?:/i.test(u));
		if (keyBox.hidden || keyLoaded) return;
		keyLoaded = true; keyBox.textContent = 'Checking for an access key…';
		api('GET', BP + 'projects/access-key').then(function (r) { fillAccessKey(r.key || '', keyBox); }).catch(function (e) { keyLoaded = false; keyBox.textContent = 'Could not read the access key: ' + e.message; });
	}
	function onUrl() {
		testOut.textContent = ''; testOut.className = 'bp-np-testout';
		if (!titleTouched) title.value = repoFromUrl(urlIn.value);
		paintKey();
	}
	urlIn.addEventListener('input', onUrl);
	testBtn.addEventListener('click', function () {
		var u = urlIn.value.trim(); if (!u) { urlIn.focus(); return; }
		testBtn.disabled = true; testOut.className = 'bp-np-testout'; testOut.textContent = 'testing…';
		api('POST', BP + 'projects/repo-check', { url: u }).then(function (r) {
			testOut.className = 'bp-np-testout ' + (r.reachable ? 'ok' : 'bad');
			testOut.textContent = r.reachable ? '✓ reachable' : (r.error || 'not reachable');
		}).catch(function (e) { testOut.className = 'bp-np-testout bad'; testOut.textContent = e.message; }).then(function () { testBtn.disabled = false; });
	});
	var ghAsked = false;
	function paintGh() {
		ghHold.innerHTML = '';
		if (gh.on && gh.repos.length) {
			var sel = el('select'); sel.appendChild(el('option', null, 'Pick from my GitHub repositories…')).value = '';
			gh.repos.forEach(function (r, i) { var o = el('option', null, r.full_path + (r.archived ? ' (archived)' : '')); o.value = String(i); sel.appendChild(o); });
			sel.addEventListener('change', function () { var r = gh.repos[Number(sel.value)]; if (!r) return; urlIn.value = r.clone_url; onUrl(); });
			ghHold.appendChild(sel);
		} else if (!gh.on) ghHold.appendChild(el('div', 'bp-np-note', 'Paste the address above. A project\u2019s settings can connect GitHub to pick from your repositories.'));
	}
	// What the checkbox changes: the plain-task parts hide, the clone box shows, the button says what it does. The GitHub list is asked
	// for at the first tick only.
	function paintKind() {
		var cloning = chk.checked, plainTask = !cloning && !folder;
		plainOnly.forEach(function (n) { n.hidden = !plainTask; });
		helper.hidden = !cloning; ok.textContent = cloning ? 'Clone' : 'Create task';
		paintKey();
		if (cloning && !ghAsked) {
			ghAsked = true; paintGh();
			api('GET', BP + 'projects/tree').then(function (t) { gh.repos = t.github_repos || []; gh.on = t.github !== false; paintGh(); }).catch(function () {});
		}
	}
	chk.addEventListener('change', function () { paintKind(); if (chk.checked) urlIn.focus(); });

	var acts = el('div', 'bp-ask-acts');
	var cancel = el('button', 'bp-ask-btn', 'Cancel');
	cancel.type = ok.type = 'button'; acts.appendChild(cancel); acts.appendChild(ok); modal.appendChild(acts); paintWhen(); paintKind();
	// A task that starts with a folder (a clone, or Manage projects' "+ project"): made by projects/create, then its project page opens.
	// A task that is still being cloned has no folder to start a session in yet: its Files panel (opened here) shows "Cloning…".
	function createFolder(nm, url) {
		var req = { name: nm, parent: parent || 0, description: '' }; if (url) req.clone_url = url;
		ok.disabled = true; toast(url ? 'cloning…' : 'creating…');
		api('POST', BP + 'projects/create', req).then(function (r) {
			return loadProjects().then(function () {
				close(); toast(r.adopted ? 'added ' + (r.title || r.full_path) + ' (it was already under git)' : 'created ' + (r.title || r.full_path));
				renderRecents(); set_autoStart(r.cloning ? '' : r.full_path);
				if (r.cloning) { try { localStorage.setItem('bp_files_open:' + r.full_path, '1'); } catch (e) {} }
				var np = state.projects.filter(function (p) { return (p.full_path || p.path) === r.full_path; })[0];
				if (np) showView('project', np.id); else pmLoad();
			});
		}).catch(function (e) { ok.disabled = false; toast(e.message, true); });
	}
	function create() {
		var t = title.value.trim(), ask = q.value.trim(), cloning = chk.checked, url = cloning ? urlIn.value.trim() : '';
		if (cloning && !url) { toast('Paste the clone URL first', true); urlIn.focus(); return; }
		if (cloning || folder) {
			t = t || (url ? repoFromUrl(url) : '');
			if (!t) { toast('Give the task a title', true); title.focus(); return; }
			createFolder(t, url); return;
		}
		if (!t && !ask) { toast('Give the task a title or a question', true); title.focus(); return; }
		if (!t) t = keywordTitle(ask) || ask.slice(0, 80);
		else if (!ask && !isEvent()) ask = t; // an event with no question just opens: nothing is asked for "Dentist 15:00"
		close(); createTodoWith(t, ask, when(), parent);
	}
	function onKey(e) {
		var all = document.querySelectorAll('.bp-modal-ov'); if (all[all.length - 1] !== ov) return; // the day picker (or the parent picker) is on top: its own keys
		if (e.key === 'Escape') { e.preventDefault(); close(); }
		else if (e.key === 'Enter' && (e.target === title || e.target === urlIn || (e.target === q && (e.metaKey || e.ctrlKey)))) { e.preventDefault(); create(); }
	}
	x.addEventListener('click', close); cancel.addEventListener('click', close); ok.addEventListener('click', create);
	ov.addEventListener('mousedown', function (e) { if (e.target === ov) close(); });
	document.addEventListener('keydown', onKey, true);
	ov.appendChild(modal); document.body.appendChild(ov);
	if (ask) { q.value = ask; q.focus(); } else if (chk.checked && !urlIn.value) urlIn.focus(); else title.focus();
}
