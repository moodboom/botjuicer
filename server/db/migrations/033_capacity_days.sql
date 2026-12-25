-- Capacity counters, one row per UTC day (lib/capacity.js; docs/design/autoscale.md "Measurement"): what the workspace host(s) carried that
-- day, so the size of the host and the number of hosts can be decided from numbers. Written by the sweeper's tick (a sample) and by the
-- runtime at a start. Additive: an older image neither reads nor writes it.
--   samples, running_sum, running_peak   workspaces running at each sample (mean = running_sum / samples) and the day's highest count
--   mem_sum, mem_peak, budget            bytes counted against the memory budget (MAM_SANDBOX_MEM_BUDGET) at each sample; the budget last seen (0 = no gate)
--   starts                               workspace starts that went through (a create + start, not a look at a running one)
--   queued, queue_ms, queue_ms_max       starts that waited in line for a start slot, their total and longest wait
--   refused                              starts refused for room (mam_host_full)
--   host_starts, host_stops, host_up_s   the workspace machine's power: starts, stops, and seconds it was up (summed over the hosts)
CREATE TABLE capacity_days (
  day          TEXT PRIMARY KEY,
  samples      INTEGER NOT NULL DEFAULT 0,
  running_sum  INTEGER NOT NULL DEFAULT 0,
  running_peak INTEGER NOT NULL DEFAULT 0,
  mem_sum      INTEGER NOT NULL DEFAULT 0,
  mem_peak     INTEGER NOT NULL DEFAULT 0,
  budget       INTEGER NOT NULL DEFAULT 0,
  starts       INTEGER NOT NULL DEFAULT 0,
  queued       INTEGER NOT NULL DEFAULT 0,
  queue_ms     INTEGER NOT NULL DEFAULT 0,
  queue_ms_max INTEGER NOT NULL DEFAULT 0,
  refused      INTEGER NOT NULL DEFAULT 0,
  host_starts  INTEGER NOT NULL DEFAULT 0,
  host_stops   INTEGER NOT NULL DEFAULT 0,
  host_up_s    INTEGER NOT NULL DEFAULT 0
);
