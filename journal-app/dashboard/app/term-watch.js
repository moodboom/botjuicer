import { BOOT, BP, POLL_MS, api, el, state, toast } from './core.js';
import { bpMascotT } from './minds.js';
import { loadClaw } from './data.js';
import { claudeLoggedIn, claudeOptional, needClaude, set_claudeLoggedIn } from './claude.js';
import { seatLabel } from './term-attach.js';
import { paneSessionEnded } from './term-embed.js';
// A deliberate sandbox restart (cli `sandbox restart`, a base-image update) drops every terminal's WebSocket; ttyd then shows its
// own raw "Reconnecting..." / "Press ⏎ to Reconnect". This watcher looks for that prompt in the (same-origin) terminal frame once
// a second; when it appears it asks `claw/sandbox/updating` (kv-only) and, if the restart is ours, covers the pane with a calm
// "Updating your workspace" card, polls until the flag clears (the new sandbox answers; its sessions are already restored on
// --continue) and reloads the frame itself - the member presses nothing. Not our restart = ttyd's own reconnect is left alone.
function ttydLost(ifr) {
	try {
		var ds = ifr.contentDocument.querySelectorAll('div'), i, t;
		for (i = 0; i < ds.length; i++) { if (ds[i].childElementCount) continue; t = ds[i].textContent; if (t && t.length < 40 && /^(Reconnecting|Press .{0,3} to Reconnect)/.test(t.trim())) return true; }
	} catch (e) { /* frame not ready / navigating */ }
	return false;
}
// Disconnect recording (2026-11-20, the "Reconnecting..." drops): the drops start in the browser, so the evidence is here. The
// ttyd frame is same-origin: its WebSocket constructor is wrapped (as early as the new document exists, and again after every
// frame load) so every terminal socket reports its close - code, clean or not, how long it was open, how long since the last
// message, whether the tab was hidden, whether the network just changed, and whether a plain request to the site works at
// that moment - to `claw/wslog`, which prints one line per event in the app log. Closes caused by leaving the page are flagged.
var wsLog = { q: [], tm: null, net: '', netAt: 0, hidAt: document.hidden ? Date.now() : 0, leaving: false, tab: Math.random().toString(36).slice(2, 8) };
(function () {
	function net(n) { return function () { wsLog.net = n; wsLog.netAt = Date.now(); }; }
	window.addEventListener('online', net('online')); window.addEventListener('offline', net('offline'));
	try { if (navigator.connection) navigator.connection.addEventListener('change', net('change')); } catch (e) {}
	document.addEventListener('visibilitychange', function () { wsLog.hidAt = document.hidden ? Date.now() : 0; });
	window.addEventListener('pagehide', function () { wsLog.leaving = true; });
})();
function wsLogSend() {
	wsLog.tm = null;
	var evs = wsLog.q.splice(0, 20); if (!evs.length) return;
	api('POST', BP + 'claw/wslog', { events: evs }).catch(function () {});
	if (wsLog.q.length) wsLog.tm = setTimeout(wsLogSend, 2000);
}
function wsLogClose(ev, st) {
	var now = Date.now(), e = {
		t: now, sess: st.sess, tab: wsLog.tab, code: ev.code, reason: String(ev.reason || ''), clean: !!ev.wasClean, opened: !!st.open,
		age: now - (st.open || st.made), idle: st.last ? now - st.last : -1, msgs: st.n, err: !!st.err,
		hidden: document.hidden, focus: document.hasFocus(), online: navigator.onLine, unload: !!(st.unload || wsLog.leaving),
		net: wsLog.net, netAgo: wsLog.netAt ? now - wsLog.netAt : -1, hiddenFor: wsLog.hidAt ? now - wsLog.hidAt : 0, ua: navigator.userAgent
	};
	function push() { wsLog.q.push(e); if (wsLog.q.length > 60) wsLog.q.shift(); if (!wsLog.tm) wsLog.tm = setTimeout(wsLogSend, 1500); }
	if (e.unload) { push(); return; }
	// can a plain request reach the site right now? (a network-wide break fails here too; a socket-only break does not)
	var t0 = Date.now(), fin = false;
	function end(r) { if (fin) return; fin = true; e.probe = r; e.probeMs = Date.now() - t0; push(); }
	try { fetch('/healthz', { cache: 'no-store' }).then(function (r) { end('http' + r.status); }, function (x) { end('fail:' + ((x && x.message) || '')); }); } catch (x) { end('throw'); }
	setTimeout(function () { end('timeout'); }, 8000);
}
function wsHook(win, sess, onLeave) {
	var O;
	try { O = win.WebSocket; if (!O || O.__bp) return false; } catch (e) { return false; }
	var st0 = { unload: false };
	try { win.addEventListener('pagehide', function () { st0.unload = true; if (onLeave) onLeave(); }); } catch (e) {}
	function W(url, protos) {
		var ws = protos === undefined ? new O(url) : new O(url, protos);
		var st = { sess: sess, made: Date.now(), open: 0, last: 0, n: 0, err: false };
		ws.addEventListener('open', function () { st.open = Date.now(); });
		ws.addEventListener('message', function () { st.last = Date.now(); st.n++; });
		ws.addEventListener('error', function () { st.err = true; });
		ws.addEventListener('close', function (ev) { st.unload = st0.unload; try { wsLogClose(ev, st); } catch (e) {} });
		return ws;
	}
	W.prototype = O.prototype; W.CONNECTING = 0; W.OPEN = 1; W.CLOSING = 2; W.CLOSED = 3; W.__bp = true;
	try { win.WebSocket = W; } catch (e) { return false; }
	return true;
}
export function watchSocket(ifr, s) {
	var sess = String((s && s.name) || '').slice(-40), until = Date.now() + 20000;
	var tm = null;
	function hook() { try { if (ifr.contentWindow && ifr.contentWindow.location.href !== 'about:blank') wsHook(ifr.contentWindow, sess, fast); } catch (e) {} }
	// the fast poll catches a new document before ttyd's script opens its first socket: at creation, and again whenever the
	// frame's document goes away (a reload); `load` is the late safety net (it still covers every reconnect of that document)
	function fast() {
		until = Date.now() + 20000;
		if (tm) return;
		tm = setInterval(function () { hook(); if (Date.now() > until || !document.body.contains(ifr)) { clearInterval(tm); tm = null; } }, 15);
	}
	fast();
	ifr.addEventListener('load', hook);
}
// The same watcher sees a terminal that ENDED (owner 2026-12-23: after Stop the pane stayed on a black terminal with "[exited]" and ttyd's
// "Press ⏎ to Reconnect"): compact-and-stop ends the session from inside the workspace and so does /exit typed in Claude, and ttyd then
// shows that prompt at once. Not our restart = ask for a FRESH session list; when the session is really gone the pane goes back to its
// ▶ start state now (paneSessionEnded). A list that still holds it (a dropped connection, a scan that failed) leaves ttyd's own
// reconnect alone. Asked every 2.5 s for the first tries, then every 15 s; never while the tab is hidden (a listing wakes a workspace).
export function watchUpdating(wrap, ifr, s) {
	var asked = 0, cover = null, rig = null, tries = 0;
	function ended() {
		if (!s || !s.name) return;
		loadClaw(true, true).then(function (ok) {
			if (!ok || cover || !document.body.contains(ifr)) return;
			if (state.claw.some(function (c) { return c.host === s.host && c.name === s.name; })) return;
			// a beat later: a Stop that waits for this session (waitForClawGone) saw the same list and repaints with its own words first
			setTimeout(function () { if (paneSessionEnded(s)) toast('The session on ' + seatLabel(s) + ' has ended.'); }, 50);
		});
	}
	function done() {
		try { ifr.contentWindow.location.reload(); } catch (e) { ifr.src = ifr.src; }
		setTimeout(function () { if (rig) rig.destroy(); if (cover) cover.remove(); cover = rig = null; }, 900); // the frame paints the restored session underneath first
	}
	function poll() {
		if (!document.body.contains(ifr)) { if (rig) rig.destroy(); return; }
		api('GET', BP + 'claw/sandbox/updating').then(function (r) { if (r && r.updating) setTimeout(poll, 700); else done(); }, function () { setTimeout(poll, 1500); });
	}
	var tm = setInterval(function () {
		if (!document.body.contains(ifr)) { clearInterval(tm); return; }
		if (cover || document.hidden) return;
		if (!ttydLost(ifr)) { tries = 0; return; }
		if (Date.now() - asked < (tries > 8 ? 15000 : 2500)) return;
		asked = Date.now(); tries++;
		api('GET', BP + 'claw/sandbox/updating').then(function (r) {
			if (cover || !document.body.contains(ifr)) return;
			if (!r || !r.updating) { ended(); return; }
			cover = el('div', 'term-updating');
			var face = el('div', 'term-updating-face'); cover.appendChild(face);
			if (window.BPMascot) { rig = window.BPMascot.mount(face, { size: 72 }); rig.set('thinking'); }
			cover.appendChild(el('div', 'term-updating-t', 'Updating your workspace'));
			cover.appendChild(el('div', 'term-updating-s', 'Your sessions resume in a few seconds, each on its conversation.'));
			wrap.appendChild(cover);
			setTimeout(poll, 700);
		}, function () {});
	}, 1000);
}
// Terminal asking (member sandbox): a Claude Code session in one of their terminals waits on them (permission prompt, question).
// GET claw/sandbox/attention (never starts the sandbox) every 5 s while the tab is visible and the sandbox is running, 30 s when it
// is not; nothing while hidden (the first visible moment polls at once); one request in flight; started once, after the mascot mounts.
// The context bar of the project in view: the session's context size after its last finished reply (`ctx` tokens, written by the claw-attention
// hook at Stop, carried on this poll), against the window the launcher pins (claw-attach CLAUDE_CODE_AUTO_COMPACT_WINDOW).
export var CTX_WINDOW = 1000000, bpCtxPaint = null, bpCtxLast = [];
export function ctxTokens(n) { return n >= 999500 ? (Math.round(n / 100000) / 10) + 'M' : n >= 1000 ? Math.round(n / 1000) + 'k' : String(n); }
var bpTermWatch = false;
export function watchTerminals() {
	if (bpTermWatch) return; bpTermWatch = true;
	var tm = null, busy = false;
	function sched(ms) { if (tm) clearTimeout(tm); tm = null; if (document.visibilityState === 'visible') tm = setTimeout(tick, ms); }
	function tick() {
		if (tm) clearTimeout(tm); // a tick that did not come from its own timer (⟳, the tab shown again) must not leave that timer running: each one was one more poll for good
		tm = null; if (busy || document.visibilityState !== 'visible') return;
		busy = true;
		api('GET', BP + 'claw/sandbox/attention', undefined, false, POLL_MS).then(function (r) {
			busy = false; if (bpMascotT) bpMascotT.terminal(!!(r && r.asking));
			bpCtxLast = (r && r.sessions) || []; if (bpCtxPaint) bpCtxPaint(bpCtxLast); // the project's context bar (mountProject)
			// The Claude sign-in ended while this page was open (every terminal now asks for /login): the Connect step comes back, once.
			if (r && r.logged_in === false && BOOT.memberChat && claudeLoggedIn === true && !claudeOptional) { set_claudeLoggedIn(false); needClaude(); }
			sched(r && r.running ? 5000 : 30000);
		}, function () { busy = false; sched(30000); });
	}
	document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') { if (!busy) tick(); } else if (tm) { clearTimeout(tm); tm = null; } });
	tick();
}

// Setters for the variables that another module assigns (generated by dev/spa-split: an imported name cannot be assigned).
export function set_bpCtxPaint(v) { return bpCtxPaint = v; }
