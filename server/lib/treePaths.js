// treePaths.js: the tree rebuilt to match the folder paths (2026-12-21). The converted projects were all top-level tasks whatever their
// folder (`work/website`, `other/hobby/music`), so the tree and the folders disagreed and a move would have dropped the
// outer directory names (lib/folderMove.js rule: a folder sits at <the place the tree gives its parent>/<its own name>). This pass changes
// the TREE, never the files: for every task with a folder whose path is not the one the rule gives it, a chain of DIRECTORY TASKS (plain
// tasks without files, one per directory level above it; post_kv DIR_NAME_KEY = the directory's exact name, the title = humanName of it, 2026-12-22)
// is made or reused and the task goes under the innermost one. A level that IS another task's folder uses that task (a project inside a
// project). A directory task is reused only when it carries the same name under the same parent; an ordinary task is never reused because of
// its title. A new directory task takes the place of the first project it contains; the projects keep their relative order.
// A task whose parent the member chose (a parent that is neither a task with a folder, a directory task nor the top level, or one whose place
// is not a directory above the folder) is LEFT AS IS and reported. Idempotent: a second run finds every folder in place.
// Directory tasks are free (lib/caps.js) and their state is the parent rule's (lib/taskState.js parentState: rolled up from their children).
// Runs once per database at server start (site flag TREE_PATHS_FLAG; index.js),
// and by `node server/cli.js tree-from-paths <email>|--all [--dry-run]`.
import { all, get, getSiteKv, run, setSiteKv, tx } from './db.js';
import { bumpRev, setMeta } from './posts.js';
import { DIR_NAME_KEY, kidsOf, placer, rulePath, treeOf } from './folderMove.js';
import { humanName } from './humanNames.js'; // (circular: used at call time only)

export const TREE_PATHS_FLAG = 'tree_from_paths_done';
const now = () => Math.floor(Date.now() / 1000);

// One member: { total, ok, moved: [{ id, title, path, under: [names] }], created: [names], left: [{ id, title, path, rule }], after: { match, left } }.
// dry = the same answer with nothing written.
export function treeFromPaths(uid, { dry = false } = {}) {
  const { byId, dirs, names, pins } = treeOf(uid);
  const kids = kidsOf(byId);
  const kidList = (p) => kids.get(p) || kids.set(p, []).get(p);
  const placeOf = placer(byId, names, (id) => dirs.get(id));
  const ruleOf = (id) => rulePath(placeOf, byId, id, dirs.get(id));
  const isDir = (id) => names.has(id) && !dirs.has(id) && !pins.has(id); // (a plain task whose directory is pinned is not a directory task: the member's own parent)
  const under = (id, top) => { for (let c = id, n = 0; c && n < 66; c = byId.get(c)?.parent, n++) if (c === top) return true; return false; };
  // the tasks with a folder in tree order (depth first, by menu_order), so the projects keep their relative order
  const order = [];
  const visit = (p, n = 0) => { for (const id of kidList(p)) { if (n > 64) return; if (dirs.has(id)) order.push(id); visit(id, n + 1); } };
  visit(0);
  for (const id of dirs.keys()) if (!order.includes(id)) order.push(id); // a row hanging nowhere (its parent is trashed): last
  const out = { total: dirs.size, ok: 0, moved: [], created: [], left: [] };
  const touched = new Set(), fresh = [];
  let tmp = 0;
  for (const id of order) {
    const path = dirs.get(id), row = byId.get(id);
    if (!row) continue;
    if (ruleOf(id) === path) { out.ok++; continue; }
    const par = row.parent;
    const pp = placeOf(par);
    const fits = (!par || dirs.has(par) || isDir(par)) && (!pp || path.startsWith(pp + '/'));
    if (!fits) { out.left.push({ id, title: row.title, path, rule: ruleOf(id) }); continue; }
    // the deepest task whose folder is a directory above this one (not the task itself nor anything under it) starts the chain, else the parent
    let base = par, bp = pp;
    for (const [d, f] of dirs) if (d !== id && f.length > bp.length && path.startsWith(f + '/') && !under(d, id)) { base = d; bp = f; }
    const segs = path.slice(bp ? bp.length + 1 : 0).split('/'); segs.pop();
    let level = base;
    const chain = [];
    for (const seg of segs) {
      let next = kidList(level).find((k) => isDir(k) && names.get(k) === seg);
      if (!next) {
        next = --tmp; // a new directory task (a negative id until it is written)
        byId.set(next, { id: next, title: humanName(seg) || seg, parent: level, menu_order: 0 });
        names.set(next, seg);
        const sibs = kidList(level), at = row.parent === level ? sibs.indexOf(id) : -1;
        sibs.splice(at < 0 ? sibs.length : at, 0, next); // the place of the first project it contains
        fresh.push(next); out.created.push(placeOf(next));
        touched.add(level);
      }
      chain.push(names.get(next));
      level = next;
    }
    const from = kidList(row.parent); from.splice(from.indexOf(id), 1); touched.add(row.parent);
    kidList(level).push(id); touched.add(level);
    row.parent = level;
    out.moved.push({ id, title: row.title, path, under: chain });
  }
  out.after = { match: [...dirs.keys()].filter((id) => byId.has(id) && ruleOf(id) === dirs.get(id)).length, left: out.left.length };
  if (dry || (!fresh.length && !out.moved.length)) return out;
  tx(() => {
    const real = new Map(); // temporary id -> the row written
    const idOf = (x) => (x < 0 ? real.get(x) : x);
    const t = now();
    for (const x of fresh) { // parents before children: a chain is made top down
      const r = byId.get(x);
      const id = run(`INSERT INTO posts (user_id, type, parent_id, title, content, status, menu_order, created_at, updated_at)
        VALUES (:uid, 'todo', :parent, :title, '', 'publish', 0, :t, :t)`, { uid, parent: idOf(r.parent) || null, title: r.title, t }).id;
      real.set(x, id);
      setMeta(id, DIR_NAME_KEY, names.get(x));
    }
    for (const p of touched) {
      kidList(p).forEach((k, i) => {
        const id = idOf(k), parent = idOf(p) || null;
        const cur = get('SELECT parent_id, menu_order FROM posts WHERE id = :id', { id });
        if ((cur.parent_id || null) !== parent || cur.menu_order !== i + 1) run('UPDATE posts SET parent_id = :parent, menu_order = :mo, updated_at = :t WHERE id = :id', { id, parent, mo: i + 1, t });
      });
    }
  });
  bumpRev(uid);
  return out;
}

// Every member with a folder, once per database (server start): -> { users, created, moved, left }.
export function treeFromPathsAll({ force = false } = {}) {
  const sum = { users: 0, created: 0, moved: 0, left: 0 };
  if (!force && getSiteKv(TREE_PATHS_FLAG, false)) return sum;
  for (const u of all('SELECT DISTINCT uid AS id FROM task_dir')) {
    const r = treeFromPaths(u.id);
    sum.users++; sum.created += r.created.length; sum.moved += r.moved.length; sum.left += r.left.length;
  }
  setSiteKv(TREE_PATHS_FLAG, true);
  return sum;
}

// The lines the cli prints for one member (dry: what it would do).
export function treePathsReport(r, dry) {
  const lines = [];
  for (const m of r.moved) lines.push(`  ${m.path}: under ${m.under.length ? m.under.map((n) => `"${n}"`).join(' / ') : 'the task of the folder above it'}`);
  for (const l of r.left) lines.push(`  left as is: ${l.path} (task #${l.id} "${l.title}": the member chose its parent; the tree would give ${l.rule})`);
  lines.push(`  ${dry ? 'would make' : 'made'} ${r.created.length} directory task${r.created.length === 1 ? '' : 's'}${r.created.length ? ` (${r.created.join(', ')})` : ''}, ${dry ? 'would move' : 'moved'} ${r.moved.length} task${r.moved.length === 1 ? '' : 's'}; ${r.ok} of ${r.total} folders were in place`);
  lines.push(`  after: ${r.after.match} of ${r.total} folders where the tree puts them, ${r.after.left} left as is${r.after.match + r.after.left === r.total ? '' : ` - ${r.total - r.after.match - r.after.left} NEITHER`}`);
  return lines;
}

// ---- one folder at a time (a new folder, a folder given back) ----
// The parent a task must have so that the tree gives `fullPath` to its folder: the treeFromPaths rule for ONE path. The deepest task whose
// folder is a directory above the path starts the chain (a project inside a project), else the top level; for each directory level below
// it, the child that the tree already places there (a directory task, or a task that has folders beneath it there) is reused, otherwise a
// directory task is made (last among its siblings; post_kv DIR_NAME_KEY = the exact name). Run it inside the caller's transaction (it
// writes). except: a task never taken as a level (the task that gets the folder). -> the parent id (0 = the top level).
export function chainFor(uid, fullPath, { except = 0 } = {}) {
  const { byId, dirs, names } = treeOf(uid);
  const kids = kidsOf(byId);
  const placeOf = placer(byId, names, (id) => dirs.get(id));
  let level = 0, at = '';
  for (const [d, f] of dirs) if (d !== except && byId.has(d) && f.length > at.length && fullPath.startsWith(f + '/')) { level = d; at = f; }
  const segs = fullPath.slice(at ? at.length + 1 : 0).split('/'); segs.pop();
  const holds = (id, want) => [...dirs].some(([d, f]) => d !== except && f.startsWith(want + '/') && under(byId, d, id));
  for (const seg of segs) {
    const want = (at ? at + '/' : '') + seg;
    let next = (kids.get(level) || []).find((k) => k !== except && !dirs.has(k) && placeOf(k) === want && (names.has(k) || holds(k, want)));
    if (!next) {
      const mo = get("SELECT COALESCE(MAX(menu_order), 0) + 1 AS n FROM posts WHERE user_id = :uid AND type = 'todo' AND parent_id IS :p", { uid, p: level || null }).n;
      next = run(`INSERT INTO posts (user_id, type, parent_id, title, content, status, menu_order, created_at, updated_at)
        VALUES (:uid, 'todo', :parent, :title, '', 'publish', :mo, :t, :t)`, { uid, parent: level || null, title: humanName(seg) || seg, mo, t: now() }).id;
      setMeta(next, DIR_NAME_KEY, seg);
      byId.set(next, { id: next, title: humanName(seg) || seg, parent: level, menu_order: mo }); names.set(next, seg);
      (kids.get(level) || kids.set(level, []).get(level)).push(next);
      bumpRev(uid);
    }
    level = next; at = want;
  }
  return level;
}
const under = (byId, id, top) => { for (let c = byId.get(id)?.parent, n = 0; c && n < 66; c = byId.get(c)?.parent, n++) if (c === top) return true; return false; };

// The place the tree gives a NEW folder of task `id` named `name`: its parent's place + name (lib/projects.js projectGrow).
export function newFolderPath(uid, id, name) {
  const { byId, dirs, names } = treeOf(uid);
  const placeOf = placer(byId, names, (x) => dirs.get(x));
  const up = placeOf(byId.get(id)?.parent || 0);
  return (up ? up + '/' : '') + name;
}

// The place the tree gives task `id` now (its folder, or its parent's place + its directory name / slug).
export function placeOfTask(uid, id) {
  const { byId, dirs, names } = treeOf(uid);
  return placer(byId, names, (x) => dirs.get(x))(id);
}

// ---- the invariant ----
// Every task whose folder is not where the tree puts it: [{ id, title, path, rule, why }]. [] = the tree and the folders agree.
export function treeCheck(uid) {
  const { byId, dirs, names } = treeOf(uid);
  const placeOf = placer(byId, names, (x) => dirs.get(x));
  const out = [];
  for (const [id, path] of dirs) {
    const row = byId.get(id);
    if (!row) { const t = get('SELECT title, status FROM posts WHERE id = :id', { id }); out.push({ id, title: t?.title || '', path, rule: '', why: t ? `the task is in the ${t.status === 'trash' ? 'trash' : t.status}` : 'the task is gone' }); continue; }
    const rule = rulePath(placeOf, byId, id, path);
    if (rule === path) continue;
    const par = byId.get(row.parent);
    const up = placeOf(row.parent);
    out.push({ id, title: row.title, path, rule, why: row.parent && !par ? `its parent #${row.parent} is in the trash or gone`
      : par ? `under "${par.title}" (#${par.id}), which the tree places at ${up}` : 'at the top level, which takes the folder directly under the projects' });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}
export const treeCheckLines = (bad) => bad.map((b) => `  #${b.id} "${b.title}": folder ${b.path}, the tree puts it at ${b.rule || '(nowhere)'} (${b.why})`);
