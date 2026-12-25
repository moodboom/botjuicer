// clawLive.js: stateless claw session discovery, the per-user short-lived caches, and the sandbox start/kill flows.
// Replaces bp_claw_live_for_hosts / bp_claw_live_key / bp_claw_project_from_cwd / bp_claw_start_sandbox /
// bp_claw_kill_sandbox in includes/claw.php (and the transient helpers they used).
import { delUserKv, getUserKv, setUserKv } from './db.js';
import { LOGIN_PROJECT, SANDBOX_HOST, configured, describe, ensure, projectFromCwd, sessionFor, stop } from './sandbox.js';
import { exec, execAvailable, memHeadroom, startFailure, tmuxKill, tmuxKillLogin, tmuxSessions } from './exec.js';
import { dropHost, setHost } from './projects.js';
import { ApiError } from './posts.js';
import { limitsOf } from './tiers.js';
import { hooks } from './modules.js';
import { gatedUid } from './ready.js';
import { hit } from './auth.js';
import net from 'node:net';

// The terminal embed goes nginx -> <address>:7681 the moment a start/wake returns. The container being RUNNING (and even the
// exec agent answering: mam-chatd is launched BEFORE ttyd in sandbox-entry) does not mean ttyd listens yet - on a cold host
// (first start on the AWS box, 2026-11-13) the embed arrived in the same second ttyd bound its port and got a 502 from the edge.
// Wait for the port, bounded (MAM_TTYD_WAIT_MS, default 8 s, 0 = off); never throws - a ttyd that stays down shows as before.
const ttydOpen = (host) => new Promise((res) => {
  const c = net.connect({ host, port: 7681 });
  const done = (ok) => { c.destroy(); res(ok); };
  c.setTimeout(500, () => done(false)); c.once('connect', () => done(true)); c.once('error', () => done(false));
});
export async function waitTtyd(t) {
  const max = Number(process.env.MAM_TTYD_WAIT_MS ?? 8000);
  if (!t || t.status !== 'RUNNING' || !t.address || t.host !== 'local' || !(max > 0)) return;
  for (const until = Date.now() + max; Date.now() < until;) {
    if (await ttydOpen(t.address)) return;
    await new Promise((r) => setTimeout(r, 150));
  }
}

// get_transient/set_transient: per-user in-memory TTL cache (tenancy: keys always carry the uid).
const mem = new Map();
export function cached(key) { const e = mem.get(key); return e && e.until > Date.now() ? e.val : undefined; }
export function remember(key, val, seconds) { mem.set(key, { val, until: Date.now() + seconds * 1000 }); return val; }
export const forgetKey = (key) => { mem.delete(key); };
const liveKey = (uid, host) => `live:${uid}:${host}`; // bp_claw_live_key()
export const bustLive = (uid, host) => forgetKey(liveKey(uid, host));

export { projectFromCwd }; // moved to sandbox.js (W3: exact for nested paths)

// The sandbox's live sessions: tmux inside the RUNNING sandbox UNIONED with the session remembered at ▶ start (claw-attach
// only creates it on the first ttyd connection). Exec unavailable/failed -> remembered only.
// A scan that could not be made is NOT an empty list (2026-12-07: a tab came back to the ▶ start controls over a running session and
// a refresh brought it back): the runtime or the exec channel not answering (an app roll, a busy host) keeps the last good list.
const LAST = '_mam_live_last'; // user_kv { at, entries }: the last good scan, kept in the DB so it survives an app restart (a roll is when scans fail)
export const ATTACH_GRACE_MS = 10000;
// The terminal gate (clawAuthz) saw the websocket of this session's terminal: claw-attach runs now and makes the session when it is
// not there. Stamped on the remembered session only (one small write per terminal connection); read by sandboxLive's rule below.
export function noteAttach(uid, name) {
  const s = getUserKv(uid, '_mam_sandbox_session', null);
  if (s?.name && s.name === name) setUserKv(uid, '_mam_sandbox_session', { ...s, att: Date.now() });
}
async function sandboxLive(uid) {
  let t = null, failed = false; // failed = the question could not be ASKED (runtime or exec did not answer): not the same as "no sessions"
  try { t = await describe(uid); } catch { failed = true; /* describe failure = not reachable */ }
  const up = !!t && t.status === 'RUNNING';
  let entries = [];
  if (up) {
    const asked = Date.now(); // before the scan: what the scan shows is at least this new
    const found = await tmuxSessions(uid);
    if (!Array.isArray(found)) failed = true;
    const login = sessionFor(LOGIN_PROJECT).name; // the sign-in terminal is not a session of the member's (not listed, not capped)
    if (Array.isArray(found)) entries = found.filter((e) => e.name !== login);
    // The remembered session stands in until tmux has shown it in THIS RUN of the container (`seen` = the run's identity, tmuxSessions
    // `.run`): a session that was in tmux and, in the same run, is not any more has ended (compact-and-stop kills it from its own Stop
    // hook, or the member typed /exit: no route of ours runs then). Listing it on kept the page's "wait until it is gone" poll waiting
    // and the pane on a dead terminal (2026-12-23). Another run (the container or its host was restarted: tmux is empty, and
    // claw-attach makes the session again on the page's first connection) or a run that could not be named never ends it: it stands in
    // as before and the mark is taken off.
    // A session no scan ever saw (it ended inside the 15 s cache after ▶ start: staging pass F3, 2026-12-23) has no `seen`. It stands in
    // because claw-attach makes it on the terminal's first connection, so it has ended once that connection WAS made in this run and
    // tmux still does not hold it: `att` (noteAttach, the terminal gate) is later than `since`, a moment the container was known to be
    // in the run `run` (the start's own scan, or the first scan of a new run), the scan names the same run (a run's identity never
    // comes back, so the container ran through), and ATTACH_GRACE_MS have passed since `att` (claw-attach creates under a lock).
    // Without that proof (no connection yet: a woken workspace whose pane is not open; a connection before the run was known) it
    // stands in as before.
    const s = getUserKv(uid, '_mam_sandbox_session', null);
    if (s?.name && s.name !== login && Array.isArray(found)) {
      const run = found.run || '', inTmux = entries.some((e) => e.name === s.name);
      const { seen, ...bare } = s;
      const sameRun = !!run && bare.run === run;
      if (inTmux) { if ((seen || '') !== run) setUserKv(uid, '_mam_sandbox_session', run ? { ...bare, seen: run } : bare); }
      else if (run && seen === run) delUserKv(uid, '_mam_sandbox_session');
      else if (sameRun && Number(bare.att) > Number(bare.since) && asked - bare.att > ATTACH_GRACE_MS) delUserKv(uid, '_mam_sandbox_session');
      else {
        entries.push({ name: s.name, cwd: s.cwd, cmd: 'claude' });
        if (run && !sameRun) setUserKv(uid, '_mam_sandbox_session', { ...bare, run, since: Date.now() });
        else if (seen) setUserKv(uid, '_mam_sandbox_session', bare);
      }
    } else if (s?.name && s.name !== login && !entries.some((e) => e.name === s.name)) entries.push({ name: s.name, cwd: s.cwd, cmd: 'claude' });
  }
  if (failed) { // never cached: the next call asks again. The last good scan (10 min) stands in, so a hiccup does not blank the list
    const g = getUserKv(uid, LAST, null);
    if (g && Array.isArray(g.entries) && Date.now() - g.at < 600000) for (const e of g.entries) if (!entries.some((x) => x.name === e.name)) entries.push(e);
    return { reachable: up || (!t && entries.length > 0), entries, failed: true };
  }
  const was = getUserKv(uid, LAST, null); // written when the list changed or the stamp is over a minute old, not on every poll
  if (!was || Date.now() - was.at > 60000 || JSON.stringify(was.entries) !== JSON.stringify(entries)) setUserKv(uid, LAST, { at: Date.now(), entries });
  return remember(liveKey(uid, SANDBOX_HOST), { reachable: up, entries }, 15);
}

// bp_claw_live_for_hosts(): { <host>: {reachable, entries:[{name,cwd,cmd}]} } - the sandbox is the only host.
export async function liveForHosts(uid, hosts) {
  const live = {};
  for (const h of hosts) live[h] = cached(liveKey(uid, h)) || (h === SANDBOX_HOST ? await sandboxLive(uid) : { reachable: false, entries: [] });
  return live;
}

// The tier's maxSessions, enforced at session start (never left to the OOM killer, which would kill a session mid-work): a NEW
// session when the sandbox already runs that many claude-* sessions is a 409. Re-attaching an existing one is always allowed; an
// unavailable probe (no exec channel, agent still starting) allows the start. The memory guard below follows the same rules.
export async function checkSessionCap(uid, name) {
  if (!execAvailable()) return '';
  const login = sessionFor(LOGIN_PROJECT).name;
  if (name === login) return ''; // the sign-in terminal is never capped
  const all = await tmuxSessions(uid), run = all?.run || ''; // -> the run of the container this scan saw ('' = not known), for startSandbox
  const live = all?.filter((e) => e.name !== login);
  if (!Array.isArray(live) || live.some((e) => e.name === name)) return run;
  const t = limitsOf(uid);
  if (t.maxSessions > 0 && live.length >= t.maxSessions) { // 0 = unlimited_sessions
    throw new ApiError(409, 'mam_tier_sessions', `Your plan (${t.name}) runs up to ${t.maxSessions} session${t.maxSessions === 1 ? '' : 's'} at once - stop one (🛑) first.`);
  }
  // The memory guard (2026-11-21: the single-host deploy ran out of memory and every terminal crawled): a NEW session needs
  // MAM_SESSION_MIN_FREE_MB (default 512; 0 = off) still free in the sandbox and on its docker host, else 503 - never started into swap.
  const need = sessionMinFreeMb();
  if (!need) return run;
  const free = await memHeadroom(uid);
  if (free !== null && free < need) {
    console.log(`lowmem ${JSON.stringify({ uid, session: name, free_mb: free, need_mb: need, sessions: live.length })}`);
    throw new ApiError(503, 'mam_low_memory', `Not enough free memory to start another session (${free} MB free, ${need} MB needed) - stop one you are not using (🛑) first.`);
  }
  return run;
}
export function sessionMinFreeMb() {
  const v = process.env.MAM_SESSION_MIN_FREE_MB;
  const n = v === undefined || v === '' ? 512 : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 512;
}

// bp_claw_restore_hibernated(): the page-open wake. A sandbox the SWEEP stopped leaves user_kv `_mam_sandbox_hibernated`
// ({at, idle_min, sessions, session}); a member's own 🛑 never sets it. The first listing a page makes (GET claw/sessions for
// the owner, GET claw/sandbox for a member) calls this: the container is started again (or was already woken by a task-file
// poll), the session it was running is remembered again - so the pane embeds it at once and claw-attach recreates the tmux
// session on connect (a fresh claude in that project) - and the record is cleared. Waits for the exec agent (ttyd is up by
// then) so the embed does not race the proxy. Returns the record when it restored one, else null; never throws - a failed
// wake leaves the record for the next listing and the usual ▶ start.
export async function restoreHibernated(uid) {
  if (!configured()) return null;
  const h = getUserKv(uid, '_mam_sandbox_hibernated', null);
  if (!h) return null;
  try {
    const t = await describe(uid, true);
    if (!t || t.status !== 'RUNNING') await ensure(uid);
  } catch { return null; }
  if (h.session?.name) { const { seen, att, run, since, ...again } = h.session; setUserKv(uid, '_mam_sandbox_session', again); } // not seen, not connected in THIS container yet: claw-attach makes it on the first connection
  delUserKv(uid, '_mam_sandbox_hibernated');
  bustLive(uid, SANDBOX_HOST);
  if (execAvailable()) { // ~8 s at most: a listing must never hang on an agent that does not come up
    for (const until = Date.now() + 8000; Date.now() < until;) {
      try { await exec('true', uid, 2); break; } catch { await new Promise((r) => setTimeout(r, 250)); }
    }
  }
  try { await waitTtyd(await describe(uid, true)); } catch { /* the embed shows what is there */ }
  return h;
}

// bp_claw_start_sandbox(): ensure the sandbox, remember the project's session, return name+cwd for the pane.
// seat 2 = the project's second seat (its own clone, docs/design/second-seat.md); the route has checked the project has one.
// The sign-in terminal of a member who is NOT set up (lib/ready.js gated: no two-step, no subscription): the sweep gives their workspace
// LOGIN_LIFE_S from this start (kv `_mam_login_started`), and it can be opened this often (the terminal
// runs only the sign-in, never a session; the server-side gates stay as a second line; the workspace's own "logged in" answer comes from inside the workspace).
export const LOGIN_STARTS_HOUR = 6, LOGIN_STARTS_DAY = 20;
export async function startSandbox(uid, project, seat = 1) {
  if (project === LOGIN_PROJECT) {
    if (gatedUid(uid) && !(hit(`login-term-h:${uid}`, LOGIN_STARTS_HOUR, 3600) && hit(`login-term-d:${uid}`, LOGIN_STARTS_DAY, 86400))) {
      throw new ApiError(429, 'bp_login_starts', 'The sign-in terminal was opened too often. Wait an hour and try again.');
    }
    setUserKv(uid, '_mam_login_started', Math.floor(Date.now() / 1000));
  }
  let t;
  try { t = await ensure(uid); } catch (e) { throw startFailure(e); } // a missing image is the operator's problem and says so
  await waitTtyd(t);
  await hooks.eachSafe('sessionStart', uid); // what a module must put in the sandbox before the terminal's claude launches ; never throws
  const s = sessionFor(project, seat);
  if (project === LOGIN_PROJECT) delUserKv(uid, '_mam_login_closed'); // a new sign-in: close its terminal again when it lands
  const run = await checkSessionCap(uid, s.name); // its scan names the run the terminal is about to connect in (sandboxLive's rule)
  setUserKv(uid, '_mam_sandbox_session', { name: s.name, cwd: s.cwd, project, ...(seat === 2 ? { seat } : {}), ...(run ? { run, since: Date.now() } : {}) });
  delUserKv(uid, '_mam_sandbox_hibernated');
  bustLive(uid, SANDBOX_HOST);
  setHost(uid, project, SANDBOX_HOST);
  return { ok: true, name: s.name, host: SANDBOX_HOST, cwd: s.cwd, project, ...(seat === 2 ? { seat } : {}), sandbox: t };
}

// The Connect Claude sign-in terminal is done once the sandbox reports logged in: kill its tmux session (exact match; the sandbox
// keeps running for the chat), drop its remembered session and any stale bp_project_hosts entry. Idempotent; never throws.
// -> true when the cleanup ran (or there was nothing to do), false when the sandbox could not be reached (retry next poll).
export async function closeLoginSession(uid) {
  const name = sessionFor(LOGIN_PROJECT).name;
  dropHost(uid, LOGIN_PROJECT);
  if (getUserKv(uid, '_mam_sandbox_session', null)?.name === name) delUserKv(uid, '_mam_sandbox_session');
  if (!execAvailable()) return true;
  try { await tmuxKillLogin(name, uid); } catch { return false; }
  bustLive(uid, SANDBOX_HOST);
  return true;
}

// bp_claw_kill_sandbox(): 🛑 (immediate path) - exact tmux kill of THAT session in the sandbox, forget it if it was the remembered
// one; the container is left to the sweeper, whose tier idle rule decides (2026-11-08: until then the last session's kill also removed
// the container, which sidestepped the tier rule - an unlimited member paid a cold start after every Shift-stop). Without an exec
// channel (or with the agent unreachable) stopping the container is the only lever left, so that path still stops it.
export async function killSandbox(uid, session) {
  if (!execAvailable()) {
    await stop(uid);
    bustLive(uid, SANDBOX_HOST);
    return { ok: true, stopped: true };
  }
  try { await tmuxKill(session, uid); } catch (e) {
    if (!String(e?.code).startsWith('mam_exec_')) throw e;
    await stop(uid); // the agent is unreachable: stopping is the only lever left
    bustLive(uid, SANDBOX_HOST);
    return { ok: true, stopped: true };
  }
  if (getUserKv(uid, '_mam_sandbox_session', null)?.name === session) delUserKv(uid, '_mam_sandbox_session');
  bustLive(uid, SANDBOX_HOST);
  return { ok: true, stopped: false };
}

