// sweep.js: idle hibernation of member sandboxes (stop on a timer; the home volume persists). New in the Node port -
// the PHP could only stop a sandbox on an explicit 🛑 because it had no timer. Pure decision in decide(), effects in sweep().
import { get, getUserKv, setUserKv, delUserKv } from './db.js';
import { configured, images, running as runningSandboxes, stop } from './sandbox.js';
import { at as hostAt } from './runtime/host.js';
import * as hosts from './runtime/hosts.js';
import { budgetOf, counted, runningByHost } from './runtime/docker.js';
import * as autoscale from './autoscale.js';
import * as move from './move.js';
import * as capacity from './capacity.js';
import { activityProbe, execAvailable } from './exec.js';
import { overAllowance, record as recordNet } from './netuse.js';
import { limitsOf } from './tiers.js';
import { claudeLoginNeeded, gatedUid, notReadyUid } from './ready.js';
import { memberMode } from './chatd.js';

const nowS = () => Math.floor(Date.now() / 1000);
const SEEN = '_mam_sandbox_seen';
const CHAT_SEEN = '_mam_chat_seen';

// Note that the member used their sandbox just now (GET claw/sandbox, the attention poll, the task-file poll, the authz gate):
// at most one write a minute.
export function touchSeen(uid) {
  const t = nowS();
  if (t - Number(getUserKv(uid, SEEN, 0)) >= 60) setUserKv(uid, SEEN, t);
}

// Chat turns keep the sandbox alive too (member-login chat): same throttle, own key.
export function touchChat(uid) {
  const t = nowS();
  if (t - Number(getUserKv(uid, CHAT_SEEN, 0)) >= 60) setUserKv(uid, CHAT_SEEN, t);
}

// The operator's GLOBAL idle override in minutes (MAM_SANDBOX_IDLE_MIN; 0 = never hibernate anyone), or null when unset / junk.
export const idleMinutes = () => {
  const v = process.env.MAM_SANDBOX_IDLE_MIN;
  return v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Math.max(0, Number(v));
};
// The idle limit for ONE member: the global override when set, else their subscription tier's `idle` (tiers.js: low 30, med 120,
// high 480, unlimited 0 = never). Per tier since 2026-11-08 - a warm sandbox is part of what the higher tiers buy.
export const idleMinutesFor = (uid) => idleMinutes() ?? limitsOf(uid).idle;

// Scheduled jobs (lib/schedule.js, docs/design/schedule.md "Hibernation"): a running job is use, and a sandbox woken ONLY for jobs is stopped the moment its last
// job ends. The in-memory set is the start-in-flight window (the scheduler is waking the sandbox / launching the job: no row says "running" yet).
const WAKE_KV = '_mam_job_wake';
const starting = new Set();
export const holdForJob = (uid) => { starting.add(Number(uid)); };
export const releaseForJob = (uid) => { starting.delete(Number(uid)); };
export const jobRunningFor = (uid) => starting.has(Number(uid)) || !!get('SELECT 1 AS x FROM jobs WHERE uid = :uid AND running_at > 0', { uid: Number(uid) });
// PURE: was the sandbox woken by the scheduler alone? = a wake marker, and since then no page seen, no chat turn, no tmux session.
export const schedulerOnly = ({ wakeAt = 0, seen = 0, chatSeen = 0, sessions = [] }) => wakeAt > 0 && Number(seen) < wakeAt && Number(chatSeen) < wakeAt && !(sessions || []).length;

// The pure rule. in: {now, startedAt, idleMin, execOk, sessions (array | null on a failed probe), seen, chatSeen, jobRunning, schedulerOnly}.
// out: {idleS, action: 'kept' | 'stop' | 'unknown'}. A job running (or being started) always keeps; a scheduler-only wake with no job left stops at once. With exec: newest tmux activity (no claude-* session = since start);
// attached but stale still counts as idle. Without exec: since start. In EITHER branch the last `seen` (a visible page:
// the attention poll, the task-file poll, GET claw/sandbox, the authz gate) and the last chat turn count as activity -
// 2026-11-05: the sweep hibernated a sandbox under an open tab (tmux quiet 33 min) and the tab's next task-file poll woke
// the container one second later, minus its terminals. An open page now keeps the sandbox up; hidden tabs stop polling, so a
// closed/background page still hibernates after idleMin. A broken probe is never a reason to stop.
export function decide({ now, startedAt, idleMin, execOk, sessions, seen = 0, chatSeen = 0, jobRunning = false, schedulerOnly: jobsOnly = false }) {
  let since = startedAt;
  if (execOk) {
    if (sessions === null || sessions === undefined) return { idleS: 0, action: 'unknown' };
    since = sessions.length ? Math.max(...sessions.map((s) => s.activity)) : startedAt;
  }
  since = Math.max(since, Number(seen) || 0, Number(chatSeen) || 0); // a page in view or a chat turn is activity in either branch
  const idleS = Math.max(0, now - since);
  if (jobRunning) return { idleS, action: 'kept' };
  if (jobsOnly) return { idleS, action: 'stop' };
  return { idleS, action: idleMin > 0 && idleS >= idleMin * 60 ? 'stop' : 'kept' };
}

// Real activity source for one sandbox: tmux inside it when exec works.
async function probeSessions(t, execOk) {
  if (!execOk) return { execOk: false, sessions: undefined };
  const a = await activityProbe(t.uid);
  return { execOk: true, sessions: a ? a.sessions : null, tx: a ? a.tx : null };
}

// Stop one idle sandbox, forget its session and record the hibernation - WITH the remembered session, so the next page open
// (clawLive restoreHibernated) can wake the sandbox and re-embed that session at once.
async function hibernate(t, idleMin, sessions, record = true) {
  await stop(t.uid);
  const session = getUserKv(t.uid, '_mam_sandbox_session', null);
  delUserKv(t.uid, '_mam_sandbox_session');
  delUserKv(t.uid, WAKE_KV);
  if (!record) return; // a scheduler-only wake never had a page or a session to restore
  setUserKv(t.uid, '_mam_sandbox_hibernated', { at: nowS(), idle_min: idleMin, sessions: (sessions || []).map((s) => s.name), session });
}

/* ---- a member who is NOT set up (lib/ready.js) ----
   The gates are asked when a terminal CONNECTS; nothing ended a workspace that was already running when a subscription lapsed, and
   the sign-in terminal (which runs only the sign-in, never a session) stayed open for a member who never asked the page's own
   "connected?" poll. So the sweep does both itself:
   1. any member who is not set up: ask the workspace whether a Claude login is there (what GET claw/sandbox/claude does for a page).
      Connected = the answer is recorded (the gates then refuse the sign-in terminal), the sign-in terminal is closed, and the plan
      gate reads the plan (and signs a login out that the site does not admit).
   2. a GATED member (two-step missing, or a module's gate: no subscription): the workspace is stopped. On the next pass when Claude is
      connected (set-up goes on in the page: two-step and the card need no workspace; it starts again by itself when they are set up),
      else LOGIN_LIFE_S after the workspace or its sign-in terminal was started (the sign-in is still to do: it gets that long).
      No hibernation record: nothing wakes it for a page that only shows the set-up screen.
   A member who is set up, and one who only has to reconnect Claude (not gated), are never stopped by this: the idle rule above is theirs. */
export const LOGIN_LIFE_S = 15 * 60;
const liveLogin = async (uid) => { try { return (await (await import('../chat/remote.js')).chatdStatus(uid)).logged_in; } catch { return null; } };
const closeLogin = async (uid) => (await import('./clawLive.js')).closeLoginSession(uid);
const readPlan = async (uid) => { await (await import('../routes/claw-sandbox.js')).claudePlan(uid, true); };
// -> a report entry when the workspace was stopped here, else null (the idle rule decides).
async function notSetUp(t, p, now, { loginProbe = liveLogin, closeLoginTerminal = closeLogin, planCheck = readPlan } = {}) {
  const uid = t.uid;
  if (!notReadyUid(uid)) return null;
  let news = false; // the login was first seen by THIS pass
  if (memberMode()) {
    const knew = getUserKv(uid, '_mam_claude_login', null)?.logged_in === true;
    const li = await loginProbe(uid).catch(() => null);
    news = li === true && !knew;
    if (typeof li === 'boolean' && getUserKv(uid, '_mam_claude_login', null)?.logged_in !== li) setUserKv(uid, '_mam_claude_login', { logged_in: li, at: new Date().toISOString() });
    if (li === true) {
      if (!getUserKv(uid, '_mam_login_closed', null) && await closeLoginTerminal(uid).catch(() => false)) setUserKv(uid, '_mam_login_closed', true);
      await planCheck(uid).catch(() => {});
    }
  }
  // First seen here: the sign-in terminal is closed and the gates refuse it from now on, but the workspace stays for one more pass, so the
  // page that is waiting for the workspace's own "connected" (the wizard's sign-in panel, every 3 s) gets it and goes on.
  if (news || !gatedUid(uid)) return null;
  const since = Math.max(Number(t.startedAt) || 0, Number(getUserKv(uid, '_mam_login_started', 0)) || 0);
  if (claudeLoginNeeded(uid) && now - since < LOGIN_LIFE_S) return null;
  await closeLoginTerminal(uid).catch(() => false); // an orderly end first: its live marker goes, so the next start does not bring it back (claw-attach --restore)
  await hibernate(t, 0, p.sessions, false);
  return { uid, id: t.id, idleS: Math.max(0, now - since), action: 'stopped', reason: 'setup' };
}

let lastMissing = null; // the missing-image list the last audit saw ('' = none): log on every CHANGE, not every tick
// The sandbox images the docker host must carry (runtime images()): log loudly when one is gone - a host-side prune, a wrong
// MAM_SANDBOX_IMAGE pin - and once more when it is back. Returns the comma list of missing names ('' = all present).
export async function auditImages(list = images) {
  const missing = (await list()).filter((i) => i.present === false).map((i) => i.name).join(', ');
  if (missing === lastMissing) return missing;
  if (missing) console.error(`sandbox image(s) missing on the docker host: ${missing} - members cannot start sandboxes until deploy/build.sh rebuilds them or MAM_SANDBOX_IMAGE names an image the host has`);
  else if (lastMissing) console.log('sandbox images present again on the docker host');
  lastMissing = missing;
  return missing;
}
export const _resetAudit = () => { lastMissing = null; };

// The capacity counters' sample (lib/capacity.js), once per tick: what runs, what it counts against the memory budget, and how long the
// workspace host(s) were up since the last tick (an unmanaged host is always up; a managed one only while it answers): host-seconds,
// summed over the hosts. The same look books each host's own up-time (hosts.power: the month's minutes per host). Never throws.
let sampledAt = 0;
export function measure(list, now = Date.now()) {
  try {
    const every = (Number(process.env.MAM_SANDBOX_SWEEP_S) || 300) * 1000;
    const dt = sampledAt ? Math.min(now - sampledAt, 2 * every) : 0;
    sampledAt = now;
    let up = 0, budget = 0; // the budget of the day's row = what all the hosts may promise together (one host: the setting)
    for (const h of hosts.list()) {
      const st = hostAt(h).status(), isUp = !st.managed || st.state === 'up';
      budget += budgetOf(h);
      if (isUp) up++;
      if (isUp || st.state === 'down') hosts.power(h.id, isUp, Math.floor(now / 1000)); // 'unknown' and 'starting' book nothing yet
    }
    if (!list) { if (up && dt > 0) capacity.up((up * dt) / 1000); return; }
    capacity.sample({ running: list.length, mem: counted(list), budget, upS: (up * dt) / 1000 });
  } catch { /* a counter never breaks the sweep */ }
}
export const _resetMeasure = () => { sampledAt = 0; };

let running = false;
// The sweep: report [{uid, id, idleS, action: 'kept' | 'stopped' | 'unknown'}]. Deps are injectable for tests.
// idleMin given = one limit for every sandbox (tests); otherwise each member's own (idleMinutesFor).
export async function sweep({ idleMin, tasks, probe = probeSessions, execOk = execAvailable(), now = nowS(), setup } = {}) {
  const report = [];
  for (const t of tasks || await runningSandboxes()) {
    try {
      const lim = idleMin ?? idleMinutesFor(t.uid);
      const p = await probe(t, execOk);
      // Monthly upload allowance (lib/netuse.js): add this pass's tx counter; a member past it is stopped like an idle one and cannot restart (admit()).
      if (Number.isFinite(p.tx) && p.tx !== null) {
        recordNet(t.uid, { counter: p.tx, cid: t.startedAt || t.id, now });
        if (overAllowance(t.uid, now)) {
          await hibernate(t, lim, p.sessions, false);
          report.push({ uid: t.uid, id: t.id, idleS: 0, action: 'stopped', reason: 'net' });
          continue;
        }
      }
      const gone = await notSetUp(t, p, now, setup);
      if (gone) { report.push(gone); continue; }
      const seen = getUserKv(t.uid, SEEN, 0), chatSeen = getUserKv(t.uid, CHAT_SEEN, 0);
      const jobRunning = jobRunningFor(t.uid);
      const jobsOnly = schedulerOnly({ wakeAt: Number(getUserKv(t.uid, WAKE_KV, null)?.at) || 0, seen, chatSeen, sessions: p.execOk ? p.sessions : [] });
      const d = decide({ now, startedAt: t.startedAt, idleMin: lim, execOk: p.execOk, sessions: p.sessions, seen, chatSeen, jobRunning, schedulerOnly: jobsOnly && p.execOk });
      if (d.action === 'stop') await hibernate(t, lim, p.sessions, !(jobsOnly && p.execOk));
      report.push({ uid: t.uid, id: t.id, idleS: d.idleS, action: d.action === 'stop' ? 'stopped' : d.action });
    } catch (e) {
      report.push({ uid: t.uid, id: t.id, idleS: 0, action: 'unknown', error: e.message });
    }
  }
  return report;
}

// One sandbox now (the scheduler calls it when a member's last job ended): the same rule, so a scheduler-only wake is stopped without waiting for the timer.
export async function sweepOne(uid, opts = {}) {
  const t = (opts.tasks || await runningSandboxes()).find((x) => x.uid === Number(uid));
  return t ? (await sweep({ ...opts, tasks: [t] }))[0] : null;
}

// One guarded timer tick: skips when the runtime is unconfigured or a sweep is still running; logs only when something stopped.
export async function tick() {
  if (running || !configured()) return null;
  running = true;
  try {
    await auditImages().catch((e) => console.error('sandbox image audit failed:', e.message));
    const r = await sweep();
    const per = await runningByHost().catch(() => []); // what still runs after the sweep, host by host (list null = that host's list could not be read)
    measure(per.some((p) => p.list === null) ? null : per.flatMap((p) => p.list));
    for (const p of per) await hostAt(p.host).idleCheck(p.list ? p.list.length : null).catch(() => {}); // stops an idle sandbox host (runtime/host.js; no-op unless managed), each by its own count
    await autoscale.tick().catch((e) => console.error('autoscale tick failed:', e.message)); // the pool's upkeep (lib/autoscale.js); nothing while auto-scale is off
    await move.sweepKept().catch((e) => console.error('move sweep failed:', e.message)); // homes a move kept for a day (lib/move.js); asks no host when there is none
    move.rebalance().catch((e) => console.error('rebalance failed:', e.message)); // NOT awaited: a move takes minutes and must not hold the sweep. Nothing unless its setting and auto-scale are on
    const stopped = r.filter((x) => x.action === 'stopped');
    if (stopped.length) console.log(`sandbox sweep: stopped ${stopped.length} idle sandbox(es): ${stopped.map((x) => `u${x.uid} ${x.reason === 'setup' ? 'not set up' : `idle ${Math.round(x.idleS / 60)} min`}`).join(', ')}`);
    return r;
  } catch (e) {
    console.error('sandbox sweep failed:', e.message);
    return null;
  } finally {
    running = false;
  }
}

// Start the sweeper (index.js main): every MAM_SANDBOX_SWEEP_S (default 300), first run after 60 s, unref'd. Returns a stop fn.
// The image audit also runs once right away, so a missing image is the first thing a fresh app log says.
export function startSweeper() {
  if (configured()) auditImages().catch((e) => console.error('sandbox image audit failed:', e.message));
  const every = (Number(process.env.MAM_SANDBOX_SWEEP_S) || 300) * 1000;
  const first = setTimeout(tick, 60000);
  const timer = setInterval(tick, every);
  first.unref();
  timer.unref();
  return () => { clearTimeout(first); clearInterval(timer); };
}
