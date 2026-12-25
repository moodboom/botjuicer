import { BOOT, BP, api, el, onReturn, state } from './core.js';
import { BRIDGE_OFF_MSG, bridgeOff } from './account.js';
import { bpRefreshModelTiers, tierState } from './models.js';
import { set_usageReload } from './claude.js';

// ---- Claude usage bars -------------------------------------------------
// Only on a site that switched the usage meter on (BOOT.claudeUsage, the app's MAM_CLAUDE_USAGE; off by default). Switched off, this
// module draws no bars and no meter and never asks claude/usage.
// Switched on: the limit windows of the member's own Claude subscription, as two full-width progress bars pinned to the BOTTOM of the
// left sidebar (above the build chip): the 5-hour and the weekly (7-day) window (utilization %, reset time), plus a bar for a model
// whose own cap runs ahead of the pool. The reading is made in the member's own workspace (GET claude/usage; the server keeps one
// reading per member for 4 minutes). A login without usage numbers ({ available: false }) shows nothing at all, as on a site
// without the meter. We refresh on reopen + adaptively: every 4 min idle, every 1 min while tokens are burning (utilization
// climbing between readings, which catches agents on ANY machine).
// No hover tooltips (mobile has no hover): tapping the bars or the top-bar mini
// meter opens a closeable summary modal with the full window/model breakdown and
// a ⟳ Refresh button that asks for a fresh reading.
export function initUsageWatch() {
	if (!BOOT.claudeUsage) return;
	var wrap = el('div', 'bp-usage');
	function mkBar() {
		var bar = el('div', 'bp-usage-bar');
		var gray = el('div', 'bp-usage-seg bp-usage-gray');   // 0 → min(usage, time)
		var color = el('div', 'bp-usage-seg bp-usage-color'); // min → max (green/red)
		var start = el('span', 'bp-usage-start');             // window start, far left
		var mid = el('span', 'bp-usage-mid');                 // usage% · time%
		var end = el('span', 'bp-usage-end-r');               // window end, far right
		bar.appendChild(gray); bar.appendChild(color);
		bar.appendChild(start); bar.appendChild(mid); bar.appendChild(end);
		return { bar: bar, gray: gray, color: color, start: start, mid: mid, end: end };
	}
	var five = mkBar(), seven = mkBar();
	wrap.appendChild(five.bar); wrap.appendChild(seven.bar);
	// Per-model THROTTLE bars: when a model is throttled below the shared pool (a
	// model-specific cap window like fable's 7d_oi, or a diverged standard window),
	// it gets its OWN full pace bar here — same usage-vs-elapsed plot as the pool
	// bars, captioned with the model + window. Rebuilt each render; empty (hidden)
	// when every model tracks the pool, so an un-throttled Sonnet/Opus shows nothing.
	var modelBars = el('div', 'bp-usage-mbars');
	wrap.appendChild(modelBars);
	function mkModelBar() {
		var w = el('div', 'bp-usage-mbar');
		var cap = el('div', 'bp-usage-mcap');
		var name = el('span', 'bp-usage-mname'), mpct = el('span', 'bp-usage-mpct');
		cap.appendChild(name); cap.appendChild(mpct);
		var parts = mkBar();
		w.appendChild(cap); w.appendChild(parts.bar);
		return { wrap: w, name: name, mpct: mpct, parts: parts };
	}
	// Per-model row: each pill shows that model's availability + its OWN binding-window
	// utilization. All models share one unified 5h/7d pool (the
	// bars) — identical %s are expected — so the row is HIDDEN in the normal
	// all-available state (it would just mirror the bars) and only appears when it
	// carries real signal: a model that is red 'maxed'.
	var tierRow = el('div', 'bp-usage-tiers'), tierEls = {};
	tierRow.style.display = 'none';
	[['sonnet', 'Sonnet'], ['opus', 'Opus'], ['fable', 'Fable']].forEach(function (t) {
		var pill = el('div', 'bp-usage-tier', t[1]); pill.setAttribute('data-label', t[1]);
		tierRow.appendChild(pill); tierEls[t[0]] = pill;
	});
	wrap.appendChild(tierRow);
	// Live in the sidebar flow (full width); fall back to a fixed strip if no pane.
	var leftPane = document.querySelector('.bp-left');
	if (leftPane) { leftPane.appendChild(wrap); }
	else { wrap.classList.add('bp-usage-fixed'); document.body.appendChild(wrap); }

	// Compact mirror in the top bar (right of Ask): a single mini bar + % for the
	// BINDING window. Always visible — the sidebar bars sit in the drawer on mobile.
	var mini = el('button', 'bp-usage-mini bp-mt'); mini.type = 'button';
	var miniBar = el('span', 'bp-usage-mini-bar'), miniFill = el('span', 'bp-usage-mini-fill');
	var miniPace = el('span', 'bp-usage-mini-fill bp-usage-mini-pace'); // the band between usage and elapsed time, as in the sidebar bars
	miniBar.appendChild(miniFill); miniBar.appendChild(miniPace);
	var miniPct = el('span', 'bp-usage-mini-pct', '—');
	var miniMax = el('span', 'bp-usage-mini-max'); // red list of maxed model tiers (S/O/F)
	var miniWarn = el('span', 'bp-usage-mini-warn'); // amber near-cap tiers (e.g. ⚠F76%)
	var miniTop = el('span', 'bp-mt-top'), miniLeg = el('span', 'bp-mt-leg');
	miniLeg.appendChild(el('span', null, 'Usage')); miniLeg.appendChild(miniPct); miniLeg.appendChild(miniMax); miniLeg.appendChild(miniWarn);
	miniTop.appendChild(miniLeg); miniTop.appendChild(el('span', 'bp-mt-max', '100%'));
	mini.appendChild(miniTop); mini.appendChild(miniBar);
	var miniSlot = document.getElementById('bp-usage-mini-slot');
	if (miniSlot) miniSlot.appendChild(mini);
	mini.addEventListener('click', showUsageModal);
	wrap.title = mini.title = 'Claude subscription usage — tap for details';
	// none: this login has no usage numbers (the answer { available: false }): no bars, no meter, no label, nothing to tap.
	var none = false;
	function setNone(v) {
		none = v; wrap.style.display = v ? 'none' : ''; mini.style.display = v ? 'none' : '';
		if (v) { state.usageTiers = {}; bpRefreshModelTiers(); } // no numbers = no model is known to be maxed: the model menu greys nothing
	}

	function pct(u) { return (u == null) ? '—' : Math.round(u * 100) + '%'; }
	function tint(u) { return (u == null) ? 'var(--g-off)' : (u >= 0.9 ? 'var(--bad)' : (u >= 0.7 ? 'var(--warn)' : 'var(--ok)')); }
	var p2 = function (x) { return (x < 10 ? '0' : '') + x; };
	function clk(d) { var h = d.getHours(), ap = h < 12 ? 'am' : 'pm', h12 = (h % 12) || 12; return h12 + ':' + p2(d.getMinutes()) + ap; }
	function clkS(d) { var h = d.getHours(), ap = h < 12 ? 'a' : 'p', h12 = (h % 12) || 12; return h12 + ':' + p2(d.getMinutes()) + ap; } // compact (single-letter am/pm) for the tight bar labels
	function md(d) { return (d.getMonth() + 1) + '/' + d.getDate(); }
	// Window bounds as human clock times. A fixed-length window resets at `reset`, so it
	// began at reset − length — show that span instead of the opaque "5h/7d". The short
	// window reads as times (6:00pm→11:00pm); the weekly one reads as dates (7/3→7/10).
	// startSec (optional) overrides the inferred start — used when a re-base anchor
	// says usage actually accrues from mid-window.
	function span(resetSec, lenSec, weekly, startSec) {
		if (!resetSec) return '—';
		var r = new Date(resetSec * 1000), s = new Date((startSec || (resetSec - lenSec)) * 1000);
		return weekly ? (md(s) + '→' + md(r)) : (clk(s) + '→' + clk(r));
	}
	// Server-detected usage discontinuity for a window (payload `anchors`, keyed
	// "<scope>.<win>"): Anthropic re-based usage mid-window (utilization dropped
	// with the reset unchanged) or moved the boundary. When a re-base is active
	// inside the current window, IT is the effective start — elapsed time measured
	// from reset − length would overstate how far into the window we are (the
	// 2026-07-16 "weekly reset a day early" confusion).
	function effStart(win, lenSec, anch) {
		var reset = win && win.reset;
		if (!reset) return null;
		var s = reset - lenSec;
		if (anch && typeof anch.rebased_at === 'number' && anch.rebased_at > s && anch.rebased_at < reset) return anch.rebased_at;
		return s;
	}
	// Pace bar: plot usage (u) and elapsed-time (t) as fractions of the window. Gray
	// runs 0→min(u,t); a colored band runs min→max — GREEN when time is ahead of usage
	// (headroom), RED when usage is ahead of time (over-pace). The window start sits at
	// the far left, its end far right (right label trimmed per window — see below); all
	// colors light, text dark.
	function setBar(o, win, lenSec, weekly, binding, anch) {
		var u = win ? win.utilization : null, reset = win && win.reset;
		var uv = (u == null) ? null : Math.max(0, Math.min(1, u));
		// elapsed fraction over the EFFECTIVE window: normally start = reset−length,
		// but a server-detected mid-window re-base moves the start to the re-base
		// point (usage accrues from there, so pace is measured from there too).
		var start = effStart(win, lenSec, anch);
		var rb = start != null && start !== reset - lenSec;
		var t = reset ? Math.max(0, Math.min(1, (Date.now() / 1000 - start) / (reset - start))) : null;
		if (uv == null || t == null) {
			o.gray.style.width = '0'; o.color.style.width = '0';
			// A window the account does not have (the bridge flags it `absent`)
			// is "no limit", not n/a.
			o.start.textContent = ''; o.mid.textContent = (win && win.absent) ? 'no limit' : 'n/a'; o.end.textContent = '';
			return;
		}
		var lo = Math.min(uv, t), hi = Math.max(uv, t);
		o.gray.style.width = (lo * 100).toFixed(1) + '%';
		o.color.style.left = (lo * 100).toFixed(1) + '%';
		o.color.style.width = ((hi - lo) * 100).toFixed(1) + '%';
		o.color.style.background = (t >= uv) ? 'var(--usage-green)' : 'var(--usage-red)';
		var r = new Date(reset * 1000), s = new Date(start * 1000);
		// Right label is trimmed to what the window guarantees: the 5-hour bar shows the
		// end as TIME only (it's <24h — though it can still cross midnight), the weekly
		// bar as DATE only (the time-of-day matches both ends, barring a DST shift). The
		// center just flags the binding window — no numbers. A ↯ start = re-based
		// mid-window (tap the bar: the modal explains).
		o.start.textContent = (rb ? '↯' : '') + md(s) + ' ' + clkS(s);
		o.end.textContent = weekly ? md(r) : clkS(r);
		o.mid.textContent = binding ? '◂' : '';
	}
	// t = the tier object ({state, status, windows, five_hour, seven_day,
	// representative}) or a legacy state string. The pill shows the model's own
	// BINDING-window % beside its name — amber 'warn' when the model works but is
	// nearing a model-specific cap (e.g. fable's 7d_oi).
	function setTier(pill, t) {
		var status = tierState(t), label = pill.getAttribute('data-label');
		var cls = status === 'maxed' ? 'max' : status === 'unavailable' ? 'na' :
			status === 'available' ? (warned(t) ? 'warn' : 'ok') : 'err';
		pill.className = 'bp-usage-tier ' + cls;
		var b = bindOf(t), bu = b ? b.win.utilization : null;
		pill.textContent = label + (bu != null ? ' ' + Math.round(bu * 100) + '%' : '');
		var lines = [label + ': ' + (status || 'unknown') +
			(status === 'maxed' ? ' — usage limit reached'
			 : status === 'unavailable' ? ' — not reachable by this token right now (access gate) — NOT spent quota'
			 : cls === 'warn' ? ' — nearing a model-specific cap'
			 : status === 'available' ? ' — usable now' : '')];
		var ws = winsOf(t);
		Object.keys(ws).forEach(function (k) {
			var w = ws[k];
			if (w && w.utilization != null) lines.push(winMeta(k).label + ': ' + Math.round(w.utilization * 100) + '% used' + (b && b.key === k ? ' ◂ binding' : ''));
		});
		pill.title = lines.join('\n');
	}
	var HR5 = 5 * 3600, D7 = 7 * 86400, everOk = false;
	// Limit windows arrive keyed by a short name. 5h/7d are the shared
	// pool; anything else is a MODEL-SPECIFIC cap that only shows up in that
	// model's own windows — e.g. 7d_oi (representative
	// "seven_day_overage_included"), a weekly cap of one model.
	// Unknown future keys degrade gracefully (label = raw key,
	// length guessed from the 5h/7d prefix).
	var WIN_META = {
		'5h': { label: '5-hour', short: '5h', len: HR5, weekly: false },
		'7d': { label: 'Weekly', short: 'wk', len: D7, weekly: true },
		'7d_oi': { label: 'Weekly cap', short: 'cap', len: D7, weekly: true }
	};
	function winMeta(k) {
		return WIN_META[k] || { label: k, short: k, len: k.indexOf('5h') === 0 ? HR5 : D7, weekly: k.indexOf('5h') !== 0 };
	}
	var REP_KEY = { five_hour: '5h', seven_day: '7d', seven_day_overage_included: '7d_oi' };
	// The windows map of a pool/tier object — synthesized from the legacy
	// five_hour/seven_day fields when the payload predates `windows` (stale
	// transient across a deploy).
	function winsOf(o) {
		if (!o || typeof o !== 'object') return {};
		if (o.windows) return o.windows;
		var ws = {};
		if (o.five_hour) ws['5h'] = o.five_hour;
		if (o.seven_day) ws['7d'] = o.seven_day;
		return ws;
	}
	// The BINDING window (the one that stops you first): the representative
	// claim when it names a window we have, else the most-utilized one.
	function bindOf(o) {
		var ws = winsOf(o), k = REP_KEY[o && o.representative], best = null;
		if (k && ws[k] && ws[k].utilization != null) return { key: k, win: ws[k] };
		Object.keys(ws).forEach(function (kk) {
			var w = ws[kk];
			if (w && w.utilization != null && (!best || w.utilization > best.win.utilization)) best = { key: kk, win: w };
		});
		return best;
	}
	// WARNED: the model still works but its own windows flag a nearing cap:
	// status allowed_warning, a non-allowed window status, or a threshold
	// that was crossed.
	function warned(o) {
		if (!o || typeof o !== 'object') return false;
		if (o.status && o.status !== 'allowed') return true;
		var ws = winsOf(o), hit = false;
		Object.keys(ws).forEach(function (k) {
			var w = ws[k];
			if (w && ((w.status && w.status !== 'allowed') || w.threshold != null)) hit = true;
		});
		return hit;
	}
	// The windows in which a model is throttled BELOW the shared pool — i.e. above
	// the norm: a warned window (its own status / a crossed threshold) OR a
	// window whose utilization runs >3pts past the pool's like window (a model cap
	// with no pool counterpart, e.g. 7d_oi, is compared against the pool's binding).
	// These are what get a dedicated pace bar. Empty for a model tracking the pool.
	function throttledWindows(tier, pool) {
		var ws = winsOf(tier), pw = winsOf(pool), pb = bindOf(pool), b = bindOf(tier), out = [];
		Object.keys(ws).forEach(function (key) {
			var w = ws[key];
			if (!w || w.utilization == null) return;
			var isWarn = (w.status && w.status !== 'allowed') || w.threshold != null;
			var norm = (pw[key] && pw[key].utilization != null) ? pw[key].utilization : (pb ? pb.win.utilization : 0);
			if (isWarn || w.utilization - norm > 0.03) out.push({ key: key, win: w, binding: !!(b && b.key === key) });
		});
		return out;
	}
	var lastBu = null, hotUntil = 0, lastFetch = 0, timer = null;
	var lastData = null, lastErr = null, modalPaint = null;
	// Elapsed fraction of a window ending at win.reset — anchor-aware (a re-base
	// moves the effective start; see effStart).
	function frac(win, lenSec, anch) {
		var reset = win && win.reset, start = effStart(win, lenSec, anch);
		return reset ? Math.max(0, Math.min(1, (Date.now() / 1000 - start) / (reset - start))) : null;
	}
	// The full text summary for the modal — everything the old hover tooltips
	// carried, plus per-model window detail and the reading's age.
	function summary(d) {
		var t = d.tiers || {}, ws = winsOf(d), b = bindOf(d), an = d.anchors || {};
		function winLines(k, win, anch) {
			var m = winMeta(k), tf = frac(win, m.len, anch);
			var st = effStart(win, m.len, anch), rb = anch && typeof anch.rebased_at === 'number';
			var head = m.label + ' window  ' + span(win && win.reset, m.len, m.weekly, st) + (b && b.key === k ? '  ◂ binding' : '');
			if (!win || win.utilization == null || tf == null) return head + '\n   n/a';
			var out = head + '\n   ' + pct(win.utilization) + ' used · ' + Math.round(tf * 100) + '% of window elapsed (' + (win.status || '?') + ')';
			if (rb) {
				var rd = new Date(anch.rebased_at * 1000);
				out += '\n   ↯ usage re-based mid-window ' + md(rd) + ' ' + clk(rd) + ' (was ' + pct(anch.rebased_from) + ') — elapsed measured from the re-base';
			}
			if (anch && typeof anch.shifted_at === 'number') {
				var sd = new Date(anch.shifted_at * 1000), pr = new Date((anch.prev_reset || 0) * 1000);
				out += '\n   ↯ window end moved ' + md(sd) + ' ' + clk(sd) + (anch.prev_reset ? ' (was ' + md(pr) + ' ' + clk(pr) + ')' : '');
			}
			return out;
		}
		// The shared pool's windows (5h/7d first, then any extras it ever grows).
		var poolKeys = ['5h', '7d'].concat(Object.keys(ws).filter(function (k) { return k !== '5h' && k !== '7d'; }))
			.filter(function (k) { return !(ws[k] && ws[k].absent); }); // a window the account has no cap in (5h on some plans) is not listed
		var lines = poolKeys.map(function (k) { return winLines(k, ws[k], an['pool.' + k]); });
		lines.push('', 'Models (shared pool + any model-specific caps — ◂ = that model\'s binding window):');
		['sonnet', 'opus', 'fable'].forEach(function (k) {
			var m = t[k], st = tierState(m) || 'unknown', x = '';
			var mws = winsOf(m), mb = bindOf(m);
			Object.keys(mws).forEach(function (kk) {
				var w = mws[kk], a = an[k + '.' + kk];
				if (w && w.utilization != null) x += ' · ' + winMeta(kk).short + ' ' + pct(w.utilization) + (mb && mb.key === kk ? '◂' : '') + (a && a.rebased_at ? '↯' : '');
			});
			if (st === 'unavailable') x += ' — access gate, NOT spent quota';
			else if (st === 'available' && warned(m)) x += ' — ⚠ nearing model cap';
			lines.push('   ' + k[0].toUpperCase() + k.slice(1) + ': ' + st + x);
		});
		if (d.overage_status && d.overage_status !== 'allowed') lines.push('', 'Overage: ' + d.overage_status);
		if (d.asleep) lines.push('', 'Your workspace is asleep. This is the last reading before it stopped (' + new Date((d.fetched_at || 0) * 1000).toLocaleString() + '); a window that has ended since reads 0. It updates when the workspace runs again.');
		else if (d.fetched_at) lines.push('', 'Reading from ' + clk(new Date(d.fetched_at * 1000)) + ' (kept for up to 4 minutes)');
		return lines.join('\n');
	}
	// Tap → the full summary in an app-native modal (mobile-friendly: no hover).
	// Repaints live if a poll lands while it's open; ⟳ asks for a fresh reading.
	function showUsageModal() {
		var ov = el('div', 'bp-modal-ov'), modal = el('div', 'bp-modal bp-ask');
		var head = el('div', 'bp-modal-head'); head.appendChild(el('span', 'bp-modal-title', 'Claude usage'));
		var x = el('button', 'bp-modal-x', '✕'); head.appendChild(x); modal.appendChild(head);
		var body = el('div', 'bp-ask-body'); modal.appendChild(body);
		var acts = el('div', 'bp-ask-acts');
		var refresh = el('button', 'bp-ask-btn', '⟳ Refresh');
		var close = el('button', 'bp-ask-btn bp-ask-ok', 'Close');
		acts.appendChild(refresh); acts.appendChild(close); modal.appendChild(acts);
		ov.appendChild(modal); document.body.appendChild(ov);
		function paint() {
			refresh.disabled = false; refresh.textContent = '⟳ Refresh';
			body.textContent = lastData
				? summary(lastData) + (lastErr ? '\n\n⚠ Last refresh failed: ' + lastErr : '')
				: (lastErr ? 'Usage unavailable: ' + lastErr : (none ? 'There are no usage numbers for this Claude login.' : 'Loading…'));
		}
		modalPaint = paint; paint();
		function done() { modalPaint = null; document.removeEventListener('keydown', onKey, true); ov.remove(); }
		function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); done(); } }
		refresh.addEventListener('click', function () { refresh.disabled = true; refresh.textContent = '⟳ Refreshing…'; load(true); });
		x.addEventListener('click', done);
		close.addEventListener('click', done);
		ov.addEventListener('mousedown', function (e) { if (e.target === ov) done(); });
		document.addEventListener('keydown', onKey, true);
		close.focus();
	}
	function render(d) {
		lastData = d; lastErr = null;
		var h = d.five_hour, w = d.seven_day, t = d.tiers || {};
		// Pool binding: the representative window if the reading names one, else the
		// most-utilized window.
		var pb = bindOf(d), bu = pb ? pb.win.utilization : null, an = d.anchors || {};
		// The account endpoint names THE active limit; when that is a model-scoped
		// cap (binding_tier, e.g. Fable's weekly cap at 53% over a 31% pool) it is
		// what stops the member first: the mini meter headlines that tier's own
		// binding window (prefixed with its initial) and the pool bars drop their ◂
		// (the ◂ lands on that model's bar below via its representative).
		var bt = (d.binding_tier && t[d.binding_tier]) ? bindOf(t[d.binding_tier]) : null;
		if (bt && bt.win.utilization != null) bu = bt.win.utilization; else bt = null;
		setBar(five, h, HR5, false, !bt && pb && pb.key === '5h', an['pool.5h']);
		setBar(seven, w, D7, true, !bt && pb && pb.key === '7d', an['pool.7d']);
		// An account with no 5-hour cap (the bridge flags the window `absent`)
		// gets no 5-hour bar at all - not an n/a one.
		five.bar.style.display = (h && h.absent) ? 'none' : '';
		setTier(tierEls.sonnet, t.sonnet); setTier(tierEls.opus, t.opus); setTier(tierEls.fable, t.fable);
		// Share tier availability so the model dropdown can grey out maxed tiers.
		state.usageTiers = t; bpRefreshModelTiers();
		// Per-model throttle bars: a full pace bar for each window in which an
		// AVAILABLE model runs below the shared pool (fable's 7d_oi weekly cap, a
		// diverged Sonnet weekly, …). Rebuilt each poll; a model tracking the pool
		// contributes nothing, so the container self-hides (:empty).
		var cap = function (k) { return k[0].toUpperCase() + k.slice(1); };
		modelBars.textContent = '';
		var warns = [];
		['sonnet', 'opus', 'fable'].forEach(function (k) {
			var tier = t[k];
			if (!tier || tierState(tier) !== 'available') return; // blocked → pill row, not a bar
			var tw = throttledWindows(tier, d);
			if (tw.length) warns.push(k);
			tw.forEach(function (win) {
				var m = winMeta(win.key), mb = mkModelBar();
				mb.name.textContent = cap(k) + ' · ' + m.label;
				mb.mpct.textContent = pct(win.win.utilization);
				setBar(mb.parts, win.win, m.len, m.weekly, win.binding, an[k + '.' + win.key]);
				modelBars.appendChild(mb.wrap);
			});
		});
		// The pill row is for BLOCKED models only now (maxed/unavailable) — throttles
		// above the norm are shown as their own bars above, not a pill.
		var blocked = ['sonnet', 'opus', 'fable'].filter(function (k) { var s = tierState(t[k]); return s === 'maxed' || s === 'unavailable'; });
		tierRow.style.display = blocked.length ? '' : 'none';
		// Hot-poll signal: a climb in ANY binding utilization (pool or per-model
		// cap) between consecutive readings means tokens are burning NOW.
		var maxBu = bu;
		['sonnet', 'opus', 'fable'].forEach(function (k) {
			var b = bindOf(t[k]);
			if (b && b.win.utilization != null && (maxBu == null || b.win.utilization > maxBu)) maxBu = b.win.utilization;
		});
		if (lastBu != null && maxBu != null && maxBu > lastBu) hotUntil = Date.now() + 300000;
		if (maxBu != null) lastBu = maxBu;
		// The same two colours as the sidebar's pace bars (setBar): gold from 0 to min(usage, time), then green while time is
		// ahead of usage (headroom) or red while usage is ahead of time. No reset time known = the one tinted fill, as before.
		var mb0 = bt || pb, mu = (bu == null) ? null : Math.max(0, Math.min(1, bu)), mt = null;
		if (mb0 && mb0.win && mb0.win.reset && mu != null) {
			var mst = effStart(mb0.win, mb0.key === '5h' ? HR5 : D7, an[(bt ? d.binding_tier : 'pool') + '.' + mb0.key]);
			if (mst != null && mb0.win.reset > mst) mt = Math.max(0, Math.min(1, (Date.now() / 1000 - mst) / (mb0.win.reset - mst)));
		}
		if (mt == null) {
			miniFill.style.width = ((mu == null ? 0 : mu) * 100).toFixed(1) + '%';
			miniFill.style.background = tint(bu); miniPace.style.width = '0';
		} else {
			var mlo = Math.min(mu, mt), mhi = Math.max(mu, mt);
			miniFill.style.width = (mlo * 100).toFixed(1) + '%'; miniFill.style.background = 'var(--usage-gray)';
			miniPace.style.left = (mlo * 100).toFixed(1) + '%'; miniPace.style.width = ((mhi - mlo) * 100).toFixed(1) + '%';
			miniPace.style.background = (mt >= mu) ? 'var(--usage-green)' : 'var(--usage-red)';
		}
		miniPct.textContent = (bt ? d.binding_tier[0].toUpperCase() : '') + pct(bu); miniPct.style.color = tint(bu);
		// Model-specific signals are SEPARATE from the pool bars — surface them here:
		// red ⛔ initials for blocked tiers, amber ⚠ initial+% for warned ones (e.g.
		// ⚠F76% when fable nears its weekly cap while the pool bar reads near-empty).
		miniMax.textContent = blocked.length ? '⛔' + blocked.map(function (k) { return k[0].toUpperCase(); }).join('') : '';
		if (bt) warns = warns.filter(function (k) { return k !== d.binding_tier; }); // already the headline
		miniWarn.textContent = warns.length ? '⚠' + warns.map(function (k) {
			var b = bindOf(t[k]);
			return k[0].toUpperCase() + (b && b.win.utilization != null ? Math.round(b.win.utilization * 100) + '%' : '');
		}).join(' ') : '';
		if (modalPaint) modalPaint();
	}
	function fail(msg) {
		// Only DECLARE n/a if we've never had a good reading — a transient blip after a
		// good load keeps the last bars (the modal still reports the last error).
		lastErr = msg;
		if (modalPaint) modalPaint();
		if (!everOk) {
			[five, seven].forEach(function (o) {
				o.gray.style.width = '0'; o.color.style.width = '0';
				o.start.textContent = ''; o.mid.textContent = 'n/a'; o.end.textContent = '';
			});
			miniPct.textContent = 'n/a'; miniFill.style.width = '0'; miniPace.style.width = '0'; miniMax.textContent = ''; miniWarn.textContent = '';
		}
	}
	function load(fresh) {
		lastFetch = Date.now(); schedule(); // every fetch re-arms the adaptive timer
		if (bridgeOff()) { fail(BRIDGE_OFF_MSG); return; }
		// MUST go through api() (not a raw fetch): authenticated bp/v1 routes need the
		// X-WP-Nonce header, and api() also auto-refreshes a stale nonce / bounces to
		// login on a dead session. A raw fetch has no nonce → bp_can_edit denies it →
		// "Sorry, you are not allowed to do that." api() resolves parsed JSON / throws.
		api('GET', BP + 'claude/usage' + (fresh ? '?fresh=1' : ''))
			.then(function (d) {
				if (!d) return; // PENDING (login redirect in flight)
				setNone(d.available === false);
				if (d.available === false) { lastData = null; lastErr = null; if (modalPaint) modalPaint(); return; } // no numbers for this login: nothing shown, no error
				if (!d.five_hour) { fail('malformed response'); return; }
				everOk = true; render(d);
			})
			.catch(function (e) {
				var em = (e && e.message) ? e.message : 'network error';
				// asleep and no reading kept yet (a new member, or one whose workspace has not run since readings are kept)
				fail(/sandbox is not running/i.test(em) ? 'your workspace is asleep and has no reading yet. Usage shows once it has run.' : em);
			});
	}
	// Adaptive poll: a 1-min heartbeat that FETCHES while tokens are burning — a
	// recent reading showed utilization climbing (see render; catches agents on ANY
	// machine) — and otherwise only every 4 min, which with the server's 60s
	// transient keeps the displayed reading ≤ ~5 min old. Deliberately NO
	// open-terminal signal: a claw pane is usually open-but-idle, and pinning the
	// fast cadence on it would ask every minute for hours over a proxy that's
	// mostly false — the climb signal self-trues within one idle cycle instead.
	function burning() {
		return Date.now() < hotUntil;
	}
	function schedule() {
		clearTimeout(timer);
		timer = setTimeout(function () {
			if (!document.hidden && (burning() || Date.now() - lastFetch >= 230000)) load(false);
			else schedule(); // hidden or idle-and-recent: keep the heartbeat alive
		}, 60000);
	}
	wrap.addEventListener('click', showUsageModal);
	onReturn(function () { load(false); });
	set_usageReload(function () { load(true); });
	load(false);
}
