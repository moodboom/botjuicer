// folderMove.js: a task moved in the tree takes its folder along (2026-12-21, replacing "a move never moves a folder": the tree and the
// folders must not drift apart). After a move that changes a parent, every task with a folder in the moved subtree has its folder at
//   <the path the tree gives its parent>/<its own folder name (the last segment, kept)>
// where the path the tree gives a task is its folder when it has one, else the path of ITS parent plus the slug of its title (growSlug, the rule
// a new folder's name follows), and '' at the top level (a top-level task's folder sits directly under the member's projects).
// A move that only changes the order among the same siblings, or a subtree with no folder, moves nothing and asks nothing.
//
// The order of a move with folders: the workspace first (mam-ops project_relocate: sessions closed, folders, Claude Code's records, the second
// seat's clone, all or nothing), then ONE transaction: the task rows, the task_dir paths, the scheduled jobs and the remembered hosts that name a
// path. When the transaction fails the workspace is moved back (the inverse moves) and the failure is reported. Then each moved folder gets
// its .mam/context.md again.
//
// Asking: the page asks before such a move ("Are you sure? Any running session will be closed and files will be moved.", with "Always ask"),
// so a request without move_files answers 409 bp_move_files with the folders and the member's choice `ask` (user kv ASK_KEY, default on).
// A session (`mam-task move`) never asks: it must pass --move-files.
// A RENAME renames folders the same way (renamePlan: the same op, transaction, refusals and word; `mam-task change --title T --move-files`).
import { all, get, getUserKv, run, setUserKv, tx } from './db.js';
import { ApiError, bumpRev, getMeta, ownedPost, setMeta, setParentGuard, setTitleGuard } from './posts.js';
import { growSlug } from './projects.js';
import { pinDirectories } from './dirPins.js';
import { RESERVED_CHILD_NAMES, withSuffix } from './folderName.js';
import { pathProblem, validProjectPath, SANDBOX_HOST } from './sandbox.js';
import { projectBridge } from './bridge.js';
import { deliverContext, WAS_KEY } from './registry.js';
import { changeStep, placeTask, stepMoveTarget, showStep } from './taskTree.js';
import { recentsFollowMove } from './recents.js';

export const ASK_KEY = 'bp_ask_move_files';
export const askMoveFiles = (uid) => getUserKv(uid, ASK_KEY, true) !== false;
export const setAskMoveFiles = (uid, on) => { setUserKv(uid, ASK_KEY, !!on); return !!on; };

// A DIRECTORY TASK (lib/treePaths.js): a plain task without files that stands for one directory level above folders, made when the tree was
// rebuilt to match the folder paths. post_kv DIR_NAME_KEY holds the directory's exact name, which the rule uses in place of growSlug(title)
// (a name such as "My.Dir" does not survive slugging).
export const DIR_NAME_KEY = '_dir_name';
// A PLAIN task (it has its own title, state and steps) that has folders beneath it is their directory; the name of that directory is pinned on
// the task the moment a folder first lands beneath it (lib/dirPins.js), so the tree never derives it from the title again (a title is free to
// change; the generator changed in 2026-12-22). A separate key from DIR_NAME_KEY on purpose: a `_dir_name` makes a task a free directory task
// (caps, All tasks, wikilinks), which a plain task with a title and steps is not.
export const DIR_PIN_KEY = '_dir_pin';
// SUFFIXED (review fix A5, 2026-12-23): post_kv `_dir_suffixed` = the name a folder WOULD have had, written in the same transaction that gave it a
// collision suffix (a new folder, a rename or a move: free() added -N to that name). Only such a folder is ever de-suffixed again (a move back, an
// undo); a name nobody's collision rule gave (taxes-2025, foo-5) is never read as a suffix.
export const SUFFIX_KEY = '_dir_suffixed';
export const suffixOf = (id) => String(getMeta(id, SUFFIX_KEY, '') || '');
export const setSuffixMark = (id, base) => { if (base) setMeta(id, SUFFIX_KEY, base); else run('DELETE FROM post_kv WHERE post_id = :id AND key = :k', { id, k: SUFFIX_KEY }); };
// the base name of folder leaf `leaf` of task `id` when it carries a collision suffix the rule gave it; else the leaf itself
const suffixBase = (id, leaf) => { const m = suffixOf(id); return m && leaf.startsWith(`${m}-`) && /^\d+$/.test(leaf.slice(m.length + 1)) ? m : leaf; };
const treeNamed = (uid, id) => !!get(`SELECT 1 AS x FROM post_kv WHERE post_id = :id AND key = '${DIR_NAME_KEY}'`, { id });

// The member's tree as the path rule reads it: byId (id -> {id, title, parent}), dirs (id -> folder), names (id -> directory name), kids.
export function treeOf(uid) {
  const rows = all("SELECT id, title, COALESCE(parent_id, 0) AS parent, menu_order FROM posts WHERE user_id = :uid AND type = 'todo' AND status != 'trash' ORDER BY menu_order, id", { uid });
  const byId = new Map(rows.map((r) => [r.id, { ...r }]));
  const dirs = new Map(all('SELECT todo, full_path FROM task_dir WHERE uid = :uid', { uid }).map((d) => [d.todo, d.full_path]));
  const names = new Map();
  for (const r of all(`SELECT k.post_id AS id, k.value FROM post_kv k JOIN posts p ON p.id = k.post_id WHERE p.user_id = :uid AND k.key = '${DIR_NAME_KEY}'`, { uid })) {
    try { const v = String(JSON.parse(r.value) ?? ''); if (v) names.set(r.id, v); } catch { if (r.value) names.set(r.id, String(r.value)); }
  }
  const pins = new Set();
  for (const r of all(`SELECT k.post_id AS id, k.value FROM post_kv k JOIN posts p ON p.id = k.post_id WHERE p.user_id = :uid AND k.key = '${DIR_PIN_KEY}'`, { uid })) {
    if (names.has(r.id)) continue; // a real directory name wins
    try { const v = String(JSON.parse(r.value) ?? ''); if (v) { names.set(r.id, v); pins.add(r.id); } } catch { if (r.value) { names.set(r.id, String(r.value)); pins.add(r.id); } }
  }
  return { byId, dirs, names, pins };
}
export const kidsOf = (byId) => {
  const kids = new Map();
  for (const r of byId.values()) (kids.get(r.parent) || kids.set(r.parent, []).get(r.parent)).push(r.id);
  return kids;
};
// placeOf(id): the path the tree gives task `id` as a parent: its folder; else its parent's place plus its directory name (a directory task)
// or the slug of its title; '' for the top level. folderOf(id) may answer a planned folder instead of the stored one.
export function placer(byId, names, folderOf) {
  const placeOf = (id, n = 0) => {
    if (!id || n > 64) return '';
    const f = folderOf(id);
    if (f) return f;
    const r = byId.get(id); if (!r) return '';
    const up = placeOf(r.parent, n + 1);
    return (up ? up + '/' : '') + (names.get(id) || growSlug(r.title));
  };
  return placeOf;
}
// The path the rule gives a task with a folder: its parent's place plus its own folder name (the last segment).
export const rulePath = (placeOf, byId, id, folder) => { const up = placeOf(byId.get(id)?.parent || 0); return (up ? up + '/' : '') + folder.split('/').pop(); };

// The new folder of every task with a folder in the subtrees of `moves` ([{ id, parent }], parent 0 = the top level, as it will be after the
// move): [{ id, from, to }] for each folder whose path changes. Moves whose parent does not change are left out (order only).
// plan.dirs: the DIRECTORY moves that go with it (dirMoves).
export function folderPlan(uid, moves) {
  const { byId, dirs, names, pins } = treeOf(uid);
  const real = moves.filter((m) => byId.has(m.id) && byId.get(m.id).parent !== (m.parent || 0));
  if (!real.length) return withDirs([], []);
  const was = placer(byId, names, (id) => dirs.get(id));
  const before = new Map(real.filter((m) => !dirs.has(m.id)).map((m) => [m.id, was(m.id)])); // a moved task without a folder: its directory now
  for (const m of real) byId.get(m.id).parent = m.parent || 0;
  const kids = kidsOf(byId);
  const next = new Map(); // id -> the new folder (only tasks of the moved subtrees with a folder)
  const placeOf = placer(byId, names, (id) => (next.has(id) ? next.get(id) : dirs.get(id)));
  // A moved folder keeps its own name; where the new parent already holds that name (another folder, a directory, a remembered one, a name a
  // project keeps for itself) it gets the next suffix (2026-12-22: the same rule as a rename), and so does a name two moved folders would share.
  const moving = new Set();
  { const s0 = new Set(); const gather = (id, n = 0) => { if (s0.has(id) || n > 64) return; s0.add(id); if (dirs.has(id)) moving.add(dirs.get(id)); for (const k of kids.get(id) || []) gather(k, n + 1); }; for (const m of real) gather(m.id); }
  const held = takenPaths(uid, moving, [...byId.keys()].filter((i) => dirs.has(i) && moving.has(dirs.get(i))));
  const claimed = new Set();
  const marks = new Map(); // id -> the suffix marker to write with the move ('' = none)
  const free = (to0) => {
    const i = to0.lastIndexOf('/'), up = i < 0 ? '' : to0.slice(0, i + 1), leaf = to0.slice(i + 1);
    for (let n = 1; n <= RENAME_TRIES; n++) { const to = up + withSuffix(leaf, n); if (!held(to) && !claimed.has(to.toLowerCase())) { claimed.add(to.toLowerCase()); return to; } }
    throw new ApiError(409, 'bp_move_taken', `No free folder name could be found for "${leaf}" there: give the task a different name.`);
  };
  // The leaf task `id` gets under `up` ('' or 'a/b/'): the base name its collision suffix hid (suffixBase: only a suffix the rule itself gave) when
  // that is free there, else the current leaf; the next suffix when that is taken. -> { leaf, mark }: mark = the base the suffix was added to
  // ('' = the name is plain), or undefined when the leaf did not change (the task's marker stays as it is).
  const nameFor = (id, cur, up) => {
    const base = suffixBase(id, cur);
    let L = cur;
    if (base !== cur && !held(up + base) && !claimed.has((up + base).toLowerCase())) L = base;
    const to = free(up + L), leaf = to.slice(to.lastIndexOf('/') + 1);
    if (leaf === cur) return { leaf, mark: undefined };
    return { leaf, mark: leaf === L ? '' : L };
  };
  // A moved task WITHOUT a folder of its own that has folders beneath it is their directory (a pinned plain task, a directory task): its directory
  // takes the suffix too when the new parent holds the name, its children go under the suffixed name, and the name is written as its pin / name.
  const beneath = (id, n = 0) => n < 64 && (kids.get(id) || []).some((k) => dirs.has(k) || beneath(k, n + 1));
  const dirPins = [];
  for (const m of real) {
    if (dirs.has(m.id) || !before.has(m.id) || !beneath(m.id)) continue;
    const row = byId.get(m.id), cur = names.get(m.id) || growSlug(row.title), up = placeOf(row.parent);
    const { leaf, mark } = nameFor(m.id, cur, (up ? up + '/' : ''));
    if (leaf !== cur) { names.set(m.id, leaf); dirPins.push({ id: m.id, name: leaf, key: treeNamed(uid, m.id) ? DIR_NAME_KEY : DIR_PIN_KEY, mark }); }
  }
  const roots = new Set(real.map((m) => m.id));
  const seen = new Set();
  const walk = (id, n = 0) => {
    if (seen.has(id) || n > 64) return; seen.add(id);
    const f = dirs.get(id);
    if (f) {
      const leaf0 = f.slice(f.lastIndexOf('/') + 1);
      const up = rulePath(placeOf, byId, id, f).slice(0, -leaf0.length); // the parent's place and the slash
      if (up + leaf0 === f) next.set(id, f); // (the place did not change: nothing is renamed)
      else {
        // only the moved folder itself may lose a suffix its collision rule gave it (what is inside it keeps its names)
        const r = roots.has(id) ? nameFor(id, leaf0, up) : (() => { const to = free(up + leaf0), leaf = to.slice(to.lastIndexOf('/') + 1); return { leaf, mark: leaf === leaf0 ? undefined : leaf0 }; })();
        next.set(id, up + r.leaf);
        if (r.mark !== undefined) marks.set(id, r.mark);
      }
    }
    for (const k of kids.get(id) || []) walk(k, n + 1);
  };
  for (const m of real) walk(m.id);
  const plan = [...next].filter(([id, to]) => dirs.get(id) !== to).map(([id, to]) => ({ id, from: dirs.get(id), to, up: byId.get(id)?.parent || 0, ...(marks.has(id) ? { mark: marks.get(id) } : {}) })); // up = its parent after the move (the refusals name it)
  return withDirs(plan, dirMoves(dirs, plan, [...before].map(([id, from]) => ({ from, to: placeOf(id) }))), dirPins);
}

// The directory a task without a folder stands for follows the folders beneath it (2026-12-21: nothing is left behind): a directory
// move { from, to } goes with a plan when at least one folder of the plan lies inside `from`, no folder that stays lies inside it (the
// directory is still someone's place then), and it is not inside a folder or directory that moves anyway. The op (mam-ops
// project_relocate, kind 'dir') moves the rest of its contents and removes it; `to` must not exist (never merged).
function dirMoves(dirs, plan, cand) {
  const moving = new Set(plan.map((p) => p.from));
  const inside = (p, d) => p.startsWith(d + '/');
  const ok = cand.filter((c) => c.from && c.to && c.from !== c.to && plan.some((p) => inside(p.from, c.from))
    && ![...dirs.values()].some((f) => !moving.has(f) && (inside(f, c.from) || f === c.from)));
  return ok.filter((c) => !plan.some((p) => inside(c.from, p.from)) && !ok.some((o) => o !== c && inside(c.from, o.from)));
}
// plan.dirs: the directory moves that go with it; plan.pins: [{ id, name, key }] the directory names to write (inside the transaction) for folderless tasks
// whose directory had to take a suffix on the way.
const withDirs = (plan, dirs, pins = []) => Object.defineProperties(plan, { dirs: { value: dirs, enumerable: false }, pins: { value: pins, enumerable: false } });
// (A folder loses a collision suffix again only when the rule gave it that suffix: SUFFIX_KEY, suffixBase, nameFor.)

// Renaming a task renames its folder (2026-12-21): { plan: [{ id, from, to }], dirName } for task `id` titled `title` from now on.
//   A task with a folder: the folder's last segment becomes growSlug(title); every folder of a task under it inside that folder follows.
//   A task without one (a directory task, or a plain task with folders beneath): the directory the tree gives it (placeOf) becomes
//   <its parent's place>/growSlug(title); every folder of a task under it inside that directory follows; a directory task's name follows
//   (dirName, '' = unchanged).
// Nothing (and no dialog) when the slug of the new title is the slug of the old one (capitals, spaces, punctuation), or no folder is involved.
// An existing folder is never renamed to match its title by itself: only this rename does it.
export function renamePlan(uid, id, title) {
  const { byId, dirs, names, pins } = treeOf(uid);
  const row = byId.get(Number(id));
  const gen = growSlug(title);
  const own0 = dirs.get(row.id); // the mark of the folder's collision suffix is cleared whenever the name the title generates IS the folder's name (review round 2, item 10)
  const none = { plan: withDirs([], []), dirName: '', dirKey: DIR_NAME_KEY, dirMark: '', ownMark: own0 && row && own0.split('/').pop() === gen ? '' : undefined };
  if (!row) return none;
  if (gen === growSlug(row.title)) return none; // the same name in other capitals, spaces or punctuation (or the same title saved again): nothing moves
  const placeOf = placer(byId, names, (x) => dirs.get(x));
  const own = dirs.get(row.id);
  const from = own || placeOf(row.id);
  const up = own ? (own.includes('/') ? own.slice(0, own.lastIndexOf('/')) : '') : placeOf(row.parent);
  const kids = kidsOf(byId), follow = []; // the folders of the tasks under it inside `from`: they follow
  const seen = new Set([row.id]);
  const walk = (x, n = 0) => {
    for (const k of kids.get(x) || []) {
      if (seen.has(k) || n > 64) continue; seen.add(k);
      const f = dirs.get(k);
      if (f && f.startsWith(from + '/')) follow.push({ id: k, from: f });
      walk(k, n + 1);
    }
  };
  walk(row.id);
  // The new name is compared with the folder's ACTUAL last segment (not with the slug of the old title); a name another folder under the same
  // parent already has gets the next suffix (2026-12-22: the suffix rule holds for a rename as for a move), and the member sees that folder in the confirm dialog.
  const held = takenPaths(uid, new Set([...(own ? [own] : []), ...follow.map((f) => f.from)]), [row.id, ...follow.map((f) => f.id)]);
  let to = '', seg = '', free = false, used = 1;
  for (let n = 1; n <= RENAME_TRIES && !free; n++) {
    used = n; seg = withSuffix(gen, n); to = (up ? up + '/' : '') + seg;
    free = to === from || !held(to); // the folder already has this name, or the name is free
  }
  if (!free) throw new ApiError(409, 'bp_move_taken', `No free folder name could be found for "${String(title).trim()}" (${gen}, ${gen}-2 ... ${gen}-${RENAME_TRIES} are all taken here): give it a different name.`);
  const dirName = !own && names.has(row.id) && names.get(row.id) !== seg ? seg : '';
  const dirKey = pins.has(row.id) ? DIR_PIN_KEY : DIR_NAME_KEY; // a pinned plain task keeps its pin (it does not become a directory task)
  const dirMark = used > 1 ? gen : ''; // a directory's name that took a collision suffix (SUFFIX_KEY, written with the name)
  const ownMark = own ? dirMark : undefined;
  if (from === to) return { plan: withDirs([], []), dirName, dirKey, dirMark, ownMark };
  const plan = [];
  if (own) plan.push({ id: row.id, from, to, up: byId.get(row.id)?.parent || 0, title, mark: used > 1 ? gen : '' }); // mark: the collision suffix is written down (SUFFIX_KEY), or cleared when the plain name is free // title = the NEW title: the refusals quote what the member typed
  for (const f of follow) plan.push({ id: f.id, from: f.from, to: to + f.from.slice(from.length), up: byId.get(f.id)?.parent || 0 });
  return { plan: withDirs(plan, own ? [] : dirMoves(dirs, plan, [{ from, to }])), dirName, dirKey, dirMark, ownMark };
}
const RENAME_TRIES = 100;

// A rename with its folders, as safe as a move: under the member's lock (lockedMove), the member's word (moveFiles === true exactly; else
// 409 bp_move_files with the folders), the list the page showed (shown: body `folders`, samePlanShown), then the same op and transaction as
// a move (withFolders), whose transaction makes the plan again (replan) and refuses a changed one; the pending record carries the tasks
// (ids), so an interrupted rename is put back by reconcile with the title and the directory name NOT applied (the transaction that applies
// them is the one that drops the pending record). apply() writes the title (inside the transaction; it must pass RENAME_OK to updatePost).
// -> { result, moved }. renameLocked: the same for a caller that holds the lock already.
export const renameWithFolders = (uid, row, title, moveFiles, apply, opts = {}) => lockedMove(uid, () => renameLocked(uid, row, title, moveFiles, apply, opts), opts);
export async function renameLocked(uid, row, title, moveFiles, apply, { shown, ...opts } = {}) {
  const { plan, dirName, dirKey, dirMark, ownMark } = renamePlan(uid, row.id, title);
  if (plan.length && moveFiles !== true) throw needWord(uid, plan, [row.title]);
  if (plan.length) samePlanShown(plan, shown);
  const replan = () => renamePlan(uid, row.id, title).plan;
  const result = await withFolders(uid, plan, () => {
    const now = renamePlan(uid, row.id, title); // inside the transaction: the directory name too is what the plan was made with
    if (now.dirName !== dirName) throw changed();
    const r = apply(); if (dirName) { setMeta(row.id, dirKey, dirName); setSuffixMark(row.id, dirMark); } if (ownMark !== undefined) setSuffixMark(row.id, ownMark); return r;
  }, { ...opts, replan, ids: [row.id, ...plan.map((p) => p.id)] });
  return { result, moved: plan.map((p) => ({ from: p.from, to: p.to })), closed: takeClosed(uid) };
}

// Every other rename (the chat's tool, the calendar, a restored version, the plain post route, the notes save) passes here (posts.js
// updatePost): a rename that would move folders is refused there (those paths cannot ask), a directory task's name follows otherwise.
setTitleGuard((uid, row, title) => {
  if (growSlug(title) === growSlug(row.title)) { // the common case, without reading the tree (a stale suffix mark of a folder whose name now IS the generated one is cleared)
    if (!suffixOf(row.id)) return null;
    const f = get('SELECT full_path FROM task_dir WHERE todo = :id', { id: row.id });
    return f && f.full_path.split('/').pop() === growSlug(title) ? () => setSuffixMark(row.id, '') : null;
  }
  const { plan, dirName, dirKey, dirMark, ownMark } = renamePlan(uid, row.id, title);
  if (plan.length) {
    const e = needWord(uid, plan, [row.title]);
    e.message = `Renaming it renames ${foldersOf(plan)} on disk: rename it in the task view or in All tasks (they ask first).`;
    throw e;
  }
  return dirName || ownMark !== undefined ? () => { if (dirName) { setMeta(row.id, dirKey, dirName); setSuffixMark(row.id, dirMark); } if (ownMark !== undefined) setSuffixMark(row.id, ownMark); } : null;
});
// The same for a new PARENT (the chat's set-parent tool, the plain post route, import, changeStep's `under`): a parent change that would
// move folders is refused there (409 bp_move_files with where to do it); the page's own parent controls use the move route, which asks.
setParentGuard((uid, row, parent) => {
  const plan = folderPlan(uid, [{ id: row.id, parent: parent || 0 }]);
  if (!plan.length) return;
  const e = needWord(uid, plan, [row.title]);
  e.message = `Moving it moves ${foldersOf(plan)} on disk: move it in All tasks or in the task view (they ask first).`;
  throw e;
});

// What a refusal says to a member who typed a TITLE (2026-12-22): the task's title and its parent's, in their words; the folder path
// stays only at the end, in brackets.
const quoted = (t) => `"${String(t ?? '').trim() || 'this task'}"`;
const nameOf = (p) => p.title || titleOf(p.id);
const titleOf = (id) => get('SELECT title FROM posts WHERE id = :id', { id: Number(id) || 0 })?.title;
const parentOf = (id) => get('SELECT q.title FROM posts p JOIN posts q ON q.id = p.parent_id WHERE p.id = :id', { id: Number(id) || 0 })?.title;
const under = (p) => { const t = p.up === undefined ? parentOf(p.id) : titleOf(p.up); return t ? `under ${quoted(t)}` : 'at the top level'; };
// "the folder of "Title"" / "3 folders": the folders of a plan, named by the task they belong to
export const foldersOf = (plan) => (plan.length === 1 ? `the folder of ${quoted(nameOf(plan[0]))} [${plan[0].from}]` : `${plan.length} folders`);

// The folder paths that are not free for a folder that moves: held by a folder of another task that stays (or one inside it: a directory is
// taken by what is in it), or remembered by a former project's _task_dir_was. `moving` = the folders that leave their place. -> (path) => bool.
// Compared without regard to capitals. (Disk is checked by the op: a `to` that exists there is refused.)
export function takenPaths(uid, moving, exceptIds = []) {
  const lc = (x) => x.toLowerCase();
  const stay = all('SELECT full_path FROM task_dir WHERE uid = :uid', { uid }).map((d) => lc(d.full_path)).filter((f) => ![...moving].some((m) => lc(m) === f));
  const skip = new Set(exceptIds.map(Number)); // a task's OWN remembered folder does not count against it (renaming a former project back)
  const was = new Set(all(`SELECT k.post_id AS id, k.value FROM post_kv k JOIN posts p ON p.id = k.post_id WHERE p.user_id = :uid AND k.key = '${WAS_KEY}'`, { uid }).filter((r) => !skip.has(r.id)).map((r) => { try { return lc(String(JSON.parse(r.value))); } catch { return ''; } }));
  const disk = diskTaken(uid);
  const reserved = reservedUnder(uid);
  return (to) => { const t = lc(to); return was.has(t) || disk.has(t) || reserved(to) || stay.some((f) => f === t || f.startsWith(t + '/')); };
}
// A generated name that a PROJECT uses for itself at the top of its own folder (sources, upload, links, build ...: lib/folderName.js
// RESERVED_CHILD_NAMES) is taken inside that project. (Directly inside it: `to`'s directory is a task's folder.) -> (path) => bool.
export function reservedUnder(uid) {
  const lc = (x) => x.toLowerCase(), names = new Set(RESERVED_CHILD_NAMES);
  const projects = new Set(all('SELECT full_path FROM task_dir WHERE uid = :uid', { uid }).map((d) => lc(d.full_path)));
  return (to) => { const i = to.lastIndexOf('/'); return i > 0 && projects.has(lc(to.slice(0, i))) && names.has(lc(to.slice(i + 1))); };
}
// A name that exists only ON DISK (made by hand, the parent's sources/ or upload/): the registry cannot know, the workspace op refuses it
// ("the folder X is already taken"). The refusal is remembered for ten minutes so the next plan (and the one after the member's second
// confirmation) goes to the next suffix.
const DISK_TTL_MS = 10 * 60 * 1000;
const diskMarks = new Map();
export const markDiskTaken = (uid, path) => { const m = diskMarks.get(uid) || diskMarks.set(uid, new Map()).get(uid); m.set(String(path).toLowerCase(), Date.now() + DISK_TTL_MS); };
function diskTaken(uid) {
  const m = diskMarks.get(uid), out = new Set();
  if (!m) return out;
  for (const [k, until] of m) { if (until < Date.now()) m.delete(k); else out.add(k); }
  return out;
}
export const diskRefusal = (e) => /the folder (\S+) is already taken/.exec(String(e?.message || ''))?.[1] || '';

// Refuse a plan whose target is taken: by a folder that stays (the registry), remembered by another task (_task_dir_was), inside a folder that
// stays where another task's folder lives, twice in the plan, or not a valid folder path. Disk is checked by the op (a `to` that exists).
export function checkPlan(uid, plan) {
  const moving = new Set(plan.map((p) => p.from)), tos = new Map();
  const stay = all('SELECT todo, full_path FROM task_dir WHERE uid = :uid', { uid }).filter((d) => !moving.has(d.full_path));
  const was = new Set(all(`SELECT k.value FROM post_kv k JOIN posts p ON p.id = k.post_id WHERE p.user_id = :uid AND k.key = '${WAS_KEY}'`, { uid }).map((r) => { try { return String(JSON.parse(r.value)); } catch { return ''; } }));
  const lc = (s) => s.toLowerCase();
  for (const p of plan) {
    if (!validProjectPath(p.to)) throw new ApiError(409, 'bp_move_taken', `${pathProblem(p.to)} (${quoted(nameOf(p))}) [${p.to}]`);
    if (tos.has(lc(p.to))) throw new ApiError(409, 'bp_move_taken', `${quoted(nameOf(tos.get(lc(p.to))))} and ${quoted(nameOf(p))} would get the same folder: give one of them a different name. [${p.to}]`);
    tos.set(lc(p.to), p);
    if (stay.some((d) => lc(d.full_path) === lc(p.to)) || was.has(p.to)) throw new ApiError(409, 'bp_move_taken', `Another task ${under(p)} already has a name that gives the same folder as ${quoted(nameOf(p))}: give this one a different name. [${p.to}]`);
    const inner = stay.find((d) => d.full_path.startsWith(p.from + '/'));
    if (inner) throw new ApiError(409, 'bp_move_taken', `The folder of ${quoted(nameOf(p))} holds the folder of another task, ${quoted(titleOf(inner.todo))}: move that one first. [${p.from}]`);
  }
  for (const d of plan.dirs || []) { // a directory that follows: its new name must be free of folders too (the op checks the disk)
    if (!validProjectPath(d.to)) throw new ApiError(409, 'bp_move_taken', `A folder that goes with ${quoted(plan[0] ? nameOf(plan[0]) : '')} would get a name that is not usable: rename it and try again. [${d.to}]`);
    if (stay.some((s) => lc(s.full_path) === lc(d.to) || lc(s.full_path).startsWith(lc(d.to) + '/')) || was.has(d.to)) throw new ApiError(409, 'bp_move_taken', `A folder that goes with ${quoted(plan[0] ? nameOf(plan[0]) : '')} would land where another one is: give it a different name. [${d.to}]`);
  }
  return plan;
}

// The rows that name a folder path, rewritten (inside the caller's transaction): task_dir, the scheduled jobs, the remembered hosts.
function rewritePaths(uid, plan) {
  const t = Math.floor(Date.now() / 1000);
  for (const p of plan) {
    run('UPDATE task_dir SET full_path = :to, updated_at = :t WHERE todo = :id AND uid = :uid', { to: p.to, t, id: p.id, uid });
    run('UPDATE jobs SET project = :to WHERE uid = :uid AND project = :from', { to: p.to, from: p.from, uid });
  }
  recentsFollowMove(uid, plan);
  const hosts = getUserKv(uid, 'bp_project_hosts', null);
  if (hosts && typeof hosts === 'object') {
    let changed = false;
    for (const p of plan) if (hosts[p.from] !== undefined) { hosts[p.to] = hosts[p.from]; delete hosts[p.from]; changed = true; }
    if (changed) setUserKv(uid, 'bp_project_hosts', hosts);
  }
}

// ---- crash safety ----
// The op (mam-ops project_relocate) keeps a journal in the workspace and can be asked where it stands (project_relocate_status) and
// finished or reversed (project_relocate_recover); it is NEVER sent twice (lib/bridge.js does not retry it). Before the op is sent, the
// move is written here as PENDING (user kv PENDING_KEY: [{id, moves, ids, back?, at}]); the transaction that records a finished move drops
// it. So whatever stops in between (the op's timeout, the workspace, this server), the pending entry is there, and reconcile() puts the
// workspace back to what the database says (the database never moved without the disk): a finished move without its transaction is moved
// back, an interrupted one is reversed. While an entry is pending (the workspace could not be reached to check it), no folder move and no
// move of those tasks is accepted.
export const PENDING_KEY = 'bp_relocate_pending';
const pending = (uid) => { const v = getUserKv(uid, PENDING_KEY, []); return Array.isArray(v) ? v : []; };
const savePending = (uid, list) => (list.length ? setUserKv(uid, PENDING_KEY, list) : run('DELETE FROM user_kv WHERE user_id = :uid AND key = :k', { uid, k: PENDING_KEY }));
const addPending = (uid, e) => savePending(uid, [...pending(uid).filter((x) => x.id !== e.id), e]);
const dropPending = (uid, id) => savePending(uid, pending(uid).filter((x) => x.id !== id));
export const hasPending = (uid) => pending(uid).length > 0;
// The pending entries whose moves touch `path` (the same folder, one above it or one inside it, at either end of a move): only those can be why
// `path` looks missing. -> [entry]
const nested = (a, b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
export const pendingTouching = (uid, path) => pending(uid).filter((e) => (e.moves || []).some((m) => nested(String(m.from), path) || nested(String(m.to), path)));
export const pendingList = (uid) => pending(uid);
// node server/cli.js moves <email> --drop <id>: forget one pending entry (the caller showed it first and has asked the workspace whether a move runs).
export function dropPendingMove(uid, id) { const e = pending(uid).find((x) => x.id === id); if (!e) return false; dropPending(uid, id); bumpRev(uid); return true; }
export const pendingUsers = () => all('SELECT user_id FROM user_kv WHERE key = :k', { k: PENDING_KEY }).map((r) => r.user_id);
let seq = 0;
const newId = () => `${Date.now().toString(36)}-${process.pid.toString(36)}-${(++seq).toString(36)}`; // the op's journal id: [A-Za-z0-9-]
const MSG_UNKNOWN = 'Your workspace stopped answering during the folder move, so it is not known yet where the folders are. They are checked and put back where they were as soon as your workspace answers again; until then, folders cannot be moved.';
const MSG_PENDING = 'An earlier folder move could not be checked yet: your workspace did not answer. Try again when your workspace is running.';
const unknown = () => new ApiError(409, 'bp_move_pending', MSG_UNKNOWN);
// errors that mean the op never ran: nothing to check
const NOT_RUN = new Set(['mam_exec_not_running', 'mam_exec_unavailable', 'mam_ops_updating', 'bp_claw_host']);
// The sessions the op closed (mam-ops stop_sessions_info: {name, seat, rel, convo}), for the route that answers the page, which restarts exactly
// those in their new folder. Kept per member under the move lock; takeClosed reads and clears it. A move that an error finished (afterFailure) has none.
const closedBy = new Map();
const CONVO = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// The op's `warnings` (mam-ops project_relocate: Claude's memory that had to stay with another folder, conversations that could not be told apart),
// in the member's words, for the answer of the move or rename (`warnings: [text]`; the page shows them in a toast, mam-task / mam-calendar and the chat tool print them).
const warnedBy = new Map();
export function warnWords(list) {
  const out = new Set();
  for (const w of Array.isArray(list) ? list : []) {
    const t = String(w);
    let m;
    if (/memory of .* stays where it is: another folder shares its key/.test(t)) out.add("Claude's memory for this folder stayed with the old name because another folder shares it.");
    else if (/memory of .* stays where it is: the new place has memory of its own/.test(t)) out.add("Claude's memory for this folder stayed where it was, because the new name already has memory of its own.");
    else if ((m = /^(\d+) Claude Code conversations? of /.exec(t))) out.add(`${m[1]} earlier Claude conversation${m[1] === '1' ? '' : 's'} could not be told from another folder's and stayed with the old name.`);
    else out.add(t.charAt(0).toUpperCase() + t.slice(1) + (/[.!?]$/.test(t) ? '' : '.'));
  }
  return [...out].slice(0, 4);
}
export function takeWarnings(uid) { const w = warnedBy.get(uid) || []; warnedBy.delete(uid); return warnWords(w); }
export function takeClosed(uid) {
  const list = closedBy.get(uid) || []; closedBy.delete(uid);
  return list.filter((c) => c && typeof c.name === 'string' && typeof c.rel === 'string').map((c) => ({
    name: c.name, seat: c.seat === 2 ? 2 : 1, rel: c.rel, convo: typeof c.convo === 'string' && CONVO.test(c.convo) ? c.convo : '',
  }));
}
// `known`: every folder the member has registered (the op finds the ones that share a Claude Code key with a moved folder on the disk, at any depth)
const relocate = (op, uid, id, moves) => op({ op: 'project_relocate', host: SANDBOX_HOST, id, moves, known: all('SELECT full_path FROM task_dir WHERE uid = :uid LIMIT 5000', { uid }).map((d) => d.full_path) }, uid);
const status = (op, uid, id, moves) => op({ op: 'project_relocate_status', host: SANDBOX_HOST, id, moves }, uid);
const recover = (op, uid, id, direction, moves) => op({ op: 'project_relocate_recover', host: SANDBOX_HOST, id, direction, moves }, uid);
const why = (e) => String(e?.message || 'the folder move failed').replace(/\.$/, '');
const inverse = (moves) => moves.map((m) => ({ ...m, from: m.to, to: m.from })); // a directory move stays one ({kind: 'dir'})

// One folder move at a time per member, in this process: plan + op + transaction (moves, bulk moves, step moves, a task growing a folder).
const locks = new Map();
export function withMoveLock(uid, fn) {
  const prev = locks.get(uid) || Promise.resolve();
  let release;
  const mine = new Promise((r) => { release = r; });
  locks.set(uid, mine);
  return prev.then(async () => {
    try { return await fn(); } finally { release(); if (locks.get(uid) === mine) locks.delete(uid); }
  });
}
// Is a folder move of this member running in this process right now (the lock is held)?
export const moveRunning = (uid) => locks.has(uid);
// A move: under the lock, after settling any pending folder move of the member (a failure to settle leaves it pending: withFolders refuses).
export const lockedMove = (uid, fn, { op = projectBridge } = {}) => withMoveLock(uid, async () => {
  if (hasPending(uid)) { try { await reconcileLocked(uid, op); } catch { /* still pending: refused below */ } }
  // The workspace refused a move because the new name exists ON DISK only (a folder made by hand, sources/, upload/: the registry cannot know);
  // withFolders marked the name taken and says so (bp_move_disk_taken, with the plan the next suffix gives). Nothing was moved: the request is made
  // again, which plans with the mark. A member who was shown the old list is asked again with the new one (the dialog lists it); a session that
  // did not look is carried on at once.
  let retry = null;
  for (let n = 0; ; n++) {
    try { return await fn(); } catch (e) {
      if (e?.code === 'bp_move_disk_taken' && n < 5) { retry = e; continue; }
      if (retry && e?.code === 'bp_move_changed') throw needWord(uid, retry.plan, [...new Set(retry.plan.map(nameOf).filter(Boolean))]);
      throw e;
    }
  }
});

// Bring the workspace back to what the database says for every pending move (the caller holds the lock). -> the ids settled. A workspace
// that does not answer leaves its entry (thrown after the others are tried).
export async function reconcileLocked(uid, op = projectBridge) {
  const done = [];
  let fail = null;
  for (const e of pending(uid)) {
    try {
      if (e.back) { // an inverse move was started: finish it (it brings the folders back) or let it reverse itself
        const sb = await status(op, uid, e.back, inverse(e.moves));
        if (sb.busy) throw unknown();
        if (sb.journal) await recover(op, uid, e.back, 'forward');
      }
      const s = await status(op, uid, e.id, e.moves);
      if (s.busy) throw unknown();
      if (s.journal) {
        await recover(op, uid, e.id, 'reverse');
      } else if (s.state === 'to') { // the move finished, its transaction did not: the folders go back
        const back = newId();
        addPending(uid, { ...e, back });
        await relocate(op, uid, back, inverse(e.moves));
      } else if (s.state !== 'from') {
        throw new ApiError(409, 'bp_move_pending', `The folders of an earlier move are neither where they were nor where they were going (${e.moves.map((m) => m.from).join(', ')}): they need a look by hand.`);
      }
      dropPending(uid, e.id); done.push(e.id); bumpRev(uid);
    } catch (err) { fail = fail || err; }
  }
  if (fail) throw fail;
  return done;
}
export const reconcile = (uid, { op = projectBridge } = {}) => withMoveLock(uid, () => reconcileLocked(uid, op));
// At start-up: every member with a pending move whose workspace answers (a stopped one is never woken: it stays pending).
export async function reconcileAll(log = null, { op = projectBridge } = {}) {
  for (const uid of pendingUsers()) {
    try { const ids = await reconcile(uid, { op }); if (log && ids.length) log.info(`folder moves of member ${uid} put back: ${ids.join(', ')}`); } catch (e) { if (log) log.warn(`folder moves of member ${uid} still pending: ${e.message}`); }
  }
}

// After the op failed: where are the folders? -> true when everything is at `to` (the caller completes the database); otherwise throws:
// the reason and "Nothing was moved" when everything is back, or bp_move_pending when it cannot be known now (the entry stays pending).
async function afterFailure(uid, id, moves, op, err) {
  if (NOT_RUN.has(err?.code) || diskRefusal(err)) { dropPending(uid, id); throw err; } // ("the folder X is already taken" is the op's check BEFORE it writes a journal: nothing was touched)
  let s;
  try { s = await status(op, uid, id, moves); } catch { throw unknown(); }
  if (!s || s.busy) throw unknown();
  if (!s.journal && s.state === 'from') { dropPending(uid, id); throw new ApiError(err.statusCode || 422, err.code || 'bp_move_failed', `${why(err)}. Nothing was moved.`); }
  if (!s.journal && s.state === 'to') return true;
  if (!s.journal) throw unknown();
  if (s.state === 'to') {
    let r;
    try { r = await recover(op, uid, id, 'forward'); } catch { throw unknown(); }
    if (r.state === 'to') return true;
    dropPending(uid, id); throw new ApiError(422, 'bp_move_failed', `${why(err)}. Nothing was moved.`);
  }
  try { await recover(op, uid, id, 'reverse'); } catch (e2) {
    throw new ApiError(409, 'bp_move_pending', `${why(err)}. Moving the folders back failed too (${why(e2)}): it is tried again before your next folder move; until then, folders cannot be moved.`);
  }
  dropPending(uid, id);
  throw new ApiError(err.statusCode || 422, err.code || 'bp_move_failed', `${why(err)}. Nothing was moved.`);
}

const samePlan = (a, b) => a.length === b.length && a.every((p, i) => p.id === b[i].id && p.from === b[i].from && p.to === b[i].to);
const changed = () => new ApiError(409, 'bp_move_changed', 'The folders changed meanwhile: look again and move it once more.');
// The plan the page showed (body `folders`: [{from, to}]) against the server's fresh one: the same list or a refusal. A request without
// `folders` (a session: mam-task move --move-files) is not compared.
export function samePlanShown(plan, shown) {
  if (!Array.isArray(shown)) return;
  const key = (l) => l.map((p) => `${p?.from}\u0000${p?.to}`).sort().join('\u0001');
  if (key(shown) !== key(plan)) throw new ApiError(409, 'bp_move_changed', 'The folders changed: look again.');
}

// Run `place` (the task rows, synchronous; it re-checks its own target) with the folders of `plan` following: the workspace op, then one
// transaction that first checks the plan is still what the database gives (`moves`: the moves it was made from); the inverse op when the
// transaction fails. A plan with nothing in it is just the transaction. Call it under lockedMove. ids: the tasks moved (refused while a
// folder move of theirs is pending).
// replan: how the plan is made again (a rename: renamePlan; default: folderPlan(moves)). plan.dirs (the directories that follow) go to the
// op as moves of kind 'dir' and are in the pending record like the folders.
export async function withFolders(uid, plan, place, { op = projectBridge, failTx = null, moves = null, replan = null, ids = [] } = {}) {
  const pend = pending(uid);
  if (pend.length && (plan.length || ids.some((i) => pend.some((e) => (e.ids || []).includes(Number(i)))))) throw new ApiError(409, 'bp_move_pending', MSG_PENDING);
  const again = replan || (moves ? () => folderPlan(uid, moves) : null);
  const recheck = () => {
    if (!again) return;
    const fresh = again();
    if (!samePlan(fresh, plan) || !samePlan(fresh.dirs || [], plan.dirs || [])) throw changed();
    if (plan.length) checkPlan(uid, plan);
  };
  if (!plan.length) { const r = tx(() => { recheck(); return place(); }); bumpRev(uid); return r; }
  checkPlan(uid, plan);
  const fm = [...plan.map((p) => ({ from: p.from, to: p.to })), ...(plan.dirs || []).map((d) => ({ from: d.from, to: d.to, kind: 'dir' }))];
  const id = newId(), pids = [...new Set([...ids.map(Number), ...plan.map((p) => p.id)])];
  addPending(uid, { id, moves: fm, ids: pids, at: Math.floor(Date.now() / 1000) }); // write-ahead: before the op
  closedBy.delete(uid); warnedBy.delete(uid);
  try { const o = await relocate(op, uid, id, fm); if (o && Array.isArray(o.closed)) closedBy.set(uid, o.closed); if (o && Array.isArray(o.warnings) && o.warnings.length) warnedBy.set(uid, o.warnings); } catch (e) { // returns only when all is at `to`
    const gone = diskRefusal(e);
    if (gone && again) { // refused before anything was touched, because a name exists on disk only: mark it, and let lockedMove plan again
      dropPending(uid, id); markDiskTaken(uid, gone);
      let fresh = null; try { fresh = again(); } catch { /* the plan cannot be made again: the refusal itself */ }
      if (fresh && !samePlan(fresh, plan)) { const d = new ApiError(409, 'bp_move_disk_taken', e.message); d.plan = fresh; throw d; }
      throw e;
    }
    await afterFailure(uid, id, fm, op, e);
  }
  let r;
  try {
    r = tx(() => { recheck(); const out = place(); for (const pn of plan.pins || []) { setMeta(pn.id, pn.key, pn.name); if (pn.mark !== undefined) setSuffixMark(pn.id, pn.mark); } for (const p of plan) if (p.mark !== undefined) setSuffixMark(p.id, p.mark); rewritePaths(uid, plan); pinDirectories(uid, plan.map((p) => p.id)); dropPending(uid, id); if (failTx) failTx(); return out; });
  } catch (e) {
    let back = '';
    const bid = newId();
    addPending(uid, { id, moves: fm, ids: pids, back: bid, at: Math.floor(Date.now() / 1000) });
    try {
      await relocate(op, uid, bid, inverse(fm));
      dropPending(uid, id);
    } catch (e2) {
      back = ` Moving the folders back failed too (${why(e2)}): it is tried again before your next folder move.`;
      try { await reconcileLocked(uid, op); back = ''; } catch { /* stays pending */ }
    }
    bumpRev(uid);
    throw new ApiError(e.statusCode || 500, e.code || 'bp_move_failed', `${e.message || 'The move failed.'}${back}`);
  }
  bumpRev(uid);
  for (const p of plan) deliverContext(uid, p.to).catch(() => {}); // the generated context names the folder: written again (never fails the move)
  return r;
}

// A route that may answer bp_move_files: the refusal carries `ask` and `folders` in its body (the error handler sends code and message only).
export const withWord = (fn) => async (req, reply) => {
  try {
    const r = await fn(req, reply);
    const uid = req.user?.id ?? Number(req.params?.id);
    const w = uid ? takeWarnings(uid) : [];
    return w.length && r && typeof r === 'object' && !Array.isArray(r) ? { ...r, warnings: w } : r;
  } catch (e) {
    if (e && e.code === 'bp_move_files' && e.extra) return reply.code(409).send({ code: e.code, message: e.message, data: { status: 409 }, ...e.extra });
    throw e;
  }
};
// The answer to a move that needs the member's word first.
// `tasks` = the titles of the tasks the member is moving or renaming: the dialog names them above the folder list (2026-12-22).
export function needWord(uid, plan, tasks = []) {
  const e = new ApiError(409, 'bp_move_files', `This moves ${foldersOf(plan)} on disk.`);
  e.extra = { ask: askMoveFiles(uid), tasks: tasks.map(String).filter(Boolean).slice(0, 20), folders: plan.map((p) => ({ from: p.from, to: p.to})) };
  return e;
}

// A step of a project moved by a session or the steps list (lib/taskTree.js moveStep's rules), with its folders: `moveFiles` must be true when
// the move carries one (the page asks; `mam-task move --move-files`). moveStepLocked: for a caller that holds the lock.
export const moveStepFiles = (uid, root, id, args = {}, moveFiles = false) => lockedMove(uid, () => moveStepLocked(uid, root, id, args, moveFiles));
async function moveStepLocked(uid, root, id, args, moveFiles) {
  const { row, dest, at } = stepMoveTarget(uid, root, id, args);
  if (at && at.id === row.id) return showStep(uid, root, row.id);
  const moves = [{ id: row.id, parent: dest }];
  const plan = folderPlan(uid, moves);
  if (plan.length && moveFiles !== true) throw needWord(uid, plan, [row.title]);
  if (plan.length) samePlanShown(plan, args.folders);
  await withFolders(uid, plan, () => {
    const again = stepMoveTarget(uid, root, id, args); // inside the transaction: the place is still there and still not under itself
    if (again.dest !== dest) throw changed();
    placeTask(uid, ownedPost(uid, row.id, 'todo'), again.dest, again.at);
  }, { moves, ids: [row.id] });
  return showStep(uid, root, row.id);
}

// A step changed by a session or the steps list (lib/taskTree.js changeStep), under the member's lock. A new title that renames folders and
// a new parent (`under`) that moves folders both need `moveFiles` === true (`mam-task change --title T --move-files`, `--under N
// --move-files`) and are refused with bp_move_files otherwise; the page's list (`folders`) is compared when sent. One that does both in one
// request is refused (one at a time). The rest of the change is applied after the folders moved.
export const changeStepFiles = (uid, root, id, f = {}, moveFiles = false) => lockedMove(uid, async () => {
  const step = showStep(uid, root, id); // 404 for a step not in this project, before anything is planned
  const title = f.title === undefined || f.title === null ? null : String(f.title).replace(/\s+/g, ' ').trim();
  const renames = title !== null && renamePlan(uid, step.id, title).plan.length > 0;
  const moves = f.under !== undefined && folderPlan(uid, [{ id: step.id, parent: stepMoveTarget(uid, root, id, { parent: Number(f.under) || 0 }).dest }]).length > 0;
  if (renames && moves) throw new ApiError(400, 'bp_task_bad', 'This renames and moves folders: rename it and move it one at a time.');
  if (moves) {
    await moveStepLocked(uid, root, id, { parent: Number(f.under) || 0, folders: f.folders }, moveFiles);
    const rest = { ...f }; delete rest.under;
    return changeStep(uid, root, id, rest);
  }
  if (!renames) return changeStep(uid, root, id, f);
  let out;
  await renameLocked(uid, ownedPost(uid, step.id, 'todo'), title, moveFiles, () => { out = changeStep(uid, root, id, f, { renameOk: true }); }, { shown: f.folders });
  return out;
});
