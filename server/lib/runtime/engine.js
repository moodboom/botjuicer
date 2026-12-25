// engine.js: a minimal Docker Engine API client over node:http(s) - no dependency. MAM_DOCKER_HOST = unix:///path/docker.sock
// (default /var/run/docker.sock), http://host:port (the socket proxy on this host's internal network) or https://host:port (the
// proxy on ANOTHER host, docs/design/sandbox-host.md step 2): mutual TLS with our own CA, the files named by MAM_DOCKER_TLS_CA /
// _CERT / _KEY (dev/sandbox-host-certs.sh makes them). The proxy's certificate must name the host in MAM_DOCKER_HOST.
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { request as requestTls } from 'node:https';

const API = '/v1.43'; // Docker Engine 24+; proven on 27

// The connection options for MAM_DOCKER_HOST.
export function endpoint(spec = process.env.MAM_DOCKER_HOST || 'unix:///var/run/docker.sock') {
  if (spec.startsWith('unix://')) return { socketPath: spec.slice('unix://'.length) };
  const u = new URL(spec.replace(/^tcp:\/\//, 'http://'));
  if (u.protocol === 'https:') return { host: u.hostname, port: Number(u.port) || 2376, ...tlsFiles() };
  if (u.protocol !== 'http:') throw new Error(`MAM_DOCKER_HOST ${spec}: only unix://, http:// and https:// are supported`);
  return { host: u.hostname, port: Number(u.port) || 2375 };
}
// The client side of the mutual TLS: all three files are required (never a public CA, never an unauthenticated client). Read once
// per set of paths; a missing file throws here, so a bad setting fails the first call loudly instead of connecting without a check.
let tlsCache = null;
function tlsFiles(e = process.env) {
  const paths = [e.MAM_DOCKER_TLS_CA, e.MAM_DOCKER_TLS_CERT, e.MAM_DOCKER_TLS_KEY];
  if (paths.some((x) => !x)) throw new Error('MAM_DOCKER_HOST https:// needs MAM_DOCKER_TLS_CA, MAM_DOCKER_TLS_CERT and MAM_DOCKER_TLS_KEY');
  const id = paths.join('\n');
  if (tlsCache?.id !== id) {
    const [ca, cert, key] = paths.map((f) => readFileSync(f));
    tlsCache = { id, tls: { ca, cert, key, rejectUnauthorized: true, minVersion: 'TLSv1.3' } };
  }
  return { tls: tlsCache.tls };
}
// The node request function + options for an endpoint() (shared with the proxy's upstream call).
export function requester(ep = endpoint()) {
  const { tls, ...rest } = ep;
  return tls ? { send: requestTls, options: { ...rest, ...tls } } : { send: request, options: rest };
}

// A roll recreates the docker proxy (and netguard, mailgw) on the new image while THIS app still serves (deploy/roll.sh, 2026-11-11).
// Two guards so a sandbox start landing in that moment is never refused:
//  - holdChanges(): roll.sh signals the app (SIGUSR2, index.js) just before; from then on every changing call (non-GET) waits, so
//    the old app never sends a create body to a newer proxy's policy. The app is stopped ~2 s later and the page retries against
//    the new one. Released by itself after HOLD_MS, for a roll that was undone before the app stopped.
//  - a call that could not CONNECT to the proxy (it was never sent, so any method is safe to repeat) is retried for RETRY_MS:
//    covers the proxy's restart gap, on a roll or after a crash. Only for http:// (the proxy); a local socket fails at once.
const HOLD_MS = 15000, RETRY_MS = 4000;
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH']);
let held = null;
export function holdChanges(ms = HOLD_MS) {
  if (held) return;
  let release;
  held = new Promise((r) => { release = r; });
  setTimeout(() => { held = null; release(); }, ms).unref();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One API call -> { status, body } (body parsed when JSON, else the text; '' when empty). Rejects only on transport errors.
// opts.dockerHost = the endpoint of ANOTHER host of the pool (a row of lib/runtime/hosts.js; same forms as MAM_DOCKER_HOST, the same
// client certificate: the app is the one client of every host's proxy). Unset = MAM_DOCKER_HOST, as ever.
export async function engine(method, path, body, opts = {}) {
  if (held && method !== 'GET') await held;
  const spec = opts.dockerHost || undefined;
  const retry = opts.retryMs ?? (endpoint(spec).socketPath ? 0 : RETRY_MS);
  for (let waited = 0, step = 100; ; step = Math.min(step * 2, 800)) {
    try { return await once(method, path, body, opts); } catch (e) {
      if (!NOT_SENT.has(e.code) || waited >= retry) throw e;
      await sleep(step); waited += step;
    }
  }
}
const MAX_ANSWER = 32 * 1024 * 1024;
function once(method, path, body, { timeoutMs = 30000, dockerHost = undefined } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const { send, options } = requester(endpoint(dockerHost || undefined));
    const req = send({
      ...options, method, path: API + path,
      headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {},
    }, (res) => {
      const parts = [];
      let size = 0;
      // no answer of the calls made here is large (a list of containers, an inspect, the last lines of a log): one that is does not come
      // from a sound engine, and is not read into memory (a workspace host is not trusted with the app's memory)
      res.on('data', (c) => { size += c.length; if (size > MAX_ANSWER) { req.destroy(Object.assign(new Error('Docker API answer too large'), { code: 'EMSGSIZE' })); return; } parts.push(c); });
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        let parsed = text;
        if (/json/.test(res.headers['content-type'] || '') && text) { try { parsed = JSON.parse(text); } catch { /* keep text */ } }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('Docker API timed out'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// A STREAMING call (the copy of a home from host to host, lib/runtime/docker.js copyHome): resolves when the head of the answer is in,
// with the answer itself as a readable ({status, res, req}). `body` = a readable sent as the request's body while the answer may
// already be coming: the docker proxy turns it into the container's stdin (server/dockerproxy.js; a bare engine wants a hijacked
// connection there, which this client does not speak). Never retried, never parsed. idleMs = no byte either way for that long ends it.
export function stream(method, path, { dockerHost = undefined, body = null, idleMs = 300000 } = {}) {
  return new Promise((resolve, reject) => {
    const { send, options } = requester(endpoint(dockerHost || undefined));
    const req = send({ ...options, method, path: API + path, agent: false, headers: body ? { 'content-type': 'application/vnd.docker.raw-stream', 'transfer-encoding': 'chunked' } : {} });
    req.on('response', (res) => resolve({ status: res.statusCode, res, req }));
    req.on('error', reject);
    req.setTimeout(idleMs, () => req.destroy(Object.assign(new Error('Docker API stream timed out'), { code: 'ETIMEDOUT' })));
    if (body) { req.flushHeaders(); body.pipe(req); } else req.end();
  });
}

// The message of a failed call ({message} JSON or text).
export const errText = (r) => String((r.body && typeof r.body === 'object' ? r.body.message : r.body) || `HTTP ${r.status}`).trim();
