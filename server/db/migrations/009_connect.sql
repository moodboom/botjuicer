-- "Connect a computer" (docs/design/connect-computer.md): the member's own machines and the one-time pairing codes (server/lib/connect.js).
-- machines: one row per computer; the agent token is only kept as its sha256 (the installer script is the one place it is ever shown).
-- name is the ssh alias, '' until the installer registers the machine, then unique per member. connect_codes: single use, 15 minutes;
-- only the hash of the code is stored. All times are unix seconds.
CREATE TABLE machines (
  id INTEGER PRIMARY KEY,
  uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT '',
  os TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  ssh_user TEXT NOT NULL DEFAULT '',
  ssh_port INTEGER NOT NULL DEFAULT 22,
  host_key TEXT NOT NULL DEFAULT '',
  created INTEGER NOT NULL,
  last_seen INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX machines_uid ON machines(uid);
CREATE TABLE connect_codes (
  code_hash TEXT PRIMARY KEY,
  uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  os TEXT NOT NULL,
  pubkey TEXT NOT NULL,
  expires INTEGER NOT NULL
);
