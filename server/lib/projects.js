// projects.js: project management over the member's own GitHub, active-host settings, and the wikilinks project
// provider. Replaces includes/projects.php (non-route half) and bp_links_projects() in includes/links.php.
import { get, getUserKv, run, setUserKv, tx } from './db.js';
import { clawHosts, projectBridge } from './bridge.js';
import { cachedRepos, dropRepoCache, ghApi, ghPaged, githubRepo, githubRepos } from './github.js';
import { ApiError, bumpRev, childrenOf, getMeta, ownedPost } from './posts.js';
import { setProjectProvider } from './wikilinks.js';
import { LOGIN_PROJECT, SANDBOX_HOST, pathProblem, validProjectPath } from './sandbox.js';
import { assertProjectCap } from './caps.js';
import { recentsAdd, projectTitle } from './recents.js';
import { importSteps } from './convert.js';
import { parseSteps } from './stepsParse.js';
import { deliverContext, getEntry, listRegistry, entryLabel, registryRemote, upsertEntry, validRemote, WAS_KEY } from './registry.js';
import { startClone } from './folderGone.js';
import { DIR_NAME_KEY, DIR_PIN_KEY, placer, reservedUnder, setSuffixMark, treeOf, withFolders, withMoveLock } from './folderMove.js';
import { pinDirectories } from './dirPins.js';
import { newFolderPath, placeOfTask } from './treePaths.js';
import { folderName, withSuffix } from './folderName.js';

const HOSTS_KEY = 'bp_project_hosts';

// sanitize_text_field(): strip tags, collapse whitespace, trim.
export const cleanText = (v) => String(v ?? '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
// bp_canonical_path(): collapse // and trim slashes; never re-mapped.
export const canonicalPath = (p) => String(p ?? '').trim().replace(/\/{2,}/g, '/').replace(/^\/+|\/+$/g, '');
// ONE generator for every folder / repository name (lib/folderName.js; 2026-12-22): slugify and growSlug are the same function.
export { folderName };
export const slugify = folderName;

// bp_project_get_host(): the project's active host ('' when none chosen). bp_user_setting_get in user_kv.
export function getHost(uid, project) {
  const all = getUserKv(uid, HOSTS_KEY, {});
  return all && typeof all[project] === 'string' ? all[project] : '';
}
// bp_project_set_host(): persist a host for a project if it is on the allowlist.
export function setHost(uid, project, host) {
  if (!project || project === LOGIN_PROJECT || !clawHosts().includes(host)) return;
  const all = getUserKv(uid, HOSTS_KEY, {}) || {};
  all[project] = host;
  setUserKv(uid, HOSTS_KEY, all);
}
// Forget a project's stored host (the claude-login pseudo-project must never stay recorded).
export function dropHost(uid, project) {
  const all = getUserKv(uid, HOSTS_KEY, {}) || {};
  if (!Object.hasOwn(all, project)) return;
  delete all[project];
  setUserKv(uid, HOSTS_KEY, all);
}
// bp_gh_namespaces(): the member + their organizations as the SPA's flat "groups".
async function namespaces(uid) {
  const me = await ghApi(uid, 'GET', '/user');
  const out = [{ id: Number(me.id), name: String(me.login), path: String(me.login), full_path: String(me.login), parent_id: 0, kind: 'user', web_url: String(me.html_url) }];
  for (const o of await ghPaged(uid, '/user/orgs')) {
    out.push({ id: Number(o.id), name: String(o.login), path: String(o.login), full_path: String(o.login), parent_id: 0, kind: 'org', web_url: 'https://github.com/' + encodeURIComponent(o.login) });
  }
  return out;
}
// bp_gh_namespace(): one of the member's namespaces by id, else 400.
async function namespaceById(uid, id) {
  const ns = (await namespaces(uid)).find((n) => n.id === Number(id));
  if (!ns) throw new ApiError(400, 'bp_bad', 'Not one of your GitHub namespaces.');
  return ns;
}

// bp_route_projects_tree(): { groups, projects, github_repos, github_owners, github }. (github_owners = the GitHub accounts a repo may be transferred to.)
// `projects` = the member's registry (every project is a folder with its own git repo in their workspace); a registry row that is also
// one of their GitHub repos carries that repo's GitHub fields (`registry: true`, id = the repo id, so rename/move/archive keep working).
// `groups` = the folders derived from registry paths ONLY (`id: "dir:<path>"`); no GitHub owners. `github_repos` = their GitHub repos
// that are NOT projects yet (for the pane's "On GitHub, not in your workspace" section). GitHub not connected = `github: false`, no
// repos; a 403 bp_gh_not_connected only when there is nothing at all to show.
export async function projectsTree(uid) {
  let ghRepos = [], ghErr = null, github_owners = [];
  try { ghRepos = await githubRepos(uid, true); } catch (e) { ghErr = e; }
  if (!ghErr) { try { github_owners = (await namespaces(uid)).map((n) => ({ id: n.id, path: n.path })); } catch { /* the Move picker just has no destinations */ } }
  const reg = listRegistry(uid);
  if (ghErr && !reg.length) throw ghErr;
  const ghByPath = new Map(ghRepos.map((r) => [r.full_name.toLowerCase(), r]));
  // the task that stands for each folder level (a directory task, or a task with folders beneath it): the page's "+ project" under a level
  // puts the new project under THAT task (the member never types a path)
  const { byId, dirs, names } = treeOf(uid), placeOf = placer(byId, names, (x) => dirs.get(x)), taskAt = new Map();
  for (const id of byId.keys()) { const at = placeOf(id); if (at && (!taskAt.has(at) || names.has(id) || dirs.has(id))) taskAt.set(at, id); }
  const groups = [], folderIds = new Map();
  const folder = (path) => {
    const key = path.toLowerCase();
    if (folderIds.has(key)) return folderIds.get(key);
    const segs = path.split('/'), leaf = segs[segs.length - 1];
    const parent = segs.length > 1 ? folder(segs.slice(0, -1).join('/')) : 0;
    const id = `dir:${path}`;
    groups.push({ id, name: leaf, path: leaf, full_path: path, parent_id: parent, web_url: '', task: taskAt.get(path) || 0, task_title: byId.get(taskAt.get(path))?.title || '' });
    folderIds.set(key, id);
    return id;
  };
  const projects = [], regKeys = new Set();
  for (const r of reg) {
    const segs = r.full_path.split('/'), leaf = segs[segs.length - 1];
    const nsId = segs.length > 1 ? folder(segs.slice(0, -1).join('/')) : 0;
    regKeys.add(r.full_path.toLowerCase());
    const gh = ghByPath.get(r.full_path.toLowerCase());
    if (gh) {
      projects.push({ id: gh.id, name: entryLabel(r.full_path, r), title: r.title, name_depth: r.name_depth, path: gh.name, full_path: gh.full_name, namespace_id: nsId,
        web_url: gh.web_url, description: gh.description, archived: gh.archived, registry: true, remote: r.remote, seat2: r.seat2, task: r.id });
      continue;
    }
    projects.push({ id: -r.id, name: entryLabel(r.full_path, r), title: r.title, name_depth: r.name_depth, path: leaf, full_path: r.full_path, namespace_id: nsId,
      web_url: '', description: '', archived: false, registry: true, local: true, remote: r.remote, seat2: r.seat2, task: r.id });
  }
  const github_repos = ghRepos.filter((r) => !regKeys.has(r.full_name.toLowerCase())).map((r) => ({
    id: r.id, full_path: r.full_name, owner: r.owner, name: r.name, web_url: r.web_url, archived: r.archived,
    clone_url: process.env.MAM_GIT_CLONE_PROTO === 'https' ? r.clone_url : r.ssh_url,
  }));
  return { groups, projects, github_repos, github_owners, github: !ghErr };
}

// bp_route_projects_edit(): PATCH name / description / archived of one repo.
export async function projectsEdit(uid, id, b) {
  const repo = await githubRepo(uid, id);
  const patch = {};
  if (b.name != null) patch.name = folderName(String(b.name).trim(), { native: false }); // a GitHub repository name is ASCII;
  if (b.description != null) patch.description = String(b.description);
  if (b.archived != null) patch.archived = !!b.archived;
  if (Object.keys(patch).length) await ghApi(uid, 'PATCH', `/repos/${repo.full_name}`, patch);
  dropRepoCache(uid);
  return { ok: true };
}

// bp_route_projects_transfer(): GitHub repository transfer to another of the member's namespaces.
export async function projectsTransfer(uid, id, nsId) {
  const repo = await githubRepo(uid, id);
  const ns = await namespaceById(uid, nsId);
  await ghApi(uid, 'POST', `/repos/${repo.full_name}/transfer`, { new_owner: ns.path });
  dropRepoCache(uid);
  return { ok: true, full_path: `${ns.path}/${repo.name}` };
}

// projectsCreate(): { name, folder, description?, todo?, clone_url? } -> a project: a folder with its own git repo in the member's
// workspace, registered like registryAdd (nothing stays registered when the sandbox op fails).
//  - no clone_url: op project_create (git init + scaffold; an existing git repo in that folder is ADOPTED as-is, nothing written).
//  - clone_url: registered with that remote, then cloned NOW by the op project_clone; a failed clone drops
//    the registry row again and reports the git error.

async function createProject(uid, b, name, desc) {
  const folder = canonicalPath(cleanText(b.folder));
  const path = folder ? `${folder}/${slugify(name)}` : slugify(name);
  if (!validProjectPath(path)) throw new ApiError(400, 'bp_bad', 'Bad project path (folders: letters, digits, . _ - only).');
  if (getEntry(uid, path)) throw new ApiError(409, 'bp_exists', 'That project is already in your workspace.');
  assertProjectCap(uid); // the tier's maxProjects, before anything is created or cloned
  const url = String(b.clone_url ?? '').trim();
  if (url) {
    if (!validRemote(url)) throw new ApiError(422, 'bp_bad_remote', 'That is not an accepted clone address (an ssh URL such as git@host:group/repo.git, or an https URL).');
    upsertEntry(uid, path, { remote: url });
    startClone(uid, path, url); // the transfer runs in the background (lib/folderGone.js): the record is made, the task view shows "Cloning…", a failure leaves the not-cloned notice and its Clone it
    recentsAdd(uid, 'project', -getEntry(uid, path).id, projectTitle(uid, getEntry(uid, path).id));
    return { ok: true, id: -getEntry(uid, path).id, full_path: path, title: projectTitle(uid, getEntry(uid, path).id), cloned: false, cloning: true };
  }
  const chat = todoChat(uid, b.from_todo);
  const files = scaffold(name, slugify(name), desc, '', chat);
  const r = await projectBridge({ op: 'project_create', host: SANDBOX_HOST, fullPath: path, files }, uid);
  const e = upsertEntry(uid, path, {});
  // The first steps are child tasks of the project's task (no steps file anywhere); an adopted folder is left exactly as it was.
  if (!r.adopted) {
    const text = stepsText(String(b.todo ?? '').slice(0, 100000), !!chat);
    if (text) importSteps(uid, e.id, parseSteps(text, 'ToDo.md'));
  }
  await deliverContext(uid, path);
  recentsAdd(uid, 'project', -e.id, projectTitle(uid, e.id));
  return { ok: true, id: -e.id, full_path: path, title: projectTitle(uid, e.id), adopted: !!r.adopted };
}

// A task grows a folder in place: the same scaffold as a new project, the task_dir row on THIS task's
// id (no second task). Idempotent (a task with a folder answers it). Any task may have one, at any depth (provisional rule C).
// The folder is made WHERE THE TREE PUTS IT (2026-12-21: the tree and the folders never drift apart): <the place the tree gives the
// task's parent>/<the slug of its title> (lib/treePaths.js newFolderPath); a task with folders beneath it IS their directory: it takes
// that directory as its folder (adoptDirectory, 2026-12-22). The folder must be NEW: the op is told `fresh`, so a folder already on disk (a removed
// project's repo, loose files) is "taken" and the next numbered name is tried; a name held by the registry or remembered by another task's
// WAS_KEY is skipped without asking.
// A former project (it carries WAS_KEY: its folder was removed) takes its old folder back AT THE PLACE THE TREE GIVES IT NOW: adopted where
// it is when that is the place; otherwise moved there through the folder-move op (withFolders: journaled, pending record, reconcile) when it
// is still on disk and the place is free; otherwise it gets a new folder like any task.
const GROW_TRIES = 100;
export const growSlug = folderName; // the same function as slugify: no second rule for a task's folder
const wasOf = (id) => { const r = get(`SELECT value FROM post_kv WHERE post_id = :id AND key = '${WAS_KEY}'`, { id }); try { return r ? String(JSON.parse(r.value) || '') : ''; } catch { return ''; } };
const wasHeld = (uid, id, path) => !!get(`SELECT 1 FROM post_kv k JOIN posts p ON p.id = k.post_id WHERE p.user_id = :uid AND p.id != :id AND k.key = '${WAS_KEY}' AND k.value = :v`, { uid, id, v: JSON.stringify(path) });
const ownDir = (id) => get('SELECT full_path FROM task_dir WHERE todo = :id', { id })?.full_path || '';
const isConstraint = (e) => /constraint/i.test(String(e?.message || '')) || String(e?.code || '').includes('CONSTRAINT');
const folderBelow = (uid, id) => get(`WITH RECURSIVE s(id) AS (SELECT id FROM posts WHERE parent_id = :id AND user_id = :uid AND status != 'trash'
    UNION ALL SELECT p.id FROM posts p JOIN s ON p.parent_id = s.id WHERE p.status != 'trash')
  SELECT p.title, d.full_path FROM s JOIN task_dir d ON d.todo = s.id JOIN posts p ON p.id = s.id ORDER BY d.full_path LIMIT 1`, { uid, id });
// A task that stands for a directory level (a directory task, or a task with folders beneath it) is started in THAT directory
// (2026-12-22): it takes the directory the tree gives it as its own folder (no second folder, nothing nested; the folders beneath stay where
// they are, now inside a project). Nothing is written to the directory (it holds other projects: no git init, no scaffold), only the
// registry row and context.md. It counts as a project from then on (maxProjects, never maxTodos); its `_dir_name` goes, the folder is the name.
async function adoptDirectory(uid, t) {
  const path = placeOfTask(uid, t.id);
  if (!path || !validProjectPath(path)) throw new ApiError(400, 'bp_path_bad', pathProblem(path));
  const r = tx(() => {
    const mine = ownDir(t.id);
    if (mine) return { ok: true, id: t.id, project_id: -t.id, full_path: mine, created: false };
    if (getEntry(uid, path)) throw new ApiError(409, 'bp_exists', 'That folder already belongs to another project.');
    if (placeOfTask(uid, t.id) !== path) throw new ApiError(409, 'bp_move_changed', 'The task moved meanwhile: try again.');
    assertProjectCap(uid);
    upsertEntry(uid, path, { todo: t.id });
    if (ownDir(t.id) !== path) throw new ApiError(500, 'bp_grow_lost', 'The folder could not be given to this task.');
    for (const k of [DIR_NAME_KEY, DIR_PIN_KEY]) run('DELETE FROM post_kv WHERE post_id = :id AND key = :k', { id: t.id, k });
    pinDirectories(uid, [t.id]); // the directories above it keep the names they have
    return { ok: true, id: t.id, project_id: -t.id, full_path: path, created: true, directory: true };
  });
  if (r.created) {
    await deliverContext(uid, r.full_path);
    // its first session starts without Claude's "Trust this folder?" (2026-12-23); best effort, the member answers the dialog otherwise
    await projectBridge({ op: 'project_trust', host: SANDBOX_HOST, fullPath: r.full_path }, uid).catch(() => {});
  }
  return r;
}
// Under the member's folder-move lock (lib/folderMove.js): a folder being made while a move plans its targets could take one of them.
// `o` (only from createByName, never from the route): { desc, chat, cloneUrl } = what a NEW project of the page adds to the grow: the
// description and the promoted todo's chat in the scaffold, or a repository cloned into the folder (registered with that remote first).
export const projectGrow = (uid, id, o = {}) => withMoveLock(uid, () => growLocked(uid, id, o));
async function growLocked(uid, id, o = {}) {
  const t = ownedPost(uid, id, 'todo');
  if (!t || t.status === 'trash') throw new ApiError(404, 'bp_not_found', 'No such task.');
  const had = ownDir(t.id);
  if (had) return { ok: true, id: t.id, project_id: -t.id, full_path: had, created: false };
  if (folderBelow(uid, t.id)) return adoptDirectory(uid, t);
  const was = wasOf(t.id);
  assertProjectCap(uid);
  const name = cleanText(t.title) || 'project', slug = growSlug(name);
  const at = (leaf) => newFolderPath(uid, t.id, leaf); // the place the tree gives this task's folder named `leaf`
  // Write the row for THIS task, atomically with the plan's limit and a last look at the name and the place: another tab may have taken the
  // name, or moved the task, while the op ran. -> the answer, or null when the name went meanwhile (try the next one).
  const claim = (path, suffixed = '') => { // suffixed: the base name when the collision rule added -N to it (lib/folderMove.js SUFFIX_KEY)
    try {
      return tx(() => {
        const mine = ownDir(t.id);
        if (mine) return { ok: true, id: t.id, project_id: -t.id, full_path: mine, created: false };
        if (getEntry(uid, path)) return null;
        if (at(path.split('/').pop()) !== path) throw new ApiError(409, 'bp_move_changed', 'The task moved meanwhile: try again.');
        assertProjectCap(uid);
        upsertEntry(uid, path, { todo: t.id, ...(o.cloneUrl ? { remote: o.cloneUrl } : {}) });
        if (ownDir(t.id) !== path) throw new ApiError(500, 'bp_grow_lost', 'The folder could not be given to this task.');
        pinDirectories(uid, [t.id]); // a plain parent beneath which the first folder lands keeps the directory name of this moment (lib/dirPins.js)
        setSuffixMark(t.id, suffixed);
        return { ok: true, id: t.id, project_id: -t.id, full_path: path, created: true };
      });
    } catch (e) { if (isConstraint(e)) return null; throw e; }
  };
  const done = async (r) => { if (r.created) await deliverContext(uid, r.full_path); return r; };
  // A former project takes its old folder back (adopted as it is on disk) when no other project holds that path now: at the place the tree
  // gives it now (moved there first when that is not where it was).
  if (was && validProjectPath(was) && !getEntry(uid, was)) {
    const target = at(was.split('/').pop());
    if (target === was) {
      await projectBridge({ op: 'project_create', host: SANDBOX_HOST, fullPath: was, files: scaffold(name, slug, '', '') }, uid);
      const r = claim(was);
      if (r) return done(r);
    } else if (validProjectPath(target) && !getEntry(uid, target) && !wasHeld(uid, t.id, target)) {
      const s = await projectBridge({ op: 'project_relocate_status', host: SANDBOX_HOST, moves: [{ from: was, to: target }] }, uid);
      const m = Array.isArray(s?.moves) ? s.moves[0] : null;
      if (m && m.from_exists && !m.to_exists) {
        let r = null;
        await withFolders(uid, [{ id: t.id, from: was, to: target }], () => { r = claim(target); if (!r || !r.created) throw new ApiError(409, 'bp_move_changed', 'The folder was taken meanwhile: try again.'); }, { ids: [t.id] });
        return done(r);
      }
    }
  }
  for (let n = 1; n <= GROW_TRIES; n++) {
    const path = at(withSuffix(slug, n));
    if (!validProjectPath(path)) throw new ApiError(400, 'bp_path_bad', pathProblem(path));
    if (getEntry(uid, path) || wasHeld(uid, t.id, path) || reservedUnder(uid)(path)) continue; // (a name a project keeps for itself, lib/folderName.js RESERVED_CHILD_NAMES, counts as taken inside it)
    if (o.cloneUrl) { // a clone goes into a folder that is not there yet (the op project_relocate_status only looks), then the repository comes in
      const s = await projectBridge({ op: 'project_relocate_status', host: SANDBOX_HOST, moves: [{ from: path, to: `${path}-probe` }] }, uid);
      if (Array.isArray(s?.moves) && s.moves[0]?.from_exists) continue;
      const r = claim(path, n > 1 ? slug : '');
      if (!r) continue;
      startClone(uid, path, o.cloneUrl); // in the background: the task exists now; "Cloning…" in its view, and Clone it when it failed (never a deleted task)
      return done({ ...r, cloned: false, cloning: true });
    }
    const op = await projectBridge({ op: 'project_create', host: SANDBOX_HOST, fullPath: path, files: scaffold(name, slug, o.desc || '', '', o.chat || ''), fresh: true }, uid);
    if (op.taken) continue; // a folder of that name is already in the workspace: never adopt it here
    const r = claim(path, n > 1 ? slug : '');
    if (r) return done(r);
  }
  throw new ApiError(409, 'bp_exists', 'No free folder name for this task: rename it and try again.');
}

// A NEW project of the page (2026-12-22: the human-friendly name is always given by the member, and the file-friendly name
// is always generated): { name, parent?, description?, todo?, from_todo?, clone_url? }. The name is the task's TITLE, as typed
// (whitespace collapsed); `parent` = the task it goes under (0 / absent = the top level), never a folder path. The folder is the task's
// own business: the grow rule makes it (projectGrow: <the parent's place>/growSlug(title), the next -N when taken), so there is one
// implementation of the name -> folder rule. The scaffold / clone / remote / steps are what createProject does for an existing folder.
// Nothing stays behind when a step fails: the new task goes again.
const TITLE_MAX = 300;
async function createByName(uid, b, name, desc) {
  const title = String(name).replace(/\s+/g, ' ').trim();
  if (!title) throw new ApiError(400, 'bp_bad', 'name is required.');
  if (title.length > TITLE_MAX) throw new ApiError(422, 'bp_task_bad', `A name holds up to ${TITLE_MAX} characters.`);
  let up = 0;
  const pn = b.parent === undefined || b.parent === null || b.parent === '' ? 0 : Number(b.parent);
  if (Number.isNaN(pn)) throw new ApiError(400, 'bp_bad', 'Pick the parent from your tasks.');
  if (pn) {
    let par = null;
    try { par = Number.isSafeInteger(pn) && pn > 0 ? ownedPost(uid, pn, 'todo') : null; } catch { par = null; }
    if (!par || par.status === 'trash') throw new ApiError(400, 'bp_bad', 'Pick the parent from your tasks.');
    up = par.id;
  }
  const url = String(b.clone_url ?? '').trim();
  if (url && !validRemote(url)) throw new ApiError(422, 'bp_bad_remote', 'That is not an accepted clone address (an ssh URL such as git@host:group/repo.git, or an https URL).');
  assertProjectCap(uid); // the tier's maxProjects, before anything is created or cloned
  const chat = url ? '' : todoChat(uid, b.from_todo);
  const now = Math.floor(Date.now() / 1000);
  // the task is made here, not through createPost: a project is never counted as an open todo (lib/caps.js), and the cap above is the one that applies
  const id = run(`INSERT INTO posts (user_id, type, parent_id, title, content, status, menu_order, created_at, updated_at)
    VALUES (:uid, 'todo', :up, :title, '', 'publish', (SELECT COALESCE(MAX(menu_order), 0) + 1 FROM posts WHERE user_id = :uid AND type = 'todo' AND parent_id IS :up), :now, :now)`,
  { uid, up: up || null, title, now }).id;
  bumpRev(uid);
  let r;
  try { r = await projectGrow(uid, id, { desc, chat, cloneUrl: url }); } catch (e) {
    if (!ownDir(id)) { run("DELETE FROM posts WHERE id = :id AND user_id = :uid AND type = 'todo'", { id, uid }); bumpRev(uid); }
    throw e;
  }
  if (!url) {
    const text = stepsText(String(b.todo ?? '').slice(0, 100000), !!chat);
    if (text) { importSteps(uid, id, parseSteps(text, 'ToDo.md')); await deliverContext(uid, r.full_path); }
  }
  recentsAdd(uid, 'project', -id, projectTitle(uid, id));
  return { ok: true, id: -id, full_path: r.full_path, title: projectTitle(uid, id), adopted: false, ...(url ? { cloned: false, cloning: true } : {}) };
}

export async function projectsCreate(uid, b) {
  const name = String(b.name ?? '').trim();
  const nsId = parseInt(b.namespace_id, 10) || 0;
  const desc = String(b.description ?? '');
  if (!nsId && typeof b.folder === 'string') { // a caller that names a FOLDER (the cli, tests, an existing repo to adopt): the project is titled humanName(its folder)
    if (!name) throw new ApiError(400, 'bp_bad', 'name is required.');
    return createProject(uid, b, name, desc);
  }
  if (!nsId) return createByName(uid, b, name, desc); // the page: a name and a parent task
  // The branch below (create a repo on GitHub under a namespace) is kept but no longer called by the SPA.
  if (!name || !nsId) throw new ApiError(400, 'bp_bad', 'name and namespace_id are required.');
  const ns = await namespaceById(uid, nsId);
  const slug = slugify(name);
  const repo = await ghApi(uid, 'POST', ns.kind === 'user' ? '/user/repos' : `/orgs/${encodeURIComponent(ns.path)}/repos`,
    { name: slug, description: desc, private: true, auto_init: false, has_wiki: true });
  const full = String(repo.full_name), web = String(repo.html_url), wiki = `${web}/wiki`;
  dropRepoCache(uid);
  for (const [path, content] of Object.entries(scaffold(name, slug, desc, wiki))) {
    try {
      await ghApi(uid, 'PUT', `/repos/${full}/contents/${encodeURIComponent(path).replace(/%2F/g, '/')}`,
        { message: `Initial commit: Claude-empowered project scaffold (${path})`, content: Buffer.from(content).toString('base64') });
    } catch (e) { throw new ApiError(502, 'bp_create_partial', `Repository created on GitHub (${web}) but seeding ${path} failed: ${e.message}`); }
  }
  return { ok: true, id: Number(repo.id), full_path: full, web_url: web, wiki_url: wiki };
}

// bp_tpl_*(): the four scaffold files committed into a new repo (a todo-chat.md besides, for a promoted todo). No steps file: the steps are tasks.
// A todo promoted to a project (2026-12-13): the todo's WHOLE chat history goes with it as a file, and reading it is the first task.
// -> the markdown of every chat turn of the member's own todo `id`, '' when there is no such todo or it has no chat. Capped at CHAT_MAX
// characters, keeping the NEWEST turns (the file says when older ones were left out).
export const CHAT_FILE = 'todo-chat.md', CHAT_MAX = 600000;
export function todoChat(uid, id) {
  const n = parseInt(id, 10);
  if (!(n > 0)) return '';
  let t;
  try { t = ownedPost(uid, n, 'todo'); } catch { return ''; }
  if (!t) return '';
  const turns = childrenOf(uid, t.id, 'chat').flatMap((c) => { const tr = getMeta(c.id, '_bp_chat_transcript', []); return Array.isArray(tr) ? tr : []; })
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && String(m.content ?? '').trim());
  if (!turns.length) return '';
  const parts = []; let size = 0, cut = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const m = turns[i], s = `## ${m.role === 'user' ? 'Member' : 'Assistant'}${m.ts ? ` (${m.ts})` : ''}\n\n${String(m.content).trim()}\n`;
    if (size + s.length > CHAT_MAX && parts.length) { cut = i + 1; break; }
    parts.unshift(s.length > CHAT_MAX ? s.slice(0, CHAT_MAX) + '\n[cut]\n' : s); size += s.length;
  }
  return `# Chat history of the task "${String(t.title || '').replace(/\s+/g, ' ').trim()}"\n\nThis project was promoted from that task. Below is its whole chat, oldest turn first.\n`
    + (cut ? `(The ${cut} oldest turn${cut === 1 ? ' was' : 's were'} left out: the chat was too long.)\n` : '') + '\n' + parts.join('\n');
}
const CHAT_TASK = `- [ ] Read ${CHAT_FILE} (the whole chat history of the todo this project was promoted from) and analyse it: what is the goal, what was decided, what is still open. Write the result into CLAUDE.md and add the open work as steps (mam-task add).\n`;
// The text of a new project's first steps (markdown task lines, read by parseSteps): the chat task of a promoted todo, then what the
// caller passed. '' = no steps at all.
const stepsText = (seed, chat) => (chat ? CHAT_TASK : '') + (seed.trim() ? seed.trimEnd() + '\n' : '');
function scaffold(name, slug, desc, wiki, chat = '') {
  const d = desc || 'TODO: one-line description of this project.';
  return {
    ...(chat ? { [CHAT_FILE]: chat } : {}),
    'CLAUDE.md': `# ${name}\n\n${d}\n\n## Overview\n\nThis project is Claude-empowered: project-scoped Claude assets live in \`.claude/\`,\n`
      + (wiki ? `and ongoing documentation is tracked in the GitLab wiki (see the project's Wiki tab,\nor the sibling \`${slug}.wiki\` repo cloned next to this one).\n` : 'and ongoing documentation lives in the repo itself.\n')
      + '\n## Steps\n\nThe steps of this project are in the app, not in a file of the repo: `mam-task list` (from inside the project) shows them.\n'
      + '\n## Conventions\n\n'
      + '- TODO: describe build / run / test commands here so Claude can use them.\n- TODO: note any architecture or naming conventions worth preserving.\n',
    '.claude/settings.json': '{\n  "permissions": {\n    "allow": [],\n    "deny": []\n  }\n}\n',
    'README.md': `# ${name}\n\n${desc}\n` + (wiki ? `\nDocumentation is maintained in the project [wiki](${wiki}).\n` : ''),
    '.gitignore': 'node_modules/\ndist/\nbuild/\n*.log\n.env\n.DS_Store\n',
  };
}

// Preload hook body: make sure the member's repo list is cached before a links/graph route reads it (sync provider).
export async function warmProjects(uid) {
  try { await githubRepos(uid); } catch { /* not connected / unreachable: links degrade without projects */ }
}

// bp_links_projects(): non-archived repos as {id, path}; reads the repo cache (warmProjects fills it).
export function installProjectProvider() {
  setProjectProvider((uid) => {
    // `title` = the project's NAME (2026-12-22): the task's title for a registry project, the repository's name for a GitHub-only one
    const reg = listRegistry(uid), byPath = new Map(reg.map((r) => [r.full_path.toLowerCase(), r]));
    const nameOf = (r) => { const e = byPath.get(String(r.path).toLowerCase()); return e ? entryLabel(e.full_path, e) : (r.name || String(r.path).split('/').pop()); };
    const gh = (cachedRepos(uid) || []).filter((r) => !r.archived).map((r) => ({ id: r.id, path: r.path, title: nameOf(r) }));
    const have = new Set(gh.map((r) => r.path.toLowerCase()));
    return gh.concat(reg.filter((r) => !have.has(r.full_path.toLowerCase())).map((r) => ({ id: -r.id, path: r.full_path, title: entryLabel(r.full_path, r) })));
  });
}
