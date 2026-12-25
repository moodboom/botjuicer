// connect.js (routes): the web side of "Connect a computer" (docs/design/connect-computer.md, piece 1; the logic is lib/connect.js).
//   POST connect/code      body { os }  -> { ok, code, url, line, expires }   the one-line installer command (session + CSRF)
//   GET  connect/machines                -> { ok, machines: [{ id, name, os, ssh_user, connected, last_seen, created }] }
//   POST connect/rename    body { id, name } -> { ok, name }                  the ssh alias (422 for a name with no letters or digits, 404 for a machine that is not theirs); the sandbox's ssh config and the projects' context.md follow
//   POST connect/remove    body { id }  -> { ok }                              removes it, detaches it from the member's projects (context.md refreshed), closes its tunnel, re-syncs the sandbox's ssh config
//   POST connect/code      body { os, purpose:'model', target:'host:port' } -> the same line, installer in model mode (restricted key: one port forward, no shell); 422 bp_connect_target for a bad target
//   GET  connect/models                  -> { ok, models: [{ id, name, machine, machine_id, target, runtime, state:'connected'|'offline', models:[{id,ctx}], checked_at }] }
//   POST connect/model     body { machine_id, target } -> { ok, model, probe_error? }   way 1: a model server on one of the member's connected computers; creates the row and probes
//   POST connect/model/refresh body { id } -> { ok, model, probe_error? }              re-discover the model list (404 when not theirs)
//   POST connect/model/remove  body { id } -> { ok }                                   a model-only machine goes with its last model
// Those four live in the normal /api/bp/v1 API (connectRoutes); everything is 404 `not found` unless MAM_CONNECT=1. The public
// installer link is a plugin at the site ROOT (installerRoutes):
//   GET /c            the page for a second PC: type the short code (ABC-DEF), get the paste line + Download. GET /c/resolve?code= -> { ok, code } | 404,
//                     429 after 10 wrong tries per client IP per 15 min (throttle table). Neither consumes the code.
//   GET /c/<code>.cmd a batch file (attachment, CRLF) that runs the .ps1 line; does not consume the code; a bad code gets the .ps1 expired sentence
//   GET /c/<code>.sh    (mac and linux codes) the same for connect/unix/install.sh (agent.py embedded as base64); anything wrong = a one-line `echo` script
//   GET /c/<code>.ps1   (windows codes)  the code IS the secret: redeemed here, then connect/windows/install.ps1
//                       with its __MAM_*__ placeholders filled in. Anything wrong (unknown, expired, used, wrong OS, relay off) answers a 200
//                       one-line PowerShell script that prints a yellow sentence: a 404 would show the member a red .NET exception.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config, DEFAULT_BRAND } from '../lib/config.js';
import { ApiError } from '../lib/posts.js';
import { projectBridge } from '../lib/bridge.js';
import { SANDBOX_HOST } from '../lib/sandbox.js';
import { OSES, addModel, createCode, isProbing, listMachines, listModels, modelById, parseTarget, peekCode, probeModel, redeem, removeMachine, removeModel, renameMachine, resolveShort, syncMachines, systemIds } from '../lib/connect.js';
import { deliverContext, detachMachine, projectsWithMachine, replaceMachine } from '../lib/registry.js';
import { connectEnabled, connectedMachineIds, dropMachine } from '../lib/relay.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const nope = () => new ApiError(404, 'bp_not_found', 'not found');
const ps = (msg) => `Write-Host '${msg}' -ForegroundColor Yellow\n`;
const EXPIRED = ps('This link has expired or was already used. Get a new one in the app.');
const LIMIT = ps('You already have the maximum number of connected computers. Remove one in the app first.');

const sh = (msg) => `echo '${msg}'\n`;
const EXPIRED_SH = sh('This link has expired or was already used. Get a new one in the app.');
const LIMIT_SH = sh('You already have the maximum number of connected computers. Remove one in the app first.');

const cmdFile = (url) => `@echo off\r\npowershell -NoProfile -ExecutionPolicy Bypass -Command "irm ${url} | iex"\r\nif errorlevel 1 pause\r\n`;
const FILL_RE = /__MAM_(?:SITE|MACHINE|TOKEN|PUBKEY|AGENT_B64|MODE|TARGET|BRAND)__/g;
// The name the installers SAY (config.brand: the deploy's MAM_BRAND), cut to characters that are safe inside the scripts' single
// quotes, and the agents (their one `__MAM_BRAND__` line is filled before they are packed); paths and service names keep their fixed technical names. `brandFile` = the same for the download's file name.
const brandText = () => String(config.brand).replace(/[^A-Za-z0-9 ._-]/g, '').trim() || DEFAULT_BRAND;
const brandFile = () => `connect-${brandText().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'computer'}.cmd`;
const TARGET_OK = /^(?:[A-Za-z0-9.-]{1,253}:[0-9]{1,5})?$/; // '' (a computer) or host:port, the only characters a model target may carry into an installer
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

// The public page for a second PC: type the short code, get the paste line and the download for it (the lookup is GET /c/resolve).
function codePage(nonce = '') {
  const site = JSON.stringify(config.baseUrl).replace(/</g, '\\u003c');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Connect a computer - ${config.brand}</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f4f5f7;color:#1c2330;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:min(560px,92vw);background:#fff;border:1px solid #dde1e8;border-radius:12px;padding:32px 36px;box-shadow:0 4px 24px rgba(20,30,50,.08)}
h1{margin:0 0 4px;font-size:22px}p{margin:0 0 20px;color:#556}
form{display:flex;gap:10px}input{flex:1;min-width:0;font:600 24px/1.2 ui-monospace,Consolas,monospace;letter-spacing:.12em;text-transform:uppercase;padding:10px 14px;border:1px solid #b9c0cc;border-radius:8px}
button,a.b{font:600 15px/1 system-ui,sans-serif;padding:12px 18px;border:0;border-radius:8px;background:#2f6fed;color:#fff;cursor:pointer;text-decoration:none;display:inline-block}
a.b.alt,button.alt{background:#e6e9f0;color:#1c2330}.msg{margin:16px 0 0;color:#a33}
pre{margin:14px 0 0;padding:14px;background:#f0f2f6;border:1px solid #dde1e8;border-radius:8px;white-space:pre-wrap;word-break:break-all;font:14px/1.5 ui-monospace,Consolas,monospace}
.row{display:flex;gap:10px}[hidden]{display:none!important}
</style></head><body><main>
<h1>${config.brand}</h1><p>Connect this computer.</p>
<form id="f"><input id="c" maxlength="12" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="ABC-DEF" aria-label="Code" autofocus><button type="submit">Continue</button></form>
<div id="ok" hidden><p>Download the file, open it, and choose Yes.</p><div class="row"><a id="dl" class="b" download="${brandFile()}">Download</a><button id="cp" class="alt" type="button">Copy the line instead</button></div><pre id="l" hidden></pre><p id="lh" hidden>Right-click the Start button, choose Terminal (Admin), choose Yes, paste the line and press Enter.</p></div>
<p class="msg" id="m" hidden></p>
</main><script${nonce ? ` nonce="${nonce}"` : ''}>
var S=${site},f=document.getElementById('f'),c=document.getElementById('c'),m=document.getElementById('m'),ok=document.getElementById('ok');
f.onsubmit=function(e){e.preventDefault();m.hidden=true;ok.hidden=true;
fetch('/c/resolve?code='+encodeURIComponent(c.value),{cache:'no-store'}).then(function(r){return r.json().catch(function(){return{}}).then(function(j){
if(r.ok&&j.code){var u=S+'/c/'+j.code+'.ps1';document.getElementById('l').textContent='powershell -c "irm '+u+' | iex"';document.getElementById('dl').href=S+'/c/'+j.code+'.cmd';f.hidden=true;ok.hidden=false}
else{m.textContent=r.status===429?'Too many tries. Wait a few minutes.':'That code did not work.';m.hidden=false}})}).catch(function(){m.textContent='That code did not work.';m.hidden=false})};
document.getElementById('cp').onclick=function(){var l=document.getElementById('l'),t=l.textContent,b=this;l.hidden=false;document.getElementById('lh').hidden=false;(navigator.clipboard?navigator.clipboard.writeText(t):Promise.reject()).then(function(){b.textContent='Copied'},function(){var r=document.createRange();r.selectNodeContents(document.getElementById('l'));var s=getSelection();s.removeAllRanges();s.addRange(r)})};
</script></body></html>`;
}

const on = (req, reply, done) => done(connectEnabled() ? undefined : nope());

async function postCode(req) {
  const os = String(req.body?.os || '');
  if (!OSES.includes(os)) throw new ApiError(400, 'bp_connect_bad', 'Unknown operating system.');
  const purpose = req.body?.purpose === undefined ? 'computer' : String(req.body.purpose);
  if (!['computer', 'model'].includes(purpose)) throw new ApiError(400, 'bp_connect_bad', 'Unknown purpose.');
  const target = purpose === 'model' ? parseTarget(req.body?.target) : null; // 422 before anything is made
  const { pubkey } = await projectBridge({ op: 'connect_key', host: SANDBOX_HOST }, req.user.id);
  const { code, expires, short } = createCode(req.user.id, os, String(pubkey || ''), { purpose, target: target ? `${target.host}:${target.port}` : '' });
  syncMachines(req.user.id).catch(() => {}); // the workspace is running here: catch up on a register / remove it slept through
  const url = `${config.baseUrl}/c/${code}.${os === 'windows' ? 'ps1' : 'sh'}`;
  const line = os === 'windows' ? `powershell -c "irm ${url} | iex"` : `curl -fsSL ${url} | sh`;
  // `now`: the page counts the line's life from OUR clock, never its own (a dual-boot PC in Windows runs hours off: the line read as expired at once, 2026-12-17)
  return { ok: true, code, short, url, line, expires, now: Math.floor(Date.now() / 1000), download: os === 'windows' ? `${config.baseUrl}/c/${code}.cmd` : '' };
}

function getMachines(req) {
  const live = new Set(connectedMachineIds(req.user.id));
  return { ok: true, machines: listMachines(req.user.id).map((m) => ({ id: m.id, name: m.name, os: m.os, flavor: m.flavor, ssh_user: m.ssh_user, connected: live.has(m.id), last_seen: m.last_seen, created: m.created })) };
}

// The SPA shape of one model connection. state = the machine's agent has a control socket right now.
function modelOut(m, live) {
  return { id: m.id, name: m.name, machine: m.machine, machine_id: m.machine_id, target: m.target, runtime: m.runtime, state: live.has(m.machine_id) ? 'connected' : 'offline', models: m.models, checked_at: m.checked_at };
}
// A connection that was never probed (a new machine's installer just finished) is probed once its agent is up, in the background.
function getModels(req) {
  const uid = req.user.id;
  const live = new Set(connectedMachineIds(uid));
  const rows = listModels(uid);
  for (const m of rows) {
    if (!m.checked_at && live.has(m.machine_id) && !isProbing(m.id)) syncMachines(uid).then(() => probeModel(uid, m.id)).catch(() => {});
  }
  return { ok: true, models: rows.map((m) => modelOut(m, live)) };
}
// sync (ssh config + OpenCode config) then discover; a failure is reported, never thrown: the row stays and shows offline
async function syncAndProbe(uid, id) {
  let probe_error = '';
  try { await syncMachines(uid); await probeModel(uid, id); } catch (e) { probe_error = String(e?.message || 'could not check the model server'); }
  const m = modelById(uid, id);
  return { ok: true, model: m ? modelOut(m, new Set(connectedMachineIds(uid))) : null, ...(probe_error ? { probe_error } : {}) };
}
async function postModel(req) {
  const id = addModel(req.user.id, req.body?.machine_id, req.body?.target);
  if (!id) throw nope();
  return syncAndProbe(req.user.id, id);
}
async function postModelRefresh(req) {
  const m = modelById(req.user.id, req.body?.id);
  if (!m) throw nope();
  return syncAndProbe(req.user.id, m.id);
}
async function postModelRemove(req) {
  const r = removeModel(req.user.id, req.body?.id);
  if (!r) throw nope();
  if (r.machine) dropMachine(req.user.id, r.machine);
  await syncMachines(req.user.id).catch(() => {});
  return { ok: true };
}

async function postRemove(req) {
  const sibs = systemIds(req.user.id, req.body?.id).filter((n) => n !== Number(req.body?.id)); // the other systems of the same computer
  const row = removeMachine(req.user.id, req.body?.id);
  if (!row) throw nope();
  dropMachine(req.user.id, row.name, 4001, 'removed', row.id); // this system only: its siblings stay
  // its projects' context.md drops the line; a project that held only this system keeps the computer through a sibling
  const paths = sibs.length ? replaceMachine(req.user.id, row.id, sibs[0]) : detachMachine(req.user.id, row.id);
  for (const p of paths) await deliverContext(req.user.id, p).catch(() => false);
  await syncMachines(req.user.id).catch(() => {}); // best effort: a stopped sandbox is re-synced the next time it is told
  return { ok: true };
}

async function postRename(req) {
  const r = renameMachine(req.user.id, req.body?.id, req.body?.name);
  if (!r) throw nope();
  if (r.name !== r.old) {
    dropMachine(req.user.id, r.old, 4002, 'renamed'); // every system of it: each agent redials at once and comes back under the new name
    for (const p of projectsWithMachine(req.user.id, r.id)) await deliverContext(req.user.id, p).catch(() => false); // context.md names it
    await syncMachines(req.user.id).catch(() => {}); // the sandbox's ssh config follows
  }
  return { ok: true, name: r.name };
}

export async function connectRoutes(app) {
  app.post('/connect/code', { preHandler: on }, postCode);
  app.get('/connect/machines', { preHandler: on }, getMachines);
  app.post('/connect/remove', { preHandler: on }, postRemove);
  app.post('/connect/rename', { preHandler: on }, postRename);
  app.get('/connect/models', { preHandler: on }, getModels);
  app.post('/connect/model', { preHandler: on }, postModel);
  app.post('/connect/model/refresh', { preHandler: on }, postModelRefresh);
  app.post('/connect/model/remove', { preHandler: on }, postModelRemove);
}

// GET /c/<code>.sh: the Mac / Linux installer (connect/unix/install.sh) for a mac or linux code, agent.py embedded as base64.
function unixInstaller(code) {
  if (!connectEnabled()) return EXPIRED_SH;
  const r = redeem(code, ['mac', 'linux']);
  if (r.reason) return r.reason === 'limit' ? LIMIT_SH : EXPIRED_SH;
  let tpl; let agent;
  try {
    tpl = readFileSync(`${ROOT}connect/unix/install.sh`, 'utf8');
    agent = Buffer.from(readFileSync(`${ROOT}connect/unix/agent.py`, 'utf8').replaceAll('__MAM_BRAND__', brandText()));
  } catch { return sh('The installer is not available yet.'); }
  const fill = { __MAM_SITE__: config.baseUrl, __MAM_MACHINE__: String(r.machineId), __MAM_TOKEN__: r.token, __MAM_PUBKEY__: r.pubkey, __MAM_AGENT_B64__: agent.toString('base64'), __MAM_MODE__: r.purpose, __MAM_TARGET__: r.target, __MAM_BRAND__: brandText() };
  // each value lands inside single quotes in a shell script: one that could close the quote is refused, never escaped
  if (Object.values(fill).some((v) => /['\\\r\n]/.test(v)) || !TARGET_OK.test(r.target)) return sh('The installer is not available yet.');
  return tpl.replace(FILL_RE, (k) => fill[k]);
}

export async function installerRoutes(app) {
  app.get('/c', (req, reply) => {
    if (!connectEnabled()) return reply.code(404).type('text/plain').send('not found');
    return reply.header('Cache-Control', 'no-store').type('text/html; charset=utf-8').send(codePage(req.cspNonce));
  });
  app.get('/c/resolve', (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!connectEnabled()) return reply.code(404).send({ ok: false });
    const r = resolveShort(req.query?.code, req.ip);
    if (r?.limited) return reply.code(429).send({ ok: false });
    return r ? { ok: true, code: r.code } : reply.code(404).send({ ok: false });
  });
  app.get('/c/:file', (req, reply) => {
    reply.header('Cache-Control', 'no-store').type('text/plain; charset=utf-8');
    const m = /^([a-z0-9]{20})\.(ps1|sh|cmd)$/.exec(String(req.params.file));
    if (!m) return /\.sh$/.test(String(req.params.file)) ? EXPIRED_SH : EXPIRED; // a mistyped .sh link is piped into sh: answer in sh
    if (m[2] === 'cmd') { // the download: the same installer line in a batch file; looking never consumes the code
      if (!connectEnabled() || !peekCode(m[1], 'windows')) return EXPIRED;
      return reply.header('Content-Disposition', `attachment; filename="${brandFile()}"`).type('application/octet-stream').send(cmdFile(`${config.baseUrl}/c/${m[1]}.ps1`));
    }
    if (m[2] === 'sh') return unixInstaller(m[1]);
    if (!connectEnabled()) return EXPIRED;
    const r = redeem(m[1], 'windows');
    if (r.reason) return r.reason === 'limit' ? LIMIT : EXPIRED;
    let tpl; let agent;
    try {
      tpl = readFileSync(`${ROOT}connect/windows/install.ps1`, 'utf8');
      agent = Buffer.from(readFileSync(`${ROOT}connect/windows/agent.ps1`, 'utf8').replaceAll('__MAM_BRAND__', brandText()));
    } catch { return reply.code(503).send('The installer is not available yet.'); }
    const fill = { __MAM_SITE__: config.baseUrl, __MAM_MACHINE__: String(r.machineId), __MAM_TOKEN__: r.token, __MAM_PUBKEY__: r.pubkey, __MAM_AGENT_B64__: agent.toString('base64'), __MAM_MODE__: r.purpose, __MAM_TARGET__: r.target, __MAM_BRAND__: brandText() };
    if (!TARGET_OK.test(r.target)) return reply.code(503).send('The installer is not available yet.');
    return tpl.replace(FILL_RE, (k) => fill[k]);
  });
}
