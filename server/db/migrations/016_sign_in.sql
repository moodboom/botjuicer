-- Sign-in with Google / Apple (OpenID Connect) and optional two-step sign-in (TOTP). docs/design/sign-in.md.
-- oauth_states: one row per sign-in attempt in flight, bound to the browser by the opaque cookie `mam_oauth` (only its sha256 is stored here).
CREATE TABLE oauth_states (
  id_hash     TEXT PRIMARY KEY,
  provider    TEXT NOT NULL,
  state_hash  TEXT NOT NULL,            -- sha256 of the `state` sent to the provider
  nonce       TEXT NOT NULL,
  verifier    TEXT NOT NULL DEFAULT '', -- PKCE code_verifier (Google); '' for Apple
  redirect_to TEXT NOT NULL DEFAULT '',
  expires_at  INTEGER NOT NULL
);
-- identities: a provider account linked to a member (a member can have several; (provider, subject) is one member only).
CREATE TABLE identities (
  id       INTEGER PRIMARY KEY,
  provider TEXT NOT NULL,
  subject  TEXT NOT NULL,
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email    TEXT NOT NULL DEFAULT '',
  created  INTEGER NOT NULL,
  UNIQUE (provider, subject)
);
CREATE INDEX identities_user ON identities(user_id);
-- two-step: the TOTP secret is sealed (lib/seal.js); NULL = off; totp_confirmed_at NULL with a secret = set-up started, not confirmed.
ALTER TABLE users ADD COLUMN totp_secret TEXT;
ALTER TABLE users ADD COLUMN totp_confirmed_at INTEGER;
ALTER TABLE users ADD COLUMN totp_last_step INTEGER NOT NULL DEFAULT 0;
CREATE TABLE recovery_codes (
  id        INTEGER PRIMARY KEY,
  user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,              -- sha256 of the normalised code
  used_at   INTEGER,
  UNIQUE (user_id, code_hash)
);
-- twofa_pending: a first factor passed, the code not yet entered; bound to the browser by the cookie `mam_2fa` (sha256 stored).
CREATE TABLE twofa_pending (
  hash        TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_to TEXT NOT NULL DEFAULT '',
  expires_at  INTEGER NOT NULL
);
CREATE INDEX twofa_pending_user ON twofa_pending(user_id);
