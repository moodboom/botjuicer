// capacity.js: what the workspace host(s) carried, counted per UTC day in the table capacity_days (migration 033; docs/design/autoscale.md
// "Measurement"). The runtime notes events (a start, a start that waited in line, a start refused for room, a host start / stop) and the
// sweeper's tick takes a sample (workspaces running, memory counted against the budget, seconds each host was up since the last tick).
// Cheap: one upsert per event, one per tick. A counter NEVER fails what it counts: every write swallows its own error (a test without a
// database, a database of before the migration during a rollback).
//   note(what, n)      'starts' | 'refused' | 'host_starts' | 'host_stops' | 'moves' | 'moves_failed' | 'rebalanced'
//   queued(ms)         a start waited ms for its start slot
//   sample({running, mem, budget, upS})
//   days(n)            the last n days, newest first, with the means worked out: the admin route and the watch job read this
import { all, run } from './db.js';

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
export const _deps = { now: () => Date.now() };
const COUNTERS = new Set(['starts', 'refused', 'host_starts', 'host_stops', 'moves', 'moves_failed', 'rebalanced']); // the last three: lib/move.js, migration 035
const int = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.round(Number(v))) : 0);

function bump(sets, params) {
  try {
    run(`INSERT INTO capacity_days (day) VALUES (:day) ON CONFLICT (day) DO NOTHING`, { day: params.day });
    run(`UPDATE capacity_days SET ${sets} WHERE day = :day`, params);
  } catch { /* never fail a start for a counter */ }
}

export function note(what, n = 1) {
  if (!COUNTERS.has(what)) return;
  bump(`${what} = ${what} + :n`, { day: dayOf(_deps.now()), n: int(n) });
}

export function queued(ms) {
  bump('queued = queued + 1, queue_ms = queue_ms + :ms, queue_ms_max = MAX(queue_ms_max, :ms)', { day: dayOf(_deps.now()), ms: int(ms) });
}

// One sample: running = workspaces running now, mem = bytes they count against the budget, budget = the budget (0 = no gate),
// upS = seconds the host(s) were up since the last sample (host-seconds: two hosts up for a minute = 120).
export function sample({ running = 0, mem = 0, budget = 0, upS = 0 } = {}) {
  bump('samples = samples + 1, running_sum = running_sum + :r, running_peak = MAX(running_peak, :r), mem_sum = mem_sum + :m, mem_peak = MAX(mem_peak, :m), budget = :b, host_up_s = host_up_s + :u',
    { day: dayOf(_deps.now()), r: int(running), m: int(mem), b: int(budget), u: int(upS) });
}
// The host(s) were up for s more seconds, with no sample of what ran (the list could not be read at this tick).
export function up(s) { bump('host_up_s = host_up_s + :u', { day: dayOf(_deps.now()), u: int(s) }); }
// Between samples a start can pass the last sampled peak: the runtime says how many run right after a start.
export function peak(running, mem = 0) {
  bump('running_peak = MAX(running_peak, :r), mem_peak = MAX(mem_peak, :m)', { day: dayOf(_deps.now()), r: int(running), m: int(mem) });
}

const MB = 1048576;
// [{day, running:{peak, mean}, memMb:{peak, mean, budget}, starts, queued:{count, meanMs, maxMs}, refused, host:{starts, stops, upMin}}]
export function days(n = 14) {
  let rows = [];
  try { rows = all('SELECT * FROM capacity_days ORDER BY day DESC LIMIT :n', { n: Math.max(1, Math.min(400, int(n) || 14)) }); } catch { return []; }
  return rows.map((r) => ({
    day: r.day,
    running: { peak: r.running_peak, mean: r.samples ? Math.round((r.running_sum / r.samples) * 100) / 100 : 0 },
    memMb: { peak: Math.round(r.mem_peak / MB), mean: r.samples ? Math.round(r.mem_sum / r.samples / MB) : 0, budget: Math.round(r.budget / MB) },
    starts: r.starts,
    queued: { count: r.queued, meanMs: r.queued ? Math.round(r.queue_ms / r.queued) : 0, maxMs: r.queue_ms_max },
    refused: r.refused,
    host: { starts: r.host_starts, stops: r.host_stops, upMin: Math.round(r.host_up_s / 60) },
    moves: { done: r.moves || 0, failed: r.moves_failed || 0, rebalanced: r.rebalanced || 0 }, // homes moved between hosts (lib/move.js)
  }));
}
