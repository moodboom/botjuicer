// docker.js: the one sandbox backend (docs/design/portable-runtime.md): a container per member on a Docker host, home on a named
// volume. Container <prefix>-sandbox-u<uid>, volume <prefix>-home-u<uid>, labels mam.stack=<prefix> + mam.uid, on the network
// MAM_SANDBOX_NETWORK (or <it>-lan with the lan_access permission) that the app and nginx share (no published ports; reached by the
// container's address there).
// Stop = stop + remove the container (state lives on the volume), so every start applies the current image and limits.
// Limits come from the member's tier (lib/tiers.js). Homes: a named volume (no quota), or with MAM_SANDBOX_HOMES a directory
// <homes>/<prefix>-u<uid> on an XFS file system mounted with prjquota, bind-mounted, its project quota = the tier's storage
// (set by a one-shot root helper container: CAP_SYS_ADMIN + CHOWN + the file system's block device MAM_SANDBOX_HOMES_DEVICE).
// With MAM_SANDBOX_ID_SHIFT (daemon user-namespace remapping) that helper runs in the host namespace and chowns a new home to 1000+shift.
//
// THE HOST (docs/design/autoscale.md): every member lives on ONE host (lib/runtime/hosts.js; no row = host 1, the host of every
// install). Each function here finds the member's host and acts on THAT one: its docker endpoint, its power (host.at(h)), its memory
// budget, its start line. With one host all of it is the settings' MAM_DOCKER_HOST / MAM_SANDBOX_* as before. running() and images()
// ask every host; a host that is stopped or does not answer is left out and never changes what is said of the others' members.
import { connect } from 'node:net';
import { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { hasPerm } from '../perms.js';
import { delUserKv, get, getUserKv, setUserKv } from '../db.js';
import { ApiError } from '../posts.js';
import { amazonCredential, calendarCredential, connectCredential, mailCredential, mediaCredential, scheduleCredential, secretFor, ttydCredential } from '../chatd.js';
import { connectEnabled } from '../relay.js';
import { config } from '../config.js';
import { mediaEnabled } from '../transcribe.js';
import { engine, errText, stream } from './engine.js';
import { ATTACH, demux, helperBody, helperName, parseSum, unreadable } from './copy.js';
import * as host from './host.js';
import * as hosts from './hosts.js';
import { shareMount, shareNames } from './shares.js';
import { bytes, limitsOf } from '../tiers.js';
import { overAllowance } from '../netuse.js';
import { envOf, toolsOf, variantOf, variantImage, variants } from '../tools.js';
import * as capacity from '../capacity.js';
import * as autoscale from '../autoscale.js';

export { bytes };

const env = () => process.env;
// MAM_SANDBOX_ID_SHIFT: the daemon remaps user namespaces (uid N in a container = SHIFT+N on the host); 0 = no remapping.
export const idShift = () => (Number(env().MAM_SANDBOX_ID_SHIFT) > 0 ? Math.floor(Number(env().MAM_SANDBOX_ID_SHIFT)) : 0);
export const HOST = 'local'; // host 1's name in a describe() answer and the provisioned marker (hosts.label: another host is 'h<id>')
export const KV_PROVISIONED = '_mam_sandbox_provisioned';
const HOME = '/home/mam';
// How long a describe() answer is reused. MAM_DESCRIBE_CACHE_MS exists for dev/node-claw.sh, which had to sleep out the full 15 s.
const CACHE_MS = Number(process.env.MAM_DESCRIBE_CACHE_MS) > 0 ? Number(process.env.MAM_DESCRIBE_CACHE_MS) : 15000;

export const prefix = () => env().MAM_SANDBOX_PREFIX || 'mam';
export const containerName = (uid) => `${prefix()}-sandbox-u${Number(uid)}`;
export const volumeName = (uid) => `${prefix()}-home-u${Number(uid)}`;
export const network = () => env().MAM_SANDBOX_NETWORK || 'mam-sandbox'; // the RESTRICTED sandbox network (no private networks, netguard.js)
export const lanNetwork = () => `${network()}-lan`; // for members with the lan_access permission (still never 169.254/16)
export const networkFor = (uid) => (hasPerm(uid, 'lan_access') ? lanNetwork() : network());
export const image = () => env().MAM_SANDBOX_IMAGE || 'mam-sandbox:latest'; // the BASE image (also the quota helper's)
// The member's image: the base with `-<variant>` before the tag for the highest variant their tools need (lib/tools.js), else the base.
export const imageFor = (uid) => variantImage(image(), variantOf(toolsOf(uid)));

// The member's limits = their tier with the unlimited_* permissions applied: {memory (bytes), cpus, pids}; 0 = no limit.
// The pids cap of a tier that lifts it (pids 0): generous, never absent.
export const PIDS_CEILING = 16384;
export const limits = (uid) => { const t = limitsOf(uid); return { memory: t.memory, cpus: t.cpus, pids: t.pids }; };

// XFS homes mode (MAM_SANDBOX_HOMES = host path of the prjquota file system, unset = named volumes).
export const homesRoot = () => (env().MAM_SANDBOX_HOMES || '').replace(/\/+$/, '');
export const homeDir = (uid) => `${homesRoot()}/${prefix()}-u${Number(uid)}`;
// XFS project id per member: MAM_QUOTA_PROJECT_BASE (100000) + uid; give each stack sharing one file system its own base.
export const projectId = (uid) => (Number(env().MAM_QUOTA_PROJECT_BASE) > 0 ? Number(env().MAM_QUOTA_PROJECT_BASE) : 100000) + Number(uid);

// One Engine call; transport errors and unexpected statuses become a 422 ApiError naming the action (never 5xx).
// h = the host to ask (a row of hosts.js): host 1 = the settings' endpoint, another host = its own.
const hostOf = (uid) => hosts.of(uid);
// The host a member's home is (or is about to be) on, for the two calls that make a home or start a workspace. Auto-scale off (the
// default): the member's host as above, nothing else is asked. On: a member without a host is PLACED first (lib/autoscale.js: the
// host with room, a stopped one, a new one, or a refusal with mam_host_full), and a stopped host is started only inside the spend ceiling.
async function homeHost(uid) {
  if (!autoscale.enabled()) return hostOf(uid);
  const h = await autoscale.place(uid);
  autoscale.mayStart(h);
  return h;
}
const onHost = (h, opts) => (h?.docker_host ? { ...opts, dockerHost: h.docker_host } : opts);

// A MOVE OF THE MEMBER'S HOME IS RUNNING (lib/move.js; the lock is a row, hosts.moving): a start, a provision or a removal of the home
// WAITS for it to let go, then goes to the host the member lives on AFTER it. Somebody who waits longer than a page does gets the ordinary
// "your workspace is starting" answer. Two more checks close the gap between this gate and the container's create (the host's own
// start can take a minute, and a `cli.js hosts move` runs in another process): moved() is asked again right before the home is
// touched and right before the create, and a call that finds the member moved meanwhile starts over.
export const _move = { waitMs: 45000, patientMs: 300000, stepMs: 250 };
const MOVED = Symbol('moved');
const startingSoon = () => new ApiError(422, 'mam_host_starting', 'Your workspace is starting. This takes about a minute: please try again shortly.');
// THE MEMBER COMES FIRST: a call that has to wait marks the move's row (hosts.want), and the mover gives the move up as soon as it
// sees the mark (lib/move.js: nothing is switched, what it wrote on the target is removed). The call then goes on at once, on the
// host the member lives on. A mark that comes after the switch marks nothing: that move is over and the call goes to the new host.
async function gate(uid, patient) {
  let m = hosts.moving(uid), asked = 0;
  if (!m) return;
  const until = Date.now() + (patient ? _move.patientMs : _move.waitMs);
  while (m) {
    if (m.id !== asked) { hosts.want(m.id); asked = m.id; }
    if (Date.now() >= until) throw startingSoon();
    await new Promise((r) => setTimeout(r, _move.stepMs));
    m = hosts.moving(uid);
  }
}
const moved = (uid, h) => !!hosts.moving(uid) || Number(hosts.of(uid).id) !== Number(h?.id ?? hosts.FIRST);
const inFlight = new Map(); // uid -> calls of this process that are past the gate (a move refuses while there is one)
export const busy = (uid) => inFlight.has(Number(uid));
async function gated(uid, patient, fn) {
  uid = Number(uid);
  for (let i = 0; ; i++) {
    await gate(uid, patient);
    inFlight.set(uid, (inFlight.get(uid) || 0) + 1);
    try { return await fn(); } catch (e) {
      if (e !== MOVED) throw e;
      if (i >= 2) throw startingSoon();
    } finally { const n = inFlight.get(uid) - 1; if (n > 0) inFlight.set(uid, n); else inFlight.delete(uid); }
  }
}
async function call(h, action, method, path, body, ok = [200, 201, 204], opts = undefined) {
  let r;
  try { r = await engine(method, path, body, onHost(h, opts)); } catch (e) {
    host.at(h).lost(); // a managed sandbox host (host.js) that stopped answering is probed again before the next start
    throw new ApiError(422, 'mam_docker_' + action, `Docker ${action}: ${e.code || e.message}`);
  }
  if (!ok.includes(r.status)) throw new ApiError(422, 'mam_docker_' + action, `Docker ${action}: ${errText(r)}`);
  return r;
}

// The network shares this member's sandbox mounts (names; [] without the permission or the setting).
export const sharesFor = (uid) => (hasPerm(uid, 'shares') ? shareNames(env()) : []);
// The container create body: hardened (non-root image user, no capabilities, no-new-privileges, limits, init), home volume only.
export function createBody(uid) {
  const u = get('SELECT display_name, email FROM users WHERE id = :uid', { uid }) || {};
  const l = limits(uid);
  const tools = toolsOf(uid);
  const home = homesRoot() ? { Type: 'bind', Source: homeDir(uid), Target: HOME } : { Type: 'volume', Source: volumeName(uid), Target: HOME };
  const mounts = [home];
  // the shared, read-only Claude Code store (claudeStore.js flips `current`; the sandbox shim prefers it over the image copy)
  if (env().MAM_CLAUDE_STORE) mounts.push({ Type: 'volume', Source: `${prefix()}-claude`, Target: '/opt/mam/claude', ReadOnly: true });
  // the site's network shares (runtime/shares.js), for a member with the `shares` permission: /mnt/<name>
  for (const n of sharesFor(uid)) mounts.push(shareMount(prefix(), n));
  // a resolver file of the HOST (deploy writes it), read-only over /etc/resolv.conf: Docker's embedded DNS (127.0.0.11) lives in the
  // container's kernel network namespace, which a gVisor sandbox's own network stack cannot reach (docs/design/sandbox-host.md step 7)
  if (env().MAM_SANDBOX_RESOLV) mounts.push({ Type: 'bind', Source: env().MAM_SANDBOX_RESOLV, Target: '/etc/resolv.conf', ReadOnly: true });
  const hc = {
    Mounts: mounts,
    NetworkMode: networkFor(uid), CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges:true'], Init: true,
    RestartPolicy: { Name: 'no' }, LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '2' } },
  };
  // an unlimited resource OMITS its field (Docker: unset Memory/NanoCpus = unlimited; no swap cap without a memory cap) - EXCEPT
  // pids: a fork-bomb guard protects the host, not the member, so PidsLimit is ALWAYS sent (dockerproxy.checkCreate refuses a
  // create without one); a tier with pids 0 (unlimited) gets the ceiling instead of no cap.
  // gVisor: the cap counts the HOST's tasks, about 2 per process in the sandbox plus the sentry's own (measured: idle 35, 200
  // processes = 438), and reaching it ends the whole sandbox instead of failing one fork: so the tier's number is doubled there.
  hc.PidsLimit = l.pids > 0 ? (env().MAM_SANDBOX_RUNTIME === 'runsc' ? Math.min(PIDS_CEILING, 2 * l.pids + 64) : l.pids) : PIDS_CEILING;
  if (l.memory > 0) { hc.Memory = l.memory; hc.MemorySwap = l.memory; }
  if (l.cpus > 0) hc.NanoCpus = Math.round(l.cpus * 1e9);
  if (env().MAM_SANDBOX_RUNTIME) hc.Runtime = env().MAM_SANDBOX_RUNTIME; // e.g. runsc (gVisor), where the operator sets it
  return {
    Image: variantImage(image(), variantOf(tools)), Hostname: 'sandbox',
    Env: [`MAM_GIT_NAME=${u.display_name || ''}`, `MAM_GIT_EMAIL=${u.email || ''}`, `MAM_CHATD_SECRET=${secretFor(uid)}`, `MAM_TTYD_CREDENTIAL=${ttydCredential(uid)}`, ...envOf(tools),
      ...(tools.includes('mail') ? [`MAM_MAIL_CREDENTIAL=${mailCredential(uid)}`, `MAM_MAIL_UID=${Number(uid)}`] : []), // per-member, so the dockerproxy allows the KEYS only
      // media transcription (mam-transcribe): an app-served tool for EVERY member (no permission, no registry entry) wherever the deploy has a backend
      ...(mediaEnabled() ? [`MAM_MEDIA_URL=${config.baseUrl}/api/bp/v1/media`, `MAM_MEDIA_CREDENTIAL=${mediaCredential(uid)}`, `MAM_MEDIA_UID=${Number(uid)}`] : []),
      // the calendar (mam-calendar): for EVERY member (no tool permission); a sandbox created before this has no such env until it is restarted
      `MAM_CALENDAR_URL=${config.baseUrl}/api/bp/v1/calendar`, `MAM_CALENDAR_CREDENTIAL=${calendarCredential(uid)}`, `MAM_CALENDAR_UID=${Number(uid)}`,
      // scheduled jobs (mam-schedule): an app-served tool (registry kind `app`), the URL + the member's own credential + id, only while the tool is enabled for them
      ...(tools.includes('schedule') ? [`MAM_SCHEDULE_URL=${config.baseUrl}/api/bp/v1/schedule`, `MAM_SCHEDULE_CREDENTIAL=${scheduleCredential(uid)}`, `MAM_SCHEDULE_UID=${Number(uid)}`] : []),
      // amazon cart links (mam-amazon): same shape as schedule
      ...(tools.includes('amazon') ? [`MAM_AMAZON_URL=${config.baseUrl}/api/bp/v1/amazon`, `MAM_AMAZON_CREDENTIAL=${amazonCredential(uid)}`, `MAM_AMAZON_UID=${Number(uid)}`] : []),
      ...(connectEnabled() ? [`MAM_CONNECT_URL=${config.baseUrl}/api/bp/v1/connect`, `MAM_CONNECT_CREDENTIAL=${connectCredential(uid)}`, `MAM_CONNECT_UID=${Number(uid)}`] : []), // mam-connect (lib/relay.js)
      ...(/^[A-Za-z0-9._-]{1,40}$/.test(process.env.MAM_OPENCODE_VERSION || '') ? [`MAM_OPENCODE_VERSION=${process.env.MAM_OPENCODE_VERSION}`] : [])], // mam-model install: the OpenCode version for connected models (default latest)
    Labels: { 'mam.stack': prefix(), 'mam.uid': String(Number(uid)) },
    HostConfig: hc,
  };
}

const STATUS = { running: 'RUNNING', created: 'PENDING', restarting: 'PENDING' };
// The neutral describe shape for one inspect result.
export function shape(c, h = undefined) {
  const st = c.State || {};
  const nets = c.NetworkSettings?.Networks || {};
  const status = STATUS[st.Status] || 'STOPPED';
  return {
    id: String(c.Name || '').replace(/^\//, ''), host: h ? hosts.label(h) : HOST, status,
    address: status === 'RUNNING' ? ((nets[network()] || nets[lanNetwork()])?.IPAddress || '') : '',
    reason: status === 'STOPPED' ? (st.Error || (st.OOMKilled ? 'out of memory' : `exited ${st.ExitCode ?? ''}`.trim())) : '',
    startedAt: st.StartedAt && !st.StartedAt.startsWith('0001') ? Math.floor(new Date(st.StartedAt).getTime() / 1000) : 0,
  };
}

const cache = new Map(); // uid -> { at, val }
const forget = (uid) => { cache.delete(Number(uid)); };
export const resetCache = () => cache.clear();

// The member's container as Docker sees it, or null when there is none.
export async function describe(uid, fresh = false) {
  uid = Number(uid);
  const c = cache.get(uid);
  if (!fresh && c && Date.now() - c.at < CACHE_MS) return c.val;
  const h = hostOf(uid);
  if (!(await host.at(h).ready())) return null; // the member's sandbox host is stopped (host.js): nothing runs, and a look must not start it
  const r = await call(h, 'inspect', 'GET', `/containers/${containerName(uid)}/json`, undefined, [200, 404]);
  const val = r.status === 404 ? null : shape(r.body, h);
  cache.set(uid, { at: Date.now(), val });
  return val;
}

// The quota helper's script: the home directory (uid 1000, 0700) as XFS project <id> with a hard block limit. A NEW home is
// built under <dir>.new while root still owns it (project setup, chmod, then chown) and renamed into place, so the helper needs
// no DAC/FOWNER capability and a failed run leaves no half-made home; an existing home (tier change) only gets the new limit.
export function quotaScript(uid, limitBytes) {
  const d = `/homes/${prefix()}-u${Number(uid)}`;
  const id = projectId(uid);
  return `set -e; if [ ! -d ${d} ]; then rm -rf ${d}.new; mkdir ${d}.new; ` +
    `xfs_quota -x -c 'project -s -p ${d}.new ${id}' /homes >/dev/null; chmod 700 ${d}.new; chown ${1000 + idShift()}:${1000 + idShift()} ${d}.new; mv ${d}.new ${d}; fi; ` +
    `xfs_quota -x -c 'limit -p bhard=${Math.max(0, Math.floor(limitBytes / 1024))}k ${id}' /homes; ` +
    `xfs_quota -x -c 'quota -p -N ${id}' /homes`;
}

// A 404 on create = the image is not on the docker host (pruned, never built, or a wrong MAM_SANDBOX_IMAGE): an operator problem,
// logged here so it reaches the app log whatever the member saw (2026-11-08: the build host's nightly `docker image prune -a`
// ate the pinned image while the sandbox was hibernated; the member only saw "not set up yet").
function missingImage(where, img, r) {
  const e = new ApiError(422, 'mam_docker_image', `Docker ${where}: ${errText(r)} (image ${img}; MAM_SANDBOX_IMAGE=${image()})`);
  console.error(`sandbox image missing on the docker host: ${e.message}`);
  return e;
}

// The images this stack needs on the host: the base MAM_SANDBOX_IMAGE and every tool variant of it (deploy/build.sh builds them
// all). [{name, present}]; present is null when the lookup itself failed (never reported as missing).
// With several hosts: missing on ANY host that answers = false (and `missingOn` names those hosts), else present on one = true.
export async function images() {
  const names = [image(), ...variants().map((v) => variantImage(image(), v))];
  const all = hosts.list();
  const per = await Promise.all(all.map((h) => imagesOn(h, names)));
  if (per.length === 1) return per[0];
  return names.map((name, i) => {
    const seen = per.map((l) => l[i].present);
    const missingOn = all.filter((h, k) => seen[k] === false).map((h) => h.id);
    return missingOn.length ? { name, present: false, missingOn } : { name, present: seen.includes(true) ? true : null };
  });
}
async function imagesOn(h, names) {
  if (!(await host.at(h).ready())) return names.map((name) => ({ name, present: null })); // a stopped sandbox host: unknown, never "missing"
  return Promise.all(names.map(async (name) => {
    try {
      const r = await engine('GET', `/images/${encodeURIComponent(name)}/json`, undefined, onHost(h, undefined));
      return { name, present: r.status === 200 ? true : r.status === 404 ? false : null };
    } catch { return { name, present: null }; }
  }));
}

// Would this member's sandbox start right now? Asks the policy proxy to judge the EXACT create body (its dry-run path: nothing is
// created) and the host whether the member's image is present. '' = yes, else the reason. Run it before anything stops a sandbox
// (cli.js `sandbox restart`, deploy/roll.sh): a create the proxy refuses, or a missing image, otherwise shows up only AFTER the
// old container is gone - the member is locked out of the app's terminals with no way back from inside (2026-11-10).
export async function preflight(uid) {
  uid = Number(uid);
  let body;
  try { body = createBody(uid); } catch (e) { return `create body: ${e.message}`; }
  const h = hostOf(uid);
  try { await host.at(h).up(180000); } catch (e) { return e.message; } // the judge lives on the member's sandbox host: start it for the answer
  try {
    const r = await engine('POST', `/mam/check/containers/create?name=${containerName(uid)}`, body, onHost(h, undefined));
    if (r.status === 403) return errText(r);
    if (r.status !== 200 && r.status !== 404) return `create check: ${errText(r)}`; // 404 = a bare engine, no policy in front
    const i = await engine('GET', `/images/${encodeURIComponent(body.Image)}/json`, undefined, onHost(h, undefined));
    if (i.status === 404) return `image ${body.Image} is not on the docker host`;
    if (i.status !== 200) return `image check: ${errText(i)}`;
  } catch (e) { return `docker host: ${e.code || e.message}`; }
  return '';
}

// Run the quota helper to completion: the sandbox image as root (it carries xfsprogs), no network, only what quotactl needs.
const runQuotaHelper = (uid, limitBytes, h) => runHelper(uid, quotaScript(uid, limitBytes), h);

// Remove a member's home for good (cli.js delete-user): what the helper's own capabilities allow - take the tree over (CHOWN), open it
// up, delete it - and lift the project quota. Nothing to do when the home is not there.
export function removeHomeScript(uid) {
  const d = `/homes/${prefix()}-u${Number(uid)}`;
  // The helper is root WITHOUT DAC_OVERRIDE: it cannot even list the member's 700 home (`chown -R` died on "cannot read directory",
  // 2026-11-29). So take each directory over BEFORE reading it (CHOWN needs no read), top down; symlinks are never followed.
  return `set -e; own() { chown 0:0 "$1"; chmod u+rwx "$1"; for f in "$1"/* "$1"/.[!.]* "$1"/..?*; do if [ -d "$f" ] && [ ! -L "$f" ]; then own "$f"; fi; done; }; ` +
    `if [ -d ${d} ]; then own ${d}; rm -rf ${d}; fi; rm -rf ${d}.new; ` +
    `xfs_quota -x -c 'limit -p bhard=0 ${projectId(uid)}' /homes || true`;
}

// Stop the member's sandbox and delete their home. -> {home: 'removed'} (XFS homes mode) or {volume, left: true} (named-volume mode:
// the docker proxy has no volume delete; the operator removes it on the host with `docker volume rm <volume>`).
export const destroyHome = (uid) => gated(uid, true, () => { const h = hostOf(uid); return host.at(h).hold(() => destroyHomeNow(uid, h)); });
async function destroyHomeNow(uid, h) {
  uid = Number(uid);
  if (moved(uid, h)) throw MOVED;
  await stop(uid);
  // THE COPIES FIRST, the member's own home last: a copy that cannot be removed now stops the removal with everything of the member
  // still there (the caller keeps the account, and with it the id: no later account is ever given a directory that holds this one's files)
  await dropHomeCopies(uid);
  delUserKv(uid, KV_PROVISIONED);
  if (!homesRoot()) return { volume: volumeName(uid), left: true };
  await runHelper(uid, removeHomeScript(uid), h);
  return { home: 'removed' };
}
// Remove every copy of this member's home that a move left on ANOTHER host (kept for an undo, or half-made by a move that failed or
// whose mover died); their hosts are started for it. Throws mam_home_copy_left when one cannot be removed, and removes nothing of the
// member's own. Nothing is asked of any host for a member no move ever touched. Account removal calls this BEFORE anything else goes.
export async function dropHomeCopies(uid) {
  if (!hosts.moveRows(uid)) return;
  await (await import('../move.js')).dropCopies(uid);
}

/* ---- moving a home to another host (lib/move.js; the helpers and their fixed commands: runtime/copy.js) ---- */
const helperOpts = (uid) => ({ prefix: prefix(), image: image(), homes: homesRoot(), uid: Number(uid) });
// A NEW, empty home with the member's quota on the host h (the quota helper). Anything at that path already (a home, even an empty
// one) = code mam_move_target_not_empty and nothing is touched: a move only ever writes into a home it made itself.
// A failure carries `homeBegun: true` only when the helper's script RAN and ended badly past its first line (so nothing was at that
// path when it began, and whatever is there now it made): then, and only then, the caller may remove what is there. A helper that
// could not be made or started, or whose end was never heard, says nothing about what lies at that path: nothing is removed.
export async function makeHomeOn(uid, h) {
  const d = `/homes/${prefix()}-u${Number(uid)}`;
  try { await runHelper(uid, `if [ -e ${d} ] || [ -L ${d} ]; then echo mam-home-exists; exit 4; fi; ${quotaScript(uid, limitsOf(uid).storage)}`, h); } catch (e) {
    if (e?.exit === 4 || /mam-home-exists/.test(e?.message || '')) throw Object.assign(new ApiError(422, 'mam_move_target_not_empty', `Docker move: a home of this member is on host ${Number(h?.id ?? hosts.FIRST)} already: it was not touched`), { code: 'mam_move_target_not_empty' });
    if (Number.isInteger(e?.exit)) e.homeBegun = true;
    throw e;
  }
}
// A copy or a listing that was given up because its `signal` fired: the signal's own reason when it is an Error, else this.
const givenUp = (signal) => (signal.reason instanceof Error ? signal.reason : new ApiError(422, 'mam_docker_move', 'Docker move: given up'));
// Remove the member's home ON THE HOST h. The caller answers for h not being the host the member lives on.
export const removeHomeOn = (uid, h) => runHelper(uid, removeHomeScript(uid), h);
// Remove the member's home on the host h ONLY IF IT IS EMPTY (rmdir: nothing in a home is ever deleted by this), and the half-made
// `.new` beside it likewise; the project quota is lifted only when the home itself went. For a target home whose making was asked
// for and never heard of (lib/move.js, dirty 2): an empty directory there is that move's, anything with a file in it is not.
export function removeEmptyHomeScript(uid) {
  const d = `/homes/${prefix()}-u${Number(uid)}`;
  return `rmdir ${d}.new 2>/dev/null || true; if [ -d ${d} ] && [ ! -L ${d} ] && rmdir ${d} 2>/dev/null; then xfs_quota -x -c 'limit -p bhard=0 ${projectId(uid)}' /homes || true; fi`;
}
export const removeEmptyHomeOn = (uid, h) => runHelper(uid, removeEmptyHomeScript(uid), h);
// What is in the member's home on the host h: {entries, files, bytes, tree, data} (copy.js SUM), read-only.
// signal (an AbortSignal) = give the listing up when it fires: the helper is removed and the signal's reason is thrown.
export async function sumHome(uid, h, { timeoutMs = 3600000, signal = null } = {}) {
  const name = helperName(prefix(), 'movesum', uid);
  if (signal?.aborted) throw givenUp(signal);
  await remove(name, h);
  const c = await call(h, 'move', 'POST', `/containers/create?name=${name}`, helperBody('movesum', helperOpts(uid)), [201, 404]);
  if (c.status === 404) throw missingImage('move', image(), c);
  let off = () => {};
  try {
    await call(h, 'move', 'POST', `/containers/${name}/start`, undefined, [204]);
    const wait = call(h, 'move', 'POST', `/containers/${name}/wait`, undefined, [200], { timeoutMs });
    wait.catch(() => {}); // when the listing is given up nobody else hears how the wait ended (the helper's removal ends it)
    const w = await (signal ? Promise.race([wait, new Promise((_, no) => {
      const stop = () => no(givenUp(signal));
      if (signal.aborted) stop(); else { signal.addEventListener('abort', stop, { once: true }); off = () => signal.removeEventListener('abort', stop); }
    })]) : wait);
    const logs = await call(h, 'move', 'GET', `/containers/${name}/logs?stdout=1&stderr=1&tail=20`, undefined, [200]).catch(() => ({ body: '' }));
    const sum = parseSum(logs.body);
    if (Number(w.body?.StatusCode) !== 0 || !sum) throw new ApiError(422, 'mam_docker_move', `Docker move: the listing of the home on host ${Number(h?.id ?? hosts.FIRST)} failed (exit ${w.body?.StatusCode}): ${String(logs.body).replace(/[^\x20-\x7e]+/g, ' ').trim().slice(-300)}`);
    return sum;
  } finally { off(); await remove(name, h).catch(() => {}); }
}
// Copy the member's home from the host `from` into the EMPTY home on the host `to`: a tar read by a helper on one side, piped through
// this process (never more in memory than the two sockets' buffers, never a file here) into a helper that unpacks it on the other.
// The two hosts never talk to each other. maxBytes = the most the tar may be (0 = no cap). -> {bytes, sha256} of the tar.
// Throws with code mam_move_target_not_empty when the target home already holds something (nothing was written into it then).
// maxMs = the longest the copy may take in all (a source that sends a byte a minute never ends by the idle timeout alone).
// signal (an AbortSignal) = give the copy up when it fires: both helpers are stopped and removed and the signal's reason is thrown
// (what the unpacker wrote until then stays in the target home: the caller removes that home).
// A reader that ends badly over an entry its owner may not read (a mode-000 file or directory) throws code mam_move_unreadable and
// names the first such entries: the home is not copied until the member changes that, whoever asks.
export async function copyHome(uid, from, to, { maxBytes = 0, maxMs = 2 * 3600000, onBytes = null, onStart = null, signal = null } = {}) {
  const out = helperName(prefix(), 'moveout', uid), inn = helperName(prefix(), 'movein', uid);
  const text = (s) => String(s).replace(/[^\x20-\x7e]+/g, ' ').trim().slice(-300);
  if (signal?.aborted) throw givenUp(signal);
  await remove(out, from); await remove(inn, to);
  let src = null, dst = null;
  const pipe = new PassThrough();
  try {
    for (const [h, name, kind] of [[from, out, 'moveout'], [to, inn, 'movein']]) {
      const c = await call(h, 'move', 'POST', `/containers/create?name=${name}`, helperBody(kind, helperOpts(uid)), [201, 404]);
      if (c.status === 404) throw missingImage('move', image(), c);
    }
    // both are attached BEFORE either starts, so no byte is lost
    const open = async (h, name, kind, body) => {
      let s;
      try { s = await stream('POST', `/containers/${name}/attach?${ATTACH[kind]}`, onHost(h, { body })); } catch (e) { throw new ApiError(422, 'mam_docker_move', `Docker move: ${e.code || e.message}`); }
      if (s.status !== 200) { const parts = []; for await (const c of s.res) parts.push(c); throw new ApiError(422, 'mam_docker_move', `Docker move: attach ${kind} answered ${s.status}: ${text(Buffer.concat(parts))}`); }
      return s;
    };
    src = await open(from, out, 'moveout', null);
    dst = await open(to, inn, 'movein', pipe);
    await call(to, 'move', 'POST', `/containers/${inn}/start`, undefined, [204]);
    await call(from, 'move', 'POST', `/containers/${out}/start`, undefined, [204]);
    onStart?.();
    let bytes = 0, errOut = '', errHead = '', errIn = '', waiting = false, srcEnded = false, off = () => {};
    const hash = createHash('sha256');
    await new Promise((resolve, reject) => {
      let over = false;
      const fail = (e) => { if (over) return; over = true; reject(e); };
      if (signal) {
        const stop = () => fail(givenUp(signal));
        if (signal.aborted) return stop();
        signal.addEventListener('abort', stop, { once: true }); off = () => signal.removeEventListener('abort', stop);
      }
      const late = setTimeout(() => fail(new Error(`the copy took longer than ${Math.round(maxMs / 60000)} minutes: stopped`)), maxMs);
      late.unref?.();
      const feed = demux((b) => {
        if (over) return;
        bytes += b.length;
        if (maxBytes > 0 && bytes > maxBytes) return fail(new ApiError(422, 'mam_docker_move', `Docker move: the home is larger than its allowance lets it be (${maxBytes} bytes of archive): stopped`));
        hash.update(b); onBytes?.(bytes);
        if (!pipe.write(b) && !waiting) { waiting = true; src.res.pause(); pipe.once('drain', () => { waiting = false; src.res.resume(); }); }
      }, (b) => { const t = b.toString('utf8'); if (errHead.length < 4000) errHead += t; errOut = (errOut + t).slice(-600); }); // the head: the FIRST entries the reader could not read
      src.res.on('data', feed);
      src.res.on('end', () => { srcEnded = true; pipe.end(); });
      src.res.on('error', (e) => fail(new Error(`the source stream broke: ${e.code || e.message}`)));
      src.res.on('aborted', () => fail(new Error('the source stream broke off')));
      dst.res.on('data', demux(() => {}, (b) => { errIn = (errIn + b.toString('utf8')).slice(-600); }));
      dst.res.on('end', () => { clearTimeout(late); over = true; resolve(); });
      dst.res.on('error', (e) => fail(new Error(`the target stream broke: ${e.code || e.message}`)));
      dst.res.on('aborted', () => fail(new Error('the target stream broke off')));
      dst.req.on('error', (e) => { if (e.code !== 'EPIPE' && e.code !== 'ECONNRESET') fail(new Error(`the target stream broke: ${e.code || e.message}`)); }); // the unpacker ended first: its exit code says why
    }).finally(() => off()).catch(async (e) => {
      // the helpers' own words are worth more than "the stream broke": ask what the unpacker ended with
      src.res.destroy(); pipe.destroy(); dst.req.destroy();
      const wi = await call(to, 'move', 'POST', `/containers/${inn}/stop?t=0`, undefined, [204, 304, 404]).then(() => call(to, 'move', 'POST', `/containers/${inn}/wait`)).catch(() => null);
      if (Number(wi?.body?.StatusCode) === 3) throw Object.assign(new ApiError(422, 'mam_move_target_not_empty', 'Docker move: the target home is not empty: nothing was written into it'), { code: 'mam_move_target_not_empty' });
      throw e.code ? e : new ApiError(422, 'mam_docker_move', `Docker move: ${e.message}${errOut ? ` (source: ${text(errOut)})` : ''}${errIn ? ` (target: ${text(errIn)})` : ''}`);
    });
    if (!srcEnded) { src.res.destroy(); await call(from, 'move', 'POST', `/containers/${out}/stop?t=0`, undefined, [204, 304, 404]).catch(() => {}); } // the unpacker ended first: the reader has nobody to write to
    const wo = await call(from, 'move', 'POST', `/containers/${out}/wait`), wi = await call(to, 'move', 'POST', `/containers/${inn}/wait`);
    const co = Number(wo.body?.StatusCode), ci = Number(wi.body?.StatusCode);
    if (ci === 3) throw Object.assign(new ApiError(422, 'mam_move_target_not_empty', 'Docker move: the target home is not empty: nothing was written into it'), { code: 'mam_move_target_not_empty' });
    if (ci !== 0) throw new ApiError(422, 'mam_docker_move', `Docker move: writing the home failed (tar exit ${ci}): ${text(errIn)}`);
    if (co !== 0 || !srcEnded) {
      const un = unreadable(errHead);
      if (un.length) throw new ApiError(422, 'mam_move_unreadable', `Docker move: reading the home failed (tar exit ${co}): the home holds ${un.length > 3 ? 'entries' : un.length === 1 ? 'an entry' : `${un.length} entries`} its owner may not read (Permission denied): ${un.slice(0, 3).map((n) => text(n).slice(0, 80)).join(', ')}${un.length > 3 ? ', and more' : ''}. It is moved when they can be read or are gone`);
      throw new ApiError(422, 'mam_docker_move', `Docker move: reading the home failed (tar exit ${co}): ${text(errOut)}`);
    }
    return { bytes, sha256: hash.digest('hex') };
  } finally {
    src?.res.destroy(); dst?.req.destroy(); pipe.destroy();
    await remove(out, from).catch(() => {}); await remove(inn, to).catch(() => {});
  }
}

// The homes file system's block device. `LABEL=<label>` (a sandbox host apart from the app, whose device NAME can change at a
// reboot) = ask that host's proxy, which resolves the label where the disk is (dockerproxy.js GET /mam/info).
async function homesDevice(h) {
  const dev = env().MAM_SANDBOX_HOMES_DEVICE || '';
  if (!dev.startsWith('LABEL=')) return dev;
  const r = await call(h, 'quota', 'GET', '/mam/info', undefined, [200]);
  return String(r.body?.device || '');
}

async function runHelper(uid, script, h) {
  const dev = await homesDevice(h);
  if (!dev) throw new ApiError(422, 'mam_docker_quota', 'Docker quota: MAM_SANDBOX_HOMES needs MAM_SANDBOX_HOMES_DEVICE (its block device).');
  const name = `${prefix()}-quota-u${Number(uid)}`;
  await remove(name, h);
  const body = {
    Image: image(), User: '0', Entrypoint: ['sh', '-c'], Cmd: [script], Tty: true,
    Labels: { 'mam.stack': prefix(), 'mam.role': 'quota' },
    HostConfig: {
      Binds: [`${homesRoot()}:/homes`], Devices: [{ PathOnHost: dev, PathInContainer: dev, CgroupPermissions: 'rw' }],
      CapDrop: ['ALL'], CapAdd: ['SYS_ADMIN', 'CHOWN'], SecurityOpt: ['no-new-privileges:true'], NetworkMode: 'none',
      ...(idShift() > 0 ? { UsernsMode: 'host' } : {}),
    },
  };
  const c = await call(h, 'quota', 'POST', `/containers/create?name=${name}`, body, [201, 404]);
  if (c.status === 404) throw missingImage('quota', image(), c);
  try {
    await call(h, 'quota', 'POST', `/containers/${name}/start`, undefined, [204]);
    const w = await call(h, 'quota', 'POST', `/containers/${name}/wait`);
    const code = Number(w.body?.StatusCode);
    if (code !== 0) {
      const logs = await call(h, 'quota', 'GET', `/containers/${name}/logs?stdout=1&stderr=1&tail=5`, undefined, [200]).catch(() => ({ body: '' }));
      throw Object.assign(new ApiError(422, 'mam_docker_quota', `Docker quota: helper exited ${code}: ${String(logs.body).replace(/\s+/g, ' ').trim().slice(0, 300)}`), { exit: code });
    }
  } finally { await remove(name, h).catch(() => {}); }
}

// The member's home exists with the current tier's quota (0 = none) (idempotent); records the neutral provisioned marker
// {runtime, host, home | volume, storage (bytes, XFS mode only), at}. A tier change re-runs the quota helper at the next start.
export const provision = (uid) => gated(uid, false, async () => { const h = await homeHost(uid); return host.at(h).hold(() => provisionNow(uid, h)); });
async function provisionNow(uid, h) {
  uid = Number(uid);
  if (moved(uid, h)) throw MOVED; // the home is being copied, or lies on another host since this call began
  const cur = getUserKv(uid, KV_PROVISIONED, '') || null;
  const at = Math.floor(Date.now() / 1000);
  if (homesRoot()) {
    const storage = limitsOf(uid).storage; // 0 = unlimited_disk: the helper sets bhard=0, which xfs_quota reads as no limit (also lifts an earlier quota)
    if (cur?.home === homeDir(uid) && cur.storage === storage) return { home: cur.home };
    await runQuotaHelper(uid, storage, h);
    setUserKv(uid, KV_PROVISIONED, { runtime: 'docker', host: hosts.label(h), home: homeDir(uid), storage, at });
    hosts.record(uid);
    return { home: homeDir(uid) };
  }
  const vol = volumeName(uid);
  await call(h, 'volume', 'POST', '/volumes/create', { Name: vol, Labels: { 'mam.stack': prefix(), 'mam.uid': String(uid) } });
  if (cur?.volume !== vol) setUserKv(uid, KV_PROVISIONED, { runtime: 'docker', host: hosts.label(h), volume: vol, at });
  hosts.record(uid);
  return { volume: vol };
}

// The store helper (lib/storeMirror.js; docs/design/sandbox-host.md step 5): one container at a time, the base image as root WITHOUT any
// capability, on the restricted sandbox network (npm needs the internet), the shared store volume read-write. Returns what it printed.
// h = the host whose store volume is written (lib/storeMirror.js runs it once per host); none = host 1.
export async function runStoreHelper(script, args = [], { timeoutMs = 600000, host: h = hosts.byId(hosts.FIRST) || { id: hosts.FIRST } } = {}) {
  if (!(await host.at(h).ready())) throw new ApiError(422, 'mam_host_down', 'Docker store: the sandbox host is stopped.'); // the mirror never starts it
  const name = `${prefix()}-store`;
  await remove(name, h);
  const body = {
    Image: image(), User: '0', Entrypoint: ['sh', '-c'], Cmd: [script, 'store', ...args.map(String)], Tty: true,
    Labels: { 'mam.stack': prefix(), 'mam.role': 'store' },
    HostConfig: {
      Mounts: [{ Type: 'volume', Source: `${prefix()}-claude`, Target: '/opt/mam/claude' }],
      CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges:true'], NetworkMode: network(),
    },
  };
  const c = await call(h, 'store', 'POST', `/containers/create?name=${name}`, body, [201, 404]);
  if (c.status === 404) throw missingImage('store', image(), c);
  try {
    await call(h, 'store', 'POST', `/containers/${name}/start`, undefined, [204]);
    const w = await call(h, 'store', 'POST', `/containers/${name}/wait`, undefined, [200], { timeoutMs });
    const logs = await call(h, 'store', 'GET', `/containers/${name}/logs?stdout=1&stderr=1&tail=20`, undefined, [200]).catch(() => ({ body: '' }));
    const code = Number(w.body?.StatusCode);
    if (code !== 0) throw new ApiError(422, 'mam_docker_store', `Docker store: helper exited ${code}: ${String(logs.body).replace(/\s+/g, ' ').trim().slice(-300)}`);
    return String(logs.body);
  } finally { await remove(name, h).catch(() => {}); }
}

// Remove the container (stopped or not); a missing one is fine.
async function remove(name, h) {
  await call(h, 'remove', 'DELETE', `/containers/${name}?force=true`, undefined, [200, 204, 404]);
}

// HOST CAPACITY GATE (2026-11-29, for a site that is open to the public): MAM_SANDBOX_MEM_BUDGET (e.g. "6g"; unset/0 = no gate) is the
// memory the host may promise to RUNNING sandboxes in all. A start that would push the sum of the running members' tier memory limits
// (a no-limit tier counts as NO_LIMIT_COUNTS) past it is refused with code mam_host_full (exec.js startFailure -> the member's message)
// instead of overcommitting a host with no swap, where the OOM killer would take down everybody's terminals. A running sandbox is never
// touched; idle ones free their share when the sweep hibernates them.
export const NO_LIMIT_COUNTS = 2 * 1024 ** 3;
export const memBudget = () => bytes(env().MAM_SANDBOX_MEM_BUDGET || '') || 0;
// MAM_SANDBOX_MEM_PER (e.g. "450m"; unset = the tier limit): what ONE running sandbox counts against the budget. Measured 2026-12-13
// (node-app skill "Memory per session"): a working workspace uses 260-450 MiB of its 1 GiB limit, so counting the limit admits a fifth of
// what the host holds. A sandbox never counts for more than its own limit.
export const memPer = () => bytes(env().MAM_SANDBOX_MEM_PER || '') || 0;
// The budget of ONE host: host 1's is the setting; another host's is its row's (0 = the setting: hosts of one size share one number).
export const budgetOf = (h) => (h && Number(h.id) !== hosts.FIRST && Number(h.mem_budget) > 0 ? Number(h.mem_budget) : memBudget());
const share = (uid) => { const lim = limits(uid).memory || NO_LIMIT_COUNTS, per = memPer(); return per ? Math.min(lim, per) : lim; };
// What a list of running sandboxes ([{uid}]) counts against the budget, in bytes (the capacity counters' sample, lib/capacity.js).
export const counted = (list) => list.reduce((n, r) => n + share(r.uid), 0);
export async function admit(uid, h = hostOf(uid)) {
  if (overAllowance(uid)) { // the month's upload allowance (lib/netuse.js) is spent: no start until the 1st (exec.js startFailure -> mam_net_used)
    console.error(`sandbox: u${uid} refused - monthly network allowance used`);
    throw Object.assign(new Error('the monthly network allowance is used up'), { code: 'mam_net_used' });
  }
  const budget = budgetOf(h);
  if (!budget) return;
  const others = (await runningOn(h)).filter((r) => r.uid !== Number(uid)); // the gate is per host: what runs on the member's own
  const used = others.reduce((n, r) => n + share(r.uid), 0);
  if (used + share(uid) <= budget) { capacity.peak(others.length + 1, used + share(uid)); return; } // between two samples a start can pass the sampled peak
  console.error(`sandbox: host full - u${uid} refused (${Math.round(used / 1048576)} MB promised + ${Math.round(share(uid) / 1048576)} MB > budget ${Math.round(budget / 1048576)} MB)`);
  capacity.note('refused');
  hosts.noteRefused(h?.id ?? hosts.FIRST); // the rebalance rule (lib/move.js) looks for hosts that refused a start lately
  throw Object.assign(new Error('the host is full'), { code: 'mam_host_full' });
}

// The member's container is running (created + started when it is not). Returns the describe shape.
// patient = a caller nobody is waiting on (the page-open wake, the scheduler): it sits out a whole start of a stopped sandbox host.
export const ensure = (uid, { patient = false } = {}) => gated(uid, patient, async () => { const h = await homeHost(uid); return host.at(h).hold(() => ensureNow(uid, h), patient ? 300000 : undefined); });
async function ensureNow(uid, h) {
  uid = Number(uid);
  const cur = await describe(uid, true);
  if (cur && cur.status !== 'STOPPED') return cur;
  await admit(uid, h);
  return startSlot(h, () => startNow(uid, cur, h));
}

// STAGGERED STARTS (2026-12-13): at most MAM_SANDBOX_START_PARALLEL (default 2) sandboxes boot at the same moment, and a start keeps its
// slot until the sandbox's agent port answers (or MAM_SANDBOX_START_SETTLE_MS, default 15 s, has passed). Measured: 10 starts at once on
// a busy 2-processor host took the load to 56 and none of the 10 agents came up inside the callers' retry window. The rest wait in line
// (first come, first served); nothing is refused. Under `node --test` the settle wait defaults to off (the fake engine has no agent).
const startParallel = () => Math.max(1, Math.floor(Number(env().MAM_SANDBOX_START_PARALLEL) || 2));
const settleMs = () => { const v = env().MAM_SANDBOX_START_SETTLE_MS; return v !== undefined && v !== '' && Number(v) >= 0 ? Number(v) : (process.env.NODE_TEST_CONTEXT ? 0 : 15000); };
// The line is per HOST: it guards one machine's processors, and a slow start on one host never holds up a start on another.
const lines = new Map(); // host id -> { starting, queue }
const lineOf = (h) => { const id = Number(h?.id ?? hosts.FIRST); if (!lines.has(id)) lines.set(id, { starting: 0, queue: [] }); return lines.get(id); };
async function startSlot(h, fn) {
  const l = lineOf(h);
  if (l.starting >= startParallel()) { // the slot is handed over, `starting` stays counted
    const t0 = Date.now();
    await new Promise((go) => l.queue.push(go));
    capacity.queued(Date.now() - t0);
  }
  else l.starting++;
  try { return await fn(); } finally { const next = l.queue.shift(); if (next) next(); else l.starting--; }
}
const agentPort = () => (Number(process.env.MAM_CHATD_PORT) > 0 ? Number(process.env.MAM_CHATD_PORT) : 7682);
const portOpen = (address, port) => new Promise((done) => {
  const s = connect({ host: address, port });
  const end = (ok) => { s.destroy(); done(ok); };
  s.setTimeout(1000, () => end(false)); s.once('connect', () => end(true)); s.once('error', () => end(false));
});
export const _start = { portOpen }; // tests swap the probe
async function settle(uid) {
  const until = Date.now() + settleMs();
  while (Date.now() < until) {
    const t = await describe(uid, true).catch(() => null);
    if (!t || t.status === 'STOPPED') return; // gone again: nothing to wait for
    if (t.address && await _start.portOpen(t.address, agentPort())) return;
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function startNow(uid, cur, h) {
  await provisionNow(uid, h);
  const name = containerName(uid);
  if (cur) await remove(name, h); // a stopped leftover: recreate so the current image + limits apply
  if (moved(uid, h)) throw MOVED; // asked again with nothing awaited between this line and the create being sent
  let r = await call(h, 'create', 'POST', `/containers/create?name=${name}`, createBody(uid), [201, 404, 409]);
  if (r.status === 404) throw missingImage('create', imageFor(uid), r);
  if (r.status === 409) { forget(uid); return (await describe(uid, true)) || startNow(uid, null, h); } // a concurrent ensure won the race
  r = await call(h, 'start', 'POST', `/containers/${name}/start`, undefined, [204, 304]);
  forget(uid);
  capacity.note('starts');
  if (settleMs() > 0) await settle(uid);
  return (await describe(uid, true)) || { id: name, host: hosts.label(h), status: 'PENDING', address: '', reason: '', startedAt: 0 };
}

// Stop and remove the member's container (the home volume stays). Returns true.
export async function stop(uid) {
  const h = hostOf(uid);
  if (!(await host.at(h).ready())) { forget(uid); return true; } // a stopped sandbox host runs nothing
  await remove(containerName(uid), h);
  forget(uid);
  return true;
}

// Every running member container of this stack: [{id, uid, status, startedAt(epoch s)}].
// One host: its list, and a failed call rejects (as ever). Several hosts: each entry also says its `host` (the id); a host that is
// stopped runs nothing, and one whose list cannot be read is LEFT OUT (the others' members are still listed, `unreachable` on the
// returned array names it) - only when no host answers at all does the call reject.
export async function running() {
  const all = hosts.list();
  if (all.length === 1) return runningOn(all[0]);
  const per = await runningByHost(all);
  const failed = per.filter((p) => p.list === null);
  if (failed.length === per.length) throw failed[0].error;
  const out = per.flatMap((p) => (p.list || []).map((r) => ({ ...r, host: p.host.id })));
  Object.defineProperty(out, 'unreachable', { value: failed.map((p) => p.host.id), enumerable: false });
  return out;
}
// [{host, list | null (the list could not be read), error}] - one call per host, none stops another's (the sweeper's tick).
export async function runningByHost(all = hosts.list()) {
  return Promise.all(all.map((h) => runningOn(h).then((list) => ({ host: h, list }), (error) => ({ host: h, list: null, error }))));
}
// The running member containers on ONE host.
export async function runningOn(h) {
  if (!(await host.at(h).ready())) return [];
  const filters = encodeURIComponent(JSON.stringify({ label: [`mam.stack=${prefix()}`], status: ['running'] }));
  const r = await call(h, 'list', 'GET', `/containers/json?filters=${filters}`);
  const out = [];
  for (const c of Array.isArray(r.body) ? r.body : []) {
    const uid = Number(c.Labels?.['mam.uid']);
    if (!(uid > 0)) continue;
    out.push({ id: String(c.Names?.[0] || '').replace(/^\//, ''), uid, status: 'RUNNING', startedAt: Number(c.Created) || 0 });
  }
  return out;
}
