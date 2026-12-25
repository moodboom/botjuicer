-- projects: the per-member project registry (W4 of the import from WordPress). A project is known by its canonical full_path
-- (`group/name`, the same key the SPA, bp_project_hosts and the sandbox dir /home/mam/projects/<full_path> use). It sits next to the
-- OPTIONAL GitHub provider: the project list is registry UNION GitHub (lib/registry.js), the registry's `remote` wins for cloning.
-- `context` is member-edited markdown (where it runs on the LAN, access, build/deploy steps), delivered to the clone as .mam/context.md.
CREATE TABLE projects (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  full_path  TEXT NOT NULL,
  remote     TEXT NOT NULL DEFAULT '',
  context    TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (user_id, full_path)
);
