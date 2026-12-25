import { addUser, freshDb } from '../helpers.js';
import { startFakeDocker } from '../docker-fake.js';
import { test, before, beforeEach, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const db = await freshDb();
const fd = await startFakeDocker();
const R = await import('../../server/lib/runtime/index.js');
const D = await import('../../server/lib/runtime/docker.js');
const E = await import('../../server/lib/runtime/engine.js');
const S = await import('../../server/lib/sandbox.js');
const { amazonCredential, calendarCredential, scheduleCredential, secretFor, ttydCredential } = await import('../../server/lib/chatd.js');
let u;
const ENVS = ['MAM_SANDBOX_PREFIX', 'MAM_SANDBOX_NETWORK', 'MAM_SANDBOX_IMAGE', 'MAM_SANDBOX_RUNTIME', 'MAM_SANDBOX_RESOLV', 'MAM_TIERS', 'MAM_TIER_DEFAULT', 'MAM_SANDBOX_HOMES', 'MAM_SANDBOX_HOMES_DEVICE', 'MAM_QUOTA_PROJECT_BASE', 'MAM_SANDBOX_ID_SHIFT'];
const { setTier } = await import('../../server/lib/tiers.js');
beforeEach(async () => {
  await freshDb(); u = await addUser({ display_name: 'Ada L', email: 'ada@example.test' });
  for (const k of ENVS) delete process.env[k];
  process.env.MAM_TIER_DEFAULT = 'low'; // these tests are about a site with plans (helpers.js); unset = unlimited
  fd.reset(); R.resetCache();
});
after(() => fd.close());
const name = () => D.containerName(u.id);
const UID = { 'mam.stack': 'mam' };

/* ---- engine.js ---- */
test('endpoint parses unix://, http://, tcp:// and rejects other schemes (https:// = mutual TLS: test/dockerproxy-tls.test.js)', () => {
  assert.deepEqual(E.endpoint('unix:///run/docker.sock'), { socketPath: '/run/docker.sock' });
  assert.deepEqual(E.endpoint('http://proxy:2376'), { host: 'proxy', port: 2376 });
  assert.deepEqual(E.endpoint('tcp://10.0.0.2'), { host: '10.0.0.2', port: 2375 });
  assert.throws(() => E.endpoint('ftp://h:2376'), /only unix:\/\/, http:\/\/ and https:\/\//);
  const keep = process.env.MAM_DOCKER_HOST;
  delete process.env.MAM_DOCKER_HOST;
  assert.deepEqual(E.endpoint(), { socketPath: '/var/run/docker.sock' });
  process.env.MAM_DOCKER_HOST = keep;
});

test('errText: {message} JSON, text, and the HTTP status fallback', () => {
  assert.equal(E.errText({ status: 500, body: { message: ' boom\n' } }), 'boom');
  assert.equal(E.errText({ status: 500, body: 'plain text' }), 'plain text');
  assert.equal(E.errText({ status: 502, body: '' }), 'HTTP 502');
  assert.equal(E.errText({ status: 500, body: {} }), 'HTTP 500');
});

test('engine: prefixes /v1.43, sends JSON bodies, keeps a non-JSON body as text, survives broken JSON', async () => {
  fd.fail = (r) => (r.path === '/x/text' ? { status: 200, body: undefined } : undefined);
  const r = await E.engine('POST', '/volumes/create', { Name: 'v' });
  assert.equal(r.status, 201);
  assert.deepEqual(r.body, { Name: 'v' });
  assert.deepEqual(fd.requests[0], { method: 'POST', path: '/volumes/create', body: { Name: 'v' } });
  assert.deepEqual(await E.engine('GET', '/x/text'), { status: 200, body: '' });
  const bad = await E.engine('GET', '/nope');
  assert.equal(bad.status, 400);
});

test('engine: a response with broken JSON keeps the text; a stalled server times out as ETIMEDOUT', async () => {
  fd.fail = () => ({ status: 200, body: undefined });
  fd.fail = (r) => (r.path === '/bad' ? 'close' : undefined);
  await assert.rejects(E.engine('GET', '/bad'));
  // broken JSON body via a tiny raw server
  const { createServer } = await import('node:http');
  const srv = createServer((q, s) => { s.writeHead(200, { 'content-type': 'application/json' }); s.end(q.url.endsWith('slow') ? undefined : '{oops'); });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const keep = process.env.MAM_DOCKER_HOST;
  process.env.MAM_DOCKER_HOST = `http://127.0.0.1:${srv.address().port}`;
  try {
    assert.deepEqual(await E.engine('GET', '/json'), { status: 200, body: '{oops' });
  } finally { process.env.MAM_DOCKER_HOST = keep; srv.closeAllConnections(); srv.close(); }
});

test('engine: timeout destroys the request with code ETIMEDOUT', async () => {
  const { createServer } = await import('node:http');
  const srv = createServer(() => { /* never answers */ });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const keep = process.env.MAM_DOCKER_HOST;
  process.env.MAM_DOCKER_HOST = `http://127.0.0.1:${srv.address().port}`;
  try {
    await assert.rejects(E.engine('GET', '/slow', undefined, { timeoutMs: 50 }), (e) => e.code === 'ETIMEDOUT');
  } finally { process.env.MAM_DOCKER_HOST = keep; srv.closeAllConnections(); srv.close(); }
});

/* ---- index / names / limits ---- */
test('configured() is MAM_RUNTIME=docker only', () => {
  assert.equal(R.configured(), true);
  process.env.MAM_RUNTIME = 'ecs'; assert.equal(R.configured(), false);
  delete process.env.MAM_RUNTIME; assert.equal(S.configured(), false);
  process.env.MAM_RUNTIME = 'docker';
});

test('names, prefix, network and image defaults and overrides', () => {
  assert.deepEqual([D.prefix(), D.network(), D.image()], ['mam', 'mam-sandbox', 'mam-sandbox:latest']);
  assert.deepEqual([D.containerName('7'), D.volumeName(7)], ['mam-sandbox-u7', 'mam-home-u7']);
  Object.assign(process.env, { MAM_SANDBOX_PREFIX: 'dev', MAM_SANDBOX_NETWORK: 'n2', MAM_SANDBOX_IMAGE: 'img:1' });
  assert.deepEqual([D.prefix(), D.network(), D.image(), D.containerName(7), D.volumeName(7)], ['dev', 'n2', 'img:1', 'dev-sandbox-u7', 'dev-home-u7']);
});

test('createBody joins the restricted network, or <network>-lan with lan_access; describe reads the address from the one joined', async () => {
  const P = await import('../../server/lib/perms.js');
  assert.equal(D.createBody(u.id).HostConfig.NetworkMode, 'mam-sandbox');
  P.grantPerm(u.id, 'lan_access');
  assert.equal(D.createBody(u.id).HostConfig.NetworkMode, 'mam-sandbox-lan');
  process.env.MAM_SANDBOX_NETWORK = 'n2';
  assert.deepEqual([D.network(), D.lanNetwork(), D.createBody(u.id).HostConfig.NetworkMode], ['n2', 'n2-lan', 'n2-lan']);
  delete process.env.MAM_SANDBOX_NETWORK;
  const r = await D.ensure(u.id); // created on the lan network: the address comes from there
  assert.match(r.address, /^172\.20\.0\.\d+$/);
  assert.equal(fd.containers.get(name()).body.HostConfig.NetworkMode, 'mam-sandbox-lan');
  await D.stop(u.id); R.resetCache();
  P.revokePerm(u.id, 'lan_access'); // the change applies at the next start
  assert.match((await D.ensure(u.id)).address, /^172\.20\.0\.\d+$/);
  assert.equal(fd.containers.get(name()).body.HostConfig.NetworkMode, 'mam-sandbox');
});

test('bytes parses k/m/g suffixes, plain numbers, decimals; junk and empty are 0', () => {
  assert.deepEqual(['512m', '2g', '1G', '64k', '100', '1.5g', '2gb', ' 3 m '].map(D.bytes), [512 * 1048576, 2 * 1073741824, 1073741824, 65536, 100, 1.5 * 1073741824, 2 * 1073741824, 3 * 1048576]);
  assert.deepEqual(['', 'abc', undefined, '-1'].map(D.bytes), [0, 0, 0, 0]);
});

test('limits: the member\'s tier (low by default), follows setTier; MAM_SANDBOX_MEMORY and friends are gone', () => {
  assert.deepEqual(D.limits(u.id), { memory: 1073741824, cpus: 1, pids: 512 });
  Object.assign(process.env, { MAM_SANDBOX_MEMORY: '9g', MAM_SANDBOX_CPUS: '9', MAM_SANDBOX_PIDS: '9' });
  assert.deepEqual(D.limits(u.id), { memory: 1073741824, cpus: 1, pids: 512 });
  delete process.env.MAM_SANDBOX_MEMORY; delete process.env.MAM_SANDBOX_CPUS; delete process.env.MAM_SANDBOX_PIDS;
  setTier(u.id, 'med');
  assert.deepEqual(D.limits(u.id), { memory: 2147483648, cpus: 2, pids: 1024 });
  assert.equal(D.createBody(u.id).HostConfig.NanoCpus, 2e9);
});

/* ---- createBody ---- */
test('createBody: hardened host config, home volume, labels, env with git identity and chatd secret', () => {
  const b = D.createBody(u.id);
  const hc = b.HostConfig;
  assert.equal(b.Image, 'mam-sandbox:latest');
  assert.deepEqual(hc.CapDrop, ['ALL']);
  assert.deepEqual(hc.SecurityOpt, ['no-new-privileges:true']);
  assert.equal(hc.Init, true);
  assert.deepEqual([hc.Memory, hc.MemorySwap, hc.NanoCpus, hc.PidsLimit], [1073741824, 1073741824, 1e9, 512]);
  assert.deepEqual(hc.Mounts, [{ Type: 'volume', Source: `mam-home-u${u.id}`, Target: '/home/mam' }]);
  assert.equal(hc.NetworkMode, 'mam-sandbox');
  assert.equal(hc.Runtime, undefined);
  assert.deepEqual(b.Labels, { 'mam.stack': 'mam', 'mam.uid': String(u.id) });
  assert.deepEqual(b.Env, ["MAM_GIT_NAME=Ada L", "MAM_GIT_EMAIL=ada@example.test", `MAM_CHATD_SECRET=${secretFor(u.id)}`, `MAM_TTYD_CREDENTIAL=${ttydCredential(u.id)}`, "MAM_TOOL_PACKS=devtools", `MAM_CALENDAR_URL=http://localhost:3000/api/bp/v1/calendar`, `MAM_CALENDAR_CREDENTIAL=${calendarCredential(u.id)}`, `MAM_CALENDAR_UID=${u.id}`, `MAM_SCHEDULE_URL=http://localhost:3000/api/bp/v1/schedule`, `MAM_SCHEDULE_CREDENTIAL=${scheduleCredential(u.id)}`, `MAM_SCHEDULE_UID=${u.id}`, `MAM_AMAZON_URL=http://localhost:3000/api/bp/v1/amazon`, `MAM_AMAZON_CREDENTIAL=${amazonCredential(u.id)}`, `MAM_AMAZON_UID=${u.id}`]);
  process.env.MAM_SANDBOX_RUNTIME = 'runsc';
  assert.equal(D.createBody(u.id).HostConfig.Runtime, 'runsc');
  assert.equal(D.createBody(u.id).HostConfig.PidsLimit, 2 * 512 + 64); // gVisor counts host tasks: about 2 per process
  process.env.MAM_SANDBOX_RESOLV = '/opt/mam/sandbox-resolv.conf';
  assert.deepEqual(D.createBody(u.id).HostConfig.Mounts.at(-1), { Type: 'bind', Source: '/opt/mam/sandbox-resolv.conf', Target: '/etc/resolv.conf', ReadOnly: true });
});

/* ---- shape ---- */
test('shape: status mapping, address only when RUNNING, reasons for stopped containers', () => {
  const c = (st, extra = {}) => ({ Name: '/mam-sandbox-u1', State: { StartedAt: '2026-01-01T00:00:00Z', ...st }, NetworkSettings: { Networks: { 'mam-sandbox': { IPAddress: '172.20.0.9' } } }, ...extra });
  const run = D.shape(c({ Status: 'running' }));
  assert.deepEqual(run, { id: 'mam-sandbox-u1', host: 'local', status: 'RUNNING', address: '172.20.0.9', reason: '', startedAt: 1767225600 });
  for (const s of ['created', 'restarting']) assert.deepEqual([D.shape(c({ Status: s })).status, D.shape(c({ Status: s })).address], ['PENDING', '']);
  assert.equal(D.shape(c({ Status: 'exited', ExitCode: 137 })).reason, 'exited 137');
  assert.equal(D.shape(c({ Status: 'exited' })).reason, 'exited');
  assert.equal(D.shape(c({ Status: 'exited', OOMKilled: true })).reason, 'out of memory');
  assert.equal(D.shape(c({ Status: 'dead', Error: 'driver failed' })).reason, 'driver failed');
  assert.equal(D.shape(c({ Status: 'running', StartedAt: '0001-01-01T00:00:00Z' })).startedAt, 0);
  assert.deepEqual(D.shape({}), { id: '', host: 'local', status: 'STOPPED', address: '', reason: 'exited', startedAt: 0 });
  assert.equal(D.shape(c({ Status: 'running' }, { NetworkSettings: { Networks: {} } })).address, '');
  assert.equal(D.shape({ Name: '/x', State: { Status: 'running' } }).address, '');
});

/* ---- describe ---- */
test('describe: null on 404; cached 15 s; fresh bypasses the cache', async () => {
  assert.equal(await R.describe(u.id), null);
  fd.seed(name(), { labels: UID, ip: '172.20.0.7' });
  assert.equal(await R.describe(u.id), null, 'the null is cached');
  const d = await R.describe(u.id, true);
  assert.deepEqual([d.status, d.address, d.id], ['RUNNING', '172.20.0.7', name()]);
  fd.containers.get(name()).State.Status = 'exited';
  assert.equal((await R.describe(u.id)).status, 'RUNNING', 'cached');
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 16000 });
  try { assert.equal((await R.describe(u.id)).status, 'STOPPED', 'cache expired'); } finally { mock.timers.reset(); }
});

test('a transport error (socket gone) is 422 mam_docker_inspect; an unexpected status too', async () => {
  fd.fail = () => 'close';
  await assert.rejects(R.describe(u.id, true), (e) => e.statusCode === 422 && e.code === 'mam_docker_inspect' && /Docker inspect/.test(e.message));
  fd.fail = () => 500;
  await assert.rejects(R.describe(u.id, true), (e) => e.code === 'mam_docker_inspect' && /injected 500/.test(e.message));
  const keep = process.env.MAM_DOCKER_HOST;
  process.env.MAM_DOCKER_HOST = 'unix:///nonexistent/docker.sock';
  try { await assert.rejects(R.describe(u.id, true), (e) => e.code === 'mam_docker_inspect' && /ENOENT/.test(e.message)); } finally { process.env.MAM_DOCKER_HOST = keep; }
});

test('a transport error without a code reports its message', async () => {
  const keep = process.env.MAM_DOCKER_HOST;
  process.env.MAM_DOCKER_HOST = 'ftp://nope'; // an unsupported scheme (https:// is the mutual-TLS one now)
  try { await assert.rejects(R.describe(u.id, true), (e) => e.code === 'mam_docker_inspect' && /only unix/.test(e.message)); } finally { process.env.MAM_DOCKER_HOST = keep; }
});

/* ---- provision ---- */
test('provision creates the volume and writes the marker once', async () => {
  mock.timers.enable({ apis: ['Date'], now: 5_000_000 });
  try { assert.deepEqual(await R.provision(u.id), { volume: `mam-home-u${u.id}` }); } finally { mock.timers.reset(); }
  assert.deepEqual(db.getUserKv(u.id, '_mam_sandbox_provisioned'), { runtime: 'docker', host: 'local', volume: `mam-home-u${u.id}`, at: 5000 });
  assert.deepEqual(fd.volumes.get(`mam-home-u${u.id}`).Labels, { 'mam.stack': 'mam', 'mam.uid': String(u.id) });
  await R.provision(u.id);
  assert.equal(db.getUserKv(u.id, '_mam_sandbox_provisioned').at, 5000, 'marker kept');
  assert.equal(fd.calls(/volumes\/create/).length, 2, 'volume create is idempotent and always sent');
});

test('provision failure is 422 mam_docker_volume', async () => {
  fd.fail = () => 500;
  await assert.rejects(R.provision(u.id), (e) => e.code === 'mam_docker_volume');
  assert.equal(db.getUserKv(u.id, '_mam_sandbox_provisioned'), null);
});

test('provisionSoon: null when unconfigured; swallows and logs errors; resolves otherwise', async () => {
  delete process.env.MAM_RUNTIME;
  assert.equal(S.provisionSoon(u.id), null);
  assert.equal(fd.requests.length, 0);
  process.env.MAM_RUNTIME = 'docker';
  await S.provisionSoon(u.id);
  assert.ok(fd.volumes.has(`mam-home-u${u.id}`));
  const err = mock.method(console, 'error', () => {});
  try {
    fd.fail = () => 500;
    assert.equal(await S.provisionSoon(u.id), undefined);
    assert.match(err.mock.calls[0].arguments[0], /provisioning sandbox for uid=\d+ failed: Docker volume/);
  } finally { err.mock.restore(); }
});

/* ---- ensure ---- */
test('ensure with nothing: volume + create + start, returns the running shape', async () => {
  const r = await R.ensure(u.id);
  assert.deepEqual([r.status, r.id, r.host], ['RUNNING', name(), 'local']);
  assert.match(r.address, /^172\.20\.0\./);
  assert.deepEqual(fd.requests.map((q) => `${q.method} ${q.path}`).filter((p) => !p.includes('/json')), [
    'POST /volumes/create', `POST /containers/create?name=${name()}`, `POST /containers/${name()}/start`]);
  const create = fd.calls(/containers\/create/)[0].body;
  assert.deepEqual(create.HostConfig.CapDrop, ['ALL']);
  assert.equal(create.Labels['mam.uid'], String(u.id));
});

test('ensure returns a running or starting container untouched', async () => {
  fd.seed(name(), { labels: UID });
  const r = await R.ensure(u.id);
  assert.equal(r.status, 'RUNNING');
  assert.equal(fd.calls(/^(POST|DELETE)/).length, 0);
  fd.containers.get(name()).State.Status = 'created'; R.resetCache();
  assert.equal((await R.ensure(u.id)).status, 'PENDING');
  assert.equal(fd.calls(/^(POST|DELETE)/).length, 0);
});

test('ensure recreates a stopped leftover: remove, then create, then start', async () => {
  fd.seed(name(), { labels: UID, status: 'exited', exitCode: 137 });
  const r = await R.ensure(u.id);
  assert.equal(r.status, 'RUNNING');
  const seq = fd.requests.map((q) => `${q.method} ${q.path.split('?')[0]}`).filter((p) => !p.endsWith('/json'));
  assert.deepEqual(seq, ['POST /volumes/create', `DELETE /containers/${name()}`, 'POST /containers/create', `POST /containers/${name()}/start`]);
  assert.match(fd.calls(/^DELETE/)[0].path, /force=true/);
});

test('ensure: a 409 on create means a concurrent ensure won; the winner is returned', async () => {
  fd.onCreate = (n) => { fd.seed(n, { labels: UID, ip: '172.20.0.99' }); };
  const r = await R.ensure(u.id);
  assert.deepEqual([r.status, r.address], ['RUNNING', '172.20.0.99']);
  assert.equal(fd.calls(/\/start$/).length, 0);
});

test('ensure: a 409 whose winner vanished again retries from the top', async () => {
  let n = 0;
  fd.onCreate = (nm) => { if (++n === 1) { fd.seed(nm, { labels: UID }); fd.vanish = true; } };
  fd.fail = (r) => { if (fd.vanish && /\/json$/.test(r.path) && r.method === 'GET') { fd.vanish = false; fd.containers.delete(name()); return 404; } return undefined; };
  const r = await R.ensure(u.id);
  assert.equal(r.status, 'RUNNING');
  assert.equal(n, 2);
});

test('ensure: a missing image is 422 mam_docker_image naming MAM_SANDBOX_IMAGE', async () => {
  fd.missingImages.add('mam-sandbox:latest');
  await assert.rejects(R.ensure(u.id), (e) => e.statusCode === 422 && e.code === 'mam_docker_image' && /MAM_SANDBOX_IMAGE=mam-sandbox:latest/.test(e.message));
});

test('images: the base image and every registry variant, present or missing (a 404); an engine failure is null, never missing', async () => {
  fd.missingImages.add('mam-sandbox-browser:latest');
  const r = await R.images();
  assert.deepEqual(r[0], { name: 'mam-sandbox:latest', present: true });
  assert.deepEqual(r.find((i) => i.name === 'mam-sandbox-browser:latest'), { name: 'mam-sandbox-browser:latest', present: false });
  fd.fail = (q) => (q.path.startsWith('/images/') ? 500 : undefined);
  assert.ok((await R.images()).every((i) => i.present === null));
});

test('ensure: create and start failures are 422 mam_docker_create / mam_docker_start', async () => {
  fd.fail = (r) => (r.path.startsWith('/containers/create') ? 500 : undefined);
  await assert.rejects(R.ensure(u.id), (e) => e.code === 'mam_docker_create');
  fd.fail = (r) => (r.path.endsWith('/start') ? 500 : undefined);
  await assert.rejects(R.ensure(u.id), (e) => e.code === 'mam_docker_start');
});

test('ensure: when the container cannot be inspected after start, a PENDING stub is returned', async () => {
  let started = false;
  fd.fail = (r) => { if (r.path.endsWith('/start')) started = true; else if (started && /\/json$/.test(r.path)) return 404; return undefined; };
  const r = await R.ensure(u.id);
  assert.deepEqual(r, { id: name(), host: 'local', status: 'PENDING', address: '', reason: '', startedAt: 0 });
});

/* ---- stop / running ---- */
test('stop removes the container (home volume stays), forgets the cache, and is fine on 404', async () => {
  fd.seed(name(), { labels: UID });
  assert.equal((await R.describe(u.id)).status, 'RUNNING');
  assert.equal(await R.stop(u.id), true);
  assert.equal(fd.containers.size, 0);
  assert.equal(await R.describe(u.id), null, 'cache was dropped');
  assert.equal(await R.stop(u.id), true, '404 is fine');
  fd.fail = () => 500;
  await assert.rejects(R.stop(u.id), (e) => e.code === 'mam_docker_remove');
});

test('running(): filters by stack label + status, parses uid, skips containers without a valid mam.uid', async () => {
  fd.seed('mam-sandbox-u3', { labels: { 'mam.stack': 'mam', 'mam.uid': '3' }, created: 1700000123 });
  fd.seed('mam-sandbox-u4', { labels: { 'mam.stack': 'mam', 'mam.uid': '4' }, status: 'exited' });
  fd.seed('other-sandbox-u5', { labels: { 'mam.stack': 'other', 'mam.uid': '5' } });
  fd.seed('mam-nouid', { labels: { 'mam.stack': 'mam' } });
  fd.seed('mam-baduid', { labels: { 'mam.stack': 'mam', 'mam.uid': 'x' } });
  assert.deepEqual(await R.running(), [{ id: 'mam-sandbox-u3', uid: 3, status: 'RUNNING', startedAt: 1700000123 }]);
  const q = fd.calls(/containers\/json/)[0].path;
  assert.deepEqual(JSON.parse(decodeURIComponent(q.split('filters=')[1])), { label: ['mam.stack=mam'], status: ['running'] });
});

test('running(): odd list bodies are tolerated; failures are mam_docker_list', async () => {
  fd.fail = (r) => (r.path.startsWith('/containers/json') ? { status: 200, body: { not: 'array' } } : undefined);
  assert.deepEqual(await R.running(), []);
  fd.fail = (r) => (r.path.startsWith('/containers/json') ? { status: 200, body: [{ Labels: { 'mam.uid': '8' } }] } : undefined);
  assert.deepEqual(await R.running(), [{ id: '', uid: 8, status: 'RUNNING', startedAt: 0 }]);
  fd.fail = () => 500;
  await assert.rejects(R.running(), (e) => e.code === 'mam_docker_list');
});

/* ---- sandbox facade ---- */
test('constants and sessionFor: virtual host, home dir, claude-<segments>-<8hex sha1(cwd)>, nested cwd', () => {
  assert.deepEqual([S.SANDBOX_HOST, S.SANDBOX_HOME], ['sandbox', '/home/mam']);
  const h = (cwd) => createHash('sha1').update(cwd).digest('hex').slice(0, 8);
  assert.deepEqual(S.sessionFor('my-proj'), { name: `claude-my-proj-${h('/home/mam/projects/my-proj')}`, cwd: '/home/mam/projects/my-proj' });
  const n = S.sessionFor('the-workshop/website'); // W3: nested cwd, segments joined by '-', the hash keeps same-named projects apart
  assert.deepEqual(n, { name: `claude-the-workshop-website-${h('/home/mam/projects/the-workshop/website')}`, cwd: '/home/mam/projects/the-workshop/website' });
  assert.notEqual(n.name, S.sessionFor('a-better-software/website').name);
  assert.notEqual(S.sessionFor('a/b-c').name, S.sessionFor('a-b/c').name);
  assert.equal(typeof S.ensure, 'function');
});

/* ---- XFS homes mode (P3 quotas) ---- */
const xfs = () => { Object.assign(process.env, { MAM_SANDBOX_HOMES: '/srv/homes/', MAM_SANDBOX_HOMES_DEVICE: '/dev/sdz1' }); };
const helperName = () => `mam-quota-u${u.id}`;
const helperReqs = () => fd.requests.filter((q) => q.path.includes(helperName())).map((q) => `${q.method} ${q.path.split('?')[0]}`);

test('homesRoot / homeDir / projectId: trailing slashes trimmed, base env, junk base falls back', () => {
  assert.equal(D.homesRoot(), '');
  xfs();
  assert.equal(D.homesRoot(), '/srv/homes');
  assert.equal(D.homeDir(u.id), `/srv/homes/mam-u${u.id}`);
  assert.equal(D.projectId(u.id), 100000 + u.id);
  process.env.MAM_QUOTA_PROJECT_BASE = '5000';
  assert.equal(D.projectId(7), 5007);
  process.env.MAM_QUOTA_PROJECT_BASE = 'x';
  assert.equal(D.projectId(7), 100007);
  process.env.MAM_SANDBOX_PREFIX = 'stk';
  assert.equal(D.homeDir(7), '/srv/homes/stk-u7');
});

test('createBody: XFS mode bind-mounts the home directory, otherwise the named volume', () => {
  assert.equal(D.createBody(u.id).HostConfig.Mounts[0].Type, 'volume');
  xfs();
  assert.deepEqual(D.createBody(u.id).HostConfig.Mounts, [{ Type: 'bind', Source: `/srv/homes/mam-u${u.id}`, Target: '/home/mam' }]);
});

test('createBody: the read-only Claude store mount appears only when MAM_CLAUDE_STORE is set', () => {
  assert.equal(D.createBody(u.id).HostConfig.Mounts.length, 1);
  process.env.MAM_CLAUDE_STORE = '/claude-store';
  try {
    assert.deepEqual(D.createBody(u.id).HostConfig.Mounts[1], { Type: 'volume', Source: 'mam-claude', Target: '/opt/mam/claude', ReadOnly: true });
  } finally { delete process.env.MAM_CLAUDE_STORE; }
});

test('quotaScript: new home built as <dir>.new then renamed, project id, kib-rounded hard limit, paths under /homes', () => {
  xfs();
  const sc = D.quotaScript(u.id, 5 * 1024 ** 3 + 1500);
  const d = `/homes/mam-u${u.id}`; const id = 100000 + u.id;
  assert.equal(sc, `set -e; if [ ! -d ${d} ]; then rm -rf ${d}.new; mkdir ${d}.new; ` +
    `xfs_quota -x -c 'project -s -p ${d}.new ${id}' /homes >/dev/null; chmod 700 ${d}.new; chown 1000:1000 ${d}.new; mv ${d}.new ${d}; fi; ` +
    `xfs_quota -x -c 'limit -p bhard=${5 * 1024 ** 2 + 1}k ${id}' /homes; xfs_quota -x -c 'quota -p -N ${id}' /homes`);
  assert.match(D.quotaScript(u.id, -5), /bhard=0k/);
});

test('quotaScript + helper body with MAM_SANDBOX_ID_SHIFT: new home chowned to 1000+shift, helper in the host user namespace', async () => {
  xfs();
  assert.match(D.quotaScript(u.id, 1024), /chown 1000:1000 /);
  process.env.MAM_SANDBOX_ID_SHIFT = '165536';
  try {
    assert.match(D.quotaScript(u.id, 1024), /chown 166536:166536 /);
    await R.provision(u.id);
    assert.equal(fd.calls(/containers\/create/)[0].body.HostConfig.UsernsMode, 'host');
  } finally { delete process.env.MAM_SANDBOX_ID_SHIFT; }
});

test('provision (XFS): runs the hardened helper, writes the marker, then skips the helper', async () => {
  xfs(); mock.timers.enable({ apis: ['Date'], now: 7_000_000 });
  try { assert.deepEqual(await R.provision(u.id), { home: `/srv/homes/mam-u${u.id}` }); } finally { mock.timers.reset(); }
  const c = fd.calls(/containers\/create/);
  assert.equal(c.length, 1);
  assert.equal(c[0].path, `/containers/create?name=${helperName()}`);
  assert.deepEqual(c[0].body, {
    Image: 'mam-sandbox:latest', User: '0', Entrypoint: ['sh', '-c'], Cmd: [D.quotaScript(u.id, 2 * 1024 ** 3)], Tty: true,
    Labels: { 'mam.stack': 'mam', 'mam.role': 'quota' },
    HostConfig: {
      Binds: ['/srv/homes:/homes'], Devices: [{ PathOnHost: '/dev/sdz1', PathInContainer: '/dev/sdz1', CgroupPermissions: 'rw' }],
      CapDrop: ['ALL'], CapAdd: ['SYS_ADMIN', 'CHOWN'], SecurityOpt: ['no-new-privileges:true'], NetworkMode: 'none',
    },
  });
  assert.deepEqual(helperReqs(), [`DELETE /containers/${helperName()}`, `POST /containers/create`, `POST /containers/${helperName()}/start`,
    `POST /containers/${helperName()}/wait`, `DELETE /containers/${helperName()}`]);
  assert.equal(fd.containers.size, 0, 'helper removed');
  assert.equal(fd.volumes.size, 0);
  assert.deepEqual(db.getUserKv(u.id, '_mam_sandbox_provisioned'), { runtime: 'docker', host: 'local', home: `/srv/homes/mam-u${u.id}`, storage: 2 * 1024 ** 3, at: 7000 });
  fd.requests.length = 0;
  assert.deepEqual(await R.provision(u.id), { home: `/srv/homes/mam-u${u.id}` });
  assert.equal(fd.requests.length, 0, 'second call: no helper');
});

test('provision (XFS): a tier change with different storage re-runs the helper with the new limit; same storage does not', async () => {
  xfs();
  await R.provision(u.id);
  fd.requests.length = 0;
  setTier(u.id, 'med');
  await R.provision(u.id);
  assert.equal(fd.calls(/containers\/create/).length, 1);
  assert.match(fd.calls(/containers\/create/)[0].body.Cmd[0], new RegExp(`bhard=${5 * 1024 ** 2}k`));
  assert.equal(db.getUserKv(u.id, '_mam_sandbox_provisioned').storage, 5 * 1024 ** 3);
  process.env.MAM_TIERS = JSON.stringify({ med: { storage: '5g', memory: '8g' } });
  fd.requests.length = 0;
  await R.provision(u.id);
  assert.equal(fd.requests.length, 0);
});

test('provision (XFS): a non-zero helper exit is 422 mam_docker_quota with the log text; the helper is always removed', async () => {
  xfs(); fd.waitCode = 3; fd.logs = 'xfs_quota:  cannot set\r\nlimits   failed \n';
  await assert.rejects(R.provision(u.id), (e) => e.statusCode === 422 && e.code === 'mam_docker_quota' && e.message.includes('helper exited 3: xfs_quota: cannot set limits failed'));
  assert.equal(fd.containers.size, 0);
  assert.equal(db.getUserKv(u.id, '_mam_sandbox_provisioned'), null);
  assert.equal(fd.calls(/logs/).length, 1);
});

test('provision (XFS): unreadable logs still give the exit code; start failure and create 404 clean up / map', async () => {
  xfs(); fd.waitCode = 1;
  fd.fail = (r) => (r.path.includes('/logs') ? 500 : undefined);
  await assert.rejects(R.provision(u.id), (e) => e.code === 'mam_docker_quota' && /helper exited 1: $/.test(e.message));
  assert.equal(fd.containers.size, 0);
  fd.fail = (r) => (r.path.endsWith('/start') ? 500 : undefined);
  await assert.rejects(R.provision(u.id), (e) => e.code === 'mam_docker_quota');
  assert.equal(fd.containers.size, 0, 'removed after a failed start');
  fd.fail = null; fd.missingImages.add('mam-sandbox:latest');
  await assert.rejects(R.provision(u.id), (e) => e.statusCode === 422 && e.code === 'mam_docker_image' && /MAM_SANDBOX_IMAGE=mam-sandbox:latest/.test(e.message));
});

test('provision (XFS): a stale helper of the same name is removed first; missing device is 422 before any engine call', async () => {
  xfs(); fd.seed(helperName(), { status: 'exited' });
  await R.provision(u.id);
  assert.equal(fd.containers.size, 0);
  fd.reset(); delete process.env.MAM_SANDBOX_HOMES_DEVICE; db.delUserKv(u.id, '_mam_sandbox_provisioned');
  await assert.rejects(R.provision(u.id), (e) => e.statusCode === 422 && e.code === 'mam_docker_quota' && /MAM_SANDBOX_HOMES_DEVICE/.test(e.message));
  assert.equal(fd.requests.length, 0);
});

test('ensure (XFS): provisions via the helper, creates no volume, and the sandbox binds the home', async () => {
  xfs();
  const r = await R.ensure(u.id);
  assert.equal(r.status, 'RUNNING');
  assert.equal(fd.volumes.size, 0);
  assert.equal(fd.calls(/volumes\/create/).length, 0);
  assert.deepEqual(fd.containers.get(name()).body.HostConfig.Mounts, [{ Type: 'bind', Source: `/srv/homes/mam-u${u.id}`, Target: '/home/mam' }]);
});

test('provision (volume mode): a marker from XFS mode is rewritten to the volume', async () => {
  db.setUserKv(u.id, '_mam_sandbox_provisioned', { runtime: 'docker', host: 'local', home: '/x', at: 1 });
  await R.provision(u.id);
  assert.equal(db.getUserKv(u.id, '_mam_sandbox_provisioned').volume, `mam-home-u${u.id}`);
});

test('unlimited_disk: the XFS quota helper sets bhard=0 (no limit, lifting an earlier quota); revoke restores the tier', async () => {
  const P2 = await import('../../server/lib/perms.js');
  xfs();
  await D.provision(u.id);
  assert.match(fd.calls(/containers\/create/)[0].body.Cmd[0], /bhard=2097152k/);
  P2.grantPerm(u.id, 'unlimited_disk');
  await D.provision(u.id);
  const c = fd.calls(/containers\/create/);
  assert.match(c[c.length - 1].body.Cmd[0], /bhard=0k/);
  assert.equal(db.getUserKv(u.id, '_mam_sandbox_provisioned').storage, 0);
  P2.revokePerm(u.id, 'unlimited_disk');
  await D.provision(u.id);
  assert.match(fd.calls(/containers\/create/).pop().body.Cmd[0], /bhard=2097152k/);
});

/* ---- the host capacity gate (MAM_SANDBOX_MEM_BUDGET) ---- */
test('capacity gate: a start past MAM_SANDBOX_MEM_BUDGET is refused (mam_host_full); a running sandbox and an unset budget are untouched', async () => {
  const v = await addUser({ display_name: 'Bo', email: 'bo@example.test' });
  const w = await addUser({ display_name: 'Cy', email: 'cy@example.test' });
  process.env.MAM_SANDBOX_MEM_BUDGET = '2g'; // two low-tier (1g) sandboxes fit, a third does not
  try {
    assert.equal((await R.ensure(u.id)).status !== 'STOPPED', true);
    assert.equal((await R.ensure(v.id)).status !== 'STOPPED', true);
    await assert.rejects(R.ensure(w.id), (e) => e.code === 'mam_host_full');
    assert.equal((await R.ensure(u.id)).status !== 'STOPPED', true); // already running: never refused
    await R.stop(v.id);
    assert.equal((await R.ensure(w.id)).status !== 'STOPPED', true); // a freed share admits the next member
    delete process.env.MAM_SANDBOX_MEM_BUDGET;
    assert.equal((await R.ensure(v.id)).status !== 'STOPPED', true); // no budget = no gate
  } finally { delete process.env.MAM_SANDBOX_MEM_BUDGET; }
});

test('capacity gate: MAM_SANDBOX_MEM_PER counts a running sandbox at the measured size, never above its own limit', async () => {
  const ids = [];
  for (const n of ['p1', 'p2', 'p3', 'p4']) ids.push((await addUser({ display_name: n, email: n + '@example.test' })).id);
  Object.assign(process.env, { MAM_SANDBOX_MEM_BUDGET: '1g', MAM_SANDBOX_MEM_PER: '400m' }); // 1g holds two at 400m, not three
  try {
    await R.ensure(ids[0]); await R.ensure(ids[1]);
    await assert.rejects(R.ensure(ids[2]), (e) => e.code === 'mam_host_full');
    process.env.MAM_SANDBOX_MEM_PER = '8g'; // above the 1g tier limit: the limit counts, so one fills the budget
    await R.stop(ids[0]); await R.stop(ids[1]);
    await R.ensure(ids[2]);
    await assert.rejects(R.ensure(ids[3]), (e) => e.code === 'mam_host_full');
  } finally { delete process.env.MAM_SANDBOX_MEM_BUDGET; delete process.env.MAM_SANDBOX_MEM_PER; for (const i of ids) await R.stop(i); }
});

test('staggered starts: at most MAM_SANDBOX_START_PARALLEL sandboxes boot at once, each keeps its slot until its agent port answers', async () => {
  const ids = [];
  for (const n of ['s1', 's2', 's3', 's4', 's5']) ids.push((await addUser({ display_name: n, email: n + '@example.test' })).id);
  const keep = D._start.portOpen;
  let now = 0, peak = 0;
  const probes = new Map(); // address -> probes seen: the agent "answers" on the third
  D._start.portOpen = async (address) => {
    const n = (probes.get(address) || 0) + 1; probes.set(address, n);
    if (n === 1) { now++; peak = Math.max(peak, now); }
    if (n < 3) return false;
    now--; return true;
  };
  Object.assign(process.env, { MAM_SANDBOX_START_PARALLEL: '2', MAM_SANDBOX_START_SETTLE_MS: '5000' });
  try {
    const out = await Promise.all(ids.map((i) => R.ensure(i)));
    assert.equal(out.every((t) => t.status !== 'STOPPED'), true); // nobody is refused, the rest waited in line
    assert.equal(peak, 2);
    assert.equal(probes.size, 5);
  } finally {
    D._start.portOpen = keep; delete process.env.MAM_SANDBOX_START_PARALLEL; delete process.env.MAM_SANDBOX_START_SETTLE_MS;
    for (const i of ids) await R.stop(i);
  }
});

test('destroyHome: stops the sandbox and forgets the provisioned marker; named-volume mode reports the volume as left', async () => {
  await R.ensure(u.id);
  const r = await R.destroyHome(u.id);
  assert.deepEqual(r, { volume: D.volumeName(u.id), left: true });
  assert.equal((await R.running()).some((x) => x.uid === u.id), false);
  assert.match(D.removeHomeScript(7), /own\(\) \{ chown 0:0 "\$1"; chmod u\+rwx "\$1";.*if \[ -d \/homes\/mam-u7 \]; then own \/homes\/mam-u7; rm -rf \/homes\/mam-u7; fi/);
});

test('network allowance: a member past their monthly upload allowance cannot start (mam_net_used); another member can', async () => {
  const { record } = await import('../../server/lib/netuse.js');
  const v = await addUser({ display_name: 'Di', email: 'di@example.test' });
  record(u.id, { counter: 151 * 1073741824, cid: 'x' });
  await assert.rejects(R.ensure(u.id), (e) => e.code === 'mam_net_used');
  assert.equal((await R.ensure(v.id)).status !== 'STOPPED', true);
});
