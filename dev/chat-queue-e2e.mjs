// chat-queue-e2e.mjs: the todo chat in a REAL headless browser (mam-browser) against a local app + the fake bridge, no spend:
// a title-only New Todo asks its title at once, two more questions sent meanwhile queue and run in order. Prints the bubbles at
// three moments and writes queue-*.png. Then the FAILURE case: the bridge dies under a turn with two questions queued behind it: the asked
// question keeps its bubble and gets "Not answered. Ask again", the queued ones return to the box in order, a reload shows the same, and Ask
// again + Send then get every question answered once. Run: node dev/chat-queue-e2e.mjs "$PWD" <out dir>
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import net from 'node:net';
const root = process.argv[2], out = process.argv[3];
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const port = await freePort(), dport = await freePort();
const tmp = mkdtempSync(join(tmpdir(), 'mam-q-'));
Object.assign(process.env, {
  MAM_SECRETS: '/dev/null', MAM_DB: join(tmp, 'data', 'mam.sqlite'), MAM_CHAT_ROOT: join(tmp, 'chat'), MAM_BASE_URL: `http://localhost:${port}`, MAM_LOG_LEVEL: 'silent',
  MAM_CLAUDE_BRIDGE: join(root, 'dev/stubs/fake-claude-bridge.sh'), MAM_CHAT_ENV_PASS: 'FAKE_BRIDGE_MODE,FAKE_BRIDGE_MARKER,FAKE_BRIDGE_DELAY,FAKE_BRIDGE_FAIL_DELAY', FAKE_BRIDGE_FAIL_DELAY: '2', MAM_TWOSTEP_REQUIRED: '0',
  FAKE_BRIDGE_MODE: process.env.Q_MODE || 'tools', FAKE_BRIDGE_MARKER: join(tmp, 'marker'), FAKE_BRIDGE_DELAY: '0.8',
});
const { config } = await import(root + '/server/lib/config.js');
const db = await import(root + '/server/lib/db.js');
const { buildApp } = await import(root + '/server/index.js');
const { createSession, COOKIE } = await import(root + '/server/lib/session.js');
const { createPost } = await import(root + '/server/lib/posts.js');
db.openDb(config.dbFile);
const uid = db.run("INSERT INTO users (login, email, pass_hash, display_name, verified_at, created_at) VALUES ('probe', 'probe@example.test', 'x', 'Probe', 1, 1)").id;
(await import(root + '/server/lib/perms.js')).grantPerm(uid, 'admin');
const sess = createSession({ setCookie() {} }, uid);
createPost(uid, 'todo', { title: 'Queue probe', content: '<p>a note</p>', status: 'publish' });
const app = await buildApp();
await app.listen({ port, host: '127.0.0.1' });
const chrome = spawn(execFileSync('mam-browser', ['--path']).toString().trim(), ['--headless=new', '--no-sandbox', '--disable-gpu', `--remote-debugging-port=${dport}`, `--user-data-dir=${join(tmp, 'prof')}`, '--window-size=1100,900', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target;
for (let i = 0; i < 50 && !target; i++) { await sleep(200); try { target = (await (await fetch(`http://127.0.0.1:${dport}/json`)).json()).find((t) => t.type === 'page'); } catch {} }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => { ws.onopen = r; });
let seq = 0; const waits = new Map();
ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && waits.has(m.id)) { waits.get(m.id)(m.result || m.error); waits.delete(m.id); } };
const cdp = (method, params = {}) => new Promise((r) => { const id = ++seq; waits.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const ev = async (expr) => { const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); return r.result ? r.result.value : JSON.stringify(r); };
const shot = async (name) => { const r = await cdp('Page.captureScreenshot', { format: 'png' }); (await import('node:fs')).writeFileSync(join(out, name), Buffer.from(r.data, 'base64')); };
const bubbles = () => ev(`JSON.stringify(Array.from(document.querySelectorAll('#bp-chatlog .msg')).map(function(m){return m.className.replace('msg ','')+':'+m.textContent.slice(0,28)}))`);
let code = 0;
try {
  await cdp('Network.enable'); await cdp('Page.enable');
  await cdp('Network.setCookie', { name: COOKIE, value: sess.id, domain: 'localhost', path: '/' });
  await cdp('Page.navigate', { url: `http://localhost:${port}/app/` });
  await sleep(2500); await shot('queue-0.png'); console.log('page:', await ev("document.body.innerText.slice(0,300).replace(/\n+/g,' / ')"));
  const clickBtn = (t) => ev(`(function(){var b=Array.from(document.querySelectorAll('button')).filter(function(e){return e.textContent.trim()===${JSON.stringify(t)}&&e.offsetParent})[0]; if(!b) return 'no '+${JSON.stringify(t)}; b.click(); return 'ok'})()`);
  for (const t of ['Skip', 'Continue', 'Open my journal']) { console.log(t + ':', await clickBtn(t)); await sleep(900); }
  await sleep(1200); await shot('queue-0b.png');
  console.log('New Task:', await clickBtn('New Task')); await sleep(500);
  console.log('title:', await ev(`(function(){var i=document.querySelector('.bp-newtodo-m input[type=text]'); if(!i) return 'no title input'; i.value='Sample task'; return 'ok / placeholder: '+document.querySelector('.bp-newtodo-q').placeholder})()`));
  console.log('Create:', await clickBtn('Create task'));
  await sleep(1500);
  const type = (t) => ev(`(function(){var ta=document.querySelector('.chat-input textarea'); if(!ta) return 'no textarea'; ta.value=${JSON.stringify(t)}; ta.dispatchEvent(new Event('input')); var b=document.querySelector('.chat-input button'); var st=b.disabled+'/'+b.textContent; b.click(); return st})()`);
  console.log('send 2 (button before):', await type('second question'));
  console.log('send 3 (button before):', await type('third question'));
  console.log('t+0.3s :', await bubbles());
  await shot('queue-1.png');
  await sleep(1500);
  console.log('t+1.8s :', await bubbles());
  await shot('queue-2.png');
  console.log('stored :', await ev(`Object.keys(localStorage).filter(function(k){return /bp_chat_queue/.test(k)}).map(function(k){return localStorage.getItem(k)}).join('|')`));
  await sleep(11000);
  console.log('end    :', await bubbles());
  console.log('stored :', JSON.stringify(await ev(`Object.keys(localStorage).filter(function(k){return /bp_chat_queue/.test(k)}).join('|')`)));
  await shot('queue-3.png');
  // ---- a turn that fails with two questions queued behind it
  const warm = await import(root + '/server/chat/warm.js');
  const state = () => ev(`JSON.stringify({bubbles:Array.from(document.querySelectorAll('#bp-chatlog .msg')).map(function(m){return m.className.replace('msg ','')+':'+m.textContent.slice(0,20)}),retry:(document.querySelector('.chat-retry-row')||{textContent:null}).textContent,box:document.querySelector('.chat-input textarea').value,stored:Object.keys(localStorage).filter(function(k){return /bp_chat_(queue|pending|box)/.test(k)}).map(function(k){return k.replace(/:\\d+/,'')}).join(',')})`);
  const tail = (s) => { const o = JSON.parse(s); o.bubbles = o.bubbles.slice(6); return JSON.stringify(o); }; // the six bubbles of the first part are not repeated
  process.env.FAKE_BRIDGE_MODE = 'exit'; warm.stopAll();
  for (const t of ['fail one', 'fail two', 'fail three']) await type(t);
  await sleep(4000);
  const failed = tail(await state()); console.log('failed :', failed);
  await shot('queue-4.png');
  await cdp('Page.navigate', { url: `http://localhost:${port}/app/` }); await sleep(6000);
  const again = tail(await state()); console.log('reload :', again);
  const want = JSON.stringify({ bubbles: ['user:fail one'], retry: 'Not answered. Ask again', box: 'fail two\n\nfail three', stored: 'bp_chat_box' });
  if (failed !== want || again !== want) { console.log('FAIL: expected', want); code = 1; }
  process.env.FAKE_BRIDGE_MODE = 'normal'; warm.stopAll();
  console.log('Ask again:', await clickBtn('Ask again')); await sleep(5000);
  console.log('Send box :', await clickBtn('Send')); await sleep(5000);
  const end = tail(await state()); console.log('end    :', end);
  const wantEnd = JSON.stringify({ bubbles: ['user:fail one', 'assistant:Hello thereq+a+📋', 'user:fail two\n\nfail three', 'assistant:Hello thereq+a+📋'], retry: null, box: '', stored: '' });
  if (end !== wantEnd) { console.log('FAIL: expected', wantEnd); code = 1; }
  console.log(code ? 'QUEUE E2E FAIL' : 'QUEUE E2E PASS');
} catch (e) { console.log('E2E ERROR', e.message); code = 1; }
chrome.kill(); try { (await import(root + '/server/chat/warm.js')).stopAll(); } catch {}
await app.close(); process.exit(code);
