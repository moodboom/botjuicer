import { BP, api, el, state, toast } from './core.js';
import { bpConfirm } from './ui.js';
import { loadProjects, loadTodos, refreshShownNames } from './data.js';
import { MOVE_CANCELLED, renderTodos, withMoveWord } from './tasks.js';
import { showView } from './nav.js';
import { wlFilter, wlQueryBefore } from './links-pure.js';
// ---- wikilinks ([[…]] bi-directional links) + backlinks + graph ---------
// Logseq-style page links (owner-approved 2026-09-10). Links are machine-
// inserted anchors: data-bp-link="<post id>" + data-bp-type="todo|journal"
// (id-anchored → rename-safe), data-bp-proj="<GitLab numeric id>" for projects,
// data-bp-new="<title>" for phantom (not-yet-created) targets. The server
// rebuilds the link index on every save (see includes/links.php); the client
// stays dumb. d3 v7 is the ONE approved third-party dep — vendored, served
// cookie-gated + cache-immutable via ?bp_asset=d3, lazy-loaded ONLY when the
// graph view opens (never inlined into the page payload).

// The dependency-free helpers (wlQueryBefore, wlFilter) are in links-pure.js, which node tests import.

var wlTargets = null, wlTargetsAt = 0;
function wlLoadTargets() {
	if (wlTargets && Date.now() - wlTargetsAt < 60000) return Promise.resolve(wlTargets);
	return api('GET', BP + 'links/targets').then(function (d) {
		// a project without a title from the server: the page's own name for it
		((d && d.projects) || []).forEach(function (p) { if (!p.title) { var q = (state.projects || []).filter(function (x) { return String(x.id) === String(p.id); })[0]; if (q && q.name) p.title = q.name; } });
		wlTargets = d; wlTargetsAt = Date.now(); return d; });
}

// One shared floating palette; belongs to whichever RTE body last opened it.
var wlPal = null, wlPalRows = [], wlPalSel = 0, wlPalBody = null, wlPalQ = '';
function wlClose() { if (wlPal && wlPal.parentNode) wlPal.parentNode.removeChild(wlPal); wlPal = null; wlPalBody = null; wlPalRows = []; }
function wlCaretRect() {
	var s = window.getSelection && window.getSelection();
	if (!s || !s.rangeCount) return null;
	var r = s.getRangeAt(0).cloneRange(); r.collapse(true);
	var rects = r.getClientRects();
	if (rects && rects.length) return rects[0];
	var n = r.startContainer;
	return (n.nodeType === 1 ? n : n.parentNode).getBoundingClientRect();
}
function wlIcon(kind, dim) {
	if (kind === 'journal') return '📅';
	if (kind === 'project') return '⚙';
	if (kind === 'new') return '＋';
	return dim ? '✔' : '•';
}
function wlPaint() {
	if (!wlPal) return;
	wlPal.innerHTML = '';
	wlPalRows.forEach(function (r, i) {
		var d = el('div', 'bp-wl-row' + (i === wlPalSel ? ' sel' : '') + (r.dim ? ' dim' : ''));
		d.appendChild(el('span', 'wl-ic', wlIcon(r.kind, r.dim)));
		d.appendChild(el('span', null, r.kind === 'new' ? 'create task “' + r.label + '”' : r.label));
		// mousedown (not click) + preventDefault: keeps the editor's focus/caret
		// so the insertion range is still live.
		d.addEventListener('mousedown', function (e) { e.preventDefault(); wlInsert(wlPalBody, r); });
		d.addEventListener('mousemove', function () { if (wlPalSel !== i) { wlPalSel = i; wlPaint(); } });
		wlPal.appendChild(d);
	});
}
function wlOpen(body, q) {
	wlPalBody = body; wlPalQ = q;
	wlLoadTargets().then(function (t) {
		if (wlPalBody !== body || wlPalQ !== q) return; // superseded by more typing
		wlPalRows = wlFilter(t, q, 0, {
			recents: state.recents,
			todoOrder: state.todos.map(function (t2) { return t2.id; }),
		});
		if (q.trim()) wlPalRows = wlPalRows.concat([{ kind: 'new', label: q.trim() }]);
		if (!wlPalRows.length) { wlClose(); return; }
		if (!wlPal) { wlPal = el('div', 'bp-wl-pal'); document.body.appendChild(wlPal); }
		wlPalBody = body;
		if (wlPalSel >= wlPalRows.length) wlPalSel = 0;
		wlPaint();
		var rect = wlCaretRect();
		if (rect) {
			var x = Math.min(rect.left, window.innerWidth - wlPal.offsetWidth - 8);
			var y = rect.bottom + 4;
			if (y + wlPal.offsetHeight > window.innerHeight - 8) y = Math.max(8, rect.top - wlPal.offsetHeight - 4);
			wlPal.style.left = Math.max(8, x) + 'px'; wlPal.style.top = y + 'px';
		}
	}).catch(function () { wlClose(); });
}
function wlInsert(body, row) {
	if (!body || !row) { wlClose(); return; }
	var s = window.getSelection && window.getSelection();
	if (!s || !s.rangeCount) { wlClose(); return; }
	var r = s.getRangeAt(0);
	var n = r.startContainer, off = r.startOffset;
	if (n.nodeType !== 3 || !body.contains(n)) { wlClose(); return; }
	var q = wlQueryBefore(n.textContent.slice(0, off));
	if (q === null) { wlClose(); return; }
	var del = document.createRange();
	del.setStart(n, off - q.length - 2); del.setEnd(n, off);
	del.deleteContents();
	var a = document.createElement('a');
	a.className = 'bp-wikilink';
	if (row.kind === 'new') {
		a.className += ' bp-phantom';
		a.setAttribute('data-bp-new', row.label);
		a.textContent = row.label;
	} else if (row.kind === 'project') {
		a.setAttribute('data-bp-proj', String(row.id)); // GitLab numeric id — survives rename/move
		a.textContent = row.label; // the title (owner 2026-12-22), never the path
	} else {
		a.setAttribute('data-bp-link', String(row.id));
		a.setAttribute('data-bp-type', row.kind);
		a.textContent = row.label;
	}
	var space = document.createTextNode(' ');
	del.insertNode(space); del.insertNode(a);
	var after = document.createRange(); after.setStart(space, 1); after.collapse(true);
	s.removeAllRanges(); s.addRange(after);
	wlClose();
	// Programmatic DOM edits don't fire 'input' — dispatch it so the pane's
	// dirty-tracking/autosave sees the change.
	body.dispatchEvent(new Event('input', { bubbles: true }));
}
// Follow a clicked wikilink. Blur the editor FIRST — its blur handler runs the
// pane's save synchronously-enough that navigating can't drop typed text.
// Legacy "log and done" journal lines (before 2026-10-22) link the todo and
// its chats to wp-admin edit screens, which never show the chat transcript.
// Route them in-app instead: a todo id opens its todo view; a chat id opens
// its PARENT todo's view (where the transcript renders). Returns true when it
// took the click; anything it can't resolve falls back to opening the href.
export function adminPostLink(href) {
	var m = /\/wp-admin\/post\.php\?post=(\d+)&(?:amp;)?action=edit/.exec(href); if (!m) return false;
	var id = parseInt(m[1], 10);
	var f = document.activeElement; if (f && f !== document.body && f.blur) f.blur();
	api('GET', BP + 'todo/' + id + '?context=edit').then(function () { showView('todo', id); }, function () {
		return api('GET', BP + 'chat/' + id + '?context=edit').then(function (c) {
			if (c && c.parent) showView('todo', c.parent); else window.open(href, '_blank', 'noopener');
		});
	}).catch(function () { window.open(href, '_blank', 'noopener'); });
	return true;
}
export function wlFollow(a) {
	var f = document.activeElement;
	if (f && f !== document.body && f.blur) f.blur();
	if (a.getAttribute('data-bp-new') != null) {
		var title = a.getAttribute('data-bp-new') || a.textContent;
		var body = a.closest && a.closest('.bp-rte-body');
		bpConfirm('Create task “' + title + '”?').then(function (yes) {
			if (!yes) return;
			api('POST', BP + 'todo', { title: title, status: 'publish' }).then(function (p) {
				a.removeAttribute('data-bp-new'); a.classList.remove('bp-phantom');
				a.setAttribute('data-bp-link', String(p.id)); a.setAttribute('data-bp-type', 'todo');
				wlTargets = null; // autocomplete cache now stale
				loadTodos().then(renderTodos);
				if (body) body.dispatchEvent(new Event('input', { bubbles: true })); // persist the resolved link
				toast('Task created — link resolved.');
			}).catch(function (e) { toast(e.message, true); });
		});
		return;
	}
	var proj = a.getAttribute('data-bp-proj');
	if (proj != null) {
		// Keyed by GitLab id; path match is a fallback for any unmigrated anchor.
		var p = state.projects.filter(function (x) { return String(x.id) === proj || x.path === proj; })[0];
		if (p) showView('project', p.id); else toast('Project “' + proj + '” not in the current project list.', true);
		return;
	}
	var id = parseInt(a.getAttribute('data-bp-link'), 10);
	var type = a.getAttribute('data-bp-type');
	if (id && (type === 'todo' || type === 'journal')) showView(type, id);
}
// RTE wiring, called by buildRTE: palette open/close on typing, keyboard nav.
export function wlWireRte(body) {
	body.addEventListener('input', function () {
		var s = window.getSelection && window.getSelection();
		if (!s || !s.rangeCount || !s.isCollapsed) { wlClose(); return; }
		var n = s.anchorNode;
		if (!n || n.nodeType !== 3 || !body.contains(n)) { wlClose(); return; }
		var q = wlQueryBefore(n.textContent.slice(0, s.anchorOffset));
		if (q === null) { if (wlPalBody === body) wlClose(); return; }
		wlPalSel = 0;
		wlOpen(body, q);
	});
	body.addEventListener('keydown', function (e) {
		if (!wlPal || wlPalBody !== body || !wlPalRows.length) return;
		if (e.key === 'ArrowDown') { e.preventDefault(); wlPalSel = (wlPalSel + 1) % wlPalRows.length; wlPaint(); }
		else if (e.key === 'ArrowUp') { e.preventDefault(); wlPalSel = (wlPalSel + wlPalRows.length - 1) % wlPalRows.length; wlPaint(); }
		else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); wlInsert(body, wlPalRows[wlPalSel]); }
		else if (e.key === 'Escape') { e.preventDefault(); wlClose(); }
	});
	body.addEventListener('blur', function () { setTimeout(function () { if (wlPalBody === body) wlClose(); }, 150); });
}

// ---- links line: the parent row + the "⇠ 3 linked · 5 mentions" control (owner 2026-12-22) ----
// id = post id, or (with isProj) a GitHub project id. For todos the response also carries `hierarchy`
// {parent, children, descendants}: the line shows the parent row (⬆ parent, change, ✕) — always on todos,
// so a parent can be set when nothing links here yet. The backlinks + unlinked mentions are NOT in the
// pane any more (thousands of steps flooded it): one quiet control on the same line, shown only when there
// is something, opens them in a popover anchored to it, or a full-width sheet when that does not fit
// (measured, responsive-fit). Closed by default every time; Esc closes and gives the focus back. The line
// asks the cheap call (links/<id>?lists=0: counts + hierarchy); the lists come when it opens.
export function buildLinksPanel(id, isProj) {
	var wrap = el('div', 'bp-links'); wrap.style.display = 'none';
	var hier = el('div', 'bp-links-hier'); hier.style.display = 'none';
	var ctl = el('button', 'bp-links-ctl'); ctl.type = 'button'; ctl.hidden = true;
	ctl.setAttribute('aria-haspopup', 'dialog'); ctl.setAttribute('aria-expanded', 'false');
	ctl.title = 'What links here, and where its title is mentioned';
	var counts = { linked: 0, mentions: 0 }, hasHier = false;
	function blurFlush() { var f = document.activeElement; if (f && f !== document.body && f !== ctl && f.blur) f.blur(); } // flush any unsaved edit first
	wrap.appendChild(hier); wrap.appendChild(ctl);
	function paintCtl() {
		var parts = [];
		if (counts.linked) parts.push(counts.linked + ' linked');
		if (counts.mentions) parts.push(counts.mentions + (counts.mentions === 1 ? ' mention' : ' mentions'));
		ctl.textContent = '⇠ ' + parts.join(' · ');
		ctl.hidden = !parts.length;
		if (!parts.length) closePop();
		var prow = hier.querySelector('.bp-links-parent'); // on the parent's line when there is one, else a line of its own
		if (prow && ctl.parentNode !== prow) prow.appendChild(ctl);
		else if (!prow && ctl.parentNode !== wrap) wrap.appendChild(ctl);
		wrap.style.display = (hasHier || parts.length) ? '' : 'none';
	}
	function row(x, cls) {
		var d = el('div', 'bp-links-row' + (cls ? ' ' + cls : '')); d.tabIndex = 0; d.setAttribute('role', 'link');
		d.appendChild(el('span', 't', (x.type === 'journal' ? '📅 ' : '• ') + (x.title || '(untitled)')));
		if (x.snippet) d.appendChild(el('span', 'snip', x.snippet));
		function go() { closePop(); blurFlush(); showView(x.type === 'journal' ? 'journal' : 'todo', x.id); }
		d.addEventListener('click', go);
		d.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); go(); } });
		return d;
	}
	// The popover (or sheet): built on open, on <body>, position: fixed; removed on close.
	var pop = null, popSeq = 0;
	function onDocDown(e) { if (pop && !pop.contains(e.target) && e.target !== ctl && !ctl.contains(e.target)) closePop(); }
	function onKey(e) { if (pop && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePop(); ctl.focus(); } }
	function closePop() {
		if (!pop) return;
		if (pop.parentNode) pop.parentNode.removeChild(pop);
		pop = null; popSeq++;
		ctl.setAttribute('aria-expanded', 'false'); ctl.classList.remove('on');
		document.removeEventListener('mousedown', onDocDown, true); document.removeEventListener('keydown', onKey, true);
		window.removeEventListener('resize', placePop); window.removeEventListener('scroll', placePop, true);
	}
	// Widest layout first: the popover under (or over) the control, when its natural width and a useful height fit the window;
	// else the full-width sheet at the bottom. Measured on the popover itself before it is shown (visibility hidden).
	function placePop() {
		if (!pop) return;
		if (!document.body.contains(ctl) || ctl.hidden) { closePop(); return; }
		pop.style.visibility = 'hidden'; pop.style.left = '0px'; pop.style.top = '0px'; pop.style.maxHeight = '';
		pop.setAttribute('data-fit', 'pop');
		var r = ctl.getBoundingClientRect(), vw = document.documentElement.clientWidth, vh = window.innerHeight;
		var w = pop.offsetWidth, h = pop.offsetHeight;
		var below = vh - r.bottom - 12, above = r.top - 12, need = Math.min(h, 200);
		if (w + 16 > vw || Math.max(below, above) < need) {
			pop.setAttribute('data-fit', 'sheet'); pop.style.left = ''; pop.style.top = ''; pop.style.visibility = '';
			return;
		}
		var up = h > below && above > below;
		pop.style.left = Math.max(8, Math.min(r.left, vw - w - 8)) + 'px';
		pop.style.maxHeight = Math.floor(up ? above : below) + 'px';
		pop.style.top = (up ? Math.max(8, r.top - Math.min(h, above) - 4) : r.bottom + 4) + 'px';
		pop.style.visibility = '';
	}
	function openPop() {
		if (pop) return;
		pop = el('div', 'bp-links-pop'); pop.setAttribute('role', 'dialog'); pop.setAttribute('aria-label', 'Links'); pop.tabIndex = -1;
		pop.appendChild(el('div', 'bp-links-sub', 'loading…'));
		document.body.appendChild(pop);
		ctl.setAttribute('aria-expanded', 'true'); ctl.classList.add('on');
		document.addEventListener('mousedown', onDocDown, true); document.addEventListener('keydown', onKey, true);
		window.addEventListener('resize', placePop); window.addEventListener('scroll', placePop, true);
		placePop();
		var seq = ++popSeq, mine = pop;
		api('GET', isProj ? BP + 'links/proj?id=' + encodeURIComponent(id) : BP + 'links/' + id).then(function (d) {
			if (seq !== popSeq || pop !== mine) return;
			pop.innerHTML = '';
			var bl = (d && d.backlinks) || [], mn = (d && d.mentions) || [];
			if (bl.length) { pop.appendChild(el('div', 'bp-links-sub', 'linked from')); bl.forEach(function (x) { pop.appendChild(row(x)); }); }
			if (mn.length) {
				pop.appendChild(el('div', 'bp-links-sub', 'mentioned in (unlinked)'));
				mn.forEach(function (x) { pop.appendChild(row(x, 'mention')); });
				if (d.mentions_more) pop.appendChild(el('div', 'bp-links-more', d.mentions_more + ' more, not listed'));
			}
			if (!bl.length && !mn.length) pop.appendChild(el('div', 'bp-links-sub', 'nothing links here'));
			placePop();
			pop.focus({ preventScroll: true });
		}).catch(function (e) { if (pop === mine) { pop.innerHTML = ''; pop.appendChild(el('div', 'bp-links-sub', 'Could not load: ' + e.message)); } });
	}
	ctl.addEventListener('click', function () { if (pop) closePop(); else openPop(); });
	function setParent(pid) { // the move route: a new parent that moves folders asks first (withMoveWord), as a move in All tasks does
		withMoveWord(function (mf) { return api('POST', BP + 'todo/' + id + '/move', Object.assign({ parent: pid || null }, mf ? { move_files: true, folders: mf } : {})); }).then(function (res) {
			if (res === MOVE_CANCELLED) return;
			if (res.moved && res.moved.length) loadProjects(); else refreshShownNames();
			toast(pid ? 'Parent set.' : 'Parent removed.');
			wrap.refresh(id);
		}).catch(function (e) { toast(e.message, true); });
	}
	function openPicker(h) {
		if (hier.querySelector('.bp-links-pick')) return;
		var pick = el('div', 'bp-links-pick');
		var inp = el('input'); inp.type = 'text'; inp.placeholder = 'parent task…';
		var menu = el('div', 'bp-links-pick-menu');
		// The menu lives on <body>, position:fixed (like the wikilink palette): the
		// links panel sits at the BOTTOM of the scrolling todo pane, so an absolute
		// menu hanging below the input was clipped by the pane — "no room under the
		// selector". Fixed + measured from the input, flipped upward when the room
		// below is short.
		pick.appendChild(inp); document.body.appendChild(menu);
		hier.appendChild(pick);
		function place() {
			if (!menu.parentNode || menu.style.display === 'none') return;
			var r = inp.getBoundingClientRect(), h = menu.offsetHeight;
			var below = window.innerHeight - r.bottom - 8, above = r.top - 8;
			var up = h > below && above > below;
			menu.style.left = r.left + 'px'; menu.style.width = r.width + 'px';
			menu.style.top = (up ? Math.max(8, r.top - h - 2) : r.bottom + 2) + 'px';
		}
		// Exclude self + the whole subtree (server guard's client mirror).
		// Archived todos show dimmed; no filtering on archive status.
		var excl = {}; excl[String(id)] = 1;
		((h && h.descendants) || []).forEach(function (x) { excl[String(x)] = 1; });
		var rowsD = [], sel = 0;
		function paint() {
			menu.innerHTML = '';
			rowsD.forEach(function (r, i) {
				var d = el('div', 'bp-links-pick-row' + (i === sel ? ' sel' : '') + ((r.done || r.archived) ? ' dim' : ''), (r.title || '(untitled)') + (r.archived ? ' (archived)' : ''));
				// mousedown (not click) — beats the input's blur-close.
				d.addEventListener('mousedown', function (ev) { ev.preventDefault(); close(); setParent(r.id); });
				menu.appendChild(d);
			});
			menu.style.display = rowsD.length ? '' : 'none';
			place();
		}
		function query() {
			var q = String(inp.value || '').toLowerCase();
			wlLoadTargets().then(function (t) {
				if (!pick.parentNode) return;
				rowsD = ((t && t.todos) || []).filter(function (td) {
					return !excl[String(td.id)]
						&& (!q || String(td.title || '').toLowerCase().indexOf(q) !== -1);
				}).sort(function (a, b) {
					var ad = (a.done || a.archived) ? 1 : 0, bd = (b.done || b.archived) ? 1 : 0;
					return (ad - bd) || ((a.step ? 1 : 0) - (b.step ? 1 : 0)) || String(a.title || '').localeCompare(String(b.title || '')); // steps after the tasks
				}).slice(0, 12);
				sel = 0; paint();
			}).catch(function () {});
		}
		function close() {
			if (pick.parentNode) pick.parentNode.removeChild(pick);
			if (menu.parentNode) menu.parentNode.removeChild(menu);
			window.removeEventListener('scroll', place, true); window.removeEventListener('resize', place);
		}
		window.addEventListener('scroll', place, true); window.addEventListener('resize', place);
		inp.addEventListener('input', query);
		inp.addEventListener('keydown', function (e) {
			if (e.key === 'ArrowDown') { e.preventDefault(); if (rowsD.length) { sel = (sel + 1) % rowsD.length; paint(); } }
			else if (e.key === 'ArrowUp') { e.preventDefault(); if (rowsD.length) { sel = (sel + rowsD.length - 1) % rowsD.length; paint(); } }
			else if (e.key === 'Enter') { e.preventDefault(); if (rowsD[sel]) { close(); setParent(rowsD[sel].id); } }
			else if (e.key === 'Escape') { e.preventDefault(); close(); }
		});
		inp.addEventListener('blur', function () { setTimeout(close, 150); });
		query(); inp.focus();
	}
	function paintHier(h) {
		hier.innerHTML = '';
		if (!h) { hier.style.display = 'none'; return; }
		var prow = el('div', 'bp-links-parent');
		prow.appendChild(el('span', 'ic', '⬆'));
		if (h.parent) {
			var pl = el('span', 't' + ((h.parent.done || h.parent.archived) ? ' dim' : ''), h.parent.title || '(untitled)');
			pl.title = 'Open parent';
			pl.addEventListener('click', function () { blurFlush(); showView('todo', h.parent.id); });
			prow.appendChild(pl);
		} else {
			prow.appendChild(el('span', 'none', 'no parent'));
		}
		var set = el('button', 'bp-links-pbtn', h.parent ? 'change' : 'set'); set.type = 'button';
		set.title = 'Set this task\'s parent';
		set.addEventListener('click', function () { openPicker(h); });
		prow.appendChild(set);
		if (h.parent) {
			var clr = el('button', 'bp-links-pbtn', '✕'); clr.type = 'button'; clr.title = 'Remove parent';
			clr.addEventListener('click', function () { setParent(0); });
			prow.appendChild(clr);
		}
		hier.appendChild(prow);
		// the children are the steps list's: it is the one place they appear
		hier.style.display = '';
	}
	wrap.refresh = function (newId) {
		if (newId !== id) closePop();
		id = newId;
		if (!id) { wrap.style.display = 'none'; return; }
		var url = isProj ? BP + 'links/proj?id=' + encodeURIComponent(id) : BP + 'links/' + id + '?lists=0';
		api('GET', url).then(function (d) {
			if (!document.body.contains(wrap) || id !== newId) return; // view re-rendered meanwhile
			hasHier = !!(d && d.hierarchy);
			paintHier(d && d.hierarchy);
			var c = (d && d.counts) || { linked: ((d && d.backlinks) || []).length, mentions: ((d && d.mentions) || []).length };
			counts.linked = c.linked || 0; counts.mentions = c.mentions || 0;
			paintCtl();
		}).catch(function () { wrap.style.display = 'none'; });
	};
	wrap.refresh(id);
	return wrap;
}
