-- job_runs: one row per finished run of a scheduled job (docs/design/calendar.md "Scheduled jobs in the calendar"; written by lib/schedule.js
-- finishRun). `at` = when the run STARTED, unix seconds like the jobs table; status = what finishRun stored: ok | fail | timeout | error |
-- skipped. ms = how long it ran. The scheduler's tick removes rows older than 90 days (at most once an hour); a removed job (or member)
-- takes its rows with it.
CREATE TABLE job_runs (
  id     INTEGER PRIMARY KEY,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  uid    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  at     INTEGER NOT NULL,
  status TEXT NOT NULL,
  ms     INTEGER NOT NULL DEFAULT 0,
  note   TEXT NOT NULL DEFAULT ''
);
CREATE INDEX job_runs_uid_at ON job_runs (uid, at);
CREATE INDEX job_runs_job_at ON job_runs (job_id, at);
