/* Journal dashboard SPA — left navigator bar + right detail page. Vanilla JS. */
import { BOOT, BP, api, extAll, onReturn, state, toast } from './app/core.js';
import './app/theme.js';
import './app/minds.js';
import './app/ui.js';
import './app/editor.js';
import './app/undo.js';
import './app/links.js';
import './app/graph.js';
import { loadArchived, loadClaw, loadProjects, loadToday, loadTodos } from './app/data.js';
import { accountOpen, githubLandingNotice, showMascotLab, showWizard, showYoureSet } from './app/account.js';
import { loadClawStuck } from './app/models.js';
import './app/terminal.js';
import './app/files.js';
import './app/voice.js';
import { claudeLoggedIn, needClaude, pollClaude } from './app/claude.js';
import { initVersionWatch, loadExt, loadParts, pollRecents, renderProjects, renderRecents, renderShell, renderToday } from './app/shell.js';
import './app/settings.js';
import { renderTodos } from './app/tasks.js';
import { VIEW_KEY, deepLink, pinnedView, showView } from './app/nav.js';
import './app/shortcuts.js';
import './app/when.js';
import './app/calendar.js';
import './app/journal.js';
import './app/taskview.js';
import './app/panes.js';
import './app/chat.js';
import './app/connect.js';
import './app/project-settings.js';
import './app/project.js';
import './app/steps.js';
import './app/manage.js';
import { initUsageWatch } from './app/usage.js';
import './app/files-pure.js';
import './app/links-pure.js';
import './app/task-state.js';
import './app/term-attach.js';
import './app/term-embed.js';
import './app/term-watch.js';
import './app/upload.js';
// ---- boot --------------------------------------------------------------
// The page parts of modules (BOOT.modules) load first: their screens must be there for the first call the server refuses. A member
// without any (every member of a site with no module) starts at once, as before.
var partsReady = loadParts();
if (partsReady) await partsReady;
renderShell();
// Keep the app pinned to the top of the layout viewport. The app is a fixed
// 100dvh box (overflow:hidden) and the viewport meta already opts into
// interactive-widget=resizes-content — but Android Chromium with the BOTTOM
// address bar can still pan the layout viewport when the keyboard opens
// (focusing the chat box at the bottom of a long todo page), and once panned
// the top toolbar is off-screen with no scrollable way back. Whenever a stray
// scroll offset exists and no editable is focused (never fight the browser's
// caret-reveal while typing), snap back to 0.
function initViewportPin() {
	var vv = window.visualViewport, t = null;
	function typing() {
		var a = document.activeElement;
		return !!(a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT' || a.isContentEditable));
	}
	function pin() {
		if (t) return;
		t = setTimeout(function () {
			t = null;
			// Window scroll: only when not typing (the pan may be revealing the caret).
			if (!typing() && (window.scrollY || document.documentElement.scrollTop || 0) > 1) window.scrollTo(0, 0);
			// Fixed-layout wrappers (overflow clip/hidden): a user can never scroll
			// these, so ANY scrollTop is keyboard-reveal wreckage — reset even while
			// typing (the layout fits post-resize, so the caret stays visible).
			// overflow:clip engines make this a no-op; it's the hidden-fallback belt.
			['bp-app'].forEach(function (id) { var n = document.getElementById(id); if (n && n.scrollTop > 1) n.scrollTop = 0; });
			var sels = document.querySelectorAll('.bp-right--split, .bp-right--fill, .td-split.mode-session .td-session');
			for (var i = 0; i < sels.length; i++) { if (sels[i].scrollTop > 1) sels[i].scrollTop = 0; }
		}, 150);
	}
	if (vv) { vv.addEventListener('resize', pin); vv.addEventListener('scroll', pin); }
	window.addEventListener('focusout', pin, true);
	window.addEventListener('scroll', pin, { passive: true });
}
initViewportPin();
initVersionWatch();
initUsageWatch();
// Keep RECENT live across clients: refresh on reopen (focus/visibility) and on a
// gentle interval. Tiny payload; server-authoritative so it self-corrects.
onReturn(function () { pollRecents(true); });
setInterval(pollRecents, 20000);

// Day rollover: a tab left open past local midnight keeps state.today pinned to
// yesterday, so the day-nav 'today' button grays on the wrong day (and "jump to
// today" lands yesterday). When the browser's local date no longer matches the
// loaded one, re-fetch today and refresh the views that key off it. loadToday
// get-or-creates the new day (idempotent); lastTodaySync prevents a refetch loop
// when the browser tz differs from the site tz (loaded date never matches local).
var lastTodaySync = '';
function localYmd() { var d = new Date(); return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); }
function refreshTodayIfRolled() {
	var lt = localYmd();
	if (lt === state.today.date || lt === lastTodaySync) return;
	lastTodaySync = lt;
	loadToday().then(function () {
		renderToday();
		// Re-render the open journal day so its 'today' button re-evaluates — but not
		// while it's being edited (would discard unsaved text); the next day-switch
		// click recomputes the button anyway.
		var jb = document.getElementById('bp-journal-body');
		if (state.view && state.view.type === 'journal' && !(jb && document.activeElement === jb)) {
			showView('journal', state.view.id || state.today.id);
		}
	}).catch(function () {});
}
onReturn(refreshTodayIfRolled);
setInterval(refreshTodayIfRolled, 60000);

// Always-on heal badge: keep the stuck-session set fresh (fleet capture-pane sweep,
// so gently — every 90s, and 2.5s AFTER a return so the ~3s ssh fan-out never
// competes with the cheap refreshers; the route also caches 60s). Deferred off
// the critical boot path.
loadClawStuck();
var stuckReturnTimer = 0;
onReturn(function () { clearTimeout(stuckReturnTimer); stuckReturnTimer = setTimeout(loadClawStuck, 2500); });
setInterval(loadClawStuck, 90000);

// Terminal stale-paint auto-repair. A claw pane can go blank ("one rectangle")
// while the session + WS + server are all verified healthy: xterm's canvas drew
// into a backgrounded or mis-sized layer and the browser never composited it to
// screen (the stale-composite / size-race class — hit 2026-07-10 and 2026-07-16).
// The human remedy is "switch away from the tab and back / resize the window";
// this automates the "and back" trigger. On the parent tab regaining visibility
// or focus, force the same-origin terminal iframe to re-composite + refit: a
// reflow toggle on the wrap (re-blits the canvas layer), then a resize event
// dispatched into the iframe window (ttyd's fit handler recomputes rows/cols at
// the now-correct size and repaints). NO-OP on a healthy pane. It CANNOT fix a
// crashed browser GPU process (that layer is below JS — see the journal-claw
// skill triage: only a full browser/GPU restart clears that; a native terminal on the same
// session is the meanwhile workaround). Same-origin is guaranteed (clawUrl is same host), and the
// wheel/paste wiring already reaches into ifr.contentDocument, so this is safe.
function repaintTerminal() {
	var wrap = document.getElementById('bp-term'); if (!wrap) return;
	var ifr = wrap.querySelector('iframe.term-frame'); if (!ifr) return;
	try {
		wrap.style.transform = 'translateZ(0)';
		void wrap.offsetHeight; // sync reflow so the compositor re-blits the layer
		requestAnimationFrame(function () {
			wrap.style.transform = '';
			try { if (ifr.contentWindow) ifr.contentWindow.dispatchEvent(new Event('resize')); } catch (e) {}
		});
	} catch (e) {}
}
var repaintTimer = 0;
function scheduleRepaint() { clearTimeout(repaintTimer); repaintTimer = setTimeout(repaintTerminal, 60); }
onReturn(scheduleRepaint);

renderRecents(); // seed from BOOT.recents immediately
githubLandingNotice(); // /app/?github=… from the OAuth callback page
// The first-run wizard does not wait for the loads below: for a member who is not set up the server refuses them (api() leaves them
// hanging; the page reloads when the wizard finishes), so the chain's own showWizard() would never run.
// What a module's page part does at the start (hooks.onBoot): a ?query its own redirect came back with, before the first screen.
try { extAll('boot'); } catch (e) {}
// An account that is not set up yet has no last view of its own: forget the browser's (a deleted account's id can be given out again).
// A new member always lands on today's Journal page (owner 2026-12-18): BOOT.fresh = the sign-up is not through set-up (card included).
if (accountOpen() || BOOT.fresh) { try { sessionStorage.removeItem(VIEW_KEY); localStorage.removeItem(VIEW_KEY); } catch (e) {} }
if (accountOpen() && !/[?&]mascot=lab\b/.test(location.search)) showWizard();
Promise.all([loadToday(), loadTodos(), loadProjects(), loadClaw(), loadArchived()])
	.then(function () {
		renderToday(); renderProjects(); renderTodos(); renderRecents();
		var deep = deepLink(); // #project=…&ask=… (status board "Fix") beats the pinned view
		var lv = deep ? null : pinnedView(); // this device's pin, else the shared "last opened"
		// A view the member opened while the loads above were still running stays (drawn again, now with its data): the pinned view was
		// put over it before, so on a slow start a click on the Today card was undone a moment later.
		var pre = state.view.type !== 'empty' ? state.view : null, preOpts = {};
		if (pre) { for (var pk in pre) { if (pk !== 'type' && pk !== 'id' && pk !== 'title') preOpts[pk] = pre[pk]; } }
		if (deep) { showView('project', deep.id); }
		else if (pre) { showView(pre.type, pre.type === 'journal' && !pre.id && !pre.date ? state.today.id : pre.id, preOpts); }
		else if (lv && lv.type === 'journal' && !lv.id) { if (lv.date) showView('journal', 0, { date: lv.date }); else showView('journal', state.today.id); } // a day without an entry
		else if (lv && lv.type && lv.type !== 'empty') { showView(lv.type, lv.id); }
		else { showView('journal', state.today.id); }
		loadExt();
		// keep the member's stored zone = this browser's (the default zone of a new scheduled job, the day clock); the wizard alone left it unset
		// for an imported account and stale after a move
		try { var bz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; if (bz && bz !== BOOT.tz) api('POST', BP + 'tz', { tz: bz }).then(function (r) { if (r && r.ok) BOOT.tz = bz; }, function () {}); } catch (e) {}
		try { if (sessionStorage.getItem('bp_youre_set')) { sessionStorage.removeItem('bp_youre_set'); showYoureSet(); } } catch (e) {} // the reload after the first-run wizard (setupLanded)
		if (/[?&]mascot=lab\b/.test(location.search)) showMascotLab();
		else if (accountOpen()) showWizard(); // also an account from before two-step became mandatory
		else if (BOOT.memberChat) {
			// Signed in to the app = signed in to Claude: anything but a known yes puts the wizard back up on its Claude step.
			pollClaude().then(function () { if (claudeLoggedIn !== true) needClaude(); }).catch(function () {});
		}
	})
	.catch(function (e) { toast('Load failed: ' + e.message, true); });
