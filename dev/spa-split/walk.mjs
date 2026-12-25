// dev/spa-split/walk.mjs: opens every view of the app in headless Chromium against a throwaway server, clicks every
// button it finds once (and the buttons that click brings up), and writes what the page looks like after each step:
// an outline of the DOM plus every uncaught exception, console.error and failed request of that step.
// compare.sh runs it twice, against two dashboard directories, and diffs the two sets of files. It is not a test of the
// app's behaviour: it only asks "does the same input give the same page and the same errors".
// env: BASE, SID (the session cookie), OUT (a directory), ROOT (the repo), MAM_DB; optional WALK_MAX (steps, default 700)
import { spawn, execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
const { BASE, SID, OUT, ROOT } = process.env;
const MAX = Number(process.env.WALK_MAX || 700);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
rmSync(OUT + '/steps', { recursive: true, force: true }); mkdirSync(OUT + '/steps', { recursive: true }); mkdirSync(OUT + '/prof', { recursive: true });
const CDPPORT = 9800 + Math.floor(Math.random() * 400);
let bin = 'chromium'; try { bin = execFileSync('mam-browser', ['--path'], { encoding: 'utf8' }).trim() || bin; } catch (e) { /* plain chromium on PATH */ }
const chrome = spawn(bin, ['--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=' + CDPPORT, '--user-data-dir=' + OUT + '/prof', '--window-size=1400,1060', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', 'about:blank'], { stdio: 'ignore' });
process.on('exit', () => { try { chrome.kill(); } catch (e) { /* gone */ } }); // also when the walk itself fails
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(143));
let ws, id = 0; const pend = new Map(); let errs = []; let inflight = 0, lastNet = Date.now();
const send = (method, params) => new Promise((res, rej) => { const i = ++id; pend.set(i, [res, rej]); ws.send(JSON.stringify({ id: i, method, params: params || {} })); });
// what differs between two runs without meaning anything: the port, cache-bust numbers, the clock, random secrets
// ("×N" = how often a job still runs today; the seeded event of today is over at 00:02 so its state cannot flip between two runs)
const clean = (s) => String(s).split(BASE).join('BASE').replace(/\b\d{1,2}:\d\d(:\d\d)?( ?[AP]M\b)?/g, 'HH:MM').replace(/\b[A-Z2-7]{16,}\b/g, 'SECRET').replace(/\b(?:[A-Z2-7]{4} ){3,}[A-Z2-7]{4}\b/g, 'SECRET').replace(/×\d+/g, '×N').replace(/\b[0-9a-f]{24,}\b/g, 'HEX').replace(/\?v=\d+/g, '?v=N').replace(/\/app\/(?:vendor\/_m|m\/\d+)\/[^\s:)]*/g, 'APPJS').replace(/:\d+:\d+\)?/g, '');
async function connect() {
	for (let i = 0; i < 80; i++) {
		try { const l = await (await fetch('http://127.0.0.1:' + CDPPORT + '/json/list')).json(); const p = l.find((x) => x.type === 'page'); if (p) { ws = new WebSocket(p.webSocketDebuggerUrl); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; }); return; } } catch (e) { /* not up yet */ }
		await sleep(150);
	}
	throw new Error('no chromium');
}
await connect();
ws.onmessage = (m) => {
	const d = JSON.parse(m.data);
	if (d.id && pend.has(d.id)) { const [res, rej] = pend.get(d.id); pend.delete(d.id); if (d.error) rej(new Error(d.error.message)); else res(d.result); return; }
	const p = d.params || {};
	if (d.method === 'Runtime.exceptionThrown') { const x = p.exceptionDetails; errs.push('exception: ' + clean(((x.exception && x.exception.description) || x.text || '').split('\n').slice(0, 2).join(' / '))); }
	else if (d.method === 'Runtime.consoleAPICalled' && p.type === 'error') errs.push('console.error: ' + clean(p.args.map((a) => a.value || a.description || '').join(' ').split('\n')[0].slice(0, 300)));
	else if (d.method === 'Log.entryAdded' && p.entry.level === 'error') errs.push('log: ' + clean(p.entry.text + ' ' + (p.entry.url || '')).slice(0, 300));
	else if (d.method === 'Network.requestWillBeSent') { inflight++; lastNet = Date.now(); }
	else if (d.method === 'Network.loadingFinished' || d.method === 'Network.loadingFailed') { inflight = Math.max(0, inflight - 1); lastNet = Date.now(); }
	else if (d.method === 'Page.javascriptDialogOpening') send('Page.handleJavaScriptDialog', { accept: true, promptText: 'walk' }).catch(() => {});
};
for (const m of ['Runtime.enable', 'Page.enable', 'Network.enable', 'Log.enable']) await send(m);
// the page counts its own open writes (every fetch that is not a GET): netIdle gives a request up after 1.5 s without a network event, and
// a write that is still open then (it waits for a free connection behind slow reads) leaves a page that is one step behind in one walk only
await send('Page.addScriptToEvaluateOnNewDocument', { source: `(function(){try{if(!localStorage.getItem('bp_theme_mode'))localStorage.setItem('bp_theme_mode','dark');}catch(e){}var f=window.fetch;window.__walkWrites=0;window.fetch=function(u,o){var m=String((o&&o.method)||(u&&u.method)||'GET').toUpperCase();if(m==='GET'||m==='HEAD')return f.apply(this,arguments);window.__walkWrites++;var d=function(){window.__walkWrites--;};var p=f.apply(this,arguments);p.then(d,d);return p;};})()` });
await send('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => {});
await send('Network.setCookie', { name: 'mam_sess', value: SID, domain: 'localhost', path: '/', httpOnly: true });
const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('eval: ' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text)); return r.result.value; };
// quiet = no request for 300 ms (long polls and sockets end the wait after 4 s)
const netIdle = async (min) => { await sleep(min || 250); const t = Date.now(); while (Date.now() - t < 4000) { if (inflight === 0 && Date.now() - lastNet > 300) return; if (Date.now() - lastNet > 1500) { inflight = 0; return; } await sleep(60); } inflight = 0; };
// the app has started: its top bar is drawn (a busy host can take seconds; an app that never starts is a finding, not a crash)
const ready = async () => { for (let i = 0; i < 150; i++) { try { if (await ev(`!!(window.BP_BOOT && document.querySelector('.bp-top'))`)) return true; } catch (e) { /* between two pages */ } await sleep(100); } errs.push('walk: the app did not start within 15 s'); return false; };
// calm = quiet network, no write of the page still open (10 s at most, then the reads the answer starts), then the same outline three times in a row with no request open (6 s at most: something that ticks never stands still)
const writesOpen = async () => { try { return (await ev('window.__walkWrites|0')) > 0; } catch (e) { return false; } };
const idle = async (min) => { await netIdle(min); if (await writesOpen()) { for (let i = 0; i < 100 && (await writesOpen()); i++) await sleep(100); await netIdle(); } let prev = null, same = 0; for (let i = 0; i < 40; i++) { let o = null; try { o = await ev(OUTLINE); } catch (e) { /* between two pages */ } if (o !== null && o === prev && inflight === 0) { if (++same >= 2) return; } else same = 0; prev = o; await sleep(150); } };
const api = (m, p, b) => ev(`(async()=>{var r=await fetch('/api/bp/v1/'+${JSON.stringify(p)},{method:${JSON.stringify(m)},credentials:'same-origin',headers:{'X-WP-Nonce':window.BP_BOOT.nonce,'Content-Type':'application/json'},body:${b ? JSON.stringify(JSON.stringify(b)) : 'undefined'}});try{return await r.json()}catch(e){return null}})()`);

const OUTLINE = `(function(){var out=[];(function w(n,d){var t=n.tagName.toLowerCase();if(t==='script'||t==='style')return;var txt='';for(var c=n.firstChild;c;c=c.nextSibling)if(c.nodeType===3)txt+=c.nodeValue;txt=txt.replace(/\\s+/g,' ').trim();var a='';['hidden','disabled','aria-pressed','aria-current','aria-expanded','aria-selected','data-cat','placeholder','title','type','open'].forEach(function(k){if(n.hasAttribute(k))a+=' '+k+'='+n.getAttribute(k)});if(t==='input'||t==='textarea'||t==='select')a+=' value='+String(n.value).slice(0,80)+(n.checked?' checked':'');out.push(new Array(d+1).join(' ')+t+(n.id?'#'+n.id:'')+(typeof n.className==='string'&&n.className.trim()?'.'+n.className.trim().split(/\\s+/).sort().join('.'):'')+a+(txt?' | '+txt.slice(0,200):''));if(t==='svg'||t==='canvas'||t==='iframe')return;for(var c=n.firstElementChild;c;c=c.nextElementSibling)w(c,d+1)})(document.body,0);return 'theme='+document.documentElement.getAttribute('data-bp-theme')+' focus='+(document.activeElement?document.activeElement.tagName+'.'+(document.activeElement.className||''):'-')+'\\n'+out.join('\\n')})()`;
// the things a person can click, each with a key that survives a reload: its classes and its label
const CLICKABLES = `(function(){var seen={},out=[];[].forEach.call(document.querySelectorAll('button,[role=button],[role=tab],[role=menuitem],[role=option],summary,a[href="#"],.pstep-title,.todo-row,.bp-stg-cat'),function(n){if(!n.getClientRects().length||getComputedStyle(n).visibility==='hidden'||n.disabled)return;var label=(n.textContent||'').replace(/\\s+/g,' ').trim().slice(0,40)||n.getAttribute('title')||n.getAttribute('aria-label')||'';var key=n.tagName.toLowerCase()+'.'+(typeof n.className==='string'?n.className.trim().split(/\\s+/).sort().join('.'):'')+'|'+label;if(seen[key])return;seen[key]=1;out.push(key)});return out})()`;
const rectOf = (key) => ev(`(function(){var k=${JSON.stringify(key)},hit=null;[].some.call(document.querySelectorAll('button,[role=button],[role=tab],[role=menuitem],[role=option],summary,a[href="#"],.pstep-title,.todo-row,.bp-stg-cat'),function(n){if(!n.getClientRects().length||getComputedStyle(n).visibility==='hidden'||n.disabled)return false;var label=(n.textContent||'').replace(/\\s+/g,' ').trim().slice(0,40)||n.getAttribute('title')||n.getAttribute('aria-label')||'';var key=n.tagName.toLowerCase()+'.'+(typeof n.className==='string'?n.className.trim().split(/\\s+/).sort().join('.'):'')+'|'+label;if(key!==k)return false;hit=n;return true});if(!hit)return null;hit.scrollIntoView({block:'center',inline:'center'});var r=hit.getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()`);
const mouse = (type, x, y) => send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
const clickKey = async (key) => { const r = await rectOf(key); if (!r) return false; await mouse('mouseMoved', r.x, r.y); await mouse('mousePressed', r.x, r.y); await mouse('mouseReleased', r.x, r.y); return true; };
const key = async (k, mods, text) => { await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code: k.length === 1 ? 'Key' + k.toUpperCase() : k, modifiers: mods || 0, text: mods ? undefined : (text === undefined ? (k.length === 1 ? k : undefined) : text), windowsVirtualKeyCode: k.length === 1 ? k.toUpperCase().charCodeAt(0) : ({ Enter: 13, Escape: 27, Tab: 9, ArrowDown: 40, ArrowUp: 38 })[k] || 0 }); await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, modifiers: mods || 0 }); };
const typeText = async (s) => { for (const ch of s) await key(ch); };

let n = 0; const index = [], allErrs = [];
const snap = async (name) => {
	n++;
	let o; try { o = await ev(OUTLINE); } catch (e) { o = 'OUTLINE FAILED ' + e.message; }
	let where = ''; try { where = await ev('location.pathname+location.search'); } catch (e) { where = '?'; }
	const file = String(n).padStart(4, '0') + ' ' + clean(name).replace(/[^\w .,|=+-]/g, '_').slice(0, 90) + '.txt';
	writeFileSync(OUT + '/steps/' + file, 'at ' + where + '\n' + clean(o) + '\n');
	// errors go to their own list: a failed request can land one step earlier or later, the page it leaves cannot
	for (const e of errs) allErrs.push(file.slice(5, -4) + '\t' + e);
	index.push(file + '\t' + errs.length);
	errs = [];
};
const openView = async (v) => {
	const cur = await ev('location.origin').catch(() => '');
	if (cur !== BASE) { await send('Page.navigate', { url: BASE + '/app/' }); await ready(); await idle(300); }
	// a click of the walk may have put the view's own task in the trash or the archive ("Delete task"): every opening starts from the open task
	if (v.type === 'todo' || v.type === 'project') await api('POST', 'todo/' + Math.abs(v.id), { status: 'publish' });
	await ev(`(function(){var v=JSON.stringify({type:${JSON.stringify(v.type)},id:${JSON.stringify(v.id)},u:BP_BOOT.uid});sessionStorage.setItem('bp_view',v);localStorage.setItem('bp_view',v)})()`);
	await api('POST', 'view', { type: v.type, id: v.id });
	await send('Page.navigate', { url: BASE + '/app/' }); await ready(); await idle(300);
	for (const k of v.pre || []) { await clickKey(k); await idle(); }
};
const DENY = /sign out|log ?out|delete (my |this )?account|close (my )?account|remove (my )?account|delete everything/i;
const clicked = new Set(); let skipped = 0;
// one view: its picture, then every button once; a button that brings up new buttons gets those clicked too (one level)
const sweep = async (v, depth2) => {
	await openView(v); await snap(v.name);
	const base = await ev(CLICKABLES);
	for (const k of base) {
		if (clicked.has(k) || DENY.test(k)) continue;
		if (n >= MAX) { skipped++; continue; }
		clicked.add(k);
		await openView(v);
		if (!(await clickKey(k))) { errs = []; continue; }
		await idle(); await snap(v.name + ' + ' + k);
		if (!depth2) continue;
		let more = []; try { more = (await ev(CLICKABLES)).filter((x) => base.indexOf(x) === -1 && !clicked.has(x) && !DENY.test(x)); } catch (e) { /* navigated away */ }
		for (const k2 of more.slice(0, 10)) {
			if (n >= MAX) { skipped++; continue; }
			clicked.add(k2);
			await openView(v); if (!(await clickKey(k))) continue; await idle();
			if (!(await clickKey(k2))) { errs = []; continue; }
			await idle(); await snap(v.name + ' + ' + k + ' + ' + k2);
		}
	}
};

// ---- seed: the same member data in every run --------------------------------------------------------------------------
await send('Page.navigate', { url: BASE + '/app/' }); await ready(); await idle(600);
await snap('first load');
const seed = JSON.parse(execFileSync('node', [ROOT + '/dev/cal-e2e/seed.mjs'], { env: { ...process.env, MAM_SECRETS: '/dev/null' }, encoding: 'utf8' }).trim().split('\n').pop());
// of the three seeded jobs only the daily one stays: the hourly and the ten-minute job swap places in the day's list with the clock
execFileSync('node', [ROOT + '/dev/cal-e2e/seed-sql.mjs'], { env: { ...process.env, MAM_SECRETS: '/dev/null', SQL: "DELETE FROM jobs WHERE name IN ('tick', 'frequent')" }, encoding: 'utf8' });
const ymd = (d) => d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
const TODAY = ymd(new Date()), TOM = ymd(new Date(Date.now() + 86400000));
const T1 = await api('POST', 'todo', { title: 'Walk alpha plain task', status: 'publish' });
const T2 = await api('POST', 'todo', { title: 'Walk beta with steps', status: 'publish' });
for (const t of ['first step', 'second step', 'third step']) await api('POST', 'todo/' + T2.id + '/steps', { title: 'Walk ' + t });
const T3 = await api('POST', 'todo', { title: 'Walk gamma to archive', status: 'publish' });
await api('POST', 'todo/bulk', { ids: [T3.id], action: 'archive' });
await api('POST', 'calendar/task', { date: TODAY, title: 'Walk task today' });
await api('POST', 'calendar/event', { date: TODAY, title: 'Walk event today', start: '00:01', end: '00:02' });
await api('POST', 'calendar/event', { date: TOM, title: 'Walk event tomorrow', start: '09:00', end: '09:30' });
await api('POST', 'projects/steps', { project: 'work/app', title: 'Walk project step' });
errs = [];

// ---- the walk ---------------------------------------------------------------------------------------------------------
// a project's view is opened by MINUS the id of its task (since the tasks became one kind of item: taskOfProject in app/nav.js)
const views = [
	{ name: 'journal', type: 'journal', id: 0 }, { name: 'tasks', type: 'tasks', id: 0 }, { name: 'task', type: 'todo', id: T1.id }, { name: 'task-steps', type: 'todo', id: T2.id },
	{ name: 'calendar', type: 'calendar', id: 0 }, { name: 'project', type: 'project', id: -seed.proj }, { name: 'manage-projects', type: 'manage-projects', id: 0 },
	{ name: 'sessions', type: 'sessions', id: 0 }, { name: 'minds', type: 'minds', id: 0 }, { name: 'graph', type: 'graph', id: 0 }, { name: 'settings', type: 'settings', id: 0 },
];
for (const v of views) await sweep(v, true);
// every Settings category, with its own buttons
await openView(views[views.length - 1]);
const cats = (await ev(CLICKABLES)).filter((k) => /bp-stg-cat/.test(k));
for (const c of cats) await sweep({ name: 'settings ' + c.split('|')[1], type: 'settings', id: 0, pre: [c] }, true);

// search / switch (Ctrl+K), the New Task dialog filled in and sent, keys in the task view and the calendar
await openView(views[0]); await key('k', 2); await idle(); await snap('switcher open'); await typeText('walk'); await idle(400); await snap('switcher typed'); await key('Enter'); await idle(); await snap('switcher enter');
await openView(views[1]);
const nt = (await ev(CLICKABLES)).find((k) => /\|New Task$/.test(k));
if (nt) { await clickKey(nt); await idle(); await typeText('Walk made in the dialog'); await idle(); await snap('new task typed'); await key('Enter'); await idle(600); await snap('new task sent'); }
await openView(views[2]); for (const k of ['t', 'b']) { await key(k); await idle(); await snap('task key ' + k); }
await openView(views[4]); for (const k of ['j', 'k', 't', '/', 'a', 'e']) { await key(k); await idle(); await snap('calendar key ' + k); await key('Escape'); await idle(100); }
await openView(views[0]); for (const k of ['<', '>']) { await key(k, 0, k); await idle(); await snap('journal key ' + k); }
// a phone-sized window: the narrow layout and the toolbar overflow
await send('Emulation.setDeviceMetricsOverride', { width: 400, height: 800, deviceScaleFactor: 2, mobile: true });
for (const v of [views[0], views[1], views[2], views[4], views[5], views[10]]) { await openView(v); await snap('narrow ' + v.name); const m = (await ev(CLICKABLES)).filter((k) => !clicked.has(k) && !DENY.test(k)).slice(0, 6); for (const k of m) { clicked.add(k); await openView(v); if (await clickKey(k)) { await idle(); await snap('narrow ' + v.name + ' + ' + k); } } }

writeFileSync(OUT + '/index.txt', index.join('\n') + '\n');
writeFileSync(OUT + '/errors.txt', allErrs.join('\n') + (allErrs.length ? '\n' : ''));
console.log('walk: ' + n + ' steps, ' + allErrs.filter((e) => /\t(exception|console\.error):/.test(e)).length + ' exceptions and console errors, ' + allErrs.filter((e) => /\tlog:/.test(e)).length + ' failed requests, ' + skipped + ' clicks skipped by WALK_MAX=' + MAX);
chrome.kill(); process.exit(0);
