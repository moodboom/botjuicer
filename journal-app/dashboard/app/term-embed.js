import { BP, api, el, set_pendingAsk, state, toast } from './core.js';
import { checkpointTaken, ckClicked } from './minds.js';
import { bpAsk, bpOverflow, bpWait, closeTabRider, closeThisTab } from './ui.js';
import { loadClaw, waitForClawGone } from './data.js';
import { bpTermModel, hostLacksCheckpoint, isFossSession, loadClawModel, rememberPaneSession, siblingOf, syncHarnessControls, updateTermLoginBanner } from './models.js';
import { deliverAsk, injectTermText, readTermInput, sendTermKey, showTermCapture, xtermOf } from './terminal.js';
import { filesPanels, selectInFiles, showFilesSide } from './files.js';
import { wireMic } from './voice.js';
import { openSwitcher, projectNameFor } from './shell.js';
import { askFor, showView } from './nav.js';
import { SHORTCUTS, keyMatches, keyOf, shortcutKey } from './shortcuts.js';
import { buildCalButton } from './calendar.js';
import { bpJumpFirstTodo, bpTodoSave, maxBtn } from './panes.js';
import { showProjectSettings } from './project-settings.js';
import { renderProjectClaw } from './project.js';
import { bpTermSeat, clawUrl, seatLabel, showBlankDiag, watchAttach } from './term-attach.js';
import { bpCtxLast, bpCtxPaint, watchSocket, watchUpdating } from './term-watch.js';
import { uploadFile } from './upload.js';
// (The project pane renders the session via renderProjectClaw, host-scoped.)
// ttyd ships xterm.js 4.x, which has NO touch scrolling — a finger swipe on the
// terminal does nothing on mobile. Bridge it: translate vertical touch-drags on
// the same-origin terminal iframe into wheel events on .xterm-screen. With tmux
// `mouse on` those drive copy-mode scrollback exactly like a desktop mouse wheel.
// (Verified end-to-end: synthetic wheel-up → tmux enters copy-mode and scrolls.)
function wireTermTouchScroll(ifr) {
	ifr.addEventListener('load', function () {
		var doc, win;
		try { doc = ifr.contentDocument; win = ifr.contentWindow; } catch (e) { return; } // cross-origin: bail
		if (!doc || !win || !win.WheelEvent) { return; }
		// Suppress the browser's own touch gestures inside the frame too, so a
		// vertical swipe can't trigger pull-to-refresh / overscroll-reload.
		try {
			[doc.documentElement, doc.body].forEach(function (n) {
				if (n) { n.style.overscrollBehavior = 'none'; n.style.touchAction = 'none'; }
			});
		} catch (e) {}
		var STEP = 16, accum = 0, lastY = null; // px of finger travel per wheel notch
		// The wheel carries the FINGER's position (2026-09-19). xterm reports a wheel to
		// the app at the CELL under the event; with no coordinates that is cell 1,1.
		// Claude Code sessions never cared (tmux itself turns the wheel into copy-mode
		// scrollback, position-blind), but OpenCode enables mouse tracking, so tmux
		// forwards the wheel to it — at row 1, its header — and nothing scrolled on the
		// phone. Over the message area it scrolls like a desktop wheel.
		function wheel(up, x, y) {
			var tgt = doc.querySelector('.xterm-screen') || doc.querySelector('.xterm');
			if (tgt) { tgt.dispatchEvent(new win.WheelEvent('wheel', { deltaY: up ? -120 : 120, deltaMode: 0, clientX: x || 0, clientY: y || 0, bubbles: true, cancelable: true })); }
		}
		doc.addEventListener('touchstart', function (e) {
			if (e.touches.length !== 1) { lastY = null; return; }
			lastY = e.touches[0].clientY; accum = 0;
		}, { passive: true });
		doc.addEventListener('touchmove', function (e) {
			if (lastY === null || e.touches.length !== 1) { return; }
			e.preventDefault(); // we own this swipe — keep it from reloading the page
			var y = e.touches[0].clientY, x = e.touches[0].clientX;
			accum += (y - lastY); lastY = y; // finger down (y grows) => scroll to older
			while (accum >= STEP) { wheel(true, x, y); accum -= STEP; }   // drag down => wheel up => older
			while (accum <= -STEP) { wheel(false, x, y); accum += STEP; } // drag up   => wheel down => newer
		}, { passive: false });
		doc.addEventListener('touchend', function () { lastY = null; }, { passive: true });
	});
}
function buildTermKeys(ifr) {
	var bar = el('div', 'term-keys');
	// esc · tab · ^C are returned as bar.tailKeys: embedTerminal puts them at the END of the row's show-if-possible group (after
	// 🔗 ⧉ 🩺), so they are the first to drop into the ⋯ overflow; the arrows stay on the bar's left.
	function key(k) { // [label, key, code, keyCode, ctrl]
		var b = el('button', 'term-key term-key-touch', k[0]); // hidden on mouse devices (app.css)
		// pointerdown + preventDefault: fire immediately and keep the terminal
		// focused so the phone keyboard doesn't dismiss.
		b.addEventListener('pointerdown', function (e) { e.preventDefault(); sendTermKey(ifr, k[1], k[2], k[3], k[4]); });
		return b;
	}
	bar.tailKeys = [['esc', 'Escape', 'Escape', 27, false], ['tab', 'Tab', 'Tab', 9, false], ['^C', 'c', 'KeyC', 67, true]].map(key);
	[['←', 'ArrowLeft', 'ArrowLeft', 37, false], ['↑', 'ArrowUp', 'ArrowUp', 38, false],
		['↓', 'ArrowDown', 'ArrowDown', 40, false], ['→', 'ArrowRight', 'ArrowRight', 39, false]
	].forEach(function (k) { bar.appendChild(key(k)); });
	return bar;
}
// ---- terminal image attach / clipboard paste ----------------------------
// The xterm→ttyd→tmux pipe carries text only, so an image can never be pasted
// straight through. Instead: downscale the image in-browser, upload it to the
// session's HOST (/tmp/claw-uploads/, via the bridge — over ssh so PrivateTmp
// can't hide it), then drop the file PATH into the prompt; claude reads it.
// Resolve an image blob from the async clipboard (the mobile-friendly "paste").
export function readClipboardImage() {
	if (!navigator.clipboard || !navigator.clipboard.read) return Promise.reject(new Error('clipboard read not supported here'));
	return navigator.clipboard.read().then(function (items) {
		for (var i = 0; i < items.length; i++) {
			var t = items[i].types.filter(function (x) { return x.indexOf('image/') === 0; })[0];
			if (t) return items[i].getType(t);
		}
		throw new Error('no image on the clipboard');
	});
}
function sendImageToSession(ifr, s, file) {
	return uploadFile(s.host, file, s.project).then(function (path) {
		if (s.project) selectInFiles(s.project, 'upload/' + String(path || '').split('/').pop(), ifr);
		if (!injectTermText(ifr, path + ' ')) toast('uploaded — path copied to the clipboard, paste it into the session', true);
	}).catch(function (e) { toast('attach failed: ' + e.message, true); });
}
function pasteTextToSession(ifr, text) {
	if (!text) { toast('nothing to paste — clipboard is empty', true); return; }
	if (!injectTermText(ifr, text)) toast('couldn’t reach the terminal — text kept on the clipboard', true);
}
// 📋 paste: an IMAGE (upload → inject its path, the mobile-friendly attach) OR plain
// TEXT (typed straight into the session). Prefer read() so we can tell them apart;
// fall back to readText() when read() is blocked (common on some mobile browsers).
function pasteClipboardToSession(ifr, s) {
	var clip = navigator.clipboard;
	function readTextFallback() {
		if (clip && clip.readText) {
			return clip.readText().then(function (txt) { pasteTextToSession(ifr, txt); })
				.catch(function () { toast('couldn’t read the clipboard', true); });
		}
		toast('clipboard paste not supported here', true);
		return Promise.resolve();
	}
	if (clip && clip.read) {
		return clip.read().then(function (items) {
			for (var i = 0; i < items.length; i++) {
				var img = items[i].types.filter(function (x) { return x.indexOf('image/') === 0; })[0];
				if (img) return items[i].getType(img).then(function (blob) { return sendImageToSession(ifr, s, blob); });
			}
			for (var j = 0; j < items.length; j++) {
				if (items[j].types.indexOf('text/plain') >= 0) {
					return items[j].getType('text/plain').then(function (b) { return b.text(); }).then(function (txt) { pasteTextToSession(ifr, txt); });
				}
			}
			toast('nothing to paste — clipboard is empty', true);
		}).catch(function () { return readTextFallback(); }); // read() blocked/failed → plain-text fallback
	}
	return readTextFallback();
}
// Intercept image pastes aimed at the terminal: same-origin iframe, so we can watch its document. Text pastes pass
// through untouched to xterm. Ctrl+V only reaches here because the keydown below keeps it from xterm (measured 2026-12-07).
function wireTermImagePaste(ifr, s) {
	ifr.addEventListener('load', function () {
		try {
			ifr.contentDocument.addEventListener('paste', function (e) {
				var items = (e.clipboardData && e.clipboardData.items) || [];
				for (var i = 0; i < items.length; i++) {
					if (items[i].kind === 'file' && items[i].type.indexOf('image/') === 0) {
						e.preventDefault(); e.stopPropagation();
						sendImageToSession(ifr, s, items[i].getAsFile());
						return;
					}
				}
			}, true);
			// Ctrl+Up/Down (+Shift) inside the terminal drive the pane switch/maximize —
			// the parent's keydown can't see iframe events, so we intercept here in the
			// capture phase, BEFORE xterm/tmux gets it (otherwise tmux swallows it).
			// (the `e.ctrlKey` test allows Shift — Ctrl+Shift+Up/Down is the macOS combo,
			// since plain Ctrl+Up/Down is Mission Control there.)
			ifr.contentDocument.addEventListener('keydown', function (e) {
				// All intercepted in the capture phase, BEFORE tmux/xterm eats them — the
				// parent doc can't see iframe key events, so these MUST live here too.
				// Modifier = Ctrl (Linux) or Cmd (macOS) — same parity as the parent doc.
				// The configured keys (the parent's SHORTCUTS registry, read per key press so a change in Settings applies at once): the
				// Everywhere actions (switcher, checkpoint, panes) and the Terminal group (Address bar: only hidden from xterm, the browser acts).
				var sk = keyOf(e);
				if (sk) for (var si = 0; si < SHORTCUTS.length; si++) {
					var sa = SHORTCUTS[si]; if ((sa.group !== 'Everywhere' && sa.group !== 'Terminal') || !keyMatches(shortcutKey(sa), sk)) continue;
					if (!sa.pass) e.preventDefault();
					e.stopPropagation(); sa.run(); return;
				}
				if ((e.ctrlKey || e.metaKey) && !e.altKey) {
					if (e.shiftKey && e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); openSwitcher(); return; }       // (Ctrl/Cmd)+Shift+Up → switcher (fixed second key)
					if (e.shiftKey && e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); bpJumpFirstTodo(); return; }       // (Ctrl/Cmd)+Shift+Enter → break out + center first to-do
				}
				if (e.ctrlKey && e.shiftKey && !e.altKey && e.key === 'Delete') {
					// Ctrl+Shift+Del -> the browser's own "clear browsing data" (owner 2026-12-17). xterm would preventDefault and send a
					// delete sequence to tmux. Stopped before xterm, NO preventDefault.
					e.stopPropagation(); return;
				}
				if (e.key === 'F5' && !e.altKey) {
					// F5 (also Ctrl/Shift+F5) -> the browser's reload (owner 2026-12-13). xterm would preventDefault and send the F5
					// escape sequence to tmux. Same pattern as Ctrl+L below: stopped before xterm, NO preventDefault.
					e.stopPropagation(); return;
				}
				if (e.ctrlKey && e.shiftKey && !e.metaKey && !e.altKey && (e.key === 'v' || e.key === 'V')) {
					// Ctrl+Shift+V pastes like Ctrl+V, images too (owner 2026-12-16). The browser's own Ctrl+Shift+V is "paste as plain
					// text": its paste event never carries an image, so the clipboard is read here instead (the 📋 button's path:
					// an image is uploaded, text is pasted; the browser may ask once for clipboard access).
					e.preventDefault(); e.stopPropagation(); pasteClipboardToSession(ifr, s); return;
				}
				if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && (e.key === 'v' || e.key === 'V')) {
					// Ctrl+V → the browser's own paste (owner 2026-12-07): xterm would send ^V and preventDefault, so no paste
					// event ever fired and text needed Ctrl+Shift+V. Kept from xterm, NOT prevented: the paste event then
					// reaches the listener above (an image is uploaded) or xterm's own paste (text, bracketed).
					e.stopPropagation();
				}
				if ((e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === 'd' || e.key === 'D')) || e.key === 'F6') {
					// Alt+D / F6 → the browser's address bar too (owner 2026-12-01): the fixed second keys of the Address bar action (term_address, default Ctrl+L: stopPropagation, NO preventDefault), xterm
					// would send ESC-d (kill-word) and preventDefault. On macOS Option+D arrives as '∂', so it is untouched.
					e.stopPropagation();
				}
			}, true);
		} catch (e) { /* cross-origin or sandboxed — picker/📋 still work */ }
	});
}
function buildTermAttach(ifr, s) {
	// Lives in the terminal's bottom key bar → term-key styling (matches ✏️).
	var frag = document.createDocumentFragment();
	// 📎 — native picker (on phones offers camera or gallery)
	var fin = el('input'); fin.type = 'file'; fin.style.display = 'none'; // any file: an image is downscaled, anything else (a PDF) goes as-is
	fin.addEventListener('change', function () {
		if (fin.files && fin.files[0]) { sendImageToSession(ifr, s, fin.files[0]); fin.value = ''; }
	});
	var att = el('button', 'term-key', '📎'); att.type = 'button'; att.title = 'Attach a file (image, PDF, document) to the session';
	att.addEventListener('click', function () { fin.click(); });
	// 📋 — paste the clipboard into the session: an image (uploaded) or plain text
	var pst = el('button', 'term-key', '📋'); pst.type = 'button'; pst.title = 'Paste the clipboard (image or text) into the session';
	pst.addEventListener('click', function () { pasteClipboardToSession(ifr, s); });
	frag.appendChild(fin); frag.appendChild(att); frag.appendChild(pst);
	return frag;
}
// Mouse-drag → device clipboard (2026-09-13). tmux runs `set-clipboard on`
// (claw.tmux.conf), so every paste-buffer set — the drag-end copy, or ⧉
// materializing a live selection — is also emitted to the client as OSC 52
// (base64 text). xterm.js ships NO OSC 52 handler; register one on ttyd's
// exposed Terminal and write the text to the clipboard. The iframe's own
// navigator goes first: after a drag the iframe document holds focus, and
// Chromium's writeText requires the CALLING document to be focused.
function wireTermClipboard(ifr) {
	var tries = 0;
	function arm() {
		var t = xtermOf(ifr);
		if (!t || !t.parser || !t.parser.registerOscHandler) { if (++tries < 80) setTimeout(arm, 250); return; }
		if (t.__bpOsc52) return;
		t.__bpOsc52 = true;
		t.parser.registerOscHandler(52, function (data) {
			var m = /^[^;]*;([\s\S]*)$/.exec(String(data || ''));
			if (!m || !m[1] || m[1] === '?') return true; // '?' = a clipboard READ query — ignore
			var text = '';
			try { text = new TextDecoder().decode(Uint8Array.from(atob(m[1]), function (c) { return c.charCodeAt(0); })); } catch (e) { return true; }
			if (!text) return true;
			var nav = (ifr.contentWindow && ifr.contentWindow.navigator) || navigator;
			var write = function (n) { return (n && n.clipboard && n.clipboard.writeText) ? n.clipboard.writeText(text) : Promise.reject(new Error('no clipboard')); };
			write(nav).catch(function () { return write(navigator); })
				.then(function () { toast('copied ' + text.length + ' chars'); },
					function () { toast('selected — press ⧉ to copy to this device', true); });
			return true;
		});
	}
	ifr.addEventListener('load', function () { tries = 0; arm(); });
	arm();
}
// Touch devices: text typed into the terminal goes through BPTermInput (term-input.js), which turns every change of
// xterm's hidden textarea into "backspace over what differs + type the rest". xterm's own reading of a phone keyboard
// resends whole words or the whole line when autocorrect / a tapped suggestion REPLACES text (doubled, garbled prompts).
// Re-armed on every frame load (a reload is a new window). Left off for mouse-and-keyboard devices, where xterm is right.
function armTermInput(ifr) {
	if (!window.BPTermInput || !(window.matchMedia && window.matchMedia('(pointer: coarse)').matches)) return;
	var tries = 0;
	function arm() {
		var win = null, ta = null, t = xtermOf(ifr), send = null;
		try { win = ifr.contentWindow; ta = ifr.contentDocument && ifr.contentDocument.querySelector('.xterm-helper-textarea'); } catch (e) {}
		if (t && typeof t.input === 'function') send = function (d) { t.input(d, true); };
		else if (t && t._core && t._core.coreService && typeof t._core.coreService.triggerDataEvent === 'function') send = function (d) { t._core.coreService.triggerDataEvent(d, true); };
		if (!win || !ta || !send) { if (document.body.contains(ifr) && tries++ < 240) setTimeout(arm, 500); return; }
		if (win.__bpTermInput) return;
		win.__bpTermInput = window.BPTermInput.attach(win, ta, send);
	}
	ifr.addEventListener('load', function () { tries = 0; arm(); });
	arm();
}
export var currentClawSession = null;
export var bpStopSession = null; // set by embedTerminal while a session is shown: stop it (after a checkpoint, or at once)
// The session of the SHOWN terminal is gone (stopped, or it ended by itself): the pane goes back to what it shows before a session is
// started (▶ start; the context meter, Compact and Stop leave with clearTermActions). It looks the terminal up on the page instead of
// trusting a caller's pane: a stop can end long after the view that started it was rebuilt. state.claw must already lack the session.
// -> true when a pane was repainted.
export function paneSessionEnded(s) {
	var t = document.getElementById('bp-term');
	if (!t || t.getAttribute('data-claw') !== s.host + ' ' + (s.name || '')) return false;
	var pane = t.parentNode;
	if (s.project && pane) renderProjectClaw(pane, pane._proj || { path: s.project }, s.host); // at the view's live path
	else { t.remove(); clearTermActions(); }
	return true;
}
// The session action buttons live in the PAGE toolbar (slots in bp-head-right),
// not a bar on the terminal — clear them when no session is embedded.
export function clearTermActions() {
	// Only when NO terminal is shown. A late render of a pane that is no longer on the page (the project the member just left) must not
	// take the Stop action and the context meter away from the session they are looking at (owner 2026-12-10: Stop said "No session
	// is running" under a visible session, right after a project switch). Callers remove their terminal BEFORE calling this.
	var shown = document.getElementById('bp-term');
	if (shown && shown._bpSession) { currentClawSession = shown._bpSession; bpStopSession = shown._bpStop || null; if (bpCtxPaint) bpCtxPaint(bpCtxLast); return; }
	currentClawSession = null; bpStopSession = null; if (bpCtxPaint) bpCtxPaint(bpCtxLast);
	syncHarnessControls(); // no session → the ⟳/⟳+ buttons come back
	var a = document.getElementById('bp-term-acts'); if (a) a.innerHTML = '';
	if (bpTermModel) bpTermModel.style.display = 'none';
}
export function embedTerminal(box, s) {
	var key = s.host + ' ' + (s.name || '');
	var old = document.getElementById('bp-term');
	// IDEMPOTENT: if the same session is already embedded in this pane, leave its
	// iframe (and its live/connecting WS) untouched. A background refresh or repeat
	// render must never recreate the iframe — recreating aborts the WS mid-handshake
	// (the "blank terminal on switch" class). Only a DIFFERENT session rebuilds.
	if (old && old.parentNode === box && old.getAttribute('data-claw') === key) {
		var pk0 = document.getElementById('bp-claw-pick'); if (pk0) pk0.remove();
		return;
	}
	var prev = document.getElementById('bp-claw-pick'); if (prev) prev.remove();
	if (old) old.remove();
	var wrap = el('div', 'term-wrap term-main'); wrap.id = 'bp-term';
	wrap.setAttribute('data-claw', key);
	currentClawSession = s; if (bpCtxPaint) bpCtxPaint(bpCtxLast); // the top bar's context meter follows the session at once (a seat switch waited for the next poll)
	rememberPaneSession(s); // the pane comes back to this one on re-render (a sibling may also be live)
	var foss = isFossSession(s);
	syncHarnessControls();
	var ifr = el('iframe', 'term-frame'); ifr.dataset.bpAt = String(Date.now()); ifr.src = clawUrl(s); ifr.setAttribute('title', 'claude code terminal');
	var ask = askFor(s); if (ask) { set_pendingAsk(null); deliverAsk(ifr, ask.text, !!s.start); }
	watchUpdating(wrap, ifr, s);
	watchSocket(ifr, s);
	armTermInput(ifr);
	// Quick-type bar: a native input the phone keyboard drives with no latency;
	// on submit it pastes the whole line into the terminal + Enter, so the
	// terminal processes it at once instead of eating fast keystrokes.
	var typer = el('form', 'term-typer'); typer.style.display = 'none';
	var tin = el('textarea'); tin.rows = 5; tin.placeholder = 'Compose text (multi-line) — Send or Ctrl/⌘+Enter pastes it into the terminal…';
	tin.setAttribute('autocomplete', 'off');
	tin.setAttribute('autocapitalize', 'off'); tin.setAttribute('autocorrect', 'off'); tin.spellcheck = false;
	var tsend = el('button', null, 'Send'); tsend.type = 'submit';
	typer.appendChild(tin); typer.appendChild(tsend);
	// Enter inserts a newline (it's a real multi-line box); Ctrl/⌘+Enter sends;
	// Ctrl/⌘+Shift+Enter breaks out to the ToDo editor's first step.
	tin.addEventListener('keydown', function (e) {
		if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
			e.preventDefault();
			if (e.shiftKey) { bpJumpFirstTodo(); return; }
			if (typer.requestSubmit) typer.requestSubmit(); else tsend.click();
		}
	});
	// On send: clear the terminal's existing draft first so the box's text
	// REPLACES it (the draft you pulled in, or leftover garbled keystrokes),
	// then paste + Enter. Ctrl+U only kills the CURSOR'S LINE in claude's
	// multi-line editor (the old single Ctrl+U left every other line in place —
	// the "rest stays at the start of the prompt" bug), so run one
	// [Ctrl+U, Backspace] round per draft line: each round deletes the line and
	// joins up to the one above. Every key is a NO-OP on an empty input, so the
	// +3 padding rounds are free insurance. (Esc Esc clears a whole draft in one
	// step but is a LANDMINE: on an EMPTY input with history it opens the Rewind
	// dialog and the paste would land inside it — verified live 2026-07-19.)
	typer.addEventListener('submit', function (e) {
		e.preventDefault();
		var v = tin.value; if (!v) return;
		// Always stash to clipboard: if inject appears to succeed but ttyd is
		// mid-reconnect, xterm may accept then discard the paste event silently.
		// Clipboard + keeping tin.value (not cleared on send) are the backstops.
		try { navigator.clipboard.writeText(v).catch(function () {}); } catch (e2) {}
		var draft = readTermInput(ifr);
		var rounds = (draft ? draft.split('\n').length : 0) + 3;
		for (var ri = 0; ri < rounds; ri++) {
			sendTermKey(ifr, 'u', 'KeyU', 85, true);
			sendTermKey(ifr, 'Backspace', 'Backspace', 8, false);
		}
		sendTermKey(ifr, 'u', 'KeyU', 85, true);
		setTimeout(function () {
			if (!injectTermText(ifr, v)) {
				toast('Could not reach the terminal -- text kept here and on clipboard', true);
				tin.focus();
				return;
			}
			setTimeout(function () { sendTermKey(ifr, 'Enter', 'Enter', 13, false); }, 60);
			// Do NOT clear tin.value: if ttyd reconnects mid-inject the text would
			// be gone. Just close the bar; reopening shows the terminal prompt (if
			// any) or the unsent text as a fallback so it can be resent.
			typer.style.display = 'none'; typeBtn.classList.remove('on');
			sentTin = v; // the kept text is a sent line now: the 🎤 must not put it in front of the next ask (micPre)
		}, 50);
	});
	var sentTin = '';
	var typeBtn = el('button', 'term-key', '✏️'); typeBtn.type = 'button'; typeBtn.title = 'Type a line with the phone keyboard (no terminal lag)';
	// 🎤 Ask (2026-09-18): speak a prompt straight into the terminal. Reuses the
	// top-bar mic pipeline (in-browser 16k WAV → the server's whisper daemon) but its
	// target is the typer form: the transcript lands in the box and the typer's
	// own submit does the rest (clear the draft, paste, Enter) — so voice and
	// typed text take the exact same path into claude's prompt.
	var micBtn = el('button', 'term-key term-key-mic', '🎤 Ask'); micBtn.type = 'button'; micBtn.title = 'Speak a prompt into the terminal (auto-sends on a pause; tap again to cancel)';
	// Half-typed line + 🎤: text already in the typer box stays in front of the
	// transcript (same rule as the chat's mic) — the mic completes, never replaces.
	// A review ("Let me edit the text before it is sent"): the box is closed until ✏️ opens it, so the text went into a box nobody
	// saw (owner 2026-12-11, on a phone: "nothing happened"). Open the box with the text in it.
	// What "already there" means (owner 2026-12-12): the box keeps a SENT line as a backstop (see the submit above), so the next spoken
	// ask was glued behind the previous prompt; and with the box closed the send wiped whatever sat in Claude's own prompt. So: an open
	// box counts its text unless that text is the line already sent; a closed box counts the terminal's current unsent prompt.
	function micPre() {
		if (typer.style.display !== 'none') { var v = tin.value.trim(); return v && v !== sentTin.trim() ? v : ''; }
		return (readTermInput(ifr) || '').trim();
	}
	wireMic(micBtn, tin, typer, function (t) { var pre = micPre(); return pre ? pre + ' ' + t : t; }, function (t) {
		var pre = micPre(); tin.value = pre ? pre + ' ' + t : t;
		typer.style.display = 'flex'; typeBtn.classList.add('on');
		try { tin.focus(); } catch (e) {}
	});
	typeBtn.addEventListener('click', function () {
		var show = typer.style.display === 'none';
		typer.style.display = show ? 'flex' : 'none';
		typeBtn.classList.toggle('on', show);
		// Pull the terminal's current unsubmitted prompt into the box — the WHOLE
		// multi-line box, not just the cursor row (best-effort — only when ttyd
		// exposes xterm).
		if (show) { var t = readTermInput(ifr); if (t) tin.value = t; tin.focus(); tin.select(); }
	});
	// ⧉ copy: ALWAYS opens the session's long tmux history (screen + 5000 lines of scrollback) in a modal to select and copy
	// from (owner 2026-11-11). It used to copy the current highlight first - but a highlight already lands on the clipboard the
	// moment it is made (tmux set-clipboard / OSC 52), so the button only repeated "copied" and the history was unreachable.
	var copyBtn = el('button', 'term-key term-key-gap', '⧉'); copyBtn.type = 'button'; copyBtn.title = 'Open the terminal history as text, to select and copy from';
	copyBtn.addEventListener('click', function () {
		api('GET', BP + 'claw/buffer?host=' + encodeURIComponent(s.host) + '&session=' + encodeURIComponent(s.name)).then(function (r) {
			var t = (r && r.text) || '';
			if (!t.trim()) { toast('terminal is empty', true); return; }
			showTermCapture(t, ifr);
		}).catch(function (e) { toast(e.message, true); });
	});
	// 🔗 links (owner 2026-12-01): the project's links live in its Files panel (`links/<name>.url`, captured server side from the sessions by
	// GET projects/links). The key carries a counter of the links captured since the member last looked (localStorage `bp_links_new:<project>`);
	// pressing it zeroes it and shows the panel's `links` folder.
	var linkBtn = el('button', 'term-key term-key-links', '\uD83D\uDD17'); linkBtn.type = 'button';
	var linkBadge = el('span', 'bp-link-badge'); linkBadge.hidden = true; linkBadge.setAttribute('aria-hidden', 'true'); linkBtn.appendChild(linkBadge);
	var LINKS_KEY = 'bp_links_new:' + s.project;
	function linksNew() { try { return Math.max(0, parseInt(localStorage.getItem(LINKS_KEY), 10) || 0); } catch (e) { return 0; } }
	function linksNewSet(n) { try { if (n > 0) localStorage.setItem(LINKS_KEY, String(Math.min(n, 9999))); else localStorage.removeItem(LINKS_KEY); } catch (e) {} paintLinkBadge(); }
	function paintLinkBadge() {
		var n = linksNew();
		linkBadge.hidden = n <= 0; linkBadge.textContent = n > 99 ? '99+' : String(n);
		linkBtn.title = n > 0 ? n + ' new link' + (n === 1 ? '' : 's') + ' in the Files panel' : 'Links of this project (Files panel)';
		linkBtn.setAttribute('aria-label', n > 0 ? 'Links, ' + (n > 99 ? 'more than 99' : n) + ' new' : 'Links');
	}
	paintLinkBadge();
	linkBtn.addEventListener('click', function () {
		var fp = filesPanels[s.project];
		if (!fp || !fp.row.isConnected) { toast('The Files panel is not on this page', true); return; }
		linksNewSet(0);
		showFilesSide(linkBtn); // bring the ToDo side (the panel) into view
		fp.reveal('links');
	});
	// 🩺 blank/garbled? — server-vs-this-browser self-diagnosis (a GPU/canvas blank
	// is invisible to JS, so the human taps this and we report server-side truth).
	var diagBtn = el('button', 'term-key', '🩺'); diagBtn.type = 'button'; diagBtn.title = 'Terminal blank or garbled? Diagnose (server vs. this browser)';
	diagBtn.addEventListener('click', function () { showBlankDiag(s); });
	// 🛑 stop: kill this host's tmux session (Claude dies with it; the repo is
	// kept), then revert the pane to the "▶ start" button.
	var stopBtn = el('button', 'term-att', '🛑'); stopBtn.type = 'button';
	stopBtn.title = foss ? 'Stop this session (kill the agent + tmux; files kept)'
		: 'Checkpoint, then stop this session when that turn finishes (Shift+click: stop now, no checkpoint)';
	var stopWait = null; // bpWait card for the 🛑 flows (set by killNow / checkpointThenStop)
	function stopWaitDone() { if (stopWait) { stopWait.done(); stopWait = null; } }
	var stoppedSaid = false; // a Stop immediately pressed while a checkpoint-then-stop still waits: both see the session go, one of them reports it
	function afterStopped(closeTab) {
		ckAskClose();
		if (stoppedSaid) return; stoppedSaid = true;
		toast('session stopped on ' + seatLabel(s));
		paneSessionEnded(s); // back to ▶ start where this session is (still) the shown terminal, also in a view that was rebuilt since; else nothing to draw
		if (closeTab && stopWait) { stopWait.set('Closing this tab…'); closeThisTab(); } else { stopWaitDone(); if (closeTab) closeThisTab(); }
	}
	// Immediate stop (OpenCode sessions, Shift+click, no terminal pane, or a host
	// without the checkpoint skill): kill the agent + tmux right now.
	function killNow(confirmed, closeTab) {
		(confirmed ? Promise.resolve(true) : bpAsk(Object.assign({ title: 'Confirm', body: 'Stop the ' + (foss ? 'OpenCode' : 'Claude') + ' session on ' + seatLabel(s) + ' now, without a checkpoint? The project\u2019s files are kept; you can start again anytime.', okLabel: 'Stop now', danger: true }, closeTabRider()))).then(function (ok) {
			if (!ok) return;
			if (!confirmed) closeTab = !!ok.check;
			stopBtn.disabled = true;
			stopWaitDone(); stopWait = bpWait('Stopping the session on ' + seatLabel(s) + (closeTab ? ', then closing this tab' : '') + '…');
			api('POST', BP + 'claw/kill', { host: s.host, session: s.name })
				.then(function () { return loadClaw(); })
				.then(function () { afterStopped(closeTab); })
				.catch(function (e) { stopWaitDone(); stopBtn.disabled = false; toast('stop failed: ' + e.message, true); });
		});
	}
	// Default: checkpoint, THEN stop. The checkpoint is a model turn of unknown length
	// and a kill can't be queued behind it (`/exit` quits immediately, even mid-turn),
	// so the bridge arms a flag file on the host (claw/stop) and the Claude Code `Stop`
	// hook shipped with the checkpoint skill kills the tmux session when the turn ends.
	// Here we only arm, inject `/checkpoint stop`, and poll until the session is gone.
	// The wait is bounded at its START (staging pass 2026-12-23, F2): a Claude that cannot run a turn (not signed in, a login that lapsed) never
	// ends one, so the Stop hook never runs and the page waited its 30 minutes. When minds shows no sign within CK_TAKE_MS that the command
	// was taken (checkpointTaken), the page says so in one line and offers Stop immediately. It never kills by itself: the member may have
	// work in the terminal. The wait for the session to go carries on behind the question, and a session that goes closes it.
	var CK_ASK = 'Claude did not take the checkpoint command, so the session on ' + seatLabel(s) + ' is still running.';
	function ckAskClose() {
		Array.prototype.forEach.call(document.querySelectorAll('.bp-ask-body'), function (b) {
			var ov = b.textContent === CK_ASK && b.closest('.bp-modal-ov'), x = ov && ov.querySelector('.bp-modal-x'); if (x) x.click();
		});
	}
	function checkpointThenStop(ifr, closeTab) { // no question: the Stop button does this at once (owner 2026-12-10); the other way is in its menu
		(function () {
			var waiting = true;
			stopBtn.disabled = true; stopBtn.classList.add('spin');
			// The wait card only when the tab is to be closed afterwards (it carries the
			// "Closing this tab…" state); otherwise the toast + spinning 🛑 are enough.
			if (closeTab) stopWait = bpWait('Checkpointing, then stopping the session on ' + seatLabel(s) + ', then closing this tab… (ends when the checkpoint turn finishes)');
			var save = bpTodoSave;
			api('POST', BP + 'claw/stop', { host: s.host, session: s.name })
				.then(function () { return save ? save() : null; }) // persist pane edits first, as ⟳ does
				.then(function () {
					sendTermKey(ifr, 'u', 'KeyU', 85, true); // clear the session's current input line
					setTimeout(function () {
						injectTermText(ifr, '/checkpoint stop');
						setTimeout(function () { sendTermKey(ifr, 'Enter', 'Enter', 13, false); ckClicked(s); }, 80);
					}, 80);
					toast('checkpoint → stop on ' + seatLabel(s) + ' (ends when the checkpoint turn finishes)…');
					checkpointTaken(s.name, function () { return !waiting || stoppedSaid; }).then(function (took) {
						if (took || !waiting || stoppedSaid) return;
						bpAsk({ title: 'Stop', body: CK_ASK, okLabel: 'Stop immediately', cancelLabel: 'Keep waiting', danger: true }).then(function (ok) {
							if (ok && waiting && !stoppedSaid) killNow(true, closeTab);
						});
					});
					return waitForClawGone(s.host, s.name, 30 * 60 * 1000);
				})
				.then(function (gone) {
					waiting = false;
					stopBtn.classList.remove('spin');
					if (gone) { afterStopped(closeTab); return; }
					ckAskClose(); stopWaitDone(); stopBtn.disabled = false;
					toast('The session is still running after 30 minutes. Use Stop immediately in the Stop menu.', true);
				})
				.catch(function (e) { waiting = false; stopWaitDone(); stopBtn.disabled = false; stopBtn.classList.remove('spin'); toast('stop failed: ' + e.message, true); });
		})();
	}
	// The top bar's Stop button (owner 2026-12-10) calls bpStopSession(false): ONE modal with every way to stop (now = skip it, ask only to confirm). stopBtn stays as
	// the detached holder of the busy state the two paths above set.
	// o = { now, closeTab }. Default (the Stop button): compact, then stop, at once and without a question. now (the menu's "Stop immediately"):
	// the session ends at once, also while a compact-and-stop is still running. A session that cannot compact (OpenCode, seat 2, a host
	// without the checkpoint skill) has only the immediate stop: from the button it asks once, from the menu it does not.
	bpStopSession = function (o) {
		o = o || {};
		if (o.now) { killNow(true, !!o.closeTab); return; }
		if (stopBtn.disabled) return;
		var ifr = document.querySelector('#bp-term .term-frame');
		if (!bpStopSession.compact || o.noCompact || !ifr) { killNow(); return; }
		checkpointThenStop(ifr, !!o.closeTab);
	};
	bpStopSession.compact = !(foss || hostLacksCheckpoint(s.host));
	wrap._bpStop = bpStopSession; wrap._bpSession = s; // the shown terminal carries its own session and Stop: the globals can be restored from it
	// Session controls live in the PAGE toolbar (bp-head-right slots), not a bar on
	// the terminal — the host is already shown by the host dropdown. Toolbar order:
	// 🛑 stop | ⟳ ⟳+ | ⬆ upgrade (+ heal login). ⧉ copy / 📎 attach / 📋 paste sit
	// in the terminal's bottom key bar; 🎤 Ask + ✏️ typer sit at its left edge.
	var acts = document.getElementById('bp-term-acts');
	if (acts) {
		acts.innerHTML = '';
		var sib = siblingOf(s);
		if (sib) { // both harnesses live for this project on this host: swap the pane, nothing stops
			var sw = el('button', 'term-att', isFossSession(sib) ? '⇄ OpenCode' : '⇄ Claude'); sw.type = 'button';
			sw.title = 'Also running for this project on ' + seatLabel(s) + ': ' + sib.name + ' — show it here (both keep running)';
			sw.addEventListener('click', function () { embedTerminal(box, sib); });
			acts.appendChild(sw);
		}
	}
	wireTermTouchScroll(ifr); wireTermImagePaste(ifr, s); wireTermClipboard(ifr); wrap.appendChild(ifr);
	wrap.appendChild(typer);
	var keys = buildTermKeys(ifr);
	// ONE visible row, no popup (owner 2026-11-11). Left: 🎤 Ask · ✏️ typer, then the touch arrows. Right group, in this order:
	// ALWAYS visible (bp-ovf-keep): 📎 attach · 📋 paste; then SHOW-IF-POSSIBLE: 🔗 links · ⧉ copy · 🩺 doctor ·
	// esc · tab · ^C (the tail drops into the ⋯ overflow first when the row is too narrow); ⤢ ends the row and always stays.
	keys.insertBefore(typeBtn, keys.firstChild);
	keys.insertBefore(micBtn, keys.firstChild);
	var attach = buildTermAttach(ifr, s); attach.querySelector('.term-key').classList.add('term-key-gap'); // a fragment: tag its first button
	Array.prototype.forEach.call(attach.querySelectorAll('.term-key'), function (b) { b.classList.add('bp-ovf-keep'); });
	keys.appendChild(el('span', 'term-keys-sp')); // the free space: everything after it hugs the right edge
	if (bpTermSeat && s.project && bpTermSeat.getAttribute('data-proj') === s.project) keys.appendChild(bpTermSeat); // seat selector, left of the model (hidden with one seat)
	if (bpTermModel) keys.appendChild(bpTermModel); // the session's model, first of the right-hand group
	keys.appendChild(attach);
	if (s.project) {
		var setBtn = el('button', 'term-key bp-ovf-keep', '⚙'); setBtn.type = 'button'; setBtn.title = 'Project settings'; setBtn.setAttribute('aria-label', 'Project settings');
		setBtn.addEventListener('click', function () {
			var vp = state.view.type === 'project' ? state.projects.filter(function (q) { return String(q.id) === String(state.view.id); })[0] : null;
			var path = vp ? vp.path : s.project; showProjectSettings({ path: path, name: vp ? vp.name : projectNameFor(path) });
		});
		if (state.view.type !== 'project') keys.appendChild(setBtn); // a project view has the gear next to its title in the top bar
		keys.appendChild(buildCalButton('term-key', 'Calendar of this project', function () { showView('calendar', 0, { project: s.project }); }, 'p' + s.project));
	}
	copyBtn.classList.remove('term-key-gap');
	// New-link poll: the server captures links the sessions printed into links/<name>.url; `added` = how many this call wrote. Every 20 s while
	// the bar is on the page and the tab is visible. Its own guard: one call at a time, and a hung one is let go after 30 s (api()'s 4th argument
	// is a retry flag, not fetch options, so there is no abort). A failed call is silent.
	var linkPolling = 0, linkLive = false;
	function pollLinks() {
		if (keys.isConnected) linkLive = true; else { if (linkLive) clearInterval(linkTimer); return; }
		if (document.hidden || !s.project) return;
		if (linkPolling && Date.now() - linkPolling < 30000) return;
		var mine = linkPolling = Date.now();
		api('GET', BP + 'projects/links?project=' + encodeURIComponent(s.project)).then(function (r) {
			var n = (r && r.added) | 0; if (n <= 0) return;
			var newest = r.paths && r.paths.length ? String(r.paths[r.paths.length - 1]) : '';
			if (selectInFiles(s.project, newest, keys)) return; // shown and selected in the Files panel: nothing left to count
			linksNewSet(linksNew() + n);
			var fp = filesPanels[s.project]; if (fp && fp.row.isConnected) fp.refresh();
		}).catch(function () {}).then(function () { if (linkPolling === mine) linkPolling = 0; });
	}
	var linkTimer = setInterval(pollLinks, 20000);
	setTimeout(pollLinks, 0);
	(s.project ? [linkBtn] : []).concat([copyBtn, diagBtn], keys.tailKeys).forEach(function (b) { keys.appendChild(b); });
	// The project's name leads the bar while the pane fills the whole tab (owner 2026-12-11): the top bar with the name is hidden then.
	var maxProj = s.project && (state.projects || []).filter(function (q) { return q.path === s.project; })[0];
	var maxName = el('span', 'term-keys-name bp-ovf-keep', (maxProj && maxProj.name) || s.label || s.project || s.name || '');
	maxName.title = s.project || maxName.textContent; keys.insertBefore(maxName, keys.firstChild);
	var mx = maxBtn(); mx.classList.add('bp-ovf-keep'); keys.appendChild(mx); // ⤢ whole-tab maximize: the bar's right end
	bpOverflow(keys, 'term-key'); // anything past the width → the ⋯ dropdown (distinct from the … popup above)
	wrap.appendChild(keys);
	box.appendChild(wrap);
	updateTermLoginBanner(); // already-known-stuck session → banner now, not on the next sweep
	loadClawModel(s); // fill + show the model dropdown for this session
	watchAttach(box, s);
}
