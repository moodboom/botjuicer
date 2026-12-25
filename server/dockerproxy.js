// dockerproxy.js: the restricted Docker API proxy (docs/design/portable-runtime.md P4). The Docker socket is root on the host, so the
// app never holds it: this small service does, and forwards ONLY the calls lib/runtime/docker.js makes, on this stack's own names,
// with every container-create body checked against the hardened shapes (member sandbox / quota helper / store helper / the three helpers that
// move a home to another host, lib/runtime/copy.js). Attach is admitted to two of those helpers only, streamed. Everything else is a 403.
//
//   node server/dockerproxy.js        # MAM_DOCKERPROXY_PORT (2375) on MAM_DOCKERPROXY_HOST (0.0.0.0); upstream MAM_DOCKER_HOST
//
// On a sandbox host apart from the app (docs/design/sandbox-host.md step 2) the port is reachable over the network, so it speaks
// mutual TLS: MAM_DOCKERPROXY_TLS_CERT / _KEY (this host's own certificate) + MAM_DOCKERPROXY_TLS_CA (our CA). A client without
// a certificate from that CA never reaches the policy: the handshake fails. Setting some of the three but not all is an error.
//
// The app then uses MAM_DOCKER_HOST=http://dockerproxy:2375 (compose: an internal network only the app shares). Policy env is the
// app's own: MAM_SANDBOX_PREFIX, _IMAGE, _NETWORK, _HOMES, _HOMES_DEVICE, _RUNTIME, _ID_SHIFT.
// MAM_SANDBOX_ID_SHIFT > 0 = the daemon remaps user namespaces: only the quota helper may (and must) ask for UsernsMode host; sandboxes and the store helper never may.
import { readFileSync, readlinkSync } from 'node:fs';
import { basename } from 'node:path';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { pathToFileURL } from 'node:url';
import { requester } from './lib/runtime/engine.js';
import { shareMount, shareNames } from './lib/runtime/shares.js';
import { ATTACH, KINDS as MOVE_KINDS, helperBody } from './lib/runtime/copy.js';
import { PACKS_ENV, packNames, registryEnv, variantImage, variants } from './lib/toolsRegistry.js';

const env = () => process.env;
const MAX_BODY = 1024 * 1024;
const API = /^\/v1\.\d+(\/.*)$/;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// MAM_SANDBOX_HOMES_DEVICE: a device path, or `LABEL=<label>` = whatever /dev/disk/by-label/<label> points at right now (the
// name of an attached disk can change at a reboot; MAM_DEV_LABEL_DIR overrides the directory, the compose file mounts the host's).
export function homesDevice(e = env()) {
  const d = e.MAM_SANDBOX_HOMES_DEVICE || '';
  if (!d.startsWith('LABEL=')) return d;
  try { return '/dev/' + basename(readlinkSync(`${e.MAM_DEV_LABEL_DIR || '/dev/disk/by-label'}/${basename(d.slice(6))}`)); } catch { return ''; }
}

const policy = () => {
  const prefix = env().MAM_SANDBOX_PREFIX || 'mam';
  const image = env().MAM_SANDBOX_IMAGE || 'mam-sandbox:latest';
  return {
    prefix, image, images: [image, ...variants().map((v) => variantImage(image, v))], envAllowed: registryEnv(), network: env().MAM_SANDBOX_NETWORK || 'mam-sandbox', lanNetwork: `${env().MAM_SANDBOX_NETWORK || 'mam-sandbox'}-lan`,
    homes: (env().MAM_SANDBOX_HOMES || '').replace(/\/+$/, ''), device: homesDevice(),
    runtime: env().MAM_SANDBOX_RUNTIME || '',
    idShift: Number(env().MAM_SANDBOX_ID_SHIFT) > 0 ? Math.floor(Number(env().MAM_SANDBOX_ID_SHIFT)) : 0, // user-namespace remapping on the host (0 = none)
    resolv: env().MAM_SANDBOX_RESOLV || '',
    shares: shareNames(env()).map((n) => shareMount(prefix, n)), // the site's network shares (runtime/shares.js): all of them or none
    // the member id in its ONE decimal form (no leading zero): u5, u05 and u005 would be three containers over one member's home
    name: new RegExp(`^${esc(prefix)}-(sandbox|quota|${MOVE_KINDS.join('|')})-u([1-9]\\d*)$`), store: `${prefix}-store`, volume: new RegExp(`^${esc(prefix)}-home-u([1-9]\\d*)$`),
  };
};

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const SANDBOX_HC = new Set(['Mounts', 'NetworkMode', 'CapDrop', 'SecurityOpt', 'Init', 'Memory', 'MemorySwap', 'NanoCpus', 'PidsLimit',
  'RestartPolicy', 'LogConfig', 'Runtime']);
const QUOTA_HC = new Set(['Binds', 'Devices', 'CapDrop', 'CapAdd', 'SecurityOpt', 'NetworkMode', 'UsernsMode']);
const STORE_HC = new Set(['Mounts', 'CapDrop', 'SecurityOpt', 'NetworkMode']);
// the sandbox create Env (runtime/docker.js). MAM_MAIL_CREDENTIAL (T3) is allowed by KEY with any value, like the chatd secret and the ttyd
// credential: they are per member (the HMAC credential and the member id the CLI puts in the URL), so it cannot be a registry KEY=VALUE pair; it only authenticates mailgw requests for that uid.
// MAM_MEDIA_URL / MAM_MEDIA_CREDENTIAL / MAM_MEDIA_UID (media transcription) follow the same rule: the app's base URL and the member's own HMAC credential + id; so do MAM_SCHEDULE_URL / _CREDENTIAL / _UID (scheduled jobs); MAM_AMAZON_* likewise (amazon cart links).
const ENV_FIXED = new Set(['MAM_GIT_NAME', 'MAM_GIT_EMAIL', 'MAM_CHATD_SECRET', 'MAM_TTYD_CREDENTIAL', 'MAM_MAIL_CREDENTIAL', 'MAM_MAIL_UID', 'MAM_MEDIA_URL', 'MAM_MEDIA_CREDENTIAL', 'MAM_MEDIA_UID', 'MAM_CONNECT_URL', 'MAM_CONNECT_CREDENTIAL', 'MAM_CONNECT_UID', 'MAM_SCHEDULE_URL', 'MAM_SCHEDULE_CREDENTIAL', 'MAM_SCHEDULE_UID', 'MAM_AMAZON_URL', 'MAM_AMAZON_CREDENTIAL', 'MAM_AMAZON_UID', 'MAM_CALENDAR_URL', 'MAM_CALENDAR_CREDENTIAL', 'MAM_CALENDAR_UID', 'MAM_OPENCODE_VERSION']);
const TOP = new Set(['Image', 'Hostname', 'Env', 'Labels', 'HostConfig', 'User', 'Entrypoint', 'Cmd', 'Tty']);

// Why a container-create body is refused, or '' when it is one of the two shapes the runtime makes. kind/uid come from the name.
export function checkCreate(body, kind, uid, p = policy()) {
  if (!body || typeof body !== 'object') return 'no body';
  // The three helpers that move a home to another host (lib/runtime/copy.js): the proxy builds the body ITSELF from its own settings
  // (image, homes directory) and the member id of the container's name, and admits that body and no other. So nothing of it is the
  // caller's to choose: not the command, not the mount (the member's own home; read-only for the two readers), not a capability.
  if (MOVE_KINDS.includes(kind)) {
    if (!p.homes) return 'move helper without MAM_SANDBOX_HOMES';
    if (!(Number.isInteger(uid) && uid > 0)) return 'move helper member';
    return same(body, helperBody(kind, { prefix: p.prefix, image: p.image, homes: p.homes, uid })) ? '' : `not the ${kind} helper`;
  }
  for (const k of Object.keys(body)) if (!TOP.has(k)) return `field ${k}`;
  // sandbox: the base image or one registry variant (docs/design/tooling.md); the quota helper: the base image only
  if (!(kind === 'sandbox' ? (p.images || [p.image]).includes(body.Image) : body.Image === p.image)) return `image ${body.Image}`;
  if (body.Labels?.['mam.stack'] !== p.prefix) return 'label mam.stack';
  const hc = body.HostConfig || {};
  if (!same(hc.CapDrop, ['ALL'])) return 'CapDrop must be [ALL]';
  if (!(hc.SecurityOpt || []).includes('no-new-privileges:true') || hc.SecurityOpt.length !== 1) return 'SecurityOpt';
  if (kind === 'sandbox') {
    for (const k of Object.keys(hc)) if (!SANDBOX_HC.has(k)) return `HostConfig.${k}`;
    if (body.User !== undefined || body.Entrypoint !== undefined || body.Cmd !== undefined) return 'User/Entrypoint/Cmd';
    if (body.Labels?.['mam.uid'] !== String(uid)) return 'label mam.uid';
    // Env: the four fixed keys plus exactly the registry tools' KEY=VALUE pairs - never free-form
    if (body.Env !== undefined) {
      if (!Array.isArray(body.Env)) return 'Env';
      for (const e of body.Env) {
        const k = typeof e === 'string' ? e.slice(0, Math.max(0, e.indexOf('='))) : '';
        // MAM_TOOL_PACKS is a comma list of registry pack names (several packs merge into one entry, tools.js envOf)
        const packsOk = k === PACKS_ENV && e.slice(k.length + 1).split(',').every((x) => (p.packs || packNames()).includes(x));
        if (!k || !(ENV_FIXED.has(k) || packsOk || (p.envAllowed || []).includes(e))) return `Env ${k || 'entry'}`;
      }
    }
    if (hc.NetworkMode !== p.network && hc.NetworkMode !== p.lanNetwork) return `network ${hc.NetworkMode}`;
    if ((hc.Runtime || '') !== p.runtime) return `runtime ${hc.Runtime}`;
    const m = hc.Mounts || [];
    const home = p.homes ? { Type: 'bind', Source: `${p.homes}/${p.prefix}-u${uid}`, Target: '/home/mam' }
      : { Type: 'volume', Source: `${p.prefix}-home-u${uid}`, Target: '/home/mam' };
    // the home, plus optionally the shared Claude Code store (read-only; node-app skill "Claude Code store")
    const store = { Type: 'volume', Source: `${p.prefix}-claude`, Target: '/opt/mam/claude', ReadOnly: true };
    // ... and optionally, last, this host's resolver file read-only over /etc/resolv.conf (MAM_SANDBOX_RESOLV; needed under gVisor)
    const resolv = { Type: 'bind', Source: p.resolv, Target: '/etc/resolv.conf', ReadOnly: true };
    const noResolv = p.resolv && m.length > 1 && same(m[m.length - 1], resolv) ? m.slice(0, -1) : m;
    // ... and before it, the site's network shares, all of them in order (a member with the `shares` permission) or none
    const ns = (p.shares || []).length;
    const rest = ns && noResolv.length > ns && same(noResolv.slice(-ns), p.shares) ? noResolv.slice(0, -ns) : noResolv;
    if (!(rest.length === 1 && same(rest[0], home)) && !(rest.length === 2 && same(rest[0], home) && same(rest[1], store))) return 'Mounts';
    if (hc.LogConfig !== undefined && hc.LogConfig?.Type !== 'json-file') return 'LogConfig';
    // PidsLimit is always set; Memory(+Swap) and NanoCpus are OMITTED for the unlimited_memory / unlimited_cpu permissions
    // (present = positive; the swap cap only with, and equal to, a memory cap)
    if (!(Number(hc.PidsLimit) > 0)) return 'limits';
    if (hc.Memory !== undefined && !(Number(hc.Memory) > 0)) return 'limits';
    if (hc.NanoCpus !== undefined && !(Number(hc.NanoCpus) > 0)) return 'limits';
    if ((hc.MemorySwap ?? 0) !== (hc.Memory ?? 0)) return 'limits';
    return '';
  }
  // store helper (lib/storeMirror.js): root with NO capability, the restricted sandbox network, only the shared store volume
  if (kind === 'store') {
    for (const k of Object.keys(hc)) if (!STORE_HC.has(k)) return `HostConfig.${k}`;
    if (body.Env !== undefined) return 'Env';
    if (body.User !== '0' || !same(body.Entrypoint, ['sh', '-c']) || !Array.isArray(body.Cmd) || body.Cmd.length < 2 || body.Cmd[1] !== 'store'
      || !body.Cmd.every((x) => typeof x === 'string')) return 'User/Entrypoint/Cmd';
    if (body.Labels?.['mam.role'] !== 'store' || body.Labels['mam.uid'] !== undefined) return 'label mam.role';
    if (hc.NetworkMode !== p.network) return 'network';
    if (!same(hc.Mounts, [{ Type: 'volume', Source: `${p.prefix}-claude`, Target: '/opt/mam/claude' }])) return 'Mounts';
    return '';
  }
  // quota helper
  for (const k of Object.keys(hc)) if (!QUOTA_HC.has(k)) return `HostConfig.${k}`;
  if (!p.homes || !p.device) return 'quota helper without MAM_SANDBOX_HOMES(_DEVICE)';
  if (body.Env !== undefined) return 'Env';
  if (body.User !== '0' || !same(body.Entrypoint, ['sh', '-c']) || !Array.isArray(body.Cmd) || body.Cmd.length !== 1) return 'User/Entrypoint/Cmd';
  if (body.Labels?.['mam.role'] !== 'quota') return 'label mam.role';
  if (hc.NetworkMode !== 'none') return 'network';
  if (!same(hc.CapAdd, ['SYS_ADMIN', 'CHOWN'])) return 'CapAdd';
  // with remapping the helper must run in the HOST namespace (quotactl and a real chown need real root); without it, never
  if (p.idShift > 0 ? hc.UsernsMode !== 'host' : hc.UsernsMode !== undefined) return 'UsernsMode';
  if (!same(hc.Binds, [`${p.homes}:/homes`])) return 'Binds';
  if (!same(hc.Devices, [{ PathOnHost: p.device, PathInContainer: p.device, CgroupPermissions: 'rw' }])) return 'Devices';
  return '';
}

// Is this call allowed? -> '' or the reason. path is the full request path (with /v1.NN and query); body only for create.
// Whatever the caller sent, this never throws: a request that cannot be judged is refused ("bad request"), the process lives.
export function check(method, fullPath, body, p = policy()) {
  try { return judge(method, fullPath, body, p); } catch { return 'bad request'; }
}
function judge(method, fullPath, body, p) {
  if (typeof fullPath !== 'string' || !fullPath.startsWith('/') || fullPath.startsWith('//')) return 'path not canonical'; // `//x/...` would be read as a host
  let u;
  try { u = new URL(fullPath, 'http://x'); } catch { return 'path not canonical'; }
  if (u.pathname !== String(fullPath).split('?')[0]) return 'path not canonical'; // check exactly what is forwarded
  const m = API.exec(u.pathname);
  if (!m) return 'unversioned path';
  const path = m[1];
  if (method === 'GET' && (path === '/_ping' || path === '/mam/info')) return '';
  if (method === 'GET' && path === '/containers/json') {
    let f = {};
    try { f = JSON.parse(u.searchParams.get('filters') || '{}'); } catch { return 'filters'; }
    return (f.label || []).includes(`mam.stack=${p.prefix}`) ? '' : 'list without this stack label';
  }
  if (method === 'POST' && path === '/volumes/create') return p.volume.test(String(body?.Name || '')) && !p.homes ? '' : 'volume name';
  if (method === 'POST' && path === '/containers/create') {
    if (p.store && u.searchParams.get('name') === p.store) return checkCreate(body, 'store', 0, p);
    const n = p.name.exec(u.searchParams.get('name') || '');
    if (!n) return 'container name';
    if (n[1] === 'quota' && !p.homes) return 'quota helper without MAM_SANDBOX_HOMES';
    return checkCreate(body, n[1], Number(n[2]), p);
  }
  // image inspect, only this stack's sandbox images (the base + the registry variants): the image audit (runtime images(),
  // admin.js + sweep.js) asks the host whether each is still present. Nothing else under /images.
  const im = /^\/images\/([^/]+)\/json$/.exec(path);
  if (im) {
    let img = '';
    try { img = decodeURIComponent(im[1]); } catch { return 'bad escape'; }
    return method === 'GET' && (p.images || [p.image]).includes(img) ? '' : 'not this stack\'s image';
  }
  // attach: ONLY to the two streaming move helpers, each with its one exact query (the reader's output; the unpacker's input). A
  // member's workspace, the quota helper and the store helper can never be attached to.
  const at = /^\/containers\/([^/]+)\/attach$/.exec(path);
  if (at) {
    const n = p.name.exec(at[1]);
    if (method !== 'POST' || !n || !ATTACH[n[1]] || !p.homes) return 'attach';
    // the WHOLE string that is forwarded equals the one admitted for that helper: no fragment, no second query, nothing before it
    return fullPath === `${u.pathname}?${ATTACH[n[1]]}` && body === undefined ? '' : 'attach query';
  }
  const c = /^\/containers\/([^/]+)(\/(json|start|stop|wait|logs))?$/.exec(path);
  let name = '';
  try { name = c ? decodeURIComponent(c[1]) : ''; } catch { return 'bad escape'; }
  if (!c || !(p.name.test(name) || (p.store && name === p.store))) return 'not this stack\'s container';
  const op = c[3] || '';
  const ok = (method === 'GET' && (op === 'json' || op === 'logs')) || (method === 'POST' && ['start', 'stop', 'wait'].includes(op))
    || (method === 'DELETE' && op === '');
  return ok ? '' : `${method} ${op || 'container'}`;
}

const INFO = /^\/v[0-9.]+\/mam\/info$/;
const DRY = /^\/v[0-9.]+\/mam\/check\/containers\/create\?/; // POST only reaches check() as a create, any other method is refused there

function deny(res, why) {
  res.writeHead(403, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ message: `mam dockerproxy: refused (${why})` }));
}

// Forward one request upstream (body already buffered), streaming the answer back.
// THE BODY THAT GOES UPSTREAM IS THE ONE THAT WAS JUDGED: `sent` is JSON.stringify of the parsed object check() saw, never the
// caller's bytes (a key written twice is one value to this process and a MERGE of both to the engine's parser: the bytes would carry
// fields the check never saw). Its length and type are written here; the caller's length and transfer encoding never go up.
function forward(req, res, sent, live = false) {
  const { send, options } = requester();
  const headers = { ...req.headers, host: 'docker' };
  delete headers['content-length']; delete headers['transfer-encoding']; delete headers['content-type'];
  if (sent.length) { headers['content-type'] = 'application/json'; headers['content-length'] = sent.length; }
  // a stream call carries no body: none of the caller's headers goes upstream (a length without a body would leave the engine waiting)
  const up = send({ ...options, method: req.method, path: req.url, ...(live ? { agent: false, headers: { host: 'docker' } } : { headers }) }, (r) => {
    res.writeHead(r.statusCode, r.headers);
    if (live) res.flushHeaders(); // a stream: the caller acts on the head (it starts the container) before the first byte comes
    const cut = () => res.destroy(); // the engine broke off mid-answer: end the client's request too, never leave it hanging
    r.on('error', cut);
    r.on('aborted', cut);
    r.pipe(res);
  });
  up.on('error', (e) => { if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ message: `upstream: ${e.code || e.message}` })); });
  res.on('close', () => { if (!res.writableFinished) up.destroy(); }); // the client went away (req 'close' fires once its body is read)
  up.end(sent);
}

// ATTACH (the copy of a home from host to host; lib/runtime/docker.js copyHome). The one call whose body is not JSON and not small:
// it is judged by its path and query alone, BEFORE a byte of the body is read, and then streamed, never buffered.
//   the reader (no stdin):   forwarded as it is; the engine answers 200 and then the container's framed output until it exits.
//   the unpacker (stdin=1):  the engine wants a HIJACKED connection for stdin. The proxy asks for one upstream (Upgrade: tcp) and
//                            feeds it the request's body: the end of the body is the end of stdin (a half-close on the engine's own
//                            socket; a body that breaks off closes the connection, and the unpacker fails on the cut archive). The
//                            caller speaks plain HTTP: a streamed body up, the container's framed output down.
const ATTACH_URL = /^\/v[0-9.]+\/containers\/[^/?]+\/attach(\?|$)/;
function attach(req, res, log) {
  const why = check(req.method, req.url, undefined);
  if (why) { log(`dockerproxy refused ${req.method} ${req.url}: ${why}`); req.resume(); deny(res, why); return; }
  if (!/[?&]stdin=1(&|$)/.test(req.url)) {
    // the reader's attach has no body: one that announces a body is refused, so no request is held open waiting for it
    if (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding']) { log(`dockerproxy refused ${req.method} ${req.url}: attach body`); req.resume(); deny(res, 'attach body'); return; }
    req.resume(); forward(req, res, Buffer.alloc(0), true); return;
  }
  const { send, options } = requester();
  const up = send({ ...options, method: 'POST', path: req.url, agent: false, headers: { host: 'docker', connection: 'Upgrade', upgrade: 'tcp' } });
  let sock = null;
  const drop = () => { sock?.destroy(); up.destroy(); };
  up.on('upgrade', (r, s, head) => {
    sock = s;
    res.writeHead(200, { 'content-type': 'application/vnd.docker.raw-stream' });
    res.flushHeaders();
    if (head?.length) res.write(head);
    s.on('error', () => res.destroy());
    s.pipe(res);
    req.pipe(s);
  });
  up.on('response', (r) => { req.resume(); res.writeHead(r.statusCode, { ...r.headers, connection: 'close' }); r.pipe(res); res.on('finish', () => req.destroy()); }); // answered: a body still coming is not waited for // the engine refused (no such container, not created with stdin)
  up.on('error', (e) => { if (res.headersSent) { res.destroy(); return; } res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ message: `upstream: ${e.code || e.message}` })); });
  req.on('close', () => { if (!req.complete) drop(); }); // the body broke off: stdin must not look as if it had ended well
  res.on('close', () => { if (!res.writableFinished) drop(); });
  up.end();
}

// The server side of the mutual TLS, from MAM_DOCKERPROXY_TLS_*: null when none is set (plain http on an internal network).
export function tlsOptions(e = env()) {
  const paths = [e.MAM_DOCKERPROXY_TLS_CA, e.MAM_DOCKERPROXY_TLS_CERT, e.MAM_DOCKERPROXY_TLS_KEY];
  if (paths.every((x) => !x)) return null;
  if (paths.some((x) => !x)) throw new Error('dockerproxy TLS needs MAM_DOCKERPROXY_TLS_CA, MAM_DOCKERPROXY_TLS_CERT and MAM_DOCKERPROXY_TLS_KEY');
  const [ca, cert, key] = paths.map((f) => readFileSync(f));
  return { ca, cert, key, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3' };
}

// bodyMs = how long an ordinary request may take to send its body (at most MAX_BODY of JSON): the server's own limit on a whole
// request is lifted below for the one call that needs it, so every other request gets this one instead.
export function createProxy({ log = console.error, tls = null, bodyMs = 30000 } = {}) {
  const make = tls ? (h) => createTlsServer(tls, h) : createServer;
  const server = make((req, res) => {
    if (ATTACH_URL.test(req.url)) { attach(req, res, log); return; }
    const parts = [];
    let size = 0;
    const slow = setTimeout(() => { if (res.writableEnded) return; log(`dockerproxy refused ${req.method} ${req.url}: body not sent in ${bodyMs} ms`); deny(res, 'body too slow'); req.destroy(); }, bodyMs);
    req.on('close', () => clearTimeout(slow));
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { deny(res, 'body too large'); req.destroy(); } else parts.push(c); });
    req.on('end', () => {
      clearTimeout(slow);
      if (res.writableEnded) return;
      const raw = Buffer.concat(parts);
      let body;
      if (raw.length) { try { body = JSON.parse(raw.toString('utf8')); } catch { deny(res, 'body is not JSON'); return; } }
      // Dry run (runtime preflight(), `cli.js sandbox preflight|restart`, deploy/roll.sh): `<api>/mam/check/containers/create?name=` is
      // judged exactly like the real create and answered 200 {ok} or the usual 403 - it is NEVER forwarded, so nothing is created.
      // (A bare engine has no such path and answers 404.) Lets a deploy prove every member's sandbox can still start BEFORE one is stopped.
      const dry = DRY.test(req.url);
      const url = dry ? req.url.replace('/mam/check/', '/') : req.url;
      const why = check(req.method, url, body);
      if (why) { log(`dockerproxy refused ${dry ? 'dry-run ' : ''}${req.method} ${url}: ${why}`); deny(res, why); return; }
      if (dry) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); return; }
      if (INFO.test(req.url)) { const p = policy(); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ homes: p.homes, device: p.device })); return; } // answered here, never forwarded
      forward(req, res, body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body)));
    });
  });
  // node ends a request whose body takes longer than 5 minutes: the copy of a large home (the unpacker's attach) does, and node
  // has no limit per request. So the server's limit is off and every OTHER request is bounded here: an ordinary one by `bodyMs`
  // above, the reader's attach by having no body at all. Only the unpacker's attach may take its time (the app ends it: lib/runtime/docker.js).
  server.requestTimeout = 0;
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const port = Number(env().MAM_DOCKERPROXY_PORT) || 2375;
  // node as PID 1 ignores SIGTERM unless handled: without this a roll waited docker's 10 s before SIGKILL
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
  const tls = tlsOptions();
  createProxy({ tls }).listen(port, env().MAM_DOCKERPROXY_HOST || '0.0.0.0', () => console.log(`dockerproxy listening on ${port}${tls ? ' (mutual TLS)' : ''}`));
}
