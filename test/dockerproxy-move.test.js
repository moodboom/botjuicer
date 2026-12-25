// The docker proxy and the move of a home (server/dockerproxy.js, server/lib/runtime/copy.js): the three helper bodies are admitted only
// as the proxy itself builds them, attach only to the two streaming helpers with their one query each, and a home really travels
// THROUGH a proxy in both directions: the reader's stream forwarded, the unpacker's stdin fed from a request body over the engine's
// hijacked connection.
import { addUser, freshDb } from './helpers.js';
import { startFakeDocker } from './docker-fake.js';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';

process.env.MAM_MODULES = 'none';
const db = await freshDb();
const fdP = await startFakeDocker(); // the engine BEHIND the proxy (the proxy's upstream is MAM_DOCKER_HOST)
const sockP = process.env.MAM_DOCKER_HOST;
const fd3 = await startFakeDocker(); // an engine the app talks to directly
process.env.MAM_DOCKER_HOST = sockP;
const P = await import('../server/dockerproxy.js');
const CP = await import('../server/lib/runtime/copy.js');
const D = await import('../server/lib/runtime/docker.js');
const R = await import('../server/lib/runtime/index.js');
const HS = await import('../server/lib/runtime/hosts.js');
const MV = await import('../server/lib/move.js');
const refusals = [];
const proxy = P.createProxy({ log: (m) => refusals.push(m) });
await new Promise((ok) => proxy.listen(0, '127.0.0.1', ok));
const port = proxy.address().port;
const keepMv = { ...MV._deps };
let u, hp, h3;
beforeEach(async () => {
  await freshDb(); db.run('DELETE FROM member_moves'); db.run('DELETE FROM member_hosts'); db.run('DELETE FROM hosts WHERE id != 1');
  Object.assign(process.env, { MAM_TIER_DEFAULT: 'low', MAM_SANDBOX_HOMES: '/srv/homes', MAM_SANDBOX_HOMES_DEVICE: '/dev/sdz1', MAM_SANDBOX_START_SETTLE_MS: '0' });
  delete process.env.MAM_SANDBOX_ID_SHIFT;
  fdP.reset(); fd3.reset(); R.resetCache(); refusals.length = 0;
  hp = HS.add({ instance: '', docker_host: `http://127.0.0.1:${port}`, net: '10.201' });
  h3 = HS.add({ instance: '', docker_host: `unix://${fd3.sock}`, net: '10.202' });
  u = await addUser();
  MV._deps.log = () => {};
});
after(async () => {
  Object.assign(MV._deps, keepMv);
  for (const k of ['MAM_SANDBOX_HOMES', 'MAM_SANDBOX_HOMES_DEVICE', 'MAM_MODULES']) delete process.env[k];
  db.run('DELETE FROM member_moves'); db.run('DELETE FROM member_hosts'); db.run('DELETE FROM hosts WHERE id != 1');
  proxy.closeAllConnections?.(); await new Promise((ok) => proxy.close(ok)); await fdP.close(); await fd3.close();
});
const V = '/v1.43';
const name = (kind) => CP.helperName('mam', kind, u.id);
const body = (kind, uid = u.id) => CP.helperBody(kind, { prefix: 'mam', image: 'mam-sandbox:latest', homes: '/srv/homes', uid });
const create = (kind, b = body(kind), n = name(kind)) => P.check('POST', `${V}/containers/create?name=${n}`, b);
const clone = (o) => JSON.parse(JSON.stringify(o));

test('the three move helpers pass exactly as the proxy builds them, and what the runtime sends is that', () => {
  for (const kind of CP.KINDS) assert.equal(create(kind), '', kind);
  const out = body('moveout'), inn = body('movein'), sum = body('movesum');
  assert.deepEqual([out.HostConfig.Mounts[0].ReadOnly, sum.HostConfig.Mounts[0].ReadOnly, inn.HostConfig.Mounts[0].ReadOnly], [true, true, false], 'the two readers cannot write the home');
  for (const b of [out, inn, sum]) {
    assert.deepEqual(b.HostConfig.Mounts.map((m) => m.Source), [`/srv/homes/mam-u${u.id}`], 'the member\'s own home and nothing else');
    assert.deepEqual([b.User, b.HostConfig.NetworkMode, b.HostConfig.CapDrop, b.HostConfig.CapAdd, b.HostConfig.Privileged, b.HostConfig.UsernsMode, b.HostConfig.ReadonlyRootfs, b.Labels['mam.uid']], ['1000:1000', 'none', ['ALL'], undefined, undefined, undefined, true, undefined]);
  }
  assert.deepEqual([out.OpenStdin, inn.OpenStdin, out.HostConfig.LogConfig.Type, inn.HostConfig.LogConfig.Type], [false, true, 'none', 'none'], 'the archive never reaches the host\'s container log');
});

test('any other body under a move helper\'s name is refused: another command, a writable reader, another home, a capability, a network, another image', () => {
  const bad = [
    ['moveout', (b) => { b.Cmd = ['cat /etc/shadow']; }],
    ['moveout', (b) => { b.Cmd[0] += '; rm -rf .'; }],
    ['movein', (b) => { b.Cmd = [CP.SCRIPTS.moveout]; }],
    ['moveout', (b) => { b.HostConfig.Mounts[0].ReadOnly = false; }],
    ['movesum', (b) => { delete b.HostConfig.Mounts[0].ReadOnly; }],
    ['moveout', (b) => { b.HostConfig.Mounts[0].Source = `/srv/homes/mam-u${u.id + 1}`; }],
    ['moveout', (b) => { b.HostConfig.Mounts[0].Source = '/srv/homes'; }],
    ['movein', (b) => { b.HostConfig.Mounts[0].Source = '/'; }],
    ['movein', (b) => { b.HostConfig.Mounts.push({ Type: 'bind', Source: '/var/run/docker.sock', Target: '/d' }); }],
    ['movein', (b) => { b.HostConfig.Binds = ['/:/host']; }],
    ['movein', (b) => { b.HostConfig.CapAdd = ['SYS_ADMIN']; }],
    ['movein', (b) => { b.HostConfig.CapDrop = []; }],
    ['movein', (b) => { b.HostConfig.Privileged = true; }],
    ['movein', (b) => { b.HostConfig.UsernsMode = 'host'; }],
    ['movein', (b) => { b.HostConfig.PidMode = 'host'; }],
    ['movein', (b) => { b.HostConfig.SecurityOpt = []; }],
    ['movein', (b) => { b.HostConfig.ReadonlyRootfs = false; }],
    ['movein', (b) => { b.HostConfig.Devices = [{ PathOnHost: '/dev/sdz1', PathInContainer: '/dev/sdz1', CgroupPermissions: 'rw' }]; }],
    ['moveout', (b) => { b.HostConfig.NetworkMode = 'mam-sandbox'; }],
    ['moveout', (b) => { b.HostConfig.LogConfig = { Type: 'json-file' }; }],
    ['moveout', (b) => { b.User = '0'; }],
    ['moveout', (b) => { b.Image = 'alpine'; }],
    ['moveout', (b) => { b.Entrypoint = ['sh', '-c']; }],
    ['moveout', (b) => { b.Env = ['X=1']; }],
    ['moveout', (b) => { b.Labels['mam.stack'] = 'other'; }],
  ];
  for (const [kind, mut] of bad) { const b = clone(body(kind)); mut(b); assert.equal(create(kind, b), `not the ${kind} helper`, mut.toString()); }
  // a helper of one kind under the name of another, or of another member
  assert.equal(create('moveout', body('movein')), 'not the moveout helper');
  assert.equal(create('moveout', body('moveout'), CP.helperName('mam', 'moveout', u.id + 1)), 'not the moveout helper');
  assert.equal(create('moveout', body('moveout'), 'mam-moveout-u0'), 'container name');
  assert.equal(create('moveout', body('moveout'), 'other-moveout-u1'), 'container name');
  // the quota helper's and the sandbox's own checks are as they were: a move body is not one of them
  assert.notEqual(P.check('POST', `${V}/containers/create?name=mam-quota-u${u.id}`, body('movein')), '');
  assert.notEqual(P.check('POST', `${V}/containers/create?name=${D.containerName(u.id)}`, body('movein')), '');
  // named-volume mode has no move at all
  delete process.env.MAM_SANDBOX_HOMES;
  for (const kind of CP.KINDS) assert.equal(create(kind), 'move helper without MAM_SANDBOX_HOMES');
  assert.equal(P.check('POST', `${V}/containers/${name('moveout')}/attach?${CP.ATTACH.moveout}`), 'attach');
});

test('attach: only the reader and the unpacker, each with its one exact query; never a workspace, the quota helper, the store or the listing', () => {
  const at = (n, q, method = 'POST', b = undefined) => P.check(method, `${V}/containers/${n}/attach${q}`, b);
  assert.equal(at(name('moveout'), '?stream=1&stdout=1&stderr=1'), '');
  assert.equal(at(name('movein'), '?stream=1&stdin=1&stdout=1&stderr=1'), '');
  for (const q of ['', '?stream=1&stdin=1&stdout=1&stderr=1', '?stream=1&stdout=1&stderr=1&logs=1', '?stdout=1&stderr=1&stream=1', '?stream=1&stdout=1&stderr=1&detachKeys=x', '?stream=1&stdout=1&stderr=1#&stdin=1', '?stream=1&stdout=1&stderr=1?stdin=1']) assert.equal(at(name('moveout'), q), 'attach query', `reader ${q}`);
  for (const q of ['', '?stream=1&stdout=1&stderr=1', '?stream=1&stdin=1&stdout=1&stderr=1&logs=1']) assert.equal(at(name('movein'), q), 'attach query', `unpacker ${q}`);
  for (const n of [D.containerName(u.id), `mam-quota-u${u.id}`, 'mam-store', name('movesum'), 'other-movein-u1', 'x']) assert.equal(at(n, '?stream=1&stdin=1&stdout=1&stderr=1'), 'attach', n);
  assert.equal(at(name('moveout'), '?stream=1&stdout=1&stderr=1', 'GET'), 'attach');
  assert.equal(at(name('moveout'), '?stream=1&stdout=1&stderr=1', 'POST', { x: 1 }), 'attach query');
  // nothing else new is open: exec, archive (docker cp), a websocket attach, an update
  for (const tail of ['exec', 'archive?path=/', 'attach/ws', 'update', 'export', 'kill']) assert.notEqual(P.check('POST', `${V}/containers/${name('movein')}/${tail}`), '', tail);
  assert.notEqual(P.check('GET', `${V}/containers/${name('moveout')}/archive?path=/home/mam`), '');
  assert.notEqual(P.check('PUT', `${V}/containers/${name('movein')}/archive?path=/home/mam`), '');
});

// one raw request to the proxy -> {status, text}; `body` a string sent as it is, `hold` = send the head and only this much of the body
const raw = (method, path, { body = '', headers = {}, hold = null, to = port } = {}) => new Promise((ok, no) => {
  const req = request({ host: '127.0.0.1', port: to, method, path, headers: { ...(body || hold !== null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body || 'x'.repeat(100)) } : {}), ...headers } }, (res) => {
    let text = ''; res.on('data', (c) => { text += c; }); res.on('end', () => ok({ status: res.statusCode, text })); res.on('error', () => ok({ status: res.statusCode, text }));
  });
  req.on('error', (e) => no(e));
  if (hold !== null) { req.flushHeaders(); req.write(hold); } else req.end(body);
});

test('the engine is sent the body that was JUDGED, never the caller\'s bytes: a key written twice does not reach it, for every create the proxy admits', async () => {
  // what the runtime really sends for each kind, taken from a run through the proxy
  HS.assign(u.id, hp.id);
  await D.makeHomeOn(u.id, hp);
  await D.runStoreHelper('true', [], { host: hp }).catch(() => {});
  const sentBy = (re) => fdP.requests.find((q) => q.method === 'POST' && re.test(q.path)).body;
  const kinds = [
    [D.containerName(u.id), D.createBody(u.id)],
    [`mam-quota-u${u.id}`, sentBy(/create\?name=mam-quota-u/)],
    ['mam-store', sentBy(/create\?name=mam-store/)],
    ...CP.KINDS.map((k) => [name(k), body(k)]),
  ];
  const evil = '"HostConfig":{"Privileged":true,"PidMode":"host","Binds":["/:/host"],"CapAdd":["ALL"],"UsernsMode":"host"},';
  for (const [n, b] of kinds) {
    const json = JSON.stringify(b);
    const dup = json.replace('"HostConfig":', `${evil}"HostConfig":`);
    assert.equal(JSON.stringify(JSON.parse(dup)), json, 'to this process the doubled body IS the admitted one');
    fdP.requests.length = 0; fdP.containers.clear();
    const r = await raw('POST', `${V}/containers/create?name=${n}`, { body: dup });
    assert.equal(r.status, 201, `${n}: ${r.text}`);
    const got = fdP.requests.find((q) => /containers\/create/.test(q.path));
    assert.equal(got.raw, json, `${n}: the engine got exactly the judged object`);
    assert.equal(got.raw.split('"HostConfig"').length - 1, 1, `${n}: one HostConfig`);
    assert.equal(/Privileged|PidMode|\/:\/host/.test(got.raw), false, n);
    assert.equal(got.headers['content-length'], String(Buffer.byteLength(json)), 'with its own length');
    assert.equal(got.headers['transfer-encoding'], undefined);
  }
  // a chunked body is re-sent with a length too
  fdP.requests.length = 0; fdP.containers.clear();
  const json = JSON.stringify(body('movesum'));
  const chunked = await new Promise((ok, no) => { const req = request({ host: '127.0.0.1', port, method: 'POST', path: `${V}/containers/create?name=${name('movesum')}`, headers: { 'transfer-encoding': 'chunked', 'content-type': 'text/weird' } }, (res) => { res.resume(); res.on('end', () => ok(res.statusCode)); }); req.on('error', no); req.write(json.slice(0, 50)); req.end(json.slice(50)); });
  assert.equal(chunked, 201);
  const got = fdP.requests.find((q) => /containers\/create/.test(q.path));
  assert.deepEqual([got.raw, got.headers['content-length'], got.headers['transfer-encoding'], got.headers['content-type']], [json, String(Buffer.byteLength(json)), undefined, 'application/json']);
});

test('the attach path and query are compared whole: nothing rides in front of the admitted query', () => {
  const p = `${V}/containers/${name('moveout')}/attach`;
  for (const q of ['?logs=1&stdin=1&x=/attach?stream=1&stdout=1&stderr=1', '?#/attach?stream=1&stdout=1&stderr=1', '?detachKeys=a&y=/attach?stream=1&stdout=1&stderr=1', '?stream=1&stdout=1&stderr=1&'])
    assert.equal(P.check('POST', p + q), 'attach query', q);
  assert.equal(P.check('POST', `${V}/containers/${name('movein')}/attach?stdin=0&z=/attach?stream=1&stdin=1&stdout=1&stderr=1`), 'attach query');
  assert.equal(P.check('POST', `${p}?stream=1&stdout=1&stderr=1`), '');
});

test('no request ends the proxy: a path that reads as a host, a bad escape, filters that are not an object are refused and the next call is served', async () => {
  for (const [m, path, b] of [['GET', '//v1.43/_ping'], ['POST', `//v1.43/containers/${name('movein')}/attach?${CP.ATTACH.movein}`], ['GET', 'v1.43/_ping'], ['GET', `${V}/containers/%E0%A4%A/json`], ['GET', `${V}/images/%zz/json`],
    ['GET', `${V}/containers/json?filters=null`], ['GET', `${V}/containers/json?filters=${encodeURIComponent('{"label":5}')}`], ['POST', `${V}/containers/create?name=${D.containerName(u.id)}`, { HostConfig: { CapDrop: ['ALL'], SecurityOpt: 5 }, Labels: { 'mam.stack': 'mam' }, Image: 'mam-sandbox:latest' }],
    ['POST', `${V}/volumes/create`, null], [undefined, undefined]]) {
    let why;
    assert.doesNotThrow(() => { why = P.check(m, path, b); }, `${m} ${path}`);
    assert.notEqual(why, '', `${m} ${path}`);
  }
  // over the wire, at the running proxy
  for (const path of ['//v1.43/_ping', `//v1.43/containers/${name('movein')}/attach?${CP.ATTACH.movein}`, `${V}/containers/json?filters=null`]) {
    const r = await raw(path.includes('attach') ? 'POST' : 'GET', path);
    assert.equal(r.status, 403, path);
  }
  assert.equal((await raw('GET', `${V}/_ping`)).status !== 403, true, 'the proxy still serves');
});

test('a member id in one form only (no leading zero), for every kind and every call on a name', () => {
  for (const kind of ['sandbox', 'quota', ...CP.KINDS]) {
    for (const id of [`0${u.id}`, `00${u.id}`, '0', '00']) {
      const n = `mam-${kind}-u${id}`;
      assert.equal(P.check('POST', `${V}/containers/create?name=${n}`, CP.KINDS.includes(kind) ? body(kind) : D.createBody(u.id)), 'container name', n);
      assert.notEqual(P.check('GET', `${V}/containers/${n}/json`), '', n);
      assert.notEqual(P.check('DELETE', `${V}/containers/${n}`), '', n);
    }
  }
  assert.equal(P.check('POST', `${V}/containers/mam-movein-u0${u.id}/attach?${CP.ATTACH.movein}`), 'attach');
  delete process.env.MAM_SANDBOX_HOMES;
  assert.equal(P.check('POST', `${V}/volumes/create`, { Name: `mam-home-u0${u.id}` }), 'volume name');
  assert.equal(P.check('POST', `${V}/volumes/create`, { Name: `mam-home-u${u.id}` }), '');
});

test('only the unpacker\'s attach may take its time over a body: an ordinary request that does not send its body is ended, the reader\'s attach takes none', async () => {
  const quick = P.createProxy({ log: (m) => refusals.push(m), bodyMs: 120 });
  await new Promise((ok) => quick.listen(0, '127.0.0.1', ok));
  const to = quick.address().port;
  try {
    const t0 = Date.now();
    const held = await raw('POST', `${V}/containers/create?name=${name('movesum')}`, { hold: '{"Image":', to }).catch((e) => ({ status: 0, text: e.code }));
    assert.ok(held.status === 403 || held.status === 0, `ended (${held.status})`);
    assert.ok(Date.now() - t0 < 3000, 'well before any server default');
    assert.match(refusals.join('\n'), /body not sent in 120 ms/);
    // a whole body in time is served as ever
    assert.equal((await raw('POST', `${V}/containers/create?name=${name('movesum')}`, { body: JSON.stringify(body('movesum')), to })).status, 400); // (the engine: no such home; the proxy let it through)
    // the reader's attach with a body announced is refused at once, never held
    const before = fdP.requests.length;
    const r = await raw('POST', `${V}/containers/${name('moveout')}/attach?${CP.ATTACH.moveout}`, { hold: 'x', to }).catch((e) => ({ status: 0, text: e.code }));
    assert.equal(r.status, 403);
    assert.match(r.text, /attach body/);
    assert.equal(fdP.requests.length, before);
  } finally { quick.closeAllConnections?.(); await new Promise((ok) => quick.close(ok)); }
});

test('a refused attach is answered 403 before a byte of its body is read, and is never forwarded', async () => {
  const before = fdP.requests.length;
  const status = await new Promise((ok, no) => {
    const req = request({ host: '127.0.0.1', port, method: 'POST', path: `${V}/containers/${D.containerName(u.id)}/attach?stream=1&stdin=1&stdout=1&stderr=1`, headers: { 'transfer-encoding': 'chunked' } }, (res) => { res.resume(); ok(res.statusCode); });
    req.on('error', no);
    req.flushHeaders(); // the body is never sent: the answer comes on the head alone
    setTimeout(() => req.end(), 2000).unref();
  });
  assert.equal(status, 403);
  assert.equal(fdP.requests.length, before);
  assert.match(refusals.at(-1), /refused POST .*attach.*: attach/);
});

test('a home travels THROUGH the proxy in both directions, and back: the reader\'s stream forwarded, the unpacker\'s stdin from the request body', async () => {
  // the member lives on the host behind the proxy
  HS.assign(u.id, hp.id);
  await R.provision(u.id);
  const data = randomBytes(700000); // several frames, more than one socket buffer
  fdP.homes.set(`u${u.id}`, data);
  await MV.moveMember(u.id, h3.id); // the READER is behind the proxy
  assert.ok(fd3.homes.get(`u${u.id}`).equals(data));
  assert.deepEqual(refusals, [], 'the proxy refused nothing the runtime sent');
  assert.equal(fdP.calls(/moveout-u\d+\/attach/).length, 1);
  await MV.dropKept(u.id);
  assert.equal(fdP.homes.has(`u${u.id}`), false);
  const changed = Buffer.concat([data, Buffer.from('more work')]);
  fd3.homes.set(`u${u.id}`, changed);
  await MV.moveMember(u.id, hp.id); // the UNPACKER is behind the proxy
  assert.ok(fdP.homes.get(`u${u.id}`).equals(changed), 'the unpacker behind the proxy got every byte, and its stdin ended');
  assert.equal(fdP.requests.filter((q) => q.upgrade && /movein-u\d+\/attach\?stream=1&stdin=1&stdout=1&stderr=1$/.test(q.path)).length, 1, 'the proxy asked the engine for a hijacked connection');
  assert.deepEqual(refusals, []);
  assert.equal(HS.of(u.id).id, hp.id);
});

test('through the proxy: a stream that breaks off does not look like a home that arrived', async () => {
  HS.assign(u.id, h3.id);
  await R.provision(u.id);
  const data = randomBytes(400000);
  fd3.homes.set(`u${u.id}`, data);
  fd3.move.outCut = 150000;
  await assert.rejects(MV.moveMember(u.id, hp.id));
  assert.equal(fdP.homes.has(`u${u.id}`), false, 'what arrived was removed');
  assert.equal(HS.of(u.id).id, h3.id);
  assert.ok(fd3.homes.get(`u${u.id}`).equals(data));
});
