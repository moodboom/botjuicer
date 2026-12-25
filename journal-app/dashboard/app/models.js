import { BOOT, BP, api, el, state, toast } from './core.js';
import { bpAsk } from './ui.js';
import { injectTermText, sendTermKey } from './terminal.js';
import { seatLabel } from './term-attach.js';
import { currentClawSession } from './term-embed.js';
// Stuck-session tracking for the ⬆ upgrade button's "heal login" mode: which live
// claw sessions are wedged at a 401/login prompt (bridge claw_stuck — a fleet
// capture-pane sweep, so polled gently: on focus + every 90s). Keyed host:name.
// isStuck() drives the button label + other-host chips; refreshStuckBadges
// re-evaluates the on-screen button when fresh data lands.
function stuckKey(host, name) { return host + ':' + name; }
export function isStuck(host, name) { return !!(state.clawStuck && state.clawStuck[stuckKey(host, name)]); }
// A host is "no-skill" only when the claw/stuck sweep POSITIVELY reported the
// checkpoint skill absent (bridge SKILL:0). Unknown/unreachable hosts are never
// in the set, so the ⟳/⟳+ warn never false-fires on a host we couldn't probe.
export function hostLacksCheckpoint(host) { return !!(state.clawNoSkill && state.clawNoSkill[host]); }
export function loadClawStuck() {
	if (currentClawSession) loadClawModel(currentClawSession); // same gentle cadence (focus + 90s)
	return Promise.resolve();
}
function refreshStuckBadges() {
	updateTermLoginBanner();
	updateLoginExpiryChip();
}
// Per-host login expiry countdown (2026-10-08): the interactive-login hosts
// (the ones a person signs in to by hand) carry a refresh token that EXPIRES about monthly
// and then the TUI demands a /login — the stuck sweep now reports each host's
// refreshTokenExpiresAt (creds file; on macOS also the Keychain copy, which is the
// store claude prefers while the keychain is unlocked). Within 7 days (or past)
// a small amber pill appears right after the host dropdown so the re-login is
// planned, not discovered mid-task. A workspace without a credentials file shows nothing.
function hostLoginExpiry(host) {
	var i = state.clawHostInfo && state.clawHostInfo[host]; if (!i) return 0;
	var kc = i.os === 'Darwin' && i.kc === 'unlocked' && i.kc_exp ? i.kc_exp : 0;
	return kc || i.login_exp || 0;
}
function updateLoginExpiryChip() {
	var sel = document.getElementById('bp-claw-host'); if (!sel) return;
	var old = document.getElementById('bp-login-exp');
	var host = sel.value, exp = hostLoginExpiry(host);
	var days = exp ? Math.floor((exp - Date.now()) / 86400000) : null;
	if (days === null || days > 7) { if (old) old.remove(); return; }
	var txt = days < 0 ? '🔑 login expired' : (days === 0 ? '🔑 login expires today' : '🔑 login expires in ' + days + 'd');
	var chip = old || el('span', 'bp-login-exp'); chip.id = 'bp-login-exp';
	chip.textContent = txt;
	chip.title = 'Claude\'s interactive login on ' + seatLabel({ host: host, seat: currentClawSession && currentClawSession.host === host ? currentClawSession.seat : 1 }) + ' ends ' + new Date(exp).toLocaleString() + '. Re-login in the terminal: /login → open the link → paste the code → one extra Enter.' + (state.clawHostInfo[host].os === 'Darwin' ? ' On a Mac the keychain must be unlocked first (the banner\'s 🔓 button does it).' : '');
	if (!old) sel.insertAdjacentElement('afterend', chip);
}
// Login-needed banner over the embedded terminal: when the stuck sweep flags the
// CURRENT session as wedged at a login/auth prompt, offer a one-click "/login"
// typed into the terminal — claude's TUI then runs the flow in place (its login
// link opens in a new tab; the code is pasted back into the terminal). This is
// the fix when the session needs an interactive (re)login (fable / expired creds
// file); ⬆ heal (respawn the pane) stays for a session stuck on an expired sign-in.
var termLoginDismissed = {}; // session key → user closed the banner (cleared when the stuck flag clears, so a future genuine wedge re-shows)
export function updateTermLoginBanner() {
	if (isFossSession(currentClawSession)) return; // no Anthropic login exists to get stuck on
	var wrap = document.getElementById('bp-term'); if (!wrap) return;
	var old = wrap.querySelector('.term-login-banner');
	if (!currentClawSession) { if (old) old.remove(); return; }
	var key = stuckKey(currentClawSession.host, currentClawSession.name);
	var stuck = state.clawStuck && state.clawStuck[key]; // the sweep's entry: {host, session, cwd, keychain?, macos?}
	if (!stuck) { delete termLoginDismissed[key]; if (old) old.remove(); return; }
	if (old || termLoginDismissed[key]) return; // already showing / user closed it
	var bar = el('div', 'term-login-banner');
	var sess = currentClawSession, host = sess.host;
	bar.appendChild(el('span', null, '⚠ Claude needs a login on ' + seatLabel(sess)));
	var typeLogin = function (ifr) {
		if (!ifr || !injectTermText(ifr, '/login')) { toast('Could not reach the terminal — type /login there yourself', true); return; }
		setTimeout(function () { sendTermKey(ifr, 'Enter', 'Enter', 13, false); }, 60);
		toast('Sent /login — follow the prompts in the terminal (its login link opens in a new tab; paste the code back, then press Enter once more)');
	};
	var b = el('button', 'term-login-btn', '🔑 type /login');
	b.title = 'Type /login into the terminal below — follow its prompts; the login link opens in a new tab';
	b.addEventListener('click', function () { typeLogin(wrap.querySelector('.term-frame')); });
	bar.appendChild(b);
	if (!isFossSession(sess)) { // the other repair: restart the session onto the current sign-in (was the toolbar's amber "heal login")
		var rb = el('button', 'term-login-btn', 'Restart session'); rb.title = 'Restart this session in place (the conversation continues)';
		rb.addEventListener('click', function () { askRestartSession(sess, rb); });
		bar.appendChild(rb);
	}
	// ✕ dismiss — the detector can false-positive on a session merely QUOTING the
	// auth-error phrases in its visible pane (documented claw_stuck gotcha).
	var x = el('button', 'term-login-x', '✕'); x.title = 'Dismiss (this session is actually logged in)';
	x.addEventListener('click', function () { termLoginDismissed[key] = true; bar.remove(); });
	bar.appendChild(x);
	wrap.insertBefore(bar, wrap.firstChild);
}
// The ⬆ page-toolbar button: upgrade Claude + restart this session in place. The
// bridge runs `claude update` on the host, parks a stale creds file, then
// respawn-pane's claude with --continue — the attached terminal stays put and the
// conversation continues on the new CLI. When the session is wedged at a 401/login
// prompt the same restart is the fix, so the button grows a "heal login" label.
// Claude Code upgrades are managed server-side (admin Claude Code card): members never see an upgrade button. The amber heal stays for
// everyone (a login repair); the plain ⬆ is an admin-only respawn of this pane on the current CLI (--continue).
// Restart this session in place (project settings, and the login banner when the session is stuck): asks first, with the model pin rider.
// The pin: a host's /model availability gate refuses the TUI SWITCH onto a model but runs a session LAUNCHED on it, so a pinned
// respawn is the way through; the options are BP_MODELS (the session dropdown's list).
export function askRestartSession(s, btn) {
	var stuck = isStuck(s.host, s.name);
	return bpAsk({
		body: (stuck ? 'Restart the stuck session on ' : 'Restart the session on ') + seatLabel(s) + ' in place? The conversation continues.',
		okLabel: 'Restart',
		select: { label: 'Pin model on relaunch (--model, bypasses a gated /model switch):', options: [['', 'no pin — keep the default']].concat(BP_MODELS), value: '', decorate: decorateModelOptions }
	}).then(function (r) { if (r) return upgradeSession(s, btn, r.select || null); });
}
function upgradeSession(s, btn, model) {
	if (btn) { btn.disabled = true; btn.classList.add('spin'); }
	toast('Restarting Claude on ' + seatLabel(s) + (model ? ' (pinned to ' + model + ')' : '') + '…');
	var body = { host: s.host, session: s.name, cwd: s.cwd };
	if (s.host !== 'sandbox') body.update = 1; // hosted sandboxes get new versions from the managed store, never a per-pane `claude update`
	if (model) body.model = model;
	return api('POST', BP + 'claw/heal', body).then(function (r) {
		toast('Restarted' + (r && r.note ? ' — ' + r.note : '') + ' — the terminal shows a fresh Claude in a moment');
		if (state.clawStuck) delete state.clawStuck[stuckKey(s.host, s.name)];
		if (btn) { btn.disabled = false; btn.classList.remove('spin'); }
		refreshStuckBadges();
	}, function (e) { if (btn) { btn.disabled = false; btn.classList.remove('spin'); } toast('Upgrade failed: ' + (e && e.message), true); });
}
export var bpTermModel = null; // the project pane's session-model select (built by mountProject, placed in the key bar by embedTerminal)
// Session-model dropdown (next to the host selector). BP_MODELS = the model ids
// we offer. The current value comes from the session's transcript (bridge
// claw_model — last non-sidechain assistant message); on a freshly (re)started
// session with no messages yet it can lag one exchange behind (it shows the
// previous conversation's model until the first reply). Changing the value does
// a PINNED RESPAWN via claw/heal (`claude --continue --model <id>`), NOT a
// `/model` injection — a typed `/model` in the TUI persists to the host default
// (~/.claude/settings.json, on a managed host a symlink into a shared repository of settings, which the write dirties),
// whereas launch-time --model is session-only. The respawn reliably switches a
// continued conversation (verified 2026-07-23: seed reply claude-fable-5,
// post-switch reply claude-opus-4-8, no reconciliation menu). CAVEAT: because
// the model only lands in the transcript on the NEXT assistant reply, the switch
// is confirmed by the next loadClawModel poll, not the switch toast — so the
// toast says "Restarting…", not "Restarted". A pane reading "Kept model as <X>"
// means a /model MENU was opened and cancelled (the OLD injection dropdown, i.e.
// STALE JS — check the build chip), not this respawn path.
// ONE fable entry, no '[1m]' variant (collapsed 2026-07-10): Fable 5's 1M
// context is the model's default AND maximum — `claude-fable-5[1m]` is the same
// model, same window (verified: a [1m]-pinned session's transcript records
// plain claude-fable-5, and /context on plain fable reports 1m). The [1m]
// suffix only means something on models with a 200k default (e.g. Opus).
// All entries are bare CLI aliases ('fable' verified 2026-07-16) — they track
// the latest model of each family.
// Built from the registry (journal-app/claw-models.json via BOOT.claw_models,
// 2026-09-18): [value, label, host?]. Claude entries run anywhere (value = the
// CLI alias). Open-source entries run ONLY on their host, value = '<runtime>:<id>', e.g. 'open:m12/qwen3-coder:30b'
// — the wire format claw-attach / claw_heal turn into claude against the local
// Ollama endpoint (ANTHROPIC_BASE_URL). A hard-coded fallback keeps an old boot
// payload working.
// ONE label source for the todo chat picker and the project terminal picker (owner 2026-11-27): a friendly name with a short
// qualifier. Unknown ids (open models, new aliases) keep the registry's label.
var MODEL_NICE = { sonnet: 'Sonnet (fast)', opus: 'Opus (deep)', haiku: 'Haiku (fastest)', fable: 'Fable 5' };
export function modelLabel(id, fallback) { return MODEL_NICE[id] || fallback || id; }
// A connected model's id is 'm<connection>/<model id>' (docs/design/connect-model.md), wire value 'open:m12/qwen3-coder:30b': the model id
// may itself hold '/' and ':', so never split a wire value on every ':'. Its label already names the connection (no host suffix).
var CONN_MODEL_ID = /^m\d+\//;
function buildModels() {
	var reg = BOOT.claw_models || {}, out = [];
	(reg.claude || []).forEach(function (m) { out.push([m.id, modelLabel(m.id, m.label)]); });
	(reg.open || []).forEach(function (m) { out.push([m.runtime + ':' + m.id, CONN_MODEL_ID.test(m.id) ? (m.label || m.id) : (m.label || m.id) + ' · ' + m.host, m.host]); });
	return out.length ? out : ['fable', 'opus', 'sonnet', 'haiku'].map(function (id) { return [id, modelLabel(id)]; });
}
export var BP_MODELS = buildModels(); // mutated in place by refreshOpenModels (references stay valid)
// After a connect / refresh / remove: rebuild the member's part of the registry (the connected-model entries) from GET connect/models,
// keep the file-provided entries, then refill every open model dropdown in place (selection kept).
function refreshOpenModels(conns) {
	var reg = BOOT.claw_models = BOOT.claw_models || { claude: [], open: [] };
	var keep = (reg.open || []).filter(function (m) { return !CONN_MODEL_ID.test(m.id || ''); });
	var old = (reg.open || []).filter(function (m) { return CONN_MODEL_ID.test(m.id || ''); })[0];
	var host = (old && old.host) || (BOOT.claw_hosts || [])[0] || '';
	var mine = [];
	(conns || []).forEach(function (c) {
		if (c.state !== 'connected') return; // an offline server cannot start a session
		(c.models || []).forEach(function (m) { mine.push({ id: 'm' + c.id + '/' + m.id, label: m.id + ' · ' + c.name, host: host, runtime: 'open' }); });
	});
	reg.open = keep.concat(mine);
	var fresh = buildModels(); BP_MODELS.length = 0; fresh.forEach(function (m) { BP_MODELS.push(m); });
	Array.prototype.forEach.call(document.querySelectorAll('select.claw-model-pick, select.bp-term-model'), function (sel) {
		if (!sel._mFilled) return;
		var cur = sel.value; fillModelOptions(sel, sel._mHost, sel._mCur);
		if (cur && !Array.prototype.some.call(sel.options, function (o) { return o.value === cur; })) { var o = el('option', null, cur.replace(/^claude-/, '').replace(/^open:m\d+\//, '')); o.value = cur; sel.appendChild(o); }
		sel.value = cur; decorateModelOptions(sel);
	});
}
export function loadOpenModels() { // the member's connections; refills the dropdowns, resolves to the list
	return api('GET', BP + 'connect/models').then(function (r) { var l = Array.isArray(r) ? r : (r && r.models) || []; refreshOpenModels(l); return l; });
}
export function isOpenModel(v) { return /^[a-z]+:/.test(v || '') && !/^claude-/.test(v || ''); }
// A FOSS session (OpenCode harness on an open-source model): the listing says so
// via the pane's running command; a just-started session says so via its model.
export function isFossSession(s) { return !!s && (s.harness === 'opencode' || isOpenModel(s.model)); }
// A project's OpenCode session is named <claude session name>-oc so it runs
// ALONGSIDE the Claude session for the same cwd (owner 2026-09-18: never stop a
// Claude session to run an open model, and vice versa; only OpenCode → OpenCode
// stops first, one open model at a time). The pane shows one; ⇄ swaps.
export function ocName(name) { return /-oc$/.test(name || '') ? name : (name || '') + '-oc'; }
export function siblingOf(s) { // the live other-harness session for the same project + host
	if (!s || !s.name) return null;
	var foss = isFossSession(s), base = (s.name || '').replace(/-oc$/, '');
	return state.claw.filter(function (x) { return x.host === s.host && isFossSession(x) !== foss && (x.name || '').replace(/-oc$/, '') === base; })[0] || null;
}
export function paneKey(host, projPath) { return 'bp_lastsess:' + host + ':' + (projPath || ''); }
export function rememberPaneSession(s) { try { localStorage.setItem(paneKey(s.host, s.project || s.cwd), s.name); } catch (e) {} }
export function lastPaneSession(host, projPath) { try { return localStorage.getItem(paneKey(host, projPath)) || ''; } catch (e) { return ''; } }
// The ⟳ / ⟳+ checkpoint buttons drive Claude Code slash commands — meaningless
// inside OpenCode, so they hide while a FOSS session is embedded.
export function syncHarnessControls() {
	var foss = isFossSession(currentClawSession);
	Array.prototype.forEach.call(document.querySelectorAll('.bp-head-sync, .bp-cx'), function (b) { b.style.display = foss ? 'none' : ''; });
}
// The registry entries a dropdown should offer: open models only on their own
// host; and, when a currentValue is given, only that provider's models (Anthropic
// vs a local runtime) — a running claude cannot be respawned across them IN PLACE.
// The live session dropdown passes no currentValue (offers everything the host
// runs) and its change handler does stop + start for a cross-provider pick.
function modelsFor(host, currentValue) {
	var open = currentValue ? isOpenModel(currentValue) : null;
	return BP_MODELS.filter(function (m) {
		if (m[2] && m[2] !== host) return false;
		if (open === null) return true;
		return isOpenModel(m[0]) === open;
	});
}
export function fillModelOptions(sel, host, currentValue) {
	sel._mFilled = true; sel._mHost = host; sel._mCur = currentValue;
	while (sel.firstChild) sel.removeChild(sel.firstChild);
	modelsFor(host, currentValue).forEach(function (m) { var o = el('option', null, m[1]); o.value = m[0]; sel.appendChild(o); });
}
export function modelOptionFor(id) {
	// Map a transcript model id (claude-opus-4-8, claude-sonnet-4-6…) onto our
	// option values; unknown ids get their own option so the display stays honest.
	if (!id) return '';
	// An open model's transcript records the raw runtime id (qwen3-coder:30b);
	// map it back onto the registry's wire value.
	for (var i = 0; i < BP_MODELS.length; i++) {
		var w = BP_MODELS[i][0]; if (!BP_MODELS[i][2]) continue;
		var raw = w.slice(w.indexOf(':') + 1); // 'm12/qwen3-coder:30b' (or a plain id)
		if (w === id || raw === id || raw.replace(CONN_MODEL_ID, '') === id) return w;
	}
	if (id.indexOf('fable') !== -1) return 'fable';
	if (id.indexOf('opus') !== -1) return 'opus';
	if (id.indexOf('sonnet') !== -1) return 'sonnet';
	if (id.indexOf('haiku') !== -1) return 'haiku';
	return id;
}
// Which tier a model belongs to for availability purposes. (All models share ONE
// unified 5h/7d pool — the bars — but a tier can still be individually blocked:
// 'maxed' if a model-specific cap rejects it, 'unavailable' on an access gate.)
function tierForModel(id) {
	if (!id || isOpenModel(id)) return ''; // open-source models have no Anthropic tier
	if (id.indexOf('fable') !== -1) return 'fable';
	if (id.indexOf('opus') !== -1) return 'opus';
	if (id.indexOf('sonnet') !== -1) return 'sonnet';
	return ''; // haiku / unknown — never tier-blocked
}
// Tier entries are objects ({state, status, windows, five_hour, seven_day,
// representative}); tolerate the old plain-string form (a stale cached answer).
export function tierState(t) { return t && (typeof t === 'string' ? t : t.state); }
// Reflect per-tier exhaustion in the model dropdown: a maxed tier's option is labeled
// "· maxed" and DISABLED, so it's obvious WHY picking it does nothing (the CLI can't
// switch onto a maxed model) and which models still work. Fed by state.usageTiers,
// refreshed by initUsageWatch's poll (bpRefreshModelTiers).
export function decorateModelOptions(sel) {
	if (!sel) return;
	var tiers = state.usageTiers || {};
	Array.prototype.forEach.call(sel.options, function (o) {
		var base = o.getAttribute('data-label') || o.textContent;
		o.setAttribute('data-label', base);
		var tier = tierForModel(o.value), stt = tier && tierState(tiers[tier]);
		var blocked = stt === 'maxed' || stt === 'unavailable'; // both mean you can't switch onto it
		o.disabled = !!blocked;
		o.textContent = blocked ? base + ' · ' + stt : base;
	});
}
export function bpRefreshModelTiers() { decorateModelOptions(bpTermModel); }
export function loadClawModel(s) {
	if (!s || !s.cwd || !bpTermModel) return;
	// A FOSS (OpenCode) session cannot change model in place: the dropdown is
	// offered anyway (this host's open models) and a change = 🛑 stop + ▶ start
	// on the pick — see the change handler. Its current model comes from the
	// bridge too (the opencode command line), or from the start pin.
	api('GET', BP + 'claw/model?host=' + encodeURIComponent(s.host) + '&cwd=' + encodeURIComponent(s.cwd) + '&session=' + encodeURIComponent(s.name || '')).then(function (r) {
		var sel = bpTermModel;
		if (!sel || !currentClawSession || currentClawSession.host !== s.host || currentClawSession.name !== s.name) return;
		var v = modelOptionFor((r && r.model) || '');
		// A FOSS session's answer is only trusted when it IS an open model: right
		// after a start the bridge cannot see the opencode process yet and falls
		// back to the host's claude settings default ('fable') — keep the start
		// pin instead and re-read shortly (2026-09-18: the dropdown said fable
		// while north-mini-code was running).
		if (isFossSession(s) && !isOpenModel(v)) { v = s.model || ''; if (!s._modelRetry) { s._modelRetry = 1; setTimeout(function () { if (currentClawSession === s) { s._modelRetry = 0; loadClawModel(s); } }, 8000); } }
		if (!v) return;
		sel.title = isFossSession(s) ? 'Model for this session — switching STOPS this OpenCode session and starts a fresh one on the pick (only one open model runs at a time)'
			: 'Model for this session: a Claude model restarts it in place (conversation continues); an open model STOPS this session and starts a fresh OpenCode one';
		fillModelOptions(sel, s.host); // EVERY model this host can run: claude + its open models (2026-09-18, owner: claude is an option on an open-model host too); the change handler routes in-place vs stop+start
		if (!Array.prototype.some.call(sel.options, function (o) { return o.value === v; })) {
			var o = el('option', null, v.replace(/^claude-/, '')); o.value = v; sel.appendChild(o);
		}
		sel.value = v;
		sel.setAttribute('data-cur', v); // revert target for a cancelled/failed switch
		decorateModelOptions(sel); // re-mark maxed tiers (incl. any option just added)
		sel.style.display = '';
	}).catch(function () {});
}

// Setters for the variables that another module assigns (generated by dev/spa-split: an imported name cannot be assigned).
export function set_bpTermModel(v) { return bpTermModel = v; }
