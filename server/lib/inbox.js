// inbox.js: the member's OWN mail account, as the app sees it (docs/design/email.md). The account (address, server, password) lives only
// in the member's workspace (~/.config/mam/inbox.json, written by sandbox/bin/mam-inbox); this module asks the running sandbox and
// keeps nothing: no table, no kv, no log line. The password is only ever handed on (inboxSetup) and never comes back.
import { exec } from './exec.js';
import { ApiError } from './posts.js';

// the tool's one JSON line (the last line of the output that parses to an object)
const answer = (out) => { for (let i = out.length - 1; i >= 0; i--) { try { const j = JSON.parse(out[i]); if (j && typeof j === 'object' && !Array.isArray(j)) return j; } catch { /* not that line */ } } return null; };
const str = (v, max = 300) => (typeof v === 'string' ? v.slice(0, max) : '');
const shape = (j) => ({ configured: !!j?.configured, address: str(j?.address), host: str(j?.host), via: str(j?.via) });

// -> { configured, address, host, via }. Throws the exec channel's ApiError when the workspace is not running.
export async function inboxStatus(uid) {
  const j = answer((await exec('mam-inbox status --json 2>/dev/null', uid, 15)).out);
  if (!j) throw new ApiError(503, 'bp_inbox_unavailable', 'Email is not available in your workspace yet. Restart the workspace and try again.');
  return shape(j);
}
// Best effort for the generated context: the status, or null when it cannot be read now.
export const inboxStatusOrNull = (uid) => inboxStatus(uid).catch(() => null);

// Hand the account to the tool in the member's sandbox: it logs in first and saves only when that worked. 422 with the tool's reason.
// `fields` = { address, password, host?, port?, security?, user?, via? }; base64 keeps every character out of the shell.
export async function inboxSetup(uid, fields) {
  const b64 = Buffer.from(JSON.stringify(fields)).toString('base64');
  const j = answer((await exec(`printf %s '${b64}' | base64 -d | mam-inbox setup --json-stdin 2>/dev/null`, uid, 60)).out);
  if (!j) throw new ApiError(503, 'bp_inbox_unavailable', 'Email is not available in your workspace yet. Restart the workspace and try again.');
  if (!j.ok) throw new ApiError(422, 'bp_inbox_refused', str(j.error) || 'The mail server refused that account.');
  return { configured: true, address: str(j.address), host: str(j.host), via: str(j.via) };
}
export async function inboxForget(uid) {
  await exec('mam-inbox forget >/dev/null 2>&1', uid, 15);
  return { configured: false, address: '', host: '', via: '' };
}
