// mascot.js: the BPMascot rig. The project's own art (NOTICE.md): drawn in code after a picture the copyright holder made with an image model.
// The contract (the states and the API below) stays fixed. Inline SVG, no raster frames: each moving part is an outer pose group (CSS transitions
// on [data-state], so set() retargets from wherever the part is right now; nothing queues) around an inner loop group
// (@keyframes: breathing, blinking, eye drift, typing, gum, snoozing), so pose and loop add instead of fighting.
// Contract: window.BPMascot = { states, beats, mount(el, { size }) -> { set(state), destroy() } }. Self-contained: it
// injects its own <style> once, fetches nothing, honours prefers-reduced-motion. The character's own colours are
// --bpm-* custom properties (a theme may override them); the "aha" bubble takes the theme's --panel/--line/--ink.
(function () {
	var STATES = ['idle', 'thinking', 'aha', 'writing', 'oops', 'gum', 'asleep', 'asking', 'solitaire', 'wave', 'wondering', 'checkpoint'];
	// Body = brain circles (pink) + face/cloud shapes (white); the silhouette outline and sticker halo are the same
	// shapes drawn first with fat strokes, so the outline follows their union with no tracing step.
	var BRAIN = '<circle cx="27" cy="40" r="13.5"/><circle cx="38" cy="28" r="12"/><circle cx="48" cy="25" r="9.5"/><circle cx="20" cy="52" r="9"/><circle cx="54" cy="25" r="7"/>';
	var WHITE = '<path d="M14 57C14 74 30 82 49 82C64 82 75 77 80 66L74 50C62 47 50 47 42 47.5C32 48 22 51 14 57Z"/><circle cx="61" cy="33" r="9.5"/>' +
		'<circle cx="72" cy="39" r="9.5"/><circle cx="79" cy="51" r="8.5"/><circle cx="75" cy="63" r="8"/><circle cx="61" cy="46" r="12"/><path d="M53.2 27.6A22 22 0 0 0 40 47.6L55 47.4L60 35Z"/><path d="M37 47.75L40.3 47.6L40 44.6A3 3 0 0 1 37 47.75Z"/>';
	// An arm is a capsule (outline stroke + white stroke) from shoulder to hand; its halo copy sits behind the body so the
	// sticker edge never cuts across the face. Both copies carry the same pose class, so they move as one.
	var FINGER = 'M84 75L93.5 79.4';
	// An arm's hand loops (.bpm-tap: typing in writing; .bpm-deal: cards in solitaire; .bpm-wv: waving) are inner groups in both the arm and its halo copy, so they move as one.
	var ARM = function (cls, sx, sy, hx, hy, finger) {
		var line = 'M' + sx + ' ' + sy + 'L' + hx + ' ' + hy, f = finger ? '<g class="bpm-p bpm-finger"><path class="bpm-%" d="' + FINGER + '"/></g>' : '';
		return {
			halo: '<g class="bpm-p ' + cls + '"><g class="bpm-tap"><g class="bpm-deal"><g class="bpm-wv"><path class="bpm-ah" d="' + line + '"/>' + f.replace('%', 'ah') + '</g></g></g></g>',
			arm: '<g class="bpm-p ' + cls + '"><g class="bpm-tap"><g class="bpm-deal"><g class="bpm-wv"><path class="bpm-ao" d="' + line + '"/><path class="bpm-ai" d="' + line + '"/>' +
				f.replace('%', 'ao') + f.replace('%', 'ai') + '</g></g></g></g>'
		};
	};
	var ARM_R = ARM('bpm-arm-r', 21, 65, 16, 74), ARM_L = ARM('bpm-arm-l', 79, 66, 84, 75, true);
	// Writing = typing: a keyboard (trapezoid, so it reads as lying flat) in front of the lower body. Rows of keys follow
	// its slanted sides; the four keys next to the hands dip in step with each hand's tap (same period, matched delays).
	var KEYS = (function () {
		var out = '', dip = { '1,3': 1, '2,2': 2, '1,4': 3, '2,5': 4 };
		[77.8, 81.4, 85].forEach(function (y, r) {
			var x0 = 33 - .5 * (y + 2.6 - 76.5) + 1.2, w = (100 - 2 * x0 - 7) / 8;
			for (var k = 0; k < 8; k++) out += '<rect class="bpm-key' + (dip[r + ',' + k] ? ' bpm-kd' + dip[r + ',' + k] : '') + '" x="' + (x0 + k * (w + 1)).toFixed(2) +
				'" y="' + y + '" width="' + w.toFixed(2) + '" height="2.6" rx=".6"/>';
		});
		return out + '<rect class="bpm-key" x="38" y="88.6" width="24" height="2.6" rx=".6"/>';
	})();
	var KEYBOARD = '<g class="bpm-p bpm-kb"><path class="bpm-kb-h" d="M33 76.5H67L75 92.5H25Z"/><path class="bpm-kb-b" d="M33 76.5H67L75 92.5H25Z"/>' + KEYS + '</g>';
	// Gum (a beat, one 3.2 s cycle; owner 2026-10-30: chewing cut to ~0.6 s of it): a quick chew, purse, the bubble swells, wobbles and pops, bits land on the cheeks, chew again.
	// Each part's cycle is an inner .bpm-gl loop that set() rewinds on entering gum; the outer group gates visibility.
	var GUM = '<g class="bpm-p bpm-gum"><g transform="translate(49 66)"><g class="bpm-gl bpm-gchew"><path class="bpm-gchew-m" d="M-3.6 0Q-1.8 1.6 0 .4Q1.8 1.6 3.6 0"/></g>' +
		'<g class="bpm-gl bpm-gpurse"><ellipse class="bpm-ink" rx="1.5" ry="1.7"/></g></g>' +
		'<g transform="translate(49 69)"><g class="bpm-gl bpm-gbub"><circle class="bpm-gumc" r="9.5"/><path class="bpm-gum-hi" d="M-5.6 -2.6Q-4.8 -6.2 -1.4 -7"/></g></g>' +
		'<g class="bpm-gl bpm-gbits"><path class="bpm-gumc" d="M28 61.5a2.3 2 0 1 1 2.6 2.4a1.6 1.6 0 1 1 -2.6 -2.4Z"/><path class="bpm-gumc" d="M69.5 61a2.2 2.1 0 1 1 -1.6 3.4a1.5 1.5 0 1 1 1.6 -3.4Z"/>' +
		'<circle class="bpm-gumc" cx="34.5" cy="66.5" r="1.1"/><circle class="bpm-gumc" cx="64" cy="66.8" r="1.1"/></g></g>';
	// Asleep: three blue z letters drift up and fade off the cloud's top right, staggered.
	var ZZ = '<g class="bpm-p bpm-zz">' + [[80, 30, 0], [80, 30, -1], [80, 30, -2]].map(function (z, i) {
		return '<g transform="translate(' + z[0] + ' ' + z[1] + ')"><path class="bpm-z bpm-z' + (i + 1) + '" d="M-2.2 -2.2H2.2L-2.2 2.2H2.2"/></g>';
	}).join('') + '</g>';
	var EYE = function (x) {
		// sclera (shown only in asking) behind the pupil; the pupil wrapper carries the gaze, its .bpm-look loop the glances,
		// and .bpm-lid the blink, so a blink never resets where the eye is looking
		return '<g transform="translate(' + x + ' 54)"><g class="bpm-p bpm-sclera"><ellipse class="bpm-scl" rx="4.4" ry="5"/></g>' +
			'<g class="bpm-p bpm-pupil"><g class="bpm-look"><g class="bpm-lid"><ellipse class="bpm-ink" rx="3" ry="3.7"/>' +
			'<circle class="bpm-glint" cx="-1" cy="-1.4" r="1.1"/></g></g></g><path class="bpm-happy" d="M-3.2 1Q0 -3.4 3.2 1"/></g>';
	};
	// Solitaire: three short tableau columns in front of the lower body. Arm-l reaches in from the side and lifts col 3's top
	// card onto col 2 once per 5.2 s cycle (.bpm-deal; its offsets are the world path turned into the arm's -60deg-rotated
	// frame). The moving card .bpm-cmove runs the same keyframe times so it rides under the hand, then slips back unseen.
	var CARD = function (cx, cy, kind) {
		var pip = kind === 'b' ? '' : kind === 'r' ? '<path class="bpm-pip-r" d="M-2.2 -5.3L-.6 -3.6L-2.2 -1.9L-3.8 -3.6Z"/>' : '<circle class="bpm-ink" cx="-2.2" cy="-3.6" r="1.4"/>';
		return '<g transform="translate(' + cx + ' ' + cy + ')"><rect class="bpm-card bpm-card-' + (kind === 'b' ? 'b' : 'f') + '" x="-5" y="-6.5" width="10" height="13" rx="1.4"/>' + pip + '</g>';
	};
	var CARDS = '<g class="bpm-p bpm-cards">' + CARD(36, 80, 'b') + CARD(36, 83.6, 'k') + CARD(50, 80, 'b') + CARD(50, 83.6, 'b') + CARD(50, 87.2, 'r') +
		CARD(64, 80, 'b') + CARD(64, 83.6, 'k') + '<g class="bpm-cmove">' + CARD(64, 87.2, 'r') + '</g></g>';
	// Asking: a thought bubble off the cloud's top right, trailing circles up to a cloud with a "?" in it. The outer group
	// gates it; inside, the bubble bobs and the "?" wobbles (always-running loops).
	var CLOUD = '<circle cx="81" cy="15" r="6"/><circle cx="88" cy="9.5" r="6.5"/><circle cx="95" cy="14" r="6"/><circle cx="88" cy="18" r="6"/><circle cx="77.2" cy="25" r="2.2"/><circle cx="79.2" cy="30.2" r="1.5"/>';
	var ASK = '<g class="bpm-p bpm-ask"><g class="bpm-askbob"><g class="bpm-ask-h">' + CLOUD + '</g><g class="bpm-ask-o">' + CLOUD + '</g><g class="bpm-ask-f">' + CLOUD + '</g>' +
		'<g class="bpm-askq"><path class="bpm-q" d="M85.4 11.2Q85.6 7.8 88.4 7.8Q91.2 7.8 91.2 10.4Q91.2 12.4 88.4 13.4V15"/><circle class="bpm-ink" cx="88.4" cy="18.3" r="1.2"/></g></g></g>';
	// Heat (thinking only): up to 12 lightning bolts. Bolt 1 is the BIG one (3x), centred on the head above the eyes; bolts 2-8 are
	// small ones spread over the pink brain and the white forehead, 9-12 small ones above the head outline (sparks escaping; the svg
	// is overflow: visible). heat(n) switches the first n on (.bpm-on), each buzzes on its own staggered delay. [x, y, scale?]
	var BOLT_AT = [[49, 30, 3], [62, 32], [26, 42], [72, 41], [36, 30], [56, 40], [78, 52], [22, 53], [44, 10], [54, 5], [38, 2], [50, -3]];
	var BOLTS = '<g class="bpm-p bpm-bolts">' + BOLT_AT.map(function (b, i) {
		return '<g transform="translate(' + b[0] + ' ' + b[1] + ')' + (b[2] ? ' scale(' + b[2] + ')' : '') + '"><g class="bpm-bolt bpm-bolt' + (i % 4) + (b[2] ? ' bpm-bolt-big' : '') + '" style="animation-delay:-' + (i * 0.37).toFixed(2) + 's"><path class="bpm-bolt-p" d="M1 -4.2L-2 .6L-.2 .6L-1.2 4.4L2.2 -1L.2 -1Z"/></g></g>';
	}).join('') + '</g>';
	// Gems (thinking only, like heat): one cut gem per running subagent in a row under the cloud, coloured by that subagent's model
	// (gems(list): fable violet, opus amber, sonnet blue, haiku green, anything else / '' = the session's own model, pearl; 'shell' = a running shell command, rose). Up to 8;
	// gems() centres the row for the count. They replaced falling drops 2026-11-10 (too small to read, and no way to say WHICH model).
	var GEM_MAX = 8, GEM_Y = 91, GEM_DX = 10.5, GEM_X0 = 12; // a row under the mascot, filled from the left: 8 slots span its width
	var GEM_FILL = { fable: '#a78bfa', opus: '#f59e0b', sonnet: '#38bdf8', haiku: '#34d399', shell: '#fb7185', other: '#e8ecf3' };
	function gemKind(m) { m = String(m || '').toLowerCase(); return m === 'shell' ? 'shell' : /fable|mythos/.test(m) ? 'fable' : /opus/.test(m) ? 'opus' : /sonnet/.test(m) ? 'sonnet' : /haiku/.test(m) ? 'haiku' : 'other'; }
	var GEMS = '<g class="bpm-p bpm-gems">' + Array.apply(null, Array(GEM_MAX)).map(function (_, i) {
		return '<g class="bpm-gem-at"><g class="bpm-gem" style="animation-delay:-' + (i * 0.37).toFixed(2) + 's">' +
			'<path class="bpm-gem-b" d="M-4.2 -1.4L-2.2 -4.2H2.2L4.2 -1.4L0 4.6Z"/><path class="bpm-gem-f" d="M-4.2 -1.4H4.2M-1.5 -1.4L0 4.6L1.5 -1.4M-2.2 -4.2L-1.5 -1.4M2.2 -4.2L1.5 -1.4"/>' +
			'<path class="bpm-gem-s" d="M-2.6 -2.1L-1.7 -3.4H-.4L-.9 -2.1Z"/></g></g>';
	}).join('') + '<text class="bpm-gem-n" y="' + (GEM_Y + 3.2) + '"></text></g>';
	// Wondering: three thought dots rising off the cloud's top right, pulsing in turn.
	var WDOTS = '<g class="bpm-p bpm-wdots"><circle class="bpm-wd bpm-wd1" cx="79" cy="30" r="1.6"/><circle class="bpm-wd bpm-wd2" cx="83" cy="24.5" r="2.1"/><circle class="bpm-wd bpm-wd3" cx="88" cy="18" r="2.7"/></g>';
	// Checkpoint (while a session runs /checkpoint): a detonator box in front of the lower body, both
	// hands on its T handle. The hands push the handle down, the pink brain bursts (a flash, chunks fly off, .bpm-bx = the brain in
	// the halo, the outline and the fill scales up and fades); the star flash shows once, then the chunks keep flying on a loop with the handle held down; the brain stays gone until rig.regrow().
	var TNT = '<g class="bpm-p bpm-tnt"><g class="bpm-plg"><path class="bpm-plg-h" d="M35 76H65M50 76V88"/><path class="bpm-plg-o" d="M50 76V88"/><path class="bpm-plg-o" d="M35 76H65"/><path class="bpm-plg-i" d="M35 76H65"/></g>' +
		'<rect class="bpm-tnt-h" x="36" y="84" width="28" height="12" rx="2"/><rect class="bpm-tnt-b" x="36" y="84" width="28" height="12" rx="2"/><rect class="bpm-tnt-l" x="41" y="88" width="18" height="4" rx="1"/></g>';
	var BURST = (function () {
		var pts = [], i, a, r;
		for (i = 0; i < 16; i++) { a = Math.PI * i / 8; r = i % 2 ? 6.5 : 14; pts.push((r * Math.cos(a)).toFixed(1) + ' ' + (r * Math.sin(a)).toFixed(1)); }
		return '<g class="bpm-burst"><g transform="translate(35 36)"><path class="bpm-flash" d="M' + pts.join('L') + 'Z"/></g>' +
			[[-24, -16, 3.6], [-13, -27, 3], [3, -30, 3.8], [18, -24, 2.8], [-29, 2, 3], [25, -9, 3.3], [-20, 17, 2.6],
				[22, -18, 3.2, 2], [10, -29, 2.8, 2], [-6, -31, 3.5, 2], [-19, -22, 3, 2], [28, 4, 2.8, 2], [-27, -7, 3.4, 2], [19, 18, 2.6, 2]].map(function (c) {
				return '<g transform="translate(35 36)"><circle class="bpm-chunk' + (c[3] ? ' bpm-chunk2' : '') + '" r="' + c[2] + '" style="--dx:' + c[0] + 'px;--dy:' + c[1] + 'px"/></g>';
			}).join('') + '</g>';
	})();
	var SVG = '<svg viewBox="0 0 100 100" aria-hidden="true" focusable="false"><g class="bpm-p bpm-body"><g class="bpm-breathe"><g class="bpm-snooze">' +
		ARM_R.halo + ARM_L.halo + '<g class="bpm-halo"><g class="bpm-bx">' + BRAIN + '</g>' + WHITE + '</g><g class="bpm-out"><g class="bpm-bx">' + BRAIN + '</g>' + WHITE + '</g>' +
		'<g class="bpm-bx"><g class="bpm-brain">' + BRAIN + '</g>' +
		'<path class="bpm-fold" d="M44 17C46 24 45.5 30 43.5 36M20 38c2-4 7-4 8 0M30 25c3-3 7-2 7 2M16 49c3-2 6 0 5 3M32 38c3-2 6 0 6 3M38 30c1-2 4-2 5 0M24 45c2-2 5-1 5 2"/></g>' +
		'<g class="bpm-seam">' + WHITE + '</g><g class="bpm-white">' + WHITE + '</g>' +
		'<path class="bpm-rim" d="M20 66C24 75 34 80 48 80C61 80 71 76 77 69"/>' +
		'<ellipse class="bpm-cheek" cx="31" cy="63" rx="4.6" ry="2.7"/><ellipse class="bpm-cheek" cx="67" cy="63" rx="4.6" ry="2.7"/>' +
		'<g class="bpm-p bpm-eyes"><g class="bpm-drift">' + EYE(40) + EYE(58) + '</g><path class="bpm-p bpm-brow" d="M54.6 46.6Q58 43.4 61.8 45.4"/>' +
		'<path class="bpm-p bpm-mb" d="M34.6 44.6L44.8 48.2"/><path class="bpm-p bpm-mb" d="M63.4 44.6L53.2 48.2"/></g>' +
		'<g transform="translate(49 65)"><path class="bpm-p bpm-m bpm-smile" d="M-5 -1Q0 4.5 5 -1"/>' +
		'<path class="bpm-p bpm-m bpm-flat" d="M-4 1.2L4 1.2"/><path class="bpm-p bpm-m bpm-smirk" d="M-5.4 .4Q.6 4.6 6 -2.6M4.6 -4.2Q6.6 -3.4 7 -1.2"/><ellipse class="bpm-p bpm-m bpm-o bpm-ink" cy="1" rx="2.1" ry="2.6"/>' +
		'<path class="bpm-p bpm-m bpm-wavy" d="M-5 1.6Q-2.5 -.6 0 1.6Q2.5 3.8 5 1.6"/>' +
		'<g class="bpm-p bpm-m bpm-grin"><path class="bpm-ink" d="M-6 -2Q0 -2.6 6 -2Q5.4 6.5 0 6.5Q-5.4 6.5 -6 -2Z"/>' +
		'<ellipse class="bpm-tongue" cy="4.4" rx="2.8" ry="1.5"/></g></g>' +
		GUM + KEYBOARD + CARDS + TNT + ARM_R.arm + ARM_L.arm + ZZ + ASK + BOLTS + GEMS + WDOTS + BURST +
		'<path class="bpm-p bpm-sweat" d="M86 31C88 34 89.2 35.6 89.2 37.4A3.2 3.2 0 0 1 82.8 37.4C82.8 35.6 84 34 86 31Z"/>' +
		'</g></g></g></svg>';
	var T = 'transition: transform 160ms cubic-bezier(.2,.8,.2,1), opacity 120ms;';
	var CSS = [
		'@property --bpm-drift { syntax: "<number>"; inherits: true; initial-value: 0; }',
		'@property --bpm-write { syntax: "<number>"; inherits: true; initial-value: 0; }',
		'@property --bpm-wave { syntax: "<number>"; inherits: true; initial-value: 0; }',
		'@property --bpm-look { syntax: "<number>"; inherits: true; initial-value: 0; }',
		'@property --bpm-cards { syntax: "<number>"; inherits: true; initial-value: 0; }',
		'@property --bpm-sleep { syntax: "<number>"; inherits: true; initial-value: 0; }',
		'.bpm { --bpm-line: #2b3644; --bpm-halo: #fff; --bpm-pink: #ee7d74; --bpm-fold: #c4534e; --bpm-paper: #fff; --bpm-blue: #5b9fd3; --bpm-blush: #f4908a; --bpm-tongue: #e5646a; --bpm-gum: #f59bc4;',
		'  --bpm-drift: 0; --bpm-write: 0; --bpm-sleep: 0; --bpm-look: 0; --bpm-cards: 0; --bpm-wave: 0; transition: --bpm-drift 300ms, --bpm-write 160ms, --bpm-sleep 400ms, --bpm-look 160ms, --bpm-cards 160ms, --bpm-wave 160ms; position: relative; display: inline-block; flex: none; width: var(--bpm-size); height: var(--bpm-size); vertical-align: middle; }',
		'.bpm svg { width: 100%; height: 100%; overflow: visible; display: block; }',
		'.bpm .bpm-p, .bpm .bpm-breathe, .bpm .bpm-drift, .bpm .bpm-look, .bpm .bpm-scl, .bpm .bpm-tap, .bpm .bpm-deal, .bpm .bpm-wv, .bpm .bpm-cmove, .bpm .bpm-snooze, .bpm .bpm-gl, .bpm .bpm-gchew-m, .bpm .bpm-key, .bpm .bpm-z, .bpm .bpm-askbob, .bpm .bpm-askq, .bpm .bpm-lid, .bpm .bpm-bx, .bpm .bpm-plg { transform-box: view-box; }',
		'.bpm .bpm-p { ' + T + ' }',
		'.bpm-halo { fill: var(--bpm-halo); stroke: var(--bpm-halo); stroke-width: 10; }',
		'.bpm-out { fill: var(--bpm-line); stroke: var(--bpm-line); stroke-width: 4.4; }',
		'.bpm-brain { fill: var(--bpm-pink); } .bpm-seam { fill: var(--bpm-line); stroke: var(--bpm-line); stroke-width: 2.4; } .bpm-white { fill: var(--bpm-skin, var(--bpm-paper)); }',
		'.bpm-fold, .bpm-rim, .bpm-happy, .bpm-smile, .bpm-flat, .bpm-smirk, .bpm-mb, .bpm-ah, .bpm-ao, .bpm-ai, .bpm-brow, .bpm-wavy, .bpm-gchew-m, .bpm-gum-hi, .bpm-z, .bpm-q { fill: none; stroke-linecap: round; stroke-linejoin: round; }',
		'.bpm-fold { stroke: var(--bpm-fold); stroke-width: 1.4; } .bpm-rim { stroke: var(--bpm-blue); stroke-width: 2.6; }',
		'.bpm-sm .bpm-fold, .bpm-sm .bpm-brow, .bpm-sm .bpm-mb { display: none; } .bpm-sm .bpm-lid ellipse { rx: 3.9px; ry: 4.7px; } .bpm-sm .bpm-glint { r: 1.4px; }',
		'.bpm-cheek { fill: var(--bpm-blush); opacity: .85; } .bpm-ink { fill: var(--bpm-line); } .bpm-glint { fill: #fff; } .bpm-tongue { fill: var(--bpm-tongue); }',
		// --bpm-skin (the body and the arms; unset = --bpm-paper) and --bpm-face (the strokes drawn ON the skin: mouth, brows, closed eyes;
		// unset = --bpm-line) are set by the host page from the member's skin colour, never here: a dark skin needs a light --bpm-face
		'.bpm-happy, .bpm-smile, .bpm-flat, .bpm-smirk, .bpm-mb, .bpm-brow, .bpm-wavy { stroke: var(--bpm-face, var(--bpm-line)); stroke-width: 2; } .bpm-m.bpm-ink, .bpm-m > .bpm-ink { fill: var(--bpm-face, var(--bpm-line)); }',
		'.bpm-ah { stroke: var(--bpm-halo); stroke-width: 14; } .bpm-ao { stroke: var(--bpm-line); stroke-width: 10; } .bpm-ai { stroke: var(--bpm-skin, var(--bpm-paper)); stroke-width: 6.4; }',
		'.bpm-kb-h { fill: var(--bpm-halo); stroke: var(--bpm-halo); stroke-width: 6; stroke-linejoin: round; } .bpm-kb-b { fill: var(--bpm-line); stroke: var(--bpm-line); stroke-width: 2; stroke-linejoin: round; }',
		'.bpm-key { fill: var(--bpm-paper); }',
		'.bpm-gchew-m { stroke: var(--bpm-line); stroke-width: 2; } .bpm-gumc { fill: var(--bpm-gum); stroke: var(--bpm-line); stroke-width: 1.4; } .bpm-gum-hi { stroke: #fff; stroke-width: 1.6; }',
		'.bpm-scl { fill: var(--bpm-paper); stroke: var(--bpm-line); stroke-width: 1.4; } .bpm-sm .bpm-scl { rx: 5.2px; ry: 5.8px; }',
		'.bpm-sclera, .bpm-pupil, .bpm-scl { transform-origin: 0 0; } .bpm-sclera { opacity: 0; transform: scale(.6); }',
		'.bpm-card { stroke: var(--bpm-line); stroke-width: 1; } .bpm-card-f { fill: var(--bpm-paper); } .bpm-card-b { fill: var(--bpm-blue); } .bpm-pip-r { fill: var(--bpm-tongue); }',
		'.bpm-ask-h { fill: var(--bpm-halo); stroke: var(--bpm-halo); stroke-width: 5; } .bpm-ask-o { fill: var(--bpm-line); stroke: var(--bpm-line); stroke-width: 2.6; } .bpm-ask-f { fill: var(--bpm-paper); }',
		'.bpm-q { stroke: var(--bpm-line); stroke-width: 2; } .bpm-sm .bpm-q { stroke-width: 2.8; }',
		'.bpm-z { stroke: var(--bpm-blue); stroke-width: 1.8; } .bpm-sm .bpm-z { stroke-width: 2.6; }',
		'.bpm-finger .bpm-ah { stroke-width: 10.4; } .bpm-finger .bpm-ao { stroke-width: 6.4; } .bpm-finger .bpm-ai { stroke-width: 3; }',
		// rest pose of every part
		'.bpm-body { transform-origin: 50px 84px; } .bpm-breathe { transform-origin: 50px 84px; animation: bpm-breathe 3.6s ease-in-out infinite; }',
		'.bpm-snooze { transform-origin: 50px 84px; animation: bpm-snooze 4.8s ease-in-out infinite; }',
		'.bpm-arm-r { transform-origin: 21px 65px; } .bpm-arm-l { transform-origin: 79px 66px; } .bpm-finger { transform-origin: 84px 75px; transform: scale(0); }',
		'.bpm-sweat { fill: var(--bpm-blue); stroke: var(--bpm-line); stroke-width: 1.4; transform-origin: 86px 38px; opacity: 0; transform: translate(-3px, 3px) scale(.3); }',
		'.bpm-brow { transform-origin: 58px 46px; opacity: 0; transform: translateY(2px) scale(.6); } .bpm-mb { transform-origin: 49px 46px; opacity: 0; transform: translateY(-2px); stroke-width: 2.4; }',
		'.bpm-lid { transform-origin: 0 0; } .bpm-happy { opacity: 0; ' + T + ' } .bpm-lid { ' + T + ' }',
		'.bpm-drift { animation: bpm-drift 2.2s ease-in-out infinite; } .bpm-look { animation: bpm-look 9s ease-in-out infinite; }',
		'.bpm-m { transform-origin: 0 0; opacity: 0; transform: scale(.4); } .bpm-smile { opacity: 1; transform: none; }',
		'.bpm-arm-r .bpm-tap { animation: bpm-tap-r .3s ease-in-out infinite; } .bpm-arm-l .bpm-tap { animation: bpm-tap-l .3s ease-in-out -.15s infinite; }',
		'.bpm-kb { transform-origin: 50px 84px; opacity: 0; transform: translateY(5px) scale(.5); }',
		'.bpm-kd1 { animation: bpm-key .6s ease-in-out infinite; } .bpm-kd2 { animation: bpm-key .6s ease-in-out -.3s infinite; }',
		' .bpm-kd3 { animation: bpm-key .6s ease-in-out -.15s infinite; } .bpm-kd4 { animation: bpm-key .6s ease-in-out -.45s infinite; }',
		// gum parts: their static (reduced-motion) look is mid-blow, purse + full bubble; the keyframes run the 3.2 s cycle
		'.bpm-gum { opacity: 0; } .bpm-gl, .bpm-gchew-m { transform-origin: 0 0; } .bpm-gchew, .bpm-gbits { opacity: 0; }',
		'.bpm-gchew { animation: bpm-gchew 3.2s linear infinite; } .bpm-gchew-m { animation: bpm-chew .3s ease-in-out infinite alternate; }',
		'.bpm-gpurse { animation: bpm-gpurse 3.2s linear infinite; } .bpm-gbub { animation: bpm-gbub 3.2s ease-out infinite; } .bpm-gbits { animation: bpm-gbits 3.2s linear infinite; }',
		'.bpm-cards { transform-origin: 52px 88px; opacity: 0; transform: translateY(5px) scale(.5); }',
		'.bpm-arm-r .bpm-deal { animation: bpm-pat 1.3s ease-in-out infinite; } .bpm-arm-r .bpm-wv { transform-origin: 21px 65px; animation: bpm-wave .42s ease-in-out infinite alternate; }',
		'.bpm-arm-l .bpm-deal { animation: bpm-deal 5.2s infinite; } .bpm-cmove { animation: bpm-cmove 5.2s infinite; }',
		'.bpm-ask { transform-origin: 79px 31px; opacity: 0; transform: translate(-3px, 6px) scale(.3); }',
		'.bpm-askbob { animation: bpm-askbob 3.2s ease-in-out infinite; } .bpm-askq { transform-origin: 88.4px 15px; animation: bpm-askq 2.4s ease-in-out infinite; }',
		'.bpm-zz { opacity: 0; } .bpm-z { transform-origin: 0 0; opacity: 0; animation: bpm-z 3s ease-out infinite; } .bpm-z2 { animation-delay: -1s; } .bpm-z3 { animation-delay: -2s; }',
		'.bpm.bpm-blink .bpm-lid, .bpm.bpm-blink .bpm-scl { animation: bpm-blink 170ms ease-in-out; }',
		// poses
		'.bpm[data-state=thinking] { --bpm-drift: 1; }',
		'.bpm[data-state=thinking] .bpm-body { transform: rotate(-6deg); }',
		'.bpm[data-state=thinking] .bpm-eyes { transform: translate(2.4px, -2.6px); }',
		'.bpm[data-state=thinking] .bpm-arm-r { transform: translate(10px, 5px) rotate(-80deg); } .bpm[data-state=thinking] .bpm-brow { opacity: 1; transform: none; }',
		'.bpm[data-state=thinking] .bpm-smile { opacity: 0; transform: scale(.4); } .bpm[data-state=thinking] .bpm-o { opacity: 1; transform: none; }',
		'.bpm[data-state=aha] .bpm-body { transform: translateY(-3px) scale(1.04); transition-timing-function: cubic-bezier(.3,1.8,.5,1); }',
		'.bpm[data-state=aha] .bpm-arm-l { transform: translate(8px, -10px) rotate(-115deg); } .bpm[data-state=aha] .bpm-arm-r { transform: translate(-8px, -10px) rotate(115deg); }',
		' .bpm[data-state=aha] .bpm-finger { transform: none; }',
		'.bpm[data-state=aha] .bpm-lid { transform: scaleY(.1); opacity: 0; } .bpm[data-state=aha] .bpm-happy { opacity: 1; }',
		'.bpm[data-state=aha] .bpm-smile { opacity: 0; transform: scale(.4); } .bpm[data-state=aha] .bpm-grin { opacity: 1; transform: none; }',
		'.bpm[data-state=writing] { --bpm-write: 1; }',
		'.bpm[data-state=writing] .bpm-body { transform: rotate(-3deg); } .bpm[data-state=writing] .bpm-eyes { transform: translate(-1px, 2.8px); }',
		'.bpm[data-state=writing] .bpm-lid { transform: scaleY(.8); } .bpm[data-state=writing] .bpm-smile { transform: scale(.75); }',
		'.bpm[data-state=writing] .bpm-arm-r { transform: translate(13.7px, 7.2px) rotate(-60deg); } .bpm[data-state=writing] .bpm-arm-l { transform: translate(-13.7px, 6.2px) rotate(60deg); }',
		'.bpm[data-state=writing] .bpm-kb { opacity: 1; transform: none; }',
		'.bpm[data-state=gum] .bpm-lid { transform: scaleY(.55); } .bpm[data-state=gum] .bpm-smile { opacity: 0; transform: scale(.4); } .bpm[data-state=gum] .bpm-gum { opacity: 1; }',
		// asleep: slow on the way in (lids droop, head settles); leaving uses the next state's fast transitions, a quick wake
		'.bpm[data-state=asleep] { --bpm-sleep: 1; }',
		'.bpm[data-state=asleep] .bpm-body { transform: translate(1px, 3px) rotate(7deg) scale(1.02, .96); transition: transform 550ms cubic-bezier(.4,0,.3,1); }',
		'.bpm[data-state=asleep] .bpm-eyes { transform: translateY(1.4px); transition: transform 450ms; }',
		// the lid/happy end values differ from aha's and wave's by a hair on purpose: a transition whose end value equals the new
		// target keeps running with ITS (slow, delayed) timing, so a quick asleep->aha/wave cut would otherwise take ~0.5 s
		'.bpm[data-state=asleep] .bpm-lid { transform: scaleY(.11); opacity: .001; transition: transform 420ms ease-in, opacity 120ms 360ms; }',
		'.bpm[data-state=asleep] .bpm-happy { opacity: .999; transform: translateY(.6px) scaleY(-1); transition: opacity 120ms 360ms; }',
		'.bpm[data-state=asleep] .bpm-smile { opacity: 0; transform: scale(.4); } .bpm[data-state=asleep] .bpm-o { opacity: 1; transform: scale(.7); }',
		'.bpm[data-state=asleep] .bpm-zz { opacity: 1; transition-delay: 300ms; }',
		// asking (owner: no finger, all in the eyes): white eyes, pupils pushed into the top-left corner (opposite the head tilt),
		// held for minutes with an occasional slow glance across to the top-right (.bpm-look, gated by --bpm-look); a small pressed "hmm" mouth
		'.bpm[data-state=asking] { --bpm-look: 1; }',
		'.bpm[data-state=asking] .bpm-body { transform: rotate(4deg); } .bpm[data-state=asking] .bpm-eyes { transform: translate(.4px, -.6px); }',
		'.bpm[data-state=asking] .bpm-sclera { opacity: 1; transform: none; } .bpm[data-state=asking] .bpm-pupil { transform: translate(-1.6px, -2px) scale(.62); }',
		'.bpm[data-state=asking] .bpm-smile { opacity: 0; transform: scale(.4); } .bpm[data-state=asking] .bpm-flat { opacity: 1; transform: translateX(1.4px) scaleX(.55); }',
		'.bpm[data-state=asking] .bpm-ask { opacity: 1; transform: none; } .bpm[data-state=asking].bpm-blink .bpm-lid, .bpm[data-state=asking].bpm-blink .bpm-scl { animation-duration: 440ms; }',
		// solitaire: eyes down on the cards, arm-l moving them while arm-r steadies col 1 (a slow pat, .bpm-pat); cards fade/slide in and out with the pose
		'.bpm[data-state=solitaire] { --bpm-cards: 1; }',
		'.bpm[data-state=solitaire] .bpm-body { transform: rotate(-2deg); } .bpm[data-state=solitaire] .bpm-eyes { transform: translate(1.5px, 3.2px); }',
		'.bpm[data-state=solitaire] .bpm-lid { transform: scaleY(.85); } .bpm[data-state=solitaire] .bpm-smile { transform: scale(.75); }',
		'.bpm[data-state=solitaire] .bpm-arm-r { transform: translate(7.3px, 4.4px) rotate(-50deg); }',
		'.bpm[data-state=solitaire] .bpm-arm-l { transform: translate(-16.7px, 4.2px) rotate(60deg); } .bpm[data-state=solitaire] .bpm-cards { opacity: 1; transform: none; }',
		// wave (login greeting beat): arm-r up like aha's cheer, its hand swinging side to side about the shoulder (.bpm-wv,
		// gated by --bpm-wave), happy squint, open grin, a small overshoot bounce
		'.bpm[data-state=wave] { --bpm-wave: 1; }',
		'.bpm[data-state=wave] .bpm-body { transform: translateY(-2px) scale(1.03); transition-timing-function: cubic-bezier(.3,1.8,.5,1); }',
		'.bpm[data-state=wave] .bpm-arm-r { transform: translate(-6px, -11px) rotate(125deg); }',
		'.bpm[data-state=wave] .bpm-lid { transform: scaleY(.1); opacity: 0; } .bpm[data-state=wave] .bpm-happy { opacity: 1; }',
		'.bpm[data-state=wave] .bpm-smile { opacity: 0; transform: scale(.4); } .bpm[data-state=wave] .bpm-grin { opacity: 1; transform: none; }',
		'.bpm[data-state=oops] .bpm-body { transform: translateX(2px) rotate(8deg) scale(1.03, .93); }',
		'.bpm[data-state=oops] .bpm-arm-r { transform: translate(3px, -1px) rotate(130deg); } .bpm[data-state=oops] .bpm-arm-l { transform: translate(-3px, -1px) rotate(-130deg); }',
		'.bpm[data-state=oops] .bpm-sweat { opacity: 1; transform: none; }',
		'.bpm[data-state=oops] .bpm-eyes { transform: translate(-3.6px, 1px) scale(1.1); }',
		'.bpm[data-state=oops] .bpm-smile { opacity: 0; transform: scale(.4); } .bpm[data-state=oops] .bpm-wavy { opacity: 1; transform: none; }',
		// the "aha" bubble: HTML beside the SVG so the text stays crisp
		'.bpm-bubble { position: absolute; left: 88%; top: 2%; padding: .1em .55em; border-radius: .8em .8em .8em .15em; background: var(--panel); border: 1px solid var(--line); color: var(--ink); font: 700 max(11px, calc(var(--bpm-size) * .12)) system-ui, sans-serif; white-space: nowrap; pointer-events: none; z-index: 70; opacity: 0; transform: scale(.4); transform-origin: 0 100%; transition: opacity 120ms, transform 160ms cubic-bezier(.3,1.6,.5,1); }',
		'.bpm[data-state=aha] .bpm-bubble { opacity: 1; transform: none; }',
		// bolts: hidden unless thinking AND switched on by heat(n); each buzzes (jitter + flicker bursts), 4 period variants, staggered
		'.bpm-bolts, .bpm-wdots { opacity: 0; } .bpm-bolt { opacity: 0; transform-origin: 0 0; } .bpm-bolt-p { fill: #f7c82b; stroke: var(--bpm-line); stroke-width: .7; stroke-linejoin: round; }',
		'.bpm-bolt-big .bpm-bolt-p { stroke-width: .3; } .bpm-sm .bpm-bolt-p { stroke-width: 1; } .bpm-sm .bpm-bolt { transform: scale(1.15); } .bpm-sm .bpm-bolt-big { transform: none; } .bpm-sm .bpm-bolt-big .bpm-bolt-p { stroke-width: .4; }',
		'.bpm[data-state=thinking] .bpm-bolts { opacity: 1; } .bpm[data-state=thinking] .bpm-bolt.bpm-on { opacity: 1; }',
		// gems: hidden unless thinking AND switched on by gems(list); each bobs on its own staggered delay
		'.bpm-gems { opacity: 0; } .bpm[data-state=thinking] .bpm-gems { opacity: 1; } .bpm-gem { display: none; transform-origin: 0 0; }',
		'.bpm-gem.bpm-on { display: inline; animation: bpm-gem 1.6s ease-in-out infinite; } .bpm-gem-b { stroke: var(--bpm-line); stroke-width: 1; stroke-linejoin: round; }',
		'.bpm-gem-f { fill: none; stroke: var(--bpm-line); stroke-width: .45; stroke-linejoin: round; opacity: .55; } .bpm-gem-s { fill: #fff; opacity: .85; }',
		'.bpm-gem-n { font: 700 9px system-ui, sans-serif; fill: var(--bpm-line); stroke: var(--bpm-halo); stroke-width: 2.2px; stroke-linejoin: round; paint-order: stroke; }',
		'.bpm-sm .bpm-gem-b { stroke-width: 1.5; } .bpm-sm .bpm-gem-f, .bpm-sm .bpm-gem-s { display: none; }',
		'@keyframes bpm-gem { 0%, 100% { transform: translateY(0) scale(1); } 50% { transform: translateY(-1.3px) scale(1.08); } }',
		'.bpm-bolt.bpm-on { animation: bpm-buzz 0.9s linear infinite; } .bpm-bolt.bpm-on.bpm-bolt1 { animation-duration: .7s; } .bpm-bolt.bpm-on.bpm-bolt2 { animation-duration: 1.1s; } .bpm-bolt.bpm-on.bpm-bolt3 { animation-duration: .55s; }',
		// wondering: eyes up and to the side with slow glances across, slow head tilt, small pressed mouth, thought dots pulsing
		'.bpm[data-state=wondering] { --bpm-look: 1; }',
		'.bpm[data-state=wondering] .bpm-body { animation: bpm-wtilt 7s ease-in-out infinite; } .bpm[data-state=wondering] .bpm-eyes { transform: translate(2px, -2.4px); }',
		'.bpm[data-state=wondering] .bpm-smile { opacity: 0; transform: scale(.4); } .bpm[data-state=wondering] .bpm-flat { opacity: 1; transform: translateX(1.4px) scaleX(.55); }',
		'.bpm[data-state=wondering] .bpm-wdots { opacity: 1; } .bpm-wd { fill: var(--bpm-paper); stroke: var(--bpm-line); stroke-width: 1; animation: bpm-wd 2.4s ease-in-out infinite; } .bpm-wd2 { animation-delay: .35s; } .bpm-wd3 { animation-delay: .7s; }',
		'@keyframes bpm-buzz { 0% { transform: translate(0, 0) scale(1); opacity: 1; } 8% { transform: translate(.9px, -.7px) scale(1.15); } 16% { transform: translate(-.8px, .6px) rotate(8deg); opacity: .3; } 24% { transform: translate(.6px, .8px) scale(.9); opacity: 1; }' +
		' 32% { transform: translate(-.7px, -.5px) rotate(-8deg); } 40%, 62% { transform: none; opacity: 1; } 64% { opacity: 0; } 70% { opacity: 1; transform: translate(.7px, .4px) scale(1.2); } 78% { transform: translate(-.5px, -.7px); opacity: .4; } 100% { transform: none; opacity: 1; } }',
		// checkpoint: the static look (reduced motion) is hands on the raised handle; the keyframes: prep, the one push, the one star flash, then chunks on a loop; the brain stays gone until the state ends (rig.regrow() brings it back)
		'.bpm-tnt { transform-origin: 50px 90px; opacity: 0; transform: translateY(5px) scale(.5); } .bpm-bx { transform-origin: 41px 47px; }',
		'.bpm-plg-h { fill: none; stroke: var(--bpm-halo); stroke-width: 9; stroke-linecap: round; } .bpm-plg-o { fill: none; stroke: var(--bpm-line); stroke-width: 5; stroke-linecap: round; }',
		'.bpm-plg-i { fill: none; stroke: var(--bpm-blue); stroke-width: 2; stroke-linecap: round; }',
		'.bpm-tnt-h { fill: var(--bpm-halo); stroke: var(--bpm-halo); stroke-width: 6; } .bpm-tnt-b { fill: var(--bpm-tongue); stroke: var(--bpm-line); stroke-width: 2; } .bpm-tnt-l { fill: var(--bpm-paper); }',
		'.bpm-flash { fill: #ffd84a; stroke: var(--bpm-line); stroke-width: 1.6; stroke-linejoin: round; } .bpm-chunk { fill: var(--bpm-pink); stroke: var(--bpm-line); stroke-width: 1.4; }',
		'.bpm-flash, .bpm-chunk { transform-origin: 0 0; opacity: 0; }',
		'.bpm[data-state=checkpoint] .bpm-tnt { opacity: 1; transform: none; }',
		// Checkpoint timeline (owner 2026-11-13). Prep, 0 - 2.32 s: the handle is held up and pumped a little with the big bolt buzzing on the
		// head. Press, 2.32 - 3.1 s: wind-up, then the handle goes down and the first burst fires at 3.1 s (the pink brain bursts once and
		// stays gone, one-shot `both` fill) with the big star flash, shown ONCE. The handle is pushed once and held down (`forwards`), no
		// pumping. From 3.1 s until the state is left only the small bits loop: two chunk sets on a 1 s loop half a period apart, so
		// fresh chunks fly every 0.5 s while the previous set is still falling.
		'.bpm[data-state=checkpoint] .bpm-arm-r { transform: translate(16.7px, .2px) rotate(-60deg); animation: bpm-ck-ar0 2.32s ease-in-out 1, bpm-ck-ar .78s ease-in-out 2.32s 1 forwards; }',
		'.bpm[data-state=checkpoint] .bpm-arm-l { transform: translate(-16.7px, -.8px) rotate(60deg); animation: bpm-ck-al0 2.32s ease-in-out 1, bpm-ck-al .78s ease-in-out 2.32s 1 forwards; }',
		'.bpm[data-state=checkpoint] .bpm-plg { transform: translateY(-3px); animation: bpm-ck-plg0 2.32s ease-in-out 1, bpm-ck-plg .78s ease-in-out 2.32s 1 forwards; } .bpm[data-state=checkpoint] .bpm-body { animation: bpm-ck-body .78s ease-in-out 2.32s 1 forwards; }',
		'.bpm[data-state=checkpoint] .bpm-bx { animation: bpm-ck-brain 2s ease-out 2.32s 1 both; } .bpm[data-state=checkpoint] .bpm-flash { animation: bpm-ck-flash .5s ease-out 3.1s 1; }',
		'.bpm[data-state=checkpoint] .bpm-chunk { animation: bpm-ck-chunk 1s ease-out 3.1s infinite; } .bpm[data-state=checkpoint] .bpm-chunk2 { animation-delay: 3.6s; }',
		'.bpm[data-state=checkpoint] .bpm-bolts { animation: bpm-ck-bolts 3.1s linear 1 both; } .bpm[data-state=checkpoint] .bpm-bolt-big { animation: bpm-buzz .9s linear infinite; }',
		// the face is mischievous (owner 2026-11-13): slanted brows, half-closed lids, a sideways glance and a lopsided smirk
		'.bpm[data-state=checkpoint] .bpm-mb { opacity: .85; transform: translateY(-1.2px) scaleY(.45); } .bpm[data-state=checkpoint] .bpm-lid { transform: scaleY(.88); } .bpm[data-state=checkpoint] .bpm-pupil { transform: translate(1.5px, .9px); }',
		'.bpm[data-state=checkpoint] .bpm-smile { opacity: 0; transform: scale(.4); } .bpm[data-state=checkpoint] .bpm-smirk { opacity: 1; transform: none; }',
		// regrow (rig.regrow(), a one-shot over any state): the pink brain is gone, then grows back from the seam in 2 s - played when a
		// session's checkpoint ends and its /clear runs (owner 2026-11-12)
		'.bpm.bpm-regrow .bpm-bx { animation: bpm-regrow 2s ease-out both; }',
		'@keyframes bpm-regrow { 0%, 12% { transform: scale(0); opacity: 1; } 80% { transform: scale(1.1); opacity: 1; } 90% { transform: scale(.97); opacity: 1; } 100% { transform: none; opacity: 1; } }',
		'@keyframes bpm-ck-ar { 0%, 64% { transform: translate(16.7px, .2px) rotate(-60deg); } 77% { transform: translate(16.7px, -1px) rotate(-60deg); } 100% { transform: translate(16.7px, 8.2px) rotate(-60deg); } }',
		'@keyframes bpm-ck-ar0 { 0%, 100% { transform: translate(16.7px, .2px) rotate(-60deg); } 20%, 60% { transform: translate(16.7px, -1.2px) rotate(-60deg); } 40%, 80% { transform: translate(16.7px, .8px) rotate(-60deg); } }',
		'@keyframes bpm-ck-al { 0%, 64% { transform: translate(-16.7px, -.8px) rotate(60deg); } 77% { transform: translate(-16.7px, -2px) rotate(60deg); } 100% { transform: translate(-16.7px, 7.2px) rotate(60deg); } }',
		'@keyframes bpm-ck-al0 { 0%, 100% { transform: translate(-16.7px, -.8px) rotate(60deg); } 20%, 60% { transform: translate(-16.7px, -2.2px) rotate(60deg); } 40%, 80% { transform: translate(-16.7px, -.2px) rotate(60deg); } }',
		'@keyframes bpm-ck-plg { 0%, 64% { transform: translateY(-3px); } 77% { transform: translateY(-4.2px); } 100% { transform: translateY(5px); } }',
		'@keyframes bpm-ck-plg0 { 0%, 100% { transform: translateY(-3px); } 20%, 60% { transform: translateY(-4.4px); } 40%, 80% { transform: translateY(-2.4px); } }',
		'@keyframes bpm-ck-body { 0%, 54% { transform: none; } 77% { transform: translateY(-2px) scale(.98, 1.03); } 100% { transform: translateY(1.5px) scale(1.04, .94); } }',
		'@keyframes bpm-ck-brain { 0%, 39% { transform: none; opacity: 1; } 43% { transform: scale(1.15); opacity: 1; } 54% { transform: scale(1.7); opacity: 0; } 55%, 100% { transform: scale(0); opacity: 0; } }',
		'@keyframes bpm-ck-flash { 0% { transform: scale(.4) rotate(-10deg); opacity: 1; } 45% { transform: scale(1.3) rotate(8deg); opacity: 1; } 90%, 100% { transform: scale(1.6) rotate(14deg); opacity: 0; } }',
		'@keyframes bpm-ck-bolts { 0%, 96% { opacity: 1; } 100% { opacity: 0; } }',
		'@keyframes bpm-ck-chunk { 0% { transform: scale(.3); opacity: 0; } 6% { transform: scale(.6); opacity: 1; } 50% { transform: translate(var(--dx), var(--dy)); opacity: 1; animation-timing-function: linear; }' +
		' 80% { opacity: 1; } 100% { transform: translate(calc(var(--dx) * 1.3), calc(var(--dy) * 1.3 + 20px)) scale(.5); opacity: 0; } }',
		'@keyframes bpm-wtilt { 0%, 100% { transform: rotate(3deg); } 50% { transform: rotate(8deg); } }',
		'@keyframes bpm-wd { 0%, 100% { transform: scale(.75); opacity: .55; } 40% { transform: scale(1.2); opacity: 1; } }',
		'@keyframes bpm-breathe { 50% { transform: scale(1.012, 1.03); } }',
		'@keyframes bpm-drift { 0%, 100% { transform: none; } 33% { transform: translate(calc(var(--bpm-drift) * 1.3px), calc(var(--bpm-drift) * -.5px)); } 66% { transform: translate(calc(var(--bpm-drift) * -.9px), calc(var(--bpm-drift) * .4px)); } }',
		// a tap pushes each hand a little further along its own arm (arm-local frame); --bpm-write gates it to zero outside writing
		'@keyframes bpm-tap-r { 0%, 100% { transform: none; } 50% { transform: translate(calc(var(--bpm-write) * -.8px), calc(var(--bpm-write) * 1.5px)); } }',
		'@keyframes bpm-tap-l { 0%, 100% { transform: none; } 50% { transform: translate(calc(var(--bpm-write) * .8px), calc(var(--bpm-write) * 1.5px)); } }',
		'@keyframes bpm-key { 0%, 50%, 100% { transform: none; fill: var(--bpm-paper); } 25% { transform: translateY(.7px); fill: var(--bpm-blue); } }',
		// asleep: a slow deep breath with a small nod on top of the normal breathe, scaled to zero by --bpm-sleep outside asleep
		'@keyframes bpm-snooze { 0%, 100% { transform: none; } 45% { transform: translateY(calc(var(--bpm-sleep) * 1.4px)) rotate(calc(var(--bpm-sleep) * 2.4deg)) scale(calc(1 + var(--bpm-sleep) * .03), calc(1 + var(--bpm-sleep) * .065)); } }', // owner 2026-10-30: the sleep swell +3% (was 1, 1.035)
		'@keyframes bpm-look { 0%, 52%, 90%, 100% { transform: none; } 60%, 80% { transform: translate(calc(var(--bpm-look) * 5.2px), calc(var(--bpm-look) * .4px)); } }',
		// hand path (world): hover, reach col 3, grip, arc over, land on col 2, settle, back, pause; written in arm-l's frame
		'@keyframes bpm-deal { 0%, 60%, 100% { transform: none; }' +
		' 10% { transform: translate(calc(var(--bpm-cards) * 5.77px), calc(var(--bpm-cards) * -3.6px)); } 14% { transform: translate(calc(var(--bpm-cards) * 6.2px), calc(var(--bpm-cards) * -3.35px)); }' +
		' 20% { transform: translate(calc(var(--bpm-cards) * 0.81px), calc(var(--bpm-cards) * -3px)); } 32% { transform: translate(calc(var(--bpm-cards) * -2.43px), calc(var(--bpm-cards) * 3.21px)); }' +
		' 40% { transform: translate(calc(var(--bpm-cards) * 1.89px), calc(var(--bpm-cards) * 10.33px)); } 44% { transform: translate(calc(var(--bpm-cards) * 2.41px), calc(var(--bpm-cards) * 10.63px)); }' +
		' 50% { transform: translate(calc(var(--bpm-cards) * 1.89px), calc(var(--bpm-cards) * 10.33px)); } }',
		// the moving card = the hand's world offset minus the grip point (6, 3.7) while carried; parked on col 2, back to col 3 unseen
		'@keyframes bpm-cmove { 0%, 14% { transform: none; opacity: 1; } 20% { transform: translate(-3px, -4.5px); } 32% { transform: translate(-10px, -4.2px); }' +
		' 40% { transform: translate(-14px, 3.1px); } 44% { transform: translate(-14px, 3.7px); } 50%, 90% { transform: translate(-14px, 3.6px); opacity: 1; }' +
		' 93% { transform: translate(-14px, 3.6px); opacity: 0; } 94% { transform: none; opacity: 0; } }',
		'@keyframes bpm-wave { from { transform: rotate(calc(var(--bpm-wave) * -16deg)); } to { transform: rotate(calc(var(--bpm-wave) * 16deg)); } }',
		// arm-r's steadying pat on col 1, along its own arm (arm-local frame)
		'@keyframes bpm-pat { 0%, 40%, 100% { transform: none; } 20% { transform: translate(calc(var(--bpm-cards) * -.6px), calc(var(--bpm-cards) * 1.1px)); } }',
		'@keyframes bpm-askbob { 0%, 100% { transform: none; } 50% { transform: translate(.6px, -1.4px); } }',
		'@keyframes bpm-askq { 0%, 100% { transform: rotate(-9deg); } 50% { transform: rotate(9deg); } }',
		'@keyframes bpm-z { 0% { opacity: 0; transform: scale(.5); } 20%, 70% { opacity: 1; } 100% { opacity: 0; transform: translate(8px, -17px) scale(1.25); } }',
		'@keyframes bpm-chew { from { transform: scale(1.15, .6); } to { transform: translateY(.6px) scale(.85, 1.3); } }',
		'@keyframes bpm-gchew { 0%, 11.25% { opacity: 1; } 13%, 92.5% { opacity: 0; } 94.5%, 100% { opacity: 1; } }',
		'@keyframes bpm-gpurse { 0%, 11.25% { opacity: 0; } 13%, 91.5% { opacity: 1; } 92.5%, 100% { opacity: 0; } }',
		'@keyframes bpm-gbub { 0%, 13.1% { transform: scale(0); } 65.6% { transform: none; } 73.1% { transform: scale(1.07, .94); } 80.6% { transform: scale(.95, 1.06); } 86.25% { transform: scale(1.04, .97); } 90.9% { transform: scale(1.14); } 91.9%, 100% { transform: scale(0); } }',
		'@keyframes bpm-gbits { 0%, 90.9% { opacity: 0; } 91.9%, 98% { opacity: 1; } 100% { opacity: 0; } }',
		'@keyframes bpm-blink { 50% { transform: scaleY(.1); } }',
		'@media (prefers-reduced-motion: reduce) { .bpm, .bpm *, .bpm-bubble { transition: none !important; animation: none !important; }',
		'  .bpm-cmove { transform: translate(-6px, -3.7px); } .bpm-z { opacity: 1; } .bpm-z1 { transform: scale(.6); } .bpm-z2 { transform: translate(4px, -8px) scale(.85); } .bpm-z3 { transform: translate(8px, -16px) scale(1.1); } }'
	].join('\n');
	var reduce = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
	function mount(el, opts) {
		if (!document.getElementById('bpm-style')) { var st = document.createElement('style'); st.id = 'bpm-style'; st.textContent = CSS; document.head.appendChild(st); }
		var size = (opts && opts.size) || 40;
		var root = document.createElement('span'); root.className = 'bpm' + (size < 64 ? ' bpm-sm' : ''); root.dataset.state = 'idle';
		root.style.setProperty('--bpm-size', size + 'px');
		root.innerHTML = SVG + '<span class="bpm-bubble">aha</span>';
		el.appendChild(root);
		var blinkT = 0, unblinkT = 0, dead = false;
		function blink() { // a JS timer, not a fixed keyframe period, so blinks land every 4-7 s at random
			blinkT = setTimeout(function () {
				if (dead) return;
				if (!reduce.matches) { root.classList.add('bpm-blink'); unblinkT = setTimeout(function () { root.classList.remove('bpm-blink'); }, root.dataset.state === 'asking' ? 470 : 200); } // asking blinks slowly
				blink();
			}, 4000 + Math.random() * 3000);
		}
		blink();
		function set(state) {
			if (STATES.indexOf(state) < 0 || root.dataset.state === state) return;
			root.dataset.state = state;
			if (state !== 'thinking') { heat(0); gems(0); }
			if (state === 'gum') [].forEach.call(root.querySelectorAll('.bpm-gl'), function (n) { // gum's cycle starts from the top
				if (n.getAnimations) n.getAnimations().forEach(function (a) { a.currentTime = 0; });
			});
		}
		var bolts = root.querySelectorAll('.bpm-bolt'), gemAt = root.querySelectorAll('.bpm-gem-at'), gemN = root.querySelector('.bpm-gem-n');
		function heat(n) { // 0..12 bolts: the big centre one first, then the small ones over the brain/forehead/above the head; shown only while thinking (set() leaves the count, the CSS gates by state)
			n = Math.max(0, Math.min(12, Math.floor(Number(n)) || 0));
			[].forEach.call(bolts, function (b, i) { b.classList.toggle('bpm-on', i < n); });
		}
		function gems(list) { // one gem per running subagent, coloured by its model: an array of model names ('' = the session's own), or a count; shown only while thinking
			if (!Array.isArray(list)) list = Array.apply(null, Array(Math.max(0, Number(list) || 0))).map(function () { return ''; });
			// more than the row holds: GEM_MAX - 2 gems, then one gem with "x<the rest>" in the last two slots
			var more = list.length > GEM_MAX ? list.length - (GEM_MAX - 2) : 0;
			if (more) list = list.slice(0, GEM_MAX - 1);
			gemN.textContent = more ? 'x' + more : '';
			if (more) gemN.setAttribute('x', (GEM_X0 + (GEM_MAX - 2) * GEM_DX + 5.4).toFixed(1));
			[].forEach.call(gemAt, function (g, i) {
				var on = i < list.length, gem = g.firstChild;
				gem.classList.toggle('bpm-on', on);
				if (!on) return;
				g.setAttribute('transform', 'translate(' + (GEM_X0 + i * GEM_DX).toFixed(1) + ' ' + GEM_Y + ')');
				gem.querySelector('.bpm-gem-b').setAttribute('fill', GEM_FILL[gemKind(list[i])]);
			});
		}
		var regrowT = null;
		function regrow() { // the brain is cleared and rebuilds in 2 s (see .bpm-regrow)
			clearTimeout(regrowT); root.classList.remove('bpm-regrow'); void root.offsetWidth; root.classList.add('bpm-regrow');
			regrowT = setTimeout(function () { root.classList.remove('bpm-regrow'); }, 2100);
		}
		return { set: set, heat: heat, gems: gems, regrow: regrow, destroy: function () { dead = true; clearTimeout(blinkT); clearTimeout(unblinkT); root.remove(); } };
	}
	window.BPMascot = { states: STATES, beats: { aha: 1400, oops: 1200, gum: 3200, wave: 2200 }, mount: mount };
})();
