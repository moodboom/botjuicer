// docker-fake.js: a fake Docker Engine (node:http on a unix socket in a fresh temp dir) with in-memory volumes + containers,
// just the endpoints server/lib/runtime/docker.js calls. Records every request; per-test failure injection.
//   const fd = await startFakeDocker();   // sets MAM_RUNTIME=docker + MAM_DOCKER_HOST
//   fd.reset();  fd.containers / fd.volumes (Maps)  fd.requests [{method, path, body}]  fd.missingImages (Set)
//   fd.fail = (req) => status|{status,body[,delay:Promise]}|'close'|undefined   (checked before the normal handler)
//   fd.waitCode (exit code POST /containers/{n}/wait reports, default 0)  fd.logs (text GET /containers/{n}/logs returns, Tty = plain)
//   fd.seed(name, {status, labels, ip, ...})   fd.close()
// HOMES (homes mode; moving a home between hosts, server/lib/move.js): fd.homes is a Map 'u<uid>' -> Buffer, the whole content of
// that member's home on this host. The quota helper makes an empty one (its remove script deletes it); the `moveout` helper streams
// it on its attach (Docker's framed stream, after its start); the `movein` helper stores what its attach is sent (as a request body,
// the docker proxy's rendering, or over an `Upgrade: tcp` connection, the engine's own) unless the home holds something (exit 3);
// the `movesum` helper logs the digest line of the content. fd.move = {outCode, outCut (send only this many bytes, then break off),
// outGate (a promise awaited before the bytes go), inCode, inTamper(buf) -> buf, sumTamper(line) -> line} plays the failures.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const NET = () => process.env.MAM_SANDBOX_NETWORK || 'mam-sandbox';

export async function startFakeDocker() {
  const sockDir = mkdtempSync(join(tmpdir(), 'mam-docker-'));
  const sock = join(sockDir, 'docker.sock');
  const f = { sock, volumes: new Map(), containers: new Map(), requests: [], missingImages: new Set(), fail: null, nextIp: 5, onCreate: null, waitCode: 0, logs: '', homes: new Map(), move: {} };
  f.reset = () => { f.volumes.clear(); f.containers.clear(); f.requests.length = 0; f.missingImages.clear(); f.fail = null; f.nextIp = 5; f.onCreate = null; f.waitCode = 0; f.logs = ''; f.homes.clear(); f.move = {}; };
  const frame = (kind, data) => { const b = Buffer.from(data), h = Buffer.alloc(8); h[0] = kind; h.writeUInt32BE(b.length, 4); return Buffer.concat([h, b]); };
  const homeOf = (name) => (/-(u\d+)$/.exec(name) || [])[1];
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  f.sumLine = (buf) => `entries=1 files=1 bytes=${buf.length} tree=${sha(Buffer.concat([Buffer.from('t'), buf]))} data=${sha(buf)}`;
  // the unpacker got all of its input: the framed answer it ends with
  const unpack = (name, c, data) => {
    const k = homeOf(name);
    if (!f.homes.has(k)) { c.exit = 2; return frame(2, 'no such home'); }
    if (f.homes.get(k).length) { c.exit = 3; return frame(2, 'the target home is not empty'); }
    if (f.move.inCode) { c.exit = f.move.inCode; f.homes.set(k, data.subarray(0, Math.floor(data.length / 2))); return frame(2, 'tar: write error'); }
    f.homes.set(k, f.move.inTamper ? f.move.inTamper(data) : data); c.exit = 0;
    return Buffer.alloc(0);
  };
  // what a helper does when it is started
  const startHelper = async (name, c) => {
    const k = homeOf(name), cmd = String(c.body?.Cmd?.[0] || '');
    if (/-quota-u\d+$/.test(name)) { if (cmd.includes('own()')) f.homes.delete(k); else if (cmd.startsWith('rmdir ')) { if (f.homes.get(k)?.length === 0) f.homes.delete(k); } else if (cmd.includes('mam-home-exists') && f.homes.has(k)) { c.exit = 4; c.logs = 'mam-home-exists'; } else if (!f.homes.has(k)) f.homes.set(k, Buffer.alloc(0)); return; }
    if (/-movesum-u\d+$/.test(name)) { const line = f.homes.has(k) ? f.sumLine(f.homes.get(k)) : ''; c.logs = f.move.sumTamper ? f.move.sumTamper(line) : line; c.exit = f.homes.has(k) ? 0 : 2; return; }
    if (/-moveout-u\d+$/.test(name) && c.attached) {
      const res = c.attached, data = f.homes.get(k);
      if (f.move.outGate) await f.move.outGate;
      if (!data) { c.exit = 2; res.end(frame(2, 'tar: .: Cannot open')); return; }
      const upTo = f.move.outCut ?? data.length;
      for (let i = 0; i < upTo; i += 65536) res.write(frame(1, data.subarray(i, Math.min(upTo, i + 65536))));
      if (f.move.outCut !== undefined) { c.exit = 2; res.destroy(); return; }
      c.exit = f.move.outCode || 0;
      res.end(f.move.outCode ? frame(2, 'tar: ./x: Cannot open: Permission denied') : undefined);
    }
  };
  const attach = (req, res, name, query) => {
    f.requests.push({ method: req.method, path: req.url.replace(/^\/v1\.43/, '') });
    const c = f.containers.get(name);
    const inj = f.fail?.({ method: req.method, path: req.url.replace(/^\/v1\.43/, '') });
    if (typeof inj === 'number' || !c) { req.resume(); res.writeHead(inj || 404, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ message: inj ? `injected ${inj}` : `No such container: ${name}` })); }
    res.writeHead(200, { 'content-type': 'application/vnd.docker.raw-stream' }); res.flushHeaders();
    if (!/stdin=1/.test(query)) { req.resume(); c.attached = res; return; }
    const parts = [];
    req.on('data', (d) => parts.push(d));
    req.on('end', () => res.end(unpack(name, c, Buffer.concat(parts))));
    req.on('close', () => { if (!req.complete) { c.exit = 2; const k = homeOf(name); if (f.homes.has(k)) f.homes.set(k, Buffer.concat(parts)); res.end(frame(2, 'tar: Unexpected EOF in archive')); } });
  };
  f.seed = (name, o = {}) => {
    const c = { Id: 'id-' + name, Name: '/' + name, Image: 'x', Labels: o.labels || {}, Created: o.created ?? 1700000000, body: o.body || {},
      State: { Status: o.status || 'running', StartedAt: o.startedAt ?? '2026-01-01T00:00:00Z', ExitCode: o.exitCode ?? 0, Error: o.error || '', OOMKilled: !!o.oom },
      NetworkSettings: { Networks: { [o.network || NET()]: { IPAddress: o.ip ?? `172.20.0.${f.nextIp++}` } } } };
    f.containers.set(name, c); return c;
  };
  f.calls = (re) => f.requests.filter((r) => re.test(`${r.method} ${r.path}`));
  const server = createServer((req, res) => {
    const am = /^\/v1\.43\/containers\/([^/]+)\/attach\?(.*)$/.exec(req.url);
    if (am && req.method === 'POST') return attach(req, res, am[1], am[2]);
    const parts = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', async () => {
      const text = Buffer.concat(parts).toString();
      let body; try { body = text ? JSON.parse(text) : undefined; } catch { body = text; }
      const path = req.url.replace(/^\/v1\.43/, '');
      const r = { method: req.method, path, body };
      Object.defineProperty(r, 'raw', { value: text, enumerable: false }); // the bytes as they came (a duplicate key is lost in `body`)
      Object.defineProperty(r, 'headers', { value: req.headers, enumerable: false });
      f.requests.push(r);
      const send = (status, obj) => {
        if (obj === undefined) { res.writeHead(status); return res.end(); }
        res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj));
      };
      const inj = f.fail?.(r);
      if (inj === 'close') return req.socket.destroy();
      if (inj?.delay) await inj.delay;
      if (inj) return typeof inj === 'number' ? send(inj, { message: `injected ${inj}` }) : send(inj.status, inj.body);
      const u = new URL(path, 'http://x');
      let m;
      if (req.method === 'GET' && (m = /^\/containers\/([^/]+)\/json$/.exec(u.pathname))) {
        const c = f.containers.get(m[1]);
        return c ? send(200, c) : send(404, { message: `No such container: ${m[1]}` });
      }
      if (req.method === 'GET' && (m = /^\/images\/([^/]+)\/json$/.exec(u.pathname))) {
        const img = decodeURIComponent(m[1]);
        return f.missingImages.has(img) ? send(404, { message: `No such image: ${img}` }) : send(200, { Id: 'sha256:' + img, RepoTags: [img] });
      }
      if (req.method === 'POST' && u.pathname === '/volumes/create') { f.volumes.set(body.Name, body); return send(201, { Name: body.Name }); }
      if (req.method === 'POST' && u.pathname === '/containers/create') {
        const name = u.searchParams.get('name');
        if (f.missingImages.has(body.Image)) return send(404, { message: `No such image: ${body.Image}` });
        f.onCreate?.(name, body); // lets a test play "someone else created it first"
        // a move helper binds the member's home directory: the engine refuses a bind whose source is not there
        if (/-move(out|in|sum)-u\d+$/.test(name) && !f.homes.has(homeOf(name))) return send(400, { message: `invalid mount config for type "bind": bind source path does not exist: ${body.HostConfig?.Mounts?.[0]?.Source}` });
        if (f.containers.has(name)) return send(409, { message: `Conflict. The container name "/${name}" is already in use` });
        const c = f.seed(name, { status: 'created', labels: body.Labels, body, network: body.HostConfig?.NetworkMode, startedAt: '0001-01-01T00:00:00Z' });
        return send(201, { Id: c.Id });
      }
      if (req.method === 'POST' && (m = /^\/containers\/([^/]+)\/start$/.exec(u.pathname))) {
        const c = f.containers.get(m[1]);
        if (!c) return send(404, { message: `No such container: ${m[1]}` });
        if (c.State.Status === 'running') return send(304);
        c.State.Status = 'running'; c.State.StartedAt = new Date().toISOString();
        send(204);
        return startHelper(m[1], c);
      }
      if (req.method === 'POST' && (m = /^\/containers\/([^/]+)\/stop$/.exec(u.pathname))) {
        const c = f.containers.get(m[1]);
        if (!c) return send(404, { message: `No such container: ${m[1]}` });
        c.State.Status = 'exited'; c.attached?.end();
        return send(204);
      }
      if (req.method === 'POST' && (m = /^\/containers\/([^/]+)\/wait$/.exec(u.pathname))) {
        return f.containers.has(m[1]) ? send(200, { StatusCode: f.containers.get(m[1]).exit ?? f.waitCode }) : send(404, { message: `No such container: ${m[1]}` });
      }
      if (req.method === 'GET' && (m = /^\/containers\/([^/]+)\/logs$/.exec(u.pathname))) {
        if (!f.containers.has(m[1])) return send(404, { message: `No such container: ${m[1]}` });
        res.writeHead(200, { 'content-type': 'text/plain' }); return res.end(f.containers.get(m[1]).logs ?? f.logs);
      }
      if (req.method === 'DELETE' && (m = /^\/containers\/([^/]+)$/.exec(u.pathname))) {
        return f.containers.delete(m[1]) ? send(204) : send(404, { message: `No such container: ${m[1]}` });
      }
      if (req.method === 'GET' && u.pathname === '/containers/json') {
        const flt = JSON.parse(u.searchParams.get('filters') || '{}');
        const out = [...f.containers.values()].filter((c) => (flt.label || []).every((l) => { const [k, v] = l.split('='); return c.Labels[k] === v; })
          && (!flt.status || flt.status.includes(c.State.Status)))
          .map((c) => ({ Names: [c.Name], Labels: c.Labels, Created: c.Created }));
        return send(200, out);
      }
      if (u.pathname.startsWith('/mam/')) return send(404, { message: 'page not found' }); // the real engine's answer to a route it does not have
      send(400, { message: `fake docker: unhandled ${req.method} ${path}` });
    });
  });
  // the engine's own way to a container's stdin: a hijacked connection (what the docker proxy asks for upstream)
  server.on('upgrade', (req, socket, head) => {
    const am = /^\/v1\.43\/containers\/([^/]+)\/attach\?(.*stdin=1.*)$/.exec(req.url);
    f.requests.push({ method: req.method, path: req.url.replace(/^\/v1\.43/, ''), upgrade: true });
    const c = am && f.containers.get(am[1]);
    if (!c) { socket.end('HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{"message":"No such container"}'); return; }
    socket.write('HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
    const parts = head?.length ? [head] : [];
    let ended = false;
    socket.on('data', (d) => parts.push(d));
    socket.on('end', () => { ended = true; socket.end(unpack(am[1], c, Buffer.concat(parts))); });
    socket.on('error', () => {});
    socket.on('close', () => { if (!ended) { c.exit = 2; const k = homeOf(am[1]); if (f.homes.has(k)) f.homes.set(k, Buffer.concat(parts)); } });
  });
  await new Promise((ok) => server.listen(sock, ok));
  server.unref(); // never keep a test file alive: when a before() hook fails, after() throws before it reaches close() and the file hung forever
  Object.assign(process.env, { MAM_RUNTIME: 'docker', MAM_DOCKER_HOST: `unix://${sock}` });
  f.close = async () => { server.closeAllConnections?.(); await new Promise((ok) => server.close(ok)); rmSync(sockDir, { recursive: true, force: true }); };
  return f;
}
