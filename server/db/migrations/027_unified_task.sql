-- One kind of item, the task.
-- carry = carry forward, an option of a task that has a day, off by default: on = the task stays in progress after its day until
-- it is done; off = it reads as backlog. The stored day is never rewritten.
ALTER TABLE todo_when ADD COLUMN carry INTEGER NOT NULL DEFAULT 0 CHECK (carry IN (0, 1));
-- task_dir = the folder of a task that has files (a former project): at most one per task. The columns are the ones `projects`
-- holds today; its display_name becomes the task's title. Filled from `projects` by the conversion; `projects` goes at clean-up.
CREATE TABLE task_dir (
  todo        INTEGER PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
  uid         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  full_path   TEXT NOT NULL,
  remote      TEXT NOT NULL DEFAULT '',
  name_depth  INTEGER NOT NULL DEFAULT 0,
  show_hidden INTEGER NOT NULL DEFAULT 0,
  machines    TEXT NOT NULL DEFAULT '',
  seat2       INTEGER NOT NULL DEFAULT 0,
  email       INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (uid, full_path)
);
