-- projects.name_depth: how many PARENT folder names a project's display name includes beyond its last folder (2026-11-08:
-- session and project names always show the project's last folder; a project may opt into `parent/last`, `gp/parent/last`, ...).
-- 0 = the last folder only (default). Read by lib/registry.js projectLabel()/labelFor().
ALTER TABLE projects ADD COLUMN name_depth INTEGER NOT NULL DEFAULT 0;
