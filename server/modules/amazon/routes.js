// routes.js: the routes of the optional Amazon cart-link feature (./amazon.js, registry tool `amazon`). Two plugins:
//  amazonSandboxRoutes  PUBLIC, mounted at /api/bp/v1/amazon (index.js): the member's sandbox helper `mam-amazon`.
//    POST /<uid>/link    body { items:[{asin, quantity?}] } -> { ok, link, domain, tag }   (the link uses the member's marketplace and tag)
//    GET  /<uid>/status                                    -> { ok, enabled, domain, tag: bool }
//    Auth = Authorization: Bearer <amazonCredential(uid)>, recomputed from the uid in the path, constant-time compare, in onRequest (the schedule
//    pattern); an unknown uid and a bad bearer are the same 401. The tool off = 403 bp_amazon_off (status still answers, enabled:false).
//  amazonRoutes         the SPA, inside the api gate (session + CSRF on writes), the member = req.user:
//    GET amazon -> { tool, domain, tag, marketplaces, canTag, defaultTag, defaultTagDomain };  PUT amazon {domain, tag} -> the saved { domain, tag }. 403 while the tool is off;
//    403 bp_amazon_tag = an own tag on a tier below med (amazon.js tagAllowed).
// Nothing here ever sees an Amazon login, payment or session: the link is just built and handed back.
import { createHash, timingSafeEqual } from 'node:crypto';
import { get } from '../../lib/db.js';
import { ApiError } from '../../lib/posts.js';
import { amazonCredential } from '../../lib/chatd.js';
import { readyError } from '../../lib/ready.js';
import { MARKETPLACES, cartLink, getConfig, linkConfig, defaultTag, tagAllowed, DEFAULT_TAG_DOMAIN, setConfig, toolOn } from './amazon.js';

const digest = (s) => createHash('sha256').update(String(s)).digest();
const same = (a, b) => timingSafeEqual(digest(a), digest(b));

function auth(req, reply, done) {
  const uid = Number(req.params.id);
  const bearer = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1] || '';
  const ok = Number.isInteger(uid) && uid > 0 && get('SELECT 1 AS x FROM users WHERE id = :uid', { uid }) && bearer && same(bearer, amazonCredential(uid));
  done(ok ? readyError(uid) || undefined : new ApiError(401, 'bp_amazon_auth', 'bad credential')); // set-up gate: lib/ready.js
}
const on = (uid) => { if (!toolOn(uid)) throw new ApiError(403, 'bp_amazon_off', 'Amazon is not enabled for your account (ask the admin for the tool_amazon permission, then restart the sandbox).'); };
const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

export async function amazonSandboxRoutes(app) {
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, text, done) => {
    if (!text) return done(null, {});
    try { done(null, JSON.parse(text)); } catch { const e = new Error('Invalid JSON body.'); e.statusCode = 400; e.code = 'rest_invalid_json'; done(e); }
  });
  const o = { onRequest: auth };
  app.get('/:id/status', o, (req) => { const uid = Number(req.params.id), c = linkConfig(uid); return { ok: true, enabled: toolOn(uid), domain: c.domain, tag: !!c.tag }; });
  app.post('/:id/link', o, (req) => {
    const uid = Number(req.params.id), c = linkConfig(uid);
    on(uid);
    const link = cartLink(c, body(req).items, body(req).title);
    return { ok: true, link, domain: c.domain, tag: !!c.tag };
  });
}

export async function amazonRoutes(app) {
  // canTag = this member's tier may save an own tag; defaultTag = the service's tag their links carry without one (on defaultTagDomain only)
  app.get('/amazon', (req) => ({ tool: toolOn(req.user.id), ...getConfig(req.user.id), marketplaces: MARKETPLACES, canTag: tagAllowed(req.user.id), defaultTag: defaultTag(), defaultTagDomain: DEFAULT_TAG_DOMAIN }));
  app.put('/amazon', (req) => { on(req.user.id); const b = body(req); return setConfig(req.user.id, { domain: b.domain, tag: b.tag }); });
}
