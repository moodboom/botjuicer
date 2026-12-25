// dev/spa-split/term-walk.mjs: the terminal area of a task with a folder (app/terminal.js, term-attach.js, term-embed.js, term-watch.js, panes.js, models.js) in headless Chromium against a
// throwaway server that has NO workspace. This script answers claw/*, projects/links|files and the ttyd page itself through CDP Fetch: the
// "terminal" is a fake xterm that records every key, paste, wheel and term.input that reaches it. Each step writes the pane's state, the
// toasts, what the terminal got, the requests the page sent and every exception / console error to OUT/transcript.txt, so two checkouts can
// be compared with diff (term-walk.sh). WALK=1 (default): start view, Stop / Compact without a session, split modes, splitter drag, pane
// hotkeys, maximize + reload, narrow tabs, start model, start, typer, paste (text, image), attach, history, doctor, keys inside the frame,
// model switch, maximize with a terminal, Compact, updating card, session ended, Stop, Stop immediately, deep link, the other harness,
// touch device (phone keyboard, touch keys, swipe), a terminal that never attaches. WALK=3: Ctrl+Up / Ctrl+Down in a task with a
// folder (with and without a session, from the frame and from the task pane) and in a plain task, the history modal's focus. WALK=2: second seat, a site extension, plan limit on
// attach, deep link that starts the session. Not proven here (needs a real workspace): anything ttyd, tmux or Claude does with what it gets.
// env: BASE, SID, OUT, ROOT (the checkout whose server runs), SEED (dev/cal-e2e/seed-sql.mjs), MAM_DB, WALK
import { spawn, execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
const { BASE, SID, OUT, ROOT, SEED, MAM_DB } = process.env;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
rmSync(OUT + '/prof', { recursive: true, force: true }); mkdirSync(OUT + '/prof', { recursive: true });
let bin = 'chromium'; try { bin = execFileSync('mam-browser', ['--path'], { encoding: 'utf8' }).trim() || bin; } catch (e) { /* PATH */ }
const chrome = spawn(bin, ['--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0', '--user-data-dir=' + OUT + '/prof', '--window-size=1400,1000', 'about:blank'], { stdio: 'ignore' });
process.on('exit', () => { try { chrome.kill(); } catch (e) { /* gone */ } });
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(143));
let ws, id = 0; const pend = new Map(); let errs = [], reqs = [];
const send = (method, params) => new Promise((res, rej) => { const i = ++id; pend.set(i, [res, rej]); ws.send(JSON.stringify({ id: i, method, params: params || {} })); });
for (let i = 0; i < 300 && !ws; i++) {
	try { const port = Number(readFileSync(OUT + '/prof/DevToolsActivePort', 'utf8').split('\n')[0]); const l = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json(); const p = l.find((x) => x.type === 'page'); if (p) { ws = new WebSocket(p.webSocketDebuggerUrl); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; }); } } catch (e) { ws = null; }
	if (!ws) await sleep(100);
}
if (!ws) throw new Error('no chromium');
const mask = (s) => String(s).split(BASE).join('BASE').replace(/start-[a-z0-9]+/g, 'start-ID').replace(/img-\d+\.jpg/g, 'img-T.jpg').replace(/\b\d{13}-/g, 'T-').replace(/\b\d{13}\b/g, 'T').replace(/app\/m\/\d+\//g, 'app/m/V/').replace(/:\d+:\d+\)?/g, ':L:C');

// ---- the fake workspace
const PROJ = 'a1-walk-project';
const sess = (name, extra) => Object.assign({ name, host: 'sandbox', cwd: '/home/x/projects/' + PROJ, project: PROJ, label: PROJ }, extra || {});
const W = { live: [], dropAfterStop: false, stopArmed: false, updating: false, health: 'EXISTS=1\nC /dev/pts/1 80 24 100\nD /dev/pts/1 80 24 200\n', model: 'claude-opus-4-8', n: 0 };
const TTYD = `<!doctype html><html><head><meta charset="utf-8"><title>fake ttyd</title></head><body style="margin:0;background:#111;color:#ccc;font:13px monospace">
<div class="xterm"><div class="xterm-screen" style="height:200px"><div class="xterm-rows"><div>fake terminal row</div></div></div><textarea class="xterm-helper-textarea"></textarea></div>
<script>
window.__log=[];var L=function(x){window.__log.push(x)};
var R=['old output','\\u2500\\u2500\\u2500\\u2500\\u2500\\u2500\\u2500\\u2500','\\u276f\\u00a0draft line one','  second line','\\u2500\\u2500\\u2500\\u2500\\u2500\\u2500\\u2500\\u2500','  ? for shortcuts'];
function ln(s){return {isWrapped:false,translateToString:function(t){return t?s.replace(/\\s+$/,''):s}}}
window.term={cols:80,rows:6,buffer:{active:{type:'normal',baseY:0,cursorY:2,cursorX:5,viewportY:0,length:6,getLine:function(y){return R[y]===undefined?undefined:ln(R[y])}}},
parser:{registerOscHandler:function(n,fn){window.__osc=fn;L('osc handler '+n)}},hasSelection:function(){return false},getSelection:function(){return ''},input:function(d){L('term.input '+JSON.stringify(d))},write:function(){}};
var ta=document.querySelector('textarea');
ta.addEventListener('keydown',function(e){L('xterm key '+(e.ctrlKey?'Ctrl+':'')+(e.shiftKey?'Shift+':'')+(e.altKey?'Alt+':'')+e.key+' kc='+e.keyCode+(e.defaultPrevented?' prevented':''))});
ta.addEventListener('paste',function(e){L('xterm paste '+JSON.stringify(e.clipboardData?e.clipboardData.getData('text/plain'):null))});
document.querySelector('.xterm-screen').addEventListener('wheel',function(e){L('wheel '+(e.deltaY<0?'up':'down'))});
setTimeout(function(){L('WebSocket wrapped by the app: '+!!window.WebSocket.__bp);try{var w=new WebSocket(location.origin.replace(/^http/,'ws')+'/__a1_no_socket');w.onclose=function(){L('socket closed')}}catch(e){L('socket threw')}},300);
</script></body></html>`;
const json = (p, body, code) => send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: code || 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(body)).toString('base64') });
const onFetch = async (p) => {
	const u = p.request.url, m = p.request.method;
	if (/\/ext\/a1\.js/.test(u)) { reqs.push('EXT script'); return send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/javascript' }], body: Buffer.from("window.BPExt={init:function(h){window.__ext=Object.keys(h).sort().join(',');var b=h.settingsPanel('A1 panel','a1');b.textContent='a1 panel body';h.toast('ext loaded')}}").toString('base64') }); }
	if (/\/claw\/\?/.test(u)) { reqs.push('FRAME ' + mask(decodeURIComponent(u.replace(/^.*\/claw\/\?/, '')))); return send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }], body: Buffer.from(TTYD).toString('base64') }); }
	const path = u.replace(/^.*\/bp\/v1\//, '').split('?')[0], qs = decodeURIComponent((u.split('?')[1] || ''));
	let b = {}; try { b = JSON.parse(p.request.postData || '{}'); } catch (e) { b = {}; }
	if (b && typeof b.data === 'string') b.data = '<' + (b.data.length > 0 ? 'base64' : 'empty') + '>';
	if (b && b.events) b = { events: b.events.map((e) => ({ sess: e.sess, code: e.code, clean: e.clean, unload: e.unload, probe: e.probe })) };
	reqs.push(m + ' ' + path + (m === 'GET' ? (qs ? ' ?' + qs.replace(/&?_=\d+/, '') : '') : ' ' + mask(JSON.stringify(b))));
	let body = m === 'GET' ? {} : { ok: true };
	if (path === 'claw/sessions') body = W.live;
	else if (path === 'claw/start') { const s = sess('claude-' + PROJ + '-s' + (++W.n), b.seat === 2 ? { seat: 2 } : {}); W.live = W.live.concat([s]); body = Object.assign({ ok: true }, s); }
	else if (path === 'claw/kill') { W.live = W.live.filter((s) => s.name !== b.session); }
	else if (path === 'claw/stop') { W.stopArmed = b.session; }
	else if (path === 'claw/model') body = { model: W.model };
	else if (path === 'claw/health') body = { raw: W.health };
	else if (path === 'claw/buffer') body = { text: 'line one of the history\nline two of the history\n' };
	else if (path === 'claw/upload') body = { ok: true, path: '/home/x/projects/' + PROJ + '/upload/' + b.name };
	else if (path === 'claw/sandbox/updating') body = { updating: W.updating };
	else if (path === 'claw/sandbox') body = { status: 'RUNNING', address: 'x' };
	else if (path === 'projects/links') body = { added: 0, paths: [] };
	else if (path === 'projects/files') body = { ok: true, files: ['a.txt', 'upload/note.txt'] };
	return json(p, body);
};
ws.onmessage = (mm) => {
	const d = JSON.parse(mm.data);
	if (d.id && pend.has(d.id)) { const [res, rej] = pend.get(d.id); pend.delete(d.id); if (d.error) rej(new Error(d.error.message)); else res(d.result); return; }
	const p = d.params || {};
	if (d.method === 'Runtime.exceptionThrown') { const x = p.exceptionDetails; errs.push('EXCEPTION: ' + mask(((x.exception && x.exception.description) || x.text || '').split('\n').slice(0, 3).join(' / '))); }
	else if (d.method === 'Runtime.consoleAPICalled' && (p.type === 'error' || p.type === 'warning')) errs.push('console.' + p.type + ': ' + mask(p.args.map((a) => a.value || a.description || '').join(' ').split('\n')[0].slice(0, 300)));
	else if (d.method === 'Log.entryAdded' && p.entry.level === 'error') errs.push('log: ' + mask(p.entry.text + ' ' + (p.entry.url || '')).slice(0, 300));
	else if (d.method === 'Fetch.requestPaused') onFetch(p).catch((e) => errs.push('walk: fetch stub failed ' + e.message));
	else if (d.method === 'Page.javascriptDialogOpening') { errs.push('native dialog: ' + p.message.slice(0, 80)); send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {}); }
};
for (const m of ['Runtime.enable', 'Page.enable', 'Network.enable', 'Log.enable']) await send(m);
await send('Network.setCookie', { name: 'mam_sess', value: SID, domain: 'localhost', path: '/', httpOnly: true });
await send('Browser.grantPermissions', { permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'], origin: BASE }).catch((e) => errs.push('walk: no clipboard grant ' + e.message));
await send('Fetch.enable', { patterns: [{ urlPattern: '*/bp/v1/claw/*', requestStage: 'Request' }, { urlPattern: '*/claw/?*', requestStage: 'Request' }, { urlPattern: '*/ext/a1.js*', requestStage: 'Request' }, { urlPattern: '*/bp/v1/projects/links*', requestStage: 'Request' }, { urlPattern: '*/bp/v1/projects/files*', requestStage: 'Request' }] });
await send('Page.addScriptToEvaluateOnNewDocument', { source: `(function(){if(window.top!==window)return;var v;Object.defineProperty(window,'BP_BOOT',{configurable:true,get:function(){return v},set:function(x){if(x){x.claw_hosts=['sandbox'];${process.env.WALK === '2' ? "x.ext=['/ext/a1.js'];x.attachMax=5;" : ''}x.features=Object.assign({},x.features,{bridge:true})}v=x}});
window.__toasts=[];new MutationObserver(function(ms){ms.forEach(function(m){[].forEach.call(m.addedNodes,function(n){if(n.classList&&n.classList.contains('toast'))window.__toasts.push(n.textContent)})})}).observe(document,{childList:true,subtree:true})})()` });
const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true }); if (r.exceptionDetails) throw new Error('eval: ' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text) + ' <- ' + expr.slice(0, 140)); return r.result.value; };
const waitFor = async (expr, what, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { try { if (await ev('!!(' + expr + ')')) return true; } catch (e) { /* between pages */ } await sleep(40); } errs.push('walk: TIMEOUT waiting for ' + what); return false; };
const q = (sel) => `document.querySelector(${JSON.stringify(sel)})`;
const click = (sel) => ev(`(function(){var e=${q(sel)};if(!e)return 'NO '+${JSON.stringify(sel)};e.click();return true})()`);
const clickText = (sel, txt) => ev(`(function(){var l=[].slice.call(document.querySelectorAll(${JSON.stringify(sel)}));var e=l.filter(function(x){return x.textContent.trim().indexOf(${JSON.stringify(txt)})===0})[0];if(!e)return 'NO '+${JSON.stringify(sel + ' ' + txt)};e.click();return true})()`);
const api = (m, p, b) => ev(`(async()=>{var r=await fetch('/api/bp/v1/'+${JSON.stringify(p)},{method:${JSON.stringify(m)},credentials:'same-origin',headers:{'X-WP-Nonce':window.BP_BOOT.nonce,'Content-Type':'application/json'},body:${b === undefined ? 'undefined' : JSON.stringify(JSON.stringify(b))}});var t=await r.text();try{return JSON.parse(t)}catch(e){return {raw:t,status:r.status}}})()`);
const fr = (expr) => ev(`(function(){var f=document.querySelector('#bp-term .term-frame');var w=f&&f.contentWindow;if(!w||!w.__log)return null;return w.eval(${JSON.stringify(expr)})})()`);
const key = async (k, code, mods) => { await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code, modifiers: mods, windowsVirtualKeyCode: { ArrowUp: 38, ArrowDown: 40, Enter: 13, Escape: 27, s: 83, a: 65, b: 66 }[k] || 0 }); await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, modifiers: mods }); };
const frameKey = (init) => fr(`(function(){var e=new KeyboardEvent('keydown',Object.assign({bubbles:true,cancelable:true},${JSON.stringify(init)}));ta.dispatchEvent(e);return e.defaultPrevented})()`);
const STATE = `(function(){var sp=document.querySelector('.td-split'),t=document.getElementById('bp-term'),a=document.activeElement,ms=document.querySelector('select.bp-term-model')||null,pk=document.querySelector('select.claw-model-pick'),acts=document.getElementById('bp-term-acts');
var vis=function(e){return !!(e&&e.getClientRects().length)};
return JSON.stringify({split:sp?{mode:sp.getAttribute('data-mode'),max:sp.getAttribute('data-max')||'',cls:sp.className.replace(/\\s+/g,' ')}:null,appMax:document.getElementById('bp-app').classList.contains('bp-max'),bodyMax:document.body.classList.contains('bp-max'),
term:t?t.getAttribute('data-claw'):null,frameVisible:vis(t&&t.querySelector('.term-frame')),lead:(document.querySelector('.claw-lead')||{}).textContent||null,go:(document.querySelector('.claw-go')||{}).textContent||null,
startPick:pk?{v:pk.value,opts:[].map.call(pk.options,function(o){return o.textContent+(o.disabled?' [disabled]':'')})}:null,
keys:t?[].map.call(t.querySelectorAll('.term-keys > *'),function(n){return (n.tagName==='SELECT'?'select.'+n.className+'='+n.value+(n.style.display==='none'?' (hidden)':''):n.textContent.trim()||n.className)+(vis(n)?'':' (not shown)')}):null,
typer:t?vis(t.querySelector('.term-typer')):null,acts:acts?[].map.call(acts.children,function(n){return n.textContent}):null,
focus:a?(a.tagName.toLowerCase()+(a.className?'.'+String(a.className).split(' ')[0]:'')):null,modal:[].map.call(document.querySelectorAll('.bp-modal-ov .bp-modal-title, .bp-modal-ov .bp-ask-body'),function(n){return n.textContent.slice(0,160)}),
maxBtns:[].map.call(document.querySelectorAll('.td-max-btn'),function(n){return n.textContent}).join(''),syncHidden:[].map.call(document.querySelectorAll('.bp-head-sync, .bp-cx'),function(b){return b.style.display}).join(',')})})()`;
const out = []; let stepN = 0;
const step = async (name, extra) => {
	await sleep(250);
	let st = '?'; try { st = await ev(STATE); } catch (e) { st = 'STATE FAILED ' + e.message; }
	let toasts = []; try { toasts = await ev('(window.__toasts||[]).splice(0)'); } catch (e) { /* nav */ }
	let fl = null; try { fl = await fr('window.__log.splice(0)'); } catch (e) { fl = ['frame log failed ' + e.message]; }
	const rq = [...new Set(reqs.splice(0))].sort();
	out.push('=== ' + (++stepN) + ' ' + name);
	if (extra !== undefined) out.push('  result: ' + mask(JSON.stringify(extra)));
	out.push('  state: ' + mask(st));
	if (toasts.length) out.push('  toasts: ' + mask(JSON.stringify(toasts)));
	if (fl && fl.length) out.push('  terminal got: ' + mask(JSON.stringify(fl)));
	if (rq.length) out.push('  requests: ' + rq.join(' | '));
	for (const e of errs.splice(0)) out.push('  !! ' + e);
	writeFileSync(OUT + '/transcript.txt', out.join('\n') + '\n');
};
const open = async (hash) => { await send('Page.navigate', { url: BASE + '/app/' + (hash || '') }); await waitFor(q('.bp-top') + '&&' + q('.td-split'), 'the task view', 15000); await sleep(900); };
const shot = async (name) => { const r = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(OUT + '/' + name + '.png', Buffer.from(r.data, 'base64')); };

// ---- seed: one task with a folder, opened as the project view
await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-top'), 'the app', 15000); await sleep(500);
const T = (await api('POST', 'todo', { title: 'A1 walk project', status: 'publish' })).id;
execFileSync('node', [SEED], { env: { ...process.env, ROOT, MAM_SECRETS: '/dev/null', MAM_DB, SQL: `INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (${T}, :uid, '${PROJ}', 0, 0)` }, encoding: 'utf8' });
await ev(`(function(){var v=JSON.stringify({type:'project',id:${-T},u:BP_BOOT.uid});sessionStorage.setItem('bp_view',v);localStorage.setItem('bp_view',v)})()`);
await api('POST', 'view', { type: 'project', id: -T, title: PROJ });
errs = []; reqs = [];

if (process.env.WALK === '2') {
	execFileSync('node', [SEED], { env: { ...process.env, ROOT, MAM_SECRETS: '/dev/null', MAM_DB, SQL: `UPDATE task_dir SET seat2 = 1 WHERE todo = ${T}` }, encoding: 'utf8' });
	await open(); await waitFor(q('.claw-go'), 'the start button');
	await step('seat 2 project, no session: the seat selector is in the start view', [await ev(`(function(){var s=document.querySelector('#bp-claw-pick select.bp-seat-sel');return s?{hidden:s.hidden,v:s.value}:null})()`), await ev('window.__ext||null')]);
	await ev(`(function(){var s=document.querySelector('select.bp-seat-sel');s.value='2';s.dispatchEvent(new Event('change',{bubbles:true}))})()`); await sleep(400);
	await step('choose seat 2: the one-time note', await ev(`localStorage.getItem('bp_seat:${PROJ}')`));
	await click('.bp-modal-ov .bp-ask-ok'); await sleep(200);
	await step('Okay');
	await click('.claw-go'); await waitFor(q('#bp-term .term-frame'), 'the seat 2 terminal'); await sleep(1200);
	await step('▶ start on seat 2', await ev(`(function(){var s=document.querySelector('#bp-term .term-keys select.bp-seat-sel');return s?{hidden:s.hidden,v:s.value}:'seat selector not in the key bar'})()`));
	await fr(`window.__osc('c;'+btoa('copied text'))`); await sleep(400);
	await step('the terminal sends OSC 52 (a mouse selection): on the clipboard', await ev(`navigator.clipboard.readText()`).catch((e) => 'clipboard read failed: ' + e.message));
	await ev(`(function(){var i=document.querySelector('#bp-term .term-keys input[type=file]');var dt=new DataTransfer();dt.items.add(new File(['hello file'],'big.txt',{type:'text/plain'}));i.files=dt.files;i.dispatchEvent(new Event('change'))})()`); await sleep(400);
	await step('📎 a file over the plan limit is refused');
	await step('Compact on seat 2', await click('#bp-sync-clear'));
	await key('s', 'KeyS', 2 | 8); await step('Ctrl+Shift+S on seat 2');
	await step('Stop menu on seat 2', [await click('button[title="Stop choices"]'), await ev(`[].map.call(document.querySelectorAll('.bp-cx-menu:not([hidden]) > *'),function(n){return n.textContent.slice(0,60)})`)]);
	await key('Escape', 'Escape', 0);
	await click('.bp-cx-stop'); await sleep(400);
	await step('Stop on seat 2: asks once (no compact there)');
	await click('.bp-modal-ov .bp-ask-ok'); await waitFor(q('.claw-go'), 'the start button after the seat 2 stop', 6000); await sleep(300);
	await step('confirmed: killed, back to ▶ start on seat 2');
	await ev(`(function(){var s=document.querySelector('select.bp-seat-sel');s.value='1';s.dispatchEvent(new Event('change',{bubbles:true}))})()`); await sleep(400);
	await step('back to seat 1', await ev(`localStorage.getItem('bp_seat:${PROJ}')`));
	// Settings: the extension's panel (extSettings)
	await step('extension loaded at boot (hooks it got)', await ev('window.__ext||null'));
	// deep link with no session: the start happens by itself, the ask is typed after the 12 s a new session gets
	W.live = [];
	await send('Page.navigate', { url: 'about:blank' }); await sleep(200);
	await open('#project=' + PROJ + '&ask=' + encodeURIComponent('fresh ask')); await waitFor(q('#bp-term .term-frame'), 'the auto-started terminal', 8000); await sleep(1000);
	await step('deep link with no session: started by itself');
	await sleep(12500);
	await step('12 s later: the ask is typed');
	out.push('=== END'); writeFileSync(OUT + '/transcript.txt', out.join('\n') + '\n');
	console.log('walk 2 done: ' + stepN + ' steps, ' + out.filter((l) => l.startsWith('  !! ')).length + ' error lines');
	process.exit(0);
}
if (process.env.WALK === '3') { // pane hotkeys and the history modal's focus (the two fixes of 2026-12-23)
	const setView = async (type, vid) => { await ev(`(function(){var v=JSON.stringify({type:${JSON.stringify(type)},id:${vid},u:BP_BOOT.uid});sessionStorage.setItem('bp_view',v);localStorage.setItem('bp_view',v)})()`); await api('POST', 'view', { type, id: vid }); };
	const four = async (what) => {
		await key('ArrowUp', 'ArrowUp', 2); await step(what + ': Ctrl+Up');
		await key('ArrowUp', 'ArrowUp', 2); await step(what + ': Ctrl+Up again');
		await key('ArrowDown', 'ArrowDown', 2); await step(what + ': Ctrl+Down');
		await key('ArrowDown', 'ArrowDown', 2); await step(what + ': Ctrl+Down again');
	};
	const resplit = () => ev(`(function(){var s=document.querySelector('.td-split');if(s.getAttribute('data-mode')!=='split'){var b=document.querySelector('.td-split-btn.'+(s.getAttribute('data-mode')==='body'?'up':'dn'));if(b)b.click()}document.activeElement&&document.activeElement.blur&&document.activeElement.blur()})()`);
	await open(); await waitFor(q('.claw-go'), 'the start button');
	await step('project view (task with a folder), no session');
	await four('folder task, no session');
	await resplit();
	await click('.claw-go'); await waitFor(q('#bp-term .term-frame'), 'the embedded terminal'); await waitFor(`(function(){var f=${q('#bp-term .term-frame')};return f&&f.contentWindow&&f.contentWindow.__log})()`, 'the fake ttyd page'); await sleep(1200);
	await ev(`(function(){var f=document.querySelector('#bp-term .term-frame');f.contentWindow.focus();f.contentDocument.querySelector('textarea').focus()})()`);
	await step('session started, focus in the terminal');
	await step('from inside the terminal frame: Ctrl+Up', await frameKey({ key: 'ArrowUp', code: 'ArrowUp', ctrlKey: true }));
	await key('ArrowUp', 'ArrowUp', 2); await step('Ctrl+Up again (now from the task pane)');
	await key('ArrowDown', 'ArrowDown', 2); await step('Ctrl+Down (from the task pane)');
	await key('ArrowDown', 'ArrowDown', 2); await step('Ctrl+Down again (the key lands in the terminal frame)');
	await key('ArrowUp', 'ArrowUp', 2); await step('Ctrl+Up (from inside the frame, a real key)');
	await key('ArrowUp', 'ArrowUp', 2); await step('Ctrl+Up again');
	await key('ArrowUp', 'ArrowUp', 2); await step('Ctrl+Up a third time (stays)');
	await resplit();
	await step('notes opened ("open")', await click('.bp-notes-fold'));
	await key('ArrowDown', 'ArrowDown', 2); await step('notes open: Ctrl+Down');
	await key('ArrowUp', 'ArrowUp', 2); await step('notes open: Ctrl+Up goes to the notes editor');
	await key('ArrowUp', 'ArrowUp', 2); await step('notes open: Ctrl+Up again');
	await resplit();
	// the history modal
	await key('ArrowDown', 'ArrowDown', 2); await step('focus in the terminal (Ctrl+Down)');
	await key('a', 'KeyA', 0); await step('a key typed: the terminal gets it');
	await clickText('#bp-term .term-key', '⧉'); await sleep(400);
	await step('⧉ history: the modal has the focus');
	await key('Escape', 'Escape', 0); await step('Esc: closed, focus back in the terminal');
	await key('b', 'KeyB', 0); await step('a key typed: the terminal gets it again');
	await clickText('#bp-term .term-key', '⧉'); await sleep(400);
	await click('.bp-modal-ov .bp-modal-x'); await step('⧉ again, closed with ✕: focus back in the terminal');
	// the same task opened as a task view
	await setView('todo', T); await open(); await sleep(600);
	await step('the task with a folder opened as view "todo"', await ev('JSON.stringify([location.pathname, !!document.querySelector("#bp-term")])'));
	// a task without a folder
	const T2 = (await api('POST', 'todo', { title: 'A1 plain task', status: 'publish' })).id;
	await setView('todo', T2); await open(); await sleep(600);
	await ev(`document.activeElement&&document.activeElement.blur&&document.activeElement.blur()`);
	await step('task without a folder', await ev(`document.querySelector('.td-split').className`));
	await four('plain task');
	await four('plain task, second round');
	out.push('=== END'); writeFileSync(OUT + '/transcript.txt', out.join('\n') + '\n');
	console.log('walk 3 done: ' + stepN + ' steps, ' + out.filter((l) => l.startsWith('  !! ')).length + ' error lines');
	process.exit(0);
}
// ---- 1. no session: the start state, the top bar's Stop and Compact
await open(); await waitFor(q('.claw-go'), 'the start button');
await step('open the task with a folder, no session running'); await shot('01-start');
await step('top bar Stop with no session', await click('.bp-cx-stop'));
await step('Stop menu opened with no session', [await click('button[title="Stop choices"]'), await ev(`[].map.call(document.querySelectorAll('.bp-cx-menu:not([hidden]) > *'),function(n){return n.textContent})`)]);
await key('Escape', 'Escape', 0);
await step('Compact with no session', await click('#bp-sync-clear'));
await key('s', 'KeyS', 2 | 8);
await step('Ctrl+Shift+S with no session');
// ---- 2. panes without a terminal
await step('▼ Session', await click('.td-split-btn.dn'));
await step('▼ Session again', await click('.td-split-btn.dn'));
await step('▲ Task', await click('.td-split-btn.up'));
await step('▲ Task again', await click('.td-split-btn.up'));
{ const r = await ev(`(function(){var g=document.querySelector('.td-splitter .td-grip').getBoundingClientRect(),s=document.querySelector('.td-split').getBoundingClientRect();return {x:g.left+g.width/2,y:g.top+g.height/2,top:s.top,h:s.height}})()`);
	const m = (type, y, b) => send('Input.dispatchMouseEvent', { type, x: r.x, y, button: 'left', buttons: b, clickCount: 1 });
	await m('mouseMoved', r.y, 0); await m('mousePressed', r.y, 1); await m('mouseMoved', r.top + r.h * 0.3, 1); const during = await ev(`document.body.classList.contains('bp-dragging')`); await m('mouseReleased', r.top + r.h * 0.3, 0);
	await step('drag the splitter to 30%', { dragging: during, after: await ev(`document.body.classList.contains('bp-dragging')`), h: await ev(`String(Math.round(parseFloat(document.querySelector('.td-split').style.getPropertyValue('--body-h'))))`), stored: await ev(`String(Math.round(100*parseFloat(localStorage.getItem('bp_td_body_ratio'))))`) }); }
await ev(`document.body.focus()`);
await key('ArrowDown', 'ArrowDown', 2); await step('Ctrl+Down (1st)');
await key('ArrowDown', 'ArrowDown', 2); await step('Ctrl+Down (2nd)');
await key('ArrowUp', 'ArrowUp', 2); await step('Ctrl+Up (direction change)');
await key('ArrowUp', 'ArrowUp', 2); await step('Ctrl+Up (2nd)');
await key('ArrowUp', 'ArrowUp', 2); await step('Ctrl+Up (3rd)');
await step('maximize the task pane (first ⤢ on the page)', await ev(`(function(){var b=[].filter.call(document.querySelectorAll('.td-max-btn'),function(x){return x.getClientRects().length})[0];if(!b)return 'no visible max button';b.click();return b.closest('.td-pane')?b.closest('.td-pane').className:'no pane'})()`));
await open(); await step('reload while maximized: it comes back maximized', await ev(`sessionStorage.getItem('bp_td_max')`));
await step('shrink (⤡)', await ev(`(function(){var b=[].filter.call(document.querySelectorAll('.td-max-btn'),function(x){return x.getClientRects().length})[0];if(!b)return 'no visible max button';b.click();return true})()`));
await ev(`(function(){var sp=document.querySelector('.td-split');})()`);
await clickText('.td-split-btn', '▲ Task'); await sleep(100);
await ev(`(function(){var s=document.querySelector('.td-split');if(s.getAttribute('data-mode')!=='split'){var b=document.querySelector('.td-split-btn.'+(s.getAttribute('data-mode')==='body'?'up':'dn'));b.click()}})()`);
// narrow: the tabs
await send('Emulation.setDeviceMetricsOverride', { width: 420, height: 800, deviceScaleFactor: 1, mobile: false });
await open(); await step('narrow window: opens one pane');
await step('narrow: Session tab', await click('.td-tab.ai'));
await step('narrow: Task tab', await click('.td-tab.todo'));
await send('Emulation.clearDeviceMetricsOverride'); await open();
await ev(`(function(){var s=document.querySelector('.td-split');if(s.getAttribute('data-mode')!=='split'){var b=document.querySelector('.td-split-btn.'+(s.getAttribute('data-mode')==='body'?'up':'dn'));b.click()}})()`);
// ---- 3. the start model picker
await step('start model: pick opus', await ev(`(function(){var p=document.querySelector('select.claw-model-pick');p.value='opus';p.dispatchEvent(new Event('change',{bubbles:true}));return localStorage.getItem('bp_startmodel:${PROJ}')})()`));
// ---- 4. start
await click('.claw-go'); await waitFor(q('#bp-term .term-frame'), 'the embedded terminal'); await waitFor(`(function(){var f=${q('#bp-term .term-frame')};return f&&f.contentWindow&&f.contentWindow.__log})()`, 'the fake ttyd page'); await sleep(1200);
await step('▶ start: the terminal is embedded on the picked model'); await shot('02-terminal');
await sleep(2200); await step('2 s later: the socket watcher reported the closed socket (claw/wslog)');
// ---- 5. the typer
await step('✏️ opens the typer with the terminal draft', [await clickText('#bp-term .term-key', '✏️'), await ev(`document.querySelector('#bp-term .term-typer textarea').value`)]);
await ev(`(function(){var t=document.querySelector('#bp-term .term-typer textarea');t.value='typed in the box\\nsecond';t.dispatchEvent(new Event('input',{bubbles:true}))})()`);
await ev(`document.querySelector('#bp-term .term-typer button[type=submit]').click()`); await sleep(400);
await step('typer Send: clears the draft, pastes, Enter');
// ---- 6. paste
await ev(`navigator.clipboard.writeText('from the clipboard')`).catch((e) => errs.push('walk: clipboard write failed ' + e.message));
await clickText('#bp-term .term-key', '📋'); await sleep(500);
await step('📋 with text on the clipboard');
await fr(`(function(){var c=document.createElement('canvas');c.width=40;c.height=20;c.getContext('2d').fillRect(0,0,40,20);return new Promise(function(res){c.toBlob(function(b){var dt=new DataTransfer();dt.items.add(new File([b],'shot.png',{type:'image/png'}));var e=new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true});ta.dispatchEvent(e);res(e.defaultPrevented)},'image/png')})})()`).then(async (r) => { await sleep(900); await step('paste an image into the terminal (paste event with a file)', r); });
await fr(`(function(){var dt=new DataTransfer();dt.setData('text/plain','plain text paste');var e=new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true});ta.dispatchEvent(e);return e.defaultPrevented})()`).then((r) => step('paste text into the terminal (passes through to xterm)', r));
// ---- 7. attach
await ev(`(function(){var i=document.querySelector('#bp-term .term-keys input[type=file]');var dt=new DataTransfer();dt.items.add(new File(['hello file'],'my note.txt',{type:'text/plain'}));i.files=dt.files;i.dispatchEvent(new Event('change'))})()`); await sleep(700);
await step('📎 in the key bar: a text file');
await ev(`(function(){var i=document.querySelector('.td-sessbar input[type=file]');if(!i)return 'no session bar input';var dt=new DataTransfer();dt.items.add(new File(['hello two'],'second.pdf',{type:'application/pdf'}));i.files=dt.files;i.dispatchEvent(new Event('change'));return true})()`).then(async (r) => { await sleep(700); await step('📎 in the bar between the halves: a file', r); });
await ev(`(function(){var i=document.querySelector('#bp-term .term-keys input[type=file]');var dt=new DataTransfer();dt.items.add(new File([],'empty.txt',{type:'text/plain'}));i.files=dt.files;i.dispatchEvent(new Event('change'))})()`); await sleep(400);
await step('📎 an empty file is refused');
// ---- 8. history, doctor
await clickText('#bp-term .term-key', '⧉'); await sleep(400);
await step('⧉ history modal', await ev(`(document.querySelector('.bp-copy-ta')||{}).value`));
await key('Escape', 'Escape', 0); await step('Esc closes it');
await clickText('#bp-term .term-key', '🩺'); await sleep(500);
await step('🩺 healthy', await ev(`[].map.call(document.querySelectorAll('.bp-ask-body > *'),function(n){return n.className+': '+n.textContent.slice(0,90)})`));
W.health = 'EXISTS=1\n'; await clickText('.bp-ask-btn', '⟳ Re-check'); await sleep(400);
await step('🩺 re-check: no client attached', await ev(`[].map.call(document.querySelectorAll('.bp-ask-body > *'),function(n){return n.className+': '+n.textContent.slice(0,90)})`));
W.health = 'EXISTS=0\n'; await clickText('.bp-ask-btn', '⟳ Re-check'); await sleep(400);
await step('🩺 re-check: no session', await ev(`[].map.call(document.querySelectorAll('.bp-ask-body > *'),function(n){return n.className+': '+n.textContent.slice(0,90)})`));
W.health = 'EXISTS=1\nC /dev/pts/1 80 24 100\nD /dev/pts/1 80 24 200\n';
await clickText('.bp-ask-btn', 'Close'); await step('doctor closed');
// ---- 9. keys pressed inside the terminal frame
await step('in the terminal: Ctrl+Up', await frameKey({ key: 'ArrowUp', code: 'ArrowUp', ctrlKey: true }));
await step('in the terminal: Ctrl+Up again', await frameKey({ key: 'ArrowUp', code: 'ArrowUp', ctrlKey: true }));
await step('in the terminal: Ctrl+Down', await frameKey({ key: 'ArrowDown', code: 'ArrowDown', ctrlKey: true }));
await step('in the terminal: Ctrl+Down again (session full height)', await frameKey({ key: 'ArrowDown', code: 'ArrowDown', ctrlKey: true }));
await step('in the terminal: Ctrl+Shift+Enter (to the task)', await frameKey({ key: 'Enter', code: 'Enter', ctrlKey: true, shiftKey: true }));
await step('in the terminal: Ctrl+K (switcher)', await frameKey({ key: 'k', code: 'KeyK', ctrlKey: true }));
await key('Escape', 'Escape', 0); await sleep(200); await ev(`(function(){var o=document.querySelector('.bp-modal-ov,.bp-switcher-ov');if(o)o.remove()})()`);
await step('in the terminal: Ctrl+L (kept from xterm, not prevented)', await frameKey({ key: 'l', code: 'KeyL', ctrlKey: true }));
await step('in the terminal: F5 (kept from xterm, not prevented)', await frameKey({ key: 'F5', code: 'F5' }));
await step('in the terminal: Ctrl+V (kept from xterm)', await frameKey({ key: 'v', code: 'KeyV', ctrlKey: true }));
await step('in the terminal: Ctrl+C (reaches xterm)', await frameKey({ key: 'c', code: 'KeyC', ctrlKey: true }));
await frameKey({ key: 'V', code: 'KeyV', ctrlKey: true, shiftKey: true }); await sleep(500);
await step('in the terminal: Ctrl+Shift+V (clipboard read, pasted)');
await frameKey({ key: 'S', code: 'KeyS', ctrlKey: true, shiftKey: true }); await sleep(3800);
await step('in the terminal: Ctrl+Shift+S (checkpoint, clear, pickup typed into the session)');
// ---- 10. model switch on the live session
await step('session model select as loaded', await ev(`(function(){var s=document.querySelector('#bp-term .term-keys select.bp-term-model')||document.querySelector('#bp-term .term-keys select');return s?{cls:s.className,v:s.value,cur:s.getAttribute('data-cur'),opts:[].map.call(s.options,function(o){return o.textContent})}:null})()`));
await ev(`(function(){var s=[].filter.call(document.querySelectorAll('#bp-term .term-keys select'),function(x){return x.getAttribute('data-cur')})[0];s.value='sonnet';s.dispatchEvent(new Event('change',{bubbles:true}))})()`); await sleep(300);
await step('pick sonnet: asks');
await click('.bp-modal-ov .bp-ask-ok'); await sleep(500);
await step('confirm: the session is restarted on sonnet (claw/heal)');
await ev(`(function(){var s=[].filter.call(document.querySelectorAll('#bp-term .term-keys select'),function(x){return x.getAttribute('data-cur')})[0];s.value='haiku';s.dispatchEvent(new Event('change',{bubbles:true}))})()`); await sleep(300);
await ev(`(function(){var b=[].filter.call(document.querySelectorAll('.bp-modal-ov button'),function(x){return /cancel/i.test(x.textContent)})[0];if(b)b.click()})()`); await sleep(300);
await step('pick haiku, cancel: the select goes back', await ev(`[].filter.call(document.querySelectorAll('#bp-term .term-keys select'),function(x){return x.getAttribute('data-cur')})[0].value`));
// ---- 11. maximize with a live terminal, reload
await step('⤢ in the terminal key bar', await click('#bp-term .term-keys .td-max-btn')); await shot('03-max');
await open(); await waitFor(q('#bp-term .term-frame'), 'the terminal after the reload'); await sleep(900);
await step('reload: maximized terminal is back (re-attach, no start arg)');
await step('⤡ shrink', await click('#bp-term .term-keys .td-max-btn'));
await ev(`(function(){var b=document.querySelector('.td-split-btn.dn');if(document.querySelector('.td-split').getAttribute('data-mode')==='session')b.click()})()`);
// ---- 12. Compact button
await click('#bp-sync-clear'); await sleep(3800);
await step('Compact (top bar) with a session');
// ---- 13. the session ends by itself (ttyd shows its reconnect prompt, the list no longer has it)
await fr(`(function(){var d=document.createElement('div');d.id='rc';d.textContent='Press \\u23ce to Reconnect';document.body.appendChild(d)})()`);
W.updating = true; await waitFor(q('.term-updating'), 'the updating card', 6000);
await step('reconnect prompt while the workspace is updating: the card', await ev(`[].map.call(document.querySelectorAll('.term-updating > *'),function(n){return n.className+':'+n.textContent+(n.querySelector('svg,canvas')?' [mascot]':'')})`)); await shot('04-updating');
W.updating = false; await waitFor('!' + q('.term-updating'), 'the card gone', 6000); await sleep(600);
await step('update over: the frame is reloaded and the card goes');
await fr(`(function(){var d=document.createElement('div');d.textContent='Press \\u23ce to Reconnect';document.body.appendChild(d)})()`);
{ const keep = W.live; W.live = []; await waitFor(q('.claw-go'), 'the start button after the session ended', 8000); await sleep(300);
	await step('reconnect prompt and the session is gone: back to ▶ start'); W.live = keep; }
// ---- 14. Stop (compact and stop), Stop immediately
await open(); await waitFor(q('#bp-term .term-frame'), 'the terminal again'); await sleep(900);
await step('reopened with the live session: embedded without a start');
await step('Stop menu with a session', [await click('button[title="Stop choices"]'), await ev(`[].map.call(document.querySelectorAll('.bp-cx-menu:not([hidden]) > *'),function(n){return n.textContent})`)]);
await key('Escape', 'Escape', 0);
await click('.bp-cx-stop'); await sleep(700);
await step('Stop: armed, /checkpoint stop typed, waiting');
W.live = []; await waitFor(q('.claw-go'), 'the start button after Stop', 9000); await sleep(300);
await step('the session is gone: stopped, back to ▶ start');
await click('.claw-go'); await waitFor(q('#bp-term .term-frame'), 'the terminal (2nd start)'); await sleep(900);
await step('▶ start again');
await click('button[title="Stop choices"]'); await clickText('.bp-cx-menu:not([hidden]) .bp-cx-item', 'Stop immediately'); await waitFor(q('.claw-go'), 'the start button after Stop immediately', 6000); await sleep(300);
await step('Stop immediately: killed, back to ▶ start');
// ---- 15. deep link with an ask, session running
W.live = [sess('claude-' + PROJ + '-s9')];
await send('Page.navigate', { url: 'about:blank' }); await sleep(200);
await open('#project=' + PROJ + '&ask=' + encodeURIComponent('please fix it')); await waitFor(q('#bp-term .term-frame'), 'the terminal for the deep link'); await sleep(3200);
await step('deep link #project=&ask=: the ask is typed into the session', await ev('location.hash'));
// ---- 16. a second harness session for the project: ⇄
W.live = [sess('claude-' + PROJ + '-s9'), sess('claude-' + PROJ + '-s9-oc', { harness: 'opencode', model: 'open:m1/qwen' })];
await open(); await waitFor(q('#bp-term .term-frame'), 'the terminal with a sibling'); await sleep(900);
await step('two harness sessions: the ⇄ button');
await ev(`(function(){var b=document.querySelector('#bp-term-acts button');if(b)b.click()})()`); await sleep(1200);
await step('⇄: the other session is shown, Compact hides for OpenCode');
W.live = [sess('claude-' + PROJ + '-s9')];
await ev(`localStorage.removeItem('bp_lastsess:sandbox:${PROJ}')`);
// ---- 17. touch device: the key bar's touch keys, swipe scroll, phone keyboard input
await send('Emulation.setDeviceMetricsOverride', { width: 900, height: 900, deviceScaleFactor: 2, mobile: true });
await send('Emulation.setTouchEmulationEnabled', { enabled: true });
await open(); await waitFor(q('#bp-term .term-frame'), 'the terminal on a touch device'); await sleep(1500);
await step('touch device: coarse pointer?', [await ev(`matchMedia('(pointer: coarse)').matches`), await fr('!!window.__bpTermInput')]);
await fr(`(function(){ta.focus();ta.value='hel';ta.dispatchEvent(new InputEvent('beforeinput',{bubbles:true}));ta.value='hello';ta.dispatchEvent(new InputEvent('input',{bubbles:true}))})()`);
await step('phone keyboard: an autocorrect replaces the word (BPTermInput)');
await ev(`(function(){var b=[].filter.call(document.querySelectorAll('#bp-term .term-key-touch'),function(x){return x.textContent==='esc'})[0];b.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,cancelable:true}))})()`);
await step('touch key esc');
await fr(`(function(){function T(y){return new Touch({identifier:1,target:document.body,clientX:50,clientY:y})}document.dispatchEvent(new TouchEvent('touchstart',{touches:[T(100)],bubbles:true}));document.dispatchEvent(new TouchEvent('touchmove',{touches:[T(140)],bubbles:true,cancelable:true}));document.dispatchEvent(new TouchEvent('touchend',{touches:[],bubbles:true}))})()`);
await step('swipe down 40px in the terminal: wheel events');
await send('Emulation.setTouchEmulationEnabled', { enabled: false }); await send('Emulation.clearDeviceMetricsOverride');
// ---- 18. a terminal that never attaches is dropped (12 s + 2 x 10 s)
W.health = 'EXISTS=1\n';
await open(); await waitFor(q('#bp-term .term-frame'), 'the terminal for the attach watch'); await step('attach watch: start');
await waitFor(q('#bp-claw-pick .claw-go'), 'the "never connected" card', 40000);
await step('never attached: the frame is dropped, try again offered');
W.health = 'EXISTS=1\nC /dev/pts/1 80 24 100\nD /dev/pts/1 80 24 200\n';
await click('#bp-claw-pick .claw-go'); await waitFor(q('#bp-term .term-frame'), 'the terminal after try again'); await sleep(600);
await step('↻ try again: embedded again');
out.push('=== END'); writeFileSync(OUT + '/transcript.txt', out.join('\n') + '\n');
console.log('walk done: ' + stepN + ' steps, ' + out.filter((l) => l.startsWith('  !! ')).length + ' error lines');
process.exit(0);
