// inbox.js (routes): the member's own mail account for the project Email setting (docs/design/email.md; the logic is lib/inbox.js and
// sandbox/bin/mam-inbox). Session + CSRF like every /api/bp/v1 write.
//   GET  inbox/account                                                    -> { ok, configured, address, host, via }
//   POST inbox/account { address, password, host?, port?, security?, via? } -> the same; 422 with the mail server's / tool's reason
//   POST inbox/forget                                                     -> { ok, configured: false }
// The password is passed straight to the member's sandbox and is never stored, logged or returned here.
import { ApiError } from '../lib/posts.js';
import { inboxForget, inboxSetup, inboxStatus } from '../lib/inbox.js';
import { deliverContext, listRegistry } from '../lib/registry.js';

const SECURITY = ['ssl', 'starttls', 'plain'];
const text = (v, max) => { const s = typeof v === 'string' ? v.trim() : ''; return s.length <= max ? s : ''; };

// every project of the member's that has Email on takes the new account line (best effort, not awaited by the reply)
const redeliver = (uid, mail) => { (async () => { for (const p of listRegistry(uid).filter((r) => r.email)) await deliverContext(uid, p.full_path, mail).catch(() => false); })().catch(() => {}); };

const getAccount = async (req) => ({ ok: true, ...(await inboxStatus(req.user.id)) });

async function postAccount(req) {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const address = text(b.address, 254), password = typeof b.password === 'string' && b.password.length <= 512 ? b.password : '';
  if (!address || !password) throw new ApiError(400, 'bp_bad', 'The mail address and its password are required.');
  const fields = { address, password };
  const host = text(b.host, 253), via = text(b.via, 64), security = text(b.security, 10);
  if (host) fields.host = host;
  if (via) fields.via = via;
  if (security) { if (!SECURITY.includes(security)) throw new ApiError(400, 'bp_bad', 'security is ssl, starttls or plain.'); fields.security = security; }
  if (b.port !== undefined && b.port !== '' && b.port !== null) {
    const port = Number(b.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ApiError(400, 'bp_bad', 'The port is a number from 1 to 65535.');
    fields.port = port;
  }
  const mail = await inboxSetup(req.user.id, fields);
  redeliver(req.user.id, mail);
  return { ok: true, ...mail };
}

async function postForget(req) {
  const mail = await inboxForget(req.user.id);
  redeliver(req.user.id, mail);
  return { ok: true, ...mail };
}

export async function inboxRoutes(app) {
  app.get('/inbox/account', getAccount);
  app.post('/inbox/account', postAccount);
  app.post('/inbox/forget', postForget);
}
