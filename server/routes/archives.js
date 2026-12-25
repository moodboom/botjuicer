// archives.js (routes): project archives. A project is packed into ONE file in the member's own workspace (~/archives/<leaf>-<stamp>.tar.gz,
// counted in their disk quota) by the sandbox op archive_create; the list, download, restore and delete of those files are below.
// Packing and restoring run detached in the sandbox, so the app keeps what is under way in the member's kv (`_mam_archiving`,
// {<archive name>: {mode: 'pack' | 'restore', project, entry}}) and settles it on the next listing (reconcileArchives): a finished pack
// drops the registry row (and with it the project's scheduled jobs), a finished restore puts the row back from the archive's own
// record. A failed run changes nothing: the project (pack) or the archive (restore) is still whole.
import { Readable } from 'node:stream';
import { projectBridge } from '../lib/bridge.js';
import { ApiError } from '../lib/posts.js';
import { SANDBOX_HOST, sessionFor, validProjectPath } from '../lib/sandbox.js';
import { bustLive } from '../lib/clawLive.js';
import { delUserKv, getUserKv, setUserKv } from '../lib/db.js';
import { recentsRemove } from '../lib/recents.js';
import { cachedRepos } from '../lib/github.js';
import { assertProjectCap } from '../lib/caps.js';
import { deleteEntry, deliverContext, getEntry, ownMachineIds, pathTitle, upsertEntry, validRemote, MAX_DISPLAY_NAME, MAX_NAME_DEPTH, cleanDisplayName } from '../lib/registry.js';

const KEY = '_mam_archiving';
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,150}\.tar\.gz$/;
const CHUNK = 6 * 1024 * 1024; // one archive_read (ARCH_CHUNK in mam-ops)
const pending = (uid) => { const p = getUserKv(uid, KEY, {}); return p && typeof p === 'object' && !Array.isArray(p) ? p : {}; };
const savePending = (uid, p) => { if (Object.keys(p).length) setUserKv(uid, KEY, p); else delUserKv(uid, KEY); };
const op = (uid, name, args = {}) => projectBridge({ op: name, host: SANDBOX_HOST, ...args }, uid);

// A project that leaves the list (archived, or removed from the registry) leaves RECENT at once (2026-12-07). A project's id in
// the SPA is its GitHub repo id when it is one, else minus its registry row id: both are dropped. Call it while the row still exists.
export function dropProjectRecent(uid, project) {
  const e = getEntry(uid, project), gh = (cachedRepos(uid) || []).find((r) => String(r.path).toLowerCase() === project.toLowerCase());
  if (e?.id) recentsRemove(uid, 'project', -e.id);
  if (gh?.id) recentsRemove(uid, 'project', gh.id);
}

// The projects that are being packed right now: left out of the project list (routes/github.js) until the pack settles.
export const archivingProjects = (uid) => new Set(Object.values(pending(uid)).filter((p) => p?.mode === 'pack').map((p) => String(p.project)));
export const hasArchiving = (uid) => Object.keys(pending(uid)).length > 0;

// The archive's stored registry row, re-validated: it comes back from a file in the member's workspace, which they can edit.
function entryFields(uid, e) {
  const out = {}, b = e && typeof e === 'object' ? e : {};
  const remote = typeof b.remote === 'string' ? b.remote.trim() : '';
  if (remote && validRemote(remote)) out.remote = remote;
  // the title the project had (an older archive may carry a derived name or none: the task's own title, else the human form of the folder, applies)
  const dn = typeof b.display_name === 'string' ? cleanDisplayName(b.display_name) : '';
  if (dn && dn.length <= MAX_DISPLAY_NAME) out.display_name = dn;
  if (Number.isInteger(b.name_depth) && b.name_depth > 0 && b.name_depth <= MAX_NAME_DEPTH) out.name_depth = b.name_depth; // the display setting the project had
  if (b.show_hidden === true) out.show_hidden = true;
  if (b.email === true) out.email = true;
  if (Array.isArray(b.machines)) out.machines = ownMachineIds(uid, b.machines);
  return out;
}

const shape = (a, uid) => ({ name: String(a.name), state: String(a.state), project: String(a.project || ''), title: pathTitle(uid, a.project), size: Number(a.size) || 0, mtime: Number(a.mtime) || 0, ...(a.error ? { error: String(a.error) } : {}) });

// The sandbox's list, settled against what the app started. Returns { archives, notices: [{ok, text}], changed } - `changed` says the
// project list moved (a project left or came back), so the SPA reloads it.
export async function reconcileArchives(uid) {
  const r = await op(uid, 'archive_list');
  let list = (Array.isArray(r.archives) ? r.archives : []).filter((a) => NAME.test(String(a?.name))).map((a) => shape(a, uid));
  const by = new Map(list.map((a) => [a.name, a]));
  const pend = pending(uid), notices = [], clear = [], deliver = [];
  let changed = false;
  for (const [name, p] of Object.entries(pend)) {
    const it = by.get(name), project = String(p?.project || '');
    if (p?.mode === 'pack') {
      if (it?.state === 'packing') continue;
      if (it?.state === 'ready') { const title = pathTitle(uid, project); deleteEntry(uid, project); changed = true; notices.push({ ok: true, text: `${title} is archived.` }); } // the title first: removing the row may delete an empty task
      else if (it?.state === 'failed') notices.push({ ok: false, text: `${pathTitle(uid, project)} was not archived: ${it.error || 'it failed'}. The project is unchanged.` });
      if (it?.state !== 'ready') changed = true; // it shows in the project list again
    } else {
      if (it?.state === 'restoring') continue;
      if (!it) {
        if (validProjectPath(project) && !getEntry(uid, project)) { upsertEntry(uid, project, entryFields(uid, p.entry)); deliver.push(project); }
        changed = true; notices.push({ ok: true, text: `${pathTitle(uid, project)} is restored.` });
      } else notices.push({ ok: false, text: `${pathTitle(uid, project)} was not restored: ${it.error || 'it failed'}. The archive is unchanged.` });
    }
    delete pend[name];
  }
  savePending(uid, pend);
  for (const a of list) if (a.error) { clear.push(a.name); if (a.state === 'ready') delete a.error; } // a failure is told once, then its note goes
  list = list.filter((a) => a.state !== 'failed');
  for (const name of clear) await op(uid, 'archive_delete', { name, marker: true }).catch(() => {});
  for (const project of deliver) await deliverContext(uid, project).catch(() => {});
  return { archives: list, notices, changed };
}

const nameParam = (req) => {
  const v = req.body && typeof req.body === 'object' && req.body.name !== undefined ? req.body.name : req.query?.name;
  if (typeof v !== 'string' || !NAME.test(v)) throw new ApiError(400, 'bp_bad', 'name is required.');
  return v;
};

// POST projects/archive { project }: start packing a registered project. Its terminal session is stopped by the op.
async function archiveStart(req, project) {
  const uid = req.user.id, e = getEntry(uid, project);
  if (!e) throw new ApiError(404, 'bp_not_found', 'Not one of your projects.');
  if (e.seat2) throw new ApiError(409, 'bp_seat_busy', 'Turn off the second seat first (project settings).');
  if (archivingProjects(uid).has(project)) throw new ApiError(409, 'bp_busy', 'That project is already being archived.');
  const session = sessionFor(project, 1).name;
  const meta = { remote: e.remote, display_name: e.title, name_depth: e.name_depth, show_hidden: e.show_hidden, machines: e.machines, email: e.email };
  const r = await op(uid, 'archive_create', { fullPath: project, session, meta });
  const name = String(r.name || '');
  if (!NAME.test(name)) throw new ApiError(422, 'bp_bridge_failed', 'The archive could not be started.');
  savePending(uid, { ...pending(uid), [name]: { mode: 'pack', project } });
  dropProjectRecent(uid, project);
  if (getUserKv(uid, '_mam_sandbox_session', null)?.name === session) delUserKv(uid, '_mam_sandbox_session');
  bustLive(uid, SANDBOX_HOST);
  return { ok: true, name };
}

// GET projects/archives: the member's archives, newest first, with what just finished (notices).
const archivesGet = async (req) => ({ ok: true, ...(await reconcileArchives(req.user.id)) });

// GET projects/archives/file?name=: the archive as a download, streamed from the sandbox in pieces (never held whole in the app).
async function archiveFile(req, reply) {
  const uid = req.user.id, name = nameParam(req);
  const read = (offset) => op(uid, 'archive_read', { name, offset, len: CHUNK });
  const first = await read(0), size = Number(first.size) || 0;
  async function* pieces() {
    let off = 0, r = first;
    for (;;) {
      const buf = Buffer.from(String(r.data ?? ''), 'base64');
      if (buf.length) yield buf;
      off += buf.length;
      if (r.eof || !buf.length || off >= size) return;
      r = await read(off);
    }
  }
  return reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff').header('Content-Length', String(size))
    .header('Content-Disposition', `attachment; filename="${name}"`).type('application/gzip').send(Readable.from(pieces()));
}

// POST projects/archives/restore { name }: start unpacking it back into its project folder; the archive is removed when that is done.
async function archiveRestore(req) {
  const uid = req.user.id, name = nameParam(req);
  if (pending(uid)[name]) throw new ApiError(409, 'bp_busy', 'That archive is busy.');
  const { archives } = await reconcileArchives(uid);
  const it = archives.find((a) => a.name === name);
  if (!it || it.state !== 'ready') throw new ApiError(404, 'bp_not_found', 'No such archive.');
  const project = it.project;
  if (!project || !validProjectPath(project)) throw new ApiError(422, 'bp_bad', 'That file is not a project archive made here.');
  if (getEntry(uid, project)) throw new ApiError(409, 'bp_exists', `You already have a project named ${pathTitle(uid, project)}.`);
  assertProjectCap(uid);
  const r = await op(uid, 'archive_restore', { fullPath: project, name });
  savePending(uid, { ...pending(uid), [name]: { mode: 'restore', project, entry: r.entry && typeof r.entry === 'object' ? r.entry : {} } });
  return { ok: true, name, project };
}

// POST projects/archives/delete { name }: the file is gone for good.
async function archiveDelete(req) {
  const uid = req.user.id, name = nameParam(req);
  if (pending(uid)[name]) throw new ApiError(409, 'bp_busy', 'That archive is busy.');
  await op(uid, 'archive_delete', { name });
  return { ok: true, deleted: true };
}

// Registered from projectRoutes (same prefix, same member gate).
export function archiveRoutes(app, bridge, projectParam) {
  app.post('/projects/archive', bridge, (req) => archiveStart(req, projectParam(req)));
  app.get('/projects/archives', bridge, archivesGet);
  app.get('/projects/archives/file', bridge, archiveFile);
  app.post('/projects/archives/restore', bridge, archiveRestore);
  app.post('/projects/archives/delete', bridge, archiveDelete);
}
