// oauth.js (pages): GET /login/oauth/<provider>/start and the provider's return to /login/oauth/<provider>/callback (Google: GET, Apple: a
// cross-site form POST, so its only protection is `state` + the mam_oauth cookie, not the session csrf). Logic in lib/oauth.js; every failure
// is ONE plain line on the login page (?oauth_error=<code>), never the provider's text. docs/design/sign-in.md.
import { config } from '../lib/config.js';
import { hit } from '../lib/auth.js';
import * as oauth from '../lib/oauth.js';
import { completeSignIn } from '../lib/signin.js';
import { safeRedirect } from './authForm.js';

// SameSite=None only where it is needed (Apple returns by a cross-site POST) and allowed (it requires Secure, so https only).
const cookieOpts = (provider) => ({ httpOnly: true, secure: config.cookieSecure, sameSite: provider === 'apple' && config.cookieSecure ? 'none' : 'lax', path: '/login/oauth' });
const back = (reply, code) => reply.redirect(`/login/?oauth_error=${code}`, 303);

function start(provider) {
  return (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const redirect = safeRedirect(req.query?.redirect_to);
    if (req.user) return reply.redirect(redirect || '/app/', 302);
    if (!hit(`oauth-ip:${req.ip}`, 60, 600)) return back(reply, provider);
    const { id, url } = oauth.begin(provider, redirect);
    reply.setCookie(oauth.COOKIE, id, { ...cookieOpts(provider), maxAge: oauth.STATE_TTL });
    return reply.redirect(url, 302);
  };
}

function callback(provider) {
  return async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const id = req.cookies?.[oauth.COOKIE];
    reply.clearCookie(oauth.COOKIE, cookieOpts(provider)); // used up whatever happens
    const q = provider === 'apple' ? (req.method === 'POST' && req.body && typeof req.body === 'object' ? req.body : {}) : (req.query || {});
    const r = await oauth.finish(provider, id, q);
    if (!r.ok) { req.log.info({ provider, why: r.why }, 'sign-in failed'); return back(reply, provider); }
    const m = oauth.signInMember(provider, r.profile);
    if (m.error) { req.log.info({ provider, why: m.error }, 'sign-in refused'); return back(reply, m.error === 'closed' ? 'closed' : `${provider}-unverified`); }
    return completeSignIn(req, reply, m.user, { redirect: safeRedirect(r.redirect), status: provider === 'apple' ? 303 : 302 });
  };
}

export async function oauthPages(app) {
  for (const p of oauth.PROVIDERS) {
    if (!oauth.configured(p)) continue; // a provider that is not fully configured has no routes at all
    app.get(`/login/oauth/${p}/start`, start(p));
    if (p === 'apple') app.post('/login/oauth/apple/callback', callback(p));
    else app.get(`/login/oauth/${p}/callback`, callback(p));
  }
}
