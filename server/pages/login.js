// login.js: the /login/ page and its POST handlers. Replaces mam_login_maybe_render + mam_auth_render in
// includes/auth.php (same actions, wording, honeypot; the WP nonce `_mam_nonce` becomes the session csrf `mam_auth`).
import { config } from '../lib/config.js';
import * as auth from '../lib/auth.js';
import { provisionSoon } from '../lib/sandbox.js';
import { anonSession, tooManyAnon, createSession, destroySession, safeEqual } from '../lib/session.js';
import * as twostep from '../lib/twostep.js';
import { completeSignIn, clearChallengeCookie, startChallenge } from '../lib/signin.js';

import { themeCss, themeHeadScript, DEFAULT_SLOTS } from '../lib/themes.js';
import { ICON_LINKS } from '../lib/icons.js';
import { esc, str, safeRedirect, pageUrl, openForm, loginFields, providerButtons, OA_STYLE, insecureScript } from './authForm.js';
// A NEW password and its confirmation: the field names password managers know, or the older pwd / pwd2 (scripts, pages still open).
const pw1 = (q) => str(q.password ?? q.pwd), pw2 = (q) => str(q.password_confirmation ?? q.pwd2);
import { renderWelcome } from './welcome.js';
import { hooks } from '../lib/modules.js';

const TITLES = {
  login: 'Sign in', 'check-email': 'Check your email',
  resend: 'Resend the verification link', confirmed: 'Email confirmed', '2fa': 'Two-step sign-in', lost: 'Reset your password', rp: 'Choose a new password', logout: 'Sign out?',
};
export { safeRedirect };

// ?oauth_error=<code> (set by pages/oauth.js): one fixed plain line each, never anything the provider said.
const OAUTH_ERRORS = {
  google: 'Sign-in with Google did not work. Try again.', apple: 'Sign-in with Apple did not work. Try again.',
  'google-unverified': 'Google did not confirm your email address, so we could not sign you in.', 'apple-unverified': 'Apple did not confirm your email address, so we could not sign you in.',
  closed: 'Sign-ups are closed.',
};

const STYLE = `:root{--bg:#14161a;--bg2:#14161a;--panel:#1d2026;--panel-2:#23272f;--line:#2e333d;--ink:#e7e9ee;--ink-dim:#9aa1ad;--accent:#6ea8fe;--bad:#f87171;--ok:#34d399;color-scheme:dark}
${themeCss()}html,body{margin:0;min-height:100%}
body{background:var(--bg) linear-gradient(180deg,var(--bg),var(--bg2)) fixed;color:var(--ink);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;display:flex;align-items:center;justify-content:center;padding:24px 16px;box-sizing:border-box;min-height:100vh;min-height:100dvh}
.card{width:100%;max-width:380px;background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:28px 26px 22px}
.brand{color:var(--ink-dim);font-size:13px;letter-spacing:.04em;text-transform:uppercase;margin:0 0 4px}
h1{font-size:21px;margin:0 0 18px;font-weight:600}
label{display:block;font-size:13px;color:var(--ink-dim);margin:12px 0 4px}
input,button{font:inherit;color:inherit;background:var(--panel-2);border:1px solid var(--line);border-radius:6px;box-sizing:border-box}
input{width:100%;padding:9px 10px;font-size:16px}
input:focus{outline:none;border-color:var(--accent)}
button{cursor:pointer;width:100%;margin-top:18px;padding:10px;background:var(--accent);border-color:var(--accent);color:var(--bg,#0b0d11);font-weight:600}
button:hover{filter:brightness(1.08)}
.msg{border-radius:6px;padding:9px 11px;margin:0 0 14px;font-size:14px;border:1px solid var(--line)}
.msg.err{border-color:var(--bad);color:var(--bad)}
.msg.ok{border-color:var(--ok);color:var(--ok)}
.links{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-top:16px;font-size:13px}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
p{margin:0 0 12px}
.hp{position:absolute;left:-9999px;top:-9999px;height:0;width:0;opacity:0}
.code{letter-spacing:.2em;text-align:center;font-variant-numeric:tabular-nums}
${OA_STYLE}`;

// The body of one view (the switch in mam_auth_render).
function viewBody(view, v, csrf) {
  const val = (k) => esc(v.values?.[k]);
  const back = `<div class="links"><a href="${esc(pageUrl())}">Back to sign in</a></div>`;
  switch (view) {
    case 'check-email':
      if (v.link) return `<p>This install has no mail server, so no message was sent. Confirm the address here:</p>
<p><a href="${esc(v.link)}">Confirm and continue</a></p>
<div class="links"><a href="${esc(pageUrl())}">Sign in</a></div>`;
      return `<p>Open the link in the message to continue. It can take a minute to arrive; check your spam folder too.</p>
<div class="links"><a href="${esc(pageUrl({ action: 'resend' }))}">Send it again</a><a href="${esc(pageUrl())}">Sign in</a></div>`;
    case 'resend':
      return `${openForm('resend', v, csrf)}
<label for="f-email">Email</label><input id="f-email" type="email" name="email" autocomplete="email" required autofocus>
<button type="submit">Send a new link</button>
</form>
${back}`;
    case 'lost':
      return `${openForm('lost', v, csrf)}
<p>Enter your email (or username) and we will send a link to choose a new password.</p>
<label for="f-log">Email or username</label><input id="f-log" name="log" autocomplete="username" required autofocus>
<button type="submit">Send reset link</button>
</form>
${back}`;
    case 'rp':
      return `${openForm('rp', v, csrf)}
<input type="hidden" name="key" value="${val('key')}"><input type="hidden" name="login" value="${val('login')}">
<label for="f-password">New password (8+ characters)</label><input id="f-password" type="password" name="password" autocomplete="new-password" minlength="8" required autofocus>
<label for="f-password-confirm">Confirm password</label><input id="f-password-confirm" type="password" name="password_confirmation" autocomplete="new-password" minlength="8" required>
<button type="submit">Save password</button>
</form>`;
    case 'confirmed': // a confirm link opened in a browser where ANOTHER member is signed in: the address is confirmed, nobody is switched
      return `<p>You are still signed in as ${esc(v.as)}. To use the account of the confirmed address, sign out first.</p>
<div class="links"><a href="/app/">Back to the app</a></div>`;
    case 'logout':
      return `<p>That sign-out link was missing its token.</p>
<form method="get" action="${esc(pageUrl())}"><input type="hidden" name="action" value="logout"><input type="hidden" name="_wpnonce" value="${esc(csrf)}"><button type="submit">Sign out</button></form>
<div class="links"><a href="/app/">Back to the app</a></div>`;
    case '2fa': {
      const rec = v.mode === 'recovery';
      return `${openForm('2fa', v, csrf)}
<input type="hidden" name="mode" value="${rec ? 'recovery' : ''}">
<p>${rec ? 'Enter one of your recovery codes.' : 'Enter the 6-digit code from your authenticator app.'}</p>
${rec ? '<label for="f-code">Recovery code</label><input id="f-code" class="code" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" required autofocus>'
    : '<label for="f-code">Code</label><input id="f-code" class="code" name="code" inputmode="numeric" pattern="[0-9 ]*" autocomplete="one-time-code" maxlength="7" required autofocus>'}
<button type="submit">Sign in</button>
</form>
<div class="links"><a href="${esc(pageUrl(rec ? { action: '2fa' } : { action: '2fa', mode: 'recovery' }))}">${rec ? 'Use the app instead' : 'Use a recovery code'}</a><a href="${esc(pageUrl())}">Start again</a></div>`;
    }
    default:
      return `${providerButtons(v)}
${openForm('login', v, csrf)}
${loginFields(v, { focus: true })}
<button type="submit">Sign in</button>
</form>
<div class="links">
${auth.signupOpen() ? '<a href="/">Create an account</a>' : ''}
<a href="${esc(pageUrl({ action: 'lost' }))}">Forgot your password?</a>
${v.resend ? `<a href="${esc(pageUrl({ action: 'resend' }))}">Resend the verification email</a>` : ''}
</div>`;
  }
}

// mam_auth_render(): the full HTML document for a view.
export function renderPage(view, v, csrf, nonce = '') {
  const title = TITLES[view] || 'Sign in';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
${themeHeadScript('bitpost', DEFAULT_SLOTS, nonce)}
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(title + ' · ' + config.brand)}</title>
<meta name="robots" content="noindex">
${ICON_LINKS}
<style>
${STYLE}
</style>
</head>
<body>
<main class="card">
<p class="brand">${esc(config.brand)}</p>
<h1>${esc(title)}</h1>
${v.error ? `<div class="msg err" role="alert">${esc(v.error)}</div>` : ''}
${v.notice ? `<div class="msg ok" role="status">${esc(v.notice)}</div>` : ''}
${viewBody(view, v, csrf)}
</main>
${insecureScript(nonce)}
</body>
</html>
`;
}

// Send a rendered view (always 200, no-store, like PHP).
function send(reply, view, v, csrf, o = {}) {
  // a form posted from the public welcome wizard gets the wizard back (the account page: part a, or part b once the account exists), message inline
  if (v.from && ['signup', 'check-email'].includes(view)) {
    return reply.code(200).header('Cache-Control', 'no-store, max-age=0').type('text/html; charset=utf-8').send(renderWelcome(v, csrf, { step: 'account', forced: true, part: view === 'check-email' ? 'b' : 'a', email: o.email, link: o.link, away: hooks.first('signupGate', reply.request), nonce: reply.request.cspNonce }));
  }
  return reply.code(200).header('Cache-Control', 'no-store, max-age=0').type('text/html; charset=utf-8').send(renderPage(view, v, csrf, reply.request.cspNonce));
}

// The action switch (mam_login_maybe_render). Returns the reply.
async function handle(req, reply) {
  const isPost = req.method === 'POST';
  const q = { ...(req.query || {}), ...(isPost && req.body && typeof req.body === 'object' ? req.body : {}) };
  const action = str(q.action).toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const redirect = safeRedirect(q.redirect_to);
  const dest = redirect || '/app/';
  const v = { redirect, notice: '', error: '', values: {}, from: q.from === 'welcome' ? 'welcome' : '' };
  const pending = auth.pendingUser(req.cookies?.[auth.PENDING_COOKIE]); // the signup browser's account, while its address is unconfirmed
  const setPending = (uid) => reply.setCookie(auth.PENDING_COOKIE, auth.createPending(uid), { httpOnly: true, sameSite: 'lax', path: '/', secure: config.cookieSecure, maxAge: auth.VERIFY_TTL });
  const clearPending = () => { auth.dropPending(req.cookies?.[auth.PENDING_COOKIE]); reply.clearCookie(auth.PENDING_COOKIE, { path: '/' }); };

  if (action === 'pending') { // the wizard's poll: has THIS browser's pending signup been verified? (JSON; see the node-app skill)
    reply.header('Cache-Control', 'no-store, max-age=0');
    if (!auth.pendingAllowed(req.ip)) return reply.code(429).send({ error: 'Too many requests.' });
    if (req.user || !pending) return { state: 'none' };
    if (!pending.user.verified_at) return { state: 'waiting', email: auth.maskEmail(pending.user.email) };
    clearPending(); // single use: the row goes with the sign-in
    if (twostep.isOn(pending.user)) { startChallenge(reply, pending.user); return { state: 'twostep' }; } // the code page comes next, the page goes there
    destroySession(reply, req.session?.id);
    createSession(reply, pending.user.id, req.headers['user-agent']);
    return { state: 'verified' };
  }
  const session = req.session || anonSession(req, reply);
  if (!session) return tooManyAnon(reply);
  const csrf = session.csrf;
  if (!isPost && !action && OAUTH_ERRORS[str(q.oauth_error)]) v.error = OAUTH_ERRORS[str(q.oauth_error)];
  const go = (view, o) => send(reply, view, v, csrf, o);

  if (isPost && (!safeEqual(q.mam_auth, csrf) || str(q.website) !== '')) {
    v.error = 'That form had expired — please try again.';
    if (action === 'signup') v.from = 'welcome';
    if (v.from && (action === 'resend' || action === 'signup')) return go('signup');
    if (action === '2fa') v.mode = str(q.mode) === 'recovery' ? 'recovery' : '';
    return go(!action || action === 'login' ? 'login' : action);
  }
  switch (action) {
    case 'abandon': // Cancel on the wizard's "Confirm your email" part: this browser stops waiting for the confirmation (the account and its mailed link stay)
      clearPending();
      return reply.redirect('/', 302);
    case 'logout':
      if (safeEqual(q._wpnonce, csrf)) {
        destroySession(reply, session.id);
        return reply.redirect('/', 302); // the public welcome wizard: a signed-out member sees the intro again
      }
      return go('logout');
    case 'verify': {
      const user = auth.verifyEmail(q.uid, str(q.token));
      if (user) {
        provisionSoon(user.id);
        // verifyEmail ended EVERY pending sign-up of the account: only the browser that opens the link is signed in. The sign-up
        // browser's own cookie goes with it.
        if (pending && pending.user.id === user.id) clearPending();
        // Somebody is signed in in this browser: a link must never move them into another account (a stranger mails the confirm link of an account of their own; what the member then writes would land there). The address
        // is confirmed, the session stays as it is.
        if (req.user && req.user.id === user.id) return reply.redirect('/app/', 302);
        if (req.user) { v.notice = 'That email address is confirmed.'; v.as = req.user.email; return go('confirmed'); }
        return completeSignIn(req, reply, user, { redirect: '/app/', sessionId: req.session ? session.id : null });
      }
      v.error = 'That verification link is invalid or has expired. Enter your email below to get a new one.';
      return go('resend');
    }
    case 'resend':
      if (!isPost) return go('resend');
      if (v.from) { // the wizard knows the account by its pending cookie: no address typed again
        if (!pending || pending.user.verified_at) { v.error = 'That sign-up has ended. Sign in, and ask for a new link there.'; return go('signup'); }
        const again = await auth.resend(pending.user.email, req.ip, req);
        if (!again.link) v.notice = 'A new link is on its way.';
        return go('check-email', { email: pending.user.email, link: again.link });
      }
      v.values = { email: str(q.email).trim() };
      v.link = (await auth.resend(str(q.email), req.ip, req)).link; // '' everywhere but on a localhost install without mail (auth.linkOnPage)
      if (!v.link) v.notice = 'If that address has an unverified account, a new link is on its way.';
      return go('check-email');
    case 'signup': {
      if (req.user) return reply.redirect(dest, 302);
      if (!isPost) return reply.redirect('/?step=account', 302); // old links: the account page of the welcome wizard
      v.from = 'welcome'; // the wizard is the only signup form
      if (!auth.signupOpen()) { v.error = 'Signups are closed right now.'; return go('signup'); }
      const email = str(q.email).trim(), name = str(q.name).trim();
      v.values = { email, name };
      if (pw1(q) !== pw2(q)) { v.error = 'The two passwords do not match.'; return go('signup'); } // typed twice (2026-12-16)
      const r = await auth.signup(email, pw1(q), name, req.ip, req);
      if (r.error) { v.error = r.error; return go('signup'); }
      setPending(r.user.id);
      return go('check-email', { email, link: r.link });
    }
    case '2fa': { // the second step: the cookie mam_2fa names the member whose first factor passed
      if (req.user) return reply.redirect(dest, 302);
      v.mode = str(q.mode) === 'recovery' ? 'recovery' : '';
      const cookie = req.cookies?.[twostep.MFA_COOKIE], ch = twostep.challenge(cookie);
      if (!ch || !twostep.challengeAllowed(req.ip)) {
        twostep.dropChallenge(cookie); clearChallengeCookie(reply);
        v.error = 'That sign-in expired. Sign in again.';
        return go('login');
      }
      if (!isPost) return go('2fa');
      const res = twostep.verifyCode(ch.user.id, str(q.code));
      if (res === 'ok') {
        twostep.dropChallenge(cookie); clearChallengeCookie(reply);
        destroySession(reply, session.id);
        createSession(reply, ch.user.id, req.headers['user-agent']);
        return reply.redirect(safeRedirect(ch.redirect) || '/app/', 302);
      }
      if (res === 'locked' || twostep.lockedOut(ch.user.id)) { // too many wrong codes: this sign-in is over
        twostep.dropChallenge(cookie); clearChallengeCookie(reply);
        v.error = 'Too many wrong codes. Wait a few minutes, then sign in again.';
        return go('login');
      }
      v.error = 'That code did not work. Try again.';
      return go('2fa');
    }
    case 'lost':
      if (!isPost) return go('lost');
      await auth.lost(str(q.log).trim(), req.ip);
      v.notice = 'If that account exists, a reset link is on its way to its email address.';
      return go('login');
    case 'rp': {
      const key = str(q.key), login = str(q.login);
      v.values = { key, login };
      const user = auth.checkReset(key, login);
      if (!user) { v.error = 'That reset link is invalid or has expired — request a new one.'; return go('lost'); }
      if (!isPost) return go('rp');
      const bad = auth.passwordProblem(pw1(q), pw2(q));
      if (bad) { v.error = bad; return go('rp'); }
      // one transaction: the new password, and every session, pending sign-up, mailed link and waiting code step of the account ends
      // (an account unverified until now is emptied of what a stranger may have set: auth.js resetPassword)
      if (auth.resetPassword(user, pw1(q))) provisionSoon(user.id);
      v.notice = 'Password updated — sign in with it below.';
      v.values = {};
      return go('login');
    }
    default: {
      if (req.user) return reply.redirect(dest, 302);
      if (!isPost) return go('login');
      const log = str(q.log).trim();
      v.values = { log };
      if (auth.throttleLocked(req.ip)) { v.error = 'Too many attempts — wait a few minutes and try again.'; return go('login'); }
      const r = auth.authenticate(log, str(q.pwd));
      if (r.error) {
        auth.throttleFail(req.ip);
        v.error = r.error;
        v.resend = !!r.unverified;
        return go('login');
      }
      auth.throttleClear(req.ip);
      return completeSignIn(req, reply, r.user, { redirect, sessionId: session.id });
    }
  }
}

// Fastify plugin: GET and POST /login/.
export async function loginPage(app) {
  app.get('/login/', handle);
  app.post('/login/', handle);
}
