// welcome.js: the PUBLIC welcome wizard (2026-11-27): what an anonymous visitor gets at `/`. It is ONLY the new-account path:
// Welcome, What it is, Create your account (account form, then "confirm your email" while the page waits for the link). Returning members sign in
// on the stand-alone /login/ page. It looks like the SPA's first-run wizard (the app's real stylesheet, the shared journal-app/dashboard/welcome.js)
// but loads neither app.js nor any BOOT data: the only config it sees is the brand, whether signups are open, the anti-CSRF token and the
// state to open on. The third page is drawn by the shared BPWelcome.account (the in-app wizard draws the same page); this file only supplies
// the part bodies (the signup form, the check-your-email block) in a hidden holder that welcome-page.js hands to it.
// The forms post to the SAME /login/ handlers (pages/login.js) with a hidden `from=welcome`, which routes a failure back here.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from '../lib/config.js';
import { anonSession, tooManyAnon } from '../lib/session.js';
import { cssBundle, scriptJson } from '../lib/spa.js';
import { hooks } from '../lib/modules.js';
import { memberMode } from '../lib/chatd.js';
import { PENDING_COOKIE, pendingUser, pageLink, signupOpen } from '../lib/auth.js';
import { themeCss, themeHeadScript, DEFAULT_SLOTS } from '../lib/themes.js';
import { nonceAttr } from '../lib/csp.js';
import { ICON_LINKS } from '../lib/icons.js';
import { esc, pageUrl, openForm, signupFields, providerButtons, OA_STYLE, insecureScript } from './authForm.js';

const dash = (f) => readFileSync(resolve(config.dashboardDir, f), 'utf8');

const STYLE = `
.wz-corner{position:absolute;top:14px;right:16px;z-index:5;font-size:14px;color:var(--ink-dim);text-decoration:none;padding:4px 8px}
.wz-corner:hover{color:var(--accent)}
.wz-box{max-width:380px;margin:0;padding:0 2px}
.wz-box label{display:block;font-size:13px;color:var(--ink-dim);margin:12px 0 4px}
.wz-box input{font-size:16px}
.wz-box .wz-go{width:100%;margin-top:18px;padding:10px;background:var(--accent);border-color:var(--accent);color:var(--bg);font-weight:600}
.wz-box .wz-go:hover{filter:brightness(1.08)}
.wz-msg{border:1px solid var(--line);border-radius:6px;padding:9px 11px;margin:0 0 14px;font-size:14px;overflow-wrap:anywhere}
.wz-msg.err{border-color:var(--bad);color:var(--bad)}
.wz-msg.ok{border-color:var(--ok);color:var(--ok)}
.wz-box p{margin:0 0 12px;color:var(--ink-dim);font-size:14px}
.wz-box p b{color:var(--ink);font-weight:600;overflow-wrap:anywhere}
.wz-again{background:none;border:none;padding:0;color:var(--accent);font-size:13px;width:auto;cursor:pointer}
.wz-again:hover{text-decoration:underline;border:none}
.hp{position:absolute;left:-9999px;top:-9999px;height:0;width:0;opacity:0}
${OA_STYLE}`;

// The whole document. v = { error, notice, values }; o = { step: welcome|intro|account, part: a|b, email, forced, link }.
// link = the verify link, given only where the page may show it (auth.linkOnPage: a localhost install that cannot send mail).
export function renderWelcome(v, csrf, o = {}) {
  v = { ...v, from: 'welcome' };
  // open: new accounts may be made, OR this browser's own account is waiting for its confirmation (on a fresh install sign-up closes
  // with the first account: its owner still has to see part b)
  const open = signupOpen() || (o.part === 'b' && !!o.email);
  const step = ['welcome', 'intro', 'account'].includes(o.step) ? o.step : 'welcome';
  const part = open && o.part === 'b' && o.email ? 'b' : 'a';
  const email = part === 'b' ? o.email : '';
  const msgs = (on) => (on ? (v.error ? `<div class="wz-msg err" role="alert">${esc(v.error)}</div>` : '') + (v.notice ? `<div class="wz-msg ok" role="status">${esc(v.notice)}</div>` : '') : '');
  const partA = open && part === 'b' ? '' : open ? `<div class="wz-box" id="wz-pa">
${msgs(part === 'a')}${o.away ? `<div class="wz-msg" id="wz-away" role="status">${esc(config.brand)} is available in ${esc(o.away.where)} only for now: you need a card issued there.</div>` : ''}
${providerButtons({})}
${openForm('signup', v, csrf)}
${signupFields(v, { p: 'wz-s' })}
<button type="submit" class="bp-ask-btn wz-go">Create account</button>
</form>
</div>` : `<div class="wz-box" id="wz-closed">
<p>Sign-ups are closed.</p>
<a class="bp-ask-btn wz-go" href="${esc(pageUrl())}" style="display:block;text-align:center;text-decoration:none;box-sizing:border-box">Sign in</a>
</div>`;
  const partB = !open ? '' : part !== 'b' ? '<div class="wz-box" id="wz-pb"></div>' : `<div class="wz-box" id="wz-pb">
${msgs(true)}
${o.link ? `<p>This install has no mail server, so nothing was sent to <b>${esc(email)}</b>.</p>
<a class="bp-ask-btn wz-go" id="wz-confirm" href="${esc(o.link)}" style="display:block;text-align:center;text-decoration:none;box-sizing:border-box">Confirm the address and continue</a>` : `<p>We sent a link to <b>${esc(email)}</b>. Open it to continue.</p>
<p>It can take a minute to arrive. Check your spam folder too.</p>
${openForm('resend', v, csrf)}<button type="submit" class="wz-again">Send it again</button></form>`}
</div>`;
  const cfg = { brand: config.brand, twostepRequired: config.twostepRequired, claudePlans: memberMode() ? config.claudePlans : [], signupOpen: open, step, part, email, memberChat: memberMode(), forced: !!o.forced || step !== 'welcome' };
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
${themeHeadScript('bitpost', DEFAULT_SLOTS, o.nonce)}
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
<title>${esc(config.brand.toUpperCase())}</title>
<meta name="theme-color" content="#14161a">
<meta name="robots" content="noindex">
${ICON_LINKS}
<style>${cssBundle()}</style>
<style>${themeCss()}${STYLE}</style>
<script${nonceAttr(o.nonce)}>try{document.querySelector('meta[name=theme-color]').content=getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()||'#14161a';}catch(e){}</script>
</head>
<body>
<div class="bp-wiz-ov" role="main"><div class="bp-wiz" id="wz">
<a class="wz-corner" id="wz-corner" href="${esc(pageUrl())}">Sign in</a>
<div id="wz-welcome" style="display:none"></div>
<div id="wz-intro" style="display:none"></div>
<div id="wz-parts" style="display:none">
${partA}
${partB}
</div>
<noscript><p class="bp-wiz-note">This page needs JavaScript. <a href="${esc(pageUrl())}">Sign in</a></p></noscript>
</div></div>
<script${nonceAttr(o.nonce)}>window.BP_WELCOME = ${scriptJson(cfg)};</script>
<script${nonceAttr(o.nonce)}>${dash('mascot.js')}</script>
<script${nonceAttr(o.nonce)}>${dash('welcome.js')}</script>
<script${nonceAttr(o.nonce)}>${dash('welcome-page.js')}</script>
${insecureScript(o.nonce)}
</body>
</html>
`;
}

// GET / for an anonymous visitor (routes/boot.js): a session for the anti-CSRF token, then the wizard. A browser that still holds a live
// pending-signup cookie (an account created here, not yet confirmed) gets the page on its "confirm your email" part.
export function sendWelcome(req, reply) {
  const q = req.query || {};
  const session = req.session || anonSession(req, reply);
  if (!session) return tooManyAnon(reply);
  const o = { step: q.step === 'account' ? 'account' : q.step === 'intro' ? 'intro' : 'welcome' };
  const p = pendingUser(req.cookies?.[PENDING_COOKIE]);
  if (p && !p.user.verified_at) { o.step = 'account'; o.part = 'b'; o.email = p.user.email; o.link = pageLink(p.user, req); }
  return reply.code(200).header('Cache-Control', 'no-store, max-age=0').type('text/html; charset=utf-8').send(renderWelcome({ notice: '', error: '', values: {} }, session.csrf, { ...o, away: hooks.first('signupGate', req), forced: o.step !== 'welcome', nonce: req.cspNonce }));
}
