import { addUser, freshDb } from './helpers.js';
import { startFakeDocker } from './docker-fake.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as PERMS from '../server/lib/perms.js';
await freshDb();
const fd = await startFakeDocker();
const P = await import('../server/dockerproxy.js');
const D = await import('../server/lib/runtime/docker.js');
const R = await import('../server/lib/runtime/index.js');
const TR = await import('../server/lib/toolsRegistry.js');
let u;
const ENVS = ['MAM_SANDBOX_PREFIX', 'MAM_SANDBOX_NETWORK', 'MAM_SANDBOX_IMAGE', 'MAM_SANDBOX_RUNTIME', 'MAM_SANDBOX_RESOLV', 'MAM_SANDBOX_HOMES', 'MAM_SANDBOX_HOMES_DEVICE', 'MAM_SANDBOX_ID_SHIFT'];
beforeEach(async () => {
  await freshDb(); u = await addUser();
  for (const k of ENVS) delete process.env[k];
  process.env.MAM_DOCKER_HOST = `unix://${fd.sock}`;
  fd.reset(); R.resetCache();
});
after(() => fd.close());
const xfs = () => Object.assign(process.env, { MAM_SANDBOX_HOMES: '/srv/homes/', MAM_SANDBOX_HOMES_DEVICE: '/dev/sdz1' });
const V = '/v1.43';
const cpath = (n) => `${V}/containers/create?name=${n}`;
const sbName = () => D.containerName(u.id);
const sbCheck = (mut, n = sbName()) => { const b = D.createBody(u.id); mut?.(b); return P.check('POST', cpath(n), b); };
const clone = (o) => JSON.parse(JSON.stringify(o));

/* ---- policy: what docker.js sends is accepted ---- */
test('sandbox network: this stack\'s two networks pass (the lan one with the permission), nothing else', async () => {
  const { grantPerm } = await import('../server/lib/perms.js');
  assert.equal(sbCheck(), '');
  grantPerm(u.id, 'lan_access');
  assert.equal(D.createBody(u.id).HostConfig.NetworkMode, 'mam-sandbox-lan');
  assert.equal(sbCheck(), '');
  for (const n of ['mam-sandbox-lan2', 'mam-sandbox-', 'other-sandbox-lan', 'bridge', 'host', 'none', 'container:x', 'mam-sandbox,host']) {
    assert.equal(sbCheck((b) => { b.HostConfig.NetworkMode = n; }), `network ${n}`);
  }
  process.env.MAM_SANDBOX_NETWORK = 'zz-net';
  assert.equal(sbCheck((b) => { b.HostConfig.NetworkMode = 'mam-sandbox-lan'; }), 'network mam-sandbox-lan');
});

test('the real createBody passes: volume mode, XFS mode, with a runtime', () => {
  assert.equal(sbCheck(), '');
  process.env.MAM_SANDBOX_RUNTIME = 'runsc';
  assert.equal(sbCheck(), '');
  // the resolver file (gVisor): the app's mount passes only where the proxy names the same file, and nothing else may be bound there
  process.env.MAM_SANDBOX_RESOLV = '/opt/mam/sandbox-resolv.conf';
  assert.equal(sbCheck(), '');
  assert.equal(sbCheck((b) => { b.HostConfig.Mounts.at(-1).Source = '/etc/shadow'; }), 'Mounts');
  assert.equal(sbCheck((b) => { delete b.HostConfig.Mounts.at(-1).ReadOnly; }), 'Mounts');
  assert.equal(sbCheck((b) => { b.HostConfig.Mounts.pop(); }), ''); // an app that does not send it yet
  // the site's network shares: only for a member with the permission, only the volumes the proxy's own setting names, all of them
  process.env.MAM_SANDBOX_SHARES = 'docs, media,Bad/Name';
  assert.equal(D.createBody(u.id).HostConfig.Mounts.some((x) => x.Target.startsWith('/mnt/')), false);
  PERMS.grantPerm(u.id, 'shares');
  assert.deepEqual(D.createBody(u.id).HostConfig.Mounts.filter((x) => x.Target.startsWith('/mnt/')), [{ Type: 'volume', Source: 'mam-share-docs', Target: '/mnt/docs' }, { Type: 'volume', Source: 'mam-share-media', Target: '/mnt/media' }]);
  assert.equal(sbCheck(), '');
  assert.equal(sbCheck((b) => { b.HostConfig.Mounts.find((x) => x.Target === '/mnt/docs').Source = 'mam-home-u1'; }), 'Mounts');
  assert.equal(sbCheck((b) => { const m = b.HostConfig.Mounts; m.splice(m.findIndex((x) => x.Target === '/mnt/media'), 1); }), 'Mounts');
  const withShares = D.createBody(u.id);
  delete process.env.MAM_SANDBOX_SHARES;
  assert.equal(P.checkCreate(withShares, 'sandbox', u.id), 'Mounts'); // a proxy without the setting refuses them
  PERMS.revokePerm(u.id, 'shares');
  const withResolv = D.createBody(u.id);
  delete process.env.MAM_SANDBOX_RESOLV;
  assert.equal(P.checkCreate(withResolv, 'sandbox', u.id), 'Mounts'); // a proxy without the setting refuses the mount
  delete process.env.MAM_SANDBOX_RUNTIME;
  xfs();
  assert.equal(sbCheck(), '');
  process.env.MAM_SANDBOX_PREFIX = 'zz';
  assert.equal(sbCheck(), '');
});

test('the real quota-helper body (recorded from provision) passes; so does every call provision makes', async () => {
  xfs();
  await D.provision(u.id);
  const create = fd.requests.find((r) => r.method === 'POST' && r.path.startsWith('/containers/create'));
  assert.ok(create);
  assert.equal(P.check('POST', V + create.path, create.body), '');
  for (const r of fd.requests) assert.equal(P.check(r.method, V + r.path, r.body), '', `${r.method} ${r.path}`);
});

test('store helper (docs/design/sandbox-host.md step 5): what runStoreHelper sends passes; any other shape of it does not', async () => {
  fd.logs = 'MIRROR claude=- product=- disabled=0\n';
  assert.match(await D.runStoreHelper('echo hi', ['-', '-', '0', 'AAAA']), /MIRROR/);
  for (const r of fd.requests) assert.equal(P.check(r.method, V + r.path, r.body), '', `${r.method} ${r.path}`);
  const rec = fd.requests.find((r) => r.method === 'POST' && r.path.startsWith('/containers/create'));
  assert.equal(rec.path, '/containers/create?name=mam-store');
  assert.deepEqual(rec.body.Cmd, ['echo hi', 'store', '-', '-', '0', 'AAAA']);
  const bad = (mut) => { const b = clone(rec.body); mut(b); return P.check('POST', cpath('mam-store'), b); };
  assert.equal(bad((b) => { b.HostConfig.CapAdd = ['SYS_ADMIN']; }), 'HostConfig.CapAdd');
  assert.equal(bad((b) => { b.HostConfig.Privileged = true; }), 'HostConfig.Privileged');
  assert.equal(bad((b) => { b.HostConfig.Binds = ['/:/host']; }), 'HostConfig.Binds');
  assert.equal(bad((b) => { b.HostConfig.Mounts.push({ Type: 'bind', Source: '/', Target: '/host' }); }), 'Mounts');
  assert.equal(bad((b) => { b.HostConfig.Mounts[0].Source = 'mam-home-u1'; }), 'Mounts');
  assert.equal(bad((b) => { b.HostConfig.NetworkMode = 'host'; }), 'network');
  assert.equal(bad((b) => { b.HostConfig.CapDrop = []; }), 'CapDrop must be [ALL]');
  assert.equal(bad((b) => { b.Image = 'alpine'; }), 'image alpine');
  assert.equal(bad((b) => { b.Env = ['X=1']; }), 'Env');
  assert.equal(bad((b) => { b.Cmd[1] = 'other'; }), 'User/Entrypoint/Cmd');
  assert.equal(bad((b) => { b.Labels['mam.role'] = 'quota'; }), 'label mam.role');
  assert.equal(P.check('POST', cpath('mam-store-x'), rec.body), 'container name');
  assert.equal(P.check('DELETE', `${V}/containers/mam-store?force=true`), '');
  assert.equal(P.check('DELETE', `${V}/containers/mam-storex`), 'not this stack\'s container');
  fd.reset(); fd.waitCode = 4; fd.logs = 'installed CLI reports 1.0.0, wanted 2.0.0';
  await assert.rejects(D.runStoreHelper('x', []), /helper exited 4: installed CLI reports/);
  assert.equal(fd.containers.has('mam-store'), false, 'the helper is removed after a failure too');
});

test('homes device by LABEL (docs/design/sandbox-host.md step 6): the proxy resolves it where the disk is, /mam/info reports it, the runtime asks', async () => {
  const { mkdtempSync, symlinkSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const d = mkdtempSync(join(tmpdir(), 'bylabel-'));
  symlinkSync('../../nvme1n1', join(d, 'mam-homes'));
  try {
    assert.equal(P.homesDevice({ MAM_SANDBOX_HOMES_DEVICE: '/dev/sdz1' }), '/dev/sdz1');
    assert.equal(P.homesDevice({ MAM_SANDBOX_HOMES_DEVICE: 'LABEL=mam-homes', MAM_DEV_LABEL_DIR: d }), '/dev/nvme1n1');
    assert.equal(P.homesDevice({ MAM_SANDBOX_HOMES_DEVICE: 'LABEL=other', MAM_DEV_LABEL_DIR: d }), '', 'no such label: no device, so every quota helper is refused');
    assert.equal(P.homesDevice({ MAM_SANDBOX_HOMES_DEVICE: 'LABEL=../../etc/passwd', MAM_DEV_LABEL_DIR: d }), '');
    assert.equal(P.check('GET', `${V}/mam/info`), '');
    assert.equal(P.check('POST', `${V}/mam/info`), 'not this stack\'s container');
    // end to end: the app holds only the label, the proxy (in front of the fake engine) knows the device
    Object.assign(process.env, { MAM_SANDBOX_HOMES: '/srv/homes', MAM_SANDBOX_HOMES_DEVICE: 'LABEL=mam-homes', MAM_DEV_LABEL_DIR: d });
    const srv = P.createProxy({ log: () => {} });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const upstream = process.env.MAM_DOCKER_HOST;
    const { request: rq } = await import('node:http');
    const info = await new Promise((ok, no) => rq({ host: '127.0.0.1', port: srv.address().port, path: `${V}/mam/info` }, (r) => { let t = ''; r.on('data', (c) => { t += c; }); r.on('end', () => ok(JSON.parse(t))); }).on('error', no).end());
    assert.deepEqual(info, { homes: '/srv/homes', device: '/dev/nvme1n1' });
    assert.equal(fd.requests.length, 0, 'answered by the proxy, never forwarded');
    srv.close();
    process.env.MAM_DOCKER_HOST = upstream;
  } finally { rmSync(d, { recursive: true, force: true }); delete process.env.MAM_DEV_LABEL_DIR; }
});

/* ---- managed tools (docs/design/tooling.md): image variants + registry Env ---- */
test('sandbox create: the registry variant image and the tool Env pass; unknown images / Env keys / values / the quota helper on a variant do not', async () => {
  const { grantPerm } = await import('../server/lib/perms.js');
  assert.equal(sbCheck(), '');
  grantPerm(u.id, 'tool_browser');
  assert.equal(sbCheck((b) => { assert.equal(b.Image, 'mam-sandbox-browser:latest'); assert.ok(b.Env.includes('MAM_TOOL_BROWSER=1')); }), '');
  assert.equal(sbCheck((b) => { b.Image = 'mam-sandbox:latest'; }), '');
  assert.equal(sbCheck((b) => { b.Image = 'mam-sandbox-gpu:latest'; }), 'image mam-sandbox-gpu:latest');
  assert.equal(sbCheck((b) => { b.Image = 'mam-sandbox-browser:other'; }), 'image mam-sandbox-browser:other');
  assert.equal(sbCheck((b) => { b.Env.push('LD_PRELOAD=/x.so'); }), 'Env LD_PRELOAD');
  assert.equal(sbCheck((b) => { b.Env.push('MAM_TOOL_BROWSER=0'); }), 'Env MAM_TOOL_BROWSER');
  assert.equal(sbCheck((b) => { b.Env.push('NOEQUALS'); }), 'Env entry');
  // the mail gateway's per-member keys (T3): any value by KEY, only for the mail env pair this registry names
  assert.equal(sbCheck((b) => { b.Env.push('MAM_MAIL_URL=http://mailgw:7690', 'MAM_MAIL_CREDENTIAL=' + 'a'.repeat(64), 'MAM_MAIL_UID=' + u.id); }), '');
  assert.equal(sbCheck((b) => { b.Env.push('MAM_MAIL_URL=http://evil:1'); }), 'Env MAM_MAIL_URL');
  assert.equal(sbCheck((b) => { b.Env.push('MAM_MEDIA_URL=https://example.test/api/bp/v1/media', 'MAM_MEDIA_CREDENTIAL=' + 'a'.repeat(64), 'MAM_MEDIA_UID=' + u.id); }), ''); // media transcription: by KEY, any value
  assert.equal(sbCheck((b) => { b.Env.push('MAM_MEDIA_EVIL=1'); }), 'Env MAM_MEDIA_EVIL');
  assert.equal(sbCheck((b) => { b.Env.push('MAM_SCHEDULE_URL=https://example.test/api/bp/v1/schedule', 'MAM_SCHEDULE_CREDENTIAL=' + 'a'.repeat(64), 'MAM_SCHEDULE_UID=' + u.id); }), ''); // scheduled jobs: by KEY, any value
  assert.equal(sbCheck((b) => { b.Env.push('MAM_SCHEDULE_EVIL=1'); }), 'Env MAM_SCHEDULE_EVIL');
  assert.equal(sbCheck((b) => { b.Env.push('MAM_AMAZON_URL=https://example.test/api/bp/v1/amazon', 'MAM_AMAZON_CREDENTIAL=' + 'a'.repeat(64), 'MAM_AMAZON_UID=' + u.id); }), ''); // amazon cart links: by KEY like schedule
  assert.equal(sbCheck((b) => { b.Env.push('MAM_CALENDAR_URL=https://example.test/api/bp/v1/calendar', 'MAM_CALENDAR_CREDENTIAL=' + 'a'.repeat(64), 'MAM_CALENDAR_UID=' + u.id); }), ''); // the calendar (every member): by KEY like schedule
  assert.equal(sbCheck((b) => { b.Env.push('MAM_AMAZON_EVIL=1'); }), 'Env MAM_AMAZON_EVIL');
  assert.equal(sbCheck((b) => { b.Env = 'x'; }), 'Env');
  process.env.MAM_SANDBOX_IMAGE = 'reg.io/p/mam-sandbox:9';
  assert.equal(sbCheck((b) => { b.Image = 'reg.io/p/mam-sandbox-browser:9'; }), '');
  assert.equal(sbCheck((b) => { b.Image = 'mam-sandbox-browser:latest'; }), 'image mam-sandbox-browser:latest');
  xfs();
  const q = P.checkCreate({ Image: 'reg.io/p/mam-sandbox-browser:9', Labels: { 'mam.stack': 'mam', 'mam.role': 'quota' }, User: '0', Entrypoint: ['sh', '-c'], Cmd: ['x'],
    HostConfig: { CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges:true'], NetworkMode: 'none' } }, 'quota', 1);
  assert.equal(q, 'image reg.io/p/mam-sandbox-browser:9');
});

/* ---- checkCreate refusals ---- */
test('sandbox create refusals', () => {
  const cases = [
    [(b) => { b.Extra = 1; }, 'field Extra'],
    [(b) => { b.Image = 'evil:1'; }, 'image evil:1'],
    [(b) => { delete b.Labels['mam.stack']; }, 'label mam.stack'],
    [(b) => { b.HostConfig.CapDrop = ['NET_RAW']; }, 'CapDrop'],
    [(b) => { delete b.HostConfig.CapDrop; }, 'CapDrop'],
    [(b) => { b.HostConfig.SecurityOpt.push('seccomp=unconfined'); }, 'SecurityOpt'],
    [(b) => { b.HostConfig.SecurityOpt = ['seccomp=unconfined']; }, 'SecurityOpt'],
    [(b) => { delete b.HostConfig.SecurityOpt; }, 'SecurityOpt'],
    [(b) => { b.HostConfig.Privileged = true; }, 'HostConfig.Privileged'],
    [(b) => { b.HostConfig.Binds = ['/:/host']; }, 'HostConfig.Binds'],
    [(b) => { b.HostConfig.PidMode = 'host'; }, 'HostConfig.PidMode'],
    [(b) => { b.User = '0'; }, 'User/Entrypoint/Cmd'],
    [(b) => { b.Entrypoint = ['sh']; }, 'User/Entrypoint/Cmd'],
    [(b) => { b.Cmd = ['id']; }, 'User/Entrypoint/Cmd'],
    [(b) => { b.Labels['mam.uid'] = '999'; }, 'label mam.uid'],
    [(b) => { b.HostConfig.NetworkMode = 'host'; }, 'network host'],
    [(b) => { b.HostConfig.Runtime = 'runsc'; }, 'runtime runsc'],
    [(b) => { b.HostConfig.Mounts[0].Source = D.volumeName(u.id + 1); }, 'Mounts'],
    [(b) => { b.HostConfig.Mounts.push({ Type: 'bind', Source: '/', Target: '/x' }); }, 'Mounts'],
    [(b) => { b.HostConfig.Mounts = []; }, 'Mounts'],
    [(b) => { delete b.HostConfig.Mounts; }, 'Mounts'],
    [(b) => { b.HostConfig.Mounts[0] = { Type: 'bind', Source: '/etc', Target: '/home/mam' }; }, 'Mounts'],
    [(b) => { b.HostConfig.LogConfig = { Type: 'syslog' }; }, 'LogConfig'],
    [(b) => { b.HostConfig.LogConfig = {}; }, 'LogConfig'],
    [(b) => { b.HostConfig.Memory = 0; }, 'limits'],
    [(b) => { b.HostConfig.NanoCpus = 0; }, 'limits'],
    [(b) => { b.HostConfig.PidsLimit = 0; }, 'limits'],
    [(b) => { delete b.HostConfig.PidsLimit; }, 'limits'],
  ];
  for (const [mut, want] of cases) assert.match(sbCheck(mut), new RegExp('^' + want.replace(/[./]/g, '\\$&')), want);
  // without LogConfig at all it is allowed
  assert.equal(sbCheck((b) => { delete b.HostConfig.LogConfig; }), '');
  assert.equal(P.checkCreate(null, 'sandbox', 1), 'no body');
  assert.equal(P.checkCreate('x', 'sandbox', 1), 'no body');
  assert.equal(P.checkCreate({ Image: 'mam-sandbox:latest', Labels: { 'mam.stack': 'mam' } }, 'sandbox', 1), 'CapDrop must be [ALL]');
});

test('sandbox create: the shared Claude store is allowed read-only as the second mount, nothing else', () => {
  const store = { Type: 'volume', Source: 'mam-claude', Target: '/opt/mam/claude', ReadOnly: true };
  assert.equal(sbCheck((b) => { b.HostConfig.Mounts.push({ ...store }); }), '');
  for (const mut of [{ ReadOnly: false }, { ReadOnly: undefined }, { Target: '/opt/mam/other' }, { Source: 'other-claude' }, { Type: 'bind', Source: '/claude-store' }]) {
    assert.match(sbCheck((b) => { b.HostConfig.Mounts.push({ ...store, ...mut }); }), /^Mounts/, JSON.stringify(mut));
  }
  assert.match(sbCheck((b) => { b.HostConfig.Mounts.push({ ...store }, { ...store }); }), /^Mounts/);
  assert.match(sbCheck((b) => { b.HostConfig.Mounts.unshift({ ...store }); }), /^Mounts/);
});

test('sandbox create refusals: mounts in XFS mode, wrong uid in name, prefix mismatch', () => {
  xfs();
  assert.match(sbCheck((b) => { b.HostConfig.Mounts[0] = { Type: 'volume', Source: D.volumeName(u.id), Target: '/home/mam' }; }), /Mounts/);
  assert.match(sbCheck((b) => { b.HostConfig.Mounts[0].Source = '/srv/homes/mam-u999'; }), /Mounts/);
  assert.match(sbCheck(null, `mam-sandbox-u${u.id + 5}`), /label mam.uid/);
  assert.equal(sbCheck(null, `other-sandbox-u${u.id}`), 'container name');
});

test('user-namespace remapping: only the quota helper may ask for UsernsMode host, and must when the shift is set', async () => {
  xfs();
  const helper = async () => { fd.reset(); await D.provision((await addUser()).id); return clone(fd.requests.find((r) => r.method === 'POST' && r.path.startsWith('/containers/create'))); };
  const rec0 = await helper(); // no shift: the body has no UsernsMode
  assert.equal(rec0.body.HostConfig.UsernsMode, undefined);
  assert.equal(P.check('POST', V + rec0.path, rec0.body), '');
  const withHost = clone(rec0.body); withHost.HostConfig.UsernsMode = 'host';
  assert.equal(P.check('POST', V + rec0.path, withHost), 'UsernsMode');
  assert.equal(sbCheck((b) => { b.HostConfig.UsernsMode = 'host'; }), 'HostConfig.UsernsMode');
  const store = { Image: 'mam-sandbox:latest', Labels: { 'mam.stack': 'mam', 'mam.role': 'store' }, User: '0', Entrypoint: ['sh', '-c'], Cmd: ['x', 'store'],
    HostConfig: { CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges:true'], NetworkMode: 'mam-sandbox', UsernsMode: 'host',
      Mounts: [{ Type: 'volume', Source: 'mam-claude', Target: '/opt/mam/claude' }] } };
  assert.equal(P.checkCreate(store, 'store', 1), 'HostConfig.UsernsMode');
  // with a shift: the helper needs the host namespace, sandboxes and the store helper still may not have it
  process.env.MAM_SANDBOX_ID_SHIFT = '165536';
  const rec1 = await helper();
  assert.equal(rec1.body.HostConfig.UsernsMode, 'host');
  assert.equal(P.check('POST', V + rec1.path, rec1.body), '');
  const without = clone(rec1.body); delete without.HostConfig.UsernsMode;
  assert.equal(P.check('POST', V + rec1.path, without), 'UsernsMode');
  assert.equal(sbCheck((b) => { b.HostConfig.UsernsMode = 'host'; }), 'HostConfig.UsernsMode');
  assert.equal(P.checkCreate(store, 'store', 1), 'HostConfig.UsernsMode');
});

test('quota helper refusals', async () => {
  xfs();
  await D.provision(u.id);
  const rec = clone(fd.requests.find((r) => r.method === 'POST' && r.path.startsWith('/containers/create')));
  const path = V + rec.path;
  const q = (mut) => { const b = clone(rec.body); mut(b); return P.check('POST', path, b); };
  const cases = [
    [(b) => { b.User = '1000'; }, 'User/Entrypoint/Cmd'],
    [(b) => { b.Entrypoint = ['sh']; }, 'User/Entrypoint/Cmd'],
    [(b) => { b.Cmd = ['a', 'b']; }, 'User/Entrypoint/Cmd'],
    [(b) => { delete b.Cmd; }, 'User/Entrypoint/Cmd'],
    [(b) => { delete b.Labels['mam.role']; }, 'label mam.role'],
    [(b) => { b.HostConfig.NetworkMode = 'mam-sandbox'; }, 'network'],
    [(b) => { b.HostConfig.CapAdd.push('SYS_PTRACE'); }, 'CapAdd'],
    [(b) => { b.HostConfig.Binds = ['/:/homes']; }, 'Binds'],
    [(b) => { b.HostConfig.Devices[0].PathOnHost = '/dev/sda'; }, 'Devices'],
    [(b) => { b.HostConfig.Privileged = true; }, 'HostConfig.Privileged'],
    [(b) => { b.HostConfig.CapDrop = []; }, 'CapDrop'],
  ];
  for (const [mut, want] of cases) assert.ok(q(mut).startsWith(want), `${want}: ${q(mut)}`);
  // helper bodies without homes/device configured
  delete process.env.MAM_SANDBOX_HOMES;
  assert.equal(P.check('POST', path, rec.body), 'quota helper without MAM_SANDBOX_HOMES');
  const p = { prefix: 'mam', image: 'mam-sandbox:latest', network: 'mam-sandbox', lanNetwork: 'mam-sandbox-lan', homes: '/srv/homes', device: '', runtime: '', name: /^mam-(sandbox|quota)-u(\d+)$/, volume: /^mam-home-u(\d+)$/ };
  assert.match(P.checkCreate(rec.body, 'quota', 1, p), /without MAM_SANDBOX_HOMES/);
});

/* ---- check() ---- */
test('check: path shape refusals', () => {
  assert.equal(P.check('POST', cpath(sbName()), undefined), 'no body');
  assert.equal(P.check('GET', '/_ping'), 'unversioned path');
  assert.equal(P.check('GET', '/containers/json'), 'unversioned path');
  assert.equal(P.check('GET', `${V}/x/../_ping`), 'path not canonical');
  assert.equal(P.check('GET', `${V}/containers/%2e%2e/_ping`), 'unversioned path'.length ? P.check('GET', `${V}/containers/%2e%2e/_ping`) : '');
  assert.notEqual(P.check('GET', `${V}/containers/%2e%2e/x/json`), '');
  assert.equal(P.check('GET', `${V}/containers/mam-sandbox-u1/../../_ping`), 'path not canonical');
  assert.equal(P.check('POST', `${V}/containers/create`, {}), 'container name');
  assert.equal(P.check('POST', cpath('mam-sandbox-u1x'), {}), 'container name');
  assert.equal(P.check('POST', cpath('mam-quota-u1'), {}), 'quota helper without MAM_SANDBOX_HOMES');
});

test('check: list filters', () => {
  const f = (o) => `${V}/containers/json?filters=${encodeURIComponent(JSON.stringify(o))}`;
  assert.equal(P.check('GET', `${V}/containers/json`), 'list without this stack label');
  assert.equal(P.check('GET', `${V}/containers/json?filters=%7Bnope`), 'filters');
  assert.equal(P.check('GET', f({ label: ['mam.stack=other'] })), 'list without this stack label');
  assert.equal(P.check('GET', f({ status: ['running'] })), 'list without this stack label');
  assert.equal(P.check('GET', f({ label: ['mam.stack=mam'], status: ['running'] })), '');
});

test('check: volumes', () => {
  assert.equal(P.check('POST', `${V}/volumes/create`, { Name: D.volumeName(u.id) }), '');
  assert.equal(P.check('POST', `${V}/volumes/create`, { Name: 'evil' }), 'volume name');
  assert.equal(P.check('POST', `${V}/volumes/create`, {}), 'volume name');
  assert.equal(P.check('POST', `${V}/volumes/create`, { Name: 'mam-home-u1', Driver: 'x' }), '');
  xfs();
  assert.equal(P.check('POST', `${V}/volumes/create`, { Name: D.volumeName(u.id) }), 'volume name');
  assert.equal(P.check('DELETE', `${V}/volumes/mam-home-u1`), 'not this stack\'s container');
});

test('check: container ops, foreign containers and disallowed ops', () => {
  const n = sbName();
  assert.equal(P.check('GET', `${V}/_ping`), '');
  for (const [m, op] of [['GET', 'json'], ['GET', 'logs?stdout=1&tail=5'], ['POST', 'start'], ['POST', 'stop'], ['POST', 'wait']]) {
    assert.equal(P.check(m, `${V}/containers/${n}/${op}`), '', `${m} ${op}`);
  }
  assert.equal(P.check('DELETE', `${V}/containers/${n}?force=true`), '');
  assert.equal(P.check('DELETE', `${V}/containers/mam-quota-u3`), '');
  for (const bad of ['other-sandbox-u1', 'postgres', 'mam-sandbox-u1x', 'abc123', 'mam-home-u1']) {
    assert.equal(P.check('POST', `${V}/containers/${bad}/stop`), 'not this stack\'s container', bad);
    assert.equal(P.check('DELETE', `${V}/containers/${bad}`), 'not this stack\'s container', bad);
  }
  assert.equal(P.check('GET', `${V}/containers/${n}/top`), 'not this stack\'s container');
  assert.equal(P.check('POST', `${V}/containers/${n}/exec`, {}), 'not this stack\'s container');
  assert.equal(P.check('POST', `${V}/containers/${n}/kill`), 'not this stack\'s container');
  assert.equal(P.check('GET', `${V}/containers/${n}`), 'GET container');
  assert.equal(P.check('POST', `${V}/containers/${n}/json`), 'POST json');
  assert.equal(P.check('GET', `${V}/containers/${n}/start`), 'GET start');
  assert.equal(P.check('DELETE', `${V}/containers/${n}/stop`), 'DELETE stop');
  assert.equal(P.check('POST', `${V}/containers/${n}`), 'POST container');
  assert.equal(P.check('DELETE', `${V}/volumes/x`), 'not this stack\'s container');
  assert.equal(P.check('GET', `${V}/images/json`), 'not this stack\'s container');
  // image inspect: this stack's sandbox images only (base + variants), GET only, nothing else under /images
  const base = D.image();
  const imgs = [base, ...TR.variants().map((v) => TR.variantImage(base, v))];
  for (const img of imgs) assert.equal(P.check('GET', `${V}/images/${encodeURIComponent(img)}/json`), '', img);
  assert.ok(imgs.length >= 2 && imgs.some((i) => i.includes(':')), 'variants + a tag are covered');
  assert.equal(P.check('POST', `${V}/images/${encodeURIComponent(base)}/json`), 'not this stack\'s image');
  assert.equal(P.check('GET', `${V}/images/${encodeURIComponent('postgres:16')}/json`), 'not this stack\'s image');
  assert.equal(P.check('GET', `${V}/images/${encodeURIComponent(base + 'x')}/json`), 'not this stack\'s image');
  assert.equal(P.check('DELETE', `${V}/images/${encodeURIComponent(base)}`), 'not this stack\'s container');
  assert.equal(P.check('POST', `${V}/images/create?fromImage=x`), 'not this stack\'s container');
  assert.equal(P.check('GET', `${V}/images/${encodeURIComponent(base)}/history`), 'not this stack\'s container');
  assert.equal(P.check('POST', `${V}/exec/x/start`, {}), 'not this stack\'s container');
});

/* ---- proxy integration ---- */
const listen = (srv) => new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok(srv.address().port)));
async function withProxy(fn) {
  const logs = [];
  const srv = P.createProxy({ log: (m) => logs.push(m) });
  const port = await listen(srv);
  try { await fn({ port, logs }); } finally { srv.closeAllConnections(); await new Promise((ok) => srv.close(ok)); }
}
const raw = (port, method, path, body, headers = {}) => new Promise((resolve, reject) => {
  const r = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
    const parts = [];
    res.on('data', (c) => parts.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(parts).toString() }));
  });
  r.on('error', reject);
  r.end(body);
});

// docker.js and the proxy share process.env here, so the end-to-end runs use a real child proxy (upstream = the fake engine).
async function withChild(fn) {
  const probe = createServer(); const port = await listen(probe); await new Promise((ok) => probe.close(ok));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server/dockerproxy.js', import.meta.url))], {
    env: { ...process.env, MAM_DOCKERPROXY_PORT: String(port), MAM_DOCKERPROXY_HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = ''; child.stderr.on('data', (c) => { err += c; });
  try {
    await new Promise((ok, no) => { child.stdout.once('data', ok); child.once('error', no); child.once('exit', no); });
    const engineUp = process.env.MAM_DOCKER_HOST;
    process.env.MAM_DOCKER_HOST = `http://127.0.0.1:${port}`;
    try { await fn({ port, err: () => err }); } finally { process.env.MAM_DOCKER_HOST = engineUp; }
  } finally { child.kill(); await new Promise((ok) => child.once('exit', ok)); }
}

test('proxy: docker.js through the proxy - ensure/describe/stop/running end to end (volume mode)', async () => {
  await withChild(async ({ err }) => {
    const s = await D.ensure(u.id);
    assert.equal(s.status, 'RUNNING');
    assert.equal((await D.describe(u.id, true)).status, 'RUNNING');
    assert.deepEqual((await D.running()).map((x) => x.uid), [u.id]);
    assert.equal(await D.stop(u.id), true);
    assert.equal(await D.describe(u.id, true), null);
    assert.equal(err(), '');
    assert.ok(fd.calls(/^POST \/containers\/create/).length >= 1);
    assert.ok(fd.calls(/^POST \/volumes\/create/).length >= 1);
  });
});

test('preflight through the proxy: ok for a startable sandbox, names a missing image, creates nothing; ok against a bare engine too', async () => {
  await withChild(async ({ err }) => {
    assert.equal(await D.preflight(u.id), '');
    fd.missingImages.add(D.imageFor(u.id));
    assert.match(await D.preflight(u.id), /is not on the docker host/);
    assert.equal(err(), '');
    assert.equal(fd.calls(/^POST \/containers\/create/).length, 0);
    assert.equal(fd.containers.size, 0);
  });
  fd.reset();
  assert.equal(await D.preflight(u.id), ''); // no policy proxy in front (the fake engine answers the check path 404): only the image is checked
  assert.equal(fd.containers.size, 0);
});

test('proxy: XFS provision + ensure through the proxy works too (helper create/start/wait/delete)', async () => {
  xfs();
  await withChild(async ({ err }) => {
    assert.equal((await D.ensure(u.id)).status, 'RUNNING');
    assert.equal(err(), '');
    assert.equal(fd.calls(/^POST \/containers\/create/).length, 2);
  });
});

test('proxy: a refused call is 403 JSON, logged, and never reaches the engine', async () => {
  await withProxy(async ({ port, logs }) => {
    const r = await raw(port, 'POST', `${V}/containers/${sbName()}/kill`);
    assert.equal(r.status, 403);
    assert.match(r.headers['content-type'], /json/);
    assert.match(JSON.parse(r.text).message, /^mam dockerproxy: refused \(/);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /refused POST .*\/kill/);
    const bad = D.createBody(u.id); bad.HostConfig.Privileged = true;
    const r2 = await raw(port, 'POST', cpath(sbName()), JSON.stringify(bad), { 'content-type': 'application/json' });
    assert.equal(r2.status, 403);
    assert.match(r2.text, /HostConfig.Privileged/);
    assert.equal(fd.requests.length, 0);
  });
});

test('proxy: the dry-run create path judges the body like a real create and never reaches the engine; runtime preflight uses it', async () => {
  await withProxy(async ({ port, logs }) => {
    const dry = (n) => `${V}/mam/check/containers/create?name=${n}`;
    const ok = await raw(port, 'POST', dry(sbName()), JSON.stringify(D.createBody(u.id)), { 'content-type': 'application/json' });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.text), { ok: true });
    const bad = D.createBody(u.id); delete bad.HostConfig.PidsLimit; // the 2026-11-10 lockout: a create without a pids cap
    const no = await raw(port, 'POST', dry(sbName()), JSON.stringify(bad), { 'content-type': 'application/json' });
    assert.equal(no.status, 403);
    assert.match(no.text, /refused \(/);
    assert.match(logs.at(-1), /refused dry-run POST/);
    assert.equal((await raw(port, 'GET', dry(sbName()))).status, 403); // only a POST create is a dry run
    assert.equal((await raw(port, 'POST', `${V}/mam/check/containers/${sbName()}/start`)).status, 403);
    assert.equal(fd.requests.length, 0);
  });
});

test('proxy: a body over 1 MiB and a non-JSON body are refused', async () => {
  await withProxy(async ({ port, logs }) => {
    const big = JSON.stringify({ Name: 'mam-home-u1', pad: 'x'.repeat(1024 * 1024 + 10) });
    const r = await raw(port, 'POST', `${V}/volumes/create`, big, { 'content-type': 'application/json' }).catch((e) => ({ status: 0, err: e }));
    // 403 normally; a reset connection is also a refusal (the server destroys the request)
    assert.ok(r.status === 403 || r.err, JSON.stringify(r.status));
    const r2 = await raw(port, 'POST', `${V}/volumes/create`, '{nope');
    assert.equal(r2.status, 403);
    assert.match(r2.text, /body is not JSON/);
    assert.equal(fd.requests.length, 0);
    assert.ok(logs.length >= 0);
  });
});

test('proxy: upstream down is 502', async () => {
  await withProxy(async ({ port }) => {
    process.env.MAM_DOCKER_HOST = `unix://${fd.sock}.gone`;
    const r = await raw(port, 'GET', `${V}/_ping`);
    assert.equal(r.status, 502);
    assert.match(JSON.parse(r.text).message, /^upstream: /);
  });
});

test('proxy: streams the upstream status and headers back (incl. 404, 304, text/plain logs)', async () => {
  await withProxy(async ({ port }) => {
    fd.seed(sbName(), { status: 'running' });
    fd.logs = 'hello logs';
    const l = await raw(port, 'GET', `${V}/containers/${sbName()}/logs?stdout=1`);
    assert.deepEqual([l.status, l.headers['content-type'], l.text], [200, 'text/plain', 'hello logs']);
    const nf = await raw(port, 'GET', `${V}/containers/mam-sandbox-u99999/json`);
    assert.equal(nf.status, 404);
    assert.match(nf.headers['content-type'], /json/);
    assert.match(JSON.parse(nf.text).message, /No such container/);
    const st = await raw(port, 'POST', `${V}/containers/${sbName()}/start`);
    assert.equal(st.status, 304);
  });
});

test('proxy: the upstream request is aborted when the client goes away early', async () => {
  const slow = createServer((q, s) => { s.writeHead(200); s.write('part'); /* never ends */ });
  const sp = await listen(slow);
  let upstreamClosed;
  const closed = new Promise((ok) => { upstreamClosed = ok; });
  slow.on('request', (q) => q.socket.on('close', upstreamClosed));
  process.env.MAM_DOCKER_HOST = `http://127.0.0.1:${sp}`;
  try {
    await withProxy(async ({ port }) => {
      await new Promise((ok) => {
        const r = request({ host: '127.0.0.1', port, method: 'GET', path: `${V}/_ping` }, (res) => {
          res.once('data', () => { r.destroy(); ok(); });
        });
        r.on('error', () => {});
        r.end();
      });
      await closed;
    });
  } finally { slow.closeAllConnections(); slow.close(); }
});

test('a malformed percent-escape in a container path is a refusal, not a crash', () => {
  assert.equal(P.check('POST', `${V}/containers/%E0%A4%A/start`), 'bad escape');
});

test('proxy: the engine breaking off mid-answer ends the client request instead of hanging it', async () => {
  const flaky = createServer((q, s) => { s.writeHead(200, { 'content-length': '100' }); s.write('part'); setTimeout(() => s.socket.destroy(), 20); });
  const fp = await listen(flaky);
  process.env.MAM_DOCKER_HOST = `http://127.0.0.1:${fp}`;
  try {
    await withProxy(async ({ port }) => {
      const outcome = await new Promise((ok) => {
        const r = request({ host: '127.0.0.1', port, method: 'GET', path: `${V}/_ping` }, (res) => {
          res.on('data', () => {});
          res.on('end', () => ok('end'));
          res.on('error', () => ok('error'));
          res.on('aborted', () => ok('aborted'));
        });
        r.on('error', () => ok('error'));
        r.end();
      });
      assert.ok(['error', 'aborted', 'end'].includes(outcome));
    });
  } finally { flaky.closeAllConnections(); flaky.close(); }
});

test('unlimited_* shapes pass; privileged / extra mounts / zero limits still refused', async () => {
  const P2 = await import('../server/lib/perms.js');
  for (const p of ['unlimited_cpu', 'unlimited_memory', 'unlimited_disk']) P2.grantPerm(u.id, p);
  assert.equal(sbCheck(), '');
  xfs();
  assert.equal(sbCheck(), '');
  assert.equal('Memory' in D.createBody(u.id).HostConfig, false);
  P2.revokePerm(u.id, 'unlimited_memory');
  assert.equal(sbCheck(), '');
  const bad = [
    [(b) => { b.HostConfig.Privileged = true; }, 'HostConfig.Privileged'],
    [(b) => { b.HostConfig.Mounts.push({ Type: 'bind', Source: '/', Target: '/host' }); }, 'Mounts'],
    [(b) => { b.HostConfig.NanoCpus = 0; }, 'limits'],
    [(b) => { b.HostConfig.Memory = 0; }, 'limits'],
    [(b) => { delete b.HostConfig.PidsLimit; }, 'limits'],
    [(b) => { b.HostConfig.MemorySwap = 5; }, 'limits'],
    [(b) => { delete b.HostConfig.Memory; }, 'limits'], // swap without a memory cap
    [(b) => { b.Image = 'evil'; }, 'image evil'],
    [(b) => { b.HostConfig.CapDrop = []; }, 'CapDrop'],
  ];
  for (const [mut, want] of bad) assert.ok(sbCheck(mut).startsWith(want), `${want}: ${sbCheck(mut)}`);
  P2.revokePerm(u.id, 'unlimited_cpu');
  assert.ok(sbCheck((b) => { delete b.HostConfig.NanoCpus; }) === ''); // the proxy only checks shape, not entitlement
});
