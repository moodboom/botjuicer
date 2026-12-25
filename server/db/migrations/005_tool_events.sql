-- tool_events: one row per metered use of a managed tool (docs/design/tooling.md T3): the mail gateway's per-member caps are counted
-- from it and it is the audit trail (`node server/cli.js tools usage <email>`). meta = a small JSON (recipients, bytes, backend), never
-- a body or an address list beyond counts. site_kv: global switches (no member) - today `tools_disabled`, the runtime kill switch.
CREATE TABLE tool_events (
  id   INTEGER PRIMARY KEY,
  uid  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tool TEXT NOT NULL,
  at   INTEGER NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX tool_events_uid_tool_at ON tool_events (uid, tool, at);

CREATE TABLE site_kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
