// Calendar phase 1a e2e: headless Chromium over raw CDP (Node 24 global WebSocket) against a throwaway server.
// Run: bash dev/cal-e2e/run.sh   (env BASE, SID, E2E_DIR come from it)
// The phase "views" (viewsPhase below) opens every view, Settings category and kind of dialog once and fails on any error the page records.
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
const { BASE, SID, E2E_DIR } = process.env;
const SHOT_DIR = process.env.SHOT_DIR || E2E_DIR; // the screenshots of every group land in one folder
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const phaseMs = {}; let lastCheck = Date.now(); // seconds per phase (by the phase each check ran in), printed at the end
let knownSteps = 0; // steps of the views phase whose only errors are known findings (its KNOWN list): neither PASS nor FAIL
// checks that fail for a finding that is reported and not fixed here: such a line prints KNOWN (counted apart), and PASS again once it is fixed
const KNOWN_CHECKS = {
};
const res = []; const check = (n, ok, info) => { if (!ok && KNOWN_CHECKS[n]) { knownSteps++; console.log('KNOWN ' + n + '  <<< ' + JSON.stringify(info === undefined ? '' : info) + '  (' + KNOWN_CHECKS[n] + ')'); return; } res.push([n, !!ok]); { const now = Date.now(); phaseMs[phase] = (phaseMs[phase] || 0) + now - lastCheck; lastCheck = now; } console.log((ok ? 'PASS ' : 'FAIL ') + n + (ok ? '' : '  <<< ' + (info === undefined ? '' : JSON.stringify(info)))); };
let CDPPORT = 0; // Chromium picks a free port (several groups run at once) and writes it to <profile>/DevToolsActivePort
mkdirSync(E2E_DIR + '/prof', { recursive: true });
const chrome = spawn('chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0', '--user-data-dir=' + E2E_DIR + '/prof', '--window-size=1400,1060', 'about:blank'], { stdio: 'ignore', detached: true });
const modReq = new Map(); // requestId -> url of every request for the SPA's own code (/app/m/...): one that fails is an error of the run
let ws, id = 0; const pend = new Map(); const errors = []; const netLog = []; // netLog: 'METHOD url' of every request the page sends
function send(method, params) { return new Promise((res2, rej) => { const i = ++id; pend.set(i, [res2, rej]); ws.send(JSON.stringify({ id: i, method, params: params || {} })); }); }
async function connect() {
  for (let i = 0; i < 300; i++) { try { CDPPORT = CDPPORT || Number(readFileSync(E2E_DIR + '/prof/DevToolsActivePort', 'utf8').split('\n')[0]); const l = await (await fetch('http://127.0.0.1:' + CDPPORT + '/json/list')).json(); const p = l.find((x) => x.type === 'page'); if (p) { ws = new WebSocket(p.webSocketDebuggerUrl); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; }); return; } } catch (e) {} await sleep(50); }
  throw new Error('no chromium');
}
const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text) + ' <- ' + expr.slice(0, 120)); return r.result.value; };
const shot = async (name) => { const r = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync((name === 'dbg-open' ? E2E_DIR : SHOT_DIR) + '/' + name + '.png', Buffer.from(r.data, 'base64')); };
const waitFor = async (expr, what, ms = 6000) => { const t = Date.now(); while (Date.now() - t < ms) { try { if (await ev('!!(' + expr + ')')) { if (DEBUG && Date.now() - t > 300) console.log('   slow wait', Date.now() - t, '[' + phase + ']', where(), what); return true; } } catch (e) {} await sleep(25); } let seen = ''; try { seen = await ev(`String((document.querySelector('.bp-top')||{}).innerText||'').replace(/\\s+/g,' ').slice(0,120)+' | daynav '+document.querySelectorAll('.bp-daynav .bp-navbtn').length`); } catch (e) { seen = 'page did not answer: ' + (e && e.message); } check('wait: ' + what, false, seen); return false; }; // what the page showed when the wait gave up
// ---- settle(ms): what used to be a fixed sleep(ms). It returns as soon as the page has done everything it had scheduled for those ms:
// no timer due before the old sleep would have ended, no request in flight (the page's own fetch / XHR count and the CDP network events),
// no finite animation or transition still running, the document loaded, and that twice in a row with a painted frame between. ms is the
// most it waits (a request still in flight gets 2 s more), so the worst case is the old sleep. A real sleep() is left only where time itself
// is the thing under test (a held touch, the gap between pointer moves) or in a poll of something settle cannot see (a second tab).
const QJS = `(function(){if(window.__q)return;var T=new Map(),I=new Map(),st=window.setTimeout,ct=window.clearTimeout,si=window.setInterval,ci=window.clearInterval,F=0,of=window.fetch;
window.setTimeout=function(fn,d){var a=[].slice.call(arguments,2),id=st.call(window,function(){T.delete(id);return typeof fn==='function'?fn.apply(this,a):(0,eval)(String(fn))},d);T.set(id,Date.now()+(+d||0));if(window.__qdbg)T['d'+id]=(+d||0)+' '+String(fn).replace(/\\s+/g,' ').slice(0,70);return id};
window.clearTimeout=function(id){T.delete(id);I.delete(id);return ct.call(window,id)};window.clearInterval=function(id){T.delete(id);I.delete(id);return ci.call(window,id)};
window.setInterval=function(fn,d){var id=si.apply(window,arguments);if(typeof fn==='function')I.set(id,[fn,+d||0]);return id};
if(of)window.fetch=function(){F++;var dn=function(){F--},p;try{p=of.apply(this,arguments)}catch(e){F--;throw e}p.then(dn,dn);return p};
var xs=XMLHttpRequest.prototype.send;XMLHttpRequest.prototype.send=function(){F++;this.addEventListener('loadend',function(){F--},{once:true});try{return xs.apply(this,arguments)}catch(e){F--;throw e}};
window.__qdbg=${process.env.E2E_SETTLE_DEBUG ? 1 : 0};window.__q={tick:function(p){var n=0;I.forEach(function(v){if(v[1]===p){n++;v[0]()}});return n},busy:function(dl){if(document.readyState!=='complete')return 'loading';if(F>0)return 'fetch';var b='';T.forEach(function(due,id){if(due<=dl)b='timer'+(window.__qdbg?':'+T['d'+id]:'')});if(b)return b;
var n=Date.now(),an=document.getAnimations?document.getAnimations().filter(function(a){if(a.playState!=='running'||!a.effect)return false;var e=a.effect.getComputedTiming().endTime;return isFinite(e)&&n+(e-(a.currentTime||0))<=dl}):[];return an.length?'anim':''},
frame:function(){return new Promise(function(r){var d=0,g=function(){if(!d){d=1;r()}};requestAnimationFrame(g);st.call(window,g,60)})}}})()`;
const DEBUG = !!process.env.E2E_SETTLE_DEBUG; // names every wait over 0.3 s: its line, and the timers / requests that held it
const where = () => String(new Error().stack).split('\n').slice(3).map((l) => (/cal-e2e\.mjs:(\d+)/.exec(l) || [])[1]).filter(Boolean).slice(0, 3).join('<');
const inflight = new Map(); let pageLoading = false; // requestId -> when it was sent; the main frame between "started loading" and "stopped loading"
const netBusy = () => { const now = Date.now(); for (const [k, t] of inflight) { if (now - t > 15000) inflight.delete(k); } return inflight.size > 0; };
const settleStat = { n: 0, ms: 0, cap: 0, why: {}, by: {} };
const settle = async (ms) => {
  const t0 = Date.now(), dl = t0 + ms; let quiet = 0, why = ''; const seen = {};
  for (;;) {
    try { why = await ev(`window.__q?window.__q.frame().then(function(){return window.__q.busy(${dl})}):'noq'`); } catch (e) { why = 'nav'; }
    if (!why && pageLoading) why = 'loading';
    if (!why && netBusy()) why = 'net';
    if (!why) { if (++quiet >= 2) break; continue; }
    quiet = 0;
    const now = Date.now(); settleStat.by[why] = (settleStat.by[why] || 0) + 1; seen[why] = (seen[why] || 0) + 1;
    if (now >= dl + (why === 'timer' || why === 'anim' || why === 'noq' ? 0 : 2000)) { settleStat.cap++; settleStat.why[why] = (settleStat.why[why] || 0) + 1; break; }
    await sleep(why === 'noq' ? Math.min(50, Math.max(1, dl - now)) : 10);
  }
  settleStat.n++; settleStat.ms += Date.now() - t0;
  if (DEBUG && Date.now() - t0 > 300) console.log('   slow settle', Date.now() - t0, 'of', ms, '[' + phase + ']', where(), JSON.stringify(seen));
};
// The page learns of a change made elsewhere from its 20 s polls (the Recent list and with it the member's revision, the links). A check of
// "it arrives by itself" does not wait for the clock: pollTick() runs those interval callbacks once, as the next tick would.
const pollTick = () => ev(`window.__q.tick(20000)`);
const key = (k, code, text) => send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code: code || k, text: text || undefined }).then(() => send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: code || k }));
const typeText = async (s) => { for (const ch of s) { await send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch }); await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch }); } };
// page helpers
const api0 = (m, p, b) => ev(`(async()=>{var r=await fetch('/api/bp/v1/'+${JSON.stringify(p)},{method:${JSON.stringify(m)},credentials:'same-origin',headers:{'X-WP-Nonce':window.BP_BOOT.nonce,'Content-Type':'application/json'},body:${b === undefined ? 'undefined' : JSON.stringify(JSON.stringify(b))}});var t=await r.text();try{return JSON.parse(t)}catch(e){return {raw:t,status:r.status}}})()`);
const api = async (m, p, b) => { if (p === 'view') { await ev(`(function(){var v=JSON.stringify({type:${JSON.stringify(b.type)},id:${JSON.stringify(b.id)},u:BP_BOOT.uid});sessionStorage.setItem('bp_view',v);localStorage.setItem('bp_view',v)})()`); } return api0(m, p, b); };
const ymd = (d) => d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
const plus = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d; };
const label = (d) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()] + ' ' + d.getDate() + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()];
const cal = (a, b) => api('GET', 'calendar?from=' + a + '&to=' + b);
const q = (sel) => `document.querySelector(${JSON.stringify(sel)})`;
const click = (sel) => ev(`(function(){var e=${q(sel)};if(!e)return false;e.click();return true})()`);
// every toast the page shows from now on (a toast lives 2 s): collected by an observer on the CURRENT page (a navigation drops it: call it again)
const collectToasts = () => ev(`(function(){window.__toasts2=[];new MutationObserver(function(ms){ms.forEach(function(m){[].forEach.call(m.addedNodes,function(n){if(n.classList&&n.classList.contains('toast'))window.__toasts2.push(n.textContent)})})}).observe(document.body,{childList:true});return 1})()`);
const seenToasts = () => ev(`(window.__toasts2||[]).join(' | ')`);
const clickText = (sel, txt) => ev(`(function(){var l=[].slice.call(document.querySelectorAll(${JSON.stringify(sel)}));var e=l.filter(function(x){return x.textContent.trim()===${JSON.stringify(txt)}&&x.offsetParent})[0];if(!e)return false;e.click();return true})()`);
const setVal = (sel, v, evt) => ev(`(function(){var e=${q(sel)};e.value=${JSON.stringify(v)};e.dispatchEvent(new Event(${JSON.stringify(evt || 'change')},{bubbles:true}));return e.value})()`);
const txt = (sel) => ev(`(function(){var e=${q(sel)};return e?e.textContent:null})()`);
const vis = (sel) => ev(`(function(){var e=${q(sel)};return !!(e&&e.offsetParent&&!e.hidden)})()`);
const visf = (sel) => ev(`(function(){var e=${q(sel)};if(!e)return false;var r=e.getBoundingClientRect();return r.width>0&&r.height>0})()`);
const btnState = () => ev(`(function(){var o={};[].slice.call(document.querySelectorAll('.bp-when-btn')).forEach(function(b){o[b.textContent]={vis:!!b.offsetParent,pressed:b.getAttribute('aria-pressed'),on:b.classList.contains('on')}});var c=document.querySelector('.bp-carry-toggle');if(c)o['Carry forward']={vis:!!c.offsetParent&&!c.hidden,pressed:c.getAttribute('aria-pressed'),on:c.classList.contains('on')};return o})()`); // the carry switch is in the top line of the task view
const openTodo = async (tid) => { await api('POST', 'view', { type: 'todo', id: tid }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-when-btn'), 'todo view ' + tid, 10000); await settle(600); await shot('dbg-open'); console.log('   view', await ev('JSON.stringify(window.BP_BOOT.last_view)'), (await ev('document.body.innerText')).slice(0,300).replace(/\n/g,' / ')); };
const TODAY = ymd(new Date());
const { execFileSync: runNode } = await import('node:child_process');
const seedChat = (todo, asked) => Number(runNode('node', [(process.env.SRC_DIR || E2E_DIR) + '/chat.mjs'], { env: { ...process.env, ROOT: process.cwd(), MAM_SECRETS: '/dev/null', MAM_DB: E2E_DIR + '/data/t.sqlite', TODO: String(todo), ASKED: asked || '' }, encoding: 'utf8' }).trim().split('\n').pop()); // a chat post made behind the server's back (as a first turn makes it)
// the project "Work App" (folder work/app), its jobs and a failed run: seeded once per run, by phase l or by the first later phase that needs it
let seeded = null;
const seedProject = () => seeded || (seeded = JSON.parse(runNode('node', [(process.env.SRC_DIR || E2E_DIR) + '/seed.mjs'], { env: { ...process.env, ROOT: process.cwd(), MAM_SECRETS: '/dev/null', MAM_DB: E2E_DIR + '/data/t.sqlite' }, encoding: 'utf8' }).trim().split('\n').pop()));
let phase = 'start';
// ---- which phases run: E2E_PHASES (run.sh puts its arguments there; empty = all). Two CHAINS: in each, the phases share tasks, variables and the
// state of the page, so asking for one phase runs its chain from the chain's first phase up to it. The others stand alone.
// Order is always the order of a full run.
const CHAIN_A = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o', 'p', 'q', 's', 'r'];
const CHAIN_B = ['steps', 'carry', 'sidebar', 'taskview', 'reorder', 'onetask', 't'];
const ALONE = ['settings', 'stepsx', 'undo', 'tree', 'links', 'names', 'parents', 'rename', 'views', 'ctrlenter', 'files', 'voice', 'claude', 'connect', 'manage', 'psettings', 'deeplink'];
// ---- a module's own checks: E2E_EXT (run.sh sets it) = the suite files of the modules that are loaded in this run, colon-separated. Such a
// file is <module>/e2e.mjs with `export default { deeplink: { params(t) }, claude: { noise(k), fresh, status(j, cl), serve(p, r, cl, k), ready(t), noLink(t) } }`
// (every part optional). The phases call them at the places marked EXT and hand over their own tools (t); the checks of a module's page
// part live with the module, and a run without that module has none of them.
const EXT = [];
for (const f of String(process.env.E2E_EXT || '').split(':').filter(Boolean)) EXT.push((await import(new URL('file://' + f).href)).default || {});
const asked = String(process.env.E2E_PHASES || process.env.E2E_ONLY || '').split(/[\s,]+/).filter(Boolean);
for (const a of asked) if (!CHAIN_A.includes(a) && !CHAIN_B.includes(a) && !ALONE.includes(a)) { console.log('unknown phase: ' + a + '  (phases: ' + CHAIN_A.concat(CHAIN_B, ALONE).join(' ') + ')'); process.exit(2); }
const want = (x) => !asked.length || asked.includes(x);
const stopA = Math.max(...CHAIN_A.map((x, i) => (want(x) ? i : -1)));
const stopB = Math.max(...CHAIN_B.map((x, i) => (want(x) ? i : -1)));
const enter = (x) => { if (CHAIN_A.includes(x) ? CHAIN_A.indexOf(x) > stopA : CHAIN_B.indexOf(x) > stopB) return false; phase = x; return true; };
let mainFrame = null; let settingsRan = false;
const USAGE_ON = `(function(){var v;Object.defineProperty(window,'BP_BOOT',{configurable:true,get:function(){return v},set:function(x){if(x)x.claudeUsage=true;v=x}})})()`; // a page script: this site switched the Claude usage meter on (MAM_CLAUDE_USAGE; off on the throwaway server, as on a fresh install)
const HAS_WORKSPACE = `(function(){var v;Object.defineProperty(window,'BP_BOOT',{configurable:true,get:function(){return v},set:function(x){if(x)x.features=Object.assign({},x.features,{bridge:true});v=x}})})()`; // a page script: this account has a workspace
let fetchHook = null; // the settings phase serves projects/archives itself (CDP Fetch): the throwaway server has no workspace
// ---- stepsx: the steps list of a task by touch, by mouse at the edges, by keyboard where it must do nothing, a step's bottom row, and a long list.
// Every order or parent is checked on the server after a reload of the page; "nothing happened" also counts the move requests the page sent.
const stepsx = async () => {
  phase = 'stepsx';
  const P = await api('POST', 'todo', { title: 'TX parent', status: 'publish' });
  const ids = {};
  const mk = async (pid, title, f) => { const s = (await api('POST', 'todo/' + pid + '/steps', { title, ...(f || {}) })).step; ids[title.split(' ')[0]] = s.id; return s; };
  for (let i = 1; i <= 40; i++) await mk(P.id, 'T' + String(i).padStart(2, '0') + ' row');
  const tree = async (pid) => { const f = (s) => s.title.split(' ')[0] + (s.children && s.children.length ? '[' + s.children.map(f).join(',') + ']' : ''); return (await api('GET', 'todo/' + pid + '/steps')).steps.map(f).join(','); };
  const domOrder = () => ev(`[].slice.call(document.querySelectorAll('.bp-steps-sec .psteps .pstep')).filter(function(n){return n.offsetParent}).map(function(n){return n.querySelector('.pstep-title').textContent.split(' ')[0]}).join(',')`);
  const moves = () => netLog.filter((u) => /\/steps\/\d+\/move(\?|$)/.test(u)).length;
  const reopen = async (tid) => { await openTodo(tid || P.id); await waitFor(q('.bp-steps-sec .pstep'), 'stepsx rows', 8000); await ev(`document.querySelector('.bp-steps-sec').scrollIntoView({block:'start'})`); await settle(300); };
  const rowXY = (name, part) => ev(`(function(){var n=[].slice.call(document.querySelectorAll('.bp-steps-sec .pstep')).filter(function(x){return x.querySelector('.pstep-title').textContent.split(' ')[0]===${JSON.stringify(name)}})[0];if(!n)return null;var e=${JSON.stringify(part)}==='row'?n.querySelector('.pstep-line'):${JSON.stringify(part)}==='title'?n.querySelector('.pstep-title'):n.querySelector('.pstep-meta');e.scrollIntoView({block:'nearest'});var r=e.getBoundingClientRect();return {l:r.left,t:r.top,w:r.width,h:r.height}})()`); // scrolled into view first (the list and the task pane both scroll)
  const rowJS = (name) => `[].slice.call(document.querySelectorAll('.bp-steps-sec .pstep')).filter(function(x){return x.querySelector('.pstep-title').textContent.split(' ')[0]===${JSON.stringify(name)}})[0]`;
  const mouse = (type, x, y) => send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'mouse' });
  const tch = (type, x, y) => send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' || type === 'touchCancel' ? [] : [{ x: Math.round(x), y: Math.round(y), id: 1, radiusX: 2, radiusY: 2, force: 1 }] });
  const altKey = async (k) => { const vk = { ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39 }[k]; await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code: k, modifiers: 1, windowsVirtualKeyCode: vk }); await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: k, modifiers: 1, windowsVirtualKeyCode: vk }); await settle(250); };
  const allAlt = async () => { for (const k of ['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft']) await altKey(k); };
  const selectRow = async (name) => { const m = await rowXY(name, 'meta'); await mouse('mousePressed', m.l + m.w / 2, m.t + m.h / 2); await mouse('mouseReleased', m.l + m.w / 2, m.t + m.h / 2); await settle(120); };
  const noDrag = `!document.querySelector('.psteps-ghost')&&!document.querySelector('.psteps-dropline')&&!document.querySelector('.pstep.dragging')&&!document.querySelector('.pstep-line.drop-into')&&!document.body.classList.contains('psteps-dragging')`;
  const topTitle = () => ev(`(document.getElementById('bp-top-title')||{}).textContent||''`);
  const T0 = await tree(P.id);

  // 1. touch: a phone, a long press drags a step
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 760, deviceScaleFactor: 2, mobile: true });
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await reopen();
  {
    const a = await rowXY('T05', 'title'), b = await rowXY('T02', 'row'), t = await rowXY('T02', 'title');
    const x0 = a.l + 20, y0 = a.t + a.h / 2, x1 = t.l + 20, y1 = b.t + 3, m0 = moves();
    const t0 = Date.now();
    await tch('touchStart', x0, y0); await sleep(200); // a real sleep: the finger is held for less than the long press
    const early = await ev(`!!document.querySelector('.psteps-ghost')`); // still holding: not a drag yet
    const began = await waitFor(q('.psteps-ghost'), 'a long press starts a drag', 2000), held = Date.now() - t0;
    for (let i = 1; i <= 10; i++) { await tch('touchMove', x0 + (x1 - x0) * i / 10, y0 + (y1 - y0) * i / 10); await sleep(25); }
    const mid = await ev(`(function(){var l=document.querySelector('.psteps-dropline');return !!document.querySelector('.psteps-ghost')&&!!l&&!l.hidden&&!!document.querySelector('.pstep.dragging')})()`);
    await shot('stepsx-1-touch-drag');
    await tch('touchEnd', x1, y1);
    await waitFor(`!document.querySelector('.psteps-ghost')`, 'the touch drag ends');
    await settle(500);
    check('stepsx: touch: holding a row starts the drag only after the hold (ghost + drop line + dragging row while the finger moves)', !early && began && held >= 380 && mid, { early, began, held, mid });
    check('stepsx: touch: the dropped step lands before the row it was dropped on, at once, and the step is not opened', (await domOrder()).indexOf('T01,T05,T02,T03,T04,T06') === 0 && /TX parent/.test(await topTitle()) && moves() === m0 + 1, { dom: (await domOrder()).slice(0, 40), top: await topTitle(), m: moves() - m0 });
    await reopen();
    check('stepsx: touch: the order survives a reload (server and screen)', (await tree(P.id)).indexOf('T01,T05,T02,T03,T04,T06') === 0 && (await domOrder()).indexOf('T01,T05,T02,T03,T04,T06') === 0, await tree(P.id));
  }
  {
    // a short tap on the title opens the step, as before
    const t = await rowXY('T10', 'title'), m0 = moves();
    await tch('touchStart', t.l + 20, t.t + t.h / 2); await sleep(60); await tch('touchEnd', t.l + 20, t.t + t.h / 2);
    const opened = await waitFor(`/T10 row/.test(document.getElementById('bp-top-title').textContent)`, 'a tap opens the step', 6000);
    check('stepsx: touch: a short tap on the title still opens the step, nothing moves', opened && moves() === m0, await topTitle());
    await reopen();
    // a short tap on the row (not the title) selects it
    const m = await rowXY('T12', 'meta');
    await tch('touchStart', m.l + m.w / 2, m.t + m.h / 2); await sleep(60); await tch('touchEnd', m.l + m.w / 2, m.t + m.h / 2); await settle(200);
    check('stepsx: touch: a short tap on the row selects it and opens nothing', await ev(`(function(){var s=document.querySelector('.pstep.is-sel .pstep-title');return !!s&&s.textContent==='T12 row'})()`) && /TX parent/.test(await topTitle()) && moves() === m0, await topTitle());
  }
  {
    // a quick vertical swipe that starts on a row scrolls the list and moves nothing
    const scroller = `(function(){var n=document.querySelector('.bp-steps-sec .psteps');while(n&&n!==document.body){var cs=getComputedStyle(n);if(/(auto|scroll)/.test(cs.overflowY)&&n.scrollHeight>n.clientHeight+2)return n;n=n.parentElement}return document.scrollingElement})()`;
    await ev(`${scroller}.scrollTop=0`); await settle(200);
    const canScroll = await ev(`(function(){var s=${scroller};return s.scrollHeight-s.clientHeight})()`);
    const t = await rowXY('T08', 'title'), before = await domOrder(), m0 = moves(), s0 = await ev(`${scroller}.scrollTop`);
    const x = t.l + 30, y = Math.min(t.t + t.h / 2, 700);
    await tch('touchStart', x, y);
    for (let i = 1; i <= 8; i++) { await tch('touchMove', x, y - 40 * i); await sleep(8); }
    await tch('touchEnd', x, y - 320);
    const scrolled = await waitFor(`${scroller}.scrollTop>${s0 + 50}`, 'the swipe scrolls the list', 3000);
    await settle(400);
    check('stepsx: touch: the list is long enough to scroll on a phone', canScroll > 200, canScroll);
    check('stepsx: touch: a quick swipe that starts on a row scrolls the list and moves nothing (no ghost, no request, same order)', scrolled && (await ev(noDrag)) && moves() === m0 && (await domOrder()) === before && /TX parent/.test(await topTitle()), { scrolled, top: await ev(`${scroller}.scrollTop`), m: moves() - m0 });
    check('stepsx: touch: the swipe does not select the row it started on (the selection stays on the tapped row)', await ev(`(function(){var s=document.querySelectorAll('.bp-steps-sec .pstep.is-sel');return s.length===1&&s[0].querySelector('.pstep-title').textContent==='T12 row'})()`), await ev(`[].map.call(document.querySelectorAll('.bp-steps-sec .pstep.is-sel .pstep-title'),function(t){return t.textContent})`));
    await shot('stepsx-2-touch-swiped');
    await ev(`${scroller}.scrollTop=0`); await settle(200);
  }
  {
    // a touch cancelled mid-drag (the system takes the touch) leaves nothing behind and changes nothing
    const a = await rowXY('T03', 'title'), b = await rowXY('T09', 'row'), m0 = moves(), before = await tree(P.id);
    await tch('touchStart', a.l + 20, a.t + a.h / 2);
    const began = await waitFor(q('.psteps-ghost'), 'a long press starts a drag (cancel)', 2000);
    for (let i = 1; i <= 6; i++) { await tch('touchMove', a.l + 20, a.t + a.h / 2 + (b.t + b.h - 3 - a.t - a.h / 2) * i / 6); await sleep(25); }
    const mid = await ev(`!!document.querySelector('.psteps-dropline')`);
    await tch('touchCancel');
    await settle(500);
    check('stepsx: touch: a cancelled drag leaves no ghost, no drop line, no dragging row and sends no move', began && mid && (await ev(noDrag)) && moves() === m0, { began, mid, m: moves() - m0 });
    await reopen();
    check('stepsx: touch: after the cancel the order is unchanged after a reload', (await tree(P.id)) === before, await tree(P.id));
  }
  await send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await send('Emulation.clearDeviceMetricsOverride');

  // 2. the mouse at the edges
  await reopen();
  const drag = async (from, toName, where) => {
    await rowXY(toName, 'row'); const a = await rowXY(from, 'title'), b = await rowXY(toName, 'row'), t = await rowXY(toName, 'title');
    const x0 = a.l + 30, y0 = a.t + a.h / 2, x1 = where === 'into' ? t.l + t.w * 0.8 : where === 'self' ? a.l + 70 : t.l + 40, y1 = where === 'before' ? b.t + 3 : where === 'after' ? b.t + b.h - 3 : b.t + b.h / 2;
    await mouse('mouseMoved', x0, y0); await mouse('mousePressed', x0, y0);
    for (let i = 1; i <= 8; i++) { await mouse('mouseMoved', x0 + (x1 - x0) * i / 8, y0 + (y1 - y0) * i / 8); await sleep(20); }
    return { x1, y1 };
  };
  {
    let d = await drag('T07', 'T06', 'into');
    const marked = await ev(`!!document.querySelector('.pstep-line.drop-into')&&${rowJS('T06')}.querySelector('.pstep-line').classList.contains('drop-into')`);
    await mouse('mouseReleased', d.x1, d.y1); await settle(500);
    await reopen();
    const st = (await api('GET', 'todo/' + P.id + '/steps/' + ids.T07)).step;
    check('stepsx: mouse: a drop on the right half of a row\'s title makes a sub-step of it (parent on the server after a reload)', marked && st && st.parent === ids.T06 && (await tree(P.id)).indexOf('T04,T06[T07],T08') > 0, { marked, st, T06: ids.T06, tree: await tree(P.id) });
    // dropping a step where it already is: no request at all
    const m0 = moves(), before = await tree(P.id), seen = [];
    for (const [to, where] of [['T09', 'self'], ['T10', 'before'], ['T08', 'after']]) {
      d = await drag('T09', to, where);
      seen.push(await ev(`!!document.querySelector('.psteps-ghost')`));
      await mouse('mouseReleased', d.x1, d.y1); await settle(400);
    }
    check('stepsx: mouse: dropping a step on itself, before its next or after its previous sibling sends no request', seen.every(Boolean) && moves() === m0 && (await ev(noDrag)), { seen, m: moves() - m0 });
    await reopen();
    check('stepsx: mouse: ... and the order is unchanged after a reload', (await tree(P.id)) === before, await tree(P.id));
    // Escape during a drag cancels it
    d = await drag('T12', 'T01', 'before');
    const mid = await ev(`!!document.querySelector('.psteps-ghost')&&!!document.querySelector('.psteps-dropline')`);
    await key('Escape', 'Escape');
    const gone = await ev(noDrag);
    await mouse('mouseReleased', d.x1, d.y1); await settle(400);
    check('stepsx: mouse: Escape during a drag removes the ghost and the line, the release then moves nothing and opens nothing', mid && gone && moves() === m0 && /TX parent/.test(await topTitle()), { mid, gone, m: moves() - m0, top: await topTitle() });
    await reopen();
    check('stepsx: mouse: ... order unchanged after a reload', (await tree(P.id)) === before, await tree(P.id));
  }

  // 3. the keyboard
  {
    await api('POST', 'todo/' + P.id + '/steps/' + ids.T14 + '/move', { parent: ids.T13, before: null });
    await api('POST', 'todo/' + P.id + '/steps/' + ids.T15 + '/move', { parent: ids.T14, before: null });
    await reopen();
    await ev(`${rowJS('T13')}.querySelector('.pstep-fold').click()`); await settle(150);
    await ev(`${rowJS('T14')}.querySelector('.pstep-fold').click()`); await settle(150);
    await selectRow('T15'); await altKey('ArrowLeft'); await settle(300);
    await reopen();
    check('stepsx: keys: Alt+Left on a sub-sub-step moves it out one level, right after its former parent (after a reload)', (await tree(P.id)).indexOf('T12,T13[T14,T15],T16') > 0, await tree(P.id));
    await ev(`${rowJS('T13')}.querySelector('.pstep-fold').click()`); await settle(150);
    await selectRow('T15'); await altKey('ArrowLeft'); await settle(300);
    await reopen();
    check('stepsx: keys: Alt+Left again puts it at the top level, right after its former parent', (await tree(P.id)).indexOf('T12,T13[T14],T15,T16') > 0, await tree(P.id));
    // the add box has the focus: no Alt+arrow moves anything (a row is selected, so the keys would act on it)
    let before = await tree(P.id), m0 = moves();
    await selectRow('T16'); await ev(`${q('.bp-steps-sec .psteps-add')}.focus()`); await allAlt();
    await reopen();
    check('stepsx: keys: with "Add a step…" focused Alt+Up/Down/Left/Right move nothing (no request, same order after a reload)', moves() === m0 && (await tree(P.id)) === before, { m: moves() - m0, tree: await tree(P.id) });
    // only ⏰ session: nothing moves
    runNode('node', [(process.env.SRC_DIR || E2E_DIR) + '/seed-steps.mjs'], { env: { ...process.env, ROOT: process.cwd(), MAM_SECRETS: '/dev/null', MAM_DB: E2E_DIR + '/data/t.sqlite', MARKS: JSON.stringify([[ids.T20, '2026-12-01'], [ids.T21, '2026-12-02'], [ids.T22, '2026-12-03']]) }, encoding: 'utf8' });
    await reopen();
    before = await tree(P.id); m0 = moves();
    await clickText('.psteps-ctl .psteps-link', 'only ⏰ session'); await settle(250);
    const only = await domOrder();
    await selectRow('T21'); await allAlt();
    check('stepsx: keys: with "only ⏰ session" on Alt+arrows move nothing on the screen', only === 'T20,T21,T22' && (await domOrder()) === only && moves() === m0, { only, now: await domOrder(), m: moves() - m0 });
    await reopen();
    check('stepsx: keys: ... nor on the server (after a reload)', (await tree(P.id)) === before, await tree(P.id));
    // a non-manual order: nothing moves
    await ev(`document.querySelectorAll('.bp-steps-sec .psteps-ctl .psteps-link')[1].click()`); await settle(150);
    await clickText('.psteps-menu .ptmenu-item', 'Newest first'); await settle(250);
    const newest = await domOrder();
    await selectRow('T05'); await allAlt();
    check('stepsx: keys: in "newest first" Alt+arrows move nothing on the screen', (await domOrder()) === newest && moves() === m0, { m: moves() - m0 });
    await reopen();
    check('stepsx: keys: ... nor on the server (after a reload)', (await tree(P.id)) === before, await tree(P.id));
  }

  // 4. the bottom row of a step
  {
    await openTodo(ids.T01); await waitFor(q('.bp-nofiles'), 'the bottom row of a step', 8000); await settle(400);
    const row = async () => ev(`(function(){var t=function(s){var e=document.querySelector(s);return e?e.textContent:null};var b=[].map.call(document.querySelectorAll('.bp-nofiles button'),function(x){return x.textContent});var all=[].filter.call(document.querySelectorAll('button'),function(x){return x.offsetParent&&/Open a terminal|Attach a file/.test(x.textContent)}).length;var r=document.querySelector('.bp-nofiles').getBoundingClientRect();var bs=[].map.call(document.querySelectorAll('.bp-nofiles button'),function(x){return x.getBoundingClientRect()});return {text:t('.bp-nofiles-t'),btns:b,all:all,att:!!document.querySelector('.bp-nofiles-att'),fits:bs.length>0&&bs.every(function(ur){return ur.right<=window.innerWidth+1&&ur.left>=0})&&r.right<=window.innerWidth+1,sw:document.documentElement.scrollWidth,iw:window.innerWidth}})()`);
    let r = await row();
    await shot('stepsx-4-step-bottom-desktop');
    // rule C (provisional, 2026-12-21): any task may have a folder; with no folder above it, a step offers its own, as a task at the top does
    check('stepsx: step: with no folder above it, the bottom row of a step offers its own folder: "▶ Open a terminal" and "📎 Attach a file" (rule C)', r.text === 'This task has no files yet.' && JSON.stringify(r.btns) === JSON.stringify(['▶ Open a terminal', '📎 Attach a file']) && r.att, r);
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 760, deviceScaleFactor: 2, mobile: true });
    await openTodo(ids.T01); await waitFor(q('.bp-nofiles'), 'the bottom row of a step on a phone', 8000); await settle(400);
    await ev(`document.querySelector('.bp-nofiles').scrollIntoView({block:'end'})`); await settle(200);
    r = await row();
    await shot('stepsx-5-step-bottom-phone');
    check('stepsx: step: on a phone the row fits (no sideways scroll) and is the same', r.fits && r.sw <= r.iw && JSON.stringify(r.btns) === JSON.stringify(['▶ Open a terminal', '📎 Attach a file']), r);
    await click('.bp-todo-parent');
    const back = await waitFor(`/TX parent/.test(document.getElementById('bp-top-title').textContent)&&!!document.querySelector('.bp-steps-sec .pstep')`, 'the button shows the parent task', 8000);
    check('stepsx: step: the parent line at the top shows the parent task with its steps', back && (await ev(`!document.querySelector('.bp-todo-parent')`)), await topTitle());
    await send('Emulation.clearDeviceMetricsOverride');
  }

  // 5. a long list: 60 steps on three levels, some with notes, some finished
  {
    const B = await api('POST', 'todo', { title: 'BIG parent', status: 'publish' });
    for (let i = 1; i <= 20; i++) {
      const n = String(i).padStart(2, '0');
      const b = await mk(B.id, 'B' + n + ' top', i % 4 === 0 ? { notes: 'notes of B' + n } : undefined);
      const c = await mk(B.id, 'C' + n + ' mid', { under: b.id, ...(i % 5 === 0 ? { notes: 'notes of C' + n } : {}) });
      await mk(B.id, 'G' + n + ' leaf', { under: c.id });
    }
    for (let i = 1; i <= 7; i++) await api('POST', 'todo/' + B.id + '/steps/' + ids['G0' + i], { state: 'done' });
    const T1 = await tree(B.id);
    check('stepsx: big: 60 steps on three levels, 7 finished, seeded through the routes', /^B01\[C01\],/.test(T1) && T1.indexOf('B08[C08[G08]]') > 0 && (await api('GET', 'todo/' + B.id + '/steps?all=1')).steps.length === 20, T1.slice(0, 80));
    const mark = (await send('Page.addScriptToEvaluateOnNewDocument', { source: `(function(){var mo=new MutationObserver(function(){if(window.__stepsT==null&&document.querySelectorAll('.bp-steps-sec .pstep').length>=20){window.__stepsT=performance.now();mo.disconnect()}});document.addEventListener('DOMContentLoaded',function(){mo.observe(document.body,{childList:true,subtree:true})})})()` })).identifier;
    await reopen(B.id);
    await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: mark });
    const first = await ev(`(function(){var e=performance.getEntriesByType('resource').filter(function(x){return /\\/todo\\/${B.id}\\/steps$/.test(x.name)&&x.responseEnd<=window.__stepsT});var l=e[e.length-1];return {rows:window.__stepsT,resp:l?l.responseEnd:null,render:l?window.__stepsT-l.responseEnd:null,fromNav:window.__stepsT}})()`);
    check('stepsx: big: the 20 open top-level steps show, each child folded', (await domOrder()) === Array.from({ length: 20 }, (_, i) => 'B' + String(i + 1).padStart(2, '0')).join(','), await domOrder());
    check('stepsx: big: the heading says "show 7 finished"', (await txt('.bp-steps-fin')) === 'show 7 finished' && (await vis('.bp-steps-fin')), await txt('.bp-steps-fin'));
    await ev(`${rowJS('B02')}.querySelector('.pstep-fold').click()`); await settle(150);
    await ev(`${rowJS('B10')}.querySelector('.pstep-fold').click()`); await settle(150);
    await ev(`${rowJS('C10')}.querySelector('.pstep-fold').click()`);
    await waitFor(`${rowJS('C10')}.querySelector('.pstep-notes')&&/notes of C10/.test(${rowJS('C10')}.querySelector('.pstep-notes').textContent)&&!!${rowJS('G10')}`, 'three levels and notes open');
    await shot('stepsx-6-big-list');
    // a single change does not rebuild the list: every row stays the same element
    await ev(`(function(){window.__keep=${rowJS('B15')};[].forEach.call(document.querySelectorAll('.bp-steps-sec .pstep'),function(n){n._k=1})})()`);
    const nBefore = await ev(`document.querySelectorAll('.bp-steps-sec .pstep').length`);
    await ev(`${rowJS('C02')}.querySelector('.pstep-box').click()`);
    await waitFor(`!${rowJS('C02')}`, 'the ticked step leaves the open list');
    await waitFor(`/show 8 finished/.test(document.querySelector('.bp-steps-fin').textContent)`, 'the finished count follows');
    const kept = await ev(`(function(){var all=document.querySelectorAll('.bp-steps-sec .pstep');return {same:document.contains(window.__keep)&&window.__keep===${rowJS('B15')},all:all.length,old:[].filter.call(all,function(n){return n._k===1}).length}})()`);
    check('stepsx: big: ticking one step keeps every other row as the same element (no rebuild), the untouched row is still in the page', kept.same && kept.all === nBefore - 1 && kept.old === kept.all, { kept, nBefore });
    check('stepsx: big: ... and the heading now says "show 8 finished"', (await txt('.bp-steps-fin')) === 'show 8 finished', await txt('.bp-steps-fin'));
    // one move, timed: the screen part (synchronous) and until the server answered
    await selectRow('B05');
    const mv = await ev(`(function(){var l=${rowJS('B05')}.querySelector('.pstep-line');l.focus();var t0=performance.now();l.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',altKey:true,bubbles:true,cancelable:true}));return {t0:t0,ms:performance.now()-t0}})()`);
    await waitFor(`performance.getEntriesByType('resource').some(function(x){return /\\/move$/.test(x.name)&&x.startTime>=${mv.t0}})`, 'the move request finishes');
    const net = await ev(`(function(){var e=performance.getEntriesByType('resource').filter(function(x){return /\\/move$/.test(x.name)&&x.startTime>=${mv.t0}})[0];return e?e.responseEnd-${mv.t0}:null})()`);
    await reopen(B.id);
    check('stepsx: big: the timed move is kept (B05 after B06 after a reload)', (await domOrder()).indexOf('B01,B02,B03,B04,B06,B05,B07,') === 0 && /B04\[C04\],B06\[C06\],B05\[C05\],B07/.test(await tree(B.id)), [await domOrder(), await tree(B.id)]);
    console.log('   TIMING big list (60 steps, 20 rows open): first render ' + (first.render == null ? '?' : first.render.toFixed(1)) + ' ms (steps answer -> rows in the page), rows at ' + first.fromNav.toFixed(0) + ' ms after navigation; one move: ' + mv.ms.toFixed(1) + ' ms on the screen, ' + (net == null ? '?' : net.toFixed(0)) + ' ms until the server answered');
    check('stepsx: big: timings measured (first render and one move under 300 ms on the screen)', first.render != null && first.render < 300 && mv.ms < 300, { first, mv });
  }
  // the throwaway server has no workspaces: the task view's own calls for a host and a sandbox are refused here.
  for (let i = errors.length - 1; i >= 0; i--) if (/^\[stepsx\] log: Failed to load resource: the server responded with a status of 40[34]/.test(errors[i])) errors.splice(i, 1);
};
// ---- undo: the page's undo history per item (notes, journal days, titles), the server versions past it, Undo for one-click actions, History.
const undoPhase = async () => {
  phase = 'undo';
  await send('Emulation.clearDeviceMetricsOverride'); await send('Emulation.setTouchEmulationEnabled', { enabled: false });
  const ctrl = async (k, shift) => { const K = k.toUpperCase(); await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: shift ? K : k, code: 'Key' + K, modifiers: 2 | (shift ? 8 : 0), windowsVirtualKeyCode: K.charCodeAt(0) }); await send('Input.dispatchKeyEvent', { type: 'keyUp', key: shift ? K : k, code: 'Key' + K, modifiers: 2 | (shift ? 8 : 0), windowsVirtualKeyCode: K.charCodeAt(0) }); await settle(250); };
  const endOf = (id) => ev(`(function(){var b=document.getElementById(${JSON.stringify(id)});b.focus();var r=document.createRange();r.selectNodeContents(b);r.collapse(false);var s=getSelection();s.removeAllRanges();s.addRange(r);return 1})()`);
  const bodyText = (id) => ev(`(function(){var b=document.getElementById(${JSON.stringify(id)});return b?b.textContent:null})()`);
  const topTitle = () => ev(`(document.getElementById('bp-top-title')||{}).textContent||''`);
  const P = await api('POST', 'todo', { title: 'UN parent', status: 'publish' });
  const A = (await api('POST', 'todo/' + P.id + '/steps', { title: 'UN task A' })).step;
  const Bt = (await api('POST', 'todo/' + P.id + '/steps', { title: 'UN task B' })).step;
  await api('POST', 'todo/' + Bt.id + '/note', { content: '<p>B start</p>' });
  const openStep = async (title) => { await ev(`(function(){if(document.activeElement)document.activeElement.blur();var t=[].slice.call(document.querySelectorAll('.bp-steps-sec .pstep-title')).filter(function(x){return x.textContent===${JSON.stringify(title)}})[0];t.click();return 1})()`); await waitFor(`(document.getElementById('bp-top-title')||{}).textContent.indexOf(${JSON.stringify(title)})>=0 && document.getElementById('bp-todo-body')`, 'open ' + title, 8000); await settle(400); };
  const up = async () => { await ev(`(function(){if(document.activeElement)document.activeElement.blur();return 1})()`); await click('.bp-todo-parent'); await waitFor(`/UN parent/.test((document.getElementById('bp-top-title')||{}).textContent) && document.querySelector('.bp-steps-sec .pstep-title')`, 'back to the parent', 8000); await settle(300); };

  // 1. typing, Ctrl+Z, Ctrl+Shift+Z, Ctrl+Y
  await openTodo(A.id);
  await waitFor(q('#bp-todo-body'), 'task A notes', 8000);
  await endOf('bp-todo-body'); await typeText('hello world'); await settle(900);
  await typeText(' more'); await settle(900);
  await ctrl('z');
  const u1 = await bodyText('bp-todo-body');
  await ctrl('z', true);
  const r1 = await bodyText('bp-todo-body');
  await ctrl('z'); await ctrl('y');
  const r2 = await bodyText('bp-todo-body');
  check('undo: typing in the notes, Ctrl+Z goes back one pause, Ctrl+Shift+Z and Ctrl+Y redo', u1 === 'hello world' && r1 === 'hello world more' && r2 === 'hello world more', { u1, r1, r2 });
  // 2. bold through the toolbar, then Ctrl+Z
  await ev(`(function(){var b=document.getElementById('bp-todo-body');b.focus();var r=document.createRange();r.selectNodeContents(b);var s=getSelection();s.removeAllRanges();s.addRange(r);return 1})()`);
  await ev(`(function(){var b=document.getElementById('bp-todo-body');var r=document.createRange();r.selectNodeContents(b);var s=getSelection();s.removeAllRanges();s.addRange(r);return 1})()`);
  await ev(`document.querySelector('.bp-rte-toolbar .rte-b').click()`); await settle(200);
  const bolded = await ev(`/<b>|<strong>/.test(document.getElementById('bp-todo-body').innerHTML)`);
  await ctrl('z');
  const unb = await ev(`!/<b>|<strong>/.test(document.getElementById('bp-todo-body').innerHTML) && document.getElementById('bp-todo-body').textContent === 'hello world more'`);
  check('undo: bold from the toolbar, then Ctrl+Z takes the bold off and keeps the text', bolded && unb, await ev(`document.getElementById('bp-todo-body').innerHTML`));
  await settle(3500); // the autosave
  // 3. A -> B -> A without a reload: Ctrl+Z in A undoes A's change, B untouched
  await endOf('bp-todo-body'); await typeText(' alpha'); await settle(900);
  await up(); await openStep('UN task B');
  await endOf('bp-todo-body'); await typeText(' beta'); await settle(3600);
  const bSaved = (await api('GET', 'todo/' + Bt.id + '/well')).todo.content;
  await up(); await openStep('UN task A');
  const backA = await bodyText('bp-todo-body');
  await endOf('bp-todo-body'); await ctrl('z');
  const aAfter = await bodyText('bp-todo-body');
  await settle(3600);
  const bNow = (await api('GET', 'todo/' + Bt.id + '/well')).todo.content;
  check('undo: leave task A for task B and come back: Ctrl+Z undoes A\'s last change, B is untouched', backA === 'hello world more alpha' && aAfter === 'hello world more' && /B start beta/.test(bSaved) && bNow === bSaved, { backA, aAfter, bSaved, bNow });
  // 4. two journal days, the day stays mounted
  const yday = ymd(plus(-1));
  const todayId = (await api('GET', 'today')).id; // the real day (earlier blocks wrote lines into it), not the empty "id 0" view
  await api('POST', 'view', { type: 'journal', id: todayId }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-journal-body'), 'journal', 10000); await settle(900);
  const jBefore = (await api('GET', 'today')).content;
  await endOf('bp-journal-body'); await typeText('today one'); await settle(900); await typeText(' two'); await settle(900);
  await clickText('.bp-daynav .bp-navbtn', '‹'); await waitFor(`document.querySelector('.bp-head h2').textContent===${JSON.stringify(yday)}`, 'yesterday', 6000); await settle(500);
  await endOf('bp-journal-body'); await typeText('yday text'); await settle(3600);
  await clickText('.bp-daynav .bp-navbtn', '›'); await waitFor(`document.querySelector('.bp-head h2').textContent===${JSON.stringify(TODAY)}`, 'today again', 6000); await settle(500);
  await endOf('bp-journal-body'); await ctrl('z');
  const jt = await bodyText('bp-journal-body');
  await settle(3600);
  const yd = (await api('GET', 'journal/day/' + yday)).content, jAfter = (await api('GET', 'today')).content;
  const kept = jBefore.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
  check('undo: two journal days: back on today Ctrl+Z undoes today\'s last pause (what was there before stays), yesterday keeps its text', /today one$/.test(jt.trim()) && !/today one two/.test(jt) && /yday text/.test(yd) && jAfter.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').indexOf(kept) >= 0, { jt, yd, kept, jAfter: jAfter.slice(-200) });
  await clickText('.bp-daynav .bp-navbtn', '‹'); await waitFor(`document.querySelector('.bp-head h2').textContent===${JSON.stringify(yday)}`, 'yesterday 2', 6000); await settle(500);
  await endOf('bp-journal-body'); await ctrl('z');
  check('undo: and on yesterday Ctrl+Z goes on with yesterday\'s own history', !/yday text/.test(await bodyText('bp-journal-body')), await bodyText('bp-journal-body'));
  await settle(3600);
  // 5. the undo history survives a reload of the tab (stored in the tab) only while the item's text is what it left; never into saved versions
  const blur5 = () => ev(`(function(){if(document.activeElement)document.activeElement.blur();return 1})()`);
  const idbStacks = () => ev(`(async function(){var db=await new Promise(function(r){var q=indexedDB.open('bp-undo',1);q.onupgradeneeded=function(){q.result.createObjectStore('stacks',{keyPath:'id'})};q.onsuccess=function(){r(q.result)}});var all=await new Promise(function(r){var g=db.transaction('stacks').objectStore('stacks').getAll();g.onsuccess=function(){r(g.result)}});db.close();var tab=sessionStorage.getItem('bp_undo_tab');return {tab:tab,n:all.length,mine:all.filter(function(x){return x.tab===tab}).length,keyed:all.every(function(x){return x.id===x.tab+'|'+x.key})}})()`);
  await openTodo(A.id); await waitFor(q('#bp-todo-body'), 'A after reload', 8000);
  const before5 = await bodyText('bp-todo-body');
  await endOf('bp-todo-body'); await typeText(' five'); await settle(900); await blur5(); await settle(3800);
  await openTodo(A.id); await waitFor(q('#bp-todo-body'), 'A reloaded', 8000); await settle(400);
  const re5 = await bodyText('bp-todo-body');
  await endOf('bp-todo-body'); await ctrl('z');
  const un5 = await bodyText('bp-todo-body');
  await ctrl('z', true); const redo5 = await bodyText('bp-todo-body');
  check('undo: type, reload the tab, Ctrl+Z undoes the last step (the stack was kept in the tab), redo comes back', re5 === before5 + ' five' && un5 === before5 && redo5 === re5, { before5, re5, un5, redo5 });
  await settle(3800);
  const ks = await idbStacks();
  await endOf('bp-todo-body'); await typeText(' six'); await settle(900); await blur5(); await settle(3800);
  const w5 = (await api('GET', 'todo/' + A.id + '/well')).todo;
  await api('POST', 'todo/' + A.id + '/note', { content: '<p>from another tab</p>', base: w5.content_rev, title: w5.title }); // another tab
  await openTodo(A.id); await waitFor(q('#bp-todo-body'), 'A reloaded 2', 8000); await settle(400);
  await endOf('bp-todo-body'); await ctrl('z'); await ctrl('z');
  const g5 = await bodyText('bp-todo-body');
  check('undo: type, the item changes in another tab, reload: Ctrl+Z does nothing (the stored stack is dropped), the new text stays', g5 === 'from another tab', { g5 });
  check('undo: the stored stacks are this tab\'s (keyed by the tab id kept in sessionStorage)', ks.tab && ks.n >= 1 && ks.mine >= 1 && ks.keyed, ks);
  await endOf('bp-todo-body'); await typeText(' seven'); await settle(900); await blur5(); await settle(3800);
  await ev(`sessionStorage.setItem('bp_undo_tab','another-tab-e2e')`); // as if another tab: its own id
  await openTodo(A.id); await waitFor(q('#bp-todo-body'), 'A as another tab', 8000); await settle(400);
  await endOf('bp-todo-body'); await ctrl('z');
  const t5 = await bodyText('bp-todo-body');
  check('undo: another tab (another tab id) does not get this tab\'s stack: Ctrl+Z does nothing there', t5 === 'from another tab seven', { t5 });
  // changed elsewhere while the item is not in view (no reload): back on it, Ctrl+Z does nothing and the new text stays
  await endOf('bp-todo-body'); await typeText(' eight'); await settle(900); await blur5(); await settle(3800);
  await up();
  const w5b = (await api('GET', 'todo/' + A.id + '/well')).todo;
  await api('POST', 'todo/' + A.id + '/note', { content: '<p>changed while away</p>', base: w5b.content_rev, title: w5b.title });
  await openStep('UN task A');
  await endOf('bp-todo-body'); await ctrl('z');
  const a5 = await bodyText('bp-todo-body');
  check('undo: the item changed elsewhere while not in view: back on it Ctrl+Z does nothing, the new text stays', a5 === 'changed while away', { a5 });
  await settle(1000);
  // 6. rename the task, then Ctrl+Z (no text field focused)
  await click('.bp-top-name-edit'); await waitFor(q('.bp-ask-input'), 'rename dialog', 4000);
  await ev(`(function(){var i=document.querySelector('.bp-ask-input');i.value='UN task A renamed';i.dispatchEvent(new Event('input',{bubbles:true}));return 1})()`);
  await click('.bp-ask-ok'); await settle(600);
  const renamed = await topTitle();
  await shot('undo-toast-desktop');
  const toastTxt = await ev(`(function(){var t=document.querySelector('.toast-undo');return t?t.textContent:''})()`);
  await ev(`(function(){if(document.activeElement)document.activeElement.blur();return 1})()`);
  await ctrl('z'); await settle(3800);
  const unrenamed = await topTitle(), srvT = (await api('GET', 'todo/' + A.id + '/well')).todo.title;
  check('undo: rename a task, the toast offers Undo, Ctrl+Z puts the old title back (and it is saved)', /UN task A renamed/.test(renamed) && /Renamed\s*Undo/.test(toastTxt) && /UN task A/.test(unrenamed) && !/renamed/.test(unrenamed) && srvT === 'UN task A', { renamed, toastTxt, unrenamed, srvT });
  // 7. one-click actions on steps: finish -> Undo; delete with a child -> Undo; move -> Ctrl+Z
  const S = {};
  for (const t of ['us1', 'us2', 'us3']) S[t] = (await api('POST', 'todo/' + A.id + '/steps', { title: t })).step.id;
  S.kid = (await api('POST', 'todo/' + A.id + '/steps', { title: 'us1 kid', under: S.us1 })).step.id;
  const tree = async () => { const f = (s) => s.title + (s.children && s.children.length ? '[' + s.children.map(f).join(',') + ']' : ''); return (await api('GET', 'todo/' + A.id + '/steps')).steps.map(f).join(','); };
  const rowJ = (t) => `[].slice.call(document.querySelectorAll('.bp-steps-sec .pstep')).filter(function(x){return x.querySelector('.pstep-title').textContent===${JSON.stringify(t)}})[0]`;
  await openTodo(A.id); await waitFor(`${rowJ('us2')}`, 'steps rows', 8000);
  await ev(`${rowJ('us2')}.querySelector('.pstep-box').click()`); await waitFor(q('.toast-undo'), 'finish toast', 4000);
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 760, deviceScaleFactor: 2, mobile: true }); await settle(400);
  await shot('undo-toast-390');
  const tw = await ev(`(function(){var t=document.querySelector('.toast-undo'),r=t.getBoundingClientRect(),b=t.querySelector('.toast-act').getBoundingClientRect();return {l:r.left,r:r.right,w:innerWidth,bin:b.right<=r.right&&b.left>=r.left}})()`);
  await send('Emulation.clearDeviceMetricsOverride'); await settle(300);
  const fin = (await api('GET', 'todo/' + A.id + '/steps')).steps.map((s) => s.title).join(',');
  await click('.toast-undo .toast-act'); await settle(900);
  await openTodo(A.id); await waitFor(`${rowJ('us2')}`, 'steps after reload', 8000);
  check('undo: finish a step, the toast\'s Undo opens it again (after a reload too); the toast fits a phone', fin === 'us1,us3' && (await tree()) === 'us1[us1 kid],us2,us3' && tw.l >= 0 && tw.r <= tw.w && tw.bin, { fin, t: await tree(), tw });
  await ev(`${rowJ('us1')}.querySelector('.pstep-del').click()`); await waitFor(q('.toast-undo'), 'delete toast', 4000); await settle(400);
  const gone = await tree(), dToast = await ev(`document.querySelector('.toast-undo').textContent`);
  await click('.toast-undo .toast-act'); await settle(900);
  check('undo: delete a step with a step inside, Undo brings both back', gone === 'us2,us3' && /Step deleted/.test(dToast) && (await tree()) === 'us1[us1 kid],us2,us3', { gone, dToast, t: await tree() });
  await openTodo(A.id); await waitFor(`${rowJ('us3')}`, 'steps for the move', 8000);
  await ev(`${rowJ('us3')}.querySelector('.pstep-line').focus()`); await ev(`${rowJ('us3')}.querySelector('.pstep-line').click()`); await settle(150);
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'ArrowUp', code: 'ArrowUp', modifiers: 1, windowsVirtualKeyCode: 38 }); await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowUp', code: 'ArrowUp', modifiers: 1, windowsVirtualKeyCode: 38 });
  await settle(900);
  const moved = await tree();
  await ctrl('z'); await settle(900);
  await openTodo(A.id); await waitFor(`${rowJ('us3')}`, 'steps after the move undo', 8000);
  check('undo: move a step (Alt+Up), Ctrl+Z with the row focused moves it back; the order holds after a reload', moved === 'us1[us1 kid],us3,us2' && (await tree()) === 'us1[us1 kid],us2,us3', { moved, t: await tree() });
  // 8. History: list, preview, restore, and the restore undone
  await endOf('bp-todo-body'); await ev(`document.execCommand('selectAll');document.execCommand('insertText',false,'history newest')`); await settle(3800);
  await click('.bp-rte-toolbar .rte-hist'); await waitFor(`document.querySelectorAll('.bp-history-row').length>=3`, 'history rows', 6000); await settle(500);
  const h = await ev(`(function(){var rows=[].slice.call(document.querySelectorAll('.bp-history-row'));return {n:rows.length,first:rows[0].textContent,prev:document.querySelector('.bp-history-preview').textContent,dis:document.querySelector('.bp-history-restore').disabled,inside:!!document.querySelector('#bp-right .bp-history'),editor:!!document.getElementById('bp-todo-body')}})()`);
  await shot('history-desktop');
  await ev(`document.querySelectorAll('.bp-history-row')[2].click()`); await settle(700);
  const pick = await ev(`({prev:document.querySelector('.bp-history-preview').textContent,dis:document.querySelector('.bp-history-restore').disabled,sel:document.querySelectorAll('.bp-history-row.is-sel').length})`);
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 760, deviceScaleFactor: 2, mobile: true }); await settle(500);
  await shot('history-390');
  const hw = await ev(`(function(){var bad=[].filter.call(document.querySelectorAll('.bp-history *'),function(e){var r=e.getBoundingClientRect();return r.width>0&&(r.right>innerWidth+1||r.left<-1)}).map(function(e){return e.className});return {sw:document.documentElement.scrollWidth,iw:innerWidth,bad:bad.slice(0,5)}})()`);
  await send('Emulation.clearDeviceMetricsOverride'); await settle(400);
  check('undo: History lists the versions over the pane (newest first, the editor stays under it), shows a preview; the latest cannot be restored over itself; it fits a phone', h.n >= 3 && /latest/.test(h.first) && /history newest/.test(h.first) && h.prev === 'history newest' && h.dis && h.inside && h.editor && pick.prev !== 'history newest' && !pick.dis && pick.sel === 1 && hw.sw <= hw.iw && hw.bad.length === 0, { h, pick, hw });
  await click('.bp-history-restore'); await settle(200);
  const ask8 = await ev(`(function(){var c=document.querySelector('.bp-history-confirm');return c&&!c.hidden?c.textContent:''})()`);
  await click('.bp-history-confirm-no'); await settle(200);
  const asked = { ask8, gone: await ev(`document.querySelector('.bp-history-confirm').hidden`), still: !!(await ev(`!!document.querySelector('.bp-history')`)) };
  check('undo: Restore asks first in the panel ("Replace the current text with this version? The current text stays in History."); Cancel changes nothing', /Replace the current text with this version\? The current text stays in History\./.test(ask8) && asked.gone && asked.still && (await bodyText('bp-todo-body')) === 'history newest', asked);
  await click('.bp-history-restore'); await settle(150); await click('.bp-history-confirm-ok'); await waitFor(`!document.querySelector('.bp-history')`, 'history closes on restore', 5000); await settle(400);
  const restored = await bodyText('bp-todo-body'), srvR = (await api('GET', 'todo/' + A.id + '/well')).todo.content;
  await endOf('bp-todo-body'); await ctrl('z'); await settle(3800);
  const unRestored = await bodyText('bp-todo-body'), srvU = (await api('GET', 'todo/' + A.id + '/well')).todo.content;
  check('undo: Restore this version puts it in the editor and on the server; Ctrl+Z undoes the restore', restored === pick.prev && srvR.indexOf(pick.prev) >= 0 && unRestored === 'history newest' && /history newest/.test(srvU), { restored, pick: pick.prev, srvR, unRestored, srvU });
  // a plain field (Add a step…) keeps the browser's own undo: the app's Ctrl+Z does not touch the notes or undo an action from there
  const t8 = await tree();
  await ev(`${q('.bp-steps-sec .psteps-add')}.focus()`); await typeText('abc'); await ctrl('z'); await settle(400);
  check('undo: Ctrl+Z in a plain field (Add a step…) is left to the browser: the notes and the steps stay', (await bodyText('bp-todo-body')) === 'history newest' && (await tree()) === t8, { b: await bodyText('bp-todo-body'), t: await tree() });
  await ev(`${q('.bp-steps-sec .psteps-add')}.value=''`);
  // 9. the toast's Undo of a History restore: exactly the state before it; refused when the text changed since; gone after its 10 s
  const watchToasts = () => ev(`(function(){window.__toasts=[];new MutationObserver(function(ms){ms.forEach(function(m){[].forEach.call(m.addedNodes,function(n){if(n.classList&&n.classList.contains('toast'))window.__toasts.push(n.textContent)})})}).observe(document.body,{childList:true});return 1})()`);
  const toasts = () => ev(`(window.__toasts||[]).join(' | ')`);
  const well = async (tid) => (await api('GET', 'todo/' + tid + '/well')).todo;
  const blur = () => ev(`(function(){if(document.activeElement)document.activeElement.blur();return 1})()`);
  const restoreOlder = async () => { // History: the first row from the second on that differs from the text now, restored
    await click('.bp-rte-toolbar .rte-hist'); await waitFor(`document.querySelectorAll('.bp-history-row').length>=2`, 'history rows', 6000); await settle(400);
    const n = await ev(`document.querySelectorAll('.bp-history-row').length`);
    for (let i = 1; i < n; i++) { await ev(`document.querySelectorAll('.bp-history-row')[${i}].click()`); await settle(500); if (!(await ev(`document.querySelector('.bp-history-restore').disabled`))) break; }
    await click('.bp-history-restore'); await settle(150); await click('.bp-history-confirm-ok'); await waitFor(`!document.querySelector('.bp-history')`, 'history closes on restore', 5000); await settle(400);
  };
  await watchToasts();
  await endOf('bp-todo-body'); await ev(`document.execCommand('selectAll');document.execCommand('insertText',false,'pre restore text')`); await settle(3800);
  await restoreOlder();
  const mid9 = await bodyText('bp-todo-body');
  await blur(); await click('.toast-undo .toast-act'); await settle(1500);
  check('undo: the toast\'s Undo of a restore brings back exactly the text before it (editor and server)', mid9 !== 'pre restore text' && (await bodyText('bp-todo-body')) === 'pre restore text' && /pre restore text/.test((await well(A.id)).content), { mid9, now: await bodyText('bp-todo-body'), srv: (await well(A.id)).content });
  await restoreOlder();
  const w9 = await well(A.id);
  await api('POST', 'todo/' + A.id + '/note', { content: '<p>changed elsewhere</p>', base: w9.content_rev, title: w9.title }); // another tab
  await blur(); await click('.toast-undo .toast-act'); await settle(1500);
  check('undo: the Undo of a restore is refused when the text changed since (nothing overwritten, History named)', /changed elsewhere/.test((await well(A.id)).content) && /Not undone.*History still has every version/.test(await toasts()), { srv: (await well(A.id)).content, t: await toasts() });
  await openTodo(A.id); await waitFor(q('#bp-todo-body'), 'A again', 8000); await watchToasts();
  await restoreOlder();
  const r9 = (await well(A.id)).content;
  await settle(10500); await blur(); await ctrl('z'); await settle(1200);
  check('undo: a restore\'s Undo ends with its toast: Ctrl+Z (nothing focused) 10 s later changes nothing', (await well(A.id)).content === r9 && !(await ev(`!!document.querySelector('.toast-undo')`)), { r9, now: (await well(A.id)).content });
  // 10. a journal restore undone after a day switch: day A's text goes back to day A only, the other day's editor is untouched
  await api('POST', 'view', { type: 'journal', id: todayId }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-journal-body'), 'journal', 10000); await settle(900);
  await watchToasts();
  await endOf('bp-journal-body'); await typeText(' jA-pre'); await settle(3800);
  const jPre = (await api('GET', 'today')).content;
  await restoreOlder();
  await clickText('.bp-daynav .bp-navbtn', '‹'); await waitFor(`document.querySelector('.bp-head h2').textContent===${JSON.stringify(yday)}`, 'yesterday 3', 6000); await settle(500);
  const ydShown = await bodyText('bp-journal-body');
  await blur(); await click('.toast-undo .toast-act'); await settle(1500);
  const ydSrv = (await api('GET', 'journal/day/' + yday)).content;
  check('undo: a journal restore undone after switching days: today is back on the server, yesterday\'s editor and text are untouched', (await api('GET', 'today')).content === jPre && (await bodyText('bp-journal-body')) === ydShown && !/jA-pre/.test(ydSrv) && !/jA-pre/.test(ydShown), { ydShown: ydShown.slice(-80), now: (await bodyText('bp-journal-body')).slice(-80), ydSrv: ydSrv.slice(-120), t: await toasts() });
  // 11. typing not saved yet becomes a version before History lists them
  await openTodo(A.id); await waitFor(q('#bp-todo-body'), 'A for history', 8000);
  await endOf('bp-todo-body'); await typeText(' unsaved tail');
  await click('.bp-rte-toolbar .rte-hist'); await waitFor(`document.querySelectorAll('.bp-history-row').length>=1 && !document.querySelector('.bp-history-empty:not([hidden])')`, 'history rows 11', 6000); await settle(400);
  const first11 = await ev(`document.querySelector('.bp-history-row').textContent`);
  await click('.bp-history-close'); await settle(300);
  check('undo: opening History first saves the typing (the latest row is what is on the screen)', /unsaved tail/.test(first11) && /unsaved tail/.test((await well(A.id)).content), { first11 });
  // 13. a day switch while a save is in flight: the typing after it is saved to the day it was typed on, never to the next day
  await api('POST', 'view', { type: 'journal', id: todayId }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-journal-body'), 'journal 13', 10000); await settle(900);
  await send('Network.emulateNetworkConditions', { offline: false, latency: 1200, downloadThroughput: -1, uploadThroughput: -1 });
  await endOf('bp-journal-body'); await typeText(' sw-A');
  await ev(`[].slice.call(document.querySelectorAll('.bp-head .bp-navbtn')).filter(function(b){return b.textContent==='💾'})[0].click()`); // a save in flight
  await settle(150); await typeText(' sw-B');
  await clickText('.bp-daynav .bp-navbtn', '‹');
  await waitFor(`document.querySelector('.bp-head h2').textContent===${JSON.stringify(yday)}`, 'yesterday after the waiting switch', 20000); await settle(300);
  await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  const t13 = (await api('GET', 'today')).content, y13 = (await api('GET', 'journal/day/' + yday)).content;
  check('undo: switching days while a save is in flight waits for it and saves the later typing to the day it was typed on', /sw-A/.test(t13) && /sw-B/.test(t13) && !/sw-/.test(y13) && !/sw-/.test(await bodyText('bp-journal-body')), { t13: t13.slice(-120), y13: y13.slice(-120) });
  // 14. steps follow actions: a caret moved elsewhere starts a new step, undo puts the caret back where the step began; typing <-> deleting
  const caret = (id) => ev(`(function(){var b=document.getElementById(${JSON.stringify(id)}),s=getSelection();if(!s.rangeCount)return null;var r=s.getRangeAt(0);if(!b.contains(r.endContainer))return null;var p=document.createRange();p.selectNodeContents(b);p.setEnd(r.endContainer,r.endOffset);return p.toString().length})()`);
  const D = (await api('POST', 'todo/' + P.id + '/steps', { title: 'UN steps D' })).step;
  await openTodo(D.id); await waitFor(q('#bp-todo-body'), 'D', 8000);
  await endOf('bp-todo-body'); await typeText('one two'); await settle(150);
  await ev(`(function(){var b=document.getElementById('bp-todo-body'),w=document.createTreeWalker(b,NodeFilter.SHOW_TEXT,null),n=w.nextNode(),r=document.createRange();r.setStart(n,0);r.collapse(true);var s=getSelection();s.removeAllRanges();s.addRange(r);return 1})()`);
  await typeText('X'); await settle(150);
  const s14 = await bodyText('bp-todo-body');
  await ctrl('z'); const u14 = await bodyText('bp-todo-body'), c14 = await caret('bp-todo-body');
  await ctrl('z'); const u14b = await bodyText('bp-todo-body');
  await ctrl('z', true); const r14 = await bodyText('bp-todo-body'), rc14 = await caret('bp-todo-body');
  await ctrl('z', true); const r14b = await bodyText('bp-todo-body'), rc14b = await caret('bp-todo-body');
  check('undo: a caret moved elsewhere before typing starts a new step; undo puts the caret where that step began, redo where it ended', s14 === 'Xone two' && u14 === 'one two' && c14 === 0 && u14b === '' && r14 === 'one two' && rc14 === 7 && r14b === 'Xone two' && rc14b === 1, { s14, u14, c14, u14b, r14, rc14, r14b, rc14b });
  await endOf('bp-todo-body'); await typeText(' abc');
  const bs = async () => { await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }); await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }); };
  await bs(); await bs(); await settle(150);
  const d14 = await bodyText('bp-todo-body');
  await ctrl('z'); const ud14 = await bodyText('bp-todo-body');
  await ctrl('z'); const ud14b = await bodyText('bp-todo-body');
  check('undo: typing then deleting are two steps: Ctrl+Z puts the deleted letters back, the next one takes the typing away', d14 === 'Xone two a' && ud14 === 'Xone two abc' && ud14b === 'Xone two', { d14, ud14, ud14b });
  await settle(3800);
  // 15. History: Compare with previous / with current (text, word by word, the title), as text
  const C = (await api('POST', 'todo/' + P.id + '/steps', { title: 'UN compare C' })).step;
  const saveAged = async (content, title) => { const wv = (await api('GET', 'todo/' + C.id + '/well')).todo; await api('POST', 'todo/' + C.id + '/note', { content, base: wv.content_rev, title }); seedSql(`UPDATE revisions SET created_at = created_at - 30 WHERE post_id = ${C.id}`); }; // past the 10 s merge window
  await saveAged('<p>alpha beta gamma</p>', 'C one');
  await saveAged('<p>alpha BETA gamma</p><p>new block</p>', 'C two');
  await openTodo(C.id); await waitFor(q('#bp-todo-body'), 'C', 8000);
  await click('.bp-rte-toolbar .rte-hist'); await waitFor(`document.querySelectorAll('.bp-history-row').length>=2`, 'history rows C', 6000); await settle(500);
  await ev(`document.querySelectorAll('.bp-history-mode')[2].click()`); await waitFor(`document.querySelector('.bp-history-diff del')`, 'compare with previous', 5000); await settle(200);
  const dp = await ev(`(function(){var d=document.querySelector('.bp-history-diff');return {txt:d.textContent,del:[].map.call(d.querySelectorAll('del'),function(x){return x.textContent}),ins:[].map.call(d.querySelectorAll('ins'),function(x){return x.textContent}),prevHidden:document.querySelector('.bp-history-preview').hidden,raw:/<p>/.test(d.textContent)}})()`);
  await shot('history-compare-desktop');
  check('undo: History "Compare with previous": the title change and the word and block changes, as text', /Title:/.test(dp.txt) && dp.del.indexOf('C one') >= 0 && dp.ins.indexOf('C two') >= 0 && dp.del.indexOf('beta') >= 0 && dp.ins.indexOf('BETA') >= 0 && dp.ins.indexOf('new block') >= 0 && dp.prevHidden && !dp.raw, dp);
  await ev(`document.querySelectorAll('.bp-history-row')[1].click()`); await settle(300);
  await ev(`document.querySelectorAll('.bp-history-mode')[1].click()`); await waitFor(`/From this version to the current text/.test(document.querySelector('.bp-history-diff').textContent)`, 'compare with current', 5000); await settle(300);
  const dc = await ev(`(function(){var d=document.querySelector('.bp-history-diff');return {del:[].map.call(d.querySelectorAll('del'),function(x){return x.textContent}),ins:[].map.call(d.querySelectorAll('ins'),function(x){return x.textContent})}})()`);
  check('undo: History "Compare with current": from the older version to the text on the screen', dc.del.indexOf('beta') >= 0 && dc.ins.indexOf('BETA') >= 0 && dc.ins.indexOf('new block') >= 0 && dc.del.indexOf('C one') >= 0, dc);
  await ev(`document.querySelectorAll('.bp-history-mode')[0].click()`); await settle(300);
  check('undo: History "Version" shows the preview again', !(await ev(`document.querySelector('.bp-history-preview').hidden`)) && (await ev(`document.querySelector('.bp-history-diff').hidden`)));
  await click('.bp-history-close'); await settle(300);
  // 16. log out clears the tab's stored stacks (the link is followed by the browser; here only the click is seen, the session stays)
  const out16 = await ev(`(async function(){var a=document.createElement('a');a.href=window.BP_BOOT.logout;a.addEventListener('click',function(e){e.preventDefault()});document.body.appendChild(a);a.click();a.remove();await new Promise(function(r){setTimeout(r,600)});var db=await new Promise(function(r){var q=indexedDB.open('bp-undo',1);q.onsuccess=function(){r(q.result)}});var all=await new Promise(function(r){var g=db.transaction('stacks').objectStore('stacks').getAll();g.onsuccess=function(){r(g.result)}});db.close();return all.length})()`);
  check('undo: log out clears the stored undo stacks', out16 === 0, { out16 });
  // A duplicated tab: the browser copies sessionStorage, so the copy starts with the first tab's undo-store id. The first tab holds a lock on
  // its id (Web Locks) for as long as it lives; the copy finds it taken and takes a new id, so the two never write under one id.
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(`sessionStorage.getItem('bp_undo_tab')`, 'the first tab has its undo-store id', 8000); await settle(600);
  const tabId1 = await ev(`sessionStorage.getItem('bp_undo_tab')`);
  const t2 = await (await fetch('http://127.0.0.1:' + CDPPORT + '/json/new?about:blank', { method: 'PUT' })).json();
  const ws2 = new WebSocket(t2.webSocketDebuggerUrl); await new Promise((r, j) => { ws2.onopen = r; ws2.onerror = j; });
  let n2 = 0; const pend2 = new Map();
  ws2.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend2.has(d.id)) { pend2.get(d.id)(d.result || {}); pend2.delete(d.id); } };
  const send2 = (method, params) => new Promise((r) => { const i = ++n2; pend2.set(i, r); ws2.send(JSON.stringify({ id: i, method, params: params || {} })); });
  const ev2 = async (expr) => { const r = await send2('Runtime.evaluate', { expression: expr, returnByValue: true }); return r && r.result ? r.result.value : undefined; };
  await send2('Page.enable');
  await send2('Page.addScriptToEvaluateOnNewDocument', { source: `try{if(location.pathname.indexOf('/app')===0&&!sessionStorage.getItem('bp_dup_done')){sessionStorage.setItem('bp_dup_done','1');sessionStorage.setItem('bp_undo_tab',${JSON.stringify(tabId1)})}}catch(e){}` });
  await send2('Page.navigate', { url: BASE + '/app/' });
  let tabId2 = null, seenCopy = false;
  for (let i = 0; i < 80; i++) { await sleep(100); tabId2 = await ev2(`(function(){try{return sessionStorage.getItem('bp_undo_tab')}catch(e){return null}})()`); if (tabId2 === tabId1) seenCopy = true; if (tabId2 && tabId2 !== tabId1 && await ev2(`!!window.BP_BOOT`)) break; }
  const tabId1b = await ev(`sessionStorage.getItem('bp_undo_tab')`);
  check('undo: a duplicated tab (it starts with the first tab\'s undo-store id) takes a new id; the first tab keeps its own', !!tabId1 && !!tabId2 && tabId2 !== tabId1 && tabId1b === tabId1, { tabId1, tabId2, tabId1b, seenCopy });
  // and alone again, a tab keeps its id over a reload (the lock went with the old page)
  await send2('Page.navigate', { url: BASE + '/app/' }); await sleep(1500); // a real sleep: the second tab is outside settle(), and the id must be read after its boot had every chance to change it
  const tabId2b = await ev2(`sessionStorage.getItem('bp_undo_tab')`);
  check('undo: the copy keeps its new id over its own reload', tabId2b === tabId2, { tabId2, tabId2b });
  try { await fetch('http://127.0.0.1:' + CDPPORT + '/json/close/' + t2.id); } catch (e) { /* gone */ } try { ws2.close(); } catch (e) { /* closed */ }
  { // History restore of a task with a folder: the text comes back, the old TITLE asks like every rename (owner 2026-12-22); Cancel keeps the name
    const HR = await api('POST', 'todo', { title: 'HR Alpha', status: 'publish' });
    seedSql(`INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (${HR.id}, :uid, 'hr-alpha', 0, 0)`);
    seedSql(`INSERT INTO revisions (post_id, created_at, title, made_by, content) VALUES (${HR.id}, 1000, 'HR Older name', 'you', '<p>hr old text</p>')`);
    await api('POST', 'todo/' + HR.id + '/note', { content: '<p>hr current text</p>' });
    await api('POST', 'view', { type: 'project', id: -HR.id }); await send('Page.navigate', { url: BASE + '/app/' }); // a task with a folder opens as its project (no workspace here: its 403 / 404 / the 409 of the rename dialog are expected)
    await waitFor(q('#bp-todo-body'), 'hr notes', 12000); await settle(800);
    await watchToasts();
    await click('.bp-rte-toolbar .rte-hist'); await waitFor(`document.querySelectorAll('.bp-history-row').length>=2`, 'hr history rows', 6000); await settle(400);
    await ev(`[].slice.call(document.querySelectorAll('.bp-history-row')).filter(function(r){return /hr old text/.test(r.textContent)})[0].click()`); await settle(500);
    await click('.bp-history-restore'); await settle(150); await click('.bp-history-confirm-ok');
    await waitFor(q('.bp-movefiles'), 'the rename dialog of the History restore', 6000);
    const hd = await ev(`(function(){var m=document.querySelector('.bp-movefiles');return {t:m.querySelector('.bp-movefiles-t').textContent,li:[].map.call(m.querySelectorAll('.bp-movefiles-list li'),function(l){return l.textContent}).join('|')}})()`);
    check('undo: restoring a version whose title would rename the folder asks "Are you sure?" with the folder old → new', /Are you sure\?/.test(hd.t) && /hr-alpha → hr-older-name/.test(hd.li), hd);
    await shot('history-rename-dialog');
    await clickText('.bp-movefiles button', 'Cancel'); await settle(900);
    const hs = (await well(HR.id));
    check('undo: Cancel keeps the name (and the folder), the text is restored, and the page says so', hs.title === 'HR Alpha' && /hr old text/.test(hs.content) && /the name was kept/.test(await toasts()), { title: hs.title, content: hs.content, toasts: await toasts() });
    // a task whose folder is gone from the workspace (owner 2026-12-22): the Files area says so, in one calm line with ONE action (the workspace is stubbed: the suite has none)
    await api('POST', 'view', { type: 'project', id: -HR.id }); await send('Page.navigate', { url: BASE + '/app/' });
    await waitFor(q('.td-sessbar'), 'the project view of the HR task', 12000); await settle(800);
    await ev(`window.__calls=[];window.__fetch1=window.fetch;window.fetch=function(u,o){var s=String(u);if(/projects\\/files\\?/.test(s))return Promise.resolve(new Response(JSON.stringify({files:[],truncated:false,hidden:0,gone:true}),{status:200,headers:{'Content-Type':'application/json'}}));if(/folder\\/gone/.test(s)){window.__calls.push(s);return Promise.resolve(new Response(JSON.stringify({code:'bp_test',message:'stubbed by the suite'}),{status:409,headers:{'Content-Type':'application/json'}}))}return window.__fetch1.apply(this,arguments)}`);
    await clickText('.td-sessbar button', '🗂 Files'); await waitFor(q('.bp-files-gone'), 'the folder-gone line', 6000);
    const gl = await ev(`(function(){var g=document.querySelector('.bp-files-gone');return {t:g.querySelector('.bp-files-gone-t').textContent,b:[].map.call(g.querySelectorAll('button'),function(x){return x.textContent})}})()`);
    check('gone: the Files area says "This task\'s folder is gone (path). It may have been moved or renamed outside the app." with ONE action', gl.t === 'This task\u2019s folder is gone (hr-alpha). It may have been moved or renamed outside the app.' && JSON.stringify(gl.b) === JSON.stringify(['Start a new folder']), gl);
    await shot('files-folder-gone'); // a render to look at
    await click('.bp-files-gone-btn'); await settle(700);
    check('gone: the action asks the server to let go of the folder (stubbed: 409 comes back as a message and the button works again)', (await ev(`window.__calls.length`)) === 1 && /todo\/\d+\/folder\/gone/.test(await ev(`window.__calls[0]`)) && !(await ev(`document.querySelector('.bp-files-gone-btn').disabled`)), await ev(`window.__calls`));
    await ev(`window.fetch=window.__fetch1`);
    // a project that has a repository address and no folder here (review fix A6, 2026-12-23): ONE calm line that says both truths, ONE action "Clone it"
    await ev(`window.__calls=[];window.__fetch1=window.fetch;window.fetch=function(u,o){var s=String(u);if(/projects\\/files\\?/.test(s))return Promise.resolve(new Response(JSON.stringify({files:[],truncated:false,hidden:0,not_cloned:true}),{status:200,headers:{'Content-Type':'application/json'}}));if(/folder\\/clone/.test(s)){window.__calls.push(s);return Promise.resolve(new Response(JSON.stringify({code:'bp_test',message:'stubbed by the suite'}),{status:409,headers:{'Content-Type':'application/json'}}))}return window.__fetch1.apply(this,arguments)}`);
    await click('.ptodo-act[title="Refresh the file list"]'); // the Files panel above is still open: refresh it (the stub answers now)
    await waitFor(q('.bp-files-gone-btn'), 'the not-cloned line', 6000); await settle(900);
    const nc = await ev(`(function(){var g=document.querySelector('.bp-files-gone');return {t:g.querySelector('.bp-files-gone-t').textContent,b:[].map.call(g.querySelectorAll('button'),function(x){return x.textContent})}})()`);
    check('not cloned: the Files area says both truths in one line with ONE action "Clone it"', nc.t === 'This project\u2019s files are not in your workspace yet. They may also have been moved or renamed outside the app.' && JSON.stringify(nc.b) === JSON.stringify(['Clone it']), nc);
    await shot('files-not-cloned');
    await click('.bp-files-gone-btn'); await settle(700);
    check('not cloned: the button asks the server to clone (stubbed: 409 comes back as a message and the button works again, saying Clone it)', (await ev(`window.__calls.length`)) === 1 && /todo\/\d+\/folder\/clone/.test(await ev(`window.__calls[0]`)) && (await ev(`document.querySelector('.bp-files-gone-btn').textContent`)) === 'Clone it' && !(await ev(`document.querySelector('.bp-files-gone-btn').disabled`)), await ev(`window.__calls`));
    // the clone runs on the server (item 3): the panel says "Cloning…" with a disabled button and asks again by itself; a failure shows git's words and Clone it again
    await ev(`window.fetch=function(u,o){var s=String(u);if(/projects\\/files\\?/.test(s))return Promise.resolve(new Response(JSON.stringify(window.__cs==='fail'?{files:[],truncated:false,hidden:0,not_cloned:true,clone_error:'The project could not be cloned. Git said: no route to host',message:'This project\u2019s files are not in your workspace yet.'}:{files:[],truncated:false,hidden:0,not_cloned:true,cloning:true,started:1,message:'Cloning\u2026'}),{status:200,headers:{'Content-Type':'application/json'}}));return window.__fetch1.apply(this,arguments)};window.__cs='run'`);
    await click('.ptodo-act[title="Refresh the file list"]'); await settle(900);
    const cg = await ev(`(function(){var g=document.querySelector('.bp-files-gone');return {t:g.querySelector('.bp-files-gone-t').textContent,b:[].map.call(g.querySelectorAll('button'),function(x){return x.textContent+(x.disabled?'(off)':'')})}})()`);
    check('cloning: the Files area says "Cloning…" with one disabled button', cg.t === 'Cloning\u2026' && JSON.stringify(cg.b) === JSON.stringify(['Cloning\u2026(off)']), cg);
    await shot('files-cloning');
    await ev(`window.__cs='fail'`); await settle(3800); // the panel asks again by itself
    const cf = await ev(`(function(){var g=document.querySelector('.bp-files-gone');return {e:(g.querySelector('.bp-files-gone-err')||{}).textContent,b:[].map.call(g.querySelectorAll('button'),function(x){return x.textContent+(x.disabled?'(off)':'')})}})()`);
    check('cloning: it polls by itself and a failure shows git\'s words with Clone it again', /Git said: no route to host/.test(cf.e || '') && JSON.stringify(cf.b) === JSON.stringify(['Clone it']), cf);
    await ev(`window.fetch=window.__fetch1`);
    // the notice says how many folders of tasks inside the missing one are gone too, and the press tells what was let go and how many jobs were switched off (items 2)
    await ev(`window.__calls=[];window.fetch=function(u,o){var s=String(u);if(/projects\\/files\\?/.test(s))return Promise.resolve(new Response(JSON.stringify({files:[],truncated:false,hidden:0,gone:true,inner_gone:3,message:'This task\u2019s folder is gone (hr-alpha). It may have been moved or renamed outside the app. 3 folders of tasks inside it are gone too.'}),{status:200,headers:{'Content-Type':'application/json'}}));if(/folder\\/gone/.test(s)){window.__calls.push(s);return Promise.resolve(new Response(JSON.stringify({ok:true,forgotten:3,jobs_off:2}),{status:200,headers:{'Content-Type':'application/json'}}))}return window.__fetch1.apply(this,arguments)}`);
    await click('.ptodo-act[title="Refresh the file list"]'); await settle(900);
    const ig = await ev(`document.querySelector('.bp-files-gone-t').textContent`);
    check('gone: the notice says in one line how many folders of tasks inside it are gone too', /It may have been moved or renamed outside the app\. 3 folders of tasks inside it are gone too\.$/.test(ig), ig);
    await collectToasts(); await click('.bp-files-gone-btn'); await settle(1500);
    const lt = await seenToasts();
    check('gone: after the press a toast says what was let go and how many scheduled jobs were switched off (no modal)', /Let go of the missing folder\. 3 folders of tasks inside it too\. 2 scheduled jobs were switched off\./.test(lt) && !(await ev(`!!document.querySelector('.bp-movefiles, .bp-ask-modal')`)), lt);
    await ev(`window.fetch=window.__fetch1`);
  }
};
// ---- ctrlenter: Ctrl/Cmd+Enter in the rich text editor saves at once through the view's own save-now (journal day, task notes); plain Enter does not.
const ctrlEnterPhase = async () => {
  phase = 'ctrlenter';
  await send('Emulation.clearDeviceMetricsOverride'); await send('Emulation.setTouchEmulationEnabled', { enabled: false });
  const errs0 = errors.length;
  const endOf = (id) => ev(`(function(){var b=document.getElementById(${JSON.stringify(id)});b.focus();var r=document.createRange();r.selectNodeContents(b);r.collapse(false);var s=getSelection();s.removeAllRanges();s.addRange(r);return 1})()`);
  const pressEnter = async (mods) => { const o = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: mods }; await send('Input.dispatchKeyEvent', mods ? { type: 'rawKeyDown', ...o } : { type: 'keyDown', ...o, text: '\r' }); await send('Input.dispatchKeyEvent', { type: 'keyUp', ...o }); };
  // watch the editor: blurs, and the ✓ the save button shows after a save (it flashes for 0.3 s)
  const watch = (id) => ev(`(function(){var b=document.getElementById(${JSON.stringify(id)});window.__ce={blur:0,ok:0};b.addEventListener('blur',function(){window.__ce.blur++});new MutationObserver(function(){if(document.querySelector('.save-ok'))window.__ce.ok++}).observe(document.body,{subtree:true,attributes:true,attributeFilter:['class'],childList:true,characterData:true});return 1})()`);
  const state = (id) => ev(`(function(){var b=document.getElementById(${JSON.stringify(id)}),s=getSelection();return {text:b.innerText,html:b.innerHTML,focus:document.activeElement===b,inb:!!(s.anchorNode&&b.contains(s.anchorNode)),blur:window.__ce.blur,ok:window.__ce.ok}})()`);
  const until = async (fn, ms) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return Date.now() - t; await sleep(40); } return -1; };
  const saveReqs = () => netLog.filter((u) => /^(PUT|POST|PATCH) /.test(u) && !/\/(view|steps)/.test(u)).length;
  const round = async (label, id, mods, mname, read) => {
    const word = 'zq' + label + mname + Date.now().toString(36);
    await endOf(id); await typeText(word); await sleep(150); // typed, well inside the 3 s debounce
    const before = await state(id);
    await pressEnter(mods);
    const took = await until(async () => (await read()).includes(word), 1500);
    check(`ctrlenter: ${label} ${mname}+Enter: the server holds the text within 1.5 s (before the 3 s autosave)`, took >= 0 && took < 1500, { took });
    await sleep(500);
    const st2 = await state(id);
    check(`ctrlenter: ${label} ${mname}+Enter: the save indicator showed saved`, st2.ok > before.ok, { before, st2 });
    check(`ctrlenter: ${label} ${mname}+Enter: focus and caret stay in the editor, no newline, no blur`, st2.focus && st2.inb && st2.blur === 0 && st2.text === before.text && st2.html === before.html, { before, st2 });
  };
  const todayId = (await api('GET', 'today')).id;
  await api('POST', 'view', { type: 'journal', id: todayId }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-journal-body'), 'journal', 10000); await settle(900);
  await watch('bp-journal-body');
  await round('journal', 'bp-journal-body', 2, 'Ctrl', async () => (await api('GET', 'today')).content);
  await round('journal', 'bp-journal-body', 4, 'Cmd', async () => (await api('GET', 'today')).content);
  const T = await api('POST', 'todo', { title: 'CE task', status: 'publish' });
  await openTodo(T.id); await waitFor(q('#bp-todo-body'), 'task notes', 8000); await watch('bp-todo-body');
  await round('notes', 'bp-todo-body', 2, 'Ctrl', async () => (await api('GET', 'todo/' + T.id + '/well')).todo.content);
  await round('notes', 'bp-todo-body', 4, 'Cmd', async () => (await api('GET', 'todo/' + T.id + '/well')).todo.content);
  // nothing changed: Ctrl+Enter does nothing harmful
  await sleep(3500); // let any pending autosave finish first
  const n0 = saveReqs(), e0 = errors.length;
  await endOf('bp-todo-body'); const b0 = await state('bp-todo-body'); await pressEnter(2); await sleep(800);
  const b1 = await state('bp-todo-body');
  check('ctrlenter: Ctrl+Enter with nothing changed: no request, no error, text and focus unchanged', saveReqs() === n0 && errors.length === e0 && b1.html === b0.html && b1.focus && b1.blur === 0, { n0, n1: saveReqs(), e0, e1: errors.length, b0, b1 });
  // plain Enter: a new line, no immediate save
  await endOf('bp-todo-body'); await typeText('plainline'); await sleep(150);
  await pressEnter(0); await sleep(150); await typeText('after'); await sleep(500);
  const p1 = await state('bp-todo-body');
  const srv = (await api('GET', 'todo/' + T.id + '/well')).todo.content;
  check('ctrlenter: plain Enter inserts a new line and does not save at once', /plainline\s*\n+\s*after/.test(p1.text) && !srv.includes('plainline'), { p1: p1.text, srv });
  check('ctrlenter: no exception and no console.error during the phase', errors.length === errs0, errors.slice(errs0));
};
// ---- links: the task view's links line (the "⇠ linked · mentions" control, its popover / sheet) and the reduced graph (steps are no nodes,
// "Steps" brings the selected node's steps in). A project with 300 steps is written into the database (seed-sql.mjs).
const linksPhase = async () => {
  phase = 'links';
  await send('Emulation.clearDeviceMetricsOverride');
  const older = (await api('GET', 'todo/tree?parent=0&limit=500')).rows.map((r) => r.id); // room under the plan's open-task limit
  if (older.length) await api('POST', 'todo/bulk', { ids: older, action: 'archive' });
  const mk = async (title, content) => { const r = await api('POST', 'todo', { title, status: 'publish', content: content || '' }); if (!r.id) throw new Error('no task made: ' + JSON.stringify(r).slice(0, 200)); return r.id; };
  const wl = (id, label) => `<a class="bp-wikilink" data-bp-link="${id}" data-bp-type="todo" href="#">${label}</a>`;
  const Big = await mk('LK Big Project', '<p>the project itself</p>');
  const Oth = await mk('LK Other Project');
  const lastBig = seedSql(`INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (${Big}, :uid, 'lk-big-project', 0, 0);
INSERT INTO post_kv (post_id, key, value) VALUES (${Big}, '_steps_import', '{"file":"ToDo.md","at":9999999999}');
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300) INSERT INTO posts (user_id, type, parent_id, title, content, status, menu_order, created_at, updated_at) SELECT :uid, 'todo', ${Big}, 'LK big step ' || i, '<p>resume — LK Big Project, step ' || i || '</p>', 'publish', i, 1, 1 FROM n`);
  const lastOth = seedSql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5) INSERT INTO posts (user_id, type, parent_id, title, content, status, menu_order, created_at, updated_at) SELECT :uid, 'todo', ${Oth}, 'LK other step ' || i, '', 'publish', i, 1, 1 FROM n`);
  const kidIds = async (pid) => { const r = await api('GET', 'todo/tree?parent=' + pid + '&limit=500'); return (r.rows || []).map((x) => x.id); };
  const bigSteps = await kidIds(Big), othSteps = await kidIds(Oth); // (a WITH ... INSERT reports no last id)
  check('links: seeded 300 steps under the project, 5 under the other', bigSteps.length === 300 && othSteps.length === 5, [bigSteps.length, othSteps.length, lastBig, lastOth]);
  const Linky = await mk('LK Linky task', `<p>part of ${wl(Big, 'LK Big Project')}</p>`);
  const L1 = await mk('LK linker one', `<p>see ${wl(Linky, 'LK Linky task')}</p>`), L2 = await mk('LK linker two', `<p>and ${wl(Linky, 'LK Linky task')}</p>`);
  for (let i = 1; i <= 3; i++) await mk('LK mention ' + i, `<p>talked about the LK Linky task, take ${i}, with a long enough sentence around it to need a snippet that wraps in the list</p>`);
  const Kid = await mk('LK Linky step', '<p>LK Linky task, my parent</p>'); await api('POST', 'todo/' + Kid + '/move', { parent: Linky }); // its own step: never a mention
  // 1. the task view: the parent line keeps its place, the control sits on it with the counts, nothing of the old panel is in the pane
  await api('POST', 'view', { type: 'todo', id: Linky }); await send('Page.navigate', { url: BASE + '/app/' });
  await waitFor(`${q('.bp-links-ctl')} && !${q('.bp-links-ctl')}.hidden`, 'the Links control', 12000); await settle(300);
  const l1 = await ev(`(function(){var c=document.querySelector('.bp-links-ctl');return {text:c.textContent,onParent:!!c.closest('.bp-links-parent'),parent:!!document.querySelector('.bp-links-parent .bp-links-pbtn'),pop:!!document.querySelector('.bp-links-pop'),inline:document.querySelectorAll('.td-body .bp-links-row').length,exp:c.getAttribute('aria-expanded')}})()`);
  check('links: the control reads "⇠ 2 linked · 3 mentions" on the parent line, closed, no list in the pane', l1.text === '⇠ 2 linked · 3 mentions' && l1.onParent && l1.parent && !l1.pop && l1.inline === 0 && l1.exp === 'false', l1);
  await shot('95-links-closed-desktop');
  await click('.bp-links-ctl'); await waitFor(`document.querySelectorAll('.bp-links-pop .bp-links-row').length === 5`, 'the popover rows', 5000); await settle(200);
  const l2 = await ev(`(function(){var p=document.querySelector('.bp-links-pop'),r=p.getBoundingClientRect(),c=document.querySelector('.bp-links-ctl').getBoundingClientRect();return {fit:p.getAttribute('data-fit'),l:r.left,r:r.right,t:r.top,b:r.bottom,ct:c.top,cb:c.bottom,w:innerWidth,h:innerHeight,titles:[].map.call(p.querySelectorAll('.bp-links-row .t'),function(x){return x.textContent}),exp:document.querySelector('.bp-links-ctl').getAttribute('aria-expanded'),same:!!document.getElementById('bp-todo-body')}})()`);
  check('links: on a wide pane it opens as a popover anchored to the control, inside the window, with the 2 links and 3 mentions', l2.fit === 'pop' && l2.l >= 0 && l2.r <= l2.w && l2.b <= l2.h && (Math.abs(l2.t - l2.cb) < 12 || Math.abs(l2.b - l2.ct) < 12) && l2.titles.length === 5 && l2.titles.filter((t) => /LK linker/.test(t)).length === 2 && l2.titles.filter((t) => /LK mention/.test(t)).length === 3 && l2.exp === 'true', l2);
  check('links: its own step is no mention', !l2.titles.some((t) => /LK Linky step/.test(t)), l2.titles);
  await shot('96-links-open-desktop');
  await ev(`window.__keep=document.getElementById('bp-todo-body');0`);
  await key('Escape', 'Escape'); await settle(200);
  const l3 = await ev(`({pop:!!document.querySelector('.bp-links-pop'),focus:document.activeElement===document.querySelector('.bp-links-ctl'),same:window.__keep===document.getElementById('bp-todo-body')})`);
  check('links: Esc closes it and gives the focus back to the control; the task view was not rebuilt', !l3.pop && l3.focus && l3.same, l3);
  await click('.bp-links-ctl'); await waitFor(q('.bp-links-pop .bp-links-row'), 'popover again', 5000);
  await ev(`document.querySelector('.bp-steps-h').dispatchEvent(new MouseEvent('mousedown',{bubbles:true}))`); await settle(200);
  check('links: a click outside closes it', !(await ev(`!!document.querySelector('.bp-links-pop')`)));
  // 2. a phone: the same list as a full-width sheet
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 760, deviceScaleFactor: 2, mobile: true }); await settle(600);
  await ev(`document.querySelector('.bp-links-ctl').scrollIntoView({block:'center'})`); await settle(200);
  await shot('97-links-closed-phone');
  await click('.bp-links-ctl'); await waitFor(`document.querySelectorAll('.bp-links-pop .bp-links-row').length === 5`, 'the sheet rows', 5000); await settle(300);
  const l4 = await ev(`(function(){var p=document.querySelector('.bp-links-pop'),r=p.getBoundingClientRect();return {fit:p.getAttribute('data-fit'),l:Math.round(r.left),r:Math.round(r.right),b:Math.round(r.bottom),w:innerWidth,h:innerHeight,sw:document.documentElement.scrollWidth}})()`);
  check('links: at 390 px it is a full-width sheet at the bottom, no sideways scroll', l4.fit === 'sheet' && l4.l === 0 && l4.r === l4.w && Math.abs(l4.b - l4.h) <= 1 && l4.sw <= l4.w, l4);
  await shot('98-links-open-phone');
  await key('Escape', 'Escape'); await settle(200);
  check('links: Esc closes the sheet too', !(await ev(`!!document.querySelector('.bp-links-pop')`)));
  await send('Emulation.clearDeviceMetricsOverride'); await settle(300);
  // 3. a task whose only mentions are its own steps (notes naming it): no control at all; the 300-step project counts none either
  const cBig = await api('GET', 'links/' + Big + '?lists=0');
  check('links: the project mentioned only by its own 300 steps counts no mention (its one link: LK Linky task)', cBig.counts && cBig.counts.mentions === 0 && cBig.counts.linked === 1, cBig.counts);
  const Solo = await mk('LK Solo task');
  for (let i = 1; i <= 3; i++) { const k = await mk('LK solo step ' + i, '<p>resume — LK Solo task, part ' + i + '</p>'); await api('POST', 'todo/' + k + '/move', { parent: Solo }); }
  await api('POST', 'view', { type: 'todo', id: Solo }); await send('Page.navigate', { url: BASE + '/app/' });
  await waitFor(q('.bp-links-parent'), 'the solo task\'s parent line', 12000); await settle(800);
  const cSolo = await api('GET', 'links/' + Solo + '?lists=0');
  check('links: a task whose only mentions are its own steps shows NO control', cSolo.counts.mentions === 0 && cSolo.counts.linked === 0 && !(await vis('.bp-links-ctl')) && (await vis('.bp-links-parent')), cSolo.counts);
  const cOth = await api('GET', 'links/' + Oth + '?lists=0');
  check('links: a task with nothing linking or mentioning it counts nothing', cOth.counts.linked === 0 && cOth.counts.mentions === 0, cOth.counts);
  // 3b. a journal day: the same control on a line of its own (no parent row), counts from the server
  const dayId = (await api('GET', 'today')).id;
  const dayLinker = await mk('LK day linker', `<p>on <a class="bp-wikilink" data-bp-link="${dayId}" data-bp-type="journal" href="#">today</a></p>`);
  const cDay = await api('GET', 'links/' + dayId + '?lists=0');
  await api('POST', 'view', { type: 'journal', id: dayId }); await send('Page.navigate', { url: BASE + '/app/' });
  await waitFor(`${q('.bp-links > .bp-links-ctl')} && !${q('.bp-links > .bp-links-ctl')}.hidden`, 'the journal day\'s Links control', 12000);
  const jd = await ev(`(function(){var c=document.querySelector('.bp-links > .bp-links-ctl');return {text:c.textContent,parent:!!document.querySelector('#bp-journal-body ~ .bp-links .bp-links-parent'),rows:document.querySelectorAll('.bp-links-row').length}})()`);
  const want = '⇠ ' + [cDay.counts.linked ? cDay.counts.linked + ' linked' : '', cDay.counts.mentions ? cDay.counts.mentions + (cDay.counts.mentions === 1 ? ' mention' : ' mentions') : ''].filter(Boolean).join(' · ');
  check('links: a journal day shows the same control (no parent row, no inline list), its counts from the server', cDay.counts.linked >= 1 && jd.text === want && !jd.parent && jd.rows === 0, { jd, counts: cDay.counts });
  await click('.bp-links > .bp-links-ctl'); await waitFor(q('.bp-links-pop .bp-links-row'), 'the day\'s popover', 5000);
  check('links: the day\'s popover lists the linking task', await ev(`[].some.call(document.querySelectorAll('.bp-links-pop .bp-links-row .t'),function(x){return /LK day linker/.test(x.textContent)})`));
  await key('Escape', 'Escape'); await settle(150);
  await api('POST', 'todo/bulk', { ids: [dayLinker], action: 'archive' });
  // 4. the graph: the reduced set; the project node shows its 300 steps as a count
  await api('POST', 'view', { type: 'graph', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' });
  await waitFor(`${q('.bp-graph')} && ${q('.bp-graph')}.hasAttribute('data-draw-ms')`, 'the graph drawn', 15000); await settle(400);
  const nodes = () => ev(`[].map.call(document.querySelectorAll('.bp-g-node'),function(g){var d=g.__data__;return {id:d.id,step:!!d.step,steps:d.steps||0,type:d.type,badge:(g.querySelector('.bp-g-stepn')||{}).textContent||''}})`);
  const g1 = await nodes();
  const gm = await ev(`({fetch:+document.querySelector('.bp-graph').getAttribute('data-fetch-ms'),draw:+document.querySelector('.bp-graph').getAttribute('data-draw-ms'),cnt:document.querySelector('.bp-graph-count').textContent})`);
  const route = await ev(`(async function(){var t=performance.now();var r=await fetch('/api/bp/v1/graph',{credentials:'same-origin',headers:{'X-WP-Nonce':window.BP_BOOT.nonce}});var j=await r.json();return {ms:Math.round(performance.now()-t),nodes:j.nodes.length,total:j.total}})()`);
  console.log('  links: graph first draw ' + gm.draw + ' ms (route + d3 ' + gm.fetch + ' ms), route alone ' + route.ms + ' ms, ' + route.nodes + ' nodes (' + gm.cnt + ')');
  const bigN = g1.find((n) => n.id === Big);
  check('links: the graph draws the reduced set: no step nodes, a small count (300 steps seeded)', g1.length > 0 && g1.length < 120 && !g1.some((n) => n.step || bigSteps.includes(n.id)), { n: g1.length, cnt: gm.cnt });
  check('links: the project node is a project and shows its 300 open steps', bigN && bigN.type === 'project' && bigN.steps === 300 && bigN.badge === '300', bigN);
  await shot('99-graph-default');
  // 5. Steps on + select the project: only its steps come in
  await ev(`(function(){var c=document.querySelector('.bp-graph-sw-steps input');c.checked=true;c.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  await ev(`(function(){var g=[].filter.call(document.querySelectorAll('.bp-g-node'),function(x){return x.__data__.id===${Big}})[0];g.dispatchEvent(new MouseEvent('click',{bubbles:true}))})()`);
  await waitFor(`${q('.bp-graph')}.getAttribute('data-focus')==='${Big}'`, 'the steps of the selected node', 8000); await settle(1200);
  const g2 = await nodes();
  const steps2 = g2.filter((n) => n.step);
  check('links: Steps on + the project selected adds exactly its 300 steps, none of another project\'s', steps2.length === 300 && steps2.every((n) => bigSteps.includes(n.id)) && !g2.some((n) => othSteps.includes(n.id)) && g2.length === g1.length + 300, { before: g1.length, after: g2.length, steps: steps2.length });
  check('links: the nodes drawn before are still there', g1.every((n) => g2.some((m) => m.id === n.id)));
  await ev(`document.querySelector('.bp-graph-fit').click()`); await settle(600);
  await shot('99b-graph-steps');
  // clearing the selection takes the steps out again; the switch stays on for the page's life
  await ev(`document.querySelector('.bp-graph-chip .chip-x').click()`);
  await waitFor(`${q('.bp-graph')}.getAttribute('data-focus')==='0'`, 'steps removed', 8000); await settle(300);
  check('links: no selection, no steps', (await nodes()).filter((n) => n.step).length === 0);
  await ev(`(function(){var c=document.querySelector('.bp-graph-sw-steps input');c.checked=false;c.dispatchEvent(new Event('change',{bubbles:true}))})()`);
};
// ---- tree: All tasks (the whole tree), the left bar's Recent | Tree, the task icons, one conversation per task, the folder-move dialog.
// What the throwaway server cannot make (a folder, a session fact, 300 tasks) is written into its database by dev/cal-e2e/seed-sql.mjs.
const seedSql = (sql) => Number(runNode('node', [(process.env.SRC_DIR || E2E_DIR) + '/seed-sql.mjs'], { env: { ...process.env, ROOT: process.cwd(), MAM_SECRETS: '/dev/null', MAM_DB: E2E_DIR + '/data/t.sqlite', SQL: sql }, encoding: 'utf8' }).trim().split('\n').pop());
// ---- settings: the category rail + one category (2026-12-21): every category opens with its rows,
// the rail's state words, Find a setting… (by name and by a word of a sentence, a result's control works, Esc restores), keys, the archives
// (empty, then a pack served by the test itself: the throwaway server has no workspace), a light theme, the phone layout.
const settingsPhase = async () => {
  phase = 'settings';
  await send('Emulation.clearDeviceMetricsOverride');
  await ev(`localStorage.removeItem('bp_theme_mode');localStorage.removeItem('bp_theme_light');localStorage.removeItem('bp_theme_dark')`);
  await api('POST', 'view', { type: 'journal', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-day-line'), 'journal for settings', 12000); await settle(600);
  await click('.bp-top .who'); await waitFor(q('.bp-stg-cat'), 'the settings rail'); await settle(400);
  await ev(`window.__fo='';document.addEventListener('focusout',function(e){if(!e.target.closest||!e.target.closest('.bp-stg-rail'))return;window.__fo+=(e.target.className)+' -> '+(e.relatedTarget?e.relatedTarget.className||e.relatedTarget.tagName:'-')+' @'+Math.round(performance.now())+' '+new Error().stack.split('\\n').slice(1,5).join(' / ')+' ;; '},true)`);
  const cats = await ev(`[].map.call(document.querySelectorAll('.bp-stg-cat'),function(b){return b.getAttribute('data-cat')})`);
  const want = await ev(`(function(){var B=BP_BOOT,a=['general','account'];if(B.billing&&B.billing.on&&!B.billing.exempt)a.push('subscription');if(B.memberChat||B.connect)a.push('claude');if(B.amazon)a.push('connections');a.push('data','keyboard','help');if((B.perms||[]).indexOf('admin')>=0)a.push('members');if((B.perms||[]).indexOf('admin')>=0||document.querySelector('[data-cat=site]'))a.push('site');return a})()`);
  check('settings: the rail lists the categories this member has, in order', cats.join() === want.join(), [cats, want]);
  check('settings: title, account and "Find a setting…" head the rail', (await txt('.bp-stg-title')) === 'Settings' && (await ev(`document.querySelector('.bp-stg-rail .bp-settings-who').textContent===BP_BOOT.user && document.querySelector('.bp-stg-find').placeholder==='Find a setting…'`)));
  check('settings: General opens first, with aria-current on its rail entry', await ev(`document.querySelector('.bp-stg-cat[aria-current=true]').getAttribute('data-cat')==='general' && !document.querySelector('.bp-stg-sec[data-cat=general]').hidden`));
  const railState = (id) => txt('#bp-stg-st-' + id);
  const theme = await ev(`(function(){var id=document.documentElement.getAttribute('data-bp-theme');return BP_BOOT.themes.filter(function(t){return t.id===id})[0].name})()`);
  check('settings: rail General = the real theme name', (await railState('general')) === theme + ' theme', [await railState('general'), theme]);
  const sec0 = await api('GET', 'account/security');
  await waitFor(`document.getElementById('bp-stg-st-account').textContent`, 'the account state');
  check('settings: rail Account = two-step as the server has it', (await railState('account')) === (sec0.twoStep ? 'Two-step on' : 'Two-step off'), [await railState('account'), sec0.twoStep]);
  check('settings: rail Keyboard = "N shortcuts"', /^\d+ shortcuts$/.test(await railState('keyboard')) && Number((await railState('keyboard')).split(' ')[0]) >= 17, await railState('keyboard'));
  await shot('73-settings-general');
  // every category: heading, one sentence, at least one row; only that section shows
  for (const c of cats) {
    await click(`.bp-stg-cat[data-cat=${c}]`); await settle(c === 'data' ? 700 : 250);
    const r = await ev(`(function(){var s=document.querySelector('.bp-stg-sec[data-cat=${c}]');if(!s)return null;var vis=[].filter.call(document.querySelectorAll('.bp-stg-sec'),function(x){return !x.hidden}).length;return {h:s.querySelector('.bp-stg-h').textContent,lead:s.querySelector('.bp-stg-lead').textContent,rows:[].filter.call(s.querySelectorAll('.bp-stg-row,.bp-stg-block,.bp-pa-empty'),function(x){return x.offsetParent}).length,vis:vis,cur:document.querySelector('.bp-stg-cat[aria-current=true]').getAttribute('data-cat'),caps:[].filter.call(s.querySelectorAll('.bp-stg-h,.bp-stg-gt,.bp-stg-name,.bp-sec-label'),function(x){var t=x.textContent;return t.length>3&&t===t.toUpperCase()&&/[A-Z]{4}/.test(t)}).map(function(x){return x.textContent})}})()`);
    check(`settings: ${c} opens alone with its heading, a sentence and its rows; no all-caps labels`, r && r.h && r.lead && r.rows > 0 && r.vis === 1 && r.cur === c && !r.caps.length, r);
  }
  await click('.bp-stg-cat[data-cat=account]'); await settle(300); await shot('74-settings-account');
  // the site's name (MAM_BRAND, BOOT.brand; a fresh install is botjuicer) is the name the texts say
  const BRAND_NOW = await ev(`String(BP_BOOT.brand||'').trim()||'botjuicer'`);
  check('settings: Account names the site by its own name: its sentence and Log out', await ev(`(function(){var B=${JSON.stringify(BRAND_NOW)},s=document.querySelector('.bp-stg-sec[data-cat=account]');return s.querySelector('.bp-stg-lead').textContent==='How you get into '+B+', and how you leave.'&&[].some.call(s.querySelectorAll('.bp-stg-desc'),function(d){return d.textContent.indexOf('Signs this browser out of '+B+'. ')===0})})()`), BRAND_NOW);
  await click('.bp-stg-cat[data-cat=help]'); await settle(300); await clickText('.bp-stg-sec[data-cat=help] .bp-ask-btn', 'Open'); await waitFor(q('.bp-faq'), 'the FAQ');
  check('settings: the FAQ asks "What is <the site\'s name>?"', (await ev(`document.querySelector('.bp-faq .bp-faq-q').textContent`)) === 'What is ' + BRAND_NOW + '?', BRAND_NOW);
  await shot('brand-faq'); await click('.bp-faq .bp-modal-x'); await settle(150);
  await click('.bp-stg-cat[data-cat=keyboard]'); await settle(300); await shot('75-settings-keyboard');
  check('settings: Account has Log out and the danger-outlined Delete account last', await ev(`(function(){var s=document.querySelector('.bp-stg-sec[data-cat=account]'),b=[].slice.call(s.querySelectorAll('.bp-stg-ctl .bp-ask-btn'));var l=b[b.length-1];return /Delete account/.test(l.textContent)&&l.classList.contains('bp-stg-danger')&&getComputedStyle(l).color!==getComputedStyle(b[0]).color&&b.some(function(x){return x.textContent==='Log out'})})()`));
  // keep DOM that stays: General's section is the same node after a switch, and its rows are not asked for again
  const asks = () => netLog.filter((l) => /\/todo\/move-ask$/.test(l) && /^GET /.test(l)).length;
  await ev(`window.__stgGen=document.querySelector('.bp-stg-sec[data-cat=general]')`); const a0 = asks();
  await click('.bp-stg-cat[data-cat=account]'); await settle(200); await click('.bp-stg-cat[data-cat=general]'); await settle(400);
  check('settings: switching back shows the same General section, nothing fetched again', (await ev(`window.__stgGen===document.querySelector('.bp-stg-sec[data-cat=general]')&&!window.__stgGen.hidden`)) && asks() === a0, [asks(), a0]);
  // keyboard: arrows in the rail; / focuses the find
  const arrow = async (k, vk) => { for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: k, code: k, windowsVirtualKeyCode: vk }); await settle(300); };
  const onGen = `document.activeElement&&document.activeElement.getAttribute('data-cat')==='general'`;
  await ev(`document.querySelector('.bp-stg-cat[data-cat=general]').focus()`); await waitFor(onGen, 'the rail entry has the focus'); await settle(150);
  if (!(await ev(onGen))) { console.log('   (the focus left the rail entry before the key; focusout log:', await ev('window.__fo'), ')'); await ev(`document.querySelector('.bp-stg-cat[data-cat=general]').focus()`); } // seen in 2 of 7 runs, never with the logger on
  await arrow('ArrowDown', 40);
  check('settings: ArrowDown moves to Account and opens it', await ev(`document.activeElement.getAttribute('data-cat')==='account'&&document.querySelector('.bp-stg-cat[aria-current=true]').getAttribute('data-cat')==='account'&&!document.querySelector('.bp-stg-sec[data-cat=account]').hidden`), await ev(`[document.activeElement.className, document.activeElement.getAttribute('data-cat'), document.querySelector('.bp-stg-cat[aria-current=true]').getAttribute('data-cat'), window.__fo]`));
  await arrow('ArrowUp', 38);
  check('settings: ArrowUp goes back to General', await ev(`document.activeElement.getAttribute('data-cat')==='general'`));
  await key('/', 'Slash', '/'); await settle(200);
  check('settings: / focuses "Find a setting…" and types nothing', await ev(`document.activeElement===document.querySelector('.bp-stg-find')&&document.activeElement.value===''`));
  // find by a setting's name
  await typeText('ask before'); await settle(300);
  const f1 = await ev(`(function(){var rows=[].filter.call(document.querySelectorAll('.bp-stg-row'),function(r){return r.offsetParent});return {rows:rows.map(function(r){return r.querySelector('.bp-stg-name').textContent}),secs:[].filter.call(document.querySelectorAll('.bp-stg-sec'),function(s){return !s.hidden}).map(function(s){return s.getAttribute('data-cat')}),searching:document.querySelector('.bp-stg').classList.contains('searching')}})()`);
  check('settings: find "ask before" shows the one row, under General', f1.searching && f1.rows.join() === 'Ask before moving files' && f1.secs.join() === 'general', f1);
  // the result's control works in place
  const ask0 = (await api('GET', 'todo/move-ask')).ask;
  await clickText('.bp-moveask-row button', ask0 ? 'Off' : 'On'); await settle(500);
  check('settings: the found row\'s switch works in place', (await api('GET', 'todo/move-ask')).ask === !ask0);
  await clickText('.bp-moveask-row button', ask0 ? 'On' : 'Off'); await settle(400);
  // find by a word of a sentence, in another category
  await ev(`(function(){var f=document.querySelector('.bp-stg-find');f.focus();f.value='';f.dispatchEvent(new Event('input'))})()`);
  await typeText('workflowy'); await settle(400);
  const f2 = await ev(`(function(){return {rows:[].filter.call(document.querySelectorAll('.bp-stg-row'),function(r){return r.offsetParent}).map(function(r){return r.querySelector('.bp-stg-name').textContent}),heads:[].filter.call(document.querySelectorAll('.bp-stg-sec'),function(s){return !s.hidden}).map(function(s){return s.querySelector('.bp-stg-h').textContent})}})()`);
  check('settings: find "workflowy" (a word of a sentence) shows Import an outline, under Your data', f2.rows.join() === 'Import an outline' && f2.heads.join() === 'Your data', f2);
  await ev(`(function(){var f=document.querySelector('.bp-stg-find');f.value='';f.dispatchEvent(new Event('input'))})()`); await typeText('task'); await settle(400);
  check('settings: find "task" lists rows of several categories, each under its heading', (await ev(`[].filter.call(document.querySelectorAll('.bp-stg-sec'),function(s){return !s.hidden}).length`)) >= 2);
  await shot('76-settings-search');
  await ev(`(function(){var f=document.querySelector('.bp-stg-find');f.value='';f.dispatchEvent(new Event('input'))})()`); await typeText('zzqx'); await settle(300);
  check('settings: no match = one plain line', /^No setting matches/.test(await txt('.bp-stg-none')) && (await vis('.bp-stg-none')));
  await key('Escape', 'Escape'); await settle(300);
  check('settings: Esc clears the find and the category that was open (General) is back; Settings stays', await ev(`document.querySelector('.bp-stg-find').value===''&&!document.querySelector('.bp-stg').classList.contains('searching')&&!document.querySelector('.bp-stg-sec[data-cat=general]').hidden&&[].filter.call(document.querySelectorAll('.bp-stg-sec'),function(s){return !s.hidden}).length===1&&!!document.querySelector('.bp-stg-row .bp-moveask-lab').offsetParent`));
  await ev(`(function(){var f=document.querySelector('.bp-stg-find');f.focus();f.value='zzqx';f.dispatchEvent(new Event('input'));document.querySelector('.bp-stg-cat[data-cat=keyboard]').click()})()`); await settle(300);
  check('settings: a rail click during a find clears it and opens that category', await ev(`document.querySelector('.bp-stg-find').value===''&&!document.querySelector('.bp-stg-sec[data-cat=keyboard]').hidden`));
  // the theme: a light palette; the rail says its name
  await click('.bp-stg-cat[data-cat=general]'); await settle(200);
  await clickText('.bp-stg-segb', 'Light'); await settle(200);
  await ev(`[].filter.call(document.querySelectorAll('.bp-stg-sw'),function(b){return b.title==='Paper'})[0].click()`); await settle(400);
  check('settings: Light + Paper applies the palette and the rail says "Paper theme"', (await ev(`document.documentElement.getAttribute('data-bp-theme')`)) === 'paper' && (await railState('general')) === 'Paper theme' && await ev(`document.querySelector('.bp-stg-sw[title=Paper]').classList.contains('on')`), await railState('general'));
  await shot('77-settings-light-general');
  await click('.bp-stg-cat[data-cat=account]'); await settle(300); await shot('78-settings-light-account');
  // archives: empty (no workspace here), then one pack the test serves itself through CDP Fetch
  await click('.bp-stg-cat[data-cat=data]'); for (let i = 0; i < 100 && !(await ev(`!!(document.querySelector('#bp-proj-archives .bp-pa-empty')&&!/Loading/.test(document.querySelector('#bp-proj-archives').textContent))`)); i++) await sleep(30);
  check('settings: Project archives, empty: one plain line, rail Your data has no count', /^No archived projects\./.test(await txt('#bp-proj-archives .bp-pa-empty')) && (await railState('data')) === '', await txt('#bp-proj-archives'));
  // the page is told this account has a workspace (the list is not asked for without one), and the test answers the list
  let packs = [{ name: 'demo-site-20261220-101500.tar.gz', project: 'demo-site', mtime: Math.floor(Date.now() / 1000) - 86400, size: 3 * 1048576 + 300000, state: 'ready' }]; const posted = [];
  fetchHook = async (p) => {
    const u = p.request.url, m = p.request.method;
    if (m === 'POST') posted.push(u.replace(/^.*\/bp\/v1\//, '') + ' ' + (p.request.postData || ''));
    if (m === 'POST' && /archives\/delete$/.test(u)) packs = [];
    const body = m === 'GET' ? { ok: true, archives: packs, notices: [], changed: false } : { ok: true };
    await send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(body)).toString('base64') });
  };
  await send('Fetch.enable', { patterns: [{ urlPattern: '*/bp/v1/projects/archives*', requestStage: 'Request' }] });
  const wsScript = (await send('Page.addScriptToEvaluateOnNewDocument', { source: HAS_WORKSPACE })).identifier;
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-stg-cat'), 'settings after reload (archives)', 12000);
  await click('.bp-stg-cat[data-cat=data]'); await waitFor(q('#bp-proj-archives .bp-pa-row'), 'an archive row', 8000); await settle(300);
  const pr = await ev(`(function(){var r=document.querySelector('#bp-proj-archives .bp-pa-row');return {name:r.querySelector('.bp-stg-name').textContent,desc:r.querySelector('.bp-stg-desc').textContent,btns:[].map.call(r.querySelectorAll('.bp-stg-ctl button'),function(b){return b.textContent}).join('|'),danger:r.querySelector('.bp-stg-danger').textContent,state:document.getElementById('bp-stg-st-data').textContent}})()`);
  check('settings: an archive row: name, date and size, Restore | Download | Delete (danger); rail "1 archived"', pr.name === 'demo-site' && /3\.3 MB/.test(pr.desc) && pr.btns === 'Restore|Download|Delete' && pr.danger === 'Delete' && pr.state === '1 archived', pr);
  await shot('79-settings-archives');
  await clickText('#bp-proj-archives button', 'Delete'); await waitFor(q('.bp-modal-ov'), 'the delete confirm');
  check('settings: Delete asks first, saying the pack cannot be brought back', /cannot be restored/.test(await txt('.bp-modal-ov')) && !posted.some((x) => /delete/.test(x)));
  await clickText('.bp-modal-ov button', 'Delete'); await settle(900);
  check('settings: confirmed, the delete is sent and the list is empty again', posted.some((x) => /^projects\/archives\/delete .*demo-site/.test(x)) && /^No archived projects/.test(await txt('#bp-proj-archives .bp-pa-empty')) && (await railState('data')) === '', posted);
  await send('Fetch.disable'); fetchHook = null; await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: wsScript });
  for (let i = errors.length - 1; i >= 0; i--) if (/^\[settings\] log: Failed to load resource: the server responded with a status of 403 \(Forbidden\) \S+\/api\/bp\/v1\/(claude\/usage|claw\/sessions)$/.test(errors[i])) errors.splice(i, 1); // the two requests a page with a workspace makes at its start: refused here, there is none
  await ev(`localStorage.removeItem('bp_theme_mode');localStorage.removeItem('bp_theme_light')`);
  // the phone: one collapsible list with the state words; a category opens under its entry; nothing scrolls sideways
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-stg.narrow'), 'narrow settings', 12000); await settle(700);
  const ph = await ev(`(function(){var wide=[].filter.call(document.querySelectorAll('.bp-stg *'),function(e){var r=e.getBoundingClientRect();return r.width>0&&e.offsetParent&&r.right>innerWidth+1}).map(function(e){return e.className+':'+Math.round(e.getBoundingClientRect().right)}).join();return {open:[].filter.call(document.querySelectorAll('.bp-stg-sec'),function(s){return !s.hidden}).length,exp:[].map.call(document.querySelectorAll('.bp-stg-cat'),function(b){return b.getAttribute('aria-expanded')}).join(),states:document.getElementById('bp-stg-st-keyboard').textContent,main:!!document.querySelector('.bp-stg-main').offsetParent,sw:document.documentElement.scrollWidth,iw:innerWidth,wide:wide}})()`);
  check('settings: phone: one list, all closed, state words shown, no second column, no sideways scroll', ph.open === 0 && !/true/.test(ph.exp) && /shortcuts$/.test(ph.states) && !ph.main && ph.sw <= ph.iw && !ph.wide, ph);
  await shot('80-settings-phone');
  await click('.bp-stg-cat[data-cat=account]'); await settle(500);
  const ph2 = await ev(`(function(){var li=document.querySelector('.bp-stg-cat[data-cat=account]').parentNode,s=li.querySelector('.bp-stg-sec');var wide=[].filter.call(document.querySelectorAll('.bp-stg *'),function(e){var r=e.getBoundingClientRect();return r.width>0&&e.offsetParent&&r.right>innerWidth+1}).map(function(e){return e.className+':'+Math.round(e.getBoundingClientRect().right)}).join();return {under:!!s&&!s.hidden,exp:li.firstChild.getAttribute('aria-expanded'),rows:s?[].filter.call(s.querySelectorAll('.bp-stg-row'),function(r){return r.offsetParent}).length:0,sw:document.documentElement.scrollWidth,iw:innerWidth,wide:wide}})()`);
  check('settings: phone: Account opens under its entry (aria-expanded), its rows fit the width', ph2.under && ph2.exp === 'true' && ph2.rows >= 3 && ph2.sw <= ph2.iw && !ph2.wide, ph2);
  await shot('81-settings-phone-account');
  await click('.bp-stg-cat[data-cat=account]'); await settle(300);
  check('settings: phone: a second tap closes it', await ev(`document.querySelector('.bp-stg-sec[data-cat=account]').hidden`));
  await send('Emulation.clearDeviceMetricsOverride'); await settle(300);
  await api('POST', 'view', { type: 'journal', id: 0 });
};
const treePhase = async () => {
  phase = 'tree';
  await send('Emulation.clearDeviceMetricsOverride');
  // the phases before left many open tasks at the top: archived first, so the plan's limit of open tasks leaves room for these
  const older = (await api('GET', 'todo/tree?parent=0&limit=500')).rows.map((r) => r.id);
  if (older.length) await api('POST', 'todo/bulk', { ids: older, action: 'archive' });
  const mk = async (title, parent) => { const r = await api('POST', 'todo', { title, status: 'publish' }); if (!r.id) throw new Error('no task made: ' + JSON.stringify(r).slice(0, 200)); if (parent) await api('POST', 'todo/' + r.id + '/move', { parent }); return r.id; };
  const L = await mk('TT Life'), D1 = await mk('TT daw', L), S1 = await mk('TT pick', D1), S2 = await mk('TT bruschetta', D1), S3 = await mk('TT third', D1);
  const R1 = await mk('TT renew'), R2 = await mk('TT ideas');
  const Fin = await mk('TT finished'); await api('POST', 'todo/bulk', { ids: [Fin], action: 'finish' });
  const Arc = await mk('TT shelved'); await api('POST', 'todo/bulk', { ids: [Arc], action: 'archive' });
  const Pl = await mk('TT planned'); await api('POST', 'todo/bulk', { ids: [Pl], action: 'day', date: ymd(plus(2)) });
  const Bk = await mk('TT backlog'); await api('POST', 'todo/bulk', { ids: [Bk], action: 'day', date: ymd(plus(-2)) });
  const Ip = await mk('TT today'); await api('POST', 'todo/bulk', { ids: [Ip], action: 'day', date: TODAY });
  const Pr = await mk('TT project'), Fo = await mk('TT with files');
  seedSql(`INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (${Pr}, :uid, 'tt-project', 0, 0);
INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (${Fo}, :uid, 'tt-with-files', 0, 0);
INSERT INTO post_kv (post_id, key, value) VALUES (${Pr}, '_had_session', '1')`);
  const Big = await mk('TT big');
  const many = []; for (let i = 1; i <= 300; i++) many.push(`INSERT INTO posts (user_id, type, parent_id, title, content, status, menu_order, created_at, updated_at) VALUES (:uid, 'todo', ${Big}, 'TT row ${String(i).padStart(3, '0')}', '', 'publish', ${i}, 0, 0)`);
  seedSql(many.join(';\n'));
  const rowJS = (title) => `[].slice.call(document.querySelectorAll('#bp-at .bp-at-row')).filter(function(r){return r.querySelector('.bp-at-title').textContent===${JSON.stringify(title)}})[0]`;
  const titlesIn = async (pid, f) => (await api('GET', 'todo/tree?parent=' + pid + (f ? '&filter=' + f : '') + '&limit=500')).rows.map((r) => r.title);
  const sel = (title) => ev(`(function(){var r=${rowJS(title)};if(!r)return false;r.click();return true})()`);
  const kd = async (k, mods) => { const vk = { ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, F2: 113, Enter: 13, Escape: 27, ' ': 32, Delete: 46 }[k]; await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code: k === ' ' ? 'Space' : k, modifiers: mods || 0, windowsVirtualKeyCode: vk }); if (k === ' ') await send('Input.dispatchKeyEvent', { type: 'char', text: ' ' }); await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: k === ' ' ? 'Space' : k, modifiers: mods || 0, windowsVirtualKeyCode: vk }); await settle(250); };
  const mouse = (type, x, y) => send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'mouse' });
  const openAll = async () => { await api('POST', 'view', { type: 'journal', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-tall') + '&&' + q('#bp-day-line'), 'the ⤢ All button and the journal', 12000); await settle(300); await ev(`localStorage.setItem('bp_at_filters','["open"]')`); await click('.bp-tall');
    for (let i = 0; i < 40 && !(await ev(`!!document.querySelector('#bp-at .bp-at-row')`)); i++) { await sleep(150); if (i === 20) await click('.bp-tall'); } // a boot still drawing its first view may replace a very early click once
    await waitFor(q('#bp-at .bp-at-row'), 'All tasks rows', 6000); await settle(400); };
  // 1. All tasks from the left bar, children on expand
  await openAll();
  const firstMs = await ev('window.__atFirstMs');
  check('tree: ⤢ All opens All tasks in the pane (not a modal) with the header of the picture', (await txt('#bp-top-title')).trim() === 'All tasks' && !(await ev(`!!document.querySelector('.bp-modal-ov')`)) && (await ev(`[].map.call(document.querySelectorAll('.bp-at-hc'),function(h){return h.textContent}).join('|')`)) === '|Task|State|Day|Files|');
  const topNow = await titlesIn(0);
  check('tree: the top level is listed in the server\'s order', JSON.stringify(await ev(`[].map.call(document.querySelectorAll('#bp-at .bp-at-row'),function(r){return r.querySelector('.bp-at-title').textContent})`)) === JSON.stringify(topNow));
  const nTree = () => netLog.filter((u) => /todo\/tree\?parent=/.test(u)).length;
  let n0 = nTree();
  await ev(`${rowJS('TT Life')}.querySelector('.bp-at-car').click()`); await waitFor(`${rowJS('TT daw')}`, 'TT daw after expand', 5000);
  check('tree: expanding a row loads its children (one request) and shows them indented', nTree() === n0 + 1 && await ev(`${rowJS('TT daw')}.getAttribute('data-depth')`) === '1');
  await ev(`${rowJS('TT daw')}.querySelector('.bp-at-car').click()`); await waitFor(`${rowJS('TT pick')}`, 'TT pick', 5000);
  await shot('tree-1-all-tasks');
  // 2. the icons: one shape per state, distinct
  const shapes = await ev(`(function(){var o={};[].forEach.call(document.querySelectorAll('#bp-at .bp-at-row .bp-ti'),function(i){if(i.getAttribute('data-kind')==='task')o[i.getAttribute('data-state')]=i.getAttribute('data-shape')});return o})()`);
  const shapeList = Object.values(shapes);
  check('tree: plain tasks show a distinct shape per state (new, planned, in progress, backlog)', ['new', 'planned', 'in_progress', 'backlog'].every((k) => shapes[k]) && new Set(shapeList).size === shapeList.length, shapes);
  check('tree: a project shows the project icon; a task with a folder that is not a project the "has files" mark', await ev(`${rowJS('TT project')}.querySelector('.bp-ti').getAttribute('data-kind')`) === 'project' && await ev(`${rowJS('TT with files')}.querySelector('.bp-ti').getAttribute('data-files')`) === '1' && await ev(`${rowJS('TT project')}.querySelector('.bp-at-gear').hidden === false && ${rowJS('TT renew')}.querySelector('.bp-at-gear').hidden === true`));
  // 3. filters
  await clickText('.bp-at-chip', 'Finished'); await waitFor(`${rowJS('TT finished')}`, 'the finished one', 5000);
  check('tree: Finished adds the finished tasks (the chips are toggles)', await ev(`!!${rowJS('TT finished')} && !!${rowJS('TT renew')}`));
  await clickText('.bp-at-chip', 'Open'); await settle(600);
  check('tree: Finished alone: the open ones leave, the finished one stays, its state Done with the done shape', await ev(`!${rowJS('TT renew')} && ${rowJS('TT finished')}.querySelector('.bp-at-stl').textContent==='Done' && ${rowJS('TT finished')}.querySelector('.bp-ti').getAttribute('data-shape')==='check'`));
  await clickText('.bp-at-chip', 'Archived'); await clickText('.bp-at-chip', 'Finished'); await waitFor(`${rowJS('TT shelved')}`, 'the archived one', 5000);
  check('tree: Archived lists the archived task (box shape) and not the finished one', await ev(`${rowJS('TT shelved')}.querySelector('.bp-ti').getAttribute('data-shape')==='box' && !${rowJS('TT finished')}`));
  await clickText('.bp-at-chip', 'With files'); await clickText('.bp-at-chip', 'Archived'); await waitFor(`${rowJS('TT with files')}`, 'with files', 5000);
  check('tree: With files lists the tasks with a folder and their path', await ev(`!!${rowJS('TT project')} && ${rowJS('TT with files')}.querySelector('.bp-at-files').textContent==='tt-with-files' && !${rowJS('TT renew')}`));
  await clickText('.bp-at-chip', 'Open'); await clickText('.bp-at-chip', 'With files'); await waitFor(`${rowJS('TT renew')}`, 'open again', 5000);
  // 4. find
  await ev(`document.querySelector('.bp-at-find').focus()`); await typeText('bruschetta'); await waitFor(`${rowJS('TT bruschetta')}&&${rowJS('TT bruschetta')}.querySelector('.bp-at-path').textContent`, 'a find match', 5000);
  check('tree: Find lists the match with the tasks above it', (await ev(`${rowJS('TT bruschetta')}.querySelector('.bp-at-path').textContent`)) === 'TT Life › TT daw › ' && (await ev(`document.querySelectorAll('#bp-at .bp-at-row').length`)) === 1);
  await ev(`(function(){var f=document.querySelector('.bp-at-find');f.focus()})()`); await key('Escape', 'Escape'); await settle(400);
  check('tree: Esc in the find brings the tree back', await ev(`!!${rowJS('TT renew')} && !!${rowJS('TT pick')}`));
  // 5. rename in place: F2 + Enter saves, Esc cancels, double-click too
  await sel('TT renew'); await kd('F2'); await waitFor(q('.bp-at-rename'), 'the rename box', 3000);
  await ev(`(function(){var i=document.querySelector('.bp-at-rename');i.value='';})()`); await typeText('TT renew the domain'); await kd('Enter'); await settle(600);
  check('tree: F2 then Enter renames in place (stored)', (await api('GET', 'todo/' + R1 + '/well')).todo.title === 'TT renew the domain' && await ev(`!!${rowJS('TT renew the domain')}`));
  await ev(`(function(){var r=${rowJS('TT ideas')};r.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))})()`); await waitFor(q('.bp-at-rename'), 'rename by double-click', 3000);
  await typeText(' nope'); await kd('Escape'); await settle(400);
  check('tree: double-click opens the rename box, Esc cancels', (await api('GET', 'todo/' + R2 + '/well')).todo.title === 'TT ideas' && await ev(`!document.querySelector('.bp-at-rename') && !!${rowJS('TT ideas')}`));
  // 6. keyboard move, checked after a reload
  await sel('TT pick'); await kd('ArrowDown', 1); await settle(500);
  const moveMs = await ev('window.__atMoveMs');
  await openAll(); await ev(`${rowJS('TT Life')}.querySelector('.bp-at-car').click()`); await waitFor(`${rowJS('TT daw')}`, 'daw', 4000); await ev(`${rowJS('TT daw')}.querySelector('.bp-at-car').click()`); await waitFor(`${rowJS('TT pick')}`, 'pick', 4000);
  check('tree: Alt+↓ moves a row down among its siblings (after a reload)', JSON.stringify(await titlesIn(D1)) === JSON.stringify(['TT bruschetta', 'TT pick', 'TT third']), await titlesIn(D1));
  await sel('TT third'); await kd('ArrowRight', 1); await settle(600);
  check('tree: Alt+→ re-parents under the row above (the last child)', JSON.stringify(await titlesIn(S1)) === JSON.stringify(['TT third']));
  await sel('TT third'); await kd('ArrowLeft', 1); await settle(600);
  check('tree: Alt+← moves it out again, after its former parent', JSON.stringify(await titlesIn(D1)) === JSON.stringify(['TT bruschetta', 'TT pick', 'TT third']));
  // 7. drag: TT bruschetta below TT third
  const box = (title, part) => ev(`(function(){var r=${rowJS(title)};var e=${JSON.stringify(part)}==='title'?r.querySelector('.bp-at-title'):r.querySelector('.bp-at-state');var b=e.getBoundingClientRect();return {x:b.left+4,y:b.top+b.height/2,t:r.getBoundingClientRect().top,b:r.getBoundingClientRect().bottom}})()`);
  let a0 = await box('TT bruschetta', 'state'), b0 = await box('TT third', 'state');
  await mouse('mousePressed', a0.x, a0.y); await mouse('mouseMoved', a0.x, a0.y + 8); await mouse('mouseMoved', b0.x, b0.b - 3);
  const lineShown = await ev(`!!document.querySelector('.bp-at-dropline') && !document.querySelector('.bp-at-dropline').hidden && document.querySelector('.bp-at-dropline').getAttribute('data-depth')==='2'`);
  await shot('tree-2-drag');
  await mouse('mouseReleased', b0.x, b0.b - 3); await settle(800);
  await openAll(); await ev(`${rowJS('TT Life')}.querySelector('.bp-at-car').click()`); await waitFor(`${rowJS('TT daw')}`, 'daw', 4000); await ev(`${rowJS('TT daw')}.querySelector('.bp-at-car').click()`); await waitFor(`${rowJS('TT pick')}`, 'pick', 4000);
  check('tree: a drag shows the insertion line at the row\'s level and moves the row (after a reload)', lineShown && JSON.stringify(await titlesIn(D1)) === JSON.stringify(['TT pick', 'TT third', 'TT bruschetta']), [lineShown, await titlesIn(D1)]);
  // a drag that took no files along is undone with one click: TT pick below TT bruschetta, then the toast's Undo
  const du0 = await box('TT pick', 'state'), du1 = await box('TT bruschetta', 'state');
  await mouse('mousePressed', du0.x, du0.y); await mouse('mouseMoved', du0.x, du0.y + 8); await mouse('mouseMoved', du1.x, du1.b - 3); await mouse('mouseReleased', du1.x, du1.b - 3);
  await waitFor(q('.toast-undo'), 'the undo toast after a drag', 5000); await settle(500);
  const duMoved = await titlesIn(D1), duToast = await ev(`(function(){var m=document.querySelector('.toast-undo .toast-msg');return m?m.textContent:''})()`);
  await click('.toast-undo .toast-act'); await settle(1500);
  const duBack = await titlesIn(D1), duDom = await ev(`[].map.call(document.querySelectorAll('.bp-at-row .bp-at-title'),function(e){return e.textContent.trim()}).filter(function(t){return /^TT (pick|third|bruschetta)$/.test(t)}).join(',')`);
  check('tree undo: a drag shows "Task moved" with Undo, and Undo puts the row back (server and page)', JSON.stringify(duMoved) === JSON.stringify(['TT third', 'TT bruschetta', 'TT pick']) && /Task moved/.test(duToast) && JSON.stringify(duBack) === JSON.stringify(['TT pick', 'TT third', 'TT bruschetta']) && duDom === 'TT pick,TT third,TT bruschetta', { duMoved, duToast, duBack, duDom });
  await openAll(); await ev(`${rowJS('TT Life')}.querySelector('.bp-at-car').click()`); await waitFor(`${rowJS('TT daw')}`, 'daw', 4000); await ev(`${rowJS('TT daw')}.querySelector('.bp-at-car').click()`); await waitFor(`${rowJS('TT pick')}`, 'pick', 4000);
  // drag into: TT ideas onto the middle of TT renew the domain's title = a child of it
  a0 = await box('TT ideas', 'state'); const into = await ev(`(function(){var t=${rowJS('TT renew the domain')}.querySelector('.bp-at-title').getBoundingClientRect();return {x:t.left+t.width*0.6,y:t.top+t.height/2}})()`);
  await mouse('mousePressed', a0.x, a0.y); await mouse('mouseMoved', a0.x, a0.y + 8); await mouse('mouseMoved', into.x, into.y); await mouse('mouseReleased', into.x, into.y); await settle(800);
  check('tree: dropping on the middle of a row re-parents into it', JSON.stringify(await titlesIn(R1)) === JSON.stringify(['TT ideas']));
  // 8. multi-select and the bulk bar
  await sel('TT renew the domain'); await kd(' ');
  await ev(`${rowJS('TT backlog')}.querySelector('.bp-at-cb').click()`); await settle(200);
  check('tree: Space and the checkbox tick rows; the bar says "2 selected" with its five actions', (await txt('.bp-at-bulk-n')) === '2 selected' && (await ev(`[].map.call(document.querySelectorAll('.bp-at-bulk-btn'),function(b){return b.textContent}).join('|')`)) === 'Move to…|Set day|Finish|Archive|Delete');
  await shot('tree-3-bulk');
  await clickText('.bp-at-bulk-btn', 'Move to…'); await waitFor(q('.bp-at-pick-find'), 'the move picker', 4000);
  await typeText('TT Life'); await waitFor(`[].some.call(document.querySelectorAll('.bp-at-pick-t'),function(t){return t.textContent==='TT Life'})`, 'the picker finds TT Life', 4000);
  await ev(`[].filter.call(document.querySelectorAll('.bp-at-pick-row'),function(b){return b.querySelector('.bp-at-pick-t').textContent==='TT Life'})[0].click()`); await settle(900);
  check('tree: bulk Move to… puts both under the chosen task (all in one request)', (await titlesIn(L)).includes('TT renew the domain') && (await titlesIn(L)).includes('TT backlog') && netLog.filter((u) => /todo\/bulk/.test(u)).length >= 1);
  const tickRows = async (ts) => { for (const t of ts) await ev(`${rowJS(t)}.querySelector('.bp-at-cb').click()`); await settle(200); };
  await waitFor(`${rowJS('TT backlog')}`, 'moved rows in view', 4000);
  await tickRows(['TT backlog']); await clickText('.bp-at-bulk-btn', 'Finish'); await settle(900);
  check('tree: bulk Finish', (await api('GET', 'todo/' + Bk + '/well')).todo.state === 'done' && !(await ev(`!!${rowJS('TT backlog')}`)));
  await tickRows(['TT renew the domain']); await clickText('.bp-at-bulk-btn', 'Archive'); await settle(900);
  check('tree: bulk Archive', (await api('GET', 'todo/' + R1 + '/well')).todo.state === 'archived');
  await tickRows(['TT planned']); await clickText('.bp-at-bulk-btn', 'Delete'); await settle(900);
  check('tree: bulk Delete puts it in the trash, no question asked', (await api('GET', 'todo/' + Pl + '/well')).todo.status === 'trash' && !(await ev(`!!${rowJS('TT planned')}`)));
  await sel('TT today'); await kd('Delete'); await settle(900);
  check('tree: the Delete key trashes the selected row', (await api('GET', 'todo/' + Ip + '/well')).todo.status === 'trash');
  // 8b. Undo of the bar's actions and the Delete key: the toast with a count, Undo puts every row back (checked after a reload), Ctrl+Z too
  const UB = await mk('TU box'), Ua = await mk('TU a', UB), Up = await mk('TU parent', UB), Uk1 = await mk('TU kid 1', Up), Uk2 = await mk('TU kid 2', Up), Ub = await mk('TU b', UB), Uc = await mk('TU c', UB);
  await api('POST', 'todo/' + Uc + '/task', { date: ymd(plus(-3)) });
  const boxWas = ['TU a', 'TU parent', 'TU b', 'TU c'], kidsWas = ['TU kid 1', 'TU kid 2'];
  const openBox = async () => { await openAll(); await ev(`${rowJS('TU box')}.querySelector('.bp-at-car').click()`); await waitFor(`${rowJS('TU parent')}`, 'TU parent', 5000); await ev(`${rowJS('TU parent')}.querySelector('.bp-at-car').click()`); await waitFor(`${rowJS('TU kid 1')}`, 'TU kid 1', 5000); };
  const toastMsg = () => ev(`(function(){var t=document.querySelector('.toast-undo');return t?t.querySelector('.toast-msg').textContent+'|'+t.querySelector('.toast-act').textContent:''})()`);
  const undoClick = async () => { const n = await ev('window.__atUndone||0'); await click('.toast-undo .toast-act'); await waitFor(`(window.__atUndone||0)>${n}`, 'the undo done', 5000); await settle(300); };
  const allBack = async () => JSON.stringify(await titlesIn(UB)) === JSON.stringify(boxWas) && JSON.stringify(await titlesIn(Up)) === JSON.stringify(kidsWas);
  const domBack = async () => { await openBox(); return JSON.stringify(await ev(`[].map.call(document.querySelectorAll('#bp-at .bp-at-row'),function(r){return r.querySelector('.bp-at-title').textContent}).filter(function(t){return /^TU /.test(t)})`)) === JSON.stringify(['TU box', 'TU a', 'TU parent', 'TU kid 1', 'TU kid 2', 'TU b', 'TU c']); };
  const checkedTitles = () => ev(`[].map.call(document.querySelectorAll('#bp-at .bp-at-row.checked'),function(r){return r.querySelector('.bp-at-title').textContent}).sort().join('|')`);
  await openBox();
  // delete: three rows, one with children (and a child of it ticked too)
  await ev(`window.__keepRow=${rowJS('TU b')}`);
  await tickRows(['TU a', 'TU parent', 'TU kid 1', 'TU c']); await clickText('.bp-at-bulk-btn', 'Delete'); await waitFor(q('.toast-undo'), 'the undo toast', 4000); await settle(500);
  const delToast = await toastMsg();
  check('tree undo: bulk Delete shows "4 tasks deleted" with Undo; the rows leave', delToast === '4 tasks deleted|Undo' && !(await ev(`!!${rowJS('TU parent')}`)) && (await api('GET', 'todo/' + Uk2 + '/well')).todo.status === 'trash', delToast);
  await shot('tree-5-undo-toast');
  await undoClick();
  check('tree undo: Undo brings the rows back in place (the other rows kept, not rebuilt), ticked again', await allBack() && (await ev(`window.__keepRow===${rowJS('TU b')}`)) && (await checkedTitles()) === 'TU a|TU c|TU kid 1|TU parent' && (await api('GET', 'todo/' + Uk2 + '/well')).todo.status === 'publish', await checkedTitles());
  check('tree undo: after a reload every row is at its place (delete)', await domBack());
  // finish
  await tickRows(['TU a', 'TU b']); await clickText('.bp-at-bulk-btn', 'Finish'); await waitFor(q('.toast-undo'), 'the finish toast', 4000); await settle(400);
  const finToast = await toastMsg();
  const finState = (await api('GET', 'todo/' + Ua + '/well')).todo.state;
  await undoClick();
  check('tree undo: bulk Finish says "2 tasks finished"; Undo opens them again (after a reload)', finToast === '2 tasks finished|Undo' && finState === 'done' && (await api('GET', 'todo/' + Ua + '/well')).todo.state !== 'done' && await domBack(), [finToast, finState]);
  // archive, undone with Ctrl+Z (no text field focused)
  await tickRows(['TU parent']); await clickText('.bp-at-bulk-btn', 'Archive'); await waitFor(q('.toast-undo'), 'the archive toast', 4000); await settle(400);
  const arcToast = await toastMsg();
  await ev(`document.querySelector('#bp-at .bp-at-body').focus()`);
  let un0 = await ev('window.__atUndone||0');
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'z', code: 'KeyZ', modifiers: 2, windowsVirtualKeyCode: 90 }); await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', modifiers: 2, windowsVirtualKeyCode: 90 });
  await waitFor(`(window.__atUndone||0)>${un0}`, 'the Ctrl+Z undo', 5000); await settle(300);
  check('tree undo: bulk Archive says "Task archived"; Ctrl+Z with no field focused undoes it (after a reload)', arcToast === 'Task archived|Undo' && (await api('GET', 'todo/' + Up + '/well')).todo.state !== 'archived' && await domBack(), arcToast);
  // set day: one without a day, one with an earlier day
  const dayOf = async (id) => ((await api('GET', 'todo/' + id + '/well')).todo.when || {}).date || null;
  const cWas = await dayOf(Uc);
  await tickRows(['TU a', 'TU c']); await clickText('.bp-at-bulk-btn', 'Set day'); await waitFor(q('.bp-daypick-day[data-d="' + TODAY + '"]'), 'the day picker', 4000);
  await click('.bp-daypick-day[data-d="' + TODAY + '"]'); await click('.bp-daypick-ok'); await waitFor(q('.toast-undo'), 'the day toast', 4000); await settle(400);
  const dayToast = await toastMsg(), daySet = [await dayOf(Ua), await dayOf(Uc)];
  await undoClick();
  check('tree undo: Set day says "Day set for 2 tasks"; Undo gives back no day and the old day (after a reload)', dayToast === 'Day set for 2 tasks|Undo' && daySet.join() === TODAY + ',' + TODAY && (await dayOf(Ua)) === null && (await dayOf(Uc)) === cWas && await domBack(), [dayToast, daySet, await dayOf(Uc), cWas]);
  // a move without files
  await ev(`document.querySelector('#bp-at .bp-at-body').focus()`); await kd('Escape');
  await tickRows(['TU b', 'TU c']); await clickText('.bp-at-bulk-btn', 'Move to…'); await waitFor(q('.bp-at-pick-find'), 'the move picker', 4000);
  await typeText('TU kid 2'); await waitFor(`[].some.call(document.querySelectorAll('.bp-at-pick-t'),function(t){return t.textContent==='TU kid 2'})`, 'the picker finds TU kid 2', 4000);
  await ev(`[].filter.call(document.querySelectorAll('.bp-at-pick-row'),function(b){return b.querySelector('.bp-at-pick-t').textContent==='TU kid 2'})[0].click()`); await waitFor(q('.toast-undo'), 'the move toast', 4000); await settle(400);
  const mvToast = await toastMsg(), mvUnder = await titlesIn(Uk2);
  await undoClick();
  check('tree undo: a move without files says "2 tasks moved"; Undo puts them back in their order (after a reload)', mvToast === '2 tasks moved|Undo' && mvUnder.join() === 'TU b,TU c' && await allBack() && await domBack(), [mvToast, mvUnder, await titlesIn(UB)]);
  // the Delete key on one row
  await sel('TU parent'); await kd('Delete'); await waitFor(q('.toast-undo'), 'the delete-key toast', 4000); await settle(400);
  const keyToast = await toastMsg();
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 760, deviceScaleFactor: 2, mobile: true }); await settle(500);
  await shot('tree-5b-undo-toast-phone');
  await send('Emulation.clearDeviceMetricsOverride'); await settle(300);
  await undoClick();
  check('tree undo: the Delete key on one row says "Task deleted"; Undo brings it back with its children, selected (after a reload)', keyToast === 'Task deleted|Undo' && await ev(`${rowJS('TU parent')}.classList.contains('sel')`) && await allBack() && await domBack(), keyToast);
  // refused: the server says the tasks changed, nothing changes on the page
  await tickRows(['TU a']); await clickText('.bp-at-bulk-btn', 'Finish'); await waitFor(q('.toast-undo'), 'the finish toast', 4000); await settle(300);
  await api('POST', 'todo/' + Ua + '/unarchive');
  await click('.toast-undo .toast-act'); await settle(900);
  check('tree undo: an Undo the server refuses shows its message', await ev(`[].some.call(document.querySelectorAll('.toast'),function(t){return t.textContent.indexOf('These tasks changed since: nothing was undone.')>=0})`));
  // 9. pause / resume a project from the row menu
  await ev(`${rowJS('TT project')}.querySelector('.bp-at-more').click()`); await waitFor(q('.bp-pa-menu'), 'the row menu', 3000);
  const menu = await ev(`[].map.call(document.querySelectorAll('.bp-pa-menu button'),function(b){return b.textContent}).join('|')`);
  check('tree: the row menu of a project: Open, Rename, Add a step, Move to…, Pause, Finish, Archive, Delete', menu === 'Open|Rename|Add a step|Move to…|Pause|Finish|Archive|Delete', menu);
  await clickText('.bp-pa-menu button', 'Pause'); await settle(800);
  check('tree: Pause: the project reads Backlog (row and server)', (await ev(`${rowJS('TT project')}.querySelector('.bp-at-stl').textContent`)) === 'Backlog' && (await api('GET', 'todo/' + Pr + '/well')).todo.state === 'backlog');
  await ev(`${rowJS('TT project')}.querySelector('.bp-at-more').click()`); await waitFor(q('.bp-pa-menu'), 'the row menu', 3000);
  await clickText('.bp-pa-menu button', 'Resume'); await settle(800);
  check('tree: Resume: In progress again', (await ev(`${rowJS('TT project')}.querySelector('.bp-at-stl').textContent`)) === 'In progress');
  // 10. 300 tasks: first render, one expand, one move
  await openAll();
  const firstMs2 = await ev('window.__atFirstMs');
  const t0 = Date.now(); await ev(`${rowJS('TT big')}.querySelector('.bp-at-car').click()`); await waitFor(`${rowJS('TT row 200')}`, 'the first 200 of 300 rows', 8000); const expandMs = Date.now() - t0;
  check('tree: a big task loads 200 children and a "100 more…" row (never the whole list at once)', await ev(`[].some.call(document.querySelectorAll('#bp-at .bp-at-morerow'),function(r){return r.textContent.indexOf('100 more…')>=0})`) && !(await ev(`!!${rowJS('TT row 201')}`)));
  await ev(`[].filter.call(document.querySelectorAll('#bp-at .bp-at-morerow'),function(r){return r.textContent.indexOf('100 more…')>=0})[0].click()`); await waitFor(`${rowJS('TT row 300')}`, 'the other 100', 5000);
  await sel('TT row 001'); await kd('ArrowDown', 1); await waitFor(`window.__atMoveMs!==undefined`, 'the move', 4000); await settle(400);
  const bigMove = await ev('window.__atMoveMs');
  const rowsNow = await ev(`document.querySelectorAll('#bp-at .bp-at-row').length`);
  console.log('   TIMING all tasks: first render', firstMs, 'ms (again', firstMs2, 'ms), expand 300 children', expandMs, 'ms, one move among 300', bigMove, 'ms (earlier small move', moveMs, 'ms)');
  check('tree: 300 children: first render, expand and one move stay quick (< 1.5 s each), the move kept the rows', firstMs2 < 1500 && expandMs < 1500 && bigMove < 1500 && rowsNow >= 300 && (await titlesIn(Big)).slice(0, 2).join() === 'TT row 002,TT row 001', [firstMs2, expandMs, bigMove, rowsNow]);
  await ev(`${rowJS('TT big')}.querySelector('.bp-at-car').click()`); await settle(300);
  // 11. the folder-move dialog
  await ev(`${rowJS('TT Life')}.querySelector('.bp-at-car').click()`); await waitFor(`${rowJS('TT daw')}`, 'daw', 4000);
  await sel('TT with files'); n0 = netLog.filter((u) => /todo\/\d+\/move/.test(u)).length;
  await kd('ArrowUp', 1); await settle(600);
  check('tree: an order-only move of a task with files asks nothing', !(await ev(`!!document.querySelector('.bp-movefiles')`)));
  await sel('TT with files'); await kd('ArrowRight', 1); await waitFor(q('.bp-movefiles'), 'the move-files dialog', 4000);
  const dlg = await ev(`(function(){var m=document.querySelector('.bp-movefiles');return {t:m.querySelector('.bp-movefiles-t').textContent,cb:m.querySelector('.bp-movefiles-cb').checked,lab:m.querySelector('.bp-movefiles-ask').textContent.trim(),btns:[].map.call(m.querySelectorAll('.bp-movefiles-btns button'),function(b){return b.textContent}).join('|')}})()`);
  check('tree: a move that carries a folder asks first: the fixed text, "Always ask" ticked, Move and Cancel', dlg.t === 'Are you sure? Any running session will be closed and files will be moved.' && dlg.cb === true && dlg.lab === 'Always ask' && dlg.btns === 'Cancel|Move', dlg);
  await shot('tree-4-move-files');
  const parentBefore = (await api('GET', 'todo/' + Fo + '/well')).parent;
  await clickText('.bp-movefiles button', 'Cancel'); await settle(500);
  check('tree: Cancel changes nothing', JSON.stringify((await api('GET', 'todo/' + Fo + '/well')).parent) === JSON.stringify(parentBefore) && (await api('GET', 'todo/move-ask')).ask === true);
  // a folderless task moves without a question
  const Plain = await mk('TT plain mover'); await openAll(); await sel('TT plain mover'); await kd('ArrowDown', 1); await settle(600); await kd('ArrowRight', 1); await settle(700);
  check('tree: a folderless task moves to another parent without the dialog', !(await ev(`!!document.querySelector('.bp-movefiles')`)) && (await api('GET', 'todo/' + Plain + '/well')).parent !== null);
  await sel('TT with files'); await kd('ArrowRight', 1); await waitFor(q('.bp-movefiles'), 'the dialog again', 4000);
  await ev(`document.querySelector('.bp-movefiles-cb').click()`); await clickText('.bp-movefiles button', 'Move'); await settle(900); // the workspace op fails here (no workspace): a toast
  check('tree: unticking "Always ask" and Move stores it on the server', (await api('GET', 'todo/move-ask')).ask === false);
  await sel('TT with files'); await kd('ArrowRight', 1); await settle(900);
  check('tree: the next move that carries a folder does not ask', !(await ev(`!!document.querySelector('.bp-movefiles')`)));
  await click('.bp-top .who'); await waitFor(q('.bp-stg-cat[data-cat=general]'), 'the Settings rail', 6000); await click('.bp-stg-cat[data-cat=general]'); await waitFor(q('.bp-moveask-row .bp-tsw-btn.on'), 'the Settings row (painted from the server)', 6000);
  check('tree: Settings > General has "Ask before moving files" (Off now); no BROWSE / Projects dropdown', (await txt('.bp-moveask-lab')) === 'Ask before moving files' && await ev(`document.querySelector('.bp-moveask-row .bp-tsw-btn.on').textContent==='Off' && !!document.querySelector('.bp-moveask-row').closest('.bp-stg-sec[data-cat=general]') && !document.getElementById('bp-projects') && !/BROWSE/.test(document.querySelector('.bp-settings-pane').innerText)`));
  await clickText('.bp-moveask-row button', 'On'); await settle(500);
  check('tree: the Settings row turns asking back on', (await api('GET', 'todo/move-ask')).ask === true);
  // 11b. the tree rebuilt from the folder paths (lib/treePaths.js, run by the cli behind the server's back) and a rename that renames a folder
  const Nest = await mk('TT nested project'), PlainR = await mk('TT plain rename');
  seedSql(`INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (${Nest}, :uid, 'tt-outer/Tt.Mid/tt-nested-project', 0, 0)`);
  runNode('node', ['server/cli.js', 'tree-from-paths', 'cal@example.com'], { env: { ...process.env, MAM_SECRETS: '/dev/null', MAM_DB: E2E_DIR + '/data/t.sqlite' }, encoding: 'utf8' });
  await openAll();
  const depthOf = (title) => ev(`(function(){var r=${rowJS(title)};return r?r.getAttribute('data-depth'):null})()`);
  await ev(`${rowJS('Tt Outer')}.querySelector('.bp-at-car').click()`); await waitFor(`${rowJS('Tt.Mid')}`, 'the inner directory task', 5000);
  await ev(`${rowJS('Tt.Mid')}.querySelector('.bp-at-car').click()`); await waitFor(`${rowJS('TT nested project')}`, 'the nested project', 5000);
  check('tree: a nested folder shows under its directory tasks (named as on disk)', (await depthOf('Tt Outer')) === '0' && (await depthOf('Tt.Mid')) === '1' && (await depthOf('TT nested project')) === '2', [await depthOf('Tt Outer'), await depthOf('Tt.Mid'), await depthOf('TT nested project')]);
  await shot('tree-4b-nested-folder');
  const renameRow = async (title, to) => { await sel(title); await kd('F2'); await waitFor(q('.bp-at-rename'), 'the rename box', 3000); await ev(`(function(){var i=document.querySelector('.bp-at-rename');i.value='';})()`); await typeText(to); await kd('Enter'); await settle(700); };
  await renameRow('TT nested project', 'TT renamed project'); await waitFor(q('.bp-movefiles'), 'the rename dialog', 4000);
  const rdlg = await ev(`(function(){var m=document.querySelector('.bp-movefiles');return {t:m.querySelector('.bp-movefiles-t').textContent,cb:m.querySelector('.bp-movefiles-cb').checked,li:[].map.call(m.querySelectorAll('.bp-movefiles-list li'),function(l){return l.textContent}).join('|')}})()`);
  check('tree: renaming a task with a folder asks first with the fixed text and lists old → new', rdlg.t === 'Are you sure? Any running session will be closed and files will be moved.' && rdlg.cb === true && rdlg.li === 'tt-outer/Tt.Mid/tt-nested-project → tt-outer/Tt.Mid/tt-renamed-project', rdlg);
  await shot('tree-4c-rename-files');
  await clickText('.bp-movefiles button', 'Cancel'); await settle(500);
  check('tree: Cancel leaves the title unchanged (stored and shown)', (await api('GET', 'todo/' + Nest + '/well')).todo.title === 'TT nested project' && await ev(`!!${rowJS('TT nested project')}`));
  // a move that could not carry Claude's memory says so in a toast, in the member's words (item 5; the answer is stubbed: the suite has no workspace)
  await ev(`window.__fetch2=window.fetch;window.fetch=function(u,o){if(/todo\\/\\d+\\/rename/.test(String(u)))return Promise.resolve(new Response(JSON.stringify({ok:true,id:${Nest},title:'TT nested project',moved:[],warnings:["Claude's memory for this folder stayed with the old name because another folder shares it."]}),{status:200,headers:{'Content-Type':'application/json'}}));return window.__fetch2.apply(this,arguments)}`);
  await collectToasts(); await renameRow('TT nested project', 'TT nested project two'); await settle(900);
  check('tree: a rename whose move left Claude\'s memory with another folder says so in a toast', /Claude's memory for this folder stayed with the old name because another folder shares it\./.test(await seenToasts()), await seenToasts());
  await ev(`window.fetch=window.__fetch2`);
  await renameRow('TT nested project', 'TT Nested Project!');
  check('tree: a rename that keeps the folder name shows no dialog and is stored', !(await ev(`!!document.querySelector('.bp-movefiles')`)) && (await api('GET', 'todo/' + Nest + '/well')).todo.title === 'TT Nested Project!');
  await renameRow('TT plain rename', 'TT plain renamed');
  check('tree: renaming a task without files (none beneath) shows no dialog and is stored', !(await ev(`!!document.querySelector('.bp-movefiles')`)) && (await api('GET', 'todo/' + PlainR + '/well')).todo.title === 'TT plain renamed');
  // 11c. the tree and the folders never drift apart: a rename sends back the list it showed; the task view's parent ✕ asks like a move
  const spyBodies = `(function(){window.__mvBodies=[];var of=window.fetch;window.fetch=function(u,o){var k=String(u);if(/todo\\/\\d+\\/(rename|move)$/.test(k)&&o&&o.body)window.__mvBodies.push({u:k.replace(/^.*todo\\//,''),b:JSON.parse(o.body)});return of.apply(this,arguments)}})()`;
  await ev(spyBodies);
  await renameRow('TT Nested Project!', 'TT moved name'); await waitFor(q('.bp-movefiles'), 'the rename dialog', 4000);
  await clickText('.bp-movefiles button', 'Move'); await settle(900); // no workspace here: the op is refused after the server checked the list
  const rb = (await ev('window.__mvBodies')).filter((x) => /rename$/.test(x.u));
  check('tree: Move in the rename dialog sends move_files and the folder list it showed', rb.length === 2 && rb[1].b.move_files === true && JSON.stringify(rb[1].b.folders) === JSON.stringify([{ from: 'tt-outer/Tt.Mid/tt-nested-project', to: 'tt-outer/Tt.Mid/tt-moved-name' }]) && (await api('GET', 'todo/' + Nest + '/well')).todo.title === 'TT Nested Project!', rb);
  await api('POST', 'view', { type: 'todo', id: Nest }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-links-parent .bp-links-pbtn'), 'the parent row of the task view', 12000); await settle(400);
  await ev(spyBodies);
  await ev(`[].filter.call(document.querySelectorAll('.bp-links-parent .bp-links-pbtn'),function(b){return b.textContent==='✕'})[0].click()`); await waitFor(q('.bp-movefiles'), 'the dialog of the parent ✕', 4000);
  const pdlg = await ev(`[].map.call(document.querySelectorAll('.bp-movefiles-list li'),function(l){return l.textContent}).join('|')`);
  await clickText('.bp-movefiles button', 'Cancel'); await settle(500);
  const pbs = await ev('window.__mvBodies');
  check('tree: the task view\'s parent ✕ on a task with a folder goes through the move route and asks first (Cancel changes nothing)', pdlg === 'tt-outer/Tt.Mid/tt-nested-project → tt-nested-project' && pbs.length === 1 && /\/move$/.test(pbs[0].u) && pbs[0].b.parent === null && (await api('GET', 'todo/' + Nest + '/well')).parent !== null, { pdlg, pbs });
  const r409 = await api('POST', 'todo/' + Nest, { parent: 0 });
  check('tree: the plain post route refuses a parent change that would move a folder (409, says where to do it)', r409.code === 'bp_move_files' && /move it in All tasks or in the task view/.test(r409.message || ''), r409);
  const tc = (() => { try { return { out: runNode('node', ['server/cli.js', 'tree-check', 'cal@example.com'], { env: { ...process.env, MAM_SECRETS: '/dev/null', MAM_DB: E2E_DIR + '/data/t.sqlite' }, encoding: 'utf8' }), code: 0 }; } catch (e) { return { out: String(e.stdout || e.message), code: e.status }; } })();
  check('tree: tree-check: every folder is where the tree puts it after the tree phase', tc.code === 0 && /all \d+ folders where the tree puts them/.test(tc.out), tc);
  // 12. the left bar: Recent | Tree
  await ev(`localStorage.setItem('bp_ltasks_mode','recent')`); await api('POST', 'view', { type: 'todo', id: L }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-tsw-btn'), 'the switch', 10000); await settle(800);
  check('tree: the left bar has ONE TASKS section with Recent | Tree and ⤢ All (no RECENT section)', await ev(`[].map.call(document.querySelectorAll('.bp-left .bp-fold-lab'),function(l){return l.textContent.replace(/[▸▾\s]+$/,'').trim()}).filter(function(t){return t==='RECENT'||t==='TASKS'}).join()`) === 'TASKS' && (await ev(`[].map.call(document.querySelectorAll('.bp-tsw-btn'),function(b){return b.textContent}).join('|')`)) === 'Recent|Tree' && (await txt('.bp-tall')) === 'All');
  check('tree: Recent mode lists the recent items with the task icon', await ev(`!document.getElementById('bp-recents').hidden && document.getElementById('bp-ltree').hidden`) && await waitFor(`document.querySelector('#bp-recents .bp-recent .bp-ti')`, 'a recent task icon', 5000));
  await shot('tree-5-left-recent');
  await clickText('.bp-tsw-btn', 'Tree'); await waitFor(`${q('#bp-ltree .bp-lt-row')}`, 'the tree rows', 5000);
  await ev(`[].filter.call(document.querySelectorAll('#bp-ltree .bp-lt-row'),function(r){return r._task&&r._task.title==='TT big'})[0].querySelector('.bp-lt-car').click()`);
  await settle(300);
  await waitFor(`[].some.call(document.querySelectorAll('#bp-ltree .bp-lt-more'),function(r){return /^29[0-9] more…$/.test(r.textContent)})`, 'N more…', 5000);
  check('tree: Tree mode: a big task shows its first children and "N more…"', await ev(`[].filter.call(document.querySelectorAll('#bp-ltree .bp-lt-row'),function(r){return r._task&&/^TT row/.test(r._task.title)}).length`) === 5);
  await shot('tree-6-left-tree');
  await ev(`[].filter.call(document.querySelectorAll('#bp-ltree .bp-lt-more'),function(r){return /more…$/.test(r.textContent)})[0].click()`);
  await waitFor(`${rowJS('TT row 150')}`, 'All tasks opened on the big task', 8000);
  check('tree: "N more…" opens All tasks on that task, open', await ev(`${rowJS('TT big')}.classList.contains('sel') && ${rowJS('TT big')}.getAttribute('aria-expanded')==='true'`));
  await ev(`[].filter.call(document.querySelectorAll('#bp-ltree .bp-lt-row'),function(r){return r._task&&r._task.title==='TT big'})[0].querySelector('.bp-lt-car').click()`);
  // 13. the switcher reaches All tasks
  await ev(`(function(){var e=new KeyboardEvent('keydown',{key:'k',ctrlKey:true,bubbles:true});document.dispatchEvent(e)})()`); await waitFor(q('#bp-switcher-ov'), 'the switcher', 3000);
  check('tree: the search / switch list offers All tasks', await ev(`[].some.call(document.querySelectorAll('.bp-switcher-title'),function(t){return t.textContent==='All tasks'})`));
  await key('Escape', 'Escape'); await settle(200);
  // 14. phone width
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 760, deviceScaleFactor: 2, mobile: true });
  await api('POST', 'view', { type: 'tasks', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-at .bp-at-row'), 'All tasks on a phone', 10000); await settle(700);
  const ph = await ev(`(function(){var wide=[].filter.call(document.querySelectorAll('#bp-at .bp-at-row > *, .bp-at-head > *'),function(e){var x=e.getBoundingClientRect();return x.width>0&&(x.right>window.innerWidth+1||x.left<-1)}).length;return {sw:document.documentElement.scrollWidth,iw:window.innerWidth,wide:wide}})()`);
  check('tree: phone: All tasks has no sideways scroll, nothing sticks out', ph.sw <= ph.iw && !ph.wide, ph);
  await shot('tree-7-all-tasks-phone');
  await ev(`${rowJS('TT Life')}.querySelector('.bp-at-cb').click()`); await ev(`${rowJS('TT big')}.querySelector('.bp-at-cb').click()`); await settle(300);
  const pb = await ev(`(function(){var b=document.querySelector('.bp-at-bulk').getBoundingClientRect();return {l:b.left,r:b.right,iw:window.innerWidth}})()`);
  check('tree: phone: the bulk bar fits the screen', pb.l >= 0 && pb.r <= pb.iw, pb);
  await shot('tree-8-bulk-phone');
  await click('#bp-menu'); await settle(500); await shot('tree-9-left-phone');
  await send('Emulation.clearDeviceMetricsOverride'); await settle(300);
  // 15. one conversation per task: Chat hidden once a task had a session; the first terminal of a task with a chat resumes it
  const Cs = await mk('TT had a session');
  seedSql(`INSERT INTO post_kv (post_id, key, value) VALUES (${Cs}, '_had_session', '1')`);
  const chatA = seedChat(Cs, 'an earlier question');
  await openTodo(Cs);
  check('tree: a task that had a session shows no Chat button, and "Earlier chat" opens the stored chat read only', !(await vis('.td-chat-btn')) && (await vis('.td-earlier-chat')));
  await click('.td-earlier-chat'); await waitFor(q('.bp-earlier-chat .bp-ec-turn'), 'the earlier chat', 4000);
  check('tree: Earlier chat lists the stored turns', /an earlier question/.test(await txt('.bp-earlier-chat')) && !(await ev(`!!document.querySelector('.bp-earlier-chat textarea, .bp-earlier-chat input')`)));
  await key('Escape', 'Escape'); await settle(200);
  const Cc = await mk('TT chat then terminal');
  const chatB = seedChat(Cc, 'please look at this');
  const UUID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
  seedSql(`INSERT INTO post_kv (post_id, key, value) VALUES (${chatB}, '_bp_chat_session', '"${UUID}"')`);
  await openTodo(Cc);
  check('tree: a task with a chat and no session still has its chat (the button, or the chat itself below)', (await vis('.td-chat-btn')) || (await vis('.chat-input textarea')));
  seedSql(`INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (${Cc}, :uid, 'tt-chat-then-terminal', 0, 0)`); // the folder the grow makes (no workspace here)
  await ev(`(function(){window.__starts=[];var of=window.fetch;window.fetch=function(u,o){var k=String(u);if(/todo/.test(k)&&k.slice(-7)==='/folder')return Promise.resolve(new Response(JSON.stringify({ok:true,id:${Cc},project_id:-${Cc},full_path:'tt-chat-then-terminal',created:true}),{status:200,headers:{'content-type':'application/json'}}));if(k.slice(-11)==='/claw/start')window.__starts.push(o&&o.body?JSON.parse(o.body):null);return of.apply(this,arguments)}})()`);
  await ev(`window.BP_BOOT.claw_hosts=['sandbox']`); // the throwaway server has no workspace host: the page is told it has one, so its start request can be seen (the server refuses it)
  await clickText('.bp-nofiles-term', '▶ Open a terminal');
  await waitFor(`window.__starts.length>0`, 'the start request', 8000);
  const st = await ev('window.__starts[0]');
  check('tree: "▶ Open a terminal" on a task with a chat starts the session with the chat\'s conversation id (resume)', st && st.project === 'tt-chat-then-terminal' && st.resume === UUID, st);
  await settle(800);
  void chatA;
  for (let i = errors.length - 1; i >= 0; i--) if (/^\[undo\] log: Failed to load resource: the server responded with a status of (403|404|409) .*(active-host\?project=hr-alpha|github\/repo\/-\d+\/issues|claw\/sandbox|todo\/\d+\/rename)/.test(errors[i])) errors.splice(i, 1); // the HR task's project view without a workspace
for (let i = errors.length - 1; i >= 0; i--) if (/^\[(tree|rename)\] (log: Failed to load resource: the server responded with a status of (40\d|42\d|50\d)|console\.error: claw start failed)/.test(errors[i])) errors.splice(i, 1);
};
// ---- parents: "Parent names shown" (owner 2026-12-23): a DISPLAY setting. The project "Plum Child" sits under the task "Plum Parent"; with 1 it is
// shown as "Plum Parent/Plum Child" in every flat place (Recent, the top bar, the switcher) and by its plain title in the task tree; the title and the
// folder never change. Set in project settings; saving the number asks nothing.
const parentsPhase = async () => {
  phase = 'parents';
  await send('Emulation.clearDeviceMetricsOverride');
  const PP = await api('POST', 'todo', { title: 'Plum Parent', status: 'publish' });
  const PC = await api('POST', 'todo', { title: 'Plum Child', status: 'publish' });
  seedSql(`UPDATE posts SET parent_id = ${PP.id} WHERE id = ${PC.id}`);
  seedSql(`INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (${PC.id}, :uid, 'plum-parent/plum-child', 0, 0)`);
  await ev(`localStorage.setItem('bp_ltasks_mode','recent')`);
  await api('POST', 'view', { type: 'project', id: -PC.id }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-top-name-gear'), 'the plum project view', 12000); await settle(800);
  check('parents: at 0 the top bar shows the plain title', (await txt('.bp-top-name-txt')).trim() === 'Plum Child', await txt('.bp-top-name-txt'));
  await click('.bp-top-name-gear'); await waitFor(q('.bp-proj-settings .bp-ctx-depth-n'), 'the settings field', 6000); await settle(900);
  check('parents: the settings has the small field "Parent names shown" at 0 with the example line', await ev(`(function(){var l=document.querySelector('.bp-proj-settings .bp-ctx-depth');return /Parent names shown/.test(l.textContent)&&l.querySelector('input').value==='0'&&/Plum Child/.test(l.querySelector('.bp-ctx-depth-eg').textContent)&&!/Plum Parent/.test(l.querySelector('.bp-ctx-depth-eg').textContent)})()`), await txt('.bp-proj-settings .bp-ctx-depth'));
  await ev(`(function(){var n=document.querySelector('.bp-proj-settings .bp-ctx-depth-n');n.value='1';n.dispatchEvent(new Event('input',{bubbles:true}))})()`); await settle(200);
  check('parents: the example line follows the number, built from the real parents', (await txt('.bp-proj-settings .bp-ctx-depth-eg')).indexOf('Plum Parent/Plum Child') >= 0, await txt('.bp-proj-settings .bp-ctx-depth-eg'));
  await ev(`document.documentElement.setAttribute('data-bp-theme','bitpost')`); await shot('parents-settings-dark');
  await ev(`document.documentElement.setAttribute('data-bp-theme','periwinkle')`); await shot('parents-settings-light');
  await ev(`document.documentElement.setAttribute('data-bp-theme','bitpost')`);
  await ev(`(function(){var b=[].filter.call(document.querySelectorAll('.bp-proj-settings button'),function(x){return x.textContent==='Save'})[0];b.click()})()`);
  await waitFor(`!document.querySelector('.bp-proj-settings') && !document.querySelector('.bp-ask-body')`, 'the settings close without a question', 8000); await settle(800);
  const pj = (await api('GET', 'github/repos')).filter((x) => x.path === 'plum-parent/plum-child')[0];
  check('parents: saved the number only: the shown name has the parent, the title and the folder are as they were', pj && pj.name === 'Plum Parent/Plum Child' && pj.title === 'Plum Child' && pj.path === 'plum-parent/plum-child' && pj.name_depth === 1, pj);
  check('parents: the top bar shows the shown name', (await txt('.bp-top-name-txt')).trim() === 'Plum Parent/Plum Child', await txt('.bp-top-name-txt'));
  const rec = await ev(`[].map.call(document.querySelectorAll('#bp-recents .bp-recent'),function(x){return x.textContent})`);
  check('parents: Recent shows the shown name', rec.some((t) => /Plum Parent\/Plum Child/.test(t)), rec);
  await ev(`(function(){var e=new KeyboardEvent('keydown',{key:'k',ctrlKey:true,bubbles:true});document.dispatchEvent(e)})()`); await waitFor(q('#bp-switcher-ov'), 'the switcher', 3000);
  const sw = async (t) => { await ev(`(function(){var i=document.querySelector('.bp-switcher-input');i.value=${JSON.stringify(t)};i.dispatchEvent(new Event('input',{bubbles:true}))})()`); await settle(400); return ev(`[].map.call(document.querySelectorAll('.bp-switcher-title'),function(x){return x.textContent})`); };
  const byTitle = await sw('plum child'), byShown = await sw('plum parent/plum');
  check('parents: the switcher finds the project by its title and by its shown name, listed by the shown name', byTitle.indexOf('Plum Parent/Plum Child') >= 0 && byShown.indexOf('Plum Parent/Plum Child') >= 0, { byTitle, byShown });
  await key('Escape', 'Escape'); await settle(300);
  await api('POST', 'view', { type: 'tasks', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-at .bp-at-row'), 'All tasks', 12000); await settle(900);
  await ev(`(function(){var r=[].filter.call(document.querySelectorAll('#bp-at .bp-at-row'),function(x){return x._ttl&&x._ttl.textContent==='Plum Parent'})[0];if(r&&r._car)r._car.click()})()`); await waitFor(`[].some.call(document.querySelectorAll('#bp-at .bp-at-title'),function(x){return x.textContent==='Plum Child'})`, 'the child row under its parent', 8000);
  const ttl = await ev(`[].map.call(document.querySelectorAll('#bp-at .bp-at-title'),function(x){return x.textContent})`);
  check('parents: in the task tree the row shows the plain title (it sits under its parent)', ttl.indexOf('Plum Child') >= 0 && ttl.indexOf('Plum Parent/Plum Child') < 0, ttl);
  await api('POST', 'view', { type: 'project', id: -PC.id }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-top-name-gear'), 'the plum project view again', 12000); await settle(800);
  await ev(`document.documentElement.setAttribute('data-bp-theme','bitpost')`); await shot('parents-topbar');
  // the parent is renamed: the shown name follows, the page's list too
  // (a real rename of the parent would rename the folder beneath it, which needs a workspace: the title is changed in the database and any write moves the member's revision, which the page's poll sees, as it does for a rename made in another tab)
  seedSql(`UPDATE posts SET title = 'Plum Parent 2' WHERE id = ${PP.id}`); await api('POST', 'todo', { title: 'Plum rev bump', status: 'publish' });
  await waitFor(`/Plum Parent 2\\/Plum Child/.test((document.querySelector('.bp-top-name-txt')||{}).textContent||'')`, 'the top bar follows the parent rename', 40000);
  check('parents: the shown name follows a parent\'s rename on its own', /Plum Parent 2\/Plum Child/.test(await txt('.bp-top-name-txt')), await txt('.bp-top-name-txt'));
};
// ---- names, the rule: the UI names a project by its TITLE, never its folder. The seeded project "Work App" (folder work/app,
// two jobs): the quick switcher lists it once, by title; the settings head says the title with the folder as a smaller second line; the archive
// confirm, the scheduled-job rows and the move dialog (a rename that renames the folder: the server asks first and names the task) name the title.
const namesPhase = async () => {
  phase = 'names';
  seedProject();
  await send('Emulation.clearDeviceMetricsOverride');
  const proj = (await api('GET', 'github/repos')).filter((p) => p.path === 'work/app')[0];
  check('names: the project list names the seeded project by its title', proj && proj.name === 'Work App' && proj.task, proj);
  await api('PUT', 'todo/move-ask', { ask: true });
  await api('POST', 'view', { type: 'journal', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-newtodo'), 'journal for the names phase', 12000); await settle(800);
  // the quick switcher: the project once, by title; no row holds the folder path
  await ev(`(function(){var e=new KeyboardEvent('keydown',{key:'k',ctrlKey:true,bubbles:true});document.dispatchEvent(e)})()`); await waitFor(q('#bp-switcher-ov'), 'the switcher', 3000);
  const rows = await ev(`[].map.call(document.querySelectorAll('.bp-switcher-title'),function(t){return t.textContent})`);
  check('names: the switcher lists the project once, by its title', rows.filter((r) => /Work App/.test(r)).length === 1, rows);
  check('names: no switcher row shows the folder path', !rows.some((r) => /work\/app/.test(r)), rows);
  await key('Escape', 'Escape'); await settle(300);
  // the project's settings: the title in the head, the folder as the small second line
  await api('POST', 'view', { type: 'project', id: proj.id }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-top-name-gear'), 'the project view', 12000); await settle(600);
  await click('.bp-top-name-gear'); await waitFor(q('.bp-proj-settings'), 'the project settings', 6000);
  const head = await ev(`({t:document.querySelector('.bp-proj-settings .bp-modal-title').textContent,f:(document.querySelector('.bp-proj-settings .bp-ps-folder')||{}).textContent||''})`);
  check('names: the settings head says the title, with the folder as a small second line', /Work App/.test(head.t) && !/work\/app/.test(head.t) && head.f === 'work/app', head);
  await shot('names-settings');
  // the archive confirm names the title (cancelled: nothing is archived)
  await settle(900);
  await ev(`(function(){var b=[].filter.call(document.querySelectorAll('.bp-proj-settings button'),function(x){return x.textContent==='Archive project'})[0];b.disabled=false;b.click()})()`); await waitFor(q('.bp-ask-body'), 'the archive confirm', 4000);
  const conf = await ev(`[].map.call(document.querySelectorAll('.bp-ask-body'),function(b){return b.textContent}).join(' | ')`);
  check('names: the archive confirm names the project by its title, not its folder', /Archive Work App\?/.test(conf) && !/work\/app/.test(conf), conf);
  await clickText('.bp-modal-ov button', 'Cancel'); await settle(300);
  await click('.bp-proj-settings .bp-modal-x'); await settle(300);
  // a scheduled job's row and its editor name the project by its title
  await api('POST', 'view', { type: 'calendar', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-cal-jobrow'), 'the job rows', 12000); await settle(600);
  const where = await ev(`[].map.call(document.querySelectorAll('.bp-cal-jobrow .bp-cal-jwhere'),function(x){return x.textContent})`);
  check('names: the scheduled job rows name the project by its title', where.length >= 2 && where.every((w) => w === 'Work App'), where);
  const jobs = (await api('GET', 'schedule')).jobs;
  check('names: the job carries project_title (the folder stays in project)', jobs.length >= 2 && jobs.every((j) => j.project_title === 'Work App' && j.project === 'work/app'), jobs.map((j) => [j.project, j.project_title]));
  await ev(`[].slice.call(document.querySelectorAll('.bp-cal-jname'))[0].click()`); await waitFor(q('.bp-job-ed'), 'job editor', 4000);
  check('names: the job editor\'s "In" button is the project\'s title', (await ev(`(document.querySelector('.bp-job-where .bp-cal-link')||{}).textContent`)) === 'Work App');
  await key('Escape', 'Escape'); await settle(300); if (await vis('.bp-job-ed')) await click('.bp-modal-x'); await settle(300);
  // the move dialog: renaming the project to a name that gives another folder asks first, and names the task above the folder list
  await api('POST', 'view', { type: 'project', id: proj.id }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-top-name-edit'), 'the project view again', 12000); await settle(600);
  await click('.bp-top-name-edit'); await waitFor(q('.bp-ask-input'), 'rename dialog', 4000);
  await ev(`(function(){var i=document.querySelector('.bp-ask-input');i.value='Work Application Renamed';i.dispatchEvent(new Event('input',{bubbles:true}));return 1})()`);
  await click('.bp-ask-ok'); await waitFor(q('.bp-movefiles'), 'the move dialog', 6000);
  const md = await ev(`({n:(document.querySelector('.bp-movefiles-n')||{}).textContent||'',li:[].map.call(document.querySelectorAll('.bp-movefiles-list li'),function(l){return l.textContent})})`);
  check('names: the move dialog names the task being renamed, by its title, above the folder list', /Work App/.test(md.n) && md.li.length === 1 && /work\/app/.test(md.li[0]), md);
  await shot('names-move-dialog');
  await clickText('.bp-movefiles button', 'Cancel'); await settle(400);
  const after = (await api('GET', 'github/repos')).filter((p) => p.path === 'work/app')[0];
  check('names: cancelling changed nothing (same title, same folder)', after && after.name === 'Work App', after);
  for (let i = errors.length - 1; i >= 0; i--) if (/^\[names\] log: Failed to load resource: the server responded with a status of (40\d|409|501)/.test(errors[i])) errors.splice(i, 1); // the throwaway server has no workspace (project view calls) and the rename asked first
};
// ---- rename-session: a task with a folder and a running session is renamed while its view is open (the folder moves, the session was closed by
// the move): the session pane starts again at the NEW folder inside the conversation the closed session was writing; the Recent row names the new
// folder at once and stays selected; the Files panel follows; nothing shows [exited]. Renamed twice in a row (the second after the project list was
// reloaded by the first), the second start is at the SECOND new folder. A session of another seat that the move closed is not started in this pane.
// The throwaway server has no workspace: the page's claw/*, projects/files and the rename route are served by this test through CDP Fetch (the
// rename also writes the new path and title into the database, as the server does after the op). Unproven here: a real tmux session, seat 2.
const renameSessionPhase = async () => {
  phase = 'rename';
  await send('Emulation.clearDeviceMetricsOverride');
  const T = (await api('POST', 'todo', { title: 'RN Rodriguez book', status: 'publish' })).id;
  seedSql(`INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (${T}, :uid, 'rn-example-book', 0, 0)`);
  const OLD = 'rn-example-book', NEW = 'rn-ada-example-the-book-of-love', NEW2 = 'rn-second-name';
  const C1 = '3f2504e0-4f89-41d3-9a0c-0305e82c3301', C2 = '3f2504e0-4f89-41d3-9a0c-0305e82c3302';
  const sess = (project, name) => ({ name, host: 'sandbox', cwd: '/home/x/projects/' + project, project, label: project });
  let live = [sess(OLD, 'claude-rn-example-book-aaaaaaaa')]; const starts = [], renames = [], fileReqs = []; let renameNo = 0;
  const reply = (p, body) => send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(body)).toString('base64') });
  fetchHook = async (p) => {
    const u = p.request.url, m = p.request.method, path = u.replace(/^.*\/bp\/v1\//, '').split('?')[0];
    let body = m === 'GET' ? {} : { ok: true };
    if (m === 'GET' && path === 'claw/sessions') body = live;
    else if (m === 'GET' && path === 'projects/files') { fileReqs.push(decodeURIComponent(/project=([^&]*)/.exec(u)[1])); body = { ok: true, files: ['a.txt'] }; }
    else if (m === 'POST' && path === 'claw/start') {
      const b = JSON.parse(p.request.postData || '{}'); starts.push(b);
      const s = sess(b.project, 'claude-rn-new-bbbbbbbb' + starts.length); live = [s]; body = { ok: true, ...s };
    } else if (m === 'POST' && /^todo\/\d+\/rename$/.test(path)) {
      const b = JSON.parse(p.request.postData || '{}'); renames.push(b); renameNo++;
      const from = renameNo === 1 ? OLD : NEW, to = renameNo === 1 ? NEW : NEW2, title = renameNo === 1 ? 'Ada Example: The Book of Love' : 'RN second name';
      seedSql(`UPDATE task_dir SET full_path = '${to}' WHERE todo = ${T};\nUPDATE posts SET title = '${title}' WHERE id = ${T}`);
      const closed = live.map((s) => ({ name: s.name, seat: 1, rel: from, convo: renameNo === 1 ? C1 : C2 }));
      if (renameNo === 2) closed.push({ name: 'claude-seat2', seat: 2, rel: from, convo: C1 }); // another seat's session: not this pane's
      live = []; // the move closed the sessions
      body = { ok: true, id: T, title, moved: [{ from, to }], closed };
    }
    await reply(p, body);
  };
  await send('Fetch.enable', { patterns: [{ urlPattern: '*/bp/v1/claw/*', requestStage: 'Request' }, { urlPattern: '*/bp/v1/todo/*/rename', requestStage: 'Request' }, { urlPattern: '*/bp/v1/projects/files*', requestStage: 'Request' }] });
  // the throwaway server has no workspace host and no terminals: the page is told it has both before it reads BP_BOOT
  const hostScript = (await send('Page.addScriptToEvaluateOnNewDocument', { source: `(function(){var v;Object.defineProperty(window,'BP_BOOT',{configurable:true,get:function(){return v},set:function(x){if(x){x.claw_hosts=['sandbox'];x.features=Object.assign({},x.features,{bridge:true})}v=x}})})()` })).identifier;
  await api('POST', 'view', { type: 'project', id: -T, title: OLD });
  await ev(`(function(){localStorage.setItem('bp_files_open:${OLD}','1');localStorage.setItem('bp_startmodel:${OLD}','haiku')})()`);
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.td-sess-term'), 'the open task', 12000); await settle(1500);
  const target = () => ev(`(function(){var f=document.querySelector('#bp-term iframe');return f?decodeURIComponent(f.getAttribute('src')):null})()`);
  const rename = async (title) => {
    await click('.bp-top-name-edit'); await waitFor(q('.bp-ask-input'), 'rename dialog', 4000);
    await ev(`(function(){var i=document.querySelector('.bp-ask-input');i.value=${JSON.stringify(title)};i.dispatchEvent(new Event('input',{bubbles:true}));return 1})()`);
    await click('.bp-ask-ok'); await settle(300);
    if (await vis('.bp-movefiles')) await clickText('.bp-movefiles button', 'Move');
  };
  const until = async (fn) => { const began = Date.now(); let r = null; while (Date.now() - began < 8000) { r = await fn(); if (r) break; await sleep(50); } return r; };
  const t0 = await target();
  check('rename-session: the open task shows its running session at the old folder', t0 && t0.indexOf('claude-rn-example-book-aaaaaaaa') >= 0 && t0.indexOf(OLD) >= 0, t0);
  check('rename-session: its Files panel (open) listed the old folder', fileReqs[0] === OLD, fileReqs);
  await rename('Ada Example: The Book of Love');
  const t1 = await until(async () => { const t = await target(); return t && t.indexOf(OLD) < 0 ? t : null; });
  check('rename-session: the rename went to the server once, and the session was started in the NEW folder by itself (no button pressed)', renames.length === 1 && starts.length === 1 && starts[0].project === NEW && !('resume' in starts[0]), { renames, starts });
  check('rename-session: the pane targets the new session and folder and resumes the conversation the closed session was writing (6th arg); the old one is gone', t1 && t1.indexOf('claude-rn-new-bbbbbbbb1') >= 0 && t1.indexOf(NEW) >= 0 && t1.indexOf(OLD) < 0 && t1.slice(-36) === C1, t1);
  check('rename-session: no [exited] and no "stopped from the journal" text on the page', !/\[exited\]|stopped from the journal/.test(await ev(`document.body.innerText`)));
  await settle(1200); // the recents poll and the list refresh
  const rows = await ev(`(function(){return [].slice.call(document.querySelectorAll('#bp-recents *')).filter(function(e){return e.children.length===0&&/example|Rodrigo/i.test(e.textContent)}).map(function(e){return e.textContent.trim()})})()`);
  check('rename-session: the Recent list names the task by its new title, once, and no row keeps the old folder', rows.filter((x) => x === 'Ada Example: The Book of Love').length === 1 && !rows.some((x) => x.indexOf(OLD) >= 0) && !rows.some((x) => x.indexOf(NEW) >= 0), rows);
  check('rename-session: the task list names the task by its new title', (await ev(`document.body.innerText`)).indexOf('RN Rodriguez book') < 0);
  const fr1 = await until(async () => fileReqs.indexOf(NEW) >= 0);
  check('rename-session: the Files panel was built again for the new folder (its next list is of the new path) and its remembered choices followed', fr1 && (await ev(`localStorage.getItem('bp_files_open:${NEW}')+'|'+localStorage.getItem('bp_startmodel:${NEW}')`)) === '1|haiku', [fileReqs]);
  await shot('rename-session-after');
  // a second rename, after the first one reloaded the project list: the view's own path is used, never the first new one
  await rename('RN second name');
  const t2 = await until(async () => { const t = await target(); return t && t.indexOf(NEW2) >= 0 ? t : null; });
  check('rename-session: a second rename in a row starts the session at the SECOND new folder (never the first), in its conversation; another seat\'s closed session is not started here', t2 && starts.length === 2 && starts[1].project === NEW2 && t2.slice(-36) === C2 && !starts.some((s) => s.project === NEW && starts.indexOf(s) === 1), { starts, t2 });
  check('rename-session: the Files panel follows the second rename too', await until(async () => fileReqs.indexOf(NEW2) >= 0), fileReqs);
  // a task with no running session: after a rename the pane shows its start button again and nothing is started
  const T2 = (await api('POST', 'todo', { title: 'RN idle task', status: 'publish' })).id;
  seedSql(`INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (${T2}, :uid, 'rn-idle-task', 0, 0)`);
  live = []; starts.length = 0;
  await api('POST', 'view', { type: 'project', id: -T2, title: 'rn-idle-task' });
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.td-sess-term') + '&&' + q('.claw-go'), 'the idle task with its start button', 12000); await settle(400);
  fetchHook = async (p) => {
    const path = p.request.url.replace(/^.*\/bp\/v1\//, '').split('?')[0]; let body = path === 'claw/sessions' ? [] : { ok: true };
    if (/^todo\/\d+\/rename$/.test(path)) { seedSql(`UPDATE task_dir SET full_path = 'rn-idle-renamed' WHERE todo = ${T2}`); body = { ok: true, id: T2, title: 'RN idle renamed', moved: [{ from: 'rn-idle-task', to: 'rn-idle-renamed' }], closed: [] }; }
    await reply(p, body);
  };
  await rename('RN idle renamed'); await settle(1500);
  check('rename-session: with no session before, the pane shows its start button again and nothing was started', (await vis('.claw-go')) && starts.length === 0 && !(await target()), starts);
  // F6 (staging pass 2026-12-23): the folder moves in ANOTHER tab while this one shows the task with its session and its Files panel. This tab
  // learns it from the cross-tab sync (the member's revision moved: the recents poll, 20 s) and follows: the pane is drawn for the new folder
  // (no session started by itself here: the tab that moved does that), Files lists the new path, and ▶ start starts in the NEW folder.
  // The other tab is played by the database (the path and the title as the server writes them after a move) plus one write that moves the revision.
  const T3 = (await api('POST', 'todo', { title: 'RN other tab', status: 'publish' })).id, O3 = 'rn-other-tab', N3 = 'rn-other-tab-two';
  seedSql(`INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (${T3}, :uid, '${O3}', 0, 0)`);
  let live3 = [sess(O3, 'claude-rn-other-tab-cccccccc')]; const starts3 = [], files3 = [];
  fetchHook = async (p) => {
    const u = p.request.url, m = p.request.method, path = u.replace(/^.*\/bp\/v1\//, '').split('?')[0];
    let body = m === 'GET' ? {} : { ok: true };
    if (m === 'GET' && path === 'claw/sessions') body = live3;
    else if (m === 'GET' && path === 'projects/files') { files3.push(decodeURIComponent(/project=([^&]*)/.exec(u)[1])); body = { ok: true, files: ['a.txt'] }; }
    else if (m === 'POST' && path === 'claw/start') { const b = JSON.parse(p.request.postData || '{}'); starts3.push(b); const s = sess(b.project, 'claude-rn-other-dddddddd'); live3 = [s]; body = { ok: true, ...s }; }
    await reply(p, body);
  };
  await api('POST', 'view', { type: 'project', id: -T3, title: O3 });
  await ev(`localStorage.setItem('bp_files_open:${O3}','1')`);
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.td-sess-term') + '&&' + q('#bp-term iframe'), 'the task of the other-tab check with its session', 12000); await settle(1200);
  const t30 = await target();
  live3 = []; // the move closed the session
  seedSql(`UPDATE task_dir SET full_path = '${N3}' WHERE todo = ${T3};\nUPDATE posts SET title = 'RN other tab two' WHERE id = ${T3}`); await api('POST', 'todo', { title: 'RN rev bump', status: 'publish' });
  const began3 = Date.now(); let path3 = '';
  while (Date.now() - began3 < 45000) { path3 = await ev(`(function(){var t=document.querySelector('.td-sess-term');return t&&t._proj?t._proj.path:''})()`); if (path3 === N3 && files3.indexOf(N3) >= 0 && await vis('.claw-go')) break; await sleep(250); } // a real wait: the poll of the page (20 s) is what is under test
  check('rename-session: a folder moved in another tab: this tab\'s open view follows to the new folder by itself (its path, its Files panel), shows its start button and starts nothing', t30 && t30.indexOf(O3) >= 0 && path3 === N3 && files3.indexOf(N3) >= 0 && (await vis('.claw-go')) && !(await target()) && starts3.length === 0, { path3, files3, starts3 });
  if (await vis('.claw-go')) await click('.claw-go');
  await until(async () => starts3.length > 0);
  const t31 = await until(async () => { const t = await target(); return t && t.indexOf('claude-rn-other-dddddddd') >= 0 ? t : null; });
  check('rename-session: a folder moved in another tab: ▶ start in this tab starts the session in the NEW folder (never the old one)', starts3.length === 1 && starts3[0].project === N3 && t31 && t31.indexOf(N3) >= 0, { starts3, t31 });
  check('rename-session: a folder moved in another tab: the remembered choices of the old folder followed', (await ev(`localStorage.getItem('bp_files_open:${N3}')`)) === '1');
  // F2 (staging pass 2026-12-23): Stop = checkpoint, then stop. A Claude that cannot run a turn (not signed in) never ends one, so the session
  // never went and the page waited 30 minutes. Now the START of the checkpoint is waited for with a limit (30 s on the page's Date.now, which
  // this check moves on): no sign in GET minds that the command was taken = one plain line and the offer of Stop immediately, and nothing
  // is killed by itself. A Stop immediately while a Stop still waits reports the stop ONCE. The terminal here is the suite's stand-in frame:
  // nothing is typed into a real Claude; claw/stop, claw/kill and minds are answered by this check.
  const stops3 = [], kills3 = []; let minds3 = [];
  const hook3 = fetchHook;
  fetchHook = async (p) => {
    const u = p.request.url, m = p.request.method, path = u.replace(/^.*\/bp\/v1\//, '').split('?')[0];
    if (m === 'GET' && path === 'minds') return reply(p, { todos: [], sessions: minds3 });
    if (m === 'POST' && path === 'claw/stop') { stops3.push(JSON.parse(p.request.postData || '{}')); return reply(p, { ok: true }); }
    if (m === 'POST' && path === 'claw/kill') { kills3.push(JSON.parse(p.request.postData || '{}')); live3 = []; return reply(p, { ok: true }); }
    return hook3(p);
  };
  await send('Fetch.enable', { patterns: [{ urlPattern: '*/bp/v1/claw/*', requestStage: 'Request' }, { urlPattern: '*/bp/v1/projects/files*', requestStage: 'Request' }, { urlPattern: '*/bp/v1/minds*', requestStage: 'Request' }] });
  await ev(`(function(){window.__toasts=[];new MutationObserver(function(ms){ms.forEach(function(m){[].forEach.call(m.addedNodes,function(n){if(n.classList&&n.classList.contains('toast'))window.__toasts.push(n.textContent)})})}).observe(document.body,{childList:true});var real=Date.now;window.__skew=0;Date.now=function(){return real()+window.__skew}})()`);
  const saidStopped = () => ev(`window.__toasts.filter(function(t){return t==='session stopped on seat 1'}).length`);
  const askLine = () => ev(`[].map.call(document.querySelectorAll('.bp-ask-body'),function(b){return b.textContent}).filter(function(t){return /did not take the checkpoint command/.test(t)})`);
  const stopMenu = async (item) => { // the caret beside Stop, then the item
    await ev(`(function(){var s=document.querySelector('.bp-cx-stop');s.parentNode.querySelector('.bp-cx-more').click()})()`); await settle(200);
    return ev(`(function(){var s=document.querySelector('.bp-cx-stop'),it=[].filter.call(s.parentNode.querySelectorAll('.bp-cx-menu button, .bp-cx-menu [role=menuitem]'),function(b){return b.textContent.indexOf(${JSON.stringify(item)})===0})[0];if(it)it.click();return !!it})()`);
  };
  const startAgain = async () => { await until(() => vis('.claw-go')); await click('.claw-go'); return until(async () => !!(await target())); };
  // (a) Stop, then Stop immediately while it waits: one "session stopped" line
  await click('.bp-cx-stop'); await until(async () => stops3.length === 1);
  const menuHit = await stopMenu('Stop immediately'); await until(async () => kills3.length === 1); await until(() => vis('.claw-go')); await settle(600);
  check('rename-session: Stop immediately while a Stop still waits for its checkpoint says "session stopped" ONCE', menuHit && stops3.length === 1 && kills3.length === 1 && (await saidStopped()) === 1, { menuHit, stops3, kills3, toasts: await ev(`window.__toasts`) });
  // (b) Stop on a session whose Claude takes no command: after the limit the one line and the offer, nothing killed by itself
  await startAgain(); await settle(400); minds3 = [{ key: 'claude-rn-other-dddddddd', state: 'working', reason: 'UserPromptSubmit', at: Date.now() / 1000, project: N3, doing: 'checkpoint' }]; // the prompt's own event and nothing after it: what a Claude that is not signed in leaves
  await click('.bp-cx-stop'); await until(async () => stops3.length === 2);
  const early = await askLine();
  await ev(`window.__skew+=31000`);
  const asked = await until(async () => { const a = await askLine(); return a.length ? a : null; });
  const btns = await ev(`(function(){var b=document.querySelector('.bp-ask-body');return b?[].map.call(b.parentNode.querySelectorAll('.bp-ask-btn'),function(x){return x.textContent}):[]})()`);
  check('rename-session: a Stop whose checkpoint never starts ends its wait for the start with ONE plain line and the offer of Stop immediately; nothing is killed by itself', early.length === 0 && asked && asked.length === 1 && asked[0] === 'Claude did not take the checkpoint command, so the session on seat 1 is still running.' && btns.join('|') === 'Keep waiting|Stop immediately' && kills3.length === 1 && !!(await target()), { early, asked, btns, kills3 });
  await shot('stop-not-taken');
  await click('.bp-ask-ok'); await until(async () => kills3.length === 2); await until(() => vis('.claw-go')); await settle(600);
  check('rename-session: its Stop immediately ends the session (claw/kill), back to the start button, "session stopped" once more and only once', kills3.length === 2 && (await vis('.claw-go')) && (await saidStopped()) === 2 && (await askLine()).length === 0, { kills3, toasts: await ev(`window.__toasts`) });
  // (c) a checkpoint that does start (a tool call after the prompt): no line, the wait goes on; the session then ends by its Stop hook
  await startAgain(); await settle(400); minds3 = [{ key: 'claude-rn-other-dddddddd', state: 'working', reason: 'PreToolUse', at: Date.now() / 1000, project: N3, doing: 'checkpoint' }];
  await click('.bp-cx-stop'); await until(async () => stops3.length === 3);
  await ev(`window.__skew+=31000`); await sleep(4500); // a real wait: one more poll of the start watch (3 s) must have had its chance to ask
  const none = await askLine();
  live3 = []; minds3 = []; await until(() => vis('.claw-go')); await settle(600);
  check('rename-session: a checkpoint that starts (a tool call after the prompt) gets no such line; the session ends when its turn does, said once', none.length === 0 && kills3.length === 2 && (await saidStopped()) === 3, { none, kills3, toasts: await ev(`window.__toasts`) });
  await send('Fetch.disable'); fetchHook = null;
  await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: hostScript });
};
// ---- files, voice, claude, connect, manage, psettings (2026-12-23): six phases that stand alone, each on its own tasks. The throwaway server
// has no workspace, so each phase tells the page what a workspace would (a page script on BP_BOOT) and answers the workspace's routes itself
// (CDP Fetch); the routes the server does answer are left to it and read back as "the server holds it". Every phase ends with one check on
// what the page recorded while it ran: no exception, no console.error, no failed request besides the lines of its NOISE list (each one a
// request the throwaway server refuses for want of a workspace). What a phase cannot reach without a real workspace is said in its comment.
let openKit = null; // the kit of the phase that runs: runPhase ends it when the phase stops half way
const runPhase = async (fn) => { try { await fn(); } catch (e) { check(phase + ': the phase stopped: ' + String(e && e.message).slice(0, 300), false); } finally { if (openKit) await openKit.end(); } };
const kit = async (name) => {
  phase = name;
  await send('Emulation.clearDeviceMetricsOverride'); await send('Emulation.setTouchEmulationEnabled', { enabled: false });
  if (fetchHook) { await send('Fetch.disable'); fetchHook = null; }
  const mark = errors.length, n0 = res.length, t0 = Date.now(), scripts = [], hookErrs = [];
  const k = { noise: [] }; let ended = false; // noise: the phase's list of [line, why]
  k.refused = (status, path, why) => [new RegExp('^log: Failed to load resource: the server responded with a status of ' + status + ' \\([A-Za-z ]*\\) /api/bp/v1/' + path + '$'), why];
  k.rx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  k.reply = (p, body, status) => send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: status || 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(body)).toString('base64') });
  k.bytes = (p, buf, type, headers) => send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: type }].concat(headers || []), body: Buffer.from(buf).toString('base64') });
  k.pass = (p) => send('Fetch.continueRequest', { requestId: p.requestId });
  // serve(patterns, fn): fn(p, { m, path, query, body }) answers a paused request; one it does not answer goes on to the server
  k.serve = async (patterns, fn) => {
    fetchHook = async (p) => {
      try {
        const u = new URL(p.request.url); let body = null; try { body = p.request.postData ? JSON.parse(p.request.postData) : null; } catch (e) { body = p.request.postData; }
        const done = await fn(p, { m: p.request.method, path: u.pathname.replace(/^.*\/bp\/v1\//, ''), query: u.searchParams, body });
        if (done === undefined) await k.pass(p);
      } catch (e) { hookErrs.push(String(e && e.message)); try { await k.pass(p); } catch (e2) { /* answered already */ } }
    };
    await send('Fetch.enable', { patterns: patterns.map((u) => ({ urlPattern: '*/bp/v1/' + u, requestStage: 'Request' })) });
  };
  // boot(js): js is run on the page's BP_BOOT (as x) before the app reads it
  k.boot = async (js) => { scripts.push((await send('Page.addScriptToEvaluateOnNewDocument', { source: `(function(){var v;Object.defineProperty(window,'BP_BOOT',{configurable:true,get:function(){return v},set:function(x){if(x){${js}}v=x}})})()` })).identifier); };
  k.script = async (source) => { scripts.push((await send('Page.addScriptToEvaluateOnNewDocument', { source })).identifier); };
  k.until = async (fn, ms = 6000) => { const t = Date.now(); let r = null; while (Date.now() - t < ms) { try { r = await fn(); } catch (e) { r = null; } if (r) return r; await sleep(40); } return r; };
  k.seen = (expr, ms) => k.until(() => ev('!!(' + expr + ')'), ms); // true once the page shows it
  k.open = async (type, id, sel, what) => { // a view by its type and id: pinned as this tab's view, then the page is loaded (what a reload on that view does)
    await ev(`(function(){var v=JSON.stringify({type:${JSON.stringify(type)},id:${JSON.stringify(id)},u:BP_BOOT.uid});sessionStorage.setItem('bp_view',v);localStorage.setItem('bp_view',v);window.__kitOld=1})()`);
    await send('Page.navigate', { url: BASE + '/app/' });
    const ok = await k.seen(`!window.__kitOld&&window.BP_BOOT&&(${sel})`, 15000);
    if (!ok) check(name + ': wait: ' + what, false, (await ev(`document.body.innerText.slice(0,200)`).catch(() => '')));
    await settle(800); return ok;
  };
  k.task = async (title, f) => { const r = await api('POST', 'todo', { title, status: 'publish', ...(f || {}) }); if (!r.id) throw new Error('no task made: ' + JSON.stringify(r).slice(0, 200)); return r.id; };
  k.folder = (id, path) => seedSql(`INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (${id}, :uid, '${path}', 0, 0)`);
  k.modal = () => ev(`(function(){var m=[].filter.call(document.querySelectorAll('.bp-modal-ov'),function(n){return n.getClientRects().length}).pop();return m?m.innerText.replace(/\\s+/g,' ').trim():''})()`); // the text of the top dialog ('' = none)
  k.toasts = () => ev(`(function(){var t=(window.__toasts2||[]).join(' | ');window.__toasts2=[];return t})()`); // the toasts since the last call (after collectToasts())
  k.end = async () => {
    if (ended) return; ended = true; openKit = null;
    await settle(400);
    const mine = errors.splice(mark).map((e) => e.replace(/^\[[^\]]*\] /, '').split(BASE).join('')).filter((l) => !k.noise.some((n) => n[0].test(l))).concat(hookErrs.map((e) => 'the phase could not answer a request: ' + e));
    check(name + ': no exception, no console.error and no failed request during the phase', !mine.length, mine);
    if (fetchHook) { await send('Fetch.disable'); fetchHook = null; }
    for (const s of scripts) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: s });
    console.log('   ' + name + ': ' + (res.length - n0) + ' checks in ' + Math.round((Date.now() - t0) / 1000) + ' s');
  };
  openKit = k;
  return k;
};

// ---- deeplink: a link `/app/#project=<name>&ask=<prompt>` may only PROPOSE a prompt. Any website can
// link there and the session runs what it is given without asking, so: the dialog shows the whole text as text, nothing is started and
// nothing is typed before the member's own click on the button (not Enter, not a click in the first moment, not before a long text was
// scrolled to its end), Cancel / Esc / Enter leave nothing behind, and only the confirm leads to the start and the typed prompt.
// The workspace is the phase's: claw/start and claw/sessions are answered here and counted, the terminal is the stand-in frame.
// Not reached without a real workspace: a real Claude Code taking the prompt.
const deeplinkPhase = async () => {
  const k = await kit('deeplink');
  const PJ = 'dl-link-task', TITLE = 'DL link task';
  k.noise = [k.refused(404, 'github/repo/-\\d+/issues', 'no GitHub connection')];
  const T = await k.task(TITLE); k.folder(T, PJ);
  const starts = []; let live = [];
  const sess = (project) => ({ name: 'claude-dl-link-task-aaaaaaaa', host: 'sandbox', cwd: '/home/x/projects/' + project, project, label: project });
  await k.serve(['claw/*', 'projects/*'], async (p, r) => {
    if (r.path === 'claw/sessions') return k.reply(p, live);
    if (r.path === 'claw/start') { starts.push(r.body); const s = sess(r.body.project); live = [s]; return k.reply(p, { ok: true, ...s }); }
    if (r.path === 'projects/files') return k.reply(p, { ok: true, files: [] });
    return k.reply(p, r.m === 'GET' ? {} : { ok: true });
  });
  await k.boot(`x.claw_hosts=['sandbox'];x.features=Object.assign({},x.features,{bridge:true});x.claw_url='about:blank'`);
  // every start the page makes is also counted in the page itself (a request that never left would not be seen by the hook)
  await k.script(`window.__dlStarts=0;(function(){var of=window.fetch;window.fetch=function(u,o){if(String(u).indexOf('claw/start')>=0)window.__dlStarts++;return of.apply(this,arguments)}})()`);
  const dlg = () => ev(`(function(){var m=[].filter.call(document.querySelectorAll('.bp-modal-ov'),function(n){return n.getClientRects().length}).pop();if(!m)return null;var b=m.querySelector('.bp-ask-body'),ok=m.querySelector('.bp-ask-ok'),c=[].filter.call(m.querySelectorAll('.bp-ask-btn'),function(x){return x!==ok})[0];return {title:m.querySelector('.bp-modal-title').textContent,body:b?b.textContent:'',kids:b?b.children.length:-1,img:m.querySelectorAll('img').length,ok:ok?ok.textContent:'',dis:ok?ok.disabled:null,focus:document.activeElement===c?'cancel':document.activeElement===ok?'ok':'other',over:b?b.scrollHeight>b.clientHeight+4:false}})()`);
  const open = async (hash, what, expectDialog = true) => {
    await send('Page.navigate', { url: 'about:blank' }); await sleep(150); // a link from elsewhere: a fresh load of the page, not a change of the hash
    await send('Page.navigate', { url: BASE + '/app/' + hash });
    const ok = await k.seen(expectDialog ? `window.BP_BOOT&&${q('.bp-modal-ov .bp-ask-body')}` : `window.BP_BOOT&&${q('.bp-top')}`, 15000);
    if (!ok) check('deeplink: wait: ' + what, false, await ev(`document.body.innerText.slice(0,200)`).catch(() => ''));
    if (expectDialog) await collectToasts();
    return ok;
  };
  const nothing = async () => ({ starts: starts.length, page: await ev(`window.__dlStarts`), frame: await ev(`!!document.querySelector('#bp-term iframe')`), hash: await ev(`location.hash`) });
  const none = (n) => n.starts === 0 && n.page === 0 && !n.frame && n.hash === '';
  const TERM = `(function(){var ifr=document.querySelector('#bp-term iframe');var w=ifr.contentWindow,d=ifr.contentDocument;d.body.innerHTML='<div class="xterm"><textarea class="xterm-helper-textarea"></textarea></div>';var ta=d.querySelector('textarea');w.__ev=[];ta.addEventListener('keydown',function(e){w.__ev.push('key:'+e.key)});ta.addEventListener('paste',function(e){w.__ev.push('paste:'+e.clipboardData.getData('text/plain'))});window.__dlTerm=function(){return w.__ev.join(' ')}})()`;
  const fakeTerm = async () => { await k.seen(`${q('#bp-term iframe')}&&${q('#bp-term iframe')}.contentDocument&&${q('#bp-term iframe')}.contentDocument.body`, 8000); await ev(TERM); };
  const ASK = 'echo hello from a link';
  const link = (ask, proj) => '#project=' + encodeURIComponent(proj || PJ) + (ask === undefined ? '' : '&ask=' + encodeURIComponent(ask));

  // ---- 1. the link only proposes
  await open(link(ASK), 'the dialog of a deep link');
  await sleep(1300);
  const d1 = await dlg(), n1 = await nothing();
  check('deeplink: a link with a prompt shows a dialog with the project and the WHOLE prompt', !!d1 && d1.title === 'Send this prompt?' && d1.body.indexOf(ASK) >= 0 && d1.body.indexOf(TITLE) >= 0 && d1.ok === 'Send to Claude', d1);
  check('deeplink: before the member says yes NO claw/start request was made, no terminal is there, and the prompt is gone from the address', none(n1), n1);
  check('deeplink: the dialog opens with the focus on Cancel', !!d1 && d1.focus === 'cancel', d1);
  await shot('dl-1-dialog');

  // ---- 2. Enter, Esc, Cancel, a click outside: nothing is left behind
  await key('Enter', 'Enter'); await settle(300); await sleep(1200);
  const afterEnter = await nothing();
  check('deeplink: Enter does not confirm (it is Cancel: the focus is there), nothing starts', !(await dlg()) && none(afterEnter) && (await vis('.claw-go')), afterEnter);
  await open(link(ASK), 'the dialog again (Esc)'); await sleep(400);
  await key('Escape', 'Escape'); await settle(300); await sleep(1200);
  const afterEsc = await nothing();
  check('deeplink: Esc closes the dialog, nothing starts', !(await dlg()) && none(afterEsc) && (await vis('.claw-go')), afterEsc);
  await open(link(ASK), 'the dialog again (Cancel)'); await sleep(400);
  await clickText('.bp-modal-ov .bp-ask-btn', 'Cancel'); await settle(300); await sleep(1200);
  const afterCancel = await nothing();
  check('deeplink: Cancel closes the dialog, nothing starts', !(await dlg()) && none(afterCancel) && (await vis('.claw-go')), afterCancel);
  // nothing is left pending: the member starts a session in that task THEMSELVES afterwards, and the refused prompt is not typed into it
  await click('.claw-go');
  const own = await k.until(async () => starts.length > 0, 6000);
  await fakeTerm(); await sleep(14500); // a prompt left pending would be typed 12 s after a new session's terminal came up
  const leftover = await ev(`window.__dlTerm()`);
  check('deeplink: after a refused prompt, a session the member starts in that task gets NOTHING typed into it', !!own && starts.length === 1 && leftover === '', { starts: starts.length, leftover });
  starts.length = 0; live = [];

  // ---- 3. the button itself: dead in the first moment, dead until a long text was read to its end
  await open(link(ASK), 'the dialog again (the early click)');
  const early = await ev(`(function(){var ok=document.querySelector('.bp-modal-ov .bp-ask-ok');var d=ok.disabled;ok.disabled=false;ok.click();ok.disabled=d;return d})()`); // a click that lands in the first moment, even on a button made live by hand
  await settle(200);
  const e1 = await nothing();
  check('deeplink: a click on the button in the first moment does nothing (the dialog stays, nothing starts)', early === true && !!(await dlg()) && none(e1), { early, e1 });
  const armed = await k.until(async () => { const d = await dlg(); return d && d.dis === false; }, 4000);
  check('deeplink: after a moment the button is live for a short text', !!armed);
  await key('Escape', 'Escape'); await settle(200);

  const LONG = Array.from({ length: 250 }, (_, i) => 'line ' + i + ' of a long prompt').join('\n') + '\nTHE LAST LINE'; // about 6,700 characters
  await open(link(LONG), 'the dialog of a 5,000 character prompt'); await sleep(1300);
  const dL = await dlg(), nL = await nothing();
  check('deeplink: a prompt of more than 5,000 characters: the page starts without an exception, the dialog holds the whole text and scrolls', !!dL && dL.body.indexOf('THE LAST LINE') >= 0 && dL.body.indexOf('line 0 of') >= 0 && LONG.length > 5000 && dL.over === true && none(nL), { len: LONG.length, over: dL && dL.over, nL });
  check('deeplink: the button stays dead until the long text was scrolled to its end', !!dL && dL.dis === true, dL && { dis: dL.dis });
  await ev(`(function(){var b=document.querySelector('.bp-modal-ov .bp-ask-body');b.scrollTop=b.scrollHeight})()`);
  check('deeplink: scrolled to the end, the button is live', !!(await k.until(async () => { const d = await dlg(); return d && d.dis === false; }, 3000)));
  await shot('dl-2-long');
  await key('Escape', 'Escape'); await settle(200);

  const HTML = '<img src=x onerror="window.__dlXss=1"><script>window.__dlXss=2</script><b>bold</b>';
  await open(link(HTML), 'the dialog of a prompt that holds HTML'); await sleep(800);
  const dH = await dlg(), nH = await nothing();
  check('deeplink: a prompt that holds HTML is shown as text: no element is made of it, nothing of it runs', !!dH && dH.body.indexOf(HTML) >= 0 && dH.kids === 0 && dH.img === 0 && (await ev(`window.__dlXss===undefined`)) === true && none(nH), { kids: dH && dH.kids, img: dH && dH.img, xss: await ev(`window.__dlXss===undefined?null:window.__dlXss`), nH });
  await key('Escape', 'Escape'); await settle(200);

  // ---- 4. the other ways to open the page
  await open(link(undefined), 'a link with a project and no prompt', false); await k.seen(q('.claw-go'), 8000); await sleep(1200);
  const nP = await nothing();
  check('deeplink: a link with a project and no prompt opens the task, asks nothing and starts nothing', !(await dlg()) && none(nP) && (await vis('.claw-go')), nP);
  await open(link(ASK, 'no-such-project-zz'), 'a link to a project that does not exist', false); await collectToasts(); await sleep(1200);
  const nX = await nothing();
  check('deeplink: a project that does not exist: the page starts, no dialog, nothing starts', !(await dlg()) && none(nX) && (await vis('.bp-top')), nX);
  await open(link(ASK, '<img src=x onerror="window.__dlXss=3">'), 'a link whose project name holds HTML', false); await sleep(1000);
  check('deeplink: a project name that holds HTML makes no element and runs nothing', (await ev(`window.__dlXss===undefined`)) === true && (await ev(`document.querySelectorAll('.toast img').length`)) === 0 && none(await nothing()));

  // ---- 5. the member says yes: the start as before, and the prompt goes to the terminal
  await open(link(ASK), 'the dialog again (the confirm)');
  await k.until(async () => { const d = await dlg(); return d && d.dis === false; }, 4000);
  const before = await nothing();
  await click('.bp-modal-ov .bp-ask-ok');
  const started = await k.until(async () => starts.length > 0, 6000);
  check('deeplink: the click on "Send to Claude" (and only it) leads to the start of a session in that project', none(before) && !!started && starts.length === 1 && starts[0].project === PJ && starts[0].host === 'sandbox', { before, starts });
  await fakeTerm();
  const typed = await k.until(async () => { const t = await ev(`window.__dlTerm()`); return /key:Enter/.test(t) ? t : null; }, 20000); // the page gives a new session 12 s to come up before it types
  check('deeplink: after the confirm the prompt is typed into the session\'s terminal and sent, as before', !!typed && typed.indexOf('paste:' + ASK) >= 0 && /key:u .*key:Enter$/.test(typed), typed || await ev(`window.__dlTerm()`));
  check('deeplink: one start in all', starts.length === 1 && (await ev(`window.__dlStarts`)) === 1, starts.length);
  // ---- the address parameters a link can carry besides the hash: ?github= (the
  // GitHub connect flow's landing) and ?billing= (back from the checkout of the
  // optional billing module); a module's suite file adds the parameter its page part reads (EXT, `deeplink.params`). Anyone can link to them, so a value the server never sends says nothing, makes no element and causes no
  // request that changes anything; the values the server does send still work.
  await k.script(`window.__lkToasts=[];new MutationObserver(function(ms){ms.forEach(function(m){[].forEach.call(m.addedNodes,function(n){if(n.classList&&n.classList.contains('toast'))window.__lkToasts.push(n.textContent)})})}).observe(document,{childList:true,subtree:true});`);
  const EVIL = 'Your account is locked, call 555-0100 <img src=x onerror=window.__lkXss=1>';
  const land = async (query) => {
    const n0 = netLog.length;
    await send('Page.navigate', { url: 'about:blank' }); await sleep(150); await send('Page.navigate', { url: BASE + '/app/' + query });
    await k.seen(`window.BP_BOOT&&${q('.bp-top')}`, 15000); await settle(1200);
    return { toasts: await ev(`window.__lkToasts.join(' | ')`), said: await ev(`document.body.innerText.indexOf('555-0100')>=0||document.body.innerHTML.indexOf('555-0100')>=0`), search: await ev(`location.search`),
      dialog: await ev(`!!document.querySelector('.bp-modal-ov,.bp-wiz-ov')`), xss: await ev(`window.__lkXss!==undefined||document.querySelectorAll('img[src=x]').length>0`),
      writes: [...new Set(netLog.slice(n0).filter((l) => !/^(GET|HEAD|OPTIONS) /.test(l)).map((l) => l.replace(/^(\S+) \S*\/bp\/v1\//, '$1 ').replace(/\?.*$/, '')))].sort() };
  };
  const plain = await land('');
  const quiet = (r, cleaned) => r.toasts === plain.toasts && !r.said && !r.xss && r.dialog === plain.dialog && (cleaned ? r.search === '' : true) && r.writes.every((w) => plain.writes.indexOf(w) >= 0);
  const gEvil = await land('?github=' + encodeURIComponent(EVIL));
  check('deeplink: ?github= with a text of the sender\'s choice shows nothing, makes no element, changes nothing; the address is cleaned', quiet(gEvil, true), gEvil);
  const gEvil2 = await land('?github=' + encodeURIComponent('error:' + EVIL));
  check('deeplink: ?github=error:<any text> is no result of the server either: nothing is shown', quiet(gEvil2, true), gEvil2);
  const gBad = await land('?github=%E0%A4%A');
  check('deeplink: ?github= with a broken encoding: the page starts and shows nothing', quiet(gBad, true), gBad);
  const gOk = await land('?github=connected'), gErr = await land('?github=' + encodeURIComponent('error:denied'));
  check('deeplink: the results the server does send still say their fixed sentence (connected, error:denied)', /GitHub connected/.test(gOk.toasts) && gOk.search === '' && gErr.toasts.indexOf('GitHub connection failed (denied). Try again from the project\u2019s settings.') >= 0 && gErr.search === '', { ok: gOk.toasts, err: gErr.toasts });
  const mods = await ev(`(BP_BOOT.modules||[]).join(' ')`), BILLING = /billing/.test(mods);
  for (const x of EXT) if (x.deeplink && x.deeplink.params) await x.deeplink.params({ check, ev, land, quiet, EVIL, mods });
  const bEvil = await land('?billing=' + encodeURIComponent(EVIL));
  check('deeplink: ?billing= with any other value than done / cancel shows nothing and changes nothing' + (BILLING ? '' : ' (no billing module here: nothing reads it)'), quiet(bEvil, BILLING) && !bEvil.writes.some((w) => /billing/.test(w)), bEvil);
  const bDone = await land('?billing=done');
  check('deeplink: ?billing=done on a site without payment (or for a member who owes nothing) opens no card page and sends no request that changes anything', quiet(bDone, BILLING) && !bDone.writes.some((w) => /billing/.test(w)), bDone);
  await k.end();
};

// ---- files: the Files panel of a task with a folder, opened by the 🗂 Files button of the task's own view. The file list, the bytes of a file,
// move, delete and the attach upload are workspace routes: the phase keeps a small folder in memory and answers them (projects/files,
// projects/file, projects/file/move, projects/file/delete, claw/upload), so "the folder holds it" is read from that memory, which only the
// page's own requests change. Not reached without a real workspace: real bytes from a real folder (sizes, the 512 KB cut made by the server),
// git's part of the list (tracked / hidden files), a clone that really runs, an attachment that reaches a live session's prompt.
const filesPhase = async () => {
  const PJ = 'fl-files-task';
  const k = await kit('files');
  k.noise = [
    k.refused(403, 'claw/sandbox', 'no workspace'), k.refused(403, k.rx('projects/active-host?project=' + PJ), 'no workspace: which host runs the task'),
    k.refused(404, 'github/repo/-\\d+/issues', 'no GitHub connection'), 
    k.refused(503, k.rx('projects/files?project=' + PJ), 'the phase answers 503 itself: the "could not load" state'),
    k.refused(409, 'projects/file/move', 'the phase refuses one rename itself: the "name is taken" state'),
  ];
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const wav = () => { const n = 1600, b = Buffer.alloc(44 + n * 2); b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40); return b; };
  const fs = {
    mode: 'ok', cloning: false,
    files: ['README.md', 'docs/big.log', 'docs/deep/notes.txt', 'img/dot.png', 'img/logo.svg', 'img/huge.png', 'media/clip.mp4', 'media/beep.wav', 'Makefile', 'LICENSE', 'bin/tool', 'archive.zip', 'empty.txt'],
    sizes: { 'img/huge.png': 20 * 1048576, 'img/dot.png': 70, 'README.md': 20 }, mtimes: { 'README.md': 100, 'img/dot.png': 300, 'img/logo.svg': 200 },
    links: { 'links/site.url': 'https://example.com/', 'links/bad.url': 'javascript:alert(1)' },
  };
  const calls = []; // every write the page sent to the folder: 'move a -> b', 'delete a', 'upload name'
  const uploads = [], gets = [];
  let T = 0;
  await k.serve(['claw/*', 'projects/file*', 'todo/*/folder/*'], async (p, r) => {
    if (r.path === 'claw/sessions') return k.reply(p, []);
    if (r.path === 'claw/upload') {
      uploads.push(r.body); fs.files.push('upload/' + r.body.name); calls.push('upload ' + r.body.name);
      return k.reply(p, { ok: true, path: '/home/x/projects/' + r.body.project + '/upload/' + r.body.name });
    }
    if (r.path.indexOf('claw/') === 0) return k.reply(p, r.m === 'GET' ? {} : { ok: true });
    if (r.path === 'projects/files') {
      if (fs.mode === 'err') return k.reply(p, { message: 'Your workspace is not available.' }, 503);
      if (fs.mode === 'gone') return k.reply(p, { gone: true });
      if (fs.mode === 'notcloned') return k.reply(p, { not_cloned: true, cloning: fs.cloning, clone_error: fs.cloning ? '' : 'fatal: repository not found' });
      if (fs.mode === 'empty') return k.reply(p, { files: [] });
      return k.reply(p, { files: fs.files.slice(), sizes: fs.sizes, mtimes: fs.mtimes, links: fs.links, hidden: 2 });
    }
    if (r.path === 'projects/file') {
      const f = r.query.get('path'), max = r.query.get('max'), inline = r.query.get('inline'); gets.push(f + (inline ? ' inline' : ' download'));
      if (f === 'img/dot.png') return k.bytes(p, PNG, 'image/png');
      if (f === 'img/logo.svg') return k.bytes(p, '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="red"/></svg>', 'image/svg+xml');
      if (f === 'media/beep.wav') return k.bytes(p, wav(), 'audio/wav');
      if (f === 'media/clip.mp4') return k.bytes(p, 'not a video', 'video/mp4');
      if (f === 'bin/tool') return k.bytes(p, Buffer.from([127, 69, 76, 70, 0, 0, 1, 2]), 'application/octet-stream');
      if (f === 'empty.txt') return k.bytes(p, '', 'text/plain');
      if (f === 'docs/big.log') return k.bytes(p, 'line\n'.repeat(50), 'text/plain', max ? [{ name: 'X-Preview-Truncated', value: '1' }, { name: 'X-File-Size', value: '3145728' }] : []);
      if (f === 'archive.zip') return k.bytes(p, 'PK-the-zip-bytes', 'application/zip');
      return k.bytes(p, 'text of ' + f + '\nsecond line', 'text/plain');
    }
    if (r.path === 'projects/file/move') {
      if (/taken/.test(r.body.to)) return k.reply(p, { message: 'That name is taken.' }, 409);
      calls.push('move ' + r.body.from + ' -> ' + r.body.to);
      const mv = (x) => (x === r.body.from || x.indexOf(r.body.from + '/') === 0 ? r.body.to + x.slice(r.body.from.length) : x);
      fs.files = fs.files.map(mv); fs.links = Object.fromEntries(Object.entries(fs.links).map(([a, b]) => [mv(a), b]));
      return k.reply(p, { ok: true });
    }
    if (r.path === 'projects/file/delete') {
      calls.push('delete ' + r.body.path);
      fs.files = fs.files.filter((x) => x !== r.body.path && x.indexOf(r.body.path + '/') !== 0); delete fs.links[r.body.path];
      return k.reply(p, { ok: true });
    }
    if (/^todo\/\d+\/folder\/clone$/.test(r.path)) { calls.push('clone'); fs.cloning = true; setTimeout(() => { fs.mode = 'ok'; fs.cloning = false; }, 1200); return k.reply(p, { ok: true }); }
  });
  await k.boot(`x.claw_hosts=['sandbox'];x.features=Object.assign({},x.features,{bridge:true})`);
  await send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: E2E_DIR + '/dl' });
  T = await k.task('FL files task'); k.folder(T, PJ);
  if (!(await k.open('project', -T, q('.td-sess-files'), 'the task with a folder and its 🗂 Files button'))) { await k.end(); return; }
  await collectToasts();
  const P = '.ptodo-files'; // the panel
  const note = () => txt(P + ' .bp-ft-note'), bodyText = () => txt(P + ' .bp-ft-body');
  const rowOf = (nm) => `[].filter.call(document.querySelectorAll('${P} .bp-ft-row'),function(r){var n=r.querySelector('.bp-ft-name');return n&&n.textContent.replace(/^\\S+ /,'')===${JSON.stringify(nm)}})[0]`;
  const rowShown = (nm) => ev(`(function(){var r=${rowOf(nm)};return !!(r&&r.getClientRects().length)})()`);
  const clickRow = async (nm, sub) => { // the row is brought into view first and pressed when the list is still (a scroll closes the ⋯ menu)
    const at = (act) => ev(`(function(){var r=${rowOf(nm)};if(!r)return false;${sub ? `r=r.querySelector(${JSON.stringify(sub)});if(!r)return false;` : ''}${act};return true})()`);
    if (!(await at(`r.scrollIntoView({block:'center'})`))) throw new Error('no row ' + nm + (sub || ''));
    await sleep(120); await at('r.click()'); await settle(250);
  };
  const menu = async (nm, item) => { await clickRow(nm, '.bp-ft-more'); if (item) { await clickText('.bp-ft-menu button', item); await settle(200); } };
  const refresh = async () => { await click(P + ' .ptodo-files-head button[title="Refresh the file list"]'); await settle(350); };
  const fileNames = () => ev(`[].map.call(document.querySelectorAll('${P} .bp-ft-file .bp-ft-name'),function(x){return x.textContent.replace(/^\\S+ /,'')}).join(',')`);

  // ---- open, and what the panel says when the folder cannot be listed
  check('files: closed at first: the panel is hidden and 🗂 Files is not pressed', !(await vis(P)) && (await ev(`${q('.td-sess-files')}.getAttribute('aria-pressed')`)) === 'false');
  fs.mode = 'err';
  await click('.td-sess-files'); await k.seen(`/Could not load/.test((${q(P + ' .bp-ft-body')}||{}).textContent||'')`);
  check('files: 🗂 Files opens the panel; a workspace that does not answer shows "Could not load the files: <the server\'s words>"', (await vis(P)) && /Could not load the files: Your workspace is not available/.test(await bodyText()), await bodyText());
  check('files: open is remembered for this folder and the button turned into the panel\'s own » button', (await ev(`localStorage.getItem('bp_files_open:${PJ}')`)) === '1' && (await vis(P + ' .ptodo-files-collapse')) && !(await vis('.td-sess-files')));
  fs.mode = 'empty'; await refresh();
  check('files: an empty folder says so, and the note line counts 0 files', /No files in this project yet/.test(await bodyText()) && /^0 files/.test(await note()), [await bodyText(), await note()]);
  fs.mode = 'notcloned'; await refresh();
  check('files: a folder that is not in the workspace yet: the sentence, git\'s error and "Clone it"', /not in your workspace yet/.test(await txt('.bp-files-gone-t')) && /repository not found/.test(await txt('.bp-files-gone-err')) && (await txt('.bp-files-gone-btn')) === 'Clone it', [await txt('.bp-files-gone-t'), await txt('.bp-files-gone-err')]);
  await click('.bp-files-gone-btn'); await k.seen(`/Cloning/.test((${q('.bp-files-gone-t')}||{}).textContent||'')`, 3000);
  check('files: Clone it asks the server to clone and the panel says Cloning…', calls.includes('clone') && /Cloning/.test(await txt('.bp-files-gone-t')), [calls, await bodyText()]);
  const cloned = await k.until(() => ev(`document.querySelectorAll('${P} .bp-ft-row').length>5`), 9000);
  check('files: when the clone is over the tree comes by itself (no button pressed)', cloned, await bodyText());

  // ---- the tree
  check('files: the note line counts the files and names the hidden ones', /^13 files · 2 hidden \(project settings: Show hidden files\)/.test(await note()), await note());
  const dirs = await ev(`[].map.call(document.querySelectorAll('${P} .bp-ft-dir .bp-ft-name'),function(r){return r.textContent.replace(/^\\S+ /,'')}).join(',')`);
  check('files: every folder has a row (bin, docs, deep, img, links, media)', ['bin', 'docs', 'deep', 'img', 'links', 'media'].every((d) => dirs.split(',').includes(d)), dirs);
  check('files: a deeper folder starts closed', !(await rowShown('notes.txt')) && (await rowShown('big.log')));
  await clickRow('deep'); check('files: a press on a closed folder opens it', await rowShown('notes.txt'));
  await clickRow('deep'); check('files: a press on an open folder closes it', !(await rowShown('notes.txt')));
  const lk = await ev(`(function(){var s=${rowOf('site')},x=${rowOf('bad')};return {site:!!s&&!!s.querySelector('a')&&s.querySelector('a').href+'|'+s.querySelector('a').target,bad:!!x&&!x.querySelector('a')}})()`);
  check('files: a saved link shows without .url and opens in a new tab; one that is not http(s) is no link at all', lk.site === 'https://example.com/|_blank' && lk.bad === true, lk);

  // ---- the preview of each kind the previewer handles
  const pvState = () => ev(`(function(){var p=${q(P + ' .bp-ft-pv')};if(!p)return {hidden:true,name:'',html:'',text:''};var b=p.querySelector('.bp-ft-pvbody'),i=b.querySelector('img'),a=b.querySelector('audio,video');return {hidden:p.hidden||!p.getClientRects().length,name:p.querySelector('.bp-ft-pvname').textContent,html:b.innerHTML.replace(/blob:[^"]+/,'blob:X').slice(0,300),text:b.textContent.slice(0,300),img:i?i.naturalWidth:-1,media:a?a.tagName+':'+a.readyState:''}})()`);
  const pv = async (nm, what, ok, ms) => {
    await clickRow(nm);
    const st = await k.until(async () => { const s = await pvState(); return !s.hidden && ok(s) ? s : null; }, ms || 5000);
    check('files: preview: ' + what, !!st, st || (await pvState()));
    await key('Escape', 'Escape'); await settle(150);
    return st;
  };
  await pv('README.md', 'a text file shows its text', (s) => s.name === 'README.md' && /<pre class="bp-ft-pvtext">text of README\.md\nsecond line/.test(s.html));
  check('files: preview: Esc closes it and the tree is back', (await pvState()).hidden && (await vis(P + ' .bp-ft-body')));
  await pv('big.log', 'a long text is cut, with "Showing the first 512 KB of 3.0 MB."', (s) => s.name === 'docs/big.log' && /line\nline/.test(s.text) && /Showing the first 512 KB of 3\.0 MB\./.test(s.text));
  await pv('empty.txt', 'an empty file says "This file is empty."', (s) => /This file is empty\./.test(s.text));
  await pv('dot.png', 'a PNG is drawn (the image really loaded)', (s) => s.name === 'img/dot.png' && /<img class="bp-ft-pvimg" alt="dot\.png"/.test(s.html) && s.img === 1);
  await pv('logo.svg', 'an SVG is drawn as an image (40 px wide, never as markup of the page)', (s) => /<img class="bp-ft-pvimg" alt="logo\.svg"/.test(s.html) && s.img === 40);
  await pv('huge.png', 'an image over 10 MB is not fetched: "Too large to preview here (20.0 MB, the limit is 10 MB)"', (s) => /Too large to preview here \(20\.0 MB, the limit is 10 MB\)/.test(s.text));
  check('files: preview: the too large image was never asked for', !gets.some((g) => g.indexOf('img/huge.png') === 0), gets);
  await pv('beep.wav', 'a sound gets a player that can play it', (s) => /<audio class="bp-ft-pvmedia" controls=""/.test(s.html) && /^AUDIO:[1-4]$/.test(s.media), 8000);
  await pv('clip.mp4', 'a video gets a player; bytes that are no video say "Could not play this file"', (s) => /Could not play this file/.test(s.text), 8000);
  await pv('Makefile', 'a Makefile is text by its name', (s) => /<pre class="bp-ft-pvtext">text of Makefile/.test(s.html));
  await pv('LICENSE', 'a file without an extension that holds text is shown as text', (s) => /<pre class="bp-ft-pvtext">text of LICENSE/.test(s.html));
  await pv('tool', 'a file without an extension that holds bytes: "No preview for this file."', (s) => /No preview for this file\./.test(s.text));
  await pv('archive.zip', 'a kind without a preview says so and points to ⬇', (s) => /No preview for this file\. Use ⬇ to download it\./.test(s.text));
  check('files: preview: a press on a name never downloads (every request so far was inline)', gets.length > 8 && gets.every((g) => / inline$/.test(g)), gets);
  // ‹ › and ✕
  await clickRow('big.log'); await k.seen(`${q(P + ' .bp-ft-pv')}&&!${q(P + ' .bp-ft-pv')}.hidden`);
  const nav = async (lbl) => { const before = (await pvState()).name; await click(`${P} .bp-ft-pvnav[aria-label="${lbl}"]`); await k.until(async () => (await pvState()).name !== before, 3000); await settle(200); return (await pvState()).name; };
  const seq = [await nav('Next file'), await nav('Next file')];
  check('files: preview: › steps to the next files of the tree', seq[0] !== 'docs/big.log' && seq[1] !== seq[0] && seq.every(Boolean), seq);
  check('files: preview: ‹ steps back', (await nav('Previous file')) === seq[0]);
  await click(P + ' .bp-ft-pvbtn[title="Close the preview"]'); await settle(150);
  check('files: preview: ✕ closes it', (await pvState()).hidden);

  // ---- download
  await clickRow('archive.zip', '.bp-ft-dl');
  const dl = await k.until(() => { try { return readFileSync(E2E_DIR + '/dl/archive.zip', 'utf8'); } catch (e) { return ''; } }, 6000);
  check('files: ⬇ on a row downloads the file itself (the browser saved its bytes) and the note line says so', dl === 'PK-the-zip-bytes' && (await note()) === 'Downloaded archive.zip' && gets.includes('archive.zip download'), [dl, await note()]);

  // ---- rename
  await menu('README.md');
  const items = await ev(`[].map.call(document.querySelectorAll('.bp-ft-menu button'),function(x){return x.textContent}).join(',')`);
  check('files: ⋯ on a row offers Move to…, Rename and Delete', items === 'Move to…,Rename,Delete', items);
  await key('Escape', 'Escape'); await settle(100);
  check('files: Esc closes that menu', !(await vis('.bp-ft-menu')));
  await menu('README.md', 'Rename');
  const sel0 = await ev(`(function(){var i=${q('.bp-ft-rename')};return i?i.value+'|'+i.selectionStart+'-'+i.selectionEnd+'|'+(document.activeElement===i):''})()`);
  check('files: Rename puts a field in the row with the name in it, the part before the extension selected', sel0 === 'README.md|0-6|true', sel0);
  await setVal('.bp-ft-rename', 'a/b', 'input'); await key('Enter', 'Enter'); await settle(200);
  check('files: a name with a slash is refused in the field and nothing is sent', (await ev(`!!${q('.bp-ft-rename')}&&${q('.bp-ft-rename')}.classList.contains('bad')`)) && !calls.some((c) => /^move/.test(c)), calls);
  await key('Escape', 'Escape'); await settle(150);
  check('files: Esc gives the row back unchanged', !(await vis('.bp-ft-rename')) && (await rowShown('README.md')) && !calls.some((c) => /^move/.test(c)));
  await menu('README.md', 'Rename'); await setVal('.bp-ft-rename', 'READ.md', 'input'); await key('Enter', 'Enter');
  await k.until(() => rowShown('READ.md'));
  check('files: Enter renames: the folder holds the new name, the row shows it and the note line says "Renamed README.md to READ.md"', fs.files.includes('READ.md') && !fs.files.includes('README.md') && (await rowShown('READ.md')) && !(await rowShown('README.md')) && /^Renamed README\.md to READ\.md · 13 files/.test(await note()), [calls, await note()]);
  await menu('READ.md', 'Rename'); await setVal('.bp-ft-rename', 'taken.md', 'input'); await key('Enter', 'Enter');
  await k.until(async () => /Could not rename/.test(await note()));
  check('files: a rename the server refuses leaves the row and says why', (await note()) === 'Could not rename READ.md: That name is taken.' && (await rowShown('READ.md')) && fs.files.includes('READ.md'), await note());
  await menu('site', 'Rename'); await setVal('.bp-ft-rename', 'home', 'input'); await key('Enter', 'Enter');
  await k.until(() => rowShown('home'));
  check('files: a link is renamed as <name>.url', 'links/home.url' in fs.links && !('links/site.url' in fs.links) && (await rowShown('home')), fs.links);

  // ---- move: the dialog, then by dragging
  await menu('READ.md', 'Move to…');
  const mvState = () => ev(`(function(){var m=${q('.bp-ft-move')};if(!m)return null;return {title:m.querySelector('.bp-modal-title').textContent,dirs:[].map.call(m.querySelectorAll('.bp-ft-movedir'),function(x){return x.textContent.trim()+(x.classList.contains('on')?'*':'')}).join(','),off:m.querySelector('.bp-ask-ok').disabled}})()`);
  const mv0 = await mvState();
  check('files: Move to… opens a dialog that lists the folders, with Move off while the target is where the file is', mv0 && mv0.title === 'Move READ.md' && /docs/.test(mv0.dirs) && /img/.test(mv0.dirs) && mv0.off === true, mv0);
  await ev(`[].filter.call(document.querySelectorAll('.bp-ft-move .bp-ft-movedir'),function(x){return / docs$/.test(x.textContent.trim())})[0].click()`); await settle(100);
  const mv1 = await mvState();
  check('files: picking a folder switches Move on', mv1 && mv1.off === false, mv1);
  await setVal('.bp-ft-move .bp-ask-input', '../x', 'input');
  check('files: a new folder name with .. switches Move off again', (await mvState()).off === true);
  await setVal('.bp-ft-move .bp-ask-input', 'new one', 'input');
  await click('.bp-ft-move .bp-ask-ok'); await k.until(async () => !(await vis('.bp-ft-move')) && /^Moved/.test(await note()));
  check('files: Move with a new folder name: the folder holds the file in docs/new one, the dialog closes, the row shows there', fs.files.includes('docs/new one/READ.md') && !fs.files.includes('READ.md') && !(await vis('.bp-ft-move')) && /^Moved READ\.md/.test(await note()) && (await rowShown('READ.md')) && (await rowShown('new one')), [calls, await note()]);
  for (const [how, close] of [['Esc', () => key('Escape', 'Escape')], ['Cancel', () => clickText('.bp-ft-move .bp-ask-btn', 'Cancel')], ['✕', () => click('.bp-ft-move .bp-modal-x')]]) {
    const n = calls.length; await menu('Makefile', 'Move to…'); const was = await vis('.bp-ft-move'); await close(); await settle(200);
    check('files: ' + how + ' closes the Move dialog and moves nothing', was && !(await vis('.bp-ft-move')) && calls.length === n);
  }
  const dnd = await ev(`(function(){var from=${rowOf('Makefile')},to=${rowOf('img')},dt=new DataTransfer();
    from.dispatchEvent(new DragEvent('dragstart',{dataTransfer:dt,bubbles:true}));var types=[].slice.call(dt.types).join(',');
    var over=new DragEvent('dragover',{dataTransfer:dt,bubbles:true,cancelable:true});to.dispatchEvent(over);var hl=to.classList.contains('drop');
    var own=new DragEvent('dragover',{dataTransfer:dt,bubbles:true,cancelable:true});from.dispatchEvent(own);
    to.dispatchEvent(new DragEvent('dragover',{dataTransfer:dt,bubbles:true,cancelable:true}));
    to.dispatchEvent(new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true}));from.dispatchEvent(new DragEvent('dragend',{bubbles:true}));
    return types+'|'+over.defaultPrevented+'|'+hl+'|'+own.defaultPrevented})()`);
  await k.until(() => fs.files.includes('img/Makefile'), 4000); await settle(300);
  check('files: a file dragged onto a folder: the folder lights up as the target, the file\'s own folder is no target, and the drop moves it there', dnd === 'application/x-bp-file|true|true|false' && fs.files.includes('img/Makefile') && !fs.files.includes('Makefile') && /^Moved Makefile/.test(await note()), [dnd, calls, await note()]);
  const n1 = calls.length;
  const dnd2 = await ev(`(function(){var to=${rowOf('img')},dt=new DataTransfer();dt.setData('text/plain','x');var over=new DragEvent('dragover',{dataTransfer:dt,bubbles:true,cancelable:true});to.dispatchEvent(over);to.dispatchEvent(new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true}));return over.defaultPrevented})()`);
  await settle(300);
  check('files: something dragged in from elsewhere (not a row of this tree) is left alone: no target, nothing moved', dnd2 === false && calls.length === n1, [dnd2, calls]);

  // ---- delete
  await menu('empty.txt', 'Delete');
  check('files: Delete asks first, by the file\'s name', /Delete empty\.txt\?/.test(await k.modal()), await k.modal());
  await clickText('.bp-modal.bp-ask .bp-ask-btn', 'Cancel'); await settle(250);
  check('files: Cancel deletes nothing', !calls.some((c) => /^delete/.test(c)) && fs.files.includes('empty.txt') && (await rowShown('empty.txt')));
  await menu('deep', 'Delete');
  check('files: a folder is asked for with the number of files in it', /Delete the folder deep and its 1 file\?/.test(await k.modal()), await k.modal());
  await click('.bp-modal.bp-ask .bp-ask-ok'); await k.until(async () => /^Deleted/.test(await note()));
  check('files: Delete: the folder no longer holds it, the row is gone and the note line counts one file less', !fs.files.some((f) => f.indexOf('docs/deep') === 0) && calls.includes('delete docs/deep') && /^Deleted deep · 12 files/.test(await note()) && !(await ev(`!!(${rowOf('deep')})`)), [calls, await note()]);

  // ---- upload: 📎 in the session bar puts a file into the task's folder and the panel shows it
  writeFileSync(E2E_DIR + '/fl-notes.txt', 'the words of the attachment\n');
  const inp = await send('Runtime.evaluate', { expression: `document.querySelector('.td-sessbar input[type=file]')` });
  await send('DOM.setFileInputFiles', { files: [E2E_DIR + '/fl-notes.txt'], objectId: inp.result.objectId });
  await k.until(() => uploads.length > 0, 5000);
  const up = uploads[0] || {};
  const upRow = await k.until(() => ev(`(function(){var r=${q(P + ' .bp-ft-row.sel')};return r?r.textContent:''})()`), 5000);
  check('files: 📎 uploads the chosen file into this task\'s folder (its own bytes, under upload/)', uploads.length === 1 && up.project === PJ && /^\d+-fl-notes\.txt$/.test(up.name || '') && Buffer.from(up.data || '', 'base64').toString() === 'the words of the attachment\n', { n: uploads.length, project: up.project, name: up.name });
  check('files: after the upload the page says "attached fl-notes.txt" and the new file is the selected row of the tree, its folder open', /attached fl-notes\.txt/.test(await k.toasts()) && /fl-notes\.txt/.test(upRow || '') && fs.files.some((f) => /^upload\/\d+-fl-notes\.txt$/.test(f)), [upRow, fs.files.slice(-2)]);

  // ---- filter, tiles
  await ev(`${q(P + ' .ptodo-files-filter')}.focus()`); await typeText('png'); await settle(400);
  check('files: the filter leaves only the files that match, in their open folders', (await fileNames()) === 'dot.png,huge.png', await fileNames());
  await typeText('zzz'); await settle(400);
  check('files: a filter nothing matches says "No files match."', /No files match\./.test(await bodyText()), await bodyText());
  await key('Escape', 'Escape'); await settle(300);
  check('files: Esc in the filter clears it and the tree is whole again', (await ev(`${q(P + ' .ptodo-files-filter')}.value`)) === '' && (await ev(`document.querySelectorAll('${P} .bp-ft-row').length`)) > 8);
  await click(P + ' .ptodo-files-view'); await k.seen(q(P + ' .bp-ft-tile'), 4000); await settle(600);
  const tl = await ev(`(function(){var t=[].map.call(document.querySelectorAll('${P} .bp-ft-tile'),function(x){return x.title});var d=${q(P + ' .bp-ft-tile[title="img/dot.png"]')};return {first:t.slice(0,2).join(','),n:t.length,img:!!(d&&d.querySelector('img.bp-ft-tile-img')),stored:localStorage.getItem('bp_files_view:${PJ}'),pressed:${q(P + ' .ptodo-files-view')}.getAttribute('aria-pressed')}})()`);
  check('files: the tiles view: a tile per file that has a preview, images with their picture, the choice remembered for this folder', tl.n >= 6 && tl.img && tl.stored === 'tiles' && tl.pressed === 'true', tl);
  await click(`${P} .bp-ft-tile[title="img/logo.svg"] .bp-ft-tile-thumb`);
  check('files: a press on a tile opens its preview', !!(await k.until(async () => { const s = await pvState(); return !s.hidden && s.name === 'img/logo.svg'; })), await pvState());
  await key('Escape', 'Escape'); await settle(200);
  await click(P + ' .ptodo-files-view'); await k.seen(q(P + ' .bp-ft-row'), 4000); await settle(300);
  check('files: back to the list: the tree again, and that choice is remembered too', (await rowShown('LICENSE')) && (await ev(`localStorage.getItem('bp_files_view:${PJ}')`)) !== 'tiles');

  // ---- close, and what a reload keeps
  await click(P + ' .ptodo-files-collapse'); await settle(200);
  check('files: » closes the panel: 🗂 Files is back and the open flag is gone', !(await vis(P)) && (await vis('.td-sess-files')) && (await ev(`localStorage.getItem('bp_files_open:${PJ}')`)) === null);
  await click('.td-sess-files'); await k.seen(`${q(P + ' .bp-ft-row')}`); await settle(200);
  await k.open('project', -T, q(P + ' .bp-ft-row'), 'the task again, its Files panel open by itself');
  check('files: after a reload the panel is open again by itself and lists what the folder holds now (the renamed, moved and uploaded files; the deleted one gone)', (await vis(P)) && /(^|,)READ\.md(,|$)/.test(await fileNames()) && /fl-notes\.txt/.test(await fileNames()) && !(await ev(`!!(${rowOf('deep')})`)) && !(await ev(`!!(${rowOf('README.md')})`)) && /^13 files/.test(await note()), [await note(), await fileNames()]);
  await k.end();
};

// ---- voice: 🎤 Ask in the top bar and the listening pause of Settings. The suite's one Chromium is started without a fake microphone, so the
// phase puts its own in the page: getUserMedia answers with a tone behind a volume knob (1 = somebody speaks, 0 = silence), or refuses, or
// takes its time. Everything after that is the app's own code: its audio graph, its loudness line, its WAV. The buttons are pressed with real
// mouse input (the browser lets a page start audio only after one). The transcription service is answered by the phase (the words, nothing,
// or a 502); the pause and the review box are saved by the server's own routes and read back from a fresh page.
// Not reached without the real service and a real microphone: what a voice is heard as, the permission prompt of a browser, the 🎤 of a
// terminal's key bar (it needs a running session).
const voicePhase = async () => {
  const k = await kit('voice');
  k.noise = [
    k.refused(403, 'claw/sandbox', 'no workspace'), 
    k.refused(502, 'transcribe', 'the phase answers 502 itself: the transcription that fails'),
  ];
  const tx = { text: 'please remind me to buy oat milk tomorrow', fail: false, delay: 0 }; const posts = [];
  await k.serve(['transcribe'], async (p, r) => {
    posts.push(Buffer.from(String((r.body && r.body.data) || ''), 'base64'));
    if (tx.delay) await sleep(tx.delay);
    return tx.fail ? k.reply(p, { message: 'the voice service did not answer' }, 502) : k.reply(p, { text: tx.text });
  });
  await k.script(`(function(){var md=navigator.mediaDevices;if(!md||!md.getUserMedia)return;var M=window.__mic={mode:'tone',stopped:0,asked:null,vol:function(){}};
    function tone(){var C=window.AudioContext||window.webkitAudioContext,c=new C(),o=c.createOscillator(),g=c.createGain(),d=c.createMediaStreamDestination();g.gain.value=0;o.connect(g);g.connect(d);o.start();if(c.state==='suspended')c.resume();M.vol=function(v){g.gain.value=v};d.stream.getTracks().forEach(function(t){var s=t.stop.bind(t);t.stop=function(){M.stopped++;s();try{c.close()}catch(e){}}});return d.stream}
    md.getUserMedia=function(c){M.asked=c;if(M.mode==='deny')return Promise.reject(new DOMException('Permission denied','NotAllowedError'));if(M.mode==='slow')return new Promise(function(r){setTimeout(function(){r(tone())},1500)});return Promise.resolve(tone())}})()`);
  await api0('POST', 'voice/pause', { ms: 1000 }); await api0('POST', 'voice/review', { on: false }); // this member's own settings, whatever a phase before left
  if (!(await k.open('journal', 0, q('.bp-top .bp-ask'), 'the page with 🎤 Ask in its top bar'))) { await k.end(); return; }
  await collectToasts();
  const MIC = '.bp-top .bp-ask';
  const press = async (sel, text) => { // a real press of the mouse on the first shown element (with that text)
    const r = await ev(`(function(){var t=${JSON.stringify(text || '')};var n=[].filter.call(document.querySelectorAll(${JSON.stringify(sel)}),function(e){return e.getClientRects().length&&(!t||e.textContent.trim()===t)})[0];if(!n)return null;n.scrollIntoView({block:'center'});var r=n.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    if (!r) throw new Error('nothing to press: ' + sel + ' ' + (text || ''));
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x, y: r.y });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: r.x, y: r.y, button: 'left', buttons: 1, clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: r.x, y: r.y, button: 'left', clickCount: 1 });
  };
  const vol = (v) => ev(`window.__mic.vol(${v})`);
  const mic = () => ev(`(function(){var b=${q(MIC)};return b?b.textContent+(b.classList.contains('rec')?' [rec]':'')+(b.classList.contains('busy')?' [busy]':''):''})()`);
  const win = () => ev(`(function(){var w=${q('.bp-listen-ov')};if(!w)return null;return {state:w.querySelector('.bp-listen-state').textContent,done:!w.querySelector('.bp-ask-ok').disabled,review:w.querySelector('.bp-listen-review input').checked,bar:parseInt(w.querySelector('.bp-listen-bar').style.width,10)||0}})()`);
  const titles = async () => { const l = await api0('GET', 'todo?context=edit&status=publish&per_page=100'); return Array.isArray(l) ? l.map((t) => (t.title && (t.title.raw || t.title.rendered)) || '') : []; };
  const listening = () => k.until(async () => { const w = await win(); return w && w.state === 'Speak now' ? w : null; }, 5000);
  const idle = () => k.until(async () => (await mic()) === '🎤 Ask' && !(await win()), 6000);

  // ---- the whole ask: the window, the level, the pause that sends
  check('voice: the top bar has 🎤 Ask, at rest', (await mic()) === '🎤 Ask', await mic());
  await press(MIC);
  const w1 = await listening();
  check('voice: a press opens the listening window: "Speak now" once sound arrives, Done can be pressed, the review box is not ticked', w1 && w1.done && !w1.review, w1 || (await win()));
  check('voice: the button says "⏹ Listening" meanwhile', (await mic()) === '⏹ Listening [rec]', await mic());
  check('voice: the microphone was asked for one channel with echo cancellation and noise suppression', (await ev(`JSON.stringify(window.__mic.asked)`)) === '{"audio":{"channelCount":1,"echoCancellation":true,"noiseSuppression":true}}');
  await vol(0.5);
  const loud = await k.until(async () => { const w = await win(); return w && w.bar > 20 ? w.bar : 0; }, 3000);
  check('voice: the level bar moves while there is sound', loud > 20, await win());
  await sleep(400); tx.delay = 700; const tSil = Date.now(); await vol(0);
  const sent = await k.until(async () => !(await win()) && /busy/.test(await mic()), 4000);
  const took = Date.now() - tSil;
  check('voice: after the member\'s pause (1 s of silence) it sends by itself: the window goes and the button waits for the words', sent && took > 700 && took < 4500, { took, mic: await mic() });
  await k.until(() => posts.length > 0, 3000);
  const wavHead = posts[0] ? posts[0].subarray(0, 4).toString() + '/' + posts[0].subarray(8, 12).toString() + '/' + posts[0].readUInt32LE(24) : '';
  check('voice: what was sent for transcription is a 16 kHz WAV of the sound, and the microphone was let go', wavHead === 'RIFF/WAVE/16000' && posts[0].length > 8000 && (await ev(`window.__mic.stopped`)) >= 1, [wavHead, posts[0] && posts[0].length]);
  const made = await k.until(async () => (await titles()).some((t) => /Remind buy oat milk tomorrow/.test(t)), 6000);
  check('voice: when transcription answers, the words become a task on the server (shortened to its keywords: "Remind buy oat milk tomorrow") and the button is at rest again', made && (await idle()), await titles());
  tx.delay = 0;

  // ---- Done, Cancel, the button again
  if (!(await vis(MIC))) await k.open('journal', 0, q(MIC), 'the journal again');
  await collectToasts();
  tx.text = 'second thought about the garden fence';
  await press(MIC); await listening(); await vol(0.5); await sleep(400); await press('.bp-listen .bp-ask-ok');
  check('voice: Done sends at once (no pause needed)', await k.until(async () => (await titles()).some((t) => /garden fence/i.test(t)), 6000), await titles());
  await idle(); if (!(await vis(MIC))) await k.open('journal', 0, q(MIC), 'the journal again');
  await collectToasts();
  let n = posts.length;
  await press(MIC); await listening(); await vol(0.5); await sleep(300); await press('.bp-listen .bp-ask-btn', 'Cancel'); await sleep(400);
  check('voice: Cancel closes the window, sends nothing and leaves the button at rest', !(await win()) && posts.length === n && (await mic()) === '🎤 Ask', await mic());
  await press(MIC); await listening(); await vol(0.5); await sleep(300);
  // the window covers the bar, so "again" is the keyboard: the button kept the focus of the first press
  const focused = await ev(`document.activeElement===${q(MIC)}`);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }); await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }); await sleep(400);
  check('voice: the button pressed again while it listens (it kept the focus: Enter) cancels the same way', focused && !(await win()) && posts.length === n && (await mic()) === '🎤 Ask', await mic());

  // ---- the microphone is slow, or refused
  const st0 = await ev(`window.__mic.stopped`);
  await ev(`window.__mic.mode='slow'`); await press(MIC); await sleep(300);
  const w2 = await win();
  check('voice: while the microphone opens the window says "Preparing…", Done is off and the button waits', w2 && w2.state === 'Preparing…' && !w2.done && /busy/.test(await mic()), [w2, await mic()]);
  await press('.bp-listen .bp-ask-btn', 'Cancel');
  const late = await k.until(() => ev(`window.__mic.stopped>${st0}`), 4000);
  check('voice: Cancel before the microphone opened: when it opens after all it is let go at once, and the button is at rest', late && (await mic()) === '🎤 Ask' && !(await win()), await mic());
  await ev(`window.__mic.mode='tone'`); await press(MIC);
  check('voice: the next press works again', !!(await listening()), await win());
  await press('.bp-listen .bp-ask-btn', 'Cancel'); await sleep(300);
  await ev(`window.__mic.mode='deny'`); await k.toasts(); await press(MIC); await sleep(500);
  const tDeny = await k.toasts();
  check('voice: a refused microphone: the page says "mic unavailable: Permission denied", no window stays, the button is at rest', /mic unavailable: Permission denied/.test(tDeny) && !(await win()) && (await mic()) === '🎤 Ask', tDeny);
  await ev(`window.__mic.mode='tone'`);

  // ---- what the page shows when transcription answers nothing, fails, or the member wants to read the text first
  const ask = async () => { await press(MIC); await listening(); await vol(0.5); await sleep(350); await press('.bp-listen .bp-ask-ok'); };
  const count0 = (await titles()).length;
  tx.text = ''; n = posts.length; await ask(); await k.until(() => posts.length > n, 4000); await idle();
  const tNone = await k.toasts();
  check('voice: transcription answers with no words: the page says "Didn’t catch that" and makes no task', /Didn’t catch that/.test(tNone) && (await titles()).length === count0, tNone);
  tx.fail = true; n = posts.length; await ask(); await k.until(() => posts.length > n, 4000); await idle();
  const tFail = await k.toasts();
  check('voice: transcription fails: the page says "transcribe failed: <the server\'s words>", makes no task, and the button is at rest for the next try', /transcribe failed: the voice service did not answer/.test(tFail) && (await titles()).length === count0 && (await mic()) === '🎤 Ask', tFail);
  tx.fail = false; tx.text = 'draft this for review';
  await press(MIC); await listening(); await press('.bp-listen-review input'); await vol(0.5); await sleep(350); await press('.bp-listen .bp-ask-ok');
  const boxed = await k.until(() => ev(`[].some.call(document.querySelectorAll('.bp-modal input,.bp-modal textarea'),function(i){return /draft this for review/.test(i.value)})`), 5000);
  const tRev = await k.toasts();
  check('voice: with "Let me edit the text before it is sent" ticked nothing is sent: the words wait in the New Task dialog and the page says how to go on', boxed && /Edit it, then send/.test(tRev) && (await titles()).length === count0, [tRev, await k.modal()]);
  await key('Escape', 'Escape'); await sleep(250); if (await k.modal()) { await click('.bp-modal-x'); await sleep(200); }
  n = posts.length; const tQuiet = Date.now();
  await press(MIC); await listening();
  const gaveUp = await k.until(async () => !(await win()), 9000);
  check('voice: nobody speaks: after 6 s it gives up, sends nothing and the button is at rest', gaveUp && Date.now() - tQuiet > 5000 && posts.length === n && (await mic()) === '🎤 Ask', { ms: Date.now() - tQuiet });

  // ---- Settings: the pause slider, Measure my pauses, the review box
  await k.open('settings', 0, q('.bp-stg-cat'), 'Settings');
  if (!(await vis('.bp-vpause'))) { await ev(`(function(){var c=[].filter.call(document.querySelectorAll('.bp-stg-cat'),function(c){return /voice/i.test(c.textContent+' '+(c.getAttribute('data-cat')||''))})[0];if(c)c.click()})()`); await k.seen(q('.bp-vpause'), 4000); }
  await ev(`${q('.bp-vpause')}.scrollIntoView({block:'center'})`); await sleep(200);
  const blk = () => ev(`(function(){var w=${q('.bp-vpause')};if(!w)return null;return {range:w.querySelector('.bp-vpause-range').value,label:w.querySelector('.bp-vpause-val').textContent,btn:w.querySelector('.bp-vpause-mic').textContent,msg:w.querySelector('.bp-vpause-msg').textContent,said:w.querySelector('.bp-vpause-said').textContent,review:w.querySelector('.bp-vpause-review input').checked}})()`);
  const b0 = await blk();
  check('voice: Settings shows the listening pause: the slider at the member\'s 1 s, its sentence, "Measure my pauses" and the review box', b0 && b0.range === '1' && b0.label === 'Wait 1 s of silence, then send' && b0.btn === '🎤 Measure my pauses' && b0.review === false, b0);
  const served = async (re) => { const t = await ev(`fetch('/app/',{credentials:'same-origin'}).then(function(r){return r.text()})`); const m = re.exec(t); return m && m[1]; }; // what a fresh page is given
  await setVal('.bp-vpause-range', '2.5', 'input');
  const saved = await k.until(async () => (await served(/"voice_pause_ms":(\d+)/)) === '2500', 4000);
  check('voice: the slider moved to 2.5: its sentence follows and the server holds 2.5 s (a fresh page is given it)', saved && (await blk()).label === 'Wait 2.5 s of silence, then send', [await blk(), await served(/"voice_pause_ms":(\d+)/)]);
  tx.text = 'I talk, then I wait, then I talk again';
  await press('.bp-vpause-mic');
  const m1 = await k.until(async () => { const b = await blk(); return b.btn === '⏹ Done' ? b : null; }, 4000);
  check('voice: Measure my pauses listens: the button says "⏹ Done" and the page says what to do', m1 && /^Listening\. Say a sentence or two/.test(m1.msg), m1 || (await blk()));
  await sleep(300); await vol(0.5); await sleep(500); await vol(0); await sleep(1300); await vol(0.5); await sleep(500); await vol(0); await sleep(200);
  await press('.bp-vpause-mic');
  const m2 = await k.until(async () => { const b = await blk(); return b.said ? b : null; }, 5000) || (await blk());
  const mm = /^Your longest pause was (\d\.\d) s\. The listener now waits (\d(?:\.\d)?) s before it sends\.$/.exec(m2.msg) || [];
  check('voice: Done measures: the longest pause (about 1.3 s here) is named, the listener waits that plus a second, the button offers to measure again, the words come in quotes', Number(mm[1]) >= 1.1 && Number(mm[1]) <= 2.6 && Number(mm[2]) >= 2 && Number(mm[2]) <= 3.5 && m2.btn === '🎤 Re-measure my pauses' && m2.said === '“I talk, then I wait, then I talk again”' && m2.range === mm[2], m2);
  check('voice: the measured pause is saved too', await k.until(async () => (await served(/"voice_pause_ms":(\d+)/)) === String(Number(mm[2]) * 1000), 4000), await served(/"voice_pause_ms":(\d+)/));
  await setVal('.bp-vpause-range', '3', 'input'); await sleep(200);
  const m3 = await blk();
  check('voice: moving the slider by hand afterwards drops the measured sentence and the words; the button is "Measure my pauses" again', m3.msg === '' && m3.said === '' && m3.btn === '🎤 Measure my pauses' && m3.label === 'Wait 3 s of silence, then send', m3);
  await press('.bp-vpause-mic'); await k.until(async () => (await blk()).btn === '⏹ Done', 4000); await sleep(300); await press('.bp-vpause-mic'); await sleep(300);
  check('voice: Measure with nothing said: "Nothing was heard…"', /^Nothing was heard\./.test((await blk()).msg), await blk());
  await ev(`window.__mic.mode='deny'`); await press('.bp-vpause-mic'); await sleep(400);
  check('voice: Measure with the microphone refused says so in the block', (await blk()).msg === 'The microphone is not available: Permission denied', await blk());
  await ev(`window.__mic.mode='tone'`);
  await press('.bp-vpause-review input');
  check('voice: the review box ticked: the server holds it (a fresh page is given it)', await k.until(async () => (await served(/"voice_review":(true|false)/)) === 'true', 4000), await served(/"voice_review":(true|false)/));
  check('voice: and the server holds the 3 s of the slider', await k.until(async () => (await served(/"voice_pause_ms":(\d+)/)) === '3000', 4000));

  // ---- the saved settings rule the next ask
  await k.open('journal', 0, q(MIC), 'the journal, loaded fresh');
  await press(MIC); const w3 = await listening();
  check('voice: after a reload the listening window opens with the review box ticked', w3 && w3.review === true, w3);
  await vol(0.5); await sleep(400); await vol(0); await sleep(1900);
  check('voice: and the member\'s 3 s pause is used: 1.9 s after the last sound it still listens (1 s would have sent)', !!(await win()) && (await mic()) === '⏹ Listening [rec]', await mic());
  await press('.bp-listen .bp-ask-btn', 'Cancel'); await sleep(300);
  await api0('POST', 'voice/pause', { ms: 1000 }); await api0('POST', 'voice/review', { on: false }); // as it was: the phases after this one
  await k.end();
};

// ---- claude: the Connect Claude card (the "Reconnect Claude" page of the wizard) and its states, on a page that is told what a site with the
// member's own Claude login says (memberChat, Max required). The card talks to the member's workspace: the phase answers for it (claw/start,
// claw/sandbox, claw/sandbox/claude = is Claude signed in; a module's suite file answers the module's own routes: EXT, `claude`). The sign-in
// terminal is an empty frame with a stand-in screen the phase writes Claude Code's own screens into; the keys and pastes the card sends to
// it are read there. The 30 s and 90 s waits are passed by moving the page's clock.
// Not reached without a real workspace: a real Claude Code in the terminal (its real screens and link), a real sign-in at Anthropic, the
// real usage numbers (part E shows the bars on numbers the phase gives), "Log out of Claude" in Settings, a chat send that brings the card back.
const claudePhase = async () => {
  const k = await kit('claude');
  k.noise = [
    
    ...EXT.flatMap((x) => (x.claude && x.claude.noise ? x.claude.noise(k) : [])),
    k.refused(503, 'claw/start', 'the phase answers 503 itself: the workspace that does not start'),
  ];
  const fresh = (o) => Object.assign({ logged_in: false, start: 'ok', sb: ['RUNNING'], plan: '' }, ...EXT.map((x) => (x.claude && x.claude.fresh) || {}), o || {});
  let cl = fresh({ sb: ['STARTING', 'STARTING', 'RUNNING'] });
  const starts = [], bodies = []; let polls = 0;
  let usageAsked = 0, usageReply = { available: false, why: 'site' }; // claude/usage: how often the page asked, and what this phase answers
  await k.serve(['*'], async (p, r) => {
    bodies.push(r.path + ' ' + (p.request.postData || ''));
    if (r.path === 'claw/sandbox/claude') {
      polls++; const j = { member_mode: true, running: true, logged_in: cl.logged_in, last_known: cl.logged_in };
      if (cl.optional) j.optional = true;
      if (cl.plan) { j.plan_ok = false; j.plan = cl.plan; j.logged_in = false; }
      for (const x of EXT) if (x.claude && x.claude.status) x.claude.status(j, cl);
      return k.reply(p, j);
    }
    if (r.path === 'claw/start') { starts.push(r.body); return cl.start === 'fail' ? k.reply(p, { message: 'Your workspace could not be started.' }, 503) : k.reply(p, { host: 'sandbox', name: 'claude-login', cwd: '/home/member/projects', sandbox: { status: cl.sb[0] } }); }
    if (r.path === 'claw/sandbox') { const s = cl.sb.length > 1 ? cl.sb.shift() : cl.sb[0]; return k.reply(p, { status: s, address: s === 'RUNNING' ? '10.0.0.5' : '' }); }
    if (r.path === 'claw/sessions') return k.reply(p, []);
    if (r.path.split('?')[0] === 'claude/usage') { usageAsked++; return k.reply(p, usageReply); }
    for (const x of EXT) if (x.claude && x.claude.serve) { const a = x.claude.serve(p, r, cl, k); if (a !== undefined) return a; }
  });
  await k.boot(`x.memberChat=true;x.claudePlans=['max'];x.claw_url='about:blank'`);
  await k.script(`window.__opened=[];window.open=function(u,n,f){window.__opened.push(u+' '+n+' '+(f||''));return {focus:function(){}}};(function(){var real=Date.now;window.__skew=0;Date.now=function(){return real()+window.__skew}})()`);
  const WIZ = '.bp-wiz-claude';
  const state = () => ev(`(function(){var s=document.querySelector('.bp-connect>.bp-connect-state');return s?(s.className.replace('bp-connect-state','').trim()+':'+s.textContent):''})()`);
  const stateIs = (want, ms) => k.until(async () => (await state()) === want, ms || 6000);
  const load = async (what, path) => {
    await ev(`(function(){var v=JSON.stringify({type:'journal',id:0,u:BP_BOOT.uid});sessionStorage.setItem('bp_view',v);localStorage.setItem('bp_view',v);window.__kitOld=1})()`);
    await send('Page.navigate', { url: BASE + (path || '/app/') });
    const ok = await k.seen(`!window.__kitOld&&window.BP_BOOT&&${q('.bp-top')}`, 15000);
    if (!ok) check('claude: wait: ' + what, false, await ev(`document.body.innerText.slice(0,200)`).catch(() => ''));
    return ok;
  };
  // the stand-in screen of the sign-in terminal: __screen(text) = what Claude Code shows, __tev() = the keys and pastes that reached it since the last call
  const fakeTerm = async () => {
    await k.seen(`${q('.bp-connect iframe')}&&${q('.bp-connect iframe')}.contentDocument&&${q('.bp-connect iframe')}.contentDocument.body`, 8000);
    return ev(`(function(){var ifr=document.querySelector('.bp-connect iframe');if(!ifr)return false;var w=ifr.contentWindow,d=ifr.contentDocument;d.body.innerHTML='<div class="xterm"><textarea class="xterm-helper-textarea"></textarea></div>';var ta=d.querySelector('textarea');w.__ev=[];
      ta.addEventListener('keydown',function(e){w.__ev.push('key:'+e.key)});ta.addEventListener('paste',function(e){w.__ev.push('paste:'+e.clipboardData.getData('text/plain'))});
      w.__lines=[];w.term={cols:80,buffer:{active:{get length(){return w.__lines.length},getLine:function(y){return{translateToString:function(){return w.__lines[y]},isWrapped:false}}}}};
      window.__screen=function(t){w.__lines=t.split('\\n')};window.__tev=function(){return w.__ev.join(' ')};window.__tclear=function(){w.__ev.length=0};return true})()`);
  };
  const screen = (t) => ev(`window.__screen(${JSON.stringify(t)})`);
  const termSaw = async (want, ms) => { const ok = await k.until(async () => (await ev(`window.__tev()`)) === want, ms || 6000); const got = await ev(`window.__tev()`); await ev(`window.__tclear()`); return { ok: !!ok, got }; };
  const RULE = '─'.repeat(40);

  // ---- A. not signed in: the card comes up by itself, gets Claude ready, shows the one button, takes the code
  if (!(await load('the page of a member who is not signed in to Claude'))) { await k.end(); return; }
  const up = await k.seen(q(WIZ), 8000);
  const wizText = (await txt(WIZ)) || '';
  check('claude: a member who is not signed in to Claude gets the "Reconnect Claude" card by itself', up && /Reconnect Claude/.test(wizText), wizText.slice(0, 200));
  check('claude: the card says which plan is needed and whose account it is', /A Claude Max subscription \(5x or 20x\) is required for now\./.test(wizText) && /your own Claude account/.test(wizText), wizText.slice(0, 300));
  await k.until(() => starts.length > 0, 4000);
  check('claude: the card asks the workspace for the sign-in session (claude-login), nothing else', starts.length === 1 && JSON.stringify(starts[0]) === '{"project":"claude-login","host":"sandbox"}', starts);
  check('claude: while the workspace starts the card says so, with no button and no field yet', /^busy:(Starting your workspace…|Getting Claude ready…)$/.test(await state()) && !(await visf('.bp-connect-main')) && !(await visf('.bp-connect-manual')), await state());
  const frame = await k.until(() => ev(`(function(){var w=${q('.bp-connect-term')},i=w&&w.querySelector('iframe.term-frame');return i?{off:w.classList.contains('bp-connect-off'),src:i.getAttribute('src')}:null})()`), 8000);
  check('claude: once the workspace runs, the sign-in terminal is there, out of sight, on the claude-login session', frame && frame.off && /arg=sandbox&arg=claude-login&arg=%2Fhome%2Fmember%2Fprojects/.test(frame.src), frame);
  check('claude: the card says "Getting Claude ready…"', await stateIs('busy:Getting Claude ready…'), await state());
  // what a module's page part adds to the card (the hook claudeConnect) is checked by that module's suite file
  const T = { check, ev, k, q, click, visf, setVal, sleep, load, state, WIZ, fresh, cl: () => cl, setCl: (v) => { cl = v; } };
  for (const x of EXT) if (x.claude && x.claude.ready) await x.claude.ready(T);
  await fakeTerm();
  await screen('Welcome\n\nChoose the text style that looks best\n ❯ 1. Dark mode');
  let t = await termSaw('key:Enter');
  check('claude: Claude Code\'s first screen (text style) is answered for the member: Enter', t.ok, t.got);
  await screen('Do you trust the files in this folder?\n ❯ No, exit\n   Yes, I trust this folder');
  t = await termSaw('key:ArrowDown key:Enter', 7000);
  check('claude: the trust question with "No" preselected: down to Yes, then Enter', t.ok, t.got);
  await screen('claude\n' + RULE + '\n❯ \n' + RULE);
  t = await termSaw('paste:/login key:Enter');
  check('claude: at Claude\'s prompt the card types /login', t.ok, t.got);
  await screen('Browser did not open? Use the url below\n\nhttps://claude.ai/oauth/authorize?code=true&client_id=abc&scope=x\n\nPaste code here if prompted >');
  const btn = await k.until(() => ev(`(function(){var a=${q('.bp-connect-main')};return a&&a.getClientRects().length?a.href:''})()`), 5000);
  check('claude: when Claude prints its sign-in link the card shows ONE button that leads to it (an Anthropic address), and no code field yet', btn === 'https://claude.ai/oauth/authorize?code=true&client_id=abc&scope=x' && !(await visf('.bp-connect-manual')), [btn, await state()]);
  await shot('claude-signin');
  await click('.bp-connect-main'); await sleep(250);
  const opened = await ev(`window.__opened[0]||''`);
  check('claude: the button opens the sign-in page in a small window, and the card now shows the one field for the code', /^https:\/\/claude\.ai\/oauth\/authorize\S* mam-claude-signin popup=yes,width=520,height=720/.test(opened) && (await visf('.bp-connect-manual input')), opened);
  await ev(`(function(){var i=document.querySelector('.bp-connect-manual input');i.focus();i.value='CODE-123#state';i.dispatchEvent(new ClipboardEvent('paste',{bubbles:true}))})()`);
  t = await termSaw('paste:CODE-123#state key:Enter');
  check('claude: a pasted code goes into the terminal at once (no button to press)', t.ok, t.got);
  check('claude: field and button go and the card says "Connecting your Claude account…"', (await stateIs('busy:Connecting your Claude account…', 3000)) && !(await visf('.bp-connect-main')) && !(await visf('.bp-connect-manual')), await state());
  check('claude: the code was sent to no route of the server (it only goes into the member\'s own terminal)', !bodies.some((b) => b.indexOf('CODE-123') >= 0), bodies.filter((b) => b.indexOf('CODE-123') >= 0));
  await ev(`window.__skew=91000`);
  check('claude: 90 s later with no sign-in: "That code did not work. Sign in again.", and the terminal shows itself with its key row', (await stateIs('bad:That code did not work. Sign in again.')) && (await ev(`!${q('.bp-connect-term')}.classList.contains('bp-connect-off')`)) && (await visf('.bp-connect-keys')), await state());
  await ev(`window.__tclear();[].forEach.call(document.querySelectorAll('.bp-connect-keys .term-key'),function(b){b.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,cancelable:true}))})`);
  t = await termSaw('key:ArrowUp key:ArrowDown key:Enter key:Escape', 2000);
  check('claude: the key row (↑ ↓ ⏎ esc) reaches the terminal', t.ok, t.got);
  cl.plan = 'pro';
  const planLine = await k.until(async () => /on the Pro plan, so it was signed out here/.test((await txt(WIZ)) || ''), 8000);
  check('claude: a sign-in on the Pro plan where Max is needed: the card says that account was signed out here, and stays', planLine && (await visf('.bp-connect')), ((await txt(WIZ)) || '').slice(0, 300));
  cl.plan = ''; cl.logged_in = true;
  const conn = await k.until(async () => (await state()) === 'ok:Connected' || !(await ev(`!!${q(WIZ)}`)), 8000);
  check('claude: when the sign-in arrives the card says "Connected"', conn, await state());
  check('claude: and closes by itself', await k.until(async () => !(await ev(`!!${q(WIZ)}`)), 6000));

  // ---- B. Claude gives no link
  cl = fresh();
  await load('the page again, not signed in');
  check('claude: after a reload while not signed in the card is back', await k.seen(q(WIZ), 8000));
  await fakeTerm(); await k.until(async () => (await state()) === 'busy:Getting Claude ready…', 5000);
  await ev(`window.__skew+=31000`);
  check('claude: 30 s with no sign-in link: the terminal shows itself with its key row, so the member can see what Claude says', await k.until(async () => (await ev(`!${q('.bp-connect-term')}.classList.contains('bp-connect-off')`)) && (await visf('.bp-connect-keys')), 5000), await state());
  for (const x of EXT) if (x.claude && x.claude.noLink) await x.claude.noLink(T);

  // ---- D. the workspace does not start; a member who is signed in
  cl = fresh({ start: 'fail' });
  await load('the page of a member whose workspace does not start');
  check('claude: the workspace does not start: the card says the server\'s words in red, and nothing else', (await k.seen(q(WIZ), 8000)) && (await stateIs('bad:Your workspace could not be started.')) && !(await visf('.bp-connect-main')), await state());
  await shot('claude-failed');
  cl = fresh({ logged_in: true }); const n = starts.length;
  await load('the page of a member who is signed in to Claude');
  await k.until(() => polls > 0, 4000); await sleep(1500);
  check('claude: a member who is signed in gets no card, and no sign-in session is started', !(await ev(`!!${q(WIZ)}`)) && starts.length === n && (await visf('.bp-top')), starts.length - n);

  // ---- E. the usage meter. The throwaway server has it switched off, as a fresh install (MAM_CLAUDE_USAGE): through everything above
  // the page drew no usage bar and never asked claude/usage. Then the page is told the site has it on, and the phase answers the route.
  const usageDom = () => ev(`(function(){function v(s){return [].filter.call(document.querySelectorAll(s),function(n){return n.getClientRects().length}).length}
    return {wrap:v('.bp-usage'),bars:v('.bp-usage .bp-usage-bar'),mini:v('.bp-usage-mini'),slot:document.querySelectorAll('#bp-usage-mini-slot>*').length,any:document.querySelectorAll('.bp-usage,.bp-usage-mini').length,na:(((document.querySelector('.bp-usage')||{}).textContent||'').indexOf('n/a')>=0)+'|'+(((document.querySelector('.bp-usage-mini')||{}).textContent||'').indexOf('n/a')>=0)}})()`);
  const toasts = () => ev(`[].map.call(document.querySelectorAll('.toast.err'),function(t){return t.textContent}).join(' | ')`);
  let u = await usageDom();
  check('claude: usage meter off (the default): no usage bars, no meter in the top bar, no label, nothing of it in the page', u.any === 0 && u.slot === 0, u);
  check('claude: usage meter off: the page never asked claude/usage (through every load of this phase), and said nothing about it', usageAsked === 0 && !bodies.some((b) => /^claude\/usage/.test(b)) && (await toasts()) === '', [usageAsked, await toasts()]);
  // a member the Claude step is not asked of (the status answer says `optional`): no card although there is no sign-in, and nothing of the meter
  cl = fresh({ logged_in: false, optional: true });
  await load('the page of a member the Claude step is not asked of, usage meter off'); await k.until(() => polls > 0, 4000); await sleep(800); u = await usageDom();
  check('claude: a member the Claude step is not asked of gets no card without a sign-in, and nothing of the meter is in the page', !(await ev(`!!${q(WIZ)}`)) && u.bars === 0 && u.mini === 0 && usageAsked === 0, [u, usageAsked]);
  for (const x of EXT) if (x.claude && x.claude.usageOff) await x.claude.usageOff({ ...T, usageDom, shot });
  cl = fresh({ logged_in: true });
  await load('the page of a member who is signed in, usage meter off'); await k.until(() => polls > 0, 4000); await sleep(800); u = await usageDom();
  check('claude: usage meter off, a signed-in member again: nothing of the meter is in the page', u.any === 0 && u.slot === 0 && usageAsked === 0, [u, usageAsked]);
  // switched on
  await k.boot(`x.memberChat=true;x.claudePlans=['max'];x.claw_url='about:blank';x.claudeUsage=true;x.features=Object.assign({},x.features,{bridge:true})`);
  const R = Math.floor(Date.now() / 1000) + 3 * 3600, W = { utilization: 0.4, reset: R, status: 'allowed', threshold: null }, W7 = { utilization: 0.2, reset: R + 4 * 86400, status: 'allowed', threshold: null };
  const tier = { state: 'available', status: 'allowed', representative: 'five_hour', five_hour: W, seven_day: W7, windows: { '5h': W, '7d': W7 } };
  usageReply = { ok: true, source: 'usage', status: 'allowed', representative: 'five_hour', binding_tier: null, tiers: { sonnet: tier, opus: tier, fable: tier }, five_hour: W, seven_day: W7, windows: { '5h': W, '7d': W7 }, anchors: {}, fetched_at: Math.floor(Date.now() / 1000) };
  await load('the page on a site with the usage meter on');
  await k.until(async () => usageAsked > 0 && /40%/.test((await txt('.bp-usage-mini')) || ''), 6000); u = await usageDom();
  check('claude: usage meter on: the page asks claude/usage and shows the two bars and the meter in the top bar with the reading (40%)', usageAsked >= 1 && u.bars === 2 && u.mini === 1 && /40%/.test((await txt('.bp-usage-mini')) || '') && u.na === 'false|false', [u, usageAsked, await txt('.bp-usage-mini')]);
  await shot('claude-usage-on');
  await click('.bp-usage-mini'); await k.seen(q('.bp-modal-ov'), 4000);
  const card = await k.modal();
  check('claude: usage meter on: the meter opens the usage card with the windows', /Claude usage/.test(card) && /5-hour window/.test(card) && /40% used/.test(card) && /Weekly window/.test(card), card.slice(0, 300));
  await key('Escape', 'Escape'); await sleep(300);
  // a login that has no usage numbers (the op's { available: false }): as on a site without the meter, and no error
  usageReply = { available: false, why: 'login' }; const asked0 = usageAsked;
  await load('the page of a member whose login has no usage numbers');
  await k.until(() => usageAsked > asked0, 6000); await sleep(600); u = await usageDom();
  check('claude: usage meter on, a login without usage numbers: no bars, no meter, no "n/a", no message', usageAsked > asked0 && u.wrap === 0 && u.bars === 0 && u.mini === 0 && (await toasts()) === '', [u, await toasts()]);
  for (const x of EXT) if (x.claude && x.claude.usageOn) await x.claude.usageOn({ ...T, usageDom, shot });
  await k.end();
};

// ---- connect: the two dialogs of Connect, opened where a member opens them: "Connect a computer" from a project's settings, "Connect a
// model" from Settings, Claude. The throwaway server runs without Connect (MAM_CONNECT), so the page is told it is on and the phase answers
// connect/* (the line to paste, the list of computers, the model connections). A computer that "connects" is a real row of the server's own
// machines table (put there behind its back, as the installer's call would), so the project's settings are saved by the server's own route
// and read back from it: the project really uses the new computer.
// Not reached without a real server with Connect on and a real machine: the real line and its download, the installer on a computer, the
// tunnel (connected / asleep), a model server that is really asked for its models, the models in the pickers of a running session.
const connectPhase = async () => {
  const PJ = 'cn-project';
  const k = await kit('connect');
  k.noise = [
    k.refused(403, 'claw/sandbox', 'no workspace'), 
    k.refused(403, k.rx('projects/active-host?project=' + PJ), 'no workspace'), k.refused(404, 'github/repo/-\\d+/issues', 'no GitHub connection'),
    k.refused(403, k.rx('projects/sources?project=' + PJ), 'no workspace: project settings, the code sources'), k.refused(403, k.rx('projects/files?project=' + PJ), 'no workspace'),
    k.refused(501, 'inbox/account', 'no workspace: project settings, Email'), k.refused(501, 'firecrawl/account', 'no workspace: project settings, Web search'),
    k.refused(429, 'connect/code', 'the phase answers 429 itself: the line that is refused'), k.refused(502, 'connect/model', 'the phase answers 502 itself: the computer that is asleep'),
  ];
  const mkMachine = (name, os) => seedSql(`INSERT INTO machines (uid, name, os, token_hash, ssh_user, created, last_seen) VALUES (:uid, '${name}', '${os}', 'e2e-${name}', 'cal', 1700000000, 1700000000)`);
  const mach = (id, name, os, connected) => ({ id, name, os, flavor: '', ssh_user: 'cal', connected, last_seen: 1700000000, created: 1700000000 });
  const M1 = mkMachine('Laptop', 'linux');
  const cn = { machines: [mach(M1, 'Laptop', 'linux', true)], models: [{ id: 'c1', name: 'Laptop', state: 'connected', models: [{ id: 'llama3' }] }], codeErr: '', life: 600, mdlDelay: 0, mdlErr: '', probe: '' };
  const codes = [], mdls = []; let machineGets = 0;
  await k.serve(['connect/*'], async (p, r) => {
    if (r.path === 'connect/code') {
      codes.push(r.body);
      if (cn.codeErr) return k.reply(p, { message: cn.codeErr }, 429);
      const now = 1700000000, os = r.body.os, j = { ok: true, line: (os === 'windows' ? 'irm https://x.example/c.ps1 | iex # ' : 'curl -fsSL https://x.example/c | sh -s ') + os.toUpperCase() + '-CODE', now, expires: now + cn.life };
      if (os === 'windows') { j.download = '/c/dl/abc.cmd'; j.short = 'WXYZ-42'; }
      return k.reply(p, j);
    }
    if (r.path === 'connect/machines') { machineGets++; return k.reply(p, { ok: true, machines: cn.machines.slice() }); }
    if (r.path === 'connect/models') return k.reply(p, cn.models.slice());
    if (r.path === 'connect/model') {
      mdls.push(r.body); if (cn.mdlDelay) await sleep(cn.mdlDelay);
      if (cn.mdlErr) return k.reply(p, { message: cn.mdlErr }, 502);
      cn.models.push({ id: 'c9', name: 'Laptop (ollama)', state: 'connected', models: [{ id: 'qwen2.5' }, { id: 'phi4' }] });
      return k.reply(p, { ok: true, model: { id: 'c9' }, probe_error: cn.probe });
    }
    return k.reply(p, { ok: true });
  });
  await k.boot(`x.connect=true`);
  const T = await k.task('CN Project'); k.folder(T, PJ);
  if (!(await k.open('project', -T, q('.bp-top-name-gear'), 'the project with its ⚙'))) { await k.end(); return; }
  const titles = () => ev(`[].map.call(document.querySelectorAll('.bp-modal-ov .bp-modal-title'),function(t){return t.textContent}).join(' | ')`);
  const top = `(function(){var o=document.querySelectorAll('.bp-modal-ov');return o[o.length-1]})()`; // the dialog on top
  const st = () => ev(`(function(){var s=document.querySelector('.bp-pc-wait .bp-connect-state');return s?s.className.replace('bp-connect-state','').trim()+':'+s.textContent:''})()`);
  const stIs = (want, ms) => k.until(async () => (await st()) === want, ms || 6000);
  const topBtn = (text) => ev(`(function(){var b=[].filter.call(${top}.querySelectorAll('button,a'),function(x){return x.getClientRects().length&&x.textContent.trim()===${JSON.stringify(text)}})[0];if(!b)return false;b.click();return true})()`);
  const shown = (sel) => ev(`(function(){var e=${top}.querySelector(${JSON.stringify(sel)});return !!(e&&e.getClientRects().length)})()`);
  const tt = (sel) => ev(`(function(){var e=${top}.querySelector(${JSON.stringify(sel)});return e?e.textContent:''})()`);
  const pcRows = () => ev(`[].map.call(document.querySelectorAll('.bp-proj-settings .bp-pc-list .bp-pc-row'),function(r){var c=r.querySelector('input[type=checkbox]'),n=r.querySelector('.bp-pc-name'),s=r.querySelector('.bp-pc-state');return (c&&c.checked?'[x] ':'[ ] ')+(n?n.textContent:'')+' '+(s?s.textContent:'')}).join(' | ')`);
  const openPC = async () => { await clickText('.bp-proj-settings .bp-pc-add', 'Connect a computer'); await k.until(async () => /Connect a computer/.test(await titles()), 4000); await sleep(300); };

  // ---- Connect a computer, from the project's settings
  await click('.bp-top-name-gear');
  await k.until(async () => /Laptop/.test(await pcRows()), 6000);
  check('connect: project settings has COMPUTERS: the member\'s computer, connected, not used by this project, and "Connect a computer"', (await pcRows()) === '[ ] Laptop connected' && (await vis('.bp-proj-settings .bp-pc-add')), await pcRows());
  const brandSlug = await ev(`(String(BP_BOOT.brand||'').trim()||'botjuicer').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'')||'botjuicer'`); // the site's name as one lower-case word, as the page and the server make it
  await clickText('.bp-proj-settings .bp-pc-list .pm-act.danger', 'Remove'); await k.until(() => shown('.bp-ask-ok.danger'), 3000);
  check('connect: Remove on a computer asks "Disconnect <it> from <the site\'s name>?"', (await tt('.bp-ask-body')) === 'Disconnect Laptop from ' + brandSlug + '?', await tt('.bp-ask-body'));
  await shot('brand-disconnect-computer'); await topBtn('Cancel'); await sleep(150);
  await openPC();
  const sys = await ev(`[].map.call(${top}.querySelectorAll('.bp-pc-sys button'),function(x){return x.textContent+(x.classList.contains('on')?'*':'')}).join(',')`);
  check('connect: the dialog opens over the settings with the three systems, this browser\'s own picked (Linux), and what to do on that computer', (await titles()) === '⚙ CN Project | Connect a computer' && sys === 'Windows PC,Mac,Linux computer*' && /^On that computer open a terminal, paste this line, and press Enter\. It asks for your sudo password once, to install or start the ssh server\.$/.test(await tt('.bp-ask-body')), [await titles(), sys, await tt('.bp-ask-body')]);
  check('connect: the line to paste is shown with Copy, no Download, and the dialog waits for the computer', (await tt('.bp-pc-line')) === 'curl -fsSL https://x.example/c | sh -s LINUX-CODE' && (await ev(`!${top}.querySelector('.bp-pc-linerow button').disabled`)) && !(await shown('.bp-pc-dl')) && (await stIs('busy:Waiting for your computer…')) && JSON.stringify(codes[0]) === '{"os":"linux"}', [await st(), codes]);
  await shot('connect-pc-linux');
  await topBtn('Mac'); await k.until(async () => /MAC-CODE/.test(await tt('.bp-pc-line')), 4000);
  check('connect: Mac: a new line is asked for and the sentence is the Mac\'s', (await tt('.bp-pc-line')) === 'curl -fsSL https://x.example/c | sh -s MAC-CODE' && /^On that Mac open Terminal/.test(await tt('.bp-ask-body')) && (await tt('.bp-pc-sys button.on')) === 'Mac', await tt('.bp-ask-body'));
  await topBtn('Windows PC'); await k.until(() => shown('.bp-pc-dl'), 4000);
  const dlA = await ev(`(function(){var d=${top}.querySelector('.bp-pc-dl');return d.getAttribute('href')+'|'+d.classList.contains('bp-ask-ok')+'|'+/^connect-.+\\.cmd$/.test(d.getAttribute('download'))})()`);
  check('connect: the downloaded file is named after the site (connect-<name>.cmd)', (await ev(`${top}.querySelector('.bp-pc-dl').getAttribute('download')`)) === 'connect-' + brandSlug + '.cmd');
  check('connect: Windows: one Download button and its sentence; the line and Copy are behind "Paste a line instead"; the short code for another PC', /^On that PC, download this file and open it\. Choose Yes when Windows asks\.$/.test(await tt('.bp-ask-body')) && !(await shown('.bp-pc-line')) && dlA === '/c/dl/abc.cmd|true|true' && (await shown('.bp-pc-paste')) && /enter WXYZ-42$/.test(await tt('.bp-pc-other')), [dlA, await tt('.bp-pc-other')]);
  await shot('connect-pc-windows');
  await ev(`${top}.querySelector('.bp-pc-paste').click()`); await sleep(150);
  check('connect: "Paste a line instead": the line, Copy and the terminal sentence; Download leaves', (await shown('.bp-pc-line')) && /Terminal \(Admin\)/.test(await tt('.bp-ask-body')) && !(await shown('.bp-pc-dl')) && !(await shown('.bp-pc-paste')) && (await tt('.bp-pc-line')) === 'irm https://x.example/c.ps1 | iex # WINDOWS-CODE', await tt('.bp-pc-line'));
  await topBtn('Copy');
  const copied = await k.until(() => ev(`(function(){var b=[].filter.call(document.querySelectorAll('.bp-pc-linerow button'),function(x){return /^Cop/.test(x.textContent)})[0],f=document.querySelector('.bp-copy-ta');return b.textContent==='Copied'?'Copied':f?'shown:'+f.value:''})()`), 3000);
  check('connect: Copy says "Copied", or (a browser that refuses the clipboard) shows the line to copy by hand', copied === 'Copied' || copied === 'shown:irm https://x.example/c.ps1 | iex # WINDOWS-CODE', copied);
  if (await vis('.bp-copy-ta')) { await ev(`document.querySelector('.bp-copy-ta').closest('.bp-modal-ov').querySelector('.bp-modal-x').click()`); await sleep(150); }
  // a computer connects
  const M2 = mkMachine('Desk PC', 'windows'); cn.machines.push(mach(M2, 'Desk PC', 'windows', true));
  check('connect: when the computer connects the dialog says "Connected: Desk PC", by itself', await stIs('ok:Connected: Desk PC', 6000), await st());
  const acts = await ev(`[].map.call(${top}.querySelectorAll('.bp-ask-acts button'),function(x){return x.getClientRects().length?x.textContent:''}).join('')`);
  check('connect: then only Done is left: the systems, Copy and Download are gone', acts === 'Done' && !(await shown('.bp-pc-sys')) && !(await shown('.bp-pc-dl')), acts);
  const held = await k.until(async () => ((await api0('GET', 'projects/settings?project=' + PJ)).machines || []).includes(M2), 5000);
  check('connect: the new computer is used by this project at once: the server holds it in the project\'s settings', held, await api0('GET', 'projects/settings?project=' + PJ));
  await settle(400); const g1 = machineGets; await sleep(2400);
  check('connect: the dialog stopped asking for the list once the computer was there', machineGets === g1, [g1, machineGets]);
  await topBtn('Done'); await sleep(200);
  check('connect: Done closes the dialog; the settings beneath list the new computer, ticked', (await titles()) === '⚙ CN Project' && /\[x\] Desk PC connected/.test(await pcRows()) && /\[ \] Laptop connected/.test(await pcRows()), [await titles(), await pcRows()]);
  // a line that runs out, a line that is refused, the ways to close
  cn.life = 1; await openPC();
  check('connect: a line past its life: "This line has expired.", the line is gone and "New line" is offered', (await stIs(':This line has expired.', 8000)) && !(await shown('.bp-pc-linerow')) && (await ev(`[].some.call(${top}.querySelectorAll('.bp-ask-acts button'),function(b){return b.getClientRects().length&&b.textContent==='New line'})`)), await st());
  const g2 = machineGets; await sleep(2300);
  check('connect: an expired line is not waited for any longer', machineGets === g2, [g2, machineGets]);
  cn.life = 600; await topBtn('New line');
  check('connect: New line: a line again, and the dialog waits again', (await stIs('busy:Waiting for your computer…', 4000)) && (await shown('.bp-pc-line')), await st());
  await key('Escape', 'Escape'); await sleep(200);
  check('connect: Esc closes the dialog', !/Connect a computer/.test(await titles()), await titles());
  check('connect: Esc on Connect a computer leaves the project\'s settings open beneath it', (await titles()) === '⚙ CN Project', await titles());
  if (!(await vis('.bp-proj-settings'))) { await click('.bp-top-name-gear'); await k.until(async () => /Laptop/.test(await pcRows()), 6000); }
  const g3 = machineGets; await sleep(2300);
  check('connect: and a closed dialog asks for nothing', machineGets === g3, [g3, machineGets]);
  cn.codeErr = 'Too many lines. Try again in a minute.'; await openPC();
  check('connect: a line the server refuses: its words in red, no line', (await stIs('bad:Too many lines. Try again in a minute.', 4000)) && !(await shown('.bp-pc-linerow')), await st());
  await ev(`${top}.querySelector('.bp-modal-x').click()`); await sleep(150);
  check('connect: ✕ closes the dialog, the settings stay', (await titles()) === '⚙ CN Project', await titles());
  cn.codeErr = ''; await openPC(); await topBtn('Cancel'); await sleep(150);
  check('connect: Cancel closes the dialog, the settings stay', (await titles()) === '⚙ CN Project', await titles());
  await openPC(); await ev(`${top}.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}))`); await sleep(150);
  check('connect: a press beside the dialog closes it, the settings stay', (await titles()) === '⚙ CN Project', await titles());
  await ev(`(function(){var x=document.querySelector('.bp-proj-settings .bp-modal-x');if(x)x.click()})()`); await sleep(200);

  // ---- Connect a model, from Settings, Claude
  await k.open('settings', 0, q('.bp-stg-cat'), 'Settings');
  await click('.bp-stg-cat[data-cat=claude]');
  const ADD = `[].filter.call(document.querySelectorAll('.bp-pc-add'),function(b){return b.textContent==='Connect a model'&&b.getClientRects().length})[0]`;
  await k.seen(ADD, 6000); await settle(400);
  const conRows = () => ev(`(function(){var a=${ADD};if(!a)return '';return [].map.call(a.parentNode.querySelectorAll('.bp-pc-row'),function(r){return r.querySelector('.bp-pc-name').textContent+': '+r.querySelector('.bp-pc-what').textContent}).join(' | ')})()`);
  check('connect: Settings, Claude lists the member\'s model connection with its models, and "Connect a model"', (await conRows()) === 'Laptop: llama3', await conRows());
  const openMdl = async () => { await ev(`${ADD}.click()`); await k.seen(q('.bp-modal-ov .bp-mdl-body .bp-mdl-pick'), 4000); await sleep(150); };
  const body = () => tt('.bp-mdl-body .bp-ask-body');
  const pick = (name) => ev(`(function(){var b=[].filter.call(document.querySelectorAll('.bp-mdl-pick'),function(x){return x.textContent.indexOf(${JSON.stringify(name)})===0})[0];if(!b)return false;b.click();return true})()`);
  await openMdl();
  const picks = await ev(`[].map.call(document.querySelectorAll('.bp-mdl-pick'),function(x){return x.textContent+(x.querySelector('.bp-pc-state.on')?'*':'')}).join(' / ')`);
  check('connect: Connect a model asks "Where does the model run?": the member\'s computers with their state, or another machine', (await titles()) === 'Connect a model' && (await body()) === 'Where does the model run?' && picks === 'Laptopconnected* / Desk PCconnected* / Another machine', picks);
  await shot('connect-model-where');
  await pick('Laptop'); await sleep(150);
  const addr = await ev(`(function(){var i=document.querySelector('.bp-mdl-body .bp-ask-input');return (document.activeElement===i)+'|'+i.value+'|'+i.selectionStart+'-'+i.selectionEnd})()`);
  check('connect: then the address of the model server on that computer: Ollama\'s default filled in and selected, Back / Cancel / Connect', (await body()) === 'Address of the model server on Laptop' && addr === 'true|localhost:11434|0-15' && /LM Studio: localhost:1234/.test(await tt('.bp-mdl-body .bp-pc-other')) && (await ev(`[].map.call(document.querySelectorAll('.bp-mdl-body .bp-ask-acts button'),function(b){return b.textContent}).join(',')`)) === 'Back,Cancel,Connect', addr);
  const err = () => ev(`(function(){var e=document.querySelector('.bp-mdl-body .bp-connect-state');return e?e.className.replace('bp-connect-state','').trim()+':'+e.textContent:''})()`);
  let badOk = true; const badSeen = [];
  for (const bad of ['ollama', 'localhost:0', 'localhost:99999', 'http://localhost:11434', 'local host:80']) {
    await setVal('.bp-mdl-body .bp-ask-input', bad, 'input'); const cleared = await err(); await click('.bp-mdl-body .bp-ask-ok'); await sleep(80);
    const e = await err(); badSeen.push([bad, cleared, e]); if (cleared !== 'bad:' || e !== 'bad:Use host:port, for example localhost:11434.' || mdls.length) badOk = false;
  }
  check('connect: an address that is not host:port is refused in the dialog (five kinds), typing clears the words, nothing is sent', badOk, badSeen);
  cn.mdlErr = 'Laptop is asleep or off.';
  await setVal('.bp-mdl-body .bp-ask-input', ' 127.0.0.1:1234 ', 'input'); await ev(`document.querySelector('.bp-mdl-body .bp-ask-input').focus()`); await key('Enter', 'Enter');
  await k.until(async () => /asleep/.test(await err()), 4000);
  check('connect: Enter sends the address (trimmed) for that computer; a refusal shows in red and Connect can be pressed again', JSON.stringify(mdls[0]) === JSON.stringify({ machine_id: M1, target: '127.0.0.1:1234' }) && (await err()) === 'bad:Laptop is asleep or off.' && (await ev(`document.querySelector('.bp-mdl-body .bp-ask-ok').disabled`)) === false, [mdls, await err()]);
  cn.mdlErr = ''; cn.mdlDelay = 4600; cn.probe = 'The model server did not answer the check.';
  await click('.bp-mdl-body .bp-ask-ok'); await sleep(300);
  check('connect: Connect: "Connecting to Laptop…", Back and Connect are off meanwhile', (await err()) === 'busy:Connecting to Laptop…' && (await ev(`(function(){var a=document.querySelectorAll('.bp-mdl-body .bp-ask-acts button');return a[0].disabled&&a[2].disabled})()`)), await err());
  check('connect: after 4 s it says "Looking for its models…"', await k.until(async () => (await err()) === 'busy:Looking for its models…', 5500), await err());
  const donePage = await k.until(async () => { const t = await ev(`[].map.call(document.querySelectorAll('.bp-mdl-body > *'),function(x){return x.className.replace('bp-connect-state ','')+'='+x.textContent}).join(' / ')`); return /^ok=/.test(t) ? t : ''; }, 4000);
  check('connect: connected: the connection\'s name, what the check of the model server said, its models, Done', donePage === 'ok=Connected: Laptop (ollama) / bad=The model server did not answer the check. / bp-pc-other=qwen2.5, phi4 / bp-ask-acts=Done', donePage);
  await shot('connect-model-done');
  check('connect: the list in Settings shows the new connection at once, behind the dialog', (await conRows()) === 'Laptop: llama3 | Laptop (ollama): qwen2.5, phi4', await conRows());
  await click('.bp-mdl-body .bp-ask-ok'); await sleep(150);
  check('connect: Done closes the dialog', (await titles()) === '', await titles());
  await ev(`${ADD}.parentNode.querySelector('.pm-act.danger').click()`); await k.until(() => shown('.bp-ask-ok.danger'), 3000);
  check('connect: Remove on a model connection asks "Disconnect <it> from <the site\'s name>?"', (await tt('.bp-ask-body')) === 'Disconnect Laptop from ' + brandSlug + '?', await tt('.bp-ask-body'));
  await shot('brand-disconnect-model'); await topBtn('Cancel'); await sleep(150);
  // Back, and a model on a machine that is not connected yet
  cn.mdlDelay = 0; cn.probe = '';
  await openMdl(); await pick('Desk PC'); await sleep(100); await clickText('.bp-mdl-body .bp-ask-acts button', 'Back'); await sleep(100);
  check('connect: Back returns to "Where does the model run?"', (await body()) === 'Where does the model run?');
  await pick('Another machine'); await sleep(100);
  check('connect: Another machine: the address "as that machine sees it", and the button says Continue', (await body()) === 'Address of the model server, as that machine sees it' && (await tt('.bp-mdl-body .bp-ask-ok')) === 'Continue', await body());
  const nCodes = codes.length;
  await setVal('.bp-mdl-body .bp-ask-input', 'gpu-box.local:8080', 'input'); await click('.bp-mdl-body .bp-ask-ok');
  await k.until(async () => /CODE/.test(await tt('.bp-pc-line')), 4000);
  check('connect: Continue: the page with the line to paste on that machine, asked for a model at that address, waiting for the model server', (await titles()) === 'Connect a model' && JSON.stringify(codes[nCodes]) === '{"os":"linux","purpose":"model","target":"gpu-box.local:8080"}' && (await tt('.bp-ask-body')) === 'On that computer open a terminal, paste this line, and press Enter. It asks for your sudo password once.' && (await stIs('busy:Waiting for your model server…', 3000)), [codes[nCodes], await tt('.bp-ask-body'), await st()]);
  cn.models.push({ id: 'c7', name: 'gpu-box', state: 'pending', models: [] }); await sleep(2400);
  check('connect: a connection that is not up yet does not end the wait', (await st()) === 'busy:Waiting for your model server…', await st());
  cn.models[cn.models.length - 1].state = 'connected'; cn.models[cn.models.length - 1].models = [{ id: 'mistral' }];
  check('connect: when it is up: "Connected: gpu-box" and its models', (await stIs('ok:Connected: gpu-box', 5000)) && /mistral/.test(await ev(`[].map.call(${top}.querySelectorAll('.bp-pc-other'),function(x){return x.textContent}).join('|')`)), await st());
  await topBtn('Done'); await sleep(200);
  check('connect: Done closes it and the list in Settings has the three connections', (await titles()) === '' && (await conRows()) === 'Laptop: llama3 | Laptop (ollama): qwen2.5, phi4 | gpu-box: mistral', await conRows());
  for (const [how, close] of [['Esc', () => key('Escape', 'Escape')], ['Cancel', () => clickText('.bp-mdl-body .bp-ask-acts button', 'Cancel')], ['✕', () => ev(`${top}.querySelector('.bp-modal-x').click()`)]]) {
    await openMdl(); const was = (await titles()) === 'Connect a model'; await close(); await sleep(200);
    check('connect: ' + how + ' closes Connect a model' + (how === 'Esc' ? '' : ', Settings stays'), was && (await titles()) === '' && (how === 'Esc' || (await vis('.bp-stg-cat'))), await titles());
  }
  await k.end();
};

// ---- manage: the Manage projects pane. The rows are the server's own project tree (tasks with a folder), and "remove" is the server's own
// route: both are read back from the server. Two things are a workspace's work and are played by the phase, the way the rename phase does it:
//  - a new NAME in ⚙ renames the folder: the server asks first by itself (Move files); the save that carries the member's yes is answered by
//    the phase, which writes the new title and folder into the server's tables (what the workspace's move and the server do together);
//  - Archive project and Restore: the phase keeps the "archives folder" (projects/archive, projects/archives, projects/archives/restore) and,
//    when a pack or a restore is over, takes the project out of / puts it back into the server's tables and says so in the list's answer.
// Not reached without a real workspace or GitHub: a folder that really moves with a running session, a real pack and unpack, the download
// of an archive, and the rename / move / archive / unarchive / 🗑 buttons, which only a GitHub repository's row has.
const managePhase = async () => {
  const k = await kit('manage');
  k.noise = [
    k.refused(403, 'claw/sandbox', 'no workspace'), k.refused(403, 'claw/sessions', 'no workspace'), 
    k.refused(403, 'projects/active-host\\?project=mg-[a-z%2F/-]+', 'no workspace'), k.refused(404, 'github/repo/-\\d+/issues', 'no GitHub connection'),
    k.refused(403, 'projects/sources\\?project=mg-[a-z%2F/-]+', 'no workspace: project settings, the code sources'), k.refused(403, 'projects/files\\?project=mg-[a-z%2F/-]+', 'no workspace'),
    k.refused(501, 'inbox/account', 'no workspace: project settings, Email'), k.refused(501, 'firecrawl/account', 'no workspace: project settings, Web search'),
    k.refused(409, 'projects/settings', 'the server\'s own question before a rename moves a folder (Move files)'),
  ];
  const arch = [], sent = []; // the archives folder the phase keeps; every archive / restore / moving save the page sent
  const ids = {};
  await k.serve(['projects/archive*', 'projects/settings*'], async (p, r) => {
    if (r.path === 'projects/archive' && r.m === 'POST') {
      sent.push('archive ' + r.body.project);
      const name = r.body.project.replace(/\//g, '-') + '-20261223-101500.tar.gz';
      arch.push({ name, project: r.body.project, title: 'MG Old', mtime: Math.floor(Date.now() / 1000), size: 3 * 1048576, state: 'packing', polls: 0 });
      return k.reply(p, { ok: true, name });
    }
    if (r.path === 'projects/archives' && r.m === 'GET') {
      const notices = []; let changed = false;
      for (const a of arch.slice()) {
        if (a.state === 'ready') continue;
        if (++a.polls < 2) continue; // a pack or a restore takes two looks of the page
        if (a.state === 'packing') { a.state = 'ready'; a.polls = 0; seedSql(`DELETE FROM task_dir WHERE full_path = '${a.project}'`); notices.push({ text: a.title + ' is archived.', ok: true }); changed = true; }
        else { arch.splice(arch.indexOf(a), 1); seedSql(`INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (${ids.old}, :uid, '${a.project}', 0, 0)`); notices.push({ text: a.title + ' is restored.', ok: true }); changed = true; }
      }
      return k.reply(p, { ok: true, archives: arch.map(({ polls, ...a }) => a), notices, changed });
    }
    if (r.path === 'projects/archives/restore') { sent.push('restore ' + r.body.name); const a = arch.find((x) => x.name === r.body.name); if (!a) return k.reply(p, { message: 'No such archive.' }, 404); a.state = 'restoring'; a.polls = 0; return k.reply(p, { ok: true, name: a.name, project: a.project }); }
    if (r.path === 'projects/settings' && r.m === 'PUT' && r.body && r.body.move_files) { // the member said Move: the folder and the title change
      const f = (r.body.folders || [])[0]; sent.push('move ' + (f ? f.from + ' -> ' + f.to : '?') + ' as ' + r.body.display_name);
      seedSql(`UPDATE task_dir SET full_path = '${f.to}' WHERE full_path = '${f.from}';\nUPDATE posts SET title = '${r.body.display_name}' WHERE id = ${ids.solo}`);
      return k.reply(p, { ok: true, project: f.to, registered: true, remote: '', display_name: r.body.display_name, title: r.body.display_name, name: r.body.display_name, name_depth: 0, parents: [], show_hidden: false, machines: [], seat2: false, email: false, delivered: false, moved: [{ from: f.from, to: f.to }], closed: [] });
    }
  });
  await k.boot(`x.features=Object.assign({},x.features,{bridge:true})`);
  ids.acme = await k.task('MG Acme'); k.folder(ids.acme, 'mg-clients/mg-acme');
  ids.solo = await k.task('MG Solo'); k.folder(ids.solo, 'mg-solo');
  ids.gone = await k.task('MG Gone'); k.folder(ids.gone, 'mg-gone');
  ids.old = await k.task('MG Old'); k.folder(ids.old, 'mg-old');
  const PM = q('#pm-tree .pm-node');
  if (!(await k.open('manage-projects', 0, PM, 'Manage projects with its rows'))) { await k.end(); return; }
  await collectToasts();
  const rows = () => ev(`[].map.call(document.querySelectorAll('#pm-tree .pm-node'),function(n){if(!n.getClientRects().length)return '';var s=n.querySelector('.pm-sub');return (n.classList.contains('pm-group')?'📁 ':'')+n.querySelector('.pm-name').textContent+(s?' ('+s.textContent+')':'')}).filter(function(x){return /^(📁 )?(mg-|MG )/.test(x)}).join(' | ')`); // this phase's rows that are shown
  const node = (name) => `[].filter.call(document.querySelectorAll('#pm-tree .pm-node.pm-project'),function(n){return n.querySelector('.pm-name').textContent===${JSON.stringify(name)}})[0]`;
  const act = (name, label) => ev(`(function(){var n=${node(name)};if(!n)return false;var b=[].filter.call(n.querySelectorAll('.pm-act'),function(b){return b.textContent===${JSON.stringify(label)}})[0];if(!b)return false;b.click();return true})()`);
  const tree = async () => ((await api0('GET', 'projects/tree')).projects || []).filter((p) => /^mg-/.test(p.full_path)).map((p) => p.name + ' @ ' + p.full_path).sort().join(' | '); // what the server lists
  const PS = '.bp-proj-settings';

  // ---- the rows
  const r0 = await rows();
  check('manage: a row per project of the member, by its name with the folder beside it; a folder that holds projects is a row with them inside', r0 === '📁 mg-clients | MG Acme (mg-acme) | MG Gone (mg-gone) | MG Old (mg-old) | MG Solo (mg-solo)', r0);
  check('manage: the rows are what the server lists', (await tree()) === 'MG Acme @ mg-clients/mg-acme | MG Gone @ mg-gone | MG Old @ mg-old | MG Solo @ mg-solo', await tree());
  const acts = await ev(`[].map.call(${node('MG Solo')}.querySelectorAll('.pm-act'),function(b){return b.textContent}).join(',')`);
  check('manage: a project of the workspace offers ⚙ and remove (no GitHub buttons)', acts === '⚙,remove', acts);
  await ev(`[].filter.call(document.querySelectorAll('#pm-tree .pm-group .pm-caret'),function(c){return /mg-clients/.test(c.parentNode.textContent)})[0].click()`); await sleep(150);
  check('manage: the caret of a folder closes it: its projects are out of sight', (await rows()) === '📁 mg-clients | MG Gone (mg-gone) | MG Old (mg-old) | MG Solo (mg-solo)', await rows());
  await k.open('manage-projects', 0, PM, 'Manage projects after a reload');
  check('manage: a closed folder is still closed after a reload', (await rows()) === '📁 mg-clients | MG Gone (mg-gone) | MG Old (mg-old) | MG Solo (mg-solo)', await rows());
  await ev(`[].filter.call(document.querySelectorAll('#pm-tree .pm-group .pm-folder'),function(c){return c.textContent==='mg-clients'})[0].click()`); await sleep(150);
  check('manage: a press on the folder\'s name opens it again', /MG Acme \(mg-acme\)/.test(await rows()), await rows());
  await ev(`${node('MG Acme')}.querySelector('.pm-link').click()`);
  check('manage: a press on a project\'s name opens that project', await k.until(async () => /MG Acme/.test((await txt('.bp-top-name-txt')) || '') && (await vis('.bp-top-name-gear')), 8000), await txt('.bp-top-name-txt'));
  await settle(800);
  await k.open('manage-projects', 0, PM, 'Manage projects again'); await collectToasts();

  // ---- "+ project"
  await clickText('.bp-head .bp-ask-btn', '+ project');
  check('manage: "+ project" opens the New Task dialog', await k.seen(q('.bp-modal-ov .bp-newtodo-set'), 4000), await k.modal());
  await key('Escape', 'Escape'); await sleep(250); if (await k.modal()) { await click('.bp-modal-ov .bp-modal-x'); await sleep(200); }

  // ---- rename: ⚙, a new NAME, Save
  await act('MG Solo', '⚙');
  await k.until(async () => (await ev(`(${q(PS + ' .bp-ps-name')}||{}).value`)) === 'MG Solo', 6000);
  check('manage: ⚙ opens the project\'s settings: its name in the title and in NAME, its folder under the title', (await txt(PS + ' .bp-modal-title')) === '⚙ MG Solo' && (await txt(PS + ' .bp-ps-folder')) === 'mg-solo' && (await ev(`${q(PS + ' .bp-ps-name')}.value`)) === 'MG Solo', [await txt(PS + ' .bp-modal-title'), await txt(PS + ' .bp-ps-folder')]);
  const saveBtn = `[].filter.call(document.querySelectorAll('${PS} .bp-settings-gh .bp-ask-btn'),function(b){return b.textContent==='Save'})[0]`;
  await setVal(PS + ' .bp-ps-name', 'MG Solo Two', 'input'); await ev(`${saveBtn}.click()`);
  await k.seen(q('.bp-movefiles'), 5000);
  const mf = ((await txt('.bp-movefiles')) || '').replace(/\s+/g, ' ');
  check('manage: Save with a new name asks first, because the folder follows the name: "Move files", the project by name, the folder as it is and as it will be', /Move files/.test(mf) && /“MG Solo”/.test(mf) && /mg-solo → mg-solo-two/.test(mf) && /Any running session will be closed and files will be moved/.test(mf), mf);
  await click('.bp-movefiles-cancel'); await sleep(300);
  check('manage: Cancel there renames nothing: the server keeps the name and the folder, the settings stay open with Save to press again', /MG Solo @ mg-solo($| )/.test(await tree()) && (await vis(PS)) && (await ev(`${saveBtn}.disabled`)) === false && !sent.some((x) => /^move/.test(x)), [await tree(), sent]);
  await ev(`${saveBtn}.click()`); await k.seen(q('.bp-movefiles'), 5000); await click('.bp-movefiles-go');
  await k.until(async () => !(await vis(PS)), 6000);
  const tSaved = await k.toasts();
  check('manage: Move renames: the page says "saved" and the settings close', !(await vis(PS)) && /saved/.test(tSaved) && sent.includes('move mg-solo -> mg-solo-two as MG Solo Two'), [tSaved, sent]);
  check('manage: the list is read again at once: the row shows the new name and the new folder', await k.until(async () => /MG Solo Two \(mg-solo-two\)/.test(await rows()) && !/MG Solo \(/.test(await rows()), 5000), await rows());
  check('manage: and that is what the server lists now', /MG Solo Two @ mg-solo-two/.test(await tree()) && !/@ mg-solo($| )/.test(await tree()), await tree());

  // ---- remove from the list, with its confirm
  await act('MG Gone', 'remove'); await k.seen(q('.bp-modal-ov .bp-ask-ok'), 4000);
  const cf = await k.modal();
  check('manage: remove asks first: it names the project and says its files in the workspace stay', /Remove MG Gone from your project list\?/.test(cf) && /in your workspace stay/.test(cf) && /Remove$/.test(cf), cf);
  await clickText('.bp-modal-ov .bp-ask-btn', 'Cancel'); await sleep(300);
  check('manage: Cancel removes nothing: the row and the server\'s list still have it', /MG Gone/.test(await rows()) && /MG Gone @ mg-gone/.test(await tree()) && !(await k.modal()), await rows());
  await act('MG Gone', 'remove'); await k.seen(q('.bp-modal-ov .bp-ask-ok'), 4000); await click('.bp-modal-ov .bp-ask-ok');
  const goneRow = await k.until(async () => !/MG Gone/.test(await rows()), 6000);
  const tGone = await k.toasts();
  check('manage: Remove: the page says "removed", the row is gone and the server no longer lists the project', goneRow && /removed/.test(tGone) && !/MG Gone/.test(await tree()), [tGone, await rows(), await tree()]);

  // ---- archive from ⚙, then restore from Settings, Your data
  await act('MG Old', '⚙'); await k.until(async () => (await ev(`(${q(PS + ' .bp-ps-name')}||{}).value`)) === 'MG Old', 6000);
  const arcBtn = `[].filter.call(document.querySelectorAll('${PS} .bp-ask-btn'),function(b){return b.textContent==='Archive project'})[0]`;
  await k.until(() => ev(`${arcBtn}&&!${arcBtn}.disabled`), 4000);
  await ev(`${arcBtn}.click()`); await k.until(async () => /Archive MG Old\?/.test(await k.modal()), 4000);
  const ca = await k.modal();
  check('manage: Archive project asks first and says what happens (the session stops, the folder is packed, the project leaves the list, where to restore it)', /Archive MG Old\?/.test(ca) && /packed into one file/.test(ca) && /restore it from Settings, Your data/.test(ca), ca);
  await ev(`(function(){var o=document.querySelectorAll('.bp-modal-ov');[].filter.call(o[o.length-1].querySelectorAll('.bp-ask-btn'),function(b){return b.textContent==='Cancel'})[0].click()})()`); await sleep(300);
  check('manage: Cancel archives nothing and the settings stay open', !sent.some((x) => /^archive/.test(x)) && (await vis(PS)), sent);
  await ev(`${arcBtn}.click()`); await k.until(async () => /Archive MG Old\?/.test(await k.modal()), 4000);
  await ev(`(function(){var o=document.querySelectorAll('.bp-modal-ov');o[o.length-1].querySelector('.bp-ask-ok').click()})()`);
  await k.until(async () => !(await vis(PS)) && sent.includes('archive mg-old'), 5000);
  const tArc = await k.toasts();
  check('manage: Archive: the workspace is asked to pack this project, the settings close and the page says "archiving MG Old…"', sent.includes('archive mg-old') && !(await vis(PS)) && /archiving MG Old…/.test(tArc), [sent, tArc]);
  const tDone = await k.until(async () => { const t = await k.toasts(); return /MG Old is archived\./.test(t) ? t : ''; }, 12000);
  check('manage: when the pack is over the page says so by itself (it kept asking)', !!tDone, tDone);
  await k.open('manage-projects', 0, PM, 'Manage projects after the archive');
  check('manage: the archived project is off the list', !/MG Old/.test(await rows()) && /MG Solo Two/.test(await rows()), await rows());
  await k.open('settings', 0, q('.bp-stg-cat'), 'Settings'); await collectToasts();
  await click('.bp-stg-cat[data-cat=data]');
  const paRows = () => ev(`[].map.call(document.querySelectorAll('#bp-proj-archives .bp-pa-row'),function(r){return r.innerText.replace(/\\s+/g,' ').trim()}).join(' | ')`);
  await k.until(async () => /MG Old/.test(await paRows()), 6000);
  check('manage: Settings, Your data lists the archive: the project\'s name, its date and size, Restore / Download / Delete; the rail counts it', /^MG Old .*3\.0 MB.*Restore.*Download.*Delete$/.test(await paRows()) && (await txt('#bp-stg-st-data')) === '1 archived', [await paRows(), await txt('#bp-stg-st-data')]);
  await ev(`[].filter.call(document.querySelectorAll('#bp-proj-archives .bp-pa-row button'),function(b){return b.textContent==='Restore'})[0].click()`);
  const busy = await k.until(async () => /Restoring…/.test(await paRows()), 5000);
  const tRes = await k.toasts();
  check('manage: Restore: the workspace is asked for that archive, the page says "restoring MG Old…" and the row says "Restoring…" without its buttons', busy && sent.some((x) => /^restore mg-old-/.test(x)) && /restoring MG Old…/.test(tRes) && !/Download/.test(await paRows()), [sent, tRes, await paRows()]);
  const back = await k.until(async () => (await paRows()) === '' && /^No archived projects\./.test((await txt('#bp-proj-archives .bp-pa-empty')) || ''), 12000);
  const tBack = await k.toasts();
  check('manage: when the restore is over the page says so, the archive leaves the list and the rail\'s count goes', back && /MG Old is restored\./.test(tBack) && (await txt('#bp-stg-st-data')) === '', [tBack, await paRows(), await txt('#bp-stg-st-data')]);
  await k.open('manage-projects', 0, PM, 'Manage projects after the restore');
  check('manage: the restored project is back on the list', /MG Old \(mg-old\)/.test(await rows()), await rows());
  await k.end();
};

// ---- psettings: a project's settings, opened by the ⚙ beside its name. Parent names shown, Show hidden files and the repository address are
// saved by the server's own route and read back from it, and a reopened dialog and a reloaded page show them. The second seat: the row is
// hidden on a plan with one seat per project (the member's plan is set behind the server's back for this, and put back at the end); on a
// plan with two, the server's own answer without a workspace is shown first (it cannot make the second copy), then the phase plays the
// workspace: it answers the save and sets the flag the server sets once the copy exists, so a reopened dialog reads it from the server.
// Not reached without a real workspace: the link to a repository (first push), Test access and the access keys, code sources, Email and Web
// search accounts, the second copy of the files itself and its session, "saved - the clone's .mam/context.md was refreshed".
const psettingsPhase = async () => {
  const PJ = 'ps-site';
  const k = await kit('psettings');
  k.noise = [
    k.refused(403, 'claw/sandbox', 'no workspace'), 
    k.refused(403, k.rx('projects/active-host?project=' + PJ), 'no workspace'), k.refused(404, 'github/repo/-\\d+/issues', 'no GitHub connection'),
    k.refused(403, k.rx('projects/sources?project=' + PJ), 'no workspace: the code sources'), k.refused(403, k.rx('projects/files?project=' + PJ), 'no workspace'),
    k.refused(501, 'inbox/account', 'no workspace: Email'), k.refused(501, 'firecrawl/account', 'no workspace: Web search'),
    k.refused(422, 'projects/settings', 'the server refuses an address that is no clone address (checked here)'),
    k.refused(403, 'projects/access-key', 'no workspace: the access key the dialog offers for an address that is not https'),
    k.refused(409, 'projects/settings', 'the server cannot add a second seat without a workspace (checked here)'),
  ];
  const plan = (env) => runNode('node', [(process.env.SRC_DIR || E2E_DIR) + '/seed-plan.mjs'], { env: { ...process.env, ROOT: process.cwd(), MAM_SECRETS: '/dev/null', MAM_DB: E2E_DIR + '/data/t.sqlite', ...env }, encoding: 'utf8' }).trim().split('\n').pop();
  let playSeat = false; const seatSaves = [];
  let filesAsked = 0; // the Files panel's list (F5): the phase is the workspace, which shows the dot files when the server's setting says so
  await k.serve(['projects/settings*', 'projects/files*'], async (p, r) => {
    if (r.path === 'projects/files') {
      filesAsked++; const shown = !!(await api0('GET', 'projects/settings?project=' + PJ)).show_hidden;
      return k.reply(p, { files: ['index.html', 'site.css'].concat(shown ? ['.gitignore', '.claude/notes.md'] : []), hidden: shown ? 0 : 2 });
    }
    if (r.m === 'PUT' && playSeat && r.body && r.body.seat2 !== undefined) { // the workspace made (or removed) the second copy: the flag is set as the server sets it
      seatSaves.push(r.body); plan({ PROJECT: PJ, SEAT2: r.body.seat2 ? '1' : '0' });
      return k.reply(p, { ok: true, project: PJ, registered: true, remote: '', display_name: 'PS Site', title: 'PS Site', name: 'PS Clients/PS Site', name_depth: 1, parents: ['PS Clients'], show_hidden: true, machines: [], seat2: !!r.body.seat2, email: false, delivered: false, moved: [], closed: [] });
    }
  });
  const planWas = plan({ TIER: 'low' }); // one seat per project
  try {
    const Par = await k.task('PS Clients'), T = await k.task('PS Site');
    await api('POST', 'todo/' + T + '/move', { parent: Par });
    k.folder(T, PJ);
    const PS = '.bp-proj-settings';
    const held = () => api0('GET', 'projects/settings?project=' + PJ); // what the server holds
    const f = () => ev(`(function(){var m=${q(PS)};if(!m)return null;var hid=[].filter.call(m.querySelectorAll('label.bp-ctx-depth'),function(l){return /Show hidden files/.test(l.textContent)})[0];var seat=m.querySelector('.bp-seat-btn'),arc=[].filter.call(m.querySelectorAll('.bp-ask-btn'),function(b){return b.textContent==='Archive project'})[0],sv=[].filter.call(m.querySelectorAll('.bp-settings-gh .bp-ask-btn'),function(b){return b.textContent==='Save'})[0];
      return {title:m.querySelector('.bp-modal-title').textContent,folder:(m.querySelector('.bp-ps-folder')||{}).textContent,name:m.querySelector('.bp-ps-name').value,depth:m.querySelector('.bp-ctx-depth-n').value,eg:m.querySelector('.bp-ctx-depth-eg').textContent,hidden:hid.querySelector('input').checked,remote:m.querySelector('input.bp-ctx-remote:not(.bp-ps-name)').value,test:m.querySelector('.bp-np-testout').textContent,
        secs:[].map.call(m.querySelectorAll('.bp-sec-label'),function(s){return s.getClientRects().length?s.textContent:''}).filter(Boolean).join(','),seat:seat&&seat.getClientRects().length?seat.textContent+(seat.disabled?' (off)':''):'',arcOff:arc.disabled,arcTitle:arc.title,saveOff:sv.disabled}})()`);
    const open = async () => { await click('.bp-top-name-gear'); await k.until(async () => { const s = await f(); return s && !s.saveOff && s.name ? s : null; }, 6000); await sleep(200); return f(); };
    const press = (text) => ev(`(function(){var b=[].filter.call(document.querySelectorAll('${PS} .bp-ask-btn'),function(b){return b.textContent===${JSON.stringify(text)}})[0];if(!b)return false;b.click();return true})()`);
    const closed = () => k.until(async () => !(await ev(`!!${q(PS)}`)), 5000);
    const load = async () => { const ok = await k.open('project', -T, q('.bp-top-name-gear'), 'the project with its ⚙'); await collectToasts(); return ok; };
    if (!(await load())) return;
    // the Files panel is open while the settings are changed (F5 below)
    const FP = '.ptodo-files', fnote = () => txt(FP + ' .bp-ft-note');
    await click('.td-sess-files'); await k.until(async () => /^2 files/.test((await fnote()) || ''), 6000);
    const fn0 = await fnote();

    // ---- open: what the dialog shows
    const s0 = await open();
    check('psettings: ⚙ opens the settings of this project: its name in the title and in NAME, its folder under the title', s0 && s0.title === '⚙ PS Site' && s0.name === 'PS Site' && s0.folder === PJ, s0);
    check('psettings: its parts: NAME, REPOSITORY, CODE SOURCES, FILES, EMAIL, WEB SEARCH, ARCHIVE', s0 && s0.secs === 'NAME,REPOSITORY,CODE SOURCES,FILES,EMAIL,WEB SEARCH,ARCHIVE', s0 && s0.secs);
    check('psettings: as the server holds them: no parent name shown (the example is the bare name), hidden files off, no address', s0 && s0.depth === '0' && s0.eg === '→ PS Site' && s0.hidden === false && s0.remote === '', s0);
    check('psettings: on a plan with one seat per project there is no SECOND SEAT part', s0 && s0.seat === '' && !/SECOND SEAT/.test(s0.secs), s0 && [s0.seat, s0.secs]);

    // ---- change, save, reopen
    await setVal(PS + ' .bp-ctx-depth-n', '1', 'input');
    check('psettings: Parent names shown set to 1: the example follows at once with the parent\'s name in front', (await f()).eg === '→ PS Clients/PS Site', await f());
    await ev(`[].filter.call(document.querySelectorAll('${PS} label.bp-ctx-depth'),function(l){return /Show hidden files/.test(l.textContent)})[0].querySelector('input').click()`);
    await press('Save');
    const askedBefore = filesAsked;
    check('psettings: Save: the page says "saved" and the dialog closes', (await closed()) && /saved/.test(await k.toasts()));
    // F5 (staging pass 2026-12-23): the open Files panel lists the hidden files right after the save, without its ⟳
    const fn1 = await k.until(async () => { const t = (await fnote()) || ''; return /^4 files/.test(t) ? t : null; }, 5000);
    check('psettings: Show hidden files saved: the open Files panel reloads its list by itself (the hidden files listed, no "hidden" count left), with one request', /^2 files · 2 hidden/.test(fn0) && !!fn1 && !/hidden/.test(fn1) && filesAsked === askedBefore + 1, { fn0, fn1: fn1 || await fnote(), asked: filesAsked - askedBefore });
    await click(FP + ' .ptodo-files-collapse'); await settle(200);
    const h1 = await held();
    check('psettings: the server holds the saved values (1 parent name, hidden files shown) and nothing else changed (same name, same folder)', h1.name_depth === 1 && h1.show_hidden === true && h1.title === 'PS Site' && h1.project === PJ && h1.remote === '', h1);
    check('psettings: the project is named with its parent in the top bar now', await k.until(async () => /PS Clients\/PS Site/.test((await txt('.bp-top-name-txt')) || ''), 5000), await txt('.bp-top-name-txt'));
    const s1 = await open();
    check('psettings: opened again, the dialog shows the saved values', s1 && s1.depth === '1' && s1.eg === '→ PS Clients/PS Site' && s1.hidden === true && s1.name === 'PS Site', s1);
    // closing without Save keeps nothing
    await setVal(PS + ' .bp-ctx-depth-n', '3', 'input'); await key('Escape', 'Escape');
    check('psettings: Esc closes the dialog without saving (the server still holds 1)', (await closed()) && (await held()).name_depth === 1, await held());
    await open(); await setVal(PS + ' .bp-ctx-depth-n', '4', 'input'); await click(PS + ' .bp-modal-x');
    check('psettings: ✕ closes it without saving', (await closed()) && (await held()).name_depth === 1);
    await open(); await ev(`${q(PS)}.closest('.bp-modal-ov').click()`);
    check('psettings: a press beside the dialog closes it', await closed());
    await load();
    const s2 = await open();
    check('psettings: after a reload of the page the dialog still shows the saved values', s2 && s2.depth === '1' && s2.hidden === true && s2.eg === '→ PS Clients/PS Site', s2);

    // ---- the repository address
    await setVal(PS + ' input.bp-ctx-remote:not(.bp-ps-name)', 'not an address', 'input'); await k.toasts(); await press('Save');
    const tBad = await k.until(async () => { const t = await k.toasts(); return /not an accepted clone address/.test(t) ? t : ''; }, 5000);
    const s3 = await f();
    check('psettings: an address that is no clone address: the server\'s words, the dialog stays open, Save can be pressed again, nothing is saved', !!tBad && s3 && s3.saveOff === false && (await held()).remote === '', [tBad, s3 && s3.saveOff]);
    await setVal(PS + ' input.bp-ctx-remote:not(.bp-ps-name)', 'https://github.com/example/ps-site.git', 'input'); await press('Save');
    const s4 = await k.until(async () => { const s = await f(); return s && /^Saved, but the project could not be linked: /.test(s.test) ? s : null; }, 8000);
    check('psettings: a real address without a workspace: "Saved, but the project could not be linked: <why>", and the dialog stays open to try again', !!s4 && s4.saveOff === false, s4 || (await f()));
    check('psettings: the address is saved all the same: the server holds it', (await held()).remote === 'https://github.com/example/ps-site.git', await held());
    await click(PS + ' .bp-modal-x'); await closed();
    const s5 = await open();
    check('psettings: opened again, the dialog shows the address', s5 && s5.remote === 'https://github.com/example/ps-site.git' && s5.depth === '1', s5);
    await click(PS + ' .bp-modal-x'); await closed();

    // ---- the second seat
    plan({ TIER: 'high' }); // two seats per project
    await load();
    const s6 = await open();
    check('psettings: on a plan with two seats the dialog has SECOND SEAT: what it is, and "Add a second seat"', s6 && /SECOND SEAT/.test(s6.secs) && s6.seat === 'Add a second seat' && /A second session on this project, in its own copy of the files/.test((await txt(PS + ' .bp-seat-line')) || ''), s6 && [s6.secs, s6.seat]);
    const topOv = `(function(){var o=document.querySelectorAll('.bp-modal-ov');return o[o.length-1]})()`;
    const answer = (text) => ev(`(function(){var b=[].filter.call(${topOv}.querySelectorAll('.bp-ask-btn'),function(b){return b.textContent===${JSON.stringify(text)}})[0];if(!b)return false;b.click();return true})()`);
    await click(PS + ' .bp-seat-btn'); await k.until(async () => /Add a second seat/.test(await k.modal()) && (await ev(`document.querySelectorAll('.bp-modal-ov').length`)) === 2, 4000);
    const ask = await k.modal();
    check('psettings: Add a second seat explains first and asks (Add / Cancel)', /^Add a second seat/.test(ask) && /Add$/.test(ask) && ask.length > 80, ask);
    await answer('Cancel'); await sleep(300);
    check('psettings: Cancel adds nothing: the button still says "Add a second seat", the server holds no second seat', (await f()).seat === 'Add a second seat' && (await held()).seat2 === false, await f());
    await k.toasts(); await click(PS + ' .bp-seat-btn'); await k.until(async () => (await ev(`document.querySelectorAll('.bp-modal-ov').length`)) === 2, 4000); await answer('Add');
    const tNo = await k.until(async () => { const t = await k.toasts(); return /second seat/.test(t) ? t : ''; }, 6000);
    check('psettings: without a workspace the server cannot make the second copy: its words are shown, the button is back to "Add a second seat", nothing is held', /no copy in your workspace yet, so it cannot have a second seat/.test(tNo) && (await f()).seat === 'Add a second seat' && (await held()).seat2 === false, [tNo, await f()]);
    playSeat = true; // from here the phase is the workspace
    await click(PS + ' .bp-seat-btn'); await k.until(async () => (await ev(`document.querySelectorAll('.bp-modal-ov').length`)) === 2, 4000); await answer('Add');
    const s7 = await k.until(async () => { const s = await f(); return s && s.seat === 'Remove the second seat' ? s : null; }, 6000);
    const tAdd = await k.toasts();
    check('psettings: with a workspace that makes the copy: the page says "second seat added" and the button turns into "Remove the second seat"', !!s7 && /second seat added/.test(tAdd) && JSON.stringify(seatSaves[0]) === JSON.stringify({ project: PJ, seat2: true }), [tAdd, s7 || (await f()), seatSaves]);
    check('psettings: in the same open dialog Archive project goes off once the second seat is there', !!s7 && s7.arcOff === true && s7.arcTitle === 'Turn off the second seat first', s7 && [s7.arcOff, s7.arcTitle]);
    await click(PS + ' .bp-modal-x'); await closed();
    const s8 = await open();
    check('psettings: opened again, the dialog reads the second seat from the server: "Remove the second seat", Archive off with its reason', s8 && s8.seat === 'Remove the second seat' && s8.arcOff === true && s8.arcTitle === 'Turn off the second seat first' && (await held()).seat2 === true, s8);
    await click(PS + ' .bp-seat-btn'); await k.until(async () => /Remove the second seat\?/.test(await k.modal()), 4000);
    const ask2 = await k.modal();
    check('psettings: Remove the second seat asks first and says its copy of the files is deleted', /Remove the second seat\? Its copy of the files is deleted from your workspace\./.test(ask2), ask2);
    await answer('Remove');
    const s9 = await k.until(async () => { const s = await f(); return s && s.seat === 'Add a second seat' ? s : null; }, 6000);
    check('psettings: Remove: the page says "second seat removed", the button is "Add a second seat" again and the server holds no second seat', !!s9 && /second seat removed/.test(await k.toasts()) && (await held()).seat2 === false, s9 || (await f()));
    await click(PS + ' .bp-modal-x'); await closed();
  } finally {
    plan({ TIER: planWas || 'low' }); // the member's plan as it was
    await k.end();
  }
};

// ---- views: every view, every Settings category and every kind of dialog is opened ONCE, and nothing may throw (2026-12-23, after the cut of the
// SPA into modules: a name a module forgot to import only fails when its line runs). One member with one of everything: a plain task with text, a
// wikilink and a chat, a task with steps, a task of today, an event, a repeating event, a finished and an archived task, a project with steps, a
// journal day with text and a wikilink. Every step is one check: the thing it opens was shown, and while it was open the page recorded no uncaught
// error or unhandled rejection (Runtime.exceptionThrown), no console.error and no failed request (a 4xx / 5xx answer, a module under /app/m/ that
// did not load). The view TYPES are read from the app's own dispatcher (renderRight in app/nav.js): a type without a step here fails the phase.
// How it relates to dev/spa-split/walk.mjs: the same way of opening a view (the tab's pinned view, then a reload) and the same three kinds of
// recorded error; walk.mjs clicks every button it finds and writes the page down for a diff of two builds (no verdict, many minutes), this phase
// opens a fixed list by name, says PASS or FAIL per step, and takes about a minute.
// NOISE below = requests the throwaway server refuses because it has no workspace, no GitHub and no mail or search service: each line is one exact
// request. KNOWN = real findings that are reported and not fixed here: a step whose only errors are known prints KNOWN instead of PASS or FAIL
// and is counted apart in the total.
const viewsPhase = async () => {
  phase = 'views';
  await send('Emulation.clearDeviceMetricsOverride');
  if (fetchHook) { await send('Fetch.disable'); fetchHook = null; }
  const t0 = Date.now();
  const rx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const refused = (status, path, why) => [new RegExp('^log: Failed to load resource: the server responded with a status of ' + status + ' \\([A-Za-z ]+\\) /api/bp/v1/' + path + '$'), why];
  const PJ = 'vw-project'; // the folder of this phase's project
  const NOISE = [
    refused(403, 'claw/sandbox', 'no workspace: the state of the member\'s sandbox'),
    refused(403, rx('projects/active-host?project=' + PJ), 'no workspace: which host runs the project'),
    refused(404, 'github/repo/-\\d+/issues', 'no GitHub connection: the issues of the project\'s repository'),
    refused(403, rx('projects/sources?project=' + PJ), 'no workspace: project settings, the extra source repositories'),
    refused(403, rx('projects/settings?project=' + PJ), 'no workspace: project settings, the stored values'),
    refused(501, 'inbox/account', 'no workspace: project settings, the Email option'),
    refused(501, 'firecrawl/account', 'no workspace: project settings, the Web search option'),
    refused(403, rx('projects/files?project=' + PJ), 'no workspace: the files of the project'),
    refused(403, 'claude/usage', 'the same request while the page is told it has a workspace (the archive list of Settings)'),
    refused(403, 'claw/sessions', 'no workspace: the sessions a page with a workspace asks for at its start (the archive list of Settings)'),
    refused(501, 'claude/usage', 'no workspace: the usage of the member\'s Claude account (the chip in the top bar, the Members list)'),
  ];
  const KNOWN = []; // [the line, the steps it belongs to, what it is]; empty since Settings, This site was fixed (2026-12-23)
  const lines = [], went = new Set(), slow = []; let mark = errors.length, known = 0;
  const took = () => errors.splice(mark).map((e) => e.replace(/^\[[^\]]*\] /, '').split(BASE).join('')).filter((l) => !NOISE.some((n) => n[0].test(l)));
  // one step: fn opens the thing and throws when it is not shown; then the page gets a moment to finish, and what it recorded is this step's
  const at = async (name, fn) => {
    let fail = ''; const ts = Date.now();
    try { await fn(); } catch (e) { fail = 'the walk stopped: ' + String(e && e.message).slice(0, 300); try { await shot('views-stopped-' + (lines.length + 1)); } catch (e2) { /* no picture */ } }
    await settle(350);
    const errs = took(); if (fail) errs.unshift(fail);
    const real = errs.filter((l) => !KNOWN.some((k) => k[0].test(l) && k[1].test(name)));
    if (errs.length && !real.length) { known++; knownSteps++; console.log('KNOWN views: ' + name + '  <<< ' + JSON.stringify(errs)); }
    else check('views: ' + name, !errs.length, errs);
    lines.push(name); slow.push([Date.now() - ts, name]);
    if (fail) { for (let i = 0; i < 3 && (await anyOpen().catch(() => '')); i++) { await key('Escape', 'Escape'); await settle(200); } } // the next step starts without this one's dialog
  };
  const shown = async (expr, what, ms = 6000) => { const t = Date.now(); while (Date.now() - t < ms) { try { if (await ev('!!(' + expr + ')')) return; } catch (e) {} await sleep(25); } throw new Error('not shown: ' + what); };
  const hit = async (sel, text) => { if (!(await (text === undefined ? ev(`(function(){var e=[].filter.call(document.querySelectorAll(${JSON.stringify(sel)}),function(x){return x.getClientRects().length})[0];if(!e)return false;e.click();return true})()`) : clickText(sel, text)))) throw new Error('nothing to click: ' + sel + (text === undefined ? '' : ' "' + text + '"')); };
  const OPEN = '.bp-modal-ov,.ptmenu,.bp-cal-pop,.bp-wl-pal,.bp-links-pick-menu,.bp-pa-menu';
  const anyOpen = () => ev(`[].map.call(document.querySelectorAll(${JSON.stringify(OPEN)}),function(n){return n.getClientRects().length?n.className:''}).filter(Boolean).join(' | ')`);
  // Esc closes whatever is open (a modal over a modal needs it twice); a dialog that stays is a failure of the step
  const shut = async () => { for (let i = 0; i < 4; i++) { if (!(await anyOpen())) return; await key('Escape', 'Escape'); await settle(200); } const left = await anyOpen(); if (left) throw new Error('still open after Esc: ' + left); };
  // a view by its type and id: pinned as this tab's view, then the page is loaded again (what a reload on that view does)
  const go = async (type, id, sel) => {
    went.add(type);
    await ev(`(function(){var v=JSON.stringify({type:${JSON.stringify(type)},id:${JSON.stringify(id)},u:BP_BOOT.uid});sessionStorage.setItem('bp_view',v);localStorage.setItem('bp_view',v);window.__vwOld=1})()`);
    await send('Page.navigate', { url: BASE + '/app/' });
    await shown(`!window.__vwOld&&window.BP_BOOT&&${q('#bp-right')}&&(${sel})`, 'the ' + type + ' view', 15000);
    await settle(800); // the server copy of the view is sent 600 ms after it opens
  };
  const SHOWS = { // what each view type draws
    journal: q('#bp-journal-body'), todo: q('#bp-todo-body'), project: q('.bp-top-name-gear') + '&&' + q('#bp-todo-body'), 'manage-projects': q('.pm-act'), tasks: q('#bp-at .bp-at-row'),
    graph: q('.bp-graph-find'), calendar: q('.bp-cal-num'), settings: q('.bp-stg-cat'), sessions: q('.bp-mind'), minds: q('.bp-mind'),
  };

  // ---- the member's data
  const mk = async (title, f) => { const r = await api('POST', 'todo', { title, status: 'publish', ...(f || {}) }); if (!r.id) throw new Error('no task made: ' + JSON.stringify(r).slice(0, 200)); return r.id; };
  const wl = (id, label, type) => `<a class="bp-wikilink" data-bp-link="${id}" data-bp-type="${type || 'todo'}" href="#">${label}</a>`;
  let T1 = 0, T2 = 0, TE = 0, TR = 0, TP = 0;
  await at('the member\'s data: one of everything', async () => {
    seedProject(); // the "high" plan: room for these tasks after everything the phases before made
    T2 = await mk('VW steps task');
    const s1 = (await api('POST', 'todo/' + T2 + '/steps', { title: 'VW step one' })).step;
    await api('POST', 'todo/' + T2 + '/steps', { title: 'VW sub step', under: s1.id });
    await api('POST', 'todo/' + T2 + '/steps', { title: 'VW step two' });
    T1 = await mk('VW plain todo', { content: '<p>VW first text</p>' });
    await api('POST', 'todo/' + T1, { content: `<p>VW body text, with a link to ${wl(T2, 'VW steps task')}</p>` });
    await api('POST', 'calendar/task', { date: TODAY, title: 'VW task today' });
    TE = (await api('POST', 'calendar/event', { date: TODAY, title: 'VW event today', start: '10:00', end: '11:00' })).id;
    TR = (await api('POST', 'calendar/event', { date: TODAY, title: 'VW weekly', start: '12:00', end: '12:30', every: 'week' })).id;
    await api('POST', 'todo/bulk', { ids: [await mk('VW finished')], action: 'finish' });
    await api('POST', 'todo/bulk', { ids: [await mk('VW archived')], action: 'archive' });
    TP = await mk('VW Project', { content: '<p>the notes of the project</p>' });
    seedSql(`INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (${TP}, :uid, '${PJ}', 0, 0)`);
    await api('POST', 'todo/' + TP + '/steps', { title: 'VW project step' });
    await api('POST', 'journal/day/' + TODAY, { content: '<p>VW journal, first text</p>' });
    await api('POST', 'journal/day/' + TODAY, { content: `<p>VW journal text, with a link to ${wl(T1, 'VW plain todo')}</p>` });
    seedChat(T1, 'a views question');
    if (!TE || !TR) throw new Error('no event made');
  });

  // ---- the journal day (view type journal): the day's line and list, another day, the editor's dialogs
  await at('view journal', async () => { await go('journal', 0, SHOWS.journal); });
  await at('journal: the day list', async () => { await hit('.bp-dayline-cnt'); await shown(q('.bp-modal-ov .bp-cal-item'), 'the list of the day'); await shut(); });
  await at('journal: the day before and back', async () => { await hit('.bp-daynav .bp-navbtn'); await settle(500); await clickText('.bp-daynav .bp-navbtn', 'today'); await shown(`/VW journal text/.test(${q('#bp-journal-body')}.textContent)`, 'today again'); });
  await at('dialog: the [[ palette', async () => {
    await ev(`(function(){var b=${q('#bp-journal-body')};b.focus();var r=document.createRange();r.selectNodeContents(b);r.collapse(false);var s=getSelection();s.removeAllRanges();s.addRange(r)})()`);
    await typeText(' [[VW st'); await shown(q('.bp-wl-pal .bp-wl-row'), 'the palette with its rows');
    await key('Enter', 'Enter'); await settle(400);
    await shown(`!${q('.bp-wl-pal')}&&${q('#bp-journal-body')}.querySelectorAll('a.bp-wikilink').length===2`, 'the chosen link in the text');
  });
  await at('dialog: bpPrompt (the editor\'s Link)', async () => { await clickText('.rte-btn', 'Link'); await shown(q('.bp-modal-ov .bp-ask-input'), 'the prompt'); await shut(); });
  const history = async () => {
    await hit('.rte-hist'); await shown(q('.bp-history-mode'), 'History');
    for (const m of ['Compare with current', 'Compare with previous', 'Version']) { await hit('.bp-history-mode', m); await settle(300); await shown(`[].some.call(document.querySelectorAll('.bp-history-mode.is-on'),function(b){return b.textContent===${JSON.stringify(m)}})`, 'the mode ' + m); }
    await hit('.bp-history-close'); await shown(`!${q('.bp-history-mode')}`, 'History closed');
  };
  await at('dialog: History of the day, and Compare', history);
  await at('journal: a wikilink opens its task', async () => { await hit('#bp-journal-body a.bp-wikilink'); await shown(`${q('#bp-todo-body')}&&/VW plain todo/.test(${q('.bp-top-name-txt')}.textContent)`, 'the linked task'); await settle(800); });

  // ---- a task with a chat
  await at('dialog: History of a task, and Compare', history);
  await at('dialog: the model picker of a chat', async () => {
    await shown(q('select.chat-model'), 'the chat with its model picker');
    const n = await ev(`(function(){var s=${q('select.chat-model')};s.selectedIndex=(s.selectedIndex+1)%s.options.length;s.dispatchEvent(new Event('change',{bubbles:true}));return s.options.length})()`);
    if (n < 2) throw new Error('the model picker has ' + n + ' choices');
  });
  await at('dialog: bpAsk and bpWait (stop a chat)', async () => {
    await ev(`(function(){window.__vwWait=0;new MutationObserver(function(ms){ms.forEach(function(m){[].forEach.call(m.addedNodes,function(n){if(n.classList&&n.classList.contains('bp-wait'))window.__vwWait++})})}).observe(document.body,{childList:true})})()`);
    await ev(`[].filter.call(document.querySelectorAll('.term-att'),function(b){return /stop this chat/.test(b.title)})[0].dispatchEvent(new MouseEvent('click',{bubbles:true,shiftKey:true}))`);
    await shown(`${q('.bp-modal-ov .bp-ask-ok')}&&/Stop now/.test(${q('.bp-modal-ov .bp-ask-ok')}.textContent)`, 'the question');
    await hit('.bp-modal-ov .bp-ask-ok'); await shown('window.__vwWait>0', 'the wait card'); await shown(`!${q('.bp-wait')}`, 'the wait card gone', 15000);
  });

  // ---- the top bar: search, New Task, Usage
  await at('search (the switcher): typed, Enter opens the match', async () => {
    await hit('.bp-fold-search:not(.bp-fold-graph)'); await shown(q('.bp-switcher-input'), 'the switcher');
    await typeText('VW steps'); await settle(400); await key('Enter', 'Enter');
    await shown(`!${q('#bp-switcher-ov')}&&/VW steps task/.test(${q('.bp-top-name-txt')}.textContent)&&${q('.bp-steps-sec .pstep')}`, 'the task that was found'); await settle(800);
  });
  await at('the name in the top bar opens the switcher', async () => { await hit('.bp-top-name-txt'); await shown(q('.bp-switcher-input'), 'the switcher'); await shut(); });
  await at('dialog: New Task, with the when-picker and the place picker', async () => {
    await hit('#bp-newtodo'); await shown(q('.bp-modal-ov .bp-newtodo-set'), 'New Task');
    await hit('.bp-newtodo-set'); await shown(q('.bp-daypick-day'), 'the day picker'); await key('Escape', 'Escape'); await settle(200);
    await hit('.bp-np-where'); await shown(q('.bp-at-pick-row'), 'the place picker'); await key('Escape', 'Escape'); await settle(200);
    await shut();
  });
  await at('a site without the Claude usage meter (the default): no usage bars, no meter in the top bar', async () => {
    const there = await ev(`[].map.call(document.querySelectorAll('.bp-usage,.bp-usage-mini,#bp-usage-mini-slot>*'),function(n){return n.className}).join(' | ')`);
    if (there) throw new Error('in the page: ' + there);
  });
  await at('dialog: Usage (a site that switched the usage meter on)', async () => {
    const on = (await send('Page.addScriptToEvaluateOnNewDocument', { source: USAGE_ON })).identifier;
    try { await go('todo', T2, SHOWS.todo + '&&' + q('.bp-steps-sec .pstep') + '&&' + q('.bp-usage-mini')); await hit('.bp-usage-mini'); await shown(q('.bp-modal-ov'), 'the usage card'); await shut(); }
    finally { await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: on }); }
  });

  // ---- a task with steps, an event, a repeating event (view type todo)
  await at('task with steps: a step\'s notes, the session filter, the order menu', async () => {
    await hit('.pstep-title'); await settle(400);
    await clickText('.bp-steps-sec .psteps-link', 'only ⏰ session'); await settle(300); await clickText('.bp-steps-sec .psteps-link', 'only ⏰ session'); await settle(300);
    await ev(`[].filter.call(document.querySelectorAll('.bp-steps-sec .psteps-link'),function(b){return /order/.test(b.textContent)})[0].click()`); await shown(q('.ptmenu'), 'the order menu'); await shut();
  });
  await at('task: More ways to finish, the parent picker, Rename (bpPrompt)', async () => {
    await hit('.bp-finish-more'); await shown(q('.ptmenu .ptmenu-item'), 'the finish menu'); await shut();
    await hit('.bp-links-pbtn'); await shown(q('.bp-links-pick input') + '&&' + q('.bp-links-pick-menu'), 'the parent picker'); await shut();
    await hit('.bp-top-name-edit'); await shown(q('.bp-modal-ov .bp-ask-input'), 'the rename prompt'); await shut();
  });
  await at('dialog: the when-picker of a task (Schedule event)', async () => { await hit('.bp-when-btn', 'Schedule event'); await shown(q('.bp-cal-form'), 'the form'); await shut(); });
  await at('view todo (an event): its when-picker', async () => { await go('todo', TE, SHOWS.todo + '&&' + q('.bp-todo-when')); await hit('.bp-todo-when'); await shown(q('.bp-cal-form'), 'the form'); await shut(); });
  await at('view todo (a repeating event): its when-picker, then the calendar of this task', async () => {
    await go('todo', TR, SHOWS.todo + '&&' + q('.bp-todo-when')); await hit('.bp-todo-when'); await shown(q('.bp-cal-form'), 'the form'); await shut();
    await hit('.term-key.bp-fold-cal'); await shown(q('#bp-right .bp-cal-find'), 'the calendar of the task'); await settle(800);
  });

  // ---- the calendar (view type calendar): both layouts, the filter, its dialogs
  await at('view calendar', async () => { await go('calendar', 0, SHOWS.calendar); });
  const calMode = (m) => `[].some.call(document.querySelectorAll('#bp-right .bp-navbtn.on'),function(b){return b.textContent===${JSON.stringify(m)}})`;
  await at('calendar: Month and List, the filter, the keys, the search', async () => {
    await hit('.bp-navbtn', 'List'); await shown(calMode('List') + '&&' + q('.bp-cal-dayh'), 'the list'); await settle(300);
    await hit('.bp-navbtn', 'Month'); await shown(calMode('Month') + '&&' + q('.bp-cal-num'), 'the month');
    await hit('.bp-cal-filt'); await shown(q('.bp-cal-pop'), 'the filter'); await shut();
    for (const k of ['j', 'k', 't']) { await key(k, 'Key' + k.toUpperCase(), k); await settle(250); }
    await setVal('.bp-cal-find', 'weekly', 'input'); await settle(400); await setVal('.bp-cal-find', '', 'input'); await settle(300);
  });
  await at('calendar: Add task (bpPrompt), New event (the form), a job', async () => {
    await hit('.bp-dayline-act', 'Add task'); await shown(q('.bp-modal-ov .bp-ask-input'), 'the prompt'); await shut();
    await hit('.bp-cal-plus'); await shown(q('.bp-modal-ov .bp-cal-title'), 'the event form'); await shut();
    if (await click('.bp-cal-jobsum')) { await settle(300); if (await click('.bp-cal-jname')) { await shown(q('.bp-modal-ov'), 'the job'); await shut(); } }
  });

  // ---- All tasks (view type tasks): the lists of finished and archived tasks, a row's menu
  await at('view tasks', async () => { await go('tasks', 0, SHOWS.tasks); });
  await at('All tasks: a row\'s menu, a folded row', async () => { await hit('.bp-at-more'); await shown(q('.bp-pa-menu,.ptmenu'), 'the row menu'); await shut(); await hit('.bp-at-car'); await settle(400); });
  await at('All tasks: the Finished and the Archived list, With files, the search', async () => {
    const rows = (t) => `[].some.call(document.querySelectorAll('#bp-at .bp-at-row'),function(r){return /${t}/.test(r.textContent)})`;
    await hit('.bp-at-chip', 'Finished'); await shown(rows('VW finished'), 'the finished task');
    await hit('.bp-at-chip', 'Archived'); await shown(rows('VW archived'), 'the archived task');
    await hit('.bp-at-chip', 'With files'); await settle(400);
    await setVal('.bp-at-find', 'VW', 'input'); await settle(500); await setVal('.bp-at-find', '', 'input'); await settle(300);
  });

  // ---- the graph, the sessions (view types graph, sessions, minds), then the same from the left panel
  await at('view graph: its nodes, the search, fit, the switches', async () => {
    await go('graph', 0, SHOWS.graph); await shown(`document.querySelectorAll('#bp-right svg circle').length>1`, 'the nodes', 10000);
    await setVal('.bp-graph-find', 'VW', 'input'); await settle(300); await hit('.bp-graph-fit'); await settle(300);
    await ev(`[].forEach.call(document.querySelectorAll('.bp-graph-tog'),function(b){b.click()})`); await settle(400);
  });
  await at('view sessions', async () => { await go('sessions', 0, SHOWS.sessions); });
  await at('view minds', async () => { await go('minds', 0, SHOWS.minds); });
  await at('the left panel: Tree and Recent, All, the graph, the calendar, every session, Settings and back', async () => {
    await hit('.bp-tsw-btn', 'Tree'); await settle(400); await hit('.bp-tsw-btn', 'Recent'); await settle(300);
    await hit('.bp-tall'); await shown(SHOWS.tasks, 'All tasks');
    await hit('.bp-fold-graph'); await shown(SHOWS.graph, 'the graph');
    await hit('.bp-fold-cal'); await shown(SHOWS.calendar, 'the calendar');
    await clickText('.bp-fold-act', 'all ▸'); await shown(SHOWS.sessions, 'the sessions'); await settle(800);
    await hit('.bp-top .who'); await shown(SHOWS.settings, 'Settings');
    await hit('.bp-stg-back'); await shown(SHOWS.sessions, 'back from Settings'); await settle(800);
  });

  // ---- Settings (view type settings): every category, the member's own, then the two an admin has, then the one a site with Connect has.
  // A project archive is served by the phase itself (the throwaway server has no workspace to keep one in).
  const cats = async () => ev(`[].map.call(document.querySelectorAll('.bp-stg-cat'),function(b){return b.getAttribute('data-cat')})`);
  const openCat = async (c) => { await hit(`.bp-stg-cat[data-cat=${c}]`); await shown(`(function(){var s=document.querySelector('.bp-stg-sec[data-cat=${c}]');return s&&!s.hidden&&s.children.length>2})()`, 'the section ' + c); await settle(500); };
  const reply = (p, body) => send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(body)).toString('base64') });
  fetchHook = (p) => reply(p, { ok: true, archives: [{ name: 'vw-old-20261220-101500.tar.gz', project: 'vw-old', mtime: Math.floor(Date.now() / 1000) - 86400, size: 2097152, state: 'ready' }], notices: [], changed: false });
  await send('Fetch.enable', { patterns: [{ urlPattern: '*/bp/v1/projects/archives*', requestStage: 'Request' }] });
  const wsScript = (await send('Page.addScriptToEvaluateOnNewDocument', { source: HAS_WORKSPACE })).identifier; // the list is not asked for on an account without a workspace
  try {
    let mine = [];
    await at('view settings: the categories of a member', async () => { await go('settings', 0, SHOWS.settings); mine = await cats(); if (['general', 'account', 'connections', 'data', 'keyboard', 'help'].some((c) => !mine.includes(c))) throw new Error('categories: ' + mine.join(' ')); });
    for (const c of mine) await at('settings: ' + c, () => openCat(c));
    await at('settings: the search', async () => { await setVal('.bp-stg-find', 'theme', 'input'); await settle(400); await setVal('.bp-stg-find', '', 'input'); await settle(300); });
    await at('settings: Account, two-step set-up and Delete account (bpAsk with a box)', async () => {
      await hit('.bp-stg-cat[data-cat=account]'); await shown(q('.bp-2fa-row button'), 'the two-step row');
      await hit('.bp-2fa-row button'); await shown(q('.bp-2fa-modal'), 'the two-step card'); await clickText('.bp-2fa-modal button', 'Cancel'); await settle(300); await shut();
      await hit('.bp-stg-danger', 'Delete account'); await shown(q('.bp-modal-ov .bp-ask-input'), 'the question with its box'); await shut();
    });
    await at('settings: Your data, the archive list, Delete (bpConfirm), the import choices', async () => {
      await hit('.bp-stg-cat[data-cat=data]'); await shown(q('#bp-proj-archives .bp-pa-row'), 'the archive row', 8000);
      await clickText('#bp-proj-archives button', 'Delete'); await shown(q('.bp-modal-ov .bp-ask-ok'), 'the confirm'); await shut();
      await hit('.bp-cx-more'); await shown(q('.bp-pa-menu'), 'the import choices');
      await ev(`document.body.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))`); await shown(`!${q('.bp-pa-menu')}&&${q('.bp-stg-cat')}`, 'the menu closed by a press elsewhere'); // not Esc: here it also leaves Settings (reported)
    });
    await at('settings: Keyboard, a key being changed', async () => { await hit('.bp-stg-cat[data-cat=keyboard]'); await shown(q('#bp-sc-switcher'), 'the keys'); await hit('#bp-sc-switcher'); await shown(q('#bp-sc-switcher.on'), 'the key waits'); await key('Escape', 'Escape'); await shown(`!${q('#bp-sc-switcher.on')}&&${q('.bp-stg-cat')}`, 'the key as it was, Settings still open'); });
  } finally { await send('Fetch.disable'); fetchHook = null; await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: wsScript }); }
  seedSql(`INSERT OR IGNORE INTO user_permissions (uid, perm, granted_at, granted_by) VALUES (:uid, 'admin', 0, NULL)`);
  try {
    await at('settings: the categories of an admin', async () => { await go('settings', 0, SHOWS.settings); const l = await cats(); if (!l.includes('members') || !l.includes('site')) throw new Error('categories: ' + l.join(' ')); });
    for (const c of ['members', 'site']) await at('settings: ' + c, () => openCat(c));
  } finally { seedSql(`DELETE FROM user_permissions WHERE uid = :uid AND perm = 'admin'`); }

  // ---- projects (view types project, manage-projects): the project's own view, its settings, manage projects; Connect a computer / a model
  // (the page is told the site offers them and the phase answers their requests itself: the throwaway server runs with MAM_CONNECT off)
  const connectScript = (await send('Page.addScriptToEvaluateOnNewDocument', { source: `(function(){var v;Object.defineProperty(window,'BP_BOOT',{configurable:true,get:function(){return v},set:function(x){if(x)x.connect=true;v=x}})})()` })).identifier;
  fetchHook = (p) => {
    const path = p.request.url.replace(/^.*\/bp\/v1\//, '').split('?')[0];
    return reply(p, path === 'connect/machines' ? { ok: true, machines: [] } : path === 'connect/models' ? { ok: true, models: [] } : path === 'connect/code' ? { ok: true, code: 'VWCODE', url: BASE + '/c/VWCODE.sh', line: 'curl -fsSL ' + BASE + '/c/VWCODE.sh | sh', expires: Math.floor(Date.now() / 1000) + 600 } : { ok: true });
  };
  await send('Fetch.enable', { patterns: [{ urlPattern: '*/bp/v1/connect/*', requestStage: 'Request' }] });
  try {
    await at('view project: its day menu, its files', async () => {
      await go('project', -TP, SHOWS.project);
      await hit('.bp-day-more'); await shown(q('.ptmenu .ptmenu-item'), 'the day menu'); await shut();
      await hit('.td-sess-files'); await settle(500); await shut();
    });
    await at('project settings', async () => { await hit('.bp-top-name-gear'); await shown(q('.bp-modal-ov .bp-ps-name') + '&&' + q('.bp-modal-ov .bp-pc-add'), 'project settings'); await settle(600); });
    await at('dialog: Connect a computer', async () => {
      await hit('.bp-pc-add', 'Connect a computer'); await shown(`[].some.call(document.querySelectorAll('.bp-modal-title'),function(t){return t.textContent==='Connect a computer'})`, 'the card'); await settle(500);
      await clickText('.bp-modal-ov .bp-ask-btn', 'Cancel'); await shown(`document.querySelectorAll('.bp-modal-ov').length===1`, 'the card closed');
    });
    await at('project settings: Add a second seat (bpAsk)', async () => {
      await ev(`(function(){var b=${q('.bp-seat-btn')};b.disabled=false;b.click()})()`); await shown(`document.querySelectorAll('.bp-modal-ov').length===2`, 'the question');
      await clickText('.bp-modal-ov .bp-ask-btn', 'Cancel'); await shown(`document.querySelectorAll('.bp-modal-ov').length===1`, 'the question closed'); await shut();
    });
    await at('settings: claude (a site with Connect), dialog: Connect a model', async () => {
      await go('settings', 0, SHOWS.settings); await openCat('claude');
      await hit('.bp-pc-add', 'Connect a model'); await shown(q('.bp-modal-ov .bp-mdl-body'), 'the card'); await settle(400); await shut();
    });
  } finally { await send('Fetch.disable'); fetchHook = null; await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: connectScript }); }
  await at('view manage-projects: the project\'s settings, Remove (bpConfirm), + project', async () => {
    await go('manage-projects', 0, SHOWS['manage-projects']);
    const mineJS = `[].filter.call(document.querySelectorAll('.pm-node.pm-project'),function(n){return /VW Project/.test(n.textContent)})[0]`;
    await shown(mineJS, 'the project in the list');
    await ev(`${mineJS}.querySelector('.pm-act').click()`); await shown(q('.bp-modal-ov .bp-ps-name'), 'project settings'); await settle(500); await shut();
    if (await ev(`(function(){var b=${mineJS}.querySelector('.pm-act.danger');if(!b)return false;b.click();return true})()`)) { await shown(q('.bp-modal-ov .bp-ask-ok'), 'the confirm'); await shut(); }
    await clickText('.bp-ask-btn', '+ project'); await shown(q('.bp-modal-ov'), 'the new project card'); await settle(400); await shut();
  });

  // ---- a phone: the narrow layout of the main views
  await at('a phone: journal, a task, the calendar, Settings, the panel', async () => {
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    try {
      for (const [type, id, sel] of [['journal', 0, SHOWS.journal], ['todo', T2, SHOWS.todo], ['calendar', 0, q('#bp-right .bp-cal-find')], ['settings', 0, q('.bp-stg.narrow')]]) await go(type, id, sel);
      await hit('.bp-stg-cat[data-cat=general]'); await settle(300); await hit('#bp-menu'); await settle(400);
    } finally { await send('Emulation.clearDeviceMetricsOverride'); }
  });

  // ---- every view type the dispatcher knows was opened above as this tab's pinned view
  await at('every view type of renderRight (app/nav.js) was opened', async () => {
    let src = ''; for (const f of ['journal-app/dashboard/app/nav.js', 'journal-app/dashboard/app.js']) { try { src = readFileSync(f, 'utf8'); break; } catch (e) { /* before the cut: one file */ } }
    const body = src.slice(src.indexOf('function renderRight('));
    const types = [...new Set([...body.slice(0, body.indexOf('\n}')).matchAll(/state\.view\.type === '([a-z-]+)'/g)].map((m) => m[1]))];
    const miss = types.filter((t) => !went.has(t));
    if (types.length < 8 || miss.length) throw new Error('view types without a step: ' + JSON.stringify(miss) + ' of ' + JSON.stringify(types));
  });
  took(); // whatever came after the last step belongs to none
  if (DEBUG) console.log('   views, the slowest steps: ' + slow.sort((a, b) => b[0] - a[0]).slice(0, 12).map((x) => x[0] + ' ms ' + x[1]).join(' | '));
  console.log('   views: ' + lines.length + ' steps in ' + Math.round((Date.now() - t0) / 1000) + ' s' + (known ? ', ' + known + ' with a known finding' : ''));
};
try {
  await connect();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { const [r, j] = pend.get(d.id); pend.delete(d.id); d.error ? j(new Error(JSON.stringify(d.error))) : r(d.result); return; }
    if (d.method === 'Network.requestWillBeSent') { netLog.push(d.params.request.method + ' ' + d.params.request.url); if (/\/app\/m\//.test(d.params.request.url)) modReq.set(d.params.requestId, d.params.request.url); if (d.params.type !== 'EventSource' && d.params.type !== 'WebSocket') inflight.set(d.params.requestId, Date.now()); return; }
    if (d.method === 'Network.responseReceived') { const r = d.params.response; if (modReq.has(d.params.requestId) && (r.status >= 400 || (r.status === 200 && !(/\.css$/.test(modReq.get(d.params.requestId)) ? /css/ : /javascript/).test(r.mimeType || '')))) errors.push('[' + phase + '] module: ' + r.status + ' ' + (r.mimeType || '') + ' for ' + modReq.get(d.params.requestId)); return; } // a module that is missing is answered with the page (a redirect), not with a 404
    if (d.method === 'Network.loadingFinished' || d.method === 'Network.loadingFailed') { if (d.method === 'Network.loadingFailed' && modReq.has(d.params.requestId) && !d.params.canceled) errors.push('[' + phase + '] module: ' + d.params.errorText + ' ' + modReq.get(d.params.requestId)); modReq.delete(d.params.requestId); inflight.delete(d.params.requestId); return; }
    if (d.method === 'Page.frameStartedLoading' || d.method === 'Page.frameStoppedLoading') { if (!mainFrame || d.params.frameId === mainFrame) pageLoading = d.method === 'Page.frameStartedLoading'; return; }
    if (d.method === 'Fetch.requestPaused') { if (fetchHook) fetchHook(d.params); else send('Fetch.continueRequest', { requestId: d.params.requestId }); return; }
    if (d.method === 'Runtime.exceptionThrown') errors.push('[' + phase + '] exception: ' + ((d.params.exceptionDetails.exception && d.params.exceptionDetails.exception.description) || d.params.exceptionDetails.text));
    else if (d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') errors.push('[' + phase + '] console.error: ' + d.params.args.map((a) => a.value || a.description).join(' ').slice(0, 300));
    else if (d.method === 'Log.entryAdded' && d.params.entry.level === 'error') !/\/github\/repos|\/projects\/archives/.test(d.params.entry.url || '') && !(phase === 'n' && /status of 422/.test(d.params.entry.text) && /\/schedule\/\d+$/.test(d.params.entry.url || '')) && !(phase === 't' && /status of 422/.test(d.params.entry.text) && /\/account\/2fa\/replace$/.test(d.params.entry.url || '')) && errors.push('[' + phase + '] log: ' + d.params.entry.text + ' ' + (d.params.entry.url || '')); };
  for (const m of ['Runtime.enable', 'Page.enable', 'Network.enable', 'Log.enable']) await send(m);
  await send('Network.setCookie', { name: 'mam_sess', value: SID, domain: 'localhost', path: '/', httpOnly: true });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: QJS }); // settle() asks this on every page the run opens
  mainFrame = (await send('Page.navigate', { url: BASE + '/app/' })).frameId;
  phase = 'a';
  const booted = await waitFor(`window.BP_BOOT && ${q('#bp-right')}`, 'app boot', 15000); await settle(1500);
  if (stopA >= 0) { // phase a's own check and picture: once per run, in the group that runs the first chain
    check('a: app loaded logged in', await ev(`!!window.BP_BOOT && !!window.BP_BOOT.nonce && !/login/.test(location.pathname)`));
    await shot('01-loaded');
  } else if (!booted) throw new Error('the app did not boot');
  run: { // two chains, each from its first phase up to the last phase of it that was asked for: every phase builds on the ones before it
  partA: { // a b c ... r

  // ---- b
  if (!enter('b')) break partA;
  const t1 = await api('POST', 'todo', { title: 'E2E first todo', status: 'publish' });
  check('b: todo created', t1 && t1.id, t1);
  await openTodo(t1.id);
  let bs = await btnState();
  check('b: bar shows Add to today + Schedule event', bs['Add to today'] && bs['Add to today'].vis && bs['Schedule event'] && bs['Schedule event'].vis, bs);
  await shot('02-todo-bar');
  await clickText('.bp-when-btn', 'Add to today'); await settle(700);
  bs = await btnState();
  check('b: Add to today pressed', bs['Add to today'].on && bs['Add to today'].pressed === 'true', bs);
  check('b: head label today', (await txt('.bp-todo-when')) === label(new Date()), await txt('.bp-todo-when'));
  let c = await cal(TODAY, TODAY); let it = c.days && c.days[TODAY] && c.days[TODAY].items.filter((i) => i.id === t1.id)[0];
  check('b: server says task today', it && it.kind === 'task', c);
  await clickText('.bp-when-btn', 'Add to today'); await settle(700);
  bs = await btnState(); c = await cal(TODAY, TODAY);
  check('b: second press -> plain todo, label gone', !bs['Add to today'].on && !(await vis('.bp-todo-when')) && !(c.days && c.days[TODAY] && c.days[TODAY].items.length), { bs, c });

  // ---- c
  if (!enter('c')) break partA;
  const D3 = ymd(plus(3));
  await clickText('.bp-when-btn', 'Schedule event'); await waitFor(q('.bp-cal-form'), 'form');
  check('c: form opens', await vis('.bp-cal-form'));
  await shot('03-form-empty');
  await setVal('.bp-cal-form input[type=date]', D3);
  await setVal('.bp-cal-form .bp-cal-times input:nth-of-type(1)', '15:00');
  check('c: end auto-fills 16:00', (await ev(`${q('.bp-cal-form .bp-cal-times input:nth-of-type(2)')}.value`)) === '16:00');
  await shot('04-form-filled');
  await clickText('.bp-cal-form .bp-ask-btn', 'Save'); await settle(800);
  check('c: form closed after save', !(await vis('.bp-cal-form')));
  check('c: head label day + times', (await txt('.bp-todo-when')) === label(plus(3)) + ' 15:00 - 16:00', await txt('.bp-todo-when'));
  bs = await btnState();
  check('c: Add to today hidden, Schedule event hidden on an event', !bs['Add to today'].vis && !bs['Schedule event'].vis, bs);
  c = await cal(D3, D3); it = c.days && c.days[D3] && c.days[D3].items[0];
  check('c: server has event 15:00-16:00', it && it.kind === 'event' && it.start === '15:00' && it.end === '16:00', c);
  await settle(700);
  await pollTick(); // the Recent list learns of the change from its poll
  await waitFor(`[].slice.call(document.querySelectorAll('#bp-recents .bp-recent')).some(function(x){return /E2E first todo/.test(x.textContent)&&x.querySelector('.bp-ti[data-kind="event"]')})`, 'the recent event with the task icon', 6000);
  const rec = await ev(`(function(){var r=[].slice.call(document.querySelectorAll('#bp-recents .bp-recent')).filter(function(x){return /E2E first todo/.test(x.textContent)})[0];var i=r&&r.querySelector('.bp-ti');return r?[i?i.getAttribute('data-kind'):'',r.querySelector('.bp-recent-title').textContent]:null})()`);
  const mmdd = ymd(plus(3)).slice(5, 7) + '/' + ymd(plus(3)).slice(8, 10);
  check('c: the recent list (TASKS, Recent) shows the event with the calendar icon and MM/DD before its title', rec && rec[0] === 'event' && rec[1] === mmdd + ' E2E first todo', rec);
  await shot('05-todo-event');
  const under = await ev(`(function(){var w=document.querySelector('.bp-task-head .bp-todo-when'),c=document.querySelector('.bp-task-head .bp-state-chip');if(!w||!c)return null;return w.tagName==='BUTTON'&&!w.disabled&&Math.abs(w.getBoundingClientRect().top-c.getBoundingClientRect().top)<14&&w.getBoundingClientRect().left>c.getBoundingClientRect().right})()`);
  check('c: the schedule is a button in the top line, right of the state chip', under === true, under);
  await click('.bp-todo-when'); await settle(300);
  check('c: the schedule in the top line opens the event form', await vis('.bp-cal-form'));
  await shot('05b-todo-event-edit');
  await click('.bp-cal-form .bp-modal-x'); await settle(200);
  check('c: form closed again', !(await vis('.bp-cal-form')));
  await click('.bp-todo-when'); await waitFor(q('.bp-cal-form'), 'form2');
  const stored = await ev(`({d:${q('.bp-cal-form input[type=date]')}.value,s:${q('.bp-cal-form .bp-cal-times input:nth-of-type(1)')}.value,e:${q('.bp-cal-form .bp-cal-times input:nth-of-type(2)')}.value,rm:!![].slice.call(document.querySelectorAll('.bp-cal-form .bp-ask-btn')).filter(function(b){return b.textContent==='Remove'}).length})`);
  check('c: reopened form has stored values + Remove', stored.d === D3 && stored.s === '15:00' && stored.e === '16:00' && stored.rm, stored);
  const D5 = ymd(plus(5));
  await click('.bp-cal-allday input'); await settle(100);
  check('c: all-day shows Until, hides times', (await vis('.bp-cal-form .bp-cal-times')) === false);
  await ev(`(function(){var e=document.querySelectorAll('.bp-cal-form input[type=date]')[1];e.value=${JSON.stringify(D5)};e.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  await shot('06-form-allday');
  await clickText('.bp-cal-form .bp-ask-btn', 'Save'); await settle(800);
  const span = await txt('.bp-todo-when');
  check('c: all-day span label', span && span.indexOf(label(plus(3))) === 0 && span.indexOf(label(plus(5))) > 0, span);
  c = await cal(D3, D5); it = c.days && c.days[D3] && c.days[D3].items[0];
  check('c: server all-day event', it && it.kind === 'event' && !it.start && (c.days[D5] || it.end_date === D5), c);
  await click('.bp-todo-when'); await waitFor(q('.bp-cal-form'), 'form3');
  await clickText('.bp-cal-form .bp-ask-btn', 'Remove'); await settle(800);
  bs = await btnState(); c = await cal(D3, D5);
  check('c: Remove -> plain todo, both buttons back', bs['Add to today'].vis && bs['Schedule event'].vis && !bs['Schedule event'].on && !(await vis('.bp-todo-when')) && !Object.keys(c.days || {}).length, { bs, c });

  // ---- d
  if (!enter('d')) break partA;
  await clickText('.bp-when-btn', 'Schedule event'); await waitFor(q('.bp-cal-form'), 'form4');
  await setVal('.bp-cal-form .bp-cal-times input:nth-of-type(1)', '');
  let dialogs = 0; send('Page.enable'); 
  await clickText('.bp-cal-form .bp-ask-btn', 'Save'); await settle(400);
  check('d: error inside the form, form open', (await vis('.bp-cal-form .bp-cal-err')) && /start time/.test(await txt('.bp-cal-form .bp-cal-err')) && (await vis('.bp-cal-form')), await txt('.bp-cal-form .bp-cal-err'));
  await shot('07-form-error');
  await key('Escape', 'Escape'); await settle(300);
  check('d: Esc closes the form', !(await vis('.bp-cal-form')));

  // ---- e
  if (!enter('e')) break partA;
  await clickText('.bp-when-btn', 'Schedule event'); await waitFor(q('.bp-cal-form'), 'form5');
  await ev(`${q('.bp-cal-form .bp-cal-times input:nth-of-type(1)')}.focus()`);
  await typeText('xatb');
  await settle(400);
  const still = await vis('.bp-cal-form');
  const tdoc = await api('GET', 'todo/' + t1.id);
  check('e: typing x a t b in the form does not close/archive the todo', still && tdoc && tdoc.status !== 'bp_archived' , tdoc && tdoc.status);
  await key('Escape', 'Escape'); await settle(300);
  const foc = await ev(`document.activeElement ? document.activeElement.tagName + '#' + document.activeElement.id + '.' + document.activeElement.className : null`);
  check('e: after closing, focus is not trapped in a removed node', await ev(`document.activeElement===document.body || document.body.contains(document.activeElement)`), foc);
  check('e: todo view still open after hotkey typing', await vis('.bp-when-btn'));
  // bare key with focus on body must still reach the hotkeys? ('t' = toTop is harmless). Typing in notes is covered by the existing guard.
  await shot('08-after-form');
  // button inside the dialog: pressing a bare letter with the Save button focused must not run hotkeys
  await clickText('.bp-when-btn', 'Schedule event'); await waitFor(q('.bp-cal-form'), 'form6');
  await ev(`[].slice.call(document.querySelectorAll('.bp-cal-form .bp-ask-btn')).filter(function(b){return b.textContent==='Save'})[0].focus()`);
  await typeText('x'); await settle(400);
  const t1b = await api('GET', 'todo/' + t1.id);
  check('e: bare x on the focused Save button does not close the todo', t1b && t1b.status !== 'bp_archived' && (await vis('.bp-when-btn')), t1b && t1b.status);
  await key('Escape', 'Escape'); await settle(300);

  // ---- f
  if (!enter('f')) break partA;
  await api('POST', 'view', { type: 'journal', id: 0 });
  await send('Page.navigate', { url: BASE + '/app/' });
  await waitFor(`!!document.getElementById('bp-day-line')`, 'day line', 10000); await settle(800);
  // no Add task on the journal (the sidebar's New Task is the one way) and an empty day shows no line at all
  check('f: day line has no button and is hidden when empty', await ev(`!document.querySelector('#bp-day-line .bp-dayline-act') && document.getElementById('bp-day-line').hidden`));
  await shot('09-dayrow-empty');
  await api('POST', 'calendar/task', { date: TODAY, title: 'Task from day' });
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-dayline-cnt'), 'day line count', 10000); await settle(800);
  check('f: counts line "1 task"', (await txt('.bp-dayline-cnt')) === '1 task', await txt('.bp-dayline-cnt'));
  check('f: new todo in the left list', await ev(`document.body.innerText.indexOf('Task from day')>=0`));
  // the day's event is made through the API (the day line no longer starts events)
  const tde = await api('POST', 'todo', { title: 'Day event', status: 'publish' });
  await api('POST', 'todo/' + tde.id + '/event', { date: TODAY, start: '10:00', end: '11:00' });
  await api('POST', 'view', { type: 'journal', id: 0 });
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-day-line'), 'day line f2', 10000); await settle(1000);
  check('f: counts "1 task, 1 event"', (await txt('.bp-dayline-cnt')) === '1 task, 1 event', await txt('.bp-dayline-cnt'));
  await shot('11-dayrow-counts');
  await click('.bp-dayline-cnt'); await waitFor(q('.bp-cal-list .bp-cal-item'), 'list');
  const items = await ev(`[].slice.call(document.querySelectorAll('.bp-cal-list .bp-cal-item')).map(function(r){return r.textContent})`);
  check('f: list popup event first then task', items.length === 2 && /Day event/.test(items[0]) && /Task from day/.test(items[1]), items);
  await shot('12-list-popup');
  await ev(`document.querySelectorAll('.bp-cal-list .bp-cal-item')[1].click()`); await settle(1200);
  check('f: row opens the todo', await ev(`!!${q('.bp-when-btn')} && document.body.innerText.indexOf('Task from day')>=0`));
  const tdt = await txt('.bp-todo-when'); check('f: opened task head shows today', tdt === label(new Date()), tdt);

  // ---- g
  if (!enter('g')) break partA;
  const t3 = await api('POST', 'todo', { title: 'Late task', status: 'publish' });
  const Y = ymd(plus(-1));
  const r3 = await api('POST', 'todo/' + t3.id + '/task', { date: Y }); check('g: api task yesterday', r3 && r3.when && r3.when.date === Y, r3);
  await api('POST', 'view', { type: 'journal', id: 0 });
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-day-line'), 'day line g', 10000); await settle(1000);
  check('g: "1 unfinished earlier" shown', (await txt('.bp-dayline-unf')) === '1 unfinished earlier' && (await vis('.bp-dayline-unf')), await txt('.bp-dayline-unf'));
  await shot('13-dayrow-unfinished');
  await click('.bp-dayline-unf'); await waitFor(q('.bp-cal-list-pane .bp-cal-item'), 'unf list');
  check('g: the unfinished button opens the Calendar view in List layout, Not done on, to = yesterday', (await vis('.bp-cal-list-pane')) && !(await vis('.bp-cal')) && (await ev(`window.BP_BOOT && document.querySelector('.bp-cal-filt').textContent`)) === 'Filter (2)', await txt('.bp-cal-filt'));
  const ud = await ev(`[].slice.call(document.querySelectorAll('.bp-cal-list-pane .bp-cal-dayh')).map(function(d){return d.textContent})`);
  check('g: the view lists it under yesterday', ud.length === 1 && ud[0] === label(plus(-1)), ud);
  await shot('14-unfinished-list');
  await clickText('.bp-cal-mini', 'Add to today'); await settle(1200);
  check('g: Add to today in the list: row disappears', !(await vis('.bp-cal-list-pane .bp-cal-item')) && /Nothing matches/.test(await txt('.bp-cal-list-pane')), await txt('.bp-cal-list-pane'));
  await api('POST', 'view', { type: 'journal', id: 0 });
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-day-line'), 'day line g2', 10000); await settle(1000);
  check('g: unfinished chip gone, counts updated', !(await vis('.bp-dayline-unf')) && /2 tasks, 1 event/.test(await txt('.bp-dayline-cnt')), await txt('.bp-dayline-cnt'));

  // ---- h
  if (!enter('h')) break partA;
  const t4 = await api('POST', 'todo', { title: 'Weekly event', status: 'publish' });
  const r4 = await api('POST', 'todo/' + t4.id + '/event', { date: ymd(plus(1)), start: '09:00', end: '10:00', every: 'week' });
  check('h: api repeating event', r4 && r4.when && r4.when.every === 'week', r4);
  await openTodo(t4.id);
  const hw = await txt('.bp-todo-when');
  check('h: head shows rule words and next', /every week/.test(hw) && /next /.test(hw), hw);
  await shot('15-todo-repeat');
  await click('.bp-todo-when'); await waitFor(q('.bp-cal-form'), 'formh');
  check('h: form shows read-only rule line', (await vis('.bp-cal-rule')) && /every week/.test(await txt('.bp-cal-rule')), await txt('.bp-cal-rule'));
  await shot('16-form-repeat');
  await clickText('.bp-cal-form .bp-ask-btn', 'Remove'); await settle(500);
  check('h: Remove asks for confirmation', await ev(`!!document.querySelector('.bp-ask')&&/every day it repeats/.test(document.body.innerText)`));
  await shot('17-confirm');
  await key('Escape', 'Escape'); await settle(300);
  const still2 = await cal(ymd(plus(1)), ymd(plus(1)));
  check('h: Esc on the confirm keeps the event (form stays)', still2.days && still2.days[ymd(plus(1))] && (await vis('.bp-cal-form')), { open: await vis('.bp-cal-form') });
  await key('Escape', 'Escape'); await settle(300);

  // ---- i
  if (!enter('i')) break partA;
  seedChat(t1.id, 'What is this?'); seedChat(t4.id); // these two todos have a chat from here on: their bottom bar is the chat's bar (the narrow checks below)
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 760, deviceScaleFactor: 2, mobile: true });
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-when-btn') + '||' + q('.bp-ovf-btn') + '||' + q('#bp-todo-body'), 'narrow todo', 10000); await settle(1200);
  await clickText('button,div,span', 'AI'); await settle(600);
  await shot('18-narrow-todo');
  check('i: a todo that HAS a chat opens with the chat half (narrow: ToDo|AI tabs, chat box, no Chat button, model picker)', (await visf('.td-tab.ai')) && (await ev(`!document.querySelector('.td-split.no-chat') && !!document.querySelector('.chat-input textarea') && !document.querySelector('.td-chat-btn') && !!document.querySelector('.chat-model')`)));
  const geo = await ev(`(function(){var bar=document.querySelector('.bp-when-btn');var keys=bar&&bar.parentNode||null;if(!keys){keys=document.querySelector('.bp-keys')}var kids=keys?[].slice.call(keys.children).filter(function(k){return k.offsetParent&&!k.hidden&&k.getBoundingClientRect().width>0}):[];var tops=kids.map(function(k){return Math.round(k.getBoundingClientRect().top)});return {n:kids.length,tops:tops,w:keys?keys.scrollWidth:0,cw:keys?keys.clientWidth:0,cls:keys?keys.className:'',inBar:!!(bar&&bar.offsetParent)}})()`);
  console.log('   narrow bar', JSON.stringify(geo));
  check('i: bar does not wrap or scroll sideways', geo.n > 0 && new Set(geo.tops).size === 1 && geo.w <= geo.cw + 1, geo);
  await ev(`(function(){var k=document.querySelector('.bp-ovf-more,.bp-ovf-btn,.bp-ovf');return !!k})()`);
  const moreSel = await ev(`(function(){var all=[].slice.call(document.querySelectorAll('button')).filter(function(b){return b.offsetParent&&/⋯|…/.test(b.textContent)});var m=all.filter(function(b){var r=b.getBoundingClientRect();return r.top>400})[0];if(!m)return null;m.setAttribute('data-e2e-more','1');return m.className})()`);
  check('i: a ⋯ button exists in the bottom bar', !!moreSel, moreSel);
  if (moreSel) {
    await click('[data-e2e-more]'); await settle(500);
    await shot('19-narrow-more-open');
    const inMenu = await ev(`[].slice.call(document.querySelectorAll('.bp-when-btn')).filter(function(b){return b.offsetParent}).map(function(b){return b.textContent})`);
    console.log('   visible when-buttons after ⋯', JSON.stringify(inMenu));
    check('i: an event todo offers neither Schedule event nor Add to today in the ⋯ menu', inMenu.indexOf('Schedule event') < 0 && inMenu.indexOf('Add to today') < 0, inMenu);
    await click('.bp-todo-when'); await waitFor(q('.bp-cal-form'), 'narrow form');
    check('i: the header label opens the event form (narrow)', await vis('.bp-cal-form'));
    await settle(300); await shot('20-narrow-form');
    const fit = await ev(`(function(){var r=document.querySelector('.bp-cal-form').getBoundingClientRect();return {l:r.left,r:r.right,t:r.top,b:r.bottom,w:innerWidth,h:innerHeight}})()`);
    check('i: form fits the narrow screen', fit.l >= 0 && fit.r <= fit.w && fit.t >= 0 && fit.b <= fit.h, fit);
    await key('Escape', 'Escape'); await settle(300);
    // Add to today from the menu on a plain todo: use t1 (plain again)
    await api('POST', 'view', { type: 'todo', id: t1.id }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-ovf-menu') + '||' + q('[data-e2e-more]') + '||' + q('#bp-todo-body'), 'narrow t1', 10000); await settle(1200);
    await ev(`(function(){var m=[].slice.call(document.querySelectorAll('button')).filter(function(b){return b.offsetParent&&/⋯|…/.test(b.textContent)&&b.getBoundingClientRect().top>400})[0];if(m)m.click()})()`); await settle(400);
    const okc = await clickText('.bp-when-btn', 'Add to today'); await settle(900);
    const cc = await cal(TODAY, TODAY);
    check('i: Add to today works from the ⋯ menu', okc && cc.days && cc.days[TODAY] && cc.days[TODAY].items.some((i) => i.id === t1.id && i.kind === 'task'), { okc });
    await ev(`(function(){var m=[].slice.call(document.querySelectorAll('button')).filter(function(b){return b.offsetParent&&/⋯|…/.test(b.textContent)&&b.getBoundingClientRect().top>400})[0];if(m&&!document.querySelector('.bp-when-btn:not([hidden])'))m.click()})()`);
  }
  await api('POST', 'view', { type: 'journal', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-day-line'), 'narrow day', 10000); await settle(1200);
  await shot('21-narrow-dayrow');
  const dg = await ev(`(function(){var l=document.getElementById('bp-day-line');var kids=[].slice.call(l.children).filter(function(k){return k.offsetParent&&!k.hidden&&k.textContent});return {tops:kids.map(function(k){return Math.round(k.getBoundingClientRect().top)}),sw:l.scrollWidth,cw:l.clientWidth,txt:kids.map(function(k){return k.textContent})}})()`);
  check('i: day row does not wrap', new Set(dg.tops).size === 1 && dg.sw <= dg.cw + 1, dg);
  await ev(`(function(){var m=[].slice.call(document.querySelectorAll('#bp-day-line button')).filter(function(b){return b.offsetParent&&/⋯|…/.test(b.textContent)})[0];if(m)m.click()})()`);
  await settle(500); await shot('22-narrow-dayrow-more');
  await ev(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
  await send('Emulation.clearDeviceMetricsOverride');

  // ---- j
  if (!enter('j')) break partA;
  await api('POST', 'view', { type: 'todo', id: t1.id });
  const themes = await ev(`(function(){var t=window.BP_BOOT&&window.BP_BOOT.theme;return t||null})()`);
  await ev(`localStorage.setItem('bp_theme_mode','light');localStorage.setItem('bp_theme_light','paper')`);
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-when-btn'), 'light todo', 10000); await settle(1000);
  const th = await ev(`document.documentElement.getAttribute('data-bp-theme')`);
  console.log('   theme attr', th, 'was', themes);
  await shot('23-light-todo');
  await clickText('.bp-when-btn', 'Schedule event'); await waitFor(q('.bp-cal-form'), 'light form'); await settle(300); await shot('24-light-form');
  await key('Escape', 'Escape'); await settle(300);
  await api('POST', 'view', { type: 'journal', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-day-line'), 'light day', 10000); await settle(1000);
  await shot('25-light-dayrow');
  await click('.bp-dayline-cnt'); await waitFor(q('.bp-cal-list .bp-cal-item'), 'light list'); await shot('26-light-list');
  check('j: light theme applied (screenshots 23-26)', th === 'paper', th);

  // ================= phase 1b: the Calendar view =================
  if (!enter('k')) break partA;
  await ev(`localStorage.removeItem('bp_theme_mode');localStorage.removeItem('bp_theme_light');localStorage.removeItem('bp_cal_opts')`);
  const D1 = ymd(plus(1)), D2 = ymd(plus(2)), D3b = ymd(plus(3)), D4 = ymd(plus(4));
  const D6 = ymd(plus(6));
  const kA = await api('POST', 'calendar/task', { date: D6, title: 'Cal task A' });
  const kB = await api('POST', 'calendar/event', { date: D1, title: 'Dentist', start: '15:00', end: '16:00' });
  const kC = await api('POST', 'calendar/event', { date: D2, end_date: D4, title: 'Conference', start: '', end: '' });
  const kD = await api('POST', 'calendar/event', { date: D1, title: 'Standup', start: '09:00', end: '09:30', every: 'week' });
  check('k: fixtures created through the API', kA && kA.id && kB && kB.id && kC && kC.id && kD && kD.id, [kA, kB, kC, kD].map((x) => x && (x.id || x)));
  const doneT = await api('POST', 'calendar/task', { date: D6, title: 'Cal task done' }); await api('POST', 'todo/' + doneT.id + '/close', {});
  await api('POST', 'view', { type: 'journal', id: 0 });
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-fold-act.bp-fold-cal'), 'recent head cal button', 10000); await settle(800);
  check('k: RECENT head calendar button drawn', await vis('.bp-fold-act.bp-fold-cal'));
  const cnt0 = await ev(`document.querySelector('.bp-fold-act.bp-fold-cal').classList.contains('is-empty')`);
  check('k: RECENT head button not muted (counts has things)', cnt0 === false, cnt0);
  await click('.bp-fold-act.bp-fold-cal'); await waitFor(q('.bp-cal-cell'), 'calendar view', 8000); await settle(700);
  const lv = await ev(`window.BP_BOOT.last_view`);
  check('k: month grid drawn, 42 cells, today marked', (await ev(`document.querySelectorAll('.bp-cal-cell').length`)) === 42 && (await ev(`(document.querySelector('.bp-cal-cell.today')||{dataset:{}}).dataset.d`)) === TODAY);
  check('k: month label', (await txt('.bp-cal-month')) === new Date().toLocaleDateString('en-US', { month: 'long', year: 'numeric' }), await txt('.bp-cal-month'));
  // a cell only selects its day; the jobs of a day open from the row under the calendar
  const openJobs = async (d) => { await ev(`document.querySelector('.bp-cal-cell[data-d="${d}"]').click()`); await settle(400); await ev(`document.querySelector('.bp-cal-jobsum').click()`); };
  const lines = (d) => ev(`[].slice.call(document.querySelectorAll('.bp-cal-cell[data-d="${d}"] .bp-cal-ln')).map(function(x){return x.textContent})`);
  const l1 = await lines(D1);
  check('k: timed event line "15:00 Dentist" and repeating "09:00 Standup ↻" in tomorrow\'s cell', l1.indexOf('15:00 Dentist') >= 0 && l1.some((x) => /^09:00 Standup ↻$/.test(x)), l1);
  const l2 = await lines(D2), l3 = await lines(D3b), l4 = await lines(D4);
  check('k: 3-day all-day event drawn in each of its cells with the shared look', [l2, l3, l4].every((l) => l.indexOf('Conference') >= 0) && (await ev(`document.querySelectorAll('.bp-cal-ln.ev.ad').length`)) >= 3, [l2, l3, l4]);
  const lt = await lines(D6);
  check('k: today\'s tasks as lines, done one struck', lt.indexOf('☐ Cal task A') >= 0 && lt.indexOf('☑ Cal task done') >= 0 && (await ev(`!!document.querySelector('.bp-cal-ln.tk.done')`)), lt);
  check('k: written day carries the journal mark', await ev(`!document.querySelector('.bp-cal-cell.today .bp-cal-wr').hidden`));
  const lvl = await ev(`document.querySelector('.bp-cal-cell .bp-cal-lines').children.length>=0 && document.querySelectorAll('.bp-cal-sum,.bp-cal-dots').length`);
  check('k: wide pane draws lines (level 1: no counts, no dots)', lvl === 0, lvl);
  check('k: head row on one line', await ev(`(function(){var h=document.querySelector('.bp-cal-head');var t=[].slice.call(h.children).filter(function(k){return k.offsetParent&&k.getBoundingClientRect().width>0}).map(function(k){var r=k.getBoundingClientRect();return r.top+r.height/2});return Math.max.apply(null,t)-Math.min.apply(null,t)<4&&h.scrollWidth<=h.clientWidth+1})()`));
  await shot('30-cal-month');
  // click an item line -> the todo opens
  const selNow = () => ev(`document.querySelector('.bp-cal-cell.sel').dataset.d`);
  await ev(`[].slice.call(document.querySelectorAll('.bp-cal-ln')).filter(function(x){return x.textContent==='15:00 Dentist'})[0].click()`); await settle(500);
  check('k: a click on a line in a cell only selects that day (no todo, no modal, still the calendar)', (await selNow()) === D1 && (await vis('.bp-cal-cell')) && !(await vis('.bp-modal-ov')) && !(await ev(`!!document.getElementById('bp-todo-body')`)), await selNow());
  await ev(`[].slice.call(document.querySelectorAll('.bp-cal-item')).filter(function(x){return /Dentist/.test(x.textContent)})[0].click()`); await waitFor(q('.bp-when-btn'), 'todo from cal', 8000); await settle(500);
  check('k: item click opens its todo', (await ev(`window.BP_BOOT && document.body.innerText.indexOf('Dentist')>=0`)) && (await txt('.bp-todo-when')).indexOf('15:00') > 0, await txt('.bp-todo-when'));
  // keys do not fire in the todo view
  await ev(`document.activeElement && document.activeElement.blur && document.activeElement.blur()`);
  await typeText('jke/'); await settle(400);
  check('k: calendar keys do nothing in the todo view (no form, no calendar, still a todo)', !(await vis('.bp-cal-form')) && !(await vis('.bp-cal')) && (await ev(`!!document.getElementById('bp-todo-body')`)));
  await click('.bp-fold-act.bp-fold-cal'); await waitFor(q('.bp-cal-cell'), 'cal again', 8000); await settle(600);
  check('k: back in the calendar via the RECENT button, opens on today', (await ev(`document.querySelector('.bp-cal-cell.sel').dataset.d`)) === TODAY);
  // select a day, A adds a task, E opens the form
  await ev(`document.querySelector('.bp-cal-cell[data-d="${D3b}"]').click()`); await settle(200);
  check('k: click on a cell selects the day', (await ev(`document.querySelector('.bp-cal-cell.sel').dataset.d`)) === D3b);
  await ev(`document.activeElement && document.activeElement.blur && document.activeElement.blur()`);
  await typeText('a'); await waitFor(q('.bp-ask input'), 'A prompt'); await ev(`${q('.bp-ask input')}.focus()`); await typeText('Added by A'); await key('Enter', 'Enter'); await settle(1200);
  const cA = await cal(D3b, D3b);
  check('k: A adds a task on the selected day', cA.days[D3b] && cA.days[D3b].items.some((i) => i.title === 'Added by A' && i.kind === 'task'), cA);
  check('k: the new task shows in the cell', (await lines(D3b)).indexOf('☐ Added by A') >= 0, await lines(D3b));
  await ev(`document.activeElement && document.activeElement.blur && document.activeElement.blur()`);
  await typeText('e'); await waitFor(q('.bp-cal-form'), 'E form');
  check('k: E opens the form titled "New event" on the selected day', (await ev(`${q('.bp-cal-form input[type=date]')}.value`)) === D3b && (await txt('.bp-cal-form .bp-modal-title')) === 'New event', await txt('.bp-cal-form .bp-modal-title'));
  await key('Escape', 'Escape'); await settle(300);
  const headPlus = () => ev(`(function(){var h=document.querySelector('.bp-cal-head'),p=h.querySelector('.bp-cal-plus'),o=h.querySelector('.bp-ovf-btn'),m=document.querySelector('.bp-ovf-menu:not([hidden])');var pr=p&&p.getBoundingClientRect(),or=o&&o.offsetParent?o.getBoundingClientRect():null;return {texts:[].slice.call(h.querySelectorAll('button')).map(function(b){return b.textContent.trim()}),plus:!!(p&&p.offsetParent&&pr.width>0),txt:p&&p.textContent,aria:p&&p.getAttribute('aria-label'),inMenu:!!(p&&m&&m.contains(p)),leftOfOvf:or?pr.right<=or.left+0.5:null,ovf:!!or}})()`);
  const hb = await headPlus();
  check('k: head has no "New Event" / "Schedule event" button; a visible "+" (aria-label New event) is there', hb.texts.indexOf('New Event') < 0 && hb.texts.indexOf('Schedule event') < 0 && hb.plus && hb.txt === '+' && hb.aria === 'New event' && !hb.inMenu && hb.leftOfOvf !== false, hb);
  await shot('81-cal-plus-wide');
  await click('.bp-cal-head .bp-cal-plus'); await waitFor(q('.bp-cal-form'), 'plus form');
  check('k: the + button opens the form titled "New event"', (await txt('.bp-cal-form .bp-modal-title')) === 'New event', await txt('.bp-cal-form .bp-modal-title'));
  await key('Escape', 'Escape'); await settle(300);
  // a second click on a day's number only selects; a double click opens the journal day (below)
  const numD = ymd(plus(2));
  await ev(`document.querySelector('.bp-cal-cell[data-d="${numD}"] .bp-cal-num').click()`); await settle(250);
  await ev(`document.querySelector('.bp-cal-cell[data-d="${numD}"] .bp-cal-num').click()`); await settle(500);
  check('k: a second click on the number still only selects (calendar stays, no modal)', (await selNow()) === numD && (await vis('.bp-cal-cell')) && !(await vis('.bp-modal-ov')) && !(await vis('#bp-journal-body')), await selNow());
  // T J K arrows
  await typeText('t'); await settle(150); const sT = await ev(`document.querySelector('.bp-cal-cell.sel').dataset.d`);
  await typeText('j'); await settle(150); const sJ = await ev(`document.querySelector('.bp-cal-cell.sel').dataset.d`);
  await typeText('k'); await settle(150); const sK = await ev(`document.querySelector('.bp-cal-cell.sel').dataset.d`);
  await key('ArrowDown', 'ArrowDown'); await settle(150); const sD = await ev(`document.querySelector('.bp-cal-cell.sel').dataset.d`);
  await key('ArrowLeft', 'ArrowLeft'); await settle(150); const sL = await ev(`document.querySelector('.bp-cal-cell.sel').dataset.d`);
  check('k: T today, J next day, K previous, ↓ a week, ← a day', sT === TODAY && sJ === ymd(plus(1)) && sK === TODAY && sD === ymd(plus(7)) && sL === ymd(plus(6)), [sT, sJ, sK, sD, sL]);
  // moving off the month changes the month
  const lab0 = await txt('.bp-cal-month');
  for (let i = 0; i < 40; i++) await typeText('j');
  await settle(500);
  check('k: J past the month end moves the month', (await txt('.bp-cal-month')) !== lab0, [lab0, await txt('.bp-cal-month')]);
  await typeText('t'); await settle(600);
  check('k: T returns to today\'s month', (await txt('.bp-cal-month')) === lab0);
  // month arrows
  await click('.bp-cal-nav .bp-navbtn:nth-child(3)'); await settle(500); const labN = await txt('.bp-cal-month');
  await click('.bp-cal-nav .bp-navbtn:nth-child(1)'); await settle(500);
  check('k: › and ‹ move the month', labN !== lab0 && (await txt('.bp-cal-month')) === lab0, [labN, await txt('.bp-cal-month')]);
  // double click opens the journal day, which is not created
  const dblD = ymd(plus(1));
  await ev(`(function(){var c=document.querySelector('.bp-cal-cell[data-d="${dblD}"]');c.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))})()`);
  await waitFor(q('#bp-journal-body'), 'journal day', 8000); await settle(500);
  const jd = await api('GET', 'journal/day/' + dblD);
  check('k: double click opens the journal day without creating it', (await txt('.bp-head h2')) === dblD && jd && !jd.id, [await txt('.bp-head h2'), jd]);
  await click('.bp-fold-act.bp-fold-cal'); await waitFor(q('.bp-cal-cell'), 'cal 3', 8000); await settle(500);
  // list layout
  await clickText('.bp-cal-seg .bp-navbtn', 'List'); await waitFor(q('.bp-cal-list-pane .bp-cal-item'), 'list rows'); await settle(300);
  const hd = await ev(`[].slice.call(document.querySelectorAll('.bp-cal-list-pane .bp-cal-dayh')).map(function(x){return x.textContent})`);
  check('k: List layout groups by day, headings are day links, today first', hd.length >= 3 && hd[0].indexOf(label(new Date())) === 0, hd);
  check('k: list rows show the Dentist event and a struck done task', (await ev(`document.querySelector('.bp-cal-list-pane').innerText.indexOf('Dentist')>=0 && !!document.querySelector('.bp-cal-list-pane .bp-cal-item.done')`)));
  await shot('31-cal-list');
  check('k: layout saved per device', (await ev(`JSON.parse(localStorage.getItem('bp_cal_opts')).layout`)) === 'list');
  await clickText('.bp-cal-seg .bp-navbtn', 'Month'); await waitFor(q('.bp-cal-cell'), 'month again'); await settle(400);

  // ---- l: filters
  if (!enter('l')) break partA;
  await ev(`${q('.bp-cal-find')}.focus()`); await typeText('dent'); await settle(500);
  check('l: pattern keeps matching items only', (await lines(D1)).indexOf('15:00 Dentist') >= 0 && (await lines(D1)).every((x) => /Dentist/.test(x)) && (await lines(D2)).length === 0, [await lines(D1), await lines(D2)]);
  check('l: Filter button counts the pattern', (await txt('.bp-cal-filt')) === 'Filter (1)', await txt('.bp-cal-filt'));
  await ev(`${q('.bp-cal-find')}.select()`); await typeText('('); await settle(500);
  check('l: an invalid pattern marks the box and filters nothing', (await ev(`${q('.bp-cal-find')}.classList.contains('bad')`)) && (await lines(D2)).indexOf('Conference') >= 0, await lines(D2));
  await shot('32-cal-badregex');
  await setVal('.bp-cal-find', '', 'input'); await settle(500);
  check('l: emptied box clears it', !(await ev(`${q('.bp-cal-find')}.classList.contains('bad')`)) && (await txt('.bp-cal-filt')) === 'Filter' && (await lines(D2)).indexOf('Conference') >= 0);
  await ev(`${q('.bp-cal-find')}.blur()`);
  // Filter popup
  await click('.bp-cal-filt'); await waitFor(q('.bp-cal-pop'), 'filter popup');
  check('l: Filter opens ONE popup on <body>', (await ev(`document.querySelectorAll('.bp-cal-pop').length`)) === 1 && (await ev(`document.querySelector('.bp-cal-pop').parentNode===document.body`)));
  await shot('33-cal-filter-popup');
  const kinds = await ev(`[].slice.call(document.querySelectorAll('.bp-cal-pop .bp-cal-chk')).map(function(l){return l.textContent})`);
  check('l: popup lists the kinds incl. Scheduled jobs (tool on) and the project rows', ['Tasks', 'Events', 'Scheduled jobs', 'Journal days', 'No project'].every((k) => kinds.indexOf(k) >= 0), kinds);
  await ev(`[].slice.call(document.querySelectorAll('.bp-cal-pop .bp-cal-chk')).filter(function(l){return l.textContent==='Tasks'})[0].querySelector('input').click()`); await settle(300);
  check('l: Kinds - Tasks off: no task lines, events stay', (await lines(D6)).every((x) => !/^[☐☑]/.test(x)) && (await lines(D1)).length >= 2, await lines(D6));
  check('l: chip for the kinds + count 1', (await ev(`document.querySelectorAll('.bp-cal-chip').length`)) === 1 && (await txt('.bp-cal-filt')) === 'Filter (1)', await txt('.bp-cal-chips'));
  // survive a refresh: create a todo/event through the API, trigger the app's change poll
  await api('POST', 'calendar/event', { date: D1, title: 'Refresh probe', start: '11:00', end: '12:00' });
  await ev(`window.dispatchEvent(new Event('focus'))`); await waitFor(`[].slice.call(document.querySelectorAll('.bp-cal-ln')).some(function(x){return x.textContent==='11:00 Refresh probe'})`, 'refresh brought the new event', 8000);
  check('l: the poll refresh keeps the Filter popup open, month and selection', (await visf('.bp-cal-pop')) && (await txt('.bp-cal-month')) === lab0, await txt('.bp-cal-month'));
  await ev(`[].slice.call(document.querySelectorAll('.bp-cal-pop .bp-cal-chk')).filter(function(l){return l.textContent==='Tasks'})[0].querySelector('input').click()`); await settle(300);
  // not done
  await ev(`[].slice.call(document.querySelectorAll('.bp-cal-pop .bp-cal-chk')).filter(function(l){return /not done/.test(l.textContent)})[0].querySelector('input').click()`); await settle(300);
  const nd = await lines(D6);
  check('l: Not done leaves only undone tasks (no events, no done)', nd.indexOf('☐ Cal task A') >= 0 && nd.indexOf('☑ Cal task done') < 0 && (await lines(D1)).length === 0, [nd, await lines(D1)]);
  await shot('34-cal-notdone');
  await ev(`[].slice.call(document.querySelectorAll('.bp-cal-pop .bp-cal-chk')).filter(function(l){return /not done/.test(l.textContent)})[0].querySelector('input').click()`); await settle(300);
  // projects: a registry project + job fixtures (seed against the same DB)
  const { execFileSync } = await import('node:child_process');
  const seed = seedProject();
  check('l: seed (project, 2 jobs, a failed run) written to the temp DB', seed && seed.proj && seed.j1 && seed.j2, seed);
  const pT = await api('POST', 'calendar/task', { date: D1, title: 'Project task' });
  await api('POST', 'todo/' + pT.id, { content: '<p><a data-bp-proj="-' + seed.proj + '">Work App</a></p>' });
  const pc = await api('GET', 'calendar?from=' + D1 + '&to=' + D1 + '&project=work%2Fapp');
  check('l: server links the todo to the project', pc.days && pc.days[D1] && pc.days[D1].items.some((i) => i.id === pT.id && i.projects.indexOf('work/app') >= 0), pc);
  await key('Escape', 'Escape'); await settle(200);
  check('l: Esc closes the Filter popup', !(await visf('.bp-cal-pop')));
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-cal-cell'), 'reload restores the calendar view', 12000); await settle(1000);
  check('l: a reload restores the Calendar view (month layout, filters from this device)', (await vis('.bp-cal')) && (await txt('.bp-cal-month')) === lab0);
  check('l: with the job fixtures the schedule tool is on, a job icon in the cells', (await ev(`window.BP_BOOT.schedule`)) === true && (await ev(`document.querySelectorAll('.bp-cal-jobbtn:not([hidden])').length`)) > 0, await ev(`document.querySelectorAll('.bp-cal-jobbtn:not([hidden])').length`));
  await click('.bp-cal-filt'); await waitFor(q('.bp-cal-pop'), 'filter popup 2');
  check('l: popup lists the project by name', (await ev(`[].slice.call(document.querySelectorAll('.bp-cal-pop .bp-cal-chk')).some(function(l){return l.textContent==='Work App'})`)));
  await ev(`[].slice.call(document.querySelectorAll('.bp-cal-pop .bp-cal-chk')).filter(function(l){return l.textContent==='Work App'})[0].querySelector('input').click()`); await settle(400);
  const onlyL = await lines(D1);
  check('l: Projects "only checked": only the project\'s task (and its jobs) remain', onlyL.indexOf('☐ Project task') >= 0 && onlyL.every((x) => /Project task|⏱/.test(x)) && (await lines(D2)).every((x) => /⏱/.test(x)), [onlyL, await lines(D2)]);
  await shot('35-cal-project-only');
  await clickText('.bp-cal-pop .bp-cal-mode .bp-navbtn', 'Hide checked'); await settle(400);
  const hideL = await lines(D1);
  check('l: Projects "hide checked": the project\'s task and jobs go, the rest stays', hideL.indexOf('☐ Project task') < 0 && hideL.indexOf('15:00 Dentist') >= 0 && !hideL.some((x) => /⏱/.test(x)), hideL);
  await clickText('.bp-cal-pop .bp-cal-mode .bp-navbtn', 'Show only checked'); await settle(200);
  // todo picker
  await ev(`[].slice.call(document.querySelectorAll('.bp-cal-pop .bp-cal-chk')).filter(function(l){return l.textContent==='Work App'})[0].querySelector('input').click()`); await settle(300);
  await ev(`${q('.bp-cal-pop input[placeholder="Find a task…"]')}.focus()`); await typeText('Dent'); await waitFor(q('.bp-cal-resrow'), 'picker rows');
  await ev(`document.querySelector('.bp-cal-resrow').click()`); await settle(400);
  check('l: Todos picker chip, only: the todo itself', (await ev(`document.querySelectorAll('.bp-cal-pop .bp-cal-tchips .bp-cal-chip').length`)) === 1 && (await lines(D1)).some((x) => /Dentist/.test(x)) && (await lines(D1)).length === 1, await lines(D1));
  await shot('36-cal-todo-filter');
  // Clear
  await clickText('.bp-cal-pop .bp-navbtn', 'Clear'); await settle(500);
  check('l: Clear removes every filter', (await txt('.bp-cal-filt')) === 'Filter' && (await lines(D1)).length >= 3 && !(await ev(`document.querySelectorAll('.bp-cal-chip').length`)), [await txt('.bp-cal-filt'), await lines(D1)]);
  // Date -> List
  const dfrom = ymd(plus(1)), dto = ymd(plus(2));
  await setVal('.bp-cal-pop input[type=date]:nth-of-type(1)', dfrom); await ev(`document.querySelectorAll('.bp-cal-pop input[type=date]')[1].value=${JSON.stringify(dto)};document.querySelectorAll('.bp-cal-pop input[type=date]')[1].dispatchEvent(new Event('change',{bubbles:true}))`); await settle(900);
  const dh = await ev(`[].slice.call(document.querySelectorAll('.bp-cal-list-pane .bp-cal-dayh')).map(function(x){return x.textContent})`);
  check('l: a Date range switches to the List layout showing exactly that range', (await vis('.bp-cal-list-pane')) && dh.length === 2 && dh[0] === label(plus(1)) && dh[1] === label(plus(2)), dh);
  await shot('37-cal-daterange');
  await clickText('.bp-cal-pop .bp-navbtn', 'Clear'); await settle(500); await key('Escape', 'Escape'); await settle(200);
  await clickText('.bp-cal-seg .bp-navbtn', 'Month'); await waitFor(q('.bp-cal-cell'), 'month 3'); await settle(400);

  // ---- m: scoped open from a todo's calendar button
  if (!enter('m')) break partA;
  await ev(`localStorage.setItem('bp_cal_opts', JSON.stringify({layout:'month',find:'',from:'',to:'',projects:['work/app'],projMode:'only',todos:[],todoMode:'only',kinds:{task:true,event:true,job:true,day:true},notDone:false}))`);
  await openTodo(kB.id); 
  const todoCal = await ev(`(function(){var b=document.querySelector('.term-key.bp-fold-cal');return b?{muted:b.classList.contains('is-empty'),vis:!!b.offsetParent}:null})()`);
  check('m: the todo bar calendar button is drawn and not muted', todoCal && todoCal.vis && !todoCal.muted, todoCal);
  await click('.term-key.bp-fold-cal'); await waitFor(q('.bp-cal-cell'), 'scoped cal', 8000); await settle(800);
  const chipsT = await ev(`[].slice.call(document.querySelectorAll('.bp-cal-chip')).map(function(c){return c.textContent})`);
  check('m: scoped to a todo: ONE chip, instead of the saved project filter; opens on the todo\'s month', chipsT.length === 1 && /Dentist/.test(chipsT[0]) && (await lines(D1)).length === 1 && (await lines(D1))[0] === '15:00 Dentist', [chipsT, await lines(D1)]);
  await shot('38-cal-scoped');
  await click('.bp-cal-chip-x'); await settle(700);
  const afterChip = await lines(D1);
  check('m: removing the chip returns to the saved filters (project only)', !(await ev(`document.querySelectorAll('.bp-cal-chip').length`) === 0) && afterChip.indexOf('☐ Project task') >= 0 && afterChip.indexOf('15:00 Dentist') < 0, [await txt('.bp-cal-chips'), afterChip]);
  check('m: saved filters were not overwritten by the scoped open', (await ev(`JSON.parse(localStorage.getItem('bp_cal_opts')).projects.join()`)) === 'work/app');
  await ev(`localStorage.removeItem('bp_cal_opts')`);

  // ---- n: jobs
  if (!enter('n')) break partA;
  await api('POST', 'view', { type: 'calendar', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-cal-cell'), 'cal jobs', 12000); await settle(1000);
  // the seeded "report" job runs on weekdays only: the day under test is the next WEEKDAY (on a Friday "tomorrow" has two jobs, not three)
  let dj = 1; while ([0, 6].includes(plus(dj).getDay())) dj++;
  const DJ = ymd(plus(dj)), DY = ymd(plus(-1));
  const jin = await ev(`(function(){var out={icons:0,perCell:true,lnJob:0,noneOk:true,sizes:{},overlap:0,eq:true};var hs=[];[].forEach.call(document.querySelectorAll('.bp-cal-cell'),function(c){var b=c.querySelectorAll('.bp-cal-jobbtn:not([hidden])');out.icons+=b.length;if(b.length>1)out.perCell=false;var r=c.getBoundingClientRect();hs.push(Math.round(r.height));var lns=[].slice.call(c.querySelectorAll('.bp-cal-ln'));lns.forEach(function(l){if(/⏱/.test(l.textContent))out.lnJob++});if(b[0]){var br=b[0].getBoundingClientRect();lns.forEach(function(l){var lr=l.getBoundingClientRect();if(lr.bottom>br.top+0.5&&lr.top<br.bottom&&lr.right>br.left&&lr.left<br.right)out.overlap++});if(br.right>r.right+0.5||br.bottom>r.bottom+0.5)out.overlap++}});out.eq=Math.max.apply(null,hs)-Math.min.apply(null,hs)<=1;out.cells=hs.length;return out})()`);
  check('n: jobs: one icon per day with jobs, no job line in any cell, icon inside its cell and clear of the lines, equal cell heights', jin.icons > 0 && jin.perCell && jin.lnJob === 0 && jin.overlap === 0 && jin.eq, jin);
  const jm0 = await ev(`(function(){var m=document.querySelector('.bp-cal-cell[data-d="${DJ}"] .bp-cal-jobbtn');m.parentNode.click();return {tag:m.tagName,pe:getComputedStyle(m).pointerEvents}})()`); await settle(500);
  check('n: the jobs mark is a span, not a button, and clicking its cell opens no modal but selects the day', jm0.tag === 'SPAN' && jm0.pe === 'none' && !(await vis('.bp-cal-list')) && !(await vis('.bp-modal-ov')) && (await selNow()) === DJ, jm0);
  const icoTitle = await ev(`document.querySelector('.bp-cal-cell[data-d="${DJ}"] .bp-cal-jobbtn').title`);
  check('n: the icon\'s title says how many jobs ("3 scheduled jobs")', /^3 scheduled jobs$/.test(icoTitle), icoTitle);
  const nojob = await ev(`(function(){var c=[].slice.call(document.querySelectorAll('.bp-cal-cell')).filter(function(c){return c.dataset.d<'${ymd(plus(-3))}'+'x'&&c.dataset.d<='${ymd(plus(-3))}'});return c.map(function(x){return x.querySelector('.bp-cal-jobbtn').hidden})})()`);
  check('n: a day without jobs (3 days back and earlier) shows no icon', nojob.every((h) => h === true), nojob);
  const dayLns = await ev(`[].slice.call(document.querySelectorAll('.bp-cal-cell[data-d="${DJ}"] .bp-cal-ln')).map(function(x){return x.textContent})`);
  check('n: and the day cell has no "07:00 report" / "report ×24" lines', dayLns.every((x) => !/report|tick|frequent|⏱/.test(x)), dayLns);
  await shot('38a-cal-jobs-icon-wide');
  const bad1 = await ev(`(function(){var bad=document.createElement('i');bad.style.color='var(--bad)';document.body.appendChild(bad);var b=getComputedStyle(bad).color;bad.remove();var y=document.querySelector('.bp-cal-cell[data-d="${DY}"] .bp-cal-jobbtn'),o=document.querySelector('.bp-cal-cell[data-d="${DJ}"] .bp-cal-jobbtn');return {bad:b,y:y&&getComputedStyle(y).color,o:getComputedStyle(o).color,yHidden:y&&y.hidden}})()`);
  check('n: the failed-run day\'s icon is in the bad colour, other days\' icons are not', !bad1.yHidden && bad1.y === bad1.bad && bad1.o !== bad1.bad, bad1);
  // the icon click: modal with every job of the day, the selected day unchanged
  const sel0 = DJ;
  await openJobs(DJ); await waitFor(q('.bp-cal-list .bp-cal-jobline'), 'day jobs modal');
  const jm = await ev(`({title:document.querySelector('.bp-cal-list .bp-modal-title').textContent,rows:[].slice.call(document.querySelectorAll('.bp-cal-list .bp-cal-jobline')).map(function(r){return r.textContent}),sel:document.querySelector('.bp-cal-cell.sel').dataset.d,fixed:getComputedStyle(document.querySelector('.bp-modal-ov')).position,journal:!!document.querySelector('#bp-day-line')})`);
  check('n: the icon opens a modal titled with the day, a row per job (time, name, ×N)', / · scheduled jobs$/.test(jm.title) && jm.rows.length === 3 && jm.rows.some((x) => /07:00report/.test(x)) && jm.rows.some((x) => /tick ×\d+\+?/.test(x)) && jm.rows.some((x) => /frequent ×48\+/.test(x)) && jm.fixed === 'fixed', jm);
  check('n: the icon click did not change the selected day or open the journal day', jm.sel === sel0 && !jm.journal, [sel0, jm.sel]);
  await shot('38b-cal-jobs-modal');
  await key('Escape', 'Escape'); await settle(300);
  check('n: Esc closes the jobs modal', !(await vis('.bp-cal-list')));
  await openJobs(DJ); await waitFor(q('.bp-cal-list .bp-cal-jobline'), 'day jobs modal 2');
  await ev(`[].slice.call(document.querySelectorAll('.bp-cal-list .bp-cal-jobline')).filter(function(r){return /report/.test(r.textContent)})[0].click()`); await waitFor(q('.bp-job-ed'), 'editor from the modal row');
  check('n: a modal row opens that job\'s editor (the list closes)', (await vis('.bp-job-ed')) && !(await vis('.bp-cal-list')));
  await key('Escape', 'Escape'); await settle(300);
  // selected-day list: one row "⏱ N scheduled jobs" that opens the same modal
  await ev(`document.querySelector('.bp-cal-cell[data-d="${DJ}"]').click()`); await settle(300);
  await ev(`localStorage.setItem('bp_cal_opts', JSON.stringify({layout:'list',find:'',from:'',to:'',projects:[],projMode:'only',todos:[],todoMode:'only',kinds:{task:true,event:true,job:true,day:true},notDone:false}))`);
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-cal-sec'), 'list layout jobs', 12000); await settle(800);
  const lrows = await ev(`[].slice.call(document.querySelectorAll('.bp-cal-list-pane .bp-cal-sec:not(.bp-cal-jobs)')).map(function(s){return [].slice.call(s.querySelectorAll('.bp-cal-item')).map(function(r){return r.textContent})})`);
  check('n: List layout: no per-job rows, one "⏱ N scheduled jobs" row at the end of a day', lrows.length > 0 && lrows.every((rs) => rs.filter((x) => /scheduled job/.test(x)).length <= 1 && rs.every((x, k) => !/scheduled job/.test(x) || k === rs.length - 1) && rs.every((x) => !/report|tick|frequent/.test(x))) && lrows.some((rs) => rs.some((x) => /^⏱3 scheduled jobs$/.test(x))), lrows.slice(0, 4));
  await ev(`[].slice.call(document.querySelectorAll('.bp-cal-list-pane .bp-cal-jobsum'))[0].click()`); await waitFor(q('.bp-cal-list .bp-cal-jobline'), 'list row modal');
  check('n: that row opens the same modal', (await ev(`document.querySelectorAll('.bp-cal-list .bp-cal-jobline').length`)) >= 1);
  await key('Escape', 'Escape'); await settle(300);
  await ev(`localStorage.setItem('bp_cal_opts', JSON.stringify({layout:'month',find:'',from:'',to:'',projects:[],projMode:'only',todos:[],todoMode:'only',kinds:{task:true,event:true,job:true,day:true},notDone:false}))`);
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-cal-cell'), 'month again', 12000); await settle(800);
  // Kinds filter: Scheduled jobs off removes the icons
  await click('.bp-cal-filt'); await waitFor(q('.bp-cal-pop'), 'pop kinds jobs');
  await ev(`[].slice.call(document.querySelectorAll('.bp-cal-pop .bp-cal-chk')).filter(function(l){return l.textContent==='Scheduled jobs'})[0].querySelector('input').click()`); await settle(400);
  check('n: Kinds "Scheduled jobs" off: no icons, no job rows, no Scheduled jobs list', (await ev(`document.querySelectorAll('.bp-cal-jobbtn:not([hidden]), .bp-cal-jobsum, .bp-cal-jobs').length`)) === 0);
  await ev(`[].slice.call(document.querySelectorAll('.bp-cal-pop .bp-cal-chk')).filter(function(l){return l.textContent==='Scheduled jobs'})[0].querySelector('input').click()`); await settle(400);
  check('n: and back on', (await ev(`document.querySelectorAll('.bp-cal-jobbtn:not([hidden])').length`)) > 0);
  await key('Escape', 'Escape'); await settle(200);
  await ev(`document.querySelector('.bp-cal-jobs').scrollIntoView()`); await settle(300);
  const jrows = await ev(`[].slice.call(document.querySelectorAll('.bp-cal-jobrow')).map(function(r){return r.innerText.split(String.fromCharCode(10)).join(' | ')})`);
  check('n: Scheduled jobs list: all jobs, next run, last result, limits line, add line', jrows.length === 3 && jrows.every((r) => /next /.test(r)) && (await ev(`/Your plan:/.test(document.querySelector('.bp-cal-jobs').innerText) && /Open a session in a project/.test(document.querySelector('.bp-cal-jobs').innerText)`)), jrows);
  await shot('39-cal-jobs-under');
  // editor
  const before = (await api('GET', 'schedule')).jobs.filter((j) => j.id === seed.j1)[0];
  await ev(`[].slice.call(document.querySelectorAll('.bp-cal-jname')).filter(function(b){return b.textContent==='report'})[0].click()`); await waitFor(q('.bp-job-ed'), 'job editor');
  const edv = await ev(`({run:document.querySelector('.bp-job-run').textContent,sel:document.querySelector('.bp-job-ed select').value,time:document.querySelector('.bp-job-ed input[type=time]').value,link:(document.querySelector('.bp-cal-link')||{}).textContent})`);
  check('n: editor shows what it runs, where, and parses "0 7 * * 1-5" into weekdays at 07:00', edv.run === 'echo report' && edv.sel === 'weekday' && edv.time === '07:00' && edv.link === 'Work App', edv);
  await shot('40-cal-job-editor');
  await ev(`(function(){var s=document.querySelector('.bp-job-ed select');s.value='week';s.dispatchEvent(new Event('change',{bubbles:true}))})()`); await settle(200);
  await ev(`(function(){var c=document.querySelectorAll('.bp-job-dow input');[].forEach.call(c,function(x){x.checked=(x.dataset.d==='2'||x.dataset.d==='4')});var t=document.querySelector('.bp-job-ed input[type=time]');t.value='08:30';t.dispatchEvent(new Event('input',{bubbles:true}))})()`);
  await shot('41-cal-job-editor-week');
  await clickText('.bp-job-ed .bp-ask-btn', 'Save'); await settle(900);
  const after1 = (await api('GET', 'schedule')).jobs.filter((j) => j.id === seed.j1)[0];
  check('n: Save wrote "30 8 * * 2,4" and next_at changed', after1.cron === '30 8 * * 2,4' && after1.next_at !== before.next_at && !(await vis('.bp-job-ed')), { before: before.cron + '/' + before.next_at, after: after1.cron + '/' + after1.next_at });
  let DT = 1; while ([2, 4].indexOf(plus(DT).getDay()) < 0) DT++;
  await openJobs(ymd(plus(DT))); await waitFor(q('.bp-cal-list .bp-cal-jobline'), 'modal after save');
  const wl = await ev(`[].slice.call(document.querySelectorAll('.bp-cal-list .bp-cal-jobline')).map(function(x){return x.textContent})`);
  check('n: the day\'s modal shows the new schedule (08:30 report) on a Tue/Thu, not 07:00', wl.some((x) => /08:30report/.test(x)) && !wl.some((x) => /07:00report/.test(x)), wl);
  await key('Escape', 'Escape'); await settle(300);
  let DO = 1; while ([2, 4].indexOf(plus(DO).getDay()) >= 0) DO++; // a day that is neither Tuesday nor Thursday, whatever today is
  await openJobs(ymd(plus(DO))); await waitFor(q('.bp-cal-list .bp-cal-jobline'), 'modal off day');
  const wo2 = await ev(`[].slice.call(document.querySelectorAll('.bp-cal-list .bp-cal-jobline')).map(function(x){return x.textContent})`);
  check('n: a day that is not Tue/Thu no longer lists the report job', wo2.every((x) => !/report/.test(x)), wo2);
  await key('Escape', 'Escape'); await settle(300);
  // server refusal inside the editor, and a cron line the control cannot express
  await ev(`[].slice.call(document.querySelectorAll('.bp-cal-jname')).filter(function(b){return b.textContent==='frequent'})[0].click()`); await waitFor(q('.bp-job-ed'), 'job editor 2');
  check('n: an inexpressible cron ("*/10 * * * *") shows its words and a plain cron input, no repeat control', (await vis('.bp-job-ed .bp-job-cron')) && (await vis('.bp-job-ed .bp-job-words')) && !(await vis('.bp-job-ed select')), await txt('.bp-job-words'));
  await shot('42-cal-job-custom');
  await setVal('.bp-job-ed .bp-job-cron', '* * * * *', 'input');
  await clickText('.bp-job-ed .bp-ask-btn', 'Save'); await settle(900);
  check('n: a server refusal (too frequent) shows inside the open editor', (await vis('.bp-job-ed')) && (await vis('.bp-job-ed .bp-cal-err')) && (await txt('.bp-job-ed .bp-cal-err')).length > 5, await txt('.bp-job-ed .bp-cal-err'));
  await shot('43-cal-job-error');
  await key('Escape', 'Escape'); await settle(300);
  await ev(`[].slice.call(document.querySelectorAll('.bp-cal-jname')).filter(function(b){return b.textContent==='tick'})[0].click()`); await waitFor(q('.bp-job-ed'), 'job editor 3');
  await ev(`document.querySelector('.bp-job-on input').click()`); await settle(900);
  const paused = (await api('GET', 'schedule')).jobs.filter((j) => j.id === seed.j2)[0];
  check('n: On/off box pauses the job through the server', paused && paused.enabled === false, paused && paused.enabled);
  await key('Escape', 'Escape'); await settle(400);
  await openJobs(DJ); await waitFor(q('.bp-cal-list .bp-cal-jobline'), 'modal after pause');
  const tl = await ev(`[].slice.call(document.querySelectorAll('.bp-cal-list .bp-cal-jobline')).map(function(r){return r.textContent})`);
  check('n: the paused job left the day\'s modal', tl.length >= 1 && tl.every((x) => !/tick/.test(x)) && tl.some((x) => /frequent/.test(x)), tl);
  await key('Escape', 'Escape'); await settle(300);
  const rowOff = await ev(`[].slice.call(document.querySelectorAll('.bp-cal-jobrow')).filter(function(r){return /tick/.test(r.innerText)}).map(function(r){return r.classList.contains('off')&&/off/.test(r.innerText)})`);
  check('n: and stays in the list, marked off', rowOff.length === 1 && rowOff[0] === true, rowOff);
  // job line click opens editor
  await openJobs(DJ); await waitFor(q('.bp-cal-list .bp-cal-jobline'), 'modal 3');
  await ev(`[].slice.call(document.querySelectorAll('.bp-cal-list .bp-cal-jobline')).filter(function(x){return /frequent/.test(x.textContent)})[0].click()`); await waitFor(q('.bp-job-ed'), 'editor from modal row');
  check('n: a modal row opens the editor', await vis('.bp-job-ed'));
  await key('Escape', 'Escape'); await settle(300);
  check('n: Esc closes the editor', !(await vis('.bp-job-ed')));
  // the day line counts the jobs (tool on) and its popup lists them after the tasks
  await api('POST', 'view', { type: 'journal', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-day-line'), 'day line n', 10000); await settle(1000);
  check('n: the journal day line counts the day\'s jobs ("… 1 job")', /\d+ jobs?$/.test(await txt('.bp-dayline-cnt')), await txt('.bp-dayline-cnt'));
  await click('.bp-dayline-cnt'); await waitFor(q('.bp-cal-list .bp-cal-item'), 'day popup n');
  const popRows = await ev(`[].slice.call(document.querySelectorAll('.bp-cal-list .bp-cal-item')).map(function(r){return r.textContent})`);
  check('n: the counts popup lists the job after the tasks', popRows.findIndex((r) => /⏱/.test(r)) >= 0 && popRows.slice(popRows.findIndex((r) => /⏱/.test(r))).every((r) => /⏱/.test(r)), popRows); // every job row after every task row (how many jobs are still to come depends on the hour)
  await key('Escape', 'Escape'); await settle(300);
  // without the tool: no job UI
  await api('POST', 'view', { type: 'calendar', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-cal-cell'), 'cal for no-tool', 12000); await settle(800);
  await ev(`window.BP_BOOT.schedule=false`);
  await click('.bp-fold-act.bp-fold-cal'); await settle(900);
  await click('.bp-cal-filt'); await waitFor(q('.bp-cal-pop'), 'pop no tool');
  const kinds2 = await ev(`[].slice.call(document.querySelectorAll('.bp-cal-pop .bp-cal-chk')).map(function(l){return l.textContent})`);
  check('n: without the schedule tool: no job icons, no Scheduled jobs list, no such Kinds box', (await ev(`document.querySelectorAll('.bp-cal-jobbtn:not([hidden]), .bp-cal-jobs').length`)) === 0 && kinds2.indexOf('Scheduled jobs') < 0 && kinds2.indexOf('Tasks') >= 0, kinds2);
  await key('Escape', 'Escape'); await settle(200);

  // ---- o: narrow
  if (!enter('o')) break partA;
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 760, deviceScaleFactor: 2, mobile: true });
  await api('POST', 'view', { type: 'calendar', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-cal-cell'), 'narrow cal', 12000); await settle(1200);
  await shot('50-cal-narrow-month');
  const nj = await ev(`(function(){var o={icons:0,out:0,dotsCellsWithIcon:0};[].forEach.call(document.querySelectorAll('.bp-cal-cell'),function(c){var b=c.querySelector('.bp-cal-jobbtn:not([hidden])');if(!b)return;o.icons++;var r=c.getBoundingClientRect(),q=b.getBoundingClientRect();if(q.right>r.right+0.5||q.bottom>r.bottom+0.5||q.left<r.left||q.top<r.top)o.out++;if(c.querySelector('.bp-cal-dots,.bp-cal-sum'))o.dotsCellsWithIcon++});return o})()`);
  check('n2: narrow: the job icon is drawn in the dot/count-level cells, inside the cell', nj.icons > 0 && nj.out === 0 && nj.dotsCellsWithIcon > 0, nj);
  await shot('50b-cal-jobs-phone');
  const ng = await ev(`(function(){var h=document.querySelector('.bp-cal-head');var t=[].slice.call(h.children).filter(function(k){return k.offsetParent&&k.getBoundingClientRect().width>0}).map(function(k){var q=k.getBoundingClientRect();return q.top+q.height/2});var g=document.querySelector('.bp-cal');var r=g.getBoundingClientRect();return {one:Math.max.apply(null,t)-Math.min.apply(null,t)<4,sw:h.scrollWidth,cw:h.clientWidth,gl:r.left,gr:r.right,vw:innerWidth,dots:document.querySelectorAll('.bp-cal-dots').length,sums:document.querySelectorAll('.bp-cal-sum').length,lines:document.querySelectorAll('.bp-cal-ln').length,under:!!document.querySelector('.bp-cal-selday'),ovf:!!document.querySelector('.bp-cal-head .bp-ovf-btn')&&document.querySelector('.bp-cal-head .bp-ovf-btn').style.display!=='none'}})()`);
  check('n2: narrow: head row not wrapped, grid fits the pane, cells fell to dots/counts, no lines', ng.one && ng.sw <= ng.cw + 1 && ng.gl >= 0 && ng.gr <= ng.vw && ng.dots + ng.sums > 0 && ng.lines === 0, ng);
  check('n2: narrow: the selected day\'s list is under the grid, ⋯ drawn', ng.under && ng.ovf, ng);
  const hpn = await headPlus();
  await shot('82-cal-plus-phone');
  check('o: phone: a visible "+" in the head, not in the ⋯ menu, left of ⋯ (which is drawn)', hpn.plus && hpn.txt === '+' && hpn.ovf && hpn.leftOfOvf === true, hpn);
  await ev(`document.querySelector('.bp-cal-head .bp-ovf-btn').click()`); await settle(400);
  check('o: phone: with ⋯ open the + is not among its items', !(await headPlus()).inMenu);
  const menuTxt = await ev(`document.querySelector('.bp-ovf-menu:not([hidden])') ? document.querySelector('.bp-ovf-menu:not([hidden])').innerText.split(String.fromCharCode(10)).join(' | ') : null`);
  await shot('51-cal-narrow-menu');
  check('n2: narrow: ⋯ menu holds the controls that did not fit (Filter / layout / add)', menuTxt && /Filter/.test(menuTxt), menuTxt);
  await ev(`(function(){var b=[].slice.call(document.querySelectorAll('.bp-ovf-menu:not([hidden]) button')).filter(function(x){return /Filter/.test(x.textContent)})[0];b&&b.click()})()`); await waitFor(q('.bp-cal-pop'), 'narrow popup');
  const pr = await ev(`(function(){var r=document.querySelector('.bp-cal-pop').getBoundingClientRect();return {l:r.left,r:r.right,t:r.top,b:r.bottom,w:innerWidth,h:innerHeight}})()`);
  await shot('52-cal-narrow-filter');
  check('n2: narrow: Filter popup fits the screen', pr.l >= 0 && pr.r <= pr.w && pr.t >= 0 && pr.b <= pr.h, pr);
  await key('Escape', 'Escape'); await settle(300);
  await ev(`document.querySelector('.bp-cal-cell[data-d="${ymd(plus(1))}"]').click()`); await settle(400);
  const selList = await ev(`document.querySelector('.bp-cal-selday') ? document.querySelector('.bp-cal-selday').innerText.split(String.fromCharCode(10)).join(' | ') : ''`);
  check('n2: narrow: tapping a day lists its items under the grid, then one "scheduled jobs" row', /Dentist/.test(selList) && /Standup/.test(selList) && /\d scheduled jobs?$/.test(selList.trim()) && !/report/.test(selList), selList);
  await shot('53-cal-narrow-day');
  await send('Emulation.clearDeviceMetricsOverride');

  // ---- p: light palette + final
  if (!enter('p')) break partA;
  await ev(`localStorage.setItem('bp_theme_mode','light');localStorage.setItem('bp_theme_light','paper')`);
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-cal-cell'), 'light cal', 12000); await settle(1000);
  await shot('60-cal-light-month');
  await click('.bp-cal-filt'); await waitFor(q('.bp-cal-pop'), 'light pop'); await shot('61-cal-light-filter'); await key('Escape', 'Escape'); await settle(200);
  check('p: light palette applied to the calendar', (await ev(`document.documentElement.getAttribute('data-bp-theme')`)) === 'paper');
  await ev(`localStorage.removeItem('bp_theme_mode');localStorage.removeItem('bp_theme_light')`);

  // ---- q: Settings is a full-pane view (owner 2026-12-15)
  if (!enter('q')) break partA;
  await send('Emulation.clearDeviceMetricsOverride');
  const tq = await api('POST', 'todo', { title: 'Settings return todo', status: 'publish' });
  await api('POST', 'view', { type: 'journal', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-day-line'), 'journal for settings', 12000); await settle(800);
  await click('.bp-top .who'); await waitFor(q('.bp-settings-pane'), 'settings pane');
  const sg = await ev(`(function(){var p=document.querySelector('.bp-settings-pane').getBoundingClientRect(),r=document.getElementById('bp-right').getBoundingClientRect();return {title:document.getElementById('bp-top-title').innerText.trim(),modals:document.querySelectorAll('.bp-modal-ov').length,pw:Math.round(p.width),rw:Math.round(r.width),labels:[].slice.call(document.querySelectorAll('.bp-settings-pane .bp-stg-cname')).map(function(x){return x.textContent}),back:!![].slice.call(document.querySelectorAll('.bp-settings-pane button')).filter(function(b){return /Back/.test(b.textContent)})[0],dayline:!!document.getElementById('bp-day-line')}})()`);
  check('q: gear opens Settings in the pane: top title Settings, no modal overlay, a Back control, the categories in order', sg.title === 'Settings' && sg.modals === 0 && sg.back && !sg.dayline && ['General', 'Account', 'Your data', 'Keyboard', 'Help'].every((l, i, a) => sg.labels.indexOf(l) >= 0 && (!i || sg.labels.indexOf(l) > sg.labels.indexOf(a[i - 1]))), sg);
  await waitFor(`document.getElementById('bp-stg-st-account').textContent`, 'the account state');
  check('q: the rail says "Two-step off" for the new member', (await txt('#bp-stg-st-account')) === 'Two-step off', await txt('#bp-stg-st-account'));
  check('q: settings use the full pane width (owner 2026-12-15)', sg.pw > 720 && sg.rw - sg.pw <= 80, sg);
  await shot('70-settings-wide');
  check('q: no BROWSE any more: the Projects dropdown and the task pickers are gone (All tasks, the left bar; archives are under Your data)', await ev(`!document.getElementById('bp-projects') && !document.getElementById('bp-todos') && !document.getElementById('bp-archived') && !!document.getElementById('bp-tasks') && !/BROWSE/.test(document.querySelector('.bp-settings-pane').innerText)`));
  await clickText('.bp-settings-pane .bp-stg-row button', 'Change'); await waitFor(q('.bp-subm'), 'mascot colour dialog');
  await key('Escape', 'Escape'); await settle(300);
  check('q: Esc closes the inner dialog only; Settings stays', !(await vis('.bp-subm')) && (await vis('.bp-settings-pane')));
  await key('Escape', 'Escape'); await settle(500);
  check('q: Esc (no dialog) returns to the view before: today\'s journal', !(await vis('.bp-settings-pane')) && (await vis('#bp-day-line')));
  await openTodo(tq.id);
  await click('.bp-top .who'); await waitFor(q('.bp-settings-pane'), 'settings from todo');
  await clickText('.bp-settings-pane button', '← Back'); await settle(700);
  check('q: ← Back returns to the todo that was open', (await vis('#bp-todo-body')) && !(await vis('.bp-settings-pane')) && /Settings return todo/.test(await txt('#bp-top-title')), await txt('#bp-top-title'));
  await click('.bp-top .who'); await waitFor(q('.bp-settings-pane'), 'settings again'); await settle(1000);
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-settings-pane'), 'settings after reload', 12000); await settle(600);
  check('q: a reload restores Settings (title, no overlay)', (await txt('#bp-top-title')).trim() === 'Settings' && (await ev(`document.querySelectorAll('.bp-modal-ov').length`)) === 0);
  await clickText('.bp-settings-pane button', '← Back'); await settle(600);
  check('q: Back after a reload (no remembered view) falls back to the journal', await vis('#bp-day-line'));
  await click('.bp-top .who'); await waitFor(q('.bp-settings-pane'), 'settings for phone');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 760, deviceScaleFactor: 2, mobile: true }); await settle(800);
  const sp = await ev(`(function(){var p=document.querySelector('.bp-settings-pane').getBoundingClientRect();return {l:Math.round(p.left),r:Math.round(p.right),w:innerWidth,sw:document.documentElement.scrollWidth,body:document.querySelector('.bp-stg').scrollWidth<=document.querySelector('.bp-stg').clientWidth+1,back:!![].slice.call(document.querySelectorAll('.bp-settings-pane button')).filter(function(b){return /Back/.test(b.textContent)&&b.getBoundingClientRect().right<=innerWidth})[0]}})()`);
  check('q: phone width: the pane, its sections and Back fit the screen', sp.l >= 0 && sp.r <= sp.w && sp.sw <= sp.w + 1 && sp.body && sp.back, sp);
  await shot('71-settings-phone');
  await send('Emulation.clearDeviceMetricsOverride');
  await ev(`localStorage.setItem('bp_theme_mode','light');localStorage.setItem('bp_theme_light','paper')`);
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-settings-pane'), 'light settings', 12000); await settle(800);
  await shot('72-settings-light');
  check('q: light palette applies to the Settings pane', (await ev(`document.documentElement.getAttribute('data-bp-theme')`)) === 'paper');
  await ev(`localStorage.removeItem('bp_theme_mode');localStorage.removeItem('bp_theme_light')`);

  // ---- s: New Task (left column) has a day
  if (!enter('s')) break partA;
  // Phase q leaves this tab on Settings, and a reload restores the tab's own last view, so today's page is opened the way a member does it: ONE click
  // on the Today card. The click may land before the page's first loads are through (a loaded machine): the page keeps a view opened that early
  // (before 2026-12-23 its start-up put the pinned view back over it, the flake that stopped a ship). The two later reloads of this phase follow
  // the Settings pane as well (the shortcut rows), so they open today's page the same way.
  const openToday = async () => { if (!(await ev(`document.querySelectorAll('.bp-daynav .bp-navbtn').length >= 3`))) { await waitFor(q('#bp-today .today-card'), 'the Today card', 10000); await click('#bp-today .today-card'); } };
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-newtodo'), 'new task button', 10000); await settle(800);
  await openToday();
  await waitFor(`document.querySelectorAll('.bp-daynav .bp-navbtn').length >= 3`, 'the day page and its nav buttons', 10000);
  check('s: New Task next to Ask makes a task (left column has no New Task / New Project)', (await txt('#bp-newtodo')) === 'New Task' && await ev(`!![].slice.call(document.querySelectorAll('.bp-top button')).filter(function(b){return b.id==='bp-newtodo'})[0] && ![].slice.call(document.querySelectorAll('.bp-left button')).some(function(b){return /^New (Task|Project)$/.test(b.textContent.trim())})`), await txt('#bp-newtodo'));
  // Configurable shortcuts: day_prev `<` / day_next `>` by default; not while the caret is in the editor; Ctrl+arrows no longer act
  const pressKey = async (k, mods = 0, vk, ms = 900) => { for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: k, code: k, text: type === 'keyDown' && k.length === 1 && !(mods & 6) ? k : undefined, modifiers: mods, windowsVirtualKeyCode: vk }); await settle(ms); };
  const dayH = () => txt('.bp-head h2');
  const blurAll = () => ev(`(function(){if(document.activeElement)document.activeElement.blur();return 1})()`);
  const tips = () => ev(`(function(){var b=document.querySelectorAll('.bp-daynav .bp-navbtn');return b[0].title+'|'+b[2].title})()`);
  await blurAll();
  check('s: day buttons name their keys in their tooltips', (await tips()) === 'Previous day (<)|Next day (>)', await tips());
  check('s: journal opens on today', (await dayH()) === TODAY, await dayH());
  await pressKey('<', 8); check('s: < = the previous day', (await dayH()) === ymd(plus(-1)), await dayH());
  await pressKey('>', 8); check('s: > = back to today', (await dayH()) === TODAY, await dayH());
  await pressKey('ArrowLeft', 2, 37); check('s: Ctrl+Left no longer changes the day', (await dayH()) === TODAY, await dayH());
  await ev(`(function(){var e=document.querySelector('#bp-journal-body [contenteditable=true], #bp-journal-body[contenteditable=true]');if(e)e.focus();return !!e})()`);
  check('s: the caret is in the journal editor', await ev(`!!(document.activeElement&&document.activeElement.isContentEditable)`));
  await pressKey('<', 8); check('s: < in the editor leaves the day alone', (await dayH()) === TODAY, await dayH());
  await blurAll(); await settle(300);
  // Settings > Keyboard: change Previous day to [ through the UI
  const openKeys = async () => { await click('.bp-top .who'); await waitFor(q('.bp-stg-cat[data-cat=keyboard]'), 'the settings rail'); await click('.bp-stg-cat[data-cat=keyboard]'); };
  const scRow = (i) => ev(`(function(){var r=document.getElementById('bp-sc-${i === 0 ? 'day_prev' : 'day_next'}').parentNode;var m=r.nextSibling;return {name:r.querySelector('.bp-sc-name').textContent,key:r.querySelector('.bp-sc-key').textContent,reset:!r.querySelector('.bp-sc-reset').hidden,msg:m.hidden?'':m.textContent}})()`);
  await openKeys(); await waitFor(q('.bp-sc-row'), 'shortcut rows');
  const sc0 = await scRow(0), sc1 = await scRow(1);
  check('s: Keyboard shortcuts: Previous day "<", Next day ">", no Reset', sc0.name === 'Previous day' && sc0.key === '<' && !sc0.reset && sc1.name === 'Next day' && sc1.key === '>' && !sc1.reset, [sc0, sc1]);
  await ev(`document.getElementById('bp-sc-day_prev').click()`);
  check('s: the key button asks "Press a key…"', (await scRow(0)).key === 'Press a key…');
  await pressKey('[', 0); const sc2 = await scRow(0);
  check('s: Previous day is now "[" with a Reset button', sc2.key === '[' && sc2.reset, sc2);
  check('s: saved in BOOT', (await ev(`BP_BOOT.shortcuts.day_prev`)) === '[');
  await ev(`document.getElementById('bp-sc-day_next').click()`); await pressKey('[', 0);
  check('s: Next day refuses "[": Already used for Previous day.', (await scRow(1)).msg === 'Already used for Previous day.' && (await scRow(1)).key === '>', await scRow(1));
  await ev(`document.getElementById('bp-sc-day_prev').click()`); await pressKey('>', 8);
  check('s: Previous day refuses ">": Already used for Next day.', (await scRow(0)).msg === 'Already used for Next day.' && (await scRow(0)).key === '[', await scRow(0));
  await ev(`document.getElementById('bp-sc-day_prev').click()`); await pressKey('Escape', 0, 27);
  check('s: Esc cancels the capture', (await scRow(0)).key === '[');
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-stg-cat[data-cat=keyboard]'), 'settings after reload', 12000); await click('.bp-stg-cat[data-cat=keyboard]'); await waitFor(q('.bp-sc-row'), 'shortcut rows after reload'); await settle(500);
  check('s: after a reload Previous day still reads "["', (await scRow(0)).key === '[' && (await scRow(0)).reset, await scRow(0));
  await api('POST', 'view', { type: 'journal', id: 0 });
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-newtodo'), 'journal again', 10000); await settle(800); await blurAll(); await openToday(); await waitFor(`document.querySelectorAll('.bp-daynav .bp-navbtn').length >= 3`, 'the day page and its nav buttons', 10000);
  check('s: tooltips follow the saved key', (await tips()) === 'Previous day ([)|Next day (>)', await tips());
  await pressKey('<', 8); check('s: < no longer changes the day', (await dayH()) === TODAY, await dayH());
  await pressKey('[', 0); check('s: [ = the previous day', (await dayH()) === ymd(plus(-1)), await dayH());
  await pressKey('>', 8); check('s: > = back to today', (await dayH()) === TODAY, await dayH());
  await openKeys(); await waitFor(q('.bp-sc-row'), 'shortcut rows 2');
  await ev(`document.getElementById('bp-sc-day_prev').parentNode.querySelector('.bp-sc-reset').click()`); await settle(500);
  const sc3 = await scRow(0); check('s: Reset puts "<" back, Reset hides', sc3.key === '<' && !sc3.reset, sc3);
  await api('POST', 'view', { type: 'journal', id: 0 });
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-newtodo'), 'journal after reset', 10000); await settle(800); await blurAll(); await openToday(); await waitFor(`document.querySelectorAll('.bp-daynav .bp-navbtn').length >= 3`, 'the day page and its nav buttons', 10000);
  check('s: tooltips back to <', (await tips()) === 'Previous day (<)|Next day (>)', await tips());
  await pressKey('<', 8); check('s: < works again', (await dayH()) === ymd(plus(-1)), await dayH());
  await pressKey('>', 8); check('s: > back to today', (await dayH()) === TODAY, await dayH());
  // ---- every shortcut is configurable; conflicts are refused (same group or Everywhere; fixed keys)
  await openKeys(); await waitFor(q('.bp-sc-row'), 'shortcut rows 3');
  const rowOf = (id) => ev(`(function(){var b=document.getElementById('bp-sc-${id}'),r=b.parentNode,m=r.nextSibling;return {key:b.textContent,reset:!r.querySelector('.bp-sc-reset').hidden,msg:m.hidden?'':m.textContent}})()`);
  const setKey = async (id, k, mods = 0, vk) => { await ev(`document.getElementById('bp-sc-${id}').click()`); await pressKey(k, mods, vk, 250); return rowOf(id); };
  const resetKey = async (id) => { await ev(`document.getElementById('bp-sc-${id}').parentNode.querySelector('.bp-sc-reset').click()`); await settle(400); return rowOf(id); };
  check('s: groups Everywhere, Journal, Task, Calendar, Terminal', (await ev(`[].map.call(document.querySelectorAll('.bp-sc-glabel'),function(x){return x.textContent}).join()`)) === 'Everywhere,Journal,Task,Calendar,Terminal');
  const defs = await ev(`[].map.call(document.querySelectorAll('.bp-sc-key'),function(b){return b.id.slice(6)+'='+b.textContent}).join()`);
  check('s: all 17 actions show their default keys', defs === 'switcher=Cmd/Ctrl+K,checkpoint=Cmd/Ctrl+Shift+S,pane_up=Cmd/Ctrl+↑,pane_down=Cmd/Ctrl+↓,day_prev=<,day_next=>,task_done=x,task_archive=a,task_top=t,task_bottom=b,cal_today=t,cal_next=j,cal_prev=k,cal_add_task=a,cal_add_event=e,cal_find=/,term_address=Cmd/Ctrl+L', defs);
  let r1 = await setKey('task_archive', 't'); check('s: Task Archive refuses "t" (Move to top)', r1.key === 'a' && r1.msg === 'Already used for Move to top.', r1);
  r1 = await setKey('cal_find', 'x'); check('s: Calendar Find may take "x" (another group)', r1.key === 'x' && r1.msg === '' && r1.reset, r1);
  r1 = await resetKey('cal_find'); check('s: Reset puts "/" back', r1.key === '/' && !r1.reset, r1);
  r1 = await setKey('day_prev', 'k', 2, 75); check('s: Ctrl+k refused while the switcher holds it', r1.key === '<' && r1.msg === 'Already used for Search or switch.', r1);
  r1 = await setKey('checkpoint', 't'); check('s: an Everywhere action refuses bare "t"', r1.key === 'Cmd/Ctrl+Shift+S' && /^Already used for (Move to top|Today)\.$/.test(r1.msg), r1);
  r1 = await setKey('task_top', 'Tab', 0, 9); check('s: Tab: "That key is used by the app."', r1.key === 't' && r1.msg === 'That key is used by the app.', r1);
  r1 = await setKey('task_top', 'Escape', 0, 27); check('s: Esc cancels the capture and saves nothing', r1.key === 't' && r1.msg === '', r1);
  r1 = await setKey('task_archive', 'q'); check('s: Archive takes "q"', r1.key === 'q' && r1.reset, r1);
  r1 = await setKey('task_done', 'a'); check('s: Finish and log takes the freed "a"', r1.key === 'a', r1);
  r1 = await resetKey('task_archive'); check('s: Reset on Archive refused: "a" is now Finish and log', r1.key === 'q' && r1.msg === 'Already used for Finish and log.', r1);
  r1 = await resetKey('task_done'); check('s: Finish and log reset to x', r1.key === 'x', r1);
  r1 = await resetKey('task_archive'); check('s: Archive reset to a', r1.key === 'a' && !r1.reset, r1);
  check('s: nothing is left overridden after all that', await ev(`Object.keys(BP_BOOT.shortcuts).sort().join()`) === '', await ev(`Object.keys(BP_BOOT.shortcuts).join()`));
  await ev(`document.querySelector('.bp-shortcuts').scrollIntoView({block:'start'})`); await settle(200); await shot('82-shortcuts-settings');
  // the switcher key: Ctrl+j; from the journal editor too; Ctrl+K no longer opens it
  r1 = await setKey('switcher', 'j', 2, 74); check('s: Search or switch takes Cmd/Ctrl+J', r1.key === 'Cmd/Ctrl+J' && r1.msg === '', r1);
  await api('POST', 'view', { type: 'journal', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-newtodo'), 'journal for switcher', 10000); await settle(800); await blurAll();
  const sw = () => ev(`!!document.getElementById('bp-switcher-ov')`);
  check('s: the search button names the new key', (await ev(`document.querySelector('[data-sc=switcher]').title`)).endsWith('(Cmd/Ctrl+J)'));
  await ev(`(function(){var e=document.querySelector('#bp-journal-body [contenteditable=true], #bp-journal-body[contenteditable=true]');if(e)e.focus();return !!e})()`);
  await pressKey('k', 2, 75, 500); check('s: Ctrl+K no longer opens the switcher (caret in the editor)', !(await sw()));
  await pressKey('j', 2, 74, 500); check('s: Ctrl+J opens it from the editor', await sw());
  await pressKey('Escape', 0, 27, 400); check('s: Esc closes it', !(await sw()));
  await blurAll(); await openKeys(); await waitFor(q('.bp-sc-row'), 'shortcut rows 4');
  r1 = await resetKey('switcher'); check('s: switcher reset to Ctrl+K', r1.key === 'Cmd/Ctrl+K', r1);
  await api('POST', 'view', { type: 'journal', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-newtodo'), 'journal after switcher', 10000); await settle(800); await blurAll();
  await pressKey('k', 2, 75, 500); check('s: Ctrl+K opens the switcher again', await sw());
  await pressKey('Escape', 0, 27, 400);
  // task keys and the calendar's / on their defaults
  await api('POST', 'view', { type: 'todo', id: t1.id }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-when-btn'), 'todo for keys', 10000); await settle(800); await blurAll();
  await ev(`(function(){window.__posts=[];var f=window.fetch;window.fetch=function(u,o){if(o&&o.method==='POST')window.__posts.push(String(u));return f.apply(this,arguments)};return 1})()`);
  await pressKey('t', 0, 84, 800); check('s: "t" on a task moves it to the top', (await ev(`window.__posts.join()`)).indexOf('todo/' + t1.id) >= 0, await ev(`window.__posts.join()`));
  await api('POST', 'view', { type: 'calendar', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.bp-cal-cell'), 'calendar for keys', 12000); await settle(800); await blurAll();
  await pressKey('/', 0, 191, 400); check('s: "/" in the calendar focuses Find', await ev(`document.activeElement&&document.activeElement.classList.contains('bp-cal-find')`));
  await pressKey('Escape', 0, 27, 300); await blurAll();
  await ev(`document.querySelector('.bp-cal-find') && (document.querySelector('.bp-cal-find').blur(), 1)`);
  await api('POST', 'view', { type: 'journal', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-newtodo'), 'journal after keys', 10000); await settle(800); await blurAll();
  const openNew = async (n) => { await api('POST', 'view', { type: 'journal', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-newtodo'), 'new task button ' + n, 10000); await settle(800); await click('#bp-newtodo'); await waitFor(q('.bp-newtodo-m .bp-newtodo-when'), 'new task modal ' + n); };
  const nt = () => ev(`(function(){var m=document.querySelector('.bp-newtodo-m');if(!m)return {gone:true};var g=function(s){return m.querySelector(s)},v=function(s){var e=g(s);return !!(e&&e.offsetParent)};return {title:g('.bp-modal-title').textContent,lab:[].slice.call(m.querySelectorAll('.bp-np-field > .bp-np-lab')).map(function(x){return x.textContent}),btns:[].slice.call(m.querySelectorAll('.bp-newtodo-when button')).map(function(b){return b.textContent}),on:[].slice.call(m.querySelectorAll('.bp-newtodo-when button.on')).map(function(b){return b.className.replace(/.*bp-newtodo-(\\w+).*/,'$1')}).join(),time:!!(g('.bp-newtodo-time,.bp-newtodo-start,.bp-newtodo-end,.bp-newtodo-hint')),ok:g('.bp-ask-ok').textContent,pick:!!document.querySelector('.bp-daypick'),fits:m.scrollWidth<=m.clientWidth+1}})()`);
  const typeTitle = async (s) => { await ev(`${q('.bp-newtodo-m input[type=text]')}.focus()`); await typeText(s); };
  await click('#bp-newtodo'); await waitFor(q('.bp-newtodo-m .bp-newtodo-when'), 'new task modal');
  const nm = await nt();
  check('s: modal "New task": Title, Under, When (No date | Today | Set date/time, No date pressed), Question (and the hidden clone box); no time row; "Create task"', nm.title === 'New task' && nm.lab.join() === 'Title,Under,When,Question,Clone URL' && nm.btns.join('|') === 'No date|Today|Set date/time' && nm.on === 'none' && !nm.time && nm.ok === 'Create task' && nm.fits, nm);
  await shot('80-newtask-modal');
  const pkS = () => ev(`(function(){var p=document.querySelector('.bp-daypick');if(!p)return {gone:true};var v=function(s){var e=p.querySelector(s);return !!(e&&e.offsetParent)};return {open:true,start:v('.bp-daypick-start'),end:v('.bp-daypick-end'),sv:p.querySelector('.bp-daypick-start').value,evv:p.querySelector('.bp-daypick-end').value,sel:p.querySelectorAll('.bp-daypick-day.sel').length,opt:v('.bp-daypick-opt'),btns:[].slice.call(p.querySelectorAll('.bp-ask-acts button')).filter(function(b){return b.offsetParent}).map(function(b){return b.textContent}).join('|'),fits:p.getBoundingClientRect().right<=innerWidth&&p.scrollWidth<=p.clientWidth+1}})()`);
  const headOk = async (tag) => { const n = await nt(); check('s: ' + tag + ': head "New task", button "Create task"', n.title === 'New task' && n.ok === 'Create task', n); };
  // Set date/time: the picker, with today standing out; Cancel / Esc leave everything as it was
  await click('.bp-newtodo-set'); await waitFor(q('.bp-daypick'), 'day picker'); await settle(200);
  const pk = await ev(`(function(){var p=document.querySelector('.bp-daypick'),t=p.querySelectorAll('.bp-daypick-day.today'),o=p.querySelector('.bp-daypick-day:not(.today)');return {title:p.querySelector('.bp-modal-title').textContent,today:t.length,todayD:t[0]&&t[0].dataset.d,todayBg:t[0]&&getComputedStyle(t[0]).backgroundColor,otherBg:getComputedStyle(o).backgroundColor,days:p.querySelectorAll('.bp-daypick-day').length,btns:[].slice.call(p.querySelectorAll('.bp-ask-acts button')).filter(function(b){return b.offsetParent}).map(function(b){return b.textContent}).join(),r:p.getBoundingClientRect().right<=innerWidth}})()`);
  check('s: Set date/time opens a month with today in its own colour, and only Cancel under it', pk.title === 'Choose a day' && pk.today === 1 && pk.todayD === TODAY && pk.todayBg !== pk.otherBg && pk.days >= 28 && pk.btns === 'Cancel' && pk.r, pk);
  const pk0 = await pkS();
  check('s: before a day is picked the picker has no Start/End and no Set date button', !pk0.start && !pk0.end && pk0.btns === 'Cancel' && pk0.sel === 0, pk0);
  await shot('80b-newtask-picker');
  await headOk('picker open');
  await key('Escape', 'Escape'); await settle(200);
  const c1 = await nt();
  check('s: Esc closes only the picker: the dialog stays, still No date', !c1.gone && !c1.pick && c1.on === 'none' && !c1.time, c1);
  await click('.bp-newtodo-set'); await waitFor(q('.bp-daypick'), 'day picker 2'); await clickText('.bp-daypick .bp-ask-btn', 'Cancel'); await settle(200);
  const c2 = await nt();
  check('s: Cancel in the picker: still No date, no time row', !c2.gone && !c2.pick && c2.on === 'none' && !c2.time && c2.btns[2] === 'Set date/time', c2);
  // a day in the picker (next month, so the arrows are used), no time = a task on that day
  const nx = new Date(plus(0).getFullYear(), plus(0).getMonth() + 1, 15), D5n = ymd(nx);
  const openPick = async (d, months) => { await click('.bp-newtodo-set'); await waitFor(q('.bp-daypick'), 'picker'); for (let k = 0; k < months; k++) { await click('.bp-daypick-nav .bp-navbtn:last-child'); await settle(100); } await click(`.bp-daypick-day[data-d="${d}"]`); await settle(250); };
  const pickDay = async (d, months, st) => { await openPick(d, months); if (st) { await setVal('.bp-daypick-start', st); await settle(150); } await click('.bp-daypick-ok'); await settle(250); };
  await openPick(D5n, 1);
  const p1 = await pkS();
  check('s: a day click keeps the picker open with Start/End (empty, "optional") and buttons Cancel + "Set date"', p1.open && p1.start && p1.end && p1.opt && p1.sv === '' && p1.evv === '' && p1.sel === 1 && p1.btns === 'Cancel|Set date' && p1.fits, p1);
  await shot('80c-newtask-day');
  await click(`.bp-daypick-day[data-d="${ymd(new Date(nx.getFullYear(), nx.getMonth(), 16))}"]`); await settle(100);
  const p1b = await pkS();
  check('s: another day can still be clicked (one selected)', p1b.open && p1b.sel === 1, p1b);
  await setVal('.bp-daypick-start', '08:15'); await settle(150);
  const p2 = await pkS();
  check('s: a start time: end fills +1 h, the button reads "Set date and time" and "Clear time" shows', p2.sv === '08:15' && p2.evv === '09:15' && p2.btns === 'Cancel|Clear time|Set date and time' && p2.fits, p2);
  await clickText('.bp-daypick .bp-daypick-clear', 'Clear time'); await settle(150);
  const p3 = await pkS();
  check('s: Clear time empties both and reverts the buttons', p3.sv === '' && p3.evv === '' && p3.btns === 'Cancel|Set date', p3);
  await click(`.bp-daypick-day[data-d="${D5n}"]`); await settle(100);
  await click('.bp-daypick-ok'); await settle(250);
  const pd = await nt();
  check('s: Set date: picker gone, the third button reads the day only and is pressed, no time row in the dialog, "Create task"', !pd.pick && pd.on === 'set' && pd.btns[2] !== 'Set date/time' && !/·/.test(pd.btns[2]) && !pd.time && pd.ok === 'Create task' && pd.title === 'New task' && pd.fits, pd);
  await click('.bp-newtodo-set'); await waitFor(q('.bp-daypick'), 'picker reopen');
  const p4 = await pkS();
  check('s: reopening with a day chosen: the day is selected, times and Set date already there', p4.sel === 1 && p4.start && p4.btns === 'Cancel|Set date', p4);
  await clickText('.bp-daypick .bp-ask-btn', 'Cancel'); await settle(200);
  await typeTitle('Dated new task');
  await click('.bp-newtodo-m .bp-ask-ok'); await settle(2500);
  const cn = await cal(D5n, D5n);
  const nit = cn.days && cn.days[D5n] && cn.days[D5n].items.filter((i) => i.title === 'Dated new task')[0];
  check('s: a picked day, no time: Create makes a task on that day', nit && nit.kind === 'task', cn);
  check('s: the opened task shows that day in its header', (await txt('.bp-todo-when')) === label(nx), await txt('.bp-todo-when'));
  const noDay = async (title) => { const w = await cal(ymd(plus(-30)), ymd(plus(60))); return !Object.keys(w.days || {}).some((d) => w.days[d].items.some((i) => i.title === title)); };
  await openNew(2);
  await typeTitle('Dateless new task');
  await click('.bp-newtodo-m .bp-ask-ok'); await settle(2500);
  check('s: Create without touching When makes a task with no date (no day on the calendar, no header label)', (await noDay('Dateless new task')) && !(await vis('.bp-todo-when')) && (await ev(`document.body.innerText.indexOf('Dateless new task')>=0`)), await noDay('Dateless new task'));
  await openNew(3);
  await pickDay(D5n, 1, '09:30');
  const pdt = await nt();
  check('s: a day and a time set: the third button shows both, no time row in the dialog, still "New task"', /09:30–10:30/.test(pdt.btns[2]) && !pdt.time && pdt.title === 'New task' && pdt.ok === 'Create task', pdt);
  await click('.bp-newtodo-none'); await settle(150);
  const rd = await nt();
  check('s: No date after a day and a time: both gone, the third button reads "Set date/time" again, "Create task"', rd.on === 'none' && !rd.time && rd.btns[2] === 'Set date/time' && rd.ok === 'Create task', rd);
  await typeTitle('Date removed task');
  await click('.bp-newtodo-m .bp-ask-ok'); await settle(2500);
  check('s: day set, then No date: Create makes a task with no date', (await noDay('Date removed task')) && !(await vis('.bp-todo-when')), await noDay('Date removed task'));
  await openNew(4);
  await click('.bp-newtodo-today'); await settle(150);
  const dt = await nt();
  check('s: Today is pressed, no time row, "Create task"', dt.on === 'today' && !dt.time && dt.ok === 'Create task', dt);
  await typeTitle('Today task');
  await click('.bp-newtodo-m .bp-ask-ok'); await settle(2500);
  const ct = await cal(TODAY, TODAY);
  check('s: Today: Create makes a task on today', !!(ct.days && ct.days[TODAY] && ct.days[TODAY].items.filter((i) => i.title === 'Today task' && i.kind === 'task')[0]), ct);
  await openNew(5);
  const m1 = plus(1).getMonth() === plus(0).getMonth() ? 0 : 1;
  await openPick(ymd(plus(1)), m1); await setVal('.bp-daypick-start', '15:00'); await settle(150);
  const pe = await pkS();
  check('s: picker with a start time 15:00: end 16:00, "Set date and time" + "Clear time"', pe.sv === '15:00' && pe.evv === '16:00' && pe.btns === 'Cancel|Clear time|Set date and time' && pe.fits, pe);
  await shot('80d-newtask-event');
  await ev(`${q('.bp-daypick-start')}.focus()`); await key('Enter', 'Enter'); await settle(250);
  const evd = await nt();
  check('s: Enter in the picker = Set date and time: the dialog shows day and 15:00–16:00, still "New task" / "Create task"', evd.on === 'set' && !evd.pick && /15:00–16:00/.test(evd.btns[2]) && evd.ok === 'Create task' && evd.title === 'New task' && !evd.time && evd.fits, evd);
  await typeTitle('New dialog event');
  await click('.bp-newtodo-m .bp-ask-ok'); await settle(2500);
  const ce = await cal(ymd(plus(1)), ymd(plus(1)));
  const eit = ce.days && ce.days[ymd(plus(1))] && ce.days[ymd(plus(1))].items.filter((i) => i.title === 'New dialog event')[0];
  check('s: Create event makes an event on that day at 15:00, opened with its time in the header', eit && eit.kind === 'event' && /15:00|3:00/.test(JSON.stringify(eit)) && (await vis('.bp-todo-when')), { eit, head: await txt('.bp-todo-when') });

  // ---- r: a todo's chat is optional (calendar 1c)
  if (!enter('r')) break partA;
  const tr = await api('POST', 'todo', { title: 'Chatless todo', status: 'publish' });
  await openTodo(tr.id); await settle(500);
  const cg = await ev(`(function(){var sp=document.querySelector('.td-split').getBoundingClientRect(),b=document.querySelector('.td-body').getBoundingClientRect(),bar=document.querySelector('.td-solo-keys');var vis=function(s){var e=document.querySelector(s);return !!(e&&e.offsetParent&&e.getBoundingClientRect().width>0)};return {nochat:document.querySelector('.td-split').classList.contains('no-chat'),bodyFrac:+(b.height/sp.height).toFixed(2),chatBtn:vis('.td-chat-btn'),today:vis('.bp-when-btn'),cal:vis('.td-solo-keys .bp-fold-cal'),max:vis('.td-solo-keys .td-max-btn'),model:vis('.chat-model'),session:vis('.td-session'),splitter:vis('.td-splitter'),tabs:vis('.td-tab'),barBelow:!!bar&&bar.getBoundingClientRect().top>=b.bottom-1,texts:[].slice.call(bar.querySelectorAll('button')).filter(function(x){return x.offsetParent}).map(function(x){return x.textContent.trim()||x.className})}})()`);
  check('r: a new todo opens chatless: notes at full height, bar has Chat, Add to today, Schedule event, calendar button, maximize; no model picker, splitter, tabs or chat', cg.nochat && cg.bodyFrac > 0.8 && cg.chatBtn && cg.today && cg.cal && cg.max && cg.texts.indexOf('Schedule event') >= 0 && cg.texts.indexOf('Add to today') >= 0 && !cg.model && !cg.session && !cg.splitter && !cg.tabs && cg.barBelow, cg);
  await shot('73-todo-chatless-wide');
  check('r: the server has no chat post for it', ((await api('GET', 'todo/' + tr.id + '/well')).chats || []).length === 0);
  await clickText('.bp-when-btn', 'Add to today'); await settle(700);
  bs = await btnState();
  check('r: Add to today works chatless (pressed, task today on the server)', bs['Add to today'].on && ((await cal(TODAY, TODAY)).days[TODAY].items.some((i) => i.id === tr.id && i.kind === 'task')), bs);
  await clickText('.bp-when-btn', 'Add to today'); await settle(600);
  await clickText('.bp-when-btn', 'Schedule event'); await waitFor(q('.bp-cal-form'), 'chatless form');
  check('r: Schedule event opens its form chatless', await vis('.bp-cal-form'));
  await key('Escape', 'Escape'); await settle(300);
  await click('.td-solo-keys .bp-fold-cal'); await waitFor(q('.bp-cal-cell'), 'calendar from chatless todo', 8000);
  check('r: the calendar button opens the Calendar scoped to the todo', await vis('.bp-cal-cell'));
  await openTodo(tr.id); await settle(400);
  await click('.td-solo-keys .td-max-btn'); await settle(400);
  check('r: maximize (⤢) works chatless: the notes fill the tab, the bar stays with a shrink button', (await ev(`document.getElementById('bp-app').classList.contains('bp-max')`)) && (await vis('.td-solo-keys')) && /⤡/.test(await txt('.td-solo-keys .td-max-btn')), await txt('.td-solo-keys .td-max-btn'));
  await shot('74-todo-chatless-max');
  await click('.td-solo-keys .td-max-btn'); await settle(300);
  check('r: and shrinks back', !(await ev(`document.getElementById('bp-app').classList.contains('bp-max')`)));
  // the bare-letter keys: t / b reorder, nothing throws (x and a close / archive: tried on throwaway todos below)
  const errs0 = errors.length;
  await ev(`document.activeElement && document.activeElement.blur && document.activeElement.blur()`);
  await key('t', 'KeyT', 't'); await settle(500); await key('b', 'KeyB', 'b'); await settle(500);
  check('r: bare keys t and b on a chatless todo do not throw, the pane stays chatless', errors.length === errs0 && (await vis('.td-split.no-chat')), errors.slice(errs0));
  // Ctrl+Down (switch to the AI pane) on a chatless todo reveals the chat
  await ev(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',ctrlKey:true,bubbles:true}))`); await settle(500);
  check('r: Ctrl+Down on a chatless todo adds the chat half (focus in its box)', (await vis('.td-session')) && !(await vis('.td-split.no-chat')) && (await ev(`document.activeElement===document.querySelector('.chat-input textarea')`)));
  // press Chat on a fresh one
  const tc = await api('POST', 'todo', { title: 'Press Chat', status: 'publish' });
  await openTodo(tc.id); await settle(300);
  await ev(`localStorage.setItem('bp_td_split_mode','body')`); // a collapsed AI half before: Chat must still show it
  await clickText('.td-chat-btn', 'Chat'); await settle(700);
  const ag = await ev(`(function(){var vis=function(s){var e=document.querySelector(s);return !!(e&&e.offsetParent&&e.getBoundingClientRect().width>0)};return {nochat:document.querySelector('.td-split').classList.contains('no-chat'),session:vis('.td-session'),model:vis('.chat-model'),input:document.activeElement===document.querySelector('.chat-input textarea'),chatBtn:!!document.querySelector('.td-chat-btn'),solo:!!document.querySelector('.td-solo-keys'),cal:vis('.chat-keys .bp-fold-cal'),when:vis('.chat-keys .bp-when-btn'),max:vis('.chat-keys .td-max-btn'),acts:document.querySelectorAll('#bp-chat-acts button').length,splitter:vis('.td-splitter')}})()`);
  check('r: pressing Chat adds the chat half: model picker, focus in the chat box, the same bar (calendar, when buttons, maximize), no Chat button, splitter back', !ag.nochat && ag.session && ag.model && ag.input && !ag.chatBtn && !ag.solo && ag.cal && ag.when && ag.max && ag.acts === 2 && ag.splitter, ag);
  await shot('75-todo-after-chat');
  check('r: pressing Chat created nothing on the server', ((await api('GET', 'todo/' + tc.id + '/well')).chats || []).length === 0);
  await ev(`localStorage.removeItem('bp_td_split_mode')`);
  await openTodo(tc.id); await settle(400);
  check('r: reopening the unasked todo is chatless again', await vis('.td-split.no-chat'));
  // a todo that gained a chat elsewhere (a scheduled job asked in it): the open pane adds the half on the change poll, notes untouched
  await ev(`(function(){var b=document.getElementById('bp-todo-body');b.focus();})()`); await typeText('typed while chat appears'); await settle(300);
  seedChat(tc.id, 'Asked by a job');
  await api('POST', 'todo', { title: 'Bump the revision', status: 'publish' }); // any write moves the member's revision, which the recents poll reports
  await pollTick(); await waitFor(q('.td-split:not(.no-chat) .chat-input'), 'chat half after poll', 45000);
  const pg = await ev(`(function(){return {notes:document.getElementById('bp-todo-body').innerText,msgs:document.querySelectorAll('.chatlog .msg').length,reloaded:!!window.__e2eMark}})()`);
  check('r: the open chatless todo gains the chat half on the poll, no reload, notes typed meanwhile intact, the seeded exchange shown', /typed while chat appears/.test(pg.notes) && pg.msgs >= 2, pg);
  await shot('76-todo-gained-chat');
  // a todo that has a chat opens with the chat half as before
  seedChat(tr.id, 'Has a chat');
  await openTodo(tr.id); await settle(400);
  check('r: a todo with a chat post opens with the chat half (picker, no Chat button, no chatless class)', (await vis('.chat-input textarea')) && (await vis('.chat-model')) && !(await vis('.td-chat-btn')) && !(await vis('.td-split.no-chat')));
  // x and a (close / archive) on chatless throwaways: no exception
  const tx = await api('POST', 'todo', { title: 'Throwaway a', status: 'publish' });
  await openTodo(tx.id); await settle(300);
  const errs1 = errors.length;
  await ev(`document.activeElement && document.activeElement.blur && document.activeElement.blur()`);
  await key('a', 'KeyA', 'a'); await settle(1200);
  check('r: bare key a (archive) on a chatless todo works and does not throw', errors.length === errs1 && (await api('GET', 'todo/' + tx.id + '/well')).todo.status === 'bp_archived', errors.slice(errs1));
  // narrow
  const tn = await api('POST', 'todo', { title: 'Narrow chatless', status: 'publish' });
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 760, deviceScaleFactor: 2, mobile: true });
  await api('POST', 'view', { type: 'todo', id: tn.id }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.td-solo-keys'), 'narrow chatless', 12000); await settle(1000);
  const ng2 = await ev(`(function(){var bar=document.querySelector('.td-solo-keys'),r=bar.getBoundingClientRect(),kids=[].slice.call(bar.children).filter(function(k){return k.offsetParent&&k.getBoundingClientRect().width>0});var vis=function(s){var e=document.querySelector(s);return !!(e&&e.offsetParent&&e.getBoundingClientRect().width>0)};return {tabs:vis('.td-tab'),chat:vis('.td-chat-btn'),fits:bar.scrollWidth<=bar.clientWidth+1&&r.right<=innerWidth,n:kids.length,session:vis('.td-session'),body:vis('#bp-todo-body')}})()`);
  check('r: narrow chatless: no ToDo|AI tabs, notes shown, the bar (Chat first) fits the width', !ng2.tabs && ng2.chat && ng2.fits && ng2.body && !ng2.session, ng2);
  await shot('77-todo-chatless-phone');
  await clickText('.td-chat-btn', 'Chat'); await settle(700);
  const ng3 = await ev(`(function(){var vis=function(s){var e=document.querySelector(s);return !!(e&&e.offsetParent&&e.getBoundingClientRect().width>0)};return {tabs:vis('.td-tab.ai'),aiActive:!!document.querySelector('.td-tab.ai.active'),session:vis('.td-session'),input:document.activeElement===document.querySelector('.chat-input textarea')}})()`);
  check('r: narrow: Chat makes the AI tab appear, selected, chat box focused', ng3.tabs && ng3.aiActive && ng3.session && ng3.input, ng3);
  await shot('78-todo-after-chat-phone');
  await send('Emulation.clearDeviceMetricsOverride');

  // The steps of a project (unified task, part 3): the pane lists the child tasks of the project's task. Add in the box, a step added
  // elsewhere (a session, mam-task) arrives, fold, finish with the box, "Done" shows the closed ones.
  } // partA: steps ... t follow (they use nothing of the above)
  if (!enter('steps')) break run;
  seedProject(); // phase l did it in a full run
  const sroot = (await api('GET', 'projects/steps?project=work/app')).root.id;
  await api('POST', 'view', { type: 'project', id: -sroot }); await send('Page.navigate', { url: BASE + '/app/' });
  if (await waitFor(q('#bp-psteps'), 'the steps pane of a project', 12000)) {
    await settle(500);
    await clickText('button', '\u25B2 Task'); await settle(400); // the pane opens on the session side; show the steps
    await shot('79-project-steps-empty');
    check('s: an empty project says so', /No open steps/.test(await txt('.psteps-empty')) && await visf('.psteps-empty'), [await txt('.psteps-empty'), await ev(`document.querySelectorAll('#bp-psteps').length`), await ev(`${q('.psteps-empty')}.hidden`)]);
    await ev(`${q('.psteps-add')}.focus()`); await typeText('first step'); await key('Enter', 'Enter', '\r');
    await waitFor(`${q('.pstep-title')} && ${q('.pstep-title')}.textContent === 'first step'`, 'the added step shows');
    const s1 = (await api('GET', 'projects/steps?project=work/app')).steps[0];
    check('s: Enter in the box adds a step, the box is empty again and keeps the focus', s1 && s1.title === 'first step' && await ev(`${q('.psteps-add')}.value === '' && document.activeElement === ${q('.psteps-add')}`), s1);
    await api('POST', 'projects/steps', { project: 'work/app', title: 'a part', under: s1.id });
    await api('POST', 'projects/steps', { project: 'work/app', title: 'second step', prompt: true });
    await ev(`(function(){var n=${q('.pstep')};n._kept=1})()`);
    await pollTick(); await waitFor(`document.querySelectorAll('#bp-psteps > .pstep').length === 2`, 'a step added elsewhere arrives by itself', 45000);
    check('s: the list is updated in place (the first row is the same element) and the part is folded', await ev(`${q('.pstep')}._kept === 1 && ${q('.pstep-kids')}.hidden === true && ${q('.pstep-fold')}.textContent === '▸'`));
    await click('.pstep-fold'); await settle(200);
    check('s: the arrow unfolds the steps inside', await ev(`!${q('.pstep-kids')}.hidden && ${q('.pstep-kids .pstep-title')}.textContent === 'a part'`));
    check('s: a prompt step is marked', await ev(`document.querySelectorAll('#bp-psteps > .pstep')[1].classList.contains('is-prompt')`));
    await shot('80-project-steps');
    await click('.pstep-kids .pstep-box');
    await waitFor(`${q('.pstep-kids')}.hidden === true && ${q('.pstep-fold')}.textContent === ''`, 'a finished step leaves the open list');
    check('s: ticking the box finishes the step in the app', (await api('GET', 'projects/steps?project=work/app&all=1')).steps[0].children[0].state === 'done');
    await clickText('.bp-steps-fin', 'show 1 finished'); // the heading's link (it was the bar's Done button)
    await waitFor(`${q('.pstep-fold')}.textContent !== ''`, 'the finished steps show');
    await click('.pstep-fold'); await settle(200);
    check('s: show 1 finished shows the finished step, struck through, its box ticked', await ev(`${q('.pstep-kids .pstep')}.classList.contains('is-closed') && ${q('.pstep-kids .pstep-box')}.checked`));
    await shot('81-project-steps-done');
    await click('.pstep-title');
    check('s: the title opens the step as a task', await waitFor(q('.bp-when-btn'), 'the task view of a step', 8000));
  }
  // This throwaway server has no workspaces: the project view's own calls for a host, a sandbox and GitHub issues are refused here.
  for (let i = errors.length - 1; i >= 0; i--) if (/^\[steps\] log: Failed to load resource: the server responded with a status of 40[34]/.test(errors[i])) errors.splice(i, 1);
  // Carry forward, "Today" and the journal day's tasks (unified task, part 3): a task of yesterday with carry on shows under "Carried forward"
  // on today's page, "Stop carrying" removes it at once and the task then reads as backlog; the carry button toggles in the task view.
  if (!enter('carry')) break run;
  const YEST = ymd(plus(-1));
  const mkTask = async (title, date) => (await api('POST', 'calendar/task', { title, date })).id;
  const cTask = await mkTask('Carried task', YEST), oTask = await mkTask('Plain old task', ymd(plus(-2))), tTask = await mkTask('Do on today', TODAY);
  await api('POST', `todo/${cTask}/carry`, { carry: true });
  const evId = (await api('POST', 'calendar/event', { title: 'Team call', date: TODAY, start: '23:00', end: '23:30' })).id;
  const stOf = async (id) => (await api('GET', `todo/${id}/well`)).todo.state;
  check('c: state over the api: carried = in_progress, not carried = backlog, today = in_progress, no day = new', await stOf(cTask) === 'in_progress' && await stOf(oTask) === 'backlog' && await stOf(tTask) === 'in_progress', [await stOf(cTask), await stOf(oTask), await stOf(tTask)]);
  await api('POST', 'view', { type: 'journal', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' });
  await waitFor(q('.bp-daytask'), 'the journal day lists its tasks', 12000); await settle(500);
  const dayRows = () => ev(`(function(){var o={};[].slice.call(document.querySelectorAll('.bp-daytasks-list')).forEach(function(l,k){o[k]=[].slice.call(l.children).map(function(r){return r._t.textContent+(r._cb.hidden?'':(r._cb.checked?' [x]':' [ ]'))+(r._tm.hidden?'':' @'+r._tm.textContent)+(r._st.hidden?'':' <'+r._st.textContent+'>')})});o.head=document.querySelector('.bp-daytasks-head').hidden?'':document.querySelector('.bp-daytasks-head').textContent;return JSON.stringify(o)})()`);
  const rows0 = JSON.parse(await dayRows());
  check('c: today lists its own tasks and the event time, then the group "Carried forward" with Stop carrying', rows0[0].includes('Do on today [ ]') && rows0[0].some((x) => /^Team call @23:00.23:30/.test(x)) && rows0.head === 'Carried forward' && rows0[1].length === 1 && rows0[1][0] === 'Carried task [ ] <Stop carrying>', rows0);
  check('c: a carried task shows its own day, the one that is not carried is not listed', await ev(`${q('.bp-daytask-from')} && ${q('.bp-daytasks-list:last-child .bp-daytask-from')}.textContent === ${JSON.stringify(label(plus(-1)))}`) && !JSON.stringify(rows0).includes('Plain old task'), rows0);
  await ev(`(function(){var r=${q('.bp-daytasks-list .bp-daytask')};r._kept=1})()`);
  await shot('82-journal-day-tasks');
  check('c: the wording is "Today", not "Due today", on the New task form', await (async () => { await click('#bp-newtodo'); await waitFor(q('.bp-newtodo-today'), 'new task form'); const t = await txt('.bp-newtodo-today'); await key('Escape', 'Escape'); await settle(300); return t === 'Today'; })());
  await click('.bp-daytask-stop:not([hidden])'); // Stop carrying
  await waitFor(`!document.querySelector('.bp-daytask-stop') || document.querySelector('.bp-daytasks-head').hidden`, 'the carried task leaves the group');
  const rows1 = JSON.parse(await dayRows());
  check('c: Stop carrying removes it from the group at once, the group heading goes, the other rows stay the same elements', rows1[1].length === 0 && rows1.head === '' && await ev(`${q('.bp-daytasks-list .bp-daytask')}._kept === 1`), rows1);
  check('c: the api then reports the state backlog and carry off, the stored day is unchanged', await stOf(cTask) === 'backlog' && (await api('GET', `todo/${cTask}/well`)).todo.when.date === YEST && (await api('GET', `todo/${cTask}/well`)).todo.when.carry === false);
  check('c: it is still on its own day in the calendar', ((await cal(YEST, YEST)).days[YEST].items.filter((i) => i.id === cTask)[0] || {}).state === 'backlog');
  // a past day shows its own tasks, done or not, and no carried group
  await ev(`(function(){var b=[].slice.call(document.querySelectorAll('.bp-navbtn')).filter(function(x){return x.textContent==='\\u2039'})[0];b.click()})()`);
  await waitFor(`${q('.bp-daytasks-list')} && [].slice.call(document.querySelectorAll('.bp-daytask-title')).some(function(t){return t.textContent==='Carried task'})`, 'yesterday lists its task');
  check('c: yesterday lists its own task and has no carried group', await ev(`document.querySelector('.bp-daytasks-head').hidden === true`) && JSON.parse(await dayRows())[0].includes('Carried task [ ]'), await dayRows());
  await shot('83-journal-past-day-tasks');
  // the task view: the carry button
  const vTask = await mkTask('Carry toggle', YEST), nTask = (await api('POST', 'todo', { title: 'No day', status: 'publish' })).id;
  await openTodo(vTask);
  let cbs = await btnState();
  check('c: the task view has "Carry forward" (task with a day, off) and the "Add to today" button', cbs['Carry forward'] && cbs['Carry forward'].vis && cbs['Carry forward'].pressed === 'false' && !cbs['Carry forward'].on && !!cbs['Add to today'], cbs);
  await click('.bp-carry-btn'); await waitFor(`${q('.bp-carry-btn')}.getAttribute('aria-pressed') === 'true'`, 'carry on');
  check('c: one click turns carry on (pressed, saved, state in progress), no dialog', (await api('GET', `todo/${vTask}/well`)).todo.when.carry === true && await stOf(vTask) === 'in_progress' && !(await ev(`!!document.querySelector('.bp-modal-ov')`)));
  await waitFor(`${q('.bp-state-chip')}.textContent === 'In progress'`, 'the chip follows the carry'); // the top line's chip reads the state the server computes
  check('c: the state chip in the top line follows: Backlog before, In progress after carry on', await ev(`${q('.bp-state-chip')}.getAttribute('data-state') === 'in_progress'`));
  await shot('84-task-carry-on');
  await click('.bp-carry-btn'); await waitFor(`${q('.bp-carry-btn')}.getAttribute('aria-pressed') === 'false'`, 'carry off');
  check('c: a second click turns it off again', (await api('GET', `todo/${vTask}/well`)).todo.when.carry === false && await stOf(vTask) === 'backlog');
  await openTodo(nTask); cbs = await btnState();
  check('c: a task without a day has no carry button', !(cbs['Carry forward'] && cbs['Carry forward'].vis), cbs);
  await openTodo(evId); cbs = await btnState();
  check('c: an event has no carry button', !(cbs['Carry forward'] && cbs['Carry forward'].vis), cbs);
  // The left bar lists the tasks by state (unified task, part 3): GET todo/states and the TASKS section. Groups with their counts, folding
  // remembered across a reload, a click opens the task or the project, "Done and archived", and the two old <select> pickers are gone.
  if (!enter('sidebar')) break run;
  await send('Emulation.clearDeviceMetricsOverride');
  const mkNew = async (title) => (await api('POST', 'todo', { title, status: 'publish' })).id;
  const sNew = await mkNew('Side new task'), sPlan = await mkTask('Side planned task', ymd(plus(1))), sToday = await mkTask('Side today task', TODAY), sBack = await mkTask('Side backlog task', ymd(plus(-1)));
  const sDone = await mkTask('Side finished task', TODAY); await api('POST', 'todo/' + sDone + '/close', {});
  const stNow = await api('GET', 'todo/states?closed=1');
  const inGroup = (st, t) => ((stNow.groups[st] || []).find((r) => r.id === t) || {}).state === st;
  check('sb: the route puts one task of each kind in its group, and the finished one under done', inGroup('new', sNew) && inGroup('planned', sPlan) && inGroup('in_progress', sToday) && inGroup('backlog', sBack) && inGroup('done', sDone), stNow.groups);
  // work/app sits under the directory task "Work" (the tree gives every folder its path: lib/treePaths.js chainFor)
  const workDir = (await api('GET', 'todo/tree?parent=0')).rows.find((r) => r.title === 'Work');
  const appRow = workDir && (await api('GET', 'todo/tree?parent=' + workDir.id)).rows.find((r) => r.folder === 'work/app');
  check('sb: the project work/app is a task with a folder, under the directory task "Work"', !!appRow && appRow.title === 'Work App' && !workDir.folder, [workDir, appRow]);
  // The left bar's TASKS section in Tree mode (owner 2026-12-21: RECENT and TASKS are one section with a switch Recent | Tree): the top-level
  // open tasks in the server's order with the one task icon, a planned row's short day, the folder mark, in-place updates, a click opens.
  await ev(`(function(){localStorage.setItem('bp_ltasks_mode','tree');localStorage.removeItem('bp_ltree_open')})()`);
  await api('POST', 'view', { type: 'journal', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' });
  await waitFor(`${q('#bp-ltree .bp-lt-row')}`, 'the tasks tree', 12000); await settle(600);
  const sbDump = () => ev(`JSON.stringify([].slice.call(document.querySelectorAll('#bp-ltree .bp-lt-row')).filter(function(r){return r._task}).map(function(r){var i=r.querySelector('.bp-ti');return r.querySelector('.bp-lt-title').textContent+'|'+r.querySelector('.bp-lt-n').textContent+'|'+i.getAttribute('data-shape')+(i.getAttribute('data-files')==='1'?'+files':'')}))`);
  let sb = JSON.parse(await sbDump());
  const topTitles = (await api('GET', 'todo/tree?parent=0')).rows.map((r) => r.title);
  check('sb: Tree lists the top-level open tasks in the server\'s order', JSON.stringify(sb.map((r) => r.split('|')[0])) === JSON.stringify(topTitles), [sb, topTitles]);
  const dayOf = (n) => ymd(plus(n)).slice(5, 7) + '/' + ymd(plus(n)).slice(8, 10);
  check('sb: a planned row shows its day short with the planned shape; an in-progress row shows none, with its own shape', sb.includes('Side planned task|' + dayOf(1) + '|diamond') && sb.includes('Side today task||play') && sb.includes('Side new task||ring') && sb.includes('Side backlog task|' + dayOf(-1) + '|pause'), sb);
  await ev(`[].filter.call(document.querySelectorAll('#bp-ltree .bp-lt-row'),function(r){return r._task&&r._task.title==='Work'})[0].querySelector('.bp-lt-car').click()`);
  await waitFor(`[].some.call(document.querySelectorAll('#bp-ltree .bp-lt-row'),function(r){return r._task&&r._task.folder==='work/app'})`, 'work/app under "work"', 5000);
  const sbOpen = JSON.parse(await sbDump());
  check('sb: the task with a folder carries the "has files" mark, a plain task (and the directory task above it) does not', sbOpen.some((r) => /^Work App\|[^|]*\|\w+\+files$/.test(r)) && !sbOpen.some((r) => /^(Side today task|Work)\|.*\+files/.test(r)), sbOpen);
  check('sb: the two old pickers and the groups by state are gone', await ev(`!document.getElementById('bp-todo-select') && !document.getElementById('bp-arch-select') && !document.getElementById('bp-todos') && !document.getElementById('bp-archived') && !document.querySelector('.bp-tg')`));
  await shot('85-sidebar-desktop');
  // in place: a row element survives a refresh of the list, a new task arrives
  await ev(`(function(){var r=[].slice.call(document.querySelectorAll('#bp-ltree .bp-lt-row')).filter(function(x){return x._task&&x._task.title==='Side today task'})[0];r._kept=1})()`);
  const sLate = await mkTask('Side late arrival', TODAY);
  await pollTick(); await waitFor(`[].slice.call(document.querySelectorAll('#bp-ltree .bp-lt-title')).some(function(t){return t.textContent==='Side late arrival'})`, 'a task made elsewhere shows in the tree by itself', 20000);
  check('sb: a task made elsewhere arrives and the other rows are the same elements (updated in place)', await ev(`[].slice.call(document.querySelectorAll('#bp-ltree .bp-lt-row')).filter(function(x){return x._task&&x._task.title==='Side today task'})[0]._kept === 1`));
  // a click opens the task
  await ev(`(function(){var r=[].slice.call(document.querySelectorAll('#bp-ltree .bp-lt-row')).filter(function(x){return x._task&&x._task.title==='Side today task'})[0];r.click()})()`);
  check('sb: a click on a row opens the task view', await waitFor(q('.bp-when-btn'), 'the task view', 8000) && await ev(`document.getElementById('bp-top-title').innerText.indexOf('Side today task') >= 0 || !!document.getElementById('bp-todo-body')`));
  check('sb: the open task\'s row is highlighted', await ev(`[].slice.call(document.querySelectorAll('#bp-ltree .bp-lt-row.sel')).map(function(x){return x.querySelector('.bp-lt-title').textContent}).join()`) === 'Side today task');
  // the task with a folder
  await ev(`(function(){var r=[].slice.call(document.querySelectorAll('#bp-ltree .bp-lt-row')).filter(function(x){return x._task&&x._task.folder==='work/app'})[0];r.click()})()`);
  check('sb: the row of the task with a folder opens its view with the session half', await waitFor(`${q('.bp-proj-pane')}||${q('#bp-psteps')}||${q('.bp-ptabs')}||${q('.td-sessbar')}`, 'the project view', 12000) && await ev(`!!document.querySelector('#bp-ltree .bp-lt-row.sel .bp-ti[data-files="1"]')`));
  await shot('86-sidebar-project-open');
  // the end link: All tasks with Finished and Archived
  await click('.bp-lt-end'); await waitFor(q('#bp-at .bp-at-row'), 'All tasks with the closed filters', 8000);
  check('sb: "Show finished and archived" opens All tasks with those two filters on and lists the finished task', await ev(`[].slice.call(document.querySelectorAll('.bp-at-chip.on')).map(function(c){return c.getAttribute('data-filter')}).sort().join()`) === 'archived,finished' && await waitFor(`[].slice.call(document.querySelectorAll('#bp-at .bp-at-title')).some(function(t){return t.textContent==='Side finished task'})`, 'the finished task in All tasks', 6000));
  await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(`${q('#bp-ltree .bp-lt-row')}`, 'the tasks tree after reload', 12000); await settle(500);
  check('sb: the Tree mode is remembered after a reload', await ev(`!document.getElementById('bp-ltree').hidden && document.getElementById('bp-recents').hidden && document.querySelector('.bp-tsw-btn.on').getAttribute('data-mode')==='tree'`));
  // phone width: the bar is the drawer
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 760, deviceScaleFactor: 2, mobile: true });
  await api('POST', 'view', { type: 'journal', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' });
  await waitFor(`${q('#bp-ltree .bp-lt-row')}`, 'the tasks tree on the phone', 12000); await settle(600);
  await click('#bp-menu'); await settle(600);
  const ph = await ev(`(function(){var l=document.querySelector('.bp-left'),t=document.getElementById('bp-tasks'),r=l.getBoundingClientRect(),rows=[].slice.call(t.querySelectorAll('.bp-lt-row')).filter(function(x){return x.offsetParent});var over=rows.filter(function(x){var b=x.getBoundingClientRect();return b.right>r.right+1||x.scrollWidth>x.clientWidth+1&&false});return {open:document.querySelector('.bp-main').classList.contains('drawer-open'),left:Math.round(r.left),w:Math.round(r.width),rows:rows.length,over:over.length,sw:l.scrollWidth,cw:l.clientWidth,scrolls:l.scrollHeight>l.clientHeight}})()`);
  check('sb: phone: the drawer shows the list, no row is wider than the bar, no sideways scroll', ph.open && ph.rows > 0 && ph.over === 0 && ph.sw <= ph.cw + 1, ph);
  await shot('88-sidebar-phone');
  await ev(`(function(){var t=document.getElementById('bp-tasks');t.scrollIntoView({block:'start'})})()`); await settle(300);
  await shot('89-sidebar-phone-scrolled');
  const prow = await ev(`(function(){var r=[].slice.call(document.querySelectorAll('#bp-ltree .bp-lt-row')).filter(function(x){return x.offsetParent&&x._task&&!x._task.folder})[0];r.click();return r._task.id})()`);
  await waitFor(q('.bp-when-btn') + '||' + q('#bp-todo-body'), 'a task opened from the phone drawer', 8000);
  check('sb: phone: a click on a row opens the task and closes the drawer', await ev(`!document.querySelector('.bp-main').classList.contains('drawer-open')`));
  await send('Emulation.clearDeviceMetricsOverride');
  // (opening the project from the list calls the same workspace routes the steps phase does)
  for (let i = errors.length - 1; i >= 0; i--) if (/^\[sidebar\] log: Failed to load resource: the server responded with a status of 40[34]/.test(errors[i])) errors.splice(i, 1);
  // ---- taskview: a task lists its steps (child tasks), a child shows its parent, one + next to Ask with a caret menu
  if (!enter('taskview')) break run;
  await send('Emulation.clearDeviceMetricsOverride');
  const tvp = await api('POST', 'todo', { title: 'TV parent', status: 'publish' });
  await openTodo(tvp.id);
  await waitFor(q('.bp-steps-sec .psteps-add'), 'steps section', 8000);
  check('taskview: a task view shows the Steps section with its add box', (await txt('.bp-steps-sec .bp-steps-h')) === 'Steps' && await visf('.bp-steps-sec .psteps-add'));
  check('taskview: an empty list is only the add box (no sentence, no send button)', !(await vis('.bp-steps-sec .psteps-empty')) && !(await visf('.bp-steps-sec .psteps')) && !(await ev(`!!document.querySelector('.bp-steps-sec .pstep-send')`)));
  check('taskview: a task without a parent shows no parent line', !(await ev(`!!document.querySelector('.bp-todo-parent')`)));
  await ev(`${q('.bp-steps-sec .psteps-add')}.focus()`); await typeText('First child'); await key('Enter', 'Enter');
  await waitFor(q('.bp-steps-sec .pstep'), 'a child row', 6000);
  const kidsA = await api('GET', 'todo/' + tvp.id + '/steps');
  check('taskview: Enter in the box adds a child task', kidsA.steps.length === 1 && kidsA.steps[0].title === 'First child' && (await txt('.bp-steps-sec .pstep-title')) === 'First child', kidsA);
  const kid2 = await api('POST', 'todo/' + tvp.id + '/steps', { title: 'Second child with a longer title to see how a row wraps' });
  await api('POST', 'todo/' + tvp.id + '/steps', { title: 'Inside the second', under: kid2.step.id });
  await openTodo(tvp.id); await waitFor(q('.bp-steps-sec .pstep'), 'rows after reload', 8000); await settle(500);
  await shot('90-taskview-steps');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 760, deviceScaleFactor: 2, mobile: true }); await settle(600);
  await shot('91-taskview-steps-phone');
  await send('Emulation.clearDeviceMetricsOverride'); await settle(400);
  await click('.bp-steps-sec .pstep-title'); await waitFor(q('.bp-todo-parent'), 'parent line', 8000); await settle(600);
  check('taskview: the child opens as a task and shows its parent line', (await txt('.bp-todo-parent')) === '↑ TV parent' && /First child/.test(await txt('#bp-top-title')), await txt('.bp-todo-parent'));
  check('taskview: the child also has its own Steps section', await visf('.bp-steps-sec .psteps-add'));
  await shot('92-child-parent-line');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 760, deviceScaleFactor: 2, mobile: true }); await settle(600);
  await shot('93-child-parent-line-phone');
  await send('Emulation.clearDeviceMetricsOverride'); await settle(400);
  await click('.bp-todo-parent'); await waitFor(`!${q('.bp-todo-parent')} && /TV parent/.test(document.getElementById('bp-top-title').textContent) && ${q('.bp-steps-sec .pstep')}`, 'parent opened', 8000); // with its steps: the check below reads them
  check('taskview: the parent line opens the parent', /TV parent/.test(await txt('#bp-top-title')) && await visf('.bp-steps-sec .pstep'), await txt('#bp-top-title'));
  // the top bar: Ask, New Task, the title and the gear (owner 2026-12-23: one button, no caret, no menu; ONE New Task dialog)
  const barFit = () => ev(`(function(){var out={},w=window.innerWidth,ids=[['ask','.bp-top .bp-ask'],['plus','#bp-newtodo'],['title','#bp-top-title'],['who','.bp-top .who']],rs=[];ids.forEach(function(p){var e=document.querySelector(p[1]);if(!e||!e.offsetParent)return;var r=e.getBoundingClientRect();out[p[0]]=[Math.round(r.left),Math.round(r.right)];rs.push([p[0],r])});var ok=rs.every(function(a){return a[1].left>=0&&a[1].right<=w+0.5});for(var i=0;i<rs.length;i++)for(var j=i+1;j<rs.length;j++)if(rs[i][1].left<rs[j][1].right-1&&rs[j][1].left<rs[i][1].right-1)ok=false;out.ok=ok;out.noScroll=document.documentElement.scrollWidth<=w;return out})()`);
  let bf = await barFit();
  check('taskview: desktop top bar: Ask, New Task, title and gear fit without overlap', bf.ok && bf.noScroll && bf.plus && bf.who, bf);
  check('taskview: New Task is right after Ask', await ev(`(function(){var a=document.querySelector('.bp-top .bp-ask'),p=document.getElementById('bp-newtodo');return !a||a.nextElementSibling===p})()`));
  check('taskview: the button reads New Task and has no caret', (await txt('#bp-newtodo')) === 'New Task' && !(await ev(`!!document.getElementById('bp-newmenu')||!!document.querySelector('.bp-plus-caret')`)), await txt('#bp-newtodo'));
  await shot('94-topbar-newtask');
  { // the one dialog: Title, Under (a parent task), When, Question and "Clone from a repository"; a clone's request is caught and stubbed, nothing is created
    const hid = (sel) => ev(`(function(){var e=document.querySelector(${JSON.stringify(sel)});return !e||!e.offsetParent})()`);
    await click('#bp-newtodo'); await waitFor(q('.bp-newtodo-m'), 'new task dialog');
    check('newtask: the dialog asks for Title, Under, When and Question', await ev(`(function(){var m=document.querySelector('.bp-newtodo-m');var labs=[].slice.call(m.querySelectorAll('.bp-np-lab')).filter(function(l){return l.offsetParent}).map(function(l){return l.textContent});return labs.join(',')})()`) === 'Title,Under,When,Question');
    check('newtask: Clone from a repository is a checkbox, unticked, its box hidden', (await ev(`document.querySelector('.bp-newtodo-m input[type=checkbox]').checked`)) === false && await hid('.bp-newtodo-m .bp-np-helper') && (await txt('.bp-newtodo-m .bp-ask-ok')) === 'Create task');
    check('newtask: the parent starts at the top level', (await txt('.bp-newtodo-m .bp-np-where')) === 'Top level', await txt('.bp-newtodo-m .bp-np-where'));
    const theme0 = await ev(`document.documentElement.getAttribute('data-bp-theme')`);
    await ev(`document.documentElement.setAttribute('data-bp-theme','bitpost')`); await shot('np-dark');
    await ev(`document.documentElement.setAttribute('data-bp-theme','periwinkle')`); await shot('np-light');
    await ev(`document.documentElement.setAttribute('data-bp-theme',${JSON.stringify(theme0 || 'bitpost')})`);
    await click('.bp-newtodo-m .bp-np-where'); await waitFor(q('.bp-at-pick .bp-at-pick-row'), 'parent picker');
    const pick = await ev(`(function(){var r=[].slice.call(document.querySelectorAll('.bp-at-pick .bp-at-pick-row'))[1];return r?r.querySelector('.bp-at-pick-t').textContent:null})()`);
    check('newtask: the parent picker lists the member\'s tasks by title', !!pick, pick);
    await ev(`[].slice.call(document.querySelectorAll('.bp-at-pick .bp-at-pick-row'))[1].click()`); await settle(200);
    check('newtask: the chosen parent shows by its title', (await txt('.bp-newtodo-m .bp-np-where')) === pick && !(await vis('.bp-at-pick')), await txt('.bp-newtodo-m .bp-np-where'));
    await ev(`document.querySelector('.bp-newtodo-m input[type=checkbox]').click()`); await settle(200);
    check('newtask: ticked, the clone box shows, When and Question hide, the button reads Clone', !(await hid('.bp-newtodo-m .bp-np-helper')) && await hid('.bp-newtodo-m .bp-newtodo-when') && await hid('.bp-newtodo-m .bp-newtodo-q') && (await txt('.bp-newtodo-m .bp-ask-ok')) === 'Clone', await txt('.bp-newtodo-m .bp-ask-ok'));
    await ev(`(function(){var u=document.querySelector('.bp-np-helper input.bp-ask-input');u.focus();u.value='https://github.com/octo/support-desk-chatbot.git';u.dispatchEvent(new Event('input',{bubbles:true}))})()`); await settle(200);
    const tSel = `[].slice.call(document.querySelectorAll('.bp-newtodo-m input.bp-ask-input')).filter(function(i){return i.placeholder==='Title'})[0]`;
    check('newtask: a clone pre-fills the title with the human form of the repository name', (await ev(`${tSel}.value`)) === 'Support Desk Chatbot', await ev(`${tSel}.value`));
    await ev(`document.documentElement.setAttribute('data-bp-theme','bitpost')`); await shot('np-clone-dark');
    await ev(`document.documentElement.setAttribute('data-bp-theme','periwinkle')`); await shot('np-clone-light');
    await ev(`document.documentElement.setAttribute('data-bp-theme',${JSON.stringify(theme0 || 'bitpost')})`);
    await ev(`window.__np=null;window.__fetch0=window.fetch;window.fetch=function(u,o){if(/projects\\/create/.test(String(u))){window.__np=JSON.parse(o.body);return Promise.resolve(new Response(JSON.stringify({code:'bp_test',message:'stubbed by the suite'}),{status:422,headers:{'Content-Type':'application/json'}}))}return window.__fetch0.apply(this,arguments)}`);
    await click('.bp-newtodo-m .bp-ask-ok'); await settle(500);
    const req = await ev(`window.__np`);
    await ev(`window.fetch=window.__fetch0`);
    check('newtask: a clone asks projects/create with the title, the parent task and the clone URL, no folder', !!req && req.name === 'Support Desk Chatbot' && Number(req.parent) > 0 && /support-desk-chatbot\.git$/.test(req.clone_url || '') && !('folder' in req), req);
    await ev(`document.querySelector('.bp-newtodo-m input[type=checkbox]').click()`); await settle(200);
    check('newtask: unticked again, When and Question are back', await hid('.bp-newtodo-m .bp-np-helper') && !(await hid('.bp-newtodo-m .bp-newtodo-when')) && !(await hid('.bp-newtodo-m .bp-newtodo-q')) && (await txt('.bp-newtodo-m .bp-ask-ok')) === 'Create task');
    await ev(`document.querySelectorAll('.bp-modal-ov').forEach(function(o){o.remove()})`);
    check('newtask: nothing was created by the stubbed request', !(await ev(`(async()=>{var r=await fetch('/api/bp/v1/todo?context=edit&per_page=100&search=Conference%20Direct',{credentials:'same-origin'});return (await r.json()).some(function(t){return /Support Desk/.test((t.title&&t.title.rendered)||t.title||'')})})()`)));
  }
  await click('#bp-newtodo'); await waitFor(q('.bp-newtodo-m'), 'new task dialog 2');
  check('taskview: New Task opens the New task dialog at once', (await txt('.bp-newtodo-m .bp-modal-title')) === 'New task', await txt('.bp-newtodo-m .bp-modal-title'));
  await ev(`${q('.bp-newtodo-m input[type=text]')}.focus()`); await typeText('Plus made this'); await click('.bp-newtodo-m .bp-ask-ok'); await settle(2500);
  const made = await ev(`(async()=>{var r=await fetch('/api/bp/v1/todo?context=edit&per_page=100&search=Plus%20made',{credentials:'same-origin'});return (await r.json()).length})()`);
  check('taskview: New Task created a task', made >= 1 && /Plus made this/.test(await txt('#bp-top-title')), await txt('#bp-top-title'));
  check('taskview: there is one New Task button and no New Project button', await ev(`(function(){var b=[].slice.call(document.querySelectorAll('button')).map(function(x){return x.textContent.trim()});return b.filter(function(t){return t==='New Task'}).length===1&&!b.some(function(t){return /^New Project$/i.test(t)})})()`));
  // phone width: the bar still fits
  await send('Emulation.setDeviceMetricsOverride', { width: 360, height: 700, deviceScaleFactor: 2, mobile: true }); await settle(800);
  bf = await barFit();
  check('taskview: phone top bar: Ask, New Task, title and gear fit without overlap', bf.ok && bf.noScroll && bf.plus && bf.who, bf);
  await shot('95-topbar-phone');
  await send('Emulation.clearDeviceMetricsOverride');
  // Finishing a task while its journal day is in view puts the day's STORED text into the editor: cleaned like every stored body
  // The server keeps journal HTML as sent, so a <style> and a <meta refresh> are in the answer.
  {
  const l8bad = '<style id="l8-style">body{outline:3px solid red}</style><meta http-equiv="refresh" content="86400;url=/l8-refresh">', l8day = await api('GET', 'today');
  await api('POST', 'journal/day/' + TODAY, { content: (l8day.content || '') + l8bad + '<p>L8 kept text</p>' });
  const l8id = (await api('GET', 'today')).id, l8t = await api('POST', 'todo', { title: 'L8 closing task', status: 'publish' });
  await api('POST', 'view', { type: 'journal', id: l8id }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-journal-body'), 'journal L8', 10000); await settle(900);
  await ev(`import(new URL('app/tasks.js',document.querySelector('script[type=module][src]').src).href).then(function(m){m.closeTodo(${l8t.id},true)})`); await settle(1200);
  const l8 = await ev(`(function(){var b=document.getElementById('bp-journal-body');return {text:b?b.textContent:'',inBody:b?b.querySelectorAll('style,meta').length:-1,inPage:document.querySelectorAll('#l8-style,meta[http-equiv]').length}})()`);
  const l8srv = (await api('GET', 'today')).content || '';
  check('taskview: finishing a task with its journal day in view shows the logged line and the kept text, and no <style> or <meta refresh> of the stored body reaches the page', /L8 closing task/.test(l8.text) && /L8 kept text/.test(l8.text) && l8.inBody === 0 && l8.inPage === 0 && l8srv.includes('l8-style'), { ...l8, stored: l8srv.includes('l8-style') });
  await api('POST', 'journal/day/' + TODAY, { content: l8srv.replace(l8bad, '') }); // the day goes on without the two tags
  }

  // ---- reorder: the steps list shows who added a step and when, opens notes, and moves a step by keys, mouse and filter rules
  if (!enter('reorder')) break run;
  {
  const rt = await api('POST', 'todo', { title: 'RO parent', status: 'publish' });
  const mkStep = async (title, f) => (await api('POST', 'todo/' + rt.id + '/steps', { title, ...(f || {}) })).step;
  const sA = await mkStep('Alpha from a session', { notes: 'Notes of alpha\nsecond line <b>not html</b>' }), sB = await mkStep('Bravo by hand'), sC = await mkStep('Charlie from a session'), sD = await mkStep('Delta by hand'), sE = await mkStep('Echo from a session with a very long title that cannot fit on one line of the list at any width a phone or a desktop pane could have, so it is cut, and then it goes on for quite a while longer than that, with more and more words, so that even a very wide desktop pane has to cut it at the end');
  runNode('node', [(process.env.SRC_DIR || E2E_DIR) + '/seed-steps.mjs'], { env: { ...process.env, ROOT: process.cwd(), MAM_SECRETS: '/dev/null', MAM_DB: E2E_DIR + '/data/t.sqlite', MARKS: JSON.stringify([[sA.id, '2026-12-18'], [sC.id, '2026-12-13'], [sE.id, '2026-12-11']]) }, encoding: 'utf8' });
  const names = async () => (await api('GET', 'todo/' + rt.id + '/steps')).steps.map((x) => x.title.split(' ')[0] + (x.children.length ? '[' + x.children.map((k) => k.title.split(' ')[0]).join(',') + ']' : ''));
  const domOrder = () => ev(`[].slice.call(document.querySelectorAll('.bp-steps-sec .psteps .pstep')).filter(function(n){return n.offsetParent}).map(function(n){return n.querySelector('.pstep-title').textContent.split(' ')[0]}).join(',')`);
  const reopen = async () => { await openTodo(rt.id); await waitFor(q('.bp-steps-sec .pstep'), 'ro rows', 8000); await settle(400); };
  const rowXY = (name, part) => ev(`(function(){var n=[].slice.call(document.querySelectorAll('.bp-steps-sec .pstep')).filter(function(x){return x.querySelector('.pstep-title').textContent.indexOf(${JSON.stringify(name)})===0})[0];if(!n)return null;var e=${JSON.stringify(part)}==='row'?n.querySelector('.pstep-line'):${JSON.stringify(part)}==='title'?n.querySelector('.pstep-title'):n.querySelector('.pstep-meta');var r=e.getBoundingClientRect();return {l:r.left,t:r.top,w:r.width,h:r.height}})()`);
  const mouse = (type, x, y) => send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'mouse' });
  const altKey = async (k) => { await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code: k, modifiers: 1, windowsVirtualKeyCode: { ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39 }[k] }); await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: k, modifiers: 1, windowsVirtualKeyCode: { ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39 }[k] }); await settle(450); };
  const selectRow = async (name) => { const m = await rowXY(name, 'meta'); await mouse('mousePressed', m.l + m.w / 2, m.t + m.h / 2); await mouse('mouseReleased', m.l + m.w / 2, m.t + m.h / 2); await settle(120); };
  await reopen();
  const meta = await ev(`[].slice.call(document.querySelectorAll('.bp-steps-sec .pstep')).map(function(n){return n.querySelector('.pstep-meta').textContent})`);
  const todayMD = (() => { const d = new Date(); return (d.getMonth() + 1) + '/' + d.getDate(); })();
  check('reorder: a session step shows "session · 12/18", a member step shows "you" and its day', meta[0] === '⏰ session · 12/18' && meta[2] === '⏰ session · 12/13' && meta[1] === 'you · ' + todayMD, meta);
  check('reorder: the title is one line with an ellipsis and the full title in its title attribute', await ev(`(function(){var t=document.querySelectorAll('.bp-steps-sec .pstep-title')[4];var cs=getComputedStyle(t);return cs.whiteSpace==='nowrap'&&cs.textOverflow==='ellipsis'&&t.scrollWidth>t.clientWidth&&t.title.length>100&&t.getBoundingClientRect().height<30})()`));
  check('reorder: the meta of a session step is in a warm colour, a member step is dim', await ev(`(function(){var a=document.querySelector('.bp-steps-sec .pstep-who.is-session'),b=document.querySelectorAll('.bp-steps-sec .pstep-who')[1];return a&&b&&getComputedStyle(a).color!==getComputedStyle(b).color})()`));
  await shot('97-steps-list');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 760, deviceScaleFactor: 2, mobile: true }); await settle(700);
  await shot('98-steps-list-phone');
  check('reorder: phone width: the meta shortens to the date (the clock stays in front of a session step) and no row overflows', await ev(`(function(){var n=document.querySelectorAll('.bp-steps-sec .pstep-line'),ok=true;[].forEach.call(n,function(l){if(l.scrollWidth>l.clientWidth+1)ok=false});var d=function(e){return getComputedStyle(e).display};var ses=document.querySelector('.bp-steps-sec .pstep-who.is-session');var you=document.querySelector('.bp-steps-sec .pstep-who:not(.is-session)');return ok&&!!ses&&d(ses)!=='none'&&d(ses.querySelector('.pstep-wi'))!=='none'&&ses.querySelector('.pstep-wi').textContent==='⏰'&&d(ses.querySelector('.pstep-wt'))==='none'&&(!you||d(you)==='none')&&/^\\d+\\/\\d+$/.test(document.querySelector('.bp-steps-sec .pstep-date').textContent.trim())})()`));
  await send('Emulation.clearDeviceMetricsOverride'); await settle(500);
  // notes: the triangle opens a dim text block (text only)
  check('reorder: only a step with notes has the triangle', await ev(`(function(){var f=document.querySelectorAll('.bp-steps-sec .pstep-fold');return !f[0].disabled&&f[1].disabled&&f[4].disabled})()`));
  await ev(`document.querySelector('.bp-steps-sec .pstep-fold').click()`); await waitFor(`${q('.bp-steps-sec .pstep-notes')}&&/Notes of alpha/.test(${q('.bp-steps-sec .pstep-notes')}.textContent)`, 'notes text');
  check('reorder: the notes show as text under the row, tags are not rendered', await ev(`(function(){var n=document.querySelector('.bp-steps-sec .pstep-notes');return !n.hidden&&n.textContent.indexOf('<b>not html</b>')>0&&!n.querySelector('b')})()`));
  await shot('99-steps-notes');
  await ev(`document.querySelector('.bp-steps-sec .pstep-fold').click()`);
  check('reorder: the triangle folds the notes again', await ev(`document.querySelector('.bp-steps-sec .pstep-notes').hidden`));
  // keyboard: select by click, Alt+Down, reload and see the order
  await selectRow('Bravo');
  check('reorder: a click selects the row (outline class) and focuses it', await ev(`document.querySelector('.pstep.is-sel .pstep-title').textContent.indexOf('Bravo')===0&&document.activeElement.classList.contains('pstep-line')`));
  await altKey('ArrowDown');
  check('reorder: Alt+Down moved the step on the screen at once', (await domOrder()) === 'Alpha,Charlie,Bravo,Delta,Echo', await domOrder());
  check('reorder: the selection follows the moved row', await ev(`document.querySelector('.pstep.is-sel .pstep-title').textContent.indexOf('Bravo')===0&&document.activeElement.parentNode===document.querySelector('.pstep.is-sel')`));
  await reopen();
  check('reorder: after a reload Alt+Down is kept (server order)', JSON.stringify(await names()) === JSON.stringify(['Alpha', 'Charlie', 'Bravo', 'Delta', 'Echo']) && (await domOrder()) === 'Alpha,Charlie,Bravo,Delta,Echo', await names());
  await selectRow('Bravo'); await altKey('ArrowUp'); await altKey('ArrowUp');
  check('reorder: Alt+Up twice, the first row stays first-most', (await domOrder()) === 'Bravo,Alpha,Charlie,Delta,Echo', await domOrder());
  // Alt+Right: last sub-step of the sibling above
  await selectRow('Charlie'); await altKey('ArrowRight');
  await reopen();
  check('reorder: Alt+Right makes it a sub-step of the row above (kept after a reload)', JSON.stringify(await names()) === JSON.stringify(['Bravo', 'Alpha[Charlie]', 'Delta', 'Echo']), await names());
  await ev(`[].slice.call(document.querySelectorAll('.bp-steps-sec .pstep')).filter(function(n){return n.querySelector('.pstep-title').textContent.indexOf('Alpha')===0})[0].querySelector('.pstep-fold').click()`); await settle(300);
  await selectRow('Charlie'); await altKey('ArrowLeft');
  await reopen();
  check('reorder: Alt+Left puts it back out, right after its former parent', JSON.stringify(await names()) === JSON.stringify(['Bravo', 'Alpha', 'Charlie', 'Delta', 'Echo']), await names());
  // Space and the add box: keys do not fire in an input
  await ev(`${q('.bp-steps-sec .psteps-add')}.focus()`); await altKey('ArrowDown');
  check('reorder: Alt+Down in the Add a step field moves nothing', JSON.stringify(await names()) === JSON.stringify(['Bravo', 'Alpha', 'Charlie', 'Delta', 'Echo']), await names());
  // the mouse: drag Echo before Bravo, then drag Delta onto the right half of Alpha (a sub-step)
  await ev(`document.body.focus()`);
  const drag = async (from, toName, where) => {
    const a = await rowXY(from, 'title'), b = await rowXY(toName, 'row'), t = await rowXY(toName, 'title');
    const x0 = a.l + 30, y0 = a.t + a.h / 2, x1 = where === 'into' ? t.l + t.w * 0.8 : t.l + 40, y1 = where === 'before' ? b.t + 3 : where === 'after' ? b.t + b.h - 3 : b.t + b.h / 2;
    await mouse('mouseMoved', x0, y0); await mouse('mousePressed', x0, y0);
    for (let i = 1; i <= 8; i++) { await mouse('mouseMoved', x0 + (x1 - x0) * i / 8, y0 + (y1 - y0) * i / 8); await sleep(20); }
    return { x1, y1 };
  };
  let d = await drag('Echo', 'Bravo', 'before');
  check('reorder: while dragging a line shows where it lands', await ev(`(function(){var l=document.querySelector('.psteps-dropline');return !!l&&!l.hidden&&!!document.querySelector('.psteps-ghost')&&document.querySelector('.pstep.dragging')!==null})()`));
  await shot('99b-steps-drag');
  await mouse('mouseReleased', d.x1, d.y1); await settle(500);
  check('reorder: dropping on the upper half of a row puts the step before it (and the page did not open the task)', (await domOrder()) === 'Echo,Bravo,Alpha,Charlie,Delta' && /RO parent/.test(await txt('#bp-top-title')), await domOrder());
  await reopen();
  check('reorder: the mouse move is kept after a reload', JSON.stringify(await names()) === JSON.stringify(['Echo', 'Bravo', 'Alpha', 'Charlie', 'Delta']), await names());
  d = await drag('Delta', 'Alpha', 'into');
  check('reorder: the right half of a row marks it as the new parent', await ev(`!!document.querySelector('.pstep-line.drop-into')`));
  await mouse('mouseReleased', d.x1, d.y1); await settle(500);
  await reopen();
  check('reorder: dropping on the right half of a row makes a sub-step of it', JSON.stringify(await names()) === JSON.stringify(['Echo', 'Bravo', 'Alpha[Delta]', 'Charlie']), await names());
  // a plain click with no movement still opens the task (a short tap behaves as before)
  const tt = await rowXY('Bravo', 'title');
  await mouse('mousePressed', tt.l + 20, tt.t + tt.h / 2); await mouse('mouseReleased', tt.l + 20, tt.t + tt.h / 2);
  await waitFor(`/Bravo/.test(document.getElementById('bp-top-title').textContent)`, 'the step opens as a task', 6000);
  check('reorder: a click on the title opens the step as before', /Bravo/.test(await txt('#bp-top-title')), await txt('#bp-top-title'));
  await reopen();
  // the filter: only session steps; the member's rows are hidden and nothing moves
  await ev(`${q('.psteps-ctl .psteps-link')}.click()`); await settle(300);
  check('reorder: "only session" hides the member steps', await ev(`[].slice.call(document.querySelectorAll('.bp-steps-sec .pstep')).filter(function(n){return n.offsetParent}).every(function(n){return n.querySelector('.pstep-who').classList.contains('is-session')})`) && (await domOrder()).indexOf('Bravo') < 0, await domOrder());
  check('reorder: the order menu says why moving is off', await ev(`/only in manual order|only in manual/i.test(document.querySelectorAll('.psteps-ctl .psteps-link')[1].title)||/manual order with the session filter off/.test(document.querySelectorAll('.psteps-ctl .psteps-link')[1].title)`));
  await shot('99c-steps-only-session');
  await selectRow('Echo'); const before = await domOrder(); await altKey('ArrowDown');
  const e1 = await rowXY('Echo', 'title'), a1 = await rowXY('Alpha', 'row');
  await mouse('mouseMoved', e1.l + 30, e1.t + e1.h / 2); await mouse('mousePressed', e1.l + 30, e1.t + e1.h / 2);
  for (let i = 1; i <= 6; i++) { await mouse('mouseMoved', e1.l + 30, e1.t + e1.h / 2 + (a1.t + a1.h - e1.t) * i / 6); await sleep(20); }
  const dragging = await ev(`!!document.querySelector('.psteps-ghost')`);
  await mouse('mouseReleased', e1.l + 30, a1.t + a1.h - 2); await settle(400);
  check('reorder: with the filter on Alt+arrows and dragging do nothing', !dragging && (await domOrder()) === before && JSON.stringify(await names()) === JSON.stringify(['Echo', 'Bravo', 'Alpha[Delta]', 'Charlie']), { dragging, dom: await domOrder() });
  await ev(`${q('.psteps-ctl .psteps-link')}.click()`); await settle(300);
  // the order menu: newest first sorts by the added day, manual restores
  await ev(`document.querySelectorAll('.psteps-ctl .psteps-link')[1].click()`); await settle(200);
  check('reorder: the order menu offers Manual order, Newest first, Oldest first', JSON.stringify(await ev(`[].slice.call(document.querySelectorAll('.psteps-menu .ptmenu-item')).map(function(b){return b.textContent.replace('✓ ','')})`)) === JSON.stringify(['Manual order', 'Newest first', 'Oldest first']));
  await shot('99d-steps-order-menu');
  await clickText('.psteps-menu .ptmenu-item', 'Oldest first'); await settle(300);
  check('reorder: oldest first puts the oldest day on top, and moving is off', (await domOrder()).split(',').slice(-1)[0] !== 'Echo' && (await domOrder()).indexOf('Echo') < (await domOrder()).indexOf('Alpha') && /oldest first/.test(await txt('.psteps-ctl .psteps-link:nth-of-type(2)')), await domOrder());
  await ev(`document.querySelectorAll('.psteps-ctl .psteps-link')[1].click()`); await settle(150); await clickText('.psteps-menu .ptmenu-item', '✓ Manual order').catch(() => {}); await clickText('.psteps-menu .ptmenu-item', 'Manual order'); await settle(300);
  check('reorder: back to manual order the list is as the server keeps it', (await domOrder()) === 'Echo,Bravo,Alpha,Charlie', await domOrder());
  }
  // ---- onetask: one view for a task, with or without a folder
  if (!enter('onetask')) break run;
  await send('Emulation.clearDeviceMetricsOverride');
  const otk = await api('POST', 'todo', { title: 'Spring newsletter', status: 'publish', content: '<p>Spring issue, out by 15 January. Eight pages, same layout as autumn.</p><p>Carla sends her interview notes this week.</p>' });
  const stepIds = [];
  for (const t of ['Write the lead article', 'Pick the photos', 'Send the proof to the printer', 'Old one', 'Old two', 'Old three']) stepIds.push((await api('POST', `todo/${otk.id}/steps`, { title: t })).step.id);
  for (const i of [3, 4, 5]) await api('POST', `todo/${otk.id}/steps/${stepIds[i]}`, { state: 'done' });
  await openTodo(otk.id); await waitFor(q('.bp-nofiles'), 'the bottom row of a task without files', 8000); await settle(700);
  await shot('oneview-1-nofiles-desktop');
  const nf = await ev(`(function(){var t=function(s){var e=document.querySelector(s);return e?e.textContent:null};var btn=[].map.call(document.querySelectorAll('button'),function(b){return b.textContent.trim()});return {text:t('.bp-nofiles-t'),term:t('.bp-nofiles-term'),att:t('.bp-nofiles-att'),chip:t('.bp-state-chip'),chat:t('.td-chat-btn'),fin:t('.bp-finish-main'),old:btn.filter(function(x){return /^(⤴ project|log and done|done|Done)$/.test(x)}),gear:!!document.querySelector('#bp-top-title .bp-top-name-gear'),notesFold:!!(document.querySelector('.bp-notes-fold')&&document.querySelector('.bp-notes-fold').offsetParent),bar:!!document.querySelector('.td-sessbar'),carry:!!(document.querySelector('.bp-carry-toggle')&&document.querySelector('.bp-carry-toggle').offsetParent)}})()`);
  check('onetask: a task without a folder ends in "This task has no files yet." with Open a terminal and Attach a file', nf.text === 'This task has no files yet.' && /Open a terminal$/.test(nf.term) && /Attach a file$/.test(nf.att) && await visf('.bp-nofiles-term') && await visf('.bp-nofiles-att'), nf);
  check('onetask: the top line has the state chip, Chat and one "✓ Finish task"; no "⤴ project", "log and done" or "done" button; no gear, no session bar', nf.chip === 'New' && nf.chat === 'Chat' && nf.fin === '✓ Finish task' && nf.old.length === 0 && !nf.gear && !nf.bar, nf);
  check('onetask: the notes are open as ever, with no fold link, and a task with no day has no carry switch', (await vis('#bp-todo-body')) && !nf.notesFold && !nf.carry, nf);
  check('onetask: the steps heading has "show 3 finished"; the bar has no Done button', (await txt('.bp-steps-fin')) === 'show 3 finished' && !(await ev(`!![].filter.call(document.querySelectorAll('.psteps-bar .ptodo-act'),function(b){return b.textContent==='Done'}).length`)));
  check('onetask: only the open steps are listed', (await ev(`document.querySelectorAll('.bp-steps-sec .pstep').length`)) === 3);
  await click('.bp-steps-fin'); await waitFor(`document.querySelectorAll('.bp-steps-sec .pstep').length === 6`, 'finished steps listed', 5000);
  check('onetask: the link turns into "hide finished" and the finished steps are listed, struck through', (await txt('.bp-steps-fin')) === 'hide finished' && (await ev(`document.querySelectorAll('.bp-steps-sec .pstep.is-closed').length`)) === 3);
  await click('.bp-steps-fin'); await waitFor(`document.querySelectorAll('.bp-steps-sec .pstep').length === 3`, 'finished steps hidden again', 5000);
  check('onetask: "show 3 finished" is back', (await txt('.bp-steps-fin')) === 'show 3 finished');
  check('onetask: the links panel does not list the children (the steps list is the one place)', !(await ev(`/children/.test(document.querySelector('.bp-links')?document.querySelector('.bp-links').textContent:'')`)));
  await click('.bp-finish-more'); await waitFor(q('.bp-finish-menu'), 'the finish menu', 3000);
  const fm = await ev(`[].map.call(document.querySelectorAll('.bp-finish-menu .ptmenu-item'),function(b){return b.textContent})`);
  await shot('oneview-1b-finish-menu');
  check('onetask: the caret next to "✓ Finish task" opens a menu with "Archive, no journal line" and "Delete task"', JSON.stringify(fm) === JSON.stringify(['Archive, no journal line', 'Delete task']), fm);
  await key('Escape', 'Escape'); await settle(200);
  check('onetask: Escape closes the finish menu', !(await ev(`!!document.querySelector('.bp-finish-menu')`)));
  { // "✓ Finish task" writes the task as one line into today's journal, shown in the Today box at once, and stays on the task (owner 2026-12-23)
    const ft = await api('POST', 'todo', { title: 'Finish logs me', status: 'publish' });
    await openTodo(ft.id); await click('.bp-finish-main');
    const inToday = `(((document.getElementById('bp-today')||{}).innerText||'').match(/Finish logs me\\. link/g)||[]).length`;
    await waitFor(inToday + '===1', 'the finished task in the Today box', 8000);
    check('onetask: "✓ Finish task" puts the task once into today\'s journal and the Today box, and stays on the task', (await ev(inToday)) === 1 && ((await api('GET', 'today')).content.match(/Finish logs me\./g) || []).length === 1 && /Finish logs me/.test(await txt('#bp-top-title')) && (await ev(`!document.querySelector('.bp-finish-main')`)), await txt('#bp-today'));
    const day = await api('GET', 'today'), ln = (day.content.match(/<p>✓ [^\n]*Finish logs me[^\n]*<\/p>/) || [''])[0];
    const un = await api('POST', 'todo/' + ft.id + '/unarchive', { unlog: { journal_id: day.id, line: ln } });
    check('onetask: the undo of that finish takes the journal line back', un.unlogged === true && !/Finish logs me/.test((await api('GET', 'today')).content), un);
    await api('DELETE', 'todo/' + ft.id); await openTodo(otk.id); await waitFor(q('.bp-nofiles'), 'back on the task without files', 8000);
  }
  // phone width: no horizontal scroll, the two buttons fit (they may stack)
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 760, deviceScaleFactor: 2, mobile: true }); await settle(900);
  await shot('oneview-1-nofiles-narrow');
  const nn = await ev(`(function(){var r=function(s){var e=document.querySelector(s);return e?e.getBoundingClientRect():null};var a=r('.bp-nofiles-term'),b=r('.bp-nofiles-att');var over=a&&b&&!(a.bottom<=b.top+1||b.bottom<=a.top+1||a.right<=b.left+1||b.right<=a.left+1);var wide=[].filter.call(document.querySelectorAll('.bp-nofiles-btn,.bp-task-head > *,.bp-finish'),function(e){var x=e.getBoundingClientRect();return x.width>0&&(x.right>window.innerWidth+1||x.left<-1)}).length;return {sw:document.documentElement.scrollWidth,iw:window.innerWidth,over:over,wide:wide}})()`);
  check('onetask: phone: no horizontal scroll, the buttons do not overlap and stay inside the screen', nn.sw <= nn.iw && !nn.over && nn.wide === 0, nn);
  await send('Emulation.clearDeviceMetricsOverride'); await settle(500);
  // Open a terminal: the folder call is made for THIS task; no second task appears in the left bar
  const rowsBefore = await ev(`document.querySelectorAll('#bp-ltree .bp-lt-row').length`);
  await ev(`(function(){window.__f=[];var of=window.fetch;window.fetch=function(u){var p=of.apply(this,arguments);var k=String(u);return p.then(function(r){window.__f.push([k,r.status]);return r})}})()`);
  await clickText('.bp-nofiles-term', '▶ Open a terminal'); await settle(2500);
  const fcalls = await ev(`window.__f.filter(function(x){return /todo\/\d+\/folder/.test(x[0])})`);
  const afterId = (await api('GET', `todo/${otk.id}/well`)).todo;
  const rowsAfter = await ev(`document.querySelectorAll('#bp-ltree .bp-lt-row').length`);
  const switched = await ev(`!!document.querySelector('.td-sessbar')`);
  await shot('oneview-1c-after-open-terminal');
  console.log('   open a terminal: calls', JSON.stringify(fcalls), 'switched to the folder layout:', switched, 'folder on the task:', JSON.stringify(afterId.folder));
  check('onetask: Open a terminal makes the folder call for that task and it is answered', fcalls.length === 1 && fcalls[0][0].indexOf(`todo/${otk.id}/folder`) >= 0 && fcalls[0][1] > 0, fcalls);
  check('onetask: the task id did not change and no second task is in the left bar', afterId.id === otk.id && rowsAfter === rowsBefore, [afterId.id, rowsBefore, rowsAfter]);
  check('onetask: the view then shows the folder layout, or (no workspace here) the same task with its buttons back and the message shown', switched ? (afterId.folder !== '' && !!(await ev(`!!document.querySelector('.td-sessbar')`))) : (fcalls[0][1] >= 400 && !(await ev(`document.querySelector('.bp-nofiles-term').disabled`)) && (await visf('.bp-nofiles'))), [switched, fcalls, afterId.folder]);
  for (let i = errors.length - 1; i >= 0; i--) if (/^\[onetask\] log: Failed to load resource: the server responded with a status of (40\d|50\d)/.test(errors[i])) errors.splice(i, 1);
  // an existing project: notes, steps, the gear, the session bar and Chat are all in the one view
  await api('POST', `todo/${sroot}`, { content: '<p>First line of the project notes.</p><p>Second line.</p>' });
  await ev(`localStorage.removeItem('bp_task_split:${sroot}')`); // the earlier phase pressed ▲ Task on it: a remembered choice wins over the default
  await api('POST', 'view', { type: 'project', id: -sroot }); await send('Page.navigate', { url: BASE + '/app/' });
  await waitFor(q('.td-sessbar'), 'the project in the one view', 12000); await settle(1200);
  await shot('oneview-2-project-desktop');
  const pj = await ev(`(function(){var t=function(s){var e=document.querySelector(s);return e?e.textContent.trim():null};var v=function(s){var e=document.querySelector(s);return !!(e&&e.offsetParent&&!e.hidden)};return {bar:[].map.call(document.querySelectorAll('.td-sessbar .td-sess-lab,.td-sessbar button'),function(b){return b.textContent.trim()}),gear:v('#bp-top-title .bp-top-name-gear'),pen:v('#bp-top-title .bp-top-name-edit'),chip:v('.bp-state-chip'),chat:v('.td-chat-btn'),fin:t('.bp-finish-main'),steps:v('.bp-steps-sec .psteps-add'),line:t('.bp-notes-line'),lineVis:v('.bp-notes-line'),edVis:v('#bp-todo-body'),fold:t('.bp-notes-fold'),mode:document.querySelector('.td-split').getAttribute('data-mode'),nofiles:!!document.querySelector('.bp-nofiles'),sess:v('.td-session')}})()`);
  check('onetask: an existing project shows chip, gear and pencil by the name, Chat, "✓ Finish task", the steps and the session bar "Session · Files · 📎 · ▲ Task · ▼ Session"', pj.gear && pj.pen && pj.chip && pj.chat && pj.fin === '✓ Finish task' && pj.steps && JSON.stringify(pj.bar) === JSON.stringify(['Session', '🗂 Files', '📎', '▲ Task', '▼ Session']) && !pj.nofiles, pj);
  check('onetask: with the session half the notes are one line (the first line) with an "open" link; the split shows both halves', pj.line === 'First line of the project notes.' && pj.lineVis && !pj.edVis && pj.fold === 'open' && pj.mode === 'split' && pj.sess, pj);
  await click('.bp-notes-fold'); await settle(300);
  check('onetask: "open" opens the editor and the link reads "fold"', (await vis('#bp-todo-body')) && !(await vis('.bp-notes-line')) && (await txt('.bp-notes-fold')) === 'fold');
  await shot('oneview-2b-notes-open');
  await click('.bp-notes-fold'); await settle(300);
  check('onetask: "fold" folds it again', !(await vis('#bp-todo-body')) && (await vis('.bp-notes-line')));
  await click('.bp-notes-fold'); await settle(200); // open it again, go to another task from the left bar and back: the choice is kept for the page's life
  const rowGo = (t) => ev(`(function(){var r=[].filter.call(document.querySelectorAll('#bp-ltree .bp-lt-title'),function(x){return x.textContent===${JSON.stringify(t)}})[0];if(!r)return false;r.parentNode.click();return true})()`);
  const projTitle = await ev(`(document.querySelector('#bp-top-title .bp-top-name-txt')||{}).textContent`);
  check('onetask: the left bar can open the other task', await rowGo('Spring newsletter') || await rowGo('Spring newsletter'), projTitle); await settle(900);
  const otherOk = await waitFor(q('.bp-nofiles') + '||' + q('.td-sessbar'), 'the other task', 6000);
  const rowBack = await rowGo(projTitle); await settle(1200);
  check('onetask: back on the project the notes are still open (kept per task for the page\'s life)', otherOk && rowBack && (await vis('#bp-todo-body')) && (await txt('.bp-notes-fold')) === 'fold', [otherOk, rowBack]);
  await click('.bp-notes-fold'); await settle(200);
  await clickText('.td-split-btn', '▼ Session'); await settle(500);
  await shot('oneview-3-session-full');
  const st = await ev(`(function(){var v=function(s){var e=document.querySelector(s);return !!(e&&e.offsetParent&&!e.hidden)};var t=function(s){var e=document.querySelector(s);return e?e.textContent.trim():null};return {strip:v('.td-strip'),chip:t('.td-strip .bp-state-chip'),step:t('.td-strip-step'),n:t('.td-strip-n'),fin:t('.td-strip .bp-finish-main'),body:v('.td-body')}})()`);
  check('onetask: ▼ Session gives the session the whole height with the one-line strip: chip, first open step, "N steps open", "✓ Finish task"', st.strip && !st.body && !!st.chip && /^▸ /.test(st.step) && /steps? open$/.test(st.n) && st.fin === '✓ Finish task', st);
  await click('.td-strip-step'); await settle(400);
  check('onetask: a click on the step in the strip selects the Task half', (await ev(`document.querySelector('.td-split').getAttribute('data-mode')`)) === 'body' && (await vis('.td-body')));
  await clickText('.td-split-btn', '▲ Task'); await settle(300);
  await click('.td-chat-btn'); await settle(900);
  check('onetask: Chat in a task with a folder shows the chat in the lower half (the session stays underneath)', (await vis('.td-sess-chat .chat-input textarea')) && !(await vis('.td-sess-term')), await ev(`document.querySelector('.td-split').className`));
  await shot('oneview-2c-project-chat');
  await click('.td-chat-btn'); await settle(300);
  check('onetask: Chat again brings the session back', !(await vis('.td-sess-chat')) && (await ev(`!!document.querySelector('.td-sess-term')`)));
  await click('.td-split-btn.dn'); await click('.td-strip .bp-finish-more'); await waitFor(q('.bp-finish-menu'), 'strip finish menu', 3000);
  check('onetask: the strip\'s finish button has the same caret menu', (await txt('.bp-finish-menu .ptmenu-item')) === 'Archive, no journal line');
  await key('Escape', 'Escape'); await settle(200);
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 760, deviceScaleFactor: 2, mobile: true }); await settle(900);
  await api('POST', 'view', { type: 'project', id: -sroot }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('.td-sessbar'), 'the project on a phone', 12000); await settle(900);
  await shot('oneview-2-project-narrow');
  const pn = await ev(`(function(){var wide=[].filter.call(document.querySelectorAll('.bp-task-head > *,.td-sessbar > *,.td-tabs > *'),function(e){var x=e.getBoundingClientRect();return x.width>0&&e.offsetParent&&(x.right>window.innerWidth+1||x.left<-1)}).length;return {sw:document.documentElement.scrollWidth,iw:window.innerWidth,wide:wide,bar:[].map.call(document.querySelectorAll('.td-sessbar > *:not(input)'),function(b){return b.offsetParent?b.textContent.trim():''}).filter(Boolean)}})()`);
  check('onetask: phone: a project has no horizontal scroll, the session bar keeps Files and the clip', pn.sw <= pn.iw && pn.wide === 0 && pn.bar.indexOf('📎') >= 0, pn);
  await send('Emulation.clearDeviceMetricsOverride'); await settle(400);
  for (let i = errors.length - 1; i >= 0; i--) if (/^\[onetask\] log: Failed to load resource: the server responded with a status of (40\d|50\d)/.test(errors[i])) errors.splice(i, 1);
  { // phase owa in its own scope (owner 2026-12-22): "only ⏰ session" keeps the member's step above a session's sub-step; a session on a directory task
  phase = 'tree'; // the throwaway server has no workspace: the claw start that follows "Open a terminal" fails, and the tree phase's filter already drops that error
  await send('Emulation.clearDeviceMetricsOverride');
  const owaT = await api('POST', 'todo', { title: 'OWA steps', status: 'publish' });
  const owaMine = (await api('POST', 'todo/' + owaT.id + '/steps', { title: 'owa mine' })).step;
  const owaKid = (await api('POST', 'todo/' + owaT.id + '/steps', { title: 'owa session child', under: owaMine.id })).step;
  const owaDeep = (await api('POST', 'todo/' + owaT.id + '/steps', { title: 'owa deep session', under: owaKid.id })).step;
  await api('POST', 'todo/' + owaT.id + '/steps', { title: 'owa plain' });
  const owaTop = (await api('POST', 'todo/' + owaT.id + '/steps', { title: 'owa top session' })).step;
  seedSql(`INSERT INTO post_kv (post_id, key, value) VALUES (${owaKid.id}, '_step_by', '"session"'), (${owaTop.id}, '_step_by', '"session"')`);
  await openTodo(owaT.id); await waitFor(q('.bp-steps-sec .pstep'), 'owa: the steps', 8000); await settle(400);
  const owaTitles = (sel) => ev(`[].map.call(document.querySelectorAll(${JSON.stringify(sel)}),function(n){return n.textContent})`);
  const TOPT = '.bp-steps-sec .psteps > .pstep > .pstep-line .pstep-title';
  check('owa: without the filter the member\'s steps show', JSON.stringify(await owaTitles(TOPT)) === JSON.stringify(['owa mine', 'owa plain', 'owa top session']), await owaTitles(TOPT));
  await clickText('.bp-steps-sec .psteps-link', 'only ⏰ session'); await settle(500);
  check('owa: the session filter keeps the member\'s step that has a session step under it, and the session\'s own step; drops the one without', JSON.stringify(await owaTitles(TOPT)) === JSON.stringify(['owa mine', 'owa top session']), await owaTitles(TOPT));
  check('owa: the kept parent is marked as context and unfolded, so the sub-step shows', await ev(`(function(){var n=document.querySelector('.bp-steps-sec .psteps > .pstep');var k=n.querySelector(':scope > .pstep-kids');return n.classList.contains('is-context') && !k.hidden && k.querySelector('.pstep-title').textContent === 'owa session child'})()`));
  check('owa: a step a session added is not marked as context; neither is the session step under the context one', await ev(`(function(){var l=document.querySelectorAll('.bp-steps-sec .psteps .pstep');return [].every.call(l,function(n){var t=n.querySelector('.pstep-title').textContent;return n.classList.contains('is-context') === (t === 'owa mine')})})()`));
  await shot('owa-session-filter');
  await clickText('.bp-steps-sec .psteps-link', 'only ⏰ session'); await settle(400);
  check('owa: the filter off shows all three again', (await owaTitles(TOPT)).length === 3 && !(await ev(`!!document.querySelector('.bp-steps-sec .is-context')`)), await owaTitles(TOPT));
  // a session on a directory task: its row offers the terminal; the press gives it the directory (no second folder), then opens its project view
  const owaDir = await api('POST', 'todo', { title: 'OWA dir task', status: 'publish' });
  const owaIn = await api('POST', 'todo', { title: 'OWA inner project', status: 'publish', parent: owaDir.id });
  seedSql(`INSERT INTO post_kv (post_id, key, value) VALUES (${owaDir.id}, '_dir_name', '"owa-dir"');\nINSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (${owaIn.id}, :uid, 'owa-dir/owa-inner', 0, 0)`);
  await openTodo(owaDir.id); await waitFor(q('.bp-nofiles-dirterm'), 'owa: the terminal button of a directory task', 8000);
  check('owa: a directory task shows its note and "▶ Open a terminal"', /under this one/.test(await txt('.bp-nofiles-dir .bp-nofiles-t')) && /Open a terminal/.test(await txt('.bp-nofiles-dirterm')) && await visf('.bp-nofiles-dirterm'));
  await shot('owa-dir-task');
  await click('.bp-nofiles-dirterm');
  let owaW = null; for (let i = 0; i < 40 && !(owaW && owaW.todo.folder); i++) { await sleep(250); owaW = await api('GET', 'todo/' + owaDir.id + '/well'); }
  check('owa: the press gives the task the directory the tree gives it (no new folder)', owaW && owaW.todo.folder === 'owa-dir', owaW && owaW.todo);
  check('owa: the project beneath keeps its folder and the directory task made no second task', (await api('GET', 'todo/' + owaIn.id + '/well')).todo.folder === 'owa-dir/owa-inner' && (await api('GET', 'todo/tree?parent=' + owaDir.id + '&limit=500')).rows.length === 1);
  await waitFor(`${q('.bp-top')} && /OWA dir task/.test(document.getElementById('bp-top-title').textContent)`, 'owa: the project view of it', 8000);
  const owaTc = (() => { try { return { out: runNode('node', ['server/cli.js', 'tree-check', 'cal@example.com'], { env: { ...process.env, MAM_SECRETS: '/dev/null', MAM_DB: E2E_DIR + '/data/t.sqlite' }, encoding: 'utf8' }), code: 0 }; } catch (e) { return { out: String(e.stdout || e.message), code: e.status }; } })();
  check('owa: tree-check still passes after the directory task took its folder', owaTc.code === 0, owaTc.out);
  await api('POST', 'view', { type: 'journal', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-day-line'), 'owa: journal again', 12000); await settle(400);
  } // phase owa
  { // phase t in its own scope: its names (ph, st, ...) are also used by later phases
  // ---- t: Settings, SIGN-IN, "Set up again" (a new phone or app; owner 2026-12-21: no "Turn off" in the page)
  if (!enter('t')) break run;
  const TOTP = await import(process.cwd() + '/server/lib/totp.js');
  const codeFor = (b32) => TOTP.totp(TOTP.unbase32(b32), Date.now() / 1000);
  const st = await api('POST', 'account/2fa/start');
  const firstRec = (await api('POST', 'account/2fa/confirm', { code: codeFor(st.secret) })).recovery || [];
  check('t: two-step turned on through the set-up routes', firstRec.length === 10, firstRec);
  await api('POST', 'view', { type: 'journal', id: 0 }); await send('Page.navigate', { url: BASE + '/app/' }); await waitFor(q('#bp-day-line'), 'journal for 2fa', 12000); await settle(500);
  await click('.bp-top .who'); await waitFor(q('.bp-stg-cat[data-cat=account]'), 'settings for 2fa'); await click('.bp-stg-cat[data-cat=account]');
  await waitFor(`/On/.test(${q('.bp-2fa-state')}.textContent)`, '2fa state on');
  const s0 = await ev(`(function(){var r=document.querySelector('.bp-2fa-row');return {state:r.querySelector('.bp-2fa-state').textContent,desc:r.querySelector('.bp-stg-desc').textContent,btn:r.querySelector('button').textContent,off:/Turn off/.test(document.body.innerText),rail:document.getElementById('bp-stg-st-account').textContent}})()`);
  check('t: Account, Two-step sign-in: On, with an authenticator app; the button is "Set up again"; no "Turn off" anywhere; the rail says "Two-step on"', s0.state === 'On' && /^On, with an authenticator app/.test(s0.desc) && s0.btn === 'Set up again' && !s0.off && s0.rail === 'Two-step on', s0);
  const modalText = () => ev(`(function(){var m=document.querySelector('.bp-2fa-modal');return m?m.innerText:null})()`);
  await clickText('.bp-2fa-row button', 'Set up again'); await waitFor(q('.bp-2fa-modal .bp-2fa-code'), 'proof screen');
  await settle(200); await shot('90-2fa-again-proof');
  const f2a1 = await modalText();
  check('t: proof screen: the one line, a code box, Continue and Cancel', /Enter a code from your current app, or a recovery code\./.test(f2a1) && /Continue/.test(f2a1) && /Cancel/.test(f2a1) && !/Turn off/.test(f2a1), f2a1);
  await setVal('.bp-2fa-modal .bp-2fa-code', '000000', 'input'); await clickText('.bp-2fa-modal button', 'Continue');
  await waitFor(`/did not match/.test(${q('.bp-2fa-modal .bp-2fa-err')}.textContent)`, 'wrong proof shows inline');
  await setVal('.bp-2fa-modal .bp-2fa-code', firstRec[0], 'input'); await clickText('.bp-2fa-modal button', 'Continue');
  await waitFor(q('.bp-2fa-modal .bp-2fa-qr svg'), 'scan screen');
  await settle(200); await shot('91-2fa-again-scan');
  const f2a2 = await modalText();
  check('t: scan screen: the "new app" line above the same steps, QR, Confirm', /Scan this with the new app\. Your current app keeps working until you confirm\./.test(f2a2) && /1\. On your phone/.test(f2a2) && /Confirm/.test(f2a2), f2a2);
  const newSecret = (await ev(`document.querySelector('.bp-2fa-modal .bp-2fa-secret').textContent`)).replace(/\s/g, '');
  check('t: the new secret differs from the old one', newSecret !== st.secret && /^[A-Z2-7]{32}$/.test(newSecret), newSecret);
  await setVal('.bp-2fa-modal .bp-2fa-code', codeFor(newSecret), 'input'); await clickText('.bp-2fa-modal button', 'Confirm');
  await waitFor(q('.bp-2fa-modal .bp-2fa-codes'), 'new recovery codes');
  await settle(200); await shot('92-2fa-again-codes');
  const f2a3 = await modalText();
  check('t: codes screen: new codes, "shown only now", Copy and Done', /Your new app is set up\./.test(f2a3) && /shown only now/.test(f2a3) && /Done/.test(f2a3) && (await ev(`document.querySelectorAll('.bp-2fa-modal .bp-2fa-codes span').length`)) === 10, f2a3);
  await key('Escape', 'Escape'); await settle(200);
  check('t: Esc does not close the modal while the codes show', await vis('.bp-2fa-modal'));
  await clickText('.bp-2fa-modal button', 'Done'); await settle(300);
  const s1 = await ev(`(function(){var r=document.querySelector('.bp-2fa-row');return {modal:!!document.querySelector('.bp-2fa-modal'),state:r.querySelector('.bp-2fa-state').textContent,desc:r.querySelector('.bp-stg-desc').textContent,btn:r.querySelector('button').textContent}})()`);
  check('t: Done closes; the row still says On, with an authenticator app, the button Set up again', !s1.modal && s1.state === 'On' && /^On, with an authenticator app/.test(s1.desc) && s1.btn === 'Set up again', s1);
  const sec = await api('GET', 'account/security');
  check('t: the server agrees: on, method totp', sec.twoStep === true && sec.twoStepMethod === 'totp', sec);
  // the same at a phone's width: the scan screen fits
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 760, deviceScaleFactor: 2, mobile: true }); await settle(600);
  const rec2 = /([2-9A-HJKMNP-Z]{5}-[2-9A-HJKMNP-Z]{5})/.exec(f2a3);
  await clickText('.bp-2fa-row button', 'Set up again'); await waitFor(q('.bp-2fa-modal .bp-2fa-code'), 'phone proof screen');
  await setVal('.bp-2fa-modal .bp-2fa-code', rec2 ? rec2[1] : '', 'input'); await clickText('.bp-2fa-modal button', 'Continue');
  await waitFor(q('.bp-2fa-modal .bp-2fa-qr svg'), 'phone scan screen'); await settle(300);
  const ph2fa = await ev(`(function(){var m=document.querySelector('.bp-2fa-modal').getBoundingClientRect();return {l:Math.round(m.left),r:Math.round(m.right),w:innerWidth,sw:document.documentElement.scrollWidth}})()`);
  check('t: phone: the modal fits the width', ph2fa.l >= 0 && ph2fa.r <= ph2fa.w && ph2fa.sw <= ph2fa.w, ph2fa);
  await shot('93-2fa-again-scan-phone');
  await clickText('.bp-2fa-modal button', 'Cancel'); await settle(200);
  check('t: Cancel on the scan screen closes it', !(await vis('.bp-2fa-modal')));
  await send('Emulation.clearDeviceMetricsOverride');
  } // phase t
  if (want('settings')) { settingsRan = true; await settingsPhase(); } // after t: two-step is on now (the rail says so)
  } // run
  if (want('settings') && !settingsRan) await settingsPhase(); // asked for without t: it runs alone (two-step off)
  if (want('stepsx')) await stepsx();
  if (want('undo')) await undoPhase();
  if (want('tree')) await treePhase();
  if (want('links')) await linksPhase();
  if (want('ctrlenter')) await ctrlEnterPhase();
  if (want('names')) await namesPhase();
  if (want('parents')) await parentsPhase();
  if (want('rename')) await renameSessionPhase(); // ends on a task view with its session
  if (want('files')) await runPhase(filesPhase);
  if (want('voice')) await runPhase(voicePhase);
  if (want('claude')) await runPhase(claudePhase);
  if (want('connect')) await runPhase(connectPhase);
  if (want('manage')) await runPhase(managePhase);
  if (want('psettings')) await runPhase(psettingsPhase);
  if (want('deeplink')) await runPhase(deeplinkPhase);
  if (want('views')) await viewsPhase(); // last: it opens everything the phases before it left, and leaves its own tasks behind
} catch (e) { check('script error: ' + e.message, false); }
for (let i = errors.length - 1; i >= 0; i--) if (/^\[undo\] log: Failed to load resource: the server responded with a status of (403|404|409) .*(active-host\?project=hr-alpha|github\/repo\/-\d+\/issues|claw\/sandbox|todo\/\d+\/rename)/.test(errors[i])) errors.splice(i, 1); // the HR task's project view without a workspace
for (let i = errors.length - 1; i >= 0; i--) if (/^\[(tree|rename|parents)\] (log: Failed to load resource: the server responded with a status of (40\d|42\d|50\d)|console\.error: claw start failed)/.test(errors[i])) errors.splice(i, 1); // the throwaway server has no workspace: a folder move or a start is refused
// one check for the whole run: when run.sh runs several groups it makes this check itself, from the ERR lines of every group
if (!process.env.E2E_GROUPED) check('a: no console errors / exceptions for the whole run', errors.length === 0, errors);
console.log('   seconds per phase: ' + Object.keys(phaseMs).map((k) => k + ' ' + Math.round(phaseMs[k] / 1000)).join(', '));
console.log('   settle: ' + settleStat.n + ' waits, ' + Math.round(settleStat.ms / 1000) + ' s in all, ' + settleStat.cap + ' ran to their limit ' + JSON.stringify(settleStat.why) + ' busy polls ' + JSON.stringify(settleStat.by));
errors.forEach((e) => console.log('  ERR', e));
try { ws && ws.close(); } catch (e) {}
try { process.kill(-chrome.pid); } catch (e) { chrome.kill(); }
const bad = res.filter((r) => !r[1]).length; console.log(bad ? 'FAILED ' + bad : 'ALL PASS', 'of', res.length + (knownSteps ? ', and ' + knownSteps + ' KNOWN (findings that are reported, not fixed)' : '')); process.exit(bad || (process.env.E2E_GROUPED && errors.length) ? 1 : 0);
