-- The clean-up of the unified task (part 4): the `projects` table goes. Since 027_unified_task.sql a project is a
-- task with a `task_dir` row; the conversion copied every column of `projects` into it (display_name became the task's title) and nothing
-- has read or written `projects` since, so its rows are stale copies (a project renamed, moved or removed afterwards still has its old row).
-- The guard: a database whose projects were NEVER converted (a backup of before the cutover, started on this code) must not lose them.
-- Such a database has rows in `projects`, no "tree_from_paths_done" flag (set by the first start of the converting release) and a row
-- with no `task_dir` of the same path: the CHECK then fails, the migration rolls back and the server does not start. Start the release
-- before this one once (it converts at start), then this one.
CREATE TABLE _drop_projects_guard (
  n INTEGER CONSTRAINT "the projects of this database were never converted to tasks: start the release before this one once" CHECK (n = 0)
);
INSERT INTO _drop_projects_guard
  SELECT COUNT(*) FROM projects p
  WHERE NOT EXISTS (SELECT 1 FROM site_kv WHERE key = 'tree_from_paths_done')
    AND NOT EXISTS (SELECT 1 FROM task_dir d WHERE d.uid = p.user_id AND d.full_path = p.full_path);
DROP TABLE _drop_projects_guard;
DROP TABLE projects;
