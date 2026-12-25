import { el, isNarrow, toast } from './core.js';
import { setTodoSplitMode, splitMode } from './panes.js';
// On-screen keys the phone keyboard lacks (arrows, esc, tab, ^C) — essential for
// the Claude prompt / TUI on mobile. Injects keydown into the same-origin xterm;
// keyCode must be force-overridden (the KeyboardEvent init dict yields keyCode 0).
export function sendTermKey(ifr, key, code, keyCode, ctrl) {
	var doc, win;
	try { doc = ifr.contentDocument; win = ifr.contentWindow; } catch (e) { return; }
	if (!doc || !win || !win.KeyboardEvent) { return; }
	var ta = doc.querySelector('.xterm-helper-textarea') || doc.querySelector('.xterm textarea');
	if (!ta) { return; }
	var ev = new win.KeyboardEvent('keydown', { key: key, code: code, ctrlKey: !!ctrl, bubbles: true, cancelable: true });
	try {
		Object.defineProperty(ev, 'keyCode', { get: function () { return keyCode; } });
		Object.defineProperty(ev, 'which', { get: function () { return keyCode; } });
	} catch (e) {}
	ta.dispatchEvent(ev);
}
// The live xterm Terminal instance inside the (same-origin) ttyd iframe. ttyd
// exposes it as window.term; fall back to scanning the iframe window for an
// xterm-shaped object. Returns null when unreachable (e.g. iframe still loading).
export function xtermOf(ifr) {
	try {
		var cw = ifr && ifr.contentWindow; if (!cw) return null;
		var t = cw.term;
		if (!t || !t.buffer) {
			var ks = Object.keys(cw);
			for (var i = 0; i < ks.length && !t; i++) { var o = cw[ks[i]]; if (o && typeof o === 'object' && o.buffer && o.buffer.active && typeof o.cols === 'number') t = o; }
		}
		return (t && t.buffer && t.buffer.active) ? t : null;
	} catch (e) { return null; }
}
// The whole xterm buffer (scrollback + screen) as text, soft-wrapped rows rejoined into logical lines; '' when unreachable.
// Read in the browser, so it works where the server-side claw/buffer can't (the member's sandbox).
export function termAllText(ifr) {
	var t = xtermOf(ifr); if (!t) return '';
	try {
		var b = t.buffer.active, lines = [];
		for (var y = 0; y < b.length; y++) {
			var l = b.getLine(y), s = l ? l.translateToString(false) : '';
			if (l && l.isWrapped && lines.length) lines[lines.length - 1] += s; else lines.push(s);
		}
		return lines.join('\n');
	} catch (e) { return ''; }
}
// The text the user has HIGHLIGHTED in the terminal, or '' if none. xterm tracks
// its own selection model (with rendererType=canvas the glyphs live on a canvas,
// not the DOM, so window.getSelection() can't see it — but term.getSelection() can).
function termSelection(ifr) {
	var t = xtermOf(ifr);
	try { return (t && t.hasSelection && t.hasSelection()) ? (t.getSelection() || '') : ''; } catch (e) { return ''; }
}
// Best-effort read of the terminal's current (unsubmitted) input draft, for the
// ✏️ quick-type box. Reads xterm's buffer if ttyd exposes the Terminal object.
// Returns '' when it can't read (e.g. ttyd hides the instance) — the box just
// opens empty then, and the send path knows there's nothing to clear.
export function readTermInput(ifr) {
	try {
		var t = xtermOf(ifr);
		if (!t) return '';
		var b = t.buffer.active, yy;
		function row(y) { return b.getLine(y); }
		function raw(y) { var l = row(y); return l ? l.translateToString(true) : ''; }
		var cur = b.baseY + b.cursorY, maxY = b.baseY + ((t.rows || 1) - 1);
		// claude ≥2.1 draws a BOXLESS prompt: the draft sits between two full-width
		// ─ rule rows, marker "❯ " (❯ + NBSP), continuations indented 2 (verified
		// live 2026-07-19; the old ╭─╮ rounded box is gone, and the fleet
		// auto-updates the CLI on session create, so only this style matters).
		// Anchor on the CURSOR row: the nearest rule above and below bound the
		// draft, so claude's OTHER ─ separators in the scrollback can't confuse it.
		function isRule(y) { var s = raw(y).trim(); return s.length >= 3 && /^[─━═╌╍-]+$/.test(s); }
		var top = -1, bot = -1;
		for (yy = cur; yy >= 0 && yy > cur - 60; yy--) { if (isRule(yy)) { top = yy; break; } }
		for (yy = cur; yy <= maxY && yy < cur + 60; yy++) { if (isRule(yy)) { bot = yy; break; } }
		var lines = [];
		if (top >= 0 && bot > top && cur > top && cur < bot) {
			// Rebuild LOGICAL lines: an isWrapped row continues the row above (xterm
			// soft wrap), NOT a user newline — rejoin those without '\n'. Untrimmed
			// reads keep the space a wrap boundary would otherwise eat; finished
			// lines are right-trimmed after assembly.
			for (yy = top + 1; yy < bot; yy++) {
				var l = row(yy), s = l ? l.translateToString(false) : '';
				if (l && l.isWrapped && lines.length) { lines[lines.length - 1] += s; }
				else { lines.push(s); }
			}
			lines = lines.map(function (s2, i2) {
				s2 = s2.replace(/\s+$/, '');
				return i2 === 0 ? s2 : s2.replace(/^ {1,2}/, ''); // dedent the 2-col continuation indent (under "❯ ")
			});
		} else {
			lines.push(raw(cur)); // no rules found (unexpected UI) → cursor line only
		}
		while (lines.length && lines[0].trim() === '') lines.shift();          // drop blank padding rows
		while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
		var out = lines.join('\n');
		out = out.replace(/^[\s>›»❯•·❯❱]+/, '');   // leading whitespace/NBSP + any prompt marker(s), first line only
		out = out.replace(/[^\S\n]+$/gm, '');      // trim trailing whitespace per line
		// An EMPTY input paints a placeholder suggestion on the prompt row, and a
		// cell read can't tell it from typed text — recognize the known families.
		// This guard is SAFETY-relevant: the send path clears one line per line
		// read here, and must never count a phantom draft.
		if (out.indexOf('\n') === -1 && (/^Try "[^"]*("|…|\.\.\.)?$/.test(out) || /^\? for shortcuts$/.test(out))) return '';
		return out;
	} catch (e) { return ''; }
}

// Type a deep-linked prompt into a just-embedded terminal: wait for xterm's input to exist, give
// claude time to boot (longer on a brand-new session), then clear the line, paste, Enter.
export function deliverAsk(ifr, text, fresh) {
	var t0 = Date.now();
	// the answer comes in the terminal pane: show it (a narrow screen shows one pane at a time; a maximized ToDo pane hides it)
	try { var sp = ifr.closest('.td-split'); if (sp) { if (isNarrow()) setTodoSplitMode(sp, 'session'); else if (splitMode(sp) === 'body') setTodoSplitMode(sp, 'split'); } } catch (e) {}
	(function wait() {
		var ta = null;
		try { ta = ifr.contentDocument && ifr.contentDocument.querySelector('.xterm-helper-textarea'); } catch (e) {}
		if (!ta) {
			if (Date.now() - t0 < 90000) return setTimeout(wait, 500);
			try { navigator.clipboard.writeText(text).catch(function () {}); } catch (e) {}
			return toast('Terminal not ready — the prompt is on your clipboard', true);
		}
		setTimeout(function () {
			sendTermKey(ifr, 'u', 'KeyU', 85, true);
			injectTermText(ifr, text);
			setTimeout(function () { sendTermKey(ifr, 'Enter', 'Enter', 13, false); }, 150);
			toast('prompt sent to the session');
		}, fresh ? 12000 : 2000);
	})();
}
export function injectTermText(ifr, text) {
	// Hand the text to xterm.js as a synthetic paste; if the browser refuses
	// (DataTransfer/ClipboardEvent quirks), fall back to the user's clipboard.
	try {
		var doc = ifr.contentDocument;
		var ta = doc && doc.querySelector('.xterm-helper-textarea, textarea');
		if (ta) {
			var dt = new DataTransfer(); dt.setData('text/plain', text);
			var ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
			ta.focus(); ta.dispatchEvent(ev);
			return true;
		}
	} catch (e) {}
	// Couldn't reach xterm's input (e.g. mid-reconnect) — stash on the clipboard as
	// a backstop so nothing is lost. The caller decides what to tell the user.
	try { navigator.clipboard.writeText(text).catch(function () {}); } catch (e) {}
	return false;
}
// Show captured terminal text: any URLs as tappable links (+ per-link copy),
// and the full text in a selectable field (selection works here even though it
// doesn't in the ttyd terminal, especially on mobile).
// linksOnly (the 🔗 button): just the tappable link list, newest first, no
// textarea — the direct answer to "claude printed a URL I can't click" (the
// claw xterm can't activate links itself: tmux strips OSC 8 for it and ttyd
// 1.7.4 has no linkHandler, so in the browser pane links are styled-but-dead).
export function showTermCapture(text, ifr) { // the ⧉ history as text, to select and copy from; ifr = the terminal it belongs to (focus goes back there)
	var ov = el('div', 'bp-modal-ov'), modal = el('div', 'bp-modal');
	var head = el('div', 'bp-modal-head'); head.appendChild(el('span', 'bp-modal-title', 'Terminal text'));
	var x = el('button', 'bp-modal-x', '✕'); head.appendChild(x); modal.appendChild(head);
	var ta = el('textarea', 'bp-copy-ta'); ta.value = text; ta.readOnly = true; modal.appendChild(ta);
	ov.appendChild(modal); document.body.appendChild(ov);
	if (ta) ta.scrollTop = ta.scrollHeight; // start at the bottom — the newest terminal output
	// The modal takes the focus: with the focus left in the terminal frame, Esc (and every other key) went to the terminal and the modal
	// stayed open. Closing gives the focus back to the terminal.
	try { ta.focus({ preventScroll: true }); } catch (e) {}
	function close() {
		document.removeEventListener('keydown', onKey, true); ov.remove();
		if (ifr && document.body.contains(ifr)) { try { ifr.contentWindow.focus(); var xt = ifr.contentDocument.querySelector('.xterm-helper-textarea, textarea'); if (xt) xt.focus(); } catch (e) {} }
	}
	function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); close(); } }
	document.addEventListener('keydown', onKey, true); // Esc closes the modal
	x.addEventListener('click', close); ov.addEventListener('mousedown', function (e) { if (e.target === ov) close(); });
}
