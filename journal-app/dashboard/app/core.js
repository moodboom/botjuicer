export var BOOT = window.BP_BOOT || {};
// The site's name as the pages say it (MAM_BRAND; a fresh install is botjuicer), and the same as one lower-case word.
export var BRAND = String(BOOT.brand || '').trim() || 'botjuicer';
export var BRAND_SLUG = BRAND.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'botjuicer';
// The words of the card shown while the app is away (a roll): they follow the site's name. A name that starts with "my " is said to the
// member as theirs ("my notes" -> "Reloading your notes…"); any other name is said as it is.
function reloadingText() { var m = /^my\s+(.+)$/i.exec(BRAND); return 'Reloading ' + (m ? 'your ' + m[1] : BRAND) + '\u2026'; }

// Not a secure page (plain http on anything but localhost): the browser withholds the clipboard, the microphone and pasted images,
// so the app would look fine and half of it would silently not work. Say so instead of starting (owner 2026-12-21).
if (window.isSecureContext === false) {
	document.body.innerHTML = '';
	var insecure = document.createElement('div'); insecure.className = 'bp-insecure'; insecure.setAttribute('role', 'alert');
	var ih = document.createElement('h1'); ih.textContent = 'This address is not secure';
	var ip = document.createElement('p'); ip.textContent = 'This page was opened over http. Open it with an address that starts with https://, or ask whoever runs this site for the right address.';
	insecure.appendChild(ih); insecure.appendChild(ip);
	if (location.protocol === 'http:' && location.hostname.indexOf('.') !== -1 && !/^[0-9.]+$/.test(location.hostname)) { // a try at the same name over https; a bare LAN name or a number has none
		var ia = document.createElement('a'); ia.href = 'https://' + location.host.replace(/:\d+$/, '') + location.pathname; ia.textContent = 'Try ' + ia.href;
		insecure.appendChild(ia);
	}
	document.body.appendChild(insecure);
	throw new Error('insecure context: the app does not start');
}
export var BP = BOOT.restRoot + 'bp/v1/'; // every call, posts (todo / journal) included; the WP alias for post routes went 2026-11-09
export var lateBound = {}; // calls from core into the app: core imports nothing (docs/design/spa-modules.md)
// The hook registry of the page (docs/modules.md "A module's page part"). The page part of a module, or the site extension, answers a
// named hook through the surface it is handed (app/shell.js extHooks); the app asks with extFirst / extAll and shows nothing when
// nobody answers. No "is this module there" test anywhere else.
var extFns = {};
export function extOn(name, fn) { (extFns[name] || (extFns[name] = [])).push(fn); }
export function extHas(name) { return !!(extFns[name] && extFns[name].length); }
export function extAll(name, a, b) { // every answer that is not undefined / null / false, in the order of registration
	return (extFns[name] || []).map(function (f) { return f(a, b); }).filter(function (v) { return v !== undefined && v !== null && v !== false; });
}
export function extFirst(name, a, b) { // the first such answer (the handlers after it are not asked), else undefined
	var l = extFns[name] || [];
	for (var i = 0; i < l.length; i++) { var v = l[i](a, b); if (v !== undefined && v !== null && v !== false) return v; }
}

export var pendingAsk = null; // deep-link prompt waiting for its project terminal (see deepLink)
export var autoResume = null; // {path, id}: the first terminal of a task that had a chat starts inside that chat's conversation (one conversation per task)
export var autoStart = ''; // full path of a project created a moment ago (New project, a todo promoted): its pane starts a session by itself, once (owner 2026-12-07)
export var state = {
	today: { id: 0, date: '', content: '' },
	todos: [],            // open todos (menu_order asc)
	archived: [],         // archived todos (bp_archived status)
	tstates: null,        // the left bar's tasks by state (GET todo/states)
	projArchives: null,   // archived projects (files in the member's ~/archives; null = not loaded yet)
	projects: [],         // the member's GitHub repos (empty until they connect GitHub)
	projectsError: '',    // why projects failed to load, if any
	recents: (window.BP_BOOT && window.BP_BOOT.recents) || [], // unified recent todos+projects
	claw: [],             // registered Claude Code tmux sessions (in-browser terminals)
	view: { type: 'empty', id: 0 }, // what the right page shows
	search: '',
	results: null,        // {journals, todos, projects} or null when not searching
};

// ---- REST helper -------------------------------------------------------
// "Updating" card (centered in the viewport) while the app is being replaced: the edge answers API calls 503 {code:'maintenance'} (Caddyfile handle_errors).
// Shown on the first such answer, removed by the first real one - the page keeps polling, so it clears itself.
// When it clears, the page reloads itself onto the new build if nothing is being typed (see below).
function maintBanner(on) {
	var b = document.getElementById('bp-maint');
	if (!on) {
		if (!b) return;
		if (b._rig) b._rig.destroy(); b.remove();
		clearInterval(b._poll);
		// The roll is over and this tab still runs the old code: ask for the new build now (not at the next recents poll);
		// versionSeen reloads at once, or as soon as nothing is unsaved.
		api('GET', BP + 'app-version').then(function (r) { versionSeen(r && r.version); }, function () {});
		return;
	}
	if (b) return;
	b = el('div', 'bp-maint'); b.id = 'bp-maint';
	var f = el('span', 'bp-maint-face'); b.appendChild(f);
	if (window.BPMascot) { b._rig = window.BPMascot.mount(f, { size: 88 }); b._rig.set('thinking'); }
	b.setAttribute('role', 'status');
	b.appendChild(el('div', 'bp-maint-t', reloadingText()));
	b.appendChild(el('div', 'bp-maint-s', 'Back in a few seconds.'));
	document.body.appendChild(b);
	// Ask once a second so the card goes the moment the new app answers (api() calls maintBanner(false) on the first real answer),
	// not at the next 20 s poll.
	b._poll = setInterval(function () { api('GET', BP + 'app-version').catch(function () {}); }, 1000);
}
// ms (optional): a time limit. Without one a fetch that never settles (sleep/wake, a network blip) hangs its caller for good;
// the pollers pass POLL_MS so their busy flag always clears (2026-12-05: a stuck poll left a mascot on "working").
export var POLL_MS = 8000;
export function api(method, url, body, _retried, ms) {
	var opts = { method: method, headers: { 'X-WP-Nonce': BOOT.nonce }, credentials: 'same-origin' };
	if (ms && window.AbortController) { var ac = new AbortController(); opts.signal = ac.signal; setTimeout(function () { ac.abort(); }, ms); }
	if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
	return fetch(url, opts).then(function (r) {
		// A proxy (Cloudflare ~100s timeout, challenge page) can answer with an
		// HTML document; r.json() on it throws a cryptic "Unexpected token '<',
		// <!doctype…" — surface something readable instead. The server usually
		// finished the work; only the response was lost.
		if (((r.headers.get('content-type') || '')).indexOf('json') === -1) {
			var pe = new Error('HTTP ' + r.status + ': server answered with a non-JSON page (proxy timeout?) — the action may still have completed');
			pe.proxyCut = true; // a real reply may still be saving server-side
			// The origin is down behind the edge (during a roll: a CDN's 52x, or nginx 502/504 while the app container is
			// replaced): the same calm card as the edge's own 503, never a stack of raw error toasts.
			if (r.status === 502 || r.status === 504 || (r.status >= 520 && r.status <= 526)) maintBanner(true);
			throw pe;
		}
		return r.json().then(function (data) {
			maintBanner(r.status === 503 && data && data.code === 'maintenance'); // the edge answers this while the app is being replaced (deploy/roll.sh)
			if (!r.ok) {
				// Stale nonce (tab left open past its lifetime) → "Cookie check failed".
				// Fetch a fresh nonce with the login cookie and retry once, instead of
				// surfacing the error / forcing a reload.
				if (r.status === 403 && data && data.code === 'rest_cookie_invalid_nonce' && !_retried && BOOT.nonce_url) {
					return refreshNonce().then(function (ok) {
						if (!ok) throw new Error((data && data.message) || 'Cookie check failed');
						return api(method, url, body, true, ms);
					});
				}
				// Session truly expired (login cookie gone, not just the nonce): a 401
				// rest_not_logged_in, or a 403 that PERSISTS after we already refreshed
				// the nonce (_retried). Bounce to the WP login page instead of dead-ending
				// on a cryptic "Cookie check failed" toast with no way back in. (App-level
				// failures use 422, never 403, so a retried 403 is always a lost session.)
				if (r.status === 401 || (r.status === 403 && _retried)) { goToLogin(); return PENDING; }
				// Not set up (server/lib/ready.js: two-step missing, or no admitted Claude login): the server refuses everything but the
				// set-up routes. Bring the matching screen up and leave this call hanging; the page reloads once set-up lands (setupLanded).
				// A module's own refusal code counts when its page part registered a screen for it (hooks.gate).
				if (r.status === 422 && data && (data.code === 'bp_2fa_required' || data.code === 'bp_claude_plan' || extHas('gate:' + data.code)) && url.indexOf('wizard/done') === -1) { lateBound.setupRefused(data.code); return PENDING; }
				var err = new Error((data && data.message) || ('HTTP ' + r.status));
				err.status = r.status; err.data = data; // callers may recover from a typed conflict (e.g. 409)
				throw err;
			}
			return data;
		});
	});
}
// Refresh BOOT.nonce from the cookie-only gate; resolves true on success. A 403
// from the gate means the user is no longer a logged-in editor (session expired) —
// bounce to login rather than returning false into a "Cookie check failed" dead
// end. A 5xx/network error is transient: false (the caller surfaces it).
function refreshNonce() {
	return fetch(BOOT.nonce_url, { credentials: 'same-origin', cache: 'no-store' }).then(function (r) {
		if (r.status === 403) { goToLogin(); return PENDING; } // logged out -> redirect (PENDING: navigating away)
		if (!r.ok) return false;
		return r.text().then(function (n) {
			n = (n || '').trim();
			if (/^[a-zA-Z0-9]{6,20}$/.test(n)) { BOOT.nonce = n; return true; }
			return false;
		});
	}).catch(function () { return false; });
}
// A promise that never settles — returned from the auth paths once a full-page
// redirect to login has been kicked off, so the in-flight call just stops (no error
// toast flashes) while the browser navigates away.
var PENDING = new Promise(function () {});
var bpLoggingIn = false;
// Full-page bounce to the sign-in page, /login/ (BOOT.login; returns to the journal
// afterward). Guarded
// so several concurrent failed calls don't each navigate. Mirrors the logged-out
// redirect bp_dashboard_maybe_render does at initial load — the same thing for a
// session that expires while the SPA is already open.
function goToLogin() {
	if (bpLoggingIn) return;
	bpLoggingIn = true;
	try { toast('Session expired — returning you to the login page…', true); } catch (e) {}
	// Reload the journal URL rather than navigating directly to BOOT.login: PHP
	// then detects the expired session and does the login redirect server-side (302),
	// which all browsers and installed PWAs follow correctly. A direct JS navigate to
	// the login page can fall outside the PWA scope, opening a new browser tab and
	// leaving the journal window frozen.
	location.reload();
}
export function toast(msg, isErr) {
	if (isErr && document.getElementById('bp-maint')) return; // the "Reloading…" card already says why requests fail
	var t = document.createElement('div');
	t.className = 'toast' + (isErr ? ' err' : '');
	t.textContent = msg; document.body.appendChild(t);
	setTimeout(function () { t.remove(); }, isErr ? Math.min(15000, 5000 + String(msg).length * 40) : 2200); // long error text stays long enough to read
}
export function el(tag, cls, text) {
	var e = document.createElement(tag);
	if (cls) e.className = cls;
	if (text != null) e.textContent = text;
	return e;
}
export function debounce(fn, ms) { var t; return function () { var a = arguments, c = this; clearTimeout(t); t = setTimeout(function () { fn.apply(c, a); }, ms); }; }
// ONE return-to-tab dispatcher. `focus` and `visibilitychange` both fire when a tab
// comes back (together, or seconds apart on mobile), and every refresher that
// listened on both ran twice per return. Register with onReturn(fn) instead: the
// callbacks run once per return, deduped over a 3s window (quiet for the first 3s
// after boot — every watcher does its own initial load). Per-render editor closures
// (the ToDo.txt pane's adoptOnReturn) keep their own guarded listeners.
var onReturnFns = [], lastReturn = Date.now();
export function onReturn(fn) { onReturnFns.push(fn); }
function fireReturn() {
	if (document.hidden || Date.now() - lastReturn < 3000) return;
	lastReturn = Date.now();
	onReturnFns.forEach(function (fn) { try { fn(); } catch (e) {} });
}
document.addEventListener('visibilitychange', function () { if (!document.hidden) fireReturn(); });
window.addEventListener('focus', fireReturn);
// Set by initVersionWatch; fed by pollRecents (the recents response carries app_version).
export var versionSeen = function () {};
export function preview(html, n) {
	// strip tags FIRST, then let the parser decode entities (&nbsp; &amp; …) —
	// otherwise they show literally in the summary cards. Tag-free input means
	// the innerHTML assignment can't introduce elements; we only read textContent.
	var d = document.createElement('div');
	d.innerHTML = (html || '').replace(/<[^>]+>/g, ' ');
	return d.textContent.replace(/\s+/g, ' ').trim().slice(0, n || 120);
}
// Show "Loading…" only if the load takes a moment — fast loads show nothing
// (no flash). Returns a function to cancel/remove it.
export function deferLoading(box, delay) {
	var sp = el('div', 'bp-spinner', 'Loading…');
	var t = setTimeout(function () { box.appendChild(sp); }, delay == null ? 220 : delay);
	return function () { clearTimeout(t); if (sp.parentNode) { sp.parentNode.removeChild(sp); } };
}
export function isNarrow() { return window.matchMedia('(max-width: 760px)').matches; }

// Setters for the variables that another module assigns (generated by dev/spa-split: an imported name cannot be assigned).
export function set_pendingAsk(v) { return pendingAsk = v; }
export function set_autoStart(v) { return autoStart = v; }
export function set_autoResume(v) { return autoResume = v; }
export function set_versionSeen(v) { return versionSeen = v; }
