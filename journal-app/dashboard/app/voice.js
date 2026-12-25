import { BOOT, BP, api, el, toast } from './core.js';
// ---- mic: voice → query, auto-sent on a speech pause --------------------
// Capture mic PCM (ScriptProcessor — works in Brave/iOS where Web Speech is
// crippled), watch RMS for a ~1s pause to know speech ended, encode a 16kHz
// mono WAV in-browser, transcribe on the server (a resident whisper daemon, ~0.7s),
// drop the text into the box and fire it. No cloud STT, no extra deps.
function encodeWav16k(samples) {
	var buf = new ArrayBuffer(44 + samples.length * 2), v = new DataView(buf), i;
	function str(o, s) { for (i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); }
	str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE');
	str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
	v.setUint32(24, 16000, true); v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
	str(36, 'data'); v.setUint32(40, samples.length * 2, true);
	for (i = 0; i < samples.length; i++) { var x = Math.max(-1, Math.min(1, samples[i])); v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true); }
	var bin = '', bytes = new Uint8Array(buf);
	for (i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
	return btoa(bin);
}
function downsampleTo16k(buffer, inRate) {
	if (inRate === 16000) return buffer;
	var ratio = inRate / 16000, outLen = Math.round(buffer.length / ratio), out = new Float32Array(outLen);
	for (var i = 0; i < outLen; i++) {
		var start = Math.floor(i * ratio), end = Math.min(buffer.length, Math.floor((i + 1) * ratio)), sum = 0, n = 0;
		for (var j = start; j < end; j++) { sum += buffer[j]; n++; }
		out[i] = n ? sum / n : 0;
	}
	return out;
}
// Distill a spoken request to its keywords for a todo TITLE (2026-09-18): drop
// stopwords/filler ("can you please tell me how do I…"), keep the content
// words in spoken order, cap at 6. Punctuation is stripped so the result can
// never contain the '.' that createTodo splits "title. question" on.
var TITLE_STOP = {};
('a an the and or but of to in on at for with from by as is are was were be been being am do does did done have has had can could would should will shall may might must ' +
 'i me my mine you your yours we us our he him his she her it its they them their this that these those there here what which who whom whose when where why how ' +
 'please just really very some any all about into over under up down out off so than then too also let lets tell find give show make get want need like know think look see go ask ' +
 'if not no yes okay ok um uh hey hi oh well now').split(' ').forEach(function (w) { TITLE_STOP[w] = 1; });
export function keywordTitle(text) {
	var words = (text || '').replace(/[^\w\s'-]/g, ' ').split(/\s+/).filter(Boolean);
	var kept = words.filter(function (w) { return !TITLE_STOP[w.toLowerCase().replace(/'s$/, '')]; });
	if (!kept.length) kept = words;
	var t = kept.slice(0, 6).join(' ');
	return t ? t.charAt(0).toUpperCase() + t.slice(1) : '';
}
// shape (optional): transcript → the value dropped into the box before submit.
// THE LISTENING WINDOW (owner 2026-12-07; the red button alone was not enough): a large window says "Preparing…" while the
// microphone opens, "Speak now" once sound arrives, and closes by itself when the speaker is done. Its checkbox "Let me edit the
// text before it is sent" (ticked from the start for a member who chose that: BOOT.voice_review) turns THIS ask into a review:
// the text lands in the box and is not sent; the member edits it, sends it, or presses 🎤 again to add to it.
// onReview(text) (optional): where the text goes in a review when `input` is not a box the member can see (the New todo dialog).
export var bpVoiceBusy = 0; // spoken text on its way back from transcription: the quiet reload for a new build waits for it (hasUnsaved)
export function wireMic(btn, input, form, shape, onReview) {
	var active = null; // capture session or null
	var opening = false; // tapped, microphone not open yet
	var win = null; // the listening window while it is up: { ov, st, bar, cb, done }
	function closeWin() { if (win) { win.ov.remove(); win = null; } }
	function openWin() {
		var ov = el('div', 'bp-modal-ov bp-listen-ov'), m = el('div', 'bp-listen');
		var st = el('div', 'bp-listen-state', 'Preparing…'), meter = el('div', 'bp-listen-meter'), bar = el('div', 'bp-listen-bar'); meter.appendChild(bar);
		var lab = el('label', 'bp-listen-review'), cb = el('input'); cb.type = 'checkbox'; cb.checked = !!BOOT.voice_review;
		lab.appendChild(cb); lab.appendChild(document.createTextNode(' Let me edit the text before it is sent'));
		var acts = el('div', 'bp-listen-acts'), done = el('button', 'bp-ask-btn bp-ask-ok', 'Done'), cancel = el('button', 'bp-ask-btn', 'Cancel');
		done.type = 'button'; cancel.type = 'button'; done.disabled = true;
		done.addEventListener('click', function () { if (active) finish(active, true); });
		cancel.addEventListener('click', function () { if (active) finish(active, false); else { closeWin(); setState('idle'); } });
		acts.appendChild(cancel); acts.appendChild(done);
		m.appendChild(st); m.appendChild(meter); m.appendChild(lab); m.appendChild(acts); ov.appendChild(m); document.body.appendChild(ov);
		win = { ov: ov, st: st, bar: bar, cb: cb, done: done };
		return win;
	}
	function setState(s) { btn.textContent = s === 'rec' ? '⏹ Listening' : (s === 'busy' ? '… ' : '🎤 Ask'); btn.classList.toggle('rec', s === 'rec'); btn.classList.toggle('busy', s === 'busy'); }
	function stopTracks(a) { try { a.proc.disconnect(); a.src.disconnect(); a.ctx.close(); } catch (e) {} a.stream.getTracks().forEach(function (t) { t.stop(); }); }
	function finish(a, send) {
		if (a.done) return; a.done = true; if (a.timer) clearInterval(a.timer);
		var review = win ? win.cb.checked : !!BOOT.voice_review; // read before the window goes
		closeWin();
		stopTracks(a); active = null;
		if (!send || !a.spoke) { setState('idle'); return; }
		setState('busy');
		var flat = new Float32Array(a.len), o = 0;
		a.chunks.forEach(function (c) { flat.set(c, o); o += c.length; });
		var b64 = encodeWav16k(downsampleTo16k(flat, a.rate));
		bpVoiceBusy++;
		api('POST', BP + 'transcribe', { data: b64 }).then(function (r) {
			bpVoiceBusy--;
			setState('idle');
			var text = (r && r.text || '').trim();
			if (!text) { toast('Didn’t catch that', true); return; }
			if (review) { // not sent: the member edits it, sends it, or presses 🎤 again to add more
				if (onReview) onReview(text);
				else { var cur = (input.value || '').trim(); input.value = cur ? cur + ' ' + text : (shape ? shape(text) : text); try { input.focus(); } catch (e2) {} }
				toast('Edit it, then send. Press 🎤 again to add more.');
				return;
			}
			input.value = shape ? shape(text) : text;
			if (form.requestSubmit) form.requestSubmit(); else form.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
		}).catch(function (e) { bpVoiceBusy = Math.max(0, bpVoiceBusy - 1); setState('idle'); toast('transcribe failed: ' + e.message, true); });
	}
	btn.addEventListener('click', function () {
		if (active) { finish(active, false); return; } // tap again = cancel
		if (opening) return;
		// "Listening" is shown only once audio actually arrives (2026-11-21: a phone takes up to a second to open the
		// microphone, and words spoken in that gap were lost - "here's a check of" arrived as "to check").
		opening = true; setState('busy');
		var myWin = openWin();
		navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } }).then(function (stream) {
			if (win !== myWin) { stream.getTracks().forEach(function (t) { t.stop(); }); opening = false; return; } // cancelled while the microphone opened
			var Ctx = window.AudioContext || window.webkitAudioContext, ctx = new Ctx();
			var src = ctx.createMediaStreamSource(stream), proc = ctx.createScriptProcessor(4096, 1, 1);
			var a = { stream: stream, ctx: ctx, src: src, proc: proc, rate: ctx.sampleRate, chunks: [], len: 0, spoke: false, last: Date.now(), start: Date.now(), done: false };
			active = a; opening = false;
			if (ctx.state === 'suspended' && ctx.resume) ctx.resume();
			proc.onaudioprocess = function (e) {
				if (a.done) return;
				if (!a.live) { a.live = true; a.start = a.last = Date.now(); setState('rec'); if (win) { win.st.textContent = 'Speak now'; win.st.classList.add('go'); win.done.disabled = false; } }
				var d = e.inputBuffer.getChannelData(0), copy = new Float32Array(d.length); copy.set(d);
				a.chunks.push(copy); a.len += copy.length;
				var sum = 0; for (var i = 0; i < d.length; i++) sum += d[i] * d[i];
				var rms = Math.sqrt(sum / d.length);
				if (win) win.bar.style.width = Math.min(100, Math.round(rms * 700)) + '%'; // the level bar: proof the microphone hears them
				if (rms > 0.015) { a.last = Date.now(); a.spoke = true; }
			};
			src.connect(proc); proc.connect(ctx.destination);
			a.timer = setInterval(function () {
				var now = Date.now(), pause = voicePauseMs();
				if (!a.live) { if (now - a.start > 8000) { finish(a, false); toast('microphone gave no sound', true); } return; }
				if (a.spoke && now - a.last > pause) return finish(a, true);   // pause → send (the member's own length: voicePauseMs)
				if (!a.spoke && now - a.start > 6000) return finish(a, false); // no speech → give up
				if (now - a.start > Math.max(20000, pause * 8)) return finish(a, true); // hard cap: 20 s, longer for a member who pauses long
			}, 150);
		}).catch(function (e) { opening = false; closeWin(); setState('idle'); toast('mic unavailable: ' + e.message, true); });
	});
}

// The member's own listening pause (BOOT.voice_pause_ms, server routes/core.js voice/pause; owner 2026-12-07): how long every 🎤
// waits in silence before it sends. Default 1 s; people who pause longer set it themselves, by hand or by being measured.
function voicePauseMs() { var v = Number(BOOT.voice_pause_ms); return v >= 500 && v <= 10000 ? v : 1000; }
// The setting's block (Settings, and a page of the first-run wizard): a slider, and "Measure my pauses": the member talks the way
// they normally do, the longest silence INSIDE what they said is measured, and the wait becomes that plus one second (rounded to
// half a second, 1 to 10 s). Saved on every change. Nothing that is said leaves the browser: only loudness is looked at.
export function voicePauseBlock(opts) {
	var wrap = el('div', 'bp-vpause'), row = el('div', 'bp-vpause-row');
	var rng = el('input', 'bp-vpause-range'); rng.type = 'range'; rng.min = '0.5'; rng.max = '10'; rng.step = '0.5';
	var lab = el('span', 'bp-vpause-val'), msg = el('div', 'bp-wiz-note bp-vpause-msg', ''), saveT = 0, cap = null, btn = null;
	var said = el('div', 'bp-vpause-said', ''), saidN = 0; // what the member said, in quotes, above the analysis (owner 2026-12-16)
	function show(ms) { rng.value = String(ms / 1000); lab.textContent = 'Wait ' + (ms / 1000) + ' s of silence, then send'; }
	function set(ms, now) {
		show(ms); BOOT.voice_pause_ms = ms; clearTimeout(saveT);
		saveT = setTimeout(function () { api('POST', BP + 'voice/pause', { ms: ms }).catch(function (e) { toast(e.message, true); }); }, now ? 0 : 400);
	}
	// After a measurement the button offers to measure again; moving the slider by hand puts the button back and drops the
	// "Your longest pause was ..." line, which no longer describes the setting (owner 2026-12-16).
	var measured = false;
	function label() { return measured ? '🎤 Re-measure my pauses' : '🎤 Measure my pauses'; }
	rng.addEventListener('input', function () {
		set(Math.round(Number(rng.value) * 1000));
		measured = false; if (!cap) { if (btn) btn.textContent = label(); msg.textContent = ''; said.textContent = ''; saidN++; }
	});
	function stop(use) {
		var c = cap; if (!c) return; cap = null; clearInterval(c.timer);
		try { c.proc.disconnect(); c.src.disconnect(); c.ctx.close(); } catch (e) {}
		c.stream.getTracks().forEach(function (t) { t.stop(); });
		if (btn) { btn.textContent = label(); btn.classList.remove('rec'); }
		if (!use) return;
		if (!c.spoke) { msg.textContent = 'Nothing was heard. Try again, a little closer to the microphone.'; return; }
		var longest = c.gaps.length ? Math.max.apply(null, c.gaps) : 0;
		var ms = Math.max(1000, Math.min(10000, Math.round((longest + 1000) / 500) * 500));
		set(ms, true); measured = true; if (btn) btn.textContent = label();
		// The words come from the same voice route as 🎤 Ask; they arrive a moment after the analysis. No text = nothing shown.
		var flat = new Float32Array(c.len), o = 0, n = ++saidN;
		c.chunks.forEach(function (k) { flat.set(k, o); o += k.length; });
		api('POST', BP + 'transcribe', { data: encodeWav16k(downsampleTo16k(flat, c.rate)) }).then(function (r) {
			var text = (r && r.text || '').trim();
			if (text && n === saidN && document.body.contains(wrap)) said.textContent = '\u201c' + text + '\u201d';
		}, function () {});
		msg.textContent = (longest ? 'Your longest pause was ' + (Math.round(longest / 100) / 10) + ' s.' : 'You did not pause.') + ' The listener now waits ' + (ms / 1000) + ' s before it sends.';
	}
	function start() {
		msg.textContent = 'Opening the microphone…'; said.textContent = ''; saidN++;
		navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } }).then(function (stream) {
			var Ctx = window.AudioContext || window.webkitAudioContext, ctx = new Ctx();
			var src = ctx.createMediaStreamSource(stream), proc = ctx.createScriptProcessor(4096, 1, 1);
			var c = cap = { stream: stream, ctx: ctx, src: src, proc: proc, spoke: false, last: 0, gaps: [], t0: Date.now(), chunks: [], len: 0, rate: ctx.sampleRate };
			if (ctx.state === 'suspended' && ctx.resume) ctx.resume();
			proc.onaudioprocess = function (e) {
				if (cap !== c) return;
				var d = e.inputBuffer.getChannelData(0), sum = 0; for (var i = 0; i < d.length; i++) sum += d[i] * d[i];
				c.chunks.push(new Float32Array(d)); c.len += d.length; // kept for the words (at most a minute: the timer below stops it)
				if (Math.sqrt(sum / d.length) > 0.015) { // the same loudness line as the listener itself (wireMic)
					var now = Date.now();
					if (c.spoke && now - c.last > 300) c.gaps.push(now - c.last);
					c.last = now; c.spoke = true;
				}
			};
			src.connect(proc); proc.connect(ctx.destination);
			btn.textContent = '⏹ Done'; btn.classList.add('rec');
			msg.textContent = 'Listening. Say a sentence or two the way you normally talk, pauses included, then press Done.';
			c.timer = setInterval(function () {
				var now = Date.now();
				if (!document.body.contains(wrap)) return stop(false);                    // the dialog was closed
				if (!c.spoke && now - c.t0 > 12000) return stop(true);                    // nothing heard
				if ((c.spoke && now - c.last > 12000) || now - c.t0 > 60000) return stop(true); // long silence, or a minute: done
			}, 200);
		}).catch(function (e) { msg.textContent = 'The microphone is not available: ' + e.message; });
	}
	row.appendChild(rng); row.appendChild(lab); wrap.appendChild(row);
	if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
		btn = el('button', 'bp-ask-btn bp-vpause-mic', '🎤 Measure my pauses'); btn.type = 'button';
		btn.addEventListener('click', function () { if (cap) stop(true); else start(); });
		wrap.appendChild(btn);
	}
	wrap.appendChild(said); wrap.appendChild(msg);
	if (!(opts && opts.noReview)) { // not in the welcome wizard (owner 2026-12-16: keep it short; the box is in Settings)
		var rl = el('label', 'bp-vpause-review'), rc = el('input'); rc.type = 'checkbox'; rc.checked = !!BOOT.voice_review;
		rc.addEventListener('change', function () { BOOT.voice_review = rc.checked; api('POST', BP + 'voice/review', { on: rc.checked }).catch(function (e) { toast(e.message, true); }); });
		rl.appendChild(rc); rl.appendChild(document.createTextNode(' Show me the text so I can edit it before it is sent'));
		wrap.appendChild(rl);
	}
	show(voicePauseMs());
	return { node: wrap, close: function () { stop(false); } };
}
