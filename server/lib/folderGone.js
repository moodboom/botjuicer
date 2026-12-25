// folderGone.js: a task whose stored folder is not in the workspace any more (moved or renamed by hand, outside the app). 2026-12-22:
// REPORT it on the task ("this task's folder is gone") and never rename the task from the folder, never adopt another folder by itself.
// How it is learned, cheapest first, none of them waking a sleeping workspace for it:
//   - the Files listing of the task view (routes/projects.js filesGet: the op already asks the workspace for that folder) answers `gone: true`;
//   - a session start (routes/claw.js start) in a registered folder that is gone is refused with a plain line (claw-attach would make an empty one);
//   - `node server/cli.js tree-check` looks at the disk per member while the workspace answers (foldersMissing; its own kind of finding).
// The one action on the page: forget the dead folder (forgetGoneFolder), after which the task is a task without files and the page's own choice
// (open a terminal / attach a file: projectGrow) makes a new folder named from its title. The member picks nothing else: the files may be
// anywhere, so we never guess.
import { all, get, run, tx } from './db.js';
import { projectBridge, wakeAgent } from './bridge.js';
import { SANDBOX_HOST } from './sandbox.js';
import { ApiError, bumpRev, ownedPost } from './posts.js';
import { moveRunning, pendingList, pendingTouching, reconcile, reconcileLocked, withMoveLock } from './folderMove.js';
import { pinDirectories } from './dirPins.js';
import { deliverContext, registryRemote, validRemote } from './registry.js';

export const goneMessage = (path) => `This task's folder is gone (${path}). It may have been moved or renamed outside the app.`;
// A project that has a repository address and no folder in the workspace was never cloned here (added by its address), or its folder was
// lost or moved by hand: it is not "gone", its files are one clone away (2026-12-22). The page offers that ONE
// action; the line says both truths (review fix A6, 2026-12-23).
export const notClonedMessage = () => 'This project\u2019s files are not in your workspace yet. They may also have been moved or renamed outside the app.';
// What a session start says for a registered folder that is not in the workspace: it never makes or clones one by itself (a folder the member
// moved by hand may hold work that a fresh clone at its place would hide); the task's Files holds the one action.
export const notStartedError = async (uid, path) => ((await cloneAddress(uid, path))
  ? new ApiError(409, 'bp_not_cloned', `${notClonedMessage()} Open the task's Files: it offers the clone.`)
  : new ApiError(409, 'bp_folder_gone', `${goneMessage(path)} Open the task's Files and start a new folder there.`));
// The clone address of a MISSING registered folder ('' = none: then it is "gone"): the address stored on the task's folder record, never
// another repository that merely has the same path (review fix A7: a local-only folder acme/website deleted by hand must not be offered the
// member's unrelated GitHub repository acme/website). Async for its callers.
export async function cloneAddress(uid, path) {
  const r = registryRemote(uid, path);
  return r && validRemote(r) ? r : '';
}
const MSG_MOVING = 'An earlier move of this folder has not finished yet. Try again in a moment.';
export const movePendingError = (reason = '') => new ApiError(409, 'bp_move_pending', reason ? `${MSG_MOVING} (${String(reason).replace(/\.$/, '')}.)` : MSG_MOVING);
// A pending folder move of this member that TOUCHES `path` (the same folder, one above it or inside it) is settled first (put the workspace back to what
// the database says: lib/folderMove.js reconcile; not while a move of the member is running), and refused in plain words with reconcile's own reason when
// it cannot be settled now. A pending move of OTHER folders never blocks this one (review round 2, item 4: `node server/cli.js moves <email>` lists and drops).
// locked: the caller holds the member's move lock already.
export async function settleMoves(uid, { locked = false, path = '' } = {}) {
  const touching = () => (path ? pendingTouching(uid, path) : pendingList(uid));
  if (!touching().length) return;
  if (!locked && moveRunning(uid)) throw movePendingError();
  let reason = '';
  try { await (locked ? reconcileLocked(uid) : reconcile(uid)); } catch (e) { reason = e?.message || ''; }
  if (touching().length) throw movePendingError(reason);
}
// Is `path` really missing? The workspace says so; a move of this member that touches it and is pending (or busy) could be the reason (folders half
// way), so it is settled and the folder looked at again before the answer. -> true | false | null (the workspace did not answer). Throws bp_move_pending.
export async function recheckMissing(uid, path, { wake = false, locked = false } = {}) {
  let gone = await foldersMissing(uid, [path], { wake, strict: true });
  if (gone === null) return null;
  if (!gone.has(path)) return false;
  if (pendingTouching(uid, path).length) {
    await settleMoves(uid, { locked, path });
    gone = await foldersMissing(uid, [path], { strict: true });
    if (gone === null) return null;
    if (!gone.has(path)) return false;
  }
  return true;
}

// ---- the clone of a missing folder runs OUTSIDE the member's move lock (review round 2, item 3) ----
// The member's lock is held only to look at the folder again and to start the clone; the transfer (up to 590 s) runs in the background of the server and
// is told to the page by STATE: per member and path { state: 'running' | 'failed', started (s), error }. A clone already running for a path is never
// started twice (project_clone's own flock + atomic rename serialise one path in the workspace too); the state lives in this process, so a page reload
// finds it, a server restart forgets it (the folder is then looked at: missing = "Clone it" again, and the workspace's own lock refuses a second one).
// cloneTuning: how a clone whose op call failed is watched (the op may still run): probe every pollMs for up to maxMs.
export const cloneTuning = { pollMs: 5000, maxMs: 12 * 60 * 1000 };
const cloning = new Map();
const ckey = (uid, path) => `${uid}:${path}`;
export const cloneStateOf = (uid, path) => { const s = cloning.get(ckey(uid, path)); return s ? { state: s.state, started: s.started, error: s.error } : null; };
export const clearCloneState = (uid, path) => { cloning.delete(ckey(uid, path)); };
const knownFolders = (uid) => all('SELECT full_path FROM task_dir WHERE uid = :uid LIMIT 5000', { uid }).map((d) => d.full_path);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Start the clone of registered folder `path` in the background (state 'running' at once). -> the state (a clone already running is returned as it is).
export function startClone(uid, path, url) {
  const k = ckey(uid, path), cur = cloning.get(k);
  if (cur && cur.state === 'running') return cur;
  const st = { state: 'running', started: Math.floor(Date.now() / 1000), error: '' };
  cloning.set(k, st);
  runClone(uid, path, url, st).catch(() => {});
  return st;
}
async function runClone(uid, path, url, st) {
  const probe = async () => { try { return await projectBridge({ op: 'project_clone', host: SANDBOX_HOST, fullPath: path, cloneUrl: url, probe: true }, uid); } catch { return null; } };
  const done = () => { if (cloning.get(ckey(uid, path)) === st) cloning.delete(ckey(uid, path)); bumpRev(uid); deliverContext(uid, path).catch(() => {}); };
  try {
    await projectBridge({ op: 'project_clone', host: SANDBOX_HOST, fullPath: path, cloneUrl: url, known: knownFolders(uid) }, uid);
    return done();
  } catch (e) {
    // the call failed (its answer timed out, the workspace stopped answering) while the clone may still run, or has landed: look at the workspace before saying it failed
    let lastErr = e;
    for (let waited = 0; ; waited += cloneTuning.pollMs) {
      const p = await probe();
      if (p && p.present) return done(); // it landed after all
      if (!p || !p.running || waited >= cloneTuning.maxMs) break; // cannot ask, or nothing runs any more, or it runs for too long
      await sleep(cloneTuning.pollMs); // a clone (this one, whose call failed, or another's) still holds the path: keep watching
    }
    let why = '';
    try { why = (await projectBridge({ op: 'repo_check', host: SANDBOX_HOST, url }, uid)).error || ''; } catch { /* the clone error alone is fine */ }
    st.state = 'failed';
    st.error = `The project could not be cloned. ${why ? `Git said: ${why}` : String(lastErr?.message || '')}`.trim();
    bumpRev(uid);
  }
}
// POST todo/<id>/folder/clone: the page's one action on a project that is not cloned yet. Under the member's move lock ONLY to look at the folder again
// (two tabs: the second finds the clone running, or the folder there, and starts nothing); answers at once: { cloning: true, started } while it runs.
export const cloneTaskFolder = (uid, id) => withMoveLock(uid, async () => {
  const t = ownedPost(uid, id, 'todo');
  if (!t || t.status === 'trash') throw new ApiError(404, 'bp_not_found', 'No such task.');
  const d = get('SELECT full_path FROM task_dir WHERE todo = :id AND uid = :uid', { id: t.id, uid });
  if (!d) throw new ApiError(409, 'bp_no_folder', 'This task has no folder.');
  const cur = cloning.get(ckey(uid, d.full_path));
  if (cur && cur.state === 'running') return { ok: true, id: t.id, path: d.full_path, cloned: false, cloning: true, started: cur.started };
  const m = await recheckMissing(uid, d.full_path, { wake: true, locked: true });
  if (m === null) throw new ApiError(503, 'bp_workspace_asleep', 'Your workspace did not answer. Try again in a moment.');
  if (!m) { clearCloneState(uid, d.full_path); return { ok: true, id: t.id, path: d.full_path, cloned: false }; }
  const url = await cloneAddress(uid, d.full_path);
  if (!url) throw new ApiError(409, 'bp_no_remote', 'This project has no repository address to clone from.');
  const st = startClone(uid, d.full_path, url);
  return { ok: true, id: t.id, path: d.full_path, cloned: false, cloning: true, started: st.started };
});
// the message of the workspace op project_files for a folder that is not there
export const isMissingError = (e) => /not in your workspace yet/i.test(String(e?.message || ''));

// Read-only: which of `paths` are not folders in the workspace (op project_relocate_status looks at the disk and changes nothing; it does not
// wake a stopped workspace unless the caller says `wake`: a session start does, it wakes it next anyway). -> a Set of the missing paths, or null when
// the workspace did not answer (asleep, updating): then nothing is known. The op says `busy` while a folder move or its recovery runs: folders may
// be half way then, so a missing one is not believed (null; strict: 409 bp_move_pending, the answer of the callers that act on it).
export async function foldersMissing(uid, paths, { wake = false, strict = false } = {}) {
  if (wake) { try { await wakeAgent(uid); } catch { return null; } } // only a caller that starts something in the workspace anyway
  const list = [...new Set(paths)].filter(Boolean);
  const gone = new Set();
  if (!list.length) return gone;
  let busy = false;
  try {
    for (let i = 0; i < list.length; i += 50) {
      const chunk = list.slice(i, i + 50);
      const r = await projectBridge({ op: 'project_relocate_status', host: SANDBOX_HOST, moves: chunk.map((p) => ({ from: p, to: `${p}-gone-probe` })) }, uid);
      if (!Array.isArray(r?.moves) || r.moves.length !== chunk.length) return null;
      if (r.busy) busy = true;
      r.moves.forEach((m, j) => { if (m.from_exists === false) gone.add(chunk[j]); });
    }
  } catch { return null; }
  if (busy && gone.size) { if (strict) throw movePendingError(); return null; }
  return gone;
}

// The registered folders inside the missing folder `path` that are missing too: [path] (the notice before the press says how many go with it). null = unknown.
export async function innerGone(uid, path) {
  const rows = all('SELECT full_path FROM task_dir WHERE uid = :uid ORDER BY full_path', { uid }).filter((r) => r.full_path.startsWith(`${path}/`));
  if (!rows.length) return [];
  const gone = await foldersMissing(uid, rows.map((r) => r.full_path));
  return gone === null ? null : rows.map((r) => r.full_path).filter((x) => gone.has(x));
}
// The folder of this member's task `id` leaves it (the task and everything under it stay); only when the workspace confirms the folder is gone,
// and no earlier folder move is still pending (it is settled first; else refused: the record and the jobs must not go while a move may put the folder
// back). The folders of tasks beneath it that are registered INSIDE the dead folder are probed in the same call: the ones that are missing too go
// with it (the answer says how many); when one of them is still there the folder is not really gone: refused. Scheduled jobs of the
// folders that go with it are KEPT and switched off (they cannot run without the folder; `jobs_off` says how many). Nothing is written for a task that still has folders beneath it
// elsewhere but the directory pins the tree already reads (lib/dirPins.js); never `_dir_name` (that makes a plain task a free directory task).
export const forgetGoneFolder = (uid, id) => withMoveLock(uid, async () => {
  const t = ownedPost(uid, id, 'todo');
  if (!t || t.status === 'trash') throw new ApiError(404, 'bp_not_found', 'No such task.');
  const d = get('SELECT full_path FROM task_dir WHERE todo = :id AND uid = :uid', { id: t.id, uid });
  if (!d) throw new ApiError(409, 'bp_no_folder', 'This task has no folder.');
  await settleMoves(uid, { locked: true, path: d.full_path });
  const inner = all('SELECT todo, full_path FROM task_dir WHERE uid = :uid AND full_path LIKE :p ESCAPE \'\\\' ORDER BY full_path', { uid, p: `${d.full_path.replace(/[\\%_]/g, '\\$&')}/%` });
  const gone = await foldersMissing(uid, [d.full_path, ...inner.map((r) => r.full_path)], { strict: true });
  if (gone === null) throw new ApiError(503, 'bp_workspace_asleep', 'Your workspace did not answer, so it is not known whether the folder is gone. Try again in a moment.');
  if (!gone.has(d.full_path)) throw new ApiError(409, 'bp_folder_here', 'The folder is there after all.');
  if (inner.some((r) => !gone.has(r.full_path))) throw new ApiError(409, 'bp_folder_here', 'A folder inside it is still in your workspace, so this folder is not gone.');
  const goes = [{ todo: t.id, full_path: d.full_path }, ...inner];
  let jobsOff = 0;
  tx(() => {
    for (const r of goes) {
      // scheduled jobs are NEVER deleted by this action (review round 2, item 2): they cannot run without the folder, so they are switched off and kept
      jobsOff += run("UPDATE jobs SET enabled = 0, last_note = 'switched off: its folder is gone', updated_at = :t WHERE uid = :uid AND project = :fp AND enabled = 1", { uid, fp: r.full_path, t: Math.floor(Date.now() / 1000) }).changes;
      run('DELETE FROM task_dir WHERE todo = :id', { id: r.todo });
    }
    // folders of tasks beneath that are registered elsewhere: the task is their directory, pinned at what their real paths show
    const rest = all(`WITH RECURSIVE s(id) AS (SELECT id FROM posts WHERE parent_id = :id AND status != 'trash' UNION ALL SELECT p.id FROM posts p JOIN s ON p.parent_id = s.id WHERE p.status != 'trash')
      SELECT k.todo AS id FROM s JOIN task_dir k ON k.todo = s.id`, { id: t.id });
    if (rest.length) pinDirectories(uid, rest.map((r) => r.id));
  });
  bumpRev(uid);
  clearCloneState(uid, d.full_path);
  return { ok: true, id: t.id, path: d.full_path, forgotten: inner.length, jobs_off: jobsOff };
});

// tree-check's disk finding for one member: [{ id, title, path }] for every task whose folder is gone, or null when the workspace did not answer.
export async function goneFolders(uid) {
  const rows = all('SELECT d.todo AS id, d.full_path AS path, d.remote, p.title FROM task_dir d JOIN posts p ON p.id = d.todo WHERE d.uid = :uid AND p.status != \'trash\' ORDER BY d.full_path', { uid });
  const gone = await foldersMissing(uid, rows.map((r) => r.path));
  return gone === null ? null : rows.filter((r) => gone.has(r.path)).map((r) => ({ ...r, remote: validRemote(r.remote) ? r.remote : '' })); // (the same address rule as the Files route's clone offer)
}
export const goneLines = (list) => list.map((g) => `  #${g.id} "${g.title}": ${g.remote ? `not cloned into the workspace (${g.path}); it has a repository address, the task view offers the clone.` : goneMessage(g.path)}`);
