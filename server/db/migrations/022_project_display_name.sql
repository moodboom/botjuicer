-- projects.display_name: a name the member typed in the project's settings (2026-12-11). '' = the folder-derived name
-- (name_depth). Read by lib/registry.js projectLabel()/entryLabel().
ALTER TABLE projects ADD COLUMN display_name TEXT NOT NULL DEFAULT '';
