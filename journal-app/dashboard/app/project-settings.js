import { BOOT, BP, BRAND_SLUG, api, el, state, toast } from './core.js';
import { bpAsk, bpConfirm, bpPrompt, copyText } from './ui.js';
import { dropProjectRecent, loadProjArchives, loadProjects, loadTodos, repoName } from './data.js';
import { githubConnect, githubDisconnect } from './account.js';
import { askRestartSession, isFossSession, isStuck } from './models.js';
import { filesPanels } from './files.js';
import { renderProjects, renderRecents } from './shell.js';
import { MOVE_CANCELLED, renderTodos, withMoveWord } from './tasks.js';
import { showView } from './nav.js';
import { showConnectPC } from './connect.js';
import { SEAT2_INFO, bpSeatChanged, setPaneSeat } from './term-attach.js';
import { currentClawSession } from './term-embed.js';
// Project settings (owner 2026-11-08: moved out of the project pane into a modal behind ⚙ on the Manage-projects pane): "Parent
// folders in the name" (the project's display name everywhere) and the optional clone remote. The free-text CONTEXT went 2026-11-09:
// the clone's .mam/context.md is generated server-side from these settings (lib/registry.js contextMarkdown) on every save.
// Saved together with PUT projects/settings; the project is keyed by its path, so GitHub and local projects both have settings.
export function showProjectSettings(proj, onSaved) {
	var ov = el('div', 'bp-modal-ov'), modal = el('div', 'bp-modal bp-ask bp-settings bp-proj-settings');
	var head = el('div', 'bp-modal-head'); head.appendChild(el('span', 'bp-modal-title', '⚙ ' + (proj.name || proj.path || proj.full_path || '')));
	var x = el('button', 'bp-modal-x', '✕'); x.type = 'button'; head.appendChild(x); modal.appendChild(head);
	if (proj.name && (proj.full_path || proj.path)) modal.appendChild(el('div', 'bp-ps-folder', proj.full_path || proj.path)); // the folder: secondary, under the name (owner 2026-12-22)
	var body = el('div', 'bp-settings-body');
	body.appendChild(el('div', 'bp-sec-label', 'NAME'));
	// The project's name = its task's title (owner 2026-12-22): typed here, the folder follows it (the save asks before it renames the folder). No "/".
	var dname = el('input', 'bp-ctx-remote bp-ps-name'); dname.type = 'text'; dname.maxLength = 300; dname.setAttribute('aria-label', 'Project name');
	body.appendChild(dname);
	// "Parent names shown" (owner 2026-12-23): a DISPLAY setting, how many parent task titles go in front of the title wherever the project is
	// named. It never renames anything: saving it changes only the stored number. The example line is built from the real parents.
	var depthRow = el('label', 'bp-ctx-depth'), depthN = el('input', 'bp-ctx-depth-n'), depthEg = el('span', 'bp-ctx-depth-eg');
	depthN.type = 'number'; depthN.min = '0'; depthN.max = '9'; depthN.step = '1'; depthN.value = '0'; depthN.setAttribute('aria-label', 'Parent names shown');
	depthRow.appendChild(document.createTextNode('Parent names shown')); depthRow.appendChild(depthN); depthRow.appendChild(depthEg);
	var parentsOf = [], titleOf = '';
	function depthVal() { var n = parseInt(depthN.value, 10); return isNaN(n) ? 0 : Math.max(0, Math.min(9, n)); }
	function paintDepth() { var n = depthVal(); depthEg.textContent = '\u2192 ' + parentsOf.slice(Math.max(0, parentsOf.length - n)).concat([dname.value.trim() || titleOf]).join('/'); }
	depthN.addEventListener('input', paintDepth); dname.addEventListener('input', paintDepth);
	body.appendChild(depthRow);
	// REPOSITORY (owner 2026-12-05): GitHub is set up HERE, per project, not in the member's settings: the address, a picker over
	// the member's GitHub repositories once connected, Test access and the workspace's access key. Save links the project to it.
	body.appendChild(el('div', 'bp-sec-label', 'REPOSITORY'));
	body.appendChild(el('div', 'bp-np-note', 'The address of this project on GitHub or any git host. Save links the project to it.'));
	var remote = el('input', 'bp-ctx-remote'); remote.type = 'text'; remote.spellcheck = false;
	remote.placeholder = 'git@github.com:you/repo.git';
	body.appendChild(remote);
	var ghRow = el('div', 'bp-settings-gh bp-ps-gh'); body.appendChild(ghRow);
	var testRow = el('div', 'bp-np-test'), testBtn = el('button', 'bp-ask-btn', 'Test access'), testOut = el('span', 'bp-np-testout');
	testBtn.type = 'button'; testRow.appendChild(testBtn); testRow.appendChild(testOut); body.appendChild(testRow);
	var keyBox = el('div', 'bp-np-key'); keyBox.hidden = true; body.appendChild(keyBox);
	// A separate access key for THIS repository (the code sources have the same choice): the clone then uses it instead of the workspace's key.
	var repoOwnL = el('label', 'bp-ctx-depth'), repoOwn = el('input'); repoOwn.type = 'checkbox';
	repoOwnL.appendChild(repoOwn); repoOwnL.appendChild(document.createTextNode(' Use a separate access key for this repository'));
	body.appendChild(repoOwnL);
	var repoKey = el('div', 'bp-np-key'); repoKey.hidden = true; body.appendChild(repoKey);
	var repoKeyAsked = false;
	function paintRepoKey() {
		repoKey.hidden = !repoOwn.checked; if (repoKey.hidden || repoKeyAsked) return;
		repoKeyAsked = true; repoKey.textContent = 'Making an access key…';
		api('POST', BP + 'projects/repo/key', { project: proj.path }).then(function (r) {
			repoKey.innerHTML = '';
			repoKey.appendChild(el('div', 'bp-np-lab', 'Access key of this repository'));
			var kr = el('div', 'bp-np-keyrow'), ki = el('input', 'bp-ask-input'); ki.type = 'text'; ki.readOnly = true; ki.value = r.key || '';
			ki.addEventListener('focus', function () { ki.select(); });
			var cp = el('button', 'bp-ask-btn', 'Copy'); cp.type = 'button'; cp.addEventListener('click', function () { copyText(r.key || ''); });
			kr.appendChild(ki); kr.appendChild(cp); repoKey.appendChild(kr);
			repoKey.appendChild(el('div', 'bp-np-note', 'Add this key to your git host (on GitHub: Settings, Deploy keys, with write access), then Test access and Save.'));
		}).catch(function (e) { repoKeyAsked = false; repoKey.textContent = 'Could not make the access key: ' + e.message; });
	}
	var remoteWas = '', remoteTouched = false, keyAsked = false, testBad = false;
	function paintKey() { // the access key only when it is needed: a new ssh address, or a test that failed
		var u = remote.value.trim();
		keyBox.hidden = repoOwn.checked || !(u && !/^https?:/i.test(u) && (u !== remoteWas || testBad));
		if (keyBox.hidden || keyAsked) return;
		keyAsked = true; keyBox.textContent = 'Checking for an access key…';
		api('GET', BP + 'projects/access-key').then(function (r) { fillAccessKey(r.key || '', keyBox); }).catch(function (e) { keyAsked = false; keyBox.textContent = 'Could not read the access key: ' + e.message; });
	}
	remote.addEventListener('input', function () { remoteTouched = true; testBad = false; testOut.textContent = ''; testOut.className = 'bp-np-testout'; paintKey(); });
	repoOwn.addEventListener('change', function () { remoteTouched = true; testBad = false; testOut.textContent = ''; testOut.className = 'bp-np-testout'; paintRepoKey(); paintKey(); }); // Save links again, with or without the key
	testBtn.addEventListener('click', function () {
		var u = remote.value.trim(); if (!u) { remote.focus(); return; }
		remoteTouched = true; testBtn.disabled = true; testOut.className = 'bp-np-testout'; testOut.textContent = 'testing…';
		api('POST', BP + 'projects/repo-check', repoOwn.checked ? { url: u, project: proj.path, own_key: true } : { url: u }).then(function (c) {
			testBad = !c.reachable; testOut.className = 'bp-np-testout ' + (c.reachable ? 'ok' : 'bad'); testOut.textContent = c.reachable ? '✓ reachable' : (c.error || 'not reachable');
		}).catch(function (e) { testBad = true; testOut.className = 'bp-np-testout bad'; testOut.textContent = e.message; }).then(function () { testBtn.disabled = false; paintKey(); });
	});
	function paintGh() {
		ghRow.innerHTML = ''; ghRow.hidden = !(BOOT.github && BOOT.github.configured); if (ghRow.hidden) return;
		if (!BOOT.github.connected) {
			var cb = el('button', 'bp-ask-btn', 'Connect GitHub'); cb.type = 'button';
			cb.addEventListener('click', function () { githubConnect(proj.path); });
			ghRow.appendChild(cb); ghRow.appendChild(el('span', null, 'Optional: pick the repository from a list.'));
			return;
		}
		var sel = el('select', 'bp-ps-ghsel'); sel.appendChild(el('option', null, 'Pick from my GitHub repositories…')).value = ''; sel.disabled = true;
		ghRow.appendChild(sel);
		ghRow.appendChild(el('span', null, 'GitHub: ' + (BOOT.github.login || 'connected')));
		var dc = el('button', 'bp-gh-disconnect', 'Disconnect'); dc.type = 'button'; dc.title = 'Revoke this app’s access at GitHub and forget the token';
		dc.addEventListener('click', function () { dc.disabled = true; githubDisconnect().then(paintGh, function (e) { dc.disabled = false; toast(e.message, true); }); });
		ghRow.appendChild(dc);
		api('GET', BP + 'projects/tree').then(function (t) {
			var list = (t.github_repos || []).concat((t.projects || []).filter(function (q) { return q.clone_url && !q.local; }));
			list.forEach(function (r, i) { var o = el('option', null, r.full_path || r.path); o.value = String(i); sel.appendChild(o); });
			sel.disabled = !list.length;
			sel.addEventListener('change', function () { var r = list[Number(sel.value)]; if (!r || !r.clone_url) return; remote.value = r.clone_url; remote.dispatchEvent(new Event('input')); });
		}).catch(function () {});
	}
	paintGh();
	// CODE SOURCES (owner 2026-12-05): other git repositories kept inside the project, in sources/<name>, ignored by the project's own
	// repository. Each may have its own access key (another GitHub account, any git host). Each action is done at once (not part of Save).
	body.appendChild(el('div', 'bp-sec-label', 'CODE SOURCES'));
	body.appendChild(el('div', 'bp-np-note', 'Other git projects kept inside this project, in the folder sources. They stay out of this project’s own git history.'));
	var srcList = el('div', 'bp-src-list'), srcForm = el('div', 'bp-np-helper bp-src-form'); body.appendChild(srcList); body.appendChild(srcForm);
	var srcWasBusy = false, srcTimer = 0; // while a copy runs the list is re-read every 3 s (stopped when this dialog closes)
	function paintSources(list) {
		clearTimeout(srcTimer); srcList.innerHTML = '';
		var busy = false;
		(list || []).forEach(function (sc) {
			var row = el('div', 'bp-src-row'), cloning = sc.state === 'cloning', failed = sc.state === 'failed';
			if (cloning) busy = true;
			row.appendChild(el('span', 'bp-src-name', 'sources/' + sc.name));
			row.appendChild(el('span', 'bp-src-url' + (failed ? ' bp-src-err' : ''), cloning ? 'Copying… ' + sc.url : failed ? 'Could not copy it: ' + (sc.error || 'git stopped') : sc.url + (sc.own_key ? ' · own key' : '')));
			var rm = el('button', 'bp-gh-disconnect', cloning ? 'Cancel' : 'Remove'); rm.type = 'button';
			rm.title = cloning ? 'Stop copying and delete what was copied so far' : failed ? 'Clear this failed copy' : 'Delete this copy from the project (refused while it holds work that is not pushed)';
			function doRemove() {
				rm.disabled = true;
				api('POST', BP + 'projects/sources/remove', { project: proj.path, name: sc.name }).then(function (r) { paintSources(r.sources); }, function (e) { rm.disabled = false; toast(e.message, true); });
			}
			rm.addEventListener('click', function () {
				if (cloning || failed) { doRemove(); return; }
				bpConfirm('Remove sources/' + sc.name + ' from this project? The original is not touched.', { okLabel: 'Remove', danger: true }).then(function (yes) { if (yes) doRemove(); });
			});
			row.appendChild(rm); srcList.appendChild(row);
		});
		if (srcWasBusy && !busy && srcOut && /^Copying it/.test(srcOut.textContent)) srcSay('', ''); // the copy ended: its row says how
		srcWasBusy = busy;
		if (busy) srcTimer = setTimeout(function () {
			if (!ov.isConnected) return;
			api('GET', BP + 'projects/sources?project=' + encodeURIComponent(proj.path)).then(function (r) { if (ov.isConnected) paintSources(r.sources); }, function () { if (ov.isConnected) paintSources(list); });
		}, 3000);
	}
	var srcUrl = el('input', 'bp-ctx-remote'); srcUrl.type = 'text'; srcUrl.spellcheck = false; srcUrl.placeholder = 'git@github.com:owner/repo.git';
	var srcName = el('input', 'bp-ctx-remote bp-src-nm'); srcName.type = 'text'; srcName.spellcheck = false; srcName.placeholder = 'folder name';
	var srcNameTouched = false;
	var srcTop = el('div', 'bp-src-top'); srcTop.appendChild(srcUrl); srcTop.appendChild(srcName); srcForm.appendChild(srcTop);
	var srcOwnL = el('label', 'bp-ctx-depth'), srcOwn = el('input'); srcOwn.type = 'checkbox';
	srcOwnL.appendChild(srcOwn); srcOwnL.appendChild(document.createTextNode(' Give it its own access key (another GitHub account, or a deploy key)'));
	srcForm.appendChild(srcOwnL);
	var srcKey = el('div', 'bp-np-key'); srcKey.hidden = true; srcForm.appendChild(srcKey);
	var srcActs = el('div', 'bp-np-test'), srcTest = el('button', 'bp-ask-btn', 'Test access'), srcAdd = el('button', 'bp-ask-btn bp-ask-ok', 'Add'), srcOut = el('span', 'bp-np-testout');
	srcTest.type = 'button'; srcAdd.type = 'button'; srcActs.appendChild(srcTest); srcActs.appendChild(srcAdd); srcActs.appendChild(srcOut); srcForm.appendChild(srcActs);
	function srcSay(t, cls) { srcOut.className = 'bp-np-testout' + (cls ? ' ' + cls : ''); srcOut.textContent = t; }
	function srcVals() {
		var u = srcUrl.value.trim(), n = srcName.value.trim();
		if (!u) { srcUrl.focus(); return null; } if (!n) { srcName.focus(); return null; }
		return { project: proj.path, name: n, url: u, own_key: srcOwn.checked };
	}
	var srcKeyFor = null; // the name the shown key belongs to
	function paintSrcKey() {
		var n = srcName.value.trim();
		srcKey.hidden = !(srcOwn.checked && n); if (srcKey.hidden || srcKeyFor === n) return;
		srcKeyFor = n; srcKey.textContent = 'Making an access key…';
		api('POST', BP + 'projects/sources/key', { project: proj.path, name: n }).then(function (r) {
			if (srcKeyFor !== n) return; srcKey.innerHTML = '';
			srcKey.appendChild(el('div', 'bp-np-lab', 'Access key of sources/' + n));
			var kr = el('div', 'bp-np-keyrow'), ki = el('input', 'bp-ask-input'); ki.type = 'text'; ki.readOnly = true; ki.value = r.key || '';
			ki.addEventListener('focus', function () { ki.select(); });
			var cp = el('button', 'bp-ask-btn', 'Copy'); cp.type = 'button'; cp.addEventListener('click', function () { copyText(r.key || ''); });
			kr.appendChild(ki); kr.appendChild(cp); srcKey.appendChild(kr);
			srcKey.appendChild(el('div', 'bp-np-note', 'Add this key to that git host (on GitHub: Settings, Deploy keys) or to the account that may read it, then Test access.'));
		}).catch(function (e) { srcKeyFor = null; srcKey.textContent = 'Could not make the access key: ' + e.message; });
	}
	srcUrl.addEventListener('input', function () {
		srcSay('');
		if (!srcNameTouched) srcName.value = (srcUrl.value.trim().replace(/\/+$/, '').replace(/\.git$/i, '').split(/[\/:]/).pop() || '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '');
	});
	srcUrl.addEventListener('change', paintSrcKey);
	srcName.addEventListener('input', function () { srcNameTouched = true; srcSay(''); });
	srcName.addEventListener('change', paintSrcKey);
	srcOwn.addEventListener('change', paintSrcKey);
	srcTest.addEventListener('click', function () {
		var v = srcVals(); if (!v) return;
		srcTest.disabled = true; srcSay('testing…');
		api('POST', BP + 'projects/sources/check', v).then(function (c) { srcSay(c.reachable ? '✓ reachable' : (c.error || 'not reachable'), c.reachable ? 'ok' : 'bad'); })
			.catch(function (e) { srcSay(e.message, 'bad'); }).then(function () { srcTest.disabled = false; });
	});
	srcAdd.addEventListener('click', function () {
		var v = srcVals(); if (!v) return;
		srcAdd.disabled = true; srcTest.disabled = true; srcSay('copying…');
		api('POST', BP + 'projects/sources', v).then(function (r) {
			paintSources(r.sources); srcUrl.value = ''; srcName.value = ''; srcNameTouched = false; srcOwn.checked = false; srcKeyFor = null; srcKey.hidden = true;
			srcSay('Copying it into sources/' + v.name + '…', 'ok');
		}).catch(function (e) { srcSay(e.message, 'bad'); }).then(function () { srcAdd.disabled = false; srcTest.disabled = false; });
	});
	api('GET', BP + 'projects/sources?project=' + encodeURIComponent(proj.path)).then(function (r) { paintSources(r.sources); }).catch(function () {}); // no copy in the workspace yet: an empty list
	body.appendChild(el('div', 'bp-sec-label', 'FILES'));
	var hidRow = el('label', 'bp-ctx-depth'), hid = el('input'), hidWas = false; hid.type = 'checkbox'; // hidWas: the value the server holds
	hidRow.appendChild(hid); hidRow.appendChild(document.createTextNode(' Show hidden files (.gitignore, .claude, CLAUDE.md)'));
	body.appendChild(hidRow);
	// SECOND SEAT (owner 2026-11-27, docs/design/second-seat.md): a second session on this project in its own clone of the repo. One action,
	// done at once (not part of Save); the server refuses removing it while it holds work that is not pushed, and says what is there.
	var seatSec = el('div'); seatSec.hidden = BOOT.seats === 1; // a one-seat plan: no row, unless this project already has a second seat to remove (shown once the settings load)
	body.appendChild(seatSec);
	seatSec.appendChild(el('div', 'bp-sec-label', 'SECOND SEAT'));
	seatSec.appendChild(el('div', 'bp-seat-line', 'A second session on this project, in its own copy of the files. The two share work through git.'));
	var seatOn = false, seatBtn = el('button', 'bp-ask-btn bp-seat-btn', 'Add a second seat'); seatBtn.type = 'button'; seatBtn.disabled = true;
	seatSec.appendChild(seatBtn);
	function paintSeat() { seatBtn.textContent = seatOn ? 'Remove the second seat' : 'Add a second seat'; seatBtn.classList.toggle('danger', seatOn); if (seatOn) seatSec.hidden = false; }
	function seatSet(on) {
		seatBtn.disabled = true; seatBtn.textContent = on ? 'Adding…' : 'Removing…';
		api('PUT', BP + 'projects/settings', { project: proj.path, seat2: on }).then(function (r) {
			seatOn = !!r.seat2; proj.seat2 = seatOn;
			var sp = state.projects.filter(function (q) { return q.path === proj.path; })[0]; if (sp) sp.seat2 = seatOn;
			if (!seatOn) setPaneSeat(proj.path, 1);
			if (bpSeatChanged) bpSeatChanged(proj.path, seatOn); // the open project pane shows or drops its seat selector now
			toast(seatOn ? 'second seat added' : 'second seat removed');
			paintSeat(); seatBtn.disabled = false;
			paintArc(); // Archive is off while there is a second seat, and back when it is removed
			if (onSaved) onSaved(r);
		}).catch(function (e) { toast(e.message, true); paintSeat(); seatBtn.disabled = false; });
	}
	seatBtn.addEventListener('click', function () {
		if (!seatOn) { bpAsk({ title: 'Add a second seat', body: SEAT2_INFO, okLabel: 'Add' }).then(function (ok) { if (ok) seatSet(true); }); return; }
		bpConfirm('Remove the second seat? Its copy of the files is deleted from your workspace.', { title: 'Remove the second seat', okLabel: 'Remove', danger: true }).then(function (ok) { if (ok) seatSet(false); });
	});
	var machines = [], machineSel = [], pcBox = null;
	if (BOOT.connect) { // Computers (docs/design/connect-computer.md): the member's connected computers; ticked = used by this project
		body.appendChild(el('div', 'bp-sec-label', 'COMPUTERS'));
		body.appendChild(el('div', 'bp-np-note', 'Your own computers, connected to your account. A session in this project can run commands and edit files on the ticked ones.'));
		pcBox = el('div', 'bp-pc-list'); body.appendChild(pcBox);
		var pcAdd = el('button', 'bp-ask-btn bp-pc-add', 'Connect a computer'); pcAdd.type = 'button'; body.appendChild(pcAdd);
		pcAdd.addEventListener('click', function () {
			showConnectPC(machines.map(function (m) { return m.id; }), function (m) {
				if (machineSel.indexOf(m.id) < 0) machineSel.push(m.id);
				api('PUT', BP + 'projects/settings', { project: proj.path, machines: machineSel }).then(function (r) { machineSel = r.machines || machineSel; loadMachines(); }, function (e) { toast(e.message, true); loadMachines(); });
			});
		});
	}
	// EMAIL (owner 2026-12-04, docs/design/email.md): the member's own mailbox for this project's sessions (read + drafts; nothing here sends).
	// ONE account per member, kept in their workspace (POST inbox/account hands it to the sandbox's mam-inbox; the server stores nothing).
	// The tick is this project's setting and goes with Save; connecting an account ticks and saves it at once.
	var mailSec = el('div', 'bp-mail'), mailOn = false, mailAcct = null;
	body.appendChild(el('div', 'bp-sec-label', 'EMAIL')); body.appendChild(mailSec);
	function mailField(ph, type) { var i = el('input', 'bp-ctx-remote'); i.type = type || 'text'; i.placeholder = ph; i.spellcheck = false; i.autocomplete = type === 'password' ? 'new-password' : 'off'; return i; }
	function paintMail(msg) {
		mailSec.innerHTML = '';
		if (!mailAcct) { mailSec.appendChild(el('div', 'bp-seat-line', msg || 'Loading…')); return; }
		if (mailAcct.configured) {
			var row = el('div', 'bp-pc-row'), lab = el('label', 'bp-pc-use'), cb = el('input'); cb.type = 'checkbox'; cb.checked = mailOn; cb.title = 'use for this project';
			cb.addEventListener('change', function () { mailOn = cb.checked; });
			lab.appendChild(cb); lab.appendChild(el('span', 'bp-pc-name', mailAcct.address)); row.appendChild(lab);
			var rm = el('button', 'pm-act danger', 'Remove'); rm.type = 'button'; rm.title = 'Remove this mail account';
			rm.addEventListener('click', function () {
				bpConfirm('Remove ' + mailAcct.address + ' from your workspace? No project can use it after that.', { title: 'Remove the mail account', okLabel: 'Remove', danger: true }).then(function (ok) {
					if (!ok) return;
					api('POST', BP + 'inbox/forget', {}).then(function (r) { mailAcct = r; mailOn = false; paintMail(); }, function (e) { toast(e.message, true); });
				});
			});
			row.appendChild(rm); mailSec.appendChild(row);
			mailSec.appendChild(el('div', 'bp-seat-line', 'Sessions in this project can read this mailbox and write drafts. Nothing is sent.'));
			return;
		}
		mailSec.appendChild(el('div', 'bp-seat-line', 'Sessions in this project can read your mail and write drafts. Nothing is sent.'));
		var addr = mailField('Mail address', 'email'), pass = mailField('App password', 'password'), hint = el('div', 'bp-seat-line bp-mail-hint'); hint.hidden = true;
		var more = el('details', 'bp-mail-more'); more.appendChild(el('summary', null, 'Other mail server'));
		var host = mailField('Server, e.g. imap.example.com'), port = mailField('Port'), sec = el('select', 'bp-ctx-remote'), via = mailField('Through a computer (its name), optional');
		[['ssl', 'SSL/TLS'], ['starttls', 'STARTTLS'], ['plain', 'No encryption']].forEach(function (o) { var op = el('option', null, o[1]); op.value = o[0]; sec.appendChild(op); });
		var pr = el('div', 'bp-mail-row'); pr.appendChild(port); pr.appendChild(sec);
		more.appendChild(host); more.appendChild(pr); more.appendChild(via);
		var go = el('button', 'bp-ask-btn bp-seat-btn', 'Connect mail'); go.type = 'button';
		function paintHint() {
			var dom = (addr.value.split('@')[1] || '').trim().toLowerCase(); hint.innerHTML = ''; hint.hidden = true; pass.placeholder = 'App password';
			if (dom === 'gmail.com' || dom === 'googlemail.com') {
				hint.appendChild(document.createTextNode('Google needs an app password, not your Google password. '));
				var a = el('a', null, 'Create one'); a.href = 'https://myaccount.google.com/apppasswords'; a.target = '_blank'; a.rel = 'noopener'; hint.appendChild(a); hint.hidden = false;
			} else if (dom === 'proton.me' || dom === 'protonmail.com' || dom === 'pm.me') {
				hint.textContent = 'Proton needs Proton Bridge running on your computer. Use the password Bridge shows, and name the computer below.'; hint.hidden = false;
				pass.placeholder = 'Bridge password'; more.open = true;
				if (!host.value) { host.value = '127.0.0.1'; port.value = '1143'; sec.value = 'starttls'; }
				if (!via.value && machines.length) via.value = machines[0].name;
			}
		}
		addr.addEventListener('input', paintHint);
		go.addEventListener('click', function () {
			if (!addr.value.trim() || !pass.value) { toast('Enter the mail address and its password.', true); return; }
			go.disabled = true; go.textContent = 'Connecting…';
			api('POST', BP + 'inbox/account', { address: addr.value.trim(), password: pass.value, host: host.value.trim(), port: port.value.trim(), security: host.value.trim() ? sec.value : '', via: via.value.trim() }).then(function (r) {
				mailAcct = r; mailOn = true; paintMail(); toast('mail connected');
				return api('PUT', BP + 'projects/settings', { project: proj.path, email: true }).then(function (s) { if (onSaved) onSaved(s); });
			}).catch(function (e) { toast(e.message, true); if (go.isConnected) { go.disabled = false; go.textContent = 'Connect mail'; } });
		});
		[addr, pass, hint, more, go].forEach(function (n) { mailSec.appendChild(n); });
	}
	paintMail();
	api('GET', BP + 'inbox/account').then(function (r) { mailAcct = r; paintMail(); }, function (e) { paintMail(e.message); });
	// WEB SEARCH (docs/design/tooling.md, "Firecrawl (member's own key)"): the member's OWN Firecrawl account gives every session of theirs
	// web search and page scraping. Per member, so no per-project tick. They sign in at Firecrawl (its hosted MCP server, no key); the
	// authorize URL and the pasted address only pass through: never logged, stored or put in the page address.
	var fcSec = el('div', 'bp-mail'), fcAcct = null, fcFlow = null;
	body.appendChild(el('div', 'bp-sec-label', 'WEB SEARCH')); body.appendChild(fcSec);
	function paintFc(msg) {
		fcSec.innerHTML = '';
		if (!fcAcct) { fcSec.appendChild(el('div', 'bp-seat-line', msg || 'Loading…')); return; }
		if (fcAcct.configured) {
			fcFlow = null;
			var row = el('div', 'bp-pc-row');
			row.appendChild(el('span', 'bp-pc-name', fcAcct.mode === 'key' ? 'Connected (' + fcAcct.hint + ')' + (fcAcct.credits !== null && fcAcct.credits !== undefined ? ' · ' + Number(fcAcct.credits).toLocaleString() + ' credits left' : '') : 'Connected'));
			var dc = el('button', 'pm-act danger', 'Disconnect'); dc.type = 'button'; dc.title = 'Disconnect Firecrawl from your workspace';
			dc.addEventListener('click', function () {
				bpConfirm('Disconnect Firecrawl from your workspace? Your sessions lose web search and page scraping.', { title: 'Disconnect Firecrawl', okLabel: 'Disconnect', danger: true }).then(function (ok) {
					if (!ok) return;
					api('POST', BP + 'firecrawl/forget', {}).then(function (r) { fcAcct = r; paintFc(); }, function (e) { toast(e.message, true); });
				});
			});
			row.appendChild(dc); fcSec.appendChild(row);
			return;
		}
		var ferr = el('div', 'bp-seat-line bp-fc-err'); ferr.hidden = true;
		if (!fcFlow) {
			var line = el('div', 'bp-seat-line', 'Connect your own Firecrawl account to give your sessions web search and page scraping.');
			var fgo = el('button', 'bp-ask-btn bp-seat-btn', 'Connect Firecrawl'); fgo.type = 'button';
			fgo.addEventListener('click', function () {
				ferr.hidden = true; fgo.disabled = true; fgo.textContent = 'Starting…';
				api('POST', BP + 'firecrawl/login/start', {}).then(function (r) {
					if (r.configured) { fcAcct = r; paintFc(); return; }
					fcFlow = { url: r.url }; paintFc();
				}).catch(function (e) { ferr.textContent = e.message; ferr.hidden = false; if (fgo.isConnected) { fgo.disabled = false; fgo.textContent = 'Connect Firecrawl'; } });
			});
			[line, ferr, fgo].forEach(function (n) { fcSec.appendChild(n); });
			return;
		}
		var s1 = el('div', 'bp-seat-line'), sa = el('a', null, '1. Sign in at Firecrawl'); sa.href = fcFlow.url; sa.target = '_blank'; sa.rel = 'noopener'; s1.appendChild(sa);
		var s2 = el('div', 'bp-seat-line', '2. Your browser then shows a page that cannot be opened. Copy its address and paste it here.');
		var fr = mailField('http://localhost:…/callback?code=…', 'text'), ffin = el('button', 'bp-ask-btn bp-seat-btn', 'Finish'), fcan = el('a', null, 'Cancel');
		ffin.type = 'button'; fcan.href = '#'; fr.setAttribute('autocomplete', 'off'); fr.setAttribute('spellcheck', 'false');
		ffin.addEventListener('click', function () {
			if (!fr.value.trim()) { ferr.textContent = 'Paste the address of the page that could not be opened.'; ferr.hidden = false; return; }
			ferr.hidden = true; ffin.disabled = true; ffin.textContent = 'Finishing…';
			api('POST', BP + 'firecrawl/login/finish', { redirect: fr.value.trim() }).then(function (r) {
				fcFlow = null; fcAcct = r; paintFc(); toast('web search connected');
			}).catch(function (e) { ferr.textContent = e.message; ferr.hidden = false; if (ffin.isConnected) { ffin.disabled = false; ffin.textContent = 'Finish'; } });
		});
		fcan.addEventListener('click', function (ev) {
			ev.preventDefault(); fcFlow = null; paintFc();
			api('POST', BP + 'firecrawl/login/cancel', {}).catch(function () { });
		});
		var fcw = el('div', 'bp-seat-line'); fcw.appendChild(fcan);
		[s1, s2, fr, ferr, ffin, fcw].forEach(function (n) { fcSec.appendChild(n); });
	}
	paintFc();
	api('GET', BP + 'firecrawl/account').then(function (r) { fcAcct = r; paintFc(); }, function (e) { paintFc(e.message); });
	// One row per COMPUTER: the rows of connect/machines that share a name are the systems one computer boots (only one runs at a time).
	function machineGroups() {
		var gs = [], by = {};
		machines.forEach(function (m) {
			if (!by[m.name]) { by[m.name] = { name: m.name, rows: [], connected: false }; gs.push(by[m.name]); }
			by[m.name].rows.push(m); if (m.connected) by[m.name].connected = true;
		});
		return gs;
	}
	function paintMachines() {
		pcBox.innerHTML = '';
		machineGroups().forEach(function (g) {
			var m = g.rows[0], ids = g.rows.map(function (q) { return q.id; }), multi = g.rows.length > 1;
			var row = el('div', 'bp-pc-row'), lab = el('label', 'bp-pc-use'), cb = el('input'); cb.type = 'checkbox'; cb.checked = ids.some(function (n) { return machineSel.indexOf(n) >= 0; });
			cb.title = 'use for this project';
			cb.addEventListener('change', function () { machineSel = machineSel.filter(function (n) { return ids.indexOf(n) < 0; }); if (cb.checked) machineSel = machineSel.concat(ids); });
			lab.appendChild(cb); lab.appendChild(el('span', 'bp-pc-name', g.name));
			// what this computer is (owner 2026-12-05: a bare machine name said nothing): its system, the account on it, when it was connected
			function osOf(q) { return /win/i.test(q.os || '') ? 'Windows' : /mac|darwin/i.test(q.os || '') ? 'Mac' : /linux/i.test(q.os || '') ? 'Linux' + (q.flavor ? ' (' + q.flavor + ')' : '') : 'computer'; }
			var cr = Number(m.created) || 0, when = cr ? new Date(cr < 1e12 ? cr * 1000 : cr).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '';
			var osName = /win/i.test(m.os || '') ? 'Windows PC' : /mac|darwin/i.test(m.os || '') ? 'Mac' : /linux/i.test(m.os || '') ? 'Linux computer' : 'computer';
			lab.appendChild(el('span', 'bp-pc-what', multi ? g.rows.length + ' systems' + (m.ssh_user ? ', user ' + m.ssh_user : '') : osName + (m.ssh_user ? ', user ' + m.ssh_user : '') + (when ? ', connected ' + when : '')));
			row.appendChild(lab);
			var st = el('span', 'bp-pc-state' + (g.connected ? ' on' : '')); st.appendChild(el('span', 'bp-pc-dot')); st.appendChild(document.createTextNode(g.connected ? 'connected' : 'asleep or off')); row.appendChild(st);
			if (!g.connected) { // owner 2026-12-10: a computer shown as off gets a way to look again (it redials by itself within 30 s of waking)
				var rt = el('button', 'pm-act', 'Retry'); rt.type = 'button'; rt.title = 'Check ' + g.name + ' again';
				rt.addEventListener('click', function () {
					rt.disabled = true; rt.textContent = 'Checking...';
					loadMachines(function (list) {
						var now = (list || []).filter(function (x) { return x.name === g.name && x.connected; })[0];
						if (list && !now) toast(g.name + ' still does not answer: it is off, asleep or has no network.', true);
					});
				});
				row.appendChild(rt);
			}
			var rn = el('button', 'pm-act', 'Rename'); rn.type = 'button'; rn.title = 'Rename ' + g.name;
			rn.addEventListener('click', function () {
				bpPrompt('New name for ' + g.name + ' (the name sessions use in ssh):', g.name, { title: 'Rename computer', okLabel: 'Rename' }).then(function (v) {
					if (v === null || v === undefined || !String(v).trim() || String(v).trim() === g.name) return;
					api('POST', BP + 'connect/rename', { id: m.id, name: String(v).trim() }).then(function () { loadMachines(); }, function (e) { toast(e.message, true); }); // renames every system of it
				});
			});
			row.appendChild(rn);
			function removeSystem(q, what) {
				bpConfirm('Disconnect ' + what + ' from ' + BRAND_SLUG + '?', { title: 'Disconnect', okLabel: 'Disconnect', danger: true }).then(function (ok) {
					if (!ok) return;
					api('POST', BP + 'connect/remove', { id: q.id }).then(function () {
						machines = machines.filter(function (x) { return x.id !== q.id; }); machineSel = machineSel.filter(function (n) { return n !== q.id; }); paintMachines();
					}, function (e) { toast(e.message, true); });
				});
			}
			if (!multi) {
				var rm = el('button', 'pm-act danger', 'Remove'); rm.type = 'button'; rm.title = 'Disconnect ' + g.name;
				rm.addEventListener('click', function () { removeSystem(m, g.name); });
				row.appendChild(rm);
			}
			pcBox.appendChild(row);
			if (multi) { // the systems of this computer: which one runs now, and a Remove for each
				var sl = el('div', 'bp-pc-systems');
				g.rows.forEach(function (q) {
					var sy = el('span', 'bp-pc-system' + (q.connected ? ' on' : ''));
					sy.appendChild(el('span', 'bp-pc-dot')); sy.appendChild(document.createTextNode(osOf(q) + ' \u00b7 ' + (q.connected ? 'running' : 'off')));
					var rx = el('button', 'pm-act danger', 'Remove'); rx.type = 'button'; rx.title = 'Disconnect the ' + osOf(q) + ' system of ' + g.name;
					rx.addEventListener('click', function () { removeSystem(q, 'the ' + osOf(q) + ' system of ' + g.name); });
					sy.appendChild(rx); sl.appendChild(sy);
				});
				pcBox.appendChild(sl);
			}
		});
	}
	function loadMachines(then) { // then(list | null): after the repaint (the Retry button)
		if (!pcBox) return;
		api('GET', BP + 'connect/machines').then(function (r) { machines = r.machines || []; paintMachines(); if (typeof then === 'function') then(machines); }, function () { paintMachines(); if (typeof then === 'function') then(null); /* the section stays as it was */ });
	}
	// Session: restart the project's running Claude session in place (was the top bar's ⬆). Admin, or anyone whose session is stuck at a login.
	var rs = currentClawSession;
	if (rs && state.view.type === 'project' && repoName(rs.project || rs.cwd) === repoName(proj.path) && !isFossSession(rs) && ((BOOT.perms || []).indexOf('admin') >= 0 || isStuck(rs.host, rs.name))) {
		body.appendChild(el('div', 'bp-sec-label', 'SESSION'));
		body.appendChild(el('div', 'bp-seat-line', 'Restart this session in place on the current Claude Code version. The conversation continues.'));
		var rsBtn = el('button', 'bp-ask-btn bp-seat-btn', 'Restart this session'); rsBtn.type = 'button';
		rsBtn.addEventListener('click', function () { askRestartSession(rs, rsBtn); });
		body.appendChild(rsBtn);
	}
	var row = el('div', 'bp-settings-gh');
	var save = el('button', 'bp-ask-btn', 'Save'); save.type = 'button'; save.disabled = true; row.appendChild(save);
	var note = el('span', null, ''); row.appendChild(note);
	body.appendChild(row);
	// ARCHIVE: the whole project packed into one file in the member's workspace; Settings > Your data > Project archives lists, restores, downloads and deletes them.
	body.appendChild(el('div', 'bp-sec-label', 'ARCHIVE'));
	var arcRow = el('div', 'bp-settings-gh');
	var arcBtn = el('button', 'bp-ask-btn', 'Archive project'); arcBtn.type = 'button'; arcBtn.disabled = true; arcRow.appendChild(arcBtn);
	var arcNote = el('span', null, 'Packs the whole project into one file in your workspace (the archives folder) and takes it off your project list. You find the file in Settings, Your data, where you can restore, download or delete it.'); arcNote.style.flex = '1 1 240px'; arcRow.appendChild(arcNote);
	body.appendChild(arcRow);
	var arcReg = false;
	function paintArc() { arcBtn.disabled = !arcReg || seatOn; arcBtn.title = seatOn ? 'Turn off the second seat first' : ''; }
	arcBtn.addEventListener('click', function () {
		bpConfirm('Archive ' + (proj.name || proj.path) + '? Its Claude session is stopped, the project folder is packed into one file in your workspace (archives) and the project leaves your list. You can restore it from Settings, Your data.', { okLabel: 'Archive' }).then(function (ok) {
			if (!ok) return;
			arcBtn.disabled = true;
			api('POST', BP + 'projects/archive', { project: proj.path }).then(function () {
				close(); toast('archiving ' + (proj.name || proj.path) + '…');
				var cur = state.view.type === 'project' && (state.projects || []).filter(function (x) { return String(x.id) === String(state.view.id); })[0];
				if (cur && (cur.full_path || cur.path) === proj.path) showView('journal', state.today.id); // the open project is the one going away
				dropProjectRecent(proj.path);
				loadProjects(); loadProjArchives(); if (onSaved) onSaved();
			}, function (e) { arcBtn.disabled = false; toast(e.message, true); });
		});
	});
	modal.appendChild(body); ov.appendChild(modal); document.body.appendChild(ov);
	function close() { clearTimeout(srcTimer); document.removeEventListener('keydown', onKey, true); ov.remove(); }
	function onKey(e) {
		if (e.key !== 'Escape') return;
		var all = document.querySelectorAll('.bp-modal-ov'); if (all.length && all[all.length - 1] !== ov) return; // a dialog opened from here is on top: Esc is its own
		e.preventDefault(); close();
	}
	document.addEventListener('keydown', onKey, true);
	x.addEventListener('click', close);
	ov.addEventListener('click', function (e) { if (e.target === ov) close(); });
	api('GET', BP + 'projects/settings?project=' + encodeURIComponent(proj.path)).then(function (r) {
		repoOwn.checked = !!r.own_key; paintRepoKey();
		remote.value = r.remote || ''; remoteWas = remote.value; dname.value = r.display_name || r.title || r.name || ''; titleOf = r.title || ''; parentsOf = r.parents || []; depthN.value = String(r.name_depth || 0); paintDepth(); hid.checked = !!r.show_hidden; hidWas = hid.checked; save.disabled = false;
		seatOn = !!r.seat2; paintSeat(); seatBtn.disabled = false;
		mailOn = !!r.email; if (mailAcct) paintMail();
		note.textContent = r.registered ? '' : 'Not in your project list yet - saving adds it.';
		arcReg = !!r.registered; paintArc();
		machineSel = r.machines || []; if (pcBox) loadMachines();
	}).catch(function (e) { toast(e.message, true); });
	save.addEventListener('click', function () {
		save.disabled = true;
		// a typed name is the task's title: one that renames the folder asks first (withMoveWord), as the task view's rename does
		withMoveWord(function (mf) { return api('PUT', BP + 'projects/settings', Object.assign({ project: proj.path, remote: remote.value.trim(), display_name: dname.value.trim(), name_depth: depthVal(), show_hidden: hid.checked }, remoteTouched && remote.value.trim() ? { link: true, own_key: repoOwn.checked } : {}, pcBox ? { machines: machineSel } : {}, mailAcct && mailAcct.configured ? { email: mailOn } : {}, mf ? { move_files: true, folders: mf } : {})); }).then(function (r) {
			if (r === MOVE_CANCELLED) { save.disabled = false; return; }
			if (r.moved && r.moved.length) { loadProjects(); loadTodos().then(renderTodos); }
			// "Show hidden files" changed: the open Files panel of this project lists by the new value at once (what its ⟳ does, with the open
			// folders and the scroll kept). A save that also moved the folder built the panel again already (followMove).
			if (hid.checked !== hidWas) { hidWas = hid.checked; var fp = !(r.moved && r.moved.length) && filesPanels[proj.path]; if (fp && fp.row.isConnected) fp.refresh(); }
			if (r.link && !r.link.linked) { // the settings are saved, the repo is not linked: say why here and stay open (Save tries again)
				remoteWas = r.remote || ''; testBad = true; paintKey(); save.disabled = false;
				testOut.className = 'bp-np-testout bad'; testOut.textContent = 'Saved, but the project could not be linked: ' + (r.link.error || r.link.reason || 'no answer from the repository');
				if (onSaved) onSaved(r); return;
			}
			toast(r.link ? 'saved and linked' + (r.link.pushed ? ' (pushed)' : r.link.reason ? ' (' + r.link.reason + ')' : '') : (r.delivered ? 'saved - the clone\u2019s .mam/context.md was refreshed' : 'saved'));
			if (r.name) { proj.name = r.name; var sp = state.projects.filter(function (q) { return q.path === proj.path; })[0]; if (sp) { sp.name = r.name; sp.title = r.title; sp.name_depth = r.name_depth; } renderProjects(); loadProjects().then(function () { renderRecents(); }); }
			if (onSaved) onSaved(r);
			close();
		}).catch(function (e) { toast(e.message, true); save.disabled = false; });
	});
	dname.focus();
}
// The workspace's ssh access key (or the button that creates one) into box: the New Project dialog and project settings share it.
export function fillAccessKey(key, box) {
	box.innerHTML = '';
	if (!key) {
		box.appendChild(el('div', 'bp-np-note', 'Your workspace has no ssh access key yet. Create one, then add it to your git host.'));
		var mk = el('button', 'bp-ask-btn', 'Create an access key'); mk.type = 'button';
		mk.addEventListener('click', function () {
			mk.disabled = true;
			api('POST', BP + 'projects/access-key').then(function (r) { fillAccessKey(r.key || '', box); }).catch(function (e) { mk.disabled = false; toast(e.message, true); });
		});
		box.appendChild(mk); return;
	}
	box.appendChild(el('div', 'bp-np-lab', 'Access key'));
	var row = el('div', 'bp-np-keyrow'), ki = el('input', 'bp-ask-input'); ki.type = 'text'; ki.readOnly = true; ki.value = key;
	ki.addEventListener('focus', function () { ki.select(); });
	var cp = el('button', 'bp-ask-btn', 'Copy'); cp.type = 'button'; cp.addEventListener('click', function () { copyText(key); });
	row.appendChild(ki); row.appendChild(cp); box.appendChild(row);
	box.appendChild(el('div', 'bp-np-note', 'Add this key to your git host (deploy key or account ssh key), then Test access.'));
}
