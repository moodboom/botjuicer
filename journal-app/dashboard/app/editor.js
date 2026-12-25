import { el } from './core.js';
import { bpOverflow, bpPrompt } from './ui.js';
import { undoFlush, undoSync, undoWire } from './undo.js';
import { adminPostLink, wlFollow, wlWireRte } from './links.js';
import { maxBtn } from './panes.js';
// ---- rich editor (self-contained contentEditable — no external scripts) --
// Stored todo / journal HTML is cleaned before it becomes innerHTML (launch readiness
// 2026-12-13, finding 8): an allow-list over an INERT parse (DOMParser: no script runs,
// no image loads). Kept: the markup the editor, paste, the wikilink palette, the OPML
// import and chat copy-to-body produce (p/br/div/span, b/i/u/s, lists, headings, code/pre,
// tables, a, img, font, blockquote, hr) with their harmless attributes (class, style minus
// position/url(), title, data-bp-* wikilink keys, href, src, alt, sizes, spans). Dropped
// with their content: script/style/iframe/object/embed/form and other active or foreign
// (svg/math) elements. Any other tag is unwrapped (its text stays). Every on* attribute,
// id/name (DOM clobbering) and any URL that is not http(s)/mailto/tel/relative goes;
// img src may also be data:image/ or blob:.
var CLEAN_KEEP = {};
('a abbr address article aside b bdi bdo big blockquote br caption center cite code col colgroup dd del details dfn div dl dt em ' +
	'figcaption figure font footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li main mark nav ol p pre q rp rt ruby s samp section ' +
	'small span strike strong sub summary sup table tbody td tfoot th thead time tr tt u ul var wbr').split(' ').forEach(function (t) { CLEAN_KEEP[t] = 1; });
var CLEAN_DROP = /^(script|style|iframe|frame|frameset|object|embed|applet|form|input|button|textarea|select|option|optgroup|datalist|link|meta|base|noscript|noembed|noframes|template|svg|math|title|head|audio|video|source|track|picture|canvas|portal|param|dialog|xmp|plaintext|listing|slot|marquee)$/;
var CLEAN_ATTR_ANY = { 'class': 1, title: 1, style: 1, dir: 1, lang: 1, align: 1, 'data-bp-link': 1, 'data-bp-type': 1, 'data-bp-proj': 1, 'data-bp-new': 1 };
var CLEAN_ATTR_TAG = {
	a: { href: 1, target: 1, rel: 1 }, img: { src: 1, alt: 1, width: 1, height: 1 }, td: { colspan: 1, rowspan: 1, valign: 1 },
	th: { colspan: 1, rowspan: 1, valign: 1, scope: 1 }, ol: { start: 1, type: 1, reversed: 1 }, li: { value: 1 }, font: { color: 1, face: 1, size: 1 },
	col: { span: 1 }, colgroup: { span: 1 }, time: { datetime: 1 }, details: { open: 1 }
};
function cleanUrl(v, img) {
	var u = String(v || '').replace(/[\x00-\x20\x7f]+/g, '').toLowerCase();
	if (!/^[a-z][a-z0-9+.-]*:/.test(u)) return true; // relative, #anchor, //host (inherits https)
	if (/^(https?|mailto|tel):/.test(u)) return true;
	return !!img && /^(data:image\/|blob:)/.test(u);
}
function cleanStyle(v) {
	var all = String(v || '').split(';'), kept = all.filter(function (d) {
		var x = d.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\\/g, '').toLowerCase();
		return x.trim() && !/url\s*\(|expression|javascript:|@import|behavior|-moz-binding/.test(x) && !/^\s*position\s*:/.test(x);
	});
	return kept.length === all.filter(function (x) { return x.trim(); }).length ? String(v) : kept.join(';').trim(); // untouched unless a declaration went
}
function cleanHtml(html) {
	var doc;
	try { doc = new DOMParser().parseFromString('<!DOCTYPE html><html><body>' + String(html || ''), 'text/html'); } catch (e) { return ''; }
	(function walk(parent) {
		var n = parent.firstChild;
		while (n) {
			var next = n.nextSibling;
			if (n.nodeType === 1) {
				var tag = n.nodeName.toLowerCase();
				if (CLEAN_DROP.test(tag) || n.namespaceURI !== 'http://www.w3.org/1999/xhtml') { parent.removeChild(n); }
				else if (!CLEAN_KEEP[tag]) { // unknown tag: keep its children in its place
					walk(n);
					while (n.firstChild) parent.insertBefore(n.firstChild, n);
					parent.removeChild(n);
				} else {
					var keepA = CLEAN_ATTR_TAG[tag] || {};
					Array.prototype.slice.call(n.attributes).forEach(function (at) {
						var k = at.name.toLowerCase(), ok = CLEAN_ATTR_ANY[k] || keepA[k];
						if (ok && (k === 'href' || k === 'src')) ok = cleanUrl(at.value, k === 'src');
						if (ok && k === 'style') { var st = cleanStyle(at.value); if (st !== at.value) { if (st) n.setAttribute('style', st); else n.removeAttribute('style'); } return; }
						if (!ok) n.removeAttribute(at.name);
					});
					walk(n);
				}
			} else if (n.nodeType !== 3) parent.removeChild(n); // comments, processing instructions
			n = next;
		}
	})(doc.body);
	return doc.body.innerHTML;
}
export function toHtml(s) {
	s = s || ''; if (/<\/?[a-z][^>]*>|<!--/i.test(s)) return cleanHtml(s); // markup; a bare '<' in plain text is escaped below
	s = s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
	return s.split(/\n{2,}/).map(function (p) { return '<p>' + p.replace(/\n/g, '<br>') + '</p>'; }).join('');
}
// Rich-text todo body → plain text, preserving line breaks, for a ToDo.txt seed.
export function htmlToText(html) {
	// an inert parse: a detached div in this document would still load <img onerror> from stored HTML
	var d = new DOMParser().parseFromString('<!DOCTYPE html><body>' + (html || '').replace(/<\/(p|div|li|h[1-6])>/gi, '\n').replace(/<br\s*\/?>(?!$)/gi, '\n'), 'text/html').body;
	return (d.textContent || '').replace(/ /g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
var RTE_CMDS = [
	{ cmd: 'bold', label: 'B', cls: 'rte-b' },
	{ cmd: 'italic', label: 'I', cls: 'rte-i' },
	{ cmd: 'insertUnorderedList', label: '• List' },
	{ cmd: 'insertOrderedList', label: '1. List' },
	{ cmd: 'createLink', label: 'Link' },
	// Manual wikilink entry — the phone-friendly way in ([[ needs the symbols
	// keyboard twice on mobile). With text selected it becomes "link this phrase".
	{ cmd: 'wikilink', label: '[[…]]', cls: 'rte-wl' }
];
function rteExec(cmd) {
	if (cmd === 'wikilink') {
		var b = document.activeElement;
		if (!b || !b.classList || !b.classList.contains('bp-rte-body')) return;
		var st = '';
		try { st = String(window.getSelection()).replace(/[\[\]\n]/g, ' ').replace(/\s+/g, ' ').trim(); } catch (e) {}
		// Replaces the selection (if any) with "[[<selection>" — the input event
		// this fires opens the palette pre-filtered to that phrase; Enter swaps it
		// for the real link, Esc leaves the literal text (Ctrl/Cmd+Z undoes).
		document.execCommand('insertText', false, '[[' + st);
		return;
	}
	if (cmd === 'createLink') {
		var sel = window.getSelection && window.getSelection().rangeCount ? window.getSelection().getRangeAt(0) : null;
		bpPrompt('Link URL:', 'https://', { title: 'Insert link' }).then(function (url) {
			if (!url) return;
			if (sel && window.getSelection) { var s = window.getSelection(); s.removeAllRanges(); s.addRange(sel); } // modal stole focus → restore selection
			document.execCommand('createLink', false, url);
		});
	} else {
		document.execCommand(cmd, false, null);
	}
}
// Toolbar + contentEditable body (id = the editor id). Same-origin, inlined —
// nothing for a content blocker (Brave/uBlock) to block; works everywhere.
// opts.history: a function that opens the item's History panel (the toolbar then has a History button).
export function buildRTE(id, html, opts) {
	opts = opts || {};
	var wrap = el('div', 'bp-rte');
	var tb = el('div', 'bp-rte-toolbar');
	RTE_CMDS.forEach(function (c) {
		var b = el('button', 'rte-btn' + (c.cls ? ' ' + c.cls : ''), c.label); b.type = 'button'; b.title = c.cmd;
		b.addEventListener('mousedown', function (e) { e.preventDefault(); }); // keep selection
		b.addEventListener('click', function () {
			var body = document.getElementById(id); if (body) body.focus();
			if (body && body._undo) undoFlush(body._undo); // the state before the action (the input event takes the one after)
			rteExec(c.cmd);
			if (body && body._undo) undoFlush(body._undo);
		});
		tb.appendChild(b);
	});
	if (opts.history) {
		var hb = el('button', 'rte-btn rte-hist', 'History'); hb.type = 'button'; hb.title = 'Earlier versions of this text';
		hb.addEventListener('mousedown', function (e) { e.preventDefault(); });
		hb.addEventListener('click', function () { opts.history(); });
		tb.appendChild(hb);
	}
	tb.appendChild(maxBtn()); // ⤢ (only shows inside a .td-split pane)
	bpOverflow(tb, 'rte-btn');
	wrap.appendChild(tb);
	var body = el('div', 'bp-rte-body'); body.id = id; body.contentEditable = 'true';
	body.innerHTML = toHtml(html || '');
	// In a contenteditable a link click just places the caret; open it instead.
	// Wikilinks (data-bp-* anchors) navigate IN-APP; everything else new-tabs.
	body.addEventListener('click', function (e) {
		var a = e.target.closest && e.target.closest('a');
		if (a && a.classList.contains('bp-wikilink')) { e.preventDefault(); wlFollow(a); return; }
		if (a && a.href && adminPostLink(a.href)) { e.preventDefault(); return; }
		if (a && a.href) { e.preventDefault(); window.open(a.href, '_blank', 'noopener'); }
	});
	wlWireRte(body); // [[ autocomplete palette + keyboard nav (wikilinks)
	undoWire(body); // the item's undo history (undoAttach gives it its key once the view knows it)
	body.addEventListener('keydown', function (e) {
		if ((e.ctrlKey || e.metaKey) && e.keyCode === 13) { // Ctrl/Cmd+Enter saves
			e.preventDefault(); if (opts.save) opts.save(); // the view's own save-now (what its 💾 button does)
		}
	});
	wrap.appendChild(body);
	return wrap;
}
// Save-button success feedback (all panes): swap 💾 → green ✓ for .3s, then hide —
// no "saved" text. The input handlers call unflashSave() so typing during the
// flash restores a visible 💾 instead of a stale timer hiding a dirty button.
export function flashSave(btn) {
	if (!btn) return;
	clearTimeout(btn._flashT);
	btn.textContent = '✓'; btn.classList.add('save-ok'); btn.style.display = '';
	btn._flashT = setTimeout(function () { btn.style.display = 'none'; unflashSave(btn); }, 300);
}
export function unflashSave(btn) { if (!btn) return; clearTimeout(btn._flashT); btn.textContent = '💾'; btn.classList.remove('save-ok'); }
export function hideSave(btn) { if (!btn) return; unflashSave(btn); btn.style.display = 'none'; }
export function getEditor(id) { var e = document.getElementById(id); return e ? e.innerHTML : ''; }
// A programmatic replacement under the editor (cross-tab sync, a 409 adopt, the chat's note, a line logged into the day): the text
// changed elsewhere, so the item's undo history no longer leads to it and starts fresh from the new text (undoSync). The replaced text
// is not lost: it is a saved version (History).
export function setEditor(id, html) {
	var e = document.getElementById(id); if (!e) return;
	e.innerHTML = html;
	if (e._undo) undoSync(e._undo);
}
export function teardownEditors() {} // contentEditable: nothing to tear down
