-- jobs: the scheduled jobs of a member's projects (docs/design/schedule.md). The schedule lives HERE (the control plane); the command runs in the
-- member's sandbox, woken for it (lib/schedule.js). next_at / last_at are unix seconds; cron is the 5-field text, tz an IANA zone.
-- running_at = start time of the run in flight (0 = none): the overlap guard, what the sweep reads as "a job is running", and what the
-- poll finishes. fail_streak counts consecutive error/timeout results (five disable the job); last_note = the reason of the last
-- error/timeout/disable. A job dies with its owner and (by the app) with its project.
CREATE TABLE jobs (
  id          INTEGER PRIMARY KEY,
  uid         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project     TEXT NOT NULL,
  todo        INTEGER,
  name        TEXT NOT NULL,
  cron        TEXT NOT NULL,
  tz          TEXT NOT NULL DEFAULT 'UTC',
  command     TEXT NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 1,
  timeout_min INTEGER NOT NULL DEFAULT 60,
  next_at     INTEGER NOT NULL DEFAULT 0,
  last_at     INTEGER NOT NULL DEFAULT 0,
  last_status TEXT NOT NULL DEFAULT '',
  last_exit   INTEGER,
  last_ms     INTEGER NOT NULL DEFAULT 0,
  last_note   TEXT NOT NULL DEFAULT '',
  running_at  INTEGER NOT NULL DEFAULT 0,
  fail_streak INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (uid, project, name)
);
CREATE INDEX jobs_due ON jobs (enabled, next_at);
CREATE INDEX jobs_uid ON jobs (uid, project);
