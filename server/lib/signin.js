// signin.js: what happens once a FIRST factor has passed (a password, Google, Apple, the wizard's pending signup): either the member signs in
// at once, or, with two-step sign-in on, a challenge is opened (cookie mam_2fa) and the session waits for the code (docs/design/sign-in.md).
import { config } from './config.js';
import { createSession, destroySession } from './session.js';
import { CHALLENGE_TTL, MFA_COOKIE, createChallenge, isOn } from './twostep.js';

export const TWOSTEP_URL = '/login/?action=2fa';
const cookieOpts = () => ({ httpOnly: true, secure: config.cookieSecure, sameSite: 'lax', path: '/login' });

// Open a challenge for the member and set its cookie (HttpOnly, SameSite=Lax, path /login, 5 minutes, Secure on https).
export function startChallenge(reply, user, redirect = '') {
  reply.setCookie(MFA_COOKIE, createChallenge(user.id, redirect), { ...cookieOpts(), maxAge: CHALLENGE_TTL });
}
export const clearChallengeCookie = (reply) => reply.clearCookie(MFA_COOKIE, cookieOpts());

// The first factor passed: 303 to the code page (two-step on), else the session the login handler makes and a redirect to `redirect` or the app.
// sessionId = the anonymous session to replace; status = the redirect code (303 after Apple's cross-site POST).
export function completeSignIn(req, reply, user, { redirect = '', status = 302, sessionId = req.session?.id } = {}) {
  if (isOn(user)) { startChallenge(reply, user, redirect); return reply.redirect(TWOSTEP_URL, 303); }
  destroySession(reply, sessionId);
  createSession(reply, user.id, req.headers['user-agent']);
  return reply.redirect(redirect || '/app/', status);
}
