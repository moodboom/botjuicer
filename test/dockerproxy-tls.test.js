// The docker proxy over mutual TLS (docs/design/sandbox-host.md step 2): certificates from dev/sandbox-host-certs.sh, the proxy in
// front of the fake engine, the client options engine.js builds for an https:// MAM_DOCKER_HOST.
import './helpers.js';
import { startFakeDocker } from './docker-fake.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProxy, tlsOptions } from '../server/dockerproxy.js';
import { endpoint, requester } from '../server/lib/runtime/engine.js';

const haveOpenssl = spawnSync('openssl', ['version']).status === 0;
const script = fileURLToPath(new URL('../dev/sandbox-host-certs.sh', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'mam-tls-'));
const certs = (name, ...names) => { execFileSync('bash', [script, join(dir, name), ...names], { stdio: 'ignore' }); return join(dir, name); };
const serverEnv = (d) => ({ MAM_DOCKERPROXY_TLS_CA: `${d}/ca.crt`, MAM_DOCKERPROXY_TLS_CERT: `${d}/server.crt`, MAM_DOCKERPROXY_TLS_KEY: `${d}/server.key` });
const clientEnv = (d, cert = 'client') => ({ MAM_DOCKER_TLS_CA: `${d}/ca.crt`, MAM_DOCKER_TLS_CERT: `${d}/${cert}.crt`, MAM_DOCKER_TLS_KEY: `${d}/${cert}.key` });

const OK_PATH = '/v1.43/containers/mam-sandbox-u1/json'; // an allowed call the fake engine answers
let fd, proxy, port;
const up = async () => {
  if (proxy) return;
  fd = await startFakeDocker(); // the proxy's upstream (MAM_DOCKER_HOST)
  fd.seed('mam-sandbox-u1');
  const ours = certs('ours', '127.0.0.1'); // NOT localhost: the wrong-name case below
  proxy = createProxy({ log: () => {}, tls: tlsOptions(serverEnv(ours)) });
  port = await new Promise((ok) => proxy.listen(0, '127.0.0.1', () => ok(proxy.address().port)));
};
after(async () => { proxy?.close(); proxy?.closeAllConnections?.(); await fd?.close(); rmSync(dir, { recursive: true, force: true }); });

// One GET through the client options of an https endpoint; env = the MAM_DOCKER_TLS_* to use. -> status, or rejects.
function call(path, env, host = '127.0.0.1') {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  let r;
  try { r = requester(endpoint(`https://${host}:${port}`)); } finally { for (const k of Object.keys(env)) { if (k in saved) process.env[k] = saved[k]; else delete process.env[k]; } }
  return new Promise((resolve, reject) => {
    r.send({ ...r.options, method: 'GET', path, agent: false, family: 4 }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject).end();
  });
}

test('mutual TLS: our client certificate reaches the policy (allowed call 200, refused call 403)', { skip: !haveOpenssl }, async () => {
  await up();
  const ours = join(dir, 'ours');
  assert.equal(await call(OK_PATH, clientEnv(ours)), 200);
  assert.equal(await call('/v1.43/images/json', clientEnv(ours)), 403);
});

test('mutual TLS: no certificate, another CA\'s certificate, or the server certificate as a client never get an answer', { skip: !haveOpenssl }, async () => {
  await up();
  const ours = join(dir, 'ours');
  const other = certs('other', '127.0.0.1');
  // a client of another CA that trusts OUR server: the server must refuse it
  await assert.rejects(call(OK_PATH, { ...clientEnv(other), MAM_DOCKER_TLS_CA: `${ours}/ca.crt` }));
  // the server's own certificate (serverAuth only) offered as a client certificate
  await assert.rejects(call(OK_PATH, clientEnv(ours, 'server')));
  // no client certificate at all
  await assert.rejects(new Promise((resolve, reject) => {
    const r = requester({ host: '127.0.0.1', port, tls: { ca: tlsOptions(serverEnv(ours)).ca, rejectUnauthorized: true } });
    r.send({ ...r.options, path: OK_PATH, agent: false }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject).end();
  }));
});

test('mutual TLS: the client refuses a server our CA did not sign, and one whose certificate does not name the host we dialed', { skip: !haveOpenssl }, async () => {
  await up();
  const ours = join(dir, 'ours');
  const other = join(dir, 'other');
  await assert.rejects(call(OK_PATH, { ...clientEnv(ours), MAM_DOCKER_TLS_CA: `${other}/ca.crt` }));
  await assert.rejects(call(OK_PATH, clientEnv(ours), 'localhost'), /altnames/i);
});

test('TLS settings are all or nothing on both sides', () => {
  assert.equal(tlsOptions({}), null);
  assert.throws(() => tlsOptions({ MAM_DOCKERPROXY_TLS_CERT: '/x' }), /needs MAM_DOCKERPROXY_TLS_CA/);
  const saved = process.env.MAM_DOCKER_TLS_KEY;
  delete process.env.MAM_DOCKER_TLS_KEY;
  try { assert.throws(() => endpoint('https://10.0.0.1:2376'), /needs MAM_DOCKER_TLS_CA/); } finally { if (saved !== undefined) process.env.MAM_DOCKER_TLS_KEY = saved; }
  assert.throws(() => endpoint('ftp://x'), /only unix:\/\/, http:\/\/ and https:\/\//);
});
