import { BOOT, BP, api, autoResume, autoStart, el, pendingAsk, set_autoResume, set_autoStart, state, toast } from './core.js';
import { ckClicked, pinProjectHost } from './minds.js';
import { bpConfirm, bpOverflow, outsideFrames, tabClosable } from './ui.js';
import { loadClaw, waitSandbox } from './data.js';
import { BP_MODELS, decorateModelOptions, fillModelOptions, hostLacksCheckpoint, isFossSession, isOpenModel, isStuck, lastPaneSession, loadClawModel, modelOptionFor, ocName, set_bpTermModel, siblingOf } from './models.js';
import { injectTermText, sendTermKey } from './terminal.js';
import { fitTopName, placeCx } from './shell.js';
import { askFor } from './nav.js';
import { scTitle } from './shortcuts.js';
import { bpTodoHot, bpTodoSave } from './panes.js';
import { bpTermSeat, clawForProject, paneSeat, rememberStartModel, seat2Intro, seatLabel, sessSeat, setPaneSeat, set_bpSeatChanged, set_bpTermSeat, startModelFor } from './term-attach.js';
import { bpStopSession, clearTermActions, currentClawSession, embedTerminal } from './term-embed.js';
import { CTX_WINDOW, bpCtxLast, bpCtxPaint, ctxTokens, set_bpCtxPaint } from './term-watch.js';
// The project half of the one task view (a task that holds a folder): the project's own controls in the top bar (issues, seat, model,
// context meter, stop), the session in `sessPane` (host, seat, ▶ start, terminal). `id` is the project's id in the list (the view's id).
// The title, the notes, the steps and the links belong to the task view (renderTodoView), which calls this once its split is on the page.
export function mountProject(box, proj, id, split, sessPane) {
	var head = el('div', 'bp-head');
	// ONE head row: issues · host on the left, then the
	// bp-head-right spacer (margin-left:auto) pushes the session buttons right.
	// issue count button → modal of clickable issues (hidden when there are none)
	var issBtn = el('button', 'bp-issues-btn'); issBtn.style.display = 'none'; issBtn.title = 'Open issues';
	head.appendChild(issBtn); // board link lives in the issues modal now
	// active-host selector: the single host this project's ToDo.txt + session share
	// The host concept stays internal (the server's one `sandbox` host): `hostSel` is a HIDDEN select (id bp-claw-host, read by hostSelValue,
	// updateLoginExpiryChip) that still carries the active host. What the member sees in its place is the SEAT selector (owner 2026-11-27):
	// `seat 1` / `seat 2` (the latter only when the project has a second seat), remembered per project. The terminal, ▶ start, 🛑, ⟳ / ⟳+,
	// model picker, key bar and link rows all follow the embedded session; the ToDo editor, Files and schedule stay on seat 1.
	// The seat selector shows only when the project HAS a second seat (owner 2026-12-04: a dropdown holding just "seat 1" is noise).
	var hostSel = el('select', 'claw-host'); hostSel.id = 'bp-claw-host'; hostSel.hidden = true;
	(BOOT.claw_hosts || []).forEach(function (h) { var o = el('option', null, h); o.value = h; hostSel.appendChild(o); });
	head.appendChild(hostSel);
	// Always built, hidden while the project has one seat: project settings add or remove the second seat while this pane is open
	// (bpSeatChanged), and the selector must appear or go at once, without a reload.
	set_bpSeatChanged(null); set_bpTermSeat(null);
	// The folder moved under this open pane (rename, move: followMove): only the session pane starts again, at the new path. `restart`: a session
	// of this pane was closed by the move, so one starts by itself (autoStart: no ▶ to press), inside `convo` when the server knew it.
	sessPane._proj = proj; // the view's own object: followMove and the stop handler read the live path from it
	sessPane._remount = function (restart, convo) {
		if (bpTermSeat && bpTermSeat.getAttribute('data-proj')) bpTermSeat.setAttribute('data-proj', proj.path);
		var oldT = sessPane.querySelector('#bp-term'); if (oldT) oldT.remove(); // the closed session's pane: no [exited] shown while the new one is made
		if (restart) { set_autoStart(proj.path); set_autoResume(convo ? { path: proj.path, id: convo, direct: true } : null); }
		loadClaw().then(function () {
			if (state.view.type !== 'project' || !sessPane.isConnected) return;
			renderProjectClaw(sessPane, proj, hostSel.value);
		});
	};
	if (proj) {
		var seatSel = el('select', 'claw-host bp-seat-sel'); seatSel.id = 'bp-seat-sel'; seatSel.title = 'Which of this project\u2019s terminal seats to show';
		[1, 2].forEach(function (n) { var o = el('option', null, 'seat ' + n); o.value = String(n); seatSel.appendChild(o); });
		seatSel.hidden = !proj.seat2;
		seatSel.value = String(proj.seat2 ? paneSeat(proj) : 1);
		seatSel.addEventListener('change', function () {
			var n = seatSel.value === '2' ? 2 : 1;
			if (paneSeat(proj) === n) return;
			setPaneSeat(proj.path, n);
			renderProjectClaw(sessPane, proj, hostSel.value);
			if (n === 2) seat2Intro(proj.path);
		});
		seatSel.setAttribute('data-proj', proj.path); set_bpTermSeat(seatSel); // not in the head: embedTerminal / renderProjectClaw place it left of the model selector
		set_bpSeatChanged(function (path, on) {
			if (path !== proj.path || bpTermSeat !== seatSel) return;
			var was2 = seatSel.value === '2'; proj.seat2 = !!on; seatSel.hidden = !on;
			if (!on) { seatSel.value = '1'; if (was2) renderProjectClaw(sessPane, proj, hostSel.value); } // setPaneSeat(path, 1) was done by the caller
		});
	}
	// Model dropdown for the live session — value read via claw/model when a
	// session embeds (hidden until then). Changing it does a PINNED RESPAWN
	// (claw/heal with model, no update): `claude --continue --model <id>`.
	// NOT a `/model` injection — a typed `/model <id>` in the TUI always
	// SAVES AS THE HOST'S DEFAULT (writes ~/.claude/settings.json, which is
	// a symlink on a managed host → dirties that host's settings repository; how the sweep-commit
	// mystery of 2026-07-10 happened). Launch-time --model is session-only
	// per the docs, and the respawn also passes availability gates.
	var modelSel = el('select', 'claw-host bp-term-model'); modelSel.id = 'bp-term-model';
	modelSel.title = 'Model for this session (restarts it in place with --model; conversation continues)';
	modelSel.style.display = 'none';
	fillModelOptions(modelSel, null, 'fable'); // claude models until a session's host+model are known (loadClawModel refills)
	decorateModelOptions(modelSel); // grey out + label any already-maxed tiers
	modelSel.addEventListener('change', function () {
		var s = currentClawSession;
		var prev = modelSel.getAttribute('data-cur') || '';
		var v = modelSel.value;
		function revert() { if (prev) modelSel.value = prev; }
		if (!s) { toast('No live session', true); revert(); return; }
		var fromOpen = isFossSession(s), toOpen = isOpenModel(v);
		var label = (BP_MODELS.filter(function (m) { return m[0] === v; })[0] || [v, v])[1];
		var t0 = document.getElementById('bp-term'); var box = t0 && t0.parentNode;
		// Start a session for this project on this host and show it. name: the claude
		// name (bridge) or its -oc twin for an open model; the model rides in clawUrl.
		function startOn(model) {
			rememberStartModel({ path: s.project }, model);
			toast('Starting ' + label + ' on ' + seatLabel(s) + '…');
			return api('POST', BP + 'claw/start', Object.assign({ project: s.project, host: s.host }, sessSeat(s) === 2 ? { seat: 2 } : {})).then(function (ns) { return waitSandbox(ns, null); }).then(function (ns) {
				return loadClaw().then(function () {
					modelSel.disabled = false; modelSel.setAttribute('data-cur', model);
					var born = { host: ns.host, name: isOpenModel(model) ? ocName(ns.name) : ns.name, cwd: ns.cwd, project: ns.project, seat: ns.seat, model: model, start: true };
					embedTerminal(box, born);
					setTimeout(function () { if (currentClawSession && currentClawSession.name === born.name) loadClawModel(currentClawSession); }, 8000);
				});
			});
		}
		function fail(e) { modelSel.disabled = false; revert(); toast('Switch failed: ' + (e && e.message) + ' — use 🛑 stop then ▶ start', true); }
		if (fromOpen && toOpen) {
			// OpenCode → OpenCode: the harness fixes the model at launch and open
			// models run one at a time on their host (owner rule 2026-09-18) — stop
			// the running one first, then start fresh on the pick. Never two.
			bpConfirm('Switch to ' + label + '? This STOPS the current OpenCode session on ' + seatLabel(s) + ' (its conversation is not carried over) and starts a fresh OpenCode session on it.', { okLabel: 'Stop + start', danger: true }).then(function (ok) {
				if (!ok) { revert(); return; }
				if (!box || !s.project) { toast('Cannot restart here — use 🛑 stop then ▶ start', true); revert(); return; }
				modelSel.disabled = true;
				// Tear the iframe down BEFORE the kill: ttyd re-runs claw-attach when the
				// terminal client reconnects, and claw-attach creates the session again
				// with the OLD iframe's URL (no model after a page reload → default
				// claude). With no client, nothing respawns; the fresh iframe below
				// carries the pick. (2026-09-18: the first switch landed on claude.)
				t0.remove(); clearTermActions();
				toast('Stopping the session on ' + seatLabel(s) + '…');
				api('POST', BP + 'claw/kill', { host: s.host, session: s.name })
					.then(function () { return loadClaw(); })
					.then(function () { return startOn(v); })
					.catch(function (e) { fail(e); loadClaw().then(function () { if (box.isConnected) renderProjectClaw(box, box._proj || { path: s.project }, s.host); }); });
			});
			return;
		}
		if (!fromOpen && toOpen) {
			// Claude → OpenCode: the Claude session KEEPS RUNNING (⇄ brings it back).
			// A live OpenCode twin on the same model is simply shown; on another
			// model it is stopped first (OpenCode → OpenCode rule); none → start one.
			if (!box || !s.project) { toast('Use ▶ start for an open model here', true); revert(); return; }
			var sib = siblingOf(s);
			modelSel.disabled = true;
			var chain = sib
				? api('GET', BP + 'claw/model?host=' + encodeURIComponent(sib.host) + '&cwd=' + encodeURIComponent(sib.cwd) + '&session=' + encodeURIComponent(sib.name)).then(function (r) {
					if (modelOptionFor((r && r.model) || '') === v) { modelSel.disabled = false; embedTerminal(box, sib); return null; }
					return bpConfirm('Switch to ' + label + '? The OpenCode session already running for this project on ' + seatLabel(s) + ' is on another model — it will be STOPPED and a fresh one started on ' + label + '. (Your Claude session keeps running.)', { okLabel: 'Stop + start', danger: true }).then(function (ok) {
						if (!ok) { modelSel.disabled = false; revert(); return null; }
						return api('POST', BP + 'claw/kill', { host: sib.host, session: sib.name }).then(function () { return loadClaw(); }).then(function () { return startOn(v); });
					});
				})
				: startOn(v);
			chain.catch(fail);
			return;
		}
		if (fromOpen && !toOpen) {
			// OpenCode → Claude: the OpenCode session KEEPS RUNNING (⇄ brings it
			// back). A live Claude twin is shown, then moved to the pick in place if
			// it is on another model; none → start one on the pick.
			if (!box || !s.project) { toast('Use ▶ start for a Claude model here', true); revert(); return; }
			var csib = siblingOf(s);
			if (!csib) { modelSel.disabled = true; startOn(v).catch(fail); return; }
			embedTerminal(box, csib);
			api('GET', BP + 'claw/model?host=' + encodeURIComponent(csib.host) + '&cwd=' + encodeURIComponent(csib.cwd) + '&session=' + encodeURIComponent(csib.name)).then(function (r) {
				if (modelOptionFor((r && r.model) || '') === v) return;
				toast('Moving the Claude session to ' + v + '…');
				return api('POST', BP + 'claw/heal', { host: csib.host, session: csib.name, cwd: csib.cwd, model: v }).then(function () {
					setTimeout(function () { if (currentClawSession && currentClawSession.name === csib.name) loadClawModel(currentClawSession); }, 4000);
				});
			}).catch(function (e) { toast('Switch failed: ' + (e && e.message), true); });
			return;
		}
		bpConfirm('Switch this session to ' + v + ' on ' + seatLabel(s) + '? It restarts in place — the conversation continues on the new model. (Save any unsent draft first.)', { okLabel: 'Switch' }).then(function (ok) {
			if (!ok) { revert(); return; }
			modelSel.disabled = true;
			toast('Switching to ' + v + ' on ' + seatLabel(s) + '…');
			api('POST', BP + 'claw/heal', { host: s.host, session: s.name, cwd: s.cwd, model: v })
				.then(function () {
					modelSel.disabled = false; modelSel.setAttribute('data-cur', v);
					// NOT "Restarted on X" — the switch is only real once the next
					// assistant reply records the model in the transcript. loadClawModel
					// (focus + 90s) reads that back and will correct the dropdown if the
					// switch did not take, so the UI stays honest without over-claiming here.
					toast('Restarting on ' + v + '… (confirmed on the next reply)');
					// Re-read a few times: the respawn's login shell can still be sourcing
					// its profile at 4 s (the bridge then reads the launch file), and the
					// transcript only names the new model after its first reply.
					[4000, 12000, 30000].forEach(function (ms) { setTimeout(function () { if (currentClawSession && currentClawSession.name === s.name) loadClawModel(currentClawSession); }, ms); });
				}, function (e) { modelSel.disabled = false; revert(); toast('Switch failed: ' + (e && e.message), true); });
		});
	});
	set_bpTermModel(modelSel); // lives in the terminal's bottom key bar (embedTerminal puts it there)
	var right = el('div', 'bp-head-right bp-ovf-group');
	// Session-action slot, filled by embedTerminal when a session is live (emptied
	// by clearTermActions when none): 🛑 stop. Toolbar order: 🛑 ⟳ ⟳+ ⬆.
	var termActs = el('span', 'bp-term-acts bp-ovf-group'); termActs.id = 'bp-term-acts';
	right.appendChild(termActs);
	// ⟳ PARK this session: checkpoint + sync + /clear, but NO /pickup — its
	// `> resume —` item stays in ToDo.txt for the PRIMARY session's pickup to drain
	// (the multi-session model — see runProjectSync). Sits to the LEFT of the host
	// selector.
	// (the ⟳ park button and 🛑 left the head 2026-12-04: both are in the Compact button's menu, top bar)
	// ⟳+ same checkpoint + sync + /clear, then `/pickup` — the primary session's
	// button: takes EVERY parked `> resume —` item and starts on them fresh.
	// Nothing is lost: the checkpoint writes everything to the skills/CLAUDE.md first.
	// Since 2026-12-04 it sits right of the project title in the top bar, as the plunger mascot over a bar that shows how full the
	// session's context is (bpCtxPaint): the member recycles the context themselves instead of Claude Code compacting at a lower size.
	var syncClearBtn = el('button', 'bp-cx-btn'); syncClearBtn.type = 'button';
	syncClearBtn.id = 'bp-sync-clear'; // stable hook for the (Ctrl/Cmd)+Shift+S shortcut (bpRecyclePlus)
	var ctxFace = el('span', 'bp-cx-face bp-mind-off');
	syncClearBtn.appendChild(ctxFace); syncClearBtn.appendChild(el('span', 'bp-cx-btn-t', 'Compact'));
	// Just the plunger, no mascot (owner 2026-12-05): a detonator box with its T handle, drawn here (not the mascot rig), so the icon reads at 24px.
	ctxFace.innerHTML = '<svg class="bp-plg" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false">' +
		'<g class="bp-plg-sparks"><path d="M12 1.2V3.6M5.6 3.2L7.2 5M18.4 3.2L16.8 5M2.6 8.4H5M19 8.4H21.4"/></g>' +
		'<g class="bp-plg-handle"><path class="bp-plg-shaft" d="M12 6.5V14"/><path class="bp-plg-bar" d="M6.5 6.5H17.5"/></g>' +
		'<rect class="bp-plg-box" x="3.5" y="12.5" width="17" height="9" rx="1.8"/><rect class="bp-plg-label" x="7" y="15.4" width="10" height="3.2" rx=".8"/></svg>';
	// the plunger holds still (bp-mind-off pauses it) and plays only under the pointer or keyboard focus
	['mouseenter', 'focus'].forEach(function (ev) { syncClearBtn.addEventListener(ev, function () { ctxFace.classList.remove('bp-mind-off'); }); });
	['mouseleave', 'blur'].forEach(function (ev) { syncClearBtn.addEventListener(ev, function () { ctxFace.classList.add('bp-mind-off'); }); });
	syncClearBtn.addEventListener('mousedown', function (e) { e.preventDefault(); });
	syncClearBtn.addEventListener('click', function () { runProjectSync(syncClearBtn, proj, true); });
	scTitle(syncClearBtn, 'Compact: checkpoint, then a fresh context that picks the work up again.', 'checkpoint');
	syncClearBtn.setAttribute('aria-label', 'Compact: checkpoint, clear and pick up');
	// The meter: a legend row (CONTEXT + the reading on the left, the 1M mark on the right) over the bar.
	var ctxMeter = el('span', 'bp-cx-meter bp-mt'), ctxTop = el('span', 'bp-mt-top'), ctxVal = el('span', 'bp-mt-val'), ctxBar = el('span', 'bp-mt-bar'), ctxFill = el('span', 'bp-mt-fill');
	var ctxLeg = el('span', 'bp-mt-leg'); ctxLeg.appendChild(el('span', null, 'Context')); ctxLeg.appendChild(ctxVal);
	var ctxMax = el('span', 'bp-mt-max', ctxTokens(CTX_WINDOW)); ctxTop.appendChild(ctxLeg); ctxTop.appendChild(ctxMax);
	ctxBar.appendChild(ctxFill); ctxMeter.appendChild(ctxTop); ctxMeter.appendChild(ctxBar);
	ctxMeter.setAttribute('role', 'meter'); ctxMeter.setAttribute('aria-valuemin', '0'); ctxMeter.setAttribute('aria-valuemax', String(CTX_WINDOW));
	// Split button: Compact (checkpoint + clear + pickup) and a ▾ menu with the two other endings of a checkpoint.
	var cxMore = el('button', 'bp-cx-more'); cxMore.type = 'button'; cxMore.appendChild(el('span', 'bp-cx-caret')); // a drawn caret: the ▾ glyph is missing from some fonts
	cxMore.title = 'Compact choices';
	cxMore.setAttribute('aria-label', 'More compact actions'); cxMore.setAttribute('aria-haspopup', 'menu'); cxMore.setAttribute('aria-expanded', 'false');
	var cxMenu = el('div', 'bp-cx-menu'); cxMenu.hidden = true; cxMenu.setAttribute('role', 'menu');
	var cxFrames = null;
	// A menu opened while the keyboard is in the terminal (an iframe): this page gets no keydown, so Escape went to the session (it interrupts
	// a working Claude) and the menu stayed open. Opening takes the focus to the caret; closing hands it back to the terminal.
	var mnuBack = null;
	function mnuTake(btn) { var ae = document.activeElement; mnuBack = ae && ae.tagName === 'IFRAME' ? ae : null; if (mnuBack) btn.focus(); }
	function mnuGive(split) { var b = mnuBack; mnuBack = null; if (b && b.isConnected && split.contains(document.activeElement)) { try { b.focus(); } catch (e) {} return true; } return false; }
	function cxClose() { if (cxMenu.hidden) return; cxMenu.hidden = true; cxMore.setAttribute('aria-expanded', 'false'); document.removeEventListener('mousedown', cxOut, true); document.removeEventListener('keydown', cxKey, true); if (cxFrames) { cxFrames(); cxFrames = null; } mnuGive(cxSplit); }
	function cxOut(e) { if (!cxSplit.contains(e.target)) cxClose(); }
	function cxKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); var o = document.activeElement; cxClose(); if (document.activeElement === o) cxMore.focus(); } }
	function cxItem(label, hint, fn, into) {
		var it = el('button', 'bp-cx-item'); it.type = 'button'; it.setAttribute('role', 'menuitem');
		it.appendChild(el('span', 'bp-cx-item-t', label)); it.appendChild(el('span', 'bp-cx-item-h', hint));
		it.addEventListener('click', function () { cxClose(); fn(); });
		(into || cxMenu).appendChild(it);
		return it;
	}
	// The pane seat's clone against its remote (GET projects/seat-status), asked at every open of the menu on a two-seat project.
	var cxTok = 0;
	function cxN(k, one, many) { return k + ' ' + (k === 1 ? one : many || one + 's'); }
	function cxParts(r, unsyncedOnly) { // what the clone holds, in words; unsyncedOnly = only what the other seat does not have yet (the Merge needed label)
		var a = [];
		if (r.dirty) a.push(cxN(r.dirty, 'changed file') + ' not committed');
		if (r.ahead) a.push(cxN(r.ahead, 'commit') + ' not pushed');
		if (r.unmerged) a.push(cxN(r.unmerged, 'commit') + ' on ' + r.branch + ' not merged into ' + r.main);
		if (!unsyncedOnly && r.behind) a.push(cxN(r.behind, 'new commit') + ' to pull');
		if (!unsyncedOnly && r.behind_main) a.push(r.main + ' has ' + cxN(r.behind_main, 'new commit'));
		return a;
	}
	// Built at every open: a project with a second seat names the seat these actions work on (the pane's seat selector), in bold at the top.
	function cxBuild() {
		cxMenu.textContent = '';
		var two = !!proj.seat2, n = two ? paneSeat(proj) : 1;
		if (two) { // one row per seat with its session's context, the pane's seat in bold, the other one faded
			var hd = el('div', 'bp-cx-seat');
			[1, 2].forEach(function (k) {
				var ss = clawForProject(proj, k)[0], hit = ss && bpCtxLast.filter(function (x) { return x.key === ss.name; })[0], c = hit ? (hit.ctx | 0) : 0;
				var lim = (hit && hit.ctx_max > 0 ? hit.ctx_max : 0) || CTX_WINDOW, pc = c / lim * 100;
				var row = el('div', 'bp-cx-seat-row' + (k === n ? ' on' : '')); if (k === n) row.setAttribute('aria-current', 'true');
				row.appendChild(el('span', null, 'Seat ' + k));
				row.appendChild(el('span', 'bp-cx-seat-v', !ss ? 'no session' : c > 0 ? (pc < 1 ? '<1%' : Math.round(Math.min(100, pc)) + '%') + ' context' : 'not measured yet'));
				hd.appendChild(row);
			});
			hd.appendChild(el('span', 'bp-cx-item-h', 'These work on seat ' + n + ' only.'));
			var repoLine = el('span', 'bp-cx-item-h bp-cx-repo', 'Checking the files…'); hd.appendChild(repoLine);
			cxMenu.appendChild(hd);
		}
		var tok = ++cxTok;
		if (two) api('GET', BP + 'projects/seat-status?project=' + encodeURIComponent(proj.path) + '&seat=' + n + '&fetch=1', undefined, false, 25000).then(function (r) {
			if (tok !== cxTok) return;
			var parts = cxParts(r);
			repoLine.textContent = !r.exists ? 'This seat has no copy of the files yet.'
				: (r.branch ? 'Branch ' + r.branch + ': ' : '') + (parts.length ? parts.join(', ') : 'nothing to commit, push, pull or merge') + '.' + (r.fetched ? '' : ' (The remote did not answer: counts are from the last fetch.)');
			repoLine.classList.toggle('warn', parts.length > 0);
		}, function () { if (tok === cxTok) repoLine.textContent = 'The files could not be checked.'; });
		// The default comes first and is marked (owner 2026-12-10): the same action as the Compact button, shown so the other one reads as its variant.
		var def = cxItem('Compact and pick up', 'Checkpoint, then a fresh context that picks the work up again. What the Compact button does.', function () { runProjectSync(syncClearBtn, proj, true); });
		def.firstChild.appendChild(el('span', 'bp-cx-item-def', 'default'));
		cxItem('Compact and clear', 'Checkpoint, then a fresh context. The session waits for you.', function () { runProjectSync(syncClearBtn, proj, false); });
	}
	cxMore.addEventListener('mousedown', function (e) { e.preventDefault(); });
	cxMore.addEventListener('click', function () {
		if (!cxMenu.hidden) { cxClose(); return; }
		cxBuild(); cxMenu.hidden = false; mnuTake(cxMore); cxMore.setAttribute('aria-expanded', 'true');
		document.addEventListener('mousedown', cxOut, true); document.addEventListener('keydown', cxKey, true);
		cxFrames = outsideFrames(cxClose);
	});
	var cxSplit = el('span', 'bp-cx-split'); cxSplit.appendChild(syncClearBtn); cxSplit.appendChild(cxMore); cxSplit.appendChild(cxMenu);
	var ctxGroup = el('span', 'bp-cx'); ctxGroup.appendChild(ctxMeter); ctxGroup.appendChild(cxSplit);
	// SEAT 2 (owner 2026-12-08): its clone keeps its work as local commits and nothing is pushed, pulled or merged by itself, so it has no
	// Context meter and no Compact. In their place: nothing while the clone has no work of its own, a "Merge needed" label while it has
	// uncommitted changes or commits its remote lacks. The member resolves that themselves.
	var mergeLbl = el('span', 'bp-cx-merge', 'Merge needed'); mergeLbl.setAttribute('role', 'status'); ctxGroup.appendChild(mergeLbl);
	// Stop (owner 2026-12-10): a split button beside Compact, on both seats. The button compacts and stops AT ONCE, no question. Its menu
	// (the same kind as Compact's) holds the two ways to stop and, only where the browser allows a tab to close itself, "Close this tab".
	// Seat 2 and OpenCode have no compact: there the menu has the immediate stop only and the button asks once.
	var s2Stop = el('button', 'bp-cx-stop'); s2Stop.type = 'button'; s2Stop.title = 'Compact, then stop the session'; s2Stop.setAttribute('aria-label', 'Stop the session');
	s2Stop.innerHTML = '<svg class="bp-stopsign" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M8.3 2.5h7.4l5.8 5.8v7.4l-5.8 5.8H8.3l-5.8-5.8V8.3z"/></svg>'; // a plain red octagon, no white bar (owner 2026-12-10: the bar made it look like the plunger); the label only where it fits
	s2Stop.appendChild(el('span', 'bp-cx-stop-t', 'Stop'));
	var stClose = true; // "Close this tab": checked from the start where it is shown (owner 2026-12-10); it only ever applies where tabClosable(), and is not remembered across loads
	function stTitle() { s2Stop.title = 'Compact, then stop the session' + (stClose && tabClosable() ? ' and close this tab' : '') + ' (more in the menu beside it)'; }
	stTitle();
	function stopRun(now) {
		var two = ctxGroup.hasAttribute('data-seat2'), shownT = document.getElementById('bp-term'), fn = (shownT && shownT._bpStop) || bpStopSession;
		if (!fn) { toast('No session is running' + (two ? ' on seat 2' : '') + '.', true); return; }
		fn({ now: now, noCompact: two, closeTab: stClose && tabClosable() });
	}
	s2Stop.addEventListener('click', function () { stClose2(); stopRun(false); });
	var stMore = el('button', 'bp-cx-more'); stMore.type = 'button'; stMore.appendChild(el('span', 'bp-cx-caret')); stMore.title = 'Stop choices';
	stMore.setAttribute('aria-label', 'More stop actions'); stMore.setAttribute('aria-haspopup', 'menu'); stMore.setAttribute('aria-expanded', 'false');
	var stMenu = el('div', 'bp-cx-menu'); stMenu.hidden = true; stMenu.setAttribute('role', 'menu');
	var stFrames = null;
	function stClose2() { if (stMenu.hidden) return; stMenu.hidden = true; stMore.setAttribute('aria-expanded', 'false'); document.removeEventListener('mousedown', stOut, true); document.removeEventListener('keydown', stKey, true); if (stFrames) { stFrames(); stFrames = null; } mnuGive(stSplit); }
	function stOut(e) { if (!stSplit.contains(e.target)) stClose2(); }
	function stKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); var o = document.activeElement; stClose2(); if (document.activeElement === o) stMore.focus(); } }
	function stBuild() {
		stMenu.textContent = '';
		var two = ctxGroup.hasAttribute('data-seat2'), shownT = document.getElementById('bp-term'), fn = (shownT && shownT._bpStop) || bpStopSession;
		if (!fn || (fn.compact && !two)) {
			var def = cxItem('Compact and stop', 'Checkpoint, then the session ends.', function () { stClose2(); stopRun(false); }, stMenu);
			def.firstChild.appendChild(el('span', 'bp-cx-item-def', 'default'));
		}
		cxItem('Stop immediately', 'The session ends now. Session data is not compacted.', function () { stClose2(); stopRun(true); }, stMenu);
		// "Close this tab" is ALWAYS in the menu (owner 2026-12-23: it was hidden where the browser refuses, and so never seen). Where the
		// browser lets a page close its tab: the checkbox, checked. Where it does not: the same row says so plainly, with no box to tick.
		if (tabClosable()) {
			var lab = el('label', 'bp-cx-check'), cb = el('input'); cb.type = 'checkbox'; cb.checked = stClose;
			cb.addEventListener('change', function () { stClose = cb.checked; stTitle(); });
			lab.appendChild(cb); lab.appendChild(el('span', null, 'Close this tab when the session has stopped')); stMenu.appendChild(lab);
		} else {
			var no = el('div', 'bp-cx-check bp-cx-noclose'); no.setAttribute('role', 'note');
			no.appendChild(el('span', 'bp-cx-noclose-t', 'Close this tab: not possible here'));
			no.appendChild(el('span', 'bp-cx-noclose-h', (/Firefox\//.test(navigator.userAgent) ? 'Firefox does not let a page close a tab that you opened.' : 'The browser lets a page close its tab only when the tab was opened straight on this app (a bookmark, a new tab, the installed app). This tab came here from another page.') + ' Close it yourself after the stop.'));
			stMenu.appendChild(no);
		}
	}
	stMore.addEventListener('mousedown', function (e) { e.preventDefault(); });
	stMore.addEventListener('click', function () {
		if (!stMenu.hidden) { stClose2(); return; }
		cxClose(); stBuild(); stMenu.hidden = false; mnuTake(stMore); stMore.setAttribute('aria-expanded', 'true');
		document.addEventListener('mousedown', stOut, true); document.addEventListener('keydown', stKey, true);
		stFrames = outsideFrames(stClose2);
	});
	var stSplit = el('span', 'bp-cx-split bp-cx-stopsplit'); stSplit.appendChild(s2Stop); stSplit.appendChild(stMore); stSplit.appendChild(stMenu);
	ctxGroup.appendChild(stSplit);
	var s2Busy = false, s2At = 0;
	function seat2Check() {
		if (s2Busy || Date.now() - s2At < 15000) return;
		s2Busy = true;
		api('GET', BP + 'projects/seat-status?project=' + encodeURIComponent(proj.path) + '&seat=2', undefined, false, 20000).then(function (r) {
			s2Busy = false; s2At = Date.now();
			var w = r && r.exists ? cxParts(r, true) : [];
			if (ctxGroup.getAttribute('data-seat2') !== null) ctxGroup.setAttribute('data-seat2', w.length ? 'merge' : '');
			mergeLbl.title = w.length ? 'Seat 2 has work that seat 1 does not: ' + w.join(', ') + '. Nothing is pushed or merged by itself: merge it when you choose.' : '';
		}, function () { s2Busy = false; s2At = Date.now(); });
	}
	var paintCtx = set_bpCtxPaint(function (sessions) {
		if (!ctxGroup.isConnected) { if (bpCtxPaint === paintCtx) set_bpCtxPaint(null); return; }
		// No session yet = nothing to measure, compact or stop (owner 2026-12-11): the whole group stays off the bar until one runs.
		var off = !currentClawSession;
		if (off !== ctxGroup.hasAttribute('data-off')) { if (off) ctxGroup.setAttribute('data-off', ''); else ctxGroup.removeAttribute('data-off'); placeCx(); }
		if (off) return;
		if (proj.seat2 && paneSeat(proj) === 2) { if (ctxGroup.getAttribute('data-seat2') === null) { ctxGroup.setAttribute('data-seat2', ''); s2At = 0; placeCx(); } seat2Check(); return; }
		if (ctxGroup.hasAttribute('data-seat2')) { ctxGroup.removeAttribute('data-seat2'); placeCx(); } // its width changed: fit again
		var cs = currentClawSession, hit = cs && (sessions || []).filter(function (x) { return x.key === cs.name; })[0], n = hit ? (hit.ctx | 0) : 0;
		var lim = (hit && hit.ctx_max > 0 ? hit.ctx_max : 0) || CTX_WINDOW; // the session's own auto-compact size (claw-attention reads it from the session's environment); CTX_WINDOW until it has reported one
		ctxMax.textContent = ctxTokens(lim); ctxMeter.setAttribute('aria-valuemax', String(lim));
		var pct = Math.min(100, n / lim * 100), lvl = pct >= 75 ? 'hot' : pct >= 40 ? 'warm' : '', shown = n > 0 ? (pct < 1 ? '<1%' : Math.round(pct) + '%') : '';
		ctxFill.style.width = (n > 0 ? Math.max(3, pct) : 0) + '%';
		ctxGroup.setAttribute('data-lvl', lvl);
		ctxVal.textContent = shown;
		ctxMeter.setAttribute('aria-valuenow', String(n)); ctxMeter.setAttribute('aria-label', n > 0 ? 'Context ' + shown + ' full' : 'Context not measured yet');
		ctxMeter.title = n > 0 ? 'Context: ' + ctxTokens(n) + ' of ' + ctxTokens(lim) + ' tokens (' + shown + ') after the last reply. Every reply re-reads all of it'
			+ (lvl === 'hot' ? '; near the size where Claude compacts it by itself.' : lvl === 'warm' ? '; replies get slower and use more of your plan as it grows.' : '.')
			: 'Context: not measured yet (it shows after a reply finishes).';
	});
	['bp-top-cx', 'bp-left-cx'].forEach(function (id) { var t = document.getElementById(id); if (t) t.innerHTML = ''; });
	var topCx = document.getElementById('bp-top-cx');
	if (topCx) { topCx.appendChild(ctxGroup); placeCx(); } else right.appendChild(ctxGroup); // placeCx: the top bar if it fits there, else the ☰ panel
	bpCtxPaint(bpCtxLast); // AFTER it is on the page: the painter retires itself once its meter is gone (painting first left the bar empty for good)
	head.appendChild(right);
	bpOverflow(head);
	var topProj = document.getElementById('bp-top-proj'); // the head row lives in the top bar: one toolbar row for a project
	if (topProj) { topProj.innerHTML = ''; head.classList.add('bp-head-top'); topProj.appendChild(head); fitTopName(); } else box.insertBefore(head, box.firstChild);

	function useHost(h) {
		hostSel.value = h;
		if (h && hostSel.value !== h) { var o = el('option', null, h); o.value = h; hostSel.appendChild(o); hostSel.value = h; } // a session's host missing from the configured list: show it anyway, never a silently-wrong dropdown
		renderProjectClaw(sessPane, proj, h);
	}
	// The host is pinned PER-TAB (sessionStorage), like pinnedView: the shared
	// active-host is one value per project across ALL tabs/devices, so with two
	// tabs on different hosts (A + B), a tap-to-reload of the A tab
	// would adopt whichever host was switched-to last ANYWHERE — B. The
	// tab-scoped pin wins on reload; the server copy is the fallback for a
	// fresh tab and stays cross-device.
	var HOST_KEY = 'bp_host:' + proj.path;
	// A user-driven host switch loads that host's ToDo.txt and embeds its session
	// if one runs there — otherwise it shows the placeholder (model pick + ▶ start)
	// and NOTHING launches until ▶ is pressed (owner 2026-09-18: the old auto-start
	// jumped a host straight into a Claude session before an open model could be picked;
	// host + model are chosen first, the start button is the only launcher).
	// Each host keeps its own session; cross-host changes are merged by the user
	// with the ⟳ sync button.
	hostSel.addEventListener('change', function () {
		var h = hostSel.value;
		hostSel.setAttribute('data-cur', h);
		pinProjectHost(proj.path, h);
		useHost(h);
	});

	// Adopt a resolved host: embed OPTIMISTICALLY from the cached session list
	// (instant), then refresh the cross-host sweep in the BACKGROUND (a down host
	// costs a ~4s timeout) and re-render only if discovery actually changed —
	// embedTerminal is idempotent, so an unchanged session keeps its live WS.
	function adoptHost(host) {
		useHost(host); // instant: renders ToDo + embeds from the cached session list
		loadClaw().then(function () { // background: pick up sessions started/killed since the cache
			if (state.view.type !== 'project' || String(state.view.id) !== String(id) || hostSel.value !== host) return;
			var hereNow = clawForProject(proj).filter(function (s) { return s.host === host; });
			var shown = document.getElementById('bp-term');
			var shownKey = shown && shown.getAttribute('data-claw');
			// Re-render only if what SHOULD be shown changed: a session now exists but
			// isn't embedded, or the embedded session is gone. Otherwise leave it be.
			if (hereNow.length) {
				if (shownKey !== (hereNow[0].host + ' ' + hereNow[0].name)) renderProjectClaw(sessPane, proj, host);
			} else if (shown) {
				renderProjectClaw(sessPane, proj, host);
			}
		}).catch(function () {});
	}
	// Resolve the project's host, most-specific first: THIS TAB's pin →
	// stored shared active host (fast WP read) → host of an existing session
	// for this project → first configured host.
	var pinnedHost = '';
	try { pinnedHost = sessionStorage.getItem(HOST_KEY) || ''; } catch (e) {}
	if ((BOOT.claw_hosts || []).indexOf(pinnedHost) === -1) pinnedHost = ''; // host list can change
	if (pinnedHost) {
		adoptHost(pinnedHost);
	} else {
		api('GET', BP + 'projects/active-host?project=' + encodeURIComponent(proj.path)).then(function (r) {
			if (state.view.type !== 'project' || String(state.view.id) !== String(id)) return;
			var host = (r && r.host) || '';
			// The shared host is a fallback, not gospel: when it has NO live session for
			// this project but another host does, open where the work is (2026-10-07 —
			// a reload landed on a dead host while another host was running the session).
			var m = clawForProject(proj);
			if (m.length && !m.some(function (x) { return x.host === host; })) host = m[0].host;
			if (!host) host = (BOOT.claw_hosts || [])[0] || '';
			adoptHost(host);
		}).catch(function () { useHost((BOOT.claw_hosts || [])[0] || ''); });
	}

	// fill the issues dropdown
	api('GET', BP + 'github/repo/' + id + '/issues').then(function (issues) {
		if (state.view.type !== 'project' || String(state.view.id) !== String(id)) return;
		issBtn.textContent = '🐞 ' + issues.length; // shown even at 0 — the modal also has the board link
		issBtn.title = issues.length + ' open issue' + (issues.length === 1 ? '' : 's');
		issBtn.addEventListener('click', function () { showIssuesModal(issues, proj); });
		issBtn.style.display = '';
	}).catch(function () { /* token unset / unreachable → keep the button hidden */ });
}

// The project header's active-host <select>, read from the DOM so async session
// starts can tell whether the user has since switched hosts.
export function hostSelValue() { var s = document.getElementById('bp-claw-host'); return s ? s.value : ''; }
// Bottom pane: the Claude session for this project, scoped to the active host.
// Embeds the matching session if one runs there, else offers to start one on
// that host; any sessions on other hosts are listed so you can jump.
// Each host runs its OWN tmux session for the project (the session name is keyed
// on the project path, but `tmux -L claw` is per host, so they're independent).
// Switching hosts in the dropdown loads that host's ToDo.txt + session; with no
// session there it shows this placeholder and waits on "▶ start" — the model
// pick (Claude aliases + the open models served on THIS host) lives here, so the
// host and the model are both chosen before anything launches. Cross-host work
// is reconciled by the user via the ⟳ sync button — sessions don't coordinate
// on their own.
export function renderProjectClaw(pane, proj, host) {
	var seat = paneSeat(proj), where = seatLabel({ host: host, seat: seat }); // 1, or the second seat the pane's seat selector shows; `where` = its member-facing name
	var all = clawForProject(proj, seat);
	var here = all.filter(function (s) { return s.host === host; });
	// Embed FIRST without wiping the pane — embedTerminal is idempotent, so when the
	// same session is already live it keeps the iframe (and its WS). Only clear the
	// pane in the no-session branch (to show the "▶ start" UI).
	if (here.length) { var last = lastPaneSession(host, proj.path); embedTerminal(pane, here.filter(function (x) { return x.name === last; })[0] || here[0]); return; }
	pane.innerHTML = '';
	clearTermActions(); // no live session → empty the page-toolbar action slots
	var modelPick = null; // the start-model selector (built below when a host is set)
	function doStart(btn) {
		if (btn) { btn.disabled = true; btn.textContent = 'starting…'; }
		var model = (modelPick && modelPick.value) || startModelFor(proj);
		rememberStartModel(proj, model);
		var ar = autoResume && autoResume.path === proj.path ? autoResume : null; set_autoResume(null); // once: the first start of a task that had a chat
		var rs = ar && !ar.direct ? ar.id : '';
		var back = ar && ar.direct ? ar.id : ''; // a conversation a move closed with its session: not a task chat, so the server is not asked about it (claw-attach checks the id and the file)
		api('POST', BP + 'claw/start', Object.assign({ project: proj.path, host: host }, seat === 2 ? { seat: 2 } : {}, rs ? { resume: rs } : {})).then(function (s) { return waitSandbox(s, btn); }).then(function (s) {
			if (s && s.resume_missing) toast('The chat’s conversation was not found in your workspace: a new session starts.');
			return loadClaw().then(function () {
				// guard against a host-switch / navigation that raced this start — but NEVER
				// strand the button on "starting…" with no word: say what happened.
				if (state.view.type !== 'project' || hostSelValue() !== host) {
					console.warn('claw start: view/host changed mid-start', { view: state.view.type, host: host, now: hostSelValue(), session: s && s.name });
					if (btn) { btn.disabled = false; btn.textContent = '▶ start on ' + where; }
					toast('Prepared ' + (s && s.name || 'the session') + ' on ' + where + ' — open the project on ' + where + ' to attach it', true);
					return;
				}
				// model rides into clawUrl → claw-attach bakes `--model` on create,
				// so the session is born on the chosen model (no respawn-to-switch).
				embedTerminal(pane, { host: s.host, name: isOpenModel(model) ? ocName(s.name) : s.name, cwd: s.cwd, project: s.project, seat: s.seat, model: model, start: true, resume: s.resume || back });
			});
		}).catch(function (e) {
			console.warn('claw start failed', host, proj.path, e);
			if (btn) { btn.disabled = false; btn.textContent = '▶ start on ' + where; }
			var msg = (e && e.message) || '';
			toast(msg, true);
		});
	}
	var pick = el('div', 'claw-pick'); pick.id = 'bp-claw-pick';
	pick.setAttribute('data-host', host || '');
	var lead = el('div', 'claw-lead', !host ? 'Pick a host above.' : 'No session on ' + where + ' for this project — pick a model and press ▶ start.');
	lead.setAttribute('data-host', host || ''); pick.appendChild(lead);
	if (!host && bpTermSeat && bpTermSeat.getAttribute('data-proj') === proj.path) pick.appendChild(bpTermSeat);
	if (host) {
		var go;
		go = el('button', 'claw-chip claw-go', '▶ start on ' + where);
		go.addEventListener('click', function () { doStart(go); });
		if (askFor({ project: proj.path }) && !pendingAsk.started) { pendingAsk.started = true; setTimeout(function () { doStart(go); }, 50); } // deep-linked ask: auto-start
		else if (autoStart && (autoStart === proj.path || autoStart === proj.full_path)) { set_autoStart(''); setTimeout(function () { doStart(go); }, 50); } // a project made a moment ago: no ▶ to press
		pick.appendChild(go);
		// Model to launch on — remembered per project, defaults to the fleet default.
		modelPick = el('select', 'claw-host claw-model-pick');
		fillModelOptions(modelPick, host); // claude models + the open models served ON this host
		modelPick.value = startModelFor(proj);
		if (!modelPick.value) modelPick.value = BP_MODELS[0][0]; // remembered model not offered on this host
		decorateModelOptions(modelPick); // grey out + label any already-maxed tiers
		modelPick.title = 'Start the session on this model';
		modelPick.addEventListener('change', function () { rememberStartModel(proj, modelPick.value); });
		if (bpTermSeat && bpTermSeat.getAttribute('data-proj') === proj.path) pick.appendChild(bpTermSeat); // seat selector, left of the model
		pick.appendChild(modelPick);
		var note = el('span', 'claw-start-note', '');
		function syncNote() {
			note.textContent = isOpenModel(modelPick.value) ? 'Runs under OpenCode on ' + where + ' (open-source model, no Anthropic account involved)' : 'Type /resume to find context from any previous session';
		}
		syncNote(); modelPick.addEventListener('change', syncNote);
		pick.appendChild(note);
	}
	var others = all.filter(function (s) { return s.host !== host; });
	if (others.length) {
		pick.appendChild(el('div', 'claw-lead', 'Sessions on other hosts:'));
		others.forEach(function (s) {
			var stk = isStuck(s.host, s.name); var c = el('button', 'claw-chip' + (stk ? ' claw-stuck' : ''), (stk ? '⚠ ' : '') + '💻 ' + seatLabel(s) + ' : ' + s.name);
			c.addEventListener('click', function () { embedTerminal(pane, s); });
			pick.appendChild(c);
		});
	}
	pane.appendChild(pick);
	// one short line of the member's managed tools (docs/design/tooling.md T4); claw/sandbox is 403 for non-admins outside member mode, then no line
	api('GET', BP + 'claw/sandbox').then(function (st) {
		if (st && st.tools && pick.parentNode) pick.appendChild(el('div', 'claw-lead claw-tools-line', 'tools: ' + (st.tools.join(', ') || 'none')));
	}).catch(function () {});
}
// Modal listing a project's open issues as links that open in a new tab.
function showIssuesModal(issues, proj) {
	var ov = el('div', 'bp-modal-ov');
	var modal = el('div', 'bp-modal');
	var head = el('div', 'bp-modal-head');
	head.appendChild(el('span', 'bp-modal-title', 'Open issues (' + issues.length + ')'));
	var x = el('button', 'bp-modal-x', '✕'); head.appendChild(x);
	modal.appendChild(head);
	var list = el('div', 'bp-modal-list');
	if (!issues.length) { list.appendChild(el('div', 'bp-modal-empty', 'No open issues.')); }
	issues.forEach(function (i) {
		var a = el('a', 'bp-issue-link'); a.href = i.web_url; a.target = '_blank'; a.rel = 'noopener';
		a.appendChild(el('span', 'bp-issue-iid', '#' + i.iid));
		a.appendChild(el('span', 'bp-issue-title', i.title));
		if (i.labels && i.labels.length) { a.appendChild(el('span', 'bp-issue-labels', i.labels.join(', '))); }
		list.appendChild(a);
	});
	modal.appendChild(list);
	if (proj && proj.board_url) { var bd = el('a', 'bp-extlink', 'open board ↗'); bd.href = proj.board_url; bd.target = '_blank'; modal.appendChild(bd); }
	ov.appendChild(modal); document.body.appendChild(ov);
	function close() { ov.remove(); document.removeEventListener('keydown', onEsc, true); }
	function onEsc(e) { if (e.key === 'Escape') { e.preventDefault(); close(); } }
	x.addEventListener('click', close);
	ov.addEventListener('mousedown', function (e) { if (e.target === ov) close(); });
	document.addEventListener('keydown', onEsc, true);
}
// The ⟳ header checkpoint: hand the WHOLE save+sync to the running session by injecting
// the `/checkpoint` slash command (⟳+ injects `/checkpoint clear`). The `checkpoint`
// skill is now the SINGLE SOURCE for the instruction (the skill file
// skills/checkpoint/SKILL.md, installed to ~/.claude/skills on every
// host) — edit the skill and both buttons follow, no duplicated prompt in this file.
// Because `/checkpoint` is a no-op where the skill is absent, we DON'T proceed silently:
// the claw/stuck sweep reports which hosts lack it (state.clawNoSkill) and we fire a loud
// warn toast for the session's host. The skill is deployed to every claw host; the warn
// is the belt-and-suspenders for a host that somehow lacks it.
// Two-writer note: the upper ToDo.txt pane holds an in-memory copy, but the checkpoint
// writes a `> resume —` line to the FILE. So we (1) SAVE the pane to disk before injecting
// (persist unsaved edits + give the AI current content — the save also commits+pushes,
// see todo_write), then (2) tighten the pane's standing poll (bpTodoHot) so it adopts the
// AI's resume-line / pickup writes as they land — never clobbering unsaved edits (see
// reloadFromFile). Even a pane that stays stale can't clobber the resume line anymore: its
// next save carries the old base rev and the bridge 3-way-merges instead of overwriting.
// (Ctrl/Cmd)+Shift+S → press ⟳+ (checkpoint + sync + /clear + /pickup), from ANYWHERE
// on the page — bound capture-phase on the parent doc AND inside the terminal iframe
// (the parent can't see iframe keys). Clicking the real button keeps ⟳+ single-source:
// the shortcut inherits runProjectSync's whole flow (pane save, skill warn, queueing,
// resume-line poll) and its disabled/spin state for free.
export function bpRecyclePlus() {
	var b = document.getElementById('bp-sync-clear') || document.getElementById('bp-chat-recycle'); // project ⟳+, else the todo chat's ⟳ (compact)
	if (!b) { toast('⟳ shortcut: open a project or a task first', true); return; }
	b.click(); // runProjectSync toasts "start the session first" if there's no terminal
}
// Both buttons checkpoint (the thorough `/checkpoint clear` variant — the session IS
// cleared right after) and then queue `/clear`. pickupAfter is the only difference:
// ⟳+ also queues `/pickup` so the session resumes on the next step; ⟳ leaves the
// `> resume —` item un-taken — the multi-session model, where secondary sessions PARK
// their state and only the primary session's pickup drains the resume items
// (resume.py --take is multi-item, so it collects every parked one).
function runProjectSync(btn, proj, pickupAfter) {
	if (btn.disabled) return;
	if (proj && proj.seat2 && paneSeat(proj) === 2) { toast('Seat 2 has no Compact: its work stays in its own copy until you merge it.', true); return; } // the hotkey reaches a hidden button
	var ifr = document.querySelector('#bp-term .term-frame');
	if (!ifr) { toast('Start the session first — checkpoint runs inside it.', true); return; }
	var cmd = '/checkpoint clear';
	var sess = currentClawSession;
	if (sess && hostLacksCheckpoint(sess.host)) {
		toast('⚠ ' + seatLabel(sess) + ' is missing the checkpoint/pickup skills — `/checkpoint` or `/pickup` may do nothing. Deploy them, or type the checkpoint steps manually.', true);
	}
	btn.disabled = true; btn.classList.add('spin');
	toast((pickupAfter ? 'checkpoint + clear + pickup → ' : 'checkpoint + clear (parked) → ') + (proj && (proj.name || proj.path) || 'session') + '…');
	var save = bpTodoSave, hot = bpTodoHot;
	// Save the pane first (persist unsaved edits + hand the AI current content), THEN
	// inject the command. Adoption of the checkpoint's writes is NOT our problem anymore:
	// the pane's standing poll (see renderProjectTodo) adopts every on-disk state as it
	// lands, however many writes a ⟳/⟳+ turn makes and however long it takes — we just
	// tighten its cadence below. `hot` is captured at press time, so it nudges THIS
	// project's pane even if the global has since been re-pointed.
	Promise.resolve(save ? save() : null)
		.then(function () {
			sendTermKey(ifr, 'u', 'KeyU', 85, true); // clear the session's current input line
			setTimeout(function () {
				injectTermText(ifr, cmd);
				setTimeout(function () {
					sendTermKey(ifr, 'Enter', 'Enter', 13, false); ckClicked(sess);
					// Queue `/clear` (and, for ⟳+, `/pickup`) ~1.5s apart: the checkpoint is
					// submitted and Claude is working, so they land in the input queue and run
					// IN ORDER when the turn completes — /clear wipes the session, then /pickup
					// (checkpoint's companion skill) takes the `> resume —` item from ToDo.txt
					// and starts on it. Queue semantics (verified 2026-07-11 in a scratch tmux
					// session): SLASH COMMANDS queue as commands and survive /clear, running in
					// the FRESH session; plain text queued mid-turn is instead DELIVERED INTO
					// the running turn as a user message — so the resume handoff must be a
					// slash command, never prompt text.
					setTimeout(function () {
						sendTermKey(ifr, 'u', 'KeyU', 85, true); // ensure a clean input line
						injectTermText(ifr, '/clear');
						setTimeout(function () { sendTermKey(ifr, 'Enter', 'Enter', 13, false); }, 80);
						if (pickupAfter) {
							setTimeout(function () {
								injectTermText(ifr, '/pickup');
								setTimeout(function () { sendTermKey(ifr, 'Enter', 'Enter', 13, false); }, 80);
							}, 1500);
						}
					}, 1500);
					btn.disabled = false; btn.classList.remove('spin'); // handed off — Claude runs it now
					if (hot) hot(); // tighten the pane's poll so the resume writes land fast
				}, 80);
			}, 60);
		});
}
