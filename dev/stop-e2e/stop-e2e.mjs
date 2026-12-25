// The session pane after a stop or an ended terminal, and the Stop menu (owner 2026-12-23). Headless Chromium over raw CDP against a
// throwaway server. Run: bash dev/stop-e2e/run.sh (env BASE, SID, E2E_DIR, SEED come from it).
// The throwaway server has no workspace: the claw/* routes and the terminal frame are served by this test through CDP Fetch. The frame is
// a black page; "the terminal ended" is imitated the way ttyd shows it: the text [exited] and its overlay div "Press ⏎ to Reconnect".
// NOT proven here: a real tmux session and a real ttyd (that the overlay really appears the moment the session is killed), the server's
// own session list (test/lib/clawLive.test.js covers its rule), a tab the browser really closes.
import { spawn, execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
const { BASE, SID, E2E_DIR, SEED, RENDERS } = process.env;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const res = []; const check = (n, ok, info) => { res.push([n, !!ok]); console.log((ok ? 'PASS ' : 'FAIL ') + n + (ok ? '' : '  <<< ' + (info === undefined ? '' : JSON.stringify(info)))); };
const CDPPORT = 9300 + Math.floor(Math.random() * 500);
mkdirSync(E2E_DIR + '/prof', { recursive: true });
const chrome = spawn('chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=' + CDPPORT, '--user-data-dir=' + E2E_DIR + '/prof', '--window-size=1400,900', 'about:blank'], { stdio: 'ignore', detached: true });
let ws, id = 0; const pend = new Map(); const errors = [];
function send(method, params) { return new Promise((res2, rej) => { const i = ++id; pend.set(i, [res2, rej]); ws.send(JSON.stringify({ id: i, method, params: params || {} })); }); }
async function connect() {
  for (let i = 0; i < 60; i++) { try { const l = await (await fetch('http://127.0.0.1:' + CDPPORT + '/json/list')).json(); const p = l.find((x) => x.type === 'page'); if (p) { ws = new WebSocket(p.webSocketDebuggerUrl); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; }); return; } } catch (e) {} await sleep(250); }
  throw new Error('no chromium');
}
const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text) + ' <- ' + expr.slice(0, 120)); return r.result.value; };
const shot = async (name, render) => { const r = await send('Page.captureScreenshot', { format: 'png' }); const f = E2E_DIR + '/' + name + '.png'; writeFileSync(f, Buffer.from(r.data, 'base64')); if (render && RENDERS) copyFileSync(f, RENDERS + '/' + render + '.png'); };
const until = async (expr, ms = 6000) => { const t = Date.now(); while (Date.now() - t < ms) { try { if (await ev('!!(' + expr + ')')) return Date.now() - t; } catch (e) {} await sleep(100); } return -1; };
const q = (sel) => `document.querySelector(${JSON.stringify(sel)})`;
const click = (sel) => ev(`(function(){var e=${q(sel)};if(!e)return false;e.click();return true})()`);
const clickText = (sel, txt) => ev(`(function(){var l=[].slice.call(document.querySelectorAll(${JSON.stringify(sel)}));var e=l.filter(function(x){return x.textContent.indexOf(${JSON.stringify(txt)})>=0})[0];if(!e)return false;e.click();return true})()`);
const api = (m, p, b) => ev(`(async()=>{var r=await fetch('/api/bp/v1/'+${JSON.stringify(p)},{method:${JSON.stringify(m)},credentials:'same-origin',headers:{'X-WP-Nonce':window.BP_BOOT.nonce,'Content-Type':'application/json'},body:${b === undefined ? 'undefined' : JSON.stringify(JSON.stringify(b))}});return r.json()})()`);
const seedSql = (sql) => Number(execFileSync('node', [SEED], { env: { ...process.env, ROOT: process.cwd(), MAM_SECRETS: '/dev/null', MAM_DB: E2E_DIR + '/data/t.sqlite', SQL: sql }, encoding: 'utf8' }).trim().split('\n').pop());

const DIR = 'garden-planner', NAME = 'claude-garden-planner-aaaaaaaa';
const sess = () => ({ name: NAME, host: 'sandbox', cwd: '/home/x/projects/' + DIR, project: DIR, label: DIR, harness: 'claude' });
let live = [], updating = false; const calls = [];
const FRAME = '<!doctype html><html><body style="margin:0;background:#000;color:#ccc;font:14px monospace"><div id="scr" style="padding:6px"><span>claude code (imitated terminal)</span></div></body></html>';
const fulfil = (p, type, body) => send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: type }], body: Buffer.from(body).toString('base64') });
const hook = async (p) => {
  const u = p.request.url, m = p.request.method;
  if (u.indexOf('/bp/v1/') < 0) return fulfil(p, 'text/html', FRAME); // the terminal frame (BOOT.claw_url)
  const path = u.replace(/^.*\/bp\/v1\//, '').split('?')[0];
  calls.push(m + ' ' + u.replace(/^.*\/bp\/v1\//, ''));
  let body = m === 'GET' ? {} : { ok: true };
  if (m === 'GET' && path === 'claw/sessions') body = live;
  else if (path === 'claw/sandbox/updating') body = { updating };
  else if (m === 'POST' && path === 'claw/kill') live = [];
  else if (path === 'projects/files') body = { ok: true, files: [] };
  return fulfil(p, 'application/json', JSON.stringify(body));
};
// what ttyd shows when the session's process ended: tmux's [exited] and the overlay
const endTerminal = () => ev(`(function(){var d=document.querySelector('#bp-term iframe').contentDocument;d.getElementById('scr').firstChild.textContent='[exited]';var o=d.createElement('div');o.style.cssText='position:absolute;top:45%;left:50%;transform:translate(-50%,-50%);background:#555;color:#fff;padding:8px 12px;border-radius:3px';o.textContent='Press \\u23ce to Reconnect';d.body.appendChild(o);return 1})()`);
const collectToasts = () => ev(`(function(){window.__t=[];new MutationObserver(function(ms){ms.forEach(function(m){[].forEach.call(m.addedNodes,function(n){if(n.classList&&n.classList.contains('toast'))window.__t.push(n.textContent)})})}).observe(document.body,{childList:true,subtree:true});return 1})()`);
const toasts = () => ev(`(window.__t||[]).join(' | ')`);
const open = async () => { live = [sess()]; calls.length = 0; await send('Page.navigate', { url: BASE + '/app/' }); const ok = await until(q('#bp-term iframe') + '&&' + q('.bp-cx-stop'), 12000); await sleep(1200); await collectToasts(); return ok >= 0; };
const startState = `(!${q('#bp-term')}&&!!${q('.claw-go')}&&${q('.bp-cx')}.hasAttribute('data-off'))`; // no terminal, the start button, the session controls (meter, Compact, Stop) off the bar
const asked = () => ev(`(function(){var a=document.querySelector('.bp-modal.bp-ask');return a?a.innerText.slice(0,200):''})()`); // an open question, '' when none
const paneText = () => ev(`(function(){var f=document.querySelector('#bp-term iframe');return (f?f.contentDocument.body.innerText:'')+' '+document.body.innerText})()`);

try {
  await connect();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pend.has(d.id)) { const [r, j] = pend.get(d.id); pend.delete(d.id); d.error ? j(new Error(JSON.stringify(d.error))) : r(d.result); return; }
    if (d.method === 'Fetch.requestPaused') { hook(d.params).catch(() => {}); return; }
    if (d.method === 'Runtime.exceptionThrown') errors.push('exception: ' + ((d.params.exceptionDetails.exception && d.params.exceptionDetails.exception.description) || d.params.exceptionDetails.text));
  };
  for (const m of ['Runtime.enable', 'Page.enable', 'Network.enable']) await send(m);
  await send('Network.setCookie', { name: 'mam_sess', value: SID, domain: 'localhost', path: '/', httpOnly: true });
  await send('Page.navigate', { url: BASE + '/app/' }); await until('window.BP_BOOT&&' + q('.bp-top'), 12000);
  const T = (await api('POST', 'todo', { title: 'Garden Planner', status: 'publish' })).id;
  seedSql(`INSERT INTO task_dir (todo, uid, full_path, created_at, updated_at) VALUES (${T}, :uid, '${DIR}', 0, 0)`);
  await ev(`localStorage.setItem('bp_theme_mode','dark')`); // the default mode follows the time of day: the renders name their theme
  await ev(`(function(){var v=JSON.stringify({type:'project',id:${-T},u:BP_BOOT.uid});sessionStorage.setItem('bp_view',v);localStorage.setItem('bp_view',v)})()`);
  await send('Fetch.enable', { patterns: [{ urlPattern: '*/bp/v1/claw/*', requestStage: 'Request' }, { urlPattern: '*/bp/v1/projects/files*', requestStage: 'Request' }, { urlPattern: '*/claw/?*', requestStage: 'Request' }] });
  // the throwaway server has no workspace host and no terminals: the page is told it has both before it reads BP_BOOT
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(function(){if(window.top!==window)return;var v;Object.defineProperty(window,'BP_BOOT',{configurable:true,get:function(){return v},set:function(x){if(x){x.claw_hosts=['sandbox'];x.features=Object.assign({},x.features,{bridge:true})}v=x}})})()` });

  // 1. the terminal ends by itself (/exit typed in Claude)
  check('ended: the task opens on its running session, with the session controls in the top bar', (await open()) && !(await ev(`${q('.bp-cx')}.hasAttribute('data-off')`)));
  await endTerminal(); await sleep(4500); // the connection dropped but the session is still listed: ttyd's own reconnect is left alone
  check('ended: a lost terminal whose session is still listed keeps its pane (a dropped connection is not an ended session)', await ev(`!!${q('#bp-term iframe')}`));
  check('ended: the page asked for a FRESH session list (not the cached one) and never while it was only connected', calls.some((c) => c === 'GET claw/sessions?fresh=1'), calls.slice(-6));
  await shot('before-dead-terminal');
  live = []; // now the session is really gone
  let ms = await until(startState, 6000);
  check('ended: once the list no longer holds the session the pane is back at its start state by itself (start button; meter, Compact and Stop gone), within 3.5 s', ms >= 0 && ms <= 3500, ms);
  check('ended: nothing of the dead terminal is left on the page ([exited], Press ⏎ to Reconnect)', !/\[exited\]|to Reconnect/.test(await paneText()));
  await sleep(200);
  check('ended: one line says the session has ended', /has ended/.test(await toasts()), await toasts());
  await shot('stopped-pane-dark', 'stopped-pane-dark');

  // 2. the Stop button (compact and stop): no question; the workspace ends the session later; the pane follows at once
  await open();
  await click('.bp-cx-stop'); await sleep(600);
  check('stop: the Stop button asks nothing and arms compact-and-stop once', calls.filter((c) => c === 'POST claw/stop').length === 1 && !(await asked()), [calls.slice(-5), await asked()]);
  check('stop: while the checkpoint runs the terminal stays', await ev(`!!${q('#bp-term iframe')}`));
  await sleep(1500); // somewhere inside the 5 s list poll of the stop
  live = []; await endTerminal(); // the Stop hook killed the session: ttyd shows [exited] + the overlay
  ms = await until(startState, 8000);
  check('stop: the pane leaves the dead terminal for its start state within 3.5 s of the session ending (not at the next 5 s poll or the next look at the tab)', ms >= 0 && ms <= 3500, ms);
  await sleep(300);
  check('stop: it says "session stopped" once, and not also "has ended"', /session stopped/.test(await toasts()) && !/has ended/.test(await toasts()), await toasts());

  // 3. the view was rebuilt while the stop waited (another view and back): the stop still resets the pane it finds
  await open();
  await click('.bp-cx-stop'); await sleep(400);
  await ev(`(function(){var b=[].slice.call(document.querySelectorAll('button')).filter(function(x){return /Calendar/.test(x.title||x.textContent)&&x.offsetParent})[0];b.click();return 1})()`); await sleep(700);
  const left = await ev(`!${q('#bp-term')}`);
  await ev(`(function(){var v=JSON.parse(sessionStorage.getItem('bp_view'));var r=[].slice.call(document.querySelectorAll('#bp-recents *')).filter(function(e){return e.children.length===0&&/Garden Planner/.test(e.textContent)})[0];r.click();return 1})()`);
  const back = await until(q('#bp-term iframe'), 5000);
  check('rebuilt: the session view was left and opened again while the stop waits (a new pane element)', left && back >= 0, { left, back });
  live = []; await endTerminal();
  ms = await until(startState, 8000);
  check('rebuilt: the stop that was pressed in the OLD pane still puts the new pane at its start state', ms >= 0 && ms <= 6000, ms);

  // 4. our own workspace restart is not an ended session
  await open(); updating = true; const n0 = calls.filter((c) => c.indexOf('fresh=1') >= 0).length;
  await endTerminal();
  check('updating: a restart of ours covers the pane ("Updating your workspace") and asks no session list', (await until(q('.term-updating'), 5000)) >= 0 && calls.filter((c) => c.indexOf('fresh=1') >= 0).length === n0);
  updating = false; await sleep(1500);

  // 5. the Stop menu: "Close this tab" is always there. This tab arrived by navigation: the browser will refuse, and the menu says so.
  await open();
  await click('.bp-cx-stopsplit .bp-cx-more'); await sleep(300);
  const menu = await ev(`(function(){var m=document.querySelector('.bp-cx-stopsplit .bp-cx-menu');return m.hidden?'':m.innerText})()`);
  check('menu: the two ways to stop, and the close-tab row saying plainly that it is not possible in this tab', /Compact and stop/.test(menu) && /Stop immediately/.test(menu) && /Close this tab: not possible here/.test(menu) && /Close it yourself/.test(menu) && !(await ev(`!!${q('.bp-cx-stopsplit .bp-cx-menu input')}`)), menu);
  check('menu: it fits the window (nothing cut at the right or bottom)', await ev(`(function(){var r=document.querySelector('.bp-cx-stopsplit .bp-cx-menu').getBoundingClientRect();var h=document.querySelector('.bp-cx-noclose-h');return r.right<=innerWidth&&r.bottom<=innerHeight&&r.left>=0&&h.scrollWidth<=h.clientWidth+1})()`));
  await shot('stop-menu-noclose-dark', 'stop-menu-noclose-dark');
  await ev(`localStorage.setItem('bp_theme_mode','light')`);
  await open(); await click('.bp-cx-stopsplit .bp-cx-more'); await sleep(300);
  await shot('stop-menu-noclose-light', 'stop-menu-noclose-light');
  await clickText('.bp-cx-stopsplit .bp-cx-item', 'Stop immediately');
  ms = await until(startState, 6000);
  check('menu: Stop immediately ends the session with no question and the pane is at its start state', ms >= 0 && calls.some((c) => c === 'POST claw/kill') && !(await asked()), [ms, await asked()]);
  await sleep(600); await shot('stopped-pane-light', 'stopped-pane-light');

  // 6. a tab the browser lets a page close (imitated: window.opener set): the checkbox, checked, and the button's title says so
  const op = (await send('Page.addScriptToEvaluateOnNewDocument', { source: `if(window.top===window)window.opener={}` })).identifier;
  await open(); await click('.bp-cx-stopsplit .bp-cx-more'); await sleep(300);
  check('menu (closable tab): a checked "Close this tab" box and no "not possible" row; the Stop button names it', await ev(`(function(){var m=document.querySelector('.bp-cx-stopsplit .bp-cx-menu'),c=m.querySelector('input[type=checkbox]');return !!c&&c.checked&&/Close this tab when the session has stopped/.test(m.innerText)&&!/not possible/.test(m.innerText)&&/and close this tab/.test(document.querySelector('.bp-cx-stop').title)})()`));
  await shot('stop-menu-close-light', 'stop-menu-close-light');
  await ev(`localStorage.setItem('bp_theme_mode','dark')`);
  await open(); await click('.bp-cx-stopsplit .bp-cx-more'); await sleep(300);
  await shot('stop-menu-close-dark', 'stop-menu-close-dark');
  // a phone shows one pane at a time: with the session alone, 🗂 Files must bring the side with the panel back (owner 2026-12-25: the button just vanished)
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 800, deviceScaleFactor: 2, mobile: true });
  await open(); await sleep(400);
  await ev(`(function(){var t=document.querySelector('.td-tab.ai')||document.querySelector('.td-split-btn.dn');if(t&&!document.querySelector('.td-split.mode-session'))t.click();})()`); await sleep(300);
  const ph0 = await ev(`(function(){var s=document.querySelector('.td-split'),b=document.querySelector('.td-sess-files');return {mode:s&&s.getAttribute('data-mode'),btn:!!b&&b.getClientRects().length>0};})()`);
  check('phone: the session alone, its bar shows the Files button', ph0.mode === 'session' && ph0.btn, ph0);
  await click('.td-sess-files'); await sleep(600);
  const ph1 = await ev(`(function(){var s=document.querySelector('.td-split'),p=document.querySelector('.ptodo-files'),r=p&&p.getBoundingClientRect();return {mode:s&&s.getAttribute('data-mode'),w:r?Math.round(r.width):0,h:r?Math.round(r.height):0,top:r?Math.round(r.top):-1,vh:innerHeight,back:!!document.querySelector('.ptodo-files-back')&&document.querySelector('.ptodo-files-back').getClientRects().length>0};})()`);
  check('phone: Files opens the panel in view, with its way back', ph1.mode === 'body' && ph1.w > 300 && ph1.h > 40 && ph1.top >= 0 && ph1.top < ph1.vh && ph1.back, ph1);
  await shot('files-phone', 'files-phone');
  // the panel open, then over to the session and back: the button must still be there and lead back to the panel (it was gone: owner 2026-12-25)
  const PH = `(function(){var s=document.querySelector('.td-split'),b=document.querySelector('.td-sess-files'),p=document.querySelector('.ptodo-files');return {mode:s&&s.getAttribute('data-mode'),btn:!!b&&b.getClientRects().length>0,panel:!!p&&p.getClientRects().length>0};})()`;
  await ev(`(document.querySelector('.td-tab.ai')||document.querySelector('.td-split-btn.dn')).click()`); await sleep(300);
  const ph2 = await ev(PH);
  check('phone: the panel open, then the session: the Files button is in its bar', ph2.mode === 'session' && ph2.btn && !ph2.panel, ph2);
  await click('.td-sess-files'); await sleep(400);
  const ph3 = await ev(PH);
  check('phone: there it brings the open panel back', ph3.mode === 'body' && ph3.panel, ph3);
  await ev(`(document.querySelector('.td-tab.ai')||document.querySelector('.td-split-btn.dn')).click()`); await sleep(200);
  await open(); await sleep(500); // a reload: the open flag is restored
  await ev(`(function(){var t=document.querySelector('.td-tab.ai')||document.querySelector('.td-split-btn.dn');if(t&&!document.querySelector('.td-split.mode-session'))t.click();})()`); await sleep(300);
  const ph4 = await ev(PH);
  check('phone: after a reload with the panel open, the session alone still shows the Files button', ph4.mode === 'session' && ph4.btn, ph4);
  await click('.td-sess-files'); await sleep(500);
  const ph5 = await ev(PH);
  check('phone: and it brings the panel back', ph5.mode === 'body' && ph5.panel, ph5);
  await click('.ptodo-files-back'); await sleep(300);
  check('phone: "← Steps" closes it and the Files button is back', await ev(`(function(){var p=document.querySelector('.ptodo-files'),b=document.querySelector('.td-sess-files');return !!p&&p.hidden&&!!b&&!b.hidden;})()`));
  await send('Emulation.clearDeviceMetricsOverride', {});
  await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: op });
  // the imitated frame is no xterm: the injected "/checkpoint stop" falls back to the clipboard, which a headless page may not write
  const real = errors.filter((e) => !/writeText.*Clipboard/.test(e));
  check('no page exception in the whole run', real.length === 0, real);
} catch (e) { check('the run itself: ' + (e && e.message), false); }
try { process.kill(-chrome.pid); } catch (e) { chrome.kill(); }
const bad = res.filter((r) => !r[1]).length; console.log(bad ? 'FAILED ' + bad : 'ALL PASS', 'of', res.length); process.exit(bad ? 1 : 0);
