import { BOOT, BP, BRAND, BRAND_SLUG, api, el, extAll, state, toast } from './core.js';
import { mascotSkin, mascotSkinSet, themeById, themeNow, themePrefs, themeSet } from './theme.js';
import { bpConfirm, paMenu } from './ui.js';
import { loadArchived, loadProjArchives, loadTodos } from './data.js';
import { deleteAccount, twoStepApi } from './account.js';
import { loadOpenModels } from './models.js';
import { voicePauseBlock } from './voice.js';
import { claudeLoggedIn, needClaude, pollClaude, set_claudeLoggedIn } from './claude.js';
import { buildTopName, extSettings, pollRecents, projectNameFor, setTopTitle } from './shell.js';
import { renderTodos } from './tasks.js';
import { set_calCleanup, showView } from './nav.js';
import { SHORTCUTS, keyNorm, keyOf, keyShow, keyTitles, shortcutKey, shortcutProblem } from './shortcuts.js';
import { showConnectModel } from './connect.js';
export var settingsDraw = null; // the Settings view's drawer, installed below when this module loads
var settingsCat = 'general', settingsAsked = false, settingsGo = null; // the open Settings category (the page's life); asked = showSettings(cat) named it; go = switch while open
// Settings building blocks (owner 2026-12-21): a GROUP is a plain title (and at most one sentence) over a card; a ROW is the name and one
// plain sentence on the left, the current value and ONE control on the right (row.ctl); a BLOCK is a complex part kept whole inside a card.
// Rows and blocks carry .bp-stg-f: "Find a setting…" filters those by their name, sentence, `words` and the category's name.
function stgGroup(s, title, lead) {
	var g = el('div', 'bp-stg-group bp-stg-g'), card = el('div', 'bp-stg-card');
	if (title) g.appendChild(el('h3', 'bp-stg-gt', title));
	if (lead) g.appendChild(el('p', 'bp-stg-glead', lead));
	card._stgWords = (title || '') + ' ' + (lead || '');
	g.appendChild(card); s.appendChild(g);
	return card;
}
function stgRow(card, name, desc, words) {
	var r = el('div', 'bp-stg-row bp-stg-f'), t = el('div', 'bp-stg-txt'), n = el('div', 'bp-stg-name', name), d = el('div', 'bp-stg-desc', desc || ''), ctl = el('div', 'bp-stg-ctl');
	d.hidden = !desc; t.appendChild(n); t.appendChild(d); r.appendChild(t); r.appendChild(ctl); card.appendChild(r);
	r._stgWords = (words || '') + ' ' + (card._stgWords || '');
	var v = null;
	return { node: r, name: n, desc: d, ctl: ctl, val: function (text, tone) { // the current value, left of the control
		if (!v) { v = el('span', 'bp-stg-val'); ctl.insertBefore(v, ctl.firstChild); }
		v.textContent = text || ''; v.className = 'bp-stg-val' + (tone ? ' ' + tone : ''); v.hidden = !text;
	} };
}
function stgBlock(card, node, words) {
	var b = el('div', 'bp-stg-block bp-stg-f'); b._stgWords = (words || '') + ' ' + (card._stgWords || '');
	b.appendChild(node); card.appendChild(b);
	return b;
}

// 2c. appearance: the theme rows live in ⚙ Settings > General (stgGeneral); the mascot skin wheel opens from its row there (showSkin).
// Mascot skin picker: a real colour wheel (hue = angle, saturation = radius), a brightness slider and a hex field, so ANY colour
// can be chosen; a live mascot next to it shows the result. Saved to the account on every change (mascotSkinSet), Reset = the stock white.
function skinBlock() {
	var wrap = el('div', 'bp-skin'), SZ = 150, R = SZ / 2;
	var row = el('div', 'bp-skin-row'), cv = document.createElement('canvas'); cv.className = 'bp-skin-wheel'; cv.width = cv.height = SZ;
	cv.title = 'Drag to pick a colour'; row.appendChild(cv);
	var side = el('div', 'bp-skin-side'), prev = el('div', 'bp-skin-prev'); side.appendChild(prev);
	var val = document.createElement('input'); val.type = 'range'; val.min = 0; val.max = 100; val.className = 'bp-skin-val'; val.title = 'Brightness';
	var hex = document.createElement('input'); hex.type = 'text'; hex.className = 'bp-skin-hex'; hex.maxLength = 7; hex.spellcheck = false; hex.title = 'Hex colour';
	var reset = el('button', 'bp-ask-btn', 'Reset'); reset.type = 'button';
	var ctl = el('div', 'bp-skin-ctl'); ctl.appendChild(hex); ctl.appendChild(reset);
	side.appendChild(val); side.appendChild(ctl); row.appendChild(side); wrap.appendChild(row);
	var rig = window.BPMascot ? window.BPMascot.mount(prev, { size: 84 }) : null;
	var h = 0, s = 0, v = 1, ctx = cv.getContext('2d');
	function rgb(h, s, v) { // h in turns
		var i = Math.floor(h * 6), f = h * 6 - i, p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s), c = [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][((i % 6) + 6) % 6];
		return [Math.round(c[0] * 255), Math.round(c[1] * 255), Math.round(c[2] * 255)];
	}
	function toHex(c) { return '#' + c.map(function (n) { return (n < 16 ? '0' : '') + n.toString(16); }).join(''); }
	function fromHex(x) {
		var n = parseInt(x.slice(1), 16), r = (n >> 16) / 255, g = (n >> 8 & 255) / 255, b = (n & 255) / 255, mx = Math.max(r, g, b), d = mx - Math.min(r, g, b);
		h = !d ? 0 : mx === r ? ((g - b) / d + 6) % 6 / 6 : mx === g ? ((b - r) / d + 2) / 6 : ((r - g) / d + 4) / 6; s = mx ? d / mx : 0; v = mx;
	}
	function draw() {
		var img = ctx.createImageData(SZ, SZ), d = img.data, x, y, dx, dy, r, c, o, a;
		for (y = 0; y < SZ; y++) for (x = 0; x < SZ; x++) {
			dx = x + .5 - R; dy = y + .5 - R; r = Math.sqrt(dx * dx + dy * dy) / (R - 1); if (r > 1.02) continue;
			c = rgb((Math.atan2(dy, dx) / (2 * Math.PI) + 1) % 1, Math.min(r, 1), v); o = (y * SZ + x) * 4;
			d[o] = c[0]; d[o + 1] = c[1]; d[o + 2] = c[2]; d[o + 3] = r > 1 ? Math.round(255 * (1.02 - r) / .02) : 255;
		}
		ctx.putImageData(img, 0, 0);
		a = h * 2 * Math.PI; x = R + Math.cos(a) * s * (R - 1); y = R + Math.sin(a) * s * (R - 1);
		ctx.beginPath(); ctx.arc(x, y, 6, 0, 2 * Math.PI); ctx.lineWidth = 3; ctx.strokeStyle = '#fff'; ctx.stroke();
		ctx.beginPath(); ctx.arc(x, y, 7.5, 0, 2 * Math.PI); ctx.lineWidth = 1.2; ctx.strokeStyle = '#000'; ctx.stroke();
	}
	function show(save) { var x = toHex(rgb(h, s, v)); hex.value = x; val.value = Math.round(v * 100); draw(); if (save) mascotSkinSet(x); }
	function pick(e) {
		var b = cv.getBoundingClientRect(), dx = (e.clientX - b.left) / b.width * SZ - R, dy = (e.clientY - b.top) / b.height * SZ - R;
		h = (Math.atan2(dy, dx) / (2 * Math.PI) + 1) % 1; s = Math.min(1, Math.sqrt(dx * dx + dy * dy) / (R - 1)); show(true);
	}
	cv.addEventListener('pointerdown', function (e) { cv.setPointerCapture(e.pointerId); pick(e); e.preventDefault(); });
	cv.addEventListener('pointermove', function (e) { if (cv.hasPointerCapture(e.pointerId)) pick(e); });
	val.addEventListener('input', function () { v = val.value / 100; show(true); });
	hex.addEventListener('change', function () {
		var x = hex.value.trim(); if (x[0] !== '#') x = '#' + x;
		if (/^#[0-9a-f]{3}$/i.test(x)) x = '#' + x[1] + x[1] + x[2] + x[2] + x[3] + x[3];
		if (/^#[0-9a-f]{6}$/i.test(x)) { fromHex(x); show(true); } else show(false);
	});
	reset.addEventListener('click', function () { mascotSkinSet(''); fromHex('#ffffff'); show(false); });
	fromHex(mascotSkin() || '#ffffff'); show(false);
	return { node: wrap, destroy: function () { if (rig) rig.destroy(); } };
}
// Mascot colour (Settings > General, the row's Change): the skin wheel in a small dialog of its own. The block is built on open and
// destroyed on close (it owns a live mascot); onClose lets the row show the new colour.
function showSkin(onClose) {
	if (document.querySelector('.bp-appearance')) return;
	var ov = el('div', 'bp-modal-ov'), modal = el('div', 'bp-modal bp-ask bp-subm bp-appearance');
	var head = el('div', 'bp-modal-head'); head.appendChild(el('span', 'bp-modal-title', 'Mascot colour'));
	var x = el('button', 'bp-modal-x', '✕'); x.type = 'button'; head.appendChild(x); modal.appendChild(head);
	var body = el('div', 'bp-settings-body');
	var skin = skinBlock(); body.appendChild(skin.node);
	modal.appendChild(body);
	function close() { document.removeEventListener('keydown', onKey, true); ov.remove(); skin.destroy(); if (onClose) onClose(); }
	function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }
	x.addEventListener('click', close); ov.addEventListener('mousedown', function (e) { if (e.target === ov) close(); });
	document.addEventListener('keydown', onKey, true);
	ov.appendChild(modal); document.body.appendChild(ov);
}
// Amazon (Settings > Connections, the row's Change; only while the tool is on for the member): marketplace + optional Associate tag,
// saved to the account (server/modules/amazon/routes.js). onSaved(answer of the PUT) lets the row show the new marketplace.
function showAmazon(onSaved) {
	if (document.querySelector('.bp-amazon')) return;
	var ov = el('div', 'bp-modal-ov'), modal = el('div', 'bp-modal bp-ask bp-subm bp-amazon');
	var head = el('div', 'bp-modal-head'); head.appendChild(el('span', 'bp-modal-title', 'Amazon'));
	var x = el('button', 'bp-modal-x', '✕'); x.type = 'button'; head.appendChild(x); modal.appendChild(head);
	modal.appendChild(el('div', 'bp-amz-note', 'Ask in any chat or session for a cart link: you get one link that fills your Amazon cart, and you check out yourself.'));
	var form = el('div', 'bp-amz-form'), sel = document.createElement('select'), tag = document.createElement('input');
	sel.className = 'bp-amz-input'; tag.type = 'text'; tag.className = 'bp-ask-input bp-amz-input'; tag.maxLength = 32; tag.spellcheck = false; tag.autocomplete = 'off';
	var l1 = el('label', 'bp-amz-field'), l2 = el('label', 'bp-amz-field');
	l1.appendChild(el('span', null, 'Marketplace')); l1.appendChild(sel); l2.appendChild(el('span', null, 'Associate tag (optional)')); l2.appendChild(tag);
	form.appendChild(l1); form.appendChild(l2); modal.appendChild(form);
	var acts = el('div', 'bp-ask-acts'), save = el('button', 'bp-ask-btn bp-ask-ok', 'Save'); save.type = 'button'; acts.appendChild(save); modal.appendChild(acts);
	sel.disabled = tag.disabled = save.disabled = true;
	api('GET', BP + 'amazon').then(function (c) {
		(c.marketplaces || []).forEach(function (d) { var o = document.createElement('option'); o.value = d; o.textContent = d.replace(/^www\./, ''); sel.appendChild(o); });
		sel.value = c.domain; tag.value = c.tag || ''; sel.disabled = tag.disabled = save.disabled = false;
		// an own tag is for the med plan and up (server/modules/amazon/amazon.js tagAllowed); without one the links carry the service's tag
		if (!c.canTag) l2.hidden = true; else if (c.defaultTag) tag.placeholder = c.defaultTag;
		if (c.defaultTag) modal.insertBefore(el('div', 'bp-amz-note', 'Links to ' + String(c.defaultTagDomain || '').replace(/^www\./, '') + ' carry an Amazon Associate tag' + (c.canTag ? ' (' + c.defaultTag + ' unless you enter your own).' : ' (' + c.defaultTag + ').') + ' As an Amazon Associate the service earns from qualifying purchases.'), acts);
	}).catch(function (e) { toast(e.message, true); });
	save.addEventListener('click', function () {
		save.disabled = true;
		api('PUT', BP + 'amazon', { domain: sel.value, tag: tag.value.trim() }).then(function () { toast('saved'); close(); if (onSaved) onSaved(sel.value); })
			.catch(function (e) { save.disabled = false; toast(e.message, true); });
	});
	function close() { document.removeEventListener('keydown', onKey, true); ov.remove(); }
	function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }
	x.addEventListener('click', close); ov.addEventListener('mousedown', function (e) { if (e.target === ov) close(); });
	document.addEventListener('keydown', onKey, true);
	ov.appendChild(modal); document.body.appendChild(ov);
}
// ⚙ SIGN-IN (owner 2026-11-27, docs/design/sign-in.md): the sign-in providers linked to this account (read-only) and two-step sign-in. The set-up is the
// shared BPWelcome.twoStep (welcome.js; the first-run wizard mounts the same one), here in a small modal; while the recovery codes show, only Done closes it.
function showTwoStep(mode, onChange) {
	if (document.querySelector('.bp-2fa-modal')) return;
	var ov = el('div', 'bp-modal-ov'), modal = el('div', 'bp-modal bp-ask bp-subm bp-2fa-modal'), keep = false;
	var head = el('div', 'bp-modal-head'); head.appendChild(el('span', 'bp-modal-title', 'Two-step sign-in'));
	var x = el('button', 'bp-modal-x', '✕'); x.type = 'button'; head.appendChild(x); modal.appendChild(head);
	var ts = window.BPWelcome.twoStep({ api: twoStepApi, mode: mode, required: !!BOOT.twostepRequired, onClose: close, onChange: function (on) { keep = on; onChange(on); } }); // on = the recovery codes show: only Done closes
	modal.appendChild(ts.node);
	function close() { ts.destroy(); document.removeEventListener('keydown', onKey, true); ov.remove(); }
	function tryClose() { if (!keep) close(); }
	function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); tryClose(); } }
	x.addEventListener('click', tryClose); ov.addEventListener('mousedown', function (e) { if (e.target === ov) tryClose(); });
	document.addEventListener('keydown', onKey, true);
	ov.appendChild(modal); document.body.appendChild(ov);
}
// Account > Sign-in and Two-step sign-in (owner 2026-11-27, docs/design/sign-in.md): the sign-in providers linked to this account (read-only
// rows; the group shows only when there is one) and the two-step row. The set-up is showTwoStep. secP = the page's GET account/security.
function signInBlock(s, secP, onState) {
	var provCard = stgGroup(s, 'Sign-in'); provCard.parentNode.hidden = true;
	var card = stgGroup(s, 'Two-step sign-in');
	var r = stgRow(card, 'Authenticator app', '', 'two-step 2fa code phone security');
	r.node.classList.add('bp-2fa-row');
	var pill = el('span', 'bp-stg-pill bp-2fa-state', '…'), b = el('button', 'bp-ask-btn', 'Set up'), on = false, method = '';
	b.type = 'button'; b.disabled = true; r.ctl.appendChild(pill); r.ctl.appendChild(b);
	// No "Turn off" (owner 2026-12-21): when on, the button sets it up again (a new phone or app); `off` is the admin CLI's.
	var METHOD = { totp: 'an authenticator app' };
	function paint() {
		pill.textContent = on ? 'On' : 'Off'; pill.classList.toggle('on', on);
		r.desc.textContent = on ? 'On' + (METHOD[method] ? ', with ' + METHOD[method] : '') + ': a 6-digit code from your phone at every sign-in. A new phone? Set it up again.'
			: 'Asks for a 6-digit code from an app on your phone at every sign-in, so a password alone cannot open your account.';
		r.desc.hidden = false; b.textContent = on ? 'Set up again' : 'Set up'; b.disabled = false;
		if (onState) onState(on);
	}
	b.addEventListener('click', function () { showTwoStep(on ? 'replace' : 'setup', function (v) { on = v; if (v) method = method || 'totp'; paint(); }); });
	secP().then(function (sec) {
		on = !!sec.twoStep; method = sec.twoStepMethod || ''; paint();
		(sec.providers || []).forEach(function (p) {
			var nm = p === 'google' ? 'Google' : p === 'apple' ? 'Apple' : p;
			stgRow(provCard, nm, 'You can sign in with your ' + nm + ' account.', 'linked provider').ctl.appendChild(el('span', 'bp-stg-pill on', 'Linked'));
		});
		provCard.parentNode.hidden = !(sec.providers || []).length;
	}).catch(function (e) { r.desc.textContent = e.message; r.desc.hidden = false; });
}
// Settings is a VIEW (type 'settings', id 0, owner 2026-12-15): the gear opens it in the whole right pane like the Calendar; ← Back / Esc return to
// the view that was showing (state.view.back, lost by a reload: then today's journal). Inner dialogs it opens stay dialogs.
// Settings > Keyboard shortcuts: a row per SHORTCUTS action (label + the key button); click the button, press the new key (capture
// phase, nothing else sees it): Esc cancels, a lone modifier is ignored, otherwise saved at once (optimistic; revert + toast on error).
function shortcutsBlock() {
	var wrap = el('div', 'bp-shortcuts'), grid = el('div', 'bp-sc-grid'), groups = {};
	wrap.appendChild(el('div', 'bp-settings-gh', 'A key without Ctrl or Alt does not act while you are typing.'));
	wrap.appendChild(grid);
	var draws = [];
	SHORTCUTS.forEach(function (a) {
		var g = groups[a.group]; // a group label + its rows (the grid lays the groups side by side when the pane is wide enough)
		if (!g) { g = groups[a.group] = el('div', 'bp-sc-group'); g.appendChild(el('div', 'bp-sc-glabel', a.group)); grid.appendChild(g); }
		var row = el('div', 'bp-settings-gh bp-sc-row'), name = el('span', 'bp-sc-name', a.label), kb = el('button', 'bp-ask-btn bp-sc-key'), rs = el('button', 'bp-ask-btn bp-sc-reset', 'Reset'), msg = el('div', 'bp-sc-msg');
		kb.type = 'button'; rs.type = 'button'; msg.hidden = true; kb.id = 'bp-sc-' + a.id;
		function draw() { msg.hidden = true; kb.textContent = keyShow(shortcutKey(a)); rs.hidden = shortcutKey(a) === a.def; keyTitles(); }
		function save(key) { // key '' = back to the default
			var old = BOOT.shortcuts && BOOT.shortcuts[a.id], sc = BOOT.shortcuts = Object.assign({}, BOOT.shortcuts);
			if (key && key !== a.def) sc[a.id] = key; else delete sc[a.id];
			redrawAll();
			api('POST', BP + 'prefs/shortcut', { id: a.id, key: key === a.def ? '' : key }).catch(function (e) {
				if (old) sc[a.id] = old; else delete sc[a.id]; redrawAll(); toast(e.message, true);
			});
		}
		function stop() { window.removeEventListener('keydown', onKey, true); kb.classList.remove('on'); draw(); }
		function onKey(e) {
			e.preventDefault(); e.stopImmediatePropagation();
			var k = keyOf(e); if (!k) return;
			stop(); if (k === 'Escape') return;
			k = keyNorm(k); if (k === shortcutKey(a)) return;
			var why = shortcutProblem(a, k); if (why) { msg.textContent = why; msg.hidden = false; return; }
			msg.hidden = true; save(k);
		}
		kb.addEventListener('click', function () { msg.hidden = true; kb.textContent = 'Press a key…'; kb.classList.add('on'); window.addEventListener('keydown', onKey, true); });
		kb.addEventListener('blur', function () { if (kb.classList.contains('on')) stop(); });
		rs.addEventListener('click', function () { // the default may be taken by another action meanwhile: then nothing changes
			var why = shortcutProblem(a, a.def); if (why) { msg.textContent = why; msg.hidden = false; return; }
			msg.hidden = true; save('');
		});
		draws.push(draw);
		draw(); row.appendChild(name); row.appendChild(kb); row.appendChild(rs); g.appendChild(row); g.appendChild(msg);
	});
	function redrawAll() { draws.forEach(function (f) { f(); }); }
	return wrap;
}
// Settings: a category rail (title, the account, "Find a setting…", the
// categories, each with its current state in a few words) beside ONE category: a heading, one sentence, then groups of rows. When the pane
// is too narrow for both (measured, not guessed), the rail is one collapsible list and a category's rows open under it. A category is built
// on its first open and from then on only shown or hidden. showSettings('account') opens Settings at a category (settingsCat: the page's life).
export function showSettings(cat) {
	if (cat) { settingsCat = cat; settingsAsked = true; }
	if (state.view.type === 'settings' && settingsGo) { if (cat) settingsGo(cat); return; }
	var v = state.view, back = v.type === 'settings' ? v.back : { type: v.type, id: v.id };
	showView('settings', 0, { back: back });
}
settingsDraw = function (box) {
	box.classList.add('bp-right--fill');
	setTopTitle(buildTopName(el('button', 'bp-top-name-txt', 'Settings')));
	var admin = (BOOT.perms || []).indexOf('admin') >= 0, asked = settingsAsked; settingsAsked = false;
	var pane = el('div', 'bp-settings bp-settings-pane bp-stg');
	var rail = el('nav', 'bp-stg-rail'); rail.setAttribute('aria-label', 'Settings');
	var backB = el('button', 'bp-navbtn bp-stg-back', '← Back'); backB.type = 'button'; backB.title = 'Back to where you were (Esc)'; rail.appendChild(backB);
	rail.appendChild(el('h2', 'bp-stg-title', 'Settings'));
	rail.appendChild(el('div', 'bp-settings-who', BOOT.user || ''));
	var find = el('input', 'bp-stg-find'); find.type = 'search'; find.placeholder = 'Find a setting…'; find.spellcheck = false; find.autocomplete = 'off';
	find.setAttribute('aria-label', 'Find a setting'); find.title = 'Find a setting (/)'; rail.appendChild(find);
	var none = el('div', 'bp-stg-none'); none.setAttribute('role', 'status'); none.hidden = true;
	var list = el('ul', 'bp-stg-list'); rail.appendChild(list);
	var main = el('div', 'bp-stg-main');
	pane.appendChild(rail); pane.appendChild(main);
	var cleanups = [], memo = {};
	function once(k, f) { return memo[k] || (memo[k] = f()); } // one fetch per open, shared by a block and its rail state
	function secP() { return once('sec', function () { return api('GET', BP + 'account/security'); }); }
	var CATS = [
		{ id: 'general', name: 'General', lead: 'How the app looks and behaves for you.', build: stgGeneral },
		{ id: 'account', name: 'Account', lead: 'How you get into ' + BRAND + ', and how you leave.', build: stgAccount },
		{ id: 'claude', name: 'Claude', lead: 'The Claude account your chats and sessions run on, and models you run yourself.', on: !!(BOOT.memberChat || BOOT.connect), build: stgClaude },
		{ id: 'connections', name: 'Connections', lead: 'Other services ' + BRAND + ' works with for you.', on: !!BOOT.amazon, build: stgConnections },
		{ id: 'data', name: 'Your data', lead: 'What you bring in, and the projects you have put away.', build: stgData },
		{ id: 'keyboard', name: 'Keyboard', lead: 'Every shortcut and its key. Click a key, then press the new one.', build: stgKeys },
		{ id: 'help', name: 'Help', lead: 'Answers to the questions members ask most.', build: stgHelp },
		{ id: 'members', name: 'Members', admin: true, lead: 'Everyone with an account here: their tools, limits and permissions.', on: admin, build: stgMembers },
		{ id: 'site', name: 'This site', admin: true, lead: 'What every member\u2019s workspace runs, and this site\u2019s own panels.', on: admin || extSettings.length > 0, build: stgSite }
	].filter(function (c) { return c.on !== false; });
	// A module's own category (hooks.settingsSection): {id, name, lead, after, build(s), state(set)}, placed after the category it names
	// (else after the last one every member has). It builds with the same blocks as the categories here.
	extAll('settingsSection', { group: stgGroup, row: stgRow, block: stgBlock, once: once }).forEach(function (c) {
		var at = -1;
		CATS.forEach(function (x, i) { if (x.id === c.after) at = i; });
		if (at < 0) CATS.forEach(function (x, i) { if (!x.admin) at = i; });
		CATS.splice(at + 1, 0, c);
	});
	function byId(id) { return CATS.filter(function (c) { return c.id === id; })[0]; }
	var cur = byId(settingsCat) ? settingsCat : 'general', narrow = false, measured = false, openNarrow = asked ? cur : '';
	var divDone = false;
	CATS.forEach(function (c) {
		if (c.admin && !divDone) { divDone = true; list.appendChild(el('li', 'bp-stg-div', admin ? 'Only you, as the admin' : 'Only you, as the operator')); }
		var li = el('li', 'bp-stg-item'), b = el('button', 'bp-stg-cat'); b.type = 'button'; b.setAttribute('data-cat', c.id);
		b.appendChild(el('span', 'bp-stg-caret')); b.appendChild(el('span', 'bp-stg-cname', c.name));
		c.stateEl = el('span', 'bp-stg-cstate'); c.stateEl.id = 'bp-stg-st-' + c.id; b.appendChild(c.stateEl);
		b.addEventListener('click', function () { pick(c.id, true); });
		li.appendChild(b); list.appendChild(li); c.li = li; c.btn = b;
	});
	// ---- the rail's state words: from what the page already has, or the same fetch the category's block makes; nothing when unknown
	function setState(id, text, tone) { var c = byId(id); if (!c) return; c.stateEl.textContent = text || ''; c.stateEl.className = 'bp-stg-cstate' + (tone ? ' ' + tone : ''); }
	function themeState() { var th = themeById(document.documentElement.getAttribute('data-bp-theme')); setState('general', th ? th.name + ' theme' : ''); }
	function twoStepState(on) { setState('account', on ? 'Two-step on' : 'Two-step off', on ? 'ok' : 'warn'); }
	function claudeState() { if (BOOT.memberChat) setState('claude', claudeLoggedIn === true ? 'Connected' : claudeLoggedIn === false ? 'Not connected' : '', claudeLoggedIn === true ? 'ok' : claudeLoggedIn === false ? 'bad' : ''); }
	themeState();
	secP().then(function (s) { twoStepState(!!s.twoStep); }).catch(function () {});
	CATS.forEach(function (c) { if (c.state) c.state(function (text, tone) { setState(c.id, text, tone); }); }); // a module's category says its own state
	claudeState(); if (BOOT.memberChat) once('claude', pollClaude).then(claudeState, function () {});
	setState('connections', BOOT.amazon ? 'Amazon' : '');
	setState('keyboard', SHORTCUTS.length + ' shortcuts');
	if (admin) {
		api('GET', BP + 'admin/members').then(function (rows) { setState('members', rows.length + (rows.length === 1 ? ' member' : ' members')); }).catch(function () {});
		api('GET', BP + 'admin/claude').then(function (s) {
			var miss = s && s.sandbox && (s.sandbox.missing || []).length;
			setState('site', miss ? 'Image missing' : s && s.enabled && s.installed && s.latest && s.latest !== s.installed ? 'Update ready' : s && s.installed ? 'Claude Code ' + s.installed : '', miss ? 'bad' : s && s.latest && s.installed && s.latest !== s.installed ? 'warn' : '');
		}).catch(function () {});
	}
	// ---- the categories (each build(s) fills its section once)
	function stgGeneral(s) {
		var card = stgGroup(s, 'Appearance');
		var mode = stgRow(card, 'Mode', 'Clock follows the time of day. Dark, Light and System use the palettes below.', 'theme colours dark light system clock');
		var seg = el('div', 'bp-stg-seg'); seg.setAttribute('role', 'group'); seg.setAttribute('aria-label', 'Theme mode'); mode.ctl.appendChild(seg);
		var modeBtns = [['dark', 'Dark'], ['light', 'Light'], ['system', 'System'], ['schedule', 'Clock']].map(function (m) {
			var b = el('button', 'bp-stg-segb', m[1]); b.type = 'button'; b.setAttribute('data-mode', m[0]);
			if (m[0] === 'schedule') b.title = 'Follow the time-of-day clock (the same clock as the terminal themes)';
			b.addEventListener('click', function () { themeSet('mode', m[0]); paint(); }); seg.appendChild(b); return b;
		});
		var sws = [];
		['light', 'dark'].forEach(function (g) {
			var r = stgRow(card, g === 'light' ? 'Light palette' : 'Dark palette', g === 'light' ? 'Used in Light mode, and in System mode on a light screen.' : 'Used in Dark mode, and in System mode on a dark screen.', 'theme colours');
			var box = el('div', 'bp-stg-swatches'); r.ctl.appendChild(box);
			(BOOT.themes || []).filter(function (t) { return t.mode === g; }).forEach(function (t) {
				var sw = el('button', 'bp-theme-swatch bp-stg-sw'); sw.type = 'button'; sw.title = t.name; sw._g = g; sw._id = t.id;
				var chip = el('span', 'bp-theme-chip'); chip.style.background = 'linear-gradient(160deg,' + t.sw[0] + ',' + t.sw[1] + ')';
				[t.sw[2], t.sw[3], t.sw[4], t.sw[5]].forEach(function (c) { var st = el('span'); st.style.background = c; chip.appendChild(st); });
				sw.appendChild(chip); sw.appendChild(el('span', 'bp-theme-name', t.name));
				sw.addEventListener('click', function () { themeSet(g, t.id); paint(); });
				box.appendChild(sw); sws.push(sw);
			});
		});
		function paint() {
			var p = themePrefs();
			modeBtns.forEach(function (b) { var on = b.getAttribute('data-mode') === p.mode; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
			sws.forEach(function (b) { var on = p[b._g] === b._id; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
			var now = themeById(themeNow); mode.val(p.mode === 'schedule' && now ? 'Now ' + now.name : '');
			themeState();
		}
		paint();
		var skin = stgRow(card, 'Mascot colour', 'The colour of the small figure that shows what your sessions are doing.', 'mascot skin');
		var dot = el('span', 'bp-stg-dot'); dot.setAttribute('aria-hidden', 'true');
		var cb = el('button', 'bp-ask-btn', 'Change'); cb.type = 'button';
		function paintSkin() { dot.style.background = mascotSkin() || '#ffffff'; skin.val(mascotSkin() ? mascotSkin() : 'White'); }
		cb.addEventListener('click', function () { showSkin(paintSkin); });
		skin.ctl.appendChild(dot); skin.ctl.appendChild(cb); paintSkin();
		var vc = stgGroup(s, 'Voice', 'How long 🎤 waits in silence before it sends what you said.');
		var vp = voicePauseBlock(); stgBlock(vc, vp.node, 'voice microphone listening pause silence wait measure');
		cleanups.push(function () { vp.close(); });
		// Ask before moving files (a task moved in the tree takes its folder along: withMoveWord)
		var tc = stgGroup(s, 'Tasks');
		var mv = stgRow(tc, 'Ask before moving files', 'When moving a task in the tree also moves its folder, ask first.', 'folder tree move');
		mv.node.classList.add('bp-moveask-row'); mv.name.classList.add('bp-moveask-lab');
		var sw = el('span', 'bp-stg-seg bp-moveask-sw'), on = el('button', 'bp-stg-segb bp-tsw-btn', 'On'), off = el('button', 'bp-stg-segb bp-tsw-btn', 'Off');
		sw.setAttribute('role', 'group'); sw.setAttribute('aria-label', 'Ask before moving files');
		on.type = off.type = 'button'; on.setAttribute('data-ask', '1'); off.setAttribute('data-ask', '0');
		sw.appendChild(on); sw.appendChild(off); mv.ctl.appendChild(sw);
		function paintAsk(v) { on.classList.toggle('on', v); off.classList.toggle('on', !v); on.setAttribute('aria-pressed', String(v)); off.setAttribute('aria-pressed', String(!v)); }
		function setAsk(v) { paintAsk(v); api('PUT', BP + 'todo/move-ask', { ask: v }).then(function (r) { paintAsk(!!r.ask); }).catch(function (e) { toast(e.message, true); }); }
		on.addEventListener('click', function () { setAsk(true); }); off.addEventListener('click', function () { setAsk(false); });
		api('GET', BP + 'todo/move-ask').then(function (r) { paintAsk(!!r.ask); }).catch(function () {});
	}
	function stgAccount(s) {
		signInBlock(s, secP, twoStepState);
		var bc = stgGroup(s, 'This browser');
		var lo = stgRow(bc, 'Log out', 'Signs this browser out of ' + BRAND + '. Your workspace and its Claude sessions keep running.', 'sign out');
		var out = el('a', 'bp-ask-btn', 'Log out'); out.href = BOOT.logout; lo.ctl.appendChild(out);
		// Delete account, or (a removal already set for the day the paid month ends) that day and the way to take it back.
		var dc = stgGroup(s, 'Delete account');
		var dr = stgRow(dc, 'Delete my account and everything in it', '', 'remove close cancel');
		var first = true;
		(function drawDel() {
			while (dr.ctl.firstChild) dr.ctl.removeChild(dr.ctl.firstChild);
			var del = el('button', 'bp-ask-btn bp-stg-danger', 'Delete account'); del.type = 'button';
			dr.desc.textContent = 'Removes your account and everything in it for good, and ends your subscription.'; dr.desc.hidden = false;
			del.addEventListener('click', function () { deleteAccount(del, drawDel); });
			dr.ctl.appendChild(del);
			(first ? secP() : api('GET', BP + 'account/security')).then(function (sec) {
				if (!sec || !sec.deleteAt || !dr.ctl.contains(del)) return;
				var keep = el('button', 'bp-ask-btn', 'Keep my account'); keep.type = 'button';
				keep.addEventListener('click', function () {
					keep.disabled = true;
					api('POST', BP + 'account/delete/undo', {}).then(function () { toast('Your account stays. Your subscription renews as before.'); drawDel(); }, function (e) { keep.disabled = false; toast(e.message, true); });
				});
				dr.ctl.replaceChild(keep, del);
				dr.desc.textContent = 'Your account will be deleted on ' + new Date(sec.deleteAt * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' }) + '. Until then everything works as usual.';
			}).catch(function () {});
			first = false;
		})();
	}
	function stgClaude(s) {
		if (BOOT.memberChat) claudeAccountBlock(stgGroup(s, 'Claude account'), claudeState);
		if (BOOT.connect) stgBlock(stgGroup(s, 'Your own models', 'Models you run yourself, such as Ollama or LM Studio. Each one is a choice in the model list of every project.'), modelsAccountBlock(), 'models ollama lm studio connect');
	}
	function stgConnections(s) {
		var r = stgRow(stgGroup(s, 'Shopping'), 'Amazon', 'Ask in any chat or session for a cart link: one link fills your Amazon cart, and you check out yourself.', 'cart shopping marketplace associate tag');
		var b = el('button', 'bp-ask-btn', 'Change'); b.type = 'button'; r.ctl.appendChild(b);
		function dom(d) { r.val(String(d || '').replace(/^www\./, '')); }
		b.addEventListener('click', function () { showAmazon(dom); });
		api('GET', BP + 'amazon').then(function (c) { dom(c.domain); }).catch(function () {});
	}
	function stgData(s) {
		var ic = stgGroup(s, 'Import');
		var ir = stgRow(ic, 'Import an outline', 'An OPML file, as Workflowy and other outliners export it, becomes tasks under one new task.', 'opml workflowy outliner');
		ir.ctl.appendChild(importBlock());
		var ac = stgGroup(s, 'Project archives', 'Archive project, in a project\u2019s settings, packs the whole project into one file in your workspace. Restore puts it back on your project list.');
		var pa = el('div', 'bp-pa-list'); pa.id = 'bp-proj-archives'; ac.appendChild(pa);
		renderProjArchives();
	}
	function stgKeys(s) {
		var sb = shortcutsBlock(); stgBlock(stgGroup(s, 'Shortcuts'), sb, 'shortcuts keys');
		[].forEach.call(sb.querySelectorAll('.bp-sc-group'), function (g) {
			g.classList.add('bp-stg-g');
			var gl = g.querySelector('.bp-sc-glabel'), gn = gl ? gl.textContent : '';
			[].forEach.call(g.querySelectorAll('.bp-sc-row'), function (r) { r.classList.add('bp-stg-f'); r._stgWords = (r.querySelector('.bp-sc-name') || {}).textContent + ' ' + gn + ' shortcut key'; });
		});
		sb.parentNode.classList.remove('bp-stg-f'); // its rows are the findable parts
	}
	function stgHelp(s) {
		var r = stgRow(stgGroup(s, 'Questions'), 'Frequently asked questions', 'Short answers about the journal, tasks, projects, sessions and your account.', 'faq help');
		var b = el('button', 'bp-ask-btn', 'Open'); b.type = 'button'; b.addEventListener('click', function () { showFaq(); }); r.ctl.appendChild(b);
	}
	function plain(card) { card.classList.add('bp-stg-plain'); return card; } // a block that draws its own cards (Members, Claude Code)
	function stgMembers(s) { stgBlock(plain(stgGroup(s, '')), membersBlock(), 'members tools site-wide tier permissions mail gateway sandbox usage'); }
	function stgSite(s) {
		if (admin) stgBlock(plain(stgGroup(s, 'Claude Code', 'The version new sessions start with. An upgrade never interrupts a running session.')), claudeCodeCard(), 'claude code version upgrade sandbox image');
		if (admin) stgBlock(plain(stgGroup(s, 'Workspace hosts', 'The machines members\u2019 workspaces run on. Auto-scale adds a host when they are full, inside the two limits.')), autoscaleCard(), 'workspace hosts auto-scale autoscale pool spend ceiling limit capacity');
		// site-extension sections (the operator's LAN panel): only an operator's boot loads an extension; each body lives between opens
		extSettings.forEach(function (p) { stgBlock(stgGroup(s, p.label), p.body, 'extension'); });
	}
	// ---- sections: built on first open, then shown / hidden; in a narrow pane a section sits under its rail entry
	function section(c) {
		if (c.sec) return c.sec;
		var s = c.sec = el('section', 'bp-stg-sec'); s.setAttribute('data-cat', c.id); s.setAttribute('aria-label', c.name); s.hidden = true;
		s.appendChild(el('h2', 'bp-stg-h', c.name)); s.appendChild(el('p', 'bp-stg-lead', c.lead));
		place(c); c.build(s);
		return s;
	}
	function place(c) { if (c.sec) (narrow ? c.li : main).appendChild(c.sec); }
	function shown(c, on) {
		var was = c.sec && !c.sec.hidden;
		if (on) section(c); if (c.sec) c.sec.hidden = !on;
		if (on && !was && c.id === 'site') extSettings.forEach(function (p) { p.body.dispatchEvent(new Event('bp-show')); }); // the LAN panel probes while it shows
	}
	function show() {
		themeState();
		CATS.forEach(function (c) {
			var on = narrow ? c.id === openNarrow : c.id === cur;
			c.li.hidden = false; c.li.classList.remove('bp-stg-dim'); c.li.classList.toggle('open', on);
			if (!narrow && c.id === cur) c.btn.setAttribute('aria-current', 'true'); else c.btn.removeAttribute('aria-current');
			if (narrow) c.btn.setAttribute('aria-expanded', String(on)); else c.btn.removeAttribute('aria-expanded');
			shown(c, on);
		});
	}
	function pick(id, fromUser) {
		if (find.value) { find.value = ''; runFind(); }
		if (narrow) { openNarrow = fromUser && openNarrow === id ? '' : id; if (openNarrow) cur = (settingsCat = id); }
		else cur = (settingsCat = id);
		show();
		var c = byId(id);
		if (!narrow) main.scrollTop = 0;
		else if (openNarrow && c && c.li.scrollIntoView) c.li.scrollIntoView({ block: 'nearest' });
	}
	settingsGo = function (id) { if (byId(id)) { openNarrow = ''; pick(id); } };
	// ---- Find a setting…: every word must appear in a row's name, sentence, words or category; matching rows show in place, grouped by category
	function norm(t) { return String(t || '').toLowerCase(); }
	function runFind() {
		var q = norm(find.value).trim(), words = q.split(/\s+/).filter(Boolean);
		pane.classList.toggle('searching', !!q);
		if (!q) {
			CATS.forEach(function (c) { if (c.sec) [].forEach.call(c.sec.querySelectorAll('.bp-stg-miss'), function (x) { x.classList.remove('bp-stg-miss'); }); });
			none.hidden = true; show(); return;
		}
		var any = false;
		CATS.forEach(function (c) {
			var s = section(c), n = 0, cn = norm(c.name);
			[].forEach.call(s.querySelectorAll('.bp-stg-f'), function (x) {
				var t = x.querySelector('.bp-stg-txt'), hay = cn + ' ' + norm(x._stgWords) + ' ' + (t ? norm(t.textContent) : '');
				var ok = words.every(function (w) { return hay.indexOf(w) >= 0; });
				x.classList.toggle('bp-stg-miss', !ok); if (ok) n++;
			});
			var gs = s.querySelectorAll('.bp-stg-g');
			for (var i = gs.length - 1; i >= 0; i--) gs[i].classList.toggle('bp-stg-miss', !gs[i].querySelector('.bp-stg-f:not(.bp-stg-miss)'));
			if (n) any = true;
			c.li.classList.toggle('bp-stg-dim', !n); c.li.classList.toggle('open', !!n && narrow);
			c.btn.removeAttribute('aria-current'); if (narrow) { c.li.hidden = !n; c.btn.setAttribute('aria-expanded', String(!!n)); }
			shown(c, !!n);
		});
		none.hidden = any; none.textContent = any ? '' : 'No setting matches \u201c' + find.value.trim() + '\u201d.';
	}
	find.addEventListener('input', runFind);
	// ---- wide or narrow: by what fits (the rail and a readable column side by side), measured on the pane itself
	function measure() {
		var w = pane.clientWidth; if (!w) return;
		var n = w < 300 + 440; if (n === narrow && measured) return;
		if (n && measured && !narrow) openNarrow = cur; // the pane got narrow under the member: what they were looking at stays open
		narrow = n; measured = true; pane.classList.toggle('narrow', n);
		CATS.forEach(place); (n ? rail : main).insertBefore(none, n ? list : main.firstChild);
		if (find.value) runFind(); else show();
	}
	// ---- keys: arrows move in the rail (and open the category beside it); / or Ctrl/Cmd+F finds; Esc clears the find, else leaves
	list.addEventListener('keydown', function (e) {
		var bs = [].slice.call(list.querySelectorAll('.bp-stg-cat')).filter(function (b) { return b.offsetParent; }), i = bs.indexOf(document.activeElement);
		if (i < 0) return;
		var j = e.key === 'ArrowDown' ? i + 1 : e.key === 'ArrowUp' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? bs.length - 1 : null;
		if (j === null) return;
		e.preventDefault(); j = (j + bs.length) % bs.length; bs[j].focus();
		if (!narrow && !find.value) pick(bs[j].getAttribute('data-cat'));
	});
	main.appendChild(none);
	box.appendChild(pane);
	measure(); show();
	if (window.ResizeObserver) { var ro = new ResizeObserver(measure); ro.observe(pane); cleanups.push(function () { ro.disconnect(); }); }
	loadProjArchives(); // the list is the member's own files (and the rail's "N archived"): asked for each time Settings opens
	function leave() { var bk = state.view.back; if (bk && bk.type && bk.type !== 'settings' && bk.type !== 'empty') showView(bk.type, bk.id); else showView('journal', state.today.id); }
	function onKey(e) { // a dialog and an open popup menu (paMenu) take their own keys; a field keeps Esc and / for itself
		if (state.view.type !== 'settings' || document.querySelector('.bp-modal-ov') || document.querySelector('.bp-pa-menu')) return;
		var t = e.target, tag = ((t && t.tagName) || '').toLowerCase();
		var typing = tag === 'input' || tag === 'textarea' || tag === 'select' || (t && t.isContentEditable);
		if (e.key === 'Escape' && t === find) { if (find.value) { e.preventDefault(); e.stopPropagation(); find.value = ''; runFind(); } else find.blur(); return; }
		if (!typing && !e.altKey && ((e.key === '/' && !e.ctrlKey && !e.metaKey) || ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'f' || e.key === 'F')))) {
			e.preventDefault(); e.stopPropagation(); find.focus(); find.select(); return;
		}
		if (e.key !== 'Escape' || typing) return;
		e.preventDefault(); leave();
	}
	document.addEventListener('keydown', onKey, true);
	set_calCleanup(function () { document.removeEventListener('keydown', onKey, true); settingsGo = null; cleanups.forEach(function (f) { f(); }); });
	backB.addEventListener('click', leave);
};

// IMPORT: an outline file (OPML, as Workflowy and other outliners export it) becomes todos under ONE new parent todo, in the member's own
// account (server/routes/import.js). The button picks the file and imports at once; the caret holds the one variant. The answer is one line.
function importBlock() {
	var box = el('div', 'bp-import'), split = el('span', 'bp-cx-split');
	var btn = el('button', 'bp-cx-btn bp-import-btn', 'Import an outline (OPML)'); btn.type = 'button';
	var more = el('button', 'bp-cx-more'); more.type = 'button'; more.appendChild(el('span', 'bp-cx-caret'));
	more.title = 'Import choices'; more.setAttribute('aria-label', 'More import choices'); more.setAttribute('aria-haspopup', 'menu');
	split.appendChild(btn); split.appendChild(more);
	var msg = el('div', 'bp-import-msg'); msg.setAttribute('role', 'status'); msg.hidden = true;
	var file = el('input'); file.type = 'file'; file.accept = '.opml,.xml,text/x-opml'; file.hidden = true;
	var withDone = false;
	function say(t, bad) { msg.hidden = !t; msg.textContent = t || ''; msg.classList.toggle('bad', !!bad); }
	function pick(completed) { withDone = completed; file.value = ''; file.click(); }
	function busy(on) { btn.disabled = more.disabled = on; btn.textContent = on ? 'Importing…' : 'Import an outline (OPML)'; }
	function run(f) {
		if (f.size > 10 * 1024 * 1024) { say('The file is larger than 10 MB.', true); return; }
		var completed = withDone;
		busy(true); say('');
		var rd = new FileReader();
		rd.onerror = function () { busy(false); say('The file could not be read.', true); };
		rd.onload = function () {
			var data = String(rd.result).split(',')[1] || '';
			api('POST', BP + 'import/opml', { name: f.name, data: data, completed: completed }, false, 180000).then(function (r) {
				busy(false);
				if (!r) return;
				var t = 'Imported ' + r.created + ' task' + (r.created === 1 ? '' : 's') + ' under "' + r.parent_title + '".';
				if (r.skipped_completed) t += ' ' + r.skipped_completed + ' completed item' + (r.skipped_completed === 1 ? ' was' : 's were') + ' left out.';
				if (r.done) t += ' ' + r.done + ' came in as done.';
				say(t);
				loadTodos().then(function () { renderTodos(); }); loadArchived(); pollRecents();
			}).catch(function (e) { busy(false); say(e.message, true); });
		};
		rd.readAsDataURL(f);
	}
	btn.addEventListener('click', function () { pick(false); });
	more.addEventListener('click', function (e) {
		e.stopPropagation();
		if (document.querySelector('.bp-pa-menu')) { document.querySelector('.bp-pa-menu')._off(); return; }
		paMenu(more, [['Include completed items', function () { pick(true); }]]);
	});
	file.addEventListener('change', function () { if (file.files && file.files[0]) run(file.files[0]); });
	box.appendChild(split); box.appendChild(file); box.appendChild(msg);
	return box;
}

// ⚙ MEMBERS (admin only; owner 2026-11-06, docs/design/tooling.md T4): the managed tools' site switches + mail gateway health, then one card per
// member (tier select, permission toggles, effective tools, usage, sandbox). Writes go to admin/members/<uid> and admin/tools/<tool>;
// each answer re-renders its part, errors toast. Tool permissions and tier changes apply at the member's NEXT sandbox start.
function membersBlock() {
	var box = el('div'), toolsHold = el('div'), memHold = el('div');
	box.appendChild(el('h3', 'bp-stg-gt', 'Tools, site-wide')); box.appendChild(toolsHold);
	box.appendChild(el('h3', 'bp-stg-gt', 'Members')); box.appendChild(memHold);
	var tiersList = [], permsList = []; // (the Claude Code card is under Settings > This site: claudeCodeCard)
	function pill(txt, cls) { return el('span', 'bp-usage-tier bp-adm-pill ' + (cls || ''), txt); }
	function paintTools(t) {
		tiersList = t.tiers || []; permsList = t.perms || [];
		toolsHold.innerHTML = '';
		var off = (t.disabled && t.disabled.effective) || [];
		t.registry.forEach(function (r) {
			var row = el('div', 'bp-adm-tool'), isOff = off.indexOf(r.name) >= 0, fromEnv = ((t.disabled && t.disabled.env) || []).indexOf(r.name) >= 0;
			var top = el('div', 'bp-adm-row');
			top.appendChild(el('strong', null, r.name)); top.appendChild(pill(r.kind + (r.variant ? '/' + r.variant : '')));
			top.appendChild(el('span', 'bp-adm-dim', 'on by default: ' + (r.tiers.join(', ') || 'none (grant only)')));
			var sw = el('button', 'bp-theme-mode bp-adm-sw' + (isOff ? '' : ' on'), isOff ? 'off site-wide' : 'on'); sw.type = 'button';
			sw.title = fromEnv ? 'Switched off by MAM_TOOLS_DISABLED (set in the server env; not changeable here)' : 'Site-wide switch: ' + (isOff ? 'turn the tool back on' : 'turn the tool off for everyone');
			sw.disabled = fromEnv;
			sw.addEventListener('click', function () {
				sw.disabled = true;
				api('POST', BP + 'admin/tools/' + r.name, { disabled: !isOff }).then(function (res) { paintTools(res); loadMembers(); }).catch(function (e) { sw.disabled = false; toast(e.message, true); });
			});
			top.appendChild(sw); row.appendChild(top);
			row.appendChild(el('div', 'bp-adm-dim', r.desc));
			toolsHold.appendChild(row);
		});
		var m = (t.gateways && t.gateways.mail) || {}, line = el('div', 'bp-adm-row');
		line.appendChild(el('strong', null, 'mail gateway'));
		if (m.ok === false) { line.appendChild(pill('unreachable', 'err')); line.appendChild(el('span', 'bp-adm-dim', m.reason || '')); }
		else {
			line.appendChild(pill(!m.enabled ? 'disabled' : m.reachable ? 'ok' : 'backend down', !m.enabled ? 'na' : m.reachable ? 'ok' : 'err'));
			line.appendChild(el('span', 'bp-adm-dim', 'backend ' + m.backend + ' · ' + (m.sentToday || 0) + ' sent today' + (m.lastError ? ' · last error: ' + m.lastError : '')));
		}
		toolsHold.appendChild(line);
	}
	function paintMember(m) {
		var card = el('div', 'bp-adm-member'), top = el('div', 'bp-adm-row');
		top.appendChild(el('strong', null, m.email)); if (m.name) top.appendChild(el('span', 'bp-adm-dim', m.name));
		top.appendChild(pill(['admin', 'operator'].filter(function (k) { return m.perms.indexOf(k) >= 0; }).join(' · ') || 'member', m.perms.indexOf('admin') >= 0 || m.perms.indexOf('operator') >= 0 ? 'ok' : '')); // kind: admin · operator · member
		if (!m.verified) top.appendChild(pill('unverified', 'warn'));
		if (m.sandbox) top.appendChild(pill('sandbox ' + m.sandbox.toLowerCase(), m.sandbox === 'RUNNING' ? 'ok' : ''));
		var sel = el('select', 'bp-adm-tier'); sel.title = 'Tier (limits and default tools); applies at the next sandbox start';
		tiersList.forEach(function (n) { var o = el('option', null, n); o.value = n; sel.appendChild(o); });
		sel.value = m.tier;
		sel.addEventListener('change', function () { save(m, { tier: sel.value }, sel); });
		top.appendChild(sel); card.appendChild(top);
		if (m.mailBlocked) top.appendChild(pill('mail suspended', 'err'));
		extAll('adminMemberColumns', m).forEach(function (cols) { [].concat(cols).forEach(function (c) { top.appendChild(pill(c.text, c.tone || '')); }); }); // a module's own facts about this member (hooks.adminMemberColumns)
		if (m.probationUntil && m.tools.indexOf('mail') >= 0) top.appendChild(pill('mail probation', 'warn'));
		card.appendChild(el('div', 'bp-adm-dim', 'tools: ' + (m.tools.join(', ') || 'none') + ' · image ' + m.variant));
		var u = Object.keys(m.usage || {}).map(function (k) { return k + ' ' + m.usage[k].today + ' today / ' + m.usage[k].week + ' 7d'; });
		if (u.length) card.appendChild(el('div', 'bp-adm-dim', 'usage: ' + u.join(' · ')));
		var chips = el('div', 'bp-adm-chips');
		permsList.slice().sort(function (a, b) { return (b.indexOf('tool_') === 0) - (a.indexOf('tool_') === 0) || (a < b ? -1 : 1); }).forEach(function (p) {
			var on = m.perms.indexOf(p) >= 0, c = el('button', 'bp-theme-mode bp-adm-perm' + (on ? ' on' : ''), p); c.type = 'button';
			var self = on && p === 'admin' && m.uid === BOOT.uid;
			c.disabled = self; c.title = self ? 'You cannot revoke your own admin permission' : (on ? 'Revoke ' : 'Grant ') + p;
			c.addEventListener('click', function () { save(m, on ? { revoke: [p] } : { grant: [p] }, c); });
			chips.appendChild(c);
		});
		card.appendChild(chips);
		if (m.probationUntil) card.appendChild(el('div', 'bp-adm-dim', 'mail: probation until ' + new Date(m.probationUntil * 1000).toISOString().slice(0, 10) + ' (no sends; an explicit tool_mail grant or unlimited_tools lifts it)'));
		var mb = el('button', 'bp-theme-mode bp-adm-perm' + (m.mailBlocked ? ' on' : ''), m.mailBlocked ? 'mail suspended (' + m.mailBlocked.feedback + ' ' + new Date(m.mailBlocked.at * 1000).toISOString().slice(0, 10) + '): clear' : 'suspend mail'); mb.type = 'button';
		mb.title = m.mailBlocked ? 'Clear the mail suspension (a bounce or complaint also revoked tool_mail: grant it again if wanted)' : 'Suspend this member\'s mail until you clear it';
		mb.addEventListener('click', function () { save(m, { mail_blocked: !m.mailBlocked }, mb); });
		chips.appendChild(mb);
		return card;
	}
	function save(m, body, ctl) {
		ctl.disabled = true;
		api('POST', BP + 'admin/members/' + m.uid, body).then(function () { return loadMembers(); }).catch(function (e) { toast(e.message, true); loadMembers(); });
	}
	function loadMembers() {
		return api('GET', BP + 'admin/members').then(function (rows) {
			memHold.innerHTML = '';
			rows.forEach(function (m) { memHold.appendChild(paintMember(m)); });
		}).catch(function (e) { toast(e.message, true); });
	}
	api('GET', BP + 'admin/tools').then(function (t) { paintTools(t); return loadMembers(); }).catch(function (e) { toolsHold.textContent = e.message; });
	return box;
}

// ⚙ WORKSPACE HOSTS (admin only): auto-scale on / off, the most hosts, the most spend a month (GET/POST admin/autoscale; in force at
// the next decision, no restart), and under them what the pool is doing: each host, the month's estimate, the one notice.
// The three controls are built once; a change repaints only the lines under them.
function autoscaleCard() {
	var card = el('div'), body = el('div', 'bp-adm-member'), row = el('div', 'bp-adm-row'), info = el('div', 'bp-adm-lines');
	card.appendChild(body); body.appendChild(row); body.appendChild(info);
	var cur = null;
	var sw = el('button', 'bp-theme-mode bp-adm-sw', 'auto-scale off'); sw.type = 'button'; sw.disabled = true;
	sw.title = 'On: a new member\u2019s workspace is placed on the host with the most room, and a host is added when all are full. Off: one host.';
	function field(label, title, step) {
		var l = el('label', 'bp-adm-num'), i = el('input'); i.type = 'number'; i.min = step === 1 ? '1' : '0'; i.step = String(step); i.disabled = true; i.title = title;
		l.appendChild(el('span', 'bp-adm-dim', label)); l.appendChild(i); row.appendChild(l);
		return i;
	}
	row.appendChild(sw);
	var hostsIn = field('most hosts', 'The pool never has more workspace hosts than this.', 1);
	var spendIn = field('most $ a month', 'A host is added or started only while the month\u2019s estimated cost of the workspace hosts stays under this. 0 = no ceiling set: nothing is added.', 0.01);
	function send(change) {
		sw.disabled = hostsIn.disabled = spendIn.disabled = true;
		api('POST', BP + 'admin/autoscale', change).then(paint).catch(function (e) { toast(e.message, true); load(); });
	}
	sw.addEventListener('click', function () { if (cur) send({ on: !cur.limits.on }); });
	function onNumber(input, key, whole) {
		input.addEventListener('change', function () {
			if (!cur) return;
			var v = Number(input.value);
			if (input.value === '' || !isFinite(v) || v < (whole ? 1 : 0) || (whole && v !== Math.floor(v))) { input.value = cur.limits[key]; return; }
			if (v === cur.limits[key]) return;
			var c = {}; c[key] = v; send(c);
		});
	}
	onNumber(hostsIn, 'hostsMax', true); onNumber(spendIn, 'spendMax', false);
	function paint(s) {
		cur = s;
		var l = s.limits;
		sw.disabled = hostsIn.disabled = spendIn.disabled = false;
		sw.textContent = l.on ? 'auto-scale on' : 'auto-scale off'; sw.classList.toggle('on', !!l.on);
		if (document.activeElement !== hostsIn) hostsIn.value = l.hostsMax;
		if (document.activeElement !== spendIn) spendIn.value = l.spendMax;
		info.innerHTML = '';
		if (s.notice) info.appendChild(el('div', 'bp-adm-bad', s.notice.text));
		if (l.on && !(l.spendMax > 0)) info.appendChild(el('div', 'bp-adm-dim', 'No spend ceiling is set: the pool adds no host. Set the most $ a month to let it grow.'));
		(s.hosts || []).forEach(function (h) {
			var state = h.power === 'always' ? 'always on' : h.power === 'up' ? 'running' : h.power === 'starting' ? 'starting' : h.power === 'down' ? 'stopped' : 'not seen yet';
			var room = h.running === null ? '' : ' \u00b7 ' + h.running + ' running' + (h.budgetMb ? ', ' + h.usedMb + ' of ' + h.budgetMb + ' MB' : '');
			info.appendChild(el('div', 'bp-adm-dim', 'host ' + h.id + ' \u00b7 ' + state + ' \u00b7 ' + h.members + (h.members === 1 ? ' member' : ' members') + room
				+ ' \u00b7 up ' + (h.upMin >= 120 ? Math.round(h.upMin / 60) + ' h' : h.upMin + ' min') + ' this month' + (h.candidate ? ' \u00b7 no member lives here: it can be removed' : '')));
		});
		var sp = s.spend;
		if (sp) info.appendChild(el('div', 'bp-adm-dim', sp.known
			? 'this month: about $' + sp.spent.toFixed(2) + ' so far, $' + sp.projected.toFixed(2) + ' if every host that is running stays on (the app\u2019s own estimate, not the bill)'
			: 'this month: no estimate, no price per host hour is set' + (l.spendMax > 0 ? ' \u2014 with a ceiling and no price no host is added' : '')));
	}
	function load() { api('GET', BP + 'admin/autoscale').then(paint).catch(function (e) { info.textContent = e.message; }); }
	load();
	return card;
}

// ⚙ CLAUDE CODE (admin only): the managed store's installed/latest version, last check, auto-upgrade switch, Upgrade now.
// Upgrades flip a shared read-only store, so running sessions are never touched; new claude processes pick the new version up.
function claudeCodeCard() {
	var card = el('div'), body = el('div', 'bp-adm-member'); // its group title, "Claude Code", is Settings' (stgSite)
	card.appendChild(body);
	var timers = []; // refreshes after an upgrade (3 s, 30 s) while the card is still open
	var sandbox = null; // GET admin/claude carries the host's sandbox images; the POSTs answer with the store status alone
	function paint(s) {
		body.innerHTML = '';
		if (s && s.sandbox) sandbox = s.sandbox;
		if (sandbox) { // the images members' sandboxes start from: a missing one blocks every start (2026-11-08: a host prune ate it)
			var miss = sandbox.missing || [];
			if (miss.length) body.appendChild(el('div', 'bp-adm-row bp-adm-bad', 'sandbox image MISSING on the docker host: ' + miss.join(', ') + ' — no member can start a sandbox. Rebuild it (deploy/build.sh) or point MAM_SANDBOX_IMAGE at an image the host has.'));
			else body.appendChild(el('div', 'bp-adm-dim', 'sandbox image' + (sandbox.images.length > 1 ? 's ' : ' ') + sandbox.images.map(function (i) { return i.name + (i.present === null ? ' (unverified)' : ''); }).join(', ') + ' · present'));
		}
		if (!s || !s.enabled) { body.appendChild(el('div', 'bp-adm-dim', 'store off (MAM_CLAUDE_STORE unset): sandboxes use the version baked into the image')); return; }
		var top = el('div', 'bp-adm-row');
		top.appendChild(el('strong', null, 'installed ' + (s.installed || 'none')));
		top.appendChild(el('span', 'bp-adm-dim', 'latest ' + (s.latest || 'unknown') + (s.busy ? ' · installing…' : '')));
		body.appendChild(top);
		var lc = s.lastCheck;
		if (lc) body.appendChild(el('div', 'bp-adm-dim', 'last check ' + new Date(lc.at * 1000).toLocaleString() + (lc.error ? ' · ' + lc.error : ' · ok')));
		var row = el('div', 'bp-adm-row');
		var sw = el('button', 'bp-theme-mode bp-adm-sw' + (s.auto ? ' on' : ''), s.auto ? 'auto-upgrade on' : 'auto-upgrade off'); sw.type = 'button';
		sw.title = 'Install new Claude Code versions automatically (running sessions are not interrupted)';
		sw.addEventListener('click', function () {
			sw.disabled = true;
			api('POST', BP + 'admin/claude/auto', { on: !s.auto }).then(paint).catch(function (e) { toast(e.message, true); load(); });
		});
		var up = el('button', 'bp-ask-btn', 'Upgrade now'); up.type = 'button'; up.disabled = !!s.busy;
		up.addEventListener('click', function () {
			up.disabled = true;
			api('POST', BP + 'admin/claude/upgrade', {}).then(function (r) { paint(r.status); }).catch(function (e) { toast(e.message, true); load(); });
			timers.push(setTimeout(load, 3000), setTimeout(load, 30000));
		});
		row.appendChild(sw); row.appendChild(up); body.appendChild(row);
	}
	function load() { if (!card.isConnected && timers.length) return; // the settings modal closed
		api('GET', BP + 'admin/claude').then(paint).catch(function (e) { body.textContent = e.message; }); }
	load();
	return card;
}

// ⚙ MODELS (docs/design/connect-model.md; owner 2026-12-07: member scope, so it lives in the member's settings, not a project's):
// the model servers the member runs themselves; each model found joins the model list of every project.
function modelsAccountBlock() {
	var box = el('div'), conns = []; // its title and sentence are Settings' group (stgClaude)
	var list = el('div', 'bp-pc-list'); box.appendChild(list);
	var add = el('button', 'bp-ask-btn bp-pc-add', 'Connect a model'); add.type = 'button'; box.appendChild(add);
	function set(l) { conns = l; paint(); }
	function paint() {
		list.innerHTML = '';
		conns.forEach(function (c) {
			var on = c.state === 'connected', row = el('div', 'bp-pc-row'), lab = el('div', 'bp-pc-use');
			lab.appendChild(el('span', 'bp-pc-name', c.name));
			lab.appendChild(el('span', 'bp-pc-what', (c.models || []).map(function (m) { return m.id; }).join(', ') || 'no models found'));
			row.appendChild(lab);
			var st = el('span', 'bp-pc-state' + (on ? ' on' : '')); st.appendChild(el('span', 'bp-pc-dot')); st.appendChild(document.createTextNode(on ? 'connected' : 'asleep or off')); row.appendChild(st);
			var rf = el('button', 'pm-act', 'Refresh'); rf.type = 'button'; rf.title = 'Look for the models on ' + c.name + ' again';
			rf.addEventListener('click', function () {
				rf.disabled = true;
				api('POST', BP + 'connect/model/refresh', { id: c.id }).then(function (r) { if (r && r.probe_error) toast(r.probe_error, true); return loadOpenModels(); }).then(set, function (e) { rf.disabled = false; toast(e.message, true); });
			});
			row.appendChild(rf);
			var rm = el('button', 'pm-act danger', 'Remove'); rm.type = 'button'; rm.title = 'Disconnect ' + c.name;
			rm.addEventListener('click', function () {
				bpConfirm('Disconnect ' + c.name + ' from ' + BRAND_SLUG + '?', { title: 'Disconnect', okLabel: 'Disconnect', danger: true }).then(function (ok) {
					if (!ok) return;
					api('POST', BP + 'connect/model/remove', { id: c.id }).then(loadOpenModels).then(set, function (e) { toast(e.message, true); });
				});
			});
			row.appendChild(rm); list.appendChild(row);
		});
	}
	add.addEventListener('click', function () {
		add.disabled = true;
		api('GET', BP + 'connect/machines').then(function (r) { return r.machines || []; }, function () { return []; }).then(function (ms) {
			add.disabled = false; showConnectModel(ms, conns, set);
		});
	});
	loadOpenModels().then(set, function () { /* the section stays empty */ });
	return box;
}

// ⚙ CLAUDE: connection state + Log out of Claude, a separate act from the app's log out (owner, 2026-10-30: the app sign-out
// protects the app while sessions keep running). The button first surveys the sandbox (claw/sandbox/claude/sessions: terminal
// sessions running Claude + busy chat turns) and only then offers the real sign-out, with a red warning when anything is live.
// One row in a Settings card (Claude > Claude account): the state as its value, Log out of Claude or Connect Claude; the survey
// and the confirm open under the row. onState() repaints the rail's "Connected" / "Not connected".
function claudeAccountBlock(card, onState) {
	var r = stgRow(card, 'Claude account', 'Your chats and terminal sessions run on your own Claude login.', 'claude login sign out connect');
	function say() { r.val(claudeLoggedIn === true ? 'Connected' : claudeLoggedIn === false ? 'Not connected' : '', claudeLoggedIn === true ? 'ok' : 'bad'); if (onState) onState(); }
	say();
	var btn = el('button', 'bp-ask-btn', 'Log out of Claude'); btn.type = 'button';
	var conn = el('button', 'bp-ask-btn', 'Connect Claude'); conn.type = 'button';
	conn.addEventListener('click', function () { needClaude(); });
	r.ctl.appendChild(btn); r.ctl.appendChild(conn);
	var confirmBox = el('div', 'bp-claude-out bp-stg-under'); confirmBox.style.display = 'none'; card.appendChild(confirmBox);
	function paint() { btn.style.display = claudeLoggedIn === false ? 'none' : ''; conn.style.display = claudeLoggedIn === false ? '' : 'none'; }
	paint();
	pollClaude().then(function () { say(); paint(); }).catch(function () {});
	btn.addEventListener('click', function () {
		btn.disabled = true; confirmBox.style.display = ''; confirmBox.innerHTML = ''; confirmBox.appendChild(el('div', 'bp-wiz-note', 'Checking your workspace for running Claude sessions…'));
		api('GET', BP + 'claw/sandbox/claude/sessions').then(function (r) {
			confirmBox.innerHTML = '';
			var ss = (r && r.sessions) || [], busy = (r && r.chats_busy) || 0;
			if (ss.length || busy) {
				var w = el('div', 'bp-claude-warn');
				var act = ss.filter(function (x) { return x.state === 'working' || x.state === 'asking'; }).length;
				w.appendChild(el('strong', null, (ss.length ? ss.length + ' terminal session' + (ss.length === 1 ? ' is' : 's are') + ' running Claude' : '') + (ss.length && busy ? ', and ' : '') + (busy ? busy + ' chat repl' + (busy === 1 ? 'y is' : 'ies are') + ' in progress' : '') + (act ? ' (' + act + ' busy right now)' : '') + '.'));
				if (ss.length) {
					var ul = el('ul');
					ss.forEach(function (x) { ul.appendChild(el('li', null, (x.project ? projectNameFor(x.project) : '') + (x.state === 'working' ? ' — working' : x.state === 'asking' ? ' — waiting for you' : x.state === 'answered' ? ' — answered, waiting for you' : x.state === 'idle' ? ' — idle' : ''))); });
					w.appendChild(ul);
				}
				w.appendChild(el('div', null, 'Logging out of Claude removes the login they run on: chat replies stop now, and terminal sessions fail when their login next refreshes. Finish or close them first if you need them.'));
				if (r && r.exact === false) w.appendChild(el('div', null, '(Could not list sessions exactly; some of these may have ended.)'));
				confirmBox.appendChild(w);
			} else {
				confirmBox.appendChild(el('div', 'bp-wiz-note', r && r.running ? 'No Claude sessions are running.' : 'Your workspace is stopped, so nothing is running. The sign-out finishes the next time it starts.'));
			}
			var go = el('button', 'bp-ask-btn bp-ask-ok danger', 'Log out of Claude'), no = el('button', 'bp-ask-btn', 'Cancel');
			go.type = no.type = 'button';
			var acts = el('div', 'bp-settings-gh'); acts.appendChild(go); acts.appendChild(no); confirmBox.appendChild(acts);
			no.addEventListener('click', function () { confirmBox.style.display = 'none'; btn.disabled = false; });
			go.addEventListener('click', function () {
				go.disabled = no.disabled = true;
				api('POST', BP + 'claw/sandbox/claude/logout', {}).then(function (res) {
					set_claudeLoggedIn(false); confirmBox.style.display = 'none'; btn.disabled = false;
					say(); paint();
					toast(res && res.pending ? 'Logged out of Claude (finishes when your workspace next starts)' : 'Logged out of Claude');
				}).catch(function (e) { go.disabled = no.disabled = false; toast(e.message, true); });
			});
		}).catch(function (e) { confirmBox.style.display = 'none'; btn.disabled = false; toast(e.message, true); });
	});
}

function paSize(n) { return n >= 1073741824 ? (n / 1073741824).toFixed(1) + ' GB' : n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'; }
// Settings > Your data > Project archives: a row per pack (the project's name, its date and size), Restore, Download and Delete (asks first:
// a pack cannot be brought back). The rail's state for Your data is "N archived". Rows are Settings rows (stgRow, findable by the search).
export function renderProjArchives() {
	var list = state.projArchives, st = document.getElementById('bp-stg-st-data');
	if (st) st.textContent = list && list.length ? list.length + ' archived' : '';
	var box = document.getElementById('bp-proj-archives'); if (!box) return;
	box.innerHTML = '';
	if (!list || !list.length) {
		var em = el('div', 'bp-pa-empty bp-stg-f', list ? 'No archived projects. Archive project, in a project\u2019s settings, puts one here.' : 'Loading…');
		em._stgWords = 'project archives restore download'; box.appendChild(em); return;
	}
	list.forEach(function (a) {
		var busy = a.state !== 'ready', label = a.title || a.project || a.name;
		var when = new Date(a.mtime * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
		var r = stgRow(box, label, busy ? (a.state === 'packing' ? 'Archiving…' : 'Restoring…') : when + (a.size ? ' \u00b7 ' + paSize(a.size) : ''), 'project archive restore download delete');
		r.node.classList.add('bp-pa-row'); r.name.title = a.name;
		if (busy) return;
		function btn(t, cls, fn) { var b = el('button', 'bp-ask-btn' + (cls ? ' ' + cls : ''), t); b.type = 'button'; b.setAttribute('aria-label', t + ' the archive of ' + label); b.addEventListener('click', fn); r.ctl.appendChild(b); return b; }
		btn('Restore', '', function () {
			api('POST', BP + 'projects/archives/restore', { name: a.name }).then(function () { toast('restoring ' + label + '…'); loadProjArchives(); }, function (e2) { toast(e2.message, true); });
		});
		btn('Download', '', function () { var l = document.createElement('a'); l.href = BP + 'projects/archives/file?name=' + encodeURIComponent(a.name); l.download = a.name; document.body.appendChild(l); l.click(); l.remove(); });
		btn('Delete', 'bp-stg-danger', function () {
			bpConfirm('Delete the archive of ' + label + ' (' + when + (a.size ? ', ' + paSize(a.size) : '') + ')? The file is removed for good; the project cannot be restored afterwards.', { okLabel: 'Delete', danger: true }).then(function (ok) {
				if (!ok) return;
				api('POST', BP + 'projects/archives/delete', { name: a.name }).then(function () { toast('archive deleted'); loadProjArchives(); }, function (e2) { toast(e2.message, true); });
			});
		});
	});
	var fd = document.querySelector('.bp-stg-find'); if (fd && fd.value) fd.dispatchEvent(new Event('input')); // a search that is showing keeps filtering the new rows
}
// FAQ (⚙ Settings > Help; owner 2026-11-21: started small, documentation is added here as needed). [question, answer].
var FAQ = [
	['What is ' + BRAND + '?', 'A journal with a page for every day, tasks that each carry their own AI chat, and projects with a terminal where Claude Code works in your own private workspace.'],
	['Whose Claude account does it use?', 'Yours. The chat and every terminal run on your own Claude account (Pro or Max), signed in once inside your workspace. We never see or store your Claude credentials.'],
	['How do I start a task?', 'Press + next to Ask. Speak it with Ask, or type a title and, if you like, a question for the AI. Every new task opens with the answer on its way: a title alone is asked as the question.'],
	['How do I add an event?', 'Press + next to Ask, write what it is, press Set date/time, choose a day, enter a start time and press Set date and time. A day without a start time makes a task on that day. For an all-day event, press + in the calendar.'],
	['How do I start a project?', 'Press New Task (next to Ask) and give it a title. A task becomes a project with its own folder when you open a terminal in it or attach a file. To start from a project you already have, tick "Clone from a repository" in the same dialog and paste its clone address.'],
	['How do I change the colours?', 'Open ⚙ Settings > General. "Clock" follows the time of day; Dark, Light and System let you pick a palette yourself.'],
	['Can a session work on my own computer?', 'Yes. Open a project\u2019s settings, press Connect a computer, choose Windows, Mac or Linux, and paste the line it shows on that computer. From then on a session in that project can run commands and edit files there.', 'connect'],
	['How do I connect a computer to a project?', 'When you create a project, the last page offers Connect a computer. You can also do it later in the project\u2019s settings. Press Connect a computer, choose Windows, Mac or Linux, paste the line it shows on that computer, and it is ready for that project.', 'connect'],
	['How do I sync a project with another repository?', 'When you create a project, the last page offers Sync with another repository. Paste its clone address, add the access key shown there to your git host, press Test access, then Link. An empty repository gets your project pushed to it. One that already has history is linked but left alone, so pull it from a session. You can also do this later by setting the clone remote in the project\u2019s settings.'],
	['How do I run something on a schedule?', 'Open a session in a project and ask in plain words, for example "run the report script every weekday at 7am". Claude sets it up, and it runs even while you are away. To have Claude itself do the work each time, ask for a scheduled prompt, for example "every Friday at 5, summarize this week\u2019s commits". A prompt uses your Claude account on every run, so a plain script is cheaper when it can do the job.'],
	['How do I schedule something from a task?', 'Ask in the task\u2019s chat, for example "check this every Monday at 9 and add a note". At those times the question is asked in that chat and the answer lands there, marked Scheduled. When the task is done or archived its scheduled jobs stop.'],
	['Where do I see my scheduled jobs?', 'Press a calendar button. The one beside the search icon opens your calendar with every task, event and scheduled job. The one in a project\u2019s or a task\u2019s bottom bar opens it for just that one. Press a job to change when it runs, switch it off, run it now or remove it.'],
	['A terminal would not start: "Not enough free memory"', 'Your workspace is running as many sessions as its memory allows. Stop one you are not using with 🛑, then start the new one.'],
	['Where is the intro again?', 'Sign out and it shows again on the welcome page.']
];
function showFaq() {
	if (document.querySelector('.bp-faq')) return;
	var ov = el('div', 'bp-modal-ov'), modal = el('div', 'bp-modal bp-ask bp-faq');
	var head = el('div', 'bp-modal-head'); head.appendChild(el('span', 'bp-modal-title', 'FAQ'));
	var x = el('button', 'bp-modal-x', '✕'); x.type = 'button'; head.appendChild(x); modal.appendChild(head);
	var body = el('div', 'bp-faq-body');
	FAQ.forEach(function (f) {
		if (f[2] === 'connect' && !BOOT.connect) return;
		var d = el('details', 'bp-faq-item'); d.appendChild(el('summary', 'bp-faq-q', f[0])); d.appendChild(el('div', 'bp-faq-a', f[1])); body.appendChild(d);
	});
	modal.appendChild(body);
	function close() { document.removeEventListener('keydown', onKey, true); ov.remove(); }
	function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }
	x.addEventListener('click', close); ov.addEventListener('mousedown', function (e) { if (e.target === ov) close(); });
	document.addEventListener('keydown', onKey, true);
	ov.appendChild(modal); document.body.appendChild(ov);
}
