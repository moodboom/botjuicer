-- Two-step "set up again" (docs/design/sign-in.md 4): a replacement authenticator secret, sealed, waiting for its first code. The ACTIVE secret
-- (totp_secret) keeps working until the replacement is confirmed; a pending one older than 15 minutes is dead. Both NULL = none pending.
ALTER TABLE users ADD COLUMN totp_pending_secret TEXT;
ALTER TABLE users ADD COLUMN totp_pending_at INTEGER;
