-- projects.seat2: 1 = the project has a SECOND SEAT (2026-11-27, docs/design/second-seat.md): a second full clone of the repo at
-- <sandbox home>/.local/share/mam/seats/2/<full_path> where a second top-level Claude Code session works in parallel with the first,
-- coordinating through git. Default 0: a project without it behaves exactly as before.
ALTER TABLE projects ADD COLUMN seat2 INTEGER NOT NULL DEFAULT 0;
