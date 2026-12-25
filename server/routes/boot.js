// boot.js: GET /app/ (the SPA shell; /journal/ was its address until 2026-12-16 and still redirects), the ?bp_nonce=1 gate, the manifest, vendored d3 and the catch-all
// redirect. Replaces bp_dashboard_maybe_render, bp_nonce_refresh_gate, bp_manifest_maybe_render and the rewrite rules.
import fastifyStatic from '@fastify/static';
import { resolve } from 'node:path';
import { config } from '../lib/config.js';
import { clawAuthz } from '../lib/clawAuthz.js';
import { bootPayload, loginRedirectUrl, manifest, renderShell } from '../lib/spa.js';
import { sendWelcome } from '../pages/welcome.js';


const NOCACHE = 'no-cache, must-revalidate, max-age=0';

// bp_nonce_refresh_gate(): cookie-only; the session csrf token as text/plain, or 403.
function nonceGate(req, reply) {
  reply.header('Cache-Control', NOCACHE).type('text/plain; charset=utf-8');
  if (req.user) return reply.code(200).send(req.session.csrf);
  return reply.code(403).send('forbidden');
}

// bp_dashboard_maybe_render(): the SPA for a signed-in user, else a bounce to /login/ (`/` alone serves the public welcome wizard: the new-account path).
function shell(req, reply) {
  if ('bp_nonce' in (req.query || {})) return nonceGate(req, reply);
  if ('bp_claw_authz' in (req.query || {})) return clawAuthz(req, reply); // PHP's front-end gate path, kept
  if (!req.user) return reply.redirect(loginRedirectUrl(), 302);
  return reply.header('Cache-Control', NOCACHE).type('text/html; charset=utf-8').send(renderShell(bootPayload(req.user, req.session, req), req.cspNonce));
}

export async function bootRoutes(app) {
  app.get('/app/', shell);
  // The old address: pages still open on an older build ask for their nonce and the terminal gate there; everything else (a bookmark, an
  // installed home-screen app, a link in an old mail) moves to /app/ with its query.
  app.get('/journal/', (req, reply) => {
    if ('bp_nonce' in (req.query || {}) || 'bp_claw_authz' in (req.query || {})) return shell(req, reply);
    const q = req.url.indexOf('?');
    return reply.redirect('/app/' + (q < 0 ? '' : req.url.slice(q)), 302);
  });
  app.get('/journal/vendor/*', (req, reply) => reply.redirect(req.url.replace('/journal/', '/app/'), 302));
  app.get('/', (req, reply) => {
    if ('bp_nonce' in (req.query || {})) return nonceGate(req, reply);
    return req.user ? reply.redirect('/app/', 302) : sendWelcome(req, reply); // anonymous: the public welcome wizard
  });
  // bp_manifest_maybe_render(): public, carries no secrets.
  app.get('/app/app.webmanifest', (req, reply) =>
    reply.header('Cache-Control', NOCACHE).type('application/manifest+json; charset=utf-8').send(JSON.stringify(manifest())));
  // The ?bp_asset=d3 handler: vendored d3, cache-busted by ?v=<mtime>.
  await app.register(fastifyStatic, {
    root: resolve(config.dashboardDir, 'vendor'), prefix: '/app/vendor/',
    maxAge: '365d', immutable: true, index: false,
  });
}
