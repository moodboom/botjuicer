// ready.js: is this member set up? ONE answer for every surface (the API gate, the terminal gate, the chat socket, wizard/done), so
// the server refuses what the screens already refuse (the first-run wizard, the no-close two-step modal, the Reconnect Claude page).
// Until 2026-12-05 two-step and the plan gate were enforced in the screens and at wizard/done only: a hand-made client skipped both.
//   - two-step: MAM_TWOSTEP_REQUIRED and no confirmed authenticator        -> bp_2fa_required
//   - billing:  MAM_STRIPE_SECRET_KEY + MAM_STRIPE_PRICE set, member not exempt, no trialing / active / past_due subscription -> bp_billing_required (checked LAST)
//   - Claude:   member-login mode with MAM_CLAUDE_PLANS set, and the member's own Claude login is missing (never seen, signed out, a
//               sign-out not yet carried into the sandbox) or on a plan the site does not admit -> bp_claude_plan.
//               Not asked of a member a module answers `claudeOptional` for (docs/modules.md).
//               A plan that could not be READ (kv absent while signed in) does not block: a failed read never locks a member out.
// Both are answered with 422, never 403: the SPA treats a repeated 403 as a lost session and goes to the login page.
import { config } from './config.js';
import { get, getUserKv } from './db.js';
import { ApiError } from './posts.js';
import { memberMode } from './chatd.js';
import { claudeLogoutPending } from './claudeLogout.js';
import { hooks } from './modules.js';
import { isAdmin } from './perms.js';
import { LOGIN_PROJECT, SANDBOX_HOST, sessionFor } from './sandbox.js';

export const twostepMissing = (user) => config.twostepRequired && !(user.totp_secret && user.totp_confirmed_at);

export function claudeMissing(uid) {
  if (!memberMode() || !config.claudePlans.length) return false;
  if (hooks.first('claudeOptional', uid)) return false; // a module says the Claude step is not asked of this member
  const p = getUserKv(uid, '_mam_claude_plan', null);
  if (p && p.ok === false) return true;
  if (claudeLogoutPending(uid)) return true;
  return getUserKv(uid, '_mam_claude_login', null)?.logged_in !== true;
}

// Does the member still have to SIGN IN to Claude in their workspace (member-login mode)? Not connected as far as the server has seen
// (kv `_mam_claude_login`, kept by GET claw/sandbox/claude and by the sweep's own check), a sign-out not carried out yet, or signed out
// by the plan gate. Unlike claudeMissing this does not depend on MAM_CLAUDE_PLANS: it is the ONE condition under which a member who is
// not set up may open the sign-in terminal (that terminal runs only Claude Code's own sign-in and is never a session;
// this gate stays as a second line: it is let through only while there is a login to do, and not again once there is one). A member the Claude step is not
// asked of (`claudeOptional`) has no login to do before they are set up.
export function claudeLoginNeeded(uid) {
  if (!memberMode()) return false;
  if (hooks.first('claudeOptional', uid)) return false;
  if (claudeLogoutPending(uid)) return true;
  const p = getUserKv(uid, '_mam_claude_plan', null);
  if (config.claudePlans.length && p && p.ok === false) return true;
  return getUserKv(uid, '_mam_claude_login', null)?.logged_in !== true;
}

// Not set up for a reason that is NOT the Claude login: mandatory two-step missing, or a module's gate (no subscription, a lapsed one).
// The sweep stops such a member's running workspace (lib/sweep.js); a member who only has to reconnect Claude is not "gated".
export const gated = (user) => !!user && (twostepMissing(user) || !!hooks.first('notReady', user));
export function gatedUid(uid) {
  const u = get('SELECT * FROM users WHERE id = :uid', { uid: Number(uid) });
  return !!u && gated(u);
}

// null = set up; else { code, message } of the first thing missing (two-step first: the order wizard/done always answered in is kept there).
export function notReady(user) {
  if (twostepMissing(user)) return { code: 'bp_2fa_required', message: 'Set up two-step sign-in first.' };
  if (claudeMissing(user.id)) return { code: 'bp_claude_plan', message: config.claudePlans.includes('max') ? 'A Claude Max subscription is required: sign in with Claude first.' : 'Sign in with Claude first.' };
  return hooks.first('notReady', user) || null; // the modules' own gates, in their order (billing answers bp_billing_required, LAST: no card is asked of somebody the Claude plan check would refuse)
}

// A sign-up that never got through set-up and holds nothing: the first-run wizard's Cancel may REMOVE such an account (routes/account.js
// `account/cancel-signup`, 2026-12-16). Deliberately narrow, because the same wizard also comes up for an existing member who is
// asked for two-step or whose plan check fails: not set up, not an admin, no card ever added (from the card on the way out is
// Settings, Delete account: `account/delete`), and no task, note or journal day of their own. Anybody else's Cancel only signs out.
export function freshSignup(user) {
  if (!user || isAdmin(user) || !notReady(user) || hooks.first('signupHolds', user.id)) return false; // signupHolds: a module holds something of theirs (a card was added)
  return !get('SELECT 1 AS x FROM posts WHERE user_id = :id LIMIT 1', { id: user.id });
}

// The same answer for the routes the member's SANDBOX calls with its own token instead of a cookie session (mam-schedule, media, Amazon,
// the chat's MCP todo tools, the Connect-a-computer dial; mailgw.js does the same by hand): they refuse a member who is not set up, so the
// sign-in terminal cannot be used as a way round the gate. null = go on (or an unknown uid: the credential check already said no);
// readyError = the ApiError to hand to Fastify's `done`/`throw`, 422 with the same {code, message} as the API gate.
export function notReadyUid(uid) {
  const u = get('SELECT * FROM users WHERE id = :uid', { uid: Number(uid) });
  return u ? notReady(u) : null;
}
export function readyError(uid) {
  const why = notReadyUid(uid);
  return why ? new ApiError(422, why.code, why.message) : null;
}

// What a member who is NOT set up may still call under /api/bp/v1: exactly what setting up needs (the two-step set-up, the Claude
// sign-in panel and its sandbox polls, wizard/done) plus the page shell's own status polls. Everything else is refused.
const SETUP = new Set(['app-version', 'recents', 'tz', 'wizard/done', 'account/security', 'account/2fa/start', 'account/2fa/confirm', 'account/cancel-signup', 'account/delete', 'account/delete/undo',
  'claw/sandbox', 'claw/sandbox/claude', 'claw/sandbox/claude/sessions', 'claw/sandbox/claude/logout', 'claw/sandbox/attention', 'claw/sandbox/updating']);
export function setupRoute(path, body, user) {
  if (SETUP.has(path) || hooks.all('setupPaths').some((l) => Array.isArray(l) && l.includes(path))) return true; // + the modules' own set-up routes (the card page)
  // the sign-in terminal: claw/start for the claude-login pseudo-project in the member's own sandbox, nothing else, and ONLY while the
  // Claude login is still to do: a member who is connected and lacks two-step or the card has no use for it
  return path === 'claw/start' && !!body && typeof body === 'object' && body.project === LOGIN_PROJECT && body.host === SANDBOX_HOST
    && Object.keys(body).every((k) => k === 'project' || k === 'host') && !!user && claudeLoginNeeded(user.id);
}

// The terminal gate for a member who is not set up: only the sign-in terminal. `uri` = the original request URI the edge forwards
// (/claw/ws?arg=<host>&arg=<session>&arg=<cwd>...). ttyd's own page assets and its `token` fetch carry no ?arg= and are let through
// (they open nothing); the websocket, and anything that names a session, must name the claude-login session EXACTLY as the page
// opens it (app/claude.js -> clawUrl): arg0 the sandbox, arg1 the sign-in session, arg2 its own folder, arg3 `-` (no model), arg4
// `start-<id>`; no other folder, no model, no conversation to resume (claw-attach takes all three from the caller). And, with
// `user` given, only while that member still has a Claude login to do (claudeLoginNeeded).
export function loginTerminalOnly(uri, user) {
  const s = String(uri || ''), q = s.indexOf('?');
  const path = q === -1 ? s : s.slice(0, q), args = [];
  for (const kv of q === -1 ? [] : s.slice(q + 1).split('&')) {
    if (!kv.startsWith('arg=')) continue;
    try { args.push(decodeURIComponent(kv.slice(4).replace(/\+/g, ' '))); } catch { return false; }
  }
  const ws = /\/ws\/?$/.test(path);
  if (!args.length) return !ws;
  const s0 = sessionFor(LOGIN_PROJECT);
  if (args[0] !== SANDBOX_HOST || args[1] !== s0.name || args.length > 5) return false;
  if (args.length > 2 ? args[2] !== s0.cwd : ws) return false; // the folder the server itself would start it in; a websocket always names it
  if (args.length > 3 && args[3] !== '-') return false;
  if (args.length > 4 && !/^start(-[a-z0-9]{1,32})?$/.test(args[4])) return false;
  return user === undefined || (!!user && claudeLoginNeeded(user.id));
}
