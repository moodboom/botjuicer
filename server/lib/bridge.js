// bridge.js: the project bridge (project folders and files, claw ops, upload, usage) + the host list. Every op is ONE agent request
// (lib/exec.js ops()) to the sandbox's installed mam-ops (sandbox/bin/mam-ops); there is no child process and no bash bridge any more
// (docs/design/bridge-port.md, done). projectBridge(payload, uid) derives the target sandbox and projectDir from uid and the validated path
// only, never from request input. A sandbox whose mam-ops/agent cannot run an op yet (version skew during a roll) is retried for ~12 s,
// then reported as the distinct 422 mam_ops_updating - never as a failed save.
import { ApiError } from './posts.js';
import { SANDBOX_HOST, configured, ensure, seatNum, sessionFor, validProjectPath } from './sandbox.js';
import { exec, ops, startFailure } from './exec.js';

// The hosts a project's active host may be set to: only the virtual `sandbox` host, once the runtime is configured
// (the LAN ssh host list, Windows dual-boot and Wake-on-LAN were retired 2026-11-04, docs/design/portable-runtime.md).
export const clawHosts = () => (configured() ? [SANDBOX_HOST] : []);

const bad = (code, msg) => new ApiError(422, code, msg); // 422, never 5xx: a proxy would swallow the JSON body

// Make the member's sandbox answerable. wake (the ops of WAKES): start a stopped sandbox first, then wait up to ~10 s for mam-chatd to answer;
// otherwise a sandbox that is not running is exec.js's 409 mam_exec_not_running.
// A caller that is about to start something in the workspace anyway (a session start) may wake it first: folderGone.js foldersMissing({wake}).
export const wakeAgent = (uid) => awaitAgent(uid, true);
async function awaitAgent(uid, wake) {
  if (!configured()) throw new ApiError(501, 'mam_exec_unavailable', 'No exec channel: the sandbox runtime is not configured.');
  if (wake) {
    try { await ensure(uid); } catch (e) { throw startFailure(e); } // a missing image is the operator's problem and says so
  }
  for (let i = 0; ; i++) {
    try { await exec('true', uid, 5); break; } catch (e) {
      if (!wake || i >= 40 || e.code === 'mam_exec_not_running') throw e;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

// The agent-side budget per op (seconds; the agent caps an /exec at 120 s, an /ops at 600 s). claw_heal matches the bash run_remote 120.
// A CLONE of a missing folder (mam-ops project_clone: a temporary sibling directory renamed into place on success; git itself is cut at 540 s
// inside the op) gets its own, longer budget than the default: a large repository must not be killed half way. Under the agent's 600 s cap.
export const CLONE_OP_S = 590;
const OP_TIMEOUT_S = { connect_probe: 50, claw_sync: 100, upload: 100, claude_usage: 60, claw_heal: 120, project_create: 40, project_clone: CLONE_OP_S, seat_create: 115, seat_remove: 40, seat_origin: 50, seat_status: 30, project_files: 25, project_file: 40, project_links: 25, project_move: 45, project_relocate_status: 30, project_delete: 45, archive_create: 40, archive_list: 40, archive_read: 40, archive_restore: 40, archive_delete: 30, repo_check: 25, repo_link: 100, repo_key: 30, ssh_pubkey: 10, ssh_keygen: 30, connect_key: 30, connect_sync: 30, model_probe: 100, source_key: 30, source_check: 25, source_add: 115, source_list: 25, source_remove: 40 };
// A folder move (project_relocate, and the recover that finishes or reverses one) gets minutes, by its number of folders, up to RELOC_MAX_S
// (the agent caps /ops at the same 600 s): every folder's sessions are closed and the folders and records renamed. Killed at the end of it
// anyway, the op's journal says where it stood (lib/folderMove.js asks project_relocate_status).
export const RELOC_MAX_S = 600;
export const relocTimeoutS = (args = {}) => Math.min(RELOC_MAX_S, 60 + 30 * (Array.isArray(args.moves) ? args.moves.length : 10));
const timeoutOf = (op, args) => (op === 'project_relocate' || op === 'project_relocate_recover' ? relocTimeoutS(args) : OP_TIMEOUT_S[op] || 20);
// NEVER sent twice: an op that is not idempotent (project_relocate: a second run of a move that ran fails, and a move that happened would
// be reported as failed). Its caller asks project_relocate_status instead.
const ONCE = new Set(['project_relocate']);
// An op of this list may find the sandbox stopped (or its agent still booting): it wakes it. Claw ops never wake.
// repo_key wakes only to MAKE a key: the settings read of "does this clone use its own key" must never start a stopped sandbox.
const WAKES = (op, args = {}) => (op === 'repo_key' && !!args.create) || ['project_create', 'project_clone', 'project_trust', 'seat_create', 'seat_remove', 'project_files', 'project_file', 'project_move', 'project_delete', 'repo_check', 'ssh_pubkey', 'ssh_keygen'].includes(op) || String(op).startsWith('source_') || String(op).startsWith('archive_');
// POLLED ops: never wake a sandbox, never wait out version skew. A sandbox that is not running (or cannot run the op yet) answers the quiet
// "nothing new" instead of an error, so the open page's poll costs nothing and shows nothing.
const QUIET = { project_links: { ok: true, added: 0, paths: [] }, repo_key: { ok: true, key: '', created: false, in_use: false } };
const quietFor = (op, args) => (op === 'repo_key' && args.create ? undefined : QUIET[op]); // repo_key is polled only when it just reads
// The failures that mean "the agent was not reached" (nothing ran: not running, connection refused/reset while it boots): worth one wake + retry. An answer from the agent is NOT.
const notReached = (e) => e?.code === 'mam_exec_not_running' || (e?.code === 'mam_exec_failed' && !/mam-ops output|answered|unauthorized|too large/.test(e.message));

// Version skew: ops() resolves null when the sandbox cannot run the op yet. A running agent hot-restarts onto a new product version within
// ~10 s once idle, so retry over ~12 s (SKEW_RETRIES x delay), then give the distinct, retryable mam_ops_updating.
// MAM_OPS_RETRY_MS is TESTS ONLY (the delay between retries in ms, read at call time).
const SKEW_RETRIES = 6;
const skewDelayMs = () => { const v = process.env.MAM_OPS_RETRY_MS; return v !== undefined && v !== '' && Number(v) >= 0 ? Number(v) : 2000; };
const updating = () => new ApiError(422, 'mam_ops_updating', 'Your workspace is updating. Try again in a few seconds.');

async function runOp(op, args, uid) {
  const t = timeoutOf(op, args);
  try { return await ops(op, args, uid, t); } catch (e) {
    if (ONCE.has(op) || !WAKES(op, args) || !notReached(e)) throw e;
    await awaitAgent(uid, true); // ONE request when the sandbox runs; only a stopped/booting one costs the wake + a retry
    return ops(op, args, uid, t);
  }
}

// Decoded {ok:true,...} or ApiError 422 with the bridge's own message. uid is required (host `sandbox` only).
export async function projectBridge(payload, uid) {
  if (payload.host !== SANDBOX_HOST || !(uid > 0)) throw new ApiError(400, 'bp_claw_host', 'Unknown host.');
  if (payload.fullPath && !validProjectPath(payload.fullPath)) throw new ApiError(400, 'bp_bad', 'Bad project path.'); // before waking anything
  const { op, host: _host, seat, ...args } = payload; // `seat` (1 default | 2): which clone of the project an op acts on (second seat, docs/design/second-seat.md)
  // from the validated path only; the seat_* and source_* ops always get seat 1's dir and derive seat 2's themselves (source_list reads
  // seat 2's clone when told `seat: 2`, which is passed through to the op for the source_* ops only)
  const isSource = String(op).startsWith('source_');
  if (args.fullPath) args.projectDir = sessionFor(args.fullPath, isSource ? 1 : seatNum(seat)).cwd;
  if (isSource && seatNum(seat) === 2) args.seat = 2;
  const quiet = quietFor(op, args);
  let data;
  try { data = await runOp(op, args, uid); } catch (e) { if (quiet && (e?.code === 'mam_exec_not_running' || e?.code === 'mam_exec_unavailable' || notReached(e))) return { ...quiet }; throw e; }
  if (!data && quiet) return { ...quiet };
  // null = this sandbox could not run the op (nothing ran: an old agent or mam-ops), so even a ONCE op is sent again here
  for (let i = 0; !data && i < SKEW_RETRIES; i++) {
    await new Promise((r) => setTimeout(r, skewDelayMs()));
    data = await runOp(op, args, uid);
  }
  if (!data) throw updating();
  if (!data.ok) throw bad('bp_bridge_failed', data.error || 'bridge failed');
  return data;
}
