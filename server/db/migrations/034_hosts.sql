-- Workspace hosts (lib/runtime/hosts.js; docs/design/autoscale.md "The model"): the machines members' workspaces run on, and which one each
-- member lives on. Host 1 is the host every install has today: 'local' (the app's own Docker host) or the one workspace machine the settings
-- name (the app writes its instance id into the row at start). Every existing member is put on host 1.
-- Additive: the image of before this migration neither reads nor writes these tables, and a member it creates has no row = host 1.
--   instance     the provider's id of the machine ('i-...' on EC2), or 'local'
--   state        active | removed (a removed host keeps its row: the month's spend still counts its minutes)
--   power        up | down | '' (not known yet): what the app saw last
--   size         the provider's size name ('' = not recorded); mem_budget: bytes its workspaces may count in all (0 = MAM_SANDBOX_MEM_BUDGET)
--   docker_host  its docker endpoint ('' = MAM_DOCKER_HOST); net: its slice of the workspace address range ('' = not recorded); slot: the
--                provider's place it was created in ('' = not created by the app)
--   up_month, up_s, up_mark   seconds it was up in the month 'YYYY-MM' (UTC); up_mark = since when the running stretch is not yet counted (0 = down)
--   empty_since  since when no member lives on it (0 = somebody does)
CREATE TABLE hosts (
  id          INTEGER PRIMARY KEY,
  instance    TEXT NOT NULL DEFAULT 'local',
  state       TEXT NOT NULL DEFAULT 'active',
  power       TEXT NOT NULL DEFAULT '',
  size        TEXT NOT NULL DEFAULT '',
  mem_budget  INTEGER NOT NULL DEFAULT 0,
  docker_host TEXT NOT NULL DEFAULT '',
  net         TEXT NOT NULL DEFAULT '',
  slot        TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL DEFAULT 0,
  started_at  INTEGER NOT NULL DEFAULT 0,
  stopped_at  INTEGER NOT NULL DEFAULT 0,
  up_month    TEXT NOT NULL DEFAULT '',
  up_s        INTEGER NOT NULL DEFAULT 0,
  up_mark     INTEGER NOT NULL DEFAULT 0,
  empty_since INTEGER NOT NULL DEFAULT 0
);
INSERT INTO hosts (id, created_at) VALUES (1, CAST(strftime('%s', 'now') AS INTEGER));

-- The host a member's workspace (container + home) lives on. No row = host 1.
CREATE TABLE member_hosts (
  user_id   INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  host_id   INTEGER NOT NULL REFERENCES hosts (id),
  placed_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX member_hosts_host ON member_hosts (host_id);
INSERT INTO member_hosts (user_id, host_id, placed_at) SELECT id, 1, CAST(strftime('%s', 'now') AS INTEGER) FROM users;
