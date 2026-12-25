-- projects.show_hidden: 1 = the Files tree lists the project's internal files too (dot-files and dot-folders such as .gitignore and
-- .claude/, and the root CLAUDE.md / ToDo.md; README.md always shows). Default 0 (2026-11-11): a member sees their own files only, until
-- they tick "Show hidden files" in the project's settings. Read by routes/projects.js filesGet.
ALTER TABLE projects ADD COLUMN show_hidden INTEGER NOT NULL DEFAULT 0;
