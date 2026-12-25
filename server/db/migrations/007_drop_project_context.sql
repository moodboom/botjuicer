-- The free-text project context is gone (2026-11-09): .mam/context.md is GENERATED from the registry row (lib/registry.js
-- contextMarkdown) instead of member-edited markdown. The 42 texts of the first site were exported to a file first.
ALTER TABLE projects DROP COLUMN context;
