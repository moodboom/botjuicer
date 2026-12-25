/* Phone-keyboard input for the embedded terminal (classic script, inlined into the SPA shell before app.js).
 *
 * xterm.js reads a phone keyboard through a hidden textarea and guesses what was typed by comparing the
 * textarea's text before and after. When the keyboard REPLACES text - autocorrect, or a tap on a suggestion -
 * that guess is wrong: xterm sends the whole textarea again (or the whole new word on top of the letters
 * already typed), so the prompt fills with doubled, interleaved text (seen on a phone).
 *
 * Here the textarea is the single source of truth on touch devices: every change to it is turned into
 * "backspace over what differs, then type the new tail", which is correct for inserts, deletes and
 * replacements alike. xterm keeps handling the keys that are not text (Enter, Tab, Esc, arrows, Ctrl chords,
 * the on-screen key bar), and never sees the text events.
 */
(function (root) {
	'use strict';
	var DEL = '\x7f';

	function codePoints(s) { return Array.from(s).length; }

	// What to send so a line that shows `before` shows `after`: `del` backspaces, then `ins`.
	function diff(before, after) {
		var n = Math.min(before.length, after.length), p = 0;
		while (p < n && before.charCodeAt(p) === after.charCodeAt(p)) p++;
		// never split a surrogate pair: back up if the shared prefix ends on a high surrogate
		if (p > 0) { var c = before.charCodeAt(p - 1); if (c >= 0xD800 && c <= 0xDBFF) p--; }
		return { del: codePoints(before.slice(p)), ins: after.slice(p) };
	}

	function isText(e) { return typeof e.key === 'string' && e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey; }
	function isIme(e) { return e.keyCode === 229 || e.key === 'Unidentified' || e.key === 'Process' || e.isComposing; }

	// win: the terminal frame's window; ta: xterm's helper textarea; send(data): write to the terminal.
	// Returns a detach function.
	function attach(win, ta, send) {
		var base = null;      // textarea text captured just before the pending change (beforeinput)
		var last = '';        // textarea text after our last handled change (fallback when beforeinput is missing)
		var composing = false;
		var MAX = 1024;       // start the textarea over once it holds this much and no word is being composed

		function reset() { base = null; last = ''; if (ta.value) ta.value = ''; }
		function mine(e) { return e.target === ta; }
		function hide(e) { e.stopImmediatePropagation(); }

		function onKey(e) {
			if (!mine(e)) return;
			if (isIme(e) || isText(e)) { hide(e); return; }                  // text: the textarea change is what counts
			if (e.key === 'Backspace' && ta.value) { hide(e); return; }       // deletes in the textarea -> an input event
			if (e.type === 'keydown') reset();                                 // any other key goes to xterm; our text model no longer holds
		}
		function onBeforeInput(e) { if (!mine(e)) return; hide(e); base = ta.value; }
		function onInput(e) {
			if (!mine(e)) return;
			hide(e);
			var before = base !== null ? base : last, after = ta.value;
			base = null;
			var nl = after.indexOf('\n');
			if (nl >= 0) {                                                      // a keyboard that sends Enter as text
				var d0 = diff(before, after.slice(0, nl));
				send(new Array(d0.del + 1).join(DEL) + d0.ins + '\r');
				reset();
				return;
			}
			var d = diff(before, after);
			if (d.del || d.ins) send(new Array(d.del + 1).join(DEL) + d.ins);
			last = after;
			if (!composing && after.length > MAX) reset();
		}
		function onComp(e) {
			if (!mine(e)) return;
			hide(e);
			composing = e.type !== 'compositionend';
		}
		function onReset(e) { if (mine(e)) reset(); }

		var keys = ['keydown', 'keypress', 'keyup'], comps = ['compositionstart', 'compositionupdate', 'compositionend'], i;
		// capture on the WINDOW: xterm's own listeners sit on the textarea, and only an ancestor's capture phase runs before them
		for (i = 0; i < keys.length; i++) win.addEventListener(keys[i], onKey, true);
		for (i = 0; i < comps.length; i++) win.addEventListener(comps[i], onComp, true);
		win.addEventListener('beforeinput', onBeforeInput, true);
		win.addEventListener('input', onInput, true);
		win.addEventListener('paste', onReset, true);   // a paste (ours or the member's) goes through xterm
		win.addEventListener('blur', onReset, true);
		return function detach() {
			for (i = 0; i < keys.length; i++) win.removeEventListener(keys[i], onKey, true);
			for (i = 0; i < comps.length; i++) win.removeEventListener(comps[i], onComp, true);
			win.removeEventListener('beforeinput', onBeforeInput, true);
			win.removeEventListener('input', onInput, true);
			win.removeEventListener('paste', onReset, true);
			win.removeEventListener('blur', onReset, true);
		};
	}

	root.BPTermInput = { diff: diff, attach: attach };
})(typeof window !== 'undefined' ? window : this);
