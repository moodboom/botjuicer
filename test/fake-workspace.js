// A fake workspace disk for the folder-move tests: the entries under ~/projects (folders and plain files, as full paths), and the ops that
// touch it answered the way sandbox/bin/mam-ops does: project_relocate (all or nothing; a move {kind: 'dir'} takes the rest of the old
// directory along and removes it; `to` taken = refused), project_relocate_status (from the disk: 'from' | 'to' | 'partial', no journal),
// project_create (fresh: a path that exists is "taken"), project_clone (a missing folder appears; failClone / holdClone for a failing or slow one). Anything else is the stub's usual reply (dev/stubs/fake-ops.js).
// failNext(msg): the next relocate fails before it moves anything (the op reverses itself), as a refused move does.
import { opsReply } from '../dev/stubs/fake-ops.js';

export function fakeWorkspace(paths = []) {
  const disk = new Set();
  const add = (p) => disk.add(p);
  for (const p of paths) add(p);
  const exists = (p) => disk.has(p) || [...disk].some((d) => d.startsWith(p + '/'));
  const within = (d, p) => d === p || d.startsWith(p + '/');
  const moveTree = (from, to) => { for (const d of [...disk]) if (within(d, from)) { disk.delete(d); disk.add(to + d.slice(from.length)); } };
  let fail = '', cloneGate = null, cloneFail = '', warn = [];
  const clones = []; // the folders project_clone was asked for
  const relocs = [];
  function relocate(moves) {
    if (fail) { const e = fail; fail = ''; return { ok: false, error: e }; }
    const folders = moves.filter((m) => m.kind !== 'dir'), dirs = moves.filter((m) => m.kind === 'dir');
    const froms = new Set(folders.map((m) => m.from));
    for (const m of folders) {
      if (!exists(m.from)) return { ok: false, error: `the folder ${m.from} is not in your workspace` };
      if (exists(m.to) && !froms.has(m.to)) return { ok: false, error: `the folder ${m.to} is already taken` };
    }
    for (const m of dirs) {
      if (!exists(m.from)) return { ok: false, error: `the folder ${m.from} is not in your workspace` };
      if (exists(m.to)) return { ok: false, error: `the folder ${m.to} is already taken` };
    }
    // aside (deepest first), then into place: nested sources are fine
    const aside = [...folders].sort((x, y) => y.from.split('/').length - x.from.split('/').length).map((m, i) => { const tmp = `.aside-${i}`; moveTree(m.from, tmp); return [tmp, m.to]; });
    for (const [tmp, to] of aside) moveTree(tmp, to);
    for (const m of dirs) moveTree(m.from, m.to); // the rest of the directory, then it is gone
    relocs.push(moves);
    const w = warn; warn = [];
    return { ok: true, moved: folders.map((m) => ({ from: m.from, to: m.to })), records: 0, ...(w.length ? { warnings: w } : {}) };
  }
  function status(moves = []) {
    const rows = moves.map((m) => ({ from: m.from, to: m.to, from_exists: exists(m.from), to_exists: exists(m.to), dir: m.kind === 'dir' }));
    // a directory move's `to` may exist before (the op refused it): it does not make the state partial
    const state = !rows.length ? 'unknown' : rows.every((r) => r.to_exists && !r.from_exists) ? 'to' : rows.every((r) => r.from_exists && (r.dir || !r.to_exists)) ? 'from' : 'partial';
    return { ok: true, busy: false, journal: false, state, moves: rows, aside: [] };
  }
  function ops(op, args = {}) {
    if (op === 'project_relocate') return relocate(args.moves || []);
    if (op === 'project_relocate_status') return status(args.moves);
    if (op === 'project_relocate_recover') return { ok: true, recovered: false };
    if (op === 'project_clone' && args.probe) return { ok: true, present: exists(args.fullPath), running: false };
    if (op === 'project_clone') { // as mam-ops: a folder that is there is left alone; a failed clone leaves nothing
      clones.push(args.fullPath);
      return (async () => {
        if (cloneGate) await cloneGate;
        if (cloneFail) { const e = cloneFail; cloneFail = ''; return { ok: false, error: e }; }
        if (exists(args.fullPath)) return { ok: true, cloned: false, present: true };
        add(args.fullPath + '/README.md');
        return { ok: true, cloned: true, present: false };
      })();
    }
    if (op === 'project_create') {
      if (args.fresh && exists(args.fullPath)) return { ok: true, created: false, taken: true };
      add(args.fullPath + '/README.md');
      return { ok: true, created: true };
    }
    return opsReply(op, args);
  }
  return {
    disk, relocs, ops, exists, add,
    failNext: (msg) => { fail = msg; },
    warnNext: (list) => { warn = list; }, // the next relocate answers these `warnings` (as mam-ops does when a Claude key directory is shared)
    clones, failClone: (msg) => { cloneFail = msg; },
    holdClone: () => { let go; cloneGate = new Promise((r) => { go = r; }); return () => { cloneGate = null; go(); }; }, // clones wait until the returned function is called
    list: (prefix = '') => [...disk].filter((d) => !prefix || within(d, prefix)).sort(),
  };
}
