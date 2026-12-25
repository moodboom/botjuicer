// The `node server/dockerproxy.js` entry block: argv[1] is set to the module BEFORE its first import so it self-starts in-process
// (a spawned child's coverage is not collected). Own file: the module cache must be fresh.
import './helpers.js';
import { startFakeDocker } from './docker-fake.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { fileURLToPath } from 'node:url';
const fd = await startFakeDocker();
const probe = createServer();
const port = await new Promise((ok) => probe.listen(0, '127.0.0.1', () => ok(probe.address().port)));
await new Promise((ok) => probe.close(ok));
Object.assign(process.env, { MAM_DOCKERPROXY_PORT: String(port), MAM_DOCKERPROXY_HOST: '127.0.0.1' });
const file = fileURLToPath(new URL('../server/dockerproxy.js', import.meta.url));
const argv1 = process.argv[1];
process.argv[1] = file;
const log = console.log; let said = '';
console.log = (m) => { said += m; };
await import('../server/dockerproxy.js');
await new Promise((ok) => setTimeout(ok, 100));
console.log = log; process.argv[1] = argv1;
after(() => fd.close().then(() => process.exit(0))); // the self-started listener has no handle to close

const get = (path) => new Promise((resolve, reject) => {
  request({ host: '127.0.0.1', port, path }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject).end();
});

test('main block: listens on MAM_DOCKERPROXY_PORT/HOST, proxies allowed calls, refuses the rest', async () => {
  assert.equal(said, `dockerproxy listening on ${port}`);
  fd.seed('mam-sandbox-u1');
  assert.equal(await get('/v1.43/containers/mam-sandbox-u1/json'), 200);
  assert.equal(await get('/v1.43/images/json'), 403);
});
