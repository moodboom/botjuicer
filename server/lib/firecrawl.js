// firecrawl.js: the member's OWN Firecrawl account (firecrawl.dev), as the app sees it (docs/design/tooling.md, "Firecrawl (member's own key)").
// The key lives only in the member's workspace (~/.config/mam/firecrawl.json, written by sandbox/bin/mam-firecrawl); this module asks the
// running sandbox and keeps nothing: no table, no kv, no log line. The key is only ever handed on (firecrawlSetup) and never comes back.
import { exec } from './exec.js';
import { ApiError } from './posts.js';

// the tool's one JSON line (the last line of the output that parses to an object)
const answer = (out) => { for (let i = out.length - 1; i >= 0; i--) { try { const j = JSON.parse(out[i]); if (j && typeof j === 'object' && !Array.isArray(j)) return j; } catch { /* not that line */ } } return null; };
const str = (v, max = 300) => (typeof v === 'string' ? v.slice(0, max) : '');
const shape = (j) => ({ configured: !!j?.configured, mode: j?.configured && (j.mode === 'key' || j.mode === 'account') ? j.mode : '', pending: !j?.configured && !!j?.pending,
  hint: str(j?.hint, 40), credits: Number.isInteger(j?.credits) ? j.credits : null });
const UNAVAILABLE = 'Web search is not available in your workspace yet. Restart the workspace and try again.';

// -> { configured, mode, pending, hint, credits }. Throws the exec channel's ApiError when the workspace is not running.
export async function firecrawlStatus(uid) {
  const j = answer((await exec('mam-firecrawl status --json 2>/dev/null', uid, 20)).out);
  if (!j) throw new ApiError(503, 'bp_firecrawl_unavailable', UNAVAILABLE);
  return shape(j);
}

// Hand the key to the tool in the member's sandbox: it checks it with Firecrawl first and saves only when that worked. 422 with the reason.
// base64 keeps every character out of the shell. -> { configured, hint, credits, warning? }
export async function firecrawlSetup(uid, key) {
  const b64 = Buffer.from(JSON.stringify({ key })).toString('base64');
  const j = answer((await exec(`printf %s '${b64}' | base64 -d | mam-firecrawl setup --json-stdin 2>/dev/null`, uid, 300)).out);
  if (!j) throw new ApiError(503, 'bp_firecrawl_unavailable', UNAVAILABLE);
  if (!j.ok) throw new ApiError(422, 'bp_firecrawl_refused', str(j.error) || 'Firecrawl refused that key.');
  const r = shape({ ...j, configured: true });
  return j.warning ? { ...r, warning: str(j.warning) } : r;
}
export async function firecrawlForget(uid) {
  await exec('mam-firecrawl forget >/dev/null 2>&1', uid, 45);
  return { configured: false, mode: '', pending: false, hint: '', credits: null };
}

// The member path: Firecrawl's hosted MCP server with a sign-in (no key). The authorize URL and the pasted redirect only pass through here:
// nothing stored, nothing logged. The redirect goes base64 over exec like the key.
// -> { url } to sign in at, or { configured: true, mode } when it is already connected. 422 with the helper's words.
export async function firecrawlLoginStart(uid) {
  const j = answer((await exec('mam-firecrawl login-start --json 2>/dev/null', uid, 60)).out);
  if (!j) throw new ApiError(503, 'bp_firecrawl_unavailable', UNAVAILABLE);
  if (!j.ok) throw new ApiError(422, 'bp_firecrawl_refused', str(j.error) || 'The sign-in could not be started.');
  if (j.configured) return { configured: true, mode: j.mode === 'key' ? 'key' : 'account' };
  const url = str(j.url, 4000);
  if (!/^https:\/\//.test(url)) throw new ApiError(422, 'bp_firecrawl_refused', 'The sign-in page did not show up.');
  return { url };
}
export async function firecrawlLoginFinish(uid, redirect) {
  const b64 = Buffer.from(JSON.stringify({ redirect })).toString('base64');
  const j = answer((await exec(`printf %s '${b64}' | base64 -d | mam-firecrawl login-finish --json-stdin 2>/dev/null`, uid, 90)).out);
  if (!j) throw new ApiError(503, 'bp_firecrawl_unavailable', UNAVAILABLE);
  if (!j.ok) throw new ApiError(422, 'bp_firecrawl_refused', str(j.error, 700) || 'Firecrawl did not accept that sign-in.');
  return shape({ configured: true, mode: 'account' });
}
export async function firecrawlLoginCancel(uid) {
  await exec('mam-firecrawl login-cancel >/dev/null 2>&1', uid, 20);
  return { cancelled: true };
}
