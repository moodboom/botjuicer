import { BOOT, BP, api, el, toast } from './core.js';
import { bpMascotSeq, mascotEv, set_bpMascotSeq } from './minds.js';
import { bpAsk, bpOverflow, bpWait, closeTabRider, closeThisTab } from './ui.js';
import { toHtml } from './editor.js';
import { undoFlush } from './undo.js';
import { loadTodos } from './data.js';
import { BRIDGE_OFF_MSG, bridgeOff } from './account.js';
import { modelLabel } from './models.js';
import { wireMic } from './voice.js';
import { claudeLoggedIn, needClaude, set_claudeLoggedIn } from './claude.js';
import { renderTodos } from './tasks.js';
import { showView } from './nav.js';
import { scTitle } from './shortcuts.js';
import { buildWhenButtons } from './when.js';
import { buildCalButton, refreshCals } from './calendar.js';
import { maxBtn } from './panes.js';
import { readClipboardImage } from './term-embed.js';
import { uploadFile } from './upload.js';
// >0 while a chat send/recovery is in flight — the auto-reload-on-reopen must NOT
// fire then, or returning to the app wipes the pending question (a real data loss).
var bpPendingSends = 0;
export function renderChat(box, w, saveTodo, initialAsk, onAnswered) {
	var sec = el('div', 'well-section'); sec.appendChild(el('h3', null, 'Claude (Max)'));
	var chat = w.chats[0] || null;
	var log = el('div', 'chatlog'); log.id = 'bp-chatlog';
	var lastUser = '';
	if (chat) (chat.transcript || []).forEach(function (turn) {
		if (turn.role === 'assistant') { appendAnswer(log, turn.content, lastUser, saveTodo); }
		else {
			if (turn.scheduled) log.appendChild(el('div', 'msg-sched', 'Scheduled: ' + turn.scheduled)); // a turn the schedule asked, not the member
			appendMsg(log, turn.role, turn.content); if (turn.role === 'user') lastUser = turn.content;
		}
	});
	sec.appendChild(log);
	// model picker — persisted across chats; sent with each message (server
	// allowlists sonnet|opus|haiku, all Max-available)
	var MODEL_KEY = 'bp_chat_model';
	var msel = el('select', 'chat-model'); msel.title = 'Model for this chat';
	['sonnet', 'opus', 'haiku', 'fable'].forEach(function (id) { // the allowlist (the server enforces it); labels from modelLabel
		var o = el('option', null, modelLabel(id)); o.value = id; msel.appendChild(o);
	});
	msel.value = 'haiku'; // default to the fastest; remembered choice (below) wins
	try { var sv = localStorage.getItem(MODEL_KEY); if (sv) msel.value = sv; } catch (e) {}
	msel.addEventListener('change', function () { try { localStorage.setItem(MODEL_KEY, msel.value); } catch (e) {} });
	var cin = el('div', 'chat-input');
	var cta = el('textarea'); cta.placeholder = 'Ask about this task… (Enter sends · ⌘/Ctrl+Enter = newline)'; cta.setAttribute('enterkeyhint', 'send');
	var cbtn = el('button', null, 'Send'); cin.appendChild(cta); cin.appendChild(cbtn);
	var chatMic = null;
	// 🎤 Ask sits IN the send row, beside Send: speak → transcribe → send() (no
	// <form> here, so wireMic gets a requestSubmit shim). Gated on mic support.
	if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
		chatMic = el('button', 'chat-mic', '🎤 Ask'); chatMic.type = 'button'; chatMic.title = 'Speak your question (auto-sends on a pause; tap again to cancel)';
		cin.appendChild(chatMic);
	}
	sec.appendChild(cin);

	// ---- prompt history (claude-code-style input) ----
	// hist = every user turn (persists across reloads via the transcript);
	// hidx = where ↑/↓ navigation sits; draft = unsent text saved on first recall.
	var hist = [];
	if (chat) (chat.transcript || []).forEach(function (t) { if (t.role === 'user') hist.push(t.content); });
	var hidx = hist.length, draft = '';
	// Persist the IN-FLIGHT question per todo so a reload / OS-kill / auto-reload
	// mid-hang can't lose it. Cleared only when an answer actually arrives.
	var pendKey = 'bp_chat_pending:' + w.todo.id;
	function clearPending() { try { localStorage.removeItem(pendKey); } catch (e) {} }
	// Shared finish helpers (used by the WS stream, the POST fallback, and the well-
	// recovery poll) so the 'render the answer' and 'remember the chat' logic lives once.
	function showAnswer(pending, text, msg) { pending.remove(); appendAnswer(log, text, msg, saveTodo); clearPending(); maybeLoginPrompt(text); if (onAnswered) { try { onAnswered(); } catch (e) {} } }
	// Auth-failure detection: when claude's headless auth dies (expired/hijacking
	// ~/.claude/.credentials.json on the host — 2026-08-19), the "answer" is a synthetic
	// error turn like "Failed to authenticate: OAuth session expired and could not be
	// refreshed". Typing /login into the chat fixes it (verified live) — so surface a
	// one-click 🔑 instead of leaving the user to know the magic string. If the /login
	// needs the browser OAuth dance, its reply contains a login URL, which
	// renderRichContent already turns into a button that opens in a new tab.
	var AUTH_ERR = /failed to authenticate|oauth (?:token|session)[^.\n]{0,40}(?:expired|revoked|invalid)|please run \/login|invalid api key/i;
	function maybeLoginPrompt(text) {
		var old = log.querySelector('.chat-login-row:not(.chat-retry-row)'); if (old) old.remove();
		if (!AUTH_ERR.test(text || '')) return;
		if (BOOT.memberChat) { // member login: the guided sign-in in their sandbox, then retry the restored question
			set_claudeLoggedIn(false);
			var mrow = el('div', 'chat-login-row'), mb = el('button', 'bp-ask-btn', '\uD83D\uDD11 Connect Claude'); mb.type = 'button';
			mb.addEventListener('click', function () { needClaude(function () { mrow.remove(); askAgain(); }); });
			mrow.appendChild(el('span', 'chat-login-hint', 'Your Claude login needs to be connected or renewed. ')); mrow.appendChild(mb);
			log.appendChild(mrow); snapToEnd();
			return;
		}
		// The chat runs on the server's own Claude credential (bp-claude-bridge: the
		// site's API key), never the
		// member's login — and headless claude can't run /login anyway. So no button:
		// the failure is the operator's to fix; tell the member that, nothing more.
		var row = el('div', 'chat-login-row');
		row.appendChild(el('span', 'chat-login-hint', '🔑 The chat’s Claude access was rejected on the server. This is on our side — please try again later; the operator has the details in the server log.'));
		log.appendChild(row); snapToEnd();
	}
	function ensureChat(id) { if (!chat) { chat = { id: id, transcript: [] }; if (!w.chats.length) { w.chats.push(chat); } } }
	function histPrev() {
		if (!hist.length || hidx === 0) return;
		if (hidx === hist.length) draft = cta.value;
		hidx--; cta.value = hist[hidx];
		cta.setSelectionRange(cta.value.length, cta.value.length); cta.focus();
	}
	function histNext() {
		if (hidx >= hist.length) return;
		hidx++; cta.value = (hidx === hist.length) ? draft : hist[hidx];
		cta.setSelectionRange(cta.value.length, cta.value.length); cta.focus();
	}
	function clearInput() { cta.value = ''; hidx = hist.length; draft = ''; boxSave(); cta.focus(); }
	// WHERE A QUESTION IS AFTER A FAILURE (one state, the same after a reload): the log shows what the server's transcript holds, the box holds
	// what never got there. A question the server recorded (its 'start' frame came, or it was a resumed one) keeps its bubble and gets a
	// "Not answered. Ask again" row (a resume: the server finds it trailing and asks it once); it is NOT also put into the box. A question that
	// never reached the server, and every queued one, goes back into the box in the order asked, in front of what is typed there, and that
	// box text is kept across a reload (boxKey) until it is sent or cleared.
	var boxKey = 'bp_chat_box:' + w.todo.id, boxKept = false, retryMsg = null;
	function boxSave() { try { if (boxKept && cta.value.trim()) localStorage.setItem(boxKey, cta.value); else { boxKept = false; localStorage.removeItem(boxKey); } } catch (e) {} }
	function backToBox(list) { if (!list.length) return; var cur = cta.value; cta.value = list.concat(cur.trim() ? [cur] : []).join('\n\n'); boxKept = true; boxSave(); }
	cta.addEventListener('input', function () { if (boxKept) boxSave(); });
	function clearRetry() { var o = log.querySelector('.chat-retry-row'); if (o) o.remove(); retryMsg = null; }
	function showRetry(msg) {
		clearRetry(); retryMsg = msg;
		var row = el('div', 'chat-login-row chat-retry-row'), b = el('button', 'bp-ask-btn', 'Ask again'); b.type = 'button';
		b.addEventListener('click', function () { send(msg); });
		row.appendChild(el('span', 'chat-login-hint', 'Not answered. ')); row.appendChild(b);
		log.appendChild(row); snapToEnd();
	}
	function askAgain() { if (cbtn.disabled) return; if (retryMsg) send(retryMsg); else if (cta.value.trim()) send(); } // after Connect Claude: the question that failed, else what is in the box
	cta.addEventListener('input', function () { mascotEv('answered'); }); // typing an answer ends the mascot's asking

	// send(): a fresh ask reads the textarea. send(resumeText): resume an already-
	// recorded question (its user bubble is already on screen from the transcript) —
	// reconnect and stream/finish it without re-appending or clobbering the input.
	// QUEUE (owner 2026-11-29): a question sent while a reply is still on its way is not refused: it shows as a dimmed
	// "queued" bubble and is sent, in order, when that reply is done. The Send button therefore never locks. A failed turn
	// sends nothing behind it: the queued text goes back to the box. The queue is kept in localStorage (qKey) so a reload
	// does not lose it (restored below, after resumeUnanswered).
	var inFlight = false, queue = [], qKey = 'bp_chat_queue:' + w.todo.id;
	function qSave() { try { if (queue.length) localStorage.setItem(qKey, JSON.stringify(queue.map(function (q) { return q.msg; }))); else localStorage.removeItem(qKey); } catch (e) {} }
	function qTail() { queue.forEach(function (q) { log.appendChild(q.node); }); if (queue.length) log.scrollTop = log.scrollHeight; } // queued bubbles stay BELOW the live turn
	function enqueue(msg) { var n = appendMsg(log, 'user queued', msg); n.title = 'Queued: sent when the current reply is done'; queue.push({ msg: msg, node: n }); qSave(); }
	function qDrain() { var m = queue.map(function (q) { return q.msg; }); queue.forEach(function (q) { q.node.remove(); }); queue = []; qSave(); return m; } // the queue emptied: its questions, in order
	function qNext(ok) {
		if (!queue.length) return;
		if (!ok) { backToBox(qDrain()); return; }
		qTail(); var q = queue.shift(); qSave(); send(null, q);
	}
	function send(resumeText, q) { // q = a queued entry whose turn has come (its bubble is already on screen)
		var resuming = (typeof resumeText === 'string'); // ONLY a string is a resume; an event/obj is a fresh send
		var msg = resuming ? resumeText : q ? q.msg : cta.value.trim(); if (!msg) return;
		if (!resuming && !q && inFlight) { clearInput(); hist.push(msg); hidx = hist.length; enqueue(msg); return; }
		log.bpOwn = 1; // this tab drives a turn itself: the cross-tab sync must not rebuild the pane for it (chatSync)
		if (!resuming && !q && BOOT.memberChat && claudeLoggedIn === false) { needClaude(function () { if (cta.value.trim() && !cbtn.disabled) send(); }); return; } // not connected: sign in first, text stays in the box
		clearRetry(); // a turn starts: the row of the one that failed before goes
		var userMsg = null;
		if (q) { userMsg = q.node; userMsg.className = 'msg user'; userMsg.title = ''; try { localStorage.setItem(pendKey, msg); } catch (e) {} }
		else if (!resuming) {
			try { localStorage.setItem(pendKey, msg); } catch (e) {} // localStorage net — same-device reload restore
			clearInput();
			hist.push(msg); hidx = hist.length;
			userMsg = appendMsg(log, 'user', msg);
		}
		var pending = appendMsg(log, 'assistant pending', '\u2026'); qTail();
		inFlight = true; bpPendingSends = bpPendingSends + 1;
		var opened = false, started = false, acc = '', settled = false, mid = set_bpMascotSeq(bpMascotSeq + 1);
		mascotEv('start', mid);
		function done(ok) { inFlight = false; bpPendingSends = bpPendingSends - 1; qNext(ok); } // ok = the reply arrived: the next queued question goes out
		// WSS ONLY \u2014 no POST fallback, no recovery polling. Durability comes from the
		// server: /chat/ask records the question at turn start and the daemon runs + persists
		// the answer regardless of this socket, so a dropped turn is never lost \u2014 it
		// resumes (and streams live) when the chat is reopened.
		// The daemon's error frame carries Claude's own message: show it, never a bare
		// "chat error" (2026-10-30: a Fable usage limit hid behind that for a day). A
		// usage limit gets a short actionable line — the picker switch now really
		// changes the model (bp-chat-ws respawns the warm process on a model change).
		function recorded() { return resuming || started; } // the server has this question in the transcript
		function where() { return recorded() ? ' \u2014 your question is kept: press Ask again under it' : ' \u2014 your text was restored'; }
		function chatErrNote(err) {
			err = String(err || '').trim();
			var lim = /reached your ([\w .-]{1,30}?) limit/i.exec(err);
			if (lim) return 'Claude Max ' + lim[1] + ' usage limit reached \u2014 pick another model next to the chat title and ' + (recorded() ? 'press Ask again under your question' : 'resend (your text was restored)');
			return (err ? 'chat error: ' + (err.length > 300 ? err.slice(0, 300) + '\u2026' : err) : 'chat error') + where();
		}
		// keepTurn: the socket dropped after the send, the turn may still run on the server (its bubble stays, as a recorded one's does).
		function fail(note, keepTurn) {
			if (settled) return; settled = true;
			mascotEv('fail', mid);
			pending.remove();
			var kept = keepTurn || recorded(), back = qDrain(); // nothing is sent behind a failed turn: the queued questions return to the box
			if (!kept) { if (userMsg) userMsg.remove(); back.unshift(msg); }
			if (!keepTurn) clearPending(); // recorded: the transcript has it; taken back: the box has it (boxKey)
			backToBox(back); if (!kept) cta.focus();
			if (kept) showRetry(msg);
			if (note) { toast(note, true); }
			done();
		}
		if (bridgeOff() && !BOOT.memberChat) { fail(BRIDGE_OFF_MSG, false); return; } // member-login mode: the chat runs in the member's own sandbox on their own Claude login
		var url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/blog/chat-ws';
		var ws; try { ws = new WebSocket(url); } catch (e) { fail('couldn\u2019t open the chat connection \u2014 try again', false); return; }
		var openTimer = setTimeout(function () { if (!opened) { try { ws.close(); } catch (e) {} fail('couldn\u2019t connect \u2014 try again', false); } }, 8000);
		ws.onopen = function () {
			opened = true; clearTimeout(openTimer);
			// No prepare round-trip \u2014 the daemon does WP work server-side (begin/persist).
			ws.send(JSON.stringify({ type: 'send', todo_id: w.todo.id, chat_id: chat ? chat.id : 0, message: msg, model: msel.value, resume: resuming }));
		};
		ws.onmessage = function (ev) {
			var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
			if (m.type === 'delta') { if (!acc) { pending.className = 'msg assistant'; mascotEv('delta', mid); } acc += m.text; paintMd(pending, acc); snapToEnd(); }
			else if (m.type === 'status') { if (!acc) { pending.textContent = m.text || '\u2026'; } else { paintMd(pending, acc); pending.appendChild(el('div', 'msg-doing', m.text || '\u2026')); } snapToEnd(); } // also what a tool call is doing ('Searching the web\u2026'), under the text so far // e.g. 'starting your workspace\u2026' (member chat cold start); deltas replace it
			else if (m.type === 'start') { started = true; if (m.chat_id) { ensureChat(m.chat_id); } } // daemon created/resolved the chat
			else if (m.type === 'done') { settled = true; mascotEv('done', mid, m.text || acc); refreshCals(true); if (m.chat_id) { ensureChat(m.chat_id); } showAnswer(pending, m.text || acc, msg); loadTodos().then(renderTodos).catch(function () {}); /* the chat may have renamed its todo (todo_set_title) */ try { ws.close(); } catch (e) {} done(true); }
			else if (m.type === 'busy') { try { ws.close(); } catch (e) {} fail('a reply is already in progress for this chat', false); }
			else if (m.type === 'error') { try { ws.close(); } catch (e) {} var authErr = AUTH_ERR.test(m.error || ''); fail(authErr ? (BOOT.memberChat ? 'Claude isn\u2019t connected' : 'Claude\u2019s login on the server expired') + where() : chatErrNote(m.error), false); if (authErr) { maybeLoginPrompt(m.error); if (BOOT.memberChat) { needClaude(askAgain); } } }
			// 'ping' is a keepalive \u2014 ignored.
		};
		ws.onclose = function () {
			if (settled) return;
			if (!opened) { fail('couldn\u2019t connect \u2014 try again', false); return; }
			// Opened + prepare ran, but the stream dropped before 'done'. The daemon keeps
			// running and persists, so a finished reply shows on reopen. Keep the user turn
			// (recorded server-side) and pendKey (so the text isn't lost).
			fail('connection dropped \u2014 if the reply finishes it\u2019ll be here when you reopen', true);
		};
	}
	cbtn.addEventListener('click', function () { send(); }); // wrap: never pass the click event as resumeText
	// Pre-warm the resident claude on first keystroke (EXISTING chats only — avoids
	// creating empty chats on a glance) so the first reply is already warm by send
	// time. Fire-and-forget over a short-lived WS; the daemon re-warms via --resume
	// if the process was idle-reaped (the hours-away case).
	var prewarmed = false;
	cta.addEventListener('input', function () {
		if (prewarmed || !chat || !chat.id) return;
		prewarmed = true;
		try {
			var ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/blog/chat-ws');
			ws.onopen = function () { try { ws.send(JSON.stringify({ type: 'warm', todo_id: w.todo.id, chat_id: chat.id, model: msel.value })); } catch (e) {} };
			ws.onmessage = function () { try { ws.close(); } catch (e) {} };
			ws.onerror = function () { try { ws.close(); } catch (e) {} };
			setTimeout(function () { try { ws.close(); } catch (e) {} }, 5000);
		} catch (e) {}
	});
	// On open: AUTO-RESUME any unanswered question. The server records every question
	// at turn start (/chat/ask), so a trailing user turn with no assistant after it is
	// an in-flight/unfinished ask — already on screen (rendered from the transcript
	// above); reconnect and drive it to completion (the daemon attaches us to a still-
	// running turn and replays its output, or re-runs it). This is what makes a
	// navigate-away question impossible to lose. No polling.
	var boxParts = []; // what goes back into the box on open, oldest first: a question that never reached the server, a queue with no turn to wait behind, the box text kept from before
	(function resumeUnanswered() {
		var t = (chat && chat.transcript) ? chat.transcript : [];
		var last = t.length ? t[t.length - 1] : null;
		// Reopened onto a trailing auth-failure answer → re-offer the 🔑 prompt.
		if (last && last.role === 'assistant') { maybeLoginPrompt(last.content); }
		if (last && last.role === 'user' && (last.content || '').trim()) {
			clearPending(); // server transcript is the durable truth now
			if (!(initialAsk && initialAsk.trim())) { send(last.content); }
			return;
		}
		// No server-side pending turn. Fall back to the same-device localStorage net:
		// a question typed+sent in the instant before /chat/ask landed (or while fully
		// offline) — restore it to the box so it isn't lost.
		var d; try { d = localStorage.getItem(pendKey); } catch (e) { d = null; }
		if (d) { boxParts.push(d); clearPending(); } // from here on it is box text (boxKey)
	})();
	(function restoreQueue() { // questions queued before a reload: behind the resumed turn again, else back into the box
		var saved; try { saved = JSON.parse(localStorage.getItem(qKey) || '[]'); } catch (e) { saved = []; }
		saved = (Array.isArray(saved) ? saved : []).filter(function (m) { return typeof m === 'string' && m.trim(); });
		if (!saved.length) return;
		if (inFlight) { saved.forEach(enqueue); return; }
		try { localStorage.removeItem(qKey); } catch (e) {}
		boxParts = boxParts.concat(saved);
	})();
	(function restoreBox() {
		var b; try { b = localStorage.getItem(boxKey); } catch (e) { b = null; }
		if (b && b.trim()) boxParts.push(b);
		if (boxParts.length) { cta.value = boxParts.join('\n\n'); boxKept = true; boxSave(); }
	})();

	// claude-code keys: ↑ first jumps to line start, ↑ again (at start) recalls
	// previous prompt; ↓ walks forward to the unsent draft; Esc Esc clears.
	var lastEsc = 0;
	cta.addEventListener('keydown', function (e) {
		if (e.key === 'Enter' && !e.shiftKey) {
			if (e.metaKey || e.ctrlKey) { // Ctrl/Cmd+Enter → newline (a textarea inserts none by default)
				e.preventDefault();
				if (!document.execCommand('insertText', false, '\n')) { cta.setRangeText('\n', cta.selectionStart, cta.selectionEnd, 'end'); }
				return;
			}
			e.preventDefault(); send(); return; // plain Enter → send
		}
		// Shift+Enter falls through → default newline
		if (e.key === 'Escape') {
			var now = Date.now();
			if (now - lastEsc < 600) { clearInput(); lastEsc = 0; } else { lastEsc = now; }
			return;
		}
		if (e.key === 'ArrowUp' && !e.shiftKey) {
			var pos = cta.selectionStart;
			var lineStart = cta.value.lastIndexOf('\n', pos - 1) + 1;
			if (pos > lineStart) { e.preventDefault(); cta.setSelectionRange(lineStart, lineStart); return; }
			if (lineStart === 0) { e.preventDefault(); histPrev(); }
			return; // mid-textarea line starts: default caret-up behavior
		}
		if (e.key === 'ArrowDown' && !e.shiftKey) {
			if (hidx < hist.length && cta.selectionStart === cta.value.length) { e.preventDefault(); histNext(); }
		}
	});

	// ---- file attach (chat runs in the member's sandbox = the first claw host (was one hardcoded host name: Unknown host, 2026-11-12); its claude may Read ~/.claw-uploads
	// only). Upload the image there, then drop the path into the message at the
	// caret — claude reads it when the message is sent.
	function attachImageToChat(file) {
		uploadFile((BOOT.claw_hosts || [])[0] || '', file).then(function (path) {
			cta.setRangeText(path + ' ', cta.selectionStart, cta.selectionEnd, 'end');
			cta.focus();
		}).catch(function (e) { toast('attach failed: ' + e.message, true); });
	}
	var fin = el('input'); fin.type = 'file'; fin.style.display = 'none'; // any file: an image is downscaled, anything else (a PDF) goes as-is
	fin.addEventListener('change', function () {
		if (fin.files && fin.files[0]) { attachImageToChat(fin.files[0]); fin.value = ''; }
	});
	sec.appendChild(fin);
	// Ctrl/Cmd+V with an image on the clipboard attaches it; text pastes untouched.
	cta.addEventListener('paste', function (e) {
		var items = (e.clipboardData && e.clipboardData.items) || [];
		for (var i = 0; i < items.length; i++) {
			if (items[i].kind === 'file' && items[i].type.indexOf('image/') === 0) {
				e.preventDefault(); attachImageToChat(items[i].getAsFile()); return;
			}
		}
	});

	// key toolbar under the input — same idea as the terminal's term-keys bar,
	// so the history/clear commands are reachable on mobile (no Esc/arrows there).
	// pointerdown + preventDefault keeps the textarea focused (phone keyboard stays up).
	var keys = el('div', 'term-keys chat-keys');
	// Half-typed thought + 🎤 Ask: whatever is already in the send box is kept
	// in front of the transcript (read at transcription time, so typing while
	// recording still counts) — the mic completes the sentence, never replaces it.
	if (chatMic) wireMic(chatMic, cta, { requestSubmit: function () { send(); } }, function (t) { var pre = cta.value.trim(); return pre ? pre + ' ' + t : t; }); // (button built with the send row above; send() exists by now)
	[['↑ prev', histPrev], ['↓ next', histNext], ['esc esc', clearInput],
		['📎', function () { fin.click(); }, true],
		['📋', function () {
			readClipboardImage().then(attachImageToChat).catch(function (e) { toast(e.message, true); });
		}, true]
	].forEach(function (k) {
		var b = el('button', 'term-key', k[0]);
		// 📎 and 📋 (k[2]) act on CLICK, not pointerdown: a touch pointerdown is not a user activation, so a
		// phone silently refuses the file picker and the clipboard read from it (2026-11-12). The
		// pointerdown preventDefault stays on every key (keeps the focus); the click still fires.
		b.type = 'button';
		b.addEventListener('pointerdown', function (e) { e.preventDefault(); if (!k[2]) k[1](); });
		if (k[2]) b.addEventListener('click', function () { k[1](); });
		keys.appendChild(b);
	});
	// 🛑 stop / ⟳ recycle live in the PAGE toolbar slot (#bp-chat-acts, built by
	// renderTodoView) — parity with the project head (was a 🗜 key-bar button).
	// ⟳ = compact: summarize into _bp_chat_summary + clear the session id (REST), THEN
	// drop the daemon's warm process over the WS — a live warm process would otherwise
	// keep answering on the OLD, uncompacted session until the 15-min idle reaper.
	// 🛑 = compact, then stop the warm process (Shift: stop now, no compact), with the
	// same "Also close this browser tab" rider as the project 🛑. History always stays;
	// the next question re-warms (summary-seeded after a compact, --resume otherwise).
	function chatWsOp(msg) { // one request/one reply over a throwaway chat-ws socket
		return new Promise(function (resolve, reject) {
			var ws; try { ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/blog/chat-ws'); } catch (e) { reject(new Error('couldn’t open the chat connection')); return; }
			var t = setTimeout(function () { try { ws.close(); } catch (e) {} reject(new Error('the chat daemon didn’t answer')); }, 8000);
			ws.onopen = function () { try { ws.send(JSON.stringify(msg)); } catch (e) { clearTimeout(t); reject(e); } };
			ws.onmessage = function (ev) {
				var r; try { r = JSON.parse(ev.data); } catch (e) { return; }
				if (!r || r.type === 'ping') return;
				clearTimeout(t); try { ws.close(); } catch (e) {} resolve(r);
			};
			ws.onerror = function () { clearTimeout(t); reject(new Error('chat connection failed')); };
		});
	}
	function chatStopWarm() { // drop the daemon's resident process for this chat (no-op when cold)
		if (!chat) return Promise.resolve({ type: 'stopped' });
		return chatWsOp({ type: 'stop', todo_id: w.todo.id, chat_id: chat.id }).then(function (r) {
			if (r.type === 'busy') throw new Error('a reply is in progress — wait for it to finish');
			if (r.type === 'error') throw new Error(r.error || 'stop failed');
			return r;
		});
	}
	function chatCompact() { // summarize + reset (server), then drop the warm process so it takes effect now
		return api('POST', BP + 'todo/' + w.todo.id + '/chat/compact', { chat_id: chat.id }).then(chatStopWarm);
	}
	var chatActs = document.getElementById('bp-chat-acts');
	if (chatActs) {
		chatActs.innerHTML = '';
		var cStop = el('button', 'term-att', '🛑'); cStop.type = 'button';
		cStop.title = 'Compact, then stop this chat session (Shift+click: stop now, no compact)';
		var cRec = el('button', 'term-att bp-head-sync', '⟳'); cRec.type = 'button';
		cRec.id = 'bp-chat-recycle'; // (Ctrl/Cmd)+Shift+S lands here on a todo (bpRecyclePlus)
		scTitle(cRec, 'Compact this chat — summarize + reset the session so replies stay fast (history kept) —', 'checkpoint');
		function chatBusy(on, which) { cStop.disabled = cRec.disabled = on; cStop.classList.remove('spin'); cRec.classList.remove('spin'); if (on) which.classList.add('spin'); }
		cRec.addEventListener('click', function () {
			if (cRec.disabled) return;
			if (!chat) { toast('no chat to compact yet', true); return; }
			chatBusy(true, cRec); var wait = bpWait('Compacting chat… (summarizing — a long chat takes a minute or two)');
			chatCompact().then(function () { toast('chat compacted — replies will be fast again'); })
				.catch(function (e) { toast('compact failed: ' + e.message, true); })
				.then(function () { wait.done(); chatBusy(false); });
		});
		function stopChat(compactFirst, closeTab) {
			chatBusy(true, cStop);
			var tail = closeTab ? ', then closing this tab' : '';
			var wait = bpWait(compactFirst ? 'Compacting chat' + tail + '… (summarizing — a long chat takes a minute or two)' : 'Stopping chat session' + tail + '…');
			var p = compactFirst
				? chatCompact().catch(function (e) { if (/nothing to compact/i.test(e.message)) return chatStopWarm(); throw e; }) // a 1-turn chat: nothing to summarize, just stop
				: chatStopWarm();
			p.then(function () {
				toast('chat session stopped' + (compactFirst ? ' (compacted — history kept)' : ''));
				if (closeTab) { wait.set('Closing this tab…'); closeThisTab(); } else { wait.done(); }
			}).catch(function (e) { wait.done(); toast('stop failed: ' + e.message, true); })
				.then(function () { chatBusy(false); });
		}
		cStop.addEventListener('click', function (ev) {
			if (cStop.disabled) return;
			if (!chat) { toast('no chat session to stop', true); return; }
			var now = !!ev.shiftKey;
			bpAsk(Object.assign({
				title: 'Confirm',
				body: now ? 'Stop this chat session now, without compacting? History is kept; the next question re-warms it.'
					: 'Compact this chat (summarize + reset the session so it resumes fast), then stop its session? History is kept. (Shift+click 🛑, or Shift+click this button, to stop now without compacting.)',
				okLabel: now ? 'Stop now' : 'Compact & stop', danger: now
			}, closeTabRider())).then(function (ok) {
				if (!ok) return;
				stopChat(!now && !ok.shift, !!ok.check);
			});
		});
		chatActs.appendChild(cStop); chatActs.appendChild(cRec);
	}
	keys.appendChild(msel); // the model picker: in the bottom bar, first of its right-hand group (as in a project's terminal bar)
	keys.appendChild(buildCalButton('term-key', 'Calendar of this task', function () { showView('calendar', 0, { todo: w.todo.id }); }, 't' + w.todo.id));
	buildWhenButtons(w).forEach(function (b) { keys.appendChild(b); });
	keys.appendChild(maxBtn()); // ⤢ whole-tab maximize, after the picker
	bpOverflow(keys, 'term-key');
	sec.appendChild(keys);
	box.appendChild(sec);
	// Land on the LATEST exchange. The per-append scrolls during the build above
	// happen before layout (scrollHeight is still 0), so navigating back to a
	// todo showed the TOP of the history. Scroll after layout — twice, since the
	// pane's split sizing can settle a beat later.
	function snapToEnd() { log.scrollTop = log.scrollHeight; }
	requestAnimationFrame(snapToEnd);
	setTimeout(snapToEnd, 150);

	// Quick-ask from the new-todo box: fire the first turn automatically, on
	// Haiku (fast — these are the snappy "quick answer" path). Set the picker so
	// the choice is visible; not persisted, so other chats keep your default.
	if (initialAsk && initialAsk.trim()) { msel.value = 'haiku'; cta.value = initialAsk.trim(); send(); }
}
function appendMsg(log, role, text) { var m = el('div', 'msg ' + role, text); log.appendChild(m); log.scrollTop = log.scrollHeight; return m; }

// Post-process an assistant answer: extract HTTP image URLs (render inline),
// extract other HTTP URLs (render as buttons below prose), leave clean text.
function renderRichContent(text, msgEl) {
	var urlRe = /https?:\/\/[^\s<>"]+/g;
	var imgRe = /\.(jpe?g|png|gif|webp)(\?[^\s]*)?$/i;
	// BARE image URLs embed as <img>, other BARE URLs move to a link-button row.
	// URLs inside code (fences/spans) or markdown [t](url)/![alt](url) syntax stay
	// put — mdToHtml renders those inline.
	var zones = [], zre = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g, zm;
	while ((zm = zre.exec(text)) !== null) zones.push([zm.index, zm.index + zm[0].length]);
	function inCode(idx) { return zones.some(function (z) { return idx >= z[0] && idx < z[1]; }); }
	var parts = [], last = 0, m2;
	while ((m2 = urlRe.exec(text)) !== null) {
		if (inCode(m2.index) || text.slice(m2.index - 2, m2.index) === '](') continue;
		var url = m2[0].replace(/[.,;:!?)\]'"]+$/, '');
		if (last < m2.index) parts.push({ t: 'tx', v: text.slice(last, m2.index) });
		parts.push({ t: imgRe.test(url) ? 'im' : 'lk', v: url });
		last = m2.index + url.length;
	}
	if (last < text.length) parts.push({ t: 'tx', v: text.slice(last) });
	var prose = parts.filter(function (p) { return p.t === 'tx'; }).map(function (p) { return p.v; }).join('').trim();
	if (prose) { var body = document.createElement('div'); body.className = 'msg-body'; body.innerHTML = mdToHtml(prose); msgEl.appendChild(body); }
	parts.filter(function (p) { return p.t === 'im'; }).forEach(function (p) {
		var img = document.createElement('img'); img.src = p.v; img.className = 'chat-img'; img.alt = ''; msgEl.appendChild(img);
	});
	var lks = parts.filter(function (p) { return p.t === 'lk'; });
	if (lks.length) {
		var row = document.createElement('div'); row.className = 'chat-links';
		lks.forEach(function (p) {
			var a = document.createElement('a'); a.href = p.v; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.className = 'chat-link-btn';
			try { a.textContent = new URL(p.v).hostname.replace(/^www\./, ''); } catch (e) { a.textContent = p.v.slice(0, 50); }
			a.title = p.v; row.appendChild(a);
		});
		msgEl.appendChild(row);
	}
}

// Append an assistant answer with stacked "q+a" / "+" controls at its
// bottom-right that copy the answer (and optionally its question) to the end
// of the todo body, then auto-save.
function appendAnswer(log, answer, question, saveTodo) {
	var m = el('div', 'msg assistant');
	renderRichContent(answer, m);
	log.appendChild(m); log.scrollTop = log.scrollHeight;
	function copyToBody(html) {
		var tb = document.getElementById('bp-todo-body'); // the member's own action: one step of the task's undo history (not a change from elsewhere)
		if (tb) { if (tb._undo) undoFlush(tb._undo); tb.innerHTML = tb.innerHTML + html; if (tb._undo) undoFlush(tb._undo); }
		if (saveTodo) saveTodo();
		toast('added to task body');
	}
	var acts = el('div', 'msg-actions');
	var qa = el('button', 'msg-act qa', 'q+a'); qa.title = 'Copy question + answer to the task body';
	var plus = el('button', 'msg-act plus', '+'); plus.title = 'Copy this answer to the task body';
	var clip = el('button', 'msg-act clip', '📋'); clip.title = 'Copy answer text to clipboard';
	qa.addEventListener('click', function () { copyToBody(toHtml(question || '') + mdToHtml(answer)); });
	plus.addEventListener('click', function () { copyToBody(mdToHtml(answer)); });
	clip.addEventListener('click', function () {
		navigator.clipboard.writeText(answer).then(function () { toast('copied to clipboard'); }, function () { toast('clipboard not available', true); });
	});
	acts.appendChild(qa); acts.appendChild(plus); acts.appendChild(clip);
	m.appendChild(acts);
	return m;
}
// Minimal dependency-free markdown → safe HTML, for Claude's chat answers and
// the q+a/+ copy-to-body path. Unlike toHtml (which passes stored HTML through),
// this ALWAYS escapes the source first — so an answer containing `<stdio.h>` or
// `Vector<T>` can never inject markup (toHtml's `<` sniff mangled those).
// Blocks: ``` fences, # headings, -/*/+ and 1. lists (2-space nesting),
// > blockquotes, | tables, --- rules, paragraphs (single \n = <br>).
// Inline: `code`, **bold**, *em*, ~~strike~~, [t](url), ![alt](url), bare URLs.
// Emits with NO raw newlines between blocks — .msg is white-space:pre-wrap.
function mdToHtml(src) {
	src = String(src || '').replace(/\r\n?/g, '\n');
	function esc(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
	var tok = []; // placeholder store: finished inline HTML the later passes must not touch
	function stash(html) { tok.push(html); return '\x00' + (tok.length - 1) + '\x00'; }
	function inline(s) {
		s = esc(s);
		s = s.replace(/`([^`\n]+)`/g, function (_, c) { return stash('<code>' + c + '</code>'); });
		s = s.replace(/!\[([^\]]*)\]\((https?:[^)\s]+)\)/g, function (_, alt, u) { return stash('<img src="' + u + '" alt="' + alt + '" class="chat-img">'); });
		s = s.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, function (_, t, u) { return stash('<a href="' + u + '" target="_blank" rel="noopener noreferrer">' + t + '</a>'); });
		s = s.replace(/https?:\/\/[^\s<>\x00]+/g, function (u) {
			u = u.replace(/(?:[.,;:!?)\]']|&quot;)+$/, '');
			return stash('<a href="' + u + '" target="_blank" rel="noopener noreferrer">' + u + '</a>');
		});
		s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
		s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>').replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
		s = s.replace(/\*([^*\n]+)\*/g, '<em>$1</em>').replace(/(^|\s)_([^_\n]+)_(?=\s|$)/g, '$1<em>$2</em>');
		return s.replace(/\x00(\d+)\x00/g, function (_, n) { return tok[+n]; });
	}
	var lines = src.split('\n'), out = [], i = 0, para = [], lists = [];
	function flushPara() { if (para.length) { out.push('<p>' + para.map(inline).join('<br>') + '</p>'); para = []; } }
	function closeLists() { while (lists.length) out.push('</li></' + lists.pop().t + '>'); }
	function flushBlocks() { flushPara(); closeLists(); }
	function cells(row) { return row.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map(function (c) { return c.trim(); }); }
	while (i < lines.length) {
		var ln = lines[i], m;
		if (/^\s*```/.test(ln)) { // fenced code (tolerate a missing closer at EOF)
			flushBlocks();
			var code = [];
			for (i++; i < lines.length && !/^\s*```\s*$/.test(lines[i]); i++) code.push(lines[i]);
			i++;
			out.push('<pre><code>' + esc(code.join('\n')) + '</code></pre>');
			continue;
		}
		if ((m = ln.match(/^(#{1,6})\s+(.*)$/))) { flushBlocks(); out.push('<h' + m[1].length + '>' + inline(m[2]) + '</h' + m[1].length + '>'); i++; continue; }
		if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(ln)) { flushBlocks(); out.push('<hr>'); i++; continue; }
		if ((m = ln.match(/^(\s*)(?:([-*+])|(\d{1,3})[.)])\s+(.*)$/))) {
			flushPara();
			var d = Math.min(Math.floor(m[1].replace(/\t/g, '  ').length / 2), 5), t = m[2] ? 'ul' : 'ol';
			while (lists.length && lists[lists.length - 1].d > d) out.push('</li></' + lists.pop().t + '>');
			var top = lists[lists.length - 1];
			if (top && top.d === d && top.t !== t) { out.push('</li></' + lists.pop().t + '>'); }
			if (!lists.length || lists[lists.length - 1].d < d) { out.push('<' + t + '>'); lists.push({ t: t, d: d }); }
			else out.push('</li>');
			out.push('<li>' + inline(m[4]));
			i++; continue;
		}
		if (/^\s*>/.test(ln)) {
			flushBlocks();
			var q = [];
			for (; i < lines.length && /^\s*>/.test(lines[i]); i++) q.push(lines[i].replace(/^\s*> ?/, ''));
			out.push('<blockquote>' + q.map(inline).join('<br>') + '</blockquote>');
			continue;
		}
		if (ln.indexOf('|') !== -1 && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s:|-]*$/.test(lines[i + 1])) {
			flushBlocks();
			var tbl = ['<table><tr>' + cells(ln).map(function (c) { return '<th>' + inline(c) + '</th>'; }).join('') + '</tr>'];
			for (i += 2; i < lines.length && lines[i].indexOf('|') !== -1; i++)
				tbl.push('<tr>' + cells(lines[i]).map(function (c) { return '<td>' + inline(c) + '</td>'; }).join('') + '</tr>');
			out.push(tbl.join('') + '</table>');
			continue;
		}
		if (!ln.trim()) { flushBlocks(); i++; continue; }
		if (lists.length) { out.push('<br>' + inline(ln.trim())); i++; continue; } // continuation line inside a list item
		para.push(ln); i++;
	}
	flushBlocks();
	return out.join('');
}
// Progressive paint for a STREAMING answer: render the partial markdown so far,
// auto-closing a dangling code fence so mid-stream code doesn't flash raw.
function paintMd(elm, text) {
	if (((text.match(/^\s*```/gm) || []).length) % 2) text += '\n```';
	elm.innerHTML = mdToHtml(text);
}
