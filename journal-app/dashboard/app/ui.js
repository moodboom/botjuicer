import { el, toast } from './core.js';
// ---- toolbar overflow (2026-10-07) ---------------------------------------
// Every toolbar — the page heads, the terminal + chat key bars, the RTE
// toolbar, the ToDo.txt bar — is ONE non-wrapping, non-scrolling row that is
// never clipped: whatever can't fit at the current width moves, rightmost
// first, into a ⋯ dropdown at the far right. The ⋯ exists only while
// something is in it. Nodes MOVE (listeners, ids, state intact) and return to
// their exact slot (a comment placeholder) when room comes back. Re-fits on
// the bar's resize and on any mutation inside it (buttons appear/hide, status
// text changes, slots fill). `.bp-ovf-group` children are transparent
// containers whose children are the items (nests); `.bp-ovf-keep` never
// leaves the bar (titles). The menu is position:fixed so the bar's own
// overflow:hidden can't clip it, and it stays a CHILD of the bar so
// self-locating buttons (⤢ → closest('.td-pane')) keep working from inside.
// A click inside the terminal iframe never reaches this document, so a menu that closes on an outside click must also hear the frames.
// The window's blur covers a frame that takes the focus; the frame's own mousedown covers one that already has it. Returns the remover.
export function outsideFrames(fn) {
	var ws = [window], fs = document.querySelectorAll('iframe'), i;
	window.addEventListener('blur', fn);
	for (i = 0; i < fs.length; i++) { try { fs[i].contentWindow.addEventListener('mousedown', fn, true); ws.push(fs[i].contentWindow); } catch (e) {} }
	return function () { window.removeEventListener('blur', fn); for (var k = 1; k < ws.length; k++) { try { ws[k].removeEventListener('mousedown', fn, true); } catch (e) {} } };
}
var ovfOpen = null, ovfFrames = null; // the one open ⋯ menu
function ovfClose() { if (ovfFrames) { ovfFrames(); ovfFrames = null; } if (ovfOpen) { ovfOpen.hidden = true; ovfOpen = null; } }
document.addEventListener('click', function (e) { if (ovfOpen && !ovfOpen.contains(e.target)) ovfClose(); });
document.addEventListener('keydown', function (e) { if (e.key === 'Escape') ovfClose(); });
window.addEventListener('resize', ovfClose);
window.addEventListener('scroll', function (e) { if (ovfOpen && !ovfOpen.contains(e.target)) ovfClose(); }, true);
export function bpOverflow(bar, btnClass) {
	if (bar._ovf) return bar._ovf;
	var btn = el('button', 'bp-ovf-btn' + (btnClass ? ' ' + btnClass : ''), '⋯'); btn.type = 'button'; btn.title = 'More — the tools that don’t fit at this width';
	var menu = el('div', 'bp-ovf-menu'); menu.hidden = true;
	var moved = []; // [{ node, ph }] in move order (rightmost first)
	btn.addEventListener('mousedown', function (e) { e.preventDefault(); }); // keep the editor's focus + caret
	btn.addEventListener('click', function (e) {
		e.stopPropagation();
		if (!menu.hidden) { ovfClose(); return; }
		ovfClose(); menu.hidden = false; ovfOpen = menu; ovfFrames = outsideFrames(ovfClose);
		var r = btn.getBoundingClientRect(), vw = document.documentElement.clientWidth, vh = window.innerHeight; // clientWidth: innerWidth counts a vertical scrollbar, fixed right: does not
		menu.style.right = Math.max(4, vw - r.right) + 'px';
		var below = r.bottom + 4 + menu.offsetHeight <= vh || r.top < vh / 2; // footers (key bars) open upward
		menu.style.top = below ? (r.bottom + 4) + 'px' : 'auto';
		menu.style.bottom = below ? 'auto' : (vh - r.top + 4) + 'px';
	});
	menu.addEventListener('click', function (e) { if (e.target.closest('button, a')) ovfClose(); }); // selects/checkboxes keep it open
	function items(root, out) { // the bar's items in DOM (= visual) order, groups flattened
		Array.prototype.forEach.call(root.children, function (c) {
			if (c === btn || c === menu) return;
			if (c.classList.contains('bp-ovf-group')) items(c, out); else out.push(c);
		});
		return out;
	}
	function shown(n) { return n.offsetWidth > 0 || n.offsetHeight > 0; } // display:none items are never moved
	function overflows() { return bar.scrollWidth > bar.clientWidth + 1; }
	function restoreAll() {
		while (moved.length) { var m = moved.pop(); m.ph.parentNode.insertBefore(m.node, m.ph); m.ph.parentNode.removeChild(m.ph); }
	}
	var fitting = false, wasConnected = false;
	function fit() {
		if (fitting) return;
		if (!bar.isConnected) { if (wasConnected) { mo.disconnect(); ro.disconnect(); } return; } // bar re-rendered away → let it go
		wasConnected = true; fitting = true;
		// A re-fit takes every overflowed item out of the menu and puts it back, and a node that moves loses the focus: a field in the menu that the
		// member is typing in (the calendar's find at phone width) was blurred by the first letter, and the next letters ran as shortcuts.
		// The focused node inside this bar gets the focus back, with its caret and selection; focus outside the bar is never touched.
		var act = document.activeElement, sel = null; if (act && (act === document.body || !bar.contains(act))) act = null;
		if (act) { try { if (typeof act.selectionStart === 'number') sel = [act.selectionStart, act.selectionEnd, act.selectionDirection]; } catch (e) {} }
		restoreAll();
		if (btn.parentNode !== bar || btn.nextSibling !== menu || menu.nextSibling) { bar.appendChild(btn); bar.appendChild(menu); } // ⋯ + menu stay the bar's tail
		btn.style.display = 'none';
		if (bar.clientWidth > 0 && overflows()) {
			btn.style.display = ''; // measure WITH the ⋯ in place
			var list = items(bar, []).filter(function (n) { return shown(n) && !n.classList.contains('bp-ovf-keep'); });
			while (overflows() && list.length) {
				var n = list.pop(), ph = document.createComment('ovf');
				n.parentNode.insertBefore(ph, n);
				menu.insertBefore(n, menu.firstChild); // menu reads top→bottom in bar order
				moved.push({ node: n, ph: ph });
			}
			if (!moved.length) btn.style.display = 'none';
		}
		if (!moved.length && ovfOpen === menu) ovfClose();
		if (act && act.isConnected && document.activeElement !== act) {
			try { act.focus({ preventScroll: true }); if (sel && document.activeElement === act) act.setSelectionRange(sel[0], sel[1], sel[2] || 'none'); } catch (e) {}
		}
		mo.takeRecords(); // drop the mutations fit itself just made (and those of a focus handler the line above ran: no second round)
		fitting = false;
	}
	// Both observers call fit() synchronously: a MutationObserver already batches a
	// task's records into one callback, and ResizeObserver runs inside the frame
	// (deeper-than-target layout changes are allowed there) — so the row is never
	// painted clipped, not even for one frame.
	var mo = new MutationObserver(fit);
	mo.observe(bar, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'hidden', 'class', 'disabled'], characterData: true });
	var ro = new ResizeObserver(fit); ro.observe(bar);
	bar.appendChild(btn); bar.appendChild(menu);
	bar._ovf = { fit: fit, restore: restoreAll }; // restore: put moved items back before rebuilding some of them (the next fit moves them again)
	return bar._ovf;
}

export function copyText(t) {
	if (navigator.clipboard && navigator.clipboard.writeText) {
		navigator.clipboard.writeText(t).then(function () { toast('copied'); }, function () { showCopyFallback(t); });
	} else { showCopyFallback(t); }
}
// Fallback when navigator.clipboard is blocked: show the text in a selected,
// read-only field so the user can copy it manually (long-press on mobile).
export function showCopyFallback(text) {
	var ov = el('div', 'bp-modal-ov');
	var modal = el('div', 'bp-modal');
	var head = el('div', 'bp-modal-head');
	head.appendChild(el('span', 'bp-modal-title', 'Copy this'));
	var x = el('button', 'bp-modal-x', '✕'); head.appendChild(x);
	modal.appendChild(head);
	var ta = el('textarea', 'bp-copy-ta'); ta.value = text; ta.readOnly = true;
	modal.appendChild(ta);
	ov.appendChild(modal); document.body.appendChild(ov);
	ta.focus(); ta.select();
	function close() { document.removeEventListener('keydown', onKey, true); ov.remove(); }
	function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); close(); } }
	document.addEventListener('keydown', onKey, true); // Esc closes the modal
	x.addEventListener('click', close);
	ov.addEventListener('mousedown', function (e) { if (e.target === ov) close(); });
}
// App-native confirm / prompt (no browser-default dialogs). Promise-based:
// bpConfirm → true/false; bpPrompt → the entered string, or null on cancel.
export function bpAsk(o) {
	return new Promise(function (resolve) {
		var ov = el('div', 'bp-modal-ov'), modal = el('div', 'bp-modal bp-ask');
		var head = el('div', 'bp-modal-head'); head.appendChild(el('span', 'bp-modal-title', o.title || 'Confirm'));
		var x = el('button', 'bp-modal-x', '✕'); head.appendChild(x); modal.appendChild(head);
		if (o.body) { modal.appendChild(el('div', 'bp-ask-body', o.body)); } // CSS white-space:pre-wrap renders \n
		var input = null;
		if (o.input) {
			input = el('input', 'bp-ask-input'); input.type = o.inputType || 'text'; input.value = o.value || ''; if (o.placeholder) input.placeholder = o.placeholder;
			input.setAttribute('autocapitalize', 'off'); input.setAttribute('autocorrect', 'off'); input.spellcheck = false;
			modal.appendChild(input);
		}
		// Optional checkbox rider (o.check = label). With it, OK resolves
		// { ok:true, check:bool } instead of true; cancel still resolves false.
		var check = null;
		if (o.check) {
			var cl = el('label', 'bp-ask-check');
			check = el('input'); check.type = 'checkbox'; check.checked = !!o.checked;
			// Text in its own shrinkable span: as a bare text node inside the flex label a
			// long caption (the "browser will refuse" note) ran off the modal unreadably.
			cl.appendChild(check); cl.appendChild(el('span', 'bp-ask-check-text', o.check));
			modal.appendChild(cl);
		}
		// Optional select rider (o.select = { label, options: [[value,label],…],
		// value, decorate }). OK resolves { ok:true, select:value } (+ check when
		// both riders are present); decorate(sel) lets the caller post-process the
		// element (e.g. decorateModelOptions greying out maxed model tiers).
		var pick = null;
		if (o.select) {
			var pl = el('label', 'bp-ask-select');
			pl.appendChild(document.createTextNode(o.select.label || ''));
			pick = el('select');
			(o.select.options || []).forEach(function (m) {
				var op = el('option', null, m[1]); op.value = m[0]; pick.appendChild(op);
			});
			if (o.select.value != null) pick.value = o.select.value;
			if (o.select.decorate) o.select.decorate(pick);
			pl.appendChild(pick);
			modal.appendChild(pl);
		}
		var acts = el('div', 'bp-ask-acts');
		var cancel = el('button', 'bp-ask-btn', o.cancelLabel || 'Cancel');
		var ok = el('button', 'bp-ask-btn bp-ask-ok' + (o.danger ? ' danger' : ''), o.okLabel || 'OK');
		if (!o.noCancel) acts.appendChild(cancel); // noCancel: an information box with the one button
		// Optional second action (o.altLabel, o.altDanger): resolves { ok:true, alt:true } (+ the riders), for a modal that offers two ways to go on.
		var alt = null;
		if (o.altLabel) { alt = el('button', 'bp-ask-btn bp-ask-alt' + (o.altDanger ? ' danger' : ''), o.altLabel); acts.appendChild(alt); alt.addEventListener('click', function () { var r = { ok: true, alt: true }; if (check) r.check = check.checked; if (pick) r.select = pick.value; done(r); }); }
		acts.appendChild(ok); modal.appendChild(acts);
		ov.appendChild(modal); document.body.appendChild(ov);
		var no = o.input ? null : false;
		function done(v) { document.removeEventListener('keydown', onKey, true); ov.remove(); resolve(v); }
		// Shift held on OK (click or Enter) resolves { ok:true, shift:true } instead of
		// true, so a caller can offer a modifier variant INSIDE the modal (🛑: stop now).
		function yes(e) {
			var shift = !!(e && e.shiftKey);
			if (o.input) return done(input ? input.value.trim() : '');
			if (!check && !pick && !shift) return done(true);
			var r = { ok: true };
			if (check) r.check = check.checked;
			if (pick) r.select = pick.value;
			if (shift) r.shift = true;
			done(r);
		}
		// o.deliberate: a question the member did NOT ask for (a link opened the page with it: nav.js deepLink). Saying yes then takes a
		// deliberate click on the button: Enter never confirms (a key still held or pressed again from the page before must not), the focus
		// starts on Cancel, the button is dead for the first moment the dialog is up (a click already under way lands on nothing), and
		// while the text is longer than the box it stays dead until the text has been scrolled to its end.
		var armed = !o.deliberate, bodyEl = modal.querySelector('.bp-ask-body');
		function readAll() { return !bodyEl || bodyEl.scrollHeight - bodyEl.clientHeight - bodyEl.scrollTop < 4; }
		function arm() { if (!armed && Date.now() - shown >= 900 && readAll()) { armed = true; ok.disabled = false; ok.title = ''; } }
		var shown = Date.now();
		if (o.deliberate) {
			ok.disabled = true; ok.title = 'Read the whole text first';
			setTimeout(arm, 950);
			if (bodyEl) bodyEl.addEventListener('scroll', arm);
		}
		function onKey(e) {
			if (e.key === 'Escape') { e.preventDefault(); done(no); }
			else if (e.key === 'Enter' && o.deliberate) { if (document.activeElement !== ok || !armed) { e.preventDefault(); if (document.activeElement === cancel) done(no); } } // Enter on the focused, armed button is the button's own click
			else if (e.key === 'Enter' && (o.input || (document.activeElement !== cancel && document.activeElement !== alt))) { e.preventDefault(); yes(e); }
		}
		x.addEventListener('click', function () { done(no); });
		cancel.addEventListener('click', function () { done(no); });
		ok.addEventListener('click', function (e) { if (armed) yes(e); });
		ov.addEventListener('mousedown', function (e) { if (e.target === ov) done(no); });
		document.addEventListener('keydown', onKey, true);
		if (input) { input.focus(); input.select(); } else if (o.deliberate) { cancel.focus(); } else { ok.focus(); }
	});
}
export function bpConfirm(body, o) { o = o || {}; return bpAsk({ title: o.title || 'Confirm', body: body, okLabel: o.okLabel, danger: o.danger, deliberate: o.deliberate }); }
export function bpPrompt(body, value, o) { o = o || {}; return bpAsk({ title: o.title || '', body: body, input: true, value: value || '', okLabel: o.okLabel }); }
// One small modal (position:fixed over the page, Esc and a click outside close it; only the topmost one hears Esc / Enter, so a confirm opened from
// a popup closes alone). m.modal is where the caller adds its rows; m.onEnter runs on Enter in a text input.
export function calModal(title, cls) {
	var ov = el('div', 'bp-modal-ov'), modal = el('div', 'bp-modal ' + cls), m = { ov: ov, modal: modal, onEnter: null };
	var head = el('div', 'bp-modal-head'); head.appendChild(el('span', 'bp-modal-title', title));
	var x = el('button', 'bp-modal-x', '✕'); x.type = 'button'; head.appendChild(x); modal.appendChild(head);
	function topmost() { var all = document.querySelectorAll('.bp-modal-ov'); return all[all.length - 1] === ov; }
	function onKey(e) {
		if (!topmost()) return;
		if (e.key === 'Escape') { e.preventDefault(); m.close(); }
		else if (e.key === 'Enter' && m.onEnter && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') { e.preventDefault(); m.onEnter(); }
	}
	m.close = function () { document.removeEventListener('keydown', onKey, true); ov.remove(); };
	x.addEventListener('click', function () { m.close(); }); // m.close may be wrapped by the caller (calPickDay)
	ov.addEventListener('mousedown', function (e) { if (e.target === ov) m.close(); });
	document.addEventListener('keydown', onKey, true);
	ov.appendChild(modal); document.body.appendChild(ov);
	return m;
}
// ---- bpWait: a centered progress card for slow multi-step actions (the 🛑 flows —
// a compact of a long chat is a 1-2 min haiku turn; a project checkpoint is longer).
// Non-blocking (no backdrop, clicks pass through around it) so the terminal/chat
// stays usable; `set(text)` advances the stage, `done()` removes it. The spinning
// toolbar button alone was invisible on mobile (the one-row head scrolls).
export function bpWait(text) {
	var card = el('div', 'bp-wait'); card.appendChild(el('span', 'bp-navspin on'));
	var msg = el('span', 'bp-wait-msg', text); card.appendChild(msg);
	document.body.appendChild(card);
	return { set: function (t) { msg.textContent = t; }, done: function () { card.remove(); } };
}
// ---- "Also close this browser tab" rider for the 🛑 modals (project session + todo
// chat). A script may only close a tab it opened itself (window.opener set) or one
// whose history holds a single page — anything else makes window.close() a silent
// no-op, so if we're still here a beat later, say so instead of leaving the user
// waiting on a tab that never goes.
export function closeThisTab() {
	try { window.close(); } catch (e) { /* fall through to the toast */ }
	setTimeout(function () {
		Array.prototype.forEach.call(document.querySelectorAll('.bp-wait'), function (c) { c.remove(); }); // the "Closing this tab…" card must not outlive a refused close
		toast('the browser kept this tab open (scripts may only close tabs they opened, or single-page tabs) — close it yourself');
	}, 400);
}
// Can this tab be closed by script? The journal is a single-URL app — switching
// projects/hosts/views never adds a history entry — so the answer is fixed at tab
// birth: a tab a script opened (window.opener), or one whose history is just this
// page (bookmark / new-tab / PWA launch). A tab that ARRIVED here (login redirect, a
// link from another page, a reused tab) carries extra entries and the browser will
// refuse, so the modal says so up front. Firefox is stricter still: only a
// script-opened tab, never the single-entry case.
export function tabClosable() { return !!window.opener || (history.length <= 1 && !/Firefox\//.test(navigator.userAgent)); }
// bpAsk rider fields: checked by default when the browser will honor the close,
// otherwise the label says so and the box starts unchecked.
export function closeTabRider() {
	var c = tabClosable();
	return { check: c ? 'Also close this browser tab' : 'Also close this browser tab — the browser will refuse: this tab arrived here from other pages (only a fresh bookmark/new-tab or PWA-opened journal tab can close itself)', checked: c };
}
export function paMenu(anchor, items) { // [[label, fn, danger]]; one at a time, closed by a click elsewhere, Esc, scroll or resize
	var old = document.querySelector('.bp-pa-menu'); if (old && old._off) old._off();
	var m = el('div', 'bp-ft-menu bp-pa-menu bp-subm'); m.setAttribute('role', 'menu');
	var offFrames = null;
	function off() { document.removeEventListener('pointerdown', onDown, true); document.removeEventListener('keydown', onKey, true); window.removeEventListener('scroll', onScroll, true); window.removeEventListener('resize', off); if (offFrames) offFrames(); m.remove(); }
	m._off = off;
	items.forEach(function (a) {
		var b = el('button', 'bp-ft-menu-item' + (a[2] ? ' danger' : ''), a[0]); b.type = 'button'; b.setAttribute('role', 'menuitem');
		b.addEventListener('click', function (e) { e.stopPropagation(); off(); a[1](); });
		m.appendChild(b);
	});
	document.body.appendChild(m);
	var r = anchor.getBoundingClientRect(), vw = document.documentElement.clientWidth, vh = window.innerHeight;
	m.style.right = Math.max(4, vw - r.right) + 'px';
	var below = r.bottom + 4 + m.offsetHeight <= vh || r.top < vh / 2;
	m.style.top = below ? (r.bottom + 4) + 'px' : 'auto'; m.style.bottom = below ? 'auto' : (vh - r.top + 4) + 'px';
	function onDown(e) { if (!m.contains(e.target) && !anchor.contains(e.target)) off(); }
	function onKey(e) {
		var bs = m.querySelectorAll('button'), i = Array.prototype.indexOf.call(bs, document.activeElement);
		if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); off(); try { anchor.focus({ preventScroll: true }); } catch (x) {} }
		else if (e.key === 'ArrowDown') { e.preventDefault(); bs[(i + 1) % bs.length].focus(); }
		else if (e.key === 'ArrowUp') { e.preventDefault(); bs[(i + bs.length - 1) % bs.length].focus(); }
	}
	function onScroll(e) { if (!m.contains(e.target)) off(); }
	document.addEventListener('pointerdown', onDown, true); document.addEventListener('keydown', onKey, true); window.addEventListener('scroll', onScroll, true); window.addEventListener('resize', off); offFrames = outsideFrames(off);
	m.querySelector('button').focus();
}
// A collapsible left-column section (2026-11-06): the label row toggles the body (its caret shows the state, persisted
// per device under `key`); `extra` is the right end of the label row for a small action. Returns { body, extra, setLabel }.
export function foldSection(parent, label, key, bodyCls, bodyId) {
	var collapsed = false; try { collapsed = localStorage.getItem(key) === '1'; } catch (e) {}
	var head = el('div', 'bp-sec-head bp-fold-head'), lab = el('div', 'bp-sec-label bp-fold-lab'), extra = el('span', 'bp-fold-extra'), body = el('div', bodyCls);
	lab.setAttribute('role', 'button'); lab.tabIndex = 0; if (bodyId) body.id = bodyId;
	head.appendChild(lab); head.appendChild(extra);
	function paint() { lab.textContent = label + (collapsed ? '  ▸' : '  ▾'); lab.setAttribute('aria-expanded', collapsed ? 'false' : 'true'); body.style.display = collapsed ? 'none' : ''; }
	function toggle() { collapsed = !collapsed; try { localStorage.setItem(key, collapsed ? '1' : '0'); } catch (e) {} paint(); }
	lab.addEventListener('click', toggle);
	lab.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
	paint(); parent.appendChild(head); parent.appendChild(body);
	return { body: body, extra: extra, setLabel: function (s) { label = s; paint(); } };
}
