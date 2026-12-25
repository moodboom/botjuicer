// engine.js roll guards: a refused connect to the docker proxy is retried; holdChanges() parks changing calls (deploy/roll.sh).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { engine, holdChanges } from '../../server/lib/runtime/engine.js';

const listen = (srv, port = 0) => new Promise((r) => srv.listen(port, '127.0.0.1', () => r(srv.address().port)));
const answer = (_req, res) => { res.setHeader('content-type', 'application/json'); res.end('{"ok":true}'); };

test('a refused connect is retried until the proxy is back', async () => {
  const probe = createServer(); const port = await listen(probe); await new Promise((r) => probe.close(r)); // a free port, nothing on it
  process.env.MAM_DOCKER_HOST = `http://127.0.0.1:${port}`;
  const srv = createServer(answer);
  setTimeout(() => listen(srv, port), 400);
  const t = Date.now();
  const r = await engine('POST', '/containers/x/start');
  assert.equal(r.status, 200);
  assert.ok(Date.now() - t >= 300, 'it waited for the proxy');
  await assert.rejects(engine('GET', '/x', undefined, { retryMs: 0 }).then(() => { throw new Error('up'); }), /up/); // sanity: reachable now
  await new Promise((r) => srv.close(r));
  await assert.rejects(engine('GET', '/x', undefined, { retryMs: 0 }), { code: 'ECONNREFUSED' }); // no retry asked: fails at once
});

test('holdChanges parks changing calls, reads go through', async () => {
  const srv = createServer(answer); const port = await listen(srv);
  process.env.MAM_DOCKER_HOST = `http://127.0.0.1:${port}`;
  holdChanges(300);
  const t = Date.now();
  assert.equal((await engine('GET', '/containers/x/json')).status, 200);
  assert.ok(Date.now() - t < 250, 'a read is not held');
  assert.equal((await engine('POST', '/containers/x/start')).status, 200);
  assert.ok(Date.now() - t >= 280, 'the change waited for the release');
  await new Promise((r) => srv.close(r));
});
