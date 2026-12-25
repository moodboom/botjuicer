-- Saved versions that reach back: a version keeps the title with the body,
-- and who made it. Old rows keep NULL title = "the title is not known": a restore of such a version leaves the title as it is.
-- made_by: 'you' (the page) or 'session' (a workspace command or the chat tools); NULL = not recorded.
ALTER TABLE revisions ADD COLUMN title TEXT;
ALTER TABLE revisions ADD COLUMN made_by TEXT;
