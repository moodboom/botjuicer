import { BOOT, BP, api, el, isNarrow, toast } from './core.js';
import { bpConfirm, outsideFrames } from './ui.js';
import { loadProjects, loadTodos } from './data.js';
import { showView } from './nav.js';
import { paneMax, setPaneMax, setTodoSplitMode, splitMode } from './panes.js';
import { FT_THUMB_IMG_MAX, FT_THUMB_PAR, FT_THUMB_TEXT, FT_TILE_BATCH, PV_BLOB_MAX, PV_SNIFF, PV_TEXT_MAX, ftBase, ftDir, ftDirPath, ftDropOk, ftFilterMatch, ftHref, ftJoin, ftKindCounts, ftLinkName, ftNameOk, ftTileList, pvKind, pvLooksText } from './files-pure.js';
// The pure helpers (pvKind, pvLooksText, ft*, the PV_* / FT_* limits) are in files-pure.js, which node tests import.
// The project's file tree (the ToDo side's Files panel): the repo contents as a collapsible folder tree (projects/files: tracked +
// untracked-not-ignored paths, capped at 5000 server-side). Folders first, then files, alphabetical; depth-0 folders open, deeper
// ones collapsed; a count per folder. Renders into `body`, the status line into `note`. Returns { reload, closePreview, destroy }
// (it also loads once now). A click on a previewable file row shows it inline in a bar + content view that REPLACES the tree
// (`body` is only hidden, so open folders survive the x). The bar's ‹ › step through every previewable file of the project in
// tree order, across folders (the folders of the shown file are opened, so the tree is at that file when the preview closes).
function projectFileTree(path, body, note, hooks) {
	hooks = hooks || {};
	var paths = [], sizes = {}, mtimes = {}, order = [], noPv = {}; // order = the previewable files as painted, top to bottom; noPv = found to have no preview
	var pv = el('div', 'bp-ft-pv'); pv.hidden = true; pv.tabIndex = -1;
	var pvBar = el('div', 'bp-ft-pvbar'), pvName = el('span', 'bp-ft-pvname'), pvPrev = el('button', 'bp-ft-pvbtn bp-ft-pvnav', '\u2039'), pvNext = el('button', 'bp-ft-pvbtn bp-ft-pvnav', '\u203a'), pvDl = el('button', 'bp-ft-pvbtn', '⬇'), pvX = el('button', 'bp-ft-pvbtn', '✕');
	pvDl.type = 'button'; pvDl.title = 'Download'; pvX.type = 'button'; pvX.title = 'Close the preview'; pvX.setAttribute('aria-label', 'Close the preview');
	pvPrev.type = 'button'; pvNext.type = 'button'; pvPrev.setAttribute('aria-label', 'Previous file'); pvNext.setAttribute('aria-label', 'Next file');
	pvBar.appendChild(pvName); pvBar.appendChild(pvPrev); pvBar.appendChild(pvNext); pvBar.appendChild(pvDl); pvBar.appendChild(pvX);
	var pvBody = el('div', 'bp-ft-pvbody'); pv.appendChild(pvBar); pv.appendChild(pvBody);
	body.parentNode.insertBefore(pv, body.nextSibling);
	var types = el('div', 'bp-ft-types'), typeOff = [], typeBox = {}, typeCnt = {}; // the tile view's type checkboxes (Images Text Video Audio); typeOff = the UNTICKED kinds
	types.hidden = true; body.parentNode.insertBefore(types, body);
	var cur = null, pvTok = 0, pvScroll = 0, pvFrom = null, pvWatch = null, pvRel = '', pvMoved = false; // cur = { ctrl, url } of the open preview; pvRel = its path
	function pvRelease() { // cancel the request, free the object URL and any media, forget the watcher
		pvTok++;
		if (cur) {
			if (cur.ctrl) { try { cur.ctrl.abort(); } catch (e) {} }
			if (cur.url) { try { URL.revokeObjectURL(cur.url); } catch (e) {} }
		}
		cur = null;
		if (pvWatch) { pvWatch.disconnect(); pvWatch = null; }
		Array.prototype.forEach.call(pvBody.querySelectorAll('video,audio'), function (m) { try { m.pause(); m.removeAttribute('src'); m.load(); } catch (e) {} });
		pvBody.innerHTML = '';
	}
	function closePreview(noFocus) { // noFocus === true: the filter box is being typed in, the focus stays there
		if (pv.hidden) return false;
		pvRelease(); pv.hidden = true; body.hidden = false; typesShow();
		body.scrollTop = pvScroll;
		if (pvFrom && pvFrom.isConnected && noFocus !== true) {
			if (pvMoved) { try { pvFrom.scrollIntoView({ block: 'center' }); } catch (e) {} } // stepped away from the clicked row: show where the walk ended
			try { pvFrom.focus({ preventScroll: true }); } catch (e) {}
		}
		pvFrom = null; pvRel = ''; pvMoved = false; return true;
	}
	function destroy() { pvRelease(); tilesRelease(); pv.remove(); types.remove(); }
	pvX.addEventListener('click', function () { closePreview(); });
	pv.addEventListener('keydown', function (e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePreview(); } });
	function pvMsg(text) { pvBody.innerHTML = ''; pvBody.appendChild(el('div', 'bp-ft-pvmsg', text)); }
	function fmtMB(n) { return (n / 1048576).toFixed(1) + ' MB'; }
	// The bytes come through the same authenticated route as a download, with inline=1 (fixed type, nosniff, sandbox CSP); `max`
	// reads only the first bytes. The session nonce goes in a header (no token in the URL).
	function pvGet(rel, max, signal) {
		var u = BP + 'projects/file?project=' + encodeURIComponent(path) + '&path=' + encodeURIComponent(rel) + '&inline=1' + (max ? '&max=' + max : '');
		return fetch(u, { headers: { 'X-WP-Nonce': BOOT.nonce }, credentials: 'same-origin', signal: signal }).then(function (r) {
			if (r.ok) return r;
			return r.json().then(function (j) { throw new Error((j && j.message) || ('HTTP ' + r.status)); }, function () { throw new Error('HTTP ' + r.status); });
		});
	}
	function showText(buf, cutAt, total) {
		var txt = new TextDecoder('utf-8').decode(buf);
		pvBody.innerHTML = '';
		if (!txt) { pvBody.appendChild(el('div', 'bp-ft-pvmsg', 'This file is empty.')); return; }
		var pre = el('pre', 'bp-ft-pvtext'); pre.textContent = txt; // text only, never HTML
		pvBody.appendChild(pre);
		if (cutAt) pvBody.appendChild(el('div', 'bp-ft-pvmsg bp-ft-pvcut', 'Showing the first ' + Math.round(cutAt / 1024) + ' KB' + (total ? ' of ' + fmtMB(total) : '') + '.'));
	}
	// The next previewable file from the open one, in tree order (dir = 1 down, -1 up); null at either end. Left out: a file
	// already found to have no preview, and an image or media file over the size limit.
	function pvStep(dir) {
		var i = -1, k;
		for (k = 0; k < order.length; k++) if (order[k].rel === pvRel) { i = k; break; }
		if (i < 0) return null;
		for (k = i + dir; k >= 0 && k < order.length; k += dir) {
			var o = order[k];
			if (!o.kind || noPv[o.rel] || (o.kind !== 'text' && o.kind !== 'sniff' && sizes[o.rel] > PV_BLOB_MAX)) continue;
			return o;
		}
		return null;
	}
	function pvNavPaint() {
		var a = pvStep(-1), b = pvStep(1);
		pvPrev.disabled = !a; pvPrev.title = a ? 'Previous: ' + a.rel : 'No previous file';
		pvNext.disabled = !b; pvNext.title = b ? 'Next: ' + b.rel : 'No next file';
	}
	function pvGo(dir) {
		var o = pvStep(dir); if (!o) return;
		if (view === 'tiles') { ensureTile(o.rel); o.row = tileRows[o.rel] || null; } // the tile may not be painted yet (next batch)
		o.opens.forEach(function (f) { f(); }); // open its folders: the tree is at this file when the preview closes
		pvMoved = true; pvFrom = o.row;
		openPreview(o.rel, o.nm, o.kind, o.row, dir);
		var btn = dir < 0 ? pvPrev : pvNext, other = dir < 0 ? pvNext : pvPrev; // keep the focus on the pressed button; at the end, on the other one
		try { (btn.disabled ? (other.disabled ? pvX : other) : btn).focus({ preventScroll: true }); } catch (e) {}
	}
	pvPrev.addEventListener('click', function () { pvGo(-1); });
	pvNext.addEventListener('click', function () { pvGo(1); });
	// `dir` (1 / -1) is set when ‹ › brought us here: a file that turns out to have no preview is then stepped over, same direction.
	function openPreview(rel, nm, kind, fromRow, dir) {
		var wasOpen = !pv.hidden;
		pvRelease(); // a switch cancels the one still loading and drops its object URL
		var mine = pvTok, ctrl = window.AbortController ? new AbortController() : null, signal = ctrl ? ctrl.signal : undefined;
		cur = { ctrl: ctrl, url: '' };
		if (!wasOpen) { pvScroll = body.scrollTop; pvFrom = fromRow; }
		body.hidden = true; pv.hidden = false; typesShow();
		pvRel = rel; pvName.textContent = rel; pvName.title = rel; pvNavPaint(); // the full path (owner)
		pvDl.onclick = function () { download(rel, nm, pvDl, pvDl); };
		pvMsg('Loading'); if (!wasOpen) { try { pvX.focus({ preventScroll: true }); } catch (e) {} }
		var size = sizes[rel], fail = function (e) { if (mine !== pvTok || (e && e.name === 'AbortError')) return; pvMsg('Could not preview this file: ' + ((e && e.message) || 'error')); };
		function ok() { return mine === pvTok; } // never show a file that is no longer the current one
		function loadText() {
			return pvGet(rel, PV_TEXT_MAX, signal).then(function (r) {
				var cut = r.headers.get('X-Preview-Truncated') === '1', total = parseInt(r.headers.get('X-File-Size'), 10) || size || 0;
				return r.arrayBuffer().then(function (buf) { if (ok()) showText(buf, cut ? PV_TEXT_MAX : 0, cut ? total : 0); });
			});
		}
		if (!kind) { pvMsg('No preview for this file. Use \u2b07 to download it.'); return; } // a name click never downloads (owner): only the \u2b07 does
		if (kind === 'text') { loadText().catch(fail); return; }
		if (kind === 'sniff') {
			pvGet(rel, PV_SNIFF, signal).then(function (r) {
				var cut = r.headers.get('X-Preview-Truncated') === '1';
				return r.arrayBuffer().then(function (buf) {
					if (!ok()) return;
					if (!pvLooksText(new Uint8Array(buf))) {
						noPv[rel] = 1;
						if (dir && pvStep(dir)) { pvGo(dir); return; }
						if (dir && pvStep(-dir)) { pvGo(-dir); return; } // nothing further that way: back to the file we came from
						pvMsg('No preview for this file.'); pvNavPaint(); return;
					}
					if (!cut) showText(buf, 0, 0); else return loadText();
				});
			}).catch(fail); return;
		}
		if (size > PV_BLOB_MAX) { pvMsg('Too large to preview here (' + fmtMB(size) + ', the limit is ' + fmtMB(PV_BLOB_MAX).replace('.0', '') + ').'); return; }
		pvGet(rel, 0, signal).then(function (r) { return r.blob(); }).then(function (blob) {
			if (!ok()) return;
			var url = URL.createObjectURL(blob); cur.url = url; pvBody.innerHTML = '';
			var node;
			if (kind === 'image') {
				node = el('img', 'bp-ft-pvimg'); node.alt = nm;
				node.addEventListener('load', function () { if (!node.naturalWidth) node.style.width = '100%'; if (ok() && cur && cur.url === url) { cur.url = ''; URL.revokeObjectURL(url); } }); // decoded: the URL is not needed any more
				node.addEventListener('error', function () { if (ok()) pvMsg('Could not show this image.'); });
			} else {
				node = el(kind === 'video' ? 'video' : 'audio', 'bp-ft-pvmedia'); node.controls = true; node.preload = 'metadata';
				node.addEventListener('error', function () { if (ok()) pvMsg('Could not play this file.'); });
			}
			node.src = url; pvBody.appendChild(node);
			// if the panel is torn down while an object URL is held (a pane re-render), free it
			if (window.MutationObserver && cur.url) {
				pvWatch = new MutationObserver(function () { if (!pv.isConnected) pvRelease(); });
				pvWatch.observe(document.body, { childList: true, subtree: true });
			}
		}).catch(fail);
	}
	// A file row downloads that file: fetched with the session nonce (a plain link could not send it), then saved through a
	// temporary object URL. A failure (too large, gone) shows in the note line; the row is busy meanwhile.
	function download(rel, nm, row, dl) {
		if (row.disabled) return;
		row.disabled = true; dl.textContent = '…';
		fetch(BP + 'projects/file?project=' + encodeURIComponent(path) + '&path=' + encodeURIComponent(rel), { headers: { 'X-WP-Nonce': BOOT.nonce }, credentials: 'same-origin' }).then(function (r) {
			if (r.ok) return r.blob();
			return r.json().then(function (j) { throw new Error((j && j.message) || ('HTTP ' + r.status)); }, function () { throw new Error('HTTP ' + r.status); });
		}).then(function (blob) {
			var u = URL.createObjectURL(blob), a = document.createElement('a');
			a.href = u; a.download = nm; document.body.appendChild(a); a.click(); a.remove();
			setTimeout(function () { URL.revokeObjectURL(u); }, 30000);
			note.textContent = 'Downloaded ' + nm;
		}).catch(function (e) { note.textContent = 'Could not download ' + nm + ': ' + e.message; })
			.then(function () { row.disabled = false; dl.textContent = '⬇'; });
	}
	function build(list) { // [{name, dirs: {name: node}, files: [name], n}]
		var root = { dirs: {}, files: [], n: 0 };
		list.forEach(function (p) {
			var segs = p.split('/'), node = root; node.n++;
			for (var i = 0; i < segs.length - 1; i++) {
				node = node.dirs[segs[i]] || (node.dirs[segs[i]] = { dirs: {}, files: [], n: 0 }); node.n++;
			}
			node.files.push(segs[segs.length - 1]);
		});
		return root;
	}
	// ---- row menu (Move to... / Rename / Delete), drag to move ---------------------------------------------------------------------
	// `item` = { rel, nm, isDir, isLink, n, row, more }. The server does the work (projects/file/move, projects/file/delete); every outcome
	// reloads the tree with its open folders and scroll kept, a failure goes to the note line.
	var DRAG_TYPE = 'application/x-bp-file', links = {}, openDirs = {}, dirRows = {}, fileRows = {}, selRel = '', dirList = [], menuEl = null, menuOff = null, drag = null, dropOn = null;
	function closeMenu() {
		if (menuEl) { menuEl.remove(); menuEl = null; }
		if (menuOff) { menuOff(); menuOff = null; }
	}
	function openDir(rel) { while (rel) { openDirs[rel] = true; rel = ftDir(rel); } } // a folder and all its parents
	function busy(item, on) {
		item.row.classList.toggle('busy', on); if (item.row.tagName === 'BUTTON') item.row.disabled = on;
		item.more.textContent = on ? '…' : '⋯';
	}
	function run(item, p, toDir, verb, done) { // p = the api call; toDir = a folder to show open afterwards
		busy(item, true);
		return p.then(function () {
			if (toDir != null) openDir(toDir);
			return load({ keep: true, say: done });
		}).catch(function (e) { busy(item, false); note.textContent = 'Could not ' + verb + ' ' + item.nm + ': ' + e.message; });
	}
	function moveTo(item, dir) {
		if (!ftDropOk(item.rel, item.isDir, dir)) return Promise.resolve();
		return run(item, api('POST', BP + 'projects/file/move', { project: path, from: item.rel, to: ftJoin(dir, item.nm) }), dir, 'move', 'Moved ' + item.nm);
	}
	function startRename(item) {
		var row = item.renameAt || item.row, orig = item.nm, cur = item.isLink ? ftLinkName(orig) : orig; // a tile swaps only its name line
		var r = el('div', 'bp-ft-row bp-ft-renaming'); r.style.paddingLeft = row.style.paddingLeft;
		var inp = el('input', 'bp-ft-rename'); inp.type = 'text'; inp.value = cur; inp.spellcheck = false; inp.autocomplete = 'off';
		inp.setAttribute('autocapitalize', 'off'); inp.setAttribute('aria-label', 'New name for ' + cur); inp.title = 'Enter renames, Esc cancels';
		r.appendChild(inp); row.parentNode.replaceChild(r, row);
		var over = false;
		function back() { if (r.parentNode) r.parentNode.replaceChild(row, r); }
		function commit() {
			var v = inp.value, nn = item.isLink ? v + '.url' : v;
			if (v === cur) { over = true; back(); return; }
			if (!ftNameOk(v) || (item.isLink && !ftNameOk(nn))) { inp.classList.add('bad'); return; } // empty, padded, or with a slash
			over = true; back();
			run(item, api('POST', BP + 'projects/file/move', { project: path, from: item.rel, to: ftJoin(ftDir(item.rel), nn) }), null, 'rename', 'Renamed ' + orig + ' to ' + nn);
		}
		inp.addEventListener('keydown', function (e) {
			e.stopPropagation();
			if (e.key === 'Enter') { e.preventDefault(); commit(); } else if (e.key === 'Escape') { e.preventDefault(); over = true; back(); try { item.row.focus({ preventScroll: true }); } catch (x) {} }
		});
		inp.addEventListener('input', function () { inp.classList.remove('bad'); });
		inp.addEventListener('blur', function () { if (!over) { over = true; back(); } });
		inp.focus(); var dot = item.isDir || item.isLink ? -1 : cur.lastIndexOf('.'); inp.setSelectionRange(0, dot > 0 ? dot : cur.length);
	}
	function startDelete(item) {
		var q = item.isDir ? 'Delete the folder ' + item.nm + ' and its ' + item.n + ' file' + (item.n === 1 ? '' : 's') + '?' : 'Delete ' + (item.isLink ? ftLinkName(item.nm) : item.nm) + '?';
		bpConfirm(q, { title: 'Delete', okLabel: 'Delete', danger: true }).then(function (ok) {
			if (!ok) return;
			run(item, api('POST', BP + 'projects/file/delete', { project: path, path: item.rel }), null, 'delete', 'Deleted ' + item.nm);
		});
	}
	function startMove(item) {
		var ov = el('div', 'bp-modal-ov'), modal = el('div', 'bp-modal bp-ask bp-ft-move');
		var head = el('div', 'bp-modal-head'); head.appendChild(el('span', 'bp-modal-title', 'Move ' + (item.isLink ? ftLinkName(item.nm) : item.nm)));
		var x = el('button', 'bp-modal-x', '✕'); x.type = 'button'; x.title = 'Close'; x.setAttribute('aria-label', 'Close'); head.appendChild(x); modal.appendChild(head);
		var list = el('div', 'bp-modal-list bp-ft-movelist'), sel = null, picked = '';
		var fld = el('input', 'bp-ask-input'); fld.type = 'text'; fld.placeholder = 'New folder'; fld.setAttribute('aria-label', 'New folder, made inside the picked folder'); fld.spellcheck = false; fld.autocomplete = 'off';
		var go = el('button', 'bp-ask-btn bp-ask-ok', 'Move'), cancel = el('button', 'bp-ask-btn', 'Cancel'); go.type = 'button'; cancel.type = 'button';
		// A new folder name is made INSIDE the picked folder (owner 2026-12-06); with nothing picked it is made in the project root.
		function target() {
			if (!fld.value.trim()) return sel ? picked : null;
			var nf = ftDirPath(fld.value); // null = not a usable name
			return nf === null || nf === '' ? null : sel && picked ? ftJoin(picked, nf) : nf;
		}
		function sync() { var t = target(); go.disabled = t === null || !ftDropOk(item.rel, item.isDir, t); }
		var here = ftDir(item.rel); // where the item is now: listed and picked from the start (owner 2026-12-06), Move stays off until the target differs
		[{ rel: '', name: '(project root)', depth: 0 }].concat(dirList).forEach(function (d) {
			if (!ftDropOk(item.rel, item.isDir, d.rel) && d.rel !== here) return;
			var b = el('button', 'bp-ft-movedir', d.rel ? '📁 ' + d.name : d.name); b.type = 'button'; b.style.paddingLeft = (8 + d.depth * 16) + 'px'; b.title = d.rel || 'The project root';
			b.addEventListener('click', function () {
				if (sel) sel.classList.remove('on'); sel = b; picked = d.rel; b.classList.add('on'); sync(); // a typed new folder name is kept: it goes inside this one
			});
			if (d.rel === here) { sel = b; picked = d.rel; b.classList.add('on'); b.title = (d.rel || 'The project root') + ' (where it is now)'; }
			list.appendChild(b);
		});
		if (!list.children.length) list.appendChild(el('div', 'bp-modal-empty', 'No other folder'));
		modal.appendChild(list); modal.appendChild(fld);
		var acts = el('div', 'bp-ask-acts'); acts.appendChild(cancel); acts.appendChild(go); modal.appendChild(acts);
		ov.appendChild(modal); document.body.appendChild(ov); sync();
		function close() { document.removeEventListener('keydown', onKey, true); ov.remove(); }
		function submit() { var t = target(); if (t === null || go.disabled) return; close(); moveTo(item, t); }
		function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); close(); } else if (e.key === 'Enter' && document.activeElement === fld) { e.preventDefault(); submit(); } }
		document.addEventListener('keydown', onKey, true);
		fld.addEventListener('input', sync);
		x.addEventListener('click', close); cancel.addEventListener('click', close); go.addEventListener('click', submit);
		ov.addEventListener('mousedown', function (e) { if (e.target === ov) close(); });
		var first = sel || list.querySelector('.bp-ft-movedir'); try { (first || fld).focus(); if (sel) sel.scrollIntoView({ block: 'center' }); } catch (e) {}
	}
	function openMenu(item, anchor) {
		closeMenu();
		var m = el('div', 'bp-ft-menu'); m.setAttribute('role', 'menu'); m.setAttribute('aria-label', 'Actions for ' + item.nm);
		[['Move to…', startMove], ['Rename', startRename], ['Delete', startDelete]].forEach(function (a) {
			var b = el('button', 'bp-ft-menu-item' + (a[0] === 'Delete' ? ' danger' : ''), a[0]); b.type = 'button'; b.setAttribute('role', 'menuitem');
			b.addEventListener('click', function (e) { e.stopPropagation(); closeMenu(); a[1](item); });
			m.appendChild(b);
		});
		document.body.appendChild(m); menuEl = m;
		var r = anchor.getBoundingClientRect(), vw = document.documentElement.clientWidth, vh = window.innerHeight;
		m.style.right = Math.max(4, vw - r.right) + 'px';
		var below = r.bottom + 4 + m.offsetHeight <= vh || r.top < vh / 2;
		m.style.top = below ? (r.bottom + 4) + 'px' : 'auto'; m.style.bottom = below ? 'auto' : (vh - r.top + 4) + 'px';
		function onDown(e) { if (!m.contains(e.target) && !anchor.contains(e.target)) closeMenu(); } // the ⋯ itself toggles
		function onKey(e) {
			var bs = m.querySelectorAll('button'), i = Array.prototype.indexOf.call(bs, document.activeElement);
			if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(); try { item.row.focus({ preventScroll: true }); } catch (x) {} }
			else if (e.key === 'ArrowDown') { e.preventDefault(); bs[(i + 1) % bs.length].focus(); }
			else if (e.key === 'ArrowUp') { e.preventDefault(); bs[(i + bs.length - 1) % bs.length].focus(); }
		}
		function onScroll(e) { if (!m.contains(e.target)) closeMenu(); }
		document.addEventListener('pointerdown', onDown, true); document.addEventListener('keydown', onKey, true); window.addEventListener('scroll', onScroll, true); window.addEventListener('resize', closeMenu); var offFrames = outsideFrames(closeMenu);
		menuOff = function () { document.removeEventListener('pointerdown', onDown, true); document.removeEventListener('keydown', onKey, true); window.removeEventListener('scroll', onScroll, true); window.removeEventListener('resize', closeMenu); offFrames(); };
		m.querySelector('button').focus();
	}
	function addMore(item, row) { // the ⋯ at the row's right end (a span: a button cannot sit inside the row's button)
		var more = el('span', 'bp-ft-more', '⋯'); more.setAttribute('role', 'button'); more.title = 'Move, rename or delete ' + item.nm; more.setAttribute('aria-label', 'Actions for ' + item.nm);
		item.more = more; row.appendChild(more);
		more.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); if (menuEl) closeMenu(); else openMenu(item, more); });
		row.addEventListener('contextmenu', function (e) { e.preventDefault(); openMenu(item, more); });
		row.addEventListener('keydown', function (e) { if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) { e.preventDefault(); openMenu(item, more); } });
		// drag to move (pointer devices; the menu covers touch). Only this tree's own drags carry DRAG_TYPE.
		row.draggable = true;
		row.addEventListener('dragstart', function (e) {
			closeMenu(); drag = item;
			try { e.dataTransfer.setData(DRAG_TYPE, item.rel); e.dataTransfer.effectAllowed = 'move'; } catch (x) {}
			row.classList.add('dragging');
		});
		row.addEventListener('dragend', function () { row.classList.remove('dragging'); drag = null; setDrop(null); });
	}
	function setDrop(dir) { // highlight the folder (a row, or '' = the whole tree) a valid drag is over
		if (dropOn === dir) return;
		var old = dropOn === '' ? body : dirRows[dropOn]; if (old) old.classList.remove('drop');
		dropOn = dir;
		var nu = dir === '' ? body : dirRows[dir]; if (dir !== null && nu) nu.classList.add('drop');
	}
	function dropDir(e) { // the folder a drag over `e.target` would land in: a folder row's own, a file row's folder, else the root
		var r = e.target.closest ? e.target.closest('.bp-ft-row') : null;
		return r && typeof r._dir === 'string' ? r._dir : '';
	}
	function isOurs(e) { return !!drag && e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], DRAG_TYPE) >= 0; }
	body.addEventListener('dragover', function (e) {
		if (!isOurs(e)) return;
		var d = dropDir(e);
		if (!ftDropOk(drag.rel, drag.isDir, d)) { setDrop(null); return; } // no drop here: the cursor says so
		e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setDrop(d);
	});
	body.addEventListener('dragleave', function (e) { if (!e.relatedTarget || !body.contains(e.relatedTarget)) setDrop(null); });
	body.addEventListener('drop', function (e) {
		if (!isOurs(e)) return;
		e.preventDefault(); var d = dropDir(e), it = drag; setDrop(null); drag = null;
		if (it) moveTo(it, d);
	});
	// ---- filter + tile view (owner 2026-12-06) ---------------------------------------------------------------------------------------
	// flt = the filter text (tree and tiles); view = 'tree' | 'tiles'. Tiles = every file with a preview by its name, newest first, painted
	// FT_TILE_BATCH at a time: an IntersectionObserver on a sentinel at the end of the grid (root = body) adds the next batch. Thumbnails are
	// fetched lazily (only for painted tiles, FT_THUMB_PAR at a time, each with its own AbortController); tilesRelease() aborts them all and
	// revokes every object URL (a repaint, a view switch, destroy, release).
	var flt = '', view = 'tree', loaded = false;
	var tileItems = [], tileShown = 0, tileRows = {}, tileGrid = null, tileSent = null, tileIO = null;
	var thumbTok = 0, thumbQueue = [], thumbRun = 0, thumbCtrls = [], thumbUrls = [], thumbDone = {};
	var TILE_ICO = { image: '🖼', video: '▶', audio: '♪', text: '📄' };
	function fmtSize(n) { return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'; }
	function tilesRelease() {
		thumbTok++; thumbQueue = []; thumbRun = 0;
		thumbCtrls.forEach(function (c) { try { c.abort(); } catch (e) {} }); thumbCtrls = [];
		thumbUrls.forEach(function (u) { try { URL.revokeObjectURL(u); } catch (e) {} }); thumbUrls = [];
		if (tileIO) { tileIO.disconnect(); tileIO = null; }
		tileItems = []; tileShown = 0; tileRows = {}; tileGrid = null; tileSent = null; thumbDone = {};
	}
	function tileOk(rel) { // is there a tile for this path (a file with a preview that is not a link)?
		if (Object.prototype.hasOwnProperty.call(links, rel)) return false;
		var k = pvKind(ftBase(rel)); return k === 'image' || k === 'video' || k === 'audio' || k === 'text';
	}
	function tileIcon(thumb, it) { // the kind's icon (a failed fetch, a big or unknown image, video, audio)
		thumb.textContent = ''; thumb.classList.add('ico');
		thumb.appendChild(el('span', 'bp-ft-tile-ico', TILE_ICO[it.kind] || TILE_ICO.text));
		if (it.kind === 'image' && it.size >= 0) thumb.appendChild(el('span', 'bp-ft-tile-sz', fmtSize(it.size)));
	}
	function thumbPump() { while (thumbRun < FT_THUMB_PAR && thumbQueue.length) { thumbRun++; thumbQueue.shift()(); } }
	function thumbJob(it, thumb) {
		if (thumbDone[it.path]) return; thumbDone[it.path] = 1; // never twice in one painted grid
		if (it.kind === 'video' || it.kind === 'audio' || (it.kind === 'image' && !(it.size >= 0 && it.size <= FT_THUMB_IMG_MAX))) { tileIcon(thumb, it); return; }
		var tok = thumbTok;
		thumbQueue.push(function () {
			var ctrl = window.AbortController ? new AbortController() : null, sig = ctrl ? ctrl.signal : undefined; if (ctrl) thumbCtrls.push(ctrl);
			function end() { if (tok !== thumbTok) return; thumbRun--; var i = thumbCtrls.indexOf(ctrl); if (i >= 0) thumbCtrls.splice(i, 1); thumbPump(); }
			var p = it.kind === 'image' ? pvGet(it.path, 0, sig).then(function (r) { return r.blob(); }).then(function (blob) {
				if (tok !== thumbTok) return;
				var url = URL.createObjectURL(blob), img = el('img', 'bp-ft-tile-img'); thumbUrls.push(url); img.alt = '';
				img.addEventListener('load', function () { try { URL.revokeObjectURL(url); } catch (e) {} }); // decoded: the URL is not needed any more
				img.addEventListener('error', function () { if (tok === thumbTok) tileIcon(thumb, it); });
				img.src = url; thumb.appendChild(img);
			}) : pvGet(it.path, FT_THUMB_TEXT, sig).then(function (r) { return r.arrayBuffer(); }).then(function (buf) {
				if (tok !== thumbTok) return;
				var txt = new TextDecoder('utf-8').decode(buf).split('\n').slice(0, 14).map(function (l) { return l.slice(0, 60); }).join('\n');
				if (!txt.trim()) { tileIcon(thumb, it); return; }
				var pre = el('pre', 'bp-ft-tile-pre'); pre.textContent = txt; thumb.appendChild(pre); // text only, never HTML
			});
			p.catch(function (e) { if (tok === thumbTok && !(e && e.name === 'AbortError')) tileIcon(thumb, it); }).then(end);
		});
		thumbPump();
	}
	function addTiles(n) { // paint the next n tiles before the sentinel
		var end = Math.min(tileItems.length, tileShown + n), frag = document.createDocumentFragment();
		for (; tileShown < end; tileShown++) {
			// a div, not a button: the tile holds the ⋯ and, while renaming, a text field
			var it = tileItems[tileShown], base = ftBase(it.path), t = el('div', 'bp-ft-tile' + (it.path === selRel ? ' sel' : '')), th = el('div', 'bp-ft-tile-thumb'), nmEl = el('span', 'bp-ft-tile-name', base);
			t.tabIndex = 0; t.setAttribute('role', 'button'); t.title = it.path; t.appendChild(th); t.appendChild(nmEl); t.appendChild(el('span', 'bp-ft-tile-dir', ftDir(it.path)));
			(function (it, base, t, nmEl) {
				function open() { if (!t.classList.contains('busy')) openPreview(it.path, base, it.kind, t); }
				t.addEventListener('click', function (e) { if (!(e.target.closest && e.target.closest('.bp-ft-renaming'))) open(); });
				t.addEventListener('keydown', function (e) {
					if (e.target !== t) return;
					if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
					else if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) { e.preventDefault(); openMenu(item, more); }
				});
				// the same Move / Rename / Delete menu as a list row: ⋯ in the tile's top right corner, shown on hover (always on touch)
				var item = { rel: it.path, nm: base, isDir: false, isLink: false, row: t, renameAt: nmEl };
				var more = el('span', 'bp-ft-more bp-ft-tile-more', '⋯'); more.setAttribute('role', 'button'); more.title = 'Move, rename or delete ' + base; more.setAttribute('aria-label', 'Actions for ' + base);
				item.more = more; t.appendChild(more);
				more.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); if (menuEl) closeMenu(); else openMenu(item, more); });
				t.addEventListener('contextmenu', function (e) { e.preventDefault(); openMenu(item, more); });
			})(it, base, t, nmEl);
			tileRows[it.path] = t; frag.appendChild(t); thumbJob(it, th);
		}
		tileGrid.insertBefore(frag, tileSent);
		if (tileShown >= tileItems.length) { if (tileIO) { tileIO.disconnect(); tileIO = null; } tileSent.remove(); }
		else if (tileIO) { tileIO.unobserve(tileSent); tileIO.observe(tileSent); } // re-observe: if 20 more tiles still do not push the sentinel out of view, it reports again
	}
	function ensureTile(rel) { // make sure the tile for `rel` is painted (batches until it is); null when it has none
		if (!tileGrid) return null;
		var i = -1; for (var k = 0; k < tileItems.length; k++) if (tileItems[k].path === rel) { i = k; break; }
		while (i >= tileShown) addTiles(FT_TILE_BATCH);
		return tileRows[rel] || null;
	}
	function paintTiles() {
		if (!paths.length) { body.appendChild(el('div', 'bp-empty', 'No files in this project yet.')); return; }
		tileItems = ftTileList(paths, sizes, mtimes, links, flt, ['image', 'text', 'video', 'audio'].filter(function (k) { return typeOff.indexOf(k) < 0; }));
		order = tileItems.map(function (it) { return { rel: it.path, nm: ftBase(it.path), kind: it.kind, row: null, opens: [] }; });
		if (!tileItems.length) { body.appendChild(el('div', 'bp-empty', flt || typeOff.length ? 'No files match.' : 'No files with a preview.')); return; }
		tileGrid = el('div', 'bp-ft-tiles'); tileSent = el('div', 'bp-ft-tiles-end'); tileGrid.appendChild(tileSent); body.appendChild(tileGrid);
		if (window.IntersectionObserver) {
			tileIO = new IntersectionObserver(function (es) { if (tileIO && tileShown < tileItems.length && es.some(function (e) { return e.isIntersecting; })) addTiles(FT_TILE_BATCH); }, { root: body, rootMargin: '0px 0px 120px 0px' });
			tileIO.observe(tileSent); addTiles(FT_TILE_BATCH);
		} else addTiles(tileItems.length);
		if (selRel) ensureTile(selRel);
	}
	[['image', 'Images'], ['text', 'Text'], ['video', 'Video'], ['audio', 'Audio']].forEach(function (k) {
		var lab = el('label', 'bp-ft-type'), box = el('input'); box.type = 'checkbox'; box.checked = true;
		typeBox[k[0]] = box; typeCnt[k[0]] = el('span', 'bp-ft-type-n'); lab.appendChild(box); lab.appendChild(document.createTextNode(' ' + k[1])); lab.appendChild(typeCnt[k[0]]); types.appendChild(lab);
		box.addEventListener('change', function () {
			var i = typeOff.indexOf(k[0]); if (box.checked && i >= 0) typeOff.splice(i, 1); else if (!box.checked && i < 0) typeOff.push(k[0]);
			if (hooks.onTypes) hooks.onTypes(typeOff.slice());
			if (loaded) { paint(); body.scrollTop = 0; }
		});
	});
	function typesShow() { types.hidden = !(view === 'tiles' && pv.hidden); } // only above the tiles, not while a preview is open
	function typesPaint() { // ticks, counts (of the text filter's matches) and a dimmed, disabled box for a kind the project has none of
		var cf = ftKindCounts(paths, links, flt), ca = ftKindCounts(paths, links, '');
		Object.keys(typeBox).forEach(function (k) {
			typeBox[k].checked = typeOff.indexOf(k) < 0; typeBox[k].disabled = !ca[k]; typeBox[k].parentNode.classList.toggle('off', !ca[k]);
			typeCnt[k].textContent = ca[k] ? ' ' + cf[k] : '';
		});
		typesShow();
	}
	function setTypes(off) { // the remembered unticked kinds
		typeOff = (off || []).filter(function (k) { return typeBox[k]; }); if (loaded && view === 'tiles') { paint(); body.scrollTop = 0; } else typesPaint();
	}
	function setFilter(text) {
		text = String(text || '').trim(); if (text === flt) return;
		flt = text; if (!loaded) return;
		if (!pv.hidden) closePreview(true); // the results are what the member wants to see
		paint(); body.scrollTop = 0;
	}
	function setView(v) {
		v = v === 'tiles' ? 'tiles' : 'tree'; if (v === view) return;
		view = v; pvScroll = 0; if (!loaded) return;
		paint(); if (pv.hidden) body.scrollTop = 0; // an open preview stays; the new view shows when it closes
	}
	function release() { // the panel closed: nothing in flight, no object URL held (reopening reloads)
		tilesRelease(); if (view === 'tiles') body.textContent = '';
	}
	function paint() {
		closeMenu(); tilesRelease();
		body.innerHTML = ''; order = []; dirRows = {}; fileRows = {}; dirList = []; dropOn = null; body.classList.remove('drop');
		if (view === 'tiles') { if (paths.length) collectDirs(build(paths.concat(Object.keys(links).filter(function (p) { return paths.indexOf(p) < 0; }))), '', 1); paintTiles(); } // the Move dialog needs the folders in this view too
		else paintTree();
		typesPaint(); if (!pv.hidden) pvNavPaint();
	}
	function linkShown(p) { return Object.prototype.hasOwnProperty.call(links, p) ? ftLinkName(ftBase(p)) : null; }
	function matches(p) { return ftFilterMatch(p, linkShown(p), flt); }
	function collectDirs(node, prefix, depth) { // every folder of the whole project (also the ones the filter hides), for the Move dialog
		Object.keys(node.dirs).sort(function (a, b) { return a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0; }).forEach(function (nm) {
			dirList.push({ rel: prefix + nm, name: nm, depth: depth }); collectDirs(node.dirs[nm], prefix + nm + '/', depth + 1);
		});
	}
	function paintTree() {
		if (!paths.length) { body.appendChild(el('div', 'bp-empty', 'No files in this project yet.')); return; }
		var all = paths.concat(Object.keys(links).filter(function (p) { return paths.indexOf(p) < 0; })), allTree = build(all);
		var list = flt ? all.filter(matches) : all;
		if (!list.length) { body.appendChild(el('div', 'bp-empty', 'No files match.')); return; }
		collectDirs(allTree, '', 1);
		function fullN(rel, d) { var nd = allTree; rel.split('/').forEach(function (sg) { nd = nd && nd.dirs[sg]; }); return nd ? nd.n : d.n; } // a folder's real file count, whatever the filter shows
		function walk(node, parent, depth, prefix, opens) {
			Object.keys(node.dirs).sort(function (a, b) { return a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0; }).forEach(function (nm) {
				var d = node.dirs[nm], rel = prefix + nm, open = flt ? true : rel in openDirs ? openDirs[rel] : depth < 1; // a filter shows every folder with a match open, without touching openDirs
				var row = el('button', 'bp-ft-row bp-ft-dir'); row.type = 'button'; row.style.paddingLeft = (depth * 16 + 8) + 'px'; row._dir = rel;
				var car = el('span', 'bp-ft-car', open ? '▾' : '▸'); row.appendChild(car);
				row.appendChild(el('span', 'bp-ft-name', '📁 ' + nm)); row.appendChild(el('span', 'bp-ft-count', String(d.n)));
				dirRows[rel] = row;
				addMore({ rel: rel, nm: nm, isDir: true, isLink: false, n: fullN(rel, d), row: row }, row);
				var kids = el('div'); kids.style.display = open ? '' : 'none';
				function setOpen(on) { open = on; if (!flt) openDirs[rel] = on; kids.style.display = open ? '' : 'none'; car.textContent = open ? '▾' : '▸'; }
				row.addEventListener('click', function (e) { if (!e.defaultPrevented) setOpen(!open); });
				parent.appendChild(row); parent.appendChild(kids); walk(d, kids, depth + 1, rel + '/', opens.concat(function () { setOpen(true); }));
			});
			node.files.slice().sort(function (a, b) { return a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0; }).forEach(function (nm) {
				var rel = prefix + nm, url = Object.prototype.hasOwnProperty.call(links, rel) ? links[rel] : null;
				if (url !== null) { // a link file: its name opens the URL in a new tab, never the preview, no download
					var lr = el('div', 'bp-ft-row bp-ft-link'); lr.style.paddingLeft = (depth * 16 + 8 + 16) + 'px'; lr._dir = prefix.replace(/\/$/, ''); lr.tabIndex = -1;
					var href = ftHref(url), la = el(href ? 'a' : 'span', 'bp-ft-linka'), az = amazonLinkInfo(url), shown = ftLinkName(nm);
					if (href) { la.href = href; la.target = '_blank'; la.rel = 'noopener noreferrer'; la.draggable = false; }
					la.title = url; la.appendChild(az ? amazonIcon() : el('span', 'bp-ft-ico', '🔗')); la.appendChild(el('span', 'bp-ft-name', shown));
					lr.appendChild(la); addMore({ rel: rel, nm: nm, isDir: false, isLink: true, n: 1, row: lr }, lr);
					fileRows[rel] = lr; if (rel === selRel) lr.classList.add('sel');
					parent.appendChild(lr); return;
				}
				var row = el('button', 'bp-ft-row bp-ft-file'); row.type = 'button'; row.style.paddingLeft = (depth * 16 + 8 + 16) + 'px'; row._dir = prefix.replace(/\/$/, '');
				var kind = pvKind(nm);
				row.title = nm;
				row.appendChild(el('span', 'bp-ft-name', '📄 ' + nm)); var dl = el('span', 'bp-ft-dl', '⬇'); row.appendChild(dl);
				dl.title = 'Download ' + nm; dl.setAttribute('aria-label', 'Download ' + nm); order.push({ rel: rel, nm: nm, kind: kind, row: row, opens: opens }); // every file: ‹ › also work from one with no preview
				addMore({ rel: rel, nm: nm, isDir: false, isLink: false, n: 1, row: row }, row);
				// the name opens the viewer (a file with no preview says so there); ONLY the ⬇ downloads
				row.addEventListener('click', function (e) {
					if (e.defaultPrevented) return;
					if (e.target === dl) download(rel, nm, row, dl); else openPreview(rel, nm, kind, row);
				});
				fileRows[rel] = row; if (rel === selRel) row.classList.add('sel');
				parent.appendChild(row);
			});
		}
		walk(flt ? build(list) : allTree, body, 0, '', []);
	}
	// "This task's folder is gone": one calm line and ONE action. We never guess where the files went (moved or renamed by hand, outside the app):
	// the action lets the task go of the dead folder, and the page's own choice for a task without files (open a terminal / attach a file)
	// then makes a new folder named from its title. Never renames the task, never adopts another folder.
	var cloneTimer = 0;
	// r: the files answer. A clone that runs says so (`cloning`) and the panel asks again every few seconds until the folder is there or the clone failed
	// (`clone_error` = git's words, with Clone it again); the state is the server's (per member and path), so a reload finds it.
	function paintGone(notCloned, msg, r) {
		r = r || {};
		clearTimeout(cloneTimer);
		body.innerHTML = '';
		var g = el('div', 'bp-files-gone');
		var cloning = notCloned && r.cloning;
		g.appendChild(el('div', 'bp-files-gone-t', cloning ? 'Cloning\u2026' : notCloned ? (msg || 'This project\u2019s files are not in your workspace yet. They may also have been moved or renamed outside the app.') : (msg || 'This task\u2019s folder is gone (' + path + '). It may have been moved or renamed outside the app.')));
		if (notCloned && r.clone_error) g.appendChild(el('div', 'bp-files-gone-err', r.clone_error));
		if (hooks.task) {
			var b = el('button', 'bp-todo-act bp-files-gone-btn', cloning ? 'Cloning\u2026' : notCloned ? 'Clone it' : 'Start a new folder'); b.type = 'button';
			b.title = notCloned ? 'Clone the project from its repository into your workspace' : 'Let go of the missing folder; the task can then get a new one';
			if (cloning) b.disabled = true;
			b.addEventListener('click', function () {
				b.disabled = true;
				if (notCloned) b.textContent = 'Cloning\u2026';
				api('POST', BP + 'todo/' + hooks.task + (notCloned ? '/folder/clone' : '/folder/gone')).then(function (res) {
					if (notCloned) return load({ keep: true }); // the clone runs on the server: the panel shows Cloning\u2026 and asks again until it is over
					var say = 'Let go of the missing folder.' + (res && res.forgotten ? ' ' + res.forgotten + (res.forgotten === 1 ? ' folder' : ' folders') + ' of tasks inside it too.' : '') + (res && res.jobs_off ? ' ' + res.jobs_off + (res.jobs_off === 1 ? ' scheduled job was' : ' scheduled jobs were') + ' switched off.' : '');
					return Promise.all([loadProjects(), loadTodos()]).then(function () { showView('todo', hooks.task); toast(say); });
				}).catch(function (e) { b.disabled = false; if (notCloned) b.textContent = 'Clone it'; toast(e.message, true); });
			});
			g.appendChild(b);
		}
		body.appendChild(g);
		if (cloning) cloneTimer = setTimeout(function () { if (document.body.contains(body)) load({ keep: true }); }, 3000);
	}
	var seq = 0;
	// load(): the first load, ⟳ and every change. opts.keep = a reload after a change: the old tree stays up until the new one is
	// painted, with its open folders (`openDirs`) and scroll; opts.show = a folder to open and scroll into view; opts.select = a file or
	// link (project-relative) to mark selected (`.sel`, until the next select or a full reload) with its folders open, scrolled to the middle.
	function load(opts) {
		opts = opts || {};
		var mine = ++seq, keep = !!opts.keep, scroll = body.scrollTop;
		if (!keep) { selRel = ''; loaded = false; closePreview(); tilesRelease(); body.innerHTML = ''; body.appendChild(el('div', 'bp-empty', 'Loading…')); }
		return api('GET', BP + 'projects/files?project=' + encodeURIComponent(path)).then(function (r) {
			if (mine !== seq) return;
			if (r.gone || r.not_cloned) { paths = []; loaded = true; closePreview(); tilesRelease(); note.textContent = ''; paintGone(!!r.not_cloned, r.message, r); return; } // the task's folder is not in the workspace (owner 2026-12-22)
			paths = r.files || []; sizes = r.sizes || {}; mtimes = r.mtimes || {}; links = r.links || {}; noPv = {}; loaded = true; if (opts.show) openDir(opts.show);
			if (opts.select) {
				selRel = opts.select; openDir(ftDir(selRel));
				if (flt && !matches(selRel)) { flt = ''; if (hooks.onFilter) hooks.onFilter(''); } // the arrival must be visible
				if (view === 'tiles' && tileOk(selRel)) { var sk = pvKind(ftBase(selRel)), si = typeOff.indexOf(sk); if (si >= 0) { typeOff.splice(si, 1); if (hooks.onTypes) hooks.onTypes(typeOff.slice()); } } // an unticked kind comes back for the arrival
				if (view === 'tiles' && !tileOk(selRel)) { view = 'tree'; if (hooks.onView) hooks.onView('tree'); } // a link or a file with no preview: shown in the tree
			}
			paint();
			if (keep) body.scrollTop = scroll;
			if (opts.show && dirRows[opts.show]) { try { dirRows[opts.show].scrollIntoView({ block: 'start' }); } catch (e) {} }
			var selRow = (view === 'tiles' ? tileRows : fileRows)[selRel];
			if (opts.select && selRow) { try { selRow.scrollIntoView({ block: 'center' }); } catch (e) {} }
			var msg = paths.length + ' file' + (paths.length === 1 ? '' : 's') + (r.truncated ? ' (the list is capped)' : '') +
				(r.hidden ? ' · ' + r.hidden + ' hidden (project settings: Show hidden files)' : '');
			note.textContent = (opts.say ? opts.say + ' · ' : '') + msg;
		}).catch(function (e) { if (mine !== seq) return; if (keep) { note.textContent = 'Could not reload the files: ' + e.message; return; } body.innerHTML = ''; body.appendChild(el('div', 'bp-empty', 'Could not load the files: ' + e.message)); });
	}
	load();
	return { reload: function () { return load(); }, refresh: function () { return load({ keep: true }); }, show: function (dir) { return load({ keep: true, show: dir }); }, select: function (rel) { return load({ keep: true, select: rel }); }, closePreview: closePreview, setFilter: setFilter, setView: setView, setTypes: setTypes, release: release, destroy: destroy };
}
// The Files panel on the project's ToDo side: [ ToDo editor | splitter | Files ] in `row`, toggled by the toolbar's 🗂 button.
// Open flag + width are remembered per project (bp_files_open / bp_files_w). Below ~700 px (or on a phone) there is no room
// for two columns: the panel replaces the editor while open (its header carries a back button) and the splitter is hidden.
export var filesPanels = {}; // project path -> { row, reveal(dir), select(rel), refresh() }: the terminal's 🔗 key opens the panel and the link poll refreshes it
// A file or link that just arrived in a project (an attachment in upload/, a captured link in links/): the Files panel comes into view
// (opened if closed, the ToDo side back if the session pane is maximized or alone) with that row selected in the middle (owner 2026-12-02).
// `from` = any element of the project's pane. False when this page has no Files panel for the project.
export function showFilesSide(from) {
	var split = from && from.closest ? from.closest('.td-split') : null;
	if (split) { if (paneMax(split) === 'session') setPaneMax(split, ''); if (splitMode(split) === 'session') setTodoSplitMode(split, isNarrow() ? 'body' : 'split'); } // narrow: one pane at a time
}
export function selectInFiles(project, rel, from) {
	var fp = project && filesPanels[project];
	if (!fp || !fp.row.isConnected || !rel) return false;
	showFilesSide(from); fp.select(rel); return true;
}
export function attachFilesPanel(proj, row, ta, btn) {
	var OPEN_KEY = 'bp_files_open:' + proj.path, W_KEY = 'bp_files_w:' + proj.path, VIEW_KEY = 'bp_files_view:' + proj.path, TYPES_KEY = 'bp_files_types:' + proj.path; // var: repath() below
	var DEF = 320, MIN = 180, STEP = 16, MAXFRAC = 0.7, NARROW_PX = 700;
	var split = el('div', 'ptodo-fsplit'); split.tabIndex = 0; split.setAttribute('role', 'separator'); split.setAttribute('aria-orientation', 'vertical');
	split.setAttribute('aria-label', 'Resize the Files panel'); split.title = 'Drag to resize, double-click to reset';
	var panel = el('div', 'ptodo-files');
	var head = el('div', 'ptodo-files-head');
	var back = el('button', 'ptodo-act ptodo-files-back', '← Steps'); back.type = 'button'; back.title = 'Back to the steps';
	var refresh = el('button', 'ptodo-act', '⟳'); refresh.type = 'button'; refresh.title = 'Refresh the file list';
	// While the panel is open its toggle lives HERE, right of refresh, as a collapse button; the toolbar's 🗂 is hidden until it closes (owner).
	var collapse = el('button', 'ptodo-act ptodo-files-collapse', '\u00bb'); collapse.type = 'button'; collapse.title = 'Close Files'; collapse.setAttribute('aria-label', 'Close Files');
	// Filter (every view; kept in memory per panel only) and the tree / tiles toggle (remembered per project), right of the title.
	var filter = el('input', 'ptodo-files-filter'); filter.type = 'search'; filter.placeholder = 'Filter'; filter.setAttribute('aria-label', 'Filter files'); filter.spellcheck = false; filter.autocomplete = 'off';
	var viewBtn = el('button', 'ptodo-act ptodo-files-view'); viewBtn.type = 'button';
	var tiles = false; try { tiles = localStorage.getItem(VIEW_KEY) === 'tiles'; } catch (e) {}
	function paintViewBtn() {
		viewBtn.textContent = tiles ? '\u2630' : '\u25a6'; viewBtn.title = tiles ? 'Show as a list' : 'Show as tiles';
		viewBtn.setAttribute('aria-label', viewBtn.title); viewBtn.setAttribute('aria-pressed', tiles ? 'true' : 'false');
	}
	paintViewBtn();
	head.appendChild(back); head.appendChild(el('span', 'ptodo-files-title', 'Files')); head.appendChild(filter); head.appendChild(viewBtn); head.appendChild(refresh); head.appendChild(collapse);
	var body = el('div', 'bp-ft-body'), note = el('div', 'bp-ft-note');
	panel.appendChild(head); panel.appendChild(body); panel.appendChild(note);
	split.hidden = true; panel.hidden = true;
	row.appendChild(split); row.appendChild(panel);
	var tree = null, isOpen = false, width = DEF;
	try { var sw = parseInt(localStorage.getItem(W_KEY), 10); if (sw > 0) width = sw; } catch (e) {}
	function bounds() {
		var total = row.clientWidth, hi = total > 0 ? Math.max(MIN, Math.min(total * MAXFRAC, total - MIN - split.offsetWidth)) : 100000;
		return [MIN, hi];
	}
	function paint() {
		var b = bounds(), w = Math.round(Math.min(b[1], Math.max(b[0], width)));
		panel.style.width = w + 'px';
		split.setAttribute('aria-valuemin', String(b[0])); split.setAttribute('aria-valuemax', String(Math.round(b[1]))); split.setAttribute('aria-valuenow', String(w));
		return w;
	}
	function setWidth(w, keep) {
		width = w; var shown = paint();
		if (keep) { width = shown; try { localStorage.setItem(W_KEY, String(shown)); } catch (e) {} }
	}
	function fitNarrow() {
		var w = row.clientWidth; if (!w) return; // hidden (the other pane is maximized): keep the last layout
		row.classList.toggle('narrow', w < NARROW_PX || isNarrow());
		paint();
	}
	function setOpen(on, fromRestore) {
		isOpen = !!on;
		row.classList.toggle('files-open', isOpen); split.hidden = panel.hidden = !isOpen;
		btn.classList.toggle('on', isOpen); btn.setAttribute('aria-pressed', isOpen ? 'true' : 'false');
		btn.hidden = isOpen; // open: the collapse button in the panel head takes over
		if (!fromRestore) { try { if (isOpen) localStorage.setItem(OPEN_KEY, '1'); else localStorage.removeItem(OPEN_KEY); } catch (e) {} }
		if (isOpen) {
			fitNarrow();
			if (tree) tree.reload(); else {
				tree = projectFileTree(proj.path, body, note, {
					task: proj.task || 0,
					onFilter: function (t) { filter.value = t; }, // a new arrival the filter hides clears it
					onView: function (v) { tiles = v === 'tiles'; paintViewBtn(); }, // an arrival with no tile is shown in the tree (not remembered)
					onTypes: function (off) { try { if (off.length) localStorage.setItem(TYPES_KEY, off.join(',')); else localStorage.removeItem(TYPES_KEY); } catch (e) {} } // the unticked kinds
				});
				try { tree.setTypes((localStorage.getItem(TYPES_KEY) || '').split(',').filter(Boolean)); } catch (e) {}
				if (tiles) tree.setView('tiles');
				if (filter.value.trim()) tree.setFilter(filter.value);
			}
		} else {
			if (tree) { tree.closePreview(); tree.release(); } // a video must not keep playing, and no thumbnail request or object URL stays behind a closed panel
			if (!fromRestore) ta.focus();
		}
	}
	filesPanels[proj.path] = {
		row: row,
		reveal: function (dir) { if (!isOpen) setOpen(true); if (tree) tree.show(dir); }, // open the panel if closed, the folder open + in view
		select: function (rel) { if (!isOpen) setOpen(true); if (tree) tree.select(rel); }, // open the panel if closed, that file / link selected in the middle (the tree clears a filter that hides it)
		refresh: function () { if (isOpen && tree) tree.refresh(); }, // keeps open folders + scroll
		// the folder was renamed or moved (followMove; proj.path is the new one already, the choices were copied to the new keys): the keys
		// and the tree follow, only this panel is built again
		repath: function () {
			OPEN_KEY = 'bp_files_open:' + proj.path; W_KEY = 'bp_files_w:' + proj.path; VIEW_KEY = 'bp_files_view:' + proj.path; TYPES_KEY = 'bp_files_types:' + proj.path;
			if (tree) { tree.closePreview(); tree.release(); tree = null; body.innerHTML = ''; }
			if (isOpen) setOpen(true, true);
		}
	};
	panel.addEventListener('keydown', function (e) { if (e.key === 'Escape' && tree && tree.closePreview()) { e.preventDefault(); e.stopPropagation(); } });
	// The button may sit in the session's bar while the side that holds the panel is hidden (a phone shows one pane at a time; the session
	// alone or maximized): opening brings that side back first, or the button would vanish with nothing to see (owner 2026-12-25).
	btn.addEventListener('click', function () {
		// open already, but its side is hidden (opened, then the session tab; or the open flag restored under a session alone): the button
		// stays in the session's bar by CSS and brings the panel back instead of closing what nobody sees
		if (isOpen && !panel.getClientRects().length) { showFilesSide(btn); fitNarrow(); if (panel.scrollIntoView) panel.scrollIntoView({ block: 'nearest' }); return; }
		var on = !isOpen;
		if (on) showFilesSide(btn);
		setOpen(on);
		if (on && panel.scrollIntoView) panel.scrollIntoView({ block: 'nearest' });
	});
	back.addEventListener('click', function () { setOpen(false); });
	collapse.addEventListener('click', function () { setOpen(false); });
	refresh.addEventListener('click', function () { if (tree) tree.reload(); });
	var fTimer = 0;
	filter.addEventListener('input', function () { clearTimeout(fTimer); fTimer = setTimeout(function () { if (tree) tree.setFilter(filter.value); }, 120); });
	filter.addEventListener('keydown', function (e) {
		if (e.key !== 'Escape' || !filter.value) return; // an empty box lets Esc through (it closes an open preview)
		e.preventDefault(); e.stopPropagation(); clearTimeout(fTimer); filter.value = ''; if (tree) tree.setFilter('');
	});
	viewBtn.addEventListener('click', function () {
		tiles = !tiles; paintViewBtn();
		try { if (tiles) localStorage.setItem(VIEW_KEY, 'tiles'); else localStorage.removeItem(VIEW_KEY); } catch (e) {}
		if (tree) tree.setView(tiles ? 'tiles' : 'tree');
	});
	split.addEventListener('pointerdown', function (e) {
		if (e.button) return; // primary / touch only
		e.preventDefault(); split.focus({ preventScroll: true });
		try { split.setPointerCapture(e.pointerId); } catch (x) {}
		split.classList.add('drag'); document.body.classList.add('bp-dragging'); // bp-dragging blanks iframes (app.css) so the terminal never eats the drag
	});
	split.addEventListener('pointermove', function (e) {
		if (!split.classList.contains('drag')) return;
		setWidth(row.getBoundingClientRect().right - e.clientX - split.offsetWidth / 2, true);
	});
	function endDrag() { split.classList.remove('drag'); document.body.classList.remove('bp-dragging'); }
	split.addEventListener('pointerup', endDrag); split.addEventListener('pointercancel', endDrag); split.addEventListener('lostpointercapture', endDrag);
	split.addEventListener('dblclick', function () { setWidth(DEF, true); });
	split.addEventListener('keydown', function (e) {
		var d = e.key === 'ArrowLeft' ? STEP : e.key === 'ArrowRight' ? -STEP : 0; if (!d) return;
		e.preventDefault(); setWidth(paint() + d, true);
	});
	if (window.ResizeObserver) new ResizeObserver(fitNarrow).observe(row);
	var mq = window.matchMedia('(max-width: 760px)');
	if (mq.addEventListener) mq.addEventListener('change', fitNarrow);
	var wasOpen = false; try { wasOpen = localStorage.getItem(OPEN_KEY) === '1'; } catch (e) {}
	if (wasOpen) setOpen(true, true); else btn.setAttribute('aria-pressed', 'false');
}
// An Amazon link shown as a cart mark + a few words about the item(s), not a raw URL (owner 2026-11-24). null = not an Amazon link.
// Cart link (mam-amazon / amazon_cart_link): the list title rides in the URL fragment (server/modules/amazon/amazon.js titleSlug); without one, the item count.
// Product link: the name slug before /dp/<ASIN>, else the ASIN.
function amazonLinkInfo(u) {
	var url; try { url = new URL(u); } catch (e) { return null; }
	if (!/(^|\.)amazon\.[a-z.]{2,6}$/.test(url.hostname) && url.hostname !== 'a.co') return null;
	var words = function (t) { try { t = decodeURIComponent(t); } catch (e) {} t = t.replace(/[-_+]+/g, ' ').trim(); return t.length > 32 ? t.slice(0, 31).trim() + '\u2026' : t; };
	if (/\/gp\/aws\/cart\/add\.html$/.test(url.pathname)) {
		var n = (url.search.match(/[?&]ASIN\.\d+=/g) || []).length, t = words(url.hash.slice(1));
		return { cart: true, desc: (t || 'Cart') + ' (' + n + (n === 1 ? ' item)' : ' items)') };
	}
	var m = url.pathname.match(/^(?:\/([^\/]+))?\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:[\/?]|$)/);
	if (m) return { cart: false, desc: (m[1] && words(m[1])) || m[2] };
	return { cart: false, desc: 'Amazon' };
}
function amazonIcon() { // a plain shopping cart in the text colour, drawn here (no image file, nobody's mark: owner 2026-12-23)
	var s = el('span', 'bp-amz-ico');
	s.innerHTML = '<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 3.5h2.2l2 8.6h8.1l1.7-6.1H5.6"/><circle cx="7.6" cy="15.6" r="1.2"/><circle cx="13.9" cy="15.6" r="1.2"/></svg>';
	return s;
}
