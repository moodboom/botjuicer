// mailgw.js: the mail gateway (docs/design/tooling.md section 4, T3). Why: the sender identity is the site's own, its
// credential must never be inside a member container, and every send is capped and audited. Same app image as the other
// services; the compose service `mailgw` sits on BOTH sandbox networks (no published port) so every sandbox reaches http://mailgw:7690.
//
//   node server/mailgw.js          # MAM_MAILGW_PORT (7690) on 0.0.0.0; opens the app's database (the volume is shared) for perms + audit
//   GET  /health                   # no auth, no secrets: {ok, enabled, backend, reachable, sentToday, lastError}
//   GET  /status/<uid>             # Authorization: Bearer <mailCredential(uid)>: /health plus {tool} = is mail on for THIS member right now (grant, tier, kill switch), {limits} = their own caps (per_day, recipients, attach_mb; 0 = no limit) and sent_today (their own count)
//   POST /send/<uid>               # Authorization: Bearer <mailCredential(uid)>; body {to:[..], subject, text, md?, attachments?:[{name, content_b64}]}
//
// Per request: uid exists + the bearer matches the HMAC recomputed from the uid (nothing stored; 401 otherwise, one answer for both) ->
// backend enabled (503) -> lib/mailpolicy.js decide() with the LIVE tool state (tools.js: a revoke or the kill switch is immediate)
// -> a tool_events row is written BEFORE the hand-off (so concurrent sends cannot overshoot per_day) and removed again if the backend
// fails. On a backend that says `adminOnly` only a member with the `admin` permission may send (mailpolicy.mailEnabled). Refusals are 4xx {ok:false, error}. Env: MAM_MAIL_BACKEND (smtp | none | a module's backend), see lib/mailbackend.js; MAM_MAIL_DAY_CAP (site-wide
// sends per UTC day, 0 = none); MAM_MAIL_TEST_PER_DAY (staging acceptance only: overrides the registry per_day for members without unlimited_tools).
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { config } from './lib/config.js';
import { closeDb, get, openDb } from './lib/db.js';
import { mailCredential } from './lib/chatd.js';
import { hasPerm } from './lib/perms.js';
import { REGISTRY, probationOf, toolsOf } from './lib/tools.js';
import { dayStart, countSince, dropEvent, recordEvent } from './lib/toolevents.js';
import { createBackend } from './lib/mailbackend.js';
import { hooks, loadModules } from './lib/modules.js';

const mailBlockedOf = (uid) => hooks.first('mailBlocked', uid) ?? null; // a module's marker {at, feedback, detail} of a member whose mail is blocked; null when nobody answers
import { capsFor, decide, mailEnabled } from './lib/mailpolicy.js';
import { tierOf } from './lib/tiers.js';
import { notReadyUid } from './lib/ready.js';

const MAX_BODY = 40 * 1024 * 1024; // the largest request read at all (unlimited_tools attachments); the real caps are in decide()
const digest = (s) => createHash('sha256').update(String(s)).digest();
const same = (a, b) => timingSafeEqual(digest(a), digest(b)); // constant time, equal length by construction
const send = (res, status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

export function createGateway({ backend = createBackend(), env = process.env, log = console.error } = {}) {
  const state = { lastError: '', probe: { at: 0, val: { reachable: false } } };

  async function health() {
    if (backend.enabled && Date.now() - state.probe.at > 30000) state.probe = { at: Date.now(), val: await backend.probe() }; // cached: the compose healthcheck polls
    const reachable = backend.enabled && state.probe.val.reachable;
    return { ok: true, enabled: backend.enabled, backend: backend.name, reachable, sentToday: countSince('mail', dayStart()),
      lastError: state.lastError || (backend.enabled ? state.probe.val.error || '' : backend.why || '') };
  }

  // The member's effective caps: their tier's mail fields, the registry limits where the tier names none, unlimited_tools lifts them (mailpolicy.capsFor)
  const capsOf = (uid) => capsFor({ limits: REGISTRY.mail?.limits, tier: tierOf(uid), unlimited: hasPerm(uid, 'unlimited_tools'), testPerDay: Number(env.MAM_MAIL_TEST_PER_DAY) || 0 });
  // The same caps for the member to read: 0 = no limit (Infinity does not survive JSON), plus today's own count
  const limitsView = (uid) => { const c = capsOf(uid); const z = (v) => (Number.isFinite(v) ? v : 0); return { per_day: z(c.per_day), recipients: c.recipients, attach_mb: z(c.attach_mb), sent_today: countSince('mail', dayStart(), uid) }; };

  // The member's row when the request's bearer is theirs (the HMAC recomputed from the uid), else null: one answer for an unknown uid and a bad bearer.
  const authUser = (req, uid) => {
    const user = get('SELECT email, verified_at, created_at FROM users WHERE id = :uid', { uid });
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1] || '';
    return user && bearer && same(bearer, mailCredential(uid)) ? user : null;
  };

  async function handleSend(req, res, uid, raw) {
    const user = authUser(req, uid);
    if (!user) return send(res, 401, { ok: false, error: 'bad credential' });
    const why = notReadyUid(uid); // the set-up gate (lib/ready.js): 422 + the same {code, message} as the API
    if (why) return send(res, 422, { ok: false, error: why.message, code: why.code, message: why.message });
    if (!backend.enabled) return send(res, 503, { ok: false, error: 'the mail gateway is disabled on this server' });
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { return send(res, 400, { ok: false, error: 'the body is not JSON' }); }
    const caps = capsOf(uid);
    const since = dayStart();
    const probation = probationOf(uid, user, env);
    const d = decide({ body, enabled: toolsOf(uid).includes('mail'), adminOnly: !!backend.adminOnly, admin: hasPerm(uid, 'admin'), user: { email: user.email, verified: !!user.verified_at }, caps,
      sentToday: countSince('mail', since, uid), siteToday: countSince('mail', since), siteCap: Number(env.MAM_MAIL_DAY_CAP) || 0, blocked: mailBlockedOf(uid), probation });
    if (!d.ok) return send(res, d.status, { ok: false, error: d.reason });
    const evt = recordEvent(uid, 'mail', { ...d.meta, backend: backend.name });
    try {
      const r = await backend.send(d.mail, { uid });
      send(res, 200, { ok: true, to: d.mail.to, via: r.via, messageId: r.messageId });
    } catch (e) {
      dropEvent(evt);
      state.lastError = String(e.message).slice(0, 200);
      log(`mailgw: send for u${uid} failed: ${state.lastError}`);
      send(res, 502, { ok: false, error: 'the mail backend failed; try again later' });
    }
  }

  return createServer((req, res) => {
    const url = (req.url || '').split('?')[0];
    if (req.method === 'GET' && url === '/health') return void health().then((h) => send(res, 200, h), (e) => send(res, 500, { ok: false, error: e.message }));
    const st = req.method === 'GET' ? /^\/status\/(\d{1,12})$/.exec(url) : null; // mam-mail --status: the member's own view (same credential as /send)
    if (st) {
      const uid = Number(st[1]), bearer = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1] || '';
      if (!get('SELECT 1 AS x FROM users WHERE id = :uid', { uid }) || !bearer || !same(bearer, mailCredential(uid))) return send(res, 401, { ok: false, error: 'bad credential' });
      const why = notReadyUid(uid);
      if (why) return send(res, 422, { ok: false, error: why.message, code: why.code, message: why.message });
      return void health().then((h) => send(res, 200, { ...h, tool: mailEnabled({ enabled: toolsOf(uid).includes('mail'), adminOnly: !!backend.adminOnly, admin: hasPerm(uid, 'admin') }), blocked: mailBlockedOf(uid), probationUntil: probationOf(uid, get('SELECT created_at FROM users WHERE id = :uid', { uid }), env), limits: limitsView(uid) }), (e) => send(res, 500, { ok: false, error: e.message }));
    }
    const m = req.method === 'POST' ? /^\/send\/(\d{1,12})$/.exec(url) : null;
    if (!m) return send(res, 404, { ok: false, error: 'not found' });
    // Authenticate and size-check BEFORE the body is read: an anonymous caller must not make us buffer up to MAX_BODY.
    if (!authUser(req, Number(m[1]))) { send(res, 401, { ok: false, error: 'bad credential' }); res.once('finish', () => req.destroy()); return; }
    if (Number(req.headers['content-length']) > MAX_BODY) { send(res, 413, { ok: false, error: 'request too large' }); res.once('finish', () => req.destroy()); return; }
    const parts = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { send(res, 413, { ok: false, error: 'request too large' }); req.destroy(); } else parts.push(c); });
    req.on('end', () => {
      if (res.writableEnded) return;
      handleSend(req, res, Number(m[1]), Buffer.concat(parts)).catch((e) => { log(`mailgw: ${e.stack || e.message}`); if (!res.writableEnded) send(res, 500, { ok: false, error: 'internal error' }); });
    });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  openDb(config.dbFile);
  await loadModules(); // the optional modules' hooks (mail backends, headers, the mail block), also the ones outside the tree
  const backend = createBackend();
  const port = Number(process.env.MAM_MAILGW_PORT) || 7690;
  createGateway({ backend }).listen(port, process.env.MAM_MAILGW_HOST || '0.0.0.0', () => console.log(`mailgw listening on ${port} (backend ${backend.name}${backend.enabled ? '' : `: disabled, ${backend.why}`})`));
  const bye = () => { closeDb(); process.exit(0); };
  process.on('SIGTERM', bye);
  process.on('SIGINT', bye);
}
