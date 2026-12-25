-- projects.machines: the member's connected computers attached to the project (comma-separated machine ids; docs/design/connect-computer.md). Listed in the generated .mam/context.md.
ALTER TABLE projects ADD COLUMN machines TEXT NOT NULL DEFAULT '';
