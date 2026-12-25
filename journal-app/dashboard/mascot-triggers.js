// mascot-triggers.js: AI chat state -> BPMascot set(state). Pure: no DOM; set()
// and the timer functions are injected, so test/lib/mascotTriggers.test.js drives it with a fake clock.
// Shown state = the running beat (aha / oops, timed from BPMascot.beats) if any, else writing if any turn is streaming
// its answer (the rig's older name for it, talk, when its states list lacks writing),
// else thinking if any turn is in flight, else idle. Every event recomputes it; set() only fires on a change.
// Idle loops : after a random 4-10 min of unbroken idle, play gum (three beats.gum cycles) or
// solitaire (held 30 s), even odds - only those the rig lists in states. They are beats, so any chat event cuts them.
// Dozing (owner, 2026-10-30): after opts.sleepAfter (5 min) with no chat, no asking and no activity() (the page reports the
// member's pointer/keys), the mascot rolls asleep (opts.doze[1], 5 s) -> idle (opts.doze[0], 15 s) -> asleep ... until a chat
// event, terminal asking or activity() wakes it. Mixed in, less often (owner): each idle stretch ends, with odds opts.dozeMix
// (1 in 4), in a gum/solitaire loop instead of the nap; the round then carries on (idle 15 s, asleep 5 s ...).
// Asking: done(id, text) with a reply whose last line ends in "?" holds asking (if the rig lists it) until the member
// types (answered()), sends (start) or opts.askHold ms (180000) pass. Priority: beat > writing > thinking > asking > idle.
// terminal(bool): a second source of asking (a sandbox terminal Claude waiting on the member); no timeout, answered() leaves it.
// opts.idleWait [minMs, maxMs] / opts.sleepAfter ms shorten the waits (the ?mascot=lab fast mode); idleLoop(name?) plays one now
// (idleLoop('asleep') = a held 60 s doze, for the lab).
(function (root) {
	function create(opts) {
		var set = opts.set, beats = opts.beats || {}, states = opts.states || [];
		var WRITING = states.indexOf('writing') < 0 && states.indexOf('talk') >= 0 ? 'talk' : 'writing';
		var setT = opts.setTimeout || setTimeout, clearT = opts.clearTimeout || clearTimeout, rnd = opts.random || Math.random;
		var ASKING = states.indexOf('asking') >= 0, asking = false, askT = null, termAsking = false;
		var turns = {}, beat = null, timer = null, shown = 'idle', idleT = null, wait = opts.idleWait || [240000, 600000];
		var SLEEP = states.indexOf('asleep') >= 0, sleepAfter = opts.sleepAfter || 300000, sleeping = false, sleepT = null;
		var doze = opts.doze || [15000, 5000], dozing = false, dozeT = null, dozeMix = opts.dozeMix == null ? 0.25 : opts.dozeMix;
		// [name, weight, held ms]; weight 0 = lab-only (never a random pick)
		var ALL_LOOPS = [['gum', 1, 3 * (beats.gum || 3200)], ['solitaire', 1, 30000], ['asleep', 0, 60000]].filter(function (l) { return states.indexOf(l[0]) >= 0; });
		var LOOPS = ALL_LOOPS.filter(function (l) { return l[1] > 0; });
		function quiet() { return !Object.keys(turns).length && !asking && !termAsking; }
		function base() {
			var k, busy = false;
			for (k in turns) { if (turns[k] === 'streaming') return WRITING; busy = true; }
			return busy ? 'thinking' : (asking || termAsking) ? 'asking' : sleeping ? 'asleep' : 'idle';
		}
		function show() {
			var s = beat || base();
			if (s !== shown) { shown = s; set(s); }
			if (s !== 'idle' || dozing) { if (idleT) clearT(idleT); idleT = null; } else if (!idleT && LOOPS.length) armIdle();
			if (!quiet()) { stopDoze(); if (sleepT) clearT(sleepT); sleepT = null; } else if (SLEEP && !dozing && !sleepT) armSleep();
		}
		function armSleep() {
			sleepT = setT(function () { sleepT = null; if (!quiet()) return; dozing = true; endBeat(); nod(true); }, sleepAfter);
		}
		// one doze phase: asleep for doze[1], then idle for doze[0], and round again; an idle stretch sometimes ends in a loop
		// (high rnd() = mix, so a fixed low random never mixes) that plays as a beat, then the round resumes with idle
		function nod(asleep) {
			sleeping = asleep;
			dozeT = setT(function () {
				dozeT = null; if (!dozing) return;
				if (!asleep && LOOPS.length && rnd() >= 1 - dozeMix) {
					var l = LOOPS[Math.floor(rnd() * LOOPS.length) % LOOPS.length];
					playBeat(l[0], l[2]);
					dozeT = setT(function () { dozeT = null; if (dozing) nod(false); }, l[2]);
					return;
				}
				nod(!asleep);
			}, asleep ? doze[1] : doze[0]);
			show();
		}
		function stopDoze() { dozing = false; sleeping = false; if (dozeT) clearT(dozeT); dozeT = null; }
		function wake() { if (sleepT) clearT(sleepT); sleepT = null; stopDoze(); show(); }
		function armIdle() {
			idleT = setT(function () {
				idleT = null;
				playLoop();
			}, wait[0] + rnd() * (wait[1] - wait[0]));
		}
		function playLoop(name) {
			var w = 0, i, pick = rnd() * LOOPS.reduce(function (a, l) { return a + l[1]; }, 0);
			for (i = 0; i < LOOPS.length - 1 && pick >= (w += LOOPS[i][1]); i++) { /* weighted pick */ }
			var l = name ? ALL_LOOPS.filter(function (x) { return x[0] === name; })[0] : LOOPS[i];
			if (l) playBeat(l[0], l[2]);
		}
		function endAsk() { if (askT) clearT(askT); askT = null; asking = false; }
		function ask(text) {
			if (!ASKING || !asksForInput(text)) return;
			endAsk(); asking = true;
			askT = setT(function () { askT = null; asking = false; show(); }, opts.askHold || 180000);
		}
		function endBeat() { if (timer) clearT(timer); timer = null; beat = null; }
		function playBeat(name, ms) {
			endBeat(); beat = name;
			timer = setT(function () { timer = null; beat = null; show(); }, ms || beats[name] || 1200);
			show();
		}
		if (LOOPS.length) armIdle();   // the page opens idle
		if (SLEEP) armSleep();
		return {
			// a new question cuts any beat short: the latest event wins
			start: function (id) { turns[id] = 'thinking'; stopDoze(); endBeat(); endAsk(); show(); },
			// the first streamed words are "the AI answers"
			delta: function (id) { if (turns[id] !== 'thinking') return; turns[id] = 'streaming'; playBeat('aha'); },
			// a reply that arrived whole (no delta) still gets its aha
			// text = the reply: one that ends by asking the member something holds asking after its aha
			done: function (id, text) { var t = turns[id]; delete turns[id]; ask(text); if (t === 'thinking') playBeat('aha'); else show(); },
			// the member started typing an answer
			answered: function () { if (asking) { endAsk(); show(); } },
			fail: function (id) { delete turns[id]; playBeat('oops'); },
			// a Claude Code session in one of the member's sandbox terminals is waiting on the member (polled flag, no timeout;
			// answered() does not clear it - typing in the chat box is not answering the terminal)
			terminal: function (on) { on = !!on && ASKING; if (on === termAsking) return; termAsking = on; if (on) stopDoze(); show(); },
			// the member is using the page (pointer / keys; the page throttles it): ends dozing and restarts the 5 min clock
			activity: function () { wake(); },
			// the page just loaded: the wave beat (if the rig has it), unless a turn is already running
			greet: function () { if (states.indexOf('wave') >= 0 && !Object.keys(turns).length) playBeat('wave', beats.wave || 2000); },
			// lab: play an idle loop now (a named one, or the weighted pick); a no-op for a state the rig lacks
			idleLoop: function (name) { if (!Object.keys(turns).length && base() === 'idle') playLoop(name); },
			loops: function () { return ALL_LOOPS.map(function (l) { return l[0]; }); },
			state: function () { return shown; },
			destroy: function () { endBeat(); endAsk(); if (idleT) clearT(idleT); idleT = null; if (sleepT) clearT(sleepT); sleepT = null; stopDoze(); turns = {}; }
		};
	}
	// Does a reply end by asking the member something? Its last non-empty line, stripped of anything after its last letter, digit or
	// question mark (markdown, quotes, emoji), ends in "?" (a question in the middle of a long answer does not count).
	function asksForInput(text) {
		var lines = String(text || '').split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
		if (!lines.length) return false;
		return /[?\uff1f]$/.test(lines[lines.length - 1].replace(/[^\p{L}\p{N}?\uff1f]+$/u, ''));
	}
	root.BPMascotTriggers = { create: create, asksForInput: asksForInput };
})(this);
