/* welcome.js: the welcome scene and the intro texts, shared by the SPA's first-run wizard (app.js) and the public welcome page
   (server/pages/welcome.js). Plain ES5, one global: BPWelcome. Needs the wizard styles of app.css (.bp-wiz-*) and, for the
   mascot, mascot.js loaded first (BPMascot is optional: without it the scene shows no mascot). */
(function () {
	'use strict';
	function el(tag, cls, text) {
		var e = document.createElement(tag);
		if (cls) e.className = cls;
		if (text != null) e.textContent = text;
		return e;
	}
	var WORDS = [['Welcome', 'en'], ['Bienvenido', 'es'], ['Bienvenue', 'fr'], ['Willkommen', 'de'], ['Benvenuto', 'it'], ['Bem-vindo', 'pt'], ['Welkom', 'nl'], ['Välkommen', 'sv'], ['Witamy', 'pl'], ['Добро пожаловать', 'ru'], ['ようこそ', 'ja'], ['欢迎', 'zh'], ['환영합니다', 'ko'], ['स्वागत है', 'hi'], ['مرحباً', 'ar'], ['Hoş geldiniz', 'tr']];
	var INTRO = {
		heading: 'The context-optimized AI harness for productive people.',
		cards: [['Journal', 'A page for every day. Write, link, and find things again with dynamic links and a graph.'],
			['Keep chats on track', 'Extract important notes from your chats and control the context.'],
			['Projects and a terminal', 'Your project files, your steps, and Claude Code running in your own sandbox.']]
	};

	// The brand wordmark: the idea of an ASCII-art logo (hollow block letters drawn only by their outline, light
	// blue on dark), made sleek: a 5x7 block alphabet, each letter's outline traced as one thin rounded line. Drawn from the brand TEXT, so
	// every deploy's name gets the same mark (BOTJUICER, ANY OTHER NAME). Pure: text -> an <svg> string; no font, no image file.
	var BP_GLYPHS = { // 5x7 block letters; every letter is ONE piece (cells joined edge to edge, never only corner to corner), so its outline is one line
		'A': '11111 10001 10001 11111 10001 10001 10001'.split(' '),
		'B': '11110 10010 10010 11111 10001 10001 11111'.split(' '),
		'C': '11111 10000 10000 10000 10000 10000 11111'.split(' '),
		'D': '11110 10011 10001 10001 10001 10011 11110'.split(' '),
		'E': '11111 10000 10000 11110 10000 10000 11111'.split(' '),
		'F': '11111 10000 10000 11110 10000 10000 10000'.split(' '),
		'G': '11111 10000 10000 10111 10001 10001 11111'.split(' '),
		'H': '10001 10001 10001 11111 10001 10001 10001'.split(' '),
		'I': '111 010 010 010 010 010 111'.split(' '),
		'J': '00111 00001 00001 00001 10001 10001 11111'.split(' '),
		'K': '10001 10011 10110 11100 10110 10011 10001'.split(' '),
		'L': '10000 10000 10000 10000 10000 10000 11111'.split(' '),
		'M': '10001 11011 11111 10101 10001 10001 10001'.split(' '),
		'N': '10001 11001 11101 10111 10011 10001 10001'.split(' '),
		'O': '11111 10001 10001 10001 10001 10001 11111'.split(' '),
		'P': '11111 10001 10001 11111 10000 10000 10000'.split(' '),
		'Q': '11111 10001 10001 10001 10101 10011 11111'.split(' '),
		'R': '11111 10001 10001 11111 10110 10011 10001'.split(' '),
		'S': '11111 10000 10000 11111 00001 00001 11111'.split(' '),
		'T': '11111 00100 00100 00100 00100 00100 00100'.split(' '),
		'U': '10001 10001 10001 10001 10001 10001 11111'.split(' '),
		'V': '10001 10001 10001 10001 11011 01110 00100'.split(' '),
		'W': '10001 10001 10001 10101 11111 11011 10001'.split(' '),
		'X': '10001 11011 01110 00100 01110 11011 10001'.split(' '),
		'Y': '10001 11011 01110 00100 00100 00100 00100'.split(' '),
		'Z': '11111 00011 00110 01100 11000 10000 11111'.split(' '),
		'0': '11111 10001 10001 10001 10001 10001 11111'.split(' '),
		'1': '110 010 010 010 010 010 111'.split(' '),
		'2': '11111 00001 00001 11111 10000 10000 11111'.split(' '),
		'3': '11111 00001 00001 01111 00001 00001 11111'.split(' '),
		'4': '10001 10001 10001 11111 00001 00001 00001'.split(' '),
		'5': '11111 10000 10000 11111 00001 00001 11111'.split(' '),
		'6': '11111 10000 10000 11111 10001 10001 11111'.split(' '),
		'7': '11111 00001 00001 00001 00001 00001 00001'.split(' '),
		'8': '11111 10001 10001 11111 10001 10001 11111'.split(' '),
		'9': '11111 10001 10001 11111 00001 00001 11111'.split(' '),
		'-': '000 000 000 111 000 000 000'.split(' '),
		'.': '0 0 0 0 0 0 1'.split(' ')
	};
	function bpWordmark(text, opts) {
		opts = opts || {};
		var C = opts.cell || 10, R = opts.radius == null ? 3.5 : opts.radius, SW = opts.stroke || 1.6, PAD = 6;
		var chars = String(text || '').toUpperCase().split(''), cols = [], x = 0, i, r, c;
		// one big bitmap: letters side by side, 1 empty column between letters, 3 for a space
		var rows = ['', '', '', '', '', '', ''];
		chars.forEach(function (ch, n) {
			var g = BP_GLYPHS[ch];
			if (ch === ' ' || !g) { for (r = 0; r < 7; r++) rows[r] += '00'; return; }
			for (r = 0; r < 7; r++) rows[r] += g[r] + (n < chars.length - 1 ? '0' : '');
		});
		var W = rows[0].length, H = 7;
		function on(cc, rr) { return rr >= 0 && rr < H && cc >= 0 && cc < W && rows[rr].charAt(cc) === '1'; }
		// boundary edges, directed so the filled cell is on the right hand (clockwise loops round the outside)
		var next = {};
		function add(x1, y1, x2, y2) { var k = x1 + ',' + y1; (next[k] = next[k] || []).push([x2, y2]); }
		for (r = 0; r < H; r++) for (c = 0; c < W; c++) {
			if (!on(c, r)) continue;
			if (!on(c, r - 1)) add(c, r, c + 1, r);
			if (!on(c + 1, r)) add(c + 1, r, c + 1, r + 1);
			if (!on(c, r + 1)) add(c + 1, r + 1, c, r + 1);
			if (!on(c - 1, r)) add(c, r + 1, c, r);
		}
		var d = '';
		Object.keys(next).forEach(function (k0) {
			while (next[k0] && next[k0].length) {
				var pts = [], k = k0, p = k0.split(',').map(Number), prev = null;
				for (;;) {
					var outs = next[k]; if (!outs || !outs.length) break;
					var q = outs.shift();
					// at a corner where two cells touch diagonally, prefer the turn that keeps to this cell (turn right)
					if (outs.length && prev) {
						var dx = p[0] - prev[0], dy = p[1] - prev[1], all = [q].concat(outs), best = 0;
						all.forEach(function (o, n) { var ox = o[0] - p[0], oy = o[1] - p[1]; if (dx * oy - dy * ox > 0) best = n; });
						q = all[best]; all.splice(best, 1); next[k] = all;
					}
					pts.push(p); prev = p; p = q; k = p[0] + ',' + p[1];
					if (k === k0) break;
				}
				// drop the points in the middle of a straight run, then round every corner
				var n = pts.length, cor = [];
				for (i = 0; i < n; i++) { var a = pts[(i + n - 1) % n], b = pts[i], e = pts[(i + 1) % n]; if ((b[0] - a[0]) * (e[1] - b[1]) - (b[1] - a[1]) * (e[0] - b[0]) !== 0) cor.push(b); }
				n = cor.length; if (n < 3) continue;
				for (i = 0; i < n; i++) {
					var A = cor[(i + n - 1) % n], B = cor[i], E = cor[(i + 1) % n];
					var l1 = Math.abs(B[0] - A[0]) + Math.abs(B[1] - A[1]), l2 = Math.abs(E[0] - B[0]) + Math.abs(E[1] - B[1]);
					var rr = Math.min(R, l1 * C / 2, l2 * C / 2);
					var ux = (B[0] - A[0]) / l1, uy = (B[1] - A[1]) / l1, vx = (E[0] - B[0]) / l2, vy = (E[1] - B[1]) / l2;
					var bx = B[0] * C + PAD, by = B[1] * C + PAD;
					d += (i ? 'L' : 'M') + (bx - ux * rr).toFixed(1) + ' ' + (by - uy * rr).toFixed(1) + 'Q' + bx + ' ' + by + ' ' + (bx + vx * rr).toFixed(1) + ' ' + (by + vy * rr).toFixed(1);
				}
				d += 'Z';
			}
		});
		var w = W * C + PAD * 2, h = H * C + PAD * 2;
		return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + w + ' ' + h + '" role="img" aria-label="' + String(text).replace(/[<>&"]/g, '') + '">' +
			'<path d="' + d + '" fill="currentColor" fill-opacity=".08" stroke="currentColor" stroke-width="' + SW + '" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>'; // currentColor: the page picks the ink (theme-safe)
	}
	// The brand on the welcome page (one place: the scene below, so the SPA's wizard and the public page). Always ALL CAPS, drawn as the
	// wordmark above; a name with a character the block alphabet lacks falls back to plain large text.
	function brandMark(brand) {
		var name = String(brand || 'botjuicer').toUpperCase(), box = el('div', 'bp-wiz-brand');
		if (name.split('').every(function (ch) { return ch === ' ' || BP_GLYPHS[ch]; })) { box.className += ' bp-wiz-brand-mark'; box.innerHTML = bpWordmark(name); }
		else box.textContent = name;
		return box;
	}

	// The welcome page (owner 2026-11-27): the brand large in the middle, the mascot above it stepping slowly through its looks, and
	// every language's welcome drifting up in the background, one or two at a time, never over them.
	// Returns { node, start(), stop() }: node is the page div; start() when it shows, stop() when it hides or the wizard closes.
	function scene(brand) {
		var node = el('div', 'bp-wiz-page bp-wiz-welcome');
		var wordLayer = el('div', 'bp-wiz-words'); node.appendChild(wordLayer);
		var mascotBox = el('div', 'bp-wiz-mascot'); node.appendChild(mascotBox);
		var brandEl = brandMark(brand); node.appendChild(brandEl);
		var calm = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
		var cycle = 0, widx = 0, rig = null, rigT = 0, heatT = 0, rigI = 0, LOOKS = null;
		// The mascot shows EVERY look it has (owner 2026-11-27), with the ones a member sees most while prompting and chatting coming round
		// a little more often: after every two looks of the full list, one of the session looks is slipped in. Built from BPMascot.states, so
		// a look added to the rig later joins the rotation by itself. A one-shot look (BPMascot.beats: aha, oops, gum, wave) is held for
		// its own length plus a moment; the others 4 s.
		var SESSION_LOOKS = ['thinking', 'writing', 'asking', 'checkpoint', 'aha', 'wondering']; // checkpoint (plunger, blast, regrowth) is one of them (owner)
		function buildLooks() {
			var S = ((window.BPMascot && window.BPMascot.states) || []).slice(), out = [], t = 0;
			var extra = SESSION_LOOKS.filter(function (x) { return S.indexOf(x) >= 0; });
			S.forEach(function (st, n) {
				out.push(st);
				if (n % 2 === 1 && extra.length) { // not the look just shown, nor the one coming next
					for (var k = 0; k < extra.length; k++) { var e = extra[t++ % extra.length]; if (e !== st && e !== S[n + 1]) { out.push(e); break; } }
				}
			});
			return out;
		}
		// One step of the rotation. Between two looks the mascot rests in 'idle' for a moment, so a look never snaps straight into the next
		// (owner 2026-11-27). 'thinking' is played the way a working session looks: the lightning bolts build up one by one to a RANDOM
		// amount of work (5 to 12), with 1 to 6 gems (subagents and shell commands) joining on the way, before it moves on. A click on the
		// mascot skips to the next look at once.
		var GEM_KINDS = ['haiku', 'sonnet', 'opus', 'fable', 'shell', ''];
		function quiet() { if (rig && rig.heat) rig.heat(0); if (rig && rig.gems) rig.gems([]); }
		function stopRig() { clearTimeout(rigT); rigT = 0; clearInterval(heatT); heatT = 0; }
		function rest() { // the idle beat between two looks
			if (!rig) return;
			quiet(); rig.set('idle'); rigT = setTimeout(nextLook, 1500);
		}
		function nextLook() {
			if (!LOOKS) LOOKS = buildLooks();
			stopRig();
			if (!rig || !LOOKS.length) return;
			var want = LOOKS[rigI++ % LOOKS.length], beat = (window.BPMascot.beats || {})[want];
			quiet(); rig.set(want);
			if (want === 'idle') { rigT = setTimeout(nextLook, 2600); return; } // idle is its own rest
			if (want === 'thinking') {
				// Owner 2026-11-27: "not enough time thinking". At least 5 bolts (up to all 12), 1 to 6 session gems, a slower build, and the
				// full load held longer; the look ends only when BOTH the bolts and the gems have reached their amount.
				var goal = 5 + Math.floor(Math.random() * 8), gemGoal = 1 + Math.floor(Math.random() * 6), n = 0, gl = [];
				heatT = setInterval(function () {
					if (!rig) { stopRig(); return; }
					n++; if (rig.heat) rig.heat(Math.min(n, goal));
					if (rig.gems && gl.length < gemGoal && n >= 2) { gl.push(GEM_KINDS[Math.floor(Math.random() * GEM_KINDS.length)]); rig.gems(gl.slice()); }
					if (n >= goal && (!rig.gems || gl.length >= gemGoal)) { clearInterval(heatT); heatT = 0; rigT = setTimeout(rest, 2600); } // the full load shows for a while
				}, 550);
				return;
			}
			// The checkpoint is a whole sequence, not one look (mascot.js): the plunger is pumped and pushed, the context (the pink brain)
			// blows away at 3.1 s and the chunks keep flying; the brain stays gone until rig.regrow(). So: let the blast play, then the
			// regrowth (2 s, over 'thinking', as a session does after its /clear), then the rest.
			if (want === 'checkpoint') {
				rigT = setTimeout(function () {
					if (!rig) return;
					rig.set('thinking'); if (rig.regrow) rig.regrow();
					rigT = setTimeout(rest, 3000);
				}, 5400);
				return;
			}
			rigT = setTimeout(rest, beat ? beat + 500 : 3600);
		}
		mascotBox.style.cursor = 'pointer';
		mascotBox.addEventListener('click', function () { if (rig) nextLook(); }); // on to the next look now
		function pickSpot(w, h) { // a spot for a word of w x h px in the layer, clear of the mascot, the name and the word still showing
			var W = wordLayer.clientWidth, H = wordLayer.clientHeight, pad = 24, rects = [], lift = calm ? 0 : 44;
			[mascotBox, brandEl].forEach(function (n) { rects.push([n.offsetLeft - pad, n.offsetTop - pad, n.offsetLeft + n.offsetWidth + pad, n.offsetTop + n.offsetHeight + pad]); });
			[].forEach.call(wordLayer.children, function (c) { rects.push([c.offsetLeft - 12, c.offsetTop - lift - 12, c.offsetLeft + c.offsetWidth + 12, c.offsetTop + c.offsetHeight + 12]); });
			for (var t = 0; t < 14; t++) {
				var x = 8 + Math.random() * Math.max(0, W - w - 16), y = lift + 8 + Math.random() * Math.max(0, H - h - lift - 16), ok = true;
				for (var r = 0; r < rects.length && ok; r++) if (x < rects[r][2] && x + w > rects[r][0] && y - lift < rects[r][3] && y + h > rects[r][1]) ok = false;
				if (ok) return [x, y];
			}
			return null;
		}
		function showWord() {
			var w = WORDS[widx % WORDS.length]; widx++;
			var word = el('span', 'bp-wiz-word', w[0]); word.setAttribute('lang', w[1]);
			var life = calm ? 4200 : 3500;
			word.style.visibility = 'hidden'; word.style.fontSize = (22 + Math.round(Math.random() * 12)) + 'px'; wordLayer.appendChild(word); // sized first: the spot depends on the measured box
			var spot = pickSpot(word.offsetWidth, word.offsetHeight);
			if (spot) {
				word.style.left = spot[0] + 'px'; word.style.top = spot[1] + 'px';
				word.style.animationDuration = life + 'ms'; word.style.visibility = '';
				word.addEventListener('animationend', function () { word.remove(); });
				setTimeout(function () { word.remove(); }, life + 400);
			} else word.remove();
			cycle = setTimeout(showWord, calm ? life + 200 : 1900 + Math.random() * 700); // a 3.5 s life: one or two on the page at a time (owner)
		}
		function stop() {
			clearTimeout(cycle); cycle = 0; stopRig();
			if (rig) { rig.destroy(); rig = null; }
			while (wordLayer.firstChild) wordLayer.removeChild(wordLayer.firstChild);
		}
		function start() {
			stop();
			if (window.BPMascot) { rig = window.BPMascot.mount(mascotBox, { size: 160 }); rigI = 0; nextLook(); }
			showWord();
		}
		return { node: node, start: start, stop: stop };
	}

	// The "what it is" page: the heading and the three cards. Returns the page div.
	function intro() {
		var p = el('div', 'bp-wiz-page');
		p.appendChild(el('h2', 'bp-wiz-h', INTRO.heading));
		var cards = el('div', 'bp-wiz-cards');
		INTRO.cards.forEach(function (c) {
			var card = el('div', 'bp-wiz-card'); card.appendChild(el('div', 'bp-wiz-card-t', c[0])); card.appendChild(el('div', 'bp-wiz-card-b', c[1])); cards.appendChild(card);
		});
		p.appendChild(cards);
		return p;
	}

	// The bottom bar of a wizard (one definition: the public page and the in-app first run draw the same one): n dots, Back, and the main
	// button, which is the LAST button of the bar. Returns { node, acts, back, next, setDot(i) }.
	function bar(n) {
		var node = el('div', 'bp-wiz-bar'), dots = el('div', 'bp-wiz-dots'), els = [], i;
		for (i = 0; i < n; i++) { var d = el('span', 'bp-wiz-dot'); dots.appendChild(d); els.push(d); }
		var back = el('button', 'bp-ask-btn', 'Back'), next = el('button', 'bp-ask-btn bp-ask-ok', 'Next'), acts = el('div', 'bp-wiz-acts');
		back.type = next.type = 'button';
		acts.appendChild(back); acts.appendChild(next); node.appendChild(dots); node.appendChild(acts);
		return { node: node, dots: dots, acts: acts, back: back, next: next, setDot: function (k) { els.forEach(function (d, j) { d.className = 'bp-wiz-dot' + (j === k ? ' on' : ''); }); } };
	}

	// The "Create your account" page (owner 2026-11-27), drawn by BOTH hosts so the hand-over from the public page to the app is seamless:
	// a heading and parts that unlock in order. opts.parts = [{ key, title, state, summary, body }]; state is 'active' (title + body),
	// 'done' (check mark, title and one summary line) or 'locked' (dimmed title only). Returns { node, set(key, state, summary) }.
	function account(opts) {
		var node = el('div', 'bp-wiz-page bp-wiz-acct'), parts = {};
		node.appendChild(el('h2', 'bp-wiz-h', 'Create your account'));
		opts.parts.forEach(function (p, i) {
			var sec = el('section', 'bp-acct-part'), head = el('div', 'bp-acct-head'), mark = el('span', 'bp-acct-mark'), body = el('div', 'bp-acct-body');
			var sum = el('span', 'bp-acct-sum');
			head.appendChild(mark); head.appendChild(el('span', 'bp-acct-title', p.title)); head.appendChild(sum);
			sec.appendChild(head); if (p.body) body.appendChild(p.body); sec.appendChild(body); node.appendChild(sec);
			parts[p.key] = { sec: sec, mark: mark, sum: sum, n: i + 1, summary: p.summary || '' };
		});
		function set(key, state, summary) {
			var x = parts[key]; if (!x) return;
			if (summary != null) x.summary = summary;
			x.sec.className = 'bp-acct-part is-' + state;
			x.mark.textContent = state === 'done' ? '' : String(x.n); // the check mark is drawn by css (no font glyph needed)
			x.sum.textContent = state === 'done' ? x.summary : '';
		}
		opts.parts.forEach(function (p) { set(p.key, p.state); });
		return { node: node, set: set };
	}

	// The two-step sign-in set-up (owner 2026-11-27), built ONCE and mounted in both places: a small modal opened from Settings and inline on the
	// first-run wizard's account page. It talks to account/2fa/* through the host's own api: o.api(method, path, body) -> Promise (the host adds
	// its prefix and CSRF header). o.mode: 'intro' (a line, "Set up" and, with o.onSkip, "Skip"), 'setup' (starts at once) or 'replace' ("Set up
	// again" for a new phone or app: a code from the current app or a recovery code, then the same scan-and-confirm and recovery-codes screens,
	// through account/2fa/replace*). o.onChange(true) runs once the codes show (it is on); o.onSkip() after Skip; o.onClose() makes a Cancel button (and the
	// way out of the last view) where the host has somewhere to go; o.onDone() is what Done on the recovery codes does (default: onClose). Returns { node, destroy }.
	function twoStep(o) {
		var node = el('div', 'bp-2fa'), alive = true;
		function clear() { while (node.firstChild) node.removeChild(node.firstChild); }
		function btn(text, cls, fn) { var b = el('button', 'bp-ask-btn' + (cls ? ' ' + cls : ''), text); b.type = 'button'; b.addEventListener('click', fn); return b; }
		function acts() { return el('div', 'bp-ask-acts bp-2fa-acts'); }
		function msgBox() { var m = el('div', 'bp-2fa-err'); m.setAttribute('role', 'alert'); return m; }
		function codeInput(label, numeric) {
			var wrap = el('label', 'bp-2fa-field'), inp = document.createElement('input');
			wrap.appendChild(el('span', null, label));
			inp.type = 'text'; inp.className = 'bp-ask-input bp-2fa-code'; inp.autocomplete = 'off'; inp.spellcheck = false;
			if (numeric) { inp.inputMode = 'numeric'; inp.maxLength = 7; inp.setAttribute('pattern', '[0-9 ]*'); } else { inp.maxLength = 16; inp.setAttribute('autocapitalize', 'characters'); }
			wrap.appendChild(inp);
			return { wrap: wrap, input: inp };
		}
		function cancelBtn() { return o.onClose ? btn('Cancel', '', function () { o.onClose(); }) : btn('Cancel', '', intro); }
		// The one sentence that says why; it stays on top during the setup too (owner 2026-12-16). o.required: the deploy makes two-step mandatory.
		function why() { return el('p', 'bp-2fa-note bp-2fa-why', o.required ? 'To protect your account, we require two-factor authentication via an authenticator app.' : 'Ask for a code from an authenticator app when you sign in.'); }
		function intro() {
			clear();
			node.appendChild(why());
			var a = acts();
			a.appendChild(btn('Set up', 'bp-ask-ok', setup));
			if (o.onSkip) a.appendChild(btn('Skip', '', function () { o.onSkip(); }));
			node.appendChild(a);
		}
		function setup() {
			// The sentence on top STAYS in the page (never removed and re-added: that flashed, owner 2026-12-16); only what is under it changes.
			var head = node.firstChild && /\bbp-2fa-why\b/.test(node.firstChild.className || '') ? node.firstChild : null;
			while (node.lastChild && node.lastChild !== head) node.removeChild(node.lastChild);
			if (!head) node.appendChild(why());
			var wait = el('p', 'bp-2fa-note', 'One moment.'); node.appendChild(wait);
			o.api('POST', 'account/2fa/start').then(function (r) {
				if (!alive) return;
				if (wait.parentNode === node) node.removeChild(wait);
				scan(r, 'account/2fa/confirm');
			}).catch(function (e) {
				if (!alive) return;
				clear(); var m = msgBox(); m.textContent = e.message; node.appendChild(m);
				var a = acts(); a.appendChild(btn('Back', '', o.onClose ? o.onClose : intro)); node.appendChild(a);
			});
		}
		// The scan-and-confirm screen for a secret r ({ secret, qr }) from account/2fa/start or account/2fa/replace; the code goes to confirmPath.
		// `note` (set up again) is one line above the steps.
		function scan(r, confirmPath, note) {
			if (note) node.appendChild(el('p', 'bp-2fa-note', note));
			// Two numbered steps, and the setup key stays hidden unless asked for (owner 2026-12-16: with the key on the page, new
			// members typed the KEY into the code box).
			var keyText = String(r.secret || '').replace(/(.{4})(?=.)/g, '$1 ');
			node.appendChild(el('p', 'bp-2fa-step', '1. On your phone, open an authenticator app (for example Google Authenticator or Microsoft Authenticator), add an account, and scan this picture with it.'));
			var qr = el('div', 'bp-2fa-qr');
			if (r.qr) qr.innerHTML = r.qr; // an svg string drawn by the server (lib/qr.js)
			else qr.style.display = 'none';
			node.appendChild(qr);
			var keyBox = el('div', 'bp-2fa-keybox');
			keyBox.appendChild(el('p', 'bp-2fa-note', 'Type this key into the authenticator app instead of scanning. It does not go in the box below.'));
			keyBox.appendChild(el('div', 'bp-2fa-secret', keyText));
			if (r.qr) {
				keyBox.style.display = 'none';
				var cant = el('a', 'bp-2fa-cant', 'Cannot scan it?'); cant.href = '#';
				cant.addEventListener('click', function (e) { e.preventDefault(); cant.style.display = 'none'; keyBox.style.display = ''; });
				node.appendChild(cant);
			}
			node.appendChild(keyBox);
			node.appendChild(el('p', 'bp-2fa-step', '2. The app now shows a 6-digit number that changes every 30 seconds. Type that number here.'));
			var c = codeInput('6-digit number from the app', true), err = msgBox(), a = acts(), on = btn('Confirm', 'bp-ask-ok', function () {
				if (!/^\d{6}$/.test(c.input.value.replace(/\s/g, ''))) { err.textContent = 'Type the 6-digit number your authenticator app shows.'; c.input.focus(); return; }
				on.disabled = true; err.textContent = '';
				o.api('POST', confirmPath, { code: c.input.value }).then(function (d) { if (alive) recovery(d.recovery || [], !!note); })
					.catch(function (e) { on.disabled = false; err.textContent = e.message; c.input.focus(); });
			});
			node.appendChild(c.wrap); node.appendChild(err); a.appendChild(on); a.appendChild(cancelBtn()); node.appendChild(a);
			c.input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); on.click(); } });
			try { c.input.focus({ preventScroll: true }); } catch (e) { /* no focus: fine */ }
		}
		// `again`: the codes of a replacement (the old ones are gone with the old app).
		function recovery(codes, again) {
			clear();
			if (o.onChange) o.onChange(true);
			node.appendChild(el('p', 'bp-2fa-note', again ? 'Your new app is set up. Keep these new recovery codes; the old ones no longer work. Each works once, and they are shown only now.'
				: 'Two-step sign-in is on. Keep these recovery codes. Each works once, and they are shown only now.'));
			var grid = el('div', 'bp-2fa-codes');
			codes.forEach(function (c) { grid.appendChild(el('span', null, c)); });
			node.appendChild(grid);
			var a = acts(), cp = btn('Copy', '', function () {
				var text = codes.join('\n');
				function done() { cp.textContent = 'Copied'; }
				if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, function () { fallback(text); done(); });
				else { fallback(text); done(); }
			});
			function fallback(text) { var t = document.createElement('textarea'); t.value = text; t.style.position = 'fixed'; t.style.opacity = '0'; document.body.appendChild(t); t.select(); try { document.execCommand('copy'); } catch (e) { /* the codes are on screen */ } t.remove(); }
			a.appendChild(cp); a.appendChild(btn('Done', 'bp-ask-ok', function () { if (o.onDone) o.onDone(); else if (o.onClose) o.onClose(); else clear(); }));
			node.appendChild(a);
		}
		// Set up again: the proof (a code from the current app or a recovery code), then the scan screen for the new secret.
		function again() {
			clear();
			node.appendChild(el('p', 'bp-2fa-note', 'Enter a code from your current app, or a recovery code.'));
			var c = codeInput('Code', false), err = msgBox(), a = acts(), go = btn('Continue', 'bp-ask-ok', function () {
				if (!c.input.value.trim()) { c.input.focus(); return; }
				go.disabled = true; err.textContent = '';
				o.api('POST', 'account/2fa/replace', { code: c.input.value, method: 'totp' }).then(function (r) {
					if (!alive) return;
					clear();
					scan(r, 'account/2fa/replace/confirm', 'Scan this with the new app. Your current app keeps working until you confirm.');
				}).catch(function (e) { go.disabled = false; err.textContent = e.message; c.input.focus(); });
			});
			node.appendChild(c.wrap); node.appendChild(err); a.appendChild(go); a.appendChild(cancelBtn()); node.appendChild(a);
			c.input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); go.click(); } });
			try { c.input.focus({ preventScroll: true }); } catch (e) { /* no focus: fine */ }
		}
		if (o.mode === 'setup') setup(); else if (o.mode === 'replace') again(); else intro();
		return { node: node, destroy: function () { alive = false; } };
	}

	window.BPWelcome = { twoStep: twoStep, brandMark: brandMark, scene: scene, intro: intro, bar: bar, account: account, words: WORDS, introText: INTRO };
})();
