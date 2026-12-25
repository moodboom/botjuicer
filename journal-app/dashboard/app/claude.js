import { BOOT, BP, api, el, extAll } from './core.js';
import { waitSandbox } from './data.js';
import { showWizard } from './account.js';
import { injectTermText, sendTermKey, termAllText } from './terminal.js';
import { clawUrl } from './term-attach.js';
// ---- Connect Claude (BOOT.memberChat only) -------------------------------
// The todo chat and every terminal run in the member's own sandbox on THEIR Claude login. Signing in to the app should mean being
// signed in to Claude too, so the first-run wizard carries a Claude step, and every page load re-checks: not connected -> the wizard
// comes back on that one step (needClaude). Chat auth errors route there too. The login itself is Anthropic's own sign-in command in a
// small embedded terminal (the 'claude-login' entry of claw-attach: `claude auth login` and nothing else, never a session; a workspace
// on older scripts shows a Claude prompt there, and the panel types /login; same claw/start + ttyd iframe as the project pane). The sign-in code travels browser -> this iframe's xterm ONLY (injectTermText/sendTermKey, same as the key bar); it is
// never sent to any bp/v1 endpoint. The only server call is GET claw/sandbox/claude (a file-presence boolean, plus the last one seen
// so a stopped sandbox still answers).
export var claudeLoggedIn = null; // best known: true / false / null (never seen)
// A member the Claude step is not asked of (the server's `claudeOptional` hook, docs/modules.md: `optional` in the status answer, sent
// while they have no sign-in) is never brought to this step: every gate of the page counts them as connected, with no plan and no usage.
export var claudeOptional = false, usageReload = null; // usageReload: the usage bars' refresh (set by initUsageWatch), run after a sign-in
// THE PLAN GATE (BOOT.claudePlans, e.g. ['max']; owner 2026-11-29): a login on another plan counts as NOT connected everywhere (the
// wizard stays on its Claude step, a chat send brings it back), and `claudePlanBad` (the plan's name) is why; claudePlanHook paints it.
var claudePlanBad = '', claudePlanHook = null;
export var PLAN_NEED = (BOOT.claudePlans || []).indexOf('max') !== -1 ? 'A Claude Max subscription (5x or 20x) is required for now. ' : '';
export function pollClaude() {
	return api('GET', BP + 'claw/sandbox/claude').then(function (r) {
		claudeOptional = !!(r && r.optional);
		var live = claudeOptional ? true : (r && typeof r.logged_in === 'boolean' ? r.logged_in : null);
		claudePlanBad = r && r.plan_ok === false ? (r.plan || 'another') : '';
		if (claudePlanHook) claudePlanHook(claudePlanBad);
		if (claudePlanBad) { claudeLoggedIn = false; return false; }
		claudeLoggedIn = live !== null ? live : (r && typeof r.last_known === 'boolean' ? r.last_known : null);
		return live; // the live answer (the sign-in panel's "done" probe needs the sandbox's own yes)
	});
}
// Not connected: bring the wizard back on its Claude step; onConnected runs once the sandbox reports a login.
export function needClaude(onConnected) { if (BOOT.memberChat) showWizard({ claude: true, onConnected: onConnected }); }
// Mount the sign-in panel into host; returns its teardown (stops polling). onConnected runs once, after "Connected" shows.
export function mountClaudeConnect(host, onConnected) {
	// As little as it can be: ONE button (Sign in with Claude), then ONE field (the code, sent the moment it is pasted). The
	// terminal that does the work is off-screen: the panel answers Claude's first-run screens, types /login and reads the sign-in
	// link out of it. Only when that stalls (30 s without a link) does the terminal show, with a key row, so nobody is ever stuck.
	var panel = el('div', 'bp-connect');
	var state = el('div', 'bp-connect-state busy', 'Starting your workspace…'); state._warm = true; panel.appendChild(state);
	var openA = el('a', 'bp-ask-btn bp-ask-ok bp-connect-main', 'Sign in with Claude ↗'); openA.target = '_blank'; openA.rel = 'noopener'; openA.style.display = 'none';
	panel.appendChild(openA);
	var manual = el('form', 'bp-connect-manual'); manual.style.display = 'none';
	var min = el('input', 'bp-ask-input'); min.type = 'text'; min.placeholder = 'Paste the code here'; min.setAttribute('autocomplete', 'off'); min.spellcheck = false;
	manual.appendChild(min); panel.appendChild(manual);
	// A module's own way to complete this step (hooks.claudeConnect): it adds its controls here, under the code field.
	var extras = extAll('claudeConnect', { panel: panel, optional: claudeOptional, poll: pollClaude, finish: function () { finish(); }, closed: function () { return closed; } });
	var wrap = el('div', 'term-wrap bp-connect-term bp-connect-off'); panel.appendChild(wrap);
	var keyRow = el('div', 'bp-connect-keys'); keyRow.style.display = 'none';
	[['↑', 'ArrowUp', 'ArrowUp', 38], ['↓', 'ArrowDown', 'ArrowDown', 40], ['⏎ enter', 'Enter', 'Enter', 13], ['esc', 'Escape', 'Escape', 27]].forEach(function (k) {
		var b = el('button', 'term-key', k[0]); b.type = 'button';
		b.addEventListener('pointerdown', function (e) { e.preventDefault(); if (ifr) sendTermKey(ifr, k[1], k[2], k[3], false); });
		keyRow.appendChild(b);
	});
	panel.appendChild(keyRow);
	host.appendChild(panel);
	var ifr = null, closed = false, timer = 0, done = false, scanT = 0, typed = false, opened = false, url = '', t0 = 0, sentAt = 0;
	function teardown() { closed = true; clearTimeout(timer); clearInterval(scanT); }
	// Type into the terminal exactly like the key bar's typer: a synthetic paste, then Enter.
	function typeLine(v) {
		if (!ifr || !injectTermText(ifr, v)) return false;
		setTimeout(function () { sendTermKey(ifr, 'Enter', 'Enter', 13, false); }, 60);
		return true;
	}
	// A popup window (not a tab) sized for the sign-in page; a real click, so no popup blocker. Blocked anyway -> a plain new tab.
	function openSignin(e) {
		if (e) e.preventDefault();
		var w = 520, h = 720, x = Math.max(0, (window.screenX || 0) + ((window.outerWidth || w) - w) / 2), y = Math.max(0, (window.screenY || 0) + 60);
		var pw = window.open(url, 'mam-claude-signin', 'popup=yes,width=' + w + ',height=' + h + ',left=' + Math.round(x) + ',top=' + Math.round(y));
		if (!pw) window.open(url, '_blank', 'noopener'); else { try { pw.focus(); } catch (e2) {} }
		opened = true; step();
	}
	function reveal() { wrap.classList.remove('bp-connect-off'); keyRow.style.display = ''; }
	function finish() {
		if (done) return;
		done = true; step(); state.textContent = 'Connected'; state.className = 'bp-connect-state ok';
		extras.forEach(function (x) { if (x.done) x.done(); });
		setTimeout(function () { if (usageReload) usageReload(); }, 1500); // the usage bars follow the new login
		setTimeout(function () { if (!closed && onConnected) { try { onConnected(); } catch (e) {} } }, 1000);
	}
	function step() {
		if (done) { openA.style.display = 'none'; manual.style.display = 'none'; return; }
		if (!url) {
			// The moving "busy" line from the first second (owner 2026-12-18: ten seconds of plain grey text read as a stalled page).
			state.textContent = t0 ? 'Getting Claude ready…' : 'Starting your workspace…'; state.className = 'bp-connect-state busy'; state._warm = true;
			if (t0 && Date.now() - t0 > 30000) reveal();
			return;
		}
		if (state._warm) { state._warm = false; state.className = 'bp-connect-state'; }
		// A code was sent: the button and the code field go away and a moving "Connecting" line takes their place at once (owner
		// 2026-12-16: the page sat unchanged for a minute while Claude finished, which read as "nothing happened").
		openA.style.display = sentAt ? 'none' : '';
		manual.style.display = opened && !sentAt ? 'flex' : 'none';
		if (sentAt && Date.now() - sentAt > 90000) { sentAt = 0; state.textContent = 'That code did not work. Sign in again.'; state.className = 'bp-connect-state bad'; reveal(); }
		else if (!sentAt && state.className === 'bp-connect-state') state.textContent = '';
	}
	function sendCode() {
		var v = min.value.trim();
		if (!v || !typeLine(v)) return;
		min.value = ''; sentAt = Date.now(); state.textContent = 'Connecting your Claude account…'; state.className = 'bp-connect-state busy'; step();
	}
	openA.addEventListener('click', openSignin);
	min.addEventListener('paste', function () { setTimeout(sendCode, 0); }); // pasted = sent: no button to press
	manual.addEventListener('submit', function (e) { e.preventDefault(); sendCode(); }); // typed by hand: Enter
	// Only Anthropic's own sign-in pages qualify (an OAuth authorize URL), newest wins: a re-run /login prints a fresh one.
	var SIGNIN = /^https:\/\/(?:claude\.ai|claude\.com|(?:[a-z0-9-]+\.)?anthropic\.com)\/[^\s]*oauth/i;
	// Claude's idle input prompt: a "❯" row (not a "❯ 1." menu cursor) right under a full-width ─ rule.
	function atPrompt(lines) {
		for (var i = lines.length - 1; i > 0 && i > lines.length - 40; i--) {
			if (/^\s*❯(?![\s ]*\d)/.test(lines[i]) && /^\s*[─━]{10,}\s*$/.test(lines[i - 1])) return true;
		}
		return false;
	}
	// A brand-new home gets Claude Code's first-run screens before any prompt (text style, login method, "Press Enter to
	// continue" notes, trust this folder). Each has the right answer preselected, so the panel presses Enter for the member:
	// only on the screen's last lines, at most twice per kind, 2 s apart. Anything else is left to the revealed terminal.
	var ADVANCE = [['style', /Choose the text style/i], ['method', /Select login method/i], ['trust', /Do you trust the files|trust this folder|project you created or one you trust/i], ['enter', /Press Enter to continue/i]];
	var advN = {}, advAt = 0;
	function autoAdvance(text) {
		if (Date.now() - advAt < 2000) return false;
		var tail = text.split('\n').filter(function (l) { return l.trim(); }).slice(-25).join('\n');
		for (var i = 0; i < ADVANCE.length; i++) {
			var k = ADVANCE[i][0];
			if (ADVANCE[i][1].test(tail) && (advN[k] || 0) < 2) {
				advN[k] = (advN[k] || 0) + 1; advAt = Date.now();
				// Claude Code 2.1.349 asks "is this a project you trust" with "No, exit" preselected (seen 2026-12-16: Enter alone made
				// Claude exit): when the cursor row is the No row, go down to "Yes, I trust this folder" first.
				if (k === 'trust' && /^\s*[^\sA-Za-z0-9]\s*No\b/m.test(tail)) {
					sendTermKey(ifr, 'ArrowDown', 'ArrowDown', 40, false);
					setTimeout(function () { if (!closed && ifr) sendTermKey(ifr, 'Enter', 'Enter', 13, false); }, 400);
				} else sendTermKey(ifr, 'Enter', 'Enter', 13, false);
				return true;
			}
		}
		return false;
	}
	function scan() {
		if (closed || done || !ifr) return;
		var text = termAllText(ifr);
		var urls = extractUrls(text).filter(function (u) { return SIGNIN.test(u); });
		var u = urls.length ? urls[urls.length - 1] : '';
		if (u && u !== url) { url = u; openA.href = u; opened = false; sentAt = 0; state.className = 'bp-connect-state'; }
		else if (!u && autoAdvance(text)) { /* answered a first-run screen */ }
		else if (!u && !typed && atPrompt(text.split('\n'))) { typed = typeLine('/login'); }
		step();
	}
	function poll() {
		if (closed) return;
		pollClaude().then(function (li) {
			if (closed) return;
			if (li === true && !claudeOptional) { finish(); return; } // a member the step is not asked of opened this panel to sign in: it waits for that sign-in
			timer = setTimeout(poll, 3000);
		}).catch(function () { if (!closed) timer = setTimeout(poll, 3000); });
	}
	api('POST', BP + 'claw/start', { project: 'claude-login', host: 'sandbox' }).then(function (st) { return waitSandbox(st, null); }).then(function (st) {
		if (closed) return;
		ifr = el('iframe', 'term-frame'); ifr.setAttribute('title', 'Claude sign-in terminal');
		ifr.src = clawUrl({ host: st.host, name: st.name, cwd: st.cwd, start: true });
		ifr.addEventListener('load', function () { t0 = Date.now(); step(); });
		wrap.appendChild(ifr); poll(); scanT = setInterval(scan, 1000);
	}).catch(function (e) { if (!closed) { state.textContent = (e && e.message) || 'Could not start your workspace.'; state.className = 'bp-connect-state bad'; } });
	return teardown;
}


// Reconstruct URLs from captured terminal text — claude wraps long URLs across
// lines (and inside a box), so join the https:// line with following pure-URL
// continuation lines.
function extractUrls(text) {
	var lines = text.split('\n'), out = [], i, j, URLCH = /^[A-Za-z0-9._~:/?#@!$&'()*+,;=%\[\]-]+$/;
	// capture-pane keeps WRITTEN trailing-space cells (the TUI pads styled lines
	// to full width) — they'd defeat the "URL ends the line" wrap check below.
	for (i = 0; i < lines.length; i++) lines[i] = lines[i].replace(/\s+$/, '');
	// Prose trim: URLs usually end a sentence or sit in (parens) — strip
	// trailing punctuation, and a trailing ')' only when unbalanced (keeps
	// wikipedia-style '(x)' URLs intact).
	function push(u) {
		u = u.replace(/[.,;:!?'"]+$/, '');
		if (u.slice(-1) === ')' && u.indexOf('(') === -1) u = u.slice(0, -1).replace(/[.,;:!?'"]+$/, '');
		if (u.length > 10 && out.indexOf(u) === -1) out.push(u);
	}
	// The widest line ≈ the pane width (claude always draws full-width ───
	// separators) — a genuinely wrapped URL line must run close to it.
	var maxw = 0;
	for (i = 0; i < lines.length; i++) if (lines[i].length > maxw) maxw = lines[i].length;
	for (i = 0; i < lines.length; i++) {
		var ms = lines[i].match(/https?:\/\/\S+/g);
		if (!ms) continue;
		// Every URL on the line counts; only the LAST can have been line-wrapped.
		for (var k = 0; k < ms.length - 1; k++) push(ms[k]);
		var buf = ms[ms.length - 1];
		// Wrap re-join: capture-pane -J only re-joins tmux-side wraps — claude's
		// own layout breaks long URLs with REAL newlines. Only when the URL runs
		// to the end of a near-full-width line (-8 = claude's content margin) is
		// it a wrap: glue on following lines that are a single URL-safe token.
		// (Without the width guard, a line ENDING in a short URL falsely glued
		// the next line's first word.)
		if (lines[i].slice(-buf.length) === buf && lines[i].length >= maxw - 8) {
			for (j = i + 1; j < lines.length; j++) { var t = lines[j].trim(); if (!t || !URLCH.test(t)) break; buf += t; }
			i = j - 1;
		}
		push(buf);
	}
	return out;
}
// Setters for the variables that another module assigns (generated by dev/spa-split: an imported name cannot be assigned).
export function set_claudeLoggedIn(v) { return claudeLoggedIn = v; }
export function set_claudePlanHook(v) { return claudePlanHook = v; }
export function set_usageReload(v) { return usageReload = v; }
