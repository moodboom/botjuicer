// connect.test.js (routes): "Connect a computer" web side (server/routes/connect.js): the three session routes, the public installer link
// GET /c/<code>.ps1, and the installer's POST connect/register. Off (404) unless MAM_CONNECT=1.
import { fakeAgent, resetAgent, addUser, client, freshDb, makeApp, sessionFor } from '../helpers.js';
import { test, before, after, beforeEach, afterEach } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { startFakeDocker } from '../docker-fake.js';

await freshDb();
const C = await import('../../server/lib/connect.js');
const fd = await startFakeDocker();
const PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest mam-connect';
const HK = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIhost';
const INSTALL = fileURLToPath(new URL('../../connect/windows/install.ps1', import.meta.url));
const INSTALL_SH = fileURLToPath(new URL('../../connect/unix/install.sh', import.meta.url));
const AGENT_PY = fileURLToPath(new URL('../../connect/unix/agent.py', import.meta.url));
const base = '/api/bp/v1';
const EXPIRED_SH = /^echo 'This link has expired or was already used\. Get a new one in the app\.'\n$/;
test('the shell of a Windows computer: the installer says it at register, the workspace sign-in (connect_probe) corrects it and names the empty variables; context.md follows', async () => {
  const { u, c } = await member();
  ag.set({ routes: [{ match: 'context.md', lines: ['DELIVERED'] }], ops: { connect_key: { ok: true, pubkey: PUB }, connect_sync: { ok: true, count: 0 }, connect_probe: { ok: true, signed_in: true, error: '', shell: 'unix', detail: 'bash', env_empty: ['TEMP', 'TMP', 'HOME'] } } });
  const m = C.redeemCode(C.createCode(u.id, 'windows', PUB).code);
  await register(m, { name: 'studio-pc', shell: 'powershell' });
  await c('PUT', `${base}/projects/settings`, { project: 'grp/studio-pc', machines: [m.machineId] });
  assert.match(lastContext(), /`ssh studio-pc` .*The shell that answers is PowerShell\. Before any delete/);
  const R = await import('../../server/lib/relay.js');
  assert.deepEqual(await R.checkMachine(u.id, m.machineId), { signed_in: true, error: '', changed: true });
  assert.equal(ag.opsCalls.filter((x) => x.op === 'connect_probe').at(-1).args.name, 'studio-pc');
  const ctx = lastContext();
  assert.match(ctx, /Unix-style shell \(Cygwin, MSYS or Git bash\), NOT cmd or PowerShell/);
  assert.match(ctx, /WARNING: in that session TEMP, TMP are EMPTY, also inside a PowerShell or cmd started from it: `\$env:TEMP\\\*` there is `\\\*`, the whole drive\./);
  assert.equal((await R.checkMachine(u.id, m.machineId)).changed, false);
  // a sign-in that fails is recorded and reported, and the shell stays as it was known
  ag.set({ ops: { connect_key: { ok: true, pubkey: PUB }, connect_sync: { ok: true, count: 0 }, connect_probe: { ok: true, signed_in: false, error: 'Permission denied (publickey).', shell: '', env_empty: [] } } });
  assert.deepEqual(await R.checkMachine(u.id, m.machineId), { signed_in: false, error: 'Permission denied (publickey).', changed: false });
  assert.equal(C.listMachines(u.id)[0].probe_error, 'Permission denied (publickey).');
  assert.equal(C.listMachines(u.id)[0].login_shell, 'unix');
  assert.equal(await R.checkMachine(b.id, m.machineId), null); // not their computer
  // the installer's check: its own token only; no agent socket = not connected, and nothing is probed
  const chk = (tok) => app.inject({ method: 'GET', url: `${base}/connect/check?m=${m.machineId}`, headers: tok ? { authorization: `Bearer ${tok}` } : {} });
  assert.equal((await chk('')).statusCode, 401);
  assert.equal((await chk('x'.repeat(64))).statusCode, 401);
  assert.deepEqual(JSON.parse((await chk(m.token)).body), { ok: true, name: 'studio-pc', connected: false, signin: 'unknown', error: '' });
});

test('the same computer set up again (same hardware id) replaces its earlier entry: name, projects and models kept; another member or another id does not', async () => {
  const { u, c } = await member();
  ag.set({ routes: [{ match: 'context.md', lines: ['DELIVERED'] }], ops: { connect_key: { ok: true, pubkey: PUB }, connect_sync: { ok: true, count: 0 } } });
  const HW = 'ab'.repeat(32);
  const m1 = C.redeemCode(C.createCode(u.id, 'windows', PUB).code);
  assert.deepEqual(JSON.parse((await register(m1, { name: 'studio-pc', hw: HW })).body), { ok: true, name: 'studio-pc', replaced: false });
  await c('PUT', `${base}/projects/settings`, { project: 'grp/again', machines: [m1.machineId] });
  const other = C.redeemCode(C.createCode(u.id, 'windows', PUB).code);
  assert.equal(JSON.parse((await register(other, { name: 'studio-pc', hw: 'cd'.repeat(32) })).body).name, 'studio-pc-2'); // another PC of the same name
  const foreign = C.redeemCode(C.createCode(b.id, 'windows', PUB).code);
  assert.equal(JSON.parse((await register(foreign, { name: 'theirs', hw: HW })).body).replaced, false);
  const m2 = C.redeemCode(C.createCode(u.id, 'windows', PUB).code);
  assert.deepEqual(JSON.parse((await register(m2, { name: 'DESKTOP-NEW', hw: HW, shell: 'cmd' })).body), { ok: true, name: 'studio-pc', replaced: true });
  await new Promise((r) => setTimeout(r, 50)); // the attachments move right after the answer
  assert.deepEqual(C.listMachines(u.id).map((x) => [x.id, x.name]), [[other.machineId, 'studio-pc-2'], [m2.machineId, 'studio-pc']]);
  assert.deepEqual((await c('GET', `${base}/projects/settings?project=grp/again`)).body.machines, [m2.machineId]);
  assert.equal(C.machineForToken(m1.machineId, m1.token), null); // the old installation's agent is refused
  assert.deepEqual(JSON.parse((await register(m2, { name: 'x', hw: HW })).body), { ok: true, name: 'studio-pc', replaced: false }); // registering again changes nothing
  await c('POST', `${base}/connect/remove`, { id: foreign.machineId }); await cb('POST', `${base}/connect/remove`, { id: foreign.machineId });
});


const EXPIRED = /^Write-Host 'This link has expired or was already used\. Get a new one in the app\.' -ForegroundColor Yellow\n$/;
let app, a, b, ca, cb, anon, ag;
before(async () => {
  process.env.MAM_CONNECT = '1';
  app = await makeApp(); a = await addUser(); b = await addUser();
  ca = client(app, await sessionFor(a)); cb = client(app, await sessionFor(b)); anon = client(app, null);
});
after(async () => { delete process.env.MAM_CONNECT; await app.close(); await fd.close(); });
beforeEach(async () => {
  process.env.MAM_CONNECT = '1';
  fd.reset(); (await import('../../server/lib/runtime/index.js')).resetCache(); process.env.MAM_RUNTIME = 'docker';
  for (const u of [a, b]) fd.seed(`mam-sandbox-u${u.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(u.id) }, ip: '127.0.0.1' });
  ag = fakeAgent({ ops: { connect_key: { ok: true, pubkey: PUB }, connect_sync: { ok: true, count: 0 } } }).install();
});
afterEach(() => resetAgent());

// a member of its own (sandbox seeded), so a test that registers machines does not disturb the shared a / b
async function member() {
  const u = await addUser(); fd.seed(`mam-sandbox-u${u.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(u.id) }, ip: '127.0.0.1' });
  return { u, c: client(app, await sessionFor(u)) };
}
const pair = async (c, os = 'windows') => (await c('POST', `${base}/connect/code`, { os })).body;
async function register(m, over = {}) {
  return app.inject({ method: 'POST', url: `${base}/connect/register?m=${m.machineId}`, headers: { authorization: `Bearer ${m.token}`, 'content-type': 'application/json' }, payload: JSON.stringify({ name: 'Beta PC', ssh_user: 'me', ssh_port: 2222, host_key: HK, ...over }) });
}

test('connect/code: windows and mac lines, the key comes from the sandbox (connect_key)', async () => {
  const w = await pair(ca);
  assert.equal(w.ok, true);
  assert.match(w.code, /^[a-z2-9]{20}$/);
  assert.equal(w.url, `http://localhost:3000/c/${w.code}.ps1`);
  assert.equal(w.line, `powershell -c "irm ${w.url} | iex"`);
  assert.ok(w.expires > Date.now() / 1000);
  const m = await pair(ca, 'mac');
  assert.equal(m.line, `curl -fsSL http://localhost:3000/c/${m.code}.sh | sh`);
  assert.equal(ag.opsCalls[0].op, 'connect_key');
  assert.equal((await ca('POST', `${base}/connect/code`, { os: 'beos' })).status, 400);
});

test('connect/code: a sandbox that is not running fails with the bridge error, not a code', async () => {
  fd.reset();
  const r = await ca('POST', `${base}/connect/code`, { os: 'windows' });
  assert.ok(r.status >= 400 && !r.body.code?.startsWith?.('bp_connect'), JSON.stringify(r.body));
  assert.equal(r.body.ok, undefined);
});

test('GET /c/<code>.ps1: a bad, unknown, used or wrong-OS link is the yellow one-liner (200); a good one is redeemed once', async () => {
  for (const f of ['nonsense.ps1', `${'a'.repeat(20)}.ps1`, 'x.txt']) {
    const r = await anon('GET', `/c/${f}`);
    assert.equal(r.status, 200, f);
    assert.match(r.headers['content-type'], /^text\/plain; charset=utf-8/);
    assert.match(r.text, EXPIRED, f);
  }
  const mac = await pair(ca, 'mac');
  assert.match((await anon('GET', `/c/${mac.code}.ps1`)).text, EXPIRED); // a mac code on the .ps1 door
  assert.equal((await anon('GET', `/c/${mac.code}.sh`)).status, 200); // a mac code on the .sh door is redeemed there (tested below)
  const w = await pair(ca);
  const r = await anon('GET', `/c/${w.code}.ps1`);
  assert.equal(r.headers['cache-control'], 'no-store');
  if (existsSync(INSTALL)) {
    assert.equal(r.status, 200);
    assert.ok(!/__MAM_(SITE|MACHINE|TOKEN|PUBKEY|AGENT_B64)__/.test(r.text), 'every placeholder is filled');
    const tpl = readFileSync(INSTALL, 'utf8');
    if (tpl.includes('__MAM_PUBKEY__')) assert.ok(r.text.includes(PUB));
    if (tpl.includes('__MAM_TOKEN__')) assert.match(r.text, /[0-9a-f]{64}/);
    if (tpl.includes('__MAM_AGENT_B64__')) assert.ok(r.text.includes(Buffer.from(readFileSync(INSTALL.replace('install.ps1', 'agent.ps1'), 'utf8').replaceAll('__MAM_BRAND__', 'my AI mind')).toString('base64')));
    if (tpl.includes('__MAM_SITE__')) assert.ok(r.text.includes('http://localhost:3000'));
  } else {
    assert.equal(r.status, 503);
  }
  assert.match((await anon('GET', `/c/${w.code}.ps1`)).text, EXPIRED); // single use
});

test('GET /c/<code>.sh: mac and linux codes give the filled unix installer once; bad, used and windows codes give the echo sentence; os is stored per choice', async () => {
  for (const f of ['nonsense.sh', `${'a'.repeat(20)}.sh`]) {
    const r = await anon('GET', `/c/${f}`);
    assert.equal(r.status, 200, f);
    assert.match(r.headers['content-type'], /^text\/plain; charset=utf-8/);
    assert.match(r.text, EXPIRED_SH, f); // every .sh name answers in sh, a mistyped one too: it is piped into sh
  }
  const { c: ca2 } = await member(); // (shadows nothing: the shared `ca` stays untouched)
  const win = await pair(ca2);
  assert.match((await anon('GET', `/c/${win.code}.sh`)).text, EXPIRED_SH); // a windows code on the .sh door, without burning it
  assert.ok(C.peekCode(win.code, 'windows'));
  const tpl = readFileSync(INSTALL_SH, 'utf8');
  const agentB64 = Buffer.from(readFileSync(AGENT_PY, 'utf8').replaceAll('__MAM_BRAND__', 'my AI mind')).toString('base64'); // the agent says the site's name (helpers.js: MAM_BRAND)
  for (const os of ['mac', 'linux']) {
    const w = await pair(ca2, os);
    assert.equal(w.line, `curl -fsSL http://localhost:3000/c/${w.code}.sh | sh`);
    assert.equal(w.download, '');
    assert.match((await anon('GET', `/c/${w.code}.ps1`)).text, EXPIRED); // not on the Windows door
    const r = await anon('GET', `/c/${w.code}.sh`);
    assert.equal(r.status, 200);
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.ok(!/__MAM_(SITE|MACHINE|TOKEN|PUBKEY|AGENT_B64)__/.test(r.text), 'every placeholder is filled');
    assert.ok(r.text.includes(PUB) && r.text.includes(agentB64) && r.text.includes("SITE='http://localhost:3000'"));
    assert.ok(tpl.includes('__MAM_PUBKEY__') && tpl.includes('__MAM_AGENT_B64__') && tpl.includes('__MAM_TOKEN__'));
    const token = /TOKEN='([0-9a-f]{64})'/.exec(r.text)[1];
    const machineId = Number(/MACHINE='(\d+)'/.exec(r.text)[1]);
    assert.match((await anon('GET', `/c/${w.code}.sh`)).text, EXPIRED_SH); // single use
    assert.equal((await register({ machineId, token }, { name: `My ${os}` })).statusCode, 200);
    assert.equal((await ca2('GET', `${base}/connect/machines`)).body.machines.find((q) => q.id === machineId).os, os);
  }
});

test('connect/rename: slug and de-dup like register, 422 for a name with nothing usable, 404 for a foreign or unknown id; ssh config and context follow', async () => {
  ag.set({ routes: [{ match: 'context.md', lines: ['DELIVERED'] }] });
  const { u: a, c: ca } = await member(); const { u: b, c: cb } = await member();
  const m1 = C.redeemCode(C.createCode(a.id, 'linux', PUB).code); await register(m1, { name: 'Rename One' });
  const m2 = C.redeemCode(C.createCode(a.id, 'mac', PUB).code); await register(m2, { name: 'Rename Two' });
  const theirs = C.redeemCode(C.createCode(b.id, 'windows', PUB).code); await register(theirs, { name: 'Rename One' });
  const put = (c, body) => c('PUT', `${base}/projects/settings`, { project: 'grp/ren', ...body });
  await put(ca, { machines: [m1.machineId] });
  const rn = (c, id, name) => c('POST', `${base}/connect/rename`, { id, name });
  let r = await rn(ca, m1.machineId, '  My Linux Box!  ');
  assert.deepEqual([r.status, r.body], [200, { ok: true, name: 'my-linux-box' }]);
  assert.equal((await rn(ca, m2.machineId, 'my-linux-box')).body.name, 'my-linux-box-2'); // taken by another of the member's machines
  assert.equal((await rn(ca, m1.machineId, 'MY LINUX BOX')).body.name, 'my-linux-box'); // itself is not a clash
  assert.equal((await rn(cb, theirs.machineId, 'my-linux-box')).body.name, 'my-linux-box'); // another member's names are their own
  for (const bad of ['', '   ', '!!!', null, 5, undefined]) assert.equal((await rn(ca, m1.machineId, bad)).status, 422, String(bad));
  assert.equal((await rn(ca, theirs.machineId, 'x')).status, 404);
  assert.equal((await rn(ca, 999999, 'x')).status, 404);
  assert.equal((await rn(ca, 'nope', 'x')).status, 404);
  assert.equal((await ca('GET', `${base}/connect/machines`)).body.machines.find((q) => q.id === m1.machineId).name, 'my-linux-box');
  await new Promise((res) => setTimeout(res, 50));
  assert.ok(ag.opsCalls.filter((c) => c.op === 'connect_sync').at(-1).args.machines.some((q) => q.name === 'my-linux-box'));
  assert.match(lastContext(), /^- Your computer my-linux-box \(Linux, connected through my AI mind\): `ssh my-linux-box` runs commands on it as me\. The shell is that account's login shell \(not PowerShell\)/m);
  assert.doesNotMatch(lastContext(), /administrator|powershell -NoProfile/i);
  assert.equal((await ca('POST', `${base}/connect/remove`, { id: m1.machineId })).body.ok, true); // the project still held its id: remove detaches
  assert.equal((await ca('POST', `${base}/connect/remove`, { id: m2.machineId })).body.ok, true);
  assert.equal((await anon('POST', `${base}/connect/rename`, { id: 1, name: 'x' })).status, 401);
  assert.equal((await ca('POST', `${base}/connect/rename`, { id: 1, name: 'x' }, { nonce: '' })).status, 403);
});

test('GET /c/<code>.ps1 at the machine limit answers the maximum-computers sentence', async () => {
  const u = await addUser(); const c = client(app, await sessionFor(u));
  fd.seed(`mam-sandbox-u${u.id}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(u.id) }, ip: '127.0.0.1' });
  for (let i = 0; i < 5; i++) { const m = C.redeemCode(C.createCode(u.id, 'windows', PUB).code); C.registerMachine(m.machineId, m.token, { name: `p${i}`, ssh_user: 'me', ssh_port: 22, host_key: HK }); }
  const w = await pair(c);
  assert.equal(w.ok, true);
  assert.match((await anon('GET', `/c/${w.code}.ps1`)).text, /maximum number of connected computers/);
});

test('register -> machines -> remove; another member never sees or removes it; sandbox is synced', async () => {
  const m = C.redeemCode(C.createCode(a.id, 'windows', PUB).code);
  assert.equal((await app.inject({ method: 'POST', url: `${base}/connect/register?m=${m.machineId}`, payload: {} })).statusCode, 401);
  assert.equal((await register({ ...m, token: 'f'.repeat(64) })).statusCode, 401);
  assert.equal((await register(m, { host_key: 'bad' })).statusCode, 400);
  const ok = await register(m);
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(JSON.parse(ok.body), { ok: true, name: 'beta-pc', replaced: false });
  await new Promise((r) => setTimeout(r, 100));
  const sync = ag.opsCalls.filter((c) => c.op === 'connect_sync').at(-1);
  assert.deepEqual(sync.args.machines, [{ name: 'beta-pc', ssh_user: 'me', ssh_port: 2222, host_key: HK }]);
  const list = (await ca('GET', `${base}/connect/machines`)).body;
  assert.equal(list.ok, true);
  assert.deepEqual(list.machines.map((x) => [x.id, x.name, x.os, x.ssh_user, x.connected]), [[m.machineId, 'beta-pc', 'windows', 'me', false]]);
  assert.ok(!JSON.stringify(list).includes(m.token) && !JSON.stringify(list).includes('token_hash'));
  assert.deepEqual((await cb('GET', `${base}/connect/machines`)).body.machines, []);
  assert.equal((await cb('POST', `${base}/connect/remove`, { id: m.machineId })).status, 404);
  assert.equal((await ca('GET', `${base}/connect/machines`)).body.machines.length, 1);
  assert.equal((await ca('POST', `${base}/connect/remove`, { id: m.machineId })).body.ok, true);
  assert.deepEqual((await ca('GET', `${base}/connect/machines`)).body.machines, []);
  assert.equal((await register(m)).statusCode, 401); // its token is dead
  assert.equal((await ca('POST', `${base}/connect/remove`, { id: m.machineId })).status, 404);
});

// the context.md the last delivery wrote (the fake agent captures the exec script, which carries it base64)
const lastContext = () => { const sc = ag.calls.filter((c) => /context\.md/.test(c.script)).at(-1)?.script || ''; const m = /printf %s '([A-Za-z0-9+/=]+)'/.exec(sc); return m ? Buffer.from(m[1], 'base64').toString() : ''; };
const SSH_LINE = /^- Your computer beta-pc \(Windows, connected through my AI mind\): `ssh beta-pc` runs commands on it as me \(administrator\)\. Which shell answers there is not known .*print the resolved path first.*`scp -O`/m;

test('project settings machines: own ids kept, foreign / unknown dropped; context.md gets one line; remove detaches and refreshes', async () => {
  ag.set({ routes: [{ match: 'context.md', lines: ['DELIVERED'] }] });
  const mine = C.redeemCode(C.createCode(a.id, 'windows', PUB).code); await register(mine);
  const theirs = C.redeemCode(C.createCode(b.id, 'windows', PUB).code); await register(theirs);
  const put = (c, body) => c('PUT', `${base}/projects/settings`, { project: 'grp/pc', ...body });
  let r = await put(ca, { machines: [mine.machineId, theirs.machineId, 9999, 'x', mine.machineId] });
  assert.deepEqual([r.status, r.body.machines, r.body.delivered], [200, [mine.machineId], true]);
  assert.match(lastContext(), SSH_LINE);
  assert.equal((await ca('GET', `${base}/projects/settings?project=grp/pc`)).body.machines.length, 1);
  assert.equal((await put(ca, { machines: 'nope' })).status, 422);
  assert.equal((await put(ca, { name_depth: 1 })).body.machines.length, 1); // other saves leave it
  assert.equal((await put(cb, { machines: [mine.machineId] })).body.machines.length, 0); // b cannot attach a's machine
  assert.deepEqual((await put(ca, { machines: [] })).body.machines, []);
  assert.doesNotMatch(lastContext(), /Your computer/);
  await put(ca, { machines: [mine.machineId] });
  assert.equal((await ca('POST', `${base}/connect/remove`, { id: mine.machineId })).body.ok, true);
  assert.deepEqual((await ca('GET', `${base}/projects/settings?project=grp/pc`)).body.machines, []);
  assert.doesNotMatch(lastContext(), /Your computer/);
});

test('one computer, several systems: one name; attaching acts on the computer; one context.md block; one Host block with a key per system; rename and remove', async () => {
  ag.set({ routes: [{ match: 'context.md', lines: ['DELIVERED'] }] });
  const { u, c } = await member();
  const HW2 = 'cd'.repeat(32), HK2 = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIsecond';
  const win = C.redeemCode(C.createCode(u.id, 'windows', PUB).code); await register(win, { name: 'Gamma', hw: HW2, shell: 'powershell' });
  const lin = C.redeemCode(C.createCode(u.id, 'linux', PUB).code);
  const r2 = JSON.parse((await register(lin, { name: 'gamma', hw: HW2, flavor: 'arch', host_key: HK2 })).body);
  assert.deepEqual([r2.name, r2.replaced], ['gamma', false]);
  const list = (await c('GET', `${base}/connect/machines`)).body.machines;
  assert.deepEqual(list.map((m) => [m.name, m.os, m.flavor]), [['gamma', 'windows', ''], ['gamma', 'linux', 'arch']]);
  const put = (body) => c('PUT', `${base}/projects/settings`, { project: 'grp/gamma', ...body });
  assert.deepEqual((await put({ machines: [lin.machineId] })).body.machines, [win.machineId, lin.machineId]); // one id brings the whole computer
  const ctx = lastContext();
  assert.equal((ctx.match(/Your computer gamma/g) || []).length, 1);
  assert.match(ctx, /one computer with 2 systems; only one runs at a time, and `ssh gamma` reaches whichever is running\. Before running commands there, check which one with `mam-connect which gamma`/);
  assert.match(ctx, /^ {2}- Windows: ssh signs in as me \(administrator\)\. The shell that answers is PowerShell\./m);
  assert.match(ctx, /^ {2}- Linux \(arch\): ssh signs in as me\. The shell is that account's login shell/m);
  await new Promise((res) => setTimeout(res, 50));
  const sync = ag.opsCalls.filter((x) => x.op === 'connect_sync').at(-1).args.machines;
  assert.equal(sync.length, 1);
  assert.deepEqual([sync[0].name, sync[0].host_keys.sort()], ['gamma', [HK, HK2].sort()]);
  assert.equal((await c('POST', `${base}/connect/rename`, { id: win.machineId, name: 'Panther' })).body.name, 'panther');
  assert.deepEqual((await c('GET', `${base}/connect/machines`)).body.machines.map((m) => m.name), ['panther', 'panther']);
  assert.match(lastContext(), /Your computer panther .*one computer with 2 systems/);
  assert.equal((await c('POST', `${base}/connect/remove`, { id: win.machineId })).body.ok, true); // one system only
  assert.deepEqual((await c('GET', `${base}/connect/machines`)).body.machines.map((m) => m.id), [lin.machineId]);
  assert.deepEqual((await c('GET', `${base}/projects/settings?project=grp/gamma`)).body.machines, [lin.machineId]);
  assert.match(lastContext(), /^- Your computer panther \(Linux, connected through my AI mind\): `ssh panther` runs commands on it as me\. The shell is/m); // back to the single-system line
});

test('everything is 404 not found while MAM_CONNECT is unset', async () => {
  process.env.MAM_CONNECT = '';
  assert.equal((await ca('POST', `${base}/connect/code`, { os: 'windows' })).status, 404);
  assert.equal((await ca('GET', `${base}/connect/machines`)).status, 404);
  assert.equal((await ca('POST', `${base}/connect/remove`, { id: 1 })).status, 404);
  assert.equal((await ca('POST', `${base}/connect/rename`, { id: 1, name: 'x' })).status, 404);
  assert.match((await app.inject({ method: 'GET', url: `/c/${'a'.repeat(20)}.sh` })).body, EXPIRED_SH);
  const r = await app.inject({ method: 'POST', url: `${base}/connect/register?m=1`, headers: { authorization: 'Bearer x' }, payload: {} });
  assert.equal(r.statusCode, 404);
  const w = (await app.inject({ method: 'GET', url: `/c/${'a'.repeat(20)}.ps1` }));
  assert.equal(w.statusCode, 200); assert.match(w.body, EXPIRED);
});

test('the session routes need a login and the CSRF nonce', async () => {
  assert.equal((await anon('GET', `${base}/connect/machines`)).status, 401);
  assert.equal((await anon('POST', `${base}/connect/code`, { os: 'windows' })).status, 401);
  assert.equal((await anon('POST', `${base}/connect/remove`, { id: 1 })).status, 401);
  for (const [path, body] of [['code', { os: 'windows' }], ['remove', { id: 1 }]]) {
    const r = await ca('POST', `${base}/connect/${path}`, body, { nonce: '' });
    assert.equal(r.status, 403, path); assert.equal(r.body.code, 'rest_cookie_invalid_nonce');
  }
});

test('GET /c/<code>.cmd: a batch file attachment (CRLF) running the .ps1 line; looking does not consume the code; a bad code is the expired sentence', async () => {
  const w = await pair(ca);
  const r = await anon('GET', `/c/${w.code}.cmd`);
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-disposition'], 'attachment; filename="connect-my-ai-mind.cmd"');
  assert.equal(r.text, `@echo off\r\npowershell -NoProfile -ExecutionPolicy Bypass -Command "irm http://localhost:3000/c/${w.code}.ps1 | iex"\r\nif errorlevel 1 pause\r\n`);
  assert.equal(w.download, `http://localhost:3000/c/${w.code}.cmd`);
  assert.equal((await anon('GET', `/c/${w.code}.cmd`)).status, 200); // still there
  assert.ok(C.peekCode(w.code, 'windows'));
  await anon('GET', `/c/${w.code}.ps1`); // the .ps1 consumes it
  assert.match((await anon('GET', `/c/${w.code}.cmd`)).text, EXPIRED);
  for (const f of ['x.cmd', `${'a'.repeat(20)}.cmd`]) assert.match((await anon('GET', `/c/${f}`)).text, EXPIRED);
  const mac = await pair(ca, 'mac');
  assert.match((await anon('GET', `/c/${mac.code}.cmd`)).text, EXPIRED);
});

test('GET /c/resolve: the short code gives the long one (case, hyphen, space ignored), is not consumed, wrong and expired give 404', async () => {
  const w = await pair(ca);
  assert.match(w.short, /^[A-HJ-KM-NP-Z2-9]{3}-[A-HJ-KM-NP-Z2-9]{3}$/);
  const ip = '10.9.0.1';
  for (const q of [w.short, w.short.toLowerCase(), w.short.replace('-', ' '), w.short.replace('-', '')]) {
    const r = await anon('GET', `/c/resolve?code=${encodeURIComponent(q)}`, undefined, { ip });
    assert.equal(r.status, 200, q);
    assert.equal(r.body.code, w.code);
  }
  assert.equal((await anon('GET', '/c/resolve?code=ZZZ-ZZZ', undefined, { ip })).status, 404);
  assert.equal((await anon('GET', '/c/resolve', undefined, { ip })).status, 404);
  assert.ok(C.peekCode(w.code, 'windows'));
  const { run } = await import('../../server/lib/db.js');
  run('UPDATE connect_codes SET expires = 1 WHERE uid = :u', { u: a.id });
  assert.equal((await anon('GET', `/c/resolve?code=${w.short}`, undefined, { ip })).status, 404);
});

test('GET /c/resolve: 10 wrong tries per IP then 429 (even for a right code); another IP is unaffected', async () => {
  const w = await pair(ca);
  const ip = '10.9.0.2';
  for (let i = 0; i < 10; i++) assert.equal((await anon('GET', '/c/resolve?code=AAA-AAA', undefined, { ip })).status, 404);
  assert.equal((await anon('GET', `/c/resolve?code=${w.short}`, undefined, { ip })).status, 429);
  assert.equal((await anon('GET', `/c/resolve?code=${w.short}`, undefined, { ip: '10.9.0.3' })).status, 200);
});

test('GET /c: the code page is HTML; off without MAM_CONNECT', async () => {
  const r = await anon('GET', '/c');
  assert.equal(r.status, 200);
  assert.match(r.headers['content-type'], /^text\/html/);
  assert.ok(r.text.includes('my AI mind') && r.text.includes('/c/resolve'));
  assert.equal((await anon('GET', '/c/')).status, 200);
  delete process.env.MAM_CONNECT;
  assert.equal((await anon('GET', '/c')).status, 404);
  assert.equal((await anon('GET', '/c/resolve?code=AAA-AAA')).status, 404);
});

// ---- Connect a model (docs/design/connect-model.md) ----
const OLLAMA = { ok: true, runtime: 'ollama', models: [{ id: 'qwen3-coder:30b', ctx: 65536 }, { id: 'llama3:8b', ctx: 8192 }] };
const modelPair = async (c, target, os = 'linux') => (await c('POST', `${base}/connect/code`, { os, purpose: 'model', target }));

test('connect/code purpose model: the target is validated strictly (422), unknown purpose 400, the computer code is unchanged', async () => {
  for (const t of ['', 'localhost', 'localhost:0', 'localhost:65536', 'localhost:99999999', 'a b:1', 'a;rm:1', '$(id):1', 'a"b:1', "a'b:1", 'http://x:1', 'x:1/y', '[::1]:11434', 'a..b:1', '-a:1', 'a-:1', '.a:1', 'a.:1', 'ho st:1', 'x:1:2', ':11434', `${'a'.repeat(64)}:1`, `${'a.'.repeat(130)}b:1`, 'x:١٢', null, 5, { host: 'x' }, undefined]) {
    const r = await modelPair(ca, t);
    assert.equal(r.status, 422, String(t));
    assert.equal(r.body.code, 'bp_connect_target');
  }
  assert.equal((await ca('POST', `${base}/connect/code`, { os: 'linux', purpose: 'banana', target: 'localhost:1' })).status, 400);
  for (const t of ['localhost:11434', '192.168.1.20:1234', 'beta.lan:1', 'a-b.c-d:65535', 'LocalHost:1']) {
    const r = await modelPair(ca, t);
    assert.equal(r.status, 200, t);
    assert.equal(r.body.line, `curl -fsSL http://localhost:3000/c/${r.body.code}.sh | sh`);
  }
  assert.equal((await ca('POST', `${base}/connect/code`, { os: 'linux' })).status, 200); // no purpose = a computer
});

test('model installers: .sh and .ps1 carry the mode and target; a computer code carries none', async () => {
  const { c } = await member();
  const m = (await modelPair(c, 'localhost:11434')).body;
  const sh = (await anon('GET', `/c/${m.code}.sh`)).text;
  assert.ok(sh.includes("PURPOSE='model'") && sh.includes("TARGET='localhost:11434'"));
  assert.ok(!/__MAM_(SITE|MACHINE|TOKEN|PUBKEY|AGENT_B64|MODE|TARGET)__/.test(sh));
  const comp = (await pair(c, 'linux'));
  const csh = (await anon('GET', `/c/${comp.code}.sh`)).text;
  assert.ok(csh.includes("PURPOSE='computer'") && csh.includes("TARGET=''"));
  const w = (await modelPair(c, '192.168.1.20:1234', 'windows')).body;
  const ps = (await anon('GET', `/c/${w.code}.ps1`)).text;
  assert.ok(ps.includes("Mode = 'model'; Target = '192.168.1.20:1234'"));
  assert.ok(!/__MAM_(SITE|MACHINE|TOKEN|PUBKEY|AGENT_B64|MODE|TARGET)__/.test(ps));
});

// the installer's key step (section 4 of install.sh) run for real in sh against a temp authorized_keys
async function keyStep(purpose, target, authorized) {
  const { mkdtempSync, writeFileSync, mkdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const tpl = readFileSync(INSTALL_SH, 'utf8');
  const step = tpl.slice(tpl.indexOf('	# 4. the workspace'), tpl.indexOf('	# 5. the agent'));
  const home = mkdtempSync(`${tmpdir()}/ik-`);
  mkdirSync(`${home}/.ssh`);
  if (authorized !== null) writeFileSync(`${home}/.ssh/authorized_keys`, authorized);
  execFileSync('sh', ['-eu', '-c', `say() { :; }\nPUBKEY='${PUB}'\nPURPOSE='${purpose}'\nTARGET='${target}'\nHOME_DIR='${home}'\n${step}`]);
  return readFileSync(`${home}/.ssh/authorized_keys`, 'utf8');
}
test('install.sh key line: model mode = restrict,port-forwarding,permitopen; a plain line stays; targets merge; computer mode upgrades', async () => {
  const R = (t) => `restrict,port-forwarding,permitopen="${t}" ${PUB}\n`;
  assert.equal(await keyStep('model', 'localhost:11434', null), R('localhost:11434'));
  assert.equal(await keyStep('model', 'localhost:11434', 'ssh-rsa AAAAother me@x\n'), `ssh-rsa AAAAother me@x\n${R('localhost:11434')}`);
  assert.equal(await keyStep('model', 'localhost:11434', `${PUB}\n`), `${PUB}\n`, 'a connected computer stays a computer');
  assert.equal(await keyStep('model', 'localhost:11434', R('localhost:11434')), R('localhost:11434'), 'idempotent');
  assert.equal(await keyStep('model', '10.0.0.5:1234', R('localhost:11434')), `restrict,port-forwarding,permitopen="localhost:11434",permitopen="10.0.0.5:1234" ${PUB}\n`);
  assert.equal(await keyStep('computer', '', R('localhost:11434')), `${PUB}\n`, 'a computer install over a model-only key');
  assert.equal(await keyStep('computer', '', null), `${PUB}\n`);
  assert.equal(await keyStep('computer', '', `${PUB}\n`), `${PUB}\n`);
});

test('model-only machine: absent from machines, context.md and project settings; models list, sync, probe, refresh, remove, tenancy', async () => {
  ag.set({ routes: [{ match: 'context.md', lines: ['DELIVERED'] }], ops: { connect_key: { ok: true, pubkey: PUB }, connect_sync: { ok: true, count: 1 }, model_probe: OLLAMA } });
  const { u, c } = await member(); const other = await member();
  const code = (await modelPair(c, 'localhost:11434')).body.code;
  const r = C.redeemCode(code);
  assert.deepEqual([r.purpose, r.target], ['model', 'localhost:11434']);
  assert.deepEqual((await c('GET', `${base}/connect/models`)).body.models, [], 'invisible until the installer registered it');
  assert.equal((await register(r, { name: 'Model Box' })).statusCode, 200);
  assert.deepEqual((await c('GET', `${base}/connect/machines`)).body.machines, [], 'a model-only machine is not a computer');
  let list = (await c('GET', `${base}/connect/models`)).body;
  assert.equal(list.ok, true);
  assert.equal(list.models.length, 1);
  const m = list.models[0];
  assert.deepEqual([m.name, m.machine, m.target, m.runtime, m.state, m.models], ['model-box', 'model-box', 'localhost:11434', 'ollama', 'offline', []]);
  // the ssh config block is synced (the forward needs it) and carries the model list
  await new Promise((res) => setTimeout(res, 100));
  const sync = ag.opsCalls.filter((x) => x.op === 'connect_sync').at(-1);
  assert.deepEqual(sync.args.machines.map((x) => x.name), ['model-box']);
  assert.deepEqual(sync.args.models.map((x) => [x.id, x.machine, x.host, x.port]), [[m.id, 'model-box', 'localhost', 11434]]);
  // never a computer line in a project's context.md, and its id cannot be attached to a project
  const put = await c('PUT', `${base}/projects/settings`, { project: 'grp/mo', machines: [r.machineId] });
  assert.deepEqual(put.body.machines, []);
  assert.doesNotMatch(lastContext(), /Your computer|ssh model-box/);
  // refresh probes through the sandbox and stores the result
  const rf = await c('POST', `${base}/connect/model/refresh`, { id: m.id });
  assert.equal(rf.status, 200);
  assert.deepEqual(rf.body.model.models, OLLAMA.models);
  assert.equal(ag.opsCalls.filter((x) => x.op === 'model_probe').at(-1).args.conn, m.id);
  assert.deepEqual((await c('GET', `${base}/connect/models`)).body.models[0].models, OLLAMA.models);
  // a failing probe is reported, the row and its last list stay
  ag.set({ ops: { connect_key: { ok: true, pubkey: PUB }, connect_sync: { ok: true, count: 1 }, model_probe: { ok: false, error: 'model-box is offline' } } });
  const bad = await c('POST', `${base}/connect/model/refresh`, { id: m.id });
  assert.deepEqual([bad.status, bad.body.ok, bad.body.probe_error], [200, true, 'model-box is offline']);
  assert.equal(bad.body.model.models.length, 2);
  // tenancy: another member sees nothing and gets 404
  assert.deepEqual((await other.c('GET', `${base}/connect/models`)).body.models, []);
  for (const path of ['model/refresh', 'model/remove']) assert.equal((await other.c('POST', `${base}/connect/${path}`, { id: m.id })).status, 404, path);
  assert.equal((await other.c('POST', `${base}/connect/model`, { machine_id: r.machineId, target: 'localhost:11434' })).status, 404);
  assert.equal((await c('POST', `${base}/connect/model/refresh`, { id: 999999 })).status, 404);
  // a model-only machine only reaches its own address: no way 1 on it
  assert.equal((await c('POST', `${base}/connect/model`, { machine_id: r.machineId, target: 'localhost:1234' })).status, 422);
  // remove: the model-only machine goes with its last model
  assert.equal((await c('POST', `${base}/connect/model/remove`, { id: m.id })).body.ok, true);
  assert.deepEqual((await c('GET', `${base}/connect/models`)).body.models, []);
  assert.equal(C.machineForToken(r.machineId, r.token), null, 'its token is dead');
  assert.equal((await c('POST', `${base}/connect/model/remove`, { id: m.id })).status, 404);
  assert.equal(u.id > 0, true);
});

test('connect/model (way 1): a model on a connected computer; validation, duplicates, the computer stays; removing the model keeps the computer', async () => {
  ag.set({ ops: { connect_key: { ok: true, pubkey: PUB }, connect_sync: { ok: true, count: 1 }, model_probe: OLLAMA } });
  const { c } = await member();
  const pc = C.redeemCode(C.createCode((await member()).u.id, 'linux', PUB).code); // a machine of another member, never usable below
  const mine = (await pair(c, 'linux')); const mm = C.redeemCode(mine.code); await register(mm, { name: 'Beta' });
  for (const t of ['x', 'a;b:1', 'localhost:0']) assert.equal((await c('POST', `${base}/connect/model`, { machine_id: mm.machineId, target: t })).status, 422, t);
  assert.equal((await c('POST', `${base}/connect/model`, { machine_id: pc.machineId, target: 'localhost:11434' })).status, 404, "another member's machine");
  const r = await c('POST', `${base}/connect/model`, { machine_id: mm.machineId, target: 'localhost:11434' });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.ok, r.body.model.name, r.body.model.target, r.body.model.models.length], [true, 'beta', 'localhost:11434', 2]);
  assert.equal(r.body.probe_error, undefined);
  const again = await c('POST', `${base}/connect/model`, { machine_id: mm.machineId, target: 'localhost:11434' });
  assert.equal(again.body.model.id, r.body.model.id, 'the same address is the same connection');
  const second = await c('POST', `${base}/connect/model`, { machine_id: mm.machineId, target: 'localhost:1234' });
  assert.deepEqual([second.body.model.name, (await c('GET', `${base}/connect/models`)).body.models.map((x) => x.name)], ['beta:1234', ['beta:11434', 'beta:1234']]);
  assert.equal((await c('GET', `${base}/connect/machines`)).body.machines.length, 1);
  assert.equal((await c('POST', `${base}/connect/model/remove`, { id: r.body.model.id })).body.ok, true);
  assert.equal((await c('GET', `${base}/connect/machines`)).body.machines.length, 1, 'a computer is not removed with its models');
  // removing the computer takes its models with it
  assert.equal((await c('POST', `${base}/connect/remove`, { id: mm.machineId })).body.ok, true);
  assert.deepEqual((await c('GET', `${base}/connect/models`)).body.models, []);
});

test('BOOT claw_models.open is per member: the file entries plus one per discovered model, wire value open:m<conn>/<id>', async () => {
  const { clawModels } = await import('../../server/lib/spa.js');
  ag.set({ ops: { connect_key: { ok: true, pubkey: PUB }, connect_sync: { ok: true, count: 1 }, model_probe: OLLAMA } });
  const x = await member(); const y = await member();
  const mm = C.redeemCode(C.createCode(x.u.id, 'linux', PUB, { purpose: 'model', target: 'localhost:11434' }).code); await register(mm, { name: 'Beta' });
  const id = (await x.c('GET', `${base}/connect/models`)).body.models[0].id;
  await x.c('POST', `${base}/connect/model/refresh`, { id });
  const open = clawModels(x.u.id).open;
  assert.deepEqual(open.map((o) => [o.id, o.label, o.host, o.runtime]), [
    [`m${id}/qwen3-coder:30b`, 'qwen3-coder:30b · beta', 'sandbox', 'open'],
    [`m${id}/llama3:8b`, 'llama3:8b · beta', 'sandbox', 'open']]);
  assert.deepEqual(clawModels(y.u.id).open, [], 'another member sees none');
  assert.deepEqual(clawModels(0).open, []);
  assert.equal(clawModels(x.u.id).claude.length > 0, true);
  const SPA = await import('../../server/lib/spa.js');
  assert.deepEqual(SPA.bootPayload(x.u, { csrf: 'n' }).claw_models.open.length, 2);
});
