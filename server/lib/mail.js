// mail.js: ACCOUNT mail only (registration verify + forgot-password; nothing else is ever sent through this module).
//
// MAM_ACCOUNT_MAIL picks the backend:
//   smtp        (default) nodemailer via MAM_SMTP_URL; with no URL the full link goes to stdout as "MAIL-LINK: <url>" (dev). With
//               NOTHING set (no MAM_ACCOUNT_MAIL, no URL) on a localhost base address the sign-up page shows the link too (auth.js linkOnPage).
//   http-relay  a deploy that cannot send by itself: POST MAM_ACCOUNT_RELAY_URL with Authorization: Bearer MAM_ACCOUNT_RELAY_TOKEN and
//               {to, kind, link}; the receiving deploy builds the text itself from accountMail(), so a caller never supplies one.
//   <other>     a backend a module supplies, asked by name (the `mailBackend` hook, lib/modules.js); nobody answers = the send fails.
// Every backend sends the text of accountMail(kind, link): the two fixed templates live here and nowhere else.
import nodemailer from 'nodemailer';
import { config } from './config.js';
import { hooks } from './modules.js';

export const KINDS = ['verify', 'reset'];

// The one place the two account mails are written. -> {subject, text}, or null for an unknown kind.
export function accountMail(kind, link, name) {
  const site = name || config.brand; // the deploy's own name (MAM_BRAND); a relaying deploy passes the name ITS config gives the link's site
  if (kind === 'verify') {
    return { subject: `[${site}] Confirm your email`,
      text: `Confirm your email address to finish creating your ${site} account:\n\n${link}\n\n`
        + 'The link is good for two days. If you did not sign up, ignore this mail; nothing happens without the click.\n' };
  }
  if (kind === 'reset') {
    return { subject: `[${site}] Reset your password`,
      text: `Someone asked to reset the password for your ${site} account.\n\n`
        + `If that was you, choose a new password here:\n\n${link}\n\nIf not, ignore this mail; your password stays as it is.\n` };
  }
  return null;
}

let transport = null; // built lazily from MAM_SMTP_URL

// Has the operator set up account mail in any way? No = neither MAM_ACCOUNT_MAIL nor MAM_SMTP_URL is set: nothing about mail was
// decided, and a link only reaches the log. (MAM_ACCOUNT_MAIL=smtp without a URL IS a decision: links in the log, as before.)
export const mailConfigured = (env = process.env) => String(env.MAM_ACCOUNT_MAIL || '').trim() !== '' || !!config.smtpUrl;

// Send one account mail of `kind` ('verify' | 'reset') with `link`. Never throws: returns true/false. `deps` injects nodemailer / fetch / env (and whatever a module's backend takes) for tests.
export async function sendMail(to, kind, link, deps = {}) {
  const mail = accountMail(kind, link, deps.site);
  if (!mail) { console.error(`mail refused: unknown kind ${JSON.stringify(String(kind).slice(0, 20))} (only verify and reset are sent here)`); return false; }
  const env = deps.env || process.env;
  const mode = String(env.MAM_ACCOUNT_MAIL || 'smtp').trim();
  try {
    if (mode === 'http-relay') {
      const url = env.MAM_ACCOUNT_RELAY_URL || '', token = env.MAM_ACCOUNT_RELAY_TOKEN || '';
      if (!url || !token) { console.error('mail failed: MAM_ACCOUNT_MAIL=http-relay needs MAM_ACCOUNT_RELAY_URL and MAM_ACCOUNT_RELAY_TOKEN'); return false; }
      const r = await (deps.fetch || fetch)(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ to, kind, link }), signal: AbortSignal.timeout(10000) });
      if (!r.ok) { console.error(`mail failed: relay answered ${r.status}`); return false; }
      return true;
    }
    if (mode !== 'smtp') { // a backend a module supplies
      const b = hooks.first('mailBackend', mode, env, deps);
      if (!b) { console.error(`mail failed: unknown MAM_ACCOUNT_MAIL ${mode.slice(0, 20)}`); return false; }
      if (!b.enabled) { console.error(`mail failed: ${b.why}`); return false; }
      await b.send({ to: [to], subject: mail.subject, text: mail.text });
      return true;
    }
    if (!config.smtpUrl) { console.log(`MAIL-LINK: ${link}`); return true; }
    transport ||= (deps.nodemailer || nodemailer).createTransport(config.smtpUrl);
    await transport.sendMail({ from: config.mailFrom, to, subject: mail.subject, text: mail.text });
    return true;
  } catch (e) {
    console.error('mail failed:', e.message);
    return false;
  }
}
