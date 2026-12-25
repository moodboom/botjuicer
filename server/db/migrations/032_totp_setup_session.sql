-- Two-step set-up: the unconfirmed secret is shown again (a reload keeps the QR) only to the SESSION that started the set-up; another
-- session of the same account starts its own (a second session read the secret the member then confirmed).
-- sha256 of the starting session's id; NULL = none started.
ALTER TABLE users ADD COLUMN totp_setup_sid TEXT;
