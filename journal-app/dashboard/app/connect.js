import { BP, BRAND_SLUG, api, el } from './core.js';
import { showCopyFallback } from './ui.js';
import { loadOpenModels } from './models.js';
// ---- right page: project (ToDo.txt editor + Claude session, split) ------
// "Connect a computer" (docs/design/connect-computer.md): one small dialog for Windows, Mac and Linux. POST connect/code { os } -> the one line to
// paste; polls connect/machines every 2 s until a machine id that was not there at the start appears -> onConnected(machine). The timer dies
// with the dialog. The choice at the top is preselected from this browser's system; a new choice asks for a new code (the old one just expires).
var CONNECT_SYSTEMS = [
	// NOT Win+R (owner 2026-12-17): Windows refused to start PowerShell from the Run box ("cannot access the specified device, path, or
	// file"); pasting a download-and-run line into Run is what Windows now guards against. An administrator terminal always works.
	// The simple way first (owner 2026-12-17): ONE button, a file to open. The line and its terminal are behind "Paste a line instead".
	{ os: 'windows', label: 'Windows PC', dlHow: 'On that PC, download this file and open it. Choose Yes when Windows asks.', how: 'On that PC right-click the Start button and choose Terminal (Admin). Choose Yes, paste this line, and press Enter. (Windows 10: it is called Windows PowerShell (Admin).)' },
	{ os: 'mac', label: 'Mac', how: 'On that Mac open Terminal, paste this line, and press Enter. It asks for your Mac password once, to turn on Remote Login.' },
	{ os: 'linux', label: 'Linux computer', how: 'On that computer open a terminal, paste this line, and press Enter. It asks for your sudo password once, to install or start the ssh server.' }
];
// opts.model = { target: 'host:port' } is Connect a model on a NEW machine (docs/design/connect-model.md): same page, the code carries purpose
// 'model' and the target, and the poll watches connect/models (knownIds = connection ids) for a new connection that is 'connected'.
export function showConnectPC(knownIds, onConnected, opts) {
	var mdl = opts && opts.model;
	var ov = el('div', 'bp-modal-ov'), modal = el('div', 'bp-modal bp-ask');
	var head = el('div', 'bp-modal-head'); head.appendChild(el('span', 'bp-modal-title', mdl ? 'Connect a model' : 'Connect a computer'));
	var x = el('button', 'bp-modal-x', '✕'); x.type = 'button'; head.appendChild(x); modal.appendChild(head);
	var plat = String(navigator.platform || ''), curOs = /^Mac/.test(plat) ? 'mac' : /^Linux/.test(plat) && !/Android/i.test(navigator.userAgent || '') ? 'linux' : 'windows';
	var sysRow = el('div', 'bp-pc-sys'), sysBtns = {};
	CONNECT_SYSTEMS.forEach(function (sy) {
		var b = el('button', 'bp-ask-btn', sy.label); b.type = 'button'; sysBtns[sy.os] = b; sysRow.appendChild(b);
		b.addEventListener('click', function () { if (curOs !== sy.os && !finished) { curOs = sy.os; start(); } });
	});
	modal.appendChild(sysRow);
	var how = el('div', 'bp-ask-body'); modal.appendChild(how);
	var box = el('div', 'bp-pc-line'), copy = el('button', 'bp-ask-btn', 'Copy'); copy.type = 'button';
	var status = el('div', 'bp-connect-state'), again = el('button', 'bp-ask-btn', 'New line'); again.type = 'button';
	var acts = el('div', 'bp-ask-acts'), cancel = el('button', 'bp-ask-btn', 'Cancel'); cancel.type = 'button';
	var dl = el('a', 'bp-ask-btn bp-pc-dl', 'Download'); dl.setAttribute('download', 'connect-' + BRAND_SLUG + '.cmd'); // the server names the file the same way (routes/connect.js brandFile)
	dl.style.display = 'none';
	var other = el('div', 'bp-pc-other'), found = el('div', 'bp-pc-other');
	var pasteA = el('a', 'bp-pc-paste', 'Paste a line instead'), showLine = false, hasDl = false; pasteA.href = '#'; pasteA.style.display = 'none';
	pasteA.addEventListener('click', function (e) { e.preventDefault(); showLine = true; layout(); });
	var lineRow = el('div', 'bp-pc-linerow'); lineRow.appendChild(box); lineRow.appendChild(copy); lineRow.appendChild(dl);
	var spin = el('span', 'bp-navspin on'), wait = el('div', 'bp-pc-wait'); wait.appendChild(spin); wait.appendChild(status);
	modal.appendChild(lineRow); modal.appendChild(pasteA); modal.appendChild(other); modal.appendChild(wait); modal.appendChild(found); acts.appendChild(again); acts.appendChild(cancel); modal.appendChild(acts);
	ov.appendChild(modal); document.body.appendChild(ov);
	var timer = 0, expires = 0, gen = 0, finished = false;
	function stop() { if (timer) { clearInterval(timer); timer = 0; } }
	function close() { stop(); gen++; document.removeEventListener('keydown', onKey, true); ov.remove(); }
	function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); close(); } }
	document.addEventListener('keydown', onKey, true);
	x.addEventListener('click', close); cancel.addEventListener('click', close);
	ov.addEventListener('mousedown', function (e) { if (e.target === ov) close(); });
	copy.addEventListener('click', function () {
		var done = function () { copy.textContent = 'Copied'; setTimeout(function () { copy.textContent = 'Copy'; }, 1500); };
		if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(box.textContent).then(done, function () { showCopyFallback(box.textContent); });
		else showCopyFallback(box.textContent);
	});
	// Windows with a download: the Download button alone, with its one sentence; the line, Copy and the terminal sentence only on request.
	function layout() {
		var sy = CONNECT_SYSTEMS.filter(function (q) { return q.os === curOs; })[0], simple = hasDl && !!sy.dlHow && !showLine && !mdl;
		how.textContent = simple ? sy.dlHow : (mdl ? sy.how.replace(/, to install or start the ssh server/, '') : sy.how);
		box.style.display = simple ? 'none' : ''; copy.style.display = simple ? 'none' : '';
		dl.style.display = hasDl && (simple || mdl || !sy.dlHow) ? '' : 'none'; dl.classList.toggle('bp-ask-ok', simple);
		pasteA.style.display = simple && lineRow.style.display !== 'none' ? '' : 'none';
	}
	function view(mode, msg) { // 'wait' | 'done' | 'expired' | 'error'
		lineRow.style.display = mode === 'wait' || mode === 'done' ? '' : 'none';
		spin.style.display = 'none'; // the busy state draws its own ring and bar (.bp-connect-state.busy)
		again.style.display = mode === 'expired' ? '' : 'none';
		status.className = 'bp-connect-state' + (mode === 'done' ? ' ok' : mode === 'error' ? ' bad' : mode === 'wait' ? ' busy' : '');
		status.textContent = msg;
		cancel.textContent = mode === 'done' ? 'Done' : 'Cancel';
		sysRow.style.display = mode === 'done' ? 'none' : '';
		layout();
		if (mode === 'done') { copy.style.display = 'none'; dl.style.display = 'none'; pasteA.style.display = 'none'; }
		other.style.display = mode === 'wait' && other.textContent ? '' : 'none';
	}
	function poll(my) {
		api('GET', BP + (mdl ? 'connect/models' : 'connect/machines')).then(function (r) {
			if (my !== gen || finished) return;
			var m = (mdl ? (Array.isArray(r) ? r : (r && r.models) || []).filter(function (q) { return q.state === 'connected'; }) : (r.machines || [])).filter(function (q) { return knownIds.indexOf(q.id) < 0; })[0];
			if (m) {
				finished = true; stop(); view('done', 'Connected: ' + m.name);
				if (mdl) paintFoundModels(found, m);
				onConnected(m); return;
			}
			if (Date.now() / 1000 > expires) { stop(); view('expired', 'This line has expired.'); }
		}, function () { /* transient: the next tick retries */ });
	}
	function start() {
		stop(); var my = ++gen;
		view('wait', mdl ? 'Waiting for your model server…' : 'Waiting for your computer…'); box.textContent = ''; copy.disabled = true; hasDl = false; showLine = false; other.textContent = '';
		CONNECT_SYSTEMS.forEach(function (sy) { sysBtns[sy.os].classList.toggle('on', sy.os === curOs); });
		layout();
		api('POST', BP + 'connect/code', mdl ? { os: curOs, purpose: 'model', target: mdl.target } : { os: curOs }).then(function (r) {
			if (my !== gen) return;
			// Counted on THIS computer's clock from the life the server gives (r.expires - r.now): a PC whose clock is hours off (a
			// dual-boot machine in Windows) compared the server's time with its own and showed the line as expired at once (2026-12-17).
			box.textContent = r.line; expires = r.now ? Date.now() / 1000 + (r.expires - r.now) : r.expires; copy.disabled = false;
			if (r.download) { dl.href = r.download; hasDl = true; }
			layout();
			if (r.short && curOs === 'windows') { other.textContent = 'On another PC? Open ' + location.host + '/c and enter ' + r.short; other.style.display = ''; }
			timer = setInterval(function () { poll(my); }, 2000);
		}, function (e) { if (my === gen) view('error', e.message || 'Could not make a line.'); });
	}
	again.addEventListener('click', start);
	start();
}
// The models a connection offers, one line (Connected page of Connect a model).
function paintFoundModels(box, conn) {
	var ids = (conn.models || []).map(function (m) { return m.id; });
	box.textContent = ids.length ? ids.join(', ') : 'No models found on it yet.';
}
// Connect a model (docs/design/connect-model.md). Page 1 asks one thing at a time: where the model runs (a connected computer or another
// machine), then the address. A connected computer: one Connect (POST connect/model). Another machine: the installer page above.
// Every success re-reads connect/models, so the dropdowns update without a reload; onChanged(list) lets the caller repaint.
function parseModelTarget(v) { // 'host:port' as seen FROM the machine; null when not valid
	var m = /^([A-Za-z0-9.-]+):(\d{1,5})$/.exec(String(v || '').trim());
	return m && Number(m[2]) >= 1 && Number(m[2]) <= 65535 ? m[1] + ':' + Number(m[2]) : null;
}
export function showConnectModel(machines, conns, onChanged) {
	var ov = el('div', 'bp-modal-ov'), modal = el('div', 'bp-modal bp-ask');
	var head = el('div', 'bp-modal-head'); head.appendChild(el('span', 'bp-modal-title', 'Connect a model'));
	var x = el('button', 'bp-modal-x', '\u2715'); x.type = 'button'; head.appendChild(x); modal.appendChild(head);
	var body = el('div', 'bp-mdl-body'); modal.appendChild(body);
	ov.appendChild(modal); document.body.appendChild(ov);
	function close() { document.removeEventListener('keydown', onKey, true); ov.remove(); }
	function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); close(); } }
	document.addEventListener('keydown', onKey, true);
	x.addEventListener('click', close); ov.addEventListener('mousedown', function (e) { if (e.target === ov) close(); });
	function cancelBtn(acts) { var c = el('button', 'bp-ask-btn', 'Cancel'); c.type = 'button'; c.addEventListener('click', close); acts.appendChild(c); }
	function where() {
		body.innerHTML = '';
		body.appendChild(el('div', 'bp-ask-body', 'Where does the model run?'));
		var list = el('div', 'bp-mdl-where'); body.appendChild(list);
		var picks = [];
		machines.forEach(function (m) { // one pick per computer: the system that is running when it has several
			var at = picks.map(function (q) { return q.name; }).indexOf(m.name);
			if (at < 0) picks.push(m); else if (m.connected && !picks[at].connected) picks[at] = m;
		});
		picks.forEach(function (m) {
			var b = el('button', 'bp-ask-btn bp-mdl-pick'); b.type = 'button';
			b.appendChild(el('span', 'bp-pc-name', m.name));
			var st = el('span', 'bp-pc-state' + (m.connected ? ' on' : '')); st.appendChild(el('span', 'bp-pc-dot')); st.appendChild(document.createTextNode(m.connected ? 'connected' : 'asleep or off')); b.appendChild(st);
			b.addEventListener('click', function () { address(m); }); list.appendChild(b);
		});
		var o = el('button', 'bp-ask-btn bp-mdl-pick', 'Another machine'); o.type = 'button'; o.addEventListener('click', function () { address(null); }); list.appendChild(o);
		var acts = el('div', 'bp-ask-acts'); cancelBtn(acts); body.appendChild(acts);
	}
	function address(mach) {
		body.innerHTML = '';
		body.appendChild(el('div', 'bp-ask-body', mach ? 'Address of the model server on ' + mach.name : 'Address of the model server, as that machine sees it'));
		var inp = el('input', 'bp-ask-input'); inp.type = 'text'; inp.value = 'localhost:11434'; inp.spellcheck = false; inp.autocomplete = 'off'; body.appendChild(inp);
		body.appendChild(el('div', 'bp-pc-other', 'Ollama\u2019s default. LM Studio: localhost:1234'));
		var err = el('div', 'bp-connect-state bad'); body.appendChild(err);
		var acts = el('div', 'bp-ask-acts'), back = el('button', 'bp-ask-btn', 'Back'), go = el('button', 'bp-ask-btn bp-ask-ok', mach ? 'Connect' : 'Continue');
		back.type = 'button'; go.type = 'button'; back.addEventListener('click', where); acts.appendChild(back); cancelBtn(acts); acts.appendChild(go); body.appendChild(acts);
		inp.addEventListener('input', function () { err.textContent = ''; });
		function submit() {
			var t = parseModelTarget(inp.value);
			if (!t) { err.textContent = 'Use host:port, for example localhost:11434.'; inp.focus(); return; }
			if (!mach) { var known = conns.map(function (c) { return c.id; }); close(); showConnectPC(known, function () { loadOpenModels().then(onChanged, function () { }); }, { model: { target: t } }); return; }
			go.disabled = true; back.disabled = true; err.className = 'bp-connect-state busy'; err.textContent = 'Connecting to ' + mach.name + '\u2026';
			var slow = setTimeout(function () { if (/busy/.test(err.className)) err.textContent = 'Looking for its models\u2026'; }, 4000); // the check loads a model once to read its settings: seconds on a cold server
			api('POST', BP + 'connect/model', { machine_id: mach.id, target: t }).then(function (r) {
				return loadOpenModels().then(function (l) {
					var rid = r && r.model && r.model.id, c = l.filter(function (q) { return rid && q.id === rid; })[0] || l.filter(function (q) { return !conns.some(function (k) { return k.id === q.id; }); })[0];
					done(c, r && r.probe_error); if (onChanged) onChanged(l);
				});
			}).catch(function (e) { clearTimeout(slow); go.disabled = false; back.disabled = false; err.className = 'bp-connect-state bad'; err.textContent = e.message || 'Could not connect.'; });
		}
		go.addEventListener('click', submit); inp.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
		inp.focus(); inp.select();
	}
	function done(c, probeErr) {
		body.innerHTML = '';
		body.appendChild(el('div', 'bp-connect-state ok', 'Connected' + (c ? ': ' + c.name : '')));
		if (probeErr) body.appendChild(el('div', 'bp-connect-state bad', probeErr)); // the row exists; its model server did not answer the check
		if (c) { var f = el('div', 'bp-pc-other'); paintFoundModels(f, c); body.appendChild(f); }
		var acts = el('div', 'bp-ask-acts'), d = el('button', 'bp-ask-btn bp-ask-ok', 'Done'); d.type = 'button'; d.addEventListener('click', close); acts.appendChild(d); body.appendChild(acts);
	}
	where();
}
