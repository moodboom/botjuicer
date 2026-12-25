// dirPins.js: the directory a plain task stands for, pinned (2026-12-22, review of the generator change). A plain task (own title, state,
// steps; no folder of its own) with folders beneath it IS their directory, and the name of that directory used to be derived from the title
// (growSlug) every time the tree was read. A generator that changes (symbols as words, accents, the 60 cut) then moves every such directory in
// the tree's eyes: tree-check reports its children misplaced, a new child lands in a second directory, a rename finds nothing to move. So the
// name is PINNED on the task (post_kv DIR_PIN_KEY) the moment a folder first lands beneath it, and the tree reads the pin, not the title.
// (A separate key from `_dir_name`: that one makes a task a free directory task, which a plain task with steps is not; folderMove.js treeOf
// merges both into `names`.)
//   pinDirectories(uid, ids)  after a folder was made or moved: pin every plain unnamed ancestor of those tasks' folders at the segment the
//                             folder's real path shows.
//   backfillDirPins()         once per database at server start, BEFORE anything uses the new generator: pin every existing plain parent with
//                             folders beneath it at what its children's REAL paths show; children that disagree, or a path that does not fit
//                             the tree, are left alone and reported.
import { all, getSiteKv, setSiteKv } from './db.js';
import { bumpRev, setMeta } from './posts.js';
import { DIR_PIN_KEY, placer, treeOf } from './folderMove.js';

export const DIR_PINS_FLAG = 'dir_pins_done';

// For the folder `path` of task `id`: [{ anc, dir }] for every plain ancestor with no folder of its own, nearest first, where `dir` is the
// directory path the folder's real path puts that ancestor at ('' = the path ran out: it does not fit the tree).
function levels(byId, dirs, id, path) {
  const out = [];
  let segs = path.split('/'); segs.pop();
  for (let cur = byId.get(id)?.parent, n = 0; cur && byId.has(cur) && n < 64; cur = byId.get(cur)?.parent, n++) {
    if (dirs.has(cur)) { segs = dirs.get(cur).split('/'); segs.pop(); continue; } // a project inside which this one lives: its own folder holds the level
    out.push({ anc: cur, dir: segs.join('/') });
    segs = segs.slice(0, -1);
  }
  return out;
}

// Pin the plain ancestors of the folders of tasks `ids` (inside the caller's transaction). -> how many were pinned.
export function pinDirectories(uid, ids) {
  const { byId, dirs, names } = treeOf(uid);
  let n = 0;
  for (const id of ids) {
    const path = dirs.get(id);
    if (!path) continue;
    for (const { anc, dir } of levels(byId, dirs, id, path)) {
      if (names.has(anc) || !dir) continue;
      const name = dir.split('/').pop();
      setMeta(anc, DIR_PIN_KEY, name); names.set(anc, name); n++;
    }
  }
  return n;
}

// One member: { pinned, conflicts: [{ id, title, dirs }], nofit: [{ id, title, dir, rule }] }. dry = change nothing.
export function backfillDirPinsFor(uid, { dry = false } = {}) {
  const { byId, dirs, names } = treeOf(uid);
  const cand = new Map(); // ancestor -> Set of directory paths its children's folders put it at
  for (const [id, path] of dirs) {
    if (!byId.has(id)) continue;
    for (const { anc, dir } of levels(byId, dirs, id, path)) {
      if (names.has(anc)) continue;
      (cand.get(anc) || cand.set(anc, new Set()).get(anc)).add(dir);
    }
  }
  const out = { pinned: 0, conflicts: [], nofit: [] };
  const depth = (id) => { let d = 0; for (let c = byId.get(id)?.parent; c && d < 70; c = byId.get(c)?.parent) d++; return d; };
  const todo = [...cand.keys()].sort((a, b) => depth(a) - depth(b)); // ancestors first: a parent's place is known when its children are checked
  const placeOf = placer(byId, names, (x) => dirs.get(x));
  const pins = [];
  for (const anc of todo) {
    const set = cand.get(anc), row = byId.get(anc);
    if (set.size !== 1) { out.conflicts.push({ id: anc, title: row.title, dirs: [...set].sort() }); continue; }
    const dir = [...set][0];
    if (!dir) { out.nofit.push({ id: anc, title: row.title, dir, rule: placeOf(anc) }); continue; }
    const name = dir.split('/').pop(), up = placeOf(row.parent);
    if ((up ? up + '/' : '') + name !== dir) { out.nofit.push({ id: anc, title: row.title, dir, rule: (up ? up + '/' : '') + name }); continue; }
    names.set(anc, name); pins.push([anc, name]);
  }
  out.pinned = pins.length;
  if (!dry) for (const [id, name] of pins) setMeta(id, DIR_PIN_KEY, name);
  if (!dry && pins.length) bumpRev(uid);
  return out;
}

// Every member with folders, once per database (server start, first in the sequence): -> { users, pinned, conflicts, nofit }.
export function backfillDirPins({ force = false, dry = false } = {}) {
  const sum = { users: 0, pinned: 0, conflicts: 0, nofit: 0, list: [] };
  if (!force && !dry && getSiteKv(DIR_PINS_FLAG, false)) return sum;
  for (const u of all('SELECT DISTINCT uid AS id FROM task_dir')) {
    const r = backfillDirPinsFor(u.id, { dry });
    sum.users++; sum.pinned += r.pinned; sum.conflicts += r.conflicts.length; sum.nofit += r.nofit.length;
    for (const c of r.conflicts) sum.list.push(`user ${u.id} task ${c.id} "${c.title}": its folders disagree (${c.dirs.join(' | ')})`);
    for (const c of r.nofit) sum.list.push(`user ${u.id} task ${c.id} "${c.title}": folders at ${c.dir || '(top)'} do not fit the tree (it would give ${c.rule})`);
  }
  if (!dry) setSiteKv(DIR_PINS_FLAG, true);
  return sum;
}
