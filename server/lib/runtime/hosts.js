// runtime/hosts.js: the workspace hosts the app knows and which one each member lives on (tables hosts + member_hosts, migration 034;
// docs/design/autoscale.md "The model"). Host 1 is the host of every install: the app's own Docker host, or the one workspace machine the
// settings name (MAM_DOCKER_HOST, MAM_SANDBOX_HOST_INSTANCE). Its endpoint, power and budget ALWAYS come from the settings, never from
// its row: with one host nothing here decides anything. A further host is a row that auto-scale made
// (lib/autoscale.js) or that an operator registered by hand (`cli.js hosts add`).
// Every read answers "host 1 alone" when the tables cannot be read (a unit test without a database, a database of before the migration).
import { all, get, run } from '../db.js';

export const FIRST = 1;
const first = () => ({ id: FIRST, instance: 'local', state: 'active', power: '', size: '', mem_budget: 0, docker_host: '', net: '', slot: '', created_at: 0, started_at: 0, stopped_at: 0, up_month: '', up_s: 0, up_mark: 0, empty_since: 0, refused_at: 0 });
const nowS = () => Math.floor(Date.now() / 1000);
export const monthOf = (s) => new Date(s * 1000).toISOString().slice(0, 7);

// The name a host goes by in a describe() answer and the provisioned marker: host 1 keeps 'local' (what every record says today).
export const label = (h) => (Number(h?.id ?? FIRST) === FIRST ? 'local' : `h${Number(h.id)}`);

// Every host that is not removed, host 1 first.
export function list() {
  try { const rows = all("SELECT * FROM hosts WHERE state != 'removed' ORDER BY id"); return rows.length ? rows : [first()]; } catch { return [first()]; }
}
// Every row, removed ones too (the month's spend counts the minutes of a host that is gone).
export function everyRow() { try { return all('SELECT * FROM hosts ORDER BY id'); } catch { return [first()]; } }
export function byId(id) {
  try { return get('SELECT * FROM hosts WHERE id = :id', { id: Number(id) }) || null; } catch { return Number(id) === FIRST ? first() : null; }
}
// More than one host = the pool exists. (No caller yet: `cli.js hosts` and the admin card list the hosts whatever their number.)
export const many = () => list().length > 1;

// The host a member lives on: their row, else host 1.
export function of(uid) {
  try {
    const h = get("SELECT h.* FROM member_hosts m JOIN hosts h ON h.id = m.host_id WHERE m.user_id = :uid", { uid: Number(uid) });
    return h || byId(FIRST) || first();
  } catch { return first(); }
}
// Has this member been placed (a row), or do they only default to host 1?
export function placed(uid) { try { return !!get('SELECT 1 AS x FROM member_hosts WHERE user_id = :uid', { uid: Number(uid) }); } catch { return true; } }
// Put a member on a host (placement, lib/autoscale.js). The home does NOT move with the row: only for a member with no home yet,
// or as the last step of a move that copied and verified the home first (lib/move.js).
export function assign(uid, hostId) {
  run(`INSERT INTO member_hosts (user_id, host_id, placed_at) VALUES (:uid, :host, :at)
       ON CONFLICT (user_id) DO UPDATE SET host_id = excluded.host_id, placed_at = excluded.placed_at`, { uid: Number(uid), host: Number(hostId), at: nowS() });
  try { run('UPDATE hosts SET empty_since = 0 WHERE id = :id', { id: Number(hostId) }); } catch { /* a note only */ }
}
// Record that a member with no row lives on host 1 (their home was just made there). Never moves anybody, never throws.
export function record(uid) {
  try { run('INSERT INTO member_hosts (user_id, host_id, placed_at) VALUES (:uid, :host, :at) ON CONFLICT (user_id) DO NOTHING', { uid: Number(uid), host: FIRST, at: nowS() }); } catch { /* the default says the same */ }
}
// {hostId: members living there}
export function memberCounts() {
  const out = {};
  try { for (const r of all('SELECT host_id, COUNT(*) AS n FROM member_hosts GROUP BY host_id')) out[r.host_id] = r.n; } catch { /* none known */ }
  return out;
}
// {hostId: members living there}, for a rule that COMPARES hosts: the rows as above, and on host 1 also every member who has a home
// but no row (a member from before the pool gets a row at their next start; until then they live on host 1 by default).
export function livingCounts() {
  const out = memberCounts();
  try {
    const n = get(`SELECT COUNT(*) AS n FROM user_kv WHERE key = '_mam_sandbox_provisioned'
                     AND user_id IN (SELECT id FROM users) AND user_id NOT IN (SELECT user_id FROM member_hosts)`).n;
    if (n) out[FIRST] = (out[FIRST] || 0) + n;
  } catch { /* none known */ }
  return out;
}
// {uid: host id} for the Members pane.
export function memberMap() {
  const out = {};
  try { for (const r of all('SELECT user_id, host_id FROM member_hosts')) out[r.user_id] = r.host_id; } catch { /* none known */ }
  return out;
}

// Host 1's row says which machine it is: 'local', or the instance the settings name. A record only (see the head of this file).
export function syncFirst(e = process.env) {
  const instance = String(e.MAM_SANDBOX_HOST_INSTANCE || '').trim() || 'local';
  try { run('UPDATE hosts SET instance = :instance WHERE id = :id AND instance != :instance', { id: FIRST, instance }); } catch { /* a database of before the migration */ }
}

// A host the app made (lib/autoscale.js): -> its row.
export function add({ instance, docker_host = '', net = '', slot = '', size = '', mem_budget = 0 }) {
  const { id } = run(`INSERT INTO hosts (instance, docker_host, net, slot, size, mem_budget, created_at, empty_since) VALUES (:instance, :docker_host, :net, :slot, :size, :mem_budget, :at, :at)`,
    { instance: String(instance), docker_host, net, slot, size, mem_budget: Math.max(0, Math.round(Number(mem_budget) || 0)), at: nowS() });
  return byId(id);
}
export function setRemoved(id) { if (Number(id) !== FIRST) run("UPDATE hosts SET state = 'removed', power = 'down', up_mark = 0 WHERE id = :id", { id: Number(id) }); }

// THE UP-TIME BOOK. power(h, up) is called when the app sees a host up or down (a start, a stop, every sweeper's tick): the stretch since
// the last call counts as up when the host was up at that call. An app that was restarted finds the mark in the row, so a host that stayed
// up meanwhile is counted in full. A new month starts at 0 (a stretch across midnight of the 1st is counted from the first call of the month).
export function power(id, up, now = nowS()) {
  try {
    const h = get('SELECT * FROM hosts WHERE id = :id', { id: Number(id) });
    if (!h) return;
    const month = monthOf(now);
    let upS = h.up_month === month ? h.up_s : 0;
    if (h.up_mark > 0 && h.up_month === month) upS += Math.max(0, now - h.up_mark);
    const was = h.power;
    run(`UPDATE hosts SET up_month = :month, up_s = :upS, up_mark = :mark, power = :power,
           started_at = CASE WHEN :power = 'up' AND :was != 'up' THEN :now ELSE started_at END,
           stopped_at = CASE WHEN :power = 'down' AND :was = 'up' THEN :now ELSE stopped_at END WHERE id = :id`,
      { id: h.id, month, upS, mark: up ? now : 0, power: up ? 'up' : 'down', was, now });
  } catch { /* the book never fails what it counts */ }
}
// Seconds a host was up this month so far, the running stretch included.
export function upSeconds(h, now = nowS()) {
  if (!h || h.up_month !== monthOf(now)) return 0;
  return h.up_s + (h.up_mark > 0 ? Math.max(0, now - h.up_mark) : 0);
}
// Note since when a host has no member (the removal candidates of lib/autoscale.js); cleared by assign().
export function noteEmpty(now = nowS()) {
  try {
    run(`UPDATE hosts SET empty_since = :now WHERE empty_since = 0 AND id NOT IN (SELECT DISTINCT host_id FROM member_hosts)`, { now });
    run(`UPDATE hosts SET empty_since = 0 WHERE empty_since != 0 AND id IN (SELECT DISTINCT host_id FROM member_hosts)`);
  } catch { /* a note only */ }
}

// A start was refused for room ON this host (lib/runtime/docker.js admit): the rebalance rule's input (lib/move.js). Never throws.
export function noteRefused(id, now = nowS()) {
  try { run('UPDATE hosts SET refused_at = :now WHERE id = :id', { id: Number(id), now }); } catch { /* a note only */ }
}

// MOVING A MEMBER (lib/move.js, table member_moves). The LOCK is a row in state `copying` whose heartbeat is fresh: it is in the
// database, so the app and a `cli.js hosts move` in another process see the same one. A mover that died stops beating and its row
// locks nothing after MOVE_STALE_S. -> the row, or null (also when the table cannot be read: nothing moves then).
export const MOVE_STALE_S = 90;
export function moving(uid, now = nowS()) {
  try { return get("SELECT id, from_host, to_host FROM member_moves WHERE user_id = :uid AND state = 'copying' AND beat > :t", { uid: Number(uid), t: now - MOVE_STALE_S }) || null; } catch { return null; }
}
// A call that needs the member's workspace has to wait on this move's lock (runtime/docker.js gate): the mark that makes the mover
// give the move up. Only a row that still locks takes it: a move that made its switch, or ended, is not marked. A mover in another
// process reads the same row. Never throws. -> true when this call wrote the mark
export function want(moveId) {
  try { return run("UPDATE member_moves SET wanted = 1 WHERE id = :id AND state = 'copying' AND wanted = 0", { id: Number(moveId) }).changes > 0; } catch { return false; }
}
// Does any move's row of this member still name a copy, or a move that did not end (a lock, fresh or stale)?
export function moveRows(uid) {
  try { return get("SELECT COUNT(*) AS n FROM member_moves WHERE user_id = :uid AND (keep_host > 0 OR state = 'copying')", { uid: Number(uid) }).n; } catch { return 0; }
}
// The copies of this member's home that are NOT their own (kept after a move, or left by a failed one): [{id, keep_host, keep_until}]
export function kept(uid) {
  try { return all('SELECT id, keep_host, keep_until, state FROM member_moves WHERE user_id = :uid AND keep_host > 0 ORDER BY id', { uid: Number(uid) }); } catch { return []; }
}
