-- projects.email: 1 = this project uses the member's own mail account (2026-12-04, docs/design/email.md): its generated
-- .mam/context.md then names the account and the `mam-inbox` commands (IMAP: read, search, attachments, drafts; nothing sends).
-- The account itself (address, server, password) lives ONLY in the member's workspace (~/.config/mam/inbox.json), never here.
ALTER TABLE projects ADD COLUMN email INTEGER NOT NULL DEFAULT 0;
