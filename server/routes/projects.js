// projects.js (routes): the ten projects/* routes. Replaces bp_projects_register_routes(): tree/create/edit/transfer are
// member routes over THEIR GitHub; active-host and the projects/file* routes run in the member's OWN sandbox (sandboxGate; the bridge target is
// derived from req.user.id, lib/bridge.js).
import { clawHosts, projectBridge } from '../lib/bridge.js';
import { ApiError } from '../lib/posts.js';
import { memberMode } from '../lib/chatd.js';
import { SANDBOX_HOST, sessionFor, validProjectPath } from '../lib/sandbox.js';
import { bustLive } from '../lib/clawLive.js';
import { delUserKv, getUserKv } from '../lib/db.js';
import { assertProjectCap } from '../lib/caps.js';
import { limitsOf } from '../lib/tiers.js';
import { addStep, finishedCount, listSteps, rootFor, showStep } from '../lib/taskTree.js';
import { changeStepFiles, moveStepFiles, withWord } from '../lib/folderMove.js';
import { renameTask } from '../lib/allTasks.js';
import { parentTitles } from '../lib/shownName.js';
import { MAX_DISPLAY_NAME, MAX_NAME_DEPTH, cleanDisplayName, deleteEntry, deliverContext, entryLabel, getEntry, ownMachineIds, upsertEntry, validRemote } from '../lib/registry.js';
import { cachedRepos } from '../lib/github.js';
import { PREVIEW_MAX, previewType } from '../lib/preview.js';
import { archiveRoutes, dropProjectRecent } from './archives.js';
import { cloneAddress, cloneStateOf, clearCloneState, cloneTaskFolder, forgetGoneFolder, goneMessage, innerGone, isMissingError, notClonedMessage, notStartedError, recheckMissing } from '../lib/folderGone.js';
import { cleanText, canonicalPath, getHost, projectGrow, projectsCreate, projectsEdit, projectsTransfer, projectsTree, setHost } from '../lib/projects.js';

// The member gate (every tier, 2026-11-17): in member-login mode (MAM_CHAT_AUTH=member, the product default) a member may run
// the terminal / project / usage routes on THEIR OWN sandbox - pinned to host 'sandbox'; every handler behind this scopes by
// req.user.id and lib/bridge.js refuses any other host. Admins pass as before; any other host stays admin-only.
export function sandboxGate(req, reply, done) {
  if (req.user?.role === 'admin') return done();
  const host = req.body && typeof req.body === 'object' && req.body.host !== undefined ? req.body.host : req.query?.host;
  if (memberMode() && req.user && (host === undefined || host === SANDBOX_HOST)) return done();
  return done(new ApiError(403, 'bp_feature_off', 'Terminals, projects and usage are not available for your account yet.'));
}

// Admin-only (routes/admin.js, claw/sandbox/sweep): members get 403 bp_feature_off.
export function bridgeGate(req, reply, done) {
  if (req.user?.role === 'admin') return done();
  return done(new ApiError(403, 'bp_feature_off', 'Terminals, projects and usage are not available for your account yet.'));
}

// WP_REST_Request ArrayAccess: a body field wins over a query field.
const param = (req, k) => (req.body && typeof req.body === 'object' && req.body[k] !== undefined ? req.body[k] : req.query?.[k]);
const bodyOf = (req) => (req.body && typeof req.body === 'object' ? req.body : {});

const str = (v) => (v === undefined || v === null ? '' : String(v));

// The steps-file routes (GET/POST projects/todo, projects/todo/archive, projects/todo/migrate) went with the clean-up of the unified task
//: steps are child tasks (todo/<id>/steps, projects/steps). They answer 410 for one release, so a page or a
// tool that is older than the cutover reads a plain refusal instead of a 404; nothing is read or written.
const stepsFileGone = () => { throw new ApiError(410, 'bp_steps_file_gone', 'The steps file is no longer used: the steps of a project are tasks in the app. Reload the page.'); };

// bp_route_project_active_host_get / _set.
const hostGet = (req) => ({ host: getHost(req.user.id, canonicalPath(cleanText(param(req, 'project')))) });
function hostSet(req) {
  const project = canonicalPath(cleanText(param(req, 'project')));
  const host = cleanText(param(req, 'host'));
  if (!project || !clawHosts().includes(host)) throw new ApiError(400, 'bp_bad_host', 'project and a known host are required.');
  setHost(req.user.id, project, host);
  return { ok: true, host };
}

// ---- W4 registry + settings: member-scoped by req.user.id, 400 bad input / 404 no such registry entry / 422 bad remote or name.
function projectParam(req) {
  const project = canonicalPath(cleanText(param(req, 'project')));
  if (!project) throw new ApiError(400, 'bp_bad', 'project is required.');
  if (!validProjectPath(project)) throw new ApiError(400, 'bp_bad', 'Bad project path.');
  return project;
}
function checkFields(b, uid) {
  const out = {};
  if (b.remote !== undefined) {
    const remote = String(b.remote ?? '').trim();
    if (remote && !validRemote(remote)) throw new ApiError(422, 'bp_bad_remote', 'That remote is not an accepted clone address (GitHub, host:/abs/path.git or ssh://host/abs/path).');
    out.remote = remote;
  }
  if (b.display_name !== undefined) { // the project's own name (2026-12-11); '' = leave the name as it is (2026-12-22)
    const n = cleanDisplayName(b.display_name);
    if (n.length > MAX_DISPLAY_NAME) throw new ApiError(422, 'bp_bad_name', `A project name is at most ${MAX_DISPLAY_NAME} characters.`);
    out.display_name = n;
  }
  if (b.name_depth !== undefined) { // how many parent task titles the SHOWN name carries (2026-12-23): a display setting, nothing renames
    const n = Number(b.name_depth);
    if (!Number.isInteger(n) || n < 0 || n > MAX_NAME_DEPTH) throw new ApiError(422, 'bp_bad_depth', `Parent names shown is a number from 0 to ${MAX_NAME_DEPTH}.`);
    out.name_depth = n;
  }
  if (b.machines !== undefined && !Array.isArray(b.machines)) throw new ApiError(422, 'bp_bad_machines', 'machines must be a list of ids.');
  if (b.machines !== undefined) out.machines = ownMachineIds(uid, b.machines);
  if (b.show_hidden !== undefined) out.show_hidden = b.show_hidden === true || b.show_hidden === 1 || b.show_hidden === '1' || b.show_hidden === 'true';
  if (b.email !== undefined) out.email = b.email === true || b.email === 1 || b.email === '1' || b.email === 'true'; // the member's mail account is used in this project (docs/design/email.md)
  if (b.seat2 !== undefined) out.seat2 = b.seat2 === true || b.seat2 === 1 || b.seat2 === '1' || b.seat2 === 'true'; // the second seat (docs/design/second-seat.md): settingsSet does the clone work
  return out;
}
const settingsOut = (project, e, extra = {}) => ({ project, registered: !!e, remote: e?.remote || '', display_name: e?.title || '', title: e?.title || '', name_depth: e?.name_depth || 0, parents: e ? parentTitles(e.uid, e.up, 9) : [], show_hidden: !!e?.show_hidden, machines: e?.machines || [], seat2: !!e?.seat2, email: !!e?.email, name: entryLabel(project, e), ...extra });
// own_key: whether the clone uses the project's own repository key (op repo_key, which never wakes a stopped sandbox: no answer = false)
async function settingsGet(req) {
  const project = projectParam(req), e = getEntry(req.user.id, project);
  let own = false;
  if (e) { try { own = !!(await projectBridge({ op: 'repo_key', host: SANDBOX_HOST, fullPath: project }, req.user.id)).in_use; } catch { /* the setting reads as off */ } }
  return settingsOut(project, e, { own_key: own });
}
// The second seat (2026-11-27, docs/design/second-seat.md). ON: seat 1's clone must exist (op seat_create refuses without it: 409 bp_seat_clone), then op
// seat_create makes the second clone (a bare hub first when the project has no remote), then the flag is set. OFF / project delete: op
// seat_remove refuses while the second clone has uncommitted work or commits no remote holds (409 with what is there), else it kills the
// session, deletes the clone and the flag goes. The caller re-delivers the generated context to both clones afterwards.
async function seatOn(uid, project) {
  const max = limitsOf(uid).seats; // the plan's seats per project (lib/tiers.js; 0 = no limit)
  if (max > 0 && max < 2) throw new ApiError(403, 'bp_seat_plan', 'Your plan has one seat per project.');
  try { await projectBridge({ op: 'seat_create', host: SANDBOX_HOST, fullPath: project }, uid); } catch (e) { // the op itself refuses when seat 1 has no clone (it never clones)
    if (/no clone in your workspace/.test(String(e?.message || ''))) throw new ApiError(409, 'bp_seat_clone', 'The project has no copy in your workspace yet, so it cannot have a second seat.');
    if (/^mam_exec_/.test(String(e?.code || ''))) throw new ApiError(409, 'bp_seat_clone', `The project has no copy in your workspace yet, so it cannot have a second seat. ${e.message}`); // no workspace to ask (not configured, not running): as before the clean-up
    throw e;
  }
  upsertEntry(uid, project, { seat2: true });
}
async function seatOff(uid, project) {
  const name = sessionFor(project, 2).name;
  const r = await projectBridge({ op: 'seat_remove', host: SANDBOX_HOST, fullPath: project, session: name }, uid);
  if (!r.removed) throw new ApiError(409, 'bp_seat_busy', str(r.blocked) || 'The second seat has work that is not saved yet.');
  if (getUserKv(uid, '_mam_sandbox_session', null)?.name === name) delUserKv(uid, '_mam_sandbox_session');
  bustLive(uid, SANDBOX_HOST);
  upsertEntry(uid, project, { seat2: false });
}
async function settingsSet(req) { // every save re-delivers the generated .mam/context.md (the name / remote are in it)
  let project = projectParam(req); const b = bodyOf(req);
  if (b.remote === undefined && b.name_depth === undefined && b.display_name === undefined && b.show_hidden === undefined && b.machines === undefined && b.seat2 === undefined && b.email === undefined) throw new ApiError(400, 'bp_bad', 'remote, name, show_hidden, machines, email or seat2 is required.');
  const { seat2: wantSeat, ...fields } = checkFields(b, req.user.id);
  const was = getEntry(req.user.id, project);
  if (!was) assertProjectCap(req.user.id); // a first save registers the project
  const before = was?.remote || '';
  // The name IS the task's title: a typed name that renames the folder is the task's rename with its folders (lib/allTasks.js renameTask:
  // the member's word, the shown list, the lock), done first; the rest of the save then goes to the folder's new path.
  let moved = [], closed = [];
  if (was && fields.display_name && fields.display_name !== was.title) { // an unchanged name is no rename (saving only the number asks nothing)
    const rn = await renameTask(req.user.id, was.id, fields.display_name, b.move_files === true, b.folders); moved = rn.moved; closed = rn.closed || [];
    if (moved.length) project = moved[0].to; // the task's own folder comes first in the plan
  }
  let e = upsertEntry(req.user.id, project, fields); // PUT registers a GitHub-only project on first use
  if (wantSeat !== undefined && wantSeat !== !!e.seat2) { // the other fields are saved already; a refused seat change leaves them so
    if (wantSeat) await seatOn(req.user.id, project); else await seatOff(req.user.id, project);
    e = getEntry(req.user.id, project);
  }
  const out = { ok: true, delivered: await deliverContext(req.user.id, project), moved, closed };
  // a CHANGED remote is applied to the sandbox repo too (the same op as projects/link); best effort: the save itself already stands
  // (`link: true` = link although the address did not change: the retry after a link that failed, e.g. before the access key was added)
  if (fields.remote && (fields.remote !== before || b.link === true)) {
    try { out.link = await linkOp(req.user.id, project, fields.remote, b.own_key === true); } catch (err) { out.link = { linked: false, error: err.message }; }
  }
  return settingsOut(project, e, out);
}
// op repo_link: origin -> the address and, when the upstream is empty and reachable, the first push (never forced). -> { linked, pushed, reason? }
// own_key: use the project's own repository key (op repo_key makes it) instead of the workspace's; without it any own key is dropped from the clone.
async function linkOp(uid, project, url, ownKey = false) {
  const r = await projectBridge({ op: 'repo_link', host: SANDBOX_HOST, fullPath: project, url, own_key: ownKey }, uid);
  if (getEntry(uid, project)?.seat2) { try { await projectBridge({ op: 'seat_origin', host: SANDBOX_HOST, fullPath: project, url, own_key: ownKey }, uid); } catch { /* best effort: the next save retries */ } } // both seats share ONE origin
  return { linked: !!r.linked, pushed: !!r.pushed, ...(r.reason ? { reason: str(r.reason) } : {}) };
}
// POST projects/link { project, remote }: save the registry remote, then make the member's repo use it (op repo_link). Registered projects only.
async function projectLink(req) {
  const project = projectParam(req), b = bodyOf(req), uid = req.user.id;
  const remote = String(b.remote ?? '').trim();
  if (!remote || !validRemote(remote)) throw new ApiError(422, 'bp_bad_remote', 'That is not an accepted clone address (an ssh URL such as git@host:group/repo.git, or an https URL).');
  if (!getEntry(uid, project)) throw new ApiError(404, 'bp_not_found', 'Not one of your projects.');
  const link = await linkOp(uid, project, remote, b.own_key === true); // first: a failed op saves nothing
  const e = upsertEntry(uid, project, { remote });
  return settingsOut(project, e, { ok: true, delivered: await deliverContext(uid, project), ...link });
}
async function registryAdd(req) {
  const project = projectParam(req);
  if (getEntry(req.user.id, project)) throw new ApiError(409, 'bp_exists', 'That project is already in your registry.');
  const { seat2: _s, ...fields } = checkFields(bodyOf(req), req.user.id); // a seat is made through settings, never at registration
  assertProjectCap(req.user.id);
  const e = upsertEntry(req.user.id, project, fields);
  return settingsOut(project, e, { ok: true, delivered: await deliverContext(req.user.id, project) });
}
async function registryDelete(req) {
  const project = projectParam(req);
  if (getEntry(req.user.id, project)?.seat2) await seatOff(req.user.id, project); // same refusal as turning it off: the clone would be orphaned
  dropProjectRecent(req.user.id, project);
  if (!deleteEntry(req.user.id, project)) throw new ApiError(404, 'bp_not_found', 'Not in your registry.');
  return { ok: true };
}

// GET projects/files: the repo's paths for the Files tree. The project must be one of the member's (registry row, or a GitHub repo
// they can see); the op lists tracked + untracked-not-ignored files, capped at 5000. The project's INTERNAL files (isInternal) are left
// out, and counted in `hidden`, unless its settings say show_hidden.
const ROOT_INTERNAL = new Set(['CLAUDE.md', 'ToDo.md', 'ToDo.txt']) /* README.md is the member's own (2026-11-11) */;
export const isInternal = (p) => ROOT_INTERNAL.has(p) || String(p).split('/').some((s) => s.startsWith('.'));
const filesGet = (req) => filesList(req, false); // (the route calls it with (req, reply): the retry flag is not a parameter of it)
async function filesList(req, again) {
  const project = projectParam(req), uid = req.user.id, e = getEntry(uid, project);
  if (!e && !(cachedRepos(uid) || []).some((r) => r.path === project)) throw new ApiError(404, 'bp_not_found', 'Not one of your projects.');
  let r;
  try { r = await projectBridge({ op: 'project_files', host: SANDBOX_HOST, fullPath: project }, uid); } catch (err) {
    // a registered folder that is not in the workspace any more (moved or renamed by hand): the task says so (lib/folderGone.js); never an error to puzzle over
    if (e && isMissingError(err)) { // with a repository address it is not gone, it is one clone away (never "gone" for a project that was only added by its address)
      // a folder move of this member that is pending or running may be the reason: it is settled and the folder looked at again; refused (409 bp_move_pending) while it cannot be
      if ((await recheckMissing(uid, project)) === false && !again) return filesList(req, true);
      if (await cloneAddress(uid, project)) { // (a clone that runs, or failed, is told here: the page polls this answer)
        const cs = cloneStateOf(uid, project);
        if (cs?.state === 'running') return { files: [], truncated: false, hidden: 0, not_cloned: true, cloning: true, started: cs.started, message: 'Cloning\u2026' };
        return { files: [], truncated: false, hidden: 0, not_cloned: true, ...(cs?.state === 'failed' ? { clone_error: cs.error } : {}), message: notClonedMessage() };
      }
      const inner = await innerGone(uid, project); // the folders of tasks inside it that are gone too go with it when the member lets go of it: said BEFORE the press
      const n = inner ? inner.length : 0;
      return { files: [], truncated: false, hidden: 0, gone: true, ...(n ? { inner_gone: n } : {}), message: goneMessage(project) + (n ? ` ${n === 1 ? '1 folder of a task inside it is' : `${n} folders of tasks inside it are`} gone too.` : '') };
    }
    throw err;
  }
  if (e && cloneStateOf(uid, project)) clearCloneState(uid, project); // the folder is there: whatever a clone said is over
  const all = Array.isArray(r.files) ? r.files.map(String) : [], files = e?.show_hidden ? all : all.filter((p) => !isInternal(p));
  const out = { files, truncated: !!r.truncated, hidden: all.length - files.length };
  if (Array.isArray(r.sizes) && r.sizes.length === all.length) { // byte sizes for the Files preview's limits (-1 = unknown)
    const shown = new Set(files); out.sizes = {}; all.forEach((p, i) => { if (shown.has(p) && Number.isInteger(r.sizes[i]) && r.sizes[i] >= 0) out.sizes[p] = r.sizes[i]; });
  }
  if (Array.isArray(r.mtimes) && r.mtimes.length === all.length) { // modification times (whole seconds) for the tile view's newest-first order; absent from an older workspace
    const shown = new Set(files); out.mtimes = {}; all.forEach((p, i) => { if (shown.has(p) && Number.isInteger(r.mtimes[i]) && r.mtimes[i] >= 0) out.mtimes[p] = r.mtimes[i]; });
  }
  if (r.links && typeof r.links === 'object') { // the URL of each shown `.url` link file (the tree opens it in a new tab)
    const shown = new Set(files); out.links = {};
    for (const [p, u] of Object.entries(r.links)) if (shown.has(p) && typeof u === 'string') out.links[p] = u;
  }
  return out;
}
// GET projects/links?project=: capture the links this project's Claude Code sessions mentioned into links/*.url (op project_links; the open
// Files tab polls it). { ok, added, paths }. Never wakes a stopped sandbox (lib/bridge.js QUIET): nothing new = { ok:true, added:0, paths:[] }.
async function linksGet(req) {
  const project = projectParam(req), uid = req.user.id;
  if (!getEntry(uid, project) && !(cachedRepos(uid) || []).some((r) => r.path === project)) throw new ApiError(404, 'bp_not_found', 'Not one of your projects.');
  let r;
  try { r = await projectBridge({ op: 'project_links', host: SANDBOX_HOST, fullPath: project }, uid); } catch (e) { if (e?.code === 'bp_bridge_failed') return { ok: true, added: 0, paths: [] }; throw e; }
  return { ok: true, added: Number(r.added) || 0, paths: Array.isArray(r.paths) ? r.paths.map(String) : [] };
}
// GET projects/seat-status?project=&seat=1|2[&fetch=1]: where that seat's clone stands against its remote (op seat_status; the Compact
// menu's repo line and merge tasks, the Stop-now warning). Read only apart from the optional fetch. A sandbox that does not answer = 503.
async function seatStatusGet(req) {
  const project = projectParam(req), uid = req.user.id, e = getEntry(uid, project);
  if (!e) throw new ApiError(404, 'bp_not_found', 'Not one of your projects.');
  const seat = String(req.query?.seat) === '2' && e.seat2 ? 2 : 1;
  const r = await projectBridge({ op: 'seat_status', host: SANDBOX_HOST, fullPath: project, clone: seat, fetch: String(req.query?.fetch) === '1' }, uid);
  const n = (v) => Math.max(0, Number(v) || 0);
  return { ok: true, seat, exists: !!r.exists, branch: str(r.branch), main: str(r.main), dirty: n(r.dirty), ahead: n(r.ahead), behind: n(r.behind),
    unmerged: n(r.unmerged), behind_main: n(r.behind_main), fetched: !!r.fetched };
}
// POST projects/file/move { project, from, to } and projects/file/delete { project, path }: change the project's files from the Files tree.
// Same membership + path rules as fileGet; an internal file (hidden unless Show hidden files) is refused, and the workspace's own root files
// (CLAUDE.md, ToDo.md, ToDo.txt in the root) are NEVER touched from here, as source or destination. An op failure is the bridge's usual 422.
async function fileChange(req, op, keys) {
  const project = projectParam(req), uid = req.user.id, b = bodyOf(req), e = getEntry(uid, project);
  if (!e && !(cachedRepos(uid) || []).some((r) => r.path === project)) throw new ApiError(404, 'bp_not_found', 'Not one of your projects.');
  const args = {};
  for (const k of keys) {
    const v = typeof b[k] === 'string' ? b[k] : '';
    if (!v || v.length > 1024 || v.includes('\0')) throw new ApiError(400, 'bp_bad', `${k} is required.`);
    if (['CLAUDE.md', 'ToDo.md', 'ToDo.txt'].includes(v)) throw new ApiError(422, 'bp_bad', 'That file belongs to the workspace.');
    if (isInternal(v) && !e?.show_hidden) throw new ApiError(422, 'bp_bad', 'That file belongs to the workspace.');
    args[k] = v;
  }
  return projectBridge({ op, host: SANDBOX_HOST, fullPath: project, ...args }, uid);
}
const fileMove = async (req) => { const r = await fileChange(req, 'project_move', ['from', 'to']); return { ok: true, moved: true, to: str(r.to) }; };
const fileDelete = async (req) => { const r = await fileChange(req, 'project_delete', ['path']); return { ok: true, deleted: true, files: Number(r.files) || 0 }; };
// GET projects/file?project=&path=: one file of the member's project as a download (attachment, never rendered: octet-stream +
// nosniff). The op resolves the path inside the project folder and caps the size at 10 MB. `&inline=1` (the Files preview) is the
// SAME handler: same project / path / hidden-file / size checks, then the fixed type map (lib/preview.js), nosniff, a CSP sandbox
// and no Content-Disposition; `&max=N` (inline only) reads just the first N bytes (X-Preview-Truncated: 1 when it cut).
async function fileGet(req, reply) {
  const project = projectParam(req), uid = req.user.id;
  if (!getEntry(uid, project) && !(cachedRepos(uid) || []).some((r) => r.path === project)) throw new ApiError(404, 'bp_not_found', 'Not one of your projects.');
  const path = String(param(req, 'path') ?? '');
  if (!path || path.length > 1024 || path.includes('\0')) throw new ApiError(400, 'bp_bad', 'path is required.');
  // the hidden-files rule is the tree's: an internal file is not served (download or preview) unless Show hidden files is on
  if (isInternal(path) && !getEntry(uid, project)?.show_hidden) throw new ApiError(404, 'bp_not_found', 'That file is not available.');
  const inline = ['1', 'true'].includes(String(param(req, 'inline') ?? ''));
  const ptype = inline ? previewType(path.split('/').pop()) : null;
  if (inline && !ptype) throw new ApiError(415, 'bp_bad', 'No preview for that file type.');
  const max = inline ? Number(param(req, 'max')) : NaN; // preview only: read just the first `max` bytes (a text cut, the 4 KB sniff)
  const args = { op: 'project_file', host: SANDBOX_HOST, fullPath: project, path };
  if (Number.isInteger(max) && max > 0) args.max = Math.min(max, PREVIEW_MAX);
  const r = await projectBridge(args, uid);
  const buf = Buffer.from(String(r.data ?? ''), 'base64');
  const name = String(r.name || 'file').replace(/[\r\n"\\/]/g, '_');
  const ascii = name.replace(/[^\x20-\x7e]/g, '_');
  if (inline) { // the type is the fixed map's, never the content's; the CSP sandbox keeps even a directly opened svg / html scriptless
    reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "sandbox; default-src 'none'").header('X-File-Size', String(r.total ?? r.size ?? buf.length));
    if (r.truncated) reply.header('X-Preview-Truncated', '1');
    return reply.type(ptype).send(buf);
  }
  return reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff')
    .header('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`)
    .type('application/octet-stream').send(buf);
}
// POST projects/repo-check { url }: can the workspace reach that upstream repo (git ls-remote, no prompts)?
async function repoCheck(req) {
  const url = String(bodyOf(req).url ?? '').trim();
  if (!url || !validRemote(url)) throw new ApiError(422, 'bp_bad_remote', 'That is not an accepted clone address (an ssh URL such as git@host:group/repo.git, or an https URL).');
  const b = bodyOf(req), args = { op: 'repo_check', host: SANDBOX_HOST, url };
  if (b.own_key === true) { // test with the project's own repository key: the project names which key
    const project = projectParam(req);
    if (!getEntry(req.user.id, project)) throw new ApiError(404, 'bp_not_found', 'Not one of your projects.');
    Object.assign(args, { fullPath: project, own_key: true });
  }
  const r = await projectBridge(args, req.user.id);
  return r.reachable ? { ok: true, reachable: true } : { ok: true, reachable: false, error: str(r.error) };
}
// POST projects/repo/key { project }: the project's OWN repository access key (made once, the same line afterwards), shown so the member can add it
// to the repository; registered projects only, like projects/sources/key.
async function repoKey(req) {
  const project = projectParam(req);
  if (!getEntry(req.user.id, project)) throw new ApiError(404, 'bp_not_found', 'Not one of your projects.');
  const r = await projectBridge({ op: 'repo_key', host: SANDBOX_HOST, fullPath: project, create: true }, req.user.id);
  return { ok: true, key: str(r.key) };
}
// GET/POST projects/access-key: the workspace's public ssh key; POST creates one only when none exists.
const accessKeyGet = async (req) => ({ ok: true, key: str((await projectBridge({ op: 'ssh_pubkey', host: SANDBOX_HOST }, req.user.id)).key) });
const accessKeyMake = async (req) => {
  const r = await projectBridge({ op: 'ssh_keygen', host: SANDBOX_HOST }, req.user.id);
  return { ok: true, key: str(r.key), created: !!r.created };
};

// CODE SOURCES (2026-12-05): other git repositories kept inside a project, in <project>/sources/<name>, ignored by the project's
// own repo; each may use its own access key (another GitHub account, any git host). The clones are the record: the app stores nothing
// (ops source_* in sandbox/bin/mam-ops). Registered projects only.
const SOURCE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
function sourceReq(req, { name = true, url = false } = {}) {
  const b = bodyOf(req), project = projectParam(req);
  if (!getEntry(req.user.id, project)) throw new ApiError(404, 'bp_not_found', 'Not one of your projects.');
  const out = { op: '', host: SANDBOX_HOST, fullPath: project };
  if (name) {
    out.name = String(b.name ?? '').trim();
    if (!SOURCE_NAME.test(out.name) || out.name.includes('..') || /\.git$/i.test(out.name)) throw new ApiError(422, 'bp_bad_source', 'A source name is letters, digits, dots, dashes and underscores.');
  }
  if (url) {
    out.url = String(b.url ?? '').trim();
    if (!out.url || !validRemote(out.url)) throw new ApiError(422, 'bp_bad_remote', 'That is not an accepted clone address (an ssh URL such as git@host:group/repo.git, or an https URL).');
    out.own_key = b.own_key === true;
  }
  return out;
}
// state: 'ready' | 'cloning' (a copy is still running in the workspace) | 'failed' (error = what git said)
const sourceOut = (s) => ({ name: str(s.name), url: str(s.url), own_key: !!s.own_key, branch: str(s.branch), state: s.state === 'cloning' || s.state === 'failed' ? s.state : 'ready', ...(s.state === 'failed' ? { error: str(s.error) } : {}) });
const sourcesList = async (uid, project) => ((await projectBridge({ op: 'source_list', host: SANDBOX_HOST, fullPath: project }, uid)).sources || []).map(sourceOut);
// The finished sources are listed in the project's .mam/context.md: a copy that FINISHES between two reads (the page polls while one runs)
// re-delivers it. The last-seen set is per process; the first read of a project only delivers when there is something to list.
const seenSources = new Map();
async function sourcesGet(req) {
  const a = sourceReq(req, { name: false }), list = await sourcesList(req.user.id, a.fullPath);
  const sig = list.filter((c) => c.state === 'ready').map((c) => c.name).join('\n'), key = `${req.user.id}:${a.fullPath}`, prev = seenSources.get(key);
  seenSources.set(key, sig);
  if (prev !== sig && (prev !== undefined || sig !== '')) await deliverContext(req.user.id, a.fullPath).catch(() => false);
  return { ok: true, sources: list };
}
const sourceKey = async (req) => { const r = await projectBridge({ ...sourceReq(req), op: 'source_key', create: true }, req.user.id); return { ok: true, key: str(r.key) }; };
async function sourceCheck(req) {
  const r = await projectBridge({ ...sourceReq(req, { url: true }), op: 'source_check' }, req.user.id);
  return r.reachable ? { ok: true, reachable: true } : { ok: true, reachable: false, error: str(r.error) };
}
async function sourceAdd(req) {
  const a = sourceReq(req, { url: true });
  await projectBridge({ ...a, op: 'source_add' }, req.user.id); // answers at once: the copy runs in the background (state 'cloning' until it is done)
  await deliverContext(req.user.id, a.fullPath).catch(() => false); // the context names the finished sources (sourcesGet re-delivers when the copy ends)
  return { ok: true, sources: await sourcesList(req.user.id, a.fullPath) };
}
async function sourceRemove(req) {
  const a = sourceReq(req);
  const r = await projectBridge({ ...a, op: 'source_remove' }, req.user.id);
  if (!r.removed) throw new ApiError(409, 'bp_source_busy', str(r.blocked) || 'That source has work that is not saved yet.');
  await deliverContext(req.user.id, a.fullPath).catch(() => false);
  seenSources.delete(`${req.user.id}:${a.fullPath}`);
  return { ok: true, sources: await sourcesList(req.user.id, a.fullPath) };
}

export async function projectRoutes(app) {
  const idRoute = '/projects/:id(^\\d+$)';
  app.get('/projects/tree', (req) => projectsTree(req.user.id));
  app.post('/projects/create', (req) => projectsCreate(req.user.id, bodyOf(req)));
  app.post('/todo/:id(\\d+)/folder', (req) => projectGrow(req.user.id, req.params.id)); // a task grows a folder in place
  app.post('/todo/:id(\\d+)/folder/clone', (req) => cloneTaskFolder(req.user.id, req.params.id)); // a project with a repository address whose folder is not in the workspace: clone it
  app.post('/todo/:id(\\d+)/folder/gone', (req) => forgetGoneFolder(req.user.id, req.params.id)); // the folder is gone from the workspace: the task lets go of it (then it grows a new one)
  app.post(`${idRoute}/transfer`, (req) => projectsTransfer(req.user.id, req.params.id, bodyOf(req).namespace_id));
  app.post(`${idRoute}/edit`, (req) => projectsEdit(req.user.id, req.params.id, bodyOf(req)));
  const bridge = { preHandler: sandboxGate };
  app.get('/projects/active-host', bridge, hostGet);
  app.post('/projects/active-host', bridge, hostSet);
  app.get('/projects/todo', stepsFileGone); // 410 for one release (see stepsFileGone); no sandbox gate: nothing is woken for a refusal
  app.post('/projects/todo', stepsFileGone);
  app.post('/projects/todo/archive', stepsFileGone);
  app.post('/projects/todo/migrate', stepsFileGone);
  app.get('/projects/files', bridge, filesGet);
  app.get('/projects/file', bridge, fileGet);
  app.get('/projects/links', bridge, linksGet);
  app.get('/projects/seat-status', bridge, seatStatusGet);
  app.post('/projects/file/move', bridge, fileMove);
  app.post('/projects/file/delete', bridge, fileDelete);
  archiveRoutes(app, bridge, projectParam);
  app.post('/projects/repo-check', bridge, repoCheck);
  app.post('/projects/link', bridge, projectLink);
  app.post('/projects/repo/key', bridge, repoKey);
  app.get('/projects/access-key', bridge, accessKeyGet);
  app.post('/projects/access-key', bridge, accessKeyMake);
  app.get('/projects/sources', bridge, sourcesGet);
  app.post('/projects/sources', bridge, sourceAdd);
  app.post('/projects/sources/key', bridge, sourceKey);
  app.post('/projects/sources/check', bridge, sourceCheck);
  app.post('/projects/sources/remove', bridge, sourceRemove);
  // The steps of a project as the page shows them: the child tasks of the project's task (lib/taskTree.js, the same rows `mam-task`
  // reads and writes in the workspace). No workspace is touched: they are rows of the app.
  //   GET  projects/steps?project[&all=1]            -> { ok, root, steps }   the open tree (all: finished and dropped ones too)
  //   POST projects/steps {project, title, notes?, under?, prompt?, top?}     -> { ok, step }
  //   POST projects/steps/<id> {project, title?, notes?, under?, prompt?, state?}   state = open | done | wontdo   -> { ok, step }
  const stepsRoot = (req) => rootFor(req.user.id, canonicalPath(cleanText(param(req, 'project'))));
  app.get('/projects/steps', (req) => { const root = stepsRoot(req); return { ok: true, root, steps: listSteps(req.user.id, root, { all: !!param(req, 'all') }), finished: finishedCount(req.user.id, root) }; });
  app.get('/projects/steps/:sid(\\d+)', (req) => ({ ok: true, step: showStep(req.user.id, stepsRoot(req), req.params.sid) })); // with its notes
  app.post('/projects/steps', (req) => ({ ok: true, step: addStep(req.user.id, stepsRoot(req), bodyOf(req)) }));
  app.post('/projects/steps/:sid(\\d+)/move', withWord(async (req) => ({ ok: true, step: await moveStepFiles(req.user.id, stepsRoot(req), req.params.sid, bodyOf(req), bodyOf(req).move_files === true) }))); // {project, before: <sibling id>|null, parent?, move_files?}
  app.post('/projects/steps/:sid(\\d+)', withWord(async (req) => ({ ok: true, step: await changeStepFiles(req.user.id, stepsRoot(req), req.params.sid, bodyOf(req), bodyOf(req).move_files === true) })));
  app.get('/projects/settings', settingsGet);
  app.put('/projects/settings', withWord(settingsSet)); // a typed name that renames the folder: 409 bp_move_files with the folders (move_files, folders)
  app.post('/projects/registry', registryAdd);
  app.delete('/projects/registry', registryDelete);
}
