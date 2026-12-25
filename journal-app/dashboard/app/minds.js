import { BOOT, BP, POLL_MS, api, el, isNarrow, state, toast } from './core.js';
import { bpOverflow } from './ui.js';
import { loadClaw, repoName } from './data.js';
import { isFossSession, isStuck, loadClawStuck, rememberPaneSession } from './models.js';
import { renderRecentsIfMoved } from './shell.js';
import { paintTaskAtt } from './tasks.js';
import { showView } from './nav.js';
import { seatLabel, sessSeat, setPaneSeat } from './term-attach.js';
// The mascot: mascot.js is the rig (BPMascot), mascot-triggers.js maps chat turns, terminal
// attention, member activity and the page-load greet to its states. There is NO top-bar mascot (owner, 2026-11-06: the SESSIONS
// panel carries every mascot with a name + state chip, so the header ones were duplicates): the triggers drive the SESSIONS
// panel's QUIET card (sessPanel.idle; the state is kept in sessPanel.mirror while active cards hold the panel instead).
// mascotEv('start'|'delta'|'done'|'fail'|'answered', turnId, replyText); a no-op until renderShell creates the triggers.
export var bpMascotT = null, bpMascotSeq = 0;
// The left column's SESSIONS panel (renderSessionsPanel): its cards keyed by mind, the quiet card the triggers drive, the state
// the quiet card shows (kept while the card is absent), the last minds response, and the fold whose label carries the active count.
export var sessPanel = { cards: {}, idle: null, mirror: 'idle', last: null, io: null, since: {}, heatT: 0, greeted: false }, bpSessFold = null;
export function mascotEv(ev, id, text) { if (bpMascotT) bpMascotT[ev](id, text); }
// Active minds (owner, 2026-11-05): every todo / terminal session that is working or waiting on the member. GET minds every
// 10 s while the tab is visible (nothing while hidden; the first visible moment polls at once), one request in flight
// (watchMinds); the response paints the SESSIONS panel and the ☰ "needs you" badge.
// Open an active mind (a SESSIONS-panel card): the todo, or the terminal session by its tmux name.
function openMind(m) {
	if (m.todo) { showView('todo', m.id); return; }
	var s = state.claw.filter(function (x) { return x.name === m.key; })[0];
	if (s) { openSession(s); return; }
	loadClaw().then(function () {
		var s2 = state.claw.filter(function (x) { return x.name === m.key; })[0];
		if (s2) openSession(s2); else showView('sessions');
	});
}
// The active minds of a GET minds response — todos then sessions that are working or waiting on the member — keyed
// so the SESSIONS panel can re-use its rigs across polls.
function mindsActive(r) {
	var act = [], LIVE = { working: 1, asking: 1, answered: 1 }, RANK = { asking: 0, working: 1, answered: 2 };
	function ms(x) { var t = x ? Date.parse(x) : 0; return t > 0 ? t : 0; }
	function tsMs(x) { if (typeof x === 'number') return x > 0 ? (x < 1e12 ? x * 1000 : x) : 0; return ms(x); } // seconds or ms or ISO -> ms
	// acc = the mind's last activity (ms): a working session's hook stamp refreshes on every tool call, a todo's is its newest chat turn.
	(r.todos || []).forEach(function (t) { if (LIVE[t.state]) act.push({ k: 't' + t.id, todo: true, id: t.id, name: t.title || '(untitled)', state: t.state, since: ms(t.since), acc: Math.max(ms(t.since), tsMs(t.at)) }); });
	(r.sessions || []).forEach(function (s) { if (LIVE[s.state]) act.push({ k: 's' + s.key, key: s.key, project: s.project || '', cwd: s.cwd || '', name: s.name || repoName(s.cwd || '') || s.key, state: s.state, since: ms(s.since), acc: Math.max(ms(s.since), tsMs(s.at)), agents: Number(s.agents) || 0, models: s.models || [], shells: Number(s.shells) || 0, doing: s.doing || '', ck: (s.doing === 'checkpoint' && s.state !== 'asking') || !!s.ckGrace }); });
	// A checkpointing session (from the click through the regrow grace) leads the list, so its card is at the top before the plunger plays (owner 2026-11-13).
	return act.map(function (m, i) { return [m, i]; }).sort(function (a, b) { return (a[0].ck ? 0 : 1) - (b[0].ck ? 0 : 1) || RANK[a[0].state] - RANK[b[0].state] || a[1] - b[1]; }).map(function (x) { return x[0]; });
}
// The active mind behind a todo or project row (the quick switcher's mascots): a todo by id, a project by its path (or, like
// clawForProject, the last folder when the session's cwd sits outside the projects root). mindsActive is rank-sorted, so the
// first match is the one most in need of the member (asking > working > answered). Nothing polled yet / idle -> null.
function mindInProject(m, p) { // the session mind m runs in project p (its path, a sub-folder of it, or the same last folder)
	var path = String(p.path || p.full_path || '').toLowerCase(), rn = repoName(path); if (!path || m.todo) return false;
	var mp = String(m.project || '').toLowerCase();
	return (mp && (mp === path || mp.indexOf(path + '/') === 0 || repoName(mp) === rn)) || (!mp && !!m.cwd && repoName(m.cwd) === rn);
}
export function mindForItem(type, id) {
	if (!sessPanel.last) return null;
	var act = mindsActive(sessPanel.last), i;
	if (type === 'todo') { for (i = 0; i < act.length; i++) if (act[i].todo && String(act[i].id) === String(id)) return act[i]; return null; }
	if (type !== 'project') return null;
	var p = (state.projects || []).filter(function (x) { return String(x.id) === String(id); })[0]; if (!p) return null;
	for (i = 0; i < act.length; i++) if (mindInProject(act[i], p)) return act[i];
	return null;
}
// Every active mind as a switcher item key ('todo:<id>' / 'project:<id>') -> { m, title }; a session whose project is not listed has no key.
export function mindsByItem() {
	var out = {}; if (!sessPanel.last) return out;
	mindsActive(sessPanel.last).forEach(function (m) {
		if (m.todo) { out['todo:' + m.id] = { m: m, title: m.name }; return; }
		var p = (state.projects || []).filter(function (x) { return mindInProject(m, x); })[0];
		if (p) { var k = 'project:' + p.id; if (!out[k] || out[k].m.acc < m.acc) out[k] = { m: m, title: p.name || p.path || p.full_path }; }
	});
	return out;
}
// Bolt heat of a working mind: 1 bolt (the big centre one) at the start of its turn, +1 small one every 45 s, cap 12. The start is the server's `since`
// when it has one (todos), else the first moment this client saw the card working (sessions: their hook stamp refreshes on every tool call).
function mindHeat(m) {
	var t0 = m.since || sessPanel.since[m.k] || (sessPanel.since[m.k] = Date.now());
	return Math.max(1, Math.min(12, 1 + Math.floor((Date.now() - t0) / 45000)));
}
// Push the heat into every working SESSIONS card and run a 15 s timer only while one is working.
function refreshHeat() {
	var any = false, live = {};
	Object.keys(sessPanel.cards).forEach(function (k) {
		var c = sessPanel.cards[k];
		if (!c || !c.m || c.m.state !== 'working') return;
		any = true; live[c.m.k] = 1;
		if (c.rig && c.rig.heat) c.rig.heat(mindHeat(c.m));
		if (c.rig && c.rig.gems) { // one gem under the cloud per running subagent (claw-attention SubagentStart/Stop, coloured by model), then one per running shell command
			var gl = c.m.models && c.m.models.length ? c.m.models.slice() : Array.apply(null, Array(c.m.agents || 0)).map(function () { return ''; });
			for (var gi = 0; gi < (c.m.shells || 0); gi++) gl.push('shell');
			c.rig.gems(gl);
		}
	});
	Object.keys(sessPanel.since).forEach(function (k) { if (!live[k]) delete sessPanel.since[k]; });
	if (any && !sessPanel.heatT) sessPanel.heatT = setInterval(refreshHeat, 15000);
	else if (!any && sessPanel.heatT) { clearInterval(sessPanel.heatT); sessPanel.heatT = 0; }
}
// A click on ⟳ / ⟳+ / 🛑 presses the plunger at once (owner 2026-11-12): the session's mind reads `doing: 'checkpoint'` from the click
// until GET minds reports it itself, from the hook (5 s at least; up to 90 s while the session still works on the turn the command
// is queued behind), so the state is entered ONCE and the press never replays; the panel repaints now, and minds is polled right
// after the command lands instead of up to 10 s later (a session that was idle has no card until that poll says it works).
// The stages (owner 2026-11-13, each plays once): click = the press, then the burst; the brain stays gone for the whole checkpoint;
// the checkpoint's end (the /clear) = rigGo's regrow; then the normal thinking flow.
var ckClick = {};
// Set a card's rig. Leaving the checkpoint loop (the checkpoint ended, /clear ran) clears the pink brain and regrows it in 2 s,
// and the bolts start over: they build again as the session takes on what comes next (the pickup).
function rigGo(c, rg) {
	if (c.rigSt === rg) return;
	var was = c.rigSt; c.rigSt = rg;
	if (!c.rig) return;
	c.rig.set(rg);
	if (was === 'checkpoint') {
		if (c.rig.regrow) c.rig.regrow();
		if (c.m && c.m.k) { sessPanel.since[c.m.k] = Date.now(); refreshHeat(); }
	}
}
function ckApply(r) {
	var now = Date.now();
	((r && r.sessions) || []).forEach(function (a) {
		var c = ckClick[a.key];
		if (!c) return;
		if ((a.doing === 'checkpoint' && !a.ckLocal) || a.state === 'asking' || now > c.hard) { delete ckClick[a.key]; return; } // minds reports it itself now: it leads from here
		if (now < c.soft || a.state === 'working') { a.doing = 'checkpoint'; a.ckLocal = true; }
	});
	// The checkpoint turn ended and the session is idle until the queued /clear + /pickup run: an idle session has no card, so the
	// mascot vanished and came back as a new card with no regrow (owner 2026-11-13). Keep it as a working card for CK_REGROW_MS:
	// rigGo sees checkpoint -> thinking on the SAME card and plays the regrow; the pickup then carries on from there.
	// (/clear fires SessionEnd, which removes the attention file: the session is then ABSENT from minds, not idle, until the pickup's prompt.)
	if (r && r.sessions) {
		var seen = {};
		r.sessions.forEach(function (a) {
			seen[a.key] = 1;
			if (a.ckGrace) return; // this result was already through here (ckClicked repaints sessPanel.last)
			if (a.state === 'working' && a.doing === 'checkpoint') { ckEnded[a.key] = { until: 0, a: a }; return; } // in the checkpoint now
			var e = ckEnded[a.key]; if (!e) return;
			if (a.state !== 'idle') { delete ckEnded[a.key]; return; } // working on the next thing / asking: the real state leads
			if (!e.until) { e.until = now + CK_REGROW_MS; ckTimer(); }
			if (now >= e.until) { delete ckEnded[a.key]; return; }
			a.state = 'working'; a.doing = ''; a.ckGrace = true;
		});
		Object.keys(ckEnded).forEach(function (k) {
			var e = ckEnded[k]; if (seen[k]) return;
			if (!e.until) { e.until = now + CK_REGROW_MS; ckTimer(); }
			if (now >= e.until) { delete ckEnded[k]; return; }
			var g = {}; Object.keys(e.a).forEach(function (f) { g[f] = e.a[f]; });
			g.state = 'working'; g.doing = ''; g.ckGrace = true; g.ckGhost = true; g.agents = 0; g.shells = 0; g.models = []; delete g.ckLocal;
			r.sessions.push(g);
		});
	}
	return r;
}
// The grace card must end by itself: ckApply only runs when a minds poll answers, so with no answer (a hung or failed poll,
// a hidden tab) the card stayed on "working" for as long as the page lived (seen 2026-11-21, 37 minutes).
function ckTimer() { setTimeout(ckExpire, CK_REGROW_MS + 50); }
function ckExpire() {
	var r = sessPanel.last, now = Date.now(), changed = false;
	if (!r || !r.sessions) return;
	r.sessions = r.sessions.filter(function (a) {
		if (!a.ckGrace) return true;
		var e = ckEnded[a.key];
		if (e && e.until && now < e.until) return true;
		delete ckEnded[a.key]; changed = true;
		if (a.ckGhost) return false; // absent from minds: the card goes
		a.state = 'idle'; delete a.ckGrace; return true;
	});
	if (changed) { renderSessionsPanel(r); refreshHeat(); }
}
var ckEnded = {}, CK_REGROW_MS = 6000; // the 2 s regrow + the gap before the pickup's prompt starts
export function ckClicked(sess) {
	if (!sess || !sess.name) return;
	ckClick[sess.name] = { soft: Date.now() + 5000, hard: Date.now() + 90000 };
	if (sessPanel.last) { renderSessionsPanel(ckApply(sessPanel.last)); refreshHeat(); }
	[700, 2500].forEach(function (ms) { setTimeout(function () { if (sessPanel.poll) sessPanel.poll(); }, ms); });
}
// Did Claude take a command the page typed into session `name` (Stop: `/checkpoint stop`)? A turn that really runs shows in GET minds: the
// session is `working` on a hook event AFTER the prompt (a tool call, a subagent) or `asking`. A session whose Claude cannot run a turn (not
// signed in, a login that lapsed) answers with one synthetic line: at most the prompt's own event (reason `UserPromptSubmit`, which then stays
// "working" for good) and nothing after it. Resolves true at the first such sign, or when `over()` says the wait is no longer needed, or when
// minds never answered (unknown: nothing is claimed); false when CK_TAKE_MS passed with answers and no sign. The clock is Date.now.
var CK_TAKE_MS = 30000;
export function checkpointTaken(name, over) {
	var deadline = Date.now() + CK_TAKE_MS, answered = false;
	return new Promise(function (resolve) {
		(function tick() {
			if (over()) return resolve(true);
			api('GET', BP + 'minds', undefined, false, POLL_MS).then(function (r) {
				answered = true;
				var a = ((r && r.sessions) || []).filter(function (x) { return x.key === name; })[0];
				return !!a && (a.state === 'asking' || (a.state === 'working' && a.reason !== 'UserPromptSubmit'));
			}, function () { return false; }).then(function (alive) {
				if (alive || over()) return resolve(true);
				if (Date.now() > deadline) return resolve(!answered);
				setTimeout(tick, 3000);
			});
		})();
	});
}
// The minds poll (no UI of its own): feeds renderSessionsPanel + the ☰ badge.
export function watchMinds() {
	var tm = null, busy = false;
	sessPanel.poll = function () { if (tm) { clearTimeout(tm); tm = null; } tick(); };
	function sched() { if (tm) clearTimeout(tm); tm = null; if (document.visibilityState === 'visible') tm = setTimeout(tick, ckRunning() ? 2000 : 10000); } // 2 s while a checkpoint runs: its end (the /clear) must show at once
	function ckRunning() { return ((sessPanel.last && sessPanel.last.sessions) || []).some(function (a) { return a.doing === 'checkpoint' || a.ckGrace; }); }
	function tick() {
		if (tm) clearTimeout(tm); // a tick that did not come from its own timer (⟳, the tab shown again) must not leave that timer running: each one was one more poll for good
		tm = null; if (busy || document.visibilityState !== 'visible') return;
		busy = true;
		api('GET', BP + 'minds', undefined, false, POLL_MS).then(function (r) { busy = false; r = ckApply(r || {}); sessPanel.last = r; renderSessionsPanel(r); refreshHeat(); renderRecentsIfMoved(); sched(); }, function () { busy = false; sched(); });
	}
	document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') { if (!busy) tick(); } else if (tm) { clearTimeout(tm); tm = null; } });
	tick();
}
// The ☰ "needs you" badge (owner, 2026-11-06): the SESSIONS panel is the only asking signal, so while the left panel is out of
// sight (a phone's closed drawer, a collapsed desktop panel) ☰ carries the count of minds waiting on the member.
export function paintMenuBadge() {
	var menu = document.getElementById('bp-menu'), main = document.querySelector('.bp-main'); if (!menu) return;
	var n = sessPanel.last ? mindsActive(sessPanel.last).filter(function (m) { return m.state === 'asking'; }).length : 0;
	var hidden = isNarrow() || !!(main && main.classList.contains('left-collapsed'));
	var b = menu.querySelector('.bp-menu-badge');
	if (!(n && hidden)) { if (b) b.remove(); menu.title = 'Toggle panel'; return; }
	if (!b) { b = el('span', 'bp-menu-badge'); menu.appendChild(b); }
	b.textContent = n > 9 ? '9+' : String(n);
	menu.title = n + (n === 1 ? ' session needs you' : ' sessions need you') + ' — open the panel';
}
// A rig with its own triggers (the mascot lab).
export function mountMascot(slot, size) {
	var rig = window.BPMascot.mount(slot, { size: size });
	return { rig: rig, triggers: window.BPMascotTriggers.create({ set: rig.set, beats: window.BPMascot.beats, states: window.BPMascot.states }) };
}
// The page's triggers drive the SESSIONS panel's quiet card: the state is remembered in sessPanel.mirror so the card shows it
// when it (re)appears after active cards held the panel.
export function quietTriggers() {
	return window.BPMascotTriggers.create({ set: function (st) { sessPanel.mirror = st; if (sessPanel.idle && sessPanel.idle.rig) sessPanel.idle.rig.set(st); },
		beats: window.BPMascot.beats, states: window.BPMascot.states });
}

// ---- left: collapsible sections + the SESSIONS panel ------------------
// The SESSIONS panel: every todo / terminal session that is working or waiting on the member (owner, 2026-11-06), each
// with a full-resolution mascot (size ≥ 64 drops the rig's small-size strokes) in a fixed box sized for every state's
// overflow (arms out, Zs, the aha bubble), so a card never resizes. Fed by watchMinds' 10 s poll. Cards (and their rigs)
// persist across polls so animations never restart; with nothing active one quiet card holds the panel — THE page mascot:
// the chat / terminal / activity / doze triggers (bpMascotT, quietTriggers) drive it, and it waves once on first appearance.
export function renderSessionsPanel(r) {
	var box = document.getElementById('bp-sess-panel'); if (!box) return;
	if (!sessPanel.io && window.IntersectionObserver) sessPanel.io = new IntersectionObserver(function (ents) {
		ents.forEach(function (e) { e.target.classList.toggle('bp-mind-off', !e.isIntersecting); });
	});
	var act = mindsActive(r), keep = {}, order = [];
	function card(k) {
		var c = sessPanel.cards[k]; if (c) return c;
		var b = el('button', 'bp-sessp'); b.type = 'button';
		var face = el('span', 'bp-sessp-face'), txt = el('span', 'bp-sessp-txt'); b.appendChild(face); b.appendChild(txt);
		c = sessPanel.cards[k] = { node: b, rig: window.BPMascot ? window.BPMascot.mount(face, { size: 80 }) : null,
			name: el('span', 'bp-sessp-name'), chip: el('span', 'bp-sessp-state'), state: '', m: null };
		txt.appendChild(c.name); txt.appendChild(c.chip);
		b.addEventListener('click', function () { if (c.m) openMind(c.m); });
		if (sessPanel.io) sessPanel.io.observe(b);
		return c;
	}
	if (!act.length) {
		var q = card('idle'); keep.idle = 1; order.push(q);
		q.node.classList.add('bp-sessp-quiet'); q.node.title = '';
		q.name.textContent = 'Nothing is working or waiting on you';
		if (sessPanel.idle !== q) {
			sessPanel.idle = q; if (q.rig) q.rig.set(sessPanel.mirror);
			if (!sessPanel.greeted && bpMascotT) { sessPanel.greeted = true; bpMascotT.greet(); } // every page load opens with a wave (owner, 2026-10-30)
		}
	} else sessPanel.idle = null;
	act.forEach(function (m) {
		var c = card(m.k); keep[m.k] = 1; order.push(c); c.m = m;
		// One row: a session shows its PROJECT's display name (the server's label: the project's name,
		// never the tmux name; owner 2026-11-08), a todo its title (CSS ellipsizes); the kind + tmux key live in the
		// tooltip. No host: every member has exactly one sandbox.
		c.name.textContent = m.name;
		c.node.title = (m.todo ? 'task: ' + m.name + ' — open this task' : 'session: ' + m.name + (m.key && m.key !== m.name ? ' (' + m.key + ')' : '') + ' — open this session');
		if (c.state !== m.state) { c.state = m.state; c.node.setAttribute('data-state', m.state); c.chip.textContent = MIND_LABEL[m.state] || m.state; }
		// A session that asks while its background agents still run shows BOTH: the question chip and a second chip with the agents (chatd /attention sends the count with 'asking').
		var bgT = m.state === 'asking' && m.agents ? m.agents + (m.agents === 1 ? ' agent working' : ' agents working') : '';
		if (!c.bg) { c.bg = el('span', 'bp-sessp-state bp-sessp-bg'); c.chip.parentNode.appendChild(c.bg); }
		if (c.bg.textContent !== bgT) c.bg.textContent = bgT;
	});
	Object.keys(sessPanel.cards).forEach(function (k) {
		if (keep[k]) return;
		var c = sessPanel.cards[k];
		if (sessPanel.io) sessPanel.io.unobserve(c.node); if (c.rig) c.rig.destroy(); c.node.remove(); delete sessPanel.cards[k];
	});
	order.forEach(function (c, i) { if (box.children[i] !== c.node) box.insertBefore(c.node, box.children[i] || null); });
	// Rigs change state only once every card sits in its place: a card that moves (a checkpoint goes to the top) starts its animation there,
	// not where it was (moving a node restarts its CSS animations).
	order.forEach(function (c) { if (c.m) rigGo(c, mindRigState(c.m.state, c.m.doing)); });
	if (bpSessFold) bpSessFold.setLabel('SESSIONS' + (act.length ? ' (' + act.length + ')' : ''));
	paintTaskAtt();
	paintMenuBadge();
}

// ---- right page: sessions (every live claw session across the fleet) ----------
// One place to see what runs where, jump into any session (its project pane on
// its host, showing THAT harness twin), and drive the dual-boot host's world
// (→ Windows / → Linux / power on) with the same boot machinery as the project
// pane. Data = the same claw/sessions + claw/stuck sweeps the project pane uses
// (per-host transients), so opening this costs no extra ssh.
function projectForSession(s) {
	var want = (s.project || '').toLowerCase(), rn = repoName(s.project || s.cwd);
	return state.projects.filter(function (p) { return want && (p.path || '').toLowerCase() === want; })[0]
		|| state.projects.filter(function (p) { return rn && repoName(p.path) === rn; })[0] || null;
}
// Pin a project's host in BOTH scopes: this tab (sessionStorage — wins on reload)
// and the shared active-host (one value per project across tabs/devices — the
// fallback for a fresh tab / PWA relaunch). Every host adoption the user drives
// goes through here; 2026-10-07: the Sessions-view open only wrote the tab pin,
// so a reload without that pin (fresh tab) fell back to the STALE shared host.
export function pinProjectHost(path, host) {
	try { sessionStorage.setItem('bp_host:' + path, host); } catch (e) {}
	api('POST', BP + 'projects/active-host', { project: path, host: host }).catch(function () {});
}
function openSession(s) {
	var p = projectForSession(s);
	if (!p) { toast('No journal project matches ' + (s.project || s.cwd || s.name) + ' — open it from a terminal of that computer', true); return; }
	pinProjectHost(p.path, s.host); // the project view opens on the session's host — here and on the next reload/tab
	setPaneSeat(p.path, p.seat2 ? sessSeat(s) : 1); // …and on the seat the session belongs to
	rememberPaneSession(s); // …and shows THIS harness twin (Claude vs OpenCode)
	showView('project', p.id);
}
// ---- right page: sessions + minds (docs/design/portable-runtime.md "Minds"; owner 2026-11-05: the Minds page merged in) ----
// Top: a Todos row with a mascot card per ACTIVE todo (working / waiting on the member), or one idle mascot when none is.
// Below: every host's sessions, each row with its own mascot in the session's state (mam-chatd /attention via GET minds;
// host sessions without attention are idle). One poll (GET minds: 5 s while the tab is visible, nothing while hidden, one
// request in flight; the host session scan every 30 s, or ⟳) drives it all and ends with the view. Rigs persist across polls
// (set() only on a change; rows are re-used, never rebuilt), so the animations never restart. Off-screen faces pause
// (IntersectionObserver -> .bp-mind-off, app.css); mascot.js honours prefers-reduced-motion itself.
export var MIND_LABEL = { resting: 'resting', idle: 'idle', working: 'working', asking: 'needs you', answered: 'answered — waiting for you' };
var MIND_RIG = { resting: 'asleep', idle: 'idle', working: 'thinking', asking: 'asking', answered: 'wondering' };
export function mindRigState(st, doing) { // doing = 'checkpoint': a working session that runs /checkpoint plays the plunger loop (GET minds `doing`)
	var want = (st !== 'asking' && doing === 'checkpoint') ? 'checkpoint' : MIND_RIG[st] || 'idle', S = (window.BPMascot && window.BPMascot.states) || [];
	return S.indexOf(want) >= 0 ? want : 'idle'; // optional rig states fall back to idle
}
export function renderSessionsView(box) {
	var head = el('div', 'bp-head'); head.appendChild(el('h2', 'bp-ovf-keep', '💻 Sessions'));
	var right = el('div', 'bp-head-right bp-ovf-group');
	var refresh = el('button', 'term-att', '⟳'); refresh.type = 'button'; refresh.title = 'Re-scan every host';
	right.appendChild(refresh); head.appendChild(right); bpOverflow(head); box.appendChild(head);
	var body = el('div', 'bp-sessions'); box.appendChild(body);
	var todoSec = el('div', 'bp-minds-sec'); todoSec.appendChild(el('h3', null, 'Tasks'));
	var grid = el('div', 'bp-minds-grid'); todoSec.appendChild(grid);
	var hostsBox = el('div', 'bp-sess-hosts');
	body.appendChild(todoSec); body.appendChild(hostsBox);
	var hosts = (BOOT.claw_hosts || []).slice(), att = {}, doingOf = {}, cards = {}, rows = {};
	var io = window.IntersectionObserver ? new IntersectionObserver(function (ents) {
		ents.forEach(function (e) { e.target.classList.toggle('bp-mind-off', !e.isIntersecting); });
	}) : null;
	function setRig(c, st, doing) { // doing = 'checkpoint': the plunger loop, as on the SESSIONS panel
		var rg = mindRigState(st, doing);
		if (c.state === st && c.rigSt === rg) return;
		c.state = st; c.node.setAttribute('data-state', st);
		if (c.chip) c.chip.textContent = MIND_LABEL[st] || st;
		rigGo(c, rg);
	}
	function todoCard(key) {
		var c = cards[key]; if (c) return c;
		var b = el('button', 'bp-mind'); b.type = 'button';
		var face = el('span', 'bp-mind-face'); b.appendChild(face);
		c = { node: b, rig: null, name: el('span', 'bp-mind-name'), chip: el('span', 'bp-mind-state'), state: '', click: null };
		b.appendChild(c.name); b.appendChild(c.chip);
		if (window.BPMascot) c.rig = window.BPMascot.mount(face, { size: 48 });
		b.addEventListener('click', function () { if (c.click) c.click(); });
		if (io) io.observe(b);
		return (cards[key] = c);
	}
	function dropCards(keep) {
		Object.keys(cards).forEach(function (k) {
			if (keep[k]) return;
			if (io) io.unobserve(cards[k].node);
			if (cards[k].rig) cards[k].rig.destroy();
			cards[k].node.remove(); delete cards[k];
		});
	}
	function paintTodos(list) {
		var keep = {}, order = [];
		var act = list.filter(function (m) { return m.state === 'working' || m.state === 'asking' || m.state === 'answered'; });
		if (!act.length) { // nothing active: one idle mascot holds the row
			var c0 = todoCard('idle'); keep.idle = 1;
			c0.name.textContent = 'No task is working or waiting on you'; c0.node.title = '';
			c0.click = null; c0.node.classList.add('bp-mind-quiet'); setRig(c0, 'idle'); order.push(c0);
		}
		act.forEach(function (m) {
			var k = 't' + m.id; keep[k] = 1;
			var c = todoCard(k);
			c.click = function () { showView('todo', m.id); };
			c.name.textContent = m.title || '(untitled)'; c.node.title = 'Open this task';
			setRig(c, m.state, m.doing); order.push(c);
		});
		dropCards(keep);
		order.forEach(function (c, i) { if (grid.children[i] !== c.node) grid.insertBefore(c.node, grid.children[i] || null); });
	}
	function sessRow(s) { // re-used per session name so its mascot keeps animating across scans
		var r = rows[s.name];
		if (!r) {
			var b = el('button', 'bp-sess-row'); b.type = 'button';
			var face = el('span', 'bp-sess-face'); b.appendChild(face);
			r = rows[s.name] = { node: b, rig: window.BPMascot ? window.BPMascot.mount(face, { size: 28 }) : null, state: '', s: s,
				harness: el('span', 'bp-sess-harness'), proj: el('span', 'bp-sess-proj'), name: el('span', 'bp-sess-name'), chip: el('span', 'bp-sess-state') };
			b.appendChild(r.harness); b.appendChild(r.proj); b.appendChild(r.name); b.appendChild(r.chip);
			b.addEventListener('click', function () { openSession(r.s); });
			if (io) io.observe(b);
		}
		var stk = isStuck(s.host, s.name), p = projectForSession(s), foss = isFossSession(s);
		r.s = s; r.node.classList.toggle('claw-stuck', !!stk);
		r.harness.className = 'bp-sess-harness' + (foss ? ' foss' : ''); r.harness.textContent = foss ? 'OpenCode' : 'Claude';
		// The row is named by the PROJECT (server label = the project's name; owner 2026-11-08), never the tmux name,
		// which only the tooltip carries.
		r.proj.textContent = s.label || (p && p.name) || repoName(s.cwd || '') || (p ? p.path : s.name);
		r.name.textContent = stk ? '⚠ needs login' : (s.host === 'sandbox' && s.seat === 2 ? seatLabel(s) : '');
		r.node.title = (p ? 'Open this session in its project pane' : 'No journal project matches this session') + ' (' + s.name + ')';
		var st = att[s.name] || 'idle'; setRig(r, MIND_LABEL[st] ? st : 'idle', doingOf[s.name]);
		return r;
	}
	function paintHosts() {
		state.claw.forEach(function (s) { if (hosts.indexOf(s.host) === -1) hosts.push(s.host); });
		var live = {};
		hostsBox.innerHTML = ''; // host cards are cheap; the rows inside them (and their rigs) are re-used
		hosts.forEach(function (h) {
			var card = el('div', 'bp-sess-host'); card.setAttribute('data-host', h);
			var hd = el('div', 'bp-sess-hosthead'); hd.appendChild(el('span', 'bp-sess-hostname', '💻 ' + (h === 'sandbox' ? 'your seats' : h)));
			card.appendChild(hd);
			var list = state.claw.filter(function (s) { return s.host === h; });
			if (!list.length) card.appendChild(el('div', 'claw-lead bp-sess-none', 'no sessions'));
			list.forEach(function (s) { live[s.name] = 1; card.appendChild(sessRow(s).node); });
			hostsBox.appendChild(card);
		});
		Object.keys(rows).forEach(function (k) { if (!live[k]) { if (io) io.unobserve(rows[k].node); if (rows[k].rig) rows[k].rig.destroy(); delete rows[k]; } });
		if (!state.claw.length && scanning) hostsBox.appendChild(el('div', 'bp-empty', 'Scanning hosts…'));
	}
	var tm = null, busy = false, n = 0, gone = false, scanning = false;
	function alive() {
		if (gone) return false;
		if (document.body.contains(body)) return true;
		gone = true; dropCards({}); Object.keys(rows).forEach(function (k) { if (rows[k].rig) rows[k].rig.destroy(); });
		if (io) io.disconnect(); if (tm) clearTimeout(tm);
		document.removeEventListener('visibilitychange', onVis);
		return false;
	}
	function scan() {
		scanning = true; refresh.disabled = true; refresh.textContent = '…';
		return Promise.all([loadClaw(), loadClawStuck()]).then(function () { scanning = false; refresh.disabled = false; refresh.textContent = '⟳'; });
	}
	function sched() { if (tm) clearTimeout(tm); tm = null; if (alive() && document.visibilityState === 'visible') tm = setTimeout(tick, 5000); }
	function tick(force) {
		if (tm) clearTimeout(tm); // a tick that did not come from its own timer (⟳, the tab shown again) must not leave that timer running: each one was one more poll for good
		tm = null; if (busy || !alive() || document.visibilityState !== 'visible') return;
		busy = true;
		var sc = (force || n++ % 6 === 0) ? scan() : Promise.resolve();
		Promise.all([api('GET', BP + 'minds', undefined, false, POLL_MS).catch(function () { return null; }), sc]).then(function (rr) {
			busy = false; if (!alive()) return;
			var r = ckApply(rr[0] || {});
			att = {}; doingOf = {}; (r.sessions || []).forEach(function (a) { att[a.key] = a.state; doingOf[a.key] = a.doing; });
			paintTodos(r.todos || []); paintHosts(); sched();
		}, function () { busy = false; if (alive()) paintHosts(); sched(); });
	}
	function onVis() { if (!alive()) return; if (document.visibilityState === 'visible') { if (!busy) tick(); } else if (tm) { clearTimeout(tm); tm = null; } }
	refresh.addEventListener('click', function () { if (!busy) tick(true); });
	document.addEventListener('visibilitychange', onVis);
	paintTodos([]); scanning = true; paintHosts(); tick(true);
}

// Setters for the variables that another module assigns (generated by dev/spa-split: an imported name cannot be assigned).
export function set_bpMascotT(v) { return bpMascotT = v; }
export function set_bpSessFold(v) { return bpSessFold = v; }
export function set_bpMascotSeq(v) { return bpMascotSeq = v; }
