// csp.js: security response headers + the Content-Security-Policy with a per-request script nonce. ONE root-scope pair of hooks
// (installSecurityHeaders, called from buildApp; never inside a plugin scope, a widened plugin once broke every terminal websocket).
// Inline <script>s the server renders carry nonce="<req.cspNonce>" (spa.js, welcome.js, themes.js, routes/connect.js; nonceAttr below).
// MAM_CSP: enforce (default), report (Content-Security-Policy-Report-Only), off.
import { randomBytes } from 'node:crypto';
import { config } from './config.js';

export const nonceAttr = (nonce) => (nonce ? ` nonce="${nonce}"` : '');

// What the pages really load (checked 2026-12): everything same-origin (d3, ext scripts, /claw/ iframe, chat websocket), https images
// (markdown / chat images), blob: for file previews (img / video / audio), data: for the PWA manifest <link href="data:...">.
// No external fonts, scripts, sign-in widgets or eval; forms post to our own origin (Google / Apple sign-in are plain links + redirects).
export const csp = (nonce) => [
  "default-src 'self'", `script-src 'self' 'nonce-${nonce}'`, "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob: https:",
  "media-src 'self' blob: data:", "connect-src 'self'", "frame-src 'self'", "manifest-src 'self' data:", "frame-ancestors 'self'",
  "base-uri 'self'", "form-action 'self'", "object-src 'none'",
].join('; ');

export function installSecurityHeaders(app) {
  app.addHook('onRequest', (req, reply, done) => { req.cspNonce = randomBytes(16).toString('base64'); done(); });
  app.addHook('onSend', (req, reply, payload, done) => {
    const set = (k, v) => { if (!reply.hasHeader(k)) reply.header(k, v); };
    set('X-Content-Type-Options', 'nosniff');
    set('Referrer-Policy', 'strict-origin-when-cross-origin');
    set('X-Frame-Options', 'SAMEORIGIN');
    if (config.baseUrl.startsWith('https')) set('Strict-Transport-Security', 'max-age=31536000');
    const mode = config.cspMode;
    if (mode !== 'off' && req.cspNonce && String(reply.getHeader('content-type') || '').toLowerCase().startsWith('text/html')
      && !reply.hasHeader('Content-Security-Policy') && !reply.hasHeader('Content-Security-Policy-Report-Only')) {
      reply.header(mode === 'enforce' ? 'Content-Security-Policy' : 'Content-Security-Policy-Report-Only', csp(req.cspNonce));
    }
    done(null, payload);
  });
}
