import { BOOT, BP, api, el, state, toast } from './core.js';
import { bpAsk } from './ui.js';
import { repoName } from './data.js';
import { BP_MODELS } from './models.js';
import { xtermOf } from './terminal.js';
import { clearTermActions, embedTerminal } from './term-embed.js';
// ---- second seat (owner 2026-11-27, docs/design/second-seat.md): a project may have a SECOND session in its own clone of the repo. The pane
// shows ONE seat at a time (a seat 1 / seat 2 selector in its head, remembered per project); every session action in the pane (embed, ▶ start,
// 🛑, ⟳, model, key bar, links) acts on the embedded session, so only the lookups below need to know the seat.
export var bpTermSeat = null; // the project pane's seat selector (built by mountProject; placed left of the model: the key bar with a session, the start view without one)
export var bpSeatChanged = null; // set by the open project pane: (path, on) after project settings add or remove the second seat
function projHasSeat2(path) { var q = (state.projects || []).filter(function (x) { return (x.path || x.full_path) === path; })[0]; return !!(q && q.seat2); }
export function sessSeat(s) { return s && s.seat === 2 ? 2 : 1; } // claw/sessions marks only a second-seat session (seat: 2)
// The member-facing name of where a terminal session runs: `seat 1` / `seat 2` for the sandbox host (the member's one runtime; the code's
// own host value stays 'sandbox'), the raw host name for anything else. EVERY message that names a session's host goes through this.
export function seatLabel(s) { var h = s && s.host; return !h || h === 'sandbox' ? 'seat ' + sessSeat(s) : h; }
// What a member is told about the second seat (owner 2026-12-08): before it is added (Add / Cancel) and the first time seat 2 is chosen
// for a project in this browser (Okay).
export var SEAT2_INFO = 'A second seat will be created in a new folder with a new session. By default it will use branch main, the same used by the first seat. If you intend to do changes during the seat 2 session, it is recommended that you do that work in a new branch, so you can control when the work is merged with the main branch.';
export function seat2Intro(path) {
	try { if (localStorage.getItem('bp_seat2_seen:' + path)) return; localStorage.setItem('bp_seat2_seen:' + path, '1'); } catch (e) { return; }
	bpAsk({ title: 'Second seat', body: SEAT2_INFO, okLabel: 'Okay', noCancel: true });
}
export function paneSeat(proj) {
	var path = proj && (proj.path || proj.full_path);
	if (!path || !projHasSeat2(path)) return 1;
	try { return localStorage.getItem('bp_seat:' + path) === '2' ? 2 : 1; } catch (e) { return 1; }
}
export function setPaneSeat(path, n) { try { if (n === 2) localStorage.setItem('bp_seat:' + path, '2'); else localStorage.removeItem('bp_seat:' + path); } catch (e) {} }
export function clawForProject(proj, seat) {
	var rn = repoName(proj && proj.path), want = seat || paneSeat(proj);
	if (!rn) return [];
	return state.claw.filter(function (s) {
		return sessSeat(s) === want && ((s.project && (s.project.toLowerCase() === (proj.path || '').toLowerCase() || repoName(s.project) === rn)) ||
			(s.cwd && repoName(s.cwd) === rn) ||
			(s.name && s.name.toLowerCase().indexOf(rn) !== -1));
	});
}
export function clawUrl(s) {
	// 3rd arg = cwd, so claw-attach can create-and-run claude (born attached) if
	// the session isn't up yet; harmless for a plain reattach (session exists).
	// 4th arg = model (optional): a fresh START bakes it into `claude --model <m>`
	// so the session is born on the chosen model — no fragile respawn-to-switch.
	// claw-attach uses it ONLY on create, so passing it on a reattach is a no-op.
	return BOOT.claw_url + (BOOT.claw_url.indexOf('?') === -1 ? '?' : '&') +
		'arg=' + encodeURIComponent(s.host) + '&arg=' + encodeURIComponent(s.name) +
		'&arg=' + encodeURIComponent(s.cwd || '') +
		(s.start ? '&arg=' + encodeURIComponent(s.model || '-') + '&arg=start-' + (s._startId || (s._startId = Date.now().toString(36) + Math.random().toString(36).slice(2, 8))) // 5th arg: explicit ▶ start clears a 🛑 "stopped" marker ('-' = no model pin); the id makes it count once (a ttyd reconnect of this pane repeats the URL)
			+ (s.resume ? '&arg=' + encodeURIComponent(s.resume) : '') // 6th arg: the conversation the new session starts inside (claw-attach: only on create, only when it exists)
			: (s.model ? '&arg=' + encodeURIComponent(s.model) : ''));
}
// The model a fresh ▶ start should launch on, remembered per-project so the last
// choice sticks. Defaults to the first BP_MODELS entry (the fleet default) until
// the user picks one — so a session comes up on the chosen model with no respawn.
export function startModelFor(proj) {
	try { return localStorage.getItem('bp_startmodel:' + (proj && proj.path)) || (BP_MODELS[0] && BP_MODELS[0][0]) || ''; } catch (e) { return (BP_MODELS[0] && BP_MODELS[0][0]) || ''; }
}
export function rememberStartModel(proj, m) {
	try { localStorage.setItem('bp_startmodel:' + (proj && proj.path), m); } catch (e) {}
}
// "Terminal blank or garbled?" self-diagnosis. A blank claw pane is either a real
// server/session problem OR this browser's canvas/GPU failing to composite the
// pixels — and that second class is INVISIBLE to JS (the canvas backing store
// looks painted; only the physical screen is blank), so the app CANNOT auto-detect
// it. Instead we let the human (the only reliable detector) tap this, then fetch
// server-side truth — bp/v1/claw/health double-samples the session's attached tmux
// clients — and tell them definitively which side is at fault. See the journal-claw
// skill "TRIAGE FIRST" note. Facts → verdict: no session → ▶ start; session up but
// no attached client → reconnect/reload; client attached (browser IS receiving) but
// the user sees blank → it's this device's GPU/canvas (quit browser / zoom / reboot).
// CLIENT-side truth for the blank-pane diagnostic (2026-09-14): everything the
// same-origin ttyd iframe can tell us in ONE tick — so a blank is judged on what
// xterm itself holds and draws, not on server-side sizes read at another instant
// (the owner resizes windows constantly; cross-instant size comparisons are lag).
// Read-only; renders a <pre> with a copy button so it can be pasted to a session.
function tabTruth() {
	var wrap = el('div', 'bp-diag-note'), lines = [], res = { el: wrap, hasTerm: false, pristine: false, age: 0 };
	function L(k, v) { lines.push(k + ': ' + v); }
	try {
		var ifr = document.querySelector('#bp-term .term-frame');
		L('page', 'visibility=' + document.visibilityState + ' focus=' + document.hasFocus() + ' dpr=' + window.devicePixelRatio + ' win=' + window.innerWidth + 'x' + window.innerHeight);
		if (!ifr) { L('iframe', 'NONE in #bp-term'); }
		else {
			var r = ifr.getBoundingClientRect();
			res.age = Date.now() - (+ifr.dataset.bpAt || Date.now());
			L('iframe', Math.round(r.width) + 'x' + Math.round(r.height) + 'px top=' + Math.round(r.top) + ' display=' + getComputedStyle(ifr).display + ' src=' + (ifr.src || '').replace(/^https?:\/\/[^/]+/, '').slice(0, 80));
			var doc = ifr.contentDocument, cw = ifr.contentWindow;
			L('doc', doc ? ('ready=' + doc.readyState + ' fonts=' + (doc.fonts ? doc.fonts.status + ' mono13=' + doc.fonts.check('13px "Liberation Mono"') : 'n/a') + ' vis=' + doc.visibilityState) : 'UNREACHABLE');
			var t = xtermOf(ifr);
			if (!t) L('xterm', 'NO terminal object (page still loading, or ttyd bundle changed)');
			else {
				var b = t.buffer.active, filled = 0, top = b.viewportY;
				for (var i = 0; i < t.rows; i++) { var ln = b.getLine(top + i); if (ln && ln.translateToString(true).trim()) filled++; }
				res.hasTerm = true; res.pristine = (filled === 0 && b.cursorX === 0 && b.cursorY === 0 && b.type !== 'alternate' && b.length <= t.rows);
				L('xterm', t.cols + 'x' + t.rows + ' buffer=' + b.length + ' lines viewportY=' + top + ' cursor=' + b.cursorX + ',' + b.cursorY + ' alt=' + (b.type === 'alternate') + ' visibleRowsWithText=' + filled + '/' + t.rows);
				// xterm's write pipeline: data handed to term.write() queues in
				// _writeBuffer and is parsed on a timer — a deep queue means data
				// ARRIVED but never got parsed; a zero-count wrapper means the ttyd
				// client never called write() at all (WS data not reaching JS).
				if (!t.__bpWrap) { t.__bpWrap = { n: 0, bytes: 0, last: 0 }; var ow = t.write; t.write = function (d, cb) { t.__bpWrap.n++; t.__bpWrap.bytes += (d && d.length) || 0; t.__bpWrap.last = Date.now(); return ow.call(t, d, cb); }; }
				var wb = t._core && t._core._writeBuffer;
				L('write', 'calls=' + t.__bpWrap.n + ' bytes=' + t.__bpWrap.bytes + ' lastAgo=' + (t.__bpWrap.last ? (Date.now() - t.__bpWrap.last) + 'ms' : 'never') + (wb ? ' queue=' + (wb._writeBuffer ? wb._writeBuffer.length : '?') + ' pending=' + wb._pendingData + ' sync=' + wb._isSyncWriting + ' cbs=' + (wb._callbacks ? wb._callbacks.length : '?') : ' (no _writeBuffer)'));
				var core = t._core, rs = core && core._renderService, rd = rs && rs._renderer, rn = rd && rd.value ? rd.value.constructor.name : (rd && rd.constructor ? rd.constructor.name : '?');
				L('renderer', rn + (rs && rs.dimensions ? ' cell=' + JSON.stringify(rs.dimensions.css ? rs.dimensions.css.cell : rs.dimensions.actualCellWidth) : ''));
			}
			if (doc) {
				var rows = doc.querySelector('.xterm-rows'), scr = doc.querySelector('.xterm-screen'), cv = doc.querySelectorAll('canvas').length;
				L('dom', 'canvases=' + cv + ' xterm-rows=' + (rows ? rows.children.length + ' rowEls textLen=' + rows.textContent.replace(/\s+/g, '').length : 'NONE') + (scr ? ' screen=' + Math.round(scr.getBoundingClientRect().width) + 'x' + Math.round(scr.getBoundingClientRect().height) + 'px' : ''));
				if (rows && rows.firstElementChild) {
					var r0 = rows.firstElementChild, cs = getComputedStyle(r0), rr = r0.getBoundingClientRect();
					L('row0', Math.round(rr.width) + 'x' + rr.height.toFixed(1) + 'px font=' + cs.fontSize + ' ' + cs.fontFamily.slice(0, 40) + ' color=' + cs.color + ' vis=' + cs.visibility + ' op=' + cs.opacity + ' text="' + r0.textContent.trim().slice(0, 30) + '"');
					var rcs = getComputedStyle(rows); L('rows-el', 'vis=' + rcs.visibility + ' op=' + rcs.opacity + ' transform=' + rcs.transform + ' color=' + rcs.color + ' bg=' + getComputedStyle(doc.body).backgroundColor);
				}
			}
		}
	} catch (e) { L('error', String(e)); }
	wrap.appendChild(el('div', 'bp-diag-fixh', 'In THIS tab (read from the terminal itself, one instant):'));
	var pre = el('pre'); pre.textContent = lines.join('\n'); pre.style.cssText = 'white-space:pre-wrap;font-size:11px;margin:4px 0;max-height:220px;overflow:auto;';
	wrap.appendChild(pre);
	var cp = el('button', 'bp-ask-btn', 'copy'); cp.addEventListener('click', function () {
		var txt = lines.join('\n');
		try { navigator.clipboard.writeText(txt).then(function () { toast('Copied'); }, function () { window.prompt('Copy:', txt); }); } catch (e) { window.prompt('Copy:', txt); }
	});
	wrap.appendChild(cp);
	return res;
}
export function showBlankDiag(s) {
	var ov = el('div', 'bp-modal-ov'), modal = el('div', 'bp-modal bp-ask');
	var head = el('div', 'bp-modal-head'); head.appendChild(el('span', 'bp-modal-title', 'Terminal blank or garbled?'));
	var x = el('button', 'bp-modal-x', '✕'); head.appendChild(x); modal.appendChild(head);
	var body = el('div', 'bp-ask-body'); modal.appendChild(body);
	var acts = el('div', 'bp-ask-acts');
	var recheck = el('button', 'bp-ask-btn', '⟳ Re-check');
	var close = el('button', 'bp-ask-btn bp-ask-ok', 'Close');
	acts.appendChild(recheck); acts.appendChild(close); modal.appendChild(acts);
	ov.appendChild(modal); document.body.appendChild(ov);
	function done() { document.removeEventListener('keydown', onKey, true); ov.remove(); }
	function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); done(); } }
	x.addEventListener('click', done); close.addEventListener('click', done);
	ov.addEventListener('mousedown', function (e) { if (e.target === ov) done(); });
	document.addEventListener('keydown', onKey, true);
	recheck.addEventListener('click', run);
	// Parse the bridge's two-sample text: EXISTS=0/1 then C/D client lines
	// ("<C|D> <tty> <w> <h> <written>"). D = the current (2nd) sample; grew =
	// written climb since the 1st (proof the server is actively streaming NOW —
	// but no-growth just means an idle session, NOT a problem).
	function parse(raw) {
		var exists = /(^|\n)EXISTS=1(\n|$)/.test(raw || '');
		var c = {}, d = {};
		(raw || '').split('\n').forEach(function (ln) {
			var m = ln.match(/^([CD]) (\S+) (\d+) (\d+) (\d+)$/);
			if (m) (m[1] === 'C' ? c : d)[m[2]] = { w: +m[3], h: +m[4], written: +m[5] };
		});
		var clients = Object.keys(d).map(function (tty) {
			return { tty: tty, w: d[tty].w, h: d[tty].h, written: d[tty].written, grew: c[tty] ? (d[tty].written - c[tty].written) : null };
		});
		return { exists: exists, clients: clients };
	}
	function note(t) { var p = el('div', 'bp-diag-note'); p.textContent = t; body.appendChild(p); }
	function render(r) {
		body.innerHTML = '';
		if (!r.exists) {
			var b = el('div', 'bp-diag-bad'); b.textContent = '⚠ No session running on ' + seatLabel(s) + '.'; body.appendChild(b);
			note('The Claude session isn’t running on this host. Use ▶ start (or 🛑 Stop, then start) to launch it — this is server-side state, not your browser.');
			return;
		}
		if (!r.clients.length) {
			var w = el('div', 'bp-diag-warn'); w.textContent = '⚠ Session is up on ' + seatLabel(s) + ', but no browser is attached.'; body.appendChild(w);
			note('The session is alive but this tab’s connection to it dropped. Reload this tab to reconnect. If it then shows "Reconnecting" forever, ttyd may be wedged — ask Claude to restart claw-ttyd on ' + seatLabel(s) + '.');
			return;
		}
		// MULTI-CLIENT SIZE MISMATCH (2026-08-25 root cause): >1 attached client at
		// DIFFERENT sizes makes `window-size latest` pin the render to the active
		// client's size, so the other tab (a stale/backgrounded attach that never got
		// reaped) paints a wrong-sized = blank/garbled frame — while claw_health's old
		// "attached + written" check reported green. Detect it and offer the exact
		// one-click fix (detach the stale client(s); the live one is untouched, the
		// stale tab reconnects cleanly at its real size).
		var sizeSet = {};
		r.clients.forEach(function (cl) { sizeSet[cl.w + 'x' + cl.h] = true; });
		if (r.clients.length > 1 && Object.keys(sizeSet).length > 1) {
			var active = r.clients.filter(function (cl) { return cl.grew != null && cl.grew > 0; });
			// stale = every client that is NOT actively receiving bytes; if ALL are idle
			// (no grow signal), keep the largest and treat the rest as stale.
			var stale;
			if (active.length) {
				stale = r.clients.filter(function (cl) { return !(cl.grew != null && cl.grew > 0); });
			} else {
				var biggest = r.clients.slice().sort(function (a, b) { return (b.w * b.h) - (a.w * a.h); })[0];
				stale = r.clients.filter(function (cl) { return cl !== biggest; });
			}
			var w = el('div', 'bp-diag-warn');
			w.textContent = '⚠ ' + r.clients.length + ' browser tabs are attached to this session at different sizes (' + Object.keys(sizeSet).join(', ') + ').';
			body.appendChild(w);
			note('The terminal follows the most-recently-active tab’s size, so the other tab(s) paint a wrong-sized (blank/garbled) frame. This is a server-side client pileup — a stale tab that never disconnected, NOT your browser’s GPU.');
			return;
		}
		var grew = r.clients.some(function (cl) { return cl.grew != null && cl.grew > 0; });
		var g = el('div', 'bp-diag-good'); g.textContent = '✅ Server & session are healthy.'; body.appendChild(g);
		var tt = tabTruth();
		var sizes = r.clients.map(function (cl) { return cl.w + '×' + cl.h; }).join(', ');
		note('This session has ' + r.clients.length + ' attached client' + (r.clients.length === 1 ? '' : 's') + ' (' + sizes + ')' + (grew ? ' and the server just streamed new output to your browser' : '') + '. Your browser IS connected and receiving data.');
		// Client-side truth decides the verdict (2026-09-14). A tmux attach ALWAYS
		// redraws the screen within a second, so an xterm buffer still pristine
		// (no text, cursor at 0,0, primary buffer) 5s+ after the iframe was embedded,
		// while the server says a client IS attached, means ttyd took the attach and
		// then never forwarded a byte — the PTY-READ STALL (ttyd 1.7.4 loses the lws
		// writeable callback; pings keep the socket alive). Not the browser, not the
		// GPU: the earlier WebGL/canvas/GPU-purge verdicts were this bug misread.
		if (tt.hasTerm && tt.pristine) {
			note('The terminal has not received anything yet, but it connected under 5s ago — give it a moment and Re-check.');
		} else {
			note('The terminal here HAS content from the server (see "In THIS tab" below). If what you see is still blank or garbled, it is this device’s display compositing — switch tabs and back, or fully quit and reopen the browser. That case is rare; the common cause (ttyd stalling) is ruled out.');
		}
		body.appendChild(tt.el);
	}
	function run() {
		body.innerHTML = ''; note('Checking the server…');
		api('GET', BP + 'claw/health?host=' + encodeURIComponent(s.host) + '&session=' + encodeURIComponent(s.name)).then(function (r) {
			if (!r) return; // login redirect in flight
			render(parse((r && r.raw) || ''));
		}).catch(function (e) { body.innerHTML = ''; note('Couldn’t reach the server to check: ' + (e && e.message ? e.message : 'error')); });
	}
	run();
}
// A terminal that never attaches is not merely blank — it is CONTAGIOUS.
// Chromium runs one WebSocket handshake at a time PER IP ENDPOINT
// (WebSocketEndpointLockManager), so a handshake left hanging blocks every
// other claw terminal in this browser profile — they queue in the browser and
// never reach the server at all. ttyd reconnects on every close, so a wedged
// upstream would otherwise hold that lock ~continuously. Measured 2026-07-23
// (ws-endpoint-lock-test.py next to the journal-claw skill); the nginx gate now
// caps a stalled handshake at 30s, and this drops the iframe so the retry loop
// cannot keep re-taking the lock. Removing the iframe is the ONLY way the page
// can release it.
export function watchAttach(box, s) {
	var key = s.host + ' ' + (s.name || '');
	var tries = 0, unknowns = 0;
	function mine() {
		var cur = document.getElementById('bp-term');
		return cur && cur.getAttribute('data-claw') === key ? cur : null;
	}
	function check() {
		if (!mine()) return; // superseded by another session — not ours to police
		api('GET', BP + 'claw/health?host=' + encodeURIComponent(s.host) + '&session=' + encodeURIComponent(s.name)).then(function (r) {
			if (!mine()) return;
			var raw = (r && r.raw) || '';
			if (/(^|\n)D \S+ /.test(raw)) return; // a tmux client is attached → healthy
			// FAIL SAFE. Only ever tear down on a DEFINITIVE negative — the bridge
			// answered (EXISTS=0/1) and still no client. An empty or failed answer
			// means an ssh hiccup or a briefly unreachable host, and treating that
			// as "not attached" would kill a perfectly healthy terminal. Never
			// destroy a terminal on a question we could not answer.
			if (!/(^|\n)EXISTS=[01](\n|$)/.test(raw)) { if (++unknowns < 4) setTimeout(check, 20000); return; }
			tries++;
			// No session yet is the NORMAL create path (claw-attach runs `claude
			// update` before `tmux new-session`), so give that case a long leash;
			// a session that exists but has no client should attach immediately.
			var creating = !/(^|\n)EXISTS=1(\n|$)/.test(raw);
			if (tries < 3) { setTimeout(check, creating ? 35000 : 10000); return; }
			attachFailed(box, s);
		}).catch(function () { if (++unknowns < 4) setTimeout(check, 20000); });
	}
	setTimeout(check, 12000);
}
function attachFailed(box, s) {
	var old = document.getElementById('bp-term'); if (old) old.remove();
	clearTermActions();
	var prev = document.getElementById('bp-claw-pick'); if (prev) prev.remove();
	var pick = el('div', 'claw-pick'); pick.id = 'bp-claw-pick';
	pick.appendChild(el('div', 'claw-lead', 'The terminal on ' + seatLabel(s) + ' never connected — dropped it so it can’t block the other terminals in this browser.'));
	var again = el('button', 'claw-chip claw-go', '↻ try again');
	again.addEventListener('click', function () { embedTerminal(box, s); });
	pick.appendChild(again);
	if (bpTermSeat && s.project && bpTermSeat.getAttribute('data-proj') === s.project) pick.appendChild(bpTermSeat); // the other seat stays reachable
	pick.appendChild(el('span', 'claw-start-note', 'If it keeps failing, tap 🩺 on a working pane — a wedged ttyd needs a restart.'));
	box.appendChild(pick);
}
// Setters for the variables that another module assigns (generated by dev/spa-split: an imported name cannot be assigned).
export function set_bpSeatChanged(v) { return bpSeatChanged = v; }
export function set_bpTermSeat(v) { return bpTermSeat = v; }
