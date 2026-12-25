-- The "pending signup" cookie of the public welcome wizard: the browser that created an account is recognised while it waits for the
-- emailed verify link, so the original page can be signed in the moment the address is confirmed. Only the sha256 of the opaque id is stored.
CREATE TABLE pending_signups (
  hash       TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX pending_signups_user ON pending_signups(user_id);
