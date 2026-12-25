// clawAuthz.js: the nginx auth_request gate for /claw/ (ttyd proxy). Replaces bp_claw_authz_gate, bp_claw_authz_host and
// bp_claw_upstream_for in includes/claw.php. Cookie session only (no CSRF header: iframe requests carry none).
import { config } from './config.js';
import { cleanText } from './projects.js';
import { SANDBOX_HOST, configured, describe } from './sandbox.js';
import { touchSeen } from './sweep.js';
import { memberMode, ttydCredential } from './chatd.js';
import { loginTerminalOnly, notReady } from './ready.js';
import { noteAttach } from './clawLive.js';

// The session a terminal websocket names (/claw/ws?arg=<host>&arg=<session>&...), '' for anything else (ttyd's page, its token).
export function attachedSession(uri) {
  const s = String(uri || ''), q = s.indexOf('?');
  if (q === -1 || !/\/ws\/?$/.test(s.slice(0, q))) return '';
  const args = [];
  for (const kv of s.slice(q + 1).split('&')) {
    if (!kv.startsWith('arg=')) continue;
    try { args.push(decodeURIComponent(kv.slice(4).replace(/\+/g, ' '))); } catch { return ''; }
  }
  return args[0] === SANDBOX_HOST && args[1] ? args[1] : '';
}

// bp_claw_authz_host(): ?host= on the gate, else the first ?arg= of the X-Original-URI nginx forwards.
export function authzHost(req) {
  if (req.query?.host !== undefined) return cleanText(req.query.host);
  const uri = String(req.headers['x-original-uri'] || '');
  const q = uri.includes('?') ? uri.slice(uri.indexOf('?') + 1) : '';
  const m = /(?:^|&)arg=([^&]*)/.exec(q);
  if (!m) return '';
  try { return cleanText(decodeURIComponent(m[1])); } catch { return ''; }
}

// bp_claw_upstream_for(): host:port nginx proxies this connection to, '' if none. `sandbox` = the member's own container
// (its address on the sandbox network) once RUNNING.
export async function upstreamFor(uid, host) {
  if (host === SANDBOX_HOST) {
    if (!configured()) return '';
    let t = null;
    try { t = await describe(uid); } catch { return ''; }
    if (!t || t.status !== 'RUNNING') return '';
    return t.address ? t.address + ':7681' : '';
  }
  return '';
}

// The gate (+ X-Claw-Auth, the sandbox ttyd's basic credential, for nginx to inject): 403 unless an admin session (bp_can_bridge today) - or, in member-login mode, a member reaching their OWN sandbox
// (upstreamFor scopes by their uid) - 403 with no upstream, else 200 + X-Claw-Upstream.
export async function clawAuthz(req, reply) {
  reply.header('Cache-Control', 'no-store, private').type('text/plain; charset=utf-8');
  // Same comparison as the chat socket (chat/ws.js): a browser sends Origin on a WebSocket, so another website cannot open a terminal.
  if (req.headers.origin !== undefined && req.headers.origin !== new URL(config.baseUrl).origin) return reply.code(403).send('bad origin');
  if (!req.user) return reply.code(403).send('forbidden');
  // ttyd's page fetches `token` (and the favicon) with no ?arg=: with a sandbox configured that can only mean the
  // member's own sandbox (2026-10-28 browser run: those were a 403 console error per pane load).
  const host = authzHost(req) || (configured() ? SANDBOX_HOST : '');
  if (req.user.role !== 'admin' && !(memberMode() && host === SANDBOX_HOST)) return reply.code(403).send('forbidden');
  // Not set up (two-step, the plan gate: lib/ready.js): the sign-in terminal only.
  if (host === SANDBOX_HOST && notReady(req.user) && !loginTerminalOnly(req.headers['x-original-uri'], req.user)) return reply.code(403).send('set up first');
  const up = await upstreamFor(req.user.id, host);
  if (!up) return reply.code(403).send('no upstream');
  if (host === SANDBOX_HOST) {
    touchSeen(req.user.id);
    const att = attachedSession(req.headers['x-original-uri']); // claw-attach is about to run for it: clawLive's "connected and not in tmux = ended" rule
    if (att) noteAttach(req.user.id, att);
    reply.header('X-Claw-Auth', 'Basic ' + Buffer.from(ttydCredential(req.user.id)).toString('base64')); // nginx -> ttyd -c
  }
  return reply.header('X-Claw-Upstream', up).code(200).send('ok');
}
