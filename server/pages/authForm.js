// authForm.js: the pieces the stand-alone /login/ page and the public welcome wizard share, so the two never drift:
// escaping, the same-origin redirect check, the form opener (action, redirect_to, csrf, honeypot, wizard origin) and the field sets.
import { config } from '../lib/config.js';
import { nonceAttr } from '../lib/csp.js';
import * as auth from '../lib/auth.js';
import { providersOn, LABELS } from '../lib/oauth.js';
import { THEMES } from '../lib/themes.js';
import { MARKS } from './oauthMarks.js';

// esc_html()/esc_attr()
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const str = (v) => (typeof v === 'string' ? v : '');
// The page opened over plain http on anything but localhost (2026-12-21): nobody types a password into it. The script, run at
// the end of the body, replaces the card's content with the reason (the same words as the app's own card, app.js top). It checks what
// the BROWSER says (isSecureContext), so a proxy that hides the scheme cannot fool it. Nothing happens on https or localhost.
export const insecureScript = (nonce = '') => `<script${nonceAttr(nonce)}>(function(){if(window.isSecureContext!==false)return;var m=document.querySelector('main')||document.body;m.textContent='';var h=document.createElement('h1');h.textContent='This address is not secure';var p=document.createElement('p');p.textContent='This page was opened over http. Open it with an address that starts with https://, or ask whoever runs this site for the right address.';m.appendChild(h);m.appendChild(p);if(location.protocol==='http:'&&location.hostname.indexOf('.')!==-1&&!/^[0-9.]+$/.test(location.hostname)){var a=document.createElement('a');a.href='https://'+location.host.replace(/:\\d+$/,'')+location.pathname;a.textContent='Try '+a.href;m.appendChild(a);}})();</script>`;

// wp_validate_redirect(): same-origin only. Returns '' for anything else. Browsers strip tabs / newlines from a URL, so "/\t/evil.com"
// would become "//evil.com": any control character or backslash is refused, then the WHATWG parse must land on our own origin.
export function safeRedirect(r) {
  r = str(r).trim();
  if (!r || /[\x00-\x1f\x7f\\]/.test(r)) return '';
  if (!(/^\/(?!\/)/.test(r) || r === config.baseUrl || r.startsWith(config.baseUrl + '/'))) return '';
  try { return new URL(r, config.baseUrl).origin === new URL(config.baseUrl).origin ? r : ''; } catch { return ''; }
}

// mam_login_page_url()
export function pageUrl(params = {}) {
  const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v));
  return auth.loginUrl(clean).replace(config.baseUrl, '');
}

// The <form> opener: action, redirect_to, csrf (`mam_auth`) and the honeypot. v.from = 'welcome' marks a form posted from the public
// welcome wizard: the POST handler (pages/login.js) then answers a failure with the wizard on its account step, not the stand-alone page.
export function openForm(action, v, csrf) {
  return `<form method="post" action="${esc(pageUrl())}" autocomplete="on">`
    + `<input type="hidden" name="action" value="${esc(action)}">`
    + (v.redirect ? `<input type="hidden" name="redirect_to" value="${esc(v.redirect)}">` : '')
    + (v.from ? `<input type="hidden" name="from" value="${esc(v.from)}">` : '')
    + `<input type="hidden" name="mam_auth" value="${esc(csrf)}">`
    + '<input class="hp" type="text" name="website" tabindex="-1" autocomplete="off" aria-hidden="true">';
}

// The signup fields (the one definition of them). o.p = id prefix, o.focus = autofocus the email.
export function signupFields(v, o = {}) {
  const p = o.p || 'f', val = (k) => esc(v.values?.[k]);
  return `<label for="${p}-name">Name (optional)</label><input id="${p}-name" name="name" value="${val('name')}" autocomplete="name">
<label for="${p}-email">Email</label><input id="${p}-email" type="email" name="email" value="${val('email')}" autocomplete="email" required${o.focus ? ' autofocus' : ''}>
<label for="${p}-password">Password (8+ characters)</label><input id="${p}-password" type="password" name="password" autocomplete="new-password" minlength="8" required>
<label for="${p}-password-confirm">Confirm password</label><input id="${p}-password-confirm" type="password" name="password_confirmation" autocomplete="new-password" minlength="8" required>`; // the names password managers know (Proton Pass left a field called pwd2 empty, 2026-12-16); login.js reads these and the old pwd / pwd2
}

// The sign-in fields.
export function loginFields(v, o = {}) {
  const p = o.p || 'f', val = (k) => esc(v.values?.[k]);
  return `<label for="${p}-log">Email or username</label><input id="${p}-log" name="log" value="${val('log')}" autocomplete="username" required${o.focus ? ' autofocus' : ''}>
<label for="${p}-pwd">Password</label><input id="${p}-pwd" type="password" name="pwd" autocomplete="current-password" required>`;
}

// "Continue with Google" / "Continue with Apple" (each only when configured) and a thin "or" divider: plain links to the start routes, above the
// email form of the login page and of the wizard's account page. '' when no provider is configured. The CSS is OA_STYLE (both hosts add it).
// The two buttons follow the providers' published button rules (owner 2026-12-23; the points and the links: docs/design/sign-in.md "The buttons").
// Do not restyle them with the page's own colours, fonts or sizes, and do not touch the marks (oauthMarks.js, generated from their artwork).
export function providerButtons(v = {}) {
  const on = providersOn();
  if (!on.length) return '';
  const q = v.redirect ? `?redirect_to=${encodeURIComponent(v.redirect)}` : '';
  return `<div class="oa">${on.map((p) => `<a class="oa-btn oa-${p}" href="/login/oauth/${p}/start${esc(q)}">${MARKS[p]}<span>Continue with ${LABELS[p]}</span></a>`).join('')}</div>
<div class="oa-or" role="separator"><span>or</span></div>`;
}
// Both buttons: 40px high, the full width of the form, mark and title centred as one group, the same white fill in every theme (so
// the two weigh the same next to each other, on a light page and on a dark one).
// Google ("Light" button): fill #FFFFFF, 1px inside stroke #747775, title #1F1F1F Google Sans Medium 14/20 (Roboto, then Arial, where
// Google Sans is not installed: the pages load no font), the "G" 20px, 12px before it, 10px after it, 12px after the title.
// Apple ("white" button; "white with outline" on a light theme, where a white fill alone has no edge): mark and title black, the
// system font at 43% of the button's height, the logo file as high as the button (its own padding is the distance to the title).
const LIGHT = Object.entries(THEMES).filter(([, th]) => th.mode === 'light').map(([id]) => `html[data-bp-theme="${id}"] .oa-apple`).join(',');
export const OA_STYLE = `.oa{display:flex;flex-direction:column;gap:8px}
.oa-btn,.oa-btn:hover{text-decoration:none}
.oa-btn{display:flex;align-items:center;justify-content:center;box-sizing:border-box;width:100%;min-width:140px;height:40px;border-radius:4px;background:#fff;white-space:nowrap;-webkit-font-smoothing:antialiased}
.oa-btn svg{flex:none;display:block}
.oa-btn:hover{box-shadow:0 1px 2px 0 rgba(60,64,67,.3),0 1px 3px 1px rgba(60,64,67,.15)}
.oa-btn:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.oa-google{padding:0 12px;gap:10px;border:1px solid #747775;color:#1f1f1f;font:500 14px/20px "Google Sans",Roboto,Arial,sans-serif}
.oa-google svg{width:20px;height:20px}
.oa-apple{padding:0 12px 0 4px;color:#000;font:500 17px/1 -apple-system,BlinkMacSystemFont,"SF Pro Text","Helvetica Neue",Helvetica,Arial,sans-serif}
.oa-apple svg{height:40px;width:auto;aspect-ratio:31/44}
${LIGHT ? `${LIGHT}{box-shadow:inset 0 0 0 1px #000}\n` : ''}.oa-or{display:flex;align-items:center;gap:12px;margin:16px 0 4px;color:var(--ink-dim);font-size:13px}
.oa-or::before,.oa-or::after{content:"";flex:1;height:1px;background:var(--line)}`;
