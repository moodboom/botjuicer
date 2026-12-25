// exec.js: the exec channel into a member's running sandbox (HTTP POST /exec to the in-sandbox agent mam-chatd, port 7682,
// per-member bearer secret; docs/design/portable-runtime.md P1) and the tmux probes built on it.
import { ApiError } from './posts.js';
import { chatdBase, secretFor } from './chatd.js';
import { configured, describe } from './sandbox.js';
import { config } from './config.js';

const SESSION_RE = /^claude-[A-Za-z0-9._-]+$/;
const RUN_RE = /^run:([0-9a-f-]{8,}-\d+)$/; // both halves or nothing: half an identity is no identity

// The one place (here and not sandbox.js: sandbox.js -> posts.js is an import cycle that deadlocked module evaluation) a failed sandbox start becomes the member's 422. A missing image is the OPERATOR's problem and says so
// (mam_sandbox_image; runtime/docker.js logged it, the sweeper's audit keeps logging it, the admin Claude Code card shows it);
// anything else is bp_claw_start_failed with docker's own text.
export function startFailure(e) {
  if (e?.code === 'mam_docker_image') {
    return new ApiError(422, 'mam_sandbox_image', 'Your sandbox cannot start: its image is missing on the server. This is a server-side problem, not yours, and it is flagged for the operator. Please try again later.');
  }
  if (e?.code === 'mam_host_full') { // runtime/docker.js admit(): the capacity gate
    return new ApiError(422, 'mam_host_full', 'All workspaces are in use right now. Yours will start as soon as one frees up: please try again in a few minutes.');
  }
  if (e?.code === 'mam_net_used') { // lib/netuse.js via runtime admit(): the month's upload allowance is spent
    return new ApiError(422, 'mam_net_used', `This month's network allowance is used up. It starts again on the 1st.${config.supportEmail ? ` Write to ${config.supportEmail} if you need more.` : ''}`);
  }
  if (e?.code === 'mam_host_starting') return new ApiError(422, 'mam_host_starting', 'Your workspace is starting. This takes about a minute: please try again shortly.'); // runtime/host.js: the workspace machine was stopped
  return new ApiError(422, 'bp_claw_start_failed', 'Could not start your sandbox: ' + e.message);
}

// Can this app tier open an exec channel at all? = the sandbox runtime is configured.
export const execAvailable = () => configured();

// One authenticated POST to the member's RUNNING sandbox agent: {r (the Response), j (its JSON body or null)}, or an ApiError
// (501 no runtime, 409 not running, 422 timeout / unreachable). The bearer secret travels in the header only.
const agentFail = (m) => new ApiError(422, 'mam_exec_failed', 'Sandbox exec failed: ' + String(m).replace(/\s+/g, ' ').slice(0, 300));
const agentTimeout = () => new ApiError(422, 'mam_exec_timeout', 'The sandbox exec channel timed out.');
async function agentPost(path, body, uid, timeoutS) {
  if (!execAvailable()) throw new ApiError(501, 'mam_exec_unavailable', 'No exec channel: the sandbox runtime is not configured.');
  const t = await describe(uid);
  if (!t || t.status !== 'RUNNING') throw new ApiError(409, 'mam_exec_not_running', 'The sandbox is not running.');
  let r;
  try {
    const base = await chatdBase(uid);
    r = await fetch(base + path, {
      method: 'POST', headers: { authorization: 'Bearer ' + secretFor(uid), 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, timeout_s: timeoutS }), signal: AbortSignal.timeout(timeoutS * 1000 + 2000),
    });
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw agentTimeout();
    throw agentFail(e?.cause?.code || e?.message || 'unreachable');
  }
  let j = null;
  try { j = await r.json(); } catch { /* not JSON */ }
  return { r, j };
}

// mam_sandbox_exec(): run a sh script inside the member's RUNNING task as the sandbox user, through mam-chatd POST /exec.
// {code, out[]} or an ApiError.
// stdin (optional string): fed to the script's standard input, so a secret never travels in the script text or argv. Nothing here logs
// the script or the stdin. An agent that predates stdin ignores it (the script then reads an empty stdin).
export async function exec(script, uid, timeoutS = 20, stdin = undefined) {
  const { r, j } = await agentPost('/exec', stdin === undefined ? { script } : { script, stdin: String(stdin) }, uid, timeoutS);
  if (!r.ok || !j?.ok) throw agentFail(j?.error || `agent answered ${r.status}`);
  if (j.timed_out) throw agentTimeout();
  return { code: Number(j.code), out: Array.isArray(j.out) ? j.out.map(String) : [] };
}

// One project operation in the member's RUNNING sandbox: {op, args} to the installed mam-ops through mam-chatd POST /ops, ONE request
// (docs/design/bridge-port.md). Resolves mam-ops's decoded object ({ok:true,...} or {ok:false,error}), or null when this sandbox cannot
// run the op yet (version skew during a roll: an agent without /ops, or a mam-ops that does not know the op) - the caller falls back.
export async function ops(op, args, uid, timeoutS = 20) {
  const { r, j } = await agentPost('/ops', { op, args }, uid, timeoutS);
  if (r.status === 404 || j?.error === 'mam_ops_unavailable') return null;
  if (!r.ok || !j?.ok) throw agentFail(j?.error || `agent answered ${r.status}`);
  if (j.timed_out) throw agentTimeout();
  if (typeof j.stdout !== 'string') return null; // not an /ops answer (an agent that answers every path the old way)
  let data = null;
  try { data = JSON.parse(j.stdout); } catch { /* reported below */ }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw agentFail('mam-ops output unparseable: ' + j.stdout.slice(-200));
  return data.unsupported ? null : data;
}

// Run a probe script and return its lines, or null when the channel is unavailable or failed.
async function probe(script, uid) {
  try { return (await exec(script, uid)).out; } catch { return null; }
}

// mam_sandbox_tmux_sessions(): [{name, cwd, cmd}] for claude-* sessions in the task, or null (caller falls back).
export async function tmuxSessions(uid) {
  // The first line names THIS RUN of the container: the kernel's boot id + the start tick of its PID 1. It changes with every start of
  // the container and every reboot of its host, and comes with the scan itself (no extra call). The array carries it as `.run` ('' when
  // it could not be read): clawLive's "this session has ended" rule only trusts a scan of the same run that saw the session.
  const lines = await probe('echo "run:$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)-$(sed "s/.*) //" /proc/1/stat 2>/dev/null | cut -d" " -f20)"; tmux -L claw ls -F "#{session_name}:#{session_path}:#{pane_current_command}" 2>/dev/null | grep "^claude-"; true', uid);
  if (!lines) return null;
  const out = [];
  Object.defineProperty(out, 'run', { value: '', writable: true }); // not enumerable: the array stays a plain list of sessions to every other reader
  for (const l of lines) {
    const r = RUN_RE.exec(l);
    if (r) { out.run = r[1]; continue; }
    const f = l.split(':');
    if (f.length < 2 || !SESSION_RE.test(f[0])) continue;
    out.push({ name: f[0], cwd: f[1], cmd: f.slice(2).join(':') });
  }
  return out;
}

// Memory a new session could still use, in MB, or null when it cannot be read (the caller then allows the start). Two bounds, the
// smaller wins: the docker host (MemAvailable + SwapFree; /proc/meminfo in a container without a memory limit shows the host) and
// the sandbox's own cgroup limit when it has one (memory.max - memory.current, the page cache given back).
const MEM_PROBE = 'echo MEMPROBE; grep -E "^(MemAvailable|SwapFree):" /proc/meminfo; echo "max $(cat /sys/fs/cgroup/memory.max 2>/dev/null)"; '
  + 'echo "cur $(cat /sys/fs/cgroup/memory.current 2>/dev/null)"; grep -E "^file " /sys/fs/cgroup/memory.stat 2>/dev/null; true';
export async function memHeadroom(uid) {
  const lines = await probe(MEM_PROBE, uid);
  if (!lines) return null;
  const v = {};
  for (const l of lines) { const m = /^(\S+?):?\s+(\d+)/.exec(l); if (m) v[m[1]] = Number(m[2]); }
  if (!Number.isFinite(v.MemAvailable)) return null;
  let free = (v.MemAvailable + (v.SwapFree || 0)) / 1024; // kB -> MB
  if (v.max > 0 && Number.isFinite(v.cur)) free = Math.min(free, (v.max - v.cur + (v.file || 0)) / 1048576);
  return Math.max(0, Math.round(free));
}

// mam_sandbox_tmux_kill(): kill one session with an exact-match target (`=NAME`; the -oc twin survives). Name pre-validated.
export async function tmuxKill(name, uid) {
  if (!SESSION_RE.test(name)) throw new ApiError(400, 'bp_claw_session', 'Not a claw session.');
  await exec(`tmux -L claw kill-session -t "=${name}" 2>&1 || true`, uid);
  return true;
}

// The sign-in terminal's end (clawLive.closeLoginSession): since the login-only entry (sandbox/bin/claw-attach) the sign-in runs on a
// tmux server of its own (`-L claw-login`, one session, never a Claude session) that ends by itself when a login exists; this ends one
// that is still waiting, and the full session of that name an older claw-attach started on the `claw` server. One exec.
export async function tmuxKillLogin(name, uid) {
  if (!SESSION_RE.test(name)) throw new ApiError(400, 'bp_claw_session', 'Not a claw session.');
  await exec(`tmux -L claw kill-session -t "=${name}" 2>&1 || true; tmux -L claw-login kill-server 2>/dev/null || true`, uid);
  return true;
}

// New (sweep): [{name, attached:int, activity:epoch}] for claude-* sessions, or null on a failed probe.
export async function tmuxActivity(uid) {
  return (await activityProbe(uid))?.sessions ?? null;
}
// The sweep's ONE probe round trip: the claude-* sessions AND the sandbox's transmitted-bytes counter (eth0 tx_bytes, read inside the
// container's own network namespace by the exec agent, so it works the same with a local or a proxied docker). {sessions, tx (null when unreadable)} or null on a failed probe.
export async function activityProbe(uid) {
  const lines = await probe('echo "NETTX:$(cat /sys/class/net/eth0/statistics/tx_bytes 2>/dev/null)"; tmux -L claw ls -F "#{session_name}:#{session_attached}:#{session_activity}" 2>/dev/null | grep "^claude-"; true', uid);
  if (!lines) return null;
  const out = [];
  let tx = null;
  for (const l of lines) {
    const n = /^NETTX:(\d+)$/.exec(l);
    if (n) { tx = Number(n[1]); continue; }
    const m = /^(claude-[A-Za-z0-9._-]+):(\d+):(\d+)$/.exec(l);
    if (m) out.push({ name: m[1], attached: Number(m[2]), activity: Number(m[3]) });
  }
  return { sessions: out, tx };
}
