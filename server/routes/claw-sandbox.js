// claw-sandbox.js (routes): the member's sandbox - status, stop, the idle sweep trigger - and the REST authz probe.
// Replaces bp_route_claw_sandbox / _sandbox_stop / bp_route_claw_authz in includes/claw.php.
import { ApiError } from '../lib/posts.js';
import { SANDBOX_HOST, configured, describe, ensure, isUpdating, stop } from '../lib/sandbox.js';
import { getUserKv, setUserKv } from '../lib/db.js';
import { bustLive, closeLoginSession, restoreHibernated } from '../lib/clawLive.js';
import { sweep, touchSeen } from '../lib/sweep.js';
import { bridgeGate, sandboxGate } from './projects.js';
import { memberMode } from '../lib/chatd.js';
import { config } from '../lib/config.js';
import { projectBridge } from '../lib/bridge.js';
import { limitsOf } from '../lib/tiers.js';
import { toolsOf } from '../lib/tools.js';
import { chatdStatus, chatdAttention } from '../chat/remote.js';
import { hooks } from '../lib/modules.js';
import { claudeLogoutPending, claudeSessions, flushClaudeLogout, requestClaudeLogout } from '../lib/claudeLogout.js';
import { gated } from '../lib/ready.js';

// bp_route_claw_sandbox(): GET -> { configured, status, address, id, host, reason, session, tier[, hibernated] }.
// tools = the effective managed tools' names (lib/tools.js).
// tier = the effective limits {name, memory, cpus, pids, storage (bytes; XFS homes mode only), maxSessions, unlimited[]}; 0 = no limit.
async function sandbox(req) {
  if (!configured()) return { configured: false };
  const uid = req.user.id;
  if (!gated(req.user)) await restoreHibernated(uid); // page open (member): a sweep-hibernated sandbox wakes here, session remembered again (never for a member who is not set up: the sweep would stop it again, H1)
  const t = await describe(uid);
  touchSeen(uid); // the pane polling this is "in use": feeds the idle sweep
  const out = {
    configured: true, status: t ? t.status : 'STOPPED', address: t ? t.address : '',
    id: t ? t.id : '', host: t ? t.host : '', reason: t ? t.reason : '', session: getUserKv(uid, '_mam_sandbox_session', null), tier: limitsOf(uid),
    tools: toolsOf(uid),
  };
  const h = getUserKv(uid, '_mam_sandbox_hibernated', null);
  if (h) out.hibernated = h; // set by the sweep: { at, idle_min, sessions }
  return out;
}

// New: GET claw/sandbox/claude (any session) -> { member_mode, running, logged_in, last_known[, optional][, plan, plan_ok] }. Drives the SPA's Connect Claude
// wizard step and the page-load "still connected?" check. logged_in comes from mam-chatd's presence check on the member's task;
// null = not running / unreachable / not member mode. last_known = the last boolean ever observed (user_kv `_mam_claude_login`,
// {logged_in, at}; a yes/no only, never the credential), so a stopped sandbox still answers "were they signed in"; null = never seen.
// THE PLAN GATE (MAM_CLAUDE_PLANS, e.g. "max"): which plan the member's own Claude login is on,
// asked of their sandbox (mam-ops claude_plan: two name fields, never the credential) and kept in user_kv `_mam_claude_plan`
// {plan, tier, ok, at}. Re-asked after 6 h, and at most every 10 s while the answer is "not allowed" (the member upgrades or signs in
// with another account, and the panel must notice). -> {plan, plan_ok} or {} (no gate / not known yet: never blocks on a failed read).
const PLAN_KV = '_mam_claude_plan';
export async function claudePlan(uid, loggedIn, io = { read: (u) => projectBridge({ op: 'claude_plan', host: SANDBOX_HOST }, u), close: closeLoginSession, logout: requestClaudeLogout }) { // io: the test's seam
  const want = config.claudePlans;
  if (!want.length) return {};
  let p = getUserKv(uid, PLAN_KV, null);
  // Signed out (by us, below, or by the member) after a plan the site does not admit: keep saying why until an admitted login arrives.
  if (loggedIn !== true) return p && p.ok === false ? { plan: p.plan, plan_ok: false } : {};
  const age = p?.at ? Date.now() / 1000 - p.at : Infinity;
  if (!p || age > 6 * 3600 || (p.ok === false && age > 10)) {
    try {
      const r = await io.read(uid);
      p = { plan: String(r.plan || ''), tier: String(r.tier || ''), ok: want.includes(String(r.plan || '')), at: Math.floor(Date.now() / 1000) };
      setUserKv(uid, PLAN_KV, p);
    } catch { return p ? { plan: p.plan, plan_ok: p.ok } : {}; /* sandbox busy or an old ops file: keep what we knew */ }
    // A login that was READ and is on a plan the site does not admit is signed out in the member's sandbox (2026-12-05): the
    // sign-in terminal starts Claude already logged in, so leaving the login there let a Pro account work in that terminal. Only on
    // a fresh read (never on a failed one, never from the cached answer); the sign-in terminal goes with it (it holds the login in memory).
    if (!p.ok) { await io.close(uid); await io.logout(uid); }
  }
  return p ? { plan: p.plan, plan_ok: p.ok } : {};
}

async function claudeStatus(req) {
  if (!memberMode()) return { member_mode: false, running: false, logged_in: null, last_known: null };
  const uid = req.user.id;
  // A member the Claude step is not asked of (a module answers `claudeOptional`, docs/modules.md) and who has no sign-in: the answer
  // says `optional: true` and carries no plan fields; the page then shows no Connect Claude step. A sign-in they do have is anybody's.
  const optional = (li) => li !== true && !!hooks.first('claudeOptional', uid);
  // An app sign-out not yet carried out in the sandbox: try now; until it lands the member is signed out whatever the file says.
  if (claudeLogoutPending(uid) && !(await flushClaudeLogout(uid))) {
    const st = await chatdStatus(uid);
    return { member_mode: true, running: st.running, logged_in: st.running ? false : null, last_known: false, ...(optional(false) ? { optional: true } : {}) };
  }
  const { chats: _c, ...live } = await chatdStatus(uid);
  const prev = getUserKv(uid, '_mam_claude_login', null);
  if (typeof live.logged_in === 'boolean' && prev?.logged_in !== live.logged_in) {
    setUserKv(uid, '_mam_claude_login', { logged_in: live.logged_in, at: new Date().toISOString() });
  }
  // Connected: the sign-in terminal has done its job. Close it once per login (kv flag, cleared when a login is started or the
  // member signs out), retried on later polls if the sandbox was unreachable.
  if (live.logged_in === true && !getUserKv(uid, '_mam_login_closed', null) && await closeLoginSession(uid)) setUserKv(uid, '_mam_login_closed', true);
  const last = typeof live.logged_in === 'boolean' ? live.logged_in : (typeof prev?.logged_in === 'boolean' ? prev.logged_in : null);
  // Page load of a connected member whose sandbox is down: start it now, unawaited, so the first Ask finds it up instead of
  // paying the cold start inside the turn. The idle sweep stops it again when no page is open.
  // (Not for a member who is not set up: two-step and the card need no workspace, and the sweep stops theirs: lib/sweep.js notSetUp.)
  const opt = optional(live.logged_in);
  if (!live.running && (last === true || opt) && configured() && !gated(req.user)) ensure(uid, { patient: true }).then(() => bustLive(uid, SANDBOX_HOST)).catch(() => {});
  if (opt) return { member_mode: true, ...live, last_known: last, optional: true };
  return { member_mode: true, ...live, last_known: last, ...(await claudePlan(uid, live.logged_in)) };
}

// New: GET claw/sandbox/claude/sessions (any session) -> claudeSessions(): the ⚙ "Log out of Claude" pre-flight (what it would cut off).
async function claudeSessionsRoute(req) {
  if (!memberMode()) return { running: false, exact: true, sessions: [], chats_busy: 0 };
  return claudeSessions(req.user.id);
}

// New: POST claw/sandbox/claude/logout (any session) -> { ok, pending }. Deletes the sandbox's Claude login (never reads it);
// pending = the sandbox was unreachable, it lands when the task is next up. Separate from the app's log out on purpose.
async function claudeLogout(req) {
  if (!memberMode()) throw new ApiError(400, 'mam_not_member_mode', 'Claude runs on the server key here; there is no member login to sign out.');
  const done = await requestClaudeLogout(req.user.id);
  return { ok: true, pending: !done };
}

// New: GET claw/sandbox/attention (any session, same gate as /claude) -> { running, asking, sessions, logged_in? }. Polled by the SPA for the top-bar
// mascot's terminal asking. Does NOT start the sandbox; not member mode / not running / unreachable -> all empty.
async function attention(req) {
  if (!memberMode()) return { running: false, asking: false, sessions: [] };
  touchSeen(req.user.id); // polled only while the tab is VISIBLE: a page in view keeps the sandbox out of the idle sweep
  return chatdAttention(req.user.id);
}

// bp_route_claw_sandbox_stop(): POST - stop the member's sandbox (the home volume persists).
async function sandboxStop(req) {
  if (!configured()) return { ok: true }; // no runtime = nothing can be running
  await stop(req.user.id);
  bustLive(req.user.id, SANDBOX_HOST);
  return { ok: true };
}

// New: POST claw/sandbox/sweep - run one idle sweep now (admin); 422 when the runtime is not configured. -> { ok, report }.
async function sandboxSweep() {
  if (!configured()) throw new ApiError(422, 'bp_sandbox_unconfigured', 'The sandbox runtime is not configured on this server.');
  return { ok: true, report: await sweep() };
}

// bp_route_claw_authz(): GET|HEAD - open permission, 403 unless an admin session (bp_can_bridge today).
function authz(req) {
  if (req.user?.role === 'admin') return { ok: true };
  throw new ApiError(403, 'bp_claw_forbidden', 'Not authorized.');
}

export async function clawSandboxRoutes(app) {
  const g = { preHandler: bridgeGate };
  app.get('/claw/sandbox', { preHandler: sandboxGate }, sandbox); // member-login mode: members poll their own task
  app.post('/claw/sandbox/stop', { preHandler: sandboxGate }, sandboxStop); // the member's OWN sandbox (req.user.id)
  app.post('/claw/sandbox/sweep', g, sandboxSweep); // admin: sweeps EVERY member's sandbox
  app.get('/claw/sandbox/claude', claudeStatus); // session-only: members need these three (the other claw/sandbox routes are admin)
  app.get('/claw/sandbox/claude/sessions', claudeSessionsRoute);
  app.post('/claw/sandbox/claude/logout', claudeLogout);
  app.get('/claw/sandbox/attention', attention);
  // session-only, kv-only (never touches the sandbox): is this member's sandbox in a deliberate restart right now? (lib/sandbox.js isUpdating)
  app.get('/claw/sandbox/updating', async (req) => ({ updating: isUpdating(req.user.id) }));
  app.get('/claw/authz', authz);
}
