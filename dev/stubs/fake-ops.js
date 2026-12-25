// fake-ops.js: the realistic reply sandbox/bin/mam-ops would print per op, for the stub agents (dev/stubs/fake-sandbox.js and the
// route tests); carried over from the retired bash bridge's fake.
export const takenDirs = new Set(); // folders already on the fake disk: project_create with `fresh` answers "taken" for them
const archives = new Map(); // the fake ~/archives: name -> {project, entry} (a pack or a restore is done at once)
export function opsReply(op, r) {
  switch (op) {
    case 'todo_read': case 'todo_write': case 'todo_archive': case 'todo_migrate': case 'todo_addtask': case 'todo_donetask': // removed ops: mam-ops answers them with this refusal
      return { ok: false, error: 'the steps file is no longer used: the steps of a project are tasks in the app (mam-task)' };
    case 'project_create': return r?.fresh && takenDirs.has(r.fullPath) ? { ok: true, created: false, taken: true } : { ok: true, created: true };
    case 'project_files': return { ok: true, files: ['.claude/skills/x/SKILL.md', '.gitignore', 'README.md', 'ToDo.md', 'docs/a.md'], truncated: false };
    case 'project_file': return { ok: true, name: String(r.path).split('/').pop(), size: 5, data: Buffer.from('hello').toString('base64') };
    case 'project_links': return { ok: true, added: 0, paths: [] };
    case 'project_move': return { ok: true, moved: true, to: r.to };
    case 'project_relocate': return { ok: true, id: r.id, moved: r.moves || [], records: 0 };
    case 'project_relocate_status': return { ok: true, busy: false, journal: false, id: r.id, state: 'from', moves: (r.moves || []).map((m) => ({ ...m, from_exists: true, to_exists: false })), aside: [] };
    case 'project_relocate_recover': return { ok: true, id: r.id, recovered: false };
    case 'project_delete': return { ok: true, deleted: true, files: 1 };
    case 'archive_create': { const name = String(r.fullPath).split('/').pop() + '-20260101-000000.tar.gz'; archives.set(name, { project: r.fullPath, entry: r.meta || {} }); return { ok: true, started: true, name }; }
    case 'archive_list': return { ok: true, archives: [...archives].map(([name, a]) => ({ name, state: 'ready', project: a.project, size: 5, mtime: 1767225600 })) };
    case 'archive_read': return archives.has(r.name) ? { ok: true, size: 5, data: Buffer.from('hello').toString('base64'), eof: true } : { ok: false, error: 'no such archive' };
    case 'archive_restore': { const a = archives.get(r.name); if (!a) return { ok: false, error: 'no such archive' }; archives.delete(r.name); return { ok: true, started: true, name: r.name, project: a.project, entry: a.entry }; }
    case 'archive_delete': return r.marker ? { ok: true, deleted: false, cleared: true } : archives.delete(r.name) ? { ok: true, deleted: true } : { ok: false, error: 'no such archive' };
    case 'repo_check': return String(r.url).includes('unreachable') ? { ok: true, reachable: false, error: 'fatal: could not read from remote repository' } : { ok: true, reachable: true };
    case 'repo_link': return String(r.url).includes('unreachable') ? { ok: true, linked: true, pushed: false, reason: 'could not reach it: fatal' } : String(r.url).includes('history') ? { ok: true, linked: true, pushed: false, reason: 'the remote already has history' } : { ok: true, linked: true, pushed: true };
    case 'repo_key': return { ok: true, key: r.create ? 'ssh-ed25519 AAAAREPO my-ai-mind repo' : '', created: !!r.create, in_use: false };
    case 'seat_create': return { ok: true, created: true, hub: false };
    case 'seat_remove': return { ok: true, removed: true };
    case 'seat_origin': return { ok: true, updated: true };
    case 'ssh_pubkey': return { ok: true, key: 'ssh-ed25519 AAAAFAKE my-ai-mind' };
    case 'ssh_keygen': return { ok: true, key: 'ssh-ed25519 AAAAFAKE my-ai-mind', created: false };
    case 'claw_stop': return { ok: true };
    case 'claw_model': return { ok: true, model: 'fake-model-1', echo_session: r.session };
    case 'claude_usage': return { ok: true, five_hour: 0.4, seven_day: 0.2, windows: { '5h': { utilization: 0.4, reset: 4102444800 }, '7d': { utilization: 0.2, reset: 4102444800 } }, tiers: {} };
    case 'claw_sync': return { ok: true, output: 'synced ' + (r.fullPath || '') };
    case 'claw_buffer': case 'claw_selection': return { ok: true, text: op };
    case 'claw_health': return { ok: true, raw: 'EXISTS=1' };
    case 'upload': return { ok: true, path: '/tmp/up/' + (r.name || '') };
    case 'claw_heal': return { ok: true, op, model: r.model };
    default: return { ok: false, error: 'unknown op ' + op };
  }
}
