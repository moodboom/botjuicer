// fake-sandbox.js: a docker-less member sandbox for the curl suites (dev/node-projects.sh, dev/node-claw.sh). Serves the fake Docker
// Engine of the node tests (test/docker-fake.js) with RUNNING sandboxes pre-seeded for user ids 1..20, plus a fake mam-chatd that answers
// POST /exec {ok, code 0, no output} and a fake /ops (the realistic per-op replies mam-ops would print). Prints shell `export` lines (docker socket, chatd URL + secret) on stdout, then runs until killed.
import { createServer } from 'node:http';
import { startFakeDocker } from '../../test/docker-fake.js';
import { opsReply } from './fake-ops.js';
const fd = await startFakeDocker();
for (let uid = 1; uid <= 20; uid++) fd.seed(`mam-sandbox-u${uid}`, { labels: { 'mam.stack': 'mam', 'mam.uid': String(uid) }, ip: '127.0.0.1' });
const SECRET = 'fake-sandbox-secret';
const agent = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    const json = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url !== '/exec' && req.url !== '/ops') return json(404, { error: 'not found' });
    if (req.headers.authorization !== 'Bearer ' + SECRET) return json(401, { error: 'unauthorized' });
    if (req.url === '/exec') return json(200, { ok: true, code: 0, out: [], timed_out: false });
    let j = {}; try { j = JSON.parse(body); } catch { /* empty */ }
    json(200, { ok: true, code: 0, stdout: JSON.stringify(opsReply(j.op, j.args || {})) + '\n', timed_out: false });
  });
});
await new Promise((r) => agent.listen(0, '127.0.0.1', r));
console.log(`export MAM_DOCKER_HOST=unix://${fd.sock} MAM_CHATD_URL=http://127.0.0.1:${agent.address().port} MAM_CHATD_SECRET=${SECRET}`);
// Exit on the suite's trap kill no matter what: a hung/failed fd.close() leaked one stub per gate run (16 found in one day).
process.on('SIGTERM', () => { setTimeout(() => process.exit(0), 500).unref(); Promise.resolve().then(() => fd.close()).catch(() => {}).finally(() => process.exit(0)); });
