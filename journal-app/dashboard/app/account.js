import { BOOT, BP, api, el, extAll, extFirst, extHas, lateBound, toast } from './core.js';
import { mountMascot } from './minds.js';
import { bpAsk } from './ui.js';
import { undoStore } from './undo.js';
import { loadProjects } from './data.js';
import { voicePauseBlock } from './voice.js';
import { PLAN_NEED, claudeLoggedIn, claudeOptional, mountClaudeConnect, needClaude, pollClaude, set_claudeLoggedIn, set_claudePlanHook } from './claude.js';
import { projectNameFor } from './shell.js';
import { showProjectSettings } from './project-settings.js';
// Bridge-backed features (projects, terminals, usage) run in the member's own sandbox;
// BOOT.features.bridge is false only for a member on a deploy without member-login.
export function bridgeOff() { return !!(BOOT.features && BOOT.features.bridge === false); }
export var BRIDGE_OFF_MSG = 'Not available for your account yet.';
// Projects = the member's own GitHub repositories (bring-your-own GitHub,
// includes/github.php). Until they connect, the list is a Connect button.
export var GH_CONNECT = 'github-not-connected';
export function githubConnect(fromProject) {
	try { if (typeof fromProject === 'string' && fromProject) sessionStorage.setItem('bp_gh_return', fromProject); else sessionStorage.removeItem('bp_gh_return'); } catch (e) {}
	if (!(BOOT.github && BOOT.github.configured)) { toast('GitHub sign-in is not configured on this server.', true); return; }
	api('GET', BP + 'github/connect').then(function (r) { location.href = r.url; }).catch(function (e) { toast(e.message, true); });
}
export function githubDisconnect() {
	return api('POST', BP + 'github/disconnect').then(function () { BOOT.github.connected = false; BOOT.github.login = ''; toast('GitHub disconnected'); return loadProjects(); });
}
// First-run wizard entry: the implementation is installed below when this module loads.
var wizardImpl = null;
export function showWizard(opts) { if (wizardImpl) wizardImpl(opts || {}); }
// "You're set.": the small modal after the first-run wizard (also after the reload that follows it: sessionStorage bp_youre_set).
export function showYoureSet() {
	var o2 = el('div', 'bp-modal-ov'), m = el('div', 'bp-modal bp-ask bp-youre-set');
	var hd = el('div', 'bp-modal-head'); hd.appendChild(el('span', 'bp-modal-title', 'You’re set.'));
	var x2 = el('button', 'bp-modal-x', '✕'); x2.type = 'button'; hd.appendChild(x2); m.appendChild(hd);
	m.appendChild(el('p', 'bp-wiz-note', 'Open the journal, write today’s page, add a task, or start a project.'));
	var a2 = el('div', 'bp-ask-acts'), ok2 = el('button', 'bp-ask-btn bp-ask-ok', 'Close'); ok2.type = 'button'; a2.appendChild(ok2); m.appendChild(a2);
	function shut() { document.removeEventListener('keydown', k2, true); o2.remove(); }
	function k2(e) { if (e.key === 'Escape' || e.key === 'Enter') { e.preventDefault(); shut(); } }
	x2.addEventListener('click', shut); ok2.addEventListener('click', shut);
	o2.addEventListener('mousedown', function (e) { if (e.target === o2) shut(); });
	document.addEventListener('keydown', k2, true);
	o2.appendChild(m); document.body.appendChild(o2); try { ok2.focus(); } catch (e) {}
}
// A call the server refused because the member is not set up (api()): calls made meanwhile hang, so the page must reload once the
// set-up lands. During the first-run wizard nothing more is shown (it IS the set-up); otherwise the matching screen comes up.
var setupBlocked = false;
// Is the account still being created? Read from the account itself (owner 2026-12-07), never from a stored "wizard finished" mark,
// which went out of step with it (a member moved between sites, a code redeemed for a member): the mandatory two-step sign-in is
// the last part of creating an account, so while it is missing the "Create your account" page shows, each part in its real state.
// Two-step on and Claude missing is a set-up account whose Claude login lapsed: the Reconnect Claude page (needClaude).
export function accountOpen() { return !!BOOT.twostepRequired && !BOOT.twostep; }
export function twoStepApi(m, p, b) { return api(m, BP + p, b); }
function setupRefused(code) {
	setupBlocked = true;
	if (document.querySelector('.bp-wiz-ov')) return;
	if (extHas('gate:' + code)) { extFirst('gate:' + code, code); return; } // a module's own screen for its refusal (hooks.gate)
	if (code === 'bp_2fa_required') showWizard(); else needClaude();
}
lateBound.setupRefused = setupRefused;
// What leaving removes, as ONE sentence built from what the member has given us so far (owner 2026-12-16); nothing given = ''.
// Used by the first-run wizard's Cancel and by Settings, Delete account.
function removalSentence() {
	var gone = [], parts = [];
	if (BOOT.email) gone.push('email');
	extAll('accountRemovalNote').forEach(function (t) { gone.push(t); }); // what a module holds of theirs (hooks.accountRemovalNote)
	if (gone.length) parts.push('your ' + gone.join(' and ') + ' will be removed from our system');
	if (BOOT.memberChat && claudeLoggedIn === true && !claudeOptional) parts.push('you will be signed out of Claude');
	var t = parts.join(', and ');
	return t ? t.charAt(0).toUpperCase() + t.slice(1) + '.' : '';
}
// Settings, Delete account (account/delete): every member's own way out. The proof asked for is what the account has: a two-step
// code, else the password, else (a Google / Apple account with neither) the email typed out.
export function deleteAccount(btn, onChange) {
	var day = function (t) { return new Date(t * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' }); };
	var sec = null, now = false;
	btn.disabled = true;
	api('GET', BP + 'account/security').then(function (r) {
		btn.disabled = false; sec = r || {};
		// Time they have paid for is theirs (owner 2026-12-16): the account stays usable until that day and goes then, unless they
		// choose to give the rest up and go today.
		if (!sec.paidUntil) return true;
		return bpAsk({ title: 'Delete your account?', body: 'You have paid until ' + day(sec.paidUntil) + '. Your account stays usable until then and is deleted on that day. Your subscription does not renew.',
			okLabel: 'Delete on ' + day(sec.paidUntil), altLabel: 'Delete now', altDanger: true, cancelLabel: 'Keep my account' }).then(function (c) {
			if (!c) return false;
			now = !!(c && c.alt); return true;
		});
	}).then(function (go) {
		if (!go) return null;
		var kind = sec.twoStep ? 'code' : (sec.hasPassword ? 'pass' : 'email'), later = sec.paidUntil && !now;
		var body = (later ? 'On ' + day(sec.paidUntil) + ' your tasks, notes, projects and files will be deleted and cannot be restored.' : 'Your tasks, notes, projects and files will be deleted now and cannot be restored.')
			+ (sec.paidUntil && now ? ' You give up the time you have paid for until ' + day(sec.paidUntil) + '; it is not refunded.' : '')
			+ (removalSentence() ? ' ' + removalSentence() : '')
			+ '\n\n' + (kind === 'code' ? 'To confirm, type the 6-digit number from your authenticator app.' : kind === 'pass' ? 'To confirm, type your password.' : 'To confirm, type your email address.');
		return bpAsk({ title: later ? 'Delete your account on ' + day(sec.paidUntil) + '?' : 'Delete your account now?', body: body, input: true, inputType: kind === 'pass' ? 'password' : 'text',
			placeholder: kind === 'code' ? '6-digit number' : kind === 'pass' ? 'Password' : 'Email address', okLabel: later ? 'Delete on ' + day(sec.paidUntil) : 'Delete my account', cancelLabel: 'Keep my account', danger: true });
	}).then(function (proof) {
		if (proof == null) return;
		if (!proof) { toast('Nothing was deleted: the box was empty.', true); return; }
		btn.disabled = true;
		return api('POST', BP + 'account/delete', { proof: proof, now: now }).then(function (r) {
			if (r && r.scheduled) { btn.disabled = false; if (onChange) onChange(); return; } // stays signed in until that day
			location.href = '/';
		});
	}).catch(function (e) { btn.disabled = false; toast((e && e.message) || 'That did not work. Nothing was deleted.', true); });
}
// Set-up landed (two-step on, Claude connected, the wizard finished): true = the page is reloading, the caller stops there.
function setupLanded(youreSet) {
	if (!setupBlocked) return false;
	if (youreSet) { try { sessionStorage.setItem('bp_youre_set', '1'); } catch (e) {} }
	location.reload(); return true;
}

// ?mascot=lab: a big mascot with one button per rig state, the four chat events driving its own triggers, and chaos
// (a random state or event every 40-300 ms) to prove cuts stay smooth and nothing sticks. Shared test page with the
// project that draws the mascot.
export function showMascotLab() {
	if (!window.BPMascot || !window.BPMascotTriggers) { toast('mascot.js is not loaded', true); return; }
	var ov = el('div', 'bp-mlab'), card = el('div', 'bp-mlab-card');
	var close = el('button', 'bp-mlab-x', '\u2715'); close.type = 'button'; close.title = 'Close the mascot lab';
	card.appendChild(close);
	card.appendChild(el('h2', null, 'Mascot lab'));
	var stage = el('div', 'bp-mlab-stage'); card.appendChild(stage);
	var m = mountMascot(stage, 320), log = el('div', 'bp-mlab-log', 'idle'), seq = 0, open = [], chaosT = null, rate = 1;
	var set = m.rig.set;
	m.rig.set = function (s) { set(s); log.textContent = s; };
	var fast = false, t, termOn = false;
	function mkTriggers() {
		if (t) t.destroy();
		termOn = false;
		t = window.BPMascotTriggers.create({ set: m.rig.set, beats: window.BPMascot.beats, states: window.BPMascot.states, idleWait: fast ? [5000, 15000] : null, sleepAfter: fast ? 20000 : null });
	}
	mkTriggers();
	function row(label, items) {
		var r = el('div', 'bp-mlab-row'); r.appendChild(el('span', 'bp-mlab-lbl', label));
		items.forEach(function (it) { var b = el('button', 'bp-mlab-btn', it[0]); b.type = 'button'; b.addEventListener('click', it[1]); r.appendChild(b); });
		card.appendChild(r);
	}
	function ev(name) {
		if (name === 'start') { open.push(++seq); t.start(seq); return; }
		if (name === 'answered') { t.answered(); return; }
		if (name === 'load') { t.greet(); return; }
		if (name === 'term?') { termOn = !termOn; t.terminal(termOn); return; }
		var id = open[open.length - 1]; if (!id) return;
		if (name === 'done?') { t.done(id, 'Which one should I file it under?'); open.pop(); return; }
		t[name](id);
		if (name !== 'delta') open.pop();
	}
	row('state', window.BPMascot.states.map(function (s) { return [s, function () { m.rig.set(s); }]; }));
	row('event', ['load', 'start', 'delta', 'done', 'done?', 'answered', 'fail', 'term?'].map(function (n) { return [n, function () { ev(n); }]; }));
	// idle loops through the real trigger path (gum = one beat, asleep = held 60 s); fast idle = 5-15 s waits
	var loopsRow = ['gum', 'solitaire', 'asleep'].map(function (n) { return [n, function () { t.idleLoop(n); }]; });
	loopsRow.push(['random', function () { t.idleLoop(); }]);
	loopsRow.push(['fast idle: off', function () { fast = !fast; this.textContent = 'fast idle: ' + (fast ? 'on' : 'off'); open = []; mkTriggers(); }]);
	row('idle loop', loopsRow);
	if (!t.loops().length) card.appendChild(el('div', 'bp-mlab-log', 'idle loops: the rig lists no gum/solitaire/asleep state yet'));
	// heat: n bolts, the big centre one first (shown while thinking; the SESSIONS panel grows n with time working). speed: every CSS animation at 1x/3x/6x.
	row('heat', [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(function (n) { return [String(n), function () { m.rig.set('thinking'); if (m.rig.heat) m.rig.heat(n); log.textContent = 'thinking \u00b7 heat ' + n; }]; }));
	// rain: n raindrops under the cloud (shown while thinking; the SESSIONS panel shows one per running subagent).
	if (m.rig.gems) row('gems', [['0', []], ['1 haiku', ['haiku']], ['sonnet+opus', ['sonnet', 'opus']], ['one each', ['fable', 'opus', 'sonnet', 'haiku', '']], ['agent+2 shells', ['sonnet', 'shell', 'shell']], ['8', ['haiku', 'haiku', 'sonnet', 'sonnet', 'opus', 'fable', '', 'haiku']]].map(function (g) { return [g[0], function () { m.rig.set('thinking'); m.rig.gems(g[1]); log.textContent = 'thinking \u00b7 gems ' + (g[1].join(', ') || 'none'); }]; }));
	function speed() { if (!document.getAnimations) return; document.getAnimations().forEach(function (a) { if (stage.contains(a.effect && a.effect.target)) a.playbackRate = rate; }); }
	var speedT = setInterval(speed, 120);
	row('speed', [1, 3, 6].map(function (r) { return [r + '\u00d7', function () { rate = r; speed(); }]; }));
	var chaos = el('button', 'bp-mlab-btn', 'chaos'); chaos.type = 'button';
	function tick() {
		var all = window.BPMascot.states.concat(['start', 'delta', 'done', 'done?', 'answered', 'fail']), pick = all[Math.floor(Math.random() * all.length)];
		if (window.BPMascot.states.indexOf(pick) >= 0) m.rig.set(pick); else ev(pick);
		chaosT = setTimeout(tick, 40 + Math.random() * 260);
	}
	chaos.addEventListener('click', function () {
		if (chaosT) { clearTimeout(chaosT); chaosT = null; chaos.textContent = 'chaos'; } else { chaos.textContent = 'stop chaos'; tick(); }
	});
	var cr = el('div', 'bp-mlab-row'); cr.appendChild(el('span', 'bp-mlab-lbl', 'stress')); cr.appendChild(chaos); card.appendChild(cr);
	card.appendChild(log);
	close.addEventListener('click', function () { if (chaosT) clearTimeout(chaosT); clearInterval(speedT); t.destroy(); m.triggers.destroy(); ov.remove(); });
	ov.appendChild(card); document.body.appendChild(ov);
}
// /app/?github=connected|error:<code> — the OAuth callback page's landing. Anyone can link to that address, so only the results the
// server itself sends (lib/github.js githubFinish, routes/github.js) say anything; any other value shows nothing and opens nothing
// (the text went into the toast as it came).
var GITHUB_RESULTS = /^(connected|error:(unconfigured|denied|state|code|exchange|whoami))$/;
export function githubLandingNotice() {
	var m = /[?&]github=([^&]*)/.exec(location.search); if (!m) return;
	var v = ''; try { v = decodeURIComponent(m[1]); } catch (e) {}
	try { var u = new URLSearchParams(location.search); u.delete('github'); history.replaceState(null, '', location.pathname + (u.toString() ? '?' + u.toString() : '') + location.hash); } catch (e) {}
	if (!GITHUB_RESULTS.test(v)) return;
	if (v === 'connected') toast('GitHub connected' + (BOOT.github && BOOT.github.login ? ' as ' + BOOT.github.login : ''));
	else toast('GitHub connection failed (' + v.replace(/^error:/, '') + '). Try again from the project\u2019s settings.', true);
	var back = ''; try { back = sessionStorage.getItem('bp_gh_return') || ''; sessionStorage.removeItem('bp_gh_return'); } catch (e) {}
	if (back) showProjectSettings({ path: back, name: projectNameFor(back) }); // back where Connect was pressed
}

// ---- first-run wizard (accountOpen(): two-step sign-in not set up yet) ---
// It lived beside showSettings in renderShell until the lift of 2026-12-23; showWizard() dispatches to it.
// opts.page: one page a module draws ({cls, build(node, {close, shown}), noCancel}; hooks.wizard), in place of the pages below.
// opts.claude: the "not connected to Claude" re-entry (needClaude) - only the Claude page,
// and opts.onConnected runs after the sign-in lands. The first-run wizard carries the same page, which advances itself once connected.
// The Claude step is MANDATORY (owner, 2026-11-01: an early member reached the UI without Claude and hit errors): first run, Next stays
// locked on it until connected; the re-entry has no Later and ignores Esc - its only other exit is a small "log out" link.
wizardImpl = function (opts) {
	if (document.querySelector('.bp-wiz-ov')) return;
	var ov = el('div', 'bp-wiz-ov'), wiz = el('div', 'bp-wiz');
	ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true');
	var pages = [], cur = 0;
	function page(cls) { var p = el('div', 'bp-wiz-page ' + cls); pages.push(p); return p; }
	// The first run is the second half of the public welcome wizard (owner 2026-11-27): the same "Create your account" page, drawn by the
	// shared BPWelcome.account, with the account and the confirmed email shown done and, in member mode, Connect Claude live. Welcome and
	// What-it-is are public-only. No appearance step (owner 2026-11-21) and no GitHub step (2026-11-23): GitHub stays in Settings.
	// The Claude sign-in panel mounts the first time the page shows (the ttyd iframe needs a visible box to size its terminal).
	var W = window.BPWelcome, pc = null, ccHold = null, unmount = null, acct = null, ccAsked = false, voiceBlk = null;
	var CLAUDE_NOTE = PLAN_NEED + 'Your task chat and every terminal run on your own Claude account' + (PLAN_NEED ? '' : ' (Pro or Max)') + ', signed in once inside your own workspace. We never see or store your credentials.';
	if (opts.claude) { // the re-entry: its own single page
		if (!BOOT.memberChat) return;
		pc = page('bp-wiz-claude');
		pc.appendChild(el('h2', 'bp-wiz-h', 'Reconnect Claude'));
		pc.appendChild(el('div', 'bp-wiz-note', CLAUDE_NOTE));
		ccHold = el('div'); pc.appendChild(ccHold);
	} else if (opts.page) { // a module's own page in the wizard's frame (hooks.wizard): the module draws it; it is the last dot and has no Continue
		opts.page.build(page(opts.page.cls || ''), { close: function () { close(); }, shown: function () { return document.body.contains(ov); } });
	} else {
		var cBody = null;
		if (BOOT.memberChat) { cBody = el('div'); cBody.appendChild(el('div', 'bp-wiz-note', CLAUDE_NOTE)); ccHold = el('div'); cBody.appendChild(ccHold); }
		// Part d: two-step sign-in, the shared BPWelcome.twoStep, after Connect Claude. MANDATORY since 2026-11-29 (BOOT.twostepRequired,
		// MAM_TWOSTEP_REQUIRED): no Skip, and Finish stays locked until it is on (the server refuses wizard/done without it too).
		var dBody = el('div'), tsOpts = { api: twoStepApi, mode: 'intro', required: !!BOOT.twostepRequired, onDone: function () { BOOT.twostep = true; acct.set('d', 'done', 'On'); go(cur); advance(); } }; // straight on (owner 2026-12-18): no stop on four green checks and a Continue
		if (!BOOT.twostepRequired) tsOpts.onSkip = function () { acct.set('d', 'done', 'Skipped'); };
		if (!BOOT.twostep) dBody.appendChild(W.twoStep(tsOpts).node);
		acct = W.account({ parts: [
			{ key: 'a', title: 'Account', state: 'done', summary: BOOT.email || '' },
			{ key: 'b', title: 'Confirm your email', state: 'done', summary: 'Email confirmed' },
			BOOT.memberChat ? { key: 'c', title: 'Connect Claude', state: 'active', body: cBody }
				: { key: 'c', title: 'Claude in your terminal', state: 'done', summary: 'Terminals run Claude Code in your own sandbox. You sign in there with your own Claude account; we never see or store your credentials.' },
			BOOT.twostep ? { key: 'd', title: 'Two-step sign-in', state: 'done', summary: 'On' }
				: { key: 'd', title: BOOT.twostepRequired ? 'Two-step sign-in' : 'Two-step sign-in (optional)', state: BOOT.memberChat ? 'locked' : 'active', body: dBody }
		] });
		pages.push(acct.node);
		if (BOOT.memberChat) pc = acct.node;
		// The voice page (owner 2026-12-07): the member says something and the listener learns how long they pause. Optional:
		// Finish works without it, and the same block is in Settings.
		if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
			var pv = page('bp-wiz-voice');
			pv.appendChild(el('h2', 'bp-wiz-h', 'How you talk'));
			pv.appendChild(el('div', 'bp-wiz-note', 'You can ask by voice: press 🎤 Ask and speak, and your request is sent when you stop talking. Press the button below and talk for a moment, so the listener learns how long to wait for you. You can skip this and change it later in Settings, General.'));
			voiceBlk = voicePauseBlock({ noReview: true }); pv.appendChild(voiceBlk.node);
		}
	}
	// A login on a plan the site does not admit: say so above the sign-in panel, which stays up for another sign-in.
	var planWarn = el('div', 'bp-connect-state bad'); planWarn.style.display = 'none';
	if (ccHold) ccHold.parentNode.insertBefore(planWarn, ccHold);
	set_claudePlanHook(function (bad) {
		planWarn.style.display = bad ? '' : 'none';
		if (bad) planWarn.textContent = 'That Claude account is on the ' + bad.charAt(0).toUpperCase() + bad.slice(1) + ' plan, so it was signed out here. A Claude Max subscription is required: upgrade at claude.ai, then sign in below again, or sign in with a Max account.';
	});
	function claudeShown() {
		if (!ccHold || unmount) return;
		// First run: ask the server before mounting the sign-in panel. The wizard opens before the page's own status poll, so a
		// member who IS connected (a login from an earlier visit, or one the Claude step is not asked of) was handed the panel, which
		// waits for a new sign-in of their own and never finished: stuck on this part, two-step locked (Regina, 2026-12-07).
		if (!opts.claude && claudeLoggedIn === null && !ccAsked) {
			ccAsked = true;
			var again = function () { if (document.body.contains(ov)) go(cur); };
			pollClaude().then(again, again); return;
		}
		if (!opts.claude && claudeLoggedIn === true) { ccHold.appendChild(el('div', 'bp-connect-state ok', 'Connected.')); unmount = function () {}; if (acct) { acct.set('c', 'done', 'Connected'); if (!BOOT.twostep) acct.set('d', 'active'); } return; } // a finished part is a green check like the two above it (owner 2026-12-16)
		unmount = mountClaudeConnect(ccHold, function () {
			set_claudeLoggedIn(true);
			if (opts.claude) { close(); if (setupLanded()) return; if (opts.onConnected) opts.onConnected(); }
			else if (pages[cur] === pc) { go(cur); if (acct) { acct.set('c', 'done', 'Connected'); if (!BOOT.twostep) acct.set('d', 'active'); } } // go() unlocks Continue; the page stays so the optional two-step part can be used or skipped
		});
	}
	// No last page (owner 2026-11-29): Finish on the account page goes straight to the app, and "You're set." is a small modal there.
	if (opts.claude) pages = [pc];
	pages.forEach(function (p) { wiz.appendChild(p); });
	// bottom bar: the shared one (welcome.js), three dots as on the public page; the account page and the last page both sit on the third
	// No Skip and no Esc in the first-run wizard (owner, 2026-11-01: people closed it too fast); the way out is Continue to the end.
	var barX = W.bar(3), dots = barX.dots, back = barX.back, next = barX.next, acts = barX.acts;
	wiz.appendChild(barX.node);
	ov.appendChild(wiz); document.body.appendChild(ov);
	function go(n) {
		cur = Math.max(0, Math.min(pages.length - 1, n));
		pages.forEach(function (p, i) { p.style.display = i === cur ? '' : 'none'; });
		barX.setDot(2);
		back.style.visibility = cur === 0 ? 'hidden' : '';
		var locked = (pages[cur] === pc && claudeLoggedIn !== true) || (!opts.claude && !opts.page && BOOT.twostepRequired && !BOOT.twostep);
		next.disabled = locked;
		// A member a module still has a page for (hooks.wizardStep: a card to add) is not finishing here: that page is the next one (owner 2026-12-16).
		next.textContent = cur === pages.length - 1 && !stepAhead() ? 'Finish' : 'Continue';
		next.style.display = opts.claude || opts.page ? 'none' : '';
		if (pages[cur] === pc) claudeShown();
	}
	function close() { if (unmount) unmount(); if (voiceBlk) voiceBlk.close(); document.removeEventListener('keydown', onKey, true); ov.remove(); }
	function stepAhead() { return !opts.claude && !opts.page && extFirst('wizardStep'); } // the refusal code whose screen is the page after this one
	function finish() {
		close(); if (opts.claude) return; // the re-entry: it returns on the next load if still not connected
		var ahead = stepAhead();
		if (ahead) { setupRefused(ahead); return; } // straight on to the module's page: no reload, no wait for a refused call
		// Nothing to tell the server: Finish is only unlocked once two-step is on, which IS the account being set up. Calls the page
		// made behind the wizard were refused (the server's set-up gate): reload, and the load posts the browser's time zone.
		if (setupLanded(true)) return;
		showYoureSet();
	}
	function advance() { if (next.disabled || opts.page) return; if (cur === pages.length - 1) finish(); else go(cur + 1); }
	function onKey(e) {
		if (e.key !== 'Escape' && e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return; // typing (the sign-in code box)
		if (e.key === 'Escape') { e.preventDefault(); return; } // no Esc exit anywhere in the wizard (the Claude step is mandatory)
		else if (e.key === 'ArrowRight' || e.key === 'Enter') {
			if (e.key === 'Enter' && e.target && e.target.tagName === 'BUTTON') return; // let a focused button act
			e.preventDefault(); advance();
		} else if (e.key === 'ArrowLeft') { e.preventDefault(); go(cur - 1); }
	}
	document.addEventListener('keydown', onKey, true);
	if (opts.claude) dots.style.visibility = 'hidden'; // a module's page keeps them: it is the last dot
	// Cancel (owner 2026-11-29; replaces the small "log out"): the one way out of the wizard = sign out, which lands on the public landing page.
	// Cancel (owner 2026-12-16): for a sign-up that is not through set-up yet (BOOT.fresh, server ready.js freshSignup) it asks, then
	// removes the registration (account/cancel-signup: signed out everywhere, the account and its workspace gone) and lands on the
	// public page. For anybody else the wizard is a re-entry (two-step asked later, Claude to reconnect): Cancel only signs out.
	var outA = el('button', 'bp-ask-btn bp-wiz-cancel', 'Cancel'); outA.type = 'button';
	outA.addEventListener('click', function () {
		if (!BOOT.fresh) { undoStore.clear(); location.href = BOOT.logout; return; }
		var p = bpAsk({ title: 'Are you sure?', body: removalSentence(), okLabel: 'Yes', cancelLabel: 'No' });
		var mo = document.querySelectorAll('.bp-modal-ov'); if (mo.length) mo[mo.length - 1].classList.add('bp-over-wiz'); // above the wizard
		p.then(function (r) {
			if (!r) return;
			outA.disabled = true; outA.textContent = 'One moment…';
			api('POST', BP + 'account/cancel-signup', {}).then(function () { location.href = '/'; }, function (e) {
				if (e && e.status === 409) { undoStore.clear(); location.href = BOOT.logout; return; } // set up after all: just sign out
				outA.disabled = false; outA.textContent = 'Cancel'; toast((e && e.message) || 'That did not work. Try again.', true);
			});
		});
	});
	if (opts.page && opts.page.noCancel) outA.style.display = 'none'; // nothing to cancel on this page (the card is in): the way out is Settings, Delete account
	acts.insertBefore(outA, acts.firstChild);
	back.addEventListener('click', function () { go(cur - 1); }); next.addEventListener('click', advance);
	go(0);
};
