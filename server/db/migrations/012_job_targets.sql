-- jobs, part 2 (docs/design/schedule.md "Scheduled prompts and todo tasks"): a job has a KIND (`command` = one shell line, `prompt` = a Claude prompt)
-- and a TARGET that is EITHER a project (project <> '', todo NULL) OR a todo (project = '', todo = the post id): never both. A todo job is
-- always a prompt, asked as one turn in that todo's chat. Names are unique per (uid, target). The table is rebuilt (SQLite cannot add the
-- CHECK); existing rows become project/command jobs (the old "todo as a label" is dropped). A todo's jobs die with the todo (the FK).
CREATE TABLE jobs_new (
  id          INTEGER PRIMARY KEY,
  uid         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project     TEXT NOT NULL DEFAULT '',
  todo        INTEGER REFERENCES posts(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL DEFAULT 'command' CHECK (kind IN ('command', 'prompt')),
  name        TEXT NOT NULL,
  cron        TEXT NOT NULL,
  tz          TEXT NOT NULL DEFAULT 'UTC',
  command     TEXT NOT NULL DEFAULT '',
  prompt      TEXT NOT NULL DEFAULT '',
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
  CHECK ((project <> '') <> (todo IS NOT NULL)),
  CHECK (todo IS NULL OR kind = 'prompt')
);
INSERT INTO jobs_new (id, uid, project, todo, kind, name, cron, tz, command, prompt, enabled, timeout_min, next_at, last_at, last_status, last_exit,
                      last_ms, last_note, running_at, fail_streak, created_at, updated_at)
  SELECT id, uid, project, NULL, 'command', name, cron, tz, command, '', enabled, timeout_min, next_at, last_at, last_status, last_exit,
         last_ms, last_note, running_at, fail_streak, created_at, updated_at FROM jobs;
DROP TABLE jobs;
ALTER TABLE jobs_new RENAME TO jobs;
CREATE UNIQUE INDEX jobs_name_project ON jobs (uid, project, name) WHERE project <> '';
CREATE UNIQUE INDEX jobs_name_todo ON jobs (uid, todo, name) WHERE todo IS NOT NULL;
CREATE INDEX jobs_due ON jobs (enabled, next_at);
CREATE INDEX jobs_uid ON jobs (uid, project);
CREATE INDEX jobs_todo ON jobs (todo);
