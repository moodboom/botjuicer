-- Saved versions: a burst of autosaves is one version (posts.js snapshot: a save within 10 s of the newest version, from the same writer,
-- replaces it). `mark` = 'restore' on the two versions a History restore writes (the state it replaced, and the restored text): a later
-- save never merges into them, so the restore's Undo can tell that the text changed since and restore exactly the state before it.
ALTER TABLE revisions ADD COLUMN mark TEXT;
