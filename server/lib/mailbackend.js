// mailbackend.js: where the mail gateway hands an accepted message (docs/design/tooling.md section 4). MAM_MAIL_BACKEND:
//   smtp       an SMTP URL (MAM_MAIL_SMTP_URL, else the app's own MAM_SMTP_URL). From = MAM_MAIL_GW_FROM (else MAM_MAIL_FROM): fixed
//              here, a member never sets it. A module may add headers to every send (the `mailHeaders` hook, lib/modules.js).
//   <other>    a backend a module supplies (the `mailBackend` hook): asked by name; nobody answers = disabled, "unknown".
//   none       disabled: /health says so, sends are 503.
// Each backend is { name, enabled, why?, adminOnly?, send(mail, ctx) -> {via, messageId}, probe() -> {reachable, error?} }. adminOnly: only a
// member with the `admin` permission may send through it (lib/mailpolicy.js). `deps` injects nodemailer (and whatever a module's backend takes) for tests.
import nodemailer from 'nodemailer';
import { hooks } from './modules.js';

export function createBackend(e = process.env, deps = {}) {
  const kind = (e.MAM_MAIL_BACKEND || 'none').trim();
  if (kind === 'smtp') {
    const url = e.MAM_MAIL_SMTP_URL || e.MAM_SMTP_URL || '';
    if (!url) return { name: 'smtp', enabled: false, why: 'MAM_MAIL_BACKEND=smtp needs MAM_MAIL_SMTP_URL (or MAM_SMTP_URL)', send: async () => { throw new Error('no SMTP URL'); }, probe: async () => ({ reachable: false, error: 'no SMTP URL' }) };
    const from = e.MAM_MAIL_GW_FROM || e.MAM_MAIL_FROM || 'botjuicer <noreply@localhost>';
    const tr = (deps.nodemailer || nodemailer).createTransport(url);
    return {
      name: 'smtp', enabled: true,
      async send(mail, ctx = {}) { const h = hooks.first('mailHeaders', e, ctx); const i = await tr.sendMail({ ...mail, from, ...(h ? { headers: h } : {}) }); return { via: 'smtp', messageId: i.messageId || null }; }, // mailHeaders: a module's headers for this send
      async probe() { try { await tr.verify(); return { reachable: true }; } catch (x) { return { reachable: false, error: String(x.message).slice(0, 200) }; } },
    };
  }
  const b = kind === 'none' ? null : hooks.first('mailBackend', kind, e, deps); // a backend a module supplies
  if (b) return b;
  return { name: 'none', enabled: false, why: kind === 'none' ? 'MAM_MAIL_BACKEND is none' : `unknown MAM_MAIL_BACKEND ${kind}`, send: async () => { throw new Error('mail gateway disabled'); }, probe: async () => ({ reachable: false, error: 'disabled' }) };
}
